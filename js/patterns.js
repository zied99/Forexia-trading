/* Forexia — analyse des patterns (moteur, sans dépendance à la page).
 *
 * Idée : la forme des N dernières bougies (« motif actuel ») est comparée à toutes les fenêtres de N bougies de
 * l'historique. Les plus ressemblantes (les « analogues ») sont retenues ; ce qui s'est passé APRÈS chacune d'elles
 * (H bougies plus tard) donne une distribution de scénarios, d'où un avis : achat, vente ou neutre.
 *
 * Ressemblance (score 0–100) :
 *  - forme : corrélation des cours (en log) normalisés (moyenne 0, écart type 1) : même allure, quelle que soit l'échelle ;
 *  - volatilité : rapport des écarts types des variations (une forme calme ≠ la même forme très agitée) ;
 *  - contexte (option) : position du motif par rapport à la tendance de fond (moyenne des 3N bougies précédentes).
 *  score = 100 × forme × (0,7 + 0,3 × volatilité) × (0,85 + 0,15 × contexte).
 * Formes inversées (option) : une forme en miroir compte aussi, avec un résultat inversé.
 *
 * Aucun regard vers le futur : les analogues se terminent au moins H bougies avant la fin des données utilisées,
 * et la validation (walk-forward) refait l'analyse à des dates passées avec les seules données connues à ces dates. */
