// issue-miner town: events.jsonl → the page's events, the window's seed, and the local server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-town-'));
process.env.ISSUE_MINER_STATE_DIR = state;
const { townEvent, foldTown, townData, townSummary, shortNote, startTownServer } = await import('../dist/lib/town.js');

const at = (min) => new Date(Date.UTC(2026, 11, 11, 10, 0) + min * 60_000).toISOString();
const raw = (min, id, type, msg, extra = {}) => ({ at: at(min), id, type, msg, ...extra });

test('townEvent: states, launches (agent from the message), QA runs, attention, pause, verdicts, PRs; noise dropped', () => {
  assert.deepEqual(townEvent(raw(0, 'ENG-1', 'state', 'a → b', { from: 'coding', to: 'reviewing' })), { t: at(0), id: 'ENG-1', k: 'state', from: 'coding', to: 'reviewing' });
  assert.deepEqual(townEvent(raw(0, 'ENG-1', 'launch', 'coding session started (engineer, pid 12)')), { t: at(0), id: 'ENG-1', k: 'launch', stage: 'coding', agent: 'engineer' });
  assert.equal(townEvent(raw(0, 'ENG-1', 'launch', 'reviewing session started (claude:sonnet, pid 9)')).agent, 'claude:sonnet');
  const qa = townEvent(raw(0, 'ENG-1', 'launch', 'E2E QA run started on local tree x (--env local)'));
  assert.equal(qa.stage, 'qa-running'); assert.equal(qa.agent, 'qa-agent'); assert.equal(qa.note, 'local tree');
  assert.equal(townEvent(raw(0, 'ENG-1', 'attention', 'QA env qa-x was not ready within 45 min. `issue-miner logs`')).note, 'QA env qa-x was not ready within 45 min');
  assert.equal(townEvent(raw(0, 'ENG-1', 'info', 'paused by hand: nothing advances')).k, 'pause');
  assert.equal(townEvent(raw(0, 'ENG-1', 'info', 'resumed by hand')).k, 'resume');
  assert.equal(townEvent(raw(0, 'ENG-1', 'info', 'E2E QA verdict PASS (exit 0) · /Users/me/run')).note, 'PASS');
  assert.equal(townEvent(raw(0, 'ENG-1', 'info', 'PR opened: https://github.com/o/r/pull/1')).k, 'pr');
  assert.deepEqual(townEvent(raw(0, 'ENG-1', 'info', 'Paperclip: WER-1 is with reviewer', { handoff: 'reviewer' })), { t: at(0), id: 'ENG-1', k: 'handoff', agent: 'reviewer' });
  assert.equal(townEvent(raw(0, 'job-x-1', 'launch', 'coding session started (claude, pid 1)')), null, 'not an issue nor a PR job');
  assert.equal(townEvent(raw(0, 'usage', 'attention', 'new sessions on hold')), null, 'a global note is not an issue');
  assert.equal(townEvent(raw(0, 'ENG-1', 'info', 'tree pulled to the PR head')), null);
});

