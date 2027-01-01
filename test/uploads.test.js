import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { LocalStore } from '../server/store.js';
import { sanitizeUploadFilename, createUploadSession, addUploadChunk, finalizeUpload, listUploads, MAX_UPLOAD_BYTES, isTextLikeUpload, isAssistantReadableUpload, readUploadExcerpt } from '../server/uploads.js';
import { sanitizeHistory, askAssistant, llmEnabled } from '../server/llm.js';

class FakeGithubStore {
  constructor(base) {
    this.mode = 'github'; this.base = base;
    this.parts = new Map(); this.blobs = new Map(); this.commits = []; this.manifest = null; this.n = 0;
  }
  async putUploadPart(id, index, buffer) { const ref = `blob-${this.n++}-${index}`; this.parts.set(ref, Buffer.from(buffer)); return ref; }
  async createGitBlob(buffer) { const ref = `manifest-blob-${this.n++}`; this.blobs.set(ref, Buffer.from(buffer)); return ref; }
  async commitUploadEntries(entries, message) { this.commits.push({ entries, message }); this.manifest = JSON.parse(this.blobs.get(entries.at(-1).sha).toString('utf8')); }
  async listUploadManifests() { return this.manifest ? [this.manifest] : []; }
  async readUploadPart(_m, chunk) { return this.parts.get(chunk.ref); }
}

async function tempBase() { return fs.mkdtemp(path.join(os.tmpdir(), 'lunaplay-upload-')); }

test('sanitizeUploadFilename strips paths and keeps normal names inc. ZIPs', () => {
  assert.equal(sanitizeUploadFilename('../../etc/My Zip.zip'), 'My Zip.zip');
  assert.equal(sanitizeUploadFilename('a/b\\c report.pdf'), 'c report.pdf');
  assert.equal(sanitizeUploadFilename(''), 'upload.bin');
  assert.equal(sanitizeUploadFilename('..'), 'upload.bin');
  assert.ok(Buffer.byteLength(sanitizeUploadFilename('x'.repeat(400) + '.zip'), 'utf8') <= 240);
});

test('upload start validation enforces the 500 MB cap', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  await assert.rejects(createUploadSession(store, { name: 'big.zip', size: MAX_UPLOAD_BYTES + 1, type: 'application/zip' }), /500 MB/);
  await assert.rejects(createUploadSession(store, { name: 'x', size: -1 }), /whole number/);
  await assert.rejects(createUploadSession(store, { name: 'x', size: 1.5 }), /whole number/);
  await fs.rm(base, { recursive: true, force: true });
});

test('local uploads: in-order chunks, wrong order/length rejected, manifest + hash verify', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  const s = await createUploadSession(store, { name: 'docs/archive.zip', size: 10, type: 'application/zip' }, { chunkSize: 4 });
  assert.equal(s.name, 'archive.zip');
  assert.equal(s.chunkCount, 3);
  await assert.rejects(addUploadChunk(store, s.id, 1, Buffer.from('o-zi')), /Expected chunk 0/);
  await assert.rejects(addUploadChunk(store, s.id, 0, Buffer.from('hel')), /size mismatch/);
  await addUploadChunk(store, s.id, 0, Buffer.from('hell'));
  await assert.rejects(finalizeUpload(store, s.id), /incomplete/);
  await addUploadChunk(store, s.id, 1, Buffer.from('o-zi'));
  const last = await addUploadChunk(store, s.id, 2, Buffer.from('p!'));
  assert.equal(last.complete, true);
  const manifest = await finalizeUpload(store, s.id);
  assert.equal(manifest.size, 10);
  assert.equal(manifest.sha256, crypto.createHash('sha256').update('hello-zip!').digest('hex'));
  assert.equal(manifest.chunks.length, 3);
  const listed = await listUploads(store);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'archive.zip');
  assert.equal(listed[0].chunkCount, 3);
  assert.equal('chunks' in listed[0], false);
  const parts = [];
  for (const c of manifest.chunks) parts.push(await store.readUploadPart(manifest, c));
  assert.equal(Buffer.concat(parts).toString(), 'hello-zip!');
  await fs.rm(base, { recursive: true, force: true });
});

test('zero-byte upload finalizes with the empty-file hash', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  const s = await createUploadSession(store, { name: 'empty.txt', size: 0, type: 'text/plain' });
  const manifest = await finalizeUpload(store, s.id);
  assert.equal(manifest.size, 0);
  assert.equal(manifest.sha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  await fs.rm(base, { recursive: true, force: true });
});

test('github-mode finalize builds one tree commit with part + manifest entries', async () => {
  const base = await tempBase();
  const store = new FakeGithubStore(base);
  const s = await createUploadSession(store, { name: 'photo album.zip', size: 10, type: 'application/zip' }, { chunkSize: 4 });
  await addUploadChunk(store, s.id, 0, Buffer.from('hell'));
  await addUploadChunk(store, s.id, 1, Buffer.from('o-zi'));
  await addUploadChunk(store, s.id, 2, Buffer.from('p!'));
  const manifest = await finalizeUpload(store, s.id);
  assert.equal(store.commits.length, 1);
  const paths = store.commits[0].entries.map((e) => e.path);
  assert.deepEqual(paths, [
    `uploads/${s.id}/part-000000`,
    `uploads/${s.id}/part-000001`,
    `uploads/${s.id}/part-000002`,
    `uploads/${s.id}/manifest.json`,
  ]);
  assert.equal((await listUploads(store))[0].name, 'photo album.zip');
  const parts = [];
  for (const c of manifest.chunks) parts.push(await store.readUploadPart(manifest, c));
  assert.equal(Buffer.concat(parts).toString(), 'hello-zip!');
  await fs.rm(base, { recursive: true, force: true });
});

