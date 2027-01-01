/* Tests du moteur : node tests/run-tests.js */
'use strict';
const path = require('path');
for (const f of ['indicators', 'expr', 'trade', 'backtest', 'data', 'presets', 'french', 'enhancer', 'mql5', 'broker', 'advisor', 'analyzer', 'events', 'confidence', 'tracker']) require(path.join(__dirname, '..', 'js', f + '.js'));
const { indicators: I, rules: R, backtest: B, data: D, presets: P, french: FR, enhancer: E, mql5: MQ, broker: BK } = globalThis.Forexia;

let failed = 0, passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  ÉCHEC ' + name + '\n       ' + e.message); }
}
async function atest(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  ÉCHEC ' + name + '\n       ' + e.message); }
}
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' attendu ' + b + ', obtenu ' + a); }
function near(a, b, tol, msg) { if (!(Math.abs(a - b) <= tol)) throw new Error((msg || '') + ' attendu ≈' + b + ', obtenu ' + a); }
function bar(date, c, o) { o = o ?? c; return { date, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c }; }
function series(closes) { return closes.map((c, i) => bar('2024-01-' + String(i + 1).padStart(2, '0'), c, i ? closes[i - 1] : c)); }

console.log('Indicateurs');
test('SMA', () => { const s = I.sma([1, 2, 3, 4, 5], 3); eq(Number.isNaN(s[1]), true); eq(s[2], 2); eq(s[4], 4); });
test('EMA amorcée par la SMA', () => { const e = I.ema([1, 2, 3, 4, 5], 3); eq(e[2], 2); eq(e[3], 3); eq(e[4], 4); });
test('RSI de Wilder (référence classique)', () => {
  const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64];
  const r = I.rsi(c, 14);
  near(r[14], 70.46, 0.05, 'RSI[14]');
  near(r[15], 66.25, 0.05, 'RSI[15]');
});
test('RSI = 100 en hausse continue', () => { const r = I.rsi([1, 2, 3, 4, 5, 6], 3); eq(r[5], 100); });
test('MACD = EMA rapide − EMA lente', () => {
  const c = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 5) * 3);
  const m = I.macd(c, 12, 26, 9), f = I.ema(c, 12), s = I.ema(c, 26);
  near(m.macd[40], f[40] - s[40], 1e-12); near(m.hist[50], m.macd[50] - m.signal[50], 1e-12);
  eq(Number.isNaN(m.signal[25 + 7]), true); eq(Number.isFinite(m.signal[25 + 8]), true);
});
test('Stochastique bornée 0–100', () => {
  const c = Array.from({ length: 50 }, (_, i) => 1 + Math.sin(i) * 0.1);
  const st = I.stochastic(c, c, c, 14, 3, 3);
  for (const v of st.k.concat(st.d)) if (Number.isFinite(v) && (v < 0 || v > 100)) throw new Error('hors bornes ' + v);
});
test('Bollinger symétrique', () => {
  const b = I.bollinger([1, 2, 3, 4, 5], 5, 2); near(b.upper[4] - b.middle[4], b.middle[4] - b.lower[4], 1e-12); eq(b.middle[4], 3);
});

console.log('Langage de règles');
const ctx = R.makeContext(series([1, 2, 3, 4, 5, 4, 3, 2, 3, 4]));
test('Comparaison simple', () => { const s = R.evaluateRule('CLOSE > 3', ctx); eq(s.filter(Boolean).length, 4); });
test('AND / OR / NOT et mots français', () => {
  eq(R.evaluateRule('CLOSE > 2 ET CLOSE < 5', ctx).filter(Boolean).length, 6);
  eq(R.evaluateRule('close < 2 or close >= 5', ctx).filter(Boolean).length, 2);
  eq(R.evaluateRule('NOT (CLOSE > 3)', ctx).filter(Boolean).length, 6);
});
test('CROSS_UP / CROSS_DOWN', () => {
  const up = R.evaluateRule('CROSS_UP(CLOSE, 3.5)', ctx), dn = R.evaluateRule('CROSS_DOWN(CLOSE, 3.5)', ctx);
  eq(up.map(Number).join(''), '0001000001'); eq(dn.map(Number).join(''), '0000001000');
});
test('Indicateur sur indicateur + arithmétique', () => {
  eq(R.validate('SMA(RSI(14), 9) > 50 AND (CLOSE - SMA(20)) / ATR(14) > 1'), null);
});
test('Paramètres par défaut', () => { eq(R.validate('RSI < 30 AND MACD > MACD_SIGNAL'), null); });
test('Erreurs lisibles', () => {
  if (!/inconnue/.test(R.validate('FOO(3) > 1'))) throw new Error('fonction inconnue non détectée');
  if (!R.validate('RSI(14) >')) throw new Error('règle incomplète non détectée');
  if (!R.validate('SMA(0) > 1')) throw new Error('période 0 non détectée');
});
test('Tous les modèles de stratégie sont valides', () => {
  for (const p of P.list) for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) {
    const err = R.validate(p[k]); if (err) throw new Error(p.name + ' / ' + k + ' : ' + err);
  }
});

console.log('Indicateurs 1.2');
function hourly(n, f) {
  const out = []; let p = 1.1;
  for (let i = 0; i < n; i++) { const o = p; p = f ? f(i, p) : p * (1 + Math.sin(i / 7) * 0.002); out.push({ t: 1704067200 + i * 3600, open: o, high: Math.max(o, p) + 0.0005, low: Math.min(o, p) - 0.0005, close: p }); }
  return out;
}
test('Unité supérieure (@H4) : dernière bougie H4 close, jamais la bougie en cours', () => {
  const bars = hourly(40), ctx = R.makeContext(bars);
  const v = R.evaluateSeries('CLOSE@H4', ctx);
  for (let i = 0; i < 40; i++) {
    const bucket = Math.floor(bars[i].t / 14400), lastOfBucket = i + 1 < 40 && Math.floor(bars[i + 1].t / 14400) !== bucket;
    // bougie H4 close à i : celle de i si i est sa dernière heure, sinon la précédente
    let j = lastOfBucket ? i : i - (i % 4) - 1;
    const expect = j >= 0 ? bars[j].close : NaN;
    if (!(Number.isNaN(expect) ? Number.isNaN(v[i]) : Math.abs(v[i] - expect) < 1e-12)) throw new Error('bougie ' + i + ' : ' + v[i] + ' au lieu de ' + expect);
  }
  // la dernière bougie : close seulement si on sait que la suivante ouvre une nouvelle H4
  eq(Number.isNaN(R.evaluateSeries('CLOSE@H4', R.makeContext(bars.slice(0, 4)))[3]), true);
  near(R.evaluateSeries('CLOSE@H4', R.makeContext(bars.slice(0, 4), { nextTime: bars[4].t }))[3], bars[3].close, 1e-12);
  // modifier une bougie future ne change rien au passé
  const a = R.evaluateSeries('RSI(3)@H4', R.makeContext(bars)), changed = bars.map((b, i) => (i === 30 ? Object.assign({}, b, { close: 5 }) : b));
  const b = R.evaluateSeries('RSI(3)@H4', R.makeContext(changed));
  for (let i = 0; i < 30; i++) if (!(a[i] === b[i] || (Number.isNaN(a[i]) && Number.isNaN(b[i])))) throw new Error('regard vers le futur à ' + i);
});
test('Pivots : calculés sur la journée précédente', () => {
  const bars = hourly(60), ctx = R.makeContext(bars), P = R.evaluateSeries('PIVOT', ctx);
  const d0 = bars.filter((b) => Math.floor(b.t / 86400) === Math.floor(bars[0].t / 86400));
  const H = Math.max(...d0.map((b) => b.high)), L = Math.min(...d0.map((b) => b.low)), C = d0[d0.length - 1].close;
  eq(Number.isNaN(P[0]), true); near(P[24], (H + L + C) / 3, 1e-12);
});
test('Divergence haussière : prix plus bas, oscillateur plus haut', () => {
  const low = [10, 9, 8, 7, 8, 9, 9.5, 9, 8.5, 6.5], osc = [50, 40, 30, 20, 30, 40, 45, 40, 35, 25];
  const d = I.divergence(low, osc, 5, 1);
  eq(d[9], 1); eq(I.divergence(low, osc.map((x, i) => (i === 9 ? 15 : x)), 5, 1)[9], 0);
});
test('ADX, SuperTrend, SAR parabolique, Ichimoku, Donchian, Keltner : valeurs cohérentes', () => {
  const up = hourly(200, (i, p) => p * 1.001), ctx = R.makeContext(up); // forte hausse continue
  const last = (e) => { const v = R.evaluateSeries(e, ctx); return v[v.length - 1]; };
  if (!(last('ADX(14)') > 50 && last('PLUS_DI(14)') > last('MINUS_DI(14)'))) throw new Error('ADX');
  eq(last('SUPERTREND_DIR(10,3)'), 1); if (!(last('SUPERTREND(10,3)') < last('CLOSE'))) throw new Error('SuperTrend');
  if (!(last('PSAR()') < last('LOW'))) throw new Error('SAR');
  if (!(last('TENKAN(9)') > last('KIJUN(26)') && last('CLOSE') > last('SENKOU_A(9,26)'))) throw new Error('Ichimoku');
  near(last('DONCHIAN_UPPER(20)'), Math.max(...up.slice(-20).map((b) => b.high)), 1e-12);
  if (!(last('KELTNER_UPPER(20,2,10)') > last('KELTNER_MIDDLE(20,2,10)'))) throw new Error('Keltner');
  if (!(last('SLOPE(EMA(50), 5)') > 0)) throw new Error('pente');
});
test('Heure, jour de la semaine, figures de bougies', () => {
  const ctx = R.makeContext(hourly(30));
  eq(R.evaluateSeries('HOUR', ctx)[5], 5); eq(R.evaluateSeries('WEEKDAY', ctx)[0], 1); // 1er janvier 2024 = lundi
  const eng = [{ t: 0, open: 1.10, high: 1.11, low: 1.09, close: 1.095 }, { t: 3600, open: 1.094, high: 1.12, low: 1.093, close: 1.115 }];
  eq(R.evaluateRule('BULL_ENGULF', R.makeContext(eng))[1], true);
});

test('LINE : ligne de tendance dessinée (prolongée à droite, rien avant le 1er point)', () => {
  const bars = series([1, 1, 1, 1, 1]), ctx = R.makeContext(bars), t = ctx.t;
  const v = R.evaluateSeries('LINE(' + t[1] + ', 1.0, ' + t[3] + ', 1.2)', ctx);
  eq(Number.isNaN(v[0]), true); near(v[1], 1, 1e-12); near(v[2], 1.1, 1e-12); near(v[4], 1.3, 1e-12);
  if (!R.validate('CLOSE > LINE(' + t[3] + ', 1, ' + t[1] + ', 2)')) throw new Error('2e point avant le 1er accepté');
});
console.log('Indicateurs 1.3');
test('WMA et moyenne de Hull (sans retard sur une droite)', () => {
  near(I.wma([1, 2, 3, 4, 5], 3)[4], 26 / 6, 1e-12);
  const line = Array.from({ length: 20 }, (_, i) => i + 1);
  near(I.hma(line, 4)[19], 20, 1e-9, 'HMA(4) sur une droite');
});
test('Efficiency Ratio : 1 en ligne droite, 0 en aller-retour', () => {
  eq(I.efficiency([1, 2, 3, 4, 5, 6], 5)[5], 1);
  eq(I.efficiency([1, 2, 1, 2, 1, 2, 1], 6)[6], 0);
});
test('Aroon : 100 quand le plus haut est la dernière bougie', () => {
  const h = [1, 2, 3, 2, 1, 5], l = [0, 1, 2, 1, 1, 4];
  const a = I.aroon(h, l, 5);
  eq(a.up[5], 100); eq(a.down[5], 0); eq(a.osc[5], 100);
});
test('Choppiness, Squeeze, %B, Chandelier, Fisher, Connors RSI : bornes et formules', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const b = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const h = b.map((x) => x.high), l = b.map((x) => x.low), c = b.map((x) => x.close);
  const fin = (arr) => arr.filter(Number.isFinite);
  const ch = fin(I.choppiness(h, l, c, 14)); if (!ch.length || ch.some((v) => v < 0 || v > 100)) throw new Error('CHOP hors de 0-100');
  const sq = fin(I.squeeze(h, l, c, 20, 2, 1.5)); if (!sq.length || sq.some((v) => v !== 0 && v !== 1)) throw new Error('SQUEEZE pas 0/1');
  const cr = fin(I.connorsRsi(c, 3, 2, 100)); if (!cr.length || cr.some((v) => v < 0 || v > 100)) throw new Error('CRSI hors de 0-100');
  const fi = fin(I.fisher(h, l, 10)); if (!fi.length || fi.some((v) => Math.abs(v) > 10)) throw new Error('Fisher hors bornes');
  const bb = I.bollinger(c, 20, 2), x = I.bbExtra(c, 20, 2), i = c.length - 1;
  near(x.pctb[i], (c[i] - bb.lower[i]) / (bb.upper[i] - bb.lower[i]), 1e-12, '%B');
  near(x.width[i], ((bb.upper[i] - bb.lower[i]) / bb.middle[i]) * 100, 1e-12, 'largeur');
  const ce = I.chandelier(h, l, c, 22, 3), a = I.atr(h, l, c, 22);
  near(ce.long[i], I.highest(h, 22)[i] - 3 * a[i], 1e-12, 'chandelier achat');
  near(ce.short[i], I.lowest(l, 22)[i] + 3 * a[i], 1e-12, 'chandelier vente');
  const ctx = R.makeContext(b);
  for (const f of ['FISHER(10)', 'CRSI(3,2,100)', 'AROON_OSC(25)', 'VI_PLUS(14) - VI_MINUS(14)', 'HMA(20)', 'WMA(RSI(14), 9)', 'ER(10)', 'CHOP(14)', 'SQUEEZE(20,2,1.5)', 'BB_WIDTH(20,2)', 'BB_PCTB(20,2)', 'CHANDELIER_LONG(22,3)'])
    if (!Number.isFinite(R.evaluateSeries(f, ctx)[i])) throw new Error('règle sans valeur : ' + f);
});
test('Indicateurs 1.3 en français (et « dans le cas inverse »)', () => {
  const r = FR.parse("Acheter quand le Fisher 10 passe au-dessus de 0 et que le Choppiness 14 est en dessous de 50. Vendre dans le cas inverse. Sortir de l'achat quand le prix passe sous le chandelier d'achat.");
  eq(r.longEntry, 'CROSS_UP(FISHER(10), 0) AND CHOP(14) < 50');
  eq(r.shortEntry, 'CROSS_DOWN(FISHER(10), 0) AND CHOP(14) < 50');
  eq(r.longExit, 'CROSS_DOWN(CLOSE, CHANDELIER_LONG(22,3))');
  const v = FR.parse('Acheter quand le VI+ 14 est au-dessus du VI- 14 et que le %B de Bollinger est en dessous de 0.2. Vendre dans le cas inverse.');
  eq(v.shortEntry, 'VI_MINUS(14) > VI_PLUS(14) AND BB_PCTB(20,2) > 0.8');
  eq(FR.parse('Acheter quand le Connors RSI est survendu. Vendre dans le cas inverse.').shortEntry, 'CRSI(3,2,100) > 70');
});

