import chalk from 'chalk';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { loadConfig, WORKSPACE_ROOT } from '../config.js';
import { fetchScopeIdentifiers, makeClient, fetchIssueByIdentifier } from '../linear.js';
import { blockerIsCleared } from '../eligibility.js';
import { mergeBlockers, mergePr, labelSignal, removePrLabel, commentSignal } from '../merge.js';
import { listActive, countActive, markActive, updateActive, isPaused } from '../active.js';
import { loadQueue, saveQueue, removeFromQueue, dropTracked } from '../queue.js';
import { notify } from '../notifier.js';
import { buildPrReviewPrompt } from '../prompt.js';
import { EXIT, untilReached, exitCodeFor, resultLine } from '../handoff.js';
import { waitedSince, lifecycleWaitReason } from '../slots.js';
import { spawnAgentSession } from '../spawner.js';
import { launchStage, AGENT_STAGES, offSlotStage } from '../stages.js';
import { transition } from '../linear-sync.js';
import { qaAdapter } from '../qa-adapter.js';
import { stackParent, MERGED_STATES } from '../stack.js';
import { logEvent, readEventsSince, eventsEndOffset, recentEvents, eventsSince } from '../events.js';
import { usageGate } from '../usage.js';
import { buildSummary, renderSummaryText, saveSummary } from '../summary.js';
import { STATE_DIR } from '../config.js';
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { loadLifecycle, getLifecycle, upsertLifecycle, listByState, STATES } from '../lifecycle.js';
import { findPrForIssue, listOpenPrsForReview, primePrCache, clearPrCache } from '../gh.js';
import { pickLaunchable, explainQueue, describeWhy } from '../scheduler.js';
import { needsReview, markReviewed, prIdentifier } from '../pr-reviews.js';
import { syncRunningQaTests } from '../qa-tests.js';
import { reapStaleJobs } from '../jobs.js';
import { BACKGROUND_STATES, FINISHED_STATES, blockerCheck, currentSlotWaiters, enqueueScoped, holdIfBlocked, launchIfSlot, printUnroutable, refreshQueuedProjects, reportedUnroutable, runPoll, seedFromQueueItem, triageIssue } from '../cli/flow.js';
import { handleConflicts, reconcilePr, restack, sweepCleanup } from '../cli/pr-flow.js';
import { followReleaseMonitoring, pollRelease, retryReleaseStarts } from '../cli/release-flow.js';
import { reapVanishedSessions, superviseDrift } from '../cli/supervise.js';
import { getFlag, issueCell, parseDuration, prCell, printEvent } from '../cli/util.js';
import { printStatus } from './status.js';

