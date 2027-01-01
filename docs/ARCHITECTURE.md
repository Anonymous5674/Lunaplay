# Lunaplay — Architecture (plain English first, details after)

## The one-paragraph version

Lunaplay is a tiny website that runs on a free server. You open it in Safari on your iPhone.
It lets you **read and edit text project files**, **run JavaScript safely** (in a sealed box that
can’t touch the internet or your files), **upload files up to 500 MB of any type** (stored in 4 MB
GitHub parts, never executed), and **chat with an optional free Gemini** — normally, or as a coding
assistant whose suggestions need your approval. The AI can only
*suggest* changes. Deletes and self-improvement ideas sit in an **Approvals** list until you tap
Approve. Everything that happens is written to an **Activity log**. Your files are stored in your
GitHub repo so they survive the free server falling asleep.

## Picture

```
iPhone Safari (you)
  │  passcode login (cookie)
  ▼
Render Free web service  (Node, 0.1 CPU / 512 MB, sleeps after ~15 min idle, wakes in ~1 min)
  ├── public/            the phone-friendly pages (index.html / style.css / app.js)
  ├── server/index.js    routes, login, rate limits — the “front desk”
  ├── server/policy.js   path/size/secret rules — deny by default
  ├── server/store.js    files + audit log  ──►  GitHub repo (durable)  OR  local disk (demo)
  ├── server/sandbox.js  spawns a fresh worker per Run, hard-kills it at 2 s
  │     └── sandbox-worker.js  QuickJS-WASM: JS with NO fetch/process/fs/timers
  ├── server/approvals.js  proposals wait here; nothing applies without your tap; expire in 30 min
  ├── server/llm.js      optional Gemini: normal chat (no file access) + coding-assistant mode
  ├── server/uploads.js  chunked 500 MB uploads: sessions, hashes, manifest commit
  └── server/audit.js    append-only log of every action

GitHub repo Anonymous5674/Lunaplay
  ├── server/, public/, test/, docs/   the app itself (never editable via the workspace API)
  ├── workspace/                       YOUR text project files (editor writable area)
  ├── uploads/<id>/                    uploaded files: manifest.json + part-000000… blobs
  └── .lunaplay/audit.jsonl            the permanent activity log
```

## Free-tier budget (why it is built this way)

| Limit (Render Free / GitHub / Gemini free) | Design response |
|---|---|
| 0.1 CPU, 512 MB RAM | Zero-dependency Node server; one Run at a time; 16 MB sandbox memory cap |
| Sleeps after ~15 min idle; disk wiped on restart/redeploy | **GitHub is the hard drive.** Local-disk mode exists only for a no-setup demo |
| 750 instance-hours/month, 5 GB bandwidth/month | Tiny pages, no build step, file list cached 45 s; keep-alive pings are *not* used (they burn hours) |
| 500 build minutes/month | `npm install` only; no bundler |
| GitHub API rate limits | Audit appends are read+write per entry (fine at human scale); file list uses the Trees API + cache |
| Gemini free: per-project caps, HTTP 429 when hit, no billing fallback | AI is optional and rate-limited (8/min); app works fully without it |
| GitHub Models free API | **Retired 30 Jul 2026 — do not use.** Gemini via AI Studio is the free path |

No credit card is needed for Render Free or Google AI Studio free tier.

## Safety model

1. **Sandboxed execution.** Code runs in QuickJS-WASM inside a fresh worker thread per run:
   - No `fetch`, `process`, `require`, filesystem, timers, or network globals exist inside.
   - Hard limits: 2 s wall-clock (worker is terminated), 16 MB WASM heap, 512 KB stack,
     32 KB code size, 24 KB output. Infinite loops get killed, verified by tests.
   - Runs are serialised (one at a time) so a free-tier CPU can’t be flooded.
