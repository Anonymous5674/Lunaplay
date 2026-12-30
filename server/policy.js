// Path, size, and content safety gates. Deny by default.
import { CONFIG } from './config.js';

const ALLOWED_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.css', '.html', '.csv', '.yaml', '.yml',
]);

const FORBIDDEN_SEGMENTS = new Set([
  'node_modules', '.git', '.github', 'server', 'public', 'test', 'data', '.lunaplay',
]);

// Patterns that must never be accepted into a workspace file (secrets / credentials).
const SECRET_PATTERNS = [
  { name: 'OpenAI-style API key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Google AI API key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'GitHub token', re: /\b(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{20,}\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

export function findSecret(text) {
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) return p.name;
  return null;
}

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const p of SECRET_PATTERNS) out = out.replace(p.re, '[REDACTED_SECRET]');
  return out;
}

export function normalizePath(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  if (input.trim().startsWith('/')) return null; // absolute paths are never workspace-relative
  // Reject NUL, backslashes (Windows traversal), and URL-encoded traversal.
  if (/[\0\\]/.test(input) || /%2e|%2f/i.test(input)) return null;
  const clean = input.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean || clean.length > 160) return null;
  const parts = clean.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) return null;
  if (parts.some(p => FORBIDDEN_SEGMENTS.has(p))) return null;
  const ext = '.' + parts[parts.length - 1].split('.').pop().toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) return null;
  if (Buffer.byteLength(clean, 'utf8') > 160) return null;
  return clean;
}

export function checkFileWrite(relPath, content, fileCount = 0, totalBytes = 0) {
  const path = normalizePath(relPath);
  if (!path) return { ok: false, reason: 'Path not allowed. Use a relative path inside workspace/, no dotfiles, no "..", no server/ or public/ folders, and only text file types (.js, .json, .md, .txt, .css, .html, .csv, .yaml).' };
  if (typeof content !== 'string') return { ok: false, reason: 'Only UTF-8 text files are supported.' };
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > CONFIG.limits.maxFileBytes) return { ok: false, reason: `File exceeds ${CONFIG.limits.maxFileBytes} byte limit (${bytes} bytes).` };
  if (bytes > CONFIG.limits.maxTotalBytes - totalBytes) return { ok: false, reason: 'Workspace total size limit would be exceeded.' };
  if (fileCount >= CONFIG.limits.maxFiles) return { ok: false, reason: `Workspace file count limit (${CONFIG.limits.maxFiles}) reached.` };
  const secret = findSecret(content);
  if (secret) return { ok: false, reason: `Blocked: content looks like a ${secret}. Never store credentials in project files.` };
  if (content.includes('\0')) return { ok: false, reason: 'Binary content is not allowed.' };
  return { ok: true, path, bytes };
}

export function checkDelete(relPath) {
  const path = normalizePath(relPath);
  if (!path) return { ok: false, reason: 'Path not allowed for deletion.' };
  return { ok: true, path };
}

export function riskForAction(kind, path = '') {
  if (kind === 'file_delete' || kind === 'batch_delete') return 'high';
  if (path.startsWith('assistant/') || kind === 'self_improvement') return 'high';
  if (kind === 'git_commit') return 'high';
  return 'medium';
}
