import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { getDatabase } from "@netlify/database";
import type { Config, Context } from "@netlify/functions";
import nodemailer from "nodemailer";
import pg from "pg";

const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_KEY_LENGTH = 64;
const VERIFICATION_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const CATEGORIES = new Set(["Programming", "Science", "Literature", "Education", "Engineering", "Other"]);
const CATALOG_CACHE_LIFETIME_MS = 5 * 60 * 1000;

const catalogResponseCache = new Map<string, { data: unknown; cachedAt: number }>();
const recommendationFallbackCache = new Map<string, { books: unknown[]; cachedAt: number }>();
const authRateLimits = new Map<string, { count: number; resetAt: number }>();

let cachedPool: pg.Pool | null = null;
let mailTransport: nodemailer.Transporter | null = null;

function getEnv(name: string): string {
  try {
    if (typeof Netlify !== "undefined" && Netlify.env) {
      const value = Netlify.env.get(name);
      if (value !== undefined) return value;
    }
  } catch {
    // Fallback to process.env outside Netlify runtime
  }
  return process.env[name] || "";
}

function getPool(): pg.Pool {
  if (cachedPool) return cachedPool;
  const netlifyDbUrl = getEnv("NETLIFY_DB_URL");
  if (netlifyDbUrl) {
    cachedPool = getDatabase().pool as unknown as pg.Pool;
    return cachedPool;
  }
  const externalUrl = getEnv("DATABASE_URL");
  if (externalUrl) {
    cachedPool = new pg.Pool({
      connectionString: externalUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      ssl: /localhost|127\.0\.0\.1/.test(externalUrl) ? false : { rejectUnauthorized: false }
    });
    return cachedPool;
  }
  throw Object.assign(new Error("Database is not configured. Enable Netlify Database or set DATABASE_URL."), { status: 503 });
}

async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params);
}

async function queryOne<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T | null> {
  const result = await getPool().query<T>(text, params);
  return result.rows[0] || null;
}

async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function getTrimmedEnv(name: string): string {
  return getEnv(name).trim();
}

function isSmtpConfigured(): boolean {
  return Boolean(
    getTrimmedEnv("SMTP_HOST") &&
    getTrimmedEnv("SMTP_PORT") &&
    getTrimmedEnv("SMTP_USER") &&
    getEnv("SMTP_PASS") &&
    getTrimmedEnv("MAIL_FROM")
  );
}

function isLocalDevContext(): boolean {
  const ctx = getEnv("CONTEXT");
  return ctx === "dev" && !isSmtpConfigured();
}

function appUrl(req: Request, pathname: string, parameters: Record<string, string> = {}): string {
  const origin = getTrimmedEnv("APP_BASE_URL") || new URL(req.url).origin;
  const base = new URL(origin);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("APP_BASE_URL must be an absolute http or https URL without credentials.");
  }
  const url = new URL(pathname, base.origin);
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  return url.toString();
}

async function sendEmail({ to, subject, text }: { to: string; subject: string; text: string }) {
  if (isLocalDevContext()) {
    console.info(`[Local Dev Email] To: ${to} | Subject: ${subject}\n${text}`);
    return;
  }
  if (!isSmtpConfigured()) {
    throw new Error("SMTP is not configured.");
  }
  if (!mailTransport) {
    const port = Number(getTrimmedEnv("SMTP_PORT"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be a valid TCP port.");
    mailTransport = nodemailer.createTransport({
      host: getTrimmedEnv("SMTP_HOST"),
      port,
      secure: port === 465,
      auth: { user: getTrimmedEnv("SMTP_USER"), pass: getEnv("SMTP_PASS") },
      tls: { minVersion: "TLSv1.2" }
    });
  }
  await mailTransport.sendMail({
    from: getTrimmedEnv("MAIL_FROM"),
    to,
    subject,
    text
  });
}

function json(status: number, data: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function normalizeIsbn(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw Object.assign(new Error("Enter a valid 10- or 13-character ISBN."), { status: 400 });
  const isbn = value.replace(/[\s-]/g, "").toUpperCase();
  if (!/^(?:\d{9}[\dX]|\d{13})$/.test(isbn)) {
    throw Object.assign(new Error("Enter a valid 10- or 13-character ISBN."), { status: 400 });
  }
  return isbn;
}

function parseCookies(req: Request): Record<string, string> {
  const cookies: Record<string, string> = {};
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0) cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function sessionCookie(req: Request, token: string, maxAge = SESSION_LIFETIME_MS / 1000): string {
  const proto = req.headers.get("x-forwarded-proto") || new URL(req.url).protocol.replace(":", "");
  const secure = proto === "https" ? "; Secure" : "";
  return `bb_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

async function readBody(req: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const contentLength = Number(req.headers.get("content-length") || 0);
  if (contentLength > maxBytes) throw Object.assign(new Error("Request is too large."), { status: 413 });
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw Object.assign(new Error("Request is too large."), { status: 413 });
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("JSON body must be an object."), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function hashPassword(password: string, salt = crypto.randomBytes(16).toString("hex")): Promise<{ salt: string; hash: string }> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, PASSWORD_KEY_LENGTH, (error, key) => {
      if (error) reject(error);
      else resolve({ salt, hash: key.toString("hex") });
    });
  });
}

interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: string;
  status: string;
}

async function readUser(req: Request): Promise<AuthUser | null> {
  const token = parseCookies(req).bb_session;
  if (!token) return null;
  const tokenHash = hashToken(token);
  return queryOne<AuthUser>(
    `SELECT users.id, users.name, users.email, users.role, users.status
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = $1 AND sessions.expires_at > $2 AND users.status = 'active'`,
    [tokenHash, Date.now()]
  );
}

function safeUser(user: AuthUser) {
  return { id: user.id, name: user.name, email: user.email };
}

function allowAuthAttempt(req: Request, context: Context, scope: string, identity = "", limits: { ip?: number; identity?: number } = {}): Response | null {
  const now = Date.now();
  const address = context.ip || req.headers.get("x-nf-client-connection-ip") || "unknown";
  const buckets = [
    { key: `${scope}:ip:${address}`, max: limits.ip || 100 },
    ...(identity ? [{ key: `${scope}:identity:${identity.toLowerCase().slice(0, 254)}`, max: limits.identity || 10 }] : [])
  ];
  for (const [key, bucket] of authRateLimits) {
    if (bucket.resetAt <= now) authRateLimits.delete(key);
  }
  for (const bucket of buckets) {
    const current = authRateLimits.get(bucket.key);
    if (current && current.count >= bucket.max) {
      const retryAfter = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      return json(429, { error: "Too many authentication attempts. Try again later." }, { "Retry-After": String(retryAfter) });
    }
  }
  for (const bucket of buckets) {
    const current = authRateLimits.get(bucket.key);
    if (current) current.count += 1;
    else authRateLimits.set(bucket.key, { count: 1, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS });
  }
  return null;
}

async function saveCover(dataUrl: unknown): Promise<string | null> {
  if (dataUrl === undefined || dataUrl === null || dataUrl === "") return null;
  if (typeof dataUrl !== "string") throw Object.assign(new Error("Choose a valid PNG, JPEG, or WebP cover image."), { status: 400 });
  const match = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw Object.assign(new Error("Choose a valid PNG, JPEG, or WebP cover image."), { status: 400 });
  const image = Buffer.from(match[2], "base64");
  if (!image.length || image.length > 1_000_000) throw Object.assign(new Error("Cover images must be smaller than 1 MB."), { status: 400 });
  const signatures: Record<string, boolean> = {
    png: image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    jpeg: image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff,
    webp: image.length >= 12 && image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP"
  };
  if (!signatures[match[1]]) throw Object.assign(new Error("The selected file is not a valid image."), { status: 400 });
  const extension = match[1] === "jpeg" ? "jpg" : match[1];
  const filename = `${crypto.randomUUID()}.${extension}`;
  const store = getStore("book-covers");
  const arrayBuffer = image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength);
  await store.set(filename, arrayBuffer, { metadata: { contentType: `image/${match[1]}` } });
  return `/uploads/${filename}`;
}

async function removeCover(coverPath: string | null | undefined) {
  if (!coverPath || !/^\/uploads\/[a-f0-9-]+\.(?:png|jpg|webp)$/.test(coverPath)) return;
  try {
    const key = coverPath.replace(/^\/uploads\//, "");
    await getStore("book-covers").delete(key);
  } catch (error) {
    console.error("Could not delete cover blob:", error);
  }
}

function queueEmailNotification(context: Context, userId: number, type: string, message: string) {
  const subjects: Record<string, string> = {
    exchange_request: "You received a book exchange request",
    request_accepted: "Your book exchange request was accepted",
    request_declined: "Your book exchange request was declined",
    exchange_completed: "Your book exchange is complete",
    book_available: "A requested book is now available"
  };
  if (!subjects[type] || (type === "book_available" && getEnv("EMAIL_WANTED_MATCHES") !== "true")) return;
  if (!isSmtpConfigured()) return;
  context.waitUntil((async () => {
    try {
      const recipient = await queryOne<{ email: string }>(
        "SELECT email FROM users WHERE id = $1 AND status = 'active' AND email_verified_at IS NOT NULL",
        [userId]
      );
      if (!recipient) return;
      await sendEmail({ to: recipient.email, subject: `BookBridge: ${subjects[type]}`, text: message });
    } catch (error) {
      console.error("Could not deliver notification email:", error);
    }
  })());
}

async function notifyUser(
  client: pg.PoolClient,
  context: Context,
  userId: number | null,
  type: string,
  message: string,
  references: { bookId?: number; exchangeRequestId?: number; bookRequestId?: number } = {}
) {
  if (!userId) return;
  await client.query(
    `INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id, book_request_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, type, message, references.bookId || null, references.exchangeRequestId || null, references.bookRequestId || null]
  );
  queueEmailNotification(context, userId, type, message);
}

async function fulfillWantedRequests(client: pg.PoolClient, context: Context, title: string, bookId: number) {
  const wanted = await client.query<{ id: number; requesterId: number }>(
    `SELECT id, requester_id AS "requesterId" FROM book_requests
     WHERE status = 'Open' AND lower(trim(title)) = lower(trim($1))`,
    [title]
  );
  if (!wanted.rows.length) return;
  await client.query(
    "UPDATE book_requests SET status = 'Fulfilled' WHERE status = 'Open' AND lower(trim(title)) = lower(trim($1))",
    [title]
  );
  for (const reqRow of wanted.rows) {
    await notifyUser(client, context, reqRow.requesterId, "book_available", `A community member listed "${title}", which you requested.`, {
      bookId,
      bookRequestId: reqRow.id
    });
  }
}

function catalogCategory(subjects: unknown): string {
  const keywords = Array.isArray(subjects) ? subjects.slice(0, 20).join(" ").toLowerCase() : "";
  if (/programming|computer science|software|algorithm|database/.test(keywords)) return "Programming";
  if (/engineering|mechanical|electrical engineering|civil engineering/.test(keywords)) return "Engineering";
  if (/science|physics|chemistry|biology|astronomy|mathematics/.test(keywords)) return "Science";
  if (/education|textbook|study guide|school/.test(keywords)) return "Education";
  if (/literature|fiction|novel|poetry|drama/.test(keywords)) return "Literature";
  return "Other";
}

async function createSession(userId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [
    hashToken(token),
    userId,
    Date.now() + SESSION_LIFETIME_MS
  ]);
  return token;
}

