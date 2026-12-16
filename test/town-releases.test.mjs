// The town's release pad: issue-miner's merged issues grouped by release, with every PR in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { prsInNotes, townReleases, makeReleaseCache, githubDeploy } = await import('../dist/lib/town-releases.js');

const NOW = Date.UTC(2026, 11, 14, 12, 0);
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const cfg = { release: { stages: [{ name: 'staging', trigger: 'merge' }, { name: 'production', trigger: 'release' }] } };

test('prsInNotes: release-please bullets and GitHub-generated notes; one entry per PR', () => {
  const body = [
    '## [1.2.0](https://github.com/o/r/compare/v1.1.0...v1.2.0) (2026-12-14)',
    '### Features',
    '* **web,api:** switch the list (ENG-1) ([#11](https://github.com/o/r/issues/11)) ([abc1234](https://github.com/o/r/commit/abc))',
    '* plain fix ([#12](https://github.com/o/r/issues/12)) ([def](https://github.com/o/r/commit/def))',
    '* again the list ([#11](https://github.com/o/r/issues/11)) ([fff](https://github.com/o/r/commit/fff))',
    '* Bump x by @bot in https://github.com/o/r/pull/13',
    '* no PR here',
  ].join('\n');
  assert.deepEqual(prsInNotes(body, 'o/r'), [
    { number: 11, title: 'web,api: switch the list (ENG-1)', url: 'https://github.com/o/r/pull/11' },
    { number: 12, title: 'plain fix', url: 'https://github.com/o/r/pull/12' },
    { number: 13, title: 'Bump x', url: 'https://github.com/o/r/pull/13' },
  ]);
  assert.deepEqual(prsInNotes(null, 'o/r'), []);
});

test('townReleases: groups by tag (from notes or lc.release.tag), lists every PR, stage progress per release', async () => {
  const lifecycle = {
    'ENG-1': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/11', title: 'Switch the list', release: { repo: 'o/r', stage: 'staging', phase: 'monitor', mergedAt: ago(60) }, history: [{ at: ago(50) }] },
    'ENG-2': { state: 'release-monitoring', prUrl: 'https://github.com/o/r/pull/14', release: { repo: 'o/r', stage: 'staging', phase: 'monitor', mergedAt: ago(30) }, history: [{ at: ago(20) }] },
    'ENG-3': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/20', release: { repo: 'o/r', stage: 'production', phase: 'tag', mergedAt: ago(10) }, history: [{ at: ago(5) }] },
    'ENG-4': { state: 'merged', prUrl: 'https://github.com/o/r/pull/30', history: [{ at: ago(60 * 24 * 20) }] }, // long ago: not on the pad
    'ENG-5': { state: 'released', prUrl: 'https://github.com/o/r/pull/31', release: { repo: 'o/r', tag: 'v0.9.0' }, history: [{ at: ago(60 * 48) }] }, // shipped days ago
    'ENG-6': { state: 'pr-open', prUrl: 'https://github.com/o/r/pull/40' },
  };
  const calls = [];
  const gh = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'api' && !args[1].startsWith('repos/o/r/releases')) return null;
    if (args[0] === 'api') return [
      { tag_name: 'v1.2.0', name: 'v1.2.0', html_url: 'https://github.com/o/r/releases/tag/v1.2.0', published_at: ago(40), body: '* a ([#11](x)) ([a](y))\n* other team ([#12](x)) ([b](y))' },
      { tag_name: 'v1.3.0', name: 'v1.3.0', html_url: 'https://github.com/o/r/releases/tag/v1.3.0', published_at: ago(15), body: '* b ([#14](x)) ([c](y))' },
    ];
    return [{ number: 99, title: 'chore(main): release 1.4.0', url: 'https://github.com/o/r/pull/99', body: '* c ([#20](x)) ([d](y))\n* someone else ([#21](x)) ([e](y))' }];
  };
  const cache = makeReleaseCache();
  const { releases } = await townReleases({ lifecycle, cfg, now: NOW, gh, cache });
  const by = Object.fromEntries(releases.map((g) => [g.key, g]));
  assert.deepEqual(Object.keys(by).sort(), ['o/r@next', 'o/r@v1.2.0', 'o/r@v1.3.0']);

  const v12 = by['o/r@v1.2.0'];
  assert.deepEqual(v12.issues, ['ENG-1']);
  assert.deepEqual(v12.prs.map((p) => [p.number, p.issue ?? null]), [[11, 'ENG-1'], [12, null]]);
  const ns = (g) => g.stages.map(({ name, status }) => ({ name, status }));
  assert.deepEqual(ns(v12), [{ name: 'staging', status: 'watching' }, { name: 'production', status: 'todo' }]);
  assert.equal(v12.url, 'https://github.com/o/r/releases/tag/v1.2.0');

  const next = by['o/r@next'];
  assert.equal(next.kind, 'next'); assert.equal(next.title, 'release 1.4.0'); assert.equal(next.url, 'https://github.com/o/r/pull/99');
  assert.deepEqual(next.prs.map((p) => [p.number, p.issue ?? null]), [[20, 'ENG-3'], [21, null]]);
  assert.deepEqual(ns(next), [{ name: 'staging', status: 'done' }, { name: 'production', status: 'waiting' }]);

  // Cached: a second call within the TTL asks GitHub nothing.
  const n = calls.length;
  await townReleases({ lifecycle, cfg, now: NOW + 60_000, gh, cache });
  assert.equal(calls.length, n);
});

