# Notifications push d’iFosse

## Sur le téléphone

Dans **Mon profil**, activer les notifications push et accepter la demande du
navigateur. Le choix s’applique à cet appareil et peut être révoqué depuis le
profil. Sur iPhone et iPad, ouvrir iFosse depuis son icône sur l’écran d’accueil
avec iOS ou iPadOS 16.4 ou plus récent. Sur Android, utiliser un navigateur
compatible comme Chrome. [WebKit](https://webkit.org/blog/13878/),
[Chrome](https://developer.chrome.com/docs/capabilities/web-apis/badging-api/).

L’organisateur enregistre la fosse, choisit **Annoncer la séance** et confirme.
iFosse ajoute le message à la cloche et met le push en file pour les appareils
déjà inscrits. La notification affiche un texte générique sur l’écran verrouillé.
Le lien ouvre la séance sur l’origine iFosse de l’appareil, avec la connexion
habituelle si nécessaire.

## Mise en service sur staging

1. Appliquer les migrations d’iFosse jusqu’à `20261202130000_web_push.sql`
   sur **ifosse-staging** (`btpojwwwsxrepsehmxbm`). Déployer le frontend sur
   `https://ifosse-staging.netlify.app`. Les abonnements sont réservés à cette
   adresse de recette stable.
2. Créer une paire VAPID P-256 propre au staging et un secret d’appel aléatoire
   d’au moins 32 caractères encodés en base64url. Le CLI `web-push` peut générer
   la paire (`npx --yes web-push@3.6.7 generate-vapid-keys --json`). Par exemple,
   `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`
   génère le secret d’appel. Traiter ces sorties comme des secrets privés.
3. Enregistrer les variables ci-dessous dans les Edge Function Secrets du même
   projet. Déployer ensuite `web-push-dispatch` sans vérification JWT de la
   passerelle, comme déclaré dans `supabase/config.toml`.

   | Variable | Valeur staging |
   | --- | --- |
   | `WEB_PUSH_ENABLED` | `true` |
   | `WEB_PUSH_ENV` | `preview` |
   | `WEB_PUSH_DISPATCH_SECRET` | Secret d’appel aléatoire |
   | `WEB_PUSH_VAPID_SUBJECT` | Adresse `mailto:` de contact du club |
   | `WEB_PUSH_VAPID_PUBLIC_KEY` | Clé publique de la paire staging |
   | `WEB_PUSH_VAPID_PRIVATE_KEY` | Clé privée de la paire staging |

   ```sh
   npx supabase functions deploy web-push-dispatch --project-ref btpojwwwsxrepsehmxbm
   ```

   Les secrets peuvent être saisis dans le Dashboard ou transmis avec
   `supabase secrets set --env-file` à partir d’un fichier local privé. La clé
   Supabase de service provient de l’environnement de la fonction.
   [Documentation Supabase](https://supabase.com/docs/guides/functions/secrets).
4. Appeler la fonction en `GET` avec `Authorization: Bearer <secret d’appel>`.
   Attendre la réponse `READY`, l’environnement `preview` et la clé publique
   attendue. Cette vérification ne réclame aucun message. Mettre le secret d’appel
   dans Vault sous le nom `ifosse_web_push_dispatch_secret`.
5. Activer `pg_cron` et `pg_net`. Créer une seule tâche du nom ci-dessous. Elle
   appelle la fonction chaque minute pendant que le push est activé. Vérifier
   le projet dans le Dashboard avant de créer la tâche.

   ```sql
   select cron.schedule('ifosse-web-push-dispatch', '* * * * *', $cron$
     select net.http_post(
       url := 'https://btpojwwwsxrepsehmxbm.supabase.co/functions/v1/web-push-dispatch',
       headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization',
         'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                       where name = 'ifosse_web_push_dispatch_secret')),
       body := '{}'::jsonb,
       timeout_milliseconds := 55000
     ) where exists (select 1 from public.app_web_push_settings where singleton and enabled);
   $cron$);
   ```

6. Vérifier que la boîte iFosse est [activée](in-app-notifications.md). Configurer
   l’origine et la même clé publique en base, puis activer le push. La clé
   privée VAPID reste dans les secrets de la fonction.

   ```sql
   update public.app_web_push_settings
   set app_origin = 'https://ifosse-staging.netlify.app',
       public_key = '<clé publique VAPID staging>',
       enabled = true
   where singleton;
   ```

## Recette et exploitation

- Avec deux comptes de test distincts sur staging, activer les alertes sur un
  Android et un iPhone réels avec le compte destinataire. Fermer iFosse et faire
  confirmer une annonce de test par l’organisateur. Vérifier l’alerte sur les
  deux appareils et l’ouverture de la séance depuis l’alerte. Vérifier la
  présence du message dans la cloche et le compteur. Désactiver l’un des deux
  appareils et recommencer sur une nouvelle séance.
- Le worker réserve les envois à traiter et valide l’abonnement juste avant
  transmission. Une acceptation par le service push correspond à sa prise en
  charge. Les délais dépendent du réseau, du navigateur et des réglages du
  téléphone. Un échec push laisse le message disponible dans iFosse. Un appareil
  qui s’abonne après l’annonce recevra les prochaines annonces.
- Un abonnement expiré chez le fournisseur est retiré. Un refus explicite HTTP
  429 peut être retenté avec un délai croissant, jusqu’à cinq tentatives et avant
  l’expiration de l’annonce. Une réponse incertaine ou un bail expiré clôt le
  traitement. Les livraisons expirent au plus tard une heure après l’annonce ou à
  la fin de la séance. Les reçus sont conservés jusqu’à 30 jours et sont retirés
  aussi lorsque leur abonnement ou message est supprimé.
- Pour suspendre les nouveaux envois, remettre `enabled = false` sur le singleton
  de `app_web_push_settings`. Les tâches en attente encore éligibles peuvent
  reprendre à la réactivation. Suspendre aussi la tâche Cron et désactiver
  `WEB_PUSH_ENABLED` avant de restaurer une sauvegarde. Examiner les envois en
  attente et rétablir les paramètres du projet avant de reprendre.
- Pour la production, répéter la recette avec les paramètres propres à
  **ifosse-production** (`qjrpxuatsnvrqxhzklzq`), `WEB_PUSH_ENV=production`,
  l’origine `https://ifosse.netlify.app` et de nouveaux secrets. Adapter le projet
  dans l’URL de la tâche Cron. Toute rotation de la paire VAPID demande de
  réactiver les abonnements des appareils avec la nouvelle clé.

[Planification Supabase](https://supabase.com/docs/guides/functions/schedule-functions).
