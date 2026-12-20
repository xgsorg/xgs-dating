# XGS DATING

Site de dating autonome : inscription/connexion, profils, découverte Like/Pass/Super Like,
matchs mutuels, messagerie entre matchs, « Qui t'a aimé », Premium Plus 14,99 $ CAD et
Gold 29,99 $ CAD via Stripe Checkout. Node.js + Express + SQLite intégré (node:sqlite),
aucune compilation native. 18+ seulement.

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
   disque est éphémère — la base SQLite et les photos téléversées sont perdues à chaque
   redéploiement/redémarrage. Pour de vrais utilisateurs, passe à un disque persistant
   Render (payant) ou à une base externe, et définis `DB_PATH` sur le disque monté.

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

## Stripe (paiements réels)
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
Voir `.env.example` : PORT, SESSION_SECRET, BASE_URL, STRIPE_SECRET_KEY,
STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PLUS, STRIPE_PRICE_GOLD, DB_PATH (optionnel).

## Sécurité / modération
Mots de passe hachés (scrypt), sessions par cookie HttpOnly, vérification 18+ à
l'inscription, boutons Signaler/Bloquer, messagerie réservée aux matchs mutuels.
Aucun compte admin n'est créé par défaut ; les signalements sont dans la table
`reports` de la base SQLite.
