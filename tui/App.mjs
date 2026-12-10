import React, { useState, useEffect, useCallback, useRef } from 'react';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Box, Text, useInput, useApp } from 'ink';
import Spinner from 'ink-spinner';
import htm from 'htm';
import { loadConfig, STATE_DIR } from '../lib/config.js';
import { readFileSync as readPrefsFile, writeFileSync as writePrefsFile, readFileSync, existsSync } from 'node:fs';
import { loadQueue, removeFromQueue, saveQueue } from '../lib/queue.js';
import { listActive, clearActive, clearAllActive, countActive, isPaused, setPaused, clearPaused, liveSession } from '../lib/active.js';
import {
  loadLifecycle, getLifecycle, upsertLifecycle, defaultNext, STATES, saveLifecycle,
} from '../lib/lifecycle.js';
import { makeClient, fetchAssignedIssues } from '../lib/linear.js';
import { routeIssue } from '../lib/router.js';
import { skipReason } from '../lib/eligibility.js';
import { findPrForIssue } from '../lib/gh.js';
import { focusSession } from '../lib/spawner.js';
import { launchStage, AGENT_STAGES } from '../lib/stages.js';
import { recentEvents, logEvent } from '../lib/events.js';
import { readUsage, usageParts, usageGate, readUsageOverride, setUsageOverride, clearUsageOverride } from '../lib/usage.js';
import { issueCost, formatCost } from '../lib/costs.js';
import { explainQueue, describeWhy } from '../lib/scheduler.js';
import { blockerIsCleared } from '../lib/eligibility.js';
import { prRef, hyperlink } from '../lib/links.js';
import { describeRelease } from '../lib/release.js';
import { latestLog, parseLog, summarizeLog, formatDuration } from '../lib/session-log.js';
import { syncRunningQaTests, readQaTests, formatTestCounts } from '../lib/qa-tests.js';
import { listJobs, isStale, displayId, jobLabels, groupJobRuns, reapStaleJobs, FINISHED as JOB_FINISHED } from '../lib/jobs.js';

// Job id → feed label ("qa api#772 15:19" when two jobs share a PR), refreshed with every snapshot.
let jobLabelMap = new Map();
const labelOf = (id) => jobLabelMap.get(id) ?? displayId(id);
import { buildTimeline, rowCells, peakParallel, WORKING } from '../lib/timeline.js';
import { KEYMAP, MOVED, appliesTo, keyGroups, footerKeys, panelRows, columnWidth, QUEUE_TAB, ACTIVE_TAB, LIFECYCLE_TAB, JOBS_TAB } from './keys.mjs';

const html = htm.bind(React.createElement);

const TABS = ['Queue', 'Active', 'Lifecycle', 'Jobs'];
const CLI = fileURLToPath(new URL('../bin/issue-miner.js', import.meta.url));
const stripAnsi = (t) => String(t).replace(/\x1b\[[0-9;]*m/g, '');

// Lifecycle tab: sort order (o cycles) and whether merged issues show (m toggles).
const LC_SORTS = ['project', 'recent', 'state', 'priority'];
const PREFS_PATH = `${STATE_DIR}/tui.json`;
function loadPrefs() {
  try { return JSON.parse(readPrefsFile(PREFS_PATH, 'utf8')); } catch { return {}; }
}
function savePrefs(prefs) {
  try { writePrefsFile(PREFS_PATH, JSON.stringify(prefs, null, 2)); } catch { /* a convenience only */ }
}
const lastActivity = (v) => v.history?.at(-1)?.at ?? '';
const byRecent = (a, b) => lastActivity(b).localeCompare(lastActivity(a));
// Linear priority: 1 urgent … 4 low, 0 none (last).
const prioRank = (v) => (v.priority ? v.priority : 9);
const hm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

function sortLifecycle(list, mode) {
  if (mode === 'recent') return [...list].sort(byRecent);
  if (mode === 'state') return [...list].sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || byRecent(a, b));
  if (mode === 'priority') return [...list].sort((a, b) => prioRank(a) - prioRank(b) || byRecent(a, b));
  return groupByProject(list);
}
const WINDOWS = [['1h', 3_600_000], ['3h', 3 * 3_600_000], ['8h', 8 * 3_600_000], ['24h', 24 * 3_600_000]];
// ── Theme ──────────────────────────────────────────────────────────────────
// Six base ANSI hues plus the terminal's own foreground (bold / dim / inverse),
// so the palette follows the user's light or dark scheme. No background color
// and no white/black/gray text: secondary text is the default color dimmed.
// Every status also carries a glyph and a word, so color is never the only cue.
const C = { accent: 'cyan', ok: 'green', warn: 'yellow', danger: 'red', info: 'blue', alt: 'magenta' };

// state → [glyph, tone]. Timeline bars are all full blocks, told apart by color + legend.
const STAGE = {
  triaging: ['◌', 'info'],
  planning: ['◌', 'info'],
  'awaiting-approval': ['?', 'warn'],
  coding: ['●', 'accent'],
  reviewing: ['◐', 'alt'],
  fixing: ['↻', 'warn'],
  'opening-pr': ['↑', 'info'],
  'qa-briefing': ['◆', 'ok'],
  'qa-provisioning': ['◆', 'ok'],
  'qa-running': ['◆', 'ok'],
  'qa-fixing': ['↻', 'warn'],
  'pr-open': ['◉', 'info'],
  'pr-fixing': ['↻', 'alt'],
  'final-reviewing': ['◎', 'accent'],
  'final-fixing': ['↻', 'accent'],
  'pr-rebasing': ['⤴', 'warn'],
  merged: ['✓', 'ok'],
  'release-waiting': ['⇡', 'info'],
  'release-monitoring': ['◎', 'accent'],
  released: ['✓', 'ok'],
  'release-failed': ['▼', 'danger'],
  'release-fixing': ['↻', 'danger'],
  closed: ['–', null],
  done: ['✓', 'ok'],
  aborted: ['⊘', null],
  'on-hold': ['‖', 'danger'],
  failed: ['✗', 'danger'],
};
// Finished and out of the way, nothing left for a person: hidden with "hide finished" (m).
// on-hold / failed / release-failed stay: they wait on you.
const MERGED_LIKE = new Set(['merged', 'released', 'closed', 'done', 'aborted']);
const stageGlyph = (s) => STAGE[s]?.[0] ?? '•';
const stageColor = (s) => C[STAGE[s]?.[1]];
const stageFill = () => '█'; // same height for every stage
// Timeline bars carry no glyph, so each legend entry needs its own color:
// triage/plan dim (not blue like open PR), PR fix red (not magenta like review).
const TIMELINE_TONE = { triaging: null, planning: null, 'awaiting-approval': null, 'pr-fixing': 'danger' };
const timelineColor = (s) => (s in TIMELINE_TONE ? C[TIMELINE_TONE[s]] : stageColor(s));

function useSnapshot(intervalMs = 3000) {
  const [snap, setSnap] = useState({ queue: [], active: [], background: [], lifecycle: {}, events: [], jobs: [], allEvents: [], rawJobs: [] });

  const refresh = useCallback(() => {
    syncRunningQaTests(); // per-test QA results into the feed
    setSnap({
      at: Date.now(),
      ...(() => { const raw = readUsage(); return { usage: usageParts(raw), usageRaw: raw }; })(),
      queue: loadQueue().items ?? [],
      ...(() => {
        const lifecycle = loadLifecycle();
        return {
          lifecycle,
          active: listActive().map((s) => ({ ...s, lc: lifecycle[s.identifier], sum: summarizeLog(s.logPath) })),
          // QA runs and QA env creation: running, but outside the session slots (not in active/).
          background: backgroundRuns(lifecycle),
        };
      })(),
      events: recentEvents({ limit: 8 }),
      allEvents: recentEvents({ limit: 20_000 }),
      rawJobs: (() => { const all = listJobs(); jobLabelMap = jobLabels(all); return all; })(),
      // Newest first; `identifier`/`url` so the shared list/footer code works on jobs too.
      // The last 40 runs, older runs of a PR indented under its newest one.
      jobs: groupJobRuns(listJobs().slice(-40)).map((j) => ({ ...j, identifier: j.id, url: j.pr.url, stale: isStale(j) })),
    });
  }, []);

  useEffect(() => {
    refresh();
    // Jobs whose process vanished (killed, reboot) stop showing as running.
    reapStaleJobs().then((ids) => { if (ids.length) refresh(); }).catch(() => {});
    const id = setInterval(refresh, intervalMs);
    return () => clearInterval(id);
  }, [refresh, intervalMs]);

  return [snap, refresh];
}

