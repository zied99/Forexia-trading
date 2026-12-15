/* Forexia — analyseur de tendance et « suiveur » (indice de survie d'une stratégie).
 *
 * 1. Régimes de marché, mois par mois, à partir des bougies d'une paire :
 *    pente de la moyenne longue (en ATR), ADX, Efficiency Ratio, Choppiness et volatilité relative (ATR / sa moyenne).
 * 2. Suiveur : compare les trades récents d'une stratégie (fenêtre glissante) à son « socle » (les trades d'avant),
 *    sur trois familles de contrôles :
 *    - résultats : espérance par trade, part de gagnants, baisse en cours comparée aux baisses que le socle produit
 *      (tirages aléatoires des trades du socle) ;
 *    - comportement : nombre de trades par mois, durée des trades, part de sorties sur stop ;
 *    - marché vu par la stratégie : valeurs de SES indicateurs au moment des entrées, et régimes de marché récents
 *      comparés à ceux où le socle gagnait.
 *    Chaque contrôle donne une « santé » entre 0 et 1 ; l'indice de survie (0-100) en est la moyenne pondérée.
 * 3. Rejeu : l'indice est recalculé à chaque fin de mois avec les seules données connues à cette date, pour voir
 *    quand le suiveur aurait donné l'alerte et ce que l'arrêt aurait évité (ou coûté).
 */
