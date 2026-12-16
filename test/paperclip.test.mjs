// Paperclip backend: the pure parts (document keys, state paths, task prompt, exit codes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskPrompt, docKeyFor, fileContentFromDoc, rcForStatus, repoSlugFromRemote, statePathsIn } from '../dist/lib/paperclip.js';

test('docKeyFor: a valid Paperclip document key, stable and bounded', () => {
  const re = /^[a-z][a-z0-9_-]{0,79}$/;
  assert.equal(docKeyFor('reviews/ENG-123.json'), 'im-reviews-eng-123-json');
  assert.match(docKeyFor('triage/ENG-1.json'), re);
  const long = docKeyFor(`qa/${'x'.repeat(200)}.md`);
  assert.match(long, re);
  assert.equal(long, docKeyFor(`qa/${'x'.repeat(200)}.md`));
  assert.notEqual(long, docKeyFor(`qa/${'x'.repeat(199)}y.md`));
});

test('statePathsIn: every STATE_DIR path once, trailing punctuation dropped, other paths ignored', () => {
  const sd = '/home/u/.issue-miner/state';
  const prompt = [
    `Then WRITE ${sd}/triage/ENG-1.json with this exact JSON shape:`,
    `Read the review at ${sd}/reviews/ENG-1.json.`,
    `again: "${sd}/reviews/ENG-1.json" and \`${sd}/plans/ENG-1.md\``,
    'not this: /home/u/code/shop/README.md',
  ].join('\n');
  assert.deepEqual(statePathsIn(prompt, sd), [
    `${sd}/triage/ENG-1.json`,
    `${sd}/reviews/ENG-1.json`,
    `${sd}/plans/ENG-1.md`,
  ]);
  assert.deepEqual(statePathsIn('nothing here', sd), []);
});

test('repoSlugFromRemote: https and ssh remotes', () => {
  assert.equal(repoSlugFromRemote('https://github.com/acme/shop.git'), 'acme/shop');
  assert.equal(repoSlugFromRemote('git@github.com:acme/shop.git'), 'acme/shop');
  assert.equal(repoSlugFromRemote('https://github.com/acme/shop'), 'acme/shop');
  assert.equal(repoSlugFromRemote('https://gitlab.com/x/y.git'), null);
  assert.equal(repoSlugFromRemote(''), null);
});

test('buildTaskPrompt: local paths become document keys and the checkout; setup and finish rules lead', () => {
  const sd = '/home/u/.issue-miner/state';
  const cwd = '/home/u/code/shop/.worktrees/ENG-1';
  const docs = [
    { path: `${sd}/reviews/ENG-1.json`, key: 'im-reviews-eng-1-json', uploaded: 'abc' },
    { path: `${sd}/reviews/ENG-1.json.bak`, key: 'im-reviews-eng-1-json-bak' },
  ];
  const out = buildTaskPrompt({
    prompt: `Fix what ${sd}/reviews/ENG-1.json lists, in ${cwd}/api. Do not push.`,
    stage: 'fixing', identifier: 'ENG-1', branch: 'feature/eng-1', cwd, docs, setup: ['make bootstrap'],
  });
  assert.match(out, /git checkout -B feature\/eng-1 origin\/feature\/eng-1/);
  assert.match(out, /1\. `make bootstrap`\.\n2\. In the repo checkout: `git fetch origin feature\/eng-1`/);
  assert.match(out, /Push even if the instructions below say not to/);
  assert.match(out, /Never open, mark ready, merge, close or comment on a pull request/);
  assert.doesNotMatch(buildTaskPrompt({ prompt: 'open the PR', stage: 'opening-pr', identifier: 'ENG-1', branch: 'b', cwd, docs: [] }), /Never open, mark ready/);
  assert.match(out, /Mark this task done\. If you cannot complete the stage, mark it blocked/);
  assert.match(out, /Fix what issue document "im-reviews-eng-1-json" lists, in <repo checkout>\/api\./);
  assert.ok(!out.includes(sd), 'no local state path left');
  assert.ok(!out.includes(cwd), 'no local worktree path left');
  assert.match(out, /"im-reviews-eng-1-json" \(provided\), "im-reviews-eng-1-json-bak"/);
});

test('buildTaskPrompt: no state files, no document section', () => {
  const out = buildTaskPrompt({ prompt: 'Open the PR.', stage: 'opening-pr', identifier: 'X-1', branch: 'b', cwd: '/w', docs: [] });
  assert.ok(!out.includes('issue document'));
  assert.match(out, /---\n\nOpen the PR\.$/);
});

test('rcForStatus: done passes, blocked/cancelled hand over, anything else keeps waiting', () => {
  assert.equal(rcForStatus('done'), 0);
  assert.equal(rcForStatus('blocked'), 1);
  assert.equal(rcForStatus('cancelled'), 1);
  for (const s of ['backlog', 'todo', 'in_progress', 'in_review', null, undefined]) assert.equal(rcForStatus(s), null);
});

test('fileContentFromDoc: strips one code fence around JSON, leaves other files alone', () => {
  assert.equal(fileContentFromDoc('```json\n{"a":1}\n```', '/s/r.json'), '{"a":1}\n');
  assert.equal(fileContentFromDoc('{"a":1}', '/s/r.json'), '{"a":1}');
  assert.equal(fileContentFromDoc('```md\n# plan\n```', '/s/p.md'), '```md\n# plan\n```');
  assert.equal(fileContentFromDoc(undefined, '/s/r.json'), '');
});

