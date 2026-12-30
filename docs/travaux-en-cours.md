# Travaux commencés, à reprendre plus tard

Instantané au 12/12/2026. Deux chantiers mis de côté à la demande de Zied, plus le plan de test « gardé à côté ».
À la reprise : relire la section, vérifier l'état réel (machines, versions), puis proposer la suite et attendre le go.

---

## 1. Les 3 PC (migration et agents Claude)

### Décisions prises
| PC | Matériel | Rôle |
|---|---|---|
| Dell OptiPlex 790 (actuel PC trading, `DESKTOP-G1LRV6J`) | i5-2400S 4 cœurs, 16 Go DDR3, ~447 Go (probablement SSD, à confirmer : Gestionnaire des tâches → Performances → Disque 0) | **Developer / serveur** |
| Lenovo ThinkCentre M710q Tiny n°1 | Celeron 7e gén., 4 Go, HDD 500 Go | **Trading** (après ajout SSD + 8 Go) |
| Lenovo ThinkCentre M710q Tiny n°2 | Celeron 7e gén., 4 Go, HDD 500 Go | **Testing** (après ajout SSD + 16 Go) |

- Fonctionnement voulu : Zied exprime le besoin, Claude propose la solution technique, Zied donne son go, Claude exécute sur les PC.
- Accès de Claude aux PC : **Claude Desktop + Remote Control** sur chaque PC (un dossier partagé, validation une fois).
  À terme, Claude Code sur le PC developer pilote les deux autres via **Tailscale + SSH**.
- Accès au PC trading : **maintenance seulement**, chaque action validée ; jamais de trading par Claude.
- **Temps 1** : on garde Supabase et GitHub en ligne ; le PC developer héberge Claude Code, Tailscale, une copie du Git.
  **Temps 2** (plus tard, après le réel) : rapatrier base / Git / site sur le serveur, avec sauvegardes, onduleur et
  accès public sécurisé (tunnel) ; Linux (Ubuntu Server) conseillé à ce moment-là. Le Dell (i5 2e gén.) n'est pas
  officiellement compatible Windows 11.
- Constat : le PC personnel « zied » partage déjà 3 dossiers en Remote Control (Forexia-trading, GenIAL, forexia) mais
  **inutilisables par une session cloud** (application Claude probablement à mettre à jour).

### Achats prévus (non confirmés)
- SSD : SATA 2,5" 500 Go, ou M.2 NVMe 2280 (le M710q a l'emplacement ; on peut garder le HDD en stockage).
- RAM DDR4 SO-DIMM 2400 (PC4-19200), max 32 Go, 2 emplacements : +1×8 Go (trading, 12 Go au total) ;
  kit 2×8 Go (testing). Réf. exemples : Crucial CT8G4SFS824A, Kingston KVR24S17S8/8, kit CT2K8G4SFS824A.
- Réinstaller Windows 11 sur le SSD (clé USB) ou faire installer par le vendeur.

### Étapes restantes
1. Équiper les mini PC (SSD, RAM), installer Windows.
2. **Mini PC n°1 → trading** : Claude Desktop + Remote Control ; Claude installe Python 3.12, agent (`mettre-a-jour-agents.bat`,
   `ajouter-compte.bat`) ; Zied installe/connecte les MT5 (démo ×2, FxPro réel) ; vérifier ; basculer les plans depuis le Dell
   (retirer l'ancienne machine dans l'admin, relancer les plans sur la nouvelle).
3. **Dell → developer** : retirer MT5 et agents ; installer Claude Code, Tailscale (3 PC + téléphone), dépôt Git.
4. **Mini PC n°2 → testing** : migrer depuis le PC personnel : passerelle (`%APPDATA%\Forexia\forexia.db`, `bridge.json`),
   page Forexia (export « Base de données », le reste revient par Supabase), MT5 démo de test, Claude Desktop (serveur MCP
   Forexia + `claude_desktop_config.json`, connecteur Telegram), `%USERPROFILE%\.forexia-mcp`. Vérifier (backtest local et
   MT5, deep éval, agent IA, Telegram, synchro téléphone), garder l'ancien PC une semaine.
5. Le PC developer prend la main sur les deux autres (VPN), accès trading limité à la maintenance.

---

## 2. Analyse des patterns (fenêtre « 🧩 Patterns » du simulateur)

