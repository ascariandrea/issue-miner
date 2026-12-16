/**
 * `issue-miner town`: the lifecycle as an isometric office in the browser. Issues are parcels
 * that agents carry between rooms (one per stage) and work on at the desks. This module turns
 * state/events.jsonl into the page's small event vocabulary and serves page + data on localhost.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync, watchFile, unwatchFile } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENTS_PATH } from './events.js';
import { loadLifecycle, STATES } from './lifecycle.js';
import { readSteer, STEER_MAX } from './steer.js';
import { isPaused, liveSession, countActive } from './active.js';
import { readUsage, usageGate } from './usage.js';
import { computeStats } from './stats.js';
import { logCost, qaAgentLog } from './costs.js';
import { loadConfig, PKG_ROOT, CLI_BIN } from './config.js';
import { townReleases, makeReleaseCache, ghJson } from './town-releases.js';
import { AGENT_STAGES } from './stages.js';
import { getJob } from './jobs.js';
import { recordError, collectErrors, groupErrors, readAcks } from './errors.js';

const WEB_DIR = resolve(PKG_ROOT, 'web', 'town');
const BIN = CLI_BIN;

/**
 * What the page may run, as issue-miner arguments. Nothing else is accepted. An action that
 * takes input checks it here and throws (a 400) when it is not one of the allowed values.
 */
