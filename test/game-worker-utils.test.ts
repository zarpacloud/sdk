// AOI and validation helpers of "@zarpa/sdk/game", and the entry's import
// boundary (no keys, no Node APIs, no rooms socket or bundled SDKs).
import { describe, expect, test } from 'vitest';
import { aoi, clamp, inRange, isFiniteNumber, validate } from '../src/worker.js';
import { importGraph } from './import-graph.js';

describe('aoi', () => {
  const pts = [
    { id: 'a', x: 0, y: 0 },
    { id: 'b', x: 3, y: 4 },
    { id: 'c', x: 10, y: 0 },
    { id: 'nan', x: NaN, y: 0 },
  ];

  test('within_is_inclusive_and_skips_bad_points', () => {
    expect(aoi.within(pts, 0, 0, 5).map((p) => p.id)).toEqual(['a', 'b']);
    expect(aoi.within(pts, 0, 0, -1)).toEqual([]);
    expect(aoi.within(pts, NaN, 0, 5)).toEqual([]);
  });

  test('nearest_with_max_distance_and_filter', () => {
    expect(aoi.nearest(pts, 9, 0)?.id).toBe('c');
    expect(aoi.nearest(pts, 9, 0, { filter: (p) => p.id !== 'c' })?.id).toBe('b');
    expect(aoi.nearest(pts, 100, 100, { maxDistance: 5 })).toBeUndefined();
    expect(aoi.distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
  });

  test('points_reads_public_positions', () => {
    const es = new Map([
      ['p', { public: { x: 1, y: 2 } }],
      ['board', { public: { turn: 'A' } }],
    ]);
    expect(aoi.points(es)).toEqual([{ id: 'p', x: 1, y: 2, entity: { public: { x: 1, y: 2 } } }]);
  });
});

describe('validate', () => {
  test('speed_with_the_engine_tolerance', () => {
    expect(validate.speed({ x: 0, y: 0 }, { x: 10, y: 0 }, 1000, 8)).toBe(true); // 8 * 1.25 = 10
    expect(validate.speed({ x: 0, y: 0 }, { x: 10.1, y: 0 }, 1000, 8)).toBe(false);
    expect(validate.speed({ x: 0, y: 0 }, { x: 1, y: 0 }, 0, 8)).toBe(false);
    expect(validate.speed({ x: 0, y: 0 }, { x: NaN, y: 0 }, 1000, 8)).toBe(false);
  });

  test('cooldown_per_key', () => {
    const cd = validate.cooldown(500);
    expect(cd.try('A:dash', 1000)).toBe(true);
    expect(cd.try('A:dash', 1400)).toBe(false);
    expect(cd.left('A:dash', 1400)).toBe(100);
    expect(cd.try('B:dash', 1400)).toBe(true);
    expect(cd.try('A:dash', 1500)).toBe(true);
    cd.reset();
    expect(cd.try('A:dash', 1501)).toBe(true);
  });

  test('clamp_inRange_isFiniteNumber_clampStep', () => {
    expect([clamp(5, 0, 3), clamp(-1, 0, 3), clamp('x', 0, 3), clamp(NaN, 0, 3)]).toEqual([3, 0, 0, 0]);
    expect([inRange(2, 0, 3), inRange(4, 0, 3), inRange(Infinity, 0, Infinity)]).toEqual([true, false, false]);
    expect([isFiniteNumber(1), isFiniteNumber('1'), isFiniteNumber(-Infinity)]).toEqual([true, false, false]);
    expect(validate.clampStep({ x: 0, y: 0 }, { x: 6, y: 8 }, 5)).toEqual({ x: 3, y: 4 });
    expect(validate.clampStep({ x: 0, y: 0 }, { x: 1, y: 1 }, 5)).toEqual({ x: 1, y: 1 });
  });
});

describe('entry boundary', () => {
  test('the game entry reaches no keys, Node APIs, sockets or bundled SDKs', () => {
    const { files, imports } = importGraph('worker.ts');
    for (const { file, spec } of imports) {
      expect(spec, `${file} imports ${spec}`).toMatch(/^\.\.?\//);
      expect(spec, `${file} imports ${spec}`).not.toMatch(/server|rooms|config|client-key|engine-call/);
    }
    expect([...files].sort()).toEqual(
      ['errors.ts', 'worker.ts', 'worker/aoi.ts', 'worker/context.ts', 'worker/define.ts', 'worker/errors.ts', 'worker/schema.ts', 'worker/validate.ts'].sort(),
    );
  });
});
