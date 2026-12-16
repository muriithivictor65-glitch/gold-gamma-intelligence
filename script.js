/*!
 * GOLD GAMMA INTELLIGENCE (GGI) - script.js
 * Stage 5: dashboard. Pure view-model/HTML builders (tested in Node) + a thin DOM layer.
 *
 * Data flow:  inputs (state) -> runAnalysis() -> result object -> render*() functions.
 * The engines (calculations / gamma-engine / market-analysis / risk-management) do all the maths;
 * this file only validates what the user typed, calls them, and presents the result.
 *
 * Four kinds of information are kept visibly separate in the UI:
 *   RAW (what you typed/imported) | CALC (arithmetic) | INTERP (conditional interpretation) | NOTE (your observations)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./calculations.js'), require('./gamma-engine.js'), require('./market-analysis.js'), require('./risk-management.js'), root);
  } else {
    root.GGI = root.GGI || {};
    root.GGI.App = factory(root.GGI.Calc, root.GGI.Gamma, root.GGI.Market, root.GGI.Risk, root);
  }
})(typeof self !== 'undefined' ? self : this, function (Calc, Gamma, Market, Risk, root) {
  'use strict';

  // ------------------------------------------------------------------ config

  const STORAGE_KEYS = { state: 'ggi.state.v1', journal: 'ggi.journal.v1' };
  const TIMEFRAMES = [['1m', '1 minute'], ['5m', '5 minutes'], ['15m', '15 minutes'], ['30m', '30 minutes'], ['1h', '1 hour'], ['4h', '4 hours'], ['1d', 'Daily']];
  const TF_MINUTES = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };
  const SESSIONS = ['Not specified', 'Asian', 'London', 'New York', 'London / New York overlap', 'Off-hours'];
  const MAX_STRIKE_ROWS = 2000, MAX_CANDLE_ROWS = 5000;

  const DEFAULT_SETTINGS = {
    gamma: { significanceThreshold: 0.5, magnetThreshold: 0.75, clusterThreshold: 0.3, clusterMaxGap: 2, minClusterSize: 2, nearbyDistanceUSD: 15,
      flipMinFraction: 0.05, minStrikesForFlip: 5, thresholdScope: 'global', includeExpired: false },
    market: { atrPeriod: 14, swingLookback: 2, zoneHalfWidthUSD: null, zoneHalfWidthATR: 0.5, confirmRejections: 2, displacementBodyATR: 1.5,
      rejectionWickRatio: 0.6, minCandles: 30, proximityATR: 4 }
  };

  const SETTING_FIELDS = [
    { path: 'settings.gamma.significanceThreshold', label: 'Significant concentration threshold (% of largest |net GEX|)', scale: 100, step: 1, group: 'Gamma' },
    { path: 'settings.gamma.magnetThreshold', label: 'Gamma magnet threshold (% of largest |net GEX|)', scale: 100, step: 1, group: 'Gamma' },
    { path: 'settings.gamma.clusterThreshold', label: 'Cluster member threshold (%)', scale: 100, step: 1, group: 'Gamma' },
    { path: 'settings.gamma.clusterMaxGap', label: 'Max gap between cluster strikes (GLD $)', step: 0.5, group: 'Gamma' },
    { path: 'settings.gamma.minClusterSize', label: 'Minimum strikes in a cluster', step: 1, group: 'Gamma' },
    { path: 'settings.gamma.nearbyDistanceUSD', label: '"Nearby" distance from current price (XAUUSD $)', step: 1, group: 'Gamma' },
    { path: 'settings.gamma.flipMinFraction', label: 'Gamma flip noise floor (%)', scale: 100, step: 1, group: 'Gamma' },
    { path: 'settings.gamma.minStrikesForFlip', label: 'Minimum strikes for a flip estimate', step: 1, group: 'Gamma' },
    { path: 'settings.gamma.thresholdScope', label: 'Threshold scope', type: 'select', options: [['global', 'Global (vs largest |net|)'], ['perSide', 'Per side (each sign vs its own maximum)']], group: 'Gamma' },
    { path: 'settings.gamma.includeExpired', label: 'Include expired options in the analysis', type: 'checkbox', group: 'Gamma' },
    { path: 'settings.market.atrPeriod', label: 'ATR period (candles)', step: 1, group: 'Market structure' },
    { path: 'settings.market.swingLookback', label: 'Swing lookback (candles each side)', step: 1, group: 'Market structure' },
    { path: 'settings.market.zoneHalfWidthATR', label: 'Zone half-width (ATR multiple)', step: 0.1, group: 'Market structure' },
    { path: 'settings.market.zoneHalfWidthUSD', label: 'Zone half-width (XAUUSD $) - overrides ATR if set', step: 0.5, nullable: true, group: 'Market structure' },
    { path: 'settings.market.confirmRejections', label: 'Rejections needed to call a level "confirmed"', step: 1, group: 'Market structure' },
    { path: 'settings.market.displacementBodyATR', label: 'Displacement: minimum body (ATR multiple)', step: 0.1, group: 'Market structure' },
    { path: 'settings.market.rejectionWickRatio', label: 'Rejection: minimum wick share of range (%)', scale: 100, step: 5, group: 'Market structure' },
    { path: 'settings.market.minCandles', label: 'Minimum candles for a bias', step: 1, group: 'Market structure' },
    { path: 'settings.market.proximityATR', label: 'Scenario relevance distance (ATR)', step: 0.5, group: 'Market structure' }
  ];

  const KIND_TEXT = { raw: 'RAW', calc: 'CALC', interp: 'INTERP', user: 'NOTE' };
  const CLASS_LABELS = {
    major_positive: ['pos', 'Major positive'], major_negative: ['neg', 'Major negative'], gamma_magnet: ['mag', 'Gamma magnet'],
    gamma_cluster_positive: ['pos soft', 'Positive cluster'], gamma_cluster_negative: ['neg soft', 'Negative cluster'],
    gamma_flip_zone: ['flip', 'Flip zone'], minor: ['muted', 'Minor'], incomplete: ['warn', 'Incomplete data']
  };
  const ZONE_LABELS = {
    confirmed_support: ['pos', 'Confirmed support'], candidate_support: ['pos soft', 'Candidate support'],
    confirmed_resistance: ['neg', 'Confirmed resistance'], candidate_resistance: ['neg soft', 'Candidate resistance'],
    gamma_magnet: ['mag', 'Gamma magnet'], potential_reversal_zone: ['flip', 'Potential reversal zone'],
    potential_breakout_zone: ['warn', 'Potential breakout zone'], potential_breakdown_zone: ['warn', 'Potential breakdown zone']
  };
  const BIAS_LABELS = {
    strong_bullish: ['pos', 'Strong bullish conditions'], bullish: ['pos soft', 'Bullish conditions'], neutral: ['muted', 'Neutral conditions'],
    bearish: ['neg soft', 'Bearish conditions'], strong_bearish: ['neg', 'Strong bearish conditions'],
    high_volatility_risk: ['warn', 'High volatility risk'], insufficient_information: ['muted', 'Insufficient information']
  };
  const STANCE_LABELS = { NO_TRADE: 'NO TRADE', LONG_CONDITIONAL: 'Long conditions met (conditional)', SHORT_CONDITIONAL: 'Short conditions met (conditional)' };

  // ----------------------------------------------------------------- helpers

  function esc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  const has = function (v) { return String(v === null || v === undefined ? '' : v).trim() !== ''; };
  const fmt = function (n, d) { return Calc.formatPrice(n, d); };
  const fmtS = function (n, d) { return Calc.formatSigned(n, d); };
  const fmtP = function (n, d) { return Calc.formatPercent(n, d === undefined ? 3 : d); };
  function fmtGex(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function badge(cls, text) { return '<span class="badge ' + esc(cls) + '">' + esc(text) + '</span>'; }
  function kind(k) { return '<span class="kind ' + esc(k) + '" title="' + esc({ raw: 'Raw data you entered or imported', calc: 'Calculated value', interp: 'Conditional interpretation', user: 'Your own observation' }[k]) + '">' + KIND_TEXT[k] + '</span>'; }
  function rowLabel(msg) { return String(msg).replace(/^Line (\d+)/, 'Row $1').replace(/^Candle (\d+)/, 'Row $1'); }
  function bulletList(items, cls) {
    return items && items.length ? '<ul class="' + (cls || '') + '">' + items.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>' : '';
  }
  /** Always renders (unlike alertBox, which is silent when there is nothing to list). */
  function noticeBox(cls, title, items) {
    return '<div class="alert ' + cls + '"><strong>' + esc(title) + '</strong>' + bulletList(items) + '</div>';
  }
  function alertBox(cls, title, items) {
    if (!items || !items.length) return '';
    return '<div class="alert ' + cls + '"><strong>' + esc(title) + '</strong>' + bulletList(items) + '</div>';
  }

  // ------------------------------------------------------------------- state

  const blankStrike = function () { return { expiration: '', strike: '', callGex: '', putGex: '', netGex: '' }; };
  const blankCandle = function () { return { time: '', open: '', high: '', low: '', close: '', volume: '' }; };
  const STRIKE_FIELDS = ['expiration', 'strike', 'callGex', 'putGex', 'netGex'];
  const CANDLE_FIELDS = ['time', 'open', 'high', 'low', 'close', 'volume'];

  function defaultState() {
    return {
      version: 1, demo: false, provider: { name: 'Manual entry', delayed: null, updatedAt: '' },
      inputs: { gldPrice: '', xauPrice: '', timeframe: '15m', session: 'Not specified', lastUpdated: '', asOf: '', unit: '', htfContext: '', ltfConfirmation: '' },
      expFilter: 'all',
      strikes: [blankStrike()], candles: [blankCandle()],
      observations: '',
      risk: { balance: '', percent: '1', entry: '', stop: '', tp: '', lots: '' },
      broker: { contractSize: '', accountCurrency: '', usdToAccountRate: '', lotStep: '', minLot: '', maxLot: '' },
      settings: clone(DEFAULT_SETTINGS)
    };
  }

  function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''); }

  /** Shape-safe copy of untrusted state (from storage or an imported backup). Unknown keys are dropped. */
  function sanitizeState(raw) {
    const s = defaultState();
    if (!raw || typeof raw !== 'object') return s;
    s.demo = raw.demo === true;
    if (raw.provider && typeof raw.provider === 'object') {
      if (typeof raw.provider.name === 'string' && raw.provider.name.trim()) s.provider.name = raw.provider.name.trim().slice(0, 60);
      if (typeof raw.provider.delayed === 'boolean') s.provider.delayed = raw.provider.delayed;
      s.provider.updatedAt = str(raw.provider.updatedAt).slice(0, 40);
    }
    if (raw.inputs && typeof raw.inputs === 'object') Object.keys(s.inputs).forEach(function (k) { if (k in raw.inputs) s.inputs[k] = str(raw.inputs[k]); });
    if (!TIMEFRAMES.some(function (t) { return t[0] === s.inputs.timeframe; })) s.inputs.timeframe = '15m';
    if (['', 'bullish', 'bearish', 'neutral'].indexOf(s.inputs.htfContext) === -1) s.inputs.htfContext = '';
    if (['', 'bullish', 'bearish'].indexOf(s.inputs.ltfConfirmation) === -1) s.inputs.ltfConfirmation = '';
    if (Array.isArray(raw.expFilter)) s.expFilter = raw.expFilter.filter(function (x) { return typeof x === 'string'; }).slice(0, 200);
    const rows = function (src, fields, blank, cap) {
      if (!Array.isArray(src)) return [blank()];
      const out = src.slice(0, cap).filter(function (r) { return r && typeof r === 'object'; }).map(function (r) { const o = blank(); fields.forEach(function (f) { o[f] = str(r[f]); }); return o; });
      return out.length ? out : [blank()];
    };
    s.strikes = rows(raw.strikes, STRIKE_FIELDS, blankStrike, MAX_STRIKE_ROWS);
    s.candles = rows(raw.candles, CANDLE_FIELDS, blankCandle, MAX_CANDLE_ROWS);
    s.observations = str(raw.observations).slice(0, 5000);
    ['risk', 'broker'].forEach(function (g) { if (raw[g] && typeof raw[g] === 'object') Object.keys(s[g]).forEach(function (k) { if (k in raw[g]) s[g][k] = str(raw[g][k]); }); });
    if (raw.settings && typeof raw.settings === 'object') {
      ['gamma', 'market'].forEach(function (g) {
        const src = raw.settings[g];
        if (!src || typeof src !== 'object') return;
        Object.keys(DEFAULT_SETTINGS[g]).forEach(function (k) {
          const d = DEFAULT_SETTINGS[g][k], v = src[k];
          if (d === null) { if (v === null || (typeof v === 'number' && Number.isFinite(v))) s.settings[g][k] = v; }
          else if (typeof v === typeof d && (typeof v !== 'number' || Number.isFinite(v))) s.settings[g][k] = v;
        });
      });
    }
    return s;
  }

  function getByPath(obj, path) { return path.split('.').reduce(function (o, k) { return o === undefined || o === null ? undefined : o[k]; }, obj); }
  function setByPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (let i = 0; i < keys.length - 1; i++) { if (!o[keys[i]] || typeof o[keys[i]] !== 'object') return false; o = o[keys[i]]; }
    o[keys[keys.length - 1]] = value;
    return true;
  }

  // ----------------------------------------------------------------- storage

  function makeStore(storage) {
    let mem = {};
    return {
      persistent: !!storage,
      load: function (key) {
        try { const t = storage ? storage.getItem(key) : mem[key]; return t ? JSON.parse(t) : null; } catch (e) { return null; }
      },
      save: function (key, obj) {
        try { const t = JSON.stringify(obj); if (storage) storage.setItem(key, t); else mem[key] = t; return true; } catch (e) { return false; }
      },
      remove: function (key) { try { if (storage) storage.removeItem(key); else delete mem[key]; } catch (e) { /* ignore */ } }
    };
  }
  function detectStorage() {
    try { const s = root.localStorage; const k = '__ggi_probe__'; s.setItem(k, '1'); s.removeItem(k); return s; } catch (e) { return null; }
  }

  // ---------------------------------------------------------------- pipeline

  function inferSpacingMinutes(candles) {
    if (candles.length < 3 || candles.some(function (c) { return c.time === null; })) return null;
    const d = [];
    for (let i = 1; i < candles.length; i++) d.push((candles[i].time - candles[i - 1].time) / 60000);
    d.sort(function (a, b) { return a - b; });
    return d[Math.floor(d.length / 2)];
  }

  /**
   * Validate the inputs and run every engine. Never throws; problems come back as messages.
   * @param {object} state
   * @param {Date} [now] used only for the default expiry "as of" date
   */
  function runAnalysis(state, now) {
    const r = { errors: [], warnings: [], notes: [], prices: { gld: null, xau: null, ratio: null }, parsedStrikes: null, strikeIssues: {},
      candleParse: null, candleIssues: {}, gamma: null, market: null, asOf: null };
    const inp = state.inputs;
    const price = function (key, label) {
      if (!has(inp[key])) { r.warnings.push(label + ' not entered.'); return null; }
      const v = Calc.validatePrice(inp[key], label);
      if (!v.ok) { r.errors.push(v.error); return null; }
      return v.value;
    };
    const stamp = has(inp.lastUpdated) ? inp.lastUpdated : state.provider.updatedAt;
    if (has(stamp)) {
      const t = Date.parse(stamp);
      if (isNaN(t)) r.errors.push('"Last updated" is not a valid date/time.');
      else if (now) {
        const age = (now.getTime() - t) / 60000;
        if (age > 30) r.warnings.push('Market inputs were last updated ' + Calc.formatNumber(age, 0) + ' minutes ago. Levels may be stale.');
        else if (age < -5) r.warnings.push('"Last updated" is in the future; check the time.');
      }
    }
    r.prices.gld = price('gldPrice', 'GLD price');
    r.prices.xau = price('xauPrice', 'XAUUSD price');
    if (r.prices.gld !== null && r.prices.xau !== null) r.prices.ratio = Calc.conversionRatio(r.prices.xau, r.prices.gld);
    if (has(inp.asOf)) { if (Gamma.isValidISODate(inp.asOf.trim())) r.asOf = inp.asOf.trim(); else r.errors.push('Analysis date must be a valid date in YYYY-MM-DD format.'); }
    else if (now) r.asOf = Gamma.toISODate(now);

    const gOpts = Object.assign({}, state.settings.gamma);
    const mOpts = Object.assign({}, state.settings.market);

    // ---- options data
    const srows = [];
    state.strikes.forEach(function (row, i) { if (STRIKE_FIELDS.some(function (f) { return has(row[f]); })) srows.push(Object.assign({ _line: i + 1 }, row)); });
    if (srows.length) {
      const parsed = Gamma.parseGexTable(srows, gOpts);
      r.parsedStrikes = parsed;
      parsed.rowIssues.forEach(function (ri) { r.strikeIssues[srows[ri.index]._line] = ri; });
      parsed.errors.forEach(function (m) { r.errors.push(rowLabel(m)); });
      if (parsed.rows.length) {
        const g = Gamma.analyzeGamma(parsed.rows, { gldPrice: r.prices.gld, xauPrice: r.prices.xau, asOf: r.asOf, unit: inp.unit,
          expirations: state.expFilter === 'all' ? 'all' : state.expFilter }, gOpts);
        if (g.ok) r.gamma = g; else g.errors.forEach(function (m) { r.errors.push(m); });
      }
    } else r.notes.push('No options strikes entered yet.');

    // ---- candles
    const crows = [];
    state.candles.forEach(function (row, i) { if (CANDLE_FIELDS.some(function (f) { return has(row[f]); })) crows.push(Object.assign({ _line: i + 1 }, row)); });
    let candles = [];
    if (crows.length) {
      const cp = Market.parseCandles(crows);
      r.candleParse = cp;
      cp.errors.forEach(function (m) {
        const mm = /^Line (\d+):/.exec(m);
        if (mm) { (r.candleIssues[mm[1]] = r.candleIssues[mm[1]] || []).push(m.replace(/^Line \d+: /, '')); }
        r.errors.push(rowLabel(m));
      });
      if (cp.ok) candles = cp.candles;
      else r.warnings.push('Candle data has errors, so market structure was not analysed (skipping bad candles would distort it).');
    }
    if (candles.length || r.prices.xau !== null) {
      const m = Market.analyzeMarket(candles, { price: r.prices.xau === null ? undefined : r.prices.xau, gamma: r.gamma || undefined,
        htfContext: inp.htfContext || undefined, lowerTimeframeConfirmation: inp.ltfConfirmation || undefined, timeframe: inp.timeframe }, mOpts);
      if (m.ok) {
        r.market = m;
        if (candles.length && r.prices.xau !== null && m.atr) {
          const last = candles[candles.length - 1].close, gap = Math.abs(r.prices.xau - last) / m.atr;
          if (gap > 5) m.warnings.push('The last candle closes at ' + fmt(last) + ' but your XAUUSD price is ' + fmt(r.prices.xau) + ' (' + gap.toFixed(1) + ' ATR apart). The candle data may be stale or from a different instrument.');
        }
        const sp = inferSpacingMinutes(candles);
        if (sp !== null && TF_MINUTES[inp.timeframe] && inp.timeframe !== '1d' && Math.abs(sp - TF_MINUTES[inp.timeframe]) / TF_MINUTES[inp.timeframe] > 0.2) {
          m.warnings.push('Candles are about ' + Calc.formatNumber(sp, 0) + ' minutes apart but the selected timeframe is ' + inp.timeframe + '.');
        }
      } else m.errors.forEach(function (e) { r.errors.push(e); });
    }
    return r;
  }

  // ---------------------------------------------------------------- playbook

  function refsText(list, n) {
    return (list || []).slice(0, n || 3).map(function (x) { return fmt(x.price); }).join(', ') || 'none identified';
  }

  /** If/then conditions for the nearest zones, so you can see in advance what would need to happen. */
  function buildPlaybook(r) {
    const out = { items: [], note: 'Every line is a condition, not a prediction. Nothing here says price will do any of these things.' };
    const m = r.market, map = m && m.tradingMap;
    if (!map) return out;
    const add = function (z, side) {
      if (!z) return;
      const up = side === 'resistance';
      const beyond = up ? map.upsideReferences.filter(function (x) { return x.price > z.high; }) : map.downsideReferences.filter(function (x) { return x.price < z.low; });
      const behind = up ? map.downsideReferences.filter(function (x) { return x.price < z.low; }) : map.upsideReferences.filter(function (x) { return x.price > z.high; });
      out.items.push({
        zoneId: z.id, side: side, title: (up ? 'Resistance' : 'Support') + ' zone ' + fmt(z.low) + ' - ' + fmt(z.high), primary: z.primary,
        scenarios: [
          { name: 'Rejection (' + (up ? 'potential bearish' : 'potential bullish') + ' reversal)',
            conditions: ['Price approaches the zone and a ' + (up ? 'bearish' : 'bullish') + ' rejection candle forms in it', up ? 'No close above the zone' : 'No close below the zone',
              (up ? 'Bearish' : 'Bullish') + ' displacement or lower-timeframe confirmation follows', 'Structure supports ' + (up ? 'selling' : 'buying') + ' pressure (BOS/CHOCH ' + (up ? 'down' : 'up') + ')'],
            references: 'Reference levels: ' + refsText(behind), invalidation: 'A close ' + (up ? 'above ' + fmt(z.high) : 'below ' + fmt(z.low)) + ' invalidates it.' },
          { name: (up ? 'Breakout (potential bullish continuation)' : 'Breakdown (potential bearish continuation)'),
            conditions: ['Price closes ' + (up ? 'above ' + fmt(z.high) : 'below ' + fmt(z.low)), 'Strong ' + (up ? 'bullish' : 'bearish') + ' displacement', 'Price retests the zone', 'The retest holds (former ' + (up ? 'resistance acts as support' : 'support acts as resistance') + ')'],
            references: 'Reference levels: ' + refsText(beyond), invalidation: 'A close back ' + (up ? 'below ' + fmt(z.low) : 'above ' + fmt(z.high)) + ' invalidates it.' },
          { name: 'False ' + (up ? 'breakout' : 'breakdown') + ' (potential ' + (up ? 'bearish' : 'bullish') + ' reversal)',
            conditions: ['Price trades ' + (up ? 'above' : 'below') + ' the zone, then closes back ' + (up ? 'below ' + fmt(z.low) : 'above ' + fmt(z.high)), (up ? 'Buyers' : 'Sellers') + ' fail to regain it'],
            references: 'Reference levels: ' + refsText(behind), invalidation: 'A close back ' + (up ? 'above ' + fmt(z.high) : 'below ' + fmt(z.low)) + ' cancels it.' }
        ]
      });
    };
    add(map.nearestResistance, 'resistance');
    add(map.nearestSupport, 'support');
    return out;
  }

  // ----------------------------------------------------------- five questions

  function levelText(s) { return 'GLD ' + fmt(s.strike) + ' (≈ XAUUSD ' + fmt(s.xauLevel) + ')'; }

  /** The five questions from the brief, answered only from what the analysis actually contains. */
  function buildFiveQuestions(r) {
    const q = [];
    const g = r.gamma, m = r.market;
    const a1 = [];
    if (!g || !g.stats) a1.push('No usable gamma exposure data yet.');
    else {
      if (g.largestPositive) a1.push('Largest positive net GEX: GLD ' + fmt(g.largestPositive.strike) + '.');
      if (g.largestNegative) a1.push('Largest negative net GEX: GLD ' + fmt(g.largestNegative.strike) + '.');
      g.clusters.positive.concat(g.clusters.negative).forEach(function (c) { a1.push((c.sign === 'positive' ? 'Positive' : 'Negative') + ' gamma cluster: GLD ' + fmt(c.lowStrike) + ' to ' + fmt(c.highStrike) + '.'); });
      if (g.magnets.length) a1.push('Gamma magnet(s): GLD ' + g.magnets.map(function (s) { return fmt(s.strike); }).join(', ') + '.');
      if (g.flip && g.flip.primary) a1.push('Potential gamma flip near GLD ' + fmt(g.flip.primary.estimatedStrike) + ' (rough estimate).');
      else if (g.flip && !g.flip.supported) a1.push('Gamma flip not estimated: ' + g.flip.reason);
      a1.push(g.dealerModelNote);
    }
    q.push({ q: '1. WHERE are the important options gamma concentrations?', a: a1 });

    const a2 = [];
    if (g && g.ratio) {
      a2.push('Approximate conversion ratio: ' + Calc.formatNumber(g.ratio, 4) + ' (XAUUSD ÷ GLD). ' + Calc.APPROXIMATION_NOTE);
      [['Nearest important level above', g.nearestImportantAbove], ['Nearest important level below', g.nearestImportantBelow]].forEach(function (p) {
        if (p[1]) a2.push(p[0] + ': ' + levelText(p[1]) + ', ' + fmtS(p[1].distance) + ' from price.');
      });
    } else a2.push('Enter both the GLD and XAUUSD prices to convert strikes to approximate XAUUSD levels.');
    const map = m && m.tradingMap;
    if (map) {
      if (map.nearestSupport) a2.push('Nearest support zone: ' + fmt(map.nearestSupport.low) + ' - ' + fmt(map.nearestSupport.high) + ' (' + (ZONE_LABELS[map.nearestSupport.primary] || ['', map.nearestSupport.primary])[1] + ').');
      if (map.nearestResistance) a2.push('Nearest resistance zone: ' + fmt(map.nearestResistance.low) + ' - ' + fmt(map.nearestResistance.high) + ' (' + (ZONE_LABELS[map.nearestResistance.primary] || ['', map.nearestResistance.primary])[1] + ').');
    }
    q.push({ q: '2. WHERE are the corresponding approximate XAUUSD levels?', a: a2 });

    const a3 = [];
    if (!m || !m.candleCount) a3.push('No candle data supplied, so what price is doing at these levels cannot be assessed. Nothing has been assumed.');
    else {
      const st = m.structure;
      a3.push('Swing structure: ' + st.bias + (st.lastEvent ? '; latest structure event: ' + st.lastEvent.type + ' ' + st.lastEvent.direction + ' at ' + fmt(st.lastEvent.level) : '; no BOS/CHOCH yet') + '.');
      if (st.sweeps.length) { const sw = st.sweeps[st.sweeps.length - 1]; a3.push('Latest liquidity sweep: ' + sw.side.replace('_', '-') + ' at ' + fmt(sw.level) + '.'); }
      (m.warnings || []).forEach(function (w) { a3.push(w); });
    }
    q.push({ q: '3. WHAT is price doing when it reaches those levels?', a: a3 });

    const a4 = [];
    if (!m || !m.outcomes || !m.outcomes.length) a4.push('No rejection, reversal, breakout, breakdown or consolidation scenario has any supporting evidence right now.');
    else m.outcomes.slice(0, 6).forEach(function (o) { a4.push(o.label + ' - ' + o.status.replace('_', ' ') + (o.zone ? ' at ' + fmt(o.zone.low) + ' - ' + fmt(o.zone.high) : '') + '.'); });
    q.push({ q: '4. IS the market showing rejection, reversal, breakout, breakdown or consolidation?', a: a4 });

    const a5 = [];
    if (m && m.bias) {
      a5.push('Current stance: ' + STANCE_LABELS[m.bias.stance] + '.');
      m.bias.whyNoTrade.forEach(function (t) { a5.push('Why not: ' + t); });
      m.bias.conditionsBeforeTrade.forEach(function (t) { a5.push(t); });
    } else a5.push('Enter market data to get a bias and trade conditions.');
    q.push({ q: '5. WHAT conditions must be met before considering a trade?', a: a5 });
    return q;
  }

  // -------------------------------------------------------------- html views

  function messagesHtml(r) {
    return alertBox('err', 'Fix these', r.errors) + alertBox('warn', 'Check these', r.warnings) + alertBox('info', 'Notes', r.notes);
  }

  function biasBlock(b) {
    if (!b) return '<p class="muted">Enter a price and candle data to get a bias.</p>';
    const bl = BIAS_LABELS[b.bias] || ['muted', b.bias];
    let h = '<div class="bias-head">' + badge(bl[0], bl[1]);
    if (b.bias === 'high_volatility_risk' && b.directionalBias) h += ' <span class="muted">direction otherwise: ' + esc(BIAS_LABELS[b.directionalBias][1]) + '</span>';
    h += '</div><div class="stance ' + (b.stance === 'NO_TRADE' ? 'no-trade' : 'conditional') + '">' + esc(STANCE_LABELS[b.stance]) + '</div>';
    return h;
  }

  function renderOverview(r, state) {
    const g = r.gamma, m = r.market, map = m && m.tradingMap;
    const card = function (title, body) { return '<div class="card"><h3>' + esc(title) + '</h3>' + body + '</div>'; };
    let h = messagesHtml(r);
    h += '<div class="cards">';
    h += card('Conversion ' + '', r.prices.ratio ? '<div class="big">' + Calc.formatNumber(r.prices.ratio, 4) + '</div><div class="muted">XAUUSD ' + fmt(r.prices.xau) + ' ÷ GLD ' + fmt(r.prices.gld) + ' ' + kind('calc') + '</div><div class="muted small">Approximate: GLD and spot gold do not hold a fixed relationship.</div>' : '<p class="muted">Enter both prices.</p>');
    h += card('Bias', biasBlock(m && m.bias) + (m && m.bias && m.bias.volatility.flagged ? '<div class="small warn-text">' + esc(m.bias.volatility.reasons.join(' ')) + '</div>' : ''));
    h += card('Nearest levels', map ? '<div>Support: <strong>' + (map.nearestSupport ? fmt(map.nearestSupport.low) + ' - ' + fmt(map.nearestSupport.high) : '—') + '</strong></div><div>Resistance: <strong>' +
      (map.nearestResistance ? fmt(map.nearestResistance.low) + ' - ' + fmt(map.nearestResistance.high) : '—') + '</strong></div><div class="muted small">Only levels backed by a price-action source or reaction qualify.</div>' : '<p class="muted">Needs a price.</p>');
    h += card('Gamma', g && g.stats ? '<div>Largest +: <strong>' + (g.largestPositive ? 'GLD ' + fmt(g.largestPositive.strike) : '—') + '</strong></div><div>Largest −: <strong>' +
      (g.largestNegative ? 'GLD ' + fmt(g.largestNegative.strike) : '—') + '</strong></div><div class="small">' + esc(g.regime.text) + '</div>' : '<p class="muted">No gamma data yet.</p>');
    h += '</div>';
    h += '<div class="panel"><h2>The five questions</h2>';
    buildFiveQuestions(r).forEach(function (x) { h += '<div class="qa"><h3>' + esc(x.q) + ' ' + kind('interp') + '</h3>' + bulletList(x.a) + '</div>'; });
    h += '</div>';
    if (state && state.observations) h += '<div class="panel"><h2>Your observations ' + kind('user') + '</h2><p>' + esc(state.observations).replace(/\n/g, '<br>') + '</p></div>';
    return h;
  }

  function gammaSummaryHtml(r) {
    const g = r.gamma;
    if (!g) return '<p class="muted">Enter options data on the Market Inputs tab and press Calculate.</p>';
    let h = alertBox('warn', 'About this data', g.warnings) + '<div class="alert info"><strong>Raw data vs estimated dealer exposure</strong><p>' + esc(g.dealerModelNote) + '</p></div>';
    if (!g.stats) return h + '<p class="muted">No strike has a determinable net GEX yet.</p>';
    const row = function (label, value) { return '<tr><th>' + esc(label) + '</th><td>' + value + '</td></tr>'; };
    h += '<table class="kv"><tbody>';
    h += row('Total call / put / net GEX ' + kind('calc'), fmtGex(g.stats.totalCall) + ' / ' + fmtGex(g.stats.totalPut) + ' / <strong>' + fmtGex(g.stats.totalNet) + '</strong>' + (g.unit ? ' ' + esc(g.unit) : ''));
    h += row('Largest positive GEX strike', g.largestPositive ? 'GLD ' + fmt(g.largestPositive.strike) + (g.largestPositive.xauLevel !== null ? ' ≈ ' + fmt(g.largestPositive.xauLevel) : '') + ' (' + fmtGex(g.largestPositive.netGex) + ')' : '—');
    h += row('Largest negative GEX strike', g.largestNegative ? 'GLD ' + fmt(g.largestNegative.strike) + (g.largestNegative.xauLevel !== null ? ' ≈ ' + fmt(g.largestNegative.xauLevel) : '') + ' (' + fmtGex(g.largestNegative.netGex) + ')' : '—');
    h += row('Highest absolute concentration', g.highestAbsolute ? 'GLD ' + fmt(g.highestAbsolute.strike) + ' (' + fmtGex(g.highestAbsolute.netGex) + ')' : '—');
    const cl = g.clusters.positive.concat(g.clusters.negative);
    h += row('Gamma clusters', cl.length ? cl.map(function (c) { return badge(c.sign === 'positive' ? 'pos soft' : 'neg soft', c.sign) + ' GLD ' + fmt(c.lowStrike) + ' - ' + fmt(c.highStrike) + (c.xauLow !== null ? ' (≈ ' + fmt(c.xauLow) + ' - ' + fmt(c.xauHigh) + ')' : ''); }).join('<br>') : 'none');
    h += row('Potential gamma flip', g.flip && g.flip.primary ? 'GLD ≈ ' + fmt(g.flip.primary.estimatedStrike) + (g.flip.primary.xauLevel !== null ? ' (≈ XAUUSD ' + fmt(g.flip.primary.xauLevel) + ')' : '') + ' <span class="muted small">rough sign-change estimate</span>' :
      '<span class="muted">' + esc(g.flip ? (g.flip.reason || 'No sign change found.') : '') + '</span>');
    if (g.nearby) h += row('Around current price (±' + fmt(g.nearby.distanceUSD, 0) + ' XAUUSD)', g.nearby.count + ' strike(s), net ' + fmtGex(g.nearby.totalNet) + (g.nearby.shareOfTotalAbs !== null ? ', ' + Calc.formatNumber(g.nearby.shareOfTotalAbs, 1) + '% of total |net|' : ''));
    h += row('Important strikes above price', g.importantAbove.length ? g.importantAbove.map(function (s) { return 'GLD ' + fmt(s.strike) + ' (≈ ' + fmt(s.xauLevel) + ')'; }).join(', ') : '—');
    h += row('Important strikes below price', g.importantBelow.length ? g.importantBelow.map(function (s) { return 'GLD ' + fmt(s.strike) + ' (≈ ' + fmt(s.xauLevel) + ')'; }).join(', ') : '—');
    h += '</tbody></table>';
    h += '<div class="alert info"><strong>' + esc('Reading the regime') + ' ' + kind('interp') + '</strong><p>' + esc(g.regime.text) + '</p></div>';
    return h;
  }

  function classBadge(c) { const l = CLASS_LABELS[c] || ['muted', c]; return badge(l[0], l[1]); }

  function gammaTableHtml(r) {
    const g = r.gamma;
    if (!g || !g.strikes.length) return '';
    const unit = g.unit ? ' (' + esc(g.unit) + ')' : '';
    let h = '<div class="table-wrap"><table class="data" id="gamma-table"><thead><tr><th>Expiration ' + kind('raw') + '</th><th>GLD strike ' + kind('raw') + '</th><th>Call GEX' + unit + ' ' + kind('raw') + '</th><th>Put GEX ' + kind('raw') + '</th><th>Net GEX ' + kind('calc') +
      '</th><th>XAUUSD ≈ ' + kind('calc') + '</th><th>Distance ' + kind('calc') + '</th><th>% ' + kind('calc') + '</th><th>Class ' + kind('interp') + '</th></tr></thead><tbody>';
    g.strikes.forEach(function (s) {
      const side = s.side === 'above' ? 'above' : (s.side === 'below' ? 'below' : '');
      h += '<tr class="clickable ' + side + '" data-strike="' + esc(s.strike) + '"><td>' + esc(s.expirations.join(', ') || '—') + '</td><td>' + fmt(s.strike) + '</td><td>' + fmtGex(s.callGex) + '</td><td>' + fmtGex(s.putGex) + '</td><td class="' + (s.netGex > 0 ? 'pos-text' : (s.netGex < 0 ? 'neg-text' : '')) + '">' + fmtGex(s.netGex) +
        '</td><td>' + (s.xauLevel !== null ? fmt(s.xauLevel) : '—') + '</td><td>' + (s.distance !== null ? fmtS(s.distance) : '—') + '</td><td>' + (s.percentDistance !== null ? fmtP(s.percentDistance, 2) : '—') + '</td><td>' + classBadge(s.classification) + '</td></tr>';
    });
    return h + '</tbody></table></div><p class="muted small">Select a row for its interpretation and calculation breakdown.</p>';
  }

  function gammaDetailHtml(r, strike) {
    const g = r.gamma;
    const s = g && g.strikes.filter(function (x) { return x.strike === strike; })[0];
    if (!s) return '';
    const i = s.interpretation;
    let h = '<h3>GLD ' + fmt(s.strike) + ' ' + classBadge(s.classification) + '</h3>';
    h += '<p>' + esc(i.summary) + ' ' + kind('interp') + '</p>' + bulletList(i.implications) + '<p class="warn-text">' + esc(i.caution) + '</p>';
    h += '<p class="muted small">Tags: ' + esc(s.tags.join(', ') || 'none') + (s.strength ? ' · strength ' + Calc.formatNumber(s.strength * 100, 0) + '% of the reference maximum' : '') + '</p>';
    if (s.xauLevel !== null && r.prices.gld !== null && r.prices.xau !== null) h += breakdownHtml(s.strike, r.prices.gld, r.prices.xau);
    return h;
  }

  function breakdownHtml(strike, gld, xau) {
    let steps;
    try { steps = Calc.calculationBreakdown(strike, gld, xau); } catch (e) { return ''; }
    return '<h4>Calculation breakdown ' + kind('calc') + '</h4><table class="data compact"><tbody>' + steps.map(function (s) {
      return '<tr><th>' + esc(s.step) + '</th><td>' + esc(s.title) + '</td><td><code>' + esc(s.formula) + '</code></td><td>' + esc(s.working) + '</td></tr>';
    }).join('') + '</tbody></table><p class="muted small">' + esc(Calc.APPROXIMATION_NOTE) + '</p>';
  }

  function levelsTableHtml(r) {
    const g = r.gamma;
    if (!g || !g.ratio) return '<p class="muted">Enter both prices and some strikes to see converted levels.</p>';
    let h = '<div class="table-wrap"><table class="data" id="levels-table"><thead><tr><th>GLD strike ' + kind('raw') + '</th><th>XAUUSD ≈ ' + kind('calc') + '</th><th>Distance ' + kind('calc') + '</th><th>Abs. distance</th><th>%</th><th>Position</th><th>Class ' + kind('interp') + '</th></tr></thead><tbody>';
    g.strikes.slice().sort(function (a, b) { return b.xauLevel - a.xauLevel; }).forEach(function (s) {
      h += '<tr class="' + esc(s.side) + '"><td>' + fmt(s.strike) + '</td><td><strong>' + fmt(s.xauLevel) + '</strong></td><td>' + fmtS(s.distance) + '</td><td>' + fmt(s.absoluteDistance) + '</td><td>' + fmtP(s.percentDistance, 2) + '</td><td>' +
        (s.side === 'above' ? badge('neg soft', 'above price') : (s.side === 'below' ? badge('pos soft', 'below price') : badge('muted', 'at price'))) + '</td><td>' + classBadge(s.classification) + '</td></tr>';
    });
    return h + '</tbody></table></div>';
  }

  /** Items for the XAUUSD trading map, merged by price, highest first. */
  function buildMapItems(map) {
    const items = [];
    const push = function (price, low, high, role, note) {
      const key = (low !== null ? low : price).toFixed(2) + '|' + (high !== null ? high : price).toFixed(2);
      let it = items.filter(function (x) { return x.key === key; })[0];
      if (!it) { it = { key: key, price: price, low: low, high: high, roles: [], notes: [] }; items.push(it); }
      if (it.roles.indexOf(role) === -1) it.roles.push(role);
      if (note) it.notes.push(note);
    };
    const zone = function (z, role) { if (z) push(z.mid, z.low, z.high, role, (ZONE_LABELS[z.primary] || ['', ''])[1]); };
    const gam = function (s, role) { push(s.xauLevel, null, null, role, 'GLD ' + fmt(s.gldStrike)); };
    push(map.currentPrice, null, null, 'CURRENT PRICE', '');
    zone(map.nearestSupport, 'NEAREST SUPPORT'); zone(map.nearestResistance, 'NEAREST RESISTANCE');
    map.majorPositiveGamma.forEach(function (s) { gam(s, 'MAJOR POSITIVE GAMMA'); });
    map.majorNegativeGamma.forEach(function (s) { gam(s, 'MAJOR NEGATIVE GAMMA'); });
    map.gammaMagnets.forEach(function (s) { gam(s, 'GAMMA MAGNET'); });
    map.reversalZones.forEach(function (z) { zone(z, 'POTENTIAL REVERSAL ZONE'); });
    map.breakoutZones.forEach(function (z) { zone(z, 'POTENTIAL BREAKOUT ZONE'); });
    map.breakdownZones.forEach(function (z) { zone(z, 'POTENTIAL BREAKDOWN ZONE'); });
    if (map.nextUpsideReference) push(map.nextUpsideReference.price, null, null, 'NEXT UPSIDE REFERENCE', '');
    if (map.nextDownsideReference) push(map.nextDownsideReference.price, null, null, 'NEXT DOWNSIDE REFERENCE', '');
    return items.sort(function (a, b) { return b.price - a.price; });
  }

  const ROLE_CLASS = { 'CURRENT PRICE': 'cur', 'NEAREST SUPPORT': 'pos', 'NEAREST RESISTANCE': 'neg', 'MAJOR POSITIVE GAMMA': 'pos soft', 'MAJOR NEGATIVE GAMMA': 'neg soft', 'GAMMA MAGNET': 'mag',
    'POTENTIAL REVERSAL ZONE': 'flip', 'POTENTIAL BREAKOUT ZONE': 'warn', 'POTENTIAL BREAKDOWN ZONE': 'warn', 'NEXT UPSIDE REFERENCE': 'ref', 'NEXT DOWNSIDE REFERENCE': 'ref' };

  function tradingMapHtml(r) {
    const m = r.market, map = m && m.tradingMap;
    if (!map) return '<p class="muted">Enter the XAUUSD price (and optionally candles and options data) to build the trading map.</p>';
    const slot = function (title, body) { return '<div class="card slot"><h4>' + esc(title) + '</h4><div>' + body + '</div></div>'; };
    const zr = function (z) { return z ? '<strong>' + fmt(z.low) + ' - ' + fmt(z.high) + '</strong><div class="muted small">' + esc((ZONE_LABELS[z.primary] || ['', ''])[1]) + '</div>' : '<span class="muted">Not identified</span>'; };
    let h = '<div class="cards">';
    h += slot('CURRENT PRICE', '<strong>' + fmt(map.currentPrice) + '</strong>');
    h += slot('NEAREST SUPPORT', zr(map.nearestSupport)) + slot('NEAREST RESISTANCE', zr(map.nearestResistance));
    h += slot('NEXT UPSIDE REFERENCE', map.nextUpsideReference ? '<strong>' + fmt(map.nextUpsideReference.price) + '</strong>' : '<span class="muted">Not identified</span>');
    h += slot('NEXT DOWNSIDE REFERENCE', map.nextDownsideReference ? '<strong>' + fmt(map.nextDownsideReference.price) + '</strong>' : '<span class="muted">Not identified</span>');
    h += '</div>';
    h += '<div class="ladder" id="map-ladder">';
    buildMapItems(map).forEach(function (it) {
      const dist = it.price - map.currentPrice;
      const isCur = it.roles.indexOf('CURRENT PRICE') !== -1;
      h += '<div class="ladder-row' + (isCur ? ' current' : '') + '"><div class="lp">' + (it.low !== null ? fmt(it.low) + ' - ' + fmt(it.high) : fmt(it.price)) + '</div><div class="ld">' + (isCur ? '' : fmtS(dist) + ' (' + fmtP((dist / map.currentPrice) * 100, 2) + ')') +
        '</div><div class="lr">' + it.roles.map(function (ro) { return badge(ROLE_CLASS[ro] || 'muted', ro); }).join(' ') + (it.notes.length ? ' <span class="muted small">' + esc(it.notes.filter(Boolean).join('; ')) + '</span>' : '') + '</div></div>';
    });
    h += '</div>';
    const listed = ['MAJOR POSITIVE GAMMA', 'MAJOR NEGATIVE GAMMA', 'GAMMA MAGNET', 'POTENTIAL REVERSAL ZONE', 'POTENTIAL BREAKOUT ZONE', 'POTENTIAL BREAKDOWN ZONE'];
    const shown = buildMapItems(map).reduce(function (a, it) { return a.concat(it.roles); }, []);
    const absent = listed.filter(function (x) { return shown.indexOf(x) === -1; });
    if (absent.length) h += '<p class="muted small">None identified right now: ' + esc(absent.join(', ').toLowerCase()) + '.</p>';
    return h + '<p class="muted small">All levels are approximate references. Gamma levels are converted from GLD strikes; support and resistance need price-action evidence from candles.</p>';
  }

  function zonesTableHtml(r) {
    const m = r.market;
    if (!m || !m.zones) return '';
    if (!m.zones.length) return '<p class="muted">No support/resistance zones yet. They come from candle swings, equal highs/lows and gamma levels that coincide with price action.</p>';
    let h = '<div class="table-wrap"><table class="data" id="zones-table"><thead><tr><th>Zone ' + kind('calc') + '</th><th>Mid</th><th>Classification ' + kind('interp') + '</th><th>Evidence from candles ' + kind('calc') + '</th><th>Why</th></tr></thead><tbody>';
    m.zones.slice().sort(function (a, b) { return b.mid - a.mid; }).forEach(function (z) {
      h += '<tr><td>' + fmt(z.low) + ' - ' + fmt(z.high) + '</td><td>' + fmt(z.mid) + '</td><td>' + z.labels.map(function (l) { const x = ZONE_LABELS[l] || ['muted', l]; return badge(x[0], x[1]); }).join(' ') +
        '</td><td class="small">' + esc(z.evidence) + '</td><td class="small">' + esc(z.explanation.join(' ')) + '</td></tr>';
    });
    return h + '</tbody></table></div>';
  }

  function structureSummaryHtml(r) {
    const m = r.market;
    if (!m || !m.candleCount) return '<p class="muted">No candle data. Nothing about market structure is assumed. Enter candles or import a CSV.</p>';
    const st = m.structure;
    let h = alertBox('warn', 'Check these', m.warnings);
    h += '<table class="kv"><tbody>';
    h += '<tr><th>Candles / timeframe</th><td>' + m.candleCount + ' · ' + esc(m.timeframe) + ' · ATR ' + fmt(m.atr) + ' ' + kind('calc') + '</td></tr>';
    h += '<tr><th>Swing structure</th><td>' + esc(st.bias) + ' ' + kind('calc') + '</td></tr>';
    h += '<tr><th>Latest BOS / CHOCH</th><td>' + (st.lastEvent ? esc(st.lastEvent.type + ' ' + st.lastEvent.direction + ' at ' + fmt(st.lastEvent.level) + (st.lastEvent.time ? ' (' + st.lastEvent.time + ')' : '')) : 'none') + '</td></tr>';
    h += '<tr><th>Counts</th><td>' + st.swings.length + ' swings · ' + st.events.length + ' structure breaks · ' + st.sweeps.length + ' sweeps · ' + (st.equalHighs.length + st.equalLows.length) + ' equal-level groups · ' + m.fvgs.length + ' fair value gaps · ' +
      m.displacements.length + ' displacement · ' + m.rejections.length + ' rejection candles</td></tr>';
    return h + '</tbody></table>';
  }

  function structureListsHtml(r) {
    const m = r.market;
    if (!m || !m.candleCount) return '';
    const st = m.structure;
    const t = function (c) { return c.timeLabel || '#' + 0; };
    const list = function (title, items) { return '<div class="card"><h4>' + esc(title) + '</h4>' + (items.length ? '<ul class="tight">' + items.slice(-12).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '<p class="muted small">None</p>') + '</div>'; };
    let h = '<div class="cards">';
    h += list('Swings (HH / HL / LH / LL)', st.swings.map(function (s) { return (s.label || (s.type === 'high' ? 'swing high' : 'swing low')) + ' ' + fmt(s.price) + ' · candle ' + (s.index + 1); }));
    h += list('BOS / CHOCH', st.events.map(function (e) { return e.type + ' ' + e.direction + ' · close ' + fmt(e.close) + ' through ' + fmt(e.level) + ' · candle ' + (e.index + 1) + (e.initial ? ' (initial)' : ''); }));
    h += list('Liquidity sweeps', st.sweeps.map(function (s) { return s.side.replace('_', '-') + ' · ' + fmt(s.level) + ' taken to ' + fmt(s.extreme) + (s.equalLevel ? ' (equal level)' : '') + ' · candle ' + (s.index + 1); }));
    h += list('Equal highs / lows', st.equalHighs.concat(st.equalLows).map(function (e) { return e.type.replace('_', ' ') + ' ≈ ' + fmt(e.level) + ' (' + e.count + ' touches)'; }));
    h += list('Fair value gaps', m.fvgs.map(function (f) { return f.direction + ' ' + fmt(f.bottom) + ' - ' + fmt(f.top) + ' · ' + f.status.replace('_', ' '); }));
    h += list('Displacement & rejection', m.displacements.map(function (d) { return 'displacement ' + d.direction + ' · candle ' + (d.index + 1) + ' (' + d.bodyATR.toFixed(1) + ' ATR)'; })
      .concat(m.rejections.map(function (x) { return 'rejection ' + x.direction + ' · candle ' + (x.index + 1) + ' (wick ' + Math.round(x.wickRatio * 100) + '%)'; })));
    return h + '</div>';
  }

  const DEF_TITLES = { swing_high: 'Swing high', swing_low: 'Swing low', higher_high: 'Higher high', lower_high: 'Lower high', higher_low: 'Higher low', lower_low: 'Lower low', bos: 'Break of Structure (BOS)',
    choch: 'Change of Character (CHOCH)', liquidity_sweep: 'Liquidity sweep', equal_highs: 'Equal highs', equal_lows: 'Equal lows', fair_value_gap: 'Fair Value Gap', displacement: 'Displacement', rejection: 'Candle rejection', breakout_retest: 'Breakout retest' };
  function definitionsHtml() {
    return Object.keys(Market.PATTERN_DEFINITIONS).map(function (k) { return '<details><summary>' + esc(DEF_TITLES[k] || k) + '</summary><p>' + esc(Market.PATTERN_DEFINITIONS[k]) + '</p></details>'; }).join('');
  }

  /** Compact SVG candlestick chart with zones, current price and structure breaks. */
  function buildCandleSvg(r) {
    const m = r.market;
    if (!m || !m.candleCount) return '';
    const cs = r.candleParse && r.candleParse.ok ? r.candleParse.candles : [];
    if (!cs.length) return '';
    const MAXN = 120, off = Math.max(0, cs.length - MAXN), vis = cs.slice(off);
    const W = 900, H = 340, padL = 8, padR = 74, padT = 14, padB = 14;
    let lo = Infinity, hi = -Infinity;
    vis.forEach(function (c) { lo = Math.min(lo, c.low); hi = Math.max(hi, c.high); });
    const price = m.price;
    if (price !== null) { lo = Math.min(lo, price); hi = Math.max(hi, price); }
    const pad = (hi - lo) * 0.06 || 1; lo -= pad; hi += pad;
    const y = function (p) { return padT + (hi - p) / (hi - lo) * (H - padT - padB); };
    const step = (W - padL - padR) / vis.length, bw = Math.max(1.5, step * 0.62);
    const x = function (i) { return padL + (i - off + 0.5) * step; };
    let s = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="candle-svg" role="img" aria-label="Candlestick chart with support and resistance zones" xmlns="http://www.w3.org/2000/svg">';
    (m.zones || []).forEach(function (z) {
      if (z.high < lo || z.low > hi) return;
      const sup = /support|reversal/.test(z.primary || ''), res = /resistance/.test(z.primary || ''), mag = z.primary === 'gamma_magnet';
      const col = mag ? '#8f7cff' : (res ? '#ff5252' : (sup ? '#2ecc71' : '#ffa84d'));
      const y1 = y(Math.min(hi, z.high)), y2 = y(Math.max(lo, z.low));
      s += '<rect class="zone-rect" x="' + padL + '" y="' + y1.toFixed(1) + '" width="' + (W - padL - padR) + '" height="' + Math.max(1, y2 - y1).toFixed(1) + '" fill="' + col + '" opacity="0.14"/>';
      s += '<text x="' + (W - padR + 4) + '" y="' + (y((z.low + z.high) / 2) + 3).toFixed(1) + '" fill="' + col + '" font-size="10">' + fmt(z.mid) + '</text>';
    });
    vis.forEach(function (c, k) {
      const i = k + off, up = c.close >= c.open, col = up ? '#2ecc71' : '#ff5252';
      s += '<line x1="' + x(i).toFixed(1) + '" x2="' + x(i).toFixed(1) + '" y1="' + y(c.high).toFixed(1) + '" y2="' + y(c.low).toFixed(1) + '" stroke="' + col + '" stroke-width="1"/>';
      const t = y(Math.max(c.open, c.close)), b = y(Math.min(c.open, c.close));
      s += '<rect class="candle" x="' + (x(i) - bw / 2).toFixed(1) + '" y="' + t.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, b - t).toFixed(1) + '" fill="' + col + '"/>';
    });
    m.structure.events.forEach(function (e) {
      if (e.index < off) return;
      s += '<line x1="' + x(e.brokenSwingIndex < off ? off : e.brokenSwingIndex).toFixed(1) + '" x2="' + x(e.index).toFixed(1) + '" y1="' + y(e.level).toFixed(1) + '" y2="' + y(e.level).toFixed(1) + '" stroke="#ffa84d" stroke-dasharray="3 3" stroke-width="1"/>';
      s += '<text class="ev-label" x="' + x(e.index).toFixed(1) + '" y="' + (y(e.level) + (e.direction === 'bullish' ? -4 : 11)).toFixed(1) + '" fill="#ffa84d" font-size="10" text-anchor="middle">' + e.type + '</text>';
    });
    if (price !== null) {
      s += '<line class="price-line" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(price).toFixed(1) + '" y2="' + y(price).toFixed(1) + '" stroke="#4da3ff" stroke-dasharray="5 4" stroke-width="1.2"/>';
      s += '<text x="' + (W - padR + 4) + '" y="' + (y(price) - 3).toFixed(1) + '" fill="#4da3ff" font-size="11" font-weight="bold">' + fmt(price) + '</text>';
    }
    return s + '</svg>';
  }

  function outcomeHtml(o) {
    let h = '<div class="outcome ' + esc(o.status) + '"><div class="oc-head"><strong>' + esc(o.label) + '</strong> ' + badge(o.status === 'conditions_met' ? 'pos' : 'warn', o.status === 'conditions_met' ? 'conditions met' : 'developing') + ' ' + badge('muted', o.direction) + '</div>';
    h += '<p>' + esc(o.meaning) + ' ' + kind('interp') + '</p>';
    if (o.zone) h += '<p class="small">Zone: <strong>' + fmt(o.zone.low) + ' - ' + fmt(o.zone.high) + '</strong></p>';
    if (o.range) h += '<p class="small">Range high ' + fmt(o.range.high) + ' · midpoint ' + fmt(o.range.midpoint) + ' · low ' + fmt(o.range.low) + '</p>';
    h += '<ul class="checks">' + o.conditions.map(function (c) { return '<li class="' + (c.met ? 'ok' : 'todo') + '">' + (c.met ? '✓ ' : '○ ') + esc(c.text) + (c.detail && c.met ? ' <span class="muted small">(' + esc(c.detail) + ')</span>' : '') + '</li>'; }).join('') + '</ul>';
    if (o.confirmationNeeded.length) h += '<p class="small warn-text">Still needed: ' + esc(o.confirmationNeeded.join('; ')) + '.</p>';
    if (o.targets && o.targets.length) h += '<p class="small">Possible reference levels: ' + esc(o.targets.map(function (t) { return fmt(t.price); }).join(', ')) + '</p>';
    if (o.nextGamma) h += '<p class="small">Next gamma concentration: GLD ' + fmt(o.nextGamma.gldStrike) + ' (≈ ' + fmt(o.nextGamma.xauLevel) + ')</p>';
    if (o.nearestGamma && o.nearestGamma.length) h += '<p class="small">Gamma levels within the range: ' + esc(o.nearestGamma.map(function (g) { return fmt(g.xauLevel); }).join(', ')) + '</p>';
    if (o.invalidation) h += '<p class="small">Invalidation: ' + esc(o.invalidation.rule) + '</p>';
    if (o.notes) h += bulletList(o.notes, 'small');
    return h + '<p class="muted small">' + esc(o.disclaimer) + '</p></div>';
  }

  function scenariosHtml(r) {
    const m = r.market;
    if (!m) return '<p class="muted">Enter a price and candle data to see scenarios.</p>';
    const b = m.bias;
    let h = '<div class="panel"><h2>Bias ' + kind('interp') + '</h2>' + biasBlock(b);
    h += '<p class="muted small">Score ' + Calc.formatNumber(b.score, 2) + ' of ±' + Calc.formatNumber(b.maxScore, 2) + '. Gamma contributes volatility context only, never direction.</p>';
    h += '<div class="table-wrap"><table class="data compact"><thead><tr><th>Factor</th><th>Score</th><th>Weight</th><th>Why</th></tr></thead><tbody>' + b.reasons.map(function (x) {
      return '<tr><td>' + esc(x.factor) + '</td><td>' + x.score + '</td><td>' + x.weight + '</td><td class="small">' + esc(x.text) + '</td></tr>'; }).join('') + '</tbody></table></div>';
    h += alertBox('warn', 'Volatility', b.volatility.reasons) + alertBox('warn', 'Why NO TRADE', b.stance === 'NO_TRADE' ? b.whyNoTrade : []) + alertBox('info', 'Before considering a trade', b.conditionsBeforeTrade) + alertBox('info', 'Missing information', b.missingInformation);
    h += '</div>';
    return h;
  }

  function playbookHtml(r) {
    const p = buildPlaybook(r);
    if (!p.items.length) return '<p class="muted">The playbook appears once the nearest support or resistance zone is identified.</p>';
    let h = '<p class="muted small">' + esc(p.note) + '</p>';
    p.items.forEach(function (it) {
      h += '<div class="card"><h3>' + esc(it.title) + ' ' + (it.primary ? badge((ZONE_LABELS[it.primary] || ['muted'])[0], (ZONE_LABELS[it.primary] || ['', it.primary])[1]) : '') + '</h3>';
      it.scenarios.forEach(function (s) { h += '<div class="scenario"><strong>If: ' + esc(s.name) + '</strong>' + bulletList(s.conditions, 'tight') + '<div class="small muted">' + esc(s.references) + ' · ' + esc(s.invalidation) + '</div></div>'; });
      h += '</div>';
    });
    return h;
  }

  function riskResultsHtml(res) {
    if (!res) return '<p class="muted">Enter your account and trade details.</p>';
    if (!res.ok) return alertBox('err', 'Cannot calculate', res.errors);
    const row = function (l, v, k) { return '<tr><th>' + esc(l) + (k ? ' ' + kind(k) : '') + '</th><td>' + v + '</td></tr>'; };
    let h = alertBox('warn', 'Check these', res.warnings) + alertBox('info', 'Notes', res.notes);
    h += '<table class="kv"><tbody>';
    h += row('Direction (from stop vs entry)', esc(res.direction), 'calc');
    h += row('Risk amount', fmt(res.riskAmount) + ' (' + res.riskPercent + '% of ' + fmt(res.accountBalance) + ')', 'calc');
    h += row('Price risk |entry − stop|', fmt(res.priceRisk), 'calc');
    h += row('Reward distance |TP − entry|', res.rewardDistance !== null ? fmt(res.rewardDistance) : '—', 'calc');
    h += row('Risk-to-reward', res.riskReward !== null ? '1 : ' + Calc.formatNumber(res.riskReward, 2) : '—', 'calc');
    if (res.breakEvenWinRate !== null) h += row('Break-even win rate (before costs)', Calc.formatNumber(res.breakEvenWinRate, 1) + '%', 'calc');
    if (res.sizingAvailable) {
      h += row('Position size', '<strong>' + Calc.formatNumber(res.lots, 4).replace(/\.?0+$/, '') + ' lots</strong>' + (res.lotsRaw !== res.lots ? ' <span class="muted small">(unrounded ' + Calc.formatNumber(res.lotsRaw, 4) + ')</span>' : ''), 'calc');
      h += row('Actual risk at that size', fmt(res.actualRisk) + ' (' + Calc.formatNumber(res.actualRiskPercent, 2) + '%)', 'calc');
      if (res.rewardAmount !== null) h += row('Potential reward', fmt(res.rewardAmount) + ' (' + Calc.formatNumber(res.rewardPercent, 2) + '%)', 'calc');
      if (res.chosen) h += row('Your chosen size ' + res.chosen.lots + ' lots', 'risks ' + fmt(res.chosen.riskAmount) + ' (' + Calc.formatNumber(res.chosen.riskPercent, 2) + '%)', 'calc');
    } else h += row('Position size', '<span class="warn-text">Not calculated: broker specification missing (' + esc(res.brokerSpec.missing.join(', ')) + ')</span>');
    h += '</tbody></table><p class="muted small">' + esc(res.disclaimer) + '</p>';
    return h;
  }

  function riskInputFromState(state) {
    const b = state.broker, k = state.risk;
    const o = { accountBalance: k.balance, riskPercent: k.percent, entry: k.entry, stopLoss: k.stop };
    if (has(k.tp)) o.takeProfit = k.tp;
    if (has(k.lots)) o.lots = k.lots;
    ['contractSize', 'accountCurrency', 'usdToAccountRate', 'lotStep', 'minLot', 'maxLot'].forEach(function (f) { if (has(b[f])) o[f] = b[f]; });
    return o;
  }

  // --------------------------------------------------------------- chart data

  function tooltipLines(s, unit) {
    const u = unit ? ' ' + unit : '';
    return ['Expiration: ' + (s.expirations && s.expirations.length ? s.expirations.join(', ') : '—'), 'Call GEX: ' + fmtGex(s.callGex) + u, 'Put GEX: ' + fmtGex(s.putGex) + u, 'Net GEX: ' + fmtGex(s.netGex) + u,
      'XAUUSD ≈ ' + (s.xauLevel !== null ? fmt(s.xauLevel) : '—'), 'Distance: ' + (s.distance !== null ? fmtS(s.distance) : '—'), '% distance: ' + (s.percentDistance !== null ? fmtP(s.percentDistance, 2) : '—'),
      'Class: ' + (CLASS_LABELS[s.classification] || ['', s.classification])[1]];
  }

  /** Chart.js configuration (plain data, plus the overlay plugin defined in the DOM layer). */
  function buildGammaChartConfig(r) {
    const g = r.gamma;
    if (!g) return null;
    const rows = g.strikes.filter(function (s) { return s.netGex !== null; });
    if (!rows.length) return null;
    const maxPos = g.largestPositive ? g.largestPositive.strike : null, maxNeg = g.largestNegative ? g.largestNegative.strike : null;
    const major = function (s) { return s.tags.indexOf('major_positive') !== -1 || s.tags.indexOf('major_negative') !== -1 || s.tags.indexOf('cluster_positive') !== -1 || s.tags.indexOf('cluster_negative') !== -1; };
    const bg = rows.map(function (s) {
      const pos = s.netGex >= 0;
      if (s.strike === maxPos) return '#7dffa8';
      if (s.strike === maxNeg) return '#ff8f8f';
      return pos ? (major(s) ? '#2ecc71' : 'rgba(46,204,113,0.45)') : (major(s) ? '#ff5252' : 'rgba(255,82,82,0.45)');
    });
    const bd = rows.map(function (s) { return s.strike === maxPos || s.strike === maxNeg ? '#ffffff' : 'transparent'; });
    const idx = {}; rows.forEach(function (s, i) { idx[s.strike] = i; });
    let curIdx = null;
    if (r.prices.gld !== null) {
      for (let i = 0; i < rows.length - 1; i++) {
        if (r.prices.gld >= rows[i].strike && r.prices.gld <= rows[i + 1].strike) { curIdx = i + (r.prices.gld - rows[i].strike) / (rows[i + 1].strike - rows[i].strike); break; }
      }
      if (rows.length === 1 && r.prices.gld === rows[0].strike) curIdx = 0;
    }
    const clusters = g.clusters.positive.concat(g.clusters.negative).filter(function (c) { return idx[c.lowStrike] !== undefined && idx[c.highStrike] !== undefined; })
      .map(function (c) { return { from: idx[c.lowStrike], to: idx[c.highStrike], sign: c.sign }; });
    return {
      type: 'bar',
      data: { labels: rows.map(function (s) { return [fmt(s.strike), s.xauLevel !== null ? '≈' + fmt(s.xauLevel, 0) : '']; }),
        datasets: [{ label: 'Net GEX', data: rows.map(function (s) { return s.netGex; }), backgroundColor: bg, borderColor: bd, borderWidth: bd.map(function (c) { return c === '#ffffff' ? 2.5 : 0; }) }] },
      rows: rows,
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false },
          ggiOverlay: { currentIndex: curIdx, currentLabel: r.prices.gld !== null ? 'GLD ' + fmt(r.prices.gld) + (r.prices.xau !== null ? ' / XAUUSD ' + fmt(r.prices.xau) : '') : '', clusters: clusters,
            maxPositiveIndex: maxPos !== null ? idx[maxPos] : null, maxNegativeIndex: maxNeg !== null ? idx[maxNeg] : null, outsideRange: r.prices.gld !== null && curIdx === null },
          tooltip: { callbacks: { title: function (items) { const s = rows[items[0].dataIndex]; return 'GLD strike ' + fmt(s.strike); }, label: function (item) { return tooltipLines(rows[item.dataIndex], g.unit); } } } },
        scales: { x: { title: { display: true, text: 'GLD strike (≈ XAUUSD equivalent below)', color: '#9aa4b2' }, ticks: { color: '#9aa4b2', maxRotation: 0 }, grid: { display: false } },
          y: { title: { display: true, text: 'Net GEX' + (g.unit ? ' (' + g.unit + ')' : ''), color: '#9aa4b2' }, ticks: { color: '#9aa4b2' }, grid: { color: 'rgba(255,255,255,0.07)' } } }
      }
    };
  }

  // ------------------------------------------------------------------ exports

  function csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCsv(header, rows) { return [header.map(csvCell).join(',')].concat(rows.map(function (r) { return r.map(csvCell).join(','); })).join('\n'); }
  const n6 = function (v) { return v === null || v === undefined ? '' : Number(v).toFixed(6); };

  function exportConvertedCsv(r) {
    const g = r.gamma;
    return toCsv(['GLD_Strike', 'XAUUSD_Equivalent', 'Distance', 'Percent_Distance', 'Absolute_Distance', 'Position', 'Classification', 'Conversion_Ratio', 'Note'],
      (g ? g.strikes : []).filter(function (s) { return s.xauLevel !== null; }).map(function (s) {
        return [s.strike, n6(s.xauLevel), n6(s.distance), n6(s.percentDistance), n6(s.absoluteDistance), s.side, s.classification, n6(g.ratio), 'Approximate conversion'];
      }));
  }
  function exportGammaCsv(r) {
    const g = r.gamma;
    return toCsv(['Expirations', 'Strike', 'Call_GEX', 'Put_GEX', 'Net_GEX', 'XAUUSD_Equivalent', 'Classification', 'Tags'],
      (g ? g.strikes : []).map(function (s) { return [s.expirations.join(' '), s.strike, s.callGex, s.putGex, s.netGex, n6(s.xauLevel), s.classification, s.tags.join(' ')]; }));
  }
  function exportLevelsCsv(r) {
    const m = r.market;
    return toCsv(['Zone_ID', 'Low', 'High', 'Mid', 'Primary_Classification', 'All_Labels', 'Role_vs_Price', 'Sources', 'Evidence'],
      (m && m.zones ? m.zones : []).map(function (z) { return [z.id, n6(z.low), n6(z.high), n6(z.mid), z.primary, z.labels.join(' '), z.role, z.sources.map(function (s) { return s.kind; }).join(' '), z.evidence]; }));
  }
  function exportScenariosCsv(r) {
    const m = r.market;
    const rows = [];
    if (m && m.bias) rows.push(['BIAS', m.bias.bias, m.bias.stance, '', '', '', 'score ' + Calc.formatNumber(m.bias.score, 2), (m.bias.whyNoTrade || []).join(' | '), (m.bias.conditionsBeforeTrade || []).join(' | '), '']);
    ((m && m.outcomes) || []).forEach(function (o) {
      rows.push(['OUTCOME', o.label, o.status, o.direction, o.zone ? n6(o.zone.low) : '', o.zone ? n6(o.zone.high) : '', o.invalidation && o.invalidation.price !== null ? n6(o.invalidation.price) : '', o.evidence.join(' | '), o.confirmationNeeded.join(' | '),
        (o.targets || []).map(function (t) { return Number(t.price).toFixed(2); }).join(' ')]);
    });
    return toCsv(['Type', 'Name', 'Status_or_Stance', 'Direction', 'Zone_Low', 'Zone_High', 'Invalidation_or_Score', 'Evidence_or_WhyNoTrade', 'Confirmation_Needed', 'Reference_Levels'], rows);
  }

  // ------------------------------------------------------------------ journal

  function newId() { return 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  /** Snapshot of the current analysis for a journal entry. */
  function journalSnapshot(r, state, now) {
    const g = r.gamma, m = r.market;
    return {
      date: Gamma.toISODate(now || new Date()), gldPrice: r.prices.gld, xauPrice: r.prices.xau, ratio: r.prices.ratio,
      gammaLevels: g ? g.strikes.filter(function (s) { return s.classification !== 'minor' && s.classification !== 'incomplete' && s.xauLevel !== null; })
        .map(function (s) { return { gldStrike: s.strike, xauLevel: s.xauLevel, netGex: s.netGex, classification: s.classification }; }) : [],
      bias: m && m.bias ? m.bias.bias : '', stance: m && m.bias ? m.bias.stance : '',
      scenarios: m && m.outcomes ? m.outcomes.map(function (o) { return o.label + ' (' + o.status.replace('_', ' ') + ')'; }) : [],
      timeframe: state.inputs.timeframe
    };
  }

  const JOURNAL_OUTCOMES = ['', 'open', 'win', 'loss', 'breakeven', 'skipped'];
  function cleanEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const s = function (v, n) { return typeof v === 'string' ? v.slice(0, n || 500) : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''); };
    const nn = function (v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; };
    return {
      id: s(raw.id, 40) || newId(), createdAt: s(raw.createdAt, 40), updatedAt: s(raw.updatedAt, 40),
      date: s(raw.date, 10), gldPrice: nn(raw.gldPrice), xauPrice: nn(raw.xauPrice), ratio: nn(raw.ratio),
      gammaLevels: Array.isArray(raw.gammaLevels) ? raw.gammaLevels.slice(0, 60).map(function (l) { return l && typeof l === 'object' ? { gldStrike: nn(l.gldStrike), xauLevel: nn(l.xauLevel), netGex: nn(l.netGex), classification: s(l.classification, 40) } : null; }).filter(Boolean) : [],
      bias: s(raw.bias, 60), stance: s(raw.stance, 40), scenario: s(raw.scenario, 300), scenarios: Array.isArray(raw.scenarios) ? raw.scenarios.slice(0, 20).map(function (x) { return s(x, 200); }) : [],
      timeframe: s(raw.timeframe, 10), entry: s(raw.entry, 30), stopLoss: s(raw.stopLoss, 30), takeProfit: s(raw.takeProfit, 30),
      outcome: JOURNAL_OUTCOMES.indexOf(raw.outcome) === -1 ? '' : raw.outcome, notes: s(raw.notes, 5000)
    };
  }
  function cleanJournal(list) { return (Array.isArray(list) ? list : []).slice(0, 2000).map(cleanEntry).filter(Boolean); }

  function journalMatches(e, q) {
    const t = String(q || '').trim().toLowerCase();
    if (!t) return true;
    return [e.date, e.bias, e.stance, e.scenario, e.scenarios.join(' '), e.entry, e.stopLoss, e.takeProfit, e.outcome, e.notes, e.timeframe,
      e.gammaLevels.map(function (l) { return l.gldStrike + ' ' + l.classification; }).join(' ')].join(' ').toLowerCase().indexOf(t) !== -1;
  }
  function exportJournalCsv(entries) {
    return toCsv(['Date', 'Timeframe', 'GLD_Price', 'XAUUSD_Price', 'Conversion_Ratio', 'Gamma_Levels', 'Bias', 'Stance', 'Scenario', 'Entry', 'Stop_Loss', 'Take_Profit', 'Outcome', 'Notes'],
      entries.map(function (e) { return [e.date, e.timeframe, e.gldPrice, e.xauPrice, n6(e.ratio), e.gammaLevels.map(function (l) { return 'GLD' + l.gldStrike + '=' + (l.xauLevel === null ? '' : l.xauLevel.toFixed(2)) + ':' + l.classification; }).join(' | '),
        e.bias, e.stance, e.scenario || e.scenarios.join(' | '), e.entry, e.stopLoss, e.takeProfit, e.outcome, e.notes]; }));
  }
  function journalListHtml(entries, query) {
    const list = entries.filter(function (e) { return journalMatches(e, query); }).sort(function (a, b) { return (b.date + b.createdAt).localeCompare(a.date + a.createdAt); });
    if (!entries.length) return '<p class="muted">No saved analyses yet.</p>';
    if (!list.length) return '<p class="muted">No entries match your search.</p>';
    return list.map(function (e) {
      const bl = BIAS_LABELS[e.bias] || ['muted', e.bias || 'no bias'];
      return '<div class="card journal-card" data-id="' + esc(e.id) + '"><div class="jc-head"><strong>' + esc(e.date || 'no date') + '</strong> ' + badge(bl[0], bl[1]) + ' ' + (e.stance ? badge(e.stance === 'NO_TRADE' ? 'muted' : 'flip', STANCE_LABELS[e.stance] || e.stance) : '') +
        (e.outcome ? ' ' + badge('ref', e.outcome) : '') + '</div><div class="small">GLD ' + (e.gldPrice !== null ? fmt(e.gldPrice) : '—') + ' · XAUUSD ' + (e.xauPrice !== null ? fmt(e.xauPrice) : '—') + ' · ratio ' + (e.ratio !== null ? Calc.formatNumber(e.ratio, 4) : '—') + ' · ' + esc(e.timeframe) + '</div>' +
        (e.scenario || e.scenarios.length ? '<div class="small">Scenario: ' + esc(e.scenario || e.scenarios.join('; ')) + '</div>' : '') +
        (e.entry || e.stopLoss || e.takeProfit ? '<div class="small">Entry ' + esc(e.entry || '—') + ' · Stop ' + esc(e.stopLoss || '—') + ' · Target ' + esc(e.takeProfit || '—') + '</div>' : '') +
        (e.gammaLevels.length ? '<details><summary class="small">Gamma levels (' + e.gammaLevels.length + ')</summary><ul class="tight small">' + e.gammaLevels.map(function (l) { return '<li>GLD ' + fmt(l.gldStrike) + ' ≈ ' + (l.xauLevel !== null ? fmt(l.xauLevel) : '—') + ' · ' + esc(l.classification) + '</li>'; }).join('') + '</ul></details>' : '') +
        (e.notes ? '<p class="small">' + kind('user') + ' ' + esc(e.notes).replace(/\n/g, '<br>') + '</p>' : '') +
        '<div class="row-actions"><button type="button" class="btn small" data-act="edit">Edit</button><button type="button" class="btn small danger" data-act="delete">Delete</button></div></div>';
    }).join('');
  }

  // --------------------------------------------------------------------- demo

  /** DEMO ONLY: example numbers for trying the app. Not market data. */
  function demoState(now) {
    const s = defaultState();
    const d = new Date((now || new Date()).getTime() + 4 * 86400000);
    const exp = Gamma.toISODate(d);
    s.demo = true;
    s.inputs.gldPrice = '338.37'; s.inputs.xauPrice = '3699'; s.inputs.unit = 'demo units'; s.inputs.timeframe = '15m';
    s.strikes = [[334, 1, -2], [335, 2, -3], [336, 3, -20], [337, 4, -30], [338, 10, -2], [339, 20, -1], [340, 30, -2], [341, 22, -1], [342, 8, -1], [343, 2, -1], [344, 1, -0.5]]
      .map(function (r) { return { expiration: exp, strike: String(r[0]), callGex: String(r[1]), putGex: String(r[2]), netGex: '' }; });
    const closes = [];
    for (let i = 0; i < 20; i++) closes.push(3700 + (i % 2 === 0 ? 0 : 0.4));
    [3701, 3702, 3703, 3704, 3705, 3706, 3704, 3702.5, 3704, 3706, 3708, 3709, 3708.4, 3703, 3702, 3700.5, 3700].forEach(function (c) { closes.push(c); });
    const end = Math.floor((now || new Date()).getTime() / 900000) * 900000;
    s.candles = closes.map(function (c, i) {
      const o = i === 0 ? c - 0.2 : closes[i - 1];
      let h = Math.max(o, c) + 0.5, l = Math.min(o, c) - 0.5;
      if (i === 32) { h = 3711.2; l = 3708; }                      // rejection candle
      if (i === 33) { h = 3708.6; l = 3702.8; }                    // bearish displacement
      return { time: new Date(end - (closes.length - 1 - i) * 900000).toISOString(), open: String(i === 32 ? 3709 : o), high: String(h), low: String(l), close: String(c), volume: '' };
    });
    return s;
  }

  // ------------------------------------------------- external data (future APIs)

  function gexRowToState(r) {
    return { expiration: r.expiration || '', strike: String(r.strike), callGex: r.callGex === null ? '' : String(r.callGex),
      putGex: r.putGex === null ? '' : String(r.putGex), netGex: r.suppliedNet === null || r.suppliedNet === undefined ? '' : String(r.suppliedNet) };
  }
  function candleToRow(c) {
    return { time: c.timeLabel || '', open: String(c.open), high: String(c.high), low: String(c.low), close: String(c.close), volume: c.volume === null ? '' : String(c.volume) };
  }

  /**
   * Hook for a future live-data integration. A backend you control fetches the data (API keys stay there, never in this
   * repository) and the page passes the result here. Everything is validated; nothing is fabricated: fields that are
   * absent are left unchanged and reported in `missing`. The provider name is mandatory so the source is always shown.
   * payload: { provider, delayed?: boolean|null, asOf?: ISO string, gldPrice?, xauPrice?, optionsRows?: [], candles?: [] }
   */
  function applyExternalData(state, payload) {
    const errors = [], applied = [], missing = [];
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, errors: ['Payload must be an object.'], applied: applied, missing: missing };
    const p = payload, out = sanitizeState(clone(state));
    if (typeof p.provider !== 'string' || !p.provider.trim()) errors.push('A data provider name is required so the source of the data is always shown.');
    if (p.delayed !== undefined && p.delayed !== null && typeof p.delayed !== 'boolean') errors.push('"delayed" must be true, false or null.');
    let updatedAt = '';
    if (p.asOf !== undefined && p.asOf !== null) {
      if (typeof p.asOf !== 'string' || isNaN(Date.parse(p.asOf))) errors.push('"asOf" must be a valid date/time string.'); else updatedAt = p.asOf;
    }
    [['gldPrice', 'GLD price'], ['xauPrice', 'XAUUSD price']].forEach(function (k) {
      if (p[k[0]] === undefined || p[k[0]] === null) { missing.push(k[0]); return; }
      const v = Calc.validatePrice(p[k[0]], k[1]);
      if (!v.ok) errors.push(v.error); else { out.inputs[k[0]] = String(v.value); applied.push(k[0]); }
    });
    if (p.optionsRows === undefined || p.optionsRows === null) missing.push('optionsRows');
    else if (!Array.isArray(p.optionsRows)) errors.push('"optionsRows" must be a list.');
    else {
      const t = Gamma.parseGexTable(p.optionsRows);
      t.errors.forEach(function (m) { errors.push('Options data: ' + rowLabel(m)); });
      if (!t.errors.length) { out.strikes = t.rows.length ? t.rows.map(gexRowToState) : [blankStrike()]; applied.push('optionsRows'); }
    }
    if (p.candles === undefined || p.candles === null) missing.push('candles');
    else if (!Array.isArray(p.candles)) errors.push('"candles" must be a list.');
    else {
      const c = Market.parseCandles(p.candles);
      c.errors.forEach(function (m) { errors.push('Candles: ' + rowLabel(m)); });
      if (c.ok) { out.candles = c.candles.length ? c.candles.map(candleToRow) : [blankCandle()]; applied.push('candles'); }
    }
    if (errors.length) return { ok: false, errors: errors, applied: [], missing: missing };
    out.provider = { name: p.provider.trim().slice(0, 60), delayed: p.delayed === undefined ? null : p.delayed, updatedAt: updatedAt };
    out.demo = false;
    return { ok: true, errors: [], applied: applied, missing: missing, state: out };
  }

  // ======================================================================= DOM layer

  const TABS = ['overview', 'inputs', 'gamma', 'levels', 'structure', 'scenarios', 'risk', 'journal', 'settings'];
  const CANDLE_RENDER_LIMIT = 200;

  /** Chart.js plugin: cluster shading, current GLD price line, and max +/- labels. Configured via options.plugins.ggiOverlay. */
  const overlayPlugin = {
    id: 'ggiOverlay',
    beforeDatasetsDraw: function (chart, args, o) {
      if (!o || !o.clusters || !chart.scales.x) return;
      const x = chart.scales.x, ctx = chart.ctx, a = chart.chartArea;
      const half = Math.abs(x.getPixelForValue(1) - x.getPixelForValue(0)) / 2 || 10;
      o.clusters.forEach(function (c) {
        const x1 = x.getPixelForValue(c.from) - half, x2 = x.getPixelForValue(c.to) + half;
        ctx.save(); ctx.fillStyle = c.sign === 'positive' ? 'rgba(46,204,113,0.10)' : 'rgba(255,82,82,0.10)'; ctx.fillRect(x1, a.top, x2 - x1, a.bottom - a.top); ctx.restore();
      });
    },
    afterDatasetsDraw: function (chart, args, o) {
      if (!o || !chart.scales.x) return;
      const x = chart.scales.x, y = chart.scales.y, ctx = chart.ctx, a = chart.chartArea;
      const data = chart.data.datasets[0].data;
      [[o.maxPositiveIndex, 'MAX +'], [o.maxNegativeIndex, 'MAX −']].forEach(function (m) {
        if (m[0] === null || m[0] === undefined) return;
        const px = x.getPixelForValue(m[0]), v = data[m[0]], py = y.getPixelForValue(v);
        ctx.save(); ctx.fillStyle = '#ffffff'; ctx.font = 'bold 10px system-ui'; ctx.textAlign = 'center';
        ctx.fillText(m[1], px, v >= 0 ? py - 5 : py + 12); ctx.restore();
      });
      if (o.currentIndex !== null && o.currentIndex !== undefined) {
        const px = x.getPixelForValue(o.currentIndex);
        ctx.save(); ctx.strokeStyle = '#4da3ff'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = '#4da3ff'; ctx.font = 'bold 11px system-ui'; ctx.textAlign = px > (a.left + a.right) / 2 ? 'right' : 'left';
        ctx.fillText(o.currentLabel, px + (ctx.textAlign === 'right' ? -6 : 6), a.top + 12); ctx.restore();
      }
    }
  };

  function initApp() {
    const doc = root.document;
    if (!doc || !doc.getElementById('ggi-app')) return null;
    const $ = function (id) { return doc.getElementById(id); };
    const store = makeStore(detectStorage());
    const DEFAULTS = defaultState();
    let state = sanitizeState(store.load(STORAGE_KEYS.state));
    let journal = cleanJournal(store.load(STORAGE_KEYS.journal));
    let result = null, activeTab = 'overview', chart = null, selectedStrike = null, editingId = null, draft = null;
    let recalcTimer = null, saveTimer = null, statusTimer = null;
    const actions = {};

    const ask = function (msg) { return typeof root.confirm === 'function' ? root.confirm(msg) : true; };
    function setStatus(msg) {
      $('status').textContent = msg;
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = setTimeout(function () { $('status').textContent = ''; }, 7000);
    }
    function act(id, fn) {
      actions[id] = fn;
      const el = $(id);
      if (el) el.addEventListener('click', function (ev) {
        try { fn(ev); } catch (e) { setStatus('Something went wrong: ' + e.message); if (root.console) root.console.error(e); }
      });
    }
    function download(name, text, mime) {
      try {
        const url = root.URL.createObjectURL(new root.Blob([text], { type: mime || 'text/csv' }));
        const a = doc.createElement('a');
        a.href = url; a.download = name; doc.body.appendChild(a); a.click(); doc.body.removeChild(a);
        setTimeout(function () { try { root.URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1000);
        setStatus('Exported ' + name);
      } catch (e) {
        const box = $('export-fallback'); box.hidden = false; box.value = text; showTab('settings');
        setStatus('Your browser blocked the download. The export text is in the box below: copy it from there.');
      }
    }
    function readText(file, cb) {
      const fr = new root.FileReader();
      fr.onload = function () { cb(String(fr.result)); };
      fr.onerror = function () { setStatus('Could not read that file.'); };
      fr.readAsText(file);
    }
    const hasStrikeData = function () { return state.strikes.some(function (r) { return STRIKE_FIELDS.some(function (f) { return has(r[f]); }); }); };
    const hasCandleData = function () { return state.candles.some(function (r) { return CANDLE_FIELDS.some(function (f) { return has(r[f]); }); }); };

    // ---------------------------------------------------------------- persistence
    function saveNow() { store.save(STORAGE_KEYS.state, state); }
    function scheduleSave() { if (saveTimer) clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); }
    function saveJournal() { store.save(STORAGE_KEYS.journal, journal); }

    // -------------------------------------------------------------------- controls
    function fillSelects() {
      $('in-timeframe').innerHTML = TIMEFRAMES.map(function (t) { return '<option value="' + t[0] + '">' + esc(t[1]) + '</option>'; }).join('');
      $('in-session').innerHTML = SESSIONS.map(function (s) { return '<option>' + esc(s) + '</option>'; }).join('');
    }
    function applyStateToControls() {
      doc.querySelectorAll('[data-bind]').forEach(function (el) {
        let v = getByPath(state, el.dataset.bind);
        if (el.type === 'checkbox') { el.checked = v === true; return; }
        if (v === null || v === undefined) v = '';
        if (typeof v === 'number' && el.dataset.scale) v = Number((v * Number(el.dataset.scale)).toPrecision(12));
        el.value = String(v);
      });
    }
    function onBind(el) {
      const path = el.dataset.bind;
      let v;
      if (el.type === 'checkbox') v = el.checked;
      else {
        v = el.value;
        const def = getByPath(DEFAULTS, path);
        if (path.indexOf('settings.') === 0 && (typeof def === 'number' || def === null)) {
          const t = v.trim();
          if (t === '') v = def === null ? null : '';
          else { const n = Calc.toNumber(t); v = Number.isFinite(n) ? n / (el.dataset.scale ? Number(el.dataset.scale) : 1) : t; }
        }
      }
      setByPath(state, path, v);
      scheduleRecalc();
    }

    // ---------------------------------------------------------------------- tables
    function strikeRowsHtml() {
      const ph = { expiration: 'YYYY-MM-DD', strike: 'e.g. 339', callGex: '', putGex: '', netGex: 'auto = call + put' };
      const lb = { expiration: 'Expiration', strike: 'GLD strike', callGex: 'Call GEX', putGex: 'Put GEX', netGex: 'Net GEX' };
      return state.strikes.map(function (r, i) {
        return '<tr data-row="' + (i + 1) + '"><td class="rn">' + (i + 1) + '</td>' + STRIKE_FIELDS.map(function (f) {
          return '<td><input type="text" autocomplete="off"' + (f === 'expiration' ? '' : ' inputmode="decimal"') + ' data-table="strikes" data-row="' + i + '" data-field="' + f + '" value="' + esc(r[f]) + '" placeholder="' + esc(ph[f]) + '" aria-label="' + lb[f] + ', row ' + (i + 1) + '"></td>';
        }).join('') + '<td><button type="button" class="btn small danger" data-act="del-strike" data-row="' + i + '" aria-label="Remove row ' + (i + 1) + '">✕</button></td></tr>';
      }).join('');
    }
    function candleRowsHtml() {
      const n = state.candles.length, start = Math.max(0, n - CANDLE_RENDER_LIMIT);
      const lb = { time: 'Time', open: 'Open', high: 'High', low: 'Low', close: 'Close', volume: 'Volume' };
      let h = start > 0 ? '<tr><td colspan="8" class="muted small">Showing the latest ' + CANDLE_RENDER_LIMIT + ' of ' + n + ' candles. All of them are used in the analysis. Re-import to change earlier rows.</td></tr>' : '';
      for (let i = start; i < n; i++) {
        const r = state.candles[i];
        h += '<tr data-row="' + (i + 1) + '"><td class="rn">' + (i + 1) + '</td>' + CANDLE_FIELDS.map(function (f) {
          return '<td><input type="text" autocomplete="off"' + (f === 'time' ? ' placeholder="2026-12-15T08:00:00Z"' : ' inputmode="decimal"') + ' data-table="candles" data-row="' + i + '" data-field="' + f + '" value="' + esc(r[f]) + '" aria-label="' + lb[f] + ', candle ' + (i + 1) + '"></td>';
        }).join('') + '<td><button type="button" class="btn small danger" data-act="del-candle" data-row="' + i + '" aria-label="Remove candle ' + (i + 1) + '">✕</button></td></tr>';
      }
      return h;
    }
    function rebuildStrikeRows() { $('strike-rows').innerHTML = strikeRowsHtml(); state.strikes.forEach(function (_, i) { updateNetPlaceholder(i); }); }
    function rebuildCandleRows() { $('candle-rows').innerHTML = candleRowsHtml(); }
    function updateNetPlaceholder(i) {
      const r = state.strikes[i], el = doc.querySelector('#strike-rows input[data-row="' + i + '"][data-field="netGex"]');
      if (!el) return;
      const c = Calc.toNumber(r.callGex), p = Calc.toNumber(r.putGex);
      el.placeholder = has(r.callGex) && has(r.putGex) && Number.isFinite(c) && Number.isFinite(p) ? 'auto: ' + Number((c + p).toPrecision(12)) : 'auto = call + put';
    }
    function markIssues() {
      doc.querySelectorAll('#strike-rows tr').forEach(function (tr) {
        const ri = result.strikeIssues[tr.dataset.row];
        tr.classList.toggle('row-error', !!(ri && ri.errors.length));
        tr.classList.toggle('row-warn', !!(ri && !ri.errors.length && ri.warnings.length));
        tr.title = ri ? ri.errors.concat(ri.warnings).join(' ') : '';
      });
      doc.querySelectorAll('#candle-rows tr[data-row]').forEach(function (tr) {
        const ci = result.candleIssues[tr.dataset.row];
        tr.classList.toggle('row-error', !!ci);
        tr.title = ci ? ci.join(' ') : '';
      });
      [['in-gld', 'gldPrice'], ['in-xau', 'xauPrice']].forEach(function (p) {
        const bad = has(state.inputs[p[1]]) && !Calc.validatePrice(state.inputs[p[1]], 'x').ok;
        $(p[0]).setAttribute('aria-invalid', bad ? 'true' : 'false');
      });
    }

    // ------------------------------------------------------------------- rendering
    function renderHeader() {
      const p = state.provider, lu = state.inputs.lastUpdated || p.updatedAt;
      $('provider-chip').innerHTML = '<strong>' + esc(p.name) + '</strong> · ' + esc(lu ? 'updated ' + lu.replace('T', ' ') : 'no update time') + ' · ' +
        (p.delayed === true ? 'delayed data' : (p.delayed === false ? 'real-time' : 'timing not verified'));
      $('demo-banner').hidden = !(state.demo && (hasStrikeData() || hasCandleData()));
      $('storage-banner').hidden = store.persistent;
    }
    function renderExpFilter() {
      const box = $('gamma-exp-filter');
      const exps = result.parsedStrikes ? Gamma.listExpirations(result.parsedStrikes.rows) : [];
      if (exps.length < 2) { box.innerHTML = exps.length ? '<span class="muted small">Single expiration: ' + esc(exps[0]) + '</span>' : ''; return; }
      const all = state.expFilter === 'all';
      box.innerHTML = '<span class="muted small">Expiration filter:</span> <label><input type="checkbox" data-exp="__all"' + (all ? ' checked' : '') + '> All</label>' +
        exps.map(function (e) { return '<label><input type="checkbox" data-exp="' + esc(e) + '"' + (all || state.expFilter.indexOf(e) !== -1 ? ' checked' : '') + '> ' + esc(e) + '</label>'; }).join('');
    }
    function drawChart() {
      const note = $('gamma-chart-note');
      if (chart) { try { chart.destroy(); } catch (e) { /* ignore */ } chart = null; }
      const cfg = buildGammaChartConfig(result);
      if (!cfg) { note.textContent = 'No strikes with a net GEX to chart yet.'; return; }
      note.textContent = cfg.options.plugins.ggiOverlay.outsideRange ? 'The current GLD price is outside the range of strikes shown, so no price line is drawn.' : '';
      if (typeof root.Chart !== 'function') { note.textContent = 'The chart library did not load (offline or blocked). The table below holds the same data.'; return; }
      try {
        chart = new root.Chart($('gamma-canvas'), { type: cfg.type, data: cfg.data, options: cfg.options, plugins: [overlayPlugin] });
      } catch (e) { note.textContent = 'The chart could not be drawn (' + e.message + '). The table below holds the same data.'; }
    }
    function renderGamma() {
      $('gamma-summary').innerHTML = gammaSummaryHtml(result);
      renderExpFilter();
      $('gamma-table').innerHTML = gammaTableHtml(result);
      $('gamma-detail').innerHTML = selectedStrike !== null ? gammaDetailHtml(result, selectedStrike) : '';
      drawChart();
    }
    function updateReverse() {
      const ratio = result && result.prices.ratio;
      const one = function (inId, outId, fn, label) {
        const out = $(outId), v = $(inId).value;
        if (!has(v)) { out.textContent = ''; return; }
        if (!ratio) { out.textContent = 'Enter both prices on Market Inputs first.'; return; }
        const p = Calc.validatePrice(v, 'Value');
        out.textContent = p.ok ? '≈ ' + label + ' ' + fmt(fn(p.value, ratio)) : p.error;
      };
      one('rev-xau-in', 'rev-xau-out', Calc.xauToGld, 'GLD');
      one('rev-gld-in', 'rev-gld-out', Calc.gldToXau, 'XAUUSD');
    }
    function updateBreakdown() {
      const box = $('levels-breakdown'), v = $('bd-strike').value;
      if (!has(v)) { box.innerHTML = '<p class="muted small">Type a GLD strike to see the step-by-step working.</p>'; return; }
      if (result.prices.gld === null || result.prices.xau === null) { box.innerHTML = '<p class="muted">Enter both prices first.</p>'; return; }
      const p = Calc.validatePrice(v, 'GLD strike');
      box.innerHTML = p.ok ? breakdownHtml(p.value, result.prices.gld, result.prices.xau) : alertBox('err', 'Invalid strike', [p.error]);
    }
    function renderLevels() {
      const rt = result.prices;
      $('ratio-line').innerHTML = rt.ratio ? 'R = XAUUSD ÷ GLD = ' + fmt(rt.xau) + ' ÷ ' + fmt(rt.gld) + ' = <strong>' + Calc.formatNumber(rt.ratio, 4) + '</strong> ' + kind('calc') +
        '<br><span class="muted small">' + esc(Calc.APPROXIMATION_NOTE) + '</span>' : '<span class="muted">Enter both the GLD and XAUUSD prices to see the conversion ratio.</span>';
      $('trading-map').innerHTML = tradingMapHtml(result);
      $('levels-table').innerHTML = levelsTableHtml(result);
      $('zones-table').innerHTML = zonesTableHtml(result);
      $('bd-list').innerHTML = result.gamma ? result.gamma.strikes.map(function (s) { return '<option value="' + esc(s.strike) + '">'; }).join('') : '';
      updateBreakdown(); updateReverse();
    }
    function renderStructure() {
      $('structure-summary').innerHTML = structureSummaryHtml(result);
      $('structure-chart').innerHTML = buildCandleSvg(result) || '<p class="muted">No candle chart until valid candle data is entered.</p>';
      $('structure-lists').innerHTML = structureListsHtml(result) || '<p class="muted">Nothing detected: no candle data.</p>';
      const cp = result.candleParse;
      $('candle-messages').innerHTML = cp ? alertBox('err', 'Candle problems', cp.errors.map(rowLabel)) + alertBox('warn', 'Candle notes', cp.warnings) : '';
    }
    function renderScenarios() {
      $('bias-card').innerHTML = scenariosHtml(result);
      const oc = result.market && result.market.outcomes ? result.market.outcomes : [];
      $('outcomes-list').innerHTML = oc.length ? oc.map(outcomeHtml).join('') : '<p class="muted">No rejection, reversal, breakout, breakdown, consolidation, negative-gamma or magnet scenario has supporting evidence right now. That is a valid result.</p>';
      $('playbook').innerHTML = playbookHtml(result);
    }
    function renderRisk() {
      const k = state.risk;
      $('risk-results').innerHTML = !has(k.balance) && !has(k.entry) && !has(k.stop) ? riskResultsHtml(null) : riskResultsHtml(Risk.calculateRisk(riskInputFromState(state)));
    }
    function renderJournalList() { $('journal-list').innerHTML = journalListHtml(journal, $('j-search').value); }
    function renderJournal() {
      renderJournalList();
      $('j-scn-list').innerHTML = (draft && draft.scenarios ? draft.scenarios : []).map(function (x) { return '<option value="' + esc(x) + '">'; }).join('');
    }
    function renderProviderPanel() {
      const p = state.provider;
      $('provider-panel').innerHTML = '<table class="kv"><tbody><tr><th>Current source</th><td>' + esc(p.name) + '</td></tr><tr><th>Last update</th><td>' + esc(state.inputs.lastUpdated || p.updatedAt || 'not recorded') + '</td></tr><tr><th>Timing</th><td>' +
        (p.delayed === true ? 'Delayed' : (p.delayed === false ? 'Real-time' : 'Not verified: manual entry has no way to know how old a price is')) + '</td></tr></tbody></table>' +
        '<p class="muted small">No API is connected. To add live data later, fetch it from a backend you control (so API keys never appear in this public repository) and pass the result to <code>GGI.app.applyExternalData(payload)</code>. ' +
        'The payload is validated, the provider name and delay status are shown here, missing fields are left alone, and nothing is invented. See the README for the payload format.</p>';
    }
    function buildSettingsForm() {
      const groups = {};
      SETTING_FIELDS.forEach(function (f) { (groups[f.group] = groups[f.group] || []).push(f); });
      $('settings-form').innerHTML = Object.keys(groups).map(function (g) {
        return '<div class="settings-group"><h3>' + esc(g) + '</h3>' + groups[g].map(function (f) {
          const id = 'set-' + f.path.replace(/\./g, '-');
          let input;
          if (f.type === 'select') input = '<select id="' + id + '" data-bind="' + f.path + '">' + f.options.map(function (o) { return '<option value="' + esc(o[0]) + '">' + esc(o[1]) + '</option>'; }).join('') + '</select>';
          else if (f.type === 'checkbox') input = '<input id="' + id + '" type="checkbox" data-bind="' + f.path + '">';
          else input = '<input id="' + id + '" type="text" inputmode="decimal" autocomplete="off" data-bind="' + f.path + '"' + (f.scale ? ' data-scale="' + f.scale + '"' : '') + (f.nullable ? ' placeholder="blank = use ATR"' : '') + '>';
          return '<div class="settings-row"><label for="' + id + '">' + esc(f.label) + '</label>' + input + '</div>';
        }).join('') + '</div>';
      }).join('');
    }
    function renderActive() {
      if (!result) return;
      switch (activeTab) {
        case 'overview': $('overview-content').innerHTML = renderOverview(result, state); break;
        case 'inputs': break;
        case 'gamma': renderGamma(); break;
        case 'levels': renderLevels(); break;
        case 'structure': renderStructure(); break;
        case 'scenarios': renderScenarios(); break;
        case 'risk': renderRisk(); break;
        case 'journal': renderJournal(); break;
        case 'settings': renderProviderPanel(); break;
      }
    }
    function showTab(name) {
      if (TABS.indexOf(name) === -1) name = 'overview';
      activeTab = name;
      doc.querySelectorAll('.tab-btn').forEach(function (b) { const on = b.dataset.tab === name; b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; });
      doc.querySelectorAll('.tab-panel').forEach(function (p) { p.hidden = p.id !== 'tab-' + name; });
      try { root.history.replaceState(null, '', '#' + name); } catch (e) { /* ignore */ }
      renderActive();
    }
    function recalcNow() {
      if (recalcTimer) { clearTimeout(recalcTimer); recalcTimer = null; }
      result = runAnalysis(state, new Date());
      renderHeader();
      $('input-messages').innerHTML = messagesHtml(result);
      markIssues();
      renderActive();
      scheduleSave();
      return result;
    }
    function scheduleRecalc() { if (recalcTimer) clearTimeout(recalcTimer); recalcTimer = setTimeout(recalcNow, 150); }
    function rebuildAll() { fillSelects(); buildSettingsForm(); applyStateToControls(); rebuildStrikeRows(); rebuildCandleRows(); }

    // ------------------------------------------------------------------ importing
    function importGexText(text) {
      const rep = $('gex-import-report');
      const p = Gamma.parseGexCsv(text, state.settings.gamma);
      if (!p.ok) { rep.innerHTML = alertBox('err', 'Import failed. Nothing was changed.', p.errors.map(rowLabel)) + alertBox('warn', 'Warnings', p.warnings.map(rowLabel)); return false; }
      if (hasStrikeData() && !ask('Replace the current strike table with ' + p.rows.length + ' imported row(s)?')) return false;
      state.strikes = p.rows.length ? p.rows.map(gexRowToState) : [blankStrike()];
      state.expFilter = 'all';
      rep.innerHTML = noticeBox('info', 'Imported ' + p.rows.length + ' strike row(s).', p.warnings.map(rowLabel));
      rebuildStrikeRows(); recalcNow(); setStatus('Imported ' + p.rows.length + ' strike row(s).');
      return true;
    }
    function importCandleText(text) {
      const rep = $('candle-import-report');
      const p = Market.parseCandleCsv(text);
      if (!p.ok) { rep.innerHTML = alertBox('err', 'Import failed. Nothing was changed.', p.errors.map(rowLabel)) + alertBox('warn', 'Warnings', p.warnings.map(rowLabel)); return false; }
      if (hasCandleData() && !ask('Replace the current candles with ' + p.candles.length + ' imported candle(s)?')) return false;
      state.candles = p.candles.length ? p.candles.map(candleToRow) : [blankCandle()];
      rep.innerHTML = noticeBox('info', 'Imported ' + p.candles.length + ' candle(s).', p.warnings.map(rowLabel));
      rebuildCandleRows(); recalcNow(); setStatus('Imported ' + p.candles.length + ' candle(s).');
      return true;
    }
    function rawStrikeCsv() {
      return toCsv(['Expiration', 'Strike', 'Call_GEX', 'Put_GEX', 'Net_GEX'], state.strikes.filter(function (r) { return STRIKE_FIELDS.some(function (f) { return has(r[f]); }); }).map(function (r) { return STRIKE_FIELDS.map(function (f) { return r[f]; }); }));
    }
    function rawCandleCsv() {
      return toCsv(['Time', 'Open', 'High', 'Low', 'Close', 'Volume'], state.candles.filter(function (r) { return CANDLE_FIELDS.some(function (f) { return has(r[f]); }); }).map(function (r) { return CANDLE_FIELDS.map(function (f) { return r[f]; }); }));
    }
    function maybeClearDemo() { if (!hasStrikeData() && !hasCandleData()) state.demo = false; }

    // -------------------------------------------------------------------- journal
    const J = ['j-date', 'j-gld', 'j-xau', 'j-ratio', 'j-bias', 'j-levels', 'j-scenario', 'j-entry', 'j-stop', 'j-tp', 'j-outcome', 'j-notes'];
    function resetJournalForm() {
      editingId = null; draft = null;
      J.forEach(function (id) { $(id).value = ''; });
      $('j-form-title').textContent = 'New journal entry'; $('btn-j-save').textContent = 'Save entry'; $('btn-j-cancel').hidden = true; $('j-messages').innerHTML = '';
      $('j-scn-list').innerHTML = '';
    }
    function fillJournalFromDraft(d) {
      $('j-date').value = d.date || ''; $('j-gld').value = d.gldPrice !== null && d.gldPrice !== undefined ? fmt(d.gldPrice) : '';
      $('j-xau').value = d.xauPrice !== null && d.xauPrice !== undefined ? fmt(d.xauPrice) : ''; $('j-ratio').value = d.ratio ? Calc.formatNumber(d.ratio, 4) : '';
      $('j-bias').value = d.bias ? (BIAS_LABELS[d.bias] || ['', d.bias])[1] + (d.stance ? ' · ' + (STANCE_LABELS[d.stance] || d.stance) : '') : '';
      $('j-levels').value = (d.gammaLevels || []).map(function (l) { return 'GLD ' + fmt(l.gldStrike) + ' ≈ XAUUSD ' + (l.xauLevel !== null ? fmt(l.xauLevel) : '—') + ' · ' + l.classification; }).join('\n');
      $('j-scn-list').innerHTML = (d.scenarios || []).map(function (x) { return '<option value="' + esc(x) + '">'; }).join('');
    }
    function snapshotIntoForm() {
      if (!result || (!result.gamma && !result.market)) { $('j-messages').innerHTML = alertBox('warn', 'Nothing to snapshot yet', ['Enter prices, options data or candles first.']); return false; }
      draft = journalSnapshot(result, state, new Date());
      fillJournalFromDraft(draft);
      if (!has($('j-scenario').value) && draft.scenarios.length) $('j-scenario').value = draft.scenarios[0];
      if (has(state.observations) && !has($('j-notes').value)) $('j-notes').value = state.observations;
      $('j-messages').innerHTML = '';
      return true;
    }
    function saveJournalEntry() {
      const errs = [];
      const d = $('j-date').value.trim();
      if (d && !Gamma.isValidISODate(d)) errs.push('Date must be a valid date in YYYY-MM-DD format.');
      [['j-entry', 'Entry'], ['j-stop', 'Stop-loss'], ['j-tp', 'Take-profit']].forEach(function (p) {
        const v = $(p[0]).value; if (has(v) && !Calc.validatePrice(v, p[1]).ok) errs.push(p[1] + ' must be a positive number.');
      });
      if (!d && !has($('j-notes').value) && !draft) errs.push('Add a date, some notes, or fill the entry from the current analysis.');
      if (errs.length) { $('j-messages').innerHTML = alertBox('err', 'Not saved', errs); return false; }
      const base = draft || {};
      const prev = editingId ? journal.filter(function (e) { return e.id === editingId; })[0] : null;
      const now = new Date().toISOString();
      const entry = cleanEntry(Object.assign({}, base, {
        id: editingId || newId(), createdAt: prev ? prev.createdAt : now, updatedAt: now, date: d,
        scenario: $('j-scenario').value, entry: $('j-entry').value.trim(), stopLoss: $('j-stop').value.trim(), takeProfit: $('j-tp').value.trim(),
        outcome: $('j-outcome').value, notes: $('j-notes').value
      }));
      if (prev) journal = journal.map(function (e) { return e.id === editingId ? entry : e; }); else journal.push(entry);
      saveJournal(); resetJournalForm(); renderJournalList(); setStatus(prev ? 'Journal entry updated.' : 'Journal entry saved.');
      return true;
    }
    function startEdit(id) {
      const e = journal.filter(function (x) { return x.id === id; })[0];
      if (!e) return;
      editingId = id; draft = clone(e);
      fillJournalFromDraft(e);
      $('j-scenario').value = e.scenario || ''; $('j-entry').value = e.entry; $('j-stop').value = e.stopLoss; $('j-tp').value = e.takeProfit; $('j-outcome').value = e.outcome; $('j-notes').value = e.notes;
      $('j-form-title').textContent = 'Edit journal entry'; $('btn-j-save').textContent = 'Update entry'; $('btn-j-cancel').hidden = false; $('j-messages').innerHTML = '';
      $('j-date').scrollIntoView && $('j-date').scrollIntoView({ block: 'center' });
    }

    // ------------------------------------------------------------------ external API
    function applyExternal(payload) {
      const out = applyExternalData(state, payload);
      if (!out.ok) { setStatus('External data rejected: ' + out.errors[0]); return out; }
      state = out.state; applyStateToControls(); rebuildStrikeRows(); rebuildCandleRows(); recalcNow();
      setStatus('Data applied from ' + state.provider.name + '.');
      return out;
    }

    // -------------------------------------------------------------------- wiring
    function wire() {
      doc.querySelectorAll('.tab-btn').forEach(function (b) {
        b.addEventListener('click', function () { showTab(b.dataset.tab); });
        b.addEventListener('keydown', function (ev) {
          const i = TABS.indexOf(b.dataset.tab);
          if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') { const n = TABS[(i + (ev.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]; showTab(n); doc.querySelector('.tab-btn[data-tab="' + n + '"]').focus(); }
        });
      });
      doc.addEventListener('input', function (ev) { if (ev.target && ev.target.dataset && ev.target.dataset.bind) onBind(ev.target); });
      doc.addEventListener('change', function (ev) { if (ev.target && ev.target.dataset && ev.target.dataset.bind && ev.target.tagName !== 'INPUT') onBind(ev.target); else if (ev.target && ev.target.type === 'checkbox' && ev.target.dataset.bind) onBind(ev.target); });

      $('strike-rows').addEventListener('input', function (ev) {
        const t = ev.target; if (!t.dataset.field) return;
        const i = Number(t.dataset.row); state.strikes[i][t.dataset.field] = t.value;
        if (t.dataset.field === 'callGex' || t.dataset.field === 'putGex') updateNetPlaceholder(i);
        scheduleRecalc();
      });
      $('strike-rows').addEventListener('click', function (ev) {
        const b = ev.target.closest && ev.target.closest('[data-act="del-strike"]'); if (!b) return;
        state.strikes.splice(Number(b.dataset.row), 1); if (!state.strikes.length) state.strikes.push(blankStrike());
        maybeClearDemo(); rebuildStrikeRows(); scheduleRecalc();
      });
      $('candle-rows').addEventListener('input', function (ev) {
        const t = ev.target; if (!t.dataset.field) return;
        state.candles[Number(t.dataset.row)][t.dataset.field] = t.value; scheduleRecalc();
      });
      $('candle-rows').addEventListener('click', function (ev) {
        const b = ev.target.closest && ev.target.closest('[data-act="del-candle"]'); if (!b) return;
        state.candles.splice(Number(b.dataset.row), 1); if (!state.candles.length) state.candles.push(blankCandle());
        maybeClearDemo(); rebuildCandleRows(); scheduleRecalc();
      });
      $('gamma-table').addEventListener('click', function (ev) {
        const tr = ev.target.closest && ev.target.closest('tr[data-strike]'); if (!tr) return;
        selectedStrike = Number(tr.dataset.strike); $('gamma-detail').innerHTML = gammaDetailHtml(result, selectedStrike);
      });
      $('gamma-exp-filter').addEventListener('change', function (ev) {
        const t = ev.target; if (!t.dataset || t.dataset.exp === undefined) return;
        const boxes = Array.prototype.slice.call($('gamma-exp-filter').querySelectorAll('input[data-exp]'));
        if (t.dataset.exp === '__all') state.expFilter = 'all';
        else {
          const sel = boxes.filter(function (b) { return b.dataset.exp !== '__all' && b.checked; }).map(function (b) { return b.dataset.exp; });
          const total = boxes.length - 1;
          state.expFilter = !sel.length || sel.length === total ? 'all' : sel;
        }
        recalcNow();
      });
      $('rev-xau-in').addEventListener('input', updateReverse);
      $('rev-gld-in').addEventListener('input', updateReverse);
      $('bd-strike').addEventListener('input', function () { if (result) updateBreakdown(); });
      $('j-search').addEventListener('input', renderJournalList);
      $('journal-list').addEventListener('click', function (ev) {
        const b = ev.target.closest && ev.target.closest('[data-act]'); if (!b) return;
        const card = b.closest('.journal-card'); const id = card && card.dataset.id;
        if (b.dataset.act === 'edit') startEdit(id);
        if (b.dataset.act === 'delete' && ask('Delete this journal entry? This cannot be undone.')) { journal = journal.filter(function (e) { return e.id !== id; }); saveJournal(); if (editingId === id) resetJournalForm(); renderJournalList(); setStatus('Entry deleted.'); }
      });
      $('file-gex').addEventListener('change', function (ev) { const f = ev.target.files && ev.target.files[0]; if (f) readText(f, importGexText); ev.target.value = ''; });
      $('file-candles').addEventListener('change', function (ev) { const f = ev.target.files && ev.target.files[0]; if (f) readText(f, importCandleText); ev.target.value = ''; });
      $('file-import-all').addEventListener('change', function (ev) {
        const f = ev.target.files && ev.target.files[0]; if (!f) return;
        readText(f, function (text) {
          let o = null; try { o = JSON.parse(text); } catch (e) { /* handled below */ }
          if (!o || o.app !== 'GGI' || typeof o.state !== 'object') { setStatus('That file is not a Gold Gamma Intelligence backup. Nothing was changed.'); return; }
          if (!ask('Replace ALL current data and settings with this backup?')) return;
          state = sanitizeState(o.state); journal = cleanJournal(o.journal); saveNow(); saveJournal(); rebuildAll(); resetJournalForm(); recalcNow(); setStatus('Backup restored.');
        });
        ev.target.value = '';
      });

      act('btn-now', function () {
        const d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
        state.inputs.lastUpdated = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
        $('in-updated').value = state.inputs.lastUpdated; recalcNow();
      });
      act('btn-add-strike', function () { state.strikes.push(blankStrike()); rebuildStrikeRows(); const rows = $('strike-rows').querySelectorAll('input[data-field="strike"]'); rows[rows.length - 1].focus(); });
      act('btn-remove-strike', function () { if (state.strikes.length > 1) state.strikes.pop(); else state.strikes[0] = blankStrike(); maybeClearDemo(); rebuildStrikeRows(); scheduleRecalc(); });
      act('btn-import-csv', function () { $('file-gex').click(); });
      act('btn-paste-toggle', function () { $('gex-paste-box').hidden = !$('gex-paste-box').hidden; });
      act('btn-import-paste', function () { importGexText($('gex-paste').value); });
      act('btn-export-csv', function () { download('ggi-options-strikes.csv', rawStrikeCsv()); });
      act('btn-clear-data', function () {
        if (hasStrikeData() && !ask('Clear all strike rows?')) return;
        state.strikes = [blankStrike()]; state.expFilter = 'all'; selectedStrike = null; maybeClearDemo(); $('gex-import-report').innerHTML = ''; rebuildStrikeRows(); recalcNow(); setStatus('Strike table cleared.');
      });
      act('btn-calculate', function () {
        recalcNow();
        if (result.gamma) { showTab('gamma'); setStatus('Gamma levels calculated.'); } else setStatus(result.errors.length ? 'Fix the problems listed below, then calculate again.' : 'Nothing to calculate yet. Add strikes with GEX values.');
      });
      act('btn-load-demo', function () {
        if ((hasStrikeData() || hasCandleData()) && !ask('Replace the current strikes, candles and prices with DEMO data?')) return;
        const d = demoState(new Date());
        state.inputs = d.inputs; state.strikes = d.strikes; state.candles = d.candles; state.demo = true; state.expFilter = 'all'; selectedStrike = null;
        applyStateToControls(); rebuildStrikeRows(); rebuildCandleRows(); recalcNow(); showTab('overview'); setStatus('Demo data loaded. These are example numbers, not market data.');
      });
      act('btn-add-candle', function () { state.candles.push(blankCandle()); rebuildCandleRows(); const rows = $('candle-rows').querySelectorAll('input[data-field="time"]'); rows[rows.length - 1].focus(); });
      act('btn-remove-candle', function () { if (state.candles.length > 1) state.candles.pop(); else state.candles[0] = blankCandle(); maybeClearDemo(); rebuildCandleRows(); scheduleRecalc(); });
      act('btn-import-candles', function () { $('file-candles').click(); });
      act('btn-candle-paste-toggle', function () { $('candle-paste-box').hidden = !$('candle-paste-box').hidden; });
      act('btn-import-candle-paste', function () { importCandleText($('candle-paste').value); });
      act('btn-export-candles', function () { download('ggi-candles.csv', rawCandleCsv()); });
      act('btn-clear-candles', function () {
        if (hasCandleData() && !ask('Clear all candles?')) return;
        state.candles = [blankCandle()]; maybeClearDemo(); $('candle-import-report').innerHTML = ''; rebuildCandleRows(); recalcNow(); setStatus('Candles cleared.');
      });
      act('btn-export-gamma', function () { download('ggi-gamma-exposure.csv', exportGammaCsv(result)); });
      act('btn-export-converted', function () { download('ggi-converted-strikes.csv', exportConvertedCsv(result)); });
      act('btn-export-levels', function () { download('ggi-support-resistance-map.csv', exportLevelsCsv(result)); });
      act('btn-export-scenarios', function () { download('ggi-trading-scenarios.csv', exportScenariosCsv(result)); });
      act('btn-to-journal', function () { showTab('journal'); resetJournalForm(); snapshotIntoForm(); });
      act('btn-risk-entry', function () {
        if (result.prices.xau === null) { setStatus('Enter a valid XAUUSD price first.'); return; }
        state.risk.entry = String(result.prices.xau); $('r-entry').value = state.risk.entry; renderRisk(); scheduleSave();
      });
      act('btn-j-snapshot', function () { snapshotIntoForm(); });
      act('btn-j-save', saveJournalEntry);
      act('btn-j-cancel', resetJournalForm);
      act('btn-j-export-csv', function () { download('ggi-trading-journal.csv', exportJournalCsv(journal)); });
      act('btn-j-export-json', function () { download('ggi-trading-journal.json', JSON.stringify({ app: 'GGI', type: 'journal', exportedAt: new Date().toISOString(), entries: journal }, null, 2), 'application/json'); });
      act('btn-settings-reset', function () {
        if (!ask('Reset all analysis settings to their defaults?')) return;
        state.settings = clone(DEFAULT_SETTINGS); applyStateToControls(); recalcNow(); setStatus('Settings reset.');
      });
      act('btn-export-all', function () { download('ggi-backup.json', JSON.stringify({ app: 'GGI', version: 1, exportedAt: new Date().toISOString(), state: state, journal: journal }, null, 2), 'application/json'); });
      act('btn-import-all', function () { $('file-import-all').click(); });
      act('btn-clear-all', function () {
        if (!ask('Clear ALL data, settings and journal entries stored in this browser? This cannot be undone.')) return;
        store.remove(STORAGE_KEYS.state); store.remove(STORAGE_KEYS.journal);
        state = defaultState(); journal = []; selectedStrike = null; resetJournalForm(); rebuildAll(); recalcNow(); $('gex-import-report').innerHTML = ''; $('candle-import-report').innerHTML = ''; setStatus('Everything was cleared.');
      });
    }

    // ----------------------------------------------------------------------- start
    fillSelects(); buildSettingsForm(); applyStateToControls();
    $('structure-defs').innerHTML = definitionsHtml();
    rebuildStrikeRows(); rebuildCandleRows();
    wire();
    recalcNow();
    renderJournalList();
    const hash = (root.location && root.location.hash || '').replace('#', '');
    showTab(TABS.indexOf(hash) !== -1 ? hash : 'overview');

    const api = {
      getState: function () { return state; }, getResult: function () { return result; }, getJournal: function () { return journal; },
      recalcNow: recalcNow, showTab: showTab, importGexText: importGexText, importCandleText: importCandleText, applyExternalData: applyExternal,
      actionIds: function () { return Object.keys(actions); }, flushSave: saveNow
    };
    root.GGI = root.GGI || {};
    root.GGI.app = api;
    return api;
  }

  if (typeof document !== 'undefined' && root && root.document) {
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', initApp); else initApp();
  }


  return {
    // config
    STORAGE_KEYS: STORAGE_KEYS, TIMEFRAMES: TIMEFRAMES, SESSIONS: SESSIONS, DEFAULT_SETTINGS: DEFAULT_SETTINGS, SETTING_FIELDS: SETTING_FIELDS,
    STRIKE_FIELDS: STRIKE_FIELDS, CANDLE_FIELDS: CANDLE_FIELDS, JOURNAL_OUTCOMES: JOURNAL_OUTCOMES,
    CLASS_LABELS: CLASS_LABELS, ZONE_LABELS: ZONE_LABELS, BIAS_LABELS: BIAS_LABELS, STANCE_LABELS: STANCE_LABELS,
    // state & storage
    defaultState: defaultState, sanitizeState: sanitizeState, blankStrike: blankStrike, blankCandle: blankCandle, getByPath: getByPath, setByPath: setByPath,
    makeStore: makeStore, detectStorage: detectStorage, demoState: demoState, applyExternalData: applyExternalData, gexRowToState: gexRowToState, candleToRow: candleToRow,
    // pipeline & views
    runAnalysis: runAnalysis, buildPlaybook: buildPlaybook, buildFiveQuestions: buildFiveQuestions, buildMapItems: buildMapItems,
    esc: esc, has: has, kind: kind, badge: badge, rowLabel: rowLabel, inferSpacingMinutes: inferSpacingMinutes,
    messagesHtml: messagesHtml, renderOverview: renderOverview, gammaSummaryHtml: gammaSummaryHtml, gammaTableHtml: gammaTableHtml, gammaDetailHtml: gammaDetailHtml,
    breakdownHtml: breakdownHtml, levelsTableHtml: levelsTableHtml, tradingMapHtml: tradingMapHtml, zonesTableHtml: zonesTableHtml,
    structureSummaryHtml: structureSummaryHtml, structureListsHtml: structureListsHtml, definitionsHtml: definitionsHtml, buildCandleSvg: buildCandleSvg,
    scenariosHtml: scenariosHtml, playbookHtml: playbookHtml, outcomeHtml: outcomeHtml, riskResultsHtml: riskResultsHtml, riskInputFromState: riskInputFromState,
    buildGammaChartConfig: buildGammaChartConfig, tooltipLines: tooltipLines,
    // exports & journal
    csvCell: csvCell, toCsv: toCsv, exportConvertedCsv: exportConvertedCsv, exportGammaCsv: exportGammaCsv, exportLevelsCsv: exportLevelsCsv, exportScenariosCsv: exportScenariosCsv,
    newId: newId, journalSnapshot: journalSnapshot, cleanEntry: cleanEntry, cleanJournal: cleanJournal, journalMatches: journalMatches, exportJournalCsv: exportJournalCsv, journalListHtml: journalListHtml,
    // internal hooks for the DOM layer (appended below)
    init: initApp, overlayPlugin: overlayPlugin, TABS: TABS
  };
});
