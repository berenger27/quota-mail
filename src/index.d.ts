export interface Address {
  email: string;
  name?: string;
}

export interface Attachment {
  filename: string;
  /** Base64-encoded content. */
  content: string;
  contentType?: string;
}

export interface Message {
  from: string | Address;
  to: string | Address | Array<string | Address>;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string | Address;
  headers?: Record<string, string>;
  tags?: Array<string | { name: string; value: string }>;
  attachments?: Attachment[];
  /** Routing category, e.g. "critical", "transactional", "normal". */
  category?: string;
}

export interface NormalizedMessage {
  from: Address;
  to: Address[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: Address;
  headers: Record<string, string>;
  tags: Array<string | { name: string; value: string }>;
  attachments: Required<Attachment>[];
  category: string;
}

export interface ProviderContext {
  fetch: typeof fetch;
  timeoutMs: number;
}

export interface Provider {
  name: string;
  dailyQuota: number;
  send(message: NormalizedMessage, ctx: ProviderContext): Promise<{ id?: string }>;
}

export interface CounterStore {
  get(key: string): Promise<number>;
  increment(key: string, by?: number): Promise<number>;
}

export interface Attempt {
  provider: string;
  status: "sent" | "failed" | "quota_exhausted";
  id?: string;
  error?: string;
  httpStatus?: number;
  used?: number;
  limit?: number;
}

export type SendResult =
  | {
      ok: true;
      provider: string;
      id?: string;
      attempts: Attempt[];
      quota: { provider: { used: number; limit: number; remaining: number } };
    }
  | {
      ok: false;
      queued: true;
      reason: "critical_reserve" | "all_quotas_exhausted";
      attempts: Attempt[];
      [key: string]: unknown;
    };

export interface QuotaReport {
  day: string;
  providers: Record<string, { used: number; limit: number; remaining: number }>;
  total: { used: number; limit: number; remaining: number };
  criticalReserve: number;
}

export interface QuotaMailOptions {
  providers: Provider[];
  store?: CounterStore;
  routes?: Record<string, string[]>;
  criticalReserve?: number;
  criticalCategory?: string;
  countRecipients?: boolean;
  timeZone?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  onDeferred?: (
    message: NormalizedMessage,
    reason: "critical_reserve" | "all_quotas_exhausted",
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  onAttempt?: (attempt: Attempt) => void;
}

export interface QuotaMail {
  send(message: Message): Promise<SendResult>;
  quota(): Promise<QuotaReport>;
}

export declare class QuotaMailError extends Error {
  code: string;
  attempts: Attempt[];
  constructor(code: string, message: string, details?: { attempts?: Attempt[]; cause?: unknown });
}

export declare function createQuotaMail(options: QuotaMailOptions): QuotaMail;
export declare function memoryStore(): CounterStore & { _counters: Map<string, number> };
export declare function cloudflareKVStore(
  kv: { get(key: string): Promise<string | null>; put(key: string, value: string, options?: object): Promise<void> },
  options?: { prefix?: string },
): CounterStore;
export declare function brevo(options: {
  apiKey: string;
  dailyQuota?: number;
  name?: string;
  fetch?: typeof fetch;
}): Provider;
export declare function resend(options: {
  apiKey: string;
  dailyQuota?: number;
  name?: string;
  fetch?: typeof fetch;
}): Provider;
export declare function mailjet(options: {
  apiKey: string;
  apiSecret: string;
  dailyQuota?: number;
  name?: string;
  fetch?: typeof fetch;
}): Provider;

export default createQuotaMail;
