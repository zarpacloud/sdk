// A game match: a room whose rule has `authority: "worker"`. The game runs
// in the project's room worker; this client only sends intents (`input`)
// and renders the world the engine sends back. Built on the rooms client:
// the socket, resume secrets, reconnection and presence are the same.
//
// Wire (engine phase 1A/1B, `/v1/zarpa/rooms/ws`):
// - join answer: `authority: "worker"`, `tickHz`, `sendHz`, `paused`;
// - `input {room, seq, data: {t, ...}, ref}`: `seq` grows per member and is
//   kept across reconnects (the engine keeps the member's last `seq` on a
//   resume). The ref (`i<seq>`) maps a refusal (`error` 4422 and others) to
//   its input;
// - `world {room, tick, ack, set, del}`; `paused` / `resumed`; worker
//   messages come as `message` from `{server: true}`.
import { RoomErrorCode, ZarpaRoomError } from '../errors.js';
import { joinRoom, report, type ClientLike, type Json, type RoomHooks, type RoomImpl, type RoomMember, type RoomSender, type RoomStatus } from '../rooms.js';
import { Emitter } from './emitter.js';
import type { InputData, Match, MatchJoinOptions } from './types.js';
import { applyWorld, parseWorld, predictWorld, type EntityFields, type PendingInput, type PredictFn } from './world.js';

const INPUT_REF = /^i(\d+)$/;
const DEFAULT_MAX_PENDING = 256;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

class MatchImpl<I extends InputData, M> extends Emitter implements Match<I, M> {
  readonly id: string;
  #room: RoomImpl<M, Record<string, unknown>> | null = null;
  #entities = new Map<string, EntityFields>();
  #predicted: ReadonlyMap<string, EntityFields> | null = null;
  #pending: PendingInput<I>[] = [];
  #seq = 0;
  #tick = 0;
  #ack = 0;
  #paused = false;
  #tickHz = 0;
  #sendHz = 0;
  #authority = '';
  #selfId = '';
  // The next world frame replaces the world (after every join answer).
  #reset = true;
  #predict: PredictFn<I> | undefined;
  #maxPending: number;

  constructor(id: string, opts: MatchJoinOptions<I>) {
    super();
    this.id = id;
    this.#predict = opts.predict;
    this.#maxPending = Math.max(1, Math.floor(opts.maxPending ?? DEFAULT_MAX_PENDING));
  }

  readonly hooks: RoomHooks = {
    snapshot: (d, resync) => this.#onSnapshot(d, resync),
    frame: (type, d) => this.#onFrame(type, d),
    error: (err, d) => this.#onError(err, d),
  };

  get isGame(): boolean {
    return this.#authority === 'worker';
  }

  attach(room: RoomImpl<M, Record<string, unknown>>): void {
    this.#room = room;
    room.on('message', (data: M, from: RoomSender) => this.emit('message', data, from));
    room.on('presence', (members: RoomMember[]) => this.emit('presence', members));
    room.on('error', (err: ZarpaRoomError) => this.emit('error', err));
    room.on('status', (status: RoomStatus, reason?: string) => {
      if (reason === undefined) this.emit('status', status);
      else this.emit('status', status, reason);
      if (status === 'left') {
        this.#pending = [];
        this.#predicted = null;
        this.emit('left', reason ?? 'left');
      }
    });
  }

  get self(): RoomMember {
    return this.#room!.self;
  }
  get entities(): ReadonlyMap<string, EntityFields> {
    return this.#entities;
  }
  get tick(): number {
    return this.#tick;
  }
  get ack(): number {
    return this.#ack;
  }
  get paused(): boolean {
    return this.#paused;
  }
  get tickHz(): number {
    return this.#tickHz;
  }
  get sendHz(): number {
    return this.#sendHz;
  }
  get status(): RoomStatus {
    return this.#room!.status;
  }
  get canSend(): boolean {
    return this.#room!.canSend;
  }

  members(): RoomMember[] {
    return this.#room!.members();
  }

