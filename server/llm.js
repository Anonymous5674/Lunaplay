// Optional AI brain (OpenAI-compatible). Off until you add LLM_API_KEY.
// Suggested free setup: Google AI Studio key -> https://generativelanguage.googleapis.com/v1beta/openai/
import { CONFIG } from './config.js';
import { redactSecrets, findSecret } from './policy.js';

export function llmEnabled() { return Boolean(CONFIG.llmApiKey); }

const SYSTEM = `You are Lunaplay, a coding assistant inside an iPhone-only web app.
Rules you MUST follow:
- Reply helpfully and briefly. You may suggest file actions, but they become PROPOSALS needing the user's approval — never claim you applied anything.
- Only suggest paths like "notes/hello.js" (extensions .js .json .md .txt .css .html .csv .yaml). Never server/, public/, secrets, or shell commands.
- Never ask for API keys, passwords, or personal data. Never invent files that do not exist.
- Respond with strict JSON only: {"reply":"...","actions":[{"kind":"file_write","path":"...","content":"...","reason":"..."}]}
  actions may be empty. For delete use kind "file_delete" (no content). For changes to your own assistant code use kind "self_improvement".`;

export async function askAssistant({ message, filesContext }) {
  if (!llmEnabled()) {
    return {
      reply: 'AI is not switched on yet, so I cannot chat. You can still edit files, run code, and use Approvals manually. To enable free AI: follow docs/DEPLOYMENT.md step "Optional: free AI (Gemini)".',
      actions: [], aiEnabled: false,
    };
  }
  const ctx = redactSecrets(String(filesContext || '')).slice(0, CONFIG.limits.llmMaxChars);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.llmTimeoutMs);
  try {
    const base = CONFIG.llmBaseUrl.endsWith('/') ? CONFIG.llmBaseUrl : CONFIG.llmBaseUrl + '/';
    const res = await fetch(`${base}chat/completions`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.llmApiKey}` },
      body: JSON.stringify({
        model: CONFIG.llmModel, temperature: 0.3,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Project files:\n${ctx || '(empty workspace)'}\n\nUser request:\n${String(message).slice(0, 4000)}` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`AI provider HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = await res.json();
    const raw = j?.choices?.[0]?.message?.content || '';
    // Tolerate models that wrap JSON in code fences.
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const parsed = JSON.parse(cleaned);
      const actions = Array.isArray(parsed.actions) ? parsed.actions.filter((a) => a && typeof a.path === 'string' && (a.kind === 'file_write' || a.kind === 'file_delete' || a.kind === 'self_improvement')) : [];
      const cleanActions = actions.map((a) => ({
        kind: a.kind, path: a.path,
        content: a.kind === 'file_delete' ? '' : String(a.content || '').slice(0, 20000),
        reason: String(a.reason || 'Suggested by assistant').slice(0, 500),
      })).filter((a) => a.kind === 'file_delete' || !findSecret(a.content));
      return { reply: redactSecrets(String(parsed.reply || raw).slice(0, 6000)), actions: cleanActions, aiEnabled: true };
    } catch {
      return { reply: redactSecrets(raw.slice(0, 6000)), actions: [], aiEnabled: true };
    }
  } finally { clearTimeout(timer); }
}
