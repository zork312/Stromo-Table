/* Stromo Table web app (stromoverse.com/magic/table/app/).
 * A port of the Android app (A:\Dev\StromoTable\app): same data model, ids, game engine, Elo and merge rules,
 * so a game is the same JSON on both. Offline-first: everything lives in this browser's localStorage;
 * the service worker (sw.js) keeps the app and the art cached so it works with no signal at the table.
 */
'use strict';

// ------------------------------------------------------------------ constants
const MANA = 'WUBRGC';
const COUNTERS = [['tax', 'Commander tax', 'Tax'], ['energy', 'Energy', 'En'], ['exp', 'Experience', 'Exp'],
  ['rad', 'Rad', 'Rad'], ['ticket', 'Tickets', 'Tix'], ['acorn', 'Acorns', 'Ac'], ['mill', 'Cards milled', 'Milled']];
// What kind of life loss it was (tagged on a life event as e.ty; e.src is the seat that caused it, -2 = nobody / themselves).
const DMG_TYPES = [['combat', 'Combat'], ['burn', 'Noncombat damage'], ['drain', 'Life loss / drain'], ['paid', 'Paid life (self)']];
const dmgLabel = k => k === 'cmd' ? 'Commander' : (DMG_TYPES.find(x => x[0] === k) || [0, 'Untagged'])[1];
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
const seatInit = life => ({ life, poison: 0, counters: {}, cmd: {}, mana: [0, 0, 0, 0, 0, 0], blessing: false, conceded: false, milled: false, outOrder: null, outTurn: null, outHow: null });
const deadHow = st => st.conceded ? 'conceded' : st.milled ? 'mill' : Object.values(st.cmd).some(v => v >= 21) ? 'commander' : st.poison >= 10 ? 'poison' : st.life <= 0 ? 'life' : null;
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
  else if (k === 'seats') x = { ...s, active: Math.min(n - 1, Math.max(0, e.v)) };   // after a reseat: keep the same player's turn
  else if (k === 'decked') x = { ...s, seats: seat(st => ({ ...st, milled: e.v === 1 })) };
  else if (k === 'krark') x = e.x?.st ? { ...s, storm: s.storm + 1 } : s;   // a cast with Krark triggers; copies never add storm
  // Combat damage to the monarch or the player with the initiative hands it to the attacker: a life loss tagged
  // as combat from another player, or commander damage. Derived in the replay, so tagging a loss later still moves it.
  const hit = (k === 'life' && e.d < 0 && e.ty === 'combat' && e.src >= 0 && e.src < n) ? e.src : (k === 'cmd' && e.d > 0) ? Math.floor(e.v / 2) : -1;
  if (hit >= 0 && hit !== e.s && (x.monarch === e.s || x.initiative === e.s)) {
    x = { ...x, monarch: x.monarch === e.s ? hit : x.monarch, initiative: x.initiative === e.s ? hit : x.initiative };
  }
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
  if (hows.includes('commander')) return 'Commander damage'; if (hows.includes('mill')) return 'Mill'; if (hows.includes('poison')) return 'Poison'; return 'Combat';
}
const srcName = (e, names) => e.src == null ? '' : e.src === -2 ? 'self' : names[e.src] ?? '?';
function tagText(e, names) {
  if (e.src == null && !e.ty) return '';
  return ` (${[e.ty && dmgLabel(e.ty).toLowerCase(), e.src != null && (e.src === -2 ? 'self' : 'from ' + srcName(e, names))].filter(Boolean).join(', ')})`;
}
function coinStr(e) { return (e.x?.f || []).map(w => w ? 'W' : 'L').join(' '); }
function describe(e, names) {
  const who = names[e.s] ?? '';
  if (e.k === 'life') return `${who} life ${signed(e.d)}${tagText(e, names)}`;
  if (e.k === 'poison') return `${who} poison ${signed(e.d)}${tagText(e, names)}`;
  if (e.k === 'c:mill') return `${who} milled ${signed(e.d)}${tagText(e, names)}`;
  if (e.k === 'decked') return e.v === 1 ? `${who} decked out (mill)${e.src != null ? ' by ' + srcName(e, names) : ''}` : `${who} not decked after all`;
  if (e.k === 'krark') return `${who} cast with ${(e.x?.f || []).length} Krark trigger${(e.x?.f || []).length === 1 ? '' : 's'}${e.x?.th ? `, ${e.x.th} Thumb${e.x.th > 1 ? 's' : ''}` : ''}: ${coinStr(e)} → ${e.d} cop${e.d === 1 ? 'y' : 'ies'}${e.v ? ', back to hand' : ''}`;
  if (e.k === 'tokens' && e.x?.each) return `${who} made ${e.x.each} each of Clue, Food and Treasure (${e.d} tokens, ${e.x.manu} Academy Manufactor${e.x.manu > 1 ? 's' : ''}, from ${e.x.base})`;
  if (e.k === 'tokens') return `${who} made ${e.d} ${(e.x?.type || 'token').toLowerCase()}${e.d === 1 ? '' : 's'}${e.x && e.d !== e.x.base ? ` (from ${e.x.base})` : ''}`;
  if (e.k === 'flip') return `${who} flipped a coin: ${e.d ? 'won' : 'lost'}`;
  if (e.k === 'seats') return 'Seats rearranged';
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
  const list = games.filter(g => g.endedAt && !g.voided && !g.test).sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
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
function event(k, s = -1, d = 0, v = 0, extra = null) {
  const g = live(); if (!g) return;
  const t = now(), last = g.events[g.events.length - 1];
  let events;
  // Quick taps/holds on the same life total within 1.5 s become one change, so one Undo takes back the whole swing.
  // (Not across a change of direction once tagged, and only with the same source.)
  if (k === 'life' && last && last.k === 'life' && last.s === s && t - last.t < 1500 && (extra?.src ?? null) === (last.src ?? null) && !(last.ty && Math.sign(d) !== Math.sign(last.d))) {
    const sum = last.d + d;
    events = sum === 0 ? g.events.slice(0, -1) : [...g.events.slice(0, -1), { ...last, t, d: sum }];
  } else events = [...g.events, { t, k, s, d, v, ...(extra || {}) }];
  putGame({ ...g, events, updatedAt: t }); if (k === 'life' || k === 'cmd') noteHandoff(g, live());
  refreshPlay();
}
/** Says so when combat damage just moved the monarch or the initiative. */
function noteHandoff(before, after) {
  if (!before || !after) return; const a = replay(before), b = replay(after), nm = i => pname(after.seats[i]?.player);
  const msg = [b.monarch !== a.monarch && b.monarch >= 0 && `${nm(b.monarch)} is the monarch 👑`, b.initiative !== a.initiative && b.initiative >= 0 && `${nm(b.initiative)} takes the initiative 🗝`].filter(Boolean);
  if (msg.length) toast(msg.join(' · '));
}
/** Adds a source/type tag to an event already in the log (it doesn't change any totals, so it isn't an Undo step). */
function tagEvent(idx, patch) {
  const g = live(); if (!g || !g.events[idx]) return;
  const events = g.events.slice(); const e = { ...events[idx], ...patch };
  for (const k of Object.keys(patch)) if (patch[k] == null) delete e[k];
  events[idx] = e; putGame({ ...g, events, updatedAt: now() }); noteHandoff(g, live()); refreshPlay();
}
/** Moves seats around mid-game. order[newSeat] = oldSeat. Every event is renumbered, so the replay stays the same game. */
function reseat(g, order) {
  const m = []; order.forEach((old, nw) => m[old] = nw);
  const mv = x => x >= 0 && m[x] != null ? m[x] : x;
  const events = g.events.map(e => {
    const n = { ...e, s: mv(e.s) };
    if (e.src != null && e.src >= 0) n.src = mv(e.src);
    if (e.k === 'cmd') n.v = mv(Math.floor(e.v / 2)) * 2 + e.v % 2;
    if (['active', 'monarch', 'initiative', 'seats'].includes(e.k) && e.v >= 0) n.v = mv(e.v);
    return n;
  });
  const was = replay(g).active;
  if (g.events.length || mv(was) !== was) events.push({ t: now(), k: 'seats', s: -1, d: 0, v: mv(was) });
  return { ...g, seats: order.map(o => g.seats[o]), events, updatedAt: now() };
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
  document.documentElement.style.overflow = ''; document.documentElement.classList.remove('rot');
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
  const counted = Object.values(S.games).filter(x => x.endedAt && !x.voided && !x.test).length;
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
function dialog(html) { dialog.t = now(); $('#overlay').innerHTML = `<div class="dim" data-act="dimClose"><div class="dialog" role="dialog" aria-modal="true">${html}</div></div>`; }
function closeDialog() { const had = !!$('#overlay').innerHTML; $('#overlay').innerHTML = ''; if (had && S.screen === 'play' && live()) refreshPlay(); }
ACT.closeDialog = closeDialog;
ACT.dimClose = (a, e) => { if (e.target === a && now() - (dialog.t || 0) > 450) closeDialog(); };   // not a tap that lands as the dialog opens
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
  ${seats.length >= 2 ? `<div class="glass"><div class="row"><div class="label grow">Seats · clockwise ↻</div>
      <button class="pill sec small" data-act="seatRot">↻ Rotate</button><button class="pill sec small" data-act="seatShuffle">Shuffle</button></div>
    <div class="muted small">${setupPick >= 0 ? `Now tap where <b>${esc(pname(seats[setupPick].p))}</b> should sit.` : 'Tap two players to swap seats. This is how the screen will be laid out.'}</div>
    ${seats.length >= 5 ? `<div class="row"><span class="muted small" style="font-weight:600">Table</span>${shapeChips(k => `data-act="shape" data-v="${k}"`)}</div>` : ''}
    ${seatMapHtml(seats.map(x => pname(x.p)), setupPick, i => `data-act="seatSwap" data-i="${i}"`)}</div>` : ''}
  ${spread != null ? `<div class="spread" style="color:${spread <= 60 ? 'var(--good)' : spread <= 150 ? 'var(--warn)' : 'var(--bad)'}">Spread: ${spread} Elo between the strongest and weakest deck</div>` : ''}
  <div class="footer-btn"><button class="pill block" style="font-size:21px;padding:16px" data-act="start" ${seats.length < 2 ? 'disabled' : ''}>${seats.length < 2 ? 'Pick at least 2 players' : 'Start game'}</button></div>`;
}
let setupPick = -1;
ACT.seatSwap = a => { const j = +a.dataset.i, L = S.setupSeats;
  if (setupPick < 0) setupPick = j; else if (setupPick === j) setupPick = -1; else { [L[setupPick], L[j]] = [L[j], L[setupPick]]; setupPick = -1; }
  const y = scrollY; render(); scrollTo(0, y); };
ACT.seatRot = () => { const L = S.setupSeats; if (L.length) L.unshift(L.pop()); setupPick = -1; const y = scrollY; render(); scrollTo(0, y); };
ACT.seatShuffle = () => { const L = S.setupSeats; for (let k = L.length - 1; k > 0; k--) { const r = rint(0, k); [L[k], L[r]] = [L[r], L[k]]; } setupPick = -1; const y = scrollY; render(); scrollTo(0, y); };
ACT.togglePlayer = a => { setupPick = -1; const id = a.dataset.id, i = S.setupSeats.findIndex(x => x.p === id); if (i >= 0) S.setupSeats.splice(i, 1); else if (S.setupSeats.length < 6) S.setupSeats.push({ p: id, d: null }); else toast('Six players max.'); render(); };
ACT.addGuest = () => askText('Guest player', 'Name', n => { const p = addPlayer(n); if (S.setupSeats.length < 6) S.setupSeats.push({ p: p.id, d: null }); closeDialog(); render(); });
ACT.shape = a => { S.meta.shape = a.dataset.v; saveMeta(); const y = scrollY; render(); scrollTo(0, y); };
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

// Seats go clockwise around the phone: along the top row left to right, then back along the bottom row right to left
// (upright: down the right column and back up the left). Turns follow seat numbers, so play goes clockwise.
// 5 and 6 players: by default one wide seat at the end of the table (6: at both ends) around a 2×2 in the middle;
// "Long sides" keeps everyone on the two long sides (3 + 2, 3 + 3). End seats (and, phone upright, side seats) are
// turned to face their player: rot is the panel's turn in degrees, clockwise.
// Cells: [seat, row, col, rowSpan, colSpan, rot]. cx/cy put the centre button where the middle seats meet.
const tableShape = () => S.meta.shape || 'ends';
function layout(n, portrait) {
  const ends = tableShape() !== 'sides';
  const L = (rows, cols, cells, cx = 50, cy = 50) => ({ rows, cols, cx, cy, cells: cells.map(([i, r, c, rs = 1, cs = 1, rot = 0]) => ({ i, r, c, rs, cs, rot })) });
  if (portrait) {
    if (n === 3) return L(2, 2, [[0, 0, 0], [1, 0, 1], [2, 1, 0, 1, 2]]);
    if (n === 4) return L(2, 2, [[0, 0, 0, 1, 1, 90], [1, 0, 1, 1, 1, 270], [2, 1, 1, 1, 1, 270], [3, 1, 0, 1, 1, 90]]);
    if (n === 5 && ends) return L(3, 2, [[0, 0, 0, 1, 2, 180], [1, 1, 1, 1, 1, 270], [2, 2, 1, 1, 1, 270], [3, 2, 0, 1, 1, 90], [4, 1, 0, 1, 1, 90]], 50, 66.67);
    if (n === 5) return L(6, 2, [[0, 0, 1, 2, 1, 270], [1, 2, 1, 2, 1, 270], [2, 4, 1, 2, 1, 270], [3, 3, 0, 3, 1, 90], [4, 0, 0, 3, 1, 90]]);
    if (n === 6 && ends) return L(4, 2, [[0, 0, 0, 1, 2, 180], [1, 1, 1, 1, 1, 270], [2, 2, 1, 1, 1, 270], [3, 3, 0, 1, 2], [4, 2, 0, 1, 1, 90], [5, 1, 0, 1, 1, 90]]);
    if (n === 6) return L(3, 2, [[0, 0, 1, 1, 1, 270], [1, 1, 1, 1, 1, 270], [2, 2, 1, 1, 1, 270], [3, 2, 0, 1, 1, 90], [4, 1, 0, 1, 1, 90], [5, 0, 0, 1, 1, 90]], 50, 66.67);
    return L(2, 1, [[0, 0, 0], [1, 1, 0]]);
  }
  if (n === 3) return L(2, 2, [[0, 0, 0], [1, 0, 1], [2, 1, 0, 1, 2]]);
  if (n === 4) return L(2, 2, [[0, 0, 0], [1, 0, 1], [2, 1, 1], [3, 1, 0]]);
  if (n === 5 && ends) return L(2, 3, [[0, 0, 0, 2, 1, 90], [1, 0, 1], [2, 0, 2], [3, 1, 2], [4, 1, 1]], 66.67);
  if (n === 5) return L(2, 6, [[0, 0, 0, 1, 2], [1, 0, 2, 1, 2], [2, 0, 4, 1, 2], [3, 1, 3, 1, 3], [4, 1, 0, 1, 3]]);
  if (n === 6 && ends) return L(2, 4, [[0, 0, 0, 2, 1, 90], [1, 0, 1], [2, 0, 2], [3, 0, 3, 2, 1, 270], [4, 1, 2], [5, 1, 1]]);
  if (n === 6) return L(2, 3, [[0, 0, 0], [1, 0, 1], [2, 0, 2], [3, 1, 2], [4, 1, 1], [5, 1, 0]], 66.67);
  return L(2, 1, [[0, 0, 0], [1, 1, 0]]);
}
const SHAPES = [['ends', 'End seats + 2×2'], ['sides', 'Long sides only']];
const shapeChips = attr => SHAPES.map(([k, l]) => `<button class="chip ${tableShape() === k ? 'on' : ''}" ${attr(k)}>${l}</button>`).join('');
const cellStyle = c => `grid-row:${c.r + 1}/span ${c.rs};grid-column:${c.c + 1}/span ${c.cs}`;
// Landscape by default: with the phone upright (or rotation locked), the play screen is turned sideways in CSS.
const orientPref = () => S.meta.orient || 'landscape';
const wantRot = () => S.screen === 'play' && !!live() && orientPref() === 'landscape' && innerHeight > innerWidth;
function applyRot() {
  const r = wantRot(), el = document.documentElement;
  el.classList.toggle('rot', r); el.style.setProperty('--vw', innerWidth + 'px'); el.style.setProperty('--vh', innerHeight + 'px');
  return r;
}
function tryLockLandscape() {
  if (orientPref() !== 'landscape' || !isStandalone()) return;
  try { screen.orientation?.lock?.('landscape').catch(() => { }); } catch { }
}

function renderPlay() {
  const g = live(); const n = g.seats.length;
  document.documentElement.style.overflow = 'hidden';
  const rot = applyRot(); tryLockLandscape();
  const portrait = !rot && innerHeight > innerWidth; renderPlay.portrait = portrait; renderPlay.rot = rot;
  const L = layout(n, portrait);
  const flip = !!S.meta.faceAcross;
  // "Top row faces across": seats in the top row that aren't already turned for an end or a side face the other way.
  let html = `<div class="play" id="play" style="grid-template-rows:repeat(${L.rows},minmax(0,1fr));grid-template-columns:repeat(${L.cols},minmax(0,1fr))">`;
  for (const c of L.cells) {
    const rot = c.rot || (flip && L.rows > 1 && c.r === 0 && c.rs < L.rows ? 180 : 0);
    html += `<div class="slot" style="${cellStyle(c)}">${panelHtml(g, c.i, rot)}</div>`;
  }
  // One column of wide panels (phone upright): the centre button moves to the left edge, off the names and numbers.
  const cx = L.cols === 1 ? `calc(var(--sal) + 60px)` : L.cx + '%';
  html += `</div><button class="center" id="center" style="--cx:${cx};--cy:${L.cy}%" aria-label="Table menu"><small>TURN ↻</small><b id="turnNo">1</b></button><div id="quickHost"></div>`;
  $('#app').innerHTML = html;
  panelState = [];
  g.seats.forEach((_, i) => bindPanel(i));
  bindCenter($('#center'));
  requestWakeLock();
  clearInterval(timerH); timerH = setInterval(() => { const t = $('.panel.active .timer'); const st = live() && replay(live()); if (t && st) t.textContent = mmss(now() - st.turnStartedAt); }, 1000);
  refreshPlay();
}
// Centre button: tap = table menu, double-tap = next turn, hold = undo the last change (says what it undid).
function bindCenter(c) {
  let h = null, held = false, single = null;
  c.addEventListener('pointerdown', e => { e.preventDefault(); held = false; clearTimeout(h); h = setTimeout(() => {
    held = true; const g = live(), last = g?.events.at(-1);
    if (!last) { toast('Nothing to undo.'); return; }
    const txt = describe(last, g.seats.map(x => pname(x.player))); undo(); toast('Undid: ' + txt); navigator.vibrate?.(30);
  }, 800); });
  const cancel = () => clearTimeout(h);
  c.addEventListener('pointerleave', cancel); c.addEventListener('pointercancel', cancel);
  // Double-tap = the second press comes within 400 ms of the first release (however long each press is).
  // Taps right after a double-tap are ignored, so a habit third tap doesn't open the menu over the table.
  let lastUp = 0, quietUntil = 0, second = false, quiet = false;
  c.addEventListener('pointerdown', () => { const t = now(); quiet = t < quietUntil; second = !quiet && t - lastUp < 400 && !!single; if (second) { clearTimeout(single); single = null; } }, true);   // a second press, however long, never lets the menu open under it
  c.addEventListener('pointerup', () => {
    clearTimeout(h); if (held) return;
    const t = now(); if (quiet) return;
    if (second) { lastUp = 0; quietUntil = t + 350; event('turn'); const s = replay(live()); toast(`Next turn: ${pname(live().seats[s.active].player)}`, 1500); return; }
    lastUp = t; clearTimeout(single); single = setTimeout(() => { single = null; openMenu('turn'); }, 400);
  });
  c.addEventListener('contextmenu', e => e.preventDefault());
}
const mmss = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${pad2(s % 60)}`; };

function panelHtml(g, i, rot = 0) {
  const seat = g.seats[i], p = player(seat.player), d = deck(seat.deck);
  const tint = d?.colors ? MANA_COLOR[d.colors[0]] : '#9D6BD6';
  const sparks = Array.from({ length: 22 }, (_, k) => `<i style="left:${(k * 37 + 11) % 100}%;animation-duration:${4 + (k * 7) % 6}s;animation-delay:-${(k * 1.3) % 6}s"></i>`).join('');
  const bubbles = Array.from({ length: 24 }, (_, k) => { const s = 6 + (k * 5) % 12; return `<i style="left:${(k * 29 + 7) % 100}%;width:${s}px;height:${s}px;animation-duration:${6 + (k * 3) % 7}s;animation-delay:-${(k * 1.7) % 7}s"></i>`; }).join('');
  return `<div class="panel ${rot === 180 ? 'flip' : rot ? 'turned' : ''}" id="p${i}" data-rot="${rot}" style="--tint:${tint};--rot:${rot}deg">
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
    <div class="swipehint"></div><div class="lifebox"><div class="life" data-life="${i}">40</div><div class="bubble"></div><button class="tagbtn" data-tag="${i}" hidden>Who? 🏷</button></div>
    <div class="who">${p?.art ? '' : portraitHtml(seat.player, 38)}<div class="names"><b>${esc(pname(seat.player))}</b>${d ? `<span>${esc(d.title)}</span>` : ''}</div>
      <button class="mini" data-mana="${i}">Mana</button><button class="mini" data-more="${i}" aria-label="Counters">•••</button></div>
    <div class="chips"><div class="cmds"></div><div class="c"></div><div class="turnrow" hidden><span class="timer"></span><span class="yourturn">▸ turn</span></div></div>
    <div class="outcover"><b>OUT</b><span class="outwhy"></span><small>Mistake? Tap the centre button, then Undo.</small></div>
  </div>`;
}

/** Tap = one step (on release); hold = repeat, 1 a step for the first second, then 5, then 10 (40 → 100+ in a couple of seconds).
 *  Drag off the spot instead = a damage gesture from this player (see dragStart).
 *  Taps and holds only count in the life zone: not in the strip along the top of the panel (names, Mana, •••) and not
 *  in a ring around the centre button. A drag or pull can start anywhere. A hold that turns into a drag gives its
 *  change back (however long it ran), so resting a finger before a swipe never costs a life. */
const HOLD_MS = 500, HOLD_SLOP = 12, TOP_BAND = .2, CENTER_CLEAR = 30;
function tapZone(seat, x, y) {
  const c = $('#center')?.getBoundingClientRect();
  if (c && Math.hypot(x - (c.left + c.width / 2), y - (c.top + c.height / 2)) < c.width / 2 + CENTER_CLEAR) return false;
  const el = $('#p' + seat), r = el?.getBoundingClientRect(); if (!r || !r.width) return true;
  for (const e of el.querySelectorAll('.chips .cmds, .chips .c')) { const b = e.getBoundingClientRect();   // the commander pills and chips aren't life buttons
    if (b.width && e.textContent.trim() && x >= b.left - 6 && x <= b.right + 6 && y >= b.top - 6 && y <= b.bottom + 6) return false; }
  const fx = (x - r.left) / r.width, fy = (y - r.top) / r.height;
  const turn = ((renderPlay.rot ? 90 : 0) + (+el.dataset.rot || 0)) % 360;   // how far the panel's content is turned on the screen
  const fromTop = { 0: fy, 90: 1 - fx, 180: 1 - fy, 270: fx }[turn];
  return fromTop >= TOP_BAND;
}
function holdRepeat(el, step, seat) {
  el.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch { }
    const x0 = e.clientX, y0 = e.clientY, zone = tapZone(seat, x0, y0);
    let n = 0, h, held = false, drag = null, sum = 0, far = 0;
    const go = k => { sum += k; step(k); };
    const tick = () => { if (!held) { held = true; go(1); } go(n < 10 ? 1 : n < 20 ? 5 : 10); n++; h = setTimeout(tick, n < 10 ? 150 : 170); };
    if (zone) h = setTimeout(tick, HOLD_MS);
    const move = ev => {
      const dist = Math.hypot(ev.clientX - x0, ev.clientY - y0); far = Math.max(far, dist);
      if (!drag && !held && dist > HOLD_SLOP) clearTimeout(h);   // moving means it isn't a hold
      if (!drag && held) {
        if (dist <= DRAG_PX + 8) return;
        clearTimeout(h); step(-sum); sum = 0; held = false;        // rested, then swiped: take the hold back, it's a drag
        drag = dragStart(seat, x0, y0);
      }
      if (!drag && dist > DRAG_PX) { clearTimeout(h); drag = dragStart(seat, x0, y0); }
      if (drag) dragMove(drag, ev.clientX, ev.clientY);
    };
    const stop = ev => {
      clearTimeout(h);
      for (const t of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) el.removeEventListener(t, t === 'pointermove' ? move : stop);
      if (drag) dragEnd(drag, ev.type === 'pointerup'); else if (!held && zone && far <= DRAG_PX && ev.type === 'pointerup') step(1);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', stop); el.addEventListener('pointercancel', stop); el.addEventListener('lostpointercapture', stop);
  });
  el.addEventListener('contextmenu', e => e.preventDefault());
}

