const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const mailer = require("./mailer");

const root = __dirname;
const databasePath = process.env.DATABASE_PATH || path.join(root, "data", "bookbridge.sqlite");
if (databasePath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
const dataDirectory = databasePath === ":memory:" ? path.join(root, "data") : path.dirname(path.resolve(databasePath));
const uploadsDirectory = path.join(dataDirectory, "uploads");
fs.mkdirSync(uploadsDirectory, { recursive: true });

const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    email_verified_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS email_verification_user_idx ON email_verification_tokens(user_id);
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS password_reset_user_idx ON password_reset_tokens(user_id);
  CREATE TABLE IF NOT EXISTS email_outbox (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS email_outbox_pending_idx ON email_outbox(sent_at, next_attempt_at, id);
  CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    isbn TEXT,
    category TEXT NOT NULL,
    listing_type TEXT NOT NULL CHECK (listing_type IN ('Available', 'Exchange')),
    icon TEXT NOT NULL,
    tone TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    description TEXT NOT NULL DEFAULT '',
    cover_path TEXT,
    availability TEXT NOT NULL DEFAULT 'Available' CHECK (availability IN ('Available', 'Unavailable'))
  );
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY,
    book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Accepted', 'Declined', 'Completed')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    book_title TEXT NOT NULL DEFAULT '',
    owner_id_snapshot INTEGER REFERENCES users(id) ON DELETE SET NULL,
    owner_name_snapshot TEXT NOT NULL DEFAULT '',
    UNIQUE (book_id, requester_id)
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS books_owner_idx ON books(owner_id);
  CREATE INDEX IF NOT EXISTS books_title_lower_idx ON books(lower(title));
  CREATE INDEX IF NOT EXISTS requests_requester_idx ON requests(requester_id);
  CREATE INDEX IF NOT EXISTS requests_book_status_idx ON requests(book_id, status);
  CREATE TABLE IF NOT EXISTS book_requests (
    id INTEGER PRIMARY KEY,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Fulfilled', 'Cancelled')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS book_requests_status_idx ON book_requests(status, created_at DESC);
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
    exchange_request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
    book_request_id INTEGER REFERENCES book_requests(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TEXT
  );
  CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, read_at, id DESC);
  CREATE TABLE IF NOT EXISTS wishlists (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, book_id)
  );
  CREATE INDEX IF NOT EXISTS wishlists_user_idx ON wishlists(user_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    content TEXT NOT NULL CHECK (length(content) BETWEEN 10 AND 1200),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (book_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS reviews_book_idx ON reviews(book_id, created_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
    book_title TEXT NOT NULL,
    reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reporter_name TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('Inappropriate', 'Misleading', 'Unavailable', 'Other')),
    details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Reviewed', 'Dismissed')),
    admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS reports_active_unique_idx
    ON reports(reporter_id, book_id) WHERE status = 'Open' AND reporter_id IS NOT NULL AND book_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS reports_status_idx ON reports(status, created_at DESC);
  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id INTEGER PRIMARY KEY,
    admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id INTEGER,
    details TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit_log(created_at DESC);
  CREATE TABLE IF NOT EXISTS book_views (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    viewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, book_id)
  );
  CREATE INDEX IF NOT EXISTS book_views_user_idx ON book_views(user_id, viewed_at DESC);
`);

const existingUserColumns = new Set(database.prepare("PRAGMA table_info(users)").all().map(column => column.name));
if (!existingUserColumns.has("role")) database.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'student'");
if (!existingUserColumns.has("status")) database.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
if (!existingUserColumns.has("email_verified_at")) {
  database.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT");
  database.exec("UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL");
}

const existingBookColumns = new Set(database.prepare("PRAGMA table_info(books)").all().map(column => column.name));
if (!existingBookColumns.has("isbn")) database.exec("ALTER TABLE books ADD COLUMN isbn TEXT");
if (!existingBookColumns.has("description")) database.exec("ALTER TABLE books ADD COLUMN description TEXT NOT NULL DEFAULT ''");
if (!existingBookColumns.has("cover_path")) database.exec("ALTER TABLE books ADD COLUMN cover_path TEXT");
if (!existingBookColumns.has("availability")) database.exec("ALTER TABLE books ADD COLUMN availability TEXT NOT NULL DEFAULT 'Available'");
database.exec("CREATE INDEX IF NOT EXISTS books_isbn_idx ON books(isbn) WHERE isbn IS NOT NULL");
database.exec("CREATE INDEX IF NOT EXISTS books_available_category_idx ON books(category, created_at DESC) WHERE owner_id IS NOT NULL AND availability = 'Available'");
const existingRequestColumns = new Set(database.prepare("PRAGMA table_info(requests)").all().map(column => column.name));
if (!existingRequestColumns.has("book_title")) {
  database.exec("PRAGMA foreign_keys = OFF");
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      CREATE TABLE requests_migrated (
        id INTEGER PRIMARY KEY,
        book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
        requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Accepted', 'Declined', 'Completed')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        book_title TEXT NOT NULL DEFAULT '',
        owner_id_snapshot INTEGER REFERENCES users(id) ON DELETE SET NULL,
        owner_name_snapshot TEXT NOT NULL DEFAULT '',
        UNIQUE (book_id, requester_id)
      );
      INSERT INTO requests_migrated (id, book_id, requester_id, status, created_at, book_title, owner_id_snapshot, owner_name_snapshot)
      SELECT requests.id, requests.book_id, requests.requester_id, requests.status, requests.created_at,
        COALESCE(books.title, ''), books.owner_id, COALESCE(users.name, 'BookBridge Library')
      FROM requests
      LEFT JOIN books ON books.id = requests.book_id
      LEFT JOIN users ON users.id = books.owner_id;
      DROP TABLE requests;
      ALTER TABLE requests_migrated RENAME TO requests;
      CREATE INDEX requests_requester_idx ON requests(requester_id);
      CREATE INDEX requests_book_status_idx ON requests(book_id, status);
    `);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}
database.exec(`
 CREATE TABLE IF NOT EXISTS conversations (
   id INTEGER PRIMARY KEY,
   exchange_request_id INTEGER NOT NULL UNIQUE REFERENCES requests(id) ON DELETE CASCADE,
   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );
 CREATE TABLE IF NOT EXISTS messages (
   id INTEGER PRIMARY KEY,
   conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
   sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
   read_at TEXT
 );
 CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id, id DESC);
`);
database.prepare(`
  INSERT OR IGNORE INTO conversations (exchange_request_id)
  SELECT id FROM requests WHERE status IN ('Accepted', 'Completed')
`).run();

const sampleBooks = [
  ["Python Programming", "Reema Thareja", "Programming", "Exchange", "🐍", "green"],
  ["Java: The Complete Reference", "Herbert Schildt", "Programming", "Available", "☕", "peach"],
  ["Introduction to Algorithms", "Thomas H. Cormen", "Programming", "Exchange", "💻", "blue"],
  ["A Brief History of Time", "Stephen Hawking", "Science", "Available", "🌌", "lilac"],
  ["Wings of Fire", "A. P. J. Abdul Kalam", "Literature", "Exchange", "🚀", "yellow"],
  ["The Alchemist", "Paulo Coelho", "Literature", "Available", "✨", "pink"],
  ["Engineering Mathematics", "B. S. Grewal", "Education", "Exchange", "📐", "blue"],
  ["Database System Concepts", "Abraham Silberschatz", "Programming", "Available", "🗄️", "green"]
];
if (database.prepare("SELECT COUNT(*) AS count FROM books").get().count === 0) {
  const insertBook = database.prepare(`
    INSERT INTO books (title, author, category, listing_type, icon, tone)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const book of sampleBooks) insertBook.run(...book);
}

const sessionLifetime = 7 * 24 * 60 * 60 * 1000;
const passwordKeyLength = 64;
const verificationTokenLifetime = 24 * 60 * 60 * 1000;
const passwordResetTokenLifetime = 60 * 60 * 1000;
const authRateLimitWindow = 15 * 60 * 1000;
const categories = new Set(["Programming", "Science", "Literature", "Education", "Engineering", "Other"]);
const catalogResponseCache = new Map();
const catalogCacheLifetime = 5 * 60 * 1000;
const recommendationFallbackCache = new Map();
const authRateLimits = new Map();
let emailQueueRunning = false;

function normalizeIsbn(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw Object.assign(new Error("Enter a valid 10- or 13-character ISBN."), { status: 400 });
  const isbn = value.replace(/[\s-]/g, "").toUpperCase();
  if (!/^(?:\d{9}[\dX]|\d{13})$/.test(isbn)) {
    throw Object.assign(new Error("Enter a valid 10- or 13-character ISBN."), { status: 400 });
  }
  return isbn;
}

function json(response, status, data, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(data));
}

function parseCookies(request) {
  const cookies = {};
  for (const part of (request.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0) cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function sessionCookie(token, maxAge = sessionLifetime / 1000) {
  return `bb_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
}

function readUser(request) {
  const token = parseCookies(request).bb_session;
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = database.prepare(`
    SELECT users.id, users.name, users.email, users.role, users.status
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.status = 'active'
  `).get(tokenHash, Date.now());
  return session || null;
}

function requireUser(request, response) {
  const user = readUser(request);
  if (!user) json(response, 401, { error: "Sign in to continue." });
  return user;
}

function requireAdmin(request, response) {
  const user = readUser(request);
  if (!user) {
    json(response, 401, { error: "Sign in with an administrator account." });
    return null;
  }
  if (user.role !== "admin") {
    json(response, 403, { error: "Administrator access is required." });
    return null;
  }
  return user;
}

function readBody(request, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    request.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error("Request is too large."), { status: 413 }));
          request.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      try {
        const body = bytes ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw Object.assign(new Error("JSON body must be an object."), { status: 400 });
        }
        resolve(body);
      }
      catch { reject(Object.assign(new Error("Invalid JSON body."), { status: 400 })); }
    });
    request.on("error", reject);
  });
}

async function saveCover(dataUrl) {
  if (dataUrl === undefined || dataUrl === null || dataUrl === "") return null;
  if (typeof dataUrl !== "string") throw Object.assign(new Error("Choose a valid PNG, JPEG, or WebP cover image."), { status: 400 });
  const match = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw Object.assign(new Error("Choose a valid PNG, JPEG, or WebP cover image."), { status: 400 });
  const image = Buffer.from(match[2], "base64");
  if (!image.length || image.length > 1_000_000) throw Object.assign(new Error("Cover images must be smaller than 1 MB."), { status: 400 });
  const signatures = {
    png: image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    jpeg: image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff,
    webp: image.length >= 12 && image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP"
  };
  if (!signatures[match[1]]) throw Object.assign(new Error("The selected file is not a valid image."), { status: 400 });
  const extension = match[1] === "jpeg" ? "jpg" : match[1];
  const filename = `${crypto.randomUUID()}.${extension}`;
  await fs.promises.writeFile(path.join(uploadsDirectory, filename), image, { flag: "wx" });
  return `/uploads/${filename}`;
}

