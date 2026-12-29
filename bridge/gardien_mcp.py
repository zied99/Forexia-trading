#!/usr/bin/env python3
"""Forexia : outils de l'agent Claude du PC de trading (serveur MCP, stdio).

L'agent Claude (agent-trading.bat) s'en sert pour répondre sur Telegram : état du PC et des comptes, plans, alertes,
journaux des agents, de MT5 et des EA, et quelques actions sans risque passées au gardien (qui les exécute, les note
dans son journal et respecte ses limites). Aucune action de trading : ni ordre, ni fermeture, ni arrêt de plan.

Lecture : photo locale écrite par le gardien toutes les 30 s (%APPDATA%\\Forexia\\gardien-etat.json) et fichiers
journaux du PC. Pas de compte ni de mot de passe ici. Si le gardien ne tourne pas, l'outil le dit et propose de le relancer.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import forexia_gardien as G  # noqa: E402

VERSION = "1.0"


def fdir():
    return os.path.dirname(G.cfg_path())


def snapshot():
    p = os.path.join(fdir(), "gardien-etat.json")
    try:
        with open(p, "r", encoding="utf-8") as f:
            s = json.load(f)
    except (OSError, ValueError):
        return None, "Le gardien n'a encore rien écrit (%s). Est-il installé et lancé ? Outil relancer_gardien." % p
    age = time.time() - (G.parse_iso(s.get("at")) or 0)
    s["photoAgeS"] = int(age)
    warn = None
    if age > 120:
        warn = "Attention : la photo du gardien date de %s. Le gardien est peut-être arrêté (outil relancer_gardien)." % G.fmt_dur(age)
    return s, warn


def find_account(s, compte):
    """Composant (agent MT5) désigné par 'compte' : numéro de compte, nom d'instance, 'principal', ou vide si un seul."""
    comps = [c for c in (s or {}).get("components") or [] if c.get("kind") == "agent"]
    if not compte:
        if len(comps) == 1:
            return comps[0]
        raise ValueError("Précisez le compte : " + ", ".join(label(c) for c in comps))
    k = str(compte).strip().lower().replace("compte ", "")
    for c in comps:
        if k in (c.get("instance", "").lower(), str(c.get("name", "")).lower().replace("compte ", "")) or (k == "principal" and not c.get("instance")):
            return c
    raise ValueError("Compte « %s » inconnu. Comptes : %s" % (compte, ", ".join(label(c) for c in comps) or "aucun"))


def label(c):
    return "%s (%s)" % (c.get("name"), c.get("instance") or "principal")


def tail(path, n=80, enc=None, grep=None):
    if not path or not os.path.exists(path):
        return None
    with open(path, "rb") as f:
        f.seek(0, 2)
        size = f.tell()
        f.seek(max(0, size - 400_000))
        raw = f.read()
    if enc is None:
        enc = "utf-16-le" if raw[:2] == b"\xff\xfe" or raw[1:2] == b"\x00" else "utf-8"
    text = raw.decode(enc, "replace").replace("\ufeff", "")
    lines = [l for l in text.splitlines() if l.strip()]
    if grep:
        rx = re.compile(grep, re.I)
        lines = [l for l in lines if rx.search(l)]
    return "\n".join(lines[-n:])


def agent_cfg(instance):
    for a in G.agent_configs():
        if a["instance"] == instance:
            return a
    return {}


def mt5_data_dirs(terminal):
    """Dossiers de données d'un MT5 (journaux) : mode portable = dossier d'installation, sinon %APPDATA%\\MetaQuotes\\Terminal\\<id>."""
    out = []
    if terminal:
        inst = os.path.dirname(terminal)
        if os.path.isdir(os.path.join(inst, "logs")):
            out.append(inst)
        for origin in glob.glob(os.path.join(G.appdata(), "MetaQuotes", "Terminal", "*", "origin.txt")):
            try:
                with open(origin, "rb") as f:
                    raw = f.read()
                txt = raw.decode("utf-16-le" if raw[:2] == b"\xff\xfe" else "utf-8", "replace").replace("\ufeff", "").strip()
            except OSError:
                continue
            if os.path.normcase(os.path.normpath(txt)) == os.path.normcase(os.path.normpath(inst)):
                out.append(os.path.dirname(origin))
    return out


