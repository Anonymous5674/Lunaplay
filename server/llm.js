// Optional AI (OpenAI-compatible). Off until you add LLM_API_KEY.
// Suggested free setup: Google AI Studio key -> https://generativelanguage.googleapis.com/v1beta/openai/
// Two modes share one key:
//  - "chat" (default in the UI): a normal conversation with Gemini. It never
//    sees your files and can never change anything.
//  - "assistant": the original coding assistant. It sees a truncated copy of
//    the workspace and replies with strict JSON file actions, which become
//    approval proposals (never applied directly).
import { CONFIG } from './config.js';
import { redactSecrets, findSecret } from './policy.js';

export function llmEnabled() { return Boolean(CONFIG.llmApiKey); }

const ASSISTANT_SYSTEM = `You are Lunaplay, a coding assistant inside an iPhone-only web app.
Rules you MUST follow:
- Reply helpfully and briefly. You may suggest file actions, but they become PROPOSALS needing the user's approval — never claim you applied anything.
- Only suggest paths like "notes/hello.js" (extensions .js .json .md .txt .css .html .csv .yaml). Never server/, public/, secrets, or shell commands.
- Never ask for API keys, passwords, or personal data. Never invent files that do not exist.
- Respond with strict JSON only: {"reply":"...","actions":[{"kind":"file_write","path":"...","content":"...","reason":"..."}]}
  actions may be empty. For delete use kind "file_delete" (no content). For changes to your own assistant code use kind "self_improvement".`;

const CHAT_SYSTEM = `You are Gemini, having a normal friendly conversation with the user, who is on an iPhone.
- Chat naturally and helpfully. Answer questions, brainstorm, explain things simply, or just talk.
- Keep answers readable on a phone: short paragraphs, plain language, no huge walls of text unless asked.
- You cannot see or change any files in this normal chat mode. If asked to edit code, say the coding-assistant mode (in this app) is for that, and that changes there need the user's approval.
- Never ask for API keys, passwords, tokens, or personal data. If the user pastes what looks like a secret, warn them not to share it and do not repeat it back.`;

// Keep only clean user/assistant turns, capped, for the normal-chat history.
export function sanitizeHistory(history = []) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-12)
    .map((m) => ({ role: m.role, content: redactSecrets(m.content).slice(0, 4000) }));
}

const OFF_REPLY = 'AI is not switched on yet, so I cannot chat. You can still edit files, upload files, run code, and use Approvals manually. To enable free Gemini: get a free key at aistudio.google.com, then in Render open your service > Environment and add LLM_API_KEY with that key (see LUNAPLAY-IPHONE-STEPS.txt).';

export async function askAssistant({ message, filesContext, mode = 'assistant', history = [] } = {}) {
  const chatMode = mode === 'chat';
  if (!llmEnabled()) {
    return { reply: OFF_REPLY, actions: [], aiEnabled: false };
  }
  const cleanMessage = redactSecrets(String(message ?? '')).slice(0, 6000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.llmTimeoutMs);
  try {
    const base = CONFIG.llmBaseUrl.endsWith('/') ? CONFIG.llmBaseUrl : CONFIG.llmBaseUrl + '/';
    const messages = chatMode
      ? [
          { role: 'system', content: CHAT_SYSTEM },
          ...sanitizeHistory(history),
          { role: 'user', content: cleanMessage },
        ]
      : [
          { role: 'system', content: ASSISTANT_SYSTEM },
          { role: 'user', content: `Project files:\n${redactSecrets(String(filesContext || '')).slice(0, CONFIG.limits.llmMaxChars) || '(empty workspace)'}\n\nUser request:\n${cleanMessage.slice(0, 4000)}` },
        ];
    const res = await fetch(`${base}chat/completions`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.llmApiKey}` },
      body: JSON.stringify({ model: CONFIG.llmModel, temperature: chatMode ? 0.7 : 0.3, messages }),
    });
    if (!res.ok) throw new Error(`AI provider HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = await res.json();
    const raw = String(j?.choices?.[0]?.message?.content || '');
    if (chatMode) {
      return { reply: redactSecrets(raw.slice(0, 8000)) || 'Gemini returned an empty reply. Try asking again.', actions: [], aiEnabled: true };
    }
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
