# Contributing

Thanks for helping quota-mail grow. Issues and pull requests are welcome in English or French.

## Adding a provider

A provider is a small factory returning `{ name, dailyQuota, send(message, ctx) }`:

1. Add the adapter in `src/index.js`, next to `brevo`, `resend` and `mailjet`.
2. `message` arrives normalized: `{ from: {email, name}, to: [{email, name}], subject, html, text, replyTo, headers, tags, attachments: [{filename, content (base64), contentType}], category }`.
3. Throw on failure. Use the internal `httpError` helper so 400/422 stop routing and everything else fails over.
4. Return `{ id }` with the provider's message id when available.
5. Add the TypeScript signature in `src/index.d.ts` and a mocked-fetch test in `test/quota-mail.test.js`.
6. Mention the provider's typical free-plan daily quota in the README.

## Running tests

```bash
npm test
```

No dependencies to install: tests use the built-in Node.js test runner with mocked `fetch`.

## Ground rules

- Zero runtime dependencies, ever. It must keep running on Cloudflare Workers.
- Never commit API keys or real recipient data, including in tests and examples.
- Keep the public API small: routing, quotas, failover, reserve. Queues and templates belong in userland, behind `onDeferred`.
