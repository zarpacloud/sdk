import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { Client } from 'appwrite';
import { search, ZarpaUnavailableError } from '../src/index.js';

const client = new Client();
const req = { databaseId: 'main', collectionId: 'links', query: 'hello' };

describe('stubs', () => {
  test('search rejects as unavailable', async () => expect(search(client, req)).rejects.toMatchObject({ feature: 'search' }));

  test('errors name the engine piece that brings each feature', async () => {
    await expect(search(client, req)).rejects.toThrow(/engine's full-text search/);
    // Customer words only: no internal phase or task names.
    await expect(search(client, req)).rejects.not.toThrow(/\b[A-Z]\d\b/);
    await expect(search(client, req)).rejects.toBeInstanceOf(ZarpaUnavailableError);
  });

  test('stubs say so at the top of the file', () => {
    for (const f of ['search']) {
      const src = readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8');
      expect(src.startsWith('// STUB:')).toBe(true);
    }
  });

  test('rooms are no longer a stub', () => {
    const src = readFileSync(new URL('../src/rooms.ts', import.meta.url), 'utf8');
    expect(src.startsWith('// STUB:')).toBe(false);
  });
});
