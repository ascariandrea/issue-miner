import { spawnSync } from 'node:child_process';
import type { RawConfig } from './config.js';
import type { GhCheck, GhComment, GhReview, IssuePr } from './gh.js';
import type { LifecycleRecord } from './types.js';

/** A check as normalizeChecks gives it. */
export interface Check { name: string; status: string; conclusion: string | null }

/** The approver's OK, as watch resolves it: a comment, the label, or the TUI (local). */
export interface MergeSignal { kind: 'comment' | 'label' | 'local'; by?: string | null; at: string; oid?: string | null }
export interface MergeHold { by?: string | null; at: string; held?: true }

/** What mergeBlockers reads: findPrForIssue's PR plus what watch adds to it. */
export type MergePr = Partial<Omit<IssuePr, 'checks'>> & Pick<IssuePr, 'state'> & {
  checks?: Check[];
  stackOpen?: string[];
  mergeSignal?: MergeSignal | null;
  mergeHold?: MergeHold | null;
};

/** The config mergeBlockers / commentSignal read (Config fits). */
export interface MergeConfig { merge?: RawConfig['merge']; qa?: { enabled?: boolean } }

/**
 * Auto-merge after a human approval (config `merge`).
 *
 * issue-miner never merges on its own judgment: a PR is merged only when one of
 * `merge.approvers` (GitHub logins) gave the OK for its CURRENT head, nobody's latest
 * review requests changes, it is not a draft, GitHub says it is mergeable and every check
 * has finished without failing. QA is NOT a gate by default: the approver read the QA
 * report before giving the OK. `merge.qaVerdicts` (e.g. ["PASS"]) makes it one again.
 *
 * The OK (`pr.mergeSignal`) is a GitHub approval of the head commit, a `/approved` comment
 * (`merge.okComment`, also as the body of a "Comment" review) or the `merge.label` PR label
 * (default `agent:merge`) by an approver: issue-miner opens PRs as its user, who can't
 * approve their own PR. It counts only when it is newer than the head commit and
 * issue-miner first saw it on this same head (`pr.mergeSignal.oid`): after a new push it
 * must be given again. A later `/hold` comment (`merge.holdComment`) withdraws it.
 *
 * Returns the list of reasons it can't merge yet (empty = merge now). Reasons are
 * short and stable: watch prints them once per change, so the user sees why an
 * approved PR is waiting.
 */
export function mergeBlockers({ pr, lc, cfg }: { pr: MergePr | null | undefined; lc?: Pick<LifecycleRecord, 'qa'> | null; cfg: MergeConfig }): string[] {
  const m = cfg.merge ?? {};
  const reasons: string[] = [];
  if (!m.enabled) return ['auto-merge disabled'];
  if (!pr || pr.state !== 'OPEN') return ['PR not open'];
  if (pr.isDraft) reasons.push('draft');
  if (pr.stackOpen?.length) reasons.push(`stacked on ${pr.stackOpen.join(', ')}: merge ${pr.stackOpen.length > 1 ? 'those' : 'that'} first`);

  const approvers = new Set((m.approvers ?? []).map((l) => l.toLowerCase()));
  if (!approvers.size) return ['no merge.approvers configured'];

  // Latest submitted review per author (COMMENTED reviews don't change approval state).
  const latestByAuthor = new Map<string, GhReview>();
  for (const r of pr.reviews ?? []) {
    const login = r.author?.login?.toLowerCase();
    if (!login || r.state === 'COMMENTED' || r.state === 'PENDING') continue;
    const prev = latestByAuthor.get(login);
    if (!prev || new Date(r.submittedAt ?? 0) > new Date(prev.submittedAt ?? 0)) latestByAuthor.set(login, r);
  }
  const changesRequested = [...latestByAuthor.entries()].filter(([, r]) => r.state === 'CHANGES_REQUESTED').map(([l]) => l);
  if (changesRequested.length) reasons.push(`changes requested by ${changesRequested.join(', ')}`);

  const approval = [...approvers].map((l) => latestByAuthor.get(l)).find((r) => r?.state === 'APPROVED');
  const reviewOk = approval && !(pr.headRefOid && approval.commit?.oid && approval.commit.oid !== pr.headRefOid);

  const label = m.label ?? 'agent:merge';
  const okWord = m.okComment ?? '/approved';
  const sig = pr.mergeSignal;
  let signalOk = false;
  if (pr.mergeHold) reasons.push(`on hold (${m.holdComment ?? '/hold'} by ${pr.mergeHold.by})`);
  else if (sig) {
    const what = sig.kind === 'label' ? label : sig.kind === 'local' ? 'the TUI approval' : okWord;
    const by = String(sig.by ?? '').toLowerCase();
    if (sig.kind === 'local') {
      // Given in the TUI by its user, for the head commit shown then (sig.oid).
      if (sig.oid && pr.headRefOid && sig.oid !== pr.headRefOid) reasons.push(`new commits since ${what}: approve again`);
      else signalOk = true;
    } else if (!approvers.has(by)) reasons.push(`${what} by ${sig.by ?? 'unknown'}, not an approver`);
    else if (pr.headCommittedAt && new Date(sig.at) < new Date(pr.headCommittedAt)) reasons.push(`${what} is older than the latest commit: give it again`);
    else if (sig.oid && pr.headRefOid && sig.oid !== pr.headRefOid) reasons.push(`new commits since ${what}: give it again`);
    else signalOk = true;
  }
  if (!reviewOk && !signalOk && !sig && !pr.mergeHold) {
    reasons.push(approval
      ? 'approval is for an older commit (new commits pushed since)'
      : `not approved by ${[...approvers].join(' / ')} (press a in the TUI, comment ${okWord} or add the ${label} label)`);
  }

  if (pr.mergeable === 'CONFLICTING') reasons.push('merge conflicts');
  else if (pr.mergeable !== 'MERGEABLE') reasons.push(`GitHub mergeability ${String(pr.mergeable ?? 'unknown').toLowerCase()}`);
  // Branch protection (required reviews, required checks…): GitHub would refuse the merge.
  // A PR opened as you still needs an approving review from someone else there.
  else if (pr.mergeStateStatus === 'BLOCKED') {
    reasons.push(pr.reviewDecision === 'REVIEW_REQUIRED' || pr.reviewDecision === 'CHANGES_REQUESTED'
      ? 'branch protection: GitHub requires an approving review from someone else'
      : 'branch protection: GitHub blocks the merge');
  } else if (pr.mergeStateStatus === 'BEHIND') reasons.push('branch protection: behind the base branch (update it)');

  const checks = pr.checks ?? [];
  const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
  const failed = checks.filter((c) => c.conclusion !== null && FAILED.includes(c.conclusion));
  const pending = checks.filter((c) => c.status && c.status !== 'COMPLETED' && !c.conclusion);
  if (failed.length) reasons.push(`checks failing: ${failed.map((c) => c.name).join(', ')}`);
  else if (pending.length) reasons.push(`checks running: ${pending.length}`);

  const allowed = m.qaVerdicts ?? [];
  if (cfg.qa?.enabled && allowed.length) {
    const verdict = lc?.qa?.verdict ?? 'NOT RUN';
    if (!allowed.includes(verdict)) reasons.push(`QA ${verdict} (needs ${allowed.join(' / ')})`);
  }
  return reasons;
}

