#!/usr/bin/env python3
"""Tests de l'agent Forexia (bridge/forexia_agent.py) avec un faux MT5 et un faux Supabase.
Lancement : python3 tests/agent-check.py"""
import json
import os
import sys
import tempfile
import threading
import time
import types
from collections import namedtuple
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = tempfile.mkdtemp()
os.environ["FOREXIA_AGENT_CONFIG"] = os.path.join(TMP, "agent.json")
os.environ["FOREXIA_AGENT_PASSWORD"] = "secret1"

# ---------------------------------------------------------------- faux Supabase
DB = {"users": {}, "machines": {}, "trade_ops": {}, "trade_snaps": {}, "calls": [], "activations": [], "settings": {}, "plan_eas": {}}


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, status, body=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null")

    def _user(self):
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        return tok[4:] if tok.startswith("acc-") else None

    def handle_any(self, method):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        body = self._body() if method in ("POST", "PATCH") else None
        DB["calls"].append((method, u.path, q))
        if u.path.startswith("/auth/v1/"):
            what = u.path[9:]
            if what == "signup":
                if body["email"] in DB["users"]:
                    return self._send(422, {"error_code": "user_already_exists", "msg": "User already registered"})
                DB["users"][body["email"]] = body["password"]
                return self._send(200, {"access_token": "acc-" + body["email"], "refresh_token": "ref-1-" + body["email"], "expires_in": 3600, "user": {"id": "u-" + body["email"]}})
            if q.get("grant_type") == ["password"]:
                if DB["users"].get(body["email"]) != body["password"]:
                    return self._send(400, {"error_code": "invalid_credentials", "msg": "Invalid login credentials"})
                return self._send(200, {"access_token": "acc-" + body["email"], "refresh_token": "ref-1-" + body["email"], "expires_in": 3600, "user": {"id": "u-" + body["email"]}})
            if q.get("grant_type") == ["refresh_token"]:
                _, n, email = body["refresh_token"].split("-", 2)
                return self._send(200, {"access_token": "acc-" + email, "refresh_token": "ref-%d-%s" % (int(n) + 1, email), "expires_in": 3600, "user": {"id": "u-" + email}})
        user = self._user()
        if not user:
            return self._send(401, {"message": "JWT expired"})
        table = u.path.split("/")[-1]
        if table == "agent_link_machine":
            m = DB["machines"].get(body["p_machine"])
            others = [x for x in DB["machines"].values() if x["agent"] == m["agent"] and x["owner"] and x["id"] != m["id"]]
            if others and not m["owner"]:
                m["owner"] = others[0]["owner"]
                return self._send(200, True)
            return self._send(200, False)
        if table == "agent_alert":
            DB.setdefault("alerts", {}).setdefault(body["p_key"], body)
            return self._send(204)
        if table == "agent_report":
            a = next((x for x in DB["activations"] if x["id"] == body["p_id"]), None)
            if not a:
                return self._send(400, {"message": "Activation inconnue pour cet agent."})
            a.update(status=body["p_status"], reason=body["p_reason"], agent_state=body["p_state"] if body["p_state"] is not None else a["agent_state"])
            if body["p_stop"]:
                a["desired"] = "stop"
            DB["reports"] = DB.get("reports", 0) + 1
            return self._send(204)
        if table == "activations" and "activations" not in DB:
            return self._send(404, {"code": "PGRST205", "message": "Could not find the table 'public.activations' in the schema cache"})
        if table == "activations":
            mid = (q.get("machine_id") or ["eq."])[0][3:]
            return self._send(200, [json.loads(json.dumps(a)) for a in DB["activations"] if a["machine_id"] == mid and a["mode"] == "auto"])
        if table == "machine_settings":
            mid = (q.get("machine_id") or ["eq."])[0][3:]
            return self._send(200, [DB["settings"][mid]] if mid in DB["settings"] else [])
        if table == "plan_eas":
            if "plan_id" in q and q["plan_id"][0].startswith("in."):
                ids = [x.strip('"') for x in q["plan_id"][0][4:-1].split(",")]
                return self._send(200, [{"plan_id": k, "updated_at": v["updated_at"]} for k, v in DB["plan_eas"].items() if k in ids])
            pid = q["plan_id"][0][3:]
            v = DB["plan_eas"].get(pid)
            return self._send(200, [v] if v else [])
        rows = DB[table]
        if table == "machines":
            mid = (q.get("id") or ["eq."])[0][3:]
            if method == "GET":
                m = rows.get(mid)
                return self._send(200, [m] if m and m["agent"] == "u-" + user else [])
            if method == "POST":
                for r in body:
                    rows[r["id"]] = dict(r, agent="u-" + user, owner=None, info={}, positions=[])
                return self._send(201)
            if method == "PATCH":
                if "owner" in body or "agent" in body:
                    return self._send(403, {"message": "permission denied"})
                if mid in rows:
                    rows[mid].update(body)
                return self._send(204)
        if method == "POST" and table in ("trade_ops", "trade_snaps"):
            assert q.get("on_conflict"), "upsert sans on_conflict"
            for r in body:
                assert rows is not None and r["machine_id"] in DB["machines"]
                key = (r["machine_id"], r["ticket"] if table == "trade_ops" else r["at"])
                rows[key] = r
            return self._send(201)
        return self._send(404, {"message": "?"})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PATCH(self):
        self.handle_any("PATCH")


srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ["FOREXIA_SUPABASE_URL"] = "http://127.0.0.1:%d" % srv.server_address[1]

# ---------------------------------------------------------------- faux MetaTrader5
OFFSET = 2 * 3600  # serveur du courtier en UTC+2
Acc = namedtuple("Acc", "login server company currency leverage balance equity profit margin margin_free margin_level margin_mode trade_mode trade_allowed trade_expert")
Term = namedtuple("Term", "connected trade_allowed build path data_path commondata_path")
SymInfo = namedtuple("SymInfo", "name digits")
Res = namedtuple("Res", "retcode comment")
MT5_DATA, MT5_COMMON = os.path.join(TMP, "Terminal", "ABC"), os.path.join(TMP, "Terminal", "Common")
Tick = namedtuple("Tick", "time bid ask")
Pos = namedtuple("Pos", "ticket magic symbol type volume price_open price_current sl tp profit swap time comment")
Deal = namedtuple("Deal", "ticket order time time_msc type entry magic position_id volume price commission swap profit fee symbol comment")
STATE = {"up": True, "deals": [], "positions": [], "calls": []}
mt5 = types.ModuleType("MetaTrader5")
mt5.initialize = lambda path=None: STATE["up"]
mt5.shutdown = lambda: None
mt5.last_error = lambda: (-10004, "No IPC connection")
STATE["acc"] = Acc(5012345, "Broker-Live", "Broker Ltd", "EUR", 30, 10000.0, 10025.5, 25.5, 300.0, 9725.5, 3341.8, 2, 2, True, True)
mt5.account_info = lambda: STATE["acc"]
mt5.terminal_info = lambda: Term(True, True, 4410, os.path.join(TMP, "MT5"), MT5_DATA, MT5_COMMON)
mt5.symbol_info = lambda s: SymInfo(s, 5) if s in ("EURUSD", "GBPUSD") else None
mt5.symbols_get = lambda pat=None: [SymInfo("EURUSD", 5), SymInfo("GBPUSD", 5)]
mt5.symbol_select = lambda s, on=True: True
for i, k in enumerate(("TIMEFRAME_M1", "TIMEFRAME_H1", "TIMEFRAME_D1")):
    setattr(mt5, k, [1, 16385, 16408][i])
mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN = 0, 1, 2
mt5.TRADE_ACTION_DEAL, mt5.ORDER_TYPE_BUY, mt5.ORDER_TYPE_SELL, mt5.ORDER_TIME_GTC, mt5.TRADE_RETCODE_DONE = 1, 0, 1, 0, 10009
STATE["closed"] = []


def order_send(req):
    # l'agent n'a le droit que de FERMER une position existante
    assert req.get("position"), "l'agent ne doit ouvrir aucune position : %s" % req
    pos = next(p for p in STATE["positions"] if p.ticket == req["position"])
    assert req["type"] == (1 if pos.type == 0 else 0) and req["volume"] == pos.volume
    STATE["positions"] = [p for p in STATE["positions"] if p.ticket != req["position"]]
    STATE["closed"].append(req["position"])
    return Res(10009, "done")
mt5.symbol_info_tick = lambda s: Tick(int(time.time()) + OFFSET - 2, 1.1, 1.1001) if s == "EURUSD" else None
mt5.positions_get = lambda: STATE["positions"]
mt5.history_deals_get = lambda a, b: (STATE["calls"].append((a, b)), [d for d in STATE["deals"] if a <= d.time <= b])[1]
mt5.order_send = order_send
for forbidden in ("order_check", "Buy", "Sell"):
    setattr(mt5, forbidden, lambda *a, **k: (_ for _ in ()).throw(AssertionError("l'agent ne doit passer aucun ordre")))
sys.modules["MetaTrader5"] = mt5

sys.path.insert(0, os.path.join(ROOT, "bridge"))
import forexia_agent as A  # noqa: E402

fails = 0


def check(name, cond, detail=""):
    global fails
    print(("ok  " if cond else "ÉCHEC ") + name + ("" if cond else "  " + str(detail)))
    if not cond:
        fails += 1


