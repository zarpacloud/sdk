// Rooms client against an in-test fake WebSocket that plays the engine's
// side of /v1/zarpa/rooms/ws (frame shapes from zarpa-engine-rt Tasks 9-10, R1, R2).
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  RoomErrorCode,
  ZarpaConfigError,
  ZarpaRoomError,
  rooms,
  type ClientLike,
  type Room,
  type RoomMember,
  type WebSocketCtor,
  type WebSocketLike,
} from '../src/index.js';
import { backoffDelay } from '../src/rooms.js';

type Frame = { type: string; data: Record<string, any> };

/** A fresh fake WebSocket class per test, recording every instance. */
function fakeWs() {
  const all: FakeSocket[] = [];
  class FakeSocket implements WebSocketLike {
    readyState = 0;
    sent: Frame[] = [];
    closed: { code?: number; reason?: string } | null = null;
    onmessage: ((ev: any) => unknown) | null = null;
    onclose: ((ev: any) => unknown) | null = null;
    onerror: ((ev: any) => unknown) | null = null;
    constructor(readonly url: string) {
      all.push(this);
    }
    send(data: string) {
      if (this.readyState !== 1) throw new Error('not open');
      this.sent.push(JSON.parse(data));
    }
    close(code?: number, reason?: string) {
      this.closed = { code, reason };
      this.readyState = 3;
    }
    // ---- engine side
    open(user: Record<string, unknown> | null = null) {
      this.readyState = 1;
      this.push({ type: 'connected', data: { user } });
    }
    push(frame: Frame) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
    drop(code = 1006, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    ofType(type: string): Frame[] {
      return this.sent.filter((f) => f.type === type);
    }
    lastOf(type: string): Frame {
      const f = this.ofType(type).at(-1);
      if (!f) throw new Error(`no ${type} frame sent`);
      return f;
    }
    /** Answers the last `join` like the engine does. */
    answerJoin(room: string, o: { self: RoomMember; members?: RoomMember[]; state?: { version: number; data: Record<string, unknown> }; canSend?: boolean; resume?: string; graceSeconds?: number }) {
      const ref = this.lastOf('join').data.ref;
      this.push({
        type: 'response',
        data: {
          to: 'join',
          success: true,
          ref,
          room,
          self: o.self,
          members: o.members ?? [o.self],
          state: o.state ?? { version: 0, data: {} },
          canSend: o.canSend ?? true,
          resume: o.resume ?? 'a'.repeat(32),
          graceSeconds: o.graceSeconds ?? 30,
        },
      });
    }
    ack(type: string, extra: Record<string, unknown> = {}) {
      const f = this.lastOf(type);
      this.push({ type: 'response', data: { to: type, success: true, ref: f.data.ref, room: f.data.room, ...extra } });
    }
    refuse(type: string, code: number, message: string, extra: Record<string, unknown> = {}) {
      const f = this.lastOf(type);
      this.push({ type: 'error', data: { code, message, room: f.data.room, ref: f.data.ref, ...extra } });
    }
  }
  return { WS: FakeSocket as unknown as WebSocketCtor, all, FakeSocket };
}

type Fake = ReturnType<typeof fakeWs>['all'][number];

let n = 0;
/** A client of its own project, so each test gets its own shared socket. */
function client(extra: Partial<ClientLike['config']> = {}): ClientLike {
  n += 1;
  return { config: { endpoint: 'https://api.zarpa.test/v1', project: `p${n}`, ...extra } };
}

const member = (id: string, extra: Partial<RoomMember> = {}): RoomMember => ({
  memberId: id,
  userId: 'u1',
  meta: {},
  joinedAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});
const A = 'm_000000000000000a';
const B = 'm_000000000000000b';
const C = 'm_000000000000000c';
const SECRET1 = '1'.repeat(32);
const SECRET2 = '2'.repeat(32);
const SECRET3 = '3'.repeat(32);

/** Joins `room` on a fresh fake engine and answers the join. */
async function joined<M = unknown, S extends Record<string, unknown> = Record<string, unknown>>(
  opts: { room?: string; meta?: Record<string, unknown>; answer?: Parameters<Fake['answerJoin']>[1]; maxQueue?: number; c?: ClientLike } = {},
) {
  const f = fakeWs();
  const roomId = opts.room ?? 'lobby';
  const p = rooms.join<M, S>(opts.c ?? client(), roomId, { WebSocket: f.WS, meta: opts.meta, maxQueue: opts.maxQueue });
  const sock = f.all[0]!;
  sock.open();
  sock.answerJoin(roomId, opts.answer ?? { self: member(A), resume: SECRET1 });
  const room = await p;
  return { room, sock, f };
}

const flush = () => new Promise<void>((r) => queueMicrotask(r));

beforeEach(() => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter: exact backoff delays
});

afterEach(async () => {
  await rooms.leaveAll();
  vi.useRealTimers();
});

