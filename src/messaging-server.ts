// Messages beyond what the official SDK covers: resend any message, retry
// the failed ones in bulk, send SMS and WhatsApp with the project's own
// provider, see why an address does not get mail, and the project's resend
// window and daily spend caps. Server-only: every route needs a project key
// (`messages.write` to send, `providers.read`/`providers.write` for the
// settings), so this is exported from "@zarpa/sdk/server".
import { clientOf, seg, sender, type EngineClientInput } from './engine-call.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

export type MessageChannel = 'email' | 'sms' | 'whatsapp';

/** What happened to one recipient of a message. */
export interface MessageRecipient {
  address: string;
  state: 'pending' | 'sent' | 'delivered' | 'read' | 'bounced' | 'suppressed' | 'failed' | (string & {});
  reason: string;
  /** On a mail with copies: where the address was. */
  kind?: 'to' | 'cc' | 'bcc';
}

/** A message as the engine returns it (the Appwrite Message model plus Zarpa's fields). */
export interface Message extends Record<string, unknown> {
  $id: string;
  providerType: MessageChannel;
  channel: MessageChannel;
  status: string;
  /** The message this one resends, or `null`. */
  resendOf: string | null;
  /** Messages that resend this one. */
  resends: string[];
  /** Until when the body is kept so the message can be resent; `null` when it is gone. */
  bodyUntil: string | null;
  recipients?: MessageRecipient[];
  /** The mail provider it goes through (mail). */
  providerId?: string | null;
  /** Mail copies (resolved addresses). */
  cc?: string[];
  bcc?: string[];
  /** SMS segments billed by the provider. */
  segments?: number;
}

/** A recipient left out because the address is suppressed. */
export interface SkippedRecipient {
  address: string;
  reason: string;
  since: string | null;
}

export type ResendResult = Message & { skipped: SkippedRecipient[] };

export interface RetryResult {
  messageId: string;
  result: 'retried' | 'skipped';
  newMessageId: string | null;
  /** Why it was skipped: `not_failed`, `body_gone`, `retry_open`, `cap`, `paused`, `no_provider`. */
  reason: '' | 'not_failed' | 'body_gone' | 'retry_open' | 'cap' | 'paused' | 'no_provider' | (string & {});
}

export interface RetryReport {
  total: number;
  retried: number;
  /** One per message, in the order the ids were given. */
  results: RetryResult[];
  /** With a filter: more failed messages match than were taken (100 per call). */
  more: boolean;
}

export interface RetryFilter {
  channel?: MessageChannel;
  /** ISO dates. */
  since?: string;
  until?: string;
}

export interface SuppressionExplained {
  address: string;
  channel: MessageChannel;
  suppressed: boolean;
  reason: 'bounce' | 'complaint' | 'stop' | 'invalid' | 'manual' | null;
  since: string | null;
  /** The message that caused it, when known. */
  messageId: string | null;
}

export interface TextChannelSettings {
  dailyCap: number;
  planCap: number | null;
  usedToday: number;
  pausedAt: string | null;
  pauseReason: string | null;
}

export interface MessagingSettings {
  /** Days a message body is kept so it can be resent (0–30; 0 = removed at delivery). */
  bodyDays: number;
  sms: TextChannelSettings;
  whatsapp: TextChannelSettings;
}

export interface MessagingSettingsInput {
  bodyDays?: number;
  sms?: { dailyCap: number };
  whatsapp?: { dailyCap: number };
}

export interface SmsInput {
  /** Text, at most 1 600 characters (longer texts are billed as several segments). */
  content: string;
  /** User ids: their phone number on the account. */
  users?: string[];
  /** Numbers in international format (`+593991234567`). */
  phones?: string[];
  /** Your own id; a new one is made when left out. */
  messageId?: string;
  /** ISO date to send later. */
  scheduledAt?: string;
}

export interface WhatsappInput {
  users?: string[];
  phones?: string[];
  /** An approved template (it lives in your Meta account), by name and language. */
  template?: { name: string; language: string; params?: string[] };
  /** Free text: only to numbers that wrote to you in the last 24 hours. */
  text?: string;
  messageId?: string;
}

