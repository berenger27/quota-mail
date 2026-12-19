/**
 * quota-mail — send transactional email through several providers,
 * respecting a daily quota per provider, with automatic failover.
 *
 * Zero dependencies. Works on Node.js 18+, Cloudflare Workers, Bun and Deno
 * (anything with a global `fetch`).
 *
 * Built after running a production platform on three free email plans at
 * once: Brevo for critical mail, Resend for tickets/receipts with PDF
 * attachments, Mailjet as overflow — 600 emails/day instead of 300.
 */

export class QuotaMailError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ attempts?: object[], cause?: unknown }} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = "QuotaMailError";
    this.code = code;
    this.attempts = details.attempts ?? [];
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/* ------------------------------------------------------------------ */
/* Stores: where the daily counters live                               */
/* ------------------------------------------------------------------ */

/**
 * In-memory counter store. Fine for a single long-lived process and for
 * tests. On serverless/edge, use a shared store (KV, D1, Redis, Postgres…)
 * through the same two-method interface:
 *   { get(key) -> Promise<number>, increment(key, by) -> Promise<number> }
 */
export function memoryStore() {
  const counters = new Map();
  return {
    async get(key) {
      return counters.get(key) ?? 0;
    },
    async increment(key, by = 1) {
      const next = (counters.get(key) ?? 0) + by;
      counters.set(key, next);
      return next;
    },
    /** Test/debug helper, not part of the required interface. */
    _counters: counters,
  };
}

/**
 * Counter store backed by a Cloudflare KV namespace.
 * Note: KV is eventually consistent, so under heavy parallelism the counter
 * can lag slightly. For strict counting, back the store with D1/Postgres
 * and an atomic `UPDATE ... SET used = used + ?`.
 */
export function cloudflareKVStore(kv, { prefix = "quota-mail:" } = {}) {
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    throw new QuotaMailError("INVALID_STORE", "cloudflareKVStore expects a KV namespace binding.");
  }
  return {
    async get(key) {
      const value = await kv.get(prefix + key);
      return value ? Number.parseInt(value, 10) || 0 : 0;
    },
    async increment(key, by = 1) {
      const next = (await this.get(key)) + by;
      // Keep counters for 3 days, then let them expire on their own.
      await kv.put(prefix + key, String(next), { expirationTtl: 3 * 24 * 60 * 60 });
      return next;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Message normalization                                               */
/* ------------------------------------------------------------------ */

function normalizeAddress(address, field) {
  if (typeof address === "string") {
    const match = address.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
    if (match) return { name: match[1] || undefined, email: match[2].trim() };
    return { email: address.trim() };
  }
  if (address && typeof address.email === "string") {
    return { name: address.name || undefined, email: address.email.trim() };
  }
  throw new QuotaMailError("INVALID_MESSAGE", `Invalid ${field} address.`);
}

function normalizeMessage(message) {
  if (!message || typeof message !== "object") {
    throw new QuotaMailError("INVALID_MESSAGE", "send() expects a message object.");
  }
  const to = (Array.isArray(message.to) ? message.to : [message.to]).map((a) =>
    normalizeAddress(a, "to"),
  );
  if (!message.from) throw new QuotaMailError("INVALID_MESSAGE", "message.from is required.");
  if (!message.subject) throw new QuotaMailError("INVALID_MESSAGE", "message.subject is required.");
  if (!message.html && !message.text) {
    throw new QuotaMailError("INVALID_MESSAGE", "message.html or message.text is required.");
  }
  for (const addr of to) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr.email)) {
      throw new QuotaMailError("INVALID_MESSAGE", `Invalid recipient email: ${addr.email}`);
    }
  }
  return {
    from: normalizeAddress(message.from, "from"),
    to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    replyTo: message.replyTo ? normalizeAddress(message.replyTo, "replyTo") : undefined,
    headers: message.headers ?? {},
    tags: message.tags ?? [],
    attachments: (message.attachments ?? []).map((a) => ({
      filename: a.filename ?? a.name,
      content: a.content, // base64 string
      contentType: a.contentType ?? a.type ?? "application/octet-stream",
    })),
    category: message.category ?? "normal",
  };
}

function formatAddress({ name, email }) {
  return name ? `${name} <${email}>` : email;
}