// ------------------------------------------------------------------ drags: pull for ±10, or drag onto others for damage
// One rule keeps them apart: what counts is where the finger is when it lets go and whether it ever entered another
// player's panel. Stay inside your own panel and pull up or down: life ±10 per step (the number shows before you let go).
// Enter another panel: it becomes a damage drag (line + red targets), and the ±10 is dropped. Sideways or short moves
// inside your own panel do nothing. Hold still: the usual hold-to-repeat, and no drag can start after that.
const DRAG_PX = 22, PULL_MIN = 34, PULL_STEP = 55;
function toLocal(x, y) { return renderPlay.rot ? [y, innerWidth - x] : [x, y]; }
// A panel only counts once the finger is EDGE_PX inside it, so a pull that wobbles over an edge stays a pull.
const EDGE_PX = 18;
function panelAt(x, y, edge = 0) {
  const p = document.elementFromPoint(x, y)?.closest('.panel'); if (!p) return -1;
  if (edge) { const ok = [[edge, 0], [-edge, 0], [0, edge], [0, -edge]].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.closest('.panel') === p); if (!ok) return -1; }
  return +p.id.slice(1);
}
const pullAxes = rot => ({ 90: [[1, 0], [0, 1]], 180: [[0, 1], [-1, 0]], 270: [[-1, 0], [0, -1]] }[rot] || [[0, -1], [1, 0]]);
function dragStart(src, x, y) {
  const play = $('#play'); play.insertAdjacentHTML('beforeend', `<svg class="dragline"><polyline points=""/></svg>`);
  return { src, pts: [toLocal(x, y)], targets: [], left: false, circle: false, pull: 0, rot: +$('#p' + src).dataset.rot || 0, line: play.querySelector('.dragline polyline') };
}
function pullHint(d, show) {
  const h = $('#p' + d.src + ' .swipehint'); if (!h) return;
  h.textContent = show && d.pull ? `${d.pull > 0 ? '▲ +' : '▼ −'}${Math.abs(d.pull)}` : ''; h.className = 'swipehint' + (show && d.pull ? (d.pull > 0 ? ' up' : ' down') : '');
}
function dragMove(d, x, y) {
  const lp = toLocal(x, y); d.pts.push(lp);
  const i = panelAt(x, y, EDGE_PX);
  if (!d.left && i >= 0 && i !== d.src) { d.left = true; d.pull = 0; pullHint(d, false); $('#p' + d.src).classList.add('dragsrc'); }
  if (!d.left) {
    // "Up" is up for the player the panel faces (a turned end seat pulls towards the middle of the table).
    const [up, side] = pullAxes(d.rot), mx = lp[0] - d.pts[0][0], my = lp[1] - d.pts[0][1];
    const dy = mx * up[0] + my * up[1], dx = mx * side[0] + my * side[1];
    d.pull = Math.abs(dy) >= PULL_MIN && Math.abs(dy) > Math.abs(dx) ? Math.sign(dy) * 10 * (1 + Math.floor((Math.abs(dy) - PULL_MIN) / PULL_STEP)) : 0;
    pullHint(d, true); return;
  }
  d.line.setAttribute('points', d.pts.map(p => p.join(',')).join(' '));
  const s = replay(live());
  if (i < 0) return;
  if (i === d.src) { if (d.targets.length >= 2) { d.circle = true; $('#play').classList.add('circle'); } return; }
  if (!d.targets.includes(i) && !isOut(s.seats[i])) { d.targets.push(i); $('#p' + i).classList.add('dragtgt'); }
}
function dragEnd(d, ok) {
  $('#play')?.querySelector('.dragline')?.remove(); $('#play')?.classList.remove('circle'); pullHint(d, false);
  document.querySelectorAll('.dragsrc,.dragtgt').forEach(p => p.classList.remove('dragsrc', 'dragtgt'));
  if (!ok) return;
  if (!d.left) { if (d.pull) panelState[d.src]?.life?.(d.pull); return; }
  if (!d.targets.length) return;
  const s = replay(live()), all = alive(s).filter(i => i !== d.src);
  openDmgPad(d.src, d.circle ? all : d.targets);
}
let PAD = null;
const PAD_TYPES = [['combat', 'Combat'], ['cmd', 'Commander'], ['burn', 'Noncombat'], ['drain', 'Life loss']];
function openDmgPad(src, targets) { PAD = { src, targets, n: 1, ty: 'combat', gain: false, partner: 0 }; drawPad(); }
function drawPad() {
  const g = live(), names = g.seats.map(x => pname(x.player)), s = replay(g), P = PAD;
  const others = alive(s).filter(i => i !== P.src), everyone = others.every(i => P.targets.includes(i));
  const cmds = deck(g.seats[P.src].deck)?.commanders || [], tot = P.n * P.targets.length;
  dialog(`<div class="pad" data-pad="1"><h2>${esc(names[P.src])} hits${everyone && others.length > 1 ? ` all others (${others.length})` : ''}</h2>
    <div class="row"><span class="muted small">Targets (tap to drop or add)</span>${others.map(i => `<button class="chip ${P.targets.includes(i) ? 'on' : ''}" data-pad-act="t:${i}">${esc(names[i])}</button>`).join('')}</div>
    <div class="row padnum"><button class="round" data-pad-act="n:-1">−</button><b>${P.n}</b><button class="round" data-pad-act="n:1">+</button>
      <span class="grow"></span>${[1, 2, 3, 4, 5, 6, 7, 8, 10].map(v => `<button class="chip ${P.n === v ? 'on' : ''}" data-pad-act="set:${v}">${v}</button>`).join('')}</div>
    <div class="row">${PAD_TYPES.map(([k, l]) => `<button class="chip ${P.ty === k ? 'on' : ''}" data-pad-act="ty:${k}">${l}</button>`).join('')}
      ${P.ty === 'cmd' && cmds.length >= 2 ? cmds.slice(0, 2).map((c, k) => `<button class="chip ${P.partner === k ? 'on' : ''}" data-pad-act="partner:${k}">${esc(c)}</button>`).join('') : ''}</div>
    <div class="row">${others.length > 1 ? `<button class="chip ${everyone ? 'on' : ''}" data-pad-act="all">All others</button>` : ''}
      <button class="chip ${P.gain ? 'on' : ''}" data-pad-act="gain">${P.gain ? '✓ ' : ''}${esc(names[P.src])} gains ${tot} (lifelink)</button></div>
    <div class="row"><button class="pill sec" data-pad-act="cancel">Cancel</button><button class="pill grow" data-pad-act="go" ${P.targets.length ? '' : 'disabled'}>−${P.n} to ${P.targets.length === 1 ? esc(names[P.targets[0]]) : P.targets.length + ' players'}</button></div></div>`);
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-pad-act]'); if (!b || !PAD) return;
  const [k, v] = b.dataset.padAct.split(':'), P = PAD, g = live(); if (!g) return;
  if (k === 'n') P.n = Math.max(1, Math.min(999, P.n + +v));
  else if (k === 'set') P.n = +v;
  else if (k === 'ty') P.ty = v;
  else if (k === 'partner') P.partner = +v;
  else if (k === 'gain') P.gain = !P.gain;
  else if (k === 't') { const t = +v; P.targets = P.targets.includes(t) ? P.targets.filter(x => x !== t) : [...P.targets, t]; }
  else if (k === 'all') { const s = replay(g), others = alive(s).filter(i => i !== P.src); P.targets = others.every(i => P.targets.includes(i)) ? P.targets.slice(0, 1) : others; }
  else if (k === 'cancel') { PAD = null; closeDialog(); return; }
  else if (k === 'go') {
    PAD = null; closeDialog();
    for (const t of P.targets) {
      if (P.ty === 'cmd') event('cmd', t, P.n, P.src * 2 + P.partner);
      else event('life', t, -P.n, 0, { src: P.src, ty: P.ty });
    }
    if (P.gain) event('life', P.src, P.n * P.targets.length);
    return;
  }
  drawPad();
});

