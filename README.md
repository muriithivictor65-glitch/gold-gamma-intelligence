# Gold Gamma Intelligence (GGI)

A personal analysis dashboard that takes **GLD options gamma exposure (GEX)**, converts the important GLD strikes into **approximate XAUUSD (gold spot) levels**, and combines them with your **candle data** to show where price is relative to those levels and what conditions would have to be met before a trade is worth considering.

It is a static website: HTML, CSS and vanilla JavaScript, no build step, no server, no paid API. Your data stays in your browser.

> **Not financial advice.** GLD strikes are not XAUUSD prices and the conversion is approximate. Positive gamma is not automatically bullish; negative gamma is not automatically bearish. GEX does not predict direction by itself, and "dealer positioning" depends entirely on your data provider's model. Support and resistance need price-action evidence. Every scenario is conditional, and **NO TRADE is a valid and common result.** Nothing here has been back-tested for profitability.

## Contents
1. [What it does](#what-it-does) · 2. [Quick start](#quick-start) · 3. [A typical session](#a-typical-session) · 4. [What data you need](#what-data-you-need) · 5. [How to read the results](#how-to-read-the-results) · 6. [The maths](#the-maths) · 7. [Project layout](#project-layout) · 8. [Tests](#tests) · 9. [Deploy to GitHub Pages](#deploy-to-github-pages) · 10. [Privacy and backups](#privacy-and-backups) · 11. [Connecting live data later](#connecting-live-data-later) · 12. [Known limitations](#known-limitations)

## What it does

| Tab | Purpose |
|---|---|
| Overview | Conversion ratio, bias, nearest levels, and answers to five questions: where is the gamma, where are the XAUUSD levels, what is price doing there, is it showing rejection/breakout/consolidation, what must happen before a trade. |
| Market Inputs | GLD and XAUUSD prices, timeframe (default 15 minutes), session, last-updated time, and an editable strike table with CSV import/export. |
| Gamma Analysis | Interactive GEX chart, largest positive/negative strikes, clusters, magnets, a rough gamma-flip estimate, expiration filter, adjustable significance threshold. |
| XAUUSD Levels | Converted strikes, reverse converters, step-by-step calculation breakdown, the Gold Spot trading map (price ladder) and support/resistance zones. |
| Market Structure | Candle entry/CSV import, candlestick chart with zones, swings (HH/HL/LH/LL), BOS/CHOCH, liquidity sweeps, equal highs/lows, fair value gaps, displacement, rejection candles, and how each is detected. |
| Trading Scenarios | Bias with a factor-by-factor explanation, the nine conditional outcomes with evidence / missing confirmation / targets / invalidation, an if-then playbook, your own notes. |
| Risk Calculator | Risk amount, price risk, reward, risk-to-reward and position size from **your broker's** contract specification. |
| Trading Journal | Save, edit, delete, search, review and export analyses (stored in your browser). |
| Settings | Thresholds, data-provider status, full backup and restore. |

Every number on screen is tagged **RAW** (what you entered), **CALC** (arithmetic), **INTERP** (a conditional interpretation) or **NOTE** (your own observation), so they are never confused.

## Quick start

**Locally:** download the folder and open `index.html` in a modern browser. That is all. Click **Market Inputs → Load demo data** to explore with example numbers (a banner stays visible while demo data is loaded; nothing else in the app contains market data).

**Online:** see [Deploy to GitHub Pages](#deploy-to-github-pages).

## A typical session

1. **Market Inputs:** enter the current GLD and XAUUSD prices (taken at the same moment) and set the timeframe. Enter or import your options strikes. Press **Calculate gamma levels**.
2. **Gamma Analysis:** check the chart and table. Click a strike for its interpretation and calculation breakdown. Adjust the significance threshold if too many or too few levels are marked.
3. **Market Structure:** import candles for the chosen timeframe (at least 30; more is better). Without candles, GGI assumes nothing about price action.
4. **XAUUSD Levels:** review the trading map. A level is "confirmed" only when candle data shows repeated rejections.
5. **Trading Scenarios:** read the bias and the stance. Enter your own higher-timeframe context if you have one. If the stance is NO TRADE, the page tells you why and what would have to change.
6. **Risk Calculator:** only if you decide to trade, size it from your own stop.
7. **Trading Journal:** save the snapshot and your notes; record the outcome later.

## What data you need

GGI does **not** supply market data. You provide:

* **GLD price and XAUUSD price**, ideally read at the same moment.
* **Signed options GEX per GLD strike**, from a data provider or your own calculation. Enter Call GEX and Put GEX exactly as supplied (Net GEX = Call + Put), or just Net GEX. Include the units your provider states.
  * **Open interest is not GEX** and is rejected. A real GEX estimate needs option gamma, the contract multiplier, the underlying price, open interest or position data, and an explicit dealer-position assumption.
  * Check the sign convention of your provider. GGI uses values exactly as given and warns if call GEX is negative or put GEX is positive.
* **Candles** for your timeframe (optional but needed for any price-action conclusion).

**Strike CSV** (header row required; blank = missing, `0` = a real zero):

```
Expiration,Strike,Call_GEX,Put_GEX,Net_GEX
2026-12-19,339,20,-1,19
2026-12-19,340,30,-2,28
```

**Candle CSV** (chronological, one timeframe; time optional but recommended):

```
Time,Open,High,Low,Close,Volume
2026-12-15T08:00:00Z,3700,3701,3699,3700.5,120
```

Malformed files are rejected with row numbers and **nothing is changed**; they are never silently accepted.

## How to read the results

* **Gamma classes.** *Major* means a strike's |net GEX| is at least the significance threshold (default 50%) of the largest. Small bars stay "minor". A *magnet* is a major positive strike at 75%+ of the largest. *Clusters* are neighbouring same-sign strikes. The *gamma flip* is only a rough interpolated sign change between strikes, not a full dealer-gamma profile.
* **Expiration matters.** Expired options are excluded and counted. Combined expirations are flagged; use the filter to look at one.
* **Support/resistance zones** come from candle swings, equal highs/lows and gamma levels. *Candidate* = a price-action level exists. *Confirmed* = at least two separate rejections in your candles. A gamma level on its own never becomes support or resistance; it can only label a zone (magnet, potential reversal / breakout / breakdown zone).
* **The nine outcomes** (resistance rejection, support rejection, bullish breakout, bearish breakdown, false breakout, false breakdown, consolidation, negative-gamma momentum, gamma-magnet approach) each list the conditions met (✓), those still needed (○), reference levels and an invalidation level. "Conditions met" is not a prediction.
* **Bias** weighs market structure, room between support and resistance, momentum, price-action confirmation and your higher-timeframe context. **Gamma adds no directional score**; it can only raise a *high volatility risk* flag. A conditional long/short stance requires an aligned scenario with all conditions met and no higher-timeframe conflict. Otherwise: **NO TRADE**, with reasons.
* **Risk calculator.** Position size = risk amount ÷ (price risk × contract size × USD→account rate), rounded **down** to your volume step. No broker specification is assumed: without contract size and account currency, size is withheld and the missing items are listed. Spread, slippage, swaps and commissions are not modelled.

## The maths

```
R                  = XAUUSD price / GLD price                     (A)
XAUUSD equivalent  = GLD strike × R                               (B)
GLD equivalent     = XAUUSD price / R                             (C)
Distance           = converted level − current XAUUSD price       (D, signed)
Percentage         = Distance / current XAUUSD price × 100        (E)
Absolute distance  = | converted level − current XAUUSD price |   (F)

Risk amount        = balance × risk % / 100
Price risk         = | entry − stop |
Reward distance    = | take-profit − entry |
Risk-to-reward     = reward distance / price risk
```

Worked example (GLD 338.37, XAUUSD 3699): R = 10.9318; strikes 337 / 338 / 339 / 340 / 341 convert to 3684.02 / 3694.96 / 3705.89 / 3716.82 / 3727.75.

> **Note on the brief's example.** The brief quotes 338 → "about 3695.01". That figure comes from rounding R to 10.932 *before* multiplying (338 × 10.932 = 3695.016). At full precision, which the brief also requires, the result is **3694.96**. GGI uses full precision internally and rounds only for display; the tests cover both numbers.

## Project layout

```
index.html / style.css / script.js   dashboard (script.js = view logic + DOM layer)
calculations.js                      Formulas A–F, validation, breakdown
gamma-engine.js                      GEX parsing, expiry, classification, clusters, flip, CSV
market-analysis.js                   candles, structure, zones, 9 outcomes, bias, trading map
risk-management.js                   risk calculator
vendor/chart.umd.js                  Chart.js 4.4.7 (MIT), vendored so no CDN is needed
tests/                               test suites, mutation check, TEST_REPORT.md
```

The four engine files are pure functions with no DOM access, so they can be reused or tested on their own.

## Tests

```
node tests/run-node.js        # 238 logic + view-model tests, no install needed
open tests/tests.html         # the same 238 tests in your browser
npm install                   # once: installs jsdom (dev only)
node tests/run-ui.js          # 34 interactive UI tests on the real index.html
node tests/mutation-check.js  # breaks the code 23 ways and checks the tests notice
npm test                      # logic + UI
node tests/make-report.js     # regenerates tests/TEST_REPORT.md from a real run
```

`tests/TEST_REPORT.md` has the results of the last full run. What the tests do **not** prove: how the page looks or feels on real phones and desktops (jsdom has no layout engine or real canvas), or that the scenarios help you make money. The outcome engine is verified against hand-built candle sequences that match the written conditions, not against historical gold data.

## Deploy to GitHub Pages

GitHub Pages serves the folder as-is. You need a GitHub account. On the free plan the repository must be **public**, which makes the *code* public. Your *data* never goes to GitHub: it stays in your browser. Do not commit exports or backups (`.gitignore` already skips the usual file names) and never commit API keys.

### Option A: in the browser (no git needed)

1. On GitHub, click **New repository**. Name it (for example `gold-gamma-intelligence`), choose **Public**, and click **Create repository**.
2. Click **uploading an existing file**. Drag in the **contents** of the project folder (not the folder itself) so `index.html` sits at the top level, with the `vendor` and `tests` folders beside it. Commit the upload.
3. Open **Settings → Pages**. Under *Build and deployment*, set **Source** to *Deploy from a branch*, **Branch** to `main` and the folder to `/ (root)`, then **Save**.
4. Wait one to two minutes and refresh the page. The address appears at the top: `https://<your-username>.github.io/<repository-name>/`.

### Option B: command line

```bash
cd gold-gamma-intelligence          # the project folder
git init
git add .
git commit -m "Gold Gamma Intelligence"
git branch -M main
git remote add origin https://github.com/<your-username>/<repository-name>.git
git push -u origin main
```

Then do step 3 above.

### Updating

Change a file, then `git add . && git commit -m "message" && git push`. Pages redeploys automatically. Your browser may cache the old version; hard-refresh (Ctrl/Cmd+Shift+R).

### If something is wrong

| Symptom | Likely cause |
|---|---|
| 404 page | Pages not enabled yet, wrong branch/folder, or `index.html` is inside a subfolder instead of the repository root. |
| Page loads but is unstyled or the chart is missing | `style.css` or the `vendor` folder was not uploaded. |
| "Chart library did not load" | `vendor/chart.umd.js` missing or blocked; the tables still show the same data. |
| My data is gone | Browser storage is per address. The local file and the Pages site are different places. Use **Settings → Export everything** and **Import backup** to move data. |

Note: all project sites under `<username>.github.io` share one browser origin, so other pages you host there could read this app's localStorage (keys start with `ggi.`). It is not secret data, but do not host untrusted code on the same account.

## Privacy and backups

All data is stored in your browser's localStorage. The app makes **no network requests** (the code contains no `fetch`, `XMLHttpRequest` or external URLs). Clearing browser data erases it, so use **Settings → Export everything (JSON)** regularly. The journal also exports as CSV or JSON.

## Connecting live data later

There is no API connection and no field for API keys. To add live data safely, fetch it from a backend you control (so keys stay on the server) and pass it to the page:

```js
GGI.app.applyExternalData({
  provider: 'MyBackend',            // required: always shown in the header
  delayed: true,                    // true | false | null (unknown)
  asOf: '2026-12-15T10:00:00Z',     // optional
  gldPrice: 338.37, xauPrice: 3699, // optional
  optionsRows: [{ expiration: '2026-12-19', strike: 340, callGex: 30, putGex: -2 }],   // optional
  candles: [{ time: '2026-12-15T09:45:00Z', open: 3699, high: 3701, low: 3698, close: 3700 }] // optional
});
```

The payload is validated exactly like manual entry; any invalid field rejects the whole payload. Missing fields are left unchanged and reported, never invented. The provider name and delay status stay visible.

## Known limitations

* **Data quality is on you.** GEX numbers depend on the provider's model; GGI cannot verify them. The dealer-model warning is shown with every gamma result.
* **Approximate conversion.** GLD and spot gold drift apart (fees, premium/discount, timing). Re-enter both prices together; stale or mismatched prices make every converted level wrong by the same ratio error. The app warns about old timestamps and candles far from the entered price.
* **Simplified gamma flip.** It is an interpolated sign change between strikes, not a recomputed dealer-gamma profile.
* **Scenario rules are mechanical.** They apply stated conditions to candle data and cannot see news, liquidity, spreads or context. They have not been back-tested.
* **Time zones.** Expiry checks use your device's local date unless you override the analysis date.
* **Large candle sets.** All candles are analysed, but only the latest 200 rows are shown for editing, and the chart shows the latest 120.
* **Browser support.** Built for current evergreen browsers (Chrome, Edge, Firefox, Safari). Not tested on real devices by the author's automated suite.
* **No licence is set** (`package.json` says `UNLICENSED`). Add a licence if you share the code.