async function removeCover(coverPath) {
  if (!coverPath || !/^\/uploads\/[a-f0-9-]+\.(?:png|jpg|webp)$/.test(coverPath)) return;
  try {
    await fs.promises.unlink(path.join(uploadsDirectory, path.basename(coverPath)));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function notifyUser(userId, type, message, references = {}) {
  if (!userId) return;
  database.prepare(`
    INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id, book_request_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(userId, type, message, references.bookId || null, references.exchangeRequestId || null, references.bookRequestId || null);
  queueEmailNotification(userId, type, message);
}

function logAdminAction(admin, action, targetType, targetId, details = "") {
  database.prepare(`
    INSERT INTO admin_audit_log (admin_id, action, target_type, target_id, details)
    VALUES (?, ?, ?, ?, ?)
  `).run(admin.id, action, targetType, targetId || null, details.slice(0, 500));
}

let smtpWarningShown = false;
function queueEmailNotification(userId, type, message) {
  const subjects = {
    exchange_request: "You received a book exchange request",
    request_accepted: "Your book exchange request was accepted",
    request_declined: "Your book exchange request was declined",
    exchange_completed: "Your book exchange is complete",
    book_available: "A requested book is now available"
  };
  if (!subjects[type] || (type === "book_available" && process.env.EMAIL_WANTED_MATCHES !== "true")) return;
  if (!mailer.isConfigured()) {
    if (!smtpWarningShown) {
      console.warn("SMTP is not configured; email notifications are unavailable until server mail settings are provided.");
      smtpWarningShown = true;
    }
    return;
  }
  const recipient = database.prepare(`
    SELECT email FROM users
    WHERE id = ? AND status = 'active' AND email_verified_at IS NOT NULL
  `).get(userId);
  if (!recipient) return;
  database.prepare(`
    INSERT INTO email_outbox (user_id, type, subject, body) VALUES (?, ?, ?, ?)
  `).run(userId, type, `BookBridge: ${subjects[type]}`, message);
}

async function processEmailOutbox() {
  if (emailQueueRunning || !mailer.isConfigured()) return;
  emailQueueRunning = true;
  let job;
  try {
    job = database.prepare(`
      SELECT email_outbox.id, email_outbox.user_id AS userId, email_outbox.subject, email_outbox.body,
        users.email
      FROM email_outbox JOIN users ON users.id = email_outbox.user_id
      WHERE email_outbox.sent_at IS NULL AND email_outbox.next_attempt_at <= ?
        AND users.status = 'active' AND users.email_verified_at IS NOT NULL
      ORDER BY email_outbox.id LIMIT 1
    `).get(Date.now());
    if (!job) return;
    await mailer.sendEmail({ to: job.email, subject: job.subject, text: job.body });
    database.prepare("UPDATE email_outbox SET sent_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = ?").run(job.id);
  } catch (error) {
    if (job) {
      const attempts = database.prepare("SELECT attempts FROM email_outbox WHERE id = ?").get(job.id);
      if (attempts) {
        const nextAttempt = Math.min(60 * 60 * 1000, 1000 * (2 ** Math.min(attempts.attempts + 1, 12)));
        database.prepare(`
          UPDATE email_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
          WHERE id = ?
        `).run(Date.now() + nextAttempt, String(error.message).slice(0, 500), job.id);
      }
    }
    console.error("Could not deliver a queued BookBridge email:", error);
  } finally {
    emailQueueRunning = false;
  }
}

function fulfillWantedRequests(title, bookId) {
  const wanted = database.prepare(`
    SELECT id, requester_id AS requesterId FROM book_requests
    WHERE status = 'Open' AND lower(trim(title)) = lower(trim(?))
  `).all(title);
  if (!wanted.length) return;
  database.prepare("UPDATE book_requests SET status = 'Fulfilled' WHERE status = 'Open' AND lower(trim(title)) = lower(trim(?))").run(title);
  for (const request of wanted) {
    notifyUser(request.requesterId, "book_available", `A community member listed "${title}", which you requested.`, {
      bookId, bookRequestId: request.id
    });
  }
}

function catalogCategory(subjects) {
  const keywords = Array.isArray(subjects) ? subjects.slice(0, 20).join(" ").toLowerCase() : "";
  if (/programming|computer science|software|algorithm|database/.test(keywords)) return "Programming";
  if (/engineering|mechanical|electrical engineering|civil engineering/.test(keywords)) return "Engineering";
  if (/science|physics|chemistry|biology|astronomy|mathematics/.test(keywords)) return "Science";
  if (/education|textbook|study guide|school/.test(keywords)) return "Education";
  if (/literature|fiction|novel|poetry|drama/.test(keywords)) return "Literature";
  return "Other";
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, passwordKeyLength, (error, key) => {
      if (error) reject(error);
      else resolve({ salt, hash: key.toString("hex") });
    });
  });
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createVerificationToken(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  database.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(userId);
  database.prepare(`
    INSERT INTO email_verification_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)
  `).run(hashToken(token), userId, Date.now() + verificationTokenLifetime);
  return token;
}

function createPasswordResetToken(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(userId);
  database.prepare(`
    INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)
  `).run(hashToken(token), userId, Date.now() + passwordResetTokenLifetime);
  return token;
}

function allowAuthAttempt(request, response, scope, identity = "", limits = {}) {
  const now = Date.now();
  const address = request.socket.remoteAddress || "unknown";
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
      json(response, 429, { error: "Too many authentication attempts. Try again later." }, { "Retry-After": String(retryAfter) });
      return false;
    }
  }
  for (const bucket of buckets) {
    const current = authRateLimits.get(bucket.key);
    if (current) current.count += 1;
    else authRateLimits.set(bucket.key, { count: 1, resetAt: now + authRateLimitWindow });
  }
  return true;
}

async function sendVerificationEmail(user, token) {
  const link = mailer.appUrl("/verify-email", { token });
  await mailer.sendEmail({
    to: user.email,
    subject: "Verify your BookBridge email",
    text: `Hello ${user.name},\n\nVerify your email address to activate your BookBridge account:\n${link}\n\nThis link expires in 24 hours. If you did not create this account, you can ignore this message.`
  });
}

async function sendPasswordResetEmail(user, token) {
  const link = mailer.appUrl("/account-recovery", { token });
  await mailer.sendEmail({
    to: user.email,
    subject: "Reset your BookBridge password",
    text: `Hello ${user.name},\n\nUse this link to set a new BookBridge password:\n${link}\n\nThis single-use link expires in 60 minutes. If you did not request a reset, you can ignore this message.`
  });
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(tokenHash, userId, Date.now() + sessionLifetime);
  return token;
}

function safeUser(user) {
  return { id: user.id, name: user.name, email: user.email };
}

function sendBooks(response, user) {
  const books = database.prepare(`
    SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.description,
      books.cover_path AS coverUrl, books.availability, books.created_at AS createdAt,
      COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books
    LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NULL OR users.status = 'active'
    GROUP BY books.id
    ORDER BY books.id DESC
  `).all().map(book => ({ ...book, mine: Boolean(user && book.ownerId === user.id) }));
  json(response, 200, books);
}

function sendBookSearch(response, user, url) {
  const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const category = url.searchParams.get("category") || "All";
  const availability = url.searchParams.get("availability") || "All";
  const sort = url.searchParams.get("sort") || (query ? "relevance" : "recent");
  let page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "24", 10) || 24));
  const conditions = ["(books.owner_id IS NULL OR books.owner_id IN (SELECT id FROM users WHERE status = 'active'))"];
  const parameters = [];
  if (query) {
    const pattern = `%${query.toLowerCase().replace(/[\\%_]/g, character => `\\${character}`)}%`;
    const isbn = query.replace(/[\s-]/g, "").toUpperCase();
    conditions.push("(lower(books.title) LIKE ? ESCAPE '\\' OR lower(books.author) LIKE ? ESCAPE '\\' OR books.isbn = ?)");
    parameters.push(pattern, pattern, isbn);
  }
  if (category !== "All") {
    if (!categories.has(category)) return json(response, 400, { error: "Choose a valid category." });
    conditions.push("books.category = ?");
    parameters.push(category);
  }
  if (availability === "Available" || availability === "Unavailable") {
    conditions.push("books.owner_id IS NOT NULL AND books.availability = ?");
    parameters.push(availability);
  } else if (availability === "Exchange") {
    conditions.push("books.owner_id IS NOT NULL AND books.listing_type = 'Exchange'");
  } else if (availability !== "All") {
    return json(response, 400, { error: "Choose a valid availability filter." });
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const total = database.prepare(`SELECT COUNT(*) AS total FROM books ${where}`).get(...parameters).total;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  page = Math.min(page, pageCount);
  const orderBy = {
    relevance: "CASE WHEN books.isbn = ? THEN 0 WHEN lower(books.title) = lower(?) THEN 1 WHEN lower(books.title) LIKE lower(?) ESCAPE '\\' THEN 2 WHEN lower(books.author) LIKE lower(?) ESCAPE '\\' THEN 3 ELSE 4 END, books.created_at DESC, books.id DESC",
    recent: "books.created_at DESC, books.id DESC",
    popular: "requestCount DESC, books.created_at DESC, books.id DESC",
    title: "lower(books.title), books.id DESC",
    author: "lower(books.author), books.id DESC"
  }[sort];
  if (!orderBy) return json(response, 400, { error: "Choose a valid sort order." });
  const orderParameters = sort === "relevance" ? [
    query.replace(/[\s-]/g, "").toUpperCase(), query, `%${query.toLowerCase()}%`, `%${query.toLowerCase()}%`
  ] : [];
  const results = database.prepare(`
    SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.description,
      books.cover_path AS coverUrl, books.availability, books.created_at AS createdAt,
      COALESCE(users.name, 'BookBridge Library') AS ownerName,
      (SELECT COUNT(*) FROM requests WHERE requests.book_id = books.id) AS requestCount,
      EXISTS (SELECT 1 FROM wishlists WHERE wishlists.book_id = books.id AND wishlists.user_id = ?) AS wishlisted
    FROM books
    LEFT JOIN users ON users.id = books.owner_id
    ${where}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(user ? user.id : 0, ...parameters, ...orderParameters, pageSize, (page - 1) * pageSize)
    .map(book => ({ ...book, mine: Boolean(user && book.ownerId === user.id), wishlisted: Boolean(book.wishlisted) }));
  json(response, 200, { results, total, page, pageCount, pageSize });
}

function sendRequests(response, user) {
  const requests = database.prepare(`
    SELECT requests.id, conversations.id AS conversationId,
      requests.book_id AS bookId, requests.status, requests.created_at AS createdAt,
      COALESCE(books.title, requests.book_title) AS title,
      COALESCE(books.owner_id, requests.owner_id_snapshot) AS ownerId,
      requester.name AS requesterName,
      COALESCE(owner.name, requests.owner_name_snapshot) AS ownerName,
      requests.requester_id = ? AS mine
    FROM requests
    LEFT JOIN conversations ON conversations.exchange_request_id = requests.id
    LEFT JOIN books ON books.id = requests.book_id
    JOIN users AS requester ON requester.id = requests.requester_id
    LEFT JOIN users AS owner ON owner.id = COALESCE(books.owner_id, requests.owner_id_snapshot)
    WHERE requests.requester_id = ? OR COALESCE(books.owner_id, requests.owner_id_snapshot) = ?
    ORDER BY requests.id DESC
  `).all(user.id, user.id, user.id);
  json(response, 200, requests.map(item => ({ ...item, mine: Boolean(item.mine) })));
}

function sendBookRequests(response, user) {
  const bookRequests = database.prepare(`
    SELECT book_requests.id, book_requests.title, book_requests.author, book_requests.category,
      book_requests.notes, book_requests.status, book_requests.created_at AS createdAt,
      book_requests.requester_id AS requesterId, users.name AS requesterName,
      book_requests.requester_id = ? AS mine
    FROM book_requests JOIN users ON users.id = book_requests.requester_id
    WHERE book_requests.status = 'Open' OR book_requests.requester_id = ?
    ORDER BY book_requests.created_at DESC, book_requests.id DESC
    LIMIT 100
  `).all(user ? user.id : 0, user ? user.id : 0);
  json(response, 200, bookRequests.map(item => ({ ...item, mine: Boolean(user && item.mine) })));
}

function sendNotifications(response, user) {
  const notifications = database.prepare(`
    SELECT id, type, message, book_id AS bookId, exchange_request_id AS exchangeRequestId,
      book_request_id AS bookRequestId, created_at AS createdAt, read_at AS readAt
    FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50
  `).all(user.id);
  json(response, 200, notifications);
}

function getConversationForUser(conversationId, userId) {
  return database.prepare(`
    SELECT conversations.id, requests.id AS exchangeRequestId, requests.status,
      COALESCE(books.title, requests.book_title) AS title,
      requests.requester_id AS requesterId,
      COALESCE(books.owner_id, requests.owner_id_snapshot) AS ownerId
    FROM conversations
    JOIN requests ON requests.id = conversations.exchange_request_id
    LEFT JOIN books ON books.id = requests.book_id
    WHERE conversations.id = ?
      AND requests.status IN ('Accepted', 'Completed')
      AND (requests.requester_id = ? OR COALESCE(books.owner_id, requests.owner_id_snapshot) = ?)
  `).get(conversationId, userId, userId);
}

function sendConversations(response, user) {
  const rows = database.prepare(`
    SELECT conversations.id, requests.id AS exchangeRequestId, requests.status,
      COALESCE(books.title, requests.book_title) AS title,
      peer.id AS peerId, peer.name AS peerName,
      (SELECT messages.content FROM messages WHERE messages.conversation_id = conversations.id
        ORDER BY messages.id DESC LIMIT 1) AS lastMessage,
      (SELECT messages.created_at FROM messages WHERE messages.conversation_id = conversations.id
        ORDER BY messages.id DESC LIMIT 1) AS lastMessageAt,
      (SELECT COUNT(*) FROM messages WHERE messages.conversation_id = conversations.id
        AND messages.sender_id != ? AND messages.read_at IS NULL) AS unreadCount
    FROM conversations
    JOIN requests ON requests.id = conversations.exchange_request_id
    LEFT JOIN books ON books.id = requests.book_id
    JOIN users AS peer ON peer.id = CASE
      WHEN requests.requester_id = ? THEN COALESCE(books.owner_id, requests.owner_id_snapshot)
      ELSE requests.requester_id
    END AND peer.status = 'active'
    WHERE requests.status IN ('Accepted', 'Completed')
      AND (requests.requester_id = ? OR COALESCE(books.owner_id, requests.owner_id_snapshot) = ?)
    ORDER BY COALESCE(lastMessageAt, conversations.created_at) DESC, conversations.id DESC
  `).all(user.id, user.id, user.id, user.id);
  json(response, 200, rows);
}

function sendConversationMessages(response, user, conversationId, url) {
  const conversation = getConversationForUser(conversationId, user.id);
  if (!conversation) return json(response, 404, { error: "Conversation not found." });
  const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "100", 10);
  const limit = Math.max(1, Math.min(100, Number.isNaN(requestedLimit) ? 100 : requestedLimit));
  const beforeValue = url.searchParams.get("before");
  const before = beforeValue === null ? null : Number(beforeValue);
  if (beforeValue !== null && (!Number.isSafeInteger(before) || before < 1)) {
    return json(response, 400, { error: "Choose a valid message cursor." });
  }
  const rows = before === null
    ? database.prepare(`
      SELECT messages.id, messages.sender_id AS senderId, users.name AS senderName,
        messages.content, messages.created_at AS createdAt, messages.read_at AS readAt
      FROM messages JOIN users ON users.id = messages.sender_id
      WHERE messages.conversation_id = ? ORDER BY messages.id DESC LIMIT ?
    `).all(conversationId, limit)
    : database.prepare(`
      SELECT messages.id, messages.sender_id AS senderId, users.name AS senderName,
        messages.content, messages.created_at AS createdAt, messages.read_at AS readAt
      FROM messages JOIN users ON users.id = messages.sender_id
      WHERE messages.conversation_id = ? AND messages.id < ?
      ORDER BY messages.id DESC LIMIT ?
    `).all(conversationId, before, limit);
  const messages = rows.reverse().map(message => ({ ...message, mine: message.senderId === user.id }));
  json(response, 200, {
    conversation: { id: conversation.id, title: conversation.title, status: conversation.status },
    messages,
    nextBefore: rows.length === limit && rows.length ? rows[0].id : null
  });
}

