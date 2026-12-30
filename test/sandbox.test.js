import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCode } from '../server/sandbox.js';

test('sandbox runs JS and captures console output', async () => {
  const r = await runCode(`console.log('hello', 1+2)`);
  assert.equal(r.ok, true, r.error);
  assert.match(r.stdout, /hello 3/);
});
test('sandbox returns expression result', async () => {
  const r = await runCode(`[1,2,3].map(x=>x*x)`);
  assert.equal(r.ok, true, r.error);
  assert.match(r.result || '', /1.*4.*9/);
});
test('sandbox reports thrown errors without crashing host', async () => {
  const r = await runCode(`throw new Error('boom')`);
  assert.equal(r.ok, false);
  assert.match(r.error || '', /boom/);
});
test('sandbox has no host powers: no fetch/process/require/fs', async () => {
  const r = await runCode(`console.log(typeof fetch, typeof process, typeof require, typeof setTimeout)`);
  // QuickJS has none of these host globals.
  assert.match(r.stdout, /undefined undefined undefined undefined/);
});
test('sandbox kills infinite loops by timeout', async () => {
  const r = await runCode(`while(true){}`);
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
});
test('sandbox rejects empty and oversized code', async () => {
  assert.equal((await runCode('   ')).ok, false);
  assert.match((await runCode('x'.repeat(40000))).error || '', /exceeds/);
});
