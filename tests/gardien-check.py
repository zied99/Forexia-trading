#!/usr/bin/env python3
"""Tests du gardien du PC (bridge/forexia_gardien.py), sans Windows ni réseau : python3 tests/gardien-check.py"""
import json
import os
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "bridge"))
TMP = tempfile.mkdtemp()
os.environ["APPDATA"] = TMP
os.environ["FOREXIA_GARDIEN_CONFIG"] = os.path.join(TMP, "Forexia", "gardien.json")
import forexia_gardien as G  # noqa: E402

ok = bad = 0


def t(name, cond, info=""):
    global ok, bad
    if cond:
        ok += 1
    else:
        bad += 1
        print("ÉCHEC :", name, info)


os.makedirs(os.path.join(TMP, "Forexia"))
T1, T2 = r"C:\Program Files\MetaTrader 5\terminal64.exe", r"C:\Program Files\MetaTrader 5-2\terminal64.exe"
with open(os.path.join(TMP, "Forexia", "agent.json"), "w") as f:
    json.dump({"machine_id": "m-1", "terminal": T1, "account": {"login": 111, "server": "FxPro-MT5"}}, f)
with open(os.path.join(TMP, "Forexia", "agent-compte2.json"), "w") as f:
    json.dump({"machine_id": "m-2", "terminal": T2, "account": {"login": 222}}, f)
with open(os.path.join(TMP, "Forexia", "autre.json"), "w") as f:
    f.write("{}")

A = G.agent_configs()
t("deux agents trouvés", [a["instance"] for a in A] == ["", "compte2"], A)
t("terminal et compte lus", A[0]["terminal"] == T1 and A[1]["login"] == 222)

procs = [
    {"pid": 10, "name": "python.exe", "exe": "x", "cmd": "py -3.12 forexia_agent.py"},
    {"pid": 11, "name": "cmd.exe", "exe": "x", "cmd": 'cmd /c ""C:\\ForexiaAgent\\demarrer-agent.bat""'},
    {"pid": 12, "name": "terminal64.exe", "exe": T1, "cmd": ""},
    {"pid": 20, "name": "python.exe", "exe": "x", "cmd": "py -3.12 forexia_agent.py --instance compte2"},
    {"pid": 21, "name": "cmd.exe", "exe": "x", "cmd": 'cmd /c ""C:\\ForexiaAgent\\demarrer-agent.bat" --instance compte2"'},
    {"pid": 30, "name": "python.exe", "exe": "x", "cmd": "py forexia_agent.py --once"},
]
M = G.match_processes(A, procs)
t("agent principal : python + bat + MT5", M[0]["agentPids"] == [10] and M[0]["batPids"] == [11] and M[0]["mt5Pids"] == [12], M[0])
t("compte2 : pas confondu avec le principal, MT5 2 fermé", M[1]["agentPids"] == [20] and M[1]["batPids"] == [21] and M[1]["mt5Pids"] == [], M[1])

now = time.time()
fresh = {"seen_at": G.utc_now_iso(), "info": {"mt5": True, "connected": True, "algoTrading": True, "agent": "2.7", "equity": 100, "tradeMode": "réel"}, "positions": [{}]}
j = G.judge(M[0], fresh, now, 3600, None)
t("tout va bien", j["state"] == "ok" and j["repair"] is None and j["positions"] == 1, j)
j = G.judge(M[1], fresh, now, 3600, None)
t("MT5 fermé → rouvrir", j["state"] == "bad" and j["repair"] == "start_mt5", j)
j = G.judge(dict(M[0], agentPids=[]), fresh, now, 3600, None)
t("agent arrêté → relancer", j["repair"] == "start_agent")
j = G.judge(dict(M[0], agentPids=[]), fresh, now, 60, None)
t("juste après le démarrage du PC : on attend", j["state"] == "bad" and j["repair"] is None)
old = dict(fresh, seen_at="2020-01-01T00:00:00Z")
j = G.judge(M[0], old, now, 3600, None)
t("agent figé (plus de nouvelles) → relance", j["repair"] == "restart_agent" and "nouvelles" in j["detail"], j)
j = G.judge(M[0], dict(fresh, info=dict(fresh["info"], algoTrading=False)), now, 3600, None)
t("Algo Trading coupé → orange sans réparation", j["state"] == "warn" and j["repair"] is None and "Algo" in j["detail"])
j = G.judge(M[0], dict(fresh, info=dict(fresh["info"], connected=False)), now, 3600, None)
t("MT5 déconnecté du courtier → orange", j["state"] == "warn")
j = G.judge(M[0], dict(fresh, info={"mt5": False, "error": "MT5 n'est connecté à aucun compte"}), now, 3600, None)
t("MT5 injoignable → rouge sans réparation", j["state"] == "bad" and j["repair"] is None)
j = G.judge(M[0], dict(fresh, info=dict(fresh["info"], margin=50, marginLevel=120)), now, 3600, None)
t("marge basse → orange", j["state"] == "warn" and "Marge" in j["detail"])

