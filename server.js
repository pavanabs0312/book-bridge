const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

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
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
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
`);

const existingBookColumns = new Set(database.prepare("PRAGMA table_info(books)").all().map(column => column.name));
if (!existingBookColumns.has("description")) database.exec("ALTER TABLE books ADD COLUMN description TEXT NOT NULL DEFAULT ''");
if (!existingBookColumns.has("cover_path")) database.exec("ALTER TABLE books ADD COLUMN cover_path TEXT");
if (!existingBookColumns.has("availability")) database.exec("ALTER TABLE books ADD COLUMN availability TEXT NOT NULL DEFAULT 'Available'");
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
const categories = new Set(["Programming", "Science", "Literature", "Education", "Engineering", "Other"]);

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
    SELECT users.id, users.name, users.email
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(tokenHash, Date.now());
  return session || null;
}

function requireUser(request, response) {
  const user = readUser(request);
  if (!user) json(response, 401, { error: "Sign in to continue." });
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
    SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.description,
      books.cover_path AS coverUrl, books.availability, books.created_at AS createdAt,
      COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books
    LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    GROUP BY books.id
    ORDER BY books.id DESC
  `).all().map(book => ({ ...book, mine: Boolean(user && book.ownerId === user.id) }));
  json(response, 200, books);
}

function sendRequests(response, user) {
  const requests = database.prepare(`
    SELECT requests.id, requests.book_id AS bookId, requests.status, requests.created_at AS createdAt,
      COALESCE(books.title, requests.book_title) AS title,
      COALESCE(books.owner_id, requests.owner_id_snapshot) AS ownerId,
      requester.name AS requesterName,
      COALESCE(owner.name, requests.owner_name_snapshot) AS ownerName,
      requests.requester_id = ? AS mine
    FROM requests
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

function sendStats(response) {
  const totals = database.prepare(`
    SELECT COUNT(*) AS books,
      (SELECT COUNT(*) FROM users) AS members,
      (SELECT COUNT(*) FROM requests) AS requests,
      (SELECT COUNT(*) FROM requests WHERE status = 'Completed') AS completed
    FROM books WHERE owner_id IS NOT NULL
  `).get();
  const recent = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.cover_path AS coverUrl,
      books.availability, books.created_at AS createdAt, COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NOT NULL
    GROUP BY books.id ORDER BY books.id DESC LIMIT 4
  `).all();
  const popular = database.prepare(`
    SELECT books.id, books.title, books.author, books.category, books.listing_type AS status,
      books.icon, books.tone, books.owner_id AS ownerId, books.cover_path AS coverUrl,
      books.availability, books.created_at AS createdAt, COALESCE(users.name, 'BookBridge Library') AS ownerName,
      COUNT(requests.id) AS requestCount
    FROM books LEFT JOIN users ON users.id = books.owner_id
    LEFT JOIN requests ON requests.book_id = books.id
    WHERE books.owner_id IS NOT NULL
    GROUP BY books.id ORDER BY requestCount DESC, books.id DESC LIMIT 4
  `).all();
  json(response, 200, { ...totals, recent, popular });
}

async function handleApi(request, response, url) {
  const method = request.method;
  const route = url.pathname;
  const user = readUser(request);

  if (method === "GET" && route === "/api/me") {
    return json(response, 200, { user: user ? safeUser(user) : null });
  }
  if (method === "GET" && route === "/api/stats") return sendStats(response);
  if (method === "GET" && route === "/api/book-requests") return sendBookRequests(response, user);
  if (method === "GET" && route === "/api/notifications") {
    if (!user) return json(response, 401, { error: "Sign in to view notifications." });
    return sendNotifications(response, user);
  }
  if (method === "GET" && route === "/api/catalog") {
    const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
    const page = Math.max(1, Math.min(1000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    if (query.length < 2) return json(response, 400, { error: "Enter at least two characters to search the catalog." });
    const catalogUrl = new URL("https://openlibrary.org/search.json");
    catalogUrl.searchParams.set("q", query);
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
    return json(response, 200, { page, pageSize: 24, total: catalog.numFound || 0, results });
  }
  if (method === "GET" && route === "/api/books") return sendBooks(response, user);
  if (method === "GET" && route === "/api/requests") {
    if (!user) return json(response, 401, { error: "Sign in to view requests." });
    return sendRequests(response, user);
  }

  if (["POST", "PATCH", "DELETE"].includes(method)) {
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== request.headers.host) {
      return json(response, 403, { error: "Cross-origin request blocked." });
    }
  }

  if (method === "POST" && route === "/api/register") {
    const body = await readBody(request);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (name.length < 2 || name.length > 60) return json(response, 400, { error: "Name must be between 2 and 60 characters." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json(response, 400, { error: "Enter a valid email address." });
    if (password.length < 10 || password.length > 128) return json(response, 400, { error: "Password must be between 10 and 128 characters." });
    const { salt, hash } = await hashPassword(password);
    try {
      const result = database.prepare("INSERT INTO users (name, email, password_salt, password_hash) VALUES (?, ?, ?, ?)")
        .run(name, email, salt, hash);
      const newUser = database.prepare("SELECT id, name, email FROM users WHERE id = ?").get(Number(result.lastInsertRowid));
      const token = createSession(newUser.id);
      return json(response, 201, { user: safeUser(newUser) }, { "Set-Cookie": sessionCookie(token) });
    } catch (error) {
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 409, { error: "An account with that email already exists." });
      }
      throw error;
    }
  }

  if (method === "POST" && route === "/api/login") {
    const body = await readBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const account = database.prepare("SELECT id, name, email, password_salt, password_hash FROM users WHERE email = ?").get(email);
    if (!account || password.length > 128) return json(response, 401, { error: "Email or password is incorrect." });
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
        INSERT INTO books (title, author, category, listing_type, icon, tone, owner_id, description, cover_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(title, author, category, status, icons[category], tones[crypto.randomInt(tones.length)], user.id, description, coverPath);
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
        UPDATE books SET title = ?, author = ?, category = ?, listing_type = ?,
          description = ?, availability = ?, cover_path = ? WHERE id = ? AND owner_id = ?
      `).run(title, author, category, status, description, availability, coverPath, bookId, user.id);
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
      SELECT books.id, books.owner_id, books.title, books.availability, users.name AS ownerName
      FROM books LEFT JOIN users ON users.id = books.owner_id WHERE books.id = ?
    `).get(bookId);
    if (!book) return json(response, 404, { error: "That book is no longer listed." });
    if (!book.owner_id) return json(response, 409, { error: "This catalog record has no community copy yet." });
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
        if (body.status === "Accepted") database.prepare("UPDATE books SET availability = 'Unavailable' WHERE id = ?").run(exchangeRequest.bookId);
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
      "/app.js": { name: "app.js", type: "text/javascript; charset=utf-8" }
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
server.listen(port, "0.0.0.0", () => console.log(`BookBridge running on http://localhost:${port}`));
