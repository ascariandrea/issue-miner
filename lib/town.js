/**
 * `issue-miner town`: the lifecycle as an isometric office in the browser. Issues walk between
 * rooms (one per stage) and agents come from the lounge to work with them. This module turns
 * state/events.jsonl into the page's small event vocabulary and serves page + data on localhost.
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync, watchFile, unwatchFile } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENTS_PATH } from './events.js';
import { loadLifecycle } from './lifecycle.js';

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'town');
/** Issues in these states have left the building: shown only when they moved inside the window. */
export const END_STATES = new Set(['merged', 'released', 'closed', 'done', 'aborted', 'failed', 'on-hold']);

const clean = (s) => String(s ?? '').replace(/https?:\/\/\S+/g, '').replace(/\/(?:Users|home|private|var|tmp)\/\S+/g, '').replace(/`[^`]*`/g, '').replace(/\s+/g, ' ').trim();
/** The first clause of an attention line: what the bubble and the panel show. */
export function shortNote(msg) {
  const s = clean(msg).split(' — ')[0];
  const i = s.search(/[.(:]/);
  return (i > 12 ? s.slice(0, i) : s).slice(0, 90).trim();
}

/** One raw events.jsonl entry → the page's event, or null when the town has nothing to show for it. */
export function townEvent(e) {
  if (!e?.id || !e.at || String(e.id).startsWith('job-')) return null;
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
  return null;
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
  }
  return into;
}

function readEvents(path = EVENTS_PATH) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try { const ev = townEvent(JSON.parse(line)); if (ev) out.push(ev); } catch { /* a torn line */ }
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
    const lcState = lifecycle[id]?.state;
    if (!inWindow.has(id) && (END_STATES.has(s.state) || !lcState || END_STATES.has(lcState))) continue;
    if (s.state) seed.push({ t: seedAt, id, k: 'state', from: null, to: s.state, seed: true });
    if (s.session) seed.push({ t: s.session.at, id, k: 'launch', stage: s.session.stage, agent: s.session.agent, seed: true });
    if (s.attn) seed.push({ t: seedAt, id, k: 'attn', note: s.attn, seed: true });
    if (s.paused) seed.push({ t: seedAt, id, k: 'pause', seed: true });
  }
  const ids = new Set([...seed.map((e) => e.id), ...inWindow]);
  const titles = Object.fromEntries([...ids].map((id) => [id, clean(lifecycle[id]?.title ?? '').slice(0, 120)]));
  return { now: new Date(now).toISOString(), from, hours, seed, events, titles };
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
    for (const l of lines) { try { const ev = townEvent(JSON.parse(l)); if (ev) evs.push(ev); } catch { /* skip */ } }
    if (evs.length) onEvents(evs);
  };
  watchFile(path, { interval: intervalMs }, check);
  return () => unwatchFile(path, check);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/** Serve the page, /api/town and the /api/stream event feed. Resolves to the listening server. */
export function startTownServer({ port = 4477, host = '127.0.0.1', hours = 12, path = EVENTS_PATH, lifecycle } = {}) {
  const clients = new Set();
  const stop = tailEvents((evs) => {
    const data = `data: ${JSON.stringify(evs)}\n\n`;
    for (const res of clients) res.write(data);
  }, { path });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/town') {
      const h = Math.max(1, Math.min(24 * 14, Number(url.searchParams.get('hours')) || hours));
      const body = JSON.stringify(townData({ hours: h, path, lifecycle: lifecycle ?? loadLifecycle() }));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(body);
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
    return res.end(readFileSync(full));
  });
  server.on('close', () => { stop(); for (const r of clients) r.end(); });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => ok(server));
  });
}
