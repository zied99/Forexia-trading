#!/usr/bin/env python3
"""Forexia : gardien du PC (trading en premier, puis les autres PC du « cluster »).

Tourne en permanence, sans fenêtre, sur le PC. Toutes les 30 secondes :
  - regarde le PC : mémoire, disque, durée depuis le démarrage, redémarrage Windows en attente ;
  - regarde chaque agent Forexia du PC (un par compte MT5, fichiers %APPDATA%\\Forexia\\agent*.json) :
    le programme tourne-t-il, son MT5 est-il ouvert, l'agent donne-t-il des nouvelles à la base,
    MT5 est-il connecté au courtier, le trading algorithmique est-il autorisé ;
  - répare tout seul ce qui est sans risque : relance un agent arrêté ou figé, rouvre un MT5 fermé ;
    jamais de fermeture de position, d'arrêt de plan, de changement de levier ou d'EA ;
  - publie son état pour la page admin (onglet « Cluster », table user_kv, clé cluster.host.<PC>) ;
  - exécute les commandes envoyées par la page admin (clé cluster.cmd.<PC>) ou par Telegram ;
  - crée les alertes (table alerts : page admin, e-mail et Telegram selon les préférences).
Si le PC s'éteint ou perd Internet, c'est la base qui le remarque (contrôle toutes les 5 minutes) et prévient.

Première fois : installer-gardien.bat (compte admin Forexia, une seule fois ; seul un jeton de session est gardé
dans %APPDATA%\\Forexia\\gardien.json), puis Telegram si souhaité. Ensuite il démarre tout seul (tâche planifiée).
Test : python forexia_gardien.py --once
"""
import argparse
import ctypes
import datetime as dt
import getpass
import glob
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "1.2"

# Certificats : passer par le magasin de Windows (antivirus ou réseau qui inspecte le HTTPS, certificats d'entreprise).
# Sans le module truststore (installé par installer-gardien.bat), Python utilise sa propre liste.
try:
    import truststore  # type: ignore
    truststore.inject_into_ssl()
    TRUSTSTORE = True
except Exception:  # noqa: BLE001
    TRUSTSTORE = False
SUPABASE_URL = os.environ.get("FOREXIA_SUPABASE_URL", "https://bzrvzulyxkmozvxaedek.supabase.co")
SUPABASE_KEY = os.environ.get("FOREXIA_SUPABASE_KEY", "sb_publishable_69_wCXvwU1cVFerYyS-s0A_CDQ2Yt9C")  # clé publique
LOGIN_DOMAIN = "forexia.app"
RAW_BASE = "https://raw.githubusercontent.com/zied99/Forexia-trading/ccr-c3454898-ixmbff/bridge"
LOCK_PORT = 8790
TICK_S = 30
TASK_NAME = "Forexia - gardien du PC"
HERE = os.path.dirname(os.path.abspath(__file__))

# seuils (modifiables dans gardien.json, rubrique "rules")
DEFAULT_RULES = {
    "staleMin": 4,         # l'agent ne donne plus de nouvelles depuis N minutes → relance
    "maxRepairsHour": 3,   # au-delà, le gardien arrête d'insister et alerte
    "diskMinGb": 5,        # disque C: libre minimum
    "memMaxPct": 92,       # mémoire utilisée maximum
    "bootGraceMin": 3,     # après un démarrage du PC, laisser MT5 et les agents se lancer
    "reportTime": "08:00", # rapport quotidien Telegram (vide = pas de rapport)
}


class GardienError(Exception):
    pass


# ---------------------------------------------------------------- fichiers locaux
def appdata():
    return os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")


def cfg_path():
    return os.environ.get("FOREXIA_GARDIEN_CONFIG") or os.path.join(appdata(), "Forexia", "gardien.json")


