# Athena server

Athena is the tracker's voice assistant. This folder is her server: one file, `athena.ts`,
deployed as a **Railway Function** (Bun) in the Railway project `phoenix-athena`, service `athena`,
at https://athena-production-33239203.up.railway.app. The same server also holds the manuals.

What it does for Athena:

- Checks the caller's Firebase sign-in and that their tracker account is active staff
  (admin, supervisor or mechanic, not disabled).
- Holds the Claude API key, so it is never in the public app.
- Fixes Athena's instructions, model and tools, and streams each Claude turn back to the app.
- Web search and web fetch run at Anthropic. The manual and log-book tools run in the app,
  on the phone, using the manual search index.
- Has Athena say, in the answer itself, which parts are not from the ride's documents or the log book
  (her own reasoning, general practice, the web). She also lists them in `outside` in `give_answer`,
  and the tracker shows that in a yellow line above the answer.

What it does for the manuals (PDFs):

- The manuals and reference PDFs are kept in the private Railway bucket `manuals` (same project),
  one folder per tracker: `<firebase project>/files/…`. They are never in this public repo.
- Admins upload PDFs from the tracker (Reference tab), or copy the ones already in Firebase
  Storage with **Move PDFs from Firebase to Railway**. The Firebase copies are left as they are.
- The server reads every page's text once, in the background (that is the search index), and
  draws single pages as pictures for the tracker's page viewer and for Athena — a phone never
  has to open a whole 70 MB PDF.
- Sign-in and the log book stay in Firebase (they work offline).
- Showing where an answer came from: with a value read off a page, Athena names that page and
  the exact words she used (`show` in `give_answer`). The tracker opens the page, asks
  `/manuals/find` where those words are, and draws yellow boxes over them (on a phone, zoomed in
  on them). For a drawing she only saw as a picture, she names the part of the page instead and
  the viewer frames it. "Show me where you got that" opens the same page again, without searching.

Endpoints (all need the tracker's Firebase sign-in; changes need an admin):
`GET /manuals` (list), `POST /manuals/upload?name=`, `POST /manuals/import` (from Firebase Storage),
`GET /manuals/text/<key>` (page text), `GET /manuals/page/<key>/<n>?w=|max=&area=` (page picture),
`GET /manuals/find/<key>/<n>?q=…&q=…` (where up to 6 passages are on a page, as boxes 0–1 of the page),
`GET /manuals/file/<key>` (1-hour link to the whole PDF), `GET /manuals/pagefile/<key>/<n>` (1-hour link to page n alone as a PDF: cut the first time it's asked for and kept in the bucket at `<project>/pages/<key>/`; the viewer's **PDF** button), `POST /manuals/reindex/<key>`,
`DELETE /manuals/file/<key>`.

## Spending and the monthly limit

- After every answer the server works out what it cost from the token counts Claude reports
  (at the prices in `PRICES` in `athena.ts`) and keeps a running total per month, for all
  trackers and users together, in the bucket at `_athena/usage/<month start>.json`.
- Supervisors and admins see the month so far at the top of Athena's panel (tap it for a
  breakdown by person and day, and last month), and a line under each answer with what that
  question took. Mechanics see neither. `GET /usage` returns it (supervisors and admins only).