/** How often the TUI follows releases in the background (release-poll). */
const RELEASE_POLL_EVERY_MS = 5 * 60_000;

export function App() {
  const app = useApp();
  const [cfg, setCfg] = useState(null);
  const [tab, setTab] = useState(0);
  let [cursor, setCursor] = useState(0); // eslint-disable-line prefer-const
  const [busy, setBusy] = useState(null);
  // Commands running in the background (label per command): the TUI stays usable meanwhile.
  const [bgJobs, setBgJobs] = useState({});
  const bgRunning = useRef(new Set());
  const [msg, setMsg] = useState('');
  // A key that posts on GitHub or starts paid work asks first: { text, run }; y runs it.
  const [confirm, setConfirm] = useState(null);
  // The `?` keys panel (bottom right), open until ? or Esc.
  const [help, setHelp] = useState(false);
  const [snap, refresh] = useSnapshot();
  const [win, setWin] = useState(0);
  const [prefs, setPrefs] = useState(() => ({ lcSort: 'project', hideMerged: true, ...loadPrefs() }));
  // The issue just moved with < / >: stays visible (even merged) and selected
  // while it re-sorts, until the cursor or the tab changes.
  const [pinned, setPinned] = useState(null);
  const updatePrefs = (patch) => setPrefs((p) => { const next = { ...p, ...patch }; savePrefs(next); return next; });

  useEffect(() => {
    try { setCfg(loadConfig()); }
    catch (err) { setMsg(`config error: ${err.message}`); }
  }, []);

  let list = tab === 0 ? queueWhy(snap, cfg)
    : tab === 1 ? [...snap.active, ...(snap.background ?? [])]
    : tab === JOBS_TAB ? snap.jobs
    : (() => { const stale = staleIds(snap); return Object.entries(snap.lifecycle).map(([id, v]) => ({ identifier: id, ...v, stale: stale.has(id) })); })();

  const mergedCount = tab === LIFECYCLE_TAB ? list.filter((v) => MERGED_LIKE.has(v.state)).length : 0;
  // Queue / Active: grouped by Linear project (no project last), order kept inside a group.
  // Lifecycle: the chosen sort (project groups by default), merged issues hidden unless shown.
  if (tab === LIFECYCLE_TAB) {
    if (prefs.hideMerged) list = list.filter((v) => !MERGED_LIKE.has(v.state) || v.identifier === pinned);
    list = sortLifecycle(list, prefs.lcSort);
  } else if (tab !== JOBS_TAB) list = groupByProject(list);
  const grouped = tab !== JOBS_TAB && (tab !== LIFECYCLE_TAB || prefs.lcSort === 'project');
  const pinnedAt = pinned ? list.findIndex((v) => v.identifier === pinned) : -1;
  if (pinnedAt >= 0 && pinnedAt !== cursor) cursor = pinnedAt; // follow it this frame too
  const selected = list[cursor] ?? null;

  useEffect(() => {
    if (pinnedAt >= 0) { setCursor(pinnedAt); return; }
    if (cursor >= list.length) setCursor(Math.max(0, list.length - 1));
  }, [list.length, cursor, pinnedAt]);

  const flash = (text) => {
    setMsg(text);
    setTimeout(() => setMsg(''), 4000);
  };

  const runPollAction = async () => {
    if (!cfg) return;
    setBusy('Polling Linear…');
    try {
      const client = makeClient(cfg.apiKey);
      const queue = loadQueue();
      const since = queue.lastPolledAt
        ? new Date(new Date(queue.lastPolledAt).getTime() - 60_000).toISOString()
        : null;
      const issues = await fetchAssignedIssues(client, {
        teamKey: cfg.teamKey,
        since,
        allowedStateTypes: cfg.allowedStateTypes,
        excludedStateNames: cfg.excludedStateNames,
      });
      let added = 0;
      const unroutable = [];
      for (const issue of issues) {
        let project;
        try { project = routeIssue(issue, cfg); } catch { continue; }
        if (!project) { unroutable.push(issue.identifier); continue; }
        if (skipReason(issue, cfg)) continue;
        queue.items.push({
          id: issue.id,
          identifier: issue.identifier,
          linearProject: issue.linearProject ?? null,
          title: issue.title,
          description: issue.description,
          url: issue.url,
          updatedAt: issue.updatedAt,
          state: issue.state,
          projectRel: project.rel,
          projectAbs: project.abs,
          labels: issue.labels,
          enqueuedAt: new Date().toISOString(),
        });
        added += 1;
      }
      // dedupe by identifier (keep first)
      const seenIds = new Set();
      queue.items = queue.items.filter((i) => {
        if (seenIds.has(i.identifier)) return false;
        seenIds.add(i.identifier);
        return true;
      });
      queue.lastPolledAt = new Date().toISOString();
      saveQueue(queue);
      flash(unroutable.length
        ? `Polled. +${added} queued · ${unroutable.length} not routed (no labelMap entry): ${unroutable.slice(0, 4).join(', ')}${unroutable.length > 4 ? '…' : ''}`
        : `Polled. +${added} queued.`);
    } catch (err) {
      flash(`Poll failed: ${err.message}`);
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const startSelected = () => {
    if (!cfg || !selected) return;
    const activeNow = countActive();
    if (activeNow >= cfg.maxConcurrent) {
      flash(`At capacity (${activeNow}/${cfg.maxConcurrent}). Free a slot first.`);
      return;
    }
    const id = selected.identifier;
    const lc = getLifecycle(id);
    if (!lc) {
      // Starting by hand from the TUI counts as approval: skip the plan gate.
      upsertLifecycle(id, {
        state: 'coding',
        linearId: selected.id ?? null,
        title: selected.title,
        description: selected.description ?? '',
        url: selected.url,
        labels: selected.labels ?? [],
        linearState: selected.state ?? 'Todo',
        projectRel: selected.projectRel,
        projectAbs: selected.projectAbs,
        fixRound: 0,
        qaRound: 0,
        prUrl: null,
      });
    }
    try {
      launchFromLifecycle(id, cfg);
      const queue = loadQueue();
      removeFromQueue(queue, id);
      saveQueue(queue);
      flash(`Launched ${id} (${getLifecycle(id).state})`);
    } catch (err) {
      flash(`Launch failed: ${err.message}`);
    }
    refresh();
  };

  const doneSelected = () => {
    if (!selected) return;
    clearActive(selected.identifier);
    flash(`Cleared lock for ${selected.identifier}`);
    refresh();
  };

  const LAUNCHABLE = AGENT_STAGES;

  const advanceSelected = (delta) => {
    if (!selected) return;
    const lc = getLifecycle(selected.identifier);
    if (!lc) {
      flash(`No lifecycle entry for ${selected.identifier}`);
      return;
    }
    const idx = STATES.indexOf(lc.state);
    const newIdx = Math.max(0, Math.min(STATES.length - 1, idx + delta));
    const newState = STATES[newIdx];
    if (newState === lc.state) { refresh(); return; }
    // Never step past a running session: it would keep running next to the new stage's,
    // and its exit would advance the issue again (e.g. a second QA env creation).
    const live = liveSession(selected.identifier);
    if (live) {
      flash(`${selected.identifier}: ${live.stage ?? lc.state} session still running (pid ${live.pid}) — wait for it, or X to abort`);
      return;
    }
    setPinned(selected.identifier);
    // No session runs: drop a leftover lockfile before the new stage.
    clearActive(selected.identifier);
    upsertLifecycle(selected.identifier, { state: newState });
    logEvent(selected.identifier, 'state', `${lc.state} → ${newState} (moved by hand in the TUI)`, { from: lc.state, to: newState });

    if (LAUNCHABLE.has(newState) && cfg) {
      const activeNow = countActive();
      if (activeNow >= cfg.maxConcurrent) {
        flash(`${selected.identifier}: ${lc.state} → ${newState} (concurrency full, not launching)`);
      } else {
        try {
          launchFromLifecycle(selected.identifier, cfg);
          flash(`${selected.identifier}: ${lc.state} → ${newState} (launched)`);
        } catch (err) {
          flash(`Launch failed: ${err.message}`);
        }
      }
    } else {
      flash(`${selected.identifier}: ${lc.state} → ${newState}`);
    }
    refresh();
  };

  const focusSelected = () => {
    if (!selected) return;
    const id = selected.identifier;
    const session = listActive().find((s) => s.identifier === id);
    if (!session) { flash(`No active session for ${id}`); return; }
    const res = focusSession({
      sessionId: session.sessionId,
      windowId: session.windowId,
      terminalApp: session.terminalApp,
    });
    flash(res.ok ? `Focused ${id} (tab#${session.tabIndex ?? '?'})` : `Focus failed: ${res.reason}`);
  };

  const checkPrSelected = () => {
    if (!selected) return;
    // Through reconcile: logged, synced to Linear, and with its guards (a PR that only mentions
    // the issue, or an issue already past its merge, is not moved). Writing the state here
    // once moved on-hold and release issues back to "merged" with no trace in the feed.
    runCli(['reconcile', selected.identifier], `Checking the PR of ${selected.identifier}…`);
  };

  // Run a issue-miner CLI command in a child process (its console output would break
  // the TUI) and flash its last line. `background`: keys keep working while it runs
  // (one at a time per command); otherwise input waits for it.
  const runCli = (args, label, { background = false, quiet = false } = {}) => {
    const name = args[0];
    if (background) {
      if (bgRunning.current.has(name)) { flash(`${name} is already running in the background`); return; }
      bgRunning.current.add(name);
      setBgJobs((j) => ({ ...j, [name]: label }));
    } else setBusy(label);
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ISSUE_MINER_VIA: `the TUI (${args.join(' ')})` } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      const last = stripAnsi(out).trim().split('\n').filter(Boolean).pop() ?? '';
      if (background) {
        bgRunning.current.delete(name);
        setBgJobs(({ [name]: _, ...rest }) => rest);
      } else setBusy(null);
      if (!quiet) flash(code === 0 ? (last || `${name} done`) : `${name} failed: ${last}`);
      refresh();
    });
  };

  // Releases move on without an unscoped `watch`: follow deploys, release tags and monitoring
  // checks (run in their window, skipped past it) every few minutes, in the background.
  const runCliRef = useRef(runCli);
  runCliRef.current = runCli;
  useEffect(() => {
    if (!cfg?.release?.enabled) return undefined;
    const tick = () => runCliRef.current(['release-poll'], 'following releases…', { background: true, quiet: true });
    const first = setTimeout(tick, 5_000);
    const id = setInterval(tick, RELEASE_POLL_EVERY_MS);
    return () => { clearTimeout(first); clearInterval(id); };
  }, [cfg?.release?.enabled]);

  const prOfSelected = () => selected?.prUrl ?? selected?.lc?.prUrl ?? (selected ? getLifecycle(selected.identifier)?.prUrl : null);
  // Approve the merge for issue-miner (nothing is posted on GitHub): pinned to the PR's
  // current head commit, so a later push needs a new approval. watch merges once green.
  const askApprove = () => {
    if (!selected) return;
    const id = selected.identifier;
    const url = prOfSelected();
    if (!url) { flash(`${id}: no PR yet`); return; }
    setBusy('Reading the PR head…');
    const pr = findPrForIssue(id);
    setBusy(null);
    if (!pr?.headRefOid || pr.state !== 'OPEN') { flash(`${id}: PR not open`); return; }
    setConfirm({
      text: `Approve the merge of ${prRef(pr.url)} at ${pr.headRefOid.slice(0, 7)}? y/n`,
      run: () => {
        upsertLifecycle(id, { mergeApproval: { at: new Date().toISOString(), oid: pr.headRefOid }, mergeHoldAt: null });
        logEvent(id, 'info', `merge approved in the TUI at ${pr.headRefOid.slice(0, 7)}`);
        flash(`${id}: merge approved at ${pr.headRefOid.slice(0, 7)} — watch merges it once GitHub allows`);
        refresh();
      },
    });
  };
  const holdMerge = () => {
    if (!selected) return;
    const id = selected.identifier;
    upsertLifecycle(id, { mergeApproval: null, mergeHoldAt: new Date().toISOString() });
    logEvent(id, 'info', 'merge on hold (TUI)');
    flash(`${id}: merge on hold`);
    refresh();
  };
  const askReleaseFix = () => {
    if (!selected) return;
    const id = selected.identifier;
    const lc = getLifecycle(id);
    if (lc?.state !== 'release-failed') { flash(`${id}: b drafts a revert/fix PR for a release-failed issue (this one is ${lc?.state ?? 'untracked'})`); return; }
    const again = lc.release?.fixPr?.url ? ` (one exists: ${prRef(lc.release.fixPr.url)})` : '';
    setConfirm({ text: `Draft a revert/fix PR for the ${lc.release?.stage ?? 'release'} regression of ${id}${again}? y/n`, run: () => runCli(['release-fix', id], `Starting release-fixing for ${id}…`) });
  };
  const askPrJob = (kind) => {
    if (!selected) return;
    const url = prOfSelected();
    if (!url) { flash(`${selected.identifier}: no PR yet`); return; }
    if (kind === 'qa') {
      setConfirm({
        text: `Start an E2E QA run of ${prRef(url)}? y: and post the result on the PR · l: keep it local · n: no`,
        run: () => runCli(['qa', url, '--comment'], 'Starting qa job (result posted on the PR)…'),
        alt: { key: 'l', run: () => runCli(['qa', url], 'Starting qa job…') },
      });
      return;
    }
    setConfirm({ text: `Start a fresh review of ${prRef(url)}? y/n`, run: () => runCli([kind, url], `Starting ${kind} job…`) });
  };

  // Which tabs a key works on (KEYMAP): elsewhere it says so instead of doing nothing.
  const allowed = (k) => {
    const e = KEYMAP.find((x) => x.k.split(' ').includes(k));
    if (!e || appliesTo(e, tab)) return true;
    flash(`${k} (${e.label}) works on the ${e.tabs.map((t) => TABS[t]).join(' / ')} tab${e.tabs.length > 1 ? 's' : ''}`);
    return false;
  };
  const ask = (text, run, alt) => setConfirm({ text: `${text} y/n`, run, alt });

  useInput((input, key) => {
    if (busy) return;
    if (confirm) {
      const c = confirm;
      setConfirm(null);
      if (input === 'y' || input === 'Y') c.run();
      else if (c.alt && input === c.alt.key) c.alt.run();
      else flash('Cancelled.');
      return;
    }
    if (input === '?') { setHelp((h) => !h); return; }
    if (key.escape) { setHelp(false); return; }
    if (input === 'q' || (key.ctrl && input === 'c')) { app.exit(); return; }
    const goTab = (t) => { setPinned(null); setTab(t); setCursor(0); };
    if (key.tab || key.rightArrow) { goTab((tab + 1) % TABS.length); return; }
    if (key.leftArrow) { goTab((tab - 1 + TABS.length) % TABS.length); return; }
    if (/^[1-9]$/.test(input) && Number(input) <= TABS.length) { goTab(Number(input) - 1); return; }
    if (key.upArrow || input === 'k') { setPinned(null); setCursor(Math.max(0, cursor - 1)); return; }
    if (key.downArrow || input === 'j') { setPinned(null); setCursor(Math.min(Math.max(0, list.length - 1), cursor + 1)); return; }
    if (MOVED[input]) {
      const e = KEYMAP.find((x) => x.k.split(' ').includes(MOVED[input]));
      flash(`${input} moved: ${e?.label ?? 'that action'} is now ${MOVED[input]}  ·  ? shows every key`);
      return;
    }
    if (input === 'r') { refresh(); flash('Refreshed.'); return; }
    if (input === 'p') { runPollAction(); return; }
    if (input === 'R') { ask('Reconcile every issue with GitHub and Linear?', () => runCli(['reconcile'], 'Reconciling all issues with GitHub and Linear…', { background: true })); return; }
    // Force past the usage thresholds until the blocking window resets (every watcher obeys); again to undo.
    if (input === 'u') {
      if (readUsageOverride()) { clearUsageOverride(); flash('Usage limit back on'); refresh(); return; }
      const gate = usageGate(cfg?.usageGate, { usage: snap.usageRaw, override: null });
      if (!gate) { flash('Nothing is on hold for usage'); return; }
      if (usageGate(cfg?.usageGate, { usage: snap.usageRaw, override: { until: Infinity } })) { flash(`Claude itself is refusing (${gate.reason}): cannot force`); return; }
      const until = gate.resumesAt ?? Date.now() + 5 * 3_600_000;
      ask(`Ignore the usage limit (${gate.reason}) until ${hm(until)}?`, () => {
        setUsageOverride(until);
        flash(`Usage limit ignored until ${hm(until)} — u again to undo`);
        refresh();
      });
      return;
    }
    // Jobs are read-only here: the issue actions below would create lifecycle entries for them.
    if (tab === JOBS_TAB) {
      if (key.return && selected) flash(`issue-miner jobs ${selected.id}  ·  issue-miner logs ${selected.id} -f`);
      else if (input && !allowed(input)) return;
      return;
    }
    if (key.return) { startSelected(); return; }
    const k = input === '.' ? '>' : input === ',' ? '<' : input;
    if (!k || !allowed(k)) return;
    if (k === 's') { startSelected(); return; }
    if (k === 'd') { doneSelected(); return; }
    if (k === '>') { advanceSelected(1); return; }
    if (k === '<') { advanceSelected(-1); return; }
    if (k === 'w') { setWin((w) => (w + 1) % WINDOWS.length); return; }
    if (k === 'o') {
      const lcSort = LC_SORTS[(LC_SORTS.indexOf(prefs.lcSort) + 1) % LC_SORTS.length];
      updatePrefs({ lcSort });
      setPinned(null);
      setCursor(0);
      flash(`Sorted by ${lcSort}`);
      return;
    }
    if (k === 'm') {
      updatePrefs({ hideMerged: !prefs.hideMerged });
      setPinned(null);
      setCursor(0);
      flash(prefs.hideMerged ? `Showing ${mergedCount} finished` : `Hiding ${mergedCount} finished`);
      return;
    }
    if (!selected) return;
    const id = selected.identifier;
    if (k === 'c') { checkPrSelected(); return; }
    if (k === 'f') { focusSelected(); return; }
    if (k === 'a') {
      if (getLifecycle(id)?.state === 'awaiting-approval') ask(`Approve the plan of ${id} and start coding?`, () => runCli(['approve', id], `Approving the plan of ${id}…`));
      else askApprove();
      return;
    }
    if (k === 'h') { holdMerge(); return; }
    if (k === 'v') { askPrJob('review'); return; }
    if (k === 'e') { askPrJob('qa'); return; }
    if (k === 'b') { askReleaseFix(); return; }
    if (k === 't') { ask(`Re-triage ${id} (starts a triage session)?`, () => runCli(['triage', id], `Re-triaging ${id}…`)); return; }
    if (k === 'l') {
      const qa = ['qa-provisioning', 'qa-running'].includes(selected.state ?? selected.lc?.state) || selected.kind === 'qa';
      flash(qa ? `issue-miner logs ${id} --qa -f   (live QA agent, until the run ends)` : `issue-miner logs ${id} -f   ·   --qa -f for the live QA run`);
      return;
    }
    if (k === 'D') { ask(`Drop ${id} from the queue?`, () => runCli(['skip', id], `Dropping ${id} from the queue…`)); return; }
    if (k === 'x') {
      if (isPaused(id)) {
        clearPaused(id);
        logEvent(id, 'info', 'resumed in the TUI');
        flash(`${id}: resumed`);
      } else {
        setPaused(id);
        logEvent(id, 'info', 'paused in the TUI: nothing advances it until resumed (x)');
        flash(`${id}: paused (auto-advance suppressed)`);
      }
      refresh();
      return;
    }
    if (k === 'X') {
      ask(`Abort ${id}? Its lock is cleared, it is marked failed and paused.`, () => {
        clearActive(id);
        setPaused(id);
        const was = getLifecycle(id)?.state ?? null;
        upsertLifecycle(id, { state: 'failed' });
        logEvent(id, 'state', `${was ?? 'new'} → failed (aborted in the TUI, X)`, { from: was, to: 'failed' });
        flash(`${id}: aborted (failed + paused)`);
        refresh();
      });
    }
  });

  const header = headerModel(cfg, snap);
  const footerMsg = confirm ? confirm.text : msg;
  const keys = packChips(footerKeys(tab).map(([k, label]) => ({ k, label, w: k.length + 1 + label.length })), innerWidth());
  const helpRows = help ? panelRows(keyGroups(tab), innerWidth()) : [];
  // The frame fills the terminal (footer pinned at the bottom). The ? panel is drawn over
  // the body (absolute, anchored to its bottom-right), so opening it moves nothing.
  const frameH = Math.max(10, (process.stdout.rows || 40) - 1);
  const chrome = header.lines + 3 /* blank, tabs, rule */ + (list.length ? 1 : 0) /* column heads */ + footerLines(keys, { bg: Object.keys(bgJobs).length > 0 });
  const layout = planLayout({ tab, list, hasSelection: Boolean(selected), snap, chrome, grouped });
  return html`
    <${Box} flexDirection="column" paddingX=${1} minHeight=${frameH}>
     <${Box} flexDirection="column" flexGrow=${1}>
      <${Header} model=${header} snap=${snap} />
      <${Tabs} tab=${tab} snap=${snap} prefs=${prefs} />
      <${Box} flexDirection="column">
        ${list.length === 0
          ? html`<${EmptyState} tab=${tab} hiddenMerged=${tab === LIFECYCLE_TAB && prefs.hideMerged ? mergedCount : 0} />`
          : [
            html`<${ColumnHeads} key="heads" tab=${tab} />`,
            ...viewportLines(list, tab, cursor, layout.list, grouped).map((ln) => (
              ln.kind === 'more' ? html`<${Text} key=${ln.key} dimColor>  ${ln.text}<//>`
              : ln.kind === 'header' ? html`<${GroupHeader} key=${ln.key} project=${ln.project} count=${ln.count} />`
              : html`<${Row} key=${ln.key} item=${ln.item} selected=${ln.i === cursor} tab=${tab} />`)),
          ]}
      <//>
      ${tab === ACTIVE_TAB && layout.timelineRows > 0 && html`<${Timeline} events=${snap.allEvents} jobs=${snap.rawJobs} win=${WINDOWS[win]} liveIds=${liveIssueIds(snap)} urls=${timelineUrls(snap)} maxRows=${layout.timelineRows} />`}
      ${selected && tab !== 0 && layout.detailItems > 0 && html`<${Detail} identifier=${selected.identifier} maxItems=${layout.detailItems} />`}
      ${tab === ACTIVE_TAB && html`<${Activity} events=${layout.activity > 0 ? snap.events.slice(-layout.activity) : []} />`}
      ${help && html`
        <${Box} position="absolute" width="100%" height="100%" flexDirection="column" justifyContent="flex-end" alignItems="flex-end">
          <${KeysPanel} tab=${tab} rows=${helpRows} />
        <//>`}
     <//>
      <${Footer} busy=${busy} bg=${Object.values(bgJobs).join(' · ') || null} msg=${footerMsg} selected=${selected} keys=${keys} />
    <//>
  `;
}

// A working state with no session / QA process behind it (crashed, machine
// slept, killed): counted apart so the header shows only what really runs.
function staleIds(snap) {
  const live = liveIssueIds(snap);
  return new Set(Object.entries(snap.lifecycle)
    .filter(([id, v]) => WORKING.has(v.state) && !live.has(id) && !v.awaitingSlot)
    .map(([id]) => id));
}

function staleHint(stale) {
  return `${[...stale].join(', ')}: no session, retry with issue-miner start ID or abort with X`;
}

const cols = () => process.stdout.columns || 140;
const innerWidth = () => Math.max(20, cols() - 3); // paddingX + one spare column
const narrow = () => cols() < 110;

// Greedy wrap of fixed-width chips (header counters, key hints) into lines.
function packChips(chips, width, gap = 2) {
  const lines = [[]];
  let used = 0;
  for (const chip of chips) {
    const need = (used ? gap : 0) + chip.w;
    if (used && used + need > width) { lines.push([]); used = 0; }
    lines.at(-1).push(chip);
    used += used ? gap + chip.w : chip.w;
  }
  return lines;
}

function headerModel(cfg, snap) {
  const stale = staleIds(snap);
  const waiting = Object.values(snap.lifecycle).filter((v) => v.awaitingSlot && WORKING.has(v.state)).length;
  const max = cfg?.maxConcurrent ?? '?';
  const chips = [
    { glyph: '≡', label: 'queue', n: snap.queue.length, color: C.accent },
    { glyph: '▶', label: 'active', n: `${snap.active.length}/${max}`, color: snap.active.length >= (cfg?.maxConcurrent ?? Infinity) ? C.warn : C.accent },
    ...(snap.background?.length ? [{ glyph: '◆', label: 'QA', n: snap.background.length, color: C.ok }] : []),
    ...STATES.map((s) => [s, Object.entries(snap.lifecycle)
      .filter(([id, v]) => v.state === s && !stale.has(id) && !(v.awaitingSlot && WORKING.has(s))).length])
      .filter(([, n]) => n > 0)
      .map(([s, n]) => ({ glyph: stageGlyph(s), label: s, n, color: stageColor(s), dim: !stageColor(s) })),
    ...(waiting ? [{ glyph: '…', label: 'waiting for slot', n: waiting, color: C.warn }] : []),
    ...(stale.size ? [{ glyph: '✗', label: 'stale', n: stale.size, color: C.danger }] : []),
    ...(usageGate(cfg?.usageGate, { usage: snap.usageRaw }) ? [{ glyph: '⏸', label: 'new sessions on hold (usage)', n: '', color: C.warn }] : []),
    ...(readUsageOverride() ? [{ glyph: '⏵', label: `usage limit ignored until ${hm(readUsageOverride().until)}`, n: '', color: C.danger }] : []),
  ].map((c) => ({ ...c, w: `${c.glyph} ${c.label} ${c.n}`.length }));
  const lines = packChips(chips, innerWidth());
  return { cfg, stale, chipLines: lines, lines: 1 + lines.length + (stale.size ? 1 : 0) };
}

function Header({ model, snap }) {
  const { cfg, stale, chipLines } = model;
  const updated = snap.at ? new Date(snap.at).toLocaleTimeString('en-GB', { hour12: false }) : '';
  return html`
    <${Box} flexDirection="column">
      <${Box} justifyContent="space-between">
        <${Box} flexShrink=${1}><${Text} wrap="truncate-end">
          <${Text} bold color=${C.accent}>◆ issue-miner<//>
          <${Text} dimColor>  team ${cfg?.teamKey ?? '?'} · max ${cfg?.maxConcurrent ?? '?'} parallel · ${cfg?.maxFixRounds ?? '?'} fix rounds<//>
        <//><//>
        <${Box} flexShrink=${0} marginLeft=${2}><${Text}>
          ${(snap.usage?.windows ?? []).map((w) => html`<${Text} key=${w.label}><${Text} dimColor>${w.label} <//><${Text} color=${w.tone}>${w.text}<//><${Text} dimColor> · <//><//>`)}
          <${Text} dimColor>${updated ? `↻ ${updated}` : ''}<//>
        <//><//>
      <//>
      ${chipLines.map((line, i) => html`
        <${Text} key=${i}>
          ${line.map((c, j) => html`
            <${Text} key=${c.label}>${j ? '  ' : ''}<${Text} color=${c.color} dimColor=${c.dim}>${c.glyph} ${c.label} <//><${Text} bold>${c.n}<//><//>`)}
        <//>`)}
      ${stale.size ? html`<${Text} color=${C.danger} wrap="truncate-end">▲ ${staleHint(stale)}<//>` : null}
    <//>
  `;
}

const tabCount = (i, snap, prefs = {}) => [snap.queue.length, snap.active.length + (snap.background?.length ?? 0),
  Object.values(snap.lifecycle).filter((v) => !prefs.hideMerged || !MERGED_LIKE.has(v.state)).length, snap.jobs.length][i];

// Selected tab: inverse + bold (the terminal's own colors swapped, readable on
// any theme) plus a ▸ marker, so it does not depend on color either.
function Tabs({ tab, snap, prefs }) {
  return html`
    <${Box} flexDirection="column" marginTop=${1}>
      <${Text} wrap="truncate-end">
        ${TABS.map((t, i) => html`
          <${Text} key=${t}>
            ${i ? html`<${Text} dimColor>│<//>` : ''}
            ${i === tab
              ? html`<${Text} bold inverse> ▸ ${t} ${tabCount(i, snap, prefs)} <//>`
              : html`<${Text}>   ${t} <${Text} dimColor>${tabCount(i, snap, prefs)}<//> <//>`}
          <//>`)}
      <//>
      <${Text} dimColor>${'─'.repeat(innerWidth())}<//>
    <//>
  `;
}

// Column widths shared by the column heads and the rows of each tab.
function colW() {
  const n = narrow();
  return {
    id: 10, prio: 4, project: n ? 13 : 22, stage: 19, pr: 13, elapsed: 7,
    where: n ? 18 : 22, when: 12, job: n ? 20 : 26, status: 21,
  };
}

function ColumnHeads({ tab }) {
  const w = colW();
  const parts = tab === 0 ? [['#', 4], ['STATUS', 11], ['PRI', w.prio + 1], ['ISSUE', w.id + 1], ['PROJECT', w.project + 1], ['WAITING ON · TITLE', 0]]
    : tab === ACTIVE_TAB ? [['ISSUE', w.id + 1], ['STAGE', w.stage + 1], ...(narrow() ? [] : [['PR', w.pr + 1]]), ['ELAPSED', w.elapsed + 1], ['SESSION', w.where + 1], ['LAST ACTION', 0]]
    : tab === JOBS_TAB ? [['STARTED', w.when], ['JOB', w.job + 1], ['STATUS', w.status + 1], ['RESULT', 0]]
    : [['ISSUE', w.id + 1], ['STATE', w.stage + 1], ['PR', w.pr + 1], ['NOTES · TITLE', 0]];
  return html`<${Text} dimColor bold wrap="truncate-end">  ${parts.map(([t, n]) => (n ? pad(t, n) : t)).join('')}<//>`;
}

const EMPTY = [
  ['Queue is empty.', 'Press p to poll Linear for issues assigned to you.'],
  ['No agent sessions running.', 'Launch one from the Queue tab with s or Enter.'],
  ['No issues tracked yet.', 'Issues show up here once launched from the Queue.'],
  ['No one-off PR jobs yet.', 'Start one with issue-miner review <pr> or issue-miner qa <pr>.'],
];

function EmptyState({ tab, hiddenMerged = 0 }) {
  const [what, next] = hiddenMerged ? [`Nothing in progress (${hiddenMerged} finished hidden).`, 'Press m to show finished issues.'] : EMPTY[tab];
  return html`
    <${Box} flexDirection="column" paddingLeft=${2}>
      <${Text} wrap="truncate-end">○ ${what}<//>
      <${Text} dimColor wrap="truncate-end">${next}<//>
    <//>
  `;
}

// ❯ marker + inverse identifier + bold text: the focused row stands out by
// shape and weight, not only by hue.
function Marker({ selected }) {
  return html`<${Text} bold color=${C.accent}>${selected ? '❯ ' : '  '}<//>`;
}

function IdCell({ text, url, n, selected }) {
  return html`<${Text} bold=${selected} inverse=${selected}>${link(text, url, n)}<//>`;
}

function StatusBadge({ glyph, label, color, n, dim }) {
  return html`<${Text} color=${color} dimColor=${dim}>${pad(`${glyph} ${label}`, n)}<//>`;
}

// Queue tab: why each item is (not) starting, as explained by the scheduler.
const QUEUE_STATUS = {
  next: ['▶', 'next', C.ok],
  'waiting-slot': ['…', 'slot', undefined],
  blocked: ['⊘', 'blocked', C.danger],
  'project-paused': ['⏸', 'paused', C.warn],
  'project-busy': ['◐', 'busy', C.warn],
  'usage-hold': ['⏸', 'usage', C.warn],
};

/**
 * The queue in launch order, each item with `why` (lib/scheduler.js explainQueue):
 * blockers' states come from watch's last Linear check (item.blockerStates).
 */
function queueWhy(snap, cfg) {
  if (!cfg) return snap.queue;
  const linear = Object.assign({}, ...snap.queue.map((i) => i.blockerStates ?? {}));
  const why = explainQueue(snap.queue, {
    maxConcurrent: cfg.maxConcurrent,
    parallelPerProject: cfg.worktrees?.enabled,
    blockerCleared: (id) => blockerIsCleared({ lifecycleState: snap.lifecycle[id]?.state, linearState: linear[id] }, cfg),
    usageHold: usageGate(cfg.usageGate, { usage: snap.usageRaw })?.reason ?? null,
    stacking: { enabled: cfg.stacking?.enabled, qaEnabled: cfg.qa?.enabled },
  });
  return why.map((e) => ({ ...e.item, why: e }));
}

function Row({ item, selected, tab }) {
  const w = colW();
  if (tab === 0) {
    const p = item.priority ?? 0;
    const prioLabel = ['—', 'URG', 'HI', 'MED', 'LO'][p] ?? '—';
    const prioColor = [undefined, C.danger, C.danger, C.warn, undefined][p];
    const why = item.why;
    const [glyph, label, color] = QUEUE_STATUS[why?.status] ?? ['·', why?.status ?? '', undefined];
    // Blocked: each open blocker with what it waits on; otherwise the reason when it is not obvious.
    const blockers = why?.status === 'blocked'
      ? why.blockers.filter((b) => !b.cleared).map((b) => `${b.id}${b.state ? ` ${b.state}` : ''}`).join(', ')
      : '';
    const note = blockers ? `⊘ ${blockers} · ` : ['project-paused', 'project-busy', 'usage-hold'].includes(why?.status) ? `${describeWhy(why)} · ` : '';
    const order = why ? `#${why.order}` : '';
    const noteText = truncate(note, Math.max(24, Math.floor((process.stdout.columns || 140) / 2)));
    return html`
      <${Text}>
        <${Marker} selected=${selected} />
        <${Text} dimColor>${pad(order, 4)}<//>
        <${StatusBadge} glyph=${glyph} label=${label} color=${color} dim=${!color} n=${11} />
        <${Text} bold=${p === 1} color=${prioColor} dimColor=${!prioColor}> ${pad(prioLabel, w.prio)}<//>
        <${IdCell} text=${item.identifier} url=${item.url} n=${w.id} selected=${selected} />
        <${Text} dimColor> ${pad(item.projectRel, w.project)} <//>
        <${Text} color=${blockers ? C.danger : C.warn}>${noteText}<//>
        <${Text} bold=${selected}>${fit(item.title, 2 + 4 + 11 + 1 + w.prio + w.id + w.project + 2 + noteText.length)}<//>
      <//>
    `;
  }
  if (tab === ACTIVE_TAB) {
    const elapsed = formatDuration(Math.max(0, Math.round((Date.now() - new Date(item.spawnedAt).getTime()) / 1000)));
    const sum = item.sum;
    const spent = formatCost(issueCost(item.identifier));
    const where = item.kind === 'qa'
      ? `${item.stage === 'qa-running' ? 'QA run' : 'creating env'}${item.tests ? ` · ${item.tests}` : ''}`
      : sum ? `${sum.tools} tools · idle ${formatDuration(sum.idleSec)}${spent ? ` · ${spent}` : ''}` : (item.tabIndex != null ? `tab#${item.tabIndex}` : '');
    const errs = sum?.errors ? `✗ ${sum.errors} err  ` : '';
    const showPr = !narrow();
    const used = 2 + w.id + 1 + w.stage + 1 + (showPr ? w.pr + 1 : 0) + w.elapsed + 1 + w.where + 1 + errs.length;
    return html`
      <${Text}>
        <${Marker} selected=${selected} />
        <${IdCell} text=${item.identifier} url=${item.lc?.url} n=${w.id} selected=${selected} />
        <${Text}> <//>
        <${StatusBadge} glyph=${stageGlyph(item.stage)} label=${item.stage ?? ''} color=${stageColor(item.stage) ?? C.warn} n=${w.stage} />
        ${showPr ? html`<${Text} color=${C.alt}> ${prCellText(item.lc?.prUrl, w.pr)}<//>` : null}
        <${Text}> ${pad(elapsed, w.elapsed)} <//>
        <${Text} dimColor>${pad(where, w.where)} <//>
        <${Text} color=${C.danger}>${errs}<//>
        <${Text} bold=${selected} dimColor=${!selected}>${fit(item.kind === 'qa' ? (item.lastLine || item.lc?.qa?.target || '') : (sum?.lastAction ?? item.title), used)}<//>
      <//>
    `;
  }
  if (tab === JOBS_TAB) {
    const finished = JOB_FINISHED.has(item.state);
    const status = item.state === 'failed' ? 'failed' : finished ? (item.result?.verdict ?? 'done') : item.phase;
    const [glyph, color] = item.state === 'failed' || item.stale ? ['✗', C.danger]
      : !finished ? ['●', C.accent]
      : /^(CLEAN|PASS)$/.test(status) ? ['✓', C.ok] : /SKIPPED/.test(status) ? ['–', undefined] : ['!', C.warn];
    const when = new Date(item.createdAt).toLocaleString('en-GB', { hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '');
    return html`
      <${Text}>
        <${Marker} selected=${selected} />
        <${Text} dimColor>${pad(when, w.when)}<//>
        <${IdCell} text=${item.child ? `  └ run ${item.run}` : `${displayId(item.id)}${item.runs > 1 ? ` ×${item.runs}` : ''}`} url=${item.pr.url} n=${w.job} selected=${selected} />
        <${Text}> <//>
        <${StatusBadge} glyph=${glyph} label=${item.stale ? `${status} · gone` : status} color=${color} dim=${!color} n=${w.status} />
        ${(() => { const c = formatCost(issueCost(item.id)); return c ? html`<${Text} color=${C.accent}> ${c}<//>` : null; })()}
        <${Text} bold=${selected}> ${fit(item.result?.summary ?? item.result?.reason ?? item.pr.title, 2 + w.when + w.job + 1 + w.status + 1 + 8)}<//>
      <//>
    `;
  }
  // lifecycle
  const tags = [
    ...(item.stale ? [['stale', C.danger]] : []),
    ...(item.fixRound ? [[`fix#${item.fixRound}`, C.warn]] : []),
    ...(item.qa?.verdict ? [[`qa:${item.qa.verdict}`, /^(PASS|CLEAN)$/.test(item.qa.verdict) ? C.ok : C.warn]] : []),
    ...(item.release?.stage && item.state?.startsWith('release') ? [[describeRelease(item.release), item.state === 'release-failed' ? C.danger : C.info]] : []),
    ...(formatCost(issueCost(item.identifier)) ? [[formatCost(issueCost(item.identifier)), C.accent]] : []),
  ];
  const tagsW = tags.reduce((n, [t]) => n + t.length + 1, 0);
  const used = 2 + w.id + 1 + w.stage + 1 + w.pr + 1 + tagsW;
  return html`
    <${Text}>
      <${Marker} selected=${selected} />
      <${IdCell} text=${item.identifier} url=${item.url} n=${w.id} selected=${selected} />
      <${Text}> <//>
      ${item.stale
        ? html`<${StatusBadge} glyph="✗" label=${item.state} color=${C.danger} n=${w.stage} />`
        : html`<${StatusBadge} glyph=${stageGlyph(item.state)} label=${item.state} color=${stageColor(item.state)} dim=${!stageColor(item.state)} n=${w.stage} />`}
      <${Text} color=${C.alt}> ${prCellText(item.prUrl, w.pr)} <//>
      ${tags.map(([t, color]) => html`<${Text} key=${t} color=${color}>${t} <//>`)}
      ${item.attention
        ? html`<${Text} color=${C.danger} bold>▲ ${fit(item.attention, used + 2)}<//>`
        : html`<${Text} bold=${selected}>${fit(item.title ?? '', used)}<//>`}
    <//>
  `;
}

const ITEM_STYLE = {
  say: { glyph: '“' },
  tool: { glyph: '▸', color: C.accent },
  error: { glyph: '✗', color: C.danger },
  done: { glyph: '■', color: C.ok },
  raw: { glyph: ' ', dim: true },
};

// Panel title: bold name, dim context, never wraps (the layout counts one line).
function PanelTitle({ title, hint }) {
  return html`<${Text} wrap="truncate-end"><${Text} bold>${title}<//><${Text} dimColor>${hint ? `  ${hint}` : ''}<//><//>`;
}

// Last lines of the selected issue's latest session: what the agent is doing right now.
function Detail({ identifier, maxItems = 8 }) {
  const path = latestLog(identifier);
  const width = Math.max(60, cols() - 8);
  const items = path ? parseLog(path, { width }).filter((i) => i.kind !== 'raw').slice(-Math.max(1, maxItems)) : [];
  return html`
    <${Box} flexDirection="column" marginTop=${1} borderStyle="round" borderDimColor paddingX=${1}>
      <${PanelTitle} title=${`Session · ${labelOf(identifier)}`} hint=${`${path ? 'latest' : 'none (headless mode only)'} · full log: issue-miner logs ${identifier} -f`} />
      ${items.map((it, i) => {
        const s = ITEM_STYLE[it.kind] ?? ITEM_STYLE.raw;
        return html`<${Text} key=${i} color=${s.color} dimColor=${s.dim} wrap="truncate-end">${s.glyph} ${it.text}<//>`;
      })}
    <//>
  `;
}


// What ran in parallel over the last hour(s): one bar per issue/job, colored by stage.
const TIMELINE_LEGEND = [
  ['triage/plan', 'triaging'], ['code', 'coding'], ['review', 'reviewing'], ['fix', 'fixing'],
  ['open PR', 'opening-pr'], ['QA', 'qa-running'], ['PR fix', 'pr-fixing'],
];
/** Last non-empty line of a plain-text log (ANSI stripped), or ''. */
function lastLogLine(path) {
  if (!path || !existsSync(path)) return '';
  try {
    const lines = readFileSync(path, 'utf8').slice(-4000).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.at(-1) ?? '';
  } catch { return ''; }
}

/** QA runs and QA env creation in flight (detached processes, no session slot), as Active rows. */
function backgroundRuns(lifecycle) {
  return Object.entries(lifecycle)
    .filter(([, v]) => v.state === 'qa-running' || v.state === 'qa-provisioning')
    .map(([id, v]) => {
      const running = v.state === 'qa-running';
      const logPath = running ? v.qa?.logPath : (v.qaEnv?.logPath ?? v.qa?.logPath);
      return {
        identifier: id, kind: 'qa', stage: v.state, lc: v, logPath,
        spawnedAt: (running ? v.qa?.startedAt : v.qaEnv?.startedAt) ?? v.qa?.startedAt ?? new Date().toISOString(),
        tests: running ? formatTestCounts(readQaTests(id)) : '',
        lastLine: lastLogLine(logPath),
      };
    });
}

// Issues with a process right now: active sessions + QA env creation / QA runs (not slot-tracked).
function liveIssueIds(snap) {
  const ids = new Set(snap.active.map((a) => a.identifier));
  for (const [id, v] of Object.entries(snap.lifecycle)) {
    if (v.state === 'qa-running' || v.state === 'qa-provisioning') ids.add(id);
  }
  return ids;
}

// Issue → Linear url, job → PR url, for clickable timeline labels.
function timelineUrls(snap) {
  const urls = {};
  for (const [id, v] of Object.entries(snap.lifecycle)) if (v.url) urls[id] = v.url;
  for (const j of snap.rawJobs) urls[j.id] = j.pr?.url;
  return urls;
}

function Timeline({ events, jobs, win, liveIds, urls = {}, maxRows = 12 }) {
  const [label, windowMs] = win;
  const now = Date.now();
  const labelW = 19;
  const width = Math.max(30, cols() - labelW - 8);
  const rows = buildTimeline({ events, jobs, now, windowMs, liveIds });
  const shown = rows.slice(0, Math.max(1, maxRows));
  const running = rows.filter((r) => r.running).length;
  return html`
    <${Box} flexDirection="column" marginTop=${1} borderStyle="round" borderDimColor paddingX=${1}>
      <${PanelTitle} title=${`Timeline · last ${label}`} hint=${`${running} running · peak ${peakParallel(rows)} in parallel${rows.length > shown.length ? ` · ${rows.length - shown.length} more not shown` : ''} · w change window`} />
      ${shown.length === 0
        ? html`<${Text} dimColor>○ Nothing ran in the last ${label}. Press w for a longer window.<//>`
        : shown.map((r) => html`
          <${Text} key=${r.id}>
            <${Text} bold=${r.running} dimColor=${!r.running}>${link(labelOf(r.id), urls[r.id], labelW - 2)}<//>
            <${Text} color=${C.accent}>${r.running ? '▶ ' : '  '}<//>
            ${rowCells(r.spans, { now, windowMs, width }).map((c, i) => (c.stage
              ? html`<${Text} key=${i} color=${timelineColor(c.stage)} dimColor=${!timelineColor(c.stage)}>${stageFill(c.stage).repeat(c.n)}<//>`
              : html`<${Text} key=${i} dimColor>${'·'.repeat(c.n)}<//>`))}
          <//>`)}
      <${Text} dimColor>${' '.repeat(labelW)}${timelineAxis(windowMs, width)}<//>
      <${Text} wrap="truncate-end">
        ${TIMELINE_LEGEND.map(([name, stage]) => html`<${Text} key=${name}><${Text} color=${timelineColor(stage)} dimColor=${!timelineColor(stage)}>${stageFill(stage)}<//> ${name}   <//>`)}
      <//>
    <//>
  `;
}
function timelineAxis(windowMs, width) {
  const mins = windowMs / 60_000;
  const fmt = (m) => (m === 0 ? 'now' : m >= 120 ? `-${Math.round(m / 60)}h` : `-${Math.round(m)}m`);
  const chars = Array(width).fill(' ');
  for (const q of [0, 0.25, 0.5, 0.75, 1]) {
    const text = fmt(Math.round(mins * (1 - q)));
    const at = Math.min(width - text.length, Math.max(0, Math.round(q * (width - 1)) - (q === 0 ? 0 : Math.floor(text.length / 2))));
    for (let i = 0; i < text.length; i += 1) chars[at + i] = text[i];
  }
  return chars.join('');
}

const EVENT_STYLE = {
  state: { glyph: '»', color: C.accent },
  launch: { glyph: '▶', color: C.ok },
  attention: { glyph: '▲', color: C.danger },
  error: { glyph: '✗', color: C.danger },
  info: { glyph: '·', dim: true },
  test: { glyph: '·' },
};
const TEST_TONE = { passed: C.ok, failed: C.danger, flaky: C.warn };

function Activity({ events }) {
  if (!events.length) return null;
  return html`
    <${Box} flexDirection="column" marginTop=${1}>
      <${PanelTitle} title="Recent events" />
      ${events.map((e, i) => {
        const s = EVENT_STYLE[e.type] ?? { glyph: '·' };
        return html`
          <${Text} key=${i} wrap="truncate-end">
            <${Text} dimColor>${new Date(e.at).toLocaleTimeString('en-GB', { hour12: false })}  <//>
            <${Text} bold>${pad(labelOf(e.id), 18)} <//>
            <${Text} color=${e.type === 'test' ? TEST_TONE[e.status] : s.color} dimColor=${s.dim}>${s.glyph} ${e.msg}<//>
          <//>`;
      })}
    <//>
  `;
}

// The `?` panel, bottom right: every key that works on this tab, in KEYMAP's columns.
// "y" marks keys that ask before doing anything.
function KeysPanel({ tab, rows }) {
  // Drawn over the frame: Ink paints only the cells a Text writes, so every cell of the
  // panel (border, padding, gaps) is a written character, else the list shows through.
  const GAP = '   ';
  const cols = rows.map((row) => row.map((g) => ({ g, w: columnWidth(g), kw: Math.max(...g.entries.map((e) => e.k.length)) })));
  const title = ['Keys · ' + TABS[tab], '   y = asks before running · ? or Esc closes'];
  const inner = Math.max(title[0].length + title[1].length, ...cols.map((r) => r.reduce((n, c, i) => n + c.w + (i ? GAP.length : 0), 0)));
  const lines = [];
  cols.forEach((row, r) => {
    if (r) lines.push([{ t: '' }]);
    const height = 1 + Math.max(...row.map((c) => c.g.entries.length));
    for (let i = 0; i < height; i++) {
      const segs = [];
      row.forEach((c, j) => {
        if (j) segs.push({ t: GAP });
        if (i === 0) { segs.push({ t: pad(c.g.group, c.w), color: C.alt, bold: true }); return; }
        const e = c.g.entries[i - 1];
        if (!e) { segs.push({ t: ' '.repeat(c.w) }); return; }
        const tail = e.asks ? ' y' : '';
        segs.push({ t: pad(e.k, c.kw), color: C.accent, bold: true }, { t: ` ${e.label}` }, { t: tail, dim: true }, { t: ' '.repeat(Math.max(0, c.w - c.kw - 1 - e.label.length - tail.length)) });
      });
      lines.push(segs);
    }
  });
  const fill = (segs) => {
    const used = segs.reduce((n, s) => n + s.t.length, 0);
    return [...segs, { t: ' '.repeat(Math.max(0, inner - used)) }];
  };
  const edge = (t) => html`<${Text} color=${C.accent}>${t}<//>`;
  const line = (segs, key) => html`
    <${Text} key=${key}>${edge('│ ')}${fill(segs).map((s, i) => html`<${Text} key=${i} color=${s.color} bold=${s.bold} dimColor=${s.dim}>${s.t}<//>`)}${edge(' │')}<//>`;
  return html`
    <${Box} flexDirection="column" flexShrink=${0}>
      ${edge(`╭${'─'.repeat(inner + 2)}╮`)}
      ${line([{ t: title[0], bold: true }, { t: title[1], dim: true }], 'title')}
      ${lines.map((segs, i) => line(segs, i))}
      ${edge(`╰${'─'.repeat(inner + 2)}╯`)}
    <//>
  `;
}

