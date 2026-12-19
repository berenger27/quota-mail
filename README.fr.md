# quota-mail

Envoie tes e-mails transactionnels via **Brevo, Resend et Mailjet en même temps**, en respectant un **quota journalier par fournisseur**, avec **bascule automatique** en cas d’échec et une **réserve pour les e-mails critiques**.

Zéro dépendance. Node.js 18+, Cloudflare Workers, Bun, Deno — tout ce qui a `fetch`.

[English version](README.md)

## Pourquoi

Les plans e-mail gratuits sont généreux, mais chacun te plafonne par jour — en général environ 300/jour chez Brevo, 100/jour chez Resend, 200/jour chez Mailjet. Ensemble, ça fait **~600 e-mails/jour gratuitement**, à condition que quelque chose route chaque message vers un fournisseur qui a encore du quota, bascule quand l’un échoue, et garde de la place pour les e-mails qui ne doivent jamais attendre (codes de connexion, billets, avis de reversement).

C’est ce système qui tourne en production derrière [UBINI](https://ubini.click), plateforme de concours à votes et de billetterie en Afrique. Cette librairie, c’est cette couche de routage, extraite et nettoyée.

## Installation

```bash
npm install quota-mail
```

## Démarrage rapide

```js
import { createQuotaMail, brevo, resend, mailjet } from "quota-mail";

const mailer = createQuotaMail({
  providers: [
    brevo({ apiKey: process.env.BREVO_API_KEY, dailyQuota: 300 }),
    resend({ apiKey: process.env.RESEND_API_KEY, dailyQuota: 100 }),
    mailjet({
      apiKey: process.env.MAILJET_API_KEY,
      apiSecret: process.env.MAILJET_API_SECRET,
      dailyQuota: 200,
    }),
  ],
  // Ordre des fournisseurs selon la catégorie du message.
  routes: {
    critical: ["brevo", "resend", "mailjet"],       // codes, reversements
    transactional: ["resend", "mailjet", "brevo"],  // billets, reçus (PDF)
    normal: ["mailjet", "brevo", "resend"],         // le reste
  },
  // Garder toujours 60 envois de capacité totale pour le critique.
  criticalReserve: 60,
});

const result = await mailer.send({
  from: { name: "UBINI", email: "bonjour@ubini.click" },
  to: "client@example.com",
  subject: "Ton billet",
  html: "<p>Bonjour, voici ton billet.</p>",
  category: "transactional",
  attachments: [
    { filename: "billet.pdf", content: pdfBase64, contentType: "application/pdf" },
  ],
});

console.log(result.provider, result.id);
console.log(await mailer.quota()); // jauge par fournisseur + total
```

## Comportement

- **Routage selon les quotas.** Un fournisseur à sa limite du jour est sauté, le suivant prend le relais.
- **Bascule sans brûler de quota.** Les compteurs ne bougent qu’après confirmation d’envoi par le fournisseur. Si Brevo répond 429/5xx ou ne répond pas, Resend est essayé ensuite et le compteur Brevo reste intact.
- **Pas de bascule inutile.** Un 400/422 (le message lui-même est invalide) arrête tout de suite au lieu d’échouer partout de la même façon.
- **Réserve critique.** Les e-mails non critiques sont reportés avant de pouvoir manger les derniers envois de la réserve. Le critique (`category: "critical"` par défaut) passe toujours.
- **File d’attente.** Branche ton outbox sur `onDeferred` : l’e-mail reporté se résout en `{ ok: false, queued: true, reason }` au lieu de lever une erreur, tu le stockes et tu réessaies plus tard.
- **Observable.** Chaque résultat contient la trace complète des `attempts`, et `onAttempt` est appelé à chaque tentative pour tes logs.

## Où vivent les compteurs ?

Par défaut en mémoire — parfait pour un seul processus durable. En serverless/edge, passe un store partagé avec deux méthodes :

```js
{ get(key) -> Promise<number>, increment(key, by) -> Promise<number> }
```

Helper Cloudflare KV inclus : `cloudflareKVStore(env.MAIL_QUOTA_KV)`. KV est à cohérence éventuelle : en forte parallélisation, le compteur peut accuser un léger retard. Pour un comptage strict, branche le store sur D1/Postgres/Redis avec un incrément atomique — même interface. Voir [`examples/`](examples/).

## À retenir

- Vérifie ton domaine d’envoi (SPF/DKIM) chez **chaque** fournisseur, sinon les e-mails partiront en spam depuis ceux que tu as oubliés.
- Mets chaque `dailyQuota` à la limite réelle de ton plan, idéalement un peu en dessous, pour basculer avant que le fournisseur commence à rejeter.
- Cette librairie route et compte ; ce n’est pas une file d’attente. Pour une livraison garantie, stocke d’abord le message dans ton outbox et réessaie avec backoff — `onDeferred` est fait pour ça.

## Licence

MIT © [Bérenger ZOCLI](https://ubini.click)
