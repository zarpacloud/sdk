// Room tickets, leaderboard scores and parties (server entry) against a
// loopback stand-in for the engine; none of them is in the browser entry.
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { ZarpaConfigError, ZarpaError } from '../src/index.js';
import { createParty, createServerClient, issueRoomTicket, readServerConfig, submitScore } from '../src/server.js';
import { engine, refusal } from './mock-engine.js';

const cfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

describe('game server helpers', () => {
  test('issue_a_ticket_submit_a_score_and_create_a_party_with_the_key', async () => {
    const e = await engine((s) => {
      if (s.url === '/v1/zarpa/rooms/duel_1/tickets') return [201, { ticket: 'zrt_a.b', expiresAt: '2026-12-13T00:01:00Z' }];
      if (s.url === '/v1/zarpa/leaderboards/elo/scores') return [200, { score: 1520 }];
      if (s.url === '/v1/zarpa/matchmaking/parties') return [201, { partyId: 'pty_1', expiresAt: 'x' }];
      return undefined;
    });
    try {
      const c = createServerClient(cfg(e.endpoint));
      expect(await issueRoomTicket(c, 'duel_1', { userId: 'u1', grant: { team: 1, seat: 2 }, ttlSeconds: 60 })).toEqual({ ticket: 'zrt_a.b', expiresAt: '2026-12-13T00:01:00Z' });
      expect(await submitScore(c.client, 'elo', { userId: 'u1', score: 1520, metadata: { wins: 3 } })).toEqual({ score: 1520 });
      expect(await createParty(c, { queue: 'duel', userIds: ['u1', 'u2'] })).toEqual({ partyId: 'pty_1', expiresAt: 'x' });
      expect(e.seen.map((s) => [s.method, s.url, JSON.parse(s.body)])).toEqual([
        ['POST', '/v1/zarpa/rooms/duel_1/tickets', { userId: 'u1', grant: { team: 1, seat: 2 }, ttlSeconds: 60 }],
        ['POST', '/v1/zarpa/leaderboards/elo/scores', { userId: 'u1', score: 1520, metadata: { wins: 3 } }],
        ['POST', '/v1/zarpa/matchmaking/parties', { queue: 'duel', userIds: ['u1', 'u2'] }],
      ]);
      for (const s of e.seen) {
        expect(s.headers['x-appwrite-key']).toBe('zk_secret');
        expect(s.headers['x-appwrite-project']).toBe('p1');
      }
    } finally {
      await e.close();
    }
  });

  test('validates_before_sending', async () => {
    const e = await engine();
    try {
      const c = createServerClient(cfg(e.endpoint));
      const bad = [
        () => issueRoomTicket(c, '../x'),
        () => issueRoomTicket(c, 'r1', { ttlSeconds: 301 }),
        () => issueRoomTicket(c, 'r1', { grant: { blob: 'x'.repeat(2000) } }),
        () => submitScore(c, 'elo', { userId: 'u1', score: NaN }),
        () => submitScore(c, 'elo', { userId: '', score: 1 }),
        () => createParty(c, { queue: 'duel', userIds: [] }),
        () => createParty(c, { queue: 'duel', userIds: ['u1', 'u1'] }),
      ];
      for (const call of bad) await expect(call()).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen).toEqual([]);
    } finally {
      await e.close();
    }
  });

  test('engine_refusals_keep_status_and_type', async () => {
    const e = await engine(() => refusal(403, 'user_unauthorized', 'The current user is not authorized to perform the requested action.'));
    try {
      const err = await issueRoomTicket(createServerClient(cfg(e.endpoint)), 'r1').catch((x: unknown) => x);
      expect(err).toBeInstanceOf(ZarpaError);
      expect(err).toMatchObject({ status: 403, type: 'user_unauthorized' });
    } finally {
      await e.close();
    }
  });

  test('not_in_the_browser_entry', () => {
    for (const name of ['issueRoomTicket', 'submitScore', 'createParty']) expect(name in browser).toBe(false);
  });
});