/** A mail through the project's own providers (`createEmail` plus Zarpa's `cc`, `bcc` and `providerId`). */
export interface EmailInput {
  /** Defaults to `unique()`. */
  messageId?: string;
  subject: string;
  content: string;
  html?: boolean;
  /** Users of the project (their stored email). */
  users?: readonly string[];
  /** Addresses, also of people without an account. */
  emails?: readonly string[];
  /** Copies: addresses or user ids. With any copy the mail goes out once, `To` and `Cc` shown, `Bcc` hidden. */
  cc?: readonly string[];
  bcc?: readonly string[];
  replyToEmail?: string;
  replyToName?: string;
  scheduledAt?: string;
  /** One of the project's mail providers; without it, the project's default. */
  providerId?: string;
}

export interface MessagingApi {
  /**
   * Sends a mail through the project's own providers. Needs at least one of
   * `users` or `emails`; `to + cc + bcc` is at most 100 recipients.
   */
  sendEmail(input: EmailInput): Promise<Message>;
  /**
   * Sends a message again as a new message linked to the original. `only:
   * 'failed'` goes only to the recipients that did not get it (the default
   * when the original failed). It obeys the daily cap, the pause and the
   * suppressions like any send; suppressed recipients come back in `skipped`.
   * Pass your own `newMessageId` to make a retry of this call safe.
   */
  resend(messageId: string, opts?: { only?: 'all' | 'failed'; newMessageId?: string }): Promise<ResendResult>;
  /**
   * Retries failed messages: by ids (sent 100 per request, results in the
   * order given) or by a filter (the 100 oldest failed that match; `more`
   * says whether others are left).
   */
  retryFailed(input: { ids: readonly string[] } | { filter: RetryFilter }): Promise<RetryReport>;
  sendSms(input: SmsInput): Promise<Message & { skipped?: unknown[] }>;
  sendWhatsapp(input: WhatsappInput): Promise<Message & { skipped?: unknown[] }>;
  /** Why an address or number gets no messages, since when, and which message caused it. */
  explainSuppression(address: string, opts?: { channel?: MessageChannel }): Promise<SuppressionExplained>;
  settings(): Promise<MessagingSettings>;
  updateSettings(input: MessagingSettingsInput): Promise<MessagingSettings>;
}

/** `retryFailed` stopped at a request that failed as a whole; `results` holds the ones handled before it. */
export class RetryBatchError extends ZarpaError {
  readonly results: RetryResult[];

  constructor(message: string, results: RetryResult[], cause: ZarpaError) {
    const opts: { status?: number; type?: string; cause: unknown } = { cause: cause.cause ?? cause };
    if (cause.status !== undefined) opts.status = cause.status;
    if (cause.type !== undefined) opts.type = cause.type;
    super(message, opts);
    this.name = 'RetryBatchError';
    this.results = results;
  }
}

/** The engine's cap per retry request. */
export const RETRY_MAX = 100;
const SMS_MAX = 1600;
const CHANNELS: readonly MessageChannel[] = ['email', 'sms', 'whatsapp'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;

/**
 * A phone number in E.164 (`+` and 8–15 digits, the first not 0), after
 * dropping spaces, dots, dashes and parentheses; `null` when it is not one.
 * The same rule the engine applies, so a bad number fails here, before any
 * request.
 */
export function e164(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\s.()-]/g, '');
  return /^\+[1-9][0-9]{7,14}$/.test(s) ? s : null;
}

function phonesOf(what: string, phones: readonly string[] | undefined): string[] | undefined {
  if (phones === undefined) return undefined;
  if (!Array.isArray(phones)) throw new ZarpaConfigError(`${what}: phones must be a list.`);
  return phones.map((p) => {
    const n = e164(p);
    if (n === null) throw new ZarpaConfigError(`${what}: "${String(p).slice(0, 32)}" is not a number in international format (for example +593991234567).`);
    return n;
  });
}

function idsOf(what: string, name: string, ids: readonly string[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string' && ID_RE.test(i))) {
    throw new ZarpaConfigError(`${what}: ${name} must be a list of ids.`);
  }
  return [...ids];
}

/** A list of strings (addresses or ids: the engine checks each). */
function listOf(what: string, name: string, list: readonly string[] | undefined): string[] | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 320)) {
    throw new ZarpaConfigError(`${what}: ${name} must be a list of addresses or ids.`);
  }
  return [...list];
}

function messageIdOf(what: string, id: string | undefined): string {
  if (id === undefined) return 'unique()';
  if (id !== 'unique()' && !ID_RE.test(id)) throw new ZarpaConfigError(`${what}: messageId is not a valid id.`);
  return id;
}