console.log('Backtest');
const base = { capital: 10000, leverage: 10, exposurePct: 100, spreadPips: 0, pair: 'EUR/USD', startIndex: 1 };
test('Achat exécuté à l\'ouverture suivante, soldé en fin de période', () => {
  const bars = series([1.0, 1.0, 1.0, 1.1, 1.1]);
  const r = B.runBacktest(bars, { longEntry: 'CLOSE >= 1 AND CLOSE < 1.05' }, base);
  eq(r.trades.length, 1); eq(r.trades[0].entryIndex, 2); eq(r.trades[0].reason, 'Fin de période');
  // notionnel 100 000, +10 % => +10 000
  near(r.stats.finalEquity, 20000, 1e-6);
});
test('Levier appliqué et spread déduit', () => {
  const bars = series([1, 1, 1, 1.01, 1.01]);
  const r = B.runBacktest(bars, { longEntry: 'CLOSE < 1.005' }, Object.assign({}, base, { spreadPips: 1 }));
  // notionnel 100 000 ; gain 1 % = 1000 ; spread 1 pip = 0.0001/1 * 100 000 = 10
  near(r.stats.netProfit, 990, 1e-6);
});
test('Vente à découvert gagnante en baisse', () => {
  const bars = series([1, 1, 1, 0.9, 0.9]);
  const r = B.runBacktest(bars, { shortEntry: 'CLOSE > 0.95' }, base);
  eq(r.trades[0].dir, -1); near(r.stats.netProfit, 10000, 1e-6); // notionnel 100 000 × 10 %
});
test('Stop-loss en pips', () => {
  const bars = series([1, 1, 1, 0.99, 0.98]);
  const r = B.runBacktest(bars, { longEntry: 'CLOSE >= 1', stopLossPips: 50 }, base);
  eq(r.trades[0].reason, 'Stop-loss'); near(r.trades[0].exitPrice, 0.995, 1e-12);
});
test('Take-profit en pips', () => {
  const bars = series([1, 1, 1, 1.02, 1.03]);
  const r = B.runBacktest(bars, { longEntry: 'CLOSE <= 1', takeProfitPips: 100 }, base);
  eq(r.trades[0].reason, 'Take-profit'); near(r.trades[0].exitPrice, 1.01, 1e-12);
});
test('Margin call avec fort levier', () => {
  const bars = series([1, 1, 1, 0.98, 0.97]);
  const r = B.runBacktest(bars, { longEntry: 'CLOSE >= 1' }, Object.assign({}, base, { leverage: 100 }));
  eq(r.trades[0].reason, 'Margin call');
  near(r.stats.finalEquity, 5000, 1e-6); // clôture à 50 % de la marge (10 000)
});
test('Signal opposé : retournement de position', () => {
  const bars = series([1, 1, 1.1, 1.2, 1.1, 1.0, 1.0]);
  const r = B.runBacktest(bars, { longEntry: 'CROSS_UP(CLOSE, 1.05)', shortEntry: 'CROSS_DOWN(CLOSE, 1.15)' }, base);
  eq(r.trades.length, 2); eq(r.trades[0].dir, 1); eq(r.trades[1].dir, -1); eq(r.trades[1].entryIndex, r.trades[0].exitIndex);
});
test('Stratégie sur données simulées : statistiques cohérentes', () => {
  const to = new Date('2025-06-30'), rg = D.periodRange('2y', to);
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  for (const p of P.list) {
    const r = B.runBacktest(bars, p, Object.assign({}, base, { startIndex: D.indexFrom(bars, rg.start), spreadPips: 1 }));
    const s = r.stats;
    near(s.finalEquity, s.initialCapital + r.trades.reduce((a, t) => a + t.pnl, 0), 1e-6, p.name + ' : somme des trades');
    eq(s.wins + s.losses, s.trades);
    if (s.maxDrawdownPct < 0 || s.maxDrawdownPct > 100) throw new Error('drawdown invalide');
  }
});

test('Retrait fictif : gain retiré au seuil, compte remis au capital, total conservé', () => {
  // +10 % par trade : 10 000 -> 11 000 -> 12 100 (≥ +20 % ? non : 21 %, oui) …
  const closes = [1, 1, 1, 1.01, 1.01, 1.0201, 1.0201, 1.030301, 1.030301];
  const bars = series(closes);
  const strat = { longEntry: 'CLOSE == PREV(CLOSE, 1)', longExit: 'CLOSE > PREV(CLOSE, 1)' };
  const set = Object.assign({}, base, { withdrawPct: 20, withdrawShare: 100 });
  const r = B.runBacktest(bars, strat, set), plain = B.runBacktest(bars, strat, base);
  eq(r.withdrawals.length, 1); near(r.withdrawals[0].amount, 2100, 1e-6); near(r.withdrawals[0].accountAfter, 10000, 1e-6);
  near(r.stats.totalWithdrawn, 2100, 1e-6);
  // après le retrait, le trade suivant est plus petit : +1 000 au lieu de +1 210
  near(r.stats.finalAccount, 11000, 1e-6); near(r.stats.finalEquity, 13100, 1e-6);
  near(plain.stats.finalEquity, 13310, 1e-6);
  near(r.stats.finalEquity, base.capital + r.trades.reduce((a, t) => a + t.pnl, 0), 1e-6);
  const half = B.runBacktest(bars, strat, Object.assign({}, set, { withdrawShare: 50 }));
  near(half.withdrawals[0].amount, 1050, 1e-6);
});
test('Retrait fictif : aussi dans le moteur courtier', () => {
  const bars = [1, 1, 1, 1.01, 1.01, 1.0201, 1.0201].map((c, i, a) => ({ date: '2024-01-0' + (i + 1), t: 1704067200 + i * 86400, open: i ? a[i - 1] : c, high: Math.max(c, i ? a[i - 1] : c), low: Math.min(c, i ? a[i - 1] : c), close: c, spread: 0 }));
  const spec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 1e-9, volumeStep: 1e-9, volumeMax: 1e9, swapMode: 0 };
  const r = BK.runBrokerBacktest(bars, { longEntry: 'CLOSE == PREV(CLOSE, 1)', longExit: 'CLOSE > PREV(CLOSE, 1)' },
    { capital: 10000, leverage: 10, exposurePct: 100, sizing: 'backtest', maxLots: 1e9, maxSpreadPips: 0, startIndex: 1, withdrawPct: 15 }, { spec });
  // limite de 90 % de la marge (comme l'EA) : +9 % par trade -> 10 000 -> 10 900 -> 11 881 ≥ 11 500 -> 1 881 retirés
  eq(r.withdrawals.length, 1); near(r.stats.totalWithdrawn, 1881, 1e-3); near(r.stats.finalAccount, 10000, 1e-3);
});

test('Retrait « dès le seuil » : position clôturée quand le compte atteint +2 %', () => {
  const bars = series([1, 1, 1, 1.05, 1.10, 1.10]);
  const strat = { longEntry: 'CLOSE == 1' };
  const set = Object.assign({}, base, { withdrawPct: 2, withdrawWhen: 'immediate' });
  const r = B.runBacktest(bars, strat, set);
  eq(r.trades[0].reason, 'Retrait'); near(r.trades[0].exitPrice, 1.002, 1e-12);
  eq(r.withdrawals.length, 1); near(r.withdrawals[0].amount, 200, 1e-6); near(r.stats.finalEquity, 10200, 1e-6);
  near(r.stats.finalAccount, 10000, 1e-6); // retrait immédiat, compte remis à niveau tout de suite
  // arrondi : seuil atteint à 1e-12 près -> retrait quand même
  const close = B.makeWithdrawals({ capital: 100, withdrawPct: 2 }, [{ date: 'x' }]);
  let taken = 0; close.check(0, 101.99999999999, (a) => { taken = a; }); if (!(taken > 1.99)) throw new Error('retrait manqué à cause de l\'arrondi');
  // mode par défaut : retrait seulement à la clôture du trade (ici en fin de période, à +10 %)
  const late = B.runBacktest(bars, strat, Object.assign({}, set, { withdrawWhen: 'close' }));
  eq(late.trades[0].reason, 'Fin de période'); near(late.withdrawals[0].amount, 10000, 1e-6);
  // le take-profit plus proche de l'entrée passe avant le seuil
  const tp = B.runBacktest(bars, Object.assign({}, strat, { takeProfitPips: 10 }), set);
  eq(tp.trades[0].reason, 'Take-profit');
  // moteur courtier
  const bb = bars.map((b, i) => Object.assign({}, b, { t: 1704067200 + i * 86400, spread: 0 }));
  const spec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 1e-9, volumeStep: 1e-9, volumeMax: 1e9, swapMode: 0 };
  const rb = BK.runBrokerBacktest(bb, strat, { capital: 10000, leverage: 10, exposurePct: 50, sizing: 'backtest', maxLots: 1e9, maxSpreadPips: 0, startIndex: 1, withdrawPct: 2, withdrawWhen: 'immediate' }, { spec });
  eq(rb.trades[0].reason, 'Retrait'); near(rb.withdrawals[0].amount, 200, 1e-6);
});

