import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GithubStore } from '../server/store.js';

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) };
}

function stubFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method || 'GET').toUpperCase(), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function fakeGitHub({ patchStatus = 200 } = {}) {
  return (url, init) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/git/ref/heads/')) return jsonResponse(200, { object: { sha: 'head1' } });
    if (method === 'GET' && url.includes('/git/commits/head1')) return jsonResponse(200, { tree: { sha: 'tree1' } });
    if (method === 'POST' && url.endsWith('/git/trees')) return jsonResponse(201, { sha: 'tree2' });
    if (method === 'POST' && url.endsWith('/git/commits')) return jsonResponse(201, { sha: 'commit2' });
    if (method === 'PATCH' && url.includes('/git/refs/heads/')) {
      return patchStatus === 200 ? jsonResponse(200, { object: { sha: 'commit2' } }) : jsonResponse(patchStatus, { message: 'Not Found' });
    }
    return jsonResponse(404, { message: 'Not Found' });
  };
}

test('commitUploadEntries updates the branch via PATCH /git/refs/... (plural)', async () => {
  const stub = stubFetch(fakeGitHub());
  try {
    const store = new GithubStore({ token: 'test-token', repo: 'me/repo', branch: 'arena/test-branch' });
    const sha = await store.commitUploadEntries(
      [{ path: 'uploads/x/manifest.json', mode: '100644', type: 'blob', sha: 'blob1' }],
      'Lunaplay: upload x.zip',
    );
    assert.equal(sha, 'commit2');
    const patch = stub.calls.find((c) => c.method === 'PATCH');
    assert.ok(patch, 'a PATCH call was made');
    assert.match(patch.url, /\/git\/refs\/heads\/arena\/test-branch$/);
    assert.doesNotMatch(patch.url, /\/git\/ref\/heads\//);
  } finally { stub.restore(); }
});

test('a 404 on the ref PATCH is a failure, never a silent success', async () => {
  const stub = stubFetch(fakeGitHub({ patchStatus: 404 }));
  try {
    const store = new GithubStore({ token: 'test-token', repo: 'me/repo', branch: 'arena/test-branch' });
    await assert.rejects(
      store.commitUploadEntries([{ path: 'uploads/x/manifest.json', mode: '100644', type: 'blob', sha: 'blob1' }], 'msg'),
      /GitHub API 404/,
    );
    const patches = stub.calls.filter((c) => c.method === 'PATCH');
    assert.equal(patches.length, 3); // retried, then gave up loudly
  } finally { stub.restore(); }
});

test('GET 404 still means "absent" (readFile returns null)', async () => {
  const stub = stubFetch(() => jsonResponse(404, { message: 'Not Found' }));
  try {
    const store = new GithubStore({ token: 'test-token', repo: 'me/repo', branch: 'main' });
    assert.equal(await store.readFile('missing.txt'), null);
  } finally { stub.restore(); }
});

test('listUploadManifests uses _treeEntries and parses manifest blobs (regression: missing helper)', async () => {
  const manifest = { id: 'abc123', name: 'x.zip', type: 'application/zip', size: 10, createdAt: '2026-01-01T00:00:00.000Z', chunks: [{ index: 0, ref: 'partblob', sha256: 'beef', size: 10 }] };
  const stub = stubFetch((url, init) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/git/trees/')) {
      return jsonResponse(200, { tree: [
        { path: 'workspace/hello.js', type: 'blob', sha: 'fileblob', size: 5 },
        { path: 'uploads/abc123/manifest.json', type: 'blob', sha: 'manblob', size: 100 },
        { path: 'uploads/abc123/part-000000', type: 'blob', sha: 'partblob', size: 10 },
      ] });
    }
    if (method === 'GET' && url.includes('/git/blobs/manblob')) {
      return jsonResponse(200, { encoding: 'base64', content: Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64') });
    }
    return jsonResponse(404, { message: 'Not Found' });
  });
  try {
    const store = new GithubStore({ token: 'test-token', repo: 'me/repo', branch: 'arena/test-branch' });
    const manifests = await store.listUploadManifests();
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].name, 'x.zip');
    assert.equal(manifests[0].chunks.length, 1);
    const files = await store.listFiles(true);
    assert.deepEqual(files.map((f) => f.path), ['hello.js']);
  } finally { stub.restore(); }
});
