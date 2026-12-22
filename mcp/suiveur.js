#!/usr/bin/env node
/* Forexia : exécuteur du suiveur (PC de simulation).
 *
 * Tourne en permanence à côté de la passerelle MT5 (relancé par agent-gardien.ps1). Toutes les minutes :
 *  - lit dans le compte en ligne (table user_kv, clé « admin.tracker ») ce que la page admin demande :
 *    lancement immédiat, programmation (jours + heure), règles d'alerte ;
 *  - lance le suiveur des FX mis en avant avec le moteur de l'agent (outil fx_tracker du serveur MCP, données et
 *    MT5 du PC de simulation), envoie l'état de chaque plan publié à l'admin (plan_status) ;
 *  - crée les alertes (dégradation du suiveur, écart du plan réel) selon les règles ;
 *  - publie son état (clé « admin.trackerWorker ») : en ligne, dernier contrôle, prochain.
 *
 * Première fois : node mcp/suiveur.js --setup (identifiant et mot de passe du compte admin Forexia, une seule fois ;
 * seul un jeton de session est gardé, dans %APPDATA%\Forexia\suiveur.json). Ensuite : node mcp/suiveur.js
 * Test : node mcp/suiveur.js --once (un passage puis arrêt). */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const VERSION = '1.0';
const SB_URL = process.env.FOREXIA_SUPABASE_URL || 'https://bzrvzulyxkmozvxaedek.supabase.co';
const SB_KEY = process.env.FOREXIA_SUPABASE_KEY || 'sb_publishable_69_wCXvwU1cVFerYyS-s0A_CDQ2Yt9C'; // clé publique
const CFG_DIR = process.env.FOREXIA_SUIVEUR_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Forexia');
const CFG_FILE = path.join(CFG_DIR, 'suiveur.json');
const CTL_KEY = 'admin.tracker', WK_KEY = 'admin.trackerWorker';
const TICK_MS = 60000, REAL_EVERY_MS = 10 * 60000;
const LEVELS = { ok: 0, watch: 1, alert: 2, stop: 3 };
const LEVEL_TXT = { ok: '✅ Normal', watch: '👀 Surveillance', alert: '🚨 Alerte', stop: '⏹ Arrêt conseillé' };
/** Règles par défaut (modifiables dans la page admin). */
const DEFAULT_RULES = { minLevel: 'alert', drop: 15, below: 40, robust: 80, errors: true, losses: 3, ddPct: 70 };

const log = (m) => console.log(new Date().toLocaleString('fr-FR') + '  ' + m);

// ---------------------------------------------------------------- décisions (sans réseau, testées)
const pad = (n) => String(n).padStart(2, '0');
const localDay = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const isoWeekday = (d) => d.getDay() || 7; // 1 = lundi … 7 = dimanche

/** Le contrôle programmé est-il dû ? schedule = {on, days: [1..7], time: 'HH:MM'} ; lastDay = jour du dernier contrôle programmé. */
function due(schedule, now, lastDay) {
  if (!schedule || !schedule.on) return false;
  const days = (schedule.days && schedule.days.length ? schedule.days : [1, 2, 3, 4, 5]).map(Number);
  if (!days.includes(isoWeekday(now))) return false;
  const [h, m] = String(schedule.time || '07:00').split(':').map(Number);
  if (now.getHours() * 60 + now.getMinutes() < (h || 0) * 60 + (m || 0)) return false;
  return lastDay !== localDay(now);
}
/** Prochain contrôle programmé (Date) ou null. */
function nextRun(schedule, now, lastDay) {
  if (!schedule || !schedule.on) return null;
  const days = (schedule.days && schedule.days.length ? schedule.days : [1, 2, 3, 4, 5]).map(Number);
  const [h, m] = String(schedule.time || '07:00').split(':').map(Number);
  for (let k = 0; k < 8; k++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + k, h || 0, m || 0, 0);
    if (!days.includes(isoWeekday(d))) continue;
    if (k === 0) { if (lastDay === localDay(now)) continue; return d < now ? now : d; }
    return d;
  }
  return null;
}

