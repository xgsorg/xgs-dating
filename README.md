# XGS DATING

Site de dating autonome : inscription/connexion, profils avec galerie de photos,
découverte Like/Pass/Super Like, matchs mutuels, messagerie entre matchs,
« Qui t'a aimé », Premium Plus 14,99 $ CAD et Gold 29,99 $ CAD, Boost Profil
(24 h 6,99 $ / 3 jours 14,99 $ / 7 jours 24,99 $, taxes incluses, profil en
premier dans Découvrir) via Interac e-Transfer manuel, badge ✓ Vérifié gratuit
(selfie de vérification privé, approuvé par l'admin, supprimé après décision)
(code Stripe conservé mais dormant).
Node.js + Express. 18+ seulement.

## Base de données persistante (OBLIGATOIRE en production)
⚠️ Sur Railway/Render gratuit, le disque est **éphémère** : sans base externe, les
comptes, profils, messages ET photos sont **effacés à chaque redéploiement**.
Le site utilise donc **Postgres externe** dès que `DATABASE_URL` est défini, et les
photos téléversées sont stockées **dans la base** (servies par `/api/photo/:id`),
donc tout survit aux redéploiements. Sans `DATABASE_URL`, repli SQLite local
(développement seulement).

### Brancher Neon (Postgres gratuit, sans carte)
1. Crée un compte sur https://neon.tech (gratuit) → **New Project** (ex. `xgs-dating`).
2. Dashboard Neon → **Connection string** → copie la chaîne complète
   `postgres://...@...neon.tech/...?sslmode=require`.
3. Railway → projet → service `xgs-dating` → **Variables** → ajoute :
   `DATABASE_URL` = la chaîne copiée (colle-la toi-même, jamais dans un chat).
4. **Deploy**. Vérifie `https://<ton-site>/api/health` →
   `{"db":"postgres","persistent":true,...}`. Les tables se créent toutes seules
   au premier démarrage.

## Lancer en local
```bash
npm install
cp .env.example .env   # ajuster au besoin
npm start              # http://localhost:3000
```

## Déployer gratuitement sur Render
1. Crée un compte sur https://render.com (gratuit) et un compte GitHub si tu n'en as pas.
2. Mets ce dossier dans un dépôt GitHub (privé OK).
3. Sur Render : **New → Blueprint**, choisis le dépôt. Le fichier `render.yaml` configure
   tout (plan free, `npm install`, `npm start`, SESSION_SECRET généré).
   Ou **New → Web Service** manuellement : Build `npm install`, Start `npm start`.
4. Note l'URL fournie, ex. `https://xgs-dating.onrender.com`.
   ⚠️ Plan gratuit : le service s'endort après inactivité (premier chargement lent) et le
   disque est éphémère. Définis `DATABASE_URL` (Neon gratuit, voir plus haut) : comptes
   et photos vivent alors dans Postgres et survivent aux redéploiements.

## Domaine xgsdating.eu.org (deSEC)
Une fois la demande EU.org approuvée :
1. Sur Render : ton service → **Settings → Custom Domains → Add** `xgsdating.eu.org`
   (et `www.xgsdating.eu.org` si tu veux). Render affiche la cible CNAME à utiliser.
2. Sur https://desec.io → zone `xgsdating.eu.org` → ajoute :
   - `www` CNAME → la cible Render (ex. `xgs-dating.onrender.com`)
   - Pour la racine `@` : deSEC ne permet pas de CNAME à la racine ; utilise
     l'enregistrement ALIAS/ANAME si offert, sinon les adresses IP fournies par Render
     (A/AAAA), ou sers le site sur `www` et redirige la racine.
3. Mets `BASE_URL=https://xgsdating.eu.org` dans les variables Render.
4. Attends la propagation DNS et le certificat HTTPS automatique de Render.

## Paiement Interac (actif)
Les utilisateurs envoient un virement Interac à Xgsorg2009@gmail.com avec leur
email de compte + le nom du plan dans le message. Après réception, active le
Premium (30 jours) sur `/admin.html` avec le mot de passe `ADMIN_PASSWORD`
(variable d'environnement à définir en production).

## Boost Profil + badge vérifié
- **Boost** (onglet Premium) : l'utilisateur choisit un pack (24 h 6,99 $ /
  3 jours 14,99 $ / 7 jours 24,99 $, taxes incluses) → demande en attente +
  instructions Interac (message = email + nom du pack). Sur `/admin.html`,
  « Charger les demandes » → « Paiement reçu — activer » (ou activation
  manuelle par email). Profil boosté = premier dans Découvrir + badge 🚀.
  Les durées s'additionnent si un Boost est déjà actif.
- **Badge ✓ Vérifié** (gratuit, onglet Profil) : code pose `XGS-XXXX` à écrire
  sur papier, selfie privé comparé à la photo de profil par l'admin sur
  `/admin.html` (approuver/refuser). Selfie jamais public, supprimé après la
  décision ; refus = nouveau code pour réessayer.
- Migration DB additive et sûre au démarrage (colonnes `boost_until`,
  `verified`, `verified_at`, `verification_code` + tables `boost_requests`,
  `verification_requests`), Postgres et SQLite. Aucune nouvelle variable
  d'environnement.
- Tests : `npm test` (Boost, vérification, migration depuis l'ancien schéma).

## Stripe (dormant, non utilisé)
1. Crée un compte sur https://stripe.com (Canada), active-le avec tes infos bancaires.
2. Dashboard Stripe → Developers → API keys : copie la **Secret key** (`sk_live_...`,
   ou `sk_test_...` pour tester avec la carte 4242 4242 4242 4242).
3. Sur Render → Environment : `STRIPE_SECRET_KEY=sk_...`
   Sans cette clé, le site affiche « Paiement pas encore activé » et ne facture rien.
4. Webhook (active le Premium après paiement) : Stripe → Developers → Webhooks →
   Add endpoint `https://xgsdating.eu.org/api/stripe/webhook`, événement
   `checkout.session.completed`. Copie le signing secret dans `STRIPE_WEBHOOK_SECRET`.
5. Optionnel : crée des produits/prix récurrents ou uniques dans Stripe et mets leurs
   IDs dans `STRIPE_PRICE_PLUS` / `STRIPE_PRICE_GOLD`. Sinon, les prix dynamiques
   14,99 $ / 29,99 $ CAD (30 jours) sont utilisés automatiquement.

## Variables d'environnement
Voir `.env.example` : `DATABASE_URL` (Postgres Neon — obligatoire en production),
PORT, BASE_URL, ADMIN_PASSWORD, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PLUS,
STRIPE_PRICE_GOLD. `DB_PATH` seulement pour le repli SQLite local.

## Sécurité / modération
Mots de passe hachés (scrypt), sessions par cookie HttpOnly, vérification 18+ à
l'inscription, boutons Signaler/Bloquer, messagerie réservée aux matchs mutuels.
Aucun compte admin n'est créé par défaut ; les signalements sont dans la table
`reports` de la base de données.
