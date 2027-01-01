/**
 * memory-facade — BRO-71's durable recall and small key-value state contract.
 *
 * This module is contract law only. It does not choose a write store, fan a
 * query out across sources, or resolve implementations at runtime. The
 * resolution is fixed by the spec: `memory.write` is a single slot — one
 * configured write store — while `memory.query` is multi-capable fan-out
 * across several sources with provenance. The facade never silently adds the
 * write backend to query fan-out, and `memory.write` never writes lesson or
 * drill state. Implementations fill the slots through BRO-63 setup-time
 * resolution and return implementation-boundary envelopes.
 */
import type { CommandSlotContract, QuerySlotContract } from './slot-contract.ts';
import type { Actor, ID, ImplResult, UnionToIntersection } from './work-envelope.ts';

export const MEMORY_FACADE_SEMVER = '1.0.0';
export const MEMORY_WRITE_TIMEOUT_MS = 5_000;
export const MEMORY_QUERY_TIMEOUT_MS = 5_000;

export type MemoryScope = 'global' | 'project' | 'local' | 'session';
export type MemoryKind = 'note' | 'kv' | 'episode' | 'lesson';
/** `remember` accepts only writable kinds; `lesson` is reserved for read-only
 *  query providers. */
export type WritableMemoryKind = 'note' | 'kv' | 'episode';
export type MemoryMatchMode = 'substring' | 'semantic';

export interface MemoryRecord {
  id: ID;
  revision: string;
  key?: string;
  kind: MemoryKind;
  content: string;
  tags: string[];
  scope: MemoryScope;
  /** RFC 3339 timestamp. */
  createdAt: string;
  /** RFC 3339 timestamp. */
  updatedAt: string;
  /** RFC 3339 timestamp; presence is tombstone state, never deletion. */
  forgottenAt?: string;
}

interface MemoryRememberBase {
  op: 'remember';
  content: string;
  tags?: string[];
  scope: MemoryScope;
  actor: Actor;
  idempotencyKey: string;
}

/** `baseRevision` compare-and-swaps and is valid only for an existing keyed
 *  record, so it cannot be carried without a key. */
interface MemoryRememberKeyed {
  key: string;
  baseRevision?: string;
}

interface MemoryRememberKeyless {
  key?: never;
  baseRevision?: never;
}

/** `remember` is upsert when `key` is present and create otherwise. Keys are
 *  unique within `(scope,key)`, not globally. The discriminated union encodes
 *  two spec rules: `kv` requires `key`, and `baseRevision` is valid only on a
 *  keyed record — a keyless kv write or a keyless compare-and-swap is not
 *  representable rather than merely invalid at runtime. */
export type MemoryRememberInput =
  | (MemoryRememberBase & { kind: 'kv' } & MemoryRememberKeyed)
  | (MemoryRememberBase & { kind: 'note' | 'episode' } & MemoryRememberKeyed)
  | (MemoryRememberBase & { kind: 'note' | 'episode' } & MemoryRememberKeyless);

export type MemoryWriteInput =
  | MemoryRememberInput
  | { op: 'forget'; id: ID; actor: Actor; reason?: string };

/** Forgotten records are invisible to every query unless `includeForgotten`
 *  is true. Default recall is case-insensitive substring matching over `key`,
 *  `content`, and `tags`, ordered by `updatedAt` descending then `id`
 *  ascending. Tag filters are conjunctive and kind filters are a union.
 *  `semantic` is optional; unsupported providers return `unsupported`. */
export type MemoryQueryInput =
  | { op: 'get'; id: ID; includeForgotten?: boolean }
  | { op: 'get-key'; key: string; scope?: MemoryScope; includeForgotten?: boolean }
  | {
      op: 'recall';
      text: string;
      match?: MemoryMatchMode;
      kinds?: MemoryKind[];
      tags?: string[];
      scope?: MemoryScope;
      includeForgotten?: boolean;
      limit: number;
    };

export type MemoryWriteOp = MemoryWriteInput['op'];
export type MemoryQueryOp = MemoryQueryInput['op'];

/** Operation-to-payload contract for successful memory writes: both operations
 *  return the written or tombstoned MemoryRecord. */
export interface MemoryWriteOutputMap {
  remember: MemoryRecord;
  forget: MemoryRecord;
}

/** Successful memory write payload for one operation. The default is the full union. */
export type MemoryWriteOutput<Op extends MemoryWriteOp = MemoryWriteOp> = MemoryWriteOutputMap[Op];

/** Implementation-boundary result before facade provenance and timeout conversion. */
export type MemoryWriteImplResult<Op extends MemoryWriteOp = MemoryWriteOp> = ImplResult<
  MemoryWriteOutput<Op>
>;

/** Every memory query operation yields zero or more MemoryRecord items. */
export type MemoryQueryItems = MemoryRecord[];

export type MemoryQueryImplResult = ImplResult<{
  items: MemoryQueryItems;
  nextCursor?: string;
}>;

type MemoryWriteImplementationSignatures = {
  [Op in MemoryWriteOp]: <Input extends Extract<MemoryWriteInput, { op: Op }>>(
    input: Input
  ) => MemoryWriteImplResult<Op> | Promise<MemoryWriteImplResult<Op>>;
};

/** One operation-specific call signature per write operation. The
 *  intersection keeps broad union-return overloads from severing the tie
 *  between an input operation and its successful payload type. */
export type MemoryWriteImplementation = UnionToIntersection<
  MemoryWriteImplementationSignatures[MemoryWriteOp]
>;

/** Query implementations yield the same record item type for every operation,
 *  so one signature covers the full input union. */
export type MemoryQueryImplementation = <Input extends MemoryQueryInput>(
  input: Input
) => MemoryQueryImplResult | Promise<MemoryQueryImplResult>;

export const MEMORY_WRITE_SLOT_CONTRACT: CommandSlotContract = Object.freeze({
  shape: 'command',
  id: 'memory.write',
  semver: MEMORY_FACADE_SEMVER,
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: MEMORY_WRITE_TIMEOUT_MS,
});

export const MEMORY_QUERY_SLOT_CONTRACT: QuerySlotContract = Object.freeze({
  shape: 'query',
  id: 'memory.query',
  semver: MEMORY_FACADE_SEMVER,
  supportedModes: Object.freeze([
    'single',
    'multi',
  ]) as unknown as QuerySlotContract['supportedModes'],
  merge: 'tagged-union',
  timeoutMs: MEMORY_QUERY_TIMEOUT_MS,
  mcp: Object.freeze({ description: 'Query durable memory records across resolved providers.' }),
  onError: 'fail-open-with-provenance',
});

/** The complete memory-facade slot declaration, in spec-table order. */
export const MEMORY_SLOT_CONTRACTS = Object.freeze([
  MEMORY_WRITE_SLOT_CONTRACT,
  MEMORY_QUERY_SLOT_CONTRACT,
]);
