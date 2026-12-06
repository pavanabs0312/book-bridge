const crypto = require("node:crypto");
const path = require("node:path");
const { initializeDatabase } = require("../db-init");

const root = path.join(__dirname, "..");
const databasePath = process.env.DATABASE_PATH || path.join(root, "data", "bookbridge.sqlite");
const database = initializeDatabase(databasePath);

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => {
      if (error) reject(error);
      else resolve({ salt, hash: key.toString("hex") });
    });
  });
}

async function ensureUser({ name, email, password, role = "student" }) {
  const normalized = email.trim().toLowerCase();
  const existing = database.prepare("SELECT id, name, email, role FROM users WHERE lower(email) = ?").get(normalized);
  if (existing) {
    database.prepare("UPDATE users SET role = ?, status = 'active', email_verified_at = COALESCE(email_verified_at, CURRENT_TIMESTAMP) WHERE id = ?")
      .run(role, existing.id);
    return existing.id;
  }
  const { salt, hash } = await hashPassword(password);
  const result = database.prepare(`
    INSERT INTO users (name, email, password_salt, password_hash, role, status, email_verified_at)
    VALUES (?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
  `).run(name, normalized, salt, hash, role);
  return Number(result.lastInsertRowid);
}

const sampleDescriptions = {
  "Python Programming": {
    isbn: "9789352605217",
    description: "Well-maintained B.Tech Python textbook with clear examples and chapter exercises."
  },
  "Java: The Complete Reference": {
    isbn: "9781260440232",
    description: "11th Edition, clean pages with no highlights. Available to borrow for the semester."
  },
  "Introduction to Algorithms": {
    isbn: "9780262046305",
    description: "CLRS classic algorithms reference. Happy to exchange for Systems or Networks books."
  },
  "A Brief History of Time": {
    isbn: "9780553380163",
    description: "Paperback in very good condition. Great introductory cosmology read."
  },
  "Wings of Fire": {
    isbn: "9788173711466",
    description: "Autobiography of Dr. A. P. J. Abdul Kalam. Lightly read paperback."
  },
  "The Alchemist": {
    isbn: "9780062315007",
    description: "Clean English paperback edition ready to lend to fellow students."
  },
  "Engineering Mathematics": {
    isbn: "9788193328491",
    description: "Higher Engineering Mathematics for semester exams; includes solved question notes."
  },
  "Database System Concepts": {
    isbn: "9780078022159",
    description: "Core DBMS reference covering relational algebra, SQL, transactions, and indexing."
  }
};

const communityListings = [
  {
    title: "Clean Code",
    author: "Robert C. Martin",
    isbn: "9780132350884",
    category: "Programming",
    listingType: "Available",
    icon: "💻",
    tone: "green",
    description: "Practical handbook of agile software craftsmanship. Great for software engineering labs.",
    ownerKey: "aarav"
  },
  {
    title: "Operating System Concepts",
    author: "Abraham Silberschatz",
    isbn: "9781119800361",
    category: "Programming",
    listingType: "Exchange",
    icon: "💻",
    tone: "blue",
    description: "10th Edition dinosaur book. Looking to exchange for Computer Networks or Compiler Design.",
    ownerKey: "diya"
  },
  {
    title: "Digital Logic and Computer Design",
    author: "M. Morris Mano",
    isbn: "9789332542525",
    category: "Engineering",
    listingType: "Available",
    icon: "⚙️",
    tone: "peach",
    description: "Essential digital electronics & logic gates reference in neat condition.",
    ownerKey: "rohan"
  },
  {
    title: "Concepts of Physics",
    author: "H. C. Verma",
    isbn: "9788177091878",
    category: "Science",
    listingType: "Exchange",
    icon: "🔬",
    tone: "lilac",
    description: "Volume 1 & 2 notes bundle, clean spine and pages.",
    ownerKey: "aarav"
  },
  {
    title: "How to Win Friends and Influence People",
    author: "Dale Carnegie",
    isbn: "9780671027032",
    category: "Education",
    listingType: "Available",
    icon: "🎓",
    tone: "yellow",
    description: "Communication and soft-skills classic for placement preparation.",
    ownerKey: "diya"
  },
  {
    title: "Basic Electrical Engineering",
    author: "D. C. Kulshreshtha",
    isbn: "9789353167288",
    category: "Engineering",
    listingType: "Available",
    icon: "⚙️",
    tone: "pink",
    description: "First-year engineering textbook with circuit diagrams intact.",
    ownerKey: "rohan"
  }
];

