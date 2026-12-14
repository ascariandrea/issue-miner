// The town's release pad: issue-miner's merged issues grouped by release, with every PR in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { prsInNotes, townReleases, makeReleaseCache } = await import('../lib/town-releases.js');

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
  assert.deepEqual(v12.stages, [{ name: 'staging', status: 'watching' }, { name: 'production', status: 'todo' }]);
  assert.equal(v12.url, 'https://github.com/o/r/releases/tag/v1.2.0');

  const next = by['o/r@next'];
  assert.equal(next.kind, 'next'); assert.equal(next.title, 'release 1.4.0'); assert.equal(next.url, 'https://github.com/o/r/pull/99');
  assert.deepEqual(next.prs.map((p) => [p.number, p.issue ?? null]), [[20, 'ENG-3'], [21, null]]);
  assert.deepEqual(next.stages, [{ name: 'staging', status: 'done' }, { name: 'production', status: 'waiting' }]);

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
