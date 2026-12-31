/**
 * approval-store — BRO-66 §Distilled quarantine path. This module owns the
 * shape of `~/.local/state/bro/approved-distilled.json`:
 *
 *   { "schema": "bro.approved-distilled.v1",
 *     "approvals": { "<sha256>": { "approvedAt": "<rfc3339>",
 *                                  "approvedBy": "<identity>",
 *                                  "source": "<distillation-run-ref>" } } }
 *
 * The key is the exact artifact tree hash, so any re-distillation that
 * changes one byte re-quarantines the artifact. The store is mode 0600 and
 * outside any repository; writes are atomic replacements through the io
 * seam. Readers tolerate unknown keys everywhere for forward compatibility
 * and treat any violation of the owned shape as tamper evidence: a
 * malformed store approves nothing, never silently. The write side
 * (`grantApproval`) is the lifecycle half the tier gate does not perform —
 * it validates inputs, refuses to merge into a malformed store (overwriting
 * tamper evidence is not a recovery path), preserves unknown keys already
 * present, and re-serializes deterministically with byte-ordered keys.
 */
import { join } from 'node:path';
import { ioReadText, ioWritePrivateTextAtomic } from './io.ts';
import { broStateDir } from './modes.ts';
import { SetupResolutionError } from './setup-error.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const APPROVAL_STORE_SCHEMA = 'bro.approved-distilled.v1';

export interface ApprovalRecord {
  approvedAt: string;
  approvedBy: string;
  source: string;
}

export interface ApprovedDistilledStore {
  /** exact artifact tree hash → approval record. */
  approved: ReadonlyMap<string, ApprovalRecord>;
  /** true when the store file exists but violates the owned shape —
   *  tamper evidence; every distilled artifact is treated as unapproved. */
  malformed: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const DIGITS = new Set('0123456789');

function isDigits(value: string): boolean {
  return value.length > 0 && [...value].every(ch => DIGITS.has(ch));
}

export function isSha256Hex(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))
  );
}

type TimestampLayoutPart = { at: number; digits: number } | { at: number; char: string };

function fixedDigits(value: string, start: number, count: number): boolean {
  const part = value.slice(start, start + count);
  return part.length === count && isDigits(part);
}

function matchesLayout(value: string, layout: readonly TimestampLayoutPart[]): boolean {
  return layout.every(part =>
    'digits' in part ? fixedDigits(value, part.at, part.digits) : value[part.at] === part.char
  );
}

function numericInRange(value: string, min: number, max: number): boolean {
  const parsed = Number.parseInt(value, 10);
  return parsed >= min && parsed <= max;
}

const RFC3339_LOCAL_LAYOUT: readonly TimestampLayoutPart[] = [
  { at: 0, digits: 4 },
  { at: 4, char: '-' },
  { at: 5, digits: 2 },
  { at: 7, char: '-' },
  { at: 8, digits: 2 },
  { at: 10, char: 'T' },
  { at: 11, digits: 2 },
  { at: 13, char: ':' },
  { at: 14, digits: 2 },
  { at: 16, char: ':' },
  { at: 17, digits: 2 },
];

const RFC3339_OFFSET_LAYOUT: readonly TimestampLayoutPart[] = [
  { at: 1, digits: 2 },
  { at: 3, char: ':' },
  { at: 4, digits: 2 },
];

function validRfc3339Offset(offset: string): boolean {
  if (offset === 'Z') return true;
  if (offset.length !== 6 || !['+', '-'].includes(offset[0])) return false;
  return (
    matchesLayout(offset, RFC3339_OFFSET_LAYOUT) &&
    numericInRange(offset.slice(1, 3), 0, 23) &&
    numericInRange(offset.slice(4, 6), 0, 59)
  );
}

function validFraction(fraction: string): boolean {
  if (fraction === '') return true;
  const digits = fraction.slice(1);
  return fraction[0] === '.' && digits.length >= 1 && isDigits(digits);
}

