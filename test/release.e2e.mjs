// After the merge: staging deploy → checks → release tag → production deploy → checks → released,
// with GitHub Actions, compare and releases faked. A regression stops it and F / release-fix
// drafts a revert PR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, script, stateDump, removeRoot } from './helpers/e2e.mjs';

const RELEASE = { release: { enabled: true, checksAt: [0, 0] } };

// gh for the release calls; everything else goes to the harness's fake gh.
function releaseGh(t) {
  const dir = join(t.root, 'release-bin');
  mkdirSync(dir, { recursive: true });
  const base = join(t.root, 'bin', 'gh');
  script(join(dir, 'gh'), `
case "$1 $2" in
  "run list")
    echo '[{"databaseId":11,"headSha":"m3rg3","status":"completed","conclusion":"success","workflowName":"ci-api","createdAt":"2026-01-01T00:01:00Z","url":"https://github.com/acme/demo/actions/runs/11"},
           {"databaseId":12,"headSha":"t4g","status":"completed","conclusion":"success","workflowName":"ci-api","createdAt":"2026-01-02T00:01:00Z","url":"https://github.com/acme/demo/actions/runs/12"}]'
    exit 0 ;;
  "run view")
    st=success; pr=success
    # Deploys finish "now": a deploy past its checks window would have its checks skipped.
    now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    [ "$FAKE_DEPLOY_FAIL" = staging ] && st=failure
    if [ "$3" = 11 ]; then
      echo '{"jobs":[{"name":"ci / common / deploy / deploy-staging","status":"completed","conclusion":"'$st'","completedAt":"'$now'","url":"https://github.com/acme/demo/actions/runs/11/job/1"},{"name":"ci / common / deploy / deploy-production","status":"completed","conclusion":"skipped"}]}'
    else
      echo '{"jobs":[{"name":"ci / common / deploy / deploy-staging","status":"completed","conclusion":"skipped"},{"name":"ci / common / deploy / deploy-production","status":"completed","conclusion":"'$pr'","completedAt":"'$now'","url":"https://github.com/acme/demo/actions/runs/12/job/2"}]}'
    fi
    exit 0 ;;
  "release list")
    if [ -n "$FAKE_RELEASED" ]; then echo '[{"tagName":"v1.0.0","publishedAt":"2026-01-02T00:00:00Z","isDraft":false,"isPrerelease":false}]'; else echo '[]'; fi
    exit 0 ;;
esac
if [ "$1" = api ]; then
  case "$2" in
    */compare/*) r="\${2##*/compare/}"; a="\${r%%...*}"; b="\${r##*...}"
      if [ "$a" = "$b" ] || [ "$a" = m3rg3 ]; then echo '{"status":"ahead"}'; else echo '{"status":"behind"}'; fi; exit 0 ;;
    */commits/v1.0.0) echo '{"sha":"t4g"}'; exit 0 ;;
    # The repo's workflows: a deploy pipeline unless FAKE_WORKFLOWS says lint-only or none.
    */contents/.github/workflows/*)
      case "\${FAKE_WORKFLOWS:-deploy}" in
        lint) printf 'name: lint\non: push\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n' ;;
        *) printf 'name: ci-api\njobs:\n  common:\n    uses: acme/workflows/.github/workflows/common.yml@main\n' ;;
      esac; exit 0 ;;
    */contents/.github/workflows\?*)
      case "\${FAKE_WORKFLOWS:-deploy}" in
        none) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
        lint) echo '[{"name":"lint.yaml","path":".github/workflows/lint.yaml","type":"file"}]' ;;
        *) echo '[{"name":"ci-api.yml","path":".github/workflows/ci-api.yml","type":"file"}]' ;;
      esac; exit 0 ;;
  esac
fi
exec "${base}" "$@"`);
  t.env.PATH = `${dir}:${t.env.PATH}`;
}