async function createVerificationToken(userId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await query("DELETE FROM email_verification_tokens WHERE user_id = $1", [userId]);
  await query("INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [
    hashToken(token),
    userId,
    Date.now() + VERIFICATION_TOKEN_LIFETIME_MS
  ]);
  return token;
}

async function createPasswordResetToken(userId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await query("DELETE FROM password_reset_tokens WHERE user_id = $1", [userId]);
  await query("INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [
    hashToken(token),
    userId,
    Date.now() + PASSWORD_RESET_TOKEN_LIFETIME_MS
  ]);
  return token;
}

async function sendBooks(user: AuthUser | null): Promise<Response> {
  const result = await query(
    `SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
       books.icon, books.tone, books.owner_id AS "ownerId", books.description,
       books.cover_path AS "coverUrl", books.availability, books.created_at AS "createdAt",
       COALESCE(users.name, 'BookBridge Library') AS "ownerName",
       COUNT(requests.id)::int AS "requestCount"
     FROM books
     LEFT JOIN users ON users.id = books.owner_id
     LEFT JOIN requests ON requests.book_id = books.id
     WHERE books.owner_id IS NULL OR users.status = 'active'
     GROUP BY books.id, users.name
     ORDER BY books.id DESC`
  );
  return json(200, result.rows.map(book => ({ ...book, mine: Boolean(user && book.ownerId === user.id) })));
}

async function sendBookSearch(user: AuthUser | null, url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const category = url.searchParams.get("category") || "All";
  const availability = url.searchParams.get("availability") || "All";
  const sort = url.searchParams.get("sort") || (q ? "relevance" : "recent");
  let page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "24", 10) || 24));

  const conditions = ["(books.owner_id IS NULL OR books.owner_id IN (SELECT id FROM users WHERE status = 'active'))"];
  const params: unknown[] = [];
  const nextParam = (val: unknown) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (q) {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
    const isbn = q.replace(/[\s-]/g, "").toUpperCase();
    const p1 = nextParam(pattern);
    const p2 = nextParam(isbn);
    conditions.push(`(lower(books.title) LIKE ${p1} ESCAPE '\\' OR lower(books.author) LIKE ${p1} ESCAPE '\\' OR books.isbn = ${p2})`);
  }
  if (category !== "All") {
    if (!CATEGORIES.has(category)) return json(400, { error: "Choose a valid category." });
    conditions.push(`books.category = ${nextParam(category)}`);
  }
  if (availability === "Available" || availability === "Unavailable") {
    conditions.push(`books.owner_id IS NOT NULL AND books.availability = ${nextParam(availability)}`);
  } else if (availability === "Exchange") {
    conditions.push("books.owner_id IS NOT NULL AND books.listing_type = 'Exchange'");
  } else if (availability !== "All") {
    return json(400, { error: "Choose a valid availability filter." });
  }

  const where = `WHERE ${conditions.join(" AND ")}`;
  const countRow = await queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM books ${where}`, params);
  const total = countRow?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  page = Math.min(page, pageCount);

  let orderBy: string;
  if (sort === "relevance") {
    const oIsbn = nextParam(q.replace(/[\s-]/g, "").toUpperCase());
    const oExact = nextParam(q);
    const oLike = nextParam(`%${q.toLowerCase()}%`);
    orderBy = `CASE WHEN books.isbn = ${oIsbn} THEN 0 WHEN lower(books.title) = lower(${oExact}) THEN 1 WHEN lower(books.title) LIKE lower(${oLike}) ESCAPE '\\' THEN 2 WHEN lower(books.author) LIKE lower(${oLike}) ESCAPE '\\' THEN 3 ELSE 4 END, books.created_at DESC, books.id DESC`;
  } else if (sort === "recent") {
    orderBy = "books.created_at DESC, books.id DESC";
  } else if (sort === "popular") {
    orderBy = '"requestCount" DESC, books.created_at DESC, books.id DESC';
  } else if (sort === "title") {
    orderBy = "lower(books.title), books.id DESC";
  } else if (sort === "author") {
    orderBy = "lower(books.author), books.id DESC";
  } else {
    return json(400, { error: "Choose a valid sort order." });
  }

  const userParam = nextParam(user ? user.id : 0);
  const limitParam = nextParam(pageSize);
  const offsetParam = nextParam((page - 1) * pageSize);
  const result = await query(
    `SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
       books.icon, books.tone, books.owner_id AS "ownerId", books.description,
       books.cover_path AS "coverUrl", books.availability, books.created_at AS "createdAt",
       COALESCE(users.name, 'BookBridge Library') AS "ownerName",
       (SELECT COUNT(*)::int FROM requests WHERE requests.book_id = books.id) AS "requestCount",
       EXISTS (SELECT 1 FROM wishlists WHERE wishlists.book_id = books.id AND wishlists.user_id = ${userParam}) AS wishlisted
     FROM books
     LEFT JOIN users ON users.id = books.owner_id
     ${where}
     ORDER BY ${orderBy}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params
  );

  return json(200, {
    results: result.rows.map(book => ({
      ...book,
      mine: Boolean(user && book.ownerId === user.id),
      wishlisted: Boolean(book.wishlisted)
    })),
    total,
    page,
    pageCount,
    pageSize
  });
}

async function sendRequests(user: AuthUser): Promise<Response> {
  const result = await query(
    `SELECT requests.id, conversations.id AS "conversationId",
       requests.book_id AS "bookId", requests.status, requests.created_at AS "createdAt",
       COALESCE(books.title, requests.book_title) AS title,
       COALESCE(books.owner_id, requests.owner_id_snapshot) AS "ownerId",
       requester.name AS "requesterName",
       COALESCE(owner.name, requests.owner_name_snapshot) AS "ownerName",
       (requests.requester_id = $1) AS mine
     FROM requests
     LEFT JOIN conversations ON conversations.exchange_request_id = requests.id
     LEFT JOIN books ON books.id = requests.book_id
     JOIN users AS requester ON requester.id = requests.requester_id
     LEFT JOIN users AS owner ON owner.id = COALESCE(books.owner_id, requests.owner_id_snapshot)
     WHERE requests.requester_id = $1 OR COALESCE(books.owner_id, requests.owner_id_snapshot) = $1
     ORDER BY requests.id DESC`,
    [user.id]
  );
  return json(200, result.rows.map(item => ({ ...item, mine: Boolean(item.mine) })));
}

async function sendBookRequests(user: AuthUser | null): Promise<Response> {
  const result = await query(
    `SELECT book_requests.id, book_requests.title, book_requests.author, book_requests.category,
       book_requests.notes, book_requests.status, book_requests.created_at AS "createdAt",
       book_requests.requester_id AS "requesterId", users.name AS "requesterName",
       (book_requests.requester_id = $1) AS mine
     FROM book_requests JOIN users ON users.id = book_requests.requester_id
     WHERE book_requests.status = 'Open' OR book_requests.requester_id = $1
     ORDER BY book_requests.created_at DESC, book_requests.id DESC
     LIMIT 100`,
    [user ? user.id : 0]
  );
  return json(200, result.rows.map(item => ({ ...item, mine: Boolean(user && item.mine) })));
}

async function sendNotifications(user: AuthUser): Promise<Response> {
  const result = await query(
    `SELECT id, type, message, book_id AS "bookId", exchange_request_id AS "exchangeRequestId",
       book_request_id AS "bookRequestId", created_at AS "createdAt", read_at AS "readAt"
     FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 50`,
    [user.id]
  );
  return json(200, result.rows);
}

async function getConversationForUser(conversationId: number, userId: number) {
  return queryOne<{ id: number; exchangeRequestId: number; status: string; title: string; requesterId: number; ownerId: number }>(
    `SELECT conversations.id, requests.id AS "exchangeRequestId", requests.status,
       COALESCE(books.title, requests.book_title) AS title,
       requests.requester_id AS "requesterId",
       COALESCE(books.owner_id, requests.owner_id_snapshot) AS "ownerId"
     FROM conversations
     JOIN requests ON requests.id = conversations.exchange_request_id
     LEFT JOIN books ON books.id = requests.book_id
     WHERE conversations.id = $1
       AND requests.status IN ('Accepted', 'Completed')
       AND (requests.requester_id = $2 OR COALESCE(books.owner_id, requests.owner_id_snapshot) = $2)`,
    [conversationId, userId]
  );
}

async function sendConversations(user: AuthUser): Promise<Response> {
  const result = await query(
    `SELECT conversations.id, requests.id AS "exchangeRequestId", requests.status,
       COALESCE(books.title, requests.book_title) AS title,
       peer.id AS "peerId", peer.name AS "peerName",
       (SELECT messages.content FROM messages WHERE messages.conversation_id = conversations.id
         ORDER BY messages.id DESC LIMIT 1) AS "lastMessage",
       (SELECT messages.created_at FROM messages WHERE messages.conversation_id = conversations.id
         ORDER BY messages.id DESC LIMIT 1) AS "lastMessageAt",
       (SELECT COUNT(*)::int FROM messages WHERE messages.conversation_id = conversations.id
         AND messages.sender_id != $1 AND messages.read_at IS NULL) AS "unreadCount"
     FROM conversations
     JOIN requests ON requests.id = conversations.exchange_request_id
     LEFT JOIN books ON books.id = requests.book_id
     JOIN users AS peer ON peer.id = CASE
       WHEN requests.requester_id = $1 THEN COALESCE(books.owner_id, requests.owner_id_snapshot)
       ELSE requests.requester_id
     END AND peer.status = 'active'
     WHERE requests.status IN ('Accepted', 'Completed')
       AND (requests.requester_id = $1 OR COALESCE(books.owner_id, requests.owner_id_snapshot) = $1)
     ORDER BY COALESCE((SELECT messages.created_at FROM messages WHERE messages.conversation_id = conversations.id ORDER BY messages.id DESC LIMIT 1), conversations.created_at) DESC, conversations.id DESC`,
    [user.id]
  );
  return json(200, result.rows);
}