def order(cmd, arg=None, wait=45):
    """Passe un ordre au gardien (fichier local) et attend son résultat."""
    d = fdir()
    oid = uuid.uuid4().hex[:10]
    res_p = os.path.join(d, "gardien-cmd-result.json")
    with open(os.path.join(d, "gardien-cmd.json.tmp"), "w", encoding="utf-8") as f:
        json.dump({"id": oid, "cmd": cmd, "arg": arg, "at": G.utc_now_iso()}, f)
    os.replace(os.path.join(d, "gardien-cmd.json.tmp"), os.path.join(d, "gardien-cmd.json"))
    end = time.time() + wait
    while time.time() < end:
        time.sleep(1)
        try:
            with open(res_p, "r", encoding="utf-8") as f:
                r = json.load(f)
            if r.get("id") == oid:
                return ("✔ " if r.get("ok") else "✖ ") + str(r.get("msg"))
        except (OSError, ValueError):
            pass
    return "✖ Le gardien n'a pas répondu en %d s : il est peut-être arrêté (outil relancer_gardien), l'ordre sera ignoré à son retour s'il a plus de 5 minutes." % wait


# ---------------------------------------------------------------- outils
def t_etat(a):
    s, warn = snapshot()
    if not s:
        return warn
    out = G.fmt_report(s)
    acts = s.get("actions") or []
    if acts:
        out += "\n\nDernières actions du gardien :\n" + "\n".join("- %s %s%s" % (x["at"][:16].replace("T", " "), x["txt"], "" if x.get("ok") else " (échec)") for x in acts[:8])
    out += "\n\n(Heures en UTC. Photo du gardien d'il y a %d s.)" % s["photoAgeS"]
    if a.get("details"):
        out += "\n\nDétail brut :\n" + json.dumps({k: s.get(k) for k in ("system", "components", "checks", "rules", "paused", "version")}, ensure_ascii=False, indent=1)
    return (warn + "\n\n" if warn else "") + out


def t_comptes(a):
    s, warn = snapshot()
    if not s:
        return warn
    rows = []
    for c in [c for c in s.get("components") or [] if c.get("kind") == "agent"]:
        if a.get("compte"):
            try:
                if find_account(s, a["compte"]) is not c:
                    continue
            except ValueError as e:
                return str(e)
        m = (s.get("machines") or {}).get(c.get("machineId")) or {}
        i = m.get("info") or {}
        keep = ("login", "server", "company", "tradeMode", "currency", "leverage", "balance", "equity", "profit", "margin", "marginFree",
                "marginLevel", "marginCall", "marginStopOut", "marginMode", "connected", "algoTrading", "accountTradeAllowed",
                "accountExpertAllowed", "agent", "terminalBuild", "error", "plansError", "wrongAccount")
        rows.append({"compte": label(c), "etat": c.get("state"), "detail": c.get("detail"), "vuIlYa_s": c.get("ageS"),
                     "info": {k: i.get(k) for k in keep if i.get(k) is not None}, "positions": m.get("positions") or []})
    return (warn + "\n\n" if warn else "") + json.dumps(rows, ensure_ascii=False, indent=1)


def t_plans(a):
    s, warn = snapshot()
    if not s:
        return warn
    P = s.get("plans")
    if P is None:
        return "Plans pas encore lus par le gardien (%s)." % (s.get("cloudError") or "attendre 1 à 3 minutes")
    names = {c.get("machineId"): label(c) for c in s.get("components") or [] if c.get("machineId")}
    out = []
    for p in P:
        d = p.get("data") or {}
        out.append({"compte": names.get(p.get("machine_id"), p.get("machine_id")), "plan": p.get("label") or p.get("plan_id"), "magic": p.get("magic"),
                    "statut": p.get("status"), "voulu": p.get("desired"), "raison": p.get("reason"), "capital": p.get("capital"), "mode": p.get("mode"),
                    "majLe": p.get("updated_at"), "maxLossPct": d.get("maxLossPct"), "demandeArret": d.get("stopRequest")})
    return (warn + "\n\n" if warn else "") + json.dumps(out, ensure_ascii=False, indent=1) + "\n(lu dans la base à %s UTC)" % s.get("cloudAt")


