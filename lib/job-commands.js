import chalk from 'chalk';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { WORKSPACE_ROOT, STATE_DIR } from './config.js';
import { spawnAgentSession, spawnDetached } from './spawner.js';
import { agentForStage, findRepoReviewSkills } from './stages.js';
import { reviewBlocks } from './reviews.js';
import { buildJobReviewPrompt } from './prompt.js';
import { qaBriefPath, readQaBrief, clearQaBrief } from './qa.js';
import { qaAdapter } from './qa-adapter.js';
import { liveCreatedEnvs, reclaimIdleEnv, describeEnvs, deleteFailedEnv } from './qa-envs.js';
import { loadLifecycle } from './lifecycle.js';
import { logEvent } from './events.js';
import { notify } from './notifier.js';
import {
  FINISHED, newJobId, fetchPr, getJob, updateJob, listJobs, jobReviewPath,
  ensurePrWorktree, removePrWorktree, isStale, describeResult, reapStaleJobs, vanishedReason, failJob, commentStatus,
} from './jobs.js';

/**
 * CLI side of one-off PR jobs (see lib/jobs.js):
 *
 *   issue-miner review <pr> [--wait] [--reply-to <session>] [--comment]
 *   issue-miner qa <pr>     [--wait] [--reply-to <session>] [adapter flags, e.g. --note "<what to test>"]
 *   issue-miner jobs [<job-id>]
 *
 * --wait       block until the job ends, print the result, exit 0 (finished) / 1 (failed).
 *              Meant for a Claude session running it as a background command: it is
 *              woken with the result when the command exits.
 * --reply-to   when the job ends, send the result to that Claude Code session with
 *              SendMessage (cross-session messaging), via a tiny headless claude run.
 *
 * Other flags belong to the QA adapter (qaAdapter.job.parseOptions), e.g. the
 * --create-env of adapters that create envs: an env created for a job is left running,
 * and the result says how to delete it.
 */

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? null : (args[i + 1] ?? null);
}

function positional(args) {
  const valued = new Set(['--reply-to', '--env', '--alias', '--market', '--note', '--preset']);
  return args.find((a, i) => !a.startsWith('-') && !valued.has(args[i - 1])) ?? null;
}

function requesterOptions(args) {
  return { wait: args.includes('--wait'), replyTo: flag(args, '--reply-to') };
}

function launchJobSession(job, stage, prompt, cfg, { cwd = WORKSPACE_ROOT } = {}) {
  const agent = agentForStage(cfg, stage);
  const info = spawnAgentSession({
    cwd,
    prompt,
    terminalApp: 'headless', // jobs always run unattended, whatever terminalApp issues use
    agent,
    identifier: job.id,
  });
  logEvent(job.id, 'launch', `${job.kind} job for ${job.pr.repo}#${job.pr.number}: ${stage} session started (${agent.name ? `${agent.name}, ` : ''}pid ${info.pid})`, { stage, agent: agent.name ?? null, logPath: info.logPath });
  return updateJob(job.id, { pid: info.pid, logPath: info.logPath });
}

function announce(job, opts) {
  console.log(`${chalk.green('▶')} ${chalk.bold(job.id)}  ${job.kind} of ${job.pr.url}`);
  console.log(chalk.dim(`  follow: issue-miner logs ${job.id} -f   ·   result: issue-miner jobs ${job.id}`));
  if (opts.replyTo) console.log(chalk.dim(`  the result will be sent to session "${opts.replyTo}"`));
}

export async function cmdReview(args, cfg) {
  const ref = positional(args);
  if (!ref) throw new Error('Usage: issue-miner review <PR url | owner/repo#N | repo#N> [--wait] [--reply-to <session>] [--comment]');
  const opts = { ...requesterOptions(args), comment: args.includes('--comment') };
  await reapStaleJobs();
  const pr = fetchPr(ref);
  const id = newJobId('review', pr);
  let job = updateJob(id, { id, kind: 'review', phase: 'reviewing', state: 'running', pr, options: opts, createdAt: new Date().toISOString() });

  let workdir = null;
  try {
    const wt = ensurePrWorktree(job, cfg.worktrees);
    job = updateJob(id, { worktree: wt });
    workdir = wt.worktreePath;
  } catch (err) {
    logEvent(id, 'info', `no local worktree (${err.message}) — reviewing from gh pr diff`);
  }
  // In the PR's checkout, so the repo's CLAUDE.md, skills and reviewer agents load.
  const reviewSkills = workdir ? findRepoReviewSkills(workdir) : [];
  job = launchJobSession(job, 'reviewing', buildJobReviewPrompt(pr, { workdir, comment: opts.comment, reviewPath: jobReviewPath(id), reviewSkills, reviewRules: cfg.review }), cfg, { cwd: workdir ?? WORKSPACE_ROOT });
  announce(job, opts);
  if (opts.wait) await waitForJob(id);
}

