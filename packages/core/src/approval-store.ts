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
 * it validates inputs, holds a cross-process lock over the read-merge-write
 * so overlapping grants cannot drop each other, refuses to merge into a
 * malformed or unreadable store (overwriting tamper evidence is not a
 * recovery path), preserves unknown keys already present — including
 * unknown fields inside an re-approved record — and re-serializes
 * deterministically with byte-ordered keys.
 *
 * Every zod schema is constructed inside the function that uses it: the
 * module must stay side-effect-free so bundlers can tree-shake it — and
 * the zod dependency with it — out of plugin artifacts whose surface never
 * calls the approval lifecycle.
 */
import { join } from 'node:path';
import { z } from 'zod';
import { canonicalJson } from './bro-lock.ts';
import { withFileLock } from './filelock.ts';
import { ioReadText, ioWritePrivateTextAtomic } from './io.ts';
import { broStateDir } from './modes.ts';
import { SetupResolutionError } from './setup-error.ts';

export const APPROVAL_STORE_SCHEMA = 'bro.approved-distilled.v1';

export interface ApprovalRecord {
  approvedAt: string;
  approvedBy: string;
  source: string;
}

export interface ApprovedDistilledStore {
  /** exact artifact tree hash → approval record. */
  approved: ReadonlyMap<string, ApprovalRecord>;
  /** true when the store file exists but violates the owned shape or cannot
   *  be read — tamper evidence; every distilled artifact is treated as
   *  unapproved. */
  malformed: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** RFC 3339 itself permits lowercase `t`/`z`; the ISO validator is strict
 *  about case, so normalization happens before the calendar-aware parse.
 *  zod's datetime is exact about impossible dates (Feb 30, hour 25) —
 *  the approval timestamp is provenance evidence, so a date that cannot
 *  exist is malformation, not formatting noise. */
export function validRfc3339(value: string): boolean {
  return z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success;
}

export function isSha256Hex(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))
  );
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

/** Loose objects are the forward-compatibility contract: readers tolerate
 *  unknown keys at every level, and only the owned fields are validated. */
function validApprovalStore(value: unknown): boolean {
  const record = z.looseObject({
    approvedAt: z.string().refine(validRfc3339, 'must be a valid RFC 3339 timestamp'),
    approvedBy: z.string().min(1),
    source: z.string().min(1),
  });
  const store = z.looseObject({
    schema: z.literal(APPROVAL_STORE_SCHEMA),
    approvals: z.record(z.string(), record),
  });
  return store.safeParse(value).success;
}

type StoreTextRead =
  { kind: 'missing' } | { kind: 'ok'; text: string } | { kind: 'error'; message: string };

/** Only a genuinely absent store (ENOENT/ENOTDIR) is `missing`. Every other
 *  read failure — permissions, a directory squatting on the path, IO noise —
 *  is evidence: consume treats it as malformation, grant refuses to
 *  overwrite bytes it cannot account for. */
function readStoreText(path: string): StoreTextRead {
  try {
    return { kind: 'ok', text: ioReadText(path) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'error', message: (err as Error).message };
  }
}

/** Consume half of the lifecycle. A missing store is an empty store — the
 *  operator has approved nothing yet, which is the expected initial state.
 *  An unreadable or malformed store approves nothing and reports the
 *  malformation so the tier gate can emit its loud warning. */
export function readApprovalStore(path: string): ApprovedDistilledStore {
  const read = readStoreText(path);
  if (read.kind === 'missing') return { approved: new Map(), malformed: false };
  if (read.kind === 'error') return { approved: new Map(), malformed: true };
  try {
    const parsed: unknown = JSON.parse(read.text);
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

/** Canonical serialization — the same byte-ordered emission the lockfile
 *  uses, sorted keys at every depth including integer-like keys, which
 *  `JSON.stringify` object order would silently reorder. Deterministic
 *  output keeps the store diff-able in tamper forensics: byte noise outside
 *  the owned ordering is itself evidence. */
export function serializeApprovalStore(store: Record<string, unknown>): string {
  return `${canonicalJson(store)}\n`;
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
    ['approvedBy', nonEmpty(input.approvedBy)],
    ['source', nonEmpty(input.source)],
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

function existingStore(read: StoreTextRead, path: string): Record<string, unknown> {
  if (read.kind === 'missing') return { schema: APPROVAL_STORE_SCHEMA, approvals: {} };
  if (read.kind === 'error') {
    refuse({
      code: 'trust.approval_store_unreadable',
      message: `${path} cannot be read — refusing to overwrite bytes that cannot be accounted for: ${read.message}`,
      details: { path },
    });
  }
  return mergeIntoStore({ text: read.text, path });
}

/** Re-approval upserts the owned fields over the existing record rather
 *  than replacing it: unknown fields written by a newer version survive,
 *  the same round-trip obligation the store level carries. */
function mergeRecord(
  approvals: Record<string, unknown>,
  sha256: string,
  record: ApprovalRecord
): void {
  // validated lowercase hex keys cannot be magic proto-mutation names, and
  // the descriptor/defineProperty pair is the repo's object-injection seam
  // for dynamic-key stores regardless.
  const prior = Object.getOwnPropertyDescriptor(approvals, sha256)?.value;
  const merged = { ...(isObject(prior) ? prior : {}), ...record };
  Object.defineProperty(approvals, sha256, {
    value: merged,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function writeGrant(input: GrantApprovalInput, path: string): GrantApprovalResult {
  const record: ApprovalRecord = {
    approvedAt: input.approvedAt ?? new Date().toISOString(),
    approvedBy: input.approvedBy,
    source: input.source,
  };
  // the store is read inside the lock — a read taken before acquisition
  // would merge against state a concurrent grant has already replaced.
  const store = existingStore(readStoreText(path), path);
  mergeRecord(store.approvals as Record<string, unknown>, input.sha256, record);
  ioWritePrivateTextAtomic({ path, content: serializeApprovalStore(store) });
  return { path, record };
}

/** Grant half of the lifecycle: record an exact-hash approval after human
 *  review. Re-approval of the same hash upserts the record. Unknown keys
 *  already present in the store survive the rewrite (forward compatibility
 *  is a round-trip obligation, not only a read posture). A malformed or
 *  unreadable existing store is tamper evidence and is never overwritten —
 *  the operator must inspect and remove it by hand, so this fails loudly.
 *  The read-merge-write runs under a cross-process file lock: overlapping
 *  grants serialize instead of the last rename silently dropping the
 *  other's approval. */
export function grantApproval(input: GrantApprovalInput): GrantApprovalResult {
  validateGrantInput(input);
  const path = input.path ?? defaultApprovalStorePath();
  return withFileLock(`${path}.lock`, () => writeGrant(input, path), {
    label: 'approved-distilled.json lock',
  });
}
