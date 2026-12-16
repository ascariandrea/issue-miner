import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import dotenv from 'dotenv';
import { resolveHome } from './home.js';
import type { State } from './states.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// The package root (package.json, web/, adapters/, the bin/ entry points): the nearest
// package.json above this module, which runs from lib/ or, compiled, from dist/lib/.
function packageRoot(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(resolve(d, 'package.json'))) return d;
    if (dirname(d) === d) throw new Error(`no package.json above ${dir}`);
  }
}
export const PKG_ROOT = packageRoot(__dirname);
/** The CLI's stable entry point, which agent sessions and the town call back. */
export const CLI_BIN = resolve(PKG_ROOT, 'bin', 'issue-miner.js');
export const TUI_BIN = resolve(PKG_ROOT, 'bin', 'issue-miner-tui.mjs');
// Your config.json, .env and state/ (lib/home.js): the checkout, or ~/.issue-miner once installed.
const HOME = resolveHome({ pkgRoot: PKG_ROOT });
export const HOME_DIR = HOME.dir;
export const HOME_MODE = HOME.mode;
export const CONFIG_PATH = process.env.ISSUE_MINER_CONFIG ?? resolve(HOME_DIR, 'config.json');
// Default: a clone sits next to the repos it works on (its parent folder). Installed, there is
// no such folder: config.json must name it (loadConfig says so).
const DEFAULT_WORKSPACE_ROOT = HOME_MODE === 'checkout' ? resolve(PKG_ROOT, '..') : null;

/** An agent CLI: how to start it, interactive and headless (config.json `agents`). */
export interface AgentProfile {
  bin: string;
  args: string[];
  headlessArgs: string[];
  promptMode: 'positional' | 'flag' | 'stdin' | string;
  promptFlag?: string;
  /** "paperclip": the stage runs as a Paperclip issue (lib/paperclip.js). */
  backend?: string;
  model?: string;
  [option: string]: unknown;
}

export interface ReleaseStageConfig {
  name: string;
  trigger?: 'merge' | 'release';
  deployJob?: string;
  workflows?: string[];
  tagPattern?: string | null;
  notes?: string | null;
  deployTimeoutMin?: number;
}

/** Paperclip backend settings (lib/paperclip.js); passed through as they are. */
export interface PaperclipConfig {
  url?: string;
  companyId?: string;
  projects?: Record<string, string>;
  issues?: string[];
  pollSec?: number;
  timeoutMin?: number;
  loop?: unknown;
  setup?: unknown;
  [option: string]: unknown;
}

/** A per-repo map: { "<repo dir>": value, "*": default }. */
export type PerRepo<T> = Record<string, T>;

/**
 * config.json as written: every field optional (loadConfig fills the defaults). The QA block
 * also carries the QA adapter's own options, passed through untouched.
 */
export interface RawConfig {
  workspaceRoot?: string;
  githubOwner?: string;
  teamKey?: string;
  labelMap?: Record<string, string>;
  fallbackDir?: string | null;
  allowedStateTypes?: string[];
  excludedStateNames?: string[];
  maxConcurrent?: number;
  maxFixRounds?: number;
  fairSlots?: boolean;
  stageMaxMin?: number;
  onExitMaxMin?: number;
  cleanup?: { enabled?: boolean; branches?: boolean; intervalMin?: number };
  checks?: { enabled?: boolean; timeoutSec?: number; commands?: PerRepo<string[]>; install?: 'auto' | false | string | PerRepo<string> };
  review?: { generatedPaths?: string[]; botAuthors?: string[]; fixNits?: boolean; final?: boolean; skills?: PerRepo<string[]> };
  hooks?: { onExit?: string | null; onMerged?: string | null };
  terminalApp?: string;
  claudeBin?: string;
  agents?: Record<string, Partial<AgentProfile>>;
  defaultAgent?: string;
  stageAgents?: Partial<Record<State, string>>;
  paperclip?: PaperclipConfig | null;
  resumeStarted?: { enabled?: boolean; stateNames?: string[]; idleHours?: number; scanEveryMin?: number };
  triage?: { enabled?: boolean; autoClose?: boolean };
  merge?: { enabled?: boolean; approvers?: string[]; method?: 'squash' | 'merge' | 'rebase'; qaVerdicts?: string[]; label?: string; okComment?: string; holdComment?: string };
  usageGate?: { enabled?: boolean; fiveHour?: number; sevenDay?: number };
  skipLabels?: string[];
  blockers?: { doneStateNames?: string[] };
  planGate?: { enabled?: boolean; approvalLabel?: string };
  qa?: {
    enabled?: boolean; adapter?: string; budgetUsd?: number; maxQaRounds?: number; provisionEnv?: boolean; maxEnvs?: number;
    draftUntilPass?: boolean; lowValueSkip?: boolean; uiPaths?: PerRepo<string[]>; skipTestsOnly?: boolean; stallMin?: number;
    reclaimIdleEnvs?: boolean; skipUnchanged?: boolean; report?: { enabled?: boolean };
    [adapterOption: string]: unknown;
  };
  release?: { enabled?: boolean; repos?: string[]; stages?: ReleaseStageConfig[]; checksAt?: number[]; monitorSkill?: string; usesSlot?: boolean };
  stacking?: { enabled?: boolean };
  rebase?: { enabled?: boolean; pushNoVerify?: boolean };
  jobs?: { replyBin?: string; replyModel?: string };
  stageModels?: Partial<Record<State, string>>;
  worktrees?: { enabled?: boolean; root?: string };
  linearSync?: { enabled?: boolean; statusComment?: boolean; stateMap?: Partial<Record<State, string>> };
  prReview?: { enabled?: boolean; repos?: string[]; ignoreAuthors?: string[]; requireLabel?: string | null; repoMap?: Record<string, string> };
}

