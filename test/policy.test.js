import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePath, checkFileWrite, findSecret } from '../server/policy.js';

test('normalizePath accepts normal workspace paths', () => {
  assert.equal(normalizePath('notes/hello.js'), 'notes/hello.js');
  assert.equal(normalizePath('data.json'), 'data.json');
  assert.equal(normalizePath('assistant/idea.md'), 'assistant/idea.md');
});
test('normalizePath rejects traversal, dotfiles, server code and bad types', () => {
  for (const p of ['../secret.js', 'a/../../b.js', '.env', 'server/index.js', 'public/app.js', 'x.exe', 'a\\b.js', '/etc/passwd.js', '.lunaplay/audit.jsonl', '']) {
    assert.equal(normalizePath(p), null, p);
  }
});
test('checkFileWrite enforces size and secret rules', () => {
  assert.equal(checkFileWrite('a.js', 'x'.repeat(70 * 1024)).ok, false);
  assert.match(checkFileWrite('a.js', 'key sk-abcdefghijklmnop123456').reason || '', /Blocked|API key/);
  assert.equal(checkFileWrite('ok.js', 'console.log(1)').ok, true);
});
test('findSecret spots common credentials', () => {
  assert.ok(findSecret('ghp_' + 'a'.repeat(30)));
  assert.ok(findSecret('-----BEGIN PRIVATE KEY-----'));
  assert.equal(findSecret('hello world'), null);
});
