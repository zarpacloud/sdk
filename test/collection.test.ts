import { describe, expect, test, vi } from 'vitest';
import { Databases as WebDatabases, Client as WebClient } from 'appwrite';
import { Databases as NodeDatabases, Client as NodeClient } from 'node-appwrite';
import { collection, Query, type DatabasesLike } from '../src/index.js';

type Link = { slug: string; target: string };

function doc(i: number) {
  return {
    $id: `d${i}`,
    $sequence: String(i),
    $collectionId: 'links',
    $databaseId: 'main',
    $createdAt: '2026-11-30T00:00:00.000Z',
    $updatedAt: '2026-11-30T00:00:00.000Z',
    $permissions: [],
    slug: `s${i}`,
    target: 'https://example.com',
  };
}

/** Fake that serves pages of the given sizes, then empty pages. */
function pagedFake(sizes: number[] | 'infinite') {
  let next = 0;
  let call = 0;
  const listDocuments = vi.fn(async (_p: { databaseId: string; collectionId: string; queries?: string[] }) => {
    const size = sizes === 'infinite' ? limitOf(_p.queries) : (sizes[call] ?? 0);
    call++;
    const documents = Array.from({ length: size }, () => doc(next++));
    return { total: 99999, documents };
  });
  return { listDocuments } as unknown as DatabasesLike & { listDocuments: typeof listDocuments };
}

function limitOf(queries: string[] = []): number {
  for (const q of queries) {
    const parsed = JSON.parse(q) as { method: string; values: number[] };
    if (parsed.method === 'limit') return parsed.values[0]!;
  }
  throw new Error('no limit query');
}

describe('DatabasesLike', () => {
  test('both official SDKs satisfy it structurally', () => {
    const web: DatabasesLike = new WebDatabases(new WebClient());
    const node: DatabasesLike = new NodeDatabases(new NodeClient());
    expect(typeof web.listDocuments).toBe('function');
    expect(typeof node.listDocuments).toBe('function');
  });
});

describe('listAll', () => {
  test('keeps paging past a clamped short page', async () => {
    const fake = pagedFake([300, 300, 0]);
    const all = await collection<Link>(fake, 'main', 'links').listAll([], { pageSize: 500 });
    expect(all).toHaveLength(600);
    expect(fake.listDocuments).toHaveBeenCalledTimes(3);
    const first = fake.listDocuments.mock.calls[0]![0];
    const second = fake.listDocuments.mock.calls[1]![0];
    expect(first.queries).toEqual([Query.limit(500)]);
    expect(second.queries).toContain(Query.cursorAfter('d299'));
    expect(second).toMatchObject({ databaseId: 'main', collectionId: 'links' });
  });

  test('throws when more than max match, never returns a partial list', async () => {
    const fake = pagedFake('infinite');
    const c = collection<Link>(fake, 'main', 'links');
    await expect(c.listAll([], { pageSize: 500, max: 1000 })).rejects.toThrow(/more than 1000 documents match/);
    // One document past max was enough to know.
    expect(fake.listDocuments).toHaveBeenCalledTimes(3);
  });

  test('exactly max documents is not too many', async () => {
    const fake = pagedFake([500, 500, 0]);
    const all = await collection<Link>(fake, 'main', 'links').listAll([], { pageSize: 500, max: 1000 });
    expect(all).toHaveLength(1000);
    // The last request asks for one past max, to tell "exactly" from "more".
    expect(fake.listDocuments.mock.calls[2]![0].queries).toContain(Query.limit(1));
  });

  test('asks only for what is left under max, plus one', async () => {
    const fake = pagedFake([500, 200, 0]);
    const all = await collection<Link>(fake, 'main', 'links').listAll([], { pageSize: 500, max: 700 });
    expect(all).toHaveLength(700);
    expect(fake.listDocuments.mock.calls[1]![0].queries).toContain(Query.limit(201));
  });

  test('defaults to pageSize 500 and max 5000', async () => {
    const fake = pagedFake([...Array<number>(10).fill(500), 0]);
    const all = await collection<Link>(fake, 'main', 'links').listAll();
    expect(all).toHaveLength(5000);
    expect(fake.listDocuments).toHaveBeenCalledTimes(11);
    expect(fake.listDocuments.mock.calls[0]![0].queries).toEqual([Query.limit(500)]);
    await expect(collection<Link>(pagedFake('infinite'), 'main', 'links').listAll()).rejects.toThrow(/more than 5000/);
  });

  test('max: Infinity reads every document', async () => {
    const fake = pagedFake([500, 500, 500, 0]);
    const all = await collection<Link>(fake, 'main', 'links').listAll([], { max: Infinity });
    expect(all).toHaveLength(1500);
    expect(fake.listDocuments.mock.calls[3]![0].queries).toContain(Query.limit(500));
  });

  test('keeps caller filters on every page', async () => {
    const fake = pagedFake([2, 0]);
    const filter = Query.equal('slug', 'a');
    await collection<Link>(fake, 'main', 'links').listAll([filter]);
    for (const [p] of fake.listDocuments.mock.calls) expect(p.queries).toContain(filter);
  });

  test('refuses caller paging queries, which would fight its own', async () => {
    const c = collection<Link>(pagedFake([0]), 'main', 'links');
    for (const q of [Query.limit(10), Query.offset(5), Query.cursorAfter('x'), Query.cursorBefore('x')]) {
      await expect(c.listAll([q])).rejects.toThrow(/listAll/);
    }
  });

  test('refuses bad pageSize or max', async () => {
    const c = collection<Link>(pagedFake([0]), 'main', 'links');
    await expect(c.listAll([], { pageSize: 0 })).rejects.toThrow(/pageSize/);
    await expect(c.listAll([], { max: -1 })).rejects.toThrow(/max/);
    await expect(c.listAll([], { max: 1.5 })).rejects.toThrow(/max/);
    await expect(c.listAll([], { max: NaN })).rejects.toThrow(/max/);
    await expect(c.listAll([], { pageSize: 1.5 })).rejects.toThrow(/pageSize/);
  });
});