export async function cmdWatch(args) {
  const cfg = loadConfig();
  const intervalSec = parseInt(getFlag(args, '--interval', '180'), 10);
  const noSpawn = args.includes('--no-spawn');
  const untilMerged = args.includes('--until-merged');
  const noNotify = args.includes('--no-notify');

  const statusEverySec = parseInt(getFlag(args, '--status-every', '30'), 10);
  // --only ENG-1,ENG-2: drive just these issues; everything else is left alone.
  const onlyFlag = getFlag(args, '--only', null);
  const only = onlyFlag ? new Set(onlyFlag.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)) : null;
  // --until handoff|merged|<state>: with --only, stop there with an exit code per outcome
  // (lib/handoff.js) and RESULT lines, for a caller waiting on the process.
  const untilFlag = parseUntil(getFlag(args, '--until', null));
  if (untilFlag && !only) throw new Error('--until needs --only <ID[,ID…]>');
  // --label / --project: only issues Linear says match (refreshed every poll).
  const labels = args.flatMap((a, i) => (args[i - 1] === '--label' ? a.split(',') : a.startsWith('--label=') ? a.slice(8).split(',') : []))
    .map((x) => x.trim()).filter(Boolean);
  const project = getFlag(args, '--project', null);
  const scopeBacklog = args.includes('--include-backlog');
  let matching = null;
  const refreshScope = async () => {
    if (!labels.length && !project) return;
    try {
      matching = await fetchScopeIdentifiers(makeClient(cfg.apiKey), { teamKey: cfg.teamKey, labels, project });
    } catch (err) {
      console.error(chalk.red(`scope query failed (keeping the previous scope): ${err.message}`));
    }
  };
  await refreshScope();
  if (matching && !matching.size) console.log(chalk.yellow(`No open issues of yours match ${[labels.length && `label ${labels.join('|')}`, project && `project ${project}`].filter(Boolean).join(' + ')}.`));
  const inScope = (id) => (!only || only.has(id)) && (!matching || matching.has(id));

  const scopeLabel = [
    only && `only=${[...only].join(',')}`,
    labels.length && `label=${labels.join('|')}`,
    project && `project=${project.length > 60 ? `${project.slice(0, 57)}…` : project}`,
    matching && `(${matching.size} issue${matching.size === 1 ? '' : 's'})`,
  ].filter(Boolean).join(' ') || `team=${cfg.teamKey ?? 'all'}`;
  console.log(chalk.bold(`issue-miner watch`) + chalk.dim(`  ${scopeLabel}  poll every ${intervalSec}s  status every ${statusEverySec}s  spawn=${!noSpawn}  max=${cfg.maxConcurrent}`));
  console.log(chalk.dim(`  Ctrl+C to stop (agent sessions keep running). Details: \`issue-miner logs <ID> -f\`, \`issue-miner status\`.\n`));

  const watchStartedAt = new Date().toISOString();
  try { writeFileSync(resolvePath(STATE_DIR, 'last-watch.json'), JSON.stringify({ startedAt: watchStartedAt })); } catch { /* best-effort */ }

  let running = true;
  const waitReasons = new Map(); // scoped watch: the last "why it is not moving" line per issue
  let untilOutcomes = null;
  let lastCleanup = 0;
  let wake = null;
  process.on('SIGINT', () => {
    if (!running) {
      printSessionSummary(watchStartedAt, inScope);
      process.exit(130);
    }
    running = false;
    if (untilFlag) process.exitCode = EXIT.interrupted;
    console.log(chalk.dim('\nStopping watcher… agent sessions keep running in the background (`issue-miner status`). Ctrl+C again to force.'));
    wake?.();
  });

  // Scoped run: start the issues that are not moving yet (new ones go through triage).
  if (only && !noSpawn) {
    for (const id of only) {
      const lc = getLifecycle(id);
      try {
        if (!lc) {
          // Blocked by an unfinished issue: queue it, like a poll would, so the scheduler holds it
          // and starts it (triage first) once the blocker is merged or done on Linear.
          const held = await holdIfBlocked(id, cfg);
          if (held) console.log(chalk.yellow(`  ${id} queued, not started: ${held}`));
          else await triageIssue(id, cfg);
        } else if (AGENT_STAGES.has(lc.state) && !listActive().some((a) => a.identifier === id) && !isPaused(id)) launchIfSlot(id, cfg, 'watch');
        else console.log(chalk.dim(`  ${id} is ${lc.state}${isPaused(id) ? ' (paused)' : ''} — watching it`));
      } catch (err) {
        console.error(chalk.red(`  ${id}: ${err.message}`));
      }
    }
  }

  // Scoped run: say what is already in flight, so a quiet start is not mistaken for "ignored".
  if (only || matching) {
    const tracked = Object.entries(loadLifecycle()).filter(([id, v]) => inScope(id) && !FINISHED_STATES.has(v.state));
    if (tracked.length) {
      console.log(chalk.dim('In scope, already tracked:'));
      for (const [id, v] of tracked) {
        const waiting = v.state === 'pr-open' ? chalk.dim('waiting for human review / merge') : v.attention ? chalk.red(`⚠ ${v.attention}`) : '';
        console.log(`  ${issueCell(id, v)}${chalk.yellow(v.state.padEnd(17))} ${prCell(v)} ${waiting}`);
      }
    }
  }

  const recent = recentEvents({ limit: 8 }).filter((e) => inScope(e.id));
  if (recent.length) {
    console.log(chalk.dim('Recent activity:'));
    { const lifecycle = loadLifecycle(); recent.forEach((e) => printEvent(e, lifecycle)); }
  }
  printStatus();
  let eventsOffset = eventsEndOffset();
  const drainEvents = () => {
    const { events, offset } = readEventsSince(eventsOffset);
    eventsOffset = offset;
    if (!events.length) return;
    const lifecycle = loadLifecycle();
    events.filter((e) => inScope(e.id)).forEach((e) => printEvent(e, lifecycle));
  };

  let gateWas = null;
  while (running) {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    // Claude usage gate: no new automatic launch this tick while the plan is near a limit.
    const gate = usageGate(cfg.usageGate);
    if (Boolean(gate) !== Boolean(gateWas)) {
      const msg = gate
        ? `new sessions on hold: Claude usage ${gate.reason}. Running ones finish; held stages start after the reset.`
        : `new sessions resume: Claude usage back under the limits${gateWas ? ` (was ${gateWas.reason})` : ''}.`;
      logEvent('usage', gate ? 'attention' : 'info', msg);
      console.log((gate ? chalk.yellow : chalk.green)(`${ts.slice(11)} ${gate ? '⏸' : '▶'} ${msg}`));
      if (!noNotify) notify({ title: 'issue-miner: Claude usage', message: msg });
    }
    gateWas = gate;
    try {
      // Linear down (or a bad key) must not stop the local work below (PR reconcile, stages
      // waiting for a slot, CI waits, releases): the tick goes on with nothing new from Linear.
      let r;
      let linearOk = true;
      try {
        r = await runPoll(cfg);
      } catch (err) {
        linearOk = false;
        console.error(chalk.red(`${ts.slice(11)} Linear poll failed (local work goes on): ${err.message}`));
        r = { fetched: 0, newItems: [], skippedNoRoute: 0, queueSize: loadQueue().items.length, unroutable: [] };
      }
      await refreshScope();
      if (matching && linearOk) {
        const scoped = await enqueueScoped(matching, cfg, { backlog: scopeBacklog });
        r.newItems.push(...scoped.added);
        for (const s of scoped.skipped) console.log(chalk.yellow(`  ~ ${s} — add Bookings / Payments / … to route it`));
      }
      // Every tracked PR in one GitHub call; findPrForIssue reads them from there this tick.
      const primed = primePrCache(listByState('pr-open').map((i) => i.prUrl));
      if (primed) console.log(chalk.dim(`  ${primed} PR(s) fetched in one call`));
      // Out of scope: only bookkeeping (merged / closed), quietly, so a scoped
      // watch never leaves other issues stale. Nothing is launched for them.
      for (const item of listByState('pr-open').filter((i) => !inScope(i.identifier))) {
        const pr = findPrForIssue(item.identifier);
        if (pr && (pr.isMerged || pr.isClosed)) await reconcilePr(item.identifier, pr, cfg);
      }
      // PR polling: for each pr-open issue, react to merge or human "changes requested".
      const prOpen = listByState('pr-open').filter((i) => inScope(i.identifier));
      let merged = 0;
      let prFixesTriggered = 0;
      for (const item of prOpen) {
        const pr = findPrForIssue(item.identifier);
        if (!pr) continue;

        const outcome = await reconcilePr(item.identifier, pr, cfg);
        if (outcome) {
          if (outcome === 'merged') merged += 1;
          console.log(outcome === 'merged' ? chalk.green(`  ✔ ${item.identifier} merged → ${pr.url}`) : chalk.gray(`  ✖ ${item.identifier} PR closed without merging → ${pr.url}`));
          continue;
        }

        if (pr.url && item.prUrl !== pr.url) {
          // New PR (or a replacement for a closed one).
          upsertLifecycle(item.identifier, { prUrl: pr.url });
        }

        // Stacked on a blocker's branch that moved or merged: move this branch along.
        if (cfg.stacking.enabled && stackParent(getLifecycle(item.identifier)) && !isPaused(item.identifier)) {
          if (await restack(item.identifier, pr, cfg)) continue;
        }

        // Conflicts with the base branch: rebase it (plain rebase, else a pr-rebasing session).
        if (cfg.rebase.enabled && pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && !isPaused(item.identifier)) {
          if (await handleConflicts(item.identifier, pr, cfg)) continue;
        }

        // Auto-merge once an approver approved the current head and every gate is green.
        if (cfg.merge.enabled && pr.state === 'OPEN') {
          // The OK: an approver's /approved comment or agent:merge label (newest wins), and the
          // head it was first seen on; /hold withdraws it.
          const label = cfg.merge.label;
          const lcPr = getLifecycle(item.identifier);
          const prCwd = [lcPr?.workdirAbs, lcPr?.projectAbs].find((d) => d && existsSync(d)) ?? WORKSPACE_ROOT;
          let sig = commentSignal(pr, cfg);
          if (sig?.held) { pr.mergeHold = sig; sig = null; }
          if (pr.labels?.includes(label)) {
            const ls = labelSignal(pr.url, label);
            if (ls && !pr.mergeHold && (!sig || new Date(ls.at) > new Date(sig.at))) sig = { ...ls, kind: 'label' };
          }
          // The TUI's own approval (key a), pinned to the head commit it was given for; H holds.
          const local = lcPr?.mergeApproval;
          const localHold = lcPr?.mergeHoldAt;
          if (local && (!localHold || new Date(local.at) > new Date(localHold)) && (!sig || new Date(local.at) > new Date(sig.at))) {
            sig = { kind: 'local', by: cfg.merge.approvers[0] ?? 'tui', at: local.at, oid: local.oid };
            pr.mergeHold = null;
          } else if (localHold && (!sig || new Date(localHold) > new Date(sig.at))) {
            pr.mergeHold = { by: 'the TUI', at: localHold };
            sig = null;
          }
          if (sig?.kind === 'local') {
            pr.mergeSignal = sig;
          } else if (sig) {
            const seen = lcPr?.mergeOk;
            if (!seen || seen.at !== sig.at) {
              upsertLifecycle(item.identifier, { mergeOk: { at: sig.at, oid: pr.headRefOid } });
            } else if (seen.oid !== pr.headRefOid && sig.kind === 'label') {
              // Pushed after the OK: what would be merged is not what was approved.
              removePrLabel(pr.url, label, { cwd: prCwd });
              logEvent(item.identifier, 'info', `${label} removed: new commits since it was added`);
            }
            pr.mergeSignal = { ...sig, oid: getLifecycle(item.identifier)?.mergeOk?.oid ?? pr.headRefOid };
          } else if (lcPr?.mergeOk) {
            upsertLifecycle(item.identifier, { mergeOk: null });
          }
          // Stacked: never before the PRs it is built on.
          const lcNowM = getLifecycle(item.identifier);
          pr.stackOpen = (lcNowM?.stackOn ?? []).filter((s) => !s.merged && !MERGED_STATES.has(getLifecycle(s.id)?.state)).map((s) => s.id);
          const why = mergeBlockers({ pr, lc: lcNowM, cfg });
          const key = why.join(' · ');
          const approvedByOwner = !why.some((w) => w.startsWith('not approved by'));
          if (!why.length) {
            const lcNow = getLifecycle(item.identifier);
            const cwd = [lcNow?.workdirAbs, lcNow?.projectAbs].find((d) => d && existsSync(d)) ?? WORKSPACE_ROOT;
            const res = mergePr(pr.url, { method: cfg.merge.method, cwd });
            if (res.ok) {
              logEvent(item.identifier, 'info', `merged ${pr.url} after approval (${cfg.merge.method})`);
              console.log(chalk.green(`  ⇢ ${item.identifier} approved and green → merged ${pr.url}`));
              const after = findPrForIssue(item.identifier, { fresh: true }); // just merged: not the tick's cached view
              if (after?.isMerged && await reconcilePr(item.identifier, after, cfg) === 'merged') {
                merged += 1;
                continue;
              }
            } else {
              logEvent(item.identifier, 'error', `merge failed: ${res.out}`);
              console.error(chalk.red(`  ⇢ ${item.identifier} merge failed: ${res.out.split('\n')[0]}`));
            }
          } else if (approvedByOwner && item.mergeWaitReason !== key) {
            // Approved but something else holds it: say what, once per change.
            upsertLifecycle(item.identifier, { mergeWaitReason: key });
            console.log(chalk.yellow(`  ⇢ ${item.identifier} approved, not merged yet: ${key}`));
          }
        }

        // Detect a new human review requesting changes that we haven't yet acted on.
        const latestAt = pr.latestReview?.submittedAt ?? null;
        const lastSeen = item.lastReviewSeenAt ?? null;
        const hasNewReview = latestAt && (!lastSeen || new Date(latestAt) > new Date(lastSeen));
        if (pr.reviewDecision === 'CHANGES_REQUESTED' && hasNewReview) {
          if (gate) {
            console.log(chalk.yellow(`  ~ ${item.identifier} changes requested but Claude usage ${gate.reason} — skipping this tick`));
          } else if (countActive() >= cfg.maxConcurrent) {
            console.log(chalk.yellow(`  ~ ${item.identifier} changes requested but concurrency full — skipping this tick`));
          } else {
            await transition(item.identifier, {
              state: 'pr-fixing',
              prUrl: pr.url,
              lastReviewSeenAt: latestAt,
            }, cfg);
            try {
              launchStage(item.identifier, cfg);
              prFixesTriggered += 1;
              console.log(chalk.magenta(`  ↪ ${item.identifier} changes requested → launched pr-fixing`));
              notify({ title: `Linear: ${item.identifier} review`, message: 'Changes requested — fixing' });
            } catch (err) {
              console.error(chalk.red(`  ↪ pr-fixing launch failed: ${err.message}`));
            }
          }
        }
      }

      // Plan gate: start coding once the approval label shows up on the Linear issue.
      clearPrCache(); // later lookups (other stages, other ticks) read GitHub again
      let approved = 0;
      if (cfg.planGate.enabled && linearOk) {
        const client = makeClient(cfg.apiKey);
        for (const item of listByState('awaiting-approval').filter((i) => inScope(i.identifier))) {
          if (isPaused(item.identifier)) continue;
          const fresh = await fetchIssueByIdentifier(client, item.identifier).catch(() => null);
          if (!fresh?.labels.includes(cfg.planGate.approvalLabel)) continue;
          await transition(item.identifier, { state: 'coding', labels: fresh.labels, description: fresh.description }, cfg);
          approved += 1;
          console.log(chalk.green(`  ✔ ${item.identifier} plan approved`));
          launchIfSlot(item.identifier, cfg, 'watch');
        }
      }

      // Merged PRs on their way to production: deploys, release tags, monitoring checks.
      if (cfg.release.enabled) {
        try {
          for (const id of await retryReleaseStarts(cfg, { inScope })) console.log(chalk.green(`  ${id}: release tracking started (after a failed try)`));
        } catch (err) { console.error(chalk.red(`  release start retry: ${err.message}`)); }
        for (const item of listByState('release-waiting').filter((i) => inScope(i.identifier))) {
          if (isPaused(item.identifier)) continue;
          try {
            await pollRelease(item.identifier, cfg);
          } catch (err) {
            console.error(chalk.red(`  release ${item.identifier}: ${err.message}`));
          }
        }
        // Checks held by the usage gate or a full slot: run them while still in their window.
        for (const item of gate ? [] : listByState('release-monitoring').filter((i) => inScope(i.identifier))) {
          try {
            await followReleaseMonitoring(item.identifier, cfg);
          } catch (err) {
            console.error(chalk.red(`  release ${item.identifier}: ${err.message}`));
          }
        }
      }

      // Stages left waiting for a slot (concurrency was full, or the usage gate closed,
      // when the previous stage exited).
      const lcNow = gate ? {} : loadLifecycle();
      const byWait = Object.entries(lcNow).sort(([, a], [, b]) => String(waitedSince(a) ?? '').localeCompare(String(waitedSince(b) ?? '')));
      for (const [identifier, lc] of byWait) {
        if (!inScope(identifier)) continue;
        if (!lc.awaitingSlot || !AGENT_STAGES.has(lc.state) || isPaused(identifier)) continue;
        if (lc.state === 'release-monitoring') continue; // followReleaseMonitoring (window-aware)
        if (listActive().some((a) => a.identifier === identifier)) continue;
        if (countActive() >= cfg.maxConcurrent && !offSlotStage(cfg, lc.state)) continue;
        upsertLifecycle(identifier, { awaitingSlot: false });
        launchIfSlot(identifier, cfg, 'watch');
      }

      // PR-opened review polling (independent of Linear issue lifecycle).
      let prReviewsTriggered = 0;
      if (!only && !matching && cfg.prReview?.enabled && cfg.prReview.repos.length) {
        const prs = listOpenPrsForReview({
          repos: cfg.prReview.repos,
          ignoreAuthors: cfg.prReview.ignoreAuthors,
          requireLabel: cfg.prReview.requireLabel,
        });
        for (const pr of gate ? [] : prs) {
          if (!needsReview(pr)) continue;
          const ident = prIdentifier(pr);
          if (listActive().some((a) => a.identifier === ident)) continue;
          if (countActive() >= cfg.maxConcurrent) break;
          const projectRel = cfg.prReview.repoMap?.[pr.repo] ?? null;
          const worktree = projectRel
            ? qaAdapter.findWorktree({ serviceDir: projectRel, branch: pr.headRefName })
            : null;
          const cwd = worktree?.path ?? WORKSPACE_ROOT;
          try {
            markActive({ identifier: ident, title: pr.title, projectRel, agent: cfg.agent.name });
            const prompt = buildPrReviewPrompt(pr, {
              projectRel,
              agent: cfg.agent.name,
              worktree,
            });
            const info = spawnAgentSession({
              cwd,
              prompt,
              terminalApp: cfg.terminalApp,
              agent: cfg.agent,
              identifier: ident,
            });
            if (info) updateActive(ident, info);
            markReviewed(pr);
            prReviewsTriggered += 1;
            console.log(chalk.magenta(`  ↪ ${ident} → PR review (${pr.url})`));
            if (!noNotify) {
              notify({ title: `PR review: ${ident}`, message: `${pr.title}\n${pr.url}` });
            }
          } catch (err) {
            console.error(chalk.red(`  ↪ PR review launch failed (${ident}): ${err.message}`));
          }
        }
      }

      const activeNow = countActive();
      const extras = [
        merged && `merged ${merged}`,
        prFixesTriggered && `pr-fixes ${prFixesTriggered}`,
        prReviewsTriggered && `pr-reviews ${prReviewsTriggered}`,
        approved && `approved ${approved}`,
      ].filter(Boolean);
      console.log(chalk.dim(`${ts.slice(11)} poll · ${r.fetched} changed on Linear · +${r.newItems.filter((i) => inScope(i.identifier)).length} queued · ${r.skippedNoRoute} unroutable · queue ${r.queueSize} · active ${activeNow}/${cfg.maxConcurrent} · pr-open ${prOpen.length - merged}${extras.length ? ` · ${extras.join(' · ')}` : ''}`));

      const freshUnroutable = new Set(r.unroutable.map((u) => u.identifier).filter((id) => !reportedUnroutable.has(id)));
      printUnroutable(r.unroutable, { only: freshUnroutable });
      for (const id of freshUnroutable) reportedUnroutable.add(id);

      // Notify on arrival (separate from scheduling decisions).
      for (const item of r.newItems.filter((i) => inScope(i.identifier))) {
        console.log(chalk.cyan(`  + ${item.identifier} p${item.priority ?? 0} ${chalk.dim('→')} ${item.projectRel}  ${item.title}`));
        if (!noNotify) {
          notify({ title: `Linear: ${item.identifier}`, message: `${item.title}\n→ ${item.projectRel}` });
        }
      }

      if (!noSpawn) {
        // Schedule launches from the FULL queue (not just new items), so leftovers
        // from prior ticks also get picked up when slots free.
        const queue = loadQueue();
        await refreshQueuedProjects(queue, queue.items.filter((i) => inScope(i.identifier)), cfg);
        const blockerCleared = await blockerCheck(queue.items.filter((i) => inScope(i.identifier)), cfg);
        // Checked after the awaits above, against lifecycle.json as it is now (another
        // process may have started the issue meanwhile).
        for (const stale of dropTracked(queue, (id) => Boolean(getLifecycle(id)))) {
          logEvent(stale.identifier, 'info', `stale queue entry dropped: already tracked (${getLifecycle(stale.identifier).state}), not started again`);
        }
        const { launchable, skipped } = pickLaunchable(queue.items.filter((i) => inScope(i.identifier)), {
          maxConcurrent: cfg.maxConcurrent,
          usageHold: gate?.reason ?? null,
          parallelPerProject: cfg.worktrees.enabled,
          blockerCleared,
          stacking: { enabled: cfg.stacking.enabled, qaEnabled: cfg.qa.enabled },
        });
        for (const item of launchable) {
          try {
            // An earlier launch in this loop awaited Linear: re-check before seeding over it.
            if (getLifecycle(item.identifier)) {
              removeFromQueue(queue, item.identifier);
              continue;
            }
            await transition(item.identifier, seedFromQueueItem(item, cfg), cfg);
            launchStage(item.identifier, cfg);
            removeFromQueue(queue, item.identifier);
          } catch (err) {
            logEvent(item.identifier, 'error', `launch failed: ${err.message}`);
          }
        }
        saveQueue(queue);
        const held = skipped.filter((s) => s.reason !== 'no-slots');
        const waiting = skipped.length - held.length;
        if (waiting) console.log(chalk.dim(`  ${waiting} queued issue(s) waiting for a free slot (max ${cfg.maxConcurrent})`));
        for (const { item, reason } of held) {
          console.log(chalk.dim(`  ~ ${item.identifier} held: ${reason}`));
        }
      }
    } catch (err) {
      console.error(chalk.red(`${ts.slice(11)} poll failed: ${err.message}`));
    }
    // Cleanup of finished issues, every cleanup.intervalMin (unscoped watch only).
    if (!only && cfg.cleanup.enabled && cfg.cleanup.intervalMin > 0 && Date.now() - lastCleanup >= cfg.cleanup.intervalMin * 60_000) {
      lastCleanup = Date.now();
      try {
        const cleaned = sweepCleanup(cfg, { quiet: true });
        if (cleaned.length) console.log(chalk.dim(`${ts.slice(11)} cleanup: ${cleaned.join(', ')}`));
      } catch (err) {
        console.error(chalk.red(`cleanup failed: ${err.message}`));
      }
    }
    try { await superviseDrift(cfg, { inScope }); } catch (err) { console.error(chalk.red(`supervisor failed: ${err.message}`)); }
    syncRunningQaTests(inScope);
    drainEvents();

    // Between polls: stream the activity feed every 2s, session status every statusEverySec.
    const until = Date.now() + intervalSec * 1000;
    let lastStatus = Date.now();
    while (running && Date.now() < until) {
      await new Promise((r) => { wake = r; setTimeout(r, 2000); });
      await reapVanishedSessions(cfg);
      await reapStaleJobs();
      syncRunningQaTests(inScope);
      drainEvents();
      if (only) reportWaits(only, cfg, waitReasons);
      if (Date.now() - lastStatus >= statusEverySec * 1000) {
        printStatus(inScope);
        lastStatus = Date.now();
      }
      const stops = !only ? null : untilFlag ? untilStops(only, untilFlag) : scopedRunStops(only, { untilMerged });
      if (stops) {
        console.log('');
        for (const line of untilFlag ? stops.map((o) => o.line) : stops) console.log(chalk.green(`${line} — stopping.`));
        running = false;
        if (untilFlag) untilOutcomes = stops;
      }
    }
  }

  console.log(chalk.dim('Watcher stopped.'));
  printSessionSummary(watchStartedAt, inScope);
  if (untilFlag && untilOutcomes) finishUntil(only, untilOutcomes);
}

