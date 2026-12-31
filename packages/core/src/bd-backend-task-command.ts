/**
 * bd-backend-task-command — mutating BRO-71 task commands backed by bd's
 * native issue operations. Shared materialization lives in bd-backend-task;
 * this module owns validation, atomic bd invocation, metadata, and audit.
 */
import type {
  CloseResolution,
  NewTask,
  Task,
  TaskCommandImplementation,
  TaskCommandInput,
  TaskCommandImplResult,
  TaskLink,
  TaskPatch,
} from './task-facade.ts';
import type { Actor, ImplResult } from './work-envelope.ts';
import {
  appendAudit,
  arrayValue,
  bdCommandFailure,
  captureBackend,
  failureResult,
  idempotent,
  lockedBackendMutation,
  need,
  property,
  runBd,
  stringValue,
  throwBackend,
  type BdBackendContext,
} from './bd-backend-store.ts';
import {
  collectRawRows,
  linkKey,
  readTaskMeta,
  scanBdTasks,
  writeTaskMeta,
  type TaskMeta,
  type TaskScan,
} from './bd-backend-task.ts';

interface TaskLookup {
  scan: TaskScan;
  task: Task;
}

interface TaskAuditInput {
  op: string;
  id: string;
  actor: Actor;
  before: unknown;
  after: unknown;
  reason?: string;
}

function requireScan(ctx: BdBackendContext): TaskScan {
  return need(scanBdTasks(ctx));
}

function requireTaskScan(ctx: BdBackendContext, id: string): TaskLookup {
  const scan = requireScan(ctx);
  const task = scan.tasks.find(row => row.id === id);
  if (task === undefined) throwBackend({ code: 'not_found', message: 'task was not found' });
  return { scan, task };
}

function auditTask(ctx: BdBackendContext, input: TaskAuditInput): void {
  need(
    appendAudit(ctx, {
      action: `task.${input.op}`,
      objectKind: 'task',
      objectId: input.id,
      actor: input.actor,
      before: input.before,
      after: input.after,
      reason: input.reason,
    })
  );
}

interface MutationFinishInput {
  op: string;
  id: string;
  actor: Actor;
  before: unknown;
  reason?: string;
}

function finishMutation(ctx: BdBackendContext, input: MutationFinishInput): Task {
  const after = requireTaskScan(ctx, input.id).task;
  auditTask(ctx, { ...input, after });
  return after;
}

interface NativeTaskMutation extends MutationFinishInput {
  args: string[];
  metadata?: () => void;
}

function performNativeMutation(ctx: BdBackendContext, input: NativeTaskMutation): Task {
  runBdOrThrow(ctx, input.args);
  input.metadata?.();
  return finishMutation(ctx, input);
}

function mutateTaskMeta(
  ctx: BdBackendContext,
  id: string,
  mutation: (meta: TaskMeta) => void
): void {
  const existing = need(readTaskMeta(ctx, id));
  const meta = existing ?? { id, noteActors: [] };
  mutation(meta);
  need(writeTaskMeta(ctx, meta));
}

function idempotently<Input extends { idempotencyKey: string }, Output>(
  ctx: BdBackendContext,
  namespace: string,
  input: Input,
  operation: () => Output
): ImplResult<Output> {
  const { idempotencyKey: _key, ...canonical } = input;
  return idempotent(ctx, {
    namespace,
    key: input.idempotencyKey,
    input: canonical,
    operation: () => captureBackend(operation),
  });
}

function runBdOrThrow(ctx: BdBackendContext, args: string[]): void {
  const result = runBd(ctx, args);
  if (result.code === 0) return;
  need<never>(bdCommandFailure<never>(result));
}

function createArgs(task: NewTask): string[] {
  const args = [
    'create',
    '--title',
    task.title,
    '--type',
    task.type ?? 'task',
    '--priority',
    String(task.priority ?? 2),
  ];
  if (task.body !== undefined) args.push('--description', task.body);
  if (task.parent !== undefined) args.push('--parent', task.parent);
  if (task.deferUntil !== undefined) args.push('--defer', task.deferUntil);
  return args;
}

function parseCreatedId(output: unknown): string | undefined {
  return stringValue(property(output, 'id'));
}

function parseCreatedJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throwBackend({ code: 'unavailable', message: 'bd create returned malformed JSON' });
  }
}

function setLabels(ctx: BdBackendContext, id: string, labels: string[]): void {
  if (labels.length === 0) return;
  const args = ['update', id];
  for (const label of labels) args.push('--add-label', label);
  runBdOrThrow(ctx, args);
}

