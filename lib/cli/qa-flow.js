import chalk from 'chalk';
import { WORKSPACE_ROOT } from '../config.js';
import { isPaused } from '../active.js';
import { clearReview } from '../reviews.js';
import { lowValueBrief, qaLabelOverride, lowValueComment } from '../qa-value.js';
import { spawnAgentSession } from '../spawner.js';
import { agentForStage } from '../stages.js';
import { transition } from '../linear-sync.js';
import { blockedBrief, readQaBrief, readQaResult, validateBriefText } from '../qa.js';
import { qaAdapter } from '../qa-adapter.js';
import { logEvent } from '../events.js';
import { liveCreatedEnvs, reclaimIdleEnv, describeEnvs } from '../qa-envs.js';
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { tmpdir } from 'node:os';
import { prRef } from '../links.js';
import { getLifecycle } from '../lifecycle.js';
import { findPrForIssue, gh, markPrReady } from '../gh.js';
import { launchIfSlot } from './flow.js';

/**
 * qa-briefing done: the QA adapter reads the brief and picks the target
 * (lib/qa-adapter.js); start the run, or the env creation first.
 * Returns the lifecycle patch, with `state` = the next state.
 */
export function startQa(identifier, lc, cfg) {
  const now = new Date().toISOString();
  const notRun = (reason, skip = false) => {
    logEvent(identifier, 'info', `QA ${skip ? 'skipped' : 'not run'}: ${reason}`);
    // Nothing for E2E QA to test (CI, docs, types…): the draft is ready as it is (after the final review).
    const final = skip && finalReviewApplies({ ...lc, identifier }, cfg);
    if (skip && !final) readyAfterQa(identifier, lc.prUrl, cfg, 'nothing for E2E QA to test');
    if (final) clearReview(identifier);
    return {
      state: final ? 'final-reviewing' : 'pr-open',
      ...(final ? { finalRound: 0, lastReview: null, reviewRetry: null, readyWhy: 'nothing for E2E QA to test' } : {}),
      qa: { verdict: skip ? 'SKIPPED' : 'NOT RUN', reason },
      ...(skip ? {} : { attention: `E2E QA could not start: ${reason}.` }),
    };
  };

  const rawBrief = readQaBrief(identifier);
  // The briefing found a precondition the test env will not meet: stop before creating any env.
  const blocked = blockedBrief(rawBrief);
  if (blocked) {
    logEvent(identifier, 'attention', `E2E QA blocked before any env was created: ${blocked.reason}. Provide it, then \`issue-miner advance ${identifier} qa-briefing\``);
    return {
      state: 'pr-open',
      qa: { verdict: 'BLOCKED', beforeRun: true, reason: blocked.reason, needs: blocked.needs },
      attention: `E2E QA blocked before any env was created: ${blocked.reason}. Provide it, then \`issue-miner advance ${identifier} qa-briefing\`.`,
    };
  }
  // The briefing judged E2E QA not worth it (lib/qa-value.js).
  const lv = lowValueBrief(rawBrief);
  if (lv) {
    if (cfg.qa.lowValueSkip === false || qaLabelOverride(lc.labels) === 'required' || lc.qaRound) {
      return notRun(`the briefing judged QA not worth it, but QA is required here: ${lv.reason}`);
    }
    logEvent(identifier, 'info', `QA skipped, not worth an E2E run: ${lv.reason}${lv.releaseNote ? ` · watched after the deploy: ${lv.releaseNote}` : ''}`);
    const final = finalReviewApplies({ ...lc, identifier }, cfg);
    if (!final) readyAfterQa(identifier, lc.prUrl, cfg, 'E2E QA judged not worth it');
    else clearReview(identifier);
    if (lc.prUrl && cfg.qa.report?.enabled) {
      const body = resolvePath(tmpdir(), `issue-miner-${identifier}-qa-skip.md`);
      writeFileSync(body, lowValueComment(identifier, lv));
      const res = gh(['pr', 'comment', lc.prUrl, '--body-file', body]);
      logEvent(identifier, res.status === 0 ? 'info' : 'error', res.status === 0 ? `posted the QA skip reason on ${prRef(lc.prUrl)}` : `could not comment on ${lc.prUrl}: ${(res.stderr || '').trim().slice(0, 200)}`);
    }
    return {
      state: final ? 'final-reviewing' : 'pr-open',
      ...(final ? { finalRound: 0, lastReview: null, reviewRetry: null, readyWhy: 'E2E QA judged not worth it' } : {}),
      qa: { verdict: 'SKIPPED', lowValue: true, reason: `not worth an E2E run: ${lv.reason}`, checks: lv.checks },
      ...(lv.releaseNote ? { releaseNotes: [...(lc.releaseNotes ?? []), lv.releaseNote] } : {}),
    };
  }
  let target;
  try {
    const text = validateBriefText(rawBrief);
    if (!text.ok) return notRun(text.reason, text.skip);
    target = qaAdapter.planRun({ identifier, lc, rawBrief, brief: text, cfg });
  } catch (err) {
    return notRun(err.message);
  }
  if (target.kind === 'skip' || target.kind === 'notRun') return notRun(target.reason, target.kind === 'skip');
  // planRun can take minutes (resolving the target): start nothing if the issue moved on
  // or another session took over meanwhile.
  const fresh = getLifecycle(identifier);
  if (fresh?.state !== lc.state || fresh?.session?.run !== lc.session?.run) {
    return { abort: `the issue moved to ${fresh?.state ?? '?'} while QA was being prepared` };
  }

  if (target.kind === 'provision') {
    if (!qaAdapter.supportsEnvs) return notRun(`the QA adapter "${qaAdapter.name}" cannot create envs`);
    const gate = provisionGate(identifier, lc, cfg);
    if (!gate.ok) return notRun(gate.reason);
    const run = qaAdapter.launchProvision(identifier, { provision: target.provision }, { repo: target.repo, branch: target.branch }, cfg);
    logEvent(identifier, 'launch', `creating QA env ${run.ns}${run.description ? ` (${run.description})` : ''} — \`issue-miner logs ${identifier} --qa\``, { stage: 'qa-provisioning', logPath: run.logPath });
    return {
      state: 'qa-provisioning',
      qaEnv: { name: run.name, ns: run.ns, created: true, repo: target.repo, branch: target.branch, projects: run.projects ?? null, logPath: run.logPath, startedAt: now },
      qaPending: { args: target.pendingArgs ?? [], brief: target.brief },
      qa: { verdict: 'PROVISIONING', logPath: run.logPath, pid: run.pid ?? null, startedAt: now },
    };
  }

  const run = qaAdapter.launchRun(identifier, { args: target.args, brief: target.brief }, cfg, { prUrl: lc.prUrl, branch: lc.branch });
  console.log(chalk.cyan(`[on-exit] ${identifier}: QA run started on ${target.label} (pid ${run.pid}, log ${run.logPath})`));
  logEvent(identifier, 'launch', `E2E QA run started on ${target.label}${target.args?.length ? ` (${target.args.join(' ')})` : ''} — \`issue-miner logs ${identifier} --qa\``, { stage: 'qa-running', logPath: run.logPath });
  if (run.depsSummary) logEvent(identifier, 'deps', run.depsSummary, { stage: 'qa-running' });
  return {
    state: 'qa-running',
    qa: { verdict: 'RUNNING', target: target.label, logPath: run.logPath, pid: run.pid ?? null, startedAt: now },
    qaLast: { mode: target.mode, args: target.args ?? [], brief: target.brief },
  };
}

