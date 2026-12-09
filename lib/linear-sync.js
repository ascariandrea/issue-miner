import { makeClient, networkCause, withNetworkRetry } from './linear.js';
import { getLifecycle, upsertLifecycle } from './lifecycle.js';
import { readPlan } from './plans.js';
import { logEvent } from './events.js';

/**
 * Lifecycle transitions mirrored to Linear:
 *   - the issue's workflow state follows `linearSync.stateMap` (lifecycle state → Linear state name)
 *   - one "status" comment per issue, edited in place on every transition
 *     (never a new comment per stage, so the issue thread stays readable)
 *
 * Linear failures never block the lifecycle: they are logged and skipped.
 */

const STAGE_LABEL = {
  triaging: 'Checking whether it is already done',
  planning: 'Planning',
  'awaiting-approval': 'Plan ready — waiting for approval',
  coding: 'Implementing',
  reviewing: 'Self-review',
  fixing: 'Fixing self-review findings',
  'opening-pr': 'Opening PR',
  'qa-briefing': 'Preparing E2E QA',
  'qa-provisioning': 'Creating the QA environment',
  'qa-running': 'E2E QA running',
  'qa-fixing': 'Fixing E2E QA failures',
  'pr-open': 'PR open — waiting for human review / merge',
  'pr-fixing': 'Addressing PR review comments',
  'final-reviewing': 'Final review of the PR before handing it over',
  'final-fixing': 'Fixing what the final review found',
  'pr-rebasing': 'Rebasing the PR on its base branch (conflicts)',
  merged: 'Merged',
  'release-waiting': 'Merged — following it through the deploys',
  'release-monitoring': 'Deployed — checking for regressions',
  released: 'Released and checked',
  'release-failed': 'Regression after the deploy — needs a human',
  'release-fixing': 'Drafting a revert / fix PR',
  closed: 'PR closed without merging',
  done: 'Already done — verified and closed',
  aborted: 'Aborted — canceled on Linear',
  'on-hold': 'On hold — needs a human',
  failed: 'Stopped — needs a human',
};

const teamStates = new Map(); // team id → Map(lowercased state name → state id)

/** Update the lifecycle entry and, on a state change, mirror it to Linear. */
export async function transition(identifier, patch, cfg) {
  const prev = getLifecycle(identifier);
  const next = upsertLifecycle(identifier, patch);
  const stateChanged = patch.state && patch.state !== prev?.state;
  if (stateChanged) logEvent(identifier, 'state', `${prev?.state ?? 'new'} → ${patch.state}`, { from: prev?.state ?? null, to: patch.state });
  if (patch.attention && patch.attention !== prev?.attention) logEvent(identifier, 'attention', patch.attention);
  if (patch.prUrl && patch.prUrl !== prev?.prUrl) logEvent(identifier, 'info', `PR opened: ${patch.prUrl}`, { prUrl: patch.prUrl });
  if (cfg?.linearSync?.enabled && (stateChanged || patch.attention !== undefined)) {
    try {
      await withNetworkRetry(() => syncLinear(identifier, next, cfg));
    } catch (err) {
      const cause = networkCause(err);
      const msg = `${err.message}${cause ? ` (${cause}, after retries)` : ''}`;
      console.error(`[linear-sync] ${identifier}: ${msg}`);
      logEvent(identifier, 'error', `Linear sync failed: ${msg}`);
    }
  }
  return next;
}

/**
 * The issue is already finished on Linear: a completed / canceled state, or one of
 * blockers.doneStateNames (e.g. "To Release", set when the PR merges). Moving it from there
 * would undo what Linear's GitHub integration or a person did.
 */
export function linearAhead(current, cfg, target = null) {
  if (!current) return false;
  // Forward to a completed state (e.g. To Release → Done once released) is never "back".
  if (target?.type === 'completed' && current.type !== 'completed' && current.type !== 'canceled') return false;
  if (current.type === 'completed' || current.type === 'canceled') return true;
  const done = (cfg.blockers?.doneStateNames ?? ['To Release']).map((n) => n.toLowerCase());
  return done.includes(String(current.name ?? '').toLowerCase());
}