def load_cfg():
    try:
        with open(cfg_path(), "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_cfg(cfg):
    p = cfg_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p + ".tmp", "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1, ensure_ascii=False)
    os.replace(p + ".tmp", p)


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg
    try:
        print(line, flush=True)
    except (OSError, ValueError):
        pass  # pythonw : pas de console
    try:
        p = os.path.join(os.path.dirname(cfg_path()), "gardien.log")
        if os.path.exists(p) and os.path.getsize(p) > 2_000_000:
            os.replace(p, p + ".1")
        with open(p, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def utc_now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def parse_iso(s):
    try:
        return dt.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def host_id(name=None):
    return re.sub(r"[^a-z0-9-]", "-", (name or socket.gethostname()).lower())[:40].strip("-") or "pc"


# ---------------------------------------------------------------- décisions (sans Windows ni réseau : testées)
def agent_configs(folder=None):
    """Agents Forexia du PC : [{instance ('' = principal), machine_id, terminal, login}]."""
    out = []
    for f in sorted(glob.glob(os.path.join(folder or os.path.join(appdata(), "Forexia"), "agent*.json"))):
        base = os.path.basename(f)[:-5]
        if base == "agent":
            inst = ""
        elif base.startswith("agent-"):
            inst = base[6:]
        else:
            continue
        try:
            with open(f, "r", encoding="utf-8") as fh:
                c = json.load(fh)
        except (OSError, ValueError):
            continue
        acc = c.get("account") or {}
        out.append({"instance": inst, "machine_id": c.get("machine_id"), "terminal": c.get("terminal"),
                    "login": acc.get("login"), "server": acc.get("server")})
    return sorted(out, key=lambda a: (a["instance"] != "", a["instance"].lower()))


def _norm(p):
    return os.path.normcase(os.path.normpath(p)) if p else ""


def _instance_of(cmd):
    m = re.search(r"--instance[ =]+\"?([A-Za-z0-9_-]+)", cmd or "")
    return m.group(1) if m else ""


def match_processes(agents, procs):
    """Rattache à chaque agent ses processus : python de l'agent, fenêtre demarrer-agent.bat, MT5."""
    out = []
    for a in agents:
        py = [p for p in procs if "forexia_agent.py" in (p.get("cmd") or "") and _instance_of(p.get("cmd")) == a["instance"]
              and "--once" not in (p.get("cmd") or "")]
        bat = [p for p in procs if "demarrer-agent.bat" in (p.get("cmd") or "") and _instance_of(p.get("cmd")) == a["instance"]]
        term = [p for p in procs if (p.get("name") or "").lower() == "terminal64.exe" and
                (not a.get("terminal") or _norm(p.get("exe")) == _norm(a["terminal"]))]
        out.append(dict(a, agentPids=[p["pid"] for p in py], batPids=[p["pid"] for p in bat], mt5Pids=[p["pid"] for p in term]))
    return out


def judge(comp, machine, now, boot_s, rules):
    """État d'un agent (vert / orange / rouge) et réparation à faire. machine = ligne machines (seen_at, info) ou None."""
    R = dict(DEFAULT_RULES, **(rules or {}))
    name = "Compte " + (str(comp.get("login")) if comp.get("login") else (comp["instance"] or "principal"))
    seen = parse_iso((machine or {}).get("seen_at"))
    info = (machine or {}).get("info") or {}
    age = (now - seen) if seen else None
    grace = boot_s is not None and boot_s < R["bootGraceMin"] * 60
    res = {"kind": "agent", "instance": comp["instance"], "name": name, "machineId": comp.get("machine_id"),
           "agentRunning": bool(comp.get("agentPids")), "mt5Running": bool(comp.get("mt5Pids")),
           "seenAt": (machine or {}).get("seen_at"), "ageS": None if age is None else int(age),
           "connected": info.get("connected"), "algoTrading": info.get("algoTrading"), "agentVersion": info.get("agent"),
           "equity": info.get("equity"), "currency": info.get("currency"), "marginLevel": info.get("marginLevel"),
           "tradeMode": info.get("tradeMode"), "positions": len((machine or {}).get("positions") or []),
           "state": "ok", "detail": "Tout va bien", "repair": None}

    def set_(state, detail, repair=None):
        res.update(state=state, detail=detail, repair=repair)
        return res

    if not comp.get("agentPids"):
        return set_("bad", "Agent arrêté", None if grace else "start_agent")
    if not comp.get("mt5Pids") and comp.get("terminal"):
        return set_("bad", "MT5 fermé", None if grace else "start_mt5")
    if age is None or age > R["staleMin"] * 60:
        txt = "L'agent ne donne plus de nouvelles" + (" depuis %d min" % (age // 60) if age else "")
        return set_("bad", txt, None if grace else "restart_agent")
    if info.get("mt5") is False:
        return set_("bad", "MT5 injoignable pour l'agent : " + str(info.get("error") or "")[:160])
    if info.get("wrongAccount"):
        return set_("bad", "Agent branché sur le mauvais MT5")
    if info.get("connected") is False:
        return set_("warn", "MT5 déconnecté du courtier (Internet ou serveur)")
    if info.get("algoTrading") is False:
        return set_("warn", "Trading algorithmique désactivé dans MT5 (bouton « Algo Trading »)")
    if info.get("plansError"):
        return set_("warn", "Gestion des plans : " + str(info["plansError"])[:160])
    ml = info.get("marginLevel")
    if info.get("margin") and ml and ml < 150:
        return set_("warn", "Marge basse : %d %%" % ml)
    return res


def claude_cfg(folder=None):
    """Agent Claude du PC (installé par agent-trading.bat) : {"bat": chemin du lanceur} ou None."""
    try:
        with open(os.path.join(folder or os.path.join(appdata(), "Forexia"), "agent-claude.json"), "r", encoding="utf-8") as f:
            c = json.load(f)
        return c if c.get("bat") else None
    except (OSError, ValueError):
        return None


def claude_pids(procs):
    """Processus de l'agent Claude Code relié à Telegram (claude --channels …telegram) ou son lanceur en cours."""
    out = []
    for p in procs:
        cmd = (p.get("cmd") or "").lower()
        if ("--channels" in cmd and "telegram" in cmd and "claude" in cmd) or ("agent-trading.bat" in cmd and (p.get("name") or "").lower() == "cmd.exe"):
            out.append(p["pid"])
    return out


def judge_claude(pids, boot_s, rules):
    R = dict(DEFAULT_RULES, **(rules or {}))
    grace = boot_s is not None and boot_s < R["bootGraceMin"] * 60
    res = {"kind": "claude", "instance": "@claude", "name": "Agent Claude (Telegram)", "agentRunning": bool(pids),
           "state": "ok", "detail": "En ligne : vous pouvez lui écrire sur Telegram", "repair": None}
    if not pids:
        res.update(state="bad", detail="Agent Claude arrêté : il ne répond plus sur Telegram", repair=None if grace else "start_claude")
    return res


def allow_repair(history, key, now, max_per_hour):
    """Limite les réparations : au plus max_per_hour par élément et par heure."""
    recent = [t for t in history.get(key, []) if now - t < 3600]
    history[key] = recent
    if len(recent) >= max_per_hour:
        return False
    recent.append(now)
    return True


def system_checks(sysinfo, rules):
    R = dict(DEFAULT_RULES, **(rules or {}))
    out = []
    d = sysinfo.get("diskFreeGb")
    if d is not None and d < R["diskMinGb"]:
        out.append(("warn", "Disque presque plein : %.1f Go libres" % d, "disk"))
    m = sysinfo.get("memPct")
    if m is not None and m > R["memMaxPct"]:
        out.append(("warn", "Mémoire saturée : %d %% utilisés" % m, "mem"))
    if sysinfo.get("rebootPending"):
        out.append(("warn", "Windows attend un redémarrage (mise à jour) : risque de redémarrage surprise", "reboot"))
    return out


def overall(comps, syschecks):
    states = [c["state"] for c in comps] + [s[0] for s in syschecks]
    return "bad" if "bad" in states else "warn" if "warn" in states else "ok"


ICON = {"ok": "🟢", "warn": "🟠", "bad": "🔴"}


def fmt_report(status):
    """Texte court pour Telegram."""
    s = status
    lines = ["%s %s · %s" % (ICON.get(s.get("state"), "⚪"), s.get("name") or s.get("id"), {"ok": "tout va bien", "warn": "à surveiller", "bad": "problème"}.get(s.get("state"), "?"))]
    sy = s.get("system") or {}
    bits = []
    if sy.get("uptimeS") is not None:
        bits.append("allumé depuis " + fmt_dur(sy["uptimeS"]))
    if sy.get("memPct") is not None:
        bits.append("mémoire %d %%" % sy["memPct"])
    if sy.get("diskFreeGb") is not None:
        bits.append("disque %.0f Go libres" % sy["diskFreeGb"])
    if bits:
        lines.append(" · ".join(bits))
    for c in s.get("components") or []:
        extra = ""
        if c.get("equity") is not None:
            extra = " · %d position(s)" % (c.get("positions") or 0)
        lines.append("%s %s%s : %s%s" % (ICON.get(c["state"], "⚪"), c["name"], " (" + c["tradeMode"] + ")" if c.get("tradeMode") else "", c["detail"], extra))
    for lv, txt, _k in s.get("checks") or []:
        lines.append("%s %s" % (ICON.get(lv, "⚪"), txt))
    if s.get("paused"):
        lines.append("⏸ Réparations automatiques en pause (/reprendre)")
    return "\n".join(lines)


def fmt_dur(sec):
    sec = int(sec or 0)
    if sec < 3600:
        return "%d min" % (sec // 60)
    if sec < 86400:
        return "%d h %02d" % (sec // 3600, (sec % 3600) // 60)
    return "%d j %d h" % (sec // 86400, (sec % 86400) // 3600)


COMMANDS = {
    "etat": "état du PC et des comptes",
    "relancer": "relancer les agents (ou : /relancer compte2)",
    "mt5": "rouvrir MT5 (ou : /mt5 compte2)",
    "maj": "mettre à jour et relancer les agents",
    "claude": "relancer l'agent Claude (s'il ne répond plus)",
    "majgardien": "mettre à jour le gardien",
    "pause": "suspendre les réparations automatiques",
    "reprendre": "reprendre les réparations automatiques",
    "redemarrer": "redémarrer le PC (confirmer : /redemarrer oui)",
    "aide": "cette liste",
}
CMD_ALIAS = {"status": "etat", "état": "etat", "restart_agent": "relancer", "restart_mt5": "mt5", "update_agents": "maj",
             "update_gardien": "majgardien", "resume": "reprendre", "reboot": "redemarrer", "help": "aide", "start": "aide"}


def parse_command(text):
    """'/relancer compte2' → ('relancer', 'compte2') ; texte libre → (None, None)."""
    t = (text or "").strip()
    if not t.startswith("/"):
        return None, None
    parts = t[1:].split()
    if not parts:
        return None, None
    c = parts[0].split("@")[0].lower()
    c = CMD_ALIAS.get(c, c)
    return (c if c in COMMANDS else None), (" ".join(parts[1:]) or None)


# ---------------------------------------------------------------- Windows
def run_ps(cmd, timeout=40):
    r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd], capture_output=True, text=True,
                       timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return r.stdout


def list_procs():
    if os.name != "nt":
        return []
    out = run_ps("Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress")
    try:
        rows = json.loads(out or "[]")
    except ValueError:
        return []
    if isinstance(rows, dict):
        rows = [rows]
    return [{"pid": r.get("ProcessId"), "name": r.get("Name"), "exe": r.get("ExecutablePath"), "cmd": r.get("CommandLine") or ""} for r in rows]


def sysinfo():
    info = {"host": socket.gethostname(), "os": sys.platform}
    try:
        u = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + os.sep if os.name == "nt" else "/")
        info["diskFreeGb"] = round(u.free / 1e9, 1)
        info["diskTotalGb"] = round(u.total / 1e9, 1)
    except OSError:
        pass
    if os.name == "nt":
        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong), ("ullTotalPhys", ctypes.c_ulonglong),
                        ("ullAvailPhys", ctypes.c_ulonglong), ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong), ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        try:
            m = MS()
            m.dwLength = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
            info["memPct"] = int(m.dwMemoryLoad)
            info["memTotalGb"] = round(m.ullTotalPhys / 1e9, 1)
            ctypes.windll.kernel32.GetTickCount64.restype = ctypes.c_ulonglong
            info["uptimeS"] = int(ctypes.windll.kernel32.GetTickCount64() // 1000)
        except (AttributeError, OSError):
            pass
        info["rebootPending"] = reboot_pending()
    else:
        try:
            with open("/proc/uptime") as f:
                info["uptimeS"] = int(float(f.read().split()[0]))
        except OSError:
            pass
    return info


def reboot_pending():
    try:
        import winreg
    except ImportError:
        return False
    keys = [r"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired",
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending"]
    for k in keys:
        try:
            winreg.CloseKey(winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, k))
            return True
        except OSError:
            continue
    return False


def kill(pids):
    for pid in pids or []:
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=20,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (OSError, subprocess.SubprocessError):
            pass


def start_agent(instance):
    bat = os.path.join(HERE, "demarrer-agent.bat")
    if not os.path.exists(bat):
        raise GardienError("demarrer-agent.bat introuvable à côté du gardien (%s)" % HERE)
    title = "Agent Forexia" + (" " + instance if instance else "")
    arg = ' --instance %s' % instance if instance else ""
    subprocess.Popen('start "%s" /min cmd /c ""%s"%s"' % (title, bat, arg), shell=True, cwd=HERE)


def start_mt5(terminal):
    if not terminal or not os.path.exists(terminal):
        raise GardienError("MT5 introuvable : %s" % terminal)
    subprocess.Popen([terminal], cwd=os.path.dirname(terminal))


def start_claude(bat):
    if not bat or not os.path.exists(bat):
        raise GardienError("lanceur de l'agent Claude introuvable : %s" % bat)
    subprocess.Popen('start "Agent Claude Forexia" /min cmd /c ""%s" auto"' % bat, shell=True, cwd=os.path.dirname(bat))


def update_agents():
    bat = os.path.join(HERE, "mettre-a-jour-agents.bat")
    if not os.path.exists(bat):
        raise GardienError("mettre-a-jour-agents.bat introuvable à côté du gardien")
    subprocess.Popen('start "Mise a jour Forexia" /min cmd /c ""%s""' % bat, shell=True, cwd=HERE)


def reboot_pc():
    subprocess.Popen(["shutdown", "/r", "/t", "60", "/c", "Forexia : redémarrage demandé"], cwd=HERE)


def self_update():
    """Télécharge la dernière version du gardien, vérifie qu'elle est valide, la met en place et relance."""
    tmp = os.path.join(HERE, "forexia_gardien.py.new")
    with urllib.request.urlopen(RAW_BASE + "/forexia_gardien.py", timeout=60) as r:
        data = r.read()
    with open(tmp, "wb") as f:
        f.write(data)
    src = data.decode("utf-8")
    compile(src, tmp, "exec")
    m = re.search(r'^VERSION = "([^"]+)"', src, re.M)
    os.replace(tmp, os.path.abspath(__file__))
    return m.group(1) if m else "?"


# ---------------------------------------------------------------- Supabase (compte admin)
class Cloud:
    def __init__(self, cfg):
        self.cfg, self.access, self.exp = cfg, None, 0

    def _http(self, method, url, body=None, headers=None, timeout=30):
        h = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
        h.update(headers or {})
        req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode("utf-8"), headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read().decode("utf-8")
                return r.status, (json.loads(t) if t else None)
        except urllib.error.HTTPError as e:
            t = e.read().decode("utf-8", "replace")
            try:
                return e.code, json.loads(t) if t else {}
            except ValueError:
                return e.code, {"message": t[:300]}
        except (urllib.error.URLError, socket.timeout, ConnectionError) as e:
            raise GardienError("Supabase injoignable (%s)" % getattr(e, "reason", e))

    def auth(self, grant, body):
        st, d = self._http("POST", SUPABASE_URL + "/auth/v1/token?grant_type=" + grant, body)
        if st >= 400:
            d = d or {}
            raise GardienError("connexion refusée : " + str(d.get("error_description") or d.get("msg") or d.get("message") or st))
        self.access, self.exp = d["access_token"], time.time() + int(d.get("expires_in") or 3600)
        self.cfg["refresh_token"] = d["refresh_token"]
        self.cfg["user"] = (d.get("user") or {}).get("id") or self.cfg.get("user")
        save_cfg(self.cfg)

    def token(self):
        if self.access and self.exp - 120 > time.time():
            return self.access
        if not self.cfg.get("refresh_token"):
            raise GardienError("pas encore configuré : lancez installer-gardien.bat")
        self.auth("refresh_token", {"refresh_token": self.cfg["refresh_token"]})
        return self.access

    def rest(self, method, q, body=None, prefer=None):
        h = {"Authorization": "Bearer " + self.token()}
        if prefer:
            h["Prefer"] = prefer
        st, d = self._http(method, SUPABASE_URL + "/rest/v1/" + q, body, h)
        if st >= 400:
            raise GardienError("Supabase : " + str((d or {}).get("message") or st))
        return d

    def get_kv(self, key):
        r = self.rest("GET", "user_kv?select=data,updated_at&key=eq." + urllib.parse.quote(key))
        return r[0]["data"] if r else None

    def put_kv(self, key, data):
        self.rest("POST", "user_kv?on_conflict=owner,key", [{"key": key, "data": data, "updated_at": utc_now_iso()}],
                  "resolution=merge-duplicates,return=minimal")

    def machines(self, ids):
        ids = [i for i in ids if i]
        if not ids:
            return {}
        rows = self.rest("GET", "machines?select=id,name,seen_at,info,positions&id=in.(" + ",".join(ids) + ")") or []
        return {r["id"]: r for r in rows}

    def recent_alerts(self, n=40):
        return self.rest("GET", "alerts?select=at,level,kind,title,body,machine_id&order=at.desc&limit=%d" % n) or []

    def activations(self, mids):
        mids = [m for m in mids if m]
        if not mids:
            return []
        return self.rest("GET", "activations?select=id,machine_id,plan_id,label,status,desired,reason,capital,magic,mode,updated_at,data&machine_id=in.(" + ",".join(mids) + ")") or []

    def alert(self, key, level, title, body=""):
        self.rest("POST", "alerts?on_conflict=owner,key", [{"key": key[:300], "kind": "cluster", "level": level,
                                                            "title": title[:200], "body": (body or "")[:1990]}],
                  "resolution=ignore-duplicates,return=minimal")


# ---------------------------------------------------------------- Telegram (bot du gardien)
class Telegram:
    def __init__(self, cfg):
        self.cfg = cfg
        self.offset = None

    @property
    def on(self):
        t = self.cfg.get("telegram") or {}
        return bool(t.get("token") and t.get("chats"))

    def call(self, method, params, timeout=20):
        tok = (self.cfg.get("telegram") or {}).get("token")
        data = urllib.parse.urlencode(params).encode("utf-8")
        with urllib.request.urlopen("https://api.telegram.org/bot%s/%s" % (tok, method), data=data, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))

    def send(self, text, chat=None):
        if not self.on:
            return
        for c in [chat] if chat else self.cfg["telegram"]["chats"]:
            try:
                self.call("sendMessage", {"chat_id": c, "text": text[:4000]})
            except (urllib.error.URLError, socket.timeout, OSError, ValueError) as e:
                log("Telegram : envoi impossible (%s)" % e)

    @property
    def listen(self):
        """Le gardien lit-il les messages du bot ? Non si l'agent Claude utilise ce bot (un seul lecteur possible)."""
        t = self.cfg.get("telegram") or {}
        if t.get("listen") is False:
            return False
        try:
            with open(os.path.join(os.path.expanduser("~"), ".claude", "channels", "telegram", ".env"), "r", encoding="utf-8") as f:
                for line in f:
                    k, _, v = line.strip().partition("=")
                    if k == "TELEGRAM_BOT_TOKEN" and v.strip() and v.strip() == t.get("token"):
                        return False
        except OSError:
            pass
        return True

    def updates(self):
        """Messages reçus depuis le dernier appel : [(chat_id, texte)]. Seuls les chats autorisés sont gardés."""
        if not self.on or not self.listen:
            return []
        p = {"timeout": 0, "allowed_updates": json.dumps(["message"])}
        if self.offset is not None:
            p["offset"] = self.offset
        try:
            r = self.call("getUpdates", p)
        except (urllib.error.URLError, socket.timeout, OSError, ValueError):
            return []
        out = []
        allowed = {str(c) for c in self.cfg["telegram"]["chats"]}
        for u in r.get("result") or []:
            self.offset = u["update_id"] + 1
            m = u.get("message") or {}
            cid = str((m.get("chat") or {}).get("id"))
            if cid in allowed and m.get("text"):
                out.append((cid, m["text"]))
        return out


# ---------------------------------------------------------------- le gardien
class Gardien:
    def __init__(self, cfg, cloud, tg):
        self.cfg, self.cloud, self.tg = cfg, cloud, tg
        self.id = cfg.get("host_id") or host_id()
        self.history = {}      # réparations récentes par élément
        self.actions = []      # journal (affiché dans l'admin)
        self.alerted = {}      # clé → dernier état signalé
        self.last_cmd = cfg.get("last_cmd")
        self.started = time.time()
        self.status = {}
        self.report_day = cfg.get("report_day")
        self.restart_me = False
        self.machines_rows = {}
        self.extra = {}        # alertes et plans récents (photo locale pour l'agent Claude)
        self.extra_at = 0

    @property
    def rules(self):
        return dict(DEFAULT_RULES, **(self.cfg.get("rules") or {}))

    @property
    def paused(self):
        return bool(self.cfg.get("paused"))

    def act(self, txt, ok=True):
        self.actions.insert(0, {"at": utc_now_iso(), "txt": txt, "ok": ok})
        del self.actions[30:]
        log(("✔ " if ok else "✖ ") + txt)

    def safe_alert(self, key, level, title, body=""):
        try:
            self.cloud.alert(self.id + ":" + key, level, title, body)
        except GardienError as e:
            log("Alerte non envoyée (%s) : %s" % (e, title))

    # --- relevé + réparations
    def check(self):
        now = time.time()
        sy = sysinfo()
        agents = agent_configs()
        procs = list_procs()
        comps = match_processes(agents, procs)
        try:
            ms = self.cloud.machines([c.get("machine_id") for c in comps])
        except GardienError as e:
            ms = {}
            log("Lecture des comptes impossible : %s" % e)
        judged = [judge(c, ms.get(c.get("machine_id")), now, sy.get("uptimeS"), self.rules) for c in comps]
        for c, j in zip(comps, judged):
            if j["repair"] and not self.paused:
                self.repair(c, j, now)
        cc = claude_cfg()
        if cc:
            jc = judge_claude(claude_pids(procs), sy.get("uptimeS"), self.rules)
            if jc["repair"] and not self.paused:
                self.repair({"instance": "@claude", "bat": cc["bat"]}, jc, now)
            judged.append(jc)
        self.machines_rows = ms
        checks = system_checks(sy, self.rules)
        st = overall(judged, checks)
        self.status = {"id": self.id, "name": self.cfg.get("name") or socket.gethostname(), "role": self.cfg.get("role") or "trading",
                       "version": VERSION, "at": utc_now_iso(), "state": st, "system": sy, "components": judged,
                       "checks": checks, "paused": self.paused, "actions": self.actions, "lastCmd": self.last_cmd,
                       "telegram": self.tg.on, "rules": self.rules, "gardienSinceS": int(now - self.started)}
        self.notify_changes(judged, checks)
        return self.status

    def repair(self, comp, j, now):
        key = (j["repair"] if j["repair"] != "restart_agent" else "start_agent") + ":" + comp["instance"]
        if not allow_repair(self.history, key, now, self.rules["maxRepairsHour"]):
            if self.alerted.get("giveup:" + key) != time.strftime("%Y%m%d%H"):
                self.alerted["giveup:" + key] = time.strftime("%Y%m%d%H")
                self.safe_alert("giveup:%s:%s" % (key, time.strftime("%Y%m%d%H")), "bad", "Gardien : réparation impossible · " + j["name"],
                                "%s. Le gardien a déjà essayé %d fois en une heure et arrête d'insister : intervention nécessaire sur le PC."
                                % (j["detail"], self.rules["maxRepairsHour"]))
                self.tg.send("🔴 %s : %s\nJ'ai essayé %d fois en une heure, j'arrête d'insister. Il faut regarder le PC."
                             % (j["name"], j["detail"], self.rules["maxRepairsHour"]))
            return
        try:
            if j["repair"] == "start_agent":
                kill(comp.get("batPids"))
                start_agent(comp["instance"])
                txt = "%s : agent arrêté → relancé" % j["name"]
            elif j["repair"] == "restart_agent":
                kill(comp.get("agentPids") + comp.get("batPids"))
                time.sleep(2)
                start_agent(comp["instance"])
                txt = "%s : %s → agent relancé" % (j["name"], j["detail"].lower())
            elif j["repair"] == "start_claude":
                start_claude(comp.get("bat"))
                txt = "Agent Claude arrêté → relancé"
            elif j["repair"] == "start_mt5":
                start_mt5(comp.get("terminal"))
                txt = "%s : MT5 fermé → rouvert" % j["name"]
            else:
                return
            self.act(txt)
            j["detail"] += " (réparation lancée)"
            self.safe_alert("repair:%s:%d" % (key, int(now // 60)), "warn", "Gardien : " + txt, "Réparation automatique. Vérification au prochain relevé (30 s).")
            self.tg.send("🛠 " + txt)
        except (GardienError, OSError) as e:
            self.act("%s : réparation impossible (%s)" % (j["name"], e), ok=False)

    def notify_changes(self, comps, checks):
        """Prévient (Telegram + alerte) quand un élément change d'état, une seule fois par changement."""
        cur = {"c:" + c["instance"]: (c["state"], c["detail"].split(" (")[0], c["name"]) for c in comps}
        same = lambda a, b: re.sub(r"\d+", "#", a or "") == re.sub(r"\d+", "#", b or "")  # « depuis 5 min » = « depuis 6 min »
        cur.update({"s:" + k: (lv, txt, "PC") for lv, txt, k in checks})
        for k, (lv, txt, name) in cur.items():
            prev = self.alerted.get(k)
            if prev and prev[0] == lv and (lv == "ok" or same(prev[1], txt)):
                continue
            first = prev is None
            self.alerted[k] = (lv, txt)
            if first and lv == "ok":
                continue
            if lv == "ok":
                self.tg.send("🟢 %s : de nouveau en ordre" % name)
            else:
                self.safe_alert("state:%s:%s:%s" % (k, lv, time.strftime("%Y%m%d%H")), "bad" if lv == "bad" else "warn", "%s · %s" % (name, txt), "Signalé par le gardien du PC %s." % self.status.get("name"))
                self.tg.send("%s %s : %s" % (ICON[lv], name, txt))
        for k in list(self.alerted):
            if (k.startswith("c:") or k.startswith("s:")) and k not in cur:
                if self.alerted[k][0] != "ok":
                    self.tg.send("🟢 %s : de nouveau en ordre" % ("PC" if k.startswith("s:") else k[2:] or "agent"))
                del self.alerted[k]

    # --- commandes (admin ou Telegram)
    def run_command(self, cmd, arg, source):
        comps = self.status.get("components") or []

        def pick():
            if not arg or arg in ("tous", "all"):
                return comps
            L = [c for c in comps if arg.lower() in (c["instance"].lower(), str(c.get("name")).lower(), str(c.get("name")).lower().replace("compte ", ""))]
            if not L:
                raise GardienError("aucun compte « %s » (comptes : %s)" % (arg, ", ".join(c["instance"] or "principal" for c in comps) or "aucun"))
            return L
        if cmd == "aide":
            return "Commandes :\n" + "\n".join("/%s : %s" % (k, v) for k, v in COMMANDS.items())
        if cmd == "etat":
            return fmt_report(self.check())
        if cmd == "relancer":
            names = []
            procs = match_processes(agent_configs(), list_procs())
            for c in pick():
                p = next((x for x in procs if x["instance"] == c["instance"]), None)
                if p:
                    kill(p["agentPids"] + p["batPids"])
                time.sleep(1)
                start_agent(c["instance"])
                names.append(c["name"])
            self.act("Agents relancés (%s) : %s" % (source, ", ".join(names)))
            return "Agents relancés : %s. Ils redonnent des nouvelles d'ici une minute (/etat)." % ", ".join(names)
        if cmd == "mt5":
            names = []
            cfgs = {a["instance"]: a for a in agent_configs()}
            for c in pick():
                t = (cfgs.get(c["instance"]) or {}).get("terminal")
                if c.get("mt5Running"):
                    names.append(c["name"] + " (déjà ouvert)")
                    continue
                start_mt5(t)
                names.append(c["name"])
            self.act("MT5 rouvert (%s) : %s" % (source, ", ".join(names)))
            return "MT5 : " + ", ".join(names)
        if cmd == "claude":
            cc = claude_cfg()
            if not cc:
                raise GardienError("pas d'agent Claude installé sur ce PC (agent-trading.bat)")
            kill(claude_pids(list_procs()))
            time.sleep(2)
            start_claude(cc["bat"])
            self.act("Agent Claude relancé (%s)" % source)
            return "Agent Claude relancé : il répond de nouveau sur Telegram d'ici une minute."
        if cmd == "maj":
            update_agents()
            self.act("Mise à jour des agents lancée (%s)" % source)
            return "Mise à jour des agents lancée : ils redémarrent dans la minute."
        if cmd == "majgardien":
            v = self_update()
            self.act("Gardien mis à jour : %s → %s (%s)" % (VERSION, v, source))
            self.restart_me = True
            return "Gardien mis à jour (%s → %s), il redémarre." % (VERSION, v)
        if cmd == "pause":
            self.cfg["paused"] = True
            save_cfg(self.cfg)
            self.act("Réparations automatiques en pause (%s)" % source)
            return "⏸ Réparations automatiques en pause. Je continue à surveiller et à prévenir. /reprendre pour relancer."
        if cmd == "reprendre":
            self.cfg.pop("paused", None)
            save_cfg(self.cfg)
            self.act("Réparations automatiques reprises (%s)" % source)
            return "▶ Réparations automatiques reprises."
        if cmd == "redemarrer":
            if (arg or "").lower() not in ("oui", "yes", "ok"):
                return "Redémarrer le PC ? Les MT5 et les agents seront coupés une à deux minutes (les positions restent chez le courtier avec leurs stops). Confirmez : /redemarrer oui"
            reboot_pc()
            self.act("Redémarrage du PC demandé (%s)" % source)
            return "🔄 Redémarrage du PC dans 60 secondes. Je redonne des nouvelles au retour."
        raise GardienError("commande inconnue")

    def admin_commands(self):
        try:
            c = self.cloud.get_kv("cluster.cmd." + self.id)
        except GardienError:
            return
        if not c or not c.get("id") or (self.last_cmd and self.last_cmd.get("id") == c["id"]):
            return
        cmd, arg = CMD_ALIAS.get(c.get("cmd"), c.get("cmd")), c.get("arg")
        at = parse_iso(c.get("at")) or 0
        res = {"id": c["id"], "cmd": cmd, "arg": arg, "at": utc_now_iso()}
        if time.time() - at > 600:
            res.update(ok=False, msg="Commande trop ancienne (envoyée il y a plus de 10 minutes) : ignorée par sécurité.")
        elif cmd == "redemarrer" and arg != "oui":
            res.update(ok=False, msg="Redémarrage non confirmé.")
        else:
            try:
                res.update(ok=True, msg=self.run_command(cmd, arg, "admin"))
            except (GardienError, OSError, urllib.error.URLError) as e:
                res.update(ok=False, msg=str(e))
        self.last_cmd = res
        self.cfg["last_cmd"] = res
        save_cfg(self.cfg)

    def telegram_commands(self):
        for chat, text in self.tg.updates():
            cmd, arg = parse_command(text)
            if not cmd:
                self.tg.send("Je ne comprends que les commandes. /aide pour la liste.", chat)
                continue
            try:
                self.tg.send(self.run_command(cmd, arg, "Telegram"), chat)
            except (GardienError, OSError, urllib.error.URLError) as e:
                self.tg.send("✖ " + str(e), chat)

    def daily_report(self):
        t = self.rules.get("reportTime")
        if not t or not self.tg.on:
            return
        today = time.strftime("%Y-%m-%d")
        if self.report_day == today or time.strftime("%H:%M") < t:
            return
        self.report_day = self.cfg["report_day"] = today
        save_cfg(self.cfg)
        self.tg.send("☀️ Rapport du jour\n" + fmt_report(self.status))

    def local_snapshot(self):
        """Photo complète pour l'agent Claude du PC (gardien_mcp.py) : état, comptes, plans, alertes récentes."""
        if time.time() - self.extra_at > 150:
            try:
                mids = [c.get("machineId") for c in self.status.get("components") or [] if c.get("machineId")]
                self.extra = {"alerts": self.cloud.recent_alerts(40), "plans": self.cloud.activations(mids), "cloudAt": utc_now_iso()}
                self.extra_at = time.time()
            except (GardienError, AttributeError) as e:
                self.extra["cloudError"] = str(e)
        snap = dict(self.status, machines=self.machines_rows, **self.extra)
        try:
            p = os.path.join(os.path.dirname(cfg_path()), "gardien-etat.json")
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                json.dump(snap, f, ensure_ascii=False, default=str)
            os.replace(p + ".tmp", p)
        except OSError as e:
            log("Photo locale impossible : %s" % e)

    def local_commands(self):
        """Ordres de l'agent Claude du PC (fichier gardien-cmd.json) : exécutés comme ceux de l'admin, résultat dans gardien-cmd-result.json."""
        d = os.path.dirname(cfg_path())
        p = os.path.join(d, "gardien-cmd.json")
        try:
            with open(p, "r", encoding="utf-8") as f:
                c = json.load(f)
            os.remove(p)
        except (OSError, ValueError):
            return
        res = {"id": c.get("id"), "cmd": c.get("cmd"), "arg": c.get("arg"), "at": utc_now_iso()}
        cmd = CMD_ALIAS.get(c.get("cmd"), c.get("cmd"))
        if time.time() - (parse_iso(c.get("at")) or 0) > 300:
            res.update(ok=False, msg="Ordre trop ancien : ignoré.")
        elif cmd == "claude":
            res.update(ok=False, msg="L'agent Claude ne peut pas se relancer lui-même : /claude sur Telegram ou le bouton de l'admin.")
        else:
            try:
                res.update(ok=True, msg=self.run_command(cmd, c.get("arg"), "agent Claude"))
            except (GardienError, OSError, urllib.error.URLError) as e:
                res.update(ok=False, msg=str(e))
        try:
            with open(os.path.join(d, "gardien-cmd-result.json"), "w", encoding="utf-8") as f:
                json.dump(res, f, ensure_ascii=False)
        except OSError:
            pass

    def publish(self):
        self.status.update(lastCmd=self.last_cmd, actions=self.actions, paused=self.paused)
        self.local_snapshot()
        try:
            self.cloud.put_kv("cluster.host." + self.id, self.status)
        except GardienError as e:
            log("État non publié : %s" % e)

    def loop(self, once=False):
        log("Gardien Forexia %s démarré sur %s (%s)." % (VERSION, self.status.get("name") or socket.gethostname(), self.id))
        self.tg.send("👋 Gardien %s démarré sur %s." % (VERSION, self.cfg.get("name") or socket.gethostname()))
        self.restart_me = False
        while True:
            t0 = time.time()
            try:
                self.check()
                self.local_commands()
                self.admin_commands()
                self.telegram_commands()
                self.daily_report()
                self.publish()
            except Exception as e:  # noqa: BLE001  le gardien ne doit jamais s'arrêter sur une erreur
                log("Erreur pendant le relevé : %r" % e)
            if once:
                return
            if self.restart_me:
                return "restart"
            while time.time() - t0 < TICK_S:
                time.sleep(3)
                try:
                    self.local_commands()
                except Exception as e:  # noqa: BLE001
                    log("Ordre local : %r" % e)
                if self.tg.on and self.tg.listen:
                    try:
                        self.telegram_commands()
                    except Exception as e:  # noqa: BLE001
                        log("Telegram : %r" % e)


# ---------------------------------------------------------------- installation
def login_to_email(login):
    lg = str(login or "").strip().lower()
    return lg if "@" in lg else lg + "@" + LOGIN_DOMAIN


def setup(cfg):
    print("\n=== Gardien Forexia : installation ===\n")
    print("Le gardien se connecte avec VOTRE compte admin Forexia (celui de la page admin).")
    print("Le mot de passe n'est pas gardé : seulement un jeton de session, dans %s.\n" % cfg_path())
    login = input("Identifiant ou e-mail du compte admin : ").strip()
    pw = getpass.getpass("Mot de passe (rien ne s'affiche, c'est normal) : ")
    cloud = Cloud(cfg)
    cloud.auth("password", {"email": login_to_email(login), "password": pw})
    default = socket.gethostname()
    cfg["name"] = input("Nom de ce PC dans l'admin [%s] : " % default).strip() or default
    cfg["host_id"] = host_id(cfg["name"])
    role = input("Rôle de ce PC (trading / simulation / dev) [trading] : ").strip().lower() or "trading"
    cfg["role"] = role if role in ("trading", "simulation", "dev") else "trading"
    save_cfg(cfg)
    print("\nCompte relié. PC « %s » (%s)." % (cfg["name"], cfg["host_id"]))
    if input("\nConfigurer Telegram maintenant ? (o/n) [o] : ").strip().lower() in ("", "o", "oui", "y"):
        setup_telegram(cfg)
    return cloud


def setup_telegram(cfg):
    print("\nTelegram : un bot À PART pour le gardien (pas celui de l'agent Claude, sinon les deux se gênent).")
    print("  1. Dans Telegram, ouvrez @BotFather → /newbot → nom « Forexia Gardien » → il donne un jeton.")
    tok = getpass.getpass("  2. Collez le jeton du bot (rien ne s'affiche) : ").strip()
    if not tok:
        print("Telegram ignoré.")
        return
    cfg["telegram"] = {"token": tok, "chats": []}
    tg = Telegram(cfg)
    try:
        me = tg.call("getMe", {})
    except (urllib.error.URLError, OSError, ValueError) as e:
        if "CERTIFICATE_VERIFY_FAILED" in str(e):
            print("Connexion à Telegram bloquée par un certificat inconnu (%s).\n"
                  "Un antivirus ou le réseau inspecte les connexions sécurisées. Correctif : %s -m pip install --user truststore\n"
                  "puis relancez installer-gardien.bat. Diagnostic : ouvrez https://api.telegram.org dans le navigateur, cadenas → certificat → émetteur."
                  % ("module truststore actif" if TRUSTSTORE else "module truststore absent", os.path.basename(sys.executable)))
        else:
            print("Jeton refusé par Telegram (%s). Relancez installer-gardien.bat" % e)
        cfg.pop("telegram", None)
        return
    name = (me.get("result") or {}).get("username")
    print("  3. Dans Telegram, ouvrez @%s et envoyez-lui :  /start   (j'attends 3 minutes)" % name)
    end = time.time() + 180
    off = None
    while time.time() < end:
        p = {"timeout": 20}
        if off is not None:
            p["offset"] = off
        try:
            r = tg.call("getUpdates", p, timeout=30)
        except (urllib.error.URLError, OSError, ValueError):
            time.sleep(3)
            continue
        for u in r.get("result") or []:
            off = u["update_id"] + 1
            m = u.get("message") or {}
            if (m.get("text") or "").startswith("/start"):
                cid = (m.get("chat") or {}).get("id")
                cfg["telegram"]["chats"] = [cid]
                save_cfg(cfg)
                tg.call("getUpdates", {"offset": off, "timeout": 0})
                tg.send("✅ Gardien relié. Vous recevrez ici les alertes du PC %s. /aide pour les commandes." % cfg.get("name"))
                print("\n  Relié ! Identifiant de la conversation : %s" % cid)
                print("  Pour que la BASE prévienne aussi quand le PC est éteint : page admin → Cluster → Telegram,")
                print("  collez cet identifiant (%s), et mettez le jeton du bot dans le coffre Supabase (voir l'admin)." % cid)
                return
    print("Pas de /start reçu. Relancez plus tard : python forexia_gardien.py --telegram")
    cfg["telegram"]["chats"] = []
    save_cfg(cfg)


def pythonw():
    exe = sys.executable
    w = os.path.join(os.path.dirname(exe), "pythonw.exe")
    return w if os.path.exists(w) else exe


def install_task():
    if os.name != "nt":
        raise GardienError("La tâche planifiée ne concerne que Windows.")
    tr = '"%s" "%s" --auto' % (pythonw(), os.path.abspath(__file__))
    r = subprocess.run(["schtasks", "/Create", "/TN", TASK_NAME, "/SC", "MINUTE", "/MO", "5", "/TR", tr, "/F"], capture_output=True, text=True)
    if r.returncode != 0:
        raise GardienError("Tâche planifiée refusée : " + (r.stderr or r.stdout).strip())
    print("Tâche planifiée « %s » : le gardien est relancé toutes les 5 minutes s'il s'arrête (et à l'ouverture de session)." % TASK_NAME)


def single_instance():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        s.bind(("127.0.0.1", LOCK_PORT))
        s.listen(1)
    except OSError:
        return None
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(description="Gardien Forexia du PC")
    ap.add_argument("--setup", action="store_true", help="relier le gardien au compte admin (une fois)")
    ap.add_argument("--telegram", action="store_true", help="configurer le bot Telegram du gardien")
    ap.add_argument("--installer", action="store_true", help="installer la tâche planifiée (démarrage et relance automatiques)")
    ap.add_argument("--once", action="store_true", help="un relevé, l'afficher, puis arrêt")
    ap.add_argument("--auto", action="store_true", help="lancé par la tâche planifiée (sans questions)")
    a = ap.parse_args(argv)
    cfg = load_cfg()
    try:
        if a.setup or (not cfg.get("refresh_token") and not a.auto and not a.once):
            setup(cfg)
        if a.telegram:
            setup_telegram(cfg)
        if a.installer:
            install_task()
        if a.setup or a.telegram or a.installer:
            return 0
        if not cfg.get("refresh_token"):
            log("Gardien pas configuré : lancez installer-gardien.bat")
            return 2
    except GardienError as e:
        log("✖ " + str(e))
        return 2
    except KeyboardInterrupt:
        return 0
    lock = None
    if not a.once:
        lock = single_instance()
        if lock is None:
            return 4  # déjà lancé : rien à faire
    g = Gardien(cfg, Cloud(cfg), Telegram(cfg))
    if a.once:
        g.loop(once=True)
        print("\n" + fmt_report(g.status))
        return 0
    if g.loop() == "restart":
        lock.close()
        subprocess.Popen([pythonw(), os.path.abspath(__file__), "--auto"], cwd=HERE)
    return 0


if __name__ == "__main__":
    sys.exit(main())