/**
 * qa-fixing done on an env we created: wait for the push to redeploy it (or
 * redeploy it), then re-run QA with the same brief plus the failed report.
 * Null when the env is gone or the PR head is unknown → fresh briefing.
 */
export function redeployQa(identifier, lc, cfg) {
  const env = lc.qaEnv;
  if (qaAdapter.envExists(env) === false) return null;
  const pr = lc.prUrl ? gh(['pr', 'view', lc.prUrl, '--json', 'headRefOid,headRefName']) : null;
  let head = null;
  try { head = pr?.status === 0 ? JSON.parse(pr.stdout) : null; } catch { head = null; }
  if (!head?.headRefOid) return null;
  const now = new Date().toISOString();
  const run = qaAdapter.launchProvision(identifier, {}, { repo: env.repo, branch: head.headRefName ?? env.branch, sha: head.headRefOid, update: true, name: env.name }, cfg);
  const report = readQaResult(identifier)?.report;
  const brief = [
    lc.qaLast.brief,
    report ? `\n\nRe-run after fixes (commit ${head.headRefOid.slice(0, 9)}). Verify the failures of the previous run are gone, then the scenarios above. Previous report:\n${report.slice(0, 4000)}` : '',
  ].join('');
  const args = qaAdapter.redeployArgs(lc.qaLast.args);
  logEvent(identifier, 'launch', `redeploying QA env ${env.ns} on ${head.headRefOid.slice(0, 9)} — \`issue-miner logs ${identifier} --qa\``, { stage: 'qa-provisioning', logPath: run.logPath });
  return {
    qaEnv: { ...env, branch: head.headRefName ?? env.branch, logPath: run.logPath, startedAt: now, redeploying: true },
    qaPending: { args, brief },
    qa: { verdict: 'PROVISIONING', logPath: run.logPath, pid: run.pid ?? null, startedAt: now },
  };
}

