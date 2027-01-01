/**
 * bd-backend-workflow — BRO-71 workflow instances backed by bd kv metadata
 * plus real bd tasks for created work. bd formulas are intentionally not
 * parsed: `bro.workflow/v1` is the normalized contract, and bd is the backing
 * work store behind it.
 */
import { createHash } from 'node:crypto';
import type {
  WorkRef,
  WorkflowCommandImplementation,
  WorkflowCommandInput,
  WorkflowCommandImplResult,
  WorkflowInstance,
  WorkflowNode,
  WorkflowTemplate,
  WorkflowVarValue,
} from './workflow-facade.ts';
import type { Task, TaskLink, NewTask } from './task-facade.ts';
import type { Actor, ImplResult } from './work-envelope.ts';
import {
  appendAudit,
  canonicalInput,
  captureBackend,
  idempotent,
  lockedBackendMutation,
  need,
  property,
  readBackendStorageText,
  stableJson,
  throwBackend,
  type BdBackendContext,
  writeBackendStorageText,
} from './bd-backend-store.ts';

const INSTANCE_DIRECTORY = 'bro-facade/workflow';

export interface BdWorkflowTaskPort {
  create(task: NewTask, actor: Actor, idempotencyKey: string): ImplResult<Task>;
  link(link: TaskLink, actor: Actor): ImplResult<Task>;
  get(id: string): ImplResult<Task | undefined>;
}

interface StoredWorkflowInstance extends WorkflowInstance {
  template: WorkflowTemplate;
  createdBy: Actor;
}

interface PreparedTemplate {
  template: WorkflowTemplate;
  variables: Record<string, WorkflowVarValue>;
  hash: string;
}

function stripInstance(row: StoredWorkflowInstance): WorkflowInstance {
  return {
    id: row.id,
    templateName: row.templateName,
    templateHash: row.templateHash,
    variables: row.variables,
    status: row.status,
    nodes: structuredClone(row.nodes),
  };
}

function instanceFileName(id: string): string {
  const digest = createHash('sha256').update(id, 'utf8').digest('hex');
  return `${digest}.json`;
}

function malformedWorkflow(detail = 'expected a workflow instance'): never {
  throwBackend({
    code: 'unavailable',
    message: `workflow instance is malformed backend JSON: ${detail}`,
  });
}

function validStoredWorkflow(row: unknown, id: string): boolean {
  if (typeof row !== 'object') return false;
  if (row === null) return false;
  return property(row, 'id') === id;
}

function parseStoredInstance(text: string, id: string): StoredWorkflowInstance {
  let row: unknown;
  try {
    row = JSON.parse(text) as unknown;
  } catch (error) {
    malformedWorkflow(error instanceof Error ? error.message : String(error));
  }
  if (!validStoredWorkflow(row, id)) malformedWorkflow();
  return row as StoredWorkflowInstance;
}

function writeInstance(ctx: BdBackendContext, row: StoredWorkflowInstance): void {
  writeBackendStorageText(ctx, {
    directory: INSTANCE_DIRECTORY,
    fileName: instanceFileName(row.id),
    content: stableJson(row),
  });
}

function readStoredInstance(ctx: BdBackendContext, id: string): StoredWorkflowInstance | undefined {
  const text = readBackendStorageText(ctx, {
    directory: INSTANCE_DIRECTORY,
    fileName: instanceFileName(id),
  });
  return text === undefined ? undefined : parseStoredInstance(text, id);
}

function requireInstance(ctx: BdBackendContext, id: string): StoredWorkflowInstance {
  const row = readStoredInstance(ctx, id);
  if (row === undefined)
    throwBackend({ code: 'not_found', message: 'workflow instance was not found' });
  return row;
}

interface WorkflowAuditInput {
  op: string;
  actor: Actor;
  before: unknown;
  row: StoredWorkflowInstance;
  reason?: string;
}

function auditWorkflow(ctx: BdBackendContext, input: WorkflowAuditInput): void {
  need(
    appendAudit(ctx, {
      action: `workflow.${input.op}`,
      objectKind: 'workflow',
      objectId: input.row.id,
      actor: input.actor,
      before: input.before,
      after: stripInstance(input.row),
      reason: input.reason,
    })
  );
}

