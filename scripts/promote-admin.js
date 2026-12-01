const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const email = (process.argv[2] || "").trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error("Usage: node scripts/promote-admin.js <registered-email>");
  process.exit(1);
}

const root = path.join(__dirname, "..");
const databasePath = process.env.DATABASE_PATH || path.join(root, "data", "bookbridge.sqlite");
if (!fs.existsSync(databasePath)) {
  console.error(`Database not found: ${databasePath}`);
  process.exit(1);
}

const database = new DatabaseSync(databasePath);
try {
  const account = database.prepare(`
    SELECT id, role, status, email_verified_at AS emailVerifiedAt FROM users WHERE lower(email) = ?
  `).get(email);
  if (!account) throw new Error("No registered account matches that email.");
  if (account.status !== "active") throw new Error("A suspended account cannot be promoted.");
  if (!account.emailVerifiedAt) throw new Error("Verify the account email before granting administrator access.");
  if (account.role === "admin") {
    console.log("The account already has administrator access.");
  } else {
    database.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(account.id);
    console.log("Administrator access granted to the existing account.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  database.close();
}