(function (root) {
  'use strict';
  const F = root.Forexia = root.Forexia || {};
  const I = () => F.indicators, R = () => F.rules;
  const DAY = 86400;

  const REGIMES = {
    up: { label: 'Hausse franche', short: 'Hausse', color: '#1f9d55' },
    upSoft: { label: 'Hausse molle', short: 'Hausse molle', color: '#8fd19e' },
    calm: { label: 'Range calme', short: 'Range calme', color: '#b8c2cc' },
    wild: { label: 'Range agité', short: 'Range agité', color: '#f0b429' },
    downSoft: { label: 'Baisse molle', short: 'Baisse molle', color: '#f5a3a3' },
    down: { label: 'Baisse franche', short: 'Baisse', color: '#d64545' },
    shock: { label: 'Choc de volatilité', short: 'Choc', color: '#7b4bd1' },
  };
  const ORDER = ['up', 'upSoft', 'calm', 'wild', 'downSoft', 'down', 'shock'];

  const timeOf = (b) => (F.data && F.data.barTime ? F.data.barTime(b) : typeof b.time === 'number' ? b.time : Math.floor(Date.parse(b.date) / 1000));
  const ymOf = (t) => { const d = new Date(t * 1000); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
  const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / (a.length - 1)); };
  const median = (a) => { const v = a.filter(Number.isFinite).sort((x, y) => x - y); return v.length ? (v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : NaN; };
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const fr = (v, d) => v.toFixed(d).replace('.', ',').replace('-', '−');
  function normCdf(z) {
    if (F.confidence && F.confidence.normCdf) return F.confidence.normCdf(z);
    const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }
  /** Générateur pseudo-aléatoire déterministe (mêmes tirages à chaque calcul). */
  function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

  // ---------------------------------------------------------------------------------------------------------------
  // 1. Régimes de marché
  // ---------------------------------------------------------------------------------------------------------------
  /** Mesures par bougie (moyenne longue adaptée à la longueur de l'historique). */
  function barMetrics(bars) {
    const n = bars.length, ind = I();
    const h = bars.map((b) => b.high), l = bars.map((b) => b.low), c = bars.map((b) => b.close);
    const pMa = Math.max(20, Math.min(100, Math.floor(n / 4))), look = 20;
    const ma = ind.ema(c, pMa), atr = ind.atr(h, l, c, 14), atrAvg = ind.sma(atr, Math.min(100, Math.max(20, Math.floor(n / 5))));
    const adx = ind.dmi(h, l, c, 14).adx, er = ind.efficiency(c, 20), chop = ind.choppiness(h, l, c, 14);
    const slope = new Array(n).fill(NaN), vol = new Array(n).fill(NaN);
    for (let i = look; i < n; i++) {
      if (Number.isFinite(ma[i]) && Number.isFinite(ma[i - look]) && atr[i] > 0) slope[i] = (ma[i] - ma[i - look]) / atr[i];
      if (atr[i] > 0 && atrAvg[i] > 0) vol[i] = atr[i] / atrAvg[i];
    }
    return { t: bars.map(timeOf), slope, adx, er, chop, vol };
  }
  /** Classe un mois d'après ses mesures moyennes. */
  function classify(m) {
    if (m.vol >= 1.6) return 'shock';
    const s = m.slope, trend = (m.adx >= 22 || m.er >= 0.3) && !(m.chop >= 61.8);
    if (Math.abs(s) >= 1.5 && trend) return s > 0 ? 'up' : 'down';
    if (Math.abs(s) >= 0.6) return s > 0 ? 'upSoft' : 'downSoft';
    return m.vol >= 1.1 ? 'wild' : 'calm';
  }
  /** Régime de chaque mois : [{ym, t0, t1, regime, slope, adx, er, chop, vol, n}]. */
  function regimes(bars) {
    if (!bars || bars.length < 40) return [];
    const M = barMetrics(bars), out = [];
    let cur = null;
    const flush = () => {
      if (!cur || cur.n < 3) return;
      const m = { slope: mean(cur.slope), adx: mean(cur.adx), er: mean(cur.er), chop: mean(cur.chop), vol: mean(cur.vol) };
      if (![m.slope, m.vol].every(Number.isFinite)) return;
      out.push(Object.assign({ ym: cur.ym, t0: cur.t0, t1: cur.t1, n: cur.n, regime: classify(m) }, m));
    };
    for (let i = 0; i < M.t.length; i++) {
      const ym = ymOf(M.t[i]);
      if (!cur || cur.ym !== ym) { flush(); cur = { ym: ym, t0: M.t[i], t1: M.t[i], n: 0, slope: [], adx: [], er: [], chop: [], vol: [] }; }
      cur.t1 = M.t[i];
      if (!Number.isFinite(M.slope[i]) || !Number.isFinite(M.vol[i])) continue;
      cur.n++;
      cur.slope.push(M.slope[i]); cur.vol.push(M.vol[i]);
      if (Number.isFinite(M.adx[i])) cur.adx.push(M.adx[i]);
      if (Number.isFinite(M.er[i])) cur.er.push(M.er[i]);
      if (Number.isFinite(M.chop[i])) cur.chop.push(M.chop[i]);
    }
    flush();
    return out;
  }
  /** Mélange des régimes entre deux dates (secondes) : {shares: {regime: part}, dominant, n}. */
  function regimeMix(months, from, to) {
    const L = months.filter((m) => m.t1 >= from && m.t0 <= to), shares = {};
    L.forEach((m) => { shares[m.regime] = (shares[m.regime] || 0) + 1 / L.length; });
    const dominant = Object.keys(shares).sort((a, b) => shares[b] - shares[a])[0] || null;
    return { shares, dominant, n: L.length };
  }
  const isoT = (d) => Math.floor(Date.parse(String(d).slice(0, 10) + 'T00:00:00Z') / 1000);
  /** Résultats des simulations selon le régime dominant de leur période. list : [{from, to, returnPct}] */
  function regimeStats(list, months) {
    const by = {};
    for (const e of list) {
      if (!e.from || !e.to) continue;
      const mx = regimeMix(months, isoT(e.from), isoT(e.to));
      if (!mx.dominant) continue;
      (by[mx.dominant] = by[mx.dominant] || []).push(e.returnPct);
    }
    return ORDER.filter((k) => by[k]).map((k) => ({ regime: k, label: REGIMES[k].label, n: by[k].length, median: median(by[k]), winRate: (by[k].filter((v) => v > 0).length / by[k].length) * 100 }));
  }
  /** Verdict : régimes récents (24 derniers mois) comparés à ceux où la stratégie gagne. */
  function regimeVerdict(stats, months, recentMonths) {
    if (!stats.length || !months.length) return '';
    const k = recentMonths || 24, last = months.slice(-k), mix = {};
    last.forEach((m) => { mix[m.regime] = (mix[m.regime] || 0) + 1 / last.length; });
    const good = stats.filter((s) => s.n >= 2 && s.median > 0 && s.winRate >= 50).map((s) => s.regime);
    const bad = stats.filter((s) => s.n >= 2 && (s.median <= 0 || s.winRate < 50)).map((s) => s.regime);
    const pct = (L) => Math.round(L.reduce((s, r) => s + (mix[r] || 0), 0) * 100);
    const top = Object.keys(mix).sort((a, b) => mix[b] - mix[a]).slice(0, 2).map((r) => '« ' + REGIMES[r].label + ' » (' + Math.round(mix[r] * 100) + ' %)').join(' et ');
    let v = 'Sur les ' + last.length + ' derniers mois, le marché a surtout été en ' + top + '. ';
    if (good.length) v += 'Votre stratégie gagne surtout en ' + good.map((r) => '« ' + REGIMES[r].label + ' »').join(', ') + ' : ' + pct(good) + ' % des mois récents. ';
    if (bad.length) v += 'Elle perd plutôt en ' + bad.map((r) => '« ' + REGIMES[r].label + ' »').join(', ') + ' : ' + pct(bad) + ' % des mois récents.';
    if (bad.length && pct(bad) >= 50) v += ' Le marché récent lui est donc défavorable.';
    else if (good.length && pct(good) >= 50) v += ' Le marché récent lui est plutôt favorable.';
    return v.trim();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 2. Ce que « voit » la stratégie : ses indicateurs au moment des entrées
  // ---------------------------------------------------------------------------------------------------------------
  const RULE_KEYS = ['longEntry', 'shortEntry', 'longExit', 'shortExit'];
  const SKIP = /^(HOUR|MINUTE|WEEKDAY|DAY|MONTH|CROSS|CROSS_UP|CROSS_DOWN|RISING|FALLING|NEWS|ABS|MIN|MAX|PREV|CANDLE|PATTERN)$/;
  /** Indicateurs utilisés par la stratégie (appels uniques), avec leur série et la façon de les comparer. */
  function strategyFeatures(strat, bars, ctx) {
    const rules = R();
    if (!rules || !strat) return [];
    ctx = ctx || rules.makeContext(bars);
    const seen = new Map();
    for (const k of RULE_KEYS) {
      if (!strat[k] || !String(strat[k]).trim()) continue;
      let tree;
      try { tree = rules.parse(strat[k]); } catch (e) { continue; }
      rules.mapNodes(tree, (n) => {
        if (n.k === 'call' && !SKIP.test(n.name) && n.args.every((a) => a.k === 'num' || a.k === 'series')) {
          const txt = rules.stringify(n);
          if (!seen.has(txt) && seen.size < 12) seen.set(txt, n);
        }
        return undefined;
      });
    }
    const close = ctx.close, ind = I(), atr = ind.atr(ctx.high, ctx.low, close, 14), out = [];
    for (const [txt] of seen) {
      let s;
      try { s = rules.evaluateSeries(txt, ctx); } catch (e) { continue; }
      if (!Array.isArray(s)) continue;
      // indicateur « au niveau du prix » (moyenne, bande, stop…) : on compare l'écart au prix, en ATR
      const rel = [];
      for (let i = 0; i < s.length; i += Math.max(1, Math.floor(s.length / 200))) if (Number.isFinite(s[i]) && close[i]) rel.push(Math.abs(s[i] / close[i] - 1));
      const priceLevel = rel.length > 5 && median(rel) < 0.15;
      const vals = priceLevel ? s.map((v, i) => (Number.isFinite(v) && atr[i] > 0 ? (close[i] - v) / atr[i] : NaN)) : s;
      if (vals.filter(Number.isFinite).length < 10) continue;
      out.push({ name: priceLevel ? 'écart du prix à ' + txt + ' (en ATR)' : txt, raw: txt, priceLevel, series: vals });
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 3. Suiveur
  // ---------------------------------------------------------------------------------------------------------------
  const isStop = (t) => /stop|perte maximale|margin/i.test(t.reason || '') && !/suiveur|trailing|équilibre/i.test(t.reason || '');
  /** Prépare les trades : temps d'entrée / sortie (s), rendement en % du compte à l'entrée, durée en bougies. */
  function prepTrades(trades, eq) {
    return (trades || []).filter((t) => t.exitDate || t.exitIndex != null).map((t) => {
      const te = t.entryDate ? isoT2(t.entryDate) : null, tx = t.exitDate ? isoT2(t.exitDate) : te;
      let r = Number.isFinite(t.returnPct) ? t.returnPct : NaN;
      if (!Number.isFinite(r) && eq) { const v = eq.at(te); if (v > 0) r = (t.pnl / v) * 100; }
      return { te, tx, r: Number.isFinite(r) ? r : 0, bars: t.bars || (t.exitIndex - t.entryIndex) || 1, stop: isStop(t), entryIndex: t.entryIndex, dir: t.dir };
    }).filter((t) => Number.isFinite(t.tx)).sort((a, b) => a.tx - b.tx);
  }
  function isoT2(d) { if (typeof d === 'number') return d; const s = String(d); const v = Date.parse(s.length <= 10 ? s + 'T00:00:00Z' : (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z')); return Number.isFinite(v) ? Math.floor(v / 1000) : NaN; }
  /** Courbe du compte : {at(t) → valeur à la date t}. */
  function equityCurve(dates, equity) {
    const T = (dates || []).map(isoT2), V = equity || [];
    return {
      T, V,
      at(t) {
        if (!T.length) return NaN;
        let lo = 0, hi = T.length - 1;
        if (t < T[0]) return V[0];
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (T[m] <= t) lo = m; else hi = m - 1; }
        return V[lo];
      },
    };
  }
  /** Plus forte baisse (en %) d'une suite de rendements (en %), composés. */
  function maxDD(rets) { let v = 1, pk = 1, dd = 0; for (const r of rets) { v *= 1 + r / 100; if (v > pk) pk = v; dd = Math.max(dd, 1 - v / pk); } return dd * 100; }

  /**
   * État de santé à la date `at` (secondes).
   * opt : {trades (préparés), months (régimes), features, windowMonths=6, socleFrom, socleTo (secondes, facultatifs), eq}
   */
  function survival(opt) {
    const at = opt.at, W = (opt.windowMonths || 6) * 30.44 * DAY;
    const wFrom = at - W, MON = 30.44 * DAY, eq = opt.eq, eqStart = eq && eq.T && eq.T.length ? eq.T[0] : null, eqEnd = eqStart != null ? eq.T[eq.T.length - 1] : null;
    // socle : une plage (tout ce qui précède la fenêtre, ou jusqu'à socleTo), ou les époques choisies par l'utilisateur (socleRanges)
    const manual = !!(opt.socleRanges && opt.socleRanges.length);
    const ranges = manual ? opt.socleRanges.map((r) => [r[0], r[1]]).filter((r) => r[1] > r[0])
      : [[opt.socleFrom != null ? opt.socleFrom : -Infinity, Math.min(opt.socleTo != null ? opt.socleTo : wFrom, wFrom)]];
    const inR = (t) => ranges.some((r) => t >= r[0] && t <= r[1]);
    const sFrom = ranges.length ? Math.min(...ranges.map((r) => r[0])) : -Infinity, sTo = ranges.length ? Math.max(...ranges.map((r) => r[1])) : -Infinity;
    const socle = opt.trades.filter((t) => inR(t.tx)), win = opt.trades.filter((t) => t.tx > wFrom && t.tx <= at);
    // durée couverte par le socle (en mois), bornée par l'historique disponible
    const covered = (lo) => ranges.reduce((acc, r) => { const a = Math.max(r[0], lo), b = eqEnd != null && manual ? Math.min(r[1], eqEnd) : r[1]; return acc + Math.max(0, b - a); }, 0) / MON;
    const sMonths = socle.length ? Math.max(1, covered(manual ? (eqStart != null ? eqStart : -Infinity) : (socle[0].te || socle[0].tx))) : 0;
    const checks = [];
    const add = (fam, key, label, h, weight, detail, v) => checks.push({ fam, key, label, h: clamp01(h), weight, detail, v });
    const sMonthsEq = eqStart != null ? covered(eqStart) : 0, wMo = W / MON;
    // le socle doit couvrir au moins un an d'historique (au-delà de la fenêtre) ou 15 trades
    if (socle.length < 15 && sMonthsEq < 12 + wMo) return { at, ready: false, index: null, state: 'unknown', checks: [], nSocle: socle.length, nWindow: win.length, reason: 'Socle trop court : ' + socle.length + ' trades sur ' + Math.max(0, Math.round(sMonthsEq)) + ' mois (il faut au moins 15 trades ou ' + Math.round(12 + wMo) + ' mois d\'historique).' };
    const tradesOk = socle.length >= 10;
    const sR = socle.map((t) => t.r), wR = win.map((t) => t.r), ms = mean(sR), ss = sd(sR) || 1e-9;
    const pc = (v) => (v > 0 ? '+' : '') + fr(v, 2) + ' %';
    // --- résultats ---
    // résultat glissant : ce qu'aurait donné une simulation lancée au début de la fenêtre, comparé à toutes les périodes de même durée du socle
    if (eqStart != null && at - W >= eqStart) {
      const rr = (t) => { const a = eq.at(t - W), b = eq.at(t); return a > 0 ? (b / a - 1) * 100 : NaN; };
      const samples = [];
      for (const r of ranges) for (let u = Math.max(r[0], eqStart) + W; u <= Math.min(r[1], eqEnd); u += MON / 2) { const v = rr(u); if (Number.isFinite(v)) samples.push(v); }
      const cur = rr(at);
      if (samples.length >= 12 && Number.isFinite(cur)) {
        const pW = samples.filter((v) => v <= cur).length / samples.length, neg = samples.filter((v) => v < 0).length / samples.length;
        // une période perdante n'est grave que si le socle n'en faisait presque jamais d'aussi mauvaise
        const h = cur >= 0 ? 1 : Math.min(1, 0.05 + pW * 3);
        add('res', 'roll', 'Résultat glissant', h, 0.3,
          'Résultat des ' + Math.round(wMo) + ' derniers mois : ' + pc(cur) + '. Dans le socle, ' + Math.round(pW * 100) + ' % des périodes de ' + Math.round(wMo) + ' mois faisaient aussi mal ou pire (' + Math.round(neg * 100) + ' % étaient perdantes, médiane ' + pc(median(samples)) + ').', cur);
      }
    }
    if (tradesOk && win.length >= 3) {
      const mw = mean(wR), z = (mw - ms) / (ss / Math.sqrt(win.length));
      // gagner moins qu'au meilleur moment n'est pas mourir : tant que le gain moyen reste positif, ce contrôle ne descend pas sous 0,5
      add('res', 'exp', 'Gain moyen par trade', z >= 0 ? 1 : mw > 0 ? Math.max(0.5, 2 * normCdf(z)) : 2 * normCdf(z), 0.25,
        'Gain moyen par trade : ' + pc(mw) + ' sur les ' + win.length + ' derniers trades, contre ' + pc(ms) + ' dans le socle (' + socle.length + ' trades).');
      const ps = socle.filter((t) => t.r > 0).length / socle.length, pw = win.filter((t) => t.r > 0).length / win.length;
      const zw = (pw - ps) / Math.sqrt(Math.max(1e-9, ps * (1 - ps) / win.length));
      add('res', 'win', 'Part de trades gagnants', zw >= 0 ? 1 : mw > 0 ? Math.max(0.5, 2 * normCdf(zw)) : 2 * normCdf(zw), 0.1,
        'Trades gagnants : ' + Math.round(pw * 100) + ' % récemment, contre ' + Math.round(ps * 100) + ' % dans le socle.');
    }
    // baisse en cours, comparée aux baisses produites par des suites de trades du socle de même longueur
    const recent = opt.trades.filter((t) => t.tx <= at).slice(-Math.max(win.length, 5));
    if (tradesOk && recent.length >= 3) {
      const obs = maxDD(recent.map((t) => t.r)), rand = rng(1234 + socle.length), N = 400;
      let worse = 0;
      for (let k = 0; k < N; k++) { const seq = []; for (let j = 0; j < recent.length; j++) seq.push(sR[Math.floor(rand() * sR.length)]); if (maxDD(seq) >= obs) worse++; }
      const p = worse / N;
      add('res', 'dd', 'Baisse récente', obs < 0.5 ? 1 : Math.min(1, p * 4), 0.25,
        'Baisse sur les ' + recent.length + ' derniers trades : −' + fr(obs, 1) + ' %. ' + (p < 0.5 ? 'Le socle ne fait pire que dans ' + Math.round(p * 100) + ' % des tirages au hasard.' : 'Une baisse banale pour cette stratégie.'));
    }
    // --- comportement ---
    const wMonths = W / (30.44 * DAY), lamS = socle.length / (sMonths || 1), expN = lamS * wMonths;
    if (tradesOk && expN >= 2) {
      const zf = (win.length - expN) / Math.sqrt(expN);
      add('beh', 'freq', 'Nombre de trades', Math.abs(zf) < 1.5 ? 1 : 2 * normCdf(-Math.abs(zf)) * 4, 0.07,
        'Trades par mois : ' + fr(win.length / wMonths, 1) + ' récemment, contre ' + fr(lamS, 1) + ' dans le socle.');
    }
    if (tradesOk && win.length >= 3) {
      const ds = sd(socle.map((t) => t.bars)) || 1, dw = mean(win.map((t) => t.bars)), dm = mean(socle.map((t) => t.bars));
      const z = (dw - dm) / (ds / Math.sqrt(win.length));
      add('beh', 'dur', 'Durée des trades', Math.abs(z) < 2 ? 1 : 2 * normCdf(-Math.abs(z)) * 6, 0.03,
        'Durée moyenne : ' + fr(dw, 1) + ' bougies récemment, contre ' + fr(dm, 1) + ' dans le socle.');
      const qs = socle.filter((t) => t.stop).length / socle.length, qw = win.filter((t) => t.stop).length / win.length;
      const zq = (qw - qs) / Math.sqrt(Math.max(0.01, qs * (1 - qs)) / win.length);
      add('beh', 'stop', 'Sorties sur stop', zq <= 0 ? 1 : 2 * normCdf(-zq), 0.05,
        'Sorties sur stop : ' + Math.round(qw * 100) + ' % des trades récents, contre ' + Math.round(qs * 100) + ' % dans le socle.');
    }
    // --- marché vu par la stratégie ---
    if (tradesOk && opt.features && opt.features.length && win.length >= 4) {
      let worst = null;
      for (const f of opt.features) {
        const val = (t) => { const i = (t.entryIndex || 0) - 1; return i >= 0 ? f.series[i] : NaN; };
        const a = socle.map(val).filter(Number.isFinite), b = win.map(val).filter(Number.isFinite);
        if (a.length < 10 || b.length < 3) continue;
        const sa = sd(a) || 1e-9, smd = (mean(b) - mean(a)) / sa;
        if (!worst || Math.abs(smd) > Math.abs(worst.smd)) worst = { f, smd, ma: mean(a), mb: mean(b) };
      }
      if (worst) {
        const fmt = (v) => fr(v, Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2);
        add('mkt', 'ind', 'Indicateurs à l\'entrée', 1 - (Math.abs(worst.smd) - 0.6) / 1.4, 0.12,
          'Aux entrées récentes, ' + worst.f.name + ' vaut en moyenne ' + fmt(worst.mb) + ', contre ' + fmt(worst.ma) + ' dans le socle' +
          (Math.abs(worst.smd) >= 0.8 ? ' : la stratégie n\'entre plus dans les mêmes conditions.' : ' : conditions d\'entrée proches du socle.'));
      }
    }
    if (opt.months && opt.months.length) {
      // gain moyen du socle par régime (régime du mois d'entrée), puis gain attendu avec les régimes récents
      const regAt = (t) => { const ym = ymOf(t); const m = opt.months.find((x) => x.ym === ym); return m ? m.regime : null; };
      const byR = {};
      socle.forEach((t) => { const g = regAt(t.te || t.tx); if (g) (byR[g] = byR[g] || []).push(t.r); });
      const recentM = opt.months.filter((m) => m.t1 > wFrom && m.t0 <= at);
      if (tradesOk && recentM.length) {
        let exp = 0, known = 0;
        const mix = {};
        recentM.forEach((m) => { mix[m.regime] = (mix[m.regime] || 0) + 1; const L = byR[m.regime]; if (L && L.length >= 3) { exp += mean(L); known++; } });
        if (known) {
          exp /= known;
          const top = Object.keys(mix).sort((x, y) => mix[y] - mix[x])[0], L = byR[top];
          const z = exp / (ss / Math.sqrt(Math.max(3, win.length || 3)));
          add('mkt', 'reg', 'Régime du marché', exp >= 0 ? 1 : 2 * normCdf(z), 0.13,
            'Marché récent surtout en « ' + REGIMES[top].label + ' »' + (L && L.length >= 3 ? ' : dans ce régime, le socle gagnait en moyenne ' + pc(mean(L)) + ' par trade (' + L.length + ' trades).' : ' : régime peu vu dans le socle.'));
        }
      }
    }
    if (!checks.length) return { at, ready: false, index: null, state: 'unknown', checks, nSocle: socle.length, nWindow: win.length, reason: 'Pas assez de trades récents.' };
    const wSum = checks.reduce((s, c) => s + c.weight, 0);
    let idx = (checks.reduce((s, c) => s + c.h * c.weight, 0) / wSum) * 100;
    // un résultat très anormal ne peut pas être compensé par le reste
    const resMin = Math.min(...checks.filter((c) => c.fam === 'res').map((c) => c.h), 1);
    if (resMin < 0.1) idx = Math.min(idx, 45);
    if (resMin < 0.03) idx = Math.min(idx, 30);
    idx = Math.round(idx);
    const state = idx >= 70 ? 'alive' : idx >= 40 ? 'fragile' : 'dying';
    const out = { at, ready: true, index: idx, state, checks: checks.slice().sort((a, b) => a.h - b.h), nSocle: socle.length, nWindow: win.length };
    if (eqStart != null && at - 12 * MON >= eqStart) { const a = eq.at(at - 12 * MON), b = eq.at(at); if (a > 0) out.roll12 = (b / a - 1) * 100; }
    out.control = control(out);
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 4. Mécanisme de contrôle : règles explicites et niveaux d'action (repris plus tard dans l'admin, sur les vrais trades)
  // ---------------------------------------------------------------------------------------------------------------
  const CONTROL = { watchBelow: 70, alertBelow: 40, ruleBelow: 0.25, confirmMonths: 3 };
  const RULES = [
    { id: 'R1', keys: ['roll'], major: true, label: 'Résultat glissant anormal', text: 'Le résultat de la fenêtre est négatif et presque aucune période du socle ne faisait aussi mal.' },
    { id: 'R2', keys: ['dd'], major: true, label: 'Baisse anormale', text: 'La baisse des derniers trades est plus forte que presque toutes celles que le socle produit au hasard.' },
    { id: 'R3', keys: ['exp', 'win'], major: true, label: 'Avantage perdu', text: 'Le gain moyen par trade ou la part de gagnants est nettement sous le socle.' },
    { id: 'R4', keys: ['ind', 'reg'], major: false, label: 'Marché changé', text: 'Les indicateurs de la stratégie à l\'entrée, ou le régime du marché, ne ressemblent plus au socle.' },
    { id: 'R5', keys: ['freq', 'dur', 'stop'], major: false, label: 'Comportement changé', text: 'Nombre de trades, durée ou sorties sur stop inhabituels.' },
  ];
  const LEVELS = {
    ok: { label: 'Normal', icon: '✅', action: 'Rien à faire.' },
    watch: { label: 'Surveillance', icon: '👀', action: 'Surveiller : une règle est déclenchée ou l\'indice est sous ' + CONTROL.watchBelow + '.' },
    alert: { label: 'Alerte', icon: '🚨', action: 'Alerte : la fenêtre perd de l\'argent, et une règle de résultat (R1 à R3) est confirmée par une autre règle ou par un indice sous 55 (ou l\'indice est sous ' + CONTROL.alertBelow + '). Avertir l\'administrateur.' },
    stop: { label: 'Arrêt conseillé', icon: '⏹', action: 'Alerte maintenue ' + CONTROL.confirmMonths + ' mois de suite et résultat des 12 derniers mois négatif : mettre le plan en pause. L\'arrêt reste conseillé jusqu\'à une vraie reprise (12 derniers mois positifs et fenêtre gagnante, trois mois de suite).' },
  };
  /** Règles déclenchées et niveau (sans la confirmation dans le temps, gérée par le rejeu). */
  function control(s) {
    if (!s || !s.ready) return { level: 'ok', rules: [] };
    const by = {}; s.checks.forEach((c) => { by[c.key] = c; });
    const rules = RULES.map((r) => {
      const hit = r.keys.map((k) => by[k]).filter(Boolean).sort((a, b) => a.h - b.h)[0];
      return { id: r.id, label: r.label, text: r.text, major: r.major, on: !!hit && hit.h < CONTROL.ruleBelow, checked: !!hit, detail: hit ? hit.detail : '' };
    });
    const on = rules.filter((r) => r.on), major = on.filter((r) => r.major);
    // alerte : une règle majeure (résultats) confirmée par une autre règle ou par un indice bas ; ou indice très bas
    // pas d'alerte tant que la fenêtre gagne de l'argent (résultat glissant positif) : seulement « Surveillance »
    const losing = by.roll ? by.roll.v < 0 : true;
    let level = s.index < CONTROL.alertBelow || major.length >= 1 && (on.length >= 2 || s.index < 55) ? 'alert' : on.length >= 1 || s.index < CONTROL.watchBelow ? 'watch' : 'ok';
    if (level === 'alert' && !losing) level = 'watch';
    return { level, rules, losing };
  }
  const STATES = {
    alive: { label: 'Vivante', icon: '🟢' }, fragile: { label: 'Fragile', icon: '🟠' }, dying: { label: 'En train de mourir', icon: '🔴' }, unknown: { label: 'Pas encore jugée', icon: '⚪' },
  };

  /**
   * Rejeu mois par mois.
   * opt : {bars, trades (bruts), dates, equity, strat, windowMonths=6, socleTo (secondes, facultatif), alertBelow=40, horizonMonths=12}
   */
  function replay(opt) {
    const bars = opt.bars || [], months = opt.months || regimes(bars), eq = equityCurve(opt.dates, opt.equity);
    const trades = prepTrades(opt.trades, eq), alertBelow = opt.alertBelow || 40, H = (opt.horizonMonths || 12) * 30.44 * DAY;
    let features = [];
    try { features = strategyFeatures(opt.strat, bars, opt.ctx); } catch (e) { features = []; }
    const points = [];
    if (!trades.length || !bars.length) return { months, points, trades, features, alerts: [], current: null };
    const ends = [];
    // les mois commencent au début de la simulation (pas aux bougies de préchauffage des indicateurs)
    const first = new Date(Math.max(timeOf(bars[0]), eq.T && eq.T.length ? eq.T[0] : -Infinity) * 1000), last = timeOf(bars[bars.length - 1]);
    for (let d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1)); d.getTime() / 1000 <= last + DAY; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) ends.push(Math.min(last, d.getTime() / 1000 - 1));
    if (ends[ends.length - 1] !== last) ends.push(last);
    // Rejeu séquentiel, comme en réel :
    // - dès qu'une alerte commence, le socle est figé (les mois en alerte n'entrent pas dans la référence) ;
    // - un arrêt conseillé reste en place tant que la stratégie n'a pas vraiment récupéré
    //   (12 derniers mois positifs et fenêtre gagnante, trois mois de suite).
    // Socle choisi par l'utilisateur (ses époques « socle ») : référence fixe, jamais figée ni élargie ;
    // les mois à l'intérieur du socle ne sont pas jugés (c'est la référence).
    const SR = opt.socleRanges && opt.socleRanges.length ? opt.socleRanges : null;
    const inSocle = (t) => !!SR && SR.some((r) => t >= r[0] && t <= r[1]);
    const Wsec = (opt.windowMonths || 6) * 30.44 * DAY, userTo = opt.socleTo != null ? opt.socleTo : Infinity;
    let run = 0, frozen = null, stopped = false, recov = 0;
    for (const at of ends) {
      if (inSocle(at)) { stopped = false; run = 0; recov = 0; points.push({ t: at, ym: ymOf(at), roll12: null, index: null, state: 'unknown', ready: false, socle: true, level: 'ok', frozen: false, rules: [], top: 'Mois du socle (référence choisie)', eq: eq.at(at) }); continue; }
      const sTo = SR ? null : frozen != null ? Math.min(frozen, userTo) : (opt.socleTo != null ? opt.socleTo : null);
      const s = survival({ at, trades, months: months.filter((m) => m.t0 <= (SR ? Infinity : at)), features, windowMonths: opt.windowMonths, socleTo: sTo, socleRanges: SR, eq });
      let level = s.control ? s.control.level : 'ok';
      if (s.ready) {
        if (SR) frozen = null;
        if (stopped) {
          const good = s.roll12 >= 0 && s.control && !s.control.losing;
          recov = good ? recov + 1 : 0;
          if (recov >= 3) { stopped = false; recov = 0; run = 0; level = 'watch'; } else level = 'stop';
        } else if (level === 'alert') {
          if (frozen == null && !SR) frozen = at - Wsec;
          run++;
          if (run >= CONTROL.confirmMonths && !(s.roll12 >= 0)) { level = 'stop'; stopped = true; recov = 0; }
        } else {
          run = 0;
          if (level === 'ok') frozen = null;
        }
      }
      points.push({ t: at, ym: ymOf(at), roll12: s.roll12, index: s.index, state: s.state, ready: s.ready, level, frozen: frozen != null, rules: s.control ? s.control.rules.filter((r) => r.on).map((r) => r.id) : [], top: s.checks && s.checks[0] ? s.checks[0].detail : (s.reason || ''), eq: eq.at(at) });
    }
    // épisodes d'alerte : passage sous le seuil ; ce qui suit l'alerte dit si elle était justifiée
    const alerts = [], vEnd = points[points.length - 1].eq;
    const after = (p) => {
      const v0 = p.eq, A = points.filter((q) => q.t > p.t && q.t <= p.t + H), v1 = A.length ? A[A.length - 1].eq : NaN;
      return { next12: Number.isFinite(v0) && v0 > 0 && Number.isFinite(v1) ? (v1 / v0 - 1) * 100 : NaN, toEnd: Number.isFinite(v0) && v0 > 0 ? (vEnd / v0 - 1) * 100 : NaN, complete: !!A.length && A[A.length - 1].t >= p.t + H - 31 * DAY };
    };
    // épisode : de la première alerte au retour à « Normal » ; on note l'arrêt conseillé s'il arrive
    let ep = null, calm = 0;
    for (const p of points) {
      if (p.socle) { ep = null; continue; }
      if (!p.ready) continue;
      const hot = p.level === 'alert' || p.level === 'stop';
      if (!ep && hot) {
        const a = after(p);
        ep = { t: p.t, ym: p.ym, index: p.index, reason: p.top, rules: p.rules, next12: a.next12, toEnd: a.toEnd, complete: a.complete, falseAlarm: Number.isFinite(a.next12) && a.next12 > 0, stop: null };
        alerts.push(ep); calm = 0;
      }
      if (ep && !ep.stop && p.level === 'stop') { const a = after(p); ep.stop = { t: p.t, ym: p.ym, index: p.index, toEnd: a.toEnd, next12: a.next12, complete: a.complete }; }
      if (ep) { calm = p.level === 'ok' ? calm + 1 : 0; if (calm >= 2) ep = null; }
    }
    const lastAt = points.length ? points[points.length - 1].t : null;
    const current = lastAt != null ? survival({ at: lastAt, trades, months, features, windowMonths: opt.windowMonths, socleTo: SR ? null : frozen != null ? Math.min(frozen, userTo) : opt.socleTo, socleRanges: SR, eq }) : null;
    if (current && points.length) current.level = points[points.length - 1].level;
    return { months, points, trades, features, alerts, current, socleRanges: SR };
  }

    /** Construction de l'indice (affichée dans la page) : contrôles et poids, tels qu'utilisés par survival(). */
  const INDEX_PARTS = [
    { fam: 'Résultats', label: 'Résultat glissant', w: 30, text: 'résultat des derniers mois (la fenêtre) comparé à toutes les périodes de même durée du socle' },
    { fam: 'Résultats', label: 'Gain moyen par trade', w: 25, text: 'test statistique contre le gain moyen du socle (pas de pénalité forte tant qu\'il reste positif)' },
    { fam: 'Résultats', label: 'Baisse récente', w: 25, text: 'baisse des derniers trades comparée à 400 tirages au hasard des trades du socle' },
    { fam: 'Résultats', label: 'Part de trades gagnants', w: 10, text: 'comparée à celle du socle' },
    { fam: 'Marché', label: 'Régime du marché', w: 13, text: 'gain que le socle faisait dans les régimes de marché des derniers mois' },
    { fam: 'Marché', label: 'Indicateurs à l\'entrée', w: 12, text: 'valeurs des indicateurs de la stratégie au moment des entrées, comparées au socle' },
    { fam: 'Comportement', label: 'Nombre de trades', w: 7, text: 'trades par mois comparés au socle' },
    { fam: 'Comportement', label: 'Sorties sur stop', w: 5, text: 'part des trades fermés sur stop' },
    { fam: 'Comportement', label: 'Durée des trades', w: 3, text: 'durée moyenne comparée au socle' },
  ];

  /**
   * Résumé de l'état actuel (pastille d'un FX, plan publié, admin) à partir d'un rejeu.
   * {ready, level, levelValue, label, icon, index, state, month, since, rules, reasons, alerts, stops}
   */
  function reasonsOf(last, cur) {
    const out = [];
    if (Number.isFinite(last.roll12) && last.level !== 'ok') out.push('Résultat des 12 derniers mois : ' + (last.roll12 >= 0 ? '+' : '−') + Math.abs(last.roll12).toFixed(1).replace('.', ',') + ' %');
    (last.rules || []).forEach((id) => { const r = RULES.find((x) => x.id === id); if (r) out.push(r.id + ' ' + r.label); });
    (cur.checks || []).filter((c) => c.h < 0.7).slice(0, 3).forEach((c) => out.push(c.label + ' : ' + c.detail));
    if (!out.length && last.top && last.level !== 'ok') out.push(last.top);
    if (last.level === 'stop' && last.index >= 55) out.push('Indice redevenu correct, mais l\'arrêt reste conseillé tant que la stratégie n\'a pas vraiment repris (3 mois de suite avec 12 derniers mois positifs).');
    return out.slice(0, 5);
  }
  function summary(rp) {
    const pts = (rp && rp.points) || [], last = pts.filter((p) => p.ready && !p.socle).pop();
    if (!last) return { ready: false, level: null, label: 'Pas encore jugé', icon: '⚪', reasons: [(rp && rp.current && rp.current.reason) || 'Pas assez de trades hors du socle pour juger.'] };
    const VAL = { ok: 1, watch: 0.75, alert: 0.25, stop: 0 }, cur = rp.current || {};
    let since = last.ym;
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; if (p.socle || !p.ready || p.level !== last.level) break; since = p.ym; }
    return { ready: true, level: last.level, levelValue: VAL[last.level], label: LEVELS[last.level].label, icon: LEVELS[last.level].icon, index: last.index, state: last.state,
      month: last.ym, since: since, rules: last.rules || [], reasons: reasonsOf(last, cur),
      alerts: (rp.alerts || []).length, stops: (rp.alerts || []).filter((a) => a.stop).length };
  }
  F.tracker = { summary, INDEX_PARTS, REGIMES, ORDER, STATES, CONTROL, RULES, LEVELS, control, regimes, regimeMix, regimeStats, regimeVerdict, strategyFeatures, survival, replay, prepTrades, equityCurve, maxDD, classify };
})(typeof window !== 'undefined' ? window : globalThis);
