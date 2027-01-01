/**
 * bd-backend-task — task and project implementations for BRO-71. Tasks use
 * bd's native issue CRUD, lifecycle, labels, deferral, and dependency edges;
 * small facade-only facts bd cannot represent (structured actors and close
 * resolutions) live in namespaced bd kv rows.
 */
import type {
  ProjectQueryImplementation,
  ProjectQueryInput,
  ProjectNode,
  Rollup,
  BlockedAnalysis,
  ProjectGraph,
} from './project-facade.ts';
import type {
  CloseResolution,
  Note,
  Task,
  TaskLink,
  TaskQueryImplementation,
  TaskQueryInput,
  TaskDependencyNeighborhood,
  TaskStatus,
  TaskType,
} from './task-facade.ts';
import type { Actor, ImplResult } from './work-envelope.ts';
import {
  arrayValue,
  compareUtf8,
  failureResult,
  captureBackend,
  bdCommandFailure,
  need,
  objectValue,
  ok,
  property,
  runBd,
  runBdJson,
  stableJson,
  stringValue,
  type BdBackendContext,
} from './bd-backend-store.ts';

const TASK_TYPES = new Set(['task', 'bug', 'feature', 'epic', 'chore']);
const TASK_STATUSES = new Set(['open', 'in_progress', 'deferred', 'closed']);
const CLOSE_RESOLUTIONS = new Set(['done', 'wontdo', 'duplicate', 'superseded']);
const TASK_METADATA_KEY = 'bro.facade.task';
const RELATED_NATIVE_TYPES = new Set(['relates-to', 'related']);

interface NoteActorRow {
  id: string;
  actor: Actor;
}

export interface TaskMeta {
  id: string;
  resolution?: CloseResolution;
  assigneeActor?: Actor;
  noteActors?: NoteActorRow[];
}

export interface RawTaskRow {
  row: Record<string, unknown>;
  id: string;
}

export interface TaskScan {
  tasks: Task[];
  metas: Map<string, TaskMeta>;
}

function isActor(value: unknown): value is Actor {
  const kind = property(value, 'kind');
  return (
    (kind === 'agent' || kind === 'human' || kind === 'system') &&
    typeof property(value, 'id') === 'string'
  );
}

function actorFromId(kind: Actor['kind'], id: string): Actor {
  return { kind, id };
}

function parseActor(value: unknown, fallbackId: string | undefined): Actor | undefined {
  if (isActor(value) && value.id === fallbackId) return value;
  return fallbackId === undefined || fallbackId === ''
    ? undefined
    : actorFromId('agent', fallbackId);
}

function parseTaskMeta(id: string, value: unknown): TaskMeta | undefined {
  if (value === undefined) return undefined;
  const resolutionValue = stringValue(property(value, 'resolution'));
  const noteActors = arrayValue(property(value, 'noteActors'))
    .map(row => {
      const noteId = stringValue(property(row, 'id'));
      const actor = property(row, 'actor');
      return noteId !== undefined && isActor(actor) ? { id: noteId, actor } : undefined;
    })
    .filter((row): row is NoteActorRow => row !== undefined);
  const meta: TaskMeta = { id, noteActors };
  if (resolutionValue !== undefined && CLOSE_RESOLUTIONS.has(resolutionValue)) {
    meta.resolution = resolutionValue as CloseResolution;
  }
  const assigneeActor = property(value, 'assigneeActor');
  if (isActor(assigneeActor)) meta.assigneeActor = assigneeActor;
  return meta;
}

function taskMetaFromRow(raw: RawTaskRow): TaskMeta | undefined {
  const metadata = objectValue(property(raw.row, 'metadata'));
  return parseTaskMeta(raw.id, property(metadata, TASK_METADATA_KEY));
}

export function taskMetasFromRows(rows: RawTaskRow[]): Map<string, TaskMeta> {
  const metas = new Map<string, TaskMeta>();
  for (const row of rows) {
    const meta = taskMetaFromRow(row);
    if (meta !== undefined) metas.set(meta.id, meta);
  }
  return metas;
}

/** Persist facade-only task facts inside bd's native metadata object under
 *  one namespaced top-level key. bd merges top-level metadata keys, so this
 *  does not rewrite unrelated metadata and never requires a whole-kv-store
 *  scan to find task state. */
