import { listActive, isPaused } from '../active.js';
import { releaseApplies, mergeInfo, repoOfPr, stageConfig, nextStage, findDeploy, findReleaseTag, checkTime, clearReleaseCheck, pastChecksWindow, enterStage, stageDeploys } from '../release.js';
import { transition } from '../linear-sync.js';
import { logEvent } from '../events.js';
import { prRef } from '../links.js';
import { getLifecycle, upsertLifecycle, listByState } from '../lifecycle.js';
import { launchIfSlot, needsHuman } from './flow.js';

/** Merged: follow the change through cfg.release.stages (staging, then production…). */
export async function startRelease(identifier, cfg) {
  const lc = getLifecycle(identifier);
  if (!lc?.prUrl || !releaseApplies(cfg, lc.prUrl)) return false;
  const info = mergeInfo(lc.prUrl);
  if (info.error) {
    // GitHub did not answer (a timeout, a blip): watch tries again (retryReleaseStarts).
    const tries = (lc.releaseStart?.tries ?? 0) + 1;
    upsertLifecycle(identifier, { releaseStart: { failedAt: new Date().toISOString(), tries, error: String(info.error).slice(0, 300) } });
    logEvent(identifier, 'error', `release tracking not started: ${info.error}${tries < RELEASE_START_TRIES ? ' — watch tries again' : ` — gave up after ${tries} tries: \`issue-miner release-poll ${identifier}\``}`);
    return false;
  }
  const first = cfg.release.stages[0];
  const release = { repo: repoOfPr(lc.prUrl), prUrl: lc.prUrl, ...info, history: [], ...enterStage(first, info.mergedAt) };
  await transition(identifier, { state: 'release-waiting', release, attention: null, releaseStart: null }, cfg);
  logEvent(identifier, 'info', `following ${prRef(lc.prUrl)} through ${cfg.release.stages.map((s) => s.name).join(' → ')}: waiting for the ${first.name} ${first.trigger === 'release' ? 'release' : 'deploy'}`);
  return true;
}

export const RELEASE_POLL_MS = 110_000;
export const RELEASE_START_TRIES = 6;

/**
 * Merged issues whose release tracking failed to start (GitHub did not answer): try again,
 * once per RELEASE_POLL_MS, at most RELEASE_START_TRIES times. Without this an issue stays
 * "merged" for good while its release ships without a watch.
 */
export async function retryReleaseStarts(cfg, { inScope = () => true, now = Date.now() } = {}) {
  const started = [];
  for (const { identifier } of listByState('merged')) {
    const lc = getLifecycle(identifier);
    const f = lc?.releaseStart;
    if (!f || lc.release || !inScope(identifier) || f.tries >= RELEASE_START_TRIES) continue;
    if (now - Date.parse(f.failedAt) < RELEASE_POLL_MS) continue;
    if (await startRelease(identifier, cfg)) started.push(identifier);
  }
  return started;
}

/**
 * One step of a release-waiting issue: find the release tag (trigger "release"), then the
 * stage's deploy job, then launch the monitoring checks at their times (cfg.release.checksAt).
 */
export async function pollRelease(identifier, cfg, { force = false, catchUp = false } = {}) {
  const lc = getLifecycle(identifier);
  const rel = lc?.release;
  if (!rel || lc.state !== 'release-waiting') return;
  if (listActive().some((a) => a.identifier === identifier)) return;
  const stage = stageConfig(cfg, rel.stage);
  if (!stage) {
    if (!lc.attention) await needsHuman(identifier, `release stage "${rel.stage}" is not in release.stages any more`, cfg);
    return;
  }
  const now = Date.now();
  const next = { ...rel };
  if (rel.phase !== 'monitor') {
    if (!force && rel.checkedAt && now - Date.parse(rel.checkedAt) < RELEASE_POLL_MS) return;
    next.checkedAt = new Date(now).toISOString();
  }

  // A repo with no deploy for this stage (a test suite, docs, tooling): nothing will ever come,
  // so the stage is skipped instead of waiting forever. Checked once per stage, before any deploy.
  if ((next.phase === 'tag' || next.phase === 'deploy') && !next.deploy && next.workflowsChecked !== stage.name) {
    const w = stageDeploys(rel.repo, rel.base ?? 'main', stage);
    if (w !== 'unknown') next.workflowsChecked = stage.name;
    if (w === 'no') {
      next.noDeploy = true;
      upsertLifecycle(identifier, { release: next });
      logEvent(identifier, 'info', `${stage.name}: ${rel.repo} has no workflow that deploys (no "${stage.deployJob}" job, nothing mentions a deploy) — stage skipped`);
      if (lc.attention) await transition(identifier, { attention: null }, cfg);
      await finishReleaseStage(identifier, cfg);
      // The next stage (if any) is looked at now, not a poll later.
      if (getLifecycle(identifier)?.state === 'release-waiting') await pollRelease(identifier, cfg, { force: true, catchUp });
      return;
    }
  }

  if (next.phase === 'tag') {
    const t = findReleaseTag({ repo: rel.repo, mergeSha: rel.mergeSha, since: rel.mergedAt, tagPattern: stage.tagPattern });
    if (!t || t.error) {
      upsertLifecycle(identifier, { release: { ...next, lastError: t?.error ?? null } });
      return;
    }
    Object.assign(next, { tag: t.tag, tagSha: t.sha, tagUrl: t.url, phase: 'deploy', since: t.publishedAt, lastError: null });
    logEvent(identifier, 'info', `released in ${t.tag} (${t.url}) — waiting for the ${stage.name} deploy`);
  }

  if (next.phase === 'deploy') {
    const fromSha = stage.trigger === 'release' ? next.tagSha : next.mergeSha;
    const d = findDeploy({ repo: rel.repo, branch: rel.base ?? 'main', fromSha, since: next.since, stage });
    if (d.status === 'error') {
      upsertLifecycle(identifier, { release: { ...next, lastError: d.reason } });
      return;
    }
    next.lastError = null;
    if (d.status === 'failure') {
      next.deploy = { status: 'failure', sha: d.sha, jobs: d.jobs };
      next.failure = { summary: `the ${stage.name} deploy failed`, findings: d.jobs.filter((j) => j.conclusion !== 'success').map((j) => `${j.name}: ${j.conclusion} — ${j.url}`) };
      await needsHuman(identifier, `the ${stage.name} deploy of ${prRef(rel.prUrl)} failed (${d.jobs.find((j) => j.conclusion !== 'success')?.url ?? d.sha.slice(0, 7)}). \`issue-miner release-fix ${identifier}\` (TUI: b) drafts a revert/fix PR.`, cfg, { state: 'release-failed', release: next });
      return;
    }
    if (d.status === 'running') {
      if (rel.deploy?.status !== 'running') logEvent(identifier, 'info', `deploying to ${stage.name}: ${d.jobs.map((j) => j.url).join(' ')}`);
      next.deploy = { status: 'running', sha: d.sha, jobs: d.jobs };
    }
    if (d.status === 'pending' || d.status === 'running') {
      if (!next.timeoutFlagged && now - Date.parse(next.since) > stage.deployTimeoutMin * 60_000) {
        next.timeoutFlagged = true;
        upsertLifecycle(identifier, { release: next });
        await needsHuman(identifier, `no finished ${stage.name} deploy of ${prRef(rel.prUrl)} after ${stage.deployTimeoutMin} min (job "${stage.deployJob}") — still watching; \`issue-miner advance ${identifier} released\` if it will not deploy`, cfg);
        return;
      }
      upsertLifecycle(identifier, { release: next });
      return;
    }
    // success
    next.deploy = { status: 'success', sha: d.sha, jobs: d.jobs, finishedAt: d.finishedAt };
    next.phase = 'monitor';
    next.checks = [];
    // Catching up (reconcile) on a deploy nobody followed: past its checks window, a
    // regression check now would read the wrong hour of logs. Pass the stage unchecked.
    if (catchUp && pastChecksWindow(d.finishedAt, cfg.release.checksAt, now)) {
      next.checksSkipped = true;
      upsertLifecycle(identifier, { release: next });
      logEvent(identifier, 'info', `deployed to ${stage.name} at ${d.finishedAt.slice(0, 16).replace('T', ' ')} UTC (${d.sha.slice(0, 7)}), past its checks window — checks skipped`);
      if (lc.attention) await transition(identifier, { attention: null }, cfg);
      await finishReleaseStage(identifier, cfg);
      return;
    }
    next.checksTotal = cfg.release.checksAt.length;
    next.nextCheckAt = checkTime(d.finishedAt, cfg.release.checksAt[0] ?? 0);
    logEvent(identifier, 'info', `deployed to ${stage.name} at ${d.finishedAt.slice(11, 16)} UTC (${d.sha.slice(0, 7)}) — checks at +${cfg.release.checksAt.join(', +')} min`);
    if (lc.attention) await transition(identifier, { attention: null }, cfg);
  }

  if (next.phase === 'monitor') {
    if (!cfg.release.checksAt.length) {
      upsertLifecycle(identifier, { release: next });
      await finishReleaseStage(identifier, cfg);
      return;
    }
    if (now < Date.parse(next.nextCheckAt)) {
      upsertLifecycle(identifier, { release: next });
      return;
    }
    clearReleaseCheck(identifier);
    await transition(identifier, { state: 'release-monitoring', release: next }, cfg);
    await followReleaseMonitoring(identifier, cfg);
    return;
  }
  upsertLifecycle(identifier, { release: next });
}

