#!/usr/bin/env python3
"""Agent Forexia : relie le MetaTrader 5 de ce PC à la page admin et à la page client.

Étape 1 (observation). Toutes les 30 secondes il envoie au compte en ligne Forexia (Supabase) :
  - l'état du compte MT5 (solde, valeur, marge, niveau de marge, mode hedging/netting, trading algo autorisé…) ;
  - les positions ouvertes ;
  - chaque opération de l'historique (ticket, numéro magique, symbole, volume, prix, résultat, swap, commission).
Toutes les 15 minutes, une photo du compte (valeur totale et résultat latent par numéro magique).

Étape 2 (lancement des plans). Pour chaque plan activé dans la page client, l'agent vérifie les conditions (MT5
connecté, trading algo, hedging, compte réel autorisé ou non, capital disponible, pilote présent), compile l'EA du
plan, demande au Pilote (EA « ForexiaPilote », posé une fois sur un graphique) de l'ouvrir sur un graphique avec son
numéro magique et son capital, puis rend compte. Pause et arrêt depuis la page admin ou la page client. L'agent ne
passe lui-même aucun ordre d'ouverture : seulement la fermeture des positions d'un plan qu'on arrête.

Le PC n'ouvre aucun port : c'est l'agent qui va vers Supabase. Il a son propre compte Supabase (pas le vôtre) :
il ne voit que sa machine. La machine apparaît dans la page admin une fois son code d'appairage saisi.

Première fois :  python forexia_agent.py --setup
Ensuite :        python forexia_agent.py            (ou demarrer-agent.bat)
Démarrage avec Windows : python forexia_agent.py --demarrage-auto
Module nécessaire : MetaTrader5  (pip install MetaTrader5)
"""
import argparse
import datetime as dt
import getpass
import json
import os
import re
import secrets
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "2.8"
SUPABASE_URL = os.environ.get("FOREXIA_SUPABASE_URL", "https://bzrvzulyxkmozvxaedek.supabase.co")
SUPABASE_KEY = os.environ.get("FOREXIA_SUPABASE_KEY", "sb_publishable_69_wCXvwU1cVFerYyS-s0A_CDQ2Yt9C")  # clé publique
LOGIN_DOMAIN = "forexia.app"
LOCK_PORT = 8786
SNAP_MINUTES = 15
ADMIN_URL = "https://zied99.github.io/Forexia-trading/admin.html"

DEAL_KINDS = {0: "achat", 1: "vente", 2: "solde", 3: "crédit", 4: "frais", 5: "correction", 6: "bonus", 7: "commission",
              8: "commission jour", 9: "commission mois", 10: "commission agent jour", 11: "commission agent mois",
              12: "intérêts", 13: "achat annulé", 14: "vente annulée", 15: "dividende", 16: "dividende", 17: "taxe"}
DEAL_ENTRIES = {0: "in", 1: "out", 2: "inout", 3: "out_by"}
MARGIN_MODES = {0: "netting", 1: "bourse", 2: "hedging"}
TRADE_MODES = {0: "démo", 1: "concours", 2: "réel"}


class AgentError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------- fichiers locaux
def appdata():
    return os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")


INSTANCE = ""  # --instance : un agent par MT5 (un compte chacun) sur le même PC


def config_path():
    name = "agent-%s.json" % INSTANCE if INSTANCE else "agent.json"
    return os.environ.get("FOREXIA_AGENT_CONFIG") or os.path.join(appdata(), "Forexia", name)


def load_config():
    try:
        with open(config_path(), "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_config(cfg):
    path = config_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1)
    os.replace(tmp, path)


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg
    print(line, flush=True)
    try:
        path = os.path.join(os.path.dirname(config_path()), "agent-%s.log" % INSTANCE if INSTANCE else "agent.log")
        if os.path.exists(path) and os.path.getsize(path) > 2_000_000:
            os.replace(path, path + ".1")
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def login_to_email(login):
    lg = str(login or "").strip().lower()
    if "@" in lg:
        return lg
    if not re.match(r"^[a-z0-9._-]{2,40}$", lg):
        raise AgentError("Identifiant : lettres, chiffres, point, tiret (2 à 40 caractères).")
    return lg + "@" + LOGIN_DOMAIN


def iso(ts):
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def utc_now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# ---------------------------------------------------------------- Supabase
class Cloud:
    def __init__(self, cfg):
        self.cfg = cfg
        self.access = None
        self.expires = 0

    def _http(self, method, url, body=None, headers=None, timeout=30):
        h = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
        h.update(headers or {})
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                text = r.read().decode("utf-8")
                return r.status, (json.loads(text) if text else None)
        except urllib.error.HTTPError as e:
            text = e.read().decode("utf-8", "replace")
            try:
                payload = json.loads(text) if text else {}
            except ValueError:
                payload = {"message": text[:300]}
            return e.code, payload
        except (urllib.error.URLError, socket.timeout, ConnectionError) as e:
            raise AgentError("Supabase injoignable (%s)." % getattr(e, "reason", e))

    def _auth(self, path, body, token=None):
        headers = {"Authorization": "Bearer " + token} if token else {}
        status, data = self._http("POST", SUPABASE_URL + "/auth/v1/" + path, body, headers)
        if status >= 400:
            data = data or {}
            msg = data.get("msg") or data.get("message") or data.get("error_description") or data.get("error") or ("erreur %s" % status)
            raise AgentError(msg, data.get("error_code") or data.get("code") or status)
        return data

    def _keep(self, data):
        self.access = data["access_token"]
        self.expires = time.time() + int(data.get("expires_in") or 3600)
        self.cfg["refresh_token"] = data["refresh_token"]  # le jeton change à chaque fois
        self.cfg["agent_user"] = (data.get("user") or {}).get("id") or self.cfg.get("agent_user")
        save_config(self.cfg)

    def sign_in(self, login, password):
        self._keep(self._auth("token?grant_type=password", {"email": login_to_email(login), "password": password}))

    def sign_up(self, login, password):
        try:
            data = self._auth("signup", {"email": login_to_email(login), "password": password})
        except AgentError as e:
            if e.code in ("email_address_invalid", "email_address_not_authorized", "signup_disabled") or "invalid" in str(e).lower():
                raise AgentError(
                    "Supabase refuse de créer le compte « %s » (%s).\n"
                    "  Créez-le à la main : Supabase → Authentication → Users → Add user → Create new user,\n"
                    "  e-mail %s, le mot de passe de l'agent, cochez « Auto Confirm User ».\n"
                    "  Puis relancez demarrer-agent.bat avec le même identifiant et le même mot de passe."
                    % (login, e, login_to_email(login)), e.code)
            raise
        self._check_session(data)

    def _check_session(self, data):
        if not data.get("access_token"):
            raise AgentError("Compte créé mais Supabase attend une confirmation par e-mail : désactivez « Confirm email » "
                             "(Authentication → Sign In / Providers → Email) puis relancez --setup.")
        self._keep(data)

    def token(self):
        if self.access and self.expires - 120 > time.time():
            return self.access
        if not self.cfg.get("refresh_token"):
            raise AgentError("Agent non configuré : lancez  python forexia_agent.py --setup")
        try:
            self._keep(self._auth("token?grant_type=refresh_token", {"refresh_token": self.cfg["refresh_token"]}))
        except AgentError as e:
            if "injoignable" in str(e):
                raise
            raise AgentError("Connexion de l'agent refusée (%s) : relancez  python forexia_agent.py --setup" % e)
        return self.access

    def rest(self, method, path, body=None, prefer=None):
        headers = {"Authorization": "Bearer " + self.token()}
        if prefer:
            headers["Prefer"] = prefer
        status, data = self._http(method, SUPABASE_URL + "/rest/v1/" + path, body, headers)
        if status == 401:
            self.access = None
            headers["Authorization"] = "Bearer " + self.token()
            status, data = self._http(method, SUPABASE_URL + "/rest/v1/" + path, body, headers)
        if status >= 400:
            msg = (data or {}).get("message") or ("erreur %s" % status)
            if (data or {}).get("code") in ("PGRST205", "42P01", "42703", "PGRST202", "PGRST204") or "does not exist" in msg or "could not find" in msg.lower():
                msg = "base pas à jour : exécutez à nouveau supabase/schema.sql dans Supabase (SQL Editor)"
            raise AgentError("Supabase : " + msg)
        return data


# ---------------------------------------------------------------- MT5 (lecture seule)
def mt5_module():
    try:
        import MetaTrader5 as mt5  # noqa: N813
        return mt5
    except ImportError:
        raise AgentError("Module MetaTrader5 absent pour Python %d.%d. Il existe pour Python 3.9 à 3.13 : installez Python 3.12 "
                         "(commande  py install 3.12  ou python.org) puis relancez demarrer-agent.bat." % sys.version_info[:2], "mt5module")


def nt(x):
    """Objet MT5 (namedtuple) -> dict."""
    return x._asdict() if hasattr(x, "_asdict") else dict(x)


