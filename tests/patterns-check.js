/* Tests du moteur d'analyse des patterns (js/patterns.js). Usage : node tests/patterns-check.js */
'use strict';
require('../js/patterns.js');
const P = globalThis.Forexia.patterns;
let ok = 0, ko = 0;
const check = (name, cond, detail) => { if (cond) { ok++; console.log('  ok  ' + name); } else { ko++; console.log('  ÉCHEC ' + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); } };
// série synthétique : un cycle de 40 bougies qui se répète (+ bruit), autour de 1,10
function series(n, seed, noise) {
  let s = seed >>> 0; const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const bars = [];
  for (let i = 0; i < n; i++) {
    const c = 1.10 * Math.exp(0.02 * Math.sin((2 * Math.PI * i) / 40) + noise * (rnd() - 0.5));
    bars.push({ date: 'd' + i, open: c, high: c * 1.001, low: c * 0.999, close: c });
  }
  return bars;
}
// 1. le motif actuel est une phase montante du cycle : les analogues doivent prévoir la hausse
const bars = series(1000 + 10, 7, 0.004); // fin à i=1009 : phase 1009 % 40 = 9 → cycle montant jusqu'à 10, puis…
const end = 1000 - 1 + 5; // phase 1004 % 40 = 4 : on monte encore pendant ~6 bougies
const prep = P.prepare(bars);
const r = P.analyze(prep, { N: 20, H: 5, K: 20, minScore: 40, context: false }, end);
check('analogues trouvés', r.matches.length >= 10, r.matches.length);
check('ressemblance élevée sur un cycle répété', r.avgScore > 70, r.avgScore);
check('aucun analogue ne regarde après la date d\'analyse (fin + H ≤ date)', r.matches.every((m) => m.end + r.H <= end), r.matches.map((m) => m.end));
check('aucun chevauchement avec le motif actuel', r.matches.every((m) => m.end < end - r.N + 1));
check('analogues espacés (pas de doublons)', r.matches.every((m, i) => r.matches.every((x, j) => i === j || Math.abs(x.end - m.end) >= r.N / 2)));
const truth = Math.log(bars[end + 5].close / bars[end].close);
check('direction prévue = direction réelle (cycle montant)', r.verdict === 'achat' && truth > 0, { verdict: r.verdict, pUp: r.pUp, truth });
// 2. phase descendante
const end2 = 1000 - 1 + 25; // phase 1024 % 40 = 24 : on descend
const r2 = P.analyze(P.prepare(series(1040, 7, 0.004)), { N: 20, H: 5, K: 20, minScore: 40, context: false }, end2);
check('cycle descendant : vente', r2.verdict === 'vente', { verdict: r2.verdict, pUp: r2.pUp });
// 3. marche au hasard : pas de certitude
function walk(n, seed) { let s = seed >>> 0, c = 1.1; const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); const b = []; for (let i = 0; i < n; i++) { c *= Math.exp(0.006 * (rnd() - 0.5)); b.push({ date: 'w' + i, open: c, high: c, low: c, close: c }); } return b; }
(async () => {
  const pw = P.prepare(walk(1500, 3)), rw = P.analyze(pw, { N: 30, H: 10, K: 25, minScore: 40 });
  check('marche au hasard : confiance modérée', rw.confidence < 70, rw.confidence);
  const vw = await P.validate(pw, { N: 30, H: 10, K: 25, minScore: 40 }, { points: 60 });
  check('validation au hasard : pas d\'avantage net (taux de réussite proche de 50 %)', vw.signals === 0 || Math.abs(vw.hitRate - 0.5) < 0.2, vw.hitRate);
  // 4. validation sur le cycle : avantage net
  const vc = await P.validate(P.prepare(series(1400, 9, 0.004)), { N: 20, H: 5, K: 20, minScore: 40, context: false }, { points: 80 });
  check('validation sur un cycle répété : nette majorité de bonnes directions', vc.signals > 20 && vc.hitRate > 0.75, { n: vc.signals, hit: vc.hitRate });
  // 5. formes inversées
  const rm = P.analyze(prep, { N: 20, H: 5, K: 30, minScore: 40, mirror: true, context: false }, end);
  check('formes inversées : prises en compte, résultat inversé', rm.matches.some((m) => m.mirror) && rm.verdict === 'achat', { mirror: rm.matches.filter((m) => m.mirror).length, v: rm.verdict });
  console.log('\n' + ok + ' réussis, ' + ko + ' échoués');
  process.exit(ko ? 1 : 0);
})();
