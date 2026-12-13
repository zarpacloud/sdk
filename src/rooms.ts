// Rooms (E3) over the engine's `/v1/zarpa/rooms/ws` socket: join and leave,
// broadcast and direct messages, presence, and a small versioned shared
// state. Browser-safe: no Node APIs and nothing that touches a server key.
//
// Protocol notes (engine feat/realtime, Tasks 9-10 and gaps R1/R2):
// - The first frame is `connected {user}`. A guest connection may then send
//   `authentication {session}`; doing so as another user while in a room is
//   refused with 1003, so this client authenticates only on a fresh
//   connection, before its first join.
// - Every join answer carries a `resume` secret that rotates on each join
//   and resume. Only the newest is kept, in memory (never in storage).
//   After a drop the client re-joins with `resume {memberId, secret}`; inside
//   the rule's grace window the engine keeps the member id.
// - Errors are `error {code, message, room?, ref?, version?}`; an error
//   with a `ref` settles that command's promise.
// - `left {room, reason}` (forbidden, full, closed, kicked, resumed) ends
//   the room for this client; after it the engine answers 4412 "Join the
//   room first." to that room's commands (older engines: 4403 with that
//   message). A client state write under `stateWriters: "server"` gets 4405.
// - Server-authority frames come `from: {server: true}` and state written
//   by the server has `by: "server"`.
// - A publishable key travels as `key=` on the handshake (a WebSocket cannot
//   carry custom headers); the SDK reads it from the client's headers.
import { clientKeyOf } from './client-key.js';
import { normalizeEndpoint } from './config.js';
import { RoomErrorCode, ZarpaConfigError, ZarpaRoomError } from './errors.js';

/** Anything shaped like an `appwrite` or `node-appwrite` `Client`. */
export interface ClientLike {
  config: { endpoint: string; project: string; jwt?: string; session?: string };
  /** Read for the publishable key (`X-Zarpa-Client-Key`), which the handshake carries as `key=`. */
  headers?: Record<string, string>;
}

/** The part of the standard `WebSocket` this client uses (browsers, Node 22+, Bun, the `ws` package). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  // `any` events: the DOM, undici and `ws` event types differ but all carry the fields read here.
  onmessage: ((ev: any) => unknown) | null;
  onclose: ((ev: any) => unknown) | null;
  onerror: ((ev: any) => unknown) | null;
}

/** A `WebSocket` constructor (the global one, or `ws`'s where there is none). */
export type WebSocketCtor = new (url: string) => WebSocketLike;

/** One member of a room as the engine shows it. */
export interface RoomMember {
  /** `m_` + 16 hex characters; kept across a resume inside the grace window. */
  memberId: string;
  /** The signed-in user, `null` for a guest. */
  userId: string | null;
  /** Presence metadata set at join or by `track`. */
  meta: Record<string, unknown>;
  joinedAt: string;
}

/** The sender of a message sent through the server authority API (a key or a function). */
export interface ServerSender {
  readonly server: true;
}

/** Who sent a message: a member, or the server (`'server' in from`). */
export type RoomSender = RoomMember | ServerSender;

export type RoomStatus = 'connected' | 'reconnecting' | 'left';

export interface RoomStateSnapshot<S> {
  version: number;
  data: S;
}

export interface RoomStateChange<S> {
  set: Partial<S>;
  delete: string[];
  /** The writer's member id, `"server"` for the server API, or `"resync"` after a reconnect. */
  by: string;
}

export interface RoomPresenceChange {
  joins: RoomMember[];
  leaves: RoomMember[];
  updates: RoomMember[];
}

export interface RoomJoinOptions {
  /** Presence metadata (an object of at most 1 KiB as JSON). Re-sent on every re-join. */
  meta?: Record<string, unknown>;
  /** WebSocket constructor; required where there is no global `WebSocket` (Node before 22). */
  WebSocket?: WebSocketCtor;
  /** Accepted for compatibility; presence is always on. */
  presence?: boolean;
  /** How long a command waits for its answer, in ms (default 10 000). Applies to the socket it opens. */
  timeoutMs?: number;
  /** Commands kept while the connection is down (default 256); over it they reject with `QUEUE_FULL`. */
  maxQueue?: number;
  /**
   * A name for the socket. Rooms share one socket per endpoint, project and
   * credential; a different name opens a separate one (several guest bots in
   * one Node process, each its own member).
   */
  connection?: string;
  /**
   * A room ticket (`zrt_…`) from matchmaking or from your server
   * (`issueRoomTicket`). Sent with the first join only: a ticket admits one
   * entry, and later re-joins resume the seat instead. Never logged.
   */
  ticket?: string;
}

export interface RoomSendOptions {
  /** A member id: deliver to that member only. */
  to?: string;
  /** Deliver to the sender too. */
  echo?: boolean;
  /**
   * Fire and forget (positions, cursors): no ack, a slow receiver misses the
   * frame instead of being disconnected, and the frame is dropped while the
   * connection is down. Resolves at once.
   */
  volatile?: boolean;
}

