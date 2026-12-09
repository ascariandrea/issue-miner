// The supervisor: a stage whose process died without its follow-up (reboot, killed wrapper)
// is advanced from its log, relaunched once, or handed to a person; a QA process whose
// callback never ran gets it replayed; a silent QA run is flagged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDrift, sessionResult } from '../lib/supervisor.js';
import { setup, waitFor } from './helpers/e2e.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const ago = (min) => new Date(now - min * 60_000).toISOString();
const agentStages = new Set(['coding', 'reviewing', 'fixing']);
const dead = () => false;
const opts = (extra = {}) => ({ agentStages, now, alive: dead, ...extra });

test('session result: the last result line of the log, error or not; none when killed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'im-sup-'));
  const log = join(dir, 's.log');
  writeFileSync(log, '{"type":"system"}\n{"type":"result","subtype":"success","is_error":false}\n[on-exit] text\n');
  assert.deepEqual(sessionResult(log), { isError: false });
  writeFileSync(log, '{"type":"result","subtype":"success","is_error":true,"result":"limit"}\n');
  assert.deepEqual(sessionResult(log), { isError: true });
  writeFileSync(log, '{"type":"assistant"}\n');
  assert.equal(sessionResult(log), null);
  assert.equal(sessionResult(join(dir, 'missing.log')), null);
  rmSync(dir, { recursive: true, force: true });
});

test('drift: dead session with a result → replay on-exit; without → relaunch once, then a person', () => {
  const lc = (extra = {}) => ({ state: 'coding', session: { run: 'r1', stage: 'coding', pid: 42, logPath: '/l', startedAt: ago(5) }, ...extra });
  assert.deepEqual(findDrift({ A: lc() }, opts({ result: () => ({ isError: false }) })).map((d) => [d.action, d.rc, d.run]), [['on-exit', 0, 'r1']]);
  assert.equal(findDrift({ A: lc() }, opts({ result: () => ({ isError: true }) }))[0].rc, 1);
  assert.equal(findDrift({ A: lc() }, opts({ result: () => null }))[0].action, 'relaunch');
  assert.equal(findDrift({ A: lc({ supervisor: { stage: 'coding', relaunches: 1 } }) }, opts({ result: () => null }))[0].action, 'needs-human');
  assert.equal(findDrift({ A: lc({ supervisor: { stage: 'reviewing', relaunches: 1 } }) }, opts({ result: () => null }))[0].action, 'relaunch', 'relaunches count per stage');
});

test('drift: nothing for live, fresh, waiting, paused, moved-on or pid-less stages', () => {
  const base = { state: 'coding', session: { run: 'r', stage: 'coding', pid: 42, startedAt: ago(5) } };
  const none = (lifecycle, extra) => assert.deepEqual(findDrift(lifecycle, opts({ result: () => null, ...extra })), []);
  none({ A: base }, { alive: () => true });
  none({ A: { ...base, session: { ...base.session, startedAt: ago(0.5) } } });
  none({ A: { ...base, awaitingSlot: true } });
  none({ A: base }, { paused: () => true });
  none({ A: { ...base, state: 'reviewing' } }, {}); // the session was for coding: on-exit ran and moved it
  none({ A: { ...base, session: { ...base.session, pid: undefined } } });
  none({ A: { ...base, state: 'pr-open' } });
});

test('drift: QA process gone → its callback; alive but silent → flagged once', () => {
  const run = { state: 'qa-running', qa: { pid: 7, logPath: '/q.log', startedAt: ago(90) } };
  const prov = { state: 'qa-provisioning', qa: { pid: 8, logPath: '/p.log', startedAt: ago(10) } };
  assert.deepEqual(findDrift({ A: run, B: prov }, opts()).map((d) => [d.id, d.action, d.logPath]), [['A', 'qa-done', '/q.log'], ['B', 'qa-provisioned', '/p.log']]);
  const silent = findDrift({ A: run }, opts({ alive: () => true, mtime: () => now - 70 * 60_000 }));
  assert.equal(silent[0].action, 'flag');
  assert.match(silent[0].reason, /written nothing for 70m/);
  assert.deepEqual(findDrift({ A: { ...run, qa: { ...run.qa, stallFlagged: true } } }, opts({ alive: () => true, mtime: () => now - 70 * 60_000 })), []);
  assert.deepEqual(findDrift({ A: run }, opts({ alive: () => true, mtime: () => now - 5 * 60_000 })), []);
});