const pickState = (s) => { if (!STATES.includes(s)) throw new Error(`unknown state ${s}`); return s; };
export const ACTIONS = {
  start: (id) => ['start', id],
  // --then before the note: the note is one argument whatever it says.
  steer: (id, { text, then = 'save' } = {}) => {
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t) throw new Error('the note is empty');
    if (t.length > STEER_MAX) throw new Error(`the note is too long (at most ${STEER_MAX} characters)`);
    return ['steer', id, '--then', then === 'save' || then === 'rerun' ? then : pickState(then), t];
  },
  move: (id, { state } = {}) => ['advance', id, pickState(state)],
  dismiss: (id) => ['dismiss', id],
  pause: (id) => ['pause', id],
  resume: (id) => ['resume', id],
  approve: (id) => ['approve', id],
  // Check GitHub / Linear / the session and correct the stage when it is out of date.
  sync: (id) => ['reconcile', id],
  'rerun-qa': (id) => ['advance', id, 'qa-briefing'],
  'mark-released': (id) => ['advance', id, 'released'],
  // Look for the issue's deploys / release tag now, and run a release check that is due.
  'release-poll': (id) => ['release-poll', id],
  'release-check': (id) => ['release-check', id],
};
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Run issue-miner with `args`; resolves { code, out } (stdout + stderr, no colors, last 4 kB). */
export function runCli(args, { timeoutMs = 60_000, maxBytes = 4096 } = {}) {
  return new Promise((done) => {
    // ISSUE_MINER_VIA: the activity feed says the command came from Issue Miner Town.
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, FORCE_COLOR: '0', ISSUE_MINER_VIA: 'Issue Miner Town' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (b) => { out = (out + b.toString()).slice(-maxBytes); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    // 'exit', not 'close': `start` leaves a detached session that may hold the pipes open.
    child.on('exit', (code) => { clearTimeout(timer); setTimeout(() => done({ code: code ?? 1, out: out.replace(ANSI, '').trim() }), 50); });
    child.on('error', (err) => { clearTimeout(timer); done({ code: 1, out: err.message }); });
  });
}

/** What a click on an issue shows: lifecycle facts, links and whether a session runs. */
export function issueDetails(id, lc) {
  if (!lc) return null;
  const live = liveSession(id);
  return {
    id, title: clean(lc.title ?? ''), state: lc.state, agentStage: AGENT_STAGES.has(lc.state), url: lc.url ?? null, prUrl: lc.prUrl ?? null, branch: lc.branch ?? null,
    // The full line for the card: commands in it stay (only the backticks go), local paths do not.
    attention: lc.attention ? String(lc.attention).replace(/\/(?:Users|home|private|var|tmp)\/\S+/g, '…').replace(/`/g, '').replace(/\s+/g, ' ').trim().slice(0, 400) : null, paused: isPaused(id), awaitingSlot: Boolean(lc.awaitingSlot),
    running: live ? { stage: live.stage ?? null, agent: live.agent ?? null, since: live.spawnedAt ?? null } : null,
    qa: lc.qa?.verdict ? { verdict: lc.qa.verdict, at: lc.qa.finishedAt ?? null } : null,
    // A QA env being made, a QA run, or a finished one: `logs <ID> --qa` has something to show.
    qaLog: Boolean(lc.qaEnv?.logPath || lc.qa?.logPath || lc.qa?.runDir || /^qa-(provisioning|running)$/.test(lc.state ?? '')),
    release: lc.release && /^release-|^merged$/.test(lc.state ?? '') ? { stage: lc.release.stage ?? null, phase: lc.release.phase ?? null, since: lc.release.since ?? null, repo: lc.release.repo ?? null, tag: lc.release.tag ?? null } : null,
    project: lc.projectRel ?? null, labels: Array.isArray(lc.labels) ? lc.labels.slice(0, 6) : [],
    // Your notes to its agents (newest last) and where it can be moved to.
    notes: readSteer(id).slice(-5).map((r) => ({ at: r.at, state: r.state ?? null, text: r.text.slice(0, 600) })),
    states: STATES, agentStates: STATES.filter((s) => AGENT_STAGES.has(s)),
  };
}
/** A job's card: what it is and where it runs. No actions: jobs are steered from the CLI / TUI. */
export function jobDetails(id, { job, state, title }) {
  const live = liveSession(id);
  return {
    id, job: { kind: job.kind, repo: job.pr.repo, number: job.pr.number }, title, state, agentStage: false, url: null, prUrl: job.pr.url ?? null, branch: job.pr.headRefName ?? null,
    attention: null, paused: false, awaitingSlot: false,
    running: live ? { stage: live.stage ?? state, agent: live.agent ?? null, since: live.spawnedAt ?? null } : null,
    qa: job.result?.verdict && job.kind === 'qa' ? { verdict: job.result.verdict, at: job.finishedAt ?? null } : null,
    qaLog: job.kind === 'qa',
    release: null, project: null, labels: [], notes: [], states: [], agentStates: [],
  };
}
/** Issues in these states have left the building: shown only when they moved inside the window. */
export { END_STATES } from './states.js';
import { END_STATES } from './states.js';

const clean = (s) => String(s ?? '').replace(/https?:\/\/\S+/g, '').replace(/\/(?:Users|home|private|var|tmp)\/\S+/g, '').replace(/`[^`]*`/g, '').replace(/\s+/g, ' ').trim();
/** The first clause of an attention line: what the bubble and the panel show. */
export function shortNote(msg) {
  const s = clean(msg).split(' — ')[0];
  const i = s.search(/[.(:]/);
  return (i > 12 ? s.slice(0, i) : s).slice(0, 90).trim();
}

/** One raw events.jsonl entry → the page's event, or null when the town has nothing to show for it. */
export function townEvent(e) {
  if (!e?.id || !e.at) return null;
  if (JOB_ID.test(String(e.id))) return jobEvent(e);
  // Issues (ENG-12) and one-off PR jobs (above): not global notes (e.g. id "usage").
  if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(String(e.id))) return null;
  const base = { t: e.at, id: e.id };
  if (e.type === 'state' && e.to) return { ...base, k: 'state', from: e.from ?? null, to: e.to };
  if (e.type === 'launch') {
    const m = String(e.msg).match(/^(\S+) session started \(([^,)]+)/);
    if (m) return { ...base, k: 'launch', stage: m[1], agent: m[2] };
    if (/E2E QA run started/.test(e.msg)) return { ...base, k: 'launch', stage: 'qa-running', agent: 'qa-agent', note: /\blocal\b/.test(e.msg) ? 'local tree' : 'QA env' };
    return null;
  }
  if (e.type === 'attention') return { ...base, k: 'attn', note: shortNote(e.msg) };
  const msg = String(e.msg ?? '');
  if (/^paused by hand/.test(msg)) return { ...base, k: 'pause' };
  if (/^resumed by hand/.test(msg)) return { ...base, k: 'resume' };
  const v = msg.match(/E2E QA verdict (\w+)/);
  if (v) return { ...base, k: 'verdict', note: v[1] };
  if (/^PR opened/.test(msg)) return { ...base, k: 'pr' };
  if (e.handoff) return { ...base, k: 'handoff', agent: e.handoff };
  return null;
}

/** A one-off PR job (`issue-miner qa|review <PR>`): job-qa-demo-84-k3x9. */
export const JOB_ID = /^job-(?:qa|review)-[A-Za-z0-9_.-]+$/;

/**
 * A job's raw event → page events. Jobs have no state events: each launch names its stage
 * (qa-briefing, qa-provisioning, qa-running, qa-reporting, reviewing), which moves the parcel to
 * that room; the result line ends it (done, or failed).
 */
function jobEvent(e) {
  const base = { t: e.at, id: e.id };
  const msg = String(e.msg ?? '');
  // Posting the result on the PR comes after the result line: the job has ended already.
  if (e.type === 'launch' && /^posting the (?:QA )?result/.test(msg)) return null;
  if (e.type === 'launch' && e.stage) {
    const to = { ...base, k: 'state', from: null, to: e.stage };
    if (e.stage === 'qa-provisioning') return [to]; // a script builds the env: no agent
    if (e.stage === 'qa-running') return [to, { ...base, k: 'launch', stage: 'qa-running', agent: 'qa-agent', note: /\blocal\b/.test(msg) ? 'local tree' : 'QA env' }];
    return [to, { ...base, k: 'launch', stage: e.stage, agent: e.agent ?? 'claude' }];
  }
  if (e.type === 'attention') return { ...base, k: 'attn', note: shortNote(msg) };
  if (/^(?:qa|review) of \S+ FAILED/.test(msg)) return { ...base, k: 'state', from: null, to: 'failed' };
  const qa = msg.match(/^E2E QA of \S+ \(\S+\): (\w+)/);
  if (qa) return [{ ...base, k: 'verdict', note: qa[1] }, { ...base, k: 'state', from: null, to: 'done' }];
  if (/^review of \S+ \(\S+\): /.test(msg)) return { ...base, k: 'state', from: null, to: 'done' };
  return null;
}
const pushEv = (out, ev) => { if (Array.isArray(ev)) out.push(...ev); else if (ev) out.push(ev); };

/** A job as the page shows it: where it is (its phase while it runs), its title and links. */
export function jobView(id) {
  const job = JOB_ID.test(id) ? getJob(id) : null;
  if (!job?.pr) return null;
  const state = job.state === 'running' ? job.phase : job.state === 'failed' ? 'failed' : 'done';
  return { job, state, title: clean(`${job.kind === 'qa' ? 'QA' : 'Review'} of ${job.pr.repo}#${job.pr.number}: ${job.pr.title ?? ''}`).slice(0, 120) };
}

/** Fold page events into each issue's state (the same rules the page applies). */
export function foldTown(events, into = {}) {
  for (const e of events) {
    const s = (into[e.id] ??= { state: null, attn: null, paused: false, session: null, since: null });
    if (e.k === 'state') { s.state = e.to; s.attn = null; s.since = e.t; if (s.session && s.session.stage !== e.to) s.session = null; }
    else if (e.k === 'launch') s.session = { agent: e.agent, stage: e.stage, at: e.t };
    else if (e.k === 'attn') { s.attn = e.note; s.session = null; }
    else if (e.k === 'pause') s.paused = true;
    else if (e.k === 'resume') s.paused = false;
    else if (e.k === 'sync') { s.state = e.to; s.attn = e.attn ?? null; if (!e.running) s.session = null; }
    else if (e.k === 'handoff') s.session = e.agent === 'person' ? null : { agent: e.agent, stage: s.session?.stage ?? s.state, at: e.t };
  }
  return into;
}

function readEvents(path = EVENTS_PATH) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try { pushEv(out, townEvent(JSON.parse(line))); } catch { /* a torn line */ }
  }
  return out.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

/**
 * What the page loads: issues' state at the start of the window (as seed events), the events
 * inside it, and titles. An issue that ended before the window (merged, released…) is left out.
 */
export function townData({ hours = 12, now = Date.now(), path = EVENTS_PATH, lifecycle = loadLifecycle() } = {}) {
  const from = new Date(now - hours * 3600_000).toISOString();
  const all = readEvents(path);
  const before = all.filter((e) => e.t < from);
  const events = all.filter((e) => e.t >= from);
  const inWindow = new Set(events.map((e) => e.id));
  const folded = foldTown(before);
  const seedAt = new Date(Date.parse(from) - 1000).toISOString();
  const seed = [];
  for (const [id, s] of Object.entries(folded)) {
    const lcState = lifecycle[id]?.state ?? (JOB_ID.test(id) ? jobView(id)?.state : undefined);
    if (!inWindow.has(id) && (END_STATES.has(s.state) || !lcState || END_STATES.has(lcState))) continue;
    if (s.state) seed.push({ t: seedAt, id, k: 'state', from: null, to: s.state, seed: true });
    if (s.session) seed.push({ t: s.session.at, id, k: 'launch', stage: s.session.stage, agent: s.session.agent, seed: true });
    if (s.attn) seed.push({ t: seedAt, id, k: 'attn', note: s.attn, seed: true });
    if (s.paused) seed.push({ t: seedAt, id, k: 'pause', seed: true });
  }
  // The events end where the record does: a stage changed without an event (an edit by hand,
  // a crash between the two writes) would leave the parcel in the wrong room, so a sync event
  // at `now` puts it where the record says.
  const after = foldTown(events, foldTown(seed));
  for (const [id, s] of Object.entries(after)) {
    const rec = lifecycle[id]?.state ?? (JOB_ID.test(id) ? jobView(id)?.state : undefined);
    if (rec && s.state && rec !== s.state) events.push({ t: new Date(now).toISOString(), id, k: 'sync', to: rec, attn: lifecycle[id]?.attention ? shortNote(lifecycle[id].attention) : null, running: Boolean(liveSession(id)) });
  }
  const ids = new Set([...seed.map((e) => e.id), ...inWindow]);
  const titles = Object.fromEntries([...ids].map((id) => [id, JOB_ID.test(id) ? jobView(id)?.title ?? '' : clean(lifecycle[id]?.title ?? '').slice(0, 120)]));
  return { now: new Date(now).toISOString(), from, hours, seed, events, titles };
}

function rawEvents(path, since) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line || line.slice(7, 31) < since) continue; // {"at":"<iso>" first: skip old lines unparsed
    try { const e = JSON.parse(line); if (e.at >= since) out.push(e); } catch { /* a torn line */ }
  }
  return out;
}