/**
 * A release-monitoring issue with no session running (held by the usage gate or a full slot,
 * or nobody drove it): start its check while the deploy is still inside its checks window,
 * else pass the stage with the remaining checks skipped — a check hours late reads the wrong
 * logs. Returns 'launched' | 'held' | 'skipped' | null (not applicable / running).
 */
export async function followReleaseMonitoring(identifier, cfg) {
  const lc = getLifecycle(identifier);
  if (lc?.state !== 'release-monitoring' || isPaused(identifier)) return null;
  if (listActive().some((a) => a.identifier === identifier)) return null;
  const rel = lc.release ?? {};
  // A check asked by hand (`release-check`) runs whenever it is asked, window or not.
  if (!rel.manualCheck && rel.deploy?.finishedAt && pastChecksWindow(rel.deploy.finishedAt, cfg.release.checksAt)) {
    const done = rel.checks?.length ?? 0;
    const total = cfg.release.checksAt.length;
    upsertLifecycle(identifier, { awaitingSlot: false, release: { ...rel, checksSkipped: true, nextCheckAt: null } });
    logEvent(identifier, 'info', `${rel.stage} check ${Math.min(done + 1, total)}/${total} never ran and the deploy (${rel.deploy.finishedAt.slice(0, 16).replace('T', ' ')} UTC) is past its checks window — ${done ? 'remaining checks' : 'checks'} skipped`);
    if (lc.attention) await transition(identifier, { attention: null }, cfg);
    await finishReleaseStage(identifier, cfg);
    return 'skipped';
  }
  return launchIfSlot(identifier, cfg, 'release') ? 'launched' : 'held';
}

