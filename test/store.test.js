import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../server/store.js';
import { Approvals } from '../server/approvals.js';

async function tempStore() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'lunaplay-test-'));
  return { store: new LocalStore({ base }), base };
}
test('LocalStore writes, lists, reads and deletes', async () => {
  const { store, base } = await tempStore();
  await store.writeFile('notes/a.txt', 'hello');
  assert.deepEqual((await store.listFiles()).map((f) => f.path), ['notes/a.txt']);
  assert.equal((await store.readFile('notes/a.txt')).content, 'hello');
  await store.appendAudit(JSON.stringify({ action: 'x' }));
  assert.equal((await store.readAudit(10)).length, 1);
  assert.equal(await store.deleteFile('notes/a.txt'), true);
  assert.equal((await store.listFiles()).length, 0);
  await fs.rm(base, { recursive: true, force: true });
});
test('Approvals: delete needs approval, deny keeps file, approve deletes', async () => {
  const { store, base } = await tempStore();
  await store.writeFile('keep.js', 'console.log(1)');
  const audit = { log: async () => {} };
  const ap = new Approvals(store, audit, async () => ({ count: 1, total: 10 }));
  const { proposal } = await ap.create({ kind: 'file_delete', path: 'keep.js', reason: 'test', actor: 'user' });
  assert.equal(proposal.status, 'pending');
  assert.ok(await store.readFile('keep.js'), 'still there before approval');
  await ap.deny(proposal.id, 'user');
  assert.ok(await store.readFile('keep.js'), 'still there after deny');
  const second = await ap.create({ kind: 'file_delete', path: 'keep.js', reason: 'test2', actor: 'user' });
  await ap.approve(second.proposal.id, 'user');
  assert.equal(await store.readFile('keep.js'), null);
  await fs.rm(base, { recursive: true, force: true });
});
test('Approvals: self-improvement never overwrites server code, lands in assistant/', async () => {
  const { store, base } = await tempStore();
  const audit = { log: async () => {} };
  const ap = new Approvals(store, audit, async () => ({ count: 0, total: 0 }));
  const { proposal } = await ap.create({ kind: 'self_improvement', path: 'assistant/patch.md', content: '# idea\nbe nicer', reason: 'test', actor: 'assistant' });
  const out = await ap.approve(proposal.id, 'user');
  assert.match(out.result.appliedAsNote, /^assistant\//);
  assert.match((await store.readFile('assistant/patch.md')).content, /Self-improvement proposal/);
  await fs.rm(base, { recursive: true, force: true });
});
