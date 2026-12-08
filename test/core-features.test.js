const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createHash, randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const root = path.join(__dirname, "..");
let server;
let tempDirectory;
let emailCapturePath;
let baseUrl;
let legacyCookie;

async function unusedPort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function api(route, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, data };
}

async function register(name, requestedRole) {
  const email = `${name}-${randomUUID()}@example.test`.toLowerCase();
  const password = "A-strong-test-password-2026";
  const { response, data } = await api("/api/register", {
    method: "POST",
    body: { name, email, password: "A-strong-test-password-2026", ...(requestedRole ? { role: requestedRole } : {}) }
  });
  assert.equal(response.status, 202);
  assert.equal(data.verificationRequired, true);
  const capturedEmails = readCapturedEmails();
  const verificationEmail = capturedEmails.findLast(message =>
    message.to === email && message.subject.includes("Verify your BookBridge email"));
  assert.ok(verificationEmail, "registration should send an email verification link");
  const verificationUrl = new URL(verificationEmail.text.match(/https?:\/\/\S+/)[0]);
  const verified = await api("/api/verify-email", {
    method: "POST",
    body: { token: verificationUrl.searchParams.get("token") }
  });
  assert.equal(verified.response.status, 200);
  const login = await api("/api/login", { method: "POST", body: { email, password } });
  assert.equal(login.response.status, 200);
  return { user: login.data.user, cookie: login.response.headers.get("set-cookie").split(";")[0], email, password };
}

function readCapturedEmails() {
  if (!fs.existsSync(emailCapturePath)) return [];
  return fs.readFileSync(emailCapturePath, "utf8").trim().split(/\r?\n/)
    .filter(Boolean).map(line => JSON.parse(line));
}

async function createBook(owner, title, availability = "Available", category = "Programming") {
  const { response, data } = await api("/api/books", {
    method: "POST",
    cookie: owner.cookie,
    body: {
      title,
      author: "BookBridge Test Author",
      isbn: "9780132350884",
      category,
      status: "Available",
      availability,
      description: "An integration-test listing."
    }
  });
  assert.equal(response.status, 200);
  const book = data.find(item => item.title === title);
  if (availability !== "Available") {
    const updated = await api(`/api/books/${book.id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { availability }
    });
    assert.equal(updated.response.status, 200);
  }
  return book;
}

before(async () => {
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "bookbridge-core-test-"));
  const port = await unusedPort();
  baseUrl = `http://127.0.0.1:${port}`;
  emailCapturePath = path.join(tempDirectory, "test-emails.jsonl");
  const legacyToken = `legacy-${randomUUID()}`;
  legacyCookie = `bb_session=${legacyToken}`;
  const legacyDatabase = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  legacyDatabase.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
  `);
  const legacyUser = legacyDatabase.prepare(`
    INSERT INTO users (name, email, password_salt, password_hash) VALUES (?, ?, ?, ?)
  `).run("Legacy Member", "legacy-member@example.test", "old-salt", "00");
  legacyDatabase.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)
  `).run(createHash("sha256").update(legacyToken).digest("hex"), Number(legacyUser.lastInsertRowid), Date.now() + 60_000);
  legacyDatabase.close();
  server = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_PATH: path.join(tempDirectory, "bookbridge.sqlite"),
      NODE_ENV: "test",
      TEST_EMAIL_CAPTURE_PATH: emailCapturePath,
      EMAIL_WANTED_MATCHES: "true"
    },
    stdio: "ignore"
  });
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    if (server.exitCode !== null) throw new Error(`Test server exited with ${server.exitCode}.`);
    try {
      const response = await fetch(`${baseUrl}/api/me`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Test server did not start in time.");
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill();
    await once(server, "exit");
  }
  if (tempDirectory) fs.rmSync(tempDirectory, { recursive: true, force: true });
});