async function mergedAndTracked(extraEnv = {}) {
  const t = setup({ extraConfig: RELEASE, extraEnv: { FAKE_QA_VERDICT: 'PASS', ...extraEnv } });
  releaseGh(t);
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? true : null), 60_000, 'pr-open');
  t.env.FAKE_PR_STATE = 'MERGED';
  t.cli('reconcile');
  assert.equal(t.lifecycle().state, 'release-waiting');
  assert.equal(t.lifecycle().release.stage, 'staging');
  assert.equal(t.lifecycle().release.mergeSha, 'm3rg3');
  return t;
}

const poll = (t) => t.cli('release-poll');
// A check session moves the issue on (on-exit) a moment before its process leaves the active
// list, and release-poll does nothing while it is listed: a step is settled only once both hold.
const idle = (t) => !existsSync(join(t.state, 'active', 'ENG-1.json'));
// Back to waiting on `stage` with `n` checks done: right after a poll the issue may still be
// waiting before its check session starts, so the state alone says nothing.
const afterCheck = (t, stage, n, label) => waitFor(() => {
  const lc = t.lifecycle();
  return lc.state === 'release-waiting' && lc.release?.stage === stage && (lc.release.checks?.length ?? 0) === n && idle(t) ? lc : null;
}, 90_000, label, () => stateDump(t.state));
// Poll (as the TUI does every few minutes) until the issue reaches `state`, never while a check
// session runs: a fixed number of polls misses a step on a slow machine.
const pollUntil = (t, state, label, timeoutMs = 180_000) => waitFor(() => {
  const lc = t.lifecycle();
  if (lc.state === state) return lc;
  if (lc.state !== 'release-monitoring') poll(t);
  return null;
}, timeoutMs, label, () => stateDump(t.state));
// Poll until check `n` of `stage` has run and its session is gone. One poll may find the check
// not due yet: the fake deploy's finishedAt (whole seconds) can sit a moment after the poll's now.
const pollToCheck = (t, stage, n, label) => waitFor(() => {
  const lc = t.lifecycle();
  const done = lc.release?.checks?.length ?? 0;
  if (lc.state === 'release-waiting' && lc.release?.stage === stage && done === n && idle(t)) return lc;
  if (lc.state === 'release-waiting' && idle(t) && !(lc.release?.stage === stage && done >= n)) poll(t);
  return null;
}, 90_000, label, () => stateDump(t.state));
const at = (t, state, stage, label) => waitFor(() => {
  const lc = t.lifecycle();
  return lc.state === state && (!stage || lc.release?.stage === stage) && idle(t) ? lc : null;
}, 90_000, label, () => stateDump(t.state));

test('merged → staging deploy and checks → release tag → production deploy and checks → released', async () => {
  const t = await mergedAndTracked();
  await pollToCheck(t, 'staging', 1, 'staging check 1'); // staging deployed → check 1
  assert.equal(t.lifecycle().release.checks.length, 1);
  assert.equal(t.lifecycle().release.deploy.sha, 'm3rg3');
  poll(t); // check 2 → staging done, waiting for a release
  let lc = await at(t, 'release-waiting', 'production', 'production stage');
  assert.equal(lc.release.phase, 'tag');
  poll(t); // no release yet
  assert.equal(t.lifecycle().release.phase, 'tag');
  t.env.FAKE_RELEASED = '1';
  lc = await pollToCheck(t, 'production', 1, 'production check 1'); // v1.0.0 contains it, production deployed → check 1
  assert.equal(lc.release.tag, 'v1.0.0');
  assert.equal(lc.release.deploy.sha, 't4g');
  poll(t);
  lc = await at(t, 'released', null, 'released');
  assert.deepEqual(lc.release.history.map((h) => [h.stage, h.checks.map((c) => c.verdict).join(',')]), [['staging', 'ok,ok'], ['production', 'ok,ok']]);
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8');
  assert.match(prompts, /STAGE: RELEASE CHECK — staging, check 1 of 2/);
  assert.match(prompts, /STAGE: RELEASE CHECK — production, check 2 of 2[\s\S]*Earlier checks of this deploy:/);
  assert.match(prompts, /\/monitor-release skill/);
  // Finished: reconcile leaves it alone.
  t.cli('reconcile');
  assert.equal(t.lifecycle().state, 'released');
  removeRoot(t.root);
});