export function writeTaskMeta(ctx: BdBackendContext, meta: TaskMeta): ImplResult<true> {
  const encoded = stableJson({ [TASK_METADATA_KEY]: meta });
  const result = runBd(ctx, ['update', meta.id, '--metadata', encoded]);
  return result.code === 0 ? ok(true) : bdCommandFailure(result);
}

export function readTaskMeta(ctx: BdBackendContext, id: string): ImplResult<TaskMeta | undefined> {
  const rows = collectRawRows(ctx, [id], false);
  if (rows.status === 'error') return rows;
  return ok(rows.value.length === 0 ? undefined : taskMetaFromRow(rows.value[0]));
}

function validTaskType(value: unknown): value is TaskType {
  return typeof value === 'string' && TASK_TYPES.has(value);
}

function validTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && TASK_STATUSES.has(value);
}

function validPriority(value: unknown): value is 0 | 1 | 2 | 3 | 4 {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4;
}

function dependencyType(value: unknown): string | undefined {
  return stringValue(value);
}

function semanticEdge(issueId: string, dependency: unknown): TaskLink | undefined {
  const dependencyId = stringValue(property(dependency, 'id'));
  const type = dependencyType(property(dependency, 'dependency_type'));
  if (dependencyId === undefined || type === undefined) return undefined;
  if (type === 'blocks') return { from: dependencyId, to: issueId, type: 'blocks' };
  if (type === 'parent-child') return { from: dependencyId, to: issueId, type: 'parent' };
  if (RELATED_NATIVE_TYPES.has(type)) return { from: issueId, to: dependencyId, type: 'related' };
  if (type === 'duplicates') return { from: issueId, to: dependencyId, type: 'duplicate' };
  if (type === 'supersedes') return { from: issueId, to: dependencyId, type: 'supersedes' };
  return undefined;
}

function semanticDependentEdge(issueId: string, dependent: unknown): TaskLink | undefined {
  const dependentId = stringValue(property(dependent, 'id'));
  const type = dependencyType(property(dependent, 'dependency_type'));
  if (dependentId === undefined || type === undefined) return undefined;
  if (type === 'blocks') return { from: issueId, to: dependentId, type: 'blocks' };
  if (type === 'parent-child') return { from: issueId, to: dependentId, type: 'parent' };
  if (RELATED_NATIVE_TYPES.has(type)) return { from: dependentId, to: issueId, type: 'related' };
  if (type === 'duplicates') return { from: dependentId, to: issueId, type: 'duplicate' };
  if (type === 'supersedes') return { from: dependentId, to: issueId, type: 'supersedes' };
  return undefined;
}

function compareLinks(left: TaskLink, right: TaskLink): number {
  return (
    compareUtf8(left.from, right.from) ||
    compareUtf8(left.to, right.to) ||
    compareUtf8(left.type, right.type)
  );
}

export function linkKey(link: TaskLink): string {
  return `${link.from}\0${link.to}\0${link.type}`;
}

const SHOW_BATCH_SIZE = 100;

function collectRawBatch(
  ctx: BdBackendContext,
  ids: string[],
  includeComments: boolean
): ImplResult<RawTaskRow[]> {
  const args = ['show', ...ids];
  if (includeComments) args.push('--include-comments');
  const shown = runBdJson(ctx, args);
  if (shown.status === 'error')
    return failureResult({ code: shown.error.code, message: shown.error.message, retryable: true });
  const rows: RawTaskRow[] = [];
  for (const value of arrayValue(shown.value)) {
    const row = objectValue(value);
    const id = stringValue(property(row, 'id'));
    if (row !== undefined && id !== undefined) rows.push({ row, id });
  }
  return ok(rows);
}

/** Fetch task rows in bounded bd invocations. Dependency-only scans can omit
 *  comments; facade task scans include them because notes are contract data. */
export function collectRawRows(
  ctx: BdBackendContext,
  ids: string[],
  includeComments = true
): ImplResult<RawTaskRow[]> {
  const rows: RawTaskRow[] = [];
  for (let offset = 0; offset < ids.length; offset += SHOW_BATCH_SIZE) {
    const batch = collectRawBatch(
      ctx,
      ids.slice(offset, offset + SHOW_BATCH_SIZE),
      includeComments
    );
    if (batch.status === 'error') return batch;
    rows.push(...batch.value);
  }
  return ok(rows);
}

interface TaskSummary {
  id: string;
}

