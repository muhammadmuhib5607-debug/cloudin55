'use strict';
/* Cloudin55 frontend */
const $ = s => document.querySelector(s);
const state = {
  user: null, view: 'all', folderId: null, folders: [], files: [],
  search: '', sort: 'date-desc', layout: localStorage.getItem('cloudin55_layout') || 'grid',
  authMode: 'login', promptResolve: null, shareFileId: null,
};
if (localStorage.getItem('cloudin55_theme') === 'dark') document.body.classList.add('dark');

function toast(msg, ms = 3400) {
  const el = $('#toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' }, ...options,
  });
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
const fmtDate = iso => new Date(iso).toLocaleDateString(undefined,
  { day: 'numeric', month: 'short', year: 'numeric' });
function iconFor(file) {
  const mime = file.mime || '';
  if (mime.startsWith('image/')) return '🖼️';
  if (mime.startsWith('video/')) return '🎬';
  if (mime.startsWith('audio/')) return '🎵';
  if (mime === 'application/pdf') return '📕';
  if (mime.startsWith('text/')) return '📝';
  if (/zip|rar|7z|tar|gzip/.test(mime) || /\.(zip|rar|7z|tar|gz)$/i.test(file.name)) return '🗜️';
  if (/word|document/.test(mime)) return '📘';
  if (/sheet|excel|csv/.test(mime)) return '📗';
  if (/presentation|powerpoint/.test(mime)) return '📙';
  return '📄';
}

/* ---------------- auth ---------------- */
function setAuthMode(mode) {
  state.authMode = mode;
  $('#tabLogin').classList.toggle('active', mode === 'login');
  $('#tabSignup').classList.toggle('active', mode === 'signup');
  $('#nameField').classList.toggle('hidden', mode === 'login');
  $('#authSubmit').textContent = mode === 'login' ? 'Log in' : 'Create account';
  $('#authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#authError').classList.add('hidden');
}
$('#tabLogin').onclick = () => setAuthMode('login');
$('#tabSignup').onclick = () => setAuthMode('signup');
$('#authForm').onsubmit = async e => {
  e.preventDefault();
  const err = $('#authError'); err.classList.add('hidden');
  try {
    const payload = {
      name: $('#authName').value, email: $('#authEmail').value,
      password: $('#authPassword').value,
    };
    const { user } = await api(`/api/auth/${state.authMode}`,
      { method: 'POST', body: JSON.stringify(payload) });
    enterApp(user);
  } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
};
$('#logoutBtn').onclick = async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
};
$('#themeBtn').onclick = () => {
  document.body.classList.toggle('dark');
  localStorage.setItem('cloudin55_theme',
    document.body.classList.contains('dark') ? 'dark' : 'light');
};

async function enterApp(user) {
  state.user = user;
  $('#authScreen').classList.add('hidden');
  $('#appScreen').classList.remove('hidden');
  $('#userName').textContent = user.name;
  $('#userEmail').textContent = user.email;
  $('#userAvatar').textContent = (user.name || '?')[0].toUpperCase();
  await refreshAll();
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
    $('#configBanner').classList.toggle('hidden', s.telegramConfigured);
    $('#storageText').textContent = `${fmtSize(s.usedBytes)} of ${fmtSize(s.quotaBytes)}`;
    $('#storageFill').style.width = `${Math.min(100, (s.usedBytes / s.quotaBytes) * 100)}%`;
    $('#storageMeta').textContent =
      `${s.fileCount} files · ${s.folderCount} folders · ${s.trashCount} in trash`;
  } catch { /* stats are non-critical */ }
}
async function loadFolders() {
  const { folders } = await api('/api/folders');
  state.folders = folders;
  $('#folderList').innerHTML = folders.length ? '' :
    '<p class="muted small" style="margin:.2rem .8rem">No folders yet</p>';
  for (const folder of folders) {
    const btn = document.createElement('button');
    btn.className = 'folder-item' + (state.folderId === folder.id ? ' active' : '');
    btn.innerHTML = `<span>📁</span><span class="grow">${esc(folder.name)}</span>
      <span class="mini" data-act="rename" title="Rename">✏️</span>
      <span class="mini" data-act="delete" title="Delete folder">🗑️</span>`;
    btn.onclick = async e => {
      const act = e.target.dataset.act;
      if (act === 'rename') {
        const name = await promptModal('Rename folder', folder.name);
        if (name) { await api(`/api/folders/${folder.id}`, { method: 'PATCH', body: JSON.stringify({ name }) }); refreshAll(); }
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
    };
    $('#folderList').appendChild(btn);
  }
}
async function loadFiles() {
  const params = new URLSearchParams({ sort: state.sort, type: viewType[state.view] });
  if (state.view === 'trash') params.set('trash', '1');
  if (state.folderId && state.view !== 'trash') params.set('folderId', state.folderId);
  if (state.search) params.set('q', state.search);
  const { files } = await api(`/api/files?${params}`);
  state.files = files;
  renderFiles();
}
function syncNav() {
  document.querySelectorAll('.nav-item').forEach(b =>
    b.classList.toggle('active', b.dataset.view === state.view && !state.folderId));
  const folder = state.folders.find(f => f.id === state.folderId);
  $('#viewTitle').textContent = folder ? `📁 ${folder.name}` : viewTitles[state.view];
  $('#trashBar').classList.toggle('hidden', state.view !== 'trash');
}
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.onclick = () => { state.view = btn.dataset.view; state.folderId = null; syncNav(); loadFolders(); loadFiles(); };
});
$('#searchInput').oninput = e => { state.search = e.target.value.trim(); loadFiles(); };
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

