// defineGame: turns a game definition into the handler object the room
// worker bootstrap (runner worker.mjs) imports as the module's default
// export:
//   { onCreate(room, {tickHz}), onJoin(room, {member, userId, meta, ticket}),
//     onLeave(room, {member, reason}), onInput(room, {member, seq, data}),
//     onTick(room, {n, dtMs}), onDispose(room) }
// The bootstrap calls them one at a time per worker, awaits each, and sends
// the entity changes of one call as one frame. Everything that arrives here
// is checked before game code sees it: inputs against the schema, members
// against the room's players. A malformed frame is dropped, never thrown.
import { GameDefinitionError } from './errors.js';
import { RoomContext, type GameContext, type Player, type WorkerRoom } from './context.js';
import { checkInput, compileInputs, type InputOf, type InputsSpec } from './schema.js';

type Json = Record<string, unknown>;
type Awaitable = void | Promise<void>;

export interface TickInfo {
  /** Tick number (from 1). */
  n: number;
  /** Milliseconds since the previous tick. */
  dtMs: number;
  /** Seconds since the previous tick. */
  dt: number;
}

type InputHandler<S, I> = (ctx: GameContext<S>, input: I, player: Player, seq: number) => Awaitable;

export interface GameDefinition<IS extends InputsSpec, S> {
  /** The inputs members may send; becomes the rule's `inputSchema`. */
  inputs: IS;
  /** Creates the room's server-only state. */
  setup?: (info: { roomId: string; tickHz: number }) => S;
  onCreate?: (ctx: GameContext<S>) => Awaitable;
  onJoin?: (ctx: GameContext<S>, player: Player) => Awaitable;
  onLeave?: (ctx: GameContext<S>, player: Player, reason: string) => Awaitable;
  /** One function for every input, or one per input kind. */
  onInput?: InputHandler<S, InputOf<IS>> | { [K in keyof IS & string]?: InputHandler<S, Extract<InputOf<IS>, { t: K }>> };
  onTick?: (ctx: GameContext<S>, tick: TickInfo) => Awaitable;
  onDispose?: (ctx: GameContext<S>) => Awaitable;
  /**
   * A handler threw. Without it the error goes to the bootstrap, which logs
   * the handler's name only (messages may hold player data).
   */
  onError?: (error: unknown, info: { handler: string; roomId: string }) => void;
}