// ------------------------------------------------------------------ shake to restart
// Three hard shakes within a second asks whether to start over with the same players and decks (never without asking).
// iPhones need a one-time permission tap, from the Table tab.
const shakeOn = () => S.meta.shake ?? !(typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission);
let shakeHits = [];
addEventListener('devicemotion', e => {
  if (!shakeOn() || S.screen !== 'play' || !live() || $('.dialog')) return;
  const a = e.accelerationIncludingGravity || e.acceleration; if (!a || a.x == null) return;
  const m = Math.hypot(a.x, a.y, a.z), t = now();
  if (m < 28) return;
  shakeHits = shakeHits.filter(x => t - x < 1000); if (shakeHits.length && t - shakeHits[shakeHits.length - 1] < 120) return;
  shakeHits.push(t);
  if (shakeHits.length >= 3) { shakeHits = []; askRestart(); }
});
function askRestart() {
  const g = live(); if (!g) return;
  dialog(`<h2>Start over?</h2><p class="muted">Restart with the same players, seats and decks at ${g.startingLife} life. This game is kept in the history as abandoned and doesn't count for Elo.</p>
    <div class="row"><button class="pill sec" data-act="closeDialog">Keep playing</button><button class="pill" data-act="restartGame">Restart</button></div>`);
}
ACT.restartGame = () => {
  const g = live(); if (!g) return; closeDialog();
  abandonQuiet(g); S.setupSeats = g.seats.map(x => ({ p: x.player, d: x.deck })); S.setupLife = g.startingLife; overPrompt = true; startGame();
};
async function toggleShake() {
  if (!shakeOn() && typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission) {
    try { if (await DeviceMotionEvent.requestPermission() !== 'granted') { toast('Motion access was declined, so shaking can\'t be detected.'); return; } } catch { toast('Motion access is not available.'); return; }
  }
  S.meta.shake = !shakeOn(); saveMeta();
}

