// Queue and watch edge cases: credentials never serialize, a frame that
// never reached the engine is not sent twice, and a cancel while offline
// still leaves the queue.
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { game, RoomErrorCode, rooms, type ClientLike } from '../src/index.js';
import { A, fakeWs, flush, member } from './fake-ws.js';

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(async () => {
  await rooms.leaveAll();
  vi.useRealTimers();
});

let n = 0;
const secretClient = (): ClientLike => ({ config: { endpoint: 'https://api.zarpa.test/v1', project: `qe${++n}`, jwt: 'eyJSECRETJWT', session: 'SESSIONSECRET' } });
// A JWT client: no `authentication` round trip after `connected`.
const jwtClient = (): ClientLike => ({ config: { endpoint: 'https://api.zarpa.test/v1', project: `qe${++n}`, jwt: 'h.p.s' } });

test('a_queue_handle_never_serializes_the_credential_or_the_party', () => {
  const f = fakeWs();
  const q = game.queue(secretClient(), 'duel', { party: 'pty_secret', WebSocket: f.WS });
  for (const text of [JSON.stringify(q), inspect(q, { depth: 5 })]) {
    expect(text).not.toMatch(/SECRET|pty_secret/);
  }
  expect(JSON.parse(JSON.stringify(q))).toEqual({ queue: 'duel', status: 'waiting' });
  void q.cancel();
  void q.promise.catch(() => {});
});

test('a_first_connection_that_drops_sends_queue_and_watch_once', async () => {
  const f = fakeWs();
  const c = jwtClient();
  const q = game.queue(c, 'duel', { WebSocket: f.WS });
  game.watchBoard(c, 'elo', () => {}, { WebSocket: f.WS });
  vi.useFakeTimers();
  f.all[0]!.drop(); // before `connected`: nothing was written
  await vi.advanceTimersByTimeAsync(1000);
  const next = f.all.at(-1)!;
  next.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(next.ofType('queue')).toHaveLength(1);
  expect(next.ofType('watch')).toHaveLength(1);
  void q.cancel();
  await q.promise.catch(() => {});
});

test('a_written_queue_lost_in_a_drop_is_sent_again', async () => {
  const f = fakeWs();
  const q = game.queue(jwtClient(), 'duel', { WebSocket: f.WS });
  f.all[0]!.open(); // written, not yet answered
  vi.useFakeTimers();
  f.all[0]!.drop();
  await vi.advanceTimersByTimeAsync(1000);
  f.all.at(-1)!.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.all.at(-1)!.ofType('queue')).toHaveLength(1);
  void q.cancel();
  await q.promise.catch(() => {});
});

test('cancel_while_offline_sends_unqueue_behind_the_pending_queue', async () => {
  const f = fakeWs();
  const c = jwtClient();
  const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
  f.all[0]!.open();
  f.all[0]!.answerJoin('lobby', { self: member(A), authority: null });
  await p;
  vi.useFakeTimers();
  f.all[0]!.drop();
  const q = game.queue(c, 'duel', { WebSocket: f.WS });
  const done = q.promise.catch((e: unknown) => e);
  await q.cancel();
  expect(await done).toMatchObject({ code: RoomErrorCode.CANCELLED });
  await vi.advanceTimersByTimeAsync(1000);
  const next = f.all.at(-1)!;
  next.open();
  next.answerJoin('lobby', { self: member(A), authority: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(next.sent.map((x) => x.type)).toEqual(['join', 'queue', 'unqueue']);
});

test('a_party_member_leaving_cancels_the_queue', async () => {
  const f = fakeWs();
  const q = game.queue(jwtClient(), 'duel', { party: 'pty_1', WebSocket: f.WS });
  f.all[0]!.open();
  const done = q.promise.catch((e: unknown) => e);
  f.all[0]!.push({ type: 'queue', data: { queue: 'duel', status: 'cancelled' } });
  await flush();
  expect(await done).toMatchObject({ code: RoomErrorCode.CANCELLED });
  expect(q.status).toBe('cancelled');
});
