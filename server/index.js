// Lunaplay server: zero-dependency Node HTTP server.
// Serves the iPhone UI, enforces auth + rate limits, gates every write/run,
// and logs everything to the audit log. Designed for Render Free (512 MB, ephemeral disk).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CONFIG, publicConfig } from './config.js';
import { checkFileWrite, checkDelete, normalizePath, redactSecrets } from './policy.js';
import { createStore, sha256 } from './store.js';
import { makeAudit } from './audit.js';
import { Approvals } from './approvals.js';
import { runCode } from './sandbox.js';
import { askAssistant, llmEnabled } from './llm.js';
import { createUploadSession, addUploadChunk, finalizeUpload, listUploads, getUploadManifest, publicManifest, readUploadExcerpt } from './uploads.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const store = createStore();
const audit = makeAudit(store);

async function listStats() {
  const files = await store.listFiles().catch(() => []);
  return { count: files.length, total: files.reduce((s, f) => s + (f.size || 0), 0), files };
}

// ---- sessions (signed cookie, no external store) ----
const sign = (payloadB64) => crypto.createHmac('sha256', CONFIG.sessionSecret).update(payloadB64).digest('hex');
function makeSession() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + CONFIG.sessionTtlMs })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
function validSession(v) {
  if (!v || !CONST_hasAppPasscode()) return !CONST_hasAppPasscode();
  const [payload, sig] = String(v).split('.');
  if (!payload || !sig) return false;
  const expect = sign(payload);
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
function CONST_hasAppPasscode() { return Boolean(CONFIG.appPasscode) || !CONFIG.devMode; }

// ---- rate limiting (per IP, in-memory) ----
const buckets = new Map();
function rateOk(key, cfg) {
  const now = Date.now(); const arr = (buckets.get(key) || []).filter((t) => now - t < cfg.windowMs);
  if (arr.length >= cfg.max) { buckets.set(key, arr); return false; }
  arr.push(now); buckets.set(key, arr); return true;
}

// ---- helpers ----
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function clientIp(req) { return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown'; }
function cookies(req) {
  const out = {}; for (const part of String(req.headers.cookie || '').split(';')) { const [k, ...v] = part.trim().split('='); if (k) out[k.trim()] = v.join('=').trim(); } return out;
}
async function readBody(req) {
  const chunks = []; let total = 0;
  for await (const c of req) { total += c.length; if (total > 140 * 1024) throw Object.assign(new Error('Request body too large (max ~128 KB).'), { status: 413 }); chunks.push(c); }
  const txt = Buffer.concat(chunks).toString('utf8').trim();
  if (!txt) return {};
  try { return JSON.parse(txt); } catch { throw Object.assign(new Error('Invalid JSON body.'), { status: 400 }); }
}
async function readRawBody(req, maxBytes) {
  const chunks = []; let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) { req.destroy(); throw Object.assign(new Error(`Chunk exceeds the ${maxBytes} byte limit.`), { status: 413 }); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
async function servePublic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\\')) { res.writeHead(400); return res.end('bad path'); }
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(400); return res.end('bad path'); }
  try {
    const data = await fs.readFile(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); }
}

const approvals = new Approvals(store, audit, listStats);

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  const route = url.pathname;
  const method = req.method;

  // Public routes
  if (route === '/api/health' && method === 'GET') return sendJson(res, 200, { ok: true, ts: new Date().toISOString(), store: store.mode });
  if (route === '/api/config' && method === 'GET') return sendJson(res, 200, publicConfig());
  if (route === '/api/auth/login' && method === 'POST') {
    if (!rateOk(`auth:${ip}`, CONFIG.rate.auth)) return sendJson(res, 429, { error: 'Too many attempts. Wait a few minutes.' });
    const body = await readBody(req);
    const expected = CONFIG.appPasscode || '';
    const got = String(body.passcode || '');
    const ok = expected ? (got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) : CONFIG.devMode;
    await audit.log('anonymous', 'auth_login', ip, ok ? 'ok' : 'denied', '');
    if (!ok) return sendJson(res, 401, { error: 'Wrong passcode.' });
    res.setHeader('Set-Cookie', `lunaplay_session=${makeSession()}; HttpOnly; Path=/; Max-Age=${Math.floor(CONFIG.sessionTtlMs / 1000)}; SameSite=Lax`);
    return sendJson(res, 200, { ok: true });
  }
  if (route === '/api/auth/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'lunaplay_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true });
  }
  if (route === '/api/auth/me' && method === 'GET') {
    const authed = validSession(cookies(req).lunaplay_session);
    return sendJson(res, 200, { authenticated: authed, authRequired: CONST_hasAppPasscode() });
  }

  // Everything below needs auth (unless dev mode with no passcode)
  if (CONST_hasAppPasscode() && !validSession(cookies(req).lunaplay_session)) {
    return sendJson(res, 401, { error: 'Login required. Enter your passcode.', loginRequired: true });
  }
  const isUploadChunk = method === 'POST' && /^\/api\/uploads\/[a-f0-9]+\/chunks\/\d+$/.test(route);
  if (isUploadChunk) {
    if (!rateOk(`upload:${ip}`, CONFIG.rate.upload)) return sendJson(res, 429, { error: 'Upload rate limit. Wait a minute.' });
  } else if (!rateOk(`api:${ip}`, CONFIG.rate.api)) return sendJson(res, 429, { error: 'Rate limit exceeded. Slow down a moment.' });

  // ---- chunked binary uploads (any type, up to 500 MB per file) ----
  if (route === '/api/uploads' && method === 'POST') {
    const body = await readBody(req);
    try {
      const session = await createUploadSession(store, { name: body.name, size: body.size, type: body.type });
      await audit.log('user', 'upload_start', session.name, 'ok', `id=${session.id} bytes=${session.size}`);
      return sendJson(res, 201, { ok: true, ...session });
    } catch (e) {
      await audit.log('user', 'upload_start', String(body.name || '').slice(0, 180), 'blocked', e.message);
      return sendJson(res, e.status || 400, { error: e.message });
    }
  }
  const uploadChunkMatch = route.match(/^\/api\/uploads\/([a-f0-9]+)\/chunks\/(\d+)$/);
  if (uploadChunkMatch && method === 'POST') {
    const buf = await readRawBody(req, CONFIG.limits.uploadChunkBytes);
    try {
      const out = await addUploadChunk(store, uploadChunkMatch[1], Number(uploadChunkMatch[2]), buf);
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
  }
  const uploadFinalizeMatch = route.match(/^\/api\/uploads\/([a-f0-9]+)\/finalize$/);
  if (uploadFinalizeMatch && method === 'POST') {
    await readBody(req).catch(() => ({}));
    try {
      const manifest = await finalizeUpload(store, uploadFinalizeMatch[1]);
      await audit.log('user', 'upload_complete', manifest.name, 'ok', `id=${manifest.id} bytes=${manifest.size} sha256=${String(manifest.sha256).slice(0, 16)}${manifest.commitSha ? ` commit=${manifest.commitSha.slice(0, 7)}` : ''}`);
      return sendJson(res, 201, { ok: true, upload: publicManifest(manifest) });
    } catch (e) {
      await audit.log('user', 'upload_complete', uploadFinalizeMatch[1], 'error', e.message);
      return sendJson(res, e.status || 400, { error: e.message });
    }
  }
  if (route === '/api/uploads' && method === 'GET') {
    const uploads = await listUploads(store);
    return sendJson(res, 200, { uploads, limits: { maxUploadBytes: CONFIG.limits.maxUploadBytes, uploadChunkBytes: CONFIG.limits.uploadChunkBytes } });
  }
  const uploadDownloadMatch = route.match(/^\/api\/uploads\/([a-f0-9]+)\/download$/);
  if (uploadDownloadMatch && method === 'GET') {
    const manifest = await getUploadManifest(store, uploadDownloadMatch[1]);
    if (!manifest) return sendJson(res, 404, { error: 'Uploaded file not found.' });
    await audit.log('user', 'upload_download', manifest.name, 'ok', `id=${manifest.id} bytes=${manifest.size}`);
    const asciiName = String(manifest.name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': manifest.size,
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(manifest.name)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    for (const chunk of manifest.chunks || []) {
      const buf = await store.readUploadPart(manifest, chunk);
      if (!buf) throw new Error(`Stored part ${chunk.index} of this upload is missing.`);
      if (!res.write(buf)) await new Promise((resolve) => res.once('drain', resolve));
    }
    res.end();
    return;
  }

  if (route === '/api/files' && method === 'GET') {
    const stats = await listStats();
    await audit.log('user', 'file_list', '/', 'ok', `${stats.count} files`);
    return sendJson(res, 200, { files: stats.files, totalBytes: stats.total, limits: CONFIG.limits });
  }
  if (route === '/api/file' && method === 'GET') {
    const p = normalizePath(url.searchParams.get('path') || '');
    if (!p) return sendJson(res, 400, { error: 'Invalid or missing path.' });
    const f = await store.readFile(p);
    if (!f) return sendJson(res, 404, { error: 'File not found.' });
    await audit.log('user', 'file_read', p, 'ok', `sha=${f.sha.slice(0, 12)}`);
    return sendJson(res, 200, f);
  }
  if (route === '/api/file' && method === 'PUT') {
    const body = await readBody(req);
    const stats = await listStats();
    const existing = body.path ? await store.readFile(normalizePath(body.path) || '').catch(() => null) : null;
    const adjustedTotal = stats.total - (existing ? existing.size : 0);
    const checked = checkFileWrite(body.path, body.content, existing ? stats.count : stats.count, adjustedTotal);
    if (!checked.ok) { await audit.log('user', 'file_write', String(body.path || ''), 'blocked', checked.reason); return sendJson(res, 400, { error: checked.reason }); }
    // Overwriting an existing file doesn't need a new slot; checkFileWrite counted conservatively, fix count case:
    const meta = await store.writeFile(checked.path, String(body.content), `Lunaplay: save ${checked.path}`);
    await audit.log('user', 'file_write', checked.path, 'ok', `bytes=${meta.size} sha=${String(meta.sha).slice(0, 12)}`);
    return sendJson(res, 200, { ok: true, ...meta });
  }
  if (route === '/api/run' && method === 'POST') {
    if (!rateOk(`run:${ip}`, CONFIG.rate.run)) return sendJson(res, 429, { error: 'Run rate limit. Wait a minute.' });
    const body = await readBody(req);
    let code = typeof body.code === 'string' ? body.code : '';
    const target = body.path ? normalizePath(body.path) : null;
    if (!code && target) {
      const f = await store.readFile(target);
      if (!f) return sendJson(res, 404, { error: 'File not found to run.' });
      code = f.content;
    }
    const result = await runCode(code);
    await audit.log('user', 'code_run', target || '(inline)', result.ok ? 'ok' : 'error', redactSecrets(result.error || `duration=${result.durationMs}ms`).slice(0, 300));
    return sendJson(res, 200, result);
  }
  if (route === '/api/proposals' && method === 'GET') return sendJson(res, 200, { proposals: approvals.list() });
  if (route === '/api/proposals' && method === 'POST') {
    const body = await readBody(req);
    const out = await approvals.create({ kind: body.kind, path: body.path, content: body.content, reason: body.reason, actor: 'user' });
    if (out.error) return sendJson(res, 400, { error: out.error });
    return sendJson(res, 201, out);
  }
  const m = route.match(/^\/api\/proposals\/([a-f0-9]+)\/(approve|deny)$/);
  if (m && method === 'POST') {
    await readBody(req).catch(() => ({}));
    const out = m[2] === 'approve' ? await approvals.approve(m[1], 'user') : await approvals.deny(m[1], 'user');
    if (out.error) return sendJson(res, 400, { error: out.error });
    return sendJson(res, 200, out);
  }
  if (route === '/api/chat' && method === 'POST') {
    if (!rateOk(`llm:${ip}`, CONFIG.rate.llm)) return sendJson(res, 429, { error: 'AI rate limit. Wait a minute.' });
    const body = await readBody(req);
    const message = String(body.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'Message is empty.' });
    const mode = body.mode === 'assistant' ? 'assistant' : 'chat';
    const history = Array.isArray(body.history) ? body.history : [];
    // Coding-assistant mode gets a truncated workspace copy (secrets redacted),
    // plus — only if the user explicitly selected one — a bounded excerpt of a
    // text-type upload. Uploads are read-only source material here: any edits
    // must come back as a proposed NEW workspace file for approval.
    // Normal Gemini chat gets NO file context at all (uploadId ignored).
    let uploadSection = '';
    let selectedUpload = null;
    if (mode === 'assistant' && body.uploadId) {
      try {
        const up = await readUploadExcerpt(store, String(body.uploadId), 6000);
        selectedUpload = up.manifest;
        uploadSection = `--- UPLOAD (read-only excerpt, selected by user): ${up.manifest.name} ---\nTreat this as source material only. If the user wants edits, propose a NEW workspace text file under notes/ containing the edited version (supported extension .js/.json/.md/.txt/.css/.html/.csv/.yaml — use .txt if the original extension is not supported) for approval. Never claim the upload itself was changed.\n${up.excerpt || '(empty file)'}`;
      } catch (e) {
        await audit.log('user', 'chat', '(gemini-assistant)', 'blocked', `upload excerpt rejected: ${e.message}`);
        return sendJson(res, e.status || 400, { error: e.message });
      }
    }
    let ctx = '';
    if (mode === 'assistant') {
      const workspaceLimit = uploadSection ? 6000 : CONFIG.limits.llmMaxChars;
      try {
        const stats = await listStats();
        const parts = [];
        for (const f of stats.files.slice(0, 12)) {
          const one = await store.readFile(f.path);
          if (one) parts.push(`--- ${f.path} ---\n${one.content.slice(0, 3000)}`);
          if (parts.join('\n').length > workspaceLimit) break;
        }
        ctx = parts.join('\n').slice(0, workspaceLimit);
      } catch {}
      if (uploadSection) ctx = ctx ? `${uploadSection}\n\n--- WORKSPACE TEXT FILES ---\n${ctx}` : uploadSection;
    }
    let answer;
    try { answer = await askAssistant({ message, filesContext: ctx, mode, history }); }
    catch (e) { await audit.log('user', 'chat', `(gemini-${mode})`, 'error', e.message); return sendJson(res, 502, { error: `AI provider error: ${e.message}` }); }
    const created = [];
    for (const a of answer.actions) {
      const out = await approvals.create({ kind: a.kind, path: a.path, content: a.content, reason: a.reason, actor: 'assistant' });
      if (out.proposal) created.push(out.proposal);
      else await audit.log('assistant', 'proposal_blocked', a.path, 'blocked', out.error || '');
    }
    await audit.log('user', 'chat', `(gemini-${mode})`, llmEnabled() ? 'ok' : 'no_ai', `mode=${mode}${selectedUpload ? ` upload=${selectedUpload.name}` : ''} proposals=${created.length}`);
    return sendJson(res, 200, { reply: answer.reply, proposals: created, aiEnabled: answer.aiEnabled, mode });
  }
  if (route === '/api/audit' && method === 'GET') {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)));
    const entries = await store.readAudit(limit);
    return sendJson(res, 200, { entries });
  }
  return sendJson(res, 404, { error: 'Unknown API route.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Same-origin only: browsers send Origin on writes; reject cross-site writes.
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) { const host = req.headers.host; if (!origin.endsWith(host)) return sendJson(res, 403, { error: 'Cross-origin request blocked.' }); }
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
    return await servePublic(res, url.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : 'Server error. Check the Activity log / Render logs.' });
    else res.end();
  }
});

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Lunaplay listening on ${CONFIG.host}:${CONFIG.port} store=${store.mode} ai=${llmEnabled() ? CONFIG.llmModel : 'off'} auth=${CONST_hasAppPasscode() ? 'required' : 'dev-open'}`);
  audit.log('system', 'server_start', '/', 'ok', `store=${store.mode} ai=${llmEnabled() ? 'on' : 'off'}`);
});
