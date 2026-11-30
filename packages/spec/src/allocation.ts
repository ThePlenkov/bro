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

type ValueContext = { values: Set<bigint>; text: string; namespace: string };

function valuesIn(context: ValueContext): void {
  for (const value of idsInText(context.text, context.namespace)) context.values.add(value);
}

/** Allocate max(current tree and complete git history)+1. */
export function allocateKey(root: string, config: NativeSpecConfig = {}): string {
  const namespace = config.key ?? config.keyNamespace ?? 'BRO';
  validateNamespace(namespace);
  return withAllocationLock(join(root, '.sverka-key-allocation.lock'), () => {
    const reservations = prepareReservations({ root, namespace });
    const values = collectAllocationValues({ root, reservations, namespace });
    const next = nextAllocationValue(values);
    ioWrite(join(reservations, next.toString()), '');
    return `${namespace}-${next}`;
  });
}

function withAllocationLock<T>(lock: string, action: () => T): T {
  acquireLock(lock);
  try {
    return action();
  } finally {
    ioRemoveDir(lock);
  }
}

function acquireLock(lock: string): void {
  for (;;) {
    try {
      ioMkdir(lock);
      return;
    } catch {
      // Another allocator owns the lock. This synchronous API waits for it.
    }
  }
}

function prepareReservations(input: { root: string; namespace: string }): string {
  const { root, namespace } = input;
  const reservationRoot = join(root, '.sverka-key-reservations');
  ensureDirectory(reservationRoot);
  const reservations = join(reservationRoot, namespace);
  ensureDirectory(reservations);
  return reservations;
}

function ensureDirectory(path: string): void {
  if (!ioExists(path)) ioMkdir(path);
}

type AllocationInput = { root: string; reservations: string; namespace: string };

function collectAllocationValues(input: AllocationInput): Set<bigint> {
  const { root, reservations, namespace } = input;
  const values = new Set<bigint>();
  ioReadDir(reservations)
    .filter(entry => entry.isFile())
    .forEach(entry => {
      values.add(BigInt(entry.name));
    });
  scanMarkdownTree({ root, namespace, values });
  valuesIn({ values, text: gitText(root), namespace });
  return values;
}

function scanMarkdownTree(input: { root: string; namespace: string; values: Set<bigint> }): void {
  const { root, namespace, values } = input;
  const context = { dirs: [root], namespace, values };
  while (context.dirs.length > 0) visitDirectory(context);
}

type ScanContext = { dirs: string[]; namespace: string; values: Set<bigint> };

function visitDirectory(context: ScanContext): void {
  const { dirs } = context;
  const dir = dirs.pop();
  if (dir === undefined || !ioExists(dir)) return;
  ioReadDir(dir).forEach(entry => {
    visitEntry(dir, entry, context);
  });
}

function visitEntry(
  dir: string,
  entry: ReturnType<typeof ioReadDir>[number],
  context: ScanContext
): void {
  const { dirs, namespace, values } = context;
  const path = join(dir, entry.name);
  const handlers = [
    () =>
      entry.isDirectory() &&
      entry.name !== '.git' &&
      basename(path) !== 'node_modules' &&
      dirs.push(path),
    () =>
      entry.isFile() &&
      entry.name.endsWith('.md') &&
      valuesIn({ values, text: ioRead(path), namespace }),
  ];
  handlers.forEach(handle => {
    handle();
  });
}

function nextAllocationValue(values: Set<bigint>): bigint {
  return [...values].reduce((max, value) => (value > max ? value : max), 0n) + 1n;
}