export async function cmdQaJob(args, cfg) {
  const job = qaAdapter.job;
  if (!job) throw new Error(`the QA adapter "${qaAdapter.name}" does not support one-off \`qa <pr>\` jobs`);
  const ref = positional(args);
  if (!ref) throw new Error(`Usage: issue-miner qa <PR url | owner/repo#N | repo#N> [--wait] [--reply-to <session>] [--comment] ${job.usage ?? ''}`.trim());
  const opts = { ...requesterOptions(args), ...job.parseOptions(args, cfg, flag), comment: args.includes('--comment') };
  await reapStaleJobs();
  const pr = fetchPr(ref);
  const id = newJobId('qa', pr);
  let created = updateJob(id, { id, kind: 'qa', phase: 'qa-briefing', state: 'running', pr, options: opts, createdAt: new Date().toISOString() });
  clearQaBrief(id);
  created = launchJobSession(created, 'qa-briefing', job.briefPrompt(pr, {
    ...opts, qaBriefPath: qaBriefPath(id), envName: jobEnvName(pr),
  }, cfg), cfg);
  announce(created, opts);
  if (opts.wait) await waitForJob(id);
}

/** `on-exit` for a job id: the review or briefing session ended. */
export async function onJobExit(id, rc, cfg) {
  const job = getJob(id);
  if (!job || FINISHED.has(job.state)) return;
  if (rc !== 0) {
    await finishJob(job, 'failed', { reason: `the ${job.phase} session exited with code ${rc} — \`issue-miner logs ${id}\`` }, cfg);
    return;
  }

  if (job.kind === 'review') {
    let review = null;
    try { review = JSON.parse(readFileSync(jobReviewPath(id), 'utf8')); } catch { /* handled below */ }
    if (!review) {
      await finishJob(job, 'failed', { reason: 'the review session wrote no findings file' }, cfg);
      return;
    }
    await finishJob(job, 'done', {
      verdict: reviewBlocks(review) ? 'CHANGES NEEDED' : 'CLEAN',
      severity: review.severity ?? null,
      summary: review.summary ?? '',
      issues: Array.isArray(review.issues) ? review.issues : [],
      posted: Boolean(review.posted),
    }, cfg);
    return;
  }

  // qa: the briefing ended → start the QA run, or finish as skipped / failed.
  const check = qaAdapter.job.validateBrief(readQaBrief(id));
  clearQaBrief(id);
  if (check.ok && check.provision) {
    await startJobProvision(job, check, cfg);
    return;
  }
  if (!check.ok) {
    await finishJob(job, check.skip ? 'done' : 'failed', { verdict: check.skip ? 'SKIPPED' : 'NOT RUN', reason: check.reason }, cfg);
    return;
  }
  const args = check.args ?? [];
  const run = qaAdapter.launchRun(id, { args, brief: check.brief }, cfg, { issue: job.pr.linearId, startDeps: Boolean(job.options?.startDeps), prUrl: job.pr.url, branch: job.pr.headRefName });
  updateJob(id, { phase: 'qa-running', qa: { pid: run.pid, logPath: run.logPath, args, deps: run.deps, startedAt: new Date().toISOString() } });
  if (run.depsSummary) logEvent(id, 'deps', run.depsSummary, { stage: 'qa-running' });
  logEvent(id, 'launch', `E2E QA run started${args.length ? ` (${args.join(' ')})` : ''} — \`issue-miner logs ${id} --qa\``, { stage: 'qa-running', logPath: run.logPath });
}