const rulesOf = (r) => Object.assign({}, DEFAULT_RULES, r || {});
const planName = (fx) => String((fx.publicPlan && fx.publicPlan.name) || fx.name || fx.id).slice(0, 120);

/** Alertes du suiveur pour un FX : prev = état envoyé avant (plan_status), k = nouvel état, fx = le FX. */
function judge(prev, k, fx, rules) {
  const R = rulesOf(rules), out = [], name = planName(fx), day = String((k && k.at) || new Date().toISOString()).slice(0, 10);
  if (!k) return out;
  if (k.error) {
    if (R.errors) out.push({ key: 'trk-err:' + fx.id + ':' + day, level: 'warn', title: '⚠ Suiveur : contrôle impossible sur « ' + name + ' »', body: k.error });
    return out;
  }
  if (!k.ready) return out;
  const lv = LEVELS[k.level] ?? 0, pl = prev && prev.ready ? LEVELS[prev.level] ?? 0 : 0;
  if (lv > pl && lv >= (LEVELS[R.minLevel] ?? 2)) {
    // même clé que la page Forexia : jamais deux fois la même alerte
    out.push({ key: 'tracker:' + fx.id + ':' + k.level + ':' + k.since, level: lv >= 3 ? 'bad' : lv >= 2 ? 'warn' : 'info',
      title: (k.icon || '') + ' Suiveur : ' + (k.label || LEVEL_TXT[k.level]) + ' sur le plan « ' + name + ' »',
      body: 'Indice ' + k.index + '/100' + (prev && prev.ready ? ' (avant : ' + prev.index + ', ' + (LEVEL_TXT[prev.level] || prev.level) + ')' : '') + ', depuis ' + k.since + '. ' + (k.reasons || []).join(' · ') + ' Dans l\'admin : retirer la mise en avant, arrêter les plans en cours ou supprimer le plan.' });
  }
  if (R.drop > 0 && prev && prev.ready && Number.isFinite(prev.index) && prev.index - k.index >= R.drop) {
    out.push({ key: 'trk-drop:' + fx.id + ':' + day, level: 'warn', title: '📉 Suiveur : indice en baisse sur « ' + name + ' »',
      body: 'Indice ' + prev.index + ' → ' + k.index + ' (−' + (prev.index - k.index) + ' points, seuil ' + R.drop + ') depuis le contrôle du ' + String(prev.at || '').slice(0, 10) + '.' });
  }
  if (R.below > 0 && k.index < R.below && !(prev && prev.ready && prev.index < R.below)) {
    out.push({ key: 'trk-below:' + fx.id + ':' + day, level: 'warn', title: '📉 Suiveur : indice sous ' + R.below + ' sur « ' + name + ' »', body: 'Indice ' + k.index + '/100 (' + (k.label || '') + ').' });
  }
  const rob = fx.requal && fx.requal.robust;
  if (R.robust > 0 && rob && rob.score != null && rob.score < R.robust) {
    out.push({ key: 'trk-rob:' + fx.id + ':' + String(fx.requal.at || '').slice(0, 10), level: 'warn', title: '🧪 Robustesse ' + rob.score + ' % sur « ' + name + ' »',
      body: 'Sous le seuil de ' + R.robust + ' % : le plan peut prendre ou rater des trades selon les mèches de minuit. Neutraliser la mèche de minuit sur la stratégie puis requalifier le FX.' });
  }
  return out;
}

