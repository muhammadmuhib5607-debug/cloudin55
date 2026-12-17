'use strict';
/*
 * Cloudin55 server
 * - Express API + static frontend (HTML/CSS/JS in /public)
 * - Files are stored in a Telegram channel via the Bot API.
 * - Large files are split into chunks (default 19 MB). Telegram allows
 *   50 MB uploads but only 20 MB downloads for bots, so chunks stay
 *   safely under 20 MB and are reassembled seamlessly on download,
 *   preview and share, with HTTP Range support for video seeking.
 * - Metadata (users, folders, files, sessions, pending uploads) in data/db.json.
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
const CHUNK_SIZE = Math.max(1024, Number(process.env.CHUNK_SIZE_BYTES) || 19 * 1024 * 1024);
const MAX_FILE_SIZE = QUOTA;
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const telegramConfigured = Boolean(BOT_TOKEN && CHANNEL_ID);
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const UPLOAD_TTL_MS = 24 * 3600 * 1000;

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: [], sessions: [], folders: [], files: [], uploads: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { /* fresh db */ }
for (const key of ['users', 'sessions', 'folders', 'files', 'uploads'])
  if (!Array.isArray(db[key])) db[key] = [];
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('Failed to save database:', e.message); }
  }, 50);
}
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- passwords & sessions ---------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  try {
    const candidate = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  } catch { return false; }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore */ } }
  }
  return out;
}
function isHttps(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
function sessionCookie(req, token, maxAgeSeconds) {
  return `cloudin55_session=${token}; HttpOnly; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`;
}
function cleanupSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  const before = db.sessions.length;
  db.sessions = db.sessions.filter(s => new Date(s.createdAt).getTime() > cutoff);
  if (db.sessions.length !== before) saveDb();
}
function createSession(req, res, userId) {
  cleanupSessions();
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions.push({ token, userId, createdAt: now() });
  saveDb();
  res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_TTL_MS / 1000));
}
function currentUser(req) {
  const token = parseCookies(req).cloudin55_session;
  if (!token) return null;
  const session = db.sessions.find(s => s.token === token);
  if (!session) return null;
  if (new Date(session.createdAt).getTime() < Date.now() - SESSION_TTL_MS) {
    db.sessions = db.sessions.filter(s => s.token !== token); saveDb();
    return null;
  }
  return db.users.find(u => u.id === session.userId) || null;
}
function requireAuth(req, res, next) {
  req.user = currentUser(req);
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  next();
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email, createdAt: u.createdAt });

