// game.queue, game.lobbies and game.watchBoard against a fake engine, and
// the REST leaderboard reads against a loopback engine.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Client, game, RoomErrorCode, rooms, ZarpaRoomError } from '../src/index.js';
import { A, client, fakeWs, flush, member } from './fake-ws.js';
import { engine } from './mock-engine.js';

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(async () => {
  await rooms.leaveAll();
  vi.useRealTimers();
});

const TICKET = 'zrt_eyJyIjoiZHVlbF8wMTIzNDU2Nzg5YWIifQ.c2lnbmF0dXJl';

describe('game.queue', () => {
  test('queue_then_matched_then_join_with_the_ticket', async () => {
    const f = fakeWs();
    const c = client();
    const q = game.queue(c, 'duel', { region: 'eu', party: 'pty_1', WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    expect(sock.lastOf('queue').data).toEqual({ queue: 'duel', region: 'eu', party: 'pty_1', ref: 1 });
    sock.ack('queue', { queue: 'duel', status: 'queued' });
    await flush();
    expect(q.status).toBe('queued');
    sock.push({ type: 'matched', data: { queue: 'other', room: 'x', ticket: TICKET, team: 0 } });
    sock.push({ type: 'matched', data: { queue: 'duel', room: 'duel_0123456789ab', ticket: TICKET, team: 1, players: 2 } });
    const m = await q.promise;
    expect(m).toEqual({ queue: 'duel', room: 'duel_0123456789ab', ticket: TICKET, team: 1, players: 2 });
    expect(q.status).toBe('matched');
    // The socket closed with nothing left on it; the join opens a new one with the ticket.
    const p = game.join(c, m.room, { ticket: m.ticket, WebSocket: f.WS });
    const next = f.all.at(-1)!;
    next.open();
    expect(next.lastOf('join').data).toMatchObject({ room: 'duel_0123456789ab', ticket: TICKET });
    next.answerJoin('duel_0123456789ab', { self: member(A) });
    expect((await p).self.memberId).toBe(A);
  });

  test('timeout_rejects_with_QUEUE_TIMEOUT', async () => {
    const f = fakeWs();
    const q = game.queue(client(), 'duel', { WebSocket: f.WS });
    f.all[0]!.open();
    f.all[0]!.push({ type: 'queue', data: { queue: 'duel', status: 'timeout' } });
    const err = await q.promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaRoomError);
    expect((err as ZarpaRoomError).code).toBe(RoomErrorCode.QUEUE_TIMEOUT);
    expect(q.status).toBe('failed');
    expect(f.all[0]!.closed).not.toBeNull(); // nothing else used the socket
  });

  test('cancel_sends_unqueue_and_rejects_with_CANCELLED', async () => {
    const f = fakeWs();
    const q = game.queue(client(), 'duel', { WebSocket: f.WS });
    f.all[0]!.open();
    await q.cancel();
    expect(f.all[0]!.lastOf('unqueue').data).toEqual({ queue: 'duel' });
    await expect(q.promise).rejects.toMatchObject({ code: RoomErrorCode.CANCELLED });
    expect(q.status).toBe('cancelled');
  });

  test('an_engine_refusal_rejects_with_its_code', async () => {
    const f = fakeWs();
    const q = game.queue(client(), 'duel', { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    sock.refuse(sock.lastOf('queue'), 4403, 'You may not join this queue.');
    await expect(q.promise).rejects.toMatchObject({ code: 4403 });
  });

  test('queues_again_after_a_reconnect', async () => {
    const f = fakeWs();
    const q = game.queue(client(), 'duel', { WebSocket: f.WS });
    f.all[0]!.open();
    f.all[0]!.ack('queue', { queue: 'duel', status: 'queued' });
    await flush();
    vi.useFakeTimers();
    f.all[0]!.drop();
    expect(q.status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1000);
    const next = f.all.at(-1)!;
    next.open();
    expect(next.ofType('queue')).toHaveLength(1);
    next.push({ type: 'matched', data: { queue: 'duel', room: 'duel_1', ticket: TICKET } });
    await expect(q.promise).resolves.toMatchObject({ room: 'duel_1', team: null });
  });

  test('validates_ids_before_connecting', () => {
    const f = fakeWs();
    expect(() => game.queue(client(), '../x', { WebSocket: f.WS })).toThrow(ZarpaRoomError);
    expect(() => game.queue(client(), 'duel', { WebSocket: f.WS, region: 'eu west' })).toThrow(ZarpaRoomError);
    expect(f.all).toHaveLength(0);
  });
});

describe('game.lobbies', () => {
  test('lists_lobbies_and_closes_the_socket_it_opened', async () => {
    const f = fakeWs();
    const p = game.lobbies(client(), { prefix: 'cards_', WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    expect(sock.lastOf('lobbies').data).toEqual({ prefix: 'cards_', ref: 1 });
    sock.ack('lobbies', { lobbies: [{ room: 'cards_1', members: 2, maxMembers: 4, open: true, meta: { mode: 'ranked' } }, 'junk'] });
    expect(await p).toEqual([{ room: 'cards_1', members: 2, maxMembers: 4, open: true, meta: { mode: 'ranked' } }]);
    expect(sock.closed).not.toBeNull();
  });
});

describe('game.watchBoard', () => {
  test('delivers_the_top_and_its_changes_then_unwatches', async () => {
    const f = fakeWs();
    const c = client();
    const tops: unknown[] = [];
    const stop = game.watchBoard(c, 'elo', (t) => tops.push(t), { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    expect(sock.lastOf('watch').data).toEqual({ board: 'elo', ref: 1 });
    sock.ack('watch', { board: 'elo' });
    sock.push({ type: 'board', data: { board: 'elo', season: 3, top: [{ rank: 1, userId: 'u1', score: 1520, metadata: { wins: 3 } }] } });
    sock.push({ type: 'board', data: { board: 'other', season: 3, top: [] } });
    expect(tops).toEqual([{ board: 'elo', season: 3, top: [{ rank: 1, userId: 'u1', score: 1520, metadata: { wins: 3 } }] }]);
    // A second watcher shares the engine watch and gets the newest top at once.
    const second: unknown[] = [];
    const stop2 = game.watchBoard(c, 'elo', (t) => second.push(t), { WebSocket: f.WS });
    await flush();
    expect(second).toHaveLength(1);
    expect(sock.ofType('watch')).toHaveLength(1);
    stop();
    expect(sock.ofType('unwatch')).toHaveLength(0);
    stop2();
    expect(sock.lastOf('unwatch').data).toEqual({ board: 'elo' });
    expect(sock.closed).not.toBeNull();
  });

  test('a_refused_watch_calls_onError', async () => {
    const f = fakeWs();
    const onError = vi.fn();
    game.watchBoard(client(), 'elo', () => {}, { WebSocket: f.WS, onError });
    const sock = f.all[0]!;
    sock.open();
    sock.refuse(sock.lastOf('watch'), 4403, 'You may not read this leaderboard.');
    await flush();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 4403 }));
  });

  test('watches_again_after_a_reconnect', async () => {
    const f = fakeWs();
    game.watchBoard(client(), 'elo', () => {}, { WebSocket: f.WS });
    f.all[0]!.open();
    vi.useFakeTimers();
    f.all[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    f.all.at(-1)!.open();
    expect(f.all.at(-1)!.lastOf('watch').data.board).toBe('elo');
  });
});

describe('leaderboard REST', () => {
  test('reads_a_page_and_a_rank_with_the_session_client', async () => {
    const e = await engine((s) => {
      if (s.url.startsWith('/v1/zarpa/leaderboards/elo/scores/u%201')) return [200, { season: 3, rank: 7, score: 1400, around: [] }];
      return [200, { total: 1, season: 3, scores: [{ rank: 1, userId: 'u1', score: 1520, updatedAt: 'x' }] }];
    });
    try {
      const c = new Client().setEndpoint(e.endpoint).setProject('p1');
      const page = await game.leaderboard(c, 'elo', { limit: 10, offset: 0, season: 3 });
      expect(page).toEqual({ total: 1, season: 3, scores: [{ rank: 1, userId: 'u1', score: 1520, updatedAt: 'x' }] });
      const r = await game.rank({ client: c }, 'elo', 'u 1', { around: 2 });
      expect(r).toEqual({ season: 3, rank: 7, score: 1400, around: [] });
      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /v1/zarpa/leaderboards/elo/scores?limit=10&offset=0&season=3',
        'GET /v1/zarpa/leaderboards/elo/scores/u%201?around=2',
      ]);
      expect(e.seen[0]!.headers['x-appwrite-key']).toBeUndefined();
      await expect(game.leaderboard(c, 'elo', { limit: 1000 })).rejects.toThrow(/limit/);
    } finally {
      await e.close();
    }
  });
});