now = int(time.time())
STATE["deals"] = [
    Deal(1, 0, now + OFFSET - 86400 * 5, (now + OFFSET - 86400 * 5) * 1000, 2, 0, 0, 0, 0, 0, 0, 0, 10000, 0, "", "Dépôt"),
    Deal(2, 11, now + OFFSET - 7200, (now + OFFSET - 7200) * 1000 + 250, 0, 0, 1001, 50, 0.1, 1.1, -0.7, 0, 0, 0, "EURUSD", "Forexia plan A"),
    Deal(3, 12, now + OFFSET - 3600, (now + OFFSET - 3600) * 1000, 1, 1, 1001, 50, 0.1, 1.102, -0.7, -0.1, 20, 0, "EURUSD", ""),
]
STATE["positions"] = [Pos(60, 1002, "GBPUSD", 1, 0.2, 1.27, 1.268, 0, 1.26, 25.5, 0, now + OFFSET - 600, "")]

# 1. configuration : création du compte de l'agent et de la machine
args = A.argparse.Namespace(login="agent-test", name="PC test", terminal=None, depuis=30)
cfg = {}
cloud = A.setup(args, cfg)
check("compte de l'agent créé", "agent-test@forexia.app" in DB["users"])
check("machine enregistrée avec un code", cfg.get("machine_id") in DB["machines"] and len(DB["machines"][cfg["machine_id"]]["pair_code"]) == 9)
saved = json.load(open(os.environ["FOREXIA_AGENT_CONFIG"]))
check("mot de passe absent du fichier local", "secret1" not in json.dumps(saved) and saved.get("refresh_token"))

# 2. un relevé
COMPILED = []


def fake_compile(exe, src, logf, inc):
    COMPILED.append(os.path.basename(src))
    code = open(src, encoding="utf-8-sig").read()
    if "ERREUR_TEST" in code:
        with open(logf, "w", encoding="utf-8") as f:
            f.write("%s(12,3) : error 256: undeclared identifier\nResult: 1 errors, 0 warnings\n" % src)
        return
    with open(src[:-4] + ".ex5", "wb") as f:
        f.write(b"ex5")


# faux pilote : lit les commandes, ouvre / ferme des graphiques, publie l'état
PILOT = {"alive": True, "charts": {}, "next": 900, "fail": False, "templates": []}
PDIR = os.path.join(MT5_DATA, "MQL5", "Files", "Forexia", "pilot")  # propre au terminal


def pilot_loop():
    while True:
        time.sleep(0.05)
        if not PILOT["alive"]:
            continue
        os.makedirs(PDIR, exist_ok=True)
        for name in sorted(os.listdir(PDIR)):
            if not (name.startswith("cmd_") and name.endswith(".txt")):
                continue
            kv = A.kv_file(os.path.join(PDIR, name))
            os.remove(os.path.join(PDIR, name))
            ok, chart, msg = True, 0, ""
            if kv["action"] == "open":
                tpl = os.path.join(MT5_DATA, "MQL5", kv["template"].lstrip("\\").replace("\\", os.sep))
                if PILOT["fail"] or not os.path.exists(tpl):
                    ok, msg = False, "ChartApplyTemplate : erreur 5019"
                else:
                    PILOT["templates"].append(A.read_text_file(tpl))
                    PILOT["next"] += 1
                    chart = PILOT["next"]
                    PILOT["charts"][str(chart)] = (kv["symbol"], kv["period"], kv["expert"])
            elif kv["action"] == "close":
                PILOT["charts"].pop(kv["chart"], None)
                chart = kv["chart"]
            with open(os.path.join(PDIR, "res_%s.txt" % kv["id"]), "w") as f:
                f.write("ok=%d\nchart=%s\nmsg=%s\n" % (ok, chart, msg))
        with open(os.path.join(PDIR, "state.tmp"), "w") as f:
            f.write("time=%d\npilot=1\n" % time.time() + "".join("chart=%s|%s|%s|%s\n" % (k, v[0], v[1], v[2]) for k, v in list(PILOT["charts"].items())))
        os.replace(os.path.join(PDIR, "state.tmp"), os.path.join(PDIR, "state.txt"))


PT = threading.Thread(target=pilot_loop, daemon=True)
PT.start()
time.sleep(0.3)
agent = A.Agent(cfg, A.Cloud(cfg), A.Reader(mt5), 30, trader=A.Trader(mt5, compiler=fake_compile))
ok = agent.cycle()
m = DB["machines"][cfg["machine_id"]]
check("relevé réussi", ok, agent.last_err)
check("décalage du serveur détecté (UTC+2)", m["info"].get("serverOffsetH") == 2, m["info"].get("serverOffsetH"))
check("état du compte envoyé", m["info"].get("login") == 5012345 and m["info"].get("marginMode") == "hedging" and m["info"].get("readOnly") is False, m["info"])
check("positions envoyées", len(m["positions"]) == 1 and m["positions"][0]["magic"] == 1002)
check("3 opérations envoyées", len(DB["trade_ops"]) == 3, DB["trade_ops"].keys())
op2 = DB["trade_ops"][(cfg["machine_id"], 2)]
expect = A.iso((now - 7200) + 0.25)
check("heure des opérations ramenée en UTC", op2["at"] == expect, (op2["at"], expect))
check("opération : magique, type, entrée", op2["magic"] == 1001 and op2["kind"] == "achat" and op2["entry"] == "in")
check("dépôt classé « solde »", DB["trade_ops"][(cfg["machine_id"], 1)]["kind"] == "solde")
check("photo du compte", len(DB["trade_snaps"]) == 1 and list(DB["trade_snaps"].values())[0]["data"]["byMagic"]["1002"]["positions"] == 1)
check("historique demandé sur la période --depuis", STATE["calls"][0][0] <= now - 30 * 86400)