export interface Room<M = unknown, S extends Record<string, unknown> = Record<string, unknown>> {
  readonly id: string;
  /** This client's member. Its `memberId` changes only if a re-join came after the grace window. */
  readonly self: RoomMember;
  /** The rule's `update` passes: `send` and (unless the rule has `stateWriters: "server"`) state writes. */
  readonly canSend: boolean;
  /**
   * From the join answer; also turned false once the engine refuses a state
   * write with 4405 (a rule with `stateWriters: "server"`, where only the
   * server API writes; older engines answered 4403).
   */
  readonly canWriteState: boolean;
  /** The rule's grace window in seconds, from the last join answer. */
  readonly graceSeconds: number;
  readonly status: RoomStatus;
  /** Members in join order (frozen objects). */
  members(): RoomMember[];
  /** A copy of the top-level keys; treat nested values as read-only. */
  state(): RoomStateSnapshot<S>;
  send(message: M, opts?: RoomSendOptions): Promise<void>;
  track(meta: Record<string, unknown>): Promise<void>;
  /** Sets keys; resolves with the new version. `ifVersion` makes it compare-and-set (4409 on a stale version). */
  setState(patch: Partial<S>, opts?: { ifVersion?: number }): Promise<number>;
  deleteState(keys: string[], opts?: { ifVersion?: number }): Promise<number>;
  on(event: 'message', cb: (message: M, from: RoomSender, at: string) => void): () => void;
  on(event: 'presence', cb: (members: RoomMember[], change: RoomPresenceChange) => void): () => void;
  on(event: 'state', cb: (state: RoomStateSnapshot<S>, change: RoomStateChange<S>) => void): () => void;
  on(event: 'status', cb: (status: RoomStatus, reason?: string) => void): () => void;
  /** Errors not tied to a pending command (for example a rate limit on a volatile send). */
  on(event: 'error', cb: (error: ZarpaRoomError) => void): () => void;
  leave(): Promise<void>;
}

// --------------------------------------------------------------- constants --

const PING_MS = 20_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_QUEUE = 256;
/** Reconnect delays; the last one repeats. Each gets ±20 % jitter. */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;
const OPEN = 1;
// The engine's room ids: Appwrite custom ids.
const ROOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
// Fixed engine messages the client reacts to.
const NOT_JOINED_MESSAGE = 'Join the room first.';
const STATE_REFUSED_MESSAGE = "You are not allowed to change this room's state.";
// Dedicated engine codes (release/v1). The 4403 + message pairs stay
// accepted so the SDK keeps working against older engines.
const NOT_JOINED_CODE = 4412;
const SERVER_ONLY_CODE = 4405;

/** Reconnect delay for the given attempt (0-based), with ±20 % jitter. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = BACKOFF_MS[Math.min(Math.max(attempt, 0), BACKOFF_MS.length - 1)]!;
  return Math.round(base * (0.8 + 0.4 * random()));
}

// ------------------------------------------------------------------ helpers --

export type Json = Record<string, unknown>;
type Listener = (...args: any[]) => void;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

// Members are frozen: they are shared with every listener and with members().
function toMember(v: unknown): RoomMember | null {
  if (!isObj(v) || typeof v.memberId !== 'string') return null;
  return Object.freeze({
    memberId: v.memberId,
    userId: typeof v.userId === 'string' ? v.userId : null,
    meta: Object.freeze(isObj(v.meta) ? { ...v.meta } : {}),
    joinedAt: typeof v.joinedAt === 'string' ? v.joinedAt : '',
  });
}

const toMembers = (v: unknown): RoomMember[] =>
  Array.isArray(v) ? v.map(toMember).filter((m): m is RoomMember => m !== null) : [];

/**
 * Sets a key as an own data property. A plain assignment of `__proto__`
 * would change the object's prototype instead of storing the key.
 */
