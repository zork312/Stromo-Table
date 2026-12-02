/* Stromo Table web app (stromoverse.com/magic/table/app/).
 * A port of the Android app (A:\Dev\StromoTable\app): same data model, ids, game engine, Elo and merge rules,
 * so a game is the same JSON on both. Offline-first: everything lives in this browser's localStorage;
 * the service worker (sw.js) keeps the app and the art cached so it works with no signal at the table.
 */
'use strict';

// ------------------------------------------------------------------ constants
const MANA = 'WUBRGC';
const COUNTERS = [['tax', 'Commander tax', 'Tax'], ['energy', 'Energy', 'En'], ['exp', 'Experience', 'Exp'],
  ['rad', 'Rad', 'Rad'], ['ticket', 'Tickets', 'Tix'], ['acorn', 'Acorns', 'Ac']];
const WIN_METHODS = ['Combat', 'Commander damage', 'Poison', 'Combo / alt win', 'Mill', 'Concede', 'Draw'];
const SITE_DECKS = '/forge/rankings/decks.json';
const DATA = 'data/';
const START_ELO = 1500, K = 32;
const MANA_COLOR = { W: '#F8F1D8', U: '#6FB7F0', B: '#8C7C99', R: '#F07B5F', G: '#6CCB8A', C: '#C9C2D6' };

// ------------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => Date.now();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
  const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
}));
const normTitle = s => s.trim().toLowerCase().replace(/\s+/g, ' ');
const slug = s => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const deckId = (owner, title) => `${owner}/${normTitle(title)}`;
const archidekt = url => (/archidekt\.com\/decks\/(\d+)/.exec(url || '') || [])[1] || null;
const signed = d => d > 0 ? `+${d}` : `${d}`;
const rint = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pad2 = n => String(n).padStart(2, '0');
const clock = t => { const d = new Date(t); return `${d.getHours()}:${pad2(d.getMinutes())}`; };
const duration = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const dateStr = t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.style.pointerEvents = ''; t.classList.add('show');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ storage (one key per game, so a save only writes that game)
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { toast('Could not save on this device (storage full or blocked).'); return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { } },
};
const KEY = { lib: 'st.library', meta: 'st.meta', gameIds: 'st.games', game: id => 'st.g.' + id };

const S = {
  library: { players: [], decks: [], updatedAt: 0, source: '' },
  games: {},            // id -> game
  meta: {},             // device, settings, seedAt
  screen: 'home', params: {},
  liveId: null,
  setupSeats: [],       // [{p, d}]
  setupLife: 40,
  tableGuide: false,
  installEvt: null,
};

function loadAll() {
  S.meta = LS.get(KEY.meta, {});
  if (!S.meta.device) { S.meta.device = 'web-' + uuid().slice(0, 8); LS.set(KEY.meta, S.meta); }
  S.library = LS.get(KEY.lib, S.library);
  for (const id of LS.get(KEY.gameIds, [])) { const g = LS.get(KEY.game(id)); if (g) S.games[id] = g; }
  const live = Object.values(S.games).filter(g => !g.endedAt).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  S.liveId = live ? live.id : null;
}
function saveLibrary() { LS.set(KEY.lib, S.library); }
function putGame(g) {
  S.games[g.id] = g;
  LS.set(KEY.game(g.id), g);
  const ids = Object.keys(S.games); if (ids.length !== (putGame.n || 0)) { LS.set(KEY.gameIds, ids); putGame.n = ids.length; }
}
function saveMeta() { LS.set(KEY.meta, S.meta); }

// ------------------------------------------------------------------ library lookups
const player = id => S.library.players.find(p => p.id === id);
const deck = id => id ? S.library.decks.find(d => d.id === id) : null;
const pname = id => player(id)?.name ?? id;
function decksOf(pid) {
  const owners = new Set([pid, player(pid)?.sharesWith].filter(Boolean));
  return S.library.decks.filter(d => owners.has(ownerOf(d)) && !d.retired);
}
const pic = name => name ? DATA + 'p/' + name : null;
const artUrl = (p, state) => p?.art ? `${DATA}p/${p.art}_${state}.webp` : null;

// ------------------------------------------------------------------ sync / merge (port of Sync.kt)
function mergeLibrary(old, incoming, t) {
  const ps = { added: 0, updated: 0, unchanged: 0, dup: 0 }, ds = { added: 0, updated: 0, unchanged: 0, retired: 0, dup: 0, renamed: 0 };
  const players = new Map(old.players.map(p => [p.id, p])); const seenP = new Set();
  for (const p of incoming.players) {
    if (seenP.has(p.id)) { ps.dup++; continue; } seenP.add(p.id);
    const cur = players.get(p.id);
    const next = { ...p, portrait: p.portrait ?? cur?.portrait ?? null, art: p.art ?? cur?.art ?? null, face: p.face ?? cur?.face ?? null,
      sharesWith: p.sharesWith ?? cur?.sharesWith ?? null, local: false };
    if (!cur) { players.set(p.id, next); ps.added++; }
    else if (JSON.stringify(cur) === JSON.stringify(next)) ps.unchanged++;
    else { players.set(p.id, next); ps.updated++; }
  }
  const decks = new Map(old.decks.map(d => [d.id, d]));
  const group = (list) => { const m = new Map(); for (const d of list) if (d.archidekt) { (m.get(d.archidekt) || m.set(d.archidekt, []).get(d.archidekt)).push(d); } return m; };
  const oldByArch = group(old.decks.filter(d => !d.local)), inByArch = group(incoming.decks);
  const seenD = new Set(), touched = new Set();
  for (const d of incoming.decks) {
    if (seenD.has(d.id)) { ds.dup++; continue; } seenD.add(d.id);
    let target = d.id;
    if (!decks.has(d.id) && d.archidekt) {
      const a = oldByArch.get(d.archidekt), b = inByArch.get(d.archidekt);
      if (a && a.length === 1 && b && b.length === 1 && !seenD.has(a[0].id)) { target = a[0].id; ds.renamed++; }
    }
    if (target !== d.id) { if (seenD.has(target)) { ds.dup++; continue; } seenD.add(target); }
    touched.add(target);
    const cur = decks.get(target), next = { ...d, id: target, local: false };
    if (!cur) { decks.set(target, next); ds.added++; }
    else if (JSON.stringify(cur) === JSON.stringify(next)) ds.unchanged++;
    else { decks.set(target, next); if (target === d.id) ds.updated++; }
  }
  if (incoming.decks.length) for (const d of decks.values()) if (!d.local && !d.retired && !touched.has(d.id)) { decks.set(d.id, { ...d, retired: true }); ds.retired++; }
  return { lib: { players: [...players.values()], decks: [...decks.values()], updatedAt: t, source: incoming.source }, ps, ds };
}

function libraryFromSiteDecks(json, t) {
  const decks = [], owners = new Map();
  for (const v of Object.values(json)) {
    if (!v || !v.o || !v.t) continue;
    const oid = slug(v.o); if (!owners.has(oid)) owners.set(oid, v.o);
    const g = v.g || 0, w = v.w || 0;
    decks.push({ id: deckId(oid, v.t), title: v.t, owner: oid, commanders: v.cmd || [], colors: v.ci || '',
      forgeElo: v.elo == null ? null : Math.round(v.elo), forgeGames: g, forgeWinPct: g > 0 ? w * 100 / g : null,
      bracket: v.bracket ?? null, archidekt: archidekt(v.src), retired: !!v.old, local: false });
  }
  return { players: [...owners].map(([id, name]) => ({ id, name, portrait: null, local: false, art: null, face: null, sharesWith: null })), decks, updatedAt: t, source: 'stromoverse.com' };
}

/** Deck records use "owner" in JSON (same as the Android app); inside the web app ownerId is read through this. */
const ownerOf = d => d.owner ?? d.ownerId;

function mergeGames(existing, incoming) {
  const s = { added: 0, updated: 0, unchanged: 0, dup: 0 }; const newest = new Map();
  for (const g of incoming) { const p = newest.get(g.id); if (p) s.dup++; if (!p || g.updatedAt > p.updatedAt) newest.set(g.id, g); }
  const out = [];
  for (const g of newest.values()) {
    const cur = existing[g.id];
    if (!cur) { out.push(g); s.added++; } else if (g.updatedAt > cur.updatedAt) { out.push(g); s.updated++; }
    else if (g.updatedAt === cur.updatedAt) s.dup++; else s.unchanged++;
  }
  return { changed: out, s };
}

function dedupePlayers() {
  const real = new Map(S.library.players.filter(p => !p.local).map(p => [p.name.trim().toLowerCase(), p]));
  const map = new Map();
  for (const g of S.library.players.filter(p => p.local)) { const r = real.get(g.name.trim().toLowerCase()); if (r) map.set(g.id, r.id); }
  if (!map.size) return;
  S.library = { ...S.library, players: S.library.players.filter(p => !map.has(p.id)),
    decks: S.library.decks.map(d => map.has(ownerOf(d)) ? { ...d, owner: map.get(ownerOf(d)) } : d) };
  saveLibrary();
  const t = now();
  for (const g of Object.values(S.games)) if (g.seats.some(s => map.has(s.player)))
    putGame({ ...g, seats: g.seats.map(s => map.has(s.player) ? { ...s, player: map.get(s.player) } : s), updatedAt: Math.max(t, g.updatedAt + 1) });
  S.setupSeats = S.setupSeats.map(x => ({ ...x, p: map.get(x.p) ?? x.p }));
}

async function loadSeed() {
  // The bundled library (players, pictures, decks at build time). Merged in whenever it is newer than what this device has.
  try {
    const r = await fetch(DATA + 'library.json', { cache: 'no-cache' }); if (!r.ok) return;
    const seed = await r.json();
    if ((seed.updatedAt || 0) > (S.meta.seedAt || 0)) {
      S.library = mergeLibrary(S.library, seed, Math.max(seed.updatedAt, S.library.updatedAt || 0)).lib;
      S.meta.seedAt = seed.updatedAt; saveLibrary(); saveMeta(); dedupePlayers();
    }
  } catch { /* offline and never loaded: the app still works with guests */ }
}

async function pullWebsite(quiet) {
  const r = await fetch(SITE_DECKS, { cache: 'no-cache' }); if (!r.ok) throw new Error('HTTP ' + r.status);
  const inc = libraryFromSiteDecks(await r.json(), now());
  const { lib, ps, ds } = mergeLibrary(S.library, inc, now());
  S.library = lib; saveLibrary(); dedupePlayers();
  S.meta.pulledAt = now(); saveMeta();
  if (quiet) return { ps, ds };
  return `Decks: ${ds.added} new, ${ds.updated} updated, ${ds.unchanged} unchanged` + (ds.renamed ? `, ${ds.renamed} renamed` : '') + (ds.retired ? `, ${ds.retired} retired` : '') + `. Players: ${ps.added} new.`;
}

// New players and decks show up on their own: whenever the app opens or comes back to the screen with signal,
// it pulls the rankings site's deck list (at most every AUTO_PULL_MS). Same merge as "Pull from website", so nothing
// is ever duplicated or deleted. Never during a game; quiet unless something new arrived.
const AUTO_PULL_MS = 3 * 60 * 60 * 1000;
async function autoPull() {
  if (autoPull.busy || S.screen === 'play' || navigator.onLine === false || location.protocol === 'file:') return;
  if (now() - (S.meta.pulledAt || 0) < AUTO_PULL_MS) return;
  autoPull.busy = true;
  try {
    const { ps, ds } = await pullWebsite(true);
    if (S.screen === 'play') return;
    if (ps.added || ds.added) toast(`New from the rankings: ` + [ps.added && `${ps.added} player${ps.added > 1 ? 's' : ''}`, ds.added && `${ds.added} deck${ds.added > 1 ? 's' : ''}`].filter(Boolean).join(', ') + '.', 4000);
    render();
  } catch { /* no signal: try again next time */ } finally { autoPull.busy = false; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoPull(); });

