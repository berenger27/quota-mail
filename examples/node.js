// quota-mail on Node.js 18+.
// Run with: BREVO_API_KEY=... RESEND_API_KEY=... MAILJET_API_KEY=... \
//           MAILJET_API_SECRET=... node examples/node.js you@example.com

import { createQuotaMail, brevo, resend, mailjet } from "../src/index.js";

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
  routes: {
    critical: ["brevo", "resend", "mailjet"],
    transactional: ["resend", "mailjet", "brevo"],
    normal: ["mailjet", "brevo", "resend"],
  },
  criticalReserve: 60,
  onAttempt: (attempt) => console.log("attempt:", attempt),
});

const to = process.argv[2] ?? "you@example.com";
const result = await mailer.send({
  from: { name: "quota-mail", email: "bonjour@example.com" },
  to,
  subject: "quota-mail test",
  html: "<p>Sent through whichever provider still had quota.</p>",
  text: "Sent through whichever provider still had quota.",
  category: "normal",
});

console.log("result:", result);
console.log("quota:", JSON.stringify(await mailer.quota(), null, 2));
