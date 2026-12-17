'use strict';
/*
 * Cloudin55 server
 * - Express API + static frontend (HTML/CSS/JS in /public)
 * - Files are stored in a Telegram channel via the Bot API (sendDocument).
 * - Metadata (users, folders, file records, sessions) lives in data/db.json.
 * - Secrets come ONLY from environment variables. Never hard-code them.
 */
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID || '';
const QUOTA = Number(process.env.STORAGE_QUOTA_BYTES) || 2 * 1024 * 1024 * 1024; // 2 GB
const MAX_UPLOAD = 50 * 1024 * 1024; // Telegram Bot API sendDocument limit
const telegramConfigured = Boolean(BOT_TOKEN && CHANNEL_ID);

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: [], sessions: [], folders: [], files: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { /* fresh db */ }
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 50);
}
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();

/* ---------------- passwords & sessions ---------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions.push({ token, userId, createdAt: now() });
  saveDb();
  res.setHeader('Set-Cookie',
    `cloudin55_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
}
function currentUser(req) {
  const token = parseCookies(req).cloudin55_session;
  if (!token) return null;
  const session = db.sessions.find(s => s.token === token);
  if (!session) return null;
  return db.users.find(u => u.id === session.userId) || null;
}
function requireAuth(req, res, next) {
  req.user = currentUser(req);
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  next();
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt });

/* ---------------- Telegram ---------------- */
async function telegram(method, options = {}) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, options);
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error(body.description || `Telegram ${method} failed (${res.status})`);
  return body.result;
}
async function telegramUpload(file) {
  const form = new FormData();
  form.append('chat_id', CHANNEL_ID);
  form.append('document', new Blob([file.buffer], { type: file.mimetype || 'application/octet-stream' }), file.originalname);
  const msg = await telegram('sendDocument', { method: 'POST', body: form });
  return { telegramFileId: msg.document.file_id, telegramMessageId: msg.message_id };
}
async function telegramDownloadStream(fileId) {
  const info = await telegram(`getFile?file_id=${encodeURIComponent(fileId)}`);
  const res = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.file_path}`);
  if (!res.ok || !res.body) throw new Error('Could not fetch the file from Telegram.');
  return res;
}
async function telegramDelete(messageId) {
  if (!telegramConfigured || !messageId) return;
  try {
    await telegram('deleteMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHANNEL_ID, message_id: messageId }),
    });
  } catch { /* best effort: metadata removal still proceeds */ }
}

/* ---------------- app ---------------- */
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => res.json({
  ok: true, app: 'cloudin55', telegramConfigured,
  maxUploadBytes: MAX_UPLOAD, time: now(),
}));

/* auth */
app.post('/api/auth/signup', (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6)
    return res.status(400).json({ error: 'Enter your name, a valid email, and a password of at least 6 characters.' });
  if (db.users.some(u => u.email === email))
    return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  const user = { id: id(), name, email, passwordHash: hashPassword(password), createdAt: now() };
  db.users.push(user); saveDb();
  createSession(res, user.id);
  res.status(201).json({ user: publicUser(user) });
});
app.post('/api/auth/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = db.users.find(u => u.email === email);
  if (!user || !verifyPassword(String(req.body.password || ''), user.passwordHash))
    return res.status(401).json({ error: 'Incorrect email or password.' });
  createSession(res, user.id);
  res.json({ user: publicUser(user) });
});
app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req).cloudin55_session;
  db.sessions = db.sessions.filter(s => s.token !== token); saveDb();
  res.setHeader('Set-Cookie', 'cloudin55_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
  res.json({ ok: true });
});
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

/* helpers */
const myFiles = userId => db.files.filter(f => f.ownerId === userId);
const myFolders = userId => db.folders.filter(f => f.ownerId === userId);
function usedBytes(userId) { return myFiles(userId).reduce((sum, f) => sum + (f.size || 0), 0); }
function fileView(f) {
  return {
    id: f.id, name: f.name, size: f.size, mime: f.mime, folderId: f.folderId,
    trashed: f.trashed, shared: Boolean(f.shareToken), shareToken: f.shareToken || null,
    createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}
function findMyFile(req, res) {
  const file = db.files.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!file) res.status(404).json({ error: 'File not found.' });
  return file;
}

/* stats */
app.get('/api/stats', requireAuth, (req, res) => {
  const files = myFiles(req.user.id);
  res.json({
    usedBytes: usedBytes(req.user.id), quotaBytes: QUOTA,
    fileCount: files.filter(f => !f.trashed).length,
    trashCount: files.filter(f => f.trashed).length,
    folderCount: myFolders(req.user.id).length,
    telegramConfigured, maxUploadBytes: MAX_UPLOAD,
  });
});

/* folders (virtual) */
app.get('/api/folders', requireAuth, (req, res) =>
  res.json({ folders: myFolders(req.user.id).sort((a, b) => a.name.localeCompare(b.name)) }));
app.post('/api/folders', requireAuth, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Folder name is required.' });
  if (myFolders(req.user.id).some(f => f.name.toLowerCase() === name.toLowerCase()))
    return res.status(409).json({ error: 'A folder with this name already exists.' });
  const folder = { id: id(), ownerId: req.user.id, name, createdAt: now() };
  db.folders.push(folder); saveDb();
  res.status(201).json({ folder });
});
app.patch('/api/folders/:id', requireAuth, (req, res) => {
  const folder = db.folders.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found.' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Folder name is required.' });
  folder.name = name; saveDb();
  res.json({ folder });
});
app.delete('/api/folders/:id', requireAuth, (req, res) => {
  const folder = db.folders.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found.' });
  db.folders = db.folders.filter(f => f.id !== folder.id);
  for (const file of myFiles(req.user.id)) if (file.folderId === folder.id) file.folderId = null;
  saveDb();
  res.json({ ok: true, note: 'Folder deleted. Its files were moved to All files.' });
});

/* files: list with search / sort / filter */
app.get('/api/files', requireAuth, (req, res) => {
  let files = myFiles(req.user.id);
  const trash = req.query.trash === '1';
  files = files.filter(f => Boolean(f.trashed) === trash);
  if (req.query.folderId === 'root') files = files.filter(f => !f.folderId);
  else if (req.query.folderId) files = files.filter(f => f.folderId === req.query.folderId);
  const q = String(req.query.q || '').toLowerCase();
  if (q) files = files.filter(f => f.name.toLowerCase().includes(q));
  const type = String(req.query.type || 'all');
  const typeOf = f => (f.mime || '').split('/')[0];
  if (type !== 'all') files = files.filter(f =>
    type === 'document'
      ? !['image', 'video', 'audio'].includes(typeOf(f))
      : typeOf(f) === type);
  const sort = String(req.query.sort || 'date-desc');
  const by = {
    'name-asc': (a, b) => a.name.localeCompare(b.name),
    'name-desc': (a, b) => b.name.localeCompare(a.name),
    'date-desc': (a, b) => b.createdAt.localeCompare(a.createdAt),
    'date-asc': (a, b) => a.createdAt.localeCompare(b.createdAt),
    'size-desc': (a, b) => b.size - a.size,
    'size-asc': (a, b) => a.size - b.size,
  };
  files.sort(by[sort] || by['date-desc']);
  res.json({ files: files.map(fileView) });
});

/* upload */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD, files: 20 } });
app.post('/api/files/upload', requireAuth, (req, res) => {
  if (!telegramConfigured)
    return res.status(503).json({ error: 'Server is not configured for storage yet. The owner must set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID environment variables (see README), then restart the server.' });
  upload.array('files', 20)(req, res, async err => {
    if (err) return res.status(400).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? 'A file is larger than 50 MB, the Telegram Bot API upload limit.'
        : err.message,
    });
    if (!req.files || !req.files.length)
      return res.status(400).json({ error: 'No files were received.' });
    const incoming = req.files.reduce((s, f) => s + f.size, 0);
    if (usedBytes(req.user.id) + incoming > QUOTA)
      return res.status(413).json({ error: 'Storage quota exceeded. Delete some files or empty the trash first.' });
    const folderId = req.body.folderId && myFolders(req.user.id).some(f => f.id === req.body.folderId)
      ? req.body.folderId : null;
    const saved = [], failed = [];
    for (const file of req.files) {
      try {
        const tg = await telegramUpload(file);
        const record = {
          id: id(), ownerId: req.user.id, name: file.originalname, size: file.size,
          mime: file.mimetype || 'application/octet-stream', folderId, trashed: false,
          shareToken: null, ...tg, createdAt: now(), updatedAt: now(),
        };
        db.files.push(record); saved.push(fileView(record));
      } catch (e) { failed.push({ name: file.originalname, error: e.message }); }
    }
    saveDb();
    res.status(saved.length ? 201 : 502).json({ files: saved, failed });
  });
});

/* file actions */
app.patch('/api/files/:id', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  if (typeof req.body.name === 'string') {
    const name = req.body.name.trim();
    if (!name) return res.status(400).json({ error: 'File name cannot be empty.' });
    file.name = name;
  }
  if ('folderId' in req.body) {
    const fid = req.body.folderId;
    if (fid !== null && !myFolders(req.user.id).some(f => f.id === fid))
      return res.status(400).json({ error: 'Folder not found.' });
    file.folderId = fid;
  }
  if (typeof req.body.trashed === 'boolean') file.trashed = req.body.trashed;
  file.updatedAt = now(); saveDb();
  res.json({ file: fileView(file) });
});
app.delete('/api/files/:id', requireAuth, async (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  if (!file.trashed && req.query.permanent !== '1') {
    file.trashed = true; file.updatedAt = now(); saveDb();
    return res.json({ ok: true, trashed: true });
  }
  db.files = db.files.filter(f => f.id !== file.id); saveDb();
  await telegramDelete(file.telegramMessageId);
  res.json({ ok: true, deleted: true });
});
app.post('/api/trash/empty', requireAuth, async (req, res) => {
  const trashed = myFiles(req.user.id).filter(f => f.trashed);
  db.files = db.files.filter(f => !(f.ownerId === req.user.id && f.trashed)); saveDb();
  for (const f of trashed) await telegramDelete(f.telegramMessageId);
  res.json({ ok: true, deleted: trashed.length });
});

/* download & preview */
async function streamFile(res, file, disposition) {
  if (!telegramConfigured)
    return res.status(503).json({ error: 'Server storage is not configured (missing Telegram environment variables).' });
  try {
    const tgRes = await telegramDownloadStream(file.telegramFileId);
    res.setHeader('Content-Type', file.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition',
      `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    if (file.size) res.setHeader('Content-Length', file.size);
    const { Readable } = require('stream');
    Readable.fromWeb(tgRes.body).pipe(res);
  } catch (e) { res.status(502).json({ error: e.message }); }
}
app.get('/api/files/:id/download', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (file) streamFile(res, file, 'attachment');
});
app.get('/api/files/:id/preview', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (file) streamFile(res, file, 'inline');
});

/* share links */
app.post('/api/files/:id/share', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  if (!file.shareToken) { file.shareToken = crypto.randomBytes(18).toString('hex'); saveDb(); }
  res.json({ shareToken: file.shareToken, url: `/s/${file.shareToken}` });
});
app.delete('/api/files/:id/share', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  file.shareToken = null; saveDb();
  res.json({ ok: true });
});
app.get('/s/:token', (req, res) => {
  const file = db.files.find(f => f.shareToken && f.shareToken === req.params.token && !f.trashed);
  if (!file) return res.status(404).send('This share link is invalid or has been revoked.');
  streamFile(res, file, 'attachment');
});

/* SPA fallback (but never swallow API 404s) */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Cloudin55 running at http://localhost:${PORT}`);
  console.log(telegramConfigured
    ? 'Telegram storage: configured.'
    : 'Telegram storage: NOT configured - set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID to enable uploads.');
});
