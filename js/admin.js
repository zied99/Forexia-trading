/* Forexia — page admin (étape 1 : observation).
 * Les machines (PC Windows avec MT5) envoient leur état et leurs opérations via l'agent (bridge/forexia_agent.py)
 * dans Supabase : tables machines, trade_ops, trade_snaps. Ici on les lit, on rattache chaque numéro magique
 * (un EA) à un plan (table activations) et on signale ce qui demande attention. Rien n'est envoyé à MT5. */
(function () {
  'use strict';
  const F = window.Forexia, C = F.cloud, $ = (id) => document.getElementById(id);
  const REFRESH_S = 20, SILENT_S = 120, SNAP_DAYS = 7;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v, d) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d }).format(v || 0);
  const cur = (v, c) => { try { return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: c || 'EUR' }).format(v || 0); } catch (e) { return num(v) + ' ' + (c || ''); } };
  const signed = (v, c) => (v > 0.004 ? '+' : v < -0.004 ? '−' : '') + cur(Math.abs(v), c);
  const tone = (v) => (v > 0.004 ? 'up' : v < -0.004 ? 'down' : '');
  const dtf = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fdate = (s) => (s ? dtf.format(new Date(s)) : '—');
  function ago(s) {
    if (!s) return 'jamais';
    const x = Math.max(0, (Date.now() - new Date(s).getTime()) / 1000);
    if (x < 60) return 'il y a ' + Math.round(x) + ' s';
    if (x < 3600) return 'il y a ' + Math.round(x / 60) + ' min';
    if (x < 86400 * 2) return 'il y a ' + Math.round(x / 3600) + ' h';
    return 'il y a ' + Math.round(x / 86400) + ' j';
  }
  const TRADE_KINDS = new Set(['achat', 'vente']);

  let machines = [], acts = [], plans = [], settings = [], view = 'overview', timer = null, snapAt = 0;
  const setOf = (mid) => settings.find((x) => x.machine_id === mid) || {};
  // dernière version de l'agent publiée (lue sur GitHub, comme mettre-a-jour-agents.bat)
  const AGENT_SRC = 'https://raw.githubusercontent.com/zied99/Forexia-trading/ccr-c3454898-ixmbff/bridge/forexia_agent.py';
  let agentLatest = null;
  fetch(AGENT_SRC, { cache: 'no-store' }).then((r) => r.text()).then((t) => { const m = /^VERSION\s*=\s*"([^"]+)"/m.exec(t); if (m) { agentLatest = m[1]; try { render(); } catch (e) { /* page pas encore prête */ } } }).catch(() => {});
  const verCmp = (a, b) => { const x = String(a || '0').split('.').map(Number), y = String(b || '0').split('.').map(Number); for (let k = 0; k < Math.max(x.length, y.length); k++) { const d = (x[k] || 0) - (y[k] || 0); if (d) return d; } return 0; };
  function updateHtml(m, i, sg) {
    const have = i.agent, old = have && agentLatest && verCmp(have, agentLatest) < 0;
    const reqAge = sg.update_request ? (Date.now() - new Date(sg.update_request).getTime()) / 1000 : null;
    let st = '';
    if (reqAge != null && reqAge < 900) st = old ? '⏳ mise à jour demandée ' + ago(sg.update_request) + ' : l\'agent redémarre (1 à 2 minutes)' : '✅ à jour (' + esc(have) + ')';
    else if (reqAge != null && reqAge < 3600 && old) st = '⚠ mise à jour demandée ' + ago(sg.update_request) + ' mais toujours en ' + esc(have) + ' : vérifiez mettre-a-jour-agents.bat sur le PC';
    else if (old) st = 'nouvelle version ' + esc(agentLatest) + ' disponible (installée : ' + esc(have) + ')';
    else if (have && agentLatest) st = 'à jour (' + esc(have) + ')';
    return '<span class="ad-upd"><button type="button" class="' + (old ? 'cl-primary' : 'cl-ghost') + ' small" data-upd="' + esc(m.id) + '">⬆ Mettre à jour l\'agent</button>' + (st ? '<small>' + st + '</small>' : '') + '</span>';
  }
  const STATUS = {
    attente: ['warn', 'En attente'], 'à valider': ['warn', 'À valider'], 'démarrage': ['info', 'Démarrage'], 'en cours': ['ok', 'En cours'],
    pause: ['', 'En pause'], 'arrêt': ['warn', 'Arrêt en cours'], 'arrêté': ['', 'Arrêté'], erreur: ['bad', 'Erreur'], manuel: ['', 'Manuel'],
  };
  function statusOf(a) {
    if (a.desired === 'stop' && a.status !== 'arrêté') return ['warn', 'Arrêt demandé'];
    if (a.desired === 'pause' && a.status !== 'pause') return ['warn', 'Pause demandée'];
    if (a.desired === 'run' && (a.status === 'pause' || a.status === 'arrêté')) return ['info', 'Reprise demandée'];
    return STATUS[a.status] || ['', a.status || '—'];
  }
  const ops = {}, lastAt = {}, snaps = {};
  const opsF = { machine: '', magic: '', q: '' };
  /** Compte réel ou non (démo, concours, ou pas encore lu) ; filtre « Comptes » : all | real | demo. */
  const isReal = (m) => ((m && m.info) || {}).tradeMode === 'réel';
  const accOk = (m, f) => f === 'real' ? isReal(m) : f === 'demo' ? !isReal(m) : true;
  const machOf = (id) => machines.find((m) => m.id === id);
  /** Plan (activation) dans le filtre de comptes : sans compte attribué = seulement avec « Tous ». */
  const actInAcc = (a) => V.acc === 'all' || (a.machine_id && accOk(machOf(a.machine_id), V.acc));
  const accSel = (attr, cur) => machines.some(isReal) && machines.some((m) => !isReal(m)) ? '<label class="cl-field">Comptes<select ' + attr + '>' + opt('all', cur, 'Tous (' + machines.length + ')') + opt('real', cur, '💶 Réels (' + machines.filter(isReal).length + ')') + opt('demo', cur, '🧪 Démo et autres (' + machines.filter((m) => !isReal(m)).length + ')') + '</select></label>' : '';
  // réglages d'affichage de l'admin (gardés sur cet appareil)
  const VKEY = 'forexia.adminView';
  const V = Object.assign({ mid: '', state: 'all', hideStopped: true, sort: 'magic', collapsed: {}, pq: '', ptrk: 'all', ppub: 'all', psort: 'date', alv: 'all', akind: 'all', aq: '', aunread: false, acc: 'all' },
    (() => { try { return JSON.parse(localStorage.getItem(VKEY)) || {}; } catch (e) { return {}; } })());
  const saveV = () => { try { localStorage.setItem(VKEY, JSON.stringify(V)); } catch (e) { /* ignoré */ } };
  const opt = (v, cur, label) => '<option value="' + esc(v) + '"' + (String(cur) === String(v) ? ' selected' : '') + '>' + label + '</option>';
  const isStopped = (a) => a && a.desired === 'stop' && a.status === 'arrêté';
  let linking = null;

  function toast(msg) { const t = $('adToast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000); }
  function show(which) {
    $('adLogin').hidden = which !== 'login';
    $('adOverview').hidden = which !== 'overview';
    $('adOps').hidden = which !== 'ops';
    $('adPlans').hidden = which !== 'plans';
    $('adDoc').hidden = which !== 'doc';
    $('adAlerts').hidden = which !== 'alerts';
    $('adTracker').hidden = which !== 'tracker';
    $('adCluster').hidden = which !== 'cluster';
    $('adNav').hidden = which === 'login';
    $('adUser').hidden = which === 'login';
    document.querySelectorAll('.cl-tab').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === which)));
  }

  // ---------- calculs ----------
  const silent = (m) => !m.seen_at || (Date.now() - new Date(m.seen_at).getTime()) / 1000 > SILENT_S;
  const actOf = (mid, magic) => acts.find((a) => a.machine_id === mid && Number(a.magic) === Number(magic));
  const opNet = (o) => (o.profit || 0) + (o.swap || 0) + (o.commission || 0) + (o.fee || 0);

  /** Résumé par numéro magique : positions ouvertes, latent, réalisé, nombre de trades clôturés. */
  function byMagic(m) {
    const L = ops[m.id] ? Array.from(ops[m.id].values()) : [], res = new Map();
    const get = (k) => { if (!res.has(k)) res.set(k, { magic: k, open: 0, volume: 0, floating: 0, realized: 0, closed: 0, first: null, last: null }); return res.get(k); };
    let deposits = 0, withdrawals = 0;
    for (const o of L) {
      if (o.kind === 'solde') { if (o.profit >= 0) deposits += o.profit; else withdrawals -= o.profit; continue; }
      const r = get(TRADE_KINDS.has(o.kind) ? Number(o.magic) || 0 : 0);
      r.realized += opNet(o);
      if (TRADE_KINDS.has(o.kind) && o.entry !== 'in') r.closed++;
      if (!r.first || o.at < r.first) r.first = o.at;
      if (!r.last || o.at > r.last) r.last = o.at;
    }
    for (const p of m.positions || []) { const r = get(Number(p.magic) || 0); r.open++; r.volume += p.volume || 0; r.floating += (p.profit || 0) + (p.swap || 0); }
    for (const a of acts) if (a.machine_id === m.id) get(Number(a.magic));
    const rows = Array.from(res.values()).sort((a, b) => (a.magic === 0) - (b.magic === 0) || a.magic - b.magic);
    return { rows, deposits, withdrawals };
  }

  function alertsOf(m) {
    const i = m.info || {}, out = [], name = esc(m.name || m.id);
    if (silent(m)) out.push(['bad', '<b>' + name + '</b> : agent silencieux (dernier relevé ' + ago(m.seen_at) + '). Le PC, Internet ou l\'agent est arrêté.']);
    else if (i.mt5 === false) out.push(['bad', '<b>' + name + '</b> : MT5 injoignable. ' + esc(i.error || '')]);
    else {
      if (i.connected === false) out.push(['bad', '<b>' + name + '</b> : MT5 n\'est pas connecté au serveur du courtier.']);
      if (i.algoTrading === false) out.push(['warn', '<b>' + name + '</b> : le bouton « Trading algorithmique » de MT5 est désactivé, les EA ne tradent pas.']);
      if (i.accountExpertAllowed === false) out.push(['warn', '<b>' + name + '</b> : le courtier n\'autorise pas les EA sur ce compte.']);
      if (i.marginMode && i.marginMode !== 'hedging') out.push(['warn', '<b>' + name + '</b> : compte en mode ' + esc(i.marginMode) + '. Pour plusieurs plans sur un même symbole, il faut un compte « hedging ».']);
      const mc = Number(i.marginCall) || 100;
      if (i.marginLevel && i.margin > 0 && i.marginLevel < mc * 1.5) out.push([i.marginLevel < mc * 1.2 ? 'bad' : 'warn', '<b>' + name + '</b> : niveau de marge ' + num(i.marginLevel, 0) + ' % (appel de marge du courtier à ' + num(mc, 0) + ' %' + (i.marginStopOut ? ', clôture forcée à ' + num(i.marginStopOut, 0) + ' %' : '') + ').']);
      if (i.serverOffsetKnown === false) out.push(['info', '<b>' + name + '</b> : heure du serveur du courtier pas encore détectée (marché fermé ?) : les heures des opérations peuvent être décalées.']);
    }
    const mine = acts.filter((a) => a.machine_id === m.id && a.mode === 'auto' && a.desired !== 'stop');
    if (setOf(m.id).halt) out.push(['bad', '<b>' + name + '</b> : arrêt d\'urgence actif. Aucun plan ne démarre tant qu\'il n\'est pas levé.']);
    if (i.plansError) out.push(['bad', '<b>' + name + '</b> : gestion des plans en échec : ' + esc(i.plansError)]);
    if (i.pilotError) out.push(['bad', '<b>' + name + '</b> : le Pilote ne compile pas : ' + esc(i.pilotError)]);
    else if (!silent(m) && i.mt5 !== false && i.pilot === false && mine.length) out.push(['warn', '<b>' + name + '</b> : Pilote absent. Dans MT5, glissez « ForexiaPilote » (Navigateur → Expert Advisors → Forexia) sur un graphique.']);
    if (i.agent && i.agent < '2' && mine.length) out.push(['warn', '<b>' + name + '</b> : agent ' + esc(i.agent) + ' : mettez-le à jour (version 2.0) pour lancer les plans.']);
    mine.forEach((a) => {
      if (a.status === 'erreur') out.push(['bad', '<b>' + esc(a.label || a.plan_id) + '</b> : ' + esc(a.reason || 'erreur')]);
      else if (a.status === 'à valider') out.push(['warn', '<b>' + esc(a.label || a.plan_id) + '</b> attend votre validation.']);
      else if (a.status === 'attente' && a.reason) out.push(['info', '<b>' + esc(a.label || a.plan_id) + '</b> en attente : ' + esc(a.reason)]);
    });
    const loose = new Set((m.positions || []).map((p) => Number(p.magic) || 0).filter((k) => k && !actOf(m.id, k)));
    loose.forEach((k) => out.push(['info', '<b>' + name + '</b> : positions ouvertes avec le numéro magique <b>' + k + '</b>, rattaché à aucun plan.']));
    if ((m.positions || []).some((p) => !Number(p.magic))) out.push(['info', '<b>' + name + '</b> : positions ouvertes à la main (numéro magique 0).']);
    return out;
  }

  function spark(list, cy) {
    const pts = list.filter((s) => s.data && typeof s.data.equity === 'number');
    if (pts.length < 2) return '<div class="ad-spark empty">La courbe apparaîtra après quelques relevés (une photo toutes les 15 min).</div>';
    const W = 600, H = 90, t0 = new Date(pts[0].at).getTime(), t1 = new Date(pts[pts.length - 1].at).getTime() || t0 + 1;
    const vals = pts.flatMap((s) => [s.data.equity, s.data.balance]).filter((v) => typeof v === 'number');
    let lo = Math.min(...vals), hi = Math.max(...vals); if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
    const X = (s) => ((new Date(s.at).getTime() - t0) / Math.max(1, t1 - t0)) * W, Y = (v) => H - 6 - ((v - lo) / (hi - lo)) * (H - 12);
    const line = (k) => pts.filter((s) => typeof s.data[k] === 'number').map((s, j) => (j ? 'L' : 'M') + X(s).toFixed(1) + ' ' + Y(s.data[k]).toFixed(1)).join(' ');
    const last = pts[pts.length - 1].data, first = pts[0].data, d = last.equity - first.equity;
    return '<figure class="ad-spark"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Valeur du compte sur ' + SNAP_DAYS + ' jours"><path class="bal" d="' + line('balance') + '"/><path class="eq" d="' + line('equity') + '"/></svg>' +
      '<figcaption><span><i class="eq"></i>Valeur</span><span><i class="bal"></i>Solde</span><span>' + SNAP_DAYS + ' derniers jours : <b class="' + tone(d) + '">' + signed(d, cy) + '</b></span></figcaption></figure>';
  }

  // ---------- vue d'ensemble ----------
  function machineHtml(m) {
    const i = m.info || {}, cy = i.currency, off = silent(m), bad = off || i.mt5 === false || i.connected === false;
    const state = off ? 'Silencieuse' : i.mt5 === false ? 'MT5 injoignable' : i.connected === false ? 'MT5 déconnecté' : 'En ligne';
    const badge = (cls, txt) => '<span class="ad-badge ' + cls + '">' + txt + '</span>';
    let h = '<article class="ad-machine" data-mid="' + esc(m.id) + '"><header class="ad-m-head"><span class="ad-dot ' + (bad ? 'bad' : 'ok') + '"></span><div class="ad-m-title"><h2>' + esc(m.name || m.id) +
      ' <button type="button" class="ad-icon" data-rename="' + esc(m.id) + '" title="Renommer" aria-label="Renommer">✎</button></h2>' +
      '<p>' + state + ' · relevé ' + ago(m.seen_at) + (i.host ? ' · PC ' + esc(i.host) : '') + (i.agent ? ' · agent ' + esc(i.agent) : '') + '</p></div><div class="ad-badges">' +
      (i.tradeMode ? badge(i.tradeMode === 'réel' ? 'real' : 'demo', i.tradeMode === 'réel' ? 'Compte réel' : 'Compte ' + esc(i.tradeMode)) : '') +
      (i.marginMode ? badge(i.marginMode === 'hedging' ? 'ok' : 'warn', esc(i.marginMode[0].toUpperCase() + i.marginMode.slice(1))) : '') +
      (i.algoTrading != null ? badge(i.algoTrading ? 'ok' : 'warn', 'Trading algo ' + (i.algoTrading ? 'activé' : 'désactivé')) : '') +
      (i.readOnly ? badge('', 'Lecture seule') : i.agent ? badge(i.pilot ? 'ok' : 'warn', i.pilot ? 'Pilote actif' : 'Pilote absent') : '') +
      '<button type="button" class="ad-icon ad-fold" data-fold="' + esc(m.id) + '" title="' + (V.collapsed[m.id] ? 'Déplier' : 'Replier') + '" aria-expanded="' + !V.collapsed[m.id] + '">' + (V.collapsed[m.id] ? '▸' : '▾') + '</button></div></header>';
    if (V.collapsed[m.id]) {
      const run = acts.filter((a) => a.machine_id === m.id && a.mode === 'auto' && a.desired === 'run' && /en cours|démarrage/.test(a.status || '')).length;
      return h + '<p class="ad-m-acc">' + (i.login ? 'Compte <b>' + esc(i.login) + '</b> · valeur ' + cur(i.equity, cy) + ' · latent <b class="' + tone(i.profit) + '">' + signed(i.profit || 0, cy) + '</b> · ' : '') + run + ' plan(s) en cours · ' + (m.positions || []).length + ' position(s)</p></article>';
    }
    if (i.login) {
      h += '<p class="ad-m-acc">' + ['Compte <b>' + esc(i.login) + '</b>', esc(i.server || ''), esc(i.company || ''), i.leverage ? 'levier 1:' + esc(i.leverage) : '', esc(i.currency || '')].filter(Boolean).join(' · ') + '</p>';
      const k = (l, v, cls, sub) => '<div class="ad-kpi"><span>' + l + '</span><b class="' + (cls || '') + '">' + v + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
      h += '<div class="ad-kpis">' + k('Solde', cur(i.balance, cy)) + k('Valeur', cur(i.equity, cy)) + k('Latent', signed(i.profit || 0, cy), tone(i.profit)) +
        k('Marge utilisée', cur(i.margin, cy)) + k('Marge libre', cur(i.marginFree, cy)) + k('Niveau de marge', i.margin > 0 ? num(i.marginLevel, 0) + ' %' : '—', i.margin > 0 && i.marginLevel < (Number(i.marginCall) || 100) * 1.5 ? 'down' : '', i.marginCall ? 'appel de marge à ' + num(i.marginCall, 0) + ' %' : '') + '</div>';
      h += spark(snaps[m.id] || [], cy);
    } else if (!off) h += '<p class="ad-m-acc">En attente du premier relevé de MT5.</p>';
    // plans par numéro magique
    const s = byMagic(m), allRows = s.rows;
    const cleanable = acts.filter((a) => a.machine_id === m.id && a.mode === 'auto' && isStopped(a) && !(m.positions || []).some((p) => Number(p.magic) === Number(a.magic)));
    s.rows = allRows.filter((r) => {
      const a = r.magic ? actOf(m.id, r.magic) : null;
      if (V.hideStopped && isStopped(a) && !r.open) return false;
      if (V.state === 'all') return true;
      if (V.state === 'run') return a && /en cours|démarrage/.test(a.status || '') && a.desired === 'run';
      if (V.state === 'issue') return a && (a.status === 'erreur' || a.status === 'attente' || a.status === 'à valider');
      if (V.state === 'paused') return a && (a.status === 'pause' || a.desired === 'pause');
      if (V.state === 'stopped') return a && isStopped(a);
      if (V.state === 'loose') return r.magic && !a;
      if (V.state === 'open') return r.open > 0;
      return true;
    });
    const totOf = (r) => r.realized + r.floating;
    if (V.sort === 'gain') s.rows.sort((a, b) => totOf(b) - totOf(a));
    else if (V.sort === 'loss') s.rows.sort((a, b) => totOf(a) - totOf(b));
    else if (V.sort === 'recent') s.rows.sort((a, b) => String(b.last || '').localeCompare(String(a.last || '')));
    const hidden = allRows.length - s.rows.length;
    h += '<div class="ad-sub"><h3>Plans sur cette machine' + (hidden ? ' <small class="ad-muted">(' + s.rows.length + ' affiché(s) sur ' + allRows.length + ', selon les filtres)</small>' : '') + '</h3><div class="ad-ctl">' +
      (cleanable.length ? '<button type="button" class="cl-ghost small" data-clean="' + esc(m.id) + '" title="Efface de la liste les plans arrêtés sans position ouverte (leurs opérations restent dans le journal)">🧹 Effacer les ' + cleanable.length + ' plan(s) arrêté(s)</button>' : '') +
      '<button type="button" class="cl-ghost small" data-link-new="' + esc(m.id) + '">＋ Rattacher un numéro magique</button></div></div>';
    if (allRows.length && !s.rows.length) h += '<p class="ad-empty">Aucun plan ne correspond aux filtres (en haut de la page).</p>';
    else if (!s.rows.length) h += '<p class="ad-empty">Aucune opération pour l\'instant. Ouvrez un EA Forexia dans MT5 : chaque EA a un « numéro magique » (paramètre InpMagic) qui permet de suivre ses opérations.</p>';
    else {
      h += '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Numéro magique</th><th class="l">Plan</th><th>Capital</th><th>Positions</th><th>Latent</th><th>Réalisé</th><th>Total</th><th>Trades</th><th>Dernière opération</th><th></th></tr></thead><tbody>';
      for (const r of s.rows) {
        const a = r.magic ? actOf(m.id, r.magic) : null, tot = r.realized + r.floating, pct = a && a.capital ? (tot / a.capital) * 100 : null;
        const auto = a && a.mode === 'auto', st = auto ? statusOf(a) : null;
        let ctl = '';
        if (auto) {
          if (a.status === 'à valider' && !a.approved_at) ctl += '<button type="button" class="cl-primary small" data-ctl="' + esc(a.id) + '|approve">Valider</button>';
          const traded = !!r.first || r.open > 0 || !!(a.agent_state && a.agent_state.traded);
          if (a.desired === 'run') ctl += '<button type="button" class="cl-ghost small" data-ctl="' + esc(a.id) + '|pause"' + (traded ? ' disabled title="Pause impossible : le plan a déjà passé son premier trade"' : '') + '>Pause</button>';
          if (a.desired === 'pause' || (a.desired === 'stop' && a.status === 'arrêté')) ctl += '<button type="button" class="cl-ghost small" data-ctl="' + esc(a.id) + '|run">' + (a.desired === 'pause' ? 'Reprendre' : 'Relancer') + '</button>';
          if (r.open) ctl += '<button type="button" class="cl-ghost small" data-ctl="' + esc(a.id) + '|close">Fermer les positions</button>';
          if (a.desired !== 'stop') ctl += '<button type="button" class="cl-ghost small ad-danger" data-ctl="' + esc(a.id) + '|stop">Arrêter</button>';
          if (a.desired === 'stop' && a.status === 'arrêté' && !r.open) ctl += '<button type="button" class="cl-ghost small" data-ctl="' + esc(a.id) + '|delete">Effacer</button>';
        }
        h += '<tr><td class="l"><b>' + (r.magic || '0') + '</b>' + (auto ? '<small>auto</small>' : '') + '</td><td class="l">' + (r.magic === 0 ? '<span class="ad-muted">Manuel et frais du compte</span>' : a ? '<b>' + esc(a.label || a.plan_id || 'Plan') + '</b>' +
          (auto ? '<small><span class="ad-badge ' + st[0] + '">' + st[1] + '</span></small>' + (a.reason ? '<small>' + esc(a.reason) + '</small>' : '') : '') +
          (auto && ((a.data && a.data.account) || (a.agent_state && a.agent_state.account)) ? '<small>lié au compte ' + esc(((a.data && a.data.account) || a.agent_state.account).login) + '</small>' : '') +
          '<small>depuis le ' + fdate(a.started_at).slice(0, 8) + '</small>' : '<span class="ad-badge warn">Non rattaché</span>') + '</td>' +
          '<td>' + (a && a.capital ? cur(a.capital, cy) : '—') + '</td><td>' + (r.open ? r.open + ' <small>' + num(r.volume) + ' lot</small>' : '—') + '</td>' +
          '<td class="' + tone(r.floating) + '">' + (r.open ? signed(r.floating, cy) : '—') + '</td><td class="' + tone(r.realized) + '">' + signed(r.realized, cy) + '</td>' +
          '<td class="' + tone(tot) + '"><b>' + signed(tot, cy) + '</b>' + (pct != null ? '<small>' + (pct >= 0 ? '+' : '−') + num(Math.abs(pct), 1) + ' % du capital</small>' : '') + '</td>' +
          '<td>' + r.closed + '</td><td>' + fdate(r.last) + '</td><td><div class="ad-ctl">' + (auto ? ctl : r.magic ? '<button type="button" class="cl-ghost small" data-link="' + esc(m.id) + '|' + r.magic + '">' + (a ? 'Modifier' : 'Rattacher') + '</button>' : '') + '</div></td></tr>';
      }
      h += '</tbody></table></div>';
      if (s.deposits || s.withdrawals) h += '<p class="ad-muted ad-foot">Versements sur le compte : ' + cur(s.deposits, cy) + (s.withdrawals ? ' · retraits : ' + cur(s.withdrawals, cy) : '') + ' (période relevée par l\'agent).</p>';
    }
    const sg = setOf(m.id), tg = (k, label, hint) => '<label class="ad-toggle"><input type="checkbox" data-set="' + esc(m.id) + '|' + k + '"' + (sg[k] ? ' checked' : '') + '><span><b>' + label + '</b><small>' + hint + '</small></span></label>';
    h += '<div class="ad-settings">' + tg('allow_real', 'Autoriser le compte réel', 'Sinon, les plans ne démarrent que sur un compte démo.') +

      (sg.halt ? '<button type="button" class="cl-primary ad-halt off" data-halt="' + esc(m.id) + '|0">Lever l\'arrêt d\'urgence</button>'
        : '<button type="button" class="cl-ghost ad-halt" data-halt="' + esc(m.id) + '|1">⏻ Arrêt d\'urgence</button>') + (i.agent ? updateHtml(m, i, sg) : '') + '</div>';
    h += '<details class="ad-more"><summary>Plus</summary><p class="ad-muted">Machine <code>' + esc(m.id) + '</code> · enregistrée le ' + fdate(m.created_at) +
      (i.serverOffsetKnown ? ' · heure du courtier UTC' + (i.serverOffsetH >= 0 ? '+' : '') + i.serverOffsetH : i.login ? ' · heure du courtier pas encore détectée' : '') + (i.terminalBuild ? ' · MT5 build ' + esc(i.terminalBuild) : '') + '</p>' +
      '<button type="button" class="cl-ghost small ad-danger" data-forget="' + esc(m.id) + '">Retirer cette machine</button> <span class="ad-muted">(efface aussi ses opérations relevées ; MT5 n\'est pas touché)</span></details>';
    return h + '</article>';
  }

  // ---------- demandes des clients à attribuer à un compte ----------
  const pending = () => acts.filter((a) => a.mode === 'auto' && !a.machine_id && a.status !== 'refusé');
  function freeOf(m) {
    const i = m.info || {}, busy = acts.filter((a) => a.machine_id === m.id && a.mode === 'auto' && a.desired !== 'stop').reduce((t, a) => t + (Number(a.capital) || 0), 0);
    return (Number(i.equity) || 0) - busy;
  }
  const stopRequests = () => acts.filter((a) => a.mode === 'auto' && a.machine_id && a.desired !== 'stop' && a.data && a.data.stopRequest && !a.data.stopRequest.refused);
  function stopRequestsHtml() {
    const L = stopRequests();
    if (!L.length) return '';
    return '<section class="ad-requests"><div class="ad-sub"><h2>Demandes d\'arrêt <span class="cl-count">' + L.length + '</span></h2></div>' +
      '<p class="ad-muted">Le client demande l\'arrêt avant l\'objectif. Accepter arrête le plan (EA retiré, positions fermées au prix du marché).</p>' +
      '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Plan</th><th>Capital</th><th class="l">Motif</th><th>Demandé le</th><th></th></tr></thead><tbody>' +
      L.map((a) => '<tr><td class="l"><b>' + esc(a.label || a.plan_id) + '</b><small>n° ' + esc(a.magic) + ' · ' + esc((machines.find((m) => m.id === a.machine_id) || {}).name || a.machine_id) + '</small></td><td>' + cur(a.capital, 'EUR') + '</td>' +
        '<td class="l">' + esc(a.data.stopRequest.reason || '—') + '</td><td>' + fdate(a.data.stopRequest.at) + '</td>' +
        '<td><div class="ad-ctl"><button type="button" class="cl-primary small" data-stopok="' + esc(a.id) + '">Accepter l\'arrêt</button><button type="button" class="cl-ghost small ad-danger" data-stopno="' + esc(a.id) + '">Refuser</button></div></td></tr>').join('') +
      '</tbody></table></div></section>';
  }
  // levier du FX face au levier du compte : taille réelle des positions (l'EA ne dépasse pas 90 % de la marge libre)
  let eaMeta = {};
  const LOT_EUR = { EUR: 100000, USD: 85500, GBP: 117000, CHF: 107000, AUD: 57000, NZD: 52000, CAD: 62000 }; // valeur approximative d'un lot en €
  function levFit(a, m) {
    const meta = eaMeta[a.plan_id], i = (m && m.info) || {};
    if (!meta || !Number(meta.leverage)) return ['', 'Levier du FX inconnu : republiez le plan (⭐) pour le vérifier ici.'];
    const lfx = Number(meta.leverage) * (Number(meta.exposurePct) || 100) / 100, lacc = Number(i.leverage) || 0, cap = Number(a.capital) || 0;
    if (!lacc || !cap) return ['', 'Levier du compte inconnu.'];
    const free = Number(i.marginFree != null ? i.marginFree : i.equity) || 0, eff = Math.min(lfx, (free * 0.9 * lacc) / cap);
    const base = String(meta.pair || 'EUR/USD').replace('/', '').slice(0, 3).toUpperCase();
    const lotEur = LOT_EUR[base] || 100000, lotCur = lotEur * ({ USD: 1.17, GBP: 0.86 }[i.currency] || 1);
    const lots = Math.floor((cap * eff) / lotCur * 100 + 1e-9) / 100, realLev = (lots * lotCur) / cap;
    const fx = '1:' + num(lfx, 0), ac = '1:' + num(lacc, 0);
    if (lots < 0.01) return ['bad', '✗ FX ' + fx + ', compte ' + ac + ' : ≈ ' + num((cap * eff) / lotCur, 3) + ' lot, sous le minimum de 0,01 : le plan ne tradera pas (capital ou levier trop petit).'];
    const loss = Math.round((1 - realLev / lfx) * 100);
    if (loss >= 3) return ['warn', '⚠ FX ' + fx + ', compte ' + ac + ' : ≈ ' + num(lots, 2) + ' lot, levier réel ≈ 1:' + num(realLev, 1) + ' (' + (eff < lfx - 1e-9 ? 'marge du compte' : 'arrondi au 0,01 lot') + ') : gains et pertes ≈ ' + loss + ' % plus petits que le backtest.'];
    return ['ok', '✓ FX ' + fx + ', compte ' + ac + ' : ≈ ' + num(lots, 2) + ' lot, comme le backtest.'];
  }
  function fitHtml(a, mid) { const m = machines.find((x) => x.id === mid), [cls, txt] = levFit(a, m); return '<small class="ad-fit ' + cls + '" data-fit="' + esc(a.id) + '">' + esc(txt) + '</small>'; }
  function requestsHtml() {
    const L = pending();
    if (!L.length) return stopRequestsHtml();
    const accs = machines.filter((m) => m.info && m.info.login);
    const opt = (a) => accs.map((m) => {
      const i = m.info, free = freeOf(m), ok = free >= (Number(a.capital) || 0);
      return '<option value="' + esc(m.id) + '"' + (ok ? '' : ' disabled') + '>' + (i.tradeMode === 'réel' ? 'Réel' : 'Démo') + ' · compte ' + esc(i.login) + ' · ' + esc(m.name || m.id) +
        (i.leverage ? ' · levier 1:' + esc(i.leverage) : '') + ' · disponible ' + cur(Math.max(0, free), i.currency) + (ok ? '' : ' (insuffisant)') + '</option>';
    }).join('');
    return '<section class="ad-requests"><div class="ad-sub"><h2>Demandes à attribuer <span class="cl-count">' + L.length + '</span></h2></div>' +
      '<p class="ad-muted">Plans activés par les clients. Choisissez le compte de trading : le plan y est lié, validé, et l\'agent le lance.</p>' +
      '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Plan demandé</th><th>Capital</th><th>Perte max</th><th>Demandé le</th><th class="l">Compte de trading</th><th></th></tr></thead><tbody>' +
      L.map((a) => '<tr><td class="l"><b>' + esc(a.label || a.plan_id) + '</b><small>' + esc(a.plan_id || '') + '</small></td><td>' + cur(a.capital, 'EUR') + '</td><td>' + esc((a.data && a.data.maxLossPct) || 50) + ' %</td>' +
        '<td>' + fdate(a.started_at) + '</td><td class="l">' + (accs.length ? '<select class="ad-acc" data-acc="' + esc(a.id) + '">' + opt(a) + '</select>' + fitHtml(a, (accs.find((m) => freeOf(m) >= (Number(a.capital) || 0)) || accs[0]).id) : '<span class="ad-badge warn">Aucun compte relié</span>') + '</td>' +
        '<td><div class="ad-ctl">' + (accs.length ? '<button type="button" class="cl-primary small" data-assign="' + esc(a.id) + '">Attribuer et lancer</button>' : '') +
        '<button type="button" class="cl-ghost small ad-danger" data-refuse="' + esc(a.id) + '">Refuser</button></div></td></tr>').join('') + '</tbody></table></div></section>' + stopRequestsHtml();
  }

  function addMachineHtml(first) {
    return '<section class="ad-add' + (first ? ' first' : '') + '"><h2>' + (first ? 'Relier votre PC Windows' : 'Ajouter une machine') + '</h2>' +
      (first ? '<ol class="ad-steps"><li>Sur le PC Windows, ouvrez MT5 et connectez-vous à votre compte.</li><li>Dans le dossier <code>bridge</code> de Forexia, lancez <b>demarrer-agent.bat</b>. La première fois, il crée le compte de l\'agent (choisissez un identifiant et un mot de passe propres à l\'agent).</li><li>L\'agent affiche un <b>code d\'appairage</b> : saisissez-le ci-dessous.</li><li>Pour qu\'il démarre avec Windows : <code>python forexia_agent.py --demarrage-auto</code>.</li></ol>' : '') +
      '<form class="ad-claim" id="adClaim"><label class="cl-field">Code d\'appairage<input id="adCode" placeholder="ABCD-EFGH" autocomplete="off" maxlength="12" required></label><button type="submit" class="cl-primary">Relier</button></form></section>';
  }

  /** Synthèse en haut de la vue d'ensemble. */
  function summaryHtml(list) {
    const M = list || machines, ids = new Set(M.map((m) => m.id)), scoped = M.length !== machines.length;
    if (!M.length) return '';
    const on = M.filter((m) => !silent(m) && (m.info || {}).mt5 !== false).length;
    const auto = acts.filter((a) => a.mode === 'auto' && a.machine_id && ids.has(a.machine_id));
    const run = auto.filter((a) => a.desired === 'run' && /en cours|démarrage/.test(a.status || ''));
    const issues = auto.filter((a) => !isStopped(a) && (a.status === 'erreur' || a.status === 'à valider' || (a.status === 'attente' && a.desired === 'run')));
    const cy = (M[0].info || {}).currency || 'EUR';
    let cap = 0, real = 0, flo = 0;
    run.forEach((a) => { cap += Number(a.capital) || 0; });
    M.forEach((m) => byMagic(m).rows.forEach((r) => { if (r.magic && actOf(m.id, r.magic)) { real += r.realized; flo += r.floating; } }));
    const scope = !scoped ? '' : V.mid && M.length === 1 ? ' · ' + esc(M[0].name || M[0].id) : V.acc === 'real' ? ' · comptes réels' : V.acc === 'demo' ? ' · comptes démo' : '';
    const unread = alerts.filter((a) => !a.read_at).length, bad = trackerBad().length, req = pending().length + stopRequests().length;
    const t = (l, v, cls, sub, view) => '<div class="ad-kpi' + (view ? ' ad-go" data-go="' + view : '') + '"><span>' + l + '</span><b class="' + (cls || '') + '">' + v + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
    return '<div class="ad-kpis ad-summary">' + t('Machines en ligne', on + ' / ' + M.length, on < M.length ? 'down' : '', scope ? scope.slice(3) : '') +
      t('Plans en cours', run.length, '', cap ? 'capital engagé ' + cur(cap, cy) : '') + t('À traiter', issues.length + req, issues.length + req ? 'down' : '', (req ? req + ' demande(s) client · ' : '') + issues.length + ' plan(s) bloqué(s)') +
      t('Résultat des plans' + scope, signed(real + flo, cy), tone(real + flo), 'réalisé ' + signed(real, cy) + ' · latent ' + signed(flo, cy)) +
      t('Suiveur', bad ? bad + ' en alerte' : 'RAS', bad ? 'down' : 'up', 'plans mis en avant', 'tracker') + t('Alertes non lues', unread, unread ? 'down' : '', '', 'alerts') + '</div>';
  }
  function renderOverview() {
    const all = machines.flatMap(alertsOf);
    if (stopRequests().length) all.unshift(['warn', '<b>' + stopRequests().length + ' demande(s) d\'arrêt</b> d\'un client à traiter (ci-dessous).']);
    if (pending().length) all.unshift(['warn', '<b>' + pending().length + ' demande(s) de client</b> à attribuer à un compte de trading (ci-dessous).']);
    for (const [id, k] of trackerBad().reverse()) {
      const n = liveOf(id).length;
      all.unshift([k.level === 'stop' ? 'bad' : 'warn', '<b>' + esc(k.icon) + ' Le suiveur ' + (k.level === 'stop' ? 'conseille d\'arrêter' : 'est en alerte sur') + ' « ' + esc(planTitle(id)) + ' »</b> (indice ' + k.index + ', depuis ' + esc(k.since) + ')' +
        (n ? ' · ' + n + ' plan(s) en cours' : '') + '.' + (k.reasons && k.reasons.length ? '<br><small>' + esc(k.reasons.join(' · ')) + '</small>' : '') + planActsHtml(id, true)]);
    }
    let h = '<div class="cl-intro"><h1>Vue d\'ensemble</h1><p>L\'agent de chaque PC relit MT5 toutes les 30 secondes et lance les plans activés dans la page client. Ici, vous suivez, mettez en pause, arrêtez, et recevez les alertes.</p></div>';
    if (all.length) h += '<ul class="ad-alerts">' + all.map(([k, t]) => '<li class="' + k + '">' + t + '</li>').join('') + '</ul>';
    else if (machines.length) h += '<p class="ad-allgood">✓ Tout fonctionne : machines en ligne, MT5 connecté.</p>';
    h += requestsHtml();
    const accM = machines.filter((m) => accOk(m, V.acc));
    h += '<div class="ad-filters ad-ovf">' + accSel('data-vf="acc"', V.acc) + (machines.length > 1 ? '<label class="cl-field">Machine<select data-vf="mid">' + opt('', V.mid, 'Toutes') + accM.map((m) => opt(m.id, V.mid, esc(m.name || m.id))).join('') + '</select></label>' : '') +
      '<label class="cl-field">Plans<select data-vf="state">' + opt('all', V.state, 'Tous') + opt('run', V.state, 'En cours') + opt('open', V.state, 'Avec positions ouvertes') + opt('issue', V.state, 'En erreur / en attente / à valider') + opt('paused', V.state, 'En pause') + opt('stopped', V.state, 'Arrêtés') + opt('loose', V.state, 'Non rattachés') + '</select></label>' +
      '<label class="cl-field">Trier<select data-vf="sort">' + opt('magic', V.sort, 'Numéro magique') + opt('gain', V.sort, 'Meilleur résultat') + opt('loss', V.sort, 'Pire résultat') + opt('recent', V.sort, 'Dernière opération') + '</select></label>' +
      '<label class="ad-gen-check"><input type="checkbox" data-vf="hideStopped"' + (V.hideStopped ? ' checked' : '') + '> Masquer les plans arrêtés</label>' +
      (machines.length > 1 ? '<button type="button" class="cl-ghost small" id="adFoldAll">' + (machines.every((m) => V.collapsed[m.id]) ? 'Tout déplier' : 'Tout replier') + '</button>' : '') + '</div>';
    const shownM = accM.filter((m) => !V.mid || m.id === V.mid);
    h += summaryHtml(shownM);
    h += shownM.map(machineHtml).join('');
    if (machines.length && !shownM.length) h += '<p class="ad-empty">Aucun compte ' + (V.acc === 'real' ? 'réel' : 'démo') + ' pour ce filtre.</p>';
    h += addMachineHtml(!machines.length);
    const open = Array.from(document.querySelectorAll('#adOverview details[open]')).map((d) => d.closest('[data-mid]') && d.closest('[data-mid]').dataset.mid);
    const chosen = Array.from(document.querySelectorAll('#adOverview [data-acc]')).map((x) => [x.dataset.acc, x.value]);
    $('adOverview').innerHTML = h;
    chosen.forEach(([id, v]) => { const x = document.querySelector('#adOverview [data-acc="' + id + '"]'); if (x && Array.from(x.options).some((o) => o.value === v && !o.disabled)) x.value = v; });
    document.querySelectorAll('#adOverview [data-acc]').forEach(updateFit);
    open.forEach((id) => { const d = document.querySelector('#adOverview [data-mid="' + id + '"] details'); if (d) d.open = true; });
  }

  // ---------- opérations ----------
  function filteredOps() {
    const mids = opsF.machine ? [opsF.machine] : machines.filter((m) => accOk(m, V.acc)).map((m) => m.id), q = opsF.q.trim().toLowerCase();
    let L = [];
    mids.forEach((mid) => { if (ops[mid]) L = L.concat(Array.from(ops[mid].values())); });
    if (opsF.magic !== '') L = L.filter((o) => String(o.magic || 0) === opsF.magic);
    if (q) L = L.filter((o) => [o.symbol, o.kind, o.comment, o.ticket, o.position_id].some((x) => String(x == null ? '' : x).toLowerCase().includes(q)));
    return L.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.ticket - a.ticket));
  }
  function renderOps() {
    const byId = new Map(machines.map((m) => [m.id, m])), L = filteredOps(), shown = L.slice(0, 500);
    const magics = new Set(); machines.forEach((m) => { if ((!opsF.machine && accOk(m, V.acc)) || opsF.machine === m.id) (ops[m.id] ? Array.from(ops[m.id].values()) : []).forEach((o) => magics.add(String(o.magic || 0))); });
    const label = (mid, k) => { const a = Number(k) ? actOf(mid, k) : null; return a ? esc(a.label || a.plan_id) : Number(k) ? '' : 'manuel / compte'; };
    let net = 0; L.forEach((o) => { if (o.kind !== 'solde') net += opNet(o); });
    const cy = (machines[0] && machines[0].info && machines[0].info.currency) || 'EUR';
    let h = '<div class="cl-intro"><h1>Opérations</h1><p>Chaque transaction relevée dans MT5, avec son numéro magique (le plan qui l\'a passée). Le ticket MT5 empêche tout doublon.</p></div>' +
      '<div class="ad-filters">' + accSel('data-of="acc"', V.acc) + (machines.length > 1 ? '<label class="cl-field">Machine<select data-of="machine"><option value="">Toutes</option>' + machines.filter((m) => accOk(m, V.acc)).map((m) => '<option value="' + esc(m.id) + '"' + (opsF.machine === m.id ? ' selected' : '') + '>' + esc(m.name || m.id) + '</option>').join('') + '</select></label>' : '') +
      '<label class="cl-field">Numéro magique<select data-of="magic"><option value="">Tous</option>' + Array.from(magics).sort((a, b) => a - b).map((k) => '<option value="' + k + '"' + (opsF.magic === k ? ' selected' : '') + '>' + k + (machines.length === 1 && label(machines[0].id, k) ? ' · ' + label(machines[0].id, k) : '') + '</option>').join('') + '</select></label>' +
      '<label class="cl-field">Recherche<input type="search" data-of="q" value="' + esc(opsF.q) + '" placeholder="symbole, ticket, commentaire"></label>' +
      '<button type="button" class="cl-ghost" id="adCsv"' + (L.length ? '' : ' disabled') + '>Exporter (CSV)</button></div>' +
      '<p class="ad-muted">' + L.length + ' opération(s)' + (L.length > 500 ? ', les 500 plus récentes affichées' : '') + ' · résultat net hors versements : <b class="' + tone(net) + '">' + signed(net, cy) + '</b></p>';
    if (!shown.length) h += '<p class="ad-empty">Aucune opération.</p>';
    else {
      h += '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Date</th><th>Ticket</th><th class="l">Magique</th><th class="l">Symbole</th><th class="l">Type</th><th class="l">Sens</th><th>Volume</th><th>Prix</th><th>Résultat</th><th>Swap</th><th>Comm.</th><th>Net</th></tr></thead><tbody>' +
        shown.map((o) => { const m = byId.get(o.machine_id), c = (m && m.info && m.info.currency) || cy, n = opNet(o), lb = label(o.machine_id, o.magic || 0);
          return '<tr><td class="l">' + fdate(o.at) + '</td><td>' + esc(o.ticket) + '</td><td class="l">' + (o.magic || 0) + (lb ? '<small>' + lb + '</small>' : '') + '</td><td class="l">' + esc(o.symbol || '—') + '</td><td class="l">' + esc(o.kind) + '</td>' +
            '<td class="l">' + ({ in: 'ouverture', out: 'clôture', inout: 'retournement', out_by: 'clôture croisée' }[o.entry] || '') + '</td><td>' + (o.volume ? num(o.volume) : '') + '</td><td>' + (o.price ? esc(o.price) : '') + '</td>' +
            '<td class="' + tone(o.profit) + '">' + (o.profit ? signed(o.profit, c) : '') + '</td><td>' + (o.swap ? signed(o.swap, c) : '') + '</td><td>' + (o.commission || o.fee ? signed((o.commission || 0) + (o.fee || 0), c) : '') + '</td><td class="' + tone(n) + '"><b>' + (n ? signed(n, c) : '') + '</b></td></tr>'; }).join('') + '</tbody></table></div>';
    }
    $('adOps').innerHTML = h;
  }
  function exportCsv() {
    const cols = ['machine_id', 'at', 'ticket', 'magic', 'symbol', 'kind', 'entry', 'volume', 'price', 'profit', 'swap', 'commission', 'fee', 'position_id', 'order_id', 'comment'];
    const q = (v) => { const s = v == null ? '' : String(v); return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const text = '﻿' + cols.join(';') + '\n' + filteredOps().map((o) => cols.map((c) => q(o[c])).join(';')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = 'forexia-operations-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- plans publiés sur la page client ----------
  let myPlans = null, planEas = [], plansErr = '', planStatus = {}, planStatusErr = '';
  async function loadPlanStatus() {
    try { planStatus = Object.fromEntries((await C.listPlanStatus()).map((r) => [r.plan_id, r.tracker])); planStatusErr = ''; }
    catch (e) { if (e.code === 'auth') throw e; planStatusErr = /plan_status|PGRST|404|relation/i.test(e.message) ? 'La table du suiveur n\'existe pas encore dans Supabase : relancez supabase/schema.sql (SQL Editor, Run), puis contrôlez les FX dans Forexia.' : e.message; }
  }
  async function loadPlans() {
    try { [myPlans, planEas] = await Promise.all([C.listMyPlans(), C.listPlanEas().catch(() => []), loadPlanStatus()]); plansErr = ''; }
    catch (e) { if (e.code === 'auth') throw e; myPlans = []; plansErr = e.message; }
  }
  const liveOf = (id) => acts.filter((a) => a.plan_id === id && a.mode === 'auto' && !(a.desired === 'stop' && a.status === 'arrêté'));
  const planTitle = (id) => { const r = (myPlans || []).find((x) => x.id === id); return (r && r.data && r.data.title) || id; };
  /** Plans en Alerte ou Arrêt conseillé (suiveur), encore mis en avant ou avec des plans activés. */
  function trackerBad() {
    return Object.entries(planStatus).filter(([id, k]) => k && k.ready && (k.level === 'alert' || k.level === 'stop'))
      .filter(([id]) => { const r = (myPlans || []).find((x) => x.id === id); return !myPlans || (r && r.published) || liveOf(id).length; });
  }
/** Statut de survie (indice) : 🟢 vivante 70-100, 🟠 fragile 40-70, 🔴 en train de mourir sous 40. */
  const trkSurv = (k) => { const i = Number(k && k.index); return !Number.isFinite(i) ? null : i >= 70 ? { cls: 'alive', icon: '🟢', label: 'Vivante', txt: 'elle fait encore ce qu\'elle faisait dans son socle' } : i >= 40 ? { cls: 'fragile', icon: '🟠', label: 'Fragile', txt: 'elle s\'écarte de son socle : à surveiller' } : { cls: 'dying', icon: '🔴', label: 'En train de mourir', txt: 'elle ne fait plus ce qu\'elle faisait dans son socle' }; };
  const TRK_MEANING = { ok: 'La stratégie se comporte comme dans son socle : rien à faire.', watch: 'La stratégie commence à s\'écarter de son socle : à surveiller, pas encore d\'action.', alert: 'Écart net avec le socle : envisager de retirer la mise en avant.', stop: 'La stratégie ne marche plus comme dans son socle : arrêt conseillé.' };
  /** Robustesse du plan (mèches de minuit, mesurée par « 🎯 Requalifier » dans Forexia) : statut du suiveur, sinon fiche publiée. */
  function robBadge(r) {
    const st = planStatus[r.id], d = r.data || {}, x = (st && st.robust) || d.robustness;
    if (!x || x.score == null) return '<span class="ad-badge">⚪ non mesurée</span><small>Forexia : « 🎯 Requalifier » le FX</small>';
    const min = Number(x.min) || 70, cls = x.score >= min ? 'ok' : x.score >= min - 20 ? 'warn' : 'bad';
    return '<span class="ad-badge ' + cls + '" title="Part des simulations dont le résultat tient quand les mèches de minuit changent (démo / réel, courtiers). Seuil de publication : ' + min + ' %.">🧪 ' + x.score + ' %</span>' +
      '<small>' + (x.score >= min ? 'au-dessus du seuil (' + min + ' %)' : 'sous le seuil (' + min + ' %) : plan sensible aux mèches de minuit') + (x.at ? ' · ' + fdate(x.at) : '') + '</small>';
  }
  function trackerBadge(k) {
    if (k && !k.at && !k.error) k = null; // seulement la robustesse envoyée : pas encore de contrôle du suiveur
    if (!k) return '<span class="ad-badge">⚪ Non contrôlé</span><small>État inconnu : bouton « 🩺 Contrôler » (exécuteur du PC de simulation, onglet 🩺 Suiveur) ou, dans Forexia, fenêtre FX « 🩺 Contrôler les FX mis en avant »</small>';
    if (k.error) return '<span class="ad-badge warn">contrôle impossible</span><small>' + esc(k.error) + '</small>';
    if (!k.ready) return '<span class="ad-badge">pas encore jugé</span>';
    const sv = trkSurv(k), cls = sv ? { alive: 'ok', fragile: 'warn', dying: 'bad' }[sv.cls] : '';
    const tip = (k.reasons || []).join('\n') + (k.socleTxt ? '\nSocle : ' + k.socleTxt : '');
    const old = Date.now() - new Date(k.at).getTime() > 7 * 86400e3;
    return '<span class="ad-badge ' + cls + '" title="' + esc(tip) + '">' + esc(sv.icon + ' ' + sv.label + ' · ' + k.index + '/100') + '</span>' +
      '<small>' + esc(sv.txt) + '</small><small>Avis du suiveur : ' + esc(k.icon + ' ' + k.label) + ' — ' + esc(TRK_MEANING[k.level] || '') + '</small>' + ((k.reasons || []).length && k.level !== 'ok' ? '<small class="ad-trk-why">' + esc(k.reasons[0]) + '</small>' : '') + (old ? '<small><b>contrôle de plus de 7 jours : à refaire</b></small>' : '') + '<small>indice ' + k.index + (k.level !== 'ok' ? ' · depuis ' + esc(k.since) : '') + ' · contrôlé le ' + fdate(k.at) + (k.by === 'agent' ? ' par l\'agent' : '') + '</small>';
  }
  /** Les trois décisions de l'administrateur sur un plan. */
  function planActsHtml(id, compact) {
    const r = (myPlans || []).find((x) => x.id === id), n = liveOf(id).length, pub = !r || r.published;
    return '<div class="ad-ctl' + (compact ? ' ad-ctl-left' : '') + '">' + (compact ? '' : '<a class="cl-ghost small" href="client.html" target="_blank" rel="noopener">Voir</a>') +
      '<button type="button" class="cl-ghost small" data-trk="' + esc(id) + '" title="L\'exécuteur du suiveur (PC de simulation) contrôle ce plan dans la minute">🩺 Contrôler</button>' +
      '<button type="button" class="cl-ghost small" data-pact="feature|' + esc(id) + '">' + (pub ? 'Retirer la mise en avant' : 'Remettre en avant') + '</button>' +
      (n ? '<button type="button" class="cl-ghost small ad-danger" data-pact="stopall|' + esc(id) + '">Arrêter les ' + n + ' plan(s) en cours</button>' : '') +
      '<button type="button" class="cl-ghost small ad-danger" data-pact="delete|' + esc(id) + '">Supprimer</button></div>';
  }
  async function planAct(kind, id) {
    if (!myPlans) await loadPlans().catch(() => {});
    const name = '« ' + planTitle(id) + ' »', r = (myPlans || []).find((x) => x.id === id), running = liveOf(id);
    try {
      if (kind === 'feature') {
        const on = !!(r && !r.published);
        if (!confirm(on ? 'Remettre ' + name + ' en avant sur la page client ?' : 'Retirer la mise en avant de ' + name + ' ?\n\nLe plan n\'est plus proposé aux clients (plus de nouvelle activation). Les ' + running.length + ' plan(s) déjà en cours continuent, et le plan reste dans l\'onglet « Plans publiés ».')) return;
        await C.setPlanPublished(id, on);
        toast(on ? 'Plan remis en avant.' : 'Mise en avant retirée : le plan n\'est plus proposé aux clients.');
      } else if (kind === 'stopall') {
        if (!confirm('Arrêter les ' + running.length + ' plan(s) en cours de ' + name + ' ?\n\nL\'agent retire leur EA et ferme leurs positions.')) return;
        for (const a of running) await C.updateActivation(a.id, { desired: 'stop' });
        toast(running.length + ' plan(s) arrêté(s).');
      } else if (kind === 'delete') return unpublish([id]);
      await refresh(); await loadPlans(); renderPlans(); renderOverview();
    } catch (e) { toast(e.message); }
  }
  function renderPlans() {
    if (!myPlans) { $('adPlans').innerHTML = '<div class="cl-empty">Chargement…</div>'; return; }
    const live = (id) => liveOf(id).filter(actInAcc);
    let h = '<div class="cl-intro"><h1>Plans publiés</h1><p>Les FX mis en avant (⭐) dans Forexia et visibles sur la page client. Colonne <b>Suiveur</b> : la stratégie du plan est-elle encore vivante (contrôle « 🩺 » du FX dans Forexia, ou par l\'agent) ? ' +
      'Décisions : <b>Retirer la mise en avant</b> (plus proposé aux clients, les plans en cours continuent), <b>Arrêter les plans en cours</b> (EA retiré, positions fermées), <b>Supprimer</b> (plan et EA effacés ; pour le remettre, republiez le FX avec ⭐).</p></div>';
    if (plansErr) h += '<p class="cl-warn">' + esc(plansErr) + '</p>';
    if (planStatusErr) h += '<p class="cl-warn">Suiveur : ' + esc(planStatusErr) + '</p>';
    { const robOf = (r) => (planStatus[r.id] && planStatus[r.id].robust) || (r.data || {}).robustness;
      const low = (myPlans || []).filter((r) => r.published && robOf(r) && robOf(r).score != null && robOf(r).score < (Number(robOf(r).min) || 70)), none = (myPlans || []).filter((r) => r.published && !(robOf(r) && robOf(r).score != null));
      if (low.length) h += '<p class="cl-warn">🧪 ' + low.length + ' plan(s) mis en avant sous le seuil de robustesse : ' + low.map((r) => '« ' + esc((r.data || {}).title || r.id) + ' » (' + robOf(r).score + ' %)').join(', ') + '. Résultats sensibles aux mèches de minuit : à ajuster dans Forexia (« 🧪 Ajuster avec la robustesse », puis « 🎯 Requalifier » et republier).</p>';
      if (none.length) h += '<p class="ad-note">⚪ ' + none.length + ' plan(s) mis en avant sans robustesse mesurée : « 🎯 Requalifier » dans Forexia (l\'info arrive ici après la requalification ou un contrôle du suiveur).</p>'; }
    if (!myPlans.length) return void ($('adPlans').innerHTML = h + '<p class="ad-empty">Aucun plan publié.</p>');
    const surv = (r) => { const k = planStatus[r.id]; if (!k || k.error || !k.ready) return 'none'; return Number(k.index) >= 70 ? 'alive' : Number(k.index) >= 40 ? 'fragile' : 'dying'; };
    const q = V.pq.trim().toLowerCase();
    let list = myPlans.filter((r) => {
      const k = planStatus[r.id], d = r.data || {};
      if (q && ![d.title, r.id, d.pitch].some((x) => String(x || '').toLowerCase().includes(q))) return false;
      if (V.ppub === 'yes' && !r.published) return false;
      if (V.ppub === 'no' && r.published) return false;
      if (V.ptrk === 'bad') return k && k.ready && (k.level === 'alert' || k.level === 'stop');
      if (V.ptrk !== 'all' && surv(r) !== V.ptrk) return false;
      return true;
    });
    const idx = (r) => { const k = planStatus[r.id]; return k && k.ready ? Number(k.index) : 999; };
    if (V.psort === 'name') list.sort((a, b) => String((a.data || {}).title || a.id).localeCompare(String((b.data || {}).title || b.id), 'fr'));
    else if (V.psort === 'active') list.sort((a, b) => live(b.id).length - live(a.id).length);
    else if (V.psort === 'index') list.sort((a, b) => idx(a) - idx(b));
    else list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    h += '<div class="ad-filters"><label class="cl-field">Recherche<input type="search" data-vp="pq" value="' + esc(V.pq) + '" placeholder="nom du plan"></label>' +
      accSel('data-vp="acc"', V.acc) + '<label class="cl-field">Stratégie (suiveur)<select data-vp="ptrk">' + opt('all', V.ptrk, 'Toutes') + opt('alive', V.ptrk, '🟢 Vivante') + opt('fragile', V.ptrk, '🟠 Fragile') + opt('dying', V.ptrk, '🔴 En train de mourir') + opt('bad', V.ptrk, '🚨 Alerte ou arrêt conseillé') + opt('none', V.ptrk, '⚪ Non contrôlée') + '</select></label>' +
      '<label class="cl-field">Mise en avant<select data-vp="ppub">' + opt('all', V.ppub, 'Tous') + opt('yes', V.ppub, 'Mis en avant') + opt('no', V.ppub, 'Retirés de la mise en avant') + '</select></label>' +
      '<label class="cl-field">Trier<select data-vp="psort">' + opt('date', V.psort, 'Publication récente') + opt('name', V.psort, 'Nom') + opt('active', V.psort, 'Plans activés') + opt('index', V.psort, 'Indice du suiveur (le plus bas d\'abord)') + '</select></label></div>';
    h += '<div class="ad-sub"><h3>' + (list.length === myPlans.length ? myPlans.length + ' plan(s)' : list.length + ' plan(s) sur ' + myPlans.length) + '</h3><div class="ad-ctl"><button type="button" class="cl-ghost small" id="trkRunPlans">🩺 Contrôler tous les plans mis en avant</button><button type="button" class="cl-ghost small ad-danger" id="adPlansAll">Tout retirer</button></div></div>';
    if (!list.length) return void ($('adPlans').innerHTML = h + '<p class="ad-empty">Aucun plan ne correspond aux filtres.</p>');
    h += '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Plan</th><th>Publié le</th><th class="l">EA pour l\'agent</th><th>Dès</th><th>Plans activés</th><th class="l">Robustesse</th><th class="l">État de la stratégie (suiveur)</th><th></th></tr></thead><tbody>' +
      list.map((r) => {
        const d = r.data || {}, ea = planEas.find((x) => x.plan_id === r.id), n = live(r.id).length;
        return '<tr><td class="l"><b>' + esc(d.title || r.id) + '</b><small>' + esc(r.id) + (r.published ? '' : ' · <b>plus mis en avant</b>') + '</small></td><td>' + fdate(r.updated_at) + '</td>' +
          '<td class="l">' + (ea ? '<span class="ad-badge ok">Présent</span><small>' + esc(ea.fileName || '') + ' · ' + fdate(ea.updated_at) + '</small>' : '<span class="ad-badge warn">Absent</span><small>publié avant l\'étape 2 : à republier</small>') + '</td>' +
          '<td>' + (d.minCapital ? cur(d.minCapital, 'EUR') : '—') + '</td><td>' + (n ? '<b>' + n + '</b>' : '0') + '</td>' +
          '<td class="l">' + robBadge(r) + '</td><td class="l">' + trackerBadge(planStatus[r.id]) + '</td><td>' + planActsHtml(r.id) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    $('adPlans').innerHTML = h;
  }
  async function unpublish(ids) {
    const running = acts.filter((a) => ids.includes(a.plan_id) && a.mode === 'auto' && !(a.desired === 'stop' && a.status === 'arrêté'));
    const names = ids.map((id) => { const r = myPlans.find((x) => x.id === id); return '« ' + ((r && r.data && r.data.title) || id) + ' »'; });
    let msg = (ids.length === 1 ? 'Retirer ' + names[0] + ' de la page client ?' : 'Retirer les ' + ids.length + ' plans publiés de la page client ?') +
      '\n\nLe plan et son EA pour l\'agent sont effacés en ligne. Le FX reste dans Forexia : vous pourrez le republier avec ⭐.';
    if (running.length) msg += '\n\n' + running.length + ' plan(s) activé(s) utilisent ce(s) plan(s) : ils seront ARRÊTÉS (EA retiré, positions fermées).';
    if (!confirm(msg)) return;
    try {
      for (const a of running) await C.updateActivation(a.id, { desired: 'stop' });
      for (const id of ids) await C.deletePlan(id);
      toast(ids.length === 1 ? 'Plan retiré de la page client.' : ids.length + ' plans retirés de la page client.');
      await refresh(); await loadPlans(); renderPlans();
    } catch (e) { toast(e.message); }
  }
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest && ev.target.closest('[data-pact]');
    if (!b) return;
    const i = b.dataset.pact.indexOf('|');
    planAct(b.dataset.pact.slice(0, i), b.dataset.pact.slice(i + 1));
  });
  $('adPlans').addEventListener('change', (ev) => {
    const f = ev.target.closest('[data-vp]'); if (!f || f.dataset.vp === 'pq') return;
    V[f.dataset.vp] = f.value; if (f.dataset.vp === 'acc') V.mid = ''; saveV(); renderPlans();
  });
  $('adPlans').addEventListener('input', (ev) => {
    const f = ev.target.closest('[data-vp="pq"]'); if (!f) return;
    V.pq = f.value; saveV(); clearTimeout(renderPlans.t);
    renderPlans.t = setTimeout(() => { const pos = f.selectionStart; renderPlans(); const i = document.querySelector('#adPlans [data-vp="pq"]'); if (i) { i.focus(); i.setSelectionRange(pos, pos); } }, 250);
  });
  $('adPlans').addEventListener('click', async (ev) => {
    if (ev.target.id === 'trkRunPlans') { try { if (!trkCtl) await loadTracker(); await trackerRequest(null); } catch (e) { toast(e.message); } return; }
    const u = ev.target.closest('[data-unpub]');
    if (u) return unpublish([u.dataset.unpub]);
    if (ev.target.id === 'adPlansAll') return unpublish(myPlans.map((r) => r.id));
  });

  // ---------- documentation : commandes du nouveau compte ----------
  function renderDocCmds() {
    const inst = ($('docInst').value || 'compte2').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30) || 'compte2';
    const term = $('docTerm').value.trim() || 'C:\\...\\terminal64.exe', port = $('docPortable').checked;
    $('docCmd1').textContent = 'demarrer-agent.bat --instance ' + inst + ' --terminal "' + term + '"' + (port ? ' --portable' : '');
    $('docCmd2').textContent = 'py -3.12 forexia_agent.py --instance ' + inst + ' --demarrage-auto';
    document.querySelectorAll('.doc-inst').forEach((x) => { x.textContent = inst; });
    document.querySelectorAll('.doc-email').forEach((x) => { x.textContent = 'agent-' + inst.toLowerCase() + '@forexia.app'; });
    document.querySelectorAll('.doc-login').forEach((x) => { x.textContent = 'agent-' + inst.toLowerCase(); });
    document.querySelectorAll('.doc-port').forEach((x) => { x.hidden = !port; });
  }
  ['docInst', 'docTerm', 'docPortable'].forEach((id) => $(id).addEventListener('input', renderDocCmds));
  $('docPortable').addEventListener('change', renderDocCmds);
  $('adDoc').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-copy]');
    if (!b) return;
    try { await navigator.clipboard.writeText($(b.dataset.copy).textContent); toast('Commande copiée.'); } catch (e) { toast('Sélectionnez la commande et copiez-la (Ctrl+C).'); }
  });
  renderDocCmds();

  // ---------- suiveur automatique (exécuteur du PC de simulation, mcp/suiveur.js) ----------
  const TRK_CTL = 'admin.tracker', TRK_WK = 'admin.trackerWorker';
  const TRK_RULES = { minLevel: 'alert', drop: 15, below: 40, robust: 70, errors: true, losses: 3, ddPct: 70 };
  const DAYS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
  let trkCtl = null, trkWk = null, trkErr = '';
  async function loadTracker() {
    try { const [c, w] = await Promise.all([C.getKv(TRK_CTL), C.getKv(TRK_WK)]); trkCtl = (c && c.data) || {}; trkWk = (w && w.data) || null; trkErr = ''; }
    catch (e) { if (e.code === 'auth') throw e; trkErr = e.message; trkCtl = trkCtl || {}; }
  }
  async function saveCtl(patch) {
    const cur = ((await C.getKv(TRK_CTL)) || {}).data || {};
    trkCtl = Object.assign({}, cur, patch);
    await C.putKv(TRK_CTL, trkCtl);
  }
  async function trackerRequest(ids) {
    await saveCtl({ request: { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), ids: ids || null } });
    toast(ids ? 'Contrôle demandé : l\'exécuteur le lance dans la minute.' : 'Suiveur demandé pour tous les plans mis en avant : l\'exécuteur le lance dans la minute.');
    renderTracker(); if (view === 'plans') renderPlans();
  }
  const wkOnline = () => trkWk && trkWk.seenAt && Date.now() - new Date(trkWk.seenAt).getTime() < 3 * 60e3;
  function renderTracker() {
    const c = trkCtl || {}, sc = Object.assign({ on: false, days: [1, 2, 3, 4, 5], time: '07:15' }, c.schedule || {}), R = Object.assign({}, TRK_RULES, c.rules || {}), w = trkWk, L = w && w.last;
    const pend = c.request && (!w || w.lastRequest !== c.request.id);
    let h = '<div class="cl-intro"><h1>🩺 Suiveur automatique</h1><p>Le suiveur vérifie que la stratégie de chaque plan mis en avant fait encore ce qu\'elle faisait dans son socle. Il tourne sur le <b>PC de simulation</b> (données et MT5), par l\'<b>exécuteur</b> (<code>demarrer-suiveur.bat</code>) : lancez-le d\'ici, programmez-le, et choisissez quand être alerté.</p></div>';
    if (trkErr) h += '<p class="cl-warn">' + esc(trkErr) + '</p>';
    // état de l'exécuteur
    h += '<article class="ad-card ad-trk"><h2>Exécuteur ' + (wkOnline() ? '<span class="ad-badge ok">en ligne</span>' : w ? '<span class="ad-badge bad">hors ligne</span>' : '<span class="ad-badge">jamais vu</span>') + '</h2>';
    if (w) h += '<p class="ad-muted">PC ' + esc(w.host || '?') + ' · version ' + esc(w.version || '?') + ' · vu ' + ago(w.seenAt) + (w.nextRun ? ' · prochain contrôle programmé : <b>' + fdate(w.nextRun) + '</b>' : '') + '</p>';
    if (!wkOnline()) h += '<p class="cl-warn">' + (w ? 'L\'exécuteur ne répond plus : le PC de simulation est-il allumé ? Le gardien le relance toutes les 5 minutes.' : 'Pas encore installé : sur le PC de simulation, <code>git pull</code> puis double-clic sur <code>demarrer-suiveur.bat</code> (dossier C:\\Forexia-trading), e-mail et mot de passe de ce compte admin (une seule fois). Le gardien le relance ensuite tout seul.') + '</p>';
    if (w && w.running) h += '<p><b>⏳ Contrôle en cours</b> (' + esc(w.running.why) + ', depuis ' + ago(w.running.since) + ')…</p>';
    else if (pend) h += '<p><b>⏳ Demande envoyée ' + ago(c.request.at) + '</b> : en attente de l\'exécuteur' + (wkOnline() ? ' (moins d\'une minute)' : '') + '.</p>';
    h += '<div class="ad-ctl ad-ctl-left"><button type="button" class="cl-primary" id="trkRun">🩺 Lancer maintenant (tous les plans mis en avant)</button></div>';
    if (L) {
      h += '<h3>Dernier contrôle : ' + fdate(L.at) + ' <span class="ad-muted">(' + esc(L.why || '') + (L.secs != null ? ', ' + L.secs + ' s' : '') + ')</span> ' + (L.ok ? '<span class="ad-badge ok">réussi</span>' : '<span class="ad-badge bad">échec</span>') + '</h3>';
      if (!L.ok) h += '<p class="cl-warn">' + esc(L.error || '') + '</p>';
      else if (!L.results || !L.results.length) h += '<p class="ad-muted">' + esc(L.note || 'Aucun FX contrôlé.') + '</p>';
      else h += '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Plan</th><th class="l">Statut</th><th class="l">Avis du suiveur</th><th>Indice</th><th></th></tr></thead><tbody>' +
        L.results.map((r) => '<tr><td class="l"><b>' + esc(planTitle(r.id) !== r.id ? planTitle(r.id) : r.name || r.id) + '</b></td><td class="l">' + (r.error ? '<span class="ad-badge warn">contrôle impossible</span><small>' + esc(r.error) + '</small>' : esc(r.status || '—')) + '</td><td class="l">' + esc(r.level || '') + (r.since && !/Normal/.test(r.level || '') ? '<small>depuis ' + esc(r.since) + '</small>' : '') + '</td><td>' + (r.index != null ? r.index : '—') + '</td>' +
          '<td><button type="button" class="cl-ghost small" data-trk="' + esc(r.id) + '">Recontrôler</button></td></tr>').join('') + '</tbody></table></div>' + (L.alerts ? '<p class="ad-muted">' + L.alerts + ' alerte(s) créée(s) : onglet 🔔 Alertes.</p>' : '');
    }
    h += '</article>';
    // programmation
    h += '<article class="ad-card ad-trk"><h2>Programmation</h2><label class="ad-gen-check"><input type="checkbox" id="trkOn"' + (sc.on ? ' checked' : '') + '> Contrôler automatiquement tous les plans mis en avant</label>' +
      '<div class="ad-trk-row"><span>Jours :</span>' + DAYS.map((d, i) => '<label class="ad-day"><input type="checkbox" data-day="' + (i + 1) + '"' + (sc.days.map(Number).includes(i + 1) ? ' checked' : '') + '>' + d + '</label>').join('') + '</div>' +
      '<div class="ad-trk-row"><label class="cl-field">Heure (heure du PC de simulation)<input type="time" id="trkTime" value="' + esc(sc.time) + '"></label></div>' +
      '<p class="ad-muted">Conseil : un contrôle par jour ouvré, tôt le matin (les bougies de la veille sont closes). Le PC de simulation doit être allumé à cette heure ; sinon le contrôle est fait dès son retour dans la journée.</p>' +
      '<button type="button" class="cl-primary small" id="trkSchedSave">Enregistrer la programmation</button></article>';
    // règles d'alerte
    const sel = (v) => ['watch', 'alert', 'stop'].map((k) => '<option value="' + k + '"' + (v === k ? ' selected' : '') + '>' + { watch: '👀 Surveillance ou pire', alert: '🚨 Alerte ou pire', stop: '⏹ Arrêt conseillé seulement' }[k] + '</option>').join('');
    const nb = (id, v, hint) => '<label class="cl-field">' + hint + '<input type="number" min="0" step="1" id="' + id + '" value="' + esc(v) + '"></label>';
    h += '<article class="ad-card ad-trk"><h2>Règles d\'alerte</h2><p class="ad-muted">Les alertes arrivent dans l\'onglet 🔔 Alertes et par e-mail si activé. 0 = règle désactivée. Une même alerte n\'est jamais envoyée deux fois.</p>' +
      '<h3>Stratégie (suiveur)</h3><div class="ad-trk-grid"><label class="cl-field">Alerter quand l\'avis du suiveur passe à<select id="trkMin">' + sel(R.minLevel) + '</select></label>' +
      nb('trkDrop', R.drop, 'Baisse de l\'indice d\'au moins (points, d\'un contrôle au suivant)') + nb('trkBelow', R.below, 'Indice qui passe sous') + nb('trkRob', R.robust, 'Robustesse (mèches de minuit) sous (%)') +
      '<label class="ad-gen-check"><input type="checkbox" id="trkErrOn"' + (R.errors ? ' checked' : '') + '> Signaler un contrôle impossible (MT5 fermé, données manquantes…)</label></div>' +
      '<h3>Plans réels (comptes de trading, vérifiés toutes les 10 minutes)</h3><div class="ad-trk-grid">' + nb('trkLoss', R.losses, 'Pertes de suite') + nb('trkDd', R.ddPct, 'Baisse en cours (% de la perte maximale du plan)') + '</div>' +
      '<p class="ad-muted">Exemple : perte maximale du plan 50 % et règle 70 % → alerte quand le plan a perdu 35 % de son capital (positions ouvertes comprises), alerte rouge à 45 %.</p>' +
      '<button type="button" class="cl-primary small" id="trkRulesSave">Enregistrer les règles</button></article>';
    $('adTracker').innerHTML = h;
  }
  document.addEventListener('click', async (ev) => {
    const one = ev.target.closest && ev.target.closest('[data-trk]');
    if (!one) return;
    try { if (!trkCtl) await loadTracker(); await trackerRequest([one.dataset.trk]); } catch (e) { toast(e.message); }
  });
  $('adTracker').addEventListener('click', async (ev) => {
    const t = ev.target;
    try {
      if (t.id === 'trkRun') return await trackerRequest(null);
      if (t.id === 'trkSchedSave') {
        const days = Array.from(document.querySelectorAll('[data-day]:checked')).map((x) => Number(x.dataset.day));
        if ($('trkOn').checked && !days.length) return toast('Choisissez au moins un jour.');
        await saveCtl({ schedule: { on: $('trkOn').checked, days: days, time: $('trkTime').value || '07:15' } });
        toast($('trkOn').checked ? 'Programmation enregistrée : l\'exécuteur la prend en compte dans la minute.' : 'Programmation coupée.'); renderTracker();
      }
      if (t.id === 'trkRulesSave') {
        const n = (id) => Math.max(0, Number($(id).value) || 0);
        await saveCtl({ rules: { minLevel: $('trkMin').value, drop: n('trkDrop'), below: n('trkBelow'), robust: n('trkRob'), errors: $('trkErrOn').checked, losses: n('trkLoss'), ddPct: n('trkDd') } });
        toast('Règles d\'alerte enregistrées.'); renderTracker();
      }
    } catch (e) { toast(e.message); }
  });

  // ---------- alertes ----------
  let alerts = [], prefs = null, alertsErr = '';
  async function loadAlerts() {
    try { alerts = await C.listAlerts(200); alertsErr = ''; } catch (e) { if (e.code === 'auth') throw e; alerts = []; alertsErr = e.message; }
    const n = alerts.filter((a) => !a.read_at).length;
    $('adAlCount').textContent = n; $('adAlCount').hidden = !n;
    document.title = (n ? '(' + n + ') ' : '') + 'Forexia — Administration';
  }
  const LEVEL = { bad: ['bad', 'Critique'], warn: ['warn', 'Avertissement'], info: ['info', 'Info'] };
  /** Alerte dans les filtres : celles d'un compte suivent le filtre de comptes, les autres (demandes, suiveur…) restent. */
  const alertOk = (a, q) => (V.alv === 'all' || a.level === V.alv) && (V.akind === 'all' || a.kind === V.akind) && (!V.aunread || !a.read_at) &&
    (!a.machine_id || !machOf(a.machine_id) || accOk(machOf(a.machine_id), V.acc)) && (!q || [a.title, a.body].some((x) => String(x || '').toLowerCase().includes(q)));
  function renderAlerts() {
    const p = prefs || { email: '', email_on: false, email_levels: ['bad', 'warn'] }, lv = (k) => (p.email_levels || []).includes(k);
    const byM = new Map(machines.map((m) => [m.id, m.name || m.id]));
    let h = '<div class="cl-intro"><h1>Alertes</h1><p>Ce que l\'agent et la base signalent : plans lancés, arrêtés, en erreur ou bloqués, ordres trop petits, nouvelle version d\'un EA, marge basse, MT5 injoignable, machine silencieuse, nouvelle demande d\'un client.</p></div>';
    if (alertsErr) h += '<p class="cl-warn">' + esc(/alerts|schema/.test(alertsErr) ? 'Alertes indisponibles : exécutez à nouveau supabase/schema.sql dans Supabase.' : alertsErr) + '</p>';
    h += '<details class="ad-card ad-mail"' + (p.email_on ? '' : ' open') + '><summary><b>✉️ Recevoir les alertes par e-mail</b> ' + (p.email_on ? '<span class="ad-badge ok">activé · ' + esc(p.email) + '</span>' : '<span class="ad-badge">désactivé</span>') + '</summary>' +
      '<div class="ad-mail-row"><label class="cl-field">Adresse e-mail<input id="adMail" type="email" value="' + esc(p.email || '') + '" placeholder="votre adresse"></label>' +
      '<label class="ad-gen-check"><input type="checkbox" id="adMailOn"' + (p.email_on ? ' checked' : '') + '> Envoyer</label>' +
      '<span class="ad-mail-lv">Niveaux : <label><input type="checkbox" data-lv="bad"' + (lv('bad') ? ' checked' : '') + '> Critiques</label><label><input type="checkbox" data-lv="warn"' + (lv('warn') ? ' checked' : '') + '> Avertissements</label><label><input type="checkbox" data-lv="info"' + (lv('info') ? ' checked' : '') + '> Infos</label></span>' +
      '<button type="button" class="cl-primary small" id="adMailSave">Enregistrer</button><button type="button" class="cl-ghost small" id="adMailTest">Envoyer un test</button></div>' +
      '<ol class="ad-mail-help"><li>Créez un compte gratuit sur <a href="https://resend.com" target="_blank" rel="noopener">resend.com</a> <b>avec l\'adresse qui doit recevoir les alertes</b> (sans domaine à vous, Resend n\'envoie qu\'à cette adresse).</li>' +
      '<li>Resend → API Keys → Create API Key → copiez la clé (<code>re_…</code>).</li>' +
      '<li>Supabase → SQL Editor : <code>select vault.create_secret(\'re_VOTRE_CLE\', \'resend_api_key\');</code> → Run (une seule fois ; la clé reste chiffrée dans Supabase, jamais dans la page).</li>' +
      '<li>Ici : votre adresse, cochez « Envoyer », choisissez les niveaux, Enregistrer, puis « Envoyer un test » (regardez aussi les indésirables).</li></ol></details>';
    const unread = alerts.filter((a) => !a.read_at).length;
    const KIND = { tracker: '🩺 Suiveur', plan: '📈 Plans', machine: '🖥 Machines', request: '🙋 Demandes clients', cluster: '🖧 Gardiens des PC', silence: '⚫ PC ou machine silencieux', test: 'Test' };
    const kinds = [...new Set(alerts.map((a) => a.kind).filter(Boolean))].sort();
    const q = V.aq.trim().toLowerCase();
    const shown = alerts.filter((a) => alertOk(a, q));
    const old = alerts.filter((a) => a.read_at && Date.now() - new Date(a.at).getTime() > 7 * 86400e3);
    h += '<div class="ad-filters">' + accSel('data-va="acc"', V.acc) + '<label class="cl-field">Niveau<select data-va="alv">' + opt('all', V.alv, 'Tous') + opt('bad', V.alv, 'Critiques') + opt('warn', V.alv, 'Avertissements') + opt('info', V.alv, 'Infos') + '</select></label>' +
      '<label class="cl-field">Type<select data-va="akind">' + opt('all', V.akind, 'Tous') + kinds.map((k) => opt(k, V.akind, esc(KIND[k] || k))).join('') + '</select></label>' +
      '<label class="cl-field">Recherche<input type="search" data-va="aq" value="' + esc(V.aq) + '" placeholder="plan, machine, mot…"></label>' +
      '<label class="ad-gen-check"><input type="checkbox" data-va="aunread"' + (V.aunread ? ' checked' : '') + '> Non lues seulement</label></div>';
    h += '<div class="ad-sub"><h3>' + (shown.length === alerts.length ? alerts.length + ' alerte(s)' : shown.length + ' alerte(s) sur ' + alerts.length) + (unread ? ' · ' + unread + ' non lue(s)' : '') + '</h3><div class="ad-ctl">' +
      (unread ? '<button type="button" class="cl-ghost small" id="adAlRead">Tout marquer comme lu</button>' : '') +
      (old.length ? '<button type="button" class="cl-ghost small" id="adAlOld">🧹 Effacer les lues de plus de 7 jours (' + old.length + ')</button>' : '') +
      (shown.length && shown.length < alerts.length ? '<button type="button" class="cl-ghost small ad-danger" id="adAlShown">Effacer les ' + shown.length + ' affichées</button>' : '') + '</div></div>';
    if (!alerts.length) h += '<p class="ad-empty">Aucune alerte pour l\'instant.</p>';
    else if (!shown.length) h += '<p class="ad-empty">Aucune alerte ne correspond aux filtres.</p>';
    else h += '<ul class="ad-alist">' + shown.map((a) => { const [cls, txt] = LEVEL[a.level] || LEVEL.info;
      return '<li class="' + cls + (a.read_at ? '' : ' unread') + '"><div class="ad-al-head"><span class="ad-badge ' + cls + '">' + txt + '</span><b>' + esc(a.title) + '</b><span class="ad-muted">' + fdate(a.at) +
        (a.machine_id ? ' · ' + esc(byM.get(a.machine_id) || a.machine_id) : '') + (a.emailed_at ? ' · ✉️' : '') + '</span></div>' + (a.body ? '<p>' + esc(a.body) + '</p>' : '') + '</li>'; }).join('') + '</ul>';
    $('adAlerts').innerHTML = h;
  }
  $('adAlerts').addEventListener('change', (ev) => {
    const f = ev.target.closest('[data-va]'); if (!f || f.dataset.va === 'aq') return;
    V[f.dataset.va] = f.type === 'checkbox' ? f.checked : f.value; saveV(); renderAlerts();
  });
  $('adAlerts').addEventListener('input', (ev) => {
    const f = ev.target.closest('[data-va="aq"]'); if (!f) return;
    V.aq = f.value; saveV(); clearTimeout(renderAlerts.t);
    renderAlerts.t = setTimeout(() => { const pos = f.selectionStart; renderAlerts(); const i = document.querySelector('#adAlerts [data-va="aq"]'); if (i) { i.focus(); i.setSelectionRange(pos, pos); } }, 250);
  });
  $('adAlerts').addEventListener('click', async (ev) => {
    const id = ev.target.id;
    if (id === 'adAlOld' || id === 'adAlShown') {
      const q = V.aq.trim().toLowerCase();
      const L = id === 'adAlOld' ? alerts.filter((a) => a.read_at && Date.now() - new Date(a.at).getTime() > 7 * 86400e3)
        : alerts.filter((a) => alertOk(a, q));
      if (!L.length || !confirm('Effacer ' + L.length + ' alerte(s) ? (définitif)')) return;
      try { await C.deleteAlerts(L.map((a) => a.id)); await loadAlerts(); renderAlerts(); toast(L.length + ' alerte(s) effacée(s).'); } catch (e) { toast(e.message); }
      return;
    }
    if (id === 'adAlRead') { try { await C.markAlertsRead(); await loadAlerts(); renderAlerts(); } catch (e) { toast(e.message); } }
    if (id === 'adMailSave' || id === 'adMailTest') {
      const email = $('adMail').value.trim(), levels = Array.from(document.querySelectorAll('[data-lv]:checked')).map((x) => x.dataset.lv);
      if ($('adMailOn').checked && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return toast('Adresse e-mail invalide.');
      try {
        prefs = { email: email, email_on: $('adMailOn').checked, email_levels: levels.length ? levels : ['bad'] };
        await C.putAdminPrefs(prefs);
        if (id === 'adMailTest') {
          if (!prefs.email_on) return toast('Cochez « Envoyer » puis réessayez.');
          await C.addAlert({ key: 'test:' + Date.now(), kind: 'test', level: prefs.email_levels[0], title: 'Test des alertes Forexia', body: 'Si vous lisez ce message, les alertes par e-mail fonctionnent.' });
          await loadAlerts(); renderAlerts();
          const t = alerts.find((a) => a.kind === 'test');
          toast(t && t.emailed_at ? 'Test envoyé à ' + email + ' (vérifiez aussi les indésirables).' : 'Alerte de test créée, mais pas d\'e-mail : clé Resend absente du Vault, ou script SQL à relancer.');
        } else { toast('Préférences enregistrées.'); renderAlerts(); }
      } catch (e) { toast(/admin_prefs|schema/.test(e.message) ? 'Exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message); }
    }
  });


  // ---------- cluster (gardiens des PC : bridge/forexia_gardien.py) ----------
  let hosts = [], hostsErr = '', clSent = {};
  const HOST_ONLINE_S = 120, HOST_LOST_S = 300;
  const hostAge = (h) => (Date.now() - new Date(h.updated_at).getTime()) / 1000;
  const hostState = (h) => hostAge(h) > HOST_LOST_S ? 'lost' : hostAge(h) > HOST_ONLINE_S ? 'late' : (h.data && h.data.state) || 'ok';
  const ST = { ok: ['ok', '🟢 Tout va bien'], warn: ['warn', '🟠 À surveiller'], bad: ['bad', '🔴 Problème'], late: ['warn', '⏳ En retard'], lost: ['bad', '⚫ Injoignable'] };
  const ROLE = { trading: '📈 Trading', simulation: '🧪 Simulation', dev: '🧠 Développement' };
  const fdur = (s) => { s = Math.round(s || 0); return s < 3600 ? Math.floor(s / 60) + ' min' : s < 86400 ? Math.floor(s / 3600) + ' h ' + String(Math.floor(s % 3600 / 60)).padStart(2, '0') : Math.floor(s / 86400) + ' j ' + Math.floor(s % 86400 / 3600) + ' h'; };
  async function loadHosts() {
    try { hosts = (await C.listKvPrefix('cluster.host.')).filter((h) => h.data); hostsErr = ''; } catch (e) { if (e.code === 'auth') throw e; hosts = []; hostsErr = e.message; }
    hosts.sort((a, b) => String(a.data.name).localeCompare(String(b.data.name)));
    const n = hosts.filter((h) => ['bad', 'lost'].includes(hostState(h))).length;
    $('adClCount').textContent = n; $('adClCount').hidden = !n;
  }
  async function hostCmd(id, cmd, arg) {
    const c = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), cmd: cmd, arg: arg || null, at: new Date().toISOString() };
    await C.putKv('cluster.cmd.' + id, c);
    clSent[id] = c;
    toast('Commande envoyée : le gardien l\'exécute dans les 30 secondes.');
    renderCluster();
  }
  const CMD_TXT = { etat: 'État', relancer: 'Relancer les agents', mt5: 'Rouvrir MT5', maj: 'Mettre à jour les agents', majgardien: 'Mettre à jour le gardien', pause: 'Pause des réparations', reprendre: 'Reprise des réparations', redemarrer: 'Redémarrer le PC', claude: 'Relancer l\'agent Claude' };
  function hostCard(h) {
    const d = h.data, id = d.id || h.key.slice(13), s = hostState(h), [cls, txt] = ST[s] || ST.ok, sy = d.system || {};
    const online = s !== 'lost' && s !== 'late';
    let x = '<article class="ad-card ad-host ' + cls + '"><div class="ad-host-head"><h2>🖥 ' + esc(d.name || id) + '</h2><span class="ad-badge">' + esc(ROLE[d.role] || d.role || '') + '</span><span class="ad-badge ' + cls + '">' + txt + '</span>' +
      (d.paused ? '<span class="ad-badge warn">⏸ réparations en pause</span>' : '') + '<span class="ad-muted">vu ' + ago(h.updated_at) + ' · gardien ' + esc(d.version || '?') + (d.telegram ? ' · ✈️ Telegram' : '') + '</span></div>';
    if (s === 'lost') x += '<p class="cl-warn">Le gardien ne donne plus de nouvelles depuis ' + ago(h.updated_at) + ' : PC éteint, redémarré ou sans Internet. Les positions restent chez le courtier avec leurs stops, mais les EA ne tournent plus. Une alerte a été créée (e-mail / Telegram si activés).</p>';
    const kpi = [];
    if (sy.uptimeS != null) kpi.push(['Allumé depuis', fdur(sy.uptimeS), sy.uptimeS < 600 ? 'warn' : '']);
    if (sy.memPct != null) kpi.push(['Mémoire', sy.memPct + ' %' + (sy.memTotalGb ? ' de ' + Math.round(sy.memTotalGb) + ' Go' : ''), sy.memPct > 92 ? 'bad' : sy.memPct > 80 ? 'warn' : '']);
    if (sy.diskFreeGb != null) kpi.push(['Disque libre', Math.round(sy.diskFreeGb) + ' Go', sy.diskFreeGb < 5 ? 'bad' : sy.diskFreeGb < 20 ? 'warn' : '']);
    kpi.push(['Mise à jour Windows', sy.rebootPending ? 'redémarrage en attente' : 'rien en attente', sy.rebootPending ? 'warn' : '']);
    x += '<div class="ad-host-kpi">' + kpi.map((k) => '<div class="' + k[2] + '"><small>' + k[0] + '</small><b>' + esc(k[1]) + '</b></div>').join('') + '</div>';
    const comps = (d.components || []).filter((c) => c.kind !== 'agent' || V.acc === 'all' || (V.acc === 'real') === (c.tradeMode === 'réel'));
    if (comps.length) {
      const yn = (v, a, b) => v == null ? '<span class="ad-muted">—</span>' : v ? '<span class="ad-ok">' + a + '</span>' : '<span class="ad-ko">' + b + '</span>';
      x += '<div class="cl-table-wrap"><table class="cl-table ad-table"><thead><tr><th class="l">Compte</th><th class="l">État</th><th>Agent</th><th>MT5</th><th>Courtier</th><th>Algo Trading</th><th>Nouvelles</th><th>Positions</th><th></th></tr></thead><tbody>' +
        comps.map((c) => { const [cc] = ST[c.state] || ST.ok; return '<tr><td class="l"><b>' + esc(c.name) + '</b>' + (c.tradeMode ? '<small>' + esc(c.tradeMode) + (c.agentVersion ? ' · agent ' + esc(c.agentVersion) : '') + '</small>' : '') + '</td>' +
          '<td class="l"><span class="ad-badge ' + cc + '">' + (ST[c.state] || ST.ok)[1].split(' ')[0] + '</span> ' + esc(c.detail) + '</td>' +
          '<td>' + yn(c.agentRunning, 'en marche', 'arrêté') + '</td><td>' + yn(c.mt5Running, 'ouvert', 'fermé') + '</td><td>' + yn(c.connected, 'connecté', 'déconnecté') + '</td><td>' + yn(c.algoTrading, 'autorisé', 'coupé') + '</td>' +
          '<td>' + (c.ageS != null ? (c.ageS < 90 ? c.ageS + ' s' : fdur(c.ageS)) : '—') + '</td><td>' + (c.positions != null ? c.positions : '—') + '</td>' +
          '<td class="ad-host-acts">' + (online && c.kind === 'claude' ? '<button type="button" class="cl-ghost small" data-hc="' + esc(id) + '|claude">♻ Relancer</button>' : online ? '<button type="button" class="cl-ghost small" data-hc="' + esc(id) + '|relancer|' + esc(c.instance || 'principal') + '">♻ Agent</button>' + (c.mt5Running ? '' : '<button type="button" class="cl-ghost small" data-hc="' + esc(id) + '|mt5|' + esc(c.instance || 'principal') + '">▶ MT5</button>') : '') + '</td></tr>'; }).join('') + '</tbody></table></div>';
    } else if ((d.components || []).some((c) => c.kind === 'agent')) x += '<p class="ad-muted">Aucun compte de ce type sur ce PC (filtre « Comptes »).</p>';
    else if (d.role === 'trading') x += '<p class="ad-muted">Aucun agent MT5 trouvé sur ce PC (fichiers %APPDATA%\\Forexia\\agent*.json).</p>';
    if ((d.checks || []).length) x += '<ul class="ad-host-checks">' + d.checks.map((c) => '<li class="' + c[0] + '">' + (c[0] === 'bad' ? '🔴 ' : '🟠 ') + esc(c[1]) + '</li>').join('') + '</ul>';
    // commandes
    const sent = clSent[id], lc = d.lastCmd, pend = sent && (!lc || lc.id !== sent.id);
    if (pend) x += '<p><b>⏳ « ' + esc(CMD_TXT[sent.cmd] || sent.cmd) + ' » envoyé ' + ago(sent.at) + '</b> : en attente du gardien' + (online ? ' (moins de 30 s)' : ' — il est injoignable, la commande sera ignorée si elle a plus de 10 minutes à son retour') + '.</p>';
    else if (lc) x += '<p class="ad-host-last ' + (lc.ok ? 'ok' : 'bad') + '"><b>Dernière commande :</b> ' + esc(CMD_TXT[lc.cmd] || lc.cmd) + ' · ' + fdate(lc.at) + ' · ' + (lc.ok ? '✔ ' : '✖ ') + esc(String(lc.msg || '').split('\n')[0]) + '</p>';
    const b = (cmd, label, extra) => '<button type="button" class="' + (extra || 'cl-ghost') + ' small" data-hc="' + esc(id) + '|' + cmd + '"' + (online ? '' : ' disabled') + '>' + label + '</button>';
    x += '<div class="ad-ctl ad-ctl-left">' + b('etat', '🔄 Relevé maintenant') + b('relancer', '♻ Relancer tous les agents') + b('maj', '⬆ Mettre à jour les agents') + b('majgardien', '⬆ Mettre à jour le gardien') +
      (d.paused ? b('reprendre', '▶ Reprendre les réparations') : b('pause', '⏸ Pause des réparations')) + b('redemarrer', '🔁 Redémarrer le PC', 'cl-ghost ad-danger') +
      (s === 'lost' ? '<button type="button" class="cl-ghost small ad-danger" data-hforget="' + esc(h.key) + '">🗑 Oublier ce PC</button>' : '') + '</div>';
    const A = d.actions || [];
    if (A.length) x += '<details class="ad-host-log"><summary>Journal du gardien (' + A.length + ')</summary><ul>' + A.map((a) => '<li class="' + (a.ok ? '' : 'bad') + '"><span class="ad-muted">' + fdate(a.at) + '</span> ' + esc(a.txt) + '</li>').join('') + '</ul></details>';
    return x + '</article>';
  }
  function renderCluster() {
    const p = prefs || {}, lv = (k) => (p.tg_levels || ['bad', 'warn']).includes(k);
    let h = '<div class="cl-intro"><h1>🖧 Cluster</h1><p>Les PC de Forexia, chacun surveillé par son <b>gardien</b> : il vérifie toutes les 30 secondes le PC, MT5 et les agents, répare tout seul ce qui est sans risque (agent arrêté ou figé, MT5 fermé) et prévient ici, par e-mail et sur Telegram. Il ne ferme jamais une position, n\'arrête jamais un plan et ne change ni levier ni EA. Si un PC s\'éteint, c\'est la base qui le remarque (contrôle toutes les 5 minutes).</p></div>';
    if (hostsErr) h += '<p class="cl-warn">' + esc(hostsErr) + '</p>';
    if (!hosts.length) h += '<article class="ad-card"><h2>Aucun PC relié pour l\'instant</h2><ol class="ad-mail-help"><li>Sur le PC de trading, dans <code>C:\\ForexiaAgent</code> : double-clic sur <code>mettre-a-jour-agents.bat</code> (il télécharge le gardien), puis double-clic sur <code>installer-gardien.bat</code>.</li>' +
      '<li>Il demande l\'identifiant et le mot de passe de <b>ce compte admin</b> (une seule fois), le nom du PC, puis propose Telegram.</li><li>Le PC apparaît ici en moins d\'une minute. Le gardien redémarre tout seul (tâche planifiée toutes les 5 minutes).</li></ol></article>';
    if (hosts.length) h += '<div class="ad-filters">' + accSel('data-vc="acc"', V.acc) + '</div>';
    h += hosts.map(hostCard).join('');
    // Telegram
    h += '<details class="ad-card ad-mail"' + (p.tg_on ? '' : ' open') + '><summary><b>✈️ Telegram</b> ' + (p.tg_on ? '<span class="ad-badge ok">activé</span>' : '<span class="ad-badge">la base n\'envoie rien</span>') + '</summary>' +
      '<p class="ad-muted">Deux sources : le <b>gardien</b> envoie ses messages lui-même (réparations, changements d\'état, rapport du matin, réponses aux commandes /etat, /relancer…) ; la <b>base</b> envoie les autres alertes, dont « PC injoignable » quand le gardien ne peut plus rien dire.</p>' +
      '<div class="ad-mail-row"><label class="cl-field">Identifiant de la conversation<input id="adTgChat" inputmode="numeric" value="' + esc(p.tg_chat || '') + '" placeholder="donné par installer-gardien.bat"></label>' +
      '<label class="ad-gen-check"><input type="checkbox" id="adTgOn"' + (p.tg_on ? ' checked' : '') + '> Envoyer</label>' +
      '<span class="ad-mail-lv">Niveaux : <label><input type="checkbox" data-tlv="bad"' + (lv('bad') ? ' checked' : '') + '> Critiques</label><label><input type="checkbox" data-tlv="warn"' + (lv('warn') ? ' checked' : '') + '> Avertissements</label><label><input type="checkbox" data-tlv="info"' + (lv('info') ? ' checked' : '') + '> Infos</label></span>' +
      '<button type="button" class="cl-primary small" id="adTgSave">Enregistrer</button><button type="button" class="cl-ghost small" id="adTgTest">Envoyer un test</button></div>' +
      '<ol class="ad-mail-help"><li>Telegram → <b>@BotFather</b> → <code>/newbot</code> → nom « Forexia Gardien » : il donne un <b>jeton</b>. Un bot <b>à part</b>, pas celui de l\'agent Claude (deux programmes ne peuvent pas lire le même bot).</li>' +
      '<li><code>installer-gardien.bat</code> demande ce jeton, puis d\'envoyer <code>/start</code> au bot : il affiche l\'identifiant de la conversation. Collez-le ci-dessus.</li>' +
      '<li>Supabase → SQL Editor : <code>select vault.create_secret(\'LE_JETON_DU_BOT\', \'telegram_bot_token\');</code> → Run (une seule fois ; le jeton reste chiffré dans Supabase).</li>' +
      '<li>Cochez « Envoyer », Enregistrer, puis « Envoyer un test ».</li></ol>' +
      '<p class="ad-muted">Commandes sur Telegram : ' + ['/etat', '/relancer', '/relancer compte2', '/mt5', '/maj', '/majgardien', '/pause', '/reprendre', '/redemarrer oui', '/aide'].map((c) => '<code>' + c + '</code>').join(' ') + '</p></details>';
    $('adCluster').innerHTML = h;
  }
  $('adCluster').addEventListener('change', (ev) => { if (ev.target.dataset.vc === 'acc') { V.acc = ev.target.value; V.mid = ''; saveV(); renderCluster(); } });
  $('adCluster').addEventListener('click', async (ev) => {
    const t = ev.target, hc = t.closest('[data-hc]');
    try {
      if (hc) {
        const [id, cmd, arg] = hc.dataset.hc.split('|'), h = hosts.find((x) => (x.data.id || x.key.slice(13)) === id), name = h ? h.data.name : id;
        if (cmd === 'redemarrer' && !confirm('Redémarrer le PC « ' + name + ' » ?\n\nLes MT5 et les agents seront coupés une à deux minutes. Les positions restent chez le courtier avec leurs stops ; le gardien et les agents repartent seuls au retour (si l\'ouverture de session de Windows est automatique).')) return;
        if (cmd === 'maj' && !confirm('Mettre à jour et relancer tous les agents de « ' + name + ' » ?')) return;
        if (cmd === 'pause' && !confirm('Suspendre les réparations automatiques sur « ' + name + ' » ? Le gardien continue de surveiller et de prévenir.')) return;
        return await hostCmd(id, cmd, cmd === 'redemarrer' ? 'oui' : arg === 'principal' ? '' : arg);
      }
      const fg = t.closest('[data-hforget]');
      if (fg) { if (!confirm('Oublier ce PC ? Il disparaît de la liste (il reviendra si son gardien redonne des nouvelles).')) return; await C.deleteKv(fg.dataset.hforget); await loadHosts(); return renderCluster(); }
      if (t.id === 'adTgSave' || t.id === 'adTgTest') {
        const chat = $('adTgChat').value.trim(), levels = Array.from(document.querySelectorAll('[data-tlv]:checked')).map((x) => x.dataset.tlv);
        if ($('adTgOn').checked && !/^-?\d{3,20}$/.test(chat)) return toast('Identifiant de conversation : un nombre (donné par installer-gardien.bat).');
        const np = { tg_chat: chat || null, tg_on: $('adTgOn').checked, tg_levels: levels.length ? levels : ['bad'] };
        await C.putAdminPrefs(np); prefs = Object.assign({}, prefs || {}, np);
        if (t.id === 'adTgTest') {
          if (!np.tg_on) return toast('Cochez « Envoyer » puis réessayez.');
          await C.addAlert({ key: 'test:tg:' + Date.now(), kind: 'test', level: np.tg_levels[0], title: 'Test des alertes Forexia', body: 'Si vous lisez ce message sur Telegram, la base sait vous prévenir (même PC éteint).' });
          await loadAlerts();
          const a = alerts.find((x) => x.kind === 'test');
          toast(a && a.tg_at ? 'Test envoyé sur Telegram.' : 'Alerte de test créée mais pas de Telegram : jeton absent du coffre Supabase, ou script SQL à relancer.');
        } else toast('Préférences Telegram enregistrées.');
        renderCluster();
      }
    } catch (e) { toast(/tg_|admin_prefs|schema/.test(e.message) ? 'Exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message); }
  });

  function render() { if (view === 'doc') return; if (view === 'cluster') return renderCluster(); if (view === 'alerts') return renderAlerts(); if (view === 'tracker') return renderTracker(); if (view === 'ops') renderOps(); else if (view === 'plans') renderPlans(); else renderOverview(); }

  // ---------- données ----------
  async function refresh(full) {
    $('adLive').classList.add('busy');
    try {
      [machines, acts, settings] = await Promise.all([C.listMachines(), C.listActivations(), C.listSettings().catch(() => [])]);
      await loadAlerts().catch(() => {});
      await loadHosts().catch(() => {});
      await loadPlanStatus();
      if (trackerBad().length && !myPlans) await loadPlans().catch(() => {});
      if (pending().length) { try { eaMeta = Object.fromEntries((await C.listPlanEas()).map((e) => [e.plan_id, e])); } catch (e) { /* sans levier du FX */ } }
      const needSnaps = full || Date.now() - snapAt > 5 * 60e3;
      await Promise.all(machines.map(async (m) => {
        // opérations : tout la première fois, ensuite seulement les nouvelles (fusion par ticket)
        const since = lastAt[m.id] ? new Date(new Date(lastAt[m.id]).getTime() - 86400e3).toISOString() : null;
        const L = await C.listOps(m.id, since);
        const map = ops[m.id] || (ops[m.id] = new Map());
        L.forEach((o) => { map.set(o.ticket, o); if (!lastAt[m.id] || o.at > lastAt[m.id]) lastAt[m.id] = o.at; });
        if (needSnaps) snaps[m.id] = await C.listSnaps(m.id, new Date(Date.now() - SNAP_DAYS * 86400e3).toISOString());
      }));
      if (needSnaps) snapAt = Date.now();
      $('adLive').classList.remove('err'); $('adLive').title = 'Actualisé à ' + new Date().toLocaleTimeString('fr-FR') + ' (toutes les ' + REFRESH_S + ' s)';
      if (view === 'tracker') await loadTracker().catch(() => {});
      if (!document.querySelector('#adOps input:focus, #adOverview input:focus, #adOverview select:focus, #adAlerts input:focus, #adAlerts select:focus, #adPlans input:focus, #adPlans select:focus, #adTracker input:focus, #adTracker select:focus, #adCluster input:focus') && $('adLink').hidden) render();
    } catch (e) {
      if (e.code === 'auth') { stop(); show('login'); return; }
      $('adLive').classList.add('err'); $('adLive').title = e.message;
      if (!machines.length) $('adOverview').innerHTML = '<div class="cl-empty"><b>Données indisponibles.</b><br>' + esc(e.message) + '</div>';
      else toast(e.message);
    } finally { $('adLive').classList.remove('busy'); }
  }
  function stop() { clearInterval(timer); timer = null; }
  async function start() {
    if (!C.session) return show('login');
    $('adName').textContent = C.user ? C.user.name : '';
    show(view);
    $('adOverview').innerHTML = '<div class="cl-empty">Chargement…</div>';
    await refresh(true);
    C.listPlans().then((p) => { plans = p; }).catch(() => {});
    stop(); timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, REFRESH_S * 1000);
  }

  // ---------- rattachement ----------
  function openLink(mid, magic) {
    const a = magic ? actOf(mid, magic) : null;
    linking = { mid, id: a && a.id };
    const opt = plans.map((p) => '<option value="' + esc(p.fxId) + '"' + (a && a.plan_id === p.fxId ? ' selected' : '') + '>' + esc(p.title) + '</option>').join('');
    $('adLinkBody').innerHTML = '<p class="cl-hint">Indiquez à quel plan correspond un EA en cours dans MT5. Son numéro magique est le paramètre <b>InpMagic</b> de l\'EA.</p>' +
      '<label class="cl-field">Numéro magique<input id="adLMagic" type="number" min="1" step="1" value="' + esc(magic || '') + '"' + (magic ? ' readonly' : '') + ' required></label>' +
      '<label class="cl-field">Plan<select id="adLPlan"><option value="">— aucun plan publié —</option>' + opt + '</select></label>' +
      '<label class="cl-field">Nom affiché<input id="adLLabel" maxlength="120" value="' + esc(a ? a.label || '' : '') + '" placeholder="ex. Plan équilibré EURUSD"></label>' +
      '<label class="cl-field">Capital alloué à ce plan<input id="adLCap" type="number" min="0" step="any" value="' + esc(a && a.capital != null ? a.capital : '') + '" placeholder="ex. 1000"></label>' +
      '<p class="cl-hint">Le capital sert à exprimer le résultat en % (et plus tard à la barre de progression du client).</p>';
    $('adLinkErr').textContent = ''; $('adLinkDel').hidden = !a; $('adLink').hidden = false;
    $(magic ? 'adLPlan' : 'adLMagic').focus();
  }
  $('adLink').addEventListener('change', (ev) => {
    if (ev.target.id !== 'adLPlan') return;
    const p = plans.find((x) => x.fxId === ev.target.value), l = $('adLLabel'), c = $('adLCap');
    if (p && !l.value) l.value = p.title;
    if (p && !c.value) c.value = p.minCapital;
  });
  $('adLinkOk').addEventListener('click', async () => {
    const magic = Number($('adLMagic').value), cap = $('adLCap').value === '' ? null : Number($('adLCap').value);
    if (!(magic >= 1) || Math.round(magic) !== magic) { $('adLinkErr').textContent = 'Numéro magique : un entier positif.'; return; }
    const ex = actOf(linking.mid, magic);
    const row = { machine_id: linking.mid, magic, plan_id: $('adLPlan').value || null, label: $('adLLabel').value.trim() || null, capital: cap };
    if (ex) row.id = ex.id;
    $('adLinkOk').disabled = true;
    try { await C.putActivation(row); $('adLink').hidden = true; toast('Numéro magique ' + magic + ' rattaché.'); await refresh(); }
    catch (e) { $('adLinkErr').textContent = e.message; }
    finally { $('adLinkOk').disabled = false; }
  });
  $('adLinkDel').addEventListener('click', async () => {
    if (!linking || !linking.id) return;
    try { await C.deleteActivation(linking.id); $('adLink').hidden = true; toast('Détaché.'); await refresh(); } catch (e) { $('adLinkErr').textContent = e.message; }
  });
  $('adLink').addEventListener('click', (ev) => { if (ev.target.closest('[data-close]')) $('adLink').hidden = true; });

  // ---------- évènements ----------
  $('adForm').addEventListener('submit', async (ev) => {
    ev.preventDefault(); $('adErr').textContent = ''; $('adSubmit').disabled = true;
    try { await C.signIn($('adLoginId').value, $('adPw').value); $('adPw').value = ''; await start(); }
    catch (e) { $('adErr').textContent = e.message; }
    finally { $('adSubmit').disabled = false; }
  });
  $('adOut').addEventListener('click', async () => { stop(); await C.signOut(); machines = []; show('login'); });
  document.querySelectorAll('.cl-tab').forEach((b) => b.addEventListener('click', async () => {
    view = b.dataset.view; show(view); render();
    if (view === 'plans') { try { await loadPlans(); } catch (e) { return show('login'); } if (view === 'plans') renderPlans(); }
    if (view === 'tracker') { await loadTracker(); if (!myPlans) await loadPlans().catch(() => {}); if (view === 'tracker') renderTracker(); }
    if (view === 'cluster') { try { await loadHosts(); if (!prefs) prefs = await C.getAdminPrefs().catch(() => null); } catch (e) { return show('login'); } if (view === 'cluster') renderCluster(); }
    if (view === 'alerts') {
      try { await loadAlerts(); if (!prefs) prefs = await C.getAdminPrefs().catch(() => null); } catch (e) { return show('login'); }
      if (view !== 'alerts') return;
      renderAlerts();
      if (alerts.some((a) => !a.read_at)) setTimeout(async () => { if (view !== 'alerts') return; try { await C.markAlertsRead(); await loadAlerts(); } catch (e) { /* plus tard */ } }, 4000);
    }
  }));
  $('adOverview').addEventListener('submit', async (ev) => {
    if (ev.target.id !== 'adClaim') return;
    ev.preventDefault();
    const btn = ev.target.querySelector('button'); btn.disabled = true;
    try { await C.claimMachine($('adCode').value); toast('Machine reliée.'); $('adCode').value = ''; await refresh(true); }
    catch (e) { toast(e.code === 'schema' ? e.message : /claim_machine/.test(e.message) ? 'Base en ligne pas à jour : exécutez à nouveau supabase/schema.sql dans Supabase (SQL Editor).' : e.message); }
    finally { btn.disabled = false; }
  });
  $('adOverview').addEventListener('click', async (ev) => {
    const t = ev.target;
    const l = t.closest('[data-link]'); if (l) { const [mid, k] = l.dataset.link.split('|'); return openLink(mid, Number(k)); }
    const n = t.closest('[data-link-new]'); if (n) return openLink(n.dataset.linkNew, null);
    const as = t.closest('[data-assign]');
    if (as) {
      const a = acts.find((x) => x.id === as.dataset.assign), sel = document.querySelector('[data-acc="' + as.dataset.assign + '"]'), m = sel && machines.find((x) => x.id === sel.value);
      if (!a || !m || (sel.selectedOptions[0] && sel.selectedOptions[0].disabled)) return toast('Choisissez un compte avec assez de capital disponible.');
      const i = m.info;
      const fit = levFit(a, m);
      if (!confirm('Attribuer « ' + (a.label || a.plan_id) + ' » (' + cur(a.capital, i.currency) + ') au compte ' + (i.tradeMode === 'réel' ? 'RÉEL ' : 'démo ') + i.login + ' (' + (m.name || m.id) + ') ?\n\n' + fit[1] + '\n\nL\'agent le lance dès que les conditions sont réunies.')) return;
      try {
        await C.updateActivation(a.id, { machine_id: m.id, status: 'attente', reason: 'Attribué : lancement par l\'agent', approved_at: new Date().toISOString(),
          data: Object.assign({}, a.data || {}, { account: { login: i.login, server: i.server || '', tradeMode: i.tradeMode || '' } }) });
        toast('Plan attribué au compte ' + i.login + ' : l\'agent le lance au prochain relevé.'); await refresh();
      } catch (e) { toast(e.message); }
      return;
    }
    const sok = t.closest('[data-stopok]'), sno = t.closest('[data-stopno]');
    if (sok || sno) {
      const a = acts.find((x) => x.id === (sok || sno).dataset[sok ? 'stopok' : 'stopno']);
      if (!a) return;
      if (sok) {
        if (!confirm('Accepter l\'arrêt de « ' + (a.label || a.plan_id) + ' » ?\nL\'EA est retiré et ses positions sont fermées au prix du marché.')) return;
        try { await C.updateActivation(a.id, { desired: 'stop', data: Object.assign({}, a.data, { stopRequest: Object.assign({}, a.data.stopRequest, { accepted: new Date().toISOString() }) }) }); toast('Arrêt accepté : l\'agent arrête le plan au prochain relevé.'); await refresh(); } catch (e) { toast(e.message); }
      } else {
        const why = prompt('Refuser la demande d\'arrêt ? Raison affichée au client :', 'Le plan doit aller au bout de sa durée conseillée');
        if (why == null) return;
        try { await C.updateActivation(a.id, { data: Object.assign({}, a.data, { stopRequest: Object.assign({}, a.data.stopRequest, { refused: why.trim() || 'Refusée' }) }) }); toast('Demande d\'arrêt refusée.'); await refresh(); } catch (e) { toast(e.message); }
      }
      return;
    }
    const rf = t.closest('[data-refuse]');
    if (rf) {
      const a = acts.find((x) => x.id === rf.dataset.refuse);
      if (!a) return;
      const why = prompt('Refuser la demande « ' + (a.label || a.plan_id) + ' » ? Raison affichée au client :', 'Capital ou compte indisponible pour le moment');
      if (why == null) return;
      try { await C.updateActivation(a.id, { status: 'refusé', desired: 'stop', reason: why.trim() || 'Demande refusée' }); toast('Demande refusée.'); await refresh(); } catch (e) { toast(e.message); }
      return;
    }
    const c = t.closest('[data-ctl]');
    if (c) {
      const [id, what] = c.dataset.ctl.split('|'), a = acts.find((x) => x.id === id);
      if (!a) return;
      const name = a.label || a.plan_id || 'ce plan';
      if (what === 'pause' && c.disabled) return;
      if (what === 'stop' && !confirm('Arrêter « ' + name + ' » ?\nL\'EA est retiré et ses positions sont fermées au prix du marché.')) return;
      if (what === 'close' && !confirm('Fermer maintenant les positions de « ' + name + ' » ?\nL\'EA continue de tourner et pourra rouvrir une position au prochain signal.')) return;
      if (what === 'delete' && !confirm('Effacer « ' + name + ' » de la liste ? Ses opérations restent dans le journal.')) return;
      const patch = { run: { desired: 'run' }, pause: { desired: 'pause' }, stop: { desired: 'stop' }, approve: { approved_at: new Date().toISOString() }, close: { close_at: new Date().toISOString() } }[what];
      try {
        if (what === 'delete') await C.deleteActivation(id); else await C.updateActivation(id, patch);
        toast({ run: 'Reprise demandée.', pause: 'Pause demandée : l\'agent retire l\'EA, les positions restent.', stop: 'Arrêt demandé.', approve: 'Plan validé : il démarre au prochain relevé.', close: 'Fermeture des positions demandée.', delete: 'Effacé.' }[what]);
        await refresh();
      } catch (e) { toast(e.message); }
      return;
    }
    const ub = t.closest('[data-upd]');
    if (ub) {
      const m = machines.find((x) => x.id === ub.dataset.upd);
      if (!confirm('Mettre à jour l\'agent de « ' + ((m && m.name) || ub.dataset.upd) + ' » ?\n\nL\'agent télécharge la dernière version' + (agentLatest ? ' (' + agentLatest + ')' : '') + ' puis redémarre, avec les autres agents du même PC. Les EA et les positions continuent pendant ce temps.')) return;
      try { await C.putSettings2(ub.dataset.upd, { update_request: new Date().toISOString() }); toast('Mise à jour demandée : l\'agent la lance au prochain relevé (30 s), puis redémarre.'); }
      catch (e) { toast(/update_request/.test(e.message) ? 'Colonne manquante dans la base : exécutez dans Supabase (SQL Editor) : alter table public.machine_settings add column if not exists update_request timestamptz;' : e.message); }
      await refresh();
      return;
    }
    const hb = t.closest('[data-halt]');
    if (hb) {
      const [mid, on] = hb.dataset.halt.split('|');
      if (on === '1') {
        if (!confirm('ARRÊT D\'URGENCE\n\nTous les plans de cette machine sont arrêtés : EA retirés et positions fermées au prix du marché. Aucun plan ne redémarre tant que l\'arrêt n\'est pas levé.\n\nContinuer ?')) return;
        try {
          await C.putSettings2(mid, { halt: true });
          await Promise.all(acts.filter((a) => a.machine_id === mid && a.mode === 'auto' && a.desired !== 'stop').map((a) => C.updateActivation(a.id, { desired: 'stop' })));
          toast('Arrêt d\'urgence envoyé : l\'agent arrête les plans au prochain relevé (30 s maximum).');
        } catch (e) { toast(e.message); }
      } else {
        try { await C.putSettings2(mid, { halt: false }); toast('Arrêt d\'urgence levé. Les plans arrêtés restent arrêtés : relancez-les un par un.'); } catch (e) { toast(e.message); }
      }
      await refresh();
      return;
    }
    const r = t.closest('[data-rename]');
    if (r) {
      const m = machines.find((x) => x.id === r.dataset.rename), name = prompt('Nom de la machine', (m && m.name) || '');
      if (name == null || !name.trim()) return;
      try { await C.renameMachine(r.dataset.rename, name.trim().slice(0, 80)); await refresh(); } catch (e) { toast(e.message); }
      return;
    }
    const f = t.closest('[data-forget]');
    if (f) {
      const m = machines.find((x) => x.id === f.dataset.forget);
      if (!confirm('Retirer « ' + ((m && m.name) || f.dataset.forget) + ' » ?\nSes opérations relevées seront effacées de Forexia (MT5 n\'est pas touché). L\'agent de ce PC devra être reconfiguré (--setup).')) return;
      try { await C.deleteMachine(f.dataset.forget); delete ops[f.dataset.forget]; delete lastAt[f.dataset.forget]; toast('Machine retirée.'); await refresh(true); } catch (e) { toast(e.message); }
    }
  });
  function updateFit(sel) {
    const a = acts.find((x) => x.id === sel.dataset.acc), f = document.querySelector('#adOverview [data-fit="' + sel.dataset.acc + '"]');
    if (!a || !f) return;
    const [cls, txt] = levFit(a, machines.find((x) => x.id === sel.value));
    f.className = 'ad-fit ' + cls; f.textContent = txt;
  }
  $('adOverview').addEventListener('change', (ev) => {
    const f = ev.target.closest && ev.target.closest('[data-vf]');
    if (!f) return;
    V[f.dataset.vf] = f.type === 'checkbox' ? f.checked : f.value; if (f.dataset.vf === 'acc') V.mid = ''; saveV(); renderOverview();
  });
  document.addEventListener('click', (ev) => {
    const g = ev.target.closest && ev.target.closest('[data-go]');
    if (g) { const b = document.querySelector('.cl-tab[data-view="' + g.dataset.go + '"]'); if (b) b.click(); }
  });
  $('adOverview').addEventListener('click', async (ev) => {
    const fo = ev.target.closest('[data-fold]');
    if (fo) { const id = fo.dataset.fold; if (V.collapsed[id]) delete V.collapsed[id]; else V.collapsed[id] = true; saveV(); return renderOverview(); }
    if (ev.target.id === 'adFoldAll') { const all = machines.every((m) => V.collapsed[m.id]); V.collapsed = {}; if (!all) machines.forEach((m) => { V.collapsed[m.id] = true; }); saveV(); return renderOverview(); }
    const cl = ev.target.closest('[data-clean]');
    if (cl) {
      const m = machines.find((x) => x.id === cl.dataset.clean);
      const L = acts.filter((a) => a.machine_id === cl.dataset.clean && a.mode === 'auto' && isStopped(a) && !((m && m.positions) || []).some((p) => Number(p.magic) === Number(a.magic)));
      if (!L.length || !confirm('Effacer de la liste les ' + L.length + ' plan(s) arrêté(s) de « ' + ((m && m.name) || cl.dataset.clean) + ' » ?\n\n' + L.map((a) => '• ' + (a.label || a.plan_id) + ' (n° ' + a.magic + ')').join('\n') + '\n\nLeurs opérations restent dans le journal (onglet Opérations).')) return;
      try { for (const a of L) await C.deleteActivation(a.id); toast(L.length + ' plan(s) arrêté(s) effacé(s).'); } catch (e) { toast(e.message); }
      return refresh();
    }
  });
  $('adOverview').addEventListener('change', async (ev) => {
    if (ev.target.dataset && ev.target.dataset.acc) return updateFit(ev.target);
    const k = ev.target.dataset && ev.target.dataset.set;
    if (!k) return;
    const [mid, key] = k.split('|'), on = ev.target.checked;
    if (key === 'allow_real' && on && !confirm('Autoriser le lancement des plans sur un compte RÉEL ?\nLes EA trades avec de l\'argent réel dès qu\'un plan est activé.')) { ev.target.checked = false; return; }
    try { await C.putSettings2(mid, { [key]: on }); toast('Réglage enregistré.'); await refresh(); }
    catch (e) { ev.target.checked = !on; toast(/machine_settings|schema/.test(e.message) ? 'Exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message); }
  });
  $('adOps').addEventListener('change', (ev) => { const k = ev.target.dataset.of; if (!k || k === 'q') return; if (k !== 'acc') opsF[k] = ev.target.value; if (k === 'machine') opsF.magic = ''; if (k === 'acc') { V.acc = ev.target.value; V.mid = ''; saveV(); opsF.machine = ''; opsF.magic = ''; } renderOps(); });
  $('adOps').addEventListener('input', (ev) => {
    if (ev.target.dataset.of !== 'q') return;
    opsF.q = ev.target.value; clearTimeout(renderOps.t);
    renderOps.t = setTimeout(() => { const pos = ev.target.selectionStart; renderOps(); const i = document.querySelector('#adOps [data-of="q"]'); i.focus(); i.setSelectionRange(pos, pos); }, 250);
  });
  $('adOps').addEventListener('click', (ev) => { if (ev.target.id === 'adCsv') exportCsv(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !$('adLink').hidden) $('adLink').hidden = true; });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && timer) refresh(); });

  start();
})();