function requireExistingParent(ctx: BdBackendContext, parent: string): void {
  const scan = requireScan(ctx);
  if (!scan.tasks.some(task => task.id === parent)) {
    throwBackend({ code: 'not_found', message: 'parent task was not found' });
  }
}

function executeCreate(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'create' }>
): string {
  const created = runBd(ctx, [...createArgs(input.task), '--actor', input.actor.id, '--json']);
  if (created.code !== 0) need<never>(bdCommandFailure<never>(created));
  const id = parseCreatedId(parseCreatedJson(created.out));
  if (id === undefined)
    throwBackend({ code: 'unavailable', message: 'bd create returned no task id' });
  return id;
}

function createTaskDirect(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'create' }>
): Task {
  if (input.task.title === '')
    throwBackend({ code: 'invalid', message: 'task title must not be empty' });
  if (input.task.parent !== undefined) requireExistingParent(ctx, input.task.parent);
  const id = executeCreate(ctx, input);
  setLabels(ctx, id, input.task.labels ?? []);
  return finishMutation(ctx, { op: 'create', id, actor: input.actor, before: undefined });
}

function labelPatchArgs(labels: string[]): string[] {
  if (labels.length === 0) return ['--set-labels', ''];
  return labels.flatMap(label => ['--set-labels', label]);
}

function patchScalar(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

const PATCH_ENCODERS: readonly { key: keyof TaskPatch; encode: (value: unknown) => string[] }[] = [
  { key: 'title', encode: value => ['--title', patchScalar(value)] },
  {
    key: 'body',
    encode: value => [
      '--description',
      value === null ? '' : patchScalar(value),
      '--allow-empty-description',
    ],
  },
  { key: 'type', encode: value => ['--type', patchScalar(value)] },
  { key: 'priority', encode: value => ['--priority', patchScalar(value)] },
  { key: 'parent', encode: value => ['--parent', value === null ? '' : patchScalar(value)] },
  { key: 'deferUntil', encode: value => ['--defer', value === null ? '' : patchScalar(value)] },
  { key: 'labels', encode: value => labelPatchArgs(value as string[]) },
];

function patchArgs(patch: TaskPatch): string[] {
  const args: string[] = [];
  for (const encoder of PATCH_ENCODERS) {
    const value = patch[encoder.key];
    if (value !== undefined) args.push(...encoder.encode(value));
  }
  return args;
}

function validateParentPatch(
  scan: TaskScan,
  input: Extract<TaskCommandInput, { op: 'update' }>
): void {
  const parent = input.patch.parent;
  if (parent === undefined || parent === null) return;
  if (!scan.tasks.some(task => task.id === parent)) {
    throwBackend({ code: 'not_found', message: 'parent task was not found' });
  }
  validateLinkShape(scan, { from: parent, to: input.id, type: 'parent' }, true);
}

function validateRevision(before: Task, input: Extract<TaskCommandInput, { op: 'update' }>): void {
  if (before.revision === input.baseRevision) return;
  throwBackend({
    code: 'conflict.revision',
    message: 'task revision does not match baseRevision',
  });
}

function updateTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'update' }>
): Task {
  const found = requireTaskScan(ctx, input.id);
  validateRevision(found.task, input);
  validateParentPatch(found.scan, input);
  const args = patchArgs(input.patch);
  if (args.length === 0) return found.task;
  runBdOrThrow(ctx, ['update', input.id, ...args, '--actor', input.actor.id]);
  return finishMutation(ctx, {
    op: 'update',
    id: input.id,
    actor: input.actor,
    before: found.task,
  });
}

function sameActor(left: Actor | undefined, right: Actor): boolean {
  return left?.kind === right.kind && left.id === right.id;
}

function writeAssigneeMeta(ctx: BdBackendContext, id: string, actor: Actor | undefined): void {
  mutateTaskMeta(ctx, id, meta => {
    if (actor === undefined) delete meta.assigneeActor;
    else meta.assigneeActor = actor;
  });
}

function alreadyClaimedBy(task: Task, actor: Actor): boolean {
  return task.status === 'in_progress' && sameActor(task.assignee, actor);
}

function validateClaim(before: Task, input: Extract<TaskCommandInput, { op: 'claim' }>): void {
  if (before.status !== 'open') {
    throwBackend({ code: 'conflict.claimed', message: 'task is not open' });
  }
  if (before.assignee !== undefined) {
    throwBackend({ code: 'conflict.claimed', message: 'task is already assigned' });
  }
}

function claimTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'claim' }>
): Task {
  const before = requireTaskScan(ctx, input.id).task;
  if (alreadyClaimedBy(before, input.actor)) return before;
  validateClaim(before, input);
  return performNativeMutation(ctx, {
    op: 'claim',
    id: input.id,
    actor: input.actor,
    before,
    args: ['update', input.id, '--claim', '--actor', input.actor.id],
    metadata: () => {
      writeAssigneeMeta(ctx, input.id, input.actor);
    },
  });
}

function releaseTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'release' }>
): Task {
  const before = requireTaskScan(ctx, input.id).task;
  if (!sameActor(before.assignee, input.actor)) {
    throwBackend({
      code: 'conflict',
      message: 'task is not assigned to this actor',
    });
  }
  return performNativeMutation(ctx, {
    op: 'release',
    id: input.id,
    actor: input.actor,
    before,
    args: ['unclaim', input.id, '--if-assignee', input.actor.id, '--actor', input.actor.id],
    metadata: () => {
      writeAssigneeMeta(ctx, input.id, undefined);
    },
  });
}

function writeResolutionMeta(
  ctx: BdBackendContext,
  id: string,
  resolution: CloseResolution | undefined
): void {
  mutateTaskMeta(ctx, id, meta => {
    if (resolution === undefined) delete meta.resolution;
    else meta.resolution = resolution;
  });
}

function reopenTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'reopen' }>
): Task {
  const before = requireTaskScan(ctx, input.id).task;
  if (before.status !== 'closed') return before;
  return performNativeMutation(ctx, {
    op: 'reopen',
    id: input.id,
    actor: input.actor,
    before,
    args: ['reopen', input.id, '--actor', input.actor.id],
    metadata: () => {
      writeResolutionMeta(ctx, input.id, undefined);
    },
  });
}

function closeTaskDirect(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'close' }>
): Task {
  const before = requireTaskScan(ctx, input.id).task;
  if (before.status === 'closed' && before.resolution === input.resolution) return before;
  if (before.status === 'closed') {
    throwBackend({
      code: 'conflict',
      message: 'task is already closed with a different resolution',
    });
  }
  return performNativeMutation(ctx, {
    op: 'close',
    id: input.id,
    actor: input.actor,
    before,
    reason: input.resolution,
    args: ['close', input.id, '--force', '--reason', input.resolution, '--actor', input.actor.id],
    metadata: () => {
      writeResolutionMeta(ctx, input.id, input.resolution);
    },
  });
}

function rememberNoteActor(
  ctx: BdBackendContext,
  taskId: string,
  noteId: string,
  actor: Actor
): void {
  mutateTaskMeta(ctx, taskId, meta => {
    const rows = (meta.noteActors ?? []).filter(row => row.id !== noteId);
    rows.push({ id: noteId, actor });
    meta.noteActors = rows;
  });
}

function latestCommentId(ctx: BdBackendContext, taskId: string): string | undefined {
  const rows = need(collectRawRows(ctx, [taskId]));
  const comments = arrayValue(property(rows[0]?.row, 'comments'));
  return stringValue(property(comments.at(-1), 'id'));
}

function rememberLatestNoteActor(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'comment' }>
): void {
  const noteId = latestCommentId(ctx, input.id);
  if (noteId !== undefined) rememberNoteActor(ctx, input.id, noteId, input.actor);
}

function commentTaskDirect(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'comment' }>
): Task {
  const before = requireTaskScan(ctx, input.id).task;
  return performNativeMutation(ctx, {
    op: 'comment',
    id: input.id,
    actor: input.actor,
    before,
    args: ['comment', input.id, input.body, '--actor', input.actor.id],
    metadata: () => {
      rememberLatestNoteActor(ctx, input);
    },
  });
}

function storageEdge(link: TaskLink): { issue: string; dependsOn: string } {
  if (link.type === 'duplicate') return { issue: link.from, dependsOn: link.to };
  if (link.type === 'supersedes' || link.type === 'related')
    return { issue: link.from, dependsOn: link.to };
  return { issue: link.to, dependsOn: link.from };
}

function storageType(type: TaskLink['type']): string {
  if (type === 'parent') return 'parent-child';
  if (type === 'related') return 'related';
  if (type === 'duplicate') return 'duplicates';
  return type;
}

function hasEdge(scan: TaskScan, link: TaskLink): boolean {
  return scan.tasks.some(task => task.links.some(existing => linkKey(existing) === linkKey(link)));
}