/* ---------------- names ---------------- */
function cleanDisplayName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 255);
  return cleaned || 'untitled';
}
function telegramChunkName(displayName, index, total) {
  const base = displayName
    .normalize('NFKD').replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
  const suffix = total > 1 ? `.part${String(index + 1).padStart(3, '0')}` : '';
  return `${base}${suffix}`;
}
function uniqueFileName(ownerId, folderId, name) {
  const taken = new Set(db.files
    .filter(f => f.ownerId === ownerId && !f.trashed && (f.folderId || null) === (folderId || null))
    .map(f => f.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/* ---------------- Telegram ---------------- */
class TelegramError extends Error {
  constructor(message, status, retryAfter) {
    super(message); this.status = status; this.retryAfter = retryAfter;
  }
}
async function telegram(method, makeOptions, attempt = 0) {
  let res;
  try {
    res = await fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/${method}`, makeOptions());
  } catch (e) {
    if (attempt < 3) { await sleep(600 * 2 ** attempt); return telegram(method, makeOptions, attempt + 1); }
    throw new TelegramError(`Could not reach Telegram: ${e.message}`, 502);
  }
  const body = await res.json().catch(() => ({}));
  if (body.ok) return body.result;
  const retryAfter = body.parameters && body.parameters.retry_after;
  if ((res.status === 429 || retryAfter) && attempt < 5) {
    await sleep(Math.min(60, Number(retryAfter) || 2) * 1000 + 250);
    return telegram(method, makeOptions, attempt + 1);
  }
  if (res.status >= 500 && attempt < 3) {
    await sleep(600 * 2 ** attempt);
    return telegram(method, makeOptions, attempt + 1);
  }
  throw new TelegramError(body.description || `Telegram ${method} failed (${res.status})`, res.status, retryAfter);
}
async function telegramUploadChunk(buffer, filename) {
  const msg = await telegram('sendDocument', () => {
    const form = new FormData();
    form.append('chat_id', CHANNEL_ID);
    form.append('document', new Blob([buffer], { type: 'application/octet-stream' }), filename);
    return { method: 'POST', body: form };
  });
  if (!msg || !msg.document || !msg.document.file_id)
    throw new TelegramError('Telegram did not return a file id for the uploaded chunk.', 502);
  return { telegramFileId: msg.document.file_id, telegramMessageId: msg.message_id };
}
async function telegramChunkResponse(fileId, rangeHeader, signal) {
  const info = await telegram(`getFile?file_id=${encodeURIComponent(fileId)}`, () => ({ signal }));
  if (!info || !info.file_path) throw new TelegramError('Telegram could not locate that file chunk.', 502);
  const headers = {};
  if (rangeHeader) headers.Range = rangeHeader;
  const res = await fetch(`${TELEGRAM_API_BASE}/file/bot${BOT_TOKEN}/${info.file_path}`, { headers, signal });
  if (!res.ok || !res.body) throw new TelegramError(`Could not fetch file chunk from Telegram (${res.status}).`, 502);
  return res;
}
async function telegramDelete(messageId) {
  if (!telegramConfigured || !messageId) return;
  try {
    await telegram('deleteMessage', () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHANNEL_ID, message_id: messageId }),
    }));
  } catch { /* best effort: metadata removal still proceeds */ }
}
function fileChunks(file) {
  if (Array.isArray(file.chunks) && file.chunks.length)
    return [...file.chunks].sort((a, b) => a.index - b.index);
  if (file.telegramFileId)
    return [{ index: 0, size: file.size || 0, telegramFileId: file.telegramFileId, telegramMessageId: file.telegramMessageId }];
  return [];
}
async function deleteFileFromTelegram(file) {
  for (const chunk of fileChunks(file)) await telegramDelete(chunk.telegramMessageId);
}

/* ---------------- streaming download / preview (Range aware) ---------------- */
function parseRange(header, size) {
  if (!header || size === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null; // multi-range / invalid: serve full body
  let start, end;
  if (match[1] === '' && match[2] === '') return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!suffix) return 'invalid';
    start = Math.max(0, size - suffix); end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}
async function writeChunkSlice(req, res, chunk, sliceStart, sliceEnd, controllers) {
  // sliceStart/sliceEnd are inclusive offsets inside this chunk.
  const wanted = sliceEnd - sliceStart + 1;
  const controller = new AbortController();
  controllers.add(controller);
  try {
    const rangeHeader = (sliceStart > 0 || sliceEnd < chunk.size - 1)
      ? `bytes=${sliceStart}-${sliceEnd}` : null;
    const upstream = await telegramChunkResponse(chunk.telegramFileId, rangeHeader, controller.signal);
    const upstreamHonouredRange = upstream.status === 206;
    let skip = upstreamHonouredRange ? 0 : sliceStart;
    let remaining = wanted;
    const reader = upstream.body.getReader();
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read();
        if (done) break;
        let buf = Buffer.from(value);
        if (skip > 0) {
          if (buf.length <= skip) { skip -= buf.length; continue; }
          buf = buf.subarray(skip); skip = 0;
        }
        if (buf.length > remaining) buf = buf.subarray(0, remaining);
        remaining -= buf.length;
        if (!res.write(buf)) {
          await new Promise(resolve => {
            const doneWaiting = () => { res.off('drain', doneWaiting); res.off('close', doneWaiting); resolve(); };
            res.once('drain', doneWaiting); res.once('close', doneWaiting);
          });
        }
        if (res.writableEnded || res.destroyed) { controller.abort(); break; }
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    if (remaining > 0 && !res.destroyed)
      throw new TelegramError('A file chunk came back incomplete from Telegram.', 502);
  } finally {
    controllers.delete(controller);
  }
}
async function streamFile(req, res, file, disposition) {
  const size = file.size || 0;
  const chunks = fileChunks(file);
  if (size > 0 && !telegramConfigured)
    return res.status(503).json({ error: 'Server storage is not configured (missing Telegram environment variables).' });
  if (size > 0 && !chunks.length)
    return res.status(502).json({ error: 'This file has no stored data.' });

  const range = parseRange(req.headers.range, size);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).json({ error: 'Requested range is not satisfiable.' });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;

  res.status(range ? 206 : 200);
  res.setHeader('Content-Type', file.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition',
    `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', size === 0 ? 0 : end - start + 1);
  res.setHeader('Cache-Control', 'private, no-store');
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  if (size === 0 || req.method === 'HEAD') return res.end();

  const controllers = new Set();
  const onClose = () => { for (const c of controllers) c.abort(); };
  res.once('close', onClose);
  try {
    let offset = 0;
    for (const chunk of chunks) {
      const chunkStart = offset;
      const chunkEnd = offset + chunk.size - 1;
      offset += chunk.size;
      if (chunkEnd < start || chunkStart > end) continue;
      const sliceStart = Math.max(start, chunkStart) - chunkStart;
      const sliceEnd = Math.min(end, chunkEnd) - chunkStart;
      await writeChunkSlice(req, res, chunk, sliceStart, sliceEnd, controllers);
      if (res.writableEnded || res.destroyed) break;
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: e.message || 'Download failed.' });
    else if (!res.destroyed) res.destroy(e);
  } finally {
    res.off('close', onClose);
  }
}

/* ---------------- app ---------------- */
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

app.get('/api/health', (req, res) => res.json({
  ok: true, app: 'cloudin55', telegramConfigured,
  chunkSizeBytes: CHUNK_SIZE, maxFileSizeBytes: MAX_FILE_SIZE,
  maxUploadBytes: MAX_FILE_SIZE, quotaBytes: QUOTA, time: now(),
}));

/* auth */
app.post('/api/auth/signup', (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6)
    return res.status(400).json({ error: 'Enter your name, a valid email, and a password of at least 6 characters.' });
  if (db.users.some(u => u.email === email))
    return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  const user = { id: id(), name, email, passwordHash: hashPassword(password), createdAt: now() };
  db.users.push(user); saveDb();
  createSession(req, res, user.id);
  res.status(201).json({ user: publicUser(user) });
});
app.post('/api/auth/login', (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const user = db.users.find(u => u.email === email);
  if (!user || !verifyPassword(String((req.body || {}).password || ''), user.passwordHash))
    return res.status(401).json({ error: 'Incorrect email or password.' });
  createSession(req, res, user.id);
  res.json({ user: publicUser(user) });
});
app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req).cloudin55_session;
  db.sessions = db.sessions.filter(s => s.token !== token); saveDb();
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  res.json({ ok: true });
});
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

