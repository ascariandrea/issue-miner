import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mergeBlockers, normalizeChecks, commentSignal } = await import('../dist/lib/merge.js');
const { skipReason, blockerIsCleared } = await import('../dist/lib/eligibility.js');
const { milestoneIdFrom } = await import('../dist/lib/linear.js');

const cfg = { merge: { enabled: true, approvers: ['jane-dev'], qaVerdicts: ['PASS'] }, qa: { enabled: true } };
const cfgNoQaGate = { ...cfg, merge: { enabled: true, approvers: ['jane-dev'] } };
const head = 'abc123';
const approved = (login = 'jane-dev', oid = head, at = '2026-11-25T10:00:00Z') =>
  ({ author: { login }, state: 'APPROVED', submittedAt: at, commit: { oid } });
const green = { state: 'OPEN', isDraft: false, headRefOid: head, mergeable: 'MERGEABLE',
  checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }], reviews: [approved()] };
const qaPass = { qa: { verdict: 'PASS' } };

test('mergeBlockers — approved by the owner on the current head, green, QA PASS → merge', () => {
  assert.deepEqual(mergeBlockers({ pr: green, lc: qaPass, cfg }), []);
});

test('mergeBlockers — only the configured approvers count', () => {
  const r = mergeBlockers({ pr: { ...green, reviews: [approved('someone-else')] }, lc: qaPass, cfg });
  assert.ok(r.some((x) => x.startsWith('not approved by jane-dev')));
});

test('mergeBlockers — an approval of an older commit does not count', () => {
  const r = mergeBlockers({ pr: { ...green, reviews: [approved('jane-dev', 'old999')] }, lc: qaPass, cfg });
  assert.ok(r.includes('approval is for an older commit (new commits pushed since)'));
});

test('mergeBlockers — a later CHANGES_REQUESTED (anyone) blocks; a later COMMENTED does not', () => {
  const cr = { author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-11-25T11:00:00Z' };
  assert.ok(mergeBlockers({ pr: { ...green, reviews: [approved(), cr] }, lc: qaPass, cfg }).some((x) => x.startsWith('changes requested')));
  const own = { author: { login: 'jane-dev' }, state: 'COMMENTED', submittedAt: '2026-11-25T12:00:00Z' };
  assert.deepEqual(mergeBlockers({ pr: { ...green, reviews: [approved(), own] }, lc: qaPass, cfg }), []);
});

test('mergeBlockers — draft, conflicts, failing or running checks, QA not passed, disabled', () => {
  assert.ok(mergeBlockers({ pr: { ...green, isDraft: true }, lc: qaPass, cfg }).includes('draft'));
  assert.ok(mergeBlockers({ pr: { ...green, mergeable: 'CONFLICTING' }, lc: qaPass, cfg }).includes('merge conflicts'));
  assert.ok(mergeBlockers({ pr: { ...green, mergeable: 'UNKNOWN' }, lc: qaPass, cfg }).includes('GitHub mergeability unknown'));
  assert.ok(mergeBlockers({ pr: { ...green, checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] }, lc: qaPass, cfg }).includes('checks failing: ci'));
  assert.ok(mergeBlockers({ pr: { ...green, checks: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: null }] }, lc: qaPass, cfg }).includes('checks running: 1'));
  assert.ok(mergeBlockers({ pr: green, lc: { qa: { verdict: 'PARTIAL' } }, cfg }).includes('QA PARTIAL (needs PASS)'));
  assert.deepEqual(mergeBlockers({ pr: green, lc: {}, cfg: { ...cfg, qa: { enabled: false } } }), []);
  assert.deepEqual(mergeBlockers({ pr: green, lc: qaPass, cfg: { ...cfg, merge: { enabled: false } } }), ['auto-merge disabled']);
  assert.deepEqual(mergeBlockers({ pr: green, lc: qaPass, cfg: { ...cfg, merge: { enabled: true, approvers: [] } } }), ['no merge.approvers configured']);
});

