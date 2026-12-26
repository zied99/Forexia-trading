/* Forexia — backtest « courtier » : reproduit l'Expert Advisor dans le testeur de MetaTrader 5.
 *
 * Données : bougies du courtier (prix bid + spread en points), bougies plus fines pour le
 * déroulé intra-bougie (comme le mode « 1 minute OHLC » de MT5), caractéristiques du
 * symbole (contrat, lots, swap) et du compte (devise), taux de conversion vers la devise du compte.
 *
 * Règles (identiques à l'EA généré par js/mql5.js) :
 *  - signaux calculés à la clôture d'une bougie, ordre exécuté à l'ouverture de la suivante ;
 *  - achat au prix ask (bid + spread), vente au prix bid ; un achat se clôture au bid, une vente à l'ask ;
 *  - taille : comme le backtest (capital × exposition × levier), lots fixes ou % de risque,
 *    plafonnée, limitée à 90 % de la marge libre, arrondie au pas de lot du courtier ;
 *  - ordre annulé si le spread dépasse le maximum ; stop-loss / take-profit testés bougie fine
 *    par bougie fine (le stop d'abord si les deux sont touchés dans la même) ;
 *  - swap à chaque passage de minuit (jour de semaine), triplé le jour indiqué par le courtier ;
 *  - clôture forcée si les fonds propres tombent sous le niveau de stop-out du courtier. */
