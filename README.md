# ☁️ Cloudin55

A personal cloud-storage website (HTML + CSS + JavaScript frontend, Node.js backend).
Files you upload are stored in a **Telegram channel** through a Telegram bot, so storage
is effectively free. Each user gets their own account and only sees their own files.

## Features

- 🔐 Sign up / log in / log out (passwords hashed with scrypt, session cookies)
- ⬆️ Upload by drag & drop or file picker, multiple files, progress bar
- 🗂️ Virtual folders: create, rename, delete, move files between folders
- 🔍 Search, sort (name / date / size), filter by type (images, videos, audio, documents)
- ▦ Grid / list view, dark / light theme, fully responsive
- 👁️ Preview images, video, audio, PDFs and text files in the browser
- ⬇️ Download, ✏️ rename, 🗑️ trash with restore / permanent delete / empty trash
- 🔗 Public share links per file, revocable any time
- 📊 Storage usage meter with a per-user quota

## How it works

```
Browser (public/index.html + styles.css + app.js)
        │  JSON API + session cookie
Node.js / Express server (server.js)
        │  Telegram Bot API: sendDocument / getFile / deleteMessage
Your private Telegram channel  ← files live here
Metadata (users, folders, file records) → data/db.json (gitignored)
```

> ⚠️ **GitHub Pages alone cannot run this app.** Pages only serves static files; it cannot
> keep your bot token secret or run the login/API server. Host the Node backend on a service
> like **Render, Railway, Fly.io, or any VPS**, and keep this repo on GitHub as the source.

## 🔒 Security — read this first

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
Open <http://localhost:3000>, create an account, and upload a file — it will appear as a
document in your Telegram channel.

Without the Telegram variables the app still starts and login works, but uploads return a
clear “server is not configured” error.

### 3. Deploy (Render example)
1. Push this repo to GitHub.
2. On [Render](https://render.com): **New → Web Service** → connect the repo.
3. Build command: `npm install` · Start command: `npm start`
4. Add environment variables: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_ID`,
   `SESSION_SECRET` (any long random string).
5. Deploy and open your `*.onrender.com` URL.

Railway / Fly.io / a VPS work the same way: `npm install`, set the env vars, `npm start`.

> Note: `data/db.json` (accounts + file metadata) lives on the server's disk. On hosts with
> ephemeral disks (e.g. free Render), it resets on redeploy — attach a persistent disk/volume
> for `data/`, or swap the JSON store for a real database for production use.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | Bot token from @BotFather |
| `TELEGRAM_CHANNEL_ID` | ✅ | Channel the bot posts files to (bot must be admin) |
| `PORT` | – | Port to listen on (default `3000`; hosts set this automatically) |
| `SESSION_SECRET` | – | Reserved for session signing; set a long random value in production |
| `STORAGE_QUOTA_BYTES` | – | Per-user quota in bytes (default 2 GB) |

## Limits

- **50 MB per file** — the Telegram Bot API `sendDocument` upload limit.
- Downloads stream through this server via Telegram `getFile`.
- Deleting a file permanently also deletes its message from the channel (best effort).

## Project structure

```
cloudin55/
├── server.js          # Express API, auth, Telegram storage
├── package.json
├── .env.example       # placeholders only — never real secrets
├── .gitignore         # node_modules, .env, data/
└── public/
    ├── index.html     # page structure
    ├── styles.css     # styling (light/dark, responsive)
    └── app.js         # frontend logic
```