test('a monitoring check held past its window (usage gate, no watch) is skipped; one still in its window runs', async () => {
  const t = await mergedAndTracked();
  await pollToCheck(t, 'staging', 1, 'staging check 1'); // staging deployed → check 1
  // Check 2 was due, but the usage gate held it and nothing relaunched it.
  const hold = (finishedAt) => {
    const file = join(t.state, 'lifecycle.json');
    const all = JSON.parse(readFileSync(file, 'utf8'));
    const lc = all['ENG-1'];
    Object.assign(lc, { state: 'release-monitoring', awaitingSlot: true });
    lc.release.deploy.finishedAt = finishedAt;
    writeFileSync(file, JSON.stringify(all, null, 2));
  };
  // Still in its window: release-poll (the TUI runs it every few minutes) starts the check.
  hold(new Date().toISOString());
  poll(t);
  let lc = await at(t, 'release-waiting', 'production', 'check 2 ran');
  assert.deepEqual(lc.release.history[0].checks.map((c) => c.verdict), ['ok', 'ok']);
  assert.equal(lc.release.history[0].checksSkipped, undefined);

  // Hours late: checking now would read the wrong logs → the stage passes, checks skipped.
  const again = await mergedAndTracked();
  await pollToCheck(again, 'staging', 1, 'staging check 1');
  const file = join(again.state, 'lifecycle.json');
  const all = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(all['ENG-1'], { state: 'release-monitoring', awaitingSlot: true });
  all['ENG-1'].release.deploy.finishedAt = new Date(Date.now() - 5 * 3600_000).toISOString();
  writeFileSync(file, JSON.stringify(all, null, 2));
  again.cli('reconcile');
  lc = again.lifecycle();
  assert.equal(lc.state, 'release-waiting');
  assert.equal(lc.release.stage, 'production');
  assert.equal(lc.release.history[0].checksSkipped, true);
  assert.equal(lc.release.history[0].checks.length, 1, 'check 1 kept, check 2 never ran');
  assert.match(readFileSync(join(again.state, 'events.jsonl'), 'utf8'), /staging check 2\/2 never ran and the deploy .* is past its checks window — remaining checks skipped/);
  for (const x of [t, again]) rmSync(x.root, { recursive: true, force: true });
});

test('release-check on a released issue whose production checks were skipped: one check runs now and settles it', async () => {
  const t = await mergedAndTracked();
  await pollToCheck(t, 'staging', 1, 'staging check 1');
  poll(t);
  await at(t, 'release-waiting', 'production', 'production stage');
  t.env.FAKE_RELEASED = '1';
  await pollToCheck(t, 'production', 1, 'production check 1');
  poll(t);
  await at(t, 'released', null, 'released');
  // As if production had been caught up hours late: its checks skipped.
  const file = join(t.state, 'lifecycle.json');
  const all = JSON.parse(readFileSync(file, 'utf8'));
  const last = all['ENG-1'].release.history.at(-1);
  Object.assign(last, { checks: [], checksSkipped: true });
  last.deploy.finishedAt = new Date(Date.now() - 5 * 3600_000).toISOString();
  writeFileSync(file, JSON.stringify(all, null, 2));
  t.cli('release-check', 'ENG-1');
  const lc = await at(t, 'released', null, 'released again after the check');
  assert.deepEqual(lc.release.history.map((h) => [h.stage, h.checks.length, h.checksSkipped ?? false]), [['staging', 2, false], ['production', 1, false]], 'one check by hand past the window settles the stage');
  assert.equal(lc.release.manualCheck, undefined);
  assert.match(readFileSync(join(t.state, 'events.jsonl'), 'utf8'), /production check asked by hand, after the release \(its checks had been skipped\)/);
  removeRoot(t.root);
});

