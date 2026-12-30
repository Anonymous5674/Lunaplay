// Host-side sandbox runner: one fresh worker per run, hard timeout kill, size caps.
import { Worker } from 'node:worker_threads';
import { CONFIG } from './config.js';
import { redactSecrets } from './policy.js';

let queue = Promise.resolve();
let runs = 0;

async function runOnce(code) {
  const { sandboxTimeoutMs, sandboxMemoryBytes, sandboxMaxStackBytes, maxOutputChars, maxCodeChars } = CONFIG.limits;
  if (typeof code !== 'string' || !code.trim()) return { ok: false, stdout: '', error: 'Code is empty.', durationMs: 0, timedOut: false, outputTruncated: false, result: null };
  if (code.length > maxCodeChars) return { ok: false, stdout: '', error: `Code exceeds ${maxCodeChars} character limit.`, durationMs: 0, timedOut: false, outputTruncated: false, result: null };
  runs++;
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./sandbox-worker.js', import.meta.url), { type: 'module' });
    let settled = false;
    const finish = (res) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve({ ...res, stdout: redactSecrets(String(res.stdout || '')).slice(0, maxOutputChars), error: res.error ? redactSecrets(String(res.error)).slice(0, 2000) : null });
    };
    const timer = setTimeout(() => finish({ ok: false, stdout: '', error: `Sandbox timed out after ${sandboxTimeoutMs} ms (infinite loop or too slow). Worker killed.`, durationMs: sandboxTimeoutMs, timedOut: true, outputTruncated: false, result: null }), sandboxTimeoutMs + 800);
    worker.once('message', (m) => finish({ ok: !!m.ok, stdout: m.stdout || '', error: m.error || null, durationMs: m.durationMs || 0, timedOut: !!m.timedOut, outputTruncated: !!m.outputTruncated, result: m.result ?? null }));
    worker.once('error', (e) => finish({ ok: false, stdout: '', error: `Sandbox worker crashed: ${e.message}`, durationMs: 0, timedOut: false, outputTruncated: false, result: null }));
    worker.once('messageerror', () => finish({ ok: false, stdout: '', error: 'Sandbox worker message error.', durationMs: 0, timedOut: false, outputTruncated: false, result: null }));
    worker.postMessage({ code, timeoutMs: sandboxTimeoutMs, memoryBytes: sandboxMemoryBytes, maxStackBytes: sandboxMaxStackBytes, maxOutputChars });
  });
}

export function runCode(code) {
  // Serialize runs (free tier is tiny): each run waits for the previous one.
  const p = queue.then(() => runOnce(code), () => runOnce(code));
  queue = p.then(() => {}, () => {});
  return p;
}
export function sandboxStats() { return { runs }; }
