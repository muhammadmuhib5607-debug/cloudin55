'use strict';
/* Cloudin55 frontend — parallel resumable chunked uploads, instant optimistic UI */
const CONFIG = {
  chunkConcurrency: 3,      // chunks uploaded in parallel per file
  fileConcurrency: 2,       // files uploaded in parallel from the queue
  chunkRetries: 4,          // retries per chunk (network / 429 / 5xx)
  retryBaseMs: 800,         // exponential backoff base, plus jitter
  cacheTtlMs: 15000,        // file-list cache lifetime per view
  searchDebounceMs: 200,
  resumeStorageKey: 'cloudin55_uploads_v1',
  resumeMaxAgeMs: 7 * 24 * 3600 * 1000,
};
const $ = s => document.querySelector(s);
const state = {
  user: null, view: 'all', folderId: null, folders: [], files: [], stats: null,
  search: '', sort: localStorage.getItem('cloudin55_sort') || 'date-desc',
  layout: localStorage.getItem('cloudin55_layout') || 'grid',
  density: localStorage.getItem('cloudin55_density') || 'comfortable',
  authMode: 'login', promptResolve: null, confirmResolve: null,
  shareFile: null, previewFile: null, detailsFile: null,
  uploads: [], activeUploads: 0, firstLoad: true,
  selected: new Set(), lastSelectedIndex: -1,
  expandedFolders: new Set(JSON.parse(localStorage.getItem('cloudin55_expanded') || '[]')),
  listCache: new Map(), activityCache: null, health: null,
  filesRequestSeq: 0,
};
const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

/* ---------------- utils ---------------- */
function toast(msg, type = 'success', ms = 3800, hint = '') {
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' toast-error' : '');
  el.innerHTML = `${icon(type === 'error' ? 'alert' : 'check')}<span class="toast-body"><span></span>${
    hint ? '<small class="toast-hint"></small>' : ''}</span>`;
  el.querySelector('.toast-body > span').textContent = msg;
  if (hint) el.querySelector('.toast-hint').textContent = hint;
  $('#toastStack').appendChild(el);
  setTimeout(() => { el.classList.add('leaving'); setTimeout(() => el.remove(), 320); }, ms);
}
const toastError = (e, fallback = 'Something went wrong') =>
  toast((e && e.message) || fallback, 'error', 5600, (e && e.hint) || '');

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  } catch {
    const err = new Error('Network error — could not reach the server.');
    err.hint = 'Check your connection and try again.';
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    if (body.hint) err.hint = body.hint;
    throw err;
  }
  return body;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}
