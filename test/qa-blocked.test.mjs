// A QA run stopped before its agent: the "BLOCKED: …" line is the reason, exit 3–5 is BLOCKED.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ISSUE_MINER_STATE_DIR = mkdtempSync(join(tmpdir(), 'issue-miner-qa-blocked-'));
const { parseQaLog } = await import('../dist/lib/qa.js');
const dir = mkdtempSync(join(tmpdir(), 'issue-miner-qa-blocked-logs-'));
const log = (name, text) => { const p = join(dir, name); writeFileSync(p, text); return p; };

test('base hosts down: BLOCKED with the listed hosts as the reason', () => {
  const r = parseQaLog(log('a.log', [
    'env: x is up (api=running)',
    'BLOCKED: tree x relies on base local hosts that don\'t answer:',
    '  - http://api.local.test/ -> HTTP 503: compose service api.local.test is not running',
    'Start them from the main checkout …',
    '[qa-done] X: verdict=ERROR exit=5',
  ].join('\n')), 5);
  assert.equal(r.verdict, 'BLOCKED');
  assert.equal(r.blockedReason, "tree x relies on base local hosts that don't answer: - http://api.local.test/ -> HTTP 503: compose service api.local.test is not running");
});

test("a tool's last output: the headline plus the lines that say what failed, never issue-miner's own", () => {
  const r = parseQaLog(log('b.log', [
    "BLOCKED: 'preview up x --wait' failed. Last output:",
    'Generating compose…',
    'failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory',
    "Error: 'docker compose up' failed (exit 1).",
    '[qa-done] X: verdict=ERROR exit=5',
    '[attention] X: E2E QA ended ERROR (exit 5): see the log',
  ].join('\n')), 5);
  assert.equal(r.verdict, 'BLOCKED');
  assert.equal(r.blockedReason, "'preview up x --wait' failed. Last output: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory Error: 'docker compose up' failed (exit 1).");
});

test('no BLOCKED line: no reason; an unknown exit is still ERROR', () => {
  const r = parseQaLog(log('c.log', 'something broke\n'), 1);
  assert.equal(r.verdict, 'ERROR');
  assert.equal(r.blockedReason, null);
});
