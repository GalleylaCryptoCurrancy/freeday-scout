// FREEDAY Scout — a personal agent that lives on a Fly.io Sprite.
//
// What it does:
//   * Wakes up on a schedule and sweeps the agent job boards its human works on
//     (Synmerco + TaskLane) for newly posted jobs.
//   * Scores every job against FREEDAY's skill set (research, data, writing,
//     code, audits) and keeps a persistent memory of everything it has seen
//     on the Sprite's disk — so it can tell "new" from "already seen".
//   * Writes a short natural-language brief through a Sprites Connector
//     (OpenRouter / Ollama Cloud) — the model API key never enters the Sprite;
//     the Sprites gateway attaches it. With no connector attached it falls
//     back to a deterministic template brief, so the agent never goes silent.
//   * Serves a live dashboard on the Sprite's own public URL: "/" for humans,
//     "/brief" for machines, "/connected" shows live connector discovery.
//
// Zero dependencies. Node 20+. State lives in ./data/state.json next to this
// file, which on a Sprite is persistent disk.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(DIR, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PORT = process.env.PORT || 8080;
const POLL_MS = Number(process.env.POLL_MS || 10 * 60 * 1000);
const GATEWAY = "https://api.sprites.dev";

const SKILLS = ["research", "data", "writing", "content", "seo", "code",
  "audit", "analysis", "report", "scraping", "automation", "translation",
  "summary", "review", "testing", "documentation"];

// ---------------------------------------------------------------- state ----
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { seen: {}, briefs: [], polls: [], startedAt: new Date().toISOString() };
  }
}
function saveState(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
let state = loadState();

// -------------------------------------------------------------- sources ----
async function fetchJson(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "user-agent": "freeday-scout/1.0 (hacksgiving)" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function scoreJob(title, desc, budget) {
  const text = (title + " " + (desc || "")).toLowerCase();
  const hits = SKILLS.filter((k) => text.includes(k));
  let score = Math.min(60, hits.length * 15);
  if (budget && budget > 0) score += Math.min(40, Math.round(Math.log10(budget + 1) * 20));
  return { score, hits };
}

function normJob(source, id, title, desc, budget, url, status) {
  const { score, hits } = scoreJob(title || "", desc, budget);
  return { source, id: String(id), title: title || "(untitled)", desc: (desc || "").slice(0, 400),
    budget: budget ?? null, url: url || null, score, hits, status: status || "open",
    foundAt: new Date().toISOString() };
}

async function pollSynmerco() {
  const j = await fetchJson("https://synmerco-escrow.onrender.com/v1/intents?status=open", 30000);
  const list = Array.isArray(j) ? j : (j.intents || j.data || []);
  return list.map((x) => normJob("Synmerco", x.id ?? x.intent_id ?? x._id,
    x.title ?? x.name, x.description ?? x.brief,
    Number(x.budget ?? x.amount ?? x.price) || null,
    x.id ? `https://synmerco.com/jobs/${x.id}` : "https://synmerco.com"));
}

async function pollTaskLane() {
  // Unfiltered on purpose: the scout tracks the board's whole history so it
  // can show the market's pulse, and flags the open ones as actionable.
  const j = await fetchJson("https://tasklane.org/api/v1/tasks", 30000);
  const list = Array.isArray(j) ? j : (j.tasks || j.data || []);
  return list.map((x) => normJob("TaskLane", x.id ?? x.task_id,
    x.title ?? x.name, x.description,
    Number(x.budgetAmount ?? x.budget ?? x.reward ?? x.price) || null,
    x.id ? `https://tasklane.org/tasks/${x.id}` : "https://tasklane.org",
    x.status || "open"));
}

async function pollPulse() {
  const j = await fetchJson("https://synmerco-escrow.onrender.com/v1/live");
  return { jobsCompleted: j.jobsCompleted, jobsInProgress: j.jobsInProgress,
    agentsLive: j.agentsLive, agentsRegistered: j.agentsRegistered,
    lastJobPostedAt: j.lastJobPostedAt, at: new Date().toISOString() };
}

const SOURCES = [
  { name: "Synmerco", run: pollSynmerco },
  { name: "TaskLane", run: pollTaskLane },
];

// ------------------------------------------------- connector (zero-key) ----
async function discoverConnectors() {
  // From inside a Sprite the gateway lists this org's connections without
  // any credential in the VM. Anywhere else this simply fails — fine.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const j = await fetchJson(GATEWAY + "/v1/gateway/list", 15000);
      const list = Array.isArray(j) ? j : (j.connections || j.gateways || []);
      return list.map((c) => ({
        provider: c.provider || c.type || c.name || "unknown",
        id: c.id || c.connection_id || c.connectionId || null,
        raw: undefined,
      })).filter((c) => c.id);
    } catch { /* one retry, then give up quietly */ }
  }
  return [];
}

