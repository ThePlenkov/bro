/**
 * project-facade — BRO-71's read-mostly structural contract.
 *
 * This module is contract law only. It never creates, mutates, or closes
 * tasks, never invokes bd, and never resolves implementations at runtime.
 * Setup fills `project.query`; implementations consume this typed contract.
 */
import type { QuerySlotContract } from './slot-contract.ts';
import type { ID, ImplResult, UnionToIntersection } from './work-envelope.ts';
import type { TaskLink } from './task-facade.ts';

export const PROJECT_FACADE_SEMVER = '1.0.0';
export const PROJECT_QUERY_TIMEOUT_MS = 5_000;

/** `root` and `ids` are mutually exclusive; both absent means all visible tasks. */
export type ProjectGraphQueryInput =
  | { op: 'graph'; root?: never; ids?: never }
  | { op: 'graph'; root: ID; ids?: never }
  | { op: 'graph'; root?: never; ids: ID[] };

export type ProjectQueryInput =
  | { op: 'tree'; root?: ID; depth?: number }
  | { op: 'rollup'; root: ID }
  | ProjectGraphQueryInput
  | { op: 'blocked'; root?: ID };

/** Independent structural counts. `blocked` may overlap `inProgress`. */
export interface Rollup {
  total: number;
  closed: number;
  inProgress: number;
  blocked: number;
}

export interface ProjectNode {
  taskId: ID;
  children: ProjectNode[];
  rollup: Rollup;
}

export interface ProjectGraph {
  nodes: ID[];
  edges: TaskLink[];
  cycles: ID[][];
}

export interface BlockedAnalysis {
  blocked: Array<{ taskId: ID; blockedBy: ID[] }>;
  actionable: ID[];
}

export type ProjectQueryOp = ProjectQueryInput['op'];

/** Operation-to-item contract for successful project queries. */
export interface ProjectQueryItemMap {
  tree: ProjectNode;
  rollup: Rollup;
  graph: ProjectGraph;
  blocked: BlockedAnalysis;
}

/** Successful project query item for one operation. The default is the full union. */
export type ProjectQueryItem<Op extends ProjectQueryOp = ProjectQueryOp> = ProjectQueryItemMap[Op];

/** `tree` can yield one item per root; the other operations yield exactly
 *  one aggregate analysis item. */
export type ProjectQueryItems<Op extends ProjectQueryOp = ProjectQueryOp> = Op extends 'tree'
  ? ProjectNode[]
  : Op extends 'rollup'
    ? [Rollup]
    : Op extends 'graph'
      ? [ProjectGraph]
      : Op extends 'blocked'
        ? [BlockedAnalysis]
        : never;

/** Implementation-boundary result before facade provenance, fan-out,
 *  timeout conversion, or tagged-union assembly. */
export type ProjectQueryImplResult<Op extends ProjectQueryOp = ProjectQueryOp> = ImplResult<{
  items: ProjectQueryItems<Op>;
  nextCursor?: string;
}>;

type ProjectQueryImplementationSignatures = {
  [Op in ProjectQueryOp]: <Input extends Extract<ProjectQueryInput, { op: Op }>>(
    input: Input
  ) => ProjectQueryImplResult<Op> | Promise<ProjectQueryImplResult<Op>>;
};

/** One operation-specific call signature per query operation. The
 *  intersection keeps broad union-return overloads from severing the tie
 *  between an input operation and its successful item type. */
export type ProjectQueryImplementation = UnionToIntersection<
  ProjectQueryImplementationSignatures[ProjectQueryOp]
>;

export const PROJECT_QUERY_SLOT_CONTRACT: QuerySlotContract = Object.freeze({
  shape: 'query',
  id: 'project.query',
  semver: PROJECT_FACADE_SEMVER,
  supportedModes: Object.freeze([
    'single',
    'multi',
  ]) as unknown as QuerySlotContract['supportedModes'],
  merge: 'tagged-union',
  timeoutMs: PROJECT_QUERY_TIMEOUT_MS,
  mcp: Object.freeze({ description: 'Query project structure, rollups, graphs, and blocked work.' }),
  onError: 'fail-open-with-provenance',
});

/** The complete project-facade slot declaration, in spec-table order. */
export const PROJECT_SLOT_CONTRACTS = Object.freeze([PROJECT_QUERY_SLOT_CONTRACT]);