const PR_LIVE = new Set(['opening-pr', 'pr-open', 'pr-fixing', 'pr-rebasing', 'final-reviewing', 'final-fixing', 'qa-briefing', 'qa-provisioning', 'qa-running', 'qa-fixing']);
const RELEASE_STAY = new Set(['release-waiting', 'release-monitoring']);

/** Merged / released / PRs opened / sessions / spend since `since` (ISO), from the raw feed. */
function periodStats(events, lifecycle, since) {
  const inPeriod = events.filter((e) => e.at >= since);
  const reached = (to) => new Set(inPeriod.filter((e) => e.type === 'state' && e.to === to).map((e) => e.id)).size;
  const s = computeStats({ events: inPeriod, lifecycle, since, costOf: (e) => logCost(e.stage === 'qa-running' ? qaAgentLog(e.logPath) : e.logPath) });
  return {
    merged: reached('merged'),
    released: reached('released'),
    prsOpened: new Set(inPeriod.filter((e) => /^PR opened/.test(e.msg ?? '')).map((e) => e.id)).size,
    sessions: s.sessions,
    cost: Math.round(s.cost * 100) / 100,
    costPending: s.pending,
    stages: s.stages.slice(0, 10).map((r) => ({ stage: r.stage, sessions: r.sessions, cost: Math.round(r.cost * 100) / 100, medianMin: r.medianMin == null ? null : Math.round(r.medianMin), n: r.n })),
  };
}