/** QA env name for a job: the Linear id ("eng-829"), else "<repo>-<number>". */
export function jobEnvName(pr) {
  if (pr.linearId) return pr.linearId.toLowerCase();
  return `${pr.repo.split('/').pop()}-${pr.number}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

/**
 * The briefing found no env to test on and wrote a provision brief: the adapter
 * creates the env (detached), then `qa-provisioned` runs QA on it. Off with
 * --no-create-env / qa.provisionEnv.
 */
async function startJobProvision(job, check, cfg) {
  const notRun = (reason) => finishJob(job, 'failed', { verdict: 'NOT RUN', reason }, cfg);
  if (!job.options?.createEnv || !qaAdapter.supportsEnvs) {
    await finishJob(job, 'done', { verdict: 'SKIPPED', reason: qaAdapter.job.noEnvReason ?? 'the PR has no env to test on and env creation is off' }, cfg);
    return;
  }
  if (!job.pr.headRefName) {
    await notRun('cannot tell the PR head branch to deploy');
    return;
  }
  {
    const pre = qaAdapter.job.preflight?.(cfg) ?? { ok: true, problems: [] };
    if (!pre.ok) {
      await notRun(`missing before creating a QA env: ${pre.problems.join('; ')}`);
      return;
    }
  }
  const live = reclaimIdleEnv(liveCreatedEnvs(job.id), job.id, cfg);
  if (live.length >= cfg.qa.maxEnvs) {
    await notRun(`QA env cap reached (${live.length}/${cfg.qa.maxEnvs}: ${describeEnvs(live)}); none is idle to reclaim — delete one or raise qa.maxEnvs`);
    return;
  }

  const name = jobEnvName(job.pr);
  const provision = { ...check.provision, preset: job.options.preset ?? check.provision.preset };
  // An env with that name already there (e.g. the issue's own) is reused, not ours to delete.
  const created = qaAdapter.envExists(qaAdapter.envRef(name)) !== true;
  const run = qaAdapter.launchProvision(job.id, { provision }, { repo: job.pr.repo, branch: job.pr.headRefName, name }, cfg);
  updateJob(job.id, {
    phase: 'qa-provisioning',
    qaEnv: { name: run.name, ns: run.ns, created, deleteHint: qaAdapter.envDeleteHint?.({ name: run.name, ns: run.ns }) ?? null, pid: run.pid, repo: job.pr.repo, branch: job.pr.headRefName, logPath: run.logPath, startedAt: new Date().toISOString() },
    qaPending: { args: check.args, brief: check.brief },
  });
  logEvent(job.id, 'launch', `${created ? 'creating' : 'reusing'} QA env ${run.ns}${run.description ? ` (${run.description})` : ''} — \`issue-miner logs ${job.id} --qa\``, { stage: 'qa-provisioning', logPath: run.logPath });
}

/** `qa-provisioned` for a job id: the env is ready (rc 0), failed or timed out. */
export async function onJobQaProvisioned(id, rc, cfg) {
  const job = getJob(id);
  if (!job || FINISHED.has(job.state) || job.phase !== 'qa-provisioning') return;
  const env = job.qaEnv ?? {};
  const notRun = (reason) => finishJob(job, 'failed', { verdict: 'NOT RUN', reason: `${reason} — \`issue-miner logs ${id} --qa\`` }, cfg);
  if (rc !== 0) {
    const logText = env.logPath && existsSync(env.logPath) ? readFileSync(env.logPath, 'utf8') : '';
    await notRun(qaAdapter.provisionFailureReason(env, rc, logText, cfg));
    deleteFailedEnv(id, env, { job: true });
    return;
  }
  const ready = await qaAdapter.waitEnvReady(env, cfg, (msg) => logEvent(id, 'info', msg), {
    brief: job.qaPending?.brief ?? '', prUrl: job.pr.url ?? null, ours: Boolean(env.created),
    deps: (msg) => logEvent(id, 'deps', msg, { stage: 'qa-provisioning' }),
  });
  if (!ready.ok) {
    await notRun(ready.reason);
    return;
  }
  if (getJob(id)?.phase !== 'qa-provisioning') return;
  const hosts = ready.hosts ?? [];
  logEvent(id, 'info', `QA env ${env.ns} ready${hosts.length ? ` (${hosts.join(', ')} reachable)` : ''}`);
  const pending = job.qaPending ?? { args: [], brief: '' };
  const args = qaAdapter.envRunArgs(env, pending.args);
  const run = qaAdapter.launchRun(id, { args, brief: pending.brief }, cfg, { issue: job.pr.linearId, prUrl: job.pr.url, branch: env.branch });
  updateJob(id, { phase: 'qa-running', qaPending: null, qa: { pid: run.pid, logPath: run.logPath, args, startedAt: new Date().toISOString() } });
  logEvent(id, 'launch', `E2E QA run started (${args.join(' ')}) — \`issue-miner logs ${id} --qa\``, { stage: 'qa-running', logPath: run.logPath });
}

