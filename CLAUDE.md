# Forexia — consignes pour Claude

## Recherche de stratégie ou de FX avec les outils « forexia » (serveur MCP)

Dès que l'utilisateur demande de chercher, tester, améliorer une stratégie ou de trouver un FX (plan
d'investissement), même sans taper `/fx` :

1. Appelle d'abord l'outil `fx_method`. Il indique le **guide de recherche choisi par l'utilisateur** dans la page
   Forexia (bouton « 🧭 Guide agent ») :
   - un guide est choisi (le sien ou la « Démarche Forexia ») : suis-le étape par étape, en choisissant toi-même
     chaque essai dans ce cadre ; ne t'en écarte que si l'utilisateur le demande, et dis-le ;
   - « liberté de l'agent » (par défaut) : cherche avec ta propre méthode et ton jugement.
2. Dans tous les cas : n'invente aucun chiffre (cite les sorties des outils), note tes déductions (`note_add`), fais
   des points d'étape, et privilégie ce qui gagne dans la plupart des époques à un gros résultat isolé.
3. Si l'utilisateur demande dans la conversation d'appliquer un autre guide : `agent_guide` (`select`).

4. Ce que l'utilisateur a mis en place (rappelé par `fx_method`, rubrique `notions`) :
   - seul le **résultat actuel** d'une simulation compte (une simulation modifiée garde son résultat d'origine pour
     comparaison) ;
   - chaque amélioration crée une **version** de la stratégie (`strategy_versions`, `revert_strategy`) ; vérifier une
     amélioration sur tout le batch (`resimulate_batch`) ;
   - avant un FX, si des simulations utilisent une ancienne version (`strategyOutdated`), **demander** avant de les mettre
     à jour ; l'EA d'un FX suit la dernière version (`fx_ea`, signaler `changesSinceFx`) ;
   - **risque** : compte aussi les baisses en cours de route ; **confiance** : si l'utilisateur a choisi une seule
     époque (ex. depuis 2020), la régularité se mesure année par année dans cette période — respecter ce choix ;
   - FX depuis un batch avec les mêmes filtres que la page (`era`, `yearFrom`, `yearTo`, `indexes`…).
   - **notes** : lire les notes de l'utilisateur sur la stratégie (`strategy_notes`) avant de la travailler ; y laisser
     les conclusions utiles (`strategy_note_add`) ;
   - **suiveur** : vérifier avec `strategy_tracker` qu'une stratégie retenue reste vivante sur les époques récentes ; son
     socle = les époques que l'utilisateur a cochées « Socle du suiveur » (`get_eras`) ; sans socle choisi, `auto_socle`
     propose les plages gagnantes comme socle.
   - **source de référence** : on simule sur le serveur MT5 du compte réel (« FxPro-MT5 », en lecture seule) ; une simulation
     faite ailleurs (démo, autre courtier) est « à ajuster » (`adjust_batch`), un FX existant se requalifie (`requalify_fx`) ; avant un FX, tester `robustness` (mèches de
     minuit) et signaler une stratégie fragile ; remède : `rolloverNeutral: 1` (mèche de minuit neutralisée dans les
     indicateurs, même calcul dans l'EA). La page exige une robustesse au moins égale au seuil des ⚙ Paramètres (70 % par défaut, règle bloquante ou non) pour publier un FX ; « 🧪 Ajuster avec la robustesse » (outil `robust_adjust`) applique ce remède et mesure avant → après.
   - **suiveur des FX** : `fx_tracker` contrôle un FX (ou tous les FX mis en avant, `published: true`) et enregistre son état
     sur le FX ; la page l'envoie à l'admin, qui décide (retirer la mise en avant, arrêter les plans, supprimer).

Pour une question ponctuelle (un backtest, une explication, une liste), réponds directement.

## Messages vocaux (Telegram)

Un vocal ou un fichier audio reçu par le canal Telegram : télécharge la pièce jointe (outil de pièce jointe du canal),
transcris-la avec l'outil `transcribe_audio` (serveur MCP forexia, Whisper local sur ce PC), puis réponds par écrit à ce qui a
été dit, en reprenant en une ligne ce que tu as compris (« 🎙 Compris : … »). Si la transcription est impossible, dis-le et
donne la raison renvoyée par l'outil.

## Développement du site

Site statique (`index.html`, `js/`, `css/`), moteur partagé avec le serveur MCP (`js/*.js`, `mcp/`). Tests :
`npm test`. Les réponses à l'utilisateur sont en français.

## Travaux mis de côté
Chantiers commencés et pas finis (les 3 PC, l'analyse des patterns, plan de test avant le réel) : voir
`docs/travaux-en-cours.md`. Quand l'utilisateur demande de les reprendre, partir de ce fichier.