/** The module the bootstrap loads, plus the schema for the room rule. */
export interface GameModule<IS extends InputsSpec = InputsSpec> {
  /** The rule's `inputSchema` (the engine's JSON format). */
  readonly inputSchema: Readonly<Json>;
  /** Type-only marker of the accepted inputs: `typeof game.Input` (undefined at runtime). */
  readonly Input?: InputOf<IS>;
  onCreate(room: WorkerRoom, arg?: { tickHz?: number }): Promise<void>;
  onJoin(room: WorkerRoom, arg: { member: string; userId?: string | null; meta?: Json; ticket?: Json | null }): Promise<void>;
  onLeave(room: WorkerRoom, arg: { member: string; reason?: string }): Promise<void>;
  onInput(room: WorkerRoom, arg: { member: string; seq: number; data: unknown }): Promise<void>;
  onTick(room: WorkerRoom, arg: { n: number; dtMs: number }): Promise<void>;
  onDispose(room: WorkerRoom): Promise<void>;
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRoom = (r: unknown): r is WorkerRoom => isObj(r) && typeof r.id === 'string' && typeof r.set === 'function';
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Defines a game for the room worker. Export the result as the module's default. */
export function defineGame<const IS extends InputsSpec, S = Record<string, never>>(def: GameDefinition<IS, S>): GameModule<IS> {
  if (!isObj(def)) throw new GameDefinitionError('defineGame needs a definition object.');
  const schema = Object.freeze(compileInputs(def.inputs));
  const byKind = isObj(def.onInput) ? (def.onInput as Record<string, InputHandler<S, Json> | undefined>) : null;
  if (byKind) {
    for (const k of Object.keys(byKind)) {
      if (!Object.hasOwn(schema, k)) throw new GameDefinitionError(`onInput.${k} handles an input kind that is not in inputs.`);
    }
  }
  const rooms = new Map<string, RoomContext<S>>();

  function create(room: WorkerRoom, tickHz: number): RoomContext<S> {
    const state = def.setup ? def.setup({ roomId: room.id, tickHz }) : ({} as S);
    const ctx = new RoomContext<S>(room, tickHz, state);
    rooms.set(room.id, ctx);
    return ctx;
  }

  function ctxOf(room: WorkerRoom): RoomContext<S> {
    const ctx = rooms.get(room.id) ?? create(room, 0);
    ctx.room = room;
    return ctx;
  }

  /** Runs one game handler; its entity changes are handed over even when it throws. */
  async function run(name: string, ctx: RoomContext<S>, fn: () => Awaitable): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (!def.onError) throw e;
      try {
        def.onError(e, { handler: name, roomId: ctx.roomId });
      } catch {
        // The error hook's own bug must not hide the handler's changes.
      }
    } finally {
      ctx.flush();
    }
  }

  const mod: GameModule<IS> = {
    inputSchema: schema,
    async onCreate(room, arg) {
      if (!isRoom(room)) return;
      // A (re)created room starts over: after a worker restart the engine sends create and joins again.
      const ctx = create(room, num(arg?.tickHz));
      await run('onCreate', ctx, () => def.onCreate?.(ctx));
    },
    async onJoin(room, arg) {
      if (!isRoom(room) || !isObj(arg) || typeof arg.member !== 'string') return;
      const ctx = ctxOf(room);
      const player: Player = Object.freeze({
        memberId: arg.member,
        userId: typeof arg.userId === 'string' ? arg.userId : null,
        meta: Object.freeze(isObj(arg.meta) ? { ...arg.meta } : {}),
        ticket: isObj(arg.ticket) ? Object.freeze({ ...arg.ticket }) : null,
      });
      ctx.players.set(player.memberId, player);
      await run('onJoin', ctx, () => def.onJoin?.(ctx, player));
    },
    async onLeave(room, arg) {
      if (!isRoom(room) || !isObj(arg) || typeof arg.member !== 'string') return;
      const ctx = ctxOf(room);
      const player = ctx.players.get(arg.member);
      if (!player) return;
      try {
        await run('onLeave', ctx, () => def.onLeave?.(ctx, player, typeof arg.reason === 'string' ? arg.reason : 'left'));
      } finally {
        ctx.players.delete(arg.member);
      }
    },
    async onInput(room, arg) {
      if (!isRoom(room) || !isObj(arg) || typeof arg.member !== 'string') return;
      const ctx = rooms.get(room.id);
      const player = ctx?.players.get(arg.member);
      const input = checkInput(schema, arg.data);
      if (!ctx || !player || !input) return;
      const seq = num(arg.seq);
      // Own keys only: a kind named like an Object.prototype method must not reach it.
      const kind = input.t as string;
      const handler = byKind ? (Object.hasOwn(byKind, kind) ? byKind[kind] : undefined) : (def.onInput as InputHandler<S, Json> | undefined);
      if (typeof handler !== 'function') return;
      ctx.room = room;
      await run('onInput', ctx, () => handler(ctx, input, player, seq));
    },
    async onTick(room, arg) {
      if (!isRoom(room)) return;
      const ctx = ctxOf(room);
      const n = num(arg?.n);
      const dtMs = num(arg?.dtMs);
      ctx.tick = n;
      await run('onTick', ctx, () => def.onTick?.(ctx, { n, dtMs, dt: dtMs / 1000 }));
    },
    async onDispose(room) {
      if (!isRoom(room)) return;
      const ctx = rooms.get(room.id);
      if (!ctx) return;
      try {
        await run('onDispose', ctx, () => def.onDispose?.(ctx));
      } finally {
        rooms.delete(room.id);
      }
    },
  };
  return Object.freeze(mod);
}
