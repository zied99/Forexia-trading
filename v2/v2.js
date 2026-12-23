/* Forexia v2 : nouveau cadre de la page (barre latérale, tableau de bord, simulateur en étapes, palette Ctrl+K).
 * Le moteur reste celui de la v1 (js/app.js et les autres) : ce fichier ne fait que réorganiser la page et relayer les
 * clics vers les boutons d'origine, qui gardent leurs actions. Mêmes données (stockage, passerelle, agent) que la v1. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const read = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const pref = (k, v) => { try { if (v === undefined) return localStorage.getItem('forexia.v2.' + k); localStorage.setItem('forexia.v2.' + k, v); } catch (e) { return null; } return null; };
  const nf1 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 }), nf0 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
  const pct = (v) => (Number.isFinite(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + nf1.format(Math.abs(v)) + ' %' : '—');
  const tone = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const median = (a) => { const v = a.filter(Number.isFinite).sort((x, y) => x - y); return v.length ? (v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : NaN; };
  const frDate = (d) => { if (!d) return ''; const x = new Date(d); return isNaN(x) ? String(d) : x.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }); };
  const ago = (d) => { const s = (Date.now() - new Date(d).getTime()) / 1000; if (!Number.isFinite(s)) return ''; if (s < 90) return 'à l\'instant'; if (s < 3600) return 'il y a ' + Math.round(s / 60) + ' min'; if (s < 86400) return 'il y a ' + Math.round(s / 3600) + ' h'; return 'il y a ' + Math.round(s / 86400) + ' j'; };

  // ---------- icônes (traits, 24×24) ----------
  const P = {
    home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
    sim: 'M3 3v18h18M7 14l4-4 3 3 6-6',
    eval: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
    fx: 'M3 7h18v13H3zM8 7V4h8v3M3 12h18',
    deep: 'M10 2v6L4.5 18A2 2 0 0 0 6.3 21h11.4a2 2 0 0 0 1.8-3L14 8V2M8.5 2h7M7 15h10',
    pat: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 17h6M17 14v6',
    agent: 'M12 2a3 3 0 0 1 3 3v1h2a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3h2V5a3 3 0 0 1 3-3zM9 12h.01M15 12h.01M9 16h6',
    live: 'M2 12h4l3-8 4 16 3-8h6',
    client: 'M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    db: 'M4 5c0 1.7 3.6 3 8 3s8-1.3 8-3-3.6-3-8-3-8 1.3-8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
    set: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    theme: 'M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.3-4.3',
    menu: 'M3 6h18M3 12h18M3 18h18',
    play: 'M6 4l14 8-14 8z',
    collapse: 'M15 18l-6-6 6-6',
    back: 'M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-1',
    batch: 'M4 6h16M4 12h16M4 18h10',
    shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
    bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
    star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z',
  };
  const ico = (k, c) => '<svg class="v2-ico' + (c ? ' ' + c : '') + '" viewBox="0 0 24 24" aria-hidden="true"><path d="' + P[k] + '"/></svg>';

  // ---------- navigation ----------
  const NAV = [
    { group: 'Espace de travail', items: [
      { id: 'home', label: 'Tableau de bord', icon: 'home', view: 'home' },
      { id: 'sim', label: 'Simulateur', icon: 'sim', view: 'sim', kbd: 'S' },
      { id: 'eval', label: 'Évaluation', icon: 'eval', proxy: 'evalBtn', count: 'evalCount', kbd: 'E' },
      { id: 'fx', label: 'Plans FX', icon: 'fx', proxy: 'fxBtn', count: 'fxCount', kbd: 'F' },
    ] },
    { group: 'Analyse', items: [
      { id: 'deep', label: 'Deep évaluation', icon: 'deep', proxy: 'deepBtn' },
      { id: 'pat', label: 'Patterns', icon: 'pat', proxy: 'patBtn' },
      { id: 'agent', label: 'Guide de l\'agent IA', icon: 'agent', proxy: 'agBtn', tag: 'agNow' },
    ] },
    { group: 'Production', items: [
      { id: 'live', label: 'Trading réel', icon: 'live', href: 'admin.html', ext: true },
      { id: 'client', label: 'Page client (aperçu)', icon: 'client', href: 'client.html?apercu', ext: true },
    ] },
    { group: 'Système', items: [
      { id: 'db', label: 'Base de données', icon: 'db', proxy: 'dbBtn', status: true },
      { id: 'set', label: 'Paramètres', icon: 'set', proxy: 'setBtn' },
    ] },
  ];
  const VIEWS = { home: ['Tableau de bord', 'Vos stratégies, vos plans et leur santé, d\'un coup d\'œil'], sim: ['Simulateur', 'Construire une stratégie, la tester, l\'améliorer'] };

  function navItem(it) {
    const tag = it.href ? 'a' : 'button';
    const attrs = it.href ? ' href="' + it.href + '"' + (it.ext ? ' target="_blank" rel="noopener"' : '') : ' type="button"';
    return '<' + tag + ' class="v2-nav-item" data-nav="' + it.id + '"' + attrs + ' title="' + esc(it.label) + '">' + ico(it.icon) + '<span class="v2-nav-label">' + esc(it.label) + '</span>' +
      (it.count ? '<span class="v2-badge" data-mirror="' + it.count + '">0</span>' : '') + (it.tag ? '<span class="v2-chip" data-mirror="' + it.tag + '"></span>' : '') +
      (it.status ? '<span class="v2-dot" id="v2DbDot"></span>' : '') + (it.ext ? '<span class="v2-ext">↗</span>' : '') + '</' + tag + '>';
  }

  // ---------- construction du cadre ----------
  const body = document.body, oldTop = document.querySelector('header.topbar'), main = document.querySelector('main.layout'), foot = document.querySelector('footer.foot'), cloud = $('cloudBanner');
  const app = document.createElement('div'); app.className = 'v2-app';
  const side = document.createElement('aside'); side.className = 'v2-side'; side.id = 'v2Side';
  side.innerHTML = '<div class="v2-brand"><span class="v2-logo" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M6 22l6-7 5 4 9-11" /></svg></span><span class="v2-brand-txt">Forexia<small>Backtest &amp; plans FX</small></span>' +
    '<button type="button" class="v2-icon-btn v2-collapse" id="v2Collapse" title="Réduire la barre latérale" aria-label="Réduire la barre latérale">' + ico('collapse') + '</button></div>' +
    '<button type="button" class="v2-search" id="v2SearchBtn">' + ico('search') + '<span class="v2-nav-label">Rechercher une action…</span><kbd>Ctrl K</kbd></button>' +
    '<nav class="v2-nav" aria-label="Navigation">' + NAV.map((g) => '<div class="v2-group"><p class="v2-group-t">' + esc(g.group) + '</p>' + g.items.map(navItem).join('') + '</div>').join('') + '</nav>' +
    '<div class="v2-side-foot" id="v2SideFoot"><div class="v2-user" id="v2User"></div>' +
    '<div class="v2-side-tools"><button type="button" class="v2-icon-btn" id="v2Theme" title="Thème clair / sombre" aria-label="Thème clair / sombre">' + ico('theme') + '</button>' +
    '<a class="v2-icon-btn" href="index.html" title="Revenir à l\'ancienne interface" aria-label="Ancienne interface">' + ico('back') + '</a>' +
    '<span class="v2-ver">v2 · <span data-mirror="appVersion"></span></span></div></div>';
  const wrap = document.createElement('div'); wrap.className = 'v2-main';
  const top = document.createElement('header'); top.className = 'v2-top';
  top.innerHTML = '<button type="button" class="v2-icon-btn v2-burger" id="v2Burger" aria-label="Menu">' + ico('menu') + '</button>' +
    '<div class="v2-title"><h1 id="v2Title"></h1><p id="v2Sub"></p></div>' +
    '<div class="v2-top-actions"><button type="button" class="v2-pill" id="v2Bridge" title="Passerelle MT5 : ouvrir la base de données"><span class="v2-dot" id="v2BridgeDot"></span><span id="v2BridgeTxt">passerelle</span></button>' +
    '<button type="button" class="v2-btn ghost" id="v2Cmd" title="Toutes les actions (Ctrl K)">' + ico('search') + '<span>Actions</span><kbd>Ctrl K</kbd></button>' +
    '<button type="button" class="v2-btn primary" id="v2Run" title="Lancer le backtest (Ctrl Entrée)">' + ico('play') + '<span>Lancer le backtest</span></button></div>';
  const home = document.createElement('section'); home.className = 'v2-view v2-home'; home.id = 'v2Home';
  body.insertBefore(app, oldTop || main);
  app.append(side, wrap);
  wrap.append(top);
  if (cloud) wrap.append(cloud);
  wrap.append(home, main);
  if (foot) wrap.append(foot);
  main.classList.add('v2-view'); main.id = main.id || 'v2Sim';
  const scrim = document.createElement('div'); scrim.className = 'v2-scrim'; scrim.id = 'v2Scrim'; body.append(scrim);
  // la puce utilisateur et le bouton « Se connecter » d'origine vont dans le pied de la barre latérale
  ['userChip', 'loginBtn'].forEach((id) => { const el = $(id); if (el) $('v2User').append(el); });
  if (oldTop) oldTop.classList.add('v2-old-top');

  // reflets des compteurs et états d'origine (mis à jour par app.js)
  function mirror() {
    document.querySelectorAll('[data-mirror]').forEach((el) => { const src = $(el.dataset.mirror); const t = src ? src.textContent.trim() : ''; if (el.textContent !== t) el.textContent = t; el.classList.toggle('zero', t === '0' || t === ''); });
    const dot = $('dbDot'), txt = $('dbSyncState'), on = dot && !dot.classList.contains('off');
    $('v2BridgeDot').className = 'v2-dot ' + (on ? 'on' : 'off'); $('v2DbDot').className = 'v2-dot ' + (on ? 'on' : 'off');
    $('v2BridgeTxt').textContent = txt ? txt.textContent.trim() || (on ? 'passerelle connectée' : 'passerelle off') : 'passerelle';
  }
  const mo = new MutationObserver(() => { cancelAnimationFrame(mirror.f); mirror.f = requestAnimationFrame(mirror); });
  ['evalCount', 'fxCount', 'agNow', 'dbDot', 'dbSyncState', 'appVersion'].forEach((id) => { const el = $(id); if (el) mo.observe(el, { childList: true, characterData: true, subtree: true, attributes: true }); });
  mirror();

  // ---------- vues ----------
  let view = 'home', armed = false;
  function setView(v, opts) {
    view = v === 'sim' ? 'sim' : 'home';
    home.hidden = view !== 'home'; main.hidden = view !== 'sim';
    body.dataset.v2View = view;
    $('v2Title').textContent = VIEWS[view][0]; $('v2Sub').textContent = VIEWS[view][1];
    document.querySelectorAll('.v2-nav-item[data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
    pref('view', view);
    if (!opts || !opts.keepHash) history.replaceState(null, '', '#' + (view === 'sim' ? 'simulateur' : 'accueil'));
    if (view === 'home') renderHome();
    closeSide();
    if (!opts || !opts.noScroll) wrap.scrollTop = 0, window.scrollTo(0, 0);
  }
  side.addEventListener('click', (ev) => {
    const it = ev.target.closest('.v2-nav-item'); if (!it) return;
    const n = NAV.flatMap((g) => g.items).find((x) => x.id === it.dataset.nav); if (!n) return;
    if (n.view) return setView(n.view);
    if (n.proxy) { const b = $(n.proxy); if (b) b.click(); closeSide(); }
  });
  $('v2Theme').addEventListener('click', () => { const b = $('themeToggle'); if (b) b.click(); });
  $('v2Bridge').addEventListener('click', () => { const b = $('dbBtn'); if (b) b.click(); });
  $('v2Run').addEventListener('click', () => { setView('sim', { noScroll: true }); $('form').requestSubmit(); });
  $('form').addEventListener('submit', () => { if (view !== 'sim') setView('sim', { noScroll: true }); }, true);
  // barre latérale réduite (ordinateur) ou tiroir (téléphone)
  const setCollapsed = (on) => { body.classList.toggle('v2-collapsed', on); pref('collapsed', on ? '1' : '0'); };
  setCollapsed(pref('collapsed') === '1');
  $('v2Collapse').addEventListener('click', () => setCollapsed(!body.classList.contains('v2-collapsed')));
  function closeSide() { body.classList.remove('v2-side-open'); }
  $('v2Burger').addEventListener('click', () => body.classList.toggle('v2-side-open'));
  scrim.addEventListener('click', closeSide);

  // ---------- simulateur en étapes ----------
  const form = $('form'), secs = Array.from(form.children).filter((x) => x.tagName === 'SECTION');
  const STEPS = [['Stratégie', 'Modèle, règles et gestion des trades'], ['Marché & capital', 'Paire, levier, capital, période, lot'], ['Données', 'Source des cours, unité de temps']];
  let step = Math.min(secs.length - 1, Math.max(0, Number(pref('step')) || 0)), allSteps = pref('allSteps') === '1';
  const stepsNav = document.createElement('div'); stepsNav.className = 'v2-steps'; stepsNav.id = 'v2Steps';
  form.insertBefore(stepsNav, form.firstChild);
  secs.forEach((s, i) => {
    s.classList.add('v2-step');
    const h = s.querySelector('h2'); if (h) h.textContent = h.textContent.replace(/^\d+\.\s*/, '');
    if (i < secs.length - 1) {
      const nx = document.createElement('div'); nx.className = 'v2-next';
      nx.innerHTML = '<button type="button" class="v2-btn ghost small" data-step-go="' + (i + 1) + '">Étape suivante : ' + esc(STEPS[i + 1][0]) + ' →</button>';
      s.append(nx);
    }
  });
  const val = (id) => { const el = $(id); if (!el) return ''; if (el.tagName === 'SELECT') { const o = el.options[el.selectedIndex]; return o ? o.textContent.trim() : ''; } return el.value; };
  function stepSummary(i) {
    try {
      if (i === 0) return val('stratName') || 'Sans nom';
      if (i === 1) return [val('pair'), val('capital') ? nf0.format(Number(val('capital'))) + ' €' : '', val('leverage')].filter(Boolean).join(' · ');
      const src = form.querySelector('input[name="source"]:checked'), lab = src ? { broker: 'MT5', online: 'BCE en ligne', csv: 'CSV', synthetic: 'Données simulées' }[src.value] || src.value : '';
      return [lab, src && src.value === 'broker' ? val('brokerTf') : ''].filter(Boolean).join(' · ');
    } catch (e) { return ''; }
  }
  function renderSteps() {
    stepsNav.innerHTML = '<div class="v2-steps-row">' + secs.map((s, i) => '<button type="button" class="v2-step-tab' + (!allSteps && i === step ? ' active' : '') + (i < step && !allSteps ? ' done' : '') + '" data-step="' + i + '"><span class="v2-step-n">' + (i + 1) + '</span><span class="v2-step-t"><b>' + esc(STEPS[i] ? STEPS[i][0] : 'Étape ' + (i + 1)) + '</b><small>' + esc(stepSummary(i)) + '</small></span></button>').join('') + '</div>' +
      '<label class="v2-switch"><input type="checkbox" id="v2AllSteps"' + (allSteps ? ' checked' : '') + '><span></span>Tout afficher</label>';
    secs.forEach((s, i) => s.classList.toggle('v2-step-off', !allSteps && i !== step));
    form.classList.toggle('v2-all', allSteps);
  }
  function setStep(i) { step = Math.max(0, Math.min(secs.length - 1, i)); allSteps = false; pref('allSteps', '0'); pref('step', String(step)); renderSteps(); }
  stepsNav.addEventListener('click', (ev) => { const t = ev.target.closest('[data-step]'); if (t) { setStep(Number(t.dataset.step)); form.scrollIntoView({ block: 'start', behavior: 'smooth' }); } });
  stepsNav.addEventListener('change', (ev) => { if (ev.target.id === 'v2AllSteps') { allSteps = ev.target.checked; pref('allSteps', allSteps ? '1' : '0'); renderSteps(); } });
  form.addEventListener('click', (ev) => { const g = ev.target.closest('[data-step-go]'); if (g) { setStep(Number(g.dataset.stepGo)); stepsNav.scrollIntoView({ block: 'start', behavior: 'smooth' }); } });
  form.addEventListener('change', () => { clearTimeout(renderSteps.t); renderSteps.t = setTimeout(renderSteps, 120); });
  form.addEventListener('input', () => { clearTimeout(renderSteps.t); renderSteps.t = setTimeout(renderSteps, 300); });
  renderSteps();
  // un champ masqué que la page veut montrer (focus, défilement) : on ouvre son étape, et le simulateur si besoin
  function reveal(el) {
    if (!el || !el.closest || !body.contains(el)) return;
    const s = el.closest('.v2-step'); if (s && s.classList.contains('v2-step-off')) { step = secs.indexOf(s); pref('step', String(step)); renderSteps(); }
    if (armed && view !== 'sim' && main.contains(el) && !el.closest('.modal')) setView('sim', { noScroll: true });
  }
  const f0 = HTMLElement.prototype.focus, s0 = Element.prototype.scrollIntoView;
  HTMLElement.prototype.focus = function (o) { reveal(this); return f0.call(this, o); };
  Element.prototype.scrollIntoView = function (o) { reveal(this); return s0.call(this, o); };
  ['pointerdown', 'keydown'].forEach((t) => window.addEventListener(t, () => { armed = true; }, { once: true, capture: true }));
  // la page affiche une erreur de formulaire : on montre le simulateur
  const fe = $('formError'); if (fe) new MutationObserver(() => { if (fe.textContent.trim() && armed) { setView('sim', { noScroll: true }); allSteps = true; renderSteps(); } }).observe(fe, { childList: true, characterData: true, subtree: true });

  // ---------- tableau de bord ----------
  const evals = () => { const l = read('forexia.evaluations', []); return Array.isArray(l) ? l : []; };
  function sparkHist(vals) {
    const v = vals.filter(Number.isFinite); if (v.length < 2) return '<p class="v2-empty-s">Lancez quelques simulations pour voir leur répartition.</p>';
    const lo = Math.max(-60, Math.min(...v)), hi = Math.min(120, Math.max(...v)), n = 24, w = (hi - lo) / n || 1, bins = new Array(n).fill(0);
    v.forEach((x) => { bins[Math.max(0, Math.min(n - 1, Math.floor((Math.max(lo, Math.min(hi, x)) - lo) / w)))]++; });
    const mx = Math.max(...bins), W = 480, H = 120, bw = W / n;
    const zero = lo < 0 && hi > 0 ? ((0 - lo) / (hi - lo)) * W : null;
    return '<svg class="v2-hist" viewBox="0 0 ' + W + ' ' + (H + 18) + '" role="img" aria-label="Répartition des résultats des simulations">' +
      bins.map((b, i) => { const x0 = lo + i * w, h = mx ? (b / mx) * (H - 6) : 0; return '<rect class="' + (x0 + w / 2 >= 0 ? 'up' : 'down') + '" x="' + (i * bw + 1).toFixed(1) + '" y="' + (H - h).toFixed(1) + '" width="' + (bw - 2).toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2"><title>' + nf0.format(x0) + ' à ' + nf0.format(x0 + w) + ' % : ' + b + '</title></rect>'; }).join('') +
      (zero != null ? '<line x1="' + zero.toFixed(1) + '" x2="' + zero.toFixed(1) + '" y1="0" y2="' + H + '" class="zero"/>' : '') +
      '<text x="0" y="' + (H + 14) + '">' + pct(lo) + '</text><text x="' + W + '" y="' + (H + 14) + '" text-anchor="end">' + pct(hi) + '</text>' + (zero != null ? '<text x="' + zero.toFixed(1) + '" y="' + (H + 14) + '" text-anchor="middle">0</text>' : '') + '</svg>';
  }
  const trkBadge = (k) => {
    if (!k) return '<span class="v2-tag muted">suiveur : jamais contrôlé</span>';
    if (k.error) return '<span class="v2-tag muted">suiveur : contrôle impossible</span>';
    if (!k.ready) return '<span class="v2-tag muted">suiveur : pas encore jugé</span>';
    const lv = k.level || (k.index >= 75 ? 'ok' : k.index >= 50 ? 'watch' : k.index >= 25 ? 'alert' : 'stop');
    return '<span class="v2-tag ' + ({ ok: 'up', watch: 'warn', alert: 'down', stop: 'down' }[lv] || '') + '">' + esc((k.icon || '') + ' ' + (k.label || lv)) + ' · ' + esc(k.index) + '/100</span>';
  };
  function renderHome() {
    if (view !== 'home') return;
    const E = evals(), fx = read('forexia.fx', []).filter((f) => f && !f.archived), B = read('forexia.batches', []), set = Object.assign({ robustMin: 70, robustBlock: true }, read('forexia.settings', {}));
    const pub = fx.filter((f) => f.publicPlan), bad = pub.filter((f) => f.tracker && f.tracker.ready && (f.tracker.level === 'alert' || f.tracker.level === 'stop' || f.tracker.index < 50));
    const R = E.map((e) => e.returnPct).filter(Number.isFinite), wins = R.filter((v) => v > 0).length;
    const last = E.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const userEl = $('userName'), who = userEl && userEl.textContent.trim();
    const h = new Date().getHours(), hello = h < 5 ? 'Bonne nuit' : h < 18 ? 'Bonjour' : 'Bonsoir';
    const bridgeOn = $('dbDot') && !$('dbDot').classList.contains('off');
    const kpi = (icon, label, value, sub, cls, go) => '<button type="button" class="v2-kpi ' + (cls || '') + '"' + (go ? ' data-go="' + go + '"' : '') + '><span class="v2-kpi-ico">' + ico(icon) + '</span><span class="v2-kpi-l">' + label + '</span><b>' + value + '</b><small>' + sub + '</small></button>';
    // classement des stratégies : résultat médian de leurs simulations
    const by = new Map(); E.forEach((e) => { if (!e.name || !Number.isFinite(e.returnPct)) return; if (!by.has(e.name)) by.set(e.name, []); by.get(e.name).push(e); });
    const board = Array.from(by.entries()).filter(([, L]) => L.length >= 3).map(([n, L]) => ({ n, c: L.length, med: median(L.map((e) => e.returnPct)), win: (L.filter((e) => e.returnPct > 0).length / L.length) * 100, dd: median(L.map((e) => e.maxDrawdownPct)), pairs: [...new Set(L.map((e) => e.pair))].slice(0, 2).join(', ') }))
      .sort((a, b) => b.win - a.win || b.med - a.med).slice(0, 6);
    let x = '<div class="v2-hero"><div><p class="v2-eyebrow">' + esc(new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })) + '</p><h2>' + hello + (who ? ', ' + esc(who) : '') + ' 👋</h2>' +
      '<p>' + (E.length ? E.length + ' simulation' + (E.length > 1 ? 's' : '') + ', ' + fx.length + ' plan' + (fx.length > 1 ? 's' : '') + ' FX dont ' + pub.length + ' mis en avant chez les clients.' : 'Commencez par une première simulation : choisissez un modèle de stratégie, une paire, puis lancez.') +
      (bad.length ? ' <b class="down">' + bad.length + ' plan' + (bad.length > 1 ? 's' : '') + ' mis en avant à surveiller.</b>' : '') + '</p></div>' +
      '<div class="v2-hero-acts"><button type="button" class="v2-btn primary" data-go="sim">' + ico('play') + 'Nouvelle simulation</button><button type="button" class="v2-btn ghost" data-go="lot">' + ico('batch') + 'Lancer un lot</button></div></div>';
    x += '<div class="v2-kpis">' +
      kpi('sim', 'Simulations', nf0.format(E.length), R.length ? Math.round((wins / R.length) * 100) + ' % gagnantes · médiane ' + pct(median(R)) : 'aucune pour l\'instant', '', 'eval') +
      kpi('batch', 'Batchs', nf0.format(B.length), B.length ? 'dernier : ' + esc(String((B.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || {}).name || '').slice(0, 34)) : 'lots de simulations enregistrés', '', 'eval') +
      kpi('fx', 'Plans FX', nf0.format(fx.length), pub.length + ' mis en avant · ' + read('forexia.fx', []).filter((f) => f && f.archived).length + ' archivés', '', 'fx') +
      kpi('shield', 'Suiveur', bad.length ? bad.length + ' à surveiller' : pub.length ? 'RAS' : '—', pub.length ? pub.filter((f) => f.tracker && f.tracker.ready).length + ' / ' + pub.length + ' plans contrôlés' : 'aucun plan mis en avant', bad.length ? 'alert' : pub.length ? 'good' : '', 'fx') +
      kpi('bolt', 'Passerelle MT5', bridgeOn ? 'Connectée' : 'Hors ligne', bridgeOn ? 'simulations sur le serveur du courtier' : 'lancez demarrer-passerelle.bat', bridgeOn ? 'good' : 'warn', 'db') +
      kpi('set', 'Robustesse exigée', set.robustMin + ' %', set.robustBlock !== false ? 'bloquante pour publier' : 'simple avertissement', '', 'set') + '</div>';
    x += '<div class="v2-grid">';
    // dernières simulations
    x += '<article class="v2-card v2-span2"><header><h3>Dernières simulations</h3><button type="button" class="v2-link" data-go="eval">Tout voir →</button></header>' +
      (last.length ? '<div class="v2-table-wrap"><table class="v2-table"><thead><tr><th>Stratégie</th><th>Paire</th><th class="v2-col-period">Période</th><th class="r">Résultat</th><th class="r">Baisse max</th><th class="r">Trades</th></tr></thead><tbody>' +
        last.slice(0, 8).map((e) => '<tr data-go="eval"><td><b>' + esc(e.name) + '</b><small>' + esc(ago(e.at)) + (e.data ? ' · ' + esc(String(e.data).slice(0, 30)) : '') + '</small></td><td>' + esc(e.pair || '') + '</td><td class="v2-col-period">' + esc(frDate(e.from)) + ' → ' + esc(frDate(e.to)) + '</td>' +
          '<td class="r"><b class="' + tone(e.returnPct) + '">' + pct(e.returnPct) + '</b></td><td class="r down">' + (Number.isFinite(e.maxDrawdownPct) ? '−' + nf1.format(Math.abs(e.maxDrawdownPct)) + ' %' : '—') + '</td><td class="r">' + esc(e.trades == null ? '' : e.trades) + '</td></tr>').join('') + '</tbody></table></div>'
        : '<div class="v2-empty"><p>Aucune simulation pour l\'instant.</p><button type="button" class="v2-btn primary small" data-go="sim">Faire une première simulation</button></div>') + '</article>';
    // répartition des résultats
    x += '<article class="v2-card"><header><h3>Répartition des résultats</h3><span class="v2-muted">' + Math.min(R.length, 300) + ' dernières</span></header>' + sparkHist(last.slice(0, 300).map((e) => e.returnPct)) +
      (R.length ? '<div class="v2-mini"><span><i class="up"></i>' + wins + ' gagnantes</span><span><i class="down"></i>' + (R.length - wins) + ' perdantes</span></div>' : '') + '</article>';
    // classement des stratégies
    x += '<article class="v2-card v2-span2"><header><h3>Stratégies les plus régulières</h3><span class="v2-muted">au moins 3 simulations · classées par part de gagnantes</span></header>' +
      (board.length ? '<div class="v2-board">' + board.map((s, i) => '<div class="v2-board-row"><span class="v2-rank">' + (i + 1) + '</span><span class="v2-board-n"><b>' + esc(s.n) + '</b><small>' + s.c + ' simulations · ' + esc(s.pairs) + '</small></span>' +
        '<span class="v2-meter" title="' + Math.round(s.win) + ' % de simulations gagnantes"><i style="width:' + Math.round(s.win) + '%"></i></span><span class="v2-board-v"><b>' + Math.round(s.win) + ' %</b><small>gagnantes</small></span><span class="v2-board-v"><b class="' + tone(s.med) + '">' + pct(s.med) + '</b><small>médiane</small></span></div>').join('') + '</div>'
        : '<p class="v2-empty-s">Le classement apparaît dès qu\'une stratégie a 3 simulations ou plus (lancez un lot).</p>') + '</article>';
    // plans FX
    const fxs = fx.slice().sort((a, b) => (b.publicPlan ? 1 : 0) - (a.publicPlan ? 1 : 0) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 6);
    x += '<article class="v2-card"><header><h3>Plans FX</h3><button type="button" class="v2-link" data-go="fx">Gérer →</button></header>' +
      (fxs.length ? '<ul class="v2-fx">' + fxs.map((f) => { const med = f.scenarios && Number.isFinite(f.scenarios.med) ? f.scenarios.med - 100 : NaN, rob = f.requal && f.requal.robust && f.requal.robust.score;
        return '<li data-go="fx"><div class="v2-fx-top">' + (f.publicPlan ? '<span class="v2-star" title="Mis en avant chez les clients">' + ico('star') + '</span>' : '') + '<b>' + esc(f.name) + '</b></div>' +
          '<div class="v2-fx-meta">' + (Number.isFinite(med) ? '<span class="' + tone(med) + '">' + pct(med) + ' médiane</span>' : '') + (f.riskNote ? '<span>risque ' + esc(f.riskNote) + '/7</span>' : '') + (rob != null ? '<span class="' + (rob >= set.robustMin ? 'up' : 'down') + '">robustesse ' + esc(rob) + ' %</span>' : '') + '</div>' +
          (f.publicPlan ? trkBadge(f.tracker) : '') + '</li>'; }).join('') + '</ul>'
        : '<div class="v2-empty"><p>Aucun plan FX.</p><p class="v2-muted">Évaluation → « 💼 Enregistrer un FX » sur un batch gagnant.</p></div>') + '</article>';
    // raccourcis
    const Q = [['eval', 'Évaluer mes simulations', 'Tableau, batchs, époques, robustesse', 'eval'], ['agent', 'Chercher avec l\'agent IA', 'Choisir sa méthode de recherche', 'agent'], ['deep', 'Deep évaluation d\'un FX', 'Le rejouer sur toute sa période', 'deep'],
      ['pat', 'Analyse des patterns', 'Les formes passées qui ressemblent à aujourd\'hui', 'pat'], ['live', 'Trading réel', 'Machines MT5, plans en cours, suiveur', 'live'], ['client', 'Voir la page client', 'Les plans tels qu\'un client les voit', 'client']];
    x += '<article class="v2-card v2-span3"><header><h3>Aller plus loin</h3></header><div class="v2-quick">' + Q.map((q) => '<button type="button" class="v2-q" data-go="' + q[3] + '"><span class="v2-q-ico">' + ico(q[0]) + '</span><span><b>' + esc(q[1]) + '</b><small>' + esc(q[2]) + '</small></span></button>').join('') + '</div></article>';
    x += '</div>';
    home.innerHTML = x;
  }
  function go(where) {
    if (where === 'sim') return setView('sim');
    if (where === 'lot') { setView('sim'); setStep(1); const c = $('batchCount'); if (c) setTimeout(() => { c.focus(); c.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 60); return; }
    const n = NAV.flatMap((g) => g.items).find((x) => x.id === where); if (!n) return;
    if (n.href) return window.open(n.href, '_blank', 'noopener');
    if (n.proxy) { const b = $(n.proxy); if (b) b.click(); }
  }
  home.addEventListener('click', (ev) => { const g = ev.target.closest('[data-go]'); if (g) go(g.dataset.go); });
  setInterval(() => { if (view === 'home' && document.visibilityState === 'visible' && !document.querySelector('.modal:not([hidden]):not(.win-min)')) renderHome(); }, 15000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') renderHome(); });

  // ---------- palette de commandes (Ctrl K) ----------
  const ACTIONS = [
    ['Aller au tableau de bord', 'home', () => setView('home')], ['Ouvrir le simulateur', 'sim', () => setView('sim')],
    ['Lancer le backtest', 'play', () => $('v2Run').click()], ['Lancer un lot de simulations', 'batch', () => go('lot')],
    ['Stratégie aléatoire', 'bolt', () => { setView('sim'); setStep(0); const b = $('randomBtn'); if (b) b.click(); }],
    ['Enregistrer la stratégie', 'star', () => { setView('sim'); setStep(0); const b = $('saveStrat'); if (b) b.click(); }],
    ['Évaluation des simulations', 'eval', () => go('eval')], ['Plans FX', 'fx', () => go('fx')], ['Chercheur de FX', 'fx', () => { go('fx'); setTimeout(() => { const b = $('fxMinerBtn'); if (b) b.click(); }, 150); }],
    ['Robustesse des simulations affichées', 'shield', () => { go('eval'); setTimeout(() => { const b = $('evalRobBtn'); if (b) b.click(); }, 200); }],
    ['Ajuster avec la robustesse', 'shield', () => { go('eval'); setTimeout(() => { const b = $('evalRobAdjBtn'); if (b) b.click(); }, 200); }],
    ['Deep évaluation d\'un FX', 'deep', () => go('deep')], ['Analyse des patterns', 'pat', () => go('pat')], ['Guide de l\'agent IA', 'agent', () => go('agent')],
    ['Base de données et passerelle MT5', 'db', () => go('db')], ['Paramètres', 'set', () => go('set')], ['Trading réel (admin)', 'live', () => go('live')], ['Page client (aperçu)', 'client', () => go('client')],
    ['Thème clair / sombre', 'theme', () => $('v2Theme').click()], ['Réduire / déplier la barre latérale', 'collapse', () => $('v2Collapse').click()],
    ['Revenir à l\'ancienne interface', 'back', () => { location.href = 'index.html'; }],
  ];
  const pal = document.createElement('div'); pal.className = 'v2-pal'; pal.id = 'v2Pal'; pal.hidden = true;
  pal.innerHTML = '<div class="v2-pal-bg" data-pal-close></div><div class="v2-pal-box" role="dialog" aria-modal="true" aria-label="Actions"><div class="v2-pal-in">' + ico('search') + '<input id="v2PalQ" type="text" placeholder="Que voulez-vous faire ?" autocomplete="off" spellcheck="false"><kbd>Échap</kbd></div><ul id="v2PalList" role="listbox"></ul></div>';
  body.append(pal);
  let palSel = 0, palItems = [];
  const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  function palRender() {
    const q = norm($('v2PalQ').value.trim());
    palItems = ACTIONS.filter((a) => !q || q.split(/\s+/).every((w) => norm(a[0]).includes(w)));
    palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
    $('v2PalList').innerHTML = palItems.length ? palItems.map((a, i) => '<li role="option" data-i="' + i + '" class="' + (i === palSel ? 'sel' : '') + '">' + ico(a[1]) + '<span>' + esc(a[0]) + '</span></li>').join('') : '<li class="none">Aucune action ne correspond.</li>';
  }
  function palOpen() { pal.hidden = false; $('v2PalQ').value = ''; palSel = 0; palRender(); setTimeout(() => f0.call($('v2PalQ')), 0); }
  function palClose() { pal.hidden = true; }
  function palRun(i) { const a = palItems[i]; if (!a) return; palClose(); a[2](); }
  $('v2PalQ').addEventListener('input', () => { palSel = 0; palRender(); });
  $('v2PalQ').addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') { palSel = Math.min(palItems.length - 1, palSel + 1); palRender(); ev.preventDefault(); }
    else if (ev.key === 'ArrowUp') { palSel = Math.max(0, palSel - 1); palRender(); ev.preventDefault(); }
    else if (ev.key === 'Enter') { palRun(palSel); ev.preventDefault(); }
    else if (ev.key === 'Escape') { palClose(); ev.preventDefault(); ev.stopPropagation(); }
  });
  pal.addEventListener('click', (ev) => { if (ev.target.closest('[data-pal-close]')) return palClose(); const li = ev.target.closest('li[data-i]'); if (li) palRun(Number(li.dataset.i)); });
  $('v2Cmd').addEventListener('click', palOpen); $('v2SearchBtn').addEventListener('click', palOpen);
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); if (pal.hidden) palOpen(); else palClose(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !document.querySelector('.modal:not([hidden]):not(.win-min)')) { ev.preventDefault(); $('v2Run').click(); }
  });

  // ---------- démarrage ----------
  const h0 = location.hash.replace('#', '');
  setView(h0 === 'simulateur' ? 'sim' : h0 === 'accueil' ? 'home' : pref('view') === 'sim' ? 'sim' : 'home', { noScroll: true });
  window.addEventListener('hashchange', () => { const h = location.hash.replace('#', ''); if (h === 'simulateur' || h === 'accueil') setView(h === 'simulateur' ? 'sim' : 'home', { keepHash: true }); });
  setTimeout(() => { mirror(); renderHome(); renderSteps(); }, 1200); // après le chargement des données (compte, passerelle)
  window.ForexiaV2 = { setView, setStep, renderHome };
})();
