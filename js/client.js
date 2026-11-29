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
  const amounts = {}; // montant saisi par plan

  const folio = () => { try { return JSON.parse(localStorage.getItem(FOLIO_KEY)) || []; } catch (e) { return []; } };
  const setFolio = (l) => { try { localStorage.setItem(FOLIO_KEY, JSON.stringify(l)); } catch (e) { /* ignoré */ } updateCount(); };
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
  function closeDetail() { $('clDetail').hidden = true; detailId = null; document.body.style.overflow = ''; }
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
    return { value: (Number(a.capital) || 0) + realized + floating, result: realized + floating, open: open, trades: L.filter((o) => o.entry !== 'in' && (o.kind === 'achat' || o.kind === 'vente')).length };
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
      }));
      liveErr = '';
    } catch (e) {
      if (e.code === 'auth') throw e;
      liveErr = e.code === 'schema' || /activations|machine/.test(e.message) ? 'Suivi du trading indisponible : exécutez à nouveau supabase/schema.sql dans Supabase.' : e.message;
    }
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
          (a.status === 'en cours' || v.open || v.trades ? '<small>' + v.open + ' position(s) · ' + v.trades + ' trade(s)</small>' : '');
        val = !a.machine_id ? '—' : '<b>' + PV.money.format(v.value) + '</b><small class="' + (v.result > 0.004 ? 'up' : v.result < -0.004 ? 'down' : '') + '">' + (v.result >= 0 ? '+' : '−') + PV.money.format(Math.abs(v.result)).replace('€', '').trim() + ' €</small>';
        if (a.machine_id && (a.status !== 'arrêté' || a.desired !== 'stop')) { live += v.value; liveN++; }
        if (!a.machine_id && a.status !== 'refusé') btns = '<button type="button" class="cl-ghost small cl-danger" data-cancel="' + PV.esc(a.id) + '">Annuler la demande</button>';
        else if (a.status === 'refusé' || (a.desired === 'stop' && a.status === 'arrêté')) btns = '<button type="button" class="cl-primary small" data-activate="' + PV.esc(x.id) + '">' + (a.status === 'refusé' ? 'Redemander' : 'Réactiver') + '</button>';
        else if (a.desired === 'stop') btns = '';
        else btns = (a.desired === 'pause' ? '<button type="button" class="cl-ghost small" data-act="' + PV.esc(a.id) + '|run">Reprendre</button>' : '<button type="button" class="cl-ghost small" data-act="' + PV.esc(a.id) + '|pause">Pause</button>') +
          '<button type="button" class="cl-ghost small cl-danger" data-act="' + PV.esc(a.id) + '|stop">Arrêter</button>';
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
    if (PREVIEW) { plans = previewPlans(); return go('plans'); }
    if (!C.session) return show('login');
    $('clUser').hidden = false; $('clName').textContent = C.user ? C.user.name : '';
    $('clGrid').innerHTML = '<div class="cl-empty">Chargement des plans…</div>'; show('plans');
    try { plans = await C.listPlans(); }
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
  $('clOut').addEventListener('click', async () => { await C.signOut(); $('clUser').hidden = true; plans = []; show('login'); });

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
  document.addEventListener('keydown', (ev) => { if (ev.key !== 'Escape') return; if (!$('clActivate').hidden) { $('clActivate').hidden = true; activating = null; } else if (!$('clChoose').hidden) { $('clChoose').hidden = true; choosing = null; } else if (!$('clDetail').hidden) closeDetail(); });
  $('clFolio').addEventListener('click', async (ev) => {
    const cn = ev.target.closest('[data-cancel]');
    if (cn) { const a = acts.find((y) => y.id === cn.dataset.cancel); if (a) cancelRequest(a); return; }
    const ac = ev.target.closest('[data-activate]');
    if (ac) { const x = folio().find((y) => y.id === ac.dataset.activate); if (x) openActivate(x); return; }
    const d = ev.target.closest('[data-act]');
    if (d) {
      const [id, want] = d.dataset.act.split('|'), a = acts.find((y) => y.id === id);
      if (!a) return;
      if (want === 'stop' && !confirm('Arrêter « ' + (a.label || 'ce plan') + ' » ?\nLe robot s\'arrête et ses positions ouvertes sont fermées au prix du marché.')) return;
      try { await C.updateActivation(id, { desired: want }); toast(want === 'stop' ? 'Arrêt demandé.' : want === 'pause' ? 'Pause demandée : les positions ouvertes sont conservées.' : 'Reprise demandée.'); await loadLive(); renderFolio(); }
      catch (e) { toast(e.message); }
      return;
    }
    const r = ev.target.closest('[data-remove]');
    if (!r) return;
    setFolio(folio().filter((x) => x.id !== r.dataset.remove)); renderFolio();
  });

  if (PREVIEW) { $('clPreview').hidden = false; window.addEventListener('storage', (e) => { if (e.key === 'forexia.fx') { plans = previewPlans(); if (view === 'plans') renderPlans(); } }); }
  updateCount();
  startLive();
  load();
})();