/* helpers */
const myFiles = userId => db.files.filter(f => f.ownerId === userId);
const myFolders = userId => db.folders.filter(f => f.ownerId === userId);
function usedBytes(userId) { return myFiles(userId).reduce((sum, f) => sum + (f.size || 0), 0); }
function pendingBytes(userId) {
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  return db.uploads
    .filter(u => u.ownerId === userId && new Date(u.createdAt).getTime() > cutoff)
    .reduce((sum, u) => sum + (u.size || 0), 0);
}
function fileView(f) {
  const chunks = fileChunks(f);
  return {
    id: f.id, name: f.name, size: f.size, mime: f.mime, folderId: f.folderId,
    trashed: Boolean(f.trashed), shared: Boolean(f.shareToken), shareToken: f.shareToken || null,
    chunkCount: chunks.length, createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}
function findMyFile(req, res) {
  const file = db.files.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!file) res.status(404).json({ error: 'File not found.' });
  return file;
}
function requireTelegram(res) {
  if (telegramConfigured) return true;
  res.status(503).json({ error: 'Server is not configured for storage yet. The owner must set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID environment variables (see README), then restart the server.' });
  return false;
}
async function cleanupExpiredUploads() {
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  const expired = db.uploads.filter(u => new Date(u.createdAt).getTime() <= cutoff);
  if (!expired.length) return;
  db.uploads = db.uploads.filter(u => new Date(u.createdAt).getTime() > cutoff);
  saveDb();
  for (const upload of expired)
    for (const chunk of Object.values(upload.chunks || {}))
      await telegramDelete(chunk.telegramMessageId);
}
setInterval(() => { cleanupSessions(); cleanupExpiredUploads().catch(() => {}); }, 3600 * 1000).unref();

