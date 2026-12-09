import { loadLifecycle, upsertLifecycle } from './lifecycle.js';
import { listJobs, updateJob } from './jobs.js';
import { liveSession } from './active.js';
import { logEvent } from './events.js';
import { qaAdapter } from './qa-adapter.js';

/**
 * Bookkeeping of the QA envs issue-miner created (adapters with supportsEnvs).
 * Envs share a small pool, capped by qa.maxEnvs.
 */

/** States in which an issue may still use its env: QA running, being prepared or fixed. */
const QA_BUSY = new Set(['qa-briefing', 'qa-provisioning', 'qa-running', 'qa-fixing']);

/**
 * The envs issue-miner created that still exist, lifecycle issues' and jobs', except
 * `exceptId`'s. Envs gone from the cluster (expired, deleted by hand) are marked so
 * and free their slot. [{ owner, kind: 'issue' | 'job', env, lc? }]
 */
export function liveCreatedEnvs(exceptId = null) {
  const out = [];
  for (const [id, v] of Object.entries(loadLifecycle())) {
    if (id === exceptId || !v.qaEnv?.created || v.state === 'merged' || v.state === 'closed' || v.state === 'aborted') continue;
    // Being created (or redeployed): its namespace may not exist yet — that is not "gone".
    const creating = v.state === 'qa-provisioning' || v.qa?.verdict === 'PROVISIONING' || v.qaEnv.redeploying;
    if (!creating && qaAdapter.envExists(v.qaEnv) === false) {
      upsertLifecycle(id, { qaEnv: { ...v.qaEnv, created: false, goneAt: new Date().toISOString() } });
      logEvent(id, 'info', `QA env ${v.qaEnv.ns} no longer exists (expired or deleted) — freed its slot`);
      continue;
    }
    out.push({ owner: id, kind: 'issue', env: v.qaEnv, lc: v });
  }
  const seen = new Set(out.map((e) => e.env.ns));
  for (const j of listJobs()) {
    if (j.id === exceptId || !j.qaEnv?.created || seen.has(j.qaEnv.ns)) continue;
    if (qaAdapter.envExists(j.qaEnv) === false) continue;
    seen.add(j.qaEnv.ns);
    out.push({ owner: j.id, kind: 'job', env: j.qaEnv, job: j });
  }
  return out;
}

/**
 * An env nobody is using: its issue finished QA and waits on a person (pr-open,
 * on-hold, failed…), with no session running. Jobs' envs are left alone: a job
 * leaves its env running on purpose, for the person who asked.
 */
function idle(e) {
  return e.kind === 'issue' && !QA_BUSY.has(e.lc.state) && !liveSession(e.owner)
    && !['RUNNING', 'PROVISIONING'].includes(e.lc.qa?.verdict);
}

/**
 * At the cap with qa.reclaimIdleEnvs on: delete the idle env QA finished with longest
 * ago, so `forId` can have one. Returns the envs still live after that.
 */
export function reclaimIdleEnv(live, forId, cfg) {
  if (live.length < cfg.qa.maxEnvs || !cfg.qa.reclaimIdleEnvs) return live;
  const candidates = live.filter(idle)
    .sort((a, b) => String(a.lc.qa?.finishedAt ?? a.env.startedAt ?? '').localeCompare(String(b.lc.qa?.finishedAt ?? b.env.startedAt ?? '')));
  const victim = candidates[0];
  if (!victim) return live;
  const res = qaAdapter.deleteEnv(victim.env);
  if (!res.ok) {
    logEvent(victim.owner, 'error', `could not delete idle QA env ${victim.env.ns} to make room for ${forId}: ${res.out}`);
    return live;
  }
  upsertLifecycle(victim.owner, { qaEnv: { ...victim.env, created: false, deletedAt: new Date().toISOString(), reclaimedFor: forId } });
  const msg = `QA env ${victim.env.ns} deleted to make room for ${forId} (QA ${victim.lc.qa?.verdict ?? 'done'}, issue ${victim.lc.state}; a new QA run recreates it)`;
  logEvent(victim.owner, 'info', msg);
  logEvent(forId, 'info', msg);
  return live.filter((e) => e !== victim);
}

/** "qa-eng-727 (ENG-727 pr-open, QA PARTIAL)" for cap messages. */
export function describeEnvs(live) {
  return live.map((e) => `${e.env.ns} (${e.owner} ${e.kind === 'issue' ? `${e.lc.state}, QA ${e.lc.qa?.verdict ?? '?'}` : `job ${e.job.state}`})`).join(', ');
}

/**
 * A failed env creation leaves a half-built env behind (e.g. one service's workflow
 * failed): useless for QA, but it holds a slot until the PR merges. Delete it now.
 * Not for a failed redeploy of an env that worked before (`env.redeploying`).
 */
export function deleteFailedEnv(ownerId, env, { job = false } = {}) {
  if (!env?.created || env.redeploying || !qaAdapter.supportsEnvs) return;
  const res = qaAdapter.deleteEnv(env);
  const patch = { qaEnv: { ...env, created: !res.ok, ...(res.ok ? { deletedAt: new Date().toISOString() } : {}) } };
  if (job) updateJob(ownerId, patch); else upsertLifecycle(ownerId, patch);
  logEvent(ownerId, res.ok ? 'info' : 'error', res.ok
    ? `half-built QA env ${env.ns} deleted after the failed creation (a retry creates a new one)`
    : `could not delete the half-built QA env ${env.ns}: ${res.out} — ${qaAdapter.envDeleteHint?.(env) ?? 'delete it by hand'}`);
}