function taskSummaries(ctx: BdBackendContext): ImplResult<TaskSummary[]> {
  const listed = runBdJson(ctx, ['list', '--all', '--limit', '0']);
  if (listed.status === 'error')
    return failureResult({
      code: listed.error.code,
      message: listed.error.message,
      retryable: true,
    });
  const rows: TaskSummary[] = [];
  for (const value of arrayValue(listed.value)) {
    const id = stringValue(property(value, 'id'));
    const type = property(value, 'issue_type');
    if (id !== undefined && validTaskType(type)) {
      rows.push({ id });
    }
  }
  rows.sort((left, right) => compareUtf8(left.id, right.id));
  return ok(rows);
}

function edgeRows(rows: RawTaskRow[]): TaskLink[] {
  const edges = new Map<string, TaskLink>();
  for (const raw of rows) {
    for (const dependency of arrayValue(property(raw.row, 'dependencies'))) {
      const edge = semanticEdge(raw.id, dependency);
      if (edge !== undefined) edges.set(linkKey(edge), edge);
    }
  }
  return [...edges.values()].sort(compareLinks);
}

function noteActor(meta: TaskMeta | undefined, noteId: string, author: string | undefined): Actor {
  const stored = meta?.noteActors?.find(row => row.id === noteId)?.actor;
  return stored ?? actorFromId('agent', author ?? 'unknown');
}

interface NoteFields {
  id: string;
  body: string;
  at: string;
}

function noteFields(comment: unknown): NoteFields | undefined {
  const id = stringValue(property(comment, 'id'));
  if (id === undefined) return undefined;
  const body = stringValue(property(comment, 'text'));
  if (body === undefined) return undefined;
  const at = stringValue(property(comment, 'created_at'));
  if (at === undefined) return undefined;
  return { id, body, at };
}

function materializeNotes(row: Record<string, unknown>, meta: TaskMeta | undefined): Note[] {
  const notes: Note[] = [];
  for (const comment of arrayValue(property(row, 'comments'))) {
    const fields = noteFields(comment);
    if (fields === undefined) continue;
    notes.push({
      id: fields.id,
      actor: noteActor(meta, fields.id, stringValue(property(comment, 'author'))),
      at: fields.at,
      body: fields.body,
    });
  }
  return notes;
}

