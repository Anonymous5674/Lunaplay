// Approval gate: nothing destructive or self-modifying is applied without
// an explicit tap from you in the Approvals tab. Proposals expire in 30 min.
// Pending proposals live in memory (a Render spin-down clears them — by design,
// an expired/ forgotten proposal can never apply itself later).
import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { checkFileWrite, checkDelete, riskForAction } from './policy.js';

export class Approvals {
  constructor(store, audit, listStats) {
    this.store = store; this.audit = audit; this.listStats = listStats;
    this.map = new Map();
  }
  _purge() {
    const now = Date.now();
    for (const [id, p] of this.map) if (p.expiresAt < now && p.status === 'pending') p.status = 'expired';
  }
  async create({ kind, path, content, reason, actor }) {
    this._purge();
    if (this.map.size > 200) return { error: 'Too many proposals. Resolve some first.' };
    let checked;
    if (kind === 'file_delete') {
      checked = checkDelete(path);
      if (!checked.ok) return { error: checked.reason };
    } else if (kind === 'file_write' || kind === 'self_improvement') {
      const stats = await this.listStats();
      checked = checkFileWrite(path, content ?? '', stats.count, stats.total);
      if (!checked.ok) return { error: checked.reason };
    } else {
      return { error: `Unknown proposal kind: ${kind}` };
    }
    const p = {
      id: crypto.randomBytes(8).toString('hex'),
      kind, path: checked.path, content: kind === 'file_delete' ? null : String(content ?? ''),
      reason: String(reason || '').slice(0, 500),
      risk: riskForAction(kind, checked.path),
      requestedBy: actor, status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + CONFIG.limits.approvalTtlMs,
    };
    this.map.set(p.id, p);
    await this.audit.log(actor, 'proposal_create', p.path, 'pending', `${kind} risk=${p.risk} ${p.reason}`.slice(0, 300));
    return { proposal: this._public(p) };
  }
  _public(p) {
    return { id: p.id, kind: p.kind, path: p.path, reason: p.reason, risk: p.risk, requestedBy: p.requestedBy, status: p.status, createdAt: p.createdAt, expiresAt: p.expiresAt, preview: p.content ? p.content.slice(0, 2000) : null, contentChars: p.content ? p.content.length : 0 };
  }
  list() { this._purge(); return [...this.map.values()].map((p) => this._public(p)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  get(id) { this._purge(); return this.map.get(id) || null; }
  async deny(id, actor) {
    const p = this.get(id);
    if (!p) return { error: 'Proposal not found.' };
    if (p.status !== 'pending') return { error: `Proposal already ${p.status}.` };
    p.status = 'denied'; p.decidedBy = actor; p.decidedAt = new Date().toISOString();
    await this.audit.log(actor, 'proposal_deny', p.path, 'denied', p.kind);
    return { proposal: this._public(p) };
  }
  async approve(id, actor) {
    const p = this.get(id);
    if (!p) return { error: 'Proposal not found.' };
    if (p.status !== 'pending') return { error: `Proposal already ${p.status}.` };
    if (p.expiresAt < Date.now()) { p.status = 'expired'; return { error: 'Proposal expired. Ask the assistant again.' }; }
    let result;
    if (p.kind === 'file_delete') {
      await this.store.deleteFile(p.path);
      result = { deleted: p.path };
    } else if (p.kind === 'self_improvement') {
      // Self-modifications NEVER overwrite running server code over the wire.
      // They are applied as a reviewed note under assistant/ in the workspace,
      // so you (or a future approved deploy) can read and apply them deliberately.
      const notePath = p.path.startsWith('assistant/') ? p.path : `assistant/${p.path.replace(/^.*\//, '')}`;
      const note = `# Self-improvement proposal (approved)\n\nRequested by: ${p.requestedBy}\nReason: ${p.reason}\nApproved: ${new Date().toISOString()}\n\nOriginal target: ${p.path}\n\n--- Proposed content ---\n\n${p.content}\n`;
      await this.store.writeFile(notePath, note, `Lunaplay: approved self-improvement for ${p.path}`);
      result = { appliedAsNote: notePath, originalTarget: p.path };
    } else {
      await this.store.writeFile(p.path, p.content, `Lunaplay: approved ${p.kind} ${p.path}`);
      result = { written: p.path };
    }
    p.status = 'applied'; p.decidedBy = actor; p.decidedAt = new Date().toISOString();
    await this.audit.log(actor, 'proposal_approve', p.path, 'applied', JSON.stringify(result).slice(0, 300));
    return { proposal: this._public(p), result };
  }
}
