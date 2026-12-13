// A fake WebSocket that plays the engine's side of /v1/zarpa/rooms/ws for
// the game client tests (frame shapes from zarpa-realtime rooms.rs,
// authority/world.rs and game_frames.rs, phase 1A/1B).
import type { ClientLike, RoomMember, WebSocketCtor, WebSocketLike } from '../src/index.js';

export type Frame = { type: string; data: Record<string, any> };

export function fakeWs() {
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
    /** Answers the last `join` like the engine does for a worker room. */
    answerJoin(room: string, o: { self: RoomMember; resume?: string; paused?: boolean; authority?: string | null; tickHz?: number; sendHz?: number }) {
      const ref = this.lastOf('join').data.ref;
      const data: Record<string, unknown> = {
        to: 'join',
        success: true,
        ref,
        room,
        self: o.self,
        members: [o.self],
        state: { version: 0, data: {} },
        canSend: true,
        canWriteState: false,
        resume: o.resume ?? 'a'.repeat(32),
        graceSeconds: 30,
      };
      if (o.authority !== null) {
        Object.assign(data, { authority: o.authority ?? 'worker', tickHz: o.tickHz ?? 20, sendHz: o.sendHz ?? 20, paused: o.paused ?? false });
      }
      this.push({ type: 'response', data });
    }
    world(room: string, tick: number, ack: number, set: Record<string, Record<string, unknown>>, del: string[] = []) {
      this.push({ type: 'world', data: { room, tick, ack, set, del } });
    }
    ack(type: string, extra: Record<string, unknown> = {}) {
      const f = this.lastOf(type);
      this.push({ type: 'response', data: { to: type, success: true, ref: f.data.ref, ...extra } });
    }
    refuse(frame: Frame, code: number, message: string, extra: Record<string, unknown> = {}) {
      this.push({ type: 'error', data: { code, message, ref: frame.data.ref, ...extra } });
    }
  }
  return { WS: FakeSocket as unknown as WebSocketCtor, all };
}

export type Fake = ReturnType<typeof fakeWs>['all'][number];

let n = 0;
/** A client of its own project, so each test gets its own shared socket. */
export function client(): ClientLike {
  n += 1;
  return { config: { endpoint: 'https://api.zarpa.test/v1', project: `g${n}` } };
}

export const member = (id: string): RoomMember => ({ memberId: id, userId: 'u1', meta: {}, joinedAt: '2026-12-13T00:00:00.000Z' });
export const A = 'm_000000000000000a';
export const B = 'm_000000000000000b';
export const flush = () => new Promise((r) => setTimeout(r, 0));