function validVariableValue(type: string, value: unknown): value is WorkflowVarValue {
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  return false;
}

function validateUnknownVariables(
  definitions: Map<string, WorkflowTemplate['variables'][string]>,
  input: Record<string, unknown>
): void {
  for (const key of Object.keys(input)) {
    if (!definitions.has(key))
      throwBackend({ code: 'invalid', message: 'unknown workflow variable' });
  }
}

function validateVariable(
  key: string,
  definition: WorkflowTemplate['variables'][string],
  input: Record<string, unknown>
): WorkflowVarValue | undefined {
  const supplied = Object.hasOwn(input, key);
  const value = supplied ? property(input, key) : definition.default;
  if (value === undefined) {
    if (definition.required)
      throwBackend({ code: 'invalid', message: 'missing required workflow variable' });
    return undefined;
  }
  if (!validVariableValue(definition.type, value)) {
    throwBackend({
      code: 'invalid',
      message: 'workflow variable has the wrong type',
    });
  }
  return value;
}

function validateVariables(
  template: WorkflowTemplate,
  input: Record<string, unknown>
): Record<string, WorkflowVarValue> {
  const definitions = new Map(Object.entries(template.variables));
  validateUnknownVariables(definitions, input);
  const values = new Map<string, WorkflowVarValue>();
  for (const [key, definition] of definitions.entries()) {
    const value = validateVariable(key, definition, input);
    if (value !== undefined) values.set(key, value);
  }
  return Object.fromEntries(values);
}

