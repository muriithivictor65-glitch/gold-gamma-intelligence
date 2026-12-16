/*!
 * GOLD GAMMA INTELLIGENCE (GGI) - market-analysis.js
 * Stage 3: candle handling, 15M market structure, support/resistance zones,
 * conditional outcome engine (9 outcomes) and trading-bias engine (with NO TRADE).
 *
 * Depends on calculations.js. Pure functions, no DOM / storage / network / clock.
 *
 * HONESTY RULES BUILT IN
 *  - Nothing is detected without real candle data. No candles -> no structure, no "confirmed" anything.
 *  - "Confirmed" is used only when candle evidence meets stated conditions.
 *  - Gamma never decides direction by itself. It adds volatility context and reference levels.
 *  - Every outcome is conditional: it lists the conditions met, those still needed, and an invalidation level.
 *  - NO TRADE is a first-class result.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./calculations.js'));
  } else {
    root.GGI = root.GGI || {};
    root.GGI.Market = factory(root.GGI.Calc);
  }
})(typeof self !== 'undefined' ? self : this, function (Calc) {
  'use strict';

  // -------------------------------------------------------------- constants

  const DEFAULT_OPTIONS = {
    atrPeriod: 14,
    swingLookback: 2,            // candles each side of a swing point
    equalToleranceATR: 0.1,      // two swing points within this many ATRs are "equal"
    equalLookbackSwings: 6,
    displacementBodyATR: 1.5,    // body must be at least this many ATRs ...
    displacementBodyRatio: 0.6,  // ... and at least this share of the candle's range
    rejectionWickRatio: 0.6,     // wick must be at least this share of the range
    rejectionMinRangeATR: 0.5,   // ignore tiny candles
    fvgMinATR: 0.1,
    sweepReclaimCandles: 1,      // 1 = same-candle wick sweep; >1 allows a close back inside within N candles
    zoneHalfWidthUSD: null,      // null = zoneHalfWidthATR x ATR
    zoneHalfWidthATR: 0.5,
    maxSwingSources: 10,         // most recent swing highs / lows turned into zones
    confirmRejections: 2,        // rejection events needed before a zone is called "confirmed"
    minBarsBetweenEvents: 3,
    outcomeLookback: 30,
    approachATR: 0.5,
    displacementWindow: 5,
    retestWindow: 12,
    falseBreakWindow: 8,
    rangeLookback: 20,
    momentumLookback: 10,
    momentumATR: 2,
    magnetApproachATR: 3,
    magnetSlowRatio: 0.7,
    maxZonesForOutcomes: 8,
    proximityATR: 4,
    minCandles: 30,
    volatilityExpansionRatio: 1.8
  };

  const PATTERN_DEFINITIONS = {
    swing_high: 'A candle whose high is strictly above the highs of the N candles before it and not below the highs of the N candles after it (N = swing lookback). It can only be confirmed N candles later.',
    swing_low: 'A candle whose low is strictly below the lows of the N candles before it and not above the lows of the N candles after it. Confirmed N candles later.',
    higher_high: 'A swing high above the previous swing high by more than the equal-level tolerance (a fraction of ATR).',
    lower_high: 'A swing high below the previous swing high by more than the equal-level tolerance.',
    higher_low: 'A swing low above the previous swing low by more than the equal-level tolerance.',
    lower_low: 'A swing low below the previous swing low by more than the equal-level tolerance.',
    bos: 'Break of Structure: a candle CLOSES beyond the most recent unbroken swing point in the direction of the existing trend (above the last swing high in an uptrend, below the last swing low in a downtrend). Wicks alone do not count. The first break after no trend is flagged "initial".',
    choch: 'Change of Character: a candle CLOSES beyond the most recent unbroken swing point AGAINST the existing trend (below the last swing low in an uptrend, above the last swing high in a downtrend).',
    liquidity_sweep: 'A candle whose wick trades beyond a confirmed, still-unbroken swing high/low and which then closes back on the original side (within the allowed number of candles). It indicates resting stops may have been taken; it is not a signal on its own.',
    equal_highs: 'Two or more swing highs within the equal-level tolerance of each other (among recent swings).',
    equal_lows: 'Two or more swing lows within the equal-level tolerance of each other (among recent swings).',
    fair_value_gap: 'Three-candle imbalance. Bullish: the low of candle 3 is above the high of candle 1. Bearish: the high of candle 3 is below the low of candle 1. The gap must be at least a minimum fraction of ATR. Status: open, partially filled, or filled by later trading.',
    displacement: 'A candle with a large body (at least the configured multiple of ATR) that makes up most of its range, showing one-sided pressure.',
    rejection: 'A candle with a wick making up at least the configured share of its range (and a range of at least half an ATR). Upper wick = bearish rejection, lower wick = bullish rejection.',
    breakout_retest: 'After a candle closes beyond a zone, price returns to the zone edge and closes back on the breakout side (retest and hold), without closing back through the zone.'
  };

  const DISCLAIMER =
    'Conditional analysis based on the data you supplied. It describes what price is doing relative to levels; it is not a prediction or trading advice.';

  const OUTCOME_META = {
    resistance_rejection: { label: 'Resistance rejection', direction: 'bearish', meaning: 'Potential bearish reversal.' },
    support_rejection: { label: 'Support rejection', direction: 'bullish', meaning: 'Potential bullish reversal.' },
    bullish_breakout: { label: 'Bullish breakout', direction: 'bullish', meaning: 'Potential bullish continuation.' },
    bearish_breakdown: { label: 'Bearish breakdown', direction: 'bearish', meaning: 'Potential bearish continuation.' },
    false_breakout: { label: 'False breakout', direction: 'bearish', meaning: 'Potential bearish reversal.' },
    false_breakdown: { label: 'False breakdown', direction: 'bullish', meaning: 'Potential bullish reversal.' },
    consolidation: { label: 'Consolidation', direction: 'neutral', meaning: 'Range-bound conditions.' },
    negative_gamma_momentum: { label: 'Negative gamma momentum', direction: 'volatility', meaning: 'Potential volatility expansion. A negative gamma level does not guarantee continuation.' },
    gamma_magnet_approach: { label: 'Gamma magnet approach', direction: 'stabilizing', meaning: 'Potential attraction or stabilization area. This is not a reversal signal.' }
  };

  const GAMMA_POS_TAGS = ['major_positive', 'gamma_magnet', 'cluster_positive', 'flip_adjacent'];
  const GAMMA_NEG_TAGS = ['major_negative', 'cluster_negative'];
  const GAMMA_IMPORTANT = ['major_positive', 'major_negative', 'cluster_positive', 'cluster_negative', 'gamma_magnet'];

  function mergeOptions(user) {
    const o = Object.assign({}, DEFAULT_OPTIONS, user || {});
    const errors = [];
    const posKeys = ['atrPeriod', 'equalToleranceATR', 'displacementBodyATR', 'rejectionMinRangeATR', 'fvgMinATR', 'zoneHalfWidthATR',
      'approachATR', 'momentumATR', 'magnetApproachATR', 'proximityATR', 'volatilityExpansionRatio'];
    posKeys.forEach(function (k) { if (!(typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] > 0)) errors.push('Option ' + k + ' must be a number greater than 0.'); });
    ['displacementBodyRatio', 'rejectionWickRatio', 'magnetSlowRatio'].forEach(function (k) {
      if (!(typeof o[k] === 'number' && o[k] > 0 && o[k] <= 1)) errors.push('Option ' + k + ' must be a number between 0 and 1.');
    });
    ['swingLookback', 'confirmRejections', 'minBarsBetweenEvents', 'outcomeLookback', 'displacementWindow', 'retestWindow', 'falseBreakWindow',
      'rangeLookback', 'momentumLookback', 'maxZonesForOutcomes', 'minCandles', 'sweepReclaimCandles', 'equalLookbackSwings', 'maxSwingSources'].forEach(function (k) {
      if (!(Number.isInteger(o[k]) && o[k] >= 1)) errors.push('Option ' + k + ' must be a whole number of at least 1.');
    });
    if (o.zoneHalfWidthUSD !== null && !(typeof o.zoneHalfWidthUSD === 'number' && o.zoneHalfWidthUSD > 0)) errors.push('Option zoneHalfWidthUSD must be null or a number greater than 0.');
    return { options: o, errors: errors };
  }

  // ------------------------------------------------------------ candle input

  function parseTime(v) {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return { state: 'missing' };
    if (v instanceof Date) return isNaN(v.getTime()) ? { state: 'invalid' } : { state: 'ok', ms: v.getTime() };
    let n = NaN;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string') {
      const s = v.trim();
      if (/^\d+(\.\d+)?$/.test(s)) n = Number(s);
      else {
        let ms = Date.parse(s);
        if (isNaN(ms)) ms = Date.parse(s.replace(' ', 'T'));
        return isNaN(ms) ? { state: 'invalid' } : { state: 'ok', ms: ms };
      }
    }
    if (!Number.isFinite(n) || n <= 0) return { state: 'invalid' };
    return { state: 'ok', ms: n < 1e11 ? n * 1000 : n };
  }

  /**
   * Validate candle data. Problems are reported, never silently fixed. Candles must already be in time order.
   * @param {Array<{time?,open,high,low,close,volume?}>} rawList
   */
  function parseCandles(rawList) {
    const out = { ok: true, candles: [], errors: [], warnings: [] };
    if (!Array.isArray(rawList)) { out.ok = false; out.errors.push('Candles must be provided as a list.'); return out; }
    if (!rawList.length) { out.warnings.push('No candles supplied.'); return out; }
    const parsed = [];
    rawList.forEach(function (r, i) {
      const label = r && r._line ? 'Line ' + r._line : 'Candle ' + (i + 1);
      const errs = [];
      if (!r || typeof r !== 'object') { out.errors.push(label + ': row is empty or malformed.'); return; }
      const f = {};
      ['open', 'high', 'low', 'close'].forEach(function (k) {
        const v = Calc.validatePrice(r[k], k.charAt(0).toUpperCase() + k.slice(1));
        if (v.ok) f[k] = v.value; else errs.push(v.error);
      });
      if (!errs.length) {
        if (f.high < f.low) errs.push('High is below Low.');
        if (f.high < Math.max(f.open, f.close)) errs.push('High is below the open or close.');
        if (f.low > Math.min(f.open, f.close)) errs.push('Low is above the open or close.');
      }
      const t = parseTime(r.time);
      if (t.state === 'invalid') errs.push('Time "' + r.time + '" is not a valid date/time.');
      let volume = null;
      if (r.volume !== undefined && r.volume !== null && String(r.volume).trim() !== '') {
        const vv = Calc.toNumber(r.volume);
        if (!Number.isFinite(vv) || vv < 0) errs.push('Volume is not a valid non-negative number.'); else volume = vv;
      }
      if (errs.length) { errs.forEach(function (m) { out.errors.push(label + ': ' + m); }); return; }
      parsed.push({ label: label, time: t.state === 'ok' ? t.ms : null, timeLabel: t.state === 'ok' ? String(r.time).trim() : null,
        open: f.open, high: f.high, low: f.low, close: f.close, volume: volume });
    });
    const withTime = parsed.filter(function (c) { return c.time !== null; }).length;
    if (withTime && withTime !== parsed.length) out.errors.push('Some candles have a time and some do not. Provide a time for every candle or for none.');
    if (withTime === parsed.length && parsed.length > 1) {
      for (let i = 1; i < parsed.length; i++) {
        if (parsed[i].time === parsed[i - 1].time) out.errors.push(parsed[i].label + ': duplicate time (same as the previous candle).');
        else if (parsed[i].time < parsed[i - 1].time) out.errors.push(parsed[i].label + ': is earlier than the previous candle. Candles must be in time order.');
      }
    }
    if (parsed.length && !withTime) out.warnings.push('No timestamps supplied; candles are assumed to be in chronological order.');
    out.candles = parsed.map(function (c) { return { time: c.time, timeLabel: c.timeLabel, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }; });
    out.ok = out.errors.length === 0;
    return out;
  }

  function tokenizeCsv(text) {
    const rows = [];
    let field = '', row = [], inQ = false, line = 1, rowLine = 1;
    const src = String(text).replace(/^\uFEFF/, '');
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQ) {
        if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else { if (ch === '\n') line++; field += ch; }
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field); rows.push({ cells: row, line: rowLine });
        field = ''; row = []; line++; rowLine = line;
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push({ cells: row, line: rowLine }); }
    return { rows: rows.filter(function (r) { return !(r.cells.length === 1 && r.cells[0].trim() === ''); }), unterminatedQuote: inQ };
  }

  const CANDLE_HEADERS = {
    time: ['time', 'datetime', 'date', 'timestamp', 'dt'],
    open: ['open', 'o'], high: ['high', 'h'], low: ['low', 'l'], close: ['close', 'c'],
    volume: ['volume', 'vol', 'v']
  };

  /** Parse candle CSV (columns: Time, Open, High, Low, Close, optional Volume). */
  function parseCandleCsv(text) {
    const out = { ok: false, candles: [], errors: [], warnings: [] };
    if (typeof text !== 'string' || text.trim() === '') { out.errors.push('The file is empty.'); return out; }
    const tok = tokenizeCsv(text);
    if (tok.unterminatedQuote) { out.errors.push('The file has an unterminated quote character; it cannot be read reliably.'); return out; }
    const header = tok.rows[0].cells.map(function (h) { return String(h).toLowerCase().replace(/[^a-z0-9]/g, ''); });
    const map = {}, known = {};
    Object.keys(CANDLE_HEADERS).forEach(function (k) {
      header.forEach(function (h, idx) {
        if (CANDLE_HEADERS[k].indexOf(h) !== -1) {
          if (map[k] !== undefined) out.errors.push('Duplicate ' + k + ' column.'); else map[k] = idx;
          known[idx] = true;
        }
      });
    });
    ['open', 'high', 'low', 'close'].forEach(function (k) { if (map[k] === undefined) out.errors.push('Required column "' + k.charAt(0).toUpperCase() + k.slice(1) + '" was not found.'); });
    const ignored = [];
    header.forEach(function (h, idx) { if (!known[idx] && h !== '') ignored.push(tok.rows[0].cells[idx].trim()); });
    if (ignored.length) out.warnings.push('Unrecognised column(s) ignored: ' + ignored.join(', ') + '.');
    if (out.errors.length) return out;
    const raw = [];
    tok.rows.slice(1).forEach(function (r) {
      if (r.cells.length !== header.length) { out.errors.push('Line ' + r.line + ': expected ' + header.length + ' columns but found ' + r.cells.length + '.'); return; }
      const o = { _line: r.line };
      Object.keys(map).forEach(function (k) { o[k] = r.cells[map[k]]; });
      raw.push(o);
    });
    const p = parseCandles(raw);
    out.candles = p.candles;
    out.errors = out.errors.concat(p.errors);
    out.warnings = out.warnings.concat(p.warnings);
    out.ok = out.errors.length === 0;
    return out;
  }

  // ----------------------------------------------------------------- metrics

  function trueRanges(candles) {
    return candles.map(function (c, i) {
      if (i === 0) return c.high - c.low;
      const pc = candles[i - 1].close;
      return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    });
  }

  /** ATR "before" each candle (excludes the candle itself), so a big candle is judged against what preceded it. */
  function atrBeforeSeries(candles, period) {
    const tr = trueRanges(candles);
    return candles.map(function (c, i) {
      if (i === 0) return tr[0];
      const from = Math.max(0, i - period);
      let sum = 0;
      for (let j = from; j < i; j++) sum += tr[j];
      return sum / (i - from);
    });
  }

  function currentATR(candles, period) {
    if (!candles.length) return null;
    const tr = trueRanges(candles);
    const k = Math.min(period, tr.length);
    let sum = 0;
    for (let i = tr.length - k; i < tr.length; i++) sum += tr[i];
    return sum / k;
  }

  function metrics(c) {
    const range = c.high - c.low;
    return { range: range, body: Math.abs(c.close - c.open), upper: c.high - Math.max(c.open, c.close),
      lower: Math.min(c.open, c.close) - c.low, bullish: c.close > c.open, bearish: c.close < c.open };
  }

  function detectDisplacements(candles, atrB, opt) {
    const out = [];
    candles.forEach(function (c, i) {
      const m = metrics(c);
      if (m.range > 0 && m.body >= opt.displacementBodyATR * atrB[i] && m.body / m.range >= opt.displacementBodyRatio && (m.bullish || m.bearish)) {
        out.push({ index: i, time: c.timeLabel, direction: m.bullish ? 'bullish' : 'bearish', bodyATR: m.body / atrB[i] });
      }
    });
    return out;
  }

  function detectRejections(candles, atrB, opt) {
    const out = [];
    candles.forEach(function (c, i) {
      const m = metrics(c);
      if (m.range <= 0 || m.range < opt.rejectionMinRangeATR * atrB[i]) return;
      if (m.upper / m.range >= opt.rejectionWickRatio) out.push({ index: i, time: c.timeLabel, direction: 'bearish', wickRatio: m.upper / m.range });
      else if (m.lower / m.range >= opt.rejectionWickRatio) out.push({ index: i, time: c.timeLabel, direction: 'bullish', wickRatio: m.lower / m.range });
    });
    return out;
  }

  function detectFVGs(candles, atrB, opt) {
    const out = [];
    for (let i = 2; i < candles.length; i++) {
      const a = candles[i - 2], c = candles[i];
      const minGap = opt.fvgMinATR * atrB[i];
      let g = null;
      if (c.low - a.high >= minGap && c.low > a.high) g = { direction: 'bullish', bottom: a.high, top: c.low };
      else if (a.low - c.high >= minGap && a.low > c.high) g = { direction: 'bearish', bottom: c.high, top: a.low };
      if (!g) continue;
      let status = 'open';
      for (let j = i + 1; j < candles.length; j++) {
        const d = candles[j];
        if (g.direction === 'bullish') { if (d.low <= g.bottom) { status = 'filled'; break; } if (d.low < g.top) status = 'partially_filled'; }
        else { if (d.high >= g.top) { status = 'filled'; break; } if (d.high > g.bottom) status = 'partially_filled'; }
      }
      out.push({ index: i - 1, formedAt: i, time: candles[i - 1].timeLabel, direction: g.direction, bottom: g.bottom, top: g.top, size: g.top - g.bottom, status: status });
    }
    return out;
  }

  // --------------------------------------------------------------- structure

  function findSwings(candles, k) {
    const out = [];
    for (let i = k; i < candles.length - k; i++) {
      let isHigh = true, isLow = true;
      for (let j = 1; j <= k; j++) {
        if (!(candles[i].high > candles[i - j].high) || !(candles[i].high >= candles[i + j].high)) isHigh = false;
        if (!(candles[i].low < candles[i - j].low) || !(candles[i].low <= candles[i + j].low)) isLow = false;
      }
      if (isHigh) out.push({ type: 'high', index: i, price: candles[i].high, time: candles[i].timeLabel, confirmedAt: i + k, label: null });
      if (isLow) out.push({ type: 'low', index: i, price: candles[i].low, time: candles[i].timeLabel, confirmedAt: i + k, label: null });
    }
    return out.sort(function (a, b) { return a.index - b.index; });
  }

  function findEquals(swings, type, atrB, opt) {
    const piv = swings.filter(function (s) { return s.type === type; });
    const parent = piv.map(function (_, i) { return i; });
    const find = function (x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let j = 0; j < piv.length; j++) {
      for (let i = Math.max(0, j - opt.equalLookbackSwings); i < j; i++) {
        if (Math.abs(piv[j].price - piv[i].price) <= opt.equalToleranceATR * atrB[piv[j].index]) parent[find(j)] = find(i);
      }
    }
    const groups = {};
    piv.forEach(function (p, i) { const r = find(i); (groups[r] = groups[r] || []).push(p); });
    return Object.keys(groups).map(function (k) { return groups[k]; }).filter(function (g) { return g.length >= 2; }).map(function (g) {
      const prices = g.map(function (p) { return p.price; });
      return { type: type === 'high' ? 'equal_highs' : 'equal_lows', indices: g.map(function (p) { return p.index; }), count: g.length,
        level: type === 'high' ? Math.max.apply(null, prices) : Math.min.apply(null, prices),
        spread: Math.max.apply(null, prices) - Math.min.apply(null, prices), lastIndex: g[g.length - 1].index };
    });
  }

  function analyzeStructure(candles, opt, atrB) {
    const res = { swings: [], events: [], sweeps: [], equalHighs: [], equalLows: [], trend: null, bias: 'insufficient', lastEvent: null,
      lastSwingHigh: null, lastSwingLow: null, definitions: PATTERN_DEFINITIONS };
    if (candles.length < 2 * opt.swingLookback + 1) return res;
    const swings = findSwings(candles, opt.swingLookback);
    // label HH/LH/EQH and HL/LL/EQL
    let pH = null, pL = null;
    swings.forEach(function (s) {
      const tol = opt.equalToleranceATR * atrB[s.index];
      if (s.type === 'high') { if (pH) s.label = s.price > pH.price + tol ? 'HH' : (s.price < pH.price - tol ? 'LH' : 'EQH'); pH = s; }
      else { if (pL) s.label = s.price > pL.price + tol ? 'HL' : (s.price < pL.price - tol ? 'LL' : 'EQL'); pL = s; }
    });
    res.swings = swings;
    res.lastSwingHigh = pH; res.lastSwingLow = pL;
    res.equalHighs = findEquals(swings, 'high', atrB, opt);
    res.equalLows = findEquals(swings, 'low', atrB, opt);
    if (pH && pL && pH.label && pL.label) {
      if (pH.label === 'HH' && pL.label === 'HL') res.bias = 'bullish';
      else if (pH.label === 'LH' && pL.label === 'LL') res.bias = 'bearish';
      else res.bias = 'mixed';
    }

    // BOS / CHOCH and sweeps share one chronological walk
    const confirmedAt = {};
    swings.forEach(function (s) { (confirmedAt[s.confirmedAt] = confirmedAt[s.confirmedAt] || []).push(s); });
    const eqLevels = {};
    res.equalHighs.concat(res.equalLows).forEach(function (g) { g.indices.forEach(function (ix) { eqLevels[ix] = true; }); });
    let trend = null, activeHigh = null, activeLow = null;
    const liveHighs = [], liveLows = [];
    for (let i = 0; i < candles.length; i++) {
      (confirmedAt[i] || []).forEach(function (s) {
        if (s.type === 'high') { activeHigh = s; liveHighs.push(s); } else { activeLow = s; liveLows.push(s); }
      });
      const c = candles[i];
      if (activeHigh && c.close > activeHigh.price) {
        const ev = { type: trend === 'down' ? 'CHOCH' : 'BOS', direction: 'bullish', index: i, time: c.timeLabel, level: activeHigh.price,
          brokenSwingIndex: activeHigh.index, close: c.close, initial: trend === null };
        res.events.push(ev); trend = 'up'; activeHigh = null;
      } else if (activeLow && c.close < activeLow.price) {
        const ev = { type: trend === 'up' ? 'CHOCH' : 'BOS', direction: 'bearish', index: i, time: c.timeLabel, level: activeLow.price,
          brokenSwingIndex: activeLow.index, close: c.close, initial: trend === null };
        res.events.push(ev); trend = 'down'; activeLow = null;
      }
      // sweeps: wick beyond a live swing point, close back on the original side
      for (let h = liveHighs.length - 1; h >= 0; h--) {
        const p = liveHighs[h];
        if (p.confirmedAt >= i) continue;
        if (c.high > p.price) {
          let reclaim = c.close <= p.price ? i : -1;
          if (reclaim < 0) { for (let j = i + 1; j < Math.min(candles.length, i + opt.sweepReclaimCandles); j++) { if (candles[j].close <= p.price) { reclaim = j; break; } } }
          if (reclaim >= 0) res.sweeps.push({ side: 'buy_side', implication: 'bearish', index: i, time: c.timeLabel, level: p.price, extreme: c.high, sweptSwingIndex: p.index, reclaimIndex: reclaim, equalLevel: !!eqLevels[p.index] });
          liveHighs.splice(h, 1);
        }
      }
      for (let h = liveLows.length - 1; h >= 0; h--) {
        const p = liveLows[h];
        if (p.confirmedAt >= i) continue;
        if (c.low < p.price) {
          let reclaim = c.close >= p.price ? i : -1;
          if (reclaim < 0) { for (let j = i + 1; j < Math.min(candles.length, i + opt.sweepReclaimCandles); j++) { if (candles[j].close >= p.price) { reclaim = j; break; } } }
          if (reclaim >= 0) res.sweeps.push({ side: 'sell_side', implication: 'bullish', index: i, time: c.timeLabel, level: p.price, extreme: c.low, sweptSwingIndex: p.index, reclaimIndex: reclaim, equalLevel: !!eqLevels[p.index] });
          liveLows.splice(h, 1);
        }
      }
    }
    res.trend = trend;
    res.lastEvent = res.events.length ? res.events[res.events.length - 1] : null;
    return res;
  }

  // ------------------------------------------------------------------- zones

  function zoneReactions(z, candles, opt) {
    const events = [];
    let side = null, lastIdx = -1e9, lastBreak = null;
    const r = { touches: 0, resistanceRejections: 0, supportRejections: 0, upBreaks: 0, downBreaks: 0, events: events, lastTouchIndex: null };
    candles.forEach(function (c, i) {
      const touches = c.low <= z.high && c.high >= z.low;
      if (touches) { r.touches++; r.lastTouchIndex = i; }
      if (touches && side === 'below' && c.close < z.low) {
        if (i - lastIdx >= opt.minBarsBetweenEvents) { events.push({ index: i, type: 'resistance_rejection' }); r.resistanceRejections++; lastIdx = i; }
      } else if (touches && side === 'above' && c.close > z.high) {
        if (i - lastIdx >= opt.minBarsBetweenEvents) { events.push({ index: i, type: 'support_rejection' }); r.supportRejections++; lastIdx = i; }
      }
      if (c.close > z.high) { if (side === 'below') { events.push({ index: i, type: 'up_break' }); r.upBreaks++; lastBreak = 'up'; } side = 'above'; }
      else if (c.close < z.low) { if (side === 'above') { events.push({ index: i, type: 'down_break' }); r.downBreaks++; lastBreak = 'down'; } side = 'below'; }
    });
    r.lastOutside = side;
    r.brokenUp = lastBreak === 'up';
    r.brokenDown = lastBreak === 'down';
    return r;
  }

  function labelZone(z, price, opt) {
    const labels = [], why = [];
    const r = z.reactions;
    const gammaSrc = z.sources.filter(function (s) { return s.kind === 'gamma'; });
    const paSrc = z.sources.filter(function (s) { return s.kind !== 'gamma'; });
    const rejections = r ? r.resistanceRejections + r.supportRejections : 0;
    const hasPA = paSrc.length > 0 || rejections > 0;
    z.role = price > z.high ? 'below' : (price < z.low ? 'above' : 'at_price');
    const resSide = z.role !== 'below', supSide = z.role !== 'above';
    if (r && r.resistanceRejections >= opt.confirmRejections && resSide && !r.brokenUp) {
      labels.push('confirmed_resistance');
      why.push('Confirmed resistance: ' + r.resistanceRejections + ' separate rejections from below in the candle data.');
    } else if (hasPA && resSide) {
      labels.push('candidate_resistance');
      why.push('Candidate resistance: ' + (paSrc.length ? 'a price-action level (' + paSrc.map(function (s) { return s.kind.replace('_', ' '); }).join(', ') + ')' : 'candle reaction') +
        ' with' + (r ? ' ' + (r.resistanceRejections) + ' rejection(s) from below' : 'out candle evidence') + '; not enough to call it confirmed.');
    }
    if (r && r.supportRejections >= opt.confirmRejections && supSide && !r.brokenDown) {
      labels.push('confirmed_support');
      why.push('Confirmed support: ' + r.supportRejections + ' separate rejections from above in the candle data.');
    } else if (hasPA && supSide) {
      labels.push('candidate_support');
      why.push('Candidate support: ' + (paSrc.length ? 'a price-action level (' + paSrc.map(function (s) { return s.kind.replace('_', ' '); }).join(', ') + ')' : 'candle reaction') +
        ' with' + (r ? ' ' + (r.supportRejections) + ' rejection(s) from above' : 'out candle evidence') + '; not enough to call it confirmed.');
      if (r && r.brokenUp && z.role === 'below') why.push('Former resistance that price has closed above; a retest that holds has not yet been counted.');
    }
    if (gammaSrc.some(function (s) { return s.tags.indexOf('gamma_magnet') !== -1; })) {
      labels.push('gamma_magnet');
      why.push('Gamma magnet: a large positive gamma concentration. A possible attraction/stabilization area, not automatically support or resistance.');
    }
    const posG = z.gammaTags.some(function (t) { return GAMMA_POS_TAGS.indexOf(t) !== -1; });
    const negG = z.gammaTags.some(function (t) { return GAMMA_NEG_TAGS.indexOf(t) !== -1; });
    if (posG && hasPA) {
      labels.push('potential_reversal_zone');
      why.push('Potential reversal zone: positive gamma coincides with a price-action level. Needs a rejection to mean anything.');
    }
    if (negG && hasPA && resSide && z.role === 'above' && labels.some(function (l) { return /resistance$/.test(l); })) {
      labels.push('potential_breakout_zone');
      why.push('Potential breakout zone: negative gamma sits on a resistance level, so a break could be faster than usual. It is not a breakout signal.');
    }
    if (negG && hasPA && supSide && z.role === 'below' && labels.some(function (l) { return /support$/.test(l); })) {
      labels.push('potential_breakdown_zone');
      why.push('Potential breakdown zone: negative gamma sits on a support level, so a break could be faster than usual. It is not a breakdown signal.');
    }
    const order = ['confirmed_support', 'confirmed_resistance', 'gamma_magnet', 'potential_reversal_zone', 'potential_breakout_zone',
      'potential_breakdown_zone', 'candidate_support', 'candidate_resistance'];
    z.labels = labels;
    z.primary = order.filter(function (l) { return labels.indexOf(l) !== -1; })[0] || null;
    z.explanation = why;
    z.evidence = r ? r.touches + ' touch(es); ' + r.resistanceRejections + ' rejection(s) from below, ' + r.supportRejections + ' from above; ' +
      r.upBreaks + ' close(s) through the top, ' + r.downBreaks + ' through the bottom.' : 'No candle data supplied: no price-action evidence.';
    return z;
  }

  /**
   * Build candidate support/resistance zones from gamma levels, swing points and equal highs/lows,
   * then measure price reactions from the candles.
   */
  function buildZones(input, options) {
    const opt = mergeOptions(options).options;
    const candles = input.candles || [];
    const price = input.price;
    const atr = input.atr || (candles.length ? currentATR(candles, opt.atrPeriod) : null);
    const half = opt.zoneHalfWidthUSD !== null ? opt.zoneHalfWidthUSD : (atr ? opt.zoneHalfWidthATR * atr : 2);
    const structure = input.structure || null;
    const sources = [];
    (input.gammaLevels || []).forEach(function (g) {
      if (g.xauLevel === null || g.xauLevel === undefined) return;
      const tags = g.tags || [];
      if (!tags.some(function (t) { return GAMMA_IMPORTANT.indexOf(t) !== -1 || t === 'flip_adjacent'; })) return;
      sources.push({ kind: 'gamma', price: g.xauLevel, tags: tags, gldStrike: g.strike, netGex: g.netGex });
    });
    if (structure) {
      ['high', 'low'].forEach(function (t) {
        structure.swings.filter(function (s) { return s.type === t; }).slice(-opt.maxSwingSources).forEach(function (s) {
          sources.push({ kind: 'swing_' + t, price: s.price, index: s.index, time: s.time });
        });
      });
      structure.equalHighs.forEach(function (g) { sources.push({ kind: 'equal_highs', price: g.level, indices: g.indices }); });
      structure.equalLows.forEach(function (g) { sources.push({ kind: 'equal_lows', price: g.level, indices: g.indices }); });
    }
    sources.sort(function (a, b) { return a.price - b.price; });
    const groups = [];
    sources.forEach(function (s) {
      const g = groups[groups.length - 1];
      if (g && s.price - g.max <= 2 * half) { g.sources.push(s); g.max = s.price; } else groups.push({ sources: [s], min: s.price, max: s.price });
    });
    const zones = [], gammaOnly = [];
    groups.forEach(function (g, k) {
      const tags = [];
      let net = 0, hasNet = false;
      g.sources.forEach(function (s) {
        if (s.kind === 'gamma') { (s.tags || []).forEach(function (t) { if (tags.indexOf(t) === -1) tags.push(t); }); if (s.netGex !== null && s.netGex !== undefined) { net += s.netGex; hasNet = true; } }
      });
      const z = { id: 'Z' + (k + 1), low: g.min - half, high: g.max + half, half: half, sources: g.sources, gammaTags: tags, gammaNet: hasNet ? net : null };
      z.mid = (z.low + z.high) / 2;
      z.reactions = candles.length ? zoneReactions(z, candles, opt) : null;
      labelZone(z, price, opt);
      (z.labels.length ? zones : gammaOnly).push(z);
    });
    return { zones: zones, gammaOnly: gammaOnly, zoneHalfWidth: half };
  }

  function sideOfPrice(z, price) { return price > z.high ? 'below' : (price < z.low ? 'above' : 'at_price'); }

  function nearestZone(zones, price, predicate, direction) {
    const list = zones.filter(function (z) {
      if (!predicate(z)) return false;
      return direction === 'below' ? z.mid <= price || z.low < price : z.mid >= price || z.high > price;
    });
    const dist = function (z) { return price > z.high ? price - z.high : (price < z.low ? z.low - price : 0); };
    const side = list.filter(function (z) { return direction === 'below' ? z.low <= price : z.high >= price; });
    side.sort(function (a, b) { return dist(a) - dist(b); });
    return side[0] || null;
  }

  // ---------------------------------------------------------------- outcomes

  function view(s, z) {
    return {
      s: s,
      H: function (c) { return s === 1 ? c.high : -c.low; },
      L: function (c) { return s === 1 ? c.low : -c.high; },
      C: function (c) { return s * c.close; },
      zl: s === 1 ? z.low : -z.high, zh: s === 1 ? z.high : -z.low,
      against: s === 1 ? 'bearish' : 'bullish', withDir: s === 1 ? 'bullish' : 'bearish'
    };
  }

  /** Where was price the last time a close was outside the zone before candle i? 'below' | 'beyond' | null (mirrored for s=-1). */
  function outsideBefore(candles, i, v) {
    for (let j = i - 1; j >= 0; j--) {
      const c = v.C(candles[j]);
      if (c > v.zh) return 'beyond';
      if (c < v.zl) return 'below';
    }
    return null;
  }

  function cond(id, text, met, detail) { return { id: id, text: text, met: met, detail: detail || null }; }

  function finishOutcome(id, z, conditions, status, extra) {
    const meta = OUTCOME_META[id];
    const o = { id: id, label: meta.label, direction: meta.direction, meaning: meta.meaning, status: status, conditions: conditions,
      evidence: conditions.filter(function (c) { return c.met === true; }).map(function (c) { return c.text + (c.detail ? ' (' + c.detail + ')' : ''); }),
      confirmationNeeded: conditions.filter(function (c) { return c.met !== true; }).map(function (c) { return c.text; }),
      zone: z ? { id: z.id, low: z.low, high: z.high, mid: z.mid, primary: z.primary } : null,
      conditional: true, disclaimer: DISCLAIMER };
    return Object.assign(o, extra || {});
  }

  function refsBeyond(X, from, dir, limit) {
    const list = X.references.filter(function (r) { return dir === 'up' ? r.price > from : r.price < from; });
    list.sort(function (a, b) { return dir === 'up' ? a.price - b.price : b.price - a.price; });
    return list.slice(0, limit || 3);
  }

  function evalRejection(z, s, X) {
    const v = view(s, z), cs = X.candles, n = cs.length, opt = X.opt;
    const start = Math.max(0, n - opt.outcomeLookback), tol = opt.approachATR * X.atr;
    const id = s === 1 ? 'resistance_rejection' : 'support_rejection';
    let last = -1;
    for (let i = n - 1; i >= start; i--) { if (v.H(cs[i]) >= v.zl - tol) { last = i; break; } }
    if (last < 0) return null;
    let t = last;
    while (t - 1 >= start && v.H(cs[t - 1]) >= v.zl - tol) t--;
    if (outsideBefore(cs, t, v) === 'beyond') return null;
    const c1 = true;
    let sustained = false;
    for (let i = t; i < n; i++) if (v.C(cs[i]) > v.zh) sustained = true;
    const c2 = !sustained && v.C(cs[n - 1]) < v.zl;
    const rej = X.rejections.filter(function (r) { return r.direction === v.against && r.index >= t && v.H(cs[r.index]) >= v.zl; });
    const c3 = rej.length > 0;
    const anchor = c3 ? rej[0].index : t;
    const disp = X.displacements.filter(function (d) { return d.direction === v.against && d.index > anchor && d.index <= anchor + opt.displacementWindow; });
    const c4 = disp.length > 0 || X.ltf === v.against;
    const ev = X.structure.events.filter(function (e) { return e.direction === v.against && e.index >= anchor; });
    const c5 = ev.length > 0 || X.structure.bias === v.against;
    const nm = s === 1 ? ['bearish', 'sells', 'below', 'above'] : ['bullish', 'buys', 'above', 'below'];
    const conditions = [
      cond('approach', 'Price approaches the ' + (s === 1 ? 'resistance' : 'support') + ' zone', c1, cs[t].timeLabel || 'candle ' + (t + 1)),
      cond('fails', 'Price fails to hold ' + (s === 1 ? 'above' : 'below') + ' the zone (no close through it, latest close back ' + nm[2] + ')', c2),
      cond('rejection_candle', 'A ' + nm[0] + ' rejection candle forms at the zone', c3, c3 ? (rej[0].time || 'candle ' + (rej[0].index + 1)) : null),
      cond('displacement', nm[0].charAt(0).toUpperCase() + nm[0].slice(1) + ' displacement follows, or lower-timeframe confirmation is entered', c4, disp.length ? (disp[0].time || 'candle ' + (disp[0].index + 1)) : (X.ltf === v.against ? 'lower-timeframe confirmation entered by user' : null)),
      cond('structure', 'Market structure supports ' + nm[0] + ' pressure (' + nm[0] + ' BOS/CHOCH after the touch, or ' + nm[0] + ' swing structure)', c5, ev.length ? ev[0].type + ' ' + ev[0].direction : (X.structure.bias === v.against ? 'swing structure' : null))
    ];
    const all = c1 && c2 && c3 && c4 && c5;
    const developing = c1 && c2 && (c3 || c4 || c5);
    if (!all && !developing) return null;
    let extreme = s === 1 ? -Infinity : Infinity;
    for (let i = t; i < n; i++) extreme = s === 1 ? Math.max(extreme, cs[i].high) : Math.min(extreme, cs[i].low);
    return finishOutcome(id, z, conditions, all ? 'conditions_met' : 'developing', {
      targets: refsBeyond(X, s === 1 ? z.low : z.high, s === 1 ? 'down' : 'up', 3),
      invalidation: { price: s === 1 ? z.high : z.low, rule: 'A close ' + (s === 1 ? 'above' : 'below') + ' this price invalidates the ' + nm[0] + ' rejection scenario.', extreme: extreme }
    });
  }

  function evalBreakout(z, s, X) {
    const v = view(s, z), cs = X.candles, n = cs.length, opt = X.opt;
    const start = Math.max(0, n - opt.outcomeLookback);
    const id = s === 1 ? 'bullish_breakout' : 'bearish_breakdown';
    let b = -1;
    for (let i = n - 1; i >= start; i--) { if (v.C(cs[i]) > v.zh && outsideBefore(cs, i, v) === 'below') { b = i; break; } }
    if (b < 0) return null;
    for (let i = b + 1; i < n; i++) if (v.C(cs[i]) < v.zl) return null; // broke back through: this is no longer a breakout
    const disp = X.displacements.filter(function (d) { return d.direction === v.withDir && d.index >= b && d.index <= b + 2; });
    const c2 = disp.length > 0;
    let r = -1, q = -1;
    for (let i = b + 1; i < Math.min(n, b + 1 + opt.retestWindow); i++) {
      if (r < 0 && v.L(cs[i]) <= v.zh) r = i;
      if (q < 0 && v.L(cs[i]) <= v.zh && v.C(cs[i]) > v.zh) q = i;
    }
    const nm = s === 1 ? ['bullish', 'resistance', 'support', 'above'] : ['bearish', 'support', 'resistance', 'below'];
    const conditions = [
      cond('close_through', 'Price closes ' + nm[3] + ' the ' + nm[1] + ' zone', true, cs[b].timeLabel || 'candle ' + (b + 1)),
      cond('displacement', 'Strong ' + nm[0] + ' displacement accompanies the break', c2, c2 ? (disp[0].time || 'candle ' + (disp[0].index + 1)) : null),
      cond('retest', 'Price retests the broken zone', r >= 0, r >= 0 ? (cs[r].timeLabel || 'candle ' + (r + 1)) : null),
      cond('holds', 'Former ' + nm[1] + ' acts as ' + nm[2] + ' (retest holds with a close back ' + nm[3] + ' the zone)', q >= 0, q >= 0 ? (cs[q].timeLabel || 'candle ' + (q + 1)) : null)
    ];
    const all = c2 && r >= 0 && q >= 0;
    const refs = refsBeyond(X, s === 1 ? z.high : z.low, s === 1 ? 'up' : 'down', 3);
    const nextGamma = X.gammaLevels.filter(function (g) { return s === 1 ? g.xauLevel > z.high : g.xauLevel < z.low; })
      .sort(function (a, b2) { return Math.abs(a.xauLevel - z.mid) - Math.abs(b2.xauLevel - z.mid); })[0] || null;
    return finishOutcome(id, z, conditions, all ? 'conditions_met' : 'developing', {
      brokenLevel: { low: z.low, high: z.high, mid: z.mid },
      retestArea: { low: z.low, high: z.high },
      nextGamma: nextGamma ? { gldStrike: nextGamma.strike, xauLevel: nextGamma.xauLevel, tags: nextGamma.tags } : null,
      targets: refs,
      invalidation: { price: s === 1 ? z.low : z.high, rule: 'A close back ' + (s === 1 ? 'below' : 'above') + ' this price invalidates the ' + nm[0] + ' continuation scenario.' }
    });
  }

  function evalFalseBreak(z, s, X) {
    const v = view(s, z), cs = X.candles, n = cs.length, opt = X.opt;
    const start = Math.max(0, n - opt.outcomeLookback);
    const id = s === 1 ? 'false_breakout' : 'false_breakdown';
    let e = -1;
    for (let i = n - 1; i >= start; i--) { if (v.H(cs[i]) > v.zh && outsideBefore(cs, i, v) === 'below') { e = i; break; } }
    if (e < 0) return null;
    let j = -1;
    for (let i = e; i <= Math.min(n - 1, e + opt.falseBreakWindow); i++) { if (v.C(cs[i]) < v.zl) { j = i; break; } }
    const lastC = v.C(cs[n - 1]);
    const nm = s === 1 ? ['bearish', 'above', 'below', 'Buyers'] : ['bullish', 'below', 'above', 'Sellers'];
    let extreme = s === 1 ? -Infinity : Infinity;
    for (let i = e; i < n; i++) extreme = s === 1 ? Math.max(extreme, cs[i].high) : Math.min(extreme, cs[i].low);
    let status, c3 = false;
    if (j >= 0) {
      let regained = false;
      for (let i = j + 1; i < n; i++) if (v.C(cs[i]) > v.zh) regained = true;
      c3 = !regained && lastC < v.zh;
      if (!c3) return null;
      status = 'conditions_met';
    } else {
      if (lastC > v.zh) return null;              // breakout is holding
      if (n - 1 - e > opt.falseBreakWindow) return null;
      status = 'developing';
    }
    const conditions = [
      cond('pierce', 'Price temporarily moves ' + nm[1] + ' the zone', true, cs[e].timeLabel || 'candle ' + (e + 1)),
      cond('return', 'Price returns ' + nm[2] + ' the zone (a close ' + nm[2] + ' its far edge)', j >= 0, j >= 0 ? (cs[j].timeLabel || 'candle ' + (j + 1)) : null),
      cond('fails', nm[3] + ' fail to maintain the move (no later close ' + nm[1] + ' the zone)', c3)
    ];
    return finishOutcome(id, z, conditions, status, {
      targets: refsBeyond(X, s === 1 ? z.low : z.high, s === 1 ? 'down' : 'up', 3),
      invalidation: { price: extreme, rule: 'A close back ' + nm[1] + ' the zone (beyond ' + Calc.formatPrice(s === 1 ? z.high : z.low) + ') cancels the ' + nm[0] + ' reversal scenario; the wick extreme was ' + Calc.formatPrice(extreme) + '.', extreme: extreme }
    });
  }

  function evalConsolidation(zones, X) {
    const cs = X.candles, n = cs.length, opt = X.opt, price = X.price;
    if (n < opt.rangeLookback) return null;
    const res = zones.filter(function (z) { return z.low > price - 1e-9 || (z.high >= price && z.role !== 'below'); })
      .filter(function (z) { return z.labels.some(function (l) { return /resistance$/.test(l); }); }).sort(function (a, b) { return a.mid - b.mid; })[0];
    const sup = zones.filter(function (z) { return z.high < price + 1e-9 || (z.low <= price && z.role !== 'above'); })
      .filter(function (z) { return z.labels.some(function (l) { return /support$/.test(l); }); }).sort(function (a, b) { return b.mid - a.mid; })[0];
    if (!res || !sup || res === sup) return null;
    const win = cs.slice(n - opt.rangeLookback);
    const inside = win.every(function (c) { return c.close <= res.high && c.close >= sup.low; });
    const span = res.mid - sup.mid;
    const net = Math.abs(win[win.length - 1].close - win[0].close);
    const c2 = net <= 0.5 * span;
    const from = n - opt.rangeLookback;
    const rejEvents = (res.reactions ? res.reactions.events.filter(function (e) { return e.type === 'resistance_rejection' && e.index >= from; }) : [])
      .concat(sup.reactions ? sup.reactions.events.filter(function (e) { return e.type === 'support_rejection' && e.index >= from; }) : []);
    const c3 = rejEvents.length >= 2;
    const conditions = [
      cond('between', 'Price remains between support and resistance (all closes in the last ' + opt.rangeLookback + ' candles)', inside),
      cond('no_breakout', 'No sustained directional move (net change is small relative to the range)', c2),
      cond('rejections', 'Repeated rejection at the range boundaries (at least 2 in the window)', c3, rejEvents.length + ' found')
    ];
    const all = inside && c2 && c3;
    if (!(inside && c2) || rejEvents.length < 1) return null; // a quiet market with no boundary interaction is not evidence of a range
    let hi = -Infinity, lo = Infinity;
    win.forEach(function (c) { hi = Math.max(hi, c.high); lo = Math.min(lo, c.low); });
    const mid = (hi + lo) / 2;
    const near = X.gammaLevels.filter(function (g) { return g.xauLevel >= lo - X.atr && g.xauLevel <= hi + X.atr; })
      .sort(function (a, b) { return Math.abs(a.xauLevel - mid) - Math.abs(b.xauLevel - mid); })
      .map(function (g) { return { gldStrike: g.strike, xauLevel: g.xauLevel, tags: g.tags }; });
    return finishOutcome('consolidation', null, conditions, all ? 'conditions_met' : 'developing', {
      zone: null,
      range: { high: hi, low: lo, midpoint: mid, resistanceZone: { id: res.id, low: res.low, high: res.high }, supportZone: { id: sup.id, low: sup.low, high: sup.high } },
      nearestGamma: near,
      invalidation: { price: null, rule: 'A close above ' + Calc.formatPrice(res.high) + ' or below ' + Calc.formatPrice(sup.low) + ' ends the range-bound scenario.' }
    });
  }

  function evalNegativeGamma(X) {
    const cs = X.candles, n = cs.length, opt = X.opt;
    const start = Math.max(0, n - opt.outcomeLookback), half = X.half;
    const out = [];
    X.gammaLevels.filter(function (g) { return (g.tags || []).some(function (t) { return GAMMA_NEG_TAGS.indexOf(t) !== -1; }); }).forEach(function (g) {
      const lo = g.xauLevel - half, hi = g.xauLevel + half;
      let a = -1, dir = null;
      for (let i = start; i < n && a < 0; i++) {
        if (cs[i].close < lo) { for (let j = i + 1; j < n; j++) { if (cs[j].close > hi) { a = i; dir = 'up'; break; } } }
        else if (cs[i].close > hi) { for (let j = i + 1; j < n; j++) { if (cs[j].close < lo) { a = i; dir = 'down'; break; } } }
      }
      if (a < 0) return;
      const want = dir === 'up' ? 'bullish' : 'bearish';
      const move = (cs[n - 1].close - cs[a].close) * (dir === 'up' ? 1 : -1);
      const disp = X.displacements.filter(function (d) { return d.direction === want && d.index >= a; });
      const c2 = disp.length > 0 || move >= opt.momentumATR * X.atr;
      const ev = X.structure.events.filter(function (e) { return e.direction === want && e.index >= a; });
      const c3 = ev.length > 0;
      if (!(c2 || c3)) return;
      const conditions = [
        cond('through', 'Price moves through a significant negative-gamma region (GLD strike ' + g.strike + ')', true, dir === 'up' ? 'upward' : 'downward'),
        cond('momentum', 'Directional momentum is present (displacement candle or a sustained move of at least ' + opt.momentumATR + ' ATR)', c2),
        cond('structure', 'Market structure confirms continuation (' + want + ' BOS/CHOCH after entering the region)', c3, ev.length ? ev[0].type : null)
      ];
      out.push(finishOutcome('negative_gamma_momentum', { id: 'G' + g.strike, low: lo, high: hi, mid: g.xauLevel, primary: 'major_negative' }, conditions,
        (c2 && c3) ? 'conditions_met' : 'developing', { movedDirection: dir, gldStrike: g.strike, notes: ['Negative gamma does not guarantee continuation.'],
          invalidation: { price: null, rule: 'A close back through the region against the move weakens this scenario.' } }));
    });
    return out;
  }

  function evalMagnet(X) {
    const cs = X.candles, n = cs.length, opt = X.opt;
    const out = [];
    if (n < 8) return out;
    X.gammaLevels.filter(function (g) { return (g.tags || []).indexOf('gamma_magnet') !== -1; }).forEach(function (g) {
      const lo = g.xauLevel - X.half, hi = g.xauLevel + X.half, last = cs[n - 1].close;
      const dNow = Math.abs(last - g.xauLevel), dBefore = Math.abs(cs[n - 6].close - g.xauLevel);
      const c1 = dNow <= opt.magnetApproachATR * X.atr && dNow < dBefore;
      if (!c1) return;
      const body = function (c) { return Math.abs(c.close - c.open); };
      const b1 = (body(cs[n - 1]) + body(cs[n - 2]) + body(cs[n - 3])) / 3, b0 = (body(cs[n - 4]) + body(cs[n - 5]) + body(cs[n - 6])) / 3;
      const slowing = b0 > 0 && b1 < opt.magnetSlowRatio * b0;
      let touches = 0;
      for (let i = Math.max(0, n - 10); i < n; i++) if (cs[i].low <= hi && cs[i].high >= lo) touches++;
      const c2 = slowing || touches >= 2;
      const conditions = [
        cond('approach', 'Price approaches a significant positive gamma concentration (GLD strike ' + g.strike + ') and is closer than 5 candles ago', true, 'distance ' + Calc.formatPrice(dNow)),
        cond('slowing', 'Momentum slows (smaller recent bodies) or price interacts with the level repeatedly (2+ touches in 10 candles)', c2, slowing ? 'momentum slowing' : (touches >= 2 ? touches + ' touches' : null))
      ];
      out.push(finishOutcome('gamma_magnet_approach', { id: 'M' + g.strike, low: lo, high: hi, mid: g.xauLevel, primary: 'gamma_magnet' }, conditions,
        c2 ? 'conditions_met' : 'developing', { generatesReversalSignal: false, gldStrike: g.strike,
          notes: ['This is an attraction/stabilization area, not a reversal signal.'] }));
    });
    return out;
  }

  function buildReferences(zones, gammaLevels) {
    const refs = zones.map(function (z) { return { price: z.mid, kind: 'zone', id: z.id, label: z.primary }; });
    gammaLevels.forEach(function (g) {
      if (!(g.tags || []).some(function (t) { return GAMMA_IMPORTANT.indexOf(t) !== -1; })) return;
      if (zones.some(function (z) { return g.xauLevel >= z.low && g.xauLevel <= z.high; })) return;
      refs.push({ price: g.xauLevel, kind: 'gamma', gldStrike: g.strike, label: g.classification });
    });
    return refs.sort(function (a, b) { return a.price - b.price; });
  }

  /**
   * Evaluate the nine conditional outcomes. Returns only outcomes with some supporting evidence.
   */
  function evaluateOutcomes(input, options) {
    const opt = mergeOptions(options).options;
    const candles = input.candles || [];
    const out = { outcomes: [], warnings: [], disclaimer: DISCLAIMER };
    if (candles.length < 5) { out.warnings.push('Not enough candles to evaluate price-action outcomes.'); return out; }
    const atrB = atrBeforeSeries(candles, opt.atrPeriod);
    const atr = input.atr || currentATR(candles, opt.atrPeriod);
    const price = input.price !== undefined && input.price !== null ? input.price : candles[candles.length - 1].close;
    const zones = (input.zones || []).slice();
    const gammaLevels = (input.gammaLevels || []).filter(function (g) { return g.xauLevel !== null && g.xauLevel !== undefined; });
    const X = {
      candles: candles, opt: opt, atr: atr, price: price, structure: input.structure,
      rejections: input.rejections || detectRejections(candles, atrB, opt),
      displacements: input.displacements || detectDisplacements(candles, atrB, opt),
      references: buildReferences(zones, gammaLevels), gammaLevels: gammaLevels,
      ltf: input.lowerTimeframeConfirmation || null,
      half: input.zoneHalfWidth || (opt.zoneHalfWidthUSD !== null ? opt.zoneHalfWidthUSD : opt.zoneHalfWidthATR * atr)
    };
    const dist = function (z) { return price > z.high ? price - z.high : (price < z.low ? z.low - price : 0); };
    const list = zones.sort(function (a, b) { return dist(a) - dist(b); }).slice(0, opt.maxZonesForOutcomes);
    [1, -1].forEach(function (s) {
      list.forEach(function (z) {
        [evalRejection, evalBreakout, evalFalseBreak].forEach(function (fn) {
          const o = fn(z, s, X);
          if (o) out.outcomes.push(o);
        });
      });
    });
    const cons = evalConsolidation(zones, X);
    if (cons) out.outcomes.push(cons);
    evalNegativeGamma(X).forEach(function (o) { out.outcomes.push(o); });
    evalMagnet(X).forEach(function (o) { out.outcomes.push(o); });
    out.outcomes.forEach(function (o) {
      const z = o.zone;
      const d = o.range ? 0 : (z ? (price > z.high ? price - z.high : (price < z.low ? z.low - price : 0)) : null);
      o.distanceToPrice = d;
      o.distanceATR = d === null ? null : d / atr;
    });
    const rank = { conditions_met: 0, developing: 1 };
    out.outcomes.sort(function (a, b) {
      return (rank[a.status] - rank[b.status]) || ((a.distanceToPrice || 0) - (b.distanceToPrice || 0));
    });
    return out;
  }

  // -------------------------------------------------------------------- bias

  const BULL_OUTCOMES = ['support_rejection', 'bullish_breakout', 'false_breakdown'];
  const BEAR_OUTCOMES = ['resistance_rejection', 'bearish_breakdown', 'false_breakout'];
  const WEIGHTS = { structure: 1, room: 0.5, momentum: 0.75, confirmation: 1.25, htf: 0.75 };
  const MAX_SCORE = 2 * (WEIGHTS.structure + WEIGHTS.momentum + WEIGHTS.confirmation) + WEIGHTS.room + WEIGHTS.htf;

  /**
   * Classify market bias from several independent inputs. Gamma contributes volatility context and reference
   * levels, never direction. May return NO_TRADE.
   */
  function classifyBias(m, options) {
    const opt = mergeOptions(options).options;
    const reasons = [], missing = [];
    const res = { bias: 'insufficient_information', directionalBias: null, score: 0, maxScore: MAX_SCORE, stance: 'NO_TRADE', reasons: reasons,
      volatility: { flagged: false, reasons: [] }, missingInformation: missing, whyNoTrade: [], conditionsBeforeTrade: [], disclaimer: DISCLAIMER };
    const candles = m.candles || [];
    if (!candles.length) missing.push('No candle data: market structure, momentum and price-action confirmation cannot be assessed.');
    else if (candles.length < opt.minCandles) missing.push('Only ' + candles.length + ' candles supplied; at least ' + opt.minCandles + ' are needed for a reliable read.');
    if (m.price === null || m.price === undefined) missing.push('No current price.');
    if (!m.gamma) missing.push('No gamma data: volatility context from options positioning is unavailable.');
    if (!m.htfContext) missing.push('Higher-timeframe context was not entered.');
    if (!candles.length || candles.length < opt.minCandles || m.price === null || m.price === undefined) {
      res.whyNoTrade.push('Insufficient information for a bias.');
      res.conditionsBeforeTrade.push('Supply at least ' + opt.minCandles + ' candles for the chosen timeframe and a current price.');
      return res;
    }
    const atr = m.atr, n = candles.length;
    let score = 0;
    const add = function (factor, raw, weight, text) {
      reasons.push({ factor: factor, score: raw, weight: weight, contribution: raw * weight, text: text });
      score += raw * weight;
    };

    // 1 gamma: context only
    if (m.gamma && m.gamma.stats) {
      const reg = m.gamma.regime;
      add('Gamma positioning', 0, 0, reg.text + ' Gamma is used for volatility context and reference levels only; it adds nothing to the directional score.');
    } else add('Gamma positioning', 0, 0, 'No usable gamma data. Directional analysis relies on price action alone.');

    // 2 structure
    const st = m.structure;
    let sScore = 0, sText;
    const le = st.lastEvent;
    if (st.bias === 'bullish' && le && le.direction === 'bullish') { sScore = 2; sText = 'Higher highs and higher lows, with the latest ' + le.type + ' to the upside.'; }
    else if (st.bias === 'bearish' && le && le.direction === 'bearish') { sScore = -2; sText = 'Lower highs and lower lows, with the latest ' + le.type + ' to the downside.'; }
    else if (st.bias === 'bullish') { sScore = 1; sText = 'Swing structure is bullish (HH + HL) but the latest structure break does not confirm it.'; }
    else if (st.bias === 'bearish') { sScore = -1; sText = 'Swing structure is bearish (LH + LL) but the latest structure break does not confirm it.'; }
    else if (le) { sScore = le.direction === 'bullish' ? 1 : -1; sText = 'Swing structure is mixed; the latest event was a ' + le.direction + ' ' + le.type + '.'; if (le.type === 'CHOCH') sText += ' A change of character can precede a trend change but needs follow-through.'; }
    else sText = 'No clear structure: swing sequence is mixed or too short.';
    add('Market structure', sScore, WEIGHTS.structure, sText);

    // 3 room between support and resistance
    const ns = m.nearestSupport, nr = m.nearestResistance;
    let rScore = 0, rText;
    if (ns && nr) {
      const dS = Math.max(0, m.price - ns.high) / atr, dR = Math.max(0, nr.low - m.price) / atr;
      if (dS <= 1 && dR >= 3) { rScore = 1; rText = 'Price is within ' + dS.toFixed(1) + ' ATR of support with ' + dR.toFixed(1) + ' ATR of room to resistance.'; }
      else if (dR <= 1 && dS >= 3) { rScore = -1; rText = 'Price is within ' + dR.toFixed(1) + ' ATR of resistance with ' + dS.toFixed(1) + ' ATR of room to support.'; }
      else rText = 'Price is not clearly closer to one boundary (support ' + dS.toFixed(1) + ' ATR away, resistance ' + dR.toFixed(1) + ' ATR away).';
    } else rText = 'Nearest ' + (!ns && !nr ? 'support and resistance are' : (!ns ? 'support is' : 'resistance is')) + ' unknown, so room to move cannot be judged.';
    add('Support / resistance', rScore, WEIGHTS.room, rText);

    // 4 momentum
    const L = Math.min(opt.momentumLookback, n - 1);
    const net = (candles[n - 1].close - candles[n - 1 - L].close) / atr;
    let mScore = 0;
    if (net >= 3) mScore = 2; else if (net >= 1.5) mScore = 1; else if (net <= -3) mScore = -2; else if (net <= -1.5) mScore = -1;
    add('Momentum', mScore, WEIGHTS.momentum, 'Net move over the last ' + L + ' candles is ' + (net >= 0 ? '+' : '') + net.toFixed(1) + ' ATR.');

    // 5 breakout / rejection confirmation (only outcomes close to price)
    const near = (m.outcomes || []).filter(function (o) { return o.distanceATR !== null && o.distanceATR <= opt.proximityATR; });
    const pts = function (o) { return o.status === 'conditions_met' ? 2 : 1; };
    const bull = near.filter(function (o) { return BULL_OUTCOMES.indexOf(o.id) !== -1; });
    const bear = near.filter(function (o) { return BEAR_OUTCOMES.indexOf(o.id) !== -1; });
    const bullBest = bull.reduce(function (b, o) { return Math.max(b, pts(o)); }, 0);
    const bearBest = bear.reduce(function (b, o) { return Math.max(b, pts(o)); }, 0);
    const cScore = bullBest - bearBest;
    const names = function (list) { return list.map(function (o) { return o.label + ' (' + o.status.replace('_', ' ') + ')'; }).join('; '); };
    add('Breakout / rejection confirmation', cScore, WEIGHTS.confirmation,
      (bull.length ? 'Bullish: ' + names(bull) + '. ' : '') + (bear.length ? 'Bearish: ' + names(bear) + '. ' : '') +
      (!bull.length && !bear.length ? 'No rejection, breakout or false-break evidence near the current price.' : ''));

    // 6 higher timeframe
    const htf = m.htfContext;
    const hScore = htf === 'bullish' ? 1 : (htf === 'bearish' ? -1 : 0);
    add('Higher-timeframe context', hScore, WEIGHTS.htf, htf ? 'You entered a ' + htf + ' higher-timeframe context.' : 'Not entered; counted as neutral.');

    // volatility flags
    const vf = res.volatility;
    if (m.gamma && m.gamma.regime && m.gamma.regime.sign === 'negative' && m.gamma.nearby && m.gamma.nearby.dominantSign === 'negative') {
      vf.flagged = true; vf.reasons.push('Net GEX is negative overall and negative strikes dominate the area around price; if the provider\'s dealer model is right, moves can be amplified.');
    }
    const tr = trueRanges(candles), k5 = Math.min(5, tr.length);
    let s5 = 0; for (let i = tr.length - k5; i < tr.length; i++) s5 += tr[i];
    const ratio = (s5 / k5) / (currentATR(candles.slice(0, Math.max(1, n - k5)), opt.atrPeriod) || atr);
    if (ratio >= opt.volatilityExpansionRatio) { vf.flagged = true; vf.reasons.push('Recent ranges are ' + ratio.toFixed(1) + 'x the earlier average (range expansion).'); }
    if ((m.outcomes || []).some(function (o) { return o.id === 'negative_gamma_momentum' && o.status === 'conditions_met'; })) {
      vf.flagged = true; vf.reasons.push('Price is moving through a negative-gamma region with momentum and structure confirmation.');
    }

    res.score = score;
    let dir;
    if (score >= 4) dir = 'strong_bullish'; else if (score >= 2) dir = 'bullish'; else if (score <= -4) dir = 'strong_bearish'; else if (score <= -2) dir = 'bearish'; else dir = 'neutral';
    res.directionalBias = dir;
    res.bias = vf.flagged ? 'high_volatility_risk' : dir;

    // stance: NO TRADE unless aligned confirmation exists
    const long = score >= 2, short = score <= -2;
    const aligned = long ? bull.some(function (o) { return o.status === 'conditions_met'; }) : (short ? bear.some(function (o) { return o.status === 'conditions_met'; }) : false);
    const htfOpposes = (long && htf === 'bearish') || (short && htf === 'bullish');
    if (!(long || short)) res.whyNoTrade.push('The combined evidence is not directional enough (score ' + score.toFixed(2) + ' of ±' + MAX_SCORE.toFixed(2) + ').');
    if ((long || short) && !aligned) res.whyNoTrade.push('No ' + (long ? 'bullish' : 'bearish') + ' rejection/breakout scenario has all of its conditions met yet.');
    if (htfOpposes) res.whyNoTrade.push('Your higher-timeframe context points the other way.');
    if (!res.whyNoTrade.length) res.stance = long ? 'LONG_CONDITIONAL' : 'SHORT_CONDITIONAL';
    if (res.stance === 'NO_TRADE') {
      if (long || short) res.conditionsBeforeTrade.push('Wait for a ' + (long ? 'bullish' : 'bearish') + ' scenario (support/resistance rejection, breakout with retest, or false break) to meet all of its listed conditions.');
      else res.conditionsBeforeTrade.push('Wait for structure, momentum and a price-action scenario to point the same way.');
      if (htfOpposes) res.conditionsBeforeTrade.push('Resolve the conflict with the higher-timeframe context.');
      if (vf.flagged) res.conditionsBeforeTrade.push('Volatility risk is flagged: expect wider swings and re-check position size.');
    } else {
      res.conditionsBeforeTrade.push('Entry, stop and size must still come from your own plan and risk rules. Invalidation levels are listed on the aligned scenario.');
      if (vf.flagged) res.conditionsBeforeTrade.push('Volatility risk is flagged: expect wider swings.');
    }
    return res;
  }

  // ------------------------------------------------------------ trading map

  function pickGamma(list) {
    return (list || []).map(function (s) { return { gldStrike: s.strike, xauLevel: s.xauLevel, netGex: s.netGex, distance: s.distance, side: s.side, classification: s.classification }; });
  }

  /** Data for the XAUUSD trading map (Module 9). Everything is derived from the inputs; nothing is invented. */
  function buildTradingMap(price, zones, gamma) {
    const map = { currentPrice: price, nearestSupport: null, nearestResistance: null, majorPositiveGamma: [], majorNegativeGamma: [], gammaMagnets: [],
      reversalZones: [], breakoutZones: [], breakdownZones: [], upsideReferences: [], downsideReferences: [], nextUpsideReference: null, nextDownsideReference: null };
    const has = function (z, re) { return z.labels.some(function (l) { return re.test(l); }); };
    map.nearestSupport = nearestZone(zones, price, function (z) { return has(z, /support$/); }, 'below');
    map.nearestResistance = nearestZone(zones, price, function (z) { return has(z, /resistance$/); }, 'above');
    if (gamma && gamma.strikes) {
      const byDist = function (a, b) { return Math.abs(a.distance) - Math.abs(b.distance); };
      map.majorPositiveGamma = pickGamma((gamma.majorPositive || []).slice().sort(byDist));
      map.majorNegativeGamma = pickGamma((gamma.majorNegative || []).slice().sort(byDist));
      map.gammaMagnets = pickGamma((gamma.magnets || []).slice().sort(byDist));
    }
    map.reversalZones = zones.filter(function (z) { return z.labels.indexOf('potential_reversal_zone') !== -1; });
    map.breakoutZones = zones.filter(function (z) { return z.labels.indexOf('potential_breakout_zone') !== -1; });
    map.breakdownZones = zones.filter(function (z) { return z.labels.indexOf('potential_breakdown_zone') !== -1; });
    const gl = gamma && gamma.strikes ? gamma.strikes.filter(function (g) { return g.xauLevel !== null && (g.tags || []).some(function (t) { return GAMMA_IMPORTANT.indexOf(t) !== -1; }); }) : [];
    const refs = buildReferences(zones, gl);
    map.upsideReferences = refs.filter(function (r) { return r.price > price; });
    map.downsideReferences = refs.filter(function (r) { return r.price < price; }).reverse();
    const upFrom = map.nearestResistance ? map.nearestResistance.high : price;
    const dnFrom = map.nearestSupport ? map.nearestSupport.low : price;
    map.nextUpsideReference = map.upsideReferences.filter(function (r) { return r.price > upFrom; })[0] || null;
    map.nextDownsideReference = map.downsideReferences.filter(function (r) { return r.price < dnFrom; })[0] || null;
    return map;
  }

  // ------------------------------------------------------------- orchestrator

  /**
   * Run the whole market analysis on validated candles.
   * @param {Array} candles output of parseCandles().candles
   * @param {{price?:number, gamma?:object, htfContext?:'bullish'|'bearish'|'neutral', lowerTimeframeConfirmation?:'bullish'|'bearish', timeframe?:string}} ctx
   */
  function analyzeMarket(candles, ctx, options) {
    const c = ctx || {};
    const m = mergeOptions(options);
    const opt = m.options;
    const out = { ok: m.errors.length === 0, errors: m.errors.slice(), warnings: [], timeframe: c.timeframe || '15m' };
    if (!out.ok) return out;
    if (!Array.isArray(candles)) { out.ok = false; out.errors.push('Candles must be a list.'); return out; }
    if (c.htfContext && ['bullish', 'bearish', 'neutral'].indexOf(c.htfContext) === -1) { out.ok = false; out.errors.push('htfContext must be bullish, bearish or neutral.'); return out; }
    let price = null;
    if (c.price !== undefined && c.price !== null && c.price !== '') {
      const v = Calc.validatePrice(c.price, 'Current price');
      if (!v.ok) { out.ok = false; out.errors.push(v.error); return out; }
      price = v.value;
    } else if (candles.length) price = candles[candles.length - 1].close;

    const atrB = atrBeforeSeries(candles, opt.atrPeriod);
    const atr = currentATR(candles, opt.atrPeriod);
    out.candleCount = candles.length; out.atr = atr; out.price = price;
    if (!candles.length) out.warnings.push('No candle data: structure, price-action levels, scenarios and confirmation are unavailable. Nothing has been assumed.');
    else if (candles.length < opt.minCandles) out.warnings.push('Only ' + candles.length + ' candles supplied; results are less reliable below ' + opt.minCandles + '.');

    out.structure = candles.length ? analyzeStructure(candles, opt, atrB) : { swings: [], events: [], sweeps: [], equalHighs: [], equalLows: [], trend: null, bias: 'insufficient', lastEvent: null, definitions: PATTERN_DEFINITIONS };
    out.displacements = candles.length ? detectDisplacements(candles, atrB, opt) : [];
    out.rejections = candles.length ? detectRejections(candles, atrB, opt) : [];
    out.fvgs = candles.length ? detectFVGs(candles, atrB, opt) : [];

    const gamma = c.gamma && c.gamma.ok !== false ? c.gamma : null;
    const gammaLevels = gamma && gamma.strikes ? gamma.strikes.filter(function (s) { return s.xauLevel !== null && s.xauLevel !== undefined; }) : [];
    if (price !== null) {
      const z = buildZones({ price: price, candles: candles, atr: atr, structure: candles.length ? out.structure : null, gammaLevels: gammaLevels }, opt);
      out.zones = z.zones; out.gammaOnlyLevels = z.gammaOnly; out.zoneHalfWidth = z.zoneHalfWidth;
      out.tradingMap = buildTradingMap(price, out.zones, gamma);
      const oc = evaluateOutcomes({ candles: candles, zones: out.zones, structure: out.structure, gammaLevels: gammaLevels, price: price, atr: atr,
        rejections: out.rejections, displacements: out.displacements, zoneHalfWidth: z.zoneHalfWidth, lowerTimeframeConfirmation: c.lowerTimeframeConfirmation }, opt);
      out.outcomes = oc.outcomes; out.warnings = out.warnings.concat(oc.warnings);
    } else { out.zones = []; out.gammaOnlyLevels = []; out.outcomes = []; out.tradingMap = null; }
    out.bias = classifyBias({ candles: candles, price: price, atr: atr, structure: out.structure, gamma: gamma, htfContext: c.htfContext || null, outcomes: out.outcomes,
      nearestSupport: out.tradingMap ? out.tradingMap.nearestSupport : null, nearestResistance: out.tradingMap ? out.tradingMap.nearestResistance : null }, opt);
    out.disclaimer = DISCLAIMER;
    return out;
  }

  return {
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    PATTERN_DEFINITIONS: PATTERN_DEFINITIONS,
    OUTCOME_META: OUTCOME_META,
    DISCLAIMER: DISCLAIMER,
    parseCandles: parseCandles,
    parseCandleCsv: parseCandleCsv,
    trueRanges: trueRanges,
    atrBeforeSeries: atrBeforeSeries,
    currentATR: currentATR,
    detectDisplacements: detectDisplacements,
    detectRejections: detectRejections,
    detectFVGs: detectFVGs,
    findSwings: findSwings,
    analyzeStructure: analyzeStructure,
    buildZones: buildZones,
    zoneReactions: zoneReactions,
    labelZone: labelZone,
    evaluateOutcomes: evaluateOutcomes,
    classifyBias: classifyBias,
    buildTradingMap: buildTradingMap,
    analyzeMarket: analyzeMarket
  };
});