function fmtSpeed(bps) { return bps > 0 ? `${fmtSize(bps)}/s` : '—'; }
function fmtEta(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.ceil(seconds % 60)}s left`;
  return `${Math.floor(seconds / 3600)}h ${Math.ceil((seconds % 3600) / 60)}m left`;
}
const fmtDate = iso => iso ? new Date(iso).toLocaleDateString(undefined,
  { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const fmtDateTime = iso => iso ? new Date(iso).toLocaleString(undefined,
  { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
function fmtRelative(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return fmtDate(iso);
}
function fileType(file) {
  const mime = file.mime || '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf';
  if (/zip|rar|7z|tar|gzip|compressed/.test(mime) || /\.(zip|rar|7z|tar|gz|bz2|xz)$/i.test(file.name)) return 'archive';
  if (mime.startsWith('text/') || /word|document|sheet|excel|presentation|powerpoint|csv|json/.test(mime)
      || /\.(txt|md|docx?|xlsx?|pptx?|csv|json)$/i.test(file.name)) return 'doc';
  return 'other';
}
const typeIcon = { image: 'image', video: 'video', audio: 'audio', pdf: 'doc', archive: 'archive', doc: 'doc', other: 'file' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const folderById = id => state.folders.find(f => f.id === id) || null;
function folderPath(id) {
  const path = [];
  let cur = folderById(id);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) { seen.add(cur.id); path.unshift(cur); cur = folderById(cur.parentId); }
  return path;
}
function descendantFolderIds(id) {
  const out = new Set();
  const walk = parentId => {
    for (const f of state.folders) if ((f.parentId || null) === parentId && !out.has(f.id)) {
      out.add(f.id); walk(f.id);
    }
  };
  walk(id);
  return out;
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback below */ }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}
function downloadFile(file) {
  const a = document.createElement('a');
  a.href = `/api/files/${file.id}/download`;
  a.download = file.name || '';
  document.body.appendChild(a); a.click(); a.remove();
}

/* ---------------- theme / layout / density ---------------- */
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('cloudin55_theme', next);
}
['#themeBtn', '#authThemeBtn', '#mobileThemeBtn'].forEach(sel => {
  const el = $(sel); if (el) el.onclick = toggleTheme;
});
function setLayout(layout) {
  state.layout = layout;
  localStorage.setItem('cloudin55_layout', layout);
  $('#gridBtn').classList.toggle('active', layout === 'grid');
  $('#listBtn').classList.toggle('active', layout === 'list');
  $('#gridBtn').setAttribute('aria-pressed', layout === 'grid');
  $('#listBtn').setAttribute('aria-pressed', layout === 'list');
  if (state.user) renderFiles();
}
function setDensity(density) {
  state.density = density;
  localStorage.setItem('cloudin55_density', density);
  document.documentElement.dataset.density = density;
  $('#densityBtn').classList.toggle('active', density === 'compact');
  $('#densityBtn').setAttribute('aria-pressed', density === 'compact');
  $('#densityBtn').title = density === 'compact'
    ? 'Comfortable density' : 'Compact density';
}
$('#gridBtn').onclick = () => setLayout('grid');
$('#listBtn').onclick = () => setLayout('list');
$('#densityBtn').onclick = () =>
  setDensity(state.density === 'compact' ? 'comfortable' : 'compact');

/* ---------------- auth ---------------- */
function setAuthMode(mode) {
  state.authMode = mode;
  $('#tabLogin').classList.toggle('active', mode === 'login');
  $('#tabSignup').classList.toggle('active', mode === 'signup');
  $('#tabLogin').setAttribute('aria-selected', mode === 'login');
  $('#tabSignup').setAttribute('aria-selected', mode === 'signup');
  document.querySelector('.auth-tabs').classList.toggle('signup', mode === 'signup');
  $('#nameField').classList.toggle('hidden', mode === 'login');
  $('#authTitle').textContent = mode === 'login' ? 'Welcome back' : 'Create your cloud';
  $('#authSub').textContent = mode === 'login'
    ? 'Log in to access your cloud storage.'
    : 'Free account, your own private storage space.';
  $('#authSubmitText').textContent = mode === 'login' ? 'Log in' : 'Create account';
  $('#authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#authError').classList.add('hidden');
}
$('#tabLogin').onclick = () => setAuthMode('login');
$('#tabSignup').onclick = () => setAuthMode('signup');
$('#authForm').onsubmit = async e => {
  e.preventDefault();
  const err = $('#authError'); err.classList.add('hidden');
  const btn = $('#authSubmit'); btn.disabled = true;
  $('#authSubmitText').textContent = 'Please wait…';
  try {
    const payload = { name: $('#authName').value, email: $('#authEmail').value, password: $('#authPassword').value };
    if (!payload.email || !payload.password || (state.authMode === 'signup' && !payload.name.trim()))
      throw new Error('Please fill in all fields.');
    const { user } = await api(`/api/auth/${state.authMode}`,
      { method: 'POST', body: JSON.stringify(payload) });
    enterApp(user);
  } catch (ex) {
    err.textContent = ex.message + (ex.hint ? ` ${ex.hint}` : '');
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    $('#authSubmitText').textContent = state.authMode === 'login' ? 'Log in' : 'Create account';
  }
};
async function logout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
}
$('#logoutBtn').onclick = logout;

function applyUser(user) {
  state.user = user;
  $('#userName').textContent = user.name;
  $('#userEmail').textContent = user.email;
  $('#userAvatar').textContent = (user.name || '?')[0].toUpperCase();
  $('#settingsName').textContent = user.name;
  $('#settingsEmail').textContent = user.email;
  $('#settingsAvatar').textContent = (user.name || '?')[0].toUpperCase();
  $('#profileName').value = user.name || '';
}
function enterApp(user, prefetched = null) {
  applyUser(user);
  $('#authScreen').classList.add('hidden');
  $('#appScreen').classList.remove('hidden');
  if (state.firstLoad) showSkeletons();
  // Everything loads in parallel — no waterfalls, skeleton only on first load.
  const jobs = [];
  if (prefetched && prefetched.stats) applyStats(prefetched.stats); else jobs.push(loadStats());
  if (prefetched && prefetched.folders) { state.folders = prefetched.folders; renderFolders(); }
  else jobs.push(loadFolders());
  if (prefetched && prefetched.files) {
    state.files = prefetched.files; cacheCurrentList(); hideSkeletons(); renderFiles();
  } else jobs.push(loadFiles({ force: true }));
  if (prefetched && prefetched.health) applyHealth(prefetched.health);
  else jobs.push(checkHealth());
  Promise.allSettled(jobs).then(() => { state.firstLoad = false; hideSkeletons(); });
}
function showSkeletons() {
  const grid = $('#skeletonGrid');
  grid.innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton-card"></div>').join('');
  grid.classList.remove('hidden');
  $('#fileGrid').classList.add('hidden');
}
function hideSkeletons() {
  $('#skeletonGrid').classList.add('hidden');
  $('#fileGrid').classList.remove('hidden');
}

/* ---------------- data: stats / health / folders / files ---------------- */
const viewType = { all: 'all', recent: 'all', starred: 'all', shared: 'all',
  images: 'image', videos: 'video', audio: 'audio', documents: 'document', trash: 'all' };
const viewTitles = { all: 'All files', recent: 'Recent', starred: 'Starred', shared: 'Shared',
  images: 'Images', videos: 'Videos', audio: 'Audio', documents: 'Documents',
  activity: 'Activity', trash: 'Trash' };

async function loadStats() {
  try { applyStats(await api('/api/stats')); } catch { /* stats are non-critical */ }
}
function applyStats(s) {
  state.stats = s;
  const pct = s.quotaBytes ? Math.min(100, (s.usedBytes / s.quotaBytes) * 100) : 0;
  $('#storageText').textContent = `${fmtSize(s.usedBytes)} of ${fmtSize(s.quotaBytes)}`;
  $('#storagePct').textContent = `${pct < 1 && s.usedBytes ? pct.toFixed(1) : Math.round(pct)}%`;
  $('#storageRing').style.strokeDashoffset = String(226.2 * (1 - pct / 100));
  $('#storageMeta').textContent =
    `${s.fileCount} files · ${s.folderCount} folders · ${s.trashCount} in trash`;
  $('#statFiles').textContent = s.fileCount;
  $('#statUsed').textContent = fmtSize(s.usedBytes);
  $('#statStarred').textContent = s.starredCount ?? '—';
  $('#statShared').textContent = s.sharedCount ?? '—';
  const badge = (sel, n) => {
    const el = $(sel); el.textContent = n ?? '';
    el.classList.toggle('hidden', !n);
  };
  badge('#trashBadge', s.trashCount);
  badge('#starredBadge', s.starredCount);
  badge('#sharedBadge', s.sharedCount);
  renderBreakdown(s.byType);
  renderSettingsStats();
}
function renderBreakdown(byType) {
  const wrap = $('#typeBreakdown');
  if (!byType) { wrap.innerHTML = '<p class="muted small">No data yet</p>'; return; }
  const rows = [
    ['image', 'Images', 'image'], ['video', 'Videos', 'video'], ['audio', 'Audio', 'audio'],
    ['document', 'Documents', 'doc'], ['other', 'Other', 'file'],
  ];
  const max = Math.max(1, ...rows.map(([k]) => (byType[k] && byType[k].bytes) || 0));
  wrap.innerHTML = rows.map(([key, label, ic]) => {
    const t = byType[key] || { count: 0, bytes: 0 };
    return `<div class="breakdown-row">
      <span class="breakdown-icon type-${key === 'document' ? 'doc' : key}">${icon(ic)}</span>
      <span class="breakdown-main">
        <span class="breakdown-label"><span>${label}</span>
          <span class="muted">${t.count} · ${fmtSize(t.bytes)}</span></span>
        <span class="breakdown-bar"><span style="width:${Math.round((t.bytes / max) * 100)}%"></span></span>
      </span></div>`;
  }).join('');
}

/* Telegram storage health — banner under the topbar when something is wrong */
async function checkHealth(refresh = false) {
  try {
    applyHealth(await api(`/api/health/telegram${refresh ? '?refresh=1' : ''}`));
  } catch (e) {
    if (e.status === 401) return;
    applyHealth({ ok: false,
      message: e.message || 'Could not check the storage connection.',
      hint: e.hint || 'Uploads may fail until the storage connection is fixed.' });
  }
}
function applyHealth(h) {
  state.health = h;
  const banner = $('#telegramBanner');
  if (!h || h.ok) { banner.classList.add('hidden'); return; }
  $('#telegramBannerTitle').textContent = h.configured === false
    ? 'Storage is not configured yet' : 'Storage connection problem';
  $('#telegramBannerMsg').textContent = h.message ||
    'Uploads will fail until the Telegram storage connection is fixed.';
  $('#telegramBannerHint').textContent = h.hint || '';
  $('#telegramBannerHint').classList.toggle('hidden', !h.hint);
  banner.classList.remove('hidden');
}
$('#telegramRecheckBtn').onclick = async e => {
  const btn = e.currentTarget; btn.disabled = true;
  await checkHealth(true);
  btn.disabled = false;
  if (state.health && state.health.ok) toast('Storage connection is working');
};

async function loadFolders() {
  try {
    const { folders } = await api('/api/folders');
    state.folders = folders;
  } catch (e) { toastError(e); }
  renderFolders();
}
function renderFolders() {
  const list = $('#folderList');
  const roots = state.folders.filter(f => !f.parentId || !folderById(f.parentId));
  if (!state.folders.length) {
    list.innerHTML = '<p class="muted small folder-empty">No folders yet</p>';
    return;
  }
  list.innerHTML = '';
  const renderLevel = (folders, depth) => {
    for (const folder of folders) {
      const children = state.folders.filter(f => f.parentId === folder.id);
      const expanded = state.expandedFolders.has(folder.id);
      const row = document.createElement('div');
      row.className = 'folder-row';
      row.style.paddingLeft = `${depth * 14}px`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-item' + (state.folderId === folder.id ? ' active' : '');
      btn.setAttribute('role', 'treeitem');
      btn.setAttribute('aria-expanded', children.length ? String(expanded) : 'false');
      btn.innerHTML = `
        <span class="folder-toggle ${children.length ? '' : 'invisible'} ${expanded ? 'open' : ''}"
              data-act="toggle" title="${expanded ? 'Collapse' : 'Expand'}">${icon('chevron')}</span>
        ${icon('folder')}<span class="grow">${esc(folder.name)}</span>
        <span class="mini" data-act="add" title="New subfolder" aria-label="New subfolder in ${esc(folder.name)}">${icon('plus')}</span>
        <span class="mini" data-act="menu" title="Folder actions" aria-label="Actions for ${esc(folder.name)}">${icon('dots')}</span>`;
      btn.onclick = e => {
        const actEl = e.target.closest('[data-act]');
        const act = actEl && actEl.dataset.act;
        if (act === 'toggle') { toggleFolderExpanded(folder.id); return; }
        if (act === 'add') { createFolder(folder.id); return; }
        if (act === 'menu') { openFolderMenu(folder, btn); return; }
        openFolder(folder.id);
      };
      btn.oncontextmenu = e => { e.preventDefault(); openFolderMenu(folder, null, e.clientX, e.clientY); };
      row.appendChild(btn);
      list.appendChild(row);
      if (expanded && children.length) renderLevel(children, depth + 1);
    }
  };
  renderLevel(roots, 0);
}
function toggleFolderExpanded(id) {
  state.expandedFolders.has(id) ? state.expandedFolders.delete(id) : state.expandedFolders.add(id);
  localStorage.setItem('cloudin55_expanded', JSON.stringify([...state.expandedFolders]));
  renderFolders();
}
function openFolder(id) {
  state.folderId = id;
  state.view = 'all';
  clearSelection();
  for (const f of folderPath(id)) state.expandedFolders.add(f.id);
  localStorage.setItem('cloudin55_expanded', JSON.stringify([...state.expandedFolders]));
  renderFolders();
  loadFiles();
}
function setView(view) {
  state.view = view;
  state.folderId = null;
  clearSelection();
  renderFolders();
  if (view === 'activity') { syncNav(); loadActivity(); return; }
  loadFiles();
}
document.querySelectorAll('.nav-item, .bottom-item[data-view]').forEach(btn => {
  btn.onclick = () => setView(btn.dataset.view);
});

function filesQuery() {
  const params = new URLSearchParams({ sort: state.sort, type: viewType[state.view] || 'all' });
  if (['recent', 'starred', 'shared'].includes(state.view)) params.set('view', state.view);
  if (state.view === 'trash') params.set('trash', '1');
  if (state.folderId && state.view === 'all') params.set('folderId', state.folderId);
  if (state.search) params.set('q', state.search);
  return params;
}
const listCacheKey = () =>
  [state.view, state.folderId || '', state.search, state.sort].join('|');
function cacheCurrentList() {
  state.listCache.set(listCacheKey(), { at: Date.now(), files: state.files });
}
function invalidateListCache() { state.listCache.clear(); state.activityCache = null; }

async function loadFiles({ force = false } = {}) {
  if (state.view === 'activity') return loadActivity({ force });
  const key = listCacheKey();
  const cached = state.listCache.get(key);
  if (!force && cached && Date.now() - cached.at < CONFIG.cacheTtlMs) {
    state.files = cached.files;
    hideSkeletons();
    renderFiles();
    return;
  }
  const seq = ++state.filesRequestSeq;
  try {
    const { files } = await api(`/api/files?${filesQuery()}`);
    if (seq !== state.filesRequestSeq) return; // a newer request won
    state.files = files;
    state.listCache.set(key, { at: Date.now(), files });
  } catch (e) {
    if (seq !== state.filesRequestSeq) return;
    toastError(e);
    if (!cached) state.files = [];
  }
  hideSkeletons();
  renderFiles();
}
let searchTimer = null;
$('#searchInput').oninput = e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value.trim();
    clearSelection();
    loadFiles();
  }, CONFIG.searchDebounceMs);
};
$('#sortSelect').onchange = e => {
  state.sort = e.target.value;
  localStorage.setItem('cloudin55_sort', state.sort);
  loadFiles();
};

function syncNav() {
  document.querySelectorAll('.nav-item, .bottom-item[data-view]').forEach(b =>
    b.classList.toggle('active', b.dataset.view === state.view && !state.folderId));
  const folder = folderById(state.folderId);
  $('#viewTitle').textContent = folder ? folder.name : viewTitles[state.view];
  const count = state.files.length;
  $('#viewSubtitle').textContent = state.view === 'activity'
    ? 'Your latest uploads, shares and changes'
    : state.search
      ? `${count} result${count === 1 ? '' : 's'} for “${state.search}”`
      : `${count} file${count === 1 ? '' : 's'}${folder ? ' in this folder' : ''}`;
  $('#trashBar').classList.toggle('hidden', state.view !== 'trash');
  renderBreadcrumb();
  renderSelectionBar();
}
function renderBreadcrumb() {
  const nav = $('#breadcrumb');
  if (!state.folderId || state.view !== 'all') { nav.classList.add('hidden'); nav.innerHTML = ''; return; }
  const path = folderPath(state.folderId);
  nav.classList.remove('hidden');
  nav.innerHTML = '';
  const addCrumb = (label, id, current = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb' + (current ? ' current' : '');
    b.textContent = label;
    if (current) b.setAttribute('aria-current', 'page');
    else b.onclick = () => (id ? openFolder(id) : setView('all'));
    nav.appendChild(b);
  };
  addCrumb('All files', null);
  path.forEach((f, i) => {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep'; sep.innerHTML = icon('chevron'); sep.setAttribute('aria-hidden', 'true');
    nav.appendChild(sep);
    addCrumb(f.name, f.id, i === path.length - 1);
  });
}

/* ---------------- render files ---------------- */
function subfoldersHere() {
  if (state.view !== 'all' || state.search) return [];
  return state.folders.filter(f => (f.parentId || null) === (state.folderId || null));
}
function renderFiles() {
  if (state.view === 'activity') { syncNav(); return; }
  syncNav();
  $('#activityView').classList.add('hidden');
  const grid = $('#fileGrid');
  grid.classList.remove('hidden');
  grid.className = 'file-grid' + (state.layout === 'list' ? ' list' : '');
  grid.innerHTML = '';
  const subfolders = subfoldersHere();
  const empty = state.files.length === 0 && subfolders.length === 0;
  $('#emptyState').classList.toggle('hidden', !empty);
  if (empty) {
    const emptyCopy = {
      trash: ['Trash is empty', 'Deleted files will appear here. You can restore them any time.'],
      starred: ['No starred files', 'Tap the star on any file to keep it here for quick access.'],
      shared: ['No shared files', 'Create a share link on any file and it will appear here.'],
      recent: ['Nothing recent yet', 'Files you upload or open will show up here.'],
    };
    const [title, text] = state.search
      ? ['No matches found', 'Try a different search.']
      : emptyCopy[state.view] ||
        ['No files here yet', 'Drag & drop files anywhere, paste them, or tap “Upload files”. Any type, any size.'];
    $('#emptyTitle').textContent = title;
    $('#emptyText').textContent = text;
    $('#emptyUploadBtn').classList.toggle('hidden',
      ['trash', 'starred', 'shared'].includes(state.view) || Boolean(state.search));
  }
  subfolders.forEach((folder, i) => {
    const card = folderCard(folder);
    card.style.animationDelay = `${Math.min(i, 12) * 35}ms`;
    grid.appendChild(card);
  });
  state.files.forEach((file, i) => {
    const card = fileCard(file, i);
    card.style.animationDelay = `${Math.min(i + subfolders.length, 12) * 35}ms`;
    grid.appendChild(card);
  });
}
function folderCard(folder) {
  const card = document.createElement('article');
  card.className = 'file-card folder-card';
  const childCount = state.folders.filter(f => f.parentId === folder.id).length;
  card.innerHTML = `
    <button class="file-menu-btn" type="button" aria-label="More actions for folder ${esc(folder.name)}">${icon('dots')}</button>
    <div class="file-thumb type-folder" role="button" tabindex="0" aria-label="Open folder ${esc(folder.name)}">
      <span class="thumb-icon">${icon('folder')}</span></div>
    <div class="file-info">
      <div class="file-name" title="${esc(folder.name)}">${esc(folder.name)}</div>
      <div class="file-meta"><span>Folder</span>${childCount
        ? `<span aria-hidden="true">·</span><span>${childCount} subfolder${childCount === 1 ? '' : 's'}</span>` : ''}</div>
    </div>
    <div class="file-actions">
      <button class="btn" type="button" data-open>Open</button>
      <button class="btn" type="button" data-add>${icon('plus')}<span>Subfolder</span></button>
    </div>`;
  const open = () => openFolder(folder.id);
  card.querySelector('.file-thumb').onclick = open;
  card.querySelector('.file-thumb').onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
  };
  card.querySelector('[data-open]').onclick = open;
  card.querySelector('[data-add]').onclick = () => createFolder(folder.id);
  card.querySelector('.file-menu-btn').onclick = e => {
    e.stopPropagation(); openFolderMenu(folder, e.currentTarget);
  };
  card.oncontextmenu = e => { e.preventDefault(); openFolderMenu(folder, null, e.clientX, e.clientY); };
  return card;
}
function fileCard(file, index) {
  const type = fileType(file);
  const card = document.createElement('article');
  const isSelected = state.selected.has(file.id);
  card.className = 'file-card' + (isSelected ? ' selected' : '');
  card.dataset.fileId = file.id;
  const folder = folderById(file.folderId);
  const thumbInner = type === 'image' && !file.trashed
    ? `<img src="/api/files/${file.id}/preview" alt="" loading="lazy"
         onerror="this.outerHTML='<span class=\\'thumb-icon\\'>${icon('image')}</span>'">`
    : `<span class="thumb-icon">${icon(typeIcon[type])}</span>${type === 'video'
        ? `<span class="play-badge"><span>${icon('play')}</span></span>` : ''}`;
  const expired = file.shareExpiresAt && new Date(file.shareExpiresAt) < new Date();
  card.innerHTML = `
    <label class="file-check" title="Select ${esc(file.name)}">
      <input type="checkbox" ${isSelected ? 'checked' : ''} aria-label="Select ${esc(file.name)}">
      <span class="check-box">${icon('check')}</span>
    </label>
    ${file.trashed ? '' : `<button class="star-btn ${file.starred ? 'starred' : ''}" type="button"
      aria-label="${file.starred ? 'Unstar' : 'Star'} ${esc(file.name)}"
      aria-pressed="${Boolean(file.starred)}" title="${file.starred ? 'Unstar' : 'Star'}">${icon('star')}</button>`}
    <button class="file-menu-btn" type="button" aria-label="More actions for ${esc(file.name)}">${icon('dots')}</button>
    <div class="file-thumb type-${type}" role="button" tabindex="0" aria-label="Preview ${esc(file.name)}">${thumbInner}</div>
    <div class="file-info">
      <div class="file-name" title="${esc(file.name)}">${esc(file.name)}</div>
      <div class="file-meta">
        <span>${fmtSize(file.size)}</span><span aria-hidden="true">·</span><span>${fmtDate(file.createdAt)}</span>
        ${file.chunkCount > 1 ? `<span class="badge badge-amber">${icon('layers')}${file.chunkCount} chunks</span>` : ''}
        ${folder && !state.folderId ? `<span class="badge">${icon('folder')}${esc(folder.name)}</span>` : ''}
        ${file.shared ? `<span class="badge">${icon('share')}${expired ? 'Link expired' : 'Shared'}</span>` : ''}
      </div>
    </div>
    <div class="file-actions"></div>`;
  const checkbox = card.querySelector('.file-check input');
  checkbox.onclick = e => { e.stopPropagation(); toggleSelect(file, index, e.shiftKey); };
  card.querySelector('.file-check').onclick = e => e.stopPropagation();
  const starBtn = card.querySelector('.star-btn');
  if (starBtn) starBtn.onclick = e => { e.stopPropagation(); toggleStar(file); };
  const thumb = card.querySelector('.file-thumb');
  thumb.onclick = e => {
    if (state.selected.size || e.ctrlKey || e.metaKey) { toggleSelect(file, index, e.shiftKey); return; }
    if (!file.trashed) preview(file);
  };
  thumb.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (state.selected.size) toggleSelect(file, index, e.shiftKey);
      else if (!file.trashed) preview(file);
    }
  };
  // Long-press on touch starts / extends selection.
  let pressTimer = null, longPressed = false;
  card.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch') return;
    longPressed = false;
    pressTimer = setTimeout(() => {
      longPressed = true;
      if (navigator.vibrate) navigator.vibrate(15);
      toggleSelect(file, index, false);
    }, 480);
  });
  ['pointerup', 'pointercancel', 'pointermove'].forEach(ev =>
    card.addEventListener(ev, () => clearTimeout(pressTimer)));
  card.addEventListener('click', e => {
    if (longPressed) { e.preventDefault(); e.stopPropagation(); longPressed = false; }
  }, true);
  card.querySelector('.file-menu-btn').onclick = e => {
    e.stopPropagation(); openContextMenu(file, e.currentTarget);
  };
  card.oncontextmenu = e => { e.preventDefault(); openContextMenu(file, null, e.clientX, e.clientY); };

  const actions = card.querySelector('.file-actions');
  const add = (label, iconName, fn, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + (primary ? ' btn-primary' : '');
    b.innerHTML = `${icon(iconName)}<span>${label}</span>`;
    b.onclick = () => Promise.resolve(fn()).catch(toastError);
    actions.appendChild(b);
  };
  if (file.trashed) {
    add('Restore', 'restore', () => patchFile(file, { trashed: false }, 'File restored'), true);
    add('Delete', 'trash', () => deleteForever(file));
  } else {
    add('Preview', 'eye', () => preview(file));
    add('Download', 'download', () => downloadFile(file), true);
  }
  return card;
}

/* ---------------- selection + bulk actions ---------------- */
function toggleSelect(file, index, shiftKey) {
  if (shiftKey && state.lastSelectedIndex >= 0) {
    const [from, to] = [Math.min(state.lastSelectedIndex, index),
      Math.max(state.lastSelectedIndex, index)];
    const turnOn = !state.selected.has(file.id);
    for (let i = from; i <= to; i++) {
      const f = state.files[i];
      if (!f) continue;
      turnOn ? state.selected.add(f.id) : state.selected.delete(f.id);
    }
  } else {
    state.selected.has(file.id) ? state.selected.delete(file.id) : state.selected.add(file.id);
  }
  state.lastSelectedIndex = index;
  renderFiles();
}
function clearSelection() {
  if (!state.selected.size) { renderSelectionBar(); return; }
  state.selected.clear();
  state.lastSelectedIndex = -1;
  renderSelectionBar();
}
const selectedFiles = () => state.files.filter(f => state.selected.has(f.id));
function renderSelectionBar() {
  const bar = $('#selectionBar');
  const n = state.selected.size;
  bar.classList.toggle('hidden', n === 0);
  if (!n) return;
  const totalBytes = selectedFiles().reduce((sum, f) => sum + (f.size || 0), 0);
  $('#selectionCount').textContent =
    `${n} selected · ${fmtSize(totalBytes)}`;
  const inTrash = state.view === 'trash';
  bar.querySelector('[data-sel="trash"]').classList.toggle('hidden', inTrash);
  bar.querySelector('[data-sel="restore"]').classList.toggle('hidden', !inTrash);
  bar.querySelector('[data-sel="delete"]').classList.toggle('hidden', !inTrash);
  bar.querySelector('[data-sel="share"]').classList.toggle('hidden', inTrash);
  bar.querySelector('[data-sel="move"]').classList.toggle('hidden', inTrash);
}
document.querySelectorAll('#selectionBar [data-sel]').forEach(btn => {
  btn.onclick = () => selectionAction(btn.dataset.sel).catch(toastError);
});
async function selectionAction(action) {
  const files = selectedFiles();
  if (action === 'clear') { clearSelection(); renderFiles(); return; }
  if (!files.length) return;
  const ids = files.map(f => f.id);
  if (action === 'download') {
    toast(`Downloading ${files.length} file${files.length === 1 ? '' : 's'}…`,
      'success', 4200, files.length > 1 ? 'Your browser may ask to allow multiple downloads.' : '');
    for (const file of files) { downloadFile(file); await sleep(450); }
    return;
  }
  if (action === 'share') {
    const urls = [];
    for (const file of files) {
      const res = await api(`/api/files/${file.id}/share`,
        { method: 'POST', body: JSON.stringify({ expiresInHours: null }) });
      file.shared = true; file.shareToken = res.shareToken;
      file.shareExpiresAt = res.shareExpiresAt ?? null;
      urls.push(location.origin + res.url);
    }
    invalidateListCache(); renderFiles(); loadStats();
    const copied = await copyText(urls.join('\n'));
    toast(copied
      ? `${urls.length} share link${urls.length === 1 ? '' : 's'} copied`
      : 'Share links created — copy them from each file’s Share dialog',
      copied ? 'success' : 'error', 4600);
    return;
  }
  if (action === 'move') {
    const target = await moveModal(files.length === 1 ? files[0] : null, files.length);
    if (target === undefined) return;
    await bulkAction(ids, 'move', { folderId: target },
      files.map(f => ({ ...f, folderId: target })),
      `Moved ${files.length} file${files.length === 1 ? '' : 's'}`);
    return;
  }
  if (action === 'delete') {
    const ok = await confirmModal('Delete forever?',
      `Permanently delete ${files.length} file${files.length === 1 ? '' : 's'}? This cannot be undone.`,
      'Delete forever');
    if (!ok) return;
  }
  const apply = {
    trash: f => ({ ...f, trashed: true }),
    restore: f => ({ ...f, trashed: false }),
    delete: f => ({ ...f, trashed: true }),
    star: f => ({ ...f, starred: true }),
    unstar: f => ({ ...f, starred: false }),
  }[action];
  const labels = {
    trash: `Moved ${files.length} to trash`, restore: `Restored ${files.length}`,
    delete: `Deleted ${files.length} permanently`,
    star: `Starred ${files.length}`, unstar: `Unstarred ${files.length}`,
  };
  await bulkAction(ids, action, {}, files.map(apply), labels[action]);
}
/* Optimistic bulk update: paint first, roll back on error. */
async function bulkAction(ids, action, extra, optimisticFiles, successMsg) {
  const snapshot = state.files;
  const snapshotSelection = new Set(state.selected);
  const byId = new Map(optimisticFiles.map(f => [f.id, f]));
  state.files = state.files
    .map(f => byId.get(f.id) || f)
    .filter(f => fileBelongsInView(f));
  clearSelection();
  renderFiles();
  try {
    const res = await api('/api/files/bulk', {
      method: 'POST', body: JSON.stringify({ ids, action, ...extra }),
    });
    invalidateListCache();
    if (res && Array.isArray(res.deletedIds) && res.deletedIds.length) {
      state.files = state.files.filter(f => !res.deletedIds.includes(f.id));
      renderFiles();
    }
    toast(successMsg);
    loadStats();
  } catch (e) {
    state.files = snapshot;
    state.selected = snapshotSelection;
    renderFiles();
    toastError(e);
  }
}
function fileBelongsInView(file) {
  if (state.view === 'trash') return file.trashed;
  if (file.trashed) return false;
  if (state.view === 'starred') return Boolean(file.starred);
  if (state.view === 'shared') return Boolean(file.shared);
  if (state.view === 'all' && state.folderId && !state.search)
    return (file.folderId || null) === state.folderId;
  return true;
}

/* ---------------- optimistic single-file ops ---------------- */
async function patchFile(file, changes, successMsg) {
  const snapshot = state.files;
  const updated = { ...file, ...changes };
  state.files = state.files.map(f => (f.id === file.id ? updated : f))
    .filter(f => fileBelongsInView(f));
  renderFiles();
  try {
    const res = await api(`/api/files/${file.id}`,
      { method: 'PATCH', body: JSON.stringify(changes) });
    const serverFile = res && (res.file || (res.id ? res : null));
    if (serverFile) {
      state.files = state.files.map(f => (f.id === file.id ? { ...f, ...serverFile } : f));
      Object.assign(file, serverFile);
      renderFiles();
    } else Object.assign(file, changes);
    invalidateListCache();
    if (successMsg) toast(successMsg);
    loadStats();
    return true;
  } catch (e) {
    state.files = snapshot;
    renderFiles();
    toastError(e);
    return false;
  }
}
const toggleStar = file =>
  patchFile(file, { starred: !file.starred }, file.starred ? 'Removed from Starred' : 'Starred');
async function deleteForever(file) {
  const ok = await confirmModal('Delete forever?',
    `Permanently delete “${file.name}”? This cannot be undone.`, 'Delete forever');
  if (!ok) return;
  const snapshot = state.files;
  state.files = state.files.filter(f => f.id !== file.id);
  state.selected.delete(file.id);
  renderFiles();
  try {
    await api(`/api/files/${file.id}?permanent=1`, { method: 'DELETE' });
    invalidateListCache();
    toast('File deleted permanently');
    loadStats();
  } catch (e) {
    state.files = snapshot;
    renderFiles();
    toastError(e);
  }
}
async function trashFile(file) {
  const snapshot = state.files;
  state.files = state.files.filter(f => f.id !== file.id);
  state.selected.delete(file.id);
  renderFiles();
  try {
    await api(`/api/files/${file.id}`, { method: 'DELETE' });
    invalidateListCache();
    toast('Moved to trash');
    loadStats();
  } catch (e) {
    state.files = snapshot;
    renderFiles();
    toastError(e);
  }
}

/* ---------------- context menus ---------------- */
function closeContextMenu() { $('#contextMenu').classList.add('hidden'); }
document.addEventListener('click', e => {
  if (!e.target.closest('#contextMenu')) closeContextMenu();
});
function showMenu(items, anchorEl, x, y) {
  const menu = $('#contextMenu');
  menu.innerHTML = '';
  for (const item of items) {
    if (item.sep) {
      const sep = document.createElement('div'); sep.className = 'context-sep';
      menu.appendChild(sep); continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'context-item' + (item.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${icon(item.icon)}<span>${esc(item.label)}</span>`;
    b.onclick = async () => {
      closeContextMenu();
      try { await item.fn(); } catch (e) { toastError(e); }
    };
    menu.appendChild(b);
  }
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  let left = x, top = y;
  if (anchorEl) { const r = anchorEl.getBoundingClientRect(); left = r.right - rect.width; top = r.bottom + 6; }
  left = Math.max(8, Math.min(left ?? 8, innerWidth - rect.width - 8));
  top = Math.max(8, Math.min(top ?? 8, innerHeight - rect.height - 8));
  menu.style.left = `${left}px`; menu.style.top = `${top}px`;
  const first = menu.querySelector('.context-item');
  if (first) first.focus();
}
function openContextMenu(file, anchorEl, x, y) {
  const items = [];
  if (file.trashed) {
    items.push({ label: 'Restore', icon: 'restore',
      fn: () => patchFile(file, { trashed: false }, 'File restored') });
    items.push({ label: 'Details', icon: 'info', fn: () => openDetails(file) });
    items.push({ sep: true });
    items.push({ label: 'Delete forever', icon: 'trash', danger: true, fn: () => deleteForever(file) });
  } else {
    items.push({ label: 'Preview', icon: 'eye', fn: () => preview(file) });
    items.push({ label: 'Download', icon: 'download', fn: () => downloadFile(file) });
    items.push({ label: file.starred ? 'Unstar' : 'Star', icon: 'star', fn: () => toggleStar(file) });
    items.push({ label: file.shared ? 'Manage share link' : 'Share link', icon: 'share',
      fn: () => openShare(file) });
    items.push({ label: 'Details', icon: 'info', fn: () => openDetails(file) });
    items.push({ sep: true });
    items.push({ label: 'Rename', icon: 'edit', fn: async () => {
      const name = await promptModal('Rename file', file.name);
      if (name && name !== file.name) await patchFile(file, { name }, 'Renamed');
    }});
    items.push({ label: 'Move to folder', icon: 'move', fn: async () => {
      const target = await moveModal(file);
      if (target !== undefined && target !== (file.folderId || null))
        await patchFile(file, { folderId: target }, 'File moved');
    }});
    items.push({ sep: true });
    items.push({ label: 'Move to trash', icon: 'trash', danger: true, fn: () => trashFile(file) });
  }
  showMenu(items, anchorEl, x, y);
}
function openFolderMenu(folder, anchorEl, x, y) {
  showMenu([
    { label: 'Open folder', icon: 'folder', fn: () => openFolder(folder.id) },
    { label: 'New subfolder', icon: 'plus', fn: () => createFolder(folder.id) },
    { sep: true },
    { label: 'Rename', icon: 'edit', fn: async () => {
      const name = await promptModal('Rename folder', folder.name);
      if (name && name !== folder.name) await patchFolder(folder, { name }, 'Folder renamed');
    }},
    { label: 'Move folder', icon: 'move', fn: async () => {
      const target = await moveFolderModal(folder);
      if (target !== undefined && target !== (folder.parentId || null))
        await patchFolder(folder, { parentId: target }, 'Folder moved');
    }},
    { sep: true },
    { label: 'Delete folder', icon: 'trash', danger: true, fn: () => deleteFolder(folder) },
  ], anchorEl, x, y);
}