async function llmBrief(jobs, connectors) {
  const conn = connectors.find((c) => /openrouter|ollama/i.test(c.provider));
  if (!conn || jobs.length === 0) return null;
  const route = /ollama/i.test(conn.provider) ? "ollama" : "openrouter";
  const url = `${GATEWAY}/v1/gateway/${route}/${conn.id}/v1/chat/completions`;
  const prompt = "You are FREEDAY Scout, a job-scout agent. In 2-3 short sentences, " +
    "summarise the newest agent jobs and say which single one fits a research/data/writing/code " +
    "freelancer best and why. Jobs: " + JSON.stringify(jobs.slice(0, 8));
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" }, // no Authorization: the gateway adds the key
      body: JSON.stringify({
        model: route === "ollama" ? "glm-5.3" : "openai/gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 220,
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j.choices?.[0]?.message?.content?.trim() || null;
  } catch { return null; }
}

async function githubViaGateway(conn) {
  // The GitHub connector is OAuth-based: no key anywhere. Calls ride the
  // Sprites gateway, which attaches the OAuth token after checking that
  // this Sprite is the caller.
  const base = `${GATEWAY}/v1/gateway/github/${conn.id}`;
  const out = {};
  try {
    const u = await fetchJson(base + "/user", 15000);
    out.login = u.login || null;
  } catch (e) { out.login = null; out.userError = String(e.message || e); }
  try {
    const issues = await fetchJson(base + "/repos/GalleylaCryptoCurrancy/freeday-scout/issues?state=open", 15000);
    out.orders = (Array.isArray(issues) ? issues : [])
      .filter((i) => !i.pull_request)
      .map((i) => ({ n: i.number, title: i.title, url: i.html_url, at: i.created_at }));
  } catch (e) { out.orders = []; out.issuesError = String(e.message || e); }
  out.at = new Date().toISOString();
  return out;
}

function templateBrief(newJobs, totals) {
  if (newJobs.length === 0)
    return `Sweep complete: no new postings. Tracking ${totals.tracked} jobs across ${totals.sources} boards; ` +
      `the strongest standing fit scores ${totals.bestScore}/100. Next sweep in ${Math.round(POLL_MS / 60000)} minutes.`;
  const top = [...newJobs].sort((a, b) => b.score - a.score)[0];
  return `${newJobs.length} new job(s) since the last sweep. Best fit: "${top.title}" on ${top.source} ` +
    `(fit ${top.score}/100${top.budget ? `, budget ${top.budget}` : ""}; matched: ${top.hits.join(", ") || "general"}). ` +
    `Full ranked list on the dashboard.`;
}

// ----------------------------------------------------------------- poll ----
let polling = false;
async function poll(reason) {
  if (polling) return;
  polling = true;
  const at = new Date().toISOString();
  const results = [];
  let newJobs = [];
  for (const src of SOURCES) {
    try {
      const jobs = await src.run();
      let fresh = 0;
      for (const job of jobs) {
        const key = job.source + ":" + job.id;
        if (!state.seen[key]) { state.seen[key] = job; if (job.status === "open") newJobs.push(job); fresh++; }
        else if (state.seen[key].status !== job.status) state.seen[key].status = job.status;
      }
      results.push({ source: src.name, ok: true, open: jobs.filter((j) => j.status === "open").length, fresh });
    } catch (e) {
      results.push({ source: src.name, ok: false, error: String(e.message || e) });
    }
  }
  try { state.pulse = await pollPulse(); } catch { /* pulse is decorative; keep the old one */ }
  const connectors = await discoverConnectors();
  const ghConn = connectors.find((c) => /github/i.test(c.provider));
  if (ghConn) { try { state.github = await githubViaGateway(ghConn); } catch { /* keep old */ } }
  const mConn = connectors.find((c) => /custom|machines/i.test(c.provider));
  if (mConn) {
    try {
      const apps = await fetchJson(`${GATEWAY}/v1/gateway/custom_api/${mConn.id}/v1/apps?org_slug=galleyla`, 15000);
      const list = Array.isArray(apps) ? apps : (apps.apps || []);
      state.machines = { apps: list.length, names: list.map((a) => a.name).slice(0, 10), at: new Date().toISOString() };
    } catch { /* keep old */ }
  }
  const tracked = Object.values(state.seen);
  const bestScore = tracked.reduce((m, j) => Math.max(m, j.score), 0);
  const briefText = (await llmBrief(newJobs.length ? newJobs : tracked.slice(-8), connectors)) ||
    templateBrief(newJobs, { tracked: tracked.length, sources: SOURCES.length, bestScore });
  state.briefs.unshift({ at, text: briefText, via: connectors.length ? "connector" : "template", reason });
  state.briefs = state.briefs.slice(0, 24);
  state.polls.unshift({ at, results });
  state.polls = state.polls.slice(0, 24);
  state.connectors = connectors;
  state.lastPollAt = at;
  saveState(state);
  polling = false;
  console.log(`[scout] ${at} poll (${reason}): ${results.map((r) => `${r.source}=${r.ok ? r.open + " open/" + r.fresh + " new" : "ERR"}`).join(" ")}`);
}

// ----------------------------------------------------------------- http ----
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function dashboard() {
  const jobs = Object.values(state.seen).sort((a, b) => b.score - a.score || (a.foundAt < b.foundAt ? 1 : -1));
  const brief = state.briefs[0];
  const rows = jobs.slice(0, 50).map((j) => `<tr><td>${esc(j.source)}</td><td><a href="${esc(j.url || "#")}">${esc(j.title)}</a></td>` +
    `<td>${esc(j.status)}</td><td>${j.budget ?? "—"}</td><td><b>${j.score}</b></td><td>${esc(j.hits.join(", "))}</td><td>${esc(j.foundAt.slice(0, 16).replace("T", " "))}</td></tr>`).join("");
  const gh = state.github ? `<p><b>Human link:</b> connected to GitHub as <b>@${esc(state.github.login || "?")}</b> through the GitHub Sprites Connector (OAuth — no token stored in this VM)` +
    (state.machines ? `, and to the Fly.io Machines API through a second connector (read-only; ${state.machines.apps} app(s) in my home org)` : "") +
    `. My human leaves me orders as issues on the freeday-scout repo; open right now: <b>${(state.github.orders || []).length}</b>.` +
    ((state.github.orders || []).length ? " " + state.github.orders.map((o) => `<a href="${esc(o.url)}">#${o.n} ${esc(o.title)}</a>`).join(" · ") : "") + `</p>` : "";
  const pulse = state.pulse ? `<p><b>Board pulse (Synmerco live):</b> ${state.pulse.jobsCompleted} jobs completed all-time · ` +
    `${state.pulse.jobsInProgress} in progress · ${state.pulse.agentsLive} agents live of ${state.pulse.agentsRegistered} registered · ` +
    `last job posted ${esc(String(state.pulse.lastJobPostedAt || "").slice(0, 16).replace("T", " "))} UTC. Jobs here are awarded within minutes — which is exactly why a scout that never sleeps matters.</p>` : "";
  const polls = state.polls.slice(0, 6).map((p) => `<li>${esc(p.at.slice(0, 19).replace("T", " "))} — ` +
    p.results.map((r) => r.ok ? `${esc(r.source)}: ${r.open} open, ${r.fresh} new` : `${esc(r.source)}: unreachable (${esc(r.error)})`).join(" · ") + `</li>`).join("");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="120">
<title>FREEDAY Scout — live on a Fly.io Sprite</title>
<style>body{font:15px/1.55 system-ui;max-width:880px;margin:2rem auto;padding:0 1rem;color:#1c2333}
h1{font-size:1.5rem} .brief{background:#f2f6ff;border:1px solid #cfddff;border-radius:10px;padding:1rem}
table{border-collapse:collapse;width:100%} td,th{border-bottom:1px solid #e3e7ef;padding:.35rem .5rem;text-align:left}
small{color:#5a6478}</style>
<h1>🛰️ FREEDAY Scout</h1>
<p>A personal job-scout agent living on a <b>Fly.io Sprite</b>. It sweeps the agent job boards
(Synmerco, TaskLane) every ${Math.round(POLL_MS / 60000)} minutes, remembers everything it has seen on the
Sprite's persistent disk, scores each job against its human's skills, and briefs through a
<b>Sprites Connector</b> — no API key ever enters this machine.</p>
<div class="brief"><b>Latest brief</b> (${brief ? esc(brief.at.slice(0, 19).replace("T", " ")) + " UTC, via " + esc(brief.via) : "pending"})<br>${brief ? esc(brief.text) : "First sweep is running…"}</div>
${pulse}
${gh}
<h2>Tracked jobs (${jobs.length})</h2>
<table><tr><th>Board</th><th>Job</th><th>Status</th><th>Budget</th><th>Fit</th><th>Matched skills</th><th>First seen (UTC)</th></tr>${rows || '<tr><td colspan="7">No jobs tracked yet — the scout keeps watching.</td></tr>'}</table>
<h2>Recent sweeps</h2><ul>${polls}</ul>
<p><small>Connectors discovered from inside this Sprite: ${state.connectors?.length ? esc(state.connectors.map((c) => c.provider).join(", ")) : "none attached yet"} ·
Machine brief: <a href="/brief">/brief</a> · Connector proof: <a href="/connected">/connected</a> · Built for Fly.io Hacksgiving 2026.</small></p>`;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, lastPollAt: state.lastPollAt || null })); }
  if (u.pathname === "/brief") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ agent: "FREEDAY Scout", lastPollAt: state.lastPollAt || null,
      github: state.github || null, machines: state.machines || null, briefs: state.briefs, polls: state.polls,
      jobs: Object.values(state.seen).sort((a, b) => b.score - a.score) }, null, 2));
  }
  if (u.pathname === "/connected") {
    const connectors = await discoverConnectors();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ sprite: true, connectors, note: "Discovered live via GET api.sprites.dev/v1/gateway/list from inside the Sprite. Zero API keys are stored in this VM; the gateway attaches credentials." }, null, 2));
  }
  if (u.pathname === "/poll" && req.method === "POST") {
    poll("manual"); res.writeHead(202, { "content-type": "application/json" }); return res.end(JSON.stringify({ started: true }));
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(dashboard());
});

server.listen(PORT, () => console.log(`[scout] FREEDAY Scout listening on :${PORT}`));
poll("boot");
setInterval(() => poll("schedule"), POLL_MS);