test('paperclipAllowed and agentForStage: the allowlist gates Paperclip profiles, others stay local', async () => {
  const { paperclipAllowed } = await import('../dist/lib/paperclip.js');
  const { agentForStage } = await import('../dist/lib/stages.js');
  const cfg = {
    agent: { name: 'claude', bin: 'claude', args: [] },
    agents: { claude: { bin: 'claude', args: [] }, pcFse: { backend: 'paperclip', agentId: 'a-1' } },
    stageAgents: { coding: 'pcFse' },
    stageModels: { coding: 'opus' },
    paperclip: { issues: ['ENG-1'] },
  };
  assert.equal(paperclipAllowed(cfg, 'ENG-1'), true);
  assert.equal(paperclipAllowed(cfg, 'ENG-2'), false);
  assert.equal(paperclipAllowed(cfg, null), false);
  assert.equal(paperclipAllowed({ paperclip: {} }, 'ANY-1'), true);
  assert.equal(agentForStage(cfg, 'coding', 'ENG-1').backend, 'paperclip');
  assert.equal(agentForStage(cfg, 'coding', 'ENG-1').name, 'pcFse', 'no model suffix on a Paperclip profile');
  assert.equal(agentForStage(cfg, 'coding', 'ENG-2').name.startsWith('claude'), true);
  assert.equal(agentForStage(cfg, 'coding').backend, undefined, 'no issue: local');
  assert.equal(agentForStage(cfg, 'reviewing', 'ENG-1').name, 'claude');
});

test('runLogChunks: stdout chunks only, partial records skipped', async () => {
  const { runLogChunks } = await import('../dist/lib/paperclip.js');
  const content = [
    JSON.stringify({ ts: 't', stream: 'stdout', chunk: '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"wr-review"}}]}}\n' }),
    JSON.stringify({ ts: 't', stream: 'stderr', chunk: 'noise' }),
    '{"ts":"t","stream":"stdout","chu',
  ].join('\n');
  const chunks = runLogChunks(content);
  assert.equal(chunks.length, 1);
  const { skillsCalled } = await import('../dist/lib/review-skills.js');
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const p = join(mkdtempSync(join(tmpdir(), 'pc-')), 'log');
  writeFileSync(p, chunks.join(''));
  assert.deepEqual(skillsCalled(p), ['wr-review'], 'the copied log satisfies the review-skill check');
  assert.deepEqual(runLogChunks(undefined), []);
});

test('resolveProfile keeps a Paperclip profile (no bin) instead of falling back to claude', async () => {
  const { resolveProfile } = await import('../dist/lib/spawner.js');
  const pc = { name: 'pcFse', backend: 'paperclip', agentId: 'a-1' };
  assert.equal(resolveProfile({ agent: pc }).backend, 'paperclip');
  assert.equal(resolveProfile({ agent: pc, claudeBin: 'claude' }).agentId, 'a-1');
  assert.equal(resolveProfile({ agent: { name: 'x' }, claudeBin: 'claude' }).bin, 'claude', 'no bin, not paperclip: claude as before');
});

test('runsCost: sums usageJson costs over runs, null when none report one', async () => {
  const { runsCost } = await import('../dist/lib/paperclip.js');
  assert.equal(runsCost([{ usageJson: { total_cost_usd: 0.25 } }, { usageJson: { costUsd: 0.5 } }, { usageJson: null }]), 0.75);
  assert.equal(runsCost([{ usageJson: {} }, {}]), null);
  assert.equal(runsCost(undefined), null);
});

test('on-exit of a failed Paperclip stage: the reason it left (diverged branch, task still live…) is the attention line', async () => {
  const { isolatedEnv } = await import('./helpers/isolated-env.mjs');
  const { mkdtempSync: mk, mkdirSync: mkd, writeFileSync: wr, readFileSync: rd } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: j } = await import('node:path');
  const { spawnSync: run } = await import('node:child_process');
  const st = mk(j(td(), 'pc-onexit-'));
  mkd(j(st, 'paperclip'), { recursive: true });
  const lifecycle = (run_) => ({ 'ENG-1': { state: 'coding', history: [], session: { run: run_, stage: 'coding', pid: 999999 } }, 'ENG-2': { state: 'coding', history: [], session: { run: 'r2', stage: 'coding', pid: 999999 } } });
  wr(j(st, 'lifecycle.json'), JSON.stringify(lifecycle('r1')));
  wr(j(st, 'paperclip', 'ENG-1-r1.attention.json'), JSON.stringify({ attention: 'issue-miner stopped waiting after 480 min, but Paperclip task WER-1 is still live (in_review). `issue-miner start ENG-1` waits on that round again.' }));
  const env = isolatedEnv({ state: st });
  const bin = new URL('../bin/issue-miner.js', import.meta.url).pathname;
  run(process.execPath, [bin, 'on-exit', 'ENG-1', '--rc', '124', '--run', 'r1'], { encoding: 'utf8', env });
  run(process.execPath, [bin, 'on-exit', 'ENG-2', '--rc', '1', '--run', 'r2'], { encoding: 'utf8', env });
  const lc = JSON.parse(rd(j(st, 'lifecycle.json'), 'utf8'));
  assert.match(lc['ENG-1'].attention, /^the coding stage stopped \(exit 124\): issue-miner stopped waiting after 480 min, but Paperclip task WER-1 is still live/);
  assert.match(lc['ENG-2'].attention, /the coding session exited with code 1/, 'no reason recorded: the generic line');
});