interface TaskCoreFields {
  title: string;
  type: TaskType;
  priority: 0 | 1 | 2 | 3 | 4;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

function taskCoreFields(row: Record<string, unknown>): TaskCoreFields | undefined {
  const title = stringValue(property(row, 'title'));
  if (title === undefined) return undefined;
  const type = property(row, 'issue_type');
  if (!validTaskType(type)) return undefined;
  const priority = property(row, 'priority');
  if (!validPriority(priority)) return undefined;
  const status = property(row, 'status');
  if (!validTaskStatus(status)) return undefined;
  const createdAt = stringValue(property(row, 'created_at'));
  if (createdAt === undefined) return undefined;
  const updatedAt = stringValue(property(row, 'updated_at'));
  if (updatedAt === undefined) return undefined;
  return { title, type, priority, status, createdAt, updatedAt };
}

function taskLabels(row: Record<string, unknown>): string[] {
  return arrayValue(property(row, 'labels'))
    .filter((label): label is string => typeof label === 'string')
    .sort(compareUtf8);
}

function addOptionalTaskFields(
  task: Task,
  row: Record<string, unknown>,
  meta: TaskMeta | undefined
): void {
  const body = stringValue(property(row, 'description'));
  if (body !== undefined && body !== '') task.body = body;
  const deferUntil = stringValue(property(row, 'defer_until'));
  if (deferUntil !== undefined) task.deferUntil = deferUntil;
  if (task.status === 'closed' && meta?.resolution !== undefined) task.resolution = meta.resolution;
}

function materializeTask(
  raw: RawTaskRow,
  links: TaskLink[],
  meta: TaskMeta | undefined
): Task | undefined {
  const row = raw.row;
  const core = taskCoreFields(row);
  if (core === undefined) return undefined;
  const assigneeId = stringValue(property(row, 'assignee'));
  const assignee = parseActor(meta?.assigneeActor, assigneeId);
  const revision = stringValue(property(row, 'revision')) ?? stableJson([raw.id, core.updatedAt]);
  const task: Task = {
    id: raw.id,
    revision,
    title: core.title,
    type: core.type,
    priority: core.priority,
    labels: taskLabels(row),
    status: core.status,
    createdAt: core.createdAt,
    updatedAt: core.updatedAt,
    links,
    notes: materializeNotes(row, meta),
  };
  if (assignee !== undefined && assigneeId !== undefined) task.assignee = assignee;
  addOptionalTaskFields(task, row, meta);
  return task;
}

function linksByTaskId(edges: TaskLink[]): Map<string, TaskLink[]> {
  const byId = new Map<string, TaskLink[]>();
  for (const edge of edges) {
    for (const endpoint of [edge.from, edge.to]) {
      const existing = byId.get(endpoint) ?? [];
      existing.push(edge);
      byId.set(endpoint, existing);
    }
  }
  return byId;
}

function materializeTasks(
  rows: RawTaskRow[],
  edges: TaskLink[],
  metas: Map<string, TaskMeta>
): Task[] {
  const byId = linksByTaskId(edges);
  const tasks: Task[] = [];
  for (const raw of rows) {
    const task = materializeTask(
      raw,
      (byId.get(raw.id) ?? []).sort(compareLinks),
      metas.get(raw.id)
    );
    if (task !== undefined) tasks.push(task);
  }
  return tasks;
}

/** Read the full facade task set. Dependency edge direction is reconstructed
 *  from bd's dependent → dependency storage into BRO-71's explicit semantic
 *  direction; rows are then ordered by UTF-8 id bytes for deterministic output. */
export function scanBdTasks(ctx: BdBackendContext): ImplResult<TaskScan> {
  const summaries = taskSummaries(ctx);
  if (summaries.status === 'error')
    return failureResult({
      code: summaries.error.code,
      message: summaries.error.message,
      retryable: true,
    });
  const rows = collectRawRows(
    ctx,
    summaries.value.map(row => row.id)
  );
  if (rows.status === 'error')
    return failureResult({ code: rows.error.code, message: rows.error.message, retryable: true });
  const metas = taskMetasFromRows(rows.value);
  const edges = edgeRows(rows.value);
  const tasks = materializeTasks(rows.value, edges, metas);
  tasks.sort((left, right) => compareUtf8(left.id, right.id));
  return ok({ tasks, metas });
}

/** Target one facade task without fetching every task's comments. Edges are
 *  reconstructed from bd dep-list queries in both directions, which also
 *  sees non-blocking relationship types omitted from list dependency counts. */
function addIncidentEdges(
  edges: Map<string, TaskLink>,
  rows: unknown[],
  edgeFor: (row: unknown) => TaskLink | undefined
): void {
  for (const row of rows) {
    const edge = edgeFor(row);
    if (edge !== undefined) edges.set(linkKey(edge), edge);
  }
}

function incidentEdges(id: string, dependencies: unknown, dependents: unknown): TaskLink[] {
  const edges = new Map<string, TaskLink>();
  addIncidentEdges(edges, arrayValue(dependencies), row => semanticEdge(id, row));
  addIncidentEdges(edges, arrayValue(dependents), row => semanticDependentEdge(id, row));
  return [...edges.values()].sort(compareLinks);
}

function scanBdTaskNow(ctx: BdBackendContext, id: string): TaskScan {
  const summaries = need(taskSummaries(ctx));
  if (!summaries.some(row => row.id === id)) return { tasks: [], metas: new Map() };
  const targetRows = need(collectRawRows(ctx, [id], true));
  const dependencies = need(runBdJson(ctx, ['dep', 'list', id]));
  const dependents = need(runBdJson(ctx, ['dep', 'list', id, '--direction=up']));
  const metas = taskMetasFromRows(targetRows);
  const tasks = materializeTasks(targetRows, incidentEdges(id, dependencies, dependents), metas);
  return { tasks, metas };
}

function scanBdTask(ctx: BdBackendContext, id: string): ImplResult<TaskScan> {
  return captureBackend(() => scanBdTaskNow(ctx, id));
}

function filterList(tasks: Task[], input: Extract<TaskQueryInput, { op: 'list' }>): Task[] {
  return tasks
    .filter(task => input.status === undefined || input.status.includes(task.status))
    .filter(
      task => input.labels === undefined || input.labels.every(label => task.labels.includes(label))
    )
    .filter(task => input.assignee === undefined || task.assignee?.id === input.assignee)
    .slice(0, input.limit);
}

function blockersByTask(tasks: Task[]): Map<string, string[]> {
  const blockers = new Map<string, string[]>();
  for (const task of tasks) {
    for (const edge of task.links) {
      if (edge.type !== 'blocks') continue;
      const rows = blockers.get(edge.to) ?? [];
      rows.push(edge.from);
      blockers.set(edge.to, rows);
    }
  }
  return blockers;
}

function transitiveBlockers(tasks: Task[], id: string): string[] {
  const blockers = blockersByTask(tasks);
  const found = new Set<string>();
  const visit = (current: string): void => {
    for (const blocker of blockers.get(current) ?? []) {
      if (found.has(blocker)) continue;
      found.add(blocker);
      visit(blocker);
    }
  };
  visit(id);
  return [...found].sort(compareUtf8);
}

function unclosedBlockers(tasks: Task[], id: string): string[] {
  return transitiveBlockers(tasks, id).filter(blocker => {
    const task = tasks.find(row => row.id === blocker);
    return task?.status !== 'closed';
  });
}

function nonDeferred(task: Task, now: Date): boolean {
  if (task.status === 'deferred') return false;
  return task.deferUntil === undefined || Date.parse(task.deferUntil) <= now.getTime();
}

function readyTasks(
  tasks: Task[],
  input: Extract<TaskQueryInput, { op: 'ready' }>,
  now: Date
): Task[] {
  return tasks
    .filter(task => task.status !== 'closed')
    .filter(task => nonDeferred(task, now))
    .filter(task =>
      input.actor === undefined ? task.assignee === undefined : task.assignee?.id === input.actor
    )
    .filter(task => unclosedBlockers(tasks, task.id).length === 0)
    .slice(0, input.limit);
}

function uniqueTaskLinks(tasks: Task[]): TaskLink[] {
  const rows = new Map<string, TaskLink>();
  for (const task of tasks) {
    for (const edge of task.links) rows.set(linkKey(edge), edge);
  }
  return [...rows.values()];
}

function pushDefined(rows: string[], value: string | undefined): void {
  if (value !== undefined) rows.push(value);
}

function endpointNeighbor(
  edge: TaskLink,
  frontier: Set<string>,
  endpoint: 'from' | 'to'
): string | undefined {
  const source = endpoint === 'from' ? edge.from : edge.to;
  const target = endpoint === 'from' ? edge.to : edge.from;
  return frontier.has(source) ? target : undefined;
}

type LinkDirection = 'incoming' | 'outgoing' | 'both';

function outgoingAllowed(direction: LinkDirection): boolean {
  return direction !== 'incoming';
}

function incomingAllowed(direction: LinkDirection): boolean {
  return direction !== 'outgoing';
}

function directedNeighbors(
  edge: TaskLink,
  frontier: Set<string>,
  direction: 'incoming' | 'outgoing' | 'both'
): string[] {
  const neighbors: string[] = [];
  if (outgoingAllowed(direction)) {
    pushDefined(neighbors, endpointNeighbor(edge, frontier, 'from'));
  }
  if (incomingAllowed(direction)) {
    pushDefined(neighbors, endpointNeighbor(edge, frontier, 'to'));
  }
  return neighbors;
}

function relatedNeighbors(edge: TaskLink, frontier: Set<string>): string[] {
  const neighbors: string[] = [];
  pushDefined(neighbors, endpointNeighbor(edge, frontier, 'from'));
  pushDefined(neighbors, endpointNeighbor(edge, frontier, 'to'));
  return neighbors;
}

function neighborsForEdge(
  edge: TaskLink,
  frontier: Set<string>,
  direction: 'incoming' | 'outgoing' | 'both'
): string[] {
  if (edge.type === 'related') return relatedNeighbors(edge, frontier);
  return directedNeighbors(edge, frontier, direction);
}

interface NeighborhoodStep {
  next: Set<string>;
  edges: Map<string, TaskLink>;
}

function neighborhoodStep(
  links: TaskLink[],
  frontier: Set<string>,
  direction: 'incoming' | 'outgoing' | 'both'
): NeighborhoodStep {
  const step: NeighborhoodStep = { next: new Set(), edges: new Map() };
  for (const edge of links) {
    const neighbors = neighborsForEdge(edge, frontier, direction);
    if (neighbors.length === 0) continue;
    step.edges.set(linkKey(edge), edge);
    for (const neighbor of neighbors) step.next.add(neighbor);
  }
  return step;
}

function acceptedNeighbor(node: string, nodes: Set<string>, origin: string): boolean {
  if (node === origin) return false;
  return !nodes.has(node);
}

function dependencyNeighborhood(
  tasks: Task[],
  input: Extract<TaskQueryInput, { op: 'dependencies' }>
): ImplResult<TaskDependencyNeighborhood> {
  if (input.depth < 0)
    return failureResult({ code: 'invalid', message: 'dependency depth must not be negative' });
  if (input.depth === 0) return ok({ nodes: [], edges: [] });
  const links = uniqueTaskLinks(tasks);
  const nodes = new Set<string>();
  const edges = new Map<string, TaskLink>();
  let frontier = new Set([input.id]);
  for (let depth = 0; depth < input.depth; depth += 1) {
    const step = neighborhoodStep(links, frontier, input.direction);
    const next = new Set<string>();
    for (const node of step.next) {
      if (acceptedNeighbor(node, nodes, input.id)) next.add(node);
    }
    for (const [key, edge] of step.edges) edges.set(key, edge);
    for (const node of next) nodes.add(node);
    frontier = next;
  }
  return ok({
    nodes: [...nodes].sort(compareUtf8),
    edges: [...edges.values()].sort(compareLinks),
  });
}

export function createBdTaskQuery(ctx: BdBackendContext): TaskQueryImplementation {
  const implementation = (input: TaskQueryInput) => {
    const scan = input.op === 'get' ? scanBdTask(ctx, input.id) : scanBdTasks(ctx);
    if (scan.status === 'error')
      return failureResult({ code: scan.error.code, message: scan.error.message, retryable: true });
    if (input.op === 'get') {
      const task = scan.value.tasks.find(row => row.id === input.id);
      if (task === undefined) {
        return failureResult({ code: 'not_found', message: 'task was not found' });
      }
      return ok({ items: [task] });
    }
    if (input.op === 'list') return ok({ items: filterList(scan.value.tasks, input) });
    if (input.op === 'ready') return ok({ items: readyTasks(scan.value.tasks, input, ctx.now()) });
    const neighborhood = dependencyNeighborhood(scan.value.tasks, input);
    if (neighborhood.status === 'error')
      return failureResult({ code: neighborhood.error.code, message: neighborhood.error.message });
    return ok({ items: [neighborhood.value] });
  };
  return implementation as TaskQueryImplementation;
}

function childrenByParent(tasks: Task[]): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    for (const edge of task.links) {
      if (edge.type !== 'parent') continue;
      const rows = children.get(edge.from) ?? [];
      if (!rows.includes(edge.to)) rows.push(edge.to);
      rows.sort(compareUtf8);
      children.set(edge.from, rows);
    }
  }
  return children;
}

