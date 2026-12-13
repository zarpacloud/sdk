// Public types of the game client's matches.
import type { ZarpaRoomError } from '../errors.js';
import type { RoomMember, RoomSender, RoomStatus, WebSocketCtor } from '../rooms.js';
import type { EntityFields, PendingInput, PredictFn, WorldChange, WorldFrame } from './world.js';

/** An input: `t` names its kind in the rule's `inputSchema`; the other keys are its fields. */
export interface InputData {
  t: string;
  [field: string]: unknown;
}

export interface MatchJoinOptions<I extends InputData = InputData> {
  /** A room ticket (`zrt_…`) from `game.queue` or your server. Used once, on the first join. */
  ticket?: string;
  /** Presence metadata (≤ 1 KiB). Visible to the other members and to the game as untrusted input. */
  meta?: Record<string, unknown>;
  /** Client prediction: re-applies inputs the engine has not acknowledged yet, for `predicted()`. */
  predict?: PredictFn<I>;
  /** WebSocket constructor where there is no global one (Node before 22). */
  WebSocket?: WebSocketCtor;
  /** How long the join waits for its answer, in ms (default 10 000). */
  timeoutMs?: number;
  /** A name for a separate socket (several bots in one process). */
  connection?: string;
  /** Unacknowledged inputs kept for prediction (default 256); the oldest go first. */
  maxPending?: number;
}

/** An input the engine refused: it never reached the game. */
export interface InputRejection {
  seq: number;
  /** 4422: schema, sequence, cooldown or speed check; 4429: rate limit; 1013: the game is not available. */
  code: number;
  message: string;
}

export interface Match<I extends InputData = InputData, M = unknown> {
  readonly id: string;
  /** This client's member (`memberId` is what `$owner` holds on the entities it owns). */
  readonly self: RoomMember;
  /** The visible world, merged from the engine's deltas. Entities are frozen; a changed one is a new object. */
  readonly entities: ReadonlyMap<string, EntityFields>;
  /** The room's tick of the last world frame. */
  readonly tick: number;
  /** The last input `seq` the engine accepted from this member. */
  readonly ack: number;
  /** The game worker is slow or gone: the world is frozen until `resumed`. */
  readonly paused: boolean;
  readonly tickHz: number;
  readonly sendHz: number;
  readonly status: RoomStatus;
  /** The rule's `update` passes: inputs are allowed. */
  readonly canSend: boolean;
  members(): RoomMember[];
  /**
   * Sends an intent; returns its `seq`, or null when it was dropped because
   * the connection is down (inputs are never queued: they would be stale).
   */
  input(data: I): number | null;
  /** Inputs sent and not acknowledged yet, oldest first. */
  pending(): readonly PendingInput<I>[];
  /** `entities` with `pending()` re-applied through `predict` (the same map without a `predict` option). */
  predicted(): ReadonlyMap<string, EntityFields>;
  on(event: 'world', cb: (frame: WorldFrame, change: WorldChange) => void): () => void;
  on(event: 'change', cb: (entities: ReadonlyMap<string, EntityFields>, change: WorldChange) => void): () => void;
  on(event: 'message', cb: (data: M, from: RoomSender) => void): () => void;
  on(event: 'paused' | 'resumed', cb: () => void): () => void;
  on(event: 'rejected', cb: (rejection: InputRejection) => void): () => void;
  /** The match ended for this client: `left`, `kicked`, `closed`, `forbidden`, `full`, `resumed`, or a join refusal after a reconnect. */
  on(event: 'left', cb: (reason: string) => void): () => void;
  on(event: 'status', cb: (status: RoomStatus, reason?: string) => void): () => void;
  on(event: 'presence', cb: (members: RoomMember[]) => void): () => void;
  on(event: 'error', cb: (error: ZarpaRoomError) => void): () => void;
  leave(): Promise<void>;
}