test('townReleases: GitHub down → our own PRs still listed; a failed release sorts first', async () => {
  const lifecycle = {
    'ENG-1': { state: 'release-failed', prUrl: 'https://github.com/o/r/pull/11', release: { repo: 'o/r', stage: 'production', phase: 'monitor', tag: 'v2.0.0' }, history: [{ at: ago(5) }] },
    'ENG-2': { state: 'merged', prUrl: 'https://github.com/o/s/pull/3', title: 'Fresh merge', history: [{ at: ago(1) }] },
  };
  const { releases } = await townReleases({ lifecycle, cfg, now: NOW, gh: async () => null });
  assert.equal(releases[0].key, 'o/r@v2.0.0');
  assert.equal(releases[0].status, 'failed');
  assert.deepEqual(releases[0].stages.map((s) => s.status), ['done', 'failed']);
  assert.deepEqual(releases[0].prs, [{ number: 11, title: 'ENG-1', url: 'https://github.com/o/r/pull/11', issue: 'ENG-1' }]);
  const fresh = releases.find((g) => g.repo === 'o/s');
  assert.equal(fresh.kind, 'next');
  assert.deepEqual(fresh.stages.map((s) => s.status), ['deploying', 'todo']);
  assert.equal(fresh.prs[0].title, 'Fresh merge');
});

// A fake GitHub: releases, Actions runs and jobs, commit comparisons and tag commits.
function fakeGh({ runs = [], jobs = {}, contains = () => true, releases = [] } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args.join(' '));
    const path = args[1] ?? '';
    if (args[0] === 'pr') return [];
    if (/\/releases\?/.test(path)) return releases;
    if (/\/actions\/runs\?/.test(path)) return { runs };
    const j = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (j) return { jobs: jobs[j[1]] ?? [] };
    const c = /\/compare\/(.+?)\.\.\.(\w+)$/.exec(path);
    if (c) return { status: contains(c[1], c[2]) ? 'ahead' : 'behind' };
    const t = /\/commits\/(.+)$/.exec(path);
    if (t) return { sha: `sha-of-${decodeURIComponent(t[1])}` };
    return null;
  };
  return { gh, calls };
}

