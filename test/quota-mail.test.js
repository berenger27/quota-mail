import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createQuotaMail,
  brevo,
  resend,
  mailjet,
  memoryStore,
  QuotaMailError,
} from "../src/index.js";

const message = (overrides = {}) => ({
  from: { name: "UBINI", email: "bonjour@example.com" },
  to: "client@example.com",
  subject: "Ton billet",
  html: "<p>Bonjour</p>",
  ...overrides,
});

function fakeProvider(name, dailyQuota, behavior = {}) {
  const calls = [];
  return {
    name,
    dailyQuota,
    calls,
    async send(msg) {
      calls.push(msg);
      if (behavior.fail) {
        const error = new Error(behavior.fail);
        if (behavior.status) error.status = behavior.status;
        if (behavior.failover !== undefined) error.failover = behavior.failover;
        throw error;
      }
      return { id: `${name}-123` };
    },
  };
}

test("sends through the first provider and counts quota only on success", async () => {
  const a = fakeProvider("a", 2);
  const b = fakeProvider("b", 2);
  const mailer = createQuotaMail({ providers: [a, b] });

  const result = await mailer.send(message());
  assert.equal(result.ok, true);
  assert.equal(result.provider, "a");
  assert.equal(result.id, "a-123");
  assert.equal(b.calls.length, 0);

  const quota = await mailer.quota();
  assert.equal(quota.providers.a.used, 1);
  assert.equal(quota.providers.a.remaining, 1);
  assert.equal(quota.total.limit, 4);
  assert.equal(quota.total.remaining, 3);
});

test("overflows to the next provider when a daily quota is exhausted", async () => {
  const a = fakeProvider("a", 1);
  const b = fakeProvider("b", 10);
  const mailer = createQuotaMail({ providers: [a, b] });

  await mailer.send(message());
  const second = await mailer.send(message());
  assert.equal(second.provider, "b");
  assert.equal(second.attempts[0].status, "quota_exhausted");
  assert.equal(a.calls.length, 1);
});

test("fails over when a provider errors, without burning its quota", async () => {
  const a = fakeProvider("a", 10, { fail: "provider down", status: 503 });
  const b = fakeProvider("b", 10);
  const mailer = createQuotaMail({ providers: [a, b] });

  const result = await mailer.send(message());
  assert.equal(result.provider, "b");
  assert.equal(result.attempts[0].status, "failed");

  const quota = await mailer.quota();
  assert.equal(quota.providers.a.used, 0);
  assert.equal(quota.providers.b.used, 1);
});

test("stops immediately when the message itself is rejected (no failover)", async () => {
  const a = fakeProvider("a", 10, { fail: "invalid payload", status: 400, failover: false });
  const b = fakeProvider("b", 10);
  const mailer = createQuotaMail({ providers: [a, b] });

  await assert.rejects(mailer.send(message()), (error) => {
    assert.ok(error instanceof QuotaMailError);
    assert.equal(error.code, "PROVIDER_REJECTED");
    return true;
  });
  assert.equal(b.calls.length, 0);
});

test("routes categories to different provider orders", async () => {
  const brevoLike = fakeProvider("brevo", 300);
  const resendLike = fakeProvider("resend", 100);
  const mailjetLike = fakeProvider("mailjet", 200);
  const mailer = createQuotaMail({
    providers: [brevoLike, resendLike, mailjetLike],
    routes: {
      critical: ["brevo", "resend", "mailjet"],
      transactional: ["resend", "mailjet", "brevo"],
    },
  });

  const code = await mailer.send(message({ category: "critical" }));
  const ticket = await mailer.send(message({ category: "transactional" }));
  assert.equal(code.provider, "brevo");
  assert.equal(ticket.provider, "resend");
});

test("critical reserve defers normal mail but always lets critical mail pass", async () => {
  const only = fakeProvider("only", 3);
  const deferred = [];
  const mailer = createQuotaMail({
    providers: [only],
    criticalReserve: 1,
    onDeferred: async (msg, reason) => {
      deferred.push({ subject: msg.subject, reason });
      return { queueId: "q1" };
    },
  });

  await mailer.send(message());
  await mailer.send(message());
  // Remaining capacity (1) is now the critical reserve.
  const normal = await mailer.send(message({ subject: "Newsletter" }));
  assert.equal(normal.ok, false);
  assert.equal(normal.queued, true);
  assert.equal(normal.reason, "critical_reserve");
  assert.equal(normal.queueId, "q1");

  const critical = await mailer.send(message({ category: "critical", subject: "Code" }));
  assert.equal(critical.ok, true);
  assert.equal(deferred.length, 1);
});

