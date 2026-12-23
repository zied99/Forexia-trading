# Forexia sur AWS : architecture cible et coûts

> Étude du 23/12/2026. Prix AWS **à la demande, approximatifs** (région Paris `eu-west-3`, ou Londres `eu-west-2` pour le
> trading), en dollars car AWS facture en $ (1 $ ≈ 0,95 €). À confirmer avec le calculateur officiel
> (calculator.aws) avant de s'engager. Les prix changent, et les remises « Savings Plan 1 an » (−30 à −40 % sur le
> calcul) ne sont pas comptées.

## 1. Le point clé : séparer la simulation de MT5

Aujourd'hui, tout tourne autour de MT5 sur des PC Windows :

| Brique | Où elle tourne aujourd'hui | Contrainte |
|---|---|---|
| Moteur de simulation (`js/*.js`) | dans le navigateur, et dans le serveur MCP (Node) | aucune : c'est du JavaScript pur |
| Données de cours, spreads, swaps | lues en direct dans MT5 via la passerelle (`bridge/forexia_bridge.py`) | **Windows + MT5 ouvert** (la librairie Python `MetaTrader5` n'existe que sous Windows) |
| Trading réel (EA pilote + `forexia_agent.py`) | PC trading, un MT5 par compte | **Windows + un terminal MT5 allumé par compte, 24 h/24 en semaine** |
| Base, comptes, alertes | Supabase | aucune |
| Agent IA (Claude Code, Telegram, suiveur) | PC simulation | abonnement Claude personnel |

**Pour profiter du cloud, la simulation ne doit plus dépendre d'un MT5 ouvert.** Le moteur est déjà en JavaScript : il peut
tourner sur des serveurs Linux qui démarrent à la demande et s'arrêtent seuls (Lambda / Fargate). Il suffit de **copier une
fois l'historique MT5 dans un stockage (S3)**, puis de le **mettre à jour chaque nuit**. Après ça :

- 1 ou 10 000 simulations en parallèle, sans PC ni MT5 ouvert ;
- les mêmes données pour tous les clients (« source de référence FxPro » figée et datée), donc des résultats reproductibles ;
- MT5 (Windows) ne sert plus qu'à deux choses : **récolter les données** et **exécuter les trades réels**.

## 2. Architecture cible

```mermaid
flowchart LR
  subgraph Clients
    U[Navigateur : simulateur v2, page client, admin]
    T[Telegram]
  end

  subgraph AWS_Paris["AWS Paris (eu-west-3)"]
    CF[CloudFront + S3<br/>site statique v2/client/admin]
    COG[Cognito<br/>comptes, rôles admin / client / abonné]
    API[API Gateway HTTP]
    L[Lambda Node<br/>API : stratégies, FX, plans, alertes]
    Q[SQS<br/>file des simulations / batchs]
    SIM[Lambda ou Fargate Spot<br/>moteur js/*.js en parallèle]
    S3D[(S3<br/>historique M1/H4, spreads, swaps<br/>format Parquet/JSON compressé)]
    DB[(RDS PostgreSQL<br/>ou Aurora Serverless)]
    EB[EventBridge Scheduler<br/>suiveur, contrôles, rapports]
    SES[SES e-mails]
    SM[Secrets Manager]
    AI[Lambda « IA »<br/>API Claude : conseiller, agent de recherche]
    W[Lambda Whisper ou Transcribe<br/>vocaux Telegram]
  end

  subgraph AWS_Londres["AWS Londres (eu-west-2), près des serveurs du courtier"]
    COL[EC2 Windows « collecteur »<br/>MT5 lecture seule → S3 chaque nuit]
    TR[EC2 Windows « trading »<br/>N terminaux MT5 + EA pilote + forexia_agent]
  end

  U --> CF --> U
  U --> COG
  U --> API --> L --> DB
  L --> Q --> SIM --> S3D
  SIM --> DB
  COL --> S3D
  TR <--> API
  EB --> SIM
  EB --> L --> SES
  T --> API --> AI
  AI --> L
  T --> W
  L --> SM
```

### Rôle de chaque brique

| Brique AWS | Remplace | Rôle |
|---|---|---|
| **S3 + CloudFront** | GitHub Pages | Héberge `v2/`, `client.html`, `admin.html` (HTTPS, nom de domaine, cache mondial). |
| **Cognito** | Supabase Auth | Comptes, mots de passe, MFA, groupes `admin` / `client` / `abonne-simulateur`. Gratuit jusqu'à 10 000 utilisateurs actifs par mois. |
| **API Gateway + Lambda (Node)** | requêtes directes à Supabase, fonctions SQL `agent_*` | API du site et des agents de trading : plans, statuts, alertes, FX. |
| **SQS + Lambda / Fargate Spot** | le navigateur et la passerelle du PC de simulation | Exécute les simulations et les batchs en parallèle : un batch de 500 simulations finit en quelques secondes au lieu de minutes. |
| **S3 « données de marché »** | MT5 ouvert sur le PC de simulation | Historique M1/H4 de toutes les paires FxPro, spreads, swaps et calendrier, versionnés (date d'extraction). |
| **EC2 Windows « collecteur »** | PC de simulation (rôle données) | Un MT5 en lecture seule (mot de passe investisseur) qui exporte chaque nuit les nouvelles bougies vers S3, puis s'arrête (allumé environ 1 h par jour). |
| **EC2 Windows « trading »** | PC de trading | Les terminaux MT5 des comptes réels et démo, avec l'EA pilote et `forexia_agent.py`. Le même code qu'aujourd'hui, sans changement. |
| **RDS PostgreSQL** | Supabase (base) | Mêmes tables (`plans`, `plan_status`, `alerts`, `machines`, `user_kv`…). Le schéma `supabase/schema.sql` est déjà du PostgreSQL. |
| **EventBridge Scheduler** | exécuteur du suiveur sur le PC (`mcp/suiveur.js`), `check_silent_machines` | Lance le suiveur des FX, la détection des machines muettes et les rapports, à heures fixes. |
| **SES** | Resend (Vault Supabase) | E-mails d'alerte et de notification client. |
| **Lambda « IA »** | Claude Code sur le PC de simulation | Conseiller IA de la page client et agent de recherche de FX, via **l'API Claude** (payée au token), avec les outils MCP `mcp/fx-tools.js`. |
| **Secrets Manager** | fichiers `suiveur.json`, Vault | Clés (API Claude, Telegram, SES, mots de passe investisseur MT5). |

### Choix importants

1. **Deux régions.** Le site, la base et les simulations vont à **Paris** (données des clients en France, RGPD). Les
   terminaux MT5 vont à **Londres**, où se trouvent la plupart des serveurs de trading des courtiers, ce qui donne moins de
   délai à l'exécution. Vérifier le ping vers « FxPro-MT5 » avant de choisir.
2. **Pas de NAT Gateway** : c'est un piège à 35 $/mois. Mettre les Lambda hors VPC, ou utiliser des « VPC endpoints » pour
   S3 et SQS.
3. **Trading isolé** : les machines de trading ne parlent qu'à l'API, avec une clé par machine, comme le rôle
   `machine_role` d'aujourd'hui. Elles n'ont pas d'accès direct à la base.
4. **Multi-clients** : chaque ligne de la base porte un `tenant_id` (l'abonné), et l'API filtre dessus. Un quota de
   simulations par mois et par formule protège la facture AWS.

## 3. Ce qui coûte, brique par brique

| Brique | Taille | Prix approximatif / mois |
|---|---|---|
| EC2 Windows t3.medium (2 vCPU, 4 Go) 24 h/24 | 1 à 2 terminaux MT5 | **≈ 63 $** (+ disque 50 Go ≈ 5 $) |
| EC2 Windows t3.large (2 vCPU, 8 Go) 24 h/24 | 3 à 5 terminaux MT5 | **≈ 100 $** (+ disque ≈ 6 $) |
| EC2 Windows m6i.2xlarge (8 vCPU, 32 Go) 24 h/24 | 15 à 20 terminaux MT5 | **≈ 600 $**, soit ≈ 30 à 40 $ par compte |
| EC2 Windows collecteur, allumé environ 1 h par jour | 1 MT5 en lecture seule | ≈ 3 à 5 $ |
| Lambda simulations | 1 simulation ≈ 1 s × 2 Go | ≈ 3 $ pour 100 000 simulations |
| S3 données de marché | ≈ 5 à 20 Go (toutes les paires, M1, 20 ans) | < 1 $ |
| RDS PostgreSQL db.t4g.micro → small | 20 Go | 16 $ → 30 $ (plus de 60 $ avec une copie de secours dans une 2ᵉ zone) |
| Cognito | < 10 000 utilisateurs actifs | 0 $ |
| CloudFront + S3 site | trafic modéré | 0 à 5 $ |
| API Gateway HTTP | 1 million de requêtes | ≈ 1 $ |
| SES e-mails | 10 000 e-mails | ≈ 1 $ |
| CloudWatch (journaux, alarmes) | quelques Go | 5 à 15 $ |
| Secrets Manager | 10 secrets | 4 $ |
| Adresse IPv4 publique | par machine | 3,6 $ chacune |
| WAF (protection du site, à partir des vrais clients) | 1 règle de base | ≈ 10 $ |
| **API Claude** (conseiller IA, agent de recherche) | au token | **variable**, voir plus bas |

**Repères pour l'IA** (API Claude, payée à l'usage) :

- **Conversation du conseiller client** : environ 20 000 jetons lus et 2 000 écrits, soit **quelques centimes**.
- **Session de recherche de FX par l'agent** (des dizaines d'appels d'outils) : **de 1 à 5 $** selon la durée.

Avec beaucoup de clients, c'est souvent **le premier poste de dépense**. Il faut un quota par formule.

## 4. Trois scénarios chiffrés

### A. Toi seul, sans les PC

| Poste | / mois |
|---|---|
| EC2 Windows « trading » t3.large 24 h/24 (tes comptes réel + démo, place pour 3 de plus) | ≈ 106 $ |
| EC2 Windows « simulation » t3.large allumé à la demande (≈ 4 h par jour en semaine, MT5 + passerelle actuelle, pour la transition) | ≈ 15 $ |
| Collecteur (une fois le moteur passé sur S3, il remplace la ligne du dessus) | ≈ 5 $ |
| Lambda + S3 + API + SES + journaux | ≈ 10 à 20 $ |
| Base : Supabase gardée (gratuit) **ou** RDS t4g.micro | 0 à 16 $ |
| Agent IA : Claude Code via ton abonnement, sur une petite machine Linux t4g.small (ou Claude Code sur le web comme maintenant) | 0 à 15 $ |
| **Total** | **≈ 140 à 180 $ (130 à 170 €) par mois** |

**À comparer** : tes 3 PC sont déjà achetés et consomment environ 15 à 25 € d'électricité par mois. Pour toi seul, **AWS
coûte plus cher**. Ce qu'AWS apporte :

- pas de coupure de courant ou de box internet pendant un trade ;
- pas de Windows Update qui redémarre le PC ;
- un accès de partout ;
- des sauvegardes.

**Compromis conseillé** : mettre **seulement le trading réel** sur une EC2 Windows (≈ 70 à 106 $). C'est là que la
fiabilité compte vraiment. Garder les PC pour la recherche.

### B. Simulateur vendu en service, environ 200 abonnés, sans trading pour leur compte

| Poste | / mois |
|---|---|
| Site, Cognito, API, Lambda (≈ 400 000 simulations par mois) | ≈ 30 à 50 $ |
| Collecteur MT5 + S3 | ≈ 10 $ |
| RDS t4g.small avec secours dans 2 zones | ≈ 60 $ |
| WAF, journaux, alarmes, sauvegardes | ≈ 30 $ |
| Conseiller IA (200 clients × 30 conversations) | ≈ 100 à 300 $ |
| Tes propres comptes de trading (scénario A) | ≈ 106 $ |
| **Total** | **≈ 350 à 550 $ par mois**, soit **2 à 3 $ par abonné** |

Avec un abonnement à 19 à 49 € par mois, l'infrastructure pèse moins de 10 % du chiffre d'affaires. À ajouter : Stripe
(≈ 1,5 % + 0,25 € par paiement), un nom de domaine, et la comptabilité.

### C. 1 000 clients avec un plan FX exécuté sur leur propre compte

Ici, ce qui coûte, ce sont **les terminaux MT5** : un compte égale un terminal allumé 24 h/24.

| Option | Coût par compte / mois | 1 000 comptes |
|---|---|---|
| EC2 Windows, environ 15 à 20 terminaux par m6i.2xlarge | ≈ 30 à 40 $ | **≈ 30 000 à 40 000 $** |
| EC2 Linux + Wine (MT5 tourne sous Wine, à valider avec l'EA pilote et l'agent), plus dense | ≈ 8 à 15 $ | ≈ 8 000 à 15 000 $ |
| **Un seul compte maître par stratégie** + copie chez le courtier (MAM/PAMM) ou signaux | ≈ 0 $ par client | **≈ 100 à 300 $** au total |

**Conclusion** : on ne fait pas tourner un MT5 par client. Le modèle qui passe à l'échelle est **un terminal par stratégie**,
que les clients copient (MAM chez le courtier, ou abonnement à un signal). Le reste de la plateforme (B) suit sans effort.

## 5. ⚠️ Avant de vendre à de vrais clients : la réglementation

Ce point compte plus que l'infrastructure. En France et dans l'UE (MiFID II, AMF / ACPR) :

| Ce que tu proposes | Statut | Ce qu'il faut |
|---|---|---|
| **Logiciel de simulation / backtest**, contenu éducatif | ✅ Libre | CGU claires, avertissements sur les risques (déjà présents dans la page). |
| **Signaux ou stratégies non personnalisés** (le client copie lui-même) | ⚠️ Zone grise | Avis d'un avocat. Communication très encadrée, pas de « gain promis ». |
| **Conseil personnalisé** (« mets 300 € sur ce plan ») | 🔒 Réglementé | Statut de CIF, inscription ORIAS, association agréée. Le **conseiller IA** de la page client tombe peut-être ici. |
| **Trader sur le compte d'un client** (les plans actuels, si le compte n'est pas le tien) | 🔒 Fortement réglementé | Agrément de **gestion de portefeuille pour compte de tiers** (AMF), ou passer par le MAM d'un courtier agréé qui porte la responsabilité. |

Le vocabulaire de la page client devra aussi changer : « médiane promise » et « objectif » ne doivent pas ressembler à des
promesses de gain. **Consulte un avocat spécialisé en services financiers** avant d'ouvrir à des clients payants.

Autre point : l'**abonnement Claude** est personnel. Un service vendu à des clients doit utiliser **l'API Claude** (contrat
commercial, facturation au token), pas Claude Code de ton abonnement.

## 6. Plan de migration par étapes (sans tout casser)

| Étape | Contenu | Gain | Coût ajouté |
|---|---|---|---|
| **1. Trading sur EC2** | Une EC2 Windows à Londres, MT5 FxPro et démo, `mettre-a-jour-agents.bat`. Rien d'autre ne change. | Fiabilité du réel | ≈ 70 à 106 $ |
| **2. Données sur S3** | Script collecteur (export MT5 → S3, nuit), et le moteur lit S3 au lieu de la passerelle. Le résultat est comparé avec la passerelle actuelle : il doit être identique. | Simulations sans MT5 ouvert | ≈ 5 $ |
| **3. Simulations en service** | API + SQS + Lambda : « Lancer un lot » envoie au cloud. La v2 affiche la progression. | Lots 10 à 100 fois plus rapides | ≈ 10 $ |
| **4. Base et comptes sur AWS** | `schema.sql` → RDS, Supabase Auth → Cognito, Resend → SES, fonctions SQL → Lambda | 100 % AWS | ≈ 20 à 60 $ |
| **5. Suiveur et agent IA dans le cloud** | EventBridge + Lambda pour le suiveur ; Lambda IA avec les outils MCP et l'API Claude ; Telegram par webhook | Plus de PC de simulation | IA à l'usage |
| **6. Ouverture commerciale** | `tenant_id`, formules et quotas, Stripe, CGU, nom de domaine, WAF, sauvegardes, **validation juridique** | Vendre | voir scénario B |

Les étapes 1 et 2 apportent déjà l'essentiel : fiabilité du réel et simulations sans PC. Elles se font sans toucher au site.
