/* Forexia — outils MCP de la démarche « FX » : ce qu'un humain fait dans la page pour trouver un plan.
 *
 *   batchs (lots de simulations sur des périodes choisies ou tirées au hasard, mêmes périodes qu'un autre batch),
 *   comparaison de batchs, analyse temporelle (années, époques, rupture, événements de marché), époques personnalisées,
 *   analyseur d'une simulation (d'où vient la baisse, corrections) et d'époques (ce qui change entre époques),
 *   retraits fictifs (resimulation, comparaison de mécaniques), FX (plan d'investissement : scénarios, risque,
 *   confiance, revenu, projection pour un capital), chercheur de FX, carnet de déductions de l'agent et
 *   synchronisation avec la page Forexia (base de la passerelle MT5).
 *
 * Mêmes calculs que la page : js/fxcore.js, js/advisor.js, js/analyzer.js, js/events.js, js/confidence.js. */
'use strict';

module.exports = function fxTools(ctx) {
  const { callTool, F, D, E, readJson, writeJson, store, resolveStrategy, strategyView, statsView, settingsOf, fail, r2, iso, today, onlineHistory, csvHistory, bridge, bridgeTerminal, brokerSymbol, toBar, subBars, obj, strategySchema, marketSchema } = ctx;
  const FC = F.fxcore, A = F.analyzer, ADV = F.advisor, EV = F.events;
  const path = require('path');

  // ---------------------------------------------------------------- stockage (mêmes formats que la page)
  // Listes partagées avec la page : toute modification par l'agent est notée (envoi automatique à la page après l'outil),
  // et ce qu'il supprime est inscrit dans les « tombes » (comme la page), pour que la suppression ne revienne pas d'un autre appareil.
  const KEY_OF = { 'batches.json': 'forexia.batches', 'fx.json': 'forexia.fx', 'eras.json': 'forexia.eras', 'wdPresets.json': 'forexia.wdPresets', 'events.json': 'forexia.events',
    'stratVersions.json': 'forexia.stratVersions', 'deepEvals.json': 'forexia.deepEvals', 'agentGuide.json': 'forexia.agentGuide', 'stratNotes.json': 'forexia.stratNotes', 'settings.json': 'forexia.settings' };
  const TOMB_LISTS = ['forexia.batches', 'forexia.fx', 'forexia.wdPresets', 'forexia.deepEvals', 'forexia.stratVersions'];
  let dirty = false, syncing = false;
  const itemKey = (x) => (x && (x.id || x.key || x.name)) || JSON.stringify(x);
  function tombDiff(key, before, after) {
    if (!TOMB_LISTS.includes(key) || !Array.isArray(before) || !Array.isArray(after)) return;
    const keep = new Set(after.map(itemKey)), gone = before.map(itemKey).filter((id) => !keep.has(id));
    if (!gone.length) return;
    const t = readJson('syncTomb.json', []), have = new Set(t.map((x) => x.id)), at = new Date().toISOString();
    for (const id of gone) if (!have.has(key + '|' + id)) t.push({ id: key + '|' + id, at: at });
    writeJson('syncTomb.json', t.slice(-5000));
  }
  const S = (name, def) => ({ get: () => readJson(name, def), set: (v) => { const k = KEY_OF[name]; if (k && !syncing) { tombDiff(k, readJson(name, def), v); dirty = true; } writeJson(name, v); } });
  const batches = S('batches.json', []), fxs = S('fx.json', []), eraStore = S('eras.json', []), wdp = S('wdPresets.json', []);
  const evStore = S('events.json', { items: [], edits: {}, scanned: {} }), notes = S('notes.json', []);
  // notes de l'utilisateur par stratégie (bouton « 📝 Notes » de l'Évaluation) : {nom de stratégie: [{id, at, text, edited?, by?}]}
  const stratNotes = S('stratNotes.json', {});
  const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const dayOf = (b) => String(b.date).slice(0, 10);
  const strip = (t) => String(t == null ? '' : t).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  const TM = ['stopAtr', 'takeAtr', 'atrPeriod', 'trailPips', 'trailAtr', 'breakevenPips', 'breakevenAtr', 'maxBars', 'pauseLosses', 'pauseBars', 'rolloverNeutral'];
  const median = FC.median, mean = FC.mean;

  /** Démarche Forexia (guide proposé) : mcp/guide-demarche.md, aussi affichée dans la page. */
  function methodText() {
    try { return require('fs').readFileSync(path.join(__dirname, 'guide-demarche.md'), 'utf8'); } catch (e) { return null; }
  }
  // Guide de recherche choisi par l'utilisateur dans la page (bouton « 🧭 Guide agent ») :
  // { active: 'free' | 'forexia' | id, items: [{id, name, text}] } — clé « forexia.agentGuide » de la base de la passerelle.
  const guideStore = S('agentGuide.json', { active: 'free', items: [] });
  // ⚙ Paramètres de la page (clé « forexia.settings ») : seuil de robustesse, règle bloquante pour publier.
  const settingsStore = S('settings.json', {});
  const robMin = () => { const v = Number((settingsStore.get() || {}).robustMin); return Number.isFinite(v) && v >= 0 && v <= 100 ? v : 70; };
  const robBlock = () => (settingsStore.get() || {}).robustBlock !== false;
  /** Guide en vigueur : lu en direct dans la base de la passerelle si elle est configurée, sinon la dernière copie. */
  async function activeGuide() {
    let g = guideStore.get(), src = 'copie locale';
    if (process.env.FOREXIA_BRIDGE_TOKEN) {
      try {
        const r = await bridge('POST', '/db/kv/list', {}), it = ((r && r.items) || []).find((x) => x.key === 'forexia.agentGuide');
        if (it && it.data) { g = it.data; guideStore.set(g); src = 'page Forexia (passerelle)'; }
      } catch (e) { src = 'copie locale (passerelle injoignable)'; }
    }
    g = { active: g.active || 'free', items: Array.isArray(g.items) ? g.items : [] };
    const item = g.items.find((x) => x.id === g.active);
    if (g.active === 'forexia') return { mode: 'guide', name: 'Démarche Forexia', text: methodText(), source: src, all: g };
    if (item && String(item.text || '').trim()) return { mode: 'guide', name: item.name || 'Guide', text: item.text, source: src, all: g };
    return { mode: 'free', name: 'Liberté de l\'agent', text: null, source: src, all: g };
  }

  // ---------------------------------------------------------------- versions des stratégies (même format que la page)
  const VER_TM = ['stopLossPips', 'takeProfitPips', 'stopAtr', 'takeAtr', 'atrPeriod', 'trailPips', 'trailAtr', 'breakevenPips', 'breakevenAtr', 'maxBars', 'pauseLosses', 'pauseBars', 'rolloverNeutral'];
  const VER_RULES = ['longEntry', 'longExit', 'shortEntry', 'shortExit'];
  const RULE_LABEL = { longEntry: 'Entrée achat', longExit: 'Sortie achat', shortEntry: 'Entrée vente', shortExit: 'Sortie vente' };
  const TM_LABEL = { stopLossPips: 'stop-loss (pips)', takeProfitPips: 'objectif (pips)', stopAtr: 'stop (ATR)', takeAtr: 'objectif (ATR)', atrPeriod: 'période ATR', trailPips: 'stop suiveur (pips)', trailAtr: 'stop suiveur (ATR)', breakevenPips: 'break-even (pips)', breakevenAtr: 'break-even (ATR)', maxBars: 'durée max (bougies)', pauseLosses: 'pause après pertes', pauseBars: 'pause (bougies)', rolloverNeutral: 'mèche de minuit neutralisée (1 = oui)' };
  const verStore = S('stratVersions.json', []), deepStore = S('deepEvals.json', []);
  const verSig = (st) => [...VER_RULES.map((k) => st[k] || ''), ...VER_TM.map((k) => Number(st[k]) || 0)].join('|');
  function logVersion(strat, note, at) {
    if (!strat || !strat.name || (!strat.longEntry && !strat.shortEntry)) return;
    const l = verStore.get(), sig = verSig(strat), last = l.filter((v) => v.name === strat.name).pop();
    if (last && verSig(last.strat) === sig) { if (note && (!last.note || last.note === 'Enregistrée')) { last.note = note; verStore.set(l); } return; }
    const st = {}; for (const k of VER_RULES) st[k] = strat[k] || ''; for (const k of VER_TM) if (Number(strat[k])) st[k] = Number(strat[k]);
    l.push({ id: 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: strat.name, at: at || new Date().toISOString(), sig: sig, note: note || '', strat: st, by: 'agent' });
    verStore.set(l.slice(-3000));
  }
  function condSet(rule) {
    if (!rule || !String(rule).trim()) return new Set();
    const R = F.rules, split = (n, op) => (n.k === 'bin' && n.op === op ? split(n.a, op).concat(split(n.b, op)) : [n]);
    return new Set(split(R.parse(rule), 'OR').flatMap((g) => split(g, 'AND').map((n) => R.stringify(n))));
  }
  function versionDiff(a, b) {
    if (!a) return [];
    const out = [];
    for (const k of VER_RULES) {
      let A, B; try { A = condSet(a[k]); B = condSet(b[k]); } catch (e) { if ((a[k] || '') !== (b[k] || '')) out.push({ t: '~', txt: RULE_LABEL[k] + ' modifiée' }); continue; }
      for (const c of B) if (!A.has(c)) out.push({ t: '+', txt: RULE_LABEL[k] + ' : ' + c });
      for (const c of A) if (!B.has(c)) out.push({ t: '−', txt: RULE_LABEL[k] + ' : ' + c });
    }
    for (const k of VER_TM) { const x = Number(a[k]) || 0, y = Number(b[k]) || 0; if (x !== y) out.push({ t: '~', txt: TM_LABEL[k] + ' : ' + (x || 'aucun') + ' → ' + (y || 'aucun') }); }
    return out;
  }
  /** Versions d'une stratégie (journal, simulations, copies des batchs), de la plus ancienne à la plus récente. */
  function strategyVersions(name) {
    const map = new Map(), add = (sig, strat, at, note, logged) => {
      let v = map.get(sig);
      if (!v) { v = { sig: sig, strat: strat, first: at, logged: !!logged, notes: [], entries: [] }; map.set(sig, v); }
      else if (logged && !v.logged) { v.first = at; v.logged = true; }
      else if (logged === v.logged && at < v.first) v.first = at;
      if (note && !v.notes.includes(note)) v.notes.push(note);
      return v;
    };
    for (const x of verStore.get().filter((v) => v.name === name)) add(verSig(x.strat), x.strat, x.at, x.note, true);
    const seen = new Set();
    for (const e of store.evaluations().concat(batches.get().flatMap((b) => b.entries))) {
      if (e.name !== name || !e.strategy) continue;
      const sg = verSig(e.strategy); if (seen.has(e.key + '|' + sg)) continue; seen.add(e.key + '|' + sg);
      add(sg, e.strategy, e.at, '').entries.push(e);
    }
    const saved = store.strategies().find((x) => x.name === name);
    if (saved) add(verSig(saved), saved, saved.savedAt || new Date().toISOString(), '');
    const list = [...map.values()].sort((x, y) => (x.first < y.first ? -1 : 1));
    list.forEach((v, i) => { v.n = i + 1; v.diff = versionDiff(i ? list[i - 1].strat : null, v.strat); v.current = !!saved && verSig(saved) === v.sig; });
    return list;
  }

  // ---------------------------------------------------------------- historique complet d'une paire (chargé une fois)
  const hcache = new Map();
  async function history(m) {
    const pair = m.pair || 'EUR/USD';
    if (!D.PAIRS.includes(pair)) fail('Paire inconnue : ' + pair + '. Paires : ' + D.PAIRS.join(', '));
    const src = m.source || 'broker', wicks = m.estimateWicks !== false;
    const key = [src, pair, m.csvPath || '', m.symbol || '', m.timeframe || '', wicks, m.intrabar !== false, m.historyFrom || '', iso(today())].join('|');
    if (hcache.has(key)) return hcache.get(key);
    let h;
    if (src === 'synthetic') h = { bars: D.generateSynthetic(pair, new Date('1998-01-01T00:00:00Z'), today()), label: 'Données simulées (marche aléatoire)', timeframe: 'D1', synthetic: true };
    else if (src === 'online') { const b = await onlineHistory(pair); h = { bars: wicks ? D.estimateWicks(b) : b, label: 'Cours BCE journaliers' + (wicks ? ' + mèches estimées' : ''), timeframe: 'D1' }; }
    else if (src === 'csv') { if (!m.csvPath) fail('source csv : indiquez csvPath.'); const c = csvHistory(m.csvPath); h = { bars: c.bars, label: 'Fichier ' + path.basename(m.csvPath) + ' (' + c.timeframe + ')', timeframe: c.timeframe }; }
    else if (src === 'broker') {
      const term = await bridgeTerminal(), timeframe = m.timeframe || 'D1', symbol = m.symbol || await brokerSymbol(pair, term.id);
      // Tout l'historique du courtier quand on ne demande pas les bougies intrabar (sinon le volume de sous-bougies devient ingerable).
      const hFrom = m.historyFrom || (m.intrabar === false ? '1999-01-01' : '2012-01-01');
      const r = await bridge('POST', '/bars', { terminalId: term.id, symbol: symbol, timeframe: timeframe, from: hFrom, to: iso(today()), testFrom: hFrom, intrabar: m.intrabar !== false, pack: 1 });
      if (!r.ok) fail(r.message || 'Données du courtier indisponibles.');
      if (r.subPacked) r.sub = globalThis.Forexia.broker.unpackSub(r.subPacked);
      h = { bars: r.bars.map((x) => toBar(x, timeframe !== 'D1')), timeframe: timeframe, symbol: r.symbol, broker: { spec: r.spec, account: r.account, conv: r.conv, sub: subBars(r.sub) },
        label: 'Courtier MT5 ' + r.account.server + ' · ' + r.symbol + ' ' + timeframe + ' · montants en ' + r.account.currency };
    } else fail('source inconnue : online | synthetic | csv | broker');
    if (!h.bars.length) fail('Aucune cotation pour ' + pair + '.');
    h.pair = pair; h.source = src; h.first = dayOf(h.bars[0]); h.last = dayOf(h.bars[h.bars.length - 1]);
    hcache.set(key, h);
    return h;
  }
  /** Une simulation de from à to. w : undefined = retrait du marché (m.withdraw), null = sans retrait, objet = mécanique. */
  function simulate(h, strat, m, from, to, w) {
    const bars = h.bars, n = bars.length;
    let s0 = 0; while (s0 < n && dayOf(bars[s0]) < from) s0++;
    let s1 = s0; while (s1 + 1 < n && dayOf(bars[s1 + 1]) <= to) s1++;
    if (s0 >= n || s1 - s0 < 10) return null;
    const WARM = h.timeframe === 'D1' ? 300 : 1200, a = Math.max(0, s0 - WARM), sl = bars.slice(a, s1 + 1);
    let se = settingsOf(m, { pair: h.pair, startIndex: s0 - a, timeframe: h.timeframe, broker: h.broker, symbol: h.symbol });
    if (w !== undefined) se = FC.wdApply(se, w);
    try {
      const res = h.broker ? F.broker.runBrokerBacktest(sl, strat, se, h.broker) : F.backtest.runBacktest(sl, strat, se);
      return { bars: sl, settings: se, res: res };
    } catch (e) { return null; }
  }
  /** Mécanique de retrait : objet {mode:'periodic', every, days, type, value} ou {pct, share, when}, ou nom / id enregistré. */
  function normW(x) {
    if (x == null || x === 'none' || x === false) return null;
    if (typeof x === 'string') {
      const p = wdp.get().find((q) => q.id === x || q.name === x);
      if (!p) fail('Mécanique de retrait inconnue : « ' + x + ' » (outil list_withdraw_mechanics).');
      return Object.assign({ on: true }, p.w);
    }
    if (x.w) return normW(x.w);
    if (x.type === 'none' || x.on === false) return null;
    if (x.mode === 'periodic' || x.type) return { on: true, mode: 'periodic', every: x.every || 'month', days: Math.max(15, Number(x.days) || 30), type: x.type || 'pct', value: Number(x.value) || 0 };
    if (Number(x.pct) > 0) return { on: true, mode: 'threshold', pct: Number(x.pct), share: Number(x.share) || 100, when: x.when || 'close' };
    fail('Mécanique de retrait invalide : {mode:"periodic", every:"month"|"days", days, type:"pct"|"fixed"|"excess", value} ou {pct, share, when}.');
  }
  const wName = (x, w) => (x && typeof x === 'object' && x.name) || (typeof x === 'string' ? (wdp.get().find((q) => q.id === x || q.name === x) || {}).name || x : null) || FC.wdDesc(w);
  /** Marché (réglages d'un batch) à partir de la configuration d'une simulation enregistrée (page ou agent). */
  function marketOfEntry(e) {
    const c = e.config || {}, b = c.broker || {}, w = c.withdraw || {};
    const m = { pair: e.pair || c.pair, source: c.source || (/simul/i.test(e.data || '') ? 'synthetic' : /MT5/.test(e.data || '') ? 'broker' : 'online'), capital: Number(c.capital || e.capital) || 10000,
      leverage: Number(c.leverage || e.leverage) || 10, exposurePct: Number(c.exposurePct) || 100, maxLossPct: c.maxLossPct != null ? Number(c.maxLossPct) || 0 : 0, estimateWicks: c.estimateWicks !== false, commissionPerLot: Number(c.commission || c.commissionPerLot) || 0 };
    if (c.spreadPips != null && c.spreadPips !== '') m.spreadPips = Number(c.spreadPips);
    // Le mode de spread n'etait pas enregistre : une simulation lancee avec « reel + X pips » ou « spread fixe »
    // etait rechargee au spread reel, et build_fx / vary_batch rendaient les chiffres d'un autre reglage.
    if (b.spreadMode || c.spreadMode) m.spreadMode = b.spreadMode || c.spreadMode;
    // La taille de position vaut pour TOUTES les sources : avant, un lot fixe etait perdu hors courtier
    // et la simulation rechargee repassait en taille proportionnelle, d'ou des chiffres faux dans build_fx et vary_batch.
    const sizing = b.sizing || c.sizing, lots = Number(b.lots || c.fixedLots) || 0, risk = Number(b.risk || c.riskPct) || 0, maxLots = Number(b.maxLots || c.maxLots) || 0;
    if (sizing) m.sizing = sizing;
    if (lots) m.fixedLots = lots;
    if (risk) m.riskPct = risk;
    if (maxLots) m.maxLots = maxLots;
    if (m.source === 'broker') {
      Object.assign(m, { symbol: b.symbol || c.symbol, timeframe: b.tf || c.timeframe, maxSpreadPips: b.maxSpread != null ? Number(b.maxSpread) : c.maxSpreadPips });
      if (b.intrabar === false || c.intrabar === false) m.intrabar = false; // sinon on redemanderait les sous-bougies
    }
    if (m.source === 'csv') m.csvPath = c.csvPath;
    if (w.on) m.withdraw = w.mode === 'periodic' ? { mode: 'periodic', every: w.every, days: Number(w.days), type: w.type, value: Number(w.value) } : { pct: Number(w.pct), share: Number(w.share), when: w.when };
    return m;
  }
  /** Serveur MT5 qui a calculé une simulation (« » si autre source). */
  function serverOfE(e) { if (!e) return ''; if (e.server) return e.server; const m = /^Courtier MT5 (.+?) · /.exec(e.data || ''); return m ? m[1] : ''; }
  /** Simulation enregistrée (format de la page) à partir d'un résultat. */
  function entryOf(strat, m, h, sim) {
    const s = sim.res.stats, st = sim.res.startIndex, se = sim.settings, bars = sim.bars, w = m.withdraw || {};
    const eq = sim.res.wealth || sim.res.equity, avg = eq.length ? eq.reduce((a, b) => a + b, 0) / eq.length : se.capital;
    const at = new Date().toISOString();
    const e = {
      at: at, name: strat.name, pair: h.pair, style: strat.style || 'none', from: dayOf(bars[st]), to: dayOf(bars[bars.length - 1]), period: 'Personnalisée',
      data: h.label, leverage: se.leverage, capital: se.capital, returnPct: s.returnPct, avgGainPct: ((avg - se.capital) / se.capital) * 100, withdrawn: s.totalWithdrawn || 0,
      trades: s.trades, winRate: s.winRate, maxDrawdownPct: s.maxDrawdownPct, profitFactor: Number.isFinite(s.profitFactor) ? s.profitFactor : null,
      rules: [strat.longEntry, strat.longExit, strat.shortEntry, strat.shortExit, strat.stopLossPips, strat.takeProfitPips].concat(TM.map((f) => strat[f] || 0)).join('|'),
      strategy: Object.assign({}, strat), source: 'mcp',
      config: { pair: h.pair, leverage: se.leverage, capital: se.capital, exposurePct: m.exposurePct || 100, maxLossPct: se.maxLossPct, spreadPips: se.spreadPips, period: 'custom', dateFrom: dayOf(bars[st]), dateTo: dayOf(bars[bars.length - 1]),
        source: h.source, estimateWicks: m.estimateWicks !== false, commission: m.commissionPerLot || 0, csvPath: m.csvPath, spreadMode: m.spreadMode || 'real',
        sizing: m.sizing || 'backtest', fixedLots: m.fixedLots, riskPct: m.riskPct, maxLots: m.maxLots, maxSpreadPips: m.maxSpreadPips, intrabar: m.intrabar !== false,
        withdraw: { on: !!(w.pct > 0 || w.mode === 'periodic'), mode: w.mode || 'threshold', pct: w.pct, share: w.share, when: w.when, every: w.every, days: w.days, type: w.type, value: w.value },
        broker: h.broker ? { symbol: h.symbol, tf: h.timeframe, sizing: m.sizing || 'backtest', lots: m.fixedLots, risk: m.riskPct, maxLots: m.maxLots, maxSpread: m.maxSpreadPips, intrabar: m.intrabar !== false, spreadMode: m.spreadMode || 'real' } : undefined },
    };
    if (h.broker && h.broker.account) { e.server = h.broker.account.server; e.company = h.broker.account.company; }
    e.key = at + '|' + e.name + '|' + Math.random().toString(36).slice(2, 7);
    return e;
  }
  /** Recharge une simulation enregistrée : {e, h, strat, m, sim}. */
  async function reload(e, w) {
    const m = marketOfEntry(e), h = await history(m), strat = resolveStrategy(Object.assign({}, e.strategy, { name: e.name || (e.strategy || {}).name }));
    const sim = simulate(h, strat, m, e.from, e.to, w);
    return sim ? { e: e, h: h, strat: strat, m: m, sim: sim } : null;
  }

  // ---------------------------------------------------------------- périodes
  /** Périodes tirées au hasard (graine fixe = reproductible) : durée en mois, années de début / fin. */
  function randomPeriods(h, n, months, o) {
    let seed = (Number(o.seed) || 12345) % 2147483647; if (seed <= 0) seed += 2147483646;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const lo = new Date(Math.max(Date.parse(h.first + 'T00:00:00Z') + 400 * 864e5, o.yearFrom ? Date.UTC(o.yearFrom, 0, 1) : 0));
    const hiEnd = new Date(Math.min(Date.parse(h.last + 'T00:00:00Z'), o.yearTo ? Date.UTC(o.yearTo, 11, 31) : Infinity));
    const out = [];
    for (let k = 0; k < n; k++) {
      const mm = Array.isArray(months) ? months[Math.floor(rnd() * months.length)] : months;
      const latest = D.addMonths(hiEnd, -mm);
      if (latest <= lo) fail('Plage trop courte pour des périodes de ' + mm + ' mois (' + iso(lo) + ' → ' + iso(hiEnd) + ').');
      // réparties sur toute la plage (une par tranche), position au hasard dans la tranche
      const t = lo.getTime() + ((k + rnd()) / n) * (latest.getTime() - lo.getTime());
      const start = new Date(Math.floor(t / 864e5) * 864e5), end = new Date(D.addMonths(start, mm).getTime() - 864e5);
      out.push({ from: iso(start), to: iso(end), months: mm });
    }
    return out;
  }

  // ---------------------------------------------------------------- batchs
  const getBatch = (id) => { const b = batches.get().find((x) => x.id === id || x.name === id); if (!b) fail('Batch introuvable : « ' + id + ' » (outil list_batches).'); return b; };
  function batchStats(L) {
    const n = L.length, ret = L.map((e) => e.returnPct), finals = L.map((e) => (e.capital || 0) * (1 + e.returnPct / 100));
    const months = L.map((e) => Math.max(1, Math.round(FC.durationDays(e.from, e.to) / 30.4375)));
    return {
      n: n, strategies: [...new Set(L.map((e) => e.name))], pairs: [...new Set(L.map((e) => e.pair))], data: [...new Set(L.map((e) => e.data))], leverage: [...new Set(L.map((e) => e.leverage))],
      from: L.map((e) => e.from).sort()[0], to: L.map((e) => e.to).sort().pop(), monthsMin: Math.min(...months), monthsMax: Math.max(...months),
      winRatePct: r2(n ? (L.filter((e) => e.returnPct > 0).length / n) * 100 : 0), medianReturnPct: r2(median(ret)), meanReturnPct: r2(mean(ret)),
      worstReturnPct: r2(Math.min(...ret)), bestReturnPct: r2(Math.max(...ret)), p10ReturnPct: r2(FC.pctile(ret, 0.1)), p90ReturnPct: r2(FC.pctile(ret, 0.9)),
      medianMonthlyPct: r2(median(L.map((e, i) => e.returnPct / months[i]))), meanMaxDrawdownPct: r2(mean(L.map((e) => e.maxDrawdownPct || 0))), worstMaxDrawdownPct: r2(Math.max(...L.map((e) => e.maxDrawdownPct || 0))),
      gapBetweenSimulations: (() => { const S = L.map((e) => e.from).sort(), d = S.slice(1).map((f, i) => FC.durationDays(S[i], f)); if (!d.length) return null; const m = mean(d), sd = Math.sqrt(d.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, d.length - 1)); return { meanDays: r2(m), stdDays: r2(sd), minDays: Math.min(...d), maxDays: Math.max(...d) }; })(),
      avgStartCapital: r2(mean(L.map((e) => e.capital || 0))), avgFinalCapital: r2(mean(finals)), meanTrades: r2(mean(L.map((e) => e.trades || 0))), totalWithdrawn: r2(L.reduce((a, e) => a + (e.withdrawn || 0), 0)),
    };
  }
  const simRow = (e, i) => ({ index: i, from: e.from, to: e.to, months: Math.max(1, Math.round(FC.durationDays(e.from, e.to) / 30.4375)), returnPct: r2(e.returnPct), maxDrawdownPct: r2(e.maxDrawdownPct), trades: e.trades, winRate: r2(e.winRate), withdrawn: r2(e.withdrawn || 0) });
  const batchHead = (b) => ({ id: b.id, name: b.name, at: b.at, by: b.by || (b.entries.some((e) => e.source === 'mcp') ? 'agent' : 'page'), periodsOf: b.periodsOf, note: b.note, stats: batchStats(b.entries) });
  /** Simulations d'un batch choisies par index (défaut : toutes). */
  /** Simulations d'un batch : par index, puis filtres facultatifs f = {era (nom), yearFrom, yearTo, minReturn, maxReturn}. */
  function pickEntries(b, idx, f) {
    let L = idx && idx.length ? idx.map((i) => b.entries[i] || fail('Index ' + i + ' hors du batch (0 à ' + (b.entries.length - 1) + ').')) : b.entries;
    f = f || {};
    if (f.era) { const er = ADV.normEras(erasNow()).find((x) => x.label === f.era) || fail('Époque inconnue : « ' + f.era + ' » (get_eras).'); L = L.filter((e) => { const m = ADV.midDate(e); return m >= er.fromD && m <= er.toD; }); }
    if (f.yearFrom) L = L.filter((e) => +e.from.slice(0, 4) >= f.yearFrom);
    if (f.yearTo) L = L.filter((e) => +e.to.slice(0, 4) <= f.yearTo);
    if (f.minReturn != null) L = L.filter((e) => e.returnPct >= f.minReturn);
    if (f.maxReturn != null) L = L.filter((e) => e.returnPct <= f.maxReturn);
    if (!L.length) fail('Aucune simulation ne correspond à ce choix.');
    return L;
  }

  async function runBatch(a) {
    const strat = resolveStrategy(a.strategy), m = Object.assign({}, a.market || {});
    delete m.period; delete m.dateFrom; delete m.dateTo;
    const h = await history(m);
    let periods;
    if (a.sameAs) periods = getBatch(a.sameAs).entries.map((e) => ({ from: e.from, to: e.to }));
    else if (a.periods && a.periods.length) periods = a.periods.map((p) => ({ from: p.from || p.dateFrom, to: p.to || p.dateTo }));
    else {
      const n = Math.max(1, Math.min(200, Math.round(a.n || 20)));
      const months = a.monthsList && a.monthsList.length ? a.monthsList.map(Number) : Math.max(1, Math.min(120, Math.round(a.months || 12)));
      periods = randomPeriods(h, n, months, { seed: a.seed, yearFrom: a.yearFrom, yearTo: a.yearTo });
    }
    const entries = [], skipped = [];
    for (const p of periods) {
      const sim = simulate(h, strat, m, p.from, p.to);
      if (!sim) { skipped.push(p.from + ' → ' + p.to); continue; }
      entries.push(entryOf(strat, m, h, sim));
    }
    if (!entries.length) fail('Aucune simulation possible sur ces périodes (historique ' + h.first + ' → ' + h.last + ').');
    const L = store.evaluations(); L.push(...entries); store.setEvaluations(L.slice(-5000));
    const st = batchStats(entries);
    const b = { id: uid(''), at: new Date().toISOString(), by: 'agent', entries: entries, periodsOf: a.sameAs ? getBatch(a.sameAs).id : undefined, note: a.note,
      name: a.name || strat.name + ' · ' + h.pair + ' · 1:' + (m.leverage || 10) + ' · ' + entries.length + ' simulations' + (a.yearFrom || a.yearTo ? ' · ' + (a.yearFrom || '…') + '–' + (a.yearTo || '…') : '') };
    const all = batches.get(); all.push(b); batches.set(all);
    return { batch: batchHead(b), simulations: entries.map(simRow), skipped: skipped, data: h.label, history: h.first + ' → ' + h.last,
      hint: 'Mêmes périodes pour une autre stratégie / un autre levier : run_batch avec sameAs="' + b.id + '". Puis compare_batches, time_analysis, simulate_withdrawal.' };
  }

  function compareBatches(B, eras) {
    const out = { batches: B.map((b) => Object.assign(batchHead(b), { byEra: timeAnalysis(b.entries, eras, b.entries[0].pair).byEra.map((x) => ({ era: x.era, n: x.n, winRatePct: x.winRatePct, medianReturnPct: x.medianReturnPct })) })) };
    const per = (b) => new Map(b.entries.map((e) => [e.from + '|' + e.to, e]));
    out.headToHead = [];
    for (let i = 0; i < B.length; i++) for (let j = i + 1; j < B.length; j++) {
      const P = per(B[i]), Q = per(B[j]), common = [...P.keys()].filter((k) => Q.has(k));
      if (common.length < 3) continue;
      const d = common.map((k) => Q.get(k).returnPct - P.get(k).returnPct);
      out.headToHead.push({ a: B[i].name, b: B[j].name, samePeriods: common.length, bBetterIn: d.filter((v) => v > 0).length, aBetterIn: d.filter((v) => v < 0).length, medianDiffPct: r2(median(d)), meanDiffPct: r2(mean(d)) });
    }
    const rank = B.map((b) => { const s = batchStats(b.entries); return { name: b.name, id: b.id, robust: r2(s.medianReturnPct + 0.2 * (s.winRatePct - 50) - 0.3 * s.meanMaxDrawdownPct) }; }).sort((x, y) => y.robust - x.robust);
    out.ranking = rank;
    out.note = 'robust = rendement médian + 0,2 × (part gagnante − 50) − 0,3 × baisse maximale moyenne : préfère la régularité à un gros résultat isolé.';
    return out;
  }

  // ---------------------------------------------------------------- analyse temporelle et époques
  const erasNow = (x) => (x && x.length ? x : eraStore.get().length ? eraStore.get() : ADV.DEFAULT_CUTS);
  function eraView(T, pair) {
    return T.byEra.map((g) => ({ era: g.label, from: g.era.fromD.startsWith('0000') ? null : g.era.fromD, to: g.era.toD.startsWith('9999') ? null : g.era.toD, n: g.n,
      winRatePct: r2(g.posRate), medianReturnPct: r2(g.medianRet), meanReturnPct: r2(g.meanRet), meanMaxDrawdownPct: r2(g.meanDD), robust: r2(g.robust),
      events: EV.list(evStore.get(), pair, { from: g.era.fromD.startsWith('0000') ? undefined : g.era.fromD, to: g.era.toD.startsWith('9999') ? undefined : g.era.toD, minImp: 3 }).slice(0, 8).map((x) => x.date + ' ' + x.title) }));
  }
  function timeAnalysis(L, eras, pair) {
    const T = ADV.timeline(L, erasNow(eras));
    return {
      n: T.n, years: T.minYear + ' → ' + T.maxYear,
      byYear: T.byYear.map((g) => ({ year: g.year, n: g.n, winRatePct: r2(g.posRate), medianReturnPct: r2(g.medianRet), meanMaxDrawdownPct: r2(g.meanDD) })),
      byEra: eraView(T, pair), emptyEras: T.emptyEras, outsideEras: T.outside,
      split: T.split ? { year: T.split.year, before: { n: T.split.before.n, winRatePct: r2(T.split.before.posRate), medianReturnPct: r2(T.split.before.medianRet) }, after: { n: T.split.after.n, winRatePct: r2(T.split.after.posRate), medianReturnPct: r2(T.split.after.medianRet) } } : null,
      trendWithYears: r2(T.corr), weak: T.weak, strong: T.strong, gapsWithoutSimulation: T.gaps, verdict: T.verdict.map(strip),
    };
  }

  // ---------------------------------------------------------------- retraits fictifs
  const wdCache = new Map(); // clé de mécanique + simulation → ligne
  async function wdRows(L, w, onSkip) {
    const R = [], k = w ? FC.wdKey(w) : 'none';
    for (const e of L) {
      const ck = k + '#' + e.key;
      if (wdCache.has(ck)) { R.push(wdCache.get(ck)); continue; }
      const c = await reload(e, null);
      if (!c) { if (onSkip) onSkip(e); continue; }
      const wd = w ? simulate(c.h, c.strat, c.m, e.from, e.to, w) : c.sim;
      if (!wd) { if (onSkip) onSkip(e); continue; }
      const row = FC.wdRow(e, c.sim.settings.capital, c.sim.res, wd.res);
      wdCache.set(ck, row); R.push(row);
    }
    return R;
  }
  function aggView(g, capital) {
    return { score: r2(g.score), meanResultPct: r2(g.ret), oneYearPct: r2(g.year), finalAccountMedianPct: r2(g.finalMed), meanMaxDrawdownPct: r2(g.dd), withdrawnPerMonthEur: r2(g.perMonth),
      withdrawnPerMonthPct: r2((g.perMonth / capital) * 100), yearlyIncomePct: r2(g.yearly), monthsWithWithdrawalPct: r2(g.withPct), firstWithdrawalMonth: r2(g.first),
      capitalKept: g.kept + ' / ' + g.n, halfLost: g.ruined + ' / ' + g.n };
  }

  /** Retraits époque par époque : ce que la mécanique donne dans chaque époque. */
  function wdByEra(R, capital) {
    const eras = ADV.normEras(erasNow()), out = [];
    for (const er of eras) {
      const G = R.filter((r) => { const m = ADV.midDate(r); return m >= er.fromD && m <= er.toD; });
      if (!G.length) continue;
      const g = FC.wdAgg(G);
      out.push({ era: er.label, n: G.length, score: r2(g.score), usualBackPct: r2(median(G.map((r) => r.w.ret))), worstBackPct: r2(Math.min(...G.map((r) => r.w.ret))),
        incomePerMonthEur: r2(g.perMonth), meanMaxDrawdownPct: r2(g.dd), capitalKept: g.kept + ' / ' + g.n });
    }
    return out;
  }
  // ---------------------------------------------------------------- FX
  function trialsFor(name, extra) {
    const base = String(name || '').replace(/ \(améliorée\)$/, '').split(' + ')[0];
    const v = new Set(store.evaluations().filter((e) => e.name === name || String(e.name).startsWith(base)).map((e) => e.rules));
    return Math.max(1, v.size) * 2 + (extra || 0);
  }
  function fxView(fx, capital, detail) {
    const conf = FC.fxConfidence(fx), c = capital || fx.capital, eur = (pct) => Math.round((c * pct) / 100);
    const pr = (q) => FC.fxProjection(fx, c, q);
    const med = pr(0.5);
    const o = {
      id: fx.id, name: fx.name, strategy: fx.strategy.name, pair: fx.strategy.pair, leverage: fx.strategy.leverage, data: fx.strategy.dataLabel, principle: fx.principle,
      minCapital: Math.round(fx.capital), capital: c, simulations: fx.n, years: fx.years.join('–'), recommendedMonths: fx.duration.reco, testedMonths: fx.duration.min + ' à ' + fx.duration.max,
      winRatePct: r2(fx.winRate), annualMedianPct: r2(fx.annual), riskNote: fx.riskNote + '/7 (' + FC.RISK_TXT[fx.riskNote] + ')',
      confidence: { score: conf.score, dsr: r2(conf.parts.dsr), student: r2(conf.parts.student), eras: r2(conf.parts.eras), dataFactor: conf.data, trials: fx.trials || 1 },
      backAtEndEur: { worst: eur(fx.scenarios.worst), bad: eur(fx.scenarios.p10), usual: eur(fx.scenarios.med), good: eur(fx.scenarios.p90) },
      backAtEndPct: { worst: r2(fx.scenarios.worst - 100), bad: r2(fx.scenarios.p10 - 100), usual: r2(fx.scenarios.med - 100), good: r2(fx.scenarios.p90 - 100) },
      income: { method: fx.income.name, desc: fx.income.desc, perMonthEurUsual: med.incomePerMonthEur, yearlyPct: r2(fx.income.yearly), betterThan: fx.income.other },
      capitalAfterOneYear: { withWithdrawalEur: med.oneYearEur, withWithdrawalPct: r2(med.oneYearPct), withoutWithdrawalPct: r2(med.oneYearNoWithdrawPct), estimated: med.estimated },
      drawdown: { medianPct: r2(fx.drawdown.med), maxPct: r2(fx.drawdown.max) }, solidity: fx.solidity.score + '/100' + (fx.solidity.synthetic ? ' (données simulées : à refaire sur cours réels)' : ''),
      deepEvalReference: fx.deepRef ? { id: fx.deepRef.id, name: fx.deepRef.name, period: fx.deepRef.from + ' → ' + fx.deepRef.to, stepDays: fx.deepRef.step, evaluations: fx.deepRef.n, winRatePct: fx.deepRef.winPct, medianReturnPct: r2(fx.deepRef.medianPct), recoveryAvgSteps: Number.isFinite(fx.deepRef.recoAvg) ? r2(fx.deepRef.recoAvg) : null } : null,
      erasWon: fx.solidity.eraWin + ' / ' + fx.solidity.eras,
      gapBetweenSimulations: (() => { const g = fx.spacing || FC.spacingOf(fx.sims || []); return g ? { meanDays: r2(g.meanDays), stdDays: r2(g.sdDays), minDays: g.minDays, maxDays: g.maxDays, overlapPct: r2(g.overlapPct) } : null; })(),
    };
    if (detail) {
      o.scenarios = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1].map((q) => { const p = pr(q); return { q: q, backEur: p.backEur, backPct: r2(p.backPct), incomePerMonthEur: p.incomePerMonthEur, accountEur: p.accountEur, oneYearPct: r2(p.oneYearPct) }; });
      o.path = fx.path.filter((x, i) => i % 3 === 2 || i === fx.path.length - 1).map((x, i) => ({ month: (i + 1) * 3, usualPct: r2(x.med - 100), badPct: r2(x.p10 - 100), goodPct: r2(x.p90 - 100), withdrawnPct: r2(x.wd) }));
      o.confidenceDetails = { sharpeMonthly: r2(conf.details.sr), sharpeAnnual: r2(conf.details.srAnnual), sharpeChanceThreshold: r2(conf.details.sr0), distinctMonths: conf.details.T, nEff: r2(conf.details.nEff), oneYearMeanPct: r2(conf.details.y1Mean) };
      o.strategyRules = fx.strategy.data ? strategyView(fx.strategy.data) : null;
      o.withdrawMechanic = fx.income.w;
    }
    return o;
  }
  const getFx = (id) => { const f = fxs.get().find((x) => x.id === id || x.name === id); if (!f) fail('FX introuvable : « ' + id + ' » (outil list_fx).'); return f; };
  const getDeep = (id) => deepStore.get().find((x) => x.id === id || x.name === id) || fail('Deep évaluation introuvable : « ' + id + ' » (outil deep_eval_list).');
  /** Plan d'une deep évaluation : mêmes règles que la page (js/fxcore.js deepStarts / deepFew). */
  function deepPlanOf(fx, a) {
    const S = (fx.sims || []).filter((x) => x.from && x.to), g = S.length >= 2 ? fx.spacing || FC.spacingOf(S) : null, now = iso(today());
    const auto = { from: S.length ? S.map((x) => x.from).sort()[0] : null, to: S.length ? S.map((x) => x.to).sort().pop() : null, stepDays: g ? Math.max(7, Math.round(g.sdDays)) : null };
    const from = a.from || auto.from || fail('Ce FX ne garde pas les dates de ses simulations : indiquez from, to et stepDays.');
    const to = [a.to || auto.to || now, now].sort()[0];
    const step = Math.max(1, Math.round(Number(a.stepDays) || auto.stepDays || 0)) || fail('Indiquez stepDays (pas entre deux évaluations, en jours).');
    if (from >= to) fail('« to » doit être après « from ».');
    const months = Math.max(1, (fx.duration && fx.duration.reco) || 12), plan = { from: from, to: to, step: step, months: months, auto: auto };
    plan.starts = FC.deepStarts(from, to, step, months, D.addMonths);
    plan.few = FC.deepFew(plan, now);
    return plan;
  }
  /** Statistiques d'une deep évaluation (comme la page : KPI, par année, reprise du gain), comparées au FX. */
  function deepView(d, fx) {
    const R = d.rows, ret = R.map((x) => x.ret), n = ret.length, srt = ret.slice().sort((x, y) => x - y), rc = FC.deepRecovery(ret), fin = (v) => (Number.isFinite(v) ? r2(v) : null);
    const byYear = {};
    R.forEach((x) => { (byYear[x.from.slice(0, 4)] = byYear[x.from.slice(0, 4)] || []).push(x.ret); });
    const summary = { evaluations: n, winRatePct: r2(n ? (ret.filter((v) => v > 0).length / n) * 100 : 0), medianReturnPct: fin(median(ret)), meanReturnPct: fin(mean(ret)), p10ReturnPct: fin(FC.pctile(ret, 0.1)),
      worstReturnPct: fin(srt[0]), bestReturnPct: fin(srt[n - 1]), medianDrawdownPct: fin(median(R.map((x) => x.dd))), worstDrawdownPct: fin(Math.max(...R.map((x) => x.dd))), recoveryAvgSteps: fin(rc.avg) };
    const step = d.plan.step;
    const out = { summary: summary,
      recovery: { stepDays: step, lossSeries: rc.runs.length, avgSteps: fin(rc.avg), medianSteps: fin(rc.median), maxSteps: fin(rc.max), avgDays: fin(rc.avg * step), maxDays: fin(rc.max * step), nextWinAfterLossPct: fin(rc.nextWinAfterLoss), ongoingLossSteps: rc.ongoing, runs: rc.runs,
        meaning: 'après une évaluation perdante, nombre de pas (1 pas = ' + step + ' jours) avant une évaluation gagnante' },
      byYear: Object.keys(byYear).sort().map((y) => { const L = byYear[y]; return { year: y, evaluations: L.length, winRatePct: r2((L.filter((v) => v > 0).length / L.length) * 100), medianReturnPct: r2(median(L)), worstReturnPct: r2(Math.min(...L)), bestReturnPct: r2(Math.max(...L)) }; }),
      evaluations: R.map((x) => ({ from: x.from, to: x.to, returnPct: r2(x.ret), maxDrawdownPct: r2(x.dd), trades: x.trades })),
      hint: 'Comparer summary et fxClaims : un écart important signale un FX trop optimiste. recovery : combien de temps attendre après une perte.' };
    if (fx) out.fxClaims = { winRatePct: r2(fx.winRate), usualBackPct: r2(fx.scenarios.med - 100), badBackPct: r2(fx.scenarios.p10 - 100), medianDrawdownPct: r2(fx.drawdown.med) };
    return out;
  }
  /** « 📌 Envoyer la référence au FX » (même résumé que la page : fx.deepRef). */
  function attachDeep(d) { const l = fxs.get(), f = l.find((x) => x.id === d.fxId) || fail('Le FX de cette deep évaluation n\'existe plus.'); f.deepRef = FC.deepRef(d); fxs.set(l); return f; }
  function saveFx(fx, name) {
    const o = Object.assign({}, fx); delete o._w; delete o._sims;
    if (name) o.name = String(name).slice(0, 80);
    o.by = 'agent';
    const l = fxs.get().filter((x) => x.id !== o.id); l.push(o); fxs.set(l);
    return o;
  }

  // ---------------------------------------------------------------- chercheur de FX
  let lastMine = null;

  // ---------------------------------------------------------------- synchronisation avec la page (passerelle MT5, table kv)
  const SYNC = { 'forexia.settings': settingsStore, 'forexia.stratNotes': stratNotes, 'forexia.deepEvals': deepStore, 'forexia.stratVersions': verStore, 'forexia.agentGuide': guideStore, 'forexia.fx': fxs, 'forexia.batches': batches, 'forexia.eras': eraStore, 'forexia.wdPresets': wdp, 'forexia.events': evStore };
  const idOf = (x) => (x && (x.id || x.key || x.name)) || JSON.stringify(x);
  let deadIds = new Set(); // suppressions faites dans la page (clé « forexia.syncTomb » de la base)
  let curKey = '';
  // Date de la dernière modification d'un élément (archivage, renommage…) : la même règle que la page (js/app.js, itemTime)
  const itemTime = (x) => (x && typeof x === 'object' ? [x.editedAt, x.archivedAt, x.savedAt, x.updatedAt].reduce((m, t) => (typeof t === 'string' && t > m ? t : m), '') : '');
  /** Réunion de deux listes ; pour un même élément, la copie modifiée le plus récemment l'emporte (à égalité : « b »). */
  function union(a, b) {
    const map = new Map();
    (a || []).forEach((x) => map.set(idOf(x), x));
    (b || []).forEach((x) => { const o = map.get(idOf(x)); map.set(idOf(x), o !== undefined && itemTime(o) > itemTime(x) ? o : x); });
    return [...map.values()].filter((x) => !deadIds.has(curKey + '|' + idOf(x)));
  }

  // Ce que l'utilisateur a mis en place dans la page et attend aussi de l'agent (rappelé par fx_method)
  const NOTIONS = [
    'Source de référence : les simulations se jugent sur le serveur MT5 du compte réel (défaut « FxPro-MT5 », MT5 connecté en lecture seule avec le mot de passe investisseur) : démo et autres courtiers n\'ont pas les mêmes mèches au changement de jour (mesuré : ADX 19,8 en réel contre 27–31 en démo sur la même bougie). Chaque simulation garde son serveur (server). Celles faites ailleurs sont « à ajuster » : adjust_batch avant un FX, requalify_fx pour un FX déjà fait. Avant un FX, robustness sur le batch : une stratégie fragile aux mèches de minuit est à signaler. Remède : rolloverNeutral = 1 sur la stratégie (modify_strategy, set) : en H4/H1… les indicateurs ignorent la mèche de la bougie de 00:00 (l\'EA fait le même calcul), puis resimuler. Publication chez les clients : robustesse au moins égale au seuil des ⚙ Paramètres de la page (70 % par défaut, réglable, bloquant ou non ; robustness et requalify_fx le donnent : minRobust, blocking). Remède automatique : robust_adjust (comme « 🧪 Ajuster avec la robustesse » de la page). Stratégie presque toujours perdante : invert_strategy (miroir exact, comme « 🔄 Inverser »), sur son batch.',
    'Résultat actuel / d\'origine : une simulation modifiée (prolongée, raccourcie, capital changé, améliorée, resimulée) garde son résultat d\'origine (champ « extended », barre pleine dans la page) ; seul le RÉSULTAT ACTUEL compte partout (statistiques, FX, risque, confiance). Quand l\'utilisateur parle de « résultats », ce sont les résultats actuels.',
    'Versions de stratégie : chaque amélioration ajoutée crée une version (strategy_versions, journal partagé avec la page). Une amélioration se vérifie sur tout le batch (resimulate_batch) ; si elle n\'aide pas l\'ensemble : revert_strategy, et le noter.',
    'Avant un FX : si build_fx renvoie strategyOutdated (simulations faites avec une ancienne version), le dire à l\'utilisateur avec les changements, et ne mettre à jour (resimulate_batch replace=true) qu\'après son accord.',
    'FX : construit sur les résultats actuels de ses simulations. Depuis un batch, avec les mêmes filtres que la page (era, yearFrom, yearTo, minReturn, maxReturn, indexes) ; un FX « sans retrait » (mechanic "none") = « pas de retrait partiel durant la période de trading ».',
    'EA d\'un FX : fx_ea utilise la dernière version enregistrée de la stratégie ; s\'il renvoie changesSinceFx, le signaler à l\'utilisateur et proposer de refaire le FX pour qu\'il corresponde. Le retrait n\'est jamais dans l\'EA (manuel).',
    'Risque (1 à 7) = la plus forte de : perte dans 1 cas sur 10 à la fin, 0,7 × baisse médiane EN COURS DE ROUTE (drawdown), 0,5 × pire perte. Un plan 100 % gagnant peut donc être « moyen » si le compte passe par des creux ; pour le baisser : levier plus faible, stop-loss ou stop suiveur.',
    'Confiance = moyenne géométrique de 3 probabilités : Sharpe « dégonflé » (corrigé du nombre de versions / variantes essayées), Student sur le résultat à un an, régularité entre époques. Si toutes les simulations sont dans UNE époque choisie par l\'utilisateur (ex. « depuis 2020 »), la régularité se mesure année par année dans cette période : ne pas pousser l\'utilisateur vers des époques qu\'il a écartées. Les périodes qui se chevauchent comptent une seule fois (mois distincts) ; données simulées × 0,4.',
    'Époques : celles de l\'utilisateur (get_eras) priment ; s\'il a choisi une période (ex. depuis 2020), travailler dans cette période (yearFrom, era) sauf demande contraire.',
    'Écart entre simulations (gapBetweenSimulations dans les chiffres d\'un batch) : un écart faible avec chevauchement = mêmes mois regardés plusieurs fois ; pour plus de confiance, des périodes réparties (n plus grand, autre seed) plutôt que des périodes collées.',
    'Deep évaluation (fx_deep_eval) : rejoue un FX à intervalles réguliers (pas = écart type entre ses simulations), chaque évaluation de la durée recommandée, jamais plus courte. Commencer par dryRun : s\'il y a moins de 6 évaluations (few), proposer à l\'utilisateur le pas plus court ou la date de fin suggérés. Lire summary contre fxClaims (FX trop optimiste ?) et recovery (« Reprise du gain » : après une perte, combien de pas avant un gain). L\'enregistrer (save) et l\'envoyer au FX (attachToFx / deep_eval_attach) quand l\'utilisateur le veut ; deep_eval_list / deep_eval_get pour celles déjà faites.',
    'Guide de recherche : celui choisi par l\'utilisateur (fx_method) ; en liberté, la Démarche Forexia reste une bonne base.',
    'Notes de l\'utilisateur (strategy_notes) : avant de travailler une stratégie, lire ses notes (ce qu\'il a vu, essayé, décidé) ; y laisser une conclusion utile avec strategy_note_add (signée agent).',
    'Suiveur (strategy_tracker) : dit mois par mois si la stratégie dévie de son socle (1 normal, 0,75 surveillance, 0,25 alerte, 0 arrêt conseillé). Socle = époques de l\'utilisateur cochées « socle » (get_eras) si elles existent ; sans socle choisi, auto_socle propose les plages gagnantes comme socle (apply seulement avec l\'accord de l\'utilisateur s\'il a déjà ses époques). Une stratégie retenue doit rester vivante sur les époques récentes ; un arrêt conseillé récent et justifié = elle ne marche plus sur ce marché, le dire.',
    'Simulations : sur MT5 (courtier) par défaut ; perte maximale du compte (maxLossPct, 50 % par défaut) comme l\'EA ; indicateurs disponibles aussi : FISHER, CRSI, AROON_UP / AROON_DOWN / AROON_OSC, VI_PLUS / VI_MINUS (Vortex), HMA, ER, SQUEEZE, CHOP, BB_WIDTH, BB_PCTB, CHANDELIER_LONG / CHANDELIER_SHORT (voir l\'aide des règles).',
  ];

  // Données de la page : avec la passerelle configurée, l'agent les récupère d'abord (au plus toutes les 30 s), pour que
  // ses listes (FX, batchs, versions, époques…) soient celles de l'utilisateur, à jour.
  let lastPull = 0, pullNote = null;
  async function autoPull() {
    if (!process.env.FOREXIA_BRIDGE_TOKEN || Date.now() - lastPull < 30000) return pullNote;
    lastPull = Date.now();
    try { await callTool('forexia_sync', { direction: 'pull' }); pullNote = 'à jour avec la page Forexia (base de la passerelle)'; }
    catch (e) { pullNote = 'page Forexia non jointe (' + e.message + ') : données locales de l\'agent'; }
    return pullNote;
  }
  const withPull = (tool) => Object.assign(tool, { handler: ((h) => async (a) => { const note = await autoPull(); const r = await h(a); return note && r && typeof r === 'object' && !Array.isArray(r) ? Object.assign({ source: note }, r) : r; })(tool.handler) });

  const strategyArg = strategySchema, marketArg = marketSchema;
  const wArg = { description: 'Mécanique de retrait : nom ou id enregistré (list_withdraw_mechanics), ou {mode:"periodic", every:"month"|"days", days, type:"excess"|"fixed"|"pct", value} (excess = % du gain du mois au-dessus du capital, fixed = somme en €, pct = % du compte), ou {pct, share, when} (au seuil de gain), ou "none".' };
  const idx = { type: 'array', items: { type: 'number' }, description: 'Index des simulations du batch (défaut : toutes).' };
  const FILT = { era: { type: 'string', description: 'ne garder que les simulations de cette époque (nom, voir get_eras)' }, yearFrom: { type: 'number' }, yearTo: { type: 'number' },
    minReturn: { type: 'number', description: 'rendement minimum (%)' }, maxReturn: { type: 'number', description: 'rendement maximum (%)' } };

  const tools = [
    {
      name: 'fx_method',
      description: 'À APPELER EN PREMIER pour toute recherche de stratégie ou de FX : indique le guide de recherche choisi par l\'utilisateur dans la page Forexia (à suivre étape par étape), ou « liberté de l\'agent » (par défaut : méthode libre). Donne aussi les outils et les précautions.',
      inputSchema: obj({}),
      handler: async () => {
        const g = await activeGuide();
        return {
          mode: g.mode === 'guide' ? 'guide de l\'utilisateur' : 'liberté de l\'agent',
          guideName: g.name,
          instruction: g.mode === 'guide'
            ? 'L\'utilisateur a choisi le guide « ' + g.name + ' » : suis-le étape par étape pour cette recherche. Tu choisis chaque essai, dans le cadre de ce guide. Ne t\'en écarte que si l\'utilisateur le demande, et dis-le.'
            : 'Aucun guide imposé : cherche avec ta propre méthode et ton jugement, en utilisant librement tous les outils. (Guide proposé, facultatif : outil agent_guide.)',
          guide: g.text,
          source: g.source,
          goal: 'Un FX = stratégie + paire + levier + capital + durée de placement (mois) + manière de retirer, testé sur de nombreuses périodes passées. Il donne ce que le client récupère au bout de la durée (pire cas, mauvais, le plus souvent, bon), le revenu mensuel, le risque (1 à 7) et un score de confiance statistique (DSR, Student, époques, corrigé du nombre d\'essais).',
          notions: NOTIONS,
          cautions: [
            'N\'invente aucun chiffre : cite les sorties des outils.',
            'Plus on essaie de combinaisons, plus un bon résultat peut venir du hasard : le score de confiance en tient compte.',
            'Les données simulées (source synthetic) servent à tester la mécanique, pas le marché : conclure sur cours réels.',
            'Levier au-delà de 1:30 : hors limite européenne pour les particuliers.',
          ],
          tools: ['modify_strategy', 'run_batch', 'vary_batch', 'improve_batch', 'subset_batch', 'list_batches', 'get_batch', 'compare_batches', 'time_analysis', 'get_eras', 'set_eras', 'auto_socle', 'fx_tracker', 'market_events', 'analyze_simulation', 'apply_proposal', 'era_analysis',
            'simulate_withdrawal', 'compare_withdrawals', 'save_withdraw_mechanic', 'list_withdraw_mechanics', 'build_fx', 'fx_projection', 'list_fx', 'get_fx', 'save_fx', 'rename_fx', 'delete_fx', 'mine_fx', 'note_add', 'note_list', 'strategy_notes', 'strategy_note_add', 'strategy_tracker', 'fx_tracker', 'archive_fx', 'forexia_sync', 'import_ea', 'agent_guide', 'fx_simulations', 'fx_ea', 'fx_deep_eval', 'deep_eval_list', 'deep_eval_get', 'deep_eval_attach', 'deep_eval_delete', 'batches_by_era', 'resimulate_batch', 'adjust_batch', 'robustness', 'robust_adjust', 'invert_strategy', 'transcribe_audio', 'requalify_fx', 'restore_batch', 'strategy_versions', 'revert_strategy'],
          currentEras: erasNow(),
        };
      },
    },
    {
      name: 'agent_guide',
      description: 'Guides de recherche de l\'utilisateur (bouton « 🧭 Guide agent » de la page) : liste, guide choisi, texte d\'un guide (show), ou choix d\'un autre guide si l\'utilisateur le demande dans la conversation (select : nom du guide, "forexia" pour la Démarche Forexia, "free" pour la liberté de l\'agent).',
      inputSchema: obj({ show: { type: 'string', description: 'nom du guide à afficher' }, select: { type: 'string' } }),
      handler: async (a) => {
        const g = await activeGuide(), all = g.all;
        const list = [{ id: 'free', name: 'Liberté de l\'agent (par défaut)' }, { id: 'forexia', name: 'Démarche Forexia' }].concat(all.items.map((x) => ({ id: x.id, name: x.name })));
        const find = (n) => list.find((x) => x.id === n || x.name === n || x.name.toLowerCase() === String(n).toLowerCase()) || fail('Guide inconnu : « ' + n + ' ». Guides : ' + list.map((x) => x.name).join(', '));
        if (a.select) {
          const x = find(a.select), v = { active: x.id, items: all.items, updatedAt: new Date().toISOString() };
          guideStore.set(v);
          let pushed = false;
          if (process.env.FOREXIA_BRIDGE_TOKEN) { try { await bridge('POST', '/db/kv/put', { key: 'forexia.agentGuide', data: v, updatedAt: v.updatedAt }); pushed = true; } catch (e) { /* page mise à jour plus tard */ } }
          return { selected: x.name, sentToPage: pushed };
        }
        const out = { active: g.name, mode: g.mode, source: g.source, guides: list.map((x) => ({ name: x.name, active: x.id === all.active || (x.id === 'free' && g.mode === 'free' && !['forexia'].concat(all.items.map((i) => i.id)).includes(all.active)) })) };
        if (a.show) { const x = find(a.show); out.text = x.id === 'forexia' ? methodText() : x.id === 'free' ? null : all.items.find((i) => i.id === x.id).text; }
        return out;
      },
    },
    // ------------------------------------------------------------ batchs
    {
      name: 'run_batch',
      description: 'Lance un batch : la même stratégie et les mêmes réglages sur plusieurs périodes passées, enregistré (comme « Lancer un lot » puis « Enregistrer un batch »). Périodes : tirées au hasard (n, months = durée en mois ou monthsList, plage yearFrom–yearTo, seed pour reproduire), données (periods), ou LES MÊMES qu\'un autre batch (sameAs) pour comparer en ne changeant qu\'une chose.',
      inputSchema: obj({ strategy: strategyArg, market: marketArg, n: { type: 'number', description: '1 à 200 (défaut 20)' }, months: { type: 'number', description: 'durée de chaque période en mois (défaut 12)' },
        monthsList: { type: 'array', items: { type: 'number' }, description: 'durées possibles (tirées au hasard), à la place de months' }, yearFrom: { type: 'number' }, yearTo: { type: 'number' }, seed: { type: 'number' },
        periods: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } }, sameAs: { type: 'string', description: 'id ou nom d\'un batch' }, name: { type: 'string' }, note: { type: 'string' } }, ['strategy']),
      handler: runBatch,
    },
    {
      name: 'list_batches', description: 'Batchs enregistrés (par l\'agent et, après forexia_sync pull, ceux de la page) avec leurs chiffres : rendement médian, part gagnante, capital moyen, période.',
      inputSchema: obj({ strategy: { type: 'string' }, pair: { type: 'string' } }),
      handler: async (a) => batches.get().filter((b) => (!a.strategy || b.entries.some((e) => e.name === a.strategy)) && (!a.pair || b.entries.some((e) => e.pair === a.pair))).map(batchHead),
    },
    {
      name: 'get_batch', description: 'Détail d\'un batch : chiffres, chaque simulation (index, dates, rendement, baisse maximale…), stratégie et réglages.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      handler: async (a) => { const b = getBatch(a.id), e0 = b.entries[0] || {}; return Object.assign(batchHead(b), { strategy: e0.strategy ? strategyView(e0.strategy) : null, market: e0.config ? marketOfEntry(e0) : null, simulations: b.entries.map(simRow) }); },
    },
    {
      name: 'rename_batch', description: 'Renomme un batch ou change sa note.', inputSchema: obj({ id: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' } }, ['id']),
      handler: async (a) => { const l = batches.get(), b = l.find((x) => x.id === a.id || x.name === a.id) || fail('Batch introuvable.'); if (a.name) b.name = a.name; if (a.note != null) b.note = a.note; batches.set(l); return batchHead(b); },
    },
    {
      name: 'delete_batch', description: 'Supprime un batch.', inputSchema: obj({ id: { type: 'string' } }, ['id']),
      handler: async (a) => { const b = getBatch(a.id); batches.set(batches.get().filter((x) => x.id !== b.id)); return { deleted: b.name }; },
    },
    {
      name: 'compare_batches',
      description: 'Compare des batchs côte à côte (chiffres, époques) ; si deux batchs ont les mêmes périodes (sameAs), comparaison période par période : qui gagne le plus souvent, écart médian. Pour déduire quel levier, quelle durée, quelle stratégie ou quelle paire est meilleure.',
      inputSchema: obj({ ids: { type: 'array', items: { type: 'string' } }, eras: { type: 'array', items: {}, description: 'époques (sinon celles enregistrées)' } }, ['ids']),
      handler: async (a) => { const B = (a.ids || []).map(getBatch); if (B.length < 2) fail('Indiquez au moins deux batchs.'); return compareBatches(B, a.eras); },
    },
    {
      name: 'time_analysis',
      description: 'Analyse temporelle d\'un batch (ou de plusieurs réunis) : résultats par année et par époque, rupture dans le temps, tendance avec les années, années sans simulation, grands événements de marché de chaque époque, verdict.',
      inputSchema: obj({ id: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, eras: { type: 'array', items: {}, description: 'années de coupure [2000, 2008, …] ou [{name, from, to}] ; défaut : époques enregistrées' } }),
      handler: async (a) => {
        const B = (a.ids && a.ids.length ? a.ids : [a.id || fail('Indiquez id ou ids.')]).map(getBatch), L = B.flatMap((b) => b.entries);
        return Object.assign({ batches: B.map((b) => b.name) }, timeAnalysis(L, a.eras, L[0] && L[0].pair));
      },
    },
    {
      name: 'auto_socle',
      description: 'Socle automatique du suiveur : place les simulations sur la frise du temps, repère les plages où elles gagnent (🟢), perdent (🔴) ou sont mitigées (🟡), d\'au moins minMonths mois. Les plages gagnantes forment le socle. Source : un ou plusieurs batchs (id / ids, avec les mêmes filtres que la page) ou les simulations enregistrées d\'une stratégie (strategy). apply=true enregistre ces époques (socle: true sur les gagnantes) à la place des époques actuelles, comme le bouton « 🪄 Époques et socle automatiques » de la page : à dire à l\'utilisateur. Ensuite strategy_tracker (socle "eras") juge la stratégie par rapport à ce socle.',
      inputSchema: obj(Object.assign({ id: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, strategy: { type: 'string', description: 'nom de la stratégie (simulations enregistrées, sinon batchs)' },
        indexes: { type: 'array', items: { type: 'number' } }, minMonths: { type: 'number', description: 'durée minimale d\'une plage (défaut 6)' }, threshold: { type: 'number', description: 'note pour être gagnante / perdante, 0 à 1 (défaut 0.2)' },
        apply: { type: 'boolean', description: 'enregistrer les époques (défaut false : simple proposition)' } }, FILT)),
      handler: async (a) => {
        const f = { era: a.era, yearFrom: a.yearFrom, yearTo: a.yearTo, minReturn: a.minReturn, maxReturn: a.maxReturn };
        let L, src;
        if (a.id || (a.ids && a.ids.length)) { const B = (a.ids && a.ids.length ? a.ids : [a.id]).map(getBatch); L = B.flatMap((b) => pickEntries(b, B.length === 1 ? a.indexes : null, f)); src = 'batch ' + B.map((b) => b.name).join(', '); }
        else if (a.strategy) {
          const pool = store.evaluations().concat(batches.get().flatMap((b) => b.entries)).filter((e) => e.name === a.strategy), seen = new Set();
          L = pickEntries({ entries: pool.filter((e) => { const k = e.from + '|' + e.to + '|' + e.returnPct; if (seen.has(k)) return false; seen.add(k); return true; }) }, null, f); src = 'simulations de « ' + a.strategy + ' »';
        } else fail('Indiquez id, ids ou strategy.');
        const r = ADV.autoEpochs(L, { minMonths: a.minMonths, threshold: a.threshold });
        if (!r.epochs.length) fail('Socle automatique impossible : ' + r.note);
        if (a.apply) eraStore.set(r.epochs.map((e, i) => ({ id: 'a' + Date.now().toString(36) + i, name: e.name, from: e.from, to: e.to, socle: e.socle, auto: true })));
        return { source: src, simulations: L.length, applied: !!a.apply,
          epochs: r.epochs.map((e) => ({ name: e.name, kind: e.kind, from: e.from, to: e.to, months: e.months, simulations: e.n, winRatePct: e.winRatePct, medianReturnPct: e.medianRet, score: e.score, socle: e.socle })),
          note: r.note + (a.apply ? ' Époques enregistrées (visibles dans la page après synchronisation).' : ' Proposition seulement : apply=true pour l\'enregistrer.') };
      },
    },
    {
      name: 'get_eras', description: 'Époques utilisées par l\'analyse temporelle (définies par l\'agent ou par l\'utilisateur dans la page, sinon par défaut : coupures 2000, 2008, 2013, 2020).',
      inputSchema: obj({}),
      handler: async () => ({ eras: ADV.normEras(erasNow()).map((e) => ({ name: e.label, from: e.fromD.startsWith('0000') ? null : e.fromD, to: e.toD.startsWith('9999') ? null : e.toD, socle: !!e.socle })),
        socleNote: 'socle: true = époque choisie par l\'utilisateur comme référence du suiveur (strategy_tracker) : c\'est là que la stratégie fait ce qu\'il attend d\'elle.', custom: eraStore.get().length > 0, suggestedCuts: EV.cutEvents().map((e) => e.date + ' ' + e.title) }),
    },
    {
      name: 'set_eras', description: 'Définit les époques : [{name, from:"AAAA-MM-JJ" ou "", to:"AAAA-MM-JJ" ou "", socle: true|false (référence du suiveur)}] ou années de coupure [2000, 2008, 2015] ; [] remet les époques par défaut.',
      inputSchema: obj({ eras: { type: 'array', items: {} } }, ['eras']),
      handler: async (a) => {
        const l = (a.eras || []).map((e, i) => (typeof e === 'number' ? e : { id: 'e' + Date.now().toString(36) + i, name: e.name || 'Époque ' + (i + 1), from: e.from || '', to: e.to || '', socle: !!e.socle }));
        if (l.length && typeof l[0] === 'number') { const er = ADV.erasFromCuts(l); eraStore.set(er.map((e, i) => ({ id: 'e' + Date.now().toString(36) + i, name: e.label, from: e.fromD.startsWith('0000') ? '' : e.fromD, to: e.toD.startsWith('9999') ? '' : e.toD }))); }
        else eraStore.set(l);
        return { eras: ADV.normEras(erasNow()).map((e) => e.label) };
      },
    },
    {
      name: 'market_events',
      description: 'Grands événements du marché des changes (base de Forexia depuis 1971 + mouvements exceptionnels détectés) pour une paire et une période. detect=true cherche les nouveaux mouvements exceptionnels dans l\'historique et les ajoute ; add ajoute un événement.',
      inputSchema: obj({ pair: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, minImportance: { type: 'number', description: '1 à 3' }, detect: { type: 'boolean' },
        add: { type: 'object', description: 'ajoute un événement (constaté par l\'agent) : {date, title, text, importance 1–3, currencies ["USD"]}' }, source: { type: 'string', enum: ['online', 'synthetic', 'csv', 'broker'] } }),
      handler: async (a) => {
        const pair = a.pair || 'EUR/USD', out = {};
        if (a.detect) {
          const h = await history({ pair: pair, source: a.source || 'broker' }), daily = h.timeframe === 'D1' ? h.bars : D.resample(h.bars, 'D1');
          const r = EV.learn(evStore.get(), daily, pair); r.stored.scanned = Object.assign({}, evStore.get().scanned || {}, { [pair]: { from: h.first, to: h.last } });
          evStore.set(r.stored); out.detected = r.added.map((e) => e.date + ' ' + e.title);
        }
        if (a.add) {
          const x = a.add; if (!/^\d{4}-\d{2}-\d{2}$/.test(x.date || '') || !x.title) fail('add : date (AAAA-MM-JJ) et title requis.');
          const st = evStore.get(), ev = { id: 'u' + Date.now().toString(36), source: 'user', date: x.date, imp: Math.max(1, Math.min(3, Number(x.importance) || 2)), cur: x.currencies && x.currencies.length ? x.currencies : pair.split('/'), kind: 'Ajouté par l\'agent', title: x.title, text: x.text || '' };
          st.items = (st.items || []).concat(ev); evStore.set(st); out.added = ev;
        }
        out.events = EV.list(evStore.get(), pair, { from: a.from, to: a.to, minImp: a.minImportance }).map((e) => ({ date: e.date, importance: e.imp, kind: e.kind, title: e.title, text: e.text, source: e.source }));
        return out;
      },
    },
    // ------------------------------------------------------------ analyseurs
    {
      name: 'analyze_simulation',
      description: 'Analyseur d\'une simulation (bouton « Analyseur ») : d\'où vient la plus forte baisse, où la stratégie gagne et perd (régime de marché, sens, volatilité), et corrections proposées (ids pour apply_proposal). Simulation d\'un batch (id + index) ou stratégie + marché + dates.',
      inputSchema: obj({ id: { type: 'string', description: 'batch' }, index: { type: 'number' }, strategy: strategyArg, market: marketArg }),
      handler: async (a) => {
        let c;
        if (a.id) { const b = getBatch(a.id), e = b.entries[a.index || 0] || fail('Index hors du batch.'); c = await reload(e); }
        else {
          const m = a.market || {}; if (!m.dateFrom || !m.dateTo) fail('Indiquez market.dateFrom et market.dateTo (ou un batch).');
          const strat = resolveStrategy(a.strategy), h = await history(m), sim = simulate(h, strat, m, m.dateFrom, m.dateTo); c = sim ? { strat: strat, sim: sim, h: h } : null;
        }
        if (!c) fail('Simulation impossible à recharger.');
        const r = A.analyze(c.sim.bars, c.strat, c.sim.settings, c.sim.res);
        return { period: dayOf(c.sim.bars[c.sim.res.startIndex]) + ' → ' + dayOf(c.sim.bars[c.sim.bars.length - 1]), result: statsView(c.sim.res.stats), kind: r.kind, verdict: strip(r.verdict),
          drop: r.drop ? JSON.parse(JSON.stringify(r.drop, (k, v) => (typeof v === 'string' ? strip(v) : typeof v === 'number' ? r2(v) : v))) : null,
          sections: r.sections.map((s) => ({ title: strip(s.title), level: s.level, items: (s.items || []).map(strip) })),
          proposals: r.proposals.map((p) => ({ id: p.id, title: strip(p.title), why: strip(p.why) })) };
      },
    },
    {
      name: 'apply_proposal',
      description: 'Teste une correction de l\'analyseur (id de analyze_simulation) ou de l\'analyseur d\'époque (adx25, adx20, ema200, long, short, volhi, vollo, slope, sl, trail) sur une simulation ou sur tout le batch : résultat avant / après pour chaque simulation. saveAsBatch=true enregistre le batch corrigé (mêmes périodes).',
      inputSchema: obj({ id: { type: 'string' }, proposal: { type: 'string' }, index: { type: 'number', description: 'simulation où la proposition a été trouvée (défaut 0)' }, proposals: { type: 'array', items: { type: 'string' }, description: 'plusieurs corrections combinées (à la place de proposal)' }, scope: { type: 'string', enum: ['one', 'batch'] }, saveAsBatch: { type: 'boolean' } }, ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), e0 = b.entries[a.index || 0] || fail('Index hors du batch.'), c0 = await reload(e0);
        if (!c0) fail('Simulation impossible à recharger.');
        const P = A.analyze(c0.sim.bars, c0.strat, c0.sim.settings, c0.sim.res).proposals.concat(A.eraCandidates(c0.strat, null));
        const ids = a.proposals && a.proposals.length ? a.proposals : [a.proposal || fail('Indiquez proposal ou proposals.')];
        const PS = ids.map((id) => P.find((x) => x.id === id) || fail('Proposition inconnue : ' + id + ' (disponibles : ' + P.map((x) => x.id).join(', ') + ').'));
        const p = { title: PS.map((x) => strip(x.title)).join(' + ') };
        const T = a.scope === 'batch' ? b.entries : [e0], rows = [], newEntries = [];
        let stratAfter = null;
        for (const e of T) {
          const c = e === e0 ? c0 : await reload(e);
          if (!c) continue;
          const y = PS.reduce((acc, q) => A.applyProposal(acc.strat, acc.settings, q), { strat: c.strat, settings: c.sim.settings });
          stratAfter = stratAfter || Object.assign({}, y.strat, { name: c.strat.name + ' + ' + strip(p.title).slice(0, 40) });
          const res = c.h.broker ? F.broker.runBrokerBacktest(c.sim.bars, y.strat, y.settings, c.h.broker) : F.backtest.runBacktest(c.sim.bars, y.strat, y.settings);
          rows.push({ from: e.from, to: e.to, before: r2(e.returnPct), after: r2(res.stats.returnPct), ddBefore: r2(e.maxDrawdownPct), ddAfter: r2(res.stats.maxDrawdownPct) });
          if (a.saveAsBatch) { const ne = entryOf(stratAfter, c.m, c.h, { bars: c.sim.bars, settings: y.settings, res: res }); newEntries.push(ne); }
        }
        const out = { proposal: strip(p.title), simulations: rows, summary: { n: rows.length, winBefore: rows.filter((r) => r.before > 0).length, winAfter: rows.filter((r) => r.after > 0).length, medianBefore: r2(median(rows.map((r) => r.before))), medianAfter: r2(median(rows.map((r) => r.after))), improved: rows.filter((r) => r.after > r.before).length },
          strategyAfter: stratAfter ? strategyView(stratAfter) : null };
        if (a.saveAsBatch && newEntries.length) {
          const nb = { id: uid(''), at: new Date().toISOString(), by: 'agent', periodsOf: b.id, entries: newEntries, name: b.name + ' + ' + strip(p.title).slice(0, 40) };
          const l = batches.get(); l.push(nb); batches.set(l); out.newBatch = batchHead(nb);
        }
        return out;
      },
    },
    {
      name: 'era_analysis',
      description: 'Analyseur d\'époque (comme dans la page) : recharge les simulations d\'un batch dans chaque époque, compare le marché des époques perdantes et gagnantes (direction, tendance, volatilité, chocs, trades) et teste les corrections sur chaque époque.',
      inputSchema: obj({ id: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, maxPerEra: { type: 'number', description: '2 à 30 (défaut 8)' }, eras: { type: 'array', items: {} } }),
      handler: async (a) => {
        const L = (a.ids && a.ids.length ? a.ids : [a.id || fail('Indiquez id.')]).map(getBatch).flatMap((b) => b.entries);
        const names = {}; L.forEach((e) => { names[e.name] = (names[e.name] || 0) + 1; });
        const name = Object.keys(names).sort((x, y) => names[y] - names[x])[0], max = Math.max(2, Math.min(30, Math.round(a.maxPerEra || 8)));
        const T = ADV.timeline(L, erasNow(a.eras)), inEra = (e, er) => { const m = ADV.midDate(e); return m >= er.fromD && m <= er.toD; };
        const pick = (X) => { if (X.length <= max) return X; const o = []; for (let i = 0; i < max; i++) o.push(X[Math.floor((i * X.length) / max)]); return o; };
        const groups = [];
        for (const g of T.byEra) {
          const items = [];
          for (const e of pick(L.filter((x) => x.name === name && inEra(x, g.era)))) {
            const c = await reload(e);
            if (c) items.push({ ctx: { bars: c.sim.bars, strat: c.strat, settings: c.sim.settings }, features: A.marketFeatures(c.sim.bars, c.sim.res.startIndex), trades: A.tradeFeatures(c.sim.bars, c.sim.res), returnPct: c.sim.res.stats.returnPct });
          }
          if (items.length) groups.push({ label: g.label, items: items, med: median(items.map((x) => x.returnPct)), win: (items.filter((x) => x.returnPct > 0).length / items.length) * 100 });
        }
        if (groups.length < 2) fail('Il faut des simulations de « ' + name + ' » dans au moins deux époques (lancez un batch sur une plage plus large).');
        let bad = groups.filter((g) => g.med <= 0), good = groups.filter((g) => g.med > 0), mode = 'perdantes contre gagnantes';
        if (!bad.length || !good.length) { const s = groups.slice().sort((x, y) => x.med - y.med); bad = [s[0]]; good = [s[s.length - 1]]; mode = 'la moins bonne contre la meilleure'; }
        const strat = groups[0].items[0].ctx.strat;
        const cmp = A.compareEras(bad.flatMap((g) => g.items), good.flatMap((g) => g.items), strat, [bad.length > 1 ? 'dans les époques perdantes' : 'pendant « ' + bad[0].label + ' »', good.length > 1 ? 'dans les époques gagnantes' : 'pendant « ' + good[0].label + ' »']);
        const fixes = A.eraCandidates(strat, cmp).map((p) => {
          let tr0 = 0, tr1 = 0;
          const per = groups.map((g) => {
            const after = g.items.map((x) => { const y = A.applyProposal(x.ctx.strat, x.ctx.settings, p), s2 = E.run(x.ctx.bars, y.strat, y.settings); tr0 += x.trades.length; tr1 += s2 ? s2.trades : 0; return s2 ? s2.returnPct : NaN; });
            return { era: g.label, before: r2(g.med), after: r2(median(after)) };
          });
          const dBad = mean(per.filter((x, i) => bad.includes(groups[i])).map((x) => x.after - x.before)), dGood = mean(per.filter((x, i) => good.includes(groups[i])).map((x) => x.after - x.before));
          const few = tr0 ? tr1 / tr0 < 0.35 : false;
          return { id: p.id, title: p.title, perEra: per, gainInLosingEras: r2(dBad), gainInWinningEras: r2(dGood), tooFewTrades: few, recommended: !few && dBad > 1 && dGood >= -Math.max(5, Math.abs(mean(good.map((g) => g.med))) * 0.25) };
        }).sort((x, y) => (y.recommended - x.recommended) || (y.gainInLosingEras + Math.min(0, y.gainInWinningEras)) - (x.gainInLosingEras + Math.min(0, x.gainInWinningEras)));
        return { strategy: name, comparison: mode, eras: groups.map((g) => ({ era: g.label, reloaded: g.items.length, winRatePct: r2(g.win), medianReturnPct: r2(g.med) })),
          causes: cmp.causes.slice(0, 6).map((x) => strip(x.text)), market: cmp.rows.map((r) => ({ what: r.label, losing: Number.isFinite(r.a) ? strip(r.fmt(r.a)) : null, winning: Number.isFinite(r.b) ? strip(r.fmt(r.b)) : null })),
          fixes: fixes, hint: 'Correction recommandée : apply_proposal (id du batch, proposal, scope batch, saveAsBatch) puis time_analysis du nouveau batch.' };
      },
    },
    // ------------------------------------------------------------ retraits fictifs
    {
      name: 'simulate_withdrawal',
      description: '« Resimuler avec un retrait » : relance les simulations d\'un batch (toutes ou certaines) avec une mécanique de retrait ; pour chacune : ce qui reste sur le compte, retiré au total, capital au bout d\'un an avec et sans retrait ; et les indicateurs d\'ensemble.',
      inputSchema: obj(Object.assign({ id: { type: 'string' }, mechanic: wArg, indexes: idx }, FILT), ['id', 'mechanic']),
      handler: async (a) => {
        const b = getBatch(a.id), w = normW(a.mechanic), L = pickEntries(b, a.indexes, a), skipped = [];
        const R = await wdRows(L, w, (e) => skipped.push(e.from));
        if (!R.length) fail('Simulations impossibles à relancer.');
        const cap = median(R.map((r) => r.capital));
        return { mechanic: wName(a.mechanic, w), desc: FC.wdDesc(w), capital: cap, overall: aggView(FC.wdAgg(R), cap), byEra: wdByEra(R, cap), skipped: skipped,
          simulations: FC.fxSimsFromRows(R).map((s) => ({ from: s.from, to: s.to, months: s.m, backPct: r2(s.b - 100), withdrawnTotalPct: r2(s.tot), incomePerMonthEur: r2((s.inc * cap) / 100), accountAtEndPct: r2(s.acc - 100), oneYearWithPct: r2(s.y1), oneYearWithoutPct: r2(s.y1b), estimatedOneYear: s.est })) };
      },
    },
    {
      name: 'compare_withdrawals',
      description: 'Compare plusieurs mécaniques de retrait sur les mêmes simulations d\'un batch (bouton « Comparer ») et désigne la meilleure (note d\'équilibre : rapporte, risque, capital préservé). Sans mechanics : excédent 25/50/75 %, somme fixe 0,5/1/2 % du capital par mois, 1 % du compte par mois.',
      inputSchema: obj(Object.assign({ id: { type: 'string' }, mechanics: { type: 'array', items: {}, description: 'liste de mécaniques (voir simulate_withdrawal)' }, indexes: idx, byEra: { type: 'boolean', description: 'meilleure mécanique pour chaque époque' } }, FILT), ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), L = pickEntries(b, a.indexes, a), cap0 = median(L.map((e) => e.capital || 10000));
        const list = a.mechanics && a.mechanics.length ? a.mechanics : FC.minerMechs({ budget: cap0, prefs: { excess: true, fixed: true, pct: true, none: true } }).map((x) => x.w ? Object.assign({ name: x.name }, x.w) : 'none');
        const out = [];
        for (const x of list) {
          const w = normW(x), R = await wdRows(L, w);
          if (R.length) out.push(Object.assign({ mechanic: x === 'none' ? 'Sans retrait' : wName(x, w), desc: FC.wdDesc(w), w: w }, aggView(FC.wdAgg(R), median(R.map((r) => r.capital)))));
        }
        out.sort((p, q) => q.score - p.score);
        let perEra;
        if (a.byEra) {
          perEra = {};
          for (const x of list) {
            const w = normW(x), R = await wdRows(L, w), name = x === 'none' ? 'Sans retrait' : wName(x, w);
            for (const g of wdByEra(R, median(R.map((r) => r.capital)))) (perEra[g.era] = perEra[g.era] || []).push(Object.assign({ mechanic: name }, g));
          }
          for (const k of Object.keys(perEra)) perEra[k].sort((p, q) => q.score - p.score);
          perEra = Object.keys(perEra).map((k) => ({ era: k, best: perEra[k][0].mechanic, ranking: perEra[k].map((x) => ({ mechanic: x.mechanic, score: x.score, usualBackPct: x.usualBackPct, incomePerMonthEur: x.incomePerMonthEur, capitalKept: x.capitalKept })) }));
        }
        return { simulations: L.length, ranking: out, byEra: perEra, best: out[0] ? out[0].mechanic : null, note: 'score = rendement total (compte + retraits) − ½ baisse maximale + 20 × part du capital préservé − 25 × part des cas où la moitié est perdue.' };
      },
    },
    {
      name: 'save_withdraw_mechanic', description: 'Enregistre une mécanique de retrait sous un nom (visible dans la page après forexia_sync push).',
      inputSchema: obj({ name: { type: 'string' }, mechanic: wArg }, ['name', 'mechanic']),
      handler: async (a) => { const w = normW(a.mechanic) || fail('Une mécanique « sans retrait » ne s\'enregistre pas.'); const l = wdp.get().filter((p) => p.name !== a.name), p = { id: 'w' + Date.now().toString(36), name: a.name, w: w }; l.push(p); wdp.set(l); return p; },
    },
    {
      name: 'delete_withdraw_mechanic', description: 'Supprime une mécanique de retrait enregistrée (id ou nom exact). La suppression est transmise à la page (forexia_sync push).',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      handler: async (a) => { const l = wdp.get(), p = l.find((x) => x.id === a.id) || l.find((x) => x.name === a.id) || fail('Mécanique de retrait introuvable.'); wdp.set(l.filter((x) => x.id !== p.id)); return { deleted: p.name }; },
    },
    {
      name: 'list_withdraw_mechanics', description: 'Mécaniques de retrait enregistrées.', inputSchema: obj({}),
      handler: async () => wdp.get().map((p) => ({ id: p.id, name: p.name, desc: FC.wdDesc(p.w), w: p.w })),
    },
    // ------------------------------------------------------------ FX
    {
      name: 'build_fx',
      description: 'Construit un FX (plan d\'investissement) à partir d\'un batch et d\'une mécanique de retrait : durée recommandée (mois), part de réussite, scénarios (pire, mauvais, le plus souvent, bon) en € pour le capital, revenu mensuel, capital au bout d\'un an avec / sans retrait, risque 1–7, score de confiance (DSR, Student, époques, corrigé du nombre d\'essais). save=true l\'enregistre.',
      inputSchema: obj(Object.assign({ id: { type: 'string' }, mechanic: wArg, indexes: idx, capital: { type: 'number', description: 'capital du client (€) pour les montants (≥ capital des simulations)' }, name: { type: 'string' }, save: { type: 'boolean' },
        trials: { type: 'number', description: 'nombre d\'essais à déclarer pour la confiance (défaut : variantes de la stratégie dans l\'historique × 2 + batchs comparés)' } }, FILT), ['id', 'mechanic']),
      handler: async (a) => {
        const b = getBatch(a.id), w = normW(a.mechanic), L = pickEntries(b, a.indexes, a);
        let R = await wdRows(L, w);
        // sans retrait : le FX reprend les résultats actuels enregistrés (comme « Créer un FX » dans la page)
        if (!w) { const byE = new Map(L.map((e) => [e.key, e])); R = R.map((r) => FC.fxRowFromRecord(r, byE.get(r.key))); }
        if (R.length < 3) fail('Il faut au moins 3 simulations relancées (batch plus grand).');
        const e0 = L[0], nameW = a.mechanic === 'none' || !w ? 'Sans retrait' : wName(a.mechanic, w);
        const savedS = store.strategies().find((x) => x.name === e0.name), outdated = savedS ? L.filter((e) => e.strategy && verSig(e.strategy) !== verSig(savedS)).length : 0;
        const fx = FC.fxFromRows(R, { name: e0.name, strategy: e0.strategy, config: e0.config, pair: e0.pair, leverage: e0.leverage, dataLabel: e0.data, synthetic: L.some((e) => /simul/i.test(e.data || '')),
          mech: { name: nameW, w: w || { on: false, mode: 'periodic', type: 'none', value: 0 } }, other: { name: '—' }, trials: a.trials || trialsFor(e0.name, batches.get().length), eras: eraStore.get().length ? eraStore.get() : undefined });
        if (!w) fx.income = Object.assign(fx.income, { desc: 'pas de retrait partiel durant la période de trading', perMonthPct: 0, fixedPct: null });
        fx.name = a.name || 'FX ' + e0.name + ' · ' + e0.pair + ' · 1:' + e0.leverage + ' · ' + nameW;
        fx.batch = b.id; fx.keys = R.map((r) => r.key);
        const capital = Math.max(fx.capital, Number(a.capital) || fx.capital);
        if (a.save) saveFx(fx);
        return Object.assign({ saved: !!a.save, strategyOutdated: outdated ? { simulations: outdated + ' / ' + L.length, changes: versionDiff(L.find((e) => e.strategy && verSig(e.strategy) !== verSig(savedS)).strategy, savedS).map((d) => d.t + ' ' + d.txt), hint: 'Ces simulations utilisent une ancienne version de la stratégie : demander à l\'utilisateur, puis resimulate_batch replace=true avant build_fx.' } : undefined }, fxView(fx, capital, true));
      },
    },
    {
      name: 'fx_projection', description: 'Ce qu\'un FX enregistré donne pour un capital et un scénario : q = 0 (pire cas), 0,1 (si ça se passe mal), 0,5 (le plus souvent), 0,9 (si ça se passe bien), 1 (au mieux) — comme le point à glisser sur la carte FX.',
      inputSchema: obj({ id: { type: 'string' }, capital: { type: 'number' }, q: { type: 'number' } }, ['id']),
      handler: async (a) => { const fx = getFx(a.id), c = Math.max(fx.capital, Number(a.capital) || fx.capital); return Object.assign({ minCapital: Math.round(fx.capital), note: Number(a.capital) < fx.capital ? 'capital relevé au minimum du FX' : undefined }, FC.fxProjection(fx, c, a.q)); },
    },
    {
      name: 'list_fx', description: 'FX enregistrés : ceux de l\'utilisateur (page Forexia, récupérés automatiquement par la passerelle si FOREXIA_BRIDGE_TOKEN est configuré) et ceux de l\'agent (champ by). Sans passerelle : seulement ceux de l\'agent — le dire à l\'utilisateur.',
      inputSchema: obj({ archived: { type: 'boolean', description: 'true : les FX archivés (mis de côté par l\'utilisateur) ; défaut : les FX actifs' } }),
      handler: async (a) => fxs.get().filter((f) => f.v === 2 && (a && a.archived ? !!f.archived : !f.archived)).map((f) => { const v = fxView(f); return { id: v.id, name: v.name, by: f.by || 'page', createdAt: f.createdAt, publishedAt: f.publicPlan ? f.publicPlan.publishedAt || null : null, publishedBy: f.publicPlan ? f.publicPlan.by || 'user' : null, robustness: f.requal && f.requal.robust && f.requal.robust.score != null ? f.requal.robust.score + ' % (seuil ' + robMin() + ' %, mesurée le ' + String(f.requal.at || '').slice(0, 10) + ')' : 'non mesurée (requalify_fx)', archived: !!f.archived, pair: v.pair, leverage: v.leverage, capital: v.minCapital, recommendedMonths: v.recommendedMonths, winRatePct: v.winRatePct, usualBackEur: v.backAtEndEur.usual, riskNote: v.riskNote, confidence: v.confidence.score, income: v.income.desc, published: !!f.publicPlan, tracker: f.tracker ? (f.tracker.error ? 'contrôle impossible : ' + f.tracker.error : (f.tracker.ready ? (f.tracker.index >= 70 ? '🟢 vivante' : f.tracker.index >= 40 ? '🟠 fragile' : '🔴 en train de mourir') + ' (indice ' + f.tracker.index + '/100) · avis ' + f.tracker.icon + ' ' + f.tracker.label + (f.tracker.level !== 'ok' ? ' depuis ' + f.tracker.since : '') : '⚪ pas encore jugé') + ' · contrôlé le ' + String(f.tracker.at).slice(0, 10)) : 'jamais contrôlé (fx_tracker)' }; }),
    },
    {
      name: 'get_fx', description: 'Détail complet d\'un FX enregistré (scénarios, évolution, confiance, règles de la stratégie), pour un capital donné.',
      inputSchema: obj({ id: { type: 'string' }, capital: { type: 'number' } }, ['id']),
      handler: async (a) => { const fx = getFx(a.id); return fxView(fx, Math.max(fx.capital, Number(a.capital) || fx.capital), true); },
    },
    {
      name: 'save_fx', description: 'Enregistre un FX proposé par mine_fx (candidate = numéro dans la liste, à partir de 1) ; avec saveStrategy=true, enregistre aussi la stratégie créée par le chercheur.',
      inputSchema: obj({ candidate: { type: 'number' }, name: { type: 'string' }, saveStrategy: { type: 'boolean' } }, ['candidate']),
      handler: async (a) => {
        if (!lastMine) fail('Lancez d\'abord mine_fx.');
        const c = lastMine.pick[(a.candidate || 1) - 1] || fail('Candidat inconnu (1 à ' + lastMine.pick.length + ').');
        const fx = saveFx(c.fx, a.name), out = { saved: fxView(fx) };
        if (a.saveStrategy && c.fx.strategy.data && c.fx.strategy.data.generated) {
          const l = store.strategies().filter((s) => s.name !== c.fx.strategy.data.name); l.push(Object.assign({}, strategyView(c.fx.strategy.data), { generated: c.fx.strategy.data.generated, description: c.fx.strategy.data.description })); store.setStrategies(l);
          out.strategySaved = c.fx.strategy.data.name;
        }
        return out;
      },
    },
    {
      name: 'rename_fx', description: 'Renomme un FX enregistré.', inputSchema: obj({ id: { type: 'string' }, name: { type: 'string' } }, ['id', 'name']),
      handler: async (a) => { const l = fxs.get(), f = l.find((x) => x.id === a.id || x.name === a.id) || fail('FX introuvable.'); f.name = String(a.name).slice(0, 80); f.editedAt = new Date().toISOString(); fxs.set(l); return { id: f.id, name: f.name }; },
    },
    {
      name: 'fx_tracker',
      description: 'Suiveur d\'un ou plusieurs FX (comme « 🩺 Contrôler » sur les cartes FX de la page) : simule la stratégie du FX jusqu\'à aujourd\'hui et juge si elle dévie de son socle (époques ★ de l\'utilisateur, sinon plages gagnantes des simulations du FX). ' +
        'Enregistre l\'état sur le FX (✅ Normal, 👀 Surveillance, 🚨 Alerte, ⏹ Arrêt conseillé, indice 0-100). Pour un FX mis en avant (publicPlan), la page envoie ensuite l\'état à l\'admin, avec une alerte s\'il passe en Alerte ou Arrêt conseillé. ' +
        'ids vide + published=true : tous les FX mis en avant ; all=true : tous les FX non archivés. Puis forexia_sync push.',
      inputSchema: obj({ ids: { type: 'array', items: { type: 'string' }, description: 'ids ou noms des FX' }, id: { type: 'string' }, published: { type: 'boolean', description: 'tous les FX mis en avant' }, all: { type: 'boolean', description: 'tous les FX non archivés' } }),
      handler: async (a) => {
        const all = fxs.get(), want = (a.ids && a.ids.length ? a.ids : a.id ? [a.id] : []).map(String);
        let L = want.length ? want.map((w) => all.find((x) => x.id === w) || all.find((x) => x.name === w) || fail('FX introuvable : ' + w)) : a.published ? all.filter((x) => x.publicPlan && !x.archived) : a.all ? all.filter((x) => !x.archived) : fail('Donnez id, ids, published=true ou all=true.');
        if (!L.length) fail('Aucun FX à contrôler.');
        const out = [];
        for (const fx of L) {
          let k;
          try {
            if (!fx.strategy || !fx.strategy.data) fail('stratégie non gardée dans ce FX');
            const froms = (fx.sims || []).map((x) => x.from).filter(Boolean).sort(), from = froms[0] || (fx.years ? fx.years[0] + '-01-01' : '2015-01-01');
            const m = Object.assign(fx.strategy.config ? marketOfEntry({ config: fx.strategy.config, pair: fx.strategy.pair, data: fx.strategy.dataLabel }) : { pair: fx.strategy.pair, source: /simul/i.test(fx.strategy.dataLabel || '') ? 'synthetic' : 'online' }, { capital: fx.capital, leverage: Number(fx.strategy.leverage) || 10 });
            const eras = eraStore.get().filter((e) => e && e.socle);
            let socle = 'eras', socleTxt = '', kind = 'eras';
            if (eras.length) socleTxt = 'vos époques ★ ' + eras.map((e) => e.name).join(', ');
            else {
              const W = ADV.autoEpochs((fx.sims || []).filter((x) => x.from && x.to && Number.isFinite(x.b)).map((x) => ({ from: x.from, to: x.to, returnPct: x.b - 100 }))).epochs.filter((e) => e.socle);
              if (W.length) { socle = W.map((e) => ({ from: e.from, to: e.to })); socleTxt = 'automatique : ' + W.map((e) => e.name).join(', '); kind = 'auto'; } else { socle = 'auto'; socleTxt = 'glissant (tout ce qui précède)'; kind = 'rolling'; }
            }
            const r = await callTool('strategy_tracker', { strategy: fx.strategy.data, market: m, dateFrom: from, socle: socle });
            k = Object.assign({}, r.summary, { at: new Date().toISOString(), socle: kind, socleTxt: socleTxt, data: r.data, trades: r.trades, from: from, by: 'agent' });
          } catch (e) { k = { error: e.message || String(e), at: new Date().toISOString(), by: 'agent' }; }
          const l = fxs.get(), f = l.find((x) => x.id === fx.id);
          if (f) { f.tracker = k; f.editedAt = new Date().toISOString(); fxs.set(l); }
          out.push({ id: fx.id, name: fx.name, published: !!fx.publicPlan, status: k.error || !k.ready ? null : k.index >= 70 ? '🟢 vivante' : k.index >= 40 ? '🟠 fragile' : '🔴 en train de mourir', level: k.error ? null : k.ready ? k.icon + ' ' + k.label : '⚪ pas encore jugé', index: k.index, since: k.since, reasons: k.reasons, error: k.error, socle: k.socleTxt });
        }
        return { checked: out, note: 'État enregistré sur chaque FX. Pour la page (et l\'admin pour les FX mis en avant) : forexia_sync (direction push). Un FX en ⏹ Arrêt conseillé : le dire à l\'utilisateur ; c\'est lui (admin) qui retire la mise en avant ou arrête les plans.' };
      },
    },
    {
      name: 'archive_fx',
      description: 'Archive (met de côté, sans supprimer : onglet « 🗄 Archivés » de la page) ou désarchive un ou plusieurs FX. Ne change rien d\'autre au FX. Puis forexia_sync push pour que la page le voie.',
      inputSchema: obj({ ids: { type: 'array', items: { type: 'string' }, description: 'ids (ou noms exacts) des FX' }, id: { type: 'string', description: 'un seul FX (à la place de ids)' }, archived: { type: 'boolean', description: 'true (défaut) : archiver ; false : remettre avec les FX actifs' }, force: { type: 'boolean', description: 'archiver même un FX publié chez le client (à éviter)' } }),
      handler: async (a) => {
        const want = (a.ids && a.ids.length ? a.ids : a.id ? [a.id] : []).map(String);
        if (!want.length) fail('Donnez id ou ids.');
        const on = a.archived !== false, now = new Date().toISOString(), l = fxs.get(), done = [], missing = [], refused = [];
        for (const w of want) {
          const f = l.find((x) => x.id === w) || l.find((x) => x.name === w);
          if (!f) { missing.push(w); continue; }
          if (on && f.publicPlan && !a.force) { refused.push({ id: f.id, name: f.name, why: 'publié chez le client (⭐) : retirer d\'abord la mise en avant, ou force=true' }); continue; }
          if (!!f.archived !== on) { f.archived = on; if (on) f.archivedAt = now; else delete f.archivedAt; }
          f.editedAt = now; // cette copie l'emporte à la fusion avec la page
          done.push({ id: f.id, name: f.name, archived: on });
        }
        if (done.length) fxs.set(l);
        return { changed: done, missing: missing, refused: refused.length ? refused : undefined, note: done.length ? 'Pour la page : forexia_sync (direction push).' : undefined };
      },
    },
    {
      name: 'delete_fx', description: 'Supprime un FX enregistré.', inputSchema: obj({ id: { type: 'string' } }, ['id']),
      handler: async (a) => { const f = getFx(a.id); fxs.set(fxs.get().filter((x) => x.id !== f.id)); return { deleted: f.name }; },
    },
    {
      name: 'mine_fx',
      description: 'Chercheur de FX : essaie toutes les combinaisons stratégies (modèles + stratégies enregistrées + variantes qu\'il crée) × leviers × manières de retirer, sur les mêmes périodes passées de la durée choisie, et propose les plans qui respectent les critères (sinon les plus proches). Peut prendre de quelques secondes (synthetic) à plusieurs minutes (toutes les paires, cours réels).',
      inputSchema: obj({
        budget: { type: 'number', description: 'capital à investir en € (défaut 10000)' }, maxRisk: { type: 'number', description: '1 à 7 (défaut 4)' }, minConf: { type: 'number', description: 'confiance minimum 0–100 (défaut 50)' },
        months: { type: 'number', description: 'durée du placement en mois (défaut 12)' }, income: { type: 'number', description: 'revenu souhaité en € par mois (facultatif)' }, maxLev: { type: 'number', description: 'levier maximum (3 à 500, défaut 30 ; > 30 hors limite UE particuliers)' },
        prefs: { type: 'object', description: 'manières de retirer acceptées : {excess, fixed, pct, none} (booléens ; défaut excédent + somme fixe)' }, pair: { type: 'string', description: 'paire, ou "*" pour toutes (plus long)' },
        source: { type: 'string', enum: ['online', 'synthetic', 'csv', 'broker'] }, effort: { type: 'string', enum: ['fast', 'normal', 'deep'], description: '12, 20 ou 40 périodes' }, create: { type: 'boolean', description: 'créer des variantes de stratégies (défaut oui)' },
        includeSaved: { type: 'boolean', description: 'inclure les stratégies enregistrées (défaut oui)' }, strategies: { type: 'array', items: strategyArg, description: 'limiter la recherche à ces stratégies' }, market: marketArg,
      }),
      handler: async (a) => {
        const o = { budget: Math.max(100, Number(a.budget) || 10000), maxRisk: Number(a.maxRisk) || 4, minConf: a.minConf != null ? Number(a.minConf) : 50, months: Math.max(1, Math.min(120, Math.round(a.months || 12))), income: a.income || '',
          prefs: Object.assign({ excess: true, fixed: true, pct: false, none: false }, a.prefs || {}), create: a.create !== false, effort: a.effort || 'normal', maxLev: Number(a.maxLev) || 30, pair: a.pair || 'EUR/USD' };
        const mechs = FC.minerMechs(o); if (!mechs.length) fail('Acceptez au moins une manière de retirer (prefs).');
        const strats = a.strategies && a.strategies.length ? a.strategies.map(resolveStrategy)
          : F.presets.list.map((p) => Object.assign({}, p)).concat(a.includeSaved === false ? [] : store.strategies().map((s) => { try { return resolveStrategy(s); } catch (e) { return null; } }).filter(Boolean)).filter((s) => s.longEntry || s.shortEntry);
        const levs = FC.MINER_LEV.filter((l) => l <= o.maxLev), K = { fast: 12, normal: 20, deep: 40 }[o.effort] || 20, pairs = o.pair === '*' ? D.PAIR_GROUPS.majeures.concat(D.PAIR_GROUPS.croisees) : [o.pair];
        const found = [], skipped = [], t0 = Date.now();
        let screened = 0, created = 0, done = 0, combos = 0, synthetic = false;
        const score = (fx, oo, w) => FC.minerScore(fx, oo, w);
        for (const pair of pairs) {
          const m = Object.assign({}, a.market || {}, { pair: pair, source: a.source || (a.market && a.market.source) || 'broker', capital: o.budget });
          let h; try { h = await history(m); } catch (e) { if (pairs.length === 1) throw e; skipped.push(pair + ' : ' + e.message); continue; }
          const base = settingsOf(Object.assign({}, m, { withdraw: undefined }), { pair: pair, startIndex: 0, timeframe: h.timeframe, broker: h.broker, symbol: h.symbol });
          delete base.startIndex;
          let r;
          try { r = await FC.minePair({ bars: h.bars, base: base, pair: pair, strats: strats, levs: levs, mechs: mechs, o: o, K: K, dataLabel: h.label, synthetic: !!h.synthetic, score: score, eras: eraStore.get().length ? eraStore.get() : undefined,
            config: { pair: pair, source: h.source, capital: o.budget, exposurePct: m.exposurePct || 100, maxLossPct: base.maxLossPct, spreadPips: base.spreadPips, estimateWicks: m.estimateWicks !== false, commission: m.commissionPerLot || 0, period: 'custom' } }); }
          catch (e) { if (pairs.length === 1) throw e; skipped.push(pair + ' : ' + e.message); continue; }
          synthetic = synthetic || !!h.synthetic; found.push(...r.found); screened += r.screened; created += r.created.length; done += r.done; combos += r.combos;
        }
        if (!found.length) fail('Aucune combinaison n\'a pu être testée. ' + skipped.join(' · '));
        const trialsAll = Math.max(1, combos + screened * levs.length * mechs.length), sel = FC.minerPick(found, o, trialsAll, score, 6);
        lastMine = sel;
        return { criteria: o, combinations: done, pairs: pairs.length, skipped: skipped, periods: K, strategiesCreated: created, variantsScreened: screened, trials: trialsAll, seconds: Math.round((Date.now() - t0) / 1000), synthetic: synthetic,
          matching: sel.found.filter((x) => x.ok).length,
          candidates: sel.pick.map((c, i) => Object.assign({ candidate: i + 1, ok: !!c.ok, missing: c.miss, createdStrategy: c.fx.strategy.data && c.fx.strategy.data.generated ? c.fx.strategy.data.description : undefined }, fxView(c.fx, o.budget))),
          hint: 'save_fx (candidate) pour garder un plan ; avant de conclure, refaire un run_batch de la stratégie retenue (plus de périodes, cours réels) puis time_analysis et build_fx.' };
      },
    },
    // ------------------------------------------------------------ affiner pas à pas
    {
      name: 'modify_strategy',
      description: 'Modifie une stratégie pas à pas, comme dans l\'éditeur de la page : ajouter un indicateur / une condition (ET ou OU) à une règle ou aux deux entrées, remplacer un réglage (ex. "RSI(14)" → "RSI(10)", "> 30" → "> 25"), retirer des conditions, régler la gestion des trades (stop, objectif, stop suiveur, break-even, durée max, pause), ne garder que les achats ou les ventes, adapter au style (scalping, court, moyen, long terme), renommer. Renvoie la stratégie validée, sa description en français et ses conditions ; save=true l\'enregistre.',
      inputSchema: obj({
        strategy: strategyArg,
        add: { type: 'array', items: { type: 'object', properties: { rule: { type: 'string', enum: ['longEntry', 'longExit', 'shortEntry', 'shortExit', 'entries', 'exits'], description: 'entries = les deux entrées, exits = les deux sorties' }, condition: { type: 'string', description: 'ex. ADX(14) > 25, CLOSE > EMA(200)' }, shortCondition: { type: 'string', description: 'avec entries / exits : condition miroir pour les ventes (sinon la même)' }, join: { type: 'string', enum: ['AND', 'OR'] } } } },
        replace: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, rule: { type: 'string' } } } },
        remove: { type: 'array', items: { type: 'object', properties: { match: { type: 'string' }, rule: { type: 'string' }, path: { type: 'string' } } } },
        set: { type: 'object', description: 'gestion des trades : stopLossPips, takeProfitPips, stopAtr, takeAtr, atrPeriod, trailPips, trailAtr, breakevenPips, breakevenAtr, maxBars, pauseLosses, pauseBars, rolloverNeutral (1 = mèche de minuit neutralisée) (0 = désactivé)' },
        only: { type: 'string', enum: ['long', 'short'] }, style: { type: 'string', enum: ['none', 'scalping', 'short', 'medium', 'long'] }, name: { type: 'string' }, save: { type: 'boolean' },
      }, ['strategy']),
      handler: async (a) => {
        let s = Object.assign({}, resolveStrategy(a.strategy));
        const before = strategyView(s), changes = [];
        for (const x of a.add || []) {
          if (!x.condition) continue;
          const err = F.rules.validate(x.condition); if (err) fail('Condition invalide « ' + x.condition + ' » : ' + err);
          const keys = x.rule === 'entries' ? ['longEntry', 'shortEntry'] : x.rule === 'exits' ? ['longExit', 'shortExit'] : [x.rule || 'longEntry'];
          for (const k of keys) {
            const c = k.startsWith('short') && x.shortCondition ? x.shortCondition : x.condition;
            if (k.endsWith('Entry') && !s[k]) continue;
            s[k] = x.join === 'OR' ? E.orWith(s[k], c) : s[k] ? E.andWith(s[k], c) : c;
            changes.push(k + ' ' + (x.join === 'OR' ? 'OU ' : 'ET ') + c);
          }
        }
        for (const x of a.replace || []) {
          let n = 0;
          for (const k of ['longEntry', 'longExit', 'shortEntry', 'shortExit']) if ((!x.rule || x.rule === k) && s[k] && s[k].includes(x.from)) { s[k] = s[k].split(x.from).join(x.to); n++; }
          if (!n) fail('« ' + x.from + ' » ne figure dans aucune règle.');
          changes.push('« ' + x.from + ' » → « ' + x.to + ' »');
        }
        if (a.remove && a.remove.length) { const r = await callTool('edit_conditions', { strategy: Object.assign({}, s, { saved: undefined, preset: undefined }), remove: a.remove }); s = Object.assign(s, resolveStrategy(r.strategy)); changes.push('conditions retirées : ' + a.remove.map((x) => x.match || x.path).join(', ')); }
        if (a.set) for (const [k, v] of Object.entries(a.set)) { if (!TM.concat(['stopLossPips', 'takeProfitPips']).includes(k)) fail('Réglage inconnu : ' + k); s[k] = Number(v) || 0; changes.push(k + ' = ' + s[k]); }
        if (a.only) { const y = A.applyProposal(s, {}, { change: a.only === 'long' ? { onlyLong: true } : { onlyShort: true } }); s = y.strat; changes.push(a.only === 'long' ? 'achats seulement' : 'ventes seulement'); }
        if (a.style) { s = E.adaptToStyle(s, a.style, { fromStyle: s.style }); changes.push('style ' + a.style); }
        if (a.name) s.name = a.name;
        const v = resolveStrategy(strategyView(s));
        const view = strategyView(v), cond = (await callTool('edit_conditions', { strategy: view })).conditions;
        if (a.save) await callTool('save_strategy', { strategy: view });
        return { strategy: view, before: before, changes: changes, conditions: cond, saved: !!a.save, hint: 'Tester : run_batch avec sameAs (mêmes périodes que le batch de référence) puis compare_batches.' };
      },
    },
    {
      name: 'vary_batch',
      description: 'Fait varier UN élément à partir d\'un batch de référence, sur les mêmes périodes : levier, capital (budget), durée en mois (mêmes dates de début), exposition, taille de position, spread, paire, stratégie, ou retrait. Crée un batch par valeur et renvoie la comparaison (période par période, époques, classement). Pour décider « quel levier / quel budget / quelle durée / quelle stratégie ».',
      inputSchema: obj({ id: { type: 'string', description: 'batch de référence' }, param: { type: 'string', enum: ['leverage', 'capital', 'months', 'exposurePct', 'riskPct', 'fixedLots', 'sizing', 'spreadPips', 'pair', 'strategy', 'withdraw', 'timeframe'] },
        values: { type: 'array', items: {}, description: 'valeurs à essayer (stratégies : objets stratégie ; retrait : mécaniques)' } }, ['id', 'param', 'values']),
      handler: async (a) => {
        const ref = getBatch(a.id), e0 = ref.entries[0], ids = [ref.id];
        for (const v of a.values) {
          const m = marketOfEntry(e0);
          let strat = Object.assign({}, e0.strategy, { name: e0.name }), periods = ref.entries.map((e) => ({ from: e.from, to: e.to })), label;
          if (a.param === 'strategy') { strat = resolveStrategy(v); label = strat.name; }
          else if (a.param === 'months') { periods = ref.entries.map((e) => ({ from: e.from, to: iso(new Date(D.addMonths(new Date(e.from + 'T00:00:00Z'), Number(v)).getTime() - 864e5)) })); label = v + ' mois'; }
          else if (a.param === 'withdraw') { const w = normW(v); m.withdraw = w ? (w.mode === 'periodic' ? { mode: 'periodic', every: w.every, days: w.days, type: w.type, value: w.value } : { pct: w.pct, share: w.share, when: w.when }) : undefined; label = w ? wName(v, w) : 'sans retrait'; }
          else { m[a.param] = typeof v === 'string' && a.param !== 'pair' && a.param !== 'sizing' && a.param !== 'timeframe' ? Number(v) : v; label = a.param + ' ' + v; }
          const r = await runBatch({ strategy: strat, market: m, periods: periods, name: ref.name + ' · ' + label });
          const l = batches.get(), nb = l.find((x) => x.id === r.batch.id); nb.periodsOf = ref.id; nb.variedFrom = { batch: ref.id, param: a.param, value: v }; batches.set(l);
          ids.push(r.batch.id);
        }
        return Object.assign({ param: a.param, reference: ref.name }, compareBatches(ids.map(getBatch)));
      },
    },
    {
      name: 'improve_batch',
      description: '« Améliorer » sur tout un batch (comme la sélection de simulations dans l\'évaluation) : cherche les améliorations (réglages, filtres, stops, sorties, jours / heures…) communes aux simulations perdantes et celles à fort impact sur toutes ; avec apply (ids), crée le batch amélioré sur les mêmes périodes et le compare au batch d\'origine.',
      inputSchema: obj({ id: { type: 'string' }, apply: { type: 'array', items: { type: 'string' } }, indexes: idx }, ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), L = pickEntries(b, a.indexes), e0 = L[0], m = marketOfEntry(e0);
        const strat = Object.assign(strategyView(Object.assign({}, e0.strategy, { name: e0.name })), {});
        const r = await callTool('improve_across_periods', { strategy: strat, market: m, periods: L.map((e) => ({ dateFrom: e.from, dateTo: e.to })), apply: a.apply });
        if (a.apply && a.apply.length && r.improvedStrategy) {
          const nb = await runBatch({ strategy: r.improvedStrategy, market: m, periods: L.map((e) => ({ from: e.from, to: e.to })), name: b.name + ' · améliorée' });
          const l = batches.get(), x = l.find((y) => y.id === nb.batch.id); x.periodsOf = b.id; batches.set(l);
          r.newBatch = batchHead(x);
          r.comparison = compareBatches([b, x]).headToHead[0] || null;
        }
        return r;
      },
    },
    {
      name: 'subset_batch',
      description: 'Crée un batch à partir d\'une partie d\'un autre (index, époque, années, rendement mini / maxi) : pour étudier séparément les périodes perdantes, une époque, etc.',
      inputSchema: obj(Object.assign({ id: { type: 'string' }, indexes: idx, name: { type: 'string' } }, FILT), ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), L = pickEntries(b, a.indexes, a);
        const nb = { id: uid(''), at: new Date().toISOString(), by: 'agent', periodsOf: b.id, entries: L.map((e) => Object.assign({}, e)), name: a.name || b.name + ' · extrait (' + L.length + ')' };
        const l = batches.get(); l.push(nb); batches.set(l);
        return batchHead(nb);
      },
    },
    {
      name: 'import_ea',
      description: 'Relit un Expert Advisor généré par Forexia (.mq5, comme « Importer un EA Forexia » dans la page) : retrouve la stratégie et ses réglages. save=true enregistre la stratégie.',
      inputSchema: obj({ path: { type: 'string' }, code: { type: 'string' }, save: { type: 'boolean' } }),
      handler: async (a) => {
        const code = a.code || (a.path ? require('fs').readFileSync(a.path, 'utf8') : fail('Indiquez path ou code.'));
        const r = F.mql5.parseEA(code) || fail('Ce fichier n\'est pas un EA généré par Forexia.');
        const st = strategyView(resolveStrategy(Object.assign({}, r.strategy || r, { name: (r.strategy || r).name || 'EA importé' })));
        if (a.save) await callTool('save_strategy', { strategy: st });
        return { strategy: st, settings: r.config || r.settings || null, saved: !!a.save };
      },
    },
    // ------------------------------------------------------------ comme les derniers ajouts de la page
    {
      name: 'fx_simulations',
      description: '« 📂 Voir les simulations » d\'un FX : ses simulations (périodes, ce qui est récupéré, revenu, gain à un an) et le batch d\'où il vient. asBatch=true : si ce batch n\'existe pas (FX du chercheur ou de la page), les simulations sont recalculées sur les mêmes dates et enregistrées en batch, pour les analyser (time_analysis, era_analysis…).',
      inputSchema: obj({ id: { type: 'string' }, asBatch: { type: 'boolean' } }, ['id']),
      handler: async (a) => {
        const fx = getFx(a.id), S = (fx.sims || []).filter((x) => x.from && x.to);
        let b = fx.batch ? batches.get().find((x) => x.id === fx.batch) : null;
        if (!b && fx.keys && fx.keys.length) b = batches.get().find((x) => x.entries.length && x.entries.every((e) => fx.keys.includes(e.key))) || null;
        const out = { fx: fx.name, capital: Math.round(fx.capital), simulations: S.map((x) => ({ from: x.from, to: x.to, months: x.m, backPct: r2(x.b - 100), incomePerMonthPct: r2(x.inc), oneYearPct: r2(x.y1), oneYearNoWithdrawPct: r2(x.y1b) })) };
        if (!b && a.asBatch) {
          if (!fx.strategy.data) fail('Ce FX n\'a pas gardé sa stratégie.');
          if (!S.length) fail('Les périodes de ce FX ne sont pas connues.');
          const m = Object.assign(fx.strategy.config ? marketOfEntry({ config: fx.strategy.config, pair: fx.strategy.pair, data: fx.strategy.dataLabel }) : { pair: fx.strategy.pair, source: /simul/i.test(fx.strategy.dataLabel || '') ? 'synthetic' : 'online' }, { capital: fx.capital, leverage: Number(fx.strategy.leverage) || 10 });
          delete m.withdraw;
          const r = await runBatch({ strategy: Object.assign({}, fx.strategy.data, { name: fx.strategy.name }), market: m, periods: S.map((x) => ({ from: x.from, to: x.to })), name: '💼 ' + fx.name });
          b = getBatch(r.batch.id);
          const l = fxs.get(), f = l.find((x) => x.id === fx.id); if (f) { f.batch = b.id; f.keys = b.entries.map((e) => e.key); fxs.set(l); }
          out.recomputed = true;
        }
        out.batch = b ? batchHead(b) : null;
        if (!b) out.hint = 'Pas de batch pour ce FX : asBatch=true pour recalculer ses simulations et les analyser.';
        return out;
      },
    },
    {
      name: 'fx_ea',
      description: '« ⬇ EA (.mq5) » d\'un FX : l\'Expert Advisor MetaTrader 5 du plan (stratégie, paire, levier, capital ; taille des positions comme le backtest). Le retrait n\'est pas dans l\'EA : il se fait à la main.',
      inputSchema: obj({ id: { type: 'string' }, latest: { type: 'boolean', description: 'défaut true : EA avec la dernière version enregistrée de la stratégie ; false : version du FX' }, timeframe: { type: 'string', enum: ['M15', 'M30', 'H1', 'H4', 'D1'] }, maxLots: { type: 'number' }, outputPath: { type: 'string' }, includeCode: { type: 'boolean' } }, ['id']),
      handler: async (a) => {
        const fx = getFx(a.id);
        if (!fx.strategy.data) fail('Ce FX n\'a pas gardé sa stratégie.');
        const c = fx.strategy.config || {}, br = c.broker || {}, sz = F.mql5.sizingOf(c);
        // l'EA suit la dernière version enregistrée de la stratégie (latest=false : version du FX)
        const savedS = store.strategies().find((x) => x.name === fx.strategy.name), newer = savedS && verSig(savedS) !== verSig(fx.strategy.data);
        const useS = newer && a.latest !== false ? savedS : fx.strategy.data;
        const r = await callTool('generate_ea', { strategy: Object.assign(strategyView(useS), { name: fx.strategy.name }), pair: fx.strategy.pair || c.pair || 'EUR/USD',
          timeframe: a.timeframe || br.tf || 'D1', sizing: sz.sizing, fixedLots: sz.fixedLots, riskPct: sz.riskPct, maxLots: a.maxLots || sz.maxLots,
          maxSpreadPips: br.maxSpread != null && br.maxSpread !== '' ? Number(br.maxSpread) : undefined, leverage: Number(fx.strategy.leverage || c.leverage) || 10, exposurePct: Number(c.exposurePct) || 100, maxLossPct: Number(c.maxLossPct) || 0,
          outputPath: a.outputPath, includeCode: a.includeCode });
        return Object.assign({ fx: fx.name, capital: Math.round(fx.capital), sizing: sz.sizing === 'fixed' ? sz.fixedLots + ' lot fixe' : sz.sizing === 'risk' ? sz.riskPct + ' % risqué par trade' : 'capital × exposition × levier', withdrawal: fx.income.desc + ' (à faire à la main)',
          strategyVersion: newer ? (a.latest !== false ? 'version actuelle (plus récente que le FX : à signaler à l\'utilisateur, et refaire le FX pour qu\'il corresponde)' : 'version du FX (une version plus récente existe)') : 'version du FX (à jour)',
          changesSinceFx: newer ? versionDiff(fx.strategy.data, savedS).map((d) => d.t + ' ' + d.txt) : undefined }, r);
      },
    },
    {
      name: 'fx_deep_eval',
      description: '« 🔬 Deep évaluation FX » : rejoue un FX sur une période, une évaluation tous les stepDays jours (défaut : écart type entre ses simulations), chacune de la durée recommandée du FX (jamais plus courte, jamais au-delà de « to »). Renvoie les statistiques comparées à celles du FX, le détail par année, la « 🔁 Reprise du gain » (recovery) et chaque évaluation. dryRun=true : le plan seulement (nombre d\'évaluations, avertissement « few » s\'il y en a moins de 6, avec un pas plus court ou une date de fin proposés). save (nom) : l\'enregistre (liste de la page) ; attachToFx : envoie sa référence au FX (carte du FX).',
      inputSchema: obj({ id: { type: 'string', description: 'FX (id ou nom)' }, from: { type: 'string', description: 'AAAA-MM-JJ (défaut : début des simulations du FX)' }, to: { type: 'string', description: 'AAAA-MM-JJ (défaut : fin des simulations du FX ; au plus aujourd\'hui)' }, stepDays: { type: 'number', description: 'pas entre deux évaluations (défaut : écart type entre les simulations du FX)' }, dryRun: { type: 'boolean', description: 'plan seulement, sans lancer' }, save: { type: 'string', description: 'nom : enregistre la deep évaluation (liste « 📚 Deep évaluations enregistrées » de la page)' }, attachToFx: { type: 'boolean', description: 'avec save : envoie la référence au FX (« 📌 Envoyer la référence au FX », résumé affiché sur la carte du FX)' } }, ['id']),
      handler: async (a) => {
        const fx = getFx(a.id), pl = deepPlanOf(fx, a);
        if (!fx.strategy.data) fail('Ce FX n\'a pas gardé sa stratégie.');
        const head = { fx: fx.name, period: pl.from + ' → ' + pl.to, stepDays: pl.step, months: pl.months, plannedEvaluations: pl.starts.length,
          defaults: pl.auto, few: pl.few || undefined };
        if (pl.few) head.fewHint = 'Seulement ' + pl.few.evaluations + ' évaluation(s) : chacune dure ' + pl.months + ' mois et la période laisse ' + pl.few.marginDays + ' jours de marge. ' +
          [pl.few.shorterStepDays ? 'stepDays=' + pl.few.shorterStepDays + ' → ≈ ' + pl.few.evaluationsWithShorterStep + ' évaluations' : '', pl.few.extendTo ? 'to=' + pl.few.extendTo + ' (jusqu\'à aujourd\'hui)' : ''].filter(Boolean).join(' ; ') + '. Proposer ces choix à l\'utilisateur.';
        if (a.dryRun) return Object.assign(head, { periods: pl.starts.slice(0, 60) });
        if (!pl.starts.length) fail('Période plus courte que la durée recommandée du FX (' + pl.months + ' mois) : aucune évaluation possible. Indiquez from / to.');
        const m = Object.assign(fx.strategy.config ? marketOfEntry({ config: fx.strategy.config, pair: fx.strategy.pair, data: fx.strategy.dataLabel }) : { pair: fx.strategy.pair, source: /simul/i.test(fx.strategy.dataLabel || '') ? 'synthetic' : 'online' }, { capital: fx.capital, leverage: Number(fx.strategy.leverage) || 10 });
        const w = fx.income && fx.income.w; if (w && w.on !== false && w.mode !== 'none') m.withdraw = w.mode === 'periodic' ? { mode: 'periodic', every: w.every, days: w.days, type: w.type, value: w.value } : { pct: w.pct, share: w.share, when: w.when }; else delete m.withdraw;
        const r = await runBatch({ strategy: Object.assign({}, fx.strategy.data, { name: fx.strategy.name }), market: m, periods: pl.starts, name: '🔬 Deep éval · ' + fx.name });
        const rows = r.simulations.map((e) => ({ from: e.from, to: e.to, ret: e.returnPct, dd: e.maxDrawdownPct, trades: e.trades, withdrawn: e.withdrawn || 0 }));
        const d = { id: 'd' + Date.now().toString(36), name: a.save ? String(a.save).slice(0, 100) : '', at: new Date().toISOString(), fxId: fx.id, fxName: fx.name,
          plan: { from: pl.from, to: pl.to, step: pl.step, months: pl.months }, rows: rows, stopped: false, batchId: r.batch.id, by: 'agent' };
        const out = Object.assign(head, { batch: r.batch.id }, deepView(d, fx));
        if (a.save) { deepStore.set(deepStore.get().concat(d)); out.saved = { id: d.id, name: d.name }; if (a.attachToFx) { attachDeep(d); out.saved.attachedToFx = fx.name; } }
        else out.hint += ' Non enregistrée : pour la garder, relancer avec save="nom" (et attachToFx=true pour l\'afficher sur la carte du FX).';
        return out;
      },
    },
    {
      name: 'deep_eval_list', description: '« 📚 Deep évaluations enregistrées » (page et agent) : nom, FX, période, pas, nombre d\'évaluations, part gagnante, médiane, reprise du gain, et si c\'est la référence affichée sur le FX.',
      inputSchema: obj({ fx: { type: 'string', description: 'filtrer sur un FX (id ou nom)' } }),
      handler: async (a) => {
        const fxl = fxs.get(), f = a.fx ? getFx(a.fx) : null;
        return deepStore.get().filter((d) => !f || d.fxId === f.id).map((d) => { const s = deepView(d, null).summary, fx = fxl.find((x) => x.id === d.fxId);
          return { id: d.id, name: d.name, at: d.at, fx: d.fxName, fxId: d.fxId, fxExists: !!fx, isFxReference: !!(fx && fx.deepRef && fx.deepRef.id === d.id), period: d.plan.from + ' → ' + d.plan.to, stepDays: d.plan.step, months: d.plan.months,
            evaluations: s.evaluations, winRatePct: s.winRatePct, medianReturnPct: s.medianReturnPct, recoveryAvgSteps: s.recoveryAvgSteps, stopped: !!d.stopped }; });
      },
    },
    {
      name: 'deep_eval_get', description: 'Détail d\'une deep évaluation enregistrée (« Voir » dans la page) : statistiques comparées au FX, par année, reprise du gain, chaque évaluation.',
      inputSchema: obj({ id: { type: 'string', description: 'id ou nom' } }, ['id']),
      handler: async (a) => { const d = getDeep(a.id), fx = fxs.get().find((x) => x.id === d.fxId); return Object.assign({ id: d.id, name: d.name, at: d.at, fx: d.fxName, period: d.plan.from + ' → ' + d.plan.to, stepDays: d.plan.step, months: d.plan.months, isFxReference: !!(fx && fx.deepRef && fx.deepRef.id === d.id) }, deepView(d, fx)); },
    },
    {
      name: 'deep_eval_attach', description: '« 📌 Envoyer la référence au FX » : affiche le résumé d\'une deep évaluation enregistrée sur la carte de son FX (remplace la référence précédente : demander à l\'utilisateur avant). detach=true : « Retirer la référence » du FX (la deep évaluation reste enregistrée).',
      inputSchema: obj({ id: { type: 'string', description: 'deep évaluation (id ou nom) ; avec detach : id ou nom du FX accepté aussi' }, detach: { type: 'boolean' } }, ['id']),
      handler: async (a) => {
        if (a.detach) {
          const l = fxs.get(), d = deepStore.get().find((x) => x.id === a.id || x.name === a.id), f = l.find((x) => (d && x.id === d.fxId) || x.id === a.id || x.name === a.id) || fail('FX introuvable.');
          if (!f.deepRef) return { fx: f.name, detached: false, note: 'Ce FX n\'a pas de deep évaluation de référence.' };
          const old = f.deepRef.name; delete f.deepRef; fxs.set(l); return { fx: f.name, detached: old };
        }
        const d = getDeep(a.id), prev = (fxs.get().find((x) => x.id === d.fxId) || {}).deepRef;
        attachDeep(d);
        return { fx: d.fxName, attached: d.name, replaced: prev && prev.id !== d.id ? prev.name : undefined };
      },
    },
    {
      name: 'deep_eval_delete', description: 'Supprime une deep évaluation enregistrée (🗑 dans la page) ; sa référence est aussi retirée du FX. Demander à l\'utilisateur avant.',
      inputSchema: obj({ id: { type: 'string', description: 'id ou nom' } }, ['id']),
      handler: async (a) => {
        const d = getDeep(a.id);
        deepStore.set(deepStore.get().filter((x) => x.id !== d.id));
        const l = fxs.get(); let detached = null;
        l.forEach((x) => { if (x.deepRef && x.deepRef.id === d.id) { delete x.deepRef; detached = x.name; } });
        if (detached) fxs.set(l);
        return { deleted: d.name, detachedFromFx: detached || undefined };
      },
    },
    {
      name: 'batches_by_era',
      description: '« 📅 Analyse temporelle › Les batchs dans le temps » : pour chaque batch d\'une stratégie (et d\'une paire / source de données), le résultat médian, la part gagnante et le nombre de simulations dans chaque époque ; et les époques où tous les batchs gagnent, ou perdent.',
      inputSchema: obj({ strategy: { type: 'string', description: 'nom de la stratégie (défaut : tous les batchs)' }, pair: { type: 'string' }, data: { type: 'string', description: 'source de données (texte contenu dans le libellé, ex. MT5, BCE, simulées)' } }),
      handler: async (a) => {
        const eras = ADV.normEras(erasNow()), inEra = (e, er) => { const m = ADV.midDate(e); return m >= er.fromD && m <= er.toD; };
        const B = batches.get().map((b) => ({ b: b, L: b.entries.filter((e) => (!a.strategy || e.name === a.strategy) && (!a.pair || e.pair === a.pair) && (!a.data || String(e.data || '').toLowerCase().includes(String(a.data).toLowerCase()))) })).filter((x) => x.L.length);
        const cell = (L) => (L.length ? { n: L.length, medianReturnPct: r2(median(L.map((e) => e.returnPct))), winRatePct: r2((L.filter((e) => e.returnPct > 0).length / L.length) * 100) } : null);
        const rows = B.map((x) => ({ id: x.b.id, name: x.b.name, overall: cell(x.L), byEra: Object.fromEntries(eras.map((er) => [er.label, cell(x.L.filter((e) => inEra(e, er)))]).filter((kv) => kv[1])) }));
        const verdict = eras.map((er) => { const r = rows.map((x) => x.byEra[er.label]).filter(Boolean); return { era: er.label, batches: r.length, winning: r.filter((c) => c.medianReturnPct > 0).length }; }).filter((v) => v.batches >= 2);
        return { eras: eras.map((e) => e.label), batches: rows, allWin: verdict.filter((v) => v.winning === v.batches).map((v) => v.era), allLose: verdict.filter((v) => v.winning === 0).map((v) => v.era) };
      },
    },
    {
      name: 'resimulate_batch',
      description: '« 🔄 Resimuler » : relance les simulations d\'un batch (mêmes dates) avec une stratégie mise à jour (défaut : la stratégie enregistrée du même nom, ex. après une amélioration ajoutée) et compare avant / après. replace=false (défaut) : nouveau batch, l\'ancien reste (= « Revenir aux résultats d\'avant » possible à tout moment). replace=true (= « Garder ») : le batch est mis à jour, sa version d\'avant est gardée pour restore_batch.',
      inputSchema: obj({ id: { type: 'string' }, strategy: strategyArg, replace: { type: 'boolean' }, indexes: idx }, ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), L = pickEntries(b, a.indexes), e0 = L[0];
        const st = a.strategy ? resolveStrategy(a.strategy) : (() => { const s = store.strategies().find((x) => x.name === e0.name); return s ? resolveStrategy(s) : fail('Aucune stratégie enregistrée « ' + e0.name + ' » : indiquez strategy.'); })();
        const same = L.filter((e) => e.strategy && verSig(e.strategy) === verSig(st)).length;
        const r = await runBatch({ strategy: st, market: marketOfEntry(e0), periods: L.map((e) => ({ from: e.from, to: e.to })), name: b.name + ' · resimulé' });
        const nb = getBatch(r.batch.id), cmp = compareBatches([Object.assign({}, b, { entries: L }), nb]);
        const out = { strategy: st.name, alreadySameRules: same + ' / ' + L.length, before: batchHead(Object.assign({}, b, { entries: L })).stats, after: r.batch.stats, headToHead: cmp.headToHead[0] || null };
        if (a.replace) {
          const l = batches.get(), x = l.find((y) => y.id === b.id), keys = new Map(nb.entries.map((e) => [e.from + '|' + e.to, e]));
          x.previous = { at: new Date().toISOString(), entries: x.entries };
          x.entries = x.entries.map((e) => { const n = keys.get(e.from + '|' + e.to); return n ? Object.assign({}, n, { key: e.key, at: e.at }) : e; });
          batches.set(l.filter((y) => y.id !== nb.id));
          out.replaced = true; out.batch = batchHead(x); out.hint = 'restore_batch pour revenir aux résultats d\'avant.';
        } else { out.newBatch = r.batch; out.hint = 'Pour garder : resimulate_batch avec replace=true ; sinon rien à faire (l\'ancien batch est intact). Pour retirer l\'amélioration de la stratégie : strategy_versions puis revert_strategy.'; }
        return out;
      },
    },
    {
      name: 'adjust_batch',
      description: '« 🎯 Ajuster » : relance les simulations d\'un batch qui n\'ont pas été faites sur la source de référence (serveur MT5 du compte réel, défaut « FxPro-MT5 » ; MT5 connecté en lecture seule avec le mot de passe investisseur), mêmes dates et réglages. Chaque simulation garde son ancien résultat (adjusted) ; la version d\'avant du batch est gardée (restore_batch). Renvoie avant / après et les FX concernés (dégradés ou non). Les démos et les autres courtiers n\'ont pas les mêmes mèches au changement de jour : un FX doit être jugé sur la source de référence.',
      inputSchema: obj({ id: { type: 'string' }, server: { type: 'string', description: 'serveur de référence (défaut FxPro-MT5)' }, indexes: idx, all: { type: 'boolean', description: 'relancer aussi celles déjà sur la référence' } }, ['id']),
      handler: async (a) => {
        const ref = a.server || 'FxPro-MT5', b = getBatch(a.id), L = pickEntries(b, a.indexes).filter((e) => a.all || serverOfE(e) !== ref);
        if (!L.length) return { batch: b.name, message: 'Toutes ces simulations sont déjà sur « ' + ref + ' ».' };
        const out = new Map(), failed = [];
        for (const e of L) {
          const m = Object.assign(marketOfEntry(e), { source: 'broker' });
          if (!m.timeframe) m.timeframe = 'D1';
          m.symbol = undefined; // nom du symbole chez le courtier connecté
          const h = await history(m);
          if (h.broker.account.server !== ref) fail('MT5 est connecté au serveur « ' + h.broker.account.server + ' », pas à « ' + ref + ' » : connectez MT5 au compte réel (mot de passe investisseur), puis relancez.');
          const strat = resolveStrategy(Object.assign({}, e.strategy, { name: e.name || (e.strategy || {}).name })), sim = simulate(h, strat, m, e.from, e.to);
          if (!sim) { failed.push(e.from + ' → ' + e.to); continue; }
          const n = entryOf(strat, m, h, sim);
          out.set(e.key, Object.assign(n, { key: e.key, at: e.at, adjusted: e.adjusted || { at: new Date().toISOString(), server: serverOfE(e) || e.data, returnPct: e.returnPct, maxDrawdownPct: e.maxDrawdownPct, trades: e.trades } }));
        }
        const l = batches.get(), x = l.find((y) => y.id === b.id);
        x.previous = { at: new Date().toISOString(), entries: x.entries };
        x.entries = x.entries.map((e) => out.get(e.key) || e); x.adjustedAt = new Date().toISOString();
        batches.set(l);
        const ev = store.evaluations(); let touched = false;
        ev.forEach((e, i) => { if (out.has(e.key)) { ev[i] = out.get(e.key); touched = true; } });
        if (touched) store.setEvaluations(ev);
        const B = L.filter((e) => out.has(e.key)), bef = B.map((e) => e.returnPct), aft = B.map((e) => out.get(e.key).returnPct);
        const fxImpact = fxs.get().filter((f) => (f.keys || []).some((k) => out.has(k))).map((f) => {
          const all = x.entries.filter((e) => (f.keys || []).includes(e.key)), ab = all.map((e) => (e.adjusted ? e.adjusted.returnPct : e.returnPct)), aa = all.map((e) => e.returnPct);
          const r = { id: f.id, name: f.name, published: !!f.publicPlan, simulations: all.length, medianBefore: r2(median(ab)), medianAfter: r2(median(aa)), winsBefore: ab.filter((v) => v > 0).length, winsAfter: aa.filter((v) => v > 0).length };
          r.degraded = r.medianAfter < r.medianBefore - Math.max(1, Math.abs(r.medianBefore) * 0.2) || r.winsAfter < r.winsBefore - Math.max(1, all.length * 0.1);
          return r;
        });
        if (fxImpact.length) { const fl = fxs.get(); for (const r of fxImpact) { const f = fl.find((y) => y.id === r.id); if (f) f.adjust = { at: new Date().toISOString(), server: ref, before: { med: r.medianBefore, wins: r.winsBefore }, after: { med: r.medianAfter, wins: r.winsAfter }, worse: r.degraded }; } fxs.set(fl); }
        return { batch: x.name, server: ref, adjusted: out.size, failed, medianBefore: r2(median(bef)), medianAfter: r2(median(aft)), winsBefore: bef.filter((v) => v > 0).length, winsAfter: aft.filter((v) => v > 0).length,
          signChanged: B.filter((e) => Math.sign(e.returnPct) !== Math.sign(out.get(e.key).returnPct)).length, fx: fxImpact,
          hint: 'restore_batch pour revenir aux résultats d\'avant. FX dégradés : à refaire (build_fx sur ce batch) ou à recontrôler (fx_tracker) ; ne rien retirer sans l\'accord de l\'utilisateur.' };
      },
    },
    {
      name: 'transcribe_audio',
      description: 'Transcrit un message vocal en texte, sur ce PC (Whisper local, rien n\'est envoyé sur Internet) : fichier audio téléchargé d\'un message Telegram (.oga/.ogg), ou .mp3, .m4a, .wav… À utiliser dès qu\'un message contient un vocal ou un audio : le télécharger (outil de pièce jointe du canal Telegram), le transcrire ici, puis répondre à ce qui a été dit (en texte) en citant brièvement ce que vous avez compris.',
      inputSchema: obj({ path: { type: 'string', description: 'chemin du fichier audio' }, language: { type: 'string', description: 'langue (défaut fr ; « auto » pour la détecter)' }, model: { type: 'string', description: 'modèle Whisper : tiny, base, small (défaut), medium' } }, ['path']),
      handler: async (a) => {
        const { execFile } = require('child_process'), path = require('path'), fs = require('fs');
        if (!fs.existsSync(a.path)) fail('Fichier audio introuvable : ' + a.path);
        const script = path.join(__dirname, 'transcrire.py');
        const pys = [process.env.FOREXIA_PYTHON, process.platform === 'win32' ? 'python' : 'python3', process.platform === 'win32' ? 'py' : 'python'].filter(Boolean);
        let last = null;
        for (const py of pys) {
          const r = await new Promise((res) => execFile(py, [script, a.path, a.language || 'fr', a.model || ''], { timeout: 15 * 60 * 1000, maxBuffer: 4 << 20, windowsHide: true },
            (err, out, errOut) => res({ err, out: String(out || ''), errOut: String(errOut || '') })));
          if (r.err && (r.err.code === 'ENOENT' || /not found|n'est pas reconnu/i.test(r.errOut))) { last = 'Python introuvable (' + py + ')'; continue; }
          const line = r.out.trim().split(/\r?\n/).pop() || '';
          let j = null; try { j = JSON.parse(line); } catch (e) { /* sortie inattendue */ }
          if (!j) fail('Transcription impossible : ' + (r.errOut || r.out || (r.err && r.err.message) || 'pas de réponse').slice(0, 400));
          if (j.error) fail(j.error);
          return j;
        }
        fail(last + ' : installez Python (python.org) puis : python -m pip install faster-whisper');
      },
    },
    {
      name: 'robust_adjust',
      description: '« 🧪 Ajuster avec la robustesse » (comme la page) : mesure la robustesse d\'un batch (robustness) ; sous le seuil des ⚙ Paramètres (70 % par défaut), neutralise la mèche de minuit dans la stratégie (rolloverNeutral = 1, enregistrée : nouvelle version), resimule le batch (resimulate_batch, nouveau batch, l\'ancien reste) puis mesure à nouveau : avant → après.',
      inputSchema: obj({ id: { type: 'string', description: 'batch' }, indexes: idx }, ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), min = robMin();
        const before = await callTool('robustness', { id: b.id, indexes: a.indexes });
        if (before.score != null && before.score >= min) return { batch: b.name, minRobust: min, before: before.score, adjusted: false, note: 'Déjà au seuil : rien à ajuster.' };
        const e0 = pickEntries(b, a.indexes)[0], saved = store.strategies().find((x) => x.name === e0.name);
        const st = resolveStrategy(saved || e0.strategy);
        if (Number(st.rolloverNeutral) > 0) return { batch: b.name, minRobust: min, before: before.score, adjusted: false, fragile: before.fragile, note: 'Mèche de minuit déjà neutralisée : le remède automatique ne suffit pas. Piste : une règle sur les hauts / bas (ADX, ATR, Stochastique…) au seuil trop serré.' };
        const up = await callTool('modify_strategy', { strategy: strategyView(Object.assign({}, st, { name: e0.name })), set: { rolloverNeutral: 1 }, save: true });
        const rs = await callTool('resimulate_batch', { id: b.id, indexes: a.indexes, strategy: up.strategy });
        const nb = rs.newBatch || rs.batch || null, nid = nb && nb.id;
        const after = nid ? await callTool('robustness', { id: nid }) : null;
        return { batch: b.name, minRobust: min, blocking: robBlock(), before: before.score, after: after ? after.score : null, reachesThreshold: !!(after && after.score >= min), newBatch: nb, results: { before: rs.before, after: rs.after },
          fragileAfter: after ? after.fragile : null, note: 'Nouvelle version de « ' + e0.name + ' » : mèche de minuit neutralisée. L\'ancien batch reste (comparer, ou restore_batch / revert_strategy pour revenir).' };
      },
    },
    {
      name: 'invert_strategy',
      description: '« 🔄 Inverser » (comme la page) : miroir exact d\'une stratégie, enregistré comme nouvelle version du même nom : achats ↔ ventes (entrées et sorties échangées), stop-loss ↔ objectif ; stop suiveur et seuil de rentabilité retirés (ils ne se retournent pas). Avec id (batch) : resimule ses simulations (mêmes dates) avec la version inversée et compare avant / après (replace=false par défaut : nouveau batch, l\'ancien reste ; revert_strategy pour revenir). Utile quand presque toutes les simulations perdent : si l\'inverse perd aussi, les pertes viennent des coûts (spread, swaps, payés dans les deux sens) ou de la perte max du compte, pas du sens des signaux.',
      inputSchema: obj({ id: { type: 'string', description: 'batch à resimuler avec la version inversée (facultatif)' }, strategy: strategyArg, indexes: idx, replace: { type: 'boolean' } }, []),
      handler: async (a) => {
        let st, b = null, L = null;
        if (a.id) { b = getBatch(a.id); L = pickEntries(b, a.indexes); }
        if (a.strategy) st = resolveStrategy(a.strategy);
        else if (L) { const e0 = L[0], saved = store.strategies().find((x) => x.name === e0.name); st = resolveStrategy(saved || Object.assign({}, e0.strategy, { name: e0.name })); }
        else fail('Indiquez strategy ou id (batch).');
        if (!st.longEntry && !st.shortEntry) fail('Stratégie sans règle d\'entrée.');
        const r = E.invert(st), inv = Object.assign(r.strat, { name: st.name });
        inv.frenchText = F.french.toFrench(inv) || '';
        const view = strategyView(inv);
        await callTool('save_strategy', { strategy: view });
        logVersion(inv, 'Inversée (achats ↔ ventes, stop ↔ objectif)');
        const out = { strategy: view, notes: r.notes, note: 'Nouvelle version de « ' + st.name + ' » : miroir exact (mêmes moments, sens opposé). revert_strategy pour revenir à la version d\'avant.' };
        if (!b) return out;
        const winsB = L.filter((e) => e.returnPct > 0).length, capped = L.filter((e) => e.returnPct <= -49.5).length;
        const rs = await callTool('resimulate_batch', { id: b.id, indexes: a.indexes, strategy: view, replace: !!a.replace });
        const nb = rs.newBatch || null, after = nb ? getBatch(nb.id).entries : getBatch(b.id).entries.filter((e) => L.some((x) => x.key === e.key));
        const winsA = after.filter((e) => e.returnPct > 0).length;
        return Object.assign(out, { batch: b.name, newBatch: nb, results: { before: rs.before, after: rs.after }, winners: { before: winsB, after: winsA, of: after.length },
          diagnosis: winsA >= after.length / 2 ? 'L\'inverse gagne dans la plupart des simulations : le sens des signaux était à contre-courant.' : 'L\'inverse perd aussi : les pertes viennent surtout des coûts (spread, swaps) ou de la perte max du compte' + (capped ? ' (' + capped + ' simulation(s) de l\'original arrêtée(s) à −50 %)' : '') + ', pas du sens des signaux.' });
      },
    },
    {
      name: 'requalify_fx',
      description: '« 🎯 Requalifier » un FX : retrouve ses simulations (son batch ou ses clés), refait sur la source de référence (serveur du compte réel, défaut FxPro-MT5, MT5 en lecture seule) celles faites ailleurs (adjust_batch), teste leur robustesse aux mèches de minuit (robustness), puis recalcule le FX avec sa mécanique de retrait. Le FX garde son id, son nom, sa mise en avant et son suiveur ; avant / après dans requal. Tout seul, de bout en bout : récupère d\'abord le FX dans la page s\'il n\'est pas chez l\'agent (forexia_sync pull), puis après le calcul lance le suiveur (fx_tracker, track=false pour ne pas le faire) et renvoie le FX à la page (forexia_sync push, sync=false pour ne pas le faire). Un FX publié n\'est pas renvoyé au client (l\'utilisateur republie depuis la page, « ⭐ »).',
      inputSchema: obj({ id: { type: 'string' }, server: { type: 'string', description: 'serveur de référence (défaut FxPro-MT5)' }, track: { type: 'boolean', description: 'lancer le suiveur après (défaut oui)' }, sync: { type: 'boolean', description: 'renvoyer le FX à la page après (défaut oui)' } }, ['id']),
      handler: async (a) => {
        const ref = a.server || 'FxPro-MT5';
        if (!fxs.get().some((x) => x.id === a.id || x.name === a.id)) { try { await callTool('forexia_sync', { direction: 'pull' }); } catch (e) { /* passerelle absente : getFx dira que le FX est introuvable */ } }
        const fx0 = getFx(a.id);
        if (!fx0.strategy || !fx0.strategy.data) fail('Ce FX n\'a pas gardé sa stratégie.');
        let b = fx0.batch && batches.get().find((x) => x.id === fx0.batch);
        if (!b) {
          const pool = new Map(store.evaluations().concat(batches.get().flatMap((x) => x.entries)).map((e) => [e.key, e])), L = (fx0.keys || []).map((k) => pool.get(k)).filter(Boolean);
          if (L.length < 3) fail('Simulations de ce FX introuvables (ni batch ni clés) : « Voir les simulations » dans la page, puis requalifier.');
          b = { id: 'b' + Date.now().toString(36), name: '💼 ' + fx0.name, at: new Date().toISOString(), entries: L.map((e) => Object.assign({}, e)) };
          batches.set(batches.get().concat(b));
        }
        const keys = new Set(fx0.keys && fx0.keys.length ? fx0.keys : b.entries.map((e) => e.key)), idxs = b.entries.map((e, i) => (keys.has(e.key) ? i : -1)).filter((i) => i >= 0);
        const adj = await callTool('adjust_batch', { id: b.id, server: ref, indexes: idxs });
        const rob = await callTool('robustness', { id: b.id, indexes: idxs.slice(-40) });
        const L = getBatch(b.id).entries.filter((e) => keys.has(e.key));
        const w0 = fx0.income && fx0.income.w, w = !w0 || w0.on === false || w0.mode === 'none' || w0.type === 'none' ? null : w0;
        let R = await wdRows(L, w);
        if (!w) { const byE = new Map(L.map((e) => [e.key, e])); R = R.map((r) => FC.fxRowFromRecord(r, byE.get(r.key))); }
        if (R.length < 3) fail('Moins de 3 simulations relancées.');
        const e0 = L[0], sum = (f) => { let conf = null; try { conf = FC.fxConfidence(f).score; } catch (e) { /* ignoré */ } return { conf, win: r2(f.winRate), med: f.scenarios ? r2(f.scenarios.med) : null, risk: f.riskNote }; };
        const nfx = FC.fxFromRows(R, { name: fx0.strategy.name, strategy: fx0.strategy.data, config: e0.config, pair: fx0.strategy.pair || e0.pair, leverage: fx0.strategy.leverage || e0.leverage, dataLabel: e0.data, synthetic: false,
          mech: { name: (fx0.income && fx0.income.name) || 'Sans retrait', w: w || { on: false, mode: 'periodic', type: 'none', value: 0 } }, other: { name: (fx0.income && fx0.income.other) || '—' }, trials: fx0.trials, eras: eraStore.get().length ? eraStore.get() : undefined, keys: R.map((r) => r.key) });
        if (!w) nfx.income = Object.assign(nfx.income, { desc: 'pas de retrait partiel durant la période de trading', perMonthPct: 0, fixedPct: null });
        for (const k of ['id', 'name', 'createdAt', 'by', 'archived', 'publicPlan', 'publishOpt', 'tracker', 'deepRef', 'editedAt', 'trials']) if (fx0[k] !== undefined) nfx[k] = fx0[k];
        nfx.batch = b.id;
        const now = new Date().toISOString(), lvl = { robuste: 'ok', 'moyennement robuste': 'watch', fragile: 'ko' }[rob.verdict] || 'none';
        nfx.requal = { at: now, server: ref, n: L.length, adjusted: adj.adjusted || 0, failed: (adj.failed || []).length, before: sum(fx0), after: sum(nfx), robust: { score: rob.score, level: lvl, n: rob.simulations, flips: rob.signFlips, medWorst: rob.medianWorstPct } };
        nfx.adjust = { at: now, server: ref };
        const l = fxs.get(), i = l.findIndex((x) => x.id === fx0.id); l[i] = nfx; fxs.set(l);
        let tracker = null, synced = null;
        if (a.track !== false) { try { const t = await callTool('fx_tracker', { ids: [nfx.id] }); tracker = (t && (t.results || t.fx || t)) || null; } catch (e) { tracker = { error: e.message || String(e) }; } }
        if (a.sync !== false) { try { await callTool('forexia_sync', { direction: 'push' }); synced = true; } catch (e) { synced = 'non envoyé : ' + (e.message || String(e)); } }
        const minR = robMin(), robOk = rob.score == null || rob.score >= minR;
        return { fx: nfx.name, id: nfx.id, server: ref, adjusted: adj.adjusted || 0, before: nfx.requal.before, after: nfx.requal.after, robustness: { score: rob.score, verdict: rob.verdict, minRobust: minR, blocking: robBlock(), signFlips: rob.signFlips, fragile: rob.fragile.slice(0, 5) },
          tracker: tracker, syncedToPage: synced, published: !!fx0.publicPlan,
          hint: (robOk ? '' : 'Robustesse sous le seuil (' + minR + ' %) : robust_adjust sur le batch ' + b.id + ', puis requalifier à nouveau. ') + (fx0.publicPlan ? 'FX publié : sa fiche client garde les anciens chiffres tant que l\'utilisateur ne republie pas (« ⭐ » dans la page).' : '') };
      },
    },
    {
      name: 'robustness',
      description: '« 🧪 Robustesse » : rejoue les simulations d\'un batch avec des mèches différentes sur les bougies de minuit (rollover du courtier, jusqu\'à maxPips), comme entre un compte démo et un compte réel. Une simulation « tient » si son résultat ne change pas de signe et ne bouge pas de plus de 25 % (2 points au moins). score = part des simulations qui tiennent (robuste au-dessus du seuil des ⚙ Paramètres, 70 % par défaut : minRobust). À faire avant un FX, surtout avec des règles sur les hauts / bas (ADX, ATR, Stochastique…).',
      inputSchema: obj({ id: { type: 'string' }, indexes: idx, runs: { type: 'number', description: 'variantes par simulation (défaut 6)' }, maxPips: { type: 'number', description: 'mèche ajoutée au plus (défaut 8)' }, max: { type: 'number', description: 'simulations testées au plus (défaut 40)' } }, ['id']),
      handler: async (a) => {
        const b = getBatch(a.id), L = pickEntries(b, a.indexes).slice(-(Number(a.max) || 40)), runs = Math.max(2, Math.min(20, Number(a.runs) || 6)), maxPips = a.maxPips != null ? Number(a.maxPips) : 8;
        const rows = [];
        for (let k = 0; k < L.length; k++) {
          const c = await reload(L[k]); if (!c) continue;
          const se = c.sim.settings, pip = se.pipSize || (se.broker && se.broker.spec ? F.broker.pipOf(se.broker.spec) : F.backtest.pipSizeFor(se.pair || ''));
          const run = (bars) => { try { return (c.h.broker ? F.broker.runBrokerBacktest(bars, c.strat, se, c.h.broker) : F.backtest.runBacktest(bars, c.strat, se)).stats.returnPct; } catch (e) { return NaN; } };
          const base = run(c.sim.bars), variants = [];
          for (let j = 1; j <= runs; j++) variants.push(run(F.broker.perturbRollover(c.sim.bars, { pip, maxPips, seed: j * 7919 + k })));
          rows.push({ index: b.entries.indexOf(L[k]), from: L[k].from, to: L[k].to, base, variants });
        }
        const v = F.broker.robustVerdict(rows, robMin());
        return { batch: b.name, simulations: v.n, score: v.score, minRobust: robMin(), blocking: robBlock(), verdict: { ok: 'robuste', watch: 'moyennement robuste', ko: 'fragile', none: 'pas de résultat' }[v.level], runs, maxPips,
          medianReturnPct: r2(v.medBase), medianWorstPct: r2(v.medWorst), medianSpreadPts: r2(v.medSpread), winsBase: v.winsBase, winsWorst: v.winsWorst, signFlips: v.flips,
          fragile: v.rows.filter((r) => r.fragile).sort((x, y) => y.spread - x.spread).slice(0, 15).map((r) => ({ index: r.index, from: r.from, to: r.to, returnPct: r2(r.base), minPct: r2(r.lo), maxPct: r2(r.hi), signFlip: r.flip })) };
      },
    },
    {
      name: 'restore_batch', description: 'Remet un batch tel qu\'il était avant le dernier resimulate_batch replace=true (« Revenir aux résultats d\'avant »).',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      handler: async (a) => {
        const l = batches.get(), b = l.find((x) => x.id === a.id || x.name === a.id) || fail('Batch introuvable.');
        if (!b.previous) fail('Ce batch n\'a pas de version d\'avant.');
        b.entries = b.previous.entries; delete b.previous; batches.set(l);
        return { restored: batchHead(b) };
      },
    },
    {
      name: 'strategy_versions',
      description: '« 🧬 Versions » : les ajouts et ajustements successifs d\'une stratégie (journal des versions de la page et de l\'agent, simulations, copies dans les batchs), avec pour chaque version ce qui a été ajouté (+), retiré (−) ou réglé (~), la note, et les simulations faites avec (médiane, part gagnante).',
      inputSchema: obj({ name: { type: 'string' } }, ['name']),
      handler: async (a) => strategyVersions(a.name).map((v) => ({ version: v.n, date: v.first, current: v.current, notes: v.notes, changes: v.diff.map((d) => d.t + ' ' + d.txt), simulations: v.entries.length,
        medianReturnPct: v.entries.length ? r2(median(v.entries.map((e) => e.returnPct))) : null, winRatePct: v.entries.length ? r2((v.entries.filter((e) => e.returnPct > 0).length / v.entries.length) * 100) : null, rules: strategyView(Object.assign({ name: a.name }, v.strat)) })).reverse(),
    },
    {
      name: 'revert_strategy',
      description: '« ↩ Revenir à cette version » : la stratégie enregistrée reprend les règles d\'une version (numéro de strategy_versions). Puis resimulate_batch pour la retester.',
      inputSchema: obj({ name: { type: 'string' }, version: { type: 'number' } }, ['name', 'version']),
      handler: async (a) => {
        const v = strategyVersions(a.name).find((x) => x.n === a.version) || fail('Version inconnue (strategy_versions).');
        await callTool('save_strategy', { strategy: Object.assign(strategyView(Object.assign({}, v.strat, { name: a.name }))), notes: 'Retour à la version ' + v.n });
        logVersion(Object.assign({}, v.strat, { name: a.name }), 'Retour à la version ' + v.n);
        return { name: a.name, version: v.n, rules: strategyView(Object.assign({ name: a.name }, v.strat)), hint: 'resimulate_batch pour la retester sur un batch.' };
      },
    },
    // ------------------------------------------------------------ carnet de déductions
    {
      name: 'note_add', description: 'Carnet de l\'agent : note une déduction (ce qui marche, ce qui ne marche pas, sur quelle base) pour s\'en servir dans les itérations suivantes.',
      inputSchema: obj({ text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, refs: { type: 'array', items: { type: 'string' }, description: 'ids de batchs / FX' } }, ['text']),
      handler: async (a) => { const l = notes.get(), n = { id: uid('n'), at: new Date().toISOString(), text: a.text, tags: a.tags || [], refs: a.refs || [] }; l.push(n); notes.set(l.slice(-2000)); return n; },
    },
    {
      name: 'note_list', description: 'Relit le carnet de déductions (filtre par mot ou étiquette).', inputSchema: obj({ query: { type: 'string' }, tag: { type: 'string' }, last: { type: 'number' } }),
      handler: async (a) => notes.get().filter((n) => (!a.tag || n.tags.includes(a.tag)) && (!a.query || n.text.toLowerCase().includes(String(a.query).toLowerCase()))).slice(-(a.last || 50)),
    },
    // ------------------------------------------------------------ notes de l'utilisateur (bouton « 📝 Notes »)
    {
      name: 'strategy_notes', description: 'Notes de l\'utilisateur sur ses stratégies (bouton « 📝 Notes » de l\'Évaluation dans la page) : ses observations, essais et décisions. À LIRE avant de travailler une stratégie : elles disent ce qu\'il a déjà vu ou essayé. Sans strategy : liste des stratégies qui ont des notes.',
      inputSchema: obj({ strategy: { type: 'string', description: 'nom de la stratégie (défaut : toutes)' }, query: { type: 'string', description: 'mot à chercher' } }),
      handler: async (a) => {
        const o = stratNotes.get() || {}, q = a.query ? String(a.query).toLowerCase() : '';
        const pick = (L) => (L || []).filter((n) => n && n.text && (!q || n.text.toLowerCase().includes(q))).sort((x, y) => String(y.at).localeCompare(String(x.at))).map((n) => ({ date: String(n.at).slice(0, 16).replace('T', ' '), text: n.text, by: n.by || 'utilisateur' }));
        if (a.strategy) { const k = Object.keys(o).find((x) => x === a.strategy) || Object.keys(o).find((x) => x.toLowerCase() === String(a.strategy).toLowerCase()); return { strategy: k || a.strategy, notes: pick(k ? o[k] : []) }; }
        return { strategies: Object.keys(o).map((k) => ({ strategy: k, count: pick(o[k]).length, last: pick(o[k])[0] || null })).filter((x) => x.count) };
      },
    },
    {
      name: 'strategy_note_add', description: 'Ajoute une note (signée « agent ») dans les notes d\'une stratégie, visibles par l\'utilisateur dans la page (📝 Notes). Pour une conclusion utile à l\'utilisateur (ex. « vivante jusqu\'en 2023, arrêt conseillé en 2024 ; filtre ADX testé : … »). Le carnet interne de l\'agent reste note_add.',
      inputSchema: obj({ strategy: { type: 'string' }, text: { type: 'string' } }, ['strategy', 'text']),
      handler: async (a) => {
        const o = Object.assign({}, stratNotes.get() || {}), n = { id: uid('n'), at: new Date().toISOString(), text: String(a.text).slice(0, 5000), by: 'agent', pending: true };
        o[a.strategy] = (o[a.strategy] || []).concat([n]); stratNotes.set(o);
        return { added: true, strategy: a.strategy, note: { date: n.at.slice(0, 16).replace('T', ' '), text: n.text } };
      },
    },
    // ------------------------------------------------------------ page Forexia
    {
      name: 'forexia_sync',
      description: 'Échange avec la page Forexia via la base de la passerelle MT5 (FOREXIA_BRIDGE_TOKEN) : pull = récupère les stratégies, FX, batchs, époques, mécaniques de retrait et événements de l\'utilisateur ; push = y envoie ceux de l\'agent (ils apparaissent dans la page) ; both (défaut) = les deux, en réunissant les listes.',
      inputSchema: obj({ direction: { type: 'string', enum: ['pull', 'push', 'both'] } }),
      handler: async (a) => {
        const dir = a.direction || 'both', r = await bridge('POST', '/db/kv/list', {});
        if (r.ok === false) fail(r.message || 'Base de la passerelle indisponible (version 1.6 requise).');
        const remote = new Map((r.items || []).map((x) => [x.key, x])), out = {};
        const tomb = remote.get('forexia.syncTomb'), rTomb = (tomb && Array.isArray(tomb.data) ? tomb.data : []), lTomb = readJson('syncTomb.json', []);
        const allTomb = [...new Map(rTomb.concat(lTomb).map((x) => [x.id, x])).values()].slice(-5000);
        deadIds = new Set(allTomb.map((x) => x.id));
        writeJson('syncTomb.json', allTomb);
        if (dir !== 'pull' && allTomb.length !== rTomb.length) await bridge('POST', '/db/kv/put', { key: 'forexia.syncTomb', data: allTomb, updatedAt: new Date().toISOString() });
        syncing = true;
        try {
        for (const [k, st] of Object.entries(SYNC)) {
          const rv = remote.get(k), rd = rv ? rv.data : null, local = st.get(); curKey = k;
          let merged;
          if (k === 'forexia.events') merged = { items: union(rd && rd.items, local.items), edits: Object.assign({}, rd && rd.edits, local.edits), scanned: Object.assign({}, rd && rd.scanned, local.scanned) };
          else if (k === 'forexia.stratNotes') {
            // la page prime (elle seule supprime ou modifie) ; les notes ajoutées par l'agent et pas encore envoyées s'y ajoutent
            const base = rd && typeof rd === 'object' && !Array.isArray(rd) ? JSON.parse(JSON.stringify(rd)) : {}, mine = local && typeof local === 'object' ? local : {};
            for (const [name, L] of Object.entries(mine)) for (const n of L || []) if (n && n.pending) { const have = base[name] || (base[name] = []); if (!have.some((x) => x.id === n.id)) have.push(dir === 'pull' ? n : Object.assign({}, n, { pending: undefined })); }
            merged = dir === 'pull' || !rd ? (rd ? base : mine) : base;
            if (dir !== 'pull') for (const L of Object.values(merged)) (L || []).forEach((n) => { delete n.pending; });
          }
          else if (k === 'forexia.settings') merged = rd && typeof rd === 'object' && !Array.isArray(rd) && (!local || !local.updatedAt || (rd.updatedAt || '') >= local.updatedAt) ? rd : local || {}; // réglages de la page
          else if (k === 'forexia.agentGuide') merged = rd && (dir !== 'push' || !local.updatedAt || (rd.updatedAt || '') >= local.updatedAt) ? rd : local; // le choix fait dans la page prime
          else merged = union(dir === 'push' ? [] : rd, local);
          if (k === 'forexia.eras' && dir !== 'push' && Array.isArray(rd) && rd.length) merged = rd; // les époques de l'utilisateur priment
          if (dir !== 'push') st.set(merged);
          if (dir !== 'pull') {
            const send = dir === 'push' && Array.isArray(merged) && Array.isArray(rd) ? union(rd, merged) : merged;
            if (JSON.stringify(send) !== JSON.stringify(rd)) { const p = await bridge('POST', '/db/kv/put', { key: k, data: send, updatedAt: new Date().toISOString() }); if (p.ok === false) (out.refused = out.refused || {})[k.replace('forexia.', '')] = p.message || 'écriture refusée'; }
          }
          out[k.replace('forexia.', '')] = k === 'forexia.settings' ? { robustMin: robMin(), robustBlock: robBlock() } : k === 'forexia.agentGuide' ? (merged.active || 'free') : k === 'forexia.stratNotes' ? Object.values(merged || {}).reduce((t, L) => t + (L || []).length, 0) : Array.isArray(merged) ? merged.length : (merged.items || []).length;
        }
        // stratégies (table « strategies » de la base) : la plus récente l'emporte, nom par nom
        const rs = await bridge('POST', '/db/strategies/list', {}), remoteS = new Map(((rs && rs.items) || []).map((x) => [x.name, x])), localS = store.strategies();
        let pulled = 0, pushed = 0;
        if (dir !== 'push') for (const [name, x] of remoteS) { const i = localS.findIndex((y) => y.name === name); if (i < 0 || (x.data.savedAt || x.updatedAt || '') > (localS[i].savedAt || '')) { const d = Object.assign({}, x.data); if (i < 0) localS.push(d); else localS[i] = d; pulled++; } }
        if (dir !== 'push') store.setStrategies(localS);
        if (dir !== 'pull') for (const l of localS) { const r = remoteS.get(l.name); if (!r || (l.savedAt || '') > (r.data.savedAt || r.updatedAt || '')) { const d = Object.assign({}, l, { savedAt: l.savedAt || new Date().toISOString() }); if (d.config && !d.config.withdraw) delete d.config; await bridge('POST', '/db/strategies/put', { name: d.name, data: d, updatedAt: d.savedAt }); pushed++; } }
        out.strategies = { pulled: pulled, pushed: pushed, total: localS.length };
        } finally { syncing = false; }
        if (dir !== 'pull') dirty = false;
        const refused = out.refused; delete out.refused;
        return { direction: dir, counts: out, refused: refused, refusedHint: refused ? 'Les autres données sont bien envoyées. « trop volumineuse » : mettre à jour la passerelle (git pull, puis la relancer).' : undefined, note: 'La page reprend ces données à sa prochaine connexion à la passerelle (ou en rechargeant la page).' };
      },
    },
  ];
  for (const t of tools) if (['fx_method', 'fx_tracker', 'list_fx', 'get_fx', 'list_batches', 'get_batch', 'strategy_versions', 'get_eras', 'list_withdraw_mechanics', 'batches_by_era', 'fx_simulations', 'fx_ea', 'build_fx', 'time_analysis', 'compare_batches'].includes(t.name)) withPull(t);
  tools.logVersion = logVersion;
  /** Après chaque outil : si l'agent a modifié des données partagées (ou des stratégies), elles sont envoyées tout de suite à
   *  la base de la passerelle ; la page ouverte sur le PC les reprend (au plus 1 min) puis les envoie au compte (téléphone). */
  tools.afterCall = async (name, strategiesChanged) => {
    if (name === 'forexia_sync' || !(dirty || strategiesChanged) || !process.env.FOREXIA_BRIDGE_TOKEN) return null;
    try { const r = await callTool('forexia_sync', { direction: 'push' }); dirty = false; return r.refused ? 'envoyé à la page sauf : ' + Object.keys(r.refused).join(', ') : 'envoyé à la page Forexia (visible sur le PC dans la minute, puis sur le téléphone si la page est ouverte sur le PC)'; }
    catch (e) { return 'pas encore envoyé à la page (' + e.message + ') : forexia_sync push plus tard'; }
  };
  return tools;
};