function rfc3339Parts(value: string): { local: string; offset: string } | null {
  if (value.length < 20) return null;
  const offsetStart = value.endsWith('Z') ? value.length - 1 : value.length - 6;
  if (offsetStart < 19) return null;
  return { local: value.slice(0, offsetStart), offset: value.slice(offsetStart) };
}

function validRfc3339Local(local: string): boolean {
  return matchesLayout(local, RFC3339_LOCAL_LAYOUT) && validFraction(local.slice(19));
}

function validRfc3339Ranges(value: string): boolean {
  const ranges: [string, number, number][] = [
    [value.slice(5, 7), 1, 12],
    [value.slice(8, 10), 1, 31],
    [value.slice(11, 13), 0, 23],
    [value.slice(14, 16), 0, 59],
    [value.slice(17, 19), 0, 59],
  ];
  return ranges.every(row => numericInRange(...row));
}

function validRfc3339Day(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return Number(value.slice(8, 10)) <= (monthDays[month - 1] ?? 0);
}

/** Strict calendar-aware RFC 3339 validation — the approval timestamp is
 *  provenance evidence, so a date that cannot exist (Feb 30, hour 25) is
 *  malformation, not formatting noise. */
export function validRfc3339(value: string): boolean {
  const normalized = value.toUpperCase();
  const parts = rfc3339Parts(normalized);
  return (
    parts !== null &&
    validRfc3339Offset(parts.offset) &&
    validRfc3339Local(parts.local) &&
    validRfc3339Ranges(normalized) &&
    validRfc3339Day(normalized)
  );
}

function validApprovalRecord(value: unknown): boolean {
  if (!isObject(value)) return false;
  const approvedAt = Object.getOwnPropertyDescriptor(value, 'approvedAt')?.value;
  if (typeof approvedAt !== 'string' || !validRfc3339(approvedAt)) return false;
  return ['approvedBy', 'source'].every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    return typeof field === 'string' && field !== '';
  });
}

function validApprovalStore(value: unknown): value is { approvals: Record<string, unknown> } {
  if (!isObject(value)) return false;
  if (value.schema !== APPROVAL_STORE_SCHEMA) return false;
  if (!isObject(value.approvals)) return false;
  return Object.values(value.approvals).every(validApprovalRecord);
}

/** Consume half of the lifecycle. A missing store is an empty store — the
 *  operator has approved nothing yet, which is the expected initial state.
 *  An unreadable or malformed store approves nothing and reports the
 *  malformation so the tier gate can emit its loud warning. */
export function readApprovalStore(path: string): ApprovedDistilledStore {
  let text: string;
  try {
    text = ioReadText(path);
  } catch {
    return { approved: new Map(), malformed: false };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!validApprovalStore(parsed)) return { approved: new Map(), malformed: true };
    const approved = new Map(
      Object.entries(parsed.approvals).map(([sha256, record]) => [sha256, record as ApprovalRecord])
    );
    return { approved, malformed: false };
  } catch {
    return { approved: new Map(), malformed: true };
  }
}

/** The specced location: `~/.local/state/bro/approved-distilled.json` —
 *  machine state, outside any repository. */
export function defaultApprovalStorePath(): string {
  const state = broStateDir();
  return join(
    state ?? join(process.env.HOME ?? '', '.local', 'state', 'bro'),
    'approved-distilled.json'
  );
}

const jsonIndent = (depth: number): string => '  '.repeat(depth);

function emitJsonArray(values: unknown[], depth: number): string {
  if (values.length === 0) return '[]';
  const rows = values.map(value => `${jsonIndent(depth + 1)}${emitJsonValue(value, depth + 1)}`);
  return `[\n${rows.join(',\n')}\n${jsonIndent(depth)}]`;
}