// ------------------------------------------------------------------ game engine (port of GameState.kt)
const seatInit = life => ({ life, poison: 0, counters: {}, cmd: {}, mana: [0, 0, 0, 0, 0, 0], blessing: false, conceded: false, outOrder: null, outTurn: null, outHow: null });
const deadHow = st => st.conceded ? 'conceded' : Object.values(st.cmd).some(v => v >= 21) ? 'commander' : st.poison >= 10 ? 'poison' : st.life <= 0 ? 'life' : null;
const isOut = st => st.outOrder != null;

function initial(n, life, startedAt) { return { seats: Array.from({ length: n }, () => seatInit(life)), turn: 1, active: 0, monarch: -1, initiative: -1, dayNight: 0, storm: 0, turnStartedAt: startedAt, outCount: 0 }; }
function replay(g) { let s = initial(g.seats.length, g.startingLife, g.startedAt); for (const e of g.events) s = apply(s, e); return s; }
function nextAlive(s, from) { const n = s.seats.length; for (let k = 1; k <= n; k++) { const i = (from + k) % n; if (!isOut(s.seats[i])) return i; } return from; }

function apply(s, e) {
  const n = s.seats.length;
  const seat = f => (e.s >= 0 && e.s < n) ? s.seats.map((st, i) => i === e.s ? f(st) : st) : s.seats;
  let x = s; const k = e.k;
  if (k === 'life') x = { ...s, seats: seat(st => ({ ...st, life: st.life + e.d })) };
  else if (k === 'poison') x = { ...s, seats: seat(st => ({ ...st, poison: Math.max(0, st.poison + e.d) })) };
  else if (k.startsWith('c:')) { const c = k.slice(2); x = { ...s, seats: seat(st => ({ ...st, counters: { ...st.counters, [c]: Math.max(0, (st.counters[c] || 0) + e.d) } })) }; }
  else if (k === 'cmd') x = { ...s, seats: seat(st => { const cur = st.cmd[e.v] || 0, nv = Math.max(0, cur + e.d); return { ...st, cmd: { ...st.cmd, [e.v]: nv }, life: st.life - (nv - cur) }; }) };
  else if (k === 'mana') x = { ...s, seats: seat(st => { const m = st.mana.slice(), i = Math.min(5, Math.max(0, e.v)); m[i] = Math.max(0, m[i] + e.d); return { ...st, mana: m }; }) };
  else if (k === 'manaclear') x = { ...s, seats: seat(st => ({ ...st, mana: [0, 0, 0, 0, 0, 0] })) };
  else if (k === 'turn') x = { ...s, turn: s.turn + 1, active: nextAlive(s, s.active), storm: 0, turnStartedAt: e.t, seats: s.seats.map(st => ({ ...st, mana: [0, 0, 0, 0, 0, 0] })) };
  else if (k === 'active') x = { ...s, active: Math.min(n - 1, Math.max(0, e.v)), turnStartedAt: e.t };
  else if (k === 'monarch') x = { ...s, monarch: e.v };
  else if (k === 'initiative') x = { ...s, initiative: e.v };
  else if (k === 'blessing') x = { ...s, seats: seat(st => ({ ...st, blessing: !st.blessing })) };
  else if (k === 'daynight') x = { ...s, dayNight: e.v };
  else if (k === 'storm') x = { ...s, storm: Math.max(0, s.storm + e.d) };
  else if (k === 'concede') x = { ...s, seats: seat(st => ({ ...st, conceded: e.v === 1 })) };
  return eliminations(x);
}

function eliminations(s) {
  let count = s.outCount;
  const seats = s.seats.map(st => {
    const how = deadHow(st);
    if (how && !isOut(st)) return { ...st, outOrder: ++count, outTurn: s.turn, outHow: how };
    if (!how && isOut(st)) return { ...st, outOrder: null, outTurn: null, outHow: null };
    if (how && isOut(st) && how !== st.outHow) return { ...st, outHow: how };
    return st;
  });
  const t = { ...s, seats, outCount: count };
  if (seats[s.active] && isOut(seats[s.active]) && seats.some(x => !isOut(x))) t.active = nextAlive(t, s.active);
  return t;
}
const alive = s => s.seats.map((_, i) => i).filter(i => !isOut(s.seats[i]));
const isOver = s => s.seats.length >= 2 && alive(s).length <= 1;

function places(s, winners) {
  const n = s.seats.length, place = new Array(n).fill(0);
  const rest = [...Array(n).keys()].filter(i => !winners.has(i)).sort((a, b) => (s.seats[b].outOrder ?? Infinity) - (s.seats[a].outOrder ?? Infinity));
  winners.forEach(i => place[i] = 1);
  let p = winners.size ? 2 : 1; for (const i of rest) place[i] = p++;
  return place;
}
function guessMethod(s, winners) {
  const hows = s.seats.map((_, i) => i).filter(i => !winners.has(i)).map(i => s.seats[i].outHow).filter(Boolean);
  if (winners.size > 1) return 'Draw'; if (!hows.length) return 'Combat';
  if (hows.every(h => h === 'conceded')) return 'Concede';
  if (hows.includes('commander')) return 'Commander damage'; if (hows.includes('poison')) return 'Poison'; return 'Combat';
}
function describe(e, names) {
  const who = names[e.s] ?? '';
  if (e.k === 'life') return `${who} life ${signed(e.d)}`;
  if (e.k === 'poison') return `${who} poison ${signed(e.d)}`;
  if (e.k.startsWith('c:')) return `${who} ${(COUNTERS.find(c => c[0] === e.k.slice(2)) || [0, e.k.slice(2)])[1]} ${signed(e.d)}`;
  if (e.k === 'cmd') return `${who} commander damage ${signed(e.d)} from ${names[Math.floor(e.v / 2)] ?? '?'}${e.v % 2 ? ' (partner)' : ''}`;
  if (e.k === 'mana') return `${who} ${MANA[e.v] ?? '?'} mana ${signed(e.d)}`;
  if (e.k === 'manaclear') return `${who} emptied mana pool`;
  if (e.k === 'turn') return 'Next turn';
  if (e.k === 'active') return `${names[e.v] ?? '?'} goes first`;
  if (e.k === 'monarch') return e.v < 0 ? 'No monarch' : `${names[e.v]} is the monarch`;
  if (e.k === 'initiative') return e.v < 0 ? 'No initiative' : `${names[e.v]} takes the initiative`;
  if (e.k === 'blessing') return `${who} city's blessing`;
  if (e.k === 'daynight') return ['Day/night off', 'It became day', 'It became night'][e.v] ?? '';
  if (e.k === 'storm') return `Storm ${signed(e.d)}`;
  if (e.k === 'concede') return e.v === 1 ? `${who} conceded` : `${who} is back in`;
  return e.k;
}

// ------------------------------------------------------------------ Elo (port of Elo.kt): recomputed from all games every time
function computeElo(games) {
  const P = new Map(), D = new Map();
  const list = games.filter(g => g.endedAt && !g.voided).sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
  for (const g of list) {
    const seats = g.seats.filter(s => s.place != null); if (seats.length < 2) continue;
    upd(P, seats.map(s => [s.player, s.place]));
    upd(D, seats.filter(s => s.deck).map(s => [s.deck, s.place]));
  }
  return { players: P, decks: D };
  function upd(T, seats) {
    if (seats.length < 2 || new Set(seats.map(x => x[0])).size !== seats.length) return;
    const before = new Map(seats.map(([id]) => [id, T.get(id) || { elo: START_ELO, games: 0, wins: 0 }]));
    const k = K / (seats.length - 1);
    for (const [id, place] of seats) {
      const me = before.get(id); let ch = 0;
      for (const [o, op] of seats) if (o !== id) {
        const score = place < op ? 1 : place === op ? .5 : 0;
        ch += k * (score - 1 / (1 + Math.pow(10, (before.get(o).elo - me.elo) / 400)));
      }
      T.set(id, { elo: me.elo + ch, games: me.games + 1, wins: me.wins + (place === 1 ? 1 : 0) });
    }
  }
}
let eloCache = null, eloKey = null;
function ratings() {
  const key = Object.values(S.games).map(g => g.id + g.updatedAt).join();
  if (key !== eloKey) { eloCache = computeElo(Object.values(S.games)); eloKey = key; }
  return eloCache;
}
const tableElo = id => { const r = ratings().decks.get(id); return r ? Math.round(r.elo) : null; };
const guideElo = d => !d ? null : S.tableGuide ? (tableElo(d.id) ?? d.forgeElo) : d.forgeElo;

// ------------------------------------------------------------------ game actions
const live = () => S.liveId ? S.games[S.liveId] : null;
function startGame() {
  const t = now();
  const g = { format: 'stromotable-game-1', id: uuid(), device: S.meta.device, startedAt: t, updatedAt: t, endedAt: null, startingLife: S.setupLife,
    seats: S.setupSeats.map(x => ({ player: x.p, deck: x.d ?? null, place: null, outTurn: null, outHow: null, finalLife: null })),
    events: [], winMethod: null, turns: 1, voided: false };
  putGame(g); S.liveId = g.id; go('play');
}
function event(k, s = -1, d = 0, v = 0) {
  const g = live(); if (!g) return;
  const t = now(), last = g.events[g.events.length - 1];
  let events;
  // Quick taps/holds on the same life total within 1.5 s become one change, so one Undo takes back the whole swing.
  if (k === 'life' && last && last.k === 'life' && last.s === s && t - last.t < 1500) {
    const sum = last.d + d;
    events = sum === 0 ? g.events.slice(0, -1) : [...g.events.slice(0, -1), { ...last, t, d: sum }];
  } else events = [...g.events, { t, k, s, d, v }];
  putGame({ ...g, events, updatedAt: t });
  refreshPlay();
}
function undo() { const g = live(); if (!g || !g.events.length) return; putGame({ ...g, events: g.events.slice(0, -1), updatedAt: now() }); refreshPlay(); }
function finish(winners, method) {
  const g = live(); if (!g) return;
  const s = replay(g), pl = places(s, winners), t = now();
  const seats = g.seats.map((r, i) => ({ ...r, place: pl[i], outTurn: s.seats[i].outTurn, outHow: s.seats[i].outHow, finalLife: s.seats[i].life }));
  const ng = { ...g, seats, endedAt: t, updatedAt: t, winMethod: method, turns: s.turn };
  putGame(ng); S.liveId = null;
  S.setupSeats = g.seats.map(x => ({ p: x.player, d: x.deck })); S.setupLife = g.startingLife;
  go('game', { id: ng.id });
}
function abandon() {
  const g = live(); if (!g) return; const t = now();
  putGame({ ...g, endedAt: t, updatedAt: t, voided: true, winMethod: 'Abandoned' }); S.liveId = null; go('home');
}
function addPlayer(name) {
  const p = { id: 'guest-' + uuid().slice(0, 8), name: name.trim(), portrait: null, local: true, art: null, face: null, sharesWith: null };
  S.library = { ...S.library, players: [...S.library.players, p] }; saveLibrary(); return p;
}
function addDeck(owner, title, colors) {
  const base = deckId(owner, title); const id = S.library.decks.some(d => d.id === base) ? base + '-' + uuid().slice(0, 4) : base;
  const d = { id, title: title.trim(), owner, commanders: [], colors, forgeElo: null, forgeGames: 0, forgeWinPct: null, bracket: null, archidekt: null, retired: false, local: true };
  S.library = { ...S.library, decks: [...S.library.decks, d] }; saveLibrary(); return d;
}