test("wishlist, reviews, recommendations and search-related book data are owner-safe", async () => {
  const existingSession = await api("/api/me", { cookie: legacyCookie });
  assert.equal(existingSession.data.user.name, "Legacy Member");
  const student = await register("Student");
  const owner = await register("Owner");
  const otherOwner = await register("OtherOwner");
  const savedBook = await createBook(owner, "Deep Work");
  const viewedBook = await createBook(owner, "The Pragmatic Programmer");
  const availableBook = await createBook(otherOwner, "Clean Code");
  const unavailableBook = await createBook(otherOwner, "Unavailable Copy", "Unavailable");
  await createBook(otherOwner, "Quiet Science", "Available", "Science");

  assert.equal((await api("/api/wishlist")).response.status, 401);
  assert.equal((await api("/api/wishlist", {
    method: "POST",
    body: { bookId: savedBook.id }
  })).response.status, 401);

  const saved = await api("/api/wishlist", {
    method: "POST",
    cookie: student.cookie,
    body: { bookId: savedBook.id }
  });
  assert.equal(saved.response.status, 201);
  assert.equal((await api("/api/wishlist", {
    method: "POST",
    cookie: student.cookie,
    body: { bookId: savedBook.id }
  })).response.status, 409);

  const wishlist = await api("/api/wishlist", { cookie: student.cookie });
  assert.equal(wishlist.response.status, 200);
  assert.equal(wishlist.data.length, 1);
  assert.equal(wishlist.data[0].communityAvailable, true);
  assert.equal((await api(`/api/wishlist/${savedBook.id}`, {
    method: "DELETE",
    cookie: owner.cookie
  })).response.status, 404);

  assert.equal((await api(`/api/books/${savedBook.id}/reviews`, {
    method: "POST",
    body: { rating: 5, content: "A thoughtful test review." }
  })).response.status, 401);
  assert.equal((await api(`/api/books/${savedBook.id}/reviews`, {
    method: "POST",
    cookie: student.cookie,
    body: { rating: 6, content: "A thoughtful test review." }
  })).response.status, 400);
  assert.equal((await api(`/api/books/${savedBook.id}/reviews`, {
    method: "POST",
    cookie: student.cookie,
    body: { rating: 5, content: "Short" }
  })).response.status, 400);

  const postedReview = await api(`/api/books/${savedBook.id}/reviews`, {
    method: "POST",
    cookie: student.cookie,
    body: { rating: 5, content: "A thoughtful test review." }
  });
  assert.equal(postedReview.response.status, 200);
  assert.equal(postedReview.data.total, 1);
  assert.equal(postedReview.data.averageRating, 5);
  assert.equal(postedReview.data.reviews[0].reviewerName, "Student");
  assert.equal(postedReview.data.reviews[0].mine, true);
  assert.equal((await api(`/api/books/${savedBook.id}/reviews`, {
    method: "POST",
    cookie: student.cookie,
    body: { rating: 4, content: "Another thoughtful review." }
  })).response.status, 409);

  const reviewId = postedReview.data.mine.id;
  assert.equal((await api(`/api/reviews/${reviewId}`, {
    method: "PATCH",
    cookie: owner.cookie,
    body: { rating: 4, content: "An unauthorized edit attempt." }
  })).response.status, 404);
  const editedReview = await api(`/api/reviews/${reviewId}`, {
    method: "PATCH",
    cookie: student.cookie,
    body: { rating: 4, content: "Updated review with valid length." }
  });
  assert.equal(editedReview.response.status, 200);
  assert.equal(editedReview.data.averageRating, 4);
  assert.equal((await api(`/api/reviews/${reviewId}`, {
    method: "DELETE",
    cookie: student.cookie
  })).response.status, 200);
  assert.equal((await api(`/api/books/${savedBook.id}/reviews?page=1&limit=1`)).data.total, 0);

  assert.equal((await api(`/api/books/${viewedBook.id}/view`, {
    method: "POST",
    cookie: student.cookie
  })).response.status, 200);
  const recommendations = await api("/api/recommendations", { cookie: student.cookie });
  assert.equal(recommendations.response.status, 200);
  assert.ok(recommendations.data.recommendations.some(book => book.id === availableBook.id));
  assert.ok(recommendations.data.recommendations.every(book => book.availability === "Available" && book.ownerId !== null));
  assert.ok(recommendations.data.recommendations.every(book => book.id !== savedBook.id));
  assert.ok(recommendations.data.recommendations.every(book => book.id !== viewedBook.id));
  assert.ok(!recommendations.data.recommendations.some(book => book.id === unavailableBook.id));

  const listedBooks = await api("/api/books");
  const withIsbn = listedBooks.data.find(book => book.id === savedBook.id);
  assert.equal(withIsbn.isbn, "9780132350884");
  const isbnSearch = await api("/api/books/search?q=9780132350884&availability=Available&sort=relevance&page=1&limit=2");
  assert.equal(isbnSearch.response.status, 200);
  assert.equal(isbnSearch.data.total, 4);
  assert.equal(isbnSearch.data.results.length, 2);
  const isbnSearchPageTwo = await api("/api/books/search?q=9780132350884&availability=Available&sort=relevance&page=2&limit=2");
  assert.equal(isbnSearchPageTwo.data.results.length, 2);
  assert.ok(isbnSearch.data.results.every(book => book.availability === "Available"));
  const categorySearch = await api("/api/books/search?category=Science");
  assert.equal(categorySearch.data.total, 2);
  const unavailableSearch = await api("/api/books/search?availability=Unavailable");
  assert.equal(unavailableSearch.data.total, 1);

  const removableBook = await createBook(owner, "Owner Deletion Test");
  assert.equal((await api(`/api/books/${removableBook.id}`, {
    method: "DELETE",
    cookie: otherOwner.cookie
  })).response.status, 404);
  assert.equal((await api(`/api/books/${removableBook.id}`, {
    method: "DELETE",
    cookie: owner.cookie
  })).response.status, 200);
  assert.equal((await api("/api/logout", { method: "POST", cookie: student.cookie })).response.status, 200);
  assert.equal((await api("/api/me", { cookie: student.cookie })).data.user, null);
  assert.equal((await api("/api/requests")).response.status, 401);
});

