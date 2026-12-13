// Walks the import graph of src/ from one entry, resolving relative imports
// from the importing file's folder (src/game/… included).
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const IMPORT_RE = /^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;

/** Every file reached from `entry` (paths relative to src/) and every import spec seen, with its file. */
export function importGraph(entry: string): { files: Set<string>; imports: { file: string; spec: string }[] } {
  const files = new Set<string>();
  const imports: { file: string; spec: string }[] = [];
  const queue = [entry];
  while (queue.length) {
    const f = queue.pop()!;
    if (files.has(f)) continue;
    files.add(f);
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = (m[1] ?? m[2])!;
      imports.push({ file: f, spec });
      if (spec.startsWith('./') || spec.startsWith('../')) {
        queue.push(posix.normalize(posix.join(posix.dirname(f), spec)).replace(/\.js$/, '.ts'));
      }
    }
  }
  return { files, imports };
}