/** Résultat des trades clôturés d'un plan (par position), dans l'ordre. */
function closedTrades(ops) {
  const by = new Map();
  for (const o of ops) {
    if (!/^(out|inout|out_by)$/.test(o.entry || '')) continue;
    const id = o.position_id || o.ticket, net = (o.profit || 0) + (o.swap || 0) + (o.commission || 0) + (o.fee || 0);
    const x = by.get(id) || { id: id, at: o.at, net: 0, ticket: o.ticket };
    x.net += net; if (o.at > x.at) { x.at = o.at; x.ticket = o.ticket; }
    by.set(id, x);
  }
  return [...by.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
}
/** Écart du plan réel : pertes de suite, baisse en cours de route (réalisé + latent) face à la perte maximale du plan. */
function realChecks(act, ops, floating, rules) {
  const R = rulesOf(rules), out = [], name = String(act.label || act.plan_id || 'plan').slice(0, 120);
  const T = closedTrades(ops);
  let run = 0; for (let i = T.length - 1; i >= 0 && T[i].net < 0; i--) run++;
  if (R.losses > 0 && run >= R.losses) {
    out.push({ key: 'real-loss:' + act.id + ':' + T[T.length - 1].ticket, level: 'warn', title: '🔻 Plan réel : ' + run + ' pertes de suite sur « ' + name + ' »',
      body: run + ' trades perdants de suite (seuil ' + R.losses + '). À comparer avec le backtest : si la série dépasse ce que le FX a connu, le marché ne convient peut-être plus à la stratégie.' });
  }
  const cap = Number(act.capital) || 0, maxLoss = Number((act.data && act.data.maxLossPct) || 50);
  if (cap > 0 && R.ddPct > 0) {
    const pnl = T.reduce((t, x) => t + x.net, 0) + (floating || 0), lossPct = (-pnl / cap) * 100, lim = maxLoss * R.ddPct / 100;
    if (lossPct >= lim) {
      const step = Math.floor(lossPct / 5) * 5;
      out.push({ key: 'real-dd:' + act.id + ':' + step, level: lossPct >= maxLoss * 0.9 ? 'bad' : 'warn', title: '🔻 Plan réel : baisse de ' + Math.round(lossPct) + ' % sur « ' + name + ' »',
        body: 'Le plan a perdu ' + Math.round(lossPct) + ' % de son capital (positions ouvertes comprises), seuil d\'alerte ' + Math.round(lim) + ' % (' + R.ddPct + ' % de la perte maximale de ' + maxLoss + ' %). À ' + maxLoss + ' %, l\'EA ferme tout et s\'arrête.' });
    }
  }
  return out;
}

// ---------------------------------------------------------------- compte en ligne
function loadCfg() { try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) { return {}; } }
function saveCfg(c) { fs.mkdirSync(CFG_DIR, { recursive: true }); fs.writeFileSync(CFG_FILE, JSON.stringify(c, null, 2)); }

