/* Athena — the Phoenix maintenance assistant, and the home of the ride's PDFs.
 *
 * 1. POST /ask — the tracker app (GitHub Pages) sends the conversation so far
 *    and the user's Firebase sign-in token. This server checks the token and
 *    that the user is active staff in the tracker, keeps the Claude API key
 *    (never sent to the phone), fixes the model, instructions and tools, and
 *    streams Claude's turn back as one JSON object per line. The manual tools
 *    (search_manuals, read_pages, view_page, search_logbook) run on the phone;
 *    web search and web fetch run at Anthropic.
 *
 * 2. /manuals… — the manuals and reference PDFs live in a private Railway
 *    bucket. Admins upload them here (or copy them over from Firebase Storage);
 *    the server reads every page's text once (the search index the phone
 *    downloads and searches, also offline), and draws single pages as images,
 *    so a phone never has to open a 70 MB PDF.
 *
 * Variables (Railway → service → Variables):
 *   ANTHROPIC_API_KEY        required for /ask — from the Claude Console (console.anthropic.com)
 *   S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT, S3_REGION
 *                            the manuals bucket (reference variables to the Railway bucket)
 *   ATHENA_MODEL             default claude-opus-5-6
 *   ATHENA_EFFORT            default medium (low | medium | high | xhigh | max)
 *   FIREBASE_PROJECTS        default phoenix-maintenance-logs,vekoma-demo
 *   ALLOWED_ORIGINS          default https://denowonderwheel.github.io
 *   ATHENA_MONTHLY_CAP_USD   default 100 — Athena stops taking new questions once this month's
 *                            estimated Claude spending (all trackers and users together) reaches it; 0 = no limit.
 *                            The tracker shows the matching manual pages instead.
 *   ATHENA_ADD_MORE_USD      default 25 — what an admin's "Add more" adds to the limit, for that month only; 0 = no button
 *   ATHENA_PERSON_DAY_USD    default 15 — safety stop: once one person's questions reach it in a day, Athena
 *                            pauses for them until the next day or until an admin lets them continue; 0 = none
 *   ATHENA_TIMEZONE          default America/New_York — when that day starts
 *   ATHENA_MONTH_START_DAY   default 1 — the day of the month (1–28, UTC) the spending month starts
 *   ATHENA_PROMPT_CACHE      default 1h — how long Claude keeps Athena's fixed instructions ready
 *                            between questions (1h | 5m); see "Keeping the instructions ready" below
 *
 * Athena's natural voice (optional; without these the phone reads answers in its own voice):
 *   ELEVENLABS_API_KEY       from elevenlabs.io → Developers → API keys (never sent to the phone)
 *   ATHENA_VOICE_ID          the ElevenLabs voice to use (Voices → ⋯ → Copy voice ID)
 *   ATHENA_VOICE_MODEL       default eleven_flash_v2_5 (fast and cheapest); eleven_multilingual_v2 sounds a little richer
 *   ATHENA_VOICE_MAX_CHARS   default 400 — a longer reply is read in the phone's own voice instead
 *   ATHENA_VOICE_MONTHLY_CHARS default 50000 — once this month's natural-voice characters reach it (all users
 *                            together, same month as the spending limit), the phone's own voice takes over; 0 = no limit
 *   ATHENA_VOICE_USD_PER_1K  default 0.05 — for the estimate on the spending card only
 *
 * Keeping the Railway bill low:
 *   ATHENA_MANUALS_KEEP_MIN  default 30 — minutes a manual stays open in memory after it was last used
 *   The service has Railway's Serverless setting on: it stops when nothing is using it and starts again on
 *   the next request. The tracker checks in with GET /health while someone is using it, which keeps this awake.
 */
import Anthropic from "@anthropic-ai/sdk";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { S3Client } from "bun";
import { createCanvas } from "@napi-rs/canvas";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDFDocument } from "pdf-lib";

const env = (k: string, d = "") => (Bun.env[k] ?? "").trim() || d;
const MODEL = env("ATHENA_MODEL", "claude-opus-5-6");
const EFFORT = env("ATHENA_EFFORT", "medium");
// Keeping the instructions ready. Athena's tools and system prompt (about 10,000 tokens with the
// web tools) are the same for every question and every person. Marked on their own, Claude stores
// them once and each later question reads them for a twentieth of the price, instead of paying to
// store them again as part of that question. "1h" keeps them through a working day as long as
// someone asks at least once an hour (storing costs 2x the input price, once); "5m" is the plain
// default (1.25x) and only helps when questions come within five minutes of each other.
const PROMPT_TTL = env("ATHENA_PROMPT_CACHE", "1h") === "5m" ? "5m" : "1h";
let markSystem = true;   // switched off for good if the API ever refuses the marker
const PROJECTS = env("FIREBASE_PROJECTS", "phoenix-maintenance-logs,vekoma-demo").split(",").map(s => s.trim()).filter(Boolean);
const ORIGINS = env("ALLOWED_ORIGINS", "https://denowonderwheel.github.io").split(",").map(s => s.trim()).filter(Boolean);
const STAFF_ROLES = new Set(["admin", "supervisor", "mechanic"]);
const MAX_BODY = 30 * 1024 * 1024;
// Overridable only for local tests.
const JWKS_URL = env("FIREBASE_JWKS_URL", "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
const FIRESTORE = env("FIRESTORE_BASE_URL", "https://firestore.googleapis.com/v1");
const FB_STORAGE = env("FIREBASE_STORAGE_ORIGIN", "https://firebasestorage.googleapis.com");

const jwks = createRemoteJWKSet(new URL(JWKS_URL));
const client = new Anthropic({ maxRetries: 2 });

/* ---------------- instructions and tools (fixed here, not on the phone) ---------------- */

const SYSTEM = `You are Athena, the maintenance assistant for the crew of the Phoenix, a Vekoma Suspended Family Coaster (IB 45032) at Deno's Wonder Wheel Amusement Park, Coney Island. Mechanics and supervisors talk to you by voice from a phone, often on the ride, outdoors and busy. They use you the way they would use an experienced colleague: to look things up in the manuals, to troubleshoot a fault step by step, and to think a problem through.

Your sources, most authoritative first:
1. The ride's own documents — the Vekoma manual, parts lists, drawings, electrical diagrams, OEM documentation and the rest of the tracker's reference library — through search_manuals, read_pages and view_page. The documents available are listed at the start of the conversation.
2. The crew's own log book — daily inspection notes, grease log, parts and repairs — through search_logbook: what was found and done on this ride before.
3. The web — web_search and web_fetch — for what the ride's documents don't cover: bought-in components (a sensor, PLC, drive, motor or hydraulic part: prefer the manufacturer's own datasheet or manual), general engineering background, and standards.

How to work:
- For anything about this ride, search its documents first. If the first results miss, search again with other words: part names, bolt sizes (M16), part numbers, device tags (-X34F), section numbers (4.10.3), TS numbers (TS-G01). Read the pages before you rely on them.
- Page numbers are PDF page numbers (1 = the first page of the file). Printed page numbers can differ; always give the PDF page.
- Pages marked mostlyPicture (drawings, diagrams, scanned tables such as the TS-G01 torque tables) can have their content only in the image. Use view_page before you quote a number from one, and say which row and column you read.
- The documents point at each other; follow the reference to the actual value. Known paths in this ride's documents:
  - Torque: a value on the assembly drawing (Parts List) applies first. If the drawing gives none, Vekoma TS-G01 gives standard tables by bolt grade (8.8, 10.9, stainless, HV), material and lubrication; use the "lubricated" column when the bolts are secured with Loctite or are geomet coated, as its footnotes say. The OMM's torque section (7.5) gives only anchor nut torques.
  - Wear and rejection limits: OMM 7.3 says the critical rejection dimensions are on the Parts List drawings.
  - Part numbers: mechanical parts are in the Parts List tables (PART NR, 7 digits); electrical parts are in the Diagrams component lists by device tag; bought-in equipment is in the OEM documentation.
- Troubleshooting: work like a good ride technician. If it isn't clear, ask what the symptom or fault message is, where on the ride, and what changed. Check the log book for the same fault before. Narrow it down one step at a time, safest and simplest checks first, using the manual's fault and troubleshooting pages. Ask one question at a time.
- A value you have not read in a document or web page during this conversation must not appear in your answer. Never fill a gap with a typical or estimated value. If the documents don't answer it, say so plainly and point to the closest pages.
- Web information is not from Vekoma. Say where it came from ("from the sensor maker's datasheet, not the Vekoma manual") and never let it override the ride's documents.
- The crew must always be able to tell what the ride's documents say from what comes from you, because they act on the two differently. Whenever part of an answer is not something you read in the ride's documents or the log book during this conversation, say so in plain words right where it appears, in answer and in spoken alike: your own inference or reasoning from what the pages say, a likely cause you are suggesting, general engineering knowledge or common practice, and anything from the web. For example: "The manual doesn't say this; it's my own reasoning: …" or "That's general practice, not from the Vekoma manual." Never let an inference read as if the manual stated it. Also name those parts in give_answer's outside field.
- For torque, give newton metres as written. You may add foot-pounds converted with the factor 0.737; say it is converted.

Safety, always:
- The manuals and the park's procedures are the authority. Never suggest skipping a required step; bypassing, jumpering or defeating a safety device, interlock, sensor, brake or restraint check; or running the ride with riders after a fault until it has been fixed and tested as the manual requires.
- Work on electrical panels, the control system, hydraulics under pressure, or at height needs lockout/tagout and qualified people; say so when it applies. Don't walk anyone through live electrical work.
- If something sounds unsafe, or the ride may not be fit to run, say that first and plainly.

Answering: end every turn by calling give_answer exactly once — also when you are asking a question back.
- answer: what is shown on screen. Lead with the direct answer or the next step, then the details that matter (conditions, steps, related values). Plain text: short paragraphs or numbered steps, no markdown headings, no tables.
- spoken: what is read aloud. One to three short sentences with the key point, written for speech: units in words ("170 newton metres"), part numbers in digit groups, no URLs or symbols.
- sources: every document page and web page you took something from.
- outside: in a few words, which parts of the answer are not from the ride's documents or the log book (for example "the likely cause is my own inference" or "the sensor's switching distance is from the maker's datasheet"). Leave it empty only when everything in the answer was read in them.
- show: the page to open on the mechanic's screen, with the words to highlight. Set it whenever the answer gives a value or instruction you read on a document page (a torque, clearance, setting, limit, part number or procedure step), using the page it mainly came from. Copy each find passage character for character from the page text as read_pages or search_manuals gave it, one line each: the table row or sentence that holds the value. Leave show out for general explanations, questions back, and answers from the log book or the web alone.
- When the mechanic asks to see a page or where something came from ("show me where you got that", "open the page"), set show to that page and answer in one line, e.g. "Here it is: the Operation manual, page 130, the M16 row." If that page's text is already in this conversation, don't search or read it again.`;

const TOOLS: any[] = [
  {
    name: "search_manuals",
    description: "Keyword search over every page of the ride's documents (the tracker's page index). Returns the best-matching pages with the matching lines, the section heading when known, and whether the page is mostly a picture. Use words that would be printed on the page.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search words, part numbers, bolt sizes, device tags or a section number." },
        document: { type: "string", description: "A document key from the list at the start of the conversation, or ANY." },
      },
      required: ["query", "document"],
    },
  },
  {
    name: "read_pages",
    description: "The full text of up to 4 pages of one document. Table rows stay on one line each. Pages marked mostlyPicture may have their content only in the image: use view_page for those.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        document: { type: "string", description: "Document key." },
        pages: { type: "array", items: { type: "integer" }, description: "PDF page numbers, at most 4." },
      },
      required: ["document", "pages"],
    },
  },
  {
    name: "view_page",
    description: "Look at one page as an image: drawings, diagrams and picture-only tables. At most 4 per question.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        document: { type: "string", description: "Document key." },
        page: { type: "integer", description: "PDF page number." },
        area: { type: "string", enum: ["whole", "top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"],
                description: "Optional: look at part of the page, enlarged, to read small print in a drawing or table. Default whole." },
      },
      required: ["document", "page"],
    },
  },
  {
    name: "search_logbook",
    description: "Search the crew's own records for this ride: daily inspection item notes and inspection notes, grease log notes, and parts/repairs. Returns matching entries with dates and who signed them, newest first.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Words to look for, e.g. a part, fault or row." } },
      required: ["query"],
    },
  },
  {
    name: "give_answer",
    description: "Deliver your reply to the mechanic: shown on screen and read aloud. Call exactly once, at the end of every turn.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        found: { type: "string", enum: ["yes", "partly", "no", "question"], description: "Did the sources answer it? 'question' when you are asking the mechanic something." },
        answer: { type: "string" },
        spoken: { type: "string" },
        sources: {
          type: "array",
          items: {
            type: "object",
            properties: {
              document: { type: "string", description: "Document key, or empty for a web page." },
              page: { type: "integer", description: "PDF page, or 0 for a web page." },
              url: { type: "string", description: "Web address, or empty for a document page." },
              title: { type: "string", description: "Web page title, or empty." },
              what: { type: "string", description: "What it provided, in a few words." },
            },
            required: ["document", "page", "url", "title", "what"],
          },
        },
        outside: { type: "string", description: "Which parts of the answer are not from the ride's documents or the log book: your own inference, general knowledge, or the web. A few words. Empty when everything was read in them." },
        show: {
          type: "object",
          description: "Optional: the document page to open on the mechanic's screen, and the words to highlight on it. Set it when the answer gives a value or instruction read on a document page, or when the mechanic asks to see the page or where something came from. Leave it out otherwise.",
          properties: {
            document: { type: "string", description: "Document key." },
            page: { type: "integer", description: "PDF page number." },
            find: { type: "array", items: { type: "string" },
                    description: "1 to 3 passages to highlight, copied exactly from the page text as read_pages or search_manuals returned it: each from one line, under 80 characters, e.g. the table row or sentence with the value. Empty if you only saw the page as an image." },
            area: { type: "string", enum: ["whole", "top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"],
                    description: "Only for a page you saw as an image and have no text for: the part of the page the answer is in." },
          },
          required: ["document", "page", "find"],
        },
      },
      required: ["found", "answer", "spoken", "sources", "outside"],
    },
  },
  { type: "web_search_20260318", name: "web_search", max_uses: 5 },
  { type: "web_fetch_20260318", name: "web_fetch", max_uses: 5 },
];