/** gh's statusCheckRollup → [{ name, status, conclusion }] (check runs and commit statuses alike). */
export function normalizeChecks(rollup: GhCheck[] | null | undefined): Check[] {
  return (rollup ?? []).map((c): Check => ({
    name: c.name ?? c.context ?? 'check',
    status: c.status ?? (c.state === 'PENDING' || c.state === 'EXPECTED' ? 'IN_PROGRESS' : 'COMPLETED'),
    conclusion: c.conclusion || (c.state && c.state !== 'PENDING' && c.state !== 'EXPECTED' ? c.state : null),
  }));
}

/**
 * The latest `/approved` or `/hold` command from an approver, in the PR's comments and
 * review bodies: { kind: 'comment', by, at } for an OK, { held: true, by, at } for a hold,
 * or null. A command is the first word of the comment (e.g. "/approved, ship it").
 */
export function commentSignal(pr: { comments?: GhComment[]; reviews?: GhReview[] }, cfg: MergeConfig): MergeSignal | MergeHold | null {
  const m = cfg.merge ?? {};
  const approvers = new Set((m.approvers ?? []).map((l) => l.toLowerCase()));
  const ok = (m.okComment ?? '/approved').toLowerCase();
  const hold = (m.holdComment ?? '/hold').toLowerCase();
  const entries = [
    ...(pr.comments ?? []).map((c) => ({ by: c.author?.login, at: c.createdAt, body: c.body })),
    ...(pr.reviews ?? []).map((r) => ({ by: r.author?.login, at: r.submittedAt, body: r.body })),
  ].filter((e) => e.at && approvers.has(String(e.by ?? '').toLowerCase()));
  let latest: (typeof entries)[number] & { word: string | undefined } | null = null;
  for (const e of entries) {
    const word = String(e.body ?? '').trim().split(/[\s,.!:;]+/)[0]?.toLowerCase();
    if (word !== ok && word !== hold) continue;
    if (!latest || new Date(e.at ?? 0) > new Date(latest.at ?? 0)) latest = { ...e, word };
  }
  if (!latest) return null;
  const at = latest.at ?? '';
  return latest.word === hold ? { held: true, by: latest.by, at } : { kind: 'comment', by: latest.by, at };
}

/** owner, repo, number of a GitHub PR URL. */
function prParts(url: string | null | undefined): { owner: string; repo: string; number: string } | null {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url ?? '');
  return m ? { owner: m[1]!, repo: m[2]!, number: m[3]! } : null;
}

/**
 * Who added `label` to the PR last, and when: { by, at } from the PR's issue events, or
 * null. Only called when the label is on the PR.
 */
export function labelSignal(url: string, label: string): { by: string; at: string } | null {
  const p = prParts(url);
  if (!p) return null;
  const jq = `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | {by: .actor.login, at: .created_at}`;
  const res = spawnSync('gh', ['api', '--paginate', `repos/${p.owner}/${p.repo}/issues/${p.number}/events`, '--jq', jq], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  const last = lines.at(-1);
  return last ? (JSON.parse(last) as { by: string; at: string }) : null;
}

/** Remove a label from a PR (e.g. a stale agent:merge after new commits). Returns ok. */
export function removePrLabel(url: string, label: string, { cwd }: { cwd?: string } = {}): boolean {
  return spawnSync('gh', ['pr', 'edit', url, '--remove-label', label], { cwd, encoding: 'utf8' }).status === 0;
}

/** Merge a PR with `gh pr merge`. Returns { ok, out }. */
export function mergePr(url: string, { method = 'squash', cwd }: { method?: string; cwd?: string } = {}): { ok: boolean; out: string } {
  const flags: Record<string, string> = { squash: '--squash', rebase: '--rebase', merge: '--merge' };
  const flag = flags[method] ?? '--squash';
  const res = spawnSync('gh', ['pr', 'merge', url, flag], { cwd, encoding: 'utf8' });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() };
}