test('a regression after the production deploy stops it; release-fix drafts a revert PR in a fresh worktree', async () => {
  const t = await mergedAndTracked({ FAKE_RELEASE_VERDICT: 'regression@production' });
  t.env.FAKE_RELEASED = '1';
  await pollUntil(t, 'release-failed', 'release-failed');
  let lc = await at(t, 'release-failed', 'production', 'release-failed');
  assert.match(lc.attention, /regression on production after the deploy: regression after deploy\. Press b/);
  assert.equal(lc.release.checks.at(-1).verdict, 'regression');
  const fix = t.cliRaw('release-fix', 'ENG-1');
  assert.equal(fix.status, 0, fix.stderr);
  lc = await waitFor(() => (t.lifecycle().state === 'release-failed' && t.lifecycle().release.fixPr ? t.lifecycle() : null), 90_000, 'fix PR');
  assert.equal(lc.release.fixPr.url, 'https://github.com/acme/demo/pull/2');
  assert.equal(lc.release.fixPr.kind, 'revert');
  assert.match(lc.attention, /draft revert PR for the production regression: https:\/\/github\.com\/acme\/demo\/pull\/2/);
  assert.equal(lc.branch, 'fix/eng-1-release');
  assert.ok(existsSync(lc.worktreePath));
  assert.equal(readFileSync(join(t.root, 'release-fix-cwd'), 'utf8').trim(), realpathSync(lc.worktreePath));
  const prompts = readFileSync(join(t.root, 'all-prompts.txt'), 'utf8');
  assert.match(prompts, /STAGE: RELEASE FIX[\s\S]*500s on \/cart[\s\S]*git revert m3rg3/);
  removeRoot(t.root);
});

test('a failed staging deploy needs you right away', async () => {
  const t = await mergedAndTracked({ FAKE_DEPLOY_FAIL: 'staging' });
  poll(t);
  const lc = t.lifecycle();
  assert.equal(lc.state, 'release-failed');
  assert.match(lc.attention, /the staging deploy of demo#1 failed \(https:\/\/github\.com\/acme\/demo\/actions\/runs\/11\/job\/1\)/);
  removeRoot(t.root);
});

test('release tracking off: a merged PR stays merged', async () => {
  const t = setup({ extraEnv: { FAKE_QA_VERDICT: 'PASS' } });
  t.cli('start');
  await waitFor(() => (t.lifecycle().state === 'pr-open' && t.lifecycle().qa?.verdict === 'PASS' ? true : null), 60_000, 'pr-open');
  t.env.FAKE_PR_STATE = 'MERGED';
  t.cli('reconcile');
  assert.equal(t.lifecycle().state, 'merged');
  removeRoot(t.root);
});

test('reconcile <ID> (TUI c) on an issue following its release leaves it there, not back at merged', async () => {
  const t = await mergedAndTracked();
  t.cli('reconcile', 'ENG-1');
  const lc = t.lifecycle();
  assert.ok(lc.state.startsWith('release-'), lc.state);
  assert.equal(lc.history.filter((h) => h.state === 'merged').length, 1, 'merged once, never again');
  removeRoot(t.root);
});

test('a repo with no deploy workflow (a test suite): its stages are skipped and it is released at once, no "no deploy after N min"', async () => {
  for (const kind of ['lint', 'none']) {
    const t = await mergedAndTracked({ FAKE_WORKFLOWS: kind });
    poll(t);
    const lc = await at(t, 'released', null, `released (${kind})`);
    assert.deepEqual(lc.release.history.map((h) => [h.stage, Boolean(h.noDeploy)]), [['staging', true], ['production', true]]);
    assert.equal(lc.attention ?? null, null);
    const ev = readFileSync(join(t.state, 'events.jsonl'), 'utf8');
    assert.match(ev, /staging: acme\/demo has no workflow that deploys/);
    assert.match(ev, /released: acme\/demo has no deploy to follow \(staging, production skipped\)/);
    removeRoot(t.root);
  }
});
