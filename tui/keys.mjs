// Every TUI key in one table: the footer, the `?` panel and the "moved" hints all read it.
//
// Rules: lowercase keys are safe or ask first; uppercase keys are heavy and ALWAYS ask
// (y to run), so a slipped Shift only opens a prompt. No action sits on the case-twin
// of a different everyday key (QA used to be Q next to q quit).

export const QUEUE_TAB = 0;
export const ACTIVE_TAB = 1;
export const LIFECYCLE_TAB = 2;
export const JOBS_TAB = 3;
const ISSUE_TABS = [QUEUE_TAB, ACTIVE_TAB, LIFECYCLE_TAB];
const TRACKED_TABS = [ACTIVE_TAB, LIFECYCLE_TAB];

/**
 * group: panel column · k: what is shown · label: what it does · tabs: where it works
 * (omitted: everywhere) · footer: tabs whose one-line footer shows it · asks: confirms first.
 */
export const KEYMAP = [
  { group: 'Move', k: '↑↓ j k', label: 'select' },
  { group: 'Move', k: '←→ Tab', label: 'switch tab' },
  { group: 'Move', k: '1-4', label: 'go to tab' },
  { group: 'Move', k: '?', label: 'this panel' },
  { group: 'Move', k: 'q', label: 'quit' },

  { group: 'Issue', k: 'Enter s', label: 'launch', tabs: ISSUE_TABS, footer: [QUEUE_TAB] },
  { group: 'Issue', k: '< >', label: 'stage back / forward', tabs: TRACKED_TABS, footer: [LIFECYCLE_TAB] },
  { group: 'Issue', k: 'x', label: 'pause / resume', tabs: ISSUE_TABS, footer: [ACTIVE_TAB, LIFECYCLE_TAB] },
  { group: 'Issue', k: 'a', label: 'approve plan or merge', tabs: TRACKED_TABS, asks: true, footer: [LIFECYCLE_TAB] },
  { group: 'Issue', k: 't', label: 're-triage', tabs: ISSUE_TABS, asks: true },
  { group: 'Issue', k: 'f', label: 'focus its terminal', tabs: TRACKED_TABS, footer: [ACTIVE_TAB] },
  { group: 'Issue', k: 'l', label: 'log commands', tabs: ISSUE_TABS, footer: [ACTIVE_TAB] },
  { group: 'Issue', k: 'd', label: 'clear stale lock', tabs: ISSUE_TABS },
  { group: 'Issue', k: 'D', label: 'drop from queue', tabs: [QUEUE_TAB], asks: true },
  { group: 'Issue', k: 'X', label: 'abort (failed + paused)', tabs: TRACKED_TABS, asks: true },

  { group: 'PR & release', k: 'c', label: 'check PR on GitHub', tabs: TRACKED_TABS },
  { group: 'PR & release', k: 'e', label: 'E2E QA the PR', tabs: TRACKED_TABS, asks: true, footer: [LIFECYCLE_TAB] },
  { group: 'PR & release', k: 'v', label: 'review the PR', tabs: TRACKED_TABS, asks: true },
  { group: 'PR & release', k: 'h', label: 'hold merge', tabs: TRACKED_TABS },
  { group: 'PR & release', k: 'b', label: 'back out: revert/fix PR', tabs: TRACKED_TABS, asks: true },

  { group: 'View & all', k: 'r', label: 'refresh' },
  { group: 'View & all', k: 'p', label: 'poll Linear', footer: [QUEUE_TAB] },
  { group: 'View & all', k: 'w', label: 'timeline window', tabs: [ACTIVE_TAB] },
  { group: 'View & all', k: 'o', label: 'sort', tabs: [LIFECYCLE_TAB] },
  { group: 'View & all', k: 'm', label: 'show / hide finished', tabs: [LIFECYCLE_TAB] },
  { group: 'View & all', k: 'Enter', label: 'show job commands', tabs: [JOBS_TAB] },
  { group: 'View & all', k: 'u', label: 'force past usage limit', asks: true },
  { group: 'View & all', k: 'R', label: 'reconcile everything', asks: true },
];

/** Old keys → their new home: pressing one says where the action went. */
export const MOVED = { Q: 'e', P: 'c', H: 'h', F: 'b', A: 'a', S: 'D', U: 'u' };

export const appliesTo = (entry, tab) => !entry.tabs || entry.tabs.includes(tab);

/** The keys that work on `tab`, grouped in panel order: [{ group, entries }]. */
export function keyGroups(tab) {
  const groups = [];
  for (const e of KEYMAP.filter((x) => appliesTo(x, tab))) {
    let g = groups.find((x) => x.group === e.group);
    if (!g) groups.push(g = { group: e.group, entries: [] });
    g.entries.push(e);
  }
  return groups;
}

/** The one-line footer for `tab`: its few everyday keys, then ? and q. */
export function footerKeys(tab, { labels = {} } = {}) {
  const picks = KEYMAP.filter((e) => e.footer?.includes(tab)).map((e) => [e.k, labels[e.k] ?? e.label]);
  return [['↑↓', 'select'], ...picks, ['?', 'all keys'], ['q', 'quit']];
}

/** Text width of one panel column (key column padded to its widest key). */
export function columnWidth(group) {
  const kw = Math.max(...group.entries.map((e) => e.k.length));
  return kw + 1 + Math.max(...group.entries.map((e) => e.label.length + (e.asks ? 2 : 0)), group.group.length - kw - 1);
}

/** Panel columns packed into rows that fit `width` (border, padding and gaps included). */
export function panelRows(groups, width, gap = 3) {
  const rows = [];
  let row = [];
  let used = 4; // border + paddingX
  for (const g of groups) {
    const w = columnWidth(g);
    if (row.length && used + gap + w > width) { rows.push(row); row = []; used = 4; }
    used += (row.length ? gap : 0) + w;
    row.push(g);
  }
  if (row.length) rows.push(row);
  return rows;
}

/** Lines the panel takes: border, title, each row's tallest column (+ group title), gaps. */
export function panelHeight(rows) {
  if (!rows.length) return 0;
  return 3 + rows.reduce((n, r) => n + 1 + Math.max(...r.map((g) => g.entries.length)), 0) + (rows.length - 1);
}
