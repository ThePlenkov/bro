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
import { z } from 'zod';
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

/** RFC 3339 itself permits lowercase `t`/`z`; the ISO validator is strict
 *  about case, so normalization happens before the calendar-aware parse.
 *  zod's datetime is exact about impossible dates (Feb 30, hour 25) —
 *  the approval timestamp is provenance evidence, so a date that cannot
 *  exist is malformation, not formatting noise. */
const isoDateTime = z.iso.datetime({ offset: true });

export function validRfc3339(value: string): boolean {
  return isoDateTime.safeParse(value.toUpperCase()).success;
}

export function isSha256Hex(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))
  );
}

const nonEmptyString = z.string().min(1);

/** Loose objects are the forward-compatibility contract: readers tolerate
 *  unknown keys at every level, and only the owned fields are validated. */
const approvalRecordSchema = z.looseObject({
  approvedAt: z.string().refine(validRfc3339, 'must be a valid RFC 3339 timestamp'),
  approvedBy: nonEmptyString,
  source: nonEmptyString,
});

const approvalStoreSchema = z.looseObject({
  schema: z.literal(APPROVAL_STORE_SCHEMA),
  approvals: z.record(z.string(), approvalRecordSchema),
});

function validApprovalStore(value: unknown): boolean {
  return approvalStoreSchema.safeParse(value).success;
}

/** Consume half of the lifecycle. A missing store is an empty store — the
 *  operator has approved nothing yet, which is the expected initial state.
 *  An unreadable or malformed store approves nothing and reports the
 *  malformation so the tier gate can emit its loud warning. */
export function readApprovalStore(path: string): ApprovedDistilledStore {
  const text = readApprovalStoreText(path);
  if (text === null) return { approved: new Map(), malformed: false };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!validApprovalStore(parsed)) return { approved: new Map(), malformed: true };
    const approvals = (parsed as { approvals: Record<string, ApprovalRecord> }).approvals;
    return { approved: new Map(Object.entries(approvals)), malformed: false };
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

/** Recursively re-key plain objects into UTF-8 byte order so emission is
 *  deterministic. Array order is semantics and is never touched. Sha256
 *  keys are 64 characters — far outside the integer-like range JavaScript
 *  reorders — so insertion order survives `JSON.stringify` for every key
 *  this store can legitimately carry. */
function sortedForCanon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedForCanon);
  if (!isObject(value)) return value;
  const entries = Object.entries(value).sort(([a], [b]) => comparePathBytes(a, b));
  return Object.fromEntries(entries.map(([key, field]) => [key, sortedForCanon(field)]));
}

/** Canonical serialization — byte-sorted keys at every depth, two-space
 *  indent, trailing newline. Deterministic output keeps the store diff-able
 *  in tamper forensics: byte noise outside the owned ordering is itself
 *  evidence. */
export function serializeApprovalStore(store: Record<string, unknown>): string {
  return `${JSON.stringify(sortedForCanon(store), null, 2)}\n`;
}

interface ApprovalFault {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

function refuse(fault: ApprovalFault): never {
  throw new SetupResolutionError({
    code: fault.code,
    severity: 'error',
    message: fault.message,
    details: fault.details,
  });
}

function validateGrantInput(input: GrantApprovalInput): void {
  const checks: [field: string, ok: boolean][] = [
    ['sha256', isSha256Hex(input.sha256)],
    ['approvedBy', nonEmptyString.safeParse(input.approvedBy).success],
    ['source', nonEmptyString.safeParse(input.source).success],
    ['approvedAt', input.approvedAt === undefined || validRfc3339(input.approvedAt)],
  ];
  const invalid = checks.flatMap(([field, ok]) => (ok ? [] : [field]));
  if (invalid.length > 0) {
    refuse({
      code: 'trust.approval_invalid',
      message: 'approval grant input is malformed',
      details: { fields: invalid },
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

function mergeIntoStore(existing: { text: string; path: string }): Record<string, unknown> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(existing.text);
  } catch {
    // unparsable content falls through to the same malformed refusal.
  }
  if (!validApprovalStore(parsed)) {
    refuse({
      code: 'trust.approval_store_invalid',
      message: `${existing.path} is malformed; refusing to overwrite tamper evidence — inspect and remove it manually`,
      details: { path: existing.path },
    });
  }
  return parsed as Record<string, unknown>;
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
  const store =
    existing === null
      ? { schema: APPROVAL_STORE_SCHEMA, approvals: {} }
      : mergeIntoStore({ text: existing, path });
  (store.approvals as Record<string, unknown>)[input.sha256] = record;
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
