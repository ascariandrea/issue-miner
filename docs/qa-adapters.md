# QA adapters

issue-miner owns the QA **stages**: briefing, optional env provisioning, the run, the fix rounds and the report. It also owns the files they exchange (`state/qa/<ID>.brief.json`, `state/qa/<ID>.result.json`). A **QA adapter** decides *where* and *how* a PR is tested: which target, which environment, which command, which prompts.

`qa.adapter` in `config.json` selects it:

| Value | Loads |
|-------|-------|
| `"command"` (default) | [`adapters/command`](../adapters/command/index.js): runs `qa.command` |
| `"<name>"` | `adapters/<name>/index.js` in this checkout |
| `"./path/adapter.js"` | a module, relative to `config.json` (absolute paths and `~/` work too) |

The module's default export is either the adapter object or a factory `(qaConfig, api) => adapter`, called once with the raw `qa` block of `config.json` and issue-miner's adapter API. Every other key of that block is yours: `qa.command`, `qa.myOption`, …

### The adapter API

An adapter that lives outside issue-miner (your own repo, `<home>/adapters/<name>`) can't import issue-miner's files reliably: use the `api` the factory gets instead ([lib/adapter-api.js](../lib/adapter-api.js)).

| Member | What it is |
|--------|-----------|
| `version` | The API version (now `1`). Check it and fail with a clear message on one you don't know. |
| `workspaceRoot`, `stateDir`, `configPath` | Where the repos, issue-miner's state and `config.json` are. |
| `logEvent(identifier, type, msg, extra?)` | Add a line to the issue's feed (`issue-miner logs`, the TUI). |
| `upsertLifecycle(identifier, patch)` | Save adapter fields on the issue's lifecycle record (no state change). |
| `qa.spawnQaProcess`, `qa.ensureDir`, `qa.parseQaLog`, `qa.scenarioStats`, `qa.describeStats`, `qa.POSTABLE_VERDICTS` | The QA run helpers (see `launchRun` below). |
| `prompt.header`, `prompt.join`, `prompt.unattendedLine`, `prompt.jobHeader`, `prompt.NO_LINEAR_WRITES`, `prompt.qaValueLines`, `prompt.LOW_VALUE_FIELDS` | Building blocks of issue-miner's own prompts, for an adapter's `briefPrompt` / `reportPrompt`. |

## Lifecycle

```
qa-briefing   session writes state/qa/<ID>.brief.json      ← briefPrompt()
     │  on exit: planRun() → skip | notRun | run | provision
     ▼
qa-provisioning (provision only)                           ← launchProvision() … `qa-provisioned <ID>`
     │  waitEnvReady(), then envRunArgs()
     ▼
qa-running    detached run                                 ← launchRun() … `qa-done <ID>`
     │  parseLog() → verdict; reportDuties() → report session (reportPrompt())
     ▼
PASS → pr-open · FAIL → qa-fixing (prompt gets promptContext().qaFixAfterPush) → canRedeploy()? redeploy : new briefing
```

## The run output protocol

A QA run's log is parsed by `parseLog(logPath, rc)`, which defaults to the core `parseQaLog`. It expects the run to end with:

```
exit=<n>  verdict=<PASS|FAIL|PARTIAL|BLOCKED|?>  artifacts=<run dir>
----- REPORT -----
<free-form report, with a scenario list:>
- PASS 1. checkout with a coupon
- NOT TESTABLE 2. refund flow: needs a captured payment
```

A missing verdict line gives `ERROR`, or `BLOCKED` when the process exited with 3 or 4 (the run could not start). The scenario list feeds the stats shown to you ("7 passed, 2 not testable"). If the log contains `QA run <run-id> started`, per-test Playwright progress is read from `$ISSUE_MINER_QA_RUNS_DIR/<run-id>/events.jsonl` (a Claude stream-json log).

## Required members

### `planRun({ identifier, lc, rawBrief, brief, cfg })`

Called when the briefing session exits. `rawBrief` is the JSON the session wrote; `brief` is the core's check of it (`{ ok, brief, raw }`, already ok here). `lc` is the issue's lifecycle entry (`lc.prUrl`, `lc.branch`, …). Return one of:

- `{ kind: 'skip', reason }`: nothing to test; the issue goes to `pr-open`.
- `{ kind: 'notRun', reason }`: QA could not start; the issue goes to `pr-open` and needs you.
- `{ kind: 'run', label, mode, args, brief }`: start `launchRun` now. `label` is shown in the feed. `mode` and `args` are stored as `lc.qaLast` for redeploys.
- `{ kind: 'provision', label, repo, branch, provision, pendingArgs, brief }`: create an env first (requires `supportsEnvs`).

### `launchRun(identifier, { args, brief }, cfg, { issue, prUrl, branch, startDeps })`

Start the QA run **detached** and return `{ pid, logPath }` (optionally `depsSummary`, a line for the feed). When it ends, it must call `issue-miner qa-done <identifier> --rc <rc> --log <logPath>`. The core helper does that for you:

```js
return api.qa.spawnQaProcess(identifier, '/path/to/run.sh', [...args, '--', brief], { env });
// or a shell string: api.qa.spawnQaProcess(identifier, 'make e2e', [], { shell: true, env })
```

## Optional members

