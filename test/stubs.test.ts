import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { Client } from 'appwrite';
import { rooms, search, ZarpaUnavailableError } from '../src/index.js';

const client = new Client();
const req = { databaseId: 'main', collectionId: 'links', query: 'hello' };

describe('stubs', () => {
  test('rooms.join rejects as unavailable', async () => expect(rooms.join(client, 'r')).rejects.toMatchObject({ feature: 'rooms' }));

  test('search rejects as unavailable', async () => expect(search(client, req)).rejects.toMatchObject({ feature: 'search' }));

  test('errors name the engine piece that brings each feature', async () => {
    await expect(rooms.join(client, 'r', { presence: true })).rejects.toThrow(/E3/);
    await expect(search(client, req)).rejects.toThrow(/E4/);
    await expect(search(client, req)).rejects.toBeInstanceOf(ZarpaUnavailableError);
  });

  test('stubs say so at the top of the file', () => {
    for (const f of ['rooms', 'search']) {
      const src = readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8');
      expect(src.startsWith('// STUB:')).toBe(true);
    }
  });
});