class Reader:
    def __init__(self, mt5, terminal=None, portable=False):
        self.mt5 = mt5
        self.terminal = terminal
        self.portable = portable
        self.ready = False

    def connect(self):
        if self.ready:
            return True
        if self.terminal and self.portable:
            ok = self.mt5.initialize(path=self.terminal, portable=True)
        else:
            ok = self.mt5.initialize(path=self.terminal) if self.terminal else self.mt5.initialize()
        if not ok:
            raise AgentError("MetaTrader 5 injoignable (%s) : MT5 est-il ouvert et connecté au compte ?" % (self.mt5.last_error(),))
        self.ready = True
        return True

    def close(self):
        if self.ready:
            try:
                self.mt5.shutdown()
            except Exception:  # noqa: BLE001
                pass
        self.ready = False

    def server_offset(self, symbols):
        """Décalage (heures) entre l'heure du serveur du courtier et UTC, d'après un prix reçu à l'instant."""
        now = time.time()
        best = None
        for s in symbols:
            t = self.mt5.symbol_info_tick(s)
            if t and t.time and (best is None or t.time > best):
                best = t.time
        if best is None:
            return None
        diff = best - now
        half_hours = round(diff / 1800.0)
        # le dernier prix doit dater de moins de 90 s (marché ouvert), sinon on ne peut pas conclure
        if abs(diff - half_hours * 1800) > 90 or abs(half_hours) > 28:
            return None
        return half_hours / 2.0

    def account(self):
        a = self.mt5.account_info()
        t = self.mt5.terminal_info()
        if a is None:
            raise AgentError("MT5 n'est connecté à aucun compte (%s)." % (self.mt5.last_error(),))
        a, t = nt(a), nt(t) if t else {}
        return {
            "login": a.get("login"), "server": a.get("server"), "company": a.get("company"), "currency": a.get("currency"),
            "leverage": a.get("leverage"), "balance": a.get("balance"), "equity": a.get("equity"), "profit": a.get("profit"),
            "margin": a.get("margin"), "marginFree": a.get("margin_free"), "marginLevel": a.get("margin_level"),
            # seuils du courtier (en % si margin_so_mode = 0) : appel de marge et clôture forcée
            "marginCall": a.get("margin_so_call") if not a.get("margin_so_mode") else None,
            "marginStopOut": a.get("margin_so_so") if not a.get("margin_so_mode") else None,
            "marginMode": MARGIN_MODES.get(a.get("margin_mode"), str(a.get("margin_mode"))),
            "tradeMode": TRADE_MODES.get(a.get("trade_mode"), str(a.get("trade_mode"))),
            "accountTradeAllowed": bool(a.get("trade_allowed")), "accountExpertAllowed": bool(a.get("trade_expert")),
            "connected": bool(t.get("connected")), "algoTrading": bool(t.get("trade_allowed")),
            "terminalBuild": t.get("build"), "terminalPath": t.get("path"),
        }

    def positions(self, offset_h):
        out = []
        for p in self.mt5.positions_get() or []:
            p = nt(p)
            out.append({
                "ticket": p.get("ticket"), "magic": p.get("magic"), "symbol": p.get("symbol"),
                "side": "achat" if p.get("type") == 0 else "vente", "volume": p.get("volume"),
                "open": p.get("price_open"), "price": p.get("price_current"), "sl": p.get("sl") or None, "tp": p.get("tp") or None,
                "profit": p.get("profit"), "swap": p.get("swap"), "at": iso(p.get("time", 0) - offset_h * 3600),
                "comment": p.get("comment") or "",
            })
        return out

    def deals(self, since_ts, offset_h):
        # MT5 compte en heure du serveur : on élargit la fenêtre de 3 jours de chaque côté
        start = max(0, int(since_ts - 3 * 86400))
        end = int(time.time() + 3 * 86400)
        rows = self.mt5.history_deals_get(start, end)
        if rows is None:
            raise AgentError("Historique MT5 illisible (%s)." % (self.mt5.last_error(),))
        return [deal_row(nt(d), offset_h) for d in rows]


def deal_row(d, offset_h):
    t = (d.get("time_msc") or d.get("time", 0) * 1000) / 1000.0
    return {
        "ticket": d.get("ticket"), "at": iso(t - offset_h * 3600), "magic": d.get("magic") or 0, "symbol": d.get("symbol") or None,
        "kind": DEAL_KINDS.get(d.get("type"), str(d.get("type"))), "entry": DEAL_ENTRIES.get(d.get("entry"), str(d.get("entry"))),
        "volume": d.get("volume"), "price": d.get("price"), "profit": d.get("profit") or 0, "swap": d.get("swap") or 0,
        "commission": d.get("commission") or 0, "fee": d.get("fee") or 0, "position_id": d.get("position_id") or None,
        "order_id": d.get("order") or None, "comment": d.get("comment") or None,
    }


# ---------------------------------------------------------------- étape 2 : lancement des plans
# Le « Pilote » est un petit EA posé une fois sur un graphique MT5. L'agent lui écrit des commandes dans le dossier
# du terminal (...\Terminal\<id>\MQL5\Files\Forexia\pilot, propre à chaque MT5) : ouvrir un graphique avec l'EA d'un plan (modèle .tpl),
# fermer un graphique. Le pilote répond par un fichier et publie la liste des graphiques toutes les 3 secondes.
PILOT_NAME = "ForexiaPilote"
PILOT_MQ5 = r'''//+------------------------------------------------------------------+
//| Pilote Forexia : ouvre et ferme les graphiques des plans à la demande de l'agent Forexia.
//| À poser UNE fois sur n'importe quel graphique (autoriser le trading algorithmique).
//| Il ne passe aucun ordre : ce sont les EA des plans qui tradent.
//+------------------------------------------------------------------+
#property copyright "Forexia"
#property version   "1.11"
#property description "Pilote Forexia : ouvre et ferme les graphiques des plans à la demande de l'agent Forexia."

#define PILOT_DIR "Forexia\\pilot\\"

struct FxPending
  {
   long     chart;
   string   id;
   string   expert;
   string   tpls;   // modèles à essayer, séparés par |
   int      k;      // modèle en cours d'essai
   datetime until;
  };
FxPending g_pend[];
ulong     g_lastState = 0;

int OnInit()
  {
   FolderCreate("Forexia", 0);
   FolderCreate("Forexia\\pilot", 0);
   FolderCreate("Forexia\\agent", 0);
   // un seul pilote par MT5 : sinon chaque commande serait exécutée deux fois (deux EA pour un même plan)
   long other = FxOtherPilot();
   if(other != 0)
     {
      PrintFormat("Pilote : un autre pilote tourne déjà sur le graphique %I64d, celui-ci s'arrête (un seul pilote par MT5).", other);
      return INIT_FAILED;
     }
   FxClaim();
   if(!EventSetMillisecondTimer(1000)) return INIT_FAILED;
   Print("Pilote Forexia démarré : en attente des commandes de l'agent Forexia.");
   FxWriteState();
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   if(GlobalVariableCheck("ForexiaPilote_chart") && (long)GlobalVariableGet("ForexiaPilote_chart") == ChartID())
      GlobalVariableDel("ForexiaPilote_chart");
  }

// Graphique d'un autre pilote encore vivant (battement de moins de 10 s), 0 sinon.
long FxOtherPilot()
  {
   if(!GlobalVariableCheck("ForexiaPilote_chart") || !GlobalVariableCheck("ForexiaPilote_beat")) return 0;
   long c = (long)GlobalVariableGet("ForexiaPilote_chart");
   if(c == ChartID()) return 0;
   if((double)TimeLocal() - GlobalVariableGet("ForexiaPilote_beat") > 10.0) return 0;
   if(ChartSymbol(c) == "") return 0;  // graphique fermé
   return c;
  }

void FxClaim()
  {
   GlobalVariableSet("ForexiaPilote_chart", (double)ChartID());
   GlobalVariableSet("ForexiaPilote_beat", (double)TimeLocal());
  }

void OnTick()
  {
  }

void OnTimer()
  {
   long other = FxOtherPilot();
   if(other != 0)
     {
      PrintFormat("Pilote : un autre pilote tourne sur le graphique %I64d, celui-ci s'arrête.", other);
      ExpertRemove();
      return;
     }
   FxClaim();
   FxCheckPending();
   string name;
   string names[];
   long h = FileFindFirst(PILOT_DIR + "cmd_*.txt", name, 0);
   if(h != INVALID_HANDLE)
     {
      do
        {
         int n = ArraySize(names);
         ArrayResize(names, n + 1);
         names[n] = name;
        }
      while(FileFindNext(h, name));
      FileFindClose(h);
     }
   for(int i = 0; i < ArraySize(names); i++)
     {
      // la commande est d'abord « prise » (renommée) : une commande n'est jamais exécutée deux fois
      string run = "run_" + IntegerToString(ChartID()) + "_" + names[i];
      if(!FileMove(PILOT_DIR + names[i], 0, PILOT_DIR + run, 0)) continue;
      FxHandle(run);
     }
   if(GetTickCount64() - g_lastState >= 3000)
     {
      FxWriteState();
      g_lastState = GetTickCount64();
     }
  }

string FxGet(const string &keys[], const string &vals[], const string key)
  {
   for(int i = 0; i < ArraySize(keys); i++)
      if(keys[i] == key) return vals[i];
   return "";
  }

void FxResult(const string id, const bool ok, const long chart, const string msg)
  {
   string tmp = PILOT_DIR + "res_" + id + ".tmp";
   int fh = FileOpen(tmp, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE) return;
   FileWriteString(fh, "ok=" + (ok ? "1" : "0") + "\n");
   FileWriteString(fh, "chart=" + IntegerToString(chart) + "\n");
   FileWriteString(fh, "msg=" + msg + "\n");
   FileClose(fh);
   FileMove(tmp, 0, PILOT_DIR + "res_" + id + ".txt", FILE_REWRITE);
  }

void FxHandle(const string name)
  {
   string path = PILOT_DIR + name;
   string keys[];
   string vals[];
   int fh = FileOpen(path, FILE_READ | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE) return;
   while(!FileIsEnding(fh))
     {
      string line = FileReadString(fh);
      int p = StringFind(line, "=");
      if(p <= 0) continue;
      int n = ArraySize(keys);
      ArrayResize(keys, n + 1);
      ArrayResize(vals, n + 1);
      keys[n] = StringSubstr(line, 0, p);
      vals[n] = StringSubstr(line, p + 1);
     }
   FileClose(fh);
   FileDelete(path);
   string id = FxGet(keys, vals, "id");
   string action = FxGet(keys, vals, "action");
   if(id == "") return;
   if(action == "ping")
     {
      FxResult(id, true, 0, "pilote " + IntegerToString(ChartID()));
      return;
     }
   if(action == "close")
     {
      long chart = StringToInteger(FxGet(keys, vals, "chart"));
      if(chart == ChartID())
        {
         FxResult(id, false, chart, "refus : graphique du pilote");
         return;
        }
      bool found = false;
      for(long c = ChartFirst(); c >= 0; c = ChartNext(c))
         if(c == chart) found = true;
      if(!found)
        {
         FxResult(id, true, chart, "graphique déjà fermé");
         return;
        }
      bool ok = ChartClose(chart);
      FxResult(id, ok, chart, ok ? "graphique fermé" : "ChartClose : erreur " + IntegerToString(GetLastError()));
      return;
     }
   if(action == "open")
     {
      string symbol = FxGet(keys, vals, "symbol");
      ENUM_TIMEFRAMES period = (ENUM_TIMEFRAMES)(int)StringToInteger(FxGet(keys, vals, "period"));
      string expert = FxGet(keys, vals, "expert");
      SymbolSelect(symbol, true);
      ResetLastError();
      long chart = ChartOpen(symbol, period);
      if(chart == 0)
        {
         FxResult(id, false, 0, "ChartOpen " + symbol + " : erreur " + IntegerToString(GetLastError()));
         return;
        }
      string tpls = FxGet(keys, vals, "template");
      if(FxGet(keys, vals, "template2") != "") tpls += "|" + FxGet(keys, vals, "template2");
      if(FxGet(keys, vals, "template3") != "") tpls += "|" + FxGet(keys, vals, "template3");
      int n = ArraySize(g_pend);
      ArrayResize(g_pend, n + 1);
      g_pend[n].chart = chart;
      g_pend[n].id = id;
      g_pend[n].expert = expert;
      g_pend[n].tpls = tpls;
      g_pend[n].k = -1;
      g_pend[n].until = 0;
      FxNextTemplate(n);
      return;
     }
   FxResult(id, false, 0, "action inconnue : " + action);
  }

// Essaie le modèle suivant de la liste ; renvoie false s'il n'y en a plus.
bool FxNextTemplate(const int i)
  {
   string parts[];
   int cnt = StringSplit(g_pend[i].tpls, '|', parts);
   while(g_pend[i].k + 1 < cnt)
     {
      g_pend[i].k++;
      string t = parts[g_pend[i].k];
      ResetLastError();
      bool ok = ChartApplyTemplate(g_pend[i].chart, t);
      PrintFormat("Pilote : modèle %s sur le graphique %I64d → %s (erreur %d)", t, g_pend[i].chart, ok ? "accepté" : "refusé", GetLastError());
      if(ok)
        {
         ChartRedraw(g_pend[i].chart);
         g_pend[i].until = TimeLocal() + 20;
         return true;
        }
     }
   return false;
  }

// L'EA d'un modèle s'attache en différé : on vérifie qu'il tourne avant de répondre, sinon on essaie le modèle suivant.
void FxCheckPending()
  {
   for(int i = ArraySize(g_pend) - 1; i >= 0; i--)
     {
      string name = ChartGetString(g_pend[i].chart, CHART_EXPERT_NAME);
      bool done = (name == g_pend[i].expert);
      bool late = (g_pend[i].until == 0 || TimeLocal() > g_pend[i].until);
      if(!done && !late) continue;
      if(!done && FxNextTemplate(i)) continue;
      if(done)
        {
         PrintFormat("Pilote : EA %s lancé sur le graphique %I64d", name, g_pend[i].chart);
         FxResult(g_pend[i].id, true, g_pend[i].chart, "EA " + name + " lancé");
        }
      else
        {
         PrintFormat("Pilote : l'EA %s ne s'est pas lancé (modèles essayés : %s)", g_pend[i].expert, g_pend[i].tpls);
         ChartClose(g_pend[i].chart);
         FxResult(g_pend[i].id, false, 0, "l'EA ne s'est lancé avec aucun des modèles essayés (EA trouvé : '" + name + "'), voir les onglets Experts et Journal de MT5");
        }
      for(int j = i; j < ArraySize(g_pend) - 1; j++) g_pend[j] = g_pend[j + 1];
      ArrayResize(g_pend, ArraySize(g_pend) - 1);
     }
  }

void FxWriteState()
  {
   string tmp = PILOT_DIR + "state.tmp";
   int fh = FileOpen(tmp, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(fh == INVALID_HANDLE) return;
   FileWriteString(fh, "time=" + IntegerToString((long)TimeGMT()) + "\n");
   FileWriteString(fh, "pilot=" + IntegerToString(ChartID()) + "\n");
   for(long c = ChartFirst(); c >= 0; c = ChartNext(c))
      FileWriteString(fh, "chart=" + IntegerToString(c) + "|" + ChartSymbol(c) + "|" + IntegerToString((int)ChartPeriod(c)) + "|" +
                      ChartGetString(c, CHART_EXPERT_NAME) + "\n");
   FileClose(fh);
   FileMove(tmp, 0, PILOT_DIR + "state.txt", FILE_REWRITE);
  }
//+------------------------------------------------------------------+
'''