test('githubDeploy: the oldest successful deploy job on a commit that contains the change; PR runs and other jobs ignored', async () => {
  const { gh, calls } = fakeGh({
    runs: [
      { id: 3, sha: 'c3', event: 'workflow_dispatch', name: 'ci-api', createdAt: ago(10) },
      { id: 1, sha: 'c1', event: 'push', name: 'ci-api', createdAt: ago(50) },
      { id: 2, sha: 'c2', event: 'pull_request', name: 'ci-api', createdAt: ago(40) },
    ],
    jobs: {
      1: [{ name: 'ci / deploy-staging', conclusion: 'success', at: ago(45), url: 'u1' }],
      2: [{ name: 'ci / deploy-production', conclusion: 'success', at: ago(35), url: 'u2' }],
      3: [{ name: 'ci / common / deploy / deploy-production', conclusion: 'success', at: ago(8), url: 'u3' }],
    },
  });
  const cache = makeReleaseCache();
  const d = await githubDeploy({ repo: 'o/r', base: 'main', fromSha: 'tagsha', since: ago(60), stage: { deployJob: 'deploy-production' }, gh, cache, now: NOW });
  assert.deepEqual(d, { at: ago(8), url: 'u3', sha: 'c3' });
  assert.ok(!calls.some((c) => c.includes('runs/2/jobs')), 'a PR run is never read');
  // Completed runs' jobs and comparisons are kept: a second look much later reads only the run list.
  calls.length = 0;
  await githubDeploy({ repo: 'o/r', base: 'main', fromSha: 'tagsha', since: ago(60), stage: { deployJob: 'deploy-production' }, gh, cache, now: NOW + 3600_000 });
  assert.deepEqual(calls.map((c) => c.split(' ')[1].replace(/\?.*/, '')), ['repos/o/r/actions/runs']);
  // A deploy of an older commit (not containing the change) does not count.
  const old = fakeGh({ runs: [{ id: 1, sha: 'c1', event: 'push', name: 'x', createdAt: ago(5) }], jobs: { 1: [{ name: 'deploy-production', conclusion: 'success', at: ago(4), url: 'u' }] }, contains: () => false });
  assert.equal(await githubDeploy({ repo: 'o/r', base: 'main', fromSha: 'new', since: ago(60), stage: { deployJob: 'deploy-production' }, gh: old.gh, cache: makeReleaseCache(), now: NOW }), null);
});

