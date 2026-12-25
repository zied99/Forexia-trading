# Forexia : architecture actuelle (décembre 2026)

![Architecture actuelle de Forexia](architecture-actuelle.svg)

- **Internet** : le site est servi par GitHub Pages (simulateur v1 et v2, page client, admin), avec le moteur `js/*.js`
  qui tourne dans le navigateur. Supabase contient les comptes, les tables, les fonctions des agents et les e-mails
  d'alerte. Telegram sert à parler à l'agent IA. Les serveurs FxPro-MT5 sont ceux du courtier.
- **PC simulation** : MT5 FxPro en lecture seule et la passerelle (`bridge/forexia_bridge.py`) pour les données du
  courtier. Claude Code y tourne avec le serveur MCP (`mcp/`), l'agent Telegram (vocaux transcrits par Whisper) et
  l'exécuteur du suiveur. `agent-gardien.ps1` les relance s'ils s'arrêtent.
- **PC trading** : un MT5 par compte, avec l'EA ForexiaPilote et `forexia_agent.py`. L'agent reçoit dans Supabase les
  plans validés par l'admin et y renvoie l'état du compte et les trades.
- **PC developer** : prévu, pas encore en place (voir `travaux-en-cours.md`).
- Aucun port n'est ouvert chez toi : les PC appellent eux-mêmes Supabase, Telegram et GitHub.

Cible cloud : voir `architecture-aws.md`.