(function (root) {
  'use strict';
  const F = root.Forexia;

  function pipOf(spec) { return spec.digits === 3 || spec.digits === 5 ? 10 * spec.point : spec.point; }
  function roundTo(v, digits) { const m = Math.pow(10, digits); return Math.round(v * m) / m; }

  /** Facteur devise de cotation -> devise du compte à l'instant t (conv : {rates: [[t, close]], divide}). */
  function convFactor(conv, t) {
    if (!conv || !conv.rates || !conv.rates.length) return 1;
    const r = conv.rates;
    let lo = 0, hi = r.length - 1;
    if (t <= r[0][0]) lo = 0;
    else {
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (r[mid][0] <= t) lo = mid; else hi = mid - 1; }
    }
    const rate = r[lo][1];
    return conv.divide ? 1 / rate : rate;
  }

  // Nombre de swaps entre deux instants (secondes, heure du serveur) : un par minuit franchi
  // après un jour de semaine, triple pour le jour indiqué par le courtier (mercredi en général).
  function swapNights(t0, t1, triple) {
    let n = 0;
    for (let d = Math.floor(t0 / 86400); d < Math.floor(t1 / 86400); d++) {
      const wd = new Date(d * 86400000).getUTCDay();
      if (wd >= 1 && wd <= 5) n += wd === triple ? 3 : 1;
    }
    return n;
  }

  /**
   * @param bars     [{date, t, open, high, low, close, spread}] bougies du courtier (bid)
   * @param strategy règles + stopLossPips / takeProfitPips
   * @param s        {capital, leverage, exposurePct, sizing, fixedLots, riskPct, maxLots, maxSpreadPips, startIndex}
   * @param broker   {spec, account, conv, sub}
   */
  function runBrokerBacktest(bars, strategy, s, broker) {
    const n = bars.length, start = Math.max(1, s.startIndex || 0);
    if (n - start < 2) throw new Error('Pas assez de données sur la période choisie.');
    const spec = broker.spec, point = spec.point, pip = pipOf(spec), C = spec.contract;
    const step = spec.volumeStep || 0.01, vmin = spec.volumeMin || 0.01, vmax = spec.volumeMax || 100;
    const volDigits = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
    const soLevel = (broker.account && broker.account.marginSoSo ? broker.account.marginSoSo : 50) / 100;
    const T = F.trade;
    const { signals: S } = F.backtest.compileStrategy(strategy, bars);
    const A = T.atrSeries(bars, strategy), pause = T.makePause(strategy), news = T.makeNews(s.news);
    const commission = s.commissionPerLot || 0;
    const span = (i) => (i + 1 < n ? bars[i + 1].t - bars[i].t : i > 0 ? bars[i].t - bars[i - 1].t : 86400);
    // Fin de la dernière bougie : début + durée d'une bougie (plus petit écart entre les dernières bougies, un week-end ne
    // compte pas). Le détail fin (M1…) envoyé peut dépasser la période : il ne doit jamais être lu au-delà.
    const lastEnd = (() => { let d = Infinity; for (let i = Math.max(1, n - 10); i < n; i++) d = Math.min(d, bars[i].t - bars[i - 1].t); return bars[n - 1].t + (Number.isFinite(d) && d > 0 ? d : 86400); })();
    const sub = broker.sub && broker.sub.length ? broker.sub : null;
    const notes = new Set();
    const diag = { signals: 0, paused: 0, newsBlocked: 0, spreadDelayed: 0, spreadMissed: 0, lotsTooSmall: 0, orderFailed: 0 };

    let balance = s.capital, pos = null, pending = null, ruined = false, barsInMarket = 0, subIdx = 0;
    // Perte maximale (% du capital de départ, retraits comptés comme gardés) : comme l'EA d'un plan, position fermée et arrêt.
    const maxLoss = s.maxLossPct > 0 && s.maxLossPct < 100 ? s.maxLossPct / 100 : 0;
    let halted = null;
    const trades = [], equity = [], dates = [];
    const wd = F.backtest.makeWithdrawals(s, bars);

    // Spread : réel du courtier (bougie par bougie, comme le testeur MT5), fixe, ou réel + marge de sécurité.
    const fixedSp = (s.spreadPips || 0) * pip;
    const sp = s.spreadMode === 'fixed' ? () => fixedSp : s.spreadMode === 'add' ? (b) => (b.spread || 0) * point + fixedSp : (b) => (b.spread || 0) * point;
    const conv = (t) => convFactor(broker.conv, t);

    function lotsFor(entry, t, eq, slDist) {
      const k = conv(t);
      const perLot = entry * C * k; // valeur d'un lot dans la devise du compte
      let lots = s.fixedLots || 0.01;
      if (s.sizing === 'backtest') lots = (eq * (s.exposurePct || 100) / 100 * s.leverage) / perLot;
      else if (s.sizing === 'risk') {
        if (slDist > 0) lots = (eq * (s.riskPct || 1) / 100) / (slDist * C * k);
        else notes.add('Mode risque sans stop-loss : lots fixes utilisés.');
      }
      lots = Math.min(lots, s.maxLots || 1);
      const margin1 = perLot / s.leverage;
      lots = Math.min(lots, (eq * 0.9) / margin1);
      lots = Math.floor(lots / step + 1e-9) * step;
      if (lots < vmin) return 0;
      return roundTo(Math.min(lots, vmax), volDigits);
    }
    function pnlAt(price, t) { return (price - pos.entry) * pos.dir * C * pos.lots * conv(t) + pos.swap - pos.comm; }

    function open(dir, i, bid, spread, t) {
      const entry = roundTo(dir > 0 ? bid + spread : bid, spec.digits);
      const d = T.distances(strategy, A ? A[i - 1] : NaN, pip);
      if (s.sizing === 'risk' && !(d.sl > 0)) notes.add('Mode risque sans stop-loss : lots fixes utilisés.');
      if (halted) return;
      const lots = lotsFor(entry, t, balance, d.sl);
      if (lots <= 0) { diag.lotsTooSmall++; notes.add('Ordres annulés : taille inférieure au minimum du courtier (' + vmin + ' lot).'); return; }
      pos = {
        dir: dir, entry: entry, lots: lots, entryIndex: i, entryT: t, swap: 0, lastT: t, comm: commission * lots,
        sl: d.sl ? roundTo(entry - dir * d.sl, spec.digits) : null,
        tp: d.tp ? roundTo(entry + dir * d.tp, spec.digits) : null, trail: d.trail, be: d.be, beDone: false,
        spreadCost: spread * C * lots * conv(t), margin: (entry * C * conv(t) / s.leverage) * lots,
      };
    }
    function close(i, price, reason, t) {
      const gross = (price - pos.entry) * pos.dir * C * pos.lots * conv(t);
      const pnl = gross + pos.swap - pos.comm;
      balance += pnl;
      trades.push({
        dir: pos.dir, entryDate: bars[pos.entryIndex].date, exitDate: bars[i].date, entryIndex: pos.entryIndex, exitIndex: i,
        entryPrice: pos.entry, exitPrice: price, lots: pos.lots, pips: (price - pos.entry) * pos.dir / pip,
        pnl: pnl, swap: pos.swap, cost: pos.spreadCost + pos.comm, commission: pos.comm, reason: reason, bars: i - pos.entryIndex, notional: pos.lots * C,
      });
      pause.onClose(i, pnl);
      pos = null;
      if (balance <= 0) { balance = 0; ruined = true; }
      wd.check(i, balance, (amount) => { balance -= amount; });
    }
    function chargeSwap(t) {
      if (!pos || t <= pos.lastT) return;
      const nights = swapNights(pos.lastT, t, spec.swapRollover3days == null ? 3 : spec.swapRollover3days);
      pos.lastT = t;
      if (!nights) return;
      const rate = pos.dir > 0 ? spec.swapLong || 0 : spec.swapShort || 0;
      const mode = spec.swapMode, k = conv(t);
      let perLot = 0;
      if (mode === 1) perLot = rate * point * C * k; // en points
      else if (mode === 2 || mode === 3) perLot = rate * pos.entry * k; // devise de base / de marge
      else if (mode === 4) perLot = rate; // devise du compte
      else if (mode) notes.add('Mode de swap du courtier non pris en charge : swaps ignorés.');
      pos.swap += perLot * pos.lots * nights;
    }

    // Déroulé intra-bougie : stops testés sur chaque bougie fine.
    function checkStops(i, b, first) {
      const spr = sp(b);
      // prix vus par la position : bid pour un achat, ask (bid + spread) pour une vente
      const o = pos.dir > 0 ? b.open : b.open + spr, hi = pos.dir > 0 ? b.high : b.high + spr, lo = pos.dir > 0 ? b.low : b.low + spr;
      const worse = pos.dir > 0 ? lo : hi, better = pos.dir > 0 ? hi : lo;
      // perte maximale : prix (vu par la position) où « compte + retraits » atteint capital × (1 − perte max)
      const lossLv = maxLoss ? pos.entry + (pos.dir * (s.capital * (1 - maxLoss) - wd.taken() - balance - pos.swap + pos.comm)) / (C * pos.lots * conv(b.t)) : null;
      const lossHit = lossLv !== null && Number.isFinite(lossLv) && (pos.dir > 0 ? worse <= lossLv : worse >= lossLv);
      const slHit = pos.sl !== null && (pos.dir > 0 ? worse <= pos.sl : worse >= pos.sl);
      if (lossHit && (!slHit || (pos.dir > 0 ? lossLv > pos.sl : lossLv < pos.sl))) {
        close(i, first && (pos.dir > 0 ? o <= lossLv : o >= lossLv) ? o : roundTo(lossLv, spec.digits), 'Perte maximale', b.t);
        halt(i); return;
      }
      if (slHit) {
        close(i, first && (pos.dir > 0 ? o <= pos.sl : o >= pos.sl) ? o : pos.sl, 'Stop-loss', b.t); return;
      }
      // Objectifs favorables : take-profit et, en mode « retrait dès le seuil », le prix où le compte atteint le seuil ;
      // le plus proche du prix d'entrée est touché en premier.
      const wLevel = wd.immediate ? pos.entry + (pos.dir * (wd.target - balance - pos.swap)) / (C * pos.lots * conv(b.t)) : null;
      const reach = (lv) => lv !== null && Number.isFinite(lv) && (pos.dir > 0 ? better >= lv : better <= lv);
      const tpOk = reach(pos.tp), wOk = reach(wLevel);
      const at = (lv) => (first && (pos.dir > 0 ? o >= lv : o <= lv) ? o : lv);
      if (wOk && (!tpOk || (pos.dir > 0 ? wLevel <= pos.tp : wLevel >= pos.tp))) { close(i, at(wLevel), 'Retrait', b.t); return; }
      if (tpOk) { close(i, at(pos.tp), 'Take-profit', b.t); return; }
      // stop-out : fonds propres au pire prix de la bougie fine
      const worst = pos.dir > 0 ? b.low : b.high + spr;
      if (balance + pnlAt(worst, b.t) < soLevel * pos.margin) { close(i, worst, 'Margin call', b.t); return; }
      // stop suiveur / passage à l'équilibre (niveaux arrondis au point, comme un OrderModify)
      const before = pos.sl;
      T.updateStops(pos, pos.entry, better);
      if (pos.sl !== before && pos.sl !== null) pos.sl = roundTo(pos.sl, spec.digits);
    }

    function halt(i) { if (!halted) { halted = { date: bars[i].date, value: balance + wd.taken() }; pending = null; } }
    for (let i = start; i < n; i++) {
      const bar = bars[i], tNext = i + 1 < n ? bars[i + 1].t : lastEnd; // jamais de bougies fines après la période
      const subs = [];
      if (sub) {
        while (subIdx < sub.length && sub[subIdx].t < bar.t) subIdx++;
        let j = subIdx;
        while (j < sub.length && sub[j].t < tNext) subs.push(sub[j++]);
      }
      if (!subs.length) subs.push(bar);
      chargeSwap(bar.t);
      if (!ruined) wd.tick(i, balance, pos ? pos.margin : 0, (amount) => { balance -= amount; });
      const first = subs[0], spread0 = sp(first);
      let fromK = 0;
      if (pending && !ruined) {
        if (pending.exit && pos) close(i, pos.dir > 0 ? first.open : roundTo(first.open + spread0, spec.digits), pending.reason || 'Signal', bar.t);
        if (!pos && !ruined) wd.tick(i, balance, 0, (amount) => { balance -= amount; });
        if (pending.enter && !pos && !ruined) diag.signals++;
        if (pending.enter && !pos && !ruined && news.active && news.hits(bar.t, bar.t + span(i))) { diag.newsBlocked++; pending.enter = 0; }
        if (pending.enter && !pos && !ruined) {
          // Comme l'EA : si le spread est trop large, nouvel essai à la bougie fine suivante, jusqu'à la fin de la bougie.
          let k = 0;
          while (k < subs.length && s.maxSpreadPips > 0 && sp(subs[k]) / pip > s.maxSpreadPips) k++;
          if (k > 0) diag.spreadDelayed++;
          if (k < subs.length) { open(pending.enter, i, subs[k].open, sp(subs[k]), subs[k].t); fromK = k; }
          else { diag.spreadMissed++; notes.add('Ordres non exécutés : spread supérieur à ' + s.maxSpreadPips + ' pips pendant toute la bougie.'); }
        }
        pending = null;
      }
      if (pos && news.closeMode && news.hits(bar.t, bar.t + span(i))) close(i, pos.dir > 0 ? first.open : roundTo(first.open + spread0, spec.digits), 'Annonce', bar.t);
      if (pos) {
        barsInMarket++;
        for (let k = fromK; k < subs.length && pos; k++) {
          if (k > fromK) chargeSwap(subs[k].t);
          checkStops(i, subs[k], k === fromK);
        }
      }
      const last = subs[subs.length - 1];
      if (i === n - 1) {
        if (pos) close(i, pos.dir > 0 ? bar.close : roundTo(bar.close + sp(last), spec.digits), 'Fin de période', bar.t);
      } else if (!ruined && !halted) {
        pending = F.backtest.decide(S, i, pos, pause, diag, strategy);
      }
      if (maxLoss && !pos && !halted && balance + wd.taken() <= s.capital * (1 - maxLoss) + 1e-9) halt(i);
      equity.push(pos ? balance + pnlAt(pos.dir > 0 ? bar.close : bar.close + sp(last), bar.t) : balance);
      dates.push(bar.date);
      wd.mark();
    }
    const res = wd.finish({ trades: trades, equity: equity, dates: dates, startIndex: start, ruined: ruined, notes: [...notes], diag: diag }, barsInMarket);
    res.stats.totalSwap = trades.reduce((a, t) => a + t.swap, 0);
    res.stats.maxLossHit = halted; res.stats.maxLossPct = maxLoss * 100;
    return res;
  }

  /** Bougies fines compactées par la passerelle 1.10 (écarts en points entiers) -> colonnes {t, open, high, low, close, spread}. */
  function unpackSub(p) {
    const n = p.t.length, sc = Math.pow(10, p.digits);
    const t = new Array(n), open = new Array(n), high = new Array(n), low = new Array(n), close = new Array(n), spread = new Array(n);
    let tt = 0, pc = 0;
    for (let i = 0; i < n; i++) {
      tt += p.t[i];
      const o = pc + p.o[i], c = o + p.c[i];
      t[i] = tt; open[i] = o / sc; high[i] = (o + p.h[i]) / sc; low[i] = (o - p.l[i]) / sc; close[i] = c / sc; spread[i] = p.s[i];
      pc = c;
    }
    return { t: t, open: open, high: high, low: low, close: close, spread: spread };
  }

  // ---------- Robustesse aux mèches du rollover ----------
  /* Au changement de jour du courtier (bougie qui commence à 00:00, heure du serveur), le spread s'élargit et chaque
   * courtier, voire chaque compte (démo / réel), y laisse une mèche différente : jusqu'à une dizaine de pips mesurés sur
   * USD/JPY entre la démo et le réel FxPro. Les indicateurs qui lisent les hauts et bas (ADX, ATR, Stochastique…)
   * en dépendent. On rejoue donc une simulation avec des mèches de minuit tirées au hasard, pour voir si elle tient. */
  function rng(seed) { let x = (Number(seed) || 1) % 2147483647; if (x <= 0) x += 2147483646; return () => (x = (x * 16807) % 2147483647) / 2147483647; }
  /** Copie des bougies dont celles de minuit (heure du serveur ; toutes en D1) ont un plus bas et un plus haut
   *  repoussés de 0 à maxPips (le plus souvent peu, parfois beaucoup). Ouverture et clôture inchangées. */
  function perturbRollover(bars, o) {
    o = o || {};
    const pip = o.pip || 0.0001, max = o.maxPips == null ? 8 : Number(o.maxPips), rnd = rng(o.seed), hour = o.hour == null ? 0 : o.hour;
    return bars.map((b) => {
      const h = b.t != null ? new Date(b.t * 1000).getUTCHours() : Number(String(b.date || '').slice(11, 13)) || 0;
      if (h !== hour) return b;
      const lo = rnd() < 0.7 ? rnd() * rnd() * max * pip : 0, hi = rnd() < 0.35 ? rnd() * rnd() * max * pip : 0;
      if (!lo && !hi) return b;
      return Object.assign({}, b, { low: b.low - lo, high: b.high + hi });
    });
  }
  /** Verdict à partir de [{base: résultat %, variants: [résultats %]}] (une ligne par simulation). */
  function robustVerdict(rows, min) {
    const okMin = Number.isFinite(Number(min)) && min !== null && min !== '' ? Number(min) : 80, watchMin = Math.round(okMin * 0.6);
    const med = (a) => { const v = a.filter(Number.isFinite).sort((x, y) => x - y); return v.length ? (v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : NaN; };
    const per = rows.filter((r) => Number.isFinite(r.base) && r.variants.length).map((r) => {
      const all = r.variants.filter(Number.isFinite), lo = Math.min(...all), hi = Math.max(...all);
      const flip = all.some((v) => Math.sign(v) !== Math.sign(r.base) && Math.abs(v - r.base) > 0.5);
      const tol = Math.max(2, Math.abs(r.base) * 0.25), wide = all.some((v) => Math.abs(v - r.base) > tol);
      return Object.assign({}, r, { lo, hi, spread: hi - lo, flip, fragile: flip || wide, worst: Math.min(lo, r.base) });
    });
    const n = per.length, fragile = per.filter((r) => r.fragile).length, flips = per.filter((r) => r.flip).length;
    const score = n ? Math.round(((n - fragile) / n) * 100) : null;
    const winsBase = per.filter((r) => r.base > 0).length, winsWorst = per.filter((r) => r.lo > 0).length;
    return { n, fragile, flips, score, level: score == null ? 'none' : score >= okMin ? 'ok' : score >= watchMin ? 'watch' : 'ko', min: okMin,
      medBase: med(per.map((r) => r.base)), medWorst: med(per.map((r) => r.lo)), medSpread: med(per.map((r) => r.spread)), winsBase, winsWorst, rows: per };
  }

  F.broker = { runBrokerBacktest, convFactor, swapNights, pipOf, unpackSub, perturbRollover, robustVerdict };
})(typeof window !== 'undefined' ? window : globalThis);
