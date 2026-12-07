const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");

test("netlify functions export valid routes and handle edge cases cleanly", async () => {
  const apiMod = await import("../netlify/functions/api.mts");
  const uploadsMod = await import("../netlify/functions/uploads.mts");

  assert.equal(apiMod.config.path, "/api/*");
  assert.equal(uploadsMod.config.path, "/uploads/:key");
  assert.deepEqual(uploadsMod.config.method, ["GET", "HEAD"]);

  // Cross-origin POST should be blocked with 403
  const csrfRes = await apiMod.default(
    new Request("https://bookbrbidge.netlify.app/api/login", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        host: "bookbrbidge.netlify.app",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ email: "a@b.com", password: "password1234" })
    }),
    { ip: "127.0.0.1", waitUntil() {} }
  );
  assert.equal(csrfRes.status, 403);

  // Without NETLIFY_DB_URL or DATABASE_URL, DB-backed route returns clean 503 JSON
  const prevNetlifyDb = process.env.NETLIFY_DB_URL;
  const prevDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.NETLIFY_DB_URL;
  delete process.env.DATABASE_URL;
  try {
    const dbMissing = await apiMod.default(
      new Request("https://bookbrbidge.netlify.app/api/stats"),
      { ip: "127.0.0.1", waitUntil() {} }
    );
    assert.equal(dbMissing.status, 503);
    const body = await dbMissing.json();
    assert.match(body.error, /Database is not configured/);
  } finally {
    if (prevNetlifyDb !== undefined) process.env.NETLIFY_DB_URL = prevNetlifyDb;
    if (prevDatabaseUrl !== undefined) process.env.DATABASE_URL = prevDatabaseUrl;
  }

  // Invalid upload key returns 404 and unsupported method returns 405
  const badKey = await uploadsMod.default(
    new Request("https://bookbrbidge.netlify.app/uploads/not-a-uuid.txt"),
    { params: { key: "not-a-uuid.txt" } }
  );
  assert.equal(badKey.status, 404);

  const badMethod = await uploadsMod.default(
    new Request("https://bookbrbidge.netlify.app/uploads/00000000-0000-0000-0000-000000000000.png", { method: "POST" }),
    { params: { key: "00000000-0000-0000-0000-000000000000.png" } }
  );
  assert.equal(badMethod.status, 405);
});

test("netlify publish directory and migrations exist cleanly", () => {
  for (const file of ["index.html", "app.js", "about.html", "about.js", "admin.html", "admin.js", "account-recovery.html", "verify-email.html"]) {
    assert.ok(fs.existsSync(path.join(root, "public", file)), `public/${file} should exist`);
  }
  assert.ok(fs.existsSync(path.join(root, "netlify.toml")));
  const migrations = fs.readdirSync(path.join(root, "netlify", "database", "migrations")).filter(f => f.endsWith(".sql"));
  assert.ok(migrations.length >= 3);
});