class Cloud {
  constructor(cfg) { this.cfg = cfg; this.access = null; this.exp = 0; }
  async auth(grant, body) {
    const r = await fetch(SB_URL + '/auth/v1/token?grant_type=' + grant, { method: 'POST', headers: { apikey: SB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error_description || d.msg || d.message || ('connexion refusée (' + r.status + ')'));
    this.access = d.access_token; this.exp = Date.now() + (Number(d.expires_in) || 3600) * 1000;
    this.cfg.refresh_token = d.refresh_token; this.cfg.user = (d.user && d.user.id) || this.cfg.user; saveCfg(this.cfg);
  }
  async token() {
    if (this.access && Date.now() < this.exp - 120000) return this.access;
    if (!this.cfg.refresh_token) throw new Error('pas encore configuré : lancez « node mcp/suiveur.js --setup »');
    await this.auth('refresh_token', { refresh_token: this.cfg.refresh_token });
    return this.access;
  }
  async rest(method, q, body, prefer) {
    const h = { apikey: SB_KEY, Authorization: 'Bearer ' + await this.token(), 'Content-Type': 'application/json' };
    if (prefer) h.Prefer = prefer;
    const r = await fetch(SB_URL + '/rest/v1/' + q, { method: method, headers: h, body: body == null ? undefined : JSON.stringify(body) });
    const t = await r.text();
    if (!r.ok) { let m = t; try { const j = JSON.parse(t); m = j.message || t; } catch (e) { /* texte */ } const e = new Error(m.slice(0, 300)); e.status = r.status; throw e; }
    return t ? JSON.parse(t) : null;
  }
  async getKv(key) { const r = await this.rest('GET', 'user_kv?select=data,updated_at&key=eq.' + encodeURIComponent(key)); return r && r[0] ? r[0].data : null; }
  async putKv(key, data) { await this.rest('POST', 'user_kv?on_conflict=owner,key', [{ key: key, data: data, updated_at: new Date().toISOString() }], 'resolution=merge-duplicates,return=minimal'); }
  async alert(a) {
    await this.rest('POST', 'alerts?on_conflict=owner,key', [{ key: a.key.slice(0, 300), kind: a.kind || 'tracker', level: a.level, title: a.title.slice(0, 200), body: (a.body || '').slice(0, 1990), activation_id: a.activation || null }],
      'resolution=ignore-duplicates,return=minimal');
  }
}

// ---------------------------------------------------------------- contrôles
let MCP = null;
function tool(name, args) {
  if (!MCP) MCP = require('./forexia-mcp.js');
  const t = MCP.TOOLS.find((x) => x.name === name);
  if (!t) throw new Error('outil introuvable : ' + name);
  return t.handler(args || {});
}
function fxStore() {
  const dir = process.env.FOREXIA_MCP_DATA || path.join(os.homedir(), '.forexia-mcp');
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'fx.json'), 'utf8')); } catch (e) { return []; }
}

/** Suiveur des FX (scope.ids ou tous les FX mis en avant), état envoyé à l'admin, alertes selon les règles. */
async function runTracker(cloud, scope, rules) {
  const plans = (await cloud.rest('GET', 'plans?select=id,published')) || [];
  const pub = new Set(plans.filter((p) => p.published !== false).map((p) => p.id)), known = new Set(plans.map((p) => p.id));
  const before = new Map(((await cloud.rest('GET', 'plan_status?select=plan_id,tracker')) || []).map((r) => [r.plan_id, r.tracker]));
  try { await tool('forexia_sync', { direction: 'pull' }); } catch (e) { log('⚠ synchronisation (lecture) : ' + e.message); }
  let ids = scope && scope.ids && scope.ids.length ? scope.ids : null;
  if (!ids) ids = fxStore().filter((f) => pub.has(f.id) && !f.archived).map((f) => f.id);
  if (!ids.length) return { results: [], alerts: 0, note: 'aucun FX mis en avant à contrôler' };
  const r = await tool('fx_tracker', { ids: ids });
  try { await tool('forexia_sync', { direction: 'push' }); } catch (e) { log('⚠ synchronisation (envoi) : ' + e.message); }
  const store = fxStore();
  let nAlerts = 0;
  for (const c of r.checked || []) {
    const fx = store.find((f) => f.id === c.id);
    if (!fx || !fx.tracker) continue;
    if (known.has(fx.id)) {
      try { await cloud.rest('POST', 'plan_status?on_conflict=plan_id', [{ plan_id: fx.id, tracker: fx.tracker, updated_at: new Date().toISOString() }], 'resolution=merge-duplicates,return=minimal'); }
      catch (e) { log('⚠ état du plan ' + fx.id + ' : ' + e.message); }
      for (const a of judge(before.get(fx.id), fx.tracker, fx, rules)) { try { await cloud.alert(a); nAlerts++; } catch (e) { log('⚠ alerte : ' + e.message); } }
    }
  }
  return { results: (r.checked || []).map((c) => ({ id: c.id, name: c.name, status: c.status, level: c.level, index: c.index, since: c.since, error: c.error })), alerts: nAlerts };
}

