import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { ioExists, ioMkdir, ioRead, ioReadDir } from './io.ts';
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
  } catch (error: unknown) {
    if (error instanceof Error) return '';
    throw error;
  }
}

type ValueContext = { values: Set<bigint>; text: string; namespace: string };

function valuesIn(context: ValueContext): void {
  for (const value of idsInText(context.text, context.namespace)) context.values.add(value);
}

/** Allocate max(current tree and complete git history)+1. */
export function allocateKey(root: string, config: NativeSpecConfig = {}): string {
  const namespace = allocationNamespace(config);
  validateNamespace(namespace);
  const reservations = prepareReservations({ root, namespace });
  const next = nextAllocationValue(collectAllocationValues({ root, reservations, namespace }));
  return reserveNextKey({ reservations, namespace }, next);
}

function allocationNamespace(config: NativeSpecConfig): string {
  return config.key ?? config.keyNamespace ?? 'BRO';
}

type ReservationContext = { reservations: string; namespace: string };

function reserveNextKey(context: ReservationContext, start: bigint): string {
  let next = start;
  while (!reserveCandidate(context.reservations, next)) next += 1n;
  return `${context.namespace}-${next}`;
}

function reserveCandidate(reservations: string, value: bigint): boolean {
  try {
    // mkdir is the compare-and-swap: only one concurrent allocator can win.
    ioMkdir(join(reservations, value.toString()));
    return true;
  } catch (error: unknown) {
    if (isAlreadyReserved(error)) return false;
    throw error;
  }
}

function isAlreadyReserved(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (!('code' in error)) return false;
  return error.code === 'EEXIST';
}

function prepareReservations(input: { root: string; namespace: string }): string {
  const reservationRoot = join(input.root, '.sverka-key-reservations');
  ioMkdir(reservationRoot, true);
  const reservations = join(reservationRoot, input.namespace);
  ioMkdir(reservations, true);
  return reservations;
}

type AllocationInput = { root: string; reservations: string; namespace: string };

function collectAllocationValues(input: AllocationInput): Set<bigint> {
  const { root, reservations, namespace } = input;
  const values = new Set<bigint>();
  ioReadDir(reservations)
    .filter(entry => /^\d+$/.test(entry.name))
    .forEach(entry => {
      values.add(BigInt(entry.name));
    });
  scanMarkdownTree({ root, namespace, values });
  valuesFromGitHistory({ root, namespace, values });
  return values;
}

function valuesFromGitHistory(input: {
  root: string;
  namespace: string;
  values: Set<bigint>;
}): void {
  valuesIn({ values: input.values, text: gitText(input.root), namespace: input.namespace });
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
    visitEntry({ ...context, dir, entry });
  });
}

type EntryContext = ScanContext & {
  dir: string;
  entry: ReturnType<typeof ioReadDir>[number];
};

function visitEntry(context: EntryContext): void {
  const { dir, entry } = context;
  const { dirs, namespace, values } = context;
  const path = join(dir, entry.name);
  if (isSearchDirectory(entry)) dirs.push(path);
  if (isMarkdownFile(entry)) valuesIn({ values, text: ioRead(path), namespace });
}

function isSearchDirectory(entry: ReturnType<typeof ioReadDir>[number]): boolean {
  if (!entry.isDirectory()) return false;
  return entry.name !== '.git' && entry.name !== 'node_modules';
}

function isMarkdownFile(entry: ReturnType<typeof ioReadDir>[number]): boolean {
  if (!entry.isFile()) return false;
  return entry.name.endsWith('.md');
}

function nextAllocationValue(values: Set<bigint>): bigint {
  return [...values].reduce((max, value) => (value > max ? value : max), 0n) + 1n;
}