function emitJsonObject(value: Record<string, unknown>, depth: number): string {
  const rows = Object.entries(value)
    .sort(([a], [b]) => comparePathBytes(a, b))
    .map(
      ([key, field]) =>
        `${jsonIndent(depth + 1)}${JSON.stringify(key)}: ${emitJsonValue(field, depth + 1)}`
    );
  if (rows.length === 0) return '{}';
  return `{\n${rows.join(',\n')}\n${jsonIndent(depth)}}`;
}

/** Canonical serialization — byte-sorted keys at every depth, two-space
 *  indent, trailing newline. Deterministic output keeps the store diff-able
 *  in tamper forensics: any byte noise outside the owned ordering is itself
 *  evidence. JavaScript object order is not insertion order for
 *  integer-like keys, so sorting happens at emission, never at construction. */
function emitJsonValue(value: unknown, depth: number): string {
  if (Array.isArray(value)) return emitJsonArray(value, depth);
  if (isObject(value)) return emitJsonObject(value, depth);
  return JSON.stringify(value);
}

export function serializeApprovalStore(store: Record<string, unknown>): string {
  return `${emitJsonValue(store, 0)}\n`;
}

function grantError(code: string, message: string, details: Record<string, unknown>): never {
  throw new SetupResolutionError({ code, severity: 'error', message, details });
}

function validateGrantInput(input: GrantApprovalInput): void {
  const invalid: string[] = [];
  if (!isSha256Hex(input.sha256)) invalid.push('sha256');
  if (typeof input.approvedBy !== 'string' || input.approvedBy === '') invalid.push('approvedBy');
  if (typeof input.source !== 'string' || input.source === '') invalid.push('source');
  if (input.approvedAt !== undefined && !validRfc3339(input.approvedAt)) {
    invalid.push('approvedAt');
  }
  if (invalid.length > 0) {
    grantError('trust.approval_invalid', 'approval grant input is malformed', {
      fields: invalid,
    });
  }
}

export interface GrantApprovalInput {
  /** exact artifact tree hash — the quarantine key. */
  sha256: string;
  /** operator identity recorded as provenance. */
  approvedBy: string;
  /** distillation-run reference recorded as provenance. */
  source: string;
  /** defaults to the grant time; supply only for deterministic replays. */
  approvedAt?: string;
  /** defaults to `defaultApprovalStorePath()`. */
  path?: string;
}

export interface GrantApprovalResult {
  path: string;
  record: ApprovalRecord;
}

/** Grant half of the lifecycle: record an exact-hash approval after human
 *  review. Re-approval of the same hash upserts the record. Unknown keys
 *  already present in the store survive the rewrite (forward compatibility
 *  is a round-trip obligation, not only a read posture). A malformed
 *  existing store is tamper evidence and is never overwritten — the
 *  operator must inspect and remove it by hand, so this fails loudly. */
export function grantApproval(input: GrantApprovalInput): GrantApprovalResult {
  validateGrantInput(input);
  const path = input.path ?? defaultApprovalStorePath();
  const record: ApprovalRecord = {
    approvedAt: input.approvedAt ?? new Date().toISOString(),
    approvedBy: input.approvedBy,
    source: input.source,
  };
  const existing = readApprovalStoreText(path);
  let store: Record<string, unknown> = { schema: APPROVAL_STORE_SCHEMA, approvals: {} };
  if (existing !== null) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(existing);
    } catch {
      // unparsable content falls through to the same malformed refusal.
    }
    if (!validApprovalStore(parsed)) {
      grantError(
        'trust.approval_store_invalid',
        `${path} is malformed; refusing to overwrite tamper evidence — inspect and remove it manually`,
        { path }
      );
    }
    store = parsed;
  }
  const approvals = store.approvals as Record<string, unknown>;
  approvals[input.sha256] = record;
  ioWritePrivateTextAtomic({ path, content: serializeApprovalStore(store) });
  return { path, record };
}

function readApprovalStoreText(path: string): string | null {
  try {
    return ioReadText(path);
  } catch {
    return null;
  }
}
