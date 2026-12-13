// The client's copy of an authoritative room's world: what the engine sent
// in `world {room, tick, ack, set, del}` frames, merged. Pure functions, so
// the match and the tests share them.
//
// Engine semantics (zarpa-realtime authority/world.rs, `View::diff`):
// - `set` holds the changed fields per visible entity; a field whose value
//   is `null` was removed (so `null` is never a field value here);
// - `del` lists entities that left this member's view or were deleted;
// - an entity with an owner carries `$owner` (its member id);
// - after a join or a resume the engine resets the member's view, so the
//   next frame is the full visible state: the caller replaces, not merges.

/** One entity's visible fields (public ones, plus private ones when this member owns it). */
export type EntityFields = Readonly<Record<string, unknown>>;

/** A decoded `world` frame. */
export interface WorldFrame {
  room: string;
  /** The room's tick when the frame was built. */
  tick: number;
  /** The last input `seq` the engine accepted from this member (0 = none yet). */
  ack: number;
  /** Changed fields per entity id (`null` = field removed). */
  set: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Entity ids that left the view or were deleted. */
  del: readonly string[];
}

/** What one frame changed. */
export interface WorldChange {
  /** True when the frame replaced the whole world (first frame after a join or a resume). */
  full: boolean;
  /** Ids created or changed. */
  set: string[];
  /** Ids removed. */
  del: string[];
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Stores `key` as an own data property (a plain assignment of `__proto__` would change the prototype). */
export function put(target: Json, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Decodes a `world` frame's data; null when it is not one. */
export function parseWorld(d: Json): WorldFrame | null {
  if (typeof d.room !== 'string' || !isObj(d.set)) return null;
  const tick = typeof d.tick === 'number' && Number.isFinite(d.tick) ? d.tick : 0;
  const ack = typeof d.ack === 'number' && Number.isFinite(d.ack) ? d.ack : 0;
  const set: Record<string, Record<string, unknown>> = {};
  for (const id of Object.keys(d.set)) {
    const fields = d.set[id];
    if (isObj(fields)) put(set, id, fields);
  }
  const del = Array.isArray(d.del) ? d.del.filter((id): id is string => typeof id === 'string') : [];
  return { room: d.room, tick, ack, set, del };
}

/**
 * Applies `frame` to `entities` in place. With `full`, the world is cleared
 * first. Changed entities get a new frozen object (unchanged ones keep
 * theirs, so renderers can compare by reference).
 */
export function applyWorld(entities: Map<string, EntityFields>, frame: WorldFrame, full: boolean): WorldChange {
  const change: WorldChange = { full, set: [], del: [] };
  if (full) {
    for (const id of entities.keys()) if (!Object.hasOwn(frame.set, id)) change.del.push(id);
    entities.clear();
  }
  for (const id of frame.del) {
    if (entities.delete(id) && !full) change.del.push(id);
  }
  for (const id of Object.keys(frame.set)) {
    const next: Json = {};
    const prev = entities.get(id);
    if (prev) for (const k of Object.keys(prev)) put(next, k, prev[k]);
    const fields = frame.set[id]!;
    for (const k of Object.keys(fields)) {
      if (fields[k] === null) delete next[k];
      else put(next, k, fields[k]);
    }
    entities.set(id, Object.freeze(next));
    change.set.push(id);
  }
  return change;
}

/** One input this client sent that the engine has not acknowledged yet. */
export interface PendingInput<I> {
  readonly seq: number;
  readonly data: I;
}

/**
 * Client prediction: applies one pending input to a draft of the world.
 * Mutate `entities` (set, replace or delete entries; entries are plain
 * copies, but replace nested objects instead of changing them). Never sent
 * anywhere: the engine only ever receives the input itself.
 */
export type PredictFn<I> = (entities: Map<string, Record<string, unknown>>, input: I, selfMemberId: string) => void;

/**
 * The authoritative world with `pending` re-applied through `predict`, in
 * `seq` order. A throwing `predict` is reported and the authoritative world
 * is returned unchanged.
 */
export function predictWorld<I>(
  entities: ReadonlyMap<string, EntityFields>,
  pending: readonly PendingInput<I>[],
  predict: PredictFn<I>,
  self: string,
  report: (e: unknown) => void,
): ReadonlyMap<string, EntityFields> {
  if (pending.length === 0) return entities;
  const draft = new Map<string, Record<string, unknown>>();
  for (const [id, e] of entities) {
    const copy: Json = {};
    for (const k of Object.keys(e)) put(copy, k, e[k]);
    draft.set(id, copy);
  }
  try {
    for (const p of pending) predict(draft, p.data, self);
  } catch (e) {
    report(e);
    return entities;
  }
  for (const [id, e] of draft) draft.set(id, Object.freeze(e));
  return draft;
}
