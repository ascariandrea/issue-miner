/**
 * Linear label lookup + mutation helpers.
 *
 * Labels in Linear can be team-scoped or workspace-scoped. We fetch both and
 * prefer team-scoped matches when both exist with the same name.
 */

export async function fetchAvailableLabels(client, teamKey) {
  const out = new Map();

  if (teamKey) {
    const teams = await client.teams({ filter: { key: { eq: teamKey } }, first: 1 });
    const team = teams.nodes[0];
    if (team) {
      const teamLabels = await team.labels();
      for (const l of teamLabels.nodes) {
        out.set(l.name, { id: l.id, name: l.name, scope: 'team' });
      }
    }
  }

  // Workspace labels (no team) — only add if not already provided by a team label
  const workspaceLabels = await client.issueLabels({ filter: { team: { null: true } }, first: 250 });
  for (const l of workspaceLabels.nodes) {
    if (!out.has(l.name)) out.set(l.name, { id: l.id, name: l.name, scope: 'workspace' });
  }

  return out;
}

export async function addLabelToIssue(client, issueId, labelId) {
  const issue = await client.issue(issueId);
  const existing = await issue.labels();
  const ids = existing.nodes.map((l) => l.id);
  if (ids.includes(labelId)) return false;
  await client.updateIssue(issueId, { labelIds: [...ids, labelId] });
  return true;
}
