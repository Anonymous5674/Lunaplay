// Append-only audit log. Every read/edit/run/approval/denial/login is recorded.
import { redactSecrets } from './policy.js';
import { sha256 } from './store.js';

export function makeAudit(store) {
  return {
    async log(actor, action, target, outcome, detail = '') {
      const entry = {
        ts: new Date().toISOString(), actor, action, target: String(target || '').slice(0, 300),
        outcome, detail: redactSecrets(String(detail || '')).slice(0, 600),
      };
      try { await store.appendAudit(JSON.stringify(entry)); }
      catch (e) { console.error('audit write failed', e.message); }
      if (action.includes('write') || action.includes('delete')) console.log('[audit]', entry.ts, actor, action, target, outcome);
      return entry;
    },
    hashOf(content) { return sha256(content).slice(0, 16); },
  };
}
