// Resend, bulk retry, SMS and WhatsApp, suppressions and settings (server
// entry) against a loopback stand-in for the engine.
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { ZarpaConfigError, ZarpaError } from '../src/index.js';
import * as server from '../src/server.js';
import { createServerClient, e164, messaging, readServerConfig, RetryBatchError } from '../src/server.js';
import { engine, refusal } from './mock-engine.js';

const cfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

describe('messaging (server)', () => {
  test('sendEmail_posts_providerId_cc_bcc', async () => {
    const e = await engine((s) =>
      s.url === '/v1/messaging/messages/email' ? [201, { $id: 'e1', channel: 'email', providerType: 'email', status: 'processing', providerId: 'news' }] : undefined,
    );
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const r = await m.sendEmail({
        subject: 'Hola',
        content: '<p>Hola</p>',
        html: true,
        emails: ['ana@x.co'],
        users: ['u1'],
        cc: ['jefe@x.co', 'u2'],
        bcc: ['archivo@x.co'],
        replyToEmail: 'ayuda@x.co',
        providerId: 'news',
      });
      expect(r.providerId).toBe('news');
      expect(JSON.parse(e.seen[0]!.body)).toEqual({
        messageId: 'unique()',
        subject: 'Hola',
        content: '<p>Hola</p>',
        html: true,
        emails: ['ana@x.co'],
        users: ['u1'],
        cc: ['jefe@x.co', 'u2'],
        bcc: ['archivo@x.co'],
        replyToEmail: 'ayuda@x.co',
        providerId: 'news',
      });
      await expect(m.sendEmail({ subject: 's', content: 'c', cc: ['a@x.co'] })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(m.sendEmail({ subject: 's', content: 'c', emails: ['a@x.co'], providerId: '../x' })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(m.sendEmail({ subject: '', content: 'c', emails: ['a@x.co'] })).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen.length).toBe(1);
    } finally {
      await e.close();
    }
  });

  test('resend_posts_to_the_zarpa_route_and_returns_skipped', async () => {
    const e = await engine((s) =>
      s.url === '/v1/zarpa/messaging/messages/m1/resend'
        ? [201, { $id: 'm2', channel: 'email', providerType: 'email', status: 'processing', resendOf: 'm1', resends: [], bodyUntil: null, skipped: [{ address: 'x@y.co', reason: 'suppressed', since: 't' }] }]
        : undefined,
    );
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const r = await m.resend('m1', { only: 'failed', newMessageId: 'mine1' });
      expect(r.$id).toBe('m2');
      expect(r.resendOf).toBe('m1');
      expect(r.skipped).toEqual([{ address: 'x@y.co', reason: 'suppressed', since: 't' }]);
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ only: 'failed', messageId: 'mine1' });
      expect(e.seen[0]!.headers['x-appwrite-key']).toBe('zk_secret');
      await expect(m.resend('m1', { only: 'some' as never })).rejects.toBeInstanceOf(ZarpaConfigError);
    } finally {
      await e.close();
    }
  });

  test('retryFailed_chunks_and_keeps_order', async () => {
    const e = await engine((s) => {
      const ids = (JSON.parse(s.body) as { ids: string[] }).ids;
      // Answers in reverse to prove the SDK puts results back in the order given.
      const results = ids
        .map((id) => (id.endsWith('7') ? { messageId: id, result: 'skipped', newMessageId: null, reason: 'retry_open' } : { messageId: id, result: 'retried', newMessageId: `n_${id}`, reason: '' }))
        .reverse();
      return [200, { total: ids.length, retried: results.filter((r) => r.result === 'retried').length, results }];
    });
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const ids = Array.from({ length: 250 }, (_, i) => `m${i}`);
      const r = await m.retryFailed({ ids });
      expect(e.seen.map((s) => (JSON.parse(s.body) as { ids: string[] }).ids.length)).toEqual([100, 100, 50]);
      expect(r.results.map((x) => x.messageId)).toEqual(ids);
      expect(r.total).toBe(250);
      expect(r.retried).toBe(250 - 25);
      expect(r.results[7]).toEqual({ messageId: 'm7', result: 'skipped', newMessageId: null, reason: 'retry_open' });
      expect(r.results[8]!.newMessageId).toBe('n_m8');
    } finally {
      await e.close();
    }
  });

  test('retryFailed_keeps_what_was_handled_when_a_later_request_fails', async () => {
    let n = 0;
    const e = await engine((s) => {
      const ids = (JSON.parse(s.body) as { ids: string[] }).ids;
      if (n++ === 1) return refusal(429, 'general_rate_limit_exceeded', 'Too many requests.');
      return [200, { total: ids.length, retried: ids.length, results: ids.map((id) => ({ messageId: id, result: 'retried', newMessageId: `n_${id}`, reason: '' })) }];
    });
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const err = await m.retryFailed({ ids: Array.from({ length: 150 }, (_, i) => `m${i}`) }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(RetryBatchError);
      expect((err as RetryBatchError).status).toBe(429);
      expect((err as RetryBatchError).results).toHaveLength(100);
      expect((err as RetryBatchError).message).toContain('messages 1–100 were handled');
    } finally {
      await e.close();
    }
  });

  test('retryFailed_by_filter_is_one_request_and_reports_more', async () => {
    const e = await engine(() => [200, { total: 1, retried: 1, results: [{ messageId: 'a', result: 'retried', newMessageId: 'b', reason: '' }], more: true }]);
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const r = await m.retryFailed({ filter: { channel: 'sms', since: '2026-12-01T00:00:00Z' } });
      expect(r.more).toBe(true);
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ filter: { channel: 'sms', since: '2026-12-01T00:00:00Z' } });
      await expect(m.retryFailed({ ids: ['a'], filter: {} } as never)).rejects.toBeInstanceOf(ZarpaConfigError);
    } finally {
      await e.close();
    }
  });

  test('sendSms_rejects_non_e164_before_calling', async () => {
    const e = await engine(() => [201, { $id: 's1', channel: 'sms' }]);
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      await expect(m.sendSms({ content: 'Hola', phones: ['0991234567'] })).rejects.toThrow('international format');
      await expect(m.sendSms({ content: 'Hola', phones: ['+0991234567'] })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(m.sendSms({ content: '', phones: ['+593991234567'] })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(m.sendSms({ content: 'x'.repeat(1601), phones: ['+593991234567'] })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(m.sendSms({ content: 'Hola' })).rejects.toThrow('users or phones');
      expect(e.seen).toHaveLength(0);
      await m.sendSms({ content: 'Hola', phones: ['+593 (99) 123-4567'], users: ['u1'] });
      expect(e.seen[0]!.url).toBe('/v1/messaging/messages/sms');
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ messageId: 'unique()', content: 'Hola', users: ['u1'], phones: ['+593991234567'] });
    } finally {
      await e.close();
    }
  });

  test('sendWhatsapp_needs_exactly_one_of_template_or_text', async () => {
    const e = await engine(() => [201, { $id: 'w1', channel: 'whatsapp' }]);
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      await expect(m.sendWhatsapp({ phones: ['+593991234567'] })).rejects.toThrow('exactly one');
      await expect(m.sendWhatsapp({ phones: ['+593991234567'], text: 'a', template: { name: 'n', language: 'es' } })).rejects.toThrow('exactly one');
      expect(e.seen).toHaveLength(0);
      await m.sendWhatsapp({ phones: ['+593991234567'], template: { name: 'pedido_listo', language: 'es', params: ['Ana'] } });
      expect(e.seen[0]!.url).toBe('/v1/zarpa/messaging/messages/whatsapp');
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ messageId: 'unique()', phones: ['+593991234567'], template: { name: 'pedido_listo', language: 'es', params: ['Ana'] } });
    } finally {
      await e.close();
    }
  });

  test('explainSuppression_and_settings', async () => {
    const e = await engine((s) => {
      if (s.url.startsWith('/v1/zarpa/messaging/suppressions/')) return [200, { address: 'a+b@x.co', channel: 'email', suppressed: true, reason: 'bounce', since: 't', messageId: 'm1' }];
      if (s.url === '/v1/zarpa/messaging/settings') return [200, { bodyDays: 7, sms: { dailyCap: 200 }, whatsapp: { dailyCap: 500 } }];
      return undefined;
    });
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const x = await m.explainSuppression('a+b@x.co', { channel: 'email' });
      expect(x.reason).toBe('bounce');
      expect(e.seen[0]!.url).toBe('/v1/zarpa/messaging/suppressions/a%2Bb%40x.co?channel=email');
      expect((await m.settings()).bodyDays).toBe(7);
      await m.updateSettings({ bodyDays: 0, sms: { dailyCap: 50 } });
      expect(e.seen[2]!.method).toBe('PUT');
      expect(JSON.parse(e.seen[2]!.body)).toEqual({ bodyDays: 0, sms: { dailyCap: 50 } });
      await expect(m.updateSettings({ bodyDays: 31 })).rejects.toBeInstanceOf(ZarpaConfigError);
    } finally {
      await e.close();
    }
  });

  test('messaging_rejections_keep_status_type_and_fix', async () => {
    const fix = { id: 'text_not_in_plan', kind: 'upgrade_plan', summary: 'SMS comes with paid plans.' };
    const e = await engine((s) =>
      s.url.includes('/sms') ? refusal(403, 'general_service_disabled', 'SMS is not in your plan.', fix) : refusal(401, 'general_unauthorized_scope', 'The key lacks messages.write.'),
    );
    try {
      const m = messaging(createServerClient(cfg(e.endpoint)));
      const sms = await m.sendSms({ content: 'Hola', phones: ['+593991234567'] }).catch((x: unknown) => x);
      expect(sms).toBeInstanceOf(ZarpaError);
      expect((sms as ZarpaError).status).toBe(403);
      expect(browser.fixOf(sms)?.id).toBe('text_not_in_plan');
      for (const call of [
        () => m.resend('m1'),
        () => m.retryFailed({ ids: ['m1'] }),
        () => m.sendWhatsapp({ phones: ['+593991234567'], text: 'hola' }),
        () => m.explainSuppression('a@b.co'),
        () => m.settings(),
        () => m.updateSettings({ bodyDays: 1 }),
      ]) {
        const err = await call().catch((x: unknown) => x);
        expect((err as ZarpaError).status).toBe(401);
        expect((err as ZarpaError).message).toContain('messages.write');
      }
    } finally {
      await e.close();
    }
  });

  test('e164_matches_the_engine_rule', () => {
    expect(e164('+593 99 123 4567')).toBe('+593991234567');
    expect(e164('+1 (415) 555-0100')).toBe('+14155550100');
    expect(e164('593991234567')).toBeNull();
    expect(e164('+1234567')).toBeNull();
    expect(e164('+1234567890123456')).toBeNull();
  });

  test('messaging_is_server_only', () => {
    expect('messaging' in browser).toBe(false);
    expect('privacyAdmin' in browser).toBe(false);
    expect(typeof server.messaging).toBe('function');
    expect(typeof server.privacyAdmin).toBe('function');
  });
});
