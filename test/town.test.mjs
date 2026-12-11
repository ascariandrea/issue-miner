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
    assert.equal(page.status, 200); assert.match(await page.text(), /<title>Issue Town<\/title>/);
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