function cap(what: string, name: string, v: unknown): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw new ZarpaConfigError(`${what}: ${name} must be a whole number of 0 or more.`);
  return v as number;
}

/** Messaging over a node-appwrite `Client` with a key, or what `createServerClient` returns. */
export function messaging(client: EngineClientInput): MessagingApi {
  const send = sender(clientOf(client, 'messaging'));

  return Object.freeze({
    async resend(messageId: string, opts: { only?: 'all' | 'failed'; newMessageId?: string } = {}) {
      const body: Record<string, unknown> = {};
      if (opts.only !== undefined) {
        if (opts.only !== 'all' && opts.only !== 'failed') throw new ZarpaConfigError("messaging.resend: only must be 'all' or 'failed'.");
        body.only = opts.only;
      }
      if (opts.newMessageId !== undefined) body.messageId = messageIdOf('messaging.resend', opts.newMessageId);
      const r = ((await send(`messaging.resend ${messageId}`, 'POST', `zarpa/messaging/messages/${seg('messageId', messageId, 36)}/resend`, body)) ??
        {}) as ResendResult;
      return { ...r, skipped: Array.isArray(r.skipped) ? r.skipped : [] };
    },

    async retryFailed(input: { ids: readonly string[] } | { filter: RetryFilter }) {
      const hasIds = input && 'ids' in input && input.ids !== undefined;
      const hasFilter = input && 'filter' in input && input.filter !== undefined;
      if (hasIds === hasFilter) throw new ZarpaConfigError('messaging.retryFailed: pass exactly one of ids or filter.');
      if (hasFilter) {
        const f = (input as { filter: RetryFilter }).filter;
        const filter: Record<string, unknown> = {};
        if (f.channel !== undefined) {
          if (!CHANNELS.includes(f.channel)) throw new ZarpaConfigError('messaging.retryFailed: channel must be email, sms or whatsapp.');
          filter.channel = f.channel;
        }
        if (f.since !== undefined) filter.since = f.since;
        if (f.until !== undefined) filter.until = f.until;
        const r = ((await send('messaging.retryFailed', 'POST', 'zarpa/messaging/messages/retry', { filter })) ?? {}) as Partial<RetryReport>;
        return { total: Number(r.total ?? 0), retried: Number(r.retried ?? 0), results: r.results ?? [], more: r.more === true };
      }
      const ids = idsOf('messaging.retryFailed', 'ids', (input as { ids: readonly string[] }).ids) ?? [];
      const out: RetryReport = { total: 0, retried: 0, results: [], more: false };
      for (let i = 0; i < ids.length; i += RETRY_MAX) {
        const chunk = ids.slice(i, i + RETRY_MAX);
        let r: Partial<RetryReport>;
        try {
          r = ((await send('messaging.retryFailed', 'POST', 'zarpa/messaging/messages/retry', { ids: chunk })) ?? {}) as Partial<RetryReport>;
        } catch (e) {
          // The earlier requests went through: say which, so a caller never retries them blindly.
          if (i > 0 && e instanceof ZarpaError) throw new RetryBatchError(`${e.message} (messages 1–${i} were handled)`, [...out.results], e);
          throw e;
        }
        const byId = new Map((r.results ?? []).map((x) => [x.messageId, x]));
        // Results follow the ids given; an id the engine did not answer for is reported, never dropped.
        for (const id of chunk) {
          const got = byId.get(id);
          out.results.push(got ?? { messageId: id, result: 'skipped', newMessageId: null, reason: 'no_answer' });
        }
      }
      out.total = out.results.length;
      out.retried = out.results.filter((x) => x.result === 'retried').length;
      return out;
    },

    async sendEmail(input: EmailInput) {
      const what = 'messaging.sendEmail';
      if (typeof input?.subject !== 'string' || input.subject.trim().length === 0) throw new ZarpaConfigError(`${what}: subject is empty.`);
      if (typeof input.content !== 'string') throw new ZarpaConfigError(`${what}: content must be text.`);
      const users = idsOf(what, 'users', input.users);
      const emails = listOf(what, 'emails', input.emails);
      if (!users?.length && !emails?.length) throw new ZarpaConfigError(`${what}: give users or emails (cc and bcc alone are not enough).`);
      const body: Record<string, unknown> = { messageId: messageIdOf(what, input.messageId), subject: input.subject, content: input.content };
      if (input.html !== undefined) body.html = input.html === true;
      if (emails) body.emails = emails;
      if (users) body.users = users;
      const cc = listOf(what, 'cc', input.cc);
      const bcc = listOf(what, 'bcc', input.bcc);
      if (cc) body.cc = cc;
      if (bcc) body.bcc = bcc;
      if (input.replyToEmail !== undefined) body.replyToEmail = input.replyToEmail;
      if (input.replyToName !== undefined) body.replyToName = input.replyToName;
      if (input.scheduledAt !== undefined) body.scheduledAt = input.scheduledAt;
      if (input.providerId !== undefined) {
        if (!ID_RE.test(input.providerId)) throw new ZarpaConfigError(`${what}: providerId is not a valid id.`);
        body.providerId = input.providerId;
      }
      return (await send(what, 'POST', 'messaging/messages/email', body)) as Message;
    },

    async sendSms(input: SmsInput) {
      const what = 'messaging.sendSms';
      if (typeof input?.content !== 'string' || input.content.trim().length === 0) throw new ZarpaConfigError(`${what}: content is empty.`);
      if (input.content.length > SMS_MAX) throw new ZarpaConfigError(`${what}: content is longer than ${SMS_MAX} characters.`);
      const phones = phonesOf(what, input.phones);
      const users = idsOf(what, 'users', input.users);
      if (!phones?.length && !users?.length) throw new ZarpaConfigError(`${what}: give users or phones.`);
      const body: Record<string, unknown> = { messageId: messageIdOf(what, input.messageId), content: input.content };
      if (users) body.users = users;
      if (phones) body.phones = phones;
      if (input.scheduledAt !== undefined) body.scheduledAt = input.scheduledAt;
      return (await send(what, 'POST', 'messaging/messages/sms', body)) as Message;
    },

    async sendWhatsapp(input: WhatsappInput) {
      const what = 'messaging.sendWhatsapp';
      const phones = phonesOf(what, input?.phones);
      const users = idsOf(what, 'users', input?.users);
      if (!phones?.length && !users?.length) throw new ZarpaConfigError(`${what}: give users or phones.`);
      if ((input.template === undefined) === (input.text === undefined)) throw new ZarpaConfigError(`${what}: pass exactly one of template or text.`);
      const body: Record<string, unknown> = { messageId: messageIdOf(what, input.messageId) };
      if (users) body.users = users;
      if (phones) body.phones = phones;
      if (input.template !== undefined) {
        const t = input.template;
        if (typeof t.name !== 'string' || !t.name || typeof t.language !== 'string' || !t.language) {
          throw new ZarpaConfigError(`${what}: template needs a name and a language.`);
        }
        body.template = { name: t.name, language: t.language, params: t.params ?? [] };
      } else {
        if (typeof input.text !== 'string' || input.text.trim().length === 0) throw new ZarpaConfigError(`${what}: text is empty.`);
        body.text = input.text;
      }
      return (await send(what, 'POST', 'zarpa/messaging/messages/whatsapp', body)) as Message;
    },

    async explainSuppression(address: string, opts: { channel?: MessageChannel } = {}) {
      const q: Record<string, unknown> = {};
      if (opts.channel !== undefined) {
        if (!CHANNELS.includes(opts.channel)) throw new ZarpaConfigError('messaging.explainSuppression: channel must be email, sms or whatsapp.');
        q.channel = opts.channel;
      }
      return (await send('messaging.explainSuppression', 'GET', `zarpa/messaging/suppressions/${seg('address', address, 320)}`, q)) as SuppressionExplained;
    },

    async settings() {
      return (await send('messaging.settings', 'GET', 'zarpa/messaging/settings')) as MessagingSettings;
    },

    async updateSettings(input: MessagingSettingsInput) {
      const what = 'messaging.updateSettings';
      const body: Record<string, unknown> = {};
      if (input.bodyDays !== undefined) {
        const d = cap(what, 'bodyDays', input.bodyDays);
        if (d > 30) throw new ZarpaConfigError(`${what}: bodyDays goes from 0 to 30.`);
        body.bodyDays = d;
      }
      if (input.sms !== undefined) body.sms = { dailyCap: cap(what, 'sms.dailyCap', input.sms.dailyCap) };
      if (input.whatsapp !== undefined) body.whatsapp = { dailyCap: cap(what, 'whatsapp.dailyCap', input.whatsapp.dailyCap) };
      return (await send(what, 'PUT', 'zarpa/messaging/settings', body)) as MessagingSettings;
    },
  });
}