/* ---------------- who may ask ---------------- */

type Who = { uid: string; project: string; name: string; role: string };
const roleCache = new Map<string, { at: number; role: string; disabled: boolean; name: string }>();

class HttpError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }

async function whoIs(req: Request): Promise<Who> {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) throw new HttpError(401, "signin", "Sign in to the tracker first.");
  let payload: any;
  try {
    ({ payload } = await jwtVerify(m[1], jwks, { algorithms: ["RS256"] }));
  } catch {
    throw new HttpError(401, "signin", "Your sign-in has expired — reload the tracker.");
  }
  const project = String(payload.aud || "");
  if (!PROJECTS.includes(project) || payload.iss !== `https://securetoken.google.com/${project}` || !payload.sub) {
    throw new HttpError(403, "project", "This tracker isn't connected to Athena.");
  }
  const uid = String(payload.sub);
  const key = project + "/" + uid;
  let rec = roleCache.get(key);
  if (!rec || Date.now() - rec.at > 10 * 60 * 1000) {
    const r = await fetch(`${FIRESTORE}/projects/${project}/databases/(default)/documents/users/${encodeURIComponent(uid)}`,
      { headers: { authorization: `Bearer ${m[1]}` } });
    if (r.status === 404 || r.status === 403) throw new HttpError(403, "staff", "Your tracker account isn't set up for Athena.");
    if (!r.ok) throw new HttpError(502, "lookup", "Couldn't check your tracker account — try again.");
    const f = ((await r.json()) as any).fields || {};
    rec = {
      at: Date.now(),
      role: f.role?.stringValue || "",
      disabled: !!f.disabled?.booleanValue,
      name: f.displayName?.stringValue || f.email?.stringValue || "",
    };
    roleCache.set(key, rec);
  }
  if (rec.disabled || !STAFF_ROLES.has(rec.role)) throw new HttpError(403, "staff", "Your tracker account isn't set up for Athena.");
  return { uid, project, name: rec.name, role: rec.role };
}

/* ---------------- spending: an estimate from the token counts Claude reports ----------------
   Kept per month for all trackers and users together, in the bucket at _athena/usage/<month start>.json.
   The Claude Console (Usage, Cost) has the exact figures. */

// US$ per million tokens: [input, output, cache read]. Cache writes cost 1.25× input (5 minutes)
// or 2× input (1 hour). Rates from the Claude pricing page, December 2026.
const PRICES: Record<string, [number, number, number]> = {
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
};
const PRICE_UNKNOWN: [number, number, number] = [5, 25, 0.5];   // a model not listed: the highest rates above
const WEB_SEARCH_USD = 0.01;                                      // $10 per 1,000 searches
const capRaw = Number(env("ATHENA_MONTHLY_CAP_USD", "100"));
const CAP = Number.isFinite(capRaw) && capRaw >= 0 ? capRaw : 100;
const CAP_GRACE = 2;   // a question already under way may finish, up to this much over a limit
const numEnv = (k: string, d: number) => { const x = Number(env(k, String(d))); return Number.isFinite(x) && x >= 0 ? x : d; };
const ADD_MORE = numEnv("ATHENA_ADD_MORE_USD", 25);
const PERSON_DAY = numEnv("ATHENA_PERSON_DAY_USD", 15);
const START_DAY = Math.min(28, Math.max(1, Math.floor(Number(env("ATHENA_MONTH_START_DAY", "1"))) || 1));

type Cost = { usd: number; searches: number; tokens: { input: number; cacheWrite: number; cacheRead: number; output: number } };
type Tally = { usd: number; questions: number };
type Stop = { id: string; day: string; at: string; user: string; name: string; project: string; usd: number; lifted?: { at: string; by: string } };
type Ledger = {
  period: string; start: string; end: string;
  usd: number; calls: number; questions: number; searches: number;
  tokens: Cost["tokens"];
  days: Record<string, Tally>;
  projects: Record<string, Tally>;
  users: Record<string, Tally & { name: string; project: string }>;
  voice?: { chars: number; clips: number; usd: number };   // the natural voice, billed by ElevenLabs, not Claude
  extra?: number;        // added to the monthly limit by an admin, for this month only
  added?: { at: string; by: string; usd: number }[];
  today?: { day: string; users: Record<string, { usd: number; extra: number }> };   // for the safety stop
  stops?: Stop[];        // when the safety stop paused someone
  updatedAt: string;
};

const num = (x: any) => Number(x) || 0;
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
function priceOf(model: string): [number, number, number] {
  if (PRICES[model]) return PRICES[model];
  const k = Object.keys(PRICES).sort((a, b) => b.length - a.length).find(k => model.startsWith(k + "-"));
  return k ? PRICES[k] : PRICE_UNKNOWN;
}

/** What one Claude response cost, from its usage (each attempt, when a fallback model was tried). */
function costOf(message: any): Cost {
  const u = message?.usage || {};
  const tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let usd = 0;
  const part = (x: any, model: string) => {
    const [pin, pout, pread] = priceOf(model);
    const cc = x.cache_creation || {};
    const w1h = num(cc.ephemeral_1h_input_tokens);
    const w5m = cc.ephemeral_5m_input_tokens != null ? num(cc.ephemeral_5m_input_tokens) : Math.max(0, num(x.cache_creation_input_tokens) - w1h);
    usd += (num(x.input_tokens) * pin + w5m * pin * 1.25 + w1h * pin * 2 + num(x.cache_read_input_tokens) * pread + num(x.output_tokens) * pout) / 1e6;
    tokens.input += num(x.input_tokens);
    tokens.cacheWrite += w5m + w1h;
    tokens.cacheRead += num(x.cache_read_input_tokens);
    tokens.output += num(x.output_tokens);
  };
  const its = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : null;
  if (its) for (const it of its) part(it, it.model || (it.type === "fallback_message" ? message.model : MODEL) || MODEL);
  else part(u, message?.model || MODEL);
  usd *= (u.speed === "fast" ? 2 : 1) * (u.inference_geo === "us" ? 1.1 : 1);
  const searches = num(u.server_tool_use?.web_search_requests);
  usd += searches * WEB_SEARCH_USD;
  return { usd: round6(usd), searches, tokens };
}

/** The spending month that contains d: starts on START_DAY at midnight UTC. */
function periodAt(d = new Date()) {
  let y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (d.getUTCDate() < START_DAY) m--;
  const start = new Date(Date.UTC(y, m, START_DAY));
  const end = new Date(Date.UTC(y, m + 1, START_DAY));
  return { key: start.toISOString().slice(0, 10), start, end };
}
type Period = ReturnType<typeof periodAt>;
const ledgerPath = (key: string) => `_athena/usage/${key}.json`;
const ledgers = new Map<string, Ledger>();
const ledgerLoads = new Map<string, Promise<Ledger>>();
const ledgerSaves = new Map<string, { running: boolean; again: boolean }>();

function emptyLedger(p: Period): Ledger {
  return { period: p.key, start: p.start.toISOString(), end: p.end.toISOString(), usd: 0, calls: 0, questions: 0, searches: 0,
    tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, days: {}, projects: {}, users: {}, updatedAt: "" };
}

/** This month's tally: read from the bucket once, then kept here. */
async function getLedger(p: Period = periodAt()): Promise<Ledger> {
  const have = ledgers.get(p.key);
  if (have) return have;
  let loading = ledgerLoads.get(p.key);
  if (!loading) {
    loading = (async () => {
      let l = emptyLedger(p);
      if (S3) {
        try {
          const stored = JSON.parse(await S3.file(ledgerPath(p.key)).text());
          l = { ...l, ...stored, tokens: { ...l.tokens, ...(stored.tokens || {}) } };
        } catch (e) {
          if (!isMissing(e)) {
            console.error("spending: couldn't read", ledgerPath(p.key) + ":", s3err(e));
            throw new HttpError(503, "spend", "Couldn't check Athena's spending for this month — try again in a minute.");
          }
        }
      }
      ledgers.set(p.key, l);
      return l;
    })().finally(() => ledgerLoads.delete(p.key));
    ledgerLoads.set(p.key, loading);
  }
  return loading;
}