const panelStateLife = (i, f) => (panelState[i].life = f);
function bindPanel(i) {
  const el = $('#p' + i); panelState[i] = { bubble: 0, bubbleH: null, mana: false };
  const life = panelStateLife(i, d => { event('life', i, d); const ps = panelState[i]; ps.bubble += d; clearTimeout(ps.bubbleH); ps.bubbleH = setTimeout(() => { ps.bubble = 0; refreshPlay(); }, 1600);
    clearTimeout(ps.tagH); ps.tagH = setTimeout(refreshPlay, TAG_MS + 100); refreshPlay(); });
  holdRepeat(el.querySelector('.minus'), k => life(-k), i);
  holdRepeat(el.querySelector('.plus'), k => life(k), i);

  el.querySelector('[data-mana]').addEventListener('click', () => { panelState[i].mana = !panelState[i].mana; refreshPlay(); });
  el.querySelector('[data-more]').addEventListener('click', () => openCounters(i));
  el.querySelector('[data-tag]').addEventListener('click', () => { const k = lastLossIdx(live(), i); if (k >= 0) openTag(i, k); });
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
    if (st.poison > 0) chips.push(`☠ ${st.poison}/10`); 
    if (s.initiative === i) chips.push('🗝 Initiative'); if (st.blessing) chips.push('🏙 Blessing');
    for (const [k, , short] of COUNTERS) { const v = st.counters[k] || 0; if (v > 0) chips.push(k === 'tax' ? `Tax +${v * 2}` : `${short} ${v}`); }
    const pool = [...MANA].map((c, m) => st.mana[m] > 0 ? `${c}${st.mana[m]}` : '').filter(Boolean).join(' ');
    if (pool) chips.push('Mana ' + pool); if (active && s.storm > 0) chips.push(`Storm ${s.storm}`);
    el.querySelector('.chips .c').textContent = chips.join('   ');
    // Commander damage from each opponent (and each partner), biggest first, in that opponent's colour.
    const cm = cmdHtml(g, st, names); const cb = el.querySelector('.cmds'); if (cb.dataset.h !== cm) { cb.dataset.h = cm; cb.innerHTML = cm; }
    const tr = el.querySelector('.turnrow'); tr.hidden = !(active && !isOver(s));
    if (active) el.querySelector('.timer').textContent = mmss(now() - s.turnStartedAt);
    const li = lastLossIdx(g, i), le = g.events[li];
    el.querySelector('[data-tag]').hidden = !(le && le.src == null && !le.ty && now() - le.t < TAG_MS && !out);
    // If the "Who?" button lands on the commander pills (small panels), the pills step aside until it goes.
    el.classList.remove('tagging'); const tb = el.querySelector('[data-tag]');
    if (!tb.hidden) { const A = tb.getBoundingClientRect(), B = el.querySelector('.chips').getBoundingClientRect();
      if (A.left < B.right && B.left < A.right && A.top < B.bottom && B.top < A.bottom) el.classList.add('tagging'); }
    el.querySelector('.outwhy').textContent = out ? ({ commander: '21 commander damage', poison: '10 poison', conceded: 'conceded', mill: 'decked out (mill)' }[st.outHow] || '0 life') + ` · turn ${st.outTurn}` : '';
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
  if (isOver(s) && overPrompt && !$('#overlay').innerHTML) {
    const left = alive(s)[0];
    dialog(`<h2>Game over?</h2><p class="muted">${left != null ? esc(names[left]) + ' is the last one standing.' : 'Nobody is left standing.'}</p>
      <div class="row"><button class="pill sec" data-act="keepPlaying">Keep playing</button><button class="pill" data-act="toEnd">Record result</button></div>`);
  }
  if (!isOver(s)) overPrompt = true;
  clearCenter();
}
ACT.keepPlaying = () => { overPrompt = false; closeDialog(); };
ACT.toEnd = () => { closeDialog(); go('end'); };

// Pill names: the first name, unless two players share it ("Alex" and "Alex P" stay "Alex" and "Alex P"); long ones cut at 8.
function shortName(n, all) {
  const full = String(n).trim(), w = full.split(/\s+/)[0] || '?', cut = x => x.length > 8 ? x.slice(0, 7) + '…' : x;
  return all.some(o => o !== n && String(o).trim().split(/\s+/)[0] === w) ? cut(full) : cut(w);
}
function cmdHtml(g, st, names) {
  const list = Object.entries(st.cmd).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]); if (!list.length) return '';
  return `<span class="cmico" aria-hidden="true">⚔</span>` + list.map(([v, dmg], k) => {
    const j = Math.floor(v / 2), d = deck(g.seats[j]?.deck), col = d?.colors ? MANA_COLOR[d.colors[0]] : '#9D6BD6';
    const cmdr = d?.commanders?.[v % 2], title = `${dmg}/21 commander damage from ${names[j] ?? '?'}${cmdr ? ` (${cmdr})` : ''}`;
    return `<span class="cm${k === 0 && list.length > 1 ? ' top' : ''}${dmg >= 15 ? ' hot' : ''}" style="--c:${col}" title="${esc(title)}"><i></i>${esc(shortName(names[j] ?? '?', names))}${v % 2 ? ' <small>2nd</small>' : ''} <b>${dmg}</b></span>`;
  }).join('');
}
// The centre button sits where several panels meet. Names, Mana/••• buttons, chips and the mana bar in a panel slide
// sideways (or get narrower) so they never sit under it. Works in each panel's own turned frame.
const CENTER_GAP = 8;
function clearCenter() {
  const c = $('#center')?.getBoundingClientRect(); if (!c || !c.width) return;
  const bx = c.left + c.width / 2, by = c.top + c.height / 2, R = c.width / 2 + CENTER_GAP;
  for (const el of document.querySelectorAll('#play .panel')) {
    const r = el.getBoundingClientRect(), W = el.clientWidth, H = el.clientHeight; if (!r.width) continue;
    const fx = (bx - r.left) / r.width, fy = (by - r.top) / r.height;
    const turn = ((renderPlay.rot ? 90 : 0) + (+el.dataset.rot || 0)) % 360;
    const lx = W * { 0: fx, 90: fy, 180: 1 - fx, 270: 1 - fy }[turn], ly = H * { 0: fy, 90: 1 - fx, 180: 1 - fy, 270: fx }[turn];
    const lb = el.querySelector('.lifebox');
    // The open mana bar moves to whichever corner is clear (bottom left, bottom right, then under the name strip).
    const mb = el.querySelector('.manabar'); if (mb) {
      const who = el.querySelector('.who'), below = who ? who.offsetTop + who.offsetHeight + 4 : 8;
      mb.classList.remove('tiny');
      const place = () => { for (const pos of [{ left: '8px', bottom: '8px' }, { right: '8px', bottom: '8px' }, { left: '8px', top: below + 'px' }, { right: '8px', top: below + 'px' }]) {
        Object.assign(mb.style, { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto' }, pos);
        if (!hit(mb)) return true;
      } };
      if (!place()) { mb.classList.add('tiny'); if (!place()) Object.assign(mb.style, { left: '8px', right: 'auto', top: 'auto', bottom: '8px' }); }   // very small panels: smaller mana buttons
    }
    for (const [sel, side] of [['.who', 'right'], ['.chips', 'right']]) {
      const e = el.querySelector(sel); if (!e) continue;
      e.style[side] = ''; e.style.maxWidth = ''; e.classList.remove('tight');
      const span = hit(e); if (!span) continue;
      const [x0, x1] = span, pad = parseFloat(getComputedStyle(e)[side]) || 8;
      // Room on the anchored side of the button and on the far side: use whichever is bigger.
      const near = side === 'right' ? W - pad - x1 : x0 - pad, far = side === 'right' ? x0 - 8 : W - x1 - 8;
      if (near >= far && near > 0) e.style.maxWidth = `${Math.floor(near)}px`;
      else { e.style[side] = `${Math.ceil(side === 'right' ? W - x0 : x1)}px`; e.style.maxWidth = `${Math.max(0, Math.floor(far))}px`; }
      if (e.scrollWidth > e.clientWidth + 1 || e.offsetWidth > parseFloat(e.style.maxWidth)) e.classList.add('tight');   // still too wide: drop the extras
    }
    // The life number: slide it sideways off the button.
    if (lb) {
      lb.style.translate = ''; const span = hit(lb);
      if (span) { const l = lb.offsetLeft - lb.offsetWidth / 2, rr = l + lb.offsetWidth;   // offsetLeft is the 62% point (translate -50%)
        const dx = lx < (l + rr) / 2 ? Math.min(span[1] - l, W - 4 - rr) : -Math.min(rr - span[0], l - 4);
        lb.style.translate = `${Math.round(dx)}px 0`; }
    }
    function hit(e) {   // the button's horizontal span at this element's height, if they overlap
      const top = e === lb ? e.offsetTop - e.offsetHeight / 2 : e.offsetTop, bot = top + e.offsetHeight, yy = Math.min(Math.max(ly, top), bot);
      if (Math.abs(yy - ly) >= R) return null;
      const hc = Math.sqrt(R * R - (yy - ly) ** 2), x0 = lx - hc, x1 = lx + hc;
      const left = e === lb ? e.offsetLeft - e.offsetWidth / 2 : e.offsetLeft, right = left + e.offsetWidth;
      return right <= x0 || left >= x1 ? null : [x0, x1];
    }
  }
}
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
  const rot = wantRot(), portrait = !rot && innerHeight > innerWidth;
  if (portrait !== renderPlay.portrait || rot !== renderPlay.rot) { renderPlay(); if ($('.sheet')) openMenu(); } else { applyRot(); live().seats.forEach((_, i) => placeCrown(i)); clearCenter(); } }, 150); } });