/**
 * The current stage passed its checks: on to the next stage, or released.
 * Returns the { state, release } patch (also applied when `apply`).
 */
export function releaseStagePassed(rel, cfg) {
  const done = { stage: rel.stage, tag: rel.tag ?? null, deploy: rel.deploy, checks: rel.checks, ...(rel.checksSkipped ? { checksSkipped: true } : {}), ...(rel.noDeploy ? { noDeploy: true } : {}) };
  const history = [...(rel.history ?? []), done];
  const ns = nextStage(cfg, rel.stage);
  if (!ns) return { state: 'released', release: { ...rel, history, phase: null, nextCheckAt: null, noDeploy: undefined } };
  return { state: 'release-waiting', release: { ...rel, history, ...enterStage(ns, rel.mergedAt), noDeploy: undefined } };
}

export async function finishReleaseStage(identifier, cfg) {
  const lc = getLifecycle(identifier);
  const patch = releaseStagePassed(lc.release, cfg);
  await transition(identifier, patch, cfg);
  logEvent(identifier, 'info', patch.state === 'released'
    ? (patch.release.history.every((h) => h.noDeploy)
      ? `released: ${patch.release.repo} has no deploy to follow (${patch.release.history.map((h) => h.stage).join(', ')} skipped)`
      : `released: ${patch.release.history.map((h) => `${h.stage}${h.noDeploy ? ' (no deploy workflow, skipped)' : h.checksSkipped ? ' (checks skipped)' : ''}`).join(', ')} deployed${patch.release.history.every((h) => h.checksSkipped || h.noDeploy) ? '' : ' and checked'}`)
    : `${lc.release.stage} done — waiting for the ${patch.release.stage} ${patch.release.phase === 'tag' ? 'release' : 'deploy'}`);
}

