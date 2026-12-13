// Smoke test of the packed tarball as an app would install it: `npm pack`,
// install only the tarball (plus the TypeScript compiler for the checks) into
// a temp dir, prove neither appwrite nor node-appwrite got installed, type-check a
// Next.js-style and a Vite-style TypeScript fixture against it, and import
// both entries from Node. The fixtures only mimic each tool's tsconfig;
// next and vite themselves are not installed. The temp dir is always removed.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dev = pkg.devDependencies;
const tmp = mkdtempSync(join(tmpdir(), 'zarpa-pack-smoke-'));
let failed = false;

const cleanup = () => rmSync(tmp, { recursive: true, force: true });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanup();
    process.exit(1);
  });
}

/** Runs a command; prints its (bounded) output only when the outcome is not the expected one. */
function run(label, cmd, args, { cwd = tmp, expectOk = true } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const ok = r.status === 0;
  if (ok !== expectOk) {
    failed = true;
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`;
    console.error(`FAIL ${label}\n${out.length > 4000 ? `${out.slice(0, 4000)}\n…` : out}`);
  } else {
    console.log(`ok   ${label}`);
  }
  return r;
}

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

// Uses every entry and the newer helpers, so a missing export or type fails the check.
const USAGE = `import { Client, collection, createBrowserClient, Databases, fixOf, Functions, ID, Query, readPublicConfig, videos, ZarpaException, type Fix, type FixKind, type Models } from '@zarpa/sdk';
import { createServerClient, files, readServerConfig, rooms, Users, Messaging, Tokens, Client as ServerClient, ZarpaException as ServerException, issueRoomTicket } from '@zarpa/sdk/server';
import { game, type Match } from '@zarpa/sdk';
import { defineGame, s } from '@zarpa/sdk/game';

const own = new Client().setEndpoint('https://api.example.com/v1').setProject('p1');
export const list: Promise<Models.DocumentList<Models.Document>> = new Databases(own).listDocuments({ databaseId: 'main', collectionId: 'posts', queries: [Query.limit(20)] });
export const newId: string = ID.unique();
export const fns = new Functions(own);
export const isEngineError = (e: unknown): e is ZarpaException => e instanceof ZarpaException || e instanceof ServerException;
const admin = new ServerClient().setEndpoint('https://api.example.com/v1').setProject('p1').setKey('standard_x');
export const admins = [new Users(admin), new Messaging(admin), new Tokens(admin)] as const;

const cfg = readPublicConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.example.com/v1', NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main' });
const { client, databases, account } = createBrowserClient(cfg);
export const url: string = videos.playerUrl(client, 'v1', { playerHost: 'player.example.com', start: '1m30s', jwt: undefined });
export const html: string = videos.embedHtml(cfg, 'v1', { playerHost: 'player.example.com', title: 'Demo', width: 640 });
export const keeper = videos.attachJwt({ setHeader: (_n: string, _v: string) => {} }, account, { refreshMs: 600_000 });
export const fix: Fix | null = fixOf(new Error('x'));
export const kind: FixKind | undefined = fix?.kind;
export const posts = collection<{ title: string }>(databases, cfg.databaseId, 'posts');
export const server = (env: Record<string, string | undefined>) => createServerClient(readServerConfig(env));
export const signed = typeof files.signedUrl === 'function' && typeof rooms.server === 'function';
export const worker = defineGame({
  inputs: { move: { fields: { x: s.number({ min: -10, max: 10 }), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 8 } } },
  onInput: { move(ctx, i, p) { ctx.entity(p.memberId).set({ public: { x: i.x, y: i.y } }); } },
});
type In = NonNullable<typeof worker.Input>;
export const arena: Promise<Match<In>> = game.join<In>(client, 'arena', { predict: (es, i, self) => void es.set(self, { x: i.x, y: i.y }) });
export const ticket = typeof issueRoomTicket === 'function';
`;

try {
  // 1. Pack (prepack builds and verifies the export map).
  const packed = run('npm pack', 'npm', ['pack', '--json', '--pack-destination', tmp], { cwd: root });
  if (packed.status !== 0) throw new Error('pack failed');
  const [{ filename }] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')));
  const tarball = join(tmp, filename);

  // 2. Install only the tarball (TypeScript and Node types are just for the checks below).
  const app = join(tmp, 'app');
  write(join(app, 'package.json'), { name: 'zarpa-pack-smoke', private: true, type: 'module' });
  const install = run('npm install tarball alone', 'npm', [
    'install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', '--loglevel=error',
    tarball, `typescript@${dev.typescript}`, `@types/node@${dev['@types/node']}`,
  ], { cwd: app });
  if (install.status !== 0) throw new Error('install failed');
  for (const name of ['appwrite', 'node-appwrite']) {
    if (existsSync(join(app, 'node_modules', name))) {
      failed = true;
      console.error(`FAIL ${name} was installed with the tarball`);
    } else {
      console.log(`ok   ${name} not installed`);
    }
  }

  // 3. Type-check a Next.js-style fixture (bundler resolution, DOM + Node types, react-server condition).
  write(join(app, 'next', 'package.json'), { name: 'next-fixture', private: true });
  write(join(app, 'next', 'tsconfig.json'), {
    compilerOptions: {
      target: 'ES2017', lib: ['dom', 'dom.iterable', 'esnext'], allowJs: true, skipLibCheck: true, strict: true, noEmit: true,
      esModuleInterop: true, module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true, isolatedModules: true,
      jsx: 'preserve', types: ['node'], customConditions: ['react-server'],
    },
    include: ['**/*.ts'],
  });
  write(join(app, 'next', 'app', 'page.ts'), USAGE);
  run('tsc: Next.js-style fixture', process.execPath, [join(app, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(app, 'next')], { cwd: app });

  // 4. Type-check a Vite-style fixture (bundler resolution, DOM only, no Node types, strict module syntax).
  write(join(app, 'vite', 'package.json'), { name: 'vite-fixture', private: true, type: 'module' });
  write(join(app, 'vite', 'tsconfig.json'), {
    compilerOptions: {
      target: 'ES2022', useDefineForClassFields: true, lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', types: [],
      skipLibCheck: true, moduleResolution: 'bundler', allowImportingTsExtensions: true, verbatimModuleSyntax: true,
      moduleDetection: 'force', noEmit: true, strict: true, noUnusedLocals: true, noUnusedParameters: false, customConditions: ['browser'],
    },
    include: ['src'],
  });
  write(join(app, 'vite', 'src', 'main.ts'), USAGE);
  run('tsc: Vite-style fixture', process.execPath, [join(app, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(app, 'vite')], { cwd: app });

  // 5. Import the installed entries from Node ESM.
  const node = (label, conditions, code, expectOk = true) =>
    run(label, process.execPath, [...conditions, '--input-type=module', '-e', code], { cwd: app, expectOk });
  node('node: import "@zarpa/sdk"', [], `const m = await import('@zarpa/sdk'); if (typeof m.videos.playerUrl !== 'function' || typeof m.fixOf !== 'function' || typeof m.readPublicConfig !== 'function') process.exit(1);`);
  node('node: construct clients from both entries', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server');
    const c = new b.Client().setEndpoint('https://api.example.com/v1').setProject('p1'); new b.Databases(c); if (b.ID.unique().length !== 20 || typeof b.Query.equal('a', 'x') !== 'string') process.exit(1);
    const { client, databases, account } = b.createBrowserClient({ endpoint: 'https://api.example.com/v1', projectId: 'p1', databaseId: 'main' }); if (!client || !databases || !account) process.exit(1);
    const k = new s.Client().setEndpoint('https://api.example.com/v1').setProject('p1').setKey('standard_x'); new s.Users(k); new s.Messaging(k);
    if (k.headers['X-Appwrite-Key'] !== 'standard_x' || b.AppwriteException !== b.ZarpaException || s.AppwriteException !== s.ZarpaException) process.exit(1);`);
  node('node: import "@zarpa/sdk/game"', [], `const g = await import('@zarpa/sdk/game'); const m = g.defineGame({ inputs: { go: {} } }); if (typeof m.onInput !== 'function' || m.inputSchema.go.fields === undefined) process.exit(1);`);
  node('node: import "@zarpa/sdk/server"', [], `const m = await import('@zarpa/sdk/server'); if (typeof m.createServerClient !== 'function' || typeof m.userFromJwt !== 'function') process.exit(1);`);
  node('node --conditions=react-server: import both entries', ['--conditions=react-server'], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); if (typeof b.videos.attachJwt !== 'function' || typeof s.createServerClient !== 'function') process.exit(1);`);
  node('node --conditions=browser: "@zarpa/sdk/server" refuses to load', ['--conditions=browser'], `await import('@zarpa/sdk/server');`, false);
} catch (e) {
  failed = true;
  console.error(`FAIL ${e instanceof Error ? e.message : String(e)}`);
} finally {
  cleanup();
}

process.exit(failed ? 1 : 0);
