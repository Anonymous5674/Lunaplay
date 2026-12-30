// Lunaplay UI: vanilla JS, no build step, big tap targets for iPhone Safari.
const $ = (s) => document.querySelector(s);
let currentPath = '';
let statusCfg = null;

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
    if (!statusCfg.aiEnabled) $('#aiHint').textContent = 'AI is off right now. You can still edit, save and run code manually. To switch free AI on, follow the iPhone steps in docs/DEPLOYMENT.md.';
  }
  const me = await api('/api/auth/me').catch(() => ({ authenticated: false }));
  if (statusCfg && statusCfg.authRequired && !me.authenticated) { showLogin(); return; }
  showApp(); await refreshAll();
}

async function refreshAll() { await Promise.allSettled([loadFiles(), loadApprovals(), loadAudit()]); }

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
  if (name === 'approvals') loadApprovals(); if (name === 'activity') loadAudit(); if (name === 'files') loadFiles();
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
$('#chatSend').onclick = async () => {
  const msg = $('#chatInput').value.trim(); if (!msg) return;
  addChat('user', msg); $('#chatInput').value = ''; $('#chatMsg').textContent = 'Thinking…';
  try {
    const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ message: msg }) });
    addChat('ai', r.reply);
    $('#chatMsg').textContent = r.proposals && r.proposals.length ? `Created ${r.proposals.length} proposal(s) — review them in Approvals.` : '';
    await loadApprovals();
  } catch (e) { addChat('ai', '⚠️ ' + e.message); $('#chatMsg').textContent = ''; }
};
$('#refreshApprovals').onclick = loadApprovals;
$('#refreshAudit').onclick = loadAudit;
init().catch((e) => { $('#status').textContent = '⚠️ ' + e.message; });
