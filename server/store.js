// Durable file store. Two backends behind one interface:
//  - LocalStore: files on disk (ephemeral on Render Free — fine for trying it out)
//  - GithubStore: files in your GitHub repo (durable — recommended for real use)
// The server never touches the host filesystem outside these roots.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG } from './config.js';

export const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

function localRoot(prefix) {
  const base = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  return path.join(base, prefix);
}
async function ensureDir(d) { await fs.mkdir(d, { recursive: true }); }
function safeJoin(root, rel) {
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Path escapes workspace.');
  return full;
}

export class LocalStore {
  constructor(opts = {}) {
    this.mode = 'local';
    this.base = opts.base || process.env.DATA_DIR || path.join(process.cwd(), 'data');
    this.wsRoot = path.join(this.base, CONFIG.workspacePrefix);
    this.uploadsRoot = path.join(this.base, CONFIG.uploadsPrefix);
    this.auditFile = path.join(this.base, CONFIG.auditPath);
  }
  async listFiles() {
    await ensureDir(this.wsRoot);
    const out = [];
    const walk = async (dir, rel) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile()) {
          const st = await fs.stat(path.join(dir, e.name));
          out.push({ path: r, size: st.size, updatedAt: st.mtime.toISOString() });
        }
      }
    };
    await walk(this.wsRoot, '');
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }
  async readFile(rel) {
    try {
      const content = await fs.readFile(safeJoin(this.wsRoot, rel), 'utf8');
      return { path: rel, content, size: Buffer.byteLength(content), sha: sha256(content) };
    } catch { return null; }
  }
  async writeFile(rel, content, _msg) {
    const full = safeJoin(this.wsRoot, rel);
    await ensureDir(path.dirname(full));
    await fs.writeFile(full, content, 'utf8');
    return { path: rel, size: Buffer.byteLength(content), sha: sha256(content) };
  }
  async deleteFile(rel) {
    try { await fs.unlink(safeJoin(this.wsRoot, rel)); return true; } catch { return false; }
  }
  // --- chunked binary uploads (local demo backend) ---
  async putUploadPart(id, index, buffer) {
    const dir = path.join(this.uploadsRoot, id);
    await ensureDir(dir);
    const ref = `part-${String(index).padStart(6, '0')}`;
    await fs.writeFile(path.join(dir, ref), buffer);
    return ref;
  }
  async writeUploadManifest(id, manifest) {
    const dir = path.join(this.uploadsRoot, id);
    await ensureDir(dir);
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }
  async listUploadManifests() {
    let entries;
    try { entries = await fs.readdir(this.uploadsRoot, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try { out.push(JSON.parse(await fs.readFile(path.join(this.uploadsRoot, e.name, 'manifest.json'), 'utf8'))); } catch {}
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  async readUploadPart(manifest, chunk) {
    return fs.readFile(path.join(this.uploadsRoot, manifest.id, path.basename(String(chunk.ref || ''))));
  }
  async appendAudit(line) {
    await ensureDir(path.dirname(this.auditFile));
    await fs.appendFile(this.auditFile, line + '\n', 'utf8');
  }
  async readAudit(limit = 100) {
    try {
      const txt = await fs.readFile(this.auditFile, 'utf8');
      const lines = txt.trim().split('\n').filter(Boolean).slice(-limit);
      return lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
    } catch { return []; }
  }
}

export class GithubStore {
  constructor(opts = {}) {
    this.mode = 'github';
    this.token = opts.token ?? CONFIG.githubToken;
    this.repo = opts.repo ?? CONFIG.githubRepo; // "owner/repo"
    this.branch = opts.branch ?? CONFIG.githubBranch;
    this.prefix = CONFIG.workspacePrefix;
    this.uploadsPrefix = CONFIG.uploadsPrefix;
    this.api = 'https://api.github.com';
    this._listCache = { at: 0, files: [] };
    this._fileCache = new Map();
  }
  _headers() {
    return { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'lunaplay' };
  }
  async _fetch(url, init = {}) {
    const res = await fetch(url, { ...init, headers: { ...this._headers(), ...(init.headers || {}) } });
    // 404 means "absent" only for GETs. For writes it is a real failure and
    // must throw — treating it as success once silently lost an upload.
    if (res.status === 404 && (!init.method || String(init.method).toUpperCase() === 'GET')) return null;
    if (!res.ok) throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? null : res.json();
  }
  _contentUrl(rel) { return `${this.api}/repos/${this.repo}/contents/${encodeURI(rel)}`; }
  async _treeEntries() {
    const tree = await this._fetch(`${this.api}/repos/${this.repo}/git/trees/${encodeURIComponent(this.branch)}?recursive=1`);
    return (tree && tree.tree) || [];
  }
  async listFiles(force = false) {
    if (!force && Date.now() - this._listCache.at < CONFIG.cacheTtlMs) return this._listCache.files;
    const entries = await this._treeEntries();
    const files = entries
      .filter((t) => t.type === 'blob' && t.path.startsWith(this.prefix + '/'))
      .map((t) => ({ path: t.path.slice(this.prefix.length + 1), size: t.size || 0, sha: t.sha }))
      .sort((a, b) => a.path.localeCompare(b.path));
    this._listCache = { at: Date.now(), files };
    return files;
  }
  async readFile(rel) {
    const cached = this._fileCache.get(rel);
    if (cached) return cached;
    const j = await this._fetch(`${this._contentUrl(`${this.prefix}/${rel}`)}?ref=${encodeURIComponent(this.branch)}`);
    if (!j) return null;
    const content = Buffer.from(j.content.replace(/\n/g, ''), 'base64').toString('utf8');
    const out = { path: rel, content, size: Buffer.byteLength(content), sha: j.sha };
    this._fileCache.set(rel, out);
    return out;
  }
  async _put(fullPath, content, message, sha) {
    const body = { message: message || `Lunaplay: update ${fullPath}`, content: Buffer.from(content, 'utf8').toString('base64'), branch: this.branch };
    if (sha) body.sha = sha;
    const j = await this._fetch(this._contentUrl(fullPath), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    this._listCache.at = 0; this._fileCache.delete(fullPath.replace(this.prefix + '/', ''));
    return j;
  }
  async writeFile(rel, content, message) {
    const existing = await this.readFile(rel).catch(() => null);
    await this._put(`${this.prefix}/${rel}`, content, message, existing ? existing.sha : undefined);
    return { path: rel, size: Buffer.byteLength(content), sha: sha256(content) };
  }
  async deleteFile(rel) {
    const existing = await this.readFile(rel);
    if (!existing) return false;
    await this._fetch(this._contentUrl(`${this.prefix}/${rel}`), { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: `Lunaplay: delete ${rel}`, sha: existing.sha, branch: this.branch }) });
    this._listCache.at = 0; this._fileCache.delete(rel);
    return true;
  }
  // --- chunked binary uploads (GitHub Git Data API) ---
  // Each chunk is stored as its own Git blob (<=4 MB, well under GitHub's
  // 100 MB object limit), then one tree+commit references all parts plus a
  // manifest. This is how a file larger than the Contents API limit
  // (and up to the 500 MB app limit) can live in a normal repo.
  _branchRefPath() {
    return this.branch.split('/').map(encodeURIComponent).join('/');
  }
  async createGitBlob(buffer) {
    const j = await this._fetch(`${this.api}/repos/${this.repo}/git/blobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: Buffer.from(buffer).toString('base64'), encoding: 'base64' }),
    });
    if (!j || !j.sha) throw new Error('GitHub blob creation failed.');
    return j.sha;
  }
  async getGitBlobBuffer(sha) {
    const j = await this._fetch(`${this.api}/repos/${this.repo}/git/blobs/${encodeURIComponent(sha)}`);
    if (!j) return null;
    if (j.encoding === 'base64') return Buffer.from(String(j.content || '').replace(/\n/g, ''), 'base64');
    return Buffer.from(String(j.content || ''), 'utf8');
  }
  async putUploadPart(_id, _index, buffer) {
    return this.createGitBlob(buffer);
  }
  async commitUploadEntries(entries, message) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ref = await this._fetch(`${this.api}/repos/${this.repo}/git/ref/heads/${this._branchRefPath()}`);
        if (!ref || !ref.object || !ref.object.sha) throw new Error(`GitHub branch not found: ${this.branch}`);
        const headSha = ref.object.sha;
        const headCommit = await this._fetch(`${this.api}/repos/${this.repo}/git/commits/${headSha}`);
        const newTree = await this._fetch(`${this.api}/repos/${this.repo}/git/trees`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base_tree: headCommit.tree.sha, tree: entries }),
        });
        const newCommit = await this._fetch(`${this.api}/repos/${this.repo}/git/commits`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, tree: newTree.sha, parents: [headSha] }),
        });
        // NB: update-ref is PATCH /git/refs/... (plural). The singular form
        // used for GETs returns 404 here.
        await this._fetch(`${this.api}/repos/${this.repo}/git/refs/heads/${this._branchRefPath()}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sha: newCommit.sha, force: false }),
        });
        this._listCache.at = 0; this._fileCache.clear();
        return newCommit.sha;
      } catch (e) { lastError = e; }
    }
    throw lastError;
  }
  async listUploadManifests() {
    const entries = await this._treeEntries();
    const manifests = [];
    for (const t of entries) {
      if (t.type !== 'blob' || !t.path.startsWith(this.uploadsPrefix + '/') || !t.path.endsWith('/manifest.json')) continue;
      try {
        const buf = await this.getGitBlobBuffer(t.sha);
        if (buf) manifests.push(JSON.parse(buf.toString('utf8')));
      } catch {}
    }
    return manifests.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  async readUploadPart(_manifest, chunk) {
    return this.getGitBlobBuffer(chunk.ref);
  }
  async appendAudit(line) {
    // Append = read existing (or empty) + write back. Fine at this scale; every entry is logged.
    let current = ''; let sha;
    const j = await this._fetch(`${this._contentUrl(CONFIG.auditPath)}?ref=${encodeURIComponent(this.branch)}`);
    if (j) { current = Buffer.from(j.content.replace(/\n/g, ''), 'base64').toString('utf8'); sha = j.sha; }
    const next = current ? current.replace(/\n?$/, '\n') + line + '\n' : line + '\n';
    await this._put(CONFIG.auditPath, next, 'Lunaplay: audit log', sha);
  }
  async readAudit(limit = 100) {
    const j = await this._fetch(`${this._contentUrl(CONFIG.auditPath)}?ref=${encodeURIComponent(this.branch)}`);
    if (!j) return [];
    const txt = Buffer.from(j.content.replace(/\n/g, ''), 'base64').toString('utf8');
    return txt.trim().split('\n').filter(Boolean).slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
  }
}

export function createStore() {
  return CONFIG.storeMode === 'github' && CONFIG.githubToken && CONFIG.githubRepo
    ? new GithubStore()
    : new LocalStore();
}
