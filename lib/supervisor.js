import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

/**
 * The supervisor: every watch tick (and `reconcile`), compare the lifecycle states that imply a
 * running process with the processes actually running, and fix the drift. A stage's process can
 * die without its follow-up ever running (reboot, a killed terminal, an OOM kill of the wrapper),
 * leaving the issue "running" forever.
 *
 *   session     an agent stage whose wrapper (agent, then on-exit) is gone while the issue is
 *               still in that stage: replay on-exit with the session's result (its exit code
 *               from the log), or — no result, the session was killed — relaunch the stage once,
 *               then hand it to a person.
 *   qa          a QA run / env creation whose wrapper is gone while the issue still waits on it:
 *               replay its callback (qa-done reads the verdict from the log; qa-provisioned checks
 *               the env).
 *   qa-stalled  a QA run still alive with no output for qa.stallMin: flagged once, left running.
 *   session-long  an agent stage alive for longer than stageMaxMin (a command that hangs): flagged once.
 *   on-exit-long  a stage's on-exit still running after onExitMaxMin (e.g. a QA start waiting on a
 *               local env that never comes up): handed to a person once.
 *
 * A session whose on-exit already ran (session.exitedAt) is never replayed: an on-exit that
 * stopped on "needs you" leaves the issue in its stage on purpose.
 *
 * Only launches that recorded a pid are checked (headless sessions, QA processes).
 */

// A process just launched: its pid may not be recorded / visible yet.
const GRACE_MS = Number(process.env.ISSUE_MINER_SUPERVISOR_GRACE_MS) || 60_000;
const TAIL = 64 * 1024;

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** The session's final result from its stream-json log: { isError } or null (none: killed). */
export function sessionResult(logPath) {
  if (!logPath || !existsSync(logPath)) return null;
  const { size } = statSync(logPath);
  const start = Math.max(0, size - TAIL);
  const fd = openSync(logPath, 'r');
  let text;
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
  } finally { closeSync(fd); }
  const lines = text.split('\n').filter((l) => l.startsWith('{') && l.includes('"type":"result"'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]);
      if (r.type === 'result') return { isError: Boolean(r.is_error) || (r.subtype && r.subtype !== 'success') };
    } catch { /* a cut line */ }
  }
  return null;
}

function age(iso, now) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? now - t : Infinity;
}

/**
 * Drift to fix: [{ id, kind, action, rc?, reason }]. Pure but for `alive`, `result`, `mtime`.
 *   action: 'on-exit' (replay with rc) | 'relaunch' | 'needs-human' | 'qa-done' | 'qa-provisioned' | 'flag'
 */
export function findDrift(lifecycle, {
  agentStages,
  now = Date.now(),
  alive = pidAlive,
  result = sessionResult,
  mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return null; } },
  paused = () => false,
  stallMin = 60,
  stageMaxMin = 60,
  onExitMaxMin = 30,
  maxRelaunches = 1,
} = {}) {
  const out = [];
  for (const [id, lc] of Object.entries(lifecycle)) {
    if (!lc?.state || paused(id)) continue;
    const s = lc.session;
    if (agentStages.has(lc.state) && s?.exitedAt && s.stage === lc.state) {
      if (onExitMaxMin > 0 && !s.onExitFlagged && s.onExitPid && alive(s.onExitPid) && age(s.exitedAt, now) > onExitMaxMin * 60_000) {
        out.push({ id, kind: 'on-exit-long', action: 'flag-on-exit', reason: `the ${lc.state} stage's follow-up has run for ${Math.round(age(s.exitedAt, now) / 60_000)}m (pid ${s.onExitPid}) without moving the issue: it may hang — \`issue-miner logs ${id}\`` });
      }
      continue;
    }
    if (agentStages.has(lc.state) && !lc.awaitingSlot && s?.pid && s.stage === lc.state && age(s.startedAt, now) > GRACE_MS && !alive(s.pid)) {
      const r = result(s.logPath);
      if (r) {
        out.push({ id, kind: 'session', action: 'on-exit', rc: r.isError ? 1 : 0, run: s.run, reason: `the ${lc.state} session ended (${r.isError ? 'with an error' : 'cleanly'}) but its on-exit never ran` });
      } else if ((lc.supervisor?.stage === lc.state ? lc.supervisor.relaunches ?? 0 : 0) < maxRelaunches) {
        out.push({ id, kind: 'session', action: 'relaunch', reason: `the ${lc.state} session's process is gone with no result (killed, or the machine restarted)` });
      } else {
        out.push({ id, kind: 'session', action: 'needs-human', reason: `the ${lc.state} session died again with no result after a relaunch` });
      }
      continue;
    }
    // Alive but running far longer than a stage should (a command that hangs): flag it once.
    if (agentStages.has(lc.state) && s?.pid && s.stage === lc.state && stageMaxMin > 0 && !s.longFlagged
      && age(s.startedAt, now) > stageMaxMin * 60_000 && alive(s.pid)) {
      out.push({ id, kind: 'session-long', action: 'flag-session', reason: `the ${lc.state} session has run for ${Math.round(age(s.startedAt, now) / 60_000)}m (pid ${s.pid}): a command may hang — \`issue-miner logs ${id}\`` });
      continue;
    }
    if (lc.state === 'qa-running' || lc.state === 'qa-provisioning') {
      const q = lc.qa ?? {};
      if (!q.pid) continue;
      if (age(q.startedAt, now) > GRACE_MS && !alive(q.pid)) {
        out.push({ id, kind: 'qa', action: lc.state === 'qa-running' ? 'qa-done' : 'qa-provisioned', logPath: q.logPath ?? null, reason: `the ${lc.state === 'qa-running' ? 'QA run' : 'QA env creation'} process is gone but its callback never ran` });
        continue;
      }
      if (lc.state === 'qa-running' && stallMin > 0 && !q.stallFlagged && q.logPath) {
        const m = mtime(q.logPath);
        if (m && now - m > stallMin * 60_000 && age(q.startedAt, now) > stallMin * 60_000) {
          out.push({ id, kind: 'qa-stalled', action: 'flag', reason: `the QA run has written nothing for ${Math.round((now - m) / 60_000)}m (still running, pid ${q.pid})` });
        }
      }
    }
  }
  return out;
}