# 3. deuxième relevé : rien de neuf, rien de renvoyé ; puis une nouvelle opération
before = sum(1 for c in DB["calls"] if c[1].endswith("trade_ops"))
agent.cycle()
check("pas de renvoi des opérations connues", sum(1 for c in DB["calls"] if c[1].endswith("trade_ops")) == before)
STATE["deals"].append(Deal(4, 13, now + OFFSET - 60, (now + OFFSET - 60) * 1000, 0, 0, 1001, 51, 0.1, 1.1, -0.7, 0, 0, 0, "EURUSD", ""))
agent.cycle()
check("nouvelle opération envoyée", (cfg["machine_id"], 4) in DB["trade_ops"])
check("relevés suivants : fenêtre courte", STATE["calls"][-1][0] >= now - 4 * 86400 - 10)

# 4. MT5 fermé : l'agent le signale sans planter
STATE["up"] = False
agent.reader.close()
ok = agent.cycle()
check("MT5 injoignable signalé", not ok and m["info"].get("mt5") is False and "MetaTrader" in m["info"].get("error", ""), m["info"])
STATE["up"] = True
check("reprise quand MT5 revient", agent.cycle() and m["info"].get("mt5") is True)

# alertes de marge : une seule fois par franchissement de seuil (appel de marge du courtier à 100 % par défaut)
marg = lambda: sorted(k.split(":")[1] for k in DB.get("alerts", {}) if k.startswith("margin:"))
STATE["acc"] = STATE["acc"]._replace(margin_level=136.0)
agent.cycle()
agent.cycle()
agent.cycle()
check("marge 136 % : une seule alerte « bas » (pas toutes les heures)", marg() == ["warn"], marg())
STATE["acc"] = STATE["acc"]._replace(margin_level=115.0)
agent.cycle()
check("marge 115 % : alerte « critique »", marg() == ["bad", "warn"], marg())
STATE["acc"] = STATE["acc"]._replace(margin_level=125.0)
agent.cycle()
check("125 % : reste critique (pas de rafale autour du seuil)", marg() == ["bad", "warn"], marg())
STATE["acc"] = STATE["acc"]._replace(margin_level=400.0)
agent.cycle()
check("retour à 400 % : une alerte « revenu à la normale »", marg() == ["bad", "ok", "warn"], marg())
STATE["acc"] = STATE["acc"]._replace(margin_level=3341.8)

# 5. redémarrage de l'agent : le jeton est renouvelé et sauvegardé
cfg2 = A.load_config()
c2 = A.Cloud(cfg2)
c2.token()
check("jeton renouvelé et sauvegardé", A.load_config()["refresh_token"] != saved["refresh_token"])

# 6. relance de --setup : même machine, pas de doublon
A.setup(args, cfg2)
check("--setup relancé : pas de nouvelle machine", len(DB["machines"]) == 1)


# ======================================================================== étape 2 : lancement des plans
print("\n--- étape 2 ---")
MID = cfg["machine_id"]
EA_CODE = "// EA de test\ninput ENUM_TIMEFRAMES InpTimeframe = PERIOD_D1;\n"
DB["plan_eas"]["fx1"] = {"plan_id": "fx1", "updated_at": "2026-11-29T10:00:00Z",
                         "ea": {"fileName": "Forexia_Test.mq5", "code": EA_CODE, "hash": "abcd1234ef", "pair": "EUR/USD", "timeframe": "PERIOD_D1"}}
STATE["acc"] = STATE["acc"]._replace(trade_mode=0)  # compte démo
mk = lambda **k: dict({"id": "a%d" % (len(DB["activations"]) + 1), "machine_id": MID, "mode": "auto", "plan_id": "fx1", "label": "Plan test", "capital": 100,
                       "desired": "run", "status": "attente", "reason": None, "agent_state": {}, "data": {"maxLossPct": 40}, "approved_at": None, "close_at": None,
                       "started_at": "2026-11-29T10:00:00Z"}, **k)
act = mk(magic=5001)
DB["activations"].append(act)


def run():
    ok = agent.cycle()
    return ok