describe('listUpTo', () => {
  test('says when it stopped at its cap', async () => {
    const fake = pagedFake('infinite');
    const res = await collection<Link>(fake, 'main', 'links').listUpTo([], 3, { pageSize: 2 });
    expect(res.documents.map((d) => d.$id)).toEqual(['d0', 'd1', 'd2']);
    expect(res.truncated).toBe(true);
  });

  test('a complete list is not truncated', async () => {
    const res = await collection<Link>(pagedFake([2, 0]), 'main', 'links').listUpTo([], 3);
    expect(res).toMatchObject({ truncated: false });
    expect(res.documents).toHaveLength(2);
  });

  test('a cap of 0 still reports whether anything matched', async () => {
    const c = collection<Link>(pagedFake('infinite'), 'main', 'links');
    expect(await c.listUpTo([], 0)).toEqual({ documents: [], truncated: true });
    expect(await collection<Link>(pagedFake([0]), 'main', 'links').listUpTo([], 0)).toEqual({ documents: [], truncated: false });
  });

  test('refuses caller paging queries too', async () => {
    const c = collection<Link>(pagedFake([0]), 'main', 'links');
    await expect(c.listUpTo([Query.limit(1)], 5)).rejects.toThrow(/listUpTo/);
  });
});

describe('typed collection CRUD', () => {
  function crudFake() {
    const created = doc(1);
    return {
      getDocument: vi.fn(async () => created),
      listDocuments: vi.fn(async () => ({ total: 1, documents: [created] })),
      createDocument: vi.fn(async (_p: Record<string, unknown>) => created),
      updateDocument: vi.fn(async () => created),
      deleteDocument: vi.fn(async () => ({})),
    };
  }

  test('create passes id and permissions object-style', async () => {
    const fake = crudFake();
    const data = { slug: 'a', target: 'https://example.com' };
    await collection<Link>(fake, 'main', 'links').create(data, { id: 'x', permissions: ['read("any")'] });
    expect(fake.createDocument).toHaveBeenCalledWith({
      databaseId: 'main',
      collectionId: 'links',
      documentId: 'x',
      data,
      permissions: ['read("any")'],
    });
  });

  test('create without an id asks for a unique one and leaves permissions to the server', async () => {
    const fake = crudFake();
    await collection<Link>(fake, 'main', 'links').create({ slug: 'a', target: 't' });
    const arg = fake.createDocument.mock.calls[0]![0];
    expect(typeof arg.documentId).toBe('string');
    expect((arg.documentId as string).length).toBeGreaterThan(0);
    expect(arg).not.toHaveProperty('permissions');
  });

  test('get, list, update and remove pass object-style params', async () => {
    const fake = crudFake();
    const c = collection<Link>(fake, 'main', 'links');
    const got = await c.get('d1');
    expect(got.slug).toBe('s1');
    expect(fake.getDocument).toHaveBeenCalledWith({ databaseId: 'main', collectionId: 'links', documentId: 'd1' });

    const page = await c.list([Query.limit(1)]);
    expect(page).toEqual({ total: 1, documents: [doc(1)] });
    expect(fake.listDocuments).toHaveBeenCalledWith({ databaseId: 'main', collectionId: 'links', queries: [Query.limit(1)] });

    await c.update('d1', { target: 'https://example.com/b' });
    expect(fake.updateDocument).toHaveBeenCalledWith({
      databaseId: 'main',
      collectionId: 'links',
      documentId: 'd1',
      data: { target: 'https://example.com/b' },
    });

    await expect(c.remove('d1')).resolves.toBeUndefined();
    expect(fake.deleteDocument).toHaveBeenCalledWith({ databaseId: 'main', collectionId: 'links', documentId: 'd1' });
  });
});