def t_alertes(a):
    s, warn = snapshot()
    if not s:
        return warn
    L = s.get("alerts")
    if L is None:
        return "Alertes pas encore lues par le gardien (%s)." % (s.get("cloudError") or "attendre 1 à 3 minutes")
    n = int(a.get("nombre") or 15)
    return "\n".join("%s [%s] %s — %s" % (x.get("at", "")[:16].replace("T", " "), x.get("level"), x.get("title"), (x.get("body") or "")[:300]) for x in L[:n]) or "Aucune alerte."


def t_journal_agent(a):
    s, _ = snapshot()
    try:
        inst = find_account(s, a.get("compte"))["instance"] if s else (a.get("compte") or "")
    except ValueError as e:
        return str(e)
    p = os.path.join(fdir(), "agent-%s.log" % inst if inst else "agent.log")
    r = tail(p, int(a.get("lignes") or 80), "utf-8", a.get("filtre"))
    return r if r is not None else "Journal introuvable : %s" % p


def t_journal_mt5(a):
    s, _ = snapshot()
    try:
        inst = find_account(s, a.get("compte"))["instance"] if s else (a.get("compte") or "")
    except ValueError as e:
        return str(e)
    term = agent_cfg(inst).get("terminal")
    dirs = mt5_data_dirs(term)
    if not dirs:
        return "Dossier de données MT5 introuvable pour %s (terminal : %s)." % (inst or "principal", term or "non indiqué dans la configuration de l'agent")
    day = (a.get("jour") or time.strftime("%Y%m%d")).replace("-", "")
    sub = os.path.join("MQL5", "Logs") if a.get("type") == "experts" else "logs"
    out = []
    for d in dirs:
        p = os.path.join(d, sub, day + ".log")
        r = tail(p, int(a.get("lignes") or 80), None, a.get("filtre"))
        out.append("== %s ==\n%s" % (p, r if r is not None else "(pas de journal ce jour-là)"))
    return "\n\n".join(out)


def t_journal_gardien(a):
    r = tail(os.path.join(fdir(), "gardien.log"), int(a.get("lignes") or 60), "utf-8", a.get("filtre"))
    return r if r is not None else "Journal du gardien introuvable."


def t_relancer_agent(a):
    return order("relancer", a.get("compte") or None)


def t_rouvrir_mt5(a):
    return order("mt5", a.get("compte") or None)


def t_maj_agents(a):
    return order("maj")


def t_reparations(a):
    return order("pause" if a.get("pause") else "reprendre")


def t_redemarrer(a):
    if a.get("confirmation") != "oui":
        return "Refusé : redémarrer le PC exige confirmation = \"oui\", à n'envoyer qu'après le go explicite de l'utilisateur dans la conversation."
    return order("redemarrer", "oui")


def t_relancer_gardien(a):
    if os.name != "nt":
        return "Seulement sous Windows."
    r = subprocess.run(["schtasks", "/Run", "/TN", G.TASK_NAME], capture_output=True, text=True)
    return "Gardien relancé (tâche planifiée)." if r.returncode == 0 else "Impossible : " + (r.stderr or r.stdout).strip()


