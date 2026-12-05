// Plays one whole simulated Commander game on a landscape phone through the real gestures and checks the results.
// Run: node magic/table/checks/sim_game.mjs        (needs: npm i -g playwright, and Chrome; set CHROME=path if elsewhere)
// It also writes sample_game.json: that game, marked test:true, so loading it never counts toward Elo, stats or Tonight.
import { openApp } from './harness.mjs';
import { writeFile } from 'node:fs/promises';
const app = await openApp({ width: 667, height: 375 }), p = app.p, fails = [];
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails.push(msg); };
const pt = async (i, part = 'minus', dx = 0, dy = 0) => { const [x, y] = await app.center(i, part); return [x + dx, y + dy]; };
const tap = async (i, part, dx, dy) => { const [x, y] = await pt(i, part, dx, dy); await p.mouse.click(x, y); await p.waitForTimeout(60); };
const pull = async (i, dy) => { const [x, y] = await pt(i, 'plus', 0, dy > 0 ? -20 : 20); await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x, y + dy, { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(80); };
const drag = async (path, release = true) => { const [x, y] = await pt(path[0]); await p.mouse.move(x, y); await p.mouse.down();
  for (const i of path.slice(1)) { const [tx, ty] = await pt(i, 'minus', 30); await p.mouse.move(tx, ty, { steps: 10 }); } if (release) { await p.mouse.up(); await p.waitForTimeout(150); } };
const menu = async tab => { const [x, y] = await app.centerButton(); await p.mouse.click(x, y); await p.waitForTimeout(400); if (tab) await p.click(`[data-m="tab:${tab}"]`); };
const close = () => p.click('.sheet [data-act="closeDialog"]');
const st = () => app.state();

await app.newGame(4);
let s = await st(); ok(s.life.join() === '40,40,40,40', 'starts at 40');
const nb = await p.locator('#p1 .life').boundingBox(), mb = await p.locator('#p1 .minus').boundingBox(), nx = nb.x + nb.width * .2;
await p.mouse.click(nx, nb.y + nb.height / 2); await p.waitForTimeout(60);
ok((await st()).life[1] === (nx < mb.x + mb.width ? 39 : 41) && !(await p.locator('.keypad').count()), 'a tap on the big number counts for the half it is over (no keypad pops up)');
await p.evaluate(() => undo()); await tap(1, 'minus'); await tap(1, 'minus');
await tap(2, 'plus', 8, 6); ok((await st()).life[2] === 41, 'sloppy tap +1');
await pull(3, -70); ok((await st()).life[3] === 50, 'pull up 70px: +10');
await pull(3, 75); ok((await st()).life[3] === 40, 'pull down: −10');
await drag([0, 1]); ok(await p.locator('.pad').count() === 1, 'drag onto a neighbour opens the damage pad');
await p.click('[data-pad-act="set:5"]'); await p.click('[data-pad-act="go"]'); await p.waitForTimeout(100);
s = await st(); ok(s.life[1] === 33 && /from Alex/.test(s.lastEvents.at(-1)), 'damage pad: 5 combat from seat 1 to seat 2');
await menu('table'); await p.click('[data-m="set:monarch:2"]'); await close();
await drag([0, 2]); await p.click('[data-pad-act="set:3"]'); await p.click('[data-pad-act="go"]'); await p.waitForTimeout(100);
s = await st(); ok(s.monarch === 0, 'combat damage to the monarch moves the crown to the attacker');
await drag([0, 1, 2, 3, 0]); ok(/all others/.test(await p.locator('.pad h2').innerText()), 'loop back to the attacker: all others');
await p.click('[data-pad-act="gain"]'); await p.click('[data-pad-act="go"]'); await p.waitForTimeout(100);
s = await st(); ok(s.life[0] === 43, 'lifelink: attacker gains 3');
const [cx, cy] = await app.centerButton(); const t0 = (await st()).turn;
await p.mouse.click(cx, cy); await p.waitForTimeout(70); await p.mouse.click(cx, cy); await p.waitForTimeout(400);
ok((await st()).turn === t0 + 1 && (await st()).active === 1, 'double-tap centre: next turn, clockwise to seat 2');
await menu('coins'); await p.click('[data-m="kr:trig:1"]'); await p.click('[data-m="kr:extra:1"]');
for (let k = 0; k < 5; k++) await p.click('[data-m="kr:cast"]');
s = await st(); ok(s.storm === 5 && /cast with 4 Krark triggers/.test(s.lastEvents.at(-1)), 'Krark: 2 Krarks + Veyran = 4 flips a cast, storm counts casts');
await p.click('[data-m="tab:tokens"]'); await p.click('[data-m="tk:dbl:1"]'); await p.click('[data-m="tk:set:3"]'); await p.click('[data-m="tk:make"]');
ok(/made 6 creatures/.test((await st()).lastEvents.at(-1)), 'Tokens: 3 with one doubler = 6');
await p.click('[data-m="tk:type:Treasure"]'); await p.click('[data-m="tk:manu:1"]'); await p.click('[data-m="tk:manu:1"]'); await p.click('[data-m="tk:set:1"]');
ok(/6 each/.test(await p.locator('.tkbig').innerText()), 'Academy Manufactor ×2 with one doubler: 1 Treasure → 6 each (1 × 2 × 3)');
await p.click('[data-m="tk:make"]'); ok(/made 6 each of Clue, Food and Treasure \(18 tokens, 2 Academy Manufactors/.test((await st()).lastEvents.at(-1)), 'Manufactor make is logged per kind');
await p.click('[data-m="tk:type:Creature"]'); ok(/only changes Clues/.test(await p.locator('.sbody').innerText()), 'Manufactor note on creature tokens');
await p.click('[data-m="tk:manu:-1"]'); await p.click('[data-m="tk:manu:-1"]');
await p.click('[data-m="tab:seats"]'); await p.click('[data-m="seat:0"]'); await p.click('[data-m="seat:3"]'); await close();
s = await st(); ok(s.names[0] === 'Comstock' && s.active === 1, 'seat swap keeps the turn with the same player');
await p.locator('#p2 [data-more]').click(); await p.locator('#p2 [data-ev*="decked"]').click(); await p.locator('#p2 [data-cdone]').click();
s = await st(); ok(s.out[2] === 'mill', 'Decked out = out by mill');
if (await p.locator('[data-act="keepPlaying"]').count()) await p.click('[data-act="keepPlaying"]');
// finish: everyone but seat 1 concedes, then record
for (const i of [0, 3]) { await p.evaluate(i => event('concede', i, 0, 1), i); }
await p.waitForTimeout(200); await p.click('[data-act="toEnd"]'); await p.waitForTimeout(200); await p.click('[data-act="saveGame"]'); await p.waitForTimeout(300);
const game = await p.evaluate(() => Object.values(S.games).find(g => g.endedAt));
ok(game && game.seats.some(x => x.place === 1), 'game recorded with a winner');
ok(await p.locator('.h2', { hasText: 'Damage' }).count() === 1, 'game page shows the damage report');
ok(app.errors.length === 0, 'no page errors' + (app.errors.length ? ': ' + app.errors.join(' | ') : ''));
await writeFile(new URL('./sample_game.json', import.meta.url), JSON.stringify({ format: 'stromotable-backup-1', note: 'Simulated test game (sim_game.mjs). test:true keeps it out of Elo, stats and Tonight.', games: [{ ...game, test: true }] }, null, 1));
await app.close();
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