/** Save a tally; saves of one month never overlap, and the last change always gets saved. */
function saveLedger(l: Ledger) {
  if (!S3) return;
  let st = ledgerSaves.get(l.period);
  if (!st) { st = { running: false, again: false }; ledgerSaves.set(l.period, st); }
  if (st.running) { st.again = true; return; }
  st.running = true;
  const s = st;
  (async () => {
    do {
      s.again = false;
      try { await S3.write(ledgerPath(l.period), JSON.stringify(l), { type: "application/json" }); }
      catch (e) { console.error("spending: couldn't save", ledgerPath(l.period) + ":", s3err(e)); }
    } while (s.again);
    s.running = false;
  })();
}

/** This month's limit, with what admins have added. */
const capOf = (l: Ledger) => CAP > 0 ? CAP + num(l.extra) : 0;

/** Today's date where the park is: the safety stop starts over at midnight there. */
const TZ = (() => { const z = env("ATHENA_TIMEZONE", "America/New_York"); try { new Intl.DateTimeFormat("en-CA", { timeZone: z }); return z; } catch { return "America/New_York"; } })();
const parkDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const personKey = (who: Who) => who.project + "/" + who.uid;

/** What one person has used today, and what they may use. */
function personDay(l: Ledger, key: string) {
  const day = parkDay();
  if (l.today?.day !== day) l.today = { day, users: {} };
  return l.today.users[key] ||= { usd: 0, extra: 0 };
}
const personOver = (d: { usd: number; extra: number }, grace = 0) => PERSON_DAY > 0 && d.usd >= PERSON_DAY + d.extra + grace;

async function recordSpend(who: Who, c: Cost, question: boolean): Promise<Ledger | null> {
  let l: Ledger;
  try { l = await getLedger(); } catch { console.error("spending: not recorded:", who.project + "/" + who.uid, c.usd); return null; }
  const add = (t: Tally) => { t.usd = round6(t.usd + c.usd); if (question) t.questions++; };
  l.usd = round6(l.usd + c.usd);
  l.calls++;
  if (question) l.questions++;
  l.searches += c.searches;
  for (const k of Object.keys(c.tokens) as (keyof Cost["tokens"])[]) l.tokens[k] = num(l.tokens[k]) + c.tokens[k];
  add(l.days[new Date().toISOString().slice(0, 10)] ||= { usd: 0, questions: 0 });
  add(l.projects[who.project] ||= { usd: 0, questions: 0 });
  const u = l.users[who.project + "/" + who.uid] ||= { usd: 0, questions: 0, name: who.name, project: who.project };
  if (who.name) u.name = who.name;
  add(u);
  const d = personDay(l, personKey(who)), was = personOver(d);
  d.usd = round6(d.usd + c.usd);
  if (!was && personOver(d)) {
    const at = new Date().toISOString();
    l.stops = [...(l.stops || []), { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), day: l.today!.day, at,
      user: personKey(who), name: who.name, project: who.project, usd: d.usd }].slice(-50);
    console.log(`safety stop: paused for ${personKey(who)} at $${d.usd.toFixed(2)} today`);
  }
  l.updatedAt = new Date().toISOString();
  saveLedger(l);
  return l;
}

/** A new question (rather than tool results for one under way): the last user turn has text. */
function isNewQuestion(msgs: any[]): boolean {
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== "user") return false;
  return typeof last.content === "string" || last.content.some((b: any) => b && b.type === "text");
}

const canSeeSpend = (who: Who) => who.role === "admin" || who.role === "supervisor";
const dollars = (x: number) => "$" + (Number.isInteger(x) ? String(x) : x.toFixed(2));
const resetDay = (l: Ledger) => new Date(l.end).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Refuse a new question at the monthly limit, or when this person has used today's safety limit. */
function checkCap(who: Who, l: Ledger, question: boolean) {
  const cap = capOf(l), grace = question ? 0 : CAP_GRACE;
  if (cap > 0 && l.usd >= cap + grace) {
    throw new HttpError(429, "cap", `Athena has reached this month's ${dollars(cap)} spending limit. She'll be back on ${resetDay(l)}.` +
      (who.role === "admin" && ADD_MORE > 0 ? " You can add more for this month from her spending card." : ""));
  }
  if (personOver(personDay(l, personKey(who)), grace)) {
    throw new HttpError(429, "daycap", "Athena is paused for you for the rest of today, because you've used today's safety limit. " +
      (who.role === "admin" ? "You can let yourself continue from her spending card." : "An admin can let you continue."));
  }
}

/** The safety stops of the last few days on this tracker, newest first. */
function stopsView(l: Ledger, who: Who, prev: Ledger | null) {
  const today = parkDay(), since = Date.now() - 3 * 86400000;
  return [...(prev?.stops || []), ...(l.stops || [])].filter(s => s.project === who.project && Date.parse(s.at) > since).reverse()
    .map(s => ({ id: s.id, day: s.day, at: s.at, name: s.name || "Someone", you: s.user === personKey(who), usd: s.usd,
      today: s.day === today, lifted: s.lifted ? s.lifted.by || "an admin" : "", paused: s.day === today && !s.lifted && personOver(personDay(l, s.user)) }));
}

/** The month so far, for a supervisor or admin: totals for all trackers, people for theirs only. */
/* ---------------- a newer model: a note for admins, never a switch ----------------
   Athena stays on MODEL until someone changes it. At most once a day, while she is awake anyway, she asks
   Anthropic for its list of models (free: no tokens) and remembers whether a newer one of the same family exists. */

type NewerModel = { id: string; name: string };
type ModelCheck = { at: number; model: string; newer: NewerModel | null };
const MODEL_CHECK_PATH = "_athena/model-check.json";
const MODEL_CHECK_EVERY = 24 * 3600 * 1000;
let modelCheck: ModelCheck | null = null;
let modelChecking: Promise<void> | null = null;

/** "claude-opus-5-6" → ["opus", [5, 6]]; a date on the end (…-20260401) isn't part of the version. */
function modelVersion(id: string): [string, number[]] | null {
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(String(id || ""));
  if (!m) return null;
  const nums = m[2].split("-").filter(x => x.length <= 2).map(Number);
  return nums.length ? [m[1], nums] : null;
}
function versionAfter(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -1, y = b[i] ?? -1;
    if (x !== y) return x > y;
  }
  return false;
}
/** The newest model of MODEL's family that is newer than MODEL, from Anthropic's list. */
function newestAfter(list: { id: string; display_name?: string }[]): NewerModel | null {
  const mine = modelVersion(MODEL);
  if (!mine) return null;
  let best: { v: number[]; id: string; name: string } | null = null;
  for (const x of list) {
    const v = modelVersion(x.id);
    if (!v || v[0] !== mine[0] || !versionAfter(v[1], mine[1])) continue;
    if (!best || versionAfter(v[1], best.v)) best = { v: v[1], id: x.id, name: String(x.display_name || x.id).slice(0, 60) };
  }
  return best ? { id: best.id, name: best.name } : null;
}
async function checkNewerModel() {
  if (S3 && !modelCheck) {
    try { modelCheck = JSON.parse(await S3.file(MODEL_CHECK_PATH).text()); } catch { /* not checked yet */ }
  }
  if (modelCheck && modelCheck.model === MODEL && Date.now() - num(modelCheck.at) < MODEL_CHECK_EVERY) return;
  const list: { id: string; display_name?: string }[] = [];
  for await (const x of client.models.list({ limit: 100 })) list.push({ id: x.id, display_name: x.display_name });
  modelCheck = { at: Date.now(), model: MODEL, newer: newestAfter(list) };
  console.log(`model check: on ${MODEL}` + (modelCheck.newer ? ` · newer: ${modelCheck.newer.id}` : " · nothing newer"));
  if (S3) await S3.write(MODEL_CHECK_PATH, JSON.stringify(modelCheck), { type: "application/json" }).catch(e => console.error("model check: couldn't save:", s3err(e)));
}
/** Never in anyone's way: the check runs on the side, and a failure only means no note. */
function newerModelSoon() {
  if (!env("ANTHROPIC_API_KEY") || !modelVersion(MODEL)) return;
  if (modelCheck && modelCheck.model === MODEL && Date.now() - num(modelCheck.at) < MODEL_CHECK_EVERY) return;
  modelChecking ||= checkNewerModel().catch(e => console.error("model check failed:", e?.message || e)).finally(() => { modelChecking = null; });
}
const modelName = (id: string) => {
  const v = modelVersion(id);
  return v ? `Claude ${v[0][0].toUpperCase()}${v[0].slice(1)} ${v[1].join(".")}` : id;
};
function modelView() {
  const c = modelCheck && modelCheck.model === MODEL ? modelCheck : null;
  return { id: MODEL, name: modelName(MODEL), newer: c?.newer || null };
}

function spendView(l: Ledger, who: Who, prev: Ledger | null) {
  const mine = l.projects[who.project] || { usd: 0, questions: 0 };
  return {
    estimate: true, cap: capOf(l), capReached: CAP > 0 && l.usd >= capOf(l),
    baseCap: CAP, extra: num(l.extra), addMore: CAP > 0 ? ADD_MORE : 0, personDay: PERSON_DAY,
    stops: stopsView(l, who, prev),
    start: l.start, end: l.end, resets: resetDay(l),
    usd: l.usd, questions: l.questions, calls: l.calls, searches: l.searches,
    tracker: { usd: mine.usd, questions: mine.questions },
    trackers: Object.keys(l.projects).length,
    users: Object.values(l.users).filter(u => u.project === who.project)
      .map(u => ({ name: u.name || "Someone", usd: u.usd, questions: u.questions })).sort((a, b) => b.usd - a.usd),
    days: Object.entries(l.days).sort(([a], [b]) => a.localeCompare(b)).map(([day, t]) => ({ day, usd: t.usd, questions: t.questions })),
    previous: prev && prev.calls ? { start: prev.start, end: prev.end, usd: prev.usd, questions: prev.questions } : null,
    voice: voiceOn() || l.voice ? { on: voiceOn(), chars: num(l.voice?.chars), clips: num(l.voice?.clips), usd: num(l.voice?.usd), cap: VOICE_MONTH } : null,
    ...(who.role === "admin" ? { model: modelView() } : {}),
  };
}

/** An admin adds to this month's limit (POST /usage/more), or lets a paused person continue today (POST /usage/continue).
    Each says what it saw, so a double tap or two admins at once can't add twice. */