console.log('Gestion des trades 1.2');
// bougies explicites : [open, high, low, close]
function ohlc(rows) { return rows.map((r, i) => ({ date: '2024-02-' + String(i + 1).padStart(2, '0'), open: r[0], high: r[1], low: r[2], close: r[3] })); }
const brokerSpec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 1e-9, volumeStep: 1e-9, volumeMax: 1e9, swapMode: 0 };
const brokerSet = { capital: 10000, leverage: 10, exposurePct: 100, sizing: 'backtest', maxLots: 1e9, maxSpreadPips: 0, startIndex: 1 };
const withT = (bars) => bars.map((b, i) => Object.assign({}, b, { t: 1706745600 + i * 86400, spread: 0 }));
test('Distances en pips ou en multiples d\'ATR', () => {
  const T = globalThis.Forexia.trade;
  const d = T.distances({ stopLossPips: 20, stopAtr: 2, takeProfitPips: 50, trailPips: 10 }, 0.0015, 0.0001);
  near(d.sl, 0.003, 1e-12); near(d.tp, 0.005, 1e-12); near(d.trail, 0.001, 1e-12); eq(d.be, 0);
  // ATR indisponible : retour aux pips
  near(T.distances({ stopLossPips: 20, stopAtr: 2 }, NaN, 0.0001).sl, 0.002, 1e-12);
});
test('Stop suiveur, passage à l\'équilibre, durée maximale (moteur standard)', () => {
  const rows = [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1.01, 1, 1.01], [1.01, 1.03, 1.01, 1.03], [1.03, 1.03, 1.025, 1.028], [1.028, 1.028, 0.99, 0.99], [0.99, 0.99, 0.99, 0.99]];
  const bars = ohlc(rows), strat = { longEntry: 'PREV(CLOSE, 1) == 1 AND CLOSE == 1' };
  const set = Object.assign({}, base, { exposurePct: 10 });
  const tr = B.runBacktest(bars, Object.assign({}, strat, { trailPips: 100 }), set).trades[0];
  eq(tr.reason, 'Stop-loss'); eq(tr.entryIndex, 2); near(tr.exitPrice, 1.02, 1e-12);
  const be = B.runBacktest(bars, Object.assign({}, strat, { breakevenPips: 200 }), set).trades[0];
  eq(be.reason, 'Stop-loss'); near(be.exitPrice, 1, 1e-12);
  const none = B.runBacktest(bars, strat, set).trades[0];
  eq(none.reason, 'Fin de période');
  const mb = B.runBacktest(bars, Object.assign({}, strat, { maxBars: 2 }), set).trades[0];
  eq(mb.reason, 'Durée max'); eq(mb.exitIndex - mb.entryIndex, 2);
});
test('Mêmes règles dans le moteur courtier', () => {
  const rows = [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1.01, 1, 1.01], [1.01, 1.03, 1.01, 1.03], [1.03, 1.03, 1.025, 1.028], [1.028, 1.028, 0.99, 0.99], [0.99, 0.99, 0.99, 0.99]];
  const bars = withT(ohlc(rows)), strat = { longEntry: 'PREV(CLOSE, 1) == 1 AND CLOSE == 1' };
  const run = (x) => BK.runBrokerBacktest(bars, Object.assign({}, strat, x), Object.assign({}, brokerSet, { exposurePct: 10 }), { spec: brokerSpec }).trades[0];
  const tr = run({ trailPips: 100 }); eq(tr.reason, 'Stop-loss'); near(tr.exitPrice, 1.02, 1e-9);
  const be = run({ breakevenPips: 200 }); near(be.exitPrice, 1, 1e-9);
  const mb = run({ maxBars: 2 }); eq(mb.reason, 'Durée max'); eq(mb.exitIndex - mb.entryIndex, 2);
});
test('Stops en multiples d\'ATR', () => {
  // ATR(2) constant = 0.01 ; stop à 1 ATR sous l'entrée
  const rows = []; for (let i = 0; i < 8; i++) rows.push([1, 1.005, 0.995, 1]);
  rows.push([1, 1.0, 0.985, 0.985], [0.985, 0.985, 0.985, 0.985]);
  const r = B.runBacktest(ohlc(rows), { longEntry: 'DAY == 5', stopAtr: 1, atrPeriod: 2 }, Object.assign({}, base, { exposurePct: 10 }));
  eq(r.trades[0].reason, 'Stop-loss'); near(r.trades[0].exitPrice, 0.99, 1e-9);
});
test('Pause après des pertes consécutives', () => {
  const T = globalThis.Forexia.trade;
  const p = T.makePause({ pauseLosses: 2, pauseBars: 3 });
  p.onClose(5, -1); eq(p.blocked(6), false); p.onClose(7, -1);
  eq(p.blocked(8), true); eq(p.blocked(10), true); eq(p.blocked(11), false);
  p.onClose(12, -1); p.onClose(13, 5); p.onClose(14, -1); eq(p.blocked(15), false);
  // dans le moteur : la perte suivante bloque les entrées et l'indique dans le diagnostic
  const rows = [[1, 1, 1, 1]]; for (let i = 0; i < 12; i++) rows.push(i % 2 ? [0.99, 1, 0.99, 1] : [1, 1, 0.99, 0.99]);
  const r = B.runBacktest(ohlc(rows), { longEntry: 'CLOSE == 1', longExit: 'CLOSE < 1', pauseLosses: 1, pauseBars: 3 }, Object.assign({}, base, { exposurePct: 10 }));
  if (!(r.diag.paused > 0)) throw new Error('aucune entrée bloquée');
  const free = B.runBacktest(ohlc(rows), { longEntry: 'CLOSE == 1', longExit: 'CLOSE < 1' }, Object.assign({}, base, { exposurePct: 10 }));
  if (!(r.trades.length < free.trades.length)) throw new Error('la pause ne réduit pas le nombre de trades');
});
test('Calendrier économique : entrée bloquée ou position fermée', () => {
  const bars = series([1, 1, 1, 1.01, 1.02, 1.03, 1.03]);
  const t0 = Date.parse('2024-01-04T00:00:00Z') / 1000; // jour de l'entrée
  const strat = { longEntry: 'DAY == 3' };
  const blocked = B.runBacktest(bars, strat, Object.assign({}, base, { news: { times: [t0 + 14 * 3600], before: 30, after: 30, mode: 'block' } }));
  eq(blocked.trades.length, 0); eq(blocked.diag.newsBlocked, 1);
  // annonce la veille à 23h50, fenêtre de 30 min après : touche aussi le jour d'entrée
  eq(B.runBacktest(bars, strat, Object.assign({}, base, { news: { times: [t0 - 600], before: 0, after: 30 } })).trades.length, 0);
  eq(B.runBacktest(bars, strat, Object.assign({}, base, { news: { times: [t0 - 3600], before: 0, after: 30 } })).trades.length, 1);
  const closed = B.runBacktest(bars, strat, Object.assign({}, base, { news: { times: [t0 + 86400 * 2 + 3600], before: 30, after: 30, mode: 'close' } }));
  eq(closed.trades[0].reason, 'Annonce'); eq(closed.trades[0].exitIndex, 5);
  const bb = withT(bars).map((b, i) => Object.assign(b, { t: Date.parse(b.date + 'T00:00:00Z') / 1000 }));
  const rb = BK.runBrokerBacktest(bb, strat, Object.assign({}, brokerSet, { news: { times: [t0 + 86400 * 2 + 3600], before: 30, after: 30, mode: 'close' } }), { spec: brokerSpec });
  eq(rb.trades[0].reason, 'Annonce'); eq(rb.trades[0].exitIndex, 5);
});
test('Perte maximale : position fermée au niveau, puis plus aucun trade (deux moteurs)', () => {
  const rows = [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 0.9, 0.92], [0.92, 1, 0.92, 1], [1, 1, 1, 1], [1, 1, 1, 1]];
  const strat = { longEntry: 'CLOSE == 1' };
  const r = B.runBacktest(ohlc(rows), strat, Object.assign({}, base, { maxLossPct: 30 }));
  eq(r.trades.length, 1); eq(r.trades[0].reason, 'Perte maximale'); near(r.trades[0].exitPrice, 0.97, 1e-9);
  near(r.stats.returnPct, -30, 1e-6); eq(r.stats.maxLossHit.date, '2024-02-03');
  eq(B.runBacktest(ohlc(rows), strat, base).trades.length > 1, true); // sans perte maximale : il continue
  const rb = BK.runBrokerBacktest(withT(ohlc(rows)), strat, Object.assign({}, brokerSet, { maxLossPct: 30 }), { spec: brokerSpec });
  eq(rb.trades.length, 1); eq(rb.trades[0].reason, 'Perte maximale'); near(rb.trades[0].exitPrice, 1 - 3000 / 90000, 1e-5); // 0,9 lot (90 % de la marge libre) near(rb.stats.returnPct, -30, 1e-6);
});
test('Commission par lot et taille au risque (moteur standard)', () => {
  const rows = [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 0.99, 0.99], [0.99, 0.99, 0.99, 0.99]];
  const strat = { longEntry: 'DAY == 2', stopLossPips: 50 };
  const r = B.runBacktest(ohlc(rows), strat, Object.assign({}, base, { sizing: 'risk', riskPct: 2 }));
  near(r.trades[0].pnl, -200, 1e-6); near(r.trades[0].lots, 0.4, 1e-9);
  const c = B.runBacktest(ohlc(rows), strat, Object.assign({}, base, { sizing: 'risk', riskPct: 2, commissionPerLot: 7 }));
  near(c.trades[0].pnl, -202.8, 1e-6);
  const f = B.runBacktest(ohlc(rows), strat, Object.assign({}, base, { sizing: 'fixed', fixedLots: 0.5 }));
  near(f.trades[0].pnl, -250, 1e-6);
  const rb = BK.runBrokerBacktest(withT(ohlc(rows)), strat, Object.assign({}, brokerSet, { sizing: 'risk', riskPct: 2, commissionPerLot: 7 }), { spec: brokerSpec });
  near(rb.trades[0].pnl, -202.8, 1e-6);
});

test('Retrait régulier : mensuel, tous les X jours, % / somme / excédent', () => {
  // 90 jours plats à 1 : aucun trade, compte constant 10 000
  const bars = []; for (let i = 0; i < 92; i++) { const d = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10); bars.push({ date: d, open: 1, high: 1, low: 1, close: 1 }); }
  const run = (x) => B.runBacktest(bars, { longEntry: 'CLOSE > 2' }, Object.assign({}, base, { startIndex: 0, withdrawMode: 'periodic' }, x));
  const m = run({ withdrawEvery: 'month', withdrawType: 'fixed', withdrawValue: 500 });
  eq(m.withdrawals.length, 3); eq(m.withdrawals[0].date, '2024-02-01'); near(m.stats.totalWithdrawn, 1500, 1e-9); near(m.stats.finalAccount, 8500, 1e-9);
  near(m.stats.finalEquity, 10000, 1e-9); // compte + retraits
  const p = run({ withdrawEvery: 'month', withdrawType: 'pct', withdrawValue: 10 });
  near(p.withdrawals[1].amount, 900, 1e-9);
  const d = run({ withdrawEvery: 'days', withdrawDays: 5, withdrawType: 'fixed', withdrawValue: 100 }); // 5 -> 15 jours minimum
  eq(d.withdrawals.length, 6); eq(d.withdrawals[0].date, '2024-01-17'); // départ le 02/01 (première bougie testée)
  eq(run({ withdrawEvery: 'month', withdrawType: 'excess', withdrawValue: 50 }).withdrawals.length, 0); // pas d'excédent
  // excédent : +10 % puis retrait de la moitié du gain au 1er du mois
  const up = bars.map((b, i) => Object.assign({}, b, { open: i > 20 ? 1.01 : 1, high: i > 20 ? 1.01 : 1, close: i >= 20 ? 1.01 : 1 }));
  const e = B.runBacktest(up, { longEntry: 'DAY == 2 AND MONTH == 1', longExit: 'DAY == 25' }, Object.assign({}, base, { startIndex: 0, withdrawMode: 'periodic', withdrawEvery: 'month', withdrawType: 'excess', withdrawValue: 50 }));
  near(e.withdrawals[0].amount, 500, 1e-6); eq(e.withdrawals[0].date, '2024-02-01');
  // marge entièrement bloquée (exposition 100 %) : le retrait du 1er février attend la clôture du 10 février
  const held = B.runBacktest(bars, { longEntry: 'DAY == 20 AND MONTH == 1', longExit: 'DAY == 9 AND MONTH == 2' }, Object.assign({}, base, { startIndex: 0, withdrawMode: 'periodic', withdrawEvery: 'month', withdrawType: 'fixed', withdrawValue: 300 }));
  eq(held.withdrawals[0].date, '2024-02-10'); near(held.withdrawals[0].amount, 300, 1e-9);
  // moteur courtier : marge bloquée non retirée
  const bb = bars.map((b) => Object.assign({}, b, { t: Date.parse(b.date + 'T00:00:00Z') / 1000, spread: 0 }));
  const spec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 1e-9, volumeStep: 1e-9, volumeMax: 1e9, swapMode: 0 };
  const rb = BK.runBrokerBacktest(bb, { longEntry: 'CLOSE > 2' }, { capital: 10000, leverage: 10, sizing: 'fixed', fixedLots: 0.1, maxLots: 1, maxSpreadPips: 0, startIndex: 1,
    withdrawMode: 'periodic', withdrawEvery: 'month', withdrawType: 'pct', withdrawValue: 100 }, { spec });
  near(rb.withdrawals[0].amount, 10000, 1e-6);
});

test('Recommandations : meilleure stratégie, paire, horizon, retrait', () => {
  const A = globalThis.Forexia.advisor;
  const mk = (name, pair, from, to, ret, dd, w) => ({ name, pair, from, to, returnPct: ret, maxDrawdownPct: dd, data: 'Cours BCE', leverage: 10, withdrawn: 0, config: { withdraw: w || { on: false } } });
  const list = [];
  // « Tendance » : gagne sur les longues périodes, perd sur les courtes ; « RSI » : moyen partout
  for (let k = 0; k < 6; k++) list.push(mk('Tendance', 'EUR/USD', '2019-01-01', '2021-01-01', 30 + k, 10));
  for (let k = 0; k < 2; k++) list.push(mk('Tendance', 'EUR/USD', '2022-01-01', '2022-03-01', -3 - k, 4));
  // un résultat extrême ne doit pas faire gagner une stratégie perdante la plupart du temps
  list.push(mk('Chanceuse', 'USD/JPY', '2019-01-01', '2020-01-01', 1600, 60), mk('Chanceuse', 'USD/JPY', '2020-01-01', '2021-01-01', -40, 50), mk('Chanceuse', 'USD/JPY', '2021-01-01', '2022-01-01', -45, 55));
  for (let k = 0; k < 4; k++) list.push(mk('RSI', 'GBP/USD', '2019-01-01', '2020-01-01', 2, 8, { on: true, mode: 'periodic', every: 'month', type: 'fixed', value: 100 }));
  list.push(mk('Tendance', 'GBP/USD', '2019-01-01', '2021-01-01', -20, 30));
  const r = A.analyze(list), by = (id) => r.recos.find((x) => x.id === id);
  eq(by('strategy').pick, 'Tendance'); eq(by('pair').pick, 'EUR/USD');
  eq(by('horizon').pick, A.HORIZON_LABEL.long);
  if (!by('withdraw') || !/Régulier|Sans retrait/.test(by('withdraw').pick)) throw new Error('retrait');
  eq(A.horizonOf(mk('x', 'a', '2024-01-01', '2024-03-31', 0, 0)), 'court');
  eq(A.withdrawOf(mk('x', 'a', '2024-01-01', '2024-02-01', 0, 0, { on: true, pct: 20, share: 100, when: 'immediate' })).kind, 'gain');
  eq(A.analyze([]).recos.length, 0);
});