/**
 * The numbers beside the office: plan usage (5h / 7d windows, whether launches are held and
 * until when), slots, what needs you, and today's / the last 7 days' throughput and spend.
 */
export function townSummary({ now = Date.now(), path = EVENTS_PATH, lifecycle = loadLifecycle(), cfg = null, usage = readUsage({ now }) } = {}) {
  if (!cfg) { try { cfg = loadConfig(); } catch { cfg = {}; } }
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const weekAgo = new Date(now - 7 * 86_400_000).toISOString();
  const events = rawEvents(path, weekAgo);
  const live = Object.entries(lifecycle).filter(([, lc]) => lc?.state && !END_STATES.has(lc.state));
  const gate = usageGate(cfg.usageGate ?? { enabled: true, fiveHour: 90, sevenDay: 95 }, { usage, now });
  const win = (w) => (w ? { pct: w.pct, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null, status: w.status ?? null } : null);
  return {
    now: new Date(now).toISOString(),
    usage: usage ? { fiveHour: win(usage.fiveHour), sevenDay: win(usage.sevenDay), at: usage.at, source: usage.source } : null,
    gate: gate ? { reason: gate.reason, resumesAt: gate.resumesAt } : null,
    limits: { fiveHour: cfg.usageGate?.fiveHour ?? 90, sevenDay: cfg.usageGate?.sevenDay ?? 95 },
    slots: { active: countActive(), max: cfg.maxConcurrent ?? null, waiting: live.filter(([id, lc]) => lc.awaitingSlot && !isPaused(id)).length },
    inFlight: live.length,
    prsOpen: live.filter(([, lc]) => lc.prUrl && PR_LIVE.has(lc.state)).length,
    releasing: live.filter(([, lc]) => RELEASE_STAY.has(lc.state)).length,
    paused: live.filter(([id]) => isPaused(id)).length,
    needsYou: live.filter(([, lc]) => lc.attention && !RELEASE_STAY.has(lc.state))
      .map(([id, lc]) => ({ id, title: clean(lc.title ?? '').slice(0, 90), state: lc.state, note: shortNote(lc.attention) })),
    today: periodStats(events, lifecycle, midnight.toISOString()),
    week: periodStats(events, lifecycle, weekAgo),
  };
}