// ------------------------------------------------------------------ small UI pieces
function portraitHtml(pid, size = 56, ring) {
  const p = player(pid), src = pic(p?.portrait), st = `width:${size}px;height:${size}px;${ring ? `border-color:${ring};` : ''}`;
  if (src) return `<img class="portrait" src="${src}" alt="" style="${st}" loading="lazy">`;
  const n = (p?.name || pid || '?').trim();
  return `<span class="portrait" style="${st};font-size:${size * .4}px">${esc(n === '+' ? '+' : n.slice(0, 1).toUpperCase())}</span>`;
}
const pips = colors => colors ? `<span class="pips">${[...colors].map(c => `<i class="pip" style="background:${MANA_COLOR[c] || '#C9C2D6'}"></i>`).join('')}</span>` : '';
function eloBadge(label, elo, ref) {
  let cls = ''; if (elo != null && ref != null) { const d = Math.abs(elo - ref); cls = d <= 25 ? 'g' : d <= 75 ? 'y' : 'r'; }
  return `<span class="elo ${cls}">${label} <b>${elo ?? '—'}</b></span>`;
}
const head = (title, back = 'home', extra = '') => `<div class="head"><button class="back" data-go="${back}" aria-label="Back">‹</button><h1>${esc(title)}</h1>${extra}</div>`;

function render() {
  releaseWakeLock();
  const app = $('#app'); $('#overlay').innerHTML = '';
  if (S.screen === 'play' && live()) { renderPlay(); return; }
  document.documentElement.style.overflow = '';
  const f = { home: renderHome, setup: renderSetup, decks: renderDeckPicker, end: renderEnd, stats: renderStats, game: renderGameDetail, settings: renderSettings }[S.screen] || renderHome;
  if ((S.screen === 'end') && !live()) { S.screen = 'home'; return render(); }
  app.innerHTML = `<div class="page"><div class="wrap">${f()}</div></div>`;
  window.scrollTo(0, 0);
}
function go(screen, params = {}) {
  S.screen = screen; S.params = params;
  const h = screen === 'home' ? '' : '#' + screen;
  if (location.hash !== h) history.pushState({ screen, params }, '', h || location.pathname);
  render();
}
window.addEventListener('popstate', e => {
  const st = e.state || { screen: 'home', params: {} };
  if (S.screen === 'play' && $('#overlay').innerHTML) { closeOverlay(); history.pushState({ screen: 'play' }, '', '#play'); return; }
  S.screen = st.screen; S.params = st.params || {}; render();
});

addEventListener('hashchange', () => {   // a typed or linked #stats / #settings / #setup
  const h = location.hash.slice(1);
  if (['setup', 'stats', 'settings'].includes(h) && S.screen !== h) { S.screen = h; S.params = {}; render(); }
  else if (!h && S.screen !== 'home' && S.screen !== 'play') { S.screen = 'home'; render(); }
});

// global clicks: data-go="screen" and data-act="name"
document.addEventListener('click', e => {
  const g = e.target.closest('[data-go]'); if (g) { e.preventDefault(); const s = g.dataset.go; if (s === 'back') history.back(); else go(s, g.dataset.id ? { id: g.dataset.id } : {}); return; }
  const a = e.target.closest('[data-act]'); if (a && ACT[a.dataset.act]) { e.preventDefault(); ACT[a.dataset.act](a, e); }
});
const ACT = {};

// ------------------------------------------------------------------ home
function renderHome() {
  const g = live(), r = ratings();
  const top = [...r.players].sort((a, b) => b[1].elo - a[1].elo).slice(0, 5);
  const counted = Object.values(S.games).filter(x => x.endedAt && !x.voided).length;
  return `
  <div class="brand"><img src="icons/icon-192.png" alt=""><div><h1>Stromo Table</h1><div class="muted small">Commander life tracker · ${S.library.players.length} players · ${S.library.decks.filter(d => !d.retired).length} decks</div></div></div>
  ${installBanner()}
  ${g ? `<button class="bigbtn hero" data-go="play"><span class="ico">▶</span><div><b>Resume game</b><span>${g.seats.map(s => esc(pname(s.player))).join(' · ')} · started ${clock(g.startedAt)}</span></div></button>` : ''}
  <div class="cards">
    <button class="bigbtn ${g ? '' : 'hero'}" data-act="newGame"><span class="ico">⚔</span><div><b>New game</b><span>Pick players and decks, with the Elo deck guide</span></div></button>
    <button class="bigbtn" data-go="stats"><span class="ico">📈</span><div><b>Stats & history</b><span>${counted} game${counted === 1 ? '' : 's'} recorded · table Elo</span></div></button>
    <button class="bigbtn" data-go="settings"><span class="ico">⚙</span><div><b>Sync & settings</b><span>Fresh decks, backup file, install as an app</span></div></button>
  </div>
  ${top.length ? `<div class="glass"><div class="label">Table Elo</div>${top.map(([id, x], i) => `<div class="leader"><b style="width:22px;color:var(--gold)">${i + 1}</b>${portraitHtml(id, 36)}<span class="grow">${esc(pname(id))}</span><span class="muted small">${x.wins}/${x.games} won</span><b>${Math.round(x.elo)}</b></div>`).join('')}</div>` : ''}
  <p class="muted small">Everything is saved on this device and works with no signal. <a href="../" style="color:var(--cyan)">About Stromo Table</a></p>`;
}
ACT.newGame = () => { if (live()) { dialog(`<h2>A game is still going</h2><p class="muted">Starting a new one leaves it saved (unfinished). You can resume it from the home screen later… or record it first.</p>
  <div class="row"><button class="pill sec" data-act="closeDialog">Cancel</button><button class="pill sec" data-go="play">Resume it</button><button class="pill" data-act="newAnyway">New game</button></div>`); return; } go('setup'); };
ACT.newAnyway = () => { closeDialog(); const g = live(); if (g) abandonQuiet(g); go('setup'); };
function abandonQuiet(g) { const t = now(); putGame({ ...g, endedAt: t, updatedAt: t, voided: true, winMethod: 'Abandoned' }); S.liveId = null; }

// ------------------------------------------------------------------ install helper ("save it as an icon")
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function installBanner() {
  if (isStandalone() || S.meta.installDismissed) return '';
  return `<div class="banner"><div class="row"><div class="grow" style="min-width:220px"><b>Put Stromo Table on your home screen</b><div class="muted small">It opens full screen like an app and works offline at the table.</div></div>
    <button class="pill small" data-act="install">Add to home screen</button><button class="pill sec small" data-act="installLater">Later</button></div></div>`;
}
ACT.installLater = () => { S.meta.installDismissed = true; saveMeta(); render(); };
ACT.install = async () => {
  if (S.installEvt) { S.installEvt.prompt(); const r = await S.installEvt.userChoice.catch(() => null); S.installEvt = null; if (r?.outcome === 'accepted') toast('Installed! Look for Stromo Table on your home screen.'); render(); return; }
  dialog(installHelp());
};
const shareIcon = `<svg class="share-ico" viewBox="0 0 24 24" fill="none" stroke="#78E1F9" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7.5 7.5 12 3l4.5 4.5"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/></svg>`;
function installHelp() {
  const ua = navigator.userAgent;
  let steps;
  if (isStandalone()) steps = `<p>You're already using the installed app. 🎉</p>`;
  else if (isIOS()) {
    const notSafari = /crios|fxios|edgios/i.test(ua);
    steps = `<ol class="steps">
      <li>Tap the <b>Share</b> button ${shareIcon} ${notSafari ? '(in the address bar or the ••• menu)' : 'at the bottom of Safari (top right on iPad)'}.</li>
      <li>Scroll down and tap <b>Add to Home Screen</b>.</li>
      <li>Tap <b>Add</b>. Open Stromo Table from the new icon from now on.</li></ol>
      ${notSafari ? '<p class="muted small">Not there? Open this page in Safari and try again.</p>' : ''}`;
  } else if (/android/i.test(ua)) {
    steps = `<ol class="steps"><li>Tap the browser menu <b>⋮</b> (top right in Chrome).</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Tap <b>Install</b>.</li></ol>`;
  } else {
    steps = `<ol class="steps"><li>In Chrome or Edge, click the <b>install icon</b> at the right end of the address bar (or menu ⋮ → <b>Install Stromo Table</b>).</li>
      <li>In Safari on a Mac: <b>File → Add to Dock</b>.</li></ol>`;
  }
  return `<h2>Add Stromo Table to your home screen</h2>${steps}
    <p class="muted small">Games are saved inside the app on this device. The home-screen app keeps its own storage, so install it <b>before</b> you start tracking games, or move them over with Sync → Backup file.</p>
    <div class="row"><button class="pill" data-act="closeDialog">Got it</button></div>`;
}
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); S.installEvt = e; });
window.addEventListener('appinstalled', () => { S.installEvt = null; S.meta.installDismissed = true; saveMeta(); });

// ------------------------------------------------------------------ dialogs
function dialog(html) { $('#overlay').innerHTML = `<div class="dim" data-act="dimClose"><div class="dialog" role="dialog" aria-modal="true">${html}</div></div>`; }
function closeDialog() { $('#overlay').innerHTML = ''; }
ACT.closeDialog = closeDialog;
ACT.dimClose = (a, e) => { if (e.target === a) closeDialog(); };
function closeOverlay() { closeDialog(); for (const p of document.querySelectorAll('.inpanel,.manabar')) p.remove(); quickOpen = false; refreshPlay(); }
function askText(title, placeholder, onOk, extra = '') {
  dialog(`<h2>${esc(title)}</h2><input class="field" id="askIn" placeholder="${esc(placeholder)}" maxlength="40" autocomplete="off">${extra}
    <div class="row"><button class="pill sec" data-act="closeDialog">Cancel</button><button class="pill" id="askOk">OK</button></div>`);
  const inp = $('#askIn'); inp.focus();
  const ok = () => { const v = inp.value.trim(); if (v) { onOk(v); } };
  $('#askOk').onclick = ok; inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
}

