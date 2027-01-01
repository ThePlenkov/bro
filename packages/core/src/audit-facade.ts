/**
 * audit-facade — BRO-71's provenance and history read contract.
 *
 * This module is contract law only. It is query-only: it creates no
 * storage-administration or log-management API, and events are append-only —
 * never rewritten or deleted through this facade. Ordering is guaranteed only
 * within one source; cross-source correlation uses timestamps and object ids,
 * never an invented total order. Implementations fill the slot through BRO-63
 * setup-time resolution and return implementation-boundary envelopes.
 */
import type { QuerySlotContract } from './slot-contract.ts';
import type { Actor, ID, ImplResult } from './work-envelope.ts';

export const AUDIT_FACADE_SEMVER = '1.0.0';
export const AUDIT_QUERY_TIMEOUT_MS = 5_000;

export type AuditObjectKind =
  | 'task'
  | 'gate'
  | 'lease'
  | 'merge_slot'
  | 'state'
  | 'workflow'
  | 'memory';

export interface AuditObjectRef {
  kind: AuditObjectKind;
  id: ID;
}

export interface AuditEventDetails {
  before?: unknown;
  after?: unknown;
  reason?: string;
  [key: string]: unknown;
}

export interface AuditEvent {
  id: ID;
  /** RFC 3339 timestamp. */
  at: string;
  sequence?: number;
  actor: Actor;
  /** `<facade>.<op>` for facade-mediated mutations. */
  action: string;
  object: AuditObjectRef;
  details: AuditEventDetails;
  nativeEventId?: string;
}

/** `tail` treats `since` as inclusive and `until` as exclusive; both are
 *  RFC 3339 timestamps. Within each source, returned array order is
 *  authoritative backend/journal order. `history` returns the object event
 *  sequence; `provenance` returns that sequence with backend/native identity
 *  details. */
export type AuditQueryInput =
  | {
      op: 'tail';
      since?: string;
      until?: string;
      actions?: string[];
      objectKind?: AuditObjectKind;
      objectId?: ID;
      limit: number;
    }
  | { op: 'history' | 'provenance'; objectKind: AuditObjectKind; objectId: ID; limit: number };

export type AuditQueryOp = AuditQueryInput['op'];

/** Every audit query operation yields zero or more AuditEvent items. */
export type AuditQueryItems = AuditEvent[];

export type AuditQueryImplResult = ImplResult<{
  items: AuditQueryItems;
  nextCursor?: string;
}>;

/** Query implementations yield the same event item type for every operation,
 *  so one signature covers the full input union. */
export type AuditQueryImplementation = <Input extends AuditQueryInput>(
  input: Input
) => AuditQueryImplResult | Promise<AuditQueryImplResult>;

export const AUDIT_QUERY_SLOT_CONTRACT: QuerySlotContract = Object.freeze({
  shape: 'query',
  id: 'audit.query',
  semver: AUDIT_FACADE_SEMVER,
  supportedModes: Object.freeze([
    'single',
    'multi',
  ]) as unknown as QuerySlotContract['supportedModes'],
  merge: 'tagged-union',
  timeoutMs: AUDIT_QUERY_TIMEOUT_MS,
  mcp: Object.freeze({ description: 'Query audit records and implementation provenance.' }),
  onError: 'fail-open-with-provenance',
});

/** The complete audit-facade slot declaration, in spec-table order. */
export const AUDIT_SLOT_CONTRACTS = Object.freeze([AUDIT_QUERY_SLOT_CONTRACT]);