/** `qa-done` for a job id: the QA run ended. */
export async function onJobQaDone(id, rc, logPath, cfg) {
  const job = getJob(id);
  if (!job || FINISHED.has(job.state)) return;
  const result = qaAdapter.parseLog(logPath, rc);
  const failed = result.verdict === 'ERROR';
  // The adapter's follow-ups; the result goes on the PR only when the job asked (--comment).
  const duties = qaAdapter.reportDuties(result, { comment: Boolean(job.options?.comment) }, cfg);
  const specPrSession = duties ? launchJobSpecPr(job, result, duties, cfg) : null;
  // BLOCKED (the environment stopped the run) never goes on the PR: say why, and what to do.
  const blocked = result.verdict === 'BLOCKED'
    ? `${result.blockedReason ?? 'the environment stopped the run'} — not posted on the PR; fix the env, then re-run \`issue-miner qa ${job.pr.url}\``
    : null;
  if (blocked) logEvent(id, 'attention', `E2E QA BLOCKED: ${blocked}`);
  await finishJob(job, failed ? 'failed' : 'done', {
    verdict: result.verdict,
    reason: failed ? `the QA run ended without a verdict (exit ${result.exitCode}) — \`issue-miner logs ${id} --qa\`` : blocked,
    ...(result.agentVerdict ? { agentVerdict: result.agentVerdict } : {}),
    ...(duties?.comment ? { commentSession: specPrSession } : {}),
    report: result.report,
    runDir: result.runDir,
    logPath: result.logPath,
    specPrSession,
  }, cfg);
}

/**
 * `issue-miner qa-comment <job-id>`: post a finished QA job's result on its PR afterwards
 * (a job started without --comment). Same report session as --comment, comment duty only.
 */
