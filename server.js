'use strict';
/*
 * Cloudin55 server
 * - Express API + static frontend (HTML/CSS/JS in /public)
 * - Files are stored in a Telegram channel via the Bot API.
 * - Large files are split into chunks (default 19 MB). Telegram allows
 *   50 MB uploads but only 20 MB downloads for bots, so chunks stay
 *   safely under 20 MB and are reassembled seamlessly on download,
 *   preview and share, with HTTP Range support for video seeking.
 * - Metadata (users, folders, files, sessions, pending uploads, activity)
 *   in data/db.json.
 * - Secrets come ONLY from environment variables. Never hard-code them.
 */
const express = require('express');
const multer = require('multer');
const compression = require('compression');
const { Agent, fetch: undiciFetch } = require('undici');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { Readable } = require('stream');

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
const DIAGNOSTIC_TTL_MS = 60 * 1000;
const ACTIVITY_CAP_PER_USER = 500;

// Keep-alive connections to Telegram so chunk uploads/downloads reuse sockets.
const telegramAgent = new Agent({ keepAliveTimeout: 30 * 1000, keepAliveMaxTimeout: 60 * 1000 });

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: [], sessions: [], folders: [], files: [], uploads: [], activity: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { /* fresh db */ }
for (const key of ['users', 'sessions', 'folders', 'files', 'uploads', 'activity'])
  if (!Array.isArray(db[key])) db[key] = [];
// Defaults for records created before these fields existed.
for (const folder of db.folders) if (!('parentId' in folder)) folder.parentId = null;
for (const file of db.files) {
  file.starred = Boolean(file.starred);
  if (!('lastAccessedAt' in file)) file.lastAccessedAt = null;
  if (!('shareExpiresAt' in file)) file.shareExpiresAt = null;
  if (!('shareToken' in file)) file.shareToken = null;
  if (!('folderId' in file)) file.folderId = null;
  file.trashed = Boolean(file.trashed);
}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('Failed to save database:', e.message); }
  }, 50);
}
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ---------------- activity log ---------------- */
function logActivity(userId, type, message, fileName) {
  if (!userId) return;
  const entry = { id: id(), userId, type, message, createdAt: now() };
  if (fileName) entry.fileName = fileName;
  db.activity.push(entry);
  const mine = db.activity.filter(a => a.userId === userId);
  if (mine.length > ACTIVITY_CAP_PER_USER) {
    const drop = new Set(mine.slice(0, mine.length - ACTIVITY_CAP_PER_USER).map(a => a.id));
    db.activity = db.activity.filter(a => !drop.has(a.id));
  }
  saveDb();
}

