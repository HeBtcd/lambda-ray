// the repo marks itself: walk up until a directory carries schema/ or .git
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

export function repoRoot(start, fallback = start) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(resolve(dir, 'schema')) || existsSync(resolve(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return fallback;
  }
}