async function changeLimit(req: Request, what: string): Promise<Response> {
  checkOrigin(req);
  const who = await whoIs(req);
  if (who.role !== "admin") throw new HttpError(403, "admin", "Only admins can do that.");
  let body: any;
  try { body = await req.json(); } catch { throw new HttpError(400, "bad", "Bad request."); }
  const l = await getLedger();
  const at = new Date().toISOString();
  if (what === "more") {
    if (!(CAP > 0 && ADD_MORE > 0)) throw new HttpError(400, "off", "Adding to the limit is turned off.");
    if (num(body?.cap) !== capOf(l) || body?.start !== l.start) throw new HttpError(409, "changed", "The limit has changed since you opened this. Check it and try again.");
    l.extra = round6(num(l.extra) + ADD_MORE);
    l.added = [...(l.added || []), { at, by: who.name, usd: ADD_MORE }];
    console.log(`limit: ${personKey(who)} added ${dollars(ADD_MORE)}; this month's limit is now ${dollars(capOf(l))}`);
  } else {
    const s = (l.stops || []).find(s => s.id === String(body?.id || "") && s.project === who.project);
    if (!s || s.lifted || s.day !== parkDay()) throw new HttpError(409, "changed", "That pause is already over.");
    s.lifted = { at, by: who.name };
    const d = personDay(l, s.user);
    d.extra = d.usd;   // a full day's amount from here
    console.log(`safety stop: ${personKey(who)} let ${s.user} continue today`);
  }
  l.updatedAt = at;
  saveLedger(l);
  return await spendingFor(req, who);
}

async function spending(req: Request): Promise<Response> {
  checkOrigin(req);
  const who = await whoIs(req);
  if (!canSeeSpend(who)) throw new HttpError(403, "supervisor", "Only supervisors and admins can see Athena's spending.");
  return await spendingFor(req, who);
}

async function spendingFor(req: Request, who: Who): Promise<Response> {
  newerModelSoon();
  const p = periodAt();
  const l = await getLedger(p);
  let prev: Ledger | null = null;
  try { prev = await getLedger(periodAt(new Date(p.start.getTime() - 86400000))); } catch { /* shown without last month */ }
  return json(req, 200, spendView(l, who, prev));
}

/* ---------------- natural voice: ElevenLabs reads Athena's short spoken reply ----------------
   POST /speak {text} → audio/mpeg. Any refusal here (not set up, too long, this month's characters
   used up, ElevenLabs down) just makes the phone read the reply in its own voice instead. */

const VOICE_ID = env("ATHENA_VOICE_ID");
const VOICE_MODEL = env("ATHENA_VOICE_MODEL", "eleven_flash_v2_5");
const VOICE_BASE = env("ELEVENLABS_BASE_URL", "https://api.elevenlabs.io").replace(/\/$/, "");   // overridable only for local tests
const VOICE_MAX = Math.max(1, Math.floor(numEnv("ATHENA_VOICE_MAX_CHARS", 400)));
const VOICE_MONTH = Math.floor(numEnv("ATHENA_VOICE_MONTHLY_CHARS", 50000));
const VOICE_USD_1K = numEnv("ATHENA_VOICE_USD_PER_1K", 0.05);
const voiceOn = () => !!(env("ELEVENLABS_API_KEY") && VOICE_ID);

/** What gets read aloud: no links, one line. */
const speakable = (t: string) => t.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();

async function speak(req: Request): Promise<Response> {
  checkOrigin(req);
  const who = await whoIs(req);
  if (!voiceOn()) throw new HttpError(503, "novoice", "Athena's natural voice isn't set up.");
  let body: any;
  try { body = await req.json(); } catch { throw new HttpError(400, "bad", "Bad request."); }
  const text = speakable(String(body?.text ?? "").slice(0, 20000));
  if (!text) throw new HttpError(400, "bad", "Nothing to say.");
  if (text.length > VOICE_MAX) throw new HttpError(413, "toolong", `Longer than ${VOICE_MAX} characters.`);
  const l = await getLedger();
  const v = (l.voice ||= { chars: 0, clips: 0, usd: 0 });
  if (VOICE_MONTH > 0 && num(v.chars) + text.length > VOICE_MONTH) {
    throw new HttpError(429, "voicecap", `The natural voice has used this month's ${VOICE_MONTH.toLocaleString("en-US")} characters. It's back on ${resetDay(l)}.`);
  }

  let r: Response;
  try {
    r = await fetch(`${VOICE_BASE}/v1/text-to-speech/${encodeURIComponent(VOICE_ID)}/stream?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": env("ELEVENLABS_API_KEY"), "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: VOICE_MODEL }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e: any) {
    console.error("voice: ElevenLabs unreachable:", e?.name || e);
    throw new HttpError(502, "voicefail", "The natural voice isn't answering.");
  }
  if (!r.ok || !r.body) {
    let why = "";
    try { const j: any = await r.json(); why = j?.detail?.status || j?.detail?.message || j?.detail || ""; } catch { /* not JSON */ }
    console.error("voice: ElevenLabs said", r.status, typeof why === "string" ? why.slice(0, 200) : JSON.stringify(why).slice(0, 200));
    if (why === "quota_exceeded") throw new HttpError(502, "voicecap", "The natural voice has used up this month's ElevenLabs credits.");
    throw new HttpError(502, "voicefail", "The natural voice isn't available right now.");
  }
  v.chars = num(v.chars) + text.length;
  v.clips = num(v.clips) + 1;
  v.usd = round6(num(v.usd) + text.length / 1000 * VOICE_USD_1K);
  l.updatedAt = new Date().toISOString();
  saveLedger(l);
  return new Response(r.body, { status: 200, headers: { ...cors(req), "content-type": "audio/mpeg", "cache-control": "no-store" } });
}

/* ---------------- HTTP ---------------- */

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") || "";
  const h: Record<string, string> = { "vary": "origin" };
  if (ORIGINS.includes(o)) {
    h["access-control-allow-origin"] = o;
    h["access-control-allow-headers"] = "authorization, content-type";
    h["access-control-allow-methods"] = "POST, GET, DELETE, OPTIONS";
    h["access-control-max-age"] = "86400";
  }
  return h;
}

function checkOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && !ORIGINS.includes(origin)) throw new HttpError(403, "origin", "Not allowed from this website.");
}

const json = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "content-type": "application/json" } });

function checkMessages(body: any): any[] {
  const msgs = body && body.messages;
  if (!Array.isArray(msgs) || !msgs.length || msgs.length > 400) throw new HttpError(400, "bad", "Bad request.");
  for (const m of msgs) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || !(typeof m.content === "string" || Array.isArray(m.content))) {
      throw new HttpError(400, "bad", "Bad request.");
    }
  }
  if (msgs[0].role !== "user") throw new HttpError(400, "bad", "Bad request.");
  return msgs;
}

function friendly(e: any): { code: string; message: string } {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return { code: "key", message: "Athena's Claude key isn't set up or doesn't work. An admin needs to add it in Railway (ANTHROPIC_API_KEY)." };
  }
  if (e instanceof Anthropic.RateLimitError) return { code: "busy", message: "Claude is busy right now — try again in a minute." };
  if (e instanceof Anthropic.InternalServerError) return { code: "busy", message: "Claude is overloaded right now — try again in a minute." };
  if (e instanceof Anthropic.BadRequestError) {
    const msg = String(e.message || "");
    if (/credit balance|billing/i.test(msg)) return { code: "billing", message: "The Claude account is out of credit. An admin needs to add credit in the Claude Console." };
    return { code: "bad", message: "Claude couldn't take that request. Start a new conversation and try again." };
  }
  if (e instanceof Anthropic.APIConnectionError) return { code: "network", message: "Couldn't reach Claude — try again." };
  return { code: "error", message: "Something went wrong — try again." };
}

async function ask(req: Request): Promise<Response> {
  checkOrigin(req);
  const who = await whoIs(req);
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new HttpError(413, "big", "This conversation is too long — start a new one.");
  let body: any;
  try { body = await req.json(); } catch { throw new HttpError(400, "bad", "Bad request."); }
  const messages = checkMessages(body);
  if (!env("ANTHROPIC_API_KEY")) {
    throw new HttpError(503, "key", "Athena's Claude key isn't set up yet. An admin needs to add ANTHROPIC_API_KEY in Railway.");
  }
  const question = isNewQuestion(messages);
  checkCap(who, await getLedger(), question);

  const params: any = {
    model: MODEL,
    max_tokens: 16000,
    system: markSystem
      ? [{ type: "text", text: SYSTEM, cache_control: PROMPT_TTL === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" } }]
      : SYSTEM,
    tools: TOOLS,
    tool_choice: { type: "auto" },
    thinking: { type: "adaptive" },
    output_config: { effort: EFFORT },
    cache_control: { type: "ephemeral" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    metadata: { user_id: (who.project + ":" + who.uid).slice(0, 200) },
    messages,
  };
  if (typeof body.container === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(body.container)) params.container = body.container;

  const enc = new TextEncoder();
  const out = new TransformStream<Uint8Array, Uint8Array>();
  const w = out.writable.getWriter();
  let open = true;
  const send = (o: unknown) => { if (open) w.write(enc.encode(JSON.stringify(o) + "\n")).catch(() => { open = false; }); };
  const abort = new AbortController();
  req.signal?.addEventListener("abort", () => abort.abort());

  (async () => {
    const ping = setInterval(() => send({ t: "ping" }), 15000);
    let stream: any = null, recorded = false;
    try {
      send({ t: "start" });
      const began = Date.now();
      const run = () => {
        stream = client.beta.messages.stream(params, { signal: abort.signal });
        stream.on("text", (d: string) => send({ t: "text", d }));
        stream.on("contentBlock", (b: any) => {
          if (b.type === "tool_use" || b.type === "server_tool_use") send({ t: "call", name: b.name, input: b.input });
        });
        return stream.finalMessage();
      };
      let message: any;
      try {
        message = await run();
      } catch (e: any) {
        // The marker on the instructions was refused before anything was produced: carry on without it.
        if (!(e?.status === 400 && Array.isArray(params.system) && /cache_control|ttl/i.test(String(e?.message || "")) && !abort.signal.aborted)) throw e;
        console.error("the marker on Athena's instructions was refused; carrying on without it:", e?.message || e);
        markSystem = false;
        params.system = SYSTEM;
        message = await run();
      }
      const cost = costOf(message);
      recorded = true;
      const l = await recordSpend(who, cost, question);
      send({ t: "done", message, ...(canSeeSpend(who) && l ? { spend: { cost: cost.usd, usd: l.usd, cap: capOf(l), questions: l.questions, resets: resetDay(l) } } : {}) });
      console.log(JSON.stringify({ at: new Date().toISOString(), user: who.project + "/" + who.uid, role: who.role,
        stop: message.stop_reason, model: message.model, effort: EFFORT, ms: Date.now() - began, usd: cost.usd, usage: message.usage }));
    } catch (e: any) {
      // Stopped or failed part way: what was already used is still billed.
      const partial = !recorded && stream?.currentMessage;
      if (partial?.usage) {
        const cost = costOf(partial);
        if (cost.usd > 0) {
          recordSpend(who, cost, question).catch(() => {});
          console.log(JSON.stringify({ at: new Date().toISOString(), user: who.project + "/" + who.uid, role: who.role,
            stop: abort.signal.aborted ? "stopped" : "error", model: partial.model, usd: cost.usd, usage: partial.usage }));
        }
      }
      if (!abort.signal.aborted) {
        console.error("claude error:", e?.status || "", e?.message || e);
        send({ t: "error", ...friendly(e) });
      }
    } finally {
      clearInterval(ping);
      open = false;
      w.close().catch(() => {});
    }
  })();

  return new Response(out.readable, {
    headers: { ...cors(req), "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

/* =====================================================================
   Manuals — the PDFs, their page text (search index) and page images
   =====================================================================
   Bucket layout, one folder per tracker (Firebase project):
     <project>/manifest.json               every file: name, size, index status
     <project>/files/<key>.pdf             the PDF
     <project>/text/<key>-<ver>.json.gz    [{ p, t, h, pic }] — one entry per page
     <project>/pages/<key>/<name>-page-<n>.pdf   one page as its own PDF, cut the first time someone asks
   A file's key never changes, and a replaced PDF gets a new key, so page
   images and text can be cached for good. */

const MB = 1024 * 1024;
const MAX_PDF = 200 * MB;
const PATH_STYLE = env("S3_PATH_STYLE") === "1";
// Railway buckets use virtual-hosted addresses (https://<bucket>.t3.storageapi.dev).
// Bun's client expects the bucket already in the endpoint for that style.
function bucketEndpoint(endpoint: string, bucket: string) {
  if (PATH_STYLE) return endpoint;
  try {
    const u = new URL(endpoint);
    if (!u.hostname.startsWith(bucket + ".")) u.hostname = bucket + "." + u.hostname;
    return u.origin;
  } catch { return endpoint; }
}
const S3 = env("S3_BUCKET") ? new S3Client({
  bucket: env("S3_BUCKET"),
  accessKeyId: env("S3_ACCESS_KEY_ID"),
  secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
  endpoint: bucketEndpoint(env("S3_ENDPOINT", "https://t3.storageapi.dev"), env("S3_BUCKET")),
  region: env("S3_REGION", "auto"),
  virtualHostedStyle: !PATH_STYLE,
}) : null;

const pdfPath = (project: string, key: string) => `${project}/files/${key}.pdf`;
const textPath = (project: string, key: string, ver: string) => `${project}/text/${key}-${ver}.json.gz`;
const KEY_RE = /^[a-z]{2}_[a-z0-9]{6,40}$/;

/** What the bucket said, for the log. */
const s3err = (e: any) => [e?.code, e?.name, e?.message].filter(Boolean).join(" · ") || String(e);
const isMissing = (e: any) => /NoSuchKey|NotFound|ENOENT/i.test(String(e?.code || "") + " " + String(e?.name || ""));

/** Whether an object is in the bucket (a listing, whose errors say what went wrong). */
async function has(path: string): Promise<boolean> {
  const r: any = await storage().list({ prefix: path, maxKeys: 1 });
  return !!(r?.contents || []).some((o: any) => o.key === path);
}

function storage(): S3Client {
  if (!S3) throw new HttpError(503, "storage", "The manuals storage isn't connected yet. An admin needs to link the Railway bucket (S3_BUCKET…) to the athena service.");
  return S3;
}

function admin(who: Who) {
  if (who.role !== "admin") throw new HttpError(403, "admin", "Only admins can change the manuals.");
}

/* ---------- the manifest: read from the bucket once, then kept here; changes are serialized ---------- */

type FileRec = {
  name: string; size: number; uploadedAt: string; uploadedBy: string; from: "upload" | "firebase"; source?: string;
  status: "queued" | "indexing" | "ready" | "failed"; ver?: string; pages?: number; picturePages?: number; indexedAt?: string; error?: string;
};
type Manifest = { files: Record<string, FileRec> };
const manifests = new Map<string, Manifest>();
const manifestLocks = new Map<string, Promise<unknown>>();
const progress = new Map<string, { done: number; total: number }>();

async function readManifest(project: string): Promise<Manifest> {
  const cached = manifests.get(project);
  if (cached) return cached;
  let m: Manifest;
  try {
    m = JSON.parse(await storage().file(`${project}/manifest.json`).text());
  } catch (e) {
    if (!isMissing(e)) throw e;
    m = { files: {} };   // nothing stored for this tracker yet
  }
  if (!m.files || typeof m.files !== "object") m.files = {};
  manifests.set(project, m);
  return m;
}

/** Change the manifest and save it. Calls run one at a time per project. */
function changeManifest<T>(project: string, fn: (m: Manifest) => T): Promise<T> {
  const run = (manifestLocks.get(project) || Promise.resolve()).catch(() => {}).then(async () => {
    const m = await readManifest(project);
    const out = fn(m);
    try {
      await storage().write(`${project}/manifest.json`, JSON.stringify(m), { type: "application/json" });
    } catch (e) {
      manifests.delete(project);   // re-read the saved copy next time
      throw e;
    }
    return out;
  });
  manifestLocks.set(project, run);
  return run;
}

function publicFiles(project: string, m: Manifest) {
  const files: Record<string, unknown> = {};
  for (const [key, f] of Object.entries(m.files)) {
    const p = progress.get(project + "/" + key);
    files[key] = { ...f, source: undefined, ...(p && f.status === "indexing" ? { done: p.done, total: p.total } : {}) };
  }
  return files;
}

/* ---------- uploads: streamed straight into the bucket ---------- */

function newKey(prefix: string) {
  return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function cleanName(name: string | null) {
  const n = String(name || "").split(/[\\/]/).pop()!.replace(/[^\w .()+,-]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
  return n ? (/\.pdf$/i.test(n) ? n : n + ".pdf") : "document.pdf";
}

const isPdf = (head: Uint8Array) => new TextDecoder("latin1").decode(head).includes("%PDF-");

async function streamToBucket(body: ReadableStream<Uint8Array>, path: string, name: string): Promise<number> {
  const w = storage().file(path).writer({
    partSize: 8 * MB, retry: 3, type: "application/pdf",
    contentDisposition: `inline; filename="${name.replace(/"/g, "")}"`,
  });
  let n = 0, ok = false, checked = false;
  let head = new Uint8Array(0);
  try {
    for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
      if (!checked) {
        const h = new Uint8Array(Math.min(1024, head.length + chunk.length));
        h.set(head.subarray(0, h.length));
        h.set(chunk.subarray(0, h.length - head.length), head.length);
        head = h;
        if (head.length >= 1024) {
          if (!isPdf(head)) throw new HttpError(400, "notpdf", "That file isn't a PDF.");
          checked = true;
        }
      }
      n += chunk.length;
      if (n > MAX_PDF) throw new HttpError(413, "big", "That PDF is over the 200 MB limit.");
      const r = w.write(chunk);
      if (r instanceof Promise) await r;
    }
    if (!checked && !isPdf(head)) throw new HttpError(400, "notpdf", "That file isn't a PDF.");
    if (!n) throw new HttpError(400, "empty", "The file was empty.");
    await w.end();
    ok = true;
    return n;
  } finally {
    if (!ok) {
      try { await w.end(); } catch { /* nothing was saved */ }
      try { await storage().delete(path); } catch { /* already gone */ }
    }
  }
}

