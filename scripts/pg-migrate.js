const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

async function run() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("Set DATABASE_URL to your external Postgres connection string (e.g. Neon or Supabase).");
    console.error("Note: Netlify Database (NETLIFY_DB_URL) applies netlify/database/migrations automatically on deploy.");
    process.exit(1);
  }
  const pool = new Pool({
    connectionString,
    ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? false : { rejectUnauthorized: false }
  });
  const migrationsDir = path.join(__dirname, "..", "netlify", "database", "migrations");
  const files = fs.readdirSync(migrationsDir).filter(name => name.endsWith(".sql")).sort();
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS _bookbridge_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM _bookbridge_migrations WHERE name = $1", [file]);
      if (applied.rowCount > 0) {
        console.log(`Skipping already applied migration: ${file}`);
        continue;
      }
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO _bookbridge_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`Applied migration: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(error => {
  console.error("Postgres migration failed:", error);
  process.exitCode = 1;
});
