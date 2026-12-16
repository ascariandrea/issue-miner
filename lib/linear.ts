import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { LinearClient } from '@linear/sdk';
import type { Connection, Issue, LinearDocument, Project } from '@linear/sdk';

type IssueFilter = LinearDocument.IssueFilter;

/** A Linear project as issue-miner keeps it (lifecycle `linearProject`, queue items). */
export interface ProjectInfo {
  id: string;
  name: string;
  url: string;
  /** The status type: backlog | planned | started | paused | completed | canceled. */
  status: string | null;
  /** The workspace's own name for the status ("Paused" may be a custom backlog status). */
  statusName: string | null;
}

/** A workflow state: its type (unstarted, started, completed…) and name ("In Review"). */
export interface IssueState { type: string; name: string }

/** An issue as the poll and triage read it (hydrate). */
export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  updatedAt: string;
  state: string | null;
  stateType: string | null;
  team: string | null;
  linearProject: ProjectInfo | null;
  labels: string[];
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority: number;
  sortOrder: number;
  blockedBy: string[];
  childCount: number;
  comments: { author: string; at: string; body: string }[];
  attachments: { title: string; url: string }[];
}

// Node tries each resolved address (IPv6 and IPv4, "happy eyeballs") for only 250 ms by
// default. On a slow or lossy network a connect to api.linear.app takes longer than that,
// every address "times out" in ~0.5 s and fetch throws "fetch failed" where curl would
// have connected. Give each address a realistic connect window.
setDefaultAutoSelectFamilyAttemptTimeout(2500);

/** Connect-phase network errors: the request never reached Linear, so retrying is safe. */
const CONNECT_ERRORS = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** The low-level code behind a Linear SDK "Fetch failed" (err.raw.cause), else null. */
export function networkCause(err: unknown): string | null {
  type Cause = { code?: string; errors?: { code?: string }[] };
  const e = err as { raw?: { cause?: Cause }; cause?: Cause } | null | undefined;
  const cause = e?.raw?.cause ?? e?.cause;
  return cause?.code ?? cause?.errors?.[0]?.code ?? null;
}

export function isConnectError(err: unknown): boolean {
  const code = networkCause(err);
  return code !== null && CONNECT_ERRORS.has(code);
}

/** Run `fn`, retrying connect-phase failures (backoff `delaysMs`). */
export async function withNetworkRetry<T>(fn: () => Promise<T>, delaysMs: number[] = [1000, 4000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= delaysMs.length || !isConnectError(err)) throw err;
      await new Promise((r) => setTimeout(r, delaysMs[i]));
    }
  }
}

export function makeClient(apiKey: string | undefined): LinearClient {
  return new LinearClient({ apiKey });
}

/**
 * Fetch issues assigned to the authenticated user that are still actionable
 * (state types: unstarted, started, backlog) and updated since the given ISO timestamp.
 *
 * `excludedStateNames` removes specific workflow states (e.g. "In Review") that
 * Linear classifies as `started` but should not trigger Claude.
 */
export async function fetchAssignedIssues(client: LinearClient, {
  teamKey,
  since,
  allowedStateTypes = ['unstarted', 'started'],
  excludedStateNames = [],
  stateNames = null,
}: {
  teamKey?: string | null;
  since?: string | number | Date | null;
  allowedStateTypes?: string[];
  excludedStateNames?: string[];
  stateNames?: string[] | null;
}): Promise<LinearIssue[]> {
  const state: NonNullable<IssueFilter['state']> = { type: { in: allowedStateTypes } };
  if (stateNames?.length) {
    state.name = { in: stateNames };
  } else if (excludedStateNames.length) {
    state.name = { nin: excludedStateNames };
  }
  const filter: IssueFilter = {
    assignee: { isMe: { eq: true } },
    state,
  };
  if (teamKey) filter.team = { key: { eq: teamKey } };
  if (since) filter.updatedAt = { gt: new Date(since).toISOString() };

  const nodes = await allNodes(await client.issues({ filter, first: 50 }));
  return Promise.all(nodes.map(hydrate));
}

/**
 * Every node of a paginated connection. The SDK's fetchNext() appends the next
 * page to `nodes` (it does not replace it), so read them once at the end.
 */