function put(target: Json, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function copyData(src: Json): Json {
  const out: Json = {};
  for (const k of Object.keys(src)) put(out, k, src[k]);
  return out;
}

export function report(err: unknown): void {
  // A listener's bug must not break the protocol loop.
  const g = globalThis as { reportError?: (e: unknown) => void };
  if (typeof g.reportError === 'function') g.reportError(err);
  else console.error(err);
}

function roomError(d: Json): ZarpaRoomError {
  const opts: { room?: string; version?: number } = {};
  if (typeof d.room === 'string') opts.room = d.room;
  if (typeof d.version === 'number') opts.version = d.version;
  return new ZarpaRoomError(
    typeof d.code === 'number' ? d.code : 0,
    typeof d.message === 'string' ? d.message : 'Room error.',
    opts,
  );
}

/** The account id in a `connected` or `authentication` answer; null for a guest. */
function userIdOf(user: unknown): string | null {
  return isObj(user) && typeof user.$id === 'string' ? user.$id : null;
}

const leftError = (room: string) => new ZarpaRoomError(RoomErrorCode.LEFT, 'The room was left.', { room });

/** The session the Appwrite web SDK would send: `config.session`, else its `cookieFallback` entry. */
function sessionOf(client: ClientLike): string {
  if (client.config.session) return client.config.session;
  const w = (globalThis as { window?: { localStorage?: { getItem(k: string): string | null } } }).window;
  if (!w?.localStorage) return '';
  try {
    const fallback: unknown = JSON.parse(w.localStorage.getItem('cookieFallback') ?? '{}');
    const { project } = client.config;
    const env = (client.config as { environment?: string }).environment;
    const name = env ? `a_session_${project}_env_${env}` : `a_session_${project}`;
    const v = isObj(fallback) ? fallback[name] : undefined;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------- socket --

/**
 * A socket-level subscriber (game queues, leaderboard watches, one-shot
 * commands): it keeps the shared socket open while attached and hears the
 * frames that are not about a room (`matched`, `queue`, `board`).
 */
export interface SocketListener {
  onFrame(type: string, d: Json): void;
  /** The connection is back (not called for the first connection). */
  onReconnected(): void;
  onDisconnected(): void;
  /** The socket ended for good (signed out, policy close): `code` is the rejection code. */
  finish(reason: string, code: number): void;
}

/**
 * Extension points a room joined by another module (the game client) uses.
 * Internal: not exported from the package entries.
 */
export interface RoomHooks {
  /** Every join answer (first join and re-joins), before listeners hear about the resync. */
  snapshot?(d: Json, resync: boolean): void;
  /** Room frames this module does not handle itself: `world`, `paused`, `resumed`. */
  frame?(type: string, d: Json): void;
  /** A room error with its raw frame (its `ref` included); true when handled. */
  error?(err: ZarpaRoomError, d: Json): boolean;
}

interface Op {
  /** The room the command is about; absent for socket-level commands (queues, boards, lobbies). */
  room?: string;
  resolve: (data: Json) => void;
  reject: (err: ZarpaRoomError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Outgoing {
  msg: { type: string; data: Json };
  /** Set for commands that wait for an answer: the frame gets a `ref`. */
  op?: Op;
}

type Phase = 'idle' | 'connecting' | 'authenticating' | 'ready' | 'waiting' | 'closed';

const sockets = new Map<string, RoomSocket>();

/** One shared WebSocket per (endpoint, project, credential), carrying every room joined through it. */
export class RoomSocket {
  readonly rooms = new Map<string, RoomImpl<any, any>>();
  /** Socket-level subscribers (game queues and leaderboard watches): they keep the socket open. */
  readonly listeners = new Set<SocketListener>();
  readonly timeoutMs: number;
  readonly maxQueue: number;
  #ws: WebSocketLike | null = null;
  // Handlers of an older socket compare their generation and do nothing.
  #gen = 0;
  #phase: Phase = 'idle';
  #ops = new Map<number, Op>();
  #nextRef = 1;
  #queue: Outgoing[] = [];
  #attempt = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #ping: ReturnType<typeof setInterval> | undefined;
  #authTimer: ReturnType<typeof setTimeout> | undefined;
  #lastError = '';
  // The user the engine reported on the first connection (null = guest);
  // undefined until then. Every later connection must report the same one.
  #user: string | null | undefined = undefined;
  // Hold the credential in clear text: private (never in JSON.stringify or util.inspect).
  #key: string;
  #client: ClientLike;
  #clientKey: string | undefined;

  constructor(
    key: string,
    client: ClientLike,
    readonly endpoint: string,
    readonly Ctor: WebSocketCtor,
    opts: { timeoutMs: number; maxQueue: number },
    clientKey: string | undefined,
  ) {
    this.#key = key;
    this.#client = client;
    this.#clientKey = clientKey;
    this.timeoutMs = opts.timeoutMs;
    this.maxQueue = opts.maxQueue;
  }

  toJSON(): Json {
    return { endpoint: this.endpoint, rooms: [...this.rooms.keys()] };
  }

  get ready(): boolean {
    return this.#phase === 'ready' && this.#ws !== null && this.#ws.readyState === OPEN;
  }

  /** Ended for good (signed out, policy close): new commands are refused. */
  get closed(): boolean {
    return this.#phase === 'closed';
  }

  get #idle(): boolean {
    return this.rooms.size === 0 && this.listeners.size === 0;
  }

  /** Adds a socket-level subscriber; it hears frames that are not about a room. */
  attach(l: SocketListener): void {
    this.listeners.add(l);
  }

  /** Removes a subscriber; the last user of the socket closes it. */
  detach(l: SocketListener): void {
    this.listeners.delete(l);
    if (this.#idle) this.#dispose();
  }

  /** Writes a command now, or queues it (bounded) until the connection is ready. */
  post(out: Outgoing): void {
    if (this.ready) return this.#write(out);
    if (this.#queue.length >= this.maxQueue) {
      out.op?.reject(new ZarpaRoomError(RoomErrorCode.QUEUE_FULL, 'The room connection is down and its queue is full.', { room: out.op.room }));
      return;
    }
    this.#queue.push(out);
    if (this.#phase === 'idle') this.#open();
  }

  /** Writes a frame without a ref when the connection is ready; false when it was dropped. */
  fire(msg: Outgoing['msg']): boolean {
    if (!this.ready) return false;
    this.#raw(msg);
    return true;
  }

  /** Writes a command ahead of the queue (re-joins); the caller checked `ready`. */
  writeNow(out: Outgoing): void {
    this.#write(out);
  }

  #write(out: Outgoing): void {
    if (out.op) {
      const op = out.op;
      const ref = this.#nextRef++;
      out.msg.data.ref = ref;
      this.#ops.set(ref, op);
      // The timeout counts from the write (a command queued while the
      // connection was down waits for the reconnect without it).
      if (op.timer === undefined) {
        op.timer = setTimeout(() => {
          this.#ops.delete(ref);
          op.reject(new ZarpaRoomError(RoomErrorCode.TIMEOUT, 'The engine did not answer in time.', { room: op.room }));
        }, this.timeoutMs);
      }
    }
    this.#raw(out.msg);
  }

  #raw(msg: unknown): void {
    try {
      this.#ws?.send(JSON.stringify(msg));
    } catch {
      // The socket is closing: its close event settles what was in flight.
    }
  }

  #open(): void {
    const gen = ++this.#gen;
    this.#phase = 'connecting';
    this.#lastError = '';
    const { project } = this.#client.config;
    // Read on every attempt so a refreshed JWT is used after a reconnect.
    const jwt = this.#client.config.jwt;
    let url = `${this.endpoint.replace(/^http/, 'ws')}/zarpa/rooms/ws?project=${encodeURIComponent(project)}`;
    if (jwt) url += `&jwt=${encodeURIComponent(jwt)}`;
    if (this.#clientKey) url += `&key=${encodeURIComponent(this.#clientKey)}`;
    let ws: WebSocketLike;
    try {
      ws = new this.Ctor(url);
    } catch {
      // Treated like a dropped connection: retried with backoff.
      queueMicrotask(() => this.#onClose(gen, 1006, 'connect failed'));
      return;
    }
    this.#ws = ws;
    ws.onmessage = (ev: { data?: unknown }) => {
      if (gen === this.#gen && typeof ev?.data === 'string') this.#onText(ev.data);
    };
    ws.onclose = (ev: { code?: number; reason?: string }) => this.#onClose(gen, ev?.code ?? 1006, ev?.reason ?? '');
    ws.onerror = () => {
      // A close event follows.
    };
  }

  #onText(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObj(frame) || typeof frame.type !== 'string') return;
    const d: Json = isObj(frame.data) ? frame.data : {};
    switch (frame.type) {
      case 'connected':
        return this.#onConnected(d);
      case 'response':
        if (d.to === 'authentication') {
          if (this.#phase === 'authenticating') this.#onReady(userIdOf(d.user));
          return;
        }
        if (typeof d.ref === 'number') this.#settle(d.ref, d, null);
        return;
      case 'error':
        return this.#onError(d);
      case 'presence':
      case 'message':
      case 'state':
      case 'left':
      case 'world':
      case 'paused':
      case 'resumed':
        if (typeof d.room === 'string') this.rooms.get(d.room)?.onFrame(frame.type, d);
        return;
      default:
        // `matched`, `queue`, `board`; `pong` and newer frame types are ignored by every listener.
        for (const l of [...this.listeners]) l.onFrame(frame.type, d);
        return;
    }
  }

  #onConnected(d: Json): void {
    if (this.#phase !== 'connecting') return;
    const session = d.user ? '' : sessionOf(this.#client);
    if (!session) return this.#onReady(userIdOf(d.user));
    // Before any join on this connection: authenticating later, as another
    // user while in a room, is refused by the engine (1003).
    this.#phase = 'authenticating';
    this.#raw({ type: 'authentication', data: { session } });
    // No answer: the connection is still a guest.
    this.#authTimer = setTimeout(() => this.#onReady(null), this.timeoutMs);
  }

  #onError(d: Json): void {
    const err = roomError(d);
    if (typeof d.ref === 'number' && this.#ops.has(d.ref)) return this.#settle(d.ref, null, err);
    if (this.#phase === 'authenticating' && d.room === undefined) {
      // An invalid session: the connection stays, as a guest (the Appwrite SDK does the same).
      return this.#onReady(null);
    }
    const room = typeof d.room === 'string' ? this.rooms.get(d.room) : undefined;
    if (room) return room.onError(err, d);
    // Kept as the reason when a policy close (1008) follows.
    this.#lastError = err.message;
  }

  #settle(ref: number, data: Json | null, err: ZarpaRoomError | null): void {
    const op = this.#ops.get(ref);
    if (!op) return;
    this.#ops.delete(ref);
    clearTimeout(op.timer);
    if (err) op.reject(err);
    else op.resolve(data ?? {});
  }

  #onReady(user: string | null): void {
    if (this.#phase !== 'connecting' && this.#phase !== 'authenticating') return;
    clearTimeout(this.#authTimer);
    if (this.#user === undefined) this.#user = user;
    else if (this.#user !== user) {
      // The app signed out or switched users while the socket was down. The
      // rooms belong to the user who joined them: end them instead of
      // re-joining as someone else (no join, no resume secret, no old meta).
      this.#end(user === null ? 'signed-out' : 'user-changed', RoomErrorCode.LEFT);
      return;
    }
    this.#phase = 'ready';
    clearInterval(this.#ping);
    this.#ping = setInterval(() => this.fire({ type: 'ping', data: {} }), PING_MS);
    // Re-joins first, then whatever was queued while the connection was down.
    for (const room of [...this.rooms.values()]) room.onReconnected();
    for (const l of [...this.listeners]) l.onReconnected();
    const queue = this.#queue;
    this.#queue = [];
    for (const out of queue) this.#write(out);
  }

  /** Drops the current connection and reconnects with backoff, as after a network drop. */
  restart(): void {
    const ws = this.#ws;
    if (!ws) return;
    const gen = this.#gen;
    try {
      ws.close(4000, 'restart');
    } catch {
      // Already closing.
    }
    this.#onClose(gen, 4000, 'restart');
  }

  /** A join was answered on this connection: the next drop starts the backoff over. */
  joined(): void {
    this.#attempt = 0;
  }

  #onClose(gen: number, code: number, reason: string): void {
    if (gen !== this.#gen) return;
    this.#gen++;
    this.#ws = null;
    clearInterval(this.#ping);
    clearTimeout(this.#authTimer);
    const policy = code === CLOSE_POLICY;
    const why = this.#lastError || reason || 'policy';
    // Commands in flight: the engine may or may not have applied them.
    const ops = [...this.#ops.values()];
    this.#ops.clear();
    for (const op of ops) {
      clearTimeout(op.timer);
      op.reject(
        policy
          ? new ZarpaRoomError(CLOSE_POLICY, why, { room: op.room })
          : new ZarpaRoomError(RoomErrorCode.DISCONNECTED, `The room connection closed (${code}).`, { room: op.room }),
      );
    }
    if (this.#phase === 'closed') return;
    if (policy) {
      // The engine asks clients not to retry (credential ended, plan, flood, rooms off).
      this.#end(why, CLOSE_POLICY);
      return;
    }
    for (const room of [...this.rooms.values()]) room.onDisconnected();
    for (const l of [...this.listeners]) l.onDisconnected();
    if (this.#idle) return this.#dispose();
    this.#phase = 'waiting';
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.#phase === 'waiting') this.#open();
    }, backoffDelay(this.#attempt++));
  }

  /** Ends every room with `reason`; queued commands reject with `code` and the socket closes. */
  #end(reason: string, code: number): void {
    this.#phase = 'closed';
    const queue = this.#queue;
    this.#queue = [];
    for (const out of queue) out.op?.reject(new ZarpaRoomError(code, reason, { room: out.op.room }));
    for (const room of [...this.rooms.values()]) room.finish(reason);
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const l of listeners) l.finish(reason, code);
    this.#dispose();
  }

  /** Drops a room and its queued commands; the last room closes the socket. */
  release(roomId: string): void {
    this.rooms.delete(roomId);
    const mine = this.#queue.filter((o) => o.msg.data.room === roomId);
    if (mine.length) {
      this.#queue = this.#queue.filter((o) => o.msg.data.room !== roomId);
      for (const o of mine) o.op?.reject(leftError(roomId));
    }
    if (this.#idle) this.#dispose();
  }

  #dispose(): void {
    if (sockets.get(this.#key) === this) sockets.delete(this.#key);
    this.#phase = 'closed';
    clearTimeout(this.#retry);
    clearInterval(this.#ping);
    clearTimeout(this.#authTimer);
    const ws = this.#ws;
    this.#ws = null;
    this.#gen++;
    if (ws) {
      try {
        ws.close(CLOSE_NORMAL, 'left');
      } catch {
        // Already closed.
      }
    }
  }
}

// --------------------------------------------------------------------- room --

type JoinPhase = 'joining' | 'joined' | 'rejoining' | 'reconnecting' | 'left';

export class RoomImpl<M, S extends Record<string, unknown>> implements Room<M, S> {
  readonly id: string;
  #socket: RoomSocket;
  #phase: JoinPhase = 'joining';
  #members = new Map<string, RoomMember>();
  #version = 0;
  #data: Json = {};
  #selfId = '';
  #canSend = false;
  #stateRefused = false;
  #grace = 0;
  #meta: Record<string, unknown>;
  // The newest resume secret only; in memory, never exposed or stored.
  #resume: { memberId: string; secret: string } | null = null;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Map<string, Set<Listener>>();
  #status: RoomStatus = 'connected';
  // Single use: sent with the first join, then dropped (re-joins resume the seat).
  #ticket: string | undefined;
  #hooks: RoomHooks;

  constructor(socket: RoomSocket, id: string, meta: Record<string, unknown>, ticket?: string, hooks: RoomHooks = {}) {
    this.#socket = socket;
    this.id = id;
    this.#meta = meta;
    this.#ticket = ticket;
    this.#hooks = hooks;
  }

  /** Joined and connected: a frame written now reaches the room. */
  get live(): boolean {
    return this.#phase === 'joined' && this.#socket.ready;
  }

  /** Writes a room frame without waiting for an answer; false when it was dropped (not joined or connection down). */
  fire(type: string, data: Json): boolean {
    if (this.#phase !== 'joined') return false;
    return this.#socket.fire({ type, data: { ...data, room: this.id } });
  }

  get self(): RoomMember {
    return this.#members.get(this.#selfId) ?? { memberId: this.#selfId, userId: null, meta: this.#meta, joinedAt: '' };
  }

  get canSend(): boolean {
    return this.#canSend;
  }

  get canWriteState(): boolean {
    return this.#canSend && !this.#stateRefused;
  }

  get graceSeconds(): number {
    return this.#grace;
  }

  get status(): RoomStatus {
    return this.#status;
  }

  members(): RoomMember[] {
    return [...this.#members.values()];
  }

  state(): RoomStateSnapshot<S> {
    return { version: this.#version, data: copyData(this.#data) as S };
  }

  // JSON.stringify(room) shows the public view only (never the resume secret).
  toJSON(): Json {
    return { id: this.id, self: this.self, status: this.#status };
  }

  /** The first join; resolves once the engine answered. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      let done = false;
      const fail = (err: ZarpaRoomError) => {
        if (done) return;
        done = true;
        clearTimeout(op.timer);
        this.#phase = 'left';
        this.#socket.release(this.id);
        reject(err);
      };
      const op: Op = {
        room: this.id,
        resolve: (d) => {
          if (done) return this.#abandon();
          done = true;
          this.#applySnapshot(d, false);
          this.#phase = 'joined';
          this.#socket.joined();
          resolve();
        },
        reject: fail,
      };
      // The first join's timeout counts from the call, connecting included.
      op.timer = setTimeout(
        () => fail(new ZarpaRoomError(RoomErrorCode.TIMEOUT, 'The engine did not answer in time.', { room: this.id })),
        this.#socket.timeoutMs,
      );
      const data: Json = { room: this.id, meta: this.#meta };
      if (this.#ticket !== undefined) data.ticket = this.#ticket;
      this.#ticket = undefined;
      this.#socket.post({ msg: { type: 'join', data }, op });
    });
  }

  /** A join answered after this client gave up on it: leave at once so no member lingers. */
  #abandon(): void {
    this.#socket.fire({ type: 'leave', data: { room: this.id } });
  }

  // ----------------------------------------------------------- reconnect --

  onDisconnected(): void {
    if (this.#phase === 'joined' || this.#phase === 'rejoining') {
      const was = this.#phase;
      this.#phase = 'reconnecting';
      if (was === 'joined') this.#setStatus('reconnecting');
    }
  }

  onReconnected(): void {
    if (this.#phase === 'reconnecting' && this.#socket.ready) this.#rejoin(true);
  }

  #rejoin(withResume: boolean): void {
    this.#phase = 'rejoining';
    const data: Json = { room: this.id, meta: this.#meta };
    const resume = withResume ? this.#resume : null;
    if (resume) data.resume = { memberId: resume.memberId, secret: resume.secret };
    const op: Op = {
      room: this.id,
      resolve: (d) => {
        if (this.#phase === 'left') return this.#abandon();
        if (this.#phase !== 'rejoining') return;
        this.#applySnapshot(d, true);
        this.#phase = 'joined';
        this.#socket.joined();
        this.#setStatus('connected');
      },
      reject: (err) => {
        if (this.#phase !== 'rejoining') return;
        if (err.code === 4403 && resume) {
          // The secret is not good for this credential any more: join as a new member.
          this.#resume = null;
          return this.#rejoin(false);
        }
        // The connection dropped again: the socket reconnects and re-joins.
        if (err.code === RoomErrorCode.DISCONNECTED) return;
        if (err.code === 1013) {
          // The room's inbox was full and the join was not taken: try again shortly.
          this.#phase = 'reconnecting';
          this.#retry = setTimeout(() => this.onReconnected(), backoffDelay(0));
          return;
        }
        if (err.code === RoomErrorCode.TIMEOUT) {
          // A late answer could still make this connection a member: start over on a fresh one.
          return this.#socket.restart();
        }
        this.finish(err.message);
      },
    };
    this.#socket.writeNow({ msg: { type: 'join', data }, op });
  }

  #applySnapshot(d: Json, resync: boolean): void {
    const self = toMember(d.self);
    const st = isObj(d.state) ? d.state : {};
    const version = typeof st.version === 'number' ? st.version : 0;
    const data: Json = {};
    if (isObj(st.data)) for (const k of Object.keys(st.data)) put(data, k, st.data[k]);

    const before = this.#members;
    this.#members = new Map(toMembers(d.members).map((m) => [m.memberId, m]));
    if (self) {
      this.#selfId = self.memberId;
      if (!this.#members.has(self.memberId)) this.#members.set(self.memberId, self);
    }
    this.#canSend = d.canSend === true;
    // Forward-compatible: an engine that states it in the join answer wins.
    if (typeof d.canWriteState === 'boolean') this.#stateRefused = !d.canWriteState;
    this.#grace = typeof d.graceSeconds === 'number' ? d.graceSeconds : 0;
    // The secret rotates on every join and resume: keep only the newest.
    this.#resume = self && typeof d.resume === 'string' ? { memberId: self.memberId, secret: d.resume } : null;

    const oldData = this.#data;
    const oldVersion = this.#version;
    this.#version = version;
    this.#data = data;
    this.#hooks.snapshot?.(d, resync);
    if (!resync) return;

    // After a reconnect the snapshot replaces what this client had: tell listeners what changed.
    const change: RoomPresenceChange = { joins: [], leaves: [], updates: [] };
    for (const m of this.#members.values()) {
      const old = before.get(m.memberId);
      if (!old) change.joins.push(m);
      else if (JSON.stringify(old) !== JSON.stringify(m)) change.updates.push(m);
    }
    for (const m of before.values()) if (!this.#members.has(m.memberId)) change.leaves.push(m);
    if (change.joins.length || change.leaves.length || change.updates.length) {
      this.#emit('presence', this.members(), change);
    }
    const set: Json = {};
    for (const k of Object.keys(data)) {
      if (!Object.hasOwn(oldData, k) || JSON.stringify(oldData[k]) !== JSON.stringify(data[k])) put(set, k, data[k]);
    }
    const del = Object.keys(oldData).filter((k) => !Object.hasOwn(data, k));
    if (version !== oldVersion || Object.keys(set).length || del.length) {
      this.#emit('state', this.state(), { set: set as Partial<S>, delete: del, by: 'resync' });
    }
  }

  // -------------------------------------------------------------- frames --

  onFrame(type: string, d: Json): void {
    if (this.#phase !== 'joined') return;
    switch (type) {
      case 'presence': {
        const change: RoomPresenceChange = { joins: toMembers(d.joins), leaves: toMembers(d.leaves), updates: toMembers(d.updates) };
        for (const m of change.joins) this.#members.set(m.memberId, m);
        for (const m of change.updates) this.#members.set(m.memberId, m);
        for (const m of change.leaves) this.#members.delete(m.memberId);
        this.#emit('presence', this.members(), change);
        return;
      }
      case 'message': {
        const f = isObj(d.from) ? d.from : {};
        let from: RoomSender;
        if (f.server === true) from = { server: true };
        else {
          const id = typeof f.memberId === 'string' ? f.memberId : '';
          from = this.#members.get(id) ?? { memberId: id, userId: typeof f.userId === 'string' ? f.userId : null, meta: {}, joinedAt: '' };
        }
        this.#emit('message', d.data as M, from, typeof d.at === 'string' ? d.at : '');
        return;
      }
      case 'state': {
        const version = typeof d.version === 'number' ? d.version : -1;
        // Not newer than what this client holds (a snapshot already has it).
        if (version <= this.#version) return;
        const set: Json = {};
        if (isObj(d.set)) for (const k of Object.keys(d.set)) put(set, k, d.set[k]);
        const del = Array.isArray(d.delete) ? d.delete.filter((k): k is string => typeof k === 'string') : [];
        for (const k of Object.keys(set)) put(this.#data, k, set[k]);
        for (const k of del) delete this.#data[k];
        this.#version = version;
        this.#emit('state', this.state(), { set: set as Partial<S>, delete: del, by: typeof d.by === 'string' ? d.by : '' });
        return;
      }
      case 'left':
        // forbidden, full, closed, kicked, or resumed by another connection.
        this.finish(typeof d.reason === 'string' ? d.reason : 'left');
        return;
      default:
        this.#hooks.frame?.(type, d);
    }
  }

  onError(err: ZarpaRoomError, d: Json = {}): void {
    if (this.#hooks.error?.(err, d)) return;
    const notJoined = err.code === NOT_JOINED_CODE || (err.code === 4403 && err.message === NOT_JOINED_MESSAGE);
    if (notJoined && this.#phase === 'joined') {
      // The engine no longer has this connection in the room.
      return this.finish('evicted');
    }
    this.#emit('error', err);
  }

  // ------------------------------------------------------------ commands --

  #command(type: string, data: Json): Promise<Json> {
    if (this.#phase === 'left') return Promise.reject(leftError(this.id));
    return new Promise((resolve, reject) => {
      this.#socket.post({ msg: { type, data: { room: this.id, ...data } }, op: { room: this.id, resolve, reject } });
    });
  }

  async send(message: M, opts: RoomSendOptions = {}): Promise<void> {
    const data: Json = { data: message };
    if (opts.to !== undefined) data.to = opts.to;
    if (opts.echo) data.echo = true;
    if (!opts.volatile) {
      await this.#command('send', data);
      return;
    }
    if (this.#phase === 'left') throw leftError(this.id);
    data.volatile = true;
    // No ref, so no ack; dropped while the connection is down or re-joining.
    if (this.#phase === 'joined') this.#socket.fire({ type: 'send', data: { room: this.id, ...data } });
  }

  async track(meta: Record<string, unknown>): Promise<void> {
    await this.#command('track', { meta });
    this.#meta = meta;
    const self = this.#members.get(this.#selfId);
    if (self) {
      const updated = Object.freeze({ ...self, meta: Object.freeze({ ...meta }) });
      this.#members.set(self.memberId, updated);
      // The engine tells the others only; this client learns it from the ack.
      this.#emit('presence', this.members(), { joins: [], leaves: [], updates: [updated] });
    }
  }

  setState(patch: Partial<S>, opts: { ifVersion?: number } = {}): Promise<number> {
    return this.#state({ set: patch }, opts);
  }

  deleteState(keys: string[], opts: { ifVersion?: number } = {}): Promise<number> {
    return this.#state({ delete: keys }, opts);
  }

  async #state(change: Json, opts: { ifVersion?: number }): Promise<number> {
    if (opts.ifVersion !== undefined) change.ifVersion = opts.ifVersion;
    try {
      const d = await this.#command('state', change);
      return typeof d.version === 'number' ? d.version : this.#version;
    } catch (e) {
      if (
        e instanceof ZarpaRoomError &&
        (e.code === SERVER_ONLY_CODE || (e.code === 4403 && e.message === STATE_REFUSED_MESSAGE))
      )
        this.#stateRefused = true;
      throw e;
    }
  }

  async leave(): Promise<void> {
    if (this.#phase === 'left') return;
    // No ref: the engine handles frames in order, so nothing waits for an
    // ack (the socket may close right after this when it was the last room).
    // When it cannot be sent, the engine drops the member after its grace window.
    if (this.#phase === 'joined') this.#socket.fire({ type: 'leave', data: { room: this.id } });
    this.finish('left');
  }

  /** Ends the room for this client: pending commands reject and `status('left', reason)` fires. */
  finish(reason: string): void {
    if (this.#phase === 'left') return;
    this.#phase = 'left';
    this.#resume = null;
    this.#meta = {};
    clearTimeout(this.#retry);
    this.#socket.release(this.id);
    this.#setStatus('left', reason);
  }

  // -------------------------------------------------------------- events --

  on(event: string, cb: Listener): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(cb);
    return () => void set.delete(cb);
  }

  #setStatus(status: RoomStatus, reason?: string): void {
    this.#status = status;
    if (reason === undefined) this.#emit('status', status);
    else this.#emit('status', status, reason);
  }

  #emit(event: string, ...args: unknown[]): void {
    for (const cb of [...(this.#listeners.get(event) ?? [])]) {
      try {
        cb(...args);
      } catch (e) {
        report(e);
      }
    }
  }
}

// ---------------------------------------------------------------------- api --

/**
 * Joins `roomId` (a rule created with an API key must cover it). Resolves
 * once the engine answered with the members and the state. Rooms joined
 * through the same endpoint, project and credential share one socket.
 */
async function join<M = unknown, S extends Record<string, unknown> = Record<string, unknown>>(
  client: ClientLike,
  roomId: string,
  opts: RoomJoinOptions = {},
): Promise<Room<M, S>> {
  return joinRoom<M, S>(client, roomId, opts);
}

/** Options that pick (or open) a shared socket. */
export type SocketOptions = Pick<RoomJoinOptions, 'WebSocket' | 'timeoutMs' | 'maxQueue' | 'connection'>;

// A room ticket: `zrt_<payload>.<signature>`, both base64url.
const TICKET_RE = /^zrt_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TICKET_CHARS = 4096;

/** The shared socket for this client's endpoint, project and credential (created when missing). */
export function socketFor(client: ClientLike, opts: SocketOptions = {}, what = 'rooms.join'): RoomSocket {
  const Ctor = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
  if (!Ctor) {
    throw new ZarpaConfigError(`${what} needs a WebSocket and this runtime has none: pass { WebSocket } (for example from the "ws" package).`);
  }
  // Refuses plain http to a remote host: the session or JWT would travel in clear text.
  const endpoint = normalizeEndpoint(client.config.endpoint, 'endpoint');
  // Throws before any connection when the client carries a secret key where the publishable one belongs.
  const clientKey = clientKeyOf(client);
  const key = [endpoint, client.config.project, client.config.jwt ?? '', sessionOf(client), clientKey ?? '', opts.connection ?? ''].join('\n');
  let socket = sockets.get(key);
  if (!socket) {
    socket = new RoomSocket(
      key,
      client,
      endpoint,
      Ctor,
      { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxQueue: opts.maxQueue ?? DEFAULT_MAX_QUEUE },
      clientKey,
    );
    sockets.set(key, socket);
  }
  return socket;
}

/** `rooms.join` with the extension points the game client uses. Internal. */
export async function joinRoom<M = unknown, S extends Record<string, unknown> = Record<string, unknown>>(
  client: ClientLike,
  roomId: string,
  opts: RoomJoinOptions,
  hooks?: RoomHooks,
  what = 'rooms.join',
): Promise<RoomImpl<M, S>> {
  if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
    throw new ZarpaRoomError(1003, 'Invalid room: a valid room id is required.');
  }
  const meta = opts.meta ?? {};
  if (!isObj(meta)) throw new ZarpaRoomError(1003, 'Invalid meta: an object is required.', { room: roomId });
  const { ticket } = opts;
  // Fixed text: the ticket is a bearer credential and is never echoed.
  if (ticket !== undefined && (typeof ticket !== 'string' || ticket.length > MAX_TICKET_CHARS || !TICKET_RE.test(ticket))) {
    throw new ZarpaRoomError(1003, 'Invalid ticket.', { room: roomId });
  }
  const socket = socketFor(client, opts, what);
  if (socket.rooms.has(roomId)) throw new ZarpaRoomError(1003, 'Already in this room.', { room: roomId });
  const room = new RoomImpl<M, S>(socket, roomId, meta, ticket, hooks);
  socket.rooms.set(roomId, room);
  await room.start();
  return room;
}

/** Leaves every room on every socket (for example on sign-out); the sockets close. */
async function leaveAll(): Promise<void> {
  const all = [...sockets.values()].flatMap((s) => [...s.rooms.values()]);
  await Promise.all(all.map((r) => r.leave()));
}

export const rooms = Object.freeze({ join, leaveAll });