/* ---------------- render files ---------------- */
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
      : state.view === 'trash' ? 'Deleted files will appear here.'
      : 'Drag & drop files anywhere, or tap “Upload files”.';
  }
  for (const file of state.files) grid.appendChild(fileCard(file));
}
function fileCard(file) {
  const card = document.createElement('div');
  card.className = 'file-card';
  const folder = state.folders.find(f => f.id === file.folderId);
  card.innerHTML = `
    <div class="file-icon">${iconFor(file)}</div>
    <div style="min-width:0;flex:1">
      <div class="file-name" title="${esc(file.name)}">${esc(file.name)}</div>
      <div class="file-meta">${fmtSize(file.size)} · ${fmtDate(file.createdAt)}
        ${folder ? ` · <span class="badge">📁 ${esc(folder.name)}</span>` : ''}
        ${file.shared ? ' · <span class="badge">🔗 shared</span>' : ''}</div>
    </div>
    <div class="file-actions"></div>`;
  const actions = card.querySelector('.file-actions');
  const add = (label, title, fn) => {
    const b = document.createElement('button');
    b.textContent = label; b.title = title; b.onclick = () => fn().catch(e => toast(e.message));
    actions.appendChild(b);
  };
  if (file.trashed) {
    add('↩ Restore', 'Restore', async () => {
      await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ trashed: false }) });
      toast('File restored'); refreshAll();
    });
    add('🗑 Delete forever', 'Delete permanently', async () => {
      if (!confirm(`Permanently delete “${file.name}”? This cannot be undone.`)) return;
      await api(`/api/files/${file.id}?permanent=1`, { method: 'DELETE' });
      toast('File deleted permanently'); refreshAll();
    });
    return card;
  }
  add('👁 Preview', 'Preview', async () => preview(file));
  add('⬇ Download', 'Download', async () => { location.href = `/api/files/${file.id}/download`; });
  add('🔗 Share', 'Share link', async () => share(file));
  add('✏️ Rename', 'Rename', async () => {
    const name = await promptModal('Rename file', file.name);
    if (name) {
      await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
      toast('Renamed'); loadFiles();
    }
  });
  add('📁 Move', 'Move to folder', async () => {
    const target = await moveModal(file);
    if (target !== undefined) {
      await api(`/api/files/${file.id}`, { method: 'PATCH', body: JSON.stringify({ folderId: target }) });
      toast('File moved'); refreshAll();
    }
  });
  add('🗑 Trash', 'Move to trash', async () => {
    await api(`/api/files/${file.id}`, { method: 'DELETE' });
    toast('Moved to trash'); refreshAll();
  });
  return card;
}

/* ---------------- upload ---------------- */
$('#uploadBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => { uploadFiles([...e.target.files]); e.target.value = ''; };
const dropZone = $('#dropZone');
['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, e => {
  e.preventDefault(); dropZone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, e => {
  e.preventDefault(); dropZone.classList.remove('dragging');
}));
dropZone.addEventListener('drop', e => uploadFiles([...e.dataTransfer.files]));

function uploadFiles(files) {
  if (!files.length) return;
  const tooBig = files.filter(f => f.size > 50 * 1024 * 1024);
  if (tooBig.length) {
    toast(`“${tooBig[0].name}” is over 50 MB — the Telegram Bot API limit. It was skipped.`, 5000);
    files = files.filter(f => f.size <= 50 * 1024 * 1024);
    if (!files.length) return;
  }
  const form = new FormData();
  files.forEach(f => form.append('files', f));
  if (state.folderId) form.append('folderId', state.folderId);
  const box = $('#uploadProgress');
  box.classList.remove('hidden');
  box.innerHTML = `Uploading ${files.length} file${files.length > 1 ? 's' : ''}…
    <div class="progress-track"><div class="progress-fill" style="width:0%"></div></div>`;
  const fill = box.querySelector('.progress-fill');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/files/upload');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) fill.style.width = `${Math.round((e.loaded / e.total) * 100)}%`;
  };
  xhr.onload = () => {
    box.classList.add('hidden');
    let body = {}; try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
    if (xhr.status >= 200 && xhr.status < 300) {
      toast(`Uploaded ${body.files.length} file${body.files.length > 1 ? 's' : ''} ✅`);
      if (body.failed && body.failed.length)
        toast(`Some files failed: ${body.failed.map(f => f.name).join(', ')}`, 5000);
      refreshAll();
    } else toast(body.error || 'Upload failed.', 6000);
  };
  xhr.onerror = () => { box.classList.add('hidden'); toast('Upload failed — network error.', 5000); };
  xhr.send(form);
}

