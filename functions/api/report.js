// GET /api/report            → today's assignments (Houston time)
// GET /api/report?date=YYYY-MM-DD
// Read-only daily assignment report for OR nurse leadership. Called by a
// Power Automate flow at 5 AM, which emails the html from Eric's BCM mailbox.
//
// Cloudflare Pages → Settings → Variables and Secrets:
//   REPORT_KEY          (Secret) shared only with the Power Automate report flow
//   FIREBASE_DB_SECRET  (Secret) already set for ingest.js
//   FIREBASE_DB_URL     (Text)   already set for notify.js / ingest.js
//
// Response JSON:
//   { date, finalized, send, roomCount, subject, html }
//   send = false when nothing is saved for the day (flow skips the email).
// Columns: Room | First Case | Anesthesiologist | APP | Surgeon. No procedures.

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
// Same order as ALL_SITES in index.html.
const GROUP_ORDER = ["Main OR", "IR", "NIR", "CT", "MRI", "Main Endo", "OTM OR", "OTM Endo", "Jamail OR", "McNair OR"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
});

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

const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function houstonToday() {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
}

async function fbRead(dbUrl, secret, path) {
  const res = await fetch(dbUrl + "/" + path + ".json?auth=" + encodeURIComponent(secret));
  if (!res.ok) throw new Error("Firebase read failed (" + res.status + ")");
  return res.json();
}

function toList(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return Object.values(v);
  return [];
}

// Main charge MD = whoever has "Charge" in their QGenda label that day (same
// rule as the portal's CHARGE tag), leaving out anyone marked Sick / Call in.
function mainChargeFor(date, providersJson, fb) {
  let list;
  try { list = JSON.parse(providersJson); } catch (e) { return "See portal"; }
  if (!Array.isArray(list)) return "See portal";
  const [y, m, d] = date.split("-").map(Number);
  const alt = m + "/" + d + "/" + String(y).slice(2); // locum date keys are M/D/YY
  const sick = toList(fb && fb.__sick).map(n => String(n).toLowerCase());
  return list.filter(p => {
    if (!p || !p.name || !p.shifts || (p.credential && p.credential !== "MD")) return false;
    return /\bcharge\b/i.test(p.shifts[date] || p.shifts[alt] || "") && !sick.includes(p.name.toLowerCase());
  }).map(p => p.name).join(", ");
}

