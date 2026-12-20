/* Mèche de minuit neutralisée (stratégie rolloverNeutral) : moteur, EA et robustesse. */
'use strict';
for (const f of ['indicators', 'expr', 'trade', 'backtest', 'french', 'mql5', 'broker']) require('../js/' + f + '.js');
const F = globalThis.Forexia;
let ok = 0, ko = 0;
const check = (cond, label) => { if (cond) ok++; else { ko++; console.log('ÉCHEC : ' + label); } };

// série H4 synthétique avec une tendance qui alterne
const bars = [], t0 = Date.UTC(2024, 0, 1) / 1000;
let p = 150, s = 1;
for (let i = 0; i < 1500; i++) {
  if (i % 60 === 0) s = Math.sin(i) > 0 ? 1 : -1;
  const o = p, c = p + s * 0.05 + Math.sin(i * 1.7) * 0.08;
  bars.push({ t: t0 + i * 14400, date: new Date((t0 + i * 14400) * 1000).toISOString().slice(0, 16).replace('T', ' '), open: o, close: c, high: Math.max(o, c) + 0.04, low: Math.min(o, c) - 0.04 });
  p = c;
}
const strat = { name: 'T', longEntry: 'ADX(14) > 22 AND CLOSE > EMA(20)', longExit: 'CLOSE < EMA(20)', shortEntry: '', shortExit: '', stopLossPips: 60 };
const N = F.trade.neutralBars(bars, Object.assign({}, strat, { rolloverNeutral: 1 }));
const mid = N.filter((b, i) => bars[i].t % 86400 === 0);
check(mid.length === 250 && mid.every((b) => b.high === Math.max(b.open, b.close) && b.low === Math.min(b.open, b.close)), 'bougie de 00:00 réduite à son corps');
check(N.every((b, i) => bars[i].t % 86400 === 0 || b === bars[i]), 'autres bougies inchangées');
check(F.trade.neutralBars(bars, strat) === bars, 'sans l\'option : bougies d\'origine');
const d1 = bars.slice(0, 50).map((b, i) => Object.assign({}, b, { t: t0 + i * 86400 }));
check(F.trade.neutralBars(d1, { rolloverNeutral: 1 }) === d1, 'D1 : pas de neutralisation');

// robustesse : stratégie au seuil de l'ADX (sensible aux mèches), mèches de minuit perturbées
const ctx = F.rules.makeContext(bars), adx = F.rules.evaluateSeries('ADX(14)', ctx).filter(Number.isFinite).sort((x, y) => x - y), m = adx[adx.length >> 1].toFixed(1);
const thr = { name: 'S', longEntry: 'ADX(14) > ' + m, longExit: 'ADX(14) < ' + m, shortEntry: '', shortExit: '' };
const run = (st, b) => F.backtest.runBacktest(b, st, { pair: 'USD/JPY', capital: 1000, leverage: 30, exposurePct: 50 }).stats.returnPct;
const spreadOf = (st) => { const seg = bars.slice(0, 900), base = run(st, seg); return Math.max(...[1, 2, 3, 4, 5, 6].map((sd) => Math.abs(run(st, F.broker.perturbRollover(seg, { pip: 0.01, maxPips: 8, seed: sd })) - base))); };
const sa = spreadOf(thr), sb = spreadOf(Object.assign({}, thr, { rolloverNeutral: 1 }));
check(sa > 0.1, 'sans neutralisation : le résultat bouge avec les mèches (' + sa.toFixed(2) + ' pt)');
check(sb < 1e-9, 'neutralisée : résultat identique quelles que soient les mèches de minuit (' + sb + ')');

// EA : réglage et appel FxRollover
const ea = F.mql5.generate(Object.assign({}, strat, { rolloverNeutral: 1 }), { pair: 'USD/JPY', timeframe: 'PERIOD_H4' }).code;
check(/input bool InpRolloverNeutral = true;/.test(ea) && /FxRollover\(InpRolloverNeutral, o, h, l, c, tm, n, PeriodSeconds\(InpTimeframe\)\);/.test(ea), 'EA : réglage et neutralisation avant les signaux');
check(ea.indexOf('FxRollover(InpRolloverNeutral') < ea.indexOf('FxATR(h, l, c, InpAtrPeriod, a)'), 'EA : neutralisation avant l\'ATR');
check(/input bool InpRolloverNeutral = false;/.test(F.mql5.generate(strat, { pair: 'USD/JPY' }).code), 'EA sans option : false');
check(F.mql5.parseEA(ea).strategy.rolloverNeutral === 1, 'EA relu : option retrouvée');
const cmp = F.mql5.generateComparer(Object.assign({}, strat, { rolloverNeutral: 1 }), { timeframe: 'PERIOD_H4' }).code;
check(/FxRollover\(true,/.test(cmp), 'comparateur : même neutralisation');
// français
const fr = F.french.toFrench(Object.assign({}, strat, { rolloverNeutral: 1 }));
check(/mèche de minuit neutralisée/.test(fr) && F.french.parse(fr).rolloverNeutral === 1, 'description française aller-retour');

console.log('Mèche de minuit : ' + ok + ' réussis, ' + ko + ' échoués');
process.exit(ko ? 1 : 0);
