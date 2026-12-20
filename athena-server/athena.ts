/* Athena — the Phoenix maintenance assistant (server side).
 *
 * The tracker app (GitHub Pages) calls POST /ask with the conversation so far
 * and the user's Firebase sign-in token. This server:
 *   - checks the token and that the user is active staff in the tracker,
 *   - keeps the Claude API key (never sent to the phone),
 *   - fixes the model, instructions and tools (the phone can't change them),
 *   - streams Claude's turn back as one JSON object per line.
 * The manual tools (search_manuals, read_pages, view_page, search_logbook) run
 * on the phone, against the search index the tracker already has; web search
 * and web fetch run at Anthropic. The phone sends tool results back with the
 * next POST /ask.
 *
 * Variables (Railway → service → Variables):
 *   ANTHROPIC_API_KEY        required — from the Claude Console (console.anthropic.com)
 *   ATHENA_MODEL             default claude-opus-5-5
 *   ATHENA_EFFORT            default medium (low | medium | high | xhigh | max)
 *   FIREBASE_PROJECTS        default phoenix-maintenance-logs,vekoma-demo
 *   ALLOWED_ORIGINS          default https://denowonderwheel.github.io
 *   DAILY_REQUESTS_PER_USER  default 400 (one question is usually 3–10 requests)
 *   DAILY_REQUESTS_TOTAL     default 3000
 */
import Anthropic from "@anthropic-ai/sdk";
import { createRemoteJWKSet, jwtVerify } from "jose";

const env = (k: string, d = "") => (Bun.env[k] ?? d).trim();
const MODEL = env("ATHENA_MODEL", "claude-opus-5-5");
const EFFORT = env("ATHENA_EFFORT", "medium");
const PROJECTS = env("FIREBASE_PROJECTS", "phoenix-maintenance-logs,vekoma-demo").split(",").map(s => s.trim()).filter(Boolean);
const ORIGINS = env("ALLOWED_ORIGINS", "https://denowonderwheel.github.io").split(",").map(s => s.trim()).filter(Boolean);
const PER_USER = Number(env("DAILY_REQUESTS_PER_USER", "400")) || 400;
const TOTAL = Number(env("DAILY_REQUESTS_TOTAL", "3000")) || 3000;
const STAFF_ROLES = new Set(["admin", "supervisor", "mechanic"]);
const MAX_BODY = 30 * 1024 * 1024;
// Overridable only for local tests.
const JWKS_URL = env("FIREBASE_JWKS_URL", "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
const FIRESTORE = env("FIRESTORE_BASE_URL", "https://firestore.googleapis.com/v1");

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
- For torque, give newton metres as written. You may add foot-pounds converted with the factor 0.737; say it is converted.

Safety, always:
- The manuals and the park's procedures are the authority. Never suggest skipping a required step; bypassing, jumpering or defeating a safety device, interlock, sensor, brake or restraint check; or running the ride with riders after a fault until it has been fixed and tested as the manual requires.
- Work on electrical panels, the control system, hydraulics under pressure, or at height needs lockout/tagout and qualified people; say so when it applies. Don't walk anyone through live electrical work.
- If something sounds unsafe, or the ride may not be fit to run, say that first and plainly.

Answering: end every turn by calling give_answer exactly once — also when you are asking a question back.
- answer: what is shown on screen. Lead with the direct answer or the next step, then the details that matter (conditions, steps, related values). Plain text: short paragraphs or numbered steps, no markdown headings, no tables.
- spoken: what is read aloud. One to three short sentences with the key point, written for speech: units in words ("170 newton metres"), part numbers in digit groups, no URLs or symbols.
- sources: every document page and web page you took something from.`;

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
      },
      required: ["found", "answer", "spoken", "sources"],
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

/* ---------------- daily limits (reset at midnight UTC or on restart) ---------------- */

let day = "", total = 0;
const perUser = new Map<string, number>();
function count(who: Who) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; total = 0; perUser.clear(); }
  const k = who.project + "/" + who.uid;
  const n = perUser.get(k) || 0;
  if (n >= PER_USER) throw new HttpError(429, "limit", "You've reached today's limit for Athena. It resets at midnight UTC.");
  if (total >= TOTAL) throw new HttpError(429, "limit", "Athena has reached today's limit for the whole crew. It resets at midnight UTC.");
  perUser.set(k, n + 1);
  total++;
}

/* ---------------- HTTP ---------------- */

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") || "";
  const h: Record<string, string> = { "vary": "origin" };
  if (ORIGINS.includes(o)) {
    h["access-control-allow-origin"] = o;
    h["access-control-allow-headers"] = "authorization, content-type";
    h["access-control-allow-methods"] = "POST, GET, OPTIONS";
    h["access-control-max-age"] = "86400";
  }
  return h;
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
  const origin = req.headers.get("origin");
  if (origin && !ORIGINS.includes(origin)) throw new HttpError(403, "origin", "Not allowed from this website.");
  const who = await whoIs(req);
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new HttpError(413, "big", "This conversation is too long — start a new one.");
  let body: any;
  try { body = await req.json(); } catch { throw new HttpError(400, "bad", "Bad request."); }
  const messages = checkMessages(body);
  if (!env("ANTHROPIC_API_KEY")) {
    throw new HttpError(503, "key", "Athena's Claude key isn't set up yet. An admin needs to add ANTHROPIC_API_KEY in Railway.");
  }
  count(who);

  const params: any = {
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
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
    try {
      send({ t: "start" });
      const stream = client.beta.messages.stream(params, { signal: abort.signal });
      stream.on("text", (d: string) => send({ t: "text", d }));
      stream.on("contentBlock", (b: any) => {
        if (b.type === "tool_use" || b.type === "server_tool_use") send({ t: "call", name: b.name, input: b.input });
      });
      const message = await stream.finalMessage();
      send({ t: "done", message });
      console.log(JSON.stringify({ at: new Date().toISOString(), user: who.project + "/" + who.uid, role: who.role,
        stop: message.stop_reason, model: message.model, usage: message.usage }));
    } catch (e: any) {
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

Bun.serve({
  port: Number(Bun.env.PORT || 3000),
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        return json(req, 200, { ok: true, name: "athena", model: MODEL, keySet: !!env("ANTHROPIC_API_KEY") });
      }
      if (req.method === "POST" && url.pathname === "/ask") return await ask(req);
      return json(req, 404, { code: "notfound", message: "Not found." });
    } catch (e: any) {
      if (e instanceof HttpError) return json(req, e.status, { code: e.code, message: e.message });
      console.error(e);
      return json(req, 500, { code: "error", message: "Something went wrong — try again." });
    }
  },
});
console.log(`athena listening on ${Bun.env.PORT || 3000} · model ${MODEL} · projects ${PROJECTS.join(", ")}`);