h = {}
t("3 réparations par heure au plus", [G.allow_repair(h, "k", now + i, 3) for i in range(4)] == [True, True, True, False])
t("une heure après, de nouveau permis", G.allow_repair(h, "k", now + 3700, 3))

C = G.system_checks({"diskFreeGb": 2.0, "memPct": 95, "rebootPending": True}, None)
t("disque, mémoire, redémarrage en attente", [c[2] for c in C] == ["disk", "mem", "reboot"], C)
t("état global", G.overall([{"state": "ok"}], C) == "warn" and G.overall([{"state": "bad"}], []) == "bad" and G.overall([{"state": "ok"}], []) == "ok")

t("commande Telegram", G.parse_command("/relancer compte2") == ("relancer", "compte2"))
t("commande avec @bot et alias", G.parse_command("/status@ForexiaGardienBot") == ("etat", None))
t("texte libre ignoré", G.parse_command("bonjour") == (None, None) and G.parse_command("/inconnue") == (None, None))
t("durées", G.fmt_dur(300) == "5 min" and G.fmt_dur(3 * 3600 + 120) == "3 h 02" and G.fmt_dur(2 * 86400 + 3600) == "2 j 1 h")


# --- un relevé complet avec réparation, sans Windows ni réseau
class FakeCloud:
    def __init__(self):
        self.kv, self.alerts = {}, []

    def machines(self, ids):
        return {"m-1": fresh, "m-2": fresh}

    def alert(self, key, level, title, body=""):
        self.alerts.append((key, level, title))

    def get_kv(self, key):
        return self.kv.get(key)

    def put_kv(self, key, data):
        self.kv[key] = json.loads(json.dumps(data))


class FakeTg:
    on = True

    def __init__(self):
        self.sent = []

    def send(self, text, chat=None):
        self.sent.append(text)

    def updates(self):
        return []


started = []
G.list_procs = lambda: procs
G.sysinfo = lambda: {"uptimeS": 7200, "memPct": 40, "diskFreeGb": 200}
G.start_mt5 = lambda path: started.append(("mt5", path))
G.start_agent = lambda inst: started.append(("agent", inst))
G.kill = lambda pids: started.append(("kill", tuple(pids or [])))
G.start_claude = lambda bat: started.append(("claude", bat))
cl, tg = FakeCloud(), FakeTg()
g = G.Gardien({"name": "PC trading", "host_id": "pc-trading"}, cl, tg)
g.loop(once=True)
st = cl.kv.get("cluster.host.pc-trading")
t("état publié pour l'admin", st and st["state"] == "bad" and len(st["components"]) == 2, st and st["state"])
t("MT5 2 rouvert automatiquement", ("mt5", T2) in started, started)
t("réparation notée dans le journal", st["actions"] and "rouvert" in st["actions"][0]["txt"], st["actions"])
t("alerte créée", any(a[1] == "bad" for a in cl.alerts) and any("rouvert" in a[2] for a in cl.alerts), cl.alerts)
t("Telegram prévenu", any("MT5 fermé" in x for x in tg.sent) and any("🛠" in x for x in tg.sent), tg.sent)
n = len(tg.sent)
g.loop(once=True)
t("pas de message en double au relevé suivant (même état)", len([x for x in tg.sent[n:] if "MT5 fermé" in x and "🛠" not in x]) == 0, tg.sent[n:])
procs.append({"pid": 22, "name": "terminal64.exe", "exe": T2, "cmd": ""})
g.loop(once=True)
t("retour à la normale annoncé", any("de nouveau en ordre" in x for x in tg.sent), tg.sent[-3:])
t("état vert", cl.kv["cluster.host.pc-trading"]["state"] == "ok")

# commandes depuis l'admin
cl.kv["cluster.cmd.pc-trading"] = {"id": "c1", "cmd": "relancer", "arg": "compte2", "at": G.utc_now_iso()}
del started[:]
g.loop(once=True)
lc = cl.kv["cluster.host.pc-trading"]["lastCmd"]
t("commande admin exécutée", lc and lc["id"] == "c1" and lc["ok"] and ("agent", "compte2") in started and ("kill", (20, 21)) in started, (lc, started))
del started[:]
g.loop(once=True)
t("commande pas rejouée", not started, started)
cl.kv["cluster.cmd.pc-trading"] = {"id": "c2", "cmd": "redemarrer", "at": G.utc_now_iso()}
g.loop(once=True)
t("redémarrage refusé sans confirmation", cl.kv["cluster.host.pc-trading"]["lastCmd"]["ok"] is False)
cl.kv["cluster.cmd.pc-trading"] = {"id": "c3", "cmd": "relancer", "at": "2020-01-01T00:00:00Z"}
g.loop(once=True)
t("commande trop ancienne ignorée", cl.kv["cluster.host.pc-trading"]["lastCmd"]["ok"] is False and "ancienne" in cl.kv["cluster.host.pc-trading"]["lastCmd"]["msg"])
try:
    g.run_command("relancer", "compte9", "test")
    t("compte inconnu refusé", False)
