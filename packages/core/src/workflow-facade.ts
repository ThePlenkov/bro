/**
 * workflow-facade — BRO-71's parameterized work-DAG instantiation contract.
 *
 * This module is contract law only. It does not parse bd formulas, cook or
 * pour molecules, reconcile dependencies, or choose a backend. Implementations
 * fill the slot through BRO-63 setup-time resolution and return the
 * implementation-boundary envelopes defined in work-envelope.ts. A bd formula
 * is one template encoding, never the contract and never a requirement.
 */
import type { CommandSlotContract } from './slot-contract.ts';
import type { TaskPriority, TaskType } from './task-facade.ts';
import type { Actor, ID, ImplResult, UnionToIntersection } from './work-envelope.ts';

export const WORKFLOW_FACADE_SEMVER = '1.0.0';
export const WORKFLOW_COMMAND_TIMEOUT_MS = 30_000;

export type WorkflowVarType = 'string' | 'number' | 'boolean';
export type WorkflowVarValue = string | number | boolean;
export type WorkflowTemplateFormat = 'bro.workflow/v1';
export type WorkflowInstanceStatus = 'running' | 'complete' | 'cancelled';
export type WorkflowNodeState = 'pending' | 'created' | 'closed' | 'cancelled';
export type WorkRefKind = 'task' | 'external';

export interface WorkflowVariable {
  type: WorkflowVarType;
  required: boolean;
  default?: WorkflowVarValue;
}

/** `dependsOn` names sibling node keys; an empty array is a frontier node. */
export interface WorkflowNode {
  key: string;
  title: string;
  body?: string;
  type?: TaskType;
  priority?: TaskPriority;
  labels?: string[];
  dependsOn: string[];
}

/** The normalized inline template encoding. Backend-local template references
 *  are non-portable and never use this shape. */
export interface WorkflowTemplate {
  format: WorkflowTemplateFormat;
  name: string;
  variables: Record<string, WorkflowVariable>;
  nodes: WorkflowNode[];
}

/** Portable only as provenance: cross-backend visibility is not claimed when
 *  workflow and task slots are filled by different implementations. */
export interface WorkRef {
  backend: string;
  id: ID;
  kind: WorkRefKind;
}

export interface WorkflowInstanceNode {
  key: string;
  work?: WorkRef;
  state: WorkflowNodeState;
}

export interface WorkflowInstance {
  id: ID;
  templateName: string;
  /** Lowercase hex SHA-256 of the RFC 8785 canonical JSON template before
   *  interpolation. */
  templateHash: string;
  variables: Record<string, WorkflowVarValue>;
  status: WorkflowInstanceStatus;
  nodes: WorkflowInstanceNode[];
}

interface WorkflowInstantiateBase {
  op: 'instantiate';
  variables: Record<string, unknown>;
  actor: Actor;
  idempotencyKey: string;
}

/** Exactly one of `template` or `templateRef` is present: inline templates use
 *  the normalized format while references are backend-local and non-portable.
 *  The `never` arms encode the spec's mutual exclusion — an input carrying
 *  both or neither is not representable rather than merely `invalid` at the
 *  implementation boundary. */
export type WorkflowInstantiateInput =
  | (WorkflowInstantiateBase & { template: WorkflowTemplate; templateRef?: never })
  | (WorkflowInstantiateBase & { template?: never; templateRef: string });

export type WorkflowCommandInput =
  | WorkflowInstantiateInput
  | { op: 'status'; instance: ID; actor: Actor }
  | { op: 'cancel'; instance: ID; actor: Actor; reason?: string };

export type WorkflowCommandOp = WorkflowCommandInput['op'];

/** Operation-to-payload contract for successful workflow commands: all three
 *  commands return the current WorkflowInstance after reconciliation. */
export interface WorkflowCommandOutputMap {
  instantiate: WorkflowInstance;
  status: WorkflowInstance;
  cancel: WorkflowInstance;
}

/** Successful workflow command payload for one operation. The default is the full union. */
export type WorkflowCommandOutput<Op extends WorkflowCommandOp = WorkflowCommandOp> =
  WorkflowCommandOutputMap[Op];

/** Implementation-boundary result before facade provenance and timeout conversion. */
export type WorkflowCommandImplResult<Op extends WorkflowCommandOp = WorkflowCommandOp> =
  ImplResult<WorkflowCommandOutput<Op>>;

type WorkflowCommandImplementationSignatures = {
  [Op in WorkflowCommandOp]: <Input extends Extract<WorkflowCommandInput, { op: Op }>>(
    input: Input
  ) => WorkflowCommandImplResult<Op> | Promise<WorkflowCommandImplResult<Op>>;
};

/** One operation-specific call signature per command operation. The
 *  intersection keeps broad union-return overloads from severing the tie
 *  between an input operation and its successful payload type. */
export type WorkflowCommandImplementation = UnionToIntersection<
  WorkflowCommandImplementationSignatures[WorkflowCommandOp]
>;

export const WORKFLOW_COMMAND_SLOT_CONTRACT: CommandSlotContract = Object.freeze({
  shape: 'command',
  id: 'workflow.command',
  semver: WORKFLOW_FACADE_SEMVER,
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: WORKFLOW_COMMAND_TIMEOUT_MS,
});

/** The complete workflow-facade slot declaration, in spec-table order. */
export const WORKFLOW_SLOT_CONTRACTS = Object.freeze([WORKFLOW_COMMAND_SLOT_CONTRACT]);