test('shortNote keeps the first clause and drops links, paths and code', () => {
  assert.equal(shortNote('E2E QA could not test the change (7 not testable). Report: /Users/me/x'), 'E2E QA could not test the change');
  assert.equal(shortNote('final review: 3 finding(s) left — details'), 'final review: 3 finding(s) left');
  assert.doesNotMatch(shortNote('see https://x.y/z and `cmd` in /home/u/f now'), /https|\/home|`/);
});

test('foldTown: a stage change ends the session of another stage; attention ends it too', () => {
  const s = foldTown([
    { t: at(0), id: 'A', k: 'state', to: 'coding' }, { t: at(1), id: 'A', k: 'launch', stage: 'coding', agent: 'engineer' },
    { t: at(2), id: 'B', k: 'state', to: 'qa-briefing' }, { t: at(3), id: 'B', k: 'launch', stage: 'qa-running', agent: 'qa-agent' }, { t: at(4), id: 'B', k: 'state', to: 'qa-running' },
    { t: at(5), id: 'C', k: 'state', to: 'coding' }, { t: at(6), id: 'C', k: 'launch', stage: 'coding', agent: 'x' }, { t: at(7), id: 'C', k: 'attn', note: 'exited 1' },
  ]);
  assert.equal(s.A.session.agent, 'engineer');
  assert.equal(s.B.session.stage, 'qa-running', 'the QA run starts before the state moves to qa-running');
  assert.equal(s.C.session, null); assert.equal(s.C.attn, 'exited 1');
  const h = foldTown([{ t: at(0), id: 'D', k: 'state', to: 'coding' }, { t: at(1), id: 'D', k: 'launch', stage: 'coding', agent: 'engineer' }, { t: at(2), id: 'D', k: 'handoff', agent: 'reviewer' }]);
  assert.deepEqual(h.D.session, { agent: 'reviewer', stage: 'coding', at: at(2) }, 'a hand-off swaps the agent at the desk');
  assert.equal(foldTown([{ t: at(3), id: 'D', k: 'handoff', agent: 'person' }], h).D.session, null);
});

test('townData: issues still in play are seeded at the window start; ones that ended before it are left out', () => {
  const path = join(state, 'ev1.jsonl');
  writeFileSync(path, [
    raw(-600, 'ENG-11', 'state', '', { from: 'pr-open', to: 'merged' }),
    raw(-500, 'ENG-12', 'state', '', { from: 'coding', to: 'pr-open' }),
    raw(-400, 'ENG-13', 'state', '', { from: null, to: 'coding' }), raw(-399, 'ENG-13', 'launch', 'coding session started (engineer, pid 1)'),
    raw(-300, 'ENG-14', 'state', '', { from: 'pr-open', to: 'merged' }), raw(10, 'ENG-14', 'state', '', { from: 'merged', to: 'released' }),
    raw(20, 'ENG-15', 'state', '', { from: null, to: 'triaging' }),
  ].map((e) => JSON.stringify(e)).join('\n') + '\n{torn');
  const d = townData({ hours: 2, now: Date.parse(at(60)), path, lifecycle: { 'ENG-12': { state: 'pr-open', title: 'Wait for it' }, 'ENG-13': { state: 'coding' }, 'ENG-11': { state: 'merged' }, 'ENG-14': { state: 'released' }, 'ENG-15': { state: 'triaging' } } });
  const seeded = new Set(d.seed.map((e) => e.id));
  assert.deepEqual([...seeded].sort(), ['ENG-12', 'ENG-13', 'ENG-14']);
  assert.ok(d.seed.some((e) => e.id === 'ENG-13' && e.k === 'launch' && e.agent === 'engineer'));
  assert.deepEqual(d.events.map((e) => e.id), ['ENG-14', 'ENG-15']);
  assert.equal(d.titles['ENG-12'], 'Wait for it');
  assert.ok(!('ENG-11' in d.titles));
});

test('server: page, data, 404 outside the page folder, and new events pushed on the stream', async () => {
  const path = join(state, 'ev2.jsonl');
  writeFileSync(path, `${JSON.stringify(raw(0, 'ENG-5', 'state', '', { from: null, to: 'coding' }))}\n`);
  const server = await startTownServer({ port: 0, path, hours: 24 * 3650, lifecycle: {} });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200); assert.match(await page.text(), /<title>Issue Miner Town<\/title>/);
    assert.equal((await fetch(`${base}/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/%2e%2e/town.js`)).status, 404);
    const data = await (await fetch(`${base}/api/town`)).json();
    assert.equal(data.events[0].id, 'ENG-5');

    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
    const reader = res.body.getReader();
    const got = (async () => {
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return null;
        buf += Buffer.from(value).toString();
        const m = buf.match(/^data: (.+)$/m);
        if (m) return JSON.parse(m[1]);
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    appendFileSync(path, `${JSON.stringify(raw(1, 'ENG-5', 'launch', 'coding session started (claude:sonnet, pid 3)'))}\n`);
    const evs = await Promise.race([got, new Promise((_, no) => setTimeout(() => no(new Error('no event on the stream')), 8000))]);
    assert.equal(evs[0].k, 'launch'); assert.equal(evs[0].agent, 'claude:sonnet');
    ctrl.abort();
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('actions: only from our page (token + origin + host), only listed commands, only known issues', async () => {
  const path = join(state, 'ev3.jsonl');
  writeFileSync(path, '');
  const ran = [];
  const run = async (args) => { ran.push(args); return { code: 0, out: `ran ${args.join(' ')}\nline two` }; };
  const lifecycle = { 'ENG-9': { state: 'pr-open', title: 'Do the thing', prUrl: 'https://example.test/pr/9', url: 'https://example.test/i/9', attention: 'needs you: see `x`' } };
  const server = await startTownServer({ port: 0, path, lifecycle, run });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const html = await (await fetch(`${base}/`)).text();
    const token = html.match(/name="town-token" content="([0-9a-f]+)"/)[1];
    const post = (body, headers = {}) => fetch(`${base}/api/action`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'x-town-token': token, ...headers }, body: JSON.stringify(body) });

    assert.equal((await post({ id: 'ENG-9', action: 'pause' }, { 'x-town-token': 'nope' })).status, 403);
    assert.equal((await post({ id: 'ENG-9', action: 'pause' }, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await post({ id: 'ENG-9', action: 'abort' })).status, 400);
    assert.equal((await post({ id: 'ENG-9', action: 'constructor' })).status, 400);
    assert.equal((await post({ id: 'ENG-404', action: 'pause' })).status, 404);
    assert.equal((await post({ id: '--help', action: 'pause' })).status, 404);
    assert.deepEqual(ran, [], 'nothing ran for a refused request');

    const ok = await (await post({ id: 'ENG-9', action: 'rerun-qa' })).json();
    assert.equal(ok.ok, true); assert.equal(ok.command, 'issue-miner advance ENG-9 qa-briefing');
    assert.deepEqual(ran, [['advance', 'ENG-9', 'qa-briefing']]);
    assert.equal((await (await post({ id: 'ENG-9', action: 'mark-released' })).json()).command, 'issue-miner advance ENG-9 released');
    ran.pop();
    assert.equal((await (await post({ id: 'ENG-9', action: 'release-poll' })).json()).command, 'issue-miner release-poll ENG-9');
    ran.pop();
    assert.equal((await (await post({ id: 'ENG-9', action: 'release-check' })).json()).command, 'issue-miner release-check ENG-9');
    ran.pop();
    assert.equal((await (await post({ id: 'ENG-9', action: 'sync' })).json()).command, 'issue-miner reconcile ENG-9');
    ran.pop();

    // Steering: the note is one argument after --then, whatever it says; states are checked.
    ran.length = 0;
    assert.equal((await post({ id: 'ENG-9', action: 'steer', text: '  ' })).status, 400);
    assert.equal((await post({ id: 'ENG-9', action: 'steer', text: 'x', then: 'rm -rf' })).status, 400);
    assert.equal((await post({ id: 'ENG-9', action: 'steer', text: 'x'.repeat(4001) })).status, 400);
    assert.equal((await post({ id: 'ENG-9', action: 'move', state: 'nowhere' })).status, 400);
    assert.deepEqual(ran, [], 'nothing ran for bad input');
    await post({ id: 'ENG-9', action: 'steer', text: '--then closed; keep the old API', then: 'pr-fixing' });
    assert.deepEqual(ran.pop(), ['steer', 'ENG-9', '--then', 'pr-fixing', '--then closed; keep the old API']);
    await post({ id: 'ENG-9', action: 'steer', text: 'just a note' });
    assert.deepEqual(ran.pop(), ['steer', 'ENG-9', '--then', 'save', 'just a note']);
    await post({ id: 'ENG-9', action: 'move', state: 'coding' });
    assert.deepEqual(ran.pop(), ['advance', 'ENG-9', 'coding']);
    await post({ id: 'ENG-9', action: 'dismiss' });
    assert.deepEqual(ran.pop(), ['dismiss', 'ENG-9']);

    const det = await (await fetch(`${base}/api/issue/ENG-9`)).json();
    assert.equal(det.title, 'Do the thing'); assert.equal(det.prUrl, 'https://example.test/pr/9'); assert.equal(det.paused, false);
    assert.equal((await fetch(`${base}/api/issue/ENG-404`)).status, 404);
    const log = await (await fetch(`${base}/api/log/ENG-9`)).json();
    assert.deepEqual(ran.at(-1), ['logs', 'ENG-9']); assert.equal(log.lines.at(-1), 'line two');

    // Another Host name (DNS rebinding) gets nothing, not even the page.
    const { request } = await import('node:http');
    const status = await new Promise((ok2) => request({ host: '127.0.0.1', port, path: '/', headers: { host: `evil.test:${port}` } }, (r) => { r.resume(); ok2(r.statusCode); }).end());
    assert.equal(status, 421);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('issueDetails: the release block while a release is followed, agentStage for the start button', async () => {
  const { issueDetails } = await import('../dist/lib/town.js');
  const rel = { stage: 'staging', phase: 'deploy', since: '2026-01-01T10:00:00Z', repo: 'acme/web', tag: null, history: [] };
  const d = issueDetails('ENG-7', { state: 'release-waiting', title: 't', release: rel, attention: 'no deploy yet' });
  assert.deepEqual(d.release, { stage: 'staging', phase: 'deploy', since: '2026-01-01T10:00:00Z', repo: 'acme/web', tag: null });
  assert.equal(d.agentStage, false);
  assert.equal(issueDetails('ENG-7', { state: 'release-waiting', attention: 'stuck — `issue-miner advance ENG-7 released` if not' }).attention, 'stuck — issue-miner advance ENG-7 released if not');
  assert.equal(issueDetails('ENG-8', { state: 'pr-open', release: rel }).release, null, 'only in release states');
  assert.equal(issueDetails('ENG-9', { state: 'coding' }).agentStage, true);
});

test('townSummary: needs-you, in flight, PRs, slots and the usage gate (a break until the 5h reset)', () => {
  const path = join(state, 'ev-sum.jsonl');
  writeFileSync(path, [
    raw(-30, 'ENG-21', 'state', '', { from: 'pr-open', to: 'merged' }),
    raw(-20, 'ENG-22', 'state', '', { from: 'coding', to: 'pr-open' }),
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const now = Date.parse(at(0)), sec = Math.floor(now / 1000);
  const lifecycle = {
    'ENG-21': { state: 'merged' },
    'ENG-22': { state: 'pr-open', prUrl: 'https://example.test/pr/1', attention: 'final review: 1 finding(s) left', title: 'Fix it' },
    'ENG-23': { state: 'coding', awaitingSlot: true },
    'ENG-24': { state: 'released' },
  };
  const usage = { fiveHour: { pct: 96, resetsAt: sec + 3600 }, sevenDay: { pct: 40, resetsAt: sec + 86400 }, at: now, source: 'test' };
  const s = townSummary({ now, path, lifecycle, cfg: { maxConcurrent: 3, usageGate: { enabled: true, fiveHour: 90, sevenDay: 95 } }, usage });
  assert.equal(s.inFlight, 2, 'merged and released are done');
  assert.equal(s.prsOpen, 1);
  assert.deepEqual(s.slots, { active: 0, max: 3, waiting: 1 });
  assert.deepEqual(s.needsYou.map((x) => x.id), ['ENG-22']);
  assert.deepEqual(s.limits, { fiveHour: 90, sevenDay: 95 });
  assert.equal(s.usage.fiveHour.resetsAt, (sec + 3600) * 1000);
  assert.ok(s.gate && s.gate.resumesAt === (sec + 3600) * 1000, 'held until the 5h window resets');
  const calm = townSummary({ now, path, lifecycle, cfg: { maxConcurrent: 3 }, usage: { ...usage, fiveHour: { pct: 20, resetsAt: sec + 3600 } } });
  assert.equal(calm.gate, null);
  assert.equal(calm.week.merged, 1);
});

test('/api/releases: the release pad from the lifecycle and GitHub (gh injected)', async () => {
  const path = join(state, 'ev-rel.jsonl');
  writeFileSync(path, '');
  const lifecycle = { 'ENG-7': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/7', release: { repo: 'o/r', stage: 'staging', phase: 'monitor', tag: 'v1.0.0' }, history: [{ at: new Date().toISOString() }] } };
  const releasesGh = async (args) => (args[0] === 'api' ? [{ tag_name: 'v1.0.0', name: 'v1.0.0', html_url: 'u', published_at: null, body: '* x ([#7](a)) ([b](c))\n* y ([#8](a)) ([b](c))' }] : []);
  const summaryCfg = { release: { stages: [{ name: 'staging' }, { name: 'production' }] } };
  const server = await startTownServer({ port: 0, path, lifecycle, summaryCfg, releasesGh });
  try {
    const r = await (await fetch(`http://127.0.0.1:${server.address().port}/api/releases`)).json();
    assert.equal(r.releases.length, 1);
    assert.deepEqual(r.releases[0].prs.map((p) => [p.number, p.issue ?? null]), [[7, 'ENG-7'], [8, null]]);
    assert.deepEqual(r.releases[0].stages.map((s) => s.status), ['watching', 'todo']);
  } finally {
    await new Promise((res) => server.close(res));
  }
});

