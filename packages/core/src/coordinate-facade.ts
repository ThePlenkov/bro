/**
 * coordinate-facade — BRO-71's concurrent-worker orchestration contract.
 *
 * This module is contract law only. It does not implement gates, leases,
 * merge lanes, state dimensions, event dispatch, or backend selection.
 * Implementations fill the slots through setup-time resolution and return
 * implementation-boundary command envelopes.
 */
import type { CommandSlotContract, EventSlotContract } from './slot-contract.ts';
import type { Actor, ID, ImplResult, UnionToIntersection } from './work-envelope.ts';

export const COORDINATE_FACADE_SEMVER = '1.0.0';
export const COORDINATE_COMMAND_TIMEOUT_MS = 10_000;
export const COORDINATE_EVENTS_TIMEOUT_MS = 2_000;
export const COORDINATE_MIN_STATE_BYTES = 65_536;

export type GateKind = 'human' | 'timer' | 'task' | 'github_run' | 'github_pr';
export type GateStatus = 'pending' | 'satisfied' | 'failed' | 'cancelled';

export interface Gate {
  id: ID;
  kind: GateKind;
  target: Record<string, unknown>;
  status: GateStatus;
  /** RFC 3339 timestamp. */
  createdAt: string;
  detail?: Record<string, unknown>;
}

export interface Lease {
  key: string;
  owner: Actor;
  /** Decimal fencing token, strictly increasing per key. */
  token: string;
  /** RFC 3339 timestamp. */
  acquiredAt: string;
  /** RFC 3339 timestamp. */
  expiresAt: string;
}

export type MergeLease = Lease & { lane: string };

export type LeaseLiveness = 'active' | 'expired' | 'released';

/** Observational fencing metadata for lease inspection. The raw fencing
 *  token is deliberately absent: ownership operations return it only to the
 *  actor that acquired, heartbeat-renewed, or reclaimed the lease, while
 *  enumeration must not turn every observer into a release-capable caller.
 *  Only the monotonic encoding discipline is exposed; even a digest would be
 *  brute-forceable because the token space is decimal and sequential. */
export interface LeaseFencingTokenMetadata {
  redacted: true;
  /** Fencing tokens are decimal and strictly increase per key. */
  scheme: 'decimal-monotonic';
}

/** Lease truth safe for observers. It carries lifecycle and fencing metadata
 *  but never the raw token required by heartbeat/release. */
export interface LeaseInspection {
  key: string;
  owner: Actor;
  acquiredAt: string;
  expiresAt: string;
  liveness: LeaseLiveness;
  fencingToken: LeaseFencingTokenMetadata;
}

export interface LeaseListResult {
  leases: LeaseInspection[];
  /** Pass this opaque continuation token as cursor for the next page. */
  nextCursor?: string;
}

export type CoordinateEventType =
  | 'coordinate.gate_changed'
  | 'coordinate.lease_changed'
  | 'coordinate.merge_slot_changed'
  | 'coordinate.state_changed';

export interface CoordinateEvent {
  type: CoordinateEventType;
  /** RFC 3339 timestamp. */
  at: string;
  actor: Actor;
  objectId: string;
  after: unknown;
}

export type CoordinateCapabilities = {
  gateKinds: GateKind[];
  maxStateBytes: number;
};

export type CoordinateGateTransitionCommand =
  | { op: 'gate.satisfy'; id: ID; actor: Actor; reason?: string }
  | { op: 'gate.fail'; id: ID; actor: Actor; reason?: string }
  | { op: 'gate.cancel'; id: ID; actor: Actor; reason?: string };

