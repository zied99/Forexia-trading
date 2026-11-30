/* Forexia — page client : connexion, plans mis en avant, portefeuille.
 * Les plans viennent du compte en ligne (table « plans », remplie par « ⭐ Mettre en avant » dans Forexia).
 * client.html?apercu : aperçu sans connexion, à partir des FX mis en avant dans ce navigateur (rien n'est enregistré).
 * Le portefeuille est pour l'instant gardé dans ce navigateur (le back office viendra ensuite). */
(function () {
  'use strict';
  const F = window.Forexia, C = F.cloud, PV = F.planview, $ = (id) => document.getElementById(id);
  const PREVIEW = /[?&]apercu\b/.test(location.search);
  const FOLIO_KEY = 'forexia.client.portfolio';
  let plans = [], view = 'plans', authMode = 'signin', choosing = null;
  // trading réel (étape 2) : machines reliées, plans activés, résultats par numéro magique
  let machines = [], acts = [], opsBy = {}, liveErr = '', activating = null, liveTimer = null;
  const snapsBy = {}, snapsAt = {}; // photos du compte par machine (rechargées toutes les 5 minutes)
  const amounts = {}; // montant saisi par plan

  // Portefeuille : en ligne (table client_portfolio), le même sur ordinateur et téléphone. Repli sur ce navigateur si la
  // table n'existe pas encore. Les plans activés absents du portefeuille (activés depuis un autre appareil) y sont ajoutés.
  let folioItems = [], folioCloud = false;
  const localFolio = () => { try { return JSON.parse(localStorage.getItem(FOLIO_KEY)) || []; } catch (e) { return []; } };
  const toRow = (x) => ({ id: x.id, plan_id: x.planId, amount: x.amount, activation_id: x.activationId || null, plan: x.plan || null, at: x.at });
  const fromRow = (r) => ({ id: r.id, planId: r.plan_id, amount: r.amount, activationId: r.activation_id, plan: r.plan, at: r.at });
  function folio() {
    if (PREVIEW) return [];
    const extra = acts.filter((a) => a.mode === 'auto' && !folioItems.some((x) => x.activationId === a.id) && a.status !== 'refusé' && !(a.desired === 'stop' && a.status === 'arrêté'))
      .map((a) => ({ id: 'a-' + a.id, planId: a.plan_id, amount: Number(a.capital) || 0, at: a.started_at, activationId: a.id, plan: a.data && a.data.plan, fromActivation: true }));
    return folioItems.concat(extra);
  }
  function setFolio(l) {
    const before = new Map(folioItems.map((x) => [x.id, JSON.stringify(x)]));
    folioItems = l.map((x) => { const y = Object.assign({}, x); delete y.fromActivation; return y; });
    updateCount();
    if (!folioCloud) { try { localStorage.setItem(FOLIO_KEY, JSON.stringify(folioItems)); } catch (e) { /* ignoré */ } return; }
    const now2 = new Set(folioItems.map((x) => x.id));
    const changed = folioItems.filter((x) => before.get(x.id) !== JSON.stringify(x));
    Promise.all([C.putPortfolio(changed.map(toRow))].concat(Array.from(before.keys()).filter((id) => !now2.has(id)).map((id) => C.deletePortfolio(id))))
      .catch((e) => toast('Portefeuille non enregistré en ligne : ' + e.message));
  }
  async function loadFolio() {
    try {
      folioItems = (await C.listPortfolio()).map(fromRow);
      folioCloud = true;
      const local = localFolio().filter((x) => !folioItems.some((y) => y.id === x.id));
      if (local.length) { await C.putPortfolio(local.map(toRow)); folioItems = folioItems.concat(local); }
      try { localStorage.removeItem(FOLIO_KEY); } catch (e) { /* ignoré */ }
    } catch (e) {
      if (e.code === 'auth') throw e;
      folioCloud = false; folioItems = localFolio();
    }
    updateCount();
  }
  function toast(msg) { const t = $('clToast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3500); }
  function updateCount() { $('clCount').textContent = PREVIEW ? 0 : folio().length; }

  // ---------- écrans ----------
  function show(which) {
    $('clLogin').hidden = which !== 'login';
    $('clPlans').hidden = which !== 'plans';
    $('clFolio').hidden = which !== 'folio';
    $('clNav').hidden = which === 'login';
    document.querySelectorAll('.cl-tab').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === which)));
  }
  function renderPlans() {
    const chosen = new Set(folio().map((x) => x.planId));
    $('clGrid').innerHTML = plans.length ? plans.map((p) => PV.summaryHtml(p, { chosen: !PREVIEW && chosen.has(p.fxId) })).join('')
      : '<div class="cl-empty"><b>Aucun plan disponible pour le moment.</b><br>' + (PREVIEW ? 'Dans Forexia, ouvrez « 💼 FX » et cliquez « ⭐ Mettre en avant » sur un FX.' : 'Revenez bientôt : de nouveaux plans seront proposés.') + '</div>';
  }
  let detailId = null;
  function renderDetail() {
    const p = plans.find((x) => x.fxId === detailId);
    if (!p) return closeDetail();
    $('clDetailBody').innerHTML = PV.detailHtml(p, amounts[p.fxId] || p.minCapital, { chosen: !PREVIEW && folio().some((x) => x.planId === p.fxId), preview: PREVIEW });
  }
  function openDetail(id) { detailId = id; renderDetail(); $('clDetail').hidden = false; document.body.style.overflow = 'hidden'; $('clDetailBody').scrollTop = 0; }
  function closeDetail() { $('clDetail').hidden = true; detailId = null; trackId = null; document.body.style.overflow = ''; }
  // ---------- plans activés (lancés par l'agent du PC de trading) ----------
  const STATUS = {
    'à attribuer': ['info', 'Demande transmise'], 'refusé': ['bad', 'Refusée'], attente: ['warn', 'En attente'], 'à valider': ['warn', 'À valider'], 'démarrage': ['info', 'Démarrage'], 'en cours': ['ok', 'En cours'],
    pause: ['muted', 'En pause'], 'arrêt': ['warn', 'Arrêt en cours'], 'arrêté': ['muted', 'Arrêté'], erreur: ['bad', 'Erreur'], manuel: ['muted', 'Manuel'],
  };
  function statusOf(a) {
    if (a.status === 'refusé') return STATUS['refusé'];
    if (a.desired === 'stop' && a.status !== 'arrêté') return ['warn', 'Arrêt demandé'];
    if (a.desired === 'pause' && a.status !== 'pause') return ['warn', 'Pause demandée'];
    if (a.desired === 'run' && (a.status === 'pause' || a.status === 'arrêté')) return ['info', 'Reprise demandée'];
    return STATUS[a.status] || ['muted', a.status || '—'];
  }
  const actOf = (x) => x.activationId && acts.find((a) => a.id === x.activationId);
  function liveValue(a) {
    const m = machines.find((y) => y.id === a.machine_id), L = opsBy[a.id] || [];
    let realized = 0; L.forEach((o) => { if (o.kind !== 'solde') realized += (o.profit || 0) + (o.swap || 0) + (o.commission || 0) + (o.fee || 0); });
    let floating = 0, open = 0; ((m && m.positions) || []).forEach((p) => { if (Number(p.magic) === Number(a.magic)) { floating += (p.profit || 0) + (p.swap || 0); open++; } });
    const withdrawn = ((a.data && a.data.withdrawals) || []).reduce((t, w) => t + (Number(w.amount) || 0), 0);
    return { value: (Number(a.capital) || 0) + realized + floating - withdrawn, result: realized + floating, withdrawn: withdrawn, open: open, trades: L.filter((o) => o.entry !== 'in' && (o.kind === 'achat' || o.kind === 'vente')).length };
  }
  async function loadLive() {
    if (PREVIEW || !C.session) return;
    try {
      [machines, acts] = await Promise.all([C.listMachines(), C.listActivations()]);
      acts = acts.filter((a) => a.mode === 'auto');
      const byM = {};
      acts.forEach((a) => { if (a.magic) (byM[a.machine_id] = byM[a.machine_id] || []).push(a); });
      opsBy = {};
      await Promise.all(Object.keys(byM).map(async (mid) => {
        const L = await C.listOpsByMagic(mid, byM[mid].map((a) => a.magic));
        byM[mid].forEach((a) => { opsBy[a.id] = L.filter((o) => Number(o.magic) === Number(a.magic) && o.at >= (a.started_at || '')); });
        if (!snapsAt[mid] || Date.now() - snapsAt[mid] > 5 * 60e3) {
          const since = byM[mid].map((a) => a.started_at || '').sort()[0] || new Date(Date.now() - 30 * 86400e3).toISOString();
          snapsBy[mid] = await C.listSnaps(mid, since).catch(() => snapsBy[mid] || []);
          snapsAt[mid] = Date.now();
        }
      }));
      liveErr = '';
      updateCount();
    } catch (e) {
      if (e.code === 'auth') throw e;
      liveErr = e.code === 'schema' || /activations|machine/.test(e.message) ? 'Suivi du trading indisponible : exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message;
    }
  }
  // ---------- suivi d'un plan activé : barre de progression, courbe, comparaison, historique ----------
  const opNet = (o) => (o.profit || 0) + (o.swap || 0) + (o.commission || 0) + (o.fee || 0);
  /** Objectif (gain médian promis à la fin de la durée conseillée) et progression qui ne recule jamais. */
  function progressOf(a, series) {
    const p = (a.data && a.data.plan) || plans.find((x) => x.fxId === a.plan_id) || {};
    const cap = Number(a.capital) || 0, med = p.withWithdrawal ? p.withWithdrawal.total : p.withoutWithdrawal ? p.withoutWithdrawal.usual : null;
    const target = med != null ? (cap * (med - 100)) / 100 : 0;
    const wds = ((a.data && a.data.withdrawals) || []).slice().sort((x, y) => (x.at < y.at ? -1 : 1));
    const withdrawnAt = (t) => wds.filter((w) => w.at <= t).reduce((s2, w) => s2 + (Number(w.amount) || 0), 0);
    let best = 0;
    series.forEach((pt) => { best = Math.max(best, pt.value - cap + withdrawnAt(pt.at)); });
    const marks = wds.map((w) => { let b2 = 0; series.forEach((pt) => { if (pt.at <= w.at) b2 = Math.max(b2, pt.value - cap + withdrawnAt(pt.at)); }); return { amount: Number(w.amount) || 0, gain: b2 }; });
    const months = Math.max(0, (Date.now() - new Date(a.started_at || Date.now()).getTime()) / (30.44 * 86400e3));
    return { p, cap, target, best, pct: target > 0 ? Math.min(100, (best / target) * 100) : 0, over: target > 0 && best > target, marks, months, reco: p.recoMonths || 12, med };
  }
  function seriesOf(a, snaps) {
    const m = machines.find((y) => y.id === a.machine_id), L = (opsBy[a.id] || []).slice().sort((x, y) => (x.at < y.at ? -1 : 1)), cap = Number(a.capital) || 0;
    const realizedAt = (t) => L.filter((o) => o.at <= t && o.kind !== 'solde').reduce((s2, o) => s2 + opNet(o), 0);
    const wds = (a.data && a.data.withdrawals) || [], withdrawnAt = (t) => wds.filter((w) => w.at <= t).reduce((s2, w) => s2 + (Number(w.amount) || 0), 0);
    const out = [{ at: a.started_at, value: cap }];
    (snaps || []).forEach((sn) => { const b = sn.data && sn.data.byMagic && sn.data.byMagic[String(a.magic)]; out.push({ at: sn.at, value: cap + realizedAt(sn.at) + ((b && b.floating) || 0) - withdrawnAt(sn.at) }); });
    out.push({ at: new Date().toISOString(), value: liveValue(a).value });
    return out.filter((x) => x.at >= (a.started_at || ''));
  }
  function barHtml(g, big) {
    const eur0 = (v) => PV.money.format(v);
    if (!(g.target > 0)) return '<p class="cl-hint">Pas d\'objectif de gain pour ce plan.</p>';
    const tPos = Math.min(100, (g.months / g.reco) * 100);
    let h = '<div class="cl-bar' + (big ? ' big' : '') + '">';
    if (big) h += '<div class="cl-bar-time"><span>0 mois</span><span class="cl-bar-now" style="left:' + Math.max(22, Math.min(78, tPos)).toFixed(1) + '%">mois ' + Math.floor(g.months) + '</span><span>' + PV.months(g.reco) + '</span></div>';
    h += '<div class="cl-bar-track"><div class="cl-bar-fill" style="width:' + g.pct.toFixed(1) + '%"></div>' +
      g.marks.map((w) => '<i class="cl-bar-wd" style="left:' + Math.min(100, (w.gain / g.target) * 100).toFixed(1) + '%" title="Retrait de ' + eur0(w.amount) + '"></i>').join('') + '</div>';
    if (big) {
      h += '<div class="cl-bar-labels"><span>' + eur0(g.cap) + '</span><span class="cl-bar-cur" style="left:' + Math.max(22, Math.min(74, g.pct)).toFixed(1) + '%">' + eur0(g.cap + g.best) + ' (' + Math.round(g.pct) + ' %)</span><span>' + eur0(g.cap + g.target) + '</span></div>';
      if (g.marks.length) h += '<div class="cl-bar-wds">' + g.marks.map((w) => '<span style="left:' + Math.max(6, Math.min(94, (w.gain / g.target) * 100)).toFixed(1) + '%">retrait −' + eur0(w.amount) + '</span>').join('') + '</div>';
    }
    else h += '<small>' + Math.round(g.pct) + ' % de l\'objectif' + (g.over ? ' · dépassé' : '') + '</small>';
    return h + '</div>';
  }
  function curveHtml(series, cap) {
    if (series.length < 3) return '<p class="cl-hint">La courbe se dessine au fil des relevés (un toutes les 15 minutes).</p>';
    const W = 600, H = 120, t0 = new Date(series[0].at).getTime(), t1 = new Date(series[series.length - 1].at).getTime() || t0 + 1;
    let lo = Math.min(cap, ...series.map((x) => x.value)), hi = Math.max(cap, ...series.map((x) => x.value)); if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
    const X = (x) => ((new Date(x.at).getTime() - t0) / Math.max(1, t1 - t0)) * W, Y = (v) => H - 6 - ((v - lo) / (hi - lo)) * (H - 12);
    const d = series.map((x, i) => (i ? 'L' : 'M') + X(x).toFixed(1) + ' ' + Y(x.value).toFixed(1)).join(' ');
    return '<svg class="cl-curve" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Valeur du plan"><line x1="0" x2="' + W + '" y1="' + Y(cap).toFixed(1) + '" y2="' + Y(cap).toFixed(1) + '" class="cap"/><path d="' + d + '"/></svg>' +
      '<div class="cl-curve-l"><span>' + new Date(series[0].at).toLocaleDateString('fr-FR') + '</span><span>— valeur du plan · - - capital</span><span>aujourd\'hui</span></div>';
  }
  /** Règles du client : pause seulement avant le premier trade ; arrêt direct seulement si le gain atteint la médiane
   *  annoncée ou si la durée du plan est écoulée, sinon demande d'arrêt à l'admin. */
  function rulesOf(a, v, g) {
    const traded = (opsBy[a.id] || []).some((o) => o.kind === 'achat' || o.kind === 'vente') || v.open > 0 || !!(a.agent_state && a.agent_state.traded);
    const goal = g && g.target > 0 && v.result >= g.target, ended = g && g.months >= g.reco;
    return { traded: traded, canStop: !!(goal || ended), why: goal ? 'objectif atteint' : ended ? 'durée du plan écoulée' : '', request: a.data && a.data.stopRequest };
  }
  async function askStop(a) {
    const why = prompt('Demander l\'arrêt de « ' + (a.label || 'ce plan') + ' » ?\nL\'objectif n\'est pas encore atteint : votre demande est transmise au gestionnaire, qui l\'accepte ou la refuse.\n\nMotif (facultatif) :', '');
    if (why == null) return;
    try {
      await C.updateActivation(a.id, { data: Object.assign({}, a.data || {}, { stopRequest: { at: new Date().toISOString(), reason: why.trim().slice(0, 300) } }) });
      toast('Demande d\'arrêt envoyée.'); await loadLive(); renderFolio();
    } catch (e) { toast(e.message); }
  }
  let trackId = null;
  async function openTrack(id) {
    const a = acts.find((x) => x.id === id);
    if (!a) return;
    trackId = id; detailId = null;
    $('clDetailBody').innerHTML = '<div class="cl-empty">Chargement…</div>'; $('clDetail').hidden = false; document.body.style.overflow = 'hidden';
    let snaps = snapsBy[a.machine_id];
    if (!snaps) { try { snaps = await C.listSnaps(a.machine_id, a.started_at || new Date(Date.now() - 30 * 86400e3).toISOString()); } catch (e) { snaps = []; } }
    if (trackId !== id) return;
    const series = seriesOf(a, snaps), g = progressOf(a, series), v = liveValue(a), p = g.p, [cls, txt] = statusOf(a);
    const y1 = p.oneYear ? p.oneYear.usual - 100 : null, end = g.med != null ? g.med - 100 : null;
    const ref = y1 == null ? null : g.months <= 12 ? (y1 * g.months) / 12 : end == null ? y1 : y1 + ((end - y1) * (g.months - 12)) / Math.max(1, g.reco - 12);
    const now = g.cap ? (v.result / g.cap) * 100 : 0, sign = (x) => (x >= 0 ? '+' : '−') + PV.num1.format(Math.abs(x)) + ' %';
    let h = '<div class="pv-det"><header class="pv-det-head"><h2>' + PV.esc(a.label || p.title || 'Plan') + '</h2><p class="pv-pitch"><span class="cl-st ' + cls + '">' + txt + '</span> ' + (a.reason ? PV.esc(a.reason) : '') + '</p></header>';
    h += '<section class="pv-block"><h4>Progression vers l\'objectif</h4><p class="pv-hint">La barre se remplit avec le gain au-dessus de votre capital, jusqu\'au résultat habituel de fin de plan (' + PV.money.format(g.cap + g.target) + ' après ' + PV.months(g.reco) + '). Elle ne recule jamais : c\'est le meilleur niveau atteint.</p>' + barHtml(g, true) +
      '<div class="cl-track-kpis"><div><span>Valeur actuelle</span><b>' + PV.money.format(v.value) + '</b><small class="' + (v.result > 0.004 ? 'up' : v.result < -0.004 ? 'down' : '') + '">' + (v.result >= 0 ? '+' : '−') + PV.money.format(Math.abs(v.result)) + ' de gain' + (v.withdrawn ? ', dont ' + PV.money.format(v.withdrawn) + ' retirés' : '') + '</small></div>' +
      '<div><span>Meilleur niveau atteint</span><b>' + PV.money.format(g.cap + g.best) + '</b><small>retraits compris</small></div></div></section>';
    h += '<section class="pv-block"><h4>Valeur du plan</h4>' + curveHtml(series, g.cap) + '</section>';
    if (ref != null) h += '<section class="pv-block"><h4>Comparaison avec la simulation</h4><p class="cl-compare">Mois ' + Math.floor(g.months) + ' sur ' + g.reco + ' : votre plan est à <b class="' + (now >= 0 ? 'up' : 'down') + '">' + sign(now) + '</b>, la simulation prévoyait le plus souvent <b>' + sign(ref) + '</b> à ce stade.</p><p class="pv-hint">Repère indicatif : les résultats réels varient beaucoup d\'un mois à l\'autre.</p></section>';
    h += '<p class="pv-legal">Valeurs relevées sur le compte de trading toutes les 30 secondes à 15 minutes. Les résultats passés ne préjugent pas des résultats futurs.</p></div>';
    $('clDetailBody').innerHTML = h;
  }

  function startLive() {
    clearInterval(liveTimer);
    liveTimer = setInterval(async () => {
      if (document.visibilityState !== 'visible' || view !== 'folio' || !$('clActivate').hidden) return;
      try { await loadLive(); renderFolio(); } catch (e) { /* session expirée : au prochain clic */ }
    }, 30000);
  }
  function openActivate(x) {
    const p = plans.find((y) => y.fxId === x.planId) || x.plan;
    activating = { x, p };
    $('clActivateBody').innerHTML = '<p><b>' + PV.esc(p.title) + '</b></p>' +
      '<label class="cl-field">Capital confié au plan<span class="pv-input"><input type="number" id="clActAmt" min="' + p.minCapital + '" value="' + x.amount + '"><b>€</b></span></label>' +
      '<label class="cl-field">Arrêt automatique si la perte dépasse<span class="pv-input"><input type="number" id="clActLoss" min="5" max="95" step="5" value="50"><b>%</b></span></label>' +
      '<p class="cl-hint">Votre demande est transmise au gestionnaire, qui l\'attribue à un compte de trading : le plan démarre alors automatiquement. Vous suivez son état ici, et pouvez le mettre en pause ou l\'arrêter à tout moment.</p>';
    $('clActivate').hidden = false; $('clActAmt').focus();
  }
  $('clActivateOk').addEventListener('click', async () => {
    const t = activating; if (!t) return;
    const v = Number($('clActAmt').value), loss = Number($('clActLoss').value);
    if (!(v >= t.p.minCapital)) return toast('Montant minimum : ' + PV.money.format(t.p.minCapital) + '.');
    if (!(loss >= 5 && loss <= 95)) return toast('Perte maximale : entre 5 et 95 %.');
    $('clActivateOk').disabled = true;
    try {
      const a = await C.createActivation({ plan_id: t.p.fxId, capital: Math.round(v), label: t.p.title, status: 'à attribuer',
        reason: 'En attente d\'attribution à un compte de trading', data: { maxLossPct: loss, folioId: t.x.id, plan: t.p } });
      setFolio(folio().map((y) => (y.id === t.x.id ? Object.assign({}, y, { amount: Math.round(v), activationId: a.id }) : y)));
      $('clActivate').hidden = true; activating = null;
      toast('Demande envoyée pour « ' + t.p.title + ' » : elle démarre dès qu\'elle est attribuée à un compte.');
      await loadLive(); renderFolio();
    } catch (e) { toast(/activations|schema/.test(e.message) ? 'Activation impossible : exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message); }
    finally { $('clActivateOk').disabled = false; }
  });
  async function cancelRequest(a) {
    if (!confirm('Annuler la demande pour « ' + (a.label || 'ce plan') + ' » ?')) return;
    try {
      await C.deleteActivation(a.id);
      setFolio(folio().map((y) => (y.activationId === a.id ? Object.assign({}, y, { activationId: null }) : y)));
      toast('Demande annulée.'); await loadLive(); renderFolio();
    } catch (e) { toast(e.message); }
  }
  $('clActivate').addEventListener('click', (ev) => { if (ev.target.closest('[data-close]')) { $('clActivate').hidden = true; activating = null; } });

  function renderFolio() {
    const L = folio(), byId = new Map(plans.map((p) => [p.fxId, p]));
    if (!L.length) { $('clFolio').innerHTML = '<div class="cl-intro"><h1>Mon portefeuille</h1></div><div class="cl-empty"><b>Votre portefeuille est vide.</b><br>Choisissez un plan dans « Plans disponibles ».</div>'; return; }
    let tot = 0, totEnd = 0, totY1 = 0, live = 0, liveN = 0;
    const rows = L.map((x) => {
      const p = byId.get(x.planId) || x.plan, end = p.withWithdrawal ? p.withWithdrawal.total : p.withoutWithdrawal ? p.withoutWithdrawal.usual : 100;
      tot += x.amount; totEnd += (x.amount * end) / 100; totY1 += (x.amount * p.oneYear.usual) / 100;
      const a = actOf(x);
      let state = '<span class="cl-st muted">Non activé</span>', val = '—', btns = '';
      if (a) {
        const [cls, txt] = statusOf(a), v = liveValue(a);
        const acc = (a.data && a.data.account) || (a.agent_state && a.agent_state.account);
        state = '<span class="cl-st ' + cls + '">' + txt + '</span>' + (a.reason ? '<small>' + PV.esc(a.reason) + '</small>' : '') +
          (acc && acc.login ? '<small>compte ' + PV.esc(acc.login) + (acc.tradeMode ? ' (' + PV.esc(acc.tradeMode) + ')' : '') + '</small>' : '') +
          (a.data && a.data.stopRequest && a.data.stopRequest.refused && a.desired !== 'stop' ? '<small>Demande d\'arrêt refusée : ' + PV.esc(a.data.stopRequest.refused) + '</small>' : '') +
          (a.data && a.data.stopRequest && !a.data.stopRequest.refused && a.desired !== 'stop' ? '<small>Demande d\'arrêt en cours de traitement</small>' : '');
        const g0 = a.machine_id ? progressOf(a, seriesOf(a, snapsBy[a.machine_id])) : null;
        val = !a.machine_id ? '—' : (g0 && g0.target > 0 ? barHtml(g0, false) : '') + '<b>' + PV.money.format(v.value) + '</b><small class="' + (v.result > 0.004 ? 'up' : v.result < -0.004 ? 'down' : '') + '">' + (v.result >= 0 ? '+' : '−') + PV.money.format(Math.abs(v.result)).replace('€', '').trim() + ' €</small>';
        if (a.machine_id && (a.status !== 'arrêté' || a.desired !== 'stop')) { live += v.value; liveN++; }
        if (!a.machine_id && a.status !== 'refusé') btns = '<button type="button" class="cl-ghost small cl-danger" data-cancel="' + PV.esc(a.id) + '">Annuler la demande</button>';
        else if (a.status === 'refusé' || (a.desired === 'stop' && a.status === 'arrêté')) btns = '<button type="button" class="cl-primary small" data-activate="' + PV.esc(x.id) + '">' + (a.status === 'refusé' ? 'Redemander' : 'Réactiver') + '</button>';
        else if (a.desired === 'stop') btns = '';
        else {
          const r = rulesOf(a, v, g0), id = PV.esc(a.id);
          btns = '<button type="button" class="cl-primary small" data-track="' + id + '">Suivi</button>';
          if (a.desired === 'pause') btns += '<button type="button" class="cl-ghost small" data-act="' + id + '|run">Reprendre</button>';
          else btns += '<button type="button" class="cl-ghost small" data-act="' + id + '|pause"' + (r.traded ? ' disabled title="Pause impossible : le plan a déjà passé son premier trade"' : '') + '>Pause</button>';
          if (r.canStop) btns += '<button type="button" class="cl-go small" data-act="' + id + '|stop" title="' + PV.esc(r.why) + '">Arrêter · ' + PV.esc(r.why) + '</button>';
          else if (r.request && !r.request.refused) btns += '<button type="button" class="cl-ghost small" disabled title="Demande envoyée le ' + new Date(r.request.at).toLocaleDateString('fr-FR') + '">Arrêt demandé</button>';
          else btns += '<button type="button" class="cl-ghost small" data-stopreq="' + id + '">Demander l\'arrêt</button>';
        }
      } else if (!PREVIEW) btns = '<button type="button" class="cl-primary small" data-activate="' + PV.esc(x.id) + '">Activer</button>';
      if (!a || a.status === 'refusé' || (a.desired === 'stop' && a.status === 'arrêté')) btns += '<button type="button" class="cl-ghost small" data-remove="' + PV.esc(x.id) + '" aria-label="Retirer">Retirer</button>';
      return '<tr><td class="l cl-name"><b>' + PV.esc(p.title) + '</b><small>ajouté le ' + new Date(x.at).toLocaleDateString('fr-FR') + (byId.has(x.planId) ? '' : ' · plan retiré de l\'offre') + '</small></td>' +
        '<td data-l="Montant">' + PV.money.format(x.amount) + '</td><td class="l cl-state" data-l="État">' + state + '</td><td class="cl-val" data-l="Valeur actuelle">' + val + '</td><td data-l="Période">' + PV.months(p.recoMonths) + '</td><td data-l="Au bout d\'un an">' + PV.eur(x.amount, p.oneYear.usual) + '</td><td data-l="À la fin">' + PV.eur(x.amount, end) + '</td>' +
        '<td data-l="Risque"><span class="pv-badge r' + p.risk.note + '">' + p.risk.note + '/7</span></td><td class="cl-acts-td"><div class="cl-acts">' + btns + '</div></td></tr>';
    }).join('');
    $('clFolio').innerHTML = '<div class="cl-intro"><h1>Mon portefeuille</h1><p>Les plans que vous avez choisis. « Activer » lance le robot du plan sur votre machine de trading ; il démarre dès que les conditions sont réunies.</p></div>' +
      (liveErr ? '<p class="cl-warn">' + PV.esc(liveErr) + '</p>' : '') +
      '<div class="cl-sum"><div><span>Montant total</span><b>' + PV.money.format(tot) + '</b></div>' + (liveN ? '<div><span>Valeur actuelle des plans activés</span><b>' + PV.money.format(live) + '</b><small>' + liveN + ' plan(s) · actualisée toutes les 30 s</small></div>' : '') + '<div><span>Au bout d\'un an</span><b>' + PV.money.format(totY1) + '</b><small>le plus souvent</small></div><div><span>À la fin des périodes recommandées</span><b>' + PV.money.format(totEnd) + '</b><small>le plus souvent, retraits compris</small></div><div><span>Plans</span><b>' + L.length + '</b></div></div>' +
      '<div class="cl-table-wrap"><table class="cl-table"><thead><tr><th class="l">Plan</th><th>Montant</th><th class="l">État</th><th>Valeur actuelle</th><th>Période</th><th>Au bout d\'un an</th><th>À la fin</th><th>Risque</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="pv-legal">Estimations issues de simulations sur des périodes passées, sans garantie pour l\'avenir.</p>';
  }
  async function go(v) {
    view = v; show(v);
    if (v === 'plans') return renderPlans();
    renderFolio();
    if (!PREVIEW) { try { await loadLive(); } catch (e) { if (e.code === 'auth') return show('login'); } if (view === 'folio') renderFolio(); }
  }

  // ---------- données ----------
  function previewPlans() {
    let fx = [];
    try { fx = JSON.parse(localStorage.getItem('forexia.fx')) || []; } catch (e) { /* ignoré */ }
    return fx.filter((x) => x.publicPlan && !x.archived).map((x) => x.publicPlan);
  }
  async function load() {
    if (PREVIEW) { plans = previewPlans(); $('clAiBtn').hidden = false; return go('plans'); }
    if (!C.session) return show('login');
    $('clUser').hidden = false; $('clAiBtn').hidden = false; $('clName').textContent = C.user ? C.user.name : '';
    $('clGrid').innerHTML = '<div class="cl-empty">Chargement des plans…</div>'; show('plans');
    try { plans = await C.listPlans(); await loadFolio(); await loadLive(); }
    catch (e) {
      if (e.code === 'auth') { $('clUser').hidden = true; return show('login'); }
      plans = [];
      $('clGrid').innerHTML = '<div class="cl-empty"><b>Plans indisponibles.</b><br>' + PV.esc(e.message) + '</div>';
      return;
    }
    go(view);
  }

  // ---------- connexion ----------
  $('clSwitch').addEventListener('click', () => {
    authMode = authMode === 'signin' ? 'signup' : 'signin';
    $('clSubmit').textContent = authMode === 'signup' ? 'Créer mon compte' : 'Se connecter';
    $('clSwitchTxt').textContent = authMode === 'signup' ? 'Déjà un compte ?' : 'Pas encore de compte ?';
    $('clSwitch').textContent = authMode === 'signup' ? 'Se connecter' : 'Créer un compte';
    $('clPw').autocomplete = authMode === 'signup' ? 'new-password' : 'current-password';
    $('clErr').textContent = '';
  });
  $('clForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('clErr').textContent = ''; $('clSubmit').disabled = true;
    try { if (authMode === 'signup') await C.signUp($('clLoginId').value, $('clPw').value); else await C.signIn($('clLoginId').value, $('clPw').value); $('clPw').value = ''; await load(); }
    catch (e) { $('clErr').textContent = e.message; }
    finally { $('clSubmit').disabled = false; }
  });
  $('clOut').addEventListener('click', async () => { await C.signOut(); $('clUser').hidden = true; $('clAiBtn').hidden = true; plans = []; show('login'); });

  // ---------- plans et portefeuille ----------
  document.querySelectorAll('.cl-tab').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  $('clDetailBody').addEventListener('change', (ev) => {
    const id = ev.target.dataset && ev.target.dataset.pvAmount;
    if (!id) return;
    const p = plans.find((x) => x.fxId === id), v = Number(ev.target.value);
    if (!p) return;
    const next = v >= p.minCapital ? Math.round(v) : p.minCapital;
    if (!(v >= p.minCapital)) toast('Montant minimum : ' + PV.money.format(p.minCapital) + '.');
    if (next === amounts[id] && v >= p.minCapital) return;
    amounts[id] = next;
    // après l'événement en cours (évite de remplacer le champ pendant qu'il perd le focus)
    setTimeout(() => { const top = $('clDetailBody').scrollTop; renderDetail(); $('clDetailBody').scrollTop = top; }, 0);
  });
  $('clDetailBody').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.dataset && ev.target.dataset.pvAmount) ev.target.blur(); });
  $('clDetail').addEventListener('click', (ev) => { if (ev.target.closest('[data-close]')) closeDetail(); });
  function onChoose(ev) {
    const o = ev.target.closest('[data-pv-open]');
    if (o) return openDetail(o.dataset.pvOpen);
    const b = ev.target.closest('[data-pv-choose]');
    if (!b) return;
    const p = plans.find((x) => x.fxId === b.dataset.pvChoose);
    if (!p) return;
    if (PREVIEW) return toast('Aperçu : le client verra ici la confirmation du choix.');
    choosing = p;
    const A = amounts[p.fxId] || p.minCapital;
    $('clChooseBody').innerHTML = '<p><b>' + PV.esc(p.title) + '</b></p><label class="cl-field">Montant à investir<span class="pv-input"><input type="number" id="clChooseAmt" min="' + p.minCapital + '" value="' + A + '"><b>€</b></span></label>' +
      '<p class="cl-hint">Minimum ' + PV.money.format(p.minCapital) + ' · durée conseillée ' + PV.months(p.recoMonths) + ' · risque ' + p.risk.note + '/7. Vous pourrez retirer ce plan de votre portefeuille tant qu\'il n\'est pas activé.</p>';
    $('clChoose').hidden = false; $('clChooseAmt').focus();
  }
  $('clGrid').addEventListener('click', onChoose);
  $('clDetailBody').addEventListener('click', onChoose);
  $('clChooseOk').addEventListener('click', () => {
    const p = choosing, v = Number($('clChooseAmt').value);
    if (!p) return;
    if (!(v >= p.minCapital)) { toast('Montant minimum : ' + PV.money.format(p.minCapital) + '.'); return; }
    setFolio(folio().concat({ id: 'c' + Date.now().toString(36), planId: p.fxId, amount: Math.round(v), at: new Date().toISOString(), plan: p }));
    $('clChoose').hidden = true; choosing = null;
    toast('« ' + p.title + ' » ajouté à votre portefeuille.');
    amounts[p.fxId] = Math.round(v); closeDetail(); renderPlans();
  });
  $('clChoose').addEventListener('click', (ev) => { if (ev.target.closest('[data-close]')) { $('clChoose').hidden = true; choosing = null; } });
  document.addEventListener('keydown', (ev) => { if (ev.key !== 'Escape') return; if (!$('clAi').hidden) { $('clAi').hidden = true; } else if (!$('clActivate').hidden) { $('clActivate').hidden = true; activating = null; } else if (!$('clChoose').hidden) { $('clChoose').hidden = true; choosing = null; } else if (!$('clDetail').hidden) closeDetail(); });
  $('clFolio').addEventListener('click', async (ev) => {
    const sq = ev.target.closest('[data-stopreq]');
    if (sq) { const a = acts.find((y) => y.id === sq.dataset.stopreq); if (a) askStop(a); return; }
    const tk = ev.target.closest('[data-track]');
    if (tk) return openTrack(tk.dataset.track);
    const cn = ev.target.closest('[data-cancel]');
    if (cn) { const a = acts.find((y) => y.id === cn.dataset.cancel); if (a) cancelRequest(a); return; }
    const ac = ev.target.closest('[data-activate]');
    if (ac) { const x = folio().find((y) => y.id === ac.dataset.activate); if (x) openActivate(x); return; }
    const d = ev.target.closest('[data-act]');
    if (d) {
      const [id, want] = d.dataset.act.split('|'), a = acts.find((y) => y.id === id);
      if (!a) return;
      const v0 = liveValue(a), r0 = rulesOf(a, v0, progressOf(a, seriesOf(a, snapsBy[a.machine_id])));
      if (want === 'pause' && r0.traded) return toast('Pause impossible : le plan a déjà passé son premier trade.');
      if (want === 'stop' && !r0.canStop) return askStop(a);
      if (want === 'stop' && !confirm('Arrêter « ' + (a.label || 'ce plan') + ' » (' + r0.why + ') ?\nLe robot s\'arrête et ses positions ouvertes sont fermées au prix du marché.')) return;
      try { await C.updateActivation(id, { desired: want }); toast(want === 'stop' ? 'Arrêt demandé.' : want === 'pause' ? 'Pause demandée : les positions ouvertes sont conservées.' : 'Reprise demandée.'); await loadLive(); renderFolio(); }
      catch (e) { toast(e.message); }
      return;
    }
    const r = ev.target.closest('[data-remove]');
    if (!r) return;
    setFolio(folio().filter((x) => x.id !== r.dataset.remove)); renderFolio();
  });

  // ---------- conseiller IA : contexte (plans + portefeuille + profil) ouvert dans ChatGPT, Claude ou copié ----------
  const pctTxt = (x) => (x >= 100 ? '+' : '−') + PV.num1.format(Math.abs(x - 100)) + ' %';
  function aiContext() {
    const budget = Number($('clAiBudget').value) || 0, horizon = $('clAiHorizon').value, risk = $('clAiRisk').value, income = $('clAiIncome').value;
    const L = ['Tu es un conseiller qui aide un particulier à choisir et répartir son budget entre des plans d\'investissement Forex automatisés (robots de trading).',
      'Les chiffres viennent de simulations sur des périodes passées : ce ne sont pas des garanties. Réponds en français, de façon claire et concrète, avec une répartition chiffrée et ses raisons, les risques, et ce qu\'il faut surveiller. Rappelle brièvement que ce n\'est pas un conseil en investissement réglementé.',
      '', '## Mon profil', '- Budget à investir : ' + PV.money.format(budget), '- Horizon : ' + horizon + ' mois', '- Profil de risque : ' + risk, '- Revenus réguliers souhaités : ' + income,
      '', '## Plans disponibles (pour 100 € investis, résultats simulés)'];
    plans.forEach((p) => {
      const y = p.oneYear || {}, end = p.withWithdrawal ? p.withWithdrawal.total : p.withoutWithdrawal ? p.withoutWithdrawal.usual : null, c = p.confidence || {}, r = p.risk || {};
      L.push('- ' + p.title + ' : capital minimum ' + PV.money.format(p.minCapital) + ', durée conseillée ' + PV.months(p.recoMonths) +
        (y.usual ? ' ; au bout d\'un an : le plus souvent ' + pctTxt(y.usual) + ', année difficile ' + pctTxt(y.bad) + ', bonne année ' + pctTxt(y.good) + ', pire cas ' + pctTxt(y.worst) : '') +
        (end != null ? ' ; en fin de durée (le plus souvent) ' + pctTxt(end) : '') + ' ; risque ' + (r.note || '?') + '/7' + (r.worstDip != null ? ' (plus forte baisse en cours de route −' + PV.num1.format(r.worstDip) + ' %)' : '') +
        ' ; confiance ' + (c.score != null ? c.score + ' %' : '?') + (c.periods ? ' (' + c.periods + ' périodes testées)' : '') + (p.withdrawal && p.withdrawal.text ? ' ; retrait : ' + p.withdrawal.text : '') + (p.pitch ? ' — « ' + p.pitch + ' »' : ''));
    });
    if (!plans.length) L.push('- (aucun plan publié pour le moment)');
    const F2 = folio();
    L.push('', '## Mon portefeuille');
    if (!F2.length) L.push('- vide');
    F2.forEach((x) => {
      const p = plans.find((y) => y.fxId === x.planId) || x.plan || {}, a = actOf(x);
      let line = '- ' + (p.title || x.planId) + ' : ' + PV.money.format(x.amount);
      if (a && a.machine_id) {
        const v = liveValue(a), g = progressOf(a, seriesOf(a, snapsBy[a.machine_id]));
        line += ', ' + statusOf(a)[1].toLowerCase() + ' depuis ' + Math.floor(g.months) + ' mois, valeur actuelle ' + PV.money.format(v.value) + (g.target > 0 ? ', ' + Math.round(g.pct) + ' % de l\'objectif atteint' : '');
      } else line += a ? ', ' + statusOf(a)[1].toLowerCase() : ', choisi mais pas encore activé';
      L.push(line);
    });
    L.push('', '## Ma question', ($('clAiQ').value || '').trim() || 'Comment répartir mon budget entre ces plans ?');
    return L.join('\n');
  }
  function openAi() {
    const inv = folio().reduce((t, x) => t + (Number(x.amount) || 0), 0);
    if (inv && !$('clAi').dataset.init) $('clAiBudget').value = Math.max(0, Math.round(inv / 100) * 100);
    $('clAi').dataset.init = '1';
    $('clAiCtx').textContent = aiContext();
    $('clAi').hidden = false;
  }
  $('clAiBtn').addEventListener('click', openAi);
  $('clAi').addEventListener('input', () => { $('clAiCtx').textContent = aiContext(); });
  $('clAi').addEventListener('change', () => { $('clAiCtx').textContent = aiContext(); });
  $('clAi').addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-close]')) { $('clAi').hidden = true; return; }
    const b = ev.target.closest('[data-ai]');
    if (!b) return;
    const text = aiContext(), url = { chatgpt: 'https://chatgpt.com/?q=', claude: 'https://claude.ai/new?q=' }[b.dataset.ai];
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch (e) { /* presse-papiers refusé */ }
    if (!url) return toast(copied ? 'Contexte copié : collez-le dans l\'IA de votre choix (Ctrl+V).' : 'Copie impossible : sélectionnez le texte de « Voir ce qui sera envoyé à l\'IA ».');
    const full = url + encodeURIComponent(text);
    if (full.length <= 7500) window.open(full, '_blank', 'noopener');
    else { window.open(url.replace(/\?q=$/, '').replace(/new$/, 'new'), '_blank', 'noopener'); toast(copied ? 'Contexte trop long pour le lien : il est copié, collez-le dans la conversation (Ctrl+V).' : 'Contexte trop long : copiez-le depuis « Voir ce qui sera envoyé à l\'IA ».'); }
  });

  if (PREVIEW) { $('clPreview').hidden = false; window.addEventListener('storage', (e) => { if (e.key === 'forexia.fx') { plans = previewPlans(); if (view === 'plans') renderPlans(); } }); }
  updateCount();
  startLive();
  load();
})();