function readRawConfig(): RawConfig {
  try { return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as RawConfig; }
  catch { return {}; }
}

/** A finite number from config, else the default. */
const num = (v: unknown, def: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : def);

// The folder (monorepo, or a directory of repos) issues are routed into: labelMap dirs
// are relative to it and its .env is read. This tool lives outside it.
// env override → config `workspaceRoot` → default.
const RAW_CONFIG = readRawConfig();
const WORKSPACE_SETTING = process.env.ISSUE_MINER_WORKSPACE_ROOT ?? RAW_CONFIG.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
export const WORKSPACE_ROOT = resolve(expandHome(WORKSPACE_SETTING ?? HOME_DIR));
// Default GitHub owner (org or user): lets `repo#N` stand for `<owner>/repo#N` and scopes
// the triage PR search. Optional.
export const GITHUB_OWNER = process.env.ISSUE_MINER_GITHUB_OWNER ?? RAW_CONFIG.githubOwner ?? null;
export const STATE_DIR = process.env.ISSUE_MINER_STATE_DIR
  ? resolve(process.env.ISSUE_MINER_STATE_DIR)
  : resolve(HOME_DIR, 'state');
export const QUEUE_PATH = resolve(STATE_DIR, 'queue.json');
export const SEEN_PATH = resolve(STATE_DIR, 'seen.json');

// From <workspaceRoot>/.env take only our own keys: the rest (e.g. a GITHUB_TOKEN meant
// for docker builds) would leak into every agent session and `gh` call.
// ISSUE_MINER_DOTENV=0 reads neither (tests: never a developer's real key).
if (process.env.ISSUE_MINER_DOTENV !== '0') {
  loadEnvKeys(resolve(WORKSPACE_ROOT, '.env'), (key) => key === 'LINEAR_API_KEY' || key.startsWith('ISSUE_MINER_'));
  dotenv.config({ path: resolve(HOME_DIR, '.env'), override: true, quiet: true });
}

function loadEnvKeys(path: string, accept: (key: string) => boolean): void {
  let parsed: Record<string, string>;
  try { parsed = dotenv.parse(readFileSync(path)); } catch { return; }
  for (const [key, value] of Object.entries(parsed)) {
    if (accept(key) && process.env[key] === undefined) process.env[key] = value;
  }
}

const DEFAULT_AGENT_PROFILE: AgentProfile = { bin: 'claude', args: [], headlessArgs: [], promptMode: 'positional' };

export function expandHome(p: string): string;
export function expandHome(p: string | null | undefined): string | null | undefined;
export function expandHome(p: string | null | undefined): string | null | undefined {
  return p && p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
}