async function sendConversationMessages(user: AuthUser, conversationId: number, url: URL): Promise<Response> {
  const conversation = await getConversationForUser(conversationId, user.id);
  if (!conversation) return json(404, { error: "Conversation not found." });
  const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "100", 10);
  const limit = Math.max(1, Math.min(100, Number.isNaN(requestedLimit) ? 100 : requestedLimit));
  const beforeValue = url.searchParams.get("before");
  const before = beforeValue === null ? null : Number(beforeValue);
  if (beforeValue !== null && (!Number.isSafeInteger(before) || (before as number) < 1)) {
    return json(400, { error: "Choose a valid message cursor." });
  }
  const rows = (
    before === null
      ? await query(
          `SELECT messages.id, messages.sender_id AS "senderId", users.name AS "senderName",
             messages.content, messages.created_at AS "createdAt", messages.read_at AS "readAt"
           FROM messages JOIN users ON users.id = messages.sender_id
           WHERE messages.conversation_id = $1 ORDER BY messages.id DESC LIMIT $2`,
          [conversationId, limit]
        )
      : await query(
          `SELECT messages.id, messages.sender_id AS "senderId", users.name AS "senderName",
             messages.content, messages.created_at AS "createdAt", messages.read_at AS "readAt"
           FROM messages JOIN users ON users.id = messages.sender_id
           WHERE messages.conversation_id = $1 AND messages.id < $2
           ORDER BY messages.id DESC LIMIT $3`,
          [conversationId, before, limit]
        )
  ).rows;
  const messages = [...rows].reverse().map(message => ({ ...message, mine: message.senderId === user.id }));
  return json(200, {
    conversation: { id: conversation.id, title: conversation.title, status: conversation.status },
    messages,
    nextBefore: rows.length === limit && rows.length ? rows[rows.length - 1].id : null
  });
}

async function sendStats(): Promise<Response> {
  const totals = await queryOne(
    `SELECT COUNT(*)::int AS books,
       (SELECT COUNT(*)::int FROM users WHERE role = 'student' AND status = 'active') AS members,
       (SELECT COUNT(*)::int FROM requests) AS requests,
       (SELECT COUNT(*)::int FROM requests WHERE status = 'Completed') AS completed
     FROM books JOIN users ON users.id = books.owner_id
     WHERE users.status = 'active'`
  );
  const recent = (await query(
    `SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
       books.icon, books.tone, books.owner_id AS "ownerId", books.cover_path AS "coverUrl",
       books.availability, books.created_at AS "createdAt", COALESCE(users.name, 'BookBridge Library') AS "ownerName",
       COUNT(requests.id)::int AS "requestCount"
     FROM books LEFT JOIN users ON users.id = books.owner_id
     LEFT JOIN requests ON requests.book_id = books.id
     WHERE books.owner_id IS NOT NULL AND users.status = 'active'
     GROUP BY books.id, users.name ORDER BY books.id DESC LIMIT 4`
  )).rows;
  const popular = (await query(
    `SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
       books.icon, books.tone, books.owner_id AS "ownerId", books.cover_path AS "coverUrl",
       books.availability, books.created_at AS "createdAt", COALESCE(users.name, 'BookBridge Library') AS "ownerName",
       COUNT(requests.id)::int AS "requestCount"
     FROM books LEFT JOIN users ON users.id = books.owner_id
     LEFT JOIN requests ON requests.book_id = books.id
     WHERE books.owner_id IS NOT NULL AND users.status = 'active'
     GROUP BY books.id, users.name ORDER BY "requestCount" DESC, books.id DESC LIMIT 4`
  )).rows;
  return json(200, { ...totals, recent, popular });
}

async function sendWishlist(user: AuthUser): Promise<Response> {
  const result = await query(
    `SELECT books.id, books.title, books.author, books.isbn, books.category, books.icon, books.tone,
       books.cover_path AS "coverUrl", books.availability, books.created_at AS "createdAt",
       books.owner_id AS "ownerId", COALESCE(users.name, 'BookBridge Library') AS "ownerName",
       (books.owner_id IS NOT NULL AND books.availability = 'Available' AND users.status = 'active') AS "communityAvailable"
     FROM wishlists
     JOIN books ON books.id = wishlists.book_id
     LEFT JOIN users ON users.id = books.owner_id
     WHERE wishlists.user_id = $1
     ORDER BY wishlists.id DESC`,
    [user.id]
  );
  return json(200, result.rows.map(item => ({ ...item, communityAvailable: Boolean(item.communityAvailable) })));
}

async function sendBookReviews(user: AuthUser | null, bookId: number, requestedPage: string | null, requestedLimit: string | null): Promise<Response> {
  let page = Math.max(1, Math.min(10_000, Number.parseInt(requestedPage || "1", 10) || 1));
  const limit = Math.max(1, Math.min(50, Number.parseInt(requestedLimit || "10", 10) || 10));
  const summary = await queryOne<{ total: number; averageRating: number }>(
    `SELECT COUNT(*)::int AS total, COALESCE(ROUND(AVG(rating)::numeric, 2)::float, 0) AS "averageRating"
     FROM reviews WHERE book_id = $1`,
    [bookId]
  );
  const total = summary?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  page = Math.min(page, pageCount);
  const reviews = (await query(
    `SELECT reviews.id, reviews.rating, reviews.content, reviews.created_at AS "createdAt",
       reviews.updated_at AS "updatedAt", users.id AS "userId", users.name AS "reviewerName",
       (reviews.user_id = $1) AS mine
     FROM reviews JOIN users ON users.id = reviews.user_id
     WHERE reviews.book_id = $2
     ORDER BY reviews.created_at DESC, reviews.id DESC
     LIMIT $3 OFFSET $4`,
    [user ? user.id : 0, bookId, limit, (page - 1) * limit]
  )).rows.map(review => ({ ...review, mine: Boolean(review.mine) }));
  const mine = user
    ? await queryOne(
        `SELECT id, rating, content, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM reviews WHERE book_id = $1 AND user_id = $2`,
        [bookId, user.id]
      )
    : null;
  return json(200, {
    averageRating: summary?.averageRating || 0,
    total,
    page,
    pageSize: limit,
    pageCount,
    mine,
    reviews
  });
}

async function sendRecommendations(user: AuthUser | null): Promise<Response> {
  const favoriteCategories = user
    ? (await query<{ category: string; score: number }>(
        `SELECT category, SUM(weight)::int AS score
         FROM (
           SELECT books.category, 3 AS weight FROM wishlists JOIN books ON books.id = wishlists.book_id WHERE wishlists.user_id = $1
           UNION ALL
           SELECT books.category, 2 AS weight FROM book_views JOIN books ON books.id = book_views.book_id WHERE book_views.user_id = $1
           UNION ALL
           SELECT books.category, 2 AS weight FROM reviews JOIN books ON books.id = reviews.book_id WHERE reviews.user_id = $1 AND reviews.rating >= 4
         ) AS prefs
         GROUP BY category ORDER BY score DESC, category LIMIT 3`,
        [user.id]
      )).rows
    : [];
  const categoryScores = new Map(favoriteCategories.map(item => [item.category, item.score]));
  const viewedAuthors = user
    ? new Set(
        (await query<{ author: string }>(
          `SELECT lower(books.author) AS author FROM book_views JOIN books ON books.id = book_views.book_id WHERE book_views.user_id = $1
           UNION
           SELECT lower(books.author) AS author FROM wishlists JOIN books ON books.id = wishlists.book_id WHERE wishlists.user_id = $1`,
          [user.id]
        )).rows.map(item => item.author)
      )
    : new Set<string>();
  const exclusions = user
    ? (await query<{ book_id: number }>("SELECT book_id FROM wishlists WHERE user_id = $1", [user.id])).rows.map(item => item.book_id)
    : [];
  const viewedRecently = user
    ? (await query<{ book_id: number }>(
        "SELECT book_id FROM book_views WHERE user_id = $1 AND viewed_at >= NOW() - INTERVAL '30 days'",
        [user.id]
      )).rows.map(item => item.book_id)
    : [];

  const allCandidates = (await query<{
    id: number; title: string; author: string; isbn: string | null; category: string; status: string;
    icon: string; tone: string; ownerId: number; description: string; coverUrl: string | null;
    availability: string; createdAt: string; ownerName: string; requestCount: number;
  }>(
    `SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
       books.icon, books.tone, books.owner_id AS "ownerId", books.description,
       books.cover_path AS "coverUrl", books.availability, books.created_at AS "createdAt",
       COALESCE(users.name, 'BookBridge Library') AS "ownerName", COUNT(requests.id)::int AS "requestCount"
     FROM books
     LEFT JOIN users ON users.id = books.owner_id
     LEFT JOIN requests ON requests.book_id = books.id
     WHERE books.owner_id IS NOT NULL AND books.availability = 'Available' AND users.status = 'active'
       AND ($1::int IS NULL OR books.owner_id != $1)
     GROUP BY books.id, users.name
     ORDER BY "requestCount" DESC, books.id DESC
     LIMIT 200`,
    [user ? user.id : null]
  )).rows;

  const excludedIds = new Set([...exclusions, ...viewedRecently]);
  const candidates = allCandidates.filter(book => !excludedIds.has(book.id));
  const recentThreshold = Date.now() - 7 * 24 * 60 * 60 * 1000;

  const recommendations = candidates.map(book => {
    const categoryScore = categoryScores.get(book.category) || 0;
    const viewedAuthor = viewedAuthors.has(book.author.toLowerCase());
    const requestScore = Math.log1p(book.requestCount) * 2;
    const createdMs = new Date(book.createdAt).getTime();
    const ageDays = Math.max(0, (Date.now() - createdMs) / 86_400_000);
    const score = categoryScore * 3 + (viewedAuthor ? 3 : 0) + requestScore + Math.max(0, 3 - ageDays / 14);
    const reasons: string[] = [];
    if (categoryScore) reasons.push(`Matches your interest in ${book.category}`);
    if (viewedAuthor) reasons.push("Similar to a book you saved or viewed");
    if (book.requestCount > 0) reasons.push("Popular with the community");
    if (createdMs >= recentThreshold) reasons.push("Recently listed");
    return {
      ...book,
      requestCount: Number(book.requestCount),
      recommendationReason: reasons[0] || "A popular available community pick",
      score
    };
  }).sort((a, b) => b.score - a.score || b.id - a.id).slice(0, 12);

  if (!recommendations.length) {
    const now = Date.now();
    const fallbackCategory = favoriteCategories[0]?.category || "";
    const cacheKey = fallbackCategory || "general";
    let cached = recommendationFallbackCache.get(cacheKey);
    if (!cached || now - cached.cachedAt >= 30 * 60 * 1000) {
      const catalogUrl = new URL("https://openlibrary.org/search.json");
      catalogUrl.searchParams.set("q", fallbackCategory ? `subject:${fallbackCategory}` : "student textbooks");
      catalogUrl.searchParams.set("limit", "12");
      catalogUrl.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,isbn,subject");
      try {
        const catalogResponse = await fetch(catalogUrl, {
          headers: { "User-Agent": "BookBridge/1.0 (community library project)" },
          signal: AbortSignal.timeout(4000)
        });
        if (!catalogResponse.ok) throw new Error(`Open Library returned ${catalogResponse.status}.`);
        const catalog = await catalogResponse.json() as { docs?: Array<Record<string, unknown>> };
        cached = {
          cachedAt: now,
          books: (catalog.docs || []).slice(0, 12).map(book => ({
            id: book.key,
            key: book.key,
            title: book.title || "Untitled",
            author: (Array.isArray(book.author_name) ? book.author_name : ["Unknown author"]).slice(0, 3).join(", "),
            category: catalogCategory(book.subject),
            status: "Catalog",
            year: book.first_publish_year || null,
            coverId: book.cover_i || null,
            isbn: Array.isArray(book.isbn) ? book.isbn[0] || null : null,
            ownerId: null,
            availability: "Unavailable",
            recommendationReason: fallbackCategory
              ? `A public-catalog suggestion related to ${fallbackCategory}`
              : "A public-catalog pick to get you started"
          }))
        };
        recommendationFallbackCache.set(cacheKey, cached);
      } catch {
        return json(200, {
          personalized: Boolean(user && favoriteCategories.length),
          fallback: true,
          recommendations: cached ? cached.books : []
        });
      }
    }
    return json(200, {
      personalized: Boolean(user && favoriteCategories.length),
      fallback: true,
      recommendations: cached.books
    });
  }

  return json(200, {
    personalized: Boolean(user && favoriteCategories.length),
    fallback: !user || favoriteCategories.length === 0,
    recommendations: recommendations.map(({ score: _score, ...book }) => book)
  });
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function adminDateRange(url: URL) {
  const today = new Date().toISOString().slice(0, 10);
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 11);
  const from = url.searchParams.get("from") || start.toISOString().slice(0, 10);
  const to = url.searchParams.get("to") || today;
  if (!validDate(from) || !validDate(to) || from > to) {
    return { error: "Choose a valid date range." } as const;
  }
  return {
    from,
    to,
    startAt: `${from}T00:00:00.000Z`,
    endAt: `${to}T23:59:59.999Z`
  };
}

