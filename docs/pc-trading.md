# PC de trading — architecture et configuration

Ce PC Windows est **réservé au trading**. Il n'a ni la passerelle, ni Forexia, ni l'agent IA : seulement MT5 et l'agent
Forexia. Son seul lien avec le reste est **Supabase**.

```
┌──────────────────────── PC de trading (Windows) ─────────────────────────┐
│                                                                          │
│   MetaTrader 5 ─── connecté au courtier (mot de passe gardé par MT5)     │
│     ├─ graphique EURUSD + EA Forexia (InpMagic = 1001) ── passe les      │
│     │                                                    ordres via MT5  │
│     └─ (autres graphiques / EA, un numéro magique chacun)                │
│            ▲                                                             │
│            │ lecture locale (module Python MetaTrader5, même session)    │
│            │                                                             │
│   Agent Forexia 1.1  (C:\ForexiaAgent\forexia_agent.py, Python 3.12)     │
│     · toutes les 30 s : compte, positions, opérations                    │
│     · toutes les 15 min : photo du compte                                │
│     · LECTURE SEULE : aucun ordre                                        │
│            │                                                             │
└────────────┼─────────────────────────────────────────────────────────────┘
             │ HTTPS sortant uniquement (aucun port ouvert sur le PC)
             ▼
        Supabase ── tables machines, trade_ops, trade_snaps, activations
             ▲
             │
   Page admin (admin.html) / page client — depuis n'importe quel navigateur
```

## Ce qui est installé

| Élément | Où | Rôle |
|---|---|---|
| MetaTrader 5 | installé depuis le courtier | connexion au compte, exécution des EA |
| Compte MT5 | démo pour l'instant (hedging) | le réel viendra après l'étape 2 |
| Trading algorithmique | MT5 : Outils → Options → Expert Advisors | autorise les EA à trader |
| Python 3.12 | `py -3.12` (cohabite avec 3.15) | MetaTrader5 n'existe que pour Python 3.9 à 3.13 |
| Module MetaTrader5 | installé par `demarrer-agent.bat` | lecture locale de MT5 |
| `forexia_agent.py`, `demarrer-agent.bat` | `C:\ForexiaAgent` | l'agent et son lanceur |
| EA Forexia (`Forexia_….mq5` / `.ex5`) | `MQL5\Experts\Forexia` du terminal | la stratégie du FX, compilée dans MetaEditor |

## Fichiers créés par l'agent

`%APPDATA%\Forexia\` :
- `agent.json` : identifiant de l'agent, identifiant de la machine, jeton de connexion (renouvelé à chaque fois),
  décalage horaire du courtier, date de la dernière opération relevée. **Pas de mot de passe.**
- `agent.log` : journal (2 Mo maximum, puis `agent.log.1`).

## Comptes

| Compte | Où | Sert à |
|---|---|---|
| Compte MT5 | MT5 seulement | trader ; personne d'autre ne connaît son mot de passe |
| Compte de l'agent (`agent-forexia-trading`) | Supabase, créé à la main (Add user, Auto Confirm) | l'agent n'y voit que sa machine |
| Votre compte Forexia | Supabase | page admin et page client ; la machine y est rattachée par son code d'appairage |

## Démarrage

- Démarrage automatique : `py -3.12 forexia_agent.py --demarrage-auto` crée `Forexia agent.bat` dans le dossier
  Démarrage de Windows (`shell:startup`). Y ajouter aussi un raccourci vers MetaTrader 5.
- Pas de mise en veille (Paramètres → Système → Alimentation) ; session Windows ouverte.
- `demarrer-agent.bat` relance l'agent après 60 s s'il s'arrête (coupure réseau…) ; il s'arrête net, avec un message,
  si la configuration est à corriger (Python, module, compte).
- Une seule copie de l'agent à la fois (port local 8786 réservé).

## Sécurité

- Le PC n'ouvre aucun port : l'agent va vers Supabase, rien ne vient vers lui.
- Les EA Forexia refusent un compte réel tant que `InpAllowRealAccount` n'est pas activé.
- Quiconque accède au PC accède au compte MT5 : mot de passe Windows, PC dédié.

## Étape 2 : lancement automatique des plans (agent 2.0)

```
Page client « Activer »  ──►  Supabase (demande : plan, capital, perte max, sans compte)
Page admin « Attribuer et lancer »  ──►  compte choisi (machine), numéro magique, validé
                                   │