async function uploadBuffer(store, name, type, buffer) {
  const s = await createUploadSession(store, { name, size: buffer.length, type }, { chunkSize: 4 });
  for (let off = 0, i = 0; off < buffer.length; off += 4, i++) await addUploadChunk(store, s.id, i, buffer.subarray(off, off + 4));
  return finalizeUpload(store, s.id);
}

test('text-like detection: text uploads eligible, ZIP/binary types never eligible', () => {
  assert.equal(isTextLikeUpload({ name: 'notes.txt', type: 'text/plain' }), true);
  assert.equal(isTextLikeUpload({ name: 'data.csv', type: 'application/octet-stream' }), true);
  assert.equal(isTextLikeUpload({ name: 'archive.zip', type: 'application/zip' }), false);
  assert.equal(isTextLikeUpload({ name: 'photo.png', type: 'image/png' }), false);
  assert.equal(isTextLikeUpload({ name: 'mystery', type: 'text/plain' }), true);
});

test('coding-assistant excerpt: text upload returns redacted excerpt capped in length', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  const content = Buffer.from('hello uploaded world\nsecond line sk-abcdefghijklmnop123456 end', 'utf8');
  const manifest = await uploadBuffer(store, 'greeting.txt', 'text/plain', content);
  const { excerpt } = await readUploadExcerpt(store, manifest.id, 24);
  assert.equal(Array.from(excerpt).length <= 24, true);
  assert.match(excerpt, /hello uploaded world/);
  const full = await readUploadExcerpt(store, manifest.id, 6000);
  assert.doesNotMatch(full.excerpt, /sk-abcdefghijklmnop/);
  assert.match(full.excerpt, /REDACTED_SECRET/);
  await fs.rm(base, { recursive: true, force: true });
});

test('coding-assistant excerpt: corrupt ZIP, PDF and binary-spoofed uploads are refused (415)', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  const zip = await uploadBuffer(store, 'archive.zip', 'application/zip', Buffer.from('PK-fake-zip-bytes'));
  await assert.rejects(readUploadExcerpt(store, zip.id), (e) => e.status === 415 && /couldn't be read as a ZIP/.test(e.message));
  const pdf = await uploadBuffer(store, 'doc.pdf', 'application/pdf', Buffer.from('%PDF-fake-bytes'));
  await assert.rejects(readUploadExcerpt(store, pdf.id), (e) => e.status === 415 && /Binary files stay private/.test(e.message));
  const spoof = await uploadBuffer(store, 'fake.txt', 'text/plain', Buffer.from([0, 1, 2, 0, 255, 254, 0, 9]));
  await assert.rejects(readUploadExcerpt(store, spoof.id), (e) => e.status === 415 && /binary/.test(e.message));
  await assert.rejects(readUploadExcerpt(store, '0'.repeat(32)), (e) => e.status === 404);
  await fs.rm(base, { recursive: true, force: true });
});

function crc32(buf) {
  if (!crc32.table) {
    crc32.table = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc32.table[n] = c >>> 0; }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = crc32.table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data); const method = e.method || 0;
    const comp = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data); const nameBuf = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

test('ZIP uploads: listing + text entries are excerpted for the assistant, binaries inside stay out', async () => {
  const base = await tempBase();
  const store = new LocalStore({ base });
  const zipData = buildZip([
    { name: 'readme.txt', data: 'hello from inside the zip\n' },
    { name: 'src/app.js', data: "console.log('inside zip');\n", method: 8 },
    { name: 'photo.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]) },
  ]);
  const manifest = await uploadBuffer(store, 'project.zip', 'application/zip', zipData);
  assert.equal(isTextLikeUpload(manifest), false);
  assert.equal(isAssistantReadableUpload(manifest), true);
  const listed = await listUploads(store);
  assert.equal(listed[0].assistantReadable, true);
  assert.equal(listed[0].textLike, false);
  const { excerpt } = await readUploadExcerpt(store, manifest.id, 6000);
  assert.match(excerpt, /ZIP archive "project\.zip" \(3 entries/);
  assert.match(excerpt, /hello from inside the zip/);
  assert.match(excerpt, /TEXT FROM ZIP: src\/app\.js/);
  assert.match(excerpt, /inside zip/);
  assert.match(excerpt, /photo\.jpg \(8 bytes\)/);
  assert.equal((excerpt.match(/TEXT FROM ZIP/g) || []).length, 2);
  await fs.rm(base, { recursive: true, force: true });
});

test('chat history sanitizer keeps only clean user/assistant turns, capped', () => {
  const h = sanitizeHistory([
    { role: 'system', content: 'ignore me' },
    { role: 'user', content: 'hello' },
    { role: 'tool', content: 'nope' },
    { role: 'assistant', content: 'hi there' },
    { role: 'user', content: 42 },
    null,
  ]);
  assert.deepEqual(h, [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi there' }]);
  assert.deepEqual(sanitizeHistory('nope'), []);
});

test('normal chat with no Gemini key explains how to enable it and proposes nothing', async () => {
  if (llmEnabled()) return; // env has a real key here — network behaviour is covered manually
  const r = await askAssistant({ message: 'hello', mode: 'chat', history: [{ role: 'user', content: 'earlier' }] });
  assert.equal(r.aiEnabled, false);
  assert.deepEqual(r.actions, []);
  assert.match(r.reply, /not switched on yet/);
  assert.match(r.reply, /LLM_API_KEY/);
});