/** Plans en cours sur les comptes : pertes de suite, baisse en cours de route. */
async function runReal(cloud, rules) {
  const acts = ((await cloud.rest('GET', 'activations?select=id,machine_id,magic,label,plan_id,capital,data,status&mode=eq.auto')) || []).filter((a) => a.machine_id && a.magic && /en cours|démarrage/.test(a.status || ''));
  if (!acts.length) return 0;
  const machines = new Map(((await cloud.rest('GET', 'machines?select=id,positions')) || []).map((m) => [m.id, m]));
  let n = 0;
  for (const a of acts) {
    const ops = (await cloud.rest('GET', 'trade_ops?select=ticket,at,entry,profit,swap,commission,fee,position_id&machine_id=eq.' + encodeURIComponent(a.machine_id) + '&magic=eq.' + Number(a.magic) + '&order=at.asc&limit=5000')) || [];
    const pos = ((machines.get(a.machine_id) || {}).positions || []).filter((p) => Number(p.magic) === Number(a.magic));
    const floating = pos.reduce((t, p) => t + (p.profit || 0) + (p.swap || 0), 0);
    for (const al of realChecks(a, ops, floating, rules)) { try { await cloud.alert(Object.assign({ kind: 'plan', activation: a.id }, al)); n++; } catch (e) { log('⚠ alerte : ' + e.message); } }
  }
  return n;
}

// ---------------------------------------------------------------- boucle
async function tick(cloud, st) {
  const ctl = (await cloud.getKv(CTL_KEY)) || {};
  const now = new Date(), wk = { seenAt: now.toISOString(), host: os.hostname(), version: VERSION, last: st.last || null, lastRequest: st.doneRequest || null };
  let why = null, scope = null;
  if (ctl.request && ctl.request.id && ctl.request.id !== st.doneRequest) { why = 'demande de l\'admin'; scope = ctl.request; st.doneRequest = ctl.request.id; }
  else if (due(ctl.schedule, now, st.lastDay)) { why = 'programmé'; st.lastDay = localDay(now); }
  if (why) {
    wk.running = { since: now.toISOString(), why: why };
    await cloud.putKv(WK_KEY, Object.assign({}, wk, { nextRun: null }));
    log('Suiveur lancé (' + why + ')…');
    const t0 = Date.now();
    try {
      const r = await runTracker(cloud, scope, ctl.rules);
      st.last = Object.assign({ at: new Date().toISOString(), why: why, ok: true, secs: Math.round((Date.now() - t0) / 1000) }, r);
      log('Suiveur : ' + r.results.length + ' FX contrôlé(s), ' + r.alerts + ' alerte(s).');
    } catch (e) {
      st.last = { at: new Date().toISOString(), why: why, ok: false, error: e.message || String(e) };
      log('⚠ Suiveur : ' + st.last.error);
      try { await cloud.alert({ key: 'trk-run:' + st.last.at.slice(0, 13), level: 'warn', title: '⚠ Suiveur automatique : contrôle impossible', body: st.last.error }); } catch (e2) { /* ignoré */ }
    }
    delete wk.running;
    wk.last = st.last; wk.lastRequest = st.doneRequest || null;
  }
  if (Date.now() - (st.realAt || 0) > REAL_EVERY_MS) {
    st.realAt = Date.now();
    try { const n = await runReal(cloud, ctl.rules); if (n) log('Plans réels : ' + n + ' alerte(s).'); } catch (e) { log('⚠ plans réels : ' + e.message); }
  }
  const nx = nextRun(ctl.schedule, new Date(), st.lastDay);
  wk.nextRun = nx ? nx.toISOString() : null;
  await cloud.putKv(WK_KEY, wk);
  const c = loadCfg(); c.state = { doneRequest: st.doneRequest, lastDay: st.lastDay, last: st.last }; c.refresh_token = cloud.cfg.refresh_token; saveCfg(c);
}

