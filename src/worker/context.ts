// The per-room `ctx` a game's handlers get: the room's players, a
// server-only `state`, entity writes and room actions over the bootstrap's
// `room` object (runner worker.mjs). Entity changes are collected during a
// handler and handed to the bootstrap at its end, one `set` per entity, in
// the order the engine applies them (deletes, then sets; `unset` before
// fields). The bootstrap sends them as one `mutate` frame and the engine
// applies it whole or not at all: arguments it would refuse throw a
// GameError here, at the call site.
import { GameError } from './errors.js';

type Json = Record<string, unknown>;

/** The bootstrap's room object (runner worker.mjs; `score`/`lobby` arrive with engine 1B). */
export interface WorkerRoom {
  readonly id: string;
  set(entityId: string, patch: Json): void;
  delete(entityId: string): void;
  send(data: unknown, opts?: { to?: string }): void;
  kick(memberId: string): void;
  close(): void;
  score?(board: string, userId: string, score: number, metadata?: Json): void;
  lobby?(listing: { meta?: Json; open?: boolean }): void;
}

export interface Player {
  /** `m_` + 16 hex: what `owner` takes and what the client sees as `$owner`. */
  readonly memberId: string;
  /** The signed-in user, null for a guest. */
  readonly userId: string | null;
  /** Presence metadata the client chose: untrusted, never decide anything with it. */
  readonly meta: Readonly<Json>;
  /** The room ticket's grant (team, seat, rating…), decided by your server or the matchmaker: trusted. Null without a ticket. */
  readonly ticket: Readonly<Json> | null;
}

/** A change to one entity (created when absent). */
export interface EntityPatch {
  /** Fields every member that sees the entity receives. Numeric `x`/`y` place it on the map (AOI). */
  public?: Json;
  /** Fields only the owner receives (a hand of cards, own health, inventory). */
  private?: Json;
  /** The owning member, or null for none. */
  owner?: string | null;
  /** This entity is its owner's viewpoint for the area of interest. */
  observer?: boolean;
  /** Field names to remove (public or private). */
  unset?: string[];
}

/** The worker's own copy of an entity, as its handlers wrote it. */
export interface EntityRecord {
  readonly id: string;
  readonly owner: string | null;
  readonly observer: boolean;
  readonly public: Readonly<Json>;
  readonly private: Readonly<Json>;
}

export interface EntityHandle {
  readonly id: string;
  set(patch: EntityPatch): EntityHandle;
  delete(): void;
  get(): EntityRecord | undefined;
}

export interface GameContext<S> {
  readonly roomId: string;
  /** Server-only state of this room (from `setup`); never sent to anyone. */
  readonly state: S;
  readonly players: ReadonlyMap<string, Player>;
  readonly tickHz: number;
  /** The last tick number. */
  readonly tick: number;
  /** Entities as this worker wrote them. */
  readonly entities: ReadonlyMap<string, EntityRecord>;
  entity(id: string): EntityHandle;
  /** A message to every member, or to `to` only; clients get it `from: {server: true}`. */
  send(data: unknown, opts?: { to?: string }): void;
  kick(memberId: string): void;
  close(): void;
  /** Publishes the lobby listing (≤ 1 KiB meta). False on a runner without lobby support. */
  lobby(listing: { meta?: Json; open?: boolean }): boolean;
  /** Writes a leaderboard score (≤ 1 KiB metadata). False on a runner without leaderboard support. */
  score(board: string, userId: string, score: number, metadata?: Json): boolean;
}

// Engine limits (authority/world.rs, aoi.rs, wire.rs, zarpa-core id).
const ENTITY_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const MEMBER_ID = /^m_[0-9a-f]{16}$/;
const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
const MAX_COORD = 1e9;
const MAX_SMALL_JSON = 1024;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const put = (o: Json, k: string, v: unknown) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