PERIOD_TPL = {"M1": (0, 1), "M5": (0, 5), "M15": (0, 15), "M30": (0, 30), "H1": (1, 1), "H4": (1, 4), "D1": (2, 1), "W1": (3, 1), "MN1": (4, 1)}


def read_text_file(path):
    with open(path, "rb") as f:
        data = f.read()
    if data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff"):
        return data.decode("utf-16")
    if data.startswith(b"\xef\xbb\xbf"):
        return data[3:].decode("utf-8", "replace")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", "replace")


def kv_file(path):
    out = {}
    for line in read_text_file(path).splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def metaeditor_compile(exe, src, logf, inc):
    """Compile un .mq5 avec MetaEditor (ligne de commande passée telle quelle sous Windows)."""
    import subprocess
    if not os.path.exists(exe):
        raise AgentError("MetaEditor introuvable (%s)." % exe)
    if os.name == "nt":
        subprocess.run('"%s" /compile:"%s" /log:"%s" /inc:"%s"' % (exe, src, logf, inc), timeout=180, capture_output=True)
    else:
        subprocess.run([exe, "/compile:" + src, "/log:" + logf, "/inc:" + inc], timeout=180, capture_output=True)


class Trader:
    """Ce que l'agent fait dans MT5 à partir de l'étape 2 : compiler, lancer / fermer les graphiques par le pilote,
    fermer les positions d'un numéro magique. Il ne passe jamais d'ordre d'ouverture : ce sont les EA qui tradent."""

    def __init__(self, mt5, compiler=None):
        self.mt5 = mt5
        self.compiler = compiler or metaeditor_compile
        self.compiled = {}
        self.seq = 0

    def paths(self):
        ti = nt(self.mt5.terminal_info() or {})
        data, common, install = ti.get("data_path"), ti.get("commondata_path"), ti.get("path")
        if not data or not common:
            raise AgentError("MT5 : dossiers du terminal introuvables.")
        return {"data": data, "experts": os.path.join(data, "MQL5", "Experts", "Forexia"),
                "tpl": os.path.join(data, "MQL5", "Files", "Forexia", "tpl"), "templates": os.path.join(data, "Profiles", "Templates"),
                "pilot": os.path.join(data, "MQL5", "Files", "Forexia", "pilot"), "status": os.path.join(data, "MQL5", "Files", "Forexia", "agent"),
                "statusCommon": os.path.join(common, "Files", "Forexia", "agent"),
                "metaeditor": os.path.join(install or "", "metaeditor64.exe")}

    def compile(self, name, code):
        """Écrit Experts\\Forexia\\<name>.mq5 et le compile. Renvoie (ok, message)."""
        p = self.paths()
        os.makedirs(p["experts"], exist_ok=True)
        src = os.path.join(p["experts"], name + ".mq5")
        ex5, logf = src[:-4] + ".ex5", src[:-4] + ".log"
        key = "%x" % (hash(code) & 0xffffffffffff)
        if self.compiled.get(src) == key and os.path.exists(ex5):
            return True, ""
        body = code.lstrip("﻿").replace("\r\n", "\n").replace("\n", "\r\n")
        same = False
        if os.path.exists(src) and os.path.exists(ex5):
            try:
                same = read_text_file(src).replace("\r\n", "\n") == code.lstrip("﻿").replace("\r\n", "\n")
            except OSError:
                same = False
        if same:
            self.compiled[src] = key
            return True, ""
        with open(src, "wb") as f:
            f.write(b"\xef\xbb\xbf" + body.encode("utf-8"))
        for x in (ex5, logf):
            if os.path.exists(x):
                os.remove(x)
        started = time.time()
        self.compiler(p["metaeditor"], src, logf, os.path.join(p["data"], "MQL5"))
        lines = [ln.strip() for ln in (read_text_file(logf).splitlines() if os.path.exists(logf) else []) if ln.strip()]
        errors = [ln for ln in lines if re.search(r":\s*(error|erreur)\s*\d*\s*:", ln, re.I)]
        if os.path.exists(ex5) and os.path.getmtime(ex5) >= started - 2 and not errors:
            self.compiled[src] = key
            return True, ""
        return False, (errors[0] if errors else "compilation de %s impossible (journal : %s)" % (name, logf))[:300]

    # -- pilote
    def pilot_state(self):
        f = os.path.join(self.paths()["pilot"], "state.txt")
        if not os.path.exists(f):
            return {"alive": False, "charts": {}}
        charts, pilot = {}, None
        for line in read_text_file(f).splitlines():
            if line.startswith("chart="):
                parts = line[6:].split("|")
                if len(parts) >= 4:
                    charts[parts[0]] = {"symbol": parts[1], "period": parts[2], "expert": parts[3]}
            elif line.startswith("pilot="):
                pilot = line[6:].strip()
        return {"alive": time.time() - os.path.getmtime(f) < 20, "charts": charts, "pilotChart": pilot}

    def pilot_cmd(self, action, timeout=30, **kw):
        folder = self.paths()["pilot"]
        os.makedirs(folder, exist_ok=True)
        self.seq += 1
        cid = "%d_%d" % (int(time.time() * 1000), self.seq)
        lines = ["id=" + cid, "action=" + action] + ["%s=%s" % (k, v) for k, v in kw.items()]
        tmp = os.path.join(folder, "cmd_%s.tmp" % cid)
        with open(tmp, "w", encoding="cp1252", errors="replace", newline="\r\n") as f:
            f.write("\n".join(lines) + "\n")
        os.replace(tmp, os.path.join(folder, "cmd_%s.txt" % cid))
        res = os.path.join(folder, "res_%s.txt" % cid)
        end = time.time() + timeout
        while time.time() < end:
            if os.path.exists(res):
                time.sleep(0.05)
                r = kv_file(res)
                os.remove(res)
                return {"ok": r.get("ok") == "1", "chart": r.get("chart"), "msg": r.get("msg", "")}
            time.sleep(0.25)
        cmdf = os.path.join(folder, "cmd_%s.txt" % cid)
        if os.path.exists(cmdf):
            os.remove(cmdf)
        raise AgentError("Le pilote ne répond pas (ForexiaPilote est-il posé sur un graphique, trading algo autorisé ?).")

    def write_template(self, magic, expert, symbol, timeframe, digits, inputs):
        ptype, psize = PERIOD_TPL.get(timeframe.replace("PERIOD_", ""), (2, 1))
        inp = "\n".join("%s=%s" % (k, ("true" if v else "false") if isinstance(v, bool) else v) for k, v in inputs.items())
        text = """<chart>
symbol=%s
period_type=%d
period_size=%d
digits=%d
tick_size=0.000000
scale_fix=0
scale=8
mode=1
fore=0
grid=0
volume=0
scroll=1
shift=1
shift_size=20
ohlc=1
one_click=0
bidline=1
tradelines=1
windows_total=1

<expert>
name=%s
path=Experts\\Forexia\\%s.ex5
expertmode=5
<inputs>
%s
</inputs>
</expert>

<window>
height=100.000000
objects=0

<indicator>
name=Main
path=
apply=1
show_data=1
scale_inherit=0
scale_line=0
scale_line_percent=50
scale_line_value=0.000000
scale_fix_min=0
scale_fix_min_val=0.000000
scale_fix_max=0
scale_fix_max_val=0.000000
expertmode=0
fixed_height=-1
</indicator>
</window>
</chart>
""" % (symbol, ptype, psize, digits, expert, expert, inp)
        data = b"\xff\xfe" + text.replace("\n", "\r\n").encode("utf-16-le")
        p = self.paths()
        name = "forexia_plan_%d.tpl" % magic
        for folder in (p["tpl"], p["templates"]):
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, name), "wb") as f:
                f.write(data)
        return ["\\Files\\Forexia\\tpl\\" + name, name, "Files\\Forexia\\tpl\\" + name]

    def mt5_logs(self, words, since, limit=6):
        """Lignes des journaux de MT5 (Journal et Experts) écrites depuis since et contenant un des mots."""
        p, out = self.paths(), []
        day = time.strftime("%Y%m%d")
        for folder in (os.path.join(p["data"], "logs"), os.path.join(p["data"], "MQL5", "Logs")):
            f = os.path.join(folder, day + ".log")
            try:
                if not os.path.exists(f) or os.path.getmtime(f) < since - 5:
                    continue
                for line in read_text_file(f).splitlines()[-400:]:
                    low = line.lower()
                    if any(w.lower() in low for w in words):
                        out.append(re.sub(r"\s+", " ", line.strip())[:220])
            except OSError:
                continue
        return out[-limit:]

    def mt5_lines_since(self, since, limit=14):
        """Toutes les lignes des onglets Journal et Experts de MT5 écrites depuis since (heure du PC), celles du Pilote en dernier."""
        p, own, other = self.paths(), [], []
        day = time.strftime("%Y%m%d", time.localtime(since))
        lt = time.localtime(since)
        t0 = lt.tm_hour * 3600 + lt.tm_min * 60 + lt.tm_sec - 2
        for folder in (os.path.join(p["data"], "logs"), os.path.join(p["data"], "MQL5", "Logs")):
            f = os.path.join(folder, day + ".log")
            try:
                if not os.path.exists(f):
                    continue
                for line in read_text_file(f).splitlines()[-600:]:
                    m = re.search(r"\b(\d\d):(\d\d):(\d\d)\.\d+\s", line)
                    if not m or int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3)) < t0:
                        continue
                    txt = re.sub(r"\s+", " ", line.strip())[:240]
                    (own if "ForexiaPilote" in line else other).append(txt)
            except OSError:
                continue
        return (other[-limit:] + own[-4:])[:limit]

    def ea_file(self, expert):
        return os.path.join(self.paths()["experts"], expert + ".ex5")

    def ea_status(self, magic):
        p = self.paths()
        f = os.path.join(p["status"], "ea_%d.txt" % magic)
        if not os.path.exists(f):  # EA généré avant la version 2.1 : dossier commun
            f = os.path.join(p["statusCommon"], "ea_%d.txt" % magic)
        if not os.path.exists(f):
            return None
        s = kv_file(f)
        s["age"] = time.time() - os.path.getmtime(f)
        return s

    def symbol_for(self, pair):
        base = re.sub(r"[^A-Za-z0-9]", "", pair or "").upper()
        if not base:
            return None
        if self.mt5.symbol_info(base) is not None:
            self.mt5.symbol_select(base, True)
            return base
        cands = sorted((x.name for x in (self.mt5.symbols_get("*" + base + "*") or [])), key=lambda n: (not n.upper().startswith(base), len(n)))
        if cands:
            self.mt5.symbol_select(cands[0], True)
            return cands[0]
        return None

    def close_positions(self, magic):
        """Ferme toutes les positions d'un numéro magique. Renvoie la liste des erreurs."""
        mt5, errors = self.mt5, []
        for p in self.mt5.positions_get() or []:
            p = nt(p)
            if int(p.get("magic") or 0) != int(magic):
                continue
            tick = mt5.symbol_info_tick(p["symbol"])
            if tick is None:
                errors.append("%s : pas de prix" % p["symbol"])
                continue
            buy = p.get("type") == 0
            done = False
            last = None
            for filling in (mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN):
                req = {"action": mt5.TRADE_ACTION_DEAL, "position": p["ticket"], "symbol": p["symbol"], "volume": p["volume"],
                       "type": mt5.ORDER_TYPE_SELL if buy else mt5.ORDER_TYPE_BUY, "price": tick.bid if buy else tick.ask,
                       "deviation": 30, "magic": int(magic), "comment": "Forexia arret", "type_time": mt5.ORDER_TIME_GTC, "type_filling": filling}
                r = mt5.order_send(req)
                last = r
                if r is not None and r.retcode == mt5.TRADE_RETCODE_DONE:
                    done = True
                    break
            if not done:
                errors.append("position %s : %s" % (p["ticket"], getattr(last, "comment", None) or mt5.last_error()))
        return errors