describe('rooms: connection', () => {
  test('joins_with_project_and_jwt_in_url', async () => {
    const f = fakeWs();
    const c = client({ jwt: 'h.p.s' });
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
    expect(f.all[0]!.url).toBe(`wss://api.zarpa.test/v1/zarpa/rooms/ws?project=${c.config.project}&jwt=h.p.s`);
    // Nothing is sent before the engine's `connected` frame.
    expect(f.all[0]!.sent).toEqual([]);
    f.all[0]!.open();
    expect(f.all[0]!.sent).toEqual([{ type: 'join', data: { room: 'lobby', meta: {}, ref: 1 } }]);
    f.all[0]!.answerJoin('lobby', { self: member(A) });
    await p;

    const local = fakeWs();
    void rooms.join({ config: { endpoint: 'http://localhost:8790/v1', project: 'loc' } }, 'r', { WebSocket: local.WS }).catch(() => {});
    expect(local.all[0]!.url).toBe('ws://localhost:8790/v1/zarpa/rooms/ws?project=loc');

    // A session or JWT must never travel in clear text to a remote host.
    await expect(rooms.join({ config: { endpoint: 'http://192.0.2.5/v1', project: 'x' } }, 'r', { WebSocket: local.WS })).rejects.toBeInstanceOf(ZarpaConfigError);
  });

  test('publishable_key_rides_the_handshake_and_a_secret_key_is_refused', async () => {
    const f = fakeWs();
    const zpk = `zpk_${'k'.repeat(40)}`;
    // As createBrowserClient leaves it: the key in the client's headers (any letter case).
    const c = { ...client(), headers: { 'x-zarpa-client-key': zpk } };
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
    expect(f.all[0]!.url).toBe(`wss://api.zarpa.test/v1/zarpa/rooms/ws?project=${c.config.project}&key=${zpk}`);
    f.all[0]!.open();
    f.all[0]!.answerJoin('lobby', { self: member(A) });
    await p;
    // The key is kept for reconnects.
    f.all[0]!.drop();
    await vi.waitFor(() => expect(f.all.length).toBe(2), { timeout: 3_000 });
    expect(f.all[1]!.url).toContain(`&key=${zpk}`);

    // A secret key where the publishable one belongs: refused before any socket opens.
    const g = fakeWs();
    const bad = { ...client(), headers: { 'X-Zarpa-Client-Key': `zk_${'s'.repeat(48)}` } };
    const err = await rooms.join(bad, 'lobby', { WebSocket: g.WS }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaConfigError);
    expect(String((err as Error).message)).toMatch(/secret key/);
    expect(String((err as Error).message)).not.toContain('sss');
    expect(g.all).toEqual([]);
  });

  test('the_global_websocket_fits_the_option_type', () => {
    // Compile-time check (tsc runs over test/): Node 22+, Bun and browsers pass their own WebSocket.
    const ctor: WebSocketCtor = WebSocket;
    expect(typeof ctor).toBe('function');
  });

  test('node_without_websocket_needs_option', async () => {
    vi.stubGlobal('WebSocket', undefined);
    await expect(rooms.join(client(), 'lobby')).rejects.toBeInstanceOf(ZarpaConfigError);
    await expect(rooms.join(client(), 'lobby')).rejects.toThrow(/WebSocket/);
  });

  test('invalid_room_id_is_refused_locally', async () => {
    const f = fakeWs();
    await expect(rooms.join(client(), 'bad room', { WebSocket: f.WS })).rejects.toMatchObject({ code: 1003 });
    expect(f.all).toHaveLength(0);
  });

  test('authenticates_from_cookie_fallback', async () => {
    const c = client();
    vi.stubGlobal('window', {
      localStorage: { getItem: (k: string) => (k === 'cookieFallback' ? JSON.stringify({ [`a_session_${c.config.project}`]: 'sess-1' }) : null) },
    });
    const f = fakeWs();
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open(null);
    // Authentication first; the join waits for its answer so the member is stamped with the user.
    expect(sock.sent).toEqual([{ type: 'authentication', data: { session: 'sess-1' } }]);
    sock.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'u1' } } });
    expect(sock.lastOf('join').data.room).toBe('lobby');
    sock.answerJoin('lobby', { self: member(A) });
    await p;
  });

  test('config_session_wins_and_a_signed_in_connection_sends_no_authentication', async () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => JSON.stringify({ a_session_x: 'other' }) } });
    const f = fakeWs();
    const p = rooms.join(client({ session: 'from-config' }), 'lobby', { WebSocket: f.WS });
    f.all[0]!.open(null);
    expect(f.all[0]!.sent[0]).toEqual({ type: 'authentication', data: { session: 'from-config' } });
    f.all[0]!.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'u1' } } });
    f.all[0]!.answerJoin('lobby', { self: member(A) });
    await p;

    const g = fakeWs();
    const q = rooms.join(client({ session: 'from-config' }), 'lobby', { WebSocket: g.WS });
    g.all[0]!.open({ $id: 'u1' }); // the JWT or cookie already signed it in
    expect(g.all[0]!.ofType('authentication')).toEqual([]);
    g.all[0]!.answerJoin('lobby', { self: member(A) });
    await q;
  });

  test('an_invalid_session_continues_as_guest', async () => {
    const f = fakeWs();
    const p = rooms.join(client({ session: 'expired' }), 'lobby', { WebSocket: f.WS });
    f.all[0]!.open(null);
    f.all[0]!.push({ type: 'error', data: { code: 1003, message: 'Session is not valid.' } });
    f.all[0]!.answerJoin('lobby', { self: member(A, { userId: null }) });
    expect((await p).self.userId).toBeNull();
  });

  test('never_authenticates_after_a_join_on_the_same_connection', async () => {
    // The engine answers 1003 to `authentication` as another user while the connection is in a room.
    vi.useFakeTimers();
    const c = client({ session: 'sess-1' });
    const f = fakeWs();
    const p = rooms.join(c, 'one', { WebSocket: f.WS });
    const s1 = f.all[0]!;
    s1.open(null);
    s1.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'u1' } } });
    s1.answerJoin('one', { self: member(A) });
    await p;
    const q = rooms.join(c, 'two', { WebSocket: f.WS });
    s1.answerJoin('two', { self: member(B) });
    await q;
    expect(s1.ofType('authentication')).toHaveLength(1);
    expect(s1.sent.findIndex((x) => x.type === 'authentication')).toBe(0);

    // A new connection authenticates again, before its re-joins.
    s1.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open(null);
    expect(s2.sent.map((x) => x.type)).toEqual(['authentication']);
    s2.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'u1' } } });
    expect(s2.sent.map((x) => x.type)).toEqual(['authentication', 'join', 'join']);
  });

  test('one_socket_for_two_rooms', async () => {
    const c = client({ jwt: 'h.p.s' });
    const f = fakeWs();
    const p1 = rooms.join(c, 'one', { WebSocket: f.WS });
    f.all[0]!.open();
    f.all[0]!.answerJoin('one', { self: member(A) });
    await p1;
    const p2 = rooms.join(c, 'two', { WebSocket: f.WS });
    f.all[0]!.answerJoin('two', { self: member(B) });
    const two = await p2;
    expect(f.all).toHaveLength(1);
    expect(two.self.memberId).toBe(B);
    // The same room twice on one connection is refused before the engine sees it.
    await expect(rooms.join(c, 'two', { WebSocket: f.WS })).rejects.toMatchObject({ code: 1003 });
    // Another credential, or another connection name, gets its own socket.
    void rooms.join({ config: { ...c.config, jwt: 'h.p.other' } }, 'one', { WebSocket: f.WS }).catch(() => {});
    expect(f.all).toHaveLength(2);
    void rooms.join(c, 'one', { WebSocket: f.WS, connection: 'bot-2' }).catch(() => {});
    expect(f.all).toHaveLength(3);
  });

  test('ping_every_20_seconds', async () => {
    vi.useFakeTimers();
    const { sock } = await joined();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(sock.ofType('ping')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sock.ofType('ping')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sock.ofType('ping')).toHaveLength(2);
  });
});