/* stats */
app.get('/api/stats', requireAuth, (req, res) => {
  const files = myFiles(req.user.id);
  res.json({
    usedBytes: usedBytes(req.user.id),
    trashBytes: files.filter(f => f.trashed).reduce((s, f) => s + (f.size || 0), 0),
    pendingBytes: pendingBytes(req.user.id),
    quotaBytes: QUOTA,
    fileCount: files.filter(f => !f.trashed).length,
    trashCount: files.filter(f => f.trashed).length,
    folderCount: myFolders(req.user.id).length,
    telegramConfigured, chunkSizeBytes: CHUNK_SIZE,
    maxFileSizeBytes: MAX_FILE_SIZE, maxUploadBytes: MAX_FILE_SIZE,
  });
});

/* folders (virtual) */
app.get('/api/folders', requireAuth, (req, res) =>
  res.json({ folders: myFolders(req.user.id).sort((a, b) => a.name.localeCompare(b.name)) }));
app.post('/api/folders', requireAuth, (req, res) => {
  const name = cleanDisplayName((req.body || {}).name);
  if (!String((req.body || {}).name || '').trim())
    return res.status(400).json({ error: 'Folder name is required.' });
  if (myFolders(req.user.id).some(f => f.name.toLowerCase() === name.toLowerCase()))
    return res.status(409).json({ error: 'A folder with this name already exists.' });
  const folder = { id: id(), ownerId: req.user.id, name, createdAt: now() };
  db.folders.push(folder); saveDb();
  res.status(201).json({ folder });
});
app.patch('/api/folders/:id', requireAuth, (req, res) => {
  const folder = db.folders.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found.' });
  const name = cleanDisplayName((req.body || {}).name);
  if (!String((req.body || {}).name || '').trim())
    return res.status(400).json({ error: 'Folder name is required.' });
  if (myFolders(req.user.id).some(f => f.id !== folder.id && f.name.toLowerCase() === name.toLowerCase()))
    return res.status(409).json({ error: 'A folder with this name already exists.' });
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

/* ---------------- chunked uploads ---------------- */
app.post('/api/uploads/init', requireAuth, async (req, res) => {
  if (!requireTelegram(res)) return;
  await cleanupExpiredUploads().catch(() => {});
  const body = req.body || {};
  const size = Number(body.size);
  if (!Number.isInteger(size) || size < 0)
    return res.status(400).json({ error: 'A valid file size is required.' });
  if (size > MAX_FILE_SIZE)
    return res.status(413).json({ error: `File is larger than your storage quota (${Math.round(QUOTA / 1024 / 1024)} MB).` });
  if (usedBytes(req.user.id) + pendingBytes(req.user.id) + size > QUOTA)
    return res.status(413).json({ error: 'Storage quota exceeded. Delete some files or empty the trash first.' });
  let folderId = body.folderId || null;
  if (folderId && !myFolders(req.user.id).some(f => f.id === folderId))
    return res.status(400).json({ error: 'Folder not found.' });
  const name = uniqueFileName(req.user.id, folderId, cleanDisplayName(body.name));
  const mime = String(body.mime || 'application/octet-stream').slice(0, 128) || 'application/octet-stream';
  const totalChunks = size === 0 ? 0 : Math.ceil(size / CHUNK_SIZE);
  const upload = {
    id: id(), ownerId: req.user.id, name, size, mime, folderId,
    chunkSize: CHUNK_SIZE, totalChunks, chunks: {}, createdAt: now(),
  };
  db.uploads.push(upload); saveDb();
  res.status(201).json({ uploadId: upload.id, name, chunkSize: CHUNK_SIZE, totalChunks });
});

function findMyUpload(req, res) {
  const upload = db.uploads.find(u => u.id === req.params.id && u.ownerId === req.user.id);
  if (!upload) res.status(404).json({ error: 'Upload session not found. Please start the upload again.' });
  return upload;
}
app.get('/api/uploads/:id', requireAuth, (req, res) => {
  const upload = findMyUpload(req, res); if (!upload) return;
  res.json({
    uploadId: upload.id, name: upload.name, size: upload.size,
    chunkSize: upload.chunkSize, totalChunks: upload.totalChunks,
    receivedChunks: Object.keys(upload.chunks || {}).map(Number).sort((a, b) => a - b),
  });
});
// Multer/busboy treats a file exactly at the limit as over it, so allow a
// small overhead here and enforce the exact chunk size in the handler below.
const chunkUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: CHUNK_SIZE + 1024 * 1024, files: 1 } });
app.post('/api/uploads/:id/chunk', requireAuth, (req, res) => {
  if (!requireTelegram(res)) return;
  const upload = findMyUpload(req, res); if (!upload) return;
  chunkUpload.single('chunk')(req, res, async err => {
    if (err) return res.status(400).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? `Chunk is larger than the allowed chunk size (${CHUNK_SIZE} bytes).`
        : `Upload error: ${err.message}`,
    });
    try {
      const index = Number(req.query.index);
      if (!Number.isInteger(index) || index < 0 || index >= upload.totalChunks)
        return res.status(400).json({ error: `Invalid chunk index. Expected 0 to ${upload.totalChunks - 1}.` });
      if (!req.file) return res.status(400).json({ error: 'No chunk data was received.' });
      const expected = index === upload.totalChunks - 1
        ? upload.size - upload.chunkSize * (upload.totalChunks - 1)
        : upload.chunkSize;
      if (req.file.size !== expected)
        return res.status(400).json({ error: `Chunk ${index + 1} has the wrong size: got ${req.file.size} bytes, expected ${expected}.` });
      const tg = await telegramUploadChunk(req.file.buffer,
        telegramChunkName(upload.name, index, upload.totalChunks));
      const previous = upload.chunks[index];
      upload.chunks[index] = { index, size: req.file.size, ...tg };
      saveDb();
      if (previous && previous.telegramMessageId !== tg.telegramMessageId)
        telegramDelete(previous.telegramMessageId).catch(() => {});
      res.json({ ok: true, index, receivedChunks: Object.keys(upload.chunks).length, totalChunks: upload.totalChunks });
    } catch (e) {
      res.status(e.status === 429 ? 429 : 502).json({ error: e.message || 'Chunk upload failed. Please retry.' });
    }
  });
});
app.post('/api/uploads/:id/complete', requireAuth, (req, res) => {
  const upload = findMyUpload(req, res); if (!upload) return;
  const chunks = Object.values(upload.chunks || {}).sort((a, b) => a.index - b.index);
  if (chunks.length !== upload.totalChunks)
    return res.status(400).json({
      error: `Upload is incomplete: ${chunks.length} of ${upload.totalChunks} chunks received.`,
      receivedChunks: chunks.map(c => c.index),
    });
  const total = chunks.reduce((s, c) => s + c.size, 0);
  if (total !== upload.size)
    return res.status(400).json({ error: 'Uploaded chunks do not add up to the file size. Please retry the upload.' });
  const record = {
    id: id(), ownerId: req.user.id,
    name: uniqueFileName(req.user.id, upload.folderId, upload.name),
    size: upload.size, mime: upload.mime, folderId: upload.folderId,
    trashed: false, shareToken: null, chunks,
    createdAt: now(), updatedAt: now(),
  };
  db.files.push(record);
  db.uploads = db.uploads.filter(u => u.id !== upload.id);
  saveDb();
  res.status(201).json({ file: fileView(record) });
});
app.delete('/api/uploads/:id', requireAuth, async (req, res) => {
  const upload = findMyUpload(req, res); if (!upload) return;
  db.uploads = db.uploads.filter(u => u.id !== upload.id); saveDb();
  for (const chunk of Object.values(upload.chunks || {}))
    await telegramDelete(chunk.telegramMessageId);
  res.json({ ok: true, cancelled: true });
});

