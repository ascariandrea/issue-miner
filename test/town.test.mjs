// issue-miner town: events.jsonl → the page's events, the window's seed, and the local server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'issue-miner-town-'));
process.env.ISSUE_MINER_STATE_DIR = state;
const { townEvent, foldTown, townData, shortNote, startTownServer } = await import('../lib/town.js');

const at = (min) => new Date(Date.UTC(2026, 11, 11, 10, 0) + min * 60_000).toISOString();
const raw = (min, id, type, msg, extra = {}) => ({ at: at(min), id, type, msg, ...extra });

test('townEvent: states, launches (agent from the message), QA runs, attention, pause, verdicts, PRs; jobs and noise dropped', () => {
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
  assert.equal(townEvent(raw(0, 'job-qa-1', 'state', 'x', { from: 'a', to: 'b' })), null);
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
    raw(-600, 'OLD', 'state', '', { from: 'pr-open', to: 'merged' }),
    raw(-500, 'WAIT', 'state', '', { from: 'coding', to: 'pr-open' }),
    raw(-400, 'BUSY', 'state', '', { from: null, to: 'coding' }), raw(-399, 'BUSY', 'launch', 'coding session started (engineer, pid 1)'),
    raw(-300, 'ENDED', 'state', '', { from: 'pr-open', to: 'merged' }), raw(10, 'ENDED', 'state', '', { from: 'merged', to: 'released' }),
    raw(20, 'NEW', 'state', '', { from: null, to: 'triaging' }),
  ].map((e) => JSON.stringify(e)).join('\n') + '\n{torn');
  const d = townData({ hours: 2, now: Date.parse(at(60)), path, lifecycle: { WAIT: { state: 'pr-open', title: 'Wait for it' }, BUSY: { state: 'coding' }, OLD: { state: 'merged' }, ENDED: { state: 'released' }, NEW: { state: 'triaging' } } });
  const seeded = new Set(d.seed.map((e) => e.id));
  assert.deepEqual([...seeded].sort(), ['BUSY', 'ENDED', 'WAIT']);
  assert.ok(d.seed.some((e) => e.id === 'BUSY' && e.k === 'launch' && e.agent === 'engineer'));
  assert.deepEqual(d.events.map((e) => e.id), ['ENDED', 'NEW']);
  assert.equal(d.titles.WAIT, 'Wait for it');
  assert.ok(!('OLD' in d.titles));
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
  const { issueDetails } = await import('../lib/town.js');
  const rel = { stage: 'staging', phase: 'deploy', since: '2026-01-01T10:00:00Z', repo: 'acme/web', tag: null, history: [] };
  const d = issueDetails('ENG-7', { state: 'release-waiting', title: 't', release: rel, attention: 'no deploy yet' });
  assert.deepEqual(d.release, { stage: 'staging', phase: 'deploy', since: '2026-01-01T10:00:00Z', repo: 'acme/web', tag: null });
  assert.equal(d.agentStage, false);
  assert.equal(issueDetails('ENG-7', { state: 'release-waiting', attention: 'stuck — `issue-miner advance ENG-7 released` if not' }).attention, 'stuck — issue-miner advance ENG-7 released if not');
  assert.equal(issueDetails('ENG-8', { state: 'pr-open', release: rel }).release, null, 'only in release states');
  assert.equal(issueDetails('ENG-9', { state: 'coding' }).agentStage, true);
});
