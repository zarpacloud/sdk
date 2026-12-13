// game.join against a fake engine: join answer of a worker room, world
// deltas, inputs with seq, refusals, pause, reconnection with resume.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { game, rooms, RoomErrorCode, ZarpaRoomError, type InputData, type Match, type MatchJoinOptions } from '../src/index.js';
import { A, B, client, fakeWs, member, type Fake } from './fake-ws.js';

type Move = { t: 'move'; x: number; y: number };

async function joined(opts: { room?: string; ticket?: string; predict?: MatchJoinOptions<Move>['predict'] } = {}) {
  const f = fakeWs();
  const roomId = opts.room ?? 'arena';
  const o: MatchJoinOptions<Move> = { WebSocket: f.WS };
  if (opts.ticket) o.ticket = opts.ticket;
  if (opts.predict) o.predict = opts.predict;
  const p = game.join<Move>(client(), roomId, o);
  const sock = f.all[0]!;
  sock.open();
  sock.answerJoin(roomId, { self: member(A), resume: '1'.repeat(32), tickHz: 30, sendHz: 15 });
  const match = await p;
  return { match, sock, f, roomId };
}

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(async () => {
  await rooms.leaveAll();
  vi.useRealTimers();
});

describe('game.join', () => {
  test('joins_a_worker_room_and_reads_rates', async () => {
    const { match, sock } = await joined();
    expect(sock.lastOf('join').data).toMatchObject({ room: 'arena', meta: {} });
    expect(match.self.memberId).toBe(A);
    expect([match.tickHz, match.sendHz, match.paused, match.status]).toEqual([30, 15, false, 'connected']);
    expect(match.entities.size).toBe(0);
  });

  test('sends_the_ticket_on_the_first_join_only_and_never_shows_it', async () => {
    const ticket = 'zrt_eyJyIjoiYXJlbmEifQ.c2ln';
    const { match, sock } = await joined({ ticket });
    expect(sock.lastOf('join').data.ticket).toBe(ticket);
    expect(JSON.stringify(match)).not.toContain('zrt_');
  });

  test('refuses_a_malformed_ticket_without_echoing_it', async () => {
    const f = fakeWs();
    const err = await game.join(client(), 'arena', { WebSocket: f.WS, ticket: 'secret-value' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaRoomError);
    expect((err as Error).message).toBe('Invalid ticket.');
    expect(f.all).toHaveLength(0);
  });

  test('refuses_a_room_that_is_not_a_game_room_and_leaves_it', async () => {
    const f = fakeWs();
    const p = game.join(client(), 'chat', { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    sock.answerJoin('chat', { self: member(A), authority: null });
    await expect(p).rejects.toMatchObject({ code: 1003 });
    expect(sock.lastOf('leave').data).toEqual({ room: 'chat' });
  });
});

describe('world', () => {
  test('merges_fields_removes_null_fields_and_deletes_entities', async () => {
    const { match, sock } = await joined();
    const changes: unknown[] = [];
    match.on('change', (_e, c) => changes.push(c));
    sock.world('arena', 1, 0, { p1: { x: 1, y: 2, hp: 10, $owner: A }, board: { turn: 'A' } });
    const p1 = match.entities.get('p1');
    sock.world('arena', 2, 0, { p1: { x: 5, hp: null } });
    expect(match.entities.get('p1')).toEqual({ x: 5, y: 2, $owner: A });
    expect(match.entities.get('p1')).not.toBe(p1); // a changed entity is a new object
    expect(Object.isFrozen(match.entities.get('p1'))).toBe(true);
    sock.world('arena', 3, 0, {}, ['board']);
    expect([...match.entities.keys()]).toEqual(['p1']);
    expect(match.tick).toBe(3);
    expect(changes).toEqual([
      { full: true, set: ['p1', 'board'], del: [] },
      { full: false, set: ['p1'], del: [] },
      { full: false, set: [], del: ['board'] },
    ]);
  });

  test('field_names_like___proto___stay_plain_keys', async () => {
    const { match, sock } = await joined();
    sock.push({ type: 'world', data: JSON.parse('{"room":"arena","tick":1,"ack":0,"set":{"e1":{"__proto__":{"polluted":true}}},"del":[]}') });
    const e = match.entities.get('e1')!;
    expect(Object.hasOwn(e, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('ignores_world_frames_for_other_rooms', async () => {
    const { match, sock } = await joined();
    sock.world('other', 1, 0, { x: { a: 1 } });
    expect(match.entities.size).toBe(0);
  });

  test('paused_and_resumed_frames', async () => {
    const { match, sock } = await joined();
    const seen: string[] = [];
    match.on('paused', () => seen.push('paused'));
    match.on('resumed', () => seen.push('resumed'));
    sock.push({ type: 'paused', data: { room: 'arena' } });
    expect(match.paused).toBe(true);
    sock.push({ type: 'resumed', data: { room: 'arena' } });
    expect(seen).toEqual(['paused', 'resumed']);
  });

  test('worker_messages_arrive_from_the_server', async () => {
    const { match, sock } = await joined();
    const got: unknown[] = [];
    match.on('message', (data, from) => got.push([data, from]));
    sock.push({ type: 'message', data: { room: 'arena', from: { server: true }, data: { hand: ['giant'] }, at: 'x' } });
    expect(got).toEqual([[{ hand: ['giant'] }, { server: true }]]);
  });
});

describe('inputs', () => {
  test('numbers_inputs_from_1_and_tags_them_with_a_ref', async () => {
    const { match, sock } = await joined();
    expect(match.input({ t: 'move', x: 1, y: 0 })).toBe(1);
    expect(match.input({ t: 'move', x: 2, y: 0 })).toBe(2);
    expect(sock.ofType('input').map((f) => f.data)).toEqual([
      { seq: 1, data: { t: 'move', x: 1, y: 0 }, ref: 'i1', room: 'arena' },
      { seq: 2, data: { t: 'move', x: 2, y: 0 }, ref: 'i2', room: 'arena' },
    ]);
    expect(() => match.input({} as Move)).toThrow(ZarpaRoomError);
  });

  test('a_4422_refusal_fires_rejected_with_its_seq_and_drops_it_from_pending', async () => {
    const { match, sock } = await joined();
    const rejected: unknown[] = [];
    const errors: unknown[] = [];
    match.on('rejected', (r) => rejected.push(r));
    match.on('error', (e) => errors.push(e));
    match.input({ t: 'move', x: 1, y: 0 });
    match.input({ t: 'move', x: 99, y: 0 });
    sock.refuse(sock.lastOf('input'), 4422, 'Moved faster than this room allows.', { room: 'arena' });
    expect(rejected).toEqual([{ seq: 2, code: 4422, message: 'Moved faster than this room allows.' }]);
    expect(errors).toEqual([]);
    expect(match.pending().map((p) => p.seq)).toEqual([1]);
  });

  test('ack_prunes_pending_and_predicted_reapplies_the_rest', async () => {
    const predict = (es: Map<string, Record<string, unknown>>, i: Move, self: string) => {
      const me = es.get(self);
      if (me) es.set(self, { ...me, x: i.x, y: i.y });
    };
    const { match, sock } = await joined({ predict });
    sock.world('arena', 1, 0, { [A]: { x: 0, y: 0 } });
    match.input({ t: 'move', x: 1, y: 0 });
    match.input({ t: 'move', x: 2, y: 0 });
    expect(match.predicted().get(A)).toEqual({ x: 2, y: 0 });
    expect(match.entities.get(A)).toEqual({ x: 0, y: 0 }); // authoritative state is untouched
    sock.world('arena', 2, 1, { [A]: { x: 1 } });
    expect(match.ack).toBe(1);
    expect(match.pending().map((p) => p.seq)).toEqual([2]);
    expect(match.predicted().get(A)).toEqual({ x: 2, y: 0 });
    sock.world('arena', 3, 2, { [A]: { x: 2 } });
    expect(match.pending()).toEqual([]);
    expect(match.predicted()).toBe(match.entities);
    // Only inputs ever went out: no predicted state.
    expect(sock.sent.every((f) => ['join', 'input'].includes(f.type))).toBe(true);
  });

  test('a_throwing_predict_is_reported_and_falls_back_to_the_authoritative_world', async () => {
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);
    const { match, sock } = await joined({ predict: () => { throw new Error('bug'); } });
    sock.world('arena', 1, 0, { [A]: { x: 0 } });
    match.input({ t: 'move', x: 1, y: 0 });
    expect(match.predicted()).toBe(match.entities);
    expect(reportError).toHaveBeenCalledOnce();
  });
});

describe('reconnection', () => {
  async function reconnect(f: ReturnType<typeof fakeWs>, sock: Fake) {
    vi.useFakeTimers();
    sock.drop();
    await vi.advanceTimersByTimeAsync(1000);
    const next = f.all.at(-1)!;
    expect(next).not.toBe(sock);
    next.open();
    return next;
  }

  test('resumes_keeps_seq_monotonic_and_replaces_the_world_with_the_full_state', async () => {
    const { match, sock, f } = await joined({ ticket: 'zrt_abc.def' });
    sock.world('arena', 1, 0, { p1: { x: 1 }, p2: { x: 2 }, gone: { x: 3 } });
    match.input({ t: 'move', x: 1, y: 0 });
    match.input({ t: 'move', x: 2, y: 0 });
    const statuses: string[] = [];
    match.on('status', (s) => statuses.push(s));
    expect(match.input({ t: 'move', x: 3, y: 0 })).toBe(3);
    const next = await reconnect(f, sock);
    // Dropped while down: inputs are not queued.
    const join = next.lastOf('join').data;
    expect(join.resume).toEqual({ memberId: A, secret: '1'.repeat(32) });
    expect(join.ticket).toBeUndefined(); // a ticket admits one entry
    next.answerJoin('arena', { self: member(A), resume: '2'.repeat(32) });
    expect(statuses).toEqual(['reconnecting', 'connected']);
    // The full state after the resume replaces the world (no merge with stale entities).
    const changes: unknown[] = [];
    match.on('change', (_e, c) => changes.push(c));
    next.world('arena', 50, 2, { p1: { x: 9 }, p2: { x: 2 } });
    expect(Object.fromEntries(match.entities)).toEqual({ p1: { x: 9 }, p2: { x: 2 } });
    expect(changes).toEqual([{ full: true, set: ['p1', 'p2'], del: ['gone'] }]);
    expect(match.pending().map((p) => p.seq)).toEqual([3]);
    expect(match.input({ t: 'move', x: 4, y: 0 })).toBe(4);
    expect(next.lastOf('input').data.seq).toBe(4);
  });

  test('drops_inputs_while_reconnecting', async () => {
    const { match, sock, f } = await joined();
    vi.useFakeTimers();
    sock.drop();
    expect(match.status).toBe('reconnecting');
    expect(match.input({ t: 'move', x: 1, y: 0 })).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    f.all.at(-1)!.open();
    f.all.at(-1)!.answerJoin('arena', { self: member(A) });
    expect(match.input({ t: 'move', x: 1, y: 0 })).toBe(1);
  });

  test('a_new_member_after_the_grace_window_clears_pending_but_keeps_seq_growing', async () => {
    const { match, sock, f } = await joined();
    match.input({ t: 'move', x: 1, y: 0 });
    const next = await reconnect(f, sock);
    next.refuse(next.lastOf('join'), 4403, 'Invalid resume.', { room: 'arena' });
    next.answerJoin('arena', { self: member(B) });
    expect(match.self.memberId).toBe(B);
    expect(match.pending()).toEqual([]);
    expect(match.input({ t: 'move', x: 1, y: 0 })).toBe(2);
  });

  test('surfaces_left_when_the_room_is_gone_or_needs_a_ticket', async () => {
    const { match, sock, f } = await joined();
    const left: string[] = [];
    match.on('left', (r) => left.push(r));
    const next = await reconnect(f, sock);
    next.refuse(next.lastOf('join'), 4403, 'Invalid resume.', { room: 'arena' });
    next.refuse(next.lastOf('join'), 4403, 'This room needs a ticket.', { room: 'arena' });
    expect(left).toEqual(['This room needs a ticket.']);
    expect(match.status).toBe('left');
    expect(() => match.input({ t: 'move', x: 1, y: 0 })).toThrow(expect.objectContaining({ code: RoomErrorCode.LEFT }));
  });

  test('a_kick_ends_the_match', async () => {
    const { match, sock } = await joined();
    const left: string[] = [];
    match.on('left', (r) => left.push(r));
    sock.push({ type: 'left', data: { room: 'arena', reason: 'kicked' } });
    expect(left).toEqual(['kicked']);
  });
});

// Type-level: the default input shape accepts any kind.
const _typed: (m: Match<InputData>) => number | null = (m) => m.input({ t: 'play', card: 'giant' });
void _typed;