test('normalizeChecks — check runs and commit statuses', () => {
  assert.deepEqual(normalizeChecks([
    { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { context: 'ci/legacy', state: 'PENDING' },
    { context: 'ci/old', state: 'FAILURE' },
  ]), [
    { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { name: 'ci/legacy', status: 'IN_PROGRESS', conclusion: null },
    { name: 'ci/old', status: 'COMPLETED', conclusion: 'FAILURE' },
  ]);
});

test('skipReason — skip label and parent issues', () => {
  const c = { skipLabels: ['agent:skip'] };
  assert.equal(skipReason({ labels: ['MyAcme'], childCount: 0 }, c), null);
  assert.equal(skipReason({ labels: ['MyAcme', 'Agent:Skip'], childCount: 0 }, c), 'label Agent:Skip');
  assert.equal(skipReason({ labels: ['MyAcme'], childCount: 3 }, c), 'parent issue (3 sub-issues)');
});

test('blockerIsCleared — merged by us, or finished on Linear', () => {
  const c = { blockers: { doneStateNames: ['To Release'] } };
  assert.equal(blockerIsCleared({ lifecycleState: 'merged' }, c), true);
  assert.equal(blockerIsCleared({ linearState: { type: 'completed', name: 'Done' } }, c), true);
  assert.equal(blockerIsCleared({ linearState: { type: 'canceled', name: 'Canceled' } }, c), true);
  assert.equal(blockerIsCleared({ linearState: { type: 'started', name: 'To Release' } }, c), true);
  assert.equal(blockerIsCleared({ linearState: { type: 'started', name: 'In Progress' } }, c), false);
  assert.equal(blockerIsCleared({}, c), false);
});

test('milestoneIdFrom — reads the milestone of a pasted project link', () => {
  assert.equal(milestoneIdFrom('https://linear.app/acme/project/api-myacme-migrate-fully-to-nestjs-faceec4dc3ff/overview#milestone-41e5dbcf-2008-4016-b9cd-34a4ac23eb28'), '41e5dbcf-2008-4016-b9cd-34a4ac23eb28');
  assert.equal(milestoneIdFrom('https://linear.app/acme/project/foo-faceec4dc3ff/overview'), null);
});

test('pickLaunchable — a blocker finished on Linear no longer blocks', async () => {
  const { pickLaunchable } = await import('../dist/lib/scheduler.js');
  const items = [{ identifier: 'ENG-2', projectRel: 'my', blockedBy: ['ENG-1'], enqueuedAt: '2026-11-25T00:00:00Z' }];
  const held = pickLaunchable(items, { maxConcurrent: 4, parallelPerProject: true });
  assert.equal(held.launchable.length, 0);
  const freed = pickLaunchable(items, { maxConcurrent: 4, parallelPerProject: true, blockerCleared: (id) => id === 'ENG-1' });
  assert.equal(freed.launchable.length, 1);
});

test('mergeBlockers — agent:merge label by the approver on the current head counts as the OK', () => {
  const pr = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z',
    mergeSignal: { kind: 'label', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head } };
  assert.deepEqual(mergeBlockers({ pr, lc: qaPass, cfg }), []);
});

test('mergeBlockers — agent:merge by someone else, older than the head commit, or seen on another head', () => {
  const base = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z' };
  assert.ok(mergeBlockers({ pr: { ...base, mergeSignal: { kind: 'label', by: 'teammate', at: '2026-11-25T10:00:00Z', oid: head } }, lc: qaPass, cfg })
    .includes('agent:merge by teammate, not an approver'));
  assert.ok(mergeBlockers({ pr: { ...base, mergeSignal: { kind: 'label', by: 'jane-dev', at: '2026-11-25T08:00:00Z', oid: head } }, lc: qaPass, cfg })
    .includes('agent:merge is older than the latest commit: give it again'));
  assert.ok(mergeBlockers({ pr: { ...base, mergeSignal: { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: 'old999' } }, lc: qaPass, cfg })
    .includes('new commits since /approved: give it again'));
});

test('mergeBlockers — no approval and no label: says how to give the OK', () => {
  const r = mergeBlockers({ pr: { ...green, reviews: [] }, lc: qaPass, cfg });
  assert.ok(r.includes('not approved by jane-dev (press a in the TUI, comment /approved or add the agent:merge label)'));
});

test('mergeBlockers — the label still needs the other gates (QA, checks)', () => {
  const pr = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z',
    mergeSignal: { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head },
    checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] };
  assert.deepEqual(mergeBlockers({ pr, lc: { qa: { verdict: 'PARTIAL' } }, cfg }), ['checks failing: ci', 'QA PARTIAL (needs PASS)']);
});