- By default the tracker shows all of this as a share of the limit, with a bar ("This month: 12%
  of the limit") and no prices. An admin can switch the whole crew to dollars ("This month ~$12
  of $100") and back under Reference → Athena; the choice is kept in Firestore at
  `settings/athena` (`spendDisplay`: `percent` or `dollars`). The server always sends dollar
  amounts; the tracker does the conversion. With no limit set, it shows dollars.
- Once the month's total reaches `ATHENA_MONTHLY_CAP_USD` (default 100; 0 = no limit), Athena
  takes no new questions until the next month: the tracker runs its own free manual search on the
  question and shows the matching pages instead. A question already under way may finish (up to $2
  over). `ATHENA_MONTH_START_DAY` (1–28, default 1, UTC) moves the start of the month, e.g. to
  match the day the Claude plan's monthly API credits renew.
- From 80% of the limit, supervisors and admins also get a warning at the top of the tracker's
  Dashboard (amber, then red once the limit is reached), without having to open Athena. They can
  hide it; it comes back when the level changes or a new month starts.
- An admin can tap "Add more" (Dashboard or spending card) to raise the limit by
  `ATHENA_ADD_MORE_USD` (default 25) for that month only (`POST /usage/more`).
- Safety stop, for a phone left listening: once one person's questions reach
  `ATHENA_PERSON_DAY_USD` (default 15; 0 = none) in a day, Athena pauses for that person, admins
  included, until midnight (`ATHENA_TIMEZONE`, default America/New_York). They get the manual search
  instead. Supervisors and admins see an alert on the Dashboard; an admin can tap "Let them
  continue" for another day's amount (`POST /usage/continue`). It's kept with the month's tally in
  the bucket, so it survives a restart or sleep. On the day the month starts over, so does the count.
- Hands-free also stops listening after 10 questions in a row without a touch (`Athena.HANDS_MAX`).
- There are no limits on the number of questions, page pictures or spoken replies a day; the old
  `DAILY_…` variables do nothing any more.
- It's an estimate: the Claude Console (Usage, Cost) has the exact figures. Update `PRICES` if
  the Claude prices change.

## Keeping the cost per question down

Athena's fixed instructions (her tools and system prompt, about 10,000 tokens with the web tools)
are the same for every question and every person. The server marks them so Claude stores them
once and later questions read them back at a twentieth of the input price, instead of paying to
store them again with each question. In the first two real questions that re-storing was about
43% of the cost.

- `ATHENA_PROMPT_CACHE=1h` (the default) keeps them for an hour after the last question, so a
  working day pays for storing them about once. Storing costs 2x the input price.
- `ATHENA_PROMPT_CACHE=5m` keeps them five minutes (1.25x). Cheaper only if questions are nearly
  always more than an hour apart.
- To check it's working, look at a question's first log line in Railway: `cache_read_input_tokens`
  should be around 10,000 (it is 0 on the first question after a quiet hour).
- If the Claude API ever refuses the marker, the server logs it once and carries on without it.

The startup log line ends with `code <12 characters>`: the first 12 characters of
`sha1sum athena.ts`, to confirm that what runs on Railway is this file.

## Natural voice (optional)

Without it, each phone reads Athena's short spoken reply in its own voice. With it, the phone
sends that reply (1–3 sentences) to `POST /speak`, the server asks ElevenLabs for it with the key
it keeps, and the phone plays the recording. The voice picker then shows **✨ Athena (natural
voice)** first and picks it unless someone chose a device voice.

- Only replies up to `ATHENA_VOICE_MAX_CHARS` (default 400) are sent; longer ones are read in the
  phone's voice. "Say it again" replays the recording without asking (or paying) again.
- `ATHENA_VOICE_MONTHLY_CHARS` (default 50,000) caps the characters per spending month, for
  everyone together. Past it, and whenever ElevenLabs fails, is out of credits or is slow (15 s),
  the phone just uses its own voice. It tries the natural voice again after a minute (half an hour
  once the month's characters are used up).
- Characters, replies and an estimate (`ATHENA_VOICE_USD_PER_1K`, default $0.05) show on the
  spending card under **Natural voice**. They don't count toward `ATHENA_MONTHLY_CAP_USD`; ElevenLabs
  bills them.
- Setup: ElevenLabs → Developers → API keys → create one (give it a monthly credit limit if
  offered) and add it in Railway as `ELEVENLABS_API_KEY`. Pick a voice (Voices or the Voice
  Library), copy its voice ID and add it as `ATHENA_VOICE_ID`. `ATHENA_VOICE_MODEL` defaults to
  `eleven_flash_v2_5` (fastest, cheapest); `eleven_multilingual_v2` sounds a little richer and
  costs about twice as much. The startup log says `voice eleven_flash_v2_5, up to 400 characters`
  when it's on, `voice phone's own` when it's off.

## Keeping the Railway bill low

Railway charges for memory by the minute, whether or not anyone is using Athena.

- **She sleeps.** The service has Railway's Serverless setting on, so it stops after about 10 quiet
  minutes and starts again on the next request (about 12 seconds). The spending tally and the
  manuals are in the bucket, so nothing is lost.
- **The tracker wakes her** when it opens, and checks in (`GET /health`) every few minutes while
  someone is using it. Closed, in the background, or untouched for 30 minutes: no check-ins. See
  `AthServer` in `index.html`. If she's still starting, the app says "Waking Athena up…".
- **Manuals are closed** once they've gone unused for `ATHENA_MANUALS_KEEP_MIN` minutes (default 30),
  and at most two are open at a time. The log says `manuals: closed 1 unused PDF · memory … → … MB`.

## Setup

1. Get a Claude API key: Claude Console (console.anthropic.com) → API keys. Add credit to the account.
2. Railway → project `phoenix-athena` → service `athena` → Variables → add `ANTHROPIC_API_KEY`.
   Railway restarts the service by itself.
3. Open Athena in the tracker. If the key is missing, she says so when she opens.
4. The manuals bucket is linked with reference variables on the `athena` service:
   `S3_BUCKET=${{manuals.BUCKET}}`, `S3_ACCESS_KEY_ID=${{manuals.ACCESS_KEY_ID}}`,
   `S3_SECRET_ACCESS_KEY=${{manuals.SECRET_ACCESS_KEY}}`, `S3_ENDPOINT=${{manuals.ENDPOINT}}`,
   `S3_REGION=${{manuals.REGION}}`. The log says `manuals: bucket reachable` when it works.

Optional variables: `ATHENA_MODEL` (default `claude-opus-5-6`), `ATHENA_EFFORT` (default `medium`),
`FIREBASE_PROJECTS`, `ALLOWED_ORIGINS`,
`ATHENA_MONTHLY_CAP_USD` (default 100), `ATHENA_MONTH_START_DAY` (default 1),
`ATHENA_ADD_MORE_USD` (default 25), `ATHENA_PERSON_DAY_USD` (default 15), `ATHENA_TIMEZONE`,
`ATHENA_PROMPT_CACHE` (default `1h`), and the natural-voice ones above (`ELEVENLABS_API_KEY`,
`ATHENA_VOICE_ID`, `ATHENA_VOICE_MODEL`, `ATHENA_VOICE_MAX_CHARS`, `ATHENA_VOICE_MONTHLY_CHARS`,
`ATHENA_VOICE_USD_PER_1K`), and `ATHENA_MANUALS_KEEP_MIN` (default 30).

## Changing it

Edit `athena.ts` here, then paste it into the function's code in Railway (or ask Claude to
update the function). The app's server address is `ATHENA_URL` in `index.html` and `demo/index.html`.
