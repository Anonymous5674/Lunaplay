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
import { createInflateRaw } from 'node:zlib';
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

export function isZipUpload(manifest = {}) {
  const ext = path.extname(String(manifest.name || '')).toLowerCase();
  const mime = String(manifest.type || '').split(';')[0].trim().toLowerCase();
  return ext === '.zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed';
}
// Uploads the coding assistant may receive (as excerpted text): text-like
// files directly, ZIP archives via their extracted text entries.
export function isAssistantReadableUpload(manifest = {}) {
  return isTextLikeUpload(manifest) || isZipUpload(manifest);
}

// Decode a byte sample as text, or return null if it looks binary.
function tryDecodeText(sample) {
  if (!sample || sample.length === 0) return '';
  if (sample.includes(0)) return null;
  let controls = 0;
  for (const b of sample) if ((b < 32 && b !== 9 && b !== 10 && b !== 13) || b === 127) controls++;
  if (controls / sample.length > 0.02) return null;
  const text = new StringDecoder('utf8').write(sample);
  const replacements = (text.match(/\uFFFD/g) || []).length;
  if (replacements > Math.max(10, text.length * 0.01)) return null;
  return text;
}

// Read a bounded excerpt of an uploaded file for the coding assistant:
// text files directly; ZIP archives as a listing plus excerpts of their
// text entries (parsed/inflated in memory only — never written to disk,
// never executed). Throws 404 (unknown) or 415 (unsupported/binary/corrupt).
async function readUploadRange(store, manifest, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const end = start + length;
  const parts = [];
  for (const chunk of manifest.chunks || []) {
    const chunkStart = chunk.index * manifest.chunkSize;
    const chunkEnd = chunkStart + chunk.size;
    if (chunkEnd <= start || chunkStart >= end) continue;
    const buf = await store.readUploadPart(manifest, chunk);
    if (!buf) throw fail(404, `Stored part ${chunk.index} of that upload is missing.`);
    parts.push(buf.subarray(Math.max(start, chunkStart) - chunkStart, Math.min(end, chunkEnd) - chunkStart));
  }
  return Buffer.concat(parts);
}

function inflateRawSample(data, maxBytes) {
  if (!data.length) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve) => {
    const inflater = createInflateRaw();
    const parts = []; let total = 0; let settled = false;
    const done = () => { if (settled) return; settled = true; resolve(Buffer.concat(parts)); };
    inflater.on('data', (chunk) => {
      if (total < maxBytes) { const take = chunk.subarray(0, maxBytes - total); parts.push(take); total += take.length; }
      if (total >= maxBytes) { inflater.destroy(); done(); }
    });
    inflater.on('end', done);
    inflater.on('error', done); // truncated stream: keep whatever decoded so far
    inflater.end(data);
  });
}