except G.GardienError as e:
    t("compte inconnu refusé", "compte9" in str(e))
r = g.run_command("pause", None, "test")
t("pause : plus de réparation", g.paused and "pause" in r)
procs[:] = [p for p in procs if p["pid"] not in (20, 21)]
del started[:]
g.loop(once=True)
t("en pause, l'agent arrêté est signalé mais pas relancé", not [s for s in started if s[0] == "agent"] and cl.kv["cluster.host.pc-trading"]["state"] == "bad", started)
g.run_command("reprendre", None, "test")
g.loop(once=True)
t("reprise : agent relancé", ("agent", "compte2") in started, started)
rep = G.fmt_report(cl.kv["cluster.host.pc-trading"])
t("rapport lisible", "PC trading" in rep and "Compte 111" in rep and "mémoire 40 %" in rep, rep)
t("aide", "/redemarrer" in g.run_command("aide", None, "t"))


# --- photo locale et ordres de l'agent Claude (gardien_mcp.py)
import threading  # noqa: E402
import gardien_mcp as MCP  # noqa: E402
cl.recent_alerts = lambda n=40: [{"at": "2026-12-29T10:00:00Z", "level": "warn", "title": "Marge basse", "body": "136 %"}]
cl.activations = lambda mids: [{"machine_id": "m-1", "label": "Plan EURUSD", "magic": 7, "status": "en cours", "desired": "run", "reason": "OK", "capital": 100, "data": {"maxLossPct": 50}}]
g.extra_at = 0
g.loop(once=True)
snap, warn = MCP.snapshot()
t("photo locale écrite", snap and snap["id"] == "pc-trading" and "m-1" in snap["machines"] and warn is None, warn)
r = MCP.handle({"id": 1, "method": "tools/list"})
names = [x["name"] for x in r["tools"]]
t("outils MCP", {"etat_pc", "comptes", "plans", "alertes", "journal_agent", "journal_mt5", "relancer_agent", "redemarrer_pc"} <= set(names), names)
t("initialize", MCP.handle({"id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})["protocolVersion"] == "2025-06-18")
call = lambda n, a=None: MCP.handle({"id": 2, "method": "tools/call", "params": {"name": n, "arguments": a or {}}})["content"][0]["text"]
t("etat_pc", "PC trading" in call("etat_pc") and "Compte 111" in call("etat_pc"))
t("comptes : un compte précis", '"Compte 222' in call("comptes", {"compte": "222"}) and "Compte 111" not in call("comptes", {"compte": "222"}))
t("compte inconnu", "inconnu" in call("comptes", {"compte": "999"}))
t("plans", "Plan EURUSD" in call("plans") and "Compte 111" in call("plans"))
t("alertes", "Marge basse" in call("alertes"))
with open(os.path.join(TMP, "Forexia", "agent-compte2.log"), "w", encoding="utf-8") as f:
    f.write("ligne 1\n✖ erreur MT5\nligne 3\n")
t("journal de l'agent (filtre)", call("journal_agent", {"compte": "compte2", "filtre": "erreur"}).strip() == "✖ erreur MT5")
t("redémarrage refusé sans confirmation", "Refusé" in call("redemarrer_pc"))
stop = threading.Event()


def fake_gardien():
    while not stop.is_set():
        g.local_commands()
        time.sleep(0.2)


th = threading.Thread(target=fake_gardien)
th.start()
del started[:]
r = call("relancer_agent", {"compte": "compte2"})
t("ordre passé au gardien et exécuté", r.startswith("✔") and ("agent", "compte2") in started, r)
t("noté dans le journal du gardien", "agent Claude" in g.actions[0]["txt"], g.actions[0])
stop.set()
th.join()
with open(os.path.join(TMP, "Forexia", "gardien-cmd.json"), "w") as f:
    json.dump({"id": "z", "cmd": "claude", "at": G.utc_now_iso()}, f)
g.local_commands()
with open(os.path.join(TMP, "Forexia", "gardien-cmd-result.json")) as f:
    t("l'agent Claude ne peut pas se relancer lui-même", json.load(f)["ok"] is False)
t("agent Claude détecté", G.claude_pids([{"pid": 5, "name": "node.exe", "cmd": "node claude-code/cli.js --channels plugin:telegram@claude-plugins-official"}]) == [5])
t("agent Claude arrêté → relance", G.judge_claude([], 3600, None)["repair"] == "start_claude" and G.judge_claude([5], 3600, None)["state"] == "ok")
with open(os.path.join(TMP, "Forexia", "agent-claude.json"), "w") as f:
    json.dump({"bat": "/x/agent-trading.bat"}, f)
g.loop(once=True)
cs = [c for c in cl.kv["cluster.host.pc-trading"]["components"] if c["kind"] == "claude"]
t("agent Claude surveillé et relancé", cs and ("claude" in str(started) or any("Claude" in a["txt"] for a in g.actions)), (cs, g.actions[:2]))

print("%d réussis, %d échoués" % (ok, bad))
sys.exit(1 if bad else 0)
