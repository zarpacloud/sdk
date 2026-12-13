// Vector search (`POST /v1/zarpa/search`) against a loopback stand-in for the engine.
import { describe, expect, test } from 'vitest';
import { Client } from 'appwrite';
import { scoreOf, search, ZarpaConfigError, ZarpaUnavailableError } from '../src/index.js';
import { engine } from './mock-engine.js';

describe('search', () => {
  test('posts the vector and filters, maps $distance to hits', async () => {
    const e = await engine((s) =>
      s.url === '/v1/zarpa/search'
        ? [200, { total: 2, documents: [{ $id: 'a', title: 'A', $distance: 0.1 }, { $id: 'b', title: 'B', $distance: 0.5 }] }]
        : undefined,
    );
    try {
      const client = new Client().setEndpoint(e.endpoint).setProject('p1');
      const hits = await search<{ title: string }>(client, {
        databaseId: 'main',
        collectionId: 'chunks',
        vector: [0.1, 0.2, 0.3],
        metric: 'cosine',
        limit: 2,
        filters: ['{"method":"equal","attribute":"lang","values":["es"]}'],
      });
      expect(JSON.parse(e.seen[0]!.body)).toEqual({
        databaseId: 'main',
        collectionId: 'chunks',
        vector: [0.1, 0.2, 0.3],
        metric: 'cosine',
        limit: 2,
        queries: ['{"method":"equal","attribute":"lang","values":["es"]}'],
      });
      expect(e.seen[0]!.headers['x-appwrite-project']).toBe('p1');
      expect(hits.map((h) => [h.document.$id, h.document.title, h.distance])).toEqual([
        ['a', 'A', 0.1],
        ['b', 'B', 0.5],
      ]);
      expect(hits[0]!.score).toBeCloseTo(0.9);
      expect('$distance' in hits[0]!.document).toBe(false);
    } finally {
      await e.close();
    }
  });

  test('scores with the metric the engine used when none was asked', async () => {
    const e = await engine((s) =>
      s.url === '/v1/zarpa/search' ? [200, { total: 1, metric: 'euclidean', documents: [{ $id: 'a', $distance: 1 }] }] : undefined,
    );
    try {
      const client = new Client().setEndpoint(e.endpoint).setProject('p1');
      const hits = await search(client, { databaseId: 'main', collectionId: 'chunks', vector: [0.1, 0.2] });
      expect(JSON.parse(e.seen[0]!.body).metric).toBeUndefined();
      expect(hits[0]!.score).toBe(0.5);
    } finally {
      await e.close();
    }
  });

  test('text-only search is not available yet', async () => {
    const req = { databaseId: 'main', collectionId: 'links', query: 'hello' };
    await expect(search(new Client(), req)).rejects.toBeInstanceOf(ZarpaUnavailableError);
    await expect(search(new Client(), req)).rejects.toMatchObject({ feature: 'search' });
    // Customer words only: no internal phase or task names.
    await expect(search(new Client(), req)).rejects.not.toThrow(/\b[A-Z]\d\b/);
  });

  test('refuses bad vectors before any request', async () => {
    for (const vector of [[], [1, Number.NaN], ['1' as unknown as number]]) {
      await expect(search(new Client(), { databaseId: 'main', collectionId: 'c', vector })).rejects.toBeInstanceOf(ZarpaConfigError);
    }
  });

  test('scores grow as documents get closer', () => {
    expect(scoreOf('cosine', 0.2)).toBeCloseTo(0.8);
    expect(scoreOf('dot', -3)).toBe(3);
    expect(scoreOf('euclidean', 1)).toBe(0.5);
  });
});