function sendStats(response) {
  const totals = database.prepare(`
    SELECT COUNT(*) AS books,
      (SELECT COUNT(*) FROM users WHERE role = 'student' AND status = 'active') AS members,
      (SELECT COUNT(*) FROM requests) AS requests,
      (SELECT COUNT(*) FROM requests WHERE status = 'Completed') AS completed
    FROM books JOIN users ON users.id = books.owner_id
    WHERE users.status = 'active'
  `).get();
  const recent = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.cover_path AS coverUrl,
      books.availability, books.created_at AS createdAt, COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NOT NULL AND users.status = 'active'
    GROUP BY books.id ORDER BY books.id DESC LIMIT 4
  `).all();
  const popular = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.cover_path AS coverUrl,
      books.availability, books.created_at AS createdAt, COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NOT NULL AND users.status = 'active'
    GROUP BY books.id ORDER BY requestCount DESC, books.id DESC LIMIT 4
  `).all();
  json(response, 200, { ...totals, recent, popular });
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function adminDateRange(url) {
  const today = new Date().toISOString().slice(0, 10);
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 11);
  const from = url.searchParams.get("from") || start.toISOString().slice(0, 10);
  const to = url.searchParams.get("to") || today;
  if (!validDate(from) || !validDate(to) || from > to) {
    return { error: "Choose a valid date range." };
  }
  return { from, to, startAt: `${from} 00:00:00`, endAt: `${to} 23:59:59` };
}