run()
pdir_ok = os.path.exists(os.path.join(MT5_DATA, "MQL5", "Experts", "Forexia", "ForexiaPilote.ex5"))
check("pilote compilé dans Experts\\Forexia", pdir_ok and "ForexiaPilote.mq5" in COMPILED, COMPILED)
check("plan lancé : en cours", act["status"] == "en cours", (act["status"], act["reason"]))
check("EA du plan compilé (FxPlan_<hash>)", "FxPlan_abcd1234.mq5" in COMPILED, COMPILED)
chart = str(act["agent_state"].get("chart"))
check("graphique ouvert par le pilote", PILOT["charts"].get(chart, (0, 0, 0))[2] == "FxPlan_abcd1234" and PILOT["charts"][chart][0] == "EURUSD", PILOT["charts"])
tpl = PILOT["templates"][-1]
check("modèle : numéro magique, capital, perte max, compte réel refusé",
      all(x in tpl for x in ("InpMagic=5001", "InpPlanCapital=100.0", "InpPlanMaxLossPct=40.0", "InpAllowRealAccount=false", "path=Experts\\Forexia\\FxPlan_abcd1234.ex5")), tpl)
check("modèle en UTF-16 avec BOM", open(os.path.join(MT5_DATA, "MQL5", "Files", "Forexia", "tpl", "forexia_plan_5001.tpl"), "rb").read(2) == b"\xff\xfe")
check("pilote signalé en ligne", DB["machines"][MID]["info"].get("pilot") is True)
n = len(COMPILED)
reports = DB.get("reports", 0)
run()
check("relevé suivant : rien à refaire (pas de recompilation)", len(COMPILED) == n and act["status"] == "en cours")

# état écrit par l'EA (dossier commun)
SDIR = os.path.join(MT5_COMMON, "Files", "Forexia", "agent")  # EA d'avant la 2.1 : dossier commun (repli)
os.makedirs(SDIR, exist_ok=True)
with open(os.path.join(SDIR, "ea_5001.txt"), "w") as f:
    f.write("time=1\nmagic=5001\nequity=104.20\ntradeAllowed=0\nhalted=0\nsymbol=EURUSD\n")
run()
check("EA sans autorisation de trader signalé", "autorisation de trader" in (act["reason"] or "") and act["agent_state"]["ea"]["equity"] == "104.20", act)

check("alerte « plan lancé »", any(k.startswith("plan:a1:start") for k in DB.get("alerts", {})), list(DB.get("alerts", {})))
with open(os.path.join(SDIR, "ea_5001.txt"), "w") as f:
    f.write("time=1\nmagic=5001\nequity=104.20\ntradeAllowed=1\nhalted=0\nlotsSkipped=2\n")
run()
run()
check("alerte « ordre trop petit » (une seule fois)", sum(1 for k in DB["alerts"] if k.startswith("plan:a1:lots")) == 1, list(DB["alerts"]))
DB["plan_eas"]["fx1"]["ea"] = dict(DB["plan_eas"]["fx1"]["ea"], hash="ffff0000aa")
DB["plan_eas"]["fx1"]["updated_at"] = "2026-11-29T11:00:00Z"
run()
check("alerte « nouvelle version de l'EA »", "plan:a1:newea:ffff0000aa" in DB["alerts"], list(DB["alerts"]))

# pause, reprise
act["desired"] = "pause"
run()
check("pause : graphique fermé", act["status"] == "pause" and chart not in PILOT["charts"], (act["status"], PILOT["charts"]))
act["desired"] = "run"
run()
chart = str(act["agent_state"].get("chart"))
check("reprise : relancé", act["status"] == "en cours" and chart in PILOT["charts"])

# graphique fermé à la main : relancé
PILOT["charts"].pop(chart)
time.sleep(0.2)
run()
check("EA disparu : relancé", act["status"] == "en cours" and str(act["agent_state"].get("chart")) in PILOT["charts"] and str(act["agent_state"].get("chart")) != chart)

# MT5 redémarré : il rouvre le graphique de l'EA sous un autre numéro → repris, pas de second EA
c1 = str(act["agent_state"].get("chart"))
v = PILOT["charts"].pop(c1)
PILOT["next"] += 1
c2 = str(PILOT["next"])
PILOT["charts"][c2] = v
nb = len(PILOT["charts"])
time.sleep(0.2)
run()
check("MT5 redémarré : EA repris sur son nouveau graphique, pas relancé", str(act["agent_state"].get("chart")) == c2 and len(PILOT["charts"]) == nb and act["status"] == "en cours",
      (act["agent_state"].get("chart"), PILOT["charts"]))
# le même EA sur un second graphique (commande exécutée deux fois) → doublon fermé
PILOT["next"] += 1
dup = str(PILOT["next"])
PILOT["charts"][dup] = v
time.sleep(0.2)
run()
time.sleep(0.2)
check("EA en double : doublon fermé, alerte", dup not in PILOT["charts"] and c2 in PILOT["charts"] and any(k.startswith("plan:a1:dup") for k in DB.get("alerts", {})), (PILOT["charts"], list(DB.get("alerts", {}))))