/** Tail events.jsonl from `offset`, calling `onEvents` with new page events. Returns a stop function. */
export function tailEvents(onEvents, { path = EVENTS_PATH, intervalMs = 1000 } = {}) {
  let offset = existsSync(path) ? statSync(path).size : 0;
  let partial = '';
  const check = () => {
    if (!existsSync(path)) return;
    const size = statSync(path).size;
    if (size < offset) { offset = 0; partial = ''; } // rotated or truncated
    if (size === offset) return;
    const fd = openSync(path, 'r');
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset = size;
    const lines = (partial + buf.toString('utf8')).split('\n');
    partial = lines.pop();
    const evs = [];
    for (const l of lines) { try { pushEv(evs, townEvent(JSON.parse(l))); } catch { /* skip */ } }
    if (evs.length) onEvents(evs);
  };
  watchFile(path, { interval: intervalMs }, check);
  return () => unwatchFile(path, check);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

/** Serve the page, /api/town and the /api/stream event feed. Resolves to the listening server. */
export function startTownServer({ port = 4477, host = '127.0.0.1', publicHosts = [], hours = 12, path = EVENTS_PATH, lifecycle, run = runCli, summaryCfg = null, releasesGh = ghJson } = {}) {
  const releaseCache = makeReleaseCache();
  // The release pad reads GitHub (the first time can take a while): serve the last answer at once
  // and refresh it behind, so the page never waits on more than the very first build.
  let releasesLast = null, releasesBusy = null;
  const releasesNow = () => {
    releasesBusy ??= (async () => {
      let cfg = summaryCfg;
      if (!cfg) { try { cfg = loadConfig(); } catch { cfg = {}; } }
      try { releasesLast = await townReleases({ lifecycle: lcOf(), cfg, gh: releasesGh, cache: releaseCache }); } finally { releasesBusy = null; }
      return releasesLast;
    })();
    return releasesLast ?? releasesBusy;
  };
  const clients = new Set();
  const token = randomBytes(18).toString('hex');
  const clientErrors = { minute: 0, n: 0 };
  const lcOf = () => lifecycle ?? loadLifecycle();
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const stop = tailEvents((evs) => {
    const data = `data: ${JSON.stringify(evs)}\n\n`;
    for (const res of clients) res.write(data);
  }, { path });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Only this machine's own page: other Host names (DNS rebinding) are refused outright.
    const p = server.address()?.port;
    // This machine's own page, or a name it is served under (behind a proxy that authenticates,
    // e.g. Cloudflare Access): any other Host (DNS rebinding) is refused outright.
    const local = [`127.0.0.1:${p}`, `localhost:${p}`, ...publicHosts];
    const origins = [...local.slice(0, 2).map((h) => `http://${h}`), ...publicHosts.flatMap((h) => [`https://${h}`, `http://${h}`])];
    if (!local.includes(req.headers.host)) { res.writeHead(421); return res.end('wrong host'); }
    const issueMatch = url.pathname.match(/^\/api\/(issue|log)\/([^/]+)$/);
    if (issueMatch) {
      const id = decodeURIComponent(issueMatch[2]);
      const lc = ID_RE.test(id) ? lcOf()[id] : null;
      const jv = lc ? null : jobView(id);
      if (!lc && !jv) return send(res, 404, { error: `no issue ${id}` });
      if (issueMatch[1] === 'issue') return send(res, 200, lc ? issueDetails(id, lc) : jobDetails(id, jv));
      // ?qa=1: the QA env creation, QA run and QA agent logs (`logs <ID> --qa`).
      const qa = url.searchParams.get('qa') === '1';
      const r = await run(['logs', id, ...(qa ? ['--qa'] : [])], { timeoutMs: 10_000, maxBytes: 64 * 1024 });
      return send(res, 200, { lines: r.out.split('\n').slice(qa ? -400 : -80) });
    }
    if (url.pathname === '/api/action') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      // A page on another site cannot send this: the token is only in our page, and the Origin must be ours.
      if (!origins.includes(req.headers.origin) || req.headers['x-town-token'] !== token) return send(res, 403, { error: 'not from the Issue Miner Town page' });
      let body = '';
      for await (const c of req) { body += c; if (body.length > 12_000) return send(res, 413, { error: 'too large' }); }
      let msg; try { msg = JSON.parse(body); } catch { return send(res, 400, { error: 'bad JSON' }); }
      const make = Object.hasOwn(ACTIONS, msg?.action) ? ACTIONS[msg.action] : null;
      if (!make) return send(res, 400, { error: `unknown action ${msg?.action}` });
      if (!ID_RE.test(String(msg.id)) || !lcOf()[msg.id]) return send(res, 404, { error: `no issue ${msg.id}` });
      let args;
      try { args = make(msg.id, msg); } catch (err) { return send(res, 400, { error: err.message }); }
      const r = await run(args);
      if (r.code !== 0) recordError({ source: 'town-action', id: msg.id, cmd: args.join(' ').slice(0, 200), msg: `${msg.action} failed: ${r.out.split('\n').filter(Boolean).pop() ?? `exit ${r.code}`}` });
      return send(res, r.code === 0 ? 200 : 500, { ok: r.code === 0, command: `issue-miner ${args.join(' ')}`, out: r.out.split('\n').slice(-12).join('\n') });
    }
    // The page's own errors (a script error, a rejected promise). No token: it may fail before it
    // has one; the Origin must be ours, and a page gets 30 a minute at most.
    if (url.pathname === '/api/client-error') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (!origins.includes(req.headers.origin)) return send(res, 403, { error: 'not from the Issue Miner Town page' });
      const minute = Math.floor(Date.now() / 60_000);
      if (clientErrors.minute !== minute) Object.assign(clientErrors, { minute, n: 0 });
      if ((clientErrors.n += 1) > 30) return send(res, 429, { error: 'too many' });
      let body = '';
      for await (const c of req) { body += c; if (body.length > 6000) return send(res, 413, { error: 'too large' }); }
      let e; try { e = JSON.parse(body); } catch { return send(res, 400, { error: 'bad JSON' }); }
      recordError({ source: 'town', msg: String(e?.msg ?? 'unknown error'), stack: e?.stack ? String(e.stack) : null, id: ID_RE.test(String(e?.id ?? '')) ? e.id : null });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/errors') {
      const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const groups = groupErrors(collectErrors({ since }), { acks: readAcks() }).slice(0, 20)
        .map(({ sig, count, first, last, sources, ids, sample }) => ({ sig, count, first, last, sources, ids: ids.slice(-6), sample: clean(sample).slice(0, 240) }));
      return send(res, 200, { since, groups });
    }
    if (url.pathname === '/api/town') {
      const h = Math.max(1, Math.min(24 * 14, Number(url.searchParams.get('hours')) || hours));
      const body = JSON.stringify(townData({ hours: h, path, lifecycle: lifecycle ?? loadLifecycle() }));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(body);
    }
    if (url.pathname === '/api/releases') return send(res, 200, await releasesNow());
    if (url.pathname === '/api/summary') {
      return send(res, 200, townSummary({ path, lifecycle: lcOf(), cfg: summaryCfg }));
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return undefined;
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = resolve(WEB_DIR, file);
    if (!full.startsWith(WEB_DIR + sep) || !existsSync(full) || !TYPES[extname(full)]) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[extname(full)], 'cache-control': 'no-store' });
    if (file === 'index.html') return res.end(readFileSync(full, 'utf8').replace('</head>', `<meta name="town-token" content="${token}">\n</head>`));
    return res.end(readFileSync(full));
  });
  // A page left open keeps its live stream (and its keep-alive socket) open for good, and
  // http's close() waits for every connection: end the streams first, drop the then-idle
  // sockets, and cut whatever is still open after a grace period.
  const close = server.close.bind(server);
  server.close = (cb) => {
    stop();
    for (const r of clients) r.end();
    clients.clear();
    close(cb);
    setImmediate(() => server.closeIdleConnections());
    setTimeout(() => server.closeAllConnections(), 2000).unref();
    return server;
  };
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => ok(server));
  });
}
