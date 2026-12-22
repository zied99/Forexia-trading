/* Exécuteur du suiveur (mcp/suiveur.js) : programmation et règles d'alerte, sans réseau. */
'use strict';
const S = require('../mcp/suiveur.js');
let ok = 0, ko = 0;
const check = (c, l) => { if (c) ok++; else { ko++; console.log('ÉCHEC : ' + l); } };

// programmation : lundi 22/12/2026 (lundi), 7 h 15, jours ouvrés
const sch = { on: true, days: [1, 2, 3, 4, 5], time: '07:15' };
const mon7 = new Date(2026, 11, 21, 7, 0), mon8 = new Date(2026, 11, 21, 8, 0), sat = new Date(2026, 11, 26, 9, 0);
check(!S.due(sch, mon7, null), 'avant l\'heure : pas dû');
check(S.due(sch, mon8, null), 'après l\'heure : dû');
check(!S.due(sch, mon8, S.localDay(mon8)), 'déjà fait aujourd\'hui : pas dû');
check(!S.due(sch, sat, null), 'samedi hors programme');
check(!S.due(Object.assign({}, sch, { on: false }), mon8, null), 'programmation coupée');
check(S.nextRun(sch, mon7, null).getHours() === 7 && S.nextRun(sch, mon7, null).getDate() === 21, 'prochain : aujourd\'hui 7 h 15');
check(S.nextRun(sch, mon8, S.localDay(mon8)).getDate() === 22, 'fait aujourd\'hui : prochain demain');
check(S.nextRun(sch, sat, null).getDate() === 28, 'samedi : prochain lundi');

// règles du suiveur
const fx = { id: 'fx1', name: 'Plan test', publicPlan: { name: 'Plan client' } };
const k = (level, index, extra) => Object.assign({ ready: true, level: level, index: index, since: '2026-12-01', label: level, icon: '', at: '2026-12-22T07:00:00Z', reasons: ['r'] }, extra);
let A = S.judge(k('ok', 80), k('alert', 50), fx, {});
check(A.some((a) => a.key === 'tracker:fx1:alert:2026-12-01' && a.level === 'warn'), 'passe en alerte : alerte (même clé que la page)');
check(A.some((a) => a.key.startsWith('trk-drop:')), 'baisse de 30 points : alerte');
check(!S.judge(k('ok', 80), k('watch', 75), fx, {}).length, 'surveillance seulement, baisse de 5 : rien (seuil alerte)');
check(S.judge(k('ok', 80), k('watch', 75), fx, { minLevel: 'watch' }).some((a) => a.key.startsWith('tracker:')), 'seuil « surveillance » : alerte');
check(!S.judge(k('alert', 50), k('alert', 48), fx, {}).some((a) => a.key.startsWith('tracker:')), 'déjà en alerte : pas de nouvelle alerte de niveau');
check(S.judge(k('watch', 45), k('watch', 35), fx, { drop: 0 }).some((a) => a.key.startsWith('trk-below:')), 'passe sous 40 : alerte');
check(!S.judge(k('watch', 38), k('watch', 35), fx, { drop: 0 }).some((a) => a.key.startsWith('trk-below:')), 'déjà sous 40 : pas de nouvelle alerte');
check(S.judge(null, k('stop', 10), fx, {})[0].level === 'bad', 'arrêt conseillé : alerte rouge');
check(S.judge(null, { error: 'MT5 absent', at: '2026-12-22T07:00:00Z' }, fx, {})[0].key === 'trk-err:fx1:2026-12-22', 'contrôle impossible : signalé');
check(!S.judge(null, { error: 'x' }, fx, { errors: false }).length, 'erreurs non signalées si coupé');
check(S.judge(null, k('ok', 90), Object.assign({ requal: { at: '2026-12-20', robust: { score: 75 } } }, fx), {}).some((a) => a.key === 'trk-rob:fx1:2026-12-20'), 'robustesse 75 % < 80 : alerte');

