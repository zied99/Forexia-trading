/* Forexia — comparaison entre deux courtiers.
 * Le script MT5 « ForexiaComparer » (js/mql5.js, generateComparer) écrit, pour chaque bougie close, les prix, les
 * 4 signaux de l'EA et chaque condition de la stratégie (vrai / faux et ses deux valeurs), calculés comme l'EA.
 * Ici on lit deux de ces fichiers (un par courtier) et on dit où et pourquoi ils divergent :
 * horaires des bougies, écart de prix, trous d'historique, conditions qui basculent d'un côté seulement. */
(function (root) {
  'use strict';
  const F = root.Forexia = root.Forexia || {};
  const SIG = [['le', 'Entrée achat'], ['lx', 'Sortie achat'], ['se', 'Entrée vente'], ['sx', 'Sortie vente']];

  /** Lit un fichier Compare_*.csv. */
  function parse(text, fileName) {
    const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length || !/^#forexia-compare;/.test(lines[0])) throw new Error((fileName || 'Fichier') + ' : ce n\'est pas un fichier du script ForexiaComparer.');
    const meta = { file: fileName || '' }, conds = [];
    let cols = null;
    const rows = [];
    for (const l of lines) {
      if (l[0] === '#') {
        const p = l.slice(1).split(';');
        if (p[0] === 'cond') conds.push({ id: p[1], label: p.slice(2).join(';') });
        else meta[p[0]] = p.slice(1).join(';');
        continue;
      }
      if (!cols) { cols = l.split(';'); continue; }
      const f = l.split(';'), r = { t: 0, c: {} };
      cols.forEach((k, i) => { r[k] = f[i]; });
      const m = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})/.exec(r.time || '');
      if (!m) continue;
      r.t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000; // heure du serveur, lue comme si c'était UTC
      for (const k of ['open', 'high', 'low', 'close']) r[k] = Number(r[k]);
      conds.forEach((c) => { r.c[c.id] = { on: r[c.id] === '1', a: r[c.id + 'a'] === '' ? null : Number(r[c.id + 'a']), b: r[c.id + 'b'] === '' ? null : Number(r[c.id + 'b']) }; });
      rows.push(r);
    }
    if (!rows.length) throw new Error((fileName || 'Fichier') + ' : aucune bougie.');
    const digits = Number(meta.digits) || 5, point = Number(meta.point) || Math.pow(10, -digits);
    meta.pip = digits === 3 || digits === 5 ? point * 10 : point;
    meta.gmt = Number(meta.gmtOffsetSec) || 0;
    meta.name = (meta.company || meta.server || 'Courtier') + ' · ' + (meta.login || '?');
    return { meta, conds, rows };
  }

  const fmtT = (t) => { const d = new Date(t * 1000); const p = (x) => String(x).padStart(2, '0'); return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()); };
  const gmtTxt = (s) => 'GMT' + (s >= 0 ? '+' : '−') + (Math.abs(s) / 3600).toFixed(Math.abs(s) % 3600 ? 1 : 0);

  /** Compare deux fichiers lus par parse(). */
  function analyze(A, B) {
    const warn = [];
    if (A.meta.strategy !== B.meta.strategy) warn.push('Les deux fichiers ne viennent pas de la même stratégie (« ' + A.meta.strategy + ' » / « ' + B.meta.strategy + ' »).');
    if (A.meta.timeframe !== B.meta.timeframe) warn.push('Unités de temps différentes : ' + A.meta.timeframe + ' / ' + B.meta.timeframe + '.');
    if (A.meta.login && A.meta.login === B.meta.login && A.meta.server === B.meta.server) warn.push('Les deux fichiers viennent du même compte.');
    const labels = A.conds.map((c) => c.label).join('|') === B.conds.map((c) => c.label).join('|');
    if (!labels) warn.push('Les conditions de la stratégie ne sont pas les mêmes dans les deux fichiers : seuls les signaux sont comparés.');
    // alignement : sur l'heure UTC (heure du serveur moins son décalage), sinon sur l'heure du serveur
    const key = (r, M, utc) => r.t - (utc ? M.meta.gmt : 0);
    const tryAlign = (utc) => { const mb = new Map(B.rows.map((r) => [key(r, B, utc), r])); return A.rows.map((r) => [r, mb.get(key(r, A, utc))]).filter((x) => x[1]); };
    let utc = true, pairs = tryAlign(true);
    const p2 = tryAlign(false);
    if (p2.length > pairs.length * 1.2) { utc = false; pairs = p2; }
    const sameOffset = A.meta.gmt === B.meta.gmt;
    // trous : bougies d'un côté absentes de l'autre, dans la période commune
    const lo = Math.max(key(A.rows[0], A, utc), key(B.rows[0], B, utc)), hi = Math.min(key(A.rows.at(-1), A, utc), key(B.rows.at(-1), B, utc));
    const inA = A.rows.filter((r) => key(r, A, utc) >= lo && key(r, A, utc) <= hi), inB = B.rows.filter((r) => key(r, B, utc) >= lo && key(r, B, utc) <= hi);
    const kB = new Set(inB.map((r) => key(r, B, utc))), kA = new Set(inA.map((r) => key(r, A, utc)));
    const onlyA = inA.filter((r) => !kB.has(key(r, A, utc))), onlyB = inB.filter((r) => !kA.has(key(r, B, utc)));
    // écarts de prix (en pips du premier fichier)
    const pip = A.meta.pip, st = {};
    for (const k of ['open', 'high', 'low', 'close']) {
      const d = pairs.map(([a, b]) => Math.abs(a[k] - b[k]) / pip).sort((x, y) => x - y);
      st[k] = d.length ? { mean: d.reduce((s, x) => s + x, 0) / d.length, med: d[Math.floor(d.length / 2)], p95: d[Math.floor(d.length * 0.95)], max: d.at(-1) } : null;
    }
    // divergences de signaux et de conditions
    const diffs = [], sigCount = { le: 0, lx: 0, se: 0, sx: 0 }, condCount = {};
    for (const [a, b] of pairs) {
      const sig = SIG.filter(([k]) => a[k] !== b[k]).map(([k, l]) => ({ k, label: l, a: a[k] === '1', b: b[k] === '1' }));
      sig.forEach((s) => sigCount[s.k]++);
      const cd = labels ? A.conds.map((c, i) => ({ c, x: a.c[c.id], y: b.c[B.conds[i].id] })).filter((z) => z.x && z.y && z.x.on !== z.y.on) : [];
      cd.forEach((z) => { condCount[z.c.label] = (condCount[z.c.label] || 0) + 1; });
      if (sig.length || cd.length) diffs.push({ a, b, sig, cd, dClose: Math.abs(a.close - b.close) / pip });
    }
    // cause probable de chaque divergence de signal
    for (const d of diffs) {
      if (!d.sig.length) continue;
      const near = d.cd.map((z) => { const ma = z.x.a != null && z.x.b != null ? z.x.a - z.x.b : null, mb = z.y.a != null && z.y.b != null ? z.y.a - z.y.b : null; return { z, ma, mb }; });
      d.cause = d.dClose < 0.05 && Math.abs(d.a.high - d.b.high) / pip < 0.05 && Math.abs(d.a.low - d.b.low) / pip < 0.05
        ? 'history' : near.some((n) => n.ma != null && n.mb != null && Math.sign(n.ma) !== Math.sign(n.mb)) ? 'threshold' : 'other';
    }
    const sigDiffs = diffs.filter((d) => d.sig.length);
    // écart de chaque indicateur (valeur de gauche de la condition), comparé à l'écart de prix
    const ind = [];
    if (labels) {
      const seen = new Set();
      A.conds.forEach((c, i) => {
        const name = c.label.replace(/^[^:]+ : /, '').split(/\s*(?:[<>]=?|==|!=)\s*/)[0];
        if (seen.has(name)) return; seen.add(name);
        const v = pairs.map(([a, b]) => [a.c[c.id], b.c[B.conds[i].id]]).filter(([x, y]) => x && y && x.a != null && y.a != null);
        if (!v.length) return;
        const d = v.map(([x, y]) => Math.abs(x.a - y.a)), mag = v.reduce((s, [x]) => s + Math.abs(x.a), 0) / v.length || 1;
        const flips = pairs.filter(([a, b]) => a.c[c.id] && b.c[B.conds[i].id] && a.c[c.id].on !== b.c[B.conds[i].id].on).length;
        ind.push({ name, mean: d.reduce((s, x) => s + x, 0) / d.length, max: Math.max(...d), rel: (d.reduce((s, x) => s + x, 0) / d.length) / mag * 100, flips, label: c.label });
      });
      ind.sort((x, y) => y.rel - x.rel);
    }
    // à quelle heure (du serveur A) les prix s'écartent le plus : souvent l'heure du rollover (spread élargi)
    const byH = {};
    for (const [a, b] of pairs) { const hh = a.time.slice(11, 16); (byH[hh] = byH[hh] || []).push((Math.abs(a.high - b.high) + Math.abs(a.low - b.low)) / 2 / pip); }
    const hours = Object.entries(byH).map(([h, d]) => ({ h, mean: d.reduce((s, x) => s + x, 0) / d.length, n: d.length })).sort((x, y) => y.mean - x.mean);
    return { A, B, warn, utc, sameOffset, ind, hours, pairs: pairs.length, onlyA, onlyB, range: [lo, hi], st, sigCount, condCount, diffs, sigDiffs, pip };
  }

  // ---------- Affichage ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const n2 = (x, d) => (x == null || !Number.isFinite(x) ? '—' : x.toLocaleString('fr-FR', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d }));
  const val = (v) => (v == null ? '—' : Math.abs(v) >= 100 ? n2(v, 3) : n2(v, 5).replace(/0+$/, '').replace(/,$/, ''));
  const yes = (b) => (b ? '<b class="pos">oui</b>' : '<span class="neg">non</span>');

  function condCell(x) {
    if (!x) return '—';
    return (x.on ? '✅ vrai' : '❌ faux') + (x.a != null || x.b != null ? '<small>' + val(x.a) + ' / ' + val(x.b) + (x.a != null && x.b != null ? ' (écart ' + val(x.a - x.b) + ')' : '') + '</small>' : '');
  }
  function barHtml(R, a, b) {
    const { A, B } = R, dg = Number(A.meta.digits) || 5;
    let h = '<table class="cmp-table"><thead><tr><th class="l">Bougie ' + esc(a.time) + '</th><th>' + esc(A.meta.name) + '</th><th>' + esc(B.meta.name) + '</th></tr></thead><tbody>';
    h += ['open', 'high', 'low', 'close'].map((k) => '<tr><td class="l">' + { open: 'Ouverture', high: 'Haut', low: 'Bas', close: 'Clôture' }[k] + '</td><td>' + a[k].toFixed(dg) + '</td><td>' + b[k].toFixed(dg) + ' <small>(' + n2((b[k] - a[k]) / R.pip, 1) + ' pip)</small></td></tr>').join('');
    h += SIG.map(([k, l]) => '<tr class="' + (a[k] !== b[k] ? 'cmp-diff' : '') + '"><td class="l"><b>' + l + '</b></td><td>' + yes(a[k] === '1') + '</td><td>' + yes(b[k] === '1') + '</td></tr>').join('');
    A.conds.forEach((c, i) => {
      const x = a.c[c.id], y = B.conds[i] ? b.c[B.conds[i].id] : null;
      h += '<tr class="' + (x && y && x.on !== y.on ? 'cmp-diff' : '') + '"><td class="l">' + esc(c.label) + '</td><td>' + condCell(x) + '</td><td>' + condCell(y) + '</td></tr>';
    });
    return h + '</tbody></table><p class="hint">Pour chaque condition : vrai / faux, puis ses deux valeurs (à gauche et à droite du signe de la règle) et leur écart.</p>';
  }
  const CAUSE = {
    history: 'mêmes prix sur cette bougie : ce sont les bougies <b>précédentes</b> (historique, trous) qui font la différence',
    threshold: 'une condition est juste au bord de son seuil : un petit écart de prix la fait basculer',
    other: 'les valeurs des indicateurs diffèrent nettement',
  };

  function reportHtml(R) {
    const { A, B } = R, hrs = Math.abs(A.meta.gmt - B.meta.gmt) / 3600;
    let h = R.warn.map((w) => '<p class="cmp-warn">⚠ ' + esc(w) + '</p>').join('');
    h += '<section class="cmp-sec"><h3>Les deux fichiers</h3><table class="cmp-table"><thead><tr><th class="l"></th><th>' + esc(A.meta.name) + '</th><th>' + esc(B.meta.name) + '</th></tr></thead><tbody>' +
      [['Serveur', 'server'], ['Symbole', 'symbol'], ['Unité de temps', 'timeframe'], ['Créé le (heure serveur)', 'generated'], ['Bougies pour les indicateurs', 'historyBars']].map(([l, k]) => '<tr><td class="l">' + l + '</td><td>' + esc(A.meta[k]) + '</td><td>' + esc(B.meta[k]) + '</td></tr>').join('') +
      '<tr><td class="l">Fuseau du serveur</td><td>' + gmtTxt(A.meta.gmt) + '</td><td>' + gmtTxt(B.meta.gmt) + '</td></tr>' +
      '<tr><td class="l">Bougies écrites</td><td>' + A.rows.length + ' (' + esc(A.rows[0].time) + ' → ' + esc(A.rows.at(-1).time) + ')</td><td>' + B.rows.length + ' (' + esc(B.rows[0].time) + ' → ' + esc(B.rows.at(-1).time) + ')</td></tr></tbody></table></section>';
    // 1. horaires
    h += '<section class="cmp-sec"><h3>1. Horaires des bougies</h3>';
    if (R.sameOffset) h += '<p>✅ Même fuseau horaire (' + gmtTxt(A.meta.gmt) + ') : les bougies couvrent les mêmes heures. <b>' + R.pairs + '</b> bougies en commun.</p>';
    else h += '<p class="cmp-warn">⚠ Fuseaux différents : ' + gmtTxt(A.meta.gmt) + ' / ' + gmtTxt(B.meta.gmt) + ' (' + n2(hrs, 1) + ' h). ' + (R.pairs ? R.pairs + ' bougies alignées ' + (R.utc ? 'sur l\'heure UTC' : 'sur l\'heure du serveur') + '. ' : 'Aucune bougie ne commence à la même heure : ') + 'Les bougies ' + esc(A.meta.timeframe) + ' ne couvrent pas les mêmes heures : les indicateurs ne peuvent pas être identiques.</p>';
    if (R.onlyA.length || R.onlyB.length) h += '<p class="cmp-warn">⚠ Trous d\'historique dans la période commune : ' + R.onlyA.length + ' bougie(s) seulement chez ' + esc(A.meta.name) + ', ' + R.onlyB.length + ' seulement chez ' + esc(B.meta.name) + '.' +
      [[R.onlyA, A], [R.onlyB, B]].map(([L, M]) => (L.length ? ' <small>Ex. chez ' + esc(M.meta.name) + ' : ' + L.slice(0, 6).map((r) => esc(r.time)).join(', ') + (L.length > 6 ? '…' : '') + '</small>' : '')).join('') + '</p>';
    else if (R.pairs) h += '<p>✅ Aucun trou : chaque bougie existe des deux côtés dans la période commune.</p>';
    h += '</section>';
    // 2. prix
    h += '<section class="cmp-sec"><h3>2. Écart de prix (en pips, sur les bougies communes)</h3>';
    if (R.st.close) h += '<table class="cmp-table"><thead><tr><th class="l"></th><th>Moyen</th><th>Médian</th><th>95 % des bougies sous</th><th>Maximum</th></tr></thead><tbody>' +
      [['Ouverture', 'open'], ['Haut', 'high'], ['Bas', 'low'], ['Clôture', 'close']].map(([l, k]) => '<tr><td class="l">' + l + '</td><td>' + n2(R.st[k].mean) + '</td><td>' + n2(R.st[k].med) + '</td><td>' + n2(R.st[k].p95) + '</td><td>' + n2(R.st[k].max) + '</td></tr>').join('') + '</tbody></table>';
    else h += '<p>Pas de bougie commune.</p>';
    if (R.hours.length > 1) {
      const top = R.hours[0], rest = R.hours.slice(1), avg = rest.reduce((s, x) => s + x.mean, 0) / rest.length;
      h += '<p>Écart moyen des hauts et bas selon l\'heure de la bougie : ' + R.hours.slice().sort((x, y) => x.h < y.h ? -1 : 1).map((x) => (x === top ? '<b>' : '') + x.h + ' ' + n2(x.mean, 1) + (x === top ? '</b>' : '')).join(' · ') + ' pip.</p>';
      if (top.mean > 2 * avg && top.mean > 1) h += '<p class="cmp-warn">⚠ Les bougies de <b>' + top.h + '</b> s\'écartent ' + n2(top.mean / (avg || 0.01), 0) + ' fois plus que les autres : c\'est l\'heure du <b>rollover</b> (changement de jour du courtier), où le spread s\'élargit et laisse des mèches différentes d\'un courtier à l\'autre. Les indicateurs qui utilisent les hauts et bas (ADX, ATR, Stochastique…) y sont sensibles.</p>';
    }
    h += '</section>';
    if (R.ind.length) {
      h += '<section class="cmp-sec"><h3>Écart des indicateurs</h3><p class="hint">Valeur de chaque indicateur chez les deux courtiers, sur les bougies communes. Classés du plus sensible au moins sensible.</p><table class="cmp-table"><thead><tr><th class="l">Indicateur</th><th>Écart moyen</th><th>Écart max</th><th>Écart relatif</th><th>Bougies où sa condition bascule</th></tr></thead><tbody>' +
        R.ind.map((x) => '<tr class="' + (x.rel > 1 && x.flips ? 'cmp-diff' : '') + '"><td class="l">' + esc(x.name) + '</td><td>' + val(x.mean) + '</td><td>' + val(x.max) + '</td><td>' + n2(x.rel, 1) + ' %</td><td>' + x.flips + '</td></tr>').join('') + '</tbody></table>';
      const worst = R.ind[0];
      if (worst && worst.rel > 1 && worst.flips) h += '<p class="cmp-warn">⚠ <b>' + esc(worst.name) + '</b> s\'écarte de ' + n2(worst.rel, 0) + ' % en moyenne alors que les prix ne diffèrent que de ' + n2(R.st.close ? R.st.close.mean : 0, 1) + ' pip : c\'est lui qui fait diverger les décisions de l\'EA.</p>';
      h += '</section>';
    }
    // 3. signaux
    const nSig = R.sigDiffs.length;
    h += '<section class="cmp-sec"><h3>3. Signaux de l\'EA</h3>';
    h += nSig ? '<p>Sur ' + R.pairs + ' bougies communes, les signaux diffèrent sur <b>' + nSig + '</b> bougie(s) : ' + SIG.filter(([k]) => R.sigCount[k]).map(([k, l]) => l.toLowerCase() + ' ' + R.sigCount[k] + ' fois').join(', ') + '.</p>' : '<p>✅ Les ' + R.pairs + ' bougies communes donnent exactement les mêmes signaux.</p>';
    const cc = Object.entries(R.condCount).sort((x, y) => y[1] - x[1]);
    if (cc.length) h += '<p>Conditions qui basculent d\'un côté seulement :</p><ul class="cmp-list">' + cc.map(([l, n]) => '<li>' + esc(l) + ' : <b>' + n + '</b> bougie(s)</li>').join('') + '</ul>';
    if (nSig) {
      const tally = { history: 0, threshold: 0, other: 0 }; R.sigDiffs.forEach((d) => tally[d.cause]++);
      h += '<p>Cause probable des divergences de signal : ' + Object.entries(tally).filter(([, n]) => n).map(([k, n]) => n + ' × ' + CAUSE[k]).join(' ; ') + '.</p>';
      h += '<table class="cmp-table cmp-click"><thead><tr><th class="l">Bougie (heure de ' + esc(A.meta.name) + ')</th><th class="l">Signal</th><th>' + esc(A.meta.name) + '</th><th>' + esc(B.meta.name) + '</th><th class="l">Condition(s) qui basculent</th><th>Écart clôture</th></tr></thead><tbody>' +
        R.sigDiffs.slice().reverse().slice(0, 150).map((d) => '<tr data-cmp-bar="' + esc(d.a.time) + '"><td class="l"><a href="#" data-cmp-bar="' + esc(d.a.time) + '">' + esc(d.a.time) + '</a></td><td class="l">' + d.sig.map((s) => s.label).join(', ') + '</td><td>' + d.sig.map((s) => yes(s.a)).join(' ') + '</td><td>' + d.sig.map((s) => yes(s.b)).join(' ') + '</td><td class="l">' +
          (d.cd.length ? [...new Map(d.cd.map((z) => [z.c.label.replace(/^[^:]+ : /, ''), z])).entries()].map(([l, z]) => esc(l) + ' <small>(' + val(z.x.a) + ' / ' + val(z.y.a) + ')</small>').join('<br>') : '<small>aucune condition seule</small>') + '</td><td>' + n2(d.dClose, 1) + ' pip</td></tr>').join('') + '</tbody></table>';
    }
    h += '</section>';
    // 4. une bougie
    h += '<section class="cmp-sec"><h3>4. Détail d\'une bougie</h3><p class="hint">Cliquez une bougie ci-dessus, ou tapez son heure (heure du serveur de ' + esc(A.meta.name) + ', ex. ' + esc(A.rows.at(-1).time) + ').</p>' +
      '<label class="field cmp-find">Bougie<input type="text" id="cmpBarIn" list="cmpBars" placeholder="AAAA.MM.JJ HH:MM"><datalist id="cmpBars">' + A.rows.slice(-400).map((r) => '<option value="' + esc(r.time) + '">').join('') + '</datalist></label><div id="cmpBar"></div></section>';
    return h;
  }
  function showBar(R, time) {
    const box = document.getElementById('cmpBar'); if (!box) return;
    const a = R.A.rows.find((r) => r.time === String(time).trim());
    if (!a) { box.innerHTML = '<p class="cmp-warn">Bougie introuvable chez ' + esc(R.A.meta.name) + '.</p>'; return; }
    const k = a.t - (R.utc ? R.A.meta.gmt : 0), b = R.B.rows.find((r) => r.t - (R.utc ? R.B.meta.gmt : 0) === k);
    box.innerHTML = b ? barHtml(R, a, b) : '<p class="cmp-warn">Pas de bougie correspondante chez ' + esc(R.B.meta.name) + ' (trou ou horaires décalés).</p>';
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /** MT5 écrit le fichier en ANSI (Windows-1252) : on essaie l'UTF-8, sinon Windows-1252. */
  function decode(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { return new TextDecoder('windows-1252').decode(buf); }
  }
  // ---------- Fenêtre ----------
  let files = [], report = null;
  function open(ctx) {
    const m = document.getElementById('cmpModal'); if (!m) return;
    ctx = ctx || {};
    document.getElementById('cmpSub').textContent = ctx.title ? 'Stratégie « ' + ctx.title + ' »' : 'Deux fichiers du script ForexiaComparer';
    document.getElementById('cmpStep1').innerHTML = ctx.script
      ? '<ol class="cmp-steps"><li><button type="button" class="primary small" id="cmpDl">⬇ Télécharger le script ' + esc(ctx.script.fileName) + '</button></li>' +
        '<li>Sur <b>chaque</b> MT5 : Fichier → Ouvrir le dossier des données → <code>MQL5\\Scripts</code>, copiez-y le fichier, puis dans le Navigateur : clic droit sur « Scripts » → Actualiser (ou ouvrez-le dans MetaEditor et appuyez sur F7).</li>' +
        '<li>Ouvrez le graphique de la paire du plan (' + esc(ctx.pair || '') + '), glissez <b>' + esc(ctx.script.fileName.replace(/\.mq5$/, '')) + '</b> dessus, vérifiez l\'unité de temps (' + esc(ctx.tf || '') + ') puis OK. Un message indique le fichier écrit.</li>' +
        '<li>Les deux fichiers sont dans le même dossier (PC de trading) : <code>%APPDATA%\\MetaQuotes\\Terminal\\Common\\Files\\Forexia</code>, nommés <code>Compare_&lt;compte&gt;_&lt;symbole&gt;_&lt;unité&gt;.csv</code>. Chargez-les ci-dessous.</li></ol>'
      : '';
    const dl = document.getElementById('cmpDl');
    if (dl) dl.onclick = () => { const blob = new Blob(['\ufeff' + ctx.script.code.replace(/\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' }), a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = ctx.script.fileName; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
    render();
    m.hidden = false; document.body.style.overflow = 'hidden';
  }
  function render() {
    const st = document.getElementById('cmpFiles'), out = document.getElementById('cmpOut');
    st.innerHTML = files.length ? files.map((f, i) => '<span class="cmp-file">' + (i ? 'B' : 'A') + ' · ' + esc(f.meta.name) + ' <small>' + esc(f.meta.file) + '</small></span>').join('') + ' <button type="button" class="ghost small" id="cmpReset">Vider</button>' : '<span class="hint">Aucun fichier chargé.</span>';
    if (files.length < 2) { out.innerHTML = files.length ? '<p class="hint">Chargez le deuxième fichier (l\'autre courtier).</p>' : ''; report = null; return; }
    try { report = analyze(files[0], files[1]); out.innerHTML = reportHtml(report); } catch (e) { out.innerHTML = '<p class="cmp-warn">' + esc(e.message) + '</p>'; }
  }
  async function addFiles(list) {
    const err = [];
    for (const f of [...list]) {
      try { const p = parse(decode(await f.arrayBuffer()), f.name); files = files.filter((x) => x.meta.file !== p.meta.file); files.push(p); } catch (e) { err.push(e.message); }
    }
    files = files.slice(-2);
    render();
    if (err.length) document.getElementById('cmpOut').insertAdjacentHTML('afterbegin', err.map((e) => '<p class="cmp-warn">' + esc(e) + '</p>').join(''));
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
      const m = document.getElementById('cmpModal'); if (!m) return;
      const close = () => { m.hidden = true; document.body.style.overflow = ''; };
      m.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-close]')) return close();
        if (ev.target.id === 'cmpReset') { files = []; return render(); }
        const bar = ev.target.closest('[data-cmp-bar]');
        if (bar && report) { ev.preventDefault(); const i = document.getElementById('cmpBarIn'); if (i) i.value = bar.dataset.cmpBar; showBar(report, bar.dataset.cmpBar); }
      });
      m.addEventListener('change', (ev) => {
        if (ev.target.id === 'cmpIn') { addFiles(ev.target.files); ev.target.value = ''; }
        if (ev.target.id === 'cmpBarIn' && report) showBar(report, ev.target.value);
      });
      m.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); if (ev.key === 'Enter' && ev.target.id === 'cmpBarIn' && report) showBar(report, ev.target.value); });
      const drop = document.getElementById('cmpDrop');
      drop.addEventListener('dragover', (ev) => { ev.preventDefault(); drop.classList.add('over'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', (ev) => { ev.preventDefault(); drop.classList.remove('over'); addFiles(ev.dataTransfer.files); });
    });
  }

  F.compare = { parse, analyze, open, fmtT };
})(typeof window !== 'undefined' ? window : globalThis);