test("wanted-book requests validate ownership and notify requesters when a copy is listed", async () => {
  const requester = await register("WantedRequester");
  const viewer = await register("WantedViewer");
  const owner = await register("WantedOwner");
  assert.equal((await api("/api/book-requests")).response.status, 200);
  assert.equal((await api("/api/book-requests", {
    method: "POST",
    body: { title: "Hidden Library", category: "Literature" }
  })).response.status, 401);
  assert.equal((await api("/api/book-requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { title: "X", category: "Literature" }
  })).response.status, 400);

  const created = await api("/api/book-requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { title: "The Hidden Library", author: "Test Author", category: "Literature", notes: "Any edition." }
  });
  assert.equal(created.response.status, 201);
  assert.equal((await api("/api/book-requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { title: " the hidden library ", category: "Literature" }
  })).response.status, 409);

  const visibleRequests = await api("/api/book-requests", { cookie: viewer.cookie });
  assert.ok(visibleRequests.data.some(item => item.id === created.data.id && item.mine === false));
  assert.equal((await api(`/api/book-requests/${created.data.id}`, {
    method: "DELETE",
    cookie: owner.cookie
  })).response.status, 404);
  const cancelled = await api("/api/book-requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { title: "A request to cancel", category: "Science" }
  });
  assert.equal(cancelled.response.status, 201);
  assert.equal((await api(`/api/book-requests/${cancelled.data.id}`, {
    method: "DELETE",
    cookie: requester.cookie
  })).response.status, 200);
  assert.equal((await api(`/api/book-requests/${cancelled.data.id}`, {
    method: "DELETE",
    cookie: requester.cookie
  })).response.status, 404);

  const listed = await createBook(owner, "the hidden library");
  const requesterItems = await api("/api/book-requests", { cookie: requester.cookie });
  assert.equal(requesterItems.data.find(item => item.id === created.data.id).status, "Fulfilled");
  const notifications = await api("/api/notifications", { cookie: requester.cookie });
  assert.equal(notifications.data[0].type, "book_available");
  assert.equal(notifications.data[0].bookId, listed.id);
  assert.equal(notifications.data[0].bookRequestId, created.data.id);
  const database = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  assert.equal(database.prepare(`
    SELECT COUNT(*) AS count FROM email_outbox
    WHERE user_id = ? AND type = 'book_available'
  `).get(requester.user.id).count, 1);
  database.close();
});

