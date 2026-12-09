import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { STATE_DIR } from './config.js';

/**
 * Read headless session logs (state/logs/<ID>-<ts>.log). Claude writes
 * stream-json there (one JSON event per line); the detached wrapper appends
 * the plain-text output of `on-exit` at the end.
 */

const LOGS_DIR = resolve(STATE_DIR, 'logs');

/** All session logs of an issue, oldest first. */
export function listLogs(identifier) {
  if (!existsSync(LOGS_DIR)) return [];
  return readdirSync(LOGS_DIR)
    .filter((f) => f.startsWith(`${identifier}-`) && f.endsWith('.log'))
    .sort()
    .map((f) => resolve(LOGS_DIR, f));
}

export function latestLog(identifier) {
  return listLogs(identifier).at(-1) ?? null;
}

const WORKTREES_PREFIX = new RegExp(`${escapeRe(resolve(STATE_DIR, 'worktrees'))}/[^/\\s]+/`, 'g');
const HOME_PREFIX = new RegExp(escapeRe(homedir()), 'g');

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Worktree paths are long and identical on every line: show them repo-relative.
function shortenPaths(text) {
  return text.replace(WORKTREES_PREFIX, '').replace(HOME_PREFIX, '~');
}

function clip(text, max) {
  const s = shortenPaths(String(text ?? '')).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function describeTool(name, input = {}) {
  switch (name) {
    case 'Bash': {
      // Agents prefix most commands with `cd <workdir> &&`; the cd is noise.
      const cmd = String(input.command ?? '').replace(/^cd\s+\S+\s*&&\s*/, '');
      return `$ ${input.description ? `${input.description} — ` : ''}${cmd}`;
    }
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit': return `${name} ${input.file_path ?? input.notebook_path ?? ''}`;
    case 'Grep': return `Grep "${input.pattern ?? ''}"${input.path ? ` in ${input.path}` : ''}`;
    case 'Glob': return `Glob ${input.pattern ?? ''}`;
    case 'Skill': return `Skill /${input.skill ?? ''} ${input.args ?? ''}`;
    case 'Agent':
    case 'Task': return `${name} → ${input.subagent_type ?? 'agent'}: ${input.description ?? ''}`;
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate': return null; // noise
    default: return `${name} ${JSON.stringify(input)}`;
  }
}

/**
 * Turn one log line into display items:
 *   { kind: 'say' | 'tool' | 'error' | 'done' | 'raw', text, at? }
 */
export function parseLogLine(line, { width = 160 } = {}) {
  if (!line.trim()) return [];
  let ev;
  try { ev = JSON.parse(line); } catch { return [{ kind: 'raw', text: line }]; }

  if (ev.type === 'assistant') {
    const out = [];
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) out.push({ kind: 'say', text: clip(c.text, width * 3) });
      if (c.type === 'tool_use') {
        const d = describeTool(c.name, c.input);
        if (d) out.push({ kind: 'tool', text: clip(d, width) });
      }
    }
    return out;
  }
  if (ev.type === 'user') {
    return (ev.message?.content ?? [])
      .filter((c) => c.type === 'tool_result' && c.is_error)
      .map((c) => ({ kind: 'error', text: clip(typeof c.content === 'string' ? c.content : JSON.stringify(c.content), width) }));
  }
  if (ev.type === 'result') {
    const cost = ev.total_cost_usd != null ? `$${ev.total_cost_usd.toFixed(2)}` : '$?';
    const mins = ev.duration_ms ? `${Math.round(ev.duration_ms / 60000)}m` : '?';
    return [{
      kind: 'done',
      cost: ev.total_cost_usd ?? null,
      text: `session ended · ${ev.subtype ?? ''}${ev.is_error ? ' (error)' : ''} · ${cost} · ${ev.num_turns ?? '?'} turns · ${mins}`,
      final: clip(ev.result ?? '', width * 4),
    }];
  }
  return [];
}

export function parseLog(path, opts) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').flatMap((line) => parseLogLine(line, opts));
}

/**
 * One-line summary of a session for status views:
 *   { lastAction, lastAt, idleSec, tools, errors, cost, done }
 */
export function summarizeLog(path) {
  if (!path || !existsSync(path)) return null;
  const items = parseLog(path, { width: 90 });
  const mtime = statSync(path).mtime;
  const last = [...items].reverse().find((i) => i.kind === 'tool' || i.kind === 'say');
  const done = items.find((i) => i.kind === 'done');
  return {
    lastAction: last ? (last.kind === 'say' ? `“${clip(last.text, 90)}”` : last.text) : '(starting…)',
    lastAt: mtime.toISOString(),
    idleSec: Math.round((Date.now() - mtime.getTime()) / 1000),
    tools: items.filter((i) => i.kind === 'tool').length,
    errors: items.filter((i) => i.kind === 'error').length,
    done: done?.text ?? null,
    cost: done?.cost ?? null,
  };
}

export function formatDuration(sec) {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** The final message of a headless session (`result` of its stream-json), or null. */
export function sessionResultText(path) {
  if (!path || !existsSync(path)) return null;
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const ev = JSON.parse(lines[i]);
      if (ev.type === 'result') return typeof ev.result === 'string' ? ev.result : null;
    } catch { /* plain-text line appended by the wrapper */ }
  }
  return null;
}