// ------------------------------------------------------------------ setup
function renderSetup() {
  const seats = S.setupSeats, r = ratings();
  const players = [...S.library.players].sort((a, b) => (decksOf(b.id).length > 0) - (decksOf(a.id).length > 0) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const elos = seats.map(x => guideElo(deck(x.d))).filter(x => x != null);
  const spread = elos.length >= 2 ? Math.max(...elos) - Math.min(...elos) : null;
  return `${head('New game')}
  <div class="muted">Who's playing? Tap in seating order, going clockwise.</div>
  <div class="pgrid">${players.map(p => { const i = seats.findIndex(x => x.p === p.id);
    return `<button class="pcell ${i >= 0 ? 'on' : ''}" data-act="togglePlayer" data-id="${esc(p.id)}">${portraitHtml(p.id, 68)}${i >= 0 ? `<b class="n">${i + 1}</b>` : ''}<span>${esc(p.name)}</span></button>`; }).join('')}
    <button class="pcell" data-act="addGuest"><span class="portrait" style="width:68px;height:68px;font-size:30px">+</span><span class="muted">Guest</span></button></div>
  <div class="row"><span class="muted" style="font-weight:600">Life</span>${[40, 30, 25, 20].map(l => `<button class="chip ${S.setupLife === l ? 'on' : ''}" data-act="life" data-v="${l}">${l}</button>`).join('')}
    <span class="grow"></span><span class="muted" style="font-weight:600">Guide</span>
    <button class="chip ${!S.tableGuide ? 'on' : ''}" data-act="guide" data-v="0">Forge Elo</button><button class="chip ${S.tableGuide ? 'on' : ''}" data-act="guide" data-v="1">Table Elo</button></div>
  ${seats.length ? `<div class="row"><div class="h2 grow">Decks</div><button class="pill sec small" data-act="fairPod">Fair pod for the rest</button></div>` : ''}
  ${seats.map((x, i) => {
    const d = deck(x.d);
    const others = seats.filter((_, j) => j !== i).map(y => guideElo(deck(y.d))).filter(v => v != null);
    const ref = others.length ? Math.round(others.reduce((a, b) => a + b, 0) / others.length) : null;
    return `<div class="glass tap seat" data-act="pickDeck" data-i="${i}"><span class="num">${i + 1}</span>${portraitHtml(x.p, 46)}
      <div class="grow"><b class="ellipsis" style="display:block">${esc(pname(x.p))}</b>${d ? `<span class="ellipsis small" style="display:block">${esc(d.title)} ${pips(d.colors)}</span>` : `<span class="small" style="color:var(--cyan)">Tap to choose a deck</span>`}</div>
      ${d ? `<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">${eloBadge('Forge', d.forgeElo, S.tableGuide ? null : ref)}${eloBadge('Table', tableElo(d.id), S.tableGuide ? ref : null)}</div>` : ''}
      <button class="pill sec small" data-act="randomDeck" data-i="${i}" aria-label="Random deck">🎲</button></div>`;
  }).join('')}
  ${spread != null ? `<div class="spread" style="color:${spread <= 60 ? 'var(--good)' : spread <= 150 ? 'var(--warn)' : 'var(--bad)'}">Spread: ${spread} Elo between the strongest and weakest deck</div>` : ''}
  <div class="footer-btn"><button class="pill block" style="font-size:21px;padding:16px" data-act="start" ${seats.length < 2 ? 'disabled' : ''}>${seats.length < 2 ? 'Pick at least 2 players' : 'Start game'}</button></div>`;
}
ACT.togglePlayer = a => { const id = a.dataset.id, i = S.setupSeats.findIndex(x => x.p === id); if (i >= 0) S.setupSeats.splice(i, 1); else if (S.setupSeats.length < 6) S.setupSeats.push({ p: id, d: null }); else toast('Six players max.'); render(); };
ACT.addGuest = () => askText('Guest player', 'Name', n => { const p = addPlayer(n); if (S.setupSeats.length < 6) S.setupSeats.push({ p: p.id, d: null }); closeDialog(); render(); });
ACT.life = a => { S.setupLife = +a.dataset.v; render(); };
ACT.guide = a => { S.tableGuide = a.dataset.v === '1'; render(); };
ACT.start = () => { if (S.setupSeats.length >= 2) startGame(); };
ACT.pickDeck = (a, e) => { if (e.target.closest('[data-act="randomDeck"]')) return; go('decks', { i: +a.dataset.i }); };
// Reroll: a random deck, but from the ones near the average Elo of the decks already picked, so the pod stays even.
// Takes the decks within REROLL_BAND of that average (never the current one); if fewer than 3, the 3 closest instead.
const REROLL_BAND = 60;
function rerollPick(i) {
  const x = S.setupSeats[i], all = decksOf(x.p); if (!all.length) return null;
  const pool = all.length > 1 ? all.filter(d => d.id !== x.d) : all;
  const oe = S.setupSeats.filter((_, j) => j !== i).map(y => guideElo(deck(y.d))).filter(v => v != null);
  const rated = pool.filter(d => guideElo(d) != null);
  if (!oe.length || !rated.length) return { d: pool[rint(0, pool.length - 1)], ref: null };
  const ref = Math.round(oe.reduce((a, b) => a + b, 0) / oe.length), gap = d => Math.abs(guideElo(d) - ref);
  let near = rated.filter(d => gap(d) <= REROLL_BAND);
  if (near.length < 3) near = [...rated].sort((a, b) => gap(a) - gap(b)).slice(0, 3);
  return { d: near[rint(0, near.length - 1)], ref };
}
ACT.randomDeck = (a, e) => {
  e.stopPropagation(); const i = +a.dataset.i, x = S.setupSeats[i], r = rerollPick(i);
  if (!r) { toast(`${pname(x.p)} has no decks yet.`); return; }
  x.d = r.d.id; render();
  if (r.ref != null) toast(`${r.d.title}: ${guideElo(r.d)} Elo, table average ${r.ref}.`, 2200);
};
ACT.fairPod = () => {
  const seats = S.setupSeats, has = d => guideElo(d) != null;
  if (!seats.some(x => x.d)) {
    const first = seats.findIndex(x => decksOf(x.p).some(has)); if (first < 0) { toast('Nobody here has decks with an Elo yet.'); return; }
    const l = decksOf(seats[first].p).filter(has); seats[first].d = l[rint(0, l.length - 1)].id;
  }
  for (const x of seats) if (!x.d) {
    const chosen = seats.map(y => guideElo(deck(y.d))).filter(v => v != null), ref = chosen.reduce((a, b) => a + b, 0) / chosen.length;
    const pick = decksOf(x.p).filter(has).sort((a, b) => Math.abs(guideElo(a) - ref) - Math.abs(guideElo(b) - ref))[0];
    if (pick) x.d = pick.id;
  }
  render();
};

// ------------------------------------------------------------------ deck picker
const DP = { scope: 'mine', sort: 'closest', retired: false, q: '', colors: '', bracket: '', near: false };
// Brackets from the rankings are text: '1–2', '2', '3', '4+' (Commander Spellbook). Group them the way the site shows them.
const BRACKETS = ['1–2', '3', '4+'];
const bracketGroup = b => { const n = parseInt(b, 10); return !n ? null : n <= 2 ? '1–2' : n === 3 ? '3' : '4+'; };
const bracketRank = b => parseInt(b, 10) || 9;
// Sort options for the deck picker: [key, label, compare]. 'closest' only shows once another deck is picked.
const DP_SORTS = [
  ['closest', 'Closest to table', null],
  ['elo', 'Highest Elo', (a, b) => (guideElo(b) ?? -1e9) - (guideElo(a) ?? -1e9)],
  ['elolow', 'Lowest Elo', (a, b) => (guideElo(a) ?? 1e9) - (guideElo(b) ?? 1e9)],
  ['name', 'Name', (a, b) => a.title.localeCompare(b.title)],
  ['win', 'Win %', (a, b) => (b.forgeWinPct ?? -1) - (a.forgeWinPct ?? -1)],
  ['games', 'Most games', (a, b) => (b.forgeGames || 0) - (a.forgeGames || 0)],
  ['bracket', 'Bracket', (a, b) => bracketRank(a.bracket) - bracketRank(b.bracket) || (guideElo(b) ?? 0) - (guideElo(a) ?? 0)],
  ['builder', 'Builder', (a, b) => pname(ownerOf(a)).localeCompare(pname(ownerOf(b))) || a.title.localeCompare(b.title)],
];
function renderDeckPicker() {
  const i = S.params.i ?? 0, x = S.setupSeats[i]; if (!x) { S.screen = 'setup'; return renderSetup(); }
  const pid = x.p, owners = new Set([pid, player(pid)?.sharesWith].filter(Boolean));
  const others = S.setupSeats.filter((_, j) => j !== i).map(y => [y.p, deck(y.d)]).filter(y => y[1]);
  const oe = others.map(y => guideElo(y[1])).filter(v => v != null);
  const ref = oe.length ? Math.round(oe.reduce((a, b) => a + b, 0) / oe.length) : null;
  const q = DP.q.trim().toLowerCase();
  let list = S.library.decks.filter(d => DP.scope === 'everyone' || owners.has(ownerOf(d))).filter(d => DP.retired || !d.retired)
    .filter(d => !q || d.title.toLowerCase().includes(q) || (d.commanders || []).some(c => c.toLowerCase().includes(q)) || pname(ownerOf(d)).toLowerCase().includes(q))
    .filter(d => !DP.colors || [...DP.colors].every(c => c === 'C' ? !(d.colors || '').replace(/C/g, '') : (d.colors || '').includes(c)))
    .filter(d => !DP.bracket || bracketGroup(d.bracket) === DP.bracket)
    .filter(d => !DP.near || ref == null || (guideElo(d) != null && Math.abs(guideElo(d) - ref) <= 75));
  const sortKey = DP.sort === 'closest' && ref == null ? 'elo' : DP.sort;
  const cmp = sortKey === 'closest' ? (a, b) => (guideElo(a) == null ? 1e9 : Math.abs(guideElo(a) - ref)) - (guideElo(b) == null ? 1e9 : Math.abs(guideElo(b) - ref))
    : DP_SORTS.find(o => o[0] === sortKey)[2];
  list = list.sort(cmp);
  const nFilters = (DP.colors ? 1 : 0) + (DP.bracket ? 1 : 0) + (DP.near && ref != null ? 1 : 0);
  const shown = list.slice(0, 150);
  return `${head(`Deck for ${pname(pid)}`, 'setup', `<button class="pill sec small" data-act="newDeck">+ New deck</button>`)}
  ${ref != null ? `<div class="muted small">Table so far: ${others.map(([p, d]) => `${esc(pname(p))}: ${esc(d.title)} (${guideElo(d) ?? '—'})`).join(' · ')}</div>
    <div class="small" style="color:var(--cyan);font-weight:600">Aim for about ${ref} ${S.tableGuide ? 'table' : 'Forge'} Elo. Green = within 25, yellow = within 75. It's only a guide, pick anything.</div>`
    : `<div class="muted small">No other decks picked yet, so there's nothing to match yet.</div>`}
  <div class="row"><button class="chip ${DP.scope === 'mine' ? 'on' : ''}" data-act="dp" data-k="scope" data-v="mine">${esc(pname(pid))}'s decks</button>
    <button class="chip ${DP.scope === 'everyone' ? 'on' : ''}" data-act="dp" data-k="scope" data-v="everyone">Everyone's</button>
    ${ref != null ? `<button class="chip ${DP.near ? 'on' : ''}" data-act="dp" data-k="near">Within 75 Elo</button>` : ''}
    <button class="chip ${DP.retired ? 'on' : ''}" data-act="dp" data-k="retired">Retired</button></div>
  <div class="row"><span class="muted small" style="font-weight:600">Colours</span>${[...'WUBRGC'].map(c => `<button class="chip ${DP.colors.includes(c) ? 'on' : ''}" data-act="dpcolor" data-c="${c}" style="border-color:${MANA_COLOR[c]};${DP.colors.includes(c) ? `background:${MANA_COLOR[c]};color:#0B0A26` : ''}" aria-label="${c === 'C' ? 'Colourless' : c}">${c}</button>`).join('')}</div>
  <div class="row"><span class="muted small" style="font-weight:600">Bracket</span>${BRACKETS.map(b => `<button class="chip ${DP.bracket === b ? 'on' : ''}" data-act="dpbracket" data-v="${b}">${b}</button>`).join('')}
    ${nFilters ? `<button class="pill sec small" data-act="dpclear">Clear filters</button>` : ''}</div>
  <input class="field" id="dpq" placeholder="Search deck, commander or builder" value="${esc(DP.q)}" autocomplete="off">
  <div class="row" style="flex-wrap:nowrap"><span class="muted small grow">${list.length} deck${list.length === 1 ? '' : 's'}${nFilters ? ' match the filters' : ''}</span>
    <label class="muted small" for="dpsort" style="font-weight:600">Sort</label>
    <select class="field" id="dpsort" style="width:auto;flex:0 0 auto;padding:8px 12px">${DP_SORTS.filter(o => o[0] !== 'closest' || ref != null).map(o => `<option value="${o[0]}" ${o[0] === sortKey ? 'selected' : ''}>${o[1]}</option>`).join('')}</select></div>
  <div class="glass tap ${!x.d ? 'sel' : ''}" data-act="choose" data-id="">No deck / not listed</div>
  ${shown.length ? '' : `<div class="muted">${nFilters || q ? 'No decks match. Try clearing the filters.' : DP.scope === 'mine' ? `No decks for ${esc(pname(pid))}. Try Everyone's, or add one.` : 'No decks match.'}</div>`}
  ${shown.map(d => { const ge = guideElo(d);
    return `<div class="glass tap ${d.id === x.d ? 'sel' : ''}" data-act="choose" data-id="${esc(d.id)}"><div class="row" style="flex-wrap:nowrap">
      <div class="grow"><b class="ellipsis" style="display:block">${esc(d.title)} ${pips(d.colors)}</b>
      <span class="muted small ellipsis" style="display:block">${esc((d.commanders || []).join(' + ') || 'commander not listed')}${ownerOf(d) !== pid ? ' · ' + esc(pname(ownerOf(d))) : ''}${d.bracket ? ' · bracket ' + esc(d.bracket) : ''}${d.retired ? ' · retired' : ''}</span></div>
      <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">${eloBadge('Forge', d.forgeElo, S.tableGuide ? null : ref)}${eloBadge('Table', tableElo(d.id), S.tableGuide ? ref : null)}</div></div>
      ${ref != null && ge != null ? `<div class="small" style="margin-top:4px;color:${Math.abs(ge - ref) <= 25 ? 'var(--good)' : Math.abs(ge - ref) <= 75 ? 'var(--warn)' : 'var(--muted)'}">${ge >= ref ? '+' : ''}${ge - ref} from the table</div>` : ''}</div>`; }).join('')}
  ${list.length > shown.length ? `<div class="muted small">Showing the first ${shown.length} of ${list.length}. Search to narrow it down.</div>` : ''}`;
}
ACT.dp = a => { const k = a.dataset.k; if (k === 'scope') DP.scope = a.dataset.v; else DP[k] = !DP[k]; render(); };
ACT.dpcolor = a => { const c = a.dataset.c; DP.colors = DP.colors.includes(c) ? DP.colors.replace(c, '') : DP.colors + c; render(); };
ACT.dpbracket = a => { const b = a.dataset.v; DP.bracket = DP.bracket === b ? '' : b; render(); };
ACT.dpclear = () => { DP.colors = ''; DP.bracket = ''; DP.near = false; render(); };
document.addEventListener('change', e => { if (e.target.id === 'dpsort') { DP.sort = e.target.value; render(); } });
ACT.choose = a => { const x = S.setupSeats[S.params.i]; if (x) x.d = a.dataset.id || null; history.back(); };
ACT.newDeck = () => {
  const x = S.setupSeats[S.params.i];
  askText('New deck', 'Deck name', t => {
    const colors = [...document.querySelectorAll('#colorPick .chip.on')].map(c => c.dataset.c).join('');
    const d = addDeck(x.p, t, colors); x.d = d.id; closeDialog(); history.back();
  }, `<div class="row" id="colorPick">${[...'WUBRG'].map(c => `<button class="chip" data-c="${c}" onclick="this.classList.toggle('on')" style="border-color:${MANA_COLOR[c]}">${c}</button>`).join('')}<span class="muted small">colours (optional)</span></div>`);
};
document.addEventListener('input', e => { if (e.target.id === 'dpq') { DP.q = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#dpq'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } } });

// ------------------------------------------------------------------ play
let quickOpen = false, rollText = '', overPrompt = true, panelState = [], wakeLock = null, timerH = null;
const lifeArt = (life, start, out) => out ? 'dying' : life > start ? 'epic' : life * 10 <= start * 3 ? 'dying' : 'normal';

function layout(n, portrait) {
  if (portrait) return n <= 4 ? Array.from({ length: n }, (_, i) => [i]) : n === 5 ? [[0, 1], [2, 3], [4]] : [[0, 1], [2, 3], [4, 5]];
  return { 2: [[0, 1]], 3: [[0, 1, 2]], 4: [[0, 1], [2, 3]], 5: [[0, 1, 2], [3, 4]], 6: [[0, 1, 2], [3, 4, 5]] }[n] || [[0, 1]];
}

function renderPlay() {
  const g = live(); const n = g.seats.length;
  document.documentElement.style.overflow = 'hidden';
  const portrait = innerHeight > innerWidth; renderPlay.portrait = portrait;
  const rows = layout(n, portrait);
  const flip = !!S.meta.faceAcross;
  const half = Math.ceil(rows.length / 2);
  let html = `<div class="play" id="play" style="grid-template-rows:repeat(${rows.length},1fr)">`;
  rows.forEach((row, ri) => {
    html += `<div style="display:grid;gap:6px;grid-template-columns:repeat(${row.length},1fr);min-height:0">`;
    for (const i of row) html += panelHtml(g, i, flip && rows.length > 1 && ri < half);
    html += `</div>`;
  });
  // One column of wide panels (phone upright): the centre button moves to the left edge, off the names and numbers.
  const cx = portrait && rows.every(r => r.length === 1) ? `calc(var(--sal) + 52px)` : '50%';
  html += `</div><button class="center" id="center" style="--cx:${cx}" aria-label="Table menu"><small>TURN</small><b id="turnNo">1</b></button><div id="quickHost"></div>`;
  $('#app').innerHTML = html;
  panelState = [];
  g.seats.forEach((_, i) => bindPanel(i));
  $('#center').onclick = () => { quickOpen = !quickOpen; rollText = ''; refreshPlay(); };
  requestWakeLock();
  clearInterval(timerH); timerH = setInterval(() => { const t = $('.panel.active .timer'); const st = live() && replay(live()); if (t && st) t.textContent = mmss(now() - st.turnStartedAt); }, 1000);
  refreshPlay();
}
const mmss = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${pad2(s % 60)}`; };

function panelHtml(g, i, flip) {
  const seat = g.seats[i], p = player(seat.player), d = deck(seat.deck);
  const tint = d?.colors ? MANA_COLOR[d.colors[0]] : '#9D6BD6';
  const sparks = Array.from({ length: 22 }, (_, k) => `<i style="left:${(k * 37 + 11) % 100}%;animation-duration:${4 + (k * 7) % 6}s;animation-delay:-${(k * 1.3) % 6}s"></i>`).join('');
  const bubbles = Array.from({ length: 24 }, (_, k) => { const s = 6 + (k * 5) % 12; return `<i style="left:${(k * 29 + 7) % 100}%;width:${s}px;height:${s}px;animation-duration:${6 + (k * 3) % 7}s;animation-delay:-${(k * 1.7) % 7}s"></i>`; }).join('');
  return `<div class="panel ${flip ? 'flip' : ''}" id="p${i}" style="--tint:${tint}">
    ${p?.art ? `<img class="art" data-state="normal" src="${artUrl(p, 'normal')}" alt="">` : ''}
    <div class="shade"></div>
    <div class="fx haze"></div><div class="fx bubbles">${bubbles}</div>
    <div class="fx glory"></div><div class="fx sparks">${sparks}</div>
    <div class="fx beat"></div>
    <svg class="fx slash" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>
    <svg class="crown" viewBox="0 0 100 62"><defs><linearGradient id="cg${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFF0A8"/><stop offset=".55" stop-color="#E0A21B"/><stop offset="1" stop-color="#B0760E"/></linearGradient></defs>
      <path d="M2 60 L2 22 L20 37 L35 6 L50 31 L65 6 L80 37 L98 22 L98 60 Z" fill="url(#cg${i})" stroke="#6B4300" stroke-width="2.5"/><rect x="2" y="49" width="96" height="11" fill="#B0760E"/>
      <circle cx="20" cy="54.5" r="4.3" fill="#E0115F"/><circle cx="50" cy="54.5" r="4.3" fill="#1E90FF"/><circle cx="80" cy="54.5" r="4.3" fill="#2ECC71"/>
      <circle cx="2" cy="22" r="3.7" fill="#FFF6D0"/><circle cx="35" cy="6" r="3.7" fill="#FFF6D0"/><circle cx="65" cy="6" r="3.7" fill="#FFF6D0"/><circle cx="98" cy="22" r="3.7" fill="#FFF6D0"/></svg>
    <div class="frame"></div>
    <div class="halves"><div class="minus" data-h="-1"></div><div class="plus" data-h="1"></div></div>
    <div class="lifebox"><div class="life" data-life="${i}">40</div><div class="bubble"></div></div>
    <div class="who">${p?.art ? '' : portraitHtml(seat.player, 38)}<div class="names"><b>${esc(pname(seat.player))}</b>${d ? `<span>${esc(d.title)}</span>` : ''}</div>
      <button class="mini" data-mana="${i}">Mana</button><button class="mini" data-more="${i}" aria-label="Counters">•••</button></div>
    <div class="chips"><div class="c"></div><div class="turnrow" hidden><span class="timer"></span><button class="pill small" data-endturn>End turn ▸</button></div></div>
    <div class="outcover"><b>OUT</b><span class="outwhy"></span><small>Mistake? Tap the centre button, then Undo.</small></div>
  </div>`;
}

/** Tap = one step right away; hold = repeat, 1 a step for the first second, then 5, then 10 (40 → 100+ in a couple of seconds). */
function holdRepeat(el, step) {
  el.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch { }
    step(1); let n = 0, h;
    const tick = () => { step(n < 8 ? 1 : n < 20 ? 5 : 10); n++; h = setTimeout(tick, n < 8 ? 120 : 160); };
    h = setTimeout(tick, 420);
    const stop = () => { clearTimeout(h); el.removeEventListener('pointerup', stop); el.removeEventListener('pointercancel', stop); el.removeEventListener('lostpointercapture', stop); };
    el.addEventListener('pointerup', stop); el.addEventListener('pointercancel', stop); el.addEventListener('lostpointercapture', stop);
  });
  el.addEventListener('contextmenu', e => e.preventDefault());
}

function bindPanel(i) {
  const el = $('#p' + i); panelState[i] = { bubble: 0, bubbleH: null, mana: false };
  const life = d => { event('life', i, d); const ps = panelState[i]; ps.bubble += d; clearTimeout(ps.bubbleH); ps.bubbleH = setTimeout(() => { ps.bubble = 0; refreshPlay(); }, 1600); refreshPlay(); };
  holdRepeat(el.querySelector('.minus'), k => life(-k));
  holdRepeat(el.querySelector('.plus'), k => life(k));
  el.querySelector('.life').addEventListener('click', () => openKeypad(i, life));
  el.querySelector('[data-mana]').addEventListener('click', () => { panelState[i].mana = !panelState[i].mana; refreshPlay(); });
  el.querySelector('[data-more]').addEventListener('click', () => openCounters(i));
  el.querySelector('[data-endturn]').addEventListener('click', () => event('turn'));
  el.querySelector('.outcover').addEventListener('click', () => openCounters(i));
  const img = el.querySelector('.art'); if (img) img.addEventListener('load', () => placeCrown(i));
}

function refreshPlay() {
  const g = live(); if (S.screen !== 'play' || !g || !$('#play')) return;
  const s = replay(g), start = g.startingLife, names = g.seats.map(x => pname(x.player));
  g.seats.forEach((seat, i) => {
    const el = $('#p' + i); if (!el) return;
    const st = s.seats[i], out = isOut(st), ratio = st.life / start;
    const low = !out && ratio <= .3, high = !out && st.life > start, active = s.active === i;
    const worstCmd = Math.max(0, ...Object.values(st.cmd));
    el.classList.toggle('active', active); el.classList.toggle('low', low); el.classList.toggle('high', high); el.classList.toggle('out', out);
    el.classList.toggle('poisoned', st.poison > 0); el.classList.toggle('toxic', st.poison >= 7); el.classList.toggle('monarch', s.monarch === i);
    el.style.setProperty('--beat', `${(450 + 1000 * Math.min(1, Math.max(0, ratio / .3))) / 1000}s`);
    el.style.setProperty('--beatA', (.35 + .4 * (1 - Math.min(1, Math.max(0, ratio / .3)))).toFixed(2));
    el.style.setProperty('--gloryA', (.15 + .25 * Math.min(1, (st.life - start) / start)).toFixed(2));
    el.style.setProperty('--toxA', (.3 + .7 * Math.min(1, st.poison / 10)).toFixed(2));
    el.querySelector('.life').textContent = st.life;
    const ps = panelState[i] || {}; const b = el.querySelector('.bubble');
    b.textContent = ps.bubble ? signed(ps.bubble) : ''; b.className = 'bubble ' + (ps.bubble > 0 ? 'up' : 'down');
    // art for the life state, drained of colour as life falls
    const img = el.querySelector('.art');
    if (img) {
      const want = lifeArt(st.life, start, out);
      if (img.dataset.state !== want) { img.dataset.state = want; swapArt(img, artUrl(player(seat.player), want)); }
      const sat = out ? 0 : ratio < .5 ? Math.min(1, Math.max(0, .35 + ratio * 1.3)) : 1;
      img.style.filter = sat < 1 ? `saturate(${sat.toFixed(2)})` : '';
    }
    // commander damage slashes, on the open background away from the face
    const sl = el.querySelector('.slash'); const nS = worstCmd >= 5 ? Math.min(4, Math.floor(worstCmd / 5)) : 0;
    if (sl.dataset.n != nS) { sl.dataset.n = nS; const a = Math.min(.7, .25 + worstCmd / 21 * .45);
      sl.innerHTML = Array.from({ length: nS }, (_, k) => { const x = 42 + k * 4.5; return `<line x1="${x}" y1="20" x2="${x + 12}" y2="80" stroke="rgba(255,47,69,${a})" stroke-linecap="round" vector-effect="non-scaling-stroke" style="stroke-width:${6 + k}px"/><line x1="${x + .4}" y1="20" x2="${x + 12.4}" y2="80" stroke="rgba(255,255,255,${a * .5})" vector-effect="non-scaling-stroke" style="stroke-width:1.5px"/>`; }).join(''); }
    if (s.monarch === i) placeCrown(i);
    // chips
    const chips = [];
    if (st.poison > 0) chips.push(`☠ ${st.poison}/10`); if (worstCmd > 0) chips.push(`⚔ ${worstCmd}/21`);
    if (s.initiative === i) chips.push('🗝 Initiative'); if (st.blessing) chips.push('🏙 Blessing');
    for (const [k, , short] of COUNTERS) { const v = st.counters[k] || 0; if (v > 0) chips.push(k === 'tax' ? `Tax +${v * 2}` : `${short} ${v}`); }
    const pool = [...MANA].map((c, m) => st.mana[m] > 0 ? `${c}${st.mana[m]}` : '').filter(Boolean).join(' ');
    if (pool) chips.push('Mana ' + pool); if (active && s.storm > 0) chips.push(`Storm ${s.storm}`);
    el.querySelector('.chips .c').textContent = chips.join('   ');
    const tr = el.querySelector('.turnrow'); tr.hidden = !(active && !isOver(s));
    if (active) el.querySelector('.timer').textContent = mmss(now() - s.turnStartedAt);
    el.querySelector('.outwhy').textContent = out ? ({ commander: '21 commander damage', poison: '10 poison', conceded: 'conceded' }[st.outHow] || '0 life') + ` · turn ${st.outTurn}` : '';
    // mana bar
    const mb = el.querySelector('.manabar');
    if (ps.mana && !out) { if (!mb) el.insertAdjacentHTML('beforeend', manaBarHtml(i)); updateManaBar(el, st); }
    else if (mb) mb.remove();
    el.querySelector('[data-mana]').classList.toggle('on', !!ps.mana);
    // open counters panel stays live
    const cp = el.querySelector('.inpanel.counters'); if (cp) fillCounters(cp, i, g, s, names);
  });
  // centre button
  const c = $('#center'); c.className = 'center' + (s.dayNight === 1 ? ' day' : s.dayNight === 2 ? ' night' : ''); $('#turnNo').textContent = s.turn;
  // quick bar
  const qh = $('#quickHost');
  if (quickOpen) {
    qh.innerHTML = `<div class="quick ${$('#center').style.getPropertyValue('--cx') === '50%' ? '' : 'side'}" id="quick">${rollText ? `<div class="roll">${esc(rollText)}</div>` : ''}<div class="qbar">
      <button class="pill sec qtop" data-q="undo">↶ Undo</button>
      <div class="storm qtop"><button class="round" data-q="storm-">−</button><div class="v"><small>STORM</small><b class="${s.storm ? 'on' : ''}">${s.storm}</b></div><button class="round" data-q="storm+">+</button></div>
      <div class="gap"></div>
      <button class="pill sec" data-q="d20">d20</button><button class="pill" data-q="turn">Next turn ▸</button><button class="pill sec" data-q="more">More</button></div>
      <div class="qhint">${esc(names[s.active] || '')}'s turn · tap outside to close</div></div>`;
  } else qh.innerHTML = '';
  if (isOver(s) && overPrompt && !$('#overlay').innerHTML) {
    const left = alive(s)[0];
    dialog(`<h2>Game over?</h2><p class="muted">${left != null ? esc(names[left]) + ' is the last one standing.' : 'Nobody is left standing.'}</p>
      <div class="row"><button class="pill sec" data-act="keepPlaying">Keep playing</button><button class="pill" data-act="toEnd">Record result</button></div>`);
  }
  if (!isOver(s)) overPrompt = true;
}
ACT.keepPlaying = () => { overPrompt = false; closeDialog(); };
ACT.toEnd = () => { closeDialog(); go('end'); };

function swapArt(img, src) {
  const pre = new Image(); pre.onload = () => { img.style.opacity = '0'; setTimeout(() => { img.src = src; img.style.opacity = ''; }, 250); }; pre.src = src;
}
function placeCrown(i) {
  const g = live(); if (!g) return; const el = $('#p' + i), crown = el?.querySelector('.crown'); if (!crown) return;
  const p = player(g.seats[i].player), img = el.querySelector('.art'), W = el.clientWidth, H = el.clientHeight;
  let cx, top, w;
  if (img && img.naturalWidth && p?.face?.length >= 3) {
    const sc = Math.max(W / img.naturalWidth, H / img.naturalHeight);
    const posX = el.clientWidth / el.clientHeight < 1 ? .18 : 0;   // matches object-position
    const ox = (W - img.naturalWidth * sc) * posX;
    cx = ox + p.face[0] * img.naturalWidth * sc; top = p.face[1] * img.naturalHeight * sc; w = p.face[2] * img.naturalWidth * sc;
  } else { cx = W * .2; top = H * .3; w = Math.min(W, H) * .22; }
  // Worn on the head. Near the panel's top edge there's no room above the head: shrink it a little and let only the tips
  // touch the edge, so it never slides down over the eyes.
  let cw = w * 1.05, ch = cw * .62;
  if (top + ch * .35 < ch * .8) { cw *= .85; ch *= .85; }
  const b = Math.max(top + ch * .35, ch * .8);
  Object.assign(crown.style, { left: `${cx - cw / 2}px`, top: `${b - ch}px`, width: `${cw}px`, height: `${ch}px` });
}
addEventListener('resize', () => { if (S.screen === 'play' && live()) { clearTimeout(placeCrown.h); placeCrown.h = setTimeout(() => {
  const portrait = innerHeight > innerWidth; if (portrait !== renderPlay.portrait) { renderPlay.portrait = portrait; renderPlay(); } else live().seats.forEach((_, i) => placeCrown(i)); }, 150); } });

document.addEventListener('click', e => {
  const q = e.target.closest('[data-q]');
  if (q) { const k = q.dataset.q;
    if (k === 'undo') undo(); else if (k === 'storm-') event('storm', -1, -1); else if (k === 'storm+') event('storm', -1, 1);
    else if (k === 'd20') { rollText = '🎲 ' + rint(1, 20); refreshPlay(); } else if (k === 'turn') { quickOpen = false; event('turn'); }
    else if (k === 'more') { quickOpen = false; refreshPlay(); openMenu(); }
    return; }
  if (e.target.id === 'quick' || (e.target.closest('#quick') && !e.target.closest('.qbar'))) { quickOpen = false; refreshPlay(); }
});

function manaBarHtml(i) {
  return `<div class="manabar">${[...MANA].map((c, m) => `<button class="mana ${c}" data-m="${m}">${c}</button>`).join('')}<button class="mana clear" data-mclear aria-label="Empty mana pool">✕</button></div>`;
}
function updateManaBar(el, st) {
  const mb = el.querySelector('.manabar'); if (!mb.dataset.bound) { mb.dataset.bound = 1; bindMana(mb, +el.id.slice(1)); }
  mb.querySelectorAll('.mana').forEach(b => { const m = +b.dataset.m; b.textContent = st.mana[m] > 0 ? st.mana[m] : MANA[m]; b.classList.toggle('has', st.mana[m] > 0); });
}
/** Mana buttons: tap adds one, hold takes one away. */
function bindMana(root, i) {
  root.querySelectorAll('.mana').forEach(b => {
    let h, long;
    b.addEventListener('pointerdown', e => { e.preventDefault(); long = false; h = setTimeout(() => { long = true; event('mana', i, -1, +b.dataset.m); }, 450); });
    b.addEventListener('pointerup', () => { clearTimeout(h); if (!long) event('mana', i, 1, +b.dataset.m); });
    b.addEventListener('pointerleave', () => clearTimeout(h)); b.addEventListener('pointercancel', () => clearTimeout(h));
    b.addEventListener('contextmenu', e => e.preventDefault());
  });
  const c = root.querySelector('[data-mclear]'); if (c) c.addEventListener('click', () => event('manaclear', i));
}

function openKeypad(i, life) {
  const el = $('#p' + i); el.querySelector('.inpanel')?.remove();
  const st = replay(live()).seats[i];
  el.insertAdjacentHTML('beforeend', `<div class="inpanel"><div class="keypad"><div class="readout"><span class="muted">Life ${st.life}</span><div class="entry muted">0</div><span class="muted small hint"></span>
    <div class="row" style="justify-content:center"><button class="pill" data-k="-">− 0</button><button class="pill" data-k="+">+ 0</button></div>
    <div class="row" style="justify-content:center"><button class="pill sec small" data-k="set">Set to 0</button><button class="pill sec small" data-k="x">Cancel</button></div></div>
    <div class="keys">${[...'123456789C0⌫'].map(c => `<button class="${/\d/.test(c) ? '' : 'fn'}" data-key="${c}">${c}</button>`).join('')}</div></div></div>`);
  const box = el.querySelector('.inpanel'); let entry = '';
  const upd = () => { const n = +entry || 0; const en = box.querySelector('.entry'); en.textContent = entry || '0'; en.classList.toggle('muted', !entry);
    box.querySelector('[data-k="-"]').textContent = `− ${n}`; box.querySelector('[data-k="+"]').textContent = `+ ${n}`; box.querySelector('[data-k="set"]').textContent = `Set to ${n}`;
    box.querySelector('[data-k="-"]').disabled = box.querySelector('[data-k="+"]').disabled = !n; box.querySelector('[data-k="set"]').disabled = !entry;
    box.querySelector('.hint').textContent = n ? `→ ${st.life - n} or ${st.life + n}` : ''; };
  box.addEventListener('click', e => {
    const k = e.target.closest('[data-key]')?.dataset.key;
    if (k) { entry = k === 'C' ? '' : k === '⌫' ? entry.slice(0, -1) : (entry + k).replace(/^0+/, '').slice(0, 4); upd(); return; }
    const a = e.target.closest('[data-k]')?.dataset.k; if (!a) return; const n = +entry || 0;
    if (a === '-' && n) life(-n); else if (a === '+' && n) life(n); else if (a === 'set' && entry && n - st.life) life(n - st.life);
    box.remove();
  });
  upd();
}

function openCounters(i) {
  const el = $('#p' + i); el.querySelector('.inpanel')?.remove();
  el.insertAdjacentHTML('beforeend', `<div class="inpanel counters"><div class="row" style="flex-wrap:nowrap;margin-bottom:6px"><b class="grow ellipsis" style="font-size:18px">${esc(pname(live().seats[i].player))}</b><button class="pill small" data-cdone>Done</button></div><div class="scroll"></div></div>`);
  const box = el.querySelector('.inpanel');
  box.addEventListener('click', e => {
    if (e.target.closest('[data-cdone]')) { box.remove(); return; }
    const b = e.target.closest('[data-ev]'); if (!b) return;
    const [k, s, d, v] = JSON.parse(b.dataset.ev); event(k, s, d, v);
  });
  const g = live(); fillCounters(box, i, g, replay(g), g.seats.map(x => pname(x.player)));
}
function fillCounters(box, i, g, s, names) {
  const st = s.seats[i], sc = box.querySelector('.scroll'), y = sc.scrollTop;
  const step = (label, v, ev, warn) => `<div class="stepper"><span class="l">${esc(label)}</span><button data-ev='${JSON.stringify([ev[0], ev[1], -1, ev[2] ?? 0])}'>−</button><span class="v ${warn ? 'warn' : ''}">${v}</span><button data-ev='${JSON.stringify([ev[0], ev[1], 1, ev[2] ?? 0])}'>+</button></div>`;
  let h = step('Life', st.life, ['life', i]) + step('Poison', st.poison, ['poison', i], st.poison >= 7) + `<div class="label">Commander damage taken</div>`;
  g.seats.forEach((o, j) => { if (j === i) return; const cmds = deck(o.deck)?.commanders || [];
    for (let c = 0; c < (cmds.length >= 2 ? 2 : 1); c++) { const v = st.cmd[j * 2 + c] || 0; h += step(`${names[j]}: ${cmds[c] || 'commander'}`, v, ['cmd', i, j * 2 + c], v >= 15); } });
  h += `<div class="label">Counters</div>` + COUNTERS.map(([k, label]) => step(k === 'tax' ? `${label} (casts, +2 each)` : label, st.counters[k] || 0, ['c:' + k, i])).join('');
  h += `<div class="label">Mana pool (emptied at end of turn)</div><div class="row">${[...MANA].map((c, m) => `<button class="mana ${c} ${st.mana[m] ? 'has' : ''}" data-ev='${JSON.stringify(['mana', i, 1, m])}'>${st.mana[m] || c}</button>`).join('')}
    <button class="pill sec small" data-ev='${JSON.stringify(['manaclear', i, 0, 0])}'>Empty</button></div>
    <div class="row"><button class="chip ${st.blessing ? 'on' : ''}" data-ev='${JSON.stringify(['blessing', i, 0, 0])}'>City's blessing</button>
    <button class="chip ${s.monarch === i ? 'on' : ''}" data-ev='${JSON.stringify(['monarch', -1, 0, s.monarch === i ? -1 : i])}'>Monarch 👑</button>
    <button class="chip ${s.initiative === i ? 'on' : ''}" data-ev='${JSON.stringify(['initiative', -1, 0, s.initiative === i ? -1 : i])}'>Initiative 🗝</button></div>
    <button class="pill sec small" data-ev='${JSON.stringify(['concede', i, 0, st.conceded ? 0 : 1])}'>${st.conceded ? 'Undo concede' : 'Concede'}</button>`;
  sc.innerHTML = h; sc.scrollTop = y;
}

function openMenu(view = 'main', result = '') {
  const g = live(); if (!g) return; const s = replay(g), names = g.seats.map(x => pname(x.player));
  const b = (label, act, primary) => `<button class="pill ${primary ? '' : 'sec'}" data-m="${act}">${label}</button>`;
  let body = '';
  if (view === 'log') body = `<div class="log" id="logBox">${g.events.map(e => `<div>${clock(e.t)}  ${esc(describe(e, names))}</div>`).join('') || '<div>Nothing yet.</div>'}</div>${b('Back', 'main')}`;
  else if (view.startsWith('pick:')) { const what = view.slice(5);
    body = `<b>${{ monarch: 'Who is the monarch?', initiative: 'Who has the initiative?', active: 'Whose turn is it?' }[what]}</b><div class="mgrid">${names.map((n, j) => b(esc(n), `set:${what}:${j}`)).join('')}${what !== 'active' ? b('Nobody', `set:${what}:-1`) : ''}</div>`; }
  else if (view === 'quit') body = `<b>Leave this game without a result?</b><p class="muted small">It's kept in the history as abandoned and doesn't count for Elo.</p><div class="row">${b('No', 'main')}${b('Abandon game', 'abandon', true)}</div>`;
  else body = `${result ? `<div class="roll" style="text-align:center">${esc(result)}</div>` : ''}<div class="mgrid">
    ${b('Next turn ▸', 'turn', true)}${b('Undo ↶', 'undo')}${b('Roll d20', 'd20')}${b('Roll d6', 'd6')}${b('Flip coin', 'coin')}
    ${b('Random first player', 'first')}${b('Set whose turn', 'pick:active')}${b('Monarch 👑', 'pick:monarch')}${b('Initiative 🗝', 'pick:initiative')}
    ${b(s.dayNight === 1 ? '☀ Day → Night' : s.dayNight === 2 ? '☾ Night → Day' : 'Start day/night', 'dn')}${b('Day/night off', 'dnoff')}
    ${b('Storm −', 'storm-')}${b('Storm ' + s.storm, 'noop')}${b('Storm +', 'storm+')}
    ${b(S.meta.faceAcross ? 'Panels: all one way' : 'Panels: face across', 'flip')}${b('Game log', 'log')}
    ${b('End game & record', 'end', true)}${b('Home (game stays saved)', 'home')}${b('Abandon game', 'quit')}</div>`;
  dialog(`<div class="row" style="flex-wrap:nowrap"><div class="grow"><h2>Turn ${s.turn} · ${esc(names[s.active])}'s turn</h2><div class="muted small">Game time ${duration(now() - g.startedAt)} · ${g.events.length} changes</div></div><button class="pill sec small" data-act="closeDialog">Close</button></div>${body}`);
  $('.dialog').dataset.menu = '1';
  const lb = $('#logBox'); if (lb) lb.scrollTop = lb.scrollHeight;
}
document.addEventListener('click', e => {
  const m = e.target.closest('.dialog[data-menu] [data-m]'); if (!m) return;
  const a = m.dataset.m, g = live(); if (!g) return; const n = g.seats.length, names = g.seats.map(x => pname(x.player));
  if (a === 'main' || a === 'log' || a === 'quit' || a.startsWith('pick:')) return openMenu(a);
  if (a.startsWith('set:')) { const [, what, v] = a.split(':'); event(what, -1, 0, +v); return openMenu(); }
  const again = r => openMenu('main', r);
  switch (a) {
    case 'turn': event('turn'); return openMenu();
    case 'undo': undo(); return openMenu();
    case 'd20': return again('d20: ' + rint(1, 20));
    case 'd6': return again('d6: ' + rint(1, 6));
    case 'coin': return again(Math.random() < .5 ? 'Heads' : 'Tails');
    case 'first': { const j = rint(0, n - 1); event('active', -1, 0, j); return again(`${names[j]} goes first`); }
    case 'dn': { const s = replay(g); event('daynight', -1, 0, s.dayNight === 1 ? 2 : 1); return openMenu(); }
    case 'dnoff': event('daynight', -1, 0, 0); return openMenu();
    case 'storm-': event('storm', -1, -1); return openMenu();
    case 'storm+': event('storm', -1, 1); return openMenu();
    case 'flip': S.meta.faceAcross = !S.meta.faceAcross; saveMeta(); closeDialog(); renderPlay(); return;
    case 'end': closeDialog(); return go('end');
    case 'home': closeDialog(); return go('home');
    case 'abandon': closeDialog(); return abandon();
  }
});

async function requestWakeLock() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; } }
function releaseWakeLock() { clearInterval(timerH); try { wakeLock?.release(); } catch { } wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.screen === 'play' && live()) requestWakeLock(); });