test("throws ALL_QUOTAS_EXHAUSTED when every quota is full and no queue is set", async () => {
  const mailer = createQuotaMail({ providers: [fakeProvider("a", 1)] });
  await mailer.send(message());
  await assert.rejects(mailer.send(message()), (error) => error.code === "ALL_QUOTAS_EXHAUSTED");
});

test("throws ALL_PROVIDERS_FAILED when every available provider errors", async () => {
  const mailer = createQuotaMail({
    providers: [
      fakeProvider("a", 10, { fail: "down", status: 500 }),
      fakeProvider("b", 10, { fail: "down too", status: 502 }),
    ],
  });
  await assert.rejects(mailer.send(message()), (error) => {
    assert.equal(error.code, "ALL_PROVIDERS_FAILED");
    assert.equal(error.attempts.length, 2);
    return true;
  });
});

test("countRecipients counts one unit per recipient", async () => {
  const a = fakeProvider("a", 2);
  const mailer = createQuotaMail({ providers: [a], countRecipients: true });
  await mailer.send(message({ to: ["one@example.com", "two@example.com"] }));
  const quota = await mailer.quota();
  assert.equal(quota.providers.a.used, 2);
  assert.equal(quota.providers.a.remaining, 0);
});

test("rejects invalid messages before touching any provider", async () => {
  const a = fakeProvider("a", 10);
  const mailer = createQuotaMail({ providers: [a] });
  await assert.rejects(mailer.send(message({ to: "not-an-email" })), /Invalid recipient/);
  await assert.rejects(mailer.send(message({ subject: "" })), /subject/);
  assert.equal(a.calls.length, 0);
});

test("a shared store keeps counters across mailer instances", async () => {
  const store = memoryStore();
  const first = createQuotaMail({ providers: [fakeProvider("a", 5)], store });
  await first.send(message());
  const second = createQuotaMail({ providers: [fakeProvider("a", 5)], store });
  const quota = await second.quota();
  assert.equal(quota.providers.a.used, 1);
});

/* ---------------- Provider adapters (mocked fetch) ---------------- */

function mockFetch(capture, responseBody, status = 200) {
  return async (url, options) => {
    capture.url = url;
    capture.options = options;
    capture.body = JSON.parse(options.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(responseBody),
    };
  };
}

test("brevo adapter builds the right request, attachments included", async () => {
  const capture = {};
  const provider = brevo({
    apiKey: "test-key",
    fetch: mockFetch(capture, { messageId: "<abc@brevo>" }, 201),
  });
  const mailer = createQuotaMail({ providers: [provider] });
  const result = await mailer.send(
    message({
      attachments: [{ filename: "billet.pdf", content: "UERG", contentType: "application/pdf" }],
    }),
  );
  assert.equal(result.id, "<abc@brevo>");
  assert.equal(capture.url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(capture.options.headers["api-key"], "test-key");
  assert.equal(capture.body.sender.email, "bonjour@example.com");
  assert.equal(capture.body.to[0].email, "client@example.com");
  assert.deepEqual(capture.body.attachment, [{ name: "billet.pdf", content: "UERG" }]);
});

test("resend adapter builds the right request", async () => {
  const capture = {};
  const provider = resend({ apiKey: "re_test", fetch: mockFetch(capture, { id: "email_1" }) });
  const mailer = createQuotaMail({ providers: [provider] });
  const result = await mailer.send(message());
  assert.equal(result.id, "email_1");
  assert.equal(capture.url, "https://api.resend.com/emails");
  assert.equal(capture.options.headers.authorization, "Bearer re_test");
  assert.equal(capture.body.from, "UBINI <bonjour@example.com>");
  assert.deepEqual(capture.body.to, ["client@example.com"]);
});

test("mailjet adapter builds the right request and reads the message id", async () => {
  const capture = {};
  const provider = mailjet({
    apiKey: "key",
    apiSecret: "secret",
    fetch: mockFetch(capture, {
      Messages: [{ Status: "success", To: [{ MessageID: 987654 }] }],
    }),
  });
  const mailer = createQuotaMail({ providers: [provider] });
  const result = await mailer.send(message());
  assert.equal(result.id, "987654");
  assert.equal(capture.url, "https://api.mailjet.com/v3.1/send");
  assert.equal(capture.body.Messages[0].From.Email, "bonjour@example.com");
  assert.equal(capture.body.Messages[0].Subject, "Ton billet");
});

test("a 429 from one provider fails over to the next", async () => {
  const limited = brevo({
    apiKey: "k",
    fetch: mockFetch({}, { message: "quota" }, 429),
  });
  const backup = resend({ apiKey: "r", fetch: mockFetch({}, { id: "ok" }) });
  const mailer = createQuotaMail({ providers: [limited, backup] });
  const result = await mailer.send(message());
  assert.equal(result.provider, "resend");
  assert.equal(result.attempts[0].httpStatus, 429);
});