function descendantsIncluding(tasks: Task[], root: string): Set<string> {
  const children = childrenByParent(tasks);
  const found = new Set<string>([root]);
  const visit = (id: string): void => {
    for (const child of children.get(id) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function rollupFor(tasks: Task[], ids: Set<string>): Rollup {
  const rows = tasks.filter(task => ids.has(task.id));
  return {
    total: rows.length,
    closed: rows.filter(task => task.status === 'closed').length,
    inProgress: rows.filter(task => task.status === 'in_progress').length,
    blocked: rows.filter(
      task => task.status !== 'closed' && unclosedBlockers(tasks, task.id).length > 0
    ).length,
  };
}

function projectNode(
  tasks: Task[],
  id: string,
  depth: number | undefined,
  seen: Set<string>
): ProjectNode {
  const subtree = descendantsIncluding(tasks, id);
  const children: ProjectNode[] = [];
  const canDescend = depth === undefined || depth > 0;
  if (canDescend && !seen.has(id)) {
    const nextSeen = new Set(seen);
    nextSeen.add(id);
    const childDepth = depth === undefined ? undefined : depth - 1;
    for (const child of childrenByParent(tasks).get(id) ?? []) {
      children.push(projectNode(tasks, child, childDepth, nextSeen));
    }
  }
  return { taskId: id, children, rollup: rollupFor(tasks, subtree) };
}

function parentOf(task: Task): string | undefined {
  return task.links.find(edge => edge.type === 'parent' && edge.to === task.id)?.from;
}

function graphNodes(tasks: Task[], input: { root?: string; ids?: string[] }): Set<string> {
  if (input.root !== undefined) return descendantsIncluding(tasks, input.root);
  if (input.ids !== undefined)
    return new Set(input.ids.filter(id => tasks.some(task => task.id === id)));
  return new Set(tasks.map(task => task.id));
}

function edgeWithin(edge: TaskLink, nodes: Set<string>): boolean {
  return nodes.has(edge.from) && nodes.has(edge.to);
}

function directedAdjacency(edges: TaskLink[]): Map<string, string[]> {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges.filter(row => row.type !== 'related')) {
    const rows = outgoing.get(edge.from) ?? [];
    rows.push(edge.to);
    rows.sort(compareUtf8);
    outgoing.set(edge.from, rows);
  }
  return outgoing;
}

/** Return deterministic witness cycles, not an exponential enumeration of
 *  every simple cycle. One depth-first traversal records the first witness
 *  for each back edge, so dense acyclic graphs stay linear in their edges. */
function semanticCycles(edges: TaskLink[]): string[][] {
  const outgoing = directedAdjacency(edges);
  const state = new Map<string, 'active' | 'done'>();
  const path: string[] = [];
  const cycles = new Map<string, string[]>();
  const recordCycle = (next: string): void => {
    const start = path.indexOf(next);
    const cycle = [...path.slice(start), next];
    cycles.set(cycle.join('\0'), cycle);
  };

  function inspectNeighbor(next: string): void {
    const nextState = state.get(next);
    if (nextState === 'active') recordCycle(next);
    if (nextState === undefined) visit(next);
  }

  function visit(current: string): void {
    state.set(current, 'active');
    path.push(current);
    for (const next of outgoing.get(current) ?? []) inspectNeighbor(next);
    path.pop();
    state.set(current, 'done');
  }
  for (const node of [...outgoing.keys()].sort(compareUtf8)) {
    if (!state.has(node)) visit(node);
  }
  return [...cycles.values()].sort((left, right) => compareUtf8(left.join('\0'), right.join('\0')));
}

function graphFor(tasks: Task[], input: { root?: string; ids?: string[] }): ProjectGraph {
  const nodes = graphNodes(tasks, input);
  const edges = [
    ...new Map(
      tasks
        .flatMap(task => task.links)
        .filter(edge => edgeWithin(edge, nodes))
        .map(edge => [linkKey(edge), edge])
    ).values(),
  ].sort(compareLinks);
  return {
    nodes: [...nodes].sort(compareUtf8),
    edges,
    cycles: semanticCycles(edges),
  };
}

function blockedAnalysis(tasks: Task[], root: string | undefined, now: Date): BlockedAnalysis {
  const visible =
    root === undefined
      ? tasks
      : tasks.filter(task => descendantsIncluding(tasks, root).has(task.id));
  const children = childrenByParent(tasks);
  const blocked = visible
    .filter(task => task.status !== 'closed')
    .map(task => ({
      taskId: task.id,
      blockedBy: unclosedBlockers(tasks, task.id),
    }))
    .filter(row => row.blockedBy.length > 0)
    .sort((left, right) => compareUtf8(left.taskId, right.taskId));
  const actionable = visible
    .filter(task => task.status !== 'closed')
    .filter(task => nonDeferred(task, now))
    .filter(task => (children.get(task.id) ?? []).length === 0)
    .filter(task => unclosedBlockers(tasks, task.id).length === 0)
    .map(task => task.id)
    .sort(compareUtf8);
  return { blocked, actionable };
}

export function createBdProjectQuery(ctx: BdBackendContext): ProjectQueryImplementation {
  const implementation = (input: ProjectQueryInput) => {
    const scan = scanBdTasks(ctx);
    if (scan.status === 'error')
      return failureResult({ code: scan.error.code, message: scan.error.message, retryable: true });
    const tasks = scan.value.tasks;
    if (input.op === 'tree') {
      const roots =
        input.root === undefined
          ? tasks.filter(task => parentOf(task) === undefined).map(task => task.id)
          : [input.root];
      return ok({
        items: roots.map(root => projectNode(tasks, root, input.depth, new Set())),
      });
    }
    if (input.op === 'rollup')
      return ok({
        items: [rollupFor(tasks, descendantsIncluding(tasks, input.root))],
      });
    if (input.op === 'graph') return ok({ items: [graphFor(tasks, input)] });
    return ok({ items: [blockedAnalysis(tasks, input.root, ctx.now())] });
  };
  return implementation as ProjectQueryImplementation;
}
