// Builds dist/ so an app installs only "@zarpa/sdk":
//   1. esbuild bundles the two entries (and the browser guard) as ESM, with
//      the Appwrite web and Node.js SDKs inlined. Shared code goes into
//      chunks, so both entries use the same ZarpaError classes.
//   2. tsc writes the declarations to build/types, then rollup-plugin-dts
//      folds them, Appwrite's included, into self-contained dist/*.d.ts.
// Kept external: `server-only` (the guard's build-time marker) and `undici`
// (node-appwrite's HTTP client, a regular dependency), plus Node built-ins.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { rollup } from 'rollup';
import { dts } from 'rollup-plugin-dts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const types = join(root, 'build', 'types');
const EXTERNAL = ['server-only', 'undici'];

// The web SDK loads mqtt.js (and the buffer polyfill) lazily, only for its
// Push service, which this package does not export. Without this stub
// esbuild would still emit an unreachable ~850 KB chunk for them.
const noPushTransport = {
  name: 'no-push-transport',
  setup(b) {
    b.onResolve({ filter: /^(mqtt|buffer)$/ }, (args) =>
      args.importer.includes('/node_modules/appwrite/') ? { path: args.path, namespace: 'no-push' } : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: 'no-push' }, () => ({
      contents: "throw new Error('Push is not part of @zarpa/sdk.');",
      loader: 'js',
    }));
  },
};

rmSync(dist, { recursive: true, force: true });
rmSync(types, { recursive: true, force: true });

const js = await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts', 'src/server.ts', 'src/server-browser.ts', 'src/worker.ts'],
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  // "node" only to leave Node built-ins external; the browser entry's graph
  // uses none (scripts/verify-exports.mjs checks it).
  platform: 'node',
  target: 'es2022',
  // No mainFields/conditions override: esbuild then takes each package's
  // ESM build for `import` and its CommonJS build for `require` (json-bigint
  // needs bignumber.js's CommonJS export, not the ESM namespace).
  external: EXTERNAL,
  chunkNames: 'chunk-[hash]',
  legalComments: 'none',
  metafile: true,
  plugins: [noPushTransport],
  logLevel: 'warning',
});

// THIRD_PARTY_NOTICES: the license of every package whose code esbuild put
// into dist (read from the metafile, so a new bundled package is never missed).
const bundled = new Set();
for (const input of Object.keys(js.metafile.inputs)) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (m) bundled.add(m[1]);
}
const notices = [...bundled].sort().map((name) => {
  const dir = join(root, 'node_modules', name);
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
  if (!file) throw new Error(`no license file in ${name}`);
  const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url ?? '';
  return `${name} ${meta.version} (${meta.license})${repo ? `\n${repo}` : ''}\n\n${readFileSync(join(dir, file), 'utf8').trim()}\n`;
});
writeFileSync(
  join(root, 'THIRD_PARTY_NOTICES'),
  `@zarpa/sdk bundles the following third-party packages in dist/. Their licenses follow.\n\n${notices.join(`\n${'-'.repeat(72)}\n\n`)}`,
);

const tsc = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
});
if (tsc.status !== 0) process.exit(tsc.status ?? 1);

const bundle = await rollup({
  input: { index: join(types, 'index.d.ts'), server: join(types, 'server.d.ts'), worker: join(types, 'worker.d.ts') },
  external: EXTERNAL,
  // respectExternal: inline appwrite / node-appwrite declarations instead of importing them.
  plugins: [dts({ respectExternal: true, tsconfig: join(root, 'tsconfig.build.json') })],
  onwarn(warning, warn) {
    if (warning.code === 'CIRCULAR_DEPENDENCY') return;
    warn(warning);
  },
});
await bundle.write({ dir: dist, format: 'es', chunkFileNames: 'types-[hash].d.ts' });
await bundle.close();
rmSync(join(root, 'build'), { recursive: true, force: true });
