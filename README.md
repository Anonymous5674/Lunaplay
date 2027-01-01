# Lunaplay 🌙

A browser-based coding assistant you can run **entirely from an iPhone 11** — no computer needed.
Read/edit project files, run JavaScript in a sealed sandbox, upload files up to 500 MB (any type,
ZIPs included), chat normally with Gemini or ask the coding assistant for help, approve every risky
change yourself, and see a full activity log. Hosted free on Render, files permanently stored in GitHub.

**New here? Start with the step-by-step guide:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) ·
Background: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Try it in 30 seconds (after deploy)

1. Open your Render URL in Safari and unlock with your passcode.
2. **Files** → name `notes/hello.js` → **Save**.
3. **▶️ Run** → `console.log("hello from my iPhone")` → **Run**.
4. Ask the Assistant for a change → tap **Approve** in the Approvals tab → file appears.
5. **Files → Upload** → pick a ZIP → upload → download it back to prove the round-trip.
6. **💬 tab → Normal chat** → talk to Gemini like any chat app (needs `LLM_API_KEY`, see below).
7. Check the **Activity** log — everything is recorded.

## Safety in one breath

- Code runs in QuickJS-WASM in a fresh worker per run: no internet/files/secrets, killed at 2 s.
- Workspace writes are deny-by-default (allow-listed paths/types, size caps, secret scanning).
- Uploads (any type, ≤500 MB) are chunked into 4 MB GitHub blobs plus a manifest — stored and
  downloaded as attachments only, never executed, extracted, or served inline. In **Coding
  assistant** mode you may explicitly select one upload; Gemini then receives only a short
  redacted excerpt — for ZIPs, a listing plus excerpts of the text files inside (the raw archive
  bytes are never sent). Any edits return as a proposed new workspace copy for approval.
  Normal chat never receives uploads, and non-ZIP binaries (PDFs/photos/video) can never be selected.
- Deletes, assistant edits and self-improvements need your explicit approval (30-min expiry).
- Self-improvements land as reviewed notes in `workspace/assistant/` — never overwrite the live app.
- All actions are appended to `.lunaplay/audit.jsonl`; tokens live only in Render env vars.

## Run locally (optional, needs a computer)

```bash
npm install
DEV_MODE=1 npm start        # http://localhost:3000  (demo, files in ./data)
npm test                    # policy + sandbox + store/approval tests
```

## Deploy (iPhone-only path)

Follow [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): Render Free web service (`npm install --omit=dev`
/ `npm start`), turn **Auto-Deploy Off** (Settings → Build & Deploy — otherwise every file save
commits to GitHub and redeploys in a loop), set `APP_PASSCODE`, `STORE_MODE=github`, `GITHUB_TOKEN`,
`GITHUB_REPO` in Render Environment, optionally add a free Google AI Studio `LLM_API_KEY` for Gemini
chat. A `render.yaml` Blueprint (with `autoDeployTrigger: off`) is included. Easiest reference:
[`LUNAPLAY-IPHONE-STEPS.txt`](LUNAPLAY-IPHONE-STEPS.txt).

## Limits (free-tier friendly by design)

Text workspace: 64 KB/file · 120 files / 1 MB · Uploads: 500 MB/file (any type, 4 MB chunks) ·
32 KB code per run · 2 s / 16 MB sandbox · rate-limited API. Render Free sleeps when idle (~1 min wake).