function samePair(edge: TaskLink, link: TaskLink): boolean {
  if (edge.from === link.from && edge.to === link.to) return true;
  return edge.from === link.to && edge.to === link.from;
}

function pairEdges(scan: TaskScan, link: TaskLink): TaskLink[] {
  const rows = new Map<string, TaskLink>();
  for (const task of scan.tasks) {
    for (const edge of task.links) {
      if (samePair(edge, link)) rows.set(linkKey(edge), edge);
    }
  }
  return [...rows.values()];
}

function endpointExists(scan: TaskScan, id: string): boolean {
  return scan.tasks.some(task => task.id === id);
}

function endpointsExist(scan: TaskScan, link: TaskLink): boolean {
  return endpointExists(scan, link.from) && endpointExists(scan, link.to);
}

function dedupeScanLinks(scan: TaskScan): TaskLink[] {
  const rows = new Map<string, TaskLink>();
  for (const task of scan.tasks) {
    for (const edge of task.links) rows.set(linkKey(edge), edge);
  }
  return [...rows.values()];
}

function withoutCurrentParent(scan: TaskScan, child: string): TaskLink[] {
  return dedupeScanLinks(scan).filter(edge => !(edge.type === 'parent' && edge.to === child));
}

function reachesOnType(
  edges: TaskLink[],
  start: string,
  target: string,
  type: TaskLink['type']
): boolean {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.type !== type) continue;
    const rows = outgoing.get(edge.from) ?? [];
    rows.push(edge.to);
    outgoing.set(edge.from, rows);
  }
  const seen = new Set<string>();
  const visit = (current: string): boolean => {
    if (current === target) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    return (outgoing.get(current) ?? []).some(next => visit(next));
  };
  return visit(start);
}

function cyclicGraphType(type: TaskLink['type']): boolean {
  return type === 'blocks' || type === 'parent' || type === 'supersedes';
}

function hasIncomingParent(edges: TaskLink[], child: string): boolean {
  return edges.some(edge => edge.type === 'parent' && edge.to === child);
}

function validateSingleParent(edges: TaskLink[], link: TaskLink, replacing: boolean): void {
  if (link.type !== 'parent') return;
  if (replacing) return;
  if (!hasIncomingParent(edges, link.to)) return;
  throwBackend({ code: 'invalid.parent', message: 'task already has a parent' });
}

function validateLinkShape(scan: TaskScan, link: TaskLink, replaceExistingParent: boolean): void {
  if (!cyclicGraphType(link.type)) return;
  const edges = replaceExistingParent ? withoutCurrentParent(scan, link.to) : dedupeScanLinks(scan);
  if (link.from === link.to) {
    throwBackend({
      code: 'invalid.cycle',
      message: 'task link would create a cycle',
    });
  }
  if (reachesOnType(edges, link.to, link.from, link.type)) {
    throwBackend({
      code: 'invalid.cycle',
      message: 'task link would create a cycle',
    });
  }
  validateSingleParent(edges, link, replaceExistingParent);
}

function requireLinkEndpoints(scan: TaskScan, link: TaskLink): Task {
  if (!endpointsExist(scan, link))
    throwBackend({ code: 'not_found', message: 'task link endpoint was not found' });
  const before = scan.tasks.find(task => task.id === link.from);
  if (before === undefined)
    throwBackend({ code: 'not_found', message: 'task link endpoint was not found' });
  return before;
}

function validateLinkPair(
  scan: TaskScan,
  input: Extract<TaskCommandInput, { op: 'link' | 'unlink' }>
): void {
  if (input.op !== 'link') return;
  const conflicting = pairEdges(scan, input.link).filter(edge => edge.type !== input.link.type);
  if (conflicting.length > 0) {
    throwBackend({ code: 'conflict', message: 'bd stores at most one edge type for a task pair' });
  }
  validateLinkShape(scan, input.link, false);
}

function linkArgs(input: Extract<TaskCommandInput, { op: 'link' | 'unlink' }>): string[] {
  const edge = storageEdge(input.link);
  if (input.op === 'unlink') return ['dep', 'remove', edge.issue, edge.dependsOn];
  return ['dep', 'add', edge.issue, edge.dependsOn, '--type', storageType(input.link.type)];
}

function unchangedLink(
  input: Extract<TaskCommandInput, { op: 'link' | 'unlink' }>,
  already: boolean,
  before: Task
): Task | undefined {
  if (input.op === 'link' && already) return before;
  if (input.op === 'unlink' && !already) return before;
  return undefined;
}

