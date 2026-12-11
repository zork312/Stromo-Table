// Seat layouts and tap zones on an upright phone (the app turns itself sideways) and a landscape tablet.
// Run: node checks/layout_check.mjs   (same needs as sim_game.mjs)
import { openApp } from './harness.mjs';
const fails = [];
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails.push(msg); };
const mid = b => [b.x + b.width / 2, b.y + b.height / 2];

for (const [w, h, label] of [[412, 891, 'phone upright'], [1180, 820, 'tablet']]) {
  const app = await openApp({ width: w, height: h }), p = app.p;
  const st = () => app.state(), box = sel => p.locator(sel).first().boundingBox();
  await app.newGame(5);
  const rot = await p.evaluate(() => [...document.querySelectorAll('.panel')].map(e => +e.dataset.rot));
  ok(rot[0] === 90 && rot.slice(1).every(r => r === 0 || r === 180), `${label} 5 players: seat 1 is the end seat, turned to face the end`);
  const pb = await Promise.all([0, 1, 2, 3, 4].map(i => box('#p' + i)));
  const area = b => b.width * b.height;
  ok(area(pb[0]) > area(pb[1]) * 1.6, `${label} 5 players: the end seat is the big one, the rest is a 2×2`);

  // tap in the life zone counts
  const life = await box('#p1 .life'), minus = await box('#p1 .minus');
  await p.mouse.click(...mid(minus)); await p.waitForTimeout(60);
  ok((await st()).life[1] === 39, `${label}: a tap in the life zone counts`);
  // tap on the name strip does nothing
  const nm = await box('#p1 .names');
  await p.mouse.click(...mid(nm)); await p.waitForTimeout(60);
  ok((await st()).life[1] === 39, `${label}: a tap on the name strip at the top does nothing`);
  // tap right next to the centre button does nothing (on the panel side of it)
  const cb = await box('#center'), [cx, cy] = mid(cb);
  for (const i of [1, 2, 3, 4]) {
    const b = pb[i], [px, py] = mid(b), d = Math.hypot(px - cx, py - cy), r = cb.width / 2 + 14;
    const x = cx + (px - cx) / d * r, y = cy + (py - cy) / d * r;
    const before = (await st()).life[i]; await p.mouse.click(x, y); await p.waitForTimeout(60);
    ok((await st()).life[i] === before, `${label}: a tap just outside the centre button doesn't change seat ${i + 1}`);
  }
  // rest a finger (hold starts), then swipe across others: no life change, damage pad opens
  const before = (await st()).life.slice();
  const [sx, sy] = mid(await box('#p1 .plus'));
  await p.mouse.move(sx, sy); await p.mouse.down(); await p.waitForTimeout(700);
  for (const i of [2, 3]) { await p.mouse.move(...mid(pb[i]), { steps: 10 }); }
  await p.mouse.up(); await p.waitForTimeout(200);
  ok((await st()).life.join() === before.join(), `${label}: resting a finger before a swipe gives the hold back (no life change)`);
  ok(await p.locator('.pad').count() === 1 && /−1 to 2 players/.test(await p.locator('[data-pad-act="go"]').innerText()), `${label}: ...and the swipe still hits both players`);
  await p.click('[data-pad-act="cancel"]');
  // a long rest (1.5 s, the hold already at +9 or so) and then a swipe: still all taken back, still a drag
  await p.mouse.move(sx, sy); await p.mouse.down(); await p.waitForTimeout(1500);
  for (const i of [2, 3]) { await p.mouse.move(...mid(pb[i]), { steps: 10 }); }
  await p.mouse.up(); await p.waitForTimeout(200);
  ok((await st()).life.join() === before.join() && await p.locator('.pad').count() === 1, `${label}: a 1.5 s rest before a swipe is also taken back, and the swipe still counts`);
  await p.click('[data-pad-act="cancel"]');
  // a real hold still repeats
  await p.mouse.move(sx, sy); await p.mouse.down(); await p.waitForTimeout(1300); await p.mouse.up(); await p.waitForTimeout(100);
  ok((await st()).life[1] > before[1] + 3, `${label}: holding still keeps adding`);
  await p.evaluate(() => undo());
  // pull towards the middle of the table on the turned end seat = +10
  const n0 = mid(await box('#p0 .names')), l0 = mid(await box('#p0 .life'));
  const v = [n0[0] - l0[0], n0[1] - l0[1]], vl = Math.hypot(...v), u = [v[0] / vl, v[1] / vl];
  const s0 = (await st()).life[0];
  await p.mouse.move(l0[0] + u[0] * 30, l0[1] + u[1] * 30 + 40 * (u[0] ? 1 : 0)); await p.mouse.down();
  await p.mouse.move(l0[0] + u[0] * 105, l0[1] + u[1] * 105 + 40 * (u[0] ? 1 : 0), { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(100);
  ok((await st()).life[0] === s0 + 10, `${label}: pulling "up" on the turned end seat (towards its name) is +10`);
  // commander damage from each opponent shows on the panel
  await p.evaluate(() => { event('cmd', 2, 6, 0); event('cmd', 2, 4, 6); }); await p.waitForTimeout(100);
  const pills = await p.locator('#p2 .cm').allInnerTexts();
  ok(pills.length === 2 && /6\s*$/.test(pills[0]) && /4\s*$/.test(pills[1]), `${label}: commander damage pills per opponent, biggest first (${pills.join(' | ').replace(/\s+/g, ' ')})`);
  // a tap on a commander pill is not a life tap
  const before2 = (await st()).life[2]; await p.mouse.click(...mid(await box('#p2 .cm'))); await p.waitForTimeout(80);
  ok((await st()).life[2] === before2, `${label}: tapping a commander pill doesn't change life`);
  // relaxed double-tap on the centre button (120 ms presses, 220 ms apart) = next turn; a third tap opens nothing
  const t0 = (await st()).turn;
  for (const k of [0, 1, 2]) { await p.mouse.move(cx, cy); await p.mouse.down(); await p.waitForTimeout(120); await p.mouse.up(); await p.waitForTimeout(k < 2 ? 220 : 700); }
  ok((await st()).turn === t0 + 1 && !(await p.locator('.sheet').count()), `${label}: slow double-tap = next turn, and a third tap doesn't open the menu`);
  const t1 = (await st()).turn;   // very relaxed double-tap: 150 ms presses, 280 ms apart (second press still down when the menu timer would fire)
  for (const k of [0, 1]) { await p.mouse.move(cx, cy); await p.mouse.down(); await p.waitForTimeout(150); await p.mouse.up(); await p.waitForTimeout(k ? 700 : 280); }
  ok((await st()).turn === t1 + 1 && !(await p.locator('.sheet').count()), `${label}: very relaxed double-tap = next turn, no menu`);
  await p.mouse.click(cx, cy); await p.waitForTimeout(600);
  ok(await p.locator('.sheet').count() === 1, `${label}: a single tap still opens the menu`);
  await p.click('.sheet [data-act="closeDialog"]');
  await app.shot(`layout-${w}x${h}-5`);
  // 6 players, then the long-sides shape
  ok(app.errors.length === 0, `${label} 5 players: no page errors` + (app.errors.length ? ': ' + app.errors.join(' | ') : ''));
  await app.close();
  const app6 = await openApp({ width: w, height: h }); const p6 = app6.p; await app6.newGame(6);
  ok((await p6.evaluate(() => [...document.querySelectorAll('.panel')].map(e => +e.dataset.rot))).join() === '90,0,0,270,0,0', `${label} 6 players: end seats at both ends`);
  await app6.shot(`layout-${w}x${h}-6`);
  await p6.evaluate(() => { S.meta.shape = 'sides'; saveMeta(); renderPlay(); });
  ok((await p6.evaluate(() => [...document.querySelectorAll('.panel')].map(e => +e.dataset.rot))).every(r => r === 0 || r === 180), `${label} 6 players, long sides: nobody at the ends`);
  await p6.evaluate(() => { S.meta.shape = 'ends'; saveMeta(); });
  ok(app6.errors.length === 0, `${label}: no page errors` + (app6.errors.length ? ': ' + app6.errors.join(' | ') : ''));
  await app6.close();
}
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
