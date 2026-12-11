# Stromo Table

Commander life tracker web app for phones (installable, works offline). Live at
**stromoverse.com/magic/table/app/**.

## What's here

- `app/` – the web app exactly as served: `index.html`, `app.js`, `app.css`, `sw.js`
  (service worker), `manifest.webmanifest`, icons, `data/library.json` and player art.
- `checks/` – `layout_check.mjs` checks the 5 and 6 player seat layouts, the tap zones and the hold-then-swipe rule
  on an upright phone and a tablet. `sim_game.mjs` plays a whole simulated 4-player game on a landscape phone
  through the real gestures and checks the results. It also writes `sample_game.json`
  (marked `test:true`, so it never counts toward Elo, stats or Tonight).

History before this repo existed came over from `zork312/stromoverse` (`magic/table/app/`
and `magic/table/checks/`).

## Run the check

```
npm i -g playwright        # and Chrome; set CHROME=path if it isn't /usr/bin/google-chrome
node checks/sim_game.mjs
node checks/layout_check.mjs
```

The app reads the deck list from `/forge/rankings/decks.json` on stromoverse.com. The check
runs without it; to serve it too, point `STROMOVERSE` at a stromoverse checkout.

## Versions

The version string `YYYYMMDD-hash` appears in `app/index.html` (`?v=`), `app/sw.js` (`CACHE`)
and the Settings text. Bump all three together, or phones keep the old cached copy.

## Releasing to stromoverse.com

stromoverse.com keeps a copy of `app/` at `magic/table/app/`. Nothing goes live until
Zorkra says "push it". Then, from a stromoverse checkout:

```
scripts/sync-stromo-table.sh /path/to/stromo-table
git commit -- magic/table/app      # the script prints a suggested message
git push origin HEAD:main          # Cloudflare deploys main automatically
```

Don't edit `magic/table/app/` in stromoverse directly; change it here and copy it in.

## Android app

The original Android app lives at `A:\Dev\StromoTable` on the desktop and isn't in this
repo yet. Its `tools/build_webapp.py` is mentioned in `sw.js`; check whether it regenerates
`app.js` before running it, so changes made here aren't overwritten.