async function run() {
  try {
    const aaravId = await ensureUser({
      name: "Aarav Sharma",
      email: "aarav@bookbridge.local",
      password: "StudentPass@2026"
    });
    const diyaId = await ensureUser({
      name: "Diya Nair",
      email: "diya@bookbridge.local",
      password: "StudentPass@2026"
    });
    const rohanId = await ensureUser({
      name: "Rohan Verma",
      email: "rohan@bookbridge.local",
      password: "StudentPass@2026"
    });
    await ensureUser({
      name: "BookBridge Admin",
      email: "admin@bookbridge.local",
      password: "AdminPass@2026",
      role: "admin"
    });

    const owners = { aarav: aaravId, diya: diyaId, rohan: rohanId };
    const ownerCycle = [aaravId, diyaId, rohanId];

    const unownedBooks = database.prepare("SELECT id, title, isbn, description FROM books WHERE owner_id IS NULL ORDER BY id").all();
    unownedBooks.forEach((book, index) => {
      const meta = sampleDescriptions[book.title] || {};
      database.prepare(`
        UPDATE books
        SET owner_id = ?,
          isbn = COALESCE(NULLIF(isbn, ''), ?),
          description = CASE WHEN description = '' THEN ? ELSE description END
        WHERE id = ?
      `).run(ownerCycle[index % ownerCycle.length], meta.isbn || null, meta.description || "Shared community copy.", book.id);
    });

    for (const item of communityListings) {
      const ownerId = owners[item.ownerKey];
      const exists = database.prepare("SELECT id FROM books WHERE lower(title) = lower(?) AND owner_id = ?").get(item.title, ownerId);
      if (!exists) {
        database.prepare(`
          INSERT INTO books (title, author, isbn, category, listing_type, icon, tone, owner_id, description, availability)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Available')
        `).run(item.title, item.author, item.isbn, item.category, item.listingType, item.icon, item.tone, ownerId, item.description);
      }
    }

    const findBook = title => database.prepare("SELECT id, title, owner_id AS ownerId FROM books WHERE lower(title) = lower(?) AND owner_id IS NOT NULL ORDER BY id LIMIT 1").get(title);

    const clrs = findBook("Introduction to Algorithms");
    const cleanCode = findBook("Clean Code");
    const hawking = findBook("A Brief History of Time");
    const wings = findBook("Wings of Fire");
    const mano = findBook("Digital Logic and Computer Design");

    const sampleReviews = [
      { book: clrs, userId: diyaId, rating: 5, content: "Clear explanations and essential for Data Structures & Algorithms exam prep." },
      { book: clrs, userId: rohanId, rating: 5, content: "Heavy book, great condition! Really helped me master dynamic programming." },
      { book: cleanCode, userId: rohanId, rating: 5, content: "Must-read for writing maintainable project code before internships." },
      { book: hawking, userId: aaravId, rating: 4, content: "Accessible introduction to black holes and relativity without heavy math." },
      { book: mano, userId: diyaId, rating: 5, content: "Best reference for Boolean algebra, K-maps, and sequential circuits." }
    ];
    for (const review of sampleReviews) {
      if (!review.book) continue;
      database.prepare(`
        INSERT OR IGNORE INTO reviews (book_id, user_id, rating, content)
        VALUES (?, ?, ?, ?)
      `).run(review.book.id, review.userId, review.rating, review.content);
    }

    if (cleanCode) database.prepare("INSERT OR IGNORE INTO wishlists (user_id, book_id) VALUES (?, ?)").run(diyaId, cleanCode.id);
    if (mano) database.prepare("INSERT OR IGNORE INTO wishlists (user_id, book_id) VALUES (?, ?)").run(aaravId, mano.id);

    const openWantedCount = database.prepare("SELECT COUNT(*) AS count FROM book_requests WHERE status = 'Open'").get().count;
    if (openWantedCount === 0) {
      database.prepare(`
        INSERT INTO book_requests (requester_id, title, author, category, notes, status)
        VALUES (?, ?, ?, ?, ?, 'Open')
      `).run(aaravId, "Computer Networking: A Top-Down Approach", "James F. Kurose", "Programming", "Looking for 7th or 8th edition for Semester 5.");
      database.prepare(`
        INSERT INTO book_requests (requester_id, title, author, category, notes, status)
        VALUES (?, ?, ?, ?, ?, 'Open')
      `).run(diyaId, "Design Patterns", "Erich Gamma", "Programming", "Any clean paperback copy is fine.");
    }

    const requestCount = database.prepare("SELECT COUNT(*) AS count FROM requests").get().count;
    if (requestCount === 0) {
      if (clrs && clrs.ownerId !== diyaId) {
        const ownerName = database.prepare("SELECT name FROM users WHERE id = ?").get(clrs.ownerId)?.name || "Aarav Sharma";
        const accepted = database.prepare(`
          INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
          VALUES (?, ?, 'Accepted', ?, ?, ?)
        `).run(clrs.id, diyaId, clrs.title, clrs.ownerId, ownerName);
        const acceptedId = Number(accepted.lastInsertRowid);
        database.prepare("UPDATE books SET availability = 'Unavailable' WHERE id = ?").run(clrs.id);
        const convo = database.prepare("INSERT INTO conversations (exchange_request_id) VALUES (?)").run(acceptedId);
        const conversationId = Number(convo.lastInsertRowid);
        database.prepare("INSERT INTO messages (conversation_id, sender_id, content) VALUES (?, ?, ?)")
          .run(conversationId, clrs.ownerId, "Hi Diya! I accepted your request for Introduction to Algorithms. Can we meet near the main library desk tomorrow at 1 PM?");
        database.prepare("INSERT INTO messages (conversation_id, sender_id, content) VALUES (?, ?, ?)")
          .run(conversationId, diyaId, "Yes, 1 PM at the main library desk works great. Thank you!");
        database.prepare(`
          INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id)
          VALUES (?, 'request_accepted', ?, ?, ?)
        `).run(diyaId, `Your request for "${clrs.title}" was accepted.`, clrs.id, acceptedId);
      }

      if (wings && wings.ownerId !== rohanId) {
        const ownerName = database.prepare("SELECT name FROM users WHERE id = ?").get(wings.ownerId)?.name || "Diya Nair";
        const completed = database.prepare(`
          INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
          VALUES (?, ?, 'Completed', ?, ?, ?)
        `).run(wings.id, rohanId, wings.title, wings.ownerId, ownerName);
        database.prepare("UPDATE books SET availability = 'Unavailable' WHERE id = ?").run(wings.id);
        database.prepare("INSERT OR IGNORE INTO conversations (exchange_request_id) VALUES (?)").run(Number(completed.lastInsertRowid));
      }
    }

    if (mano && mano.ownerId !== aaravId && database.prepare("SELECT COUNT(*) AS count FROM requests WHERE book_id = ?").get(mano.id).count === 0) {
      const ownerName = database.prepare("SELECT name FROM users WHERE id = ?").get(mano.ownerId)?.name || "Rohan Verma";
      const pending = database.prepare(`
        INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
        VALUES (?, ?, 'Pending', ?, ?, ?)
      `).run(mano.id, aaravId, mano.title, mano.ownerId, ownerName);
      database.prepare(`
        INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id)
        VALUES (?, 'exchange_request', ?, ?, ?)
      `).run(mano.ownerId, `Aarav Sharma requested "${mano.title}".`, mano.id, Number(pending.lastInsertRowid));
    }

    const stats = database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE status = 'active') AS users,
        (SELECT COUNT(*) FROM books WHERE owner_id IS NOT NULL) AS books,
        (SELECT COUNT(*) FROM requests) AS requests,
        (SELECT COUNT(*) FROM reviews) AS reviews
    `).get();
    console.log("BookBridge seed complete:", stats);
    console.log("Demo student accounts (password: StudentPass@2026):");
    console.log("  - aarav@bookbridge.local");
    console.log("  - diya@bookbridge.local");
    console.log("  - rohan@bookbridge.local");
    console.log("Demo admin account (/admin, password: AdminPass@2026):");
    console.log("  - admin@bookbridge.local");
  } finally {
    database.close();
  }
}

run().catch(error => {
  console.error("Failed to seed BookBridge database:", error);
  process.exitCode = 1;
});