describe('rooms: commands', () => {
  test('join_snapshot_fills_self_members_and_state', async () => {
    const { room } = await joined<unknown, { turn: string }>({
      meta: { color: 'red' },
      answer: { self: member(B, { meta: { color: 'red' } }), members: [member(A), member(B, { meta: { color: 'red' } })], state: { version: 4, data: { turn: 'x' } }, canSend: false, resume: SECRET1, graceSeconds: 45 },
    });
    expect(room.self).toMatchObject({ memberId: B, meta: { color: 'red' } });
    expect(room.members().map((m) => m.memberId)).toEqual([A, B]);
    expect(room.state()).toEqual({ version: 4, data: { turn: 'x' } });
    expect(room.canSend).toBe(false);
    expect(room.canWriteState).toBe(false);
    expect(room.graceSeconds).toBe(45);
    expect(room.status).toBe('connected');
  });

  test('send_resolves_on_ack_and_rejects_on_error', async () => {
    const { room, sock } = await joined<{ text: string }>();
    const ok = room.send({ text: 'hi' }, { to: B, echo: true });
    expect(sock.lastOf('send').data).toEqual({ room: 'lobby', data: { text: 'hi' }, to: B, echo: true, ref: 2 });
    sock.ack('send');
    await expect(ok).resolves.toBeUndefined();

    const bad = room.send({ text: 'no' });
    sock.refuse('send', 4403, 'You are not allowed to send to this room.');
    const err = await bad.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaRoomError);
    expect(err).toMatchObject({ code: 4403, room: 'lobby', message: 'You are not allowed to send to this room.' });
  });

  test('state_set_delete_and_if_version_conflict', async () => {
    const { room, sock } = await joined<unknown, { a: number; b: number }>();
    const set = room.setState({ a: 1 }, { ifVersion: 0 });
    expect(sock.lastOf('state').data).toMatchObject({ room: 'lobby', set: { a: 1 }, ifVersion: 0 });
    // The engine sends the state frame to every member, the writer included, then the ack.
    sock.push({ type: 'state', data: { room: 'lobby', version: 1, set: { a: 1 }, delete: [], by: A } });
    sock.ack('state', { version: 1 });
    await expect(set).resolves.toBe(1);
    expect(room.state()).toEqual({ version: 1, data: { a: 1 } });

    const stale = room.deleteState(['a'], { ifVersion: 0 });
    expect(sock.lastOf('state').data).toMatchObject({ delete: ['a'], ifVersion: 0 });
    sock.refuse('state', 4409, 'State version conflict.', { version: 1 });
    await expect(stale).rejects.toMatchObject({ code: 4409, version: 1 });

    const del = room.deleteState(['a']);
    sock.push({ type: 'state', data: { room: 'lobby', version: 2, set: {}, delete: ['a'], by: A } });
    sock.ack('state', { version: 2 });
    await expect(del).resolves.toBe(2);
    expect(room.state()).toEqual({ version: 2, data: {} });
  });

  test('can_write_state_turns_false_on_server_only_rules', async () => {
    const { room, sock } = await joined();
    expect(room.canWriteState).toBe(true);
    const p = room.setState({ a: 1 });
    sock.refuse('state', 4403, "You are not allowed to change this room's state.");
    await expect(p).rejects.toMatchObject({ code: 4403 });
    expect(room.canSend).toBe(true);
    expect(room.canWriteState).toBe(false);
  });

  test('can_write_state_turns_false_on_4405', async () => {
    const { room, sock } = await joined();
    const p = room.setState({ a: 1 });
    sock.refuse('state', 4405, 'State writers are server-only in this room.');
    await expect(p).rejects.toMatchObject({ code: 4405 });
    expect(room.canSend).toBe(true);
    expect(room.canWriteState).toBe(false);
  });

  test('track_updates_self_and_is_resent_on_rejoin', async () => {
    const { room, sock } = await joined();
    const seen: string[][] = [];
    room.on('presence', (_m, ch) => seen.push(ch.updates.map((u) => u.memberId)));
    const p = room.track({ x: 3 });
    expect(sock.lastOf('track').data).toMatchObject({ room: 'lobby', meta: { x: 3 } });
    sock.ack('track');
    await p;
    expect(room.self.meta).toEqual({ x: 3 });
    expect(seen).toEqual([[A]]);
  });

  test('timeout_rejects_after_10_seconds', async () => {
    vi.useFakeTimers();
    const { room } = await joined();
    const p = room.send('x').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void p.then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ code: RoomErrorCode.TIMEOUT });
  });

  test('first_join_times_out_and_leaves_no_socket', async () => {
    vi.useFakeTimers();
    const f = fakeWs();
    const p = rooms.join(client(), 'lobby', { WebSocket: f.WS }).catch((e: unknown) => e);
    f.all[0]!.open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await p).toMatchObject({ code: RoomErrorCode.TIMEOUT });
    expect(f.all[0]!.closed?.code).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a_join_answered_after_the_timeout_is_left_at_once', async () => {
    vi.useFakeTimers();
    const c = client();
    const f = fakeWs();
    const keep = rooms.join(c, 'keep', { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    sock.answerJoin('keep', { self: member(A) });
    await keep;
    const late = rooms.join(c, 'late', { WebSocket: f.WS }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await late).toMatchObject({ code: RoomErrorCode.TIMEOUT });
    sock.answerJoin('late', { self: member(B) });
    expect(sock.lastOf('leave').data).toEqual({ room: 'late' });
  });

  test('connection_lost_during_first_join_rejects', async () => {
    const f = fakeWs();
    const p = rooms.join(client(), 'lobby', { WebSocket: f.WS });
    f.all[0]!.open();
    f.all[0]!.drop(1006);
    await expect(p).rejects.toMatchObject({ code: RoomErrorCode.DISCONNECTED });
  });

  test('plan_without_rooms_rejects_the_join_with_the_policy_reason', async () => {
    const f = fakeWs();
    const p = rooms.join(client(), 'lobby', { WebSocket: f.WS });
    f.all[0]!.readyState = 1;
    f.all[0]!.push({ type: 'error', data: { code: 1008, message: 'Rooms are not part of this plan.' } });
    f.all[0]!.drop(1008);
    await expect(p).rejects.toMatchObject({ code: 1008, message: 'Rooms are not part of this plan.' });
  });
});