/* legacy single-request upload, routed through the same chunk logic */
const legacyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE + 1024 * 1024, files: 20 } });
app.post('/api/files/upload', requireAuth, (req, res) => {
  if (!requireTelegram(res)) return;
  legacyUpload.array('files', 20)(req, res, async err => {
    if (err) return res.status(400).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? 'A file is larger than your storage quota.'
        : `Upload error: ${err.message}`,
    });
    if (!req.files || !req.files.length)
      return res.status(400).json({ error: 'No files were received.' });
    const incoming = req.files.reduce((s, f) => s + f.size, 0);
    if (usedBytes(req.user.id) + pendingBytes(req.user.id) + incoming > QUOTA)
      return res.status(413).json({ error: 'Storage quota exceeded. Delete some files or empty the trash first.' });
    const folderId = req.body.folderId && myFolders(req.user.id).some(f => f.id === req.body.folderId)
      ? req.body.folderId : null;
    const saved = [], failed = [];
    for (const file of req.files) {
      const chunks = [];
      try {
        const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / CHUNK_SIZE);
        for (let index = 0; index < totalChunks; index++) {
          const slice = file.buffer.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
          const tg = await telegramUploadChunk(slice,
            telegramChunkName(file.originalname, index, totalChunks));
          chunks.push({ index, size: slice.length, ...tg });
        }
        const record = {
          id: id(), ownerId: req.user.id,
          name: uniqueFileName(req.user.id, folderId, cleanDisplayName(file.originalname)),
          size: file.size, mime: file.mimetype || 'application/octet-stream',
          folderId, trashed: false, shareToken: null, chunks,
          createdAt: now(), updatedAt: now(),
        };
        db.files.push(record); saved.push(fileView(record));
      } catch (e) {
        for (const chunk of chunks) await telegramDelete(chunk.telegramMessageId);
        failed.push({ name: file.originalname, error: e.message });
      }
    }
    saveDb();
    res.status(saved.length ? 201 : 502).json({ files: saved, failed });
  });
});