export type CoordinateCommandInput =
  | { op: 'capabilities' }
  | {
      op: 'gate.create';
      kind: GateKind;
      target: Record<string, unknown>;
      actor: Actor;
      idempotencyKey: string;
    }
  | { op: 'gate.check'; id: ID; actor: Actor }
  | CoordinateGateTransitionCommand
  | { op: 'lease.acquire'; key: string; ttlMs: number; actor: Actor }
  | { op: 'lease.heartbeat'; key: string; token: string; ttlMs: number; actor: Actor }
  | { op: 'lease.release'; key: string; token: string; actor: Actor }
  | { op: 'lease.reclaim'; key: string; ttlMs: number; evidence: string; actor: Actor }
  | { op: 'leases.get'; key: string; actor: Actor }
  | { op: 'leases.list'; actor: Actor; limit?: number; cursor?: string }
  | { op: 'merge.acquire'; lane: string; ttlMs: number; actor: Actor }
  | { op: 'merge.heartbeat'; lane: string; token: string; ttlMs: number; actor: Actor }
  | { op: 'merge.release'; lane: string; token: string; actor: Actor }
  | { op: 'state.get'; dimension: string; key: string; actor: Actor }
  | {
      op: 'state.create';
      dimension: string;
      key: string;
      value: unknown;
      actor: Actor;
      idempotencyKey: string;
    }
  | {
      op: 'state.put';
      dimension: string;
      key: string;
      value: unknown;
      baseRevision?: string;
      actor: Actor;
    }
  | {
      op: 'state.delete';
      dimension: string;
      key: string;
      baseRevision: string;
      actor: Actor;
    };

export type CoordinateCommandOp = CoordinateCommandInput['op'];

export type LeaseReleaseResult = { key: string; released: true };
export type MergeReleaseResult = { lane: string; released: true };
export type CoordinateStateValue = { value: unknown; revision: string };
export type CoordinateStatePutResult = { revision: string };
export type CoordinateStateCreateResult = { revision: string };
export type CoordinateStateDeleteResult = { revision: string };

/** Operation-to-payload contract for successful coordinate commands. */
export interface CoordinateCommandOutputMap {
  capabilities: CoordinateCapabilities;
  'gate.create': Gate;
  'gate.check': Gate;
  'gate.satisfy': Gate;
  'gate.fail': Gate;
  'gate.cancel': Gate;
  'lease.acquire': Lease;
  'lease.heartbeat': Lease;
  'lease.release': LeaseReleaseResult;
  'lease.reclaim': Lease;
  'leases.get': LeaseInspection;
  'leases.list': LeaseListResult;
  'merge.acquire': MergeLease;
  'merge.heartbeat': MergeLease;
  'merge.release': MergeReleaseResult;
  'state.get': CoordinateStateValue;
  'state.create': CoordinateStateCreateResult;
  'state.put': CoordinateStatePutResult;
  'state.delete': CoordinateStateDeleteResult;
}

/** Successful coordinate command payload for one operation. The default is the full union. */
export type CoordinateCommandOutput<Op extends CoordinateCommandOp = CoordinateCommandOp> =
  CoordinateCommandOutputMap[Op];

/** Implementation-boundary result before facade provenance and timeout conversion. */
export type CoordinateCommandImplResult<Op extends CoordinateCommandOp = CoordinateCommandOp> =
  ImplResult<CoordinateCommandOutput<Op>>;

type CoordinateCommandImplementationSignatures = {
  [Op in CoordinateCommandOp]: <Input extends Extract<CoordinateCommandInput, { op: Op }>>(
    input: Input
  ) => CoordinateCommandImplResult<Op> | Promise<CoordinateCommandImplResult<Op>>;
};

/** One operation-specific call signature per command operation. The
 *  intersection keeps broad union-return overloads from severing the tie
 *  between an input operation and its successful payload type. */
export type CoordinateCommandImplementation = UnionToIntersection<
  CoordinateCommandImplementationSignatures[CoordinateCommandOp]
>;

export const COORDINATE_COMMAND_SLOT_CONTRACT: CommandSlotContract = Object.freeze({
  shape: 'command',
  id: 'coordinate.command',
  semver: COORDINATE_FACADE_SEMVER,
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: COORDINATE_COMMAND_TIMEOUT_MS,
});

export const COORDINATE_EVENTS_SLOT_CONTRACT: EventSlotContract = Object.freeze({
  shape: 'event',
  id: 'coordinate.events',
  semver: COORDINATE_FACADE_SEMVER,
  supportedModes: Object.freeze(['multi']) as unknown as EventSlotContract['supportedModes'],
  phases: Object.freeze(['observe']) as unknown as EventSlotContract['phases'],
  maxReentrancyDepth: 0,
  timeoutMs: COORDINATE_EVENTS_TIMEOUT_MS,
});

/** The complete coordinate-facade slot declaration, in spec-table order. */
export const COORDINATE_SLOT_CONTRACTS = Object.freeze([
  COORDINATE_COMMAND_SLOT_CONTRACT,
  COORDINATE_EVENTS_SLOT_CONTRACT,
]);