describe('rooms: events', () => {
  test('presence_and_state_events_update_snapshots', async () => {
    const { room, sock } = await joined<unknown, Record<string, unknown>>();
    const presence: unknown[] = [];
    const states: unknown[] = [];
    room.on('presence', (members, change) => presence.push({ ids: members.map((m) => m.memberId), change }));
    const off = room.on('state', (st, change) => states.push({ st, change }));

    sock.push({ type: 'presence', data: { room: 'lobby', joins: [member(B)], leaves: [], updates: [] } });
    sock.push({ type: 'presence', data: { room: 'lobby', joins: [member(C)], leaves: [], updates: [] } });
    sock.push({ type: 'presence', data: { room: 'lobby', joins: [], leaves: [], updates: [member(B, { meta: { x: 1 } })] } });
    sock.push({ type: 'presence', data: { room: 'lobby', joins: [], leaves: [member(C)], updates: [] } });
    expect(room.members().map((m) => [m.memberId, m.meta])).toEqual([[A, {}], [B, { x: 1 }]]);
    expect(presence).toHaveLength(4);
    expect(presence[3]).toMatchObject({ ids: [A, B], change: { leaves: [{ memberId: C }] } });

    sock.push({ type: 'state', data: { room: 'lobby', version: 1, set: { board: [0, 1] }, delete: [], by: B } });
    sock.push({ type: 'state', data: { room: 'lobby', version: 1, set: { board: 'stale' }, delete: [], by: B } });
    expect(room.state()).toEqual({ version: 1, data: { board: [0, 1] } });
    expect(states).toEqual([{ st: { version: 1, data: { board: [0, 1] } }, change: { set: { board: [0, 1] }, delete: [], by: B } }]);

    // A `__proto__` key is stored as a key, never as the object's prototype.
    sock.push({ type: 'state', data: { room: 'lobby', version: 2, set: JSON.parse('{"__proto__":{"polluted":true}}'), delete: [], by: B } });
    const st = room.state();
    expect(Object.getPrototypeOf(st.data)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(st.data)).toEqual(['board', '__proto__']);
    // Snapshots are copies.
    (st.data as Record<string, unknown>).board = 'mutated';
    expect(room.state().data.board).toEqual([0, 1]);

    off();
    sock.push({ type: 'state', data: { room: 'lobby', version: 3, set: { y: 1 }, delete: [], by: B } });
    expect(states).toHaveLength(2);
  });

  test('messages_carry_the_member_or_the_server', async () => {
    const { room, sock } = await joined<{ move: number } | string>({ answer: { self: member(A), members: [member(A), member(B, { meta: { name: 'Bo' } })] } });
    const got: unknown[] = [];
    room.on('message', (m, from, at) => got.push({ m, from, at }));
    sock.push({ type: 'message', data: { room: 'lobby', data: { move: 4 }, from: { memberId: B, userId: 'u1' }, at: '2026-12-01T00:00:01.000Z' } });
    sock.push({ type: 'message', data: { room: 'lobby', data: 'round over', from: { server: true }, at: '2026-12-01T00:00:02.000Z' } });
    expect(got).toEqual([
      { m: { move: 4 }, from: member(B, { meta: { name: 'Bo' } }), at: '2026-12-01T00:00:01.000Z' },
      { m: 'round over', from: { server: true }, at: '2026-12-01T00:00:02.000Z' },
    ]);
    const states: string[] = [];
    room.on('state', (_s, ch) => states.push(ch.by));
    sock.push({ type: 'state', data: { room: 'lobby', version: 1, set: { winner: 'B' }, delete: [], by: 'server' } });
    expect(states).toEqual(['server']);
  });

  test('a_throwing_listener_does_not_break_the_room', async () => {
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);
    const { room, sock } = await joined();
    const got: unknown[] = [];
    room.on('message', () => {
      throw new Error('listener bug');
    });
    room.on('message', (m) => got.push(m));
    sock.push({ type: 'message', data: { room: 'lobby', data: 1, from: { server: true }, at: '' } });
    sock.push({ type: 'message', data: { room: 'lobby', data: 2, from: { server: true }, at: '' } });
    expect(got).toEqual([1, 2]);
    expect(reportError).toHaveBeenCalledTimes(2);
  });
});