test("admin role protects dashboard APIs and supports analytics and moderation", async () => {
  const adminPage = await api("/admin");
  assert.equal(adminPage.response.status, 200);
  assert.match(adminPage.data, /Administrator sign in/);
  assert.equal((await api("/admin.js")).response.status, 200);
  assert.equal((await api("/about")).response.status, 200);
  assert.equal((await api("/about.js")).response.status, 200);
  assert.equal((await api("/api/partnerships", {
    method: "POST",
    body: { institutionName: "A", contactName: "B", email: "bad", institutionType: "School", message: "short" }
  })).response.status, 400);
  const partnerSubmit = await api("/api/partnerships", {
    method: "POST",
    body: {
      institutionName: "NCET Department Library",
      contactName: "Library Coordinator",
      email: "library@ncet.example",
      institutionType: "College / University",
      message: "Interested in setting up a semester textbook sharing hub."
    }
  });
  assert.equal(partnerSubmit.response.status, 201);
  assert.equal(partnerSubmit.data.submitted, true);
  assert.equal((await api("/account-recovery")).response.status, 200);
  assert.equal((await api("/verify-email")).response.status, 200);
  const adminAccount = await register("Admin", "admin");
  const roleDb = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  assert.equal(roleDb.prepare("SELECT role FROM users WHERE id = ?").get(adminAccount.user.id).role, "student",
    "a registration payload must not grant an administrator role");
  roleDb.close();
  const student = await register("Reporter");
  const owner = await register("ListingOwner");
  const flaggedBook = await createBook(owner, "Flagged Community Listing");
  const promotion = spawnSync(process.execPath, [
    path.join(root, "scripts", "promote-admin.js"),
    adminAccount.user.email
  ], {
    cwd: root,
    env: { ...process.env, DATABASE_PATH: path.join(tempDirectory, "bookbridge.sqlite") },
    encoding: "utf8"
  });
  assert.equal(promotion.status, 0, promotion.stderr);
  assert.match(promotion.stdout, /Administrator access granted/);

  assert.equal((await api("/api/admin/analytics")).response.status, 401);
  assert.equal((await api("/api/admin/analytics", { cookie: student.cookie })).response.status, 403);
  assert.equal((await api("/api/admin/login", {
    method: "POST",
    body: { email: student.user.email, password: "A-strong-test-password-2026" }
  })).response.status, 401);
  const adminLogin = await api("/api/admin/login", {
    method: "POST",
    body: { email: adminAccount.user.email, password: "A-strong-test-password-2026" }
  });

  assert.equal(adminLogin.response.status, 200);
  const adminCookie = adminLogin.response.headers.get("set-cookie").split(";")[0];
  assert.equal((await api("/api/admin/me", { cookie: adminCookie })).data.user.role, "admin");

  const analytics = await api("/api/admin/analytics?from=2000-01-01&to=2999-12-31", { cookie: adminCookie });
  assert.equal(analytics.response.status, 200);
  assert.ok(analytics.data.summary.registeredUsers >= 3);
  const registeredUsersBeforeNewAccount = analytics.data.summary.registeredUsers;
  assert.ok(Array.isArray(analytics.data.monthly.registrations));
  assert.equal((await api("/api/admin/analytics?from=2025-02-31&to=2025-03-01", { cookie: adminCookie })).response.status, 400);
  const csv = await api("/api/admin/analytics.csv?from=2000-01-01&to=2999-12-31", { cookie: adminCookie });
  assert.equal(csv.response.status, 200);
  assert.match(csv.response.headers.get("content-type"), /text\/csv/);
  assert.match(csv.data, /BookBridge analytics/);

  const users = await api("/api/admin/users?q=Reporter", { cookie: adminCookie });
  assert.equal(users.response.status, 200);
  assert.equal(users.data.users[0].email, student.user.email);
  assert.equal((await api(`/api/admin/users/${student.user.id}`, { cookie: adminCookie })).response.status, 200);

  const report = await api(`/api/books/${flaggedBook.id}/report`, {
    method: "POST",
    cookie: student.cookie,
    body: { reason: "Misleading", details: "The listing information needs a review." }
  });
  assert.equal(report.response.status, 201);
  assert.equal((await api(`/api/books/${flaggedBook.id}/report`, {
    method: "POST",
    cookie: student.cookie,
    body: { reason: "Other", details: "" }
  })).response.status, 409);
  assert.equal((await api("/api/admin/reports", { cookie: student.cookie })).response.status, 403);

  const reports = await api("/api/admin/reports?status=Open", { cookie: adminCookie });
  assert.equal(reports.data.total, 1);
  assert.equal(reports.data.reports[0].reporterName, "Reporter");
  assert.equal((await api(`/api/admin/reports/${report.data.id}`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { status: "Reviewed" }
  })).response.status, 200);

  assert.equal((await api(`/api/admin/users/${student.user.id}`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { status: "suspended" }
  })).response.status, 200);
  assert.equal((await api("/api/me", { cookie: student.cookie })).data.user, null);
  const requester = await register("ActiveRequester");
  const refreshedAnalytics = await api("/api/admin/analytics?from=2000-01-01&to=2999-12-31", { cookie: adminCookie });
  assert.equal(refreshedAnalytics.data.summary.registeredUsers, registeredUsersBeforeNewAccount + 1);
  assert.equal((await api(`/api/admin/users/${owner.user.id}`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { status: "suspended" }
  })).response.status, 200);
  const hiddenListing = await api(`/api/books/search?q=${encodeURIComponent("Flagged Community Listing")}`);
  assert.equal(hiddenListing.data.total, 0);
  assert.equal((await api("/api/requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { bookId: flaggedBook.id }
  })).response.status, 409);
  assert.equal((await api(`/api/admin/books/${flaggedBook.id}`, {
    method: "DELETE",
    cookie: adminCookie
  })).response.status, 200);
  assert.equal((await api("/api/admin/books?q=Flagged%20Community", { cookie: adminCookie })).data.total, 0);
});

