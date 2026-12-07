// Phone test harness for the Stromo Table web app. Serves app/ from disk at its live path /magic/table/app/ through Playwright routing (no server).
// The deck list (/forge/rankings/decks.json) lives on stromoverse.com; set STROMOVERSE=path/to/stromoverse checkout to serve it too (optional).
// Usage:  import { openApp } from './harness.mjs';
//         const app = await openApp({ width: 667, height: 375 });   // landscape phone; 375x667 = upright (app turns itself sideways)
//         await app.newGame(4);            // picks the first 4 players and starts
//         const [x, y] = await app.center(1, 'minus');   // screen point of panel 1's left (minus) half; 'plus' for right half
//         await app.p.mouse.click(x, y);   // app.p is the Playwright page; use p.mouse for taps/drags/holds
//         console.log(await app.state());  // { life:[...], turn, active, monarch, initiative, events, lastEvents:[text...] }
//         await app.shot('name');          // saves /tmp/w/rev/shots/name.png (look at it with your image reader)
//         app.errors                        // page errors seen so far
//         await app.close();
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Playwright from the global install (npm i -g playwright); Chrome from CHROME or the usual Linux path.
const { chromium } = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright');
import { readFile, mkdir } from 'node:fs/promises';
const ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const SITE = (process.env.STROMOVERSE || '').replace(/[\\/]$/, '');
const APP = '/magic/table/app/';
const onDisk = p => p.startsWith(APP) ? ROOT + '/app/' + p.slice(APP.length) : SITE ? SITE + p : null;
const T = { js: 'text/javascript', css: 'text/css', html: 'text/html', json: 'application/json', webp: 'image/webp', png: 'image/png', webmanifest: 'application/manifest+json' };
export async function openApp({ width = 667, height = 375, shotDir = '/tmp/stromo-table-shots' } = {}) {
  await mkdir(shotDir, { recursive: true });
  const b = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await b.newContext({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  await ctx.route('**/*', async r => {
    const u = new URL(r.request().url()); if (u.host !== 'table.test') return r.abort();
    let p = decodeURIComponent(u.pathname); if (p.endsWith('/')) p += 'index.html';
    try { const f = onDisk(p); if (!f) throw 0; await r.fulfill({ body: await readFile(f), contentType: T[p.split('.').pop()] || 'application/octet-stream' }); } catch { await r.fulfill({ status: 404, body: '' }); }
  });
  const p = await ctx.newPage(); const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.goto('http://table.test/magic/table/app/'); await p.waitForTimeout(1200);
  const app = {
    p, errors,
    async newGame(n = 4) {
      await p.goto('http://table.test/magic/table/app/#setup'); await p.waitForTimeout(800);
      for (let k = 0; k < n; k++) await p.locator('.pcell[data-id]').nth(k).click();
      await p.click('[data-act="start"]'); await p.waitForTimeout(600);
    },
    async center(i, part = 'minus') { const bb = await p.locator(`#p${i} .${part}`).boundingBox(); return [bb.x + bb.width / 2, bb.y + bb.height / 2]; },
    async centerButton() { const bb = await p.locator('#center').boundingBox(); return [bb.x + bb.width / 2, bb.y + bb.height / 2]; },
    state: () => p.evaluate(() => { const g = live(); if (!g) return null; const s = replay(g), names = g.seats.map(x => pname(x.player));
      return { names, life: s.seats.map(x => x.life), out: s.seats.map(x => x.outHow), turn: s.turn, active: s.active, monarch: s.monarch, initiative: s.initiative, storm: s.storm, events: g.events.length, lastEvents: g.events.slice(-6).map(e => describe(e, names)) }; }),
    async shot(name) { await p.screenshot({ path: `${shotDir}/${name}.png` }); return `${shotDir}/${name}.png`; },
    close: () => b.close(),
  };
  return app;
}