/* ---------------- folder ops (optimistic) ---------------- */
async function createFolder(parentId = null) {
  const name = await promptModal(parentId ? 'New subfolder' : 'New folder');
  if (!name) return;
  const temp = { id: `temp-${Date.now()}`, name, parentId: parentId || null,
    createdAt: new Date().toISOString() };
  state.folders = [...state.folders, temp];
  if (parentId) state.expandedFolders.add(parentId);
  renderFolders(); renderFiles();
  try {
    const res = await api('/api/folders',
      { method: 'POST', body: JSON.stringify({ name, parentId: parentId || undefined }) });
    const created = res.folder || res;
    state.folders = state.folders.map(f => (f.id === temp.id ? created : f));
    invalidateListCache();
    renderFolders(); renderFiles();
    toast('Folder created');
    loadStats();
  } catch (e) {
    state.folders = state.folders.filter(f => f.id !== temp.id);
    renderFolders(); renderFiles();
    toastError(e);
  }
}
$('#newFolderBtn').onclick = () => createFolder(state.folderId);
async function patchFolder(folder, changes, successMsg) {
  const snapshot = state.folders;
  state.folders = state.folders.map(f => (f.id === folder.id ? { ...f, ...changes } : f));
  renderFolders(); syncNav(); renderFiles();
  try {
    const res = await api(`/api/folders/${folder.id}`,
      { method: 'PATCH', body: JSON.stringify(changes) });
    const serverFolder = res && (res.folder || (res.id ? res : null));
    if (serverFolder) {
      state.folders = state.folders.map(f => (f.id === folder.id ? { ...f, ...serverFolder } : f));
      renderFolders(); syncNav();
    }
    invalidateListCache();
    toast(successMsg);
  } catch (e) {
    state.folders = snapshot;
    renderFolders(); syncNav(); renderFiles();
    toastError(e);
  }
}
async function deleteFolder(folder) {
  const ok = await confirmModal('Delete folder?',
    `Delete “${folder.name}”? Its files and subfolders move to ${
      folder.parentId ? `“${folderById(folder.parentId)?.name || 'the parent folder'}”` : 'All files'}.`,
    'Delete folder');
  if (!ok) return;
  const snapshotFolders = state.folders;
  const snapshotFiles = state.files;
  const snapshotFolderId = state.folderId;
  // Children and files move up to the deleted folder's parent.
  state.folders = state.folders
    .filter(f => f.id !== folder.id)
    .map(f => (f.parentId === folder.id ? { ...f, parentId: folder.parentId || null } : f));
  state.files = state.files.map(f =>
    (f.folderId === folder.id ? { ...f, folderId: folder.parentId || null } : f));
  if (state.folderId === folder.id) state.folderId = folder.parentId || null;
  renderFolders(); renderFiles();
  try {
    await api(`/api/folders/${folder.id}`, { method: 'DELETE' });
    invalidateListCache();
    toast('Folder deleted');
    loadStats();
    loadFiles({ force: true });
  } catch (e) {
    state.folders = snapshotFolders;
    state.files = snapshotFiles;
    state.folderId = snapshotFolderId;
    renderFolders(); renderFiles();
    toastError(e);
  }
}
$('#emptyTrashBtn').onclick = async () => {
  const ok = await confirmModal('Empty trash?',
    'Permanently delete everything in trash? This cannot be undone.', 'Empty trash');
  if (!ok) return;
  const snapshot = state.files;
  state.files = [];
  clearSelection();
  renderFiles();
  try {
    const { deleted } = await api('/api/trash/empty', { method: 'POST' });
    invalidateListCache();
    toast(`Deleted ${deleted} file${deleted === 1 ? '' : 's'} permanently`);
    loadStats();
  } catch (e) {
    state.files = snapshot;
    renderFiles();
    toastError(e);
  }
};

