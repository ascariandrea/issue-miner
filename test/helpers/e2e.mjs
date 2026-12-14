/**
 * Harness for offline end-to-end runs of the lifecycle with fake external tools:
 *
 *   fake agent  — writes the review / QA-brief / plan files the prompts ask for
 *                 (exits 1 on the stage named in FAKE_AGENT_CRASH_ON)
 *   fake gh     — reports an open PR for the issue
 *   fake-run.sh — a QA run that speaks the QA output protocol: FAIL on the first
 *                 run, PASS on the second (FAKE_QA_VERDICT forces one)
 *
 * The QA adapter is "command" (qa.command = fake-run.sh) unless setup() gets
 * `adapter` and a `fakes(tools, root)` hook that adds the adapter's own fakes
 * and returns { qa: <adapter options>, ...paths }.
 *
 * Linear sync is off: nothing here talks to Linear or GitHub.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = join(PKG, 'bin', 'issue-miner.js');

export function script(path, body) {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

export function sh(cwd, cmd, args) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

// `dump`: what to print on a timeout (the state the run got stuck in).
export async function waitFor(fn, timeoutMs, label, dump = null) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  let extra = '';
  if (dump) { try { extra = `\n${dump()}`; } catch (err) { extra = `\n(dump failed: ${err.message})`; } }
  throw new Error(`timed out waiting for ${label}${extra}`);
}

/** The issue's lifecycle, active sessions and last events: what a timed-out e2e step was stuck on. */
export function stateDump(stateDir, id = 'ENG-1') {
  const read = (f) => { try { return readFileSync(join(stateDir, f), 'utf8'); } catch { return ''; } };
  const lc = (() => { try { return JSON.parse(read('lifecycle.json'))[id]; } catch { return null; } })();
  let active = [];
  try { active = readdirSync(join(stateDir, 'active')); } catch { /* none */ }
  const events = read('events.jsonl').trim().split('\n').slice(-15).join('\n');
  return `lifecycle ${id}: ${JSON.stringify(lc)}\nactive: ${active.join(', ') || '(none)'}\nlast events:\n${events}`;
}