### Fait (en ligne, version 1.2.127)
- Moteur `js/patterns.js` : ressemblance 0–100 (forme = corrélation des log-cours normalisés, agitation = volatilité,
  tendance de fond en option, formes inversées en option), analogues sans chevauchement ni regard vers le futur,
  agrégation pondérée (probabilité de hausse vs hasard, mouvement attendu, fourchette 25–75 %, objectif/stop indicatifs,
  confiance), validation walk-forward (~120 dates, spread déduit, bonnes directions, facteur de profit, courbe).
- Fenêtre `js/patterns-ui.js` : réglages (paire, BCE D1/W1, courtier MT5 M15→D1, CSV, historique, motif, horizon,
  ressemblances, score min, préréglages), avis, graphique de superposition, histogramme, tableau cliquable, validation,
  scan de toutes les paires (BCE). Point d'accès aux historiques : `F.app.history` dans `js/app.js`.
- Tests : `tests/patterns-check.js` (11 tests, dans `npm test`).
- Testé seulement sur données simulées (le cours BCE réel n'était pas joignable depuis l'environnement de test).

### Pas fait / pistes
- Essayer sur les vraies paires et vraies données ; voir si la validation montre un avantage (combinaisons motif / horizon / bougie).
- Si validé : transformer l'avis en stratégie backtestable (« acheter si avis achat, confiance ≥ X ») → FX → EA.
- Concordance multi-unités (H4 / D1 / W1) ; contexte des annonces économiques ; calcul en tâche de fond pour les gros historiques M15.

---

## 3. Suiveur dans l'admin (mécanisme de contrôle sur les vrais trades)

Fait dans le simulateur (Évaluation → Analyse temporelle → 🩺 Suiveur, moteur `js/tracker.js`) :
- indice de survie 0-100 ; règles R1 à R5 (`F.tracker.RULES`) ; niveaux Normal → Surveillance → Alerte → Arrêt conseillé
  (`F.tracker.LEVELS`, seuils dans `F.tracker.CONTROL`) ;
- pas d'alerte tant que la fenêtre gagne de l'argent ; arrêt conseillé = alerte 3 mois de suite et 12 derniers mois négatifs.

Reste à faire (à la demande de l'utilisateur) : appliquer le même calcul aux trades réels des plans (Supabase), afficher
niveau et règles par plan dans l'admin, alerte (e-mail) au passage en « Alerte », et pause du plan par l'agent à
« Arrêt conseillé » si l'utilisateur l'autorise. Le socle d'un plan réel = ses simulations / sa deep éval + ses premiers mois.

## 4. Agent « gardien » du PC de trading (demandé le 29/12/2026, à faire au retour)

Besoin : un agent qui surveille tout le PC de trading, prévient s'il y a un problème et remet les choses en ordre
lui-même quand c'est sans risque.

### Ce qu'il surveille
- PC : allumé, internet, disque, mémoire, mises à jour Windows en attente (redémarrage surprise).
- MT5 1 et MT5 2 : lancés, connectés au serveur, trading auto autorisé, EA attaché et actif sur le bon graphique.
- Agents Forexia (forexia_agent.py) : vivants, version à jour, dernier contact avec Supabase.
- Comptes : marge, niveau de marge, positions ouvertes cohérentes avec les plans (pas d'ordre orphelin ni de doublon).

### Ce qu'il fait tout seul (sans risque)
- Relancer MT5 ou un agent planté, mettre à jour l'agent (comme mettre-a-jour-agents.bat).
- Redémarrage auto du PC après coupure de courant (réglage BIOS) + ouverture de session et lancement au démarrage.

### Ce qu'il ne fait jamais sans ton go
- Fermer une position, arrêter un plan, changer un levier ou un EA.

### Comment il prévient
- Rapport court sur Telegram (tout va bien / problème + action faite), alerte immédiate si quelque chose casse.
- État visible dans l'admin (carte « PC de trading »), avec un battement de cœur : si plus de nouvelles depuis N min,
  l'admin et Telegram signalent « PC injoignable » (détecté de l'extérieur, même PC éteint).

### Préparé le 29/12/2026 (version 1.2.178, pas encore installé sur le PC)
- `bridge/forexia_gardien.py` (gardien 1.0) + `bridge/installer-gardien.bat` ; `mettre-a-jour-agents.bat` le télécharge
  et le relance. Tests : `python3 tests/gardien-check.py`.
- Supabase (`schema.sql`, à relancer) : Telegram depuis la base (coffre `telegram_bot_token`, colonnes `tg_*` de
  `admin_prefs`), alerte « PC injoignable » (gardien silencieux plus de 5 min).
- Admin : onglet « 🖧 Cluster » (état des PC, comptes, journal, commandes, réglages Telegram).
- Telegram : un bot à part pour le gardien, avec les commandes /etat /relancer /mt5 /maj /majgardien /pause /reprendre
  /redemarrer oui.
- Agent Claude du PC de trading (préparé le 29/12/2026, gardien 1.1) : `bridge/agent-trading.bat` (installe Node, Git,
  Claude Code, Bun, l'extension Telegram ; lance `claude --channels … --remote-control "Forexia trading"` dans
  `C:\ForexiaAgent\agent-trading`), consignes `bridge/agent-trading/CLAUDE.md`, permissions
  `bridge/agent-trading/settings.json`, outils MCP `bridge/gardien_mcp.py` (lecture locale de la photo du gardien
  `gardien-etat.json`, ordres passés au gardien par `gardien-cmd.json`). Même bot Telegram que le gardien : l'agent lit
  les messages, le gardien n'envoie plus que ses alertes. Le gardien surveille et relance l'agent Claude.
- Reste à faire : l'installer sur le PC de trading, le tester en vrai (Windows), régler le BIOS et l'ouverture de
  session auto, l'installer aussi sur le PC de simulation (rôle simulation : il ne surveille pour l'instant que le PC
  lui-même, pas la passerelle, l'exécuteur du suiveur ni l'agent Telegram).