(function (root) {
  'use strict';
  const F = (root.Forexia = root.Forexia || {});

  function closesOf(bars) { return bars.map((b) => Math.log(b.close)); }

  // préfixes pour moyenne / écart type glissants
  function prefix(x) {
    const s = new Float64Array(x.length + 1), s2 = new Float64Array(x.length + 1);
    for (let i = 0; i < x.length; i++) { s[i + 1] = s[i] + x[i]; s2[i + 1] = s2[i] + x[i] * x[i]; }
    return { s, s2 };
  }
  function winStats(P, a, b) { // indices [a, b] inclus
    const n = b - a + 1, m = (P.s[b + 1] - P.s[a]) / n, v = Math.max(0, (P.s2[b + 1] - P.s2[a]) / n - m * m);
    return { m, sd: Math.sqrt(v) };
  }

  /** Prépare les séries (log-cours, variations) une fois pour toutes les analyses d'un même historique. */
  function prepare(bars) {
    const lc = closesOf(bars), n = lc.length, ret = new Float64Array(n);
    for (let i = 1; i < n; i++) ret[i] = lc[i] - lc[i - 1];
    const hi = bars.map((b) => Math.log(b.high || b.close)), lo = bars.map((b) => Math.log(b.low || b.close));
    return { bars, lc, ret, hi, lo, P: prefix(lc), R: prefix(Array.from(ret)) };
  }

  /**
   * Analyse au point `end` (index de la dernière bougie connue ; défaut : la dernière).
   * opts : {N, H, K, minScore, mirror, volAdjust, context}
   */
  function analyze(prep, opts, end) {
    const o = Object.assign({ N: 30, H: 10, K: 25, minScore: 50, mirror: false, volAdjust: true, context: true }, opts || {});
    const { lc, P, R } = prep, N = o.N, H = o.H;
    end = end == null ? lc.length - 1 : end;
    if (end - N + 1 < 0) throw new Error('Historique trop court pour un motif de ' + N + ' bougies.');
    const qa = end - N + 1, qs = winStats(P, qa, end);
    if (!(qs.sd > 0)) throw new Error('Cours constants sur le motif actuel : analyse impossible.');
    const qz = new Float64Array(N);
    for (let k = 0; k < N; k++) qz[k] = (lc[qa + k] - qs.m) / qs.sd;
    const qv = qa >= 1 ? winStats(R, qa, end).sd : 0;
    const ctxOf = (a, b) => { // position du motif face à la moyenne des 3N bougies précédentes, en écarts types du motif
      const c0 = Math.max(0, a - 3 * N), c1 = a - 1;
      if (c1 - c0 < N) return null;
      const cm = winStats(P, c0, c1).m, ws = winStats(P, a, b);
      return ws.sd > 0 ? Math.max(-3, Math.min(3, (ws.m - cm) / (ws.sd * 3))) : 0;
    };
    const qctx = o.context ? ctxOf(qa, end) : null;
    // fenêtres candidates : finies au moins H bougies avant `end`, sans chevaucher le motif actuel
    const lastE = Math.min(end - H, qa - 1);
    const cands = [];
    let baseUp = 0, baseN = 0;
    for (let e = N - 1 + 1; e <= lastE; e++) {
      const a = e - N + 1, ws = winStats(P, a, e);
      // taux de hausse « au hasard » sur H bougies (référence)
      baseN++; if (lc[e + H] > lc[e]) baseUp++;
      if (!(ws.sd > 0)) continue;
      let dot = 0;
      for (let k = 0; k < N; k++) dot += qz[k] * lc[a + k];
      let corr = dot / (N * ws.sd); // Σ qz = 0 : la moyenne de la fenêtre s'annule
      let sign = 1;
      if (o.mirror && corr < 0) { corr = -corr; sign = -1; }
      if (corr <= 0) continue;
      const wv = winStats(R, a, e).sd, volSim = qv > 0 && wv > 0 ? Math.min(qv / wv, wv / qv) : 0.5;
      let ctxSim = 1;
      if (qctx != null) { const wc = ctxOf(a, e); ctxSim = wc == null ? 0.7 : Math.max(0, 1 - Math.abs(qctx - sign * wc) / 2); }
      const score = 100 * Math.min(1, corr) * (0.7 + 0.3 * volSim) * (0.85 + 0.15 * ctxSim);
      if (score >= o.minScore) cands.push({ e, a, score, corr, volSim, ctxSim, sign, wv, m: ws.m, sd: ws.sd });
    }
    // les meilleures, sans chevauchement (deux analogues doivent être distants d'au moins N/2 bougies)
    cands.sort((x, y) => y.score - x.score);
    const picked = [], gap = Math.max(1, Math.floor(N / 2));
    for (const c of cands) {
      if (picked.length >= o.K) break;
      if (picked.some((p) => Math.abs(p.e - c.e) < gap)) continue;
      picked.push(c);
    }
    const scale = (c) => (o.volAdjust && c.wv > 0 && qv > 0 ? qv / c.wv : 1);
    const matches = picked.map((c) => {
      const s = scale(c), fut = [];
      for (let k = 0; k <= H; k++) fut.push(c.sign * (lc[c.e + k] - lc[c.e]) * s);
      let mfe = 0, mae = 0;
      for (let k = 1; k <= H; k++) {
        const up = c.sign > 0 ? prep.hi[c.e + k] - lc[c.e] : -(prep.lo[c.e + k] - lc[c.e]);
        const dn = c.sign > 0 ? prep.lo[c.e + k] - lc[c.e] : -(prep.hi[c.e + k] - lc[c.e]);
        mfe = Math.max(mfe, up * s); mae = Math.min(mae, dn * s);
      }
      const shape = [];
      for (let k = 0; k < N; k++) shape.push(c.sign * (lc[c.a + k] - c.m) / c.sd);
      return { start: c.a, end: c.e, score: c.score, corr: c.corr, volSim: c.volSim, ctxSim: c.ctxSim, mirror: c.sign < 0, outcome: fut[H], path: fut, shape, mfe, mae };
    });
    return Object.assign({ N, H, end, current: Array.from(qz), qMean: qs.m, qSd: qs.sd, matches, candidates: cands.length,
      baseUp: baseN ? baseUp / baseN : 0.5, baseN }, summarize(matches, baseN ? baseUp / baseN : 0.5));
  }

  function wquant(items, q) { // quantile pondéré de {v, w}
    const s = items.slice().sort((a, b) => a.v - b.v), tot = s.reduce((t, x) => t + x.w, 0);
    let acc = 0;
    for (const x of s) { acc += x.w; if (acc >= q * tot) return x.v; }
    return s.length ? s[s.length - 1].v : 0;
  }

  /** Avis à partir des analogues : probabilité de hausse, mouvement attendu, fourchette, verdict, confiance. */
  function summarize(matches, baseUp) {
    const n = matches.length;
    if (n < 5) return { verdict: 'insuffisant', pUp: null, expected: 0, n, avgScore: n ? matches.reduce((t, m) => t + m.score, 0) / n : 0, confidence: 0 };
    const w = matches.map((m) => (m.score / 100) ** 2), tw = w.reduce((t, x) => t + x, 0);
    const pUp = matches.reduce((t, m, i) => t + (m.outcome > 0 ? w[i] : 0), 0) / tw;
    const expected = matches.reduce((t, m, i) => t + m.outcome * w[i], 0) / tw;
    const items = matches.map((m, i) => ({ v: m.outcome, w: w[i] }));
    const q25 = wquant(items, 0.25), q50 = wquant(items, 0.5), q75 = wquant(items, 0.75);
    const H = matches[0].path.length - 1, mean = [], lo = [], hi = [];
    for (let k = 0; k <= H; k++) {
      const it = matches.map((m, i) => ({ v: m.path[k], w: w[i] }));
      mean.push(it.reduce((t, x) => t + x.v * x.w, 0) / tw); lo.push(wquant(it, 0.25)); hi.push(wquant(it, 0.75));
    }
    const avgScore = matches.reduce((t, m) => t + m.score, 0) / n;
    const up = pUp >= 0.6 && expected > 0, down = pUp <= 0.4 && expected < 0;
    const verdict = up ? 'achat' : down ? 'vente' : 'neutre';
    const agree = Math.abs(pUp - 0.5) * 2, edge = Math.max(0, Math.abs(pUp - baseUp) * 2);
    const confidence = Math.round(100 * Math.min(1, (0.45 * agree + 0.2 * Math.min(1, edge * 2) + 0.35 * (avgScore / 100)) * Math.min(1, n / 15)));
    const dir = verdict === 'vente' ? -1 : 1, favorable = matches.map((m, i) => ({ v: dir > 0 ? m.mfe : -m.mae, w: w[i] })), adverse = matches.map((m, i) => ({ v: dir > 0 ? -m.mae : m.mfe, w: w[i] }));
    return { verdict, pUp, expected, q25, q50, q75, band: { mean, lo, hi }, avgScore, confidence, n,
      target: wquant(favorable, 0.5), stop: wquant(adverse, 0.75) };
  }

  /**
   * Validation (walk-forward) : l'analyse est refaite à `points` dates du passé, avec les seules données connues à
   * chaque date, et comparée à ce qui s'est vraiment passé H bougies plus tard.
   * onProgress(fait, total) peut renvoyer false pour arrêter. Renvoie les signaux et leurs résultats.
   */
  async function validate(prep, opts, o2) {
    const v = Object.assign({ points: 120, fromFrac: 0.5, spreadLog: 0 }, o2 || {});
    const n = prep.lc.length, H = opts.H || 10, N = opts.N || 30;
    const first = Math.max(Math.floor(n * v.fromFrac), N * 4 + H), last = n - 1 - H;
    if (last <= first) throw new Error('Historique trop court pour valider : allongez l\'historique ou réduisez le motif / l\'horizon.');
    const step = Math.max(1, Math.floor((last - first) / v.points)), out = [];
    let done = 0;
    const total = Math.floor((last - first) / step) + 1;
    for (let t = first; t <= last; t += step) {
      const r = analyze(prep, opts, t), actual = prep.lc[t + H] - prep.lc[t];
      out.push({ t, verdict: r.verdict, pUp: r.pUp, expected: r.expected, confidence: r.confidence, actual });
      done++;
      if (v.onProgress && done % 5 === 0) { if ((await v.onProgress(done, total)) === false) break; }
    }
    const sig = out.filter((x) => x.verdict === 'achat' || x.verdict === 'vente');
    const res = sig.map((x) => (x.verdict === 'achat' ? 1 : -1) * x.actual - v.spreadLog);
    const hits = sig.filter((x) => (x.verdict === 'achat') === (x.actual > 0)).length;
    const upAll = out.filter((x) => x.actual > 0).length;
    let eq = 0;
    const curve = res.map((r) => (eq += r));
    const wins = res.filter((r) => r > 0).reduce((t, r) => t + r, 0), losses = -res.filter((r) => r < 0).reduce((t, r) => t + r, 0);
    return { points: out, signals: sig.length, hitRate: sig.length ? hits / sig.length : null, baseUp: out.length ? upAll / out.length : null,
      avg: res.length ? res.reduce((t, r) => t + r, 0) / res.length : 0, total: eq, curve, profitFactor: losses > 0 ? wins / losses : wins > 0 ? Infinity : null,
      firstIndex: first, step };
  }

  F.patterns = { prepare, analyze, summarize, validate };
})(typeof window !== 'undefined' ? window : globalThis);