/* ---------------- upload engine: parallel chunks, pause, resume ---------------- */
const pickFiles = () => $('#fileInput').click();
$('#uploadBtn').onclick = pickFiles;
$('#mobileUploadBtn').onclick = pickFiles;
$('#emptyUploadBtn').onclick = pickFiles;
$('#fileInput').onchange = e => { queueUploads([...e.target.files]); e.target.value = ''; };

let dragDepth = 0;
addEventListener('dragenter', e => {
  if (!state.user || !e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++; $('#dropOverlay').classList.remove('hidden');
});
addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('#dropOverlay').classList.add('hidden');
});
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('#dropOverlay').classList.add('hidden');
  if (state.user && e.dataTransfer.files.length) queueUploads([...e.dataTransfer.files]);
});
addEventListener('paste', e => {
  if (!state.user || !e.clipboardData || !e.clipboardData.files.length) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  queueUploads([...e.clipboardData.files]);
});

/* Resume bookkeeping: fingerprint -> server upload session, in localStorage. */
const fingerprintOf = file => `${file.name}|${file.size}|${file.lastModified}`;
function readResumeStore() {
  try {
    const store = JSON.parse(localStorage.getItem(CONFIG.resumeStorageKey) || '{}');
    const now = Date.now();
    for (const [key, entry] of Object.entries(store)) {
      if (!entry || now - (entry.ts || 0) > CONFIG.resumeMaxAgeMs) delete store[key];
    }
    return store;
  } catch { return {}; }
}
function writeResumeStore(store) {
  try { localStorage.setItem(CONFIG.resumeStorageKey, JSON.stringify(store)); } catch { /* full/blocked */ }
}
function rememberUpload(item) {
  if (!item.uploadId) return;
  const store = readResumeStore();
  store[item.fingerprint] = { uploadId: item.uploadId, fingerprint: item.fingerprint,
    folderId: item.folderId, name: item.name, size: item.size, ts: Date.now() };
  writeResumeStore(store);
}
function forgetUpload(item) {
  const store = readResumeStore();
  if (store[item.fingerprint]) { delete store[item.fingerprint]; writeResumeStore(store); }
}