console.log('Données');
test('CSV MT4 avec en-tête', () => {
  const rows = ['<DATE>,<TIME>,<OPEN>,<HIGH>,<LOW>,<CLOSE>'];
  for (let i = 1; i <= 31; i++) rows.push('2024.01.' + String(i).padStart(2, '0') + ',00:00,1.1,1.2,1.0,1.15');
  const b = D.parseCSV(rows.join('\n')); eq(b.length, 31); eq(b[0].date, '2024-01-01 00:00'); eq(b[0].close, 1.15);
});
test('CSV sans en-tête, séparateur ; et virgule décimale', () => {
  const rows = []; for (let i = 1; i <= 31; i++) rows.push('2024-01-' + String(i).padStart(2, '0') + ';1,1;1,2;1,0;1,15');
  eq(D.parseCSV(rows.join('\n'))[3].high, 1.2);
});

test('Période personnalisée : dates et contrôles', () => {
  const r = D.customRange('2015-03-01', '2018-06-30');
  eq(D.iso(r.start), '2015-03-01'); eq(D.iso(r.end), '2018-06-30');
  if (!(r.fetchStart < r.start)) throw new Error('pas d\'historique de préchauffage');
  for (const [a, b] of [['2020-01-01', '2019-01-01'], ['2020-01-01', '2020-01-10'], ['', '2020-01-01']]) {
    let threw = false; try { D.customRange(a, b); } catch (e) { threw = true; }
    if (!threw) throw new Error('aurait dû refuser ' + a + ' → ' + b);
  }
});

console.log('Stratégies en français');
const PHRASES = [
  ["J'achète lorsque le RSI est inférieur à 30", { longEntry: 'RSI(14) < 30' }],
  ['Achat si RSI(14) < 25 et prix > MM200', { longEntry: 'RSI(14) < 25 AND CLOSE > SMA(200)' }],
  ['Je vends quand le RSI 9 est supérieur à 75. Je sors quand le RSI repasse sous 50',
    { shortEntry: 'RSI(9) > 75', shortExit: 'CROSS_DOWN(RSI(9), 50)', longExit: 'CROSS_DOWN(RSI(9), 50)' }],
  ["Acheter dès que la MME 9 croise à la hausse la MME 21. Vendre à l'inverse. Objectif 120 pips, stop à 60 pips",
    { longEntry: 'CROSS_UP(EMA(9), EMA(21))', shortEntry: 'CROSS_DOWN(EMA(9), EMA(21))', stopLossPips: 60, takeProfitPips: 120 }],
  ["Entrer à l'achat quand le prix casse la bande de Bollinger haute", { longEntry: 'CROSS_UP(CLOSE, BB_UPPER(20,2))' }],
  ['Position longue quand le RSI est entre 40 et 60 et que le MACD est positif', { longEntry: 'RSI(14) > 40 AND RSI(14) < 60 AND MACD(12,26,9) > 0' }],
  ['Vendre quand le stochastique sort de la zone de surachat', { shortEntry: 'CROSS_DOWN(STOCH_K(14,3,3), 80)' }],
  ['Acheter quand le RSI sort de la zone de survente', { longEntry: 'CROSS_UP(RSI(14), 30)' }],
  ['Achète si le MACD croise sa ligne de signal à la hausse ou si le RSI est en zone de survente',
    { longEntry: 'CROSS_UP(MACD(12,26,9), MACD_SIGNAL(12,26,9)) OR RSI(14) < 30' }],
  ['Acheter quand le RSI 7 passe au-dessus de 20. Vendre dans le cas inverse',
    { longEntry: 'CROSS_UP(RSI(7), 20)', shortEntry: 'CROSS_DOWN(RSI(7), 80)' }],
  ['Acheter quand le prix passe sous la bande de Bollinger basse. Vendre à l\'inverse',
    { longEntry: 'CROSS_DOWN(CLOSE, BB_LOWER(20,2))', shortEntry: 'CROSS_UP(CLOSE, BB_UPPER(20,2))' }],
  ['Achat quand la moyenne mobile 50 est haussière', { longEntry: 'SMA(50) > PREV(SMA(50), 1)' }],
];
for (const [text, expected] of PHRASES) {
  test('« ' + text.slice(0, 60) + (text.length > 60 ? '…' : '') + ' »', () => {
    const r = FR.parse(text);
    if (r.warnings.length) throw new Error('avertissements : ' + r.warnings.join(' | '));
    for (const k in expected) eq(r[k], expected[k], k);
  });
}
test('Texte incompréhensible : avertissement, aucune règle', () => {
  const r = FR.parse('Acheter quand la lune est pleine');
  eq(r.longEntry, ''); if (!r.warnings.length) throw new Error('aucun avertissement');
});
test('La description française de chaque modèle donne exactement ses règles', () => {
  for (const p of P.list) {
    const r = FR.parse(p.frenchText);
    if (r.warnings.length) throw new Error(p.id + ' : ' + r.warnings.join(' | '));
    for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit', 'stopLossPips', 'takeProfitPips']) eq(r[k] || 0, p[k] || 0, p.id + '.' + k);
  }
});
test('500 stratégies aléatoires : toutes valides et testables', () => {
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const to = new Date('2025-06-30'), rg = D.periodRange('1y', to);
  const bars = D.generateSynthetic('GBP/USD', rg.fetchStart, rg.end);
  for (let i = 0; i < 500; i++) {
    const s = FR.randomStrategy(rnd);
    if (s.warnings.length) throw new Error(s.frenchText + ' → ' + s.warnings.join(' | '));
    if (!s.longEntry && !s.shortEntry) throw new Error('pas d\'entrée : ' + s.frenchText);
    for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) { const e = R.validate(s[k]); if (e) throw new Error(s[k] + ' : ' + e); }
    if (i % 25 === 0) B.runBacktest(bars, s, Object.assign({}, base, { pair: 'GBP/USD', startIndex: D.indexFrom(bars, rg.start) }));
  }
});

console.log('Réécriture, styles et améliorations');
test('Réécriture des règles stable (texte -> arbre -> texte)', () => {
  for (const t of ['(RSI(14) > 30 OR RSI(14) < 20) AND CLOSE > SMA(200)', '(CLOSE - SMA(20)) / ATR(14) > 1', 'SMA(RSI(14), 9) > 50', 'CROSS_UP(MACD(12,26,9), MACD_SIGNAL(12,26,9))']) eq(R.canonical(t), t);
});
test('Règles -> français -> règles : identiques (modèles, styles, 300 aléatoires)', () => {
  for (const p of P.list) for (const st of Object.keys(E.STYLES)) if (!E.adaptToStyle(p, st).frenchText) throw new Error(p.id + ' / ' + st);
  for (let i = 0; i < 300; i++) { const s = FR.randomStrategy(); if (!FR.toFrench(s)) throw new Error(s.longEntry); }
});
test('Styles : périodes et stops adaptés', () => {
  const ma = P.list.find((p) => p.id === 'ma');
  const sc = E.adaptToStyle(ma, 'scalping'), lg = E.adaptToStyle(ma, 'long');
  eq(sc.longEntry, 'CROSS_UP(SMA(8), SMA(20))'); eq(sc.stopLossPips, 12);
  eq(lg.longEntry, 'CROSS_UP(SMA(40), SMA(100))'); eq(lg.stopLossPips, 300);
  eq(E.adaptToStyle(sc, 'medium', { fromStyle: 'scalping' }).longEntry, 'CROSS_UP(SMA(20), SMA(50))');
  const macd = E.adaptToStyle(P.list.find((p) => p.id === 'macd'), 'scalping');
  const m = /MACD\((\d+),(\d+)/.exec(macd.longEntry); if (!(+m[1] < +m[2])) throw new Error('MACD rapide >= lente');
});
test('Périodes de 1, 2 et 3 mois', () => {
  const end = new Date('2025-06-30T00:00:00Z');
  eq(D.iso(D.periodRange('1m', end).start), '2025-05-30'); eq(D.iso(D.periodRange('3m', end).start), '2025-03-30');
});
test('Améliorer : chaque suggestion est testée, meilleure que l\'actuel, et combinable', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const set = Object.assign({}, base, { leverage: 20, spreadPips: 1, startIndex: D.indexFrom(bars, rg.start) });
  let total = 0;
  for (const p of P.list) {
    const r = E.suggest(bars, p, set, 'none');
    for (const sg of r.suggestions) {
      total++;
      const out = sg.apply({ strat: p, settings: set });
      const st = E.run(bars, out.strat, out.settings);
      near(st.returnPct, sg.stats.returnPct, 1e-9, sg.title);
      if (!sg.risk && !(E.score(st) > E.score(r.base))) throw new Error('pas une amélioration : ' + sg.title);
      if (!sg.risk && st.trades < 3) throw new Error('trop peu de trades : ' + sg.title);
      for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) { const e = R.validate(out.strat[k]); if (e) throw new Error(e); }
    }
    const c = E.combine(p, set, r.suggestions);
    if (!E.run(bars, c.strat, c.settings)) throw new Error('combinaison invalide ' + p.id);
  }
  if (!total) throw new Error('aucune suggestion');
});
test('Ma propre amélioration : ET, OU, remplacement, sorties, stop-loss', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const set = Object.assign({}, base, { startIndex: D.indexFrom(bars, rg.start) });
  const macd = P.list.find((p) => p.id === 'macd');
  const txt = 'Acheter seulement si le RSI 14 est au-dessus de 50. Vendre dans le cas inverse.';
  const and = E.customSuggestion(bars, macd, set, txt, 'and');
  const sA = and.apply({ strat: macd, settings: set }).strat;
  eq(sA.longEntry, 'CROSS_UP(MACD(12,26,9), MACD_SIGNAL(12,26,9)) AND RSI(14) > 50'); eq(sA.shortEntry, 'CROSS_DOWN(MACD(12,26,9), MACD_SIGNAL(12,26,9)) AND RSI(14) < 50');
  near(and.stats.returnPct, E.run(bars, sA, set).returnPct, 1e-9); if (!and.validation) throw new Error('pas de contrôle');
  const or = E.customSuggestion(bars, macd, set, 'Acheter quand le RSI sort de la zone de survente', 'or').apply({ strat: macd, settings: set }).strat;
  eq(or.longEntry, 'CROSS_UP(MACD(12,26,9), MACD_SIGNAL(12,26,9)) OR CROSS_UP(RSI(14), 30)'); eq(or.shortEntry, macd.shortEntry);
  const rep = E.customSuggestion(bars, macd, set, 'Acheter quand la moyenne mobile 20 passe au-dessus de la moyenne mobile 50', 'replace').apply({ strat: macd, settings: set }).strat;
  eq(rep.longEntry, 'CROSS_UP(SMA(20), SMA(50))');
  const ex = E.customSuggestion(bars, macd, set, "Sortir de l'achat quand le RSI dépasse 70. Stop loss 40 pips, take profit 90 pips", 'and').apply({ strat: macd, settings: set }).strat;
  eq(ex.longExit, 'RSI(14) > 70'); eq(ex.stopLossPips, 40); eq(ex.takeProfitPips, 90);
  const rsi = P.list.find((p) => p.id === 'rsi');
  eq(E.customSuggestion(bars, rsi, set, "Sortir de l'achat quand le prix passe sous la moyenne mobile 20", 'and').apply({ strat: rsi, settings: set }).strat.longExit, 'RSI(14) > 60 OR CROSS_DOWN(CLOSE, SMA(20))');
  const longOnly = Object.assign({}, macd, { shortEntry: '', shortExit: '' });
  const ign = E.customSuggestion(bars, longOnly, set, 'Vendre seulement si le RSI est en dessous de 50', 'and');
  if (!ign.error || !/ne prend pas de ventes/.test(ign.error)) throw new Error('vente ignorée non signalée : ' + JSON.stringify(ign.error));
  if (!E.customSuggestion(bars, macd, set, 'la lune est pleine', 'and').error) throw new Error('texte incompris accepté');
  const c = E.combine(macd, set, [and, { group: 'Stop-loss', apply: ({ strat, settings }) => ({ strat: Object.assign({}, strat, { stopLossPips: 10 }), settings }) }]);
  eq(c.strat.stopLossPips, 10); eq(c.strat.longEntry, sA.longEntry);
});
test('Améliorer : filtres 1.3 (régime, direction, Hull, compression, timing, sorties) proposés et traduisibles en EA', () => {
  const rg = D.periodRange('2y', new Date('2025-06-30'));
  const bars = D.generateSynthetic('GBP/JPY', rg.fetchStart, rg.end);
  const set = Object.assign({}, base, { leverage: 20, spreadPips: 1, startIndex: D.indexFrom(bars, rg.start) });
  const groups = new Set();
  for (const p of P.list) for (const sg of E.suggest(bars, p, set, 'none').suggestions) {
    if (!/Choppiness|Aroon|Hull|Squeeze|Fisher/.test(sg.group)) continue;
    groups.add(sg.group);
    MQ.generate(sg.apply({ strat: p, settings: set }).strat, { pair: 'GBP/JPY' });
  }
  if (groups.size < 4) throw new Error('trop peu de groupes 1.3 proposés : ' + [...groups].join(', '));
});
test('Bougies fines compactées (passerelle 1.10) : décodage exact', () => {
  const sub = BK.unpackSub({ digits: 5, t: [1700000000, 60, 60], o: [108123, 2, -1], h: [5, 0, 3], l: [1, 4, 0], c: [3, -2, 2], s: [8, 9, 10] });
  eq(sub.t.join(), '1700000000,1700000060,1700000120');
  eq(sub.open.join(), '1.08123,1.08128,1.08125'); eq(sub.high.join(), '1.08128,1.08128,1.08128');
  eq(sub.low.join(), '1.08122,1.08124,1.08125'); eq(sub.close.join(), '1.08126,1.08126,1.08127'); eq(sub.spread.join(), '8,9,10');
});
test('« Ne prendre que les achats » garde une sortie', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const macd = P.list.find((p) => p.id === 'macd');
  const r = E.suggest(bars, macd, Object.assign({}, base, { startIndex: D.indexFrom(bars, rg.start) }), 'none');
  const dir = r.suggestions.find((x) => /^dir-/.test(x.id));
  if (dir) { const o = dir.apply({ strat: macd, settings: base }).strat; if (!o.longExit && !o.shortExit) throw new Error('pas de sortie'); }
});