async function sendAdminAnalytics(url: URL, csv = false): Promise<Response> {
  const range = adminDateRange(url);
  if ("error" in range) return json(400, { error: range.error });
  const { startAt, endAt } = range;

  const summary = await queryOne(
    `SELECT
       (SELECT COUNT(*)::int FROM users WHERE role = 'student' AND created_at BETWEEN $1 AND $2) AS "registeredUsers",
       (SELECT COUNT(*)::int FROM books JOIN users ON users.id = books.owner_id WHERE users.status = 'active' AND books.created_at BETWEEN $1 AND $2) AS "totalBooks",
       (SELECT COUNT(*)::int FROM books JOIN users ON users.id = books.owner_id WHERE users.status = 'active' AND books.availability = 'Available' AND books.created_at BETWEEN $1 AND $2) AS "availableBooks",
       (SELECT COUNT(*)::int FROM books JOIN users ON users.id = books.owner_id WHERE users.status = 'active' AND books.availability = 'Unavailable' AND books.created_at BETWEEN $1 AND $2) AS "unavailableBooks",
       (SELECT COUNT(*)::int FROM requests WHERE created_at BETWEEN $1 AND $2) AS "totalExchanges",
       (SELECT COUNT(*)::int FROM requests WHERE status = 'Completed' AND created_at BETWEEN $1 AND $2) AS "completedExchanges",
       (SELECT COUNT(*)::int FROM requests WHERE status = 'Pending' AND created_at BETWEEN $1 AND $2) AS "pendingExchanges"`,
    [startAt, endAt]
  );

  const categories = (await query<{ category: string; books: number }>(
    `SELECT books.category, COUNT(*)::int AS books
     FROM books JOIN users ON users.id = books.owner_id
     WHERE users.status = 'active' AND books.created_at BETWEEN $1 AND $2
     GROUP BY books.category ORDER BY books DESC, books.category ASC`,
    [startAt, endAt]
  )).rows;

  const mostRequested = (await query<{ bookId: number | null; title: string; requests: number }>(
    `SELECT requests.book_id AS "bookId", COALESCE(books.title, requests.book_title) AS title,
       COUNT(*)::int AS requests
     FROM requests LEFT JOIN books ON books.id = requests.book_id
     WHERE requests.created_at BETWEEN $1 AND $2
     GROUP BY requests.book_id, books.title, requests.book_title
     ORDER BY requests DESC, title ASC LIMIT 10`,
    [startAt, endAt]
  )).rows;

  const monthly = {
    registrations: (await query<{ month: string; total: number }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, COUNT(*)::int AS total
       FROM users WHERE role = 'student' AND created_at BETWEEN $1 AND $2
       GROUP BY month ORDER BY month`,
      [startAt, endAt]
    )).rows,
    listings: (await query<{ month: string; total: number }>(
      `SELECT to_char(books.created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, COUNT(*)::int AS total
       FROM books JOIN users ON users.id = books.owner_id
       WHERE users.status = 'active' AND books.created_at BETWEEN $1 AND $2
       GROUP BY month ORDER BY month`,
      [startAt, endAt]
    )).rows,
    exchanges: (await query<{ month: string; total: number }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, COUNT(*)::int AS total
       FROM requests WHERE created_at BETWEEN $1 AND $2
       GROUP BY month ORDER BY month`,
      [startAt, endAt]
    )).rows
  };

  const recentUsers = (await query(
    `SELECT id, name, email, status, created_at AS "createdAt"
     FROM users WHERE role = 'student' AND created_at BETWEEN $1 AND $2
     ORDER BY created_at DESC, id DESC LIMIT 8`,
    [startAt, endAt]
  )).rows;

  const recentBooks = (await query(
    `SELECT books.id, books.title, books.author, books.category, books.availability,
       books.created_at AS "createdAt", users.name AS "ownerName"
     FROM books JOIN users ON users.id = books.owner_id
     WHERE books.created_at BETWEEN $1 AND $2
     ORDER BY books.created_at DESC, books.id DESC LIMIT 8`,
    [startAt, endAt]
  )).rows;

  const report = { summary: summary || {}, categories, mostRequested, monthly, recentUsers, recentBooks };
  if (!csv) return json(200, { ...range, ...report });

  const rows: Array<Array<unknown>> = [
    ["Report", "BookBridge analytics"],
    ["From", range.from],
    ["To", range.to],
    ["Metric", "Value"],
    ...Object.entries(report.summary),
    [],
    ["Category", "Books"],
    ...report.categories.map(item => [item.category, item.books]),
    [],
    ["Most requested book", "Requests"],
    ...report.mostRequested.map(item => [item.title, item.requests]),
    [],
    ["Month", "Registrations", "Listings", "Exchanges"]
  ];
  const monthMap = new Map<string, { month: string; registrations: number; listings: number; exchanges: number }>();
  for (const [field, entries] of Object.entries(report.monthly)) {
    for (const entry of entries) {
      if (!monthMap.has(entry.month)) monthMap.set(entry.month, { month: entry.month, registrations: 0, listings: 0, exchanges: 0 });
      (monthMap.get(entry.month) as Record<string, unknown>)[field] = entry.total;
    }
  }
  for (const month of [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month))) {
    rows.push([month.month, month.registrations, month.listings, month.exchanges]);
  }
  const escapeCsv = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  return new Response(rows.map(row => row.map(escapeCsv).join(",")).join("\r\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="bookbridge-analytics.csv"',
      "Cache-Control": "no-store"
    }
  });
}

async function sendAdminUsers(url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const status = url.searchParams.get("status") || "All";
  if (!["All", "active", "suspended"].includes(status)) return json(400, { error: "Choose a valid account status." });

  const conditions = ["users.role = 'student'"];
  const params: unknown[] = [];
  const nextParam = (val: unknown) => {
    params.push(val);
    return `$${params.length}`;
  };
  if (status !== "All") conditions.push(`users.status = ${nextParam(status)}`);
  if (q) {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
    const p = nextParam(pattern);
    conditions.push(`(lower(users.name) LIKE ${p} ESCAPE '\\' OR lower(users.email) LIKE ${p} ESCAPE '\\')`);
  }
  const where = conditions.join(" AND ");
  const total = (await queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM users WHERE ${where}`, params))?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  const limitP = nextParam(pageSize);
  const offsetP = nextParam((currentPage - 1) * pageSize);
  const users = (await query(
    `SELECT users.id, users.name, users.email, users.status, users.created_at AS "createdAt",
       (SELECT COUNT(*)::int FROM books WHERE books.owner_id = users.id) AS "listedBooks",
       (SELECT COUNT(*)::int FROM requests WHERE requests.requester_id = users.id OR requests.owner_id_snapshot = users.id) AS exchanges
     FROM users WHERE ${where}
     ORDER BY users.created_at DESC, users.id DESC LIMIT ${limitP} OFFSET ${offsetP}`,
    params
  )).rows;
  return json(200, { users, total, page: currentPage, pageCount, pageSize });
}

async function sendAdminBooks(url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const params: unknown[] = [];
  const where = q ? "WHERE lower(books.title) LIKE $1 ESCAPE '\\' OR lower(books.author) LIKE $1 ESCAPE '\\'" : "";
  if (q) params.push(`%${q.toLowerCase().replace(/[\\%_]/g, ch => `\\${ch}`)}%`);
  const total = (await queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM books ${where}`, params))?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  params.push(pageSize, (currentPage - 1) * pageSize);
  const limitP = `$${params.length - 1}`;
  const offsetP = `$${params.length}`;
  const books = (await query(
    `SELECT books.id, books.title, books.author, books.category, books.availability,
       books.owner_id AS "ownerId", books.created_at AS "createdAt",
       COALESCE(users.name, 'BookBridge Library') AS "ownerName"
     FROM books LEFT JOIN users ON users.id = books.owner_id
     ${where}
     ORDER BY books.created_at DESC, books.id DESC LIMIT ${limitP} OFFSET ${offsetP}`,
    params
  )).rows;
  return json(200, { books, total, page: currentPage, pageCount, pageSize });
}