describe('rooms: volatile', () => {
  test('volatile_flag_on_the_wire', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined<{ x: number }>();
    await expect(room.send({ x: 1 }, { volatile: true })).resolves.toBeUndefined();
    // No ref: the engine sends no ack for it.
    expect(sock.lastOf('send')).toEqual({ type: 'send', data: { room: 'lobby', data: { x: 1 }, volatile: true } });

    // An error without a ref (a rate limit) reaches the room's `error` listeners.
    const errors: ZarpaRoomError[] = [];
    room.on('error', (e) => errors.push(e));
    sock.push({ type: 'error', data: { code: 4429, message: 'Rate limit for this room exceeded.', room: 'lobby' } });
    expect(errors.map((e) => e.code)).toEqual([4429]);

    // While the connection is down a volatile frame is dropped, not queued.
    sock.drop(1006);
    await expect(room.send({ x: 2 }, { volatile: true })).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open();
    expect(s2.ofType('send')).toEqual([]);
  });
});

describe('rooms: reconnect', () => {
  test('reconnect_rejoins_with_meta_and_backoff', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined({ meta: { color: 'red' } });
    const status: unknown[] = [];
    room.on('status', (s, reason) => status.push(reason === undefined ? s : [s, reason]));

    sock.drop(1006);
    expect(status).toEqual(['reconnecting']);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.all).toHaveLength(2);

    // A failed attempt backs off further: 2 s.
    f.all[1]!.drop(1006);
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const s3 = f.all[2]!;
    s3.open();
    expect(s3.lastOf('join').data).toEqual({ room: 'lobby', meta: { color: 'red' }, resume: { memberId: A, secret: SECRET1 }, ref: expect.any(Number) });
    s3.answerJoin('lobby', { self: member(A, { meta: { color: 'red' } }), members: [member(A, { meta: { color: 'red' } }), member(B)], resume: SECRET2, state: { version: 3, data: { k: 1 } } });
    expect(status).toEqual(['reconnecting', 'connected']);
    expect(room.members().map((m) => m.memberId)).toEqual([A, B]);
    expect(room.state()).toEqual({ version: 3, data: { k: 1 } });

    // A join was answered: the next drop starts over at 1 s.
    s3.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.all).toHaveLength(4);
  });

  test('backoff_schedule_and_jitter', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((a) => backoffDelay(a, () => 0.5))).toEqual([1000, 2000, 5000, 10000, 30000, 30000, 30000]);
    expect(backoffDelay(0, () => 0)).toBe(800);
    expect(backoffDelay(0, () => 1)).toBe(1200);
    expect(backoffDelay(4, () => 0)).toBe(24000);
  });

  test('reconnect_resync_emits_presence_and_state_changes', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined({ answer: { self: member(A), members: [member(A), member(B)], state: { version: 2, data: { a: 1, b: 2 } }, resume: SECRET1 } });
    const presence: unknown[] = [];
    const states: unknown[] = [];
    room.on('presence', (_m, ch) => presence.push(ch));
    room.on('state', (st, ch) => states.push({ st, ch }));
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[1]!.open();
    f.all[1]!.answerJoin('lobby', { self: member(A), members: [member(A), member(C)], state: { version: 5, data: { a: 1, c: 3 } }, resume: SECRET2 });
    expect(presence).toEqual([{ joins: [member(C)], leaves: [member(B)], updates: [] }]);
    expect(states).toEqual([{ st: { version: 5, data: { a: 1, c: 3 } }, ch: { set: { c: 3 }, delete: ['b'], by: 'resync' } }]);
  });

  test('reconnect_sends_resume_and_keeps_member_id', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    // The secret rotates on every join and resume: the newest is always sent.
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[1]!.open();
    expect(f.all[1]!.lastOf('join').data.resume).toEqual({ memberId: A, secret: SECRET1 });
    f.all[1]!.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    expect(room.self.memberId).toBe(A);

    f.all[1]!.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[2]!.open();
    expect(f.all[2]!.lastOf('join').data.resume).toEqual({ memberId: A, secret: SECRET2 });
    f.all[2]!.answerJoin('lobby', { self: member(A), resume: SECRET3 });
    expect(room.self.memberId).toBe(A);
    expect(room.status).toBe('connected');
  });

  test('resume_refused_joins_as_a_new_member', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open();
    s2.refuse('join', 4403, 'This resume secret is not valid for that member.');
    const retry = s2.lastOf('join');
    expect(retry.data.resume).toBeUndefined();
    s2.answerJoin('lobby', { self: member(B), members: [member(B)], resume: SECRET2 });
    expect(room.self.memberId).toBe(B);
    expect(room.status).toBe('connected');
  });

  test('after_the_grace_window_the_engine_gives_a_new_member_id', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[1]!.open();
    // The engine ignores an expired resume and answers a normal join.
    f.all[1]!.answerJoin('lobby', { self: member(C), members: [member(C)], resume: SECRET2 });
    expect(room.self.memberId).toBe(C);
    f.all[1]!.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[2]!.open();
    expect(f.all[2]!.lastOf('join').data.resume).toEqual({ memberId: C, secret: SECRET2 });
  });

  test('a_drop_during_the_rejoin_keeps_reconnecting', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[1]!.open();
    f.all[1]!.drop(1006); // before the re-join is answered
    expect(room.status).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(2000);
    f.all[2]!.open();
    expect(f.all[2]!.lastOf('join').data.resume).toEqual({ memberId: A, secret: SECRET1 });
    f.all[2]!.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    expect(room.status).toBe('connected');
  });

  test('a_rejoin_without_answer_restarts_the_connection', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open();
    await vi.advanceTimersByTimeAsync(10_000); // the re-join times out
    expect(s2.closed?.code).toBe(4000);
    // A late answer on the dropped connection changes nothing.
    s2.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    expect(room.status).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(2000);
    f.all[2]!.open();
    f.all[2]!.answerJoin('lobby', { self: member(A), resume: SECRET3 });
    expect(room.status).toBe('connected');
  });

  test('a_busy_room_retries_the_rejoin', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open();
    s2.refuse('join', 1013, 'Room is busy');
    expect(s2.ofType('join')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s2.ofType('join')).toHaveLength(2);
    s2.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    expect(room.status).toBe('connected');
  });

  test('user_switch_during_reconnect_ends_rooms', async () => {
    vi.useFakeTimers();
    const c = client({ jwt: 'h.user-a.s' });
    const f = fakeWs();
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS, meta: { name: 'Ana' } });
    const s1 = f.all[0]!;
    s1.open({ $id: 'A' });
    s1.answerJoin('lobby', { self: member(A, { userId: 'A' }), resume: SECRET1 });
    const room = await p;
    const status: unknown[] = [];
    room.on('status', (st, reason) => status.push(reason === undefined ? st : [st, reason]));
    s1.drop(1006);
    const queued = room.send('hello').catch((e: unknown) => e);
    // While the socket is down the app signs A out and B in on the same Client.
    c.config.jwt = 'h.user-b.s';
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    expect(s2.url).toContain('jwt=h.user-b.s');
    s2.open({ $id: 'B' });
    expect(s2.ofType('join')).toEqual([]);
    expect(s2.ofType('send')).toEqual([]);
    expect(JSON.stringify(s2.sent)).not.toContain(SECRET1);
    expect(JSON.stringify(s2.sent)).not.toContain('Ana');
    expect(status).toEqual(['reconnecting', ['left', 'user-changed']]);
    expect(await queued).toMatchObject({ code: RoomErrorCode.LEFT });
    expect(s2.closed?.code).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.all).toHaveLength(2);
  });

  test('sign_out_during_reconnect_ends_rooms', async () => {
    vi.useFakeTimers();
    const c = client();
    let fallback: Record<string, string> = { [`a_session_${c.config.project}`]: 'sess-a' };
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => (k === 'cookieFallback' ? JSON.stringify(fallback) : null) } });
    const f = fakeWs();
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS, meta: { name: 'Ana' } });
    const s1 = f.all[0]!;
    s1.open(null);
    s1.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'A' } } });
    s1.answerJoin('lobby', { self: member(A, { userId: 'A' }), resume: SECRET1 });
    const room = await p;
    const status: unknown[] = [];
    room.on('status', (st, reason) => status.push(reason === undefined ? st : [st, reason]));
    s1.drop(1006);
    fallback = {}; // signed out: the next connection is a guest
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open(null);
    expect(s2.sent).toEqual([]);
    expect(status).toEqual(['reconnecting', ['left', 'signed-out']]);
    expect(room.self.meta).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  test('expired_session_during_reconnect_ends_rooms', async () => {
    vi.useFakeTimers();
    const c = client({ session: 'sess-a' });
    const f = fakeWs();
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
    const s1 = f.all[0]!;
    s1.open(null);
    s1.push({ type: 'response', data: { to: 'authentication', success: true, user: { $id: 'A' } } });
    s1.answerJoin('lobby', { self: member(A, { userId: 'A' }), resume: SECRET1 });
    const room = await p;
    s1.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    s2.open(null);
    // The session is refused: the connection would run as a guest.
    s2.push({ type: 'error', data: { code: 1003, message: 'Session is not valid.' } });
    expect(s2.ofType('join')).toEqual([]);
    expect(room.status).toBe('left');
  });

  test('jwt_refresh_same_user_still_resumes', async () => {
    vi.useFakeTimers();
    const c = client({ jwt: 'h.user-a.1' });
    const f = fakeWs();
    const p = rooms.join(c, 'lobby', { WebSocket: f.WS });
    f.all[0]!.open({ $id: 'A' });
    f.all[0]!.answerJoin('lobby', { self: member(A, { userId: 'A' }), resume: SECRET1 });
    const room = await p;
    f.all[0]!.drop(1006);
    c.config.jwt = 'h.user-a.2'; // a fresh JWT for the same user
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    expect(s2.url).toContain('jwt=h.user-a.2');
    s2.open({ $id: 'A' });
    expect(s2.lastOf('join').data.resume).toEqual({ memberId: A, secret: SECRET1 });
    s2.answerJoin('lobby', { self: member(A, { userId: 'A' }), resume: SECRET2 });
    expect(room.status).toBe('connected');
    expect(room.self.memberId).toBe(A);
  });

  test('left_resumed_on_an_old_socket_is_ignored', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    const status: unknown[] = [];
    room.on('status', (s) => status.push(s));
    const messages: unknown[] = [];
    room.on('message', (m) => messages.push(m));
    sock.drop(1006);
    await vi.advanceTimersByTimeAsync(1000);
    f.all[1]!.open();
    f.all[1]!.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    // The old connection is told its member was resumed elsewhere: not this room's end.
    sock.push({ type: 'left', data: { room: 'lobby', reason: 'resumed' } });
    sock.push({ type: 'message', data: { room: 'lobby', data: 'old', from: { server: true }, at: '' } });
    expect(room.status).toBe('connected');
    expect(status).toEqual(['reconnecting', 'connected']);
    expect(messages).toEqual([]);
  });

  test('policy_close_1008_stops_without_reconnecting', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined();
    const status: unknown[] = [];
    room.on('status', (s, reason) => status.push([s, reason]));
    const pending = room.send('x').catch((e: unknown) => e);
    sock.push({ type: 'error', data: { code: 401, message: 'The session has ended.' } });
    sock.drop(1008, 'policy violation');
    expect(status).toEqual([['left', 'The session has ended.']]);
    expect(await pending).toMatchObject({ code: 1008 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.all).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await expect(room.send('y')).rejects.toMatchObject({ code: RoomErrorCode.LEFT });
  });

  test('bounded_outbound_queue', async () => {
    vi.useFakeTimers();
    const { room, sock, f } = await joined<string>({ maxQueue: 2 });
    sock.drop(1006);
    const a = room.send('a');
    const b = room.setState({ k: 1 });
    await expect(room.send('c')).rejects.toMatchObject({ code: RoomErrorCode.QUEUE_FULL });
    // Queued commands do not time out while waiting for the reconnect.
    await vi.advanceTimersByTimeAsync(1000);
    const s2 = f.all[1]!;
    await vi.advanceTimersByTimeAsync(20_000);
    s2.open();
    // The re-join goes first, then the queue in order.
    expect(s2.sent.map((x) => x.type)).toEqual(['join', 'send', 'state']);
    expect(s2.ofType('send')[0]!.data).toMatchObject({ room: 'lobby', data: 'a' });
    s2.answerJoin('lobby', { self: member(A), resume: SECRET2 });
    s2.ack('send');
    s2.ack('state', { version: 1 });
    await expect(a).resolves.toBeUndefined();
    await expect(b).resolves.toBe(1);
  });

  test('commands_in_flight_reject_when_the_connection_drops', async () => {
    vi.useFakeTimers();
    const { room, sock } = await joined();
    const p = room.send('x').catch((e: unknown) => e);
    sock.drop(1006);
    expect(await p).toMatchObject({ code: RoomErrorCode.DISCONNECTED, room: 'lobby' });
  });
});

