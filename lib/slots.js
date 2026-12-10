/**
 * Issues waiting for a concurrency slot (lifecycle `awaitingSlot`), oldest first, and why an
 * issue a scoped watch follows is not moving.
 *
 * Fairness (`fairSlots`, on by default): when an in-flight issue finishes a stage, its next
 * stage would take the slot it just freed straight away, so with every slot busy the issues
 * waiting since triage only start once some issue leaves for QA or a PR. Instead the issue
 * yields that slot to the issue that has waited longest and queues behind it.
 */

/** When the issue started waiting: awaitingSince, else when it entered its state. */
export function waitedSince(lc) {
  return lc?.awaitingSince ?? lc?.history?.at(-1)?.at ?? null;
}

/**
 * Issues waiting for a slot, oldest first: [{ id, since, state }]. `activeIds`: issues with a
 * session running; `agentStages`: states that run a session; `usesSlot(state)`.
 */
export function slotWaiters(lifecycle, { activeIds = new Set(), agentStages, isPaused = () => false, usesSlot = () => true } = {}) {
  return Object.entries(lifecycle)
    .filter(([id, lc]) => lc?.awaitingSlot && agentStages.has(lc.state) && usesSlot(lc.state)
      && lc.state !== 'release-monitoring' && !(lc.state === 'qa-briefing' && lc.ciWait) && !activeIds.has(id) && !isPaused(id))
    .map(([id, lc]) => ({ id, since: waitedSince(lc), state: lc.state }))
    .sort((a, b) => String(a.since ?? '').localeCompare(String(b.since ?? '')));
}

/** The waiter `identifier` should hand its freed slot to (waited longer than it), or null. */
export function yieldTarget(identifier, waiters) {
  return waiters.find((w) => w.id !== identifier) ?? null;
}

/** Tags of launches that continue an issue's own pipeline: those yield to older waiters. */
export const YIELDING_TAGS = new Set(['on-exit', 'qa-done', 'triage']);

/**
 * Why a lifecycle issue with nothing running is not moving, or null: the usage gate, or a
 * full slot (with what holds the slots and its place in line).
 */
export function lifecycleWaitReason(id, lc, { gateReason = null, active = [], maxConcurrent, waiters = [] } = {}) {
  if (!lc?.awaitingSlot) return null;
  if (gateReason) return `${id} ${lc.state} held by the usage gate (${gateReason}) — starts after the reset`;
  if (lc.state === 'qa-briefing' && lc.ciWait) return `${id} QA waits for the PR's CI on ${String(lc.ciWait.head ?? '').slice(0, 7)} (since ${String(lc.ciWait.since ?? '').slice(11, 16)} UTC)`;
  const busy = active.filter((a) => !a.offSlot);
  const place = waiters.findIndex((w) => w.id === id);
  const line = place >= 0 && waiters.length > 1 ? ` · #${place + 1} of ${waiters.length} in line` : '';
  const who = busy.map((a) => `${a.identifier}${a.stage ? ` ${a.stage}` : ''}`).join(', ');
  return `${id} ${lc.state} waits for a slot (${busy.length}/${maxConcurrent}${who ? `: ${who}` : ''})${line}`;
}