test('Améliorer 1.2 : note, groupes, contrôle multi-périodes et combinaison', () => {
  // note : régularité et facteur de profit comptent
  const a = { returnPct: 10, maxDrawdownPct: 4, trades: 20, months: 12, winMonthsPct: 75, profitFactor: 2 };
  const b = Object.assign({}, a, { winMonthsPct: 40, profitFactor: 1.1 });
  if (!(E.score(a) > E.score(b))) throw new Error('régularité ignorée');
  eq(E.score(Object.assign({}, a, { trades: 2 })) < -900, true);
  const rg = D.periodRange('1y', new Date('2024-12-31T00:00:00Z'));
  const bars = D.generateSynthetic('EUR/USD', new Date('2019-01-01T00:00:00Z'), rg.end);
  const start = D.indexFrom(bars, rg.start);
  const strat = { name: 't', longEntry: 'CROSS_UP(RSI(14), 30)', longExit: 'RSI(14) > 70', shortEntry: 'CROSS_DOWN(RSI(14), 70)', shortExit: 'RSI(14) < 30', stopLossPips: 50 };
  const set = { capital: 10000, leverage: 10, exposurePct: 100, spreadPips: 1, pair: 'EUR/USD', startIndex: start, timeframe: 'D1', newsCalendar: [Date.parse('2024-06-07T12:30:00Z') / 1000] };
  const r = E.suggest(bars, strat, set, 'none');
  eq(r.folds.length, 3, 'périodes de contrôle');
  for (const sg of r.suggestions) {
    if (!E.ORDER.includes(sg.group)) throw new Error('groupe hors ordre : ' + sg.group);
    if (sg.validation && sg.validation.total !== 3) throw new Error('contrôle incomplet');
  }
  const combo = r.suggestions.find((x) => x.group === 'Combinaison recommandée');
  if (combo) {
    // cocher la combinaison et l'une de ses composantes n'applique celle-ci qu'une fois
    const once = E.combine(strat, set, [combo]), twice = E.combine(strat, set, [combo, combo.combo[0]]);
    eq(JSON.stringify(once.strat), JSON.stringify(twice.strat));
  }
  // les nouveaux groupes produisent des règles valides
  const F = globalThis.Forexia;
  const groups = new Set(r.suggestions.map((x) => x.group));
  for (const sg of r.suggestions) { const c = E.combine(strat, set, [sg]); for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) eq(F.rules.validate(c.strat[k]), null, sg.title); }
  if (groups.size < 3) throw new Error('trop peu de groupes : ' + [...groups].join(', '));
});
test('Améliorer : ma propre amélioration de gestion des trades', () => {
  const bars = D.generateSynthetic('EUR/USD', new Date('2022-01-01T00:00:00Z'), new Date('2024-12-31T00:00:00Z'));
  const start = D.indexFrom(bars, new Date('2024-01-01T00:00:00Z'));
  const strat = { name: 't', longEntry: 'CROSS_UP(RSI(14), 30)', shortEntry: 'CROSS_DOWN(RSI(14), 70)' };
  const sg = E.customSuggestion(bars, strat, { capital: 10000, leverage: 10, exposurePct: 100, spreadPips: 1, pair: 'EUR/USD', startIndex: start }, 'Stop suiveur 2 ATR. Fermer après 10 bougies.', 'and');
  eq(sg.error, undefined); const c = sg.apply({ strat: strat, settings: {} }).strat; eq(c.trailAtr, 2); eq(c.maxBars, 10);
});
test('Français 1.2 : nouveaux indicateurs, unité de temps, gestion des trades', () => {
  const r = FR.parse("Acheter quand le prix est au-dessus de la moyenne mobile 50 en H4 et que l'ADX 14 est au-dessus de 25. Vendre dans le cas inverse. Stop loss 2 ATR, stop suiveur 30 pips, fermer après 10 bougies.");
  eq(r.longEntry, 'CLOSE > SMA(50)@H4 AND ADX(14) > 25'); eq(r.shortEntry, 'CLOSE < SMA(50)@H4 AND ADX(14) > 25');
  eq(r.stopAtr, 2); eq(r.trailPips, 30); eq(r.maxBars, 10); eq(r.stopLossPips, 0);
  const d = FR.parse('Acheter quand le +DI est au-dessus du -DI. Vendre dans le cas inverse. Pause de 5 bougies après 3 pertes de suite.');
  eq(d.shortEntry, 'MINUS_DI(14) > PLUS_DI(14)'); eq(d.pauseBars, 5); eq(d.pauseLosses, 3);
  eq(FR.parse('Acheter quand une divergence haussière du RSI 9 apparaît. Vendre dans le cas inverse.').shortEntry, 'BEAR_DIV(RSI(9), 14) > 0');
  for (const p of P.list) if (/\(1\.2\)/.test(p.name) && !FR.toFrench(p)) throw new Error('toFrench ' + p.id);
});

console.log('Réalisme des données');
test('Mèches estimées : amplitude ≈ 2 × variation moyenne, corps conservé', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const real = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const co = D.barsFromCloses(real.map((b) => ({ date: b.date, close: b.close })));
  eq(D.hasRealRange(real), true); eq(D.hasRealRange(co), false);
  const est = D.estimateWicks(co);
  eq(D.hasRealRange(est), true);
  let r = 0, d = 0;
  for (let i = 30; i < est.length; i++) {
    r += est[i].high - est[i].low; d += Math.abs(est[i].close - est[i - 1].close);
    if (est[i].open !== co[i].open || est[i].close !== co[i].close) throw new Error('corps modifié');
  }
  near(r / d, 2, 0.25, 'rapport amplitude / variation');
});
test('Mèches estimées : un stop serré est touché plus souvent', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const co = D.barsFromCloses(D.generateSynthetic('GBP/USD', rg.fetchStart, rg.end).map((b) => ({ date: b.date, close: b.close })));
  const s = { longEntry: 'CROSS_UP(SMA(5), SMA(20))', shortEntry: 'CROSS_DOWN(SMA(5), SMA(20))', stopLossPips: 20 };
  const set = Object.assign({}, base, { pair: 'GBP/USD', startIndex: D.indexFrom(co, rg.start) });
  const sl = (bars) => B.runBacktest(bars, s, set).trades.filter((t) => t.reason === 'Stop-loss').length;
  if (!(sl(D.estimateWicks(co)) > sl(co))) throw new Error('pas plus de stops');
});
test('Export MT5 : colonnes, spread et unité de temps reconnus', () => {
  const d1 = ['<DATE>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>'];
  for (let i = 0; i < 40; i++) { const d = new Date(Date.UTC(2024, 0, 1 + i)); d1.push(D.iso(d).replace(/-/g, '.') + '\t1.27000\t1.27800\t1.26500\t1.27300\t52000\t0\t' + (12 + (i % 3))); }
  const b = D.parseCSV(d1.join('\r\n'));
  eq(b.length, 40); eq(b[0].date, '2024-01-01'); eq(b[0].high, 1.278); eq(b[0].spreadPoints, 12); eq(D.detectTimeframe(b), 'D1'); eq(D.hasRealRange(b), true);
  const h1 = ['<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>'];
  for (let i = 0; i < 40; i++) h1.push('2024.01.0' + (2 + Math.floor(i / 24)) + '\t' + String(i % 24).padStart(2, '0') + ':00:00\t1.1\t1.2\t1.0\t1.15\t10\t0\t7');
  const c = D.parseCSV(h1.join('\n'));
  eq(c[0].date, '2024-01-02 00:00:00'); eq(D.detectTimeframe(c), 'H1');
});
test('Améliorer : contrôle sur la période précédente', () => {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const r = E.suggest(bars, P.list[2], Object.assign({}, base, { leverage: 20, startIndex: D.indexFrom(bars, rg.start) }), 'none');
  if (!r.validation) throw new Error('pas de période de contrôle');
  for (const sg of r.suggestions) if (!sg.validation || typeof sg.validation.confirmed !== 'boolean') throw new Error('suggestion non contrôlée : ' + sg.title);
});

