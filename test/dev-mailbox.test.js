const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");

async function unusedPort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startServer(envOverrides) {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "bookbridge-mailbox-test-"));
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_PATH: path.join(tempDirectory, "bookbridge.sqlite"),
      SMTP_HOST: "",
      SMTP_PORT: "",
      SMTP_USER: "",
      SMTP_PASS: "",
      MAIL_FROM: "",
      TEST_EMAIL_CAPTURE_PATH: "",
      ...envOverrides
    },
    stdio: "ignore"
  });
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    if (server.exitCode !== null) throw new Error(`Server exited with ${server.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/me`);
      if (response.ok) {
        return {
          baseUrl,
          stop: async () => {
            if (server.exitCode === null) {
              server.kill();
              await once(server, "exit");
            }
            fs.rmSync(tempDirectory, { recursive: true, force: true });
          }
        };
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  server.kill();
  fs.rmSync(tempDirectory, { recursive: true, force: true });
  throw new Error("Server did not start in time.");
}

async function jsonApi(baseUrl, route, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, data };
}

test("local dev mailbox enables registration, verification, and password reset without SMTP", async () => {
  const instance = await startServer({ NODE_ENV: "development" });
  try {
    assert.equal((await jsonApi(instance.baseUrl, "/api/me")).data.devMode, true);
    const page = await jsonApi(instance.baseUrl, "/dev/mailbox");
    assert.equal(page.response.status, 200);
    assert.match(page.data, /Local Dev Mailbox/);

    const email = "student.demo@example.test";
    const password = "Local-demo-password-2026";
    const register = await jsonApi(instance.baseUrl, "/api/register", {
      method: "POST",
      body: { name: "Demo Student", email, password }
    });
    assert.equal(register.response.status, 202);
    assert.equal(register.data.verificationRequired, true);
    assert.equal(register.data.devMailboxUrl, "/dev/mailbox");
    assert.ok(register.data.devVerificationUrl);

    const mailbox = await jsonApi(instance.baseUrl, "/api/dev/mailbox");
    assert.equal(mailbox.response.status, 200);
    assert.equal(mailbox.data.emails.length, 1);
    assert.equal(mailbox.data.emails[0].recipient, email);

    const verifyToken = new URL(register.data.devVerificationUrl).searchParams.get("token");
    const verify = await jsonApi(instance.baseUrl, "/api/verify-email", {
      method: "POST",
      body: { token: verifyToken }
    });
    assert.equal(verify.response.status, 200);

    const login = await jsonApi(instance.baseUrl, "/api/login", {
      method: "POST",
      body: { email, password }
    });
    assert.equal(login.response.status, 200);
    assert.equal(login.data.user.email, email);

    const forgot = await jsonApi(instance.baseUrl, "/api/forgot-password", {
      method: "POST",
      body: { email }
    });
    assert.equal(forgot.response.status, 200);
    assert.equal(forgot.data.devMailboxUrl, "/dev/mailbox");

    const updatedMailbox = await jsonApi(instance.baseUrl, "/api/dev/mailbox");
    assert.equal(updatedMailbox.data.emails.length, 2);
    const resetLink = updatedMailbox.data.emails[0].body.match(/https?:\/\/\S+/)[0];
    const resetToken = new URL(resetLink).searchParams.get("token");
    const newPassword = "Updated-local-password-2026";
    const reset = await jsonApi(instance.baseUrl, "/api/reset-password", {
      method: "POST",
      body: { token: resetToken, password: newPassword }
    });
    assert.equal(reset.response.status, 200);

    const cleared = await jsonApi(instance.baseUrl, "/api/dev/mailbox", { method: "DELETE" });
    assert.equal(cleared.response.status, 200);
    assert.equal((await jsonApi(instance.baseUrl, "/api/dev/mailbox")).data.emails.length, 0);
  } finally {
    await instance.stop();
  }
});

test("dev mailbox is disabled and SMTP is required in production without mail config", async () => {
  const instance = await startServer({ NODE_ENV: "production" });
  try {
    assert.equal((await jsonApi(instance.baseUrl, "/api/me")).data.devMode, undefined);
    assert.equal((await jsonApi(instance.baseUrl, "/dev/mailbox")).response.status, 404);
    assert.equal((await jsonApi(instance.baseUrl, "/api/dev/mailbox")).response.status, 404);
    const register = await jsonApi(instance.baseUrl, "/api/register", {
      method: "POST",
      body: { name: "Prod User", email: "prod@example.test", password: "Strong-password-2026" }
    });
    assert.equal(register.response.status, 503);
  } finally {
    await instance.stop();
  }
});