/**
 * `issue-miner release-check <ID>`: run a release check of the issue's deploy now, whatever the
 * schedule says. Waiting for its stage's deploy: look for it first (no deploy yet: refused).
 * Already released (e.g. its checks were skipped): re-check the last stage it shipped to.
 * A check asked by hand past the checks window, or after the release, settles the stage alone.
 * Returns { said }.
 */
export async function checkReleaseNow(identifier, cfg) {
  let lc = getLifecycle(identifier);
  if (!lc) throw new Error(`No lifecycle entry for ${identifier}.`);
  if (listActive().some((a) => a.identifier === identifier)) return { said: `${identifier}: a session is running already` };
  const rel = lc.release ?? {};
  if (lc.state === 'released') {
    const last = rel.history?.at(-1);
    if (!last?.deploy) throw new Error(`${identifier}: released with no deploy to check`);
    const release = { ...rel, stage: last.stage, tag: last.tag ?? rel.tag, deploy: last.deploy, phase: 'monitor', checks: [], history: rel.history.slice(0, -1), checksSkipped: undefined, nextCheckAt: null, manualCheck: true };
    clearReleaseCheck(identifier);
    await transition(identifier, { state: 'release-monitoring', release, attention: null }, cfg);
    logEvent(identifier, 'info', `${last.stage} check asked by hand, after the release${last.checksSkipped ? ' (its checks had been skipped)' : ''}`);
  } else if (lc.state === 'release-waiting') {
    upsertLifecycle(identifier, { release: { ...rel, manualCheck: true } });
    if (rel.phase !== 'monitor' || !rel.deploy) await pollRelease(identifier, cfg, { force: true });
    lc = getLifecycle(identifier);
    if (lc.state === 'release-waiting') {
      if (lc.release?.phase !== 'monitor' || !lc.release.deploy) {
        upsertLifecycle(identifier, { release: { ...lc.release, manualCheck: undefined } });
        throw new Error(`${identifier}: not deployed to ${lc.release?.stage ?? 'its next stage'} yet, nothing to check`);
      }
      clearReleaseCheck(identifier);
      await transition(identifier, { state: 'release-monitoring', release: lc.release }, cfg);
    }
    logEvent(identifier, 'info', `${getLifecycle(identifier).release?.stage ?? 'release'} check asked by hand`);
  } else if (lc.state === 'release-monitoring') {
    upsertLifecycle(identifier, { release: { ...rel, manualCheck: true } });
  } else {
    throw new Error(`${identifier} is ${lc.state}: no release to check`);
  }
  lc = getLifecycle(identifier);
  if (lc.state !== 'release-monitoring') return { said: `${identifier}: ${lc.state}` };
  const r = await followReleaseMonitoring(identifier, cfg);
  return { said: `${identifier}: ${lc.release?.stage} check ${r === 'launched' ? 'started' : r === 'held' ? 'queued (no free slot, or plan usage on hold); watch starts it' : 'running'}` };
}