function queueUploads(files) {
  if (!files.length) return;
  const resumeStore = readResumeStore();
  for (const file of files) {
    const fingerprint = fingerprintOf(file);
    if (state.uploads.some(u => u.fingerprint === fingerprint &&
        ['queued', 'uploading', 'paused'].includes(u.status))) {
      toast(`“${file.name}” is already in the upload queue`, 'error');
      continue;
    }
    const saved = resumeStore[fingerprint];
    state.uploads.push({
      key: Math.random().toString(36).slice(2), file, fingerprint,
      name: file.name, size: file.size,
      folderId: saved ? (saved.folderId ?? state.folderId) : state.folderId,
      status: 'queued', uploadId: saved ? saved.uploadId : null,
      resumeCandidate: Boolean(saved),
      chunkSize: 0, totalChunks: 0, received: new Set(),
      confirmedBytes: 0, inflight: new Map(), xhrs: new Map(),
      cancelled: false, pauseRequested: false,
      error: '', hint: '', speed: 0, lastSample: null,
    });
  }
  renderUploads();
  processUploadQueue();
}
function processUploadQueue() {
  while (state.activeUploads < CONFIG.fileConcurrency) {
    const item = state.uploads.find(u => u.status === 'queued');
    if (!item) break;
    item.status = 'uploading';
    state.activeUploads++;
    uploadOne(item).finally(() => {
      state.activeUploads--;
      renderUploads();
      processUploadQueue();
    });
  }
  renderUploads();
}
const chunkLength = (item, index) =>
  Math.max(0, Math.min(item.chunkSize, item.size - index * item.chunkSize));
function uploadedBytesOf(item) {
  let inflightBytes = 0;
  for (const [index, loaded] of item.inflight)
    inflightBytes += Math.min(loaded, chunkLength(item, index));
  return Math.min(item.size, item.confirmedBytes + inflightBytes);
}
function sampleSpeed(item) {
  const now = performance.now();
  const bytes = uploadedBytesOf(item);
  if (item.lastSample) {
    const dt = (now - item.lastSample.t) / 1000;
    if (dt >= 0.25) {
      const instant = Math.max(0, (bytes - item.lastSample.bytes) / dt);
      item.speed = item.speed ? item.speed * 0.7 + instant * 0.3 : instant; // EMA
      item.lastSample = { t: now, bytes };
    }
  } else item.lastSample = { t: now, bytes };
}