// ------------------------------------------------------------------ end of game
let END = null;
function renderEnd() {
  const g = live(), s = replay(g);
  if (!END || END.id !== g.id) END = { id: g.id, winners: new Set(alive(s)), method: guessMethod(s, new Set(alive(s))), touched: false };
  const pl = places(s, END.winners), r = ratings();
  const preview = computeElo([...Object.values(S.games).filter(x => x.id !== g.id), { ...g, endedAt: now(), seats: g.seats.map((x, i) => ({ ...x, place: pl[i] })) }]);
  return `${head('Record the result', 'play')}
  <div class="muted">Tap the winner. Pick more than one for a draw. Places for everyone else come from who went out last.</div>
  ${g.seats.map((x, i) => { const st = s.seats[i], d = deck(x.deck), win = END.winners.has(i);
    const ch = Math.round((preview.players.get(x.player)?.elo ?? START_ELO) - (r.players.get(x.player)?.elo ?? START_ELO));
    return `<div class="glass tap ${win ? 'sel' : ''}" data-act="toggleWin" data-i="${i}"><div class="row" style="flex-wrap:nowrap">
      <b style="width:44px;font-size:22px;color:${win ? 'var(--gold)' : 'var(--muted)'}">${win ? '🏆' : '#' + pl[i]}</b>${portraitHtml(x.player, 48, win ? '#FFD98A' : null)}
      <div class="grow"><b>${esc(pname(x.player))}</b><div class="muted small">${esc(d?.title ?? 'no deck')} · life ${st.life}${st.outHow ? ` · out turn ${st.outTurn} (${st.outHow})` : ''}</div></div>
      <b class="small" style="color:${ch >= 0 ? 'var(--good)' : 'var(--bad)'}">Table Elo ${ch >= 0 ? '+' : ''}${ch}</b></div></div>`; }).join('')}
  <div class="h2">How was it won?</div>
  <div class="row">${WIN_METHODS.map(m => `<button class="chip ${END.method === m ? 'on' : ''}" data-act="method" data-v="${m}">${m}</button>`).join('')}</div>
  <div class="muted small">${s.turn} turns · ${duration(now() - g.startedAt)}</div>
  <div class="row"><button class="pill sec grow" data-go="play">Back to game</button><button class="pill grow" data-act="saveGame" ${END.winners.size ? '' : 'disabled'}>Save game</button></div>`;
}
ACT.toggleWin = a => { const i = +a.dataset.i; END.winners.has(i) ? END.winners.delete(i) : END.winners.add(i); if (!END.touched) END.method = guessMethod(replay(live()), END.winners); render(); };
ACT.method = a => { END.method = a.dataset.v; END.touched = true; render(); };
ACT.saveGame = () => { if (END.winners.size) { const w = END.winners, m = END.method; END = null; finish(w, m); } };