async function providerFetch(fetchImpl, url, options, timeoutMs) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, { ...options, signal: controller?.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readBody(response) {
  const text = await response.text().catch(() => "");
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
}

function httpError(provider, status, bodyText) {
  const error = new Error(`${provider} responded ${status}: ${bodyText.slice(0, 300)}`);
  error.status = status;
  // 400/422 usually mean the message itself is invalid: trying the next
  // provider would fail the same way. Everything else is worth a failover
  // (quota exhausted at the provider, sender not verified there, 5xx, 429…).
  error.failover = status !== 400 && status !== 422;
  return error;
}

/* ------------------------------------------------------------------ */
/* Provider adapters                                                   */
/* ------------------------------------------------------------------ */

/**
 * Brevo (formerly Sendinblue) — https://developers.brevo.com
 * Free plan is typically 300 emails/day.
 */
export function brevo({ apiKey, dailyQuota = 300, name = "brevo", fetch: fetchImpl } = {}) {
  if (!apiKey) throw new QuotaMailError("INVALID_PROVIDER", "brevo() requires an apiKey.");
  return {
    name,
    dailyQuota,
    async send(message, { fetch: runtimeFetch, timeoutMs }) {
      const doFetch = fetchImpl ?? runtimeFetch;
      const response = await providerFetch(
        doFetch,
        "https://api.brevo.com/v3/smtp/email",
        {
          method: "POST",
          headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            sender: { email: message.from.email, name: message.from.name },
            to: message.to.map((a) => ({ email: a.email, name: a.name })),
            subject: message.subject,
            htmlContent: message.html,
            textContent: message.text,
            replyTo: message.replyTo
              ? { email: message.replyTo.email, name: message.replyTo.name }
              : undefined,
            headers: Object.keys(message.headers).length ? message.headers : undefined,
            tags: message.tags.length ? message.tags : undefined,
            attachment: message.attachments.length
              ? message.attachments.map((a) => ({ name: a.filename, content: a.content }))
              : undefined,
          }),
        },
        timeoutMs,
      );
      const { text, json } = await readBody(response);
      if (!response.ok) throw httpError(name, response.status, text);
      return { id: json?.messageId };
    },
  };
}

/**
 * Resend — https://resend.com/docs
 * Free plan is typically 100 emails/day.
 */
export function resend({ apiKey, dailyQuota = 100, name = "resend", fetch: fetchImpl } = {}) {
  if (!apiKey) throw new QuotaMailError("INVALID_PROVIDER", "resend() requires an apiKey.");
  return {
    name,
    dailyQuota,
    async send(message, { fetch: runtimeFetch, timeoutMs }) {
      const doFetch = fetchImpl ?? runtimeFetch;
      const response = await providerFetch(
        doFetch,
        "https://api.resend.com/emails",
        {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            from: formatAddress(message.from),
            to: message.to.map(formatAddress),
            subject: message.subject,
            html: message.html,
            text: message.text,
            reply_to: message.replyTo ? formatAddress(message.replyTo) : undefined,
            headers: Object.keys(message.headers).length ? message.headers : undefined,
            tags: message.tags.length
              ? message.tags.map((t) =>
                  typeof t === "string" ? { name: "tag", value: t } : t,
                )
              : undefined,
            attachments: message.attachments.length
              ? message.attachments.map((a) => ({ filename: a.filename, content: a.content }))
              : undefined,
          }),
        },
        timeoutMs,
      );
      const { text, json } = await readBody(response);
      if (!response.ok) throw httpError(name, response.status, text);
      return { id: json?.id };
    },
  };
}

/**
 * Mailjet — https://dev.mailjet.com
 * Free plan is typically 200 emails/day.
 */