async function syncLinear(identifier, lc, cfg) {
  const client = makeClient(cfg.apiKey);
  // `issue()` accepts either the UUID or the "BUK-123" identifier.
  const issue = await client.issue(lc.linearId ?? identifier);
  if (!lc.linearId) upsertLifecycle(identifier, { linearId: issue.id });

  const target = cfg.linearSync.stateMap[lc.state];
  if (target) {
    const resolved = await resolveState(issue, target);
    const stateId = resolved?.id ?? null;
    const current = await issue.state;
    if (!stateId) {
      console.error(`[linear-sync] ${identifier}: no Linear state named "${target}" (check linearSync.stateMap)`);
      logEvent(identifier, 'error', `no Linear state named "${target}" (check linearSync.stateMap)`);
    } else if (current?.id !== stateId && linearAhead(current, cfg, resolved)) {
      // Linear is already past what we'd set (e.g. the PR merged mid-QA and Linear's GitHub
      // integration moved it to To Release): never pull an issue back from a finished state.
      logEvent(identifier, 'info', `Linear left at ${current.name} (already finished there; would have set ${target})`);
    } else if (current?.id !== stateId) {
      await client.updateIssue(issue.id, { stateId });
      logEvent(identifier, 'linear', `Linear: ${current?.name ?? '?'} → ${target}`, { from: current?.name ?? null, to: target });
    }
  }

  if (cfg.linearSync.statusComment) {
    const body = renderStatus(identifier, lc, cfg);
    if (lc.statusCommentId) {
      try {
        await client.updateComment(lc.statusCommentId, { body });
        return;
      } catch {
        // Comment deleted by someone: fall through and create a fresh one.
      }
    }
    const res = await client.createComment({ issueId: issue.id, body });
    const comment = await res.comment;
    if (comment?.id) upsertLifecycle(identifier, { statusCommentId: comment.id });
  }
}

async function resolveState(issue, name) {
  const team = await issue.team;
  if (!team) return null;
  if (!teamStates.has(team.id)) {
    const states = await team.states();
    teamStates.set(team.id, new Map(states.nodes.map((s) => [s.name.toLowerCase(), { id: s.id, type: s.type }])));
  }
  return teamStates.get(team.id).get(name.toLowerCase()) ?? null;
}

function clip(text, max) {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

export function renderStatus(identifier, lc, cfg) {
  const lines = [
    `**🤖 issue-miner** · \`${lc.state}\` — ${STAGE_LABEL[lc.state] ?? lc.state}`,
    '',
  ];
  if (lc.attention) lines.push(`⚠️ **Needs you:** ${lc.attention}`, '');
  if (lc.prUrl) lines.push(`- PR: ${lc.prUrl}`);
  if (lc.reviewSummary) lines.push(`- Self-review (round ${lc.fixRound ?? 0}): ${lc.reviewSummary}`);
  if (lc.release?.stage) {
    const rel = lc.release;
    for (const h of rel.history ?? []) lines.push(`- ${h.stage}${h.tag ? ` (${h.tag})` : ''}: deployed ${h.deploy?.finishedAt?.slice(0, 16).replace('T', ' ') ?? '?'} UTC, ${h.checks?.map((c) => c.verdict).join(' / ') || 'not checked'}`);
    if (lc.state !== 'released') {
      const last = rel.checks?.[rel.checks.length - 1];
      lines.push(`- ${rel.stage}${rel.tag ? ` (${rel.tag})` : ''}: ${last ? `${last.verdict} — ${last.summary}` : rel.phase === 'tag' ? 'waiting for a release' : 'waiting for the deploy'}`);
    }
    if (rel.fixPr?.url) lines.push(`- Draft ${rel.fixPr.kind ?? 'revert/fix'} PR: ${rel.fixPr.url}`);
  }
  if (lc.qa?.verdict) {
    lines.push(`- E2E QA (round ${lc.qaRound ?? 0}): **${lc.qa.verdict}**${lc.qa.reason ? ` — ${lc.qa.reason}` : ''}`);
  }

  if (lc.state === 'awaiting-approval') {
    const plan = readPlan(identifier);
    lines.push(
      '',
      `Add the label \`${cfg.planGate.approvalLabel}\` to start the implementation (or run \`issue-miner approve ${identifier}\`). To change the plan, edit the issue description and move it back to Todo.`,
      '',
      plan ? clip(plan, 8000) : '_(no plan file was written)_',
    );
  }
  if (lc.qa?.report && lc.qa.verdict !== 'PASS') {
    lines.push('', '+++ QA report', clip(lc.qa.report, 6000), '+++');
  }

  const history = (lc.history ?? []).slice(-12)
    .map((h) => `${h.state} ${h.at.slice(5, 16).replace('T', ' ')}`)
    .join(' → ');
  if (history) lines.push('', `<sub>${history} (UTC)</sub>`);
  return lines.join('\n');
}