# lancements ratés : erreur avec la raison, nouvel essai, Pause/Reprendre remet à zéro
act["desired"] = "pause"; run(); act["desired"] = "run"
PILOT["fail"] = True
PILOT["charts"].pop(str(act["agent_state"].get("chart")), None)
for _ in range(4):
    act["agent_state"].pop("errorAt", None)
    run()
check("lancement raté : erreur du pilote, pas « arrêté 3 fois »", act["status"] == "erreur" and "pilote" in act["reason"] and not act["agent_state"].get("starts"), act["reason"])
PILOT["fail"] = False
act["desired"] = "pause"; run(); act["desired"] = "run"; run()
check("Pause puis Reprendre : relancé tout de suite", act["status"] == "en cours", (act["status"], act["reason"]))

# pas de pause après le premier trade
STATE["positions"] = STATE["positions"] + [Pos(61, 5001, "EURUSD", 0, 0.03, 1.1, 1.101, 0, 0, 1.0, 0, now, "")]
run()
c0 = str(act["agent_state"].get("chart"))
act["desired"] = "pause"
run()
check("pause refusée après le premier trade : le plan continue", act["status"] == "en cours" and c0 in PILOT["charts"] and "Pause refusée" in (act["reason"] or ""), (act["status"], act["reason"]))
act["desired"] = "run"
STATE["positions"] = [p for p in STATE["positions"] if p.ticket != 61]
run()

# fermer les positions du plan (bouton)
STATE["positions"] = STATE["positions"] + [Pos(71, 5001, "EURUSD", 0, 0.03, 1.1, 1.101, 0, 0, 3.0, 0, now, ""), Pos(72, 1002, "GBPUSD", 1, 0.1, 1.27, 1.268, 0, 0, 2, 0, now, "")]
act["close_at"] = "2026-11-29T12:00:00Z"
run()
check("fermer les positions : seulement celles du plan", STATE["closed"] == [71] and any(p.ticket == 72 for p in STATE["positions"]), STATE["closed"])
run()
check("fermeture faite une seule fois", STATE["closed"] == [71])

# conditions
act2 = mk(magic=5002, capital=20000, label="Trop gros")
DB["activations"].append(act2)
run()
check("capital insuffisant : en attente", act2["status"] == "attente" and "Capital insuffisant" in act2["reason"], act2["reason"])
act3 = mk(magic=5003, plan_id="fx_absent", label="Sans EA")
DB["activations"].append(act3)
run()
check("EA absent : en attente", act3["status"] == "attente" and "republiez" in act3["reason"], act3["reason"])
act3["desired"] = "stop"
act2["desired"] = "stop"

STATE["acc"] = STATE["acc"]._replace(trade_mode=2)  # compte réel
act4 = mk(magic=5004, label="Réel")
DB["activations"].append(act4)
run()
check("compte réel non autorisé : en attente", act4["status"] == "attente" and "Compte réel" in act4["reason"], act4["reason"])
check("plan déjà lancé : continue", act["status"] == "en cours")
DB["settings"][MID] = {"machine_id": MID, "allow_real": True, "manual_validation": True, "halt": False}
run()
check("validation manuelle : à valider", act4["status"] == "à valider", act4["status"])
act4["approved_at"] = "2026-11-29T12:00:00Z"
run()
check("validé + réel autorisé : en cours", act4["status"] == "en cours" and "InpAllowRealAccount=true" in PILOT["templates"][-1], (act4["status"], act4["reason"]))

# arrêt d'urgence : les nouveaux plans attendent
DB["settings"][MID]["halt"] = True
act5 = mk(magic=5005, label="Après urgence", approved_at="x")
DB["activations"].append(act5)
run()
check("arrêt d'urgence : pas de lancement", act5["status"] == "attente" and "urgence" in act5["reason"], act5["reason"])
DB["settings"][MID]["halt"] = False
act5["desired"] = "stop"

# mise à jour demandée depuis l'admin (hors Windows : signalée, une seule fois)
import datetime as dt
req = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
DB["settings"][MID]["update_request"] = req
run()
run()
check("mise à jour demandée : traitée une fois", agent.cfg.get("updateDone") == req and sum(1 for k in DB.get("alerts", {}) if k.startswith("update:")) == 1, (agent.cfg.get("updateDone"), list(DB.get("alerts", {}))))
DB["settings"][MID]["update_request"] = "2020-01-01T00:00:00.000Z"
run()
check("demande de mise à jour trop ancienne : ignorée", agent.cfg.get("updateDone") == "2020-01-01T00:00:00.000Z" and sum(1 for k in DB.get("alerts", {}) if k.startswith("update:")) == 1)

