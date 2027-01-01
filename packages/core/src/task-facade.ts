/**
 * task-facade — BRO-71's discrete-work contract.
 *
 * This module is contract law only. It does not invoke bd, choose a backend,
 * resolve plugins at runtime, or migrate existing commands. Implementations
 * fill the two slots through BRO-63 setup-time resolution and return the
 * implementation-boundary envelopes defined in work-envelope.ts.
 */
import type { CommandSlotContract, QuerySlotContract } from './slot-contract.ts';
import type { Actor, ID, ImplResult } from './work-envelope.ts';

export const TASK_FACADE_SEMVER = '1.0.0';
export const TASK_COMMAND_TIMEOUT_MS = 10_000;
export const TASK_QUERY_TIMEOUT_MS = 5_000;

export type TaskType = 'task' | 'bug' | 'feature' | 'epic' | 'chore';
export type TaskStatus = 'open' | 'in_progress' | 'deferred' | 'closed';
export type TaskLinkType = 'blocks' | 'parent' | 'related' | 'duplicate' | 'supersedes';
export type CloseResolution = 'done' | 'wontdo' | 'duplicate' | 'superseded';
export type TaskPriority = 0 | 1 | 2 | 3 | 4;

/** Direction is explicit: `from` blocks `to`, `from` is parent of `to`,
 *  `from` is a duplicate of `to`, and `from` supersedes `to`. `related` is
 *  semantically undirected but stored directed. */
export interface TaskLink {
  from: ID;
  to: ID;
  type: TaskLinkType;
}

export interface Note {
  id: ID;
  actor: Actor;
  /** RFC 3339 timestamp. */
  at: string;
  body: string;
}

export interface Task {
  id: ID;
  revision: string;
  title: string;
  body?: string;
  type: TaskType;
  priority: TaskPriority;
  labels: string[];
  status: TaskStatus;
  resolution?: CloseResolution;
  assignee?: Actor;
  /** RFC 3339 timestamp for deferred work. */
  deferUntil?: string;
  /** RFC 3339 timestamp. */
  createdAt: string;
  /** RFC 3339 timestamp. */
  updatedAt: string;
  /** Exactly the edges touching this task. */
  links: TaskLink[];
  notes: Note[];
}

export interface NewTask {
  title: string;
  body?: string;
  type?: TaskType;
  priority?: TaskPriority;
  labels?: string[];
  parent?: ID;
  /** RFC 3339 timestamp. */
  deferUntil?: string;
}

/** Absent fields are unchanged; null clears nullable fields. `labels`
 *  replaces the entire set rather than patching individual entries. */
export interface TaskPatch {
  title?: string;
  body?: string | null;
  type?: TaskType;
  priority?: TaskPriority;
  labels?: string[];
  parent?: ID | null;
  deferUntil?: string | null;
}

/** Lifecycle commands are separate union members even though the spec writes
 *  them with a compact op union; the split preserves the same value space while
 *  letting TypeScript correlate delete with its distinct result type. */
export type TaskLifecycleCommand =
  | { op: 'claim'; id: ID; actor: Actor }
  | { op: 'release'; id: ID; actor: Actor }
  | { op: 'reopen'; id: ID; actor: Actor }
  | { op: 'delete'; id: ID; actor: Actor };

export type TaskCommandInput =
  | { op: 'create'; task: NewTask; actor: Actor; idempotencyKey: string }
  | { op: 'update'; id: ID; patch: TaskPatch; baseRevision: string; actor: Actor }
  | TaskLifecycleCommand
  | { op: 'close'; id: ID; resolution: CloseResolution; actor: Actor; idempotencyKey: string }
  | { op: 'comment'; id: ID; body: string; actor: Actor; idempotencyKey: string }
  | { op: 'link' | 'unlink'; link: TaskLink; actor: Actor };

export type TaskQueryInput =
  | { op: 'get'; id: ID }
  | { op: 'ready'; actor?: string; limit: number }
  | { op: 'list'; status?: TaskStatus[]; labels?: string[]; assignee?: string; limit: number }
  | { op: 'dependencies'; id: ID; direction: 'incoming' | 'outgoing' | 'both'; depth: number };