test('townEvent: a one-off PR job moves room by room with its launches and leaves on its result', () => {
  const id = 'job-qa-demo-84-k3x9';
  assert.deepEqual(townEvent(raw(0, id, 'launch', 'qa job for acme/demo#84: qa-briefing session started (claude:sonnet, pid 1)', { stage: 'qa-briefing', agent: 'claude:sonnet' })),
    [{ t: at(0), id, k: 'state', from: null, to: 'qa-briefing' }, { t: at(0), id, k: 'launch', stage: 'qa-briefing', agent: 'claude:sonnet' }]);
  assert.equal(townEvent(raw(0, id, 'launch', 'qa job for acme/demo#84: qa-briefing session started (pid 1)', { stage: 'qa-briefing' }))[1].agent, 'claude', 'older events name no agent');
  assert.deepEqual(townEvent(raw(0, id, 'launch', 'creating QA env qa-x', { stage: 'qa-provisioning' })), [{ t: at(0), id, k: 'state', from: null, to: 'qa-provisioning' }]);
  assert.equal(townEvent(raw(0, id, 'launch', 'E2E QA run started (--env qa-x)', { stage: 'qa-running' }))[1].agent, 'qa-agent');
  assert.equal(townEvent(raw(0, id, 'deps', 'QA env qa-x: adding api-y', { stage: 'qa-provisioning' })), null);
  assert.deepEqual(townEvent(raw(0, id, 'info', 'E2E QA of acme/demo#84 (https://github.com/acme/demo/pull/84): PASS — ok')).map((e) => [e.k, e.note ?? e.to]), [['verdict', 'PASS'], ['state', 'done']]);
  assert.equal(townEvent(raw(0, id, 'error', 'qa of acme/demo#84 FAILED: env not ready')).to, 'failed');
  assert.equal(townEvent(raw(0, id, 'launch', 'posting the QA result on https://github.com/acme/demo/pull/84', { stage: 'qa-reporting' })), null, 'after the result: the job has ended');
  assert.equal(townEvent(raw(0, 'job-review-t-2893-abc', 'info', 'review of o/t#2893 (https://github.com/o/t/pull/2893): CLEAN (nit) — fine')).to, 'done');
  const f = foldTown([...townEvent(raw(0, id, 'launch', 'x', { stage: 'qa-briefing', agent: 'a' })), ...townEvent(raw(1, id, 'launch', 'y', { stage: 'qa-provisioning' }))]);
  assert.deepEqual([f[id].state, f[id].session], ['qa-provisioning', null]);
});