export function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`config not found at ${CONFIG_PATH} — run \`issue-miner init\` to create it (or set ISSUE_MINER_CONFIG / ISSUE_MINER_HOME)`);
  }
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as RawConfig;
  if (!WORKSPACE_SETTING) {
    throw new Error(`workspaceRoot is not set — add "workspaceRoot": "~/path/to/your/repos" to ${CONFIG_PATH}`);
  }
  if (!process.env.LINEAR_API_KEY) {
    throw new Error(`LINEAR_API_KEY missing — set it in ${resolve(HOME_DIR, '.env')} (or ${resolve(WORKSPACE_ROOT, '.env')})`);
  }

  // Back-compat: if config has only `claudeBin`, synthesize an agent profile.
  const claudeBinOverride = process.env.ISSUE_MINER_CLAUDE_BIN ?? cfg.claudeBin;
  const agents: Record<string, Partial<AgentProfile>> = cfg.agents ?? {
    claude: { ...DEFAULT_AGENT_PROFILE, bin: claudeBinOverride ?? 'claude' },
  };
  const defaultAgentName =
    process.env.ISSUE_MINER_AGENT ?? cfg.defaultAgent ?? Object.keys(agents)[0] ?? 'claude';
  const profile = agents[defaultAgentName];
  if (!profile) {
    throw new Error(`Unknown agent profile "${defaultAgentName}". Known: ${Object.keys(agents).join(', ')}`);
  }
  const agent: AgentProfile & { name: string } = { name: defaultAgentName, ...DEFAULT_AGENT_PROFILE, ...profile };

  // Per-stage agent overrides, e.g. { "reviewing": "codex" } for a second opinion.
  const stageAgents = cfg.stageAgents ?? {};
  for (const [stage, name] of Object.entries(stageAgents)) {
    if (!name || !agents[name]) throw new Error(`stageAgents.${stage} → unknown agent profile "${name}"`);
  }

  return {
    apiKey: process.env.LINEAR_API_KEY,
    teamKey: cfg.teamKey ?? null,
    labelMap: cfg.labelMap ?? {},
    fallbackDir: cfg.fallbackDir ?? null,
    allowedStateTypes: cfg.allowedStateTypes ?? ['unstarted', 'started'],
    excludedStateNames: cfg.excludedStateNames ?? [],
    maxConcurrent: num(cfg.maxConcurrent, 1),
    maxFixRounds: num(cfg.maxFixRounds, 2),
    // A stage that follows another (on exit, after QA, after triage) yields a freed slot to the
    // issue that has waited longest for one (lib/slots.js), instead of taking it straight back.
    fairSlots: cfg.fairSlots ?? true,
    // An agent stage alive for longer than this (minutes) is flagged once by the supervisor: a
    // command it ran may hang (0 = off).
    stageMaxMin: num(cfg.stageMaxMin, 60),
    onExitMaxMin: num(cfg.onExitMaxMin, 30),
    // After an issue is finished (merged, released, closed, done, aborted): remove its
    // worktrees (uncommitted changes stashed), its merged local branch and the QA env
    // issue-miner created (lib/cleanup.js). On merge, in reconcile, and every intervalMin in watch.
    cleanup: {
      enabled: cfg.cleanup?.enabled ?? true,
      branches: cfg.cleanup?.branches ?? true,
      intervalMin: num(cfg.cleanup?.intervalMin, 60),
    },
    // Deterministic checks before any LLM review (lib/checks.js): issue-miner runs them after a
    // coding / fixing session; a failure goes back to fixing, a pass tells the reviewer not to
    // re-run them. commands: { "<repo dir>": ["pnpm lint", "pnpm test"], "*": [...] }.
    checks: {
      enabled: cfg.checks?.enabled ?? true,
      timeoutSec: num(cfg.checks?.timeoutSec, 900),
      commands: cfg.checks?.commands ?? {},
      // Install the worktree's dependencies before the checks: "auto" (from the lockfile),
      // false, a command, or { "<repo dir>": cmd, "*": cmd }.
      install: cfg.checks?.install ?? 'auto',
    },
    // The local review ↔ fix loop (lib/generated.js for the generated-file guard).
    review: {
      // Globs (repo-relative) of generated files: never edited by hand; a branch that does
      // gets a blocking finding (revert it) whatever the reviewer said.
      generatedPaths: cfg.review?.generatedPaths ?? [],
      // Authors (name or email substring) whose commits make a file bot-owned, i.e. generated
      // (most of its recent commits are theirs). "[bot]" accounts always count.
      botAuthors: cfg.review?.botAuthors ?? [],
      // The fixer also fixes cheap nits (wording, comments, docblocks) instead of leaving
      // them for the next reviewer to find again.
      fixNits: cfg.review?.fixNits ?? true,
      // Before the PR goes to you (QA passed, partial with nothing failing, or skipped): a fresh
      // session runs the repo's review skill on the PR as it is, one fix round (pushed) and a
      // short follow-up check, then the PR is marked ready.
      final: cfg.review?.final ?? true,
      // Review skills to run per repo ({ "my": ["wr-review"] }); default: the repo's orchestrator
      // review skill (one that runs .claude/agents reviewers) alone, else every *-review skill.
      skills: cfg.review?.skills ?? {},
    },
    hooks: cfg.hooks ?? {},
    terminalApp: process.env.ISSUE_MINER_TERMINAL ?? cfg.terminalApp ?? 'iterm',
    agents,
    defaultAgent: defaultAgentName,
    agent,
    stageAgents,
    // Paperclip backend for agent profiles with "backend": "paperclip" (lib/paperclip.js).
    paperclip: cfg.paperclip ?? null,
    // Pick up unfinished work too: started issues (In Progress, In Review…) not tracked by
    // issue-miner, idle for idleHours, resumed from their existing branch / PR via triage.
    resumeStarted: {
      enabled: cfg.resumeStarted?.enabled ?? false,
      stateNames: cfg.resumeStarted?.stateNames ?? ['In Progress', 'In Review'],
      idleHours: cfg.resumeStarted?.idleHours ?? 12,
      scanEveryMin: cfg.resumeStarted?.scanEveryMin ?? 60,
    },
    triage: {
      enabled: cfg.triage?.enabled ?? true,
      // already-done with evidence → move the issue to the stateMap "done" state.
      autoClose: cfg.triage?.autoClose ?? true,
    },
    // Merge a PR once a listed approver approved its current head, checks are green and QA
    // passed (see lib/merge.js). Off unless enabled with at least one approver.
    merge: {
      enabled: cfg.merge?.enabled ?? false,
      approvers: cfg.merge?.approvers ?? [],
      method: cfg.merge?.method ?? 'squash',
      // Optional QA gate (e.g. ["PASS"]); none by default: the approver's OK decides.
      qaVerdicts: cfg.merge?.qaVerdicts ?? [],
      // PR label an approver adds to say "merge it" (they can't approve PRs opened as them).
      label: cfg.merge?.label ?? 'agent:merge',
      // …or an approver's PR comment (also a "Comment" review body); /hold withdraws it.
      okComment: cfg.merge?.okComment ?? '/approved',
      holdComment: cfg.merge?.holdComment ?? '/hold',
    },
    // Hold new automatic launches while the Claude plan is near a limit (lib/usage.js):
    // the 5-hour window at fiveHour% or the 7-day one at sevenDay%. Held stages wait
    // (awaitingSlot) and start once the window resets. Manual `start` asks first.
    usageGate: {
      enabled: cfg.usageGate?.enabled ?? true,
      fiveHour: cfg.usageGate?.fiveHour ?? 90,
      sevenDay: cfg.usageGate?.sevenDay ?? 95,
    },
    // Issues never auto-queued (research, runbooks…); parent issues are skipped too.
    skipLabels: cfg.skipLabels ?? ['agent:skip'],
    // A blocker in one of these Linear states no longer blocks (besides completed / canceled).
    blockers: {
      doneStateNames: cfg.blockers?.doneStateNames ?? ['To Release'],
    },
    planGate: {
      enabled: cfg.planGate?.enabled ?? false,
      approvalLabel: cfg.planGate?.approvalLabel ?? 'agent:approved',
    },
    // E2E QA after the PR is open. Where and how is the adapter's job (lib/qa-adapter.js);
    // its own options live in the same `qa` block and are passed through as is.
    qa: {
      ...(cfg.qa ?? {}),
      enabled: cfg.qa?.enabled ?? false,
      adapter: cfg.qa?.adapter ?? 'command',
      budgetUsd: cfg.qa?.budgetUsd ?? 20,
      maxQaRounds: num(cfg.qa?.maxQaRounds, 1),
      // Envs the adapter creates for PRs (adapters with supportsEnvs); deleted on merge/close.
      provisionEnv: cfg.qa?.provisionEnv ?? false,
      maxEnvs: num(cfg.qa?.maxEnvs, 2),
      // Open the PR as a draft and mark it ready for review only once E2E QA passes (or QA
      // has nothing to test); any other outcome leaves it a draft for a person.
      draftUntilPass: cfg.qa?.draftUntilPass ?? true,
      // The briefing may judge E2E QA not worth it for a small, self-contained, well-tested
      // change (lib/qa-value.js). Linear labels qa:required / qa:skip override it.
      lowValueSkip: cfg.qa?.lowValueSkip ?? true,
      // Globs of UI code per repo ({ "<repo dir>": ["web/**"], "*": [...] }): the briefing is told
      // which UI files the diff touches when it decides whether E2E QA is worth it.
      uiPaths: cfg.qa?.uiPaths ?? {},
      // A PR that changes only tests / docs skips QA without a briefing session.
      skipTestsOnly: cfg.qa?.skipTestsOnly ?? true,
      // A QA run with no output for this long is flagged by the supervisor (left running; 0 = off).
      stallMin: num(cfg.qa?.stallMin, 60),
      // At the cap, delete the env of an issue whose QA already finished (idle, waiting on
      // a person) to make room, oldest first. Jobs' envs and issues in QA are never touched.
      reclaimIdleEnvs: cfg.qa?.reclaimIdleEnvs ?? true,
      // No QA run on a PR head that already got a real verdict (start --force overrides).
      skipUnchanged: cfg.qa?.skipUnchanged ?? true,
      // After each run with a real verdict: post the result as a comment on the PR.
      // A public GitHub action, so off unless turned on.
      report: { enabled: cfg.qa?.report?.enabled ?? false },
    },
    // After the merge: follow the PR through its deploys (lib/release.js). Each stage waits for
    // a GitHub Actions job matching `deployJob` on a commit containing the change (`trigger:
    // "merge"`: the merge commit onwards; `"release"`: the first release tag containing it),
    // then runs short monitoring sessions `checksAt` minutes after the deploy. A regression
    // stops the issue at release-failed and needs you (`release-fix <ID>` drafts a revert/fix PR).
    release: {
      enabled: cfg.release?.enabled ?? false,
      // owner/repo list; empty = every repo.
      repos: cfg.release?.repos ?? [],
      stages: (cfg.release?.stages ?? [
        { name: 'staging', trigger: 'merge', deployJob: 'deploy-staging' },
        { name: 'production', trigger: 'release', deployJob: 'deploy-production' },
      ] as ReleaseStageConfig[]).map((s) => ({
        name: s.name,
        trigger: (s.trigger === 'release' ? 'release' : 'merge') as 'merge' | 'release',
        deployJob: s.deployJob ?? `deploy-${s.name}`,
        workflows: s.workflows ?? [],
        tagPattern: s.tagPattern ?? null,
        // Extra lines for the monitoring session (where this stage's logs, cluster… are).
        notes: s.notes ?? null,
        // No deploy seen this long after the merge / the release tag: needs you.
        deployTimeoutMin: s.deployTimeoutMin ?? 120,
      })),
      // Minutes after the deploy finished at which a monitoring session checks it.
      checksAt: cfg.release?.checksAt ?? [0, 30],
      // The monitoring skill the session follows (empty: the prompt's own procedure).
      monitorSkill: cfg.release?.monitorSkill ?? 'monitor-release',
      // Monitoring sessions are short and time-bound: they do not take a concurrency slot.
      usesSlot: cfg.release?.usesSlot ?? false,
    },
    // Open PRs GitHub reports as conflicting: rebase them on their base branch (lib/rebase.js).
    // issue-miner tries a plain rebase first; on conflicts a pr-rebasing session resolves them
    // locally and issue-miner pushes (--force-with-lease on the head it saw). Off by default.
    // Blocked issues start on top of a blocker whose PR is open and QA-checked (PASS, PARTIAL,
    // SKIPPED, or QA off) instead of waiting for its merge (lib/stack.js). Off by default.
    stacking: {
      enabled: cfg.stacking?.enabled ?? false,
    },
    rebase: {
      enabled: cfg.rebase?.enabled ?? false,
      // Push the rebase with --no-verify: skip the repo's pre-push hook (CI checks the PR).
      pushNoVerify: cfg.rebase?.pushNoVerify ?? false,
    },
    // One-off PR jobs (`review` / `qa`): the headless claude that delivers --reply-to results.
    jobs: {
      replyBin: cfg.jobs?.replyBin ?? 'claude',
      replyModel: cfg.jobs?.replyModel ?? 'haiku',
    },
    // Per-stage model for claude profiles, e.g. { "reviewing": "fable", "opening-pr": "sonnet" }.
    stageModels: cfg.stageModels ?? {},
    worktrees: {
      enabled: cfg.worktrees?.enabled ?? false,
      root: resolve(STATE_DIR, cfg.worktrees?.root ?? 'worktrees'),
    },
    linearSync: {
      enabled: cfg.linearSync?.enabled ?? false,
      statusComment: cfg.linearSync?.statusComment ?? true,
      // lifecycle state → Linear workflow state name; unmapped states leave Linear alone.
      stateMap: cfg.linearSync?.stateMap ?? {},
    },
    prReview: {
      enabled: cfg.prReview?.enabled ?? false,
      repos: cfg.prReview?.repos ?? [],
      ignoreAuthors: cfg.prReview?.ignoreAuthors ?? ['dependabot[bot]', 'renovate[bot]'],
      requireLabel: cfg.prReview?.requireLabel ?? null,
      repoMap: cfg.prReview?.repoMap ?? {},
    },
    // Deprecated — kept for any external consumer; new code should use `agent`.
    claudeBin: agent.bin,
  };
}
