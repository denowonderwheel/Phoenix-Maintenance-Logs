# Athena server

Athena is the tracker's voice assistant. This folder is her server: one file, `athena.ts`,
deployed as a **Railway Function** (Bun) in the Railway project `phoenix-athena`, service `athena`,
at https://athena-production-33239203.up.railway.app.

What it does:

- Checks the caller's Firebase sign-in and that their tracker account is active staff
  (admin, supervisor or mechanic, not disabled).
- Holds the Claude API key, so it is never in the public app.
- Fixes Athena's instructions, model and tools, and streams each Claude turn back to the app.
- Web search and web fetch run at Anthropic. The manual and log-book tools run in the app,
  on the phone, using the manual search index.

## Setup

1. Get a Claude API key: Claude Console (console.anthropic.com) → API keys. Add credit to the account.
2. Railway → project `phoenix-athena` → service `athena` → Variables → add `ANTHROPIC_API_KEY`.
   Railway restarts the service by itself.
3. Open Athena in the tracker. If the key is missing, she says so when she opens.

Optional variables: `ATHENA_MODEL` (default `claude-opus-5-5`), `ATHENA_EFFORT` (default `medium`),
`DAILY_REQUESTS_PER_USER` (default 400), `DAILY_REQUESTS_TOTAL` (default 3000),
`FIREBASE_PROJECTS`, `ALLOWED_ORIGINS`.

## Changing it

Edit `athena.ts` here, then paste it into the function's code in Railway (or ask Claude to
update the function). The app's server address is `ATHENA_URL` in `index.html` and `demo/index.html`.
