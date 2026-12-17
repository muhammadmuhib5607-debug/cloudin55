# Cloudin55

A personal cloud-storage website (HTML + CSS + JavaScript frontend, Node.js backend)
with a premium, responsive UI in light and dark themes.
Files you upload are stored in a **Telegram channel** through a Telegram bot, so storage
is effectively free. Each user gets their own account and only sees their own files.

## Features

- Sign up / log in / log out (passwords hashed with scrypt, secure session cookies)
- **Any file type, any size** (up to your storage quota, 2 GB by default)
- **Fast parallel chunked uploads**: large files are split into 19 MB chunks and
  uploaded 3 chunks at a time (2 files at once), with a queue showing per-file
  progress %, speed, ETA, chunk x/y, pause / resume / cancel / retry. Interrupted
  uploads resume from the chunks already received — even after a page reload
- Drag & drop anywhere, paste-to-upload, multi-file queue
- **Telegram health check**: the app verifies the bot token, channel and admin
  rights (`GET /api/health/telegram`) and shows a clear warning with a fix hint
  if storage is misconfigured, instead of failing uploads silently
- Seamless download, preview and share links: chunks are reassembled on the fly and
  the user always gets **one whole file** — never parts
- **HTTP Range streaming**, so large videos play and seek smoothly in the preview player
- **Nested folders** with breadcrumb navigation, search, sort, type filters
- **Recent, Starred and Shared views**, star/unstar any file
- **Multi-select** (checkbox, shift-click, long-press) with bulk download, share,
  star, move, trash / restore and permanent delete
- Grid and list views with density toggle, file-type icons and thumbnails,
  context menus, file details panel
- Preview images, video, audio, PDFs and text files in the browser
- Rename, trash with restore / permanent delete / empty trash
- Public share links per file with optional expiry (24 h / 7 d / 30 d),
  copy-link button, revocable any time
- Storage usage ring, stat cards, storage breakdown by file type, per-user quota
- Profile settings: change name, change password, delete account
- Activity log of uploads, downloads, shares and deletions
- Keyboard shortcuts (U upload, / search, N new folder, ? help)
- Fully responsive mobile layout with bottom navigation

## How large files work

Telegram's Bot API allows **50 MB uploads** (`sendDocument`) but only **20 MB
downloads** (`getFile`) for bots. Cloudin55 therefore splits every file into
**19 MB chunks** (configurable via `CHUNK_SIZE_BYTES`, must stay under 20 MB):

1. The browser asks the server to start an upload (`POST /api/uploads/init`).
2. The file is sent chunk by chunk (`POST /api/uploads/:id/chunk?index=N`);
   each chunk is forwarded to your Telegram channel as a document.
   Failed chunks retry automatically, and re-sending a chunk is safe (idempotent).
3. `POST /api/uploads/:id/complete` verifies every chunk arrived and creates the file.
4. On download / preview / share, the server streams the chunks back in order as a
   single file with the correct name, type and size. Range requests (video seeking)
   fetch only the chunks they need.
5. Permanently deleting a file deletes **all** of its chunk messages from the channel.

Old single-chunk files from earlier versions keep working unchanged.

```
Browser (public/index.html + styles.css + app.js)
        │  JSON API + session cookie, chunked uploads
Node.js / Express server (server.js)
        │  Telegram Bot API: sendDocument / getFile / deleteMessage
Your private Telegram channel  ← file chunks live here
Metadata (users, folders, file records) → data/db.json (gitignored)
```

> **GitHub Pages alone cannot run this app.** Pages only serves static files; it cannot
> keep your bot token secret or run the login/API server. Host the Node backend on a service
> like **Render, Railway, Fly.io, or any VPS**, and keep this repo on GitHub as the source.

## Security — read this first

- **Never commit your real bot token or channel ID to GitHub.** Anyone who sees the token
  fully controls your bot. This repo only contains placeholders in `.env.example`.
- Real values go in environment variables on your host (or a local `.env` file, which is
  gitignored).
- If a token was ever pasted into a chat, screenshot or public place, revoke it in
  **@BotFather → /revoke** and generate a fresh one before deploying.

## Setup

### 1. Create the Telegram bot and channel
1. In Telegram, talk to **@BotFather** → `/newbot` → copy the bot token.
2. Create a **private channel** and add your bot as an **administrator**
   (it needs permission to post and delete messages).
3. Get the channel ID (for example, forward a channel message to a helper bot such as
   @userinfobot, or use the Bot API `getUpdates` after posting in the channel).
   Channel IDs usually look like `-100xxxxxxxxxx`.

### 2. Run locally
```bash
npm install
cp .env.example .env   # then edit .env with your real values
# load the env vars (or use a tool like dotenv / your shell):
export $(grep -v '^#' .env | xargs)
npm start
```
Open <http://localhost:3000>, create an account, and upload a file — it will appear as
one or more chunk documents in your Telegram channel.

Without the Telegram variables the app still starts and login works, but uploads return a
clear “server is not configured” error.

### 3. Deploy (Render example)
1. Push this repo to GitHub.
2. On [Render](https://render.com): **New → Web Service** → connect the repo.
3. Build command: `npm install` · Start command: `npm start`
4. Add environment variables: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_ID`,
   `SESSION_SECRET` (any long random string).
5. Deploy and open your `*.onrender.com` URL. Every push to the connected branch
   redeploys automatically.

Railway / Fly.io / a VPS work the same way: `npm install`, set the env vars, `npm start`.

> Note: `data/db.json` (accounts + file metadata) lives on the server's disk. On hosts with
> ephemeral disks (e.g. free Render), it resets on redeploy — attach a persistent disk/volume
> for `data/`, or swap the JSON store for a real database for production use.
> The file chunks themselves stay safe in your Telegram channel.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Yes | Bot token from @BotFather |
| `TELEGRAM_CHANNEL_ID` | Yes | Channel the bot posts file chunks to (bot must be admin) |
| `PORT` | – | Port to listen on (default `3000`; hosts set this automatically) |
| `SESSION_SECRET` | – | Reserved for session signing; set a long random value in production |
| `STORAGE_QUOTA_BYTES` | – | Per-user quota in bytes (default 2 GB); also the max single-file size |
| `CHUNK_SIZE_BYTES` | – | Chunk size in bytes (default 19 MB; keep under 20 MB) |
| `TELEGRAM_API_BASE` | – | Override the Bot API base URL (for local mock testing only) |

## Limits

- **No 50 MB limit anymore** — files up to your quota (2 GB default) upload in chunks.
- Each chunk is 19 MB, safely under Telegram's 20 MB bot download limit.
- Downloads and previews stream through this server; very large files take time and
  bandwidth on both Telegram's and your host's side.
- Deleting a file permanently also deletes all its chunk messages (best effort).

## Project structure

```
cloudin55/
├── server.js          # Express API, auth, chunked Telegram storage, Range streaming
├── package.json
├── .env.example       # placeholders only — never real secrets
├── .gitignore         # node_modules, .env, data/
└── public/
    ├── index.html     # page structure
    ├── styles.css     # premium responsive UI (light/dark)
    └── app.js         # frontend logic + chunked upload queue
```