S_COMPTE = {"compte": {"type": "string", "description": "numéro du compte MT5, nom d'instance (ex. compte2) ou « principal » ; vide s'il n'y a qu'un compte"}}
TOOLS = [
    ("etat_pc", "État du PC de trading en un coup d'œil : PC (mémoire, disque, démarrage, mise à jour Windows), chaque compte MT5 (agent, MT5, connexion courtier, Algo Trading, marge), agent Claude, dernières actions du gardien.",
     {"details": {"type": "boolean", "description": "ajouter le détail brut"}}, t_etat),
    ("comptes", "Comptes MT5 de ce PC : solde, valeur, marge, niveau de marge, levier, positions ouvertes (symbole, sens, volume, prix, stop, objectif, profit, numéro magique).", S_COMPTE, t_comptes),
    ("plans", "Plans (EA) attribués aux comptes de ce PC : statut, raison donnée par l'agent, capital, numéro magique, demande d'arrêt.", {}, t_plans),
    ("alertes", "Dernières alertes Forexia (agents, gardien, suiveur, demandes clients).", {"nombre": {"type": "integer", "description": "15 par défaut"}}, t_alertes),
    ("journal_agent", "Journal de l'agent Forexia d'un compte (relevés, lancement des plans, erreurs).",
     dict(S_COMPTE, lignes={"type": "integer"}, filtre={"type": "string", "description": "expression à chercher (ex. erreur|✖|plan)"}), t_journal_agent),
    ("journal_mt5", "Journaux de MT5 d'un compte : terminal (connexion, ordres) ou experts (messages des EA, Print). Un fichier par jour.",
     dict(S_COMPTE, type={"type": "string", "enum": ["terminal", "experts"]}, jour={"type": "string", "description": "AAAAMMJJ, aujourd'hui par défaut"},
          lignes={"type": "integer"}, filtre={"type": "string"}), t_journal_mt5),
    ("journal_gardien", "Journal du gardien (réparations, erreurs, commandes reçues).", {"lignes": {"type": "integer"}, "filtre": {"type": "string"}}, t_journal_gardien),
    ("relancer_agent", "Relancer l'agent Forexia d'un compte (ou tous si vide). Sans risque : les positions restent chez le courtier.", S_COMPTE, t_relancer_agent),
    ("rouvrir_mt5", "Rouvrir le MT5 d'un compte s'il est fermé.", S_COMPTE, t_rouvrir_mt5),
    ("maj_agents", "Mettre à jour les agents Forexia (et le gardien) depuis GitHub puis les relancer.", {}, t_maj_agents),
    ("reparations_auto", "Suspendre (pause = true) ou reprendre (pause = false) les réparations automatiques du gardien.", {"pause": {"type": "boolean"}}, t_reparations),
    ("redemarrer_pc", "Redémarrer le PC dans 60 s. UNIQUEMENT après le go explicite de l'utilisateur : confirmation = \"oui\".", {"confirmation": {"type": "string"}}, t_redemarrer),
    ("relancer_gardien", "Relancer le gardien s'il ne donne plus de photo.", {}, t_relancer_gardien),
]


def handle(msg):
    mid, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}
    if method == "initialize":
        return {"protocolVersion": params.get("protocolVersion") or "2025-06-18", "capabilities": {"tools": {}},
                "serverInfo": {"name": "forexia-gardien", "version": VERSION}}
    if method == "tools/list":
        return {"tools": [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p}} for n, d, p, _f in TOOLS]}
    if method == "tools/call":
        name, args = params.get("name"), params.get("arguments") or {}
        fn = next((f for n, _d, _p, f in TOOLS if n == name), None)
        if not fn:
            return {"content": [{"type": "text", "text": "Outil inconnu : %s" % name}], "isError": True}
        try:
            return {"content": [{"type": "text", "text": fn(args)}]}
        except Exception as e:  # noqa: BLE001
            return {"content": [{"type": "text", "text": "Erreur : %r" % e}], "isError": True}
    if method == "ping":
        return {}
    if mid is not None:
        raise KeyError(method)
    return None


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if "id" not in msg:
            continue  # notification
        try:
            out = {"jsonrpc": "2.0", "id": msg["id"], "result": handle(msg)}
        except KeyError as e:
            out = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "méthode inconnue : %s" % e}}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stdin.reconfigure(encoding="utf-8")
    main()