// rule + key lines + status line + issue link + PR link
// rule + key hints + message + selected + PR, plus the background-jobs line when one runs:
// a frame one line taller than the terminal makes Ink redraw the whole screen (flicker).
const footerLines = (keys, { bg = false } = {}) => 1 + keys.length + 3 + (bg ? 1 : 0);

const FAILED_MSG = /fail|error|no |not |capacity|full/i;

function Footer({ busy, bg, msg, selected, keys }) {
  const prUrl = selected?.prUrl ?? selected?.lc?.prUrl;
  return html`
    <${Box} flexDirection="column">
      <${Text} dimColor>${'─'.repeat(innerWidth())}<//>
      ${keys.map((line, i) => html`
        <${Text} key=${i}>
          ${line.map((h, j) => html`<${Text} key=${h.k}>${j ? '  ' : ''}<${Text} bold color=${C.accent}>${h.k}<//> <${Text} dimColor>${h.label}<//><//>`)}
        <//>`)}
      ${busy
        ? html`<${Box}><${Text} color=${C.accent}><${Spinner} /><//><${Text}> ${busy}<//><//>`
        : msg
          ? html`<${Text} color=${FAILED_MSG.test(msg) ? C.danger : C.ok} wrap="truncate-end">${FAILED_MSG.test(msg) ? '✗' : '✓'} ${msg}<//>`
          : html`<${Text}> <//>`}
      ${bg ? html`<${Box}><${Text} color=${C.accent}><${Spinner} /><//><${Text} dimColor> ${bg} (background)<//><//>` : null}
      ${selected
        ? html`<${Text} wrap="truncate-end"><${Text} dimColor>→ <//><${Text} bold>${selected.identifier}<//>  <${Text} dimColor>${selected.url ?? selected.lc?.url ?? ''}<//><//>`
        : html`<${Text} dimColor>→ nothing selected<//>`}
      ${prUrl ? html`<${Text} wrap="truncate-end"><${Text} color=${C.alt}>  PR ${prRef(prUrl)}<//>  <${Text} dimColor>${prUrl}<//><//>` : null}
    <//>
  `;
}
// Clickable cells: OSC 8 hyperlinks (iTerm2, WezTerm, kitty, VS Code…) around
// the padded text. Ink 5 measures and truncates them by their visible text.
// ISSUE_MINER_HYPERLINKS=0 turns them off.
function link(text, url, n) {
  return url ? hyperlink(pad(text, n), url, { fallback: false }) : pad(text, n);
}

function prCellText(url, n) {
  return url ? hyperlink(pad(prRef(url), n), url, { fallback: false }) : pad('', n);
}

// The rest of a row after `used` visible columns, so linked rows never wrap
// (Ink would cut an OSC 8 link mid-escape if it had to truncate them).
function fit(str, used) {
  const cols = process.stdout.columns || 140;
  return truncate(String(str ?? '').replace(/\s+/g, ' '), Math.max(8, cols - 4 - used));
}

/**
 * The list box as terminal lines (group gaps, group headers, rows) that fit in
 * `height`, scrolled so the cursor stays visible. Ink can only redraw what is
 * still on screen: a frame taller than the terminal leaves old frames behind.
 */
function viewportLines(list, tab, cursor, height, grouped = tab !== JOBS_TAB) {
  const lines = [];
  list.forEach((item, i) => {
    if (grouped && (i === 0 || projectKey(list[i - 1]) !== projectKey(item))) {
      if (i > 0) lines.push({ kind: 'more', key: `gap:${i}`, text: '' });
      const count = list.filter((x) => projectKey(x) === projectKey(item)).length;
      lines.push({ kind: 'header', key: `g:${i}`, project: projectOf(item), count });
    }
    lines.push({ kind: 'row', i, item, key: item.identifier });
  });
  if (lines.length <= height) return lines;
  const room = Math.max(3, height - 2); // two lines for the ↑/↓ markers
  const at = lines.findIndex((l) => l.kind === 'row' && l.i === cursor);
  let start = Math.max(0, Math.min(at - Math.floor(room / 2), lines.length - room));
  if (lines[start]?.key?.startsWith('gap:')) start += 1;
  const shown = lines.slice(start, start + room);
  const above = lines.slice(0, start).filter((l) => l.kind === 'row').length;
  const below = lines.slice(start + room).filter((l) => l.kind === 'row').length;
  return [
    { kind: 'more', key: 'more-up', text: above ? `↑ ${above} more` : '' },
    ...shown,
    { kind: 'more', key: 'more-down', text: below ? `↓ ${below} more` : '' },
  ];
}

/**
 * Share the terminal height so the whole frame always fits (Ink cannot erase
 * lines that scrolled off, which left old frames above the header). The list
 * gets up to 6 lines first, then the timeline, the session detail and the
 * activity feed in that order, each shrunk or hidden when there is no room;
 * whatever is left goes back to the list.
 */
function planLayout({ tab, list, hasSelection, snap, chrome, grouped }) {
  const rows = process.stdout.rows || 40;
  // chrome: header, tabs + rule, column heads, footer (measured by the caller).
  let avail = Math.max(0, rows - 1 - chrome);
  const listNeed = list.length ? viewportLines(list, tab, 0, Infinity, grouped).length : 2; // empty state: 2 lines
  const listMin = Math.min(listNeed, 6);
  avail -= listMin;
  const take = (want, min) => {
    if (avail < min) return 0;
    const got = Math.min(want, avail);
    avail -= got;
    return got;
  };
  const timelineN = tab === ACTIVE_TAB
    ? Math.min(12, Math.max(1, buildTimeline({ events: snap.allEvents, jobs: snap.rawJobs, windowMs: 3_600_000, liveIds: liveIssueIds(snap) }).length))
    : 0;
  const timeline = tab === ACTIVE_TAB ? take(7 + timelineN, 8) : 0; // margin, border×2, title, axis, legend + rows
  const detail = hasSelection && tab !== 0 ? take(12, 6) : 0; // margin, border×2, title + items
  // The cross-issue event feed belongs with the live view only; other tabs have the Detail panel.
  const activity = tab === ACTIVE_TAB && snap.events.length ? take(2 + snap.events.length, 4) : 0; // margin, title + events
  return {
    list: listMin + Math.min(avail, Math.max(0, listNeed - listMin)),
    timelineRows: timeline ? timeline - 6 : 0,
    detailItems: detail ? detail - 4 : 0,
    activity: activity ? activity - 2 : 0,
  };
}

function projectOf(item) {
  return item.linearProject ?? item.lc?.linearProject ?? null;
}

function projectKey(item) {
  return projectOf(item)?.name ?? '';
}

function groupByProject(list) {
  return list
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const pa = projectKey(a.item);
      const pb = projectKey(b.item);
      if (pa !== pb) return !pa ? 1 : !pb ? -1 : pa.localeCompare(pb);
      return a.i - b.i;
    })
    .map(({ item }) => item);
}

function GroupHeader({ project, count }) {
  const name = project?.name ?? 'No Linear project';
  return html`
    <${Text}>
      <${Text} bold color=${project ? C.info : undefined} dimColor=${!project}>▾ ${project?.url ? hyperlink(name, project.url, { fallback: false }) : name}<//>
      <${Text} dimColor>  ${count} ${count === 1 ? 'issue' : 'issues'}<//>
    <//>
  `;
}

function pad(str, n) {
  const s = String(str ?? '');
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

function truncate(str, n) {
  const s = String(str ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

const launchFromLifecycle = launchStage;