# perte maximale atteinte (l'EA s'est arrêté seul)
SDIR = os.path.join(MT5_DATA, "MQL5", "Files", "Forexia", "agent")  # EA 2.1 : dossier du terminal
os.makedirs(SDIR, exist_ok=True)
with open(os.path.join(SDIR, "ea_5004.txt"), "w") as f:
    f.write("halted=1\nequity=58\ntradeAllowed=1\n")
PILOT["charts"][str(act4["agent_state"]["chart"])] = ("EURUSD", "16408", "")  # l'EA a quitté le graphique
time.sleep(0.2)
run()
check("alerte « perte maximale » (critique)", any(k.startswith("plan:a4:stop") and v["p_level"] == "bad" for k, v in DB["alerts"].items()), list(DB["alerts"]))
check("perte max : arrêté et plus relancé", act4["status"] == "arrêté" and act4["desired"] == "stop" and "Perte maximale" in act4["reason"], (act4["status"], act4["desired"], act4["reason"]))

# arrêt d'un plan : graphique fermé + positions fermées
STATE["positions"] = STATE["positions"] + [Pos(81, 5001, "EURUSD", 1, 0.02, 1.1, 1.099, 0, 0, 1.0, 0, now, "")]
c1 = str(act["agent_state"]["chart"])
act["desired"] = "stop"
run()
check("arrêt : graphique et positions fermés", act["status"] == "arrêté" and c1 not in PILOT["charts"] and 81 in STATE["closed"] and any(p.ticket == 72 for p in STATE["positions"]), (act["status"], act["reason"]))

# graphique orphelin (activation supprimée) : fermé s'il a été ouvert par CET agent, jamais sinon
PILOT["charts"]["999"] = ("EURUSD", "16408", "FxPlan_deadbeef")
PILOT["charts"]["998"] = ("EURUSD", "16408", "FxPlan_autreagent")
agent.cfg.setdefault("opened", []).append("999")
time.sleep(0.2)
run()
check("graphique d'un plan supprimé (ouvert par cet agent) : fermé", "999" not in PILOT["charts"])
check("graphique FxPlan d'un autre agent : jamais fermé", "998" in PILOT["charts"])
PILOT["charts"].pop("998")

# erreur de compilation
DB["plan_eas"]["fx2"] = {"plan_id": "fx2", "updated_at": "t", "ea": {"code": "ERREUR_TEST", "hash": "badbad00", "pair": "EUR/USD", "timeframe": "PERIOD_H1"}}
act6 = mk(magic=5006, plan_id="fx2", label="Ne compile pas", approved_at="x")
DB["activations"].append(act6)
run()
check("alerte « plan en erreur »", any(k.startswith("plan:a6:err") for k in DB["alerts"]))
check("EA qui ne compile pas : erreur avec la ligne fautive", act6["status"] == "erreur" and "undeclared identifier" in act6["reason"], act6["reason"])
n = len(COMPILED)
run()
check("pas de nouvel essai avant 5 minutes", len(COMPILED) == n)
act6["desired"] = "stop"

# plan lié à un compte : MT5 passé sur un autre compte
act8 = mk(magic=5008, label="Lié au compte", approved_at="x", data={"maxLossPct": 30, "account": {"login": 5012345, "server": "Broker-Live"}})
DB["activations"].append(act8)
run()
c8 = str(act8["agent_state"].get("chart"))
check("plan lié au compte : lancé sur ce compte", act8["status"] == "en cours" and act8["agent_state"]["account"]["login"] == 5012345, (act8["status"], act8["reason"]))
STATE["acc"] = STATE["acc"]._replace(login=777)
STATE["positions"] = STATE["positions"] + [Pos(91, 5008, "EURUSD", 0, 0.01, 1.1, 1.1, 0, 0, 0.5, 0, now, "")]
act8["desired"] = "stop"
ok = run()
mi = DB["machines"][MID]["info"]
check("agent connecté au MT5 d'un autre compte : il ne fait plus rien (ni plan, ni graphique, ni position) et le signale",
      not ok and mi.get("wrongAccount") and c8 in PILOT["charts"] and 91 not in STATE["closed"] and any(k.startswith("wrongacc:777") for k in DB["alerts"]), (ok, mi.get("error")))
STATE["acc"] = STATE["acc"]._replace(login=5012345)
run()
check("retour sur le bon compte : arrêt terminé", act8["status"] == "arrêté" and 91 in STATE["closed"], (act8["status"], act8["reason"]))
os.makedirs(SDIR, exist_ok=True)

# pilote absent
PILOT["alive"] = False
os.remove(os.path.join(PDIR, "state.txt"))
act7 = mk(magic=5007, label="Sans pilote", approved_at="x")
DB["activations"].append(act7)
run()
check("pilote absent : en attente", act7["status"] == "attente" and "Pilote absent" in act7["reason"] and DB["machines"][MID]["info"]["pilot"] is False, act7["reason"])
PILOT["alive"] = True
time.sleep(0.2)
run()
check("pilote revenu : lancé", act7["status"] == "en cours", (act7["status"], act7["reason"]))

