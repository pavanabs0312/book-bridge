const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function initializeDatabase(databasePath) {
  if (databasePath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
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
    CREATE TABLE IF NOT EXISTS dev_emails (
      id INTEGER PRIMARY KEY,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS dev_emails_created_idx ON dev_emails(id DESC);
    CREATE TABLE IF NOT EXISTS partnership_inquiries (
      id INTEGER PRIMARY KEY,
      institution_name TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      email TEXT NOT NULL,
      institution_type TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS partnership_inquiries_created_idx ON partnership_inquiries(id DESC);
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

  return database;
}

module.exports = { initializeDatabase };