async function uploadOne(item) {
  item.error = ''; item.hint = '';
  item.cancelled = false; item.pauseRequested = false;
  item.speed = 0; item.lastSample = null;
  renderUploads();
  try {
    await prepareUploadSession(item);
    if (item.cancelled) throw uploadAbort('cancelled');
    if (item.pauseRequested) throw uploadAbort('paused');

    const missing = [];
    for (let i = 0; i < item.totalChunks; i++) if (!item.received.has(i)) missing.push(i);
    let cursor = 0;
    const worker = async () => {
      while (cursor < missing.length) {
        if (item.cancelled) throw uploadAbort('cancelled');
        if (item.pauseRequested) throw uploadAbort('paused');
        const index = missing[cursor++];
        await uploadChunkWithRetry(item, index);
      }
    };
    const workers = Array.from(
      { length: Math.min(CONFIG.chunkConcurrency, Math.max(1, missing.length)) }, worker);
    const results = await Promise.allSettled(workers);
    if (item.cancelled) throw uploadAbort('cancelled');
    if (item.pauseRequested) throw uploadAbort('paused');
    const failure = results.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;

    await api(`/api/uploads/${item.uploadId}/complete`, { method: 'POST' });
    item.status = 'done';
    item.confirmedBytes = item.size;
    item.inflight.clear();
    forgetUpload(item);
    item.uploadId = null;
    toast(`Uploaded “${item.name}”`);
    invalidateListCache();
    loadStats();
    if (state.view !== 'activity') loadFiles({ force: true });
  } catch (e) {
    item.inflight.clear();
    item.speed = 0;
    if (e && e.abortKind === 'cancelled') {
      item.status = 'cancelled'; item.error = 'Cancelled'; item.hint = '';
      forgetUpload(item);
      if (item.uploadId) api(`/api/uploads/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
      item.uploadId = null;
    } else if (e && e.abortKind === 'paused') {
      item.status = 'paused'; item.error = ''; item.hint = '';
      rememberUpload(item); // session stays alive server-side for resume
    } else {
      item.status = 'error';
      item.error = (e && e.message) || 'Upload failed.';
      item.hint = (e && e.hint) || '';
      toast(`Upload failed: ${item.name}`, 'error', 6200, item.hint || item.error);
      rememberUpload(item); // keep the session so Retry / re-selecting resumes
      checkHealth();        // surface storage problems in the banner right away
    }
  }
  renderUploads();
}
const uploadAbort = kind => Object.assign(new Error(kind), { abortKind: kind });

/* Reuse a saved session when possible (resume), otherwise init a fresh one. */
async function prepareUploadSession(item) {
  if (item.uploadId) {
    try {
      const status = await api(`/api/uploads/${item.uploadId}`);
      if (status.size === item.size && status.totalChunks) {
        const wasResume = item.resumeCandidate && (status.receivedChunks || []).length > 0;
        item.chunkSize = status.chunkSize;
        item.totalChunks = status.totalChunks;
        item.name = status.name || item.name;
        if (status.folderId !== undefined) item.folderId = status.folderId;
        item.received = new Set(status.receivedChunks || []);
        item.confirmedBytes = [...item.received]
          .reduce((sum, i) => sum + chunkLength(item, i), 0);
        item.resumeCandidate = false;
        if (wasResume) toast(`Resuming “${item.name}” — ${item.received.size}/${item.totalChunks} chunks already uploaded`);
        renderUploads();
        return;
      }
      // Session belongs to a different file shape — start over.
      forgetUpload(item); item.uploadId = null;
    } catch (e) {
      if (e.status !== 404) throw e;
      forgetUpload(item); item.uploadId = null; // expired session -> fresh init
      item.received = new Set(); item.confirmedBytes = 0;
    }
  }
  const init = await api('/api/uploads/init', {
    method: 'POST',
    body: JSON.stringify({
      name: item.file.name, size: item.file.size,
      mime: item.file.type || 'application/octet-stream', folderId: item.folderId,
    }),
  });
  item.uploadId = init.uploadId;
  item.name = init.name || item.name;
  item.chunkSize = init.chunkSize;
  item.totalChunks = init.totalChunks;
  item.received = new Set();
  item.confirmedBytes = 0;
  item.resumeCandidate = false;
  rememberUpload(item);
  renderUploads();
}

function retryDelayMs(attempt, retryAfter) {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds)) return Math.min(30000, Math.max(500, seconds * 1000));
    const when = Date.parse(retryAfter);
    if (!Number.isNaN(when)) return Math.min(30000, Math.max(500, when - Date.now()));
  }
  return CONFIG.retryBaseMs * 2 ** attempt + Math.random() * 400;
}
async function uploadChunkWithRetry(item, index) {
  for (let attempt = 0; ; attempt++) {
    if (item.cancelled) throw uploadAbort('cancelled');
    if (item.pauseRequested) throw uploadAbort('paused');
    try {
      await uploadChunkOnce(item, index);
      item.received.add(index);
      item.inflight.delete(index);
      item.confirmedBytes += chunkLength(item, index);
      sampleSpeed(item);
      renderUploads();
      return;
    } catch (e) {
      item.inflight.delete(index);
      if (e && e.abortKind) throw e;
      const retryable = !e.status || e.status === 429 || e.status >= 500;
      if (!retryable || attempt >= CONFIG.chunkRetries) throw e;
      const waitUntil = Date.now() + retryDelayMs(attempt, e.retryAfter);
      while (Date.now() < waitUntil) {
        if (item.cancelled) throw uploadAbort('cancelled');
        if (item.pauseRequested) throw uploadAbort('paused');
        await sleep(Math.min(200, waitUntil - Date.now()));
      }
    }
  }
}
function uploadChunkOnce(item, index) {
  return new Promise((resolve, reject) => {
    const start = index * item.chunkSize;
    const chunk = item.file.slice(start, Math.min(start + item.chunkSize, item.size));
    const form = new FormData();
    form.append('chunk', chunk, item.file.name);
    const xhr = new XMLHttpRequest();
    item.xhrs.set(index, xhr);
    item.inflight.set(index, 0);
    xhr.open('POST', `/api/uploads/${item.uploadId}/chunk?index=${index}`);
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      item.inflight.set(index, Math.min(e.loaded, chunk.size));
      sampleSpeed(item);
      renderUploads();
    };
    xhr.onload = () => {
      item.xhrs.delete(index);
      let body = {}; try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
      const error = new Error(body.error || `Chunk upload failed (${xhr.status})`);
      error.status = xhr.status;
      if (body.hint) error.hint = body.hint;
      error.retryAfter = xhr.getResponseHeader('Retry-After');
      reject(error);
    };
    xhr.onerror = () => {
      item.xhrs.delete(index);
      const error = new Error('Network error during upload.');
      error.hint = 'Check your connection — the upload will resume from the chunks already sent.';
      reject(error);
    };
    xhr.onabort = () => {
      item.xhrs.delete(index);
      reject(uploadAbort(item.cancelled ? 'cancelled' : 'paused'));
    };
    xhr.send(form);
  });
}
function abortInflight(item) {
  for (const xhr of [...item.xhrs.values()]) { try { xhr.abort(); } catch { /* ignore */ } }
}
function cancelUpload(item) {
  item.cancelled = true;
  if (item.status === 'queued' || item.status === 'paused') {
    item.status = 'cancelled'; item.error = 'Cancelled'; item.hint = '';
    forgetUpload(item);
    if (item.uploadId) api(`/api/uploads/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
    item.uploadId = null;
    renderUploads();
    return;
  }
  abortInflight(item); // uploadOne's catch finishes the cancellation
}
function pauseUpload(item) {
  item.pauseRequested = true;
  abortInflight(item); // workers stop; session + received chunks are kept
  renderUploads();
}
function resumeUpload(item) {
  item.status = 'queued';
  item.error = ''; item.hint = '';
  renderUploads();
  processUploadQueue();
}
let lastUploadRender = 0, uploadRenderTimer = null;
function renderUploads() {
  const now = Date.now();
  if (now - lastUploadRender < 120) {
    if (!uploadRenderTimer) uploadRenderTimer = setTimeout(() => {
      uploadRenderTimer = null; renderUploadsNow();
    }, 120 - (now - lastUploadRender));
    return;
  }
  renderUploadsNow();
}
function renderUploadsNow() {
  lastUploadRender = Date.now();
  const panel = $('#uploadPanel');
  const list = $('#uploadList');
  if (!state.uploads.length) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  const active = state.uploads.filter(u =>
    ['uploading', 'queued', 'paused'].includes(u.status)).length;
  const done = state.uploads.filter(u => u.status === 'done').length;
  const aggregateSpeed = state.uploads
    .filter(u => u.status === 'uploading').reduce((sum, u) => sum + u.speed, 0);
  $('#uploadPanelTitle').textContent = active
    ? `Uploading ${active} file${active === 1 ? '' : 's'}${aggregateSpeed ? ` · ${fmtSpeed(aggregateSpeed)}` : ''}`
    : done ? `Uploads complete (${done})` : 'Uploads';
  list.innerHTML = '';
  for (const item of state.uploads) {
    const uploaded = item.status === 'done' ? item.size : uploadedBytesOf(item);
    const pct = item.size === 0
      ? (item.status === 'done' ? 100 : 0)
      : Math.min(100, Math.round((uploaded / item.size) * 100));
    const remaining = item.size - uploaded;
    const eta = item.speed > 0 ? remaining / item.speed : Infinity;
    const chunkInfo = item.totalChunks > 1
      ? ` · ${item.received.size}/${item.totalChunks} chunks` : '';
    const meta = item.status === 'done' ? `${fmtSize(item.size)} · Done`
      : item.status === 'queued' ? `${fmtSize(item.size)} · Waiting in queue`
      : item.status === 'paused' ? `${fmtSize(uploaded)} of ${fmtSize(item.size)}${chunkInfo} · Paused`
      : item.status === 'error' ? `${fmtSize(item.size)} · Failed${chunkInfo}`
      : item.status === 'cancelled' ? `${fmtSize(item.size)} · Cancelled`
      : `${fmtSize(uploaded)} of ${fmtSize(item.size)}${chunkInfo}`
        + ` · ${fmtSpeed(item.speed)} · ${fmtEta(eta)}`;
    const el = document.createElement('div');
    el.className = `upload-item ${item.status}`;
    el.innerHTML = `
      <div class="upload-item-top">
        <span class="status-dot" aria-hidden="true"></span>
        <span class="upload-item-name" title="${esc(item.name)}">${esc(item.name)}</span>
        <span class="upload-item-pct">${pct}%</span>
      </div>
      <div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"
           aria-label="Upload progress for ${esc(item.name)}">
        <div class="progress-fill" style="width:${pct}%"></div>
      </div>
      <div class="upload-item-meta">${esc(meta)}</div>
      ${item.error && item.status === 'error'
        ? `<div class="upload-item-error">${esc(item.error)}${
            item.hint ? `<span class="upload-item-hint">${esc(item.hint)}</span>` : ''}</div>` : ''}
      <div class="upload-item-actions"></div>`;
    const actions = el.querySelector('.upload-item-actions');
    const addBtn = (label, fn, cls = 'btn btn-sm', iconName = '') => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls;
      b.innerHTML = `${iconName ? icon(iconName) : ''}<span>${label}</span>`;
      b.onclick = fn;
      actions.appendChild(b);
    };
    if (item.status === 'uploading') {
      addBtn('Pause', () => pauseUpload(item), 'btn btn-sm', 'pause');
      addBtn('Cancel', () => cancelUpload(item));
    } else if (item.status === 'queued') {
      addBtn('Cancel', () => cancelUpload(item));
    } else if (item.status === 'paused') {
      addBtn('Resume', () => resumeUpload(item), 'btn btn-primary btn-sm', 'play');
      addBtn('Cancel', () => cancelUpload(item));
    } else if (item.status === 'error' || item.status === 'cancelled') {
      addBtn(item.uploadId ? 'Retry (resume)' : 'Retry upload',
        () => resumeUpload(item), 'btn btn-primary btn-sm', 'refresh');
      addBtn('Remove', () => {
        state.uploads = state.uploads.filter(u => u !== item); renderUploads();
      });
    } else if (item.status === 'done') {
      addBtn('Dismiss', () => {
        state.uploads = state.uploads.filter(u => u !== item); renderUploads();
      });
    }
    list.appendChild(el);
  }
}
$('#clearUploadsBtn').onclick = () => {
  state.uploads = state.uploads.filter(u =>
    ['uploading', 'queued', 'paused'].includes(u.status));
  renderUploads();
};
$('#collapseUploadsBtn').onclick = () => {
  state.uploads = state.uploads.filter(u =>
    ['uploading', 'queued', 'paused'].includes(u.status));
  renderUploads();
};

/* ---------------- preview / share / details ---------------- */
function preview(file) {
  state.previewFile = file;
  $('#previewTitle').textContent = file.name;
  $('#previewMeta').textContent =
    `${fmtSize(file.size)} · ${fmtDate(file.createdAt)}${file.chunkCount > 1
      ? ` · ${file.chunkCount} chunks, streamed as one file` : ''}`;
  $('#previewDownload').href = `/api/files/${file.id}/download`;
  updatePreviewStar(file);
  const body = $('#previewBody');
  const url = `/api/files/${file.id}/preview`;
  const type = fileType(file);
  if (type === 'image') body.innerHTML = `<img src="${url}" alt="${esc(file.name)}">`;
  else if (type === 'video')
    body.innerHTML = `<video src="${url}" controls autoplay playsinline preload="metadata"></video>`;
  else if (type === 'audio')
    body.innerHTML = `<audio src="${url}" controls autoplay preload="metadata"></audio>`;
  else if (type === 'pdf') body.innerHTML = `<iframe src="${url}" title="PDF preview"></iframe>`;
  else if ((file.mime || '').startsWith('text/') || /\.(txt|md|json|csv|log)$/i.test(file.name)) {
    body.innerHTML = '<p class="muted">Loading preview…</p>';
    fetch(url).then(r => { if (!r.ok) throw new Error(); return r.text(); }).then(text => {
      if (state.previewFile === file) body.innerHTML = `<pre>${esc(text.slice(0, 200000))}</pre>`;
    }).catch(() => {
      if (state.previewFile === file)
        body.innerHTML = '<p class="muted">Preview unavailable. Download the file instead.</p>';
    });
  } else {
    body.innerHTML = `<div class="preview-fallback">
      <span class="thumb-icon type-${type}" style="background:var(--gradient)">${icon(typeIcon[type])}</span>
      <strong>${esc(file.name)}</strong>
      <p class="muted">No in-browser preview for this file type.<br>
      ${fmtSize(file.size)} · ${esc(file.mime || 'unknown type')}</p></div>`;
  }
  openModal('previewModal');
}
function updatePreviewStar(file) {
  const btn = $('#previewStar');
  btn.innerHTML = `${icon('star')}<span>${file.starred ? 'Starred' : 'Star'}</span>`;
  btn.classList.toggle('starred', Boolean(file.starred));
  btn.setAttribute('aria-pressed', Boolean(file.starred));
}
$('#previewShare').onclick = () => { if (state.previewFile) openShare(state.previewFile); };
$('#previewDetails').onclick = () => { if (state.previewFile) openDetails(state.previewFile); };
$('#previewStar').onclick = async () => {
  const file = state.previewFile;
  if (!file) return;
  if (await patchFile(file, { starred: !file.starred })) updatePreviewStar(file);
};

function shareUrlFor(file) {
  return file.shareToken ? `${location.origin}/s/${file.shareToken}` : '';
}
function openShare(file) {
  state.shareFile = file;
  $('#shareFileName').textContent = file.name;
  renderShareModal();
  openModal('shareModal');
}
function renderShareModal() {
  const file = state.shareFile;
  if (!file) return;
  const url = shareUrlFor(file);
  $('#shareUrl').value = url;
  $('#copyShareBtn').disabled = !url;
  $('#revokeShareBtn').classList.toggle('hidden', !url);
  $('#createShareBtn').textContent = url ? 'Update link' : 'Create link';
  const expiry = $('#shareExpiry');
  if (file.shareExpiresAt) {
    const hoursLeft = (new Date(file.shareExpiresAt) - Date.now()) / 3600000;
    expiry.value = hoursLeft <= 0 ? '' : hoursLeft <= 24 ? '24' : hoursLeft <= 168 ? '168' : '720';
  } else expiry.value = '';
  $('#shareStatus').textContent = !url
    ? 'This file is not shared yet.'
    : file.shareExpiresAt
      ? (new Date(file.shareExpiresAt) < new Date()
          ? `This link expired on ${fmtDateTime(file.shareExpiresAt)}. Update it to reactivate.`
          : `Link active · expires ${fmtDateTime(file.shareExpiresAt)}`)
      : 'Link active · never expires';
}
$('#createShareBtn').onclick = async e => {
  const file = state.shareFile;
  if (!file) return;
  const raw = $('#shareExpiry').value;
  const btn = e.currentTarget; btn.disabled = true;
  try {
    const res = await api(`/api/files/${file.id}/share`, {
      method: 'POST',
      body: JSON.stringify({ expiresInHours: raw === '' ? null : Number(raw) }),
    });
    file.shared = true;
    file.shareToken = res.shareToken;
    file.shareExpiresAt = res.shareExpiresAt ?? null;
    if (res.url) $('#shareUrl').value = location.origin + res.url;
    invalidateListCache();
    renderShareModal();
    if (res.url) $('#shareUrl').value = location.origin + res.url;
    renderFiles();
    loadStats();
    toast('Share link ready');
  } catch (err) { toastError(err); } finally { btn.disabled = false; }
};
$('#copyShareBtn').onclick = async () => {
  const url = $('#shareUrl').value;
  if (!url) return;
  if (await copyText(url)) toast('Share link copied');
  else { $('#shareUrl').select(); toast('Select and copy the link manually', 'error'); }
};
$('#revokeShareBtn').onclick = async () => {
  const file = state.shareFile;
  if (!file) return;
  try {
    await api(`/api/files/${file.id}/share`, { method: 'DELETE' });
    file.shared = false; file.shareToken = null; file.shareExpiresAt = null;
    invalidateListCache();
    renderShareModal();
    renderFiles();
    loadStats();
    toast('Share link revoked');
  } catch (e) { toastError(e); }
};

function openDetails(file) {
  state.detailsFile = file;
  $('#detailsName').textContent = file.name;
  const folder = folderById(file.folderId);
  const rows = [
    ['Name', file.name],
    ['Size', `${fmtSize(file.size)} (${(file.size || 0).toLocaleString()} bytes)`],
    ['Type', fileType(file)],
    ['MIME type', file.mime || 'unknown'],
    ['Chunks', file.chunkCount > 1 ? `${file.chunkCount} chunks (streamed as one file)` : '1'],
    ['Folder', folder ? folderPath(folder.id).map(f => f.name).join(' / ') : 'All files (no folder)'],
    ['Starred', file.starred ? 'Yes' : 'No'],
    ['Created', fmtDateTime(file.createdAt)],
    ['Updated', fmtDateTime(file.updatedAt)],
    ['Last accessed', file.lastAccessedAt ? fmtDateTime(file.lastAccessedAt) : 'Never'],
    ['Sharing', file.shared
      ? (file.shareExpiresAt
          ? (new Date(file.shareExpiresAt) < new Date()
              ? `Link expired ${fmtDateTime(file.shareExpiresAt)}`
              : `Shared · expires ${fmtDateTime(file.shareExpiresAt)}`)
          : 'Shared · link never expires')
      : 'Not shared'],
    ['Status', file.trashed ? 'In trash' : 'Active'],
  ];
  $('#detailsList').innerHTML = rows.map(([k, v]) =>
    `<div class="details-row"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
  const actions = $('#detailsActions');
  actions.innerHTML = '';
  const add = (label, iconName, fn, cls = 'btn') => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls;
    b.innerHTML = `${icon(iconName)}<span>${label}</span>`;
    b.onclick = () => Promise.resolve(fn()).catch(toastError);
    actions.appendChild(b);
    return b;
  };
  if (file.trashed) {
    add('Restore', 'restore', async () => {
      if (await patchFile(file, { trashed: false }, 'File restored')) closeModal('detailsModal');
    }, 'btn btn-primary');
    add('Delete forever', 'trash', async () => {
      closeModal('detailsModal'); await deleteForever(file);
    }, 'btn btn-danger');
  } else {
    add('Preview', 'eye', () => { closeModal('detailsModal'); preview(file); });
    add(file.starred ? 'Unstar' : 'Star', 'star', async () => {
      if (await patchFile(file, { starred: !file.starred })) openDetails(file);
    });
    add('Share', 'share', () => openShare(file));
    add('Rename', 'edit', async () => {
      const name = await promptModal('Rename file', file.name);
      if (name && name !== file.name && await patchFile(file, { name }, 'Renamed'))
        openDetails(file);
    });
    add('Trash', 'trash', async () => { closeModal('detailsModal'); await trashFile(file); });
    add('Download', 'download', () => downloadFile(file), 'btn btn-primary');
  }
  openModal('detailsModal');
}

/* ---------------- activity ---------------- */
const activityIcon = type => {
  const t = String(type || '').toLowerCase();
  if (t.includes('upload') || t.includes('create')) return 'upload';
  if (t.includes('download')) return 'download';
  if (t.includes('share')) return 'share';
  if (t.includes('star')) return 'star';
  if (t.includes('trash') || t.includes('delete')) return 'trash';
  if (t.includes('restore')) return 'restore';
  if (t.includes('rename') || t.includes('move')) return 'edit';
  if (t.includes('folder')) return 'folder';
  if (t.includes('login') || t.includes('password') || t.includes('profile')) return 'user';
  return 'activity';
};
async function loadActivity({ force = false } = {}) {
  syncNav();
  $('#fileGrid').classList.add('hidden');
  $('#emptyState').classList.add('hidden');
  $('#activityView').classList.remove('hidden');
  const list = $('#activityList');
  const render = items => {
    list.innerHTML = items.length ? items.map(item => `
      <div class="activity-item">
        <span class="activity-icon">${icon(activityIcon(item.type))}</span>
        <div class="activity-main">
          <strong>${esc(item.message || item.type || 'Activity')}</strong>
          ${item.fileName ? `<span class="muted small">${esc(item.fileName)}</span>` : ''}
        </div>
        <time class="muted small" title="${esc(fmtDateTime(item.createdAt))}">${esc(fmtRelative(item.createdAt))}</time>
      </div>`).join('')
      : `<div class="empty"><div class="empty-art">${icon('activity')}</div>
           <h2>No activity yet</h2>
           <p class="muted">Uploads, shares and other changes will appear here.</p></div>`;
  };
  if (!force && state.activityCache &&
      Date.now() - state.activityCache.at < CONFIG.cacheTtlMs) {
    render(state.activityCache.items);
    return;
  }
  if (!state.activityCache) list.innerHTML = '<p class="muted activity-loading">Loading activity…</p>';
  try {
    const { activity } = await api('/api/activity?limit=50');
    state.activityCache = { at: Date.now(), items: activity || [] };
    if (state.view === 'activity') render(state.activityCache.items);
  } catch (e) {
    list.innerHTML = '';
    toastError(e);
    render([]);
  }
}

/* ---------------- settings / profile ---------------- */
function renderSettingsStats() {
  const wrap = $('#settingsStats');
  const s = state.stats;
  if (!wrap || !s) return;
  const pct = s.quotaBytes ? Math.min(100, (s.usedBytes / s.quotaBytes) * 100) : 0;
  wrap.innerHTML = `
    <div class="settings-stat"><strong>${fmtSize(s.usedBytes)}</strong><span>of ${fmtSize(s.quotaBytes)} used (${pct.toFixed(1)}%)</span></div>
    <div class="settings-stat"><strong>${s.fileCount}</strong><span>files · ${s.folderCount} folders</span></div>
    <div class="settings-stat"><strong>${s.starredCount ?? '—'}</strong><span>starred · ${s.sharedCount ?? '—'} shared</span></div>
    <div class="settings-stat"><strong>${s.trashCount}</strong><span>in trash</span></div>`;
}
function openSettings() {
  if (state.user) applyUser(state.user);
  renderSettingsStats();
  $('#deleteAccountPassword').value = '';
  openModal('settingsModal');
}
$('#settingsBtn').onclick = openSettings;
$('#mobileSettingsBtn').onclick = openSettings;
$('#profileBtn').onclick = openSettings;
$('#profileForm').onsubmit = async e => {
  e.preventDefault();
  const name = $('#profileName').value.trim();
  if (!name) return toast('Name cannot be empty', 'error');
  try {
    const res = await api('/api/auth/me', { method: 'PATCH', body: JSON.stringify({ name }) });
    applyUser(res.user || { ...state.user, name });
    toast('Name updated');
  } catch (err) { toastError(err); }
};
$('#passwordForm').onsubmit = async e => {
  e.preventDefault();
  const currentPassword = $('#currentPassword').value;
  const newPassword = $('#newPassword').value;
  if (newPassword !== $('#confirmPassword').value)
    return toast('New passwords do not match', 'error');
  try {
    await api('/api/auth/change-password', {
      method: 'POST', body: JSON.stringify({ currentPassword, newPassword }),
    });
    e.target.reset();
    toast('Password changed');
  } catch (err) { toastError(err); }
};
$('#deleteAccountBtn').onclick = async () => {
  const password = $('#deleteAccountPassword').value;
  if (!password) return toast('Enter your password to confirm account deletion', 'error');
  const ok = await confirmModal('Delete your account?',
    'This permanently deletes your account, all files, folders and share links. This cannot be undone.',
    'Delete account');
  if (!ok) return;
  try {
    await api('/api/auth/me', { method: 'DELETE', body: JSON.stringify({ password }) });
    toast('Account deleted');
    setTimeout(() => location.reload(), 600);
  } catch (err) { toastError(err); }
};

/* ---------------- prompt / confirm / move modals ---------------- */
function promptModal(title, initial = '') {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = title;
    $('#promptOk').textContent = 'Save';
    $('#promptBody').innerHTML =
      `<label>Name<input id="promptInput" type="text" value="${esc(initial)}" autocomplete="off"></label>`;
    openModal('promptModal');
    const input = $('#promptInput'); input.focus(); input.select();
    input.onkeydown = e => { if (e.key === 'Enter') $('#promptOk').click(); };
  });
}
function folderOptionsHtml(excludeIds = new Set(), selectedId = null, rootLabel = 'All files (no folder)') {
  const options = [`<option value="" ${!selectedId ? 'selected' : ''}>${esc(rootLabel)}</option>`];
  const walk = (parentId, depth) => {
    for (const f of state.folders.filter(x => (x.parentId || null) === parentId)) {
      if (excludeIds.has(f.id)) continue;
      options.push(`<option value="${esc(f.id)}" ${f.id === selectedId ? 'selected' : ''}>${
        '&nbsp;&nbsp;'.repeat(depth)}${esc(f.name)}</option>`);
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  // Orphaned folders (parent missing) still deserve a place in the list.
  for (const f of state.folders) {
    if (f.parentId && !folderById(f.parentId) && !excludeIds.has(f.id))
      options.push(`<option value="${esc(f.id)}" ${f.id === selectedId ? 'selected' : ''}>${esc(f.name)}</option>`);
  }
  return options.join('');
}
function moveModal(file, count = 1) {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = count > 1
      ? `Move ${count} files` : `Move “${file.name}”`;
    $('#promptOk').textContent = 'Move';
    $('#promptBody').innerHTML =
      `<label>Destination folder<select id="promptInput">${
        folderOptionsHtml(new Set(), file ? file.folderId : null)}</select></label>`;
    openModal('promptModal');
    $('#promptInput').focus();
  });
}
function moveFolderModal(folder) {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = `Move folder “${folder.name}”`;
    $('#promptOk').textContent = 'Move';
    const exclude = descendantFolderIds(folder.id);
    exclude.add(folder.id);
    $('#promptBody').innerHTML =
      `<label>New parent folder<select id="promptInput">${
        folderOptionsHtml(exclude, folder.parentId, 'Top level (no parent)')}</select></label>`;
    openModal('promptModal');
    $('#promptInput').focus();
  });
}
$('#promptOk').onclick = () => {
  const input = $('#promptInput');
  const value = input.tagName === 'SELECT' ? (input.value || null) : input.value.trim();
  $('#promptModal').classList.add('hidden');
  if (state.promptResolve) state.promptResolve(value || null);
  state.promptResolve = null;
};
function confirmModal(title, text, okLabel = 'Delete') {
  return new Promise(resolve => {
    state.confirmResolve = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmOk').textContent = okLabel;
    openModal('confirmModal');
    $('#confirmOk').focus();
  });
}
$('#confirmOk').onclick = () => {
  $('#confirmModal').classList.add('hidden');
  if (state.confirmResolve) state.confirmResolve(true);
  state.confirmResolve = null;
};

/* Generic modal open/close with focus restore */
let lastFocused = null;
function openModal(idName) {
  lastFocused = document.activeElement;
  const modal = $('#' + idName);
  modal.classList.remove('hidden');
  const focusable = modal.querySelector('button:not([data-close]), input, select');
  if (focusable && !modal.querySelector(':focus')) focusable.focus({ preventScroll: true });
}
function closeModal(idName) {
  $('#' + idName).classList.add('hidden');
  if (idName === 'previewModal') { $('#previewBody').innerHTML = ''; state.previewFile = null; }
  if (idName === 'promptModal' && state.promptResolve) {
    state.promptResolve(undefined); state.promptResolve = null;
  }
  if (idName === 'confirmModal' && state.confirmResolve) {
    state.confirmResolve(false); state.confirmResolve = null;
  }
  if (lastFocused && document.contains(lastFocused)) lastFocused.focus({ preventScroll: true });
}
document.querySelectorAll('[data-close]').forEach(btn => {
  btn.onclick = () => closeModal(btn.dataset.close);
});
document.querySelectorAll('.modal').forEach(modal => {
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(modal.id); });
});

/* ---------------- mobile more sheet ---------------- */
$('#moreBtn').onclick = () => {
  const items = [
    ['images', 'image', 'Images'], ['videos', 'video', 'Videos'],
    ['audio', 'audio', 'Audio'], ['documents', 'doc', 'Documents'],
    ['activity', 'activity', 'Activity'], ['trash', 'trash', 'Trash'],
  ];
  const list = $('#moreList');
  list.innerHTML = '';
  const addItem = (iconName, label, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'more-item';
    b.innerHTML = `${icon(iconName)}<span>${esc(label)}</span>`;
    b.onclick = () => { closeModal('moreModal'); fn(); };
    list.appendChild(b);
  };
  for (const [view, ic, label] of items) addItem(ic, label, () => setView(view));
  addItem('plus', 'New folder', () => createFolder(state.folderId));
  addItem('settings', 'Profile & settings', openSettings);
  addItem('keyboard', 'Keyboard shortcuts', () => openModal('shortcutsModal'));
  addItem('logout', 'Log out', logout);
  openModal('moreModal');
};
$('#shortcutsBtn').onclick = () => openModal('shortcutsModal');

/* ---------------- keyboard shortcuts ---------------- */
document.addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')
    || document.activeElement?.isContentEditable;
  if (e.key === 'Escape') {
    if (!$('#contextMenu').classList.contains('hidden')) { closeContextMenu(); return; }
    const open = [...document.querySelectorAll('.modal:not(.hidden)')];
    if (open.length) { closeModal(open[open.length - 1].id); return; }
    if (state.selected.size) { clearSelection(); renderFiles(); }
    return;
  }
  if (!state.user || typing) return;
  const modalOpen = document.querySelector('.modal:not(.hidden)');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && !modalOpen) {
    e.preventDefault();
    state.files.forEach(f => state.selected.add(f.id));
    renderFiles();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || modalOpen) return;
  switch (e.key) {
    case 'u': case 'U': e.preventDefault(); pickFiles(); break;
    case '/': e.preventDefault(); $('#searchInput').focus(); $('#searchInput').select(); break;
    case 'n': case 'N': e.preventDefault(); createFolder(state.folderId); break;
    case '?': e.preventDefault(); openModal('shortcutsModal'); break;
    case 'Delete': case 'Backspace':
      if (state.selected.size) {
        e.preventDefault();
        selectionAction(state.view === 'trash' ? 'delete' : 'trash').catch(toastError);
      }
      break;
  }
});

/* ---------------- boot: me + stats + folders + files + health in parallel ---------------- */
$('#sortSelect').value = state.sort;
setLayout(state.layout);
setDensity(state.density);
(async () => {
  const [me, stats, foldersRes, filesRes, health] = await Promise.allSettled([
    api('/api/auth/me'),
    api('/api/stats'),
    api('/api/folders'),
    api(`/api/files?${filesQuery()}`),
    api('/api/health/telegram'),
  ]);
  if (me.status !== 'fulfilled') { setAuthMode('login'); return; }
  enterApp(me.value.user, {
    stats: stats.status === 'fulfilled' ? stats.value : null,
    folders: foldersRes.status === 'fulfilled' ? foldersRes.value.folders : null,
    files: filesRes.status === 'fulfilled' ? filesRes.value.files : null,
    health: health.status === 'fulfilled' ? health.value : null,
  });
})();