/* ---------------- preview / share / prompts ---------------- */
function preview(file) {
  $('#previewTitle').textContent = file.name;
  $('#previewDownload').href = `/api/files/${file.id}/download`;
  const body = $('#previewBody');
  const url = `/api/files/${file.id}/preview`;
  const mime = file.mime || '';
  if (mime.startsWith('image/')) body.innerHTML = `<img src="${url}" alt="${esc(file.name)}">`;
  else if (mime.startsWith('video/')) body.innerHTML = `<video src="${url}" controls autoplay></video>`;
  else if (mime.startsWith('audio/')) body.innerHTML = `<audio src="${url}" controls autoplay style="width:100%"></audio>`;
  else if (mime === 'application/pdf') body.innerHTML = `<iframe src="${url}" title="PDF preview"></iframe>`;
  else if (mime.startsWith('text/') || /\.(txt|md|json|csv|log)$/i.test(file.name)) {
    body.innerHTML = '<p class="muted">Loading…</p>';
    fetch(url).then(r => r.text()).then(text => {
      body.innerHTML = `<pre>${esc(text.slice(0, 100000))}</pre>`;
    }).catch(() => { body.innerHTML = '<p class="muted">Preview unavailable.</p>'; });
  } else body.innerHTML = `<div style="text-align:center"><div class="file-icon">${iconFor(file)}</div>
    <p class="muted">No preview for this file type.<br>${fmtSize(file.size)} · ${esc(mime || 'unknown type')}</p></div>`;
  $('#previewModal').classList.remove('hidden');
}
async function share(file) {
  const { url } = await api(`/api/files/${file.id}/share`, { method: 'POST' });
  state.shareFileId = file.id;
  $('#shareUrl').value = location.origin + url;
  $('#shareModal').classList.remove('hidden');
  loadFiles();
}
$('#copyShareBtn').onclick = async () => {
  await navigator.clipboard.writeText($('#shareUrl').value).catch(() => $('#shareUrl').select());
  toast('Share link copied 🔗');
};
$('#revokeShareBtn').onclick = async () => {
  await api(`/api/files/${state.shareFileId}/share`, { method: 'DELETE' });
  $('#shareModal').classList.add('hidden');
  toast('Share link revoked'); loadFiles();
};
function promptModal(title, initial = '') {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = title;
    $('#promptBody').innerHTML = `<input id="promptInput" type="text" value="${esc(initial)}">`;
    $('#promptModal').classList.remove('hidden');
    const input = $('#promptInput'); input.focus(); input.select();
    input.onkeydown = e => { if (e.key === 'Enter') $('#promptOk').click(); };
  });
}
function moveModal(file) {
  return new Promise(resolve => {
    state.promptResolve = resolve;
    $('#promptTitle').textContent = `Move “${file.name}”`;
    const options = [`<option value="">🗂️ All files (no folder)</option>`]
      .concat(state.folders.map(f =>
        `<option value="${f.id}" ${f.id === file.folderId ? 'selected' : ''}>📁 ${esc(f.name)}</option>`));
    $('#promptBody').innerHTML = `<label>Destination folder<select id="promptInput">${options.join('')}</select></label>`;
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
  btn.onclick = () => {
    $('#' + btn.dataset.close).classList.add('hidden');
    if (btn.dataset.close === 'previewModal') $('#previewBody').innerHTML = '';
    if (btn.dataset.close === 'promptModal' && state.promptResolve) {
      state.promptResolve(undefined); state.promptResolve = null;
    }
  };
});
$('#newFolderBtn').onclick = async () => {
  const name = await promptModal('New folder');
  if (!name) return;
  try {
    await api('/api/folders', { method: 'POST', body: JSON.stringify({ name }) });
    toast('Folder created 📁'); loadFolders(); loadStats();
  } catch (e) { toast(e.message); }
};
$('#emptyTrashBtn').onclick = async () => {
  if (!confirm('Permanently delete everything in trash? This cannot be undone.')) return;
  const { deleted } = await api('/api/trash/empty', { method: 'POST' });
  toast(`Deleted ${deleted} file${deleted === 1 ? '' : 's'} permanently`);
  refreshAll();
};

/* ---------------- boot ---------------- */
setLayout(state.layout);
api('/api/auth/me').then(({ user }) => enterApp(user)).catch(() => setAuthMode('login'));