export function mailjet({ apiKey, apiSecret, dailyQuota = 200, name = "mailjet", fetch: fetchImpl } = {}) {
  if (!apiKey || !apiSecret) {
    throw new QuotaMailError("INVALID_PROVIDER", "mailjet() requires apiKey and apiSecret.");
  }
  const basic =
    typeof btoa !== "undefined"
      ? btoa(`${apiKey}:${apiSecret}`)
      : Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
  return {
    name,
    dailyQuota,
    async send(message, { fetch: runtimeFetch, timeoutMs }) {
      const doFetch = fetchImpl ?? runtimeFetch;
      const response = await providerFetch(
        doFetch,
        "https://api.mailjet.com/v3.1/send",
        {
          method: "POST",
          headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
          body: JSON.stringify({
            Messages: [
              {
                From: { Email: message.from.email, Name: message.from.name },
                To: message.to.map((a) => ({ Email: a.email, Name: a.name })),
                Subject: message.subject,
                HTMLPart: message.html,
                TextPart: message.text,
                ReplyTo: message.replyTo
                  ? { Email: message.replyTo.email, Name: message.replyTo.name }
                  : undefined,
                Headers: Object.keys(message.headers).length ? message.headers : undefined,
                Attachments: message.attachments.length
                  ? message.attachments.map((a) => ({
                      ContentType: a.contentType,
                      Filename: a.filename,
                      Base64Content: a.content,
                    }))
                  : undefined,
              },
            ],
          }),
        },
        timeoutMs,
      );
      const { text, json } = await readBody(response);
      if (!response.ok) throw httpError(name, response.status, text);
      const first = json?.Messages?.[0];
      if (first && first.Status && first.Status !== "success") {
        throw httpError(name, 502, JSON.stringify(first.Errors ?? first));
      }
      return { id: first?.To?.[0]?.MessageID ? String(first.To[0].MessageID) : undefined };
    },
  };
}

/* ------------------------------------------------------------------ */
/* The router                                                          */
/* ------------------------------------------------------------------ */