STATUS_RUNNING = ("en cours", "démarrage", "pause", "arrêt")


class PlanManager:
    """Fait correspondre MT5 aux activations auto de la machine (demandé : run / pause / stop)."""

    def __init__(self, agent, trader):
        self.agent, self.trader = agent, trader
        self.ea_cache = {}  # plan_id -> (updated_at, ea)
        self.pilot_ok = None
        self.pilot_logged = None

    def ensure_pilot(self):
        if self.pilot_ok:
            return True, ""
        try:
            ok, msg = self.trader.compile(PILOT_NAME, PILOT_MQ5)
        except Exception as e:  # noqa: BLE001  MetaEditor introuvable, dossier protégé…
            ok, msg = False, str(e)
        self.pilot_ok = ok
        return ok, msg

    def plan_eas(self, plan_ids):
        if not plan_ids:
            return {}
        cloud = self.agent.cloud
        ids = ",".join('"%s"' % x.replace('"', "") for x in plan_ids)
        heads = cloud.rest("GET", "plan_eas?select=plan_id,updated_at&plan_id=in.(%s)" % urllib.parse.quote(ids, safe=',"'))
        out = {}
        for h in heads or []:
            pid = h["plan_id"]
            cached = self.ea_cache.get(pid)
            if not cached or cached[0] != h["updated_at"]:
                row = cloud.rest("GET", "plan_eas?select=ea,updated_at&plan_id=eq." + urllib.parse.quote(pid, safe=""))
                if row:
                    self.ea_cache[pid] = (row[0]["updated_at"], row[0]["ea"])
            if pid in self.ea_cache:
                out[pid] = self.ea_cache[pid][1]
        return out

    def report(self, a, status, reason, state, stop=False):
        name = a.get("label") or a.get("plan_id") or "plan"
        if status in ("attente", "à valider"):
            state.setdefault("waitSince", time.time())
            if time.time() - state["waitSince"] > 1800 and state.get("waitAlert") != reason:
                self.agent.alert("plan:%s:wait:%d" % (a["id"], int(state["waitSince"])) + ":" + str(abs(hash(reason)) % 10**8), "plan", "warn",
                                 "Plan bloqué depuis 30 min : " + name, reason or "", a["id"])
                state["waitAlert"] = reason
        else:
            state.pop("waitSince", None)
            state.pop("waitAlert", None)
        prev = a.get("status")
        if status != prev:
            acc = state.get("account") or {}
            if status == "en cours":
                self.agent.alert("plan:%s:start:%s" % (a["id"], state.get("startedAt") or int(time.time())), "plan", "info", "Plan lancé : " + name,
                                 "%s sur %s, compte %s, capital %s, numéro magique %s." % (state.get("expert"), state.get("symbol"), acc.get("login"), a.get("capital"), a.get("magic")), a["id"])
            elif status == "arrêté":
                bad = "Perte maximale" in (reason or "")
                self.agent.alert("plan:%s:stop:%d" % (a["id"], int(time.time())), "plan", "bad" if bad else "info",
                                 ("Perte maximale atteinte : " if bad else "Plan arrêté : ") + name, reason or "", a["id"])
            elif status == "erreur":
                self.agent.alert("plan:%s:err:%d" % (a["id"], abs(hash(reason)) % 10**8), "plan", "bad", "Plan en erreur : " + name, reason or "", a["id"])
        old_state = a.get("agent_state") or {}
        if a.get("status") == status and (a.get("reason") or "") == (reason or "") and old_state == state and not stop:
            return
        self.agent.cloud.rest("POST", "rpc/agent_report", {"p_id": a["id"], "p_status": status, "p_reason": reason or "", "p_state": state, "p_stop": bool(stop)})
        if a.get("status") != status or (a.get("reason") or "") != (reason or ""):
            log("Plan %s (n° %s) : %s%s" % (a.get("label") or a.get("plan_id"), a.get("magic"), status, (" — " + reason) if reason else ""))

    def run(self, acc, positions):
        cloud, mid = self.agent.cloud, self.agent.mid
        # le pilote d'abord : il doit apparaître dans MT5 même si la base n'est pas encore à jour
        pilot_built, pilot_msg = self.ensure_pilot()
        if pilot_built and not self.pilot_logged:
            log("Pilote prêt : dans MT5, Navigateur → Expert Advisors → Forexia → ForexiaPilote (clic droit → Actualiser si besoin).")
            self.pilot_logged = True
        elif not pilot_built and pilot_msg != self.pilot_logged:
            log("⚠ Pilote non compilé : " + pilot_msg)
            self.pilot_logged = pilot_msg
        acts = cloud.rest("GET", "activations?select=*&mode=eq.auto&machine_id=eq." + mid + "&order=started_at.asc") or []
        rows = cloud.rest("GET", "machine_settings?select=*&machine_id=eq." + mid) or []
        settings = rows[0] if rows else {}
        self.maybe_update(settings)
        pilot = self.trader.pilot_state()
        info = {"pilot": pilot["alive"], "pilotBuilt": pilot_built, "pilotError": "" if pilot_built else pilot_msg, "plans": len(acts)}
        # graphiques de plans qui n'ont plus d'activation : on les ferme (les positions restent, visibles dans l'admin)
        # (seulement ceux que CET agent a ouverts : jamais ceux d'un autre agent ou posés à la main)
        known = {str((a.get("agent_state") or {}).get("chart")) for a in acts}
        opened = self.agent.cfg.get("opened") or []
        for cid, ch in pilot["charts"].items():
            if cid in opened and ch["expert"].startswith("FxPlan_") and cid not in known and pilot["alive"]:
                try:
                    self.trader.pilot_cmd("close", chart=cid)
                    log("Graphique %s (%s) fermé : plus aucune activation ne le demande." % (cid, ch["expert"]))
                except AgentError as e:
                    log("⚠ " + str(e))
        # un même EA de plan sur plusieurs graphiques (commande exécutée deux fois, MT5 qui rouvre ses graphiques…) :
        # on garde celui de l'activation et on ferme les autres (les positions restent, gérées par l'EA gardé)
        if pilot["alive"]:
            for a in acts:
                ast = a.get("agent_state") or {}
                c0, ex = str(ast.get("chart") or ""), ast.get("expert")
                if not ex or c0 not in pilot["charts"] or pilot["charts"][c0]["expert"] != ex:
                    continue
                for cid, ch in list(pilot["charts"].items()):
                    if cid != c0 and cid not in known and ch["expert"] == ex:
                        try:
                            self.trader.pilot_cmd("close", chart=cid)
                            log("Doublon : l'EA %s tournait aussi sur le graphique %s (en plus du %s) : graphique fermé." % (ex, cid, c0))
                            self.agent.alert("plan:%s:dup:%s" % (a["id"], cid), "plan", "warn", "EA en double fermé : " + (a.get("label") or a.get("plan_id") or "plan"),
                                             "L'EA du plan tournait sur deux graphiques MT5 (%s et %s). Le doublon a été fermé ; vérifiez les positions du plan." % (c0, cid), a["id"])
                        except AgentError as e:
                            log("⚠ " + str(e))
        live = [c for c in opened if c in pilot["charts"]] if pilot["alive"] else opened
        if live != opened:
            self.agent.cfg["opened"] = live
            save_config(self.agent.cfg)
        wanted = {a["plan_id"] for a in acts if a.get("desired") == "run" and a.get("plan_id")}
        eas = self.plan_eas(sorted(wanted))
        for a in acts:
            try:
                self.one(a, acc, positions, settings, pilot, eas, acts)
            except AgentError as e:
                state = dict(a.get("agent_state") or {}, errorAt=time.time())
                self.report(a, "erreur", str(e), state)
            except Exception as e:  # noqa: BLE001  une activation ne doit pas bloquer les autres
                state = dict(a.get("agent_state") or {}, errorAt=time.time())
                self.report(a, "erreur", "Erreur de l'agent : %s" % e, state)
        return info

    def maybe_update(self, settings):
        """Mise à jour demandée depuis la page admin (machine_settings.update_request) : lance mettre-a-jour-agents.bat,
        qui télécharge la dernière version, arrête puis relance tous les agents du PC."""
        req = settings.get("update_request")
        if not req or req == self.agent.cfg.get("updateDone"):
            return False
        self.agent.cfg["updateDone"] = req
        save_config(self.agent.cfg)
        try:
            t = dt.datetime.fromisoformat(str(req).replace("Z", "+00:00")).timestamp()
        except ValueError:
            t = 0
        if time.time() - t > 1800:
            return False  # demande trop ancienne (agent réinstallé, PC éteint…) : ignorée
        bat = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mettre-a-jour-agents.bat")
        if os.name != "nt" or not os.path.exists(bat):
            log("⚠ Mise à jour demandée depuis l'admin, mais %s est introuvable : mettez-le à côté de forexia_agent.py." % bat)
            self.agent.alert("update:%s" % req, "machine", "warn", "Mise à jour de l'agent impossible",
                             "Le fichier mettre-a-jour-agents.bat est absent du dossier de l'agent sur ce PC : placez-le à côté de forexia_agent.py.")
            return False
        lock = bat + ".lock"
        if os.path.exists(lock) and time.time() - os.path.getmtime(lock) < 300:
            log("Mise à jour déjà en cours (lancée par un autre agent de ce PC).")
            return False
        with open(lock, "w") as f:
            f.write(str(time.time()))
        log("Mise à jour demandée depuis l'admin : lancement de mettre-a-jour-agents.bat (les agents vont redémarrer).")
        import subprocess
        subprocess.Popen('start "Mise a jour Forexia" /min cmd /c ""%s" /auto"' % bat, shell=True, cwd=os.path.dirname(bat),
                         creationflags=0x00000008 | 0x00000200)  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        return True

    def one(self, a, acc, positions, settings, pilot, eas, acts):
        tr = self.trader
        st = dict(a.get("agent_state") or {})
        magic = int(a["magic"])
        chart = str(st.get("chart") or "")
        ch = pilot["charts"].get(chart) if chart else None
        on_chart = bool(ch and st.get("expert") and ch["expert"] == st.get("expert"))
        mine = [p for p in positions if int(p.get("magic") or 0) == magic]
        eas_now = tr.ea_status(magic)
        if eas_now:
            st["ea"] = {k: eas_now.get(k) for k in ("equity", "tradeAllowed", "symbol")}
            skipped = int(eas_now.get("lotsSkipped") or 0)
            if skipped > int(st.get("lotsSeen") or 0):
                self.agent.alert("plan:%s:lots:%d" % (a["id"], skipped), "plan", "warn", "Ordre trop petit : " + (a.get("label") or a.get("plan_id") or "plan"),
                                 "L'EA n'a pas pu ouvrir de position : la taille calculée sur le capital du plan (%s) est inférieure au minimum du courtier (0,01 lot). "
                                 "Augmentez le capital du plan ou le levier du FX." % a.get("capital"), a["id"])
            st["lotsSeen"] = skipped
        if not on_chart and pilot["alive"] and st.get("expert") and a.get("desired") == "run":
            # MT5 redémarré : il rouvre ses graphiques avec leurs EA, mais sous de nouveaux numéros. On reprend le graphique
            # qui fait déjà tourner l'EA du plan au lieu d'en ouvrir un second (deux EA pour un même plan).
            claimed = {str((x.get("agent_state") or {}).get("chart")) for x in acts if x.get("id") != a.get("id")}
            same = [cid for cid, c in pilot["charts"].items() if c["expert"] == st["expert"] and cid not in claimed]
            if same:
                log("Plan n° %d : EA %s retrouvé sur le graphique %s (au lieu du %s) : repris, pas de relance." % (magic, st["expert"], same[0], chart or "?"))
                chart = same[0]
                st["chart"], ch, on_chart = chart, pilot["charts"][chart], True
                opened = self.agent.cfg.setdefault("opened", [])
                if chart not in opened:
                    opened.append(chart)
                    save_config(self.agent.cfg)
        if a.get("desired") == "stop" and a.get("status") == "arrêté" and not on_chart:
            return None  # plan terminé : plus rien à faire
        # plan lié à un compte : si ce MT5 est connecté à un autre compte, on ne touche à rien (sauf retirer l'EA)
        want = (a.get("data") or {}).get("account") or st.get("account") or {}
        if want.get("login") and acc.get("login") and str(want["login"]) != str(acc.get("login")):
            if on_chart:
                tr.pilot_cmd("close", chart=chart)
                st.pop("chart", None)
            reason = "MT5 est connecté au compte %s (%s) ; ce plan est lié au compte %s (%s)" % (
                acc.get("login"), acc.get("server") or "?", want["login"], want.get("server") or "?")
            status = {"pause": "pause", "stop": "arrêt"}.get(a.get("desired"), "attente")
            return self.report(a, status, reason, st)
        # fermeture des positions demandée (bouton « Fermer les positions »)
        if a.get("close_at") and st.get("closeDone") != a["close_at"]:
            errs = tr.close_positions(magic) if mine else []
            if errs:
                return self.report(a, a.get("status") or "en cours", "Fermeture des positions : " + "; ".join(errs[:3]), st)
            st["closeDone"] = a["close_at"]
            log("Positions du plan n° %d fermées à la demande." % magic)
            mine = []
        if mine or magic in self.agent.traded:
            st["traded"] = True
        desired = a.get("desired") or "run"
        pause_refused = desired == "pause" and st.get("traded") and a.get("status") != "pause"
        if pause_refused:
            desired = "run"  # règle : pas de pause après le premier trade (ni par le client, ni par l'admin)
        if desired in ("stop", "pause"):
            st.pop("starts", None)  # Pause puis Reprendre repart de zéro
            st.pop("errorAt", None)
            if on_chart:
                r = tr.pilot_cmd("close", chart=chart)
                if not r["ok"]:
                    return self.report(a, "arrêt" if desired == "stop" else "pause", "Fermeture du graphique : " + r["msg"], st)
                st.pop("chart", None)
            if desired == "pause":
                return self.report(a, "pause", "Positions conservées (%d ouverte(s))" % len(mine) if mine else "", st)
            errs = tr.close_positions(magic) if mine else []
            if errs:
                return self.report(a, "arrêt", "Fermeture des positions : " + "; ".join(errs[:3]), st)
            reason = a.get("reason") if a.get("status") == "arrêté" else (st.get("haltReason") or "Arrêté à la demande")
            return self.report(a, "arrêté", reason, st)
        # le plan doit tourner
        if eas_now and eas_now.get("halted") == "1" and st.get("chart"):
            if on_chart:
                tr.pilot_cmd("close", chart=chart)
            st.pop("chart", None)
            st["haltReason"] = "Perte maximale atteinte : l'EA a fermé ses positions et s'est arrêté"
            return self.report(a, "arrêté", st["haltReason"], st, stop=True)
        if on_chart:
            new = (eas.get(a.get("plan_id")) or {}).get("hash")
            if new and st.get("eaHash") and new != st["eaHash"]:
                self.agent.alert("plan:%s:newea:%s" % (a["id"], new), "plan", "info", "Nouvelle version de l'EA : " + (a.get("label") or a.get("plan_id") or "plan"),
                                 "Le plan tourne avec l'ancienne version. Pour passer à la nouvelle : Pause puis Reprendre.", a["id"])
            reason = "Pause refusée : le plan a déjà passé son premier trade" if pause_refused else ""
            if eas_now and eas_now.get("tradeAllowed") == "0":
                reason = "L'EA n'a pas l'autorisation de trader : activez « Trading algo » dans MT5"
            elif not acc.get("connected"):
                reason = "MT5 n'est pas connecté au courtier"
            return self.report(a, "en cours", reason, st)
        if st.get("chart"):
            # l'EA a disparu (graphique fermé à la main, MT5 redémarré, EA arrêté par MT5…) : relance limitée
            seen = ("graphique %s : %s" % (chart, "EA « %s »" % ch["expert"] if ch["expert"] else "aucun EA")) if ch else "graphique %s fermé" % chart
            started = st.get("startedAt")
            try:
                t0 = dt.datetime.strptime(started, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=dt.timezone.utc).timestamp() if started else time.time() - 3600
            except ValueError:
                t0 = time.time() - 3600
            why = tr.mt5_logs([st.get("expert") or "FxPlan_", "removed", "deinit", "uninit", "failed", "chart"], t0 - 5)
            log("Plan n° %d : l'EA ne tourne plus (%s), relance." % (magic, seen))
            for d in why:
                log("   MT5 : " + d)
            st["lastGone"] = (seen + (" | " + " / ".join(why) if why else ""))[:600]
            st.pop("chart", None)
        starts = [t for t in st.get("starts", []) if time.time() - t < 3600]
        st["starts"] = starts
        if len(starts) >= 3:
            return self.report(a, "erreur", ("L'EA du plan a quitté son graphique 3 fois en une heure (dernière fois : %s). Vérifiez l'onglet Experts de MT5, puis Pause et Reprendre" % (st.get("lastGone") or "?"))[:900], st)
        if a.get("status") == "erreur" and time.time() - (st.get("errorAt") or 0) < 300:
            return None  # nouvel essai 5 minutes après une erreur
        # conditions
        why = self.conditions(a, acc, settings, pilot, eas, acts)
        if why:
            status, reason = why
            return self.report(a, status, reason, st)
        ea = eas[a["plan_id"]]
        expert = "FxPlan_" + str(ea.get("hash") or "x")[:8]
        ok, msg = tr.compile(expert, ea["code"])
        if not ok:
            st["errorAt"] = time.time()
            return self.report(a, "erreur", "Compilation de l'EA : " + msg, st)
        symbol = tr.symbol_for(ea.get("pair"))
        info = tr.mt5.symbol_info(symbol)
        digits = getattr(info, "digits", 5) if info is not None else 5
        tf = str(ea.get("timeframe") or "PERIOD_D1")
        period = getattr(tr.mt5, "TIMEFRAME_" + tf.replace("PERIOD_", ""), None)
        if period is None:
            return self.report(a, "erreur", "Unité de temps inconnue : " + tf, dict(st, errorAt=time.time()))
        data = a.get("data") or {}
        inputs = {"InpMagic": magic, "InpPlanId": str(a.get("plan_id") or "")[:20], "InpPlanCapital": float(a.get("capital") or 0),
                  "InpPlanMaxLossPct": float(data.get("maxLossPct") or 50), "InpAllowRealAccount": bool(settings.get("allow_real"))}
        tpl, tpl2, tpl3 = tr.write_template(magic, expert, symbol, tf, digits, inputs)
        self.report(a, "démarrage", "Ouverture de l'EA sur %s" % symbol, st)
        a["status"], a["reason"], a["agent_state"] = "démarrage", "Ouverture de l'EA sur %s" % symbol, dict(st)
        t0 = time.time()
        r = tr.pilot_cmd("open", timeout=90, symbol=symbol, period=period, template=tpl, template2=tpl2, template3=tpl3, expert=expert)
        if not r["ok"]:
            st["errorAt"] = time.time()
            ex5 = tr.ea_file(expert)
            detail = [] if os.path.exists(ex5) else ["fichier %s absent" % ex5]
            detail += tr.mt5_lines_since(t0) or tr.mt5_logs([expert, "template", "modèle", "expert", "cannot", "failed", "error"], t0)
            for d in detail:
                log("   MT5 : " + d)
            st["launchLog"] = detail[:14]
            return self.report(a, "erreur", ("Lancement par le pilote : " + r["msg"] + (" | Journal MT5 : " + " / ".join(detail) if detail else ""))[:900], st)
        starts.append(time.time())  # seuls les lancements réussis comptent (EA disparu ensuite = arrêt)
        self.agent.cfg.setdefault("opened", []).append(str(r["chart"]))
        save_config(self.agent.cfg)
        st.update(chart=r["chart"], expert=expert, symbol=symbol, eaHash=ea.get("hash"), startedAt=utc_now_iso(),
                  account={"login": acc.get("login"), "server": acc.get("server")})
        st.pop("errorAt", None)
        st.pop("haltReason", None)
        log("Plan %s lancé : %s sur %s, numéro magique %d, capital %s." % (a.get("label") or a.get("plan_id"), expert, symbol, magic, a.get("capital")))
        return self.report(a, "en cours", "", st)

    def conditions(self, a, acc, settings, pilot, eas, acts):
        if settings.get("halt"):
            return "attente", "Arrêt d'urgence actif (page admin)"
        if settings.get("manual_validation") and not a.get("approved_at"):
            return "à valider", "En attente de validation dans la page admin"
        if not acc.get("connected"):
            return "attente", "MT5 n'est pas connecté au courtier"
        if not acc.get("algoTrading"):
            return "attente", "Trading algorithmique désactivé dans MT5 (bouton « Trading algo »)"
        if acc.get("accountExpertAllowed") is False:
            return "attente", "Le courtier n'autorise pas les EA sur ce compte"
        if acc.get("tradeMode") == "réel" and not settings.get("allow_real"):
            return "attente", "Compte réel : lancement non autorisé (page admin → « Autoriser le compte réel »)"
        if acc.get("marginMode") != "hedging":
            return "attente", "Compte en mode %s : un compte « hedging » est nécessaire" % acc.get("marginMode")
        if not self.pilot_ok:
            return "attente", "Pilote non compilé : vérifiez que MetaEditor est installé avec MT5"
        if not pilot["alive"]:
            return "attente", "Pilote absent : glissez « ForexiaPilote » (Navigateur → Expert Advisors → Forexia) sur un graphique MT5"
        ea = eas.get(a.get("plan_id"))
        if not ea or not ea.get("code"):
            return "attente", "EA du plan absent : republiez le plan (⭐ Mettre en avant) dans Forexia"
        cap = float(a.get("capital") or 0)
        if cap <= 0:
            return "attente", "Capital du plan non renseigné"
        busy = sum(float(x.get("capital") or 0) for x in acts if x["id"] != a["id"] and x.get("status") in STATUS_RUNNING and x.get("desired") != "stop")
        free = float(acc.get("equity") or 0) - busy
        if cap > free + 1e-6:
            return "attente", "Capital insuffisant : %.2f %s disponibles sur le compte pour %.2f demandés" % (max(0, free), acc.get("currency") or "", cap)
        if not self.trader.symbol_for(ea.get("pair")):
            return "attente", "Symbole %s introuvable chez le courtier" % ea.get("pair")
        return None