function buildReport(date, fb, finalized, mainCharge) {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayLabel = DAYS[dt.getUTCDay()] + ", " + MONTHS[m - 1] + " " + d + ", " + y;
  const closed = (fb && fb.__closed) || {};

  const rows = [];
  for (const [key, a] of Object.entries(fb || {})) {
    if (key.startsWith("__") || !key.includes("|") || closed[key] || !a || typeof a !== "object") continue;
    const [group, room] = key.split("|");
    const gi = GROUP_ORDER.indexOf(group);
    const sortRoom = room === "Float" ? 999 : (parseInt(room, 10) || 0);
    const label = room === "" ? group : group + " " + room;
    if (room === "Float") {
      toList(a.float).filter(f => f && f.name).forEach(f => {
        const isMD = f.credential === "MD";
        rows.push({ gi, sortRoom, group, label, time: "", md: isMD ? f.name : "", app: isMD ? "" : f.name, surgeon: "" });
      });
      continue;
    }
    const md = a.md && a.md.name ? a.md.name : "";
    const app = a.app && a.app.name ? a.app.name : "";
    const surgeon = a.surgeon ? "Dr. " + a.surgeon : "";
    if (!md && !app && !surgeon) continue;
    rows.push({ gi: gi === -1 ? 99 : gi, sortRoom, group, label, time: a.caseTime || "", md, app, surgeon });
  }
  rows.sort((p, q) => p.gi - q.gi || p.sortRoom - q.sortRoom);

  const th = 'style="background:#1e3a5f;color:#ffffff;padding:6px 8px;text-align:left;font-size:13px;"';
  const td = 'style="padding:5px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;"';
  const tdg = 'style="padding:8px 8px 4px;font-size:13px;font-weight:bold;background:#eef2f7;"';
  let lastGroup = null;
  const body = rows.map(r => {
    let h = "";
    if (r.group !== lastGroup) { h += `<tr><td colspan="5" ${tdg}>${esc(r.group)}</td></tr>`; lastGroup = r.group; }
    return h + `<tr><td ${td}><b>${esc(r.label)}</b></td><td ${td}>${esc(r.time)}</td><td ${td}>${esc(r.md)}</td><td ${td}>${esc(r.app)}</td><td ${td}>${esc(r.surgeon)}</td></tr>`;
  }).join("");

  const status = finalized
    ? '<p style="color:#16a34a;font-weight:bold;margin:0 0 12px;">✓ Finalized</p>'
    : '<p style="color:#dc2626;font-weight:bold;margin:0 0 12px;">NOT FINALIZED — assignments may still change. Check the portal for updates.</p>';

  // PACU / Pain / Airway MDs, saved by the Admin tab at assignments/{date}/__roles
  const roles = Object.assign({}, fb && fb.__roles, { "Main Charge": mainCharge });
  const ROLE_COLS = ["Main Charge", "McNair Charge", "PACU", "Pain", "Airway"];
  const rolesHtml = `<table style="border-collapse:collapse;width:100%;max-width:900px;margin:0 0 16px;">
<thead><tr>${ROLE_COLS.map(r => `<th ${th}>${r}</th>`).join("")}</tr></thead>
<tbody><tr>${ROLE_COLS.map(r => `<td ${td}>${esc(roles[r] || "—")}</td>`).join("")}</tr></tbody>
</table>`;

  const html = `<div style="font-family:Arial,sans-serif;">
<h2 style="font-size:17px;margin:0 0 4px;">Anesthesia OR Assignments — ${esc(dayLabel)}</h2>
${status}
${rolesHtml}
<table style="border-collapse:collapse;width:100%;max-width:900px;">
<thead><tr><th ${th}>Room</th><th ${th}>First Case</th><th ${th}>Anesthesiologist</th><th ${th}>APP</th><th ${th}>Surgeon</th></tr></thead>
<tbody>${body}</tbody>
</table>
<p style="color:#6b7280;font-size:11px;margin-top:12px;">Sent automatically from the BSLMC Anesthesiology scheduling portal at 5:00 AM. Changes made after this time are not reflected.</p>
</div>`;

  const subject = "Anesthesia OR Assignments — " + dayLabel + (finalized ? "" : " (NOT FINALIZED)");
  return { date, finalized: !!finalized, send: rows.length > 0, roomCount: rows.length, subject, html };
}

export async function onRequestGet(context) {
  const env = context.env;
  const dbUrl = (env.FIREBASE_DB_URL || "").replace(/\/+$/, "");
  if (!env.REPORT_KEY || !env.FIREBASE_DB_SECRET || !dbUrl) {
    return json({ error: "Server not configured (REPORT_KEY / FIREBASE_DB_SECRET / FIREBASE_DB_URL)" }, 500);
  }

  const authz = context.request.headers.get("Authorization") || "";
  const given = authz.startsWith("Bearer ") ? authz.slice(7).trim() : "";
  if (!given || !(await sameKey(given, env.REPORT_KEY))) return json({ error: "Unauthorized" }, 401);

  const url = new URL(context.request.url);
  const date = url.searchParams.get("date") || houstonToday();
  if (!DATE_KEY.test(date)) return json({ error: "date must be YYYY-MM-DD" }, 400);

  let fb, fin, providersJson;
  try {
    [fb, fin, providersJson] = await Promise.all([
      fbRead(dbUrl, env.FIREBASE_DB_SECRET, "assignments/" + date),
      fbRead(dbUrl, env.FIREBASE_DB_SECRET, "finalized/" + date),
      // A roster problem must not stop the email
      fbRead(dbUrl, env.FIREBASE_DB_SECRET, "roster/providersJson").catch(() => null)
    ]);
  } catch (e) {
    return json({ error: e.message }, 502); // message never includes the secret
  }
  return json(buildReport(date, fb, fin === true, mainChargeFor(date, providersJson, fb)));
}