test('townReleases: GitHub shows a stage deployed that issue-miner never checked (no watch); overdue checks flag the release', async () => {
  const lifecycle = {
    'ENG-1': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/11', release: { repo: 'o/r', base: 'main', stage: 'staging', phase: 'monitor', mergeSha: 'm1', mergedAt: ago(180), tag: 'v1.0.0', nextCheckAt: ago(150), checks: [{}] }, history: [{ at: ago(170) }] },
    'ENG-2': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/12', release: { repo: 'o/r', base: 'main', stage: 'production', phase: 'monitor', mergeSha: 'm2', mergedAt: ago(30), tag: 'v1.1.0', nextCheckAt: ago(-20) }, history: [{ at: ago(20) }] },
  };
  const stagesCfg = { release: { stages: [{ name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' }, { name: 'production', trigger: 'release', deployJob: 'deploy-production' }] } };
  const { gh } = fakeGh({
    releases: [
      { tag_name: 'v1.0.0', name: 'v1.0.0', html_url: 'r1', published_at: ago(175), body: '* a ([#11](x)) ([a](y))' },
      { tag_name: 'v1.1.0', name: 'v1.1.0', html_url: 'r2', published_at: ago(25), body: '* b ([#12](x)) ([b](y))' },
    ],
    runs: [
      { id: 1, sha: 'c1', event: 'push', name: 'ci', createdAt: ago(178) },
      { id: 2, sha: 'c2', event: 'workflow_dispatch', name: 'ci', createdAt: ago(170) },
    ],
    jobs: { 1: [{ name: 'deploy-staging', conclusion: 'success', at: ago(176), url: 's1' }], 2: [{ name: 'deploy-production', conclusion: 'success', at: ago(168), url: 'p1' }] },
    // c2 (the production deploy 3 h ago) contains v1.0.0, not v1.1.0.
    contains: (from, to) => !(from === 'sha-of-v1.1.0' && to === 'c2') && !(from === 'm2'),
  });
  const { releases } = await townReleases({ lifecycle, cfg: stagesCfg, now: NOW, gh });
  const by = Object.fromEntries(releases.map((g) => [g.tag, g]));
  // v1.0.0: issue-miner stopped at staging check 1, GitHub shows it in production.
  assert.deepEqual(by['v1.0.0'].stages.map((s) => [s.name, s.status, s.deployed?.url ?? null]), [['staging', 'watching', 's1'], ['production', 'deployed', 'p1']]);
  assert.deepEqual(by['v1.0.0'].unwatched, { since: ago(150), issues: ['ENG-1'] });
  assert.deepEqual(by['v1.0.0'].pollable, ['ENG-1']);
  // v1.1.0: its check is not due yet, and nothing has deployed it to production.
  assert.equal(by['v1.1.0'].unwatched, null);
  assert.equal(by['v1.1.0'].stages[1].deployed, null);
});

test('townReleases: shipped and checked → "shipped"; shipped with its last checks skipped → "unchecked" (checkable); buttons per state', async () => {
  const done = (id, n, skipped) => ({ state: 'released', prUrl: `https://github.com/o/r/pull/${n}`, release: { repo: 'o/r', tag: `v${n}.0.0`, history: [{ stage: 'staging', deploy: { finishedAt: ago(200) }, checks: [{}] }, { stage: 'production', deploy: { finishedAt: ago(100) }, checks: skipped ? [] : [{}], ...(skipped ? { checksSkipped: true } : {}) }] }, history: [{ at: ago(60) }] });
  const lifecycle = {
    'ENG-1': done('ENG-1', 1, false),
    'ENG-2': done('ENG-2', 2, true),
    'ENG-3': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/3', release: { repo: 'o/r', stage: 'staging', phase: 'deploy', mergeSha: 'm3', mergedAt: ago(10) }, history: [{ at: ago(10) }] },
  };
  const { gh } = fakeGh({ releases: [
    { tag_name: 'v1.0.0', name: 'v1.0.0', html_url: 'r1', published_at: ago(150), body: '* a ([#1](x)) ([a](y))' },
    { tag_name: 'v2.0.0', name: 'v2.0.0', html_url: 'r2', published_at: ago(150), body: '* b ([#2](x)) ([b](y))' },
  ] });
  const cfg = { release: { stages: [{ name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' }, { name: 'production', trigger: 'release', deployJob: 'deploy-production' }] } };
  const { releases } = await townReleases({ lifecycle, cfg, now: NOW, gh });
  const by = Object.fromEntries(releases.map((g) => [g.tag ?? 'next', g]));
  assert.equal(by['v1.0.0'].status, 'shipped');
  assert.deepEqual([by['v1.0.0'].checkable, by['v1.0.0'].releasable, by['v1.0.0'].unchecked], [[], [], []]);
  assert.equal(by['v2.0.0'].status, 'unchecked');
  assert.deepEqual([by['v2.0.0'].checkable, by['v2.0.0'].unchecked, by['v2.0.0'].releasable], [['ENG-2'], ['ENG-2'], []]);
  assert.deepEqual([by.next.checkable, by.next.pollable, by.next.releasable], [['ENG-3'], ['ENG-3'], ['ENG-3']]);
  assert.deepEqual(releases.map((g) => g.status).slice(-2), ['unchecked', 'shipped'], 'shipped last, unchecked just before');
});

test('githubDeploy: pages back through the runs after the merge (newest first, 100 a page) to the oldest deploy', async () => {
  const pages = { 1: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, sha: `n${i}`, event: 'push', name: 'ci', createdAt: ago(100 - i) })), 2: [{ id: 7, sha: 'first', event: 'push', name: 'ci', createdAt: ago(900) }] };
  const asked = [];
  const gh = async (args) => {
    const path = args[1] ?? '';
    const r = /\/actions\/runs\?.*created=([^&]+)&per_page=100&page=(\d+)/.exec(path);
    if (r) { asked.push(r[1]); return { runs: pages[r[2]] ?? [] }; }
    const j = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (j) return { jobs: [{ name: 'deploy-staging', conclusion: 'success', at: j[1] === '7' ? ago(895) : ago(5), url: `u${j[1]}` }] };
    if (/\/compare\//.test(path)) return { status: 'ahead' };
    return null;
  };
  const d = await githubDeploy({ repo: 'o/r', base: 'main', fromSha: 'm', since: ago(1000), stage: { deployJob: 'deploy-staging' }, gh, cache: new Map(), now: NOW });
  assert.deepEqual([d.url, d.at], ['u7', ago(895)], 'the first deploy after the merge, not today\'s');
  assert.equal(asked.length, 2);
  assert.match(asked[0], /^\d{4}-\d\d-\d\dT[\d:]+\.\.\d{4}-\d\d-\d\dT[\d:]+$/, 'a bounded window (merge .. at most 3 days after)');
});

test('townReleases: a deploy issue-miner recorded is used as is; in production with no issue followed → "live", pollable (starts following)', async () => {
  const stagesCfg = { release: { stages: [{ name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' }, { name: 'production', trigger: 'release', deployJob: 'deploy-production' }] } };
  const { gh, calls } = fakeGh({
    releases: [{ tag_name: 'v3.0.0', name: 'v3.0.0', html_url: 'r3', published_at: ago(120), body: '* c ([#3](x)) ([c](y))' }],
    runs: [{ id: 9, sha: 'p9', event: 'release', name: 'ci', createdAt: ago(100) }],
    jobs: { 9: [{ name: 'deploy-production', conclusion: 'success', at: ago(95), url: 'u9' }, { name: 'deploy-staging', conclusion: 'success', at: ago(96), url: 'u9s' }] },
  });
  const lifecycle = {
    // Release tracking never started (GitHub timed out): merged, no release record.
    'ENG-3': { state: 'merged', prUrl: 'https://github.com/o/r/pull/3', history: [{ at: ago(130) }] },
    // Followed through staging: its deploy is in the record.
    'ENG-4': { state: 'release-waiting', prUrl: 'https://github.com/o/r/pull/4', release: { repo: 'o/r', stage: 'production', phase: 'tag', mergeSha: 'm4', mergedAt: ago(60), history: [{ stage: 'staging', deploy: { finishedAt: ago(50), url: 'rec4', sha: 'm4' }, checks: [{}, {}] }] }, history: [{ at: ago(60) }] },
  };
  const { releases } = await townReleases({ lifecycle, cfg: stagesCfg, now: NOW, gh });
  const by = Object.fromEntries(releases.map((g) => [g.tag ?? 'next', g]));
  assert.equal(by['v3.0.0'].status, 'live');
  assert.deepEqual(by['v3.0.0'].pollable, ['ENG-3'], 'Look for deploys starts following it');
  assert.deepEqual(by.next.stages[0].deployed, { at: ago(50), url: 'rec4' });
  assert.equal(calls.filter((c) => /actions\/runs\?/.test(c) && /2026-12-14T10:59/.test(c)).length, 0, 'no runs asked for the recorded staging deploy');
});

test('markSuperseded: unchecked / live releases older than the repo\'s newest one in production fold away; the newest, other repos and active ones stay', async () => {
  const { markSuperseded } = await import('../dist/lib/town-releases.js');
  const prod = (at) => [{ name: 'staging', deployed: { at } }, { name: 'production', deployed: { at } }];
  const groups = markSuperseded([
    { repo: 'o/my', kind: 'tag', tag: 'v1.138.1', status: 'shipped', at: ago(60), stages: prod(ago(55)) },
    { repo: 'o/my', kind: 'tag', tag: 'v1.137.0', status: 'live', at: ago(200), stages: prod(ago(195)) },
    { repo: 'o/my', kind: 'tag', tag: 'v1.127.0', status: 'unchecked', at: ago(900), stages: prod(ago(890)) },
    { repo: 'o/my', kind: 'tag', tag: 'v1.126.0', status: 'watching', at: ago(1000), stages: prod(ago(990)) },
    { repo: 'o/my', kind: 'next', tag: null, status: 'deploying', at: null, stages: [{ name: 'staging', deployed: null }, { name: 'production', deployed: null }] },
    { repo: 'o/bk', kind: 'tag', tag: 'v2.143.0', status: 'unchecked', at: ago(300), stages: prod(ago(290)) },
    { repo: 'o/bk', kind: 'tag', tag: 'v2.141.0', status: 'unchecked', at: ago(600), stages: prod(ago(590)) },
  ]);
  assert.deepEqual(groups.filter((g) => g.superseded).map((g) => [g.tag, g.superseded.by]), [['v1.137.0', 'v1.138.1'], ['v1.127.0', 'v1.138.1'], ['v2.141.0', 'v2.143.0']]);
});