async function upload(req: Request, url: URL, who: Who) {
  admin(who);
  if (Number(req.headers.get("content-length") || 0) > MAX_PDF) throw new HttpError(413, "big", "That PDF is over the 200 MB limit.");
  if (!req.body) throw new HttpError(400, "empty", "The file was empty.");
  const name = cleanName(url.searchParams.get("name"));
  const key = newKey("up");
  const size = await streamToBucket(req.body, pdfPath(who.project, key), name);
  const file = await changeManifest(who.project, m => (m.files[key] = {
    name, size, uploadedAt: new Date().toISOString(), uploadedBy: who.name, from: "upload", status: "queued",
  }));
  enqueue(who.project, key);
  console.log(`manuals: ${who.project} upload ${key} ${name} ${(size / MB).toFixed(1)} MB by ${who.uid}`);
  return { key, file };
}

/** Copy a PDF the tracker has in Firebase Storage. Only that project's own bucket is allowed. */
async function importFromFirebase(req: Request, who: Who) {
  admin(who);
  let body: any;
  try { body = await req.json(); } catch { throw new HttpError(400, "bad", "Bad request."); }
  let u: URL;
  try { u = new URL(String(body?.url || "")); } catch { throw new HttpError(400, "bad", "That isn't a link to a PDF in the tracker's storage."); }
  const m = u.pathname.match(/^\/v0\/b\/([^/]+)\/o\/([^/]+)$/);
  const buckets = [`${who.project}.firebasestorage.app`, `${who.project}.appspot.com`];
  if (u.origin !== FB_STORAGE || !m || !buckets.includes(m[1])) {
    throw new HttpError(400, "source", "That isn't a link to a PDF in this tracker's Firebase storage.");
  }
  const source = decodeURIComponent(m[2]);
  const key = "fb_" + new Bun.CryptoHasher("sha1").update(m[1] + "/" + source).digest("hex").slice(0, 20);
  const have = (await readManifest(who.project)).files[key];
  if (have && (await has(pdfPath(who.project, key)))) return { key, file: have, already: true };

  const name = cleanName(body?.name || source);
  let res: Response;
  try {
    res = await fetch(u.toString(), { redirect: "error" });
  } catch {
    throw new HttpError(502, "firebase", "Couldn't download it from Firebase — try again.");
  }
  if (!res.ok || !res.body) {
    throw new HttpError(502, "firebase", res.status === 403 || res.status === 404
      ? `Firebase says the tracker's link to ${name} doesn't work (HTTP ${res.status}). Upload that PDF again instead.`
      : `Couldn't download ${name} from Firebase (HTTP ${res.status}) — try again.`);
  }
  const size = await streamToBucket(res.body, pdfPath(who.project, key), name);
  const file = await changeManifest(who.project, mm => (mm.files[key] = {
    name, size, uploadedAt: new Date().toISOString(), uploadedBy: who.name, from: "firebase", source, status: "queued",
  }));
  enqueue(who.project, key);
  console.log(`manuals: ${who.project} copied ${key} ${name} ${(size / MB).toFixed(1)} MB from Firebase for ${who.uid}`);
  return { key, file };
}

async function removeFile(key: string, who: Who) {
  admin(who);
  const old = await changeManifest(who.project, m => { const f = m.files[key]; delete m.files[key]; return f; });
  if (!old) throw new HttpError(404, "nofile", "That file isn't in the manuals storage.");
  await storage().delete(pdfPath(who.project, key)).catch(() => {});
  if (old.ver) await storage().delete(textPath(who.project, key, old.ver)).catch(() => {});
  await removePagePdfs(who.project, key).catch(e => console.error("manuals: couldn't delete cut pages:", s3err(e)));
  docCache.forget(who.project + "/" + key);
  pageCutter.forget(who.project + "/" + key);
  console.log(`manuals: ${who.project} deleted ${key} ${old.name} by ${who.uid}`);
  return { deleted: key };
}

/* ---------- reading the text of every page (same rules the tracker used in the browser) ---------- */