/**
 * Scoped watch: one line when a followed issue starts waiting (queued: blocked, project busy,
 * usage gate, no slot; in flight: no slot or the usage gate) and again when the reason changes.
 */
export function reportWaits(ids, cfg, last) {
  const lifecycle = loadLifecycle();
  const active = listActive();
  const gateReason = usageGate(cfg.usageGate)?.reason ?? null;
  const waiters = currentSlotWaiters(cfg);
  const queue = loadQueue().items.filter((i) => ids.has(i.identifier) && !lifecycle[i.identifier]);
  const queued = new Map();
  if (queue.length) {
    const all = loadQueue().items;
    const linear = Object.assign({}, ...all.map((i) => i.blockerStates ?? {}));
    const why = explainQueue(all, {
      maxConcurrent: cfg.maxConcurrent,
      parallelPerProject: cfg.worktrees.enabled,
      blockerCleared: (id) => blockerIsCleared({ lifecycleState: lifecycle[id]?.state, linearState: linear[id] }, cfg),
      usageHold: gateReason,
      stacking: { enabled: cfg.stacking.enabled, qaEnabled: cfg.qa.enabled },
    });
    for (const e of why) if (ids.has(e.item.identifier) && e.status !== 'next') queued.set(e.item.identifier, `${e.item.identifier} queued, #${e.order} in the queue: ${describeWhy(e)}`);
  }
  for (const id of ids) {
    const reason = queued.get(id) ?? lifecycleWaitReason(id, lifecycle[id], { gateReason, active, maxConcurrent: cfg.maxConcurrent, waiters });
    if (reason === (last.get(id) ?? null)) continue;
    last.set(id, reason);
    if (reason) console.log(chalk.yellow(`${new Date().toISOString().slice(11, 19)} ⏸ ${reason}`));
  }
}