# ---------------------------------------------------------------- agent
class Agent:
    def __init__(self, cfg, cloud, reader, interval=30, trader=None):
        self.cfg, self.cloud, self.reader, self.interval = cfg, cloud, reader, interval
        self.plans = PlanManager(self, trader or Trader(reader.mt5))
        self.plans_err = None
        self.sent = {}  # ticket -> empreinte déjà envoyée
        self.traded = set()  # numéros magiques qui ont déjà passé au moins un trade
        self.last_snap = None
        self.last_err = None
        self.claimed = None
        self.code_shown = (None, 0)

    @property
    def mid(self):
        return self.cfg["machine_id"]

    def offset(self, positions_symbols):
        off = None
        try:
            off = self.reader.server_offset(list(positions_symbols) + ["EURUSD", "GBPUSD", "USDJPY", "XAUUSD"])
        except Exception:  # noqa: BLE001
            off = None
        if off is not None and off != self.cfg.get("server_offset_h"):
            self.cfg["server_offset_h"] = off
            save_config(self.cfg)
            log("Heure du serveur du courtier : UTC%+g" % off)
        return self.cfg.get("server_offset_h", 0), self.cfg.get("server_offset_h") is not None

    def sync_deals(self, offset_h):
        since = self.cfg.get("deals_since_ts")
        if since is None:
            since = time.time() - self.cfg.get("history_days", 365) * 86400
        rows = self.reader.deals(since, offset_h)
        self.traded.update(int(r["magic"]) for r in rows if r.get("magic") and r.get("kind") in ("achat", "vente"))
        fresh = []
        for r in rows:
            key = json.dumps(r, sort_keys=True)
            if self.sent.get(r["ticket"]) != key:
                fresh.append((r, key))
        for i in range(0, len(fresh), 500):
            part = fresh[i:i + 500]
            body = [dict(r, machine_id=self.mid) for r, _ in part]
            self.cloud.rest("POST", "trade_ops?on_conflict=machine_id,ticket", body, "resolution=merge-duplicates,return=minimal")
            for r, key in part:
                self.sent[r["ticket"]] = key
        if rows:
            latest = max(dt.datetime.strptime(r["at"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=dt.timezone.utc).timestamp() for r in rows)
            if latest > (self.cfg.get("deals_since_ts") or 0):
                self.cfg["deals_since_ts"] = latest
                save_config(self.cfg)
        elif self.cfg.get("deals_since_ts") is None:
            self.cfg["deals_since_ts"] = time.time() - 86400
            save_config(self.cfg)
        return len(fresh)

    def snapshot(self, acc, positions):
        now = time.time()
        slot = int(now // (SNAP_MINUTES * 60)) * SNAP_MINUTES * 60
        if self.last_snap == slot:
            return False
        by_magic = {}
        for p in positions:
            m = str(p["magic"] or 0)
            x = by_magic.setdefault(m, {"floating": 0.0, "positions": 0, "volume": 0.0})
            x["floating"] = round(x["floating"] + (p["profit"] or 0) + (p["swap"] or 0), 2)
            x["positions"] += 1
            x["volume"] = round(x["volume"] + (p["volume"] or 0), 2)
        data = {"balance": acc.get("balance"), "equity": acc.get("equity"), "margin": acc.get("margin"), "marginLevel": acc.get("marginLevel"),
                "currency": acc.get("currency"), "byMagic": by_magic}
        self.cloud.rest("POST", "trade_snaps?on_conflict=machine_id,at", [{"machine_id": self.mid, "at": iso(slot), "data": data}],
                        "resolution=merge-duplicates,return=minimal")
        self.last_snap = slot
        return True

    def alert(self, key, kind, level, title, body="", activation=None):
        """Alerte pour la page admin (et l'e-mail si configuré). Une même clé n'est enregistrée qu'une fois."""
        try:
            self.cloud.rest("POST", "rpc/agent_alert", {"p_key": key, "p_kind": kind, "p_level": level, "p_title": title[:200],
                                                        "p_body": (body or "")[:2000], "p_activation": activation, "p_machine": self.mid})
        except AgentError as e:
            if not getattr(self, "_alert_warned", False):
                log("⚠ Alertes indisponibles (%s) : exécutez à nouveau supabase/schema.sql." % e)
                self._alert_warned = True

    def margin_watch(self, acc):
        """Alerte de marge par rapport à l'appel de marge du courtier, une seule fois par franchissement de seuil
        (avertissement sous 1,5 × l'appel, critique sous 1,2 ×), puis une fois au retour à la normale."""
        call = float(acc.get("marginCall") or 0) or 100.0
        stop = float(acc.get("marginStopOut") or 0) or None
        ml, used = float(acc.get("marginLevel") or 0), float(acc.get("margin") or 0)
        prev = self.cfg.get("marginAlert") or "ok"
        if used <= 0 or ml <= 0:
            lvl = "ok"
        elif ml < call * 1.2 or (prev == "bad" and ml < call * 1.3):
            lvl = "bad"
        elif ml < call * 1.5 or (prev in ("warn", "bad") and ml < call * 1.6):
            lvl = "warn"  # (un peu d'écart avant de revenir à la normale : pas d'alertes en rafale autour d'un seuil)
        else:
            lvl = "ok"
        if lvl == prev:
            return
        rank = {"ok": 0, "warn": 1, "bad": 2}
        self.cfg["marginAlert"] = lvl
        save_config(self.cfg)
        detail = "Compte %s : valeur %s %s, marge utilisée %s. Appel de marge du courtier à %d %%%s." % (
            acc.get("login"), acc.get("equity"), acc.get("currency"), acc.get("margin"), call, ", clôture forcée à %d %%" % stop if stop else "")
        if rank[lvl] > rank[prev]:
            room = max(0.0, 1 - call / ml) * 100 if ml else 0
            self.alert("margin:%s:%d" % (lvl, int(time.time())), "marge", lvl,
                       "Niveau de marge %s : %d %%" % ("critique" if lvl == "bad" else "bas", ml),
                       detail + " Une baisse d'environ %d %% de la valeur du compte déclencherait l'appel de marge (plus de nouvelle position possible)." % room)
        elif lvl == "ok":
            self.alert("margin:ok:%d" % int(time.time()), "marge", "info", "Niveau de marge revenu à la normale : %s" % ("%d %%" % ml if ml else "aucune position"), detail)

    def heartbeat(self, info, positions=None):
        body = {"info": info, "seen_at": utc_now_iso()}
        if positions is not None:
            body["positions"] = positions
        self.cloud.rest("PATCH", "machines?id=eq." + self.mid, body, "return=minimal")

    def check_claim(self):
        rows = self.cloud.rest("GET", "machines?select=owner,pair_code,pair_until&id=eq." + self.mid)
        if not rows:
            raise AgentError("Cette machine n'existe plus dans Supabase : relancez  python forexia_agent.py --setup")
        m = rows[0]
        if m.get("owner"):
            if self.claimed is not True:
                log("Machine rattachée à votre compte : visible dans la page admin.")
            self.claimed = True
            return
        self.claimed = False
        until = m.get("pair_until")
        expired = not until or dt.datetime.fromisoformat(until.replace("Z", "+00:00")) < dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)
        if expired or not m.get("pair_code"):
            code = new_pair_code()
            self.cloud.rest("PATCH", "machines?id=eq." + self.mid, {"pair_code": code, "pair_until": iso(time.time() + 86400)}, "return=minimal")
            m["pair_code"] = code
        if self.code_shown[0] != m["pair_code"] or time.time() - self.code_shown[1] > 600:
            show_code(m["pair_code"])
            self.code_shown = (m["pair_code"], time.time())

    def cycle(self):
        base = {"agent": VERSION, "host": socket.gethostname(), "readOnly": False}
        try:
            if self.claimed is not True:
                self.check_claim()
            self.reader.connect()
            acc = self.reader.account()
            mine = self.cfg.get("account") or {}
            if not mine.get("login") and acc.get("login"):
                self.cfg["account"] = {"login": acc["login"], "server": acc.get("server")}
                save_config(self.cfg)
                log("Agent lié au compte MT5 %s (%s)." % (acc["login"], acc.get("server")))
            elif mine.get("login") and str(acc.get("login")) != str(mine["login"]):
                msg = ("Cet agent est lié au compte %s (%s) mais il est connecté au MT5 du compte %s (%s). Il ne fait plus rien sur ce MT5 "
                       "(ni relevé, ni plan). Avec plusieurs MT5, indiquez le sien : --terminal \"…\\terminal64.exe\" ; "
                       "si ce compte a vraiment changé : --accepter-compte." % (mine["login"], mine.get("server") or "?", acc.get("login"), acc.get("server") or "?"))
                self.alert("wrongacc:%s:%s" % (acc.get("login"), time.strftime("%Y%m%d%H")), "mt5", "bad", "Agent connecté au mauvais MT5", msg)
                self.heartbeat(dict(base, mt5=True, wrongAccount=True, error=msg, login=mine["login"], connectedLogin=acc.get("login")))
                self.reader.close()  # se reconnecte au prochain relevé (le bon MT5 a peut-être été rouvert)
                if msg != self.last_err:
                    log("✖ " + msg)
                self.last_err = msg
                return False
            positions_raw = self.reader.positions(0)
            off, known = self.offset({p["symbol"] for p in positions_raw})
            positions = self.reader.positions(off) if off else positions_raw
            n = self.sync_deals(off)
            info = dict(base, mt5=True, serverOffsetH=off, serverOffsetKnown=known, **acc)
            # étape 2 : plans lancés par l'agent (une erreur ici n'empêche pas le suivi du compte)
            try:
                info.update(self.plans.run(acc, positions))
                if self.plans_err:
                    log("Gestion des plans rétablie.")
                self.plans_err = None
            except AgentError as e:
                info["plansError"] = str(e)
                if str(e) != self.plans_err:
                    log("⚠ Gestion des plans : " + str(e))
                self.plans_err = str(e)
            self.heartbeat(info, positions)
            snapped = self.snapshot(acc, positions)
            self.margin_watch(acc)
            msg = "OK : compte %s, valeur %s %s, %d position(s), %d opération(s) envoyée(s)%s" % (
                acc.get("login"), acc.get("equity"), acc.get("currency"), len(positions), n, ", photo du compte" if snapped else "")
            if msg != self.last_err or n or snapped:
                log(msg)
            self.last_err = msg
            return True
        except AgentError as e:
            if "MetaTrader" in str(e) or "MT5" in str(e):
                self.reader.close()
                if self.claimed:
                    self.alert("mt5:" + time.strftime("%Y%m%d%H"), "mt5", "bad", "MT5 injoignable", str(e))
                try:
                    self.heartbeat(dict(base, mt5=False, error=str(e)))
                except AgentError:
                    pass
            if str(e) != self.last_err:
                log("⚠ " + str(e))
            self.last_err = str(e)
            return False

    def run(self, once=False):
        log("Agent Forexia %s démarré. Machine %s. Il lance les plans activés et ne passe lui-même que des fermetures de positions." % (VERSION, self.mid))
        while True:
            self.cycle()
            if once:
                return
            time.sleep(self.interval)


def new_pair_code():
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    raw = "".join(secrets.choice(alphabet) for _ in range(8))
    return raw[:4] + "-" + raw[4:]


def show_code(code):
    log("")
    log("  ┌──────────────────────────────────────────────────────┐")
    log("  │  Code d'appairage de ce PC :   %s            │" % code)
    log("  │  Page admin Forexia → « Ajouter une machine »        │")
    log("  └──────────────────────────────────────────────────────┘")
    log("  " + ADMIN_URL)
    log("")


# ---------------------------------------------------------------- installation
def setup(args, cfg, password=None):
    print("\n=== Agent Forexia : configuration ===\n")
    print("L'agent a son propre compte Forexia (différent du vôtre) : il ne pourra voir que ce PC.")
    known = known_login()
    default = known or "agent-" + re.sub(r"[^a-z0-9-]", "", socket.gethostname().lower())[:30]
    login = args.login or input("Identifiant de l'agent [%s] : " % default).strip() or default
    password = password or os.environ.get("FOREXIA_AGENT_PASSWORD") or getpass.getpass("Mot de passe de l'agent « %s » : " % login)
    cloud = Cloud(cfg)
    cfg.pop("refresh_token", None)
    try:
        cloud.sign_in(login, password)
        print("Connecté avec le compte « %s »." % login)
    except AgentError as e:
        if "invalid" not in str(e).lower() and "incorrect" not in str(e).lower():
            raise
        if not os.environ.get("FOREXIA_AGENT_PASSWORD"):
            if getpass.getpass("Compte inexistant : retapez le mot de passe pour le créer : ") != password:
                raise AgentError("Les deux mots de passe sont différents.")
        cloud.sign_up(login, password)
        print("Compte « %s » créé." % login)
    cfg["login"] = login
    if args.terminal:
        cfg["terminal"] = args.terminal
    if getattr(args, "portable", False):
        cfg["portable"] = True
    if args.depuis:
        cfg["history_days"] = args.depuis
    mid = cfg.get("machine_id")
    if mid and cloud.rest("GET", "machines?select=id&id=eq." + mid):
        print("Machine déjà enregistrée : %s" % mid)
    else:
        mid = "m-" + secrets.token_hex(6)
        name = args.name or (socket.gethostname() + (" · " + INSTANCE if INSTANCE else ""))
        cloud.rest("POST", "machines", [{"id": mid, "name": name, "pair_code": new_pair_code(), "pair_until": iso(time.time() + 86400)}], "return=minimal")
        cfg["machine_id"] = mid
        cfg.pop("deals_since_ts", None)
        print("Machine enregistrée : %s (%s)" % (name, mid))
        try:  # même agent que d'autres machines déjà rattachées : rattachement d'office, sans code
            if cloud.rest("POST", "rpc/agent_link_machine", {"p_machine": mid}):
                print("Machine rattachée automatiquement à votre compte (même agent que vos autres machines).")
        except AgentError:
            pass
    save_config(cfg)
    print("Configuration enregistrée dans %s (le mot de passe n'y est pas).\n" % config_path())
    return cloud


def agent_configs():
    """Configurations d'agents de ce PC : {nom d'exemplaire ('' = principal): cfg}."""
    import glob
    out = {}
    for f in glob.glob(os.path.join(appdata(), "Forexia", "agent*.json")):
        base = os.path.basename(f)[:-5]
        if base == "agent":
            name = ""
        elif base.startswith("agent-"):
            name = base[6:]
        else:
            continue
        try:
            with open(f, "r", encoding="utf-8") as fh:
                out[name] = json.load(fh)
        except (OSError, ValueError):
            continue
    return out


def known_login():
    for c in agent_configs().values():
        if c.get("login"):
            return c["login"]
    return None


def find_terminals():
    """MT5 installés sur ce PC (chemins de terminal64.exe)."""
    import glob
    found = []
    for origin in glob.glob(os.path.join(appdata(), "MetaQuotes", "Terminal", "*", "origin.txt")):
        try:
            found.append(os.path.join(read_text_file(origin).strip(), "terminal64.exe"))
        except OSError:
            pass
    for root in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("SystemDrive", "C:") + os.sep):
        if root:
            found += glob.glob(os.path.join(root, "*", "terminal64.exe"))
    out, seen = [], set()
    for t in found:
        k = os.path.normcase(os.path.abspath(t))
        if os.path.exists(t) and k not in seen:
            seen.add(k)
            out.append(os.path.abspath(t))
    return sorted(out, key=lambda x: os.path.dirname(x).lower())