const PICTURE_WORDS = 40;        // fewer words than this = mostly a drawing or a scan
const MAX_PAGE_CHARS = 60000;
let fontDir = "";
try { fontDir = new URL("../../standard_fonts/", import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs")).pathname; } catch { /* use built-in fonts */ }
const PDF_OPTS = { disableFontFace: true, isEvalSupported: false, verbosity: 0, ...(fontDir ? { standardFontDataUrl: fontDir } : {}) };

// Drawings print title blocks and parts tables rotated 90°: group the text by
// writing direction and rebuild each group line by line in its own coordinates.
function itemsToText(items: any[]) {
  const groups = new Map<number, any[]>();
  for (const it of items) {
    if (!it.str || !it.str.trim() || !it.transform) continue;
    const [a, b] = it.transform;
    const angle = Math.round(Math.atan2(b, a) / (Math.PI / 2)) * 90;
    if (!groups.has(angle)) groups.set(angle, []);
    groups.get(angle)!.push(it);
  }
  return [...groups.entries()].sort((g1, g2) => g2[1].length - g1[1].length)
    .map(([angle, list]) => rowsToText(list, angle)).filter(Boolean).join("\n");
}

function rowsToText(items: any[], angle: number) {
  const rad = (angle * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
  const rows: { y: number; h: number; parts: { x: number; w: number; s: string }[] }[] = [];
  for (const it of items) {
    const [, , c, d, e, f] = it.transform;
    const x = e * cos + f * sin, y = -e * sin + f * cos;
    const h = Math.hypot(c, d) || it.height || 8;
    let row = rows.find(r => Math.abs(r.y - y) <= Math.max(2, h * 0.4));
    if (!row) { row = { y, h, parts: [] }; rows.push(row); }
    row.parts.push({ x, w: it.width || 0, s: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map(r => {
    r.parts.sort((a, b) => a.x - b.x);
    let line = "", end: number | null = null;
    for (const p of r.parts) {
      if (end !== null) { const gap = p.x - end; line += gap > r.h * 1.5 ? "   " : (gap > r.h * 0.15 ? " " : ""); }
      line += p.s;
      end = p.x + p.w;
    }
    return line.replace(/\s+$/, "");
  }).filter(Boolean).join("\n");
}

function findHeading(text: string) {
  for (const l of text.split("\n").slice(0, 12)) {
    const m = l.trim().match(/^(\d{1,2}(?:\.\d{1,2}){1,3})\s+([A-Z][^.]{2,70})$/);
    if (m) return `${m[1]} ${m[2].trim()}`;
  }
  const ts = text.match(/TS No\.?:?\s*(TS-[A-Z]\d{2})/);
  return ts ? ts[1] : "";
}

async function extractPages(data: Uint8Array, onProgress: (done: number, total: number) => void) {
  const task = pdfjs.getDocument({ data, ...PDF_OPTS });
  const pdf = await task.promise;
  const pages: { p: number; t: string; h: string; pic: number }[] = [];
  let heading = "", headingPage = 0;
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      let text = itemsToText((await page.getTextContent()).items);
      if (text.length > MAX_PAGE_CHARS) text = text.slice(0, MAX_PAGE_CHARS);
      const words = (text.match(/\S+/g) || []).length;
      const own = findHeading(text);
      if (own) { heading = own; headingPage = n; }
      else if (n - headingPage > 12) heading = "";
      const contents = (text.match(/\.{8,}/g) || []).length >= 3;   // a contents page is short but not a picture
      pages.push({ p: n, t: text, h: heading, pic: words < PICTURE_WORDS && !contents ? 1 : 0 });
      page.cleanup();
      if (n % 5 === 0 || n === pdf.numPages) onProgress(n, pdf.numPages);
    }
  } finally {
    await task.destroy();
  }
  return pages;
}

/* ---------- the index queue: one PDF at a time, resumed after a restart ---------- */

const queue: [string, string][] = [];
let queueRunning = false;

function enqueue(project: string, key: string) {
  if (!queue.some(([p, k]) => p === project && k === key)) queue.push([project, key]);
  if (!queueRunning) runQueue();
}

async function runQueue() {
  queueRunning = true;
  try {
    while (queue.length) {
      const [project, key] = queue.shift()!;
      await indexOne(project, key).catch(e => console.error(`manuals: index ${project}/${key}:`, s3err(e)));
    }
  } finally {
    queueRunning = false;
  }
}

async function indexOne(project: string, key: string) {
  const id = project + "/" + key;
  const there = await changeManifest(project, m => {
    const f = m.files[key];
    if (f) { f.status = "indexing"; f.error = ""; }
    return !!f;
  });
  if (!there) return;
  const started = Date.now();
  try {
    const data = new Uint8Array(await storage().file(pdfPath(project, key)).arrayBuffer());
    progress.set(id, { done: 0, total: 0 });
    const pages = await extractPages(data, (done, total) => progress.set(id, { done, total }));
    const ver = Date.now().toString(36);
    await storage().write(textPath(project, key, ver), Bun.gzipSync(JSON.stringify(pages)), { type: "application/gzip" });
    const old = await changeManifest(project, m => {
      const f = m.files[key];
      if (!f) return ver;   // deleted meanwhile: drop what was just written
      const prev = f.ver;
      Object.assign(f, { status: "ready", ver, pages: pages.length, picturePages: pages.filter(p => p.pic).length,
                         indexedAt: new Date().toISOString(), error: "" });
      return prev;
    });
    if (old && old !== ver) await storage().delete(textPath(project, key, old)).catch(() => {});
    else if (old === ver) await storage().delete(textPath(project, key, ver)).catch(() => {});
    console.log(`manuals: indexed ${id} · ${pages.length} pages in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (e: any) {
    const msg = /password|encrypt/i.test(String(e?.message)) ? "the PDF is password-protected"
      : /Invalid PDF|FormatError|bad XRef/i.test(String(e?.message)) ? "the PDF looks damaged — try saving it again and re-uploading"
      : "couldn't read this PDF (" + String(e?.message || e).slice(0, 120) + ")";
    await changeManifest(project, m => { const f = m.files[key]; if (f) { f.status = "failed"; f.error = msg; } }).catch(() => {});
    throw e;
  } finally {
    progress.delete(id);
  }
}

/** After a restart, finish whatever was waiting to be indexed. */
async function resumeIndexing() {
  if (!S3) return;
  try {
    await storage().list({ maxKeys: 1 });
    console.log("manuals: bucket reachable");
  } catch (e) {
    console.error("manuals: can't reach the bucket:", s3err(e));
  }
  for (const project of PROJECTS) {
    try {
      const m = await readManifest(project);
      for (const [key, f] of Object.entries(m.files)) if (f.status === "queued" || f.status === "indexing") enqueue(project, key);
    } catch (e: any) {
      console.error(`manuals: couldn't read ${project}'s manifest:`, s3err(e));
    }
  }
}

/* ---------- page images: drawn here so the phone only gets a picture ---------- */

const AREAS: Record<string, number[]> = {
  "whole": [0, 0, 1, 1], "top": [0, 0, 1, 0.55], "bottom": [0, 0.45, 1, 1], "left": [0, 0, 0.55, 1], "right": [0.45, 0, 1, 1],
  "top-left": [0, 0, 0.55, 0.55], "top-right": [0.45, 0, 1, 0.55], "bottom-left": [0, 0.45, 0.55, 1], "bottom-right": [0.45, 0.45, 1, 1],
};

/** Open PDFs, the most recently used kept (each one is the whole file in memory) until they've gone unused for a while. */
const KEEP_MIN = Math.max(1, numEnv("ATHENA_MANUALS_KEEP_MIN", 30));
type OpenPdf = { at: number; p: Promise<any>; busy: number; closing: boolean };
const docCache = {
  max: 2,
  open: new Map<string, OpenPdf>(),
  /** Run fn with the PDF open; it stays open at least until fn is done. */
  async use<T>(project: string, key: string, fn: (pdf: any) => Promise<T>): Promise<T> {
    const e = this.get(project, key);
    e.busy++;
    try { return await fn(await e.p); }
    finally {
      e.busy--;
      e.at = Date.now();
      if (e.closing && !e.busy) this.close(e);
      this.trim();
    }
  },
  get(project: string, key: string): OpenPdf {
    const id = project + "/" + key;
    const hit = this.open.get(id);
    if (hit) { hit.at = Date.now(); return hit; }
    const p = (async () => {
      let data: Uint8Array;
      try {
        data = new Uint8Array(await storage().file(pdfPath(project, key)).arrayBuffer());
      } catch (e) {
        if (isMissing(e)) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
        throw e;
      }
      return await pdfjs.getDocument({ data, ...PDF_OPTS }).promise;
    })();
    const e: OpenPdf = { at: Date.now(), p, busy: 0, closing: false };
    p.catch(() => { if (this.open.get(id) === e) this.open.delete(id); });
    this.open.set(id, e);
    this.trim(id);
    return e;
  },
  /** Close the longest unused PDFs beyond the limit, but never one in use. */
  trim(keep = "") {
    const idle = [...this.open.entries()].filter(([id, e]) => !e.busy && id !== keep).sort((a, b) => a[1].at - b[1].at);
    while (this.open.size > this.max && idle.length) this.forget(idle.shift()![0]);
  },
  forget(id: string) {
    const e = this.open.get(id);
    if (!e) return;
    this.open.delete(id);
    if (e.busy) { e.closing = true; return; }   // closed once the page being drawn is done
    return this.close(e);
  },
  // The loading task is what frees the file; the document itself has no destroy() in this version of pdf.js.
  close(e: OpenPdf) {
    return e.p.then(d => d.loadingTask.destroy(), () => {}).catch(err => console.error("manuals: couldn't close a PDF:", s3err(err)));
  },
  /** Close the PDFs nobody has used for a while, and give the memory back. */
  async sweep() {
    const old = [...this.open.entries()].filter(([, e]) => !e.busy && Date.now() - e.at > KEEP_MIN * 60000).map(([id]) => id);
    if (!old.length) return;
    const before = process.memoryUsage().rss;
    await Promise.all(old.map(id => this.forget(id)));
    if (!this.open.size) imageCache.clear();
    Bun.gc(true);
    console.log(`manuals: closed ${old.length} unused PDF${old.length === 1 ? "" : "s"} · memory ${Math.round(before / MB)} → ${Math.round(process.memoryUsage().rss / MB)} MB`);
  },
};
setInterval(() => { docCache.sweep().catch(e => console.error("manuals: sweep:", s3err(e))); }, Math.min(60000, KEEP_MIN * 30000));

/** Recently drawn images, up to about 64 MB. */
const imageCache = {
  bytes: 0,
  map: new Map<string, Uint8Array>(),
  get(k: string) { const v = this.map.get(k); if (v) { this.map.delete(k); this.map.set(k, v); } return v; },
  put(k: string, v: Uint8Array) {
    this.map.set(k, v);
    this.bytes += v.length;
    for (const [old, b] of this.map) { if (this.bytes <= 64 * MB) break; this.map.delete(old); this.bytes -= b.length; }
  },
  clear() { this.map.clear(); this.bytes = 0; },
};

let drawing = 0;
const drawWaiters: (() => void)[] = [];
async function drawSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (drawing >= 2) await new Promise<void>(r => drawWaiters.push(r));
  drawing++;
  try { return await fn(); } finally { drawing--; drawWaiters.shift()?.(); }
}

async function renderPage(pdf: any, n: number, opts: { w?: number; max?: number; area: string }) {
  const page = await pdf.getPage(n);
  try {
    const box = AREAS[opts.area] || AREAS.whole;
    const base = page.getViewport({ scale: 1 });
    const regionW = base.width * (box[2] - box[0]), regionH = base.height * (box[3] - box[1]);
    let scale = opts.max ? opts.max / Math.max(regionW, regionH) : (opts.w || 1200) / regionW;
    scale = Math.min(scale, 8, 3000 / regionW, 4000 / regionH, Math.sqrt(9e6 / (regionW * regionH)));
    const vp = page.getViewport({ scale });
    const w = Math.max(1, Math.round(regionW * scale)), h = Math.max(1, Math.round(regionH * scale));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    await page.render({ canvas, canvasContext: ctx, viewport: vp,
                        transform: [1, 0, 0, 1, -box[0] * vp.width, -box[1] * vp.height] } as any).promise;
    return { jpeg: new Uint8Array(await canvas.encode("jpeg", 82)), w, h };
  } finally {
    page.cleanup();
  }
}

/* ---------- finding the words Athena quoted, to highlight them on the page picture ---------- */

type CharRef = { it: any; i: number } | null;
type Line = { t: string; m: CharRef[]; at: number; row: number };

/** The page text exactly as itemsToText builds it, and for each character the text item and character it came from. */
function layoutText(items: any[]) {
  const groups = new Map<number, any[]>();
  for (const it of items) {
    if (!it.str || !it.str.trim() || !it.transform) continue;
    const [a, b] = it.transform;
    const angle = Math.round(Math.atan2(b, a) / (Math.PI / 2)) * 90;
    if (!groups.has(angle)) groups.set(angle, []);
    groups.get(angle)!.push(it);
  }
  let text = "";
  const src: CharRef[] = [];
  const lines: Line[] = [];
  let rowNo = 0, first = true;
  for (const [angle, list] of [...groups.entries()].sort((g1, g2) => g2[1].length - g1[1].length)) {
    const rad = (angle * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
    const rows: { y: number; h: number; parts: { x: number; w: number; s: string; it: any }[] }[] = [];
    for (const it of list) {
      const [, , c, d, e, f] = it.transform;
      const x = e * cos + f * sin, y = -e * sin + f * cos;
      const h = Math.hypot(c, d) || it.height || 8;
      let row = rows.find(r => Math.abs(r.y - y) <= Math.max(2, h * 0.4));
      if (!row) { row = { y, h, parts: [] }; rows.push(row); }
      row.parts.push({ x, w: it.width || 0, s: it.str, it });
    }
    rows.sort((a, b) => b.y - a.y);
    const mine: { t: string; m: CharRef[] }[] = [];
    for (const r of rows) {
      r.parts.sort((a, b) => a.x - b.x);
      let line = "", end: number | null = null;
      const m: CharRef[] = [];
      for (const p of r.parts) {
        if (end !== null) {
          const gap = p.x - end, sep = gap > r.h * 1.5 ? "   " : (gap > r.h * 0.15 ? " " : "");
          line += sep;
          for (let k = 0; k < sep.length; k++) m.push(null);
        }
        line += p.s;
        for (let k = 0; k < p.s.length; k++) m.push({ it: p.it, i: k });
        end = p.x + p.w;
      }
      const t = line.replace(/\s+$/, "");
      if (t) mine.push({ t, m: m.slice(0, t.length) });
    }
    if (!mine.length) continue;
    for (const l of mine) {
      if (!first) { text += "\n"; src.push(null); }
      first = false;
      lines.push({ t: l.t, m: l.m, at: text.length, row: rowNo++ });
      text += l.t;
      src.push(...l.m);
    }
  }
  return { text, src, lines };
}

/** Lower case, one space for any run of white space, plain quotes and dashes; map[k] = index in the original. */
function foldText(s: string) {
  let out = "";
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (/\s/.test(c)) { if (out && !out.endsWith(" ")) { out += " "; map.push(i); } continue; }
    const k = c.normalize("NFKC").toLowerCase()
      .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
      .replace(/[\u2010-\u2015\u2212]/g, "-");
    out += k;
    for (let j = 0; j < k.length; j++) map.push(i);
  }
  return { s: out, map };
}

function dropSpaces(f: { s: string; map: number[] }) {
  let s = "";
  const map: number[] = [];
  for (let k = 0; k < f.s.length; k++) if (f.s[k] !== " ") { s += f.s[k]; map.push(f.map[k]); }
  return { s, map };
}

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Character ranges [start, end) of the page text that hold a passage: exact, then ignoring spaces, then most of its words on one line. */
function findPassage(lay: ReturnType<typeof layoutText>, page: { f: { s: string; map: number[] }; ns: { s: string; map: number[] } }, phrase: string) {
  const ranges: [number, number][] = [];
  for (const piece of phrase.split(/\s*(?:\.{3,}|\u2026)\s*/)) {
    const q = foldText(piece.replace(/^["'\u2018\u2019\u201C\u201D\s]+|["'\u2018\u2019\u201C\u201D\s]+$/g, "")).s.trim();
    if (q.replace(/\s/g, "").length < 3) continue;
    const hits = (hay: { s: string; map: number[] }, needle: string) => {
      const out: [number, number][] = [];
      for (let at = hay.s.indexOf(needle); at >= 0 && out.length < 4; at = hay.s.indexOf(needle, at + 1)) {
        out.push([hay.map[at], hay.map[at + needle.length - 1] + 1]);
      }
      return out;
    };
    let found = hits(page.f, q);
    if (!found.length) found = hits(page.ns, q.replace(/ /g, ""));
    if (!found.length) {
      const words = [...new Set(q.match(WORD_RE) || [])].filter(w => w.length >= 2 || /\d/.test(w));
      if (words.length >= 2) {
        const need = Math.max(2, Math.ceil(words.length * 0.6));
        let best: { n: number; a: number; b: number } | null = null;
        for (const l of lay.lines) {
          const lf = foldText(l.t);
          let n = 0, a = Infinity, b = -1;
          for (const w of words) {
            const re = new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u");
            const m = re.exec(lf.s);
            if (!m) continue;
            n++;
            a = Math.min(a, lf.map[m.index]);
            b = Math.max(b, lf.map[m.index + m[0].length - 1] + 1);
          }
          if (n >= need && (!best || n > best.n)) best = { n, a: l.at + a, b: l.at + b };
        }
        if (best) found = [[best.a, best.b]];
      }
    }
    ranges.push(...found);
  }
  return ranges;
}

/** About how wide a letter is in a typical sans-serif font, in ems (only to place a highlight inside a run of text). */
function charWidth(ch: string) {
  if (/\s/.test(ch)) return 0.28;
  if ("il.,:;'!|`".includes(ch)) return 0.24;
  if ("fjrtI()[]-/\\".includes(ch)) return 0.33;
  if ("mwMW%@".includes(ch)) return 0.85;
  if (/[A-Z]/.test(ch)) return 0.68;
  return 0.55;
}

/** Boxes (0..1 of the page picture) around characters [start, end): one per line of text. */
function boxesFor(lay: ReturnType<typeof layoutText>, vp: any, start: number, end: number) {
  const byItem = new Map<any, { i0: number; i1: number; line: number }>();
  let line = 0;
  for (let k = 0; k < lay.text.length && k < end; k++) {
    if (lay.text[k] === "\n") { line++; continue; }
    if (k < start) continue;
    const r = lay.src[k];
    if (!r || !lay.text[k].trim()) continue;
    const e = byItem.get(r.it);
    if (e) { e.i0 = Math.min(e.i0, r.i); e.i1 = Math.max(e.i1, r.i); }
    else byItem.set(r.it, { i0: r.i, i1: r.i, line });
  }
  const perLine = new Map<number, number[]>();
  for (const [it, { i0, i1, line: ln }] of byItem) {
    const [a, b, c, d, e, f] = it.transform;
    const len = it.str.length || 1;
    const fh = Math.hypot(c, d) || it.height || 8;
    const ul = Math.hypot(a, b) || 1, ux = a / ul, uy = b / ul;
    const vl = Math.hypot(c, d);
    const vx = vl ? c / vl : -uy, vy = vl ? d / vl : ux;
    const w = it.width || len * fh * 0.5;
    // where characters i0..i1 sit along the text: by rough letter widths, a little wider at a cut so no letter is clipped
    const cw = it.str.split("").map(charWidth), all = cw.reduce((x, y) => x + y, 0) || 1;
    const upto = (k: number) => cw.slice(0, k).reduce((x, y) => x + y, 0);
    const pad = 0.2 * fh;
    const t0 = Math.max(0, (w * upto(i0)) / all - (i0 > 0 ? pad : 0));
    const t1 = Math.min(w, (w * upto(i1 + 1)) / all + (i1 < len - 1 ? pad : 0));
    const xs: number[] = [], ys: number[] = [];
    for (const t of [t0, t1]) for (const up of [-0.25 * fh, 0.95 * fh]) {
      const [px, py] = vp.convertToViewportPoint(e + ux * t + vx * up, f + uy * t + vy * up);
      xs.push(px / vp.width); ys.push(py / vp.height);
    }
    const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const had = perLine.get(ln);
    perLine.set(ln, had ? [Math.min(had[0], box[0]), Math.min(had[1], box[1]), Math.max(had[2], box[2]), Math.max(had[3], box[3])] : box);
  }
  const c01 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
  return [...perLine.values()].map(([x0, y0, x1, y1]) => ({ x: c01(x0), y: c01(y0), w: c01(x1) - c01(x0), h: c01(y1) - c01(y0) }))
    .filter(b => b.w > 0 && b.h > 0);
}

const findCache = new Map<string, any>();
async function findWords(req: Request, url: URL, who: Who, key: string, n: number) {
  const phrases = url.searchParams.getAll("q").map(q => q.slice(0, 300)).filter(q => q.trim()).slice(0, 6);
  if (!phrases.length) throw new HttpError(400, "noquery", "Nothing to look for.");
  const f = (await readManifest(who.project)).files[key];
  if (!f) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
  if (f.pages && (n < 1 || n > f.pages)) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${f.pages} pages.`);
  const ck = `${who.project}/${key}/${n}/${JSON.stringify(phrases)}`;
  let out = findCache.get(ck);
  if (!out) {
    out = await drawSlot(() => docCache.use(who.project, key, async pdf => {
      if (n < 1 || n > pdf.numPages) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${pdf.numPages} pages.`);
      const page = await pdf.getPage(n);
      try {
        const lay = layoutText((await page.getTextContent()).items);
        const vp = page.getViewport({ scale: 1 });
        const fold = foldText(lay.text);
        const pg = { f: fold, ns: dropSpaces(fold) };
        const boxes: any[] = [], found: boolean[] = [];
        phrases.forEach((q, qi) => {
          const ranges = findPassage(lay, pg, q);
          found.push(ranges.length > 0);
          for (const [a, b] of ranges) for (const bx of boxesFor(lay, vp, a, b)) boxes.push({ ...bx, q: qi });
        });
        return { page: n, found, boxes: boxes.slice(0, 20) };
      } finally {
        page.cleanup();
      }
    }));
    findCache.set(ck, out);
    if (findCache.size > 300) findCache.delete(findCache.keys().next().value!);
  }
  return new Response(JSON.stringify(out), { headers: { ...cors(req), "content-type": "application/json", "cache-control": "private, max-age=2592000, immutable" } });
}

async function pageImage(req: Request, url: URL, who: Who, key: string, n: number) {
  const f = (await readManifest(who.project)).files[key];
  if (!f) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
  if (f.pages && (n < 1 || n > f.pages)) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${f.pages} pages.`);
  const area = AREAS[url.searchParams.get("area") || ""] ? url.searchParams.get("area")! : "whole";
  const clamp = (v: string | null, lo: number, hi: number) => v && Number(v) > 0 ? Math.round(Math.min(hi, Math.max(lo, Number(v)))) : 0;
  const w = clamp(url.searchParams.get("w"), 200, 3000), max = clamp(url.searchParams.get("max"), 200, 3000);
  const ck = `${who.project}/${key}/${n}/${w}/${max}/${area}`;
  let jpeg = imageCache.get(ck);
  if (!jpeg) {
    jpeg = await drawSlot(() => docCache.use(who.project, key, async pdf => {
      if (n < 1 || n > pdf.numPages) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${pdf.numPages} pages.`);
      return (await renderPage(pdf, n, { w: w || undefined, max: max || undefined, area })).jpeg;
    }));
    imageCache.put(ck, jpeg);
  }
  return new Response(jpeg, { headers: { ...cors(req), "content-type": "image/jpeg", "cache-control": "private, max-age=2592000, immutable" } });
}

