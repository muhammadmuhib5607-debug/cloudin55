'use strict';
/* Cloudin55 frontend — chunked uploads, premium UI */
const $ = s => document.querySelector(s);
const state = {
  user: null, view: 'all', folderId: null, folders: [], files: [], stats: null,
  search: '', sort: 'date-desc', layout: localStorage.getItem('cloudin55_layout') || 'grid',
  authMode: 'login', promptResolve: null, shareFileId: null, previewFile: null,
  uploads: [], uploadRunning: false, loading: false,
};
const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

function toast(msg, type = 'success', ms = 3800) {
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' toast-error' : '');
  el.innerHTML = `${icon(type === 'error' ? 'alert' : 'check')}<span></span>`;
  el.querySelector('span').textContent = msg;
  $('#toastStack').appendChild(el);
  setTimeout(() => { el.classList.add('leaving'); setTimeout(() => el.remove(), 320); }, ms);
}
async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}
const esc = s => String(s).replace(/[&<>"']/g, c =>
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
const fmtDate = iso => new Date(iso).toLocaleDateString(undefined,
  { day: 'numeric', month: 'short', year: 'numeric' });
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

/* ---------------- theme ---------------- */
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('cloudin55_theme', next);
}
['#themeBtn', '#authThemeBtn', '#mobileThemeBtn'].forEach(sel => {
  const el = $(sel); if (el) el.onclick = toggleTheme;
});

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
    err.textContent = ex.message; err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    $('#authSubmitText').textContent = state.authMode === 'login' ? 'Log in' : 'Create account';
  }
};
$('#logoutBtn').onclick = async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
};
async function enterApp(user) {
  state.user = user;
  $('#authScreen').classList.add('hidden');
  $('#appScreen').classList.remove('hidden');
  $('#userName').textContent = user.name;
  $('#userEmail').textContent = user.email;
  $('#userAvatar').textContent = (user.name || '?')[0].toUpperCase();
  showSkeletons();
  await refreshAll();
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

/* ---------------- data ---------------- */
const viewType = { all: 'all', images: 'image', videos: 'video', audio: 'audio', documents: 'document', trash: 'all' };
const viewTitles = { all: 'All files', images: 'Images', videos: 'Videos', audio: 'Audio', documents: 'Documents', trash: 'Trash' };

async function refreshAll() {
  await Promise.all([loadFolders(), loadStats()]);
  await loadFiles();
}
async function loadStats() {
  try {
    const s = await api('/api/stats');
    state.stats = s;
    $('#configBanner').classList.toggle('hidden', s.telegramConfigured);
    const pct = s.quotaBytes ? Math.min(100, (s.usedBytes / s.quotaBytes) * 100) : 0;
    $('#storageText').textContent = `${fmtSize(s.usedBytes)} of ${fmtSize(s.quotaBytes)}`;
    $('#storagePct').textContent = `${pct < 1 && s.usedBytes ? pct.toFixed(1) : Math.round(pct)}%`;
    $('#storageRing').style.strokeDashoffset = String(226.2 * (1 - pct / 100));
    $('#storageMeta').textContent = `${s.fileCount} files · ${s.folderCount} folders · ${s.trashCount} in trash`;
    $('#statFiles').textContent = s.fileCount;
    $('#statFolders').textContent = s.folderCount;
    $('#statUsed').textContent = fmtSize(s.usedBytes);
    $('#statTrash').textContent = s.trashCount;
    const badge = $('#trashBadge');
    badge.textContent = s.trashCount;
    badge.classList.toggle('hidden', !s.trashCount);
  } catch { /* stats are non-critical */ }
}
async function loadFolders() {
  const { folders } = await api('/api/folders');
  state.folders = folders;
  const list = $('#folderList');
  list.innerHTML = folders.length ? '' : '<p class="muted small" style="padding:.2rem .8rem">No folders yet</p>';
  for (const folder of folders) {
    const btn = document.createElement('button');
    btn.className = 'folder-item' + (state.folderId === folder.id ? ' active' : '');
    btn.innerHTML = `${icon('folder')}<span class="grow">${esc(folder.name)}</span>
      <span class="mini" data-act="rename" title="Rename folder" aria-label="Rename folder">${icon('edit')}</span>
      <span class="mini" data-act="delete" title="Delete folder" aria-label="Delete folder">${icon('trash')}</span>`;
    btn.onclick = async e => {
      const actEl = e.target.closest('[data-act]');
      const act = actEl && actEl.dataset.act;
      try {
        if (act === 'rename') {
          const name = await promptModal('Rename folder', folder.name);
          if (name) { await api(`/api/folders/${folder.id}`, { method: 'PATCH', body: JSON.stringify({ name }) }); toast('Folder renamed'); refreshAll(); }
          return;
        }
        if (act === 'delete') {
          if (!confirm(`Delete folder “${folder.name}”? Its files move to All files.`)) return;
          await api(`/api/folders/${folder.id}`, { method: 'DELETE' });
          if (state.folderId === folder.id) state.folderId = null;
          toast('Folder deleted'); refreshAll(); return;
        }
        state.folderId = state.folderId === folder.id ? null : folder.id;
        state.view = 'all'; syncNav(); refreshAll();
      } catch (ex) { toast(ex.message, 'error'); }
    };
    list.appendChild(btn);
  }
}
async function loadFiles() {
  const params = new URLSearchParams({ sort: state.sort, type: viewType[state.view] });
  if (state.view === 'trash') params.set('trash', '1');
  if (state.folderId && state.view !== 'trash') params.set('folderId', state.folderId);
  if (state.search) params.set('q', state.search);
  try {
    const { files } = await api(`/api/files?${params}`);
    state.files = files;
  } catch (e) {
    toast(e.message, 'error');
    state.files = [];
  }
  hideSkeletons();
  renderFiles();
}
function syncNav() {
  document.querySelectorAll('.nav-item, .bottom-item').forEach(b =>
    b.classList.toggle('active', b.dataset.view === state.view && !state.folderId));
  const folder = state.folders.find(f => f.id === state.folderId);
  $('#viewTitle').textContent = folder ? folder.name : viewTitles[state.view];
  const count = state.files.length;
  $('#viewSubtitle').textContent = state.search
    ? `${count} result${count === 1 ? '' : 's'} for “${state.search}”`
    : `${count} file${count === 1 ? '' : 's'}${folder ? ' in this folder' : ''}`;
  $('#trashBar').classList.toggle('hidden', state.view !== 'trash');
}
document.querySelectorAll('.nav-item, .bottom-item').forEach(btn => {
  btn.onclick = () => { state.view = btn.dataset.view; state.folderId = null; syncNav(); loadFolders(); loadFiles(); };
});
let searchTimer = null;
$('#searchInput').oninput = e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.search = e.target.value.trim(); loadFiles(); }, 260);
};
$('#sortSelect').onchange = e => { state.sort = e.target.value; loadFiles(); };
function setLayout(layout) {
  state.layout = layout;
  localStorage.setItem('cloudin55_layout', layout);
  $('#gridBtn').classList.toggle('active', layout === 'grid');
  $('#listBtn').classList.toggle('active', layout === 'list');
  renderFiles();
}
$('#gridBtn').onclick = () => setLayout('grid');
$('#listBtn').onclick = () => setLayout('list');

