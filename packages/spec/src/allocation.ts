import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';

import { ioExists, ioMkdir, ioRead, ioReadDir, ioRemoveDir, ioWrite } from './io.ts';
import type { NativeSpecConfig } from './native-schema.ts';
import { idsInText, validateNamespace } from './schema.ts';

function gitText(root: string): string {
  if (!ioExists(join(root, '.git'))) return '';
  try {
    const git = process.platform === 'win32' ? 'git.exe' : '/usr/bin/git';
    return execFileSync(git, ['-C', root, 'log', '--all', '--format=', '--name-only'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function valuesIn(values: Set<bigint>, text: string, namespace: string): void {
  for (const value of idsInText(text, namespace)) values.add(value);
}

/** Allocate max(current tree and complete git history)+1. */
export function allocateKey(root: string, config: NativeSpecConfig = {}): string {
  const namespace = config.key ?? config.keyNamespace ?? 'BRO';
  validateNamespace(namespace);
  const reservationRoot = join(root, '.sverka-key-reservations');
  const reservations = join(reservationRoot, namespace);
  const lock = join(root, '.sverka-key-allocation.lock');
  while (true) {
    try {
      ioMkdir(lock);
      break;
    } catch {
      // Another allocator owns the lock. This synchronous API waits for it.
    }
  }
  try {
    if (!ioExists(reservationRoot)) ioMkdir(reservationRoot);
    if (!ioExists(reservations)) ioMkdir(reservations);
    const values = new Set<bigint>();
    ioReadDir(reservations)
      .filter(entry => entry.isFile())
      .forEach(entry => {
        values.add(BigInt(entry.name));
      });
    const dirs = [root];
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir === undefined || !ioExists(dir)) continue;
      ioReadDir(dir).forEach(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory() && entry.name !== '.git' && basename(path) !== 'node_modules')
          dirs.push(path);
        if (entry.isFile() && entry.name.endsWith('.md')) valuesIn(values, ioRead(path), namespace);
      });
    }
    valuesIn(values, gitText(root), namespace);
    const next = [...values].reduce((max, value) => (value > max ? value : max), 0n) + 1n;
    ioWrite(join(reservations, next.toString()), '');
    return `${namespace}-${next}`;
  } finally {
    ioRemoveDir(lock);
  }
}
