/**
 * The shapes issue-miner keeps on disk: an issue's lifecycle record (state/lifecycle.json),
 * its release record and the event log. Written from the code that sets them and the fields
 * found in real state files; fields set by code not yet in TypeScript are optional.
 */
import type { State } from './states.js';
import type { loadConfig } from './config.js';

export type { State } from './states.js';

/** The loaded config (lib/config.js loadConfig): defaults filled in. */
export type Config = ReturnType<typeof loadConfig>;

/** An ISO 8601 timestamp, as `new Date().toISOString()` writes it. */
export type IsoTime = string;

/** One state change, appended by upsertLifecycle. */
export interface HistoryEntry {
  state: State;
  at: IsoTime;
}

/** The agent session of the current stage (lib/stages.js, lib/commands/callbacks.js). */
export interface StageSession {
  run: string;
  stage: State;
  startedAt: IsoTime;
  pid?: number;
  logPath?: string | null;
  exitedAt?: IsoTime;
  exitRc?: number;
  onExitPid?: number;
}

/** The last QA verdict and its run. */
export interface QaResult {
  verdict?: string;
  reason?: string;
  report?: string;
  runDir?: string;
  finishedAt?: IsoTime;
  stats?: unknown;
  pid?: number;
  stallFlagged?: boolean;
  /** The running QA process's log (qa-running). */
  logPath?: string;
  startedAt?: IsoTime;
  args?: string[];
}

/** The QA env issue-miner created for the issue (a branch-deploy env). */
export interface QaEnv {
  name: string;
  ns?: string;
  created?: boolean;
  repo?: string;
  branch?: string;
  projects?: string[];
  logPath?: string;
  startedAt?: IsoTime;
  deletedAt?: IsoTime;
  goneAt?: IsoTime;
  pid?: number;
  deleteHint?: string | null;
}

/** A deploy of a release stage, as GitHub Actions reported it (lib/release.js). */
export interface ReleaseDeploy {
  status: 'running' | 'success' | string;
  sha: string;
  jobs?: { name: string; url?: string; conclusion?: string | null; status?: string }[];
  finishedAt?: IsoTime;
}

/** One post-deploy check (lib/on-exit.js). */
export interface ReleaseCheck {
  at: IsoTime;
  verdict: 'ok' | 'regression' | 'inconclusive' | string;
  summary: string;
  findings: unknown[];
  suspectedCause: string | null;
}

/** A release stage that is over: deployed and checked, skipped, or closed by hand. */
export interface ReleaseStageDone {
  stage: string;
  tag?: string | null;
  deploy?: ReleaseDeploy | null;
  checks?: ReleaseCheck[];
  checksSkipped?: true;
  noDeploy?: boolean;
  byHand?: true;
}

/**
 * Where the merged change is on its way to production (lib/cli/release-flow.js). `phase` is
 * what the current stage waits for; null once every stage is done.
 */
export interface ReleaseRecord {
  repo: string;
  prUrl: string;
  base?: string;
  mergeSha?: string;
  mergedAt?: IsoTime;
  stage: string;
  phase: 'tag' | 'deploy' | 'monitor' | null;
  since?: IsoTime;
  tag: string | null;
  tagSha?: string | null;
  tagUrl?: string;
  deploy: ReleaseDeploy | null;
  checks: ReleaseCheck[];
  checksTotal?: number;
  checksSkipped: boolean;
  checkedAt?: IsoTime;
  nextCheckAt: IsoTime | null;
  lastError?: string | null;
  history: ReleaseStageDone[];
  workflowsChecked?: string;
  manualCheck?: boolean;
  noDeploy?: boolean;
  /** The draft revert / fix PR for a regression (release-fixing). */
  fixPr?: { url: string; kind: string | null; summary: string | null; at: IsoTime } | null;
  /** Why the release failed when it was not a check (e.g. the deploy). */
  failure?: Partial<ReleaseCheck>;
}

/** A release tracking start that failed (GitHub did not answer): watch tries again. */
export interface ReleaseStart {
  failedAt: IsoTime;
  tries: number;
  error: string;
}

/** A PR this one is stacked on (lib/stack.js). */
export interface StackParent {
  id: string;
  branch: string;
  base: string;
  head?: string | null;
  prUrl?: string;
  repoTop?: string;
  sameRepo: boolean;
  merged?: boolean;
}

/** An issue as issue-miner tracks it: one entry of state/lifecycle.json. */
export interface LifecycleRecord {
  state: State;
  history: HistoryEntry[];
  fixRound: number;