async function readZipUploadExcerpt(store, manifest, maxChars) {
  const corrupt = () => fail(415, `"${manifest.name}" couldn't be read as a ZIP archive, so it cannot be sent to Gemini.`);
  if (!manifest.size) throw corrupt();
  const tailLen = Math.min(manifest.size, 65557 + 22);
  const tail = await readUploadRange(store, manifest, manifest.size - tailLen, tailLen);
  let eocd = null;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50) continue;
    if (i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      eocd = { pos: i, entries: tail.readUInt16LE(i + 10), cdSize: tail.readUInt32LE(i + 12), cdOffset: tail.readUInt32LE(i + 16) };
      break;
    }
  }
  if (!eocd) throw corrupt();
  if (eocd.entries === 0xffff || eocd.cdSize === 0xffffffff || eocd.cdOffset === 0xffffffff) {
    const locPos = manifest.size - tailLen + eocd.pos - 20;
    if (locPos < 0) throw corrupt();
    const loc = await readUploadRange(store, manifest, locPos, 20);
    if (loc.length < 20 || loc.readUInt32LE(0) !== 0x07064b50) throw corrupt();
    const recOffset = Number(loc.readBigUInt64LE(8));
    const rec = await readUploadRange(store, manifest, recOffset, 56);
    if (rec.length < 56 || rec.readUInt32LE(0) !== 0x06064b50) throw corrupt();
    eocd = { entries: Number(rec.readBigUInt64LE(32)), cdSize: Number(rec.readBigUInt64LE(40)), cdOffset: Number(rec.readBigUInt64LE(48)) };
  }
  if (!Number.isSafeInteger(eocd.entries) || eocd.entries > 10000) throw fail(415, 'That ZIP has too many entries to send to Gemini.');
  if (!Number.isSafeInteger(eocd.cdSize) || eocd.cdSize > 8 * 1024 * 1024 || eocd.cdOffset + eocd.cdSize > manifest.size) throw corrupt();
  const cd = await readUploadRange(store, manifest, eocd.cdOffset, eocd.cdSize);
  const entries = [];
  let p = 0;
  while (p + 46 <= cd.length) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw corrupt();
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    let compSize = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    let offset = cd.readUInt32LE(p + 42);
    const fnLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const nameStart = p + 46;
    const extraStart = nameStart + fnLen;
    const entryEnd = extraStart + extraLen + commentLen;
    if (entryEnd > cd.length) throw corrupt();
    if (size === 0xffffffff || compSize === 0xffffffff || offset === 0xffffffff) {
      let ep = extraStart;
      while (ep + 4 <= extraStart + extraLen) {
        const id = cd.readUInt16LE(ep); const sz = cd.readUInt16LE(ep + 2);
        if (id === 0x0001) {
          let vp = ep + 4;
          if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(vp)); vp += 8; }
          if (compSize === 0xffffffff) { compSize = Number(cd.readBigUInt64LE(vp)); vp += 8; }
          if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(vp)); vp += 8; }
        }
        ep += 4 + sz;
      }
    }
    const name = cd.subarray(nameStart, nameStart + fnLen).toString('utf8').replace(/[\u0000-\u001f\u007f]/g, ' ');
    entries.push({ name, flags, method, compSize, size, offset, directory: name.endsWith('/') });
    p = entryEnd;
  }
  const cleanName = (n) => String(n).replace(/\s+/g, ' ').trim();
  const lines = [
    `ZIP archive "${manifest.name}" (${entries.length} entries, ${manifest.size} bytes compressed).`,
    'Entry listing:',
    ...entries.slice(0, 100).map((e) => `- ${cleanName(e.name)} (${e.size} bytes${e.directory ? ', directory' : isTextLikeUpload({ name: e.name, type: '' }) ? ', text' : ''})`),
  ];
  if (entries.length > 100) lines.push(`... and ${entries.length - 100} more entries not listed.`);
  let out = lines.join('\n');
  const sections = [];
  let attempts = 0;
  for (const entry of entries) {
    if (attempts >= 20 || Array.from(out).length >= maxChars) break;
    const base = entry.name.split('/').pop() || '';
    if (entry.directory || entry.name.startsWith('__MACOSX/') || base.startsWith('._')) continue;
    if (!isTextLikeUpload({ name: entry.name, type: '' })) continue;
    if (entry.flags & 0x1) continue; // encrypted
    if (entry.method !== 0 && entry.method !== 8) continue;
    attempts++;
    try {
      const local = await readUploadRange(store, manifest, entry.offset, 30);
      if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) continue;
      const dataStart = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      let sample;
      if (entry.method === 0) {
        sample = await readUploadRange(store, manifest, dataStart, Math.min(entry.size, 65536));
      } else {
        const comp = await readUploadRange(store, manifest, dataStart, Math.min(entry.compSize, 2 * 1024 * 1024));
        sample = await inflateRawSample(comp, 65536);
      }
      const decoded = tryDecodeText(sample);
      if (decoded === null || !decoded) continue;
      const text = Array.from(decoded).slice(0, 4000).join('');
      sections.push(`--- TEXT FROM ZIP: ${cleanName(entry.name)} ---\n${text}`);
    } catch { continue; }
  }
  if (sections.length) out += '\n' + sections.join('\n');
  else out += '\nNo text-file contents could be extracted from this archive (binary or unsupported entries only).';
  return redactSecrets(Array.from(out).slice(0, maxChars).join(''));
}

// Read a bounded, secret-redacted text excerpt of an uploaded file for the
// coding assistant. Throws 404 (unknown) or 415 (binary / non-text type).
export async function readUploadExcerpt(store, id, maxChars = 6000) {
  const manifest = await getUploadManifest(store, id);
  if (!manifest) throw fail(404, 'That uploaded file was not found.');
  if (isZipUpload(manifest)) {
    return { manifest, excerpt: await readZipUploadExcerpt(store, manifest, maxChars) };
  }
  if (!isTextLikeUpload(manifest)) {
    throw fail(415, `"${manifest.name}" is not a text-type or ZIP upload, so it cannot be sent to Gemini. Binary files stay private.`);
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
  const text = tryDecodeText(sample);
  if (text === null) throw fail(415, `"${manifest.name}" looks binary, so it cannot be sent to Gemini.`);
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
    manifest.commitSha = await store.commitUploadEntries(entries, `Lunaplay: upload ${session.name}`);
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
    return { ...rest, chunkCount: Array.isArray(chunks) ? chunks.length : 0, textLike: isTextLikeUpload(m), assistantReadable: isAssistantReadableUpload(m) };
  });
}

export async function getUploadManifest(store, id) {
  if (!/^[a-f0-9]{32}$/.test(String(id || ''))) return null;
  const manifests = await store.listUploadManifests();
  return manifests.find((m) => m.id === id) || null;
}

export function publicManifest(manifest) {
  const { chunks, ...rest } = manifest;
  return { ...rest, chunkCount: Array.isArray(chunks) ? chunks.length : 0, textLike: isTextLikeUpload(manifest), assistantReadable: isAssistantReadableUpload(manifest) };
}