function runLinkChange(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'link' | 'unlink' }>,
  before: Task
): Task | undefined {
  const changed = runBd(ctx, [...linkArgs(input), '--actor', input.actor.id]);
  if (changed.code === 0) return undefined;
  if (input.op === 'unlink' && changed.err.toLowerCase().includes('not found')) return before;
  need<never>(bdCommandFailure<never>(changed));
}

function linkTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'link' | 'unlink' }>
): Task {
  const scan = requireScan(ctx);
  const before = requireLinkEndpoints(scan, input.link);
  const unchanged = unchangedLink(input, hasEdge(scan, input.link), before);
  if (unchanged !== undefined) return unchanged;
  validateLinkPair(scan, input);
  const missingUnlink = runLinkChange(ctx, input, before);
  if (missingUnlink !== undefined) return missingUnlink;
  return finishMutation(ctx, {
    op: input.op,
    id: input.link.from,
    actor: input.actor,
    before,
  });
}

function deleteTaskNow(
  ctx: BdBackendContext,
  input: Extract<TaskCommandInput, { op: 'delete' }>
): { id: string } {
  const scan = requireScan(ctx);
  const before = scan.tasks.find(task => task.id === input.id);
  if (before === undefined) return { id: input.id };
  runBdOrThrow(ctx, ['delete', input.id, '--force', '--actor', input.actor.id]);
  auditTask(ctx, {
    op: 'delete',
    id: input.id,
    actor: input.actor,
    before,
    after: { id: input.id },
  });
  return { id: input.id };
}

function wrapTask<T>(operation: () => T): ImplResult<T> {
  return captureBackend(operation);
}

type CommandHandler = (input: TaskCommandInput) => TaskCommandImplResult;

type CommandEntry = readonly [TaskCommandInput['op'], CommandHandler];

function mutationEntries(ctx: BdBackendContext): CommandEntry[] {
  return [
    [
      'create',
      input =>
        idempotently(ctx, 'task.create', input as Extract<TaskCommandInput, { op: 'create' }>, () =>
          createTaskDirect(ctx, input as Extract<TaskCommandInput, { op: 'create' }>)
        ),
    ],
    [
      'update',
      input =>
        wrapTask(() => updateTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'update' }>)),
    ],
    [
      'claim',
      input =>
        wrapTask(() => claimTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'claim' }>)),
    ],
    [
      'release',
      input =>
        wrapTask(() => releaseTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'release' }>)),
    ],
  ];
}

function lifecycleEntries(ctx: BdBackendContext): CommandEntry[] {
  return [
    [
      'reopen',
      input =>
        wrapTask(() => reopenTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'reopen' }>)),
    ],
    [
      'delete',
      input =>
        wrapTask(() => deleteTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'delete' }>)),
    ],
    [
      'close',
      input =>
        idempotently(ctx, 'task.close', input as Extract<TaskCommandInput, { op: 'close' }>, () =>
          closeTaskDirect(ctx, input as Extract<TaskCommandInput, { op: 'close' }>)
        ),
    ],
    [
      'comment',
      input =>
        idempotently(
          ctx,
          'task.comment',
          input as Extract<TaskCommandInput, { op: 'comment' }>,
          () => commentTaskDirect(ctx, input as Extract<TaskCommandInput, { op: 'comment' }>)
        ),
    ],
  ];
}

function linkEntries(ctx: BdBackendContext): CommandEntry[] {
  return [
    [
      'link',
      input => wrapTask(() => linkTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'link' }>)),
    ],
    [
      'unlink',
      input =>
        wrapTask(() => linkTaskNow(ctx, input as Extract<TaskCommandInput, { op: 'unlink' }>)),
    ],
  ];
}

function commandMap(ctx: BdBackendContext): Map<TaskCommandInput['op'], CommandHandler> {
  return new Map<TaskCommandInput['op'], CommandHandler>([
    ...mutationEntries(ctx),
    ...lifecycleEntries(ctx),
    ...linkEntries(ctx),
  ]);
}

export function createBdTaskCommand(ctx: BdBackendContext): TaskCommandImplementation {
  const handlers = commandMap(ctx);
  const implementation = (input: TaskCommandInput): TaskCommandImplResult => {
    const handler = handlers.get(input.op);
    return handler === undefined
      ? failureResult({ code: 'invalid', message: 'unknown task command operation' })
      : lockedBackendMutation(ctx, () => handler(input));
  };
  return implementation as TaskCommandImplementation;
}
