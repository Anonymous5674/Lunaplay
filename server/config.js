// Central configuration. All secrets come from environment variables only.
// Nothing here is ever sent to the browser except the explicit public summary in /api/config.
import crypto from 'node:crypto';

export const CONFIG = {
  port: Number(process.env.PORT || 3000),
  host: '0.0.0.0',

  // Single-user access. Required outside local dev.
  appPasscode: process.env.APP_PASSCODE || '',
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  sessionTtlMs: 12 * 60 * 60 * 1000,
  devMode: process.env.DEV_MODE === '1',

  // Storage: 'local' (ephemeral, zero setup) or 'github' (durable, recommended).
  storeMode: (process.env.STORE_MODE || (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO ? 'github' : 'local')),
  githubToken: process.env.GITHUB_TOKEN || '',
  githubRepo: process.env.GITHUB_REPO || '',
  githubBranch: process.env.GITHUB_BRANCH || 'main',
  workspacePrefix: 'workspace',
  uploadsPrefix: 'uploads',
  auditPath: '.lunaplay/audit.jsonl',
  proposalsPrefix: '.lunaplay/proposals',
  cacheTtlMs: 45 * 1000,

  // Hard resource limits (kept small for a 512 MB / 0.1 CPU free instance).
  limits: {
    maxFiles: 120,
    maxFileBytes: 64 * 1024,       // 64 KB per file
    maxTotalBytes: 1024 * 1024,    // 1 MB total workspace
    maxCodeChars: 32 * 1024,       // code submitted to sandbox
    maxOutputChars: 24 * 1024,     // stdout + stderr combined
    maxStagedWrites: 16,
    maxUploadBytes: 500 * 1024 * 1024, // 500 MB per uploaded file (chunked, any type incl. ZIP)
    uploadChunkBytes: 4 * 1024 * 1024, // 4 MB per chunk request / GitHub blob part
    sandboxTimeoutMs: 2000,        // hard wall-clock kill
    sandboxMemoryBytes: 16 * 1024 * 1024, // QuickJS WASM heap cap
    sandboxMaxStackBytes: 512 * 1024,
    maxConcurrentRuns: 1,
    llmMaxChars: 12000,            // prompt context budget
    approvalTtlMs: 30 * 60 * 1000, // approvals expire in 30 min
  },

  // Optional OpenAI-compatible LLM (off by default).
  // Example free tier: Google AI Studio -> https://generativelanguage.googleapis.com/v1beta/openai/
  llmApiKey: process.env.LLM_API_KEY || '',
  llmBaseUrl: process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/',
  llmModel: process.env.LLM_MODEL || 'gemini-3.5-flash-lite',
  llmTimeoutMs: 20000,

  // Rate limits (per client IP, sliding window).
  rate: {
    api: { max: 180, windowMs: 60 * 1000 },
    run: { max: 12, windowMs: 60 * 1000 },
    auth: { max: 6, windowMs: 15 * 60 * 1000 },
    llm: { max: 8, windowMs: 60 * 1000 },
    upload: { max: 600, windowMs: 60 * 1000 }, // chunk requests for large uploads
  },
};

export function publicConfig() {
  return {
    appName: 'Lunaplay',
    storeMode: CONFIG.storeMode,
    githubRepo: CONFIG.githubRepo || null,
    githubBranch: CONFIG.githubBranch,
    durable: CONFIG.storeMode === 'github',
    authRequired: Boolean(CONFIG.appPasscode) || !CONFIG.devMode,
    aiEnabled: Boolean(CONFIG.llmApiKey),
    aiModel: CONFIG.llmApiKey ? CONFIG.llmModel : null,
    limits: CONFIG.limits,
    sandboxEngine: 'QuickJS-WASM (isolated worker thread)',
  };
}