// ------------------------------------------------------------------ stats + history
let statTab = 'players';
function renderStats() {
  const r = ratings(), games = Object.values(S.games).filter(g => g.endedAt).sort((a, b) => b.startedAt - a.startedAt);
  let body = '';
  if (statTab === 'players') {
    const rows = [...r.players].sort((a, b) => b[1].elo - a[1].elo);
    body = rows.length ? `<div class="tablewrap"><table class="t"><tr><th>#</th><th>Player</th><th class="n">Elo</th><th class="n">Games</th><th class="n">Won</th></tr>
      ${rows.map(([id, x], i) => `<tr><td>${i + 1}</td><td><div class="row" style="flex-wrap:nowrap">${portraitHtml(id, 30)}${esc(pname(id))}</div></td><td class="n"><b>${Math.round(x.elo)}</b></td><td class="n">${x.games}</td><td class="n">${Math.round(x.wins * 100 / x.games)}%</td></tr>`).join('')}</table></div>`
      : `<div class="muted">No finished games yet. Table Elo starts at 1500 and moves with every recorded game.</div>`;
  } else if (statTab === 'decks') {
    const rows = [...r.decks].sort((a, b) => b[1].elo - a[1].elo);
    body = rows.length ? `<div class="tablewrap"><table class="t"><tr><th>Deck</th><th class="n">Table</th><th class="n">Forge</th><th class="n">Games</th><th class="n">Won</th></tr>
      ${rows.map(([id, x]) => { const d = deck(id); return `<tr><td><b>${esc(d?.title ?? id)}</b> ${pips(d?.colors)}<div class="muted small">${esc(pname(d ? ownerOf(d) : id.split('/')[0]))}</div></td><td class="n"><b>${Math.round(x.elo)}</b></td><td class="n">${d?.forgeElo ?? '—'}</td><td class="n">${x.games}</td><td class="n">${x.wins}</td></tr>`; }).join('')}</table></div>`
      : `<div class="muted">No deck results yet.</div>`;
  } else {
    body = games.length ? games.map(g => { const w = g.seats.filter(x => x.place === 1).map(x => pname(x.player));
      return `<div class="glass tap" data-go="game" data-id="${esc(g.id)}"><div class="row"><b class="grow">${g.voided ? '<span class="muted">(void)</span> ' : ''}${w.length ? '🏆 ' + esc(w.join(' & ')) : esc(g.winMethod || '')}</b><span class="muted small">${dateStr(g.startedAt)}</span></div>
        <div class="muted small">${g.seats.map(x => esc(pname(x.player))).join(' · ')} · ${esc(g.winMethod || '')} · ${g.turns} turns</div></div>`; }).join('')
      : `<div class="muted">No games yet.</div>`;
  }
  return `${head('Stats & history')}<div class="tabs">${[['players', 'Players'], ['decks', 'Decks'], ['games', 'Games']].map(([k, l]) => `<button class="chip ${statTab === k ? 'on' : ''}" data-act="tab" data-v="${k}">${l}</button>`).join('')}</div>${body}`;
}
ACT.tab = a => { statTab = a.dataset.v; render(); };

