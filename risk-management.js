/*!
 * GOLD GAMMA INTELLIGENCE (GGI) - risk-management.js
 * Stage 4: trade risk calculator.
 *
 * Formulas (exactly as specified):
 *   Risk Amount     = Account Balance x Risk Percentage / 100
 *   Price Risk      = | Entry - Stop-Loss |
 *   Reward Distance = | Take-Profit - Entry |
 *   Risk-to-Reward  = Reward Distance / Price Risk
 *
 * Position size is derived from YOUR broker's contract size and your account currency.
 * Nothing is assumed: if a broker specification is missing, price-based figures are still
 * returned but position size is not, and a warning says exactly what is missing.
 *
 * Pure functions. No DOM, storage, network or clock. Not trading advice.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./calculations.js'));
  } else {
    root.GGI = root.GGI || {};
    root.GGI.Risk = factory(root.GGI.Calc);
  }
})(typeof self !== 'undefined' ? self : this, function (Calc) {
  'use strict';

  const BROKER_SPEC_NOTE =
    'Contract specifications differ between brokers (contract size per 1.00 lot, volume step, minimum and maximum lot, account currency). ' +
    'Enter the values from YOUR broker\'s XAUUSD specification. Many brokers use 100 ounces per standard lot, but this is not universal, so no value is assumed here.';

  const DISCLAIMER = 'Risk figures are arithmetic on the numbers you entered. They are not advice, and they exclude spread, slippage, swaps and commissions unless your entry and stop already account for them.';

  const HIGH_RISK_PERCENT = 5;

  function has(v) { return !(v === undefined || v === null || (typeof v === 'string' && v.trim() === '')); }

  function fail(errors, warnings) {
    return { ok: false, errors: errors, warnings: warnings || [], notes: [], disclaimer: DISCLAIMER, brokerSpec: null };
  }

  /** Round DOWN to a volume step so the real risk never exceeds the target. Guards against float error. */
  function floorToStep(value, step) {
    const n = Math.floor(value / step + 1e-9);
    const decimals = (String(step).split('.')[1] || '').length;
    return Number((n * step).toFixed(decimals));
  }

  /**
   * Calculate risk, reward and (when broker specs are supplied) position size.
   * @param {{accountBalance, riskPercent, entry, stopLoss, takeProfit?, contractSize?, accountCurrency?, usdToAccountRate?,
   *          lotStep?, minLot?, maxLot?, lots?}} input
   *   usdToAccountRate = units of account currency per 1 USD (needed only when the account is not in USD).
   *   lots = optional position size you already chose; its real risk is reported too.
   */
  function calculateRisk(input) {
    const i = input || {};
    const errors = [], warnings = [], notes = [];

    const bal = Calc.validatePrice(i.accountBalance, 'Account balance');
    const rp = Calc.validatePrice(i.riskPercent, 'Risk percentage');
    const entry = Calc.validatePrice(i.entry, 'Entry price');
    const stop = Calc.validatePrice(i.stopLoss, 'Stop-loss');
    [bal, rp, entry, stop].forEach(function (v) { if (!v.ok) errors.push(v.error); });
    if (rp.ok && rp.value > 100) errors.push('Risk percentage cannot be more than 100.');
    let tp = null;
    if (has(i.takeProfit)) {
      const t = Calc.validatePrice(i.takeProfit, 'Take-profit');
      if (!t.ok) errors.push(t.error); else tp = t.value;
    }
    if (errors.length) return fail(errors, warnings);

    const priceRisk = Math.abs(entry.value - stop.value);
    if (priceRisk === 0) return fail(['Stop-loss equals the entry price, so price risk is zero and position size is undefined.']);
    const direction = stop.value < entry.value ? 'long' : 'short';
    if (tp !== null) {
      if (direction === 'long' && tp <= entry.value) return fail(['For a long trade (stop below entry) the take-profit must be above the entry price.']);
      if (direction === 'short' && tp >= entry.value) return fail(['For a short trade (stop above entry) the take-profit must be below the entry price.']);
    }

    const riskAmount = bal.value * rp.value / 100;
    const rewardDistance = tp !== null ? Math.abs(tp - entry.value) : null;
    const riskReward = rewardDistance !== null ? rewardDistance / priceRisk : null;
    if (rp.value > HIGH_RISK_PERCENT) warnings.push('Risk of ' + rp.value + '% of the account on one trade is high.');
    if (tp === null) notes.push('No take-profit entered, so reward and risk-to-reward are not calculated.');
    if (riskReward !== null && riskReward < 1) warnings.push('Risk-to-reward is below 1:1; the trade needs to win more than ' + Calc.formatNumber(100 / (1 + riskReward), 1) + '% of the time just to break even (before costs).');

    const res = {
      ok: true, errors: errors, warnings: warnings, notes: notes, disclaimer: DISCLAIMER,
      direction: direction, accountBalance: bal.value, riskPercent: rp.value,
      entry: entry.value, stopLoss: stop.value, takeProfit: tp,
      riskAmount: riskAmount, priceRisk: priceRisk, rewardDistance: rewardDistance, riskReward: riskReward,
      breakEvenWinRate: riskReward !== null ? 100 / (1 + riskReward) : null,
      sizingAvailable: false, brokerSpec: null,
      riskPerLot: null, lotsRaw: null, lots: null, actualRisk: null, actualRiskPercent: null, rewardAmount: null, rewardPercent: null,
      riskAtMinLot: null, riskAtMinLotPercent: null, chosen: null
    };

    // ---- broker specification
    const missing = [];
    let contract = null, rate = null, currency = null;
    if (!has(i.contractSize)) missing.push('Contract size per 1.00 lot');
    else { const c = Calc.validatePrice(i.contractSize, 'Contract size'); if (c.ok) contract = c.value; else { errors.push(c.error); } }
    if (!has(i.accountCurrency)) missing.push('Account currency');
    else {
      const cur = String(i.accountCurrency).trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur)) errors.push('Account currency must be a 3-letter code such as USD.');
      else currency = cur;
    }
    if (currency === 'USD') rate = 1;
    else if (currency) {
      if (!has(i.usdToAccountRate)) missing.push('USD to ' + currency + ' conversion rate');
      else { const r = Calc.validatePrice(i.usdToAccountRate, 'USD to account-currency rate'); if (r.ok) rate = r.value; else errors.push(r.error); }
    }
    const optional = {};
    [['lotStep', 'Volume step'], ['minLot', 'Minimum lot'], ['maxLot', 'Maximum lot']].forEach(function (p) {
      if (has(i[p[0]])) { const v = Calc.validatePrice(i[p[0]], p[1]); if (v.ok) optional[p[0]] = v.value; else errors.push(v.error); }
    });
    if (optional.minLot !== undefined && optional.maxLot !== undefined && optional.maxLot < optional.minLot) errors.push('Maximum lot is below the minimum lot.');
    let chosen = null;
    if (has(i.lots)) { const l = Calc.validatePrice(i.lots, 'Position size (lots)'); if (l.ok) chosen = l.value; else errors.push(l.error); }
    if (errors.length) return fail(errors, warnings);

    res.brokerSpec = { complete: missing.length === 0, missing: missing, contractSize: contract, accountCurrency: currency, usdToAccountRate: rate,
      lotStep: optional.lotStep || null, minLot: optional.minLot || null, maxLot: optional.maxLot || null, note: BROKER_SPEC_NOTE };
    if (missing.length) {
      warnings.push('Broker specification missing: ' + missing.join(', ') + '. Position size cannot be calculated. ' + BROKER_SPEC_NOTE);
      return res;
    }
    notes.push('XAUUSD profit and loss is quoted in USD' + (currency === 'USD' ? '.' : ', converted to ' + currency + ' at the rate you entered (' + rate + ').'));

    // ---- position size
    const perPriceUnit = contract * rate;                 // account currency gained/lost per 1.00 price move per 1.00 lot
    const riskPerLot = priceRisk * perPriceUnit;
    res.sizingAvailable = true; res.riskPerLot = riskPerLot;
    res.lotsRaw = riskAmount / riskPerLot;
    let lots = res.lotsRaw;
    if (optional.lotStep) lots = floorToStep(lots, optional.lotStep);
    else notes.push('No volume step entered: size is not rounded to a tradable increment.');
    if (optional.maxLot && lots > optional.maxLot) {
      lots = optional.maxLot;
      warnings.push('Calculated size exceeds the maximum lot; capped at ' + optional.maxLot + ', so actual risk is below your target.');
    }
    if (optional.minLot && lots < optional.minLot) {
      res.riskAtMinLot = optional.minLot * riskPerLot;
      res.riskAtMinLotPercent = res.riskAtMinLot / bal.value * 100;
      warnings.push('The risk budget is too small for the minimum lot (' + optional.minLot + '). Position size is 0; trading the minimum would risk ' +
        Calc.formatNumber(res.riskAtMinLot, 2) + ' (' + Calc.formatNumber(res.riskAtMinLotPercent, 2) + '% of the account).');
      lots = 0;
    }
    res.lots = lots;
    res.actualRisk = lots * riskPerLot;
    res.actualRiskPercent = res.actualRisk / bal.value * 100;
    if (rewardDistance !== null) {
      res.rewardAmount = lots * rewardDistance * perPriceUnit;
      res.rewardPercent = res.rewardAmount / bal.value * 100;
    }

    // ---- a size the user already chose
    if (chosen !== null) {
      const risk = chosen * riskPerLot;
      res.chosen = { lots: chosen, riskAmount: risk, riskPercent: risk / bal.value * 100, exceedsTarget: risk > riskAmount + 1e-9,
        rewardAmount: rewardDistance !== null ? chosen * rewardDistance * perPriceUnit : null };
      if (res.chosen.exceedsTarget) warnings.push('Your chosen size of ' + chosen + ' lots risks ' + Calc.formatNumber(risk, 2) + ' (' + Calc.formatNumber(res.chosen.riskPercent, 2) + '%), more than your ' + rp.value + '% target.');
      if (optional.minLot && chosen < optional.minLot) warnings.push('Your chosen size is below the broker minimum lot.');
      if (optional.maxLot && chosen > optional.maxLot) warnings.push('Your chosen size is above the broker maximum lot.');
      if (optional.lotStep && Math.abs(floorToStep(chosen, optional.lotStep) - chosen) > 1e-9) warnings.push('Your chosen size is not a multiple of the broker volume step (' + optional.lotStep + ').');
    }
    return res;
  }

  return {
    BROKER_SPEC_NOTE: BROKER_SPEC_NOTE,
    DISCLAIMER: DISCLAIMER,
    HIGH_RISK_PERCENT: HIGH_RISK_PERCENT,
    floorToStep: floorToStep,
    calculateRisk: calculateRisk
  };
});
