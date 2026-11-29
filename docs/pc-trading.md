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

## Ce qui deviendra automatique à l'étape 2

| Aujourd'hui (à la main) | Étape 2 |
|---|---|
| Télécharger l'EA dans Forexia, le copier sur ce PC | l'agent récupère l'EA du plan dans Supabase |
| Le copier dans `MQL5\Experts\Forexia` et compiler (F7) | l'agent le dépose et le compile avec MetaEditor |
| Ouvrir un graphique, glisser l'EA, InpMagic = 1001 | un EA « Pilote » ouvre le graphique et applique l'EA avec ses paramètres |
| Choisir un numéro magique et le rattacher dans la page admin | numéro attribué et rattaché à l'activation du plan |
| — | arrêt / pause d'un plan depuis la page admin |

Restent à la main : l'installation de ce PC, la connexion de MT5 au compte, et la **validation** de chaque activation
dans la page admin (argent réel).