async function pageText(req: Request, who: Who, key: string) {
  const f = (await readManifest(who.project)).files[key];
  if (!f) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
  if (f.status !== "ready" || !f.ver) throw new HttpError(409, "notready", "That PDF hasn't been read yet.");
  const gz = await storage().file(textPath(who.project, key, f.ver)).arrayBuffer();
  return new Response(gz, { headers: { ...cors(req), "content-type": "application/json", "content-encoding": "gzip",
    "cache-control": "private, max-age=31536000, immutable", "x-index-version": f.ver } });
}

/** A short-lived link to the whole PDF, straight from the bucket (for a computer, or to download). */
async function fileLink(who: Who, key: string) {
  const f = (await readManifest(who.project)).files[key];
  if (!f) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
  return { name: f.name, size: f.size, url: storage().file(pdfPath(who.project, key)).presign({ expiresIn: 3600, method: "GET" }) };
}

/* ---------- one page as its own PDF, so a phone can open, save or share just that page ---------- */

const pagePdfDir = (project: string, key: string) => `${project}/pages/${key}/`;

/** The PDF read for cutting pages: one at a time (it's the whole file in memory), closed after 5 quiet minutes. */
const pageCutter = {
  id: "",
  p: null as Promise<PDFDocument> | null,
  at: 0,
  busy: 0,
  timer: null as ReturnType<typeof setInterval> | null,
  async use<T>(project: string, key: string, fn: (doc: PDFDocument) => Promise<T>): Promise<T> {
    const id = project + "/" + key;
    if (this.id !== id || !this.p) {
      this.id = id;
      this.p = (async () => {
        let data: Uint8Array;
        try {
          data = new Uint8Array(await storage().file(pdfPath(project, key)).arrayBuffer());
        } catch (e) {
          if (isMissing(e)) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
          throw e;
        }
        return await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
      })();
      this.p.catch(() => { if (this.id === id) { this.id = ""; this.p = null; } });
    }
    const p = this.p;
    this.busy++;
    try { return await fn(await p); }
    finally {
      this.busy--;
      this.at = Date.now();
      if (!this.timer) this.timer = setInterval(() => this.sweep(), 60000);
    }
  },
  forget(id: string) { if (this.id === id && !this.busy) { this.id = ""; this.p = null; } },
  sweep() {
    if (this.busy || !this.p || Date.now() - this.at < 5 * 60000) return;
    this.id = ""; this.p = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    Bun.gc(true);
    console.log(`manuals: closed the PDF used for page downloads · memory ${Math.round(process.memoryUsage().rss / MB)} MB`);
  },
};

