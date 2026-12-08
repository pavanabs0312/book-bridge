const fs = require("node:fs/promises");
const nodemailer = require("nodemailer");

let transport;
let localSink = null;

function trimmedEnv(name) {
  return (process.env[name] || "").trim();
}

function isConfigured() {
  if (process.env.NODE_ENV === "test" && process.env.TEST_EMAIL_CAPTURE_PATH) return true;
  return Boolean(
    trimmedEnv("SMTP_HOST") &&
    trimmedEnv("SMTP_PORT") &&
    trimmedEnv("SMTP_USER") &&
    process.env.SMTP_PASS &&
    trimmedEnv("MAIL_FROM") &&
    (trimmedEnv("APP_BASE_URL") || process.env.NODE_ENV !== "production")
  );
}

function isLocalMailboxEnabled() {
  return !isConfigured() && process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test";
}

function canDeliver() {
  return isConfigured() || isLocalMailboxEnabled();
}

function setLocalSink(handler) {
  localSink = typeof handler === "function" ? handler : null;
}

function appUrl(pathname, parameters = {}) {
  const configured = trimmedEnv("APP_BASE_URL") || `http://localhost:${process.env.PORT || 3000}`;
  let base;
  try {
    base = new URL(configured);
  } catch {
    throw new Error("APP_BASE_URL must be an absolute http or https URL.");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("APP_BASE_URL must be an absolute http or https URL without credentials.");
  }
  const url = new URL(pathname, base.origin);
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  return url.toString();
}

async function sendEmail({ to, subject, text }) {
  if (process.env.NODE_ENV === "test" && process.env.TEST_EMAIL_CAPTURE_PATH) {
    await fs.appendFile(process.env.TEST_EMAIL_CAPTURE_PATH, `${JSON.stringify({ to, subject, text })}\n`, "utf8");
    return { accepted: [to], messageId: "test-capture" };
  }
  if (isLocalMailboxEnabled()) {
    if (localSink) await localSink({ to, subject, text });
    console.info(`[Local Dev Mailbox] To: ${to} | Subject: ${subject}\n${text}\n`);
    return { accepted: [to], messageId: "local-dev-mailbox" };
  }
  if (!isConfigured()) {
    throw new Error("SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM, and APP_BASE_URL.");
  }
  if (!transport) {
    const port = Number(trimmedEnv("SMTP_PORT"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT must be a valid TCP port.");
    transport = nodemailer.createTransport({
      host: trimmedEnv("SMTP_HOST"),
      port,
      secure: port === 465,
      auth: { user: trimmedEnv("SMTP_USER"), pass: process.env.SMTP_PASS },
      tls: { minVersion: "TLSv1.2" }
    });
  }
  return transport.sendMail({
    from: trimmedEnv("MAIL_FROM"),
    to,
    subject,
    text
  });
}

module.exports = { appUrl, canDeliver, isConfigured, isLocalMailboxEnabled, sendEmail, setLocalSink };