async function allNodes<T extends { id: string }>(connection: Connection<T>): Promise<T[]> {
  let conn = connection;
  while (conn.pageInfo.hasNextPage) conn = await conn.fetchNext();
  const seen = new Set<string>();
  return conn.nodes.filter((n) => !seen.has(n.id) && seen.add(n.id));
}

/**
 * { id, name, url, status, statusName } of a Linear project. `status` is the
 * status type (backlog | planned | started | paused | completed | canceled);
 * `statusName` the workspace's own name for it. A "Paused" can be a custom
 * status of type backlog, so a pause is recognised by either (see isProjectPaused).
 */
async function projectInfo(project: Project | null | undefined): Promise<ProjectInfo | null> {
  if (!project) return null;
  let st: { type?: string; name?: string } | null | undefined = null;
  try { st = await project.status; } catch { /* older workspaces: state only */ }
  return { id: project.id, name: project.name, url: project.url, status: st?.type ?? project.state ?? null, statusName: st?.name ?? null };
}

/**
 * Current Linear state { type, name } of each issue identifier: Map<identifier, state>.
 * Used to clear blockers finished outside issue-miner. Unreadable issues are left out.
 */
export async function fetchIssueStates(client: LinearClient, identifiers: Iterable<string>): Promise<Map<string, IssueState>> {
  const out = new Map<string, IssueState>();
  for (const id of new Set(identifiers)) {
    try {
      const st = await (await client.issue(id)).state;
      if (st) out.set(id, { type: st.type, name: st.name });
    } catch { /* deleted or no access: stays blocking */ }
  }
  return out;
}

/** Current { status, statusName } of each project id: Map<id, …>. Unreadable projects are left out. */
export async function fetchProjectStatuses(client: LinearClient, ids: Iterable<string>): Promise<Map<string, Pick<ProjectInfo, 'status' | 'statusName'>>> {
  const out = new Map<string, Pick<ProjectInfo, 'status' | 'statusName'>>();
  for (const id of new Set(ids)) {
    try {
      const info = await projectInfo(await client.project(id));
      if (info) out.set(id, { status: info.status, statusName: info.statusName });
    } catch { /* deleted or no access: keep the last known status */ }
  }
  return out;
}

async function hydrate(issue: Issue): Promise<LinearIssue> {
  const [labels, state, team, project, inverseRelations, commentConn, attachmentConn, children] = await Promise.all([
    issue.labels(),
    issue.state,
    issue.team,
    issue.project,
    issue.inverseRelations(),
    issue.comments({ first: 30 }),
    issue.attachments(),
    issue.children({ first: 50 }),
  ]);

  // The discussion often says what the description doesn't ("done by X", "moved to the admin tool"…).
  const comments = (await Promise.all(commentConn.nodes.map(async (c) => ({
    author: (await c.user)?.name ?? 'someone',
    at: c.createdAt.toISOString(),
    body: c.body ?? '',
  }))))
    .filter((c) => !c.body.startsWith('**🤖 issue-miner**'))
    .sort((a, b) => a.at.localeCompare(b.at));
  const attachments = attachmentConn.nodes.map((a) => ({ title: a.title ?? '', url: a.url }));

  // inverseRelations: relations where THIS issue is the target.
  // For type="blocks": the source `issue` blocks this one → that's our blockedBy.
  const blockedBy: string[] = [];
  for (const rel of inverseRelations.nodes) {
    if (rel.type !== 'blocks') continue;
    const blocker = await rel.issue;
    if (blocker?.identifier) blockedBy.push(blocker.identifier);
  }

  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? '',
    url: issue.url,
    updatedAt: issue.updatedAt.toISOString(),
    state: state?.name ?? null,
    stateType: state?.type ?? null,
    team: team?.key ?? null,
    linearProject: await projectInfo(project),
    labels: labels.nodes.map((l) => l.name),
    priority: issue.priority ?? 0,            // 0=none, 1=urgent, 2=high, 3=medium, 4=low
    sortOrder: issue.sortOrder ?? 0,
    blockedBy,
    childCount: children?.nodes?.length ?? 0,
    comments,
    attachments,
  };
}