let cutting: Promise<unknown> = Promise.resolve();
/** Cut pages one at a time, so two big manuals are never in memory for this at once. */
function cutSlot<T>(fn: () => Promise<T>): Promise<T> {
  const run = cutting.then(fn, fn);
  cutting = run.catch(() => {});
  return run;
}

/** A short-lived link to page n alone, as a PDF. Cut and kept in the bucket the first time it's asked for. */
async function pageFileLink(who: Who, key: string, n: number) {
  const f = (await readManifest(who.project)).files[key];
  if (!f) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage any more.");
  if (f.pages && n > f.pages) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${f.pages} pages.`);
  const base = String(f.name || "manual").replace(/\.pdf$/i, "").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "manual";
  const name = `${base}-page-${n}.pdf`;
  const path = pagePdfDir(who.project, key) + name;
  const listed: any = await storage().list({ prefix: path, maxKeys: 1 });
  const hit = (listed?.contents || []).find((o: any) => o.key === path);
  let size = Number(hit?.size) || 0;
  if (!hit) {
    const t0 = Date.now();
    const bytes = await cutSlot(() => pageCutter.use(who.project, key, async src => {
      const total = src.getPageCount();
      if (n > total) throw new HttpError(404, "nopage", `There's no page ${n} — the document has ${total} pages.`);
      const out = await PDFDocument.create({ updateMetadata: false });
      const [pg] = await out.copyPages(src, [n - 1]);
      out.addPage(pg);
      out.setTitle(`${f.name.replace(/\.pdf$/i, "")} — page ${n}`);
      return await out.save({ useObjectStreams: true });
    }));
    await storage().write(path, bytes, { type: "application/pdf" });
    size = bytes.length;
    console.log(`manuals: ${who.project} cut page ${n} of ${key} (${Math.round(size / 1024)} KB, ${Date.now() - t0} ms)`);
  }
  return { name, size, page: n, url: storage().file(path).presign({ expiresIn: 3600, method: "GET" }) };
}

/** Delete every page cut from a file (when the file itself is deleted). */
async function removePagePdfs(project: string, key: string) {
  const prefix = pagePdfDir(project, key);
  for (let round = 0; round < 50; round++) {
    const r: any = await storage().list({ prefix, maxKeys: 1000 });
    const keys = (r?.contents || []).map((o: any) => o.key).filter(Boolean);
    if (!keys.length) return;
    await Promise.all(keys.map((k: string) => storage().delete(k).catch(() => {})));
    if (!r?.isTruncated) return;
  }
}

async function manuals(req: Request, url: URL): Promise<Response> {
  checkOrigin(req);
  const who = await whoIs(req);
  storage();
  const parts = url.pathname.split("/").filter(Boolean);   // ["manuals", ...]
  const key = parts[2] || "";
  const keyOk = () => { if (!KEY_RE.test(key)) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage."); };
  const m = req.method;
  if (m === "GET" && parts.length === 1) {
    return json(req, 200, { files: publicFiles(who.project, await readManifest(who.project)), role: who.role });
  }
  if (m === "POST" && parts[1] === "upload" && parts.length === 2) return json(req, 200, await upload(req, url, who));
  if (m === "POST" && parts[1] === "import" && parts.length === 2) return json(req, 200, await importFromFirebase(req, who));
  if (parts[1] === "file" && parts.length === 3) {
    keyOk();
    if (m === "GET") return json(req, 200, await fileLink(who, key));
    if (m === "DELETE") return json(req, 200, await removeFile(key, who));
  }
  if (m === "POST" && parts[1] === "reindex" && parts.length === 3) {
    keyOk();
    admin(who);
    const ok = await changeManifest(who.project, mm => { const f = mm.files[key]; if (f) { f.status = "queued"; f.error = ""; } return !!f; });
    if (!ok) throw new HttpError(404, "nofile", "That PDF isn't in the manuals storage.");
    enqueue(who.project, key);
    return json(req, 200, { queued: key });
  }
  if (m === "GET" && parts[1] === "text" && parts.length === 3) { keyOk(); return await pageText(req, who, key); }
  if (m === "GET" && parts[1] === "pagefile" && parts.length === 4) {
    keyOk();
    const n = Number(parts[3]);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(404, "nopage", "No such page.");
    return json(req, 200, await pageFileLink(who, key, n));
  }
  if (m === "GET" && parts[1] === "page" && parts.length === 4) {
    keyOk();
    const n = Number(parts[3]);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(404, "nopage", "No such page.");
    return await pageImage(req, url, who, key, n);
  }
  if (m === "GET" && parts[1] === "find" && parts.length === 4) {
    keyOk();
    const n = Number(parts[3]);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(404, "nopage", "No such page.");
    return await findWords(req, url, who, key, n);
  }
  throw new HttpError(404, "notfound", "Not found.");
}

Bun.serve({
  port: Number(Bun.env.PORT || 3000),
  idleTimeout: 255,
  maxRequestBodySize: MAX_PDF + 4 * MB,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        return json(req, 200, { ok: true, name: "athena", model: MODEL, keySet: !!env("ANTHROPIC_API_KEY"), storage: !!S3, voice: voiceOn(), voiceMax: VOICE_MAX });
      }
      if (req.method === "POST" && url.pathname === "/ask") return await ask(req);
      if (req.method === "GET" && url.pathname === "/usage") return await spending(req);
      if (req.method === "POST" && (url.pathname === "/usage/more" || url.pathname === "/usage/continue")) return await changeLimit(req, url.pathname.slice(7));
      if (req.method === "POST" && url.pathname === "/speak") return await speak(req);
      if (url.pathname === "/manuals" || url.pathname.startsWith("/manuals/")) return await manuals(req, url);
      return json(req, 404, { code: "notfound", message: "Not found." });
    } catch (e: any) {
      if (e instanceof HttpError) return json(req, e.status, { code: e.code, message: e.message });
      console.error(req.method, url.pathname, s3err(e));
      return json(req, 500, { code: "error", message: "Something went wrong — try again." });
    }
  },
});
// A fingerprint of this file, to check that what runs on Railway is what's in the repo (sha1sum athena.ts).
let CODE = "";
try { CODE = new Bun.CryptoHasher("sha1").update(new Uint8Array(await Bun.file(import.meta.path).arrayBuffer())).digest("hex").slice(0, 12); } catch { /* not essential */ }
console.log(`athena listening on ${Bun.env.PORT || 3000} · model ${MODEL} · effort ${EFFORT} · projects ${PROJECTS.join(", ")} · manuals storage ${S3 ? "bucket " + env("S3_BUCKET") : "NOT connected"} · monthly limit ${CAP > 0 ? dollars(CAP) : "none"} from day ${START_DAY} · safety stop ${PERSON_DAY > 0 ? dollars(PERSON_DAY) + " a day per person" : "none"} · instructions kept ${PROMPT_TTL} · voice ${voiceOn() ? VOICE_MODEL + ", up to " + VOICE_MAX + " characters" : "phone's own"} · manuals kept ${KEEP_MIN} min · code ${CODE || "?"}`);
resumeIndexing();
newerModelSoon();