function renderGameDetail() {
  const g = S.games[S.params.id]; if (!g) { S.screen = 'stats'; return renderStats(); }
  const names = g.seats.map(x => pname(x.player));
  const order = g.seats.map((x, i) => [x, i]).sort((a, b) => (a[0].place ?? 99) - (b[0].place ?? 99));
  return `${head(dateStr(g.startedAt), 'stats')}
  <div class="muted">${g.voided ? '<b style="color:var(--bad)">Void, not counted.</b> ' : ''}${esc(g.winMethod || '')} · ${g.turns} turns · ${duration((g.endedAt || g.updatedAt) - g.startedAt)} · started ${clock(g.startedAt)}</div>
  ${order.map(([x]) => `<div class="glass"><div class="row" style="flex-wrap:nowrap"><b style="width:40px;font-size:20px;color:${x.place === 1 ? 'var(--gold)' : 'var(--muted)'}">${x.place === 1 ? '🏆' : x.place ? '#' + x.place : ''}</b>${portraitHtml(x.player, 44)}
    <div class="grow"><b>${esc(pname(x.player))}</b><div class="muted small">${esc(deck(x.deck)?.title ?? 'no deck')}${x.finalLife != null ? ` · life ${x.finalLife}` : ''}${x.outHow ? ` · out turn ${x.outTurn} (${x.outHow})` : ''}</div></div></div></div>`).join('')}
  <div class="row"><button class="pill" data-act="rematch" data-id="${esc(g.id)}">Rematch</button><button class="pill sec" data-act="toggleVoid" data-id="${esc(g.id)}">${g.voided ? 'Count this game again' : 'Void (don\'t count)'}</button><button class="pill sec" data-act="showLog" data-id="${esc(g.id)}">Game log</button></div>`;
}
ACT.rematch = a => { const g = S.games[a.dataset.id]; S.setupSeats = g.seats.map(x => ({ p: x.player, d: x.deck })); S.setupLife = g.startingLife; go('setup'); };
ACT.toggleVoid = a => { const g = S.games[a.dataset.id]; putGame({ ...g, voided: !g.voided, updatedAt: now() }); render(); };
ACT.showLog = a => { const g = S.games[a.dataset.id], names = g.seats.map(x => pname(x.player));
  dialog(`<h2>Game log</h2><div class="log">${g.events.map(e => `<div>${clock(e.t)}  ${esc(describe(e, names))}</div>`).join('') || 'No changes recorded.'}</div><div class="row"><button class="pill" data-act="closeDialog">Close</button></div>`); };

