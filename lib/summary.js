import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE_DIR } from './config.js';
import { summarizeLog, formatDuration } from './session-log.js';
import { prRef } from './links.js';

/**
 * What happened in a time window, built from the activity feed + lifecycle:
 * PRs opened / merged, Linear issues moved, QA verdicts, what needs a human,
 * what is still running, and what it cost.
 */
export function buildSummary(events, lifecycle, { from, to = new Date().toISOString() }) {
  const byId = new Map();
  const issue = (id) => {
    if (!byId.has(id)) {
      const lc = lifecycle[id] ?? {};
      byId.set(id, {
        id,
        title: lc.title ?? '',
        url: lc.url ?? null,
        prUrl: lc.prUrl ?? null,
        state: lc.state ?? null,
        attention: lc.attention ?? null,
        qa: lc.qa?.verdict ?? null,
        stages: [],
        linear: [],
        prOpened: false,
        merged: false,
        sessions: 0,
        cost: 0,
        costKnown: false,
      });
    }
    return byId.get(id);
  };

  for (const e of events) {
    if (!e.id || e.id === 'usage') continue; // 'usage': the Claude usage gate, not an issue
    const it = issue(e.id);
    if (e.type === 'state') {
      if (!it.stages.length && e.from) it.stages.push(e.from);
      it.stages.push(e.to);
      if (e.to === 'merged') it.merged = true;
    } else if (e.type === 'linear') {
      it.linear.push(e.to);
    } else if (e.type === 'info' && e.prUrl) {
      it.prOpened = true;
      it.prUrl = e.prUrl;
    } else if (e.type === 'launch') {
      it.sessions += 1;
      const cost = e.logPath ? summarizeLog(e.logPath)?.cost : null;
      if (cost != null) { it.cost += cost; it.costKnown = true; }
    }
  }

  const issues = [...byId.values()];
  // Older feeds have no "PR opened" event: an issue that left opening-pr with a PR opened it here.
  for (const i of issues) {
    if (!i.prOpened && i.prUrl && i.stages.slice(0, -1).includes('opening-pr')) i.prOpened = true;
  }
  return {
    from,
    to,
    issues,
    prsOpened: issues.filter((i) => i.prOpened),
    merged: issues.filter((i) => i.merged),
    closedAsDone: issues.filter((i) => i.stages.includes('done')),
    linearUpdated: issues.filter((i) => i.linear.length),
    needsYou: issues.filter((i) => i.attention),
    running: issues.filter((i) => i.state && !['pr-open', 'merged', 'closed', 'done', 'aborted', 'on-hold', 'failed', 'awaiting-approval'].includes(i.state)),
    cost: issues.reduce((sum, i) => sum + i.cost, 0),
    sessions: issues.reduce((sum, i) => sum + i.sessions, 0),
  };
}

