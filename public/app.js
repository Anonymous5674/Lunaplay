// Lunaplay UI: vanilla JS, no build step, big tap targets for iPhone Safari.
const $ = (s) => document.querySelector(s);
let currentPath = '';
let statusCfg = null;
let selectedUploadFiles = [];
let uploadingFiles = false;
let chatMode = 'chat';      // 'chat' = normal Gemini conversation; 'assistant' = coding proposals
let chatHistory = [];       // normal-chat turns kept in this page session only

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error(j.error || 'Login required'); }
  if (!res.ok) throw new Error(j.error || `Error ${res.status}`);
  return j;
}
function showLogin() { $('#loginCard').classList.remove('hidden'); $('#tabs').classList.add('hidden'); $('#app').classList.add('hidden'); }
function showApp() { $('#loginCard').classList.add('hidden'); $('#tabs').classList.remove('hidden'); $('#app').classList.remove('hidden'); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

async function init() {
  statusCfg = await api('/api/config').catch(() => null);
  if (statusCfg) {
    $('#status').textContent = `Files: ${statusCfg.durable ? 'saved in GitHub ✓' : 'temporary (demo mode)'} • AI: ${statusCfg.aiEnabled ? 'on (' + statusCfg.aiModel + ')' : 'off'}`;
    $('#footStore').textContent = statusCfg.durable ? `GitHub (${statusCfg.githubRepo})` : 'this server only (will be lost on restart)';
  }
  setChatMode('chat');
  const me = await api('/api/auth/me').catch(() => ({ authenticated: false }));
  if (statusCfg && statusCfg.authRequired && !me.authenticated) { showLogin(); return; }
  showApp(); await refreshAll();
}

async function refreshAll() { await Promise.allSettled([loadFiles(), loadUploads(), loadApprovals(), loadAudit()]); }

async function loadFiles() {
  try {
    const { files, totalBytes } = await api('/api/files');
    $('#fileList').innerHTML = files.length
      ? files.map((f) => `<button class="filebtn" data-open="${esc(f.path)}">📄 ${esc(f.path)} <small>• ${f.size} bytes</small></button>`).join('')
      : '<p class="hint">No files yet. Type a name like <code>notes/hello.js</code> above and tap New / Open file.</p>';
    document.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => openFile(b.dataset.open));
    $('#status').dataset.files = `${files.length} files (${totalBytes} bytes)`;
  } catch (e) { $('#fileList').innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
async function openFile(p) {
  try {
    const f = await api('/api/file?path=' + encodeURIComponent(p));
    currentPath = f.path; $('#editorTitle').textContent = 'Editing: ' + f.path; $('#editor').value = f.content;
    $('#codeBox').value = f.content; $('#editorMsg').textContent = 'Opened ✓'; switchTab('files');
  } catch (e) { $('#editorMsg').textContent = '⚠️ ' + e.message; }
}
async function loadApprovals() {
  try {
    const { proposals } = await api('/api/proposals');
    const pend = proposals.filter((p) => p.status === 'pending');
    const badge = $('#pendingBadge'); badge.textContent = pend.length; badge.classList.toggle('hidden', pend.length === 0);
    const el = $('#approvalList');
    if (!proposals.length) { el.innerHTML = 'No proposals yet.'; return; }
    el.innerHTML = proposals.map((p) => `
      <div class="proposal">
        <div><b>${esc(p.kind)}</b> — ${esc(p.path)}</div>
        <div>By: ${esc(p.requestedBy)} • <span class="risk-${esc(p.risk)}">${esc(p.risk)} risk</span> • ${esc(p.status)}</div>
        <div class="hint">${esc(p.reason || '')}</div>
        ${p.preview ? `<pre>${esc(p.preview)}</pre>` : ''}
        <small>Expires ${new Date(p.expiresAt).toLocaleTimeString()}</small>
        ${p.status === 'pending' ? `<div class="row"><button class="primary" data-approve="${p.id}">✅ Approve</button><button class="danger" data-deny="${p.id}">✖ Deny</button></div>` : ''}
      </div>`).join('');
    el.querySelectorAll('[data-approve]').forEach((b) => b.onclick = () => decide(b.dataset.approve, 'approve'));
    el.querySelectorAll('[data-deny]').forEach((b) => b.onclick = () => decide(b.dataset.deny, 'deny'));
  } catch (e) { $('#approvalList').textContent = e.message; }
}
async function decide(id, verb) {
  try { await api(`/api/proposals/${id}/${verb}`, { method: 'POST', body: '{}' }); await loadApprovals(); await loadFiles(); }
  catch (e) { alert(e.message); }
}
async function loadAudit() {
  try {
    const { entries } = await api('/api/audit?limit=80');
    $('#auditList').innerHTML = entries.length ? entries.map((e) => `<div class="auditrow"><b>${esc(e.action)}</b> → ${esc(e.target)} <span>(${esc(e.outcome)})</span><small>${esc(e.ts)} • ${esc(e.actor)}${e.detail ? ' • ' + esc(e.detail) : ''}</small></div>`).join('') : 'No activity yet.';
  } catch (e) { $('#auditList').textContent = e.message; }
}
function switchTab(name) {
  document.querySelectorAll('.tabs button[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('[data-pane]').forEach((s) => s.classList.toggle('hidden', s.dataset.pane !== name));
  if (name === 'approvals') loadApprovals(); if (name === 'activity') loadAudit(); if (name === 'files') { loadFiles(); loadUploads(); }
}
document.querySelectorAll('.tabs button[data-tab]').forEach((b) => b.onclick = () => switchTab(b.dataset.tab));

$('#loginBtn').onclick = async () => {
  try { await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode: $('#passcode').value }) }); showApp(); await refreshAll(); }
  catch (e) { $('#loginErr').textContent = e.message; }
};
$('#logoutBtn').onclick = async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.reload(); };
$('#newFileBtn').onclick = async () => {
  const p = $('#newPath').value.trim(); if (!p) return;
  try { const f = await api('/api/file?path=' + encodeURIComponent(p)); currentPath = f.path; $('#editorTitle').textContent = 'Editing: ' + f.path; $('#editor').value = f.content; $('#codeBox').value = f.content; $('#newPath').value = f.path; }
  catch { currentPath = p; $('#editorTitle').textContent = 'New file: ' + p; $('#editor').value = ''; $('#codeBox').value = ''; }
};
$('#saveBtn').onclick = async () => {
  const p = $('#newPath').value.trim() || currentPath;
  if (!p) { $('#editorMsg').textContent = '⚠️ Open or name a file first (Files tab, top box).'; return; }
  try { await api('/api/file', { method: 'PUT', body: JSON.stringify({ path: p, content: $('#editor').value }) }); currentPath = p; $('#editorTitle').textContent = 'Editing: ' + p; $('#editorMsg').textContent = 'Saved ✓'; await loadFiles(); }
  catch (e) { $('#editorMsg').textContent = '⚠️ ' + e.message; }
};
$('#deleteBtn').onclick = async () => {
  const p = $('#newPath').value.trim() || currentPath;
  if (!p) return;
  try { const r = await api('/api/proposals', { method: 'POST', body: JSON.stringify({ kind: 'file_delete', path: p, reason: 'You tapped delete — confirm in Approvals.' }) }); $('#editorMsg').textContent = 'Delete requested. Approve it in the Approvals tab.'; await loadApprovals(); }
  catch (e) { $('#editorMsg').textContent = '⚠️ ' + e.message; }
};
async function doRun(code, label) {
  $('#runOut').textContent = 'Running…';
  try {
    const r = await api('/api/run', { method: 'POST', body: JSON.stringify({ code }) });
    $('#runOut').textContent = [r.stdout, r.result != null ? `[result] ${r.result}` : '', r.error ? `[error] ${r.error}` : '', `[${r.durationMs} ms${r.timedOut ? ', timed out & killed' : ''}${r.outputTruncated ? ', output cut short' : ''}]`].filter(Boolean).join('\n');
  } catch (e) { $('#runOut').textContent = '⚠️ ' + e.message; }
}
$('#runBtn').onclick = () => doRun($('#codeBox').value);
$('#runCurrentBtn').onclick = () => { $('#codeBox').value = $('#editor').value; switchTab('run'); doRun($('#editor').value); };
function addChat(cls, text) { const d = document.createElement('div'); d.className = 'bubble ' + cls; d.textContent = text; $('#chatLog').appendChild(d); d.scrollIntoView(); }
function setChatMode(mode) {
  chatMode = mode === 'assistant' ? 'assistant' : 'chat';
  $('#chatModeBtn').classList.toggle('primary', chatMode === 'chat');
  $('#assistantModeBtn').classList.toggle('primary', chatMode === 'assistant');
  $('#chatTitle').textContent = chatMode === 'chat' ? '💬 Gemini chat' : '🛠 Coding assistant';
  $('#chatInput').placeholder = chatMode === 'chat' ? 'Chat with Gemini… ask anything' : 'e.g. Make a file notes/hello.js that prints hello, then test it';
  $('#uploadContextWrap').classList.toggle('hidden', chatMode !== 'assistant');
  $('#aiHint').textContent = (statusCfg && !statusCfg.aiEnabled)
    ? 'AI is off right now. Add your free Gemini key as LLM_API_KEY in Render Environment (see LUNAPLAY-IPHONE-STEPS.txt), then come back. Files, uploads and Run still work.'
    : chatMode === 'chat'
      ? 'Normal conversation with Gemini. This chat cannot see or change your files.'
      : 'Coding assistant: it can suggest file changes, but they only become proposals — you approve them in the Approvals tab first. Optionally pick one upload above (text file or ZIP) and Gemini will receive a short excerpt of its text content.';
}
$('#chatModeBtn').onclick = () => setChatMode('chat');
$('#assistantModeBtn').onclick = () => setChatMode('assistant');
$('#clearChatBtn').onclick = () => { chatHistory = []; $('#chatLog').innerHTML = ''; addChat('ai', 'Chat cleared. Fresh start ✨'); };
$('#chatSend').onclick = async () => {
  const msg = $('#chatInput').value.trim(); if (!msg) return;
  const mode = chatMode;
  addChat('user', msg); $('#chatInput').value = ''; $('#chatMsg').textContent = 'Thinking…'; $('#chatSend').disabled = true;
  try {
    const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ message: msg, mode, history: mode === 'chat' ? chatHistory.slice(-12) : [], uploadId: mode === 'assistant' ? ($('#uploadContextSelect')?.value || '') : '' }) });
    addChat('ai', r.reply);
    if (mode === 'chat' && r.aiEnabled) { chatHistory.push({ role: 'user', content: msg }, { role: 'assistant', content: r.reply }); chatHistory = chatHistory.slice(-12); }
    $('#chatMsg').textContent = r.proposals && r.proposals.length ? `Created ${r.proposals.length} proposal(s) — review them in Approvals.` : '';
    if (mode === 'assistant') await loadApprovals();
  } catch (e) { addChat('ai', '⚠️ ' + e.message); $('#chatMsg').textContent = ''; }
  finally { $('#chatSend').disabled = false; }
};
// ---- chunked uploads (any type, up to 500 MB) ----
function formatBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = b / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
function renderUploadQueue() {
  $('#uploadQueue').innerHTML = selectedUploadFiles.length
    ? 'Selected:<br>' + selectedUploadFiles.map((f) => `• ${esc(f.name)} (${formatBytes(f.size)})`).join('<br>')
    : '';
}
async function loadUploads() {
  try {
    const { uploads } = await api('/api/uploads');
    $('#uploadList').innerHTML = uploads.length
      ? uploads.map((u) => `<div class="uploaditem"><b>${esc(u.name)}</b><div class="hint">${formatBytes(u.size)} • ${esc(u.type || 'file')} • ${esc(new Date(u.createdAt).toLocaleString())}</div><button data-download="${u.id}">⬇ Download</button></div>`).join('')
      : '<p class="hint">No uploads yet. Pick a file above (ZIPs welcome) and tap Upload.</p>';
    const sel = $('#uploadContextSelect');
    if (sel) {
      const prev = sel.value;
      const textUploads = uploads.filter((u) => u.assistantReadable ?? u.textLike);
      sel.innerHTML = '<option value="">None — don\'t send any upload to Gemini</option>' + textUploads.map((u) => `<option value="${u.id}">${esc(u.name)} (${formatBytes(u.size)})</option>`).join('');
      if (textUploads.some((u) => u.id === prev)) sel.value = prev;
    }
    document.querySelectorAll('[data-download]').forEach((b) => b.onclick = () => { location.href = `/api/uploads/${b.dataset.download}/download`; });
  } catch (e) { const el = $('#uploadList'); if (el) el.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
async function uploadOneFile(file, onProgress) {
  const start = await api('/api/uploads', { method: 'POST', body: JSON.stringify({ name: file.name, size: file.size, type: file.type || 'application/octet-stream' }) });
  const chunkSize = start.chunkSize || (4 * 1024 * 1024);
  let offset = 0; let index = 0;
  while (offset < file.size) {
    const blob = file.slice(offset, offset + chunkSize);
    await api(`/api/uploads/${start.id}/chunks/${index}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
    offset += blob.size; index++;
    onProgress && onProgress(offset, file.size, index, start.chunkCount);
  }
  return api(`/api/uploads/${start.id}/finalize`, { method: 'POST', body: '{}' });
}
$('#uploadInput').onchange = () => { selectedUploadFiles = [...$('#uploadInput').files]; renderUploadQueue(); $('#uploadMsg').textContent = ''; };
$('#uploadBtn').onclick = async () => {
  if (uploadingFiles) return;
  if (!selectedUploadFiles.length) { $('#uploadMsg').textContent = '⚠️ Pick at least one file first (tap the file box above).'; return; }
  uploadingFiles = true; const btn = $('#uploadBtn'); btn.disabled = true; btn.textContent = 'Uploading…';
  $('#uploadProgress').classList.remove('hidden');
  try {
    for (const file of [...selectedUploadFiles]) {
      $('#uploadMsg').textContent = `Uploading ${file.name} (${formatBytes(file.size)})…`;
      $('#uploadProgressBar').style.width = file.size === 0 ? '100%' : '0%';
      await uploadOneFile(file, (sent, total, part, parts) => {
        $('#uploadProgressBar').style.width = `${Math.round((sent / total) * 100)}%`;
        $('#uploadMsg').textContent = `Uploading ${file.name} — ${formatBytes(sent)} of ${formatBytes(total)} (part ${part} of ${parts})`;
      });
    }
    selectedUploadFiles = []; $('#uploadInput').value = ''; renderUploadQueue();
    $('#uploadMsg').textContent = 'Uploaded ✓ — stored in GitHub. Tap Download any time to get the file back.';
    await loadUploads(); await loadAudit().catch(() => {});
  } catch (e) {
    $('#uploadMsg').textContent = '⚠️ ' + e.message + ' — if the connection dropped, just upload that file again.';
  } finally {
    uploadingFiles = false; btn.disabled = false; btn.textContent = '📤 Upload selected files';
  }
};
$('#refreshUploads').onclick = loadUploads;
$('#refreshApprovals').onclick = loadApprovals;
$('#refreshAudit').onclick = loadAudit;
init().catch((e) => { $('#status').textContent = '⚠️ ' + e.message; });
