// Chunked binary uploads: up to 500 MB per file, any type (ZIP, PDF, images,
// video, archives...). The browser sends sequential 4 MB chunks; each chunk
// becomes one GitHub blob (or one local part file in demo mode). Finalizing
// commits a manifest + part references in a single Git tree update.
// Nothing is ever executed or extracted server-side: downloads are always
// served as attachments (see index.js), so HTML/SVG/ZIP content can't run.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { CONFIG } from './config.js';
import { redactSecrets } from './policy.js';

export const MAX_UPLOAD_BYTES = CONFIG.limits.maxUploadBytes;
export const DEFAULT_CHUNK_BYTES = CONFIG.limits.uploadChunkBytes;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const fail = (status, message) => Object.assign(new Error(message), { status });

export function sanitizeUploadFilename(name) {
  let raw = String(name ?? '').split(/[\\/]/).pop() || '';
  raw = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw || raw === '.' || raw === '..') return 'upload.bin';
  // Cap at 240 UTF-8 bytes, preserving the extension when there is one.
  if (Buffer.byteLength(raw, 'utf8') > 240) {
    const dot = raw.lastIndexOf('.');
    const ext = dot > 0 && raw.length - dot <= 21 ? raw.slice(dot) : '';
    let base = ext ? raw.slice(0, dot) : raw;
    while (base && Buffer.byteLength(base + ext, 'utf8') > 240) base = base.slice(0, -1);
    raw = (base || 'upload') + ext;
  }
  return raw;
}

export function validateUploadStart(meta = {}, chunkSize = DEFAULT_CHUNK_BYTES) {
  const size = meta.size;
  if (!Number.isInteger(size) || size < 0) return { ok: false, status: 400, reason: 'File size must be a whole number of bytes.' };
  if (size > MAX_UPLOAD_BYTES) return { ok: false, status: 413, reason: `File is larger than the 500 MB upload limit (${size} bytes).` };
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > DEFAULT_CHUNK_BYTES) return { ok: false, status: 400, reason: 'Invalid upload chunk size.' };
  return {
    ok: true,
    name: sanitizeUploadFilename(meta.name),
    size,
    type: String(meta.type || 'application/octet-stream').slice(0, 255) || 'application/octet-stream',
    chunkSize,
  };
}

export const partName = (index) => `part-${String(index).padStart(6, '0')}`;
export function chunkCountFor(size, chunkSize) { return size === 0 ? 0 : Math.ceil(size / chunkSize); }

// Which uploads may be excerpted to the coding assistant (on explicit user
// selection only). ZIPs and other binaries are never eligible.
export const TEXT_UPLOAD_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.log', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.html', '.css', '.yaml', '.yml', '.xml', '.py', '.java', '.sql', '.toml', '.ini',
]);
const TEXT_MIME_TYPES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
  'application/yaml', 'application/x-yaml', 'application/toml', 'application/sql',
]);
export function isTextLikeUpload(manifest = {}) {
  const ext = path.extname(String(manifest.name || '')).toLowerCase();
  if (TEXT_UPLOAD_EXTENSIONS.has(ext)) return true;
  const mime = String(manifest.type || '').split(';')[0].trim().toLowerCase();
  return mime.startsWith('text/') || TEXT_MIME_TYPES.has(mime);
}