function dependencyCycle(nodes: WorkflowNode[]): boolean {
  const outgoing = new Map(nodes.map(node => [node.key, node.dependsOn]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (key: string): boolean => {
    if (done.has(key)) return false;
    if (visiting.has(key)) return true;
    visiting.add(key);
    for (const next of outgoing.get(key) ?? []) {
      if (visit(next)) return true;
    }
    visiting.delete(key);
    done.add(key);
    return false;
  };
  return nodes.some(node => visit(node.key));
}

function validateNodeKeys(template: WorkflowTemplate): Set<string> {
  const keys = new Set<string>();
  for (const node of template.nodes) {
    if (node.key === '')
      throwBackend({ code: 'invalid', message: 'workflow node keys must not be empty' });
    if (keys.has(node.key))
      throwBackend({ code: 'invalid', message: 'duplicate workflow node key' });
    keys.add(node.key);
  }
  return keys;
}

function validateDependencyKeys(template: WorkflowTemplate, keys: Set<string>): void {
  for (const node of template.nodes) {
    for (const dependency of node.dependsOn) {
      if (!keys.has(dependency)) {
        throwBackend({
          code: 'invalid',
          message: 'workflow node depends on an unknown key',
        });
      }
    }
  }
}

function validateShape(template: WorkflowTemplate): void {
  if ((template as { format: unknown }).format !== 'bro.workflow/v1') {
    throwBackend({ code: 'invalid', message: 'workflow template format must be bro.workflow/v1' });
  }
  if (template.name === '')
    throwBackend({ code: 'invalid', message: 'workflow template name must not be empty' });
  const keys = validateNodeKeys(template);
  validateDependencyKeys(template, keys);
  if (dependencyCycle(template.nodes)) {
    throwBackend({ code: 'invalid', message: 'workflow dependency graph contains a cycle' });
  }
}

function interpolationValue(values: Map<string, WorkflowVarValue>, name: string): string {
  const value = values.get(name);
  if (value === undefined)
    throwBackend({ code: 'invalid', message: 'unknown interpolation variable' });
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function interpolateText(text: string, values: Map<string, WorkflowVarValue>): string {
  let output = '';
  let index = 0;
  while (index < text.length) {
    if (text.startsWith(String.raw`\{{`, index)) {
      output += '{{';
      index += 3;
      continue;
    }
    if (!text.startsWith('{{', index)) {
      output += text.charAt(index);
      index += 1;
      continue;
    }
    const end = text.indexOf('}}', index + 2);
    if (end < 0)
      throwBackend({ code: 'invalid', message: 'unterminated workflow interpolation marker' });
    output += interpolationValue(values, text.slice(index + 2, end));
    index = end + 2;
  }
  return output;
}

function interpolateNode(node: WorkflowNode, values: Map<string, WorkflowVarValue>): WorkflowNode {
  const title = interpolateText(node.title, values);
  const body = node.body === undefined ? undefined : interpolateText(node.body, values);
  const labels = (node.labels ?? []).map(label => interpolateText(label, values));
  return { ...node, title, body, labels };
}

function templateHash(template: WorkflowTemplate): string {
  const canonical = canonicalInput(template);
  if (canonical === undefined)
    throwBackend({ code: 'invalid', message: 'workflow template is not JSON data' });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function prepareTemplate(
  template: WorkflowTemplate,
  input: Record<string, unknown>
): PreparedTemplate {
  validateShape(template);
  const variables = validateVariables(template, input);
  const values = new Map(Object.entries(variables));
  const nodes = template.nodes.map(node => interpolateNode(node, values));
  return {
    template: { ...template, name: interpolateText(template.name, values), nodes },
    variables,
    hash: templateHash(template),
  };
}

function workRef(id: string): WorkRef {
  return { backend: 'bd', id, kind: 'task' };
}

interface WorkflowRuntime {
  ctx: BdBackendContext;
  port: BdWorkflowTaskPort;
}

function createWorkflowTask(
  runtime: WorkflowRuntime,
  node: WorkflowNode,
  instanceId: string,
  actor: Actor
): Task {
  const task: NewTask = {
    title: node.title,
    type: node.type,
    priority: node.priority,
    labels: node.labels,
  };
  if (node.body !== undefined) task.body = node.body;
  return need(runtime.port.create(task, actor, `workflow:${instanceId}:${node.key}`));
}

interface NodePair {
  node: WorkflowInstance['nodes'][number];
  templateNode: WorkflowNode;
}

function requireNodePair(row: StoredWorkflowInstance, nodeKey: string): NodePair {
  const node = row.nodes.find(candidate => candidate.key === nodeKey);
  const templateNode = row.template.nodes.find(candidate => candidate.key === nodeKey);
  if (node === undefined || templateNode === undefined) {
    throwBackend({ code: 'unavailable', message: 'workflow node is missing' });
  }
  return { node, templateNode };
}

function linkDependency(
  runtime: WorkflowRuntime,
  row: StoredWorkflowInstance,
  node: NodePair,
  dependencyKey: string
): void {
  const dependency = row.nodes.find(candidate => candidate.key === dependencyKey);
  if (dependency?.work === undefined || node.node.work === undefined) {
    throwBackend({
      code: 'unavailable',
      message: 'workflow dependency has no created work',
    });
  }
  need(
    runtime.port.link(
      { from: dependency.work.id, to: node.node.work.id, type: 'blocks' },
      row.createdBy
    )
  );
}

function addDependencyEdges(
  runtime: WorkflowRuntime,
  row: StoredWorkflowInstance,
  node: NodePair
): void {
  for (const dependencyKey of node.templateNode.dependsOn) {
    linkDependency(runtime, row, node, dependencyKey);
  }
}

function createNodeWork(
  runtime: WorkflowRuntime,
  row: StoredWorkflowInstance,
  nodeKey: string
): void {
  const pair = requireNodePair(row, nodeKey);
  const created = createWorkflowTask(runtime, pair.templateNode, row.id, row.createdBy);
  pair.node.work = workRef(created.id);
  pair.node.state = 'created';
  addDependencyEdges(runtime, row, pair);
  writeInstance(runtime.ctx, row);
}

function refreshClosedNodes(port: BdWorkflowTaskPort, row: StoredWorkflowInstance): boolean {
  let changed = false;
  for (const node of row.nodes) {
    if (node.state !== 'created' || node.work === undefined) continue;
    const task = need(port.get(node.work.id));
    if (task?.status !== 'closed') continue;
    node.state = 'closed';
    changed = true;
  }
  return changed;
}

function dependenciesClosed(row: StoredWorkflowInstance, templateNode: WorkflowNode): boolean {
  return templateNode.dependsOn.every(
    key => row.nodes.find(node => node.key === key)?.state === 'closed'
  );
}

function nodeEligible(row: StoredWorkflowInstance, templateNode: WorkflowNode): boolean {
  const node = row.nodes.find(candidate => candidate.key === templateNode.key);
  if (node?.state !== 'pending') return false;
  return dependenciesClosed(row, templateNode);
}

function createEligibleNodes(runtime: WorkflowRuntime, row: StoredWorkflowInstance): boolean {
  let changed = false;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const templateNode of row.template.nodes) {
      if (!nodeEligible(row, templateNode)) continue;
      createNodeWork(runtime, row, templateNode.key);
      changed = true;
      progressed = true;
    }
  }
  return changed;
}

function finishStatus(row: StoredWorkflowInstance): void {
  if (row.status === 'cancelled') return;
  row.status = row.nodes.every(node => node.state === 'closed' || node.state === 'cancelled')
    ? 'complete'
    : 'running';
}

interface ReconciledWorkflow {
  row: StoredWorkflowInstance;
  changed: boolean;
}

function reconcile(runtime: WorkflowRuntime, row: StoredWorkflowInstance): ReconciledWorkflow {
  const before = JSON.stringify(row.nodes);
  let changed = refreshClosedNodes(runtime.port, row);
  if (row.status !== 'cancelled') {
    changed = createEligibleNodes(runtime, row) || changed;
    finishStatus(row);
  }
  writeInstance(runtime.ctx, row);
  return { row, changed: changed || before !== JSON.stringify(row.nodes) };
}

function initialWorkflowRow(
  prepared: PreparedTemplate,
  id: string,
  createdBy: Actor
): StoredWorkflowInstance {
  return {
    id,
    createdBy,
    templateName: prepared.template.name,
    templateHash: prepared.hash,
    variables: prepared.variables,
    status: 'running',
    nodes: prepared.template.nodes.map(node => ({ key: node.key, state: 'pending' })),
    template: prepared.template,
  };
}

const WORKFLOW_TASK_TYPES = new Set(['task', 'bug', 'feature', 'epic', 'chore']);

function validWorkflowPriority(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 4;
}

function validateNodeWorkShape(node: WorkflowNode): void {
  if (node.title === '') {
    throwBackend({ code: 'invalid', message: 'workflow node title must not be empty' });
  }
  if (node.type !== undefined && !WORKFLOW_TASK_TYPES.has(node.type)) {
    throwBackend({ code: 'invalid', message: 'workflow node has invalid type' });
  }
  if (node.priority !== undefined && !validWorkflowPriority(node.priority)) {
    throwBackend({ code: 'invalid', message: 'workflow node has invalid priority' });
  }
}

function validatePreparedNodes(template: WorkflowTemplate): void {
  for (const node of template.nodes) validateNodeWorkShape(node);
}

function stableInstanceId(input: Extract<WorkflowCommandInput, { op: 'instantiate' }>): string {
  const { idempotencyKey, ...canonical } = input;
  const encoded = canonicalInput({ idempotencyKey, input: canonical });
  if (encoded === undefined) {
    throwBackend({ code: 'invalid', message: 'workflow instantiate input is not JSON data' });
  }
  const digest = createHash('sha256').update(encoded, 'utf8').digest('hex');
  return `workflow-${digest}`;
}

function createInitialFrontier(runtime: WorkflowRuntime, row: StoredWorkflowInstance): void {
  for (const templateNode of row.template.nodes) {
    const node = row.nodes.find(candidate => candidate.key === templateNode.key);
    if (templateNode.dependsOn.length === 0 && node?.state === 'pending') {
      createNodeWork(runtime, row, templateNode.key);
    }
  }
}

function instantiationChanged(
  before: WorkflowInstance | undefined,
  after: WorkflowInstance
): boolean {
  if (before === undefined) return true;
  return stableJson(before) !== stableJson(after);
}

function instantiateNow(
  runtime: WorkflowRuntime,
  input: Extract<WorkflowCommandInput, { op: 'instantiate' }>
): WorkflowInstance {
  if (input.template === undefined) {
    throwBackend({
      code: 'unsupported',
      message:
        'bd workflow templateRef is backend-local and no reference installer is part of BRO-71',
    });
  }
  const prepared = prepareTemplate(input.template, input.variables);
  validatePreparedNodes(prepared.template);
  const id = stableInstanceId(input);
  const existing = readStoredInstance(runtime.ctx, id);
  const before = existing === undefined ? undefined : stripInstance(existing);
  const row = existing ?? initialWorkflowRow(prepared, id, input.actor);
  if (existing === undefined) writeInstance(runtime.ctx, row);
  createInitialFrontier(runtime, row);
  finishStatus(row);
  writeInstance(runtime.ctx, row);
  const after = stripInstance(row);
  if (instantiationChanged(before, after)) {
    auditWorkflow(runtime.ctx, { op: 'instantiate', actor: input.actor, before, row });
  }
  return after;
}

function instantiate(
  runtime: WorkflowRuntime,
  input: Extract<WorkflowCommandInput, { op: 'instantiate' }>
): ImplResult<WorkflowInstance> {
  const { idempotencyKey: _key, ...canonical } = input;
  return idempotent(runtime.ctx, {
    namespace: 'workflow.instantiate',
    key: input.idempotencyKey,
    input: canonical,
    operation: () => captureBackend(() => instantiateNow(runtime, input)),
  });
}

function statusNow(
  runtime: WorkflowRuntime,
  input: Extract<WorkflowCommandInput, { op: 'status' }>
): WorkflowInstance {
  const row = requireInstance(runtime.ctx, input.instance);
  const before = stripInstance(row);
  const reconciled = reconcile(runtime, row);
  if (reconciled.changed) {
    auditWorkflow(runtime.ctx, { op: 'status', actor: input.actor, before, row: reconciled.row });
  }
  return stripInstance(reconciled.row);
}

function cancelPendingNodes(row: StoredWorkflowInstance): void {
  if (row.status === 'cancelled') return;
  row.status = 'cancelled';
  for (const node of row.nodes) {
    if (node.state === 'pending') node.state = 'cancelled';
  }
}

function cancelNow(
  runtime: WorkflowRuntime,
  input: Extract<WorkflowCommandInput, { op: 'cancel' }>
): WorkflowInstance {
  const row = requireInstance(runtime.ctx, input.instance);
  const before = stripInstance(row);
  const reconciled = reconcile(runtime, row);
  cancelPendingNodes(reconciled.row);
  writeInstance(runtime.ctx, reconciled.row);
  auditWorkflow(runtime.ctx, {
    op: 'cancel',
    actor: input.actor,
    before,
    row: reconciled.row,
    reason: input.reason,
  });
  return stripInstance(reconciled.row);
}

function wrapWorkflow<T>(operation: () => T): ImplResult<T> {
  return captureBackend(operation);
}

type WorkflowHandler = (input: WorkflowCommandInput) => WorkflowCommandImplResult;

export function createBdWorkflowCommand(
  ctx: BdBackendContext,
  port: BdWorkflowTaskPort
): WorkflowCommandImplementation {
  const handlers = new Map<WorkflowCommandInput['op'], WorkflowHandler>([
    [
      'instantiate',
      input =>
        instantiate(
          { ctx, port },
          input as Extract<WorkflowCommandInput, { op: 'instantiate' }>
        ),
    ],
    [
      'status',
      input =>
        wrapWorkflow(() =>
          statusNow(
            { ctx, port },
            input as Extract<WorkflowCommandInput, { op: 'status' }>
          )
        ),
    ],
    [
      'cancel',
      input =>
        wrapWorkflow(() =>
          cancelNow(
            { ctx, port },
            input as Extract<WorkflowCommandInput, { op: 'cancel' }>
          )
        ),
    ],
  ]);
  const implementation = (input: WorkflowCommandInput): WorkflowCommandImplResult => {
    const handler = handlers.get(input.op);
    if (handler === undefined) {
      return captureBackend(() =>
        throwBackend({ code: 'invalid', message: 'unknown workflow command operation' })
      );
    }
    return lockedBackendMutation(ctx, () => handler(input));
  };
  return implementation as WorkflowCommandImplementation;
}