/* ---------------- render files + context menu ---------------- */
function renderFiles() {
  syncNav();
  const grid = $('#fileGrid');
  grid.className = 'file-grid' + (state.layout === 'list' ? ' list' : '');
  grid.innerHTML = '';
  const empty = state.files.length === 0;
  $('#emptyState').classList.toggle('hidden', !empty);
  if (empty) {
    $('#emptyTitle').textContent = state.search ? 'No matches found'
      : state.view === 'trash' ? 'Trash is empty' : 'No files here yet';
    $('#emptyText').textContent = state.search ? 'Try a different search.'
      : state.view === 'trash' ? 'Deleted files will appear here. You can restore them any time.'
      : 'Drag & drop files anywhere, paste them, or tap “Upload files”. Any type, any size.';
    $('#emptyUploadBtn').classList.toggle('hidden', state.view === 'trash' || Boolean(state.search));
  }
  state.files.forEach((file, i) => {
    const card = fileCard(file);
    card.style.animationDelay = `${Math.min(i, 12) * 35}ms`;
    grid.appendChild(card);
  });
}
function fileCard(file) {
  const type = fileType(file);
  const card = document.createElement('article');
  card.className = 'file-card';
  const folder = state.folders.find(f => f.id === file.folderId);
  const thumbInner = type === 'image' && !file.trashed
    ? `<img src="/api/files/${file.id}/preview" alt="" loading="lazy"
         onerror="this.outerHTML='<span class=\\'thumb-icon\\'>${icon('image')}</span>'">`
    : `<span class="thumb-icon">${icon(typeIcon[type])}</span>${type === 'video' ? `<span class="play-badge"><span>${icon('play')}</span></span>` : ''}`;
  card.innerHTML = `
    <button class="file-menu-btn" type="button" aria-label="More actions for ${esc(file.name)}">${icon('dots')}</button>
    <div class="file-thumb type-${type}" role="button" tabindex="0" aria-label="Preview ${esc(file.name)}">${thumbInner}</div>
    <div class="file-info">
      <div class="file-name" title="${esc(file.name)}">${esc(file.name)}</div>
      <div class="file-meta">
        <span>${fmtSize(file.size)}</span><span aria-hidden="true">·</span><span>${fmtDate(file.createdAt)}</span>
        ${file.chunkCount > 1 ? `<span class="badge badge-amber">${icon('layers')}${file.chunkCount} chunks</span>` : ''}
        ${folder ? `<span class="badge">${icon('folder')}${esc(folder.name)}</span>` : ''}
        ${file.shared ? `<span class="badge">${icon('share')}Shared</span>` : ''}
      </div>
    </div>
    <div class="file-actions"></div>`;
  const thumb = card.querySelector('.file-thumb');
  const openPreview = () => { if (!file.trashed) preview(file); };
  thumb.onclick = openPreview;
  thumb.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPreview(); } };
  card.querySelector('.file-menu-btn').onclick = e => {
    e.stopPropagation();
    openContextMenu(file, e.currentTarget);
  };
  card.oncontextmenu = e => { e.preventDefault(); openContextMenu(file, null, e.clientX, e.clientY); };

  const actions = card.querySelector('.file-actions');
  const add = (label, iconName, fn, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + (primary ? ' btn-primary' : '');
    b.innerHTML = `${icon(iconName)}<span>${label}</span>`;
    b.onclick = () => fn().catch(ex => toast(ex.message, 'error'));
    actions.appendChild(b);
  };
  if (file.trashed) {
    add('Restore', 'restore', async () => {
      await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ trashed: false }) });
      toast('File restored'); refreshAll();
    }, true);
    add('Delete', 'trash', () => deleteForever(file));
  } else {
    add('Preview', 'eye', async () => preview(file));
    add('Download', 'download', async () => { location.href = `/api/files/${file.id}/download`; }, true);
  }
  return card;
}
async function deleteForever(file) {
  if (!confirm(`Permanently delete “${file.name}”? This cannot be undone.`)) return;
  await api(`/api/files/${file.id}?permanent=1`, { method: 'DELETE' });
  toast('File deleted permanently'); refreshAll();
}
function closeContextMenu() { $('#contextMenu').classList.add('hidden'); }
document.addEventListener('click', e => {
  if (!e.target.closest('#contextMenu')) closeContextMenu();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeContextMenu(); });