console.log('Backtest courtier (MT5)');
function brokerFixture(pair) {
  const rg = D.periodRange('1y', new Date('2025-06-30'));
  const r5 = (v) => Math.round(v * 1e5) / 1e5; // prix à 5 décimales, comme chez un courtier
  const bars = D.generateSynthetic(pair, rg.fetchStart, rg.end).map((b) => ({ date: b.date, t: Date.parse(b.date + 'T00:00:00Z') / 1000, open: r5(b.open), high: r5(b.high), low: r5(b.low), close: r5(b.close), spread: 0 }));
  return { bars, start: D.indexFrom(bars, rg.start) };
}
const idealSpec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 1e-9, volumeStep: 1e-9, volumeMax: 1e9, swapMode: 0 };
test('Courtier idéal (spread 0, sans swap, lots continus) = moteur standard', () => {
  const { bars, start } = brokerFixture('EUR/USD');
  for (const p of P.list) {
    const set = { capital: 10000, leverage: 10, exposurePct: 50, spreadPips: 0, pair: 'EUR/USD', startIndex: start };
    const a = B.runBacktest(bars, p, set);
    const b = BK.runBrokerBacktest(bars, p, Object.assign({}, set, { sizing: 'backtest', maxLots: 1e9, maxSpreadPips: 0 }), { spec: idealSpec, account: { marginSoSo: 50 } });
    eq(b.trades.length, a.trades.length, p.id + ' trades');
    // stops en ATR : le courtier arrondit les niveaux à 5 décimales (comme MT5), d'où un écart minime
    const atr = p.stopAtr || p.takeAtr || p.trailAtr || p.breakevenAtr;
    near(b.stats.finalEquity, a.stats.finalEquity, (atr ? 1e-4 : 1e-9) * a.stats.finalEquity, p.id + ' capital final');
  }
});
test('Courtier : spread payé à l\'achat (ask) et à la vente (clôture à l\'ask)', () => {
  const bars = [0, 1, 2, 3, 4].map((i) => ({ date: '2024-01-0' + (i + 1), t: 1704067200 + i * 86400, open: 1.1, high: 1.1, low: 1.1, close: 1.1, spread: 20 }));
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01 });
  const set = { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 10, maxSpreadPips: 0, startIndex: 1 };
  const L = BK.runBrokerBacktest(bars, { longEntry: 'CLOSE > 0' }, set, { spec });
  near(L.trades[0].entryPrice, 1.1002, 1e-12); near(L.stats.netProfit, -20, 1e-6); // 2 pips × 1 lot × 10 $/pip
  const Sh = BK.runBrokerBacktest(bars, { shortEntry: 'CLOSE > 0' }, set, { spec });
  near(Sh.trades[0].exitPrice, 1.1002, 1e-12); near(Sh.stats.netProfit, -20, 1e-6);
});
test('Courtier : lots arrondis, plafond et marge comme l\'EA', () => {
  const bars = [0, 1, 2, 3].map((i) => ({ date: '2024-01-0' + (i + 1), t: 1704067200 + i * 86400, open: 1.25, high: 1.25, low: 1.25, close: 1.25, spread: 0 }));
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01 });
  const run = (o) => BK.runBrokerBacktest(bars, { longEntry: 'CLOSE > 0' }, Object.assign({ capital: 100, leverage: 100, exposurePct: 100, sizing: 'backtest', maxLots: 1, maxSpreadPips: 0, startIndex: 1 }, o), { spec }).trades[0];
  eq(run({}).lots, 0.07); // 100 × 100 / 125 000 = 0,08 lot, limité à 90 % de la marge -> 0,072 -> 0,07
  eq(run({ capital: 1000000 }).lots, 1); // plafond
  eq(run({ capital: 5 }), undefined); // sous le minimum : pas d'ordre
});
test('Courtier : swaps (triple le mercredi) et conversion de devise', () => {
  eq(BK.swapNights(Date.UTC(2024, 0, 1) / 1000, Date.UTC(2024, 0, 8) / 1000, 3), 7); // lun -> lun : 4 × 1 + 3
  near(BK.convFactor({ rates: [[0, 1.10], [100, 1.20]], divide: true }, 150), 1 / 1.2, 1e-12);
  const bars = [0, 1, 2, 3, 4, 5].map((i) => ({ date: '2024-01-0' + (i + 1), t: Date.UTC(2024, 0, 1 + i) / 1000, open: 1.25, high: 1.25, low: 1.25, close: 1.25, spread: 0 }));
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01, swapMode: 1, swapLong: -10, swapShort: 2, swapRollover3days: 3 });
  const r = BK.runBrokerBacktest(bars, { longEntry: 'CLOSE > 0' }, { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 5, maxSpreadPips: 0, startIndex: 1 }, { spec, conv: { rates: [[0, 1.25]], divide: true } });
  // signal le 2/1, entrée mer. 3/1, sortie sam. 6/1 : nuits mer (×3), jeu, ven = 5 ; -10 points × 0,00001 × 100 000 = -10 USD / nuit -> -50 USD = -40 EUR
  eq(r.trades[0].entryDate, '2024-01-03'); near(r.trades[0].swap, -40, 1e-9);
});
test('Courtier : bougies fines -> ordre stop / objectif selon le déroulé réel', () => {
  // Bougie D1 qui touche les deux niveaux : l'objectif d'abord (bougie H1 n°1), le stop ensuite.
  const D1 = [0, 1, 2].map((i) => ({ date: '2024-01-0' + (i + 1), t: Date.UTC(2024, 0, 1 + i) / 1000, open: 1.1, high: i === 2 ? 1.103 : 1.1, low: i === 2 ? 1.097 : 1.1, close: 1.1, spread: 0 }));
  const H1 = [{ t: D1[2].t, open: 1.1, high: 1.103, low: 1.1, close: 1.1025, spread: 0 }, { t: D1[2].t + 3600, open: 1.1025, high: 1.1025, low: 1.097, close: 1.1, spread: 0 }];
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01 });
  const set = { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 5, maxSpreadPips: 0, startIndex: 1 };
  const strat = { longEntry: 'CLOSE > 0', stopLossPips: 20, takeProfitPips: 20 };
  eq(BK.runBrokerBacktest(D1, strat, set, { spec }).trades[0].reason, 'Stop-loss'); // sans détail : prudent
  eq(BK.runBrokerBacktest(D1, strat, set, { spec, sub: H1 }).trades[0].reason, 'Take-profit');
});

test('Courtier : la dernière bougie ne lit pas les bougies fines après la période', () => {
  const D1 = [0, 1, 2].map((i) => ({ date: '2024-01-0' + (i + 1), t: Date.UTC(2024, 0, 1 + i) / 1000, open: 1.1, high: 1.1, low: 1.1, close: 1.1, spread: 0 }));
  const fin = (t, price) => ({ t: t, open: price, high: price, low: price, close: price, spread: 0 });
  const end = D1[2].t + 86400, dans = [fin(D1[2].t, 1.1), fin(end - 3600, 1.1)];
  const apres = [fin(end, 1.05), fin(end + 30 * 86400, 1.05)]; // la chute vient après la fin de la période
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01, swapMode: 1, swapLong: -10, swapShort: 2, swapRollover3days: 3 });
  const set = { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 5, maxSpreadPips: 0, startIndex: 1 };
  const strat = { longEntry: 'CLOSE > 0', stopLossPips: 20 };
  const a = BK.runBrokerBacktest(D1, strat, set, { spec, sub: dans }), b = BK.runBrokerBacktest(D1, strat, set, { spec, sub: dans.concat(apres) });
  eq(b.trades[0].reason, 'Fin de période'); near(b.trades[0].swap, 0, 1e-12); near(b.trades[0].pnl, a.trades[0].pnl, 1e-12);
});
test('Courtier : spread trop large à minuit -> ordre reporté (comme l\'EA), ou non exécuté', () => {
  const D1 = [0, 1, 2].map((i) => ({ date: '2024-01-0' + (i + 1), t: Date.UTC(2024, 0, 1 + i) / 1000, open: 1.1, high: 1.1, low: 1.1, close: 1.1, spread: 10 }));
  const sub = (spreads) => spreads.map((x, k) => ({ t: D1[2].t + k * 900, open: 1.1 + k * 0.0001, high: 1.1 + k * 0.0001, low: 1.1 + k * 0.0001, close: 1.1 + k * 0.0001, spread: x }));
  const spec = Object.assign({}, idealSpec, { volumeMin: 0.01, volumeStep: 0.01 });
  const set = { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 5, maxSpreadPips: 5, startIndex: 1 };
  const a = BK.runBrokerBacktest(D1, { longEntry: 'CLOSE > 0' }, set, { spec, sub: sub([250, 120, 12, 11]) });
  eq(a.diag.spreadDelayed, 1); near(a.trades[0].entryPrice, 1.1002 + 0.00012, 1e-12); // 3e bougie M15 : prix 1,1002 + spread 1,2 pip
  const b = BK.runBrokerBacktest(D1, { longEntry: 'CLOSE > 0' }, set, { spec, sub: sub([250, 120, 90, 80]) });
  eq(b.trades.length, 0); eq(b.diag.spreadMissed, 1);
});

test('Courtier : spread réel, fixe ou réel + marge', () => {
  const bars = [0, 1, 2, 3, 4].map((i) => ({ date: '2024-01-0' + (i + 1), t: 1704067200 + i * 86400, open: 1.1, high: 1.1, low: 1.1, close: 1.1, spread: 20 }));
  const spec = { digits: 5, point: 0.00001, contract: 100000, volumeMin: 0.01, volumeStep: 0.01, volumeMax: 100, swapMode: 0 };
  const run = (mode, pips) => BK.runBrokerBacktest(bars, { longEntry: 'CLOSE > 0' }, { capital: 10000, leverage: 100, sizing: 'fixed', fixedLots: 1, maxLots: 10, maxSpreadPips: 0, startIndex: 1, spreadMode: mode, spreadPips: pips }, { spec }).stats.netProfit;
  near(run(undefined, 5), -20, 1e-6); // réel : 2 pips × 10 $
  near(run('fixed', 5), -50, 1e-6);
  near(run('add', 1), -30, 1e-6);
});
console.log('Expert Advisor MT5');
test('EA généré pour chaque modèle : paramètres repris de la stratégie', () => {
  for (const p of P.list) {
    const r = MQ.generate(p, { pair: 'EUR/USD', leverage: 20, exposurePct: 50, sizing: 'risk', riskPct: 2, maxLots: 3 });
    if (!/^Forexia_[A-Za-z0-9_]+\.mq5$/.test(r.fileName)) throw new Error('nom de fichier ' + r.fileName);
    for (const needle of ['void OnTick()', 'int OnInit()', 'FxSignals(o, h, l, c, tm, n, iTime(_Symbol, InpTimeframe, 0), le, lx, se, sx)', 'InpSizing = FX_SIZING_RISK', 'InpLeverage = 20',
      'InpExposurePct = 50', 'InpRiskPct = 2', 'InpMaxLots = 3', 'InpStopLossPips = ' + (p.stopLossPips || 0), 'FX_PAIR "EURUSD"']) {
      if (!r.code.includes(needle)) throw new Error(p.id + ' : « ' + needle + ' » absent');
    }
    eq(r.code.includes('InpAllowShort = ' + (p.shortEntry ? 'true' : 'false')), true);
  }
});
test('EA relu : stratégie, réglages et période retrouvés à l\'identique', () => {
  for (const p of P.list.concat([E.adaptToStyle(P.list[5], 'scalping'), FR.randomStrategy()])) {
    const s = Object.assign({}, p, { name: 'Zied3-EURUSD "amélioré" (améliorée)' });
    const opts = { pair: 'EUR/USD', leverage: 100, exposurePct: 80, periodLabel: 'du 17/11/2025 au 13/11/2026', sizing: 'risk', riskPct: 2, maxLots: 3,
      maxSpreadPips: 4, timeframe: 'PERIOD_H1', stats: { returnPct: 65.61, trades: 17, maxDrawdownPct: 33.82 } };
    const code = '\ufeff' + MQ.generate(s, opts).code.replace(/\n/g, '\r\n'); // fichier tel que téléchargé
    const r = MQ.parseEA(code);
    for (const k of ['name', 'frenchText', 'longEntry', 'longExit', 'shortEntry', 'shortExit', 'stopLossPips', 'takeProfitPips']) eq(r.strategy[k] || '', s[k] || '', p.id + '.' + k);
    eq(r.config.pair, 'EUR/USD'); eq(r.config.leverage, 100); eq(r.config.exposurePct, 80); eq(r.config.period, 'custom');
    eq(r.config.dateFrom, '2025-11-17'); eq(r.config.dateTo, '2026-11-13'); eq(r.config.timeframe, 'H1'); eq(r.config.resultPct, 65.61);
    eq(r.config.broker.sizing, 'risk'); eq(r.config.broker.risk, 2); eq(r.config.broker.maxLots, 3); eq(r.config.broker.maxSpread, 4);
  }
  eq(MQ.parseEA(MQ.generate(P.list[0], { pair: 'GBP/USD', periodLabel: '1 an' }).code).config.period, '1y');
  eq(MQ.parseEA('// un autre EA\nvoid OnTick() {}'), null);
});
test('EA : stratégie sans entrée ou règle invalide refusée', () => {
  let n = 0;
  for (const s of [{ longExit: 'RSI(14) > 70' }, { longEntry: 'RSI(14) >' }]) { try { MQ.generate(s, {}); } catch (e) { n++; } }
  eq(n, 2);
});
test('EA : accolades et parenthèses équilibrées', () => {
  const code = MQ.generate(P.list[5], { pair: 'EUR/USD' }).code.replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/\/\/.*$/gm, '');
  for (const [o, c] of [['{', '}'], ['(', ')'], ['[', ']']]) eq(code.split(o).length, code.split(c).length, o + c);
});