test('commentSignal — /approved and /hold by an approver, in comments or review bodies; newest wins', () => {
  const c = (login, body, at) => ({ author: { login }, body, createdAt: at });
  const r = (login, body, at) => ({ author: { login }, body, submittedAt: at, state: 'COMMENTED' });
  assert.equal(commentSignal({ comments: [], reviews: [] }, cfg), null);
  assert.deepEqual(commentSignal({ comments: [c('jane-dev', '/approved, ship it', '2026-11-25T10:00:00Z')] }, cfg),
    { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z' });
  assert.deepEqual(commentSignal({ comments: [], reviews: [r('jane-dev', '/APPROVED', '2026-11-25T10:00:00Z')] }, cfg),
    { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z' });
  assert.equal(commentSignal({ comments: [c('teammate', '/approved', '2026-11-25T10:00:00Z')] }, cfg), null);
  assert.equal(commentSignal({ comments: [c('jane-dev', 'looks /approved to me', '2026-11-25T10:00:00Z')] }, cfg), null);
  assert.deepEqual(commentSignal({ comments: [c('jane-dev', '/approved', '2026-11-25T10:00:00Z'), c('jane-dev', '/hold until Monday', '2026-11-25T11:00:00Z')] }, cfg),
    { held: true, by: 'jane-dev', at: '2026-11-25T11:00:00Z' });
});

test('mergeBlockers — a /approved comment on the current head is the OK; /hold blocks', () => {
  const pr = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z',
    mergeSignal: { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head } };
  assert.deepEqual(mergeBlockers({ pr, lc: qaPass, cfg }), []);
  assert.deepEqual(mergeBlockers({ pr: { ...green, reviews: [], mergeHold: { by: 'jane-dev' } }, lc: qaPass, cfg }), ['on hold (/hold by jane-dev)']);
});

test('mergeBlockers — by default QA is not a gate: the approver\'s OK decides', () => {
  const pr = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z',
    mergeSignal: { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head } };
  assert.deepEqual(mergeBlockers({ pr, lc: { qa: { verdict: 'BLOCKED' } }, cfg: cfgNoQaGate }), []);
  assert.deepEqual(mergeBlockers({ pr, lc: {}, cfg: cfgNoQaGate }), []);
});

test('mergeBlockers — branch protection (mergeStateStatus BLOCKED) holds the merge with a clear reason', () => {
  const pr = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z', reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED',
    mergeSignal: { kind: 'comment', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head } };
  assert.deepEqual(mergeBlockers({ pr, lc: {}, cfg: cfgNoQaGate }), ['branch protection: GitHub requires an approving review from someone else']);
  assert.deepEqual(mergeBlockers({ pr: { ...pr, mergeStateStatus: 'CLEAN' }, lc: {}, cfg: cfgNoQaGate }), []);
});

test('mergeBlockers — the TUI approval is pinned to the head it was given for', () => {
  const base = { ...green, reviews: [], headCommittedAt: '2026-11-25T09:00:00Z' };
  assert.deepEqual(mergeBlockers({ pr: { ...base, mergeSignal: { kind: 'local', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: head } }, lc: {}, cfg: cfgNoQaGate }), []);
  assert.deepEqual(mergeBlockers({ pr: { ...base, mergeSignal: { kind: 'local', by: 'jane-dev', at: '2026-11-25T10:00:00Z', oid: 'old999' } }, lc: {}, cfg: cfgNoQaGate }),
    ['new commits since the TUI approval: approve again']);
});

test('linear sync never pulls an issue back from a finished Linear state', async () => {
  const { linearAhead } = await import('../dist/lib/linear-sync.js');
  const cfg = { blockers: { doneStateNames: ['To Release'] } };
  assert.equal(linearAhead({ name: 'To Release', type: 'started' }, cfg), true);
  assert.equal(linearAhead({ name: 'Done', type: 'completed' }, cfg), true);
  assert.equal(linearAhead({ name: 'Canceled', type: 'canceled' }, cfg), true);
  assert.equal(linearAhead({ name: 'In Review', type: 'started' }, cfg), false);
  assert.equal(linearAhead({ name: 'Todo', type: 'unstarted' }, cfg), false);
  assert.equal(linearAhead(null, cfg), false);
});

test('linear sync moves an issue on from To Release to Done once it is released', async () => {
  const { linearAhead } = await import('../dist/lib/linear-sync.js');
  const cfg = { blockers: { doneStateNames: ['To Release'] } };
  assert.equal(linearAhead({ name: 'To Release', type: 'started' }, cfg, { id: 'd', type: 'completed' }), false);
  assert.equal(linearAhead({ name: 'To Release', type: 'started' }, cfg, { id: 'p', type: 'started' }), true);
  assert.equal(linearAhead({ name: 'Canceled', type: 'canceled' }, cfg, { id: 'd', type: 'completed' }), true);
});

test('a stacked PR is never auto-merged before the PR it is built on', async () => {
  const { mergeBlockers } = await import('../dist/lib/merge.js');
  const cfg = { merge: { enabled: true, approvers: ['me'] } };
  const why = mergeBlockers({ pr: { state: 'OPEN', reviews: [], stackOpen: ['ENG-1'] }, lc: {}, cfg });
  assert.ok(why.includes('stacked on ENG-1: merge that first'), why.join(' · '));
  assert.ok(!mergeBlockers({ pr: { state: 'OPEN', reviews: [], stackOpen: [] }, lc: {}, cfg }).some((w) => w.startsWith('stacked')));
});