Agent 2.0 (toutes les 30 s) ◄──────┘  vérifie les conditions, récupère l'EA du plan (table plan_eas)
   │ compile Experts\Forexia\FxPlan_<empreinte>.mq5 (MetaEditor)
   │ écrit le modèle forexia_plan_<n°>.tpl (numéro magique, capital, perte max, compte réel autorisé ou non)
   ▼
Pilote (EA « ForexiaPilote », posé UNE fois sur un graphique)
   │ commandes par fichiers : ...\Terminal\Common\Files\Forexia\pilot\cmd_*.txt → res_*.txt, state.txt
   ▼
Graphique du plan + EA FxPlan_… (InpMagic 5001, 5002…)  ── trade ──►  courtier
   │ écrit son état toutes les 30 s : Common\Files\Forexia\agent\ea_<n°>.txt (valeur du plan, perte max, autorisation)
   ▼
Agent ──► Supabase (agent_report : en cours, en attente + raison, erreur…) ──► pages client et admin
```

- **Conditions avant lancement** : pas d'arrêt d'urgence, validation si l'option est activée, MT5 connecté, trading
  algo activé, compte hedging, compte réel seulement si « Autoriser le compte réel », pilote présent, EA du plan publié,
  capital du plan ≤ valeur du compte moins les plans déjà lancés, symbole disponible. Sinon : « en attente » avec la raison.
- **Capital par plan** : l'EA calcule ses lots sur `InpPlanCapital` + ses propres gains et pertes (numéro magique),
  plus sur tout le compte. Au-delà de `InpPlanMaxLossPct` de perte, il ferme ses positions et s'arrête.
- **Pause** : l'agent retire l'EA, les positions restent. **Arrêter** : EA retiré et positions du plan fermées.
  **Fermer les positions** : seulement les positions du plan, l'EA continue.
- **Arrêt d'urgence** (page admin) : tous les plans de la machine arrêtés, aucun ne redémarre tant qu'il n'est pas levé.
- L'agent ne passe lui-même aucun ordre d'ouverture ; il ne fait que fermer les positions d'un plan qu'on arrête.
- Si l'EA d'un plan disparaît (graphique fermé, MT5 redémarré), l'agent le relance (3 fois par heure au maximum).

### Mise en place (une fois)
1. Supabase : relancer `supabase/schema.sql` (tables `machine_settings`, `plan_eas`, colonnes des activations).
2. PC de trading : remplacer `forexia_agent.py` (version 2.0) et relancer `demarrer-agent.bat`. L'agent compile le Pilote.
3. MT5 : Navigateur → Expert Advisors → Forexia → glisser **ForexiaPilote** sur un graphique (n'importe lequel),
   cocher « Autoriser le trading algorithmique ». Le badge « Pilote actif » apparaît dans la page admin.
4. Forexia : republier chaque plan avec ⭐ (cela envoie son EA dans `plan_eas`).

## Plusieurs comptes MT5 (agent 2.1)

Un MT5 n'est connecté qu'à **un compte à la fois**. Pour faire tourner plusieurs comptes en même temps sur ce PC :
**un MT5 installé par compte**, et **un agent par MT5** (« exemplaire », option `--instance`).

```
PC de trading
 ├─ MT5 n°1 (C:\Program Files\MetaTrader 5\)          compte démo 116379164 ── agent (sans --instance)
 └─ MT5 n°2 (C:\MT5-Compte2\)                          compte 2              ── agent --instance compte2
        chacun : son Pilote, ses graphiques, ses fichiers MQL5\Files\Forexia (rien n'est partagé)
```

Ajouter un compte :
1. Installer MT5 une deuxième fois dans un autre dossier : sur le premier écran de l'installateur, bouton
   « Paramètres » → dossier d'installation (ex. `C:\MT5-Compte2`). À défaut : copier le dossier de MT5 vers
   `C:\MT5-Compte2` et le lancer avec `"C:\MT5-Compte2\terminal64.exe" /portable` (ajouter alors `--portable` à l'agent).
   Se connecter au deuxième compte (Fichier → Se connecter à un compte de trading).
2. Créer dans Supabase un deuxième compte d'agent (Authentication → Users → Add user, Auto Confirm), par ex.
   `agent-compte2@forexia.app`.
3. Dans `C:\ForexiaAgent`, une invite de commandes :
   `demarrer-agent.bat --instance compte2 --terminal "C:\MT5-Compte2\terminal64.exe"`
   → identifiant `agent-compte2`, code d'appairage à saisir dans la page admin. Démarrage avec Windows :
   `py -3.12 forexia_agent.py --instance compte2 --demarrage-auto`.
4. Dans ce MT5, poser le Pilote (Navigateur → Expert Advisors → Forexia → ForexiaPilote).

Chaque compte apparaît comme une machine dans la page admin. Le client active un plan **sans choisir de compte** :
sa demande arrive dans la page admin (« Demandes à attribuer ») et reste « Demande transmise » chez lui. L'admin choisit
le compte (le capital disponible de chaque compte est affiché) et clique « Attribuer et lancer » : le plan est lié à ce
compte (numéro et serveur), validé, reçoit son numéro magique, et l'agent de ce compte le lance. L'admin peut aussi
« Refuser » (raison affichée au client). Si le MT5 se connecte à un autre compte, l'agent retire l'EA du plan, ne touche
pas aux positions et affiche « MT5 est connecté au compte X ; ce plan est lié au compte Y ».
Fichiers de l'exemplaire : `%APPDATA%\Forexia\agent-compte2.json` et `agent-compte2.log`.

## Étape 3 : suivi client et alertes

- **Page client → Suivi** (sur chaque plan lancé) : barre de progression qui ne recule jamais (remplie par le meilleur gain
  atteint, retraits compris, jusqu'au gain médian promis en fin de plan ; un trait orange marque chaque retrait), courbe
  de la valeur du plan, comparaison avec la simulation au même mois (pas d'historique des trades : le client suit sa barre). Une mini-barre figure aussi
  dans le portefeuille.
- **Page admin → 🔔 Alertes** : alertes de l'agent (plan lancé, arrêté, en erreur, bloqué depuis 30 min, perte maximale,
  ordre trop petit, nouvelle version de l'EA, marge basse, MT5 injoignable), de la base (nouvelle demande d'un client,
  machine silencieuse : contrôle toutes les 5 minutes par pg_cron). Chaque alerte n'est enregistrée qu'une fois.
- **E-mail** : compte gratuit Resend (avec l'adresse qui reçoit les alertes), clé API enregistrée dans Supabase Vault
  (`select vault.create_secret('re_…', 'resend_api_key');`), puis adresse et niveaux dans l'onglet Alertes. L'envoi part
  de Supabase (pg_net) : rien sur le PC. Supabase → Database → Extensions : pg_cron et pg_net activés.

### Règles de pause et d'arrêt
- **Pause** : uniquement avant le premier trade du plan (client et admin). Ensuite le bouton est inactif, et l'agent 2.3
  refuse toute pause (« Pause refusée : le plan a déjà passé son premier trade »).
- **Arrêt par le client** : direct (bouton vert « Arrêter · objectif atteint » / « durée du plan écoulée ») quand le gain
  actuel atteint le gain médian annoncé ou que la durée conseillée est passée ; sinon « Demander l'arrêt » : la demande
  (motif facultatif) arrive dans la page admin (bloc « Demandes d'arrêt » + alerte) ; l'admin accepte (arrêt, positions
  fermées) ou refuse (raison affichée au client). L'admin garde Arrêter, Fermer les positions et l'arrêt d'urgence.

## Ajout simplifié d'un compte (agent 2.5)
1. Installer le MT5 du courtier, s'y connecter (mot de passe enregistré), activer le trading algorithmique.
2. `ajouter-compte.bat` : choisir le MT5 dans la liste (détection automatique), un nom court, le mot de passe de l'agent
   (le même compte d'agent pour tout le PC), confirmer le redémarrage de ce MT5 : le Pilote y est posé via un fichier
   de démarrage (`[StartUp] Expert=Forexia\ForexiaPilote`), la machine est rattachée d'office (`agent_link_machine`,
   même propriétaire que les autres machines de l'agent), l'agent est lancé.
3. Compte réel : « Autoriser le compte réel » dans la page admin.

`mettre-a-jour-agents.bat` relance un agent par configuration trouvée dans `%APPDATA%\Forexia\agent*.json`.

### Suivi côté client (révision)
La barre suit le **gain actuel** du plan (retraits compris) jusqu'à l'objectif (gain médian de fin de plan) : elle peut
reculer quand le marché varie, mais jamais sous le point de départ. Aucun montant en euros n'est affiché dans le suivi :
avancement en % de l'objectif, temps écoulé, repère de la simulation (avancement attendu au même mois).