test('townData: a stage changed without an event ends the replay with a sync to the record; the town action sync runs reconcile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'town-sync-'));
  const path = join(dir, 'events.jsonl');
  const now = Date.parse('2026-01-01T12:00:00Z');
  const ev = (min, id, from, to) => JSON.stringify({ at: new Date(now + min * 60_000).toISOString(), id, type: 'state', msg: `${from} → ${to}`, from, to });
  writeFileSync(path, [ev(-60, 'ENG-1', 'coding', 'pr-open'), ev(-50, 'ENG-2', 'coding', 'reviewing')].join('\n'));
  const d = townData({ hours: 12, now, path, lifecycle: { 'ENG-1': { state: 'merged', attention: 'checks red — fix' }, 'ENG-2': { state: 'reviewing' } } });
  const syncs = d.events.filter((e) => e.k === 'sync');
  assert.deepEqual(syncs.map((e) => [e.id, e.to, e.attn, e.t]), [['ENG-1', 'merged', 'checks red', new Date(now).toISOString()]]);
  assert.equal(foldTown([...d.seed, ...d.events])['ENG-1'].state, 'merged');
});

test('publicHosts: the town answers under its public name (and accepts actions from that origin); other hosts and origins are refused', async () => {
  const { request } = await import('node:http');
  const path = join(state, 'ev-pub.jsonl');
  writeFileSync(path, '');
  const ran = [];
  const run = async (args) => { ran.push(args); return { code: 0, out: 'ok' }; };
  const server = await startTownServer({ port: 0, path, lifecycle: { 'ENG-9': { state: 'pr-open' } }, run, publicHosts: ['town.example.test'] });
  const port = server.address().port;
  const call = (method, p, headers, body) => new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => done({ status: res.statusCode, body: d })); });
    req.on('error', fail); req.end(body);
  });
  try {
    const page = await call('GET', '/', { host: 'town.example.test' });
    assert.equal(page.status, 200);
    const token = page.body.match(/name="town-token" content="([0-9a-f]+)"/)[1];
    assert.equal((await call('GET', '/', { host: 'evil.example.test' })).status, 421);
    const act = (origin) => call('POST', '/api/action', { host: 'town.example.test', origin, 'x-town-token': token, 'content-type': 'application/json' }, JSON.stringify({ id: 'ENG-9', action: 'pause' }));
    assert.equal((await act('https://evil.example.test')).status, 403);
    assert.equal((await act('https://town.example.test')).status, 200);
    assert.deepEqual(ran, [['pause', 'ENG-9']]);
  } finally { server.close(); }
});

