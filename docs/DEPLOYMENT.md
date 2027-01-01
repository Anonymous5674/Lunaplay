# Deploy Lunaplay — step by step, iPhone only, no computer

You need: your iPhone, Safari, this GitHub repo, and ~15 minutes. Everything is free.
Do the steps **in order**. Tap-by-tap instructions are written for Safari on iPhone.

> Idea: Render is the free computer that runs the website. GitHub is the filing cabinet
> where your files permanently live. Google AI Studio gives a free AI key (optional).

---

## Part 1 — Put this app code on GitHub (once)

The app code must be in your repo `Anonymous5674/Lunaplay` on the branch you want Render to deploy.

1. Open this chat’s repo link / GitHub in Safari and sign in to GitHub.
2. If the code from this session hasn’t been pushed yet, it will already be here (this project
   was built in your repo’s branch). Check you can see folders `server/`, `public/`, `docs/`.
3. **Make a free AI key now (optional, 2 min)** — you can skip and add it later:
   - Open <https://aistudio.google.com> in Safari → sign in with a Google account → **Get API key** → **Create API key**.
   - Copy the key and paste it into your phone Notes app titled “Lunaplay keys”.
     ⚠️ Never paste keys into the Lunaplay chat or files.

## Part 2 — Create the free server on Render

1. Open <https://render.com> → **Get started / Sign up** with GitHub (easiest: “Sign in with GitHub”).
2. Dashboard → **New +** → **Web Service**.
3. Connect repo: pick `Anonymous5674/Lunaplay`. If it asks which branch, choose your working branch
   (the one this code lives on — e.g. `arena/eae658bd-lunaplay`) or `main` after it’s merged/pushed there.
4. Fill the form exactly like this:
   - **Name:** `lunaplay` (Render will give you a URL like `https://lunaplay-xxxx.onrender.com`)
   - **Region:** leave default (nearest to you if offered)
   - **Branch:** same as above
   - **Runtime:** `Node`
   - **Build Command:** `npm install --omit=dev`
   - **Start Command:** `npm start`
   - **Plan:** **Free**
5. Tap **Create Web Service**. Wait 2–5 minutes for “Live”.
6. **Immediately turn Auto-Deploy OFF:** open your service → **Settings → Build & Deploy** → set **Auto-Deploy** to **Off**.
   ⚠️ This is essential: Lunaplay commits your files/audit log to the same GitHub branch. With Auto-Deploy on, every save triggers a redeploy — an endless loop that burns free build minutes. With it Off, you deploy updates manually (Manual Deploy button) and saves stay saves.

## Part 3 — Fill in the secret settings (Environment)

Still in Render, open your `lunaplay` service → **Environment** → **Add Environment Variable** for each row.
Tap **Save Changes** after adding them (Render restarts the app automatically).

| Key | Value (type exactly) |
|---|---|
| `APP_PASSCODE` | a long made-up passcode, e.g. `river-blue-falcon-42-moon` — write it in Notes |
| `STORE_MODE` | `github` |
| `GITHUB_REPO` | `Anonymous5674/Lunaplay` |
| `GITHUB_BRANCH` | the branch Render deploys (e.g. `main`) |
| `GITHUB_TOKEN` | see Part 4 |
| `LLM_API_KEY` | *(optional)* your Google AI Studio key from Part 1 |
| `LLM_MODEL` | `gemini-3.5-flash-lite` |
| `LLM_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta/openai/` |

> If you skip Parts 4 + AI for a first look: set only `APP_PASSCODE` and `STORE_MODE=local`.
> The app will work, but files vanish when Render sleeps/restarts. Use that only to try the buttons.

## Part 4 — Give the app permission to save your files in GitHub (2 min, required for saving)

1. In Safari open <https://github.com/settings/tokens?type=beta> (fine-grained tokens) → **Generate new token**.
2. **Token name:** `lunaplay-files`. **Expiration:** pick 90 days (you’ll renew it in Notes).
3. **Repository access:** choose **Only select repositories** → tick `Anonymous5674/Lunaplay`.
4. **Permissions → Repository permissions:** set **Contents: Read and write**. Leave everything else.
5. Generate and copy the token into Notes, then paste it as `GITHUB_TOKEN` in Render (Part 3).
   ⚠️ This token is a password for your repo’s files. Never paste it into chat, files, or screenshots.

(Minute-long wake-up is normal: the free server sleeps after ~15 min without use and needs
~1 minute to wake. The iPhone page will show “Loading” — just wait and reload once.)

## Part 5 — First visit