### Points à décider au retour
- Accès à distance fiable depuis le téléphone (outil de bureau à distance ou VPN).
- Simple script de surveillance (léger, toujours actif) + Claude seulement pour diagnostiquer, ou Claude Code sur le
  PC (plus puissant, mais ce PC n'a peut-être pas assez de mémoire).

## 5. Idée : agent « de bout en bout » à partir de l'argent sur FxPro (30/12/2026, pas commencé)

L'utilisateur dépose de l'argent sur FxPro ; l'agent fait tout le reste. Chaîne et faisabilité :
1. Repérer l'argent disponible (portefeuille FxPro) → robot RPA sur FxPro Direct, ou saisie par l'utilisateur.
2. Choisir les plans et la répartition (FX publiés, robustesse, suiveur, capital minimum, levier) → faisable (outils existants).
3. Ouvrir un compte MT5 par plan (hedging, levier) dans FxPro Direct → RPA seulement.
4. Y transférer le capital depuis le portefeuille → RPA, avec confirmation Telegram et plafonds.
5. Installer un MT5 de plus et s'y connecter → automatisable : copie du dossier MT5 en mode portable + fichier de
   démarrage (login, serveur ; mot de passe dans le coffre Windows), puis ajouter-compte en mode non interactif.
6. Créer l'activation, l'attribuer, autoriser le réel → faisable (base), mais garder le go de l'utilisateur pour le réel.
7. Surveiller, arrêter à la fin ou à la perte maximale → déjà fait (agent, suiveur, gardien).
8. Faire remonter les gains (retrait ou transfert vers le portefeuille) → RPA, avec confirmation.
Prérequis à vérifier : CGU FxPro (accès automatisé), type de double authentification, réglementation si argent de clients.
Les étapes 1, 3, 4 et 8 passent par le robot RPA (à construire sur le PC avec l'utilisateur).

## Annexe : plan de test avant le passage au réel (gardé à côté)
Phase A (mécanismes, démo) : remontée des ordres ; cycle de vie d'un plan (attribution, pause avant/après 1er trade, arrêt,
fermer les positions, demande d'arrêt, perte maximale, arrêt d'urgence) ; plusieurs plans sur un compte ; résistance
(redémarrage PC, Internet coupé, MT5 fermé, graphique fermé, mise à jour en cours) ; e-mail d'alerte.
Phase B (fidélité, 2–4 semaines démo) : trades réels = signaux du backtest ; écarts d'exécution ; valeurs dans la fourchette
simulée ; aucun incident inexpliqué deux semaines de suite.
Phase C (réel progressif) : compte hedging, un plan, capital minimal, surveillance quotidienne, montée par paliers.
Note : un compte réel FxPro (1:50, appel de marge 10 %, clôture forcée 0 %) a déjà été branché le 10/12 ; la perte
maximale du plan est la seule vraie protection sur ce compte.