function dayKeyIn(timeZone, now = new Date()) {
  // en-CA gives YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * @param {object} options
 * @param {Array<{name:string, dailyQuota:number, send:Function}>} options.providers
 *        Providers in default priority order. Build them with brevo(),
 *        resend(), mailjet(), or any object with the same shape.
 * @param {object} [options.store] Counter store. Defaults to memoryStore().
 * @param {Object<string,string[]>} [options.routes]
 *        Provider order per message category, e.g.
 *        { critical: ["brevo","resend","mailjet"],
 *          transactional: ["resend","mailjet","brevo"] }
 * @param {number} [options.criticalReserve=0]
 *        Keep this many sends of total daily capacity for critical mail.
 *        Non-critical mail is deferred (queued or rejected) before it can
 *        eat into the reserve. Critical mail always passes.
 * @param {string} [options.criticalCategory="critical"]
 * @param {boolean} [options.countRecipients=false]
 *        Count one quota unit per recipient instead of per message.
 * @param {string} [options.timeZone="UTC"] Timezone of the daily reset.
 * @param {Function} [options.fetch] Custom fetch implementation.
 * @param {number} [options.timeoutMs=15000] Per-provider timeout.
 * @param {Function} [options.onDeferred]
 *        Called with (message, reason) when a message cannot be sent now
 *        (reserve reached or every quota exhausted). Return a value to have
 *        send() resolve with { queued: true, ... } instead of throwing —
 *        plug your outbox/queue here.
 * @param {Function} [options.onAttempt] Observability hook per attempt.
 */
export function createQuotaMail(options = {}) {
  const {
    providers,
    store = memoryStore(),
    routes = {},
    criticalReserve = 0,
    criticalCategory = "critical",
    countRecipients = false,
    timeZone = "UTC",
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    onDeferred,
    onAttempt,
  } = options;

  if (!Array.isArray(providers) || providers.length === 0) {
    throw new QuotaMailError("INVALID_OPTIONS", "createQuotaMail() requires at least one provider.");
  }
  const byName = new Map();
  for (const provider of providers) {
    if (!provider?.name || typeof provider.send !== "function" || !(provider.dailyQuota > 0)) {
      throw new QuotaMailError(
        "INVALID_PROVIDER",
        "Each provider needs { name, dailyQuota > 0, send(message, ctx) }.",
      );
    }
    if (byName.has(provider.name)) {
      throw new QuotaMailError("INVALID_PROVIDER", `Duplicate provider name: ${provider.name}`);
    }
    byName.set(provider.name, provider);
  }
  if (typeof fetchImpl !== "function") {
    throw new QuotaMailError("INVALID_OPTIONS", "No fetch implementation available; pass options.fetch.");
  }

  const counterKey = (providerName) => `${dayKeyIn(timeZone)}:${providerName}`;

  async function quota() {
    const day = dayKeyIn(timeZone);
    const perProvider = {};
    let used = 0;
    let limit = 0;
    for (const provider of providers) {
      const providerUsed = await store.get(counterKey(provider.name));
      perProvider[provider.name] = {
        used: providerUsed,
        limit: provider.dailyQuota,
        remaining: Math.max(0, provider.dailyQuota - providerUsed),
      };
      used += providerUsed;
      limit += provider.dailyQuota;
    }
    return {
      day,
      providers: perProvider,
      total: { used, limit, remaining: Math.max(0, limit - used) },
      criticalReserve,
    };
  }

  function orderedProviders(category) {
    const route = routes[category];
    if (!route) return providers;
    const ordered = [];
    for (const name of route) {
      const provider = byName.get(name);
      if (!provider) {
        throw new QuotaMailError("INVALID_ROUTE", `Route "${category}" references unknown provider "${name}".`);
      }
      ordered.push(provider);
    }
    // Providers missing from the route stay available as last-resort overflow.
    for (const provider of providers) {
      if (!ordered.includes(provider)) ordered.push(provider);
    }
    return ordered;
  }

  async function defer(message, reason, attempts) {
    if (onDeferred) {
      const queued = await onDeferred(message, reason);
      return { ok: false, queued: true, reason, attempts, ...(queued ?? {}) };
    }
    throw new QuotaMailError(
      reason === "critical_reserve" ? "CRITICAL_RESERVE" : "ALL_QUOTAS_EXHAUSTED",
      reason === "critical_reserve"
        ? "Non-critical mail deferred: remaining capacity is reserved for critical mail."
        : "Every provider has reached its daily quota.",
      { attempts },
    );
  }

  /**
   * Send one message. Resolves with
   *   { ok: true, provider, id, attempts, quota }
   * or, when onDeferred is set and the message must wait,
   *   { ok: false, queued: true, reason, attempts }
   * Throws QuotaMailError otherwise. A failed provider never burns quota:
   * counters only move after a provider confirms the send.
   */
  async function send(rawMessage) {
    const message = normalizeMessage(rawMessage);
    const cost = countRecipients ? message.to.length : 1;
    const isCritical = message.category === criticalCategory;
    const attempts = [];

    const before = await quota();
    if (!isCritical && criticalReserve > 0 && before.total.remaining - cost < criticalReserve) {
      return defer(message, "critical_reserve", attempts);
    }

    let sawQuotaExhausted = false;
    for (const provider of orderedProviders(message.category)) {
      const used = await store.get(counterKey(provider.name));
      if (used + cost > provider.dailyQuota) {
        sawQuotaExhausted = true;
        attempts.push({ provider: provider.name, status: "quota_exhausted", used, limit: provider.dailyQuota });
        onAttempt?.(attempts[attempts.length - 1]);
        continue;
      }
      try {
        const result = await provider.send(message, { fetch: fetchImpl, timeoutMs });
        const newUsed = await store.increment(counterKey(provider.name), cost);
        attempts.push({ provider: provider.name, status: "sent", id: result?.id });
        onAttempt?.(attempts[attempts.length - 1]);
        return {
          ok: true,
          provider: provider.name,
          id: result?.id,
          attempts,
          quota: {
            provider: {
              used: newUsed,
              limit: provider.dailyQuota,
              remaining: Math.max(0, provider.dailyQuota - newUsed),
            },
          },
        };
      } catch (error) {
        attempts.push({
          provider: provider.name,
          status: "failed",
          error: error?.message ?? String(error),
          httpStatus: error?.status,
        });
        onAttempt?.(attempts[attempts.length - 1]);
        if (error?.failover === false) {
          throw new QuotaMailError("PROVIDER_REJECTED", error.message, { attempts, cause: error });
        }
        // Otherwise: fall through to the next provider. No quota was burned.
      }
    }

    const anyFailed = attempts.some((a) => a.status === "failed");
    if (!anyFailed && sawQuotaExhausted) {
      return defer(message, "all_quotas_exhausted", attempts);
    }
    throw new QuotaMailError(
      "ALL_PROVIDERS_FAILED",
      "Every provider with remaining quota failed to send this message.",
      { attempts },
    );
  }

  return { send, quota };
}

export default createQuotaMail;
