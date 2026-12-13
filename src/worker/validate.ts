// Validation helpers for game code. The engine already enforces the input
// schema, cooldowns and `move.maxSpeed`; these cover rules it cannot know
// (speed per class, per-ability cooldowns, aim ranges). None of them throw.
import type { Point } from './aoi.js';

/** True for a number that is not NaN or ±Infinity. */
export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** `v` limited to `[min, max]`; `min` for anything that is not a finite number. */
export function clamp(v: unknown, min: number, max: number): number {
  if (!isFiniteNumber(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/** True when `v` is a finite number within `[min, max]`. */
export function inRange(v: unknown, min: number, max: number): v is number {
  return isFiniteNumber(v) && v >= min && v <= max;
}

/**
 * True when moving from `from` to `to` in `dtMs` stays within
 * `maxPerSecond` (times `tolerance`, default 1.25 like the engine, for
 * jitter). A zero or negative `dtMs` allows no movement.
 */
function speed(from: Point, to: Point, dtMs: number, maxPerSecond: number, tolerance = 1.25): boolean {
  if (![from?.x, from?.y, to?.x, to?.y, dtMs, maxPerSecond, tolerance].every(isFiniteNumber)) return false;
  const d = Math.hypot(to.x - from.x, to.y - from.y);
  if (dtMs <= 0) return d === 0;
  return d <= maxPerSecond * (dtMs / 1000) * tolerance;
}

/** `to`, pulled back toward `from` so the step is at most `maxDistance` long. */
function clampStep(from: Point, to: Point, maxDistance: number): Point {
  if (![from?.x, from?.y, to?.x, to?.y].every(isFiniteNumber) || !(maxDistance >= 0)) return { x: from?.x ?? 0, y: from?.y ?? 0 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const d = Math.hypot(dx, dy);
  if (d <= maxDistance) return { x: to.x, y: to.y };
  const k = maxDistance / d;
  return { x: from.x + dx * k, y: from.y + dy * k };
}

export interface Cooldowns {
  /** True (and starts the cooldown) when `key` is ready at `now`; false while it is cooling down. */
  try(key: string, now: number): boolean;
  /** Milliseconds left for `key` at `now` (0 when ready). */
  left(key: string, now: number): number;
  reset(key?: string): void;
}

/** Per-key cooldowns of `ms` (keys like `${memberId}:dash`). Pass the time you trust: tick time or Date.now(). */
function cooldown(ms: number): Cooldowns {
  const last = new Map<string, number>();
  const wait = isFiniteNumber(ms) && ms > 0 ? ms : 0;
  const left = (key: string, now: number) => {
    const t = last.get(key);
    return t === undefined ? 0 : Math.max(0, t + wait - now);
  };
  return {
    try(key, now) {
      if (!isFiniteNumber(now) || left(key, now) > 0) return false;
      last.set(key, now);
      return true;
    },
    left,
    reset(key) {
      if (key === undefined) last.clear();
      else last.delete(key);
    },
  };
}

export const validate = Object.freeze({ speed, cooldown, clampStep, clamp, inRange, isFiniteNumber });
