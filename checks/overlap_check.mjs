// Nothing a player reads or taps sits under the centre button, at every player count, table shape and screen.
// Run: node checks/overlap_check.mjs   (same needs as sim_game.mjs). Measures, so no reviewer has to guess.
import { openApp } from './harness.mjs';
const VIEWS = [[360, 780, 'small phone upright'], [412, 891, 'big phone upright'], [891, 412, 'big phone landscape'], [320, 568, 'tiny phone'],
  [820, 1180, 'tablet upright'], [1180, 820, 'tablet landscape'], [1366, 768, 'laptop'], [1920, 1080, 'TV / monitor']];
const fails = []; let checked = 0;
for (const [w, h, label] of VIEWS) {
  const app = await openApp({ width: w, height: h }), p = app.p;
  await app.newGame(6);   // start any game so the play screen exists; seat counts are then swapped in place
  const res = await p.evaluate(async () => {
    const out = [], sleep = ms => new Promise(r => setTimeout(r, ms));
    const base = live(), pool = base.seats;
    for (const orient of ['landscape', 'auto']) for (const n of [2, 3, 4, 5, 6]) for (const shape of n >= 5 ? ['ends', 'sides'] : ['ends']) for (const mana of [false, true]) {
      S.meta.orient = orient; S.meta.shape = shape;
      const g = { ...base, id: 'overlap-' + n, seats: pool.slice(0, n), events: [] }; S.games[g.id] = g; S.liveId = g.id;
      renderPlay();
      for (let i = 0; i < n; i++) { const a = (i + 1) % n, b = (i + 2) % n; event('cmd', i, 4 + i, a * 2); if (b !== i) event('cmd', i, 2, b * 2 + 1); event('poison', i, 1); event('c:tax', i, 1); }
      for (let i = 0; i < n; i++) panelState[i].mana = mana;
      refreshPlay(); await sleep(30);
      const c = $('#center').getBoundingClientRect(), cx = c.left + c.width / 2, cy = c.top + c.height / 2, R = c.width / 2;
      const sels = ['.who .names b', '.who .names span', '.who button', '.cm', '.chips .c', '.turnrow:not([hidden])', '.life', '.manabar'];
      for (const el of document.querySelectorAll('#play .panel')) for (const sel of sels) for (const e of el.querySelectorAll(sel)) {
        const r = e.getBoundingClientRect(); if (!r.width || !r.height || getComputedStyle(e).display === 'none') continue;
        if (sel === '.chips .c' && !e.textContent.trim()) continue;
        const nx = Math.max(r.left, Math.min(cx, r.right)), ny = Math.max(r.top, Math.min(cy, r.bottom));
        const d = Math.hypot(nx - cx, ny - cy);
        const pr = el.getBoundingClientRect(), outside = r.left < pr.left - 1 || r.right > pr.right + 1 || r.top < pr.top - 1 || r.bottom > pr.bottom + 1;
        out.push({ orient, n, shape, mana, seat: el.id, sel, under: d < R + 1, outside });
      }
      delete S.games[g.id];
    }
    return out;
  });
  checked += res.length;
  const bad = res.filter(r => r.under || r.outside);
  const seen = new Set();
  for (const b of bad) { const k = `${label} ${b.orient} ${b.n}p ${b.shape}${b.mana ? ' mana open' : ''}: ${b.seat} ${b.sel} ${b.under ? 'under the centre button' : 'sticks out of its panel'}`; if (!seen.has(k)) { seen.add(k); fails.push(k); } }
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ${label} (${w}x${h}): ${res.length} elements, ${bad.length} problems`);
  if (app.errors.length) fails.push(`${label}: page errors ${app.errors.join(' | ')}`);
  await app.close();
}
for (const f of fails.slice(0, 60)) console.log('  ' + f);
console.log(fails.length ? `${fails.length} FAILED (of ${checked} element checks)` : `all passed (${checked} element checks)`);
process.exit(fails.length ? 1 : 0);
