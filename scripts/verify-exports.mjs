// Post-build check run by `prepack`: the built package resolves the way the
// browser boundary needs, using Node's self-reference to "@zarpa/sdk".
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = false;

function run(label, args, code, expectOk) {
  const r = spawnSync(process.execPath, [...args, '--input-type=module', '-e', code], { cwd: root, encoding: 'utf8' });
  const ok = r.status === 0;
  if (ok !== expectOk) {
    failed = true;
    console.error(`FAIL ${label}\n${r.stdout}${r.stderr}`);
  } else {
    console.log(`ok   ${label}`);
  }
}

run('"." exposes the browser helpers', [], `const m = await import('@zarpa/sdk'); if (typeof m.readPublicConfig !== 'function' || typeof m.collection !== 'function') process.exit(1);`, true);
run('"./server" exposes the server helpers in Node', [], `const m = await import('@zarpa/sdk/server'); if (typeof m.createServerClient !== 'function' || typeof m.createGuestClient !== 'function' || typeof m.userFromJwt !== 'function') process.exit(1);`, true);
run('rooms.server only on "./server"', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); if (typeof b.rooms.join !== 'function' || 'server' in b.rooms || typeof s.rooms.server !== 'function') process.exit(1);`, true);
run('domains and tenants only on "./server"', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); if ('domains' in b || 'tenants' in b || typeof s.domains !== 'function' || typeof s.tenants.hostOf !== 'function') process.exit(1);`, true);
run('files.signedUrl and access only on "./server"', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); if (typeof b.files.tokenUrl !== 'function' || 'signedUrl' in b.files || 'access' in b || typeof s.files.signedUrl !== 'function' || typeof s.access !== 'function') process.exit(1);`, true);
run('messaging and privacyAdmin only on "./server"', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); if ('messaging' in b || 'privacyAdmin' in b || typeof b.privacy.deleteAccount !== 'function' || typeof s.messaging !== 'function' || typeof s.privacyAdmin !== 'function') process.exit(1);`, true);
// The bundled JSON codec (json-bigint over bignumber.js) must work in the build, not only in src.
run('bundled clients build queries in both entries', [], `const b = await import('@zarpa/sdk'); const s = await import('@zarpa/sdk/server'); for (const m of [b, s]) { if (JSON.parse(m.Query.equal('a', 'x')).method !== 'equal' || m.ID.unique().length !== 20 || typeof m.ZarpaException !== 'function') process.exit(1); }`, true);
run('"./server" refuses to load under the browser condition', ['--conditions=browser'], `await import('@zarpa/sdk/server');`, false);

// Walk the browser entry's relative imports in dist: none may reach server
// code, and with the SDKs bundled nothing may be imported from a package
// (Node's undici, node-appwrite or a built-in) or carry node-appwrite's code.
const seen = new Set();
const queue = ['index.js'];
while (queue.length) {
  const f = queue.pop();
  if (seen.has(f)) continue;
  seen.add(f);
  const src = readFileSync(join(root, 'dist', f), 'utf8');
  for (const [, spec] of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    if (!spec.startsWith('./') || /server/.test(spec)) {
      failed = true;
      console.error(`FAIL dist/${f} imports ${spec}`);
    }
    if (spec.startsWith('./')) queue.push(spec.slice(2));
  }
  if (/"x-sdk-name":\s*"Node\.js"/.test(src)) {
    failed = true;
    console.error(`FAIL dist/${f} carries the Node.js SDK`);
  }
}
console.log(`ok   browser entry graph: ${[...seen].sort().join(', ')}`);

process.exit(failed ? 1 : 0);
