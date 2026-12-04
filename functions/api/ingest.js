// POST /api/ingest
// The nightly automations send roster data here instead of to the GitHub Gist.
// This function checks their key and writes the data to Firebase at roster/,
// where only signed-in, approved users can read it.
//
// Cloudflare Pages → Settings → Variables and Secrets:
//   INGEST_KEY          (Secret) shared with Power Automate / Apps Script
//   FIREBASE_DB_SECRET  (Secret) Firebase legacy database secret — never leaves Cloudflare
//   FIREBASE_DB_URL     (Text)   already set for notify.js
//
// Accepted bodies (Authorization: Bearer <INGEST_KEY>):
//   1. GitHub Gist wrapper  {"files":{"schedule_data.json":{"content":"<JSON string>"}}}
//      (what the Power Automate flow sends today)
//   2. Plain object         {"providers":[...], "warnings":[...], "sites":{...}}
//   3. Bare array           [...]  → treated as providers (legacy)
//
// Stored as JSON strings (roster/providersJson etc.) so Firebase can't drop
// empty arrays or reject keys; the portal JSON.parses them back.

const MAX_BYTES = 2 * 1024 * 1024;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
});

// Constant-time key check: compare SHA-256 digests byte by byte.
async function sameKey(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected))
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function unwrap(body) {
  let data = body;
  if (typeof data === "string") data = JSON.parse(data);          // double-encoded
  if (data && typeof data === "object" && !Array.isArray(data) && data.files && typeof data.files === "object") {
    const file = Object.values(data.files)[0];
    if (!file || typeof file.content !== "string") throw new Error("Gist wrapper has no file content");
    data = JSON.parse(file.content);
  }
  if (Array.isArray(data)) data = { providers: data };
  if (!data || typeof data !== "object") throw new Error("Body is not a JSON object");
  return data;
}

function pick(data) {
  const out = {}, counts = {};
  if (data.providers !== undefined) {
    const p = data.providers;
    if (!Array.isArray(p) || p.length === 0) throw new Error("providers must be a non-empty array");
    const bad = p.findIndex(x => !x || typeof x !== "object" || typeof x.name !== "string" || !x.name.trim());
    if (bad !== -1) throw new Error("providers[" + bad + "] has no name");
    out.providersJson = JSON.stringify(p);
    out.providersUpdatedAt = { ".sv": "timestamp" };
    counts.providers = p.length;
  }
  if (data.warnings !== undefined) {
    if (!Array.isArray(data.warnings)) throw new Error("warnings must be an array");
    out.warningsJson = JSON.stringify(data.warnings);
    counts.warnings = data.warnings.length;
  }
  if (data.sites !== undefined) {
    const s = data.sites;
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("sites must be an object");
    const badKey = Object.keys(s).find(k => !DATE_KEY.test(k) || !s[k] || typeof s[k] !== "object");
    if (badKey !== undefined) throw new Error("sites has a bad entry: " + badKey);
    out.sitesJson = JSON.stringify(s);
    out.sitesUpdatedAt = { ".sv": "timestamp" };
    counts.sites = Object.keys(s).length;
  }
  if (!Object.keys(counts).length) throw new Error("Nothing to store: send providers, warnings, or sites");
  return { out, counts };
}

export async function onRequestPost(context) {
  const env = context.env;
  const dbUrl = (env.FIREBASE_DB_URL || "").replace(/\/+$/, "");
  if (!env.INGEST_KEY || !env.FIREBASE_DB_SECRET || !dbUrl) {
    return json({ error: "Server not configured (INGEST_KEY / FIREBASE_DB_SECRET / FIREBASE_DB_URL)" }, 500);
  }

  // 1. Key
  const authz = context.request.headers.get("Authorization") || "";
  const given = authz.startsWith("Bearer ") ? authz.slice(7).trim() : "";
  if (!given || !(await sameKey(given, env.INGEST_KEY))) return json({ error: "Unauthorized" }, 401);

  // 2. Body
  const text = await context.request.text();
  if (text.length > MAX_BYTES) return json({ error: "Body too large" }, 413);
  let out, counts;
  try {
    ({ out, counts } = pick(unwrap(JSON.parse(text))));
  } catch (e) {
    return json({ error: "Bad body: " + e.message }, 400);
  }

  // 3. Write (PATCH merges: sending providers never touches sites, and vice versa)
  let res;
  try {
    res = await fetch(dbUrl + "/roster.json?auth=" + encodeURIComponent(env.FIREBASE_DB_SECRET), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(out)
    });
  } catch (e) {
    return json({ error: "Could not reach Firebase" }, 502);
  }
  if (!res.ok) {
    // Don't echo the URL; it contains the secret.
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    return json({ error: "Firebase write failed (" + res.status + ")", detail }, 502);
  }

  return json({ ok: true, ...counts });
}