| Member | Default | Purpose |
|--------|---------|---------|
| `name` | `'unnamed'` | Shown in errors. |
| `briefPrompt(issue, ctx)` | generic brief prompt | The qa-briefing session's prompt. It must tell the agent to write `ctx.qaBriefPath`, and must keep the line ``When done, WRITE ${ctx.qaBriefPath} with this exact JSON shape:``. |
| `promptContext({ identifier, lc, cfg })` | `{}` | Extra `ctx` for the qa-briefing and qa-fixing prompts. `qaFixAfterPush` replaces the qa-fixing prompt's last line (what to do after pushing the fix). |
| `parseLog(logPath, rc)` | core `parseQaLog` | Turn the run's log into `{ verdict, exitCode, runDir, report, logPath, at }`. |
| `reportDuties(result, { comment }, cfg)` | `{ comment: true }` for a real verdict when `qa.report` is on | What the post-run report session should do, or `null`. Return extra keys for your own follow-ups (e.g. `specPr`). |
| `reportPrompt(issue, ctx)` | generic "comment on the PR" prompt | The report session's prompt; `ctx` holds the duties, `prUrl`, `verdict`, `runDir`, `logPath`, `skillPath`. |
| `describeReport(duties, result, prUrl)` | "posting the QA result on …" | Feed line for the report session. |
| `reportSkillPath(cfg)` | — | Passed to `reportPrompt` as `ctx.skillPath`. |
| `fallbackAfterBlocked({ identifier, lc, result, cfg })` | `null` | A run that ended `BLOCKED` (e.g. before its agent started): return `{ reason, patch }` to run QA again from a fresh briefing instead of handing over to a person; `patch` goes on the lifecycle (e.g. a flag that makes the next `planRun` pick another target). Return `null` to stop. |
| `findWorktree({ serviceDir, branch })` | `null` | An existing checkout of a PR branch, used as the working dir of `prReview` sessions. |
| `logsHint(cfg)` | `null` | A line printed by `issue-miner logs <ID> --qa`. |
| `job` | `null` (no `qa <pr>` jobs) | One-off QA jobs, see below. |

### Environments (`supportsEnvs: true`)

For adapters that create a per-branch environment when a PR has none. issue-miner tracks the env on the issue (`lc.qaEnv`: `{ name, ns, created, repo, branch, logPath }`), caps live envs at `qa.maxEnvs`, and deletes the env when the PR is merged or closed. It only deletes envs it created.

| Member | Purpose |
|--------|---------|
| `launchProvision(identifier, { provision }, { repo, branch, sha?, update?, name? }, cfg)` | Create (or with `update`, redeploy on `sha`) the env, detached; call `issue-miner qa-provisioned <identifier> --rc <rc> --log <log>` when done (`spawnQaProcess(…, { callback: 'qa-provisioned', suffix: '-provision' })`). Return `{ pid, logPath, name, ns, description? }`. |
| `envRef(name)` | `{ name, ns }` for an env name. |
| `envExists(env)` | `true` / `false` / `null` (can't tell). Gone envs free their slot. |
| `deleteEnv(env)` | `{ ok, out }`. |
| `envDeleteHint(env)` | The command a person runs to delete it, shown in job results. |
| `provisionFailureReason(env, rc, logText, cfg)` | Why provisioning failed, for the feed. |
| `waitEnvReady(env, cfg, log, ctx)` | Async; `{ ok, hosts?, reason? }`. E.g. wait for DNS. `ctx`: `{ brief, prUrl, ours, deps(msg) }` (the run's brief and PR, whether issue-miner created the env, and a logger for `deps` events). |
| `envRunArgs(env, pendingArgs)` | The run args for the new env. |
| `canRedeploy(lc)` / `redeployArgs(lastArgs)` | After a QA fix: redeploy the env and re-run with the same brief instead of a new briefing. |

### One-off jobs (`job`)

`issue-miner qa <pr>` works when the adapter has a `job` member:

| Member | Purpose |
|--------|---------|
| `usage` | Flags shown in the usage line. |
| `parseOptions(args, cfg, flag)` | Parse your flags (`flag(args, '--name')` returns a flag's value). Returned keys are stored on the job and passed to `briefPrompt`. |
| `briefPrompt(pr, ctx, cfg)` | The job briefing prompt; `ctx.qaBriefPath`, `ctx.envName` and your options. |
| `validateBrief(raw)` | `{ ok: true, args, brief }`, `{ ok: true, provision, args, brief }` or `{ ok: false, skip, reason }`. |
| `noEnvReason` | Why a provision brief was skipped when env creation is off. |
| `preflight(cfg)` | `{ ok, problems[] }` before creating an env. |

## A minimal adapter

```js
// qa/preview-adapter.js — test every PR on its Vercel preview with a Playwright agent script.
export default (qa, api) => ({
  name: 'preview',
  planRun({ lc, brief }) {
    if (!lc.prUrl) return { kind: 'notRun', reason: 'no PR' };
    return { kind: 'run', mode: 'preview', label: 'the PR preview', args: [lc.prUrl], brief: brief.brief };
  },
  launchRun(id, { args, brief }, cfg) {
    return api.qa.spawnQaProcess(id, qa.script, [...args, '--budget', String(cfg.qa.budgetUsd), '--', brief]);
  },
});
```

```json
"qa": { "enabled": true, "adapter": "./qa/preview-adapter.js", "script": "./qa/run-on-preview.sh" }
```

The [command adapter](../adapters/command/index.js) is a complete, small example, including `qa <pr>` job support.