/** `--until` value: handoff (default meaning), merged, or a lifecycle state. */
export function parseUntil(value) {
  if (value === null || value === undefined) return null;
  const v = String(value).trim().toLowerCase();
  if (v === 'handoff' || v === 'merged' || STATES.includes(v)) return v;
  throw new Error(`--until: expected handoff, merged or a lifecycle state (${STATES.join(', ')}), got "${value}"`);
}

/** Outcomes of every scoped issue once all can stop for `until`, else null. */
export function untilStops(ids, until) {
  const lifecycle = loadLifecycle();
  const active = new Set(listActive().map((a) => a.identifier));
  const outs = [...ids].map((id) => untilReached(id, lifecycle[id], until, { busy: active.has(id) }));
  return outs.every(Boolean) ? outs : null;
}

/** RESULT lines and the exit code for `watch --until` / `wait`. */
export function finishUntil(ids, outcomes) {
  const lifecycle = loadLifecycle();
  [...ids].forEach((id, i) => console.log(resultLine(id, lifecycle[id], outcomes[i])));
  process.exitCode = exitCodeFor(outcomes);
}

/**
 * `issue-miner wait <ID…> [--until handoff|merged|<state>] [--interval 15] [--timeout 2h]`:
 * block until each issue reaches the point (default: hands over to you), launching nothing.
 * Same RESULT lines and exit codes as `watch --only … --until` (124 on timeout).
 */
