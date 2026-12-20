/* Comparaison entre courtiers (js/compare.js) : lecture des fichiers du script ForexiaComparer et diagnostic. */
'use strict';
require('../js/compare.js');
const C = globalThis.Forexia.compare;
let ok = 0, ko = 0;
const check = (cond, label) => { if (cond) ok++; else { ko++; console.log('ÉCHEC : ' + label); } };

const p2 = (x) => String(x).padStart(2, '0');
const tstr = (t) => { const d = new Date(t * 1000); return d.getUTCFullYear() + '.' + p2(d.getUTCMonth() + 1) + '.' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()); };
/** Fichier synthétique : n bougies H4, prix + décalage, condition c1 = close > seuil, le = c1. */
function file({ login, gmt = 0, shift = 0, skip = [], n = 60, seuil = 150.0 }) {
  const L = ['#forexia-compare;1', '#strategy;Test', '#server;Srv' + login, '#company;Broker' + login, '#login;' + login, '#symbol;USDJPY', '#timeframe;H4', '#digits;3', '#point;0.001',
    '#gmtOffsetSec;' + gmt, '#historyBars;1000', '#generated;2026.12.20 10:00', '#cond;c1;Entrée achat : close > ' + seuil, 'time;open;high;low;close;le;lx;se;sx;c1;c1a;c1b'];
  const t0 = Date.UTC(2026, 11, 1) / 1000;
  for (let i = 0; i < n; i++) {
    if (skip.includes(i)) continue;
    const close = 149.95 + (i % 2 ? 0.06 : 0.0) + shift; // alterne autour de 150
    const on = close > seuil ? 1 : 0;
    L.push([tstr(t0 + i * 14400 + gmt), close - 0.01, close + 0.05, close - 0.05, close.toFixed(3), on, 0, 0, 0, on, close.toFixed(3), seuil.toFixed(3)].join(';'));
  }
  return L.join('\r\n');
}

// 1. identiques
let A = C.parse(file({ login: 1 }), 'a.csv'), B = C.parse(file({ login: 2 }), 'b.csv'), R = C.analyze(A, B);
check(A.rows.length === 60 && A.conds.length === 1 && A.meta.pip === 0.01, 'lecture du fichier');
check(R.pairs === 60 && R.sigDiffs.length === 0 && R.st.close.max === 0, 'deux fichiers identiques : aucune divergence');

// 2. décalage de prix : 2 pips → close 149.97 / 150.03 vs 149.95 / 150.01 → aucun basculement ; 6 pips → basculement
B = C.parse(file({ login: 2, shift: 0.06 }), 'b.csv'); R = C.analyze(A, B);
check(Math.abs(R.st.close.mean - 6) < 1e-6, 'écart de prix moyen de 6 pips (' + R.st.close.mean + ')');
check(R.sigDiffs.length === 30 && R.sigDiffs.every((d) => d.cause === 'threshold'), 'basculements au seuil détectés (' + R.sigDiffs.length + ')');
check(R.condCount['Entrée achat : close > 150'] === 30, 'condition qui bascule comptée');

// 3. fuseaux différents : B en GMT+2, même instant UTC → alignement UTC, mêmes signaux
B = C.parse(file({ login: 2, gmt: 7200 }), 'b.csv'); R = C.analyze(A, B);
check(R.utc && !R.sameOffset && R.pairs === 60 && R.sigDiffs.length === 0, 'fuseau différent aligné sur UTC');

// 4. trou de 3 bougies chez B
B = C.parse(file({ login: 2, skip: [10, 11, 12] }), 'b.csv'); R = C.analyze(A, B);
check(R.onlyA.length === 3 && R.onlyB.length === 0 && R.pairs === 57, 'trou d\'historique détecté');

// 5. mauvais fichier
let err = ''; try { C.parse('a;b;c', 'x.csv'); } catch (e) { err = e.message; }
check(/ForexiaComparer/.test(err), 'fichier étranger refusé');

console.log('Comparaison courtiers : ' + ok + ' réussis, ' + ko + ' échoués');
process.exit(ko ? 1 : 0);