function openContextMenu(file, anchorEl, x, y) {
  const menu = $('#contextMenu');
  const items = [];
  const run = fn => async () => { closeContextMenu(); try { await fn(); } catch (ex) { toast(ex.message, 'error'); } };
  if (file.trashed) {
    items.push({ label: 'Restore', icon: 'restore', fn: run(async () => {
      await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ trashed: false }) });
      toast('File restored'); refreshAll();
    })});
    items.push({ sep: true });
    items.push({ label: 'Delete forever', icon: 'trash', danger: true, fn: run(() => deleteForever(file)) });
  } else {
    items.push({ label: 'Preview', icon: 'eye', fn: run(async () => preview(file)) });
    items.push({ label: 'Download', icon: 'download', fn: run(async () => { location.href = `/api/files/${file.id}/download`; }) });
    items.push({ label: file.shared ? 'Manage share link' : 'Share link', icon: 'share', fn: run(() => share(file)) });
    items.push({ sep: true });
    items.push({ label: 'Rename', icon: 'edit', fn: run(async () => {
      const name = await promptModal('Rename file', file.name);
      if (name) {
        await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
        toast('Renamed'); loadFiles();
      }
    })});
    items.push({ label: 'Move to folder', icon: 'move', fn: run(async () => {
      const target = await moveModal(file);
      if (target !== undefined) {
        await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ folderId: target }) });
        toast('File moved'); refreshAll();
      }
    })});
    items.push({ sep: true });
    items.push({ label: 'Move to trash', icon: 'trash', danger: true, fn: run(async () => {
      await api(`/api/files/${file.id}`, { method: 'DELETE' });
      toast('Moved to trash'); refreshAll();
    })});
  }
  menu.innerHTML = '';
  for (const item of items) {
    if (item.sep) { const sep = document.createElement('div'); sep.className = 'context-sep'; menu.appendChild(sep); continue; }
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'context-item' + (item.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${icon(item.icon)}<span>${item.label}</span>`;
    b.onclick = item.fn;
    menu.appendChild(b);
  }
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  let left = x, top = y;
  if (anchorEl) { const r = anchorEl.getBoundingClientRect(); left = r.right - rect.width; top = r.bottom + 6; }
  left = Math.max(8, Math.min(left, innerWidth - rect.width - 8));
  top = Math.max(8, Math.min(top, innerHeight - rect.height - 8));
  menu.style.left = `${left}px`; menu.style.top = `${top}px`;
}

/* ---------------- chunked upload queue ---------------- */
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

function queueUploads(files) {
  if (!files.length) return;
  for (const file of files) {
    state.uploads.push({
      key: Math.random().toString(36).slice(2), file, name: file.name, size: file.size,
      folderId: state.folderId, status: 'queued', uploadedBytes: 0, chunkIndex: 0,
      totalChunks: 0, uploadId: null, xhr: null, cancelled: false, error: '',
      startedAt: 0, speed: 0,
    });
  }
  renderUploads();
  processUploadQueue();
}
async function processUploadQueue() {
  if (state.uploadRunning) return;
  state.uploadRunning = true;
  try {
    for (;;) {
      const item = state.uploads.find(u => u.status === 'queued');
      if (!item) break;
      await uploadOne(item);
    }
  } finally {
    state.uploadRunning = false;
    renderUploads();
  }
}
async function uploadOne(item) {
  item.status = 'uploading'; item.error = ''; item.cancelled = false;
  item.uploadedBytes = 0; item.startedAt = Date.now(); item.speed = 0;
  renderUploads();
  try {
    const init = await api('/api/uploads/init', {
      method: 'POST',
      body: JSON.stringify({
        name: item.file.name, size: item.file.size,
        mime: item.file.type || 'application/octet-stream', folderId: item.folderId,
      }),
    });
    item.uploadId = init.uploadId;
    item.name = init.name || item.name;
    item.totalChunks = init.totalChunks;
    const chunkSize = init.chunkSize;
    for (let index = 0; index < init.totalChunks; index++) {
      if (item.cancelled) throw new Error('__cancelled__');
      item.chunkIndex = index;
      const start = index * chunkSize;
      const chunk = item.file.slice(start, Math.min(start + chunkSize, item.file.size));
      await uploadChunkWithRetry(item, index, chunk, start);
      item.uploadedBytes = start + chunk.size;
      renderUploads();
    }
    if (item.cancelled) throw new Error('__cancelled__');
    await api(`/api/uploads/${item.uploadId}/complete`, { method: 'POST' });
    item.status = 'done'; item.uploadedBytes = item.size;
    toast(`Uploaded “${item.name}”`);
    refreshAll();
  } catch (e) {
    if (item.cancelled || e.message === '__cancelled__') {
      item.status = 'cancelled'; item.error = 'Cancelled';
      if (item.uploadId) api(`/api/uploads/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
    } else {
      item.status = 'error'; item.error = e.message || 'Upload failed.';
      toast(`Upload failed: ${item.name}`, 'error', 5200);
      if (item.uploadId) api(`/api/uploads/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
    }
    item.uploadId = null;
  }
  renderUploads();
}
function uploadChunkWithRetry(item, index, chunk, chunkStart, attempt = 0) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('chunk', chunk, item.file.name);
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('POST', `/api/uploads/${item.uploadId}/chunk?index=${index}`);
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      item.uploadedBytes = chunkStart + Math.min(e.loaded, chunk.size);
      const elapsed = (Date.now() - item.startedAt) / 1000;
      if (elapsed > 0.4) item.speed = item.uploadedBytes / elapsed;
      renderUploads();
    };
    xhr.onload = () => {
      item.xhr = null;
      let body = {}; try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
      const error = new Error(body.error || `Chunk upload failed (${xhr.status})`);
      const retryable = xhr.status === 429 || xhr.status >= 500;
      if (retryable && attempt < 3 && !item.cancelled) {
        setTimeout(() => uploadChunkWithRetry(item, index, chunk, chunkStart, attempt + 1).then(resolve, reject),
          1200 * 2 ** attempt);
      } else reject(error);
    };
    xhr.onerror = () => {
      item.xhr = null;
      if (attempt < 3 && !item.cancelled) {
        setTimeout(() => uploadChunkWithRetry(item, index, chunk, chunkStart, attempt + 1).then(resolve, reject),
          1200 * 2 ** attempt);
      } else reject(new Error('Network error during upload. Check your connection and retry.'));
    };
    xhr.onabort = () => { item.xhr = null; reject(new Error('__cancelled__')); };
    xhr.send(form);
  });
}
function renderUploads() {
  const panel = $('#uploadPanel');
  const list = $('#uploadList');
  if (!state.uploads.length) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  const active = state.uploads.filter(u => u.status === 'uploading' || u.status === 'queued').length;
  const done = state.uploads.filter(u => u.status === 'done').length;
  $('#uploadPanelTitle').textContent = active
    ? `Uploading ${active} file${active === 1 ? '' : 's'}…`
    : done ? `Uploads complete (${done})` : 'Uploads';
  list.innerHTML = '';
  for (const item of state.uploads) {
    const pct = item.size === 0
      ? (item.status === 'done' ? 100 : 0)
      : Math.min(100, Math.round((item.uploadedBytes / item.size) * 100));
    const remaining = item.size - item.uploadedBytes;
    const eta = item.speed > 0 ? remaining / item.speed : Infinity;
    const meta = item.status === 'done' ? `${fmtSize(item.size)} · Done`
      : item.status === 'queued' ? `${fmtSize(item.size)} · Waiting in queue`
      : item.status === 'error' || item.status === 'cancelled' ? `${fmtSize(item.size)} · ${item.status === 'error' ? 'Failed' : 'Cancelled'}`
      : `${fmtSize(item.uploadedBytes)} of ${fmtSize(item.size)}`
        + (item.totalChunks > 1 ? ` · Chunk ${Math.min(item.chunkIndex + 1, item.totalChunks)}/${item.totalChunks}` : '')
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
      ${item.error && item.status === 'error' ? `<div class="upload-item-error">${esc(item.error)}</div>` : ''}
      <div class="upload-item-actions"></div>`;
    const actions = el.querySelector('.upload-item-actions');
    const addBtn = (label, fn, cls = 'btn btn-sm') => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.textContent = label; b.onclick = fn;
      actions.appendChild(b);
    };
    if (item.status === 'uploading' || item.status === 'queued') {
      addBtn('Cancel', () => {
        item.cancelled = true;
        if (item.status === 'queued') { item.status = 'cancelled'; item.error = 'Cancelled'; renderUploads(); }
        if (item.xhr) item.xhr.abort();
      });
    }
    if (item.status === 'error' || item.status === 'cancelled') {
      addBtn('Retry upload', () => { item.status = 'queued'; item.error = ''; renderUploads(); processUploadQueue(); },
        'btn btn-primary btn-sm');
      addBtn('Remove', () => { state.uploads = state.uploads.filter(u => u !== item); renderUploads(); });
    }
    if (item.status === 'done') {
      addBtn('Dismiss', () => { state.uploads = state.uploads.filter(u => u !== item); renderUploads(); });
    }
    list.appendChild(el);
  }
}
$('#clearUploadsBtn').onclick = () => {
  state.uploads = state.uploads.filter(u => u.status === 'uploading' || u.status === 'queued');
  renderUploads();
};
$('#collapseUploadsBtn').onclick = () => {
  state.uploads = state.uploads.filter(u => u.status === 'uploading' || u.status === 'queued');
  renderUploads();
};