/* ---------------- passwords & sessions ---------------- */
const scryptAsync = promisify(crypto.scrypt);
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${hash}`;
}
async function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  try {
    const candidate = await scryptAsync(password, salt, 64);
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
  return token;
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

/* ---------------- Telegram errors & hints ---------------- */
class TelegramError extends Error {
  constructor(message, status, retryAfter, description) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.description = description || message;
  }
}
function telegramErrorKind(err) {
  if (!err) return null;
  const text = `${err.description || ''} ${err.message || ''}`;
  if (err.status === 401 || /unauthorized/i.test(text)) return 'unauthorized';
  if (/chat not found/i.test(text)) return 'chat-not-found';
  if (/bot was kicked|bot was blocked|kicked from|user is deactivated|bot can't initiate conversation|bot was deleted/i.test(text)) return 'blocked';
  if (/chat_admin_required|not enough rights|need administrator|administrator rights|bot is not an admin|have no rights|not a member of|user not participant|member list is inaccessible/i.test(text)) return 'not-admin';
  if (err.status === 429 || /too many requests|flood/i.test(text)) return 'flood';
  return null;
}
function hintForKind(kind, retryAfter) {
  switch (kind) {
    case 'unauthorized':
      return 'Bot token is invalid or revoked. Create a new token in BotFather and update TELEGRAM_BOT_TOKEN on the server.';
    case 'chat-not-found':
      return 'Telegram channel not found. Check TELEGRAM_CHANNEL_ID and make sure the bot was added to the channel.';
    case 'not-admin':
      return 'Bot is not an admin of the channel. Open channel settings > Administrators > add the bot with post/delete permission.';
    case 'blocked':
      return 'The bot was blocked or removed from the channel. Add the bot back to the channel and make it an admin with post/delete permission.';
    case 'flood':
      return retryAfter
        ? `Telegram is rate limiting requests (flood wait). Wait about ${retryAfter} seconds and try again.`
        : 'Telegram is rate limiting requests (flood wait). Wait a moment and try again.';
    default:
      return null;
  }
}
function telegramHint(err) {
  const kind = telegramErrorKind(err);
  return kind ? hintForKind(kind, err && err.retryAfter) : null;
}
const DEFINITIVE_KINDS = new Set(['unauthorized', 'chat-not-found', 'not-admin', 'blocked']);
function isDefinitiveTelegramError(err) {
  return DEFINITIVE_KINDS.has(telegramErrorKind(err));
}
function sendTelegramError(res, err, fallbackMessage) {
  const body = { error: (err && err.message) || fallbackMessage || 'Telegram request failed. Please retry.' };
  const hint = telegramHint(err);
  if (hint) body.hint = hint;
  return res.status(err && err.status === 429 ? 429 : 502).json(body);
}

/* ---------------- Telegram API ---------------- */
async function telegramRaw(method, makeOptions) {
  const options = makeOptions() || {};
  let res;
  try {
    res = await undiciFetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/${method}`,
      { ...options, dispatcher: telegramAgent });
  } catch (e) {
    if (e && (e.name === 'AbortError' || (options.signal && options.signal.aborted))) throw e;
    throw new TelegramError(`Could not reach Telegram: ${e.message}`, 0);
  }
  const body = await res.json().catch(() => ({}));
  if (body.ok) return body.result;
  const retryAfter = body.parameters && body.parameters.retry_after;
  throw new TelegramError(
    body.description || `Telegram ${method} failed (${res.status})`,
    res.status, retryAfter, body.description);
}
async function telegram(method, makeOptions, attempt = 0) {
  try {
    return await telegramRaw(method, makeOptions);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    if ((e.status === 429 || e.retryAfter) && attempt < 5) {
      await sleep(Math.min(60, Number(e.retryAfter) || 2) * 1000 + 250);
      return telegram(method, makeOptions, attempt + 1);
    }
    if ((e.status === 0 || e.status >= 500) && attempt < 3) {
      await sleep(600 * 2 ** attempt);
      return telegram(method, makeOptions, attempt + 1);
    }
    if (e.status === 0) e.status = 502;
    throw e;
  }
}
async function telegramUploadChunk(buffer, filename) {
  const safeName = String(filename).replace(/["\\\r\n]/g, '_');
  const msg = await telegram('sendDocument', () => {
    // Manual multipart stream: header + the chunk buffer itself (no copy)
    // + footer. Recreated on every retry attempt by telegram().
    const boundary = `----cloudin55${crypto.randomBytes(16).toString('hex')}`;
    const header = Buffer.from(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="chat_id"\r\n\r\n' +
      `${CHANNEL_ID}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="document"; filename="${safeName}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n');
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
    return {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(header.length + buffer.length + footer.length),
      },
      body: Readable.from([header, buffer, footer]),
      duplex: 'half',
    };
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
  const res = await undiciFetch(`${TELEGRAM_API_BASE}/file/bot${BOT_TOKEN}/${info.file_path}`,
    { headers, signal, dispatcher: telegramAgent });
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

/* ---------------- Telegram diagnostic (cached 60s) ---------------- */
let diagnosticCache = null; // { at, result, definitiveBroken }
let diagnosticInFlight = null;

async function runDiagnostic() {
  const checkedAt = now();
  if (!telegramConfigured) {
    return {
      definitiveBroken: true,
      result: {
        configured: false, ok: false, bot: null, channel: null,
        botStatus: null, canPost: false,
        message: 'Telegram storage is not configured on the server.',
        hint: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID environment variables on the server, then restart it.',
        checkedAt,
      },
    };
  }
  let bot = null, channel = null, botStatus = null, canPost = false;
  const errors = [];
  const jsonPost = payload => () => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const [meResult, chatResult] = await Promise.allSettled([
    telegramRaw('getMe', () => ({ method: 'GET' })),
    telegramRaw('getChat', jsonPost({ chat_id: CHANNEL_ID })),
  ]);
  if (meResult.status === 'fulfilled' && meResult.value)
    bot = { id: meResult.value.id, username: meResult.value.username || null };
  else if (meResult.status === 'rejected') errors.push(meResult.reason);
  if (chatResult.status === 'fulfilled' && chatResult.value)
    channel = { title: chatResult.value.title || null, type: chatResult.value.type || null };
  else if (chatResult.status === 'rejected') errors.push(chatResult.reason);

  if (bot && channel) {
    try {
      const member = await telegramRaw('getChatMember',
        jsonPost({ chat_id: CHANNEL_ID, user_id: bot.id }));
      botStatus = (member && member.status) || null;
      canPost = botStatus === 'creator' || botStatus === 'administrator' ||
        (botStatus === 'member' && member && member.can_post_messages === true);
      if (!canPost) {
        const kind = (botStatus === 'left' || botStatus === 'kicked') ? 'blocked' : 'not-admin';
        const err = new TelegramError(
          `Bot status in the channel is "${botStatus || 'unknown'}" and it cannot post messages.`, 403);
        err.kindOverride = kind;
        errors.push(err);
      }
    } catch (e) {
      errors.push(e);
    }
  }
  const kindOf = err => err.kindOverride || telegramErrorKind(err);
  const definitiveBroken = errors.some(err => DEFINITIVE_KINDS.has(kindOf(err)));
  const ok = Boolean(bot && channel && canPost && !errors.length);
  let message, hint = null;
  if (ok) {
    message = 'Telegram storage is working. The bot can post to the channel.';
  } else {
    const first = errors[0];
    message = first
      ? `Telegram storage is not working: ${first.message}`
      : 'Telegram storage is not working.';
    if (first) hint = hintForKind(kindOf(first), first.retryAfter);
    if (!hint)
      hint = 'Telegram could not be reached or returned a temporary error. Check the server connection and try again in a moment.';
  }
  return {
    definitiveBroken,
    result: {
      configured: true, ok, bot, channel, botStatus, canPost,
      message, hint, checkedAt,
    },
  };
}
function getDiagnostic(refresh = false) {
  if (!refresh && diagnosticCache && Date.now() - diagnosticCache.at < DIAGNOSTIC_TTL_MS)
    return Promise.resolve(diagnosticCache);
  if (diagnosticInFlight) return diagnosticInFlight;
  diagnosticInFlight = (async () => {
    try {
      const diag = await runDiagnostic();
      diagnosticCache = { at: Date.now(), ...diag };
    } catch (e) {
      // Unexpected diagnostic failure is treated as transient: uploads may proceed.
      diagnosticCache = {
        at: Date.now(),
        definitiveBroken: false,
        result: {
          configured: telegramConfigured, ok: false, bot: null, channel: null,
          botStatus: null, canPost: false,
          message: `Could not verify Telegram storage: ${e.message}`,
          hint: 'Telegram could not be reached or returned a temporary error. Try again in a moment.',
          checkedAt: now(),
        },
      };
    } finally {
      diagnosticInFlight = null;
    }
    return diagnosticCache;
  })();
  return diagnosticInFlight;
}
function refreshDiagnosticInBackground() {
  if (!diagnosticInFlight) getDiagnostic(true).catch(() => {});
}
function requireTelegram(res) {
  if (telegramConfigured) return true;
  res.status(503).json({
    error: 'Server is not configured for storage yet. The owner must set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID environment variables (see README), then restart the server.',
    hint: 'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID environment variables on the server, then restart it.',
  });
  return false;
}
/*
 * Fail-fast gate for uploads. Uses the cached diagnostic when warm (no added
 * latency); a stale cache is refreshed in the background, but a definitively
 * broken cached result still blocks this attempt. A transient diagnostic
 * failure (network/5xx) lets the upload attempt proceed.
 */
async function telegramReadyForUpload(res) {
  if (!requireTelegram(res)) return false;
  let diag = diagnosticCache;
  if (diag) {
    if (Date.now() - diag.at >= DIAGNOSTIC_TTL_MS) refreshDiagnosticInBackground();
  } else {
    diag = await getDiagnostic(false);
  }
  if (diag.definitiveBroken) {
    res.status(503).json({ error: diag.result.message, hint: diag.result.hint });
    return false;
  }
  return true;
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
// options: { logDownload: bool, shared: bool }
async function streamFile(req, res, file, disposition, options = {}) {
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

  if (req.method !== 'HEAD') {
    file.lastAccessedAt = now();
    saveDb();
    // Log one download event per transfer, not per Range request.
    if (options.logDownload && (!range || range.start === 0))
      logActivity(file.ownerId, 'download',
        options.shared ? `Shared file downloaded: ${file.name}` : `Downloaded ${file.name}`,
        file.name);
  }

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
    if (!res.headersSent) {
      const body = { error: e.message || 'Download failed.' };
      const hint = telegramHint(e);
      if (hint) body.hint = hint;
      res.status(502).json(body);
    } else if (!res.destroyed) res.destroy(e);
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
app.use(compression({
  filter(req, res) {
    // Never compress file download/preview/share streams (already-compressed
    // media, and Range/Content-Length must stay exact).
    if (/^\/(api\/files\/[^/]+\/(download|preview)|s\/)/.test(req.path)) return false;
    return compression.filter(req, res);
  },
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(res, filePath) {
    const url = (res.req && res.req.url) || '';
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.(css|js)$/.test(filePath) && /[?&]v=/.test(url)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.(css|js)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
}));

app.get('/api/health', (req, res) => res.json({
  ok: true, app: 'cloudin55', telegramConfigured,
  chunkSizeBytes: CHUNK_SIZE, maxFileSizeBytes: MAX_FILE_SIZE,
  maxUploadBytes: MAX_FILE_SIZE, quotaBytes: QUOTA, time: now(),
}));
app.get('/api/health/telegram', requireAuth, asyncHandler(async (req, res) => {
  const diag = await getDiagnostic(req.query.refresh === '1');
  res.json(diag.result);
}));

/* auth */
app.post('/api/auth/signup', asyncHandler(async (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 6)
    return res.status(400).json({ error: 'Enter your name, a valid email, and a password of at least 6 characters.' });
  if (db.users.some(u => u.email === email))
    return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  const passwordHash = await hashPassword(password);
  if (db.users.some(u => u.email === email))
    return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  const user = { id: id(), name, email, passwordHash, createdAt: now() };
  db.users.push(user); saveDb();
  createSession(req, res, user.id);
  res.status(201).json({ user: publicUser(user) });
}));
app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const user = db.users.find(u => u.email === email);
  if (!user || !(await verifyPassword(String((req.body || {}).password || ''), user.passwordHash)))
    return res.status(401).json({ error: 'Incorrect email or password.' });
  createSession(req, res, user.id);
  res.json({ user: publicUser(user) });
}));
app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req).cloudin55_session;
  db.sessions = db.sessions.filter(s => s.token !== token); saveDb();
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  res.json({ ok: true });
});
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));
app.patch('/api/auth/me', requireAuth, (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Name cannot be empty.' });
  req.user.name = name; saveDb();
  logActivity(req.user.id, 'profile', 'Updated profile name');
  res.json({ user: publicUser(req.user) });
});
app.post('/api/auth/change-password', requireAuth, asyncHandler(async (req, res) => {
  const currentPassword = String((req.body || {}).currentPassword || '');
  const newPassword = String((req.body || {}).newPassword || '');
  if (newPassword.length < 6)
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  if (!(await verifyPassword(currentPassword, req.user.passwordHash)))
    return res.status(401).json({ error: 'Current password is incorrect.' });
  req.user.passwordHash = await hashPassword(newPassword);
  // Invalidate every other session; the current one stays logged in.
  const currentToken = parseCookies(req).cloudin55_session;
  db.sessions = db.sessions.filter(s => s.userId !== req.user.id || s.token === currentToken);
  saveDb();
  logActivity(req.user.id, 'password-change', 'Changed account password');
  res.json({ ok: true });
}));
app.delete('/api/auth/me', requireAuth, asyncHandler(async (req, res) => {
  const password = String((req.body || {}).password || '');
  if (!(await verifyPassword(password, req.user.passwordHash)))
    return res.status(401).json({ error: 'Password is incorrect. Account was not deleted.' });
  const userId = req.user.id;
  const files = db.files.filter(f => f.ownerId === userId);
  const uploads = db.uploads.filter(u => u.ownerId === userId);
  db.users = db.users.filter(u => u.id !== userId);
  db.sessions = db.sessions.filter(s => s.userId !== userId);
  db.folders = db.folders.filter(f => f.ownerId !== userId);
  db.files = db.files.filter(f => f.ownerId !== userId);
  db.uploads = db.uploads.filter(u => u.ownerId !== userId);
  db.activity = db.activity.filter(a => a.userId !== userId);
  saveDb();
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  // Best-effort Telegram cleanup before responding.
  for (const file of files) await deleteFileFromTelegram(file);
  for (const upload of uploads)
    for (const chunk of Object.values(upload.chunks || {}))
      await telegramDelete(chunk.telegramMessageId);
  res.json({ ok: true, deleted: true });
}));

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
    id: f.id, name: f.name, size: f.size, mime: f.mime, folderId: f.folderId || null,
    trashed: Boolean(f.trashed), shared: Boolean(f.shareToken), shareToken: f.shareToken || null,
    starred: Boolean(f.starred),
    lastAccessedAt: f.lastAccessedAt || null,
    shareExpiresAt: f.shareExpiresAt || null,
    chunkCount: chunks.length, createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}
function folderView(f) {
  return { id: f.id, name: f.name, parentId: f.parentId || null, createdAt: f.createdAt };
}
function findMyFile(req, res) {
  const file = db.files.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!file) res.status(404).json({ error: 'File not found.' });
  return file;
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

/* activity */
app.get('/api/activity', requireAuth, (req, res) => {
  let limit = Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1) limit = 50;
  limit = Math.min(limit, ACTIVITY_CAP_PER_USER);
  const activity = db.activity
    .filter(a => a.userId === req.user.id)
    .slice(-limit)
    .reverse()
    .map(a => {
      const view = { id: a.id, userId: a.userId, type: a.type, message: a.message, createdAt: a.createdAt };
      if (a.fileName) view.fileName = a.fileName;
      return view;
    });
  res.json({ activity });
});

/* stats */
function typeCategory(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || m === 'application/pdf' || m === 'application/rtf' ||
      m === 'application/msword' || m === 'application/vnd.ms-excel' ||
      m === 'application/vnd.ms-powerpoint' ||
      m.startsWith('application/vnd.openxmlformats-officedocument') ||
      m.startsWith('application/vnd.oasis.opendocument') ||
      m === 'application/json' || m === 'application/epub+zip')
    return 'document';
  return 'other';
}
app.get('/api/stats', requireAuth, (req, res) => {
  const files = myFiles(req.user.id);
  const active = files.filter(f => !f.trashed);
  const byType = {
    image: { count: 0, bytes: 0 }, video: { count: 0, bytes: 0 },
    audio: { count: 0, bytes: 0 }, document: { count: 0, bytes: 0 },
    other: { count: 0, bytes: 0 },
  };
  for (const f of active) {
    const bucket = byType[typeCategory(f.mime)];
    bucket.count += 1;
    bucket.bytes += f.size || 0;
  }
  res.json({
    usedBytes: usedBytes(req.user.id),
    trashBytes: files.filter(f => f.trashed).reduce((s, f) => s + (f.size || 0), 0),
    pendingBytes: pendingBytes(req.user.id),
    quotaBytes: QUOTA,
    fileCount: active.length,
    trashCount: files.filter(f => f.trashed).length,
    folderCount: myFolders(req.user.id).length,
    starredCount: active.filter(f => f.starred).length,
    sharedCount: active.filter(f => f.shareToken).length,
    byType,
    telegramConfigured, chunkSizeBytes: CHUNK_SIZE,
    maxFileSizeBytes: MAX_FILE_SIZE, maxUploadBytes: MAX_FILE_SIZE,
  });
});

/* folders (virtual, nestable) */
function siblingNameTaken(userId, parentId, name, excludeId) {
  return myFolders(userId).some(f =>
    f.id !== excludeId &&
    (f.parentId || null) === (parentId || null) &&
    f.name.toLowerCase() === name.toLowerCase());
}
function folderCreatesCycle(userId, folderId, parentId) {
  const byId = new Map(myFolders(userId).map(f => [f.id, f]));
  const seen = new Set();
  let current = parentId ? byId.get(parentId) : null;
  while (current) {
    if (current.id === folderId) return true;
    if (seen.has(current.id)) return true; // pre-existing loop in data
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  return false;
}
app.get('/api/folders', requireAuth, (req, res) =>
  res.json({
    folders: myFolders(req.user.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(folderView),
  }));
app.post('/api/folders', requireAuth, (req, res) => {
  const body = req.body || {};
  if (!String(body.name || '').trim())
    return res.status(400).json({ error: 'Folder name is required.' });
  const name = cleanDisplayName(body.name);
  const parentId = body.parentId || null;
  if (parentId && !myFolders(req.user.id).some(f => f.id === parentId))
    return res.status(400).json({ error: 'Parent folder not found.' });
  if (siblingNameTaken(req.user.id, parentId, name, null))
    return res.status(409).json({ error: 'A folder with this name already exists here.' });
  const folder = { id: id(), ownerId: req.user.id, name, parentId, createdAt: now() };
  db.folders.push(folder); saveDb();
  logActivity(req.user.id, 'folder-create', `Created folder ${name}`);
  res.status(201).json({ folder: folderView(folder) });
});
app.patch('/api/folders/:id', requireAuth, (req, res) => {
  const folder = db.folders.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found.' });
  const body = req.body || {};
  const hasName = 'name' in body;
  const hasParent = 'parentId' in body;
  if (!hasName && !hasParent)
    return res.status(400).json({ error: 'Provide a name and/or parentId to update.' });
  let name = folder.name;
  if (hasName) {
    if (!String(body.name || '').trim())
      return res.status(400).json({ error: 'Folder name is required.' });
    name = cleanDisplayName(body.name);
  }
  let parentId = folder.parentId || null;
  if (hasParent) {
    parentId = body.parentId || null;
    if (parentId && !myFolders(req.user.id).some(f => f.id === parentId))
      return res.status(400).json({ error: 'Parent folder not found.' });
    if (parentId && folderCreatesCycle(req.user.id, folder.id, parentId))
      return res.status(400).json({ error: 'A folder cannot be moved inside itself or one of its subfolders.' });
  }
  if (siblingNameTaken(req.user.id, parentId, name, folder.id))
    return res.status(409).json({ error: 'A folder with this name already exists here.' });
  const moved = parentId !== (folder.parentId || null);
  const renamed = name !== folder.name;
  folder.name = name;
  folder.parentId = parentId;
  saveDb();
  if (moved) logActivity(req.user.id, 'folder-move', `Moved folder ${name}`);
  else if (renamed) logActivity(req.user.id, 'folder-rename', `Renamed folder to ${name}`);
  res.json({ folder: folderView(folder) });
});
app.delete('/api/folders/:id', requireAuth, (req, res) => {
  const folder = db.folders.find(f => f.id === req.params.id && f.ownerId === req.user.id);
  if (!folder) return res.status(404).json({ error: 'Folder not found.' });
  const targetParentId = folder.parentId || null;
  db.folders = db.folders.filter(f => f.id !== folder.id);
  for (const child of myFolders(req.user.id))
    if ((child.parentId || null) === folder.id) child.parentId = targetParentId;
  for (const file of myFiles(req.user.id))
    if (file.folderId === folder.id) file.folderId = targetParentId;
  saveDb();
  logActivity(req.user.id, 'folder-delete', `Deleted folder ${folder.name}`);
  res.json({
    ok: true,
    note: targetParentId
      ? 'Folder deleted. Its subfolders and files were moved to the parent folder.'
      : 'Folder deleted. Its subfolders and files were moved to All files.',
  });
});

/* files: list with search / sort / filter / view */
app.get('/api/files', requireAuth, (req, res) => {
  const view = String(req.query.view || 'all');
  if (!['all', 'recent', 'starred', 'shared'].includes(view))
    return res.status(400).json({ error: 'Invalid view. Use all, recent, starred or shared.' });
  let files = myFiles(req.user.id);
  const trash = req.query.trash === '1';
  if (trash) {
    // Trash wins over view.
    files = files.filter(f => Boolean(f.trashed));
  } else {
    files = files.filter(f => !f.trashed);
    if (view === 'starred') files = files.filter(f => Boolean(f.starred));
    else if (view === 'shared') files = files.filter(f => Boolean(f.shareToken));
  }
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
  if (view === 'recent' && !trash) {
    files.sort((a, b) =>
      String(b.lastAccessedAt || b.updatedAt || b.createdAt || '')
        .localeCompare(String(a.lastAccessedAt || a.updatedAt || a.createdAt || '')));
  } else {
    const sort = String(req.query.sort || 'date-desc');
    const by = {
      'name-asc': (a, b) => a.name.localeCompare(b.name),
      'name-desc': (a, b) => b.name.localeCompare(a.name),
      'date-desc': (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
      'date-asc': (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)),
      'size-desc': (a, b) => b.size - a.size,
      'size-asc': (a, b) => a.size - b.size,
    };
    files.sort(by[sort] || by['date-desc']);
  }
  res.json({ files: files.map(fileView) });
});

/* ---------------- chunked uploads ---------------- */
app.post('/api/uploads/init', requireAuth, asyncHandler(async (req, res) => {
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
  // Fail fast when Telegram is definitively broken (cached diagnostic).
  if (!(await telegramReadyForUpload(res))) return;
  const name = uniqueFileName(req.user.id, folderId, cleanDisplayName(body.name));
  const mime = String(body.mime || 'application/octet-stream').slice(0, 128) || 'application/octet-stream';
  const totalChunks = size === 0 ? 0 : Math.ceil(size / CHUNK_SIZE);
  const upload = {
    id: id(), ownerId: req.user.id, name, size, mime, folderId,
    chunkSize: CHUNK_SIZE, totalChunks, chunks: {}, createdAt: now(),
  };
  db.uploads.push(upload); saveDb();
  res.status(201).json({ uploadId: upload.id, name, chunkSize: CHUNK_SIZE, totalChunks });
}));

function findMyUpload(req, res) {
  const upload = db.uploads.find(u => u.id === req.params.id && u.ownerId === req.user.id);
  if (!upload) res.status(404).json({ error: 'Upload session not found. Please start the upload again.' });
  return upload;
}
app.get('/api/uploads/:id', requireAuth, (req, res) => {
  const upload = findMyUpload(req, res); if (!upload) return;
  res.json({
    uploadId: upload.id, name: upload.name, size: upload.size,
    mime: upload.mime, folderId: upload.folderId || null,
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
      if (!(await telegramReadyForUpload(res))) return;
      const tg = await telegramUploadChunk(req.file.buffer,
        telegramChunkName(upload.name, index, upload.totalChunks));
      // Concurrent chunk POSTs for the same upload: re-fetch the record
      // after the await so we mutate the live object (and notice if the
      // upload was cancelled/completed/deleted mid-flight).
      const fresh = db.uploads.find(u => u.id === upload.id && u.ownerId === req.user.id);
      if (!fresh) {
        telegramDelete(tg.telegramMessageId).catch(() => {});
        return res.status(404).json({ error: 'Upload session not found. Please start the upload again.' });
      }
      if (!fresh.chunks || typeof fresh.chunks !== 'object') fresh.chunks = {};
      const previous = fresh.chunks[index];
      fresh.chunks[index] = { index, size: req.file.size, ...tg };
      saveDb();
      if (previous && previous.telegramMessageId !== tg.telegramMessageId)
        telegramDelete(previous.telegramMessageId).catch(() => {});
      res.json({ ok: true, index, receivedChunks: Object.keys(fresh.chunks).length, totalChunks: fresh.totalChunks });
    } catch (e) {
      if (isDefinitiveTelegramError(e)) refreshDiagnosticInBackground();
      sendTelegramError(res, e, 'Chunk upload failed. Please retry.');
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
    trashed: false, shareToken: null, shareExpiresAt: null,
    starred: false, lastAccessedAt: null, chunks,
    createdAt: now(), updatedAt: now(),
  };
  db.files.push(record);
  db.uploads = db.uploads.filter(u => u.id !== upload.id);
  saveDb();
  logActivity(req.user.id, 'upload', `Uploaded ${record.name}`, record.name);
  res.status(201).json({ file: fileView(record) });
});
app.delete('/api/uploads/:id', requireAuth, asyncHandler(async (req, res) => {
  const upload = findMyUpload(req, res); if (!upload) return;
  db.uploads = db.uploads.filter(u => u.id !== upload.id); saveDb();
  for (const chunk of Object.values(upload.chunks || {}))
    await telegramDelete(chunk.telegramMessageId);
  res.json({ ok: true, cancelled: true });
}));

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
    try {
      if (!req.files || !req.files.length)
        return res.status(400).json({ error: 'No files were received.' });
      const incoming = req.files.reduce((s, f) => s + f.size, 0);
      if (usedBytes(req.user.id) + pendingBytes(req.user.id) + incoming > QUOTA)
        return res.status(413).json({ error: 'Storage quota exceeded. Delete some files or empty the trash first.' });
      if (!(await telegramReadyForUpload(res))) return;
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
            folderId, trashed: false, shareToken: null, shareExpiresAt: null,
            starred: false, lastAccessedAt: null, chunks,
            createdAt: now(), updatedAt: now(),
          };
          db.files.push(record); saved.push(fileView(record));
          logActivity(req.user.id, 'upload', `Uploaded ${record.name}`, record.name);
        } catch (e) {
          for (const chunk of chunks) await telegramDelete(chunk.telegramMessageId);
          const failure = { name: file.originalname, error: e.message };
          const hint = telegramHint(e);
          if (hint) failure.hint = hint;
          failed.push(failure);
        }
      }
      saveDb();
      res.status(saved.length ? 201 : 502).json({ files: saved, failed });
    } catch (e) {
      if (!res.headersSent) sendTelegramError(res, e, 'Upload failed. Please retry.');
    }
  });
});

/* bulk file actions */
app.post('/api/files/bulk', requireAuth, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const ids = body.ids;
  const action = body.action;
  if (!Array.isArray(ids) || ids.some(x => typeof x !== 'string'))
    return res.status(400).json({ error: 'ids must be an array of file ids.' });
  if (ids.length > 1000)
    return res.status(400).json({ error: 'Too many files in one bulk action (max 1000).' });
  if (!['trash', 'restore', 'delete', 'star', 'unstar', 'move'].includes(action))
    return res.status(400).json({ error: 'Invalid action. Use trash, restore, delete, star, unstar or move.' });
  let folderId = null;
  if (action === 'move') {
    if (!('folderId' in body))
      return res.status(400).json({ error: 'folderId is required for move (use null for All files).' });
    folderId = body.folderId || null;
    if (folderId && !myFolders(req.user.id).some(f => f.id === folderId))
      return res.status(400).json({ error: 'Folder not found.' });
  }
  const wanted = new Set(ids);
  const targets = myFiles(req.user.id).filter(f => wanted.has(f.id));
  const updated = [];
  const deletedIds = [];
  if (action === 'delete') {
    const targetIds = new Set(targets.map(f => f.id));
    db.files = db.files.filter(f => !targetIds.has(f.id));
    saveDb();
    for (const file of targets) {
      await deleteFileFromTelegram(file);
      deletedIds.push(file.id);
      logActivity(req.user.id, 'delete', `Deleted ${file.name}`, file.name);
    }
  } else {
    for (const file of targets) {
      if (action === 'trash') {
        file.trashed = true;
        logActivity(req.user.id, 'trash', `Moved ${file.name} to trash`, file.name);
      } else if (action === 'restore') {
        file.trashed = false;
        logActivity(req.user.id, 'restore', `Restored ${file.name}`, file.name);
      } else if (action === 'star') {
        file.starred = true;
        logActivity(req.user.id, 'star', `Starred ${file.name}`, file.name);
      } else if (action === 'unstar') {
        file.starred = false;
        logActivity(req.user.id, 'unstar', `Unstarred ${file.name}`, file.name);
      } else if (action === 'move') {
        file.folderId = folderId;
        logActivity(req.user.id, 'move', `Moved ${file.name}`, file.name);
      }
      file.updatedAt = now();
      updated.push(fileView(file));
    }
    saveDb();
  }
  res.json({ ok: true, updated, deletedIds });
}));

/* file actions */
app.patch('/api/files/:id', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  const body = req.body || {};
  if ('starred' in body && typeof body.starred !== 'boolean')
    return res.status(400).json({ error: 'starred must be true or false.' });
  const before = { trashed: Boolean(file.trashed), starred: Boolean(file.starred), name: file.name, folderId: file.folderId || null };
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
  if (typeof body.starred === 'boolean') file.starred = body.starred;
  file.updatedAt = now(); saveDb();
  if (Boolean(file.trashed) !== before.trashed)
    logActivity(req.user.id, file.trashed ? 'trash' : 'restore',
      file.trashed ? `Moved ${file.name} to trash` : `Restored ${file.name}`, file.name);
  if (Boolean(file.starred) !== before.starred)
    logActivity(req.user.id, file.starred ? 'star' : 'unstar',
      file.starred ? `Starred ${file.name}` : `Unstarred ${file.name}`, file.name);
  if (file.name !== before.name)
    logActivity(req.user.id, 'rename', `Renamed ${before.name} to ${file.name}`, file.name);
  else if ((file.folderId || null) !== before.folderId)
    logActivity(req.user.id, 'move', `Moved ${file.name}`, file.name);
  res.json({ file: fileView(file) });
});
app.delete('/api/files/:id', requireAuth, asyncHandler(async (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  if (!file.trashed && req.query.permanent !== '1') {
    file.trashed = true; file.updatedAt = now(); saveDb();
    logActivity(req.user.id, 'trash', `Moved ${file.name} to trash`, file.name);
    return res.json({ ok: true, trashed: true });
  }
  db.files = db.files.filter(f => f.id !== file.id); saveDb();
  await deleteFileFromTelegram(file);
  logActivity(req.user.id, 'delete', `Deleted ${file.name}`, file.name);
  res.json({ ok: true, deleted: true });
}));
app.post('/api/trash/empty', requireAuth, asyncHandler(async (req, res) => {
  const trashed = myFiles(req.user.id).filter(f => f.trashed);
  db.files = db.files.filter(f => !(f.ownerId === req.user.id && f.trashed)); saveDb();
  for (const f of trashed) await deleteFileFromTelegram(f);
  if (trashed.length)
    logActivity(req.user.id, 'delete', `Emptied trash (${trashed.length} file${trashed.length === 1 ? '' : 's'} deleted)`);
  res.json({ ok: true, deleted: trashed.length });
}));

/* download & preview */
app.get('/api/files/:id/download', requireAuth, (req, res) => {
  const file = findMyFile(req, res);
  if (file) streamFile(req, res, file, 'attachment', { logDownload: true });
});
app.get('/api/files/:id/preview', requireAuth, (req, res) => {
  const file = findMyFile(req, res);
  if (file) streamFile(req, res, file, 'inline', { logDownload: false });
});

/* share links */
app.post('/api/files/:id/share', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  const body = req.body || {};
  if ('expiresInHours' in body) {
    const expiresInHours = body.expiresInHours;
    if (![null, 24, 168, 720].includes(expiresInHours))
      return res.status(400).json({ error: 'expiresInHours must be null, 24, 168 or 720.' });
    file.shareExpiresAt = expiresInHours === null
      ? null
      : new Date(Date.now() + expiresInHours * 3600 * 1000).toISOString();
  }
  if (!file.shareToken) file.shareToken = crypto.randomBytes(18).toString('hex');
  saveDb();
  logActivity(req.user.id, 'share', `Shared ${file.name}`, file.name);
  res.json({
    shareToken: file.shareToken,
    url: `/s/${file.shareToken}`,
    shareExpiresAt: file.shareExpiresAt || null,
  });
});
app.delete('/api/files/:id/share', requireAuth, (req, res) => {
  const file = findMyFile(req, res); if (!file) return;
  const hadShare = Boolean(file.shareToken);
  file.shareToken = null;
  file.shareExpiresAt = null;
  saveDb();
  if (hadShare) logActivity(req.user.id, 'unshare', `Stopped sharing ${file.name}`, file.name);
  res.json({ ok: true });
});
app.get('/s/:token', (req, res) => {
  const file = db.files.find(f => f.shareToken && f.shareToken === req.params.token);
  if (!file) return res.status(404).send('This share link is invalid or has been revoked.');
  if (file.shareExpiresAt && new Date(file.shareExpiresAt).getTime() <= Date.now())
    return res.status(410).send('This share link has expired. Ask the owner to create a new share link.');
  if (file.trashed) return res.status(404).send('This share link is invalid or has been revoked.');
  streamFile(req, res, file, 'attachment', { logDownload: true, shared: true });
});

/* SPA fallback + errors */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.setHeader('Cache-Control', 'no-cache');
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