function fields(what: string, v: unknown): Json {
  if (!isObj(v)) throw new GameError(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (k.startsWith('$')) throw new GameError('Field names may not start with $.');
  return v;
}

function small(what: string, v: unknown): Json {
  if (!isObj(v) || JSON.stringify(v).length > MAX_SMALL_JSON) throw new GameError(`${what} must be an object of at most 1 KiB.`);
  return v;
}

export class RoomContext<S> implements GameContext<S> {
  readonly players = new Map<string, Player>();
  readonly entities = new Map<string, EntityRecord>();
  tick = 0;
  // Changes of the running handler, handed to the bootstrap by flush().
  #pending = new Map<string, Json>();
  #deleted = new Set<string>();

  constructor(
    public room: WorkerRoom,
    readonly tickHz: number,
    readonly state: S,
  ) {}

  get roomId(): string {
    return this.room.id;
  }

  entity(id: string): EntityHandle {
    if (typeof id !== 'string' || !ENTITY_ID.test(id) || id.startsWith('$')) {
      throw new GameError('Entity ids are 1-64 characters: letters, digits, _ . : - (not starting with $).');
    }
    const handle: EntityHandle = {
      id,
      set: (patch) => {
        this.#set(id, patch);
        return handle;
      },
      delete: () => {
        this.entities.delete(id);
        this.#pending.delete(id);
        this.#deleted.add(id);
      },
      get: () => this.entities.get(id),
    };
    return handle;
  }

  #set(id: string, patch: EntityPatch): void {
    if (!isObj(patch)) throw new GameError('An entity patch must be an object.');
    const out: Json = {};
    const prev = this.entities.get(id);
    const pub: Json = { ...prev?.public };
    const priv: Json = { ...prev?.private };
    let owner = prev?.owner ?? null;
    let observer = prev?.observer ?? false;
    if (patch.owner !== undefined) {
      if (patch.owner !== null && (typeof patch.owner !== 'string' || !MEMBER_ID.test(patch.owner))) throw new GameError('owner must be a member id or null.');
      owner = patch.owner;
      out.owner = owner;
    }
    if (patch.observer !== undefined) {
      observer = patch.observer === true;
      out.observer = observer;
    }
    if (patch.unset !== undefined) {
      if (!Array.isArray(patch.unset) || !patch.unset.every((k) => typeof k === 'string')) throw new GameError('unset must list field names.');
      for (const k of patch.unset) {
        delete pub[k];
        delete priv[k];
      }
      out.unset = [...patch.unset];
    }
    for (const [key, target] of [['public', pub], ['private', priv]] as const) {
      const v = patch[key];
      if (v === undefined) continue;
      const f = fields(key, v);
      for (const k of Object.keys(f)) put(target, k, f[k]);
      out[key] = { ...f };
    }
    if (pub.x !== undefined || pub.y !== undefined) {
      for (const c of [pub.x, pub.y]) {
        if (c !== undefined && (typeof c !== 'number' || !Number.isFinite(c) || Math.abs(c) > MAX_COORD)) {
          throw new GameError('x and y must be finite numbers within ±1e9.');
        }
      }
    }
    this.entities.set(id, Object.freeze({ id, owner, observer, public: Object.freeze(pub), private: Object.freeze(priv) }));
    this.#queue(id, out);
  }

  /** Merges one change into the entity's pending patch: later calls win, an `unset` drops earlier values. */
  #queue(id: string, change: Json): void {
    const acc = this.#pending.get(id) ?? {};
    if (Object.hasOwn(change, 'owner')) acc.owner = change.owner;
    if (Object.hasOwn(change, 'observer')) acc.observer = change.observer;
    if (Array.isArray(change.unset)) {
      acc.unset = [...((acc.unset as string[] | undefined) ?? []), ...change.unset];
      for (const k of change.unset as string[]) {
        if (isObj(acc.public)) delete acc.public[k];
        if (isObj(acc.private)) delete acc.private[k];
      }
    }
    for (const key of ['public', 'private'] as const) {
      if (isObj(change[key])) acc[key] = { ...(acc[key] as Json | undefined), ...change[key] };
    }
    this.#pending.set(id, acc);
  }

  /** Hands the running handler's entity changes to the bootstrap (it batches them into one mutate). */
  flush(): void {
    for (const id of this.#deleted) this.room.delete(id);
    for (const [id, patch] of this.#pending) this.room.set(id, patch);
    this.#deleted.clear();
    this.#pending.clear();
  }

  send(data: unknown, opts: { to?: string } = {}): void {
    if (opts.to !== undefined) {
      if (typeof opts.to !== 'string' || !MEMBER_ID.test(opts.to)) throw new GameError('to must be a member id.');
      this.room.send(data, { to: opts.to });
    } else {
      this.room.send(data);
    }
  }

  kick(memberId: string): void {
    if (typeof memberId !== 'string' || !MEMBER_ID.test(memberId)) throw new GameError('kick needs a member id.');
    this.room.kick(memberId);
  }

  close(): void {
    this.room.close();
  }

  lobby(listing: { meta?: Json; open?: boolean }): boolean {
    if (typeof this.room.lobby !== 'function') return false;
    const out: { meta?: Json; open?: boolean } = {};
    if (listing?.meta !== undefined) out.meta = small('Lobby meta', listing.meta);
    if (listing?.open !== undefined) out.open = listing.open === true;
    this.room.lobby(out);
    return true;
  }

  score(board: string, userId: string, score: number, metadata?: Json): boolean {
    if (typeof this.room.score !== 'function') return false;
    if (typeof board !== 'string' || !BOARD_ID.test(board)) throw new GameError('board must be a leaderboard id.');
    if (typeof userId !== 'string' || userId.length === 0 || userId.length > 36) throw new GameError('userId must be a user id.');
    if (typeof score !== 'number' || !Number.isFinite(score)) throw new GameError('score must be a finite number.');
    if (metadata === undefined) this.room.score(board, userId, score);
    else this.room.score(board, userId, score, small('Score metadata', metadata));
    return true;
  }
}
