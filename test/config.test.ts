import { describe, expect, test } from 'vitest';
import { createBrowserClient, readPublicConfig, ZarpaConfigError } from '../src/index.js';

const full = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.zarpa.run/v1',
  NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
  NEXT_PUBLIC_ZARPA_DATABASE: 'main',
};

describe('readPublicConfig', () => {
  test('names the missing var', () => expect(() => readPublicConfig({})).toThrow('NEXT_PUBLIC_ZARPA_ENDPOINT'));

  test('names each missing var and treats blank as missing', () => {
    expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_PROJECT: undefined })).toThrow(
      'NEXT_PUBLIC_ZARPA_PROJECT',
    );
    expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_DATABASE: '  ' })).toThrow(
      'NEXT_PUBLIC_ZARPA_DATABASE',
    );
    expect(() => readPublicConfig({})).toThrow(ZarpaConfigError);
  });

  test('reads a full config', () => {
    expect(readPublicConfig(full)).toEqual({ endpoint: 'https://api.zarpa.run/v1', projectId: 'p1', databaseId: 'main' });
  });

  test('normalizes the endpoint to <base>/v1', () => {
    for (const raw of ['https://api.zarpa.run', 'https://api.zarpa.run/', 'https://api.zarpa.run/v1/', ' https://api.zarpa.run/v1 ']) {
      expect(readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: raw }).endpoint).toBe('https://api.zarpa.run/v1');
    }
    expect(readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: 'http://localhost:8790/v1/' }).endpoint).toBe(
      'http://localhost:8790/v1',
    );
  });

  test('accepts an engine under a path prefix, as zarpa init writes it', () => {
    for (const [raw, want] of [
      ['https://example.com/zarpa/v1', 'https://example.com/zarpa/v1'],
      ['https://example.com/a/b/v1/', 'https://example.com/a/b/v1'],
      ['http://localhost:8790/zarpa/v1', 'http://localhost:8790/zarpa/v1'],
    ]) {
      expect(readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: raw! }).endpoint).toBe(want);
    }
    // A path that does not end in /v1 is not the API root.
    for (const bad of ['https://example.com/zarpa', 'https://example.com/v1/databases', 'https://example.com/v10']) {
      expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: bad })).toThrow(/API root/);
    }
  });

  test('allows plain http only on loopback', () => {
    for (const ok of ['http://localhost:8790', 'http://127.0.0.1:8790', 'http://127.4.5.6', 'http://[::1]:8790']) {
      expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: ok })).not.toThrow();
    }
    for (const bad of ['http://api.zarpa.run', 'http://192.0.2.5:8790', 'http://localhost.example.test', 'http://127.0.0.1.example.test']) {
      expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: bad })).toThrow(/https/);
    }
  });

  test('refuses malformed endpoints', () => {
    for (const bad of ['api.zarpa.run', 'ftp://api.zarpa.run', 'https://user:pass@api.zarpa.run', 'https://api.zarpa.run/v1?x=1', 'https://api.zarpa.run/other']) {
      expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_ENDPOINT: bad })).toThrow(ZarpaConfigError);
    }
  });

  test('refuses ids with characters Appwrite never uses', () => {
    expect(() => readPublicConfig({ ...full, NEXT_PUBLIC_ZARPA_PROJECT: 'a/b' })).toThrow('NEXT_PUBLIC_ZARPA_PROJECT');
  });
});

describe('createBrowserClient', () => {
  test('builds appwrite services on the configured endpoint and project', () => {
    const { client, account, databases, storage } = createBrowserClient(readPublicConfig(full));
    expect(client.config.endpoint).toBe('https://api.zarpa.run/v1');
    expect(client.config.project).toBe('p1');
    expect(account).toBeDefined();
    expect(databases).toBeDefined();
    expect(storage).toBeDefined();
  });

  test('re-checks the endpoint of a hand-built config', () => {
    const cfg = readPublicConfig(full);
    expect(() => createBrowserClient({ ...cfg, endpoint: 'http://192.0.2.5/v1' })).toThrow(/https/);
    expect(createBrowserClient({ ...cfg, endpoint: 'https://api.zarpa.run/' }).client.config.endpoint).toBe(
      'https://api.zarpa.run/v1',
    );
  });

  test('refuses a config that carries a server key', () => {
    const cfg = { ...readPublicConfig(full), apiKey: 'zk_x' };
    expect(() => createBrowserClient(cfg)).toThrow(ZarpaConfigError);
  });
});