test('e2e: the coding wrapper dies before on-exit → supervise advances the issue from its log', async () => {
  const t = setup({ extraConfig: { qa: { enabled: false } }, extraEnv: { FAKE_AGENT_ORPHAN_ON: 'STAGE: CODING', ISSUE_MINER_SUPERVISOR_GRACE_MS: '1' } });
  t.cli('start');
  await waitFor(() => {
    const lc = t.lifecycle();
    if (lc.state !== 'coding' || !lc.session?.pid) return null;
    try { process.kill(lc.session.pid, 0); return null; } catch { return true; }
  }, 30_000, 'coding wrapper gone');
  assert.equal(t.lifecycle().state, 'coding', 'stuck: on-exit never ran');
  assert.match(t.cli('supervise', '--dry-run'), /coding session ended \(cleanly\) but its on-exit never ran — advancing it \(exit 0\) \(dry run\)/);
  t.cli('supervise');
  const lc = await waitFor(() => (t.lifecycle().state === 'pr-open' ? t.lifecycle() : null), 60_000, 'pr-open after the replayed exit');
  assert.ok(lc.history.map((h) => h.state).includes('reviewing'));
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /supervisor: the coding session ended \(cleanly\) but its on-exit never ran/);
  assert.match(t.cli('supervise'), /Nothing stuck/);
  rmSync(t.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('drift: an agent stage alive far longer than stageMaxMin is flagged once', async () => {
  const lc = { state: 'fixing', session: { run: 'r', stage: 'fixing', pid: 9, startedAt: ago(75) } };
  const d = findDrift({ A: lc }, { agentStages, now, alive: () => true, stageMaxMin: 60 });
  assert.equal(d[0].action, 'flag-session');
  assert.match(d[0].reason, /fixing session has run for 75m/);
  assert.deepEqual(findDrift({ A: { ...lc, session: { ...lc.session, longFlagged: true } } }, { agentStages, now, alive: () => true }), []);
  assert.deepEqual(findDrift({ A: lc }, { agentStages, now, alive: () => true, stageMaxMin: 0 }), [], '0 = off');
  const { unattendedLine } = await import('../lib/prompt.js');
  assert.match(unattendedLine({ unattended: true }), /never wait in a loop on `pgrep -f <pattern>`/);
  assert.match(unattendedLine({ unattended: true }), /timeout 600/);
});

test('drift: an exit already handled is never replayed; a follow-up running too long goes to a person once', () => {
  const lc = (session) => ({ state: 'coding', session: { run: 'r1', stage: 'coding', pid: 42, logPath: '/l', startedAt: ago(90), ...session } });
  const result = () => ({ isError: false });
  // on-exit ran and stopped on "needs you" (issue left in its stage): nothing to replay, ever.
  assert.deepEqual(findDrift({ A: lc({ exitedAt: ago(80), onExitPid: 7 }) }, opts({ result })), []);
  // still running after onExitMaxMin: flagged once.
  const alive = (pid) => pid === 7;
  assert.deepEqual(findDrift({ A: lc({ exitedAt: ago(40), onExitPid: 7 }) }, opts({ result, alive, onExitMaxMin: 30 })).map((d) => d.action), ['flag-on-exit']);
  assert.deepEqual(findDrift({ A: lc({ exitedAt: ago(10), onExitPid: 7 }) }, opts({ result, alive, onExitMaxMin: 30 })), [], 'not yet');
  assert.deepEqual(findDrift({ A: lc({ exitedAt: ago(40), onExitPid: 7, onExitFlagged: true }) }, opts({ result, alive, onExitMaxMin: 30 })), [], 'once');
});
