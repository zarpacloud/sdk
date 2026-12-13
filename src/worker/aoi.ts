// Area-of-interest helpers for game code: who is near whom. The engine
// already filters what each member receives by its observer entity; these
// are for game rules (proximity chat, aggro, pick-ups). Points without
// finite coordinates are skipped, never thrown on.

export interface Point {
  x: number;
  y: number;
}

const finite = (p: unknown): p is Point =>
  typeof p === 'object' && p !== null && Number.isFinite((p as Point).x) && Number.isFinite((p as Point).y);

/** Euclidean distance between two points (Infinity when either has no finite position). */
export function distance(a: Point, b: Point): number {
  if (!finite(a) || !finite(b)) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The points within `r` of `(x, y)` (inclusive), in input order. */
export function within<T extends Point>(points: Iterable<T>, x: number, y: number, r: number): T[] {
  const out: T[] = [];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(r >= 0)) return out;
  const r2 = r * r;
  for (const p of points) {
    if (!finite(p)) continue;
    const dx = p.x - x;
    const dy = p.y - y;
    if (dx * dx + dy * dy <= r2) out.push(p);
  }
  return out;
}

/** The point closest to `(x, y)`, optionally within `maxDistance` and passing `filter`. */
export function nearest<T extends Point>(
  points: Iterable<T>,
  x: number,
  y: number,
  opts: { maxDistance?: number; filter?: (p: T) => boolean } = {},
): T | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const max = opts.maxDistance ?? Infinity;
  const max2 = max * max;
  let best: T | undefined;
  let bestD = Infinity;
  for (const p of points) {
    if (!finite(p) || (opts.filter && !opts.filter(p))) continue;
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    // The first of equally close points wins.
    if (d <= max2 && d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

/** Positioned entities as points: `{ id, x, y, entity }` for each entity whose public x/y are numbers. */
export function points<E extends { public: Readonly<Record<string, unknown>> }>(
  entities: ReadonlyMap<string, E>,
): { id: string; x: number; y: number; entity: E }[] {
  const out: { id: string; x: number; y: number; entity: E }[] = [];
  for (const [id, e] of entities) {
    const { x, y } = e.public;
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) out.push({ id, x, y, entity: e });
  }
  return out;
}

export const aoi = Object.freeze({ distance, within, nearest, points });