def pilot_startup_ini(data_dir, symbol):
    """Fichier de démarrage MT5 qui ouvre un graphique avec le Pilote (et autorise le trading algorithmique)."""
    text = ("[Experts]\nAllowLiveTrading=1\nEnabled=1\n\n[StartUp]\nExpert=Forexia\\%s\nSymbol=%s\nPeriod=H1\n" % (PILOT_NAME, symbol))
    folder = os.path.join(data_dir, "Forexia")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "pilote.ini")
    with open(path, "wb") as f:
        f.write(b"\xff\xfe" + text.replace("\n", "\r\n").encode("utf-16-le"))
    return path


def close_terminal(exe, timeout=60):
    """Ferme proprement un MT5 (comme un clic sur la croix) et attend sa fermeture."""
    import subprocess
    p = exe.replace("'", "''")
    ps_list = "@(Get-Process terminal64 -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '%s' }).Count" % p
    subprocess.run(["powershell", "-NoProfile", "-Command", "Get-Process terminal64 -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '%s' } | "
                    "ForEach-Object { $_.CloseMainWindow() | Out-Null }" % p], capture_output=True, timeout=30)
    for _ in range(timeout):
        out = subprocess.run(["powershell", "-NoProfile", "-Command", ps_list], capture_output=True, text=True, timeout=30)
        if out.stdout.strip() in ("", "0"):
            return True
        time.sleep(1)
    return False