test("email verification, password reset, rate limits and exchange email jobs work safely", async () => {
  const email = `Recovery-${randomUUID()}@example.test`.toLowerCase();
  const originalPassword = "A-strong-test-password-2026";
  const registered = await api("/api/register", {
    method: "POST",
    body: { name: "Recovery Student", email, password: originalPassword }
  });
  assert.equal(registered.response.status, 202);
  assert.equal(registered.data.verificationRequired, true);
  assert.equal(registered.response.headers.get("set-cookie"), null);
  const verificationEmail = readCapturedEmails().findLast(message => message.to === email);
  const verificationToken = new URL(verificationEmail.text.match(/https?:\/\/\S+/)[0]).searchParams.get("token");
  const verificationDb = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  const storedVerificationHash = verificationDb.prepare("SELECT token_hash FROM email_verification_tokens").get().token_hash;
  assert.equal(storedVerificationHash, createHash("sha256").update(verificationToken).digest("hex"));
  assert.notEqual(storedVerificationHash, verificationToken);
  verificationDb.close();
  const unverifiedLogin = await api("/api/login", {
    method: "POST",
    body: { email, password: originalPassword }
  });
  assert.equal(unverifiedLogin.response.status, 401);
  assert.equal(unverifiedLogin.data.needsVerification, true);

  assert.equal((await api("/api/verify-email", { method: "POST", body: { token: verificationToken } })).response.status, 200);
  assert.equal((await api("/api/verify-email", { method: "POST", body: { token: verificationToken } })).response.status, 400);

  const login = await api("/api/login", { method: "POST", body: { email, password: originalPassword } });
  assert.equal(login.response.status, 200);
  const oldCookie = login.response.headers.get("set-cookie").split(";")[0];
  const forgotten = await api("/api/forgot-password", { method: "POST", body: { email } });
  assert.equal(forgotten.response.status, 200);
  const resetEmail = readCapturedEmails().findLast(message =>
    message.to === email && message.subject.includes("Reset your BookBridge password"));
  assert.ok(resetEmail);
  const resetToken = new URL(resetEmail.text.match(/https?:\/\/\S+/)[0]).searchParams.get("token");
  const database = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  const storedHash = database.prepare("SELECT token_hash FROM password_reset_tokens").get().token_hash;
  assert.equal(storedHash, createHash("sha256").update(resetToken).digest("hex"));
  assert.notEqual(storedHash, resetToken);
  database.close();

  const newPassword = "Another-strong-password-2026";
  assert.equal((await api("/api/reset-password", {
    method: "POST",
    body: { token: resetToken, password: newPassword }
  })).response.status, 200);
  assert.equal((await api("/api/reset-password", {
    method: "POST",
    body: { token: resetToken, password: newPassword }
  })).response.status, 400);
  const secondResetRequest = await api("/api/forgot-password", { method: "POST", body: { email } });
  assert.equal(secondResetRequest.response.status, 200);
  const secondResetEmail = readCapturedEmails().findLast(message =>
    message.to === email && message.subject.includes("Reset your BookBridge password"));
  const expiredToken = new URL(secondResetEmail.text.match(/https?:\/\/\S+/)[0]).searchParams.get("token");
  const expiryDb = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  expiryDb.prepare("UPDATE password_reset_tokens SET expires_at = ? WHERE token_hash = ?")
    .run(Date.now() - 1, createHash("sha256").update(expiredToken).digest("hex"));
  expiryDb.close();
  assert.equal((await api("/api/reset-password", {
    method: "POST",
    body: { token: expiredToken, password: newPassword }
  })).response.status, 400);
  assert.equal((await api("/api/me", { cookie: oldCookie })).data.user, null);
  assert.equal((await api("/api/login", {
    method: "POST",
    body: { email, password: originalPassword }
  })).response.status, 401);
  assert.equal((await api("/api/login", {
    method: "POST",
    body: { email, password: newPassword }
  })).response.status, 200);

  const unknownEmail = `missing-${randomUUID()}@example.test`;
  const missingAccountResponse = await api("/api/forgot-password", { method: "POST", body: { email: unknownEmail } });
  assert.equal(missingAccountResponse.response.status, 200);
  assert.equal(missingAccountResponse.data.message, forgotten.data.message);

  const requester = await register("EmailRequester");
  const owner = await register("EmailOwner");
  const book = await createBook(owner, "SMTP Notification Test");
  const request = await api("/api/requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { bookId: book.id }
  });
  assert.equal(request.response.status, 200);
  const outboxDb = new DatabaseSync(path.join(tempDirectory, "bookbridge.sqlite"));
  assert.equal(outboxDb.prepare(`
    SELECT COUNT(*) AS count FROM email_outbox
    WHERE user_id = ? AND type = 'exchange_request'
  `).get(owner.user.id).count, 1);
  const requests = await api("/api/requests", { cookie: requester.cookie });
  const requestId = requests.data.find(item => item.title === book.title).id;
  assert.equal((await api(`/api/requests/${requestId}`, {
    method: "PATCH",
    cookie: owner.cookie,
    body: { status: "Accepted" }
  })).response.status, 200);
  assert.equal(outboxDb.prepare(`
    SELECT COUNT(*) AS count FROM email_outbox
    WHERE user_id = ? AND type = 'request_accepted'
  `).get(requester.user.id).count, 1);
  assert.equal((await api(`/api/requests/${requestId}`, {
    method: "PATCH",
    cookie: requester.cookie,
    body: { status: "Completed" }
  })).response.status, 200);
  assert.equal(outboxDb.prepare(`
    SELECT COUNT(*) AS count FROM email_outbox
    WHERE user_id = ? AND type = 'exchange_completed'
  `).get(owner.user.id).count, 1);

  const declinedBook = await createBook(owner, "Declined Request Notification");
  const declinedRequest = await api("/api/requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { bookId: declinedBook.id }
  });
  const declinedRequestId = declinedRequest.data.find(item => item.title === declinedBook.title).id;
  assert.equal((await api(`/api/requests/${declinedRequestId}`, {
    method: "PATCH",
    cookie: owner.cookie,
    body: { status: "Declined" }
  })).response.status, 200);
  assert.equal(outboxDb.prepare(`
    SELECT COUNT(*) AS count FROM email_outbox
    WHERE user_id = ? AND type = 'request_declined'
  `).get(requester.user.id).count, 1);
  outboxDb.close();

  const limitedEmail = `limit-${randomUUID()}@example.test`;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const invalid = await api("/api/login", {
      method: "POST",
      body: { email: limitedEmail, password: "not-the-right-password" }
    });
    assert.equal(invalid.response.status, 401);
  }
  assert.equal((await api("/api/login", {
    method: "POST",
    body: { email: limitedEmail, password: "not-the-right-password" }
  })).response.status, 429);
});