test('townOptions: town flags for the town, the rest for watch; public hosts from the env too', async () => {
  const { townOptions } = await import('../dist/lib/commands/town.js');
  const { opts, rest } = townOptions(['--port', '8080', '--host', '0.0.0.0', '--public-host', 'a.test', '--interval', '60', '--no-notify'], { ISSUE_MINER_TOWN_PUBLIC_HOSTS: 'b.test, c.test' });
  assert.deepEqual([opts.port, opts.host, opts.publicHosts, opts.hours], [8080, '0.0.0.0', ['b.test', 'c.test', 'a.test'], 12]);
  assert.deepEqual(rest, ['--interval', '60', '--no-notify']);
  assert.throws(() => townOptions(['--port', 'x'], {}), /port number/);
});

test('close() does not hang on a page left open: its live stream and keep-alive socket are closed', async () => {
  const { request } = await import('node:http');
  const path = join(state, 'ev-close.jsonl');
  writeFileSync(path, '');
  const server = await startTownServer({ port: 0, path, lifecycle: {} });
  const port = server.address().port;
  const agent = new (await import('node:http')).Agent({ keepAlive: true });
  const streamEnded = new Promise((done) => {
    request({ host: '127.0.0.1', port, path: '/api/stream', agent }, (res) => { res.on('data', () => {}); res.on('end', done); res.on('close', done); }).end();
  });
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  await new Promise((done) => server.close(done));
  assert.ok(Date.now() - t0 < 1500, `closed in ${Date.now() - t0} ms`);
  await streamEnded;
  agent.destroy();
});

