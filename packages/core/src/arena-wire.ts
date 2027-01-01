/** arena-wire — shared bounded JSON and validation primitives for BRO-70's
 *  adapter/isolation wire contracts. This module owns no protocol policy;
 *  policy stays in the contract modules while byte decoding, ordering, and
 *  duplicate detection remain single-sourced. */
import { z } from 'zod';
import { isSha256 } from './artifact-context.ts';
import { IoFileTooLargeError, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export interface ArenaWireIssue {
  path: string;
  message: string;
}

export function compareArenaWireIssues<T extends ArenaWireIssue>(left: T, right: T): number {
  const path = comparePathBytes(left.path, right.path);
  return path !== 0 ? path : comparePathBytes(left.message, right.message);
}

export function sortedArenaWireIssues<T extends ArenaWireIssue>(issues: readonly T[]): T[] {
  return [...issues].sort(compareArenaWireIssues);
}

export function zodArenaIssues<T extends ArenaWireIssue>(
  error: z.ZodError,
  makeIssue: (path: string, message: string) => T
): T[] {
  return sortedArenaWireIssues(
    error.issues.map(row => makeIssue(row.path.map(String).join('.'), row.message))
  );
}

export function nonEmptyWellFormedArenaText(value: string): boolean {
  return value.length > 0 && wellFormedString(value);
}

export const arenaTextSchema = z
  .string()
  .refine(nonEmptyWellFormedArenaText, 'must be a non-empty well-formed string');
export const arenaSha256Schema = z.string().refine(isSha256, 'must be lowercase sha256 hex');

export function duplicateArenaValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort(comparePathBytes);
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Decode bounded bytes as strict UTF-8 JSON. The decoder preserves a BOM
 *  (`ignoreBOM: true`) so this boundary can consume exactly one leading U+FEFF
 *  explicitly rather than letting lossy decoding decide ownership silently. */
export function decodeArenaJson<T extends ArenaWireIssue>(input: {
  bytes: Buffer;
  path: string;
  makeIssue: (path: string, message: string) => T;
  invalid: (issues: readonly T[]) => never;
}): unknown {
  let text: string;
  try {
    text = UTF8_FATAL.decode(input.bytes);
  } catch {
    return input.invalid([input.makeIssue(input.path, 'must be valid UTF-8')]);
  }
  try {
    return JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text) as unknown;
  } catch {
    return input.invalid([input.makeIssue(input.path, 'must be well-formed JSON')]);
  }
}

/** Read one bounded regular JSON file. Read/resize failures are validation
 *  failures at the owning boundary; decoder failures are never caught and
 *  reclassified as I/O. */
export function readArenaJsonFile<T extends ArenaWireIssue>(input: {
  path: string;
  maxBytes: number;
  makeIssue: (path: string, message: string) => T;
  invalid: (issues: readonly T[]) => never;
}): unknown {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(input.path, { maxBytes: input.maxBytes }).bytes;
  } catch (error) {
    const message =
      error instanceof IoFileTooLargeError
        ? error.message
        : 'must be a readable bounded regular file';
    return input.invalid([input.makeIssue(input.path, message)]);
  }
  return decodeArenaJson({
    bytes,
    path: input.path,
    makeIssue: input.makeIssue,
    invalid: input.invalid,
  });
}
