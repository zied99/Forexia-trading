/* Forexia — fenêtre « 🧩 Analyse des patterns » (à part du simulateur).
 * Cherche dans l'historique d'une paire les formes qui ressemblent aux dernières bougies, superpose ce qui a suivi,
 * et en tire un avis (achat / vente / neutre). Moteur : js/patterns.js ; historiques : F.app.history (js/app.js). */
(function () {
  'use strict';
  const F = window.Forexia, PT = F.patterns, $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const nf = (v, d) => new Intl.NumberFormat('fr-FR', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }).format(v);
  const KEY = 'forexia.patterns.opts';
  const TFS = { online: ['D1', 'W1'], broker: ['M15', 'M30', 'H1', 'H4', 'D1'] };
  const DEF = { pair: '', source: 'online', tf: 'D1', years: 0, N: 30, H: 10, K: 25, minScore: 55, mirror: false, volAdjust: true, context: true };
  const PRESETS = [['Court terme', 15, 5], ['Swing', 30, 10], ['Long', 60, 20]];
  let o = Object.assign({}, DEF);
  try { Object.assign(o, JSON.parse(localStorage.getItem(KEY)) || {}); } catch (e) { /* réglages par défaut */ }
  const st = { data: null, prep: null, res: null, valid: null, scan: null, busy: '', stop: false, sel: -1, err: '' };

  const pipOf = (pair) => (/JPY/.test(pair) ? 0.01 : 0.0001);
  const pips = (lr, price, pair) => ((Math.exp(lr) - 1) * price) / pipOf(pair);
  const pct = (lr) => (Math.exp(lr) - 1) * 100;
  const sgn = (v, d) => (v > 0 ? '+' : v < 0 ? '−' : '') + nf(Math.abs(v), d);
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { /* ignoré */ } };
  const dateOf = (i) => { const b = st.data && st.data.bars[i]; return b ? String(b.date).slice(0, 16) : ''; };
  const frDate = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(String(d)); return m ? m[3] + '/' + m[2] + '/' + m[1].slice(2) + m[4] : d; };

  function sources() {
    const L = [['online', 'Cours BCE (journalier)']];
    if (F.app.hasBridge()) L.push(['broker', 'Courtier MT5 (passerelle)']);
    const c = F.app.csv(); if (c) L.push(['csv', 'Mon fichier CSV (' + c.tf + ')']);
    return L;
  }

  // ---------- rendu ----------
  function render() {
    const pairs = F.app.pairs();
    if (!o.pair || !pairs.includes(o.pair)) o.pair = F.app.currentPair();
    const srcs = sources(); if (!srcs.some((x) => x[0] === o.source)) o.source = 'online';
    const tfs = o.source === 'csv' ? [F.app.csv().tf] : TFS[o.source];
    if (!tfs.includes(o.tf)) o.tf = tfs.includes('D1') ? 'D1' : tfs[0];
    const sel = (id, list, val) => '<select id="' + id + '">' + list.map(([v, l]) => '<option value="' + esc(v) + '"' + (String(v) === String(val) ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';
    const yrs = o.source === 'online' ? [[0, 'Tout (depuis 1999)'], [20, '20 ans'], [10, '10 ans'], [5, '5 ans'], [3, '3 ans']] : [[1, '1 an'], [2, '2 ans'], [3, '3 ans'], [5, '5 ans'], [10, '10 ans']];
    if (!yrs.some((y) => y[0] === Number(o.years))) o.years = yrs[o.source === 'online' ? 0 : 2][0];
    let h = '<div class="pat-form">' +
      '<label class="field">Paire' + sel('patPair', pairs.map((p) => [p, p]), o.pair) + '</label>' +
      '<label class="field">Données' + sel('patSrc', srcs, o.source) + '</label>' +
      '<label class="field">Bougie' + sel('patTf', tfs.map((t) => [t, t]), o.tf) + '</label>' +
      '<label class="field">Historique' + sel('patYears', yrs, o.years) + '</label>' +
      '<label class="field" title="Nombre de bougies du motif comparé (la « forme » actuelle)">Motif (bougies)<input id="patN" type="number" min="8" max="200" value="' + o.N + '"></label>' +
      '<label class="field" title="Combien de bougies après le motif on regarde ce qui s\'est passé">Horizon (bougies)<input id="patH" type="number" min="2" max="120" value="' + o.H + '"></label>' +
      '<label class="field" title="Nombre maximal de ressemblances retenues">Ressemblances<input id="patK" type="number" min="5" max="80" value="' + o.K + '"></label>' +
      '<label class="field" title="Score de ressemblance minimal (0 à 100)">Score min.<input id="patMin" type="number" min="20" max="95" value="' + o.minScore + '"></label></div>' +
      '<div class="pat-opts"><span class="pat-presets">' + PRESETS.map((p) => '<button type="button" class="chip" data-preset="' + p[1] + '|' + p[2] + '">' + p[0] + ' (' + p[1] + ' / ' + p[2] + ')</button>').join('') + '</span>' +
      '<label class="check"><input type="checkbox" id="patVol"' + (o.volAdjust ? ' checked' : '') + '><span title="Les mouvements des ressemblances sont ramenés à la volatilité actuelle">Ajuster à la volatilité actuelle</span></label>' +
      '<label class="check"><input type="checkbox" id="patCtx"' + (o.context ? ' checked' : '') + '><span title="Le motif est aussi comparé par sa position face à la tendance de fond">Tenir compte de la tendance de fond</span></label>' +
      '<label class="check"><input type="checkbox" id="patMirror"' + (o.mirror ? ' checked' : '') + '><span title="Une forme en miroir compte aussi, avec un résultat inversé">Formes inversées</span></label></div>' +
      '<div class="pat-actions"><button type="button" class="primary" id="patGo"' + (st.busy ? ' disabled' : '') + '>🔎 Analyser</button>' +
      '<button type="button" class="secondary" id="patValid"' + (st.busy ? ' disabled' : '') + ' title="Refait l\'analyse à des dates passées (avec les seules données connues alors) et compare à ce qui s\'est vraiment passé">🧪 Valider la méthode</button>' +
      '<button type="button" class="secondary" id="patScan"' + (st.busy ? ' disabled' : '') + ' title="Même analyse sur toutes les paires (cours BCE journaliers) : les signaux les plus nets">🌐 Scanner toutes les paires</button>' +
      (st.busy ? '<span class="pat-busy">⏳ ' + esc(st.busy) + '</span><button type="button" class="ghost small" id="patStop">Arrêter</button>' : '') + '</div>';
    if (st.err) h += '<p class="pat-err">' + esc(st.err) + '</p>';
    if (st.scan) h += scanHtml();
    if (st.res) h += resultHtml();
    else if (!st.scan && !st.busy) h += '<div class="pat-intro"><b>Comment ça marche</b><ol><li>Les <b>' + o.N + ' dernières bougies</b> forment le motif actuel.</li><li>Le chercheur parcourt tout l\'historique et note chaque fenêtre de même taille selon sa <b>ressemblance</b> (forme, agitation, tendance de fond) : un score de 0 à 100.</li><li>Pour les meilleures ressemblances, il regarde ce qui s\'est passé <b>' + o.H + ' bougies plus tard</b>, et superpose ces scénarios à la situation actuelle.</li><li>Il en tire un avis : <b>achat</b>, <b>vente</b> ou <b>neutre</b>, avec une probabilité et une confiance. « Valider la méthode » vérifie sur le passé si cet avis aurait eu raison plus souvent que le hasard.</li></ol></div>';
    $('patBody').innerHTML = h;
  }

  function verdictHtml(r, pair, price) {
    const tf = st.data.tf, V = { achat: ['buy', '▲ ACHAT'], vente: ['sell', '▼ VENTE'], neutre: ['flat', '◆ NEUTRE'], insuffisant: ['flat', '… PAS ASSEZ DE RESSEMBLANCES'] }[r.verdict];
    if (r.verdict === 'insuffisant') return '<div class="pat-verdict flat"><b>' + V[1] + '</b><p>Seulement ' + r.n + ' ressemblance(s) au-dessus du score ' + o.minScore + '. Baissez le score minimal, raccourcissez le motif, ou allongez l\'historique.</p></div>';
    const exP = pips(r.expected, price, pair), dirTxt = r.verdict === 'neutre' ? '' : r.verdict === 'achat' ? 'hausse' : 'baisse';
    return '<div class="pat-verdict ' + V[0] + '"><div class="pat-v-main"><b>' + V[1] + '</b><span>' + esc(pair) + ' · ' + esc(tf) + ' · dans ' + r.H + ' bougies</span></div>' +
      '<div class="pat-v-kpis">' +
      '<div><span>Probabilité de hausse</span><b>' + nf(r.pUp * 100) + ' %</b><small>au hasard : ' + nf(r.baseUp * 100) + ' %</small></div>' +
      '<div><span>Mouvement attendu</span><b>' + sgn(exP) + ' pips</b><small>' + sgn(pct(r.expected), 2) + ' %</small></div>' +
      '<div><span>Fourchette habituelle</span><b>' + sgn(pips(r.q25, price, pair)) + ' à ' + sgn(pips(r.q75, price, pair)) + '</b><small>pips (une fois sur deux)</small></div>' +
      (dirTxt ? '<div><span>Objectif / stop indicatifs</span><b>+' + nf(Math.abs(pips(r.target, price, pair))) + ' / −' + nf(Math.abs(pips(r.stop, price, pair))) + '</b><small>pips (médianes des ressemblances)</small></div>' : '') +
      '<div><span>Confiance</span><b>' + r.confidence + '/100</b><small>' + r.n + ' ressemblances · score moyen ' + nf(r.avgScore) + '</small></div></div></div>';
  }

  function chartHtml(r, pair, price) {
    const W = 920, Hh = 320, padL = 54, padR = 14, padT = 14, padB = 30, N = r.N, H = r.H;
    const lcEnd = st.prep.lc[r.end], toP = (lr) => pips(lr, price, pair);
    const cur = r.current.map((z) => toP(z * r.qSd + r.qMean - lcEnd));
    const lines = r.matches.map((m, i) => {
      const past = m.shape.map((z) => toP(z * r.qSd + r.qMean - lcEnd)), off = past[past.length - 1];
      return { i, past, fut: m.path.map((v) => off + toP(v)), up: m.outcome > 0 };
    });
    const band = r.band ? { mean: r.band.mean.map((v) => cur[cur.length - 1] + toP(v)), lo: r.band.lo.map((v) => cur[cur.length - 1] + toP(v)), hi: r.band.hi.map((v) => cur[cur.length - 1] + toP(v)) } : null;
    const all = cur.concat(...lines.map((l) => l.past.concat(l.fut)));
    let lo = Math.min(...all), hi = Math.max(...all); if (hi - lo < 1) { hi += 1; lo -= 1; }
    const span = hi - lo; lo -= span * 0.04; hi += span * 0.04;
    const X = (k) => padL + ((k + N - 1) / (N - 1 + H)) * (W - padL - padR), Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (Hh - padT - padB);
    const path = (vals, k0) => vals.map((v, j) => (j ? 'L' : 'M') + X(k0 + j).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ');
    let g = '';
    // grille horizontale
    const stepY = Math.pow(10, Math.floor(Math.log10(span / 4))) * ([1, 2, 5].find((m) => span / (Math.pow(10, Math.floor(Math.log10(span / 4))) * m) <= 6) || 10);
    for (let v = Math.ceil(lo / stepY) * stepY; v <= hi; v += stepY) g += '<line class="grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '"/><text class="ax" x="' + (padL - 6) + '" y="' + (Y(v) + 4).toFixed(1) + '" text-anchor="end">' + sgn(v) + '</text>';
    g += '<line class="now" x1="' + X(0) + '" x2="' + X(0) + '" y1="' + padT + '" y2="' + (Hh - padB) + '"/><text class="ax" x="' + X(0) + '" y="' + (Hh - 10) + '" text-anchor="middle">aujourd\'hui</text>' +
      '<text class="ax" x="' + X(-N + 1) + '" y="' + (Hh - 10) + '">−' + (N - 1) + ' bougies</text><text class="ax" x="' + X(H) + '" y="' + (Hh - 10) + '" text-anchor="end">+' + H + '</text>';
    if (band) g += '<path class="band" d="' + band.hi.map((v, j) => (j ? 'L' : 'M') + X(j).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ') + ' ' + band.lo.slice().reverse().map((v, j) => 'L' + X(H - j).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ') + 'Z"/>';
    lines.forEach((l) => { g += '<path class="an-past' + (st.sel === l.i ? ' sel' : '') + '" d="' + path(l.past, -N + 1) + '"/><path class="an-fut ' + (l.up ? 'up' : 'down') + (st.sel === l.i ? ' sel' : '') + '" d="' + path(l.fut, 0) + '"/>'; });
    if (band) g += '<path class="mean" d="' + path(band.mean, 0) + '"/>';
    g += '<path class="cur" d="' + path(cur, -N + 1) + '"/>';
    return '<figure class="pat-chart"><svg viewBox="0 0 ' + W + ' ' + Hh + '" role="img" aria-label="Motif actuel et ressemblances">' + g + '</svg>' +
      '<figcaption><span><i class="cur"></i>Motif actuel</span><span><i class="past"></i>Ressemblances (ramenées à l\'échelle actuelle)</span><span><i class="up"></i>Suite en hausse</span><span><i class="down"></i>Suite en baisse</span><span><i class="mean"></i>Moyenne pondérée</span><span><i class="band"></i>Une fois sur deux</span><span class="pat-muted">pips par rapport au cours actuel</span></figcaption></figure>';
  }

  function histHtml(r, pair, price) {
    const v = r.matches.map((m) => pips(m.outcome, price, pair)), lo = Math.min(...v, 0), hi = Math.max(...v, 0), B = 12, w = (hi - lo) / B || 1;
    const bins = new Array(B).fill(0).map(() => ({ n: 0 }));
    v.forEach((x) => { bins[Math.min(B - 1, Math.floor((x - lo) / w))].n++; });
    const max = Math.max(...bins.map((b) => b.n), 1);
    return '<div class="pat-hist">' + bins.map((b, i) => { const a = lo + i * w, mid = a + w / 2;
      return '<div class="pat-hbar ' + (mid >= 0 ? 'up' : 'down') + '" title="' + sgn(a) + ' à ' + sgn(a + w) + ' pips : ' + b.n + '"><i style="height:' + ((b.n / max) * 100).toFixed(0) + '%"></i></div>'; }).join('') +
      '</div><div class="pat-hist-l"><span>' + sgn(lo) + ' pips</span><span>0</span><span>' + sgn(hi) + ' pips</span></div>';
  }

  function tableHtml(r, pair, price) {
    return '<div class="table-wrap pat-table"><table><thead><tr><th>#</th><th class="l">Période de la ressemblance</th><th>Score</th><th>Forme</th><th>Agitation</th><th class="l">Puis, ' + r.H + ' bougies plus tard</th></tr></thead><tbody>' +
      r.matches.map((m, i) => { const p = pips(m.outcome, price, pair);
        return '<tr data-sel="' + i + '"' + (st.sel === i ? ' class="sel"' : '') + '><td>' + (i + 1) + '</td><td class="l">' + esc(frDate(dateOf(m.start))) + ' → ' + esc(frDate(dateOf(m.end))) + (m.mirror ? ' <span class="pat-tag">inversée</span>' : '') + '</td>' +
          '<td><span class="pat-score"><i style="width:' + m.score.toFixed(0) + '%"></i></span>' + nf(m.score) + '</td><td>' + nf(m.corr * 100) + ' %</td><td>' + nf(m.volSim * 100) + ' %</td>' +
          '<td class="l ' + (p > 0 ? 'pos' : 'neg') + '">' + (p > 0 ? '▲ ' : '▼ ') + sgn(p) + ' pips <small>(' + sgn(pct(m.outcome), 2) + ' %)</small></td></tr>'; }).join('') + '</tbody></table></div>';
  }

  function validHtml(pair, price) {
    const v = st.valid;
    if (!v) return '<div class="pat-valid empty">🧪 <b>Valider la méthode</b> : l\'analyse est refaite à une centaine de dates du passé, avec les seules données connues à ces dates, puis comparée à ce qui s\'est réellement passé. C\'est le seul moyen de savoir si ces formes ont un pouvoir de prévision sur cette paire.</div>';
    if (v.error) return '<div class="pat-valid"><p class="pat-err">' + esc(v.error) + '</p></div>';
    const better = v.hitRate != null && v.hitRate - Math.max(v.baseUp, 1 - v.baseUp) > 0.05 && v.avg > 0;
    const W = 420, Hh = 90, c = v.curve.map((x) => pips(x, price, pair)), lo = Math.min(0, ...c), hi = Math.max(0, ...c, 1);
    const d = c.map((x, i) => (i ? 'L' : 'M') + ((i / Math.max(1, c.length - 1)) * W).toFixed(1) + ' ' + (Hh - 4 - ((x - lo) / (hi - lo || 1)) * (Hh - 8)).toFixed(1)).join(' ');
    return '<div class="pat-valid ' + (better ? 'good' : 'meh') + '"><h4>🧪 Validation sur le passé · ' + esc(frDate(dateOf(v.firstIndex))) + ' → aujourd\'hui</h4>' +
      '<div class="pat-v-kpis"><div><span>Dates testées</span><b>' + v.points.length + '</b><small>' + v.signals + ' signaux achat / vente</small></div>' +
      '<div><span>Bonnes directions</span><b>' + (v.hitRate == null ? '—' : nf(v.hitRate * 100) + ' %') + '</b><small>toujours acheter : ' + nf(v.baseUp * 100) + ' %</small></div>' +
      '<div><span>Moyenne par signal</span><b>' + sgn(pips(v.avg, price, pair), 1) + ' pips</b><small>spread déduit</small></div>' +
      '<div><span>Facteur de profit</span><b>' + (v.profitFactor == null ? '—' : v.profitFactor === Infinity ? '∞' : nf(v.profitFactor, 2)) + '</b><small>gains ÷ pertes</small></div></div>' +
      (c.length > 1 ? '<svg class="pat-eq" viewBox="0 0 ' + W + ' ' + Hh + '" preserveAspectRatio="none"><path d="' + d + '"/></svg><p class="pat-muted">Pips cumulés en suivant chaque signal pendant ' + o.H + ' bougies.</p>' : '') +
      '<p class="pat-v-txt">' + (better ? '✓ Sur cette paire et ces réglages, la méthode a fait <b>mieux que le hasard</b> sur le passé. À confirmer sur d\'autres périodes et paires : un avantage passé ne garantit rien.' :
        '◆ Pas d\'avantage démontré sur le passé avec ces réglages : prenez l\'avis du jour comme une information, pas comme un signal. Essayez un autre motif, horizon ou unité de bougie.') + '</p></div>';
  }

  function resultHtml() {
    const r = st.res, pair = st.data.pair, price = st.data.bars[r.end].close;
    let h = '<p class="pat-src">' + esc(st.data.label) + ' · ' + nf(st.data.bars.length) + ' bougies · du ' + esc(frDate(dateOf(0))) + ' au ' + esc(frDate(dateOf(r.end))) + ' · ' + nf(r.candidates) + ' fenêtres au-dessus du score ' + o.minScore + '</p>';
    h += verdictHtml(r, pair, price);
    if (r.matches.length) h += chartHtml(r, pair, price) + '<div class="pat-grid"><div><h4>Ce qui a suivi les ressemblances</h4>' + histHtml(r, pair, price) + '</div><div>' + validHtml(pair, price) + '</div></div>' +
      '<h4>Les ressemblances <small class="pat-muted">(clic : la mettre en évidence sur le graphique)</small></h4>' + tableHtml(r, pair, price);
    return h + '<p class="hint">Les formes passées ne garantissent pas l\'avenir : cette analyse donne une tendance statistique, à croiser avec vos stratégies et le contexte (annonces économiques…).</p>';
  }

  function scanHtml() {
    const s = st.scan;
    const rows = s.rows.slice().sort((a, b) => (b.res ? b.res.confidence : -1) - (a.res ? a.res.confidence : -1));
    return '<div class="pat-scan"><h4>🌐 Scan des paires · cours BCE journaliers · motif ' + s.N + ' / horizon ' + s.H + (s.done < s.total ? ' · ' + s.done + '/' + s.total : '') + '</h4>' +
      '<div class="table-wrap"><table><thead><tr><th class="l">Paire</th><th class="l">Avis</th><th>Prob. de hausse</th><th>Mouvement attendu</th><th>Confiance</th><th>Ressemblances</th></tr></thead><tbody>' +
      rows.map((x) => { if (!x.res) return '<tr><td class="l">' + esc(x.pair) + '</td><td class="l" colspan="5">' + esc(x.err || '…') + '</td></tr>';
        const r = x.res, cls = { achat: 'pos', vente: 'neg' }[r.verdict] || '';
        return '<tr data-scan="' + esc(x.pair) + '" class="pat-scan-row"><td class="l"><b>' + esc(x.pair) + '</b></td><td class="l ' + cls + '">' + ({ achat: '▲ achat', vente: '▼ vente', neutre: '◆ neutre', insuffisant: '…' }[r.verdict]) + '</td>' +
          '<td>' + (r.pUp == null ? '—' : nf(r.pUp * 100) + ' %') + '</td><td>' + (r.pUp == null ? '—' : sgn(pips(r.expected, x.price, x.pair)) + ' pips') + '</td><td>' + r.confidence + '/100</td><td>' + r.n + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="pat-muted">Clic sur une paire : l\'analyser en détail.</p></div>';
  }

  // ---------- actions ----------
  function readForm() {
    const n = (id, a, b, d) => { const v = Math.round(Number($(id).value)); return v >= a && v <= b ? v : d; };
    o.pair = $('patPair').value; o.source = $('patSrc').value; o.tf = $('patTf').value; o.years = Number($('patYears').value);
    o.N = n('patN', 8, 200, 30); o.H = n('patH', 2, 120, 10); o.K = n('patK', 5, 80, 25); o.minScore = n('patMin', 20, 95, 55);
    o.volAdjust = $('patVol').checked; o.context = $('patCtx').checked; o.mirror = $('patMirror').checked;
    save();
  }
  const opts = () => ({ N: o.N, H: o.H, K: o.K, minScore: o.minScore, mirror: o.mirror, volAdjust: o.volAdjust, context: o.context });
  async function loadData() {
    const want = [o.pair, o.source, o.tf, o.years].join('|');
    if (st.data && st.data.key === want) return st.data;
    const r = await F.app.history({ pair: o.pair, source: o.source, tf: o.tf, years: o.years });
    if (!r.bars || r.bars.length < o.N * 3 + o.H) throw new Error('Historique trop court (' + (r.bars ? r.bars.length : 0) + ' bougies) pour un motif de ' + o.N + ' bougies : allongez l\'historique ou réduisez le motif.');
    st.data = { key: want, pair: o.pair, bars: r.bars, label: r.label, tf: r.tf };
    st.prep = PT.prepare(r.bars); st.valid = null;
    return st.data;
  }
  const tick = () => new Promise((res) => setTimeout(res, 0));
  async function run(what) {
    readForm();
    st.err = ''; st.stop = false; st.sel = -1;
    try {
      if (what === 'scan') return await runScan();
      st.busy = 'Chargement de l\'historique…'; render(); await tick();
      await loadData();
      st.busy = 'Recherche des ressemblances…'; render(); await tick();
      st.res = PT.analyze(st.prep, opts()); st.scan = what === 'analyze' ? null : st.scan;
      if (what === 'valid') {
        const spreadPips = Number((document.getElementById('spread') || {}).value) || 1, price = st.data.bars[st.data.bars.length - 1].close;
        st.valid = await PT.validate(st.prep, opts(), { points: 120, spreadLog: Math.log(1 + (spreadPips * pipOf(o.pair)) / price),
          onProgress: async (d, t) => { st.busy = 'Validation : ' + d + ' / ' + t + ' dates…'; render(); await tick(); return !st.stop; } });
      }
    } catch (e) { st.err = e.message; if (what === 'valid') st.valid = { error: e.message }; }
    st.busy = ''; render();
  }
  async function runScan() {
    const pairs = F.app.pairs(), N = o.N, H = o.H;
    st.scan = { N, H, total: pairs.length, done: 0, rows: pairs.map((p) => ({ pair: p })) }; st.res = null;
    for (const row of st.scan.rows) {
      if (st.stop) break;
      st.busy = 'Scan : ' + row.pair + '…'; render(); await tick();
      try {
        const h = await F.app.history({ pair: row.pair, source: 'online', tf: 'D1', years: o.years || 0 });
        row.price = h.bars[h.bars.length - 1].close;
        row.res = PT.analyze(PT.prepare(h.bars), opts());
      } catch (e) { row.err = e.message; }
      st.scan.done++;
    }
    st.busy = ''; render();
  }

  // ---------- fenêtre ----------
  function open() { render(); $('patModal').hidden = false; document.body.style.overflow = 'hidden'; }
  function close() {
    if (st.busy && !confirm('Une analyse est en cours. L\'arrêter et fermer ?\n(Annuler : la laisser continuer, la fenêtre est réduite.)')) { if (window.ForexiaWindows) window.ForexiaWindows.minimize('patModal'); return; }
    st.stop = true; $('patModal').hidden = true; document.body.style.overflow = '';
  }
  $('patBtn').addEventListener('click', open);
  $('patModal').addEventListener('click', (ev) => {
    const t = ev.target;
    if (t.closest('[data-close]')) return close();
    if (t.id === 'patGo') return run('analyze');
    if (t.id === 'patValid') return run('valid');
    if (t.id === 'patScan') return run('scan');
    if (t.id === 'patStop') { st.stop = true; return; }
    const pr = t.closest('[data-preset]');
    if (pr) { const [n, hz] = pr.dataset.preset.split('|'); $('patN').value = n; $('patH').value = hz; readForm(); return render(); }
    const row = t.closest('[data-sel]');
    if (row) { const i = Number(row.dataset.sel); st.sel = st.sel === i ? -1 : i; return render(); }
    const sc = t.closest('[data-scan]');
    if (sc) { o.pair = sc.dataset.scan; o.source = 'online'; o.tf = 'D1'; save(); render(); return run('analyze'); }
  });
  $('patModal').addEventListener('change', (ev) => { if (['patSrc', 'patPair', 'patTf', 'patYears'].includes(ev.target.id)) { readForm(); render(); } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('patModal').hidden && !$('patModal').classList.contains('win-min')) close(); });
})();