async function sendAdminReports(url: URL): Promise<Response> {
  const status = url.searchParams.get("status") || "All";
  if (!["All", "Open", "Reviewed", "Dismissed"].includes(status)) return json(400, { error: "Choose a valid report status." });
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const where = status === "All" ? "" : "WHERE reports.status = $1";
  const params: unknown[] = status === "All" ? [] : [status];
  const total = (await queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM reports ${where}`, params))?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  params.push(pageSize, (currentPage - 1) * pageSize);
  const limitP = `$${params.length - 1}`;
  const offsetP = `$${params.length}`;
  const reports = (await query(
    `SELECT reports.id, reports.book_id AS "bookId", reports.book_title AS "bookTitle",
       reports.reporter_id AS "reporterId", reports.reporter_name AS "reporterName",
       reports.reason, reports.details, reports.status, reports.created_at AS "createdAt",
       books.author, books.category, books.owner_id AS "ownerId",
       owner.name AS "ownerName", reports.admin_id AS "adminId"
     FROM reports LEFT JOIN books ON books.id = reports.book_id
     LEFT JOIN users AS owner ON owner.id = books.owner_id
     ${where}
     ORDER BY CASE reports.status WHEN 'Open' THEN 0 ELSE 1 END, reports.created_at DESC, reports.id DESC
     LIMIT ${limitP} OFFSET ${offsetP}`,
    params
  )).rows;
  return json(200, { reports, total, page: currentPage, pageCount, pageSize });
}

async function requireAdmin(req: Request): Promise<{ admin: AuthUser } | { error: Response }> {
  const user = await readUser(req);
  if (!user) return { error: json(401, { error: "Sign in with an administrator account." }) };
  if (user.role !== "admin") return { error: json(403, { error: "Administrator access is required." }) };
  return { admin: user };
}

export default async (req: Request, context: Context) => {
  try {
    const url = new URL(req.url);
    const method = req.method;
    const route = url.pathname;

    if (["POST", "PATCH", "DELETE"].includes(method)) {
      const origin = req.headers.get("origin");
      const host = req.headers.get("host") || url.host;
      if (origin && new URL(origin).host !== host) {
        return json(403, { error: "Cross-origin request blocked." });
      }
    }

    const user = await readUser(req);

    if (method === "GET" && route === "/api/me") {
      return json(200, {
        user: user ? safeUser(user) : null,
        ...(isLocalDevContext() ? { devMode: true } : {})
      });
    }

    if (method === "GET" && route === "/api/admin/me") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      const { admin } = auth;
      return json(200, { user: { id: admin.id, name: admin.name, email: admin.email, role: admin.role } });
    }
    if (method === "GET" && route === "/api/admin/analytics") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      return await sendAdminAnalytics(url);
    }
    if (method === "GET" && route === "/api/admin/analytics.csv") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      return await sendAdminAnalytics(url, true);
    }
    if (method === "GET" && route === "/api/admin/users") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      return await sendAdminUsers(url);
    }

    const adminUserMatch = route.match(/^\/api\/admin\/users\/(\d+)$/);
    if (method === "GET" && adminUserMatch) {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      const targetId = Number(adminUserMatch[1]);
      const target = await queryOne(
        'SELECT id, name, email, role, status, created_at AS "createdAt" FROM users WHERE id = $1',
        [targetId]
      );
      if (!target) return json(404, { error: "User not found." });
      const books = (await query(
        'SELECT id, title, author, category, availability, created_at AS "createdAt" FROM books WHERE owner_id = $1 ORDER BY created_at DESC, id DESC LIMIT 10',
        [targetId]
      )).rows;
      const exchanges = (await query(
        'SELECT id, book_title AS title, status, created_at AS "createdAt" FROM requests WHERE requester_id = $1 OR owner_id_snapshot = $1 ORDER BY created_at DESC, id DESC LIMIT 10',
        [targetId]
      )).rows;
      return json(200, { user: target, books, exchanges });
    }

    if (method === "GET" && route === "/api/admin/books") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      return await sendAdminBooks(url);
    }
    if (method === "GET" && route === "/api/admin/reports") {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      return await sendAdminReports(url);
    }

    if (method === "GET" && route === "/api/stats") return await sendStats();
    if (method === "GET" && route === "/api/recommendations") return await sendRecommendations(user);
    if (method === "GET" && route === "/api/wishlist") {
      if (!user) return json(401, { error: "Sign in to view your wishlist." });
      return await sendWishlist(user);
    }

    const bookReviewsMatch = route.match(/^\/api\/books\/(\d+)\/reviews$/);
    if (method === "GET" && bookReviewsMatch) {
      const bookId = Number(bookReviewsMatch[1]);
      if (!(await queryOne("SELECT id FROM books WHERE id = $1", [bookId]))) {
        return json(404, { error: "Book not found." });
      }
      return await sendBookReviews(user, bookId, url.searchParams.get("page"), url.searchParams.get("limit"));
    }

    if (method === "GET" && route === "/api/book-requests") return await sendBookRequests(user);
    if (method === "GET" && route === "/api/notifications") {
      if (!user) return json(401, { error: "Sign in to view notifications." });
      return await sendNotifications(user);
    }

    if (method === "GET" && route === "/api/catalog") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
      const page = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
      if (q.length < 2) return json(400, { error: "Enter at least two characters to search the catalog." });
      const isbnQuery = q.replace(/[\s-]/g, "").toUpperCase();
      const isIsbnSearch = /^(?:\d{10}|\d{13})$/.test(isbnQuery);
      const cacheKey = `${isIsbnSearch ? isbnQuery : q.toLowerCase()}:${page}`;
      const cached = catalogResponseCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < CATALOG_CACHE_LIFETIME_MS) {
        return json(200, cached.data);
      }
      const catalogUrl = new URL("https://openlibrary.org/search.json");
      catalogUrl.searchParams.set(isIsbnSearch ? "isbn" : "q", isIsbnSearch ? isbnQuery : q);
      catalogUrl.searchParams.set("page", String(page));
      catalogUrl.searchParams.set("limit", "24");
      catalogUrl.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,isbn,subject");
      let catalogResponse: Response;
      try {
        catalogResponse = await fetch(catalogUrl, {
          headers: { "User-Agent": "BookBridge/1.0 (community library project)" },
          signal: AbortSignal.timeout(4000)
        });
      } catch {
        return json(200, { page, pageSize: 24, total: 0, results: [], catalogOffline: true });
      }
      if (!catalogResponse.ok) {
        return json(200, { page, pageSize: 24, total: 0, results: [], catalogOffline: true });
      }
      const catalog = await catalogResponse.json() as { numFound?: number; docs?: Array<Record<string, unknown>> };
      const results = (catalog.docs || []).map(book => ({
        id: book.key,
        key: book.key,
        title: book.title || "Untitled",
        author: (Array.isArray(book.author_name) ? book.author_name : ["Unknown author"]).slice(0, 3).join(", "),
        category: catalogCategory(book.subject),
        status: "Catalog",
        year: book.first_publish_year || null,
        coverId: book.cover_i || null,
        isbn: Array.isArray(book.isbn) ? book.isbn[0] || null : null,
        mine: false,
        catalogRecord: true
      }));
      const data = { page, pageSize: 24, total: catalog.numFound || 0, results };
      if (catalogResponseCache.size >= 100) {
        const firstKey = catalogResponseCache.keys().next().value;
        if (firstKey) catalogResponseCache.delete(firstKey);
      }
      catalogResponseCache.set(cacheKey, { data, cachedAt: Date.now() });
      return json(200, data);
    }

    if (method === "GET" && route === "/api/books") return await sendBooks(user);
    if (method === "GET" && route === "/api/books/search") return await sendBookSearch(user, url);
    if (method === "GET" && route === "/api/requests") {
      if (!user) return json(401, { error: "Sign in to view requests." });
      return await sendRequests(user);
    }
    if (method === "GET" && route === "/api/conversations") {
      if (!user) return json(401, { error: "Sign in to view conversations." });
      return await sendConversations(user);
    }

    const conversationMessagesMatch = route.match(/^\/api\/conversations\/(\d+)\/messages$/);
    if (method === "GET" && conversationMessagesMatch) {
      if (!user) return json(401, { error: "Sign in to view conversations." });
      return await sendConversationMessages(user, Number(conversationMessagesMatch[1]), url);
    }

    if (method === "POST" && route === "/api/verify-email") {
      const body = await readBody(req);
      const token = typeof body.token === "string" ? body.token : "";
      if (token.length < 20 || token.length > 200) return json(400, { error: "This verification link is invalid or has expired." });
      const limited = allowAuthAttempt(req, context, "verify-email", hashToken(token), { ip: 60, identity: 8 });
      if (limited) return limited;
      const tokenHash = hashToken(token);
      const record = await queryOne<{ userId: number }>(
        'SELECT user_id AS "userId" FROM email_verification_tokens WHERE token_hash = $1 AND expires_at > $2',
        [tokenHash, Date.now()]
      );
      if (!record) {
        await query("DELETE FROM email_verification_tokens WHERE token_hash = $1", [tokenHash]);
        return json(400, { error: "This verification link is invalid or has expired." });
      }
      await withTransaction(async client => {
        await client.query("UPDATE users SET email_verified_at = NOW() WHERE id = $1 AND status = 'active'", [record.userId]);
        await client.query("DELETE FROM email_verification_tokens WHERE token_hash = $1", [tokenHash]);
      });
      return json(200, { verified: true });
    }

    if (method === "POST" && route === "/api/resend-verification") {
      if (!isSmtpConfigured() && !isLocalDevContext()) {
        return json(503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
      }
      const body = await readBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: "Enter a valid email address." });
      const limited = allowAuthAttempt(req, context, "resend-verification", email, { ip: 30, identity: 3 });
      if (limited) return limited;
      const account = await queryOne<{ id: number; name: string; email: string }>(
        "SELECT id, name, email FROM users WHERE email = $1 AND status = 'active' AND email_verified_at IS NULL",
        [email]
      );
      if (account) {
        const token = await createVerificationToken(account.id);
        try {
          const link = appUrl(req, "/verify-email", { token });
          await sendEmail({
            to: account.email,
            subject: "Verify your BookBridge email",
            text: `Hello ${account.name},\n\nVerify your email address to activate your BookBridge account:\n${link}\n\nThis link expires in 24 hours.`
          });
        } catch (error) {
          await query("DELETE FROM email_verification_tokens WHERE user_id = $1", [account.id]);
          console.error("Could not send verification email:", error);
        }
      }
      return json(200, { message: "If the account needs verification, an email has been sent." });
    }

    if (method === "POST" && route === "/api/forgot-password") {
      if (!isSmtpConfigured() && !isLocalDevContext()) {
        return json(503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
      }
      const body = await readBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: "Enter a valid email address." });
      const limited = allowAuthAttempt(req, context, "forgot-password", email, { ip: 30, identity: 5 });
      if (limited) return limited;
      const account = await queryOne<{ id: number; name: string; email: string }>(
        "SELECT id, name, email FROM users WHERE email = $1 AND status = 'active' AND email_verified_at IS NOT NULL",
        [email]
      );
      if (account) {
        const token = await createPasswordResetToken(account.id);
        try {
          const link = appUrl(req, "/account-recovery", { token });
          await sendEmail({
            to: account.email,
            subject: "Reset your BookBridge password",
            text: `Hello ${account.name},\n\nUse this link to set a new BookBridge password:\n${link}\n\nThis single-use link expires in 60 minutes.`
          });
        } catch (error) {
          await query("DELETE FROM password_reset_tokens WHERE user_id = $1", [account.id]);
          console.error("Could not send password reset email:", error);
        }
      }
      return json(200, { message: "If an active account matches that email, a reset link has been sent." });
    }

    if (method === "POST" && route === "/api/reset-password") {
      const body = await readBody(req);
      const token = typeof body.token === "string" ? body.token : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 10 || password.length > 128) return json(400, { error: "Password must be between 10 and 128 characters." });
      if (token.length < 20 || token.length > 200) return json(400, { error: "This password reset link is invalid or has expired." });
      const tokenHash = hashToken(token);
      const limited = allowAuthAttempt(req, context, "reset-password", tokenHash, { ip: 30, identity: 5 });
      if (limited) return limited;
      const reset = await queryOne<{ userId: number }>(
        `SELECT password_reset_tokens.user_id AS "userId"
         FROM password_reset_tokens JOIN users ON users.id = password_reset_tokens.user_id
         WHERE password_reset_tokens.token_hash = $1 AND password_reset_tokens.expires_at > $2 AND users.status = 'active'`,
        [tokenHash, Date.now()]
      );
      if (!reset) {
        await query("DELETE FROM password_reset_tokens WHERE token_hash = $1", [tokenHash]);
        return json(400, { error: "This password reset link is invalid or has expired." });
      }
      const { salt, hash } = await hashPassword(password);
      await withTransaction(async client => {
        await client.query("UPDATE users SET password_salt = $1, password_hash = $2 WHERE id = $3", [salt, hash, reset.userId]);
        await client.query("DELETE FROM password_reset_tokens WHERE token_hash = $1", [tokenHash]);
        await client.query("DELETE FROM sessions WHERE user_id = $1", [reset.userId]);
      });
      return json(200, { reset: true });
    }

    if (method === "POST" && route === "/api/admin/login") {
      const body = await readBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const limited = allowAuthAttempt(req, context, "admin-login", email);
      if (limited) return limited;
      const account = await queryOne<{
        id: number; name: string; email: string; role: string; status: string;
        email_verified_at: string | null; password_salt: string; password_hash: string;
      }>("SELECT id, name, email, role, status, email_verified_at, password_salt, password_hash FROM users WHERE email = $1", [email]);
      if (!account || account.role !== "admin" || account.status !== "active" || !account.email_verified_at || password.length > 128) {
        return json(401, { error: "Administrator email or password is incorrect." });
      }
      const { hash } = await hashPassword(password, account.password_salt);
      const expected = Buffer.from(account.password_hash, "hex");
      const actual = Buffer.from(hash, "hex");
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        return json(401, { error: "Administrator email or password is incorrect." });
      }
      const token = await createSession(account.id);
      return json(200, { user: { id: account.id, name: account.name, email: account.email, role: account.role } }, {
        "Set-Cookie": sessionCookie(req, token)
      });
    }

    if (method === "POST" && conversationMessagesMatch) {
      if (!user) return json(401, { error: "Sign in to send messages." });
      const conversationId = Number(conversationMessagesMatch[1]);
      if (!(await getConversationForUser(conversationId, user.id))) return json(404, { error: "Conversation not found." });
      const body = await readBody(req);
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!content || content.length > 2000) return json(400, { error: "Message must be between 1 and 2,000 characters." });
      const inserted = await queryOne<{ id: number }>(
        "INSERT INTO messages (conversation_id, sender_id, content) VALUES ($1, $2, $3) RETURNING id",
        [conversationId, user.id, content]
      );
      const message = await queryOne(
        `SELECT messages.id, messages.sender_id AS "senderId", users.name AS "senderName",
           messages.content, messages.created_at AS "createdAt", messages.read_at AS "readAt"
         FROM messages JOIN users ON users.id = messages.sender_id WHERE messages.id = $1`,
        [inserted?.id]
      );
      return json(201, { ...message, mine: true });
    }

    const conversationReadMatch = route.match(/^\/api\/conversations\/(\d+)\/read$/);
    if (method === "PATCH" && conversationReadMatch) {
      if (!user) return json(401, { error: "Sign in to update messages." });
      const conversationId = Number(conversationReadMatch[1]);
      if (!(await getConversationForUser(conversationId, user.id))) return json(404, { error: "Conversation not found." });
      const result = await query(
        "UPDATE messages SET read_at = NOW() WHERE conversation_id = $1 AND sender_id != $2 AND read_at IS NULL",
        [conversationId, user.id]
      );
      return json(200, { updated: result.rowCount || 0 });
    }

    const reportMatch = route.match(/^\/api\/books\/(\d+)\/report$/);
    if (method === "POST" && reportMatch) {
      if (!user) return json(401, { error: "Sign in to report a listing." });
      const bookId = Number(reportMatch[1]);
      const book = await queryOne<{ id: number; title: string; ownerId: number | null }>(
        'SELECT id, title, owner_id AS "ownerId" FROM books WHERE id = $1',
        [bookId]
      );
      if (!book) return json(404, { error: "Book listing not found." });
      if (book.ownerId === user.id) return json(400, { error: "You cannot report your own listing." });
      const body = await readBody(req);
      const reason = typeof body.reason === "string" ? body.reason : "";
      const details = typeof body.details === "string" ? body.details.trim() : "";
      if (!["Inappropriate", "Misleading", "Unavailable", "Other"].includes(reason)) {
        return json(400, { error: "Choose a valid report reason." });
      }
      if (details.length > 500) return json(400, { error: "Report details must be 500 characters or fewer." });
      try {
        const result = await queryOne<{ id: number }>(
          `INSERT INTO reports (book_id, book_title, reporter_id, reporter_name, reason, details)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [book.id, book.title, user.id, user.name, reason, details]
        );
        return json(201, { id: result?.id, submitted: true });
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") {
          return json(409, { error: "You already have an open report for this listing." });
        }
        throw error;
      }
    }

    if (method === "PATCH" && adminUserMatch) {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      const { admin } = auth;
      const targetId = Number(adminUserMatch[1]);
      const target = await queryOne<{ id: number; role: string; status: string }>(
        "SELECT id, role, status FROM users WHERE id = $1",
        [targetId]
      );
      if (!target) return json(404, { error: "User not found." });
      const body = await readBody(req);
      const status = typeof body.status === "string" ? body.status : "";
      if (!["active", "suspended"].includes(status)) return json(400, { error: "Choose a valid account status." });
      if (targetId === admin.id && status === "suspended") return json(409, { error: "You cannot suspend your own administrator account." });
      if (target.role === "admin" && target.status === "active" && status === "suspended") {
        const activeAdmins = (await queryOne<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND status = 'active'"
        ))?.count || 0;
        if (activeAdmins <= 1) return json(409, { error: "The last active administrator cannot be suspended." });
      }
      await withTransaction(async client => {
        await client.query("UPDATE users SET status = $1 WHERE id = $2", [status, targetId]);
        if (status === "suspended") await client.query("DELETE FROM sessions WHERE user_id = $1", [targetId]);
        await client.query(
          "INSERT INTO admin_audit_log (admin_id, action, target_type, target_id) VALUES ($1, $2, 'user', $3)",
          [admin.id, status === "suspended" ? "suspend_user" : "reactivate_user", targetId]
        );
      });
      return json(200, { id: targetId, status });
    }

    const adminReportMatch = route.match(/^\/api\/admin\/reports\/(\d+)$/);
    if (method === "PATCH" && adminReportMatch) {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      const { admin } = auth;
      const reportId = Number(adminReportMatch[1]);
      if (!(await queryOne("SELECT id FROM reports WHERE id = $1", [reportId]))) {
        return json(404, { error: "Report not found." });
      }
      const body = await readBody(req);
      const status = typeof body.status === "string" ? body.status : "";
      if (!["Open", "Reviewed", "Dismissed"].includes(status)) return json(400, { error: "Choose a valid report status." });
      await query("UPDATE reports SET status = $1, admin_id = $2, updated_at = NOW() WHERE id = $3", [status, admin.id, reportId]);
      await query(
        "INSERT INTO admin_audit_log (admin_id, action, target_type, target_id) VALUES ($1, $2, 'report', $3)",
        [admin.id, `report_${status.toLowerCase()}`, reportId]
      );
      return json(200, { id: reportId, status });
    }

    const adminBookMatch = route.match(/^\/api\/admin\/books\/(\d+)$/);
    if (method === "DELETE" && adminBookMatch) {
      const auth = await requireAdmin(req);
      if ("error" in auth) return auth.error;
      const { admin } = auth;
      const bookId = Number(adminBookMatch[1]);
      const book = await queryOne<{ id: number; title: string; coverPath: string | null }>(
        'SELECT id, title, cover_path AS "coverPath" FROM books WHERE id = $1',
        [bookId]
      );
      if (!book) return json(404, { error: "Book listing not found." });
      const acceptedRequest = await queryOne("SELECT id FROM requests WHERE book_id = $1 AND status = 'Accepted'", [bookId]);
      if (acceptedRequest) return json(409, { error: "Complete or resolve the accepted exchange before removing this listing." });
      const pending = (await query<{ id: number; requesterId: number }>(
        'SELECT id, requester_id AS "requesterId" FROM requests WHERE book_id = $1 AND status = \'Pending\'',
        [bookId]
      )).rows;
      await withTransaction(async client => {
        for (const reqRow of pending) {
          await notifyUser(client, context, reqRow.requesterId, "listing_removed", "A book listing you requested was removed by an administrator.", {
            bookId,
            exchangeRequestId: reqRow.id
          });
        }
        await client.query("DELETE FROM requests WHERE book_id = $1 AND status = 'Pending'", [bookId]);
        await client.query("DELETE FROM books WHERE id = $1", [bookId]);
        await client.query(
          "INSERT INTO admin_audit_log (admin_id, action, target_type, target_id, details) VALUES ($1, 'remove_book', 'book', $2, $3)",
          [admin.id, bookId, book.title.slice(0, 500)]
        );
      });
      await removeCover(book.coverPath);
      return json(200, { deleted: true });
    }

    if (method === "POST" && route === "/api/wishlist") {
      if (!user) return json(401, { error: "Sign in to save books to your wishlist." });
      const body = await readBody(req);
      const bookId = Number(body.bookId);
      if (!Number.isSafeInteger(bookId) || bookId < 1) return json(400, { error: "Choose a valid book." });
      if (!(await queryOne("SELECT id FROM books WHERE id = $1", [bookId]))) return json(404, { error: "Book not found." });
      try {
        await query("INSERT INTO wishlists (user_id, book_id) VALUES ($1, $2)", [user.id, bookId]);
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") {
          return json(409, { error: "This book is already in your wishlist." });
        }
        throw error;
      }
      return json(201, { saved: true });
    }

    const bookViewMatch = route.match(/^\/api\/books\/(\d+)\/view$/);
    if (method === "POST" && bookViewMatch) {
      if (!user) return json(401, { error: "Sign in to save your reading activity." });
      const bookId = Number(bookViewMatch[1]);
      if (!(await queryOne("SELECT id FROM books WHERE id = $1", [bookId]))) return json(404, { error: "Book not found." });
      await query(
        `INSERT INTO book_views (user_id, book_id, viewed_at) VALUES ($1, $2, NOW())
         ON CONFLICT(user_id, book_id) DO UPDATE SET viewed_at = NOW()`,
        [user.id, bookId]
      );
      return json(200, { recorded: true });
    }

    if (method === "POST" && bookReviewsMatch) {
      if (!user) return json(401, { error: "Sign in to write a review." });
      const bookId = Number(bookReviewsMatch[1]);
      if (!(await queryOne("SELECT id FROM books WHERE id = $1", [bookId]))) return json(404, { error: "Book not found." });
      const body = await readBody(req);
      const rating = Number(body.rating);
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return json(400, { error: "Choose a rating from 1 to 5 stars." });
      if (content.length < 10 || content.length > 1200) return json(400, { error: "Review text must be between 10 and 1,200 characters." });
      try {
        await query("INSERT INTO reviews (book_id, user_id, rating, content) VALUES ($1, $2, $3, $4)", [bookId, user.id, rating, content]);
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") {
          return json(409, { error: "You already reviewed this book. Edit your existing review instead." });
        }
        throw error;
      }
      return await sendBookReviews(user, bookId, "1", "10");
    }

    if (method === "POST" && route === "/api/register") {
      const body = await readBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const limited = allowAuthAttempt(req, context, "register", email, { ip: 30, identity: 5 });
      if (limited) return limited;
      if (name.length < 2 || name.length > 60) return json(400, { error: "Name must be between 2 and 60 characters." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: "Enter a valid email address." });
      if (password.length < 10 || password.length > 128) return json(400, { error: "Password must be between 10 and 128 characters." });
      if (!isSmtpConfigured() && !isLocalDevContext()) {
        return json(503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
      }
      const { salt, hash } = await hashPassword(password);
      let newUser: { id: number; name: string; email: string } | null = null;
      let verificationToken = "";
      try {
        await withTransaction(async client => {
          const inserted = await client.query<{ id: number; name: string; email: string }>(
            "INSERT INTO users (name, email, password_salt, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, name, email",
            [name, email, salt, hash]
          );
          newUser = inserted.rows[0];
          const token = crypto.randomBytes(32).toString("base64url");
          await client.query("DELETE FROM email_verification_tokens WHERE user_id = $1", [newUser.id]);
          await client.query("INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [
            hashToken(token),
            newUser.id,
            Date.now() + VERIFICATION_TOKEN_LIFETIME_MS
          ]);
          verificationToken = token;
        });
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") {
          return json(202, { verificationRequired: true });
        }
        throw error;
      }
      if (!newUser) return json(500, { error: "Could not create account." });
      const createdUser = newUser as { id: number; name: string; email: string };
      try {
        const link = appUrl(req, "/verify-email", { token: verificationToken });
        await sendEmail({
          to: createdUser.email,
          subject: "Verify your BookBridge email",
          text: `Hello ${createdUser.name},\n\nVerify your email address to activate your BookBridge account:\n${link}\n\nThis link expires in 24 hours.`
        });
      } catch (error) {
        await query("DELETE FROM users WHERE id = $1 AND email_verified_at IS NULL", [createdUser.id]);
        console.error("Could not send verification email:", error);
        return json(503, { error: "Your account could not be activated because its verification email could not be sent. Please try again later." });
      }
      return json(202, {
        user: { id: createdUser.id, name: createdUser.name, email: createdUser.email },
        verificationRequired: true,
        ...(isLocalDevContext() ? { devVerificationUrl: appUrl(req, "/verify-email", { token: verificationToken }) } : {})
      });
    }

    if (method === "POST" && route === "/api/login") {
      const body = await readBody(req);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const limited = allowAuthAttempt(req, context, "login", email);
      if (limited) return limited;
      const account = await queryOne<{
        id: number; name: string; email: string; status: string;
        email_verified_at: string | null; password_salt: string; password_hash: string;
      }>("SELECT id, name, email, status, email_verified_at, password_salt, password_hash FROM users WHERE email = $1", [email]);
      if (!account || account.status !== "active" || password.length > 128) {
        return json(401, { error: "Email or password is incorrect." });
      }
      const { hash } = await hashPassword(password, account.password_salt);
      const expected = Buffer.from(account.password_hash, "hex");
      const actual = Buffer.from(hash, "hex");
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        return json(401, { error: "Email or password is incorrect." });
      }
      if (!account.email_verified_at) {
        return json(401, {
          error: "Please verify your email address before signing in. Check your inbox (and Spam folder) or resend the verification email.",
          needsVerification: true
        });
      }
      const token = await createSession(account.id);
      return json(200, { user: { id: account.id, name: account.name, email: account.email } }, {
        "Set-Cookie": sessionCookie(req, token)
      });
    }

    if (method === "POST" && route === "/api/logout") {
      const token = parseCookies(req).bb_session;
      if (token) await query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
      return json(200, { user: null }, { "Set-Cookie": sessionCookie(req, "", 0) });
    }

    if (method === "POST" && route === "/api/books") {
      if (!user) return json(401, { error: "Sign in to list a book." });
      const body = await readBody(req, 1_500_000);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const author = typeof body.author === "string" ? body.author.trim() : "";
      const isbn = normalizeIsbn(body.isbn);
      const category = typeof body.category === "string" ? body.category : "";
      const status = typeof body.status === "string" ? body.status : "";
      const description = typeof body.description === "string" ? body.description.trim() : "";
      if (!title || title.length > 100) return json(400, { error: "Book title is required (up to 100 characters)." });
      if (!author || author.length > 80) return json(400, { error: "Author is required (up to 80 characters)." });
      if (description.length > 1000) return json(400, { error: "Description must be 1,000 characters or fewer." });
      if (!CATEGORIES.has(category) || !["Available", "Exchange"].includes(status)) {
        return json(400, { error: "Choose a valid category and listing type." });
      }
      const icons: Record<string, string> = { Programming: "💻", Science: "🔬", Literature: "📖", Education: "🎓", Engineering: "⚙️", Other: "📘" };
      const tones = ["green", "peach", "blue", "lilac", "yellow", "pink"];
      const coverPath = await saveCover(body.coverDataUrl);
      try {
        await withTransaction(async client => {
          const inserted = await client.query<{ id: number }>(
            `INSERT INTO books (title, author, isbn, category, listing_type, icon, tone, owner_id, description, cover_path)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [title, author, isbn, category, status, icons[category], tones[crypto.randomInt(tones.length)], user.id, description, coverPath]
          );
          await fulfillWantedRequests(client, context, title, inserted.rows[0].id);
        });
      } catch (error) {
        await removeCover(coverPath);
        throw error;
      }
      return await sendBooks(user);
    }

    const bookMatch = route.match(/^\/api\/books\/(\d+)$/);
    if (bookMatch && method === "PATCH") {
      if (!user) return json(401, { error: "Sign in to edit a book listing." });
      const body = await readBody(req, 1_500_000);
      const bookId = Number(bookMatch[1]);
      const book = await queryOne<Record<string, unknown>>("SELECT * FROM books WHERE id = $1 AND owner_id = $2", [bookId, user.id]);
      if (!book) return json(404, { error: "Your book listing was not found." });
      const title = typeof body.title === "string" ? body.title.trim() : String(book.title);
      const author = typeof body.author === "string" ? body.author.trim() : String(book.author);
      const isbn = body.isbn === undefined ? (book.isbn as string | null) : normalizeIsbn(body.isbn);
      const category = typeof body.category === "string" ? body.category : String(book.category);
      const status = typeof body.status === "string" ? body.status : String(book.listing_type);
      const description = typeof body.description === "string" ? body.description.trim() : String(book.description);
      const availability = typeof body.availability === "string" ? body.availability : String(book.availability);
      if (!title || title.length > 100) return json(400, { error: "Book title is required (up to 100 characters)." });
      if (!author || author.length > 80) return json(400, { error: "Author is required (up to 80 characters)." });
      if (description.length > 1000) return json(400, { error: "Description must be 1,000 characters or fewer." });
      if (!CATEGORIES.has(category) || !["Available", "Exchange"].includes(status) || !["Available", "Unavailable"].includes(availability)) {
        return json(400, { error: "Choose a valid category, listing type, and availability." });
      }
      if (availability === "Unavailable" && book.availability !== "Unavailable") {
        const pendingRequest = await queryOne("SELECT id FROM requests WHERE book_id = $1 AND status IN ('Pending', 'Accepted')", [bookId]);
        if (pendingRequest) return json(409, { error: "Resolve open exchange requests before marking this listing unavailable." });
      }
      let coverPath = book.cover_path as string | null;
      if (typeof body.coverDataUrl === "string" && body.coverDataUrl) coverPath = await saveCover(body.coverDataUrl);
      else if (body.removeCover === true) coverPath = null;
      try {
        await withTransaction(async client => {
          await client.query(
            `UPDATE books SET title = $1, author = $2, isbn = $3, category = $4, listing_type = $5,
               description = $6, availability = $7, cover_path = $8 WHERE id = $9 AND owner_id = $10`,
            [title, author, isbn, category, status, description, availability, coverPath, bookId, user.id]
          );
          if (availability === "Available" &&
            (book.availability !== "Available" || title.toLowerCase() !== String(book.title).toLowerCase())) {
            await fulfillWantedRequests(client, context, title, bookId);
          }
        });
      } catch (error) {
        if (coverPath !== book.cover_path) await removeCover(coverPath);
        throw error;
      }
      if (coverPath !== book.cover_path) await removeCover(book.cover_path as string | null);
      return await sendBooks(user);
    }

    if (bookMatch && method === "DELETE") {
      if (!user) return json(401, { error: "Sign in to delete a book listing." });
      const bookId = Number(bookMatch[1]);
      const book = await queryOne<{ id: number; coverPath: string | null }>(
        'SELECT id, cover_path AS "coverPath" FROM books WHERE id = $1 AND owner_id = $2',
        [bookId, user.id]
      );
      if (!book) return json(404, { error: "Your book listing was not found." });
      const acceptedRequest = await queryOne("SELECT id FROM requests WHERE book_id = $1 AND status = 'Accepted'", [bookId]);
      if (acceptedRequest) return json(409, { error: "This listing has an accepted exchange. Mark the exchange complete before deleting it." });
      const pendingRequests = (await query<{ id: number; requesterId: number }>(
        'SELECT id, requester_id AS "requesterId" FROM requests WHERE book_id = $1 AND status = \'Pending\'',
        [bookId]
      )).rows;
      await withTransaction(async client => {
        for (const reqRow of pendingRequests) {
          await notifyUser(client, context, reqRow.requesterId, "listing_removed", "A book listing you requested was removed by its owner.", { bookId });
        }
        await client.query("DELETE FROM requests WHERE book_id = $1 AND status = 'Pending'", [bookId]);
        await client.query("DELETE FROM books WHERE id = $1 AND owner_id = $2", [bookId, user.id]);
      });
      await removeCover(book.coverPath);
      return json(200, { deleted: true });
    }

    if (method === "POST" && route === "/api/requests") {
      if (!user) return json(401, { error: "Sign in to request a book." });
      const body = await readBody(req);
      const bookId = Number(body.bookId);
      if (!Number.isSafeInteger(bookId) || bookId < 1) return json(400, { error: "Choose a valid book." });
      const book = await queryOne<{
        id: number; owner_id: number | null; title: string; availability: string;
        ownerName: string | null; ownerStatus: string | null;
      }>(
        `SELECT books.id, books.owner_id, books.title, books.availability,
           users.name AS "ownerName", users.status AS "ownerStatus"
         FROM books LEFT JOIN users ON users.id = books.owner_id WHERE books.id = $1`,
        [bookId]
      );
      if (!book) return json(404, { error: "That book is no longer listed." });
      if (!book.owner_id) return json(409, { error: "This catalog record has no community copy yet." });
      if (book.ownerStatus !== "active") return json(409, { error: "This listing is not currently available for exchange." });
      if (book.owner_id === user.id) return json(400, { error: "You cannot request your own book." });
      if (book.availability !== "Available") return json(409, { error: "This book is currently unavailable." });
      try {
        await withTransaction(async client => {
          const inserted = await client.query<{ id: number }>(
            `INSERT INTO requests (book_id, requester_id, book_title, owner_id_snapshot, owner_name_snapshot)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [bookId, user.id, book.title, book.owner_id, book.ownerName || "BookBridge Library"]
          );
          await notifyUser(client, context, book.owner_id, "exchange_request", `${user.name} requested "${book.title}".`, {
            bookId,
            exchangeRequestId: inserted.rows[0].id
          });
        });
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") {
          return json(409, { error: "You have already requested this book." });
        }
        throw error;
      }
      return await sendRequests(user);
    }

    if (method === "POST" && route === "/api/book-requests") {
      if (!user) return json(401, { error: "Sign in to request an unavailable book." });
      const body = await readBody(req);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const author = typeof body.author === "string" ? body.author.trim() : "";
      const category = typeof body.category === "string" ? body.category : "";
      const notes = typeof body.notes === "string" ? body.notes.trim() : "";
      if (title.length < 2 || title.length > 100) return json(400, { error: "Book title must be between 2 and 100 characters." });
      if (author.length > 80 || notes.length > 500) return json(400, { error: "Author or notes exceed the allowed length." });
      if (!CATEGORIES.has(category)) return json(400, { error: "Choose a valid category." });
      const availableCopy = await queryOne(
        "SELECT id FROM books WHERE lower(trim(title)) = lower(trim($1)) AND owner_id IS NOT NULL AND availability = 'Available' LIMIT 1",
        [title]
      );
      if (availableCopy) return json(409, { error: "A community copy is already available. Request it from the library instead." });
      const existing = await queryOne(
        "SELECT id FROM book_requests WHERE requester_id = $1 AND status = 'Open' AND lower(trim(title)) = lower(trim($2))",
        [user.id, title]
      );
      if (existing) return json(409, { error: "You already have an open request for that title." });
      const inserted = await queryOne<{ id: number }>(
        "INSERT INTO book_requests (requester_id, title, author, category, notes) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [user.id, title, author, category, notes]
      );
      return json(201, { id: inserted?.id });
    }

    const wantedMatch = route.match(/^\/api\/book-requests\/(\d+)$/);
    if (method === "DELETE" && wantedMatch) {
      if (!user) return json(401, { error: "Sign in to cancel a book request." });
      const result = await query(
        "UPDATE book_requests SET status = 'Cancelled' WHERE id = $1 AND requester_id = $2 AND status = 'Open'",
        [Number(wantedMatch[1]), user.id]
      );
      if (!result.rowCount) return json(404, { error: "Open book request not found." });
      return json(200, { cancelled: true });
    }

    if (method === "PATCH" && route === "/api/notifications/read-all") {
      if (!user) return json(401, { error: "Sign in to update notifications." });
      await query("UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL", [user.id]);
      return json(200, { updated: true });
    }

    const wishlistMatch = route.match(/^\/api\/wishlist\/(\d+)$/);
    if (method === "DELETE" && wishlistMatch) {
      if (!user) return json(401, { error: "Sign in to update your wishlist." });
      const result = await query("DELETE FROM wishlists WHERE user_id = $1 AND book_id = $2", [user.id, Number(wishlistMatch[1])]);
      if (!result.rowCount) return json(404, { error: "Wishlist item not found." });
      return json(200, { removed: true });
    }

    const reviewMatch = route.match(/^\/api\/reviews\/(\d+)$/);
    if (reviewMatch && method === "PATCH") {
      if (!user) return json(401, { error: "Sign in to edit your review." });
      const review = await queryOne<{ id: number; bookId: number }>(
        'SELECT id, book_id AS "bookId" FROM reviews WHERE id = $1 AND user_id = $2',
        [Number(reviewMatch[1]), user.id]
      );
      if (!review) return json(404, { error: "Your review was not found." });
      const body = await readBody(req);
      const rating = Number(body.rating);
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return json(400, { error: "Choose a rating from 1 to 5 stars." });
      if (content.length < 10 || content.length > 1200) return json(400, { error: "Review text must be between 10 and 1,200 characters." });
      await query("UPDATE reviews SET rating = $1, content = $2, updated_at = NOW() WHERE id = $3 AND user_id = $4", [
        rating,
        content,
        review.id,
        user.id
      ]);
      return await sendBookReviews(user, review.bookId, "1", "10");
    }

    if (reviewMatch && method === "DELETE") {
      if (!user) return json(401, { error: "Sign in to delete your review." });
      const result = await query("DELETE FROM reviews WHERE id = $1 AND user_id = $2", [Number(reviewMatch[1]), user.id]);
      if (!result.rowCount) return json(404, { error: "Your review was not found." });
      return json(200, { deleted: true });
    }

    const notificationMatch = route.match(/^\/api\/notifications\/(\d+)$/);
    if (notificationMatch && method === "PATCH") {
      if (!user) return json(401, { error: "Sign in to update notifications." });
      const result = await query(
        "UPDATE notifications SET read_at = NOW() WHERE id = $1 AND user_id = $2 AND read_at IS NULL",
        [Number(notificationMatch[1]), user.id]
      );
      if (!result.rowCount) return json(404, { error: "Unread notification not found." });
      return json(200, { updated: true });
    }

    const requestMatch = route.match(/^\/api\/requests\/(\d+)$/);
    if (requestMatch && method === "PATCH") {
      if (!user) return json(401, { error: "Sign in to update a request." });
      const body = await readBody(req);
      const exchangeRequest = await queryOne<{
        id: number; bookId: number; requesterId: number; status: string; ownerId: number;
      }>(
        `SELECT requests.id, requests.book_id AS "bookId", requests.requester_id AS "requesterId",
           requests.status, books.owner_id AS "ownerId"
         FROM requests JOIN books ON books.id = requests.book_id WHERE requests.id = $1`,
        [Number(requestMatch[1])]
      );
      if (!exchangeRequest) return json(404, { error: "Request not found." });

      if (body.status === "Completed" && exchangeRequest.status === "Accepted" &&
        (exchangeRequest.ownerId === user.id || exchangeRequest.requesterId === user.id)) {
        await withTransaction(async client => {
          await client.query("UPDATE requests SET status = 'Completed' WHERE id = $1", [exchangeRequest.id]);
          await client.query("UPDATE books SET availability = 'Unavailable' WHERE id = $1", [exchangeRequest.bookId]);
          const otherUserId = exchangeRequest.ownerId === user.id ? exchangeRequest.requesterId : exchangeRequest.ownerId;
          const book = (await client.query<{ title: string }>("SELECT title FROM books WHERE id = $1", [exchangeRequest.bookId])).rows[0];
          await notifyUser(client, context, otherUserId, "exchange_completed", `The exchange for "${book.title}" was marked complete.`, {
            bookId: exchangeRequest.bookId,
            exchangeRequestId: exchangeRequest.id
          });
        });
      } else if (["Accepted", "Declined"].includes(String(body.status)) && exchangeRequest.ownerId === user.id && exchangeRequest.status === "Pending") {
        if (body.status === "Accepted") {
          const book = await queryOne<{ availability: string }>("SELECT availability FROM books WHERE id = $1", [exchangeRequest.bookId]);
          if (book?.availability !== "Available") return json(409, { error: "This book is no longer available." });
          const alreadyAccepted = await queryOne("SELECT id FROM requests WHERE book_id = $1 AND status = 'Accepted'", [exchangeRequest.bookId]);
          if (alreadyAccepted) return json(409, { error: "Another request for this book has already been accepted." });
        }
        const nextStatus = String(body.status);
        await withTransaction(async client => {
          await client.query("UPDATE requests SET status = $1 WHERE id = $2", [nextStatus, exchangeRequest.id]);
          if (nextStatus === "Accepted") {
            await client.query("UPDATE books SET availability = 'Unavailable' WHERE id = $1", [exchangeRequest.bookId]);
            await client.query("INSERT INTO conversations (exchange_request_id) VALUES ($1) ON CONFLICT DO NOTHING", [exchangeRequest.id]);
          }
          const book = (await client.query<{ title: string }>("SELECT title FROM books WHERE id = $1", [exchangeRequest.bookId])).rows[0];
          await notifyUser(
            client,
            context,
            exchangeRequest.requesterId,
            nextStatus === "Accepted" ? "request_accepted" : "request_declined",
            `Your request for "${book.title}" was ${nextStatus.toLowerCase()}.`,
            { bookId: exchangeRequest.bookId, exchangeRequestId: exchangeRequest.id }
          );
        });
      } else {
        return json(403, { error: "You cannot make that change to this request." });
      }
      return await sendRequests(user);
    }

    if (requestMatch && method === "DELETE") {
      if (!user) return json(401, { error: "Sign in to cancel a request." });
      const exchangeRequest = await queryOne<{ bookId: number; ownerId: number; title: string }>(
        `SELECT requests.book_id AS "bookId", books.owner_id AS "ownerId", books.title
         FROM requests JOIN books ON books.id = requests.book_id
         WHERE requests.id = $1 AND requests.requester_id = $2 AND requests.status = 'Pending'`,
        [Number(requestMatch[1]), user.id]
      );
      const deleted = await withTransaction(async client => {
        const result = await client.query(
          "DELETE FROM requests WHERE id = $1 AND requester_id = $2 AND status = 'Pending'",
          [Number(requestMatch[1]), user.id]
        );
        if (!result.rowCount) return false;
        if (exchangeRequest) {
          await notifyUser(client, context, exchangeRequest.ownerId, "request_cancelled", `A request for "${exchangeRequest.title}" was cancelled.`, {
            bookId: exchangeRequest.bookId
          });
        }
        return true;
      });
      if (!deleted) return json(404, { error: "Pending request not found." });
      return await sendRequests(user);
    }

    if (method === "POST" && route === "/api/partnerships") {
      const body = await readBody(req);
      const institutionName = typeof body.institutionName === "string" ? body.institutionName.trim() : "";
      const contactName = typeof body.contactName === "string" ? body.contactName.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const institutionType = typeof body.institutionType === "string" ? body.institutionType.trim() : "";
      const message = typeof body.message === "string" ? body.message.trim() : "";
      const limited = allowAuthAttempt(req, context, "partnership", email, { ip: 20, identity: 5 });
      if (limited) return limited;
      if (institutionName.length < 2 || institutionName.length > 120) return json(400, { error: "Institution name must be between 2 and 120 characters." });
      if (contactName.length < 2 || contactName.length > 80) return json(400, { error: "Contact name must be between 2 and 80 characters." });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(400, { error: "Enter a valid institutional email address." });
      if (!["College / University", "School", "Public Library", "Community Reading Group", "Other"].includes(institutionType)) {
        return json(400, { error: "Choose a valid institution type." });
      }
      if (message.length < 10 || message.length > 1000) return json(400, { error: "Partnership message must be between 10 and 1,000 characters." });
      const inserted = await queryOne<{ id: number }>(
        `INSERT INTO partnership_inquiries (institution_name, contact_name, email, institution_type, message)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [institutionName, contactName, email, institutionType, message]
      );
      return json(201, { submitted: true, id: inserted?.id });
    }

    return json(404, { error: "API route not found." });
  } catch (error) {
    const err = error as { status?: number; message?: string };
    if (!err.status) console.error("BookBridge Netlify API failed:", error);
    return json(err.status || 500, { error: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

export const config: Config = {
  path: "/api/*"
};