export function setup({ planGate = false, crashOn = '', provision = false, triage = null, extraQueued = [], resume = false, qa = {}, extraEnv = {}, adapter = 'command', fakes = null, extraConfig = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'issue-miner-e2e-'));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  const tools = join(root, 'bin');
  mkdirSync(join(workspace, 'demo', 'api'), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(tools, { recursive: true });

  // A project repo with an origin, like a workspace's nested service repos.
  const origin = join(root, 'origin.git');
  sh(root, 'git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const demo = join(workspace, 'demo');
  sh(demo, 'git', ['init', '-q', '-b', 'main']);
  writeFileSync(join(demo, 'api', 'index.js'), 'export {};\n');
  sh(demo, 'git', ['add', '.']);
  sh(demo, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);
  sh(demo, 'git', ['remote', 'add', 'origin', origin]);
  sh(demo, 'git', ['push', '-q', '-u', 'origin', 'main']);
  // A pre-push hook like a repo's typecheck: FAKE_PREPUSH_FAIL makes it fail.
  writeFileSync(join(demo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nif [ -n "$FAKE_PREPUSH_FAIL" ]; then echo "src/cart.ts(3,1): error TS2304: Cannot find name \'CartType\'." >&2; echo "husky - pre-push script failed (code 2)" >&2; exit 2; fi\nexit 0\n', { mode: 0o755 });
  sh(demo, 'git', ['remote', 'set-head', 'origin', 'main']);

  const stages = join(root, 'stages.log');
  script(join(tools, 'fake-agent'), `
p="$1"
stage=$(printf '%s\\n' "$p" | grep -m1 '^STAGE:')
echo "$stage" >> "${stages}"
# FAKE_AGENT_DELAY_S: every session takes this long (a test that must see it running).
[ -n "$FAKE_AGENT_DELAY_S" ] && sleep "$FAKE_AGENT_DELAY_S"
[ -n "$FAKE_AGENT_CRASH_ON" ] && case "$stage" in *"$FAKE_AGENT_CRASH_ON"*) exit 1 ;; esac
# FAKE_AGENT_LIMIT_ON: that stage stops on the Claude plan limit, like claude -p does (result line, exit 1).
[ -n "$FAKE_AGENT_LIMIT_ON" ] && case "$stage" in *"$FAKE_AGENT_LIMIT_ON"*)
  echo '{"type":"result","subtype":"success","is_error":true,"result":"You'"'"'ve hit your 5-hour limit · resets 12:20pm (Europe/Rome)"}'; exit 1 ;; esac
# FAKE_AGENT_ORPHAN_ON: that stage ends cleanly but its wrapper dies first (on-exit never runs).
[ -n "$FAKE_AGENT_ORPHAN_ON" ] && case "$stage" in *"$FAKE_AGENT_ORPHAN_ON"*)
  # A coding session still leaves its change behind (on-exit, replayed later, wants a commit).
  case "$stage" in *"STAGE: CODING"*) echo "// orphan" >> api/index.js; git add api/index.js; git -c user.email=t@t -c user.name=t commit -qm "feat: the change" >/dev/null 2>&1 ;; esac
  kill -9 $PPID 2>/dev/null; echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'; exit 0 ;; esac
printf '%s\n' "$p" > "${root}/last-prompt.txt"
printf '%s\n=====\n' "$p" >> "${root}/all-prompts.txt"
case "$p" in
  *"STAGE: REBASE"*)
    git fetch -q origin main
    if [ -n "$FAKE_REBASE_CANNOT" ]; then
      echo '{"type":"result","subtype":"success","is_error":false,"result":"CANNOT REBASE: the cart total moved to a new service, which one wins is a product call"}'
      exit 0
    fi
    if ! GIT_EDITOR=true git rebase -q origin/main >/dev/null 2>&1; then
      # Keep both sides of every conflict.
      for f in $(git diff --name-only --diff-filter=U); do perl -ni -e 'print unless /^(<<<<<<<|=======|>>>>>>>)/' "$f"; git add "$f"; done
      git -c user.email=t@t -c user.name=t -c core.editor=true rebase --continue >/dev/null 2>&1
    fi ;;
  *"STAGE: CODING"*)
    # The coding session commits a change to api/index.js; FAKE_CODING_FILE: this file instead
    # (e.g. a test-only change); FAKE_CODING_NOTHING: it changes nothing and says why.
    if [ -n "$FAKE_CODING_NOTHING" ]; then
      echo '{"type":"result","subtype":"success","is_error":false,"result":"Blocked: the config this needs is not ported yet. Nothing to change."}'
      exit 0
    fi
    f="\${FAKE_CODING_FILE:-api/index.js}"
    mkdir -p "$(dirname "$f")"; echo "// $(date +%s%N)" >> "$f"; git add "$f"; git -c user.email=t@t -c user.name=t commit -qm "feat: the change" >/dev/null 2>&1 ;;
  *"STAGE: QA FIX"*)
    # Like a real fix session: commit the fix and push it (the PR head moves).
    echo "// qa fix $(date +%s%N)" >> api/index.js 2>/dev/null || echo "// qa fix" >> index.js
    git -c user.email=t@t -c user.name=t commit -qam "fix: what QA found" >/dev/null 2>&1
    git push -q origin "HEAD:$(git rev-parse --abbrev-ref HEAD)" >/dev/null 2>&1 ;;
  *"STAGE: OPEN PR"*)
    # Like a real session: push the branch before opening the PR (against --base when told).
    # FAKE_AGENT_NO_PUSH: the session gave up before pushing.
    [ -n "$FAKE_AGENT_NO_PUSH" ] || git push -q origin "HEAD:$(git rev-parse --abbrev-ref HEAD)" >/dev/null 2>&1
    b=$(printf '%s\\n' "$p" | sed -n 's/.*gh pr create --base \\([^ ]*\\) .*/\\1/p' | head -1)
    n=$(git rev-parse --abbrev-ref HEAD | sed -n 's/.*eng-\\([0-9][0-9]*\\).*/\\1/p')
    [ -n "$b" ] && [ -n "$n" ] && echo "$b" > "${root}/pr-$n-base" ;;
  *"STAGE: TRIAGE"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^Then WRITE \\(.*\\) with this exact JSON shape:$/\\1/p')
    if [ "$FAKE_TRIAGE" = resume ]; then
      b="\${FAKE_TRIAGE_BRANCH:-feature/existing-work}"
      printf '{"verdict":"resume","branch":"%s","stage":"review","summary":"half done on %s","evidence":[]}' "$b" "$b" > "$f"
    else
      printf '{"verdict":"%s","summary":"Jane fixed it in the admin panel","evidence":[{"what":"comment by Jane","link":"https://linear.app/x/issue/ENG-1#c"}]}' "$FAKE_TRIAGE" > "$f"
    fi ;;
  *"STAGE: PLANNING"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^Write the plan as Markdown to: //p')
    printf '# Plan\\n\\nChange api/index.js.\\n' > "$f" ;;
  *"STAGE: FINAL REVIEW"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE your findings to: //p')
    # FAKE_FINAL_FINDING: the final review finds one should-fix issue (its follow-up check finds it fixed).
    if [ -n "$FAKE_FINAL_FINDING" ]; then
      echo '{"hasIssues":true,"severity":"should-fix","summary":"stale doc","issues":[{"severity":"should-fix","file":"api/index.js","line":1,"problem":"the docblock describes the old behaviour","suggestion":"update it"}]}' > "$f"
    else echo '{"hasIssues":false,"severity":"none","summary":"clean","issues":[]}' > "$f"; fi ;;
  *"STAGE: REVIEW"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE your findings to: //p')
    # FAKE_REVIEW_FINDING: round 0 finds one blocking issue; the follow-up finds it fixed.
    case "$p" in
      *"STAGE: REVIEW  (round 0)"*) if [ -n "$FAKE_REVIEW_FINDING" ]; then
          echo '{"hasIssues":true,"severity":"blocking","summary":"empty cart crashes","issues":[{"severity":"blocking","file":"api/index.js","line":1,"problem":"crashes on an empty cart","suggestion":"guard it"}]}' > "$f"
        else echo '{"hasIssues":false,"severity":"none","summary":"clean","issues":[]}' > "$f"; fi ;;
      *) echo '{"hasIssues":false,"severity":"none","summary":"clean","issues":[]}' > "$f" ;;
    esac ;;
  *"STAGE: JOB REVIEW"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE your findings to: //p')
    w=$(printf '%s\n' "$p" | sed -n 's/^WORKDIR: \\([^ ]*\\) .*/\\1/p')
    [ -n "$w" ] && git -C "$w" rev-parse HEAD > "${root}/job-review-head"
    echo '{"hasIssues":true,"severity":"blocking","summary":"null deref on empty cart","issues":[{"file":"api/index.js","line":1,"problem":"crashes on empty cart","suggestion":"guard it"}],"posted":false}' > "$f" ;;
  *"STAGE: JOB QA BRIEFING"*)
    f=$(printf '%s\n' "$p" | sed -n 's/^When done, WRITE \\(.*\\) with this exact JSON shape:$/\\1/p')
    # FAKE_PROVISION: the PR has no env; a provision brief only when the prompt allows one.
    if [ -n "$FAKE_PROVISION" ]; then
      case "$p" in
        *'use mode "provision"'*) echo '{"mode":"provision","provision":{"markets":["it"],"projects":["demo=feature/eng-1"]},"args":["--profile","ui","--market","it"],"brief":"verify the cart"}' > "$f" ;;
        *) echo '{"mode":"skip","reason":"no env to test on"}' > "$f" ;;
      esac
    else
      if [ -n "$FAKE_JOB_BRIEF" ]; then printf '%s' "$FAKE_JOB_BRIEF" > "$f"; else echo '{"mode":"brief","brief":"verify the cart"}' > "$f"; fi
    fi ;;
  *"STAGE: RELEASE CHECK"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE \\(.*\\) with this exact JSON shape:$/\\1/p')
    # FAKE_RELEASE_VERDICT: "regression" (every check) or "regression@production" (that stage only).
    v=ok
    case "$FAKE_RELEASE_VERDICT" in
      *@*) case "$p" in *"STAGE: RELEASE CHECK — \${FAKE_RELEASE_VERDICT#*@},"*) v="\${FAKE_RELEASE_VERDICT%@*}" ;; esac ;;
      ?*) v="$FAKE_RELEASE_VERDICT" ;;
    esac
    printf '{"verdict":"%s","summary":"%s after deploy","findings":["500s on /cart since 14:02"],"suspectedCause":"api/index.js"}' "$v" "$v" > "$f" ;;
  *"STAGE: RELEASE FIX"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE \\(.*\\) with: .*/\\1/p')
    pwd > "${root}/release-fix-cwd"
    printf '{"kind":"revert","prUrl":"https://github.com/acme/demo/pull/2","summary":"revert the cart change"}' > "$f" ;;
  *"STAGE: QA BRIEFING"*)
    f=$(printf '%s\\n' "$p" | sed -n 's/^When done, WRITE \\(.*\\) with this exact JSON shape:$/\\1/p')
    # Target-free: the QA adapter decides where to test. FAKE_QA_BRIEF adds the adapter's own fields.
    if [ -n "$FAKE_QA_BRIEF" ]; then printf '%s' "$FAKE_QA_BRIEF" > "$f"; else echo '{"mode":"brief","brief":"verify the change"}' > "$f"; fi ;;
esac
exit 0`);
  // PR <n> is issue ENG-<n> on feature/eng-<n>; its head is that branch on origin, its base
  // main until `gh pr edit --base` moves it (recorded in pr-<n>-base and gh-edit).
  script(join(tools, 'gh'), `
# FAKE_NO_PR: the opening-pr session opened nothing (e.g. its push failed): no PR to find.
if [ -n "$FAKE_NO_PR" ]; then case "$1 $2" in "pr list"|"pr view"|"search prs") echo '[]'; exit 0 ;; esac; fi
if [ "$1 $2" = "pr ready" ]; then echo "$@" >> "${root}/gh-ready"; exit 0; fi
if [ "$1 $2" = "pr edit" ]; then
  n="\${3##*/}"; prev=""; for a in "$@"; do [ "$prev" = "--base" ] && echo "$a" > "${root}/pr-$n-base"; prev="$a"; done
  echo "$@" >> "${root}/gh-edit"; exit 0
fi
if [ "$1 $2" = "pr view" ]; then
  n="\${3##*/}"; case "$n" in ''|*[!0-9]*) n=1 ;; esac
  br="feature/eng-$n"
  oid=$(git --git-dir "${origin}" rev-parse --verify -q "refs/heads/$br" 2>/dev/null || git --git-dir "${origin}" for-each-ref --sort=-committerdate --count=1 --format="%(objectname)" refs/heads/feature refs/heads/issue-miner 2>/dev/null | grep . || echo abc)
  base=main; [ -f "${root}/pr-$n-base" ] && base=$(cat "${root}/pr-$n-base")
  # The PR's CI (<root>/ci: pass | fail | pending | none | fail-until-fix; default pass).
  # fail-until-fix: red until a fixing session ran (the stage log has a FIX stage).
  ci=pass; [ -f "${root}/ci" ] && ci=$(cat "${root}/ci")
  if [ "$ci" = fail-until-fix ]; then if grep -q "^STAGE: FIX" "${root}/stages.log" 2>/dev/null; then ci=pass; else ci=fail; fi; fi
  case "$ci" in
    fail) checks='[{"__typename":"CheckRun","name":"test","workflowName":"ci","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/demo/actions/runs/42/job/7"}]' ;;
    pending) checks='[{"__typename":"CheckRun","name":"test","workflowName":"ci","status":"IN_PROGRESS","conclusion":null}]' ;;
    none) checks='[]' ;;
    *) checks='[{"__typename":"CheckRun","name":"test","workflowName":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]' ;;
  esac
  echo '{"statusCheckRollup":'"$checks"',"url":"https://github.com/acme/demo/pull/'$n'","number":'$n',"title":"feat: demo cart","body":"Fixes ENG-'$n'","state":"'"\${FAKE_PR_STATE:-OPEN}"'","author":{"login":"other-session"},"headRefName":"'$br'","headRefOid":"'$oid'","baseRefName":"'$base'","mergeable":"'"\${FAKE_MERGEABLE:-MERGEABLE}"'","isDraft":false,"reviewDecision":null,"reviews":[],"mergeCommit":{"oid":"m3rg3"},"mergedAt":"2026-01-01T00:00:00Z"}'
  exit 0
fi
# Like GitHub right after \`gh pr create\`: the search index has not caught up
# yet, only the --head lookup sees the new PR.
case " $* " in *" --search "*) echo '[]'; exit 0 ;; esac
head=feature/eng-1
prev=""; for a in "$@"; do [ "$prev" = "--head" ] && head="$a"; prev="$a"; done
n=$(printf '%s' "$head" | sed -n 's/.*eng-\\([0-9][0-9]*\\).*/\\1/p'); [ -n "$n" ] || n=1
printf '[{"url":"https://github.com/acme/demo/pull/%s","state":"'"\${FAKE_PR_STATE:-OPEN}"'","isDraft":false,"headRefName":"%s","title":"feat: demo","body":"Fixes ENG-%s","reviewDecision":null,"reviews":[]}]\\n' "$n" "$head" "$n"
exit 0`);
  const runs = join(root, 'qa-runs');
  const hooks = join(tools, 'fake-run-hooks.sh');
  script(join(tools, 'fake-run.sh'), `
# An adapter's own run.sh details (fake-run-hooks.sh, written by its fakes): FAKE_LOCAL_ENV
# names its local env, FAKE_LOCAL_UP the command starting it, fake_run_suffix prints the env vars it passes to run.sh.
[ -f "${hooks}" ] && . "${hooks}"
# FAKE_RUN_BLOCKED_LOCAL: a run on the local env is blocked before its agent (run.sh exit 5).
if [ -n "$FAKE_RUN_BLOCKED_LOCAL" ] && [ -n "$FAKE_LOCAL_ENV" ]; then case " $* " in *" --env $FAKE_LOCAL_ENV "*) echo "$@" >> "${runs}"; echo "BLOCKED: '\${FAKE_LOCAL_UP:-preview up} x --wait' failed. Last output:"; echo "failed to solve: failed to read dockerfile"; exit 5 ;; esac; fi
# run.sh-style args, or (command adapter) what the env gives the command.
if [ -n "$QA_BRIEF_FILE" ]; then echo "pr=$QA_PR_URL issue=$QA_ISSUE branch=$QA_BRANCH budget=$QA_BUDGET_USD -- $(cat "$QA_BRIEF_FILE")" >> "${runs}"; else echo "$@$(type fake_run_suffix >/dev/null 2>&1 && fake_run_suffix)" >> "${runs}"; fi
n=$(wc -l < "${runs}" | tr -d ' ')
v=FAIL; [ "$n" -ge 2 ] && v=PASS
[ -n "$FAKE_QA_VERDICT" ] && v="$FAKE_QA_VERDICT"
echo "QA run r$n started"
d="${root}/qa-run-dirs/r$n"; mkdir -p "$d"
[ -n "$FAKE_SPEC_PR_RECORDED" ] && echo "https://github.com/acme/specs/pull/9" > "$d/spec-pr"
echo "exit=0  verdict=$v  artifacts=$d"
# FAKE_QA_SPECS: the patch holds real specs (run.sh's loud line), else scratch only.
if [ -n "$FAKE_QA_SPECS" ]; then
  echo "spec changes: 2 file(s) → OPEN THE SPEC PR before the QA comment (qa-run §3 \"Spec PR\")"
  echo "  tests/cart.spec.ts"
else
  echo "spec changes: scratch only, no spec PR needed ($d/changes.patch)"
fi
echo "----- REPORT -----"
echo "VERDICT: $v"
echo "scenario 1: $v"`);

  const extra = fakes ? fakes(tools, root) : {};

  const replies = join(root, 'replies');
  script(join(tools, 'fake-claude-reply'), `printf '%s\n' "$@" >> "${replies}"`);

  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({
    teamKey: 'ENG',
    githubOwner: 'acme',
    labelMap: { demo: 'demo/api' },
    maxConcurrent: 1,
    maxFixRounds: 2,
    terminalApp: 'headless',
    defaultAgent: 'fake',
    agents: { fake: { bin: join(tools, 'fake-agent'), args: [], headlessArgs: [], promptMode: 'positional' } },
    planGate: { enabled: planGate, approvalLabel: 'agent:approved' },
    triage: { enabled: Boolean(triage), autoClose: true },
    qa: {
      enabled: true, adapter, maxQaRounds: 1, budgetUsd: 1,
      ...(adapter === 'command' ? { command: join(tools, 'fake-run.sh') } : {}),
      ...(extra.qa ?? {}),
      ...qa,
    },
    worktrees: { enabled: true },
    linearSync: { enabled: false },
    jobs: { replyBin: join(tools, 'fake-claude-reply'), replyModel: 'haiku' },
    ...extraConfig,
  }));

  writeFileSync(join(state, 'queue.json'), JSON.stringify({
    lastPolledAt: null,
    items: [{
      id: 'uuid-1', identifier: 'ENG-1', title: 'Demo issue', description: 'Do the thing',
      url: 'https://linear.app/x/issue/ENG-1', state: 'Todo', labels: ['demo'],
      projectRel: 'demo/api', projectAbs: join(workspace, 'demo', 'api'), agent: 'demo-api',
      priority: 2, sortOrder: 0, blockedBy: [], enqueuedAt: new Date().toISOString(), resume,
      comments: [{ author: 'Jane Doe', at: '2026-10-14T09:21:04.000Z', body: 'done, it was a query on the admin panel ✅' }],
      attachments: [{ title: 'Fix PR', url: 'https://github.com/acme/demo/pull/7' }],
    }, ...extraQueued.map((id) => ({
      id: `uuid-${id}`, identifier: id, title: `Other issue ${id}`, description: '', url: `https://linear.app/x/issue/${id}`,
      state: 'Todo', labels: ['demo'], projectRel: 'demo/api', projectAbs: join(workspace, 'demo', 'api'), agent: 'demo-api',
      priority: 1, sortOrder: 0, blockedBy: [], enqueuedAt: new Date().toISOString(),
    }))],
  }));

  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    LINEAR_API_KEY: 'test',
    // Never the developer's .env (its real LINEAR_API_KEY would win over 'test').
    ISSUE_MINER_DOTENV: '0',
    // Nor the developer's live Claude usage (claude-statusbar's cache): the usage gate would hold sessions.
    ISSUE_MINER_STATUSBAR_CACHE: join(root, 'no-statusbar-cache'),
    // Commits made by issue-miner itself (rebases) need an identity; CI runners have none.
    GIT_AUTHOR_NAME: 'issue-miner test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'issue-miner test', GIT_COMMITTER_EMAIL: 'test@example.com',
    // Like a CI runner: none of the developer's git settings (identity, signing, hooks).
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    ISSUE_MINER_CONFIG: config,
    ISSUE_MINER_STATE_DIR: state,
    ISSUE_MINER_WORKSPACE_ROOT: workspace,
    ISSUE_MINER_NO_NOTIFY: '1',
    ISSUE_MINER_STRICT_MACHINE: '1',
    // Never the developer's real Claude usage (claude-statusbar cache): no usage gate unless a test sets one.
    ISSUE_MINER_STATUSBAR_CACHE: join(root, 'no-statusbar'),
    FAKE_AGENT_CRASH_ON: crashOn,
    FAKE_PROVISION: provision ? '1' : '',
    FAKE_TRIAGE: triage ?? '',
    ...extraEnv,
  };
  const cli = (...args) => {
    const res = spawnSync('node', [BIN, ...args], { cwd: PKG, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const lifecycle = () => JSON.parse(readFileSync(join(state, 'lifecycle.json'), 'utf8'))['ENG-1'];
  const stagesSeen = () => readFileSync(stages, 'utf8').trim().split('\n');
  const cliRaw = (...args) => spawnSync('node', [BIN, ...args], { cwd: PKG, env, encoding: 'utf8' });
  const jobs = () => readdirSync(join(state, 'jobs'))
    .filter((f) => /^job-.*\.json$/.test(f) && !f.endsWith('.review.json'))
    .map((f) => JSON.parse(readFileSync(join(state, 'jobs', f), 'utf8')));
  return { ...extra, root, state, demo, runs, replies, cli, cliRaw, jobs, lifecycle, stagesSeen, env };
}


/**
 * Remove a test's temp root. Detached stage processes (on-exit, a QA run's tail) may still be
 * writing into it after the assertions: retry, and leave a stubborn leftover to the OS's tmp
 * cleanup rather than fail a test that passed.
 */
export function removeRoot(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a late writer */ }
}