// ------------------------------------------------------------------ sync + settings
function renderSettings() {
  const games = Object.values(S.games);
  return `${head('Sync & settings')}
  <div class="glass"><div class="label">Decks & Elo</div><p class="muted small">New players, decks and Forge Elo come from the rankings site on their own whenever the app opens with signal (every few hours). Pull now to get them straight away. Nothing is ever deleted; decks that left Forge are marked retired.</p>
    <button class="pill" data-act="pullWeb">Pull from website</button> <span class="muted small">${S.library.decks.length} decks · updated ${S.library.updatedAt ? dateStr(S.library.updatedAt) : 'never'}</span></div>
  <div class="glass"><div class="label">Backup file</div><p class="muted small">Your ${games.length} game${games.length === 1 ? '' : 's'} live on this device only. Save a backup file, or load one from another phone. Loading the same file twice never makes duplicates.</p>
    <div class="row"><button class="pill sec" data-act="exportFile">Save backup file</button><label class="pill sec" style="cursor:pointer">Load backup file<input type="file" accept=".json,application/json" id="importFile" hidden></label></div></div>
  <div class="glass"><div class="label">Home screen</div><p class="muted small">${isStandalone() ? 'Running as an installed app.' : 'Install it so it opens full screen and works offline.'}</p><button class="pill sec" data-act="install">How to add it to your home screen</button></div>
  <div class="glass"><div class="label">Android tablet</div><p class="muted small">There's also an Android app with the same games and Elo.</p><a class="pill sec" style="display:inline-block;text-decoration:none" href="../">Download page</a></div>
  <div class="glass"><div class="label">This device</div><p class="muted small">App version 0.2.0 (web 20261202-565068ec) · device ${esc(S.meta.device)}</p><button class="pill sec small" data-act="checkUpdate">Check for updates</button> <button class="pill sec small" data-act="wipe">Erase data on this device…</button></div>`;
}
ACT.pullWeb = async a => { a.disabled = true; a.textContent = 'Pulling…'; try { toast(await pullWebsite(), 5000); } catch (e) { toast('Could not reach the website. Try again with signal.'); } render(); };
ACT.exportFile = async () => {
  const data = { format: 'stromotable-backup-1', exportedAt: now(), device: S.meta.device,
    players: S.library.players.filter(p => p.local), decks: S.library.decks.filter(d => d.local), games: Object.values(S.games) };
  const name = `stromo-table-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Stromo Table backup' }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
};
document.addEventListener('change', async e => {
  if (e.target.id !== 'importFile' || !e.target.files[0]) return;
  try {
    const d = JSON.parse(await e.target.files[0].text());
    const games = Array.isArray(d) ? d : d.games || (d.format === 'stromotable-game-1' ? [d] : []);
    const ok = games.filter(g => g && g.id && Array.isArray(g.seats) && g.startedAt);
    let np = 0, nd = 0;
    for (const p of d.players || []) if (p.id && !player(p.id)) { S.library.players.push(p); np++; }
    for (const x of d.decks || []) if (x.id && !deck(x.id)) { S.library.decks.push(x); nd++; }
    if (np || nd) saveLibrary();
    const { changed, s } = mergeGames(S.games, ok); changed.forEach(putGame); dedupePlayers();
    if (!S.liveId) { const lv = Object.values(S.games).filter(g => !g.endedAt).sort((a, b) => b.updatedAt - a.updatedAt)[0]; S.liveId = lv?.id || null; }
    toast(`Games: ${s.added} new, ${s.updated} updated, ${s.unchanged + s.dup} already here.` + (np + nd ? ` ${np} guests, ${nd} decks added.` : ''), 5000);
  } catch { toast('That file is not a Stromo Table backup.'); }
  render();
});
ACT.wipe = () => dialog(`<h2>Erase everything on this device?</h2><p class="muted">All games, guests and decks saved in this browser are deleted. Save a backup file first if you want to keep them.</p>
  <div class="row"><button class="pill sec" data-act="closeDialog">Cancel</button><button class="pill" data-act="wipeYes">Erase</button></div>`);
ACT.wipeYes = () => { try { Object.keys(localStorage).filter(k => k.startsWith('st.')).forEach(k => localStorage.removeItem(k)); } catch { } location.reload(); };
ACT.checkUpdate = async () => { const reg = await navigator.serviceWorker?.getRegistration(); if (!reg) { toast('Updates arrive automatically when you are online.'); return; }
  await reg.update().catch(() => { }); if (reg.waiting) showUpdate(reg.waiting); else toast('You have the newest version.'); };

// ------------------------------------------------------------------ service worker (offline + updates)
function showUpdate(worker) {
  if (S.screen === 'play') { worker.postMessage('skipWaiting'); return; }   // apply quietly next load; never interrupt a game
  const t = $('#toast'); t.innerHTML = 'A new version is ready. <button class="pill small" id="upd">Update</button>'; t.classList.add('show'); t.style.pointerEvents = 'auto';
  $('#upd').onclick = () => worker.postMessage('skipWaiting');
}
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (reloaded || S.screen === 'play') return; reloaded = true; location.reload(); });
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => { const w = reg.installing; w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(w); }); });
  }).catch(() => { });
}

// ------------------------------------------------------------------ boot
(async function boot() {
  loadAll();
  try { navigator.storage?.persist?.(); } catch { }
  dedupePlayers();
  const h = location.hash.slice(1);
  S.screen = (h === 'play' && live()) ? 'play' : ['setup', 'stats', 'settings'].includes(h) ? h : 'home';
  history.replaceState({ screen: S.screen, params: {} }, '', S.screen === 'home' ? location.pathname : '#' + S.screen);
  render();
  await loadSeed();
  if (S.screen !== 'play') render();
  autoPull();
})();