export async function cmdQaComment(args, cfg) {
  const id = positional(args);
  if (!id) throw new Error('Usage: issue-miner qa-comment <job-id> [--force]');
  const job = getJob(id);
  if (!job || job.kind !== 'qa') throw new Error(`${id}: no such QA job`);
  if (!FINISHED.has(job.state) || !job.result?.runDir) throw new Error(`${id}: not finished with a QA run (${job.state}/${job.phase})`);
  // The run's own post (--comment), or an earlier qa-comment, is on its way or done: a second
  // one would duplicate it. Only a failed post is redone without --force.
  const posting = commentStatus(job);
  if (posting && posting.state !== 'failed' && !args.includes('--force')) {
    throw new Error(`${id}: its result is ${posting.state === 'posted' ? `already posted${posting.url ? ` (${posting.url})` : ''}` : `being posted now (\`issue-miner logs ${posting.session}\`)`} — --force posts it again`);
  }
  const result = { ...job.result, specFiles: 0 };
  const duties = qaAdapter.reportDuties(result, { comment: true }, cfg);
  if (!duties) throw new Error(`${id}: verdict ${job.result.verdict} is not one the adapter posts`);
  const sessionId = launchJobSpecPr(job, result, { ...duties, specPr: false }, cfg, '-comment');
  updateJob(id, { commentSession: sessionId, commentStartedAt: new Date().toISOString() });
  console.log(`Posting the ${job.result.verdict} result on ${job.pr.url} — \`issue-miner logs ${sessionId}\``);
}

/** The adapter's follow-up for a job's run (e.g. opening a spec PR): a headless session; returns its id. */
function launchJobSpecPr(job, result, duties, cfg, suffix = '-spec-pr') {
  const sessionId = `${job.id}${suffix}`;
  const prompt = qaAdapter.reportPrompt({ identifier: job.pr.linearId, title: job.pr.title }, {
    ...duties, prUrl: job.pr.url, verdict: result.verdict, runDir: result.runDir, logPath: result.logPath,
    skillPath: qaAdapter.reportSkillPath?.(cfg),
  });
  const agent = agentForStage(cfg, 'qa-reporting');
  const info = spawnAgentSession({
    cwd: WORKSPACE_ROOT, prompt, terminalApp: 'headless',
    agent,
    identifier: sessionId,
  });
  logEvent(job.id, 'launch', `${qaAdapter.describeReport(duties, result, job.pr.url)} — \`issue-miner logs ${sessionId}\``, { stage: 'qa-reporting', agent: agent.name ?? null, logPath: info?.logPath });
  return sessionId;
}

async function finishJob(job, state, result, cfg) {
  const done = updateJob(job.id, { state, phase: 'finished', result, finishedAt: new Date().toISOString() });
  const text = describeResult(done);
  logEvent(job.id, state === 'failed' ? 'error' : 'info', text.split('\n')[0]);
  notify({ title: `issue-miner: ${job.kind} ${job.pr.repo}#${job.pr.number}`, message: text.split('\n')[0] });
  if (job.kind === 'review') {
    const res = removePrWorktree(job);
    if (!res.ok) logEvent(job.id, 'info', `worktree kept: ${res.reason}`);
  }
  if (job.options?.replyTo) sendReply(done, cfg);
}

/**
 * Deliver the result to the requesting Claude Code session. Only a Claude
 * session can call SendMessage, so a minimal headless run does it, allowed
 * nothing but the messaging tools.
 */
function sendReply(job, cfg) {
  const to = job.options.replyTo;
  const prompt = [
    `Send exactly one message with the SendMessage tool, then stop. Do nothing else.`,
    `Recipient session: ${to}`,
    `If ListAgents shows no session with that name, stop without sending.`,
    `Message (send verbatim, between the markers, without them):`,
    `<<<`,
    `[issue-miner] ${describeResult(job)}`,
    `>>>`,
  ].join('\n');
  const logsDir = resolve(STATE_DIR, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const logPath = resolve(logsDir, `${job.id}-reply.txt`);
  const bin = cfg.jobs.replyBin;
  const args = ['-p', prompt, '--model', cfg.jobs.replyModel, '--allowedTools', 'SendMessage,ListAgents,ToolSearch', '--max-budget-usd', '0.5'];
  spawnDetached('log="$1"; shift; "$@" >"$log" 2>&1', [logPath, bin, ...args], { cwd: WORKSPACE_ROOT });
  updateJob(job.id, { reply: { to, logPath, at: new Date().toISOString() } });
  logEvent(job.id, 'info', `sending the result to session "${to}"`);
}

/** Poll until the job finishes; print the result. Exit code 0 = finished, 1 = failed. */
export async function waitForJob(id, { pollMs = 5000 } = {}) {
  console.log(chalk.dim(`  waiting for ${id}…`));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let job = getJob(id);
  while (job && !FINISHED.has(job.state)) {
    if (isStale(job)) {
      await sleep(3000); // on-exit may be finishing right now
      job = getJob(id);
      if (!FINISHED.has(job.state)) {
        job = failJob(id, vanishedReason(job));
      }
    } else {
      await sleep(pollMs);
      job = getJob(id);
    }
  }
  if (!job) throw new Error(`job ${id} disappeared`);
  console.log(describeResult(job, { maxChars: 20000 }));
  process.exitCode = job.state === 'failed' ? 1 : 0;
  return job;
}

export async function cmdJobs(args) {
  await reapStaleJobs();
  const id = args.find((a) => !a.startsWith('-'));
  if (id) {
    const job = getJob(id);
    if (!job) throw new Error(`no job ${id}`);
    if (!FINISHED.has(job.state)) {
      console.log(`${job.id}: ${job.phase}${isStale(job) ? chalk.red(' (process gone)') : ''} — ${job.pr.url}`);
      return;
    }
    console.log(describeResult(job, { maxChars: 20000 }));
    return;
  }
  const jobs = listJobs().slice(-30);
  if (!jobs.length) {
    console.log(chalk.dim('No jobs yet. Start one with `issue-miner review <pr>` or `issue-miner qa <pr>`.'));
    return;
  }
  for (const j of jobs) {
    const status = FINISHED.has(j.state)
      ? (j.state === 'failed' ? chalk.red('failed') : (j.result?.verdict === 'BLOCKED' ? chalk.red : chalk.green)(j.result?.verdict ?? 'done')) + commentTag(j)
      : chalk.cyan(j.phase) + (isStale(j) ? chalk.red(' (process gone)') : '');
    console.log(`${j.createdAt.slice(0, 16).replace('T', ' ')}  ${j.id.padEnd(42)} ${status}  ${j.pr.repo}#${j.pr.number} ${chalk.dim(j.pr.title ?? '')}`);
  }
}

/** " · comment pending|posted|failed" for the jobs list. */
function commentTag(job) {
  const c = commentStatus(job);
  return c ? chalk.dim(` · comment ${c.state}`) : '';
}

export function jobQaLogPaths(id) {
  const job = getJob(id);
  return [...new Set([job?.qaEnv?.logPath, job?.qa?.logPath])].filter((p) => p && existsSync(p));
}
