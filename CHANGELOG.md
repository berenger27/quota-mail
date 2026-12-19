# Changelog

## 0.1.0 — 2026-12-19

- First public release, extracted from the production mail routing behind UBINI.
- Providers: Brevo, Resend, Mailjet (attachments supported on all three).
- Daily quota per provider with automatic overflow and failover; failed sends never burn quota.
- Category routes (critical / transactional / normal) and a critical-mail reserve.
- Counter stores: in-memory and Cloudflare KV, plus a two-method interface for D1/Postgres/Redis.
- `onDeferred` queue hook, `onAttempt` observability hook, `quota()` gauge.
- Zero dependencies, Node.js 18+ and Cloudflare Workers, TypeScript types included.
