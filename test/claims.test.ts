// Run claims: one container runs each scheduled job (engine route
// POST /v1/apps/claims, authenticated by the app's identity).
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ZarpaError } from '../src/errors.js';
import { claimRun, cron } from '../src/server.js';

const TOKEN = 'zap_eyJwIjoicDEiLCJkIjoiZDEiLCJlIjoyMDQyNn0.AbCdEf-_123';
const env = { ZARPA_APP_IDENTITY: TOKEN, APPWRITE_SITE_API_ENDPOINT: 'http://zarpa-gate:7700/v1/', APPWRITE_SITE_PROJECT_ID: 'p1' };

function answer(status: number, body: unknown) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('claimRun', () => {
  test('posts the job and slot with the app identity', async () => {
    const fetch = answer(201, { claimed: true });
    const slot = new Date('2026-12-13T04:40:00Z');
    expect(await claimRun('renewals', { env, fetch, slot })).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://zarpa-gate:7700/v1/apps/claims');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-zarpa-app']).toBe(TOKEN);
    expect(headers['X-Appwrite-Project']).toBe('p1');
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'renewals', slot: '2026-12-13T04:40:00.000Z' });
  });

  test('a claim another container won is false', async () => {
    expect(await claimRun('renewals', { env, fetch: answer(200, { claimed: false }) })).toBe(false);
  });

  test('outside Zarpa (no identity) every claim is true and nothing is sent', async () => {
    const fetch = answer(500, {});
    expect(await claimRun('renewals', { env: {}, fetch })).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a refused claim throws with the engine status and type', async () => {
    const fetch = answer(401, { message: 'The app identity is not valid.', type: 'app_identity_invalid', code: 401 });
    const err = await claimRun('renewals', { env, fetch }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaError);
    expect((err as ZarpaError).status).toBe(401);
    expect((err as ZarpaError).type).toBe('app_identity_invalid');
  });

  test('bad names are refused before any request', async () => {
    const fetch = answer(201, { claimed: true });
    for (const bad of ['', 'a b', 'x'.repeat(65), 'a/b']) {
      await expect(claimRun(bad, { env, fetch })).rejects.toThrow(/name must be/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('cron', () => {
  function fakeBun() {
    const jobs: Array<() => unknown> = [];
    vi.stubGlobal('Bun', { cron: (_schedule: string, fn: () => unknown) => (jobs.push(fn), { stop() {} }) });
    return jobs;
  }

  test('runs the job only when its claim wins', async () => {
    const jobs = fakeBun();
    const run = vi.fn();
    const won = answer(201, { claimed: true });
    cron('*/5 * * * *', 'report', run, { env, fetch: won });
    await jobs[0]!();
    expect(run).toHaveBeenCalledTimes(1);

    const lost = answer(200, { claimed: false });
    cron('*/5 * * * *', 'report', run, { env, fetch: lost });
    await jobs[1]!();
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('a failed claim skips the run and reports it', async () => {
    const jobs = fakeBun();
    const run = vi.fn();
    const onError = vi.fn();
    cron('0 * * * *', 'charge', run, { env, fetch: answer(503, { message: 'busy' }), onError });
    await jobs[0]!();
    expect(run).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('each firing claims its own minute, rounded', async () => {
    const jobs = fakeBun();
    const fetch = answer(201, { claimed: true });
    cron('0 3 * * *', 'nightly', () => {}, { env, fetch });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-13T02:59:59.990Z'));
      await jobs[0]!();
    } finally {
      vi.useRealTimers();
    }
    const init = fetch.mock.calls[0]![1];
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'nightly', slot: '2026-12-13T03:00:00.000Z' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('without Bun.cron it says to use claimRun', () => {
    vi.stubGlobal('Bun', undefined);
    expect(() => cron('* * * * *', 'x', () => {})).toThrow(/Bun\.cron/);
  });
});