readLine.buf = '';
/** Lit une ligne au clavier ; hide = mot de passe (rien n'est affiché, * à la place). */
function readLine(q, hide) {
  return new Promise((resolve) => {
    const inp = process.stdin;
    process.stdout.write(q);
    if (!inp.isTTY) { // entrée redirigée : une ligne à la fois (le reste est gardé pour la question suivante)
      const take = () => { const i = readLine.buf.search(/\r?\n/); if (i < 0) return false; const l = readLine.buf.slice(0, i); readLine.buf = readLine.buf.slice(i).replace(/^\r?\n/, ''); process.stdout.write('\n'); resolve(l); return true; };
      if (take()) return;
      const on = (d) => { readLine.buf += d.toString('utf8'); if (take()) { inp.removeListener('data', on); inp.pause(); } };
      inp.on('data', on); inp.resume(); return;
    }
    let val = '';
    inp.setRawMode(true); inp.resume(); inp.setEncoding('utf8');
    const done = () => { inp.removeListener('data', on); inp.setRawMode(false); inp.pause(); process.stdout.write('\n'); resolve(val); };
    const on = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { if (val.length || !hide) return done(); continue; } // ligne vide ignorée pour le mot de passe
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u0008' || ch === '\u007f') { if (val.length) { val = val.slice(0, -1); process.stdout.write('\b \b'); } continue; }
        if (ch < ' ') continue;
        val += ch; process.stdout.write(hide ? '*' : ch);
      }
    };
    inp.on('data', on);
  });
}

async function setup() {
  console.log('Exécuteur du suiveur Forexia : connexion au compte admin (le même que pour la page admin de Forexia).');
  console.log('Le mot de passe n\'est pas enregistré : seul un jeton de session est gardé dans ' + CFG_FILE + '.\n');
  for (let tries = 1; tries <= 3; tries++) {
    let login = (await readLine('Identifiant ou e-mail du compte admin : ')).trim().toLowerCase();
    if (!login) { tries--; continue; }
    const email = login.includes('@') ? login : login + '@forexia.app'; // même règle que la page : « zied » -> zied@forexia.app
    const pw = await readLine('Mot de passe : ', true);
    const cfg = loadCfg(); cfg.email = email;
    const cloud = new Cloud(cfg);
    try {
      await cloud.auth('password', { email: email, password: pw });
    } catch (e) {
      console.log('\n✗ Connexion refusée (' + (e.message || e) + ').' + (/invalid login/i.test(e.message || '') ? ' Identifiant ou mot de passe incorrect : utilisez exactement ceux de la page admin (si vous vous connectez avec un identifiant sans @, tapez cet identifiant).' : '') + (tries < 3 ? ' Réessayez.\n' : ''));
      continue;
    }
    await cloud.putKv(WK_KEY, { seenAt: new Date().toISOString(), host: os.hostname(), version: VERSION, last: null });
    console.log('\n✓ Connecté (' + email + ').');
    return true;
  }
  console.log('\nConfiguration non faite. Relancez demarrer-suiveur.bat pour réessayer.');
  process.exitCode = 1;
  return false;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--setup')) return setup();
  const cfg = loadCfg();
  if (!cfg.refresh_token) { console.log('Pas encore configuré : lancez « node mcp/suiveur.js --setup ».'); process.exit(2); }
  const cloud = new Cloud(cfg), st = Object.assign({}, cfg.state || {});
  log('Exécuteur du suiveur Forexia ' + VERSION + ' démarré (compte ' + (cfg.email || '?') + ').');
  for (;;) {
    try { await tick(cloud, st); } catch (e) { log('⚠ ' + (e.message || e)); }
    if (argv.includes('--once')) return;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (require.main === module) main().catch((e) => { console.error('Erreur : ' + (e.message || e)); process.exitCode = 1; });
module.exports = { readLine, due, nextRun, judge, realChecks, closedTrades, runTracker, runReal, tick, DEFAULT_RULES, localDay, VERSION, CTL_KEY, WK_KEY };