def ask(question, default=""):
    r = input(question + (" [%s]" % default if default else "") + " : ").strip()
    return r or default


def ajouter_compte(args):
    """Ajoute un MT5 (un compte) à ce PC : choix du MT5, rattachement, Pilote posé automatiquement, agent lancé."""
    global INSTANCE
    print("\n=== Ajouter un compte MT5 à l'agent Forexia ===\n")
    print("Avant : installez le MT5 du courtier, connectez-vous au compte (mot de passe enregistré) et laissez-le ouvert.\n")
    cfgs = agent_configs()
    used = {os.path.normcase(os.path.abspath(c["terminal"])): (n or "principal") for n, c in cfgs.items() if c.get("terminal")}
    terms = find_terminals()
    if not terms:
        raise AgentError("Aucun MT5 trouvé sur ce PC (terminal64.exe). Installez-le, ouvrez-le une fois, puis relancez.")
    print("MT5 installés sur ce PC :")
    for i, t in enumerate(terms, 1):
        u = used.get(os.path.normcase(t))
        print("  %d. %s%s" % (i, os.path.dirname(t), "   (déjà utilisé : %s)" % u if u else "   (libre)"))
    if "" in cfgs and not cfgs[""].get("terminal"):
        print("  (l'agent principal n'a pas de MT5 précisé : vérifiez qu'il ne s'agit pas de l'un de ceux-ci)")
    while True:
        r = ask("\nNuméro du MT5 à ajouter")
        if r.isdigit() and 1 <= int(r) <= len(terms):
            term = terms[int(r) - 1]
            break
        print("Tapez un numéro de la liste.")
    if used.get(os.path.normcase(term)):
        raise AgentError("Ce MT5 est déjà suivi par l'agent « %s »." % used[os.path.normcase(term)])
    install = os.path.dirname(term)
    sugg = re.sub(r"[^a-z0-9]", "", os.path.basename(install).lower().replace("metatrader", "").replace("mt5", ""))[:12] or "compte%d" % (len(cfgs) + 1)
    while True:
        name = re.sub(r"[^a-z0-9_-]", "", ask("Nom court pour ce compte (lettres, chiffres)", sugg).lower())[:30]
        if name and name != "agent" and name not in cfgs:
            break
        print("Nom vide ou déjà pris.")
    portable = os.path.isdir(os.path.join(install, "MQL5"))  # MT5 portable : ses données sont dans son dossier
    INSTANCE = name
    cfg = {"terminal": term}
    if portable:
        cfg["portable"] = True
    login = known_login() or ask("Identifiant de l'agent", "agent-forexia-trading")
    password = getpass.getpass("Mot de passe de l'agent « %s » : " % login)
    a = argparse.Namespace(login=login, name=None, terminal=term, depuis=None, portable=portable)
    cloud = setup(a, cfg, password=password)
    # le Pilote dans ce MT5
    mt5 = mt5_module()
    ok = mt5.initialize(path=term, portable=True) if portable else mt5.initialize(path=term)
    if not ok:
        raise AgentError("Ce MT5 ne répond pas (%s) : ouvrez-le, connectez-vous au compte, puis relancez." % (mt5.last_error(),))
    acc = mt5.account_info()
    if acc is not None:
        cfg["account"] = {"login": acc.login, "server": acc.server}
        save_config(cfg)
        print("Compte MT5 : %s (%s), %s." % (acc.login, acc.server, "RÉEL" if acc.trade_mode == 2 else "démo"))
    tr = Trader(mt5)
    built, msg = tr.compile(PILOT_NAME, PILOT_MQ5)
    if not built:
        mt5.shutdown()
        raise AgentError("Pilote non compilé : " + msg)
    if tr.pilot_state()["alive"]:
        print("Pilote déjà présent dans ce MT5.")
        mt5.shutdown()
    else:
        symbol = tr.symbol_for("EURUSD") or "EURUSD"
        data = tr.paths()["data"]
        mt5.shutdown()
        ini = pilot_startup_ini(data, symbol)
        print("\nPour poser le Pilote, ce MT5 va être FERMÉ puis ROUVERT (une fois). Aucune position n'est touchée.")
        if ask("Continuer ? (o/n)", "o").lower().startswith("o"):
            import subprocess
            if os.name == "nt" and not close_terminal(term):
                raise AgentError("Ce MT5 ne s'est pas fermé : fermez-le à la main, puis relancez ajouter-compte.bat.")
            cmd = [term, "/config:" + ini] + (["/portable"] if portable else [])
            if os.name == "nt":
                subprocess.Popen('"%s" /config:"%s"%s' % (term, ini, " /portable" if portable else ""), creationflags=0x00000008 | 0x00000200, close_fds=True)
            else:
                subprocess.Popen(cmd)
            print("MT5 relancé avec le Pilote ; vérification…")
            alive = False
            for _ in range(45):
                time.sleep(2)
                try:
                    st = os.path.join(data, "MQL5", "Files", "Forexia", "pilot", "state.txt")
                    alive = os.path.exists(st) and time.time() - os.path.getmtime(st) < 20
                except OSError:
                    alive = False
                if alive:
                    break
            print("Pilote actif." if alive else "Le Pilote ne répond pas encore : si MT5 redemande le mot de passe du compte, entrez-le ; "
                  "sinon glissez ForexiaPilote (Navigateur → Expert Consultants → Forexia) sur un graphique.")
        else:
            print("Pilote à poser à la main : Navigateur → Expert Consultants → Forexia → ForexiaPilote sur un graphique.")
    # lancement de l'agent de ce compte (fenêtre réduite)
    if os.name == "nt":
        import subprocess
        bat = os.path.join(os.path.dirname(os.path.abspath(__file__)), "demarrer-agent.bat")
        subprocess.Popen('start "Agent Forexia %s" /min cmd /c ""%s" --instance %s"' % (name, bat, name), shell=True)
    print("\nTerminé : compte « %s » ajouté et agent lancé." % name)
    print("Page admin : la machine apparaît en moins d'une minute. Compte réel : cochez « Autoriser le compte réel » sur cette machine.")
    print("Les mises à jour (mettre-a-jour-agents.bat) relanceront aussi cet agent automatiquement.")
    return 0