  input(data: I): number | null {
    if (!isObj(data) || typeof data.t !== 'string' || data.t.length === 0) {
      throw new ZarpaRoomError(1003, 'Invalid input: an object with a string "t" is required.', { room: this.id });
    }
    const room = this.#room!;
    if (room.status === 'left') throw new ZarpaRoomError(RoomErrorCode.LEFT, 'The room was left.', { room: this.id });
    if (!room.live) return null;
    const seq = this.#seq + 1;
    if (!room.fire('input', { seq, data, ref: `i${seq}` })) return null;
    this.#seq = seq;
    this.#pending.push({ seq, data });
    if (this.#pending.length > this.#maxPending) this.#pending.shift();
    this.#predicted = null;
    return seq;
  }

  pending(): readonly PendingInput<I>[] {
    return [...this.#pending];
  }

  predicted(): ReadonlyMap<string, EntityFields> {
    if (!this.#predict) return this.#entities;
    this.#predicted ??= predictWorld(this.#entities, this.#pending, this.#predict, this.#selfId, report);
    return this.#predicted;
  }

  async leave(): Promise<void> {
    await this.#room?.leave();
  }

  toJSON(): Json {
    return { id: this.id, tick: this.#tick, paused: this.#paused, entities: this.#entities.size };
  }

  // ------------------------------------------------------------- protocol --

  #onSnapshot(d: Json, resync: boolean): void {
    this.#authority = typeof d.authority === 'string' ? d.authority : '';
    this.#tickHz = typeof d.tickHz === 'number' ? d.tickHz : 0;
    this.#sendHz = typeof d.sendHz === 'number' ? d.sendHz : 0;
    const self = isObj(d.self) && typeof d.self.memberId === 'string' ? d.self.memberId : '';
    // A new member (the grace window passed): the engine starts its input
    // checks over and never saw the pending inputs. `seq` keeps growing.
    if (self !== this.#selfId) {
      this.#pending = [];
      this.#ack = 0;
    }
    this.#selfId = self;
    // The engine resets this member's view: its next world frame is the full state.
    this.#reset = true;
    this.#predicted = null;
    const paused = d.paused === true;
    const changed = paused !== this.#paused;
    this.#paused = paused;
    if (resync && changed) this.emit(paused ? 'paused' : 'resumed');
  }

  #onFrame(type: string, d: Json): void {
    if (type === 'paused' || type === 'resumed') {
      const paused = type === 'paused';
      if (paused === this.#paused) return;
      this.#paused = paused;
      this.emit(type);
      return;
    }
    if (type !== 'world') return;
    const frame = parseWorld(d);
    if (!frame || frame.room !== this.id) return;
    const change = applyWorld(this.#entities, frame, this.#reset);
    this.#reset = false;
    this.#tick = frame.tick;
    if (frame.ack > this.#ack) this.#ack = frame.ack;
    const ack = this.#ack;
    this.#pending = this.#pending.filter((p) => p.seq > ack);
    this.#predicted = null;
    this.emit('world', frame, change);
    this.emit('change', this.#entities, change);
  }

  #onError(err: ZarpaRoomError, d: Json): boolean {
    const m = typeof d.ref === 'string' ? INPUT_REF.exec(d.ref) : null;
    if (!m) return false;
    const seq = Number(m[1]);
    this.#pending = this.#pending.filter((p) => p.seq !== seq);
    this.#predicted = null;
    this.emit('rejected', { seq, code: err.code, message: err.message });
    return true;
  }
}

/**
 * Joins a game room (`authority: "worker"`). Resolves once the engine
 * answered; the first `world` frame follows. Rejects with 1003 when the
 * room's rule is not a game rule.
 */
export async function joinMatch<I extends InputData = InputData, M = unknown>(
  client: ClientLike,
  roomId: string,
  opts: MatchJoinOptions<I> = {},
): Promise<Match<I, M>> {
  const match = new MatchImpl<I, M>(roomId, opts);
  const roomOpts: Parameters<typeof joinRoom>[2] = {};
  if (opts.meta !== undefined) roomOpts.meta = opts.meta;
  if (opts.ticket !== undefined) roomOpts.ticket = opts.ticket;
  if (opts.WebSocket !== undefined) roomOpts.WebSocket = opts.WebSocket;
  if (opts.timeoutMs !== undefined) roomOpts.timeoutMs = opts.timeoutMs;
  if (opts.connection !== undefined) roomOpts.connection = opts.connection;
  const room = await joinRoom<M, Record<string, unknown>>(client, roomId, roomOpts, match.hooks, 'game.join');
  match.attach(room);
  if (!match.isGame) {
    await room.leave();
    throw new ZarpaRoomError(1003, 'Not a game room: its rule needs authority "worker".', { room: roomId });
  }
  return match;
}