1. Open your Render URL (`https://lunaplay-xxxx.onrender.com`) in Safari.
2. Type your `APP_PASSCODE` → **Unlock**. (Bookmark it: Share → Add to Home Screen.)
3. Try it in order:
   - **Files:** name a file `notes/hello.js` → **New / Open file** → type `console.log("hello from my iPhone")` → **Save**.
   - **Run:** tap **Run this file**. You should see the hello line.
   - **Break it safely:** in Run, type `while(true){}` → Run → it should stop itself with a timeout message. That’s the sandbox working.
   - **Assistant (if AI on):** ask “Make a file `notes/dice.js` that rolls a dice number and prints it.” Nothing changes yet.
   - **Gemini normal chat (if AI on):** in the 💬 tab pick **Normal chat** and just talk — it remembers the last few turns in that page and cannot see/change files. Switch to **Coding assistant** for file suggestions.
   - **Upload (any size ≤500 MB):** Files tab → **Upload files** card → pick a ZIP/PDF/photo → Upload → watch progress → Download it back. Files travel in 4 MB parts and are stored in GitHub under `uploads/`; they are never executed.
   - **Approvals:** tap **Approve**. Then open the file in Files. That pause-and-approve step is the whole point.
   - **Activity:** confirm saves/runs/approvals are listed.
4. Refresh the page and reopen the file — it should still be there (GitHub storage). 

## Part 6 — Everyday use & limits (free tier survival rules)

- **Sleep is normal.** First tap after a break waits ~1 min. Don’t hammer Reload.
- **Text project files stay small.** Max 64 KB per file, 120 files / 1 MB total for the editor workspace. Separate **uploads** allow up to 500 MB per file (any type) in 4 MB parts — but large uploads/downloads eat mobile data and the 5 GB/month free bandwidth, so don't loop a 500 MB download.
- **Repeated deploys / “audit log” commits:** Turn **Auto-Deploy OFF** (Part 2, step 6). Audit commits after saves are normal once it's off.
- **Run is JavaScript only**, 2 seconds max, no internet inside Run. That’s a safety feature, not a bug.
- **Never** type passwords/API keys into files or chat — the app blocks obvious secrets, but keep them out.
- **Token expiry:** when saves start failing with GitHub errors, generate a new fine-grained token
  (Part 4), update `GITHUB_TOKEN` in Render, and it works again. Set a calendar reminder for expiry.
- **If Render says “instance hours” or bandwidth is used up:** the free allowance resets monthly;
  wait for the reset or reduce heavy use. 750 hours/month ≈ one service left on all month, so normal
  tapping is fine.

## Troubleshooting (iPhone-friendly)

| Symptom | Fix |
|---|---|
| Page spins forever on first load | Free server was asleep. Wait 60 s, reload once. Check Render → service shows “Live”. |
| “Login required” every visit | Cookies blocked: Safari Settings → Privacy → unblock cookies for the site; or your session expired (12 h) — just unlock again. |
| “Wrong passcode” | Re-type slowly; check Render `APP_PASSCODE` matches Notes exactly (no spaces). |
| Files vanish after restart | You’re in `STORE_MODE=local`. Set `github` + `GITHUB_TOKEN` + `GITHUB_REPO` (Parts 3–4), redeploy. |
| Save fails / GitHub 401 in Activity | Token expired or wrong repo/branch. Regenerate token (Contents: Read/write on this repo only). |
| AI says “not switched on” | `LLM_API_KEY` missing/invalid in Render, or model name unavailable on your free project — check AI Studio’s model list and use a free one shown there. |
| AI HTTP 429 | Free daily cap hit. Wait (resets midnight Pacific) or do manual editing meanwhile. |
| Run always times out | 2 s limit reached — shorten loops; split work into smaller steps. |
| “Path not allowed” on save | Use simple paths like `notes/hello.js`; no leading `/`, no `..`, only `.js/.md/.txt/.json/.css/.html/.csv/.yaml`. (The Upload card is separate and accepts any type.) |
| Upload fails part-way | Keep the app tab open/foregrounded and don't let the phone sleep mid-upload; restart that file's upload. Sessions expire after 24 h. |
| Upload says over 500 MB | The per-file limit is 500 MB (524,288,000 bytes). Split or compress archives first. |
| Render keeps redeploying itself | Auto-Deploy is still On: **Settings → Build & Deploy → Auto-Deploy → Off**, save, then wait a minute. |

## Updating the app later

1. Get new code onto the GitHub branch Render deploys.
2. Render → your service → **Manual Deploy → Deploy latest commit**.
3. `workspace/` files and the audit log in GitHub are untouched by deploys.

## Cost check

Render Free + GitHub + Google AI Studio free tier = **£0**, no card required, as long as you stay
inside the caps above. If Render ever asks for a card mid-signup, stop and tell the assistant —
that path means a paid plan got selected by mistake.