function adminAnalyticsData(range) {
  const { startAt, endAt } = range;
  const summary = database.prepare(`
    SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'student' AND created_at BETWEEN ? AND ?) AS registeredUsers,
      (SELECT COUNT(*) FROM books JOIN users ON users.id = books.owner_id
        WHERE users.status = 'active' AND books.created_at BETWEEN ? AND ?) AS totalBooks,
      (SELECT COUNT(*) FROM books JOIN users ON users.id = books.owner_id
        WHERE users.status = 'active' AND books.availability = 'Available' AND books.created_at BETWEEN ? AND ?) AS availableBooks,
      (SELECT COUNT(*) FROM books JOIN users ON users.id = books.owner_id
        WHERE users.status = 'active' AND books.availability = 'Unavailable' AND books.created_at BETWEEN ? AND ?) AS unavailableBooks,
      (SELECT COUNT(*) FROM requests WHERE created_at BETWEEN ? AND ?) AS totalExchanges,
      (SELECT COUNT(*) FROM requests WHERE status = 'Completed' AND created_at BETWEEN ? AND ?) AS completedExchanges,
      (SELECT COUNT(*) FROM requests WHERE status = 'Pending' AND created_at BETWEEN ? AND ?) AS pendingExchanges
  `).get(startAt, endAt, startAt, endAt, startAt, endAt, startAt, endAt, startAt, endAt, startAt, endAt, startAt, endAt);
  const categories = database.prepare(`
    SELECT books.category, COUNT(*) AS books
    FROM books JOIN users ON users.id = books.owner_id
    WHERE users.status = 'active' AND books.created_at BETWEEN ? AND ?
    GROUP BY books.category ORDER BY books DESC, books.category ASC
  `).all(startAt, endAt);
  const mostRequested = database.prepare(`
    SELECT requests.book_id AS bookId, COALESCE(books.title, requests.book_title) AS title,
      COUNT(*) AS requests
    FROM requests LEFT JOIN books ON books.id = requests.book_id
    WHERE requests.created_at BETWEEN ? AND ?
    GROUP BY requests.book_id, requests.book_title
    ORDER BY requests DESC, title COLLATE NOCASE ASC LIMIT 10
  `).all(startAt, endAt);
  const monthly = {
    registrations: database.prepare(`
      SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS total
      FROM users WHERE role = 'student' AND created_at BETWEEN ? AND ?
      GROUP BY month ORDER BY month
    `).all(startAt, endAt),
    listings: database.prepare(`
      SELECT strftime('%Y-%m', books.created_at) AS month, COUNT(*) AS total
      FROM books JOIN users ON users.id = books.owner_id
      WHERE users.status = 'active' AND books.created_at BETWEEN ? AND ?
      GROUP BY month ORDER BY month
    `).all(startAt, endAt),
    exchanges: database.prepare(`
      SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS total
      FROM requests WHERE created_at BETWEEN ? AND ?
      GROUP BY month ORDER BY month
    `).all(startAt, endAt)
  };
  const recentUsers = database.prepare(`
    SELECT id, name, email, status, created_at AS createdAt
    FROM users WHERE role = 'student' AND created_at BETWEEN ? AND ?
    ORDER BY created_at DESC, id DESC LIMIT 8
  `).all(startAt, endAt);
  const recentBooks = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.availability,
      books.created_at AS createdAt, users.name AS ownerName
    FROM books JOIN users ON users.id = books.owner_id
    WHERE books.created_at BETWEEN ? AND ?
    ORDER BY books.created_at DESC, books.id DESC LIMIT 8
  `).all(startAt, endAt);
  return { summary, categories, mostRequested, monthly, recentUsers, recentBooks };
}

function sendAdminAnalytics(response, url, csv = false) {
  const range = adminDateRange(url);
  if (range.error) return json(response, 400, { error: range.error });
  const report = adminAnalyticsData(range);
  if (!csv) return json(response, 200, { ...range, ...report });
  const rows = [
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
  const monthMap = new Map();
  for (const [field, entries] of Object.entries(report.monthly)) {
    for (const entry of entries) {
      if (!monthMap.has(entry.month)) monthMap.set(entry.month, { month: entry.month, registrations: 0, listings: 0, exchanges: 0 });
      monthMap.get(entry.month)[field] = entry.total;
    }
  }
  for (const month of [...monthMap.values()].sort((a, b) => a.month.localeCompare(b.month))) {
    rows.push([month.month, month.registrations, month.listings, month.exchanges]);
  }
  const escapeCsv = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
  response.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="bookbridge-analytics.csv"',
    "Cache-Control": "no-store"
  });
  response.end(rows.map(row => row.map(escapeCsv).join(",")).join("\r\n"));
}

function sendAdminUsers(response, url) {
  const query = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const status = url.searchParams.get("status") || "All";
  if (!["All", "active", "suspended"].includes(status)) return json(response, 400, { error: "Choose a valid account status." });
  const conditions = ["users.role = 'student'"];
  const params = [];
  if (status !== "All") {
    conditions.push("users.status = ?");
    params.push(status);
  }
  if (query) {
    conditions.push("(lower(users.name) LIKE ? ESCAPE '\\' OR lower(users.email) LIKE ? ESCAPE '\\')");
    const pattern = `%${query.toLowerCase().replace(/[\\%_]/g, character => `\\${character}`)}%`;
    params.push(pattern, pattern);
  }
  const where = conditions.join(" AND ");
  const total = database.prepare(`SELECT COUNT(*) AS total FROM users WHERE ${where}`).get(...params).total;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  const users = database.prepare(`
    SELECT users.id, users.name, users.email, users.status, users.created_at AS createdAt,
      (SELECT COUNT(*) FROM books WHERE books.owner_id = users.id) AS listedBooks,
      (SELECT COUNT(*) FROM requests WHERE requests.requester_id = users.id OR requests.owner_id_snapshot = users.id) AS exchanges
    FROM users WHERE ${where}
    ORDER BY users.created_at DESC, users.id DESC LIMIT ? OFFSET ?
  `).all(...params, pageSize, (currentPage - 1) * pageSize);
  json(response, 200, { users, total, page: currentPage, pageCount, pageSize });
}

function sendAdminBooks(response, url) {
  const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const where = query ? "WHERE lower(books.title) LIKE ? ESCAPE '\\' OR lower(books.author) LIKE ? ESCAPE '\\'" : "";
  const params = query
    ? [`%${query.toLowerCase().replace(/[\\%_]/g, character => `\\${character}`)}%`]
    : [];
  if (query) params.push(params[0]);
  const total = database.prepare(`SELECT COUNT(*) AS total FROM books ${where}`).get(...params).total;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  const books = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.availability,
      books.owner_id AS ownerId, books.created_at AS createdAt,
      COALESCE(users.name, 'BookBridge Library') AS ownerName
    FROM books LEFT JOIN users ON users.id = books.owner_id
    ${where}
    ORDER BY books.created_at DESC, books.id DESC LIMIT ? OFFSET ?
  `).all(...params, pageSize, (currentPage - 1) * pageSize);
  json(response, 200, { books, total, page: currentPage, pageCount, pageSize });
}

