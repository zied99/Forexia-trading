/* Forexia — moteur de backtest.
 *
 * Hypothèses :
 *  - Les signaux sont calculés à la clôture d'une barre et exécutés à l'ouverture
 *    de la barre suivante (pas de biais d'anticipation).
 *  - Une seule position à la fois. Un signal d'entrée opposé ferme la position
 *    en cours et ouvre la position inverse.
 *  - Taille : notionnel = capital disponible × exposition % × levier.
 *  - Le stop-loss / take-profit est testé en intra-barre (plus haut / plus bas).
 *    Si les deux sont touchés dans la même barre, on retient le stop (prudent).
 *  - Clôture forcée (« margin call ») quand les fonds propres tombent sous
 *    `marginCloseOut` % de la marge utilisée (50 % comme la règle ESMA).
 *  - Spread payé à l'ouverture de chaque position. */
(function (root) {
  'use strict';
  const R = root.Forexia.rules;

  function pipSizeFor(pair) { return /JPY|HUF/.test(pair) ? 0.01 : 0.0001; } // (courtier MT5 : taille lue dans la fiche du symbole)

  function compileStrategy(strategy, bars) {
    const ctx = R.makeContext(root.Forexia.trade ? root.Forexia.trade.neutralBars(bars, strategy) : bars);
    const sig = {};
    for (const key of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) {
      try { sig[key] = R.evaluateRule(strategy[key] || '', ctx); }
      catch (e) { e.message = labelOf(key) + ' : ' + e.message; throw e; }
    }
    return { signals: sig, ctx: ctx };
  }
  function labelOf(key) {
    return { longEntry: 'Entrée achat', longExit: 'Sortie achat', shortEntry: 'Entrée vente', shortExit: 'Sortie vente' }[key];
  }

  /**
   * @param bars      [{date, open, high, low, close}] triées par date
   * @param strategy  {longEntry, longExit, shortEntry, shortExit, stopLossPips, takeProfitPips}
   * @param settings  {capital, leverage, exposurePct, spreadPips, pair, startIndex, marginCloseOut}
   */
  function runBacktest(bars, strategy, settings) {
    const n = bars.length;
    const start = Math.max(1, settings.startIndex || 0);
    if (n - start < 2) throw new Error('Pas assez de données sur la période choisie.');
    const pip = settings.pipSize || pipSizeFor(settings.pair || '');
    const leverage = settings.leverage, exposure = (settings.exposurePct ?? 100) / 100;
    const closeOutRatio = (settings.marginCloseOut ?? 50) / 100;
    const spread = (settings.spreadPips || 0) * pip;
    const T = root.Forexia.trade;
    const { signals: S, ctx } = compileStrategy(strategy, bars);
    const tm = ctx.t, A = T.atrSeries(bars, strategy), pause = T.makePause(strategy), news = T.makeNews(settings.news);
    const span = (i) => (i + 1 < n ? tm[i + 1] - tm[i] : i > 0 ? tm[i] - tm[i - 1] : 86400);
    const commission = settings.commissionPerLot || 0;
    const diag = { signals: 0, paused: 0, newsBlocked: 0, lotsTooSmall: 0, spreadDelayed: 0, spreadMissed: 0, orderFailed: 0 };
    // Perte maximale (% du capital de départ, retraits comptés comme gardés) : position fermée et plus aucun trade, comme l'EA d'un plan.
    const maxLoss = settings.maxLossPct > 0 && settings.maxLossPct < 100 ? settings.maxLossPct / 100 : 0;
    let halted = null; // {date, value} une fois la perte maximale atteinte

    let cash = settings.capital;
    let pos = null; // {dir, entryPrice, entryIndex, notional, margin, cost, sl, tp}
    let pending = null; // {exit: bool, enter: 1|-1|0}
    const trades = [], equity = [], dates = [];
    let ruined = false;

    function pnlAt(price) { return pos.notional * pos.dir * (price / pos.entryPrice - 1); }

    function open(dir, i) {
      if (cash <= 0 || halted) return;
      diag.signals++;
      // Annonce économique pendant la bougie d'entrée : pas de nouvelle position.
      if (news.active && news.hits(tm[i], tm[i] + span(i))) { diag.newsBlocked++; return; }
      const price = bars[i].open;
      const d = T.distances(strategy, A ? A[i - 1] : NaN, pip);
      // Taille : capital × exposition × levier, lots fixes, ou % du capital risqué jusqu'au stop.
      let notional = cash * exposure * leverage;
      if (settings.sizing === 'fixed') notional = (settings.fixedLots || 0.01) * 100000 * price;
      else if (settings.sizing === 'risk' && d.sl > 0) notional = (cash * (settings.riskPct || 1)) / 100 / (d.sl / price);
      notional = Math.min(notional, cash * leverage);
      const lots = notional / (100000 * price);
      const cost = notional * (spread / price) + commission * lots;
      pos = {
        dir: dir, entryPrice: price, entryIndex: i, notional: notional, margin: notional / leverage, cost: cost, lots: lots,
        sl: d.sl ? price - dir * d.sl : null, tp: d.tp ? price + dir * d.tp : null, trail: d.trail, be: d.be, beDone: false,
      };
      cash -= cost;
    }

    function close(i, price, reason) {
      const pnl = pnlAt(price);
      cash += pnl;
      const net = pnl - pos.cost;
      trades.push({
        dir: pos.dir, entryDate: bars[pos.entryIndex].date, exitDate: bars[i].date, entryIndex: pos.entryIndex,
        exitIndex: i, entryPrice: pos.entryPrice, exitPrice: price, notional: pos.notional,
        pips: (pos.dir * (price - pos.entryPrice)) / pip, pnl: net, cost: pos.cost,
        returnPct: (net / pos.margin) * 100 * exposure, reason: reason, bars: i - pos.entryIndex, lots: pos.lots,
      });
      pause.onClose(i, net);
      pos = null;
      if (cash <= 0) { cash = 0; ruined = true; }
      wd.check(i, cash, (amount) => { cash -= amount; });
    }

    // Prix auquel les fonds propres atteignent le seuil de clôture forcée.
    function liquidationPrice() {
      const equityAtEntry = cash + 0; // les frais sont déjà déduits de cash
      const target = closeOutRatio * pos.margin; // fonds propres minimum
      // cash + notional*dir*(p/entry - 1) = target
      return pos.entryPrice * (1 + (target - equityAtEntry) / (pos.notional * pos.dir));
    }

    const wd = makeWithdrawals(settings, bars);
    function halt(i) { if (!halted) { halted = { date: bars[i].date, value: cash + wd.taken() }; pending = null; } }
    let barsInMarket = 0;
    for (let i = start; i < n; i++) {
      const bar = bars[i];
      // 0) retrait régulier (mensuel / tous les N jours)
      if (!ruined) wd.tick(i, cash, pos ? pos.margin : 0, (amount) => { cash -= amount; });
      // 1) ordres en attente à l'ouverture
      if (pending && !ruined) {
        if (pending.exit && pos) close(i, bar.open, pending.reason || 'Signal');
        if (!pos && !ruined) wd.tick(i, cash, 0, (amount) => { cash -= amount; });
        if (pending.enter && !pos && !ruined) open(pending.enter, i);
        pending = null;
      }
      // 2) stops intra-barre
      if (pos && news.closeMode && news.hits(tm[i], tm[i] + span(i))) close(i, bar.open, 'Annonce');
      if (pos) {
        barsInMarket++;
        const liq = liquidationPrice();
        const worst = pos.dir > 0 ? bar.low : bar.high;
        const best = pos.dir > 0 ? bar.high : bar.low;
        const hit = (level) => level !== null && (pos.dir > 0 ? worst <= level : worst >= level);
        const fill = (level) => (pos.dir > 0 ? Math.min(bar.open, level) : Math.max(bar.open, level));
        // le niveau défavorable le plus proche est touché en premier
        // perte maximale : prix où « compte + retraits » atteint capital × (1 − perte max)
        const lossLv = maxLoss ? pos.entryPrice * (1 + (settings.capital * (1 - maxLoss) - wd.taken() - cash) / (pos.notional * pos.dir)) : null;
        // le niveau défavorable touché en premier est le plus proche du prix d'entrée
        const lvls = [[pos.sl, 'Stop-loss'], [liq, 'Margin call'], [lossLv, 'Perte maximale']].filter(([lv]) => lv !== null && Number.isFinite(lv) && hit(lv));
        lvls.sort((a, b) => (pos.dir > 0 ? b[0] - a[0] : a[0] - b[0]));
        if (lvls.length) { close(i, fill(lvls[0][0]), lvls[0][1]); if (lvls[0][1] === 'Perte maximale') halt(i); }
        else {
          // Objectifs favorables : take-profit et, en mode « retrait dès le seuil », le prix où le compte atteint le seuil.
          // Le plus proche du prix d'entrée est touché en premier.
          const wLevel = wd.immediate ? pos.entryPrice * (1 + (wd.target - cash) / (pos.notional * pos.dir)) : null;
          const reach = (lv) => lv !== null && Number.isFinite(lv) && (pos.dir > 0 ? best >= lv : best <= lv);
          const tpOk = reach(pos.tp), wOk = reach(wLevel);
          const nearer = (a, b) => (pos.dir > 0 ? a <= b : a >= b);
          const at = (lv) => (pos.dir > 0 ? Math.max(bar.open, lv) : Math.min(bar.open, lv));
          if (wOk && (!tpOk || nearer(wLevel, pos.tp))) close(i, at(wLevel), 'Retrait');
          else if (tpOk) close(i, at(pos.tp), 'Take-profit');
        }
        // stop suiveur / passage à l'équilibre, pour les bougies suivantes
        if (pos) T.updateStops(pos, pos.entryPrice, best);
      }
      // 3) fin de période : on solde la position
      if (i === n - 1) {
        if (pos) close(i, bar.close, 'Fin de période');
      } else if (!ruined && !halted) {
        // 4) signaux à la clôture -> exécution à l'ouverture suivante
        pending = decide(S, i, pos, pause, diag, strategy);
      }
      // hors position (frais, retraits…) : perte maximale atteinte à la clôture
      if (maxLoss && !pos && !halted && cash + wd.taken() <= settings.capital * (1 - maxLoss) + 1e-9) halt(i);
      equity.push(pos ? cash + pnlAt(bar.close) : cash);
      dates.push(bar.date);
      wd.mark();
    }

    const res = wd.finish({ trades: trades, equity: equity, dates: dates, startIndex: start, ruined: ruined, diag: diag }, barsInMarket);
    res.stats.maxLossHit = halted; res.stats.maxLossPct = maxLoss * 100;
    return res;
  }

  /**
   * Décision à la clôture de la bougie i (exécutée à l'ouverture de i + 1), commune aux deux moteurs :
   * sortie sur signal ou signal inverse, durée maximale, pause après des pertes.
   */
  function decide(S, i, pos, pause, diag, st) {
    const le = S.longEntry[i], se = S.shortEntry[i];
    const wantLong = le && !se, wantShort = se && !le;
    const canEnter = (dir) => {
      if (!dir) return 0;
      if (pause.blocked(i + 1)) { diag.paused++; return 0; }
      return dir;
    };
    if (pos) {
      const exit = pos.dir > 0 ? S.longExit[i] || wantShort : S.shortExit[i] || wantLong;
      if (exit) return { exit: true, reason: 'Signal', enter: canEnter(pos.dir > 0 ? (wantShort ? -1 : 0) : wantLong ? 1 : 0) };
      if (st.maxBars > 0 && i + 1 - pos.entryIndex >= st.maxBars) return { exit: true, reason: 'Durée max', enter: 0 };
      return null;
    }
    const dir = canEnter(wantLong ? 1 : wantShort ? -1 : 0);
    return dir ? { exit: false, enter: dir } : null;
  }

  /**
   * Retraits fictifs : quand le compte atteint capital × (1 + seuil %), une part du gain est retirée
   * (à la clôture d'un trade, sans position ouverte) et mise à l'abri ; le compte repart plus petit.
   * Les statistiques portent alors sur « compte + retraits ».
   */
  function makeWithdrawals(settings, bars) {
    const threshold = settings.withdrawMode !== 'periodic' && settings.withdrawPct > 0 ? settings.withdrawPct / 100 : 0;
    const share = Math.min(100, Math.max(1, settings.withdrawShare == null ? 100 : settings.withdrawShare)) / 100;
    const base = settings.capital;
    // « Dès le seuil » : la position est clôturée quand le compte atteint le seuil (sinon : au prochain trade clôturé).
    const immediate = !!threshold && settings.withdrawWhen === 'immediate';
    let total = 0;
    const list = [], wealth = [];
    // Retraits réguliers : chaque mois (1er jour de cotation du mois) ou tous les N jours (15 minimum),
    // un % du compte, une somme fixe, ou une part de l'excédent sur le capital de départ.
    const periodic = settings.withdrawMode === 'periodic' && settings.withdrawValue > 0;
    const every = settings.withdrawEvery === 'days' ? Math.max(15, Math.round(settings.withdrawDays || 30)) : 0;
    const tOf = (d) => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z') / 1000;
    let lastT = null, owed = 0, dueBar = -1;
    const record = (i, account, amount, take) => {
      take(amount);
      total += amount;
      list.push({ index: i, date: bars[i].date, amount: amount, accountAfter: account - amount, total: total });
    };
    return {
      immediate: immediate, target: base * (1 + threshold), periodic: periodic,
      taken: () => total, // retraits cumulés (comptés dans la perte maximale)
      /** À l'ouverture de la bougie i : retrait régulier si l'échéance est atteinte. locked = marge des positions ouvertes. */
      // Appelé à l'ouverture de chaque bougie, puis de nouveau entre une sortie et une nouvelle entrée sur la même bougie.
      // Comme chez un courtier, seule la marge libre peut être retirée : sinon le retrait attend (prochaine clôture).
      tick(i, account, locked, take) {
        if (!periodic) return;
        if (dueBar !== i) {
          dueBar = i;
          const t = tOf(bars[i].date);
          if (lastT === null) { lastT = t; return; } // première bougie testée : pas de retrait
          let due = false;
          if (every) { if (t - lastT >= every * 86400 - 1) { due = true; lastT = t; } }
          else if (String(bars[i].date).slice(0, 7) !== String(bars[i - 1].date).slice(0, 7)) due = true;
          if (due) {
            const v = settings.withdrawValue;
            owed += settings.withdrawType === 'fixed' ? v : settings.withdrawType === 'excess' ? Math.max(0, account - base) * Math.min(100, v) / 100 : account * Math.min(100, v) / 100;
          }
        }
        if (owed <= 0.005) { owed = 0; return; }
        const amount = Math.min(owed, Math.max(0, account - (locked || 0)));
        if (amount > 0.005) { owed -= amount; record(i, account, amount, take); }
      },
      check(i, account, take) {
        // tolérance d'arrondi : une position clôturée pile au seuil donne 101,9999999… pour 102
        if (!threshold || account < base * (1 + threshold) - 1e-7 * base) return;
        const amount = (account - base) * share;
        if (amount <= 0) return;
        record(i, account, amount, take);
      },
      mark() { wealth.push(NaN); }, // complété dans finish()
      finish(res, barsInMarket) {
        // compte + retraits cumulés, bougie par bougie
        let k = 0, cum = 0;
        for (let j = 0; j < res.equity.length; j++) {
          const barIndex = res.startIndex + j;
          while (k < list.length && list[k].index <= barIndex) cum = list[k++].total;
          wealth[j] = res.equity[j] + cum;
        }
        res.wealth = wealth;
        res.withdrawals = list;
        res.stats = computeStats(base, wealth, res.trades, bars, res.startIndex, barsInMarket);
        res.stats.finalAccount = res.equity[res.equity.length - 1];
        res.stats.totalWithdrawn = total;
        res.stats.withdrawals = list.length;
        return res;
      },
    };
  }

  function computeStats(capital, equity, trades, bars, start, barsInMarket) {
    const final = equity[equity.length - 1];
    let peak = capital, maxDD = 0, maxDDAmount = 0;
    for (const e of equity) {
      if (e > peak) peak = e;
      const dd = peak > 0 ? (peak - e) / peak : 0;
      if (dd > maxDD) { maxDD = dd; maxDDAmount = peak - e; }
    }
    const wins = trades.filter((t) => t.pnl > 0), losses = trades.filter((t) => t.pnl <= 0);
    const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
    // rendements journaliers -> Sharpe annualisé (252 jours ouvrés)
    const rets = [];
    let prev = capital;
    for (const e of equity) { if (prev > 0) rets.push(e / prev - 1); prev = e; }
    const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
    const sd = Math.sqrt(rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / (rets.length || 1));
    let streak = 0, maxLossStreak = 0;
    for (const t of trades) { streak = t.pnl <= 0 ? streak + 1 : 0; maxLossStreak = Math.max(maxLossStreak, streak); }
    const first = bars[start].open, last = bars[bars.length - 1].close;
    // Régularité : part des mois gagnants (fonds propres en fin de mois comparés à la fin du mois précédent).
    let months = 0, winMonths = 0, prevEnd = capital, curKey = null, curEnd = capital;
    for (let j = 0; j < equity.length; j++) {
      const key = String(bars[start + j].date).slice(0, 7);
      if (curKey !== null && key !== curKey) { months++; if (curEnd > prevEnd) winMonths++; prevEnd = curEnd; }
      curKey = key; curEnd = equity[j];
    }
    if (curKey !== null) { months++; if (curEnd > prevEnd) winMonths++; }
    return {
      months: months, winMonths: winMonths, winMonthsPct: months ? (winMonths / months) * 100 : 0,
      initialCapital: capital, finalEquity: final, netProfit: final - capital,
      returnPct: ((final - capital) / capital) * 100,
      trades: trades.length, wins: wins.length, losses: losses.length,
      winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
      grossProfit: grossProfit, grossLoss: grossLoss,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
      avgWin: wins.length ? grossProfit / wins.length : 0,
      avgLoss: losses.length ? -grossLoss / losses.length : 0,
      expectancy: trades.length ? (grossProfit - grossLoss) / trades.length : 0,
      bestTrade: trades.length ? Math.max(...trades.map((t) => t.pnl)) : 0,
      worstTrade: trades.length ? Math.min(...trades.map((t) => t.pnl)) : 0,
      maxDrawdownPct: maxDD * 100, maxDrawdownAmount: maxDDAmount,
      sharpe: sd > 0 ? (mean / sd) * Math.sqrt(252) : 0,
      maxLossStreak: maxLossStreak,
      timeInMarketPct: (barsInMarket / (bars.length - start)) * 100,
      totalCosts: trades.reduce((s, t) => s + t.cost, 0),
      buyHoldPct: ((last - first) / first) * 100,
      longTrades: trades.filter((t) => t.dir > 0).length, shortTrades: trades.filter((t) => t.dir < 0).length,
    };
  }

  root.Forexia.backtest = { runBacktest, compileStrategy, pipSizeFor, computeStats, makeWithdrawals, decide };
})(typeof window !== 'undefined' ? window : globalThis);
