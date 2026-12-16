/*!
 * GOLD GAMMA INTELLIGENCE (GGI) - gamma-engine.js
 * Stage 2: GEX parsing/validation, expiry handling, concentration classification,
 * clusters, magnets, potential gamma flip, XAUUSD conversion of gamma levels.
 *
 * Depends on calculations.js. Pure functions: no DOM, storage, network or system clock
 * (pass `asOf` as an ISO date so results are reproducible).
 *
 * WHAT THIS MODULE DOES NOT DO
 *  - It never treats open interest as gamma exposure.
 *  - It never applies a sign convention to raw data. Net GEX = Call GEX + Put GEX, using
 *    the signed values the data provider supplies.
 *  - It never says positive GEX is bullish or negative GEX is bearish.
 *  - "Dealer positioning" is only as good as the provider's own model; see DEALER_MODEL_NOTE.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./calculations.js'));
  } else {
    root.GGI = root.GGI || {};
    root.GGI.Gamma = factory(root.GGI.Calc);
  }
})(typeof self !== 'undefined' ? self : this, function (Calc) {
  'use strict';

  // ------------------------------------------------------------- constants

  const DEALER_MODEL_NOTE =
    'Net GEX here is the sum of the signed call and put GEX supplied by your data provider. ' +
    'Whether that equals real dealer positioning depends on the provider\'s own assumptions ' +
    '(for example, which side of each trade dealers are assumed to hold). This tool does not ' +
    'verify those assumptions. Raw options data and estimated dealer exposure are not the same thing.';

  const OPEN_INTEREST_NOTICE =
    'Open interest is not gamma exposure. A proper GEX estimate needs: (1) option gamma for each contract, ' +
    '(2) the contract multiplier (normally 100 shares), (3) the underlying price, (4) open interest or position data, ' +
    'and (5) an explicitly stated dealer-position assumption (e.g. dealers long calls / short puts). ' +
    'Supply signed Call GEX / Put GEX (or Net GEX) from a provider, or compute GEX elsewhere with a model you can state.';

  const DEFAULT_OPTIONS = {
    significanceThreshold: 0.5,  // fraction of the largest |net GEX| needed to be "major"
    magnetThreshold: 0.75,       // a major positive strike must also reach this fraction to be a "magnet"
    clusterThreshold: 0.3,       // fraction of the largest |net GEX| for a strike to join a cluster
    clusterMaxGap: 2,            // max GLD strike gap (in $) between neighbouring cluster strikes
    minClusterSize: 2,           // strikes needed to call something a cluster
    nearbyDistanceUSD: 15,       // "nearby" = within this many XAUUSD dollars of the current price
    flipMinFraction: 0.05,       // ignore strikes below this fraction of max |net| when looking for a sign change
    minStrikesForFlip: 5,        // minimum strikes with data before a flip level is reported
    thresholdScope: 'global',    // 'global' = relative to the largest |net|; 'perSide' = each sign vs its own maximum
    includeExpired: false,
    netMismatchTolerance: 0.01   // relative tolerance when a supplied Net GEX differs from Call + Put
  };

  const INTERPRETATIONS = {
    major_positive: {
      title: 'Major positive gamma concentration',
      summary: 'If dealer exposure is accurately estimated, positive gamma is associated with hedging that tends to dampen price movement and encourage mean reversion.',
      implications: ['Reduced volatility', 'Price stabilization', 'Potential price magnet', 'Range-bound conditions', 'Possible support or resistance reactions'],
      caution: 'Positive GEX is not automatically bullish, and it is not automatically support or resistance. Price-action evidence is required.'
    },
    major_negative: {
      title: 'Major negative gamma concentration',
      summary: 'If dealer exposure is accurately estimated, negative gamma is associated with hedging that tends to amplify price movement.',
      implications: ['Increased volatility', 'Stronger directional movement', 'Potential breakout acceleration', 'Potential breakdown acceleration', 'Less stable price action'],
      caution: 'Negative GEX is not automatically bearish, and it is not automatically a breakout level. It does not guarantee continuation.'
    },
    gamma_magnet: {
      title: 'Gamma magnet',
      summary: 'A large positive concentration that may attract price or slow it down through hedging activity.',
      implications: ['Potential attraction or stabilization area', 'Slowing momentum or repeated interaction may occur nearby'],
      caution: 'A magnet is not a reversal signal. Price can pass straight through it.'
    },
    gamma_cluster_positive: {
      title: 'Positive gamma cluster',
      summary: 'Several neighbouring strikes with significant positive net GEX, forming a zone rather than a single line.',
      implications: ['Possible stabilization zone', 'Reactions may occur anywhere inside the zone'],
      caution: 'A cluster is not automatically support or resistance. Treat it as an area to watch for price-action evidence.'
    },
    gamma_cluster_negative: {
      title: 'Negative gamma cluster',
      summary: 'Several neighbouring strikes with significant negative net GEX, forming a zone rather than a single line.',
      implications: ['Possible volatility-expansion zone', 'Price may move faster through the zone'],
      caution: 'A cluster is not automatically a breakout or breakdown level. Confirmation from price action is required.'
    },
    gamma_flip_zone: {
      title: 'Potential gamma flip zone',
      summary: 'A region where net GEX across strikes changes sign. In theory, hedging behaviour may differ on either side of it.',
      implications: ['Possible change in volatility character around the zone'],
      caution: 'This is a simplified, strike-by-strike sign change, not a full dealer-gamma profile. Treat it as a rough reference only.'
    },
    minor: {
      title: 'Minor gamma level',
      summary: 'Net GEX is small relative to the largest concentrations at the current threshold.',
      implications: [],
      caution: 'Not treated as an important level.'
    },
    incomplete: {
      title: 'Incomplete data',
      summary: 'Net GEX could not be determined for this strike (call/put GEX missing and no net value supplied).',
      implications: [],
      caution: 'Excluded from gamma statistics.'
    }
  };

  const IMPORTANT_TAGS = ['major_positive', 'major_negative', 'cluster_positive', 'cluster_negative', 'gamma_magnet'];

  // ---------------------------------------------------------------- helpers

  function parseOptionalNumber(v) {
    if (v === undefined || v === null) return { state: 'missing' };
    if (typeof v === 'string' && v.trim() === '') return { state: 'missing' };
    const n = Calc.toNumber(v);
    if (!Number.isFinite(n)) return { state: 'invalid' };
    return { state: 'ok', value: n };
  }

  /** Strict YYYY-MM-DD calendar check (rejects 2026-02-30). */
  function isValidISODate(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  /** Format a Date as YYYY-MM-DD in local time (for the UI to pass as `asOf`). */
  function toISODate(date) {
    const p = function (n) { return (n < 10 ? '0' : '') + n; };
    return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate());
  }

  /** An option expiring today is not expired. ISO strings compare correctly as text. */
  function isExpired(expiration, asOf) {
    return !!expiration && isValidISODate(asOf) && expiration < asOf;
  }

  function mergeOptions(userOptions) {
    const o = Object.assign({}, DEFAULT_OPTIONS, userOptions || {});
    const errors = [];
    ['significanceThreshold', 'magnetThreshold', 'clusterThreshold', 'flipMinFraction'].forEach(function (k) {
      if (!(typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] >= 0 && o[k] <= 1)) {
        errors.push('Option ' + k + ' must be a number between 0 and 1.');
      }
    });
    ['clusterMaxGap', 'nearbyDistanceUSD'].forEach(function (k) {
      if (!(typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] > 0)) errors.push('Option ' + k + ' must be a number greater than 0.');
    });
    if (!(Number.isInteger(o.minClusterSize) && o.minClusterSize >= 2)) errors.push('Option minClusterSize must be a whole number of at least 2.');
    if (!(Number.isInteger(o.minStrikesForFlip) && o.minStrikesForFlip >= 2)) errors.push('Option minStrikesForFlip must be a whole number of at least 2.');
    if (o.thresholdScope !== 'global' && o.thresholdScope !== 'perSide') errors.push('Option thresholdScope must be "global" or "perSide".');
    return { options: o, errors: errors };
  }

  // ------------------------------------------------------ row parsing / table

  /**
   * Validate and normalise one options-data row.
   * Missing values are kept as null (NOT zero). Zero is a real, valid GEX value.
   * Net GEX = Call GEX + Put GEX when both are supplied (signed provider data).
   */
  function parseGexRow(raw, options) {
    const opt = Object.assign({}, DEFAULT_OPTIONS, options || {});
    const errors = [], warnings = [];
    if (!raw || typeof raw !== 'object') return { ok: false, row: null, errors: ['Row is empty or malformed.'], warnings: warnings };

    const strikeV = Calc.validatePrice(raw.strike, 'Strike');
    if (!strikeV.ok) errors.push(strikeV.error);

    let expiration = null;
    if (raw.expiration !== undefined && raw.expiration !== null && String(raw.expiration).trim() !== '') {
      const e = String(raw.expiration).trim();
      if (isValidISODate(e)) expiration = e;
      else errors.push('Expiration "' + e + '" is not a valid date (use YYYY-MM-DD).');
    }

    const c = parseOptionalNumber(raw.callGex), p = parseOptionalNumber(raw.putGex), n = parseOptionalNumber(raw.netGex);
    if (c.state === 'invalid') errors.push('Call GEX is not a valid number.');
    if (p.state === 'invalid') errors.push('Put GEX is not a valid number.');
    if (n.state === 'invalid') errors.push('Net GEX is not a valid number.');
    if (errors.length) return { ok: false, row: null, errors: errors, warnings: warnings };

    const callGex = c.state === 'ok' ? c.value : null;
    const putGex = p.state === 'ok' ? p.value : null;
    const suppliedNet = n.state === 'ok' ? n.value : null;

    let netGex = null, netSource = 'none';
    if (callGex !== null && putGex !== null) {
      netGex = callGex + putGex;
      netSource = 'calculated';
      if (suppliedNet !== null) {
        const scale = Math.max(Math.abs(netGex), Math.abs(suppliedNet));
        if (Math.abs(suppliedNet - netGex) > Math.max(1e-9, opt.netMismatchTolerance * scale)) {
          warnings.push('Supplied Net GEX (' + suppliedNet + ') differs from Call + Put (' + netGex + '). The calculated value is used.');
        }
      }
    } else if (suppliedNet !== null) {
      netGex = suppliedNet;
      netSource = 'supplied';
    } else if (callGex !== null || putGex !== null) {
      warnings.push('Only one of Call/Put GEX was supplied and there is no Net GEX, so net exposure cannot be determined. This strike is excluded from gamma statistics.');
    } else {
      warnings.push('No GEX values supplied. This strike is excluded from gamma statistics.');
    }

    if (callGex !== null && callGex < 0) warnings.push('Call GEX is negative. Verify your provider\'s sign convention; values are used exactly as supplied.');
    if (putGex !== null && putGex > 0) warnings.push('Put GEX is positive. Many providers report put GEX as negative; verify your provider\'s sign convention. Values are used exactly as supplied.');

    return {
      ok: true,
      row: {
        expiration: expiration, strike: strikeV.value,
        callGex: callGex, putGex: putGex, netGex: netGex,
        suppliedNet: suppliedNet, netSource: netSource, complete: netGex !== null
      },
      errors: errors, warnings: warnings
    };
  }

  /** Validate a whole table. Bad rows are reported (with row/line numbers) and excluded, never silently dropped. */
  function parseGexTable(rawRows, options) {
    const out = { ok: true, rows: [], errors: [], warnings: [], rowIssues: [] };
    if (!Array.isArray(rawRows)) {
      out.ok = false; out.errors.push('Options data must be a list of rows.');
      return out;
    }
    if (rawRows.length === 0) out.warnings.push('No options data rows supplied.');
    rawRows.forEach(function (raw, i) {
      const label = raw && raw._line ? 'Line ' + raw._line : 'Row ' + (i + 1);
      const r = parseGexRow(raw, options);
      if (r.errors.length || r.warnings.length) out.rowIssues.push({ index: i, label: label, errors: r.errors, warnings: r.warnings });
      r.errors.forEach(function (m) { out.errors.push(label + ': ' + m); });
      r.warnings.forEach(function (m) { out.warnings.push(label + ': ' + m); });
      if (r.ok) out.rows.push(r.row); else out.ok = false;
    });
    return out;
  }

  // ------------------------------------------------- open interest (refused)

  /** Open interest alone can never be turned into GEX here. Returns an explanation, not numbers. */
  function estimateFromOpenInterest() {
    return {
      ok: false,
      message: OPEN_INTEREST_NOTICE,
      requiredInputs: [
        'Option gamma for each contract',
        'Contract multiplier (usually 100)',
        'Underlying price',
        'Open interest or position data',
        'An explicit dealer-position assumption'
      ]
    };
  }

  // ------------------------------------------------------ expiry & selection

  function listExpirations(rows) {
    const set = {};
    rows.forEach(function (r) { if (r.expiration) set[r.expiration] = true; });
    return Object.keys(set).sort();
  }

  /**
   * Choose which rows enter the analysis.
   * @param {{asOf?:string, expirations?:'all'|string[], includeExpired?:boolean}} sel
   */
  function selectRows(rows, sel) {
    const s = sel || {};
    const res = { selected: [], excludedExpired: [], excludedByFilter: [], undated: 0 };
    const filter = Array.isArray(s.expirations) && s.expirations.length ? s.expirations : null;
    rows.forEach(function (r) {
      if (!r.expiration) res.undated++;
      if (!s.includeExpired && isExpired(r.expiration, s.asOf)) { res.excludedExpired.push(r); return; }
      if (filter && (!r.expiration || filter.indexOf(r.expiration) === -1)) { res.excludedByFilter.push(r); return; }
      res.selected.push(r);
    });
    return res;
  }

  /** Combine rows that share a strike (e.g. several expirations). Sorted by strike ascending. */
  function aggregateByStrike(rows) {
    const map = new Map();
    rows.forEach(function (r) {
      let a = map.get(r.strike);
      if (!a) {
        a = { strike: r.strike, callGex: null, putGex: null, netGex: null, expirations: [], rowCount: 0, incompleteRows: 0 };
        map.set(r.strike, a);
      }
      a.rowCount++;
      if (r.expiration && a.expirations.indexOf(r.expiration) === -1) a.expirations.push(r.expiration);
      if (r.callGex !== null) a.callGex = (a.callGex || 0) + r.callGex;
      if (r.putGex !== null) a.putGex = (a.putGex || 0) + r.putGex;
      if (r.netGex !== null) a.netGex = (a.netGex || 0) + r.netGex; else a.incompleteRows++;
    });
    return Array.from(map.values()).sort(function (x, y) { return x.strike - y.strike; });
  }

  // ---------------------------------------------------------------- clusters

  function buildClusters(candidates, opt, ratio) {
    // candidates: strikes (ascending) that qualify for clustering, each with .netGex !== 0
    const clusters = [];
    let cur = [];
    function flush() {
      if (cur.length >= opt.minClusterSize) {
        const sign = cur[0].netGex > 0 ? 'positive' : 'negative';
        const total = cur.reduce(function (t, s) { return t + s.netGex; }, 0);
        const absTotal = cur.reduce(function (t, s) { return t + Math.abs(s.netGex); }, 0);
        const peak = cur.reduce(function (b, s) { return Math.abs(s.netGex) > Math.abs(b.netGex) ? s : b; }, cur[0]);
        const center = cur.reduce(function (t, s) { return t + s.strike * Math.abs(s.netGex); }, 0) / absTotal;
        const c = {
          sign: sign, strikes: cur.map(function (s) { return s.strike; }), size: cur.length,
          lowStrike: cur[0].strike, highStrike: cur[cur.length - 1].strike,
          totalNet: total, peakStrike: peak.strike, weightedCenter: center,
          xauLow: null, xauHigh: null, xauCenter: null
        };
        if (ratio) { c.xauLow = c.lowStrike * ratio; c.xauHigh = c.highStrike * ratio; c.xauCenter = center * ratio; }
        clusters.push(c);
      }
      cur = [];
    }
    candidates.forEach(function (s) {
      if (!cur.length) { cur.push(s); return; }
      const prev = cur[cur.length - 1];
      const sameSign = (prev.netGex > 0) === (s.netGex > 0);
      if (sameSign && (s.strike - prev.strike) <= opt.clusterMaxGap) cur.push(s);
      else { flush(); cur.push(s); }
    });
    flush();
    return clusters;
  }

  // -------------------------------------------------------------- gamma flip

  function findFlip(withData, opt, maxAbs, gld, ratio) {
    const res = { supported: false, reason: '', regions: [], primary: null, note:
      'A potential flip here is a sign change in net GEX between neighbouring strikes, linearly interpolated. ' +
      'It is not a full dealer-gamma profile (which needs GEX recomputed across hypothetical prices).' };
    if (withData.length < opt.minStrikesForFlip) {
      res.reason = 'Not enough strikes with data (' + withData.length + ' of ' + opt.minStrikesForFlip + ' required).';
      return res;
    }
    const hasPos = withData.some(function (s) { return s.netGex > 0; });
    const hasNeg = withData.some(function (s) { return s.netGex < 0; });
    if (!hasPos || !hasNeg) {
      res.reason = 'All strikes have the same sign of net GEX, so no sign change is present.';
      return res;
    }
    res.supported = true;
    const floor = opt.flipMinFraction * maxAbs;
    const sig = withData.filter(function (s) { return s.netGex !== 0 && Math.abs(s.netGex) >= floor; });
    for (let i = 0; i < sig.length - 1; i++) {
      const lo = sig[i], hi = sig[i + 1];
      if ((lo.netGex > 0) !== (hi.netGex > 0)) {
        const a = Math.abs(lo.netGex), b = Math.abs(hi.netGex);
        const est = lo.strike + (hi.strike - lo.strike) * (a / (a + b));
        const region = {
          lowerStrike: lo.strike, upperStrike: hi.strike, estimatedStrike: est,
          direction: lo.netGex < 0 ? 'negative_to_positive' : 'positive_to_negative',
          xauLevel: ratio ? est * ratio : null,
          priceSide: gld === null ? null : (gld > est ? 'above' : (gld < est ? 'below' : 'at'))
        };
        res.regions.push(region);
      }
    }
    if (!res.regions.length) {
      res.reason = 'Strikes above the noise floor do not change sign.';
    } else if (gld !== null) {
      res.primary = res.regions.reduce(function (best, r) {
        return Math.abs(r.estimatedStrike - gld) < Math.abs(best.estimatedStrike - gld) ? r : best;
      }, res.regions[0]);
    }
    return res;
  }

  // ----------------------------------------------------------- interpretation

  function interpret(classification) {
    return INTERPRETATIONS[classification] || INTERPRETATIONS.minor;
  }

  function regimeSummary(totalNet) {
    if (totalNet === null) return { sign: 'unknown', text: 'Net exposure cannot be determined from the data supplied.' };
    if (totalNet > 0) return { sign: 'positive', text: 'Total net GEX across the selected strikes is positive. If the provider\'s dealer model is accurate, that is associated with dampened moves and mean reversion. It is not a directional signal.' };
    if (totalNet < 0) return { sign: 'negative', text: 'Total net GEX across the selected strikes is negative. If the provider\'s dealer model is accurate, that is associated with amplified moves. It is not a directional signal.' };
    return { sign: 'neutral', text: 'Total net GEX across the selected strikes is zero.' };
  }

  // ----------------------------------------------------------------- analysis

  function primaryClass(tags) {
    if (tags.indexOf('incomplete') !== -1) return 'incomplete';
    if (tags.indexOf('gamma_magnet') !== -1) return 'gamma_magnet';
    if (tags.indexOf('major_positive') !== -1) return 'major_positive';
    if (tags.indexOf('major_negative') !== -1) return 'major_negative';
    if (tags.indexOf('cluster_positive') !== -1) return 'gamma_cluster_positive';
    if (tags.indexOf('cluster_negative') !== -1) return 'gamma_cluster_negative';
    if (tags.indexOf('flip_adjacent') !== -1) return 'gamma_flip_zone';
    return 'minor';
  }

  function emptyResult(ok, errors, warnings) {
    return {
      ok: ok, errors: errors, warnings: warnings,
      ratio: null, strikes: [], stats: null,
      largestPositive: null, largestNegative: null, highestAbsolute: null,
      majorPositive: [], majorNegative: [], clusters: { positive: [], negative: [] }, magnets: [],
      flip: null, nearby: null, importantAbove: [], importantBelow: [], nearestImportantAbove: null, nearestImportantBelow: null,
      regime: regimeSummary(null), dataQuality: null,
      dealerModelNote: DEALER_MODEL_NOTE, approximationNote: Calc.APPROXIMATION_NOTE
    };
  }

  /**
   * Analyse parsed options rows (output of parseGexTable().rows).
   * @param {Array} rows
   * @param {{gldPrice?:*, xauPrice?:*, asOf?:string, expirations?:'all'|string[], unit?:string}} context
   * @param {object} options  see DEFAULT_OPTIONS
   */
  function analyzeGamma(rows, context, options) {
    const ctx = context || {};
    const m = mergeOptions(options);
    const opt = m.options;
    const errors = m.errors.slice(), warnings = [];

    if (!Array.isArray(rows)) errors.push('Rows must be a list of parsed options rows.');

    const has = function (v) { return !(v === undefined || v === null || (typeof v === 'string' && v.trim() === '')); };
    let gld = null, xau = null;
    if (has(ctx.gldPrice)) { const v = Calc.validatePrice(ctx.gldPrice, 'GLD price'); if (v.ok) gld = v.value; else errors.push(v.error); }
    if (has(ctx.xauPrice)) { const v = Calc.validatePrice(ctx.xauPrice, 'XAUUSD price'); if (v.ok) xau = v.value; else errors.push(v.error); }
    if (has(ctx.asOf) && !isValidISODate(ctx.asOf)) errors.push('asOf must be a valid date in YYYY-MM-DD format.');
    if (errors.length) return emptyResult(false, errors, warnings);

    const ratio = gld !== null && xau !== null ? xau / gld : null;
    if ((gld === null) !== (xau === null)) warnings.push('Both GLD and XAUUSD prices are needed to convert strikes; XAUUSD levels are not shown.');
    if (gld === null && xau === null) warnings.push('No market prices supplied: no XAUUSD levels, distances or "nearby" analysis.');
    if (!has(ctx.unit)) warnings.push('Gamma exposure units were not specified; values are compared only relative to each other.');
    if (!has(ctx.asOf)) warnings.push('No "as of" date supplied, so expired options cannot be identified or excluded.');

    const sel = selectRows(rows, { asOf: ctx.asOf, expirations: ctx.expirations, includeExpired: opt.includeExpired });
    if (sel.excludedExpired.length) warnings.push(sel.excludedExpired.length + ' expired row(s) excluded from the analysis.');
    if (sel.excludedByFilter.length) warnings.push(sel.excludedByFilter.length + ' row(s) excluded by the expiration filter.');
    const exps = listExpirations(sel.selected);
    if (exps.length > 1) warnings.push('Strikes are combined across ' + exps.length + ' expirations (' + exps.join(', ') + '). Filter to one expiration to analyse it on its own.');
    const undatedSelected = sel.selected.filter(function (r) { return !r.expiration; }).length;
    if (undatedSelected) warnings.push(undatedSelected + ' row(s) have no expiration date.');

    const agg = aggregateByStrike(sel.selected);
    const withData = agg.filter(function (s) { return s.netGex !== null; });

    const dq = {
      rowsReceived: rows.length, rowsSelected: sel.selected.length,
      expiredExcluded: sel.excludedExpired.length, filteredOut: sel.excludedByFilter.length,
      strikesTotal: agg.length, strikesWithNet: withData.length, incompleteStrikes: agg.length - withData.length,
      expirationsUsed: exps, warnings: warnings
    };

    const result = emptyResult(true, [], warnings);
    result.ratio = ratio;
    result.dataQuality = dq;
    result.unit = has(ctx.unit) ? String(ctx.unit) : null;

    if (!withData.length) {
      warnings.push('Insufficient information: no strike has a determinable net GEX.');
      result.strikes = agg.map(function (s) { return Object.assign({ tags: ['incomplete'], classification: 'incomplete', strength: 0, interpretation: interpret('incomplete') }, s); });
      return result;
    }

    // ---- statistics
    let maxAbs = 0, maxPos = 0, maxNegAbs = 0, totalCall = 0, totalPut = 0, totalNet = 0, totalAbs = 0;
    withData.forEach(function (s) {
      const a = Math.abs(s.netGex);
      if (a > maxAbs) maxAbs = a;
      if (s.netGex > maxPos) maxPos = s.netGex;
      if (s.netGex < 0 && -s.netGex > maxNegAbs) maxNegAbs = -s.netGex;
      totalNet += s.netGex; totalAbs += a;
      if (s.callGex !== null) totalCall += s.callGex;
      if (s.putGex !== null) totalPut += s.putGex;
    });
    const scalePos = opt.thresholdScope === 'global' ? maxAbs : maxPos;
    const scaleNeg = opt.thresholdScope === 'global' ? maxAbs : maxNegAbs;
    result.stats = { maxAbsNet: maxAbs, maxPositiveNet: maxPos, maxNegativeNetAbs: maxNegAbs, totalCall: totalCall, totalPut: totalPut, totalNet: totalNet, totalAbsNet: totalAbs };
    result.regime = regimeSummary(totalNet);
    if (maxAbs === 0) warnings.push('All net GEX values are zero: no concentrations can be identified.');

    function strengthOf(s) {
      if (s.netGex > 0) return scalePos > 0 ? s.netGex / scalePos : 0;
      if (s.netGex < 0) return scaleNeg > 0 ? -s.netGex / scaleNeg : 0;
      return 0;
    }

    // ---- flip & clusters need per-strike strength first
    const decorated = agg.map(function (s) {
      const d = Object.assign({}, s);
      d.strength = s.netGex === null ? 0 : strengthOf(s);
      d.absNet = s.netGex === null ? null : Math.abs(s.netGex);
      d.tags = [];
      d.xauLevel = null; d.distance = null; d.percentDistance = null; d.absoluteDistance = null; d.side = null;
      return d;
    });
    const decoratedData = decorated.filter(function (s) { return s.netGex !== null; });

    const clusterCands = decoratedData.filter(function (s) { return s.netGex !== 0 && s.strength >= opt.clusterThreshold; });
    const allClusters = buildClusters(clusterCands, opt, ratio);
    result.clusters.positive = allClusters.filter(function (c) { return c.sign === 'positive'; });
    result.clusters.negative = allClusters.filter(function (c) { return c.sign === 'negative'; });
    const clusterStrikes = {};
    allClusters.forEach(function (c) { c.strikes.forEach(function (k) { clusterStrikes[k] = c.sign; }); });

    const flip = findFlip(decoratedData, opt, maxAbs, gld, ratio);
    result.flip = flip;
    const flipAdj = {};
    flip.regions.forEach(function (r) { flipAdj[r.lowerStrike] = true; flipAdj[r.upperStrike] = true; });

    // ---- per-strike classification + conversion
    decorated.forEach(function (s) {
      if (s.netGex === null) { s.tags.push('incomplete'); }
      else {
        if (s.netGex > 0 && s.strength >= opt.significanceThreshold) s.tags.push('major_positive');
        if (s.netGex < 0 && s.strength >= opt.significanceThreshold) s.tags.push('major_negative');
        if (s.tags.indexOf('major_positive') !== -1 && s.strength >= opt.magnetThreshold) s.tags.push('gamma_magnet');
        if (clusterStrikes[s.strike]) s.tags.push('cluster_' + clusterStrikes[s.strike]);
        if (flipAdj[s.strike]) s.tags.push('flip_adjacent');
      }
      if (ratio !== null) {
        const c = Calc.convertStrike(s.strike, gld, xau);
        s.xauLevel = c.xauLevel; s.distance = c.distance; s.percentDistance = c.percentDistance;
        s.absoluteDistance = c.absoluteDistance; s.side = c.side;
        if (s.netGex !== null && s.absoluteDistance <= opt.nearbyDistanceUSD) s.tags.push('nearby');
      }
      s.classification = primaryClass(s.tags);
      s.interpretation = interpret(s.classification);
    });
    result.strikes = decorated;

    // ---- headline picks (ties resolve to the lowest strike, deterministic)
    function pick(list, better) { return list.reduce(function (b, s) { return b === null || better(s, b) ? s : b; }, null); }
    const pos = decoratedData.filter(function (s) { return s.netGex > 0; });
    const neg = decoratedData.filter(function (s) { return s.netGex < 0; });
    result.largestPositive = pick(pos, function (s, b) { return s.netGex > b.netGex; });
    result.largestNegative = pick(neg, function (s, b) { return s.netGex < b.netGex; });
    result.highestAbsolute = maxAbs > 0 ? pick(decoratedData, function (s, b) { return s.absNet > b.absNet; }) : null;

    const hasTag = function (s, t) { return s.tags.indexOf(t) !== -1; };
    result.majorPositive = decorated.filter(function (s) { return hasTag(s, 'major_positive'); });
    result.majorNegative = decorated.filter(function (s) { return hasTag(s, 'major_negative'); });
    result.magnets = decorated.filter(function (s) { return hasTag(s, 'gamma_magnet'); });

    // ---- around the current price
    if (ratio !== null) {
      const near = decorated.filter(function (s) { return hasTag(s, 'nearby'); });
      const nearNet = near.reduce(function (t, s) { return t + s.netGex; }, 0);
      const nearAbs = near.reduce(function (t, s) { return t + Math.abs(s.netGex); }, 0);
      result.nearby = {
        distanceUSD: opt.nearbyDistanceUSD, strikes: near, count: near.length,
        totalNet: nearNet, totalAbsNet: nearAbs,
        shareOfTotalAbs: totalAbs > 0 ? (nearAbs / totalAbs) * 100 : null,
        dominantSign: near.length === 0 || nearNet === 0 ? null : (nearNet > 0 ? 'positive' : 'negative')
      };
      const important = decorated.filter(function (s) { return IMPORTANT_TAGS.some(function (t) { return hasTag(s, t); }); });
      result.importantAbove = important.filter(function (s) { return s.side === 'above'; }).sort(function (a, b) { return a.distance - b.distance; });
      result.importantBelow = important.filter(function (s) { return s.side === 'below'; }).sort(function (a, b) { return b.distance - a.distance; });
      result.nearestImportantAbove = result.importantAbove[0] || null;
      result.nearestImportantBelow = result.importantBelow[0] || null;
    }
    return result;
  }

  /** Convenience: parse raw rows, then analyse. Parse problems are carried into the result. */
  function analyzeRaw(rawRows, context, options) {
    const parsed = parseGexTable(rawRows, options);
    const res = analyzeGamma(parsed.rows, context, options);
    res.parse = { ok: parsed.ok, errors: parsed.errors, warnings: parsed.warnings, rowIssues: parsed.rowIssues };
    if (!parsed.ok) res.ok = false;
    return res;
  }

  // ---------------------------------------------------------------------- CSV

  const HEADER_ALIASES = {
    expiration: ['expiration', 'expirationdate', 'expiry', 'expirydate', 'exp'],
    strike: ['strike', 'strikeprice'],
    callGex: ['callgex', 'callgammaexposure'],
    putGex: ['putgex', 'putgammaexposure'],
    netGex: ['netgex', 'netgammaexposure']
  };
  const OI_HEADERS = ['calloi', 'putoi', 'openinterest', 'callopeninterest', 'putopeninterest', 'oi'];

  function normHeader(h) { return String(h).toLowerCase().replace(/[^a-z0-9]/g, ''); }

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
    const kept = rows.filter(function (r) { return !(r.cells.length === 1 && r.cells[0].trim() === ''); });
    return { rows: kept, unterminatedQuote: inQ };
  }

  /**
   * Parse options-data CSV text. Expected columns: Expiration, Strike, Call_GEX, Put_GEX, Net_GEX.
   * Any structural or value problem is reported; nothing is silently accepted or dropped.
   */
  function parseGexCsv(text, options) {
    const out = { ok: false, rows: [], errors: [], warnings: [], rowIssues: [], columns: null };
    if (typeof text !== 'string' || text.trim() === '') { out.errors.push('The file is empty.'); return out; }
    const tok = tokenizeCsv(text);
    if (tok.unterminatedQuote) { out.errors.push('The file has an unterminated quote character; it cannot be read reliably.'); return out; }
    if (tok.rows.length < 1) { out.errors.push('The file has no header row.'); return out; }

    const header = tok.rows[0].cells.map(normHeader);
    const map = {}, known = {};
    Object.keys(HEADER_ALIASES).forEach(function (field) {
      header.forEach(function (h, idx) {
        if (HEADER_ALIASES[field].indexOf(h) !== -1) {
          if (map[field] !== undefined) out.errors.push('Column "' + tok.rows[0].cells[idx].trim() + '" duplicates another ' + field + ' column.');
          else map[field] = idx;
          known[idx] = true;
        }
      });
    });
    const oiCols = [];
    header.forEach(function (h, idx) { if (OI_HEADERS.indexOf(h) !== -1) { oiCols.push(tok.rows[0].cells[idx].trim()); known[idx] = true; } });
    const ignored = [];
    header.forEach(function (h, idx) { if (!known[idx] && h !== '') ignored.push(tok.rows[0].cells[idx].trim()); });

    if (map.strike === undefined) out.errors.push('Required column "Strike" was not found.');
    const hasGex = map.netGex !== undefined || (map.callGex !== undefined && map.putGex !== undefined);
    if (!hasGex) {
      if (oiCols.length) out.errors.push('This file contains open interest (' + oiCols.join(', ') + ') but no GEX columns. ' + OPEN_INTEREST_NOTICE);
      else out.errors.push('Provide Net_GEX, or both Call_GEX and Put_GEX, so net gamma exposure can be determined.');
    } else if (oiCols.length) {
      out.warnings.push('Open-interest column(s) (' + oiCols.join(', ') + ') were ignored; open interest is not gamma exposure.');
    }
    if (ignored.length) out.warnings.push('Unrecognised column(s) ignored: ' + ignored.join(', ') + '.');
    if (out.errors.length) return out;

    out.columns = map;
    const raw = [];
    tok.rows.slice(1).forEach(function (r) {
      if (r.cells.length !== header.length) {
        out.errors.push('Line ' + r.line + ': expected ' + header.length + ' columns but found ' + r.cells.length + '.');
        out.rowIssues.push({ index: -1, label: 'Line ' + r.line, errors: ['Column count mismatch.'], warnings: [] });
        return;
      }
      const obj = { _line: r.line };
      Object.keys(map).forEach(function (field) { obj[field] = r.cells[map[field]]; });
      raw.push(obj);
    });
    const parsed = parseGexTable(raw, options);
    out.rows = parsed.rows;
    out.errors = out.errors.concat(parsed.errors);
    out.warnings = out.warnings.concat(parsed.warnings);
    out.rowIssues = out.rowIssues.concat(parsed.rowIssues);
    if (!raw.length && !out.errors.length) out.warnings.push('The file has a header but no data rows.');
    out.ok = out.errors.length === 0;
    return out;
  }

  function csvEscape(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** Export parsed rows in the same column layout the importer expects. */
  function gexRowsToCsv(rows) {
    const lines = ['Expiration,Strike,Call_GEX,Put_GEX,Net_GEX'];
    rows.forEach(function (r) {
      lines.push([r.expiration, r.strike, r.callGex, r.putGex, r.netGex].map(csvEscape).join(','));
    });
    return lines.join('\n');
  }

  return {
    DEALER_MODEL_NOTE: DEALER_MODEL_NOTE,
    OPEN_INTEREST_NOTICE: OPEN_INTEREST_NOTICE,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    INTERPRETATIONS: INTERPRETATIONS,
    isValidISODate: isValidISODate,
    toISODate: toISODate,
    isExpired: isExpired,
    parseGexRow: parseGexRow,
    parseGexTable: parseGexTable,
    parseGexCsv: parseGexCsv,
    gexRowsToCsv: gexRowsToCsv,
    estimateFromOpenInterest: estimateFromOpenInterest,
    listExpirations: listExpirations,
    selectRows: selectRows,
    aggregateByStrike: aggregateByStrike,
    analyzeGamma: analyzeGamma,
    analyzeRaw: analyzeRaw,
    interpret: interpret,
    regimeSummary: regimeSummary
  };
});