/** `dependencies` yields exactly one item of this shape: the neighborhood
 *  reachable under the operation's direction and depth rules. */
export interface TaskDependencyNeighborhood {
  nodes: ID[];
  edges: TaskLink[];
}

export type TaskCommandOp = TaskCommandInput['op'];
export type TaskQueryOp = TaskQueryInput['op'];

export type TaskDeleteResult = { id: ID };

/** Operation-to-payload contract for successful task commands. */
export interface TaskCommandOutputMap {
  create: Task;
  update: Task;
  claim: Task;
  release: Task;
  reopen: Task;
  delete: TaskDeleteResult;
  close: Task;
  comment: Task;
  link: Task;
  unlink: Task;
}

/** Operation-to-item contract for successful task queries. */
export interface TaskQueryItemMap {
  get: Task;
  ready: Task;
  list: Task;
  dependencies: TaskDependencyNeighborhood;
}

/** Successful task command payload for one operation. The default is the full union. */
export type TaskCommandOutput<Op extends TaskCommandOp = TaskCommandOp> = TaskCommandOutputMap[Op];

/** Successful task query item for one operation. The default is the full union. */
export type TaskQueryItem<Op extends TaskQueryOp = TaskQueryOp> = TaskQueryItemMap[Op];

/** Implementation-boundary results, before the facade attaches identity,
 *  backend, latency, timeout conversion, or fan-out provenance. */
export type TaskCommandImplResult<Op extends TaskCommandOp = TaskCommandOp> = ImplResult<
  TaskCommandOutput<Op>
>;
/** Successful query item list for one operation. `dependencies` is exactly one
 *  neighborhood item; task-read operations yield zero or more task rows. */
export type TaskQueryItems<Op extends TaskQueryOp = TaskQueryOp> = Op extends 'dependencies'
  ? [TaskDependencyNeighborhood]
  : Array<TaskQueryItem<Op>>;

export type TaskQueryImplResult<Op extends TaskQueryOp = TaskQueryOp> = ImplResult<{
  items: TaskQueryItems<Op>;
  nextCursor?: string;
}>;

/** Generic input keeps the operation-specific output tied to the requested operation. */
export type TaskCommandImplementation = <Input extends TaskCommandInput>(
  input: Input
) => TaskCommandImplResult<Input['op']> | Promise<TaskCommandImplResult<Input['op']>>;

/** `dependencies` returns neighborhoods; task-read operations return task rows. */
export type TaskQueryImplementation = <Input extends TaskQueryInput>(
  input: Input
) => TaskQueryImplResult<Input['op']> | Promise<TaskQueryImplResult<Input['op']>>;

/** Create defaults mandated by BRO-71: type task, priority 2, status open,
 *  and no labels. This is contract data backends must honor, not a bd fact. */
export const TASK_CREATE_DEFAULTS = Object.freeze({
  type: 'task' as TaskType,
  priority: 2 as TaskPriority,
  status: 'open' as TaskStatus,
  labels: Object.freeze([]) as readonly string[],
});

export const TASK_COMMAND_SLOT_CONTRACT: CommandSlotContract = Object.freeze({
  shape: 'command',
  id: 'task.command',
  semver: TASK_FACADE_SEMVER,
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: TASK_COMMAND_TIMEOUT_MS,
});

export const TASK_QUERY_SLOT_CONTRACT: QuerySlotContract = Object.freeze({
  shape: 'query',
  id: 'task.query',
  semver: TASK_FACADE_SEMVER,
  supportedModes: Object.freeze([
    'single',
    'multi',
  ]) as unknown as QuerySlotContract['supportedModes'],
  merge: 'tagged-union',
  timeoutMs: TASK_QUERY_TIMEOUT_MS,
  mcp: Object.freeze({ description: 'Query discrete work items and dependency state.' }),
  onError: 'fail-open-with-provenance',
});

/** The complete task-facade slot declaration, in spec-table order. */
export const TASK_SLOT_CONTRACTS = Object.freeze([
  TASK_COMMAND_SLOT_CONTRACT,
  TASK_QUERY_SLOT_CONTRACT,
]);