/**
 * May this issue get a QA env created for it? Needs provisionEnv on, a free
 * slot under qa.maxEnvs (envs share a small node pool) and a known PR repo/branch.
 */
export function provisionGate(identifier, lc, cfg) {
  if (!cfg.qa.provisionEnv) return { ok: false, reason: 'the PR has no QA env and qa.provisionEnv is off' };
  // Envs we created that still exist (issues' and jobs'); at the cap, an idle one
  // (QA finished, issue waiting on a person) makes room when qa.reclaimIdleEnvs is on.
  const live = reclaimIdleEnv(liveCreatedEnvs(identifier), identifier, cfg);
  if (live.length >= cfg.qa.maxEnvs) {
    return { ok: false, reason: `QA env cap reached (${live.length}/${cfg.qa.maxEnvs}: ${describeEnvs(live)}); none is idle to reclaim — raise qa.maxEnvs or delete one` };
  }
  const repo = lc.prUrl?.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
  const branch = lc.branch ?? findPrForIssue(identifier)?.branch;
  if (!repo || !branch) return { ok: false, reason: 'cannot tell the PR repo/branch to deploy' };
  return { ok: true, repo, branch };
}

/** A draft PR (qa.draftUntilPass) becomes ready for review once QA passed or does not apply. */
export function readyAfterQa(identifier, prUrl, cfg, why) {
  if (!prUrl || !cfg.qa?.draftUntilPass) return;
  const res = markPrReady(prUrl);
  logEvent(identifier, res.ok ? 'info' : 'error', res.ok
    ? `PR marked ready for review (${why}): ${prUrl}`
    : `could not mark ${prUrl} ready for review: ${res.out} — \`gh pr ready ${prUrl}\``);
}

/** Whether the PR gets a final review before it is handed over (review.final, an open PR). */
export function finalReviewApplies(lc, cfg) {
  return cfg.review?.final !== false && Boolean(lc?.prUrl) && !isPaused(lc.identifier ?? '');
}

/** QA is over and fine: hand the PR over through the final review, or straight away. */
export async function handOver(identifier, lc, cfg, patch, why) {
  if (finalReviewApplies({ ...lc, identifier }, cfg)) {
    clearReview(identifier);
    await transition(identifier, { ...patch, state: 'final-reviewing', finalRound: 0, lastReview: null, reviewRetry: null, readyWhy: why }, cfg);
    launchIfSlot(identifier, cfg, 'qa-done');
    return;
  }
  readyAfterQa(identifier, lc.prUrl, cfg, why);
  await transition(identifier, { ...patch, state: 'pr-open' }, cfg);
}

/** qa.report (and the adapter's own follow-ups): a short headless session reports the result. */
export function launchQaReport(identifier, lc, result, duties, cfg) {
  const prompt = qaAdapter.reportPrompt({ identifier, title: lc.title }, {
    ...duties, prUrl: lc.prUrl, verdict: result.verdict, runDir: result.runDir, logPath: result.logPath,
    skillPath: qaAdapter.reportSkillPath?.(cfg),
  });
  const info = spawnAgentSession({
    cwd: WORKSPACE_ROOT, prompt, terminalApp: 'headless',
    agent: agentForStage(cfg, 'qa-reporting'),
    identifier: `${identifier}-qa-report`,
  });
  logEvent(identifier, 'launch', `${qaAdapter.describeReport(duties, result, lc.prUrl)} — \`issue-miner logs ${identifier}-qa-report\``, { stage: 'qa-reporting', logPath: info?.logPath });
}

/** Start the QA stage after a PR exists, or skip straight to pr-open when QA is off. */
export function afterPrOpened(cfg) {
  return cfg.qa.enabled ? 'qa-briefing' : 'pr-open';
}