document.fonts?.ready?.then(() => { if (S.screen === 'play' && live()) clearCenter(); });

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
  el.insertAdjacentHTML('beforeend', `<div class="inpanel counters"><div class="row" style="flex-wrap:nowrap;margin-bottom:6px"><b class="grow ellipsis" style="font-size:18px">${esc(pname(live().seats[i].player))}</b><button class="pill sec small" data-cmana>Mana pool</button><button class="pill small" data-cdone>Done</button></div><div class="scroll"></div></div>`);
  const box = el.querySelector('.inpanel');
  box.addEventListener('click', e => {
    if (e.target.closest('[data-cdone]')) { box.remove(); return; }
    if (e.target.closest('[data-cmana]')) { box.remove(); panelState[i].mana = true; refreshPlay(); return; }
    if (e.target.closest('[data-keypad]')) { box.remove(); openKeypad(i, panelState[i].life); return; }
    const b = e.target.closest('[data-ev]'); if (!b) return;
    const [k, s, d, v, blame] = JSON.parse(b.dataset.ev);
    if (k === 'blame') { panelState[i].blame = v; const g = live(); fillCounters(box, i, g, replay(g), g.seats.map(x => pname(x.player))); return; }
    const src = blame ? blameOf(i) : null;
    const attach = k === 'life' ? d < 0 : k === 'decked' ? v === 1 : d > 0;
    event(k, s, d, v, src != null && attach ? { src } : null);
  });
  const g = live(); fillCounters(box, i, g, replay(g), g.seats.map(x => pname(x.player)));
}
// Who caused the changes made in a player's counters panel. Defaults to whoever's turn it is (unless it's their own turn).
function blameOf(i) {
  const ps = panelState[i] || {}; if (ps.blame !== undefined) return ps.blame;
  const a = replay(live()).active; return a !== i ? a : null;
}
function fillCounters(box, i, g, s, names) {
  const st = s.seats[i], sc = box.querySelector('.scroll'), y = sc.scrollTop, bl = blameOf(i);
  const step = (label, v, ev, warn, blame) => `<div class="stepper"><span class="l">${esc(label)}</span><button data-ev='${JSON.stringify([ev[0], ev[1], -1, ev[2] ?? 0, blame ? 1 : 0])}'>−</button><span class="v ${warn ? 'warn' : ''}">${v}</span><button data-ev='${JSON.stringify([ev[0], ev[1], 1, ev[2] ?? 0, blame ? 1 : 0])}'>+</button></div>`;
  let h = `<div class="blame"><span class="muted small">From</span>${g.seats.map((_, j) => j === i ? '' : `<button class="chip ${bl === j ? 'on' : ''}" data-ev='${JSON.stringify(['blame', i, 0, j])}'>${esc(names[j])}</button>`).join('')}
    <button class="chip ${bl === -2 ? 'on' : ''}" data-ev='${JSON.stringify(['blame', i, 0, -2])}'>Self</button><button class="chip ${bl == null ? 'on' : ''}" data-ev='${JSON.stringify(['blame', i, 0, null])}'>?</button></div>`;
  h += `<button class="pill sec small" data-keypad>⌨ Type a life total (add, subtract or set)</button>` + step('Life', st.life, ['life', i], false, true) + step('Poison', st.poison, ['poison', i], st.poison >= 7, true)
    + step('Cards milled', st.counters.mill || 0, ['c:mill', i], false, true)
    + `<button class="pill sec small" data-ev='${JSON.stringify(['decked', i, 0, st.milled ? 0 : 1, 1])}'>${st.milled ? 'Undo decked out' : 'Decked out (drew from an empty library)'}</button>`
    + `<div class="label">Commander damage taken</div>`;
  g.seats.forEach((o, j) => { if (j === i) return; const cmds = deck(o.deck)?.commanders || [];
    for (let c = 0; c < (cmds.length >= 2 ? 2 : 1); c++) { const v = st.cmd[j * 2 + c] || 0; h += step(`${names[j]}: ${cmds[c] || 'commander'}`, v, ['cmd', i, j * 2 + c], v >= 15); } });
  h += `<div class="label">Counters</div>` + COUNTERS.filter(c => c[0] !== 'mill').map(([k, label]) => step(k === 'tax' ? `${label} (casts, +2 each)` : label, st.counters[k] || 0, ['c:' + k, i])).join('');
  h += `<div class="label">Mana pool (emptied at end of turn)</div><div class="row">${[...MANA].map((c, m) => `<button class="mana ${c} ${st.mana[m] ? 'has' : ''}" data-ev='${JSON.stringify(['mana', i, 1, m])}'>${st.mana[m] || c}</button>`).join('')}
    <button class="pill sec small" data-ev='${JSON.stringify(['manaclear', i, 0, 0])}'>Empty</button></div>
    <div class="row"><button class="chip ${st.blessing ? 'on' : ''}" data-ev='${JSON.stringify(['blessing', i, 0, 0])}'>City's blessing</button>
    <button class="chip ${s.monarch === i ? 'on' : ''}" data-ev='${JSON.stringify(['monarch', -1, 0, s.monarch === i ? -1 : i])}'>Monarch 👑</button>
    <button class="chip ${s.initiative === i ? 'on' : ''}" data-ev='${JSON.stringify(['initiative', -1, 0, s.initiative === i ? -1 : i])}'>Initiative 🗝</button></div>
    <button class="pill sec small" data-ev='${JSON.stringify(['concede', i, 0, st.conceded ? 0 : 1])}'>${st.conceded ? 'Undo concede' : 'Concede'}</button>`;
  sc.innerHTML = h; sc.scrollTop = y;
}

// ------------------------------------------------------------------ damage tags + report
const TAG_MS = 8000;   // how long the "Who?" button stays on a panel after a life loss
function lastLossIdx(g, i) {
  if (!g) return -1;
  for (let k = g.events.length - 1; k >= 0; k--) { const e = g.events[k]; if (e.k === 'life' && e.s === i) return e.d < 0 ? k : -1; }
  return -1;
}
function tagChoicesHtml(g, idx, names, attr) {
  const e = g.events[idx];
  return `<div class="row tagrow"><span class="muted small">From</span>${g.seats.map((_, j) => j === e.s ? '' : `<button class="chip ${e.src === j ? 'on' : ''}" ${attr('src', j)}>${esc(names[j])}</button>`).join('')}<button class="chip ${e.src === -2 ? 'on' : ''}" ${attr('src', -2)}>Self</button></div>
  <div class="row tagrow"><span class="muted small">Kind</span>${DMG_TYPES.map(([k, l]) => `<button class="chip ${e.ty === k ? 'on' : ''}" ${attr('ty', k)}>${l}</button>`).join('')}</div>`;
}
// The panel's "Who?" button opens the Damage tab with that loss ready to tag (more room than inside a small panel).
function openTag(i, idx) { menuTab = 'dmg'; seatPick = -1; dmgEdit = idx; openMenu('dmg'); }
function tagMany(list) {   // [[idx, patch], ...] in one save
  const g = live(); if (!g || !list.length) return;
  const events = g.events.slice(); for (const [i, p] of list) events[i] = { ...events[i], ...p };
  putGame({ ...g, events, updatedAt: now() }); noteHandoff(g, live()); refreshPlay();
}