test("accepted exchanges create participant-only conversations with unread message tracking", async () => {
  const owner = await register("ChatOwner");
  const requester = await register("ChatRequester");
  const outsider = await register("ChatOutsider");
  const book = await createBook(owner, "Conversation Test Book");
  assert.equal((await api("/api/conversations")).response.status, 401);

  const pending = await api("/api/requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { bookId: book.id }
  });
  const exchangeRequest = pending.data.find(item => item.title === book.title);
  assert.ok(exchangeRequest);
  assert.equal(exchangeRequest.conversationId, null);
  assert.equal((await api("/api/conversations", { cookie: requester.cookie })).data.length, 0);

  const accepted = await api(`/api/requests/${exchangeRequest.id}`, {
    method: "PATCH",
    cookie: owner.cookie,
    body: { status: "Accepted" }
  });
  assert.equal(accepted.response.status, 200);
  const ownerConversations = await api("/api/conversations", { cookie: owner.cookie });
  const requesterConversations = await api("/api/conversations", { cookie: requester.cookie });
  assert.equal(ownerConversations.data.length, 1);
  assert.equal(requesterConversations.data.length, 1);
  const conversationId = ownerConversations.data[0].id;
  assert.equal(ownerConversations.data[0].peerName, "ChatRequester");
  assert.equal(requesterConversations.data[0].peerName, "ChatOwner");
  assert.equal((await api(`/api/conversations/${conversationId}/messages`, {
    cookie: outsider.cookie
  })).response.status, 404);
  assert.equal((await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie: outsider.cookie,
    body: { content: "Unauthorized message attempt" }
  })).response.status, 404);

  assert.equal((await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie: owner.cookie,
    body: { content: "Hello, let us coordinate the exchange." }
  })).response.status, 201);
  const messageHistory = await api(`/api/conversations/${conversationId}/messages`, { cookie: requester.cookie });
  assert.equal(messageHistory.response.status, 200);
  assert.equal(messageHistory.data.messages.length, 1);
  assert.equal(messageHistory.data.messages[0].senderName, "ChatOwner");
  assert.equal(messageHistory.data.messages[0].mine, false);
  assert.equal(messageHistory.data.messages[0].email, undefined);
  assert.equal((await api("/api/conversations", { cookie: requester.cookie })).data[0].unreadCount, 1);
  assert.equal((await api(`/api/conversations/${conversationId}/read`, {
    method: "PATCH",
    cookie: outsider.cookie
  })).response.status, 404);
  assert.equal((await api(`/api/conversations/${conversationId}/read`, {
    method: "PATCH",
    cookie: requester.cookie
  })).data.updated, 1);
  assert.equal((await api("/api/conversations", { cookie: requester.cookie })).data[0].unreadCount, 0);
  assert.equal((await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie: owner.cookie,
    body: { content: "   " }
  })).response.status, 400);

  const cancellableBook = await createBook(owner, "Cancellable Exchange Request");
  const cancellable = await api("/api/requests", {
    method: "POST",
    cookie: requester.cookie,
    body: { bookId: cancellableBook.id }
  });
  const cancellableId = cancellable.data.find(item => item.title === cancellableBook.title).id;
  assert.equal((await api(`/api/requests/${cancellableId}`, {
    method: "DELETE",
    cookie: outsider.cookie
  })).response.status, 404);
  assert.equal((await api(`/api/requests/${cancellableId}`, {
    method: "DELETE",
    cookie: requester.cookie
  })).response.status, 200);
});
