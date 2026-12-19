# quota-mail

Send transactional email through **Brevo, Resend and Mailjet at the same time**, respecting a **daily quota per provider**, with **automatic failover** and a **reserve for critical mail**.

Zero dependencies. Node.js 18+, Cloudflare Workers, Bun, Deno — anything with `fetch`.

[Version française](README.fr.md)

## Why

Free email plans are generous, but each one caps you per day — typically around 300/day on Brevo, 100/day on Resend, 200/day on Mailjet. Used together, that's **~600 emails/day for free**, if something routes each message to a provider that still has quota, fails over when one errors, and keeps room for the mail that must never wait (login codes, tickets, payout notices).

That something is what runs in production behind [UBINI](https://ubini.click), a contest-voting and ticketing platform in Africa. This library is that routing layer, extracted and cleaned up.

## Install

```bash
npm install quota-mail
```

## Quick start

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
  // Provider order per message category.
  routes: {
    critical: ["brevo", "resend", "mailjet"],       // login codes, payouts
    transactional: ["resend", "mailjet", "brevo"],  // tickets, receipts (PDF)
    normal: ["mailjet", "brevo", "resend"],         // everything else
  },
  // Always keep 60 sends of total capacity for critical mail.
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

console.log(result.provider, result.id); // e.g. "resend", "email_123"
console.log(await mailer.quota());
// {
//   day: "2026-12-19",
//   providers: {
//     brevo:   { used: 18, limit: 300, remaining: 282 },
//     resend:  { used: 14, limit: 100, remaining: 86 },
//     mailjet: { used: 1,  limit: 200, remaining: 199 }
//   },
//   total: { used: 33, limit: 600, remaining: 567 },
//   criticalReserve: 60
// }
```

## How it behaves

- **Quota-aware routing.** A provider at its daily limit is skipped, the next one takes over.
- **Failover without burning quota.** Counters only move after a provider confirms the send. If Brevo returns 429/5xx or times out, Resend is tried next and Brevo's counter is untouched.
- **No pointless failover.** A 400/422 (the message itself is invalid) stops immediately instead of failing identically everywhere.
- **Critical reserve.** Non-critical mail is deferred before it can eat the last `criticalReserve` sends. Critical mail (`category: "critical"` by default) always passes.
- **Queue hook.** Plug your outbox into `onDeferred`: deferred mail resolves as `{ ok: false, queued: true, reason }` instead of throwing, so you can store it and retry tomorrow — or in 5 minutes.
- **Observable.** Every result carries the full `attempts` trail, and `onAttempt` fires per attempt for logging/metrics.

## Where do counters live?

By default, in memory — fine for one long-lived process. On serverless/edge, pass a shared store with two methods:

```js
{ get(key) -> Promise<number>, increment(key, by) -> Promise<number> }
```

Cloudflare KV helper included:

```js
import { cloudflareKVStore } from "quota-mail";

const mailer = createQuotaMail({
  providers: [/* ... */],
  store: cloudflareKVStore(env.MAIL_QUOTA_KV),
});
```

KV is eventually consistent, so under heavy parallelism counts can lag slightly. For strict counting, back the store with D1/Postgres/Redis and an atomic increment — the interface is the same. See [`examples/`](examples/).

## Options

| Option | Default | Meaning |
|---|---|---|
| `providers` | — | Providers in default priority order. `brevo()`, `resend()`, `mailjet()`, or any `{ name, dailyQuota, send(message, ctx) }`. |
| `store` | `memoryStore()` | Daily counter store. |
| `routes` | `{}` | Provider order per category. Providers missing from a route remain last-resort overflow. |
| `criticalReserve` | `0` | Sends of total capacity kept for critical mail. |
| `criticalCategory` | `"critical"` | Category name treated as critical. |
| `countRecipients` | `false` | Count one quota unit per recipient instead of per message. |
| `timeZone` | `"UTC"` | Timezone of the daily quota reset. |
| `timeoutMs` | `15000` | Per-provider timeout. |
| `fetch` | global `fetch` | Custom fetch implementation. |
| `onDeferred` | — | Queue hook for mail that must wait. |
| `onAttempt` | — | Observability hook, called per attempt. |

## Errors

`send()` throws `QuotaMailError` with a `code`:

- `ALL_QUOTAS_EXHAUSTED` — every provider is at its daily limit (only when no `onDeferred` is set).
- `CRITICAL_RESERVE` — non-critical mail held back by the reserve (same condition).
- `ALL_PROVIDERS_FAILED` — every provider with quota errored. See `error.attempts`.
- `PROVIDER_REJECTED` — the message itself was rejected (400/422).
- `INVALID_MESSAGE` / `INVALID_PROVIDER` / `INVALID_ROUTE` — configuration or message problem, caught before any send.

## Custom providers

Any object with this shape works — add your own provider in a few lines:

```js
const myProvider = {
  name: "my-provider",
  dailyQuota: 500,
  async send(message, { fetch, timeoutMs }) {
    // message is normalized: { from: {email, name}, to: [{email, name}],
    // subject, html, text, replyTo, headers, tags, attachments, category }
    // Throw on failure; set error.failover = false to stop routing.
    return { id: "provider-message-id" };
  },
};
```

Pull requests adding providers (Postmark, SES, SendGrid, Scaleway TEM…) are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Notes

- Verify your sending domain (SPF/DKIM) at **every** provider you route through, or mail will land in spam from the ones you forgot.
- Set each `dailyQuota` to your actual plan limit, ideally a little below it, so you fail over before the provider starts rejecting.
- This library routes and counts; it is not a queue. For guaranteed delivery, store the message in your own outbox first and retry with backoff — `onDeferred` is the hook for that.

## License

MIT © [Bérenger ZOCLI](https://ubini.click)