function window(s) {
  const fmt = (iso) => new Date(iso).toLocaleString('en-GB', { hour12: false, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const secs = Math.max(0, Math.round((new Date(s.to) - new Date(s.from)) / 1000));
  return `${fmt(s.from)} → ${fmt(s.to)} (${formatDuration(secs)})`;
}

function stagePath(i) {
  // Collapse loops for readability: coding → reviewing → fixing → reviewing → … stays as is, but cap length.
  const path = i.stages.length > 9 ? [...i.stages.slice(0, 4), '…', ...i.stages.slice(-4)] : i.stages;
  return path.join(' → ');
}

/** Terminal rendering. `c` is a chalk-like styler (identity functions for plain text). */
export function renderSummaryText(s, c) {
  const out = [];
  out.push(c.bold(`\n══ issue-miner session · ${window(s)} ══`));
  if (!s.issues.length) {
    out.push(c.dim('  Nothing happened in this window.'));
    return out.join('\n');
  }

  out.push(c.bold(`\nPRs opened (${s.prsOpened.length})`));
  for (const i of s.prsOpened) out.push(`  ${c.magenta(prRef(i.prUrl).padEnd(16))} ${i.prUrl}\n  ${' '.repeat(16)} ${c.dim(`${i.id} · ${i.title}`)}`);
  if (!s.prsOpened.length) out.push(c.dim('  none'));

  if (s.merged.length) {
    out.push(c.bold(`\nMerged (${s.merged.length})`));
    for (const i of s.merged) out.push(`  ${c.green(prRef(i.prUrl).padEnd(16))} ${i.prUrl ?? ''}  ${c.dim(i.id)}`);
  }

  if (s.closedAsDone.length) {
    out.push(c.bold(`\nClosed as already done (${s.closedAsDone.length})`));
    for (const i of s.closedAsDone) out.push(`  ${c.green(i.id.padEnd(9))} ${i.url ?? ''}\n  ${' '.repeat(9)} ${c.dim(i.title)}`);
  }

  out.push(c.bold(`\nLinear issues (${s.issues.length} worked on, ${s.linearUpdated.length} status updated)`));
  for (const i of s.issues) {
    out.push(`  ${c.bold(i.id.padEnd(9))} ${i.url ?? ''}`);
    out.push(`  ${' '.repeat(9)} ${c.dim(i.title)}`);
    const facts = [
      i.stages.length ? `stages: ${stagePath(i)}` : `now: ${i.state ?? '?'}`,
      i.linear.length ? `Linear → ${i.linear.join(' → ')}` : null,
      i.prUrl ? `PR ${prRef(i.prUrl)}` : null,
      i.qa ? `QA ${i.qa}` : null,
      i.sessions ? `${i.sessions} session(s)${i.costKnown ? ` · $${i.cost.toFixed(2)}` : ''}` : null,
    ].filter(Boolean);
    out.push(`  ${' '.repeat(9)} ${c.cyan(facts.join(' · '))}`);
  }

  if (s.needsYou.length) {
    out.push(c.bold(c.red(`\nNeeds you (${s.needsYou.length})`)));
    for (const i of s.needsYou) out.push(`  ${c.bold(i.id.padEnd(9))} ${c.red(`⚠ ${i.attention}`)}`);
  }
  if (s.running.length) {
    out.push(c.bold(`\nStill in progress (${s.running.length})`) + c.dim(' — sessions keep running; next `issue-miner watch` picks up where they leave off'));
    out.push(`  ${s.running.map((i) => `${i.id} (${i.state})`).join(' · ')}`);
  }
  out.push(c.dim(`\n${s.sessions} agent session(s) launched${s.cost ? ` · ~$${s.cost.toFixed(2)} spent (finished sessions)` : ''}`));
  return out.join('\n');
}

export function renderSummaryMarkdown(s) {
  const lines = [`# issue-miner session · ${window(s)}`, ''];
  lines.push(`## PRs opened (${s.prsOpened.length})`, '');
  for (const i of s.prsOpened) lines.push(`- [${prRef(i.prUrl)}](${i.prUrl}) — [${i.id}](${i.url}) ${i.title}`);
  if (!s.prsOpened.length) lines.push('_none_');
  if (s.merged.length) {
    lines.push('', `## Merged (${s.merged.length})`, '');
    for (const i of s.merged) lines.push(`- [${prRef(i.prUrl)}](${i.prUrl}) — ${i.id}`);
  }
  if (s.closedAsDone.length) {
    lines.push('', `## Closed as already done (${s.closedAsDone.length})`, '');
    for (const i of s.closedAsDone) lines.push(`- [${i.id}](${i.url}) ${i.title}`);
  }
  lines.push('', `## Linear issues (${s.issues.length} worked on, ${s.linearUpdated.length} status updated)`, '');
  for (const i of s.issues) {
    const bits = [
      i.stages.length ? `stages: ${stagePath(i)}` : `now: ${i.state ?? '?'}`,
      i.linear.length ? `Linear → ${i.linear.join(' → ')}` : null,
      i.prUrl ? `PR [${prRef(i.prUrl)}](${i.prUrl})` : null,
      i.qa ? `QA ${i.qa}` : null,
      i.costKnown ? `$${i.cost.toFixed(2)}` : null,
    ].filter(Boolean);
    lines.push(`- [${i.id}](${i.url}) ${i.title}  `, `  ${bits.join(' · ')}`);
  }
  if (s.needsYou.length) {
    lines.push('', `## Needs you (${s.needsYou.length})`, '');
    for (const i of s.needsYou) lines.push(`- **${i.id}**: ${i.attention}`);
  }
  if (s.running.length) lines.push('', `## Still in progress`, '', s.running.map((i) => `${i.id} (${i.state})`).join(' · '));
  lines.push('', `_${s.sessions} agent session(s) · ~$${s.cost.toFixed(2)} spent (finished sessions)_`, '');
  return lines.join('\n');
}

/** Save the markdown summary under state/summaries/; returns its path. */
export function saveSummary(s) {
  const dir = resolve(STATE_DIR, 'summaries');
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `${s.from.replace(/[:.]/g, '-')}.md`);
  writeFileSync(path, renderSummaryMarkdown(s));
  return path;
}
