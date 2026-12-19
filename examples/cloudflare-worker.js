// quota-mail on Cloudflare Workers, counters in KV.
//
// wrangler.toml:
//   [[kv_namespaces]]
//   binding = "MAIL_QUOTA_KV"
//   id = "<your-kv-namespace-id>"
//
// Secrets (wrangler secret put ...):
//   BREVO_API_KEY, RESEND_API_KEY, MAILJET_API_KEY, MAILJET_API_SECRET

import { createQuotaMail, brevo, resend, mailjet, cloudflareKVStore } from "quota-mail";

function buildMailer(env) {
  return createQuotaMail({
    providers: [
      brevo({ apiKey: env.BREVO_API_KEY, dailyQuota: 300 }),
      resend({ apiKey: env.RESEND_API_KEY, dailyQuota: 100 }),
      mailjet({ apiKey: env.MAILJET_API_KEY, apiSecret: env.MAILJET_API_SECRET, dailyQuota: 200 }),
    ],
    routes: {
      critical: ["brevo", "resend", "mailjet"],
      transactional: ["resend", "mailjet", "brevo"],
      normal: ["mailjet", "brevo", "resend"],
    },
    criticalReserve: 60,
    store: cloudflareKVStore(env.MAIL_QUOTA_KV),
    // Deferred mail goes to your outbox instead of being lost.
    onDeferred: async (message, reason) => {
      await env.MAIL_QUOTA_KV.put(
        `outbox:${Date.now()}:${crypto.randomUUID()}`,
        JSON.stringify({ message, reason }),
      );
      return { queuedIn: "kv-outbox" };
    },
  });
}

export default {
  async fetch(request, env) {
    const mailer = buildMailer(env);
    const url = new URL(request.url);

    if (url.pathname === "/quota") {
      return Response.json(await mailer.quota());
    }

    if (url.pathname === "/send" && request.method === "POST") {
      const { to, subject, html, category } = await request.json();
      const result = await mailer.send({
        from: { name: "My App", email: "bonjour@example.com" },
        to,
        subject,
        html,
        category: category ?? "normal",
      });
      return Response.json(result, { status: result.ok ? 200 : 202 });
    }

    return new Response("quota-mail example", { status: 404 });
  },
};