/* file actions */
app.patch('/api/files/:id', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  const body = req.body || {};
  if (typeof body.name === 'string') {
    if (!body.name.trim()) return res.status(400).json({ error: 'File name cannot be empty.' });
    file.name = cleanDisplayName(body.name);
  }
  if ('folderId' in body) {
    const fid = body.folderId;
    if (fid !== null && !myFolders(req.user.id).some(f => f.id === fid))
      return res.status(400).json({ error: 'Folder not found.' });
    file.folderId = fid;
  }
  if (typeof body.trashed === 'boolean') file.trashed = body.trashed;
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
  await deleteFileFromTelegram(file);
  res.json({ ok: true, deleted: true });
});
app.post('/api/trash/empty', requireAuth, async (req, res) => {
  const trashed = myFiles(req.user.id).filter(f => f.trashed);
  db.files = db.files.filter(f => !(f.ownerId === req.user.id && f.trashed)); saveDb();
  for (const f of trashed) await deleteFileFromTelegram(f);
  res.json({ ok: true, deleted: trashed.length });
});

/* download & preview */
app.get('/api/files/:id/download', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (file) streamFile(req, res, file, 'attachment');
});
app.get('/api/files/:id/preview', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (file) streamFile(req, res, file, 'inline');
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
  streamFile(req, res, file, 'attachment');
});

/* SPA fallback + errors */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed')
    return res.status(400).json({ error: 'Invalid JSON in request body.' });
  if (err && err.type === 'entity.too.large')
    return res.status(413).json({ error: 'Request body is too large.' });
  if (err instanceof multer.MulterError)
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  console.error('Unhandled error:', err);
  if (!res.headersSent) res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
  else if (!res.destroyed) res.destroy(err);
});
process.on('unhandledRejection', e => console.error('Unhandled rejection:', e));

app.listen(PORT, () => {
  console.log(`Cloudin55 running at http://localhost:${PORT}`);
  console.log(telegramConfigured
    ? `Telegram storage: configured. Chunk size ${CHUNK_SIZE} bytes, max file ${MAX_FILE_SIZE} bytes.`
    : 'Telegram storage: NOT configured - set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID to enable uploads.');
});