// Read a bounded, secret-redacted text excerpt of an uploaded file for the
// coding assistant. Throws 404 (unknown) or 415 (binary / non-text type).
export async function readUploadExcerpt(store, id, maxChars = 6000) {
  const manifest = await getUploadManifest(store, id);
  if (!manifest) throw fail(404, 'That uploaded file was not found.');
  if (!isTextLikeUpload(manifest)) {
    throw fail(415, `"${manifest.name}" is not a text-type upload, so it cannot be sent to Gemini. ZIPs and binary files stay private.`);
  }
  const sampleParts = []; let bytes = 0; const limitBytes = 65536;
  for (const chunk of manifest.chunks || []) {
    const buf = await store.readUploadPart(manifest, chunk);
    if (!buf) throw fail(404, `Stored part ${chunk.index} of that upload is missing.`);
    const take = buf.subarray(0, limitBytes - bytes);
    sampleParts.push(take); bytes += take.length;
    if (bytes >= limitBytes) break;
  }
  const sample = Buffer.concat(sampleParts);
  if (sample.includes(0)) throw fail(415, `"${manifest.name}" looks binary, so it cannot be sent to Gemini.`);
  let controls = 0;
  for (const b of sample) if ((b < 32 && b !== 9 && b !== 10 && b !== 13) || b === 127) controls++;
  if (sample.length && controls / sample.length > 0.02) throw fail(415, `"${manifest.name}" looks binary, so it cannot be sent to Gemini.`);
  const text = new StringDecoder('utf8').write(sample);
  const replacements = (text.match(/\uFFFD/g) || []).length;
  if (replacements > Math.max(10, text.length * 0.01)) throw fail(415, `"${manifest.name}" looks binary, so it cannot be sent to Gemini.`);
  const excerpt = Array.from(text).slice(0, Math.max(0, maxChars)).join('');
  return { manifest, excerpt: redactSecrets(excerpt) };
}

// ---- sessions (metadata persisted as small JSON next to the store base) ----
const sessions = new Map();       // id -> session object
const hashers = new Map();        // id -> incremental sha256 (current process)
const loadedDirs = new Set();     // session dirs already loaded from disk

function sessionDirFor(store) {
  const base = store.base || process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(base, 'upload-sessions');
}
async function ensureDir(d) { await fs.mkdir(d, { recursive: true }); }
async function saveSession(store, session) {
  const dir = sessionDirFor(store);
  await ensureDir(dir);
  await fs.writeFile(path.join(dir, `${session.id}.json`), JSON.stringify(session), 'utf8');
}
async function loadSessions(store) {
  const dir = sessionDirFor(store);
  if (loadedDirs.has(dir)) return;
  loadedDirs.add(dir);
  let names = [];
  try { names = await fs.readdir(dir); } catch { return; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const s = JSON.parse(await fs.readFile(path.join(dir, n), 'utf8'));
      if (s && s.id && s.expiresAt > Date.now()) sessions.set(s.id, s);
    } catch {}
  }
}
async function getSession(store, id) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ''))) throw fail(404, 'Upload session not found.');
  await loadSessions(store);
  const s = sessions.get(id);
  if (!s) throw fail(404, 'Upload session not found. It may have expired — please upload again.');
  if (s.expiresAt <= Date.now()) {
    sessions.delete(id); hashers.delete(id);
    await fs.unlink(path.join(sessionDirFor(store), `${id}.json`)).catch(() => {});
    throw fail(404, 'Upload session expired. Please upload again.');
  }
  return s;
}
async function dropSession(store, id) {
  sessions.delete(id); hashers.delete(id);
  await fs.unlink(path.join(sessionDirFor(store), `${id}.json`)).catch(() => {});
}

export async function createUploadSession(store, meta = {}, opts = {}) {
  const v = validateUploadStart(meta, opts.chunkSize || DEFAULT_CHUNK_BYTES);
  if (!v.ok) throw fail(v.status, v.reason);
  const session = {
    id: crypto.randomBytes(16).toString('hex'),
    name: v.name, type: v.type, size: v.size, chunkSize: v.chunkSize,
    receivedBytes: 0, chunks: [], assembledSha256: null,
    createdAt: new Date().toISOString(), expiresAt: Date.now() + SESSION_TTL_MS,
  };
  sessions.set(session.id, session);
  hashers.set(session.id, crypto.createHash('sha256'));
  await saveSession(store, session);
  return publicSession(session);
}