export async function cmdWait(args) {
  const valued = new Set(['--until', '--interval', '--timeout']);
  const ids = [...new Set(args.filter((a, i) => !a.startsWith('-') && !valued.has(args[i - 1])).map((a) => a.toUpperCase()))];
  if (!ids.length) throw new Error('Usage: issue-miner wait <ID…> [--until handoff|merged|<state>] [--interval 15] [--timeout 2h]');
  const until = parseUntil(getFlag(args, '--until', 'handoff'));
  const intervalSec = Math.max(1, parseInt(getFlag(args, '--interval', '15'), 10) || 15);
  const timeout = getFlag(args, '--timeout', null);
  const deadline = timeout ? Date.now() + parseDuration(timeout) : null;
  const startedAt = new Date().toISOString();
  const untracked = ids.filter((id) => !getLifecycle(id));
  console.log(chalk.dim(`waiting for ${ids.join(', ')} → ${until}  (every ${intervalSec}s${timeout ? `, timeout ${timeout}` : ''})`));
  if (untracked.length) console.log(chalk.yellow(`  not tracked by issue-miner (yet): ${untracked.join(', ')}`));
  let stopped = false;
  let wake = null;
  process.on('SIGINT', () => { stopped = true; wake?.(); });
  for (;;) {
    const outs = untilStops(ids, until);
    if (outs) {
      for (const o of outs) console.log(chalk.green(o.line));
      printSessionSummary(startedAt, (id) => ids.includes(id));
      finishUntil(ids, outs);
      return;
    }
    if (stopped || (deadline && Date.now() >= deadline)) {
      const lifecycle = loadLifecycle();
      for (const id of ids) console.log(`RESULT ${id} ${stopped ? 'interrupted' : 'timeout'} state=${lifecycle[id]?.state ?? 'untracked'}`);
      process.exitCode = stopped ? EXIT.interrupted : EXIT.timeout;
      return;
    }
    const ms = deadline ? Math.min(intervalSec * 1000, Math.max(0, deadline - Date.now())) : intervalSec * 1000;
    await new Promise((r) => { wake = r; setTimeout(r, ms); });
  }
}

