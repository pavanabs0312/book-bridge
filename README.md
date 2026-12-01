# BookBridge — Digital Public Library and Book Exchange

BookBridge lets members search a large public book catalog, list copies they can share, post requests for missing titles, and manage exchanges.

## Run locally

1. Install Node.js 24.18.0 or later.
2. In this folder, run `npm start`.
3. Open `http://localhost:3000`.

The app creates its SQLite database at `data/bookbridge.sqlite`. Set `DATABASE_PATH` to move it. Keep the server running while using the site; opening `index.html` directly or serving it with a static-only preview will not run the API.

## Features

- Search Open Library metadata and filter community copies by category, availability, title, author, or popularity.
- View recently listed books, most requested listings, and live community totals.
- Register, sign in, create and edit personal book listings, upload cover images, change availability, and delete listings.
- Request a listed copy, accept or reject requests, cancel pending requests, and mark accepted exchanges complete.
- Post a wanted-book request and receive an in-app notification when a matching title is listed.
- Review exchange and availability notifications from the notification menu.

## Catalog and community listings

Catalog search is paginated in groups of 24 and uses book metadata from the Open Library Search API. It does not download or host full book texts. A catalog record only becomes requestable after a member lists an available copy. Catalog searches require an internet connection and may be temporarily unavailable if the upstream service is down or rate-limited.

Accounts use scrypt password hashes and HTTP-only session cookies. Listings, accounts, exchanges, wanted-book requests, and notifications are stored in SQLite. Existing database files are migrated in place when the server starts. Members can edit or delete only their own listings; accepted exchanges must be completed before deletion. Deleting a listing also removes its exchange requests.

Cover images are validated PNG, JPEG, or WebP files up to 1 MB. They are stored under `data/uploads` next to the SQLite database. Set `DATABASE_PATH` to move the database and image directory together; on Render, keep both on the configured persistent disk. In-app notifications refresh automatically while the page is open.

## Deploy publicly

The included `render.yaml` describes a Node web service with a persistent disk for the SQLite database and cover images. Push this folder to a GitHub repository, then create a Render service from that Blueprint. The service uses Node 24 and needs its persistent disk to retain accounts, books, requests, notifications, and covers across restarts. Render will provide a public URL after deployment.

This student-project setup does not yet include email verification, password reset, or member/admin moderation tools. Add those before using it for a large public community.
