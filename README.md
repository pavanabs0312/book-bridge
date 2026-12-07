# BookBridge — Digital Public Library and Book Exchange

BookBridge lets members search a large public book catalog, list copies they can share, post requests for missing titles, and manage exchanges.

## Run locally

1. Install Node.js 24.18.0 or later.
2. Install dependencies if needed (`npm install`) and copy `.env.example` to `.env` for local configuration.
3. Optional (recommended for a fresh demo): populate sample community books, reviews, exchanges, and demo accounts:

```powershell
npm run seed
```

4. In this folder, run `npm start`.
5. Open `http://localhost:3000`.

The app creates its SQLite database at `data/bookbridge.sqlite`. Set `DATABASE_PATH` to move it. Keep the server running while using the site; opening `index.html` directly or serving it with a static-only preview will not run the API.

## Demo accounts (after `npm run seed`)

- **Students** (password: `StudentPass@2026`):
  - `aarav@bookbridge.local`
  - `diya@bookbridge.local`
  - `rohan@bookbridge.local`
- **Administrator** (`/admin`, password: `AdminPass@2026`):
  - `admin@bookbridge.local`

## Features

- Search Open Library metadata and filter community copies by title, author, ISBN, category, availability, relevance, popularity, or recency. Community results are paginated and catalog responses are cached briefly.
- View recently listed books, most requested listings, and live community totals.
- Register with email verification, sign in, create and edit personal book listings, upload cover images, change availability, and delete listings.
- Request a listed copy, accept or reject requests, cancel pending requests, and mark accepted exchanges complete.
- Coordinate accepted exchanges through participant-only conversations with polling, message history, and unread counts.
- Save books to a personal wishlist, rate and review books, and see rule-based recommendations with availability explanations.
- Post a wanted-book request and receive in-app notifications when matching titles are listed.
- Review exchange, message, and availability notifications from the notification menu.
- Use the separate `/admin` sign-in for student/listing moderation, reported listings, platform analytics, date filters, and CSV export.
- Reset passwords using hashed, single-use, time-limited tokens.

## Catalog and community listings

Catalog search is paginated in groups of 24 and uses book metadata from the Open Library Search API. It does not download or host full book texts. A catalog record only becomes requestable after a member lists an available copy. Catalog searches require an internet connection and may be temporarily unavailable if the upstream service is down or rate-limited.

Accounts use scrypt password hashes, HTTP-only session cookies, email verification, and authentication rate limits. Password reset and email verification tokens are stored only as SHA-256 hashes. Existing accounts are marked verified during the one-time migration so existing sessions and records continue to work. Listings, accounts, exchanges, reports, conversations, messages, wishlists, reviews, and notifications are stored in SQLite. Members can edit or delete only their own listings; accepted exchanges must be completed before deletion. Suspending a student revokes their sessions and hides their community listings.

Cover images are validated PNG, JPEG, or WebP files up to 1 MB. They are stored under `data/uploads` next to the SQLite database. Set `DATABASE_PATH` to move the database and image directory together; on Render, keep both on the configured persistent disk. In-app notifications refresh automatically while the page is open.

## Configure email

In local development (`NODE_ENV` not set to `production`), if no SMTP credentials are set in `.env`, BookBridge automatically enables the **Local Dev Mailbox** at `http://localhost:3000/dev/mailbox`. Verification links, password resets, and exchange notifications are captured there and logged to the server console so account registration and recovery work out of the box.

For real email delivery (required in production), set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, and `APP_BASE_URL` in `.env` (or in your Render service environment settings). Do not commit `.env` or put credentials in frontend files. `APP_BASE_URL` must be the public HTTPS service URL in production. SMTP is delivered by Nodemailer using TLS; no email provider credentials are included in this repository.

Wanted-book match emails are optional and disabled by default; set `EMAIL_WANTED_MATCHES=true` to enable them. Exchange email notifications use a SQLite outbox with retry/backoff. If SMTP is unavailable, in-app notifications continue and delivery failures are logged.

## Administrator access

Register and verify the account that should administer the site, then promote that existing account through the private command:

```powershell
npm run promote-admin -- student@example.com
```

The command uses `DATABASE_PATH` from the process environment or `.env`; on the hosted service, run it in a service shell against the persistent database. There is no public admin registration endpoint or default admin password. Open `/admin` to sign in. The dashboard API checks the stored role on every request.

## Deploy publicly

### Option 1: Netlify + Postgres (configured in `netlify.toml`)

1. Ensure your Netlify site builds from this GitHub repository (`public/` publish directory, `netlify/functions/` serverless API, and `@netlify/blobs` for cover uploads).
2. Connect PostgreSQL:
   - **Netlify Database (Credit-based plans)**: `@netlify/database` is installed and `netlify/database/migrations/` contains the schema and demo seed SQL migrations, which Netlify applies automatically on deploy (`NETLIFY_DB_URL`).
   - **External Postgres (Free plans, e.g. Neon or Supabase)**: Set `DATABASE_URL` in Netlify Environment Variables (scoped to Functions), and run `npm run pg:migrate` once with `DATABASE_URL` set in your local `.env` to create tables and seed demo accounts.
3. Set `APP_BASE_URL` (e.g. `https://bookbrbidge.netlify.app`) and your SMTP environment variables (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) in Netlify's Environment Variables UI (scoped to Functions) if you want new public registrations and password resets to send email.

### Option 2: Render (Node + SQLite)

The included `render.yaml` describes a Node web service with a persistent disk for the SQLite database and cover images. Push this folder to a GitHub repository, then create a Render service from that Blueprint. Set the SMTP variables and `APP_BASE_URL` in the Render dashboard before accepting registrations.

## Architecture & Database Schema

- **Local Backend**: Native Node.js `http` server ([server.js](server.js)), built-in `node:sqlite` (`DatabaseSync`) initialized via [db-init.js](db-init.js), and [mailer.js](mailer.js) (Nodemailer for SMTP + Local Dev Mailbox fallback in development).
- **Netlify Serverless Backend**: Netlify Functions ([netlify/functions/api.mts](netlify/functions/api.mts), [netlify/functions/uploads.mts](netlify/functions/uploads.mts)), Postgres via `@netlify/database` / `pg` ([netlify/database/migrations](netlify/database/migrations)), and cover storage via `@netlify/blobs`.
- **Frontend**: Vanilla HTML/CSS/JavaScript in [public/](public/) (`index.html`, `app.js`, `admin.html`, `admin.js`, `account-recovery.html`, `verify-email.html`, `dev-mailbox.html`).
- **SQLite Tables** (17 tables in `db-init.js`):
  - `users`, `sessions`, `email_verification_tokens`, `password_reset_tokens`
  - `books`, `requests` (book exchange workflow), `conversations`, `messages`
  - `book_requests` (wanted-book requests), `wishlists`, `reviews`, `book_views`
  - `notifications`, `reports`, `admin_audit_log`, `email_outbox`, `dev_emails`
- **Security Controls**:
  - `crypto.scrypt` password hashing with per-user random salt and constant-time comparison (`crypto.timingSafeEqual`).
  - `HttpOnly`, `SameSite=Lax` session cookies backed by SHA-256 token hashes.
  - Same-origin check on state-changing requests (`POST`, `PATCH`, `DELETE`), Content-Security-Policy headers, rate limiting on authentication endpoints, and magic-byte validation for cover uploads (PNG/JPEG/WebP up to 1 MB).