/**
 * Diagnostic: fetch assigned issues that are still active (not completed / canceled /
 * duplicate / triage) with state name+type. Paginates fully so nothing is hidden.
 */
export async function fetchAllAssignedRaw(client: LinearClient, { teamKey }: { teamKey?: string | null }): Promise<{ identifier: string; title: string; stateName: string | null; stateType: string | null; labels: string[] }[]> {
  const filter: IssueFilter = {
    assignee: { isMe: { eq: true } },
    state: { type: { in: ['backlog', 'unstarted', 'started'] } },
  };
  if (teamKey) filter.team = { key: { eq: teamKey } };

  const out: Awaited<ReturnType<typeof fetchAllAssignedRaw>> = [];
  for (const issue of await allNodes(await client.issues({ filter, first: 50 }))) {
    const [state, labels] = await Promise.all([issue.state, issue.labels()]);
    out.push({
      identifier: issue.identifier,
      title: issue.title,
      stateName: state?.name ?? null,
      stateType: state?.type ?? null,
      labels: labels.nodes.map((l) => l.name),
    });
  }
  return out;
}

export async function fetchTeamStates(client: LinearClient, teamKey: string | null | undefined): Promise<IssueState[]> {
  if (!teamKey) return [];
  const teams = await client.teams({ filter: { key: { eq: teamKey } }, first: 1 });
  const team = teams.nodes[0];
  if (!team) return [];
  const states = await team.states();
  return states.nodes.map((s) => ({ name: s.name, type: s.type }));
}

/**
 * Project filter from what a user pastes: a project URL
 * (…/project/<slug>-<slugId>/…), its slug, or its name.
 */
export function milestoneIdFrom(project: string | null | undefined): string | null {
  return /milestone-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(project ?? ''))?.[1] ?? null;
}

export function projectFilter(project: string): NonNullable<IssueFilter['project']> {
  const slugId = /\/project\/[^/?#]*-([0-9a-f]{8,})/.exec(project)?.[1]
    ?? /^[a-z0-9-]*-([0-9a-f]{12})$/.exec(project)?.[1];
  return slugId ? { slugId: { eq: slugId } } : { name: { eqIgnoreCase: project } };
}

/**
 * Identifiers of my open issues (any state but done/canceled) carrying one of
 * `labels` and/or in `project` — the scope of `watch --label / --project`.
 */
export async function fetchScopeIdentifiers(client: LinearClient, { teamKey, labels = [], project = null }: { teamKey?: string | null; labels?: string[]; project?: string | null }): Promise<Set<string>> {
  const filter: IssueFilter = {
    assignee: { isMe: { eq: true } },
    state: { type: { in: ['triage', 'backlog', 'unstarted', 'started'] } },
  };
  if (teamKey) filter.team = { key: { eq: teamKey } };
  if (labels.length) filter.labels = { some: { or: labels.map((name) => ({ name: { eqIgnoreCase: name } })) } };
  if (project) {
    filter.project = projectFilter(project);
    // A milestone link (…/overview#milestone-<uuid>) narrows the scope to that milestone.
    const milestone = milestoneIdFrom(project);
    if (milestone) filter.projectMilestone = { id: { eq: milestone } };
  }
  const nodes = await allNodes(await client.issues({ filter, first: 100 }));
  return new Set(nodes.map((n) => n.identifier));
}

export async function fetchIssueByIdentifier(client: LinearClient, identifier: string): Promise<LinearIssue | null> {
  // `issue()` takes the "ENG-798" identifier directly. (Filtering on the number alone
  // matched every team's #798 and could miss ours.)
  let issue: Issue | undefined;
  try {
    issue = await client.issue(identifier.toUpperCase());
  } catch (err) {
    if (/not found|Entity not found/i.test((err as Error).message ?? '')) return null;
    throw err;
  }
  return issue ? hydrate(issue) : null;
}

/** The Linear project of an issue: { id, name, url, status } or null (no project / not found). */
export async function fetchIssueProject(client: LinearClient, identifier: string): Promise<ProjectInfo | null> {
  try {
    const issue = await client.issue(identifier.toUpperCase());
    return await projectInfo(await issue?.project);
  } catch {
    return null;
  }
}
