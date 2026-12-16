/*!
 * GOLD GAMMA INTELLIGENCE (GGI) - calculations.js
 * Stage 1: GLD <-> XAUUSD conversion engine (Formulas A-F) + input validation.
 *
 * Works in the browser (window.GGI.Calc) and in Node (module.exports).
 * Pure functions only: no DOM, no storage, no network, no market data.
 * Full floating-point precision is kept internally; rounding happens only in
 * the format* helpers used for display.
 *
 * IMPORTANT: GLD and XAUUSD do not hold a fixed relationship. The ratio is an
 * approximate reference derived from two prices observed at the same moment.
 * Converted strikes are NOT guaranteed XAUUSD levels.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.GGI = root.GGI || {};
    root.GGI.Calc = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DISPLAY_DECIMALS = 2;

  const APPROXIMATION_NOTE =
    'Converted levels are approximate references based on a ratio of two prices ' +
    'observed at the same moment (XAUUSD / GLD). GLD and spot gold do not keep a ' +
    'perfectly fixed relationship, so a converted strike is not a guaranteed XAUUSD level.';

  // ---------------------------------------------------------------- parsing

  /** Parse a number from a number or a string ("3,699.50"). Returns NaN if not parseable. */
  function toNumber(value) {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const cleaned = value.trim().replace(/,/g, '');
      if (cleaned === '') return NaN;
      return Number(cleaned);
    }
    return NaN;
  }

  function isFinitePositive(n) {
    return typeof n === 'number' && Number.isFinite(n) && n > 0;
  }

  // ------------------------------------------------------------- validation

  /**
   * Validate a price-like field. Never throws.
   * @returns {{ok:true,value:number}|{ok:false,error:string}}
   */
  function validatePrice(value, label) {
    const name = label || 'Value';
    const n = toNumber(value);
    if (Number.isNaN(n)) return { ok: false, error: name + ' is missing or is not a number.' };
    if (!Number.isFinite(n)) return { ok: false, error: name + ' must be a finite number.' };
    if (n <= 0) return { ok: false, error: name + ' must be greater than zero.' };
    return { ok: true, value: n };
  }

  function requirePositive(value, label) {
    const r = validatePrice(value, label);
    if (!r.ok) throw new RangeError(r.error);
    return r.value;
  }

  // ------------------------------------------------------------ Formulas A-F

  /** Formula A: R = XAUUSD Spot Price / GLD Price */
  function conversionRatio(xauSpot, gldPrice) {
    const x = requirePositive(xauSpot, 'XAUUSD price');
    const g = requirePositive(gldPrice, 'GLD price');
    return x / g;
  }

  /** Formula B: XAUUSD Equivalent = GLD Strike x R */
  function gldToXau(gldStrike, ratio) {
    const s = requirePositive(gldStrike, 'GLD strike');
    const r = requirePositive(ratio, 'Conversion ratio');
    return s * r;
  }

  /** Formula C: GLD Equivalent = XAUUSD Price / R */
  function xauToGld(xauPrice, ratio) {
    const p = requirePositive(xauPrice, 'XAUUSD price');
    const r = requirePositive(ratio, 'Conversion ratio');
    return p / r;
  }

  /** Formula D: Distance = Converted Gamma Level - Current XAUUSD Price (signed) */
  function distance(convertedLevel, currentXau) {
    const level = requirePositive(convertedLevel, 'Converted level');
    const cur = requirePositive(currentXau, 'Current XAUUSD price');
    return level - cur;
  }

  /** Formula E: Percentage Distance = (Distance / Current XAUUSD Price) x 100 (signed) */
  function percentDistance(convertedLevel, currentXau) {
    const cur = requirePositive(currentXau, 'Current XAUUSD price');
    return (distance(convertedLevel, cur) / cur) * 100;
  }

  /** Formula F: Absolute Distance = | Converted Gamma Level - Current XAUUSD Price | */
  function absoluteDistance(convertedLevel, currentXau) {
    return Math.abs(distance(convertedLevel, currentXau));
  }

  // ------------------------------------------------------- level positioning

  /**
   * Is a level above, below, or at the current price?
   * `tolerance` (in XAUUSD dollars, default 0) lets the UI treat very close levels as "at".
   */
  function classifySide(signedDistance, tolerance) {
    const tol = Math.abs(Number.isFinite(tolerance) ? tolerance : 0);
    if (signedDistance > tol) return 'above';
    if (signedDistance < -tol) return 'below';
    return 'at';
  }

  // -------------------------------------------------------------- conversion

  /**
   * Convert one GLD strike and compute every derived field.
   * Throws RangeError on invalid input (use convertStrikes for validated batches).
   */
  function convertStrike(gldStrike, gldPrice, xauPrice, options) {
    const opts = options || {};
    const ratio = conversionRatio(xauPrice, gldPrice);
    const strike = requirePositive(gldStrike, 'GLD strike');
    const xauLevel = gldToXau(strike, ratio);
    const signed = distance(xauLevel, xauPrice);
    return {
      gldStrike: strike,
      ratio: ratio,
      xauLevel: xauLevel,
      distance: signed,
      percentDistance: percentDistance(xauLevel, xauPrice),
      absoluteDistance: Math.abs(signed),
      side: classifySide(signed, opts.tolerance),
      gldRoundTrip: xauToGld(xauLevel, ratio) // reverse conversion, should equal gldStrike
    };
  }

  /**
   * Convert many strikes with full validation. Never silently drops bad input.
   * @param {Array<number|string|{strike:number|string}>} strikes
   * @returns {{ok:boolean, ratio:number|null, levels:Array, errors:Array<{index:number,message:string}>, note:string}}
   */
  function convertStrikes(strikes, gldPrice, xauPrice, options) {
    const errors = [];
    const gld = validatePrice(gldPrice, 'GLD price');
    const xau = validatePrice(xauPrice, 'XAUUSD price');
    if (!gld.ok) errors.push({ index: -1, message: gld.error });
    if (!xau.ok) errors.push({ index: -1, message: xau.error });
    if (!Array.isArray(strikes)) errors.push({ index: -1, message: 'Strikes must be provided as a list.' });
    if (errors.length) return { ok: false, ratio: null, levels: [], errors: errors, note: APPROXIMATION_NOTE };

    const ratio = xau.value / gld.value;
    const levels = [];
    strikes.forEach(function (item, index) {
      const raw = item !== null && typeof item === 'object' ? item.strike : item;
      const v = validatePrice(raw, 'Strike #' + (index + 1));
      if (!v.ok) {
        errors.push({ index: index, message: v.error });
        return;
      }
      const row = convertStrike(v.value, gld.value, xau.value, options);
      row.index = index;
      row.source = item !== null && typeof item === 'object' ? item : null; // keep GEX columns attached
      levels.push(row);
    });
    return { ok: errors.length === 0, ratio: ratio, levels: levels, errors: errors, note: APPROXIMATION_NOTE };
  }

  /**
   * Split converted levels into those above / below the current price.
   * `above` and `below` are ordered nearest-first; `at` holds levels within tolerance.
   */
  function splitAboveBelow(levels) {
    const above = levels.filter(function (l) { return l.side === 'above'; })
      .sort(function (a, b) { return a.distance - b.distance; });
    const below = levels.filter(function (l) { return l.side === 'below'; })
      .sort(function (a, b) { return b.distance - a.distance; });
    const at = levels.filter(function (l) { return l.side === 'at'; });
    return { above: above, below: below, at: at, nearestAbove: above[0] || null, nearestBelow: below[0] || null };
  }

  // ------------------------------------------------------------- formatting

  function formatNumber(n, decimals) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return n.toFixed(decimals === undefined ? DISPLAY_DECIMALS : decimals);
  }
  /** Prices are displayed to two decimal places. */
  function formatPrice(n, decimals) { return formatNumber(n, decimals); }
  function formatSigned(n, decimals) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    const s = formatNumber(n, decimals);
    return n > 0 ? '+' + s : s;
  }
  function formatPercent(n, decimals) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return formatSigned(n, decimals) + '%';
  }

  // -------------------------------------------------------------- breakdown

  /**
   * Step-by-step calculation breakdown for one strike (for the UI "show working" panel).
   * Intermediate values use full precision in the maths; the text shows 4-5 decimals for ratio.
   */
  function calculationBreakdown(gldStrike, gldPrice, xauPrice) {
    const c = convertStrike(gldStrike, gldPrice, xauPrice);
    const g = toNumber(gldPrice);
    const x = toNumber(xauPrice);
    return [
      { step: 'A', title: 'Conversion ratio', formula: 'R = XAUUSD / GLD',
        working: formatNumber(x, 2) + ' / ' + formatNumber(g, 2) + ' = ' + formatNumber(c.ratio, 5), value: c.ratio },
      { step: 'B', title: 'GLD strike to XAUUSD', formula: 'XAUUSD = GLD Strike x R',
        working: formatNumber(c.gldStrike, 2) + ' x ' + formatNumber(c.ratio, 5) + ' = ' + formatPrice(c.xauLevel), value: c.xauLevel },
      { step: 'C', title: 'Reverse check (XAUUSD to GLD)', formula: 'GLD = XAUUSD / R',
        working: formatPrice(c.xauLevel) + ' / ' + formatNumber(c.ratio, 5) + ' = ' + formatNumber(c.gldRoundTrip, 2), value: c.gldRoundTrip },
      { step: 'D', title: 'Distance from current price', formula: 'Distance = Level - Current XAUUSD',
        working: formatPrice(c.xauLevel) + ' - ' + formatPrice(x) + ' = ' + formatSigned(c.distance), value: c.distance },
      { step: 'E', title: 'Percentage distance', formula: '(Distance / Current XAUUSD) x 100',
        working: '(' + formatSigned(c.distance) + ' / ' + formatPrice(x) + ') x 100 = ' + formatPercent(c.percentDistance, 3), value: c.percentDistance },
      { step: 'F', title: 'Absolute distance', formula: '|Level - Current XAUUSD|',
        working: '|' + formatSigned(c.distance) + '| = ' + formatPrice(c.absoluteDistance), value: c.absoluteDistance }
    ];
  }

  return {
    DISPLAY_DECIMALS: DISPLAY_DECIMALS,
    APPROXIMATION_NOTE: APPROXIMATION_NOTE,
    toNumber: toNumber,
    validatePrice: validatePrice,
    conversionRatio: conversionRatio,
    gldToXau: gldToXau,
    xauToGld: xauToGld,
    distance: distance,
    percentDistance: percentDistance,
    absoluteDistance: absoluteDistance,
    classifySide: classifySide,
    convertStrike: convertStrike,
    convertStrikes: convertStrikes,
    splitAboveBelow: splitAboveBelow,
    calculationBreakdown: calculationBreakdown,
    formatNumber: formatNumber,
    formatPrice: formatPrice,
    formatSigned: formatSigned,
    formatPercent: formatPercent
  };
});