/** Who lost how much life to whom, how, and when; from the event log, so it works for every saved game. */
function damageReport(g) {
  let s = initial(g.seats.length, g.startingLife, g.startedAt);
  const R = g.seats.map(() => ({ lost: 0, gained: 0, poison: 0, cmd: 0, milled: 0, src: {}, ty: {}, dealt: 0, out: null }));
  const rows = [], add = (o, k, d) => o[k] = (o[k] || 0) + d;
  g.events.forEach((e, idx) => {
    const b = s; s = apply(s, e);
    const base = { idx, t: e.t, turn: b.turn, act: b.active, s: e.s, d: e.d };
    const x = R[e.s];
    if (x && e.k === 'life' && e.d < 0) { const d = -e.d; x.lost += d; add(x.src, e.src ?? '?', d); add(x.ty, e.ty || '?', d); if (R[e.src]) R[e.src].dealt += d; rows.push({ ...base, kind: 'life', src: e.src, ty: e.ty }); }
    else if (x && e.k === 'life' && e.d > 0) x.gained += e.d;
    else if (x && e.k === 'cmd' && e.d) { const j = Math.floor(e.v / 2); x.cmd += e.d; x.lost += e.d; add(x.src, j, e.d); add(x.ty, 'cmd', e.d); if (R[j]) R[j].dealt += e.d; if (e.d > 0) rows.push({ ...base, kind: 'cmd', src: j, ty: 'cmd' }); }
    else if (x && e.k === 'poison') { x.poison += e.d; if (e.d > 0) rows.push({ ...base, kind: 'poison', src: e.src }); }
    else if (x && e.k === 'c:mill') { x.milled += e.d; if (e.d > 0) rows.push({ ...base, kind: 'mill', src: e.src }); }
    else if (x && e.k === 'decked' && e.v === 1) rows.push({ ...base, kind: 'decked', src: e.src });
    s.seats.forEach((st, i) => {
      if (isOut(st) && !isOut(b.seats[i])) {
        const by = e.k === 'cmd' ? Math.floor(e.v / 2) : e.s === i && e.src != null && e.src >= 0 ? e.src : null;
        R[i].out = { turn: st.outTurn, how: st.outHow, t: e.t, by, onTurnOf: b.active };
      } else if (!isOut(st)) R[i].out = null;
    });
  });
  return { R, rows };
}
const outWord = h => ({ commander: 'commander damage', poison: 'poison', conceded: 'conceded', mill: 'decked (mill)', life: '0 life' }[h] || h);
function rowText(r, names) {
  const what = r.kind === 'poison' ? `+${r.d} poison` : r.kind === 'mill' ? `${r.d} cards milled` : r.kind === 'decked' ? 'decked out' : `−${Math.abs(r.d)}${r.kind === 'cmd' ? ' commander' : r.ty ? ' ' + dmgLabel(r.ty).toLowerCase() : ''}`;
  const from = r.src != null ? (r.src === -2 ? ' (self)' : ` from ${esc(names[r.src] ?? '?')}`) : ` <span class="muted">(${esc(names[r.act] ?? '?')}'s turn)</span>`;
  return `<span class="muted">T${r.turn} ${clock(r.t)}</span> <b>${esc(names[r.s])}</b> ${what}${from}`;
}
function damageHtml(g, open) {
  const { R, rows } = damageReport(g), names = g.seats.map(x => pname(x.player));
  const nm = k => k === '?' ? 'untagged' : +k === -2 ? 'self' : names[+k] ?? '?';
  const parts = o => Object.entries(o).filter(([, v]) => v).sort((a, b) => b[1] - a[1]);
  const table = `<div class="tablewrap"><table class="t dmg"><tr><th>Player</th><th class="n">Lost</th><th class="n">Dealt</th><th class="n">Gained</th><th class="n">☠</th><th class="n">⚔</th><th class="n">Milled</th><th>Out</th></tr>
    ${R.map((x, i) => `<tr><td><b>${esc(names[i])}</b></td><td class="n">${x.lost}</td><td class="n">${x.dealt}</td><td class="n">${x.gained}</td><td class="n">${x.poison}</td><td class="n">${x.cmd}</td><td class="n">${x.milled}</td>
      <td class="small">${x.out ? `T${x.out.turn} ${outWord(x.out.how)}${x.out.by != null ? ' by ' + esc(names[x.out.by]) : x.out.how !== 'conceded' ? ` <span class="muted">(${esc(names[x.out.onTurnOf])}'s turn)</span>` : ''}` : ''}</td></tr>`).join('')}</table></div>`;
  const detail = R.map((x, i) => x.lost > 0 ? `<div class="small"><b>${esc(names[i])}</b> lost ${x.lost}. By player: ${parts(x.src).map(([k, v]) => `${esc(nm(k))} ${v}`).join(' · ')}
    <span class="muted">· by kind: ${parts(x.ty).map(([k, v]) => `${k === '?' ? 'untagged' : dmgLabel(k).toLowerCase()} ${v}`).join(' · ')}</span></div>` : '').join('');
  return table + detail + `<details ${open ? 'open' : ''}><summary class="small">Timeline (${rows.length})</summary><div class="log">${rows.map(r => `<div>${rowText(r, names)}</div>`).join('') || 'Nothing yet.'}</div></details>`;
}

// ------------------------------------------------------------------ Krark / Sakashima coin flips
// Krark: each trigger flips; a win copies the spell, a loss returns it to hand (later losses do nothing, wins still copy).
// Krark's Thumb: flip two coins and keep one, so a trigger wins if either is heads (two Thumbs: four coins, and so on).
const KR = { gid: null, seat: 0, last: null };
const pct = p => Math.round(p * 100) + '%';
function krCfg(pid) { S.meta.krark = S.meta.krark || {}; return S.meta.krark[pid] || (S.meta.krark[pid] = { trig: 1, thumbs: 0, storm: true }); }
// Veyran and Roaming Throne make each Krark trigger happen one extra time each: Krarks × (1 + extra-trigger effects).
const KR_MAX = { trig: 999, extra: 99 };   // tap the number to type it
document.addEventListener('change', e => {
  const k = e.target.dataset?.kin; if (!k) return; const g = live(); if (!g) return;
  const c = krCfg(g.seats[Math.min(KR.seat, g.seats.length - 1)].player), v = Math.round(+e.target.value || 0);
  if (k === 'trig') c.trig = Math.max(1, Math.min(KR_MAX.trig, v)); else c.extra = Math.max(0, Math.min(KR_MAX.extra, v));
  saveMeta(); openMenu();
});
const krTriggers = c => c.trig * (1 + (c.extra || 0));
function krCast(g, i, single) {
  const c = krCfg(g.seats[i].player), n = single ? 1 : krTriggers(c), per = Math.pow(2, c.thumbs);
  const groups = Array.from({ length: n }, () => Array.from({ length: per }, () => Math.random() < .5 ? 1 : 0));
  const f = groups.map(gr => gr.some(Boolean) ? 1 : 0), wins = f.filter(Boolean).length;
  KR.last = { seat: i, groups, f, wins, losses: n - wins, single, t: now() };
  if (single) event('flip', i, wins, 0, { x: { th: c.thumbs } });
  else event('krark', i, wins, wins < n ? 1 : 0, { x: { f, th: c.thumbs, st: c.storm ? 1 : 0 } });
}
function krStats(g, i) {
  const r = { casts: 0, flips: 0, wins: 0, copies: 0, returned: 0, streak: 0 }; let run = 0;
  for (const e of g.events) {
    if (e.s !== i || (e.k !== 'krark' && e.k !== 'flip')) continue;
    const f = e.k === 'flip' ? [e.d] : e.x?.f || [];
    if (e.k === 'krark') { r.casts++; r.copies += e.d; r.returned += e.v ? 1 : 0; }
    for (const w of f) { r.flips++; if (w) { r.wins++; run++; r.streak = Math.max(r.streak, run); } else run = 0; }
  }
  return r;
}
function krResultHtml(L) {
  const coins = L.groups.length * L.groups[0].length > 48 ? `<span class="small">${L.groups.length} flips: <b style="color:var(--gold)">${L.wins} won</b> · ${L.losses} lost</span>` : L.groups.map(gr => `<span class="cgroup ${gr.some(Boolean) ? 'w' : 'l'}">${gr.map(c => `<i class="coin ${c ? 'h' : 't'}">${c ? 'H' : 'T'}</i>`).join('')}</span>`).join('');
  const text = L.single ? (L.wins ? 'Won the flip' : 'Lost the flip')
    : `${L.wins} cop${L.wins === 1 ? 'y' : 'ies'} · ${L.losses ? 'spell goes back to hand' : 'spell stays on the stack'}`;
  return `<div class="krres"><div class="coins">${coins}</div><b class="${L.wins ? 'good' : 'bad'}">${text}</b></div>`;
}

// ------------------------------------------------------------------ token multiplication
// Doublers (Doubling Season, Parallel Lives, Anointed Procession, Mondrak...) ×2 each, triplers (Ojer Taq) ×3 each,
// and "+1 token" effects. You choose the order of replacement effects, so the +1s go first: (base + adds) × 2^d × 3^t.
const TK = { gid: null, seat: 0, base: 1, type: 'Creature', last: null };
const TOKEN_TYPES = ['Creature', 'Treasure', 'Clue', 'Food', 'Blood', 'Other'];
function tkCfg(pid) { S.meta.tok = S.meta.tok || {}; return S.meta.tok[pid] || (S.meta.tok[pid] = { dbl: 0, tpl: 0, add: 0 }); }
const tkTotal = (base, c) => base <= 0 ? 0 : (base + c.add) * Math.pow(2, c.dbl) * Math.pow(3, c.tpl);
function tkStats(g, i) {
  const r = {}, add = (t, n) => r[t] = (r[t] || 0) + n;
  for (const e of g.events) if (e.k === 'tokens' && e.s === i) { if (e.x?.each) MANU_TYPES.forEach(t => add(t, e.x.each)); else add(e.x?.type || 'token', e.d); }
  return r;
}
// Academy Manufactor: a Clue, Food or Treasure becomes one of each. Each extra Manufactor triples that again
// (rulings: 2 Manufactors = 3× each, 18 = 129,140,163× each), so per kind it's 3^(Manufactors − 1) times the count.
const MANU_TYPES = ['Clue', 'Food', 'Treasure'];
const tkEach = (base, c) => c.manu > 0 && MANU_TYPES.includes(TK.type) ? tkTotal(base, c) * Math.pow(3, c.manu - 1) : 0;

// ------------------------------------------------------------------ seat map (setup and mid-game)
function seatMapHtml(names, pick, attr) {
  const L = layout(names.length, false);
  return `<div class="seatmap" style="grid-template-rows:repeat(${L.rows},minmax(44px,1fr));grid-template-columns:repeat(${L.cols},minmax(0,1fr))">${L.cells.map(c =>
    `<button class="smseat ${pick === c.i ? 'on' : ''} ${c.rot === 90 || c.rot === 270 ? 'end' : ''}" style="${cellStyle(c)}" ${attr(c.i)}><b>${c.i + 1}</b><span class="ellipsis">${esc(names[c.i])}</span></button>`).join('')}<div class="smarrow" style="left:${L.cx}%" aria-hidden="true">↻</div></div>`;
}

// ------------------------------------------------------------------ table menu (centre button): tabs down the side
const MENU_TABS = [['turn', '⏭', 'Turn'], ['coins', '🪙', 'Krark'], ['tokens', '✖️', 'Tokens'], ['dmg', '💥', 'Damage'], ['table', '👑', 'Table'], ['seats', '🔄', 'Seats'], ['log', '📜', 'Log'], ['game', '⚑', 'Game'], ['help', '❔', 'Gestures']];
let menuTab = 'turn', dmgEdit = -1, seatPick = -1;
const chipRow = (names, isOn, act, extra = '') => `<div class="row">${names.map((n, j) => `<button class="chip ${isOn(j) ? 'on' : ''}" data-m="${act(j)}">${esc(n)}</button>`).join('')}${extra}</div>`;
const MENU_VIEWS = {
  turn(g, s, names, msg) {
    const nx = nextAlive(s, s.active), last = g.events[g.events.length - 1];
    return `${msg ? `<div class="roll">${esc(msg)}</div>` : ''}
    <div class="bigrow"><button class="pill big" data-m="turn">Next turn ▸<small>${esc(names[nx])} is next</small></button>
      <button class="pill sec big" data-m="undo" ${last ? '' : 'disabled'}>↶ Undo<small class="ellipsis">${last ? esc(describe(last, names)) : 'nothing yet'}</small></button></div>
    <div class="row"><div class="storm"><button class="round" data-m="storm-">−</button><div class="v"><small>STORM</small><b class="${s.storm ? 'on' : ''}">${s.storm}</b></div><button class="round" data-m="storm+">+</button></div>
      <span class="grow"></span><button class="pill sec small" data-m="d20">d20</button><button class="pill sec small" data-m="d6">d6</button><button class="pill sec small" data-m="coin">Coin</button></div>
    <div class="label">Whose turn (clockwise)</div>
    ${chipRow(names.map((n, j) => `${j + 1}. ${n}`), j => s.active === j, j => `set:active:${j}`, `<button class="chip" data-m="first">🎲 Random first</button>`)}`;
  },
  coins(g, s, names) {
    if (KR.gid !== g.id) { KR.gid = g.id; KR.seat = s.active; KR.last = null; }
    const i = Math.min(KR.seat, names.length - 1), c = krCfg(g.seats[i].player), p = 1 - Math.pow(.5, Math.pow(2, c.thumbs)), N = krTriggers(c), stay = Math.pow(p, N), st = krStats(g, i);
    const L = KR.last && KR.last.seat === i ? KR.last : null;
    return `${chipRow(names, j => j === i, j => `kr:seat:${j}`)}
    <div class="krgrid"><div class="stepper"><span class="l">Krarks<small>Krark, Sakashima and other copies</small></span><button data-m="kr:trig:-1">−</button><input class="v vin" type="number" inputmode="numeric" min="1" max="999" data-kin="trig" value="${c.trig}"><button data-m="kr:trig:1">+</button></div>
      <div class="stepper"><span class="l">Extra triggers<small>Veyran, Roaming Throne: +1 each</small></span><button data-m="kr:extra:-1">−</button><input class="v vin" type="number" inputmode="numeric" min="0" max="99" data-kin="extra" value="${c.extra || 0}"><button data-m="kr:extra:1">+</button></div>
      <div class="stepper"><span class="l">Krark's Thumbs<small>flip 2, keep the better one</small></span><button data-m="kr:thumbs:-1">−</button><span class="v">${c.thumbs}</span><button data-m="kr:thumbs:1">+</button></div></div>
    <div class="row"><button class="pill big grow" data-m="kr:cast">Cast instant / sorcery<small>${N} flip${N === 1 ? '' : 's'}${c.thumbs ? ` × ${Math.pow(2, c.thumbs)} coins` : ''}</small></button><button class="pill sec" data-m="kr:flip">Single flip</button></div>
    ${L ? krResultHtml(L) : ''}
    <div class="muted small">Each trigger wins ${pct(p)}. On average ${(N * p).toFixed(1)} copies per cast; the spell stays on the stack ${pct(stay)} of the time and goes back to hand ${pct(1 - stay)}.
      <button class="chip ${c.storm ? 'on' : ''}" data-m="kr:storm">${c.storm ? '✓ Casts add storm' : 'Casts add storm: off'}</button></div>
    <div class="label">${esc(names[i])} this game</div>
    <div class="small">${st.casts} casts · ${st.flips} flips · ${st.wins} won (${st.flips ? Math.round(st.wins * 100 / st.flips) : 0}%) · ${st.copies} copies · back to hand ${st.returned}× · best streak ${st.streak}</div>`;
  },
  tokens(g, s, names) {
    if (TK.gid !== g.id) { TK.gid = g.id; TK.seat = s.active; TK.last = null; }
    const i = Math.min(TK.seat, names.length - 1), c = tkCfg(g.seats[i].player), each = tkEach(TK.base, c), total = each ? each * 3 : tkTotal(TK.base, c), st = tkStats(g, i);
    const step = (label, sub, k, v) => `<div class="stepper"><span class="l">${label}<small>${sub}</small></span><button data-m="tk:${k}:-1">−</button><span class="v">${v}</span><button data-m="tk:${k}:1">+</button></div>`;
    const mult = `${c.add ? `(${TK.base} + ${c.add})` : TK.base}${c.dbl ? ` × ${Math.pow(2, c.dbl)}` : ''}${c.tpl ? ` × ${Math.pow(3, c.tpl)}` : ''}${each && c.manu > 1 ? ` × ${Math.pow(3, c.manu - 1)}` : ''}`;
    const manuNote = c.manu && !MANU_TYPES.includes(TK.type) ? `<div class="muted small">Academy Manufactor only changes Clues, Food and Treasure.</div>` : '';
    return `${chipRow(names, j => j === i, j => `tk:seat:${j}`)}
    <div class="krgrid">${step('Doublers ×2', 'Doubling Season, Parallel Lives, Mondrak…', 'dbl', c.dbl)}${step('Triplers ×3', 'Ojer Taq…', 'tpl', c.tpl)}
      ${step('+1 effects', 'one more token each, applied first', 'add', c.add)}${step('Academy Manufactors', 'Clue/Food/Treasure → one of each', 'manu', c.manu || 0)}
      ${step('Making', 'tokens before doublers', 'base', TK.base)}</div>
    <div class="row">${[1, 2, 3, 4, 5, 10].map(n => `<button class="chip ${TK.base === n ? 'on' : ''}" data-m="tk:set:${n}">${n}</button>`).join('')}</div>
    <div class="krres">${each ? `<div class="tkbig">${each} each</div><span class="muted small">${mult} = ${each} Clue${each === 1 ? '' : 's'}, ${each} Food, ${each} Treasure${each === 1 ? '' : 's'} (${total} tokens)</span>`
      : `<div class="tkbig">${total}</div><span class="muted small">${mult} = ${total} token${total === 1 ? '' : 's'}</span>`}</div>${manuNote}
    <div class="row">${TOKEN_TYPES.map(t => `<button class="chip ${TK.type === t ? 'on' : ''}" data-m="tk:type:${t}">${t}</button>`).join('')}</div>
    <button class="pill big" data-m="tk:make" ${total ? '' : 'disabled'}>${each ? `Make ${each} of each` : `Make ${total} ${TK.type.toLowerCase()}${total === 1 ? '' : 's'}`}<small>adds it to the log and the tally below</small></button>
    ${TK.last && TK.last.seat === i ? `<div class="small" style="color:var(--good)">Made ${TK.last.label || `${TK.last.n} ${esc(TK.last.type.toLowerCase())}${TK.last.n === 1 ? '' : 's'}`}. Undo takes it back.</div>` : ''}
    <div class="label">${esc(names[i])} this game</div><div class="small">${Object.entries(st).map(([t, n]) => `${n} ${esc(t.toLowerCase())}`).join(' · ') || 'No tokens made yet.'}</div>`;
  },
  dmg(g, s, names) {
    const { rows } = damageReport(g), a = s.active;
    const un = rows.filter(r => r.kind === 'life' && r.turn === s.turn && r.src == null && !r.ty);
    const recent = rows.filter(r => r.kind === 'life').slice(-12).reverse();
    let h = un.length > 1 && dmgEdit < 0 ? `<div class="glass tight"><b>Tag all ${un.length} untagged this turn</b> <span class="muted small">${un.map(r => `${esc(names[r.s])} ${r.d}`).join(', ')}</span>
      <div class="row"><span class="muted small">All from ${esc(names[a])}:</span>${DMG_TYPES.slice(0, 3).map(([k, l]) => `<button class="chip" data-m="tagall:${k}">${l}</button>`).join('')}</div></div>` : '';
    h += `<div class="label">Recent life losses · tap one to tag it</div>`;
    h += recent.map(r => { const e = g.events[r.idx];
      return `<div class="dline ${dmgEdit === r.idx ? 'sel' : ''}" data-m="dedit:${r.idx}">${rowText(r, names)} ${e.src == null && !e.ty ? '<span class="tagme">tag ▸</span>' : ''}</div>`
        + (dmgEdit === r.idx ? `<div class="tagbox">${a !== r.s && e.src == null && !e.ty ? `<button class="pill small" data-m="tagq:${r.idx}">⚔ ${esc(names[a])} · combat</button>` : ''}${tagChoicesHtml(g, r.idx, names, (k, v) => `data-m="tag:${r.idx}:${k}:${v}"`)}</div>` : ''); }).join('') || '<div class="muted small">No life lost yet.</div>';
    return h + `<div class="label">This game</div>` + damageHtml(g);
  },
  table(g, s, names, msg) {
    return `${msg ? `<div class="roll">${esc(msg)}</div>` : ''}
    <div class="label">Monarch 👑</div>${chipRow(names, j => s.monarch === j, j => `set:monarch:${s.monarch === j ? -1 : j}`, `<button class="chip ${s.monarch < 0 ? 'on' : ''}" data-m="set:monarch:-1">None</button>`)}
    <div class="label">Initiative 🗝</div>${chipRow(names, j => s.initiative === j, j => `set:initiative:${s.initiative === j ? -1 : j}`, `<button class="chip ${s.initiative < 0 ? 'on' : ''}" data-m="set:initiative:-1">None</button>`)}
    <div class="label">Day / night</div><div class="row">${[['☀ Day', 1], ['☾ Night', 2], ['Off', 0]].map(([l, v]) => `<button class="chip ${s.dayNight === v ? 'on' : ''}" data-m="dn:${v}">${l}</button>`).join('')}</div>
    <div class="label">Dice</div><div class="row"><button class="pill sec small" data-m="d20">d20</button><button class="pill sec small" data-m="d6">d6</button><button class="pill sec small" data-m="coin">Coin</button><button class="pill sec small" data-m="first">Random first player</button></div>
    <div class="label">Screen</div><div class="row"><button class="chip ${orientPref() === 'landscape' ? 'on' : ''}" data-m="orient:landscape">Always landscape</button><button class="chip ${orientPref() === 'auto' ? 'on' : ''}" data-m="orient:auto">Follow the phone</button>
      <button class="chip ${S.meta.faceAcross ? 'on' : ''}" data-m="flip">Top row faces across</button></div>
    <div class="label">Gestures</div><div class="muted small">Tap around the big number for ±1 (not in the name strip or next to this button). Pull up or down inside a panel for ±10 (further = more). Drag from a player onto others to deal damage; around and back to them hits everyone. Shake the phone hard to restart.</div>
    <div class="row"><button class="chip ${shakeOn() ? 'on' : ''}" data-m="shake">Shake to restart</button></div>`;
  },
  seats(g, s, names) {
    return `<div class="muted small">Turns go clockwise in seat order. Tap two players to swap seats.${seatPick >= 0 ? ` <b style="color:var(--cyan)">Now tap where ${esc(names[seatPick])} should sit.</b>` : ''}</div>
    ${seatMapHtml(names, seatPick, i => `data-m="seat:${i}"`)}
    ${names.length >= 5 ? `<div class="row"><span class="muted small" style="font-weight:600">${names.length} players</span>${shapeChips(k => `data-m="shape:${k}"`)}</div>` : ''}
    <div class="row"><button class="pill sec small" data-m="seatrot">↻ Everyone moves one seat</button><span class="muted small">Life, counters and the log move with each player.</span></div>`;
  },
  help() {
    const row = (g, what) => `<div class="gest"><b>${g}</b><span>${what}</span></div>`;
    return `<div class="label">Life (on a player's panel)</div>
    ${row('Tap left / right half', '−1 / +1 when you lift your finger. Taps count around the big number, not in the name strip along the top or right next to the centre button')}
    ${row('Hold still', 'after half a second it starts counting: 1 a step, then 5, then 10. Rest a finger and then swipe: whatever the hold added is taken back and it is a drag')}
    ${row('Pull up / down', '±10, more the further you pull. The number shows before you let go; sideways or short moves do nothing')}
    ${row('••• then ⌨', 'keypad: add, subtract or set an exact life total')}
    <div class="label">Damage</div>
    ${row('Drag onto another player', 'damage pad: amount, type, lifelink. Once your finger enters another panel it is a damage drag, never a ±10 pull')}
    ${row('Drag across several', 'hits each player you cross; drop or add targets on the pad before you confirm')}
    ${row('Drag around and back', 'back onto the attacker after 2+ players: hits everyone (gold borders)')}
    ${row('"Who?" after a loss', 'tag who did it and how')}
    <div class="label">Centre button</div>
    ${row('Tap', 'this menu')}
    ${row('Double-tap', 'next turn (the menu also has Next turn). A third quick tap does nothing')}
    ${row('Hold (about 1 s)', 'undo the last change (it tells you what it undid)')}
    <div class="label">Phone</div>
    ${row('Shake hard 3 times', 'asks to restart with the same players (turn on under Table on iPhone)')}
    <div class="muted small">Nothing happens if a gesture isn't clear: a drag that ends back where it started with no clear pull changes nothing.</div>`;
  },
  log(g, s, names) { return `<div class="log full">${g.events.map(e => `<div><span class="muted">${clock(e.t)}</span> ${esc(describe(e, names))}</div>`).join('') || '<div>Nothing yet.</div>'}</div>`; },
  game(g, s, names, msg) {
    return msg === 'confirm' ? `<b>Leave this game without a result?</b><p class="muted small">It's kept in the history as abandoned and doesn't count for Elo.</p><div class="row"><button class="pill sec" data-m="tab:game">No</button><button class="pill" data-m="abandon">Abandon game</button></div>`
      : `<div class="bigrow"><button class="pill big" data-m="end">End game & record</button><button class="pill sec big" data-m="home">Home<small>game stays saved</small></button></div>
        <div class="row"><button class="pill sec small" data-m="restart">Restart, same players…</button><button class="pill sec small" data-m="quit">Abandon game…</button></div>`;
  },
};
function openMenu(tab = menuTab, msg = '') {
  const g = live(); if (!g) return;
  if (tab !== menuTab) { dmgEdit = -1; seatPick = -1; }
  menuTab = MENU_VIEWS[tab] ? tab : 'turn';
  const s = replay(g), names = g.seats.map(x => pname(x.player));
  const old = $('.sheet .sbody'), keep = old && old.dataset.tab === menuTab ? old.scrollTop : 0;
  $('#overlay').innerHTML = `<div class="dim sheetdim" data-act="dimClose"><div class="dialog sheet" data-menu="1" role="dialog" aria-modal="true">
    <nav class="rail">${MENU_TABS.map(([k, ic, l]) => `<button class="${k === menuTab ? 'on' : ''}" data-m="tab:${k}"><span>${ic}</span>${l}</button>`).join('')}</nav>
    <div class="smain"><div class="shead"><div class="grow ellipsis"><b>Turn ${s.turn} · ${esc(names[s.active])}</b> <span class="muted small">${duration(now() - g.startedAt)} game · ${mmss(now() - s.turnStartedAt)} this turn</span></div><button class="pill sec small" data-act="closeDialog" aria-label="Close">✕</button></div>
    <div class="sbody" data-tab="${menuTab}">${MENU_VIEWS[menuTab](g, s, names, msg)}</div></div></div></div>`;
  const nb = $('.sheet .sbody'); nb.scrollTop = menuTab === 'log' ? nb.scrollHeight : keep;
}
document.addEventListener('click', e => {
  const m = e.target.closest('.dialog[data-menu] [data-m]'); if (!m || m.disabled) return;
  const g = live(); if (!g) return; const n = g.seats.length, names = g.seats.map(x => pname(x.player));
  const [cmd, x, y, z] = m.dataset.m.split(':');
  const roll = r => openMenu(menuTab, r);
  switch (cmd) {
    case 'tab': return openMenu(x);
    case 'set': event(x, -1, 0, +y); return openMenu();
    case 'turn': event('turn'); closeDialog(); return;
    case 'undo': undo(); return openMenu();
    case 'd20': return roll('d20: ' + rint(1, 20));
    case 'd6': return roll('d6: ' + rint(1, 6));
    case 'coin': return roll(Math.random() < .5 ? 'Heads' : 'Tails');
    case 'first': { const j = rint(0, n - 1); event('active', -1, 0, j); return roll(`${names[j]} goes first`); }
    case 'dn': event('daynight', -1, 0, +x); return openMenu();
    case 'storm-': event('storm', -1, -1); return openMenu();
    case 'storm+': event('storm', -1, 1); return openMenu();
    case 'flip': S.meta.faceAcross = !S.meta.faceAcross; saveMeta(); renderPlay(); return openMenu();
    case 'shake': toggleShake().then(() => openMenu()); return;
    case 'shape': S.meta.shape = x; saveMeta(); renderPlay(); return openMenu();
    case 'orient': S.meta.orient = x; saveMeta(); renderPlay(); return openMenu();
    case 'kr': {
      const i = Math.min(KR.seat, n - 1), c = krCfg(g.seats[i].player);
      if (x === 'seat') KR.seat = +y;
      else if (x === 'trig') c.trig = Math.max(1, Math.min(KR_MAX.trig, c.trig + +y));
      else if (x === 'extra') c.extra = Math.max(0, Math.min(KR_MAX.extra, (c.extra || 0) + +y));
      else if (x === 'thumbs') c.thumbs = Math.max(0, Math.min(3, c.thumbs + +y));
      else if (x === 'storm') c.storm = !c.storm;
      else if (x === 'cast') krCast(g, i, false);
      else if (x === 'flip') krCast(g, i, true);
      saveMeta(); return openMenu();
    }
    case 'tk': {
      const i = Math.min(TK.seat, n - 1), c = tkCfg(g.seats[i].player), d = +y;
      if (x === 'seat') { TK.seat = +y; TK.last = null; }
      else if (x === 'dbl') c.dbl = Math.max(0, Math.min(8, c.dbl + d));
      else if (x === 'tpl') c.tpl = Math.max(0, Math.min(4, c.tpl + d));
      else if (x === 'add') c.add = Math.max(0, Math.min(10, c.add + d));
      else if (x === 'base') TK.base = Math.max(0, Math.min(999, TK.base + d));
      else if (x === 'set') TK.base = +y;
      else if (x === 'type') TK.type = y;
      else if (x === 'manu') c.manu = Math.max(0, Math.min(18, (c.manu || 0) + d));
      else if (x === 'make') { const each = tkEach(TK.base, c), t = each ? each * 3 : tkTotal(TK.base, c);
        if (t) { event('tokens', i, t, 0, { x: { base: TK.base, dbl: c.dbl, tpl: c.tpl, add: c.add, manu: c.manu || 0, type: each ? 'Clue, Food and Treasure' : TK.type, ...(each ? { each } : {}) } });
          TK.last = { seat: i, n: t, type: TK.type, label: each ? `${each} each of Clue, Food and Treasure` : '' }; } }
      saveMeta(); return openMenu();
    }
    case 'dedit': dmgEdit = dmgEdit === +x ? -1 : +x; return openMenu();
    case 'tag': { const idx = +x, v = y === 'src' ? +z : z, ev = g.events[idx]; if (ev) tagEvent(idx, { [y]: ev[y] === v ? null : v });
      const ne = live().events[idx]; if (ne && ne.src != null && ne.ty) dmgEdit = -1; return openMenu(); }
    case 'tagq': tagEvent(+x, { src: replay(g).active, ty: 'combat' }); dmgEdit = -1; return openMenu();
    case 'tagall': { const s = replay(g); tagMany(damageReport(g).rows.filter(r => r.kind === 'life' && r.turn === s.turn && r.src == null && !g.events[r.idx].ty)
      .map(r => [r.idx, r.s === s.active ? { ty: x } : { src: s.active, ty: x }])); return openMenu(); }
    case 'seat': {
      const j = +x;
      if (seatPick < 0) seatPick = j; else if (seatPick === j) seatPick = -1;
      else { const order = [...Array(n).keys()]; [order[seatPick], order[j]] = [order[j], order[seatPick]]; putGame(reseat(g, order)); seatPick = -1; renderPlay(); }
      return openMenu();
    }
    case 'seatrot': putGame(reseat(g, [...Array(n).keys()].map(i => (i + n - 1) % n))); renderPlay(); return openMenu();
    case 'end': closeDialog(); return go('end');
    case 'home': closeDialog(); return go('home');
    case 'restart': return askRestart();
    case 'quit': return openMenu('game', 'confirm');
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
  } else if (statTab === 'tonight') {
    body = tonightHtml();
  } else {
    body = games.length ? games.map(g => { const w = g.seats.filter(x => x.place === 1).map(x => pname(x.player));
      return `<div class="glass tap" data-go="game" data-id="${esc(g.id)}"><div class="row"><b class="grow">${g.test ? '<span class="muted">(sample, not counted)</span> ' : ''}${g.voided ? '<span class="muted">(void)</span> ' : ''}${w.length ? '🏆 ' + esc(w.join(' & ')) : esc(g.winMethod || '')}</b><span class="muted small">${dateStr(g.startedAt)}</span></div>
        <div class="muted small">${g.seats.map(x => esc(pname(x.player))).join(' · ')} · ${esc(g.winMethod || '')} · ${g.turns} turns</div></div>`; }).join('')
      : `<div class="muted">No games yet.</div>`;
  }
  return `${head('Stats & history')}<div class="tabs">${[['players', 'Players'], ['decks', 'Decks'], ['tonight', 'Tonight'], ['games', 'Games']].map(([k, l]) => `<button class="chip ${statTab === k ? 'on' : ''}" data-act="tab" data-v="${k}">${l}</button>`).join('')}</div>${body}`;
}
ACT.tab = a => { statTab = a.dataset.v; render(); };

function renderGameDetail() {
  const g = S.games[S.params.id]; if (!g) { S.screen = 'stats'; return renderStats(); }
  const names = g.seats.map(x => pname(x.player));
  const order = g.seats.map((x, i) => [x, i]).sort((a, b) => (a[0].place ?? 99) - (b[0].place ?? 99));
  return `${head(dateStr(g.startedAt), 'stats')}
  <div class="muted">${g.test ? '<b style="color:var(--warn)">Sample game, never counted.</b> ' : ''}${g.voided ? '<b style="color:var(--bad)">Void, not counted.</b> ' : ''}${esc(g.winMethod || '')} · ${g.turns} turns · ${duration((g.endedAt || g.updatedAt) - g.startedAt)} · started ${clock(g.startedAt)}</div>
  ${order.map(([x]) => `<div class="glass"><div class="row" style="flex-wrap:nowrap"><b style="width:40px;font-size:20px;color:${x.place === 1 ? 'var(--gold)' : 'var(--muted)'}">${x.place === 1 ? '🏆' : x.place ? '#' + x.place : ''}</b>${portraitHtml(x.player, 44)}
    <div class="grow"><b>${esc(pname(x.player))}</b><div class="muted small">${esc(deck(x.deck)?.title ?? 'no deck')}${x.finalLife != null ? ` · life ${x.finalLife}` : ''}${x.outHow ? ` · out turn ${x.outTurn} (${x.outHow})` : ''}</div></div></div></div>`).join('')}
  <div class="h2">Damage</div>${damageHtml(g, false)}${krSummary(g)}
  <div class="row"><button class="pill" data-act="rematch" data-id="${esc(g.id)}">Rematch</button><button class="pill sec" data-act="toggleVoid" data-id="${esc(g.id)}">${g.voided ? 'Count this game again' : 'Void (don\'t count)'}</button><button class="pill sec" data-act="showLog" data-id="${esc(g.id)}">Game log</button></div>`;
}
function krSummary(g) {
  const names = g.seats.map(x => pname(x.player));
  const lines = g.seats.map((_, i) => [i, krStats(g, i)]).filter(([, r]) => r.flips);
  const tk = g.seats.map((_, i) => [i, tkStats(g, i)]).filter(([, r]) => Object.keys(r).length);
  const tkHtml = tk.length ? `<div class="h2">Tokens made</div>${tk.map(([i, r]) => `<div class="small"><b>${esc(names[i])}</b>: ${Object.entries(r).map(([t, n]) => `${n} ${esc(t.toLowerCase())}`).join(' · ')}</div>`).join('')}` : '';
  return tkHtml + (lines.length ? `<div class="h2">Coin flips</div>${lines.map(([i, r]) => `<div class="small"><b>${esc(names[i])}</b>: ${r.casts} Krark casts · ${r.flips} flips · ${r.wins} won (${Math.round(r.wins * 100 / r.flips)}%) · ${r.copies} copies · back to hand ${r.returned}×</div>`).join('')}` : '');
}
/** Tonight: every game started in the last 16 hours, added up per player. */
function tonightHtml() {
  const since = now() - 16 * 3600e3, games = Object.values(S.games).filter(g => g.startedAt >= since && !g.test && !(g.voided && g.winMethod === 'Abandoned' && !g.events.length)).sort((a, b) => a.startedAt - b.startedAt);
  if (!games.length) return `<div class="muted">No games in the last 16 hours.</div>`;
  const P = new Map(), get = id => P.get(id) || P.set(id, { games: 0, wins: 0, lost: 0, dealt: 0, cmd: 0, poison: 0, milled: 0, outs: 0, kills: 0, flips: 0, fwins: 0, ty: {} }).get(id);
  for (const g of games) {
    const { R } = damageReport(g);
    g.seats.forEach((seat, i) => { const x = get(seat.player), r = R[i], k = krStats(g, i);
      x.games++; if (seat.place === 1) x.wins++; x.lost += r.lost; x.dealt += r.dealt; x.cmd += r.cmd; x.poison += r.poison; x.milled += r.milled; x.flips += k.flips; x.fwins += k.wins;
      for (const [t, v] of Object.entries(r.ty)) x.ty[t] = (x.ty[t] || 0) + v;
      if (r.out) { x.outs++; if (r.out.by != null && g.seats[r.out.by]) get(g.seats[r.out.by].player).kills++; } });
  }
  const rows = [...P].sort((a, b) => b[1].dealt - a[1].dealt);
  return `<div class="muted small">${games.length} game${games.length === 1 ? '' : 's'} since ${clock(games[0].startedAt)}. Damage only counts a source when it was tagged.</div>
  <div class="tablewrap"><table class="t dmg"><tr><th>Player</th><th class="n">Won</th><th class="n">Lost</th><th class="n">Dealt</th><th class="n">⚔</th><th class="n">☠</th><th class="n">Milled</th><th class="n">KOs</th><th class="n">Flips</th></tr>
  ${rows.map(([id, x]) => `<tr><td><div class="row" style="flex-wrap:nowrap">${portraitHtml(id, 26)}${esc(pname(id))}</div></td><td class="n">${x.wins}/${x.games}</td><td class="n">${x.lost}</td><td class="n">${x.dealt}</td><td class="n">${x.cmd}</td><td class="n">${x.poison}</td><td class="n">${x.milled}</td><td class="n">${x.kills}</td><td class="n">${x.flips ? `${x.fwins}/${x.flips}` : ''}</td></tr>`).join('')}</table></div>
  ${rows.filter(([, x]) => x.lost).map(([id, x]) => `<div class="small"><b>${esc(pname(id))}</b> lost ${x.lost}: ${Object.entries(x.ty).filter(([, v]) => v).sort((a, b) => b[1] - a[1]).map(([t, v]) => `${t === '?' ? 'untagged' : dmgLabel(t).toLowerCase()} ${v}`).join(' · ')}</div>`).join('')}`;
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
  <div class="glass"><div class="label">This device</div><p class="muted small">App version 0.2.0 (web 20261211-91c64e83) · device ${esc(S.meta.device)}</p><button class="pill sec small" data-act="checkUpdate">Check for updates</button> <button class="pill sec small" data-act="wipe">Erase data on this device…</button></div>`;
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