# tables de l'étape 2 absentes : le suivi du compte continue
saved = DB.pop("activations")
DB["machines"][MID]["seen_at"] = None
ok = run()
check("tables de l'étape 2 absentes : suivi du compte maintenu, erreur signalée", ok and DB["machines"][MID]["seen_at"] and "schema.sql" in DB["machines"][MID]["info"].get("plansError", "") and DB["machines"][MID]["info"].get("pilotBuilt") is not False, DB["machines"][MID]["info"].get("plansError"))
DB["activations"] = saved
# ======================================================================== 2.5 : ajout simplifié d'un compte
print("\n--- ajout d'un compte ---")
check("alerte envoyée avec la machine", all(v.get("p_machine") == MID for v in DB["alerts"].values()), [v.get("p_machine") for v in DB["alerts"].values()][:3])
APP = os.path.join(TMP, "appdata")
os.environ["APPDATA"] = APP
PF = os.path.join(TMP, "pf")
os.environ["ProgramFiles"] = PF
os.environ.pop("ProgramFiles(x86)", None)
os.environ["SystemDrive"] = os.path.join(TMP, "sysdrive")
for d in ("MetaTrader 5", "MetaTrader 5-2", "FxPro - MetaTrader 5"):
    os.makedirs(os.path.join(PF, d), exist_ok=True)
    open(os.path.join(PF, d, "terminal64.exe"), "w").close()
os.makedirs(os.path.join(APP, "MetaQuotes", "Terminal", "ABC123"), exist_ok=True)
with open(os.path.join(APP, "MetaQuotes", "Terminal", "ABC123", "origin.txt"), "w", encoding="utf-16") as f:
    f.write(os.path.join(PF, "MetaTrader 5"))
terms = A.find_terminals()
check("MT5 installés détectés (sans doublon)", [os.path.basename(os.path.dirname(t)) for t in terms] == ["FxPro - MetaTrader 5", "MetaTrader 5", "MetaTrader 5-2"], terms)
os.makedirs(os.path.join(APP, "Forexia"), exist_ok=True)
for fn, c in (("agent.json", {"login": "agent-forexia-trading", "terminal": terms[1]}), ("agent-compte2.json", {"login": "agent-forexia-trading", "terminal": terms[2]}), ("agent.log", {})):
    with open(os.path.join(APP, "Forexia", fn), "w") as f:
        json.dump(c, f)
cf = A.agent_configs()
check("configurations d'agents du PC retrouvées", sorted(cf) == ["", "compte2"] and A.known_login() == "agent-forexia-trading", sorted(cf))
ini = A.pilot_startup_ini(os.path.join(TMP, "dataX"), "EURUSD.r")
txt = open(ini, "rb").read()
check("fichier de démarrage du Pilote (UTF-16, Expert Forexia\\ForexiaPilote, trading algo)", txt.startswith(b"\xff\xfe") and all(x in txt.decode("utf-16") for x in ("Expert=Forexia\\ForexiaPilote", "Symbol=EURUSD.r", "AllowLiveTrading=1")), txt.decode("utf-16", "replace"))
# setup d'un nouvel exemplaire : même compte d'agent, rattaché sans code
A.INSTANCE = "fxpro"
os.environ.pop("FOREXIA_AGENT_CONFIG", None)
DB["users"]["agent-forexia-trading@forexia.app"] = "pw-agent"
cfg_a = {}
A.setup(A.argparse.Namespace(login="agent-forexia-trading", name=None, terminal=terms[0], depuis=None, portable=False), cfg_a, password="pw-agent")
cfg_b = {}
A.INSTANCE = "fxpro2"
A.setup(A.argparse.Namespace(login="agent-forexia-trading", name=None, terminal=terms[0], depuis=None, portable=False), cfg_b, password="pw-agent")
ma, mb = DB["machines"][cfg_a["machine_id"]], DB["machines"][cfg_b["machine_id"]]
check("1re machine de cet agent : en attente d'appairage (code)", ma["owner"] is None)
ma["owner"] = "u-proprio"
cfg_c = {}
A.INSTANCE = "fxpro3"
A.setup(A.argparse.Namespace(login="agent-forexia-trading", name=None, terminal=terms[0], depuis=None, portable=False), cfg_c, password="pw-agent")
check("machine suivante du même agent : rattachée automatiquement, sans code", DB["machines"][cfg_c["machine_id"]]["owner"] == "u-proprio")
check("configuration propre à l'exemplaire", os.path.exists(os.path.join(APP, "Forexia", "agent-fxpro3.json")) and "fxpro3" in DB["machines"][cfg_c["machine_id"]]["name"])
A.INSTANCE = ""

print("\n%s" % ("Tous les tests de l'agent passent." if not fails else "%d échec(s)." % fails))
srv.shutdown()
sys.exit(1 if fails else 0)