(async () => {
  test('EA 1.2 : gestion des trades et calendrier relus depuis le .mq5', () => {
  const st = { name: 'T12', longEntry: 'CLOSE > SMA(CLOSE, 20)', longExit: 'CLOSE < SMA(CLOSE, 20)', stopAtr: 2, atrPeriod: 10, trailPips: 15, breakevenAtr: 1, maxBars: 12, pauseLosses: 3, pauseBars: 5 };
  const ea = MQ.generate(st, { pair: 'EUR/USD', leverage: 10, exposurePct: 50, news: { enabled: true, mode: 'close', before: 45, after: 15 } });
  for (const k of ['input double InpStopAtr = 2;', 'input int InpMaxBars = 12;', 'input bool InpNewsFilter = true;', 'input ENUM_FX_NEWS InpNewsMode = FX_NEWS_CLOSE;', 'input string InpNewsCurrencies = "EUR,USD";', 'CalendarValueHistory', 'Forexia\\\\calendar.csv', 'void OnTradeTransaction'])
    if (!ea.code.includes(k)) throw new Error('absent : ' + k);
  const back = MQ.parseEA(ea.code);
  for (const k of ['stopAtr', 'atrPeriod', 'trailPips', 'breakevenAtr', 'maxBars', 'pauseLosses', 'pauseBars']) eq(back.strategy[k], st[k], k);
  eq(back.config.news.mode, 'close'); eq(back.config.news.before, 45); eq(back.config.news.currencies, 'EUR,USD');
});
console.log('Téléchargement des cours (API simulée)');
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    const m = /\/(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/.exec(url);
    const rates = {};
    for (let d = new Date(m[1]); d <= new Date(m[2]); d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() % 6) rates[d.toISOString().slice(0, 10)] = { USD: 1.1 };
    }
    return { ok: true, json: async () => ({ rates }) };
  };
  await atest('Longue période : découpée par années, cotations journalières sans doublon', async () => {
    const bars = await D.fetchFrankfurter('EUR/USD', new Date('2010-01-01'), new Date('2015-12-31'));
    if (calls.length < 6) throw new Error(calls.length + ' requêtes seulement');
    const dates = bars.map((b) => b.date);
    eq(new Set(dates).size, dates.length, 'doublons');
    eq(dates.join() === [...dates].sort().join(), true, 'ordre');
    if (bars.length < 1500) throw new Error(bars.length + ' bougies seulement');
  });
  await atest('Analyseur : explique la chute (levier, stop, régime) et propose des corrections testables', () => {
  const A = globalThis.Forexia.analyzer, to = new Date('2025-06-30'), rg = D.periodRange('1y', to);
  eq(A.strategyKind({ longEntry: 'CROSS_UP(MACD(12,26,9), MACD_SIGNAL(12,26,9))' }), 'trend');
  eq(A.strategyKind({ longEntry: 'CROSS_UP(RSI(14), 30)', shortEntry: 'CROSS_DOWN(RSI(14), 70)' }), 'reversion');
  const bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const st = P.list.find((p) => p.id === 'macd'), se = Object.assign({}, base, { capital: 100, leverage: 100, exposurePct: 50, spreadPips: 1, startIndex: D.indexFrom(bars, rg.start) });
  const r = B.runBacktest(bars, st, se), a = A.analyze(bars, st, se, r);
  eq(a.kind, 'trend');
  if (!a.drop || a.drop.pct <= 0) throw new Error('baisse non détectée');
  const txt = a.sections.map((x) => x.items.join(' ')).join(' ');
  if (!/levier effectif 50/.test(txt)) throw new Error('levier effectif absent');
  if (!/Aucun stop-loss/.test(txt)) throw new Error('absence de stop non signalée');
  const ids = a.proposals.map((p) => p.id);
  if (!ids.includes('lev') || !ids.includes('sl')) throw new Error('propositions attendues : ' + ids.join(','));
  const lev = A.applyProposal(st, se, a.proposals.find((p) => p.id === 'lev'));
  if (!(lev.settings.leverage < 100) || se.leverage !== 100) throw new Error('levier non réduit ou réglages modifiés');
  const adx = A.applyProposal(st, se, { change: { entryAnd: 'ADX(14) > 25' } });
  if (!/ADX\(14\) > 25/.test(adx.strat.longEntry) || !/ADX\(14\) > 25/.test(adx.strat.shortEntry)) throw new Error('filtre ADX non ajouté');
  const ol = A.applyProposal(st, se, { change: { onlyLong: true } });
  eq(ol.strat.shortEntry, '');
  for (const p of a.proposals) { const x = A.applyProposal(st, se, p); if (!B.runBacktest(bars, x.strat, x.settings).stats) throw new Error(p.id); }
});
test('Analyse temporelle : rupture entre époques, trous, époques', () => {
  const A = globalThis.Forexia.advisor, L = [];
  for (const y of [1997, 1998, 1999, 2000, 2001, 2002]) L.push({ from: y + '-02-01', to: (y + 1) + '-01-31', returnPct: -20, maxDrawdownPct: 30 });
  for (const y of [2020, 2021, 2022, 2023, 2024]) L.push({ from: y + '-02-01', to: (y + 1) + '-01-31', returnPct: 40, maxDrawdownPct: 10 });
  const T = A.timeline(L);
  if (!T.split || T.split.year < 2003 || T.split.year > 2020) throw new Error('rupture attendue vers 2020 : ' + (T.split && T.split.year));
  eq(T.strong.label.startsWith('depuis'), true);
  eq(T.weak.from, 1997);
  if (!T.gaps.some((g) => g.from <= 2010 && g.to >= 2010)) throw new Error('trou 2004–2019 non détecté');
  eq(T.byEra[0].label, 'Avant 2000');
  if (!(T.corr > 0.5)) throw new Error('corrélation positive attendue');
  eq(A.timeline([]).n, 0);
});
test('Époques modifiables et analyseur d\'époque', () => {
  const Ad = globalThis.Forexia.advisor, An = globalThis.Forexia.analyzer;
  eq(Ad.erasFromCuts([2010]).map((e) => e.label).join('|'), 'Avant 2010|Depuis 2010');
  eq(Ad.erasFromCuts([2020, 2005]).map((e) => e.label).join('|'), 'Avant 2005|2005 – 2019|Depuis 2020');
  eq(Ad.erasFromCuts(Ad.DEFAULT_CUTS)[2].label, '2008 – 2012 (crise financière)');
  const to = new Date('2025-06-30'), rg = D.periodRange('1y', to), bars = D.generateSynthetic('EUR/USD', rg.fetchStart, rg.end);
  const st = P.list.find((p) => p.id === 'rsi'), se = Object.assign({}, base, { spreadPips: 1, startIndex: D.indexFrom(bars, rg.start) });
  const r = B.runBacktest(bars, st, se), x = { features: An.marketFeatures(bars, r.startIndex), trades: An.tradeFeatures(bars, r), returnPct: r.stats.returnPct };
  for (const k of ['trendYear', 'adx', 'trendShare', 'vol', 'efficiency']) if (!Number.isFinite(x.features[k])) throw new Error('caractéristique ' + k);
  const up = Object.assign({}, x, { features: Object.assign({}, x.features, { trendYear: 12, trendShare: x.features.trendShare + 30 }) });
  const dn = Object.assign({}, x, { features: Object.assign({}, x.features, { trendYear: -12 }) });
  const c = An.compareEras([dn, dn], [up, up], st, ['avant 2020', 'depuis 2020']);
  if (!c.causes.some((k) => /changé de direction/.test(k.text))) throw new Error('changement de direction non expliqué');
  if (!c.causes.some((k) => /en tendance/.test(k.text))) throw new Error('force de tendance non expliquée');
  eq(c.rows.length, 8);
  if (!An.eraCandidates(st, c).some((k) => k.id === 'ema200')) throw new Error('correction EMA 200 attendue');
});
test('Événements de marché : base, filtre par paire, détection et apprentissage', () => {
  const Ev = globalThis.Forexia.events;
  if (Ev.BUILTIN.length < 40) throw new Error('base trop petite');
  for (const e of Ev.BUILTIN) if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date) || !e.title || !e.cur) throw new Error('événement mal formé : ' + e.title);
  const gbp = Ev.list(null, 'GBP/USD').map((e) => e.title);
  if (!gbp.includes('Référendum du Brexit')) throw new Error('Brexit absent pour GBP/USD');
  if (Ev.list(null, 'USD/JPY').some((e) => e.title === 'Référendum du Brexit')) throw new Error('Brexit ne concerne pas USD/JPY');
  const bars = D.generateSynthetic('EUR/CHF', new Date('2013-01-01'), new Date('2016-12-31'));
  eq(Ev.detect(bars).length, 0); // marche aléatoire : aucun choc
  const i0 = bars.findIndex((b) => b.date.slice(0, 10) >= '2015-01-15');
  for (let k = i0; k < bars.length; k++) for (const f of ['open', 'high', 'low', 'close']) bars[k][f] *= 0.8;
  const r = Ev.learn({ items: [], edits: {} }, bars, 'EUR/CHF');
  eq(r.added.length, 1); eq(r.added[0].date, bars[i0].date.slice(0, 10));
  if (!/Fin du plancher EUR\/CHF/.test(r.added[0].text)) throw new Error('rapprochement avec l\'événement connu manquant');
  eq(Ev.learn(r.stored, bars, 'EUR/CHF').added.length, 0); // déjà connu : pas de doublon
  // modification et masquage d'un événement de la base
  const id = Ev.BUILTIN.find((e) => e.title === 'Référendum du Brexit').id;
  const st = { items: [], edits: { [id]: { title: 'Brexit (vote)', hidden: false } } };
  if (!Ev.list(st, 'GBP/USD').some((e) => e.title === 'Brexit (vote)')) throw new Error('modification ignorée');
  st.edits[id].hidden = true;
  if (Ev.list(st, 'GBP/USD').some((e) => e.id === id)) throw new Error('masquage ignoré');
});
test('EA d\'un FX : même taille de position que ses simulations (lot fixe, risque, capital x levier)', () => {
  const s = { name: 'T', longEntry: 'CROSS_UP(SMA(10), SMA(30))', longExit: 'CROSS_DOWN(SMA(10), SMA(30))', shortEntry: '', shortExit: '' };
  const inp = (config) => { const c = MQ.generate(s, Object.assign({ pair: 'EUR/AUD', leverage: 50, capital: 200 }, MQ.sizingOf(config))).code, g = (k) => new RegExp('input \\w+ ' + k + ' = ([^;]*);').exec(c)[1]; return [g('InpSizing'), g('InpFixedLots'), g('InpRiskPct'), g('InpMaxLots')].join(' '); };
  eq(inp({ source: 'broker', broker: { sizing: 'fixed', lots: 0.01 } }), 'FX_SIZING_FIXED 0.01 1 1');
  eq(inp({ source: 'broker', broker: { sizing: 'fixed', lots: '0.02', maxLots: '5', risk: '' } }), 'FX_SIZING_FIXED 0.02 1 5');
  eq(inp({ source: 'broker', broker: { sizing: 'risk', risk: '2' } }), 'FX_SIZING_RISK 0.01 2 1');
  eq(inp({ source: 'broker', broker: { sizing: 'backtest', maxLots: 3 } }), 'FX_SIZING_BACKTEST 0.01 1 3');
  eq(inp({ source: 'online', broker: { sizing: 'fixed', lots: 0.01 } }), 'FX_SIZING_BACKTEST 0.01 1 10');
  eq(inp(undefined), 'FX_SIZING_BACKTEST 0.01 1 10');
});
test('Époques définies par l\'utilisateur (plages de dates)', () => {
  const Ad = globalThis.Forexia.advisor, L = [];
  for (const y of [1998, 1999, 2000, 2018, 2019, 2021, 2022]) L.push({ from: y + '-01-01', to: y + '-12-31', returnPct: y < 2010 ? -10 : 20, maxDrawdownPct: 10 });
  const T = Ad.timeline(L, [{ id: 'a', name: 'Anciennes', from: '1997-06-01', to: '2000-12-31' }, { id: 'b', name: 'Récentes', from: '2020-01-01', to: '' }, { id: 'c', name: 'Vide', from: '2005-01-01', to: '2006-12-31' }]);
  eq(T.byEra.map((g) => g.label + ':' + g.n).join('|'), 'Anciennes:3|Récentes:2');
  eq(T.emptyEras.join(), 'Vide');
  eq(T.outside, 2); // 2018 et 2019 hors des époques
  eq(Ad.midDate({ from: '2020-01-01', to: '2020-12-31' }), '2020-07-01');
  eq(Ad.timeline(L).byEra.length > 0, true); // sans époques : celles par défaut
});
test('Score de confiance : lois statistiques, Sharpe probabiliste / dégonflé, score d\'un plan', () => {
  const C = globalThis.Forexia.confidence;
  near(C.normCdf(1.96), 0.975, 1e-3); near(C.normInv(0.975), 1.96, 1e-3); near(C.tCdf(2, 10), 0.9633, 1e-3); near(C.tCdf(0, 7), 0.5, 1e-9);
  // PSR : un Sharpe de 0 donne 50 % ; le seuil de DSR augmente avec le nombre d'essais
  near(C.psr(0, 60, 0, 3, 0), 0.5, 1e-9);
  const sig = C.srStd(0.2, 60, 0, 3);
  if (!(C.dsrThreshold(100, sig) > C.dsrThreshold(10, sig) && C.dsrThreshold(10, sig) > 0)) throw new Error('seuil DSR');
  let s = 7; const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; }, g = () => { let u = 0; for (let i = 0; i < 12; i++) u += r(); return u - 6; };
  const per = []; for (let y = 2010; y < 2020; y++) per.push({ from: y + '-01-01', to: y + '-12-31' });
  const plan = (drift) => { const m = Array.from({ length: 120 }, () => drift + 0.03 * g()); return { monthly: m, periods: per, oneYear: per.map((p, i) => m.slice(i * 12, i * 12 + 12).reduce((a, b) => a * (1 + b), 1) * 100 - 100), eras: { win: drift > 0 ? 3 : 1, total: 4 }, trials: 10 }; };
  const good = C.score(plan(0.01)), bad = C.score(plan(-0.003));
  if (!(good.score >= 70 && bad.score <= 20)) throw new Error('scores ' + good.score + ' / ' + bad.score);
  const synth = C.score(Object.assign(plan(0.01), { synthetic: true }));
  if (!(synth.score <= 40)) throw new Error('données simulées : ' + synth.score);
  // périodes qui se chevauchent : moins d'observations indépendantes
  const ov = C.score({ monthly: [], periods: [{ from: '2020-01-01', to: '2020-12-31' }, { from: '2020-02-01', to: '2021-01-31' }], oneYear: [5, 6], eras: { win: 1, total: 1 } });
  if (!(ov.details.overlap < 0.6 && ov.details.T === 13)) throw new Error('chevauchement ' + JSON.stringify(ov.details));
});
test('Pas de requête avant 1999 (début des cours BCE)', async () => {
    calls.length = 0;
    const bars = await D.fetchFrankfurter('EUR/USD', new Date('1990-01-01'), new Date('1999-06-30'));
    eq(bars[0].date >= '1999-01-04', true); if (!calls.every((u) => !/199[0-8]-/.test(u))) throw new Error('requête avant 1999');
  });
  console.log('\nAnalyseur de tendance et suiveur');
  {
    const TR = globalThis.Forexia.tracker;
    const mk = (n, f) => { const out = []; let t = Date.UTC(2015, 0, 5), seed = 3; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      let p = 1.2; for (let i = 0; i < n; i++) { const o = p; p = f(i, p, rnd); out.push({ date: new Date(t).toISOString().slice(0, 10), open: o, high: Math.max(o, p) * (1 + rnd() * 0.002), low: Math.min(o, p) * (1 - rnd() * 0.002), close: p }); t += 86400000; } return out; };
    test('Régimes : hausse régulière classée en hausse franche', () => {
      const m = TR.regimes(mk(500, (i, p, r) => p * (1 + 0.003 + (r() - 0.5) * 0.004)));
      const late = m.slice(-8), up = late.filter((x) => x.regime === 'up').length;
      if (up < 6) throw new Error('mois en hausse franche : ' + up + ' / 8 (' + late.map((x) => x.regime).join(',') + ')');
    });
    test('Régimes : marché plat sans tendance classé en range', () => {
      const m = TR.regimes(mk(500, (i, p, r) => 1.2 + (r() - 0.5) * 0.01));
      const late = m.slice(-8), rg = late.filter((x) => x.regime === 'calm' || x.regime === 'wild').length;
      if (rg < 6) throw new Error('mois en range : ' + rg + ' / 8 (' + late.map((x) => x.regime).join(',') + ')');
    });
    test('Régimes : bouffée de volatilité classée en choc', () => {
      const m = TR.regimes(mk(520, (i, p, r) => 1.2 + (r() - 0.5) * (i > 480 ? 0.08 : 0.01)));
      eq(m[m.length - 1].regime, 'shock');
    });
    // trades réguliers puis cassés
    const trades = (broken) => { const L = []; for (let k = 0; k < 60; k++) { const d0 = Date.UTC(2016, 0, 1) + k * 30 * 86400000, late = k >= 48;
      const r = late && broken ? -2 : (k % 3 === 2 ? -1 : 1.5); L.push({ entryDate: new Date(d0).toISOString().slice(0, 10), exitDate: new Date(d0 + 10 * 86400000).toISOString().slice(0, 10), returnPct: r, pnl: r * 100, bars: 10, entryIndex: k * 20 + 5, reason: r < 0 ? 'Stop-loss' : 'Signal' }); } return L; };
    test('Suiveur : stratégie stable jugée vivante', () => {
      const P = TR.prepTrades(trades(false)), at = P[P.length - 1].tx;
      const s = TR.survival({ at, trades: P });
      eq(s.state, 'alive'); if (s.index < 70) throw new Error('indice ' + s.index);
    });
    test('Suiveur : stratégie qui ne gagne plus jugée en train de mourir, avec la baisse comme raison', () => {
      const P = TR.prepTrades(trades(true)), at = P[P.length - 1].tx;
      const s = TR.survival({ at, trades: P });
      eq(s.state, 'dying');
      if (!s.checks.slice(0, 3).some((c) => c.key === 'dd' || c.key === 'exp')) throw new Error('raisons : ' + s.checks.map((c) => c.key).join(','));
    });
    test('Suiveur : socle trop court → pas encore jugée', () => {
      const P = TR.prepTrades(trades(false).slice(0, 10));
      eq(TR.survival({ at: P[P.length - 1].tx, trades: P }).ready, false);
    });
    test('Suiveur rejoué : alerte après la cassure, jamais avant', () => {
      const bars = mk(60 * 30 + 40, (i, p, r) => p * (1 + (r() - 0.5) * 0.006)).map((b, i) => Object.assign(b, { date: new Date(Date.UTC(2016, 0, 1) + (i - 5) * 86400000).toISOString().slice(0, 10) }));
      const T = trades(true), dates = [], equity = []; let v = 10000;
      for (const b of bars) { const d = b.date; T.forEach((t) => { if (t.exitDate === d) v *= 1 + t.returnPct / 100; }); dates.push(d); equity.push(v); }
      const rp = TR.replay({ bars, trades: T, dates, equity, strat: { longEntry: 'RSI(14) < 30 AND CLOSE > SMA(50)' } });
      if (!rp.alerts.length) throw new Error('aucune alerte');
      const breakT = Date.parse(T[48].exitDate) / 1000;
      if (rp.alerts[0].t < breakT) throw new Error('alerte avant la cassure : ' + rp.alerts[0].ym);
      if (!(rp.alerts[0].toEnd < 0)) throw new Error('l\'arrêt aurait dû éviter une perte : ' + rp.alerts[0].toEnd);
      const names = rp.features.map((f) => f.name).join(' | ');
      if (!/RSI\(14\)/.test(names) || !/écart du prix à SMA\(50\)/.test(names)) throw new Error('indicateurs suivis : ' + names);
    });
    test('Contrôle : stratégie forte puis moins forte puis perdante (dès 2024) → arrêt conseillé en 2024, pas avant', () => {
      let sd = 21; const r = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; }, g = () => { let u = 0; for (let i = 0; i < 6; i++) u += r(); return (u - 3) / 0.707; };
      const bars = []; let p = 1.1;
      for (let t = Date.UTC(2019, 0, 2); t <= Date.UTC(2026, 5, 30); t += 864e5) { const d = new Date(t); if (d.getUTCDay() % 6 === 0) continue; const o = p; p *= 1 + g() * 0.005; bars.push({ date: d.toISOString().slice(0, 10), open: o, high: Math.max(o, p) * 1.001, low: Math.min(o, p) * 0.999, close: p }); }
      const T = []; let k = 0;
      for (let t = Date.UTC(2019, 6, 1); t < Date.UTC(2026, 5, 1); t += 10 * 864e5) { const d = new Date(t), y = d.getUTCFullYear(), m = y < 2022 ? 1.6 : y < 2024 ? 0.6 : -0.9, ret = m + g() * (y < 2022 ? 3.5 : 2.5);
        T.push({ entryDate: d.toISOString().slice(0, 10), exitDate: new Date(t + 6 * 864e5).toISOString().slice(0, 10), returnPct: ret, pnl: ret * 100, bars: 6, entryIndex: 10 + k++ * 5, reason: ret < 0 ? 'Stop-loss' : 'Signal' }); }
      const by = {}; T.forEach((x) => (by[x.exitDate] = by[x.exitDate] || []).push(x));
      const dates = [], equity = []; let v = 1e4;
      for (const b of bars) { (by[b.date] || []).forEach((x) => { v *= 1 + x.returnPct / 100; }); dates.push(b.date); equity.push(v); }
      const rp = TR.replay({ bars, trades: T, dates, equity, strat: { longEntry: 'RSI(14) < 30' } });
      const stops = rp.alerts.filter((a) => a.stop).map((a) => a.stop.ym);
      if (!stops.length || !stops[0].startsWith('2024')) throw new Error('arrêts conseillés : ' + stops.join(', '));
      if (!(rp.alerts.find((a) => a.stop).stop.toEnd < 0)) throw new Error('l\'arrêt aurait dû éviter une perte');
      const c = rp.current.control; eq(c.rules.length, 5);
    });
    const assert = (c, m) => { if (!c) throw new Error(m); };
    test('Socle automatique : plages gagnantes et perdantes retrouvées depuis les simulations', () => {
      const L = []; let seed = 7; const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
      for (let k = 0; k < 120; k++) {
        const from = new Date(Date.UTC(2010, 0, 1) + rnd() * 15 * 3.15576e10), to = new Date(from.getTime() + (0.5 + rnd() * 1.5) * 3.15576e10);
        const mid = (from.getTime() + to.getTime()) / 2 / 3.15576e10 + 1970, good = (mid > 2012 && mid < 2016.5) || (mid > 2019 && mid < 2023.5);
        L.push({ from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), returnPct: (good ? 15 : -10) + (rnd() - 0.5) * 30 });
      }
      const r = globalThis.Forexia.advisor.autoEpochs(L), W = r.epochs.filter((e) => e.socle);
      assert(W.length === 2, 'deux plages gagnantes : ' + JSON.stringify(r.epochs.map((e) => e.name)));
      assert(W[0].from >= '2011-06' && W[0].from <= '2012-09' && W[0].to >= '2016-01' && W[0].to <= '2017-02', 'première plage : ' + W[0].from + ' → ' + W[0].to);
      assert(W[1].from >= '2018-06' && W[1].from <= '2019-09' && W[1].to >= '2023-01' && W[1].to <= '2024-02', 'deuxième plage : ' + W[1].from + ' → ' + W[1].to);
      assert(r.epochs.every((e) => e.months >= 6), 'plages d\'au moins 6 mois');
      assert(r.epochs.filter((e) => e.kind === 'lose').length >= 2, 'plages perdantes repérées');
    });
    test('Socle choisi (une époque au milieu) : mois du socle non jugés, avant et après jugés contre lui', () => {
      let sd = 7; const r = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; }, g = () => { let u = 0; for (let i = 0; i < 6; i++) u += r(); return (u - 3) / 0.707; };
      const bars = []; let p = 1.1;
      for (let t = Date.UTC(2019, 0, 2); t <= Date.UTC(2026, 5, 30); t += 864e5) { const d = new Date(t); if (d.getUTCDay() % 6 === 0) continue; const o = p; p *= 1 + g() * 0.005; bars.push({ date: d.toISOString().slice(0, 10), open: o, high: Math.max(o, p) * 1.001, low: Math.min(o, p) * 0.999, close: p }); }
      const T = []; let k = 0;
      for (let t = Date.UTC(2019, 6, 1); t < Date.UTC(2026, 5, 1); t += 10 * 864e5) { const d = new Date(t), y = d.getUTCFullYear(), m = y < 2022 ? -0.8 : y < 2024 ? 1.6 : -0.9, ret = m + g() * 2.5;
        T.push({ entryDate: d.toISOString().slice(0, 10), exitDate: new Date(t + 6 * 864e5).toISOString().slice(0, 10), returnPct: ret, pnl: ret * 100, bars: 6, entryIndex: 10 + k++ * 5, reason: ret < 0 ? 'Stop-loss' : 'Signal' }); }
      const by = {}; T.forEach((x) => (by[x.exitDate] = by[x.exitDate] || []).push(x));
      const dates = [], equity = []; let v = 1e4;
      for (const b of bars) { (by[b.date] || []).forEach((x) => { v *= 1 + x.returnPct / 100; }); dates.push(b.date); equity.push(v); }
      const SR = [[Date.UTC(2022, 0, 1) / 1000, Date.UTC(2023, 11, 31, 23, 59, 59) / 1000]];
      const rp = TR.replay({ bars, trades: T, dates, equity, strat: { longEntry: 'RSI(14) < 30' }, socleRanges: SR });
      const inS = rp.points.filter((x) => x.ym >= '2022-01' && x.ym <= '2023-11');
      if (!inS.every((x) => x.socle && !x.ready)) throw new Error('mois du socle jugés');
      const early = rp.points.filter((x) => x.ready && x.ym < '2022-01');
      if (!early.length || !early.some((x) => x.level === 'alert' || x.level === 'stop')) throw new Error('2020-2021 perdants pas signalés : ' + early.map((x) => x.level).join(','));
      const late = rp.points.filter((x) => x.ready && x.ym >= '2024-06');
      if (late.some((x) => x.level === 'ok')) throw new Error('Normal après 2024');
      if (!rp.alerts.some((a) => a.stop && a.stop.ym >= '2024')) throw new Error('pas d\'arrêt conseillé en 2024+');
    });
    test('Où gagne la stratégie : simulations regroupées par régime dominant', () => {
      const months = [{ ym: '2020-01', t0: Date.UTC(2020, 0, 1) / 1000, t1: Date.UTC(2020, 0, 31) / 1000, regime: 'up' }, { ym: '2020-02', t0: Date.UTC(2020, 1, 1) / 1000, t1: Date.UTC(2020, 1, 28) / 1000, regime: 'calm' }];
      const S = TR.regimeStats([{ from: '2020-01-02', to: '2020-01-30', returnPct: 5 }, { from: '2020-01-05', to: '2020-01-25', returnPct: 3 }, { from: '2020-02-02', to: '2020-02-25', returnPct: -4 }], months);
      eq(S.length, 2); eq(S[0].regime, 'up'); eq(S[0].median, 4); eq(S[1].winRate, 0);
      if (!/Range calme/.test(TR.regimeVerdict(S.map((x) => Object.assign({}, x, { n: 2 })), months, 24))) throw new Error('verdict');
    });
  }
  console.log('\n' + passed + ' réussis, ' + failed + ' échoués');
process.exit(failed ? 1 : 0);
})();