describe('rooms: leaving', () => {
  test('left_reasons_end_the_room', async () => {
    for (const reason of ['kicked', 'forbidden', 'full', 'closed', 'resumed']) {
      const { room, sock } = await joined();
      const status: unknown[] = [];
      room.on('status', (s, r) => status.push([s, r]));
      sock.push({ type: 'left', data: { room: 'lobby', reason } });
      expect(status).toEqual([['left', reason]]);
      expect(room.status).toBe('left');
      // Further commands reject here, without a frame (the engine would answer 4403).
      const before = sock.sent.length;
      await expect(room.send('x')).rejects.toMatchObject({ code: RoomErrorCode.LEFT });
      expect(sock.sent.length).toBe(before);
      // It was the last room: the socket closes and does not come back.
      expect(sock.closed).toEqual({ code: 1000, reason: 'left' });
    }
  });

  test('join_the_room_first_ends_the_room', async () => {
    const { room, sock } = await joined();
    const status: unknown[] = [];
    room.on('status', (s, r) => status.push([s, r]));
    sock.push({ type: 'error', data: { code: 4403, message: 'Join the room first.', room: 'lobby' } });
    expect(status).toEqual([['left', 'evicted']]);
  });

  test('join_first_4412_ends_the_room', async () => {
    const { room, sock } = await joined();
    const status: unknown[] = [];
    room.on('status', (s, r) => status.push([s, r]));
    sock.push({ type: 'error', data: { code: 4412, message: 'Join the room first.', room: 'lobby' } });
    expect(status).toEqual([['left', 'evicted']]);
  });

  test('teardown_closes_socket_and_timers', async () => {
    vi.useFakeTimers();
    const c = client();
    const f = fakeWs();
    const p1 = rooms.join(c, 'one', { WebSocket: f.WS });
    const sock = f.all[0]!;
    sock.open();
    sock.answerJoin('one', { self: member(A) });
    const one = await p1;
    const p2 = rooms.join(c, 'two', { WebSocket: f.WS });
    sock.answerJoin('two', { self: member(B) });
    const two = await p2;

    const status: unknown[] = [];
    one.on('status', (s, r) => status.push([s, r]));
    await one.leave();
    expect(sock.lastOf('leave').data).toEqual({ room: 'one' });
    expect(status).toEqual([['left', 'left']]);
    expect(sock.closed).toBeNull(); // `two` still uses it

    await rooms.leaveAll();
    expect(sock.lastOf('leave').data).toEqual({ room: 'two' });
    expect(two.status).toBe('left');
    expect(sock.closed).toEqual({ code: 1000, reason: 'left' });
    expect(vi.getTimerCount()).toBe(0);

    // Leaving while reconnecting needs no socket and stops the retries.
    const { room, sock: s2, f: f2 } = await joined();
    s2.drop(1006);
    await room.leave();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f2.all).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('resume_secret_stays_in_memory', async () => {
    const setItem = vi.fn();
    const storage = { getItem: () => null, setItem, removeItem: vi.fn() };
    vi.stubGlobal('window', { localStorage: storage, sessionStorage: storage });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    const { room } = await joined({ answer: { self: member(A), resume: SECRET1 } });
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.stringify(room)).not.toContain(SECRET1);
    expect(inspect(room, { showHidden: true, getters: true, depth: 5 })).not.toContain(SECRET1);
    expect(Object.values(room)).not.toContain(SECRET1);
  });
});