test('QA log: /api/log/<ID>?qa=1 reads `logs <ID> --qa`; issue details say when there is one', async () => {
  const path = join(state, 'ev-qalog.jsonl');
  writeFileSync(path, '');
  const ran = [];
  const run = async (args) => { ran.push(args); return { code: 0, out: Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') }; };
  const lifecycle = {
    'ENG-7': { state: 'qa-running', title: 'QA now', qaEnv: { name: 'eng-7', logPath: '/tmp/x.log' } },
    'ENG-8': { state: 'coding', title: 'No QA yet' },
  };
  const server = await startTownServer({ port: 0, path, lifecycle, run });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const qa = await (await fetch(`${base}/api/log/ENG-7?qa=1`)).json();
    assert.deepEqual(ran.at(-1), ['logs', 'ENG-7', '--qa']);
    assert.equal(qa.lines.length, 400);
    assert.equal(qa.lines.at(-1), 'line 499');
    const stage = await (await fetch(`${base}/api/log/ENG-7`)).json();
    assert.deepEqual(ran.at(-1), ['logs', 'ENG-7']);
    assert.equal(stage.lines.length, 80);
    assert.equal((await (await fetch(`${base}/api/issue/ENG-7`)).json()).qaLog, true);
    assert.equal((await (await fetch(`${base}/api/issue/ENG-8`)).json()).qaLog, false);
  } finally { server.close(); }
});