// plan réel
const op = (t, net, at) => ({ ticket: t, position_id: t, entry: 'out', profit: net, at: at });
const act = { id: 'a1', label: 'Plan réel', capital: 100, data: { maxLossPct: 50 } };
const ops = [op(1, 5, '2026-12-01'), op(2, -2, '2026-12-02'), op(3, -3, '2026-12-03'), op(4, -1, '2026-12-04'), { ticket: 9, entry: 'in', profit: 0, at: '2026-12-04' }];
let R = S.realChecks(act, ops, 0, {});
check(R.some((a) => a.key === 'real-loss:a1:4'), '3 pertes de suite : alerte');
check(!R.some((a) => a.key.startsWith('real-dd:')), 'perte de 1 % : pas d\'alerte de baisse');
R = S.realChecks(act, ops, -40, {});
check(R.some((a) => a.key.startsWith('real-dd:a1:') && a.level === 'warn'), 'baisse de 41 % (seuil 35 %) : alerte');
check(S.realChecks(act, ops, -44, {}).some((a) => a.level === 'bad'), 'proche de la perte maximale : alerte rouge');
check(!S.realChecks(act, ops.slice(0, 3), 0, {}).some((a) => a.key.startsWith('real-loss')), '2 pertes : rien');

// passage complet avec le vrai moteur (données simulées, base en ligne imitée)
(async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forexia-suiveur-'));
  Object.assign(process.env, { FOREXIA_MCP_DATA: dir, APPDATA: dir, FOREXIA_BRIDGE_URL: 'http://127.0.0.1:9', FOREXIA_SUIVEUR_DIR: dir });
  delete process.env.FOREXIA_BRIDGE_TOKEN;
  const M = require('../mcp/forexia-mcp.js'), T = (n, a) => M.TOOLS.find((t) => t.name === n).handler(a);
  const b = await T('run_batch', { strategy: { preset: 'ma' }, market: { pair: 'EUR/USD', source: 'synthetic', capital: 10000, leverage: 10 }, n: 6, months: 9, yearFrom: 2008, yearTo: 2018, seed: 11, name: 'suiveur' });
  const f = await T('build_fx', { id: b.batch.id, mechanic: 'none', save: true, name: 'FX suivi' });
  const db = { kv: {}, status: [], alerts: [] };
  const cloud = {
    cfg: {},
    async rest(method, q, body) {
      if (method === 'GET' && q.startsWith('plans')) return [{ id: f.id, published: true }];
      if (method === 'GET' && q.startsWith('plan_status')) return [{ plan_id: f.id, tracker: { ready: true, level: 'ok', index: 99, at: '2026-12-01T00:00:00Z' } }];
      if (method === 'GET' && q.startsWith('activations')) return [];
      if (method === 'POST' && q.startsWith('plan_status')) { db.status.push(...body); return null; }
      return [];
    },
    async getKv(k) { return db.kv[k] || null; },
    async putKv(k, d) { db.kv[k] = d; },
    async alert(a) { db.alerts.push(a); },
  };
  db.kv[S.CTL_KEY] = { request: { id: 'r1', at: new Date().toISOString() }, rules: { drop: 1 } };
  const st = {};
  await S.tick(cloud, st);
  const wk = db.kv[S.WK_KEY];
  check(wk && wk.last && wk.last.ok && wk.last.results.length === 1 && wk.last.results[0].id === f.id, 'demande de l\'admin : FX mis en avant contrôlé (' + JSON.stringify(wk && wk.last).slice(0, 200) + ')');
  check(db.status.length === 1 && db.status[0].plan_id === f.id && db.status[0].tracker.at, 'état du plan envoyé à l\'admin');
  check(wk.lastRequest === 'r1' && st.doneRequest === 'r1', 'demande marquée faite');
  const n = db.status.length;
  await S.tick(cloud, st);
  check(db.status.length === n, 'même demande : pas relancée');
  console.log('Exécuteur du suiveur : ' + ok + ' réussis, ' + ko + ' échoués');
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.log('ÉCHEC : ' + e.stack); process.exit(1); });