function sendAdminReports(response, url) {
  const status = url.searchParams.get("status") || "All";
  if (!["All", "Open", "Reviewed", "Dismissed"].includes(status)) return json(response, 400, { error: "Choose a valid report status." });
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
  const where = status === "All" ? "" : "WHERE reports.status = ?";
  const params = status === "All" ? [] : [status];
  const total = database.prepare(`SELECT COUNT(*) AS total FROM reports ${where}`).get(...params).total;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.min(page, pageCount);
  const reports = database.prepare(`
    SELECT reports.id, reports.book_id AS bookId, reports.book_title AS bookTitle,
      reports.reporter_id AS reporterId, reports.reporter_name AS reporterName,
      reports.reason, reports.details, reports.status, reports.created_at AS createdAt,
      books.author, books.category, books.owner_id AS ownerId,
      owner.name AS ownerName, reports.admin_id AS adminId
    FROM reports LEFT JOIN books ON books.id = reports.book_id
    LEFT JOIN users AS owner ON owner.id = books.owner_id
    ${where}
    ORDER BY CASE reports.status WHEN 'Open' THEN 0 ELSE 1 END, reports.created_at DESC, reports.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (currentPage - 1) * pageSize);
  json(response, 200, { reports, total, page: currentPage, pageCount, pageSize });
}

function sendWishlist(response, user) {
  const items = database.prepare(`
    SELECT books.id, books.title, books.author, books.isbn, books.category, books.icon, books.tone,
      books.cover_path AS coverUrl, books.availability, books.created_at AS createdAt,
      books.owner_id AS ownerId, COALESCE(users.name, 'BookBridge Library') AS ownerName,
      books.owner_id IS NOT NULL AND books.availability = 'Available' AND users.status = 'active' AS communityAvailable
    FROM wishlists
    JOIN books ON books.id = wishlists.book_id
    LEFT JOIN users ON users.id = books.owner_id
    WHERE wishlists.user_id = ?
    ORDER BY wishlists.id DESC
  `).all(user.id);
  json(response, 200, items.map(item => ({ ...item, communityAvailable: Boolean(item.communityAvailable) })));
}

function sendBookReviews(response, user, bookId, requestedPage, requestedLimit) {
  let page = Math.max(1, Math.min(10_000, Number.parseInt(requestedPage || "1", 10) || 1));
  const limit = Math.max(1, Math.min(50, Number.parseInt(requestedLimit || "10", 10) || 10));
  const summary = database.prepare(`
    SELECT COUNT(*) AS total, ROUND(AVG(rating), 2) AS averageRating
    FROM reviews WHERE book_id = ?
  `).get(bookId);
  const pageCount = Math.max(1, Math.ceil(summary.total / limit));
  page = Math.min(page, pageCount);
  const reviews = database.prepare(`
    SELECT reviews.id, reviews.rating, reviews.content, reviews.created_at AS createdAt,
      reviews.updated_at AS updatedAt, users.id AS userId, users.name AS reviewerName,
      reviews.user_id = ? AS mine
    FROM reviews JOIN users ON users.id = reviews.user_id
    WHERE reviews.book_id = ?
    ORDER BY reviews.created_at DESC, reviews.id DESC
    LIMIT ? OFFSET ?
  `).all(user ? user.id : 0, bookId, limit, (page - 1) * limit)
    .map(review => ({ ...review, mine: Boolean(review.mine) }));
  const mine = user ? database.prepare(`
    SELECT id, rating, content, created_at AS createdAt, updated_at AS updatedAt
    FROM reviews WHERE book_id = ? AND user_id = ?
  `).get(bookId, user.id) || null : null;
  json(response, 200, {
    averageRating: summary.averageRating || 0,
    total: summary.total,
    page,
    pageSize: limit,
    pageCount,
    mine,
    reviews
  });
}

async function sendRecommendations(response, user) {
  const favoriteCategories = user ? database.prepare(`
    SELECT category, SUM(weight) AS score
    FROM (
      SELECT books.category, 3 AS weight
      FROM wishlists JOIN books ON books.id = wishlists.book_id
      WHERE wishlists.user_id = ?
      UNION ALL
      SELECT books.category, 2 AS weight
      FROM book_views JOIN books ON books.id = book_views.book_id
      WHERE book_views.user_id = ?
      UNION ALL
      SELECT books.category, 2 AS weight
      FROM reviews JOIN books ON books.id = reviews.book_id
      WHERE reviews.user_id = ? AND reviews.rating >= 4
    )
    GROUP BY category ORDER BY score DESC, category LIMIT 3
  `).all(user.id, user.id, user.id) : [];
  const categoryScores = new Map(favoriteCategories.map(item => [item.category, item.score]));
  const viewedAuthors = user ? new Set(database.prepare(`
    SELECT lower(books.author) AS author
    FROM book_views JOIN books ON books.id = book_views.book_id
    WHERE book_views.user_id = ?
    UNION
    SELECT lower(books.author) AS author
    FROM wishlists JOIN books ON books.id = wishlists.book_id
    WHERE wishlists.user_id = ?
  `).all(user.id, user.id).map(item => item.author)) : new Set();
  const exclusions = user ? database.prepare("SELECT book_id FROM wishlists WHERE user_id = ?").all(user.id).map(item => item.book_id) : [];
  const viewedRecently = user ? database.prepare(`
    SELECT book_id FROM book_views
    WHERE user_id = ? AND viewed_at >= datetime('now', '-30 days')
  `).all(user.id).map(item => item.book_id) : [];
  const allCandidates = database.prepare(`
    SELECT books.id, books.title, books.author, books.isbn, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.description,
      books.cover_path AS coverUrl, books.availability, books.created_at AS createdAt,
      COALESCE(users.name, 'BookBridge Library') AS ownerName, COUNT(requests.id) AS requestCount
    FROM books
    LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NOT NULL AND books.availability = 'Available' AND users.status = 'active'
      AND (? IS NULL OR books.owner_id != ?)
    GROUP BY books.id
    ORDER BY requestCount DESC, books.id DESC
    LIMIT 200
  `).all(user ? user.id : null, user ? user.id : null);
  const excludedIds = new Set([...exclusions, ...viewedRecently]);
  const candidates = allCandidates.filter(book => !excludedIds.has(book.id));
  const recentThreshold = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recommendations = candidates.map(book => {
    const categoryScore = categoryScores.get(book.category) || 0;
    const viewedAuthor = viewedAuthors.has(book.author.toLowerCase());
    const requestScore = Math.log1p(book.requestCount) * 2;
    const ageDays = Math.max(0, (Date.now() - new Date(book.createdAt).getTime()) / 86_400_000);
    const score = categoryScore * 3 + (viewedAuthor ? 3 : 0) + requestScore + Math.max(0, 3 - ageDays / 14);
    const reasons = [];
    if (categoryScore) reasons.push(`Matches your interest in ${book.category}`);
    if (viewedAuthor) reasons.push("Similar to a book you saved or viewed");
    if (book.requestCount > 0) reasons.push("Popular with the community");
    if (new Date(book.createdAt).getTime() >= recentThreshold) reasons.push("Recently listed");
    return {
      ...book,
      requestCount: Number(book.requestCount),
      recommendationReason: reasons[0] || "A popular available community pick",
      score
    };
  }).sort((a, b) => b.score - a.score || b.id - a.id).slice(0, 12);
  if (!recommendations.length) {
    const now = Date.now();
    const fallbackCategory = favoriteCategories[0] ? favoriteCategories[0].category : "";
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
          signal: AbortSignal.timeout(10000)
        });
        if (!catalogResponse.ok) throw new Error(`Open Library returned ${catalogResponse.status}.`);
        const catalog = await catalogResponse.json();
        cached = {
          cachedAt: now,
          books: (catalog.docs || []).slice(0, 12).map(book => ({
            id: book.key,
            key: book.key,
            title: book.title || "Untitled",
            author: (book.author_name || ["Unknown author"]).slice(0, 3).join(", "),
            category: catalogCategory(book.subject),
            status: "Catalog",
            year: book.first_publish_year || null,
            coverId: book.cover_i || null,
            isbn: (book.isbn || [])[0] || null,
            ownerId: null,
            availability: "Unavailable",
            recommendationReason: fallbackCategory
              ? `A public-catalog suggestion related to ${fallbackCategory}`
              : "A public-catalog pick to get you started"
          }))
        };
        recommendationFallbackCache.set(cacheKey, cached);
      } catch {
        if (cached) {
          return json(response, 200, {
            personalized: Boolean(user && favoriteCategories.length),
            fallback: true,
            recommendations: cached.books
          });
        }
        return json(response, 503, {
          error: "No available community recommendations yet, and the public catalog is temporarily unavailable.",
          personalized: Boolean(user && favoriteCategories.length),
          fallback: true,
          recommendations: []
        });
      }
    }
    return json(response, 200, {
      personalized: Boolean(user && favoriteCategories.length),
      fallback: true,
      recommendations: cached.books
    });
  }
  json(response, 200, {
    personalized: Boolean(user && favoriteCategories.length),
    fallback: !user || favoriteCategories.length === 0,
    recommendations: recommendations.map(({ score, ...book }) => book)
  });
}

async function handleApi(request, response, url) {
  const method = request.method;
  const route = url.pathname;
  const user = readUser(request);

  if (method === "GET" && route === "/api/me") {
    return json(response, 200, { user: user ? safeUser(user) : null });
  }
  if (method === "GET" && route === "/api/admin/me") {
    const admin = requireAdmin(request, response);
    if (!admin) return;
    return json(response, 200, { user: { id: admin.id, name: admin.name, email: admin.email, role: admin.role } });
  }
  if (method === "GET" && route === "/api/admin/analytics") {
    if (!requireAdmin(request, response)) return;
    return sendAdminAnalytics(response, url);
  }
  if (method === "GET" && route === "/api/admin/analytics.csv") {
    if (!requireAdmin(request, response)) return;
    return sendAdminAnalytics(response, url, true);
  }
  if (method === "GET" && route === "/api/admin/users") {
    if (!requireAdmin(request, response)) return;
    return sendAdminUsers(response, url);
  }
  const adminUserMatch = route.match(/^\/api\/admin\/users\/(\d+)$/);
  if (method === "GET" && adminUserMatch) {
    if (!requireAdmin(request, response)) return;
    const targetId = Number(adminUserMatch[1]);
    const target = database.prepare(`
      SELECT id, name, email, role, status, created_at AS createdAt
      FROM users WHERE id = ?
    `).get(targetId);
    if (!target) return json(response, 404, { error: "User not found." });
    const books = database.prepare(`
      SELECT id, title, author, category, availability, created_at AS createdAt
      FROM books WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT 10
    `).all(targetId);
    const exchanges = database.prepare(`
      SELECT id, book_title AS title, status, created_at AS createdAt
      FROM requests
      WHERE requester_id = ? OR owner_id_snapshot = ?
      ORDER BY created_at DESC, id DESC LIMIT 10
    `).all(targetId, targetId);
    return json(response, 200, { user: target, books, exchanges });
  }
  if (method === "GET" && route === "/api/admin/books") {
    if (!requireAdmin(request, response)) return;
    return sendAdminBooks(response, url);
  }
  if (method === "GET" && route === "/api/admin/reports") {
    if (!requireAdmin(request, response)) return;
    return sendAdminReports(response, url);
  }
  if (method === "GET" && route === "/api/stats") return sendStats(response);
  if (method === "GET" && route === "/api/recommendations") return sendRecommendations(response, user);
  if (method === "GET" && route === "/api/wishlist") {
    if (!user) return json(response, 401, { error: "Sign in to view your wishlist." });
    return sendWishlist(response, user);
  }
  const bookReviewsMatch = route.match(/^\/api\/books\/(\d+)\/reviews$/);
  if (method === "GET" && bookReviewsMatch) {
    const bookId = Number(bookReviewsMatch[1]);
    if (!database.prepare("SELECT id FROM books WHERE id = ?").get(bookId)) {
      return json(response, 404, { error: "Book not found." });
    }
    return sendBookReviews(response, user, bookId, url.searchParams.get("page"), url.searchParams.get("limit"));
  }
  if (method === "GET" && route === "/api/book-requests") return sendBookRequests(response, user);
  if (method === "GET" && route === "/api/notifications") {
    if (!user) return json(response, 401, { error: "Sign in to view notifications." });
    return sendNotifications(response, user);
  }
  if (method === "GET" && route === "/api/catalog") {
    const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
    const page = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    if (query.length < 2) return json(response, 400, { error: "Enter at least two characters to search the catalog." });
    const isbnQuery = query.replace(/[\s-]/g, "").toUpperCase();
    const isIsbnSearch = /^(?:\d{10}|\d{13})$/.test(isbnQuery);
    const cacheKey = `${isIsbnSearch ? isbnQuery : query.toLowerCase()}:${page}`;
    const cached = catalogResponseCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < catalogCacheLifetime) {
      return json(response, 200, cached.data);
    }
    const catalogUrl = new URL("https://openlibrary.org/search.json");
    catalogUrl.searchParams.set(isIsbnSearch ? "isbn" : "q", isIsbnSearch ? isbnQuery : query);
    catalogUrl.searchParams.set("page", String(page));
    catalogUrl.searchParams.set("limit", "24");
    catalogUrl.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,isbn,subject");
    let catalogResponse;
    try {
      catalogResponse = await fetch(catalogUrl, {
        headers: { "User-Agent": "BookBridge/1.0 (community library project)" },
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      return json(response, 503, { error: "The public book catalog is temporarily unavailable. Try again shortly." });
    }
    if (!catalogResponse.ok) return json(response, 503, { error: "The public book catalog is temporarily unavailable. Try again shortly." });
    const catalog = await catalogResponse.json();
    const results = (catalog.docs || []).map(book => ({
      id: book.key,
      key: book.key,
      title: book.title || "Untitled",
      author: (book.author_name || ["Unknown author"]).slice(0, 3).join(", "),
      category: catalogCategory(book.subject),
      status: "Catalog",
      year: book.first_publish_year || null,
      coverId: book.cover_i || null,
      isbn: (book.isbn || [])[0] || null,
      mine: false,
      catalogRecord: true
    }));
    const data = { page, pageSize: 24, total: catalog.numFound || 0, results };
    if (catalogResponseCache.size >= 100) catalogResponseCache.delete(catalogResponseCache.keys().next().value);
    catalogResponseCache.set(cacheKey, { data, cachedAt: Date.now() });
    return json(response, 200, data);
  }
  if (method === "GET" && route === "/api/books") return sendBooks(response, user);
  if (method === "GET" && route === "/api/books/search") return sendBookSearch(response, user, url);
  if (method === "GET" && route === "/api/requests") {
    if (!user) return json(response, 401, { error: "Sign in to view requests." });
    return sendRequests(response, user);
  }
  if (method === "GET" && route === "/api/conversations") {
    if (!user) return json(response, 401, { error: "Sign in to view conversations." });
    return sendConversations(response, user);
  }
  const conversationMessagesMatch = route.match(/^\/api\/conversations\/(\d+)\/messages$/);
  if (method === "GET" && conversationMessagesMatch) {
    if (!user) return json(response, 401, { error: "Sign in to view conversations." });
    return sendConversationMessages(response, user, Number(conversationMessagesMatch[1]), url);
  }

  if (["POST", "PATCH", "DELETE"].includes(method)) {
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== request.headers.host) {
      return json(response, 403, { error: "Cross-origin request blocked." });
    }
  }

  if (method === "POST" && route === "/api/verify-email") {
    const body = await readBody(request);
    const token = typeof body.token === "string" ? body.token : "";
    if (token.length < 20 || token.length > 200) return json(response, 400, { error: "This verification link is invalid or has expired." });
    if (!allowAuthAttempt(request, response, "verify-email", hashToken(token), { ip: 60, identity: 8 })) return;
    const tokenHash = hashToken(token);
    const record = database.prepare(`
      SELECT user_id AS userId FROM email_verification_tokens WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash, Date.now());
    if (!record) {
      database.prepare("DELETE FROM email_verification_tokens WHERE token_hash = ?").run(tokenHash);
      return json(response, 400, { error: "This verification link is invalid or has expired." });
    }
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE users SET email_verified_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'active'").run(record.userId);
      database.prepare("DELETE FROM email_verification_tokens WHERE token_hash = ?").run(tokenHash);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return json(response, 200, { verified: true });
  }

  if (method === "POST" && route === "/api/resend-verification") {
    if (!mailer.isConfigured()) return json(response, 503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(response, 400, { error: "Enter a valid email address." });
    if (!allowAuthAttempt(request, response, "resend-verification", email, { ip: 30, identity: 3 })) return;
    const account = database.prepare(`
      SELECT id, name, email FROM users
      WHERE email = ? AND status = 'active' AND email_verified_at IS NULL
    `).get(email);
    if (account) {
      const token = createVerificationToken(account.id);
      try {
        await sendVerificationEmail(account, token);
      } catch (error) {
        database.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(account.id);
        console.error("Could not send an email verification message:", error);
      }
    }
    return json(response, 200, { message: "If the account needs verification, an email has been sent." });
  }

  if (method === "POST" && route === "/api/forgot-password") {
    if (!mailer.isConfigured()) return json(response, 503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(response, 400, { error: "Enter a valid email address." });
    if (!allowAuthAttempt(request, response, "forgot-password", email, { ip: 30, identity: 5 })) return;
    const account = database.prepare(`
      SELECT id, name, email FROM users
      WHERE email = ? AND status = 'active' AND email_verified_at IS NOT NULL
    `).get(email);
    if (account) {
      const token = createPasswordResetToken(account.id);
      try {
        await sendPasswordResetEmail(account, token);
      } catch (error) {
        database.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(account.id);
        console.error("Could not send a password reset message:", error);
      }
    }
    return json(response, 200, { message: "If an active account matches that email, a reset link has been sent." });
  }

  if (method === "POST" && route === "/api/reset-password") {
    const body = await readBody(request);
    const token = typeof body.token === "string" ? body.token : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 10 || password.length > 128) return json(response, 400, { error: "Password must be between 10 and 128 characters." });
    if (token.length < 20 || token.length > 200) return json(response, 400, { error: "This password reset link is invalid or has expired." });
    const tokenHash = hashToken(token);
    if (!allowAuthAttempt(request, response, "reset-password", tokenHash, { ip: 30, identity: 5 })) return;
    const reset = database.prepare(`
      SELECT password_reset_tokens.user_id AS userId
      FROM password_reset_tokens JOIN users ON users.id = password_reset_tokens.user_id
      WHERE password_reset_tokens.token_hash = ? AND password_reset_tokens.expires_at > ?
        AND users.status = 'active'
    `).get(tokenHash, Date.now());
    if (!reset) {
      database.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
      return json(response, 400, { error: "This password reset link is invalid or has expired." });
    }
    const { salt, hash } = await hashPassword(password);
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
        .run(salt, hash, reset.userId);
      database.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(reset.userId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return json(response, 200, { reset: true });
  }

  if (method === "POST" && route === "/api/admin/login") {
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!allowAuthAttempt(request, response, "admin-login", email)) return;
    const account = database.prepare(`
      SELECT id, name, email, role, status, email_verified_at, password_salt, password_hash
      FROM users WHERE email = ?
    `).get(email);
    if (!account || account.role !== "admin" || account.status !== "active" || !account.email_verified_at || password.length > 128) {
      return json(response, 401, { error: "Administrator email or password is incorrect." });
    }
    const { hash } = await hashPassword(password, account.password_salt);
    const expected = Buffer.from(account.password_hash, "hex");
    const actual = Buffer.from(hash, "hex");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return json(response, 401, { error: "Administrator email or password is incorrect." });
    }
    const token = createSession(account.id);
    return json(response, 200, {
      user: { id: account.id, name: account.name, email: account.email, role: account.role }
    }, { "Set-Cookie": sessionCookie(token) });
  }

  if (method === "POST" && conversationMessagesMatch) {
    if (!user) return json(response, 401, { error: "Sign in to send messages." });
    const conversationId = Number(conversationMessagesMatch[1]);
    const conversation = getConversationForUser(conversationId, user.id);
    if (!conversation) return json(response, 404, { error: "Conversation not found." });
    const body = await readBody(request);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content || content.length > 2000) return json(response, 400, { error: "Message must be between 1 and 2,000 characters." });
    const result = database.prepare(`
      INSERT INTO messages (conversation_id, sender_id, content) VALUES (?, ?, ?)
    `).run(conversationId, user.id, content);
    const message = database.prepare(`
      SELECT messages.id, messages.sender_id AS senderId, users.name AS senderName,
        messages.content, messages.created_at AS createdAt, messages.read_at AS readAt
      FROM messages JOIN users ON users.id = messages.sender_id WHERE messages.id = ?
    `).get(Number(result.lastInsertRowid));
    return json(response, 201, { ...message, mine: true });
  }

  const conversationReadMatch = route.match(/^\/api\/conversations\/(\d+)\/read$/);
  if (method === "PATCH" && conversationReadMatch) {
    if (!user) return json(response, 401, { error: "Sign in to update messages." });
    const conversationId = Number(conversationReadMatch[1]);
    if (!getConversationForUser(conversationId, user.id)) return json(response, 404, { error: "Conversation not found." });
    const result = database.prepare(`
      UPDATE messages SET read_at = CURRENT_TIMESTAMP
      WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL
    `).run(conversationId, user.id);
    return json(response, 200, { updated: result.changes });
  }

  const reportMatch = route.match(/^\/api\/books\/(\d+)\/report$/);
  if (method === "POST" && reportMatch) {
    if (!user) return json(response, 401, { error: "Sign in to report a listing." });
    const bookId = Number(reportMatch[1]);
    const book = database.prepare("SELECT id, title, owner_id AS ownerId FROM books WHERE id = ?").get(bookId);
    if (!book) return json(response, 404, { error: "Book listing not found." });
    if (book.ownerId === user.id) return json(response, 400, { error: "You cannot report your own listing." });
    const body = await readBody(request);
    const reason = typeof body.reason === "string" ? body.reason : "";
    const details = typeof body.details === "string" ? body.details.trim() : "";
    if (!["Inappropriate", "Misleading", "Unavailable", "Other"].includes(reason)) {
      return json(response, 400, { error: "Choose a valid report reason." });
    }
    if (details.length > 500) return json(response, 400, { error: "Report details must be 500 characters or fewer." });
    try {
      const result = database.prepare(`
        INSERT INTO reports (book_id, book_title, reporter_id, reporter_name, reason, details)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(book.id, book.title, user.id, user.name, reason, details);
      return json(response, 201, { id: Number(result.lastInsertRowid), submitted: true });
    } catch (error) {
      if (String(error.message).includes("reports.reporter_id") && String(error.message).includes("reports.book_id")) {
        return json(response, 409, { error: "You already have an open report for this listing." });
      }
      throw error;
    }
  }

  if (method === "PATCH" && adminUserMatch) {
    const admin = requireAdmin(request, response);
    if (!admin) return;
    const targetId = Number(adminUserMatch[1]);
    const target = database.prepare("SELECT id, role, status FROM users WHERE id = ?").get(targetId);
    if (!target) return json(response, 404, { error: "User not found." });
    const body = await readBody(request);
    const status = typeof body.status === "string" ? body.status : "";
    if (!["active", "suspended"].includes(status)) return json(response, 400, { error: "Choose a valid account status." });
    if (targetId === admin.id && status === "suspended") return json(response, 409, { error: "You cannot suspend your own administrator account." });
    if (target.role === "admin" && target.status === "active" && status === "suspended") {
      const activeAdmins = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'").get().count;
      if (activeAdmins <= 1) return json(response, 409, { error: "The last active administrator cannot be suspended." });
    }
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, targetId);
      if (status === "suspended") database.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
      logAdminAction(admin, status === "suspended" ? "suspend_user" : "reactivate_user", "user", targetId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return json(response, 200, { id: targetId, status });
  }

  const adminReportMatch = route.match(/^\/api\/admin\/reports\/(\d+)$/);
  if (method === "PATCH" && adminReportMatch) {
    const admin = requireAdmin(request, response);
    if (!admin) return;
    const reportId = Number(adminReportMatch[1]);
    const report = database.prepare("SELECT id, status FROM reports WHERE id = ?").get(reportId);
    if (!report) return json(response, 404, { error: "Report not found." });
    const body = await readBody(request);
    const status = typeof body.status === "string" ? body.status : "";
    if (!["Open", "Reviewed", "Dismissed"].includes(status)) return json(response, 400, { error: "Choose a valid report status." });
    database.prepare(`
      UPDATE reports SET status = ?, admin_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(status, admin.id, reportId);
    logAdminAction(admin, `report_${status.toLowerCase()}`, "report", reportId);
    return json(response, 200, { id: reportId, status });
  }

  const adminBookMatch = route.match(/^\/api\/admin\/books\/(\d+)$/);
  if (method === "DELETE" && adminBookMatch) {
    const admin = requireAdmin(request, response);
    if (!admin) return;
    const bookId = Number(adminBookMatch[1]);
    const book = database.prepare("SELECT id, title, cover_path AS coverPath FROM books WHERE id = ?").get(bookId);
    if (!book) return json(response, 404, { error: "Book listing not found." });
    const acceptedRequest = database.prepare("SELECT id FROM requests WHERE book_id = ? AND status = 'Accepted'").get(bookId);
    if (acceptedRequest) return json(response, 409, { error: "Complete or resolve the accepted exchange before removing this listing." });
    const pending = database.prepare("SELECT id, requester_id AS requesterId FROM requests WHERE book_id = ? AND status = 'Pending'").all(bookId);
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const exchangeRequest of pending) {
        notifyUser(exchangeRequest.requesterId, "listing_removed", `A book listing you requested was removed by an administrator.`, {
          bookId, exchangeRequestId: exchangeRequest.id
        });
      }
      database.prepare("DELETE FROM requests WHERE book_id = ? AND status = 'Pending'").run(bookId);
      database.prepare("DELETE FROM books WHERE id = ?").run(bookId);
      logAdminAction(admin, "remove_book", "book", bookId, book.title);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    await removeCover(book.coverPath);
    return json(response, 200, { deleted: true });
  }

  if (method === "POST" && route === "/api/wishlist") {
    if (!user) return json(response, 401, { error: "Sign in to save books to your wishlist." });
    const body = await readBody(request);
    const bookId = Number(body.bookId);
    if (!Number.isSafeInteger(bookId) || bookId < 1) return json(response, 400, { error: "Choose a valid book." });
    if (!database.prepare("SELECT id FROM books WHERE id = ?").get(bookId)) return json(response, 404, { error: "Book not found." });
    try {
      database.prepare("INSERT INTO wishlists (user_id, book_id) VALUES (?, ?)").run(user.id, bookId);
    } catch (error) {
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 409, { error: "This book is already in your wishlist." });
      }
      throw error;
    }
    return json(response, 201, { saved: true });
  }

  const bookViewMatch = route.match(/^\/api\/books\/(\d+)\/view$/);
  if (method === "POST" && bookViewMatch) {
    if (!user) return json(response, 401, { error: "Sign in to save your reading activity." });
    const bookId = Number(bookViewMatch[1]);
    if (!database.prepare("SELECT id FROM books WHERE id = ?").get(bookId)) return json(response, 404, { error: "Book not found." });
    database.prepare(`
      INSERT INTO book_views (user_id, book_id, viewed_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id, book_id) DO UPDATE SET viewed_at = CURRENT_TIMESTAMP
    `).run(user.id, bookId);
    return json(response, 200, { recorded: true });
  }

  if (method === "POST" && bookReviewsMatch) {
    if (!user) return json(response, 401, { error: "Sign in to write a review." });
    const bookId = Number(bookReviewsMatch[1]);
    if (!database.prepare("SELECT id FROM books WHERE id = ?").get(bookId)) return json(response, 404, { error: "Book not found." });
    const body = await readBody(request);
    const rating = Number(body.rating);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return json(response, 400, { error: "Choose a rating from 1 to 5 stars." });
    }
    if (content.length < 10 || content.length > 1200) {
      return json(response, 400, { error: "Review text must be between 10 and 1,200 characters." });
    }
    try {
      database.prepare("INSERT INTO reviews (book_id, user_id, rating, content) VALUES (?, ?, ?, ?)")
        .run(bookId, user.id, rating, content);
    } catch (error) {
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 409, { error: "You already reviewed this book. Edit your existing review instead." });
      }
      throw error;
    }
    return sendBookReviews(response, user, bookId, "1", "10");
  }

  if (method === "POST" && route === "/api/register") {
    const body = await readBody(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!allowAuthAttempt(request, response, "register", email, { ip: 30, identity: 5 })) return;
    if (name.length < 2 || name.length > 60) return json(response, 400, { error: "Name must be between 2 and 60 characters." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(response, 400, { error: "Enter a valid email address." });
    if (password.length < 10 || password.length > 128) return json(response, 400, { error: "Password must be between 10 and 128 characters." });
    if (!mailer.isConfigured()) return json(response, 503, { error: "Email delivery is not configured. Contact the BookBridge site operator." });
    const { salt, hash } = await hashPassword(password);
    let newUser;
    let verificationToken;
    let registrationTransaction = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      registrationTransaction = true;
      const result = database.prepare("INSERT INTO users (name, email, password_salt, password_hash) VALUES (?, ?, ?, ?)")
        .run(name, email, salt, hash);
      newUser = database.prepare("SELECT id, name, email FROM users WHERE id = ?").get(Number(result.lastInsertRowid));
      verificationToken = createVerificationToken(newUser.id);
      database.exec("COMMIT");
      registrationTransaction = false;
    } catch (error) {
      if (registrationTransaction) database.exec("ROLLBACK");
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 202, { verificationRequired: true });
      }
      throw error;
    }
    try {
      await sendVerificationEmail(newUser, verificationToken);
    } catch (error) {
      database.prepare("DELETE FROM users WHERE id = ? AND email_verified_at IS NULL").run(newUser.id);
      console.error("Could not send an email verification message:", error);
      return json(response, 503, { error: "Your account could not be activated because its verification email could not be sent. Please try again later." });
    }
    return json(response, 202, { user: safeUser(newUser), verificationRequired: true });
  }

  if (method === "POST" && route === "/api/login") {
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!allowAuthAttempt(request, response, "login", email)) return;
    const account = database.prepare(`
      SELECT id, name, email, status, email_verified_at, password_salt, password_hash FROM users WHERE email = ?
    `).get(email);
    if (!account || account.status !== "active" || !account.email_verified_at || password.length > 128) {
      return json(response, 401, { error: "Email or password is incorrect." });
    }
    const { hash } = await hashPassword(password, account.password_salt);
    const expected = Buffer.from(account.password_hash, "hex");
    const actual = Buffer.from(hash, "hex");
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return json(response, 401, { error: "Email or password is incorrect." });
    }
    const token = createSession(account.id);
    return json(response, 200, { user: safeUser(account) }, { "Set-Cookie": sessionCookie(token) });
  }

  if (method === "POST" && route === "/api/logout") {
    const token = parseCookies(request).bb_session;
    if (token) database.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .run(crypto.createHash("sha256").update(token).digest("hex"));
    return json(response, 200, { user: null }, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (method === "POST" && route === "/api/books") {
    if (!user) return json(response, 401, { error: "Sign in to list a book." });
    const body = await readBody(request, 1_500_000);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const author = typeof body.author === "string" ? body.author.trim() : "";
    const isbn = normalizeIsbn(body.isbn);
    const category = typeof body.category === "string" ? body.category : "";
    const status = typeof body.status === "string" ? body.status : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (!title || title.length > 100) return json(response, 400, { error: "Book title is required (up to 100 characters)." });
    if (!author || author.length > 80) return json(response, 400, { error: "Author is required (up to 80 characters)." });
    if (description.length > 1000) return json(response, 400, { error: "Description must be 1,000 characters or fewer." });
    if (!categories.has(category) || !["Available", "Exchange"].includes(status)) return json(response, 400, { error: "Choose a valid category and listing type." });
    const icons = { Programming: "💻", Science: "🔬", Literature: "📖", Education: "🎓", Engineering: "⚙️", Other: "📘" };
    const tones = ["green", "peach", "blue", "lilac", "yellow", "pink"];
    const coverPath = await saveCover(body.coverDataUrl);
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare(`
        INSERT INTO books (title, author, isbn, category, listing_type, icon, tone, owner_id, description, cover_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(title, author, isbn, category, status, icons[category], tones[crypto.randomInt(tones.length)], user.id, description, coverPath);
      fulfillWantedRequests(title, Number(result.lastInsertRowid));
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      await removeCover(coverPath);
      throw error;
    }
    return sendBooks(response, user);
  }

  const bookMatch = route.match(/^\/api\/books\/(\d+)$/);
  if (bookMatch && method === "PATCH") {
    if (!user) return json(response, 401, { error: "Sign in to edit a book listing." });
    const body = await readBody(request, 1_500_000);
    const bookId = Number(bookMatch[1]);
    const book = database.prepare("SELECT * FROM books WHERE id = ? AND owner_id = ?").get(bookId, user.id);
    if (!book) return json(response, 404, { error: "Your book listing was not found." });
    const title = typeof body.title === "string" ? body.title.trim() : book.title;
    const author = typeof body.author === "string" ? body.author.trim() : book.author;
    const isbn = body.isbn === undefined ? book.isbn : normalizeIsbn(body.isbn);
    const category = typeof body.category === "string" ? body.category : book.category;
    const status = typeof body.status === "string" ? body.status : book.listing_type;
    const description = typeof body.description === "string" ? body.description.trim() : book.description;
    const availability = typeof body.availability === "string" ? body.availability : book.availability;
    if (!title || title.length > 100) return json(response, 400, { error: "Book title is required (up to 100 characters)." });
    if (!author || author.length > 80) return json(response, 400, { error: "Author is required (up to 80 characters)." });
    if (description.length > 1000) return json(response, 400, { error: "Description must be 1,000 characters or fewer." });
    if (!categories.has(category) || !["Available", "Exchange"].includes(status) || !["Available", "Unavailable"].includes(availability)) {
      return json(response, 400, { error: "Choose a valid category, listing type, and availability." });
    }
    if (availability === "Unavailable" && book.availability !== "Unavailable") {
      const pendingRequest = database.prepare("SELECT id FROM requests WHERE book_id = ? AND status IN ('Pending', 'Accepted')").get(bookId);
      if (pendingRequest) return json(response, 409, { error: "Resolve open exchange requests before marking this listing unavailable." });
    }
    let coverPath = book.cover_path;
    if (typeof body.coverDataUrl === "string" && body.coverDataUrl) coverPath = await saveCover(body.coverDataUrl);
    else if (body.removeCover === true) coverPath = null;
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare(`
        UPDATE books SET title = ?, author = ?, isbn = ?, category = ?, listing_type = ?,
          description = ?, availability = ?, cover_path = ? WHERE id = ? AND owner_id = ?
      `).run(title, author, isbn, category, status, description, availability, coverPath, bookId, user.id);
      if (availability === "Available" &&
        (book.availability !== "Available" || title.toLowerCase() !== book.title.toLowerCase())) {
        fulfillWantedRequests(title, bookId);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      if (coverPath !== book.cover_path) await removeCover(coverPath);
      throw error;
    }
    if (coverPath !== book.cover_path) await removeCover(book.cover_path);
    return sendBooks(response, user);
  }
  if (bookMatch && method === "DELETE") {
    if (!user) return json(response, 401, { error: "Sign in to delete a book listing." });
    const bookId = Number(bookMatch[1]);
    const book = database.prepare("SELECT id, cover_path AS coverPath FROM books WHERE id = ? AND owner_id = ?").get(bookId, user.id);
    if (!book) return json(response, 404, { error: "Your book listing was not found." });
    const acceptedRequest = database.prepare("SELECT id FROM requests WHERE book_id = ? AND status = 'Accepted'").get(bookId);
    if (acceptedRequest) return json(response, 409, { error: "This listing has an accepted exchange. Mark the exchange complete before deleting it." });
    const pendingRequests = database.prepare("SELECT id, requester_id AS requesterId FROM requests WHERE book_id = ? AND status = 'Pending'").all(bookId);
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const exchangeRequest of pendingRequests) {
        notifyUser(exchangeRequest.requesterId, "listing_removed", `A book listing you requested was removed by its owner.`, { bookId });
      }
      database.prepare("DELETE FROM requests WHERE book_id = ? AND status = 'Pending'").run(bookId);
      database.prepare("DELETE FROM books WHERE id = ? AND owner_id = ?").run(bookId, user.id);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    await removeCover(book.coverPath);
    return json(response, 200, { deleted: true });
  }

  if (method === "POST" && route === "/api/requests") {
    if (!user) return json(response, 401, { error: "Sign in to request a book." });
    const body = await readBody(request);
    const bookId = Number(body.bookId);
    if (!Number.isSafeInteger(bookId) || bookId < 1) return json(response, 400, { error: "Choose a valid book." });
    const book = database.prepare(`
      SELECT books.id, books.owner_id, books.title, books.availability,
        users.name AS ownerName, users.status AS ownerStatus
      FROM books LEFT JOIN users ON users.id = books.owner_id WHERE books.id = ?
    `).get(bookId);
    if (!book) return json(response, 404, { error: "That book is no longer listed." });
    if (!book.owner_id) return json(response, 409, { error: "This catalog record has no community copy yet." });
    if (book.ownerStatus !== "active") return json(response, 409, { error: "This listing is not currently available for exchange." });
    if (book.owner_id === user.id) return json(response, 400, { error: "You cannot request your own book." });
    if (book.availability !== "Available") return json(response, 409, { error: "This book is currently unavailable." });
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare(`
        INSERT INTO requests (book_id, requester_id, book_title, owner_id_snapshot, owner_name_snapshot)
        VALUES (?, ?, ?, ?, ?)
      `).run(bookId, user.id, book.title, book.owner_id, book.ownerName || "BookBridge Library");
      notifyUser(book.owner_id, "exchange_request", `${user.name} requested "${book.title}".`, {
        bookId, exchangeRequestId: Number(result.lastInsertRowid)
      });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 409, { error: "You have already requested this book." });
      }
      throw error;
    }
    return sendRequests(response, user);
  }

  if (method === "POST" && route === "/api/book-requests") {
    if (!user) return json(response, 401, { error: "Sign in to request an unavailable book." });
    const body = await readBody(request);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const author = typeof body.author === "string" ? body.author.trim() : "";
    const category = typeof body.category === "string" ? body.category : "";
    const notes = typeof body.notes === "string" ? body.notes.trim() : "";
    if (title.length < 2 || title.length > 100) return json(response, 400, { error: "Book title must be between 2 and 100 characters." });
    if (author.length > 80 || notes.length > 500) return json(response, 400, { error: "Author or notes exceed the allowed length." });
    if (!categories.has(category)) return json(response, 400, { error: "Choose a valid category." });
    const availableCopy = database.prepare(`
      SELECT id FROM books WHERE lower(trim(title)) = lower(trim(?)) AND owner_id IS NOT NULL AND availability = 'Available'
      LIMIT 1
    `).get(title);
    if (availableCopy) return json(response, 409, { error: "A community copy is already available. Request it from the library instead." });
    const existing = database.prepare(`
      SELECT id FROM book_requests WHERE requester_id = ? AND status = 'Open' AND lower(trim(title)) = lower(trim(?))
    `).get(user.id, title);
    if (existing) return json(response, 409, { error: "You already have an open request for that title." });
    const result = database.prepare(`
      INSERT INTO book_requests (requester_id, title, author, category, notes)
      VALUES (?, ?, ?, ?, ?)
    `).run(user.id, title, author, category, notes);
    return json(response, 201, { id: Number(result.lastInsertRowid) });
  }

  if (method === "DELETE") {
    const wantedMatch = route.match(/^\/api\/book-requests\/(\d+)$/);
    if (wantedMatch) {
      if (!user) return json(response, 401, { error: "Sign in to cancel a book request." });
      const result = database.prepare(`
        UPDATE book_requests SET status = 'Cancelled'
        WHERE id = ? AND requester_id = ? AND status = 'Open'
      `).run(Number(wantedMatch[1]), user.id);
      if (!result.changes) return json(response, 404, { error: "Open book request not found." });
      return json(response, 200, { cancelled: true });
    }
  }

  if (method === "PATCH" && route === "/api/notifications/read-all") {
    if (!user) return json(response, 401, { error: "Sign in to update notifications." });
    database.prepare("UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = ? AND read_at IS NULL").run(user.id);
    return json(response, 200, { updated: true });
  }
  const wishlistMatch = route.match(/^\/api\/wishlist\/(\d+)$/);
  if (method === "DELETE" && wishlistMatch) {
    if (!user) return json(response, 401, { error: "Sign in to update your wishlist." });
    const result = database.prepare("DELETE FROM wishlists WHERE user_id = ? AND book_id = ?")
      .run(user.id, Number(wishlistMatch[1]));
    if (!result.changes) return json(response, 404, { error: "Wishlist item not found." });
    return json(response, 200, { removed: true });
  }

  const reviewMatch = route.match(/^\/api\/reviews\/(\d+)$/);
  if (reviewMatch && method === "PATCH") {
    if (!user) return json(response, 401, { error: "Sign in to edit your review." });
    const review = database.prepare("SELECT id, book_id AS bookId FROM reviews WHERE id = ? AND user_id = ?")
      .get(Number(reviewMatch[1]), user.id);
    if (!review) return json(response, 404, { error: "Your review was not found." });
    const body = await readBody(request);
    const rating = Number(body.rating);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return json(response, 400, { error: "Choose a rating from 1 to 5 stars." });
    }
    if (content.length < 10 || content.length > 1200) {
      return json(response, 400, { error: "Review text must be between 10 and 1,200 characters." });
    }
    database.prepare(`
      UPDATE reviews SET rating = ?, content = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ?
    `).run(rating, content, review.id, user.id);
    return sendBookReviews(response, user, review.bookId, "1", "10");
  }
  if (reviewMatch && method === "DELETE") {
    if (!user) return json(response, 401, { error: "Sign in to delete your review." });
    const result = database.prepare("DELETE FROM reviews WHERE id = ? AND user_id = ?")
      .run(Number(reviewMatch[1]), user.id);
    if (!result.changes) return json(response, 404, { error: "Your review was not found." });
    return json(response, 200, { deleted: true });
  }

  const notificationMatch = route.match(/^\/api\/notifications\/(\d+)$/);
  if (notificationMatch && method === "PATCH") {
    if (!user) return json(response, 401, { error: "Sign in to update notifications." });
    const result = database.prepare(`
      UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND read_at IS NULL
    `).run(Number(notificationMatch[1]), user.id);
    if (!result.changes) return json(response, 404, { error: "Unread notification not found." });
    return json(response, 200, { updated: true });
  }

  const requestMatch = route.match(/^\/api\/requests\/(\d+)$/);
  if (requestMatch && method === "PATCH") {
    if (!user) return json(response, 401, { error: "Sign in to update a request." });
    const body = await readBody(request);
    const exchangeRequest = database.prepare(`
      SELECT requests.id, requests.book_id AS bookId, requests.requester_id AS requesterId,
        requests.status, books.owner_id AS ownerId
      FROM requests JOIN books ON books.id = requests.book_id WHERE requests.id = ?
    `).get(Number(requestMatch[1]));
    if (!exchangeRequest) return json(response, 404, { error: "Request not found." });
    if (body.status === "Completed" && exchangeRequest.status === "Accepted" &&
      (exchangeRequest.ownerId === user.id || exchangeRequest.requesterId === user.id)) {
      database.exec("BEGIN IMMEDIATE");
      try {
        database.prepare("UPDATE requests SET status = 'Completed' WHERE id = ?").run(exchangeRequest.id);
        database.prepare("UPDATE books SET availability = 'Unavailable' WHERE id = ?").run(exchangeRequest.bookId);
        const otherUserId = exchangeRequest.ownerId === user.id ? exchangeRequest.requesterId : exchangeRequest.ownerId;
        const book = database.prepare("SELECT title FROM books WHERE id = ?").get(exchangeRequest.bookId);
        notifyUser(otherUserId, "exchange_completed", `The exchange for "${book.title}" was marked complete.`, {
          bookId: exchangeRequest.bookId, exchangeRequestId: exchangeRequest.id
        });
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } else if (["Accepted", "Declined"].includes(body.status) && exchangeRequest.ownerId === user.id && exchangeRequest.status === "Pending") {
      if (body.status === "Accepted") {
        const book = database.prepare("SELECT availability FROM books WHERE id = ?").get(exchangeRequest.bookId);
        if (book.availability !== "Available") return json(response, 409, { error: "This book is no longer available." });
        const alreadyAccepted = database.prepare("SELECT id FROM requests WHERE book_id = ? AND status = 'Accepted'")
          .get(exchangeRequest.bookId);
        if (alreadyAccepted) return json(response, 409, { error: "Another request for this book has already been accepted." });
      }
      database.exec("BEGIN IMMEDIATE");
      try {
        database.prepare("UPDATE requests SET status = ? WHERE id = ?").run(body.status, exchangeRequest.id);
        if (body.status === "Accepted") {
          database.prepare("UPDATE books SET availability = 'Unavailable' WHERE id = ?").run(exchangeRequest.bookId);
          database.prepare("INSERT OR IGNORE INTO conversations (exchange_request_id) VALUES (?)").run(exchangeRequest.id);
        }
        const requester = database.prepare("SELECT title FROM books WHERE id = ?").get(exchangeRequest.bookId);
        notifyUser(exchangeRequest.requesterId, body.status === "Accepted" ? "request_accepted" : "request_declined",
          `Your request for "${requester.title}" was ${body.status.toLowerCase()}.`, {
            bookId: exchangeRequest.bookId, exchangeRequestId: exchangeRequest.id
          });
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } else {
      return json(response, 403, { error: "You cannot make that change to this request." });
    }
    return sendRequests(response, user);
  }

  if (requestMatch && method === "DELETE") {
    if (!user) return json(response, 401, { error: "Sign in to cancel a request." });
    const exchangeRequest = database.prepare(`
      SELECT requests.book_id AS bookId, books.owner_id AS ownerId, books.title
      FROM requests JOIN books ON books.id = requests.book_id
      WHERE requests.id = ? AND requests.requester_id = ? AND requests.status = 'Pending'
    `).get(Number(requestMatch[1]), user.id);
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare("DELETE FROM requests WHERE id = ? AND requester_id = ? AND status = 'Pending'")
        .run(Number(requestMatch[1]), user.id);
      if (!result.changes) {
        database.exec("ROLLBACK");
        return json(response, 404, { error: "Pending request not found." });
      }
      if (exchangeRequest) notifyUser(exchangeRequest.ownerId, "request_cancelled", `A request for "${exchangeRequest.title}" was cancelled.`, {
        bookId: exchangeRequest.bookId
      });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return sendRequests(response, user);
  }

  json(response, 404, { error: "API route not found." });
}

const server = http.createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: https://covers.openlibrary.org https://archive.org https://*.archive.org; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");

  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(request, response, url);
    if (request.method !== "GET" && request.method !== "HEAD") return json(response, 405, { error: "Method not allowed." });
    const uploadMatch = url.pathname.match(/^\/uploads\/([a-f0-9-]+\.(?:png|jpg|webp))$/);
    if (uploadMatch) {
      const uploadPath = path.join(uploadsDirectory, uploadMatch[1]);
      try {
        const content = await fs.promises.readFile(uploadPath);
        const type = uploadMatch[1].endsWith(".png") ? "image/png" : uploadMatch[1].endsWith(".webp") ? "image/webp" : "image/jpeg";
        response.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
        return response.end(request.method === "HEAD" ? undefined : content);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return response.end("Not found");
      }
    }
    const publicFiles = {
      "/": { name: "index.html", type: "text/html; charset=utf-8" },
      "/index.html": { name: "index.html", type: "text/html; charset=utf-8" },
      "/app.js": { name: "app.js", type: "text/javascript; charset=utf-8" },
      "/admin": { name: "admin.html", type: "text/html; charset=utf-8" },
      "/admin.html": { name: "admin.html", type: "text/html; charset=utf-8" },
      "/admin.js": { name: "admin.js", type: "text/javascript; charset=utf-8" },
      "/account-recovery": { name: "account-recovery.html", type: "text/html; charset=utf-8" },
      "/verify-email": { name: "verify-email.html", type: "text/html; charset=utf-8" }
    };
    const file = publicFiles[url.pathname];
    if (!file) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Not found");
    }
    const content = await fs.promises.readFile(path.join(root, file.name));
    response.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : content);
  } catch (error) {
    if (response.headersSent || response.destroyed) return;
    if (!error.status) console.error("BookBridge request failed:", error);
    json(response, error.status || 500, { error: error.status ? error.message : "Something went wrong. Please try again." });
  }
});

const port = Number(process.env.PORT) || 3000;
const emailOutboxTimer = setInterval(() => {
  processEmailOutbox().catch(error => console.error("Email outbox processing failed:", error));
}, 2_000);
emailOutboxTimer.unref();
server.listen(port, "0.0.0.0", () => console.log(`BookBridge running on http://localhost:${port}`));