def install_startup():
    if os.name != "nt":
        raise AgentError("Le démarrage automatique ne concerne que Windows.")
    folder = os.path.join(appdata(), "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
    bat = os.path.join(os.path.dirname(os.path.abspath(__file__)), "demarrer-agent.bat")
    path = os.path.join(folder, "Forexia agent%s.bat" % (" " + INSTANCE if INSTANCE else ""))
    extra = ' --instance %s' % INSTANCE if INSTANCE else ""
    with open(path, "w", encoding="cp1252", errors="replace") as f:
        f.write('@echo off\r\nstart "Agent Forexia%s" /min cmd /c ""%s"%s"\r\n' % ((" " + INSTANCE) if INSTANCE else "", bat, extra))
    print("Démarrage automatique installé : %s\nPour l'enlever, supprimez ce fichier." % path)


def single_instance():
    import zlib
    port = LOCK_PORT + (1 + zlib.crc32(INSTANCE.encode("utf-8")) % 150 if INSTANCE else 0)
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        s.bind(("127.0.0.1", port))
        s.listen(1)
    except OSError:
        raise AgentError("Un agent Forexia%s tourne déjà sur ce PC (port %d occupé)." % (" « %s »" % INSTANCE if INSTANCE else "", port))
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(description="Agent Forexia (lecture seule de MT5 → page admin)")
    ap.add_argument("--setup", action="store_true", help="configurer le compte de l'agent et enregistrer ce PC")
    ap.add_argument("--login", help="identifiant de l'agent (avec --setup)")
    ap.add_argument("--name", help="nom de la machine (avec --setup)")
    ap.add_argument("--terminal", help="chemin de terminal64.exe si plusieurs MT5 sont installés")
    ap.add_argument("--accepter-compte", action="store_true", help="ce MT5 est maintenant connecté à un autre compte : l'accepter")
    ap.add_argument("--portable", action="store_true", help="ce MT5 est lancé en mode portable (terminal64.exe /portable)")
    ap.add_argument("--instance", help="nom de cet agent quand plusieurs MT5 (comptes) tournent sur ce PC, ex. compte2")
    ap.add_argument("--depuis", type=int, help="jours d'historique à envoyer la première fois (365 par défaut)")
    ap.add_argument("--interval", type=int, default=30, help="secondes entre deux relevés (30)")
    ap.add_argument("--once", action="store_true", help="un seul relevé puis arrêt")
    ap.add_argument("--demarrage-auto", action="store_true", help="lancer l'agent à l'ouverture de Windows")
    ap.add_argument("--ajouter-compte", action="store_true", help="ajouter un MT5 (un compte) à ce PC, pas à pas")
    args = ap.parse_args(argv)
    global INSTANCE
    INSTANCE = re.sub(r"[^A-Za-z0-9_-]", "", args.instance or "")[:30]
    try:
        if args.demarrage_auto:
            install_startup()
            return 0
        if args.ajouter_compte:
            return ajouter_compte(args)
        lock = single_instance() if not args.once else None  # noqa: F841
        mt5 = mt5_module()  # avant tout : inutile de configurer sans le module MetaTrader5
        cfg = load_config()
        if args.accepter_compte:
            cfg.pop("account", None)
            save_config(cfg)
        if INSTANCE and not (args.terminal or cfg.get("terminal")):
            raise AgentError('Avec --instance, indiquez le MT5 de ce compte : --terminal "C:\\...\\terminal64.exe" (un MT5 installé par compte)')
        if args.setup or not cfg.get("refresh_token") or not cfg.get("machine_id"):
            cloud = setup(args, cfg)
        else:
            cloud = Cloud(cfg)
            if args.terminal or args.portable:
                if args.terminal:
                    cfg["terminal"] = args.terminal
                if args.portable:
                    cfg["portable"] = True
                save_config(cfg)
        agent = Agent(cfg, cloud, Reader(mt5, cfg.get("terminal"), bool(cfg.get("portable"))), max(10, args.interval))
    except AgentError as e:
        log("✖ " + str(e))
        return 2  # à corriger par vous : demarrer-agent.bat ne relance pas
    except KeyboardInterrupt:
        return 0
    try:
        agent.run(once=args.once)
        return 0
    except AgentError as e:
        log("✖ " + str(e))
        return 1
    except KeyboardInterrupt:
        log("Agent arrêté.")
        return 0


if __name__ == "__main__":
    sys.exit(main())