/* ---------------- preview / share / prompts ---------------- */
function preview(file) {
  state.previewFile = file;
  $('#previewTitle').textContent = file.name;
  $('#previewMeta').textContent =
    `${fmtSize(file.size)} · ${fmtDate(file.createdAt)}${file.chunkCount > 1 ? ` · ${file.chunkCount} chunks, streamed as one file` : ''}`;
  $('#previewDownload').href = `/api/files/${file.id}/download`;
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
      body.innerHTML = `<pre>${esc(text.slice(0, 200000))}</pre>`;
    }).catch(() => { body.innerHTML = '<p class="muted">Preview unavailable. Download the file instead.</p>'; });
  } else {
    body.innerHTML = `<div class="preview-fallback">
      <span class="thumb-icon type-${type}" style="background:var(--gradient)">${icon(typeIcon[type])}</span>
      <strong>${esc(file.name)}</strong>
      <p class="muted">No in-browser preview for this file type.<br>
      ${fmtSize(file.size)} · ${esc(file.mime || 'unknown type')}</p></div>`;
  }
  $('#previewModal').classList.remove('hidden');
}
$('#previewShare').onclick = () => {
  if (state.previewFile) share(state.previewFile).catch(e => toast(e.message, 'error'));
};
async function share(file) {
  const { url } = await api(`/api/files/${file.id}/share`, { method: 'POST' });
  state.shareFileId = file.id;
  $('#shareUrl').value = location.origin + url;
  $('#shareModal').classList.remove('hidden');
  loadFiles();
}
$('#copyShareBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('#shareUrl').value);
    toast('Share link copied');
  } catch {
    $('#shareUrl').select();
    document.execCommand('copy');
    toast('Share link copied');
  }
};
$('#revokeShareBtn').onclick = async () => {
  try {
    await api(`/api/files/${state.shareFileId}/share`, { method: 'DELETE' });
    $('#shareModal').classList.add('hidden');
    toast('Share link revoked'); loadFiles();
  } catch (e) { toast(e.message, 'error'); }
};
function promptModal(title, initial = '') {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = title;
    $('#promptBody').innerHTML =
      `<label>Name<input id="promptInput" type="text" value="${esc(initial)}" autocomplete="off"></label>`;
    $('#promptModal').classList.remove('hidden');
    const input = $('#promptInput'); input.focus(); input.select();
    input.onkeydown = e => { if (e.key === 'Enter') $('#promptOk').click(); };
  });
}
function moveModal(file) {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = `Move “${file.name}”`;
    const options = [`<option value="">All files (no folder)</option>`]
      .concat(state.folders.map(f =>
        `<option value="${f.id}" ${f.id === file.folderId ? 'selected' : ''}>${esc(f.name)}</option>`));
    $('#promptBody').innerHTML =
      `<label>Destination folder<select id="promptInput">${options.join('')}</select></label>`;
    $('#promptModal').classList.remove('hidden');
  });
}
$('#promptOk').onclick = () => {
  const input = $('#promptInput');
  const value = input.tagName === 'SELECT' ? (input.value || null) : input.value.trim();
  $('#promptModal').classList.add('hidden');
  if (state.promptResolve) state.promptResolve(value || null);
  state.promptResolve = null;
};
document.querySelectorAll('[data-close]').forEach(btn => {
  btn.onclick = () => closeModal(btn.dataset.close);
});
document.querySelectorAll('.modal').forEach(modal => {
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(modal.id); });
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  document.querySelectorAll('.modal:not(.hidden)').forEach(m => closeModal(m.id));
});
function closeModal(idName) {
  $('#' + idName).classList.add('hidden');
  if (idName === 'previewModal') { $('#previewBody').innerHTML = ''; state.previewFile = null; }
  if (idName === 'promptModal' && state.promptResolve) {
    state.promptResolve(undefined); state.promptResolve = null;
  }
}
$('#newFolderBtn').onclick = async () => {
  const name = await promptModal('New folder');
  if (!name) return;
  try {
    await api('/api/folders', { method: 'POST', body: JSON.stringify({ name }) });
    toast('Folder created'); loadFolders(); loadStats();
  } catch (e) { toast(e.message, 'error'); }
};
$('#emptyTrashBtn').onclick = async () => {
  if (!confirm('Permanently delete everything in trash? This cannot be undone.')) return;
  try {
    const { deleted } = await api('/api/trash/empty', { method: 'POST' });
    toast(`Deleted ${deleted} file${deleted === 1 ? '' : 's'} permanently`);
    refreshAll();
  } catch (e) { toast(e.message, 'error'); }
};

/* ---------------- boot ---------------- */
setLayout(state.layout);
api('/api/auth/me').then(({ user }) => enterApp(user)).catch(() => setAuthMode('login'));