/**
 * Why a scoped issue needs no more watching, or null while something can still
 * happen without a person:
 *   finished (merged / closed / done / on hold / failed), or — unless
 *   --until-merged — idle and waiting on a person: a PR waiting for review or
 *   merge (whatever the QA verdict), a plan waiting for approval, or a stage
 *   flagged "needs you" with nothing running.
 */
export function scopedStopReason(id, lc, activeIds, { untilMerged = false } = {}) {
  if (!lc || activeIds.has(id)) return null;
  if (FINISHED_STATES.has(lc.state)) return `${id} finished (${lc.state})`;
  if (lc.state === 'release-waiting' && lc.release?.phase === 'tag') return `${id} merged and checked, waiting for a release (the main watch follows it)`;
  if (untilMerged || lc.awaitingSlot || BACKGROUND_STATES.has(lc.state)) return null;
  if (lc.state === 'pr-open') {
    const qa = lc.qa?.verdict ? `, QA ${lc.qa.verdict}` : '';
    return `${id} waiting on you (pr-open${qa}${lc.attention ? ', needs you' : ''})`;
  }
  if (lc.state === 'awaiting-approval') return `${id} waiting on you (plan to approve: \`issue-miner approve ${id}\`)`;
  if (lc.attention) return `${id} waiting on you (${lc.state}, needs you)`;
  return null;
}

/** One line per scoped issue when none needs watching any more, else null. */
export function scopedRunStops(only, opts) {
  const lifecycle = loadLifecycle();
  const active = new Set(listActive().map((a) => a.identifier));
  const reasons = [...only].map((id) => scopedStopReason(id, lifecycle[id], active, opts));
  return reasons.every(Boolean) ? reasons : null;
}

/** Print (and save as markdown) what happened since `fromIso`. */
export function printSessionSummary(fromIso, inScope = () => true) {
  const summary = buildSummary(eventsSince(fromIso).filter((e) => inScope(e.id)), loadLifecycle(), { from: fromIso });
  console.log(renderSummaryText(summary, chalk));
  if (summary.issues.length) console.log(chalk.dim(`Saved: ${saveSummary(summary)}`));
}
