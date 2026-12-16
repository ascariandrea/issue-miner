/* Issue Miner Town — issue-miner's lifecycle as an isometric office (served by `issue-miner town`). */
(async () => {
  let DATA;
  try { DATA = await (await fetch('api/town', { cache: 'no-store' })).json(); }
  catch (err) { document.getElementById('mode').textContent = 'issue-miner town is not running'; return; }
  const EVENTS = [...DATA.seed, ...DATA.events].map((e) => ({ ...e, ms: Date.parse(e.t) })).sort((a, b) => a.ms - b.ms);
  const IDS = [...new Set(EVENTS.map((e) => e.id))].sort();
  const TITLES = DATA.titles ?? {};
  const T0 = Math.min(Date.parse(DATA.from), EVENTS.length ? EVENTS[0].ms : Infinity) - 1000;
  let T1 = Math.max(Date.now(), EVENTS.length ? EVENTS[EVENTS.length - 1].ms : 0);
  const EXIT_STATES = new Set(['released', 'closed', 'done', 'aborted', 'failed']);
  const EXIT = { x: -2.2, y: 7.5, room: null, exit: true };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Only the page the town server serves carries a token; elsewhere (e.g. a static copy) no buttons.
  const TOKEN = document.querySelector('meta[name="town-token"]')?.content ?? null;
  // This page's own errors go to the town's error log (issue-miner errors), once per message.
  const reported = new Set();
  function reportError(msg, stack) {
    const key = String(msg).slice(0, 200);
    if (reported.has(key) || reported.size > 50) return;
    reported.add(key);
    fetch('api/client-error', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msg: key, stack: stack ? String(stack).slice(0, 2000) : null }) }).catch(() => {});
  }
  addEventListener('error', (e) => reportError(`town page: ${e.message}${e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : ''}`, e.error?.stack));
  addEventListener('unhandledrejection', (e) => reportError(`town page: ${e.reason?.message ?? e.reason}`, e.reason?.stack));
  // The token changes when the town restarts: a page loaded before that would be refused.
  // On a refusal, take the new one from the page the server serves now and try once more.
  let token = TOKEN;
  async function sendAction(payload) {
    const send = () => fetch('api/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-town-token': token }, body: JSON.stringify(payload) });
    let r = await send();
    if (r.status === 403) {
      const page = await fetch('./', { cache: 'no-store' }).then((x) => x.text()).catch(() => '');
      const fresh = page.match(/name="town-token" content="([a-f0-9]+)"/)?.[1];
      if (fresh && fresh !== token) { token = fresh; r = await send(); }
    }
    return r;
  }
  const details = new Map(); // id -> /api/issue answer (null: none)
  let SUMMARY = null; // /api/summary: usage, slots, needs-you, today / 7 days
  // The plan's usage limit is reached (launches on hold): free agents take a break.
  const onBreak = () => Boolean(SUMMARY?.gate);

  // ---- world -------------------------------------------------------------------------------
  const W = 22, H = 15, HALL_Y = 7.5, TW = 64, TH = 32, M = 2.5, WH = 34;
  const ROOMS = [
    { key: 'triage', name: 'Triage & plans', x: 0, y: 0, w: 6, h: 6, states: ['triaging', 'planning'] },
    { key: 'dev', name: 'Dev floor', x: 6, y: 0, w: 8, h: 6, states: ['coding', 'fixing', 'qa-fixing', 'final-fixing', 'pr-fixing', 'release-fixing'] },
    { key: 'review', name: 'Review room', x: 14, y: 0, w: 5, h: 6, states: ['reviewing', 'final-reviewing'] },
    { key: 'lounge', name: 'Agent lounge', x: 19, y: 0, w: 3, h: 6, states: [] },
    { key: 'you', name: 'Your office', x: 0, y: 9, w: 6, h: 6, states: ['awaiting-approval'] },
    { key: 'qa', name: 'QA lab', x: 6, y: 9, w: 6, h: 6, states: ['qa-briefing', 'qa-provisioning', 'qa-running', 'qa-reporting'] },
    { key: 'mail', name: 'PR mailroom', x: 12, y: 9, w: 4, h: 6, states: ['opening-pr', 'pr-open', 'pr-rebasing'] },
    { key: 'launch', name: 'Release pad', x: 16, y: 9, w: 6, h: 6, states: ['merged', 'release-waiting', 'release-monitoring', 'released', 'release-failed'] },
  ];
  const ROOM = Object.fromEntries(ROOMS.map((r) => [r.key, r]));
  // One-off PR jobs (issue-miner qa|review <PR>) are parcels too: job-qa-demo-84-k3x9 → "demo#84 QA".
  const isJob = (id) => /^job-(?:qa|review)-/.test(id);
  const nm = (id) => { const m = /^job-(qa|review)-(.+)-(\d+)-[a-z0-9]+$/.exec(id ?? ''); return m ? `${m[2]}#${m[3]} ${m[1] === 'qa' ? 'QA' : 'review'}` : id; };
  const roomOfState = (s) => ROOMS.find((r) => r.states.includes(s)) ?? null;
  // An attention line sends an issue to your office, except while it waits on a release:
  // those lines are "still watching the deploy" notes, so it stays on the pad with its "!".
  const STAYS = new Set(['release-waiting', 'release-monitoring']);
  const needsYou = (s) => Boolean(s?.attn) && !STAYS.has(s.state);
  const roomFor = (s) => (needsYou(s) ? ROOM.you : roomOfState(s?.state));
  const top = (r) => r.y === 0;
  const doorIn = (r) => ({ x: r.x + r.w / 2, y: top(r) ? r.y + r.h - 0.6 : r.y + 0.6 });
  const roomAt = (p) => ROOMS.find((r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) ?? null;
  const ENTRANCE = { x: -0.4, y: HALL_Y, room: null };
  const STAGE_VERB = {
    triaging: 'reading the issue', planning: 'writing a plan', coding: 'coding', fixing: 'fixing', 'qa-fixing': 'fixing QA',
    'final-fixing': 'last fixes', 'pr-fixing': 'PR comments', 'release-fixing': 'hotfix', reviewing: 'reviewing', 'final-reviewing': 'final review',
    'opening-pr': 'opening the PR', 'qa-briefing': 'QA briefing', 'qa-provisioning': 'building an env', 'qa-running': 'testing', 'qa-reporting': 'reporting QA',
    'release-monitoring': 'watching prod', 'pr-rebasing': 'rebasing',
  };

  for (const r of ROOMS) {
    r.desks = [];
    if (r.key === 'lounge' || r.key === 'you') continue;
    for (let y = r.y + 0.8; y <= r.y + r.h - 2.2; y += 2.35)
      for (let x = r.x + 0.6; x <= r.x + r.w - 2.1; x += 2.45) r.desks.push({ x, y, room: r });
  }
  const YOU_DESK = { x: 2, y: 13 };
  const youQueue = (i) => ({ x: 1.3 + (i % 4) * 1.1, y: 11.8 - Math.floor(i / 4) * 1.1 });
  function slotIn(r, i) {
    if (r.key === 'you') return youQueue(i);
    const d = r.desks[i];
    if (d) return { x: d.x + 0.6, y: d.y + 1.2, desk: d };
    const k = i - r.desks.length;
    return { x: r.x + 0.8 + (k % 3) * 1.2, y: r.y + r.h - 0.6 };
  }

  // ---- labels ------------------------------------------------------------------------------
  // Local Claude models and the QA run have fixed colors; any other agent profile (e.g. a
  // remote backend's agent) gets one of the spare colors, picked from its name.
  const KNOWN = {
    'claude:sonnet': { label: 'Sonnet', long: 'Sonnet, local session', tok: '--a-sonnet' },
    'claude:haiku': { label: 'Haiku', long: 'Haiku, local session', tok: '--a-haiku' },
    'claude:opus': { label: 'Opus', long: 'Opus, local session', tok: '--a-claude' },
    claude: { label: 'Claude', long: 'Claude, local session', tok: '--a-claude' },
    'qa-agent': { label: 'QA', long: 'QA agent', tok: '--a-qa' },
  };
  const SPARE = ['--a-x1', '--a-x2', '--a-x3', '--a-x4'];
  const hash = (t) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const agentInfo = (a) => KNOWN[a] ?? (a?.startsWith('claude:') ? { label: a.slice(7), long: `${a.slice(7)}, local session`, tok: '--a-claude' } : { label: a, long: `${a} (agent profile)`, tok: SPARE[hash(String(a)) % SPARE.length] });
  const AGENTS = {};
  const meetAgent = (a) => { if (a && !AGENTS[a]) AGENTS[a] = agentInfo(a); };

  // ---- replay state ------------------------------------------------------------------------
  const fresh = () => ({ state: null, attn: null, paused: false, session: null, verdict: null, seen: false, since: null, lastAgent: null });
  const blank = () => Object.fromEntries(IDS.map((id) => [id, fresh()]));
  let snap = blank(), ptr = 0, curT = T0;
  const says = [];      // speech bubbles { key, text, age, tone }
  const floaters = [];  // rising labels { id, text, age }
  const particles = []; // confetti/sparks in world coords
  function say(key, text, tone) { if (!reduced) says.push({ key, text, age: 0, tone }); }
  function apply(e, live) {
    if (e.seed) live = false;
    const s = (snap[e.id] ??= fresh());
    s.seen = true;
    if (e.k === 'state') {
      s.state = e.to; s.attn = null; s.since = e.ms;
      if (s.session && s.session.stage !== e.to) s.session = null;
      if (live && e.to === 'released') burst(20.8, 12.8, 70, 40);
      if (live && e.to === 'merged') floaters.push({ id: e.id, text: 'merged', age: 0 });
    } else if (e.k === 'launch') {
      s.session = { agent: e.agent, stage: e.stage, key: `${e.id}#${e.ms}`, at: e.ms }; s.lastAgent = e.agent;
      if (live) say(s.session.key, STAGE_VERB[e.stage] ?? e.stage, 'agent');
    } else if (e.k === 'attn') {
      s.attn = e.note; s.session = null;
      if (live) say(e.id, e.note.length > 34 ? `${e.note.slice(0, 33)}…` : e.note, 'warn');
    } else if (e.k === 'handoff') {
      if (e.agent === 'person') s.session = null;
      else {
        s.session = { agent: e.agent, stage: s.session?.stage ?? s.state, key: `${e.id}#${e.ms}`, at: e.ms }; s.lastAgent = e.agent;
        if (live) say(s.session.key, 'my turn', 'agent');
      }
    } else if (e.k === 'pause') s.paused = true;
    else if (e.k === 'resume') s.paused = false;
    else if (e.k === 'sync') {
      // The record says otherwise than the events did (Sync): it wins.
      s.state = e.to; s.attn = e.attn ?? null; if (!e.running) s.session = null;
      if (live) floaters.push({ id: e.id, text: 'synced', age: 0 });
    } else if (e.k === 'verdict') { s.verdict = e.note; if (live) floaters.push({ id: e.id, text: e.note, age: 0 }); }
    else if (e.k === 'pr' && live) floaters.push({ id: e.id, text: 'PR opened', age: 0 });
  }
  function seek(t, live) {
    if (t < curT) { snap = blank(); ptr = 0; live = false; }
    while (ptr < EVENTS.length && EVENTS[ptr].ms <= t) apply(EVENTS[ptr++], live);
    curT = t;
  }
  function burst(x, y, z, n) {
    if (reduced) return;
    const cols = ['--i1', '--i2', '--i3', '--i4', '--i5', '--warn'];
    for (let i = 0; i < n; i++) particles.push({ x, y, z, vx: (Math.random() - 0.5) * 3, vy: (Math.random() - 0.5) * 3, vz: 60 + Math.random() * 80, life: 2 + Math.random(), c: cols[i % cols.length] });
  }

  // ---- sprites -----------------------------------------------------------------------------
  const sprites = new Map();
  const deskUse = new Map(); // desk -> { id, session }
  let teleport = true;
  const colorIndex = Object.fromEntries(IDS.map((id, i) => [id, i % 5]));
  const hairIndex = Object.fromEntries(IDS.map((id, i) => [id, (i * 3 + 1) % 4]));
  function addIssue(id) {
    if (IDS.includes(id)) return;
    IDS.push(id); const i = IDS.length - 1;
    colorIndex[id] = i % 5; hairIndex[id] = (i * 3 + 1) % 4;
  }

  function targets() {
    const byRoom = {}, out = {};
    for (const id of IDS) {
      const s = snap[id];
      if (!s.seen) continue;
      if (EXIT_STATES.has(s.state) && !s.attn) { out[id] = EXIT; continue; }
      const r = roomFor(s);
      (byRoom[r ? r.key : 'hall'] ??= []).push(id);
    }
    // Parcels keep their desk while they stay in a room: only newcomers take the free slots.
    for (const [k, ids] of Object.entries(byRoom)) {
      const taken = new Set(), slot = {};
      for (const id of ids) { const was = lastSlot.get(id); if (was?.room === k && !taken.has(was.i)) { slot[id] = was.i; taken.add(was.i); } }
      let free = 0;
      for (const id of ids) {
        if (slot[id] == null) { while (taken.has(free)) free++; slot[id] = free; taken.add(free); }
        lastSlot.set(id, { room: k, i: slot[id] });
        const i = slot[id];
        out[id] = k === 'hall' ? { x: 1 + i * 1.2, y: HALL_Y, room: null } : { ...slotIn(ROOM[k], i), room: ROOM[k] };
      }
    }
    return out;
  }
  const lastSlot = new Map();
  function route(from, goal) {
    const fr = roomAt(from), tr = goal.room;
    if (fr && fr === tr) return [goal];
    const pts = [];
    if (fr) { const d = doorIn(fr); pts.push(d, { x: d.x, y: HALL_Y }); } else pts.push({ x: from.x, y: HALL_Y });
    if (tr) { const d = doorIn(tr); pts.push({ x: d.x, y: HALL_Y }, d); }
    pts.push(goal);
    return pts;
  }
  const sameGoal = (a, b) => a && b && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
  function setGoal(sp, goal) {
    if (sameGoal(sp.goal, goal)) return;
    sp.goal = goal;
    if (teleport || reduced) { sp.x = goal.x; sp.y = goal.y; sp.path = []; } else sp.path = route(sp, goal);
  }
  function syncSprites() {
    const tg = targets();
    const live = new Set();
    deskUse.clear();
    for (const id of IDS) {
      const s = snap[id];
      let sp = sprites.get(id);
      if (!s.seen) { if (sp) sprites.delete(id); continue; }
      if (!sp) {
        if (tg[id].exit) continue; // ended before we saw it inside
        sp = { kind: 'issue', id, x: ENTRANCE.x, y: ENTRANCE.y, path: [], phase: Math.random() * 6 }; sprites.set(id, sp);
      }
      if (!tg[id].exit) sp.gone = false;
      setGoal(sp, tg[id]);
      if (tg[id].desk) deskUse.set(tg[id].desk, { id, session: s.session });
      if (s.session) {
        const key = s.session.key;
        live.add(key);
        let ag = sprites.get(key);
        const d = tg[id].desk;
        const seat = d ? { x: d.x + 1.5, y: d.y + 0.95, room: tg[id].room, seat: true } : { x: tg[id].x + 0.8, y: tg[id].y - 0.2, room: tg[id].room };
        if (!ag) {
          // A new session on the issue (the next stage, a hand-off): the same agent, if it is still
          // around (seated, or on its way back to the lounge, maybe with the card), goes on with it:
          // one sprite, re-keyed, not a second one from the lounge.
          const prevs = [...sprites].filter(([k, a]) => a.kind === 'agent' && a.id === id && k !== key && !live.has(k));
          const same = prevs.filter(([, a]) => a.agent === s.session.agent).sort(([a], [b]) => a.startsWith('ret:') - b.startsWith('ret:'))[0];
          if (same) {
            sprites.delete(same[0]);
            ag = same[1]; ag.at = s.session.at; ag.leaving = false;
            if (!ag.carrying && sp.path.length && !carrier(id)) { ag.carrying = id; ag.path = []; }
          } else {
            // Another agent takes over: it walks in from the lounge, and the one before carries the card over.
            const lounge = doorIn(ROOM.lounge), carry = !prevs.length && sp.path.length > 0 && !carrier(id);
            ag = { kind: 'agent', id, agent: s.session.agent, at: s.session.at, x: carry ? sp.x : lounge.x, y: carry ? sp.y : lounge.y, path: [], phase: Math.random() * 6, carrying: carry ? id : null };
          }
          sprites.set(key, ag);
        }
        setGoal(ag, seat);
      }
    }
    for (const [key, sp] of sprites) {
      if (sp.kind !== 'agent' || live.has(key) || sp.leaving) continue;
      sp.leaving = true;
      if (teleport || reduced) { sprites.delete(key); continue; }
      const home = { x: ROOM.lounge.x + 1.6, y: ROOM.lounge.y + 3.6, room: ROOM.lounge };
      sp.goal = home; sp.path = route(sp, home);
      // Its issue moves on to another room: the agent takes the card there before going back.
      const card = sprites.get(sp.id);
      if (card?.path.length && !card.goal?.exit && !carrier(sp.id)) { sp.carrying = sp.id; sp.path = []; }
    }
    teleport = false;
  }
  // The agent sprite carrying an issue's card, if any.
  const carrier = (id) => [...sprites.values()].find((a) => a.kind === 'agent' && a.carrying === id) ?? null;
  // Nobody of its own carries a moving card: the agent that last worked it does (drawn with the card),
  // and walks back to the lounge once the card is down.
  const courierOf = (id) => snap[id]?.session?.agent ?? snap[id]?.lastAgent ?? 'claude';
  function homeFrom(sp) {
    if (reduced) return;
    const home = { x: ROOM.lounge.x + 1.6, y: ROOM.lounge.y + 3.6, room: ROOM.lounge };
    const ag = { kind: 'agent', id: sp.id, agent: courierOf(sp.id), x: sp.x, y: sp.y, path: [], phase: sp.phase, leaving: true, face: sp.face };
    ag.goal = home; ag.path = route(ag, home);
    sprites.set(`ret:${sp.id}:${performance.now()}`, ag);
  }
  function tick(dt) {
    for (const [key, sp] of sprites) {
      if (sp.carrying) { // walk with the card until it is down, then on to its own goal
        const card = sprites.get(sp.carrying);
        if (card?.path.length) { sp.x = card.x; sp.y = card.y; sp.face = card.face; sp.moving = true; sp.phase += dt * 11; continue; }
        sp.carrying = null; if (sp.goal) sp.path = route(sp, sp.goal);
      }
      const wasMoving = sp.moving;
      sp.moving = false;
      let budget = 3.3 * dt;
      while (budget > 0 && sp.path.length) {
        const p = sp.path[0];
        const dx = p.x - sp.x, dy = p.y - sp.y, d = Math.hypot(dx, dy);
        if (d > 0.001) sp.face = dx - dy >= 0 ? 1 : -1;
        if (d <= budget) { sp.x = p.x; sp.y = p.y; sp.path.shift(); budget -= d; } else { sp.x += (dx / d) * budget; sp.y += (dy / d) * budget; budget = 0; }
        sp.moving = true;
      }
      sp.phase += dt * (sp.moving ? 11 : 2);
      if (sp.kind === 'issue' && wasMoving && !sp.moving && !sp.goal?.exit && !teleport && !carrier(sp.id)) homeFrom(sp);
      if (sp.leaving && !sp.path.length && !sp.carrying) sprites.delete(key);
      if (sp.kind === 'issue' && sp.goal?.exit && !sp.path.length) sp.gone = true;
    }
    for (const a of [floaters, says]) { for (const f of a) f.age += dt; while (a.length && a[0].age > 3) a.shift(); }
    for (const p of particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt; p.vz -= 120 * dt; p.life -= dt; if (p.z < 0) { p.z = 0; p.vx *= 0.5; p.vy *= 0.5; p.vz = 0; } }
    for (let i = particles.length - 1; i >= 0; i--) if (particles[i].life <= 0) particles.splice(i, 1);
  }

  // ---- colors ------------------------------------------------------------------------------
  let C = {};
  const TOKENS = ['--bg', '--fg', '--muted', '--ground', '--ground-2', '--path', '--hall', '--wall', '--wall-top', '--desk', '--screen', '--code-1', '--code-2', '--code-3', '--glass', '--glass-dusk', '--leaf', '--leaf-2', '--trunk', '--pot', '--rug-you', '--rug-lounge', '--paper', '--skin', '--skin-2', '--warn', '--ok', '--bad', '--tag', '--tag-fg', '--sel',
    '--r-triage', '--r-dev', '--r-review', '--r-lounge', '--r-you', '--r-qa', '--r-mail', '--r-launch', '--h1', '--h2', '--h3', '--h4',
    '--a-sonnet', '--a-haiku', '--a-claude', '--a-x1', '--a-x2', '--a-qa', '--i1', '--i2', '--i3', '--i4', '--i5'];
  function readTokens() { const cs = getComputedStyle(document.documentElement); C = Object.fromEntries(TOKENS.map((n) => [n, cs.getPropertyValue(n).trim() || '#888888'])); }
  function shade(hex, f) {
    const m = String(hex).replace('#', '');
    const n = parseInt(m.length === 3 ? m.split('').map((c) => c + c).join('') : m, 16) || 0;
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f))));
    return `rgb(${ch.join(',')})`;
  }

  // ---- camera ------------------------------------------------------------------------------
  const canvas = document.getElementById('town');
  const ctx = canvas.getContext('2d');
  let S = 1, OX = 0, OY = 0, DPR = 1, CW = 600, CH = 400, Z = 1, CX = 300, CY = 200, K = 1, KT = 1, follow = false;
  const B = (x, y, z = 0) => [OX + ((x - y) * TW) / 2 * S, OY + (((x + y) * TH) / 2 - z) * S];
  const P = (x, y, z = 0) => { const [bx, by] = B(x, y, z); return [(bx - CX) * Z + CW / 2, (by - CY) * Z + CH / 2]; };
  function fit() {
    DPR = Math.min(2, devicePixelRatio || 1);
    CW = canvas.clientWidth || 600;
    const FM = 1.2; // trees beyond this margin may be cropped; the office itself never is
    const worldW = (W + H + 2 * FM) * TW / 2, worldH = (W + H + 2 * FM) * TH / 2 + 70;
    CH = Math.round(CW * (worldH / worldW));
    canvas.style.height = `${CH}px`;
    canvas.width = Math.round(CW * DPR); canvas.height = Math.round(CH * DPR);
    S = Math.min(CW / worldW, CH / worldH);
    OX = (CW - worldW * S) / 2 + (H + FM) * TW / 2 * S;
    OY = (CH - worldH * S) / 2 + 66 * S;
    if (Z === 1) { CX = CW / 2; CY = CH / 2; }
  }
  function clampCam() {
    const hw = CW / 2 / Z, hh = CH / 2 / Z;
    CX = Math.min(CW - hw, Math.max(hw, CX)); CY = Math.min(CH - hh, Math.max(hh, CY));
  }
  function setZoom(z, ax = CW / 2, ay = CH / 2) {
    const nz = Math.max(1, Math.min(3.2, z));
    const wx = (ax - CW / 2) / Z + CX, wy = (ay - CH / 2) / Z + CY;
    Z = nz; CX = wx - (ax - CW / 2) / Z; CY = wy - (ay - CH / 2) / Z; clampCam();
    document.getElementById('zoomlevel').textContent = `${Math.round(Z * 100)}%`;
  }

  // ---- primitives --------------------------------------------------------------------------
  function poly(pts, fill) { ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); }
  const tile = (x, y, w, h, fill, z = 0) => poly([P(x, y, z), P(x + w, y, z), P(x + w, y + h, z), P(x, y + h, z)], fill);
  function box(x, y, w, d, h, base, z0 = 0) {
    poly([P(x, y + d, z0), P(x + w, y + d, z0), P(x + w, y + d, z0 + h), P(x, y + d, z0 + h)], shade(base, -0.16));
    poly([P(x + w, y, z0), P(x + w, y + d, z0), P(x + w, y + d, z0 + h), P(x + w, y, z0 + h)], shade(base, -0.3));
    poly([P(x, y, z0 + h), P(x + w, y, z0 + h), P(x + w, y + d, z0 + h), P(x, y + d, z0 + h)], base);
  }
  const wallN = (x1, x2, y, z1, z2, fill) => poly([P(x1, y, z1), P(x2, y, z1), P(x2, y, z2), P(x1, y, z2)], fill);
  const wallW = (x, y1, y2, z1, z2, fill) => poly([P(x, y1, z1), P(x, y2, z1), P(x, y2, z2), P(x, y1, z2)], fill);
  function roundRect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  const font = (px, fam = 'body', weight = '') => { ctx.font = `${weight} ${px * KT}px ${fam === 'pixel' ? '"Pixelify Sans", monospace' : fam === 'mono' ? '"IBM Plex Mono", monospace' : '"IBM Plex Sans", sans-serif'}`; };
  const now = () => (reduced ? 0 : performance.now() / 1000);
  const localHour = () => { const d = new Date(curT); return d.getHours() + d.getMinutes() / 60; };

  // ---- scenery -----------------------------------------------------------------------------
  function drawGround() {
    ctx.fillStyle = C['--bg']; ctx.fillRect(0, 0, CW, CH);
    for (let x = -M; x < W + M; x++) for (let y = -M; y < H + M; y++) tile(x, y, 1, 1, (Math.floor(x) + Math.floor(y)) % 2 ? C['--ground'] : C['--ground-2']);
    tile(-M, 6.6, M, 1.8, C['--path']);
    tile(0, 6, W, 3, C['--hall']);
    for (let x = 0; x < W; x++) for (let y = 6; y < 9; y++) if ((x + y) % 2) tile(x, y, 1, 1, shade(C['--hall'], -0.04));
    for (let x = 0.4; x < W; x += 2) tile(x, HALL_Y - 0.05, 1.1, 0.1, shade(C['--hall'], -0.14));
    for (const r of ROOMS) {
      const base = C[`--r-${r.key}`];
      for (let x = r.x; x < r.x + r.w; x++) for (let y = r.y; y < r.y + r.h; y++) tile(x, y, 1, 1, (x + y) % 2 ? base : shade(base, -0.06));
    }
    // rugs
    rug(0.8, 10.2, 4.4, 2.4, C['--rug-you']);
    rug(19.3, 3.9, 2.4, 1.8, C['--rug-lounge']);
    rug(6.8, 9.6, 1.0, 4.6, shade(C['--r-qa'], -0.12));
    // launch pad marking
    const [cx, cy] = P(20.8, 12.8);
    ctx.strokeStyle = C['--warn']; ctx.lineWidth = 2 * K; ctx.beginPath(); ctx.ellipse(cx, cy, 52 * K, 26 * K, 0, 0, Math.PI * 2); ctx.stroke();
    // door mats
    for (const r of ROOMS) if (top(r)) tile(r.x + r.w / 2 - 0.55, r.y + r.h - 0.3, 1.1, 0.55, shade(C[`--r-${r.key}`], -0.28));
  }
  function rug(x, y, w, h, c) { tile(x, y, w, h, c); tile(x + 0.15, y + 0.15, w - 0.3, h - 0.3, shade(c, 0.18)); tile(x + 0.3, y + 0.3, w - 0.6, h - 0.6, c); }

  function windowsN(r, xs) {
    const sky = localHour() >= 16.3 ? C['--glass-dusk'] : C['--glass'];
    for (const x of xs) {
      wallN(x, x + 1.1, r.y + 0.01, 10, 27, shade(C['--wall'], -0.35));
      wallN(x + 0.06, x + 1.04, r.y + 0.02, 11.5, 25.5, sky);
      wallN(x + 0.53, x + 0.57, r.y + 0.03, 11.5, 25.5, shade(C['--wall'], -0.35));
      wallN(x + 0.06, x + 1.04, r.y + 0.03, 18, 19, shade(C['--wall'], -0.35));
    }
  }
  function windowsW(r, ys) {
    const sky = localHour() >= 16.3 ? C['--glass-dusk'] : C['--glass'];
    for (const y of ys) { wallW(r.x + 0.01, y, y + 1.1, 10, 27, shade(C['--wall'], -0.45)); wallW(r.x + 0.02, y + 0.06, y + 1.04, 11.5, 25.5, shade(sky, -0.1)); }
  }
  function drawWalls() {
    // outer back walls of the halls
    for (const r of ROOMS) {
      const wall = C['--wall'];
      wallW(r.x, r.y, r.y + r.h, 0, WH, shade(wall, -0.12));
      wallW(r.x, r.y, r.y + r.h, WH, WH + 0.5, C['--wall-top']);
      const segs = top(r) ? [[r.x, r.x + r.w]] : [[r.x, r.x + r.w / 2 - 0.65], [r.x + r.w / 2 + 0.65, r.x + r.w]];
      for (const [a, b] of segs) {
        wallN(a, b, r.y, 0, WH, wall);
        poly([P(a, r.y, WH), P(b, r.y, WH), P(b, r.y + 0.14, WH), P(a, r.y + 0.14, WH)], C['--wall-top']);
        wallN(a, b, r.y + 0.005, 0, 3, shade(wall, -0.22)); // skirting
      }
      if (!top(r)) { // door frame
        const dx = r.x + r.w / 2;
        wallN(dx - 0.7, dx - 0.6, r.y, 0, WH, shade(wall, -0.35)); wallN(dx + 0.6, dx + 0.7, r.y, 0, WH, shade(wall, -0.35));
        wallN(dx - 0.65, dx + 0.65, r.y, WH - 6, WH, shade(wall, -0.25));
      }
      if (top(r)) windowsW(r, r.x === 0 ? [1, 3.6] : []);
    }
    windowsN(ROOM.triage, [3.6]); windowsN(ROOM.dev, [7.6, 10.4]); windowsN(ROOM.review, [16.6]); windowsN(ROOM.lounge, [20.3]);
    windowsN(ROOM.you, [3.9]); windowsN(ROOM.launch, [20.2]);
    windowsW(ROOM.you, [10.2, 12.8]);
    wallDecor();
  }
  function wallDecor() {
    // Triage: whiteboard with sticky notes
    wallN(0.5, 2.9, 0.02, 9, 27, shade(C['--wall'], -0.4));
    wallN(0.58, 2.82, 0.03, 10, 26, C['--paper']);
    [['--i1', 0.8, 22], ['--i4', 1.25, 22], ['--i2', 1.7, 22], ['--i3', 0.8, 16], ['--i5', 2.2, 16], ['--i4', 1.6, 13]].forEach(([c, x, z]) => wallN(x, x + 0.32, 0.04, z - 3, z, C[c]));
    // Dev floor: wall clock with the replay time
    const [kx, ky] = P(14 - 0.9, 0.03, 24);
    ctx.fillStyle = C['--paper']; ctx.beginPath(); ctx.ellipse(kx, ky, 9 * K, 7 * K, 0, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = C['--fg']; ctx.lineWidth = 1.2 * K; ctx.stroke();
    const h = localHour(), a1 = ((h % 12) / 12) * Math.PI * 2 - Math.PI / 2, a2 = ((h % 1)) * Math.PI * 2 - Math.PI / 2;
    ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(kx + Math.cos(a1) * 4.5 * K, ky + Math.sin(a1) * 3.6 * K); ctx.moveTo(kx, ky); ctx.lineTo(kx + Math.cos(a2) * 7 * K, ky + Math.sin(a2) * 5.4 * K); ctx.stroke();
    // Review room: poster
    wallN(14.5, 15.9, 0.02, 12, 27, C['--a-x2']);
    const [px, py] = P(15.2, 0.03, 17); font(9, 'pixel'); ctx.fillStyle = C['--paper']; ctx.textAlign = 'center'; ctx.fillText('LGTM?', px, py); ctx.textAlign = 'left';
    // Mailroom: pigeonholes
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const x = 14.75 + i * 0.4, z = 8 + j * 6;
      wallN(x, x + 0.36, 9.02, z, z + 5, shade(C['--desk'], -0.25));
      if ((i + j) % 2 === 0) wallN(x + 0.05, x + 0.31, 9.03, z + 0.5, z + 3, C['--paper']);
    }
    // QA lab: status board
    wallN(9.8, 11.8, 9.02, 12, 27, shade(C['--wall'], -0.55));
    for (let i = 0; i < 6; i++) wallN(9.95 + i * 0.3, 10.18 + i * 0.3, 9.03, 15, 23, i % 3 === 2 ? C['--warn'] : C['--ok']);
    // Your office: framed picture
    wallN(0.6, 2.0, 9.02, 13, 26, shade(C['--desk'], -0.3)); wallN(0.68, 1.92, 9.03, 14, 25, C['--glass']);
    wallN(0.68, 1.92, 9.035, 14, 18, C['--leaf']);
    usageBoard();
    releaseBoard();
    // Hallway sign at the entrance
    const [ex, ey] = P(-0.6, 6.4, 30); font(9, 'pixel'); const tw = ctx.measureText('ENTRANCE').width;
    ctx.fillStyle = C['--warn']; roundRect(ex - tw / 2 - 4 * K, ey - 10 * K, tw + 8 * K, 13 * K, 2 * K); ctx.fill();
    ctx.fillStyle = C['--bg']; ctx.textAlign = 'center'; ctx.fillText('ENTRANCE', ex, ey); ctx.textAlign = 'left';
  }
  // Text laid along a back (north) wall at x, as if painted on it.
  function wallText(x, y, z, text, px, color, fam = 'pixel', weight = '') {
    const [ax, ay] = P(x, y, z), [bx, by] = P(x + 1, y, z);
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    ctx.save(); ctx.transform(dx / L, dy / L, 0, 1, ax, ay);
    font(px, fam, weight); ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, 0, 0);
    ctx.restore();
  }
  const countdown = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`; };
  const untilShort = (ms) => { if (ms == null) return ''; const m = Math.max(0, Math.round(ms / 60000)); const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60); return d ? `${d}d${h}h` : h ? `${h}h${String(m % 60).padStart(2, '0')}` : `${m}m`; };
  // The plan-usage billboard on the Dev floor's roof: 5h and 7d bars, or a big break countdown.
  function usageBoard() {
    const x0 = 9.7, x1 = 14.0, y = -0.05, z0 = WH + 4, z1 = WH + 84, mid = (x0 + x1) / 2;
    const brk = onBreak(), u = SUMMARY?.usage, t = Date.now();
    for (const px of [x0 + 0.5, x1 - 0.5]) wallN(px - 0.06, px + 0.06, y + 0.02, WH, z0, shade(C['--wall'], -0.5)); // posts
    wallN(x0, x1, y, z0, z1, '#1b1f1d');
    wallN(x0 + 0.08, x1 - 0.08, y - 0.005, z0 + 2, z1 - 2, brk ? '#3b1010' : '#0e1915');
    const pulse = reduced ? 1 : 0.75 + 0.25 * Math.sin(now() * 3);
    if (!SUMMARY) { wallText(mid, y - 0.01, (z0 + z1) / 2, 'PLAN USAGE: …', 9, '#9fb8ad'); return; }
    const bar = (label, w, lim, z) => {
      const bx0 = x0 + 0.55, bx1 = x1 - 1.15;
      wallText(x0 + 0.3, y - 0.01, z, label, 10, '#cfe3d9');
      wallN(bx0, bx1, y - 0.01, z - 3.5, z + 3.5, '#2a3631');
      if (w) {
        const c = w.pct >= lim ? '#ff5d5d' : w.pct >= lim - 20 ? '#ffb347' : '#46d17f';
        wallN(bx0, bx0 + (bx1 - bx0) * Math.min(1, w.pct / 100), y - 0.012, z - 3.5, z + 3.5, c);
        const lx = bx0 + (bx1 - bx0) * lim / 100; wallN(lx - 0.02, lx + 0.02, y - 0.014, z - 3.5, z + 3.5, '#e8efe9');
        wallText(x1 - 0.6, y - 0.01, z, `${w.pct}%`, 10, c, 'mono', '600');
      }
    };
    if (brk) {
      ctx.globalAlpha = pulse; wallText(mid, y - 0.01, z1 - 11, 'BREAK TIME', 13, '#ff7070', 'pixel', '700'); ctx.globalAlpha = 1;
      const left = SUMMARY.gate.resumesAt ? SUMMARY.gate.resumesAt - t : null;
      wallText(mid, y - 0.01, z1 - 34, left != null ? countdown(left) : 'LIMIT', 24, '#ffd166', 'pixel', '700');
      bar('5h', u?.fiveHour, SUMMARY.limits.fiveHour, z0 + 22);
      bar('7d', u?.sevenDay, SUMMARY.limits.sevenDay, z0 + 10);
    } else {
      wallText(mid, y - 0.01, z1 - 11, 'PLAN USAGE', 12, '#cfe3d9', 'pixel', '700');
      bar('5h', u?.fiveHour, SUMMARY.limits.fiveHour, z0 + 52);
      wallText(mid, y - 0.01, z0 + 41, u?.fiveHour?.resetsAt ? `resets in ${untilShort(u.fiveHour.resetsAt - t)}` : '', 8, '#9fb8ad', 'mono');
      bar('7d', u?.sevenDay, SUMMARY.limits.sevenDay, z0 + 26);
      wallText(mid, y - 0.01, z0 + 15, u?.sevenDay?.resetsAt ? `resets in ${untilShort(u.sevenDay.resetsAt - t)}` : '', 8, '#9fb8ad', 'mono');
    }
  }
  // The release pad's board: each live release, its stages as lights, how many PRs ride along.
  function releaseBoard() {
    const x0 = 16.2, x1 = 18.25, y = 9.02, z0 = 5, z1 = 31, mid = (x0 + x1) / 2;
    wallN(x0, x1, y, z0, z1, '#1b1f1d');
    wallN(x0 + 0.06, x1 - 0.06, y + 0.005, z0 + 1, z1 - 1, '#0e1915');
    wallText(mid, y + 0.01, z1 - 4, 'RELEASES', 8, '#cfe3d9', 'pixel', '700');
    const list = RELEASES ? padRels() : [];
    if (!list.length) { wallText(mid, y + 0.01, (z0 + z1) / 2 - 2, RELEASES ? 'all quiet' : '…', 7, '#9fb8ad', 'mono'); return; }
    const LIGHT = { done: '#46d17f', deploying: '#ffb347', watching: '#ffb347', deployed: '#3ec1d3', waiting: '#7aa0ff', failed: '#ff5d5d', todo: '#2a3631' };
    const blink = reduced ? 1 : 0.55 + 0.45 * Math.sin(now() * 4);
    list.slice(0, 3).forEach((g, i) => {
      const z = z1 - 11 - i * 7;
      const name = `${(g.repo.split('/')[1] ?? g.repo).slice(0, 8)} ${g.tag ?? 'next'}`;
      wallText(x0 + 0.78, y + 0.01, z, name, 6, '#e8efe9', 'mono');
      g.stages.forEach((s, j) => {
        const lx = x1 - 0.55 + j * 0.2;
        ctx.globalAlpha = s.status === 'deploying' || s.status === 'watching' ? blink : 1;
        wallN(lx, lx + 0.13, y + 0.012, z - 1.6, z + 1.6, LIGHT[s.status] ?? LIGHT.todo);
        ctx.globalAlpha = 1;
      });
      // Nobody is watching this release: a red "!" beside its name.
      if (g.unwatched) { ctx.globalAlpha = blink; wallText(x0 + 0.12, y + 0.01, z, '!', 7, '#ff5d5d', 'pixel', '700'); ctx.globalAlpha = 1; }
    });
    if (list.length > 3) wallText(mid, y + 0.01, z0 + 2.5, `+${list.length - 3} more`, 6, '#9fb8ad', 'mono');
  }
  function drawSigns() {
    for (const r of ROOMS) {
      const [sx, sy] = P(r.x + 0.3, r.y, WH + 8);
      const n = r.key === 'lounge' ? idleAgents().length : [...sprites.values()].filter((s) => s.kind === 'issue' && !s.gone && roomAt(s) === r).length;
      const label = r.key === 'lounge' && onBreak() ? `${r.name} · break` : n ? `${r.name} · ${n}` : r.name;
      font(13.5, 'pixel'); const tw = ctx.measureText(label).width;
      ctx.fillStyle = C['--fg']; ctx.globalAlpha = 0.9; roundRect(sx - 5 * KT, sy - 15 * KT, tw + 10 * KT, 19 * KT, 3 * KT); ctx.fill();
      ctx.globalAlpha = 1; ctx.fillStyle = C['--bg']; ctx.fillText(label, sx, sy - 1.5 * KT);
    }
  }

  // ---- furniture -------------------------------------------------------------------------
  function scenery() {
    const L = [];
    const add = (x, y, fn) => L.push({ depth: x + y, draw: fn });
    for (const r of ROOMS) for (const d of r.desks) { add(d.x + 0.65, d.y + 0.35, () => desk(d)); add(d.x + 1.5, d.y + 0.75, () => chair(d.x + 1.32, d.y + 0.76)); }
    add(YOU_DESK.x + 2.2, YOU_DESK.y + 0.9, youDesk);
    add(YOU_DESK.x + 1.2, YOU_DESK.y + 1.6, () => chair(YOU_DESK.x + 0.9, YOU_DESK.y + 1.25, true));
    add(5.2, 14.2, () => plant(5.2, 14.2, 1.1)); add(4.3, 9.6, () => shelf(4.3, 9.3));
    // lounge
    add(19.25, 1.0, () => sofa(19.25, 1.0));
    if (onBreak()) { add(21.0, 2.4, pingPong); add(21.6, 4.35, arcade); }
    else add(20.6, 2.6, () => box(20.4, 1.9, 0.9, 0.9, 7, shade(C['--desk'], -0.15)));
    add(21.6, 5.0, coffee); add(21.5, 0.6, () => plant(21.5, 0.6, 1));
    // triage: round table
    add(4.6, 4.6, () => { box(4.2, 4.0, 1.2, 1.2, 12, shade(C['--desk'], 0.1)); box(4.45, 4.25, 0.25, 0.3, 1, C['--paper'], 12); });
    add(0.6, 5.4, () => plant(0.6, 5.4, 1));
    // dev: plants and a printer
    add(13.4, 5.4, () => plant(13.4, 5.4, 1.1)); add(6.6, 5.5, () => { box(6.3, 5.1, 0.8, 0.6, 12, shade(C['--wall'], -0.2)); box(6.4, 5.15, 0.6, 0.4, 1, C['--paper'], 12); });
    // review: big table
    add(18.6, 5.5, () => plant(18.5, 5.4, 1));
    // QA lab: server racks
    add(11.6, 14.6, () => rack(11.2, 14.1)); add(10.6, 14.6, () => rack(10.3, 14.1));
    // mailroom: parcel stacks
    add(15.6, 14.6, () => { box(15.0, 14.1, 0.7, 0.6, 9, shade(C['--desk'], 0.15)); box(15.1, 14.2, 0.5, 0.4, 7, shade(C['--desk'], 0.3), 9); });
    // launch pad: rocket and tower
    add(21.6, 13.6, rocket); add(21.6, 11.6, () => tower(21.4, 11.4));
    // hallway
    add(5.2, 6.5, cooler); add(12.6, 6.5, () => bench(12.2, 6.15)); add(18.9, 6.4, () => plant(18.9, 6.4, 0.9)); add(5.5, 8.7, () => plant(5.5, 8.6, 0.9)); add(15.6, 8.7, () => plant(15.6, 8.6, 0.9));
    add(W + 1.2, H + 1.0, () => tree(W + 1.2, H + 1.0));
    add(W + 1.4, 7.5, () => tree(W + 1.4, 4.2));
    return L;
  }
  function desk(d) {
    const use = deskUse.get(d), working = use?.session;
    box(d.x, d.y, 1.3, 0.7, 13, C['--desk']);
    box(d.x + 0.06, d.y + 0.64, 0.08, 0.06, 13, shade(C['--desk'], -0.4)); box(d.x + 1.16, d.y + 0.64, 0.08, 0.06, 13, shade(C['--desk'], -0.4));
    // keyboard and mug
    box(d.x + 0.4, d.y + 0.45, 0.5, 0.14, 1, shade(C['--wall'], -0.4), 13);
    box(d.x + 1.05, d.y + 0.15, 0.12, 0.12, 4, d.room.key === 'qa' ? C['--ok'] : C['--paper'], 13);
    if (d.room.key === 'mail') box(d.x + 0.05, d.y + 0.1, 0.3, 0.4, 7, C['--warn'], 13);
    // monitor
    box(d.x + 0.58, d.y + 0.18, 0.12, 0.08, 3, shade(C['--wall'], -0.5), 13);
    box(d.x + 0.3, d.y + 0.1, 0.7, 0.08, 14, shade(C['--wall'], -0.55), 16);
    const sc = [P(d.x + 0.35, d.y + 0.18, 17.5), P(d.x + 0.95, d.y + 0.18, 17.5), P(d.x + 0.95, d.y + 0.18, 28.5), P(d.x + 0.35, d.y + 0.18, 28.5)];
    poly(sc, working ? shade(C['--screen'], -0.55) : shade(C['--screen'], -0.2));
    if (working) {
      const t = now(), rows = 4;
      for (let i = 0; i < rows; i++) {
        const z = 26.5 - i * 2.4, seed = (Math.floor(t * 3) + i * 7 + d.x * 3) % 5;
        const len = 0.15 + (seed / 5) * 0.4, off = 0.04 + (i % 2) * 0.06;
        poly([P(d.x + 0.38 + off, d.y + 0.185, z), P(d.x + 0.38 + off + len, d.y + 0.185, z), P(d.x + 0.38 + off + len, d.y + 0.185, z - 1.1), P(d.x + 0.38 + off, d.y + 0.185, z - 1.1)], C[`--code-${(i % 3) + 1}`]);
      }
      // time on this session
      const mins = Math.max(0, (curT - use.session.at) / 60000);
      const [rx, ry] = P(d.x + 0.65, d.y + 0.2, 42);
      ctx.fillStyle = C['--bg']; ctx.globalAlpha = 0.85; ctx.beginPath(); ctx.arc(rx, ry, 9 * K, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
      ctx.strokeStyle = C[agentInfo(use.session.agent).tok]; ctx.lineWidth = 2.4 * K;
      ctx.beginPath(); ctx.arc(rx, ry, 7.5 * K, -Math.PI / 2, -Math.PI / 2 + Math.min(1, mins / 60) * Math.PI * 2); ctx.stroke();
      font(7, 'mono'); ctx.fillStyle = C['--fg']; ctx.textAlign = 'center'; ctx.fillText(mins < 60 ? `${Math.round(mins)}m` : mins < 1440 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`, rx, ry + 2.5 * K); ctx.textAlign = 'left';
    }
  }
  function chair(x, y, big) {
    const c = shade(C['--wall'], -0.45), s = big ? 0.5 : 0.38;
    box(x + s / 2 - 0.03, y + s / 2 - 0.03, 0.06, 0.06, 6, shade(c, -0.3));
    box(x, y, s, s, 2, c, 6);
    box(x + s - 0.07, y, 0.07, s, 11, c, 6);
  }
  function youDesk() {
    box(YOU_DESK.x, YOU_DESK.y, 2.3, 0.95, 14, shade(C['--desk'], -0.08));
    const [x, y] = P(YOU_DESK.x + 1.15, YOU_DESK.y + 0.95, 7);
    font(10, 'pixel'); ctx.fillStyle = C['--paper']; ctx.textAlign = 'center'; ctx.fillText('YOU', x, y + 4 * K); ctx.textAlign = 'left';
    box(YOU_DESK.x + 1.9, YOU_DESK.y + 0.15, 0.12, 0.12, 10, shade(C['--wall'], -0.4), 14);
    box(YOU_DESK.x + 1.8, YOU_DESK.y + 0.08, 0.3, 0.26, 4, C['--warn'], 24);
    box(YOU_DESK.x + 0.3, YOU_DESK.y + 0.15, 0.8, 0.08, 13, shade(C['--wall'], -0.55), 15);
    poly([P(YOU_DESK.x + 0.35, YOU_DESK.y + 0.23, 16.5), P(YOU_DESK.x + 1.05, YOU_DESK.y + 0.23, 16.5), P(YOU_DESK.x + 1.05, YOU_DESK.y + 0.23, 27), P(YOU_DESK.x + 0.35, YOU_DESK.y + 0.23, 27)], C['--screen']);
    const waiting = IDS.filter((id) => needsYou(snap[id])).length;
    for (let i = 0; i < Math.min(waiting, 5); i++) box(YOU_DESK.x + 1.25, YOU_DESK.y + 0.45, 0.45, 0.35, 1.4, i % 2 ? C['--paper'] : shade(C['--paper'], -0.08), 14 + i * 1.4);
  }
  function plant(x, y, s = 1) {
    box(x - 0.17 * s, y - 0.17 * s, 0.34 * s, 0.34 * s, 8 * s, C['--pot']);
    const [px, py] = P(x, y, 8 * s + 7 * s);
    const sway = Math.sin(now() * 1.3 + x) * 0.8 * K;
    ctx.fillStyle = C['--leaf']; ctx.beginPath(); ctx.arc(px + sway, py, 7.5 * K * s, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C['--leaf-2']; ctx.beginPath(); ctx.arc(px - 3 * K * s + sway, py + 1.5 * K, 5 * K * s, 0, Math.PI * 2); ctx.arc(px + 3.5 * K * s + sway, py - 2 * K, 4.5 * K * s, 0, Math.PI * 2); ctx.fill();
  }
  function tree(x, y) {
    box(x - 0.1, y - 0.1, 0.2, 0.2, 18, C['--trunk']);
    const [px, py] = P(x, y, 34);
    const sway = Math.sin(now() * 0.8 + x * 2) * 1.2 * K;
    ctx.fillStyle = C['--leaf-2']; ctx.beginPath(); ctx.arc(px + sway, py, 17 * K, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C['--leaf']; ctx.beginPath(); ctx.arc(px - 6 * K + sway, py - 5 * K, 11 * K, 0, Math.PI * 2); ctx.arc(px + 7 * K + sway, py - 2 * K, 9 * K, 0, Math.PI * 2); ctx.fill();
  }
  function sofa(x, y) {
    const c = C['--a-x2'];
    box(x, y, 0.85, 2.7, 7, c); box(x, y, 0.28, 2.7, 17, shade(c, -0.1)); box(x, y - 0.05, 0.85, 0.2, 12, shade(c, -0.1)); box(x, y + 2.55, 0.85, 0.2, 12, shade(c, -0.1));
    box(x + 0.32, y + 0.3, 0.45, 0.5, 2, shade(c, 0.2), 7); box(x + 0.32, y + 1.9, 0.45, 0.5, 2, C['--i4'], 7);
  }
  function pingPong() {
    box(20.55, 1.75, 0.8, 1.35, 9, '#2f7d4f');
    box(20.55, 2.4, 0.8, 0.05, 3, C['--paper'], 9);
    const t = now(), ph = (Math.sin(t * 4) + 1) / 2;
    const [bx, byy] = P(20.95, 1.8 + ph * 1.25, 12 + Math.abs(Math.cos(t * 4)) * 9);
    ctx.fillStyle = '#fff4d6'; ctx.beginPath(); ctx.arc(bx, byy, 1.8 * K, 0, Math.PI * 2); ctx.fill();
  }
  function arcade() {
    box(21.45, 4.05, 0.5, 0.55, 22, '#5b2d8e');
    const [sx, sy] = P(21.47, 4.32, 17);
    const glow = reduced ? 0.8 : 0.6 + 0.4 * Math.abs(Math.sin(now() * 6));
    ctx.fillStyle = `rgba(120, 220, 255, ${glow})`; roundRect(sx - 4 * K, sy - 4 * K, 7 * K, 6 * K, 1 * K); ctx.fill();
  }
  function coffee() {
    box(21.2, 4.6, 0.55, 0.55, 12, shade(C['--desk'], -0.2));
    box(21.25, 4.65, 0.45, 0.45, 15, shade(C['--wall'], -0.55), 12);
    box(21.3, 4.95, 0.15, 0.15, 2, C['--paper'], 14);
    if (!reduced) {
      const t = now();
      for (let i = 0; i < 3; i++) {
        const ph = (t * 0.6 + i / 3) % 1;
        const [sx, sy] = P(21.38, 5.0, 30 + ph * 18);
        ctx.globalAlpha = (1 - ph) * 0.5; ctx.fillStyle = C['--paper']; ctx.beginPath(); ctx.arc(sx + Math.sin(ph * 6 + i) * 2 * K, sy, (2 + ph * 3) * K, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
  }
  function cooler() {
    box(5.0, 6.25, 0.4, 0.4, 14, C['--paper']);
    const [x, y] = P(5.2, 6.45, 24);
    ctx.fillStyle = shade(C['--glass'], -0.1); ctx.globalAlpha = 0.85; roundRect(x - 5 * K, y - 8 * K, 10 * K, 12 * K, 4 * K); ctx.fill(); ctx.globalAlpha = 1;
  }
  function bench(x, y) { box(x, y, 1.5, 0.4, 7, shade(C['--desk'], 0.1)); box(x, y, 1.5, 0.1, 13, shade(C['--desk'], -0.1)); }
  function shelf(x, y) { box(x, y, 1.4, 0.35, 22, shade(C['--desk'], -0.2)); [['--i1', 0.1], ['--i2', 0.3], ['--i4', 0.5], ['--i3', 0.8], ['--i5', 1.05]].forEach(([c, o]) => box(x + o, y + 0.05, 0.15, 0.25, 8, C[c], 13)); }
  function rack(x, y) {
    box(x, y, 0.7, 0.55, 38, shade(C['--wall'], -0.6));
    const t = now();
    for (let i = 0; i < 7; i++) {
      const on = Math.sin(t * (3 + i) + x * 5 + i) > -0.2;
      const [lx, ly] = P(x + 0.15 + (i % 2) * 0.3, y + 0.55, 6 + i * 4.4);
      ctx.fillStyle = on ? (i === 3 ? C['--warn'] : C['--ok']) : shade(C['--wall'], -0.4);
      ctx.fillRect(lx - 1.5 * K, ly - 1.2 * K, 3 * K, 2 * K);
    }
  }
  function tower(x, y) {
    box(x, y, 0.25, 0.25, 80, shade(C['--wall'], -0.35));
    for (let z = 10; z < 80; z += 12) box(x - 0.6, y + 0.05, 0.6, 0.12, 2, shade(C['--wall'], -0.35), z);
    const blink = Math.sin(now() * 4) > 0;
    box(x + 0.05, y + 0.05, 0.15, 0.15, 4, blink ? C['--bad'] : shade(C['--bad'], -0.5), 80);
  }
  function rocket() {
    const x = 20.4, y = 12.4;
    box(x - 0.35, y - 0.35, 1.5, 1.5, 4, shade(C['--wall'], -0.25));
    const live = IDS.some((id) => ['release-monitoring', 'release-waiting'].includes(snap[id].state));
    const lift = 0;
    if (live && !reduced) {
      const t = now();
      for (let i = 0; i < 6; i++) {
        const ph = (t * 2.2 + i / 6) % 1;
        const [fx, fy] = P(x + 0.4, y + 0.4, 4 - ph * 2);
        ctx.globalAlpha = 1 - ph; ctx.fillStyle = i % 2 ? C['--warn'] : C['--bad'];
        ctx.beginPath(); ctx.arc(fx + Math.sin(i * 2 + t * 8) * 6 * K * ph, fy + ph * 6 * K, (5 - ph * 2) * K, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
    box(x + 0.1, y + 0.1, 0.6, 0.6, 46, C['--paper'], 4 + lift);
    box(x + 0.1, y + 0.1, 0.6, 0.6, 6, C['--bad'], 30 + lift);
    box(x - 0.08, y + 0.3, 0.2, 0.2, 14, C['--bad'], 4 + lift); box(x + 0.3, y - 0.08, 0.2, 0.2, 14, C['--bad'], 4 + lift);
    const [tx, ty] = P(x + 0.4, y + 0.4, 50 + lift); const [, by] = P(x + 0.4, y + 0.4, 70 + lift);
    ctx.beginPath(); ctx.moveTo(tx - 11 * K, ty + 6 * K); ctx.lineTo(tx, by); ctx.lineTo(tx + 11 * K, ty + 6 * K); ctx.closePath(); ctx.fillStyle = C['--bad']; ctx.fill();
    const [wx, wy] = P(x + 0.7, y + 0.4, 38 + lift); ctx.fillStyle = C['--glass']; ctx.beginPath(); ctx.arc(wx - 3 * K, wy, 3.2 * K, 0, Math.PI * 2); ctx.fill();
  }

  // ---- people ------------------------------------------------------------------------------
  function idleAgents() {
    const busy = new Set([...sprites.values()].filter((s) => s.kind === 'agent' && !s.leaving).map((s) => s.agent));
    return Object.keys(AGENTS).filter((a) => !busy.has(a)).slice(0, 6);
  }
  // On a break (usage limit): ping-pong, the arcade, the sofa.
  const FUN = [
    { x: 20.95, y: 1.3, fun: 'pong', face: 1 }, { x: 20.95, y: 3.45, fun: 'pong', face: -1 },
    { x: 21.05, y: 4.3, fun: 'arcade', face: 1 }, { x: 19.75, y: 1.55, sit: true, fun: 'chill' },
    { x: 19.75, y: 2.35, sit: true, fun: 'chill' }, { x: 19.75, y: 3.1, sit: true, fun: 'chill' },
  ];
  function loungeCrowd() {
    if (onBreak()) return idleAgents().map((a, i) => ({ kind: 'agent', idle: true, agent: a, ...FUN[i], phase: i * 1.7 }));
    const spots = [{ x: 19.75, y: 1.55, sit: true }, { x: 19.75, y: 2.35, sit: true }, { x: 19.75, y: 3.1, sit: true }, { x: 21.0, y: 4.2 }, { x: 20.5, y: 4.9 }, { x: 21.5, y: 3.3 }];
    return idleAgents().map((a, i) => ({ kind: 'agent', idle: true, agent: a, x: spots[i].x, y: spots[i].y, sit: spots[i].sit, phase: i * 1.7, face: spots[i].sit ? 1 : -1 }));
  }
  // An agent. `card` (an issue sprite) is a card it carries in both hands.
  function person(sp, card = null) {
    const [x, y] = P(sp.x, sp.y);
    const k = K;
    const seated = !sp.moving && (sp.goal?.seat || sp.sit) && !sp.leaving && !sp.carrying && !card;
    const bob = sp.moving ? Math.abs(Math.sin(sp.phase)) * 1.8 * k
      : sp.fun === 'pong' ? Math.abs(Math.sin(now() * 4 + sp.phase)) * 2.6 * k
      : sp.fun === 'arcade' ? Math.abs(Math.sin(now() * 9)) * 0.8 * k : 0;
    const shirt = C[agentInfo(sp.agent).tok];
    const pants = shade(shirt, -0.6);
    const skin = sp.agent.length % 2 ? C['--skin'] : C['--skin-2'];
    const f = sp.face ?? 1;
    const lift = seated ? 6 * k : 0;
    ctx.globalAlpha = sp.leaving && !sp.carrying && !card ? 0.7 : sp.idle ? 0.92 : 1;
    ctx.fillStyle = 'rgba(0,0,0,0.2)'; ctx.beginPath(); ctx.ellipse(x, y, 8 * k, 3.6 * k, 0, 0, Math.PI * 2); ctx.fill();
    const by = y - bob - lift;
    // legs
    ctx.fillStyle = pants;
    if (seated) { ctx.fillRect(x - 4 * k, by - 2 * k, 8 * k, 3 * k); }
    else {
      const leg = sp.moving ? Math.sin(sp.phase) * 2.4 * k : 0;
      ctx.fillRect(x - 3.6 * k, by - 8 * k + leg, 3 * k, 8 * k - leg);
      ctx.fillRect(x + 0.6 * k, by - 8 * k - leg, 3 * k, 8 * k + leg);
      ctx.fillStyle = shade(pants, -0.4); ctx.fillRect(x - 4 * k, by - 1 * k + Math.max(0, leg), 3.6 * k, 1.6 * k); ctx.fillRect(x + 0.4 * k, by - 1 * k + Math.max(0, -leg), 3.6 * k, 1.6 * k);
    }
    // arms (behind the body on the far side); both forward when carrying
    const holding = Boolean(card);
    const swing = sp.moving && !holding ? Math.sin(sp.phase) * 3 * k : 0;
    const typing = seated && !sp.idle ? Math.sin(sp.phase * 9) * 0.9 * k : 0;
    ctx.fillStyle = shade(shirt, -0.2);
    ctx.fillRect(x - 7.5 * k, by - 18 * k - swing + typing, 2.6 * k, holding ? 6 * k : 8.5 * k);
    // body
    ctx.fillStyle = shirt; roundRect(x - 5.5 * k, by - 19.5 * k, 11 * k, 12.5 * k, 3 * k); ctx.fill();
    ctx.fillStyle = C['--paper']; ctx.fillRect(x + (f > 0 ? 1 : -3.5) * k, by - 15 * k, 2.6 * k, 3.2 * k); ctx.fillStyle = shade(shirt, -0.45); ctx.fillRect(x - 0.4 * k, by - 19.5 * k, 0.8 * k, 4.5 * k);
    // head
    ctx.fillStyle = skin; ctx.beginPath(); ctx.arc(x, by - 24 * k, 4.9 * k, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C['--fg']; ctx.fillRect(x + f * 2 * k - 0.6 * k, by - 25 * k, 1.2 * k, 1.4 * k);
    ctx.fillStyle = shade(shirt, -0.25);
    ctx.beginPath(); ctx.arc(x, by - 25.2 * k, 5.2 * k, Math.PI, 0); ctx.fill();
    ctx.fillRect(x + f * 2.5 * k - 3 * k, by - 25.8 * k, 6 * k, 1.8 * k);
    if (holding) {
      // the card in front of the chest, hands on its sides
      ctx.globalAlpha = 1;
      parcel(card, x, by - 9 * k, 1);
      ctx.fillStyle = skin; ctx.fillRect(x - 8.8 * k, by - 14 * k, 2.4 * k, 2.4 * k); ctx.fillRect(x + 6.4 * k, by - 14 * k, 2.4 * k, 2.4 * k);
    } else {
      ctx.fillStyle = shade(shirt, -0.08); ctx.fillRect(x + 4.9 * k, by - 18 * k + swing + typing, 2.6 * k, 8.5 * k);
      ctx.fillStyle = skin; ctx.fillRect(x + 4.9 * k, by - 10 * k + swing + typing, 2.6 * k, 2.2 * k);
    }
    if (seated && !sp.idle) { ctx.fillStyle = shade(C['--wall'], -0.55); ctx.fillRect(x - 9 * k, by - 11 * k, 9 * k, 1.6 * k); }
    if (sp.fun === 'pong') { ctx.fillStyle = '#d8423a'; ctx.beginPath(); ctx.arc(x + f * 8 * k, by - 15 * k + Math.sin(now() * 8 + sp.phase) * 2 * k, 2.4 * k, 0, Math.PI * 2); ctx.fill(); }
    if (sp.fun === 'chill' && !reduced) {
      const ph = (now() * 0.5 + sp.phase) % 1;
      ctx.globalAlpha = 1 - ph; font(10, 'body', '700'); ctx.fillStyle = C['--fg']; ctx.textAlign = 'center';
      ctx.fillText(sp.phase % 2 > 1 ? 'z' : '♪', x + 6 * k + ph * 4 * k, by - 32 * k - ph * 10 * k); ctx.textAlign = 'left'; ctx.globalAlpha = 1;
    }
    ctx.globalAlpha = 1;
    sp.screen = [x, by - 20 * k];
    if (card) { card.screen = [x, by - 10 * k]; cardTag(card, x, by - 36 * k); }
  }
  // An issue as a parcel: a box in its color with a paper label, (cx, cy) = the middle of its bottom.
  function parcel(sp, cx, cy, scale = 1) {
    const k = K * scale, w = 8.5 * k, d = 4.25 * k, h = 9.5 * k;
    const c = C[`--i${(colorIndex[sp.id] ?? 0) + 1}`];
    const top = [[cx, cy - h - d], [cx + w, cy - h], [cx, cy - h + d], [cx - w, cy - h]];
    ctx.beginPath(); ctx.moveTo(cx - w, cy - h); ctx.lineTo(cx, cy - h + d); ctx.lineTo(cx, cy + d); ctx.lineTo(cx - w, cy); ctx.closePath(); ctx.fillStyle = shade(c, -0.12); ctx.fill();
    ctx.beginPath(); ctx.moveTo(cx + w, cy - h); ctx.lineTo(cx, cy - h + d); ctx.lineTo(cx, cy + d); ctx.lineTo(cx + w, cy); ctx.closePath(); ctx.fillStyle = shade(c, -0.28); ctx.fill();
    ctx.beginPath(); top.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py))); ctx.closePath(); ctx.fillStyle = shade(c, 0.12); ctx.fill();
    // tape across the top, a label on the front
    ctx.strokeStyle = shade(c, -0.4); ctx.lineWidth = 1.1 * k; ctx.beginPath(); ctx.moveTo(cx - w / 2, cy - h - d / 2); ctx.lineTo(cx + w / 2, cy - h + d / 2); ctx.stroke();
    ctx.fillStyle = C['--paper']; ctx.beginPath(); ctx.moveTo(cx - w * 0.8, cy - h * 0.7); ctx.lineTo(cx - w * 0.25, cy - h * 0.7 + d * 0.55); ctx.lineTo(cx - w * 0.25, cy - h * 0.3 + d * 0.55); ctx.lineTo(cx - w * 0.8, cy - h * 0.3); ctx.closePath(); ctx.fill();
  }
  function cardTag(sp, x, ty) {
    const st = snap[sp.id], sel = sp.id === selected;
    font(10, 'mono', '600'); const tw = ctx.measureText(sp.id).width;
    ctx.fillStyle = sel ? C['--sel'] : C['--tag']; roundRect(x - tw / 2 - 4 * KT, ty - 10 * KT, tw + 8 * KT, 14 * KT, 3 * KT); ctx.fill();
    ctx.fillStyle = sel ? C['--bg'] : C['--tag-fg']; ctx.textAlign = 'center'; ctx.fillText(nm(sp.id), x, ty + 0.5 * KT); ctx.textAlign = 'left';
    if (st?.attn) bubble(x + tw / 2 + 8 * K, ty - 7 * K, '!', C['--warn']);
    else if (st?.paused) bubble(x + tw / 2 + 8 * K, ty - 7 * K, 'z', C['--muted']);
  }
  // A card at rest: on its desk while it has one, else on the floor of its room.
  function restingCard(sp) {
    const d = sp.goal?.desk, onDesk = d && !sp.path.length;
    const [x, y] = onDesk ? P(d.x + 0.25, d.y + 0.5, 13) : P(sp.x, sp.y);
    const sel = sp.id === selected;
    if (!onDesk) { ctx.fillStyle = 'rgba(0,0,0,0.2)'; ctx.beginPath(); ctx.ellipse(x, y, 8 * K, 3.4 * K, 0, 0, Math.PI * 2); ctx.fill(); }
    if (sel) { ctx.strokeStyle = C['--sel']; ctx.lineWidth = 2 * K; ctx.beginPath(); ctx.ellipse(x, y, 12 * K, 5.5 * K, 0, 0, Math.PI * 2); ctx.stroke(); }
    parcel(sp, x, y, onDesk ? 0.85 : 1);
    sp.screen = [x, y - 6 * K];
    cardTag(sp, x, y - (onDesk ? 18 : 20) * K);
  }
  // A card on the move that no agent sprite of its own holds: the agent that last worked it carries it.
  function courier(sp) {
    person({ kind: 'agent', agent: courierOf(sp.id), x: sp.x, y: sp.y, moving: true, phase: sp.phase, face: sp.face }, sp);
  }
  function bubble(x, y, text, color) {
    const pulse = reduced ? 0 : Math.sin(performance.now() / 220) * 1.2 * K;
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, 7.5 * K + pulse, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C['--bg']; font(11, 'body', '700'); ctx.textAlign = 'center'; ctx.fillText(text, x, y + 4 * K); ctx.textAlign = 'left';
  }
  function speech() {
    for (const s of says) {
      const sp = sprites.get(s.key); if (!sp?.screen) continue;
      const [x, y] = sp.screen; const a = Math.min(1, s.age * 4, (3 - s.age) * 2);
      font(9.5, 'body', '500'); const tw = ctx.measureText(s.text).width;
      const bx = x - tw / 2 - 6 * K, byy = y - 44 * K - (sp.kind === 'issue' ? 12 * K : 0);
      ctx.globalAlpha = Math.max(0, a);
      ctx.fillStyle = s.tone === 'warn' ? C['--warn'] : C['--paper'];
      roundRect(bx, byy - 12 * K, tw + 12 * K, 16 * K, 6 * K); ctx.fill();
      ctx.beginPath(); ctx.moveTo(x - 4 * K, byy + 3.5 * K); ctx.lineTo(x, byy + 9 * K); ctx.lineTo(x + 3 * K, byy + 3.5 * K); ctx.fill();
      ctx.fillStyle = s.tone === 'warn' ? C['--bg'] : '#1e2622'; ctx.textAlign = 'center'; ctx.fillText(s.text, x, byy); ctx.textAlign = 'left';
      ctx.globalAlpha = 1;
    }
  }
  function drawFloaters() {
    for (const f of floaters) {
      const sp = sprites.get(f.id); if (!sp?.screen) continue;
      const [x, y] = sp.screen;
      const col = f.text === 'PASS' ? C['--ok'] : f.text === 'PR opened' || f.text === 'merged' ? C['--a-x1'] : f.text === 'FAIL' ? C['--bad'] : C['--warn'];
      ctx.globalAlpha = Math.max(0, 1 - f.age / 3);
      font(14, 'pixel', '700'); ctx.fillStyle = col; ctx.textAlign = 'center';
      ctx.fillText(f.text, x, y - (40 + f.age * 22) * K); ctx.textAlign = 'left'; ctx.globalAlpha = 1;
    }
    for (const p of particles) {
      const [x, y] = P(p.x, p.y, p.z); ctx.globalAlpha = Math.min(1, p.life); ctx.fillStyle = C[p.c]; ctx.fillRect(x - 1.6 * K, y - 1.2 * K, 3.2 * K, 2.4 * K);
    }
    ctx.globalAlpha = 1;
  }
  function daylight() {
    const h = localHour();
    const dusk = Math.max(0, Math.min(1, (h - 16.2) / 1.5)), dawn = Math.max(0, Math.min(1, (8.6 - h) / 1.2));
    const a = Math.max(dusk, dawn) * 0.22;
    if (a > 0) { ctx.fillStyle = dusk ? '#ff8a3d' : '#7aa0ff'; ctx.globalAlpha = a; ctx.fillRect(0, 0, CW, CH); ctx.globalAlpha = 1; }
  }

  let selected = IDS[0] ?? null;
  function draw() {
    K = S * Z; KT = Math.max(K, 0.9);
    if (follow && Z > 1) { const sp = sprites.get(selected); if (sp) { const [bx, by] = B(sp.x, sp.y, 20); CX += (bx - CX) * 0.08; CY += (by - CY) * 0.08; clampCam(); } }
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    drawGround();
    for (let x = -1.6; x < W + 1; x += 3.1) tree(x, -1.6 + Math.abs(Math.sin(x)) * 0.5);
    for (let y = 1.4; y < H; y += 3.4) if (y < 5.6 || y > 9.4) tree(-1.7, y);
    drawWalls();
    const items = scenery();
    const held = new Map();
    for (const sp of sprites.values()) if (sp.kind === 'agent' && sp.carrying) { const c = sprites.get(sp.carrying); if (c?.path.length) held.set(sp.carrying, sp); }
    for (const sp of [...sprites.values(), ...loungeCrowd()]) {
      if (sp.gone) continue;
      if (sp.kind === 'agent') { items.push({ depth: sp.x + sp.y + 0.02, draw: () => person(sp, sp.carrying && held.get(sp.carrying) === sp ? sprites.get(sp.carrying) : null) }); continue; }
      if (held.has(sp.id)) continue; // drawn in its agent's hands
      const d = sp.goal?.desk;
      if (sp.path.length) items.push({ depth: sp.x + sp.y + 0.02, draw: () => courier(sp) });
      else items.push({ depth: d ? d.x + d.y + 1.01 : sp.x + sp.y + 0.02, draw: () => restingCard(sp) });
    }
    items.sort((a, b) => a.depth - b.depth).forEach((i) => i.draw());
    drawSigns();
    speech();
    drawFloaters();
    daylight();
  }

  // ---- UI ----------------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const playBtn = $('play'), speedSel = $('speed'), scrub = $('scrub'), clock = $('clock'), tip = $('tip');
  let playing = true, live = true, speed = 600;
  const modeEl = $('mode'), goLive = $('golive');
  function setLive(on) {
    live = on; goLive.hidden = on;
    if (on) { speedSel.value = 'live'; setPlaying(true); seek(Date.now(), false); teleport = true; syncSprites(); renderPanel(true); }
    modeEl.textContent = on ? `Live · last ${DATA.hours} h to replay` : 'Replay';
    modeEl.className = `badge${on ? ' live' : ''}`;
  }
  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  function setPlaying(p) { playing = p; playBtn.textContent = p ? 'Pause' : 'Play'; playBtn.setAttribute('aria-pressed', String(p)); }
  playBtn.addEventListener('click', () => {
    if (live) { setLive(false); speedSel.value = '600'; speed = 600; setPlaying(false); return; }
    setPlaying(!playing);
  });
  goLive.addEventListener('click', () => setLive(true));
  speedSel.addEventListener('change', () => {
    if (speedSel.value === 'live') return setLive(true);
    speed = Number(speedSel.value); if (live) setLive(false); setPlaying(true);
  });
  scrub.addEventListener('input', () => {
    if (live) { setLive(false); speedSel.value = '600'; speed = 600; } seek(T0 + (T1 - T0) * (scrub.value / 1000), false); teleport = true; floaters.length = 0; says.length = 0; particles.length = 0; syncSprites(); renderPanel(true); });
  $('zin').addEventListener('click', () => setZoom(Z * 1.4));
  $('zout').addEventListener('click', () => setZoom(Z / 1.4));
  $('follow').addEventListener('change', (e) => { follow = e.target.checked; if (follow && Z < 1.8) setZoom(2.2); });
  $('start').textContent = hhmm(T0);

  // drag to pan, click to select, hover for a tooltip
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, cx: CX, cy: CY, moved: false }; });
  addEventListener('pointerup', () => { setTimeout(() => { drag = null; }, 0); });
  canvas.addEventListener('pointermove', (e) => {
    if (drag && (e.buttons & 1)) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 4) drag.moved = true;
      if (drag.moved && Z > 1) { CX = drag.cx - dx / Z; CY = drag.cy - dy / Z; clampCam(); follow = false; $('follow').checked = false; canvas.style.cursor = 'grabbing'; }
      return;
    }
    canvas.style.cursor = Z > 1 ? 'grab' : 'pointer';
    const hit = pick(e);
    if (!hit) { tip.hidden = true; return; }
    const rect = canvas.getBoundingClientRect();
    tip.innerHTML = tipText(hit);
    tip.hidden = false;
    const tx = Math.min(rect.width - 220, Math.max(4, e.clientX - rect.left + 14));
    tip.style.left = `${tx}px`; tip.style.top = `${Math.max(4, e.clientY - rect.top - 10)}px`;
  });
  canvas.addEventListener('pointerleave', () => { tip.hidden = true; });
  canvas.addEventListener('click', (e) => {
    if (drag?.moved) return;
    const hit = pick(e);
    const rect = canvas.getBoundingClientRect();
    const at = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    tip.hidden = true;
    if (!hit) return closePop();
    if (hit.kind === 'room') return openPop({ kind: 'room', room: hit.room }, at);
    if (hit.kind === 'issue' || (hit.id && !hit.leaving)) { selected = hit.id; renderPanel(true); }
    openPop(hit.kind === 'issue' ? { kind: 'issue', id: hit.id } : { kind: 'agent', agent: hit.agent, id: hit.leaving ? null : hit.id, at: hit.at }, at);
  });
  // Screen point -> floor tile (the inverse of P at z = 0).
  function worldAt(mx, my) {
    const bx = (mx - CW / 2) / Z + CX, by = (my - CH / 2) / Z + CY;
    const u = (bx - OX) / (TW / 2 * S), v = (by - OY) / (TH / 2 * S);
    return { x: (u + v) / 2, y: (v - u) / 2 };
  }
  function pick(e) {
    const rect = canvas.getBoundingClientRect(); const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    let best = null, bd = 16 * K + 8;
    for (const sp of sprites.values()) {
      if (!sp.screen || sp.gone) continue;
      const d = Math.hypot(mx - sp.screen[0], my - sp.screen[1]);
      if (d < bd) { bd = d; best = sp; }
    }
    if (best) return best;
    const room = roomAt(worldAt(mx, my));
    return room ? { kind: 'room', room } : null;
  }
  const ROOM_ABOUT = {
    triage: 'New issues get read here and get a plan.',
    dev: 'Agents write the code and fix what review or QA found.',
    review: 'A second agent reviews the diff before it moves on.',
    lounge: 'Agents wait here until an issue needs them.',
    you: 'Issues waiting for you: a plan to approve, a question, a failure.',
    qa: 'The QA agent tests the change end to end.',
    mail: 'The PR is open and waits for review and merge.',
    launch: 'Merged work waits here for its deploys and release (release-waiting), and is watched after it (release-monitoring). The board lists each live release, its stages, and every PR in it.',
  };
  const inRoom = (r) => IDS.filter((id) => snap[id]?.seen && !sprites.get(id)?.gone && roomFor(snap[id]) === r);
  function tipText(sp) {
    if (sp.kind === 'room') {
      const n = inRoom(sp.room).length;
      return `<b>${esc(sp.room.name)}</b><br>${ROOM_ABOUT[sp.room.key]}<br><span class="muted">${sp.room.key === 'lounge' ? `${idleAgents().length} agent(s) free` : `${n} issue${n === 1 ? '' : 's'} here`} · click for more</span>`;
    }
    if (sp.kind === 'issue') {
      const s = snap[sp.id];
      if (/^release-|^merged$/.test(s.state ?? '') && !details.has(sp.id)) loadDetails(sp.id);
      return `<b>${esc(nm(sp.id))}</b>${TITLES[sp.id] ? `<br>${esc(TITLES[sp.id].slice(0, 70))}` : ''}<br>${esc(s.state ?? 'arriving')}${releaseLine(details.get(sp.id)) ? ` · ${releaseLine(details.get(sp.id))}` : ''}${s.session ? ` · with ${agentInfo(s.session.agent).label}` : ''}${s.attn ? `<br><span class="warn">${needsYou(s) ? 'needs you' : 'note'}: ${esc(s.attn)}</span>` : ''}<br><span class="muted">click for details and actions</span>`;
    }
    const mins = sp.at ? Math.round((curT - sp.at) / 60000) : 0;
    return `<b>${esc(agentInfo(sp.agent).long)}</b><br>${sp.carrying ? `carrying ${sp.carrying} to ${roomFor(snap[sp.carrying])?.name ?? 'the hall'}` : sp.leaving ? 'heading back to the lounge' : `on ${sp.id} for ${mins} min`}<br><span class="muted">click to jump to its issue</span>`;
  }

  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function stateChip(s) {
    const r = roomFor(s);
    return `<span class="chip${needsYou(s) ? ' need' : ''}" style="--chip:var(--r-${r ? r.key : 'lounge'})">${needsYou(s) ? 'needs you' : `${esc(s.state ?? 'arriving')}${s.attn ? ' !' : ''}`}</span>`;
  }
  function describe(e) {
    const ag = e.agent ? agentInfo(e.agent).label : '';
    switch (e.k) {
      case 'state': return e.from == null && isJob(e.id) ? `now <b>${esc(e.to)}</b>` : `${esc(e.from ?? 'new')} → <b>${esc(e.to)}</b>`;
      case 'launch': return `${ag} starts ${esc(e.stage)}${e.note ? ` on a ${e.note}` : ''}`;
      case 'attn': return `<span class="warn">needs you:</span> ${esc(e.note)}`;
      case 'pause': return 'paused by hand';
      case 'resume': return 'resumed';
      case 'verdict': return `QA verdict <b>${esc(e.note)}</b>`;
      case 'pr': return 'PR opened';
      case 'sync': return `synced: <b>${esc(e.to)}</b>`;
      case 'handoff': return e.agent === 'person' ? 'handed to a person' : `handed to ${esc(agentInfo(e.agent).label)}`;
      default: return esc(e.k);
    }
  }
  let lastPtr = -1, lastSel = null;
  function renderPanel(force) {
    clock.textContent = hhmm(curT);
    scrub.value = String(Math.round(((curT - T0) / (T1 - T0)) * 1000));
    if (!force && ptr === lastPtr && selected === lastSel) return;
    lastPtr = ptr; lastSel = selected;
    if (!IDS.length || !selected) {
      $('issues').innerHTML = '<li class="empty">No issue moved in this window. New ones show up here as they start.</li>';
      $('ticker').innerHTML = '<li class="empty">Nothing yet.</li>'; $('detail').innerHTML = '<h2>Issue</h2><p class="empty">Pick an issue to follow it.</p>';
      return;
    }
    if (!snap[selected]) snap[selected] = fresh();
    // Live issues first (what needs you on top); the ended ones (released, closed…) folded away.
    const row = (id) => {
      const s = snap[id];
      const ag = s.session ? agentInfo(s.session.agent).label : '';
      return `<li><button type="button" class="issue${id === selected ? ' sel' : ''}" data-id="${id}" aria-pressed="${id === selected}">
        <span class="dot" style="background:var(--i${colorIndex[id] + 1})"></span><span class="id">${esc(nm(id))}</span>${s.seen ? stateChip(s) : '<span class="chip idle">not in yet</span>'}<span class="who">${ag}</span></button></li>`;
    };
    const ended = (id) => EXIT_STATES.has(snap[id].state);
    const liveIds = [...IDS].filter((id) => !ended(id)).sort((a, b) => (needsYou(snap[b]) - needsYou(snap[a])) || a.localeCompare(b));
    const doneIds = [...IDS].filter(ended).sort();
    const wasOpen = $('issues').querySelector('details.ended')?.open ?? false;
    $('issues').innerHTML = (liveIds.map(row).join('') || '<li class="empty">Nothing in flight.</li>')
      + (doneIds.length ? `<li><details class="ended"${wasOpen || doneIds.includes(selected) ? ' open' : ''}><summary>Ended (${doneIds.length})</summary><ul>${doneIds.map(row).join('')}</ul></details></li>` : '');
    $('issuecount').textContent = `${liveIds.length} in flight`;
    $('end').textContent = hhmm(T1);
    const recent = EVENTS.slice(0, ptr).filter((e) => !e.seed).slice(-7).reverse();
    $('ticker').innerHTML = recent.map((e) => `<li><time>${hhmm(e.ms)}</time><span class="id">${esc(isJob(e.id) ? nm(e.id) : e.id.replace(/^[A-Za-z]+-/, ''))}</span><span class="what">${describe(e)}</span></li>`).join('') || '<li class="empty">Nothing yet. Press Play.</li>';
    const s = snap[selected];
    const mine = EVENTS.slice(0, ptr).filter((e) => e.id === selected && !e.seed).slice(-5).reverse();
    const r = roomFor(s);
    $('detail').innerHTML = `<h3><span class="dot" style="background:var(--i${colorIndex[selected] + 1})"></span>${esc(nm(selected))}</h3>
      ${TITLES[selected] ? `<p class="title">${esc(TITLES[selected])}</p>` : ''}
      <dl>
        <dt>Stage</dt><dd>${s.seen ? esc(s.state ?? 'arriving') : 'not started yet'}</dd>
        <dt>Room</dt><dd>${r ? r.name : 'Hallway'}</dd>
        <dt>With</dt><dd>${s.session ? `${agentInfo(s.session.agent).long}, ${Math.round((curT - s.session.at) / 60000)} min` : 'nobody right now'}</dd>
        ${s.attn ? `<dt>${needsYou(s) ? 'Needs you' : 'Note'}</dt><dd class="warn">${esc(s.attn)}</dd>` : ''}
        ${releaseLine(details.get(selected)) ? `<dt>Release</dt><dd>${releaseLine(details.get(selected))}</dd>` : ''}
        ${s.verdict ? `<dt>Last QA</dt><dd>${esc(s.verdict)}</dd>` : ''}
        ${s.paused ? '<dt>Paused</dt><dd>yes, by hand</dd>' : ''}
      </dl>
      <div class="links">${links(details.get(selected))}<a href="#" data-log="${esc(selected)}" onclick="return false">Latest log</a>${details.get(selected)?.qaLog ? `<a href="#" data-log="${esc(selected)}" data-logqa onclick="return false">QA log</a>` : ''}</div>
      ${TOKEN ? `<div class="acts">${btns(selected)}</div>` : ''}
      <pre class="log" data-for="${esc(selected)}" hidden></pre>
      <ol class="mini">${mine.map((e) => `<li><time>${hhmm(e.ms)}</time><span>${describe(e)}</span></li>`).join('')}</ol>`;
    paintLog();
    if (!details.has(selected)) loadDetails(selected).then(() => { lastSel = null; renderPanel(true); });
    else renderSteer();
  }
  $('issues').addEventListener('click', (ev) => { const b = ev.target.closest('button.issue[data-id]'); if (b) { selected = b.dataset.id; renderPanel(true); } });
  function renderLegend() {
    $('legend').innerHTML = Object.values(AGENTS).map((a) => `<li><span class="cap" style="background:var(${a.tok})"></span>${esc(a.long)}</li>`).join('') || '<li class="empty">No agent has started yet.</li>';
  }
  EVENTS.forEach((e) => meetAgent(e.agent)); renderLegend();

  // ---- actions: what a click can do -------------------------------------------------------
  async function loadDetails(id) {
    // A miss is cached too (null): the panel asks once per issue, not on every render.
    try { const r = await fetch(`api/issue/${encodeURIComponent(id)}`, { cache: 'no-store' }); details.set(id, r.ok ? await r.json() : null); } catch { details.set(id, null); }
    return details.get(id) ?? null;
  }
  // Which buttons an issue gets, from its current state. `confirm` ones need a second click.
  function actionsFor(id) {
    if (isJob(id)) return []; // steered from the CLI / TUI
    const s = snap[id] ?? {}, d = details.get(id);
    const paused = d?.paused ?? s.paused, running = d ? Boolean(d.running) : Boolean(s.session);
    const st = d?.state ?? s.state;
    const out = [];
    if (st === 'awaiting-approval') out.push({ action: 'approve', label: 'Approve plan', primary: true, confirm: true, hint: 'Approves the plan; coding starts next.' });
    if (paused) out.push({ action: 'resume', label: 'Resume', primary: true, hint: 'Lets the watcher pick it up again.' });
    // `start` only runs agent stages; the server says which states are (AGENT_STAGES).
    else if (!running && d?.agentStage) out.push({ action: 'start', label: s.attn ? 'Retry stage' : 'Start stage now', primary: Boolean(s.attn), hint: `Starts ${st} now (or queues it if every slot is busy).` });
    if (STAYS.has(st)) out.push({ action: 'mark-released', label: 'Mark released', confirm: true, hint: 'Stops following the release (advance to released), e.g. when it will not deploy.' });
    if (/^qa-|pr-open|final-review/.test(st ?? '') || (d?.qa && !/^release-|^merged$/.test(st ?? ''))) out.push({ action: 'rerun-qa', label: 'Re-run QA', confirm: true, hint: 'Writes a new QA brief and runs QA again.' });
    if (!paused) out.push({ action: 'pause', label: 'Pause', hint: 'The watcher leaves it alone until you resume.' });
    out.push({ action: 'sync', label: 'Sync', hint: 'Checks its PR on GitHub, Linear and its session (issue-miner reconcile), then shows its real stage.' });
    return out;
  }
  // "staging deploy of weroad/x, waiting since 10:38" from /api/issue's release block.
  function releaseLine(d) {
    const r = d?.release; if (!r) return '';
    const what = [r.stage, r.phase].filter(Boolean).join(' ') || 'release';
    const since = r.since ? `, waiting since ${new Date(r.since).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : '';
    return esc(`${what}${r.repo ? ` of ${r.repo}` : ''}${since}${r.tag ? ` (tag ${r.tag})` : ''}`);
  }
  const btns = (id) => (TOKEN ? actionsFor(id).map((a) => `<button type="button" class="act${a.primary ? ' primary' : ''}" data-act="${a.action}" data-id="${esc(id)}" data-confirm="${a.confirm ? 1 : ''}" title="${esc(a.hint)}">${esc(a.label)}</button>`).join('')
    + (isJob(id) ? '' : `<button type="button" class="act${snap[id]?.attn ? ' primary' : ''}" data-steer="${esc(id)}" title="Write a note for its agents, re-run or move it, or dismiss what it waits on.">Steer…</button>`) : '');
  const links = (d) => [d?.prUrl && `<a href="${esc(d.prUrl)}" target="_blank" rel="noopener">Open PR ↗</a>`, d?.url && `<a href="${esc(d.url)}" target="_blank" rel="noopener">Open issue ↗</a>`].filter(Boolean).join('');
  function toast(text, tone = '') {
    const el = document.createElement('div'); el.className = `toast ${tone}`; el.textContent = text;
    $('toasts').append(el); setTimeout(() => el.remove(), tone === 'bad' ? 9000 : 4500);
  }
  async function act(button) {
    const { act: action, id } = button.dataset;
    if (button.dataset.confirm && !button.dataset.armed) {
      button.dataset.armed = '1'; const was = button.textContent; button.textContent = `Sure? ${was}`; button.classList.add('armed');
      setTimeout(() => { if (button.isConnected) { delete button.dataset.armed; button.textContent = was; button.classList.remove('armed'); } }, 4000);
      return;
    }
    button.disabled = true; button.textContent = 'Working…';
    let ok = false;
    try {
      const r = await sendAction({ id, action });
      const body = await r.json().catch(() => ({}));
      const last = String(body.out ?? body.error ?? '').split('\n').filter(Boolean).pop() ?? '';
      toast(`${body.command ?? action}: ${body.ok ? 'done' : 'failed'}${last ? ` · ${last}` : ''}`, body.ok ? 'good' : 'bad');
      ok = Boolean(body.ok);
    } catch (err) { toast(`${action} failed: ${err.message}`, 'bad'); }
    await loadDetails(id);
    // Only after a sync that ran: a refused one checked nothing.
    if (action === 'sync' && ok) syncFromRecord(id);
    renderPanel(true); if (popFor?.id === id) refreshPop();
  }
  // After Sync: when the town's picture of an issue differs from its record (stage, "!", a
  // session), a sync event puts the record's on the map. Same picture: a toast says so.
  function syncFromRecord(id) {
    const d = details.get(id), s = snap[id];
    if (!d?.state || !s) return;
    const attn = d.attention ? d.attention.split(' — ')[0].slice(0, 90) : null;
    if (s.state === d.state && Boolean(s.attn) === Boolean(attn) && (Boolean(s.session) === Boolean(d.running) || d.running)) { toast(`${id} is in sync: ${d.state}`, 'good'); return; }
    ingest([{ t: new Date().toISOString(), id, k: 'sync', to: d.state, attn, running: Boolean(d.running) }]);
    toast(`${id} synced: now ${d.state}`, 'good');
  }
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]'); if (b) { ev.stopPropagation(); act(b); return; }
    const j = ev.target.closest('[data-jump]'); if (j) { selected = j.dataset.jump; renderPanel(true); openPop({ kind: 'issue', id: selected }, popAt); return; }
    const l = ev.target.closest('[data-log]'); if (l) showLog(l.dataset.log, l);
    if (ev.target.closest('[data-close]')) closePop();
  });
  // The open log (one at a time): shown in its card's box and read again every few seconds while
  // it stays open, so a running stage or QA can be followed. A card re-rendered (live updates)
  // gets the box back from openLog.
  const LOG_EVERY_MS = 4000;
  let openLog = null; // { id, qa, lines, timer }
  const logBox = (id) => [...document.querySelectorAll('pre.log')].find((b) => b.dataset.for === id) ?? null;
  function paintLog() {
    const box = openLog && logBox(openLog.id); if (!box) return;
    // Follow the end, unless the reader scrolled up to read.
    const atEnd = box.hidden || box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    box.hidden = false;
    box.dataset.kind = openLog.qa ? 'qa' : 'stage';
    box.textContent = openLog.lines == null ? 'Loading…' : (openLog.lines.join('\n').trim() || (openLog.qa ? 'No QA log yet.' : 'No log yet.'));
    if (atEnd) box.scrollTop = box.scrollHeight;
  }
  async function readLog() {
    const o = openLog; if (!o) return;
    if (!logBox(o.id)) { closeLog(); return; } // its card is gone (another issue picked, popup closed)
    try {
      const r = await (await fetch(`api/log/${encodeURIComponent(o.id)}${o.qa ? '?qa=1' : ''}`, { cache: 'no-store' })).json();
      if (openLog !== o) return;
      o.lines = (r.lines ?? []).slice(o.qa ? -400 : -60);
    } catch (err) {
      if (openLog !== o) return;
      o.lines = [`log unavailable: ${err.message}`];
    }
    paintLog();
  }
  function closeLog() {
    if (!openLog) return;
    clearInterval(openLog.timer);
    const box = logBox(openLog.id); if (box) box.hidden = true;
    openLog = null;
  }
  function showLog(id, el) {
    const qa = el.hasAttribute('data-logqa');
    // The same link again closes it; the other link of the card switches to that log.
    if (openLog && openLog.id === id && openLog.qa === qa) { closeLog(); return; }
    closeLog();
    openLog = { id, qa, lines: null, timer: setInterval(() => { if (!document.hidden) readLog(); }, LOG_EVERY_MS) };
    paintLog();
    readLog();
  }


  // ---- steer: your note to the agents, moving an issue between stages, dismissing ----------
  const drafts = new Map(); // id -> unsent note
  let steerFor = null, steerKey = '';
  // What "then" defaults to: run the stage again, or the stage that acts on a note from where it waits.
  function suggestThen(d) {
    if (d.running) return 'save';
    if (d.agentStage) return 'rerun';
    if (d.state === 'awaiting-approval') return 'planning';
    if (d.state === 'release-failed') return 'release-fixing';
    if (d.prUrl && !/^(merged|released|closed|done)$/.test(d.state)) return 'pr-fixing';
    if (/^(failed|on-hold|aborted)$/.test(d.state)) return 'coding';
    return 'save';
  }
  const when = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  function renderSteer(force = false) {
    const box = $('steer'), d = selected ? details.get(selected) : null;
    if (!TOKEN || !d || d.job) { box.hidden = true; return; }
    const key = JSON.stringify([selected, d.state, Boolean(d.running), d.attention, d.notes?.length, d.paused]);
    if (!force && key === steerKey) return;
    // Rebuilding the selects under an open one would reset what you are picking.
    if (!force && steerFor === selected && document.activeElement?.tagName === 'SELECT' && box.contains(document.activeElement)) return;
    steerKey = key;
    if (steerFor !== selected) { $('steer-text').value = drafts.get(selected) ?? ''; steerFor = selected; }
    box.hidden = false;
    $('steer-id').textContent = selected;
    const why = $('steer-why');
    why.className = `hint${d.attention ? ' warn' : ''}`;
    why.textContent = d.running ? `A ${d.running.stage ?? ''} session is running: your note reaches the next session of this issue. Moving it waits until this one ends.`
      : d.attention ? `Needs you: ${d.attention}`
      : `In ${d.state}. Your note goes into every later session of this issue; the newest note wins.`;
    const opt = (v, l) => `<option value="${esc(v)}">${esc(l)}</option>`;
    const agent = new Set(d.agentStates ?? []);
    const then = ['<option value="save">Just save it (the next session reads it)</option>'];
    if (!d.running) {
      if (d.agentStage) then.push(opt('rerun', `Re-run ${d.state} now`));
      then.push(`<optgroup label="Move to and start">${[...agent].filter((s) => s !== d.state).map((s) => opt(s, `Move to ${s} and start it`)).join('')}</optgroup>`);
      then.push(`<optgroup label="Move to (no agent)">${(d.states ?? []).filter((s) => !agent.has(s) && s !== d.state).map((s) => opt(s, `Move to ${s}`)).join('')}</optgroup>`);
    }
    const sel = $('steer-then'); sel.innerHTML = then.join(''); sel.value = suggestThen(d); if (!sel.value) sel.value = 'save';
    $('move-to').innerHTML = '<option value="">Pick a stage…</option>' + (d.states ?? []).filter((s) => s !== d.state).map((s) => opt(s, agent.has(s) ? `${s} (an agent starts it)` : s)).join('');
    $('move-to').disabled = $('move-go').disabled = Boolean(d.running);
    $('dismiss').hidden = !d.attention;
    $('steer-notes').innerHTML = (d.notes ?? []).slice().reverse().map((n) => `<li><time>${esc(when(n.at))}</time>${n.state ? `<span class="chip idle">${esc(n.state)}</span> ` : ''}${esc(n.text)}</li>`).join('');
  }
  async function postAction(id, action, extra = {}) {
    try {
      const r = await sendAction({ id, action, ...extra });
      const body = await r.json().catch(() => ({}));
      const last = String(body.out ?? body.error ?? '').split('\n').filter(Boolean).pop() ?? '';
      toast(`${action}: ${body.ok ? 'done' : 'failed'}${last ? ` · ${last}` : ''}`, body.ok ? 'good' : 'bad');
      return Boolean(body.ok);
    } catch (err) { toast(`${action} failed: ${err.message}`, 'bad'); return false; }
  }
  async function afterSteer(id) { await loadDetails(id); renderPanel(true); renderSteer(true); if (popFor?.id === id) refreshPop(); }
  // A second click within 4 s confirms (moves that skip stages, dismissing).
  function armed(btn) {
    if (btn.dataset.armed) return true;
    btn.dataset.armed = '1'; const was = btn.textContent; btn.textContent = `Sure? ${was}`; btn.classList.add('armed');
    setTimeout(() => { delete btn.dataset.armed; btn.textContent = was; btn.classList.remove('armed'); }, 4000);
    return false;
  }
  $('steer-text').addEventListener('input', (ev) => { if (steerFor) drafts.set(steerFor, ev.target.value); });
  $('steer-text').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('steer-send').click(); });
  $('steer-send').addEventListener('click', async (ev) => {
    const id = steerFor, text = $('steer-text').value.trim(), then = $('steer-then').value;
    if (!id) return;
    if (!text) { toast('Write a note first.', 'bad'); $('steer-text').focus(); return; }
    const btn = ev.currentTarget; btn.disabled = true; btn.textContent = 'Sending…';
    const ok = await postAction(id, 'steer', { text, then });
    btn.disabled = false; btn.textContent = 'Send';
    if (ok) { drafts.delete(id); $('steer-text').value = ''; }
    await afterSteer(id);
  });
  $('move-go').addEventListener('click', async (ev) => {
    const id = steerFor, state = $('move-to').value;
    if (!id || !state) { toast('Pick a stage first.', 'bad'); return; }
    if (!armed(ev.currentTarget)) return;
    await postAction(id, 'move', { state }); await afterSteer(id);
  });
  $('dismiss').addEventListener('click', async (ev) => {
    const id = steerFor; if (!id || !armed(ev.currentTarget)) return;
    await postAction(id, 'dismiss'); await afterSteer(id);
  });
  // "Steer" buttons elsewhere (card, needs-you list): pick the issue and jump to the box.
  document.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-steer]'); if (!b) return;
    ev.stopPropagation(); closePop();
    selected = b.dataset.steer; renderPanel(true);
    await loadDetails(selected); renderSteer(true);
    $('steer').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    $('steer-text').focus({ preventScroll: true });
  });

  // ---- the card a click opens ---------------------------------------------------------------
  const pop = $('pop');
  let popFor = null, popAt = { x: 0, y: 0 };
  function closePop() { pop.hidden = true; popFor = null; }
  async function openPop(what, at) {
    popFor = what; popAt = at;
    refreshPop();
    if (what.kind === 'issue') { await loadDetails(what.id); if (popFor === what) refreshPop(); }
  }
  function refreshPop() {
    const w = popFor; if (!w) return;
    let html = '';
    if (w.kind === 'issue') {
      const s = snap[w.id] ?? {}, d = details.get(w.id), r = roomFor(s);
      html = `<h3><span class="dot" style="background:var(--i${(colorIndex[w.id] ?? 0) + 1})"></span>${esc(nm(w.id))} ${s.seen ? stateChip(s) : ''}</h3>
        ${TITLES[w.id] ? `<p class="title">${esc(TITLES[w.id])}</p>` : ''}
        <p class="muted">${r ? esc(r.name) : 'Hallway'}${s.session ? ` · with ${esc(agentInfo(s.session.agent).label)} for ${Math.round((curT - s.session.at) / 60000)} min` : ''}${(d?.paused ?? s.paused) ? ' · paused' : ''}</p>
        ${s.attn ? `<p class="warn">${needsYou(s) ? 'Needs you' : 'Note'}: ${esc(d?.attention ?? s.attn)}</p>` : ''}
        ${releaseLine(d) ? `<p>Release: ${releaseLine(d)}</p>` : ''}
        ${d?.qa ? `<p class="muted">Last QA: ${esc(d.qa.verdict)}</p>` : ''}
        ${d?.awaitingSlot && !d?.running ? `<p class="muted">Waits for a free session slot; watch starts ${esc(d.state)} then.</p>` : ''}
        <div class="links">${links(d)}<a href="#" data-log="${esc(w.id)}" onclick="return false">Latest log</a>${d?.qaLog ? `<a href="#" data-log="${esc(w.id)}" data-logqa onclick="return false">QA log</a>` : ''}</div>
        ${TOKEN ? `<div class="acts">${btns(w.id)}</div>` : ''}
        <pre class="log" data-for="${esc(w.id)}" hidden></pre>`;
    } else if (w.kind === 'agent') {
      const mins = w.at ? Math.round((curT - w.at) / 60000) : 0;
      html = `<h3><span class="cap" style="background:var(${agentInfo(w.agent).tok})"></span>${esc(agentInfo(w.agent).long)}</h3>
        <p class="muted">${w.id ? `Working on ${esc(w.id)} for ${mins} min${TITLES[w.id] ? `: ${esc(TITLES[w.id].slice(0, 80))}` : ''}` : 'Heading back to the lounge.'}</p>
        ${w.id ? `<div class="acts"><button type="button" class="act primary" data-jump="${esc(w.id)}">Show ${esc(w.id)}</button></div>` : ''}`;
    } else {
      const ids = inRoom(w.room);
      html = `<h3><span class="cap" style="background:var(--r-${w.room.key})"></span>${esc(w.room.name)}</h3>
        <p class="muted">${ROOM_ABOUT[w.room.key]}</p>
        ${w.room.key === 'launch' && padRels().length ? `<ul class="rellist">${padRels().slice(0, 4).map((g) => releaseHtml(g, 4)).join('')}</ul>${padRels().length > 4 ? `<p class="muted">${padRels().length - 4} more in the Releases panel.</p>` : ''}`
          : w.room.key === 'lounge' ? `<p>${idleAgents().map((a) => esc(agentInfo(a).label)).join(', ') || 'Nobody free right now.'}</p>`
          : ids.length ? `<ul class="roomlist">${ids.map((id) => `<li><button type="button" class="linkish" data-jump="${esc(id)}">${esc(nm(id))}</button> ${stateChip(snap[id])} <span class="muted">${esc((TITLES[id] ?? '').slice(0, 48))}</span></li>`).join('')}</ul>` : '<p class="muted">Empty right now.</p>'}`;
    }
    pop.innerHTML = `<button type="button" class="x" data-close aria-label="Close">×</button>${html}`;
    pop.hidden = false;
    paintLog();
    const vw = pop.parentElement.clientWidth, vh = pop.parentElement.clientHeight;
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    pop.style.left = `${Math.max(8, Math.min(vw - pw - 8, popAt.x + 16))}px`;
    pop.style.top = `${Math.max(8, Math.min(vh - ph - 8, popAt.y - 20))}px`;
  }
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });

  // ---- summary: the numbers beside the office ------------------------------------------------
  let period = 'today';
  const money = (v) => (v == null ? '–' : `$${v < 10 ? v.toFixed(2) : Math.round(v).toLocaleString()}`);
  const mins = (m) => (m == null ? '–' : m < 60 ? `${m}m` : `${(m / 60).toFixed(1)}h`);
  async function loadSummary() {
    try { const r = await fetch('api/summary', { cache: 'no-store' }); if (r.ok) { SUMMARY = await r.json(); renderSummary(); } } catch { /* next time */ }
  }
  function kpi(id, val, sub, cls = '') {
    const el = $(id); el.querySelector('.k-val').textContent = val; el.querySelector('.k-sub').textContent = sub;
    el.classList.toggle('alert', cls === 'alert'); el.classList.toggle('stop', cls === 'stop');
  }
  function usageRow(id, w, lim, t) {
    const row = $(id), fill = row.querySelector('.u-fill');
    row.querySelector('.u-limit').style.left = `${lim}%`;
    if (!w) { fill.style.width = '0'; row.querySelector('.u-txt').textContent = 'no data'; return; }
    fill.style.width = `${Math.min(100, w.pct)}%`;
    fill.className = `u-fill${w.pct >= lim ? ' red' : w.pct >= lim - 20 ? ' yellow' : ''}`;
    row.querySelector('.u-txt').textContent = `${w.pct}%${w.resetsAt ? ` · ↻ ${untilShort(w.resetsAt - t)}` : ''}`;
  }
  function renderSummary() {
    const S = SUMMARY; if (!S) return;
    const t = Date.now(), d = S.today, w = S.week;
    const n = S.needsYou.length;
    kpi('k-need', String(n), n ? S.needsYou.slice(0, 3).map((x) => x.id).join(', ') + (n > 3 ? '…' : '') : 'nothing waits on you', n ? 'alert' : '');
    kpi('k-work', `${S.slots.active}/${S.slots.max ?? '?'}`, S.gate ? 'launches on hold (usage limit)' : S.slots.waiting ? `${S.slots.waiting} waiting for a slot` : 'session slots in use', S.gate ? 'stop' : '');
    kpi('k-flight', String(S.inFlight), [`${S.prsOpen} PRs open`, S.releasing && `${S.releasing} releasing`, S.paused && `${S.paused} paused`].filter(Boolean).join(' · '));
    kpi('k-ship', String(d.merged), `${d.released} released · ${d.prsOpened} PRs opened · 7d: ${w.merged} merged`);
    kpi('k-cost', money(d.cost), `${d.sessions} sessions · 7d ${money(w.cost)}`);
    $('k-cost').title = 'Local sessions (total_cost_usd in their logs). Runs of remote agents (e.g. Paperclip) have no local cost.';
    usageRow('u5', S.usage?.fiveHour, S.limits.fiveHour, t);
    usageRow('u7', S.usage?.sevenDay, S.limits.sevenDay, t);
    $('k-usage').classList.toggle('stop', Boolean(S.gate));
    const note = $('u-note');
    note.className = `k-sub${S.gate ? ' stop' : ''}`;
    note.textContent = !S.usage ? 'No usage seen yet (from session logs or claude-statusbar).'
      : S.gate ? `Limit reached: agents are on a break${S.gate.resumesAt ? ` until ${hhmm(S.gate.resumesAt)} (${countdown(S.gate.resumesAt - t)})` : ''}.`
      : `New launches hold at ${S.limits.fiveHour}% (5h) / ${S.limits.sevenDay}% (7d) · as of ${hhmm(S.usage.at)}`;
    $('needlist').innerHTML = n ? S.needsYou.map((x) => `<li><span class="nid">${esc(x.id)} <span class="chip" style="--chip:var(--r-${(roomOfState(x.state) ?? ROOM.you).key})">${esc(x.state)}</span></span>
        <span class="nacts"><button type="button" class="act primary" data-steer="${esc(x.id)}">Steer…</button><button type="button" class="act" data-jump="${esc(x.id)}">Open</button></span>
        <span class="nnote">${esc(x.note)}</span><span class="ntitle">${esc(x.title)}</span></li>`).join('')
      : '<li class="empty">Nothing waits on you.</li>';
    const per = S[period], rows = per.stages.filter((r) => r.sessions || r.cost), top = Math.max(0.01, ...rows.map((r) => r.cost));
    $('stages').querySelector('tbody').innerHTML = rows.length ? rows.map((r) => `<tr><td>${esc(r.stage)}</td><td>${r.sessions || '–'}</td>
        <td class="barcell"><span class="bar" style="width:${Math.round((r.cost / top) * 100)}%"></span><span>${r.cost ? money(r.cost) : '–'}</span></td><td>${mins(r.medianMin)}</td></tr>`).join('')
      : '<tr><td colspan="4" class="empty">No sessions yet.</td></tr>';
    $('stagenote').textContent = `${period === 'today' ? 'Today' : 'Last 7 days'}: ${per.sessions} sessions, ${money(per.cost)}${per.costPending ? ` (${per.costPending} still running or without a cost)` : ''}. Median time = how long issues stay in that stage.`;
  }
  document.querySelector('.seg').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-period]'); if (!b) return;
    period = b.dataset.period;
    document.querySelectorAll('.seg [data-period]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    renderSummary();
  });
  $('k-need').addEventListener('click', () => $('needs').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' }));
  loadSummary();
  setInterval(loadSummary, 30_000);

  // ---- releases: what ships with each live release --------------------------------------------
  let RELEASES = null;
  async function loadReleases() {
    try { const r = await fetch('api/releases', { cache: 'no-store' }); if (r.ok) RELEASES = (await r.json()).releases ?? []; } catch { /* keep the last list */ }
    renderReleases();
    if (popFor?.kind === 'room' && popFor.room.key === 'launch') refreshPop();
  }
  const STAGE_MARK = { done: '✓', deploying: '…', watching: '◉', deployed: '↑', waiting: '○', failed: '✗', todo: '' };
  const relStatus = { failed: 'failed', deploying: 'deploying', watching: 'watching', deployed: 'deployed, not checked', waiting: 'waiting for the release', todo: 'queued', unchecked: 'shipped, not checked', live: 'in production, not followed', shipped: 'shipped' };
  const STAGE_SAYS = { done: 'deployed and checked', deploying: 'deploying', watching: 'deployed, issue-miner checking it', deployed: 'deployed (GitHub), issue-miner has not checked it', waiting: 'waiting for the release', failed: 'failed', todo: 'not yet' };
  const ago = (iso) => { const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)); return m < 60 ? `${m} min` : m < 1440 ? `${(m / 60).toFixed(m < 600 ? 1 : 0)} h` : `${Math.round(m / 1440)} d`; };
  const stageChip = (s) => {
    const tip = `${s.name}: ${STAGE_SAYS[s.status] ?? s.status}${s.deployed ? ` · deployed ${hhmm(Date.parse(s.deployed.at))}` : ''}`;
    const inner = `${esc(s.name)} ${STAGE_MARK[s.status] ?? ''}${s.deployed && s.status !== 'done' ? ` <span class="rwhen">${hhmm(Date.parse(s.deployed.at))}</span>` : ''}`;
    return s.deployed?.url ? `<a class="rstage ${s.status}" href="${esc(s.deployed.url)}" target="_blank" rel="noopener" title="${esc(tip)}">${inner}</a>` : `<span class="rstage ${s.status}" title="${esc(tip)}">${inner}</span>`;
  };
  function releaseHtml(g, open = 6) {
    const pr = (p) => `<li class="${p.issue ? 'ours' : ''}"><a href="${esc(p.url)}" target="_blank" rel="noopener">#${p.number}</a>${p.issue ? `<button type="button" class="linkish" data-jump="${esc(p.issue)}">${esc(p.issue)}</button>` : ''}<span class="pt" title="${esc(p.title)}">${esc(p.issue ? (TITLES[p.issue] ?? p.title) : p.title)}</span></li>`;
    const prs = [...g.prs].sort((a, b) => Boolean(b.issue) - Boolean(a.issue));
    const head = prs.slice(0, open), rest = prs.slice(open);
    return `<li class="rel"><div class="rhead">${g.url ? `<a class="rtag" href="${esc(g.url)}" target="_blank" rel="noopener">${esc(g.tag ?? g.title)}</a>` : `<span class="rtag">${esc(g.title)}</span>`}
        <span class="rrepo">${esc(g.repo)}${g.kind === 'next' ? ' · not cut yet' : ''}</span>
        <span class="chip${g.unwatched ? ' need' : ''}" style="--chip:var(--r-launch)">${g.unwatched ? 'not watched' : esc(relStatus[g.status] ?? g.status)}${g.superseded ? ` · superseded by ${esc(g.superseded.by)}` : ''}</span></div>
      <div class="rstages">${g.stages.map((s, i) => `${i ? '<span aria-hidden="true">→</span>' : ''}${stageChip(s)}`).join('')}</div>
      ${g.unwatched ? `<p class="runwatched">Not watched: ${g.unwatched.issues.map(esc).join(', ')} ${g.unwatched.issues.length === 1 ? 'has' : 'have'} a release check overdue by ${ago(g.unwatched.since)}. No watch follows ${g.unwatched.issues.length === 1 ? 'it' : 'them'}.</p>` : ''}
      ${relActs(g)}
      <ul class="rprs">${head.map(pr).join('')}</ul>
      ${rest.length ? `<details><summary>${rest.length} more PR${rest.length === 1 ? '' : 's'}</summary><ul class="rprs">${rest.map(pr).join('')}</ul></details>` : ''}</li>`;
  }
  // A release's buttons (with a token): run a check of its deploy now, look for its deploys/tag,
  // mark it released by hand (asks twice), hide a shipped-but-unchecked one.
  function relActs(g) {
    if (!TOKEN) return '';
    const ids = (a) => esc((a ?? []).join(' '));
    const urgent = g.unwatched || ['deployed', 'unchecked'].includes(g.status);
    const startIt = g.status === 'live';
    const b = [];
    if (g.checkable?.length) b.push(`<button type="button" class="act${urgent ? ' primary' : ''}" data-relact="release-check" data-ids="${ids(g.checkable)}" title="issue-miner release-check ${ids(g.checkable)}: a check of the deploy (logs, errors) now, whatever the schedule">Check now</button>`);
    if (g.pollable?.length) b.push(`<button type="button" class="act${startIt ? ' primary' : ''}" data-relact="release-poll" data-ids="${ids(g.pollable)}" title="issue-miner release-poll ${ids(g.pollable)}: look for the release tag and the deploys now (and start following an issue no one follows), and run a check that is due">Look for deploys</button>`);
    if (g.releasable?.length) b.push(`<button type="button" class="act" data-relact="mark-released" data-confirm="Sure? Mark released" data-ids="${ids(g.releasable)}" title="Stop following it: you checked it yourself (issue-miner advance <ID> released)">Mark released</button>`);
    if (['unchecked', 'live'].includes(g.status)) b.push(`<button type="button" class="act" data-relhide="${esc(g.key)}" title="Hide this release here (this browser only)">Hide</button>`);
    return b.length ? `<div class="racts">${b.join('')}</div>` : '';
  }
  // Releases shipped and checked leave the pad; shipped unchecked ones stay until checked or hidden.
  const HIDDEN_KEY = 'town.hiddenReleases';
  // Superseded ones (a newer release of the repo is in production) fold under a line; Show opens them.
  let showSuperseded = false;
  const padRels = () => (RELEASES ?? []).filter((g) => g.status !== 'shipped' && !hiddenRels().has(g.key) && (showSuperseded || !g.superseded));
  const hiddenRels = () => { try { return new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]')); } catch { return new Set(); } };
  function renderReleases() {
    const el = $('rellist'); if (!el) return;
    if (RELEASES == null) { el.innerHTML = '<li class="empty">Loading…</li>'; return; }
    const hidden = hiddenRels();
    const shown = padRels();
    const superseded = RELEASES.filter((g) => g.superseded && g.status !== 'shipped' && !hidden.has(g.key));
    const gone = RELEASES.length - shown.length - (showSuperseded ? 0 : superseded.length);
    const sup = superseded.length
      ? `<li class="relhidden">${superseded.length} older release${superseded.length > 1 ? 's' : ''} not checked, superseded by a newer one in production (${esc(superseded.map((g) => g.tag).join(', '))}). <button type="button" class="linkish" data-relsup>${showSuperseded ? 'Fold them' : 'Show them'}</button></li>` : '';
    el.innerHTML = (shown.map((g) => releaseHtml(g)).join('') || '<li class="empty">Nothing on its way: every release is shipped and checked.</li>')
      + sup
      + (gone ? `<li class="relhidden">${gone} shipped and checked${hidden.size ? ' or hidden' : ''} not shown.${hidden.size ? ' <button type="button" class="linkish" data-relunhide>Show hidden</button>' : ''}</li>` : '');
    const going = shown.filter((g) => !['unchecked', 'live'].includes(g.status));
    const c = $('relcount'); if (c) c.textContent = going.length ? `${going.length} on the way` : '';
    const alert = shown.filter((g) => g.unwatched || ['failed', 'unchecked', 'deployed', 'live'].includes(g.status));
    const k = $('k-rel');
    if (k) {
      k.querySelector('.k-val').textContent = String(going.length);
      k.querySelector('.k-sub').textContent = alert.length ? `${alert.length} to check: ${alert.map((g) => g.tag ?? g.title).slice(0, 3).join(', ')}` : going.length ? 'all followed' : 'nothing on its way';
      k.classList.toggle('alert', alert.length > 0);
    }
  }
  // Release buttons: run the action for each issue of the release, then read the pad again (the
  // server answers with its last copy while it refreshes, hence the second read).
  document.addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-relsup]')) { showSuperseded = !showSuperseded; renderReleases(); return; }
    const unhide = ev.target.closest('[data-relunhide]');
    if (unhide) { try { localStorage.removeItem(HIDDEN_KEY); } catch { /* private mode */ } renderReleases(); return; }
    const hide = ev.target.closest('[data-relhide]');
    if (hide) { const h = hiddenRels(); h.add(hide.dataset.relhide); try { localStorage.setItem(HIDDEN_KEY, JSON.stringify([...h])); } catch { /* private mode */ } renderReleases(); return; }
    const b = ev.target.closest('[data-relact]'); if (!b || b.disabled) return;
    ev.stopPropagation();
    if (b.dataset.confirm && !b.classList.contains('armed')) {
      b.classList.add('armed'); const was = b.textContent; b.textContent = b.dataset.confirm;
      setTimeout(() => { if (b.isConnected && b.classList.contains('armed')) { b.classList.remove('armed'); b.textContent = was; } }, 4000);
      return;
    }
    b.disabled = true; b.classList.remove('armed'); b.textContent = `${b.textContent.replace(/^Sure\? /, '')}…`;
    for (const id of b.dataset.ids.split(' ').filter(Boolean)) await postAction(id, b.dataset.relact);
    await loadReleases(); setTimeout(loadReleases, 25_000);
  });
  // Monitor / Stats tabs (deep link: #stats). The office canvas re-fits when it shows again.
  const TABS = ['monitor', 'stats'];
  async function loadErrors() {
    let data;
    try { data = await (await fetch('api/errors', { cache: 'no-store' })).json(); } catch { $('errs').innerHTML = '<li class="empty">Could not load the errors.</li>'; return; }
    const g = data.groups ?? [];
    $('errcount').textContent = g.length ? `${g.length} kind${g.length > 1 ? 's' : ''}` : '';
    $('errs').innerHTML = g.length ? g.map((x) => `<li><div><span class="n">${x.count}×</span><span class="sig">${esc(x.sig)}</span></div>
      <div class="meta">${esc(x.sources.join(', '))} · last ${esc(when(x.last))}${x.count > 1 ? ` · first ${esc(when(x.first))}` : ''}${x.ids.length ? ` · ${x.ids.map((id) => esc(nm(id))).join(', ')}` : ''}</div></li>`).join('')
      : '<li class="empty">No errors in the last 7 days.</li>';
  }
  function showTab(name, focus) {
    if (!TABS.includes(name)) name = 'monitor';
    for (const t of TABS) {
      const tab = $(`tab-${t}`), on = t === name;
      tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
      $(`view-${t}`).hidden = !on;
      if (on && focus) tab.focus();
    }
    if (name === 'monitor') dispatchEvent(new Event('resize'));
    if (name === 'stats') loadErrors();
    if (location.hash.slice(1) !== name) history.replaceState(null, '', name === 'monitor' ? location.pathname + location.search : `#${name}`);
  }
  for (const t of TABS) $(`tab-${t}`).addEventListener('click', () => showTab(t));
  $('tab-monitor').parentElement.addEventListener('keydown', (ev) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
    const cur = TABS.findIndex((t) => $(`tab-${t}`).getAttribute('aria-selected') === 'true');
    const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? TABS.length - 1 : (cur + (ev.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
    ev.preventDefault(); showTab(TABS[next], true);
  });
  addEventListener('hashchange', () => showTab(location.hash.slice(1)));
  showTab(location.hash.slice(1));
  $('k-rel').addEventListener('click', () => $('releases').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' }));
  loadReleases();
  setInterval(loadReleases, 60_000);
  setInterval(renderSummary, 1000); // countdowns
  let summarySoon = null;
  const refreshSummarySoon = () => { clearTimeout(summarySoon); summarySoon = setTimeout(loadSummary, 2000); };

  // ---- loop --------------------------------------------------------------------------------
  readTokens();
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', readTokens);
  new MutationObserver(readTokens).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  fit(); addEventListener('resize', () => { fit(); clampCam(); });

  // New events from the server, as they are written.
  function ingest(evs) {
    let rebuild = false;
    for (const e of evs) {
      e.ms = Date.parse(e.t);
      addIssue(e.id);
      if (e.agent && !AGENTS[e.agent]) { meetAgent(e.agent); renderLegend(); }
      details.delete(e.id);
      refreshSummarySoon();
      let i = EVENTS.length; while (i > 0 && EVENTS[i - 1].ms > e.ms) i--;
      EVENTS.splice(i, 0, e);
      if (i < ptr) rebuild = true;
      if (selected == null) selected = e.id;
    }
    if (rebuild) { const t = curT; snap = blank(); ptr = 0; curT = T0; seek(t, false); }
  }
  const stream = new EventSource('api/stream');
  stream.onmessage = (m) => { try { ingest(JSON.parse(m.data)); } catch { /* ignore a bad frame */ } };
  stream.onerror = () => { if (live) { modeEl.textContent = 'Reconnecting…'; modeEl.className = 'badge off'; } };
  stream.onopen = () => { if (live) setLive(true); };
  setLive(true);

  let last = performance.now(), panelTick = 0;
  function frame(t) {
    const dt = Math.min(0.1, (t - last) / 1000); last = t;
    T1 = Math.max(T1, Date.now());
    if (live) seek(Date.now(), true);
    else if (playing) { const nt = Math.min(T1, curT + dt * speed * 1000); seek(nt, true); if (nt >= T1 - 1000) setLive(true); }
    syncSprites(); tick(dt); draw();
    panelTick += dt; if (panelTick > 0.25) { panelTick = 0; renderPanel(false); }
    requestAnimationFrame(frame);
  }
  draw();
  requestAnimationFrame(frame);
})();
