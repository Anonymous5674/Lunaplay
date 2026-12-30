// Worker-thread entry: runs untrusted JS in QuickJS-WASM with NO host globals.
// Parent terminates this worker on timeout, so even a hung loop gets hard-killed.
import { parentPort } from 'node:worker_threads';

parentPort.on('message', async (msg) => {
  const { code, timeoutMs = 2000, memoryBytes = 16 * 1024 * 1024, maxStackBytes = 512 * 1024, maxOutputChars = 24576 } = msg || {};
  const started = Date.now();
  const out = [];
  let truncated = false;
  let outputChars = 0;
  const push = (line) => {
    if (outputChars >= maxOutputChars) { truncated = true; return; }
    const s = String(line).slice(0, Math.max(0, maxOutputChars - outputChars));
    out.push(s);
    outputChars += s.length + 1;
    if (s.length === 0) truncated = true;
  };
  try {
    const { getQuickJS } = await import('quickjs-emscripten');
    const W = await getQuickJS();
    const rt = W.newRuntime();
    try { rt.setMemoryLimit(memoryBytes); } catch {}
    try { rt.setMaxStackSize(maxStackBytes); } catch {}
    const deadline = started + timeoutMs;
    try {
      rt.setInterruptHandler(() => Date.now() > deadline);
    } catch {}
    const vm = rt.newContext();
    // Install ONLY console.log/error/warn. No require/process/fetch/timers/fs exist in QuickJS.
    const consoleObj = vm.newObject();
    const makeLog = (level) => vm.newFunction(level, (...args) => {
      try {
        const parts = args.map((a) => {
          const d = vm.dump(a);
          return typeof d === 'string' ? d : JSON.stringify(d) ?? String(d);
        });
        push(parts.join(' '));
      } catch { push('[unserializable console arg]'); }
    });
    vm.setProp(consoleObj, 'log', makeLog('log'));
    vm.setProp(consoleObj, 'error', makeLog('error'));
    vm.setProp(consoleObj, 'warn', makeLog('warn'));
    vm.setProp(vm.global, 'console', consoleObj);

    const r = vm.evalCode(String(code ?? ''));
    let result = null;
    let error = null;
    if (r.error) {
      try {
        const d = vm.dump(r.error);
        error = (d && typeof d === 'object') ? String(d.message || d.name || JSON.stringify(d)) : String(d);
      } catch { error = 'Unknown error in sandbox'; }
    } else if (r.value) {
      try {
        const d = vm.dump(r.value);
        result = d === undefined ? null : (typeof d === 'string' ? d : JSON.stringify(d) ?? String(d));
      } catch { result = null; }
    }
    const interrupted = !!error && Date.now() >= deadline;
    parentPort.postMessage({
      ok: !error,
      stdout: out.join('\n'),
      outputTruncated: truncated,
      result: result ? String(result).slice(0, 4000) : null,
      error: interrupted ? `Sandbox timed out after ${timeoutMs} ms (infinite loop or too slow). Worker killed.` : error,
      durationMs: Date.now() - started,
      timedOut: interrupted,
    });
  } catch (e) {
    parentPort.postMessage({
      ok: false, stdout: out.join('\n'), outputTruncated: truncated,
      result: null, error: String(e && e.message || e).slice(0, 2000),
      durationMs: Date.now() - started, timedOut: false,
    });
  } finally {
    // Exit without disposing the WASM runtime: the parent terminates us anyway,
    // and a full dispose can abort on leaked handles. Exiting is the clean kill.
    process.exit(0);
  }
});