  // From Linear
  title?: string;
  url?: string;
  description?: string;
  linearId?: string;
  linearState?: string;
  linearProject?: { id?: string; name: string; url?: string; status?: string; statusName?: string } | null;
  labels?: string[];
  priority?: number;
  sortOrder?: number;
  comments?: { at: IsoTime; author: string; body: string }[];
  attachments?: { title: string; url: string }[];
  blockedBy?: string[];

  // Where the work happens
  agent?: string;
  projectAbs?: string;
  projectRel?: string;
  workdirAbs?: string;
  workdirRel?: string;
  repoTop?: string;
  branch?: string;
  pushBranch?: string | null;
  worktreePath?: string;
  worktreeError?: string | null;
  externalWorktree?: { alias: string; at: IsoTime; owner: string; service: string } | null;
  routePinned?: boolean;
  routePinnedNote?: string | null;
  stackOn?: StackParent[] | null;

  // The current stage
  session?: StageSession;
  awaitingSlot?: boolean;
  awaitingSince?: IsoTime | null;
  attention?: string | null;
  onHold?: string;
  supervisor?: { at: IsoTime; relaunches: number; stage: State };
  resumedFrom?: { branch: string; linearState: string | null; stage: State | string };
  triage?: { verdict: string; summary: string; evidence?: unknown } | null;

  // Review and fixes
  /** What the next review verifies (round: the fix round, or 'final' for the final review's). */
  lastReview?: { round: number | 'final'; head: string; findings: unknown[] } | null;
  reviewSummary?: string | null;
  reviewOpen?: boolean;
  reviewNeedsHuman?: string[] | null;
  reviewRequired?: string[];
  reviewRetry?: string[] | null;
  lastReviewSeenAt?: IsoTime;
  /** The final review's outcome; fixable / nits / needsHuman are counts. */
  finalReview?: { at: IsoTime; round: number; head: string | null; summary: string | null; issues: unknown[]; nits: number; fixable: number; needsHuman: number };
  finalRound?: number;
  lastChecks?: { at: IsoTime; head: string; ok: boolean; results: unknown[] };
  ciWait?: { head: string; since: IsoTime } | null;
  ciFixRound?: number | null;

  // The PR
  prUrl?: string | null;
  prHead?: string | null;
  openPrTries?: number | null;
  readyWhy?: string | null;
  statusCommentId?: string | null;
  rebase?: RebaseRecord;
  mergeOk?: { at: IsoTime; oid: string };

  // QA
  qa?: QaResult;
  qaEnv?: QaEnv;
  qaRound?: number;
  qaHead?: string | null;
  qaTested?: { at: IsoTime; head: string; verdict: string };
  qaLast?: { mode: string; args: string[]; brief: string };
  qaPending?: { args: string[]; brief: string } | null;
  qaForce?: boolean | null;
  qaForceTarget?: string | null;
  qaPausedBase?: string[] | null;
  localQaBroken?: { at: IsoTime; reason: string };

  // After the merge
  release?: ReleaseRecord | null;
  releaseStart?: ReleaseStart | null;
  releaseNotes?: string[];
  cleanupAt?: IsoTime;
  cleanupKept?: string[] | null;
}

/** state/lifecycle.json: issue identifier → record. */
export type Lifecycle = Record<string, LifecycleRecord>;

/**
 * The PR's last rebase on its base branch (lib/cli/pr-flow.js): how it went, and for a stacked
 * PR the blocker it sits on (stackOf / stackHead) and the base to retarget to once it merged.
 */
export interface RebaseRecord {
  at?: IsoTime;
  base?: string;
  branch?: string;
  files?: string[];
  fromHead?: string;
  toHead?: string;
  how?: 'auto' | 'session' | string;
  /** Why it was not rebased; null once a retry worked. */
  failed?: string | null;
  skipped?: string;
  upstream?: string | null;
  stackOf?: string | null;
  stackHead?: string | null;
  retarget?: string | null;
}

/** A fresh record's defaults; upsertLifecycle merges a patch into it. */
export type LifecyclePatch = Partial<LifecycleRecord>;

/** One line of state/events.jsonl (lib/events.js logEvent). */
export interface TownEvent {
  at: IsoTime;
  id: string;
  type: 'state' | 'launch' | 'info' | 'error' | 'attention' | 'deps' | string;
  msg: string;
  stage?: State;
  from?: State;
  to?: State;
  logPath?: string;
  [extra: string]: unknown;
}