export function publicSession(s) {
  return {
    id: s.id, name: s.name, type: s.type, size: s.size, chunkSize: s.chunkSize,
    chunkCount: chunkCountFor(s.size, s.chunkSize), maxUploadBytes: MAX_UPLOAD_BYTES,
    receivedBytes: s.receivedBytes || 0, createdAt: s.createdAt,
  };
}

export async function addUploadChunk(store, id, index, data) {
  const session = await getSession(store, id);
  const expectedIndex = session.chunks.length;
  if (!Number.isInteger(index) || index !== expectedIndex) {
    throw fail(409, `Chunks must arrive in order. Expected chunk ${expectedIndex}, got ${index}.`);
  }
  const total = chunkCountFor(session.size, session.chunkSize);
  if (index >= total) throw fail(400, 'This upload has no chunk with that index (file may be empty or already complete).');
  const expectedBytes = Math.min(session.chunkSize, session.size - index * session.chunkSize);
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  if (buffer.length !== expectedBytes) {
    throw fail(400, `Chunk ${index} size mismatch: expected ${expectedBytes} bytes, got ${buffer.length}.`);
  }
  const ref = await store.putUploadPart(session.id, index, buffer);
  const chunkSha = crypto.createHash('sha256').update(buffer).digest('hex');
  session.chunks.push({ index, ref, sha256: chunkSha, size: buffer.length });
  session.receivedBytes += buffer.length;
  const hasher = hashers.get(session.id);
  if (hasher) hasher.update(buffer);
  await saveSession(store, session);
  return {
    id: session.id, index, receivedBytes: session.receivedBytes, size: session.size,
    complete: session.receivedBytes === session.size, chunkCount: total,
  };
}

export async function finalizeUpload(store, id) {
  const session = await getSession(store, id);
  if (session.receivedBytes !== session.size) {
    throw fail(409, `Upload is incomplete: received ${session.receivedBytes} of ${session.size} bytes.`);
  }
  if (!session.assembledSha256) {
    const hasher = hashers.get(session.id);
    if (hasher) {
      session.assembledSha256 = hasher.digest('hex');
    } else {
      // Session survived a restart: rebuild the hash by reading parts back.
      const h = crypto.createHash('sha256');
      for (const chunk of session.chunks) h.update(await store.readUploadPart(session, chunk));
      session.assembledSha256 = h.digest('hex');
    }
  }
  const manifest = {
    id: session.id, name: session.name, type: session.type, size: session.size,
    sha256: session.assembledSha256, chunkSize: session.chunkSize, chunks: session.chunks,
    createdAt: session.createdAt, completedAt: new Date().toISOString(),
    storage: store.mode === 'github' ? 'github' : 'local',
  };
  if (store.mode === 'github') {
    const manifestRef = await store.createGitBlob(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    const entries = session.chunks.map((c) => ({
      path: `${CONFIG.uploadsPrefix}/${session.id}/${partName(c.index)}`,
      mode: '100644', type: 'blob', sha: c.ref,
    }));
    entries.push({ path: `${CONFIG.uploadsPrefix}/${session.id}/manifest.json`, mode: '100644', type: 'blob', sha: manifestRef });
    await store.commitUploadEntries(entries, `Lunaplay: upload ${session.name}`);
  } else {
    await store.writeUploadManifest(session.id, manifest);
  }
  await dropSession(store, session.id);
  return manifest;
}

export async function listUploads(store) {
  const manifests = await store.listUploadManifests();
  return manifests.map((m) => {
    const { chunks, ...rest } = m;
    return { ...rest, chunkCount: Array.isArray(chunks) ? chunks.length : 0, textLike: isTextLikeUpload(m) };
  });
}

export async function getUploadManifest(store, id) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ''))) return null;
  const manifests = await store.listUploadManifests();
  return manifests.find((m) => m.id === id) || null;
}

export function publicManifest(manifest) {
  const { chunks, ...rest } = manifest;
  return { ...rest, chunkCount: Array.isArray(chunks) ? chunks.length : 0, textLike: isTextLikeUpload(manifest) };
}