2. **File permissions.** The workspace API can only touch `workspace/` in GitHub:
   - Allow-listed extensions only (`.js .json .md .txt .css .html .csv .yaml`), max 64 KB/file,
     120 files / 1 MB total, no dotfiles, no `..`, no `server|public|test|.lunaplay` paths.
   - Content that looks like a credential (API keys, tokens, private keys) is **rejected** and
     redacted from logs/prompts. Never store secrets in files.
   - **Uploads are a separate, binary-only path** (`uploads/`): ≤500 MB/file in sequential 4 MB
     chunks, each chunk a Git blob; finalize creates one tree+commit with a manifest (filename,
     size, per-chunk + whole-file SHA-256). Any extension/MIME is accepted, but content is never
     extracted or executed, and downloads are forced attachments (`application/octet-stream` +
     `nosniff`), so HTML/SVG/ZIP payloads cannot run in the app origin. The coding assistant may,
     only on explicit per-request selection, receive a ≤6,000-char redacted excerpt of a
     text-looking upload — or, for ZIPs, a bounded entry listing plus excerpts of their
     text entries (central-directory parse, stored/deflate only, per-entry and total caps,
     415 on corrupt/unsupported archives; raw archive bytes are never sent);
     proposed edits land as new workspace files via approvals, never as upload mutations. Normal
     chat ignores upload IDs entirely. Render must have
     **Auto-Deploy Off** when the data branch equals the deploy branch, or every audit/upload
     commit triggers a redeploy loop (Blueprints set `autoDeployTrigger: off`).
3. **Approval gates.** Direct edits *you* type and tap Save are applied (and logged).
   Everything else — assistant-suggested writes, all deletes, self-improvement proposals —
   must be approved by you first. Approvals expire after 30 minutes and can never fire late.
4. **Self-modification cannot overwrite itself.** An approved “self-improvement” is written as a
   reviewed note under `workspace/assistant/`, never directly over the running server code.
   Applying it to the real app is a deliberate, separate deploy step done by you.
5. **Logging.** Reads, writes, runs, chats, proposals, approvals, denials, logins and blocks all
   go to `.lunaplay/audit.jsonl` (GitHub mode) with timestamp, actor, target, outcome and a content
   hash. Secrets are redacted before logging.
6. **Access control.** One passcode (`APP_PASSCODE`, env-only), HMAC-signed httpOnly session cookie,
   login rate-limited (6 tries / 15 min), API rate-limited per IP, same-origin enforcement on writes,
   strict CSP + `nosniff` headers, 128 KB request-body cap.
7. **Destructive actions blocked outright:** force-push, repo deletion, shell access, secret exfiltration,
   and outbound network from the sandbox have no code path at all — they are not “features behind a flag”.

## Privacy notes

- Files live in your GitHub repo. Keep the *repo* in mind: if the repo is public, anyone who finds it
  can read `workspace/` and the audit log. The app passcode protects the *website*; it does not hide
  GitHub contents. Don’t put personal/private material in the workspace.
- If you enable Gemini free tier, prompts are sent to Google (coding-assistant mode includes a
  truncated workspace copy; normal chat includes only the conversation, credentials redacted);
  unpaid-tier terms allow Google to use prompts to improve its products. Don’t send sensitive material.
- Uploads live in `uploads/` in the same repo — if the repo is public, anyone who finds it can
  download them via GitHub. Don't upload private files to a public repo.
- Tokens (`GITHUB_TOKEN`, `LLM_API_KEY`, `APP_PASSCODE`) live only in Render environment variables —
  never in the repo, files, chat, or logs.

## What it deliberately cannot do

- No general shell/terminal, no Python/other languages (sandbox is JavaScript-only).
- No multi-user accounts, no public sharing links.
- No background jobs while Render sleeps (pending approvals in memory expire — by design).
- The AI cannot edit files, delete files, deploy, or change its own running code by itself.

## Key files

| File | Job |
|---|---|
| `server/index.js` | HTTP server, auth, rate limits, all API routes |
| `server/config.js` | env config + hard limits (single source of truth) |
| `server/policy.js` | path/size/secret deny-by-default rules |
| `server/store.js` | LocalStore / GithubStore behind one interface |
| `server/sandbox.js` + `sandbox-worker.js` | isolated code execution |
| `server/approvals.js` | proposal → approve/deny/expire workflow |
| `server/llm.js` | optional Gemini: normal chat (history, no files) + assistant mode (JSON actions → proposals) |
| `server/uploads.js` | chunked ≤500 MB uploads: validation, ordering, SHA-256, manifest finalize |
| `server/audit.js` | append-only activity log |
| `public/` | iPhone Safari UI (no build step) |
| `test/` | policy, sandbox and store/approval tests (`npm test`) |
