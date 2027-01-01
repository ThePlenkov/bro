/**
 * mirror-github-testkit — hermetic GitHub transport and queue/store helpers
 * shared by the projection test slices. No network access exists here.
 */
import assert from 'node:assert/strict';
import {
  GitHubMirrorProjector,
  type GitHubMirrorConfigV1,
  type MirrorGitHubTransport,
} from './mirror-github.ts';
import {
  MemoryMirrorGitHubProjectionStore,
  type MirrorGitHubProjectionStateV1,
} from './mirror-github-state.ts';
import {
  createMirrorQueueState,
  dueMirrorPendingEvents,
  enqueueMirrorEvent,
  markMirrorEventApplied,
  recordMirrorEventFailure,
  trackMirrorEventProjection,
  type MirrorFailureInput,
  type MirrorQueueStateV1,
} from './mirror-queue.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent, mirrorStateKey } from './mirror-test-utils.ts';
import type { MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';

export interface RecordedRestCall {
  kind: 'rest';
  method: string;
  path: string;
  body: unknown;
}

export interface RecordedGraphqlCall {
  kind: 'graphql';
  query: string;
  variables: Record<string, unknown>;
}

export type RecordedCall = RecordedRestCall | RecordedGraphqlCall;

export interface FakeIssue {
  id: number;
  number: number;
  node_id: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  state_reason: string | null;
  type: { name: string } | null;
  repository_url: string;
  labels?: string[];
  assignees?: string[];
  milestone?: string | null;
  comments?: number;
  reactions?: Record<string, unknown>;
}

export interface FakeRestInput {
  method: string;
  path: string;
  body: unknown;
  url: URL;
  parts: string[];
}

export class FakeGitHubTransport implements MirrorGitHubTransport {
  readonly calls: RecordedCall[] = [];
  readonly issues = new Map<number, FakeIssue>();
  readonly parentByChild = new Map<number, number>();
  readonly blockedBy = new Map<number, Set<number>>();
  readonly projectItems = new Map<string, { contentId: string; optionId?: string }>();
  readonly contentToProjectItem = new Map<string, string>();
  nextIssueNumber = 1;
  nextIssueId = 1_000;
  nextProjectItem = 1;
  restFailures: {
    method: string;
    includes: string;
    status: number;
    headers?: Record<string, string>;
  }[] = [];

  addIssue(patch: Partial<FakeIssue> = {}): FakeIssue {
    const number = patch.number ?? this.nextIssueNumber++;
    const id = patch.id ?? this.nextIssueId++;
    const issue: FakeIssue = {
      node_id: patch.node_id ?? `I_node_${id}`,
      title: patch.title ?? `issue ${number}`,
      body: patch.body ?? '',
      state: patch.state ?? 'open',
      state_reason: patch.state_reason ?? null,
      type: patch.type === undefined ? { name: 'Task' } : patch.type,
      repository_url: 'https://api.github.com/repos/owner/repo',
      ...patch,
      number,
      id,
    };
    this.issues.set(number, issue);
    return issue;
  }

  failNextRest(input: {
    method: string;
    includes: string;
    status?: number;
    headers?: Record<string, string>;
  }): void {
    this.restFailures.push({
      method: input.method,
      includes: input.includes,
      status: input.status ?? 503,
      headers: input.headers ?? {},
    });
  }

  mutatingCalls(): RecordedCall[] {
    return this.calls.filter(call =>
      call.kind === 'graphql'
        ? call.query.startsWith('mutation')
        : ['POST', 'PATCH', 'DELETE'].includes(call.method)
    );
  }

  restCalls(input: { method: string; includes: string }): RecordedRestCall[] {
    return this.calls.filter(
      (call): call is RecordedRestCall =>
        call.kind === 'rest' && call.method === input.method && call.path.includes(input.includes)
    );
  }

  async rest(method: string, path: string, body?: unknown) {
    this.calls.push({ kind: 'rest', method, path, body: structuredClone(body) });
    const failureIndex = this.restFailures.findIndex(
      failure => failure.method === method && path.includes(failure.includes)
    );
    if (failureIndex >= 0) {
      const failure = this.restFailures.splice(failureIndex, 1)[0];
      return { status: failure.status, body: {}, headers: failure.headers ?? {} };
    }
    return this.routeRest({
      method,
      path,
      body,
      url: new URL(path, 'https://api.github.test'),
      parts: new URL(path, 'https://api.github.test').pathname
        .split('/')
        .filter(part => part.length > 0),
    });
  }

  private issueById(id: number): FakeIssue | undefined {
    return [...this.issues.values()].find(issue => issue.id === id);
  }

  private pageRows<T>(rows: T[], url: URL): T[] {
    const page = Number(url.searchParams.get('page') ?? '1');
    const perPage = Number(url.searchParams.get('per_page') ?? '30');
    return rows.slice((page - 1) * perPage, page * perPage);
  }

  private routeList(url: URL) {
    const rows = [...this.issues.values()].map(issue => structuredClone(issue));
    return { status: 200, body: this.pageRows(rows, url), headers: {} };
  }

  private routeCreate(body: unknown) {
    const input =
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const issue = this.addIssue({
      title: typeof input.title === 'string' ? input.title : '',
      body: typeof input.body === 'string' ? input.body : '',
      type: typeof input.type === 'string' ? { name: input.type } : null,
    });
    return { status: 201, body: structuredClone(issue), headers: {} };
  }

  private patchInput(body: unknown): Record<string, unknown> {
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  }

  private applyIssuePatch(input: { issue: FakeIssue; patch: Record<string, unknown> }): void {
    const appliers = [
      {
        present: typeof input.patch.title === 'string',
        apply: () => {
          input.issue.title = input.patch.title as string;
        },
      },
      {
        present: typeof input.patch.body === 'string',
        apply: () => {
          input.issue.body = input.patch.body as string;
        },
      },
      {
        present: input.patch.state === 'closed' || input.patch.state === 'open',
        apply: () => {
          input.issue.state = input.patch.state as 'open' | 'closed';
        },
      },
      {
        present: typeof input.patch.state_reason === 'string',
        apply: () => {
          input.issue.state_reason = input.patch.state_reason as string;
        },
      },
      {
        present: Object.hasOwn(input.patch, 'type'),
        apply: () => {
          input.issue.type =
            typeof input.patch.type === 'string' ? { name: input.patch.type } : null;
        },
      },
    ];
    for (const applier of appliers) {
      if (applier.present) applier.apply();
    }
  }

  private routePatch(input: { issue: FakeIssue; body: unknown }) {
    this.applyIssuePatch({ issue: input.issue, patch: this.patchInput(input.body) });
    return { status: 200, body: structuredClone(input.issue), headers: {} };
  }

  private routeIssueCollection(input: FakeRestInput) {
    const collection = [input.parts.length === 4, input.parts[3] === 'issues'].every(Boolean);
    if (!collection) return undefined;
    if (input.method === 'GET') return this.routeList(input.url);
    if (input.method === 'POST') return this.routeCreate(input.body);
    return undefined;
  }

  private issueNumber(input: FakeRestInput): number {
    return Number(input.parts[4]);
  }

  private routeIssueObject(input: FakeRestInput, issue: FakeIssue) {
    if (input.parts.length !== 5) return undefined;
    if (input.method === 'GET') {
      return { status: 200, body: structuredClone(issue), headers: {} };
    }
    if (input.method === 'PATCH') return this.routePatch({ issue, body: input.body });
    return undefined;
  }

  private routeParent(input: FakeRestInput) {
    const parentRoute = [
      input.parts.length === 6,
      input.parts[5] === 'parent',
      input.method === 'GET',
    ].every(Boolean);
    if (!parentRoute) return undefined;
    const parentNumber = this.parentByChild.get(this.issueNumber(input));
    const parent = parentNumber === undefined ? undefined : this.issues.get(parentNumber);
    return parent === undefined
      ? { status: 404, body: {}, headers: {} }
      : { status: 200, body: structuredClone(parent), headers: {} };
  }

  private routeListSubIssues(input: FakeRestInput) {
    const rows = [...this.parentByChild.entries()]
      .filter(([, parent]) => parent === this.issueNumber(input))
      .map(([child]) => this.issues.get(child))
      .filter(child => child !== undefined)
      .map(child => structuredClone(child));
    return { status: 200, body: this.pageRows(rows, input.url), headers: {} };
  }

  private routeAttachSubIssue(input: FakeRestInput) {
    const body = input.body as { sub_issue_id?: number };
    const child = this.issueById(body.sub_issue_id ?? -1);
    if (child === undefined) return { status: 422, body: {}, headers: {} };
    this.parentByChild.set(child.number, this.issueNumber(input));
    return { status: 201, body: {}, headers: {} };
  }

  private routeSubIssues(input: FakeRestInput) {
    const subIssues = [input.parts.length === 6, input.parts[5] === 'sub_issues'].every(Boolean);
    if (!subIssues) return undefined;
    if (input.method === 'GET') return this.routeListSubIssues(input);
    if (input.method === 'POST') return this.routeAttachSubIssue(input);
    return undefined;
  }

  private routeRemoveSubIssue(input: FakeRestInput) {
    const removeRoute = [
      input.parts.length === 6,
      input.parts[5] === 'sub_issue',
      input.method === 'DELETE',
    ].every(Boolean);
    if (!removeRoute) return undefined;
    const body = input.body as { sub_issue_id?: number };
    const child = this.issueById(body.sub_issue_id ?? -1);
    if (child !== undefined && this.parentByChild.get(child.number) === this.issueNumber(input)) {
      this.parentByChild.delete(child.number);
    }
    return { status: 204, body: {}, headers: {} };
  }

  private routeListBlockedBy(input: FakeRestInput) {
    const ids = this.blockedBy.get(this.issueNumber(input)) ?? new Set<number>();
    const rows = [...ids]
      .map(id => this.issueById(id))
      .filter(row => row !== undefined)
      .map(row => structuredClone(row));
    return { status: 200, body: this.pageRows(rows, input.url), headers: {} };
  }

  private routeAddBlockedBy(input: FakeRestInput) {
    const body = input.body as { issue_id?: number };
    if (body.issue_id !== undefined) {
      const set = this.blockedBy.get(this.issueNumber(input)) ?? new Set<number>();
      set.add(body.issue_id);
      this.blockedBy.set(this.issueNumber(input), set);
    }
    return { status: 201, body: {}, headers: {} };
  }

  private routeBlockedByCollection(input: FakeRestInput) {
    const route = [
      input.parts.length === 7,
      input.parts[5] === 'dependencies',
      input.parts[6] === 'blocked_by',
    ].every(Boolean);
    if (!route) return undefined;
    if (input.method === 'GET') return this.routeListBlockedBy(input);
    if (input.method === 'POST') return this.routeAddBlockedBy(input);
    return undefined;
  }

  private routeBlockedByItem(input: FakeRestInput) {
    const route = [
      input.parts.length === 8,
      input.parts[5] === 'dependencies',
      input.parts[6] === 'blocked_by',
    ].every(Boolean);
    if (!route) return undefined;
    this.blockedBy.get(this.issueNumber(input))?.delete(Number(input.parts[7]));
    return { status: 204, body: {}, headers: {} };
  }

  private routeRest(input: FakeRestInput) {
    const number = this.issueNumber(input);
    const issue = this.issues.get(number);
    if (input.parts.length >= 5 && issue === undefined) {
      return { status: 404, body: {}, headers: {} };
    }
    const handlers = [
      () => this.routeIssueCollection(input),
      () => (issue === undefined ? undefined : this.routeIssueObject(input, issue)),
      () => this.routeParent(input),
      () => this.routeSubIssues(input),
      () => this.routeRemoveSubIssue(input),
      () => this.routeBlockedByCollection(input),
      () => this.routeBlockedByItem(input),
    ];
    for (const handler of handlers) {
      const response = handler();
      if (response !== undefined) return response;
    }
    return { status: 404, body: {}, headers: {} };
  }

  private graphqlProjectSetup() {
    return {
      data: {
        organization: {
          projectV2: {
            id: 'PVT_project',
            field: {
              id: 'PVTSSF_status',
              options: [
                { id: 'opt-open', name: 'Open' },
                { id: 'opt-progress', name: 'In progress' },
                { id: 'opt-blocked', name: 'Blocked' },
                { id: 'opt-deferred', name: 'Deferred' },
                { id: 'opt-closed', name: 'Closed' },
                { id: 'opt-pinned', name: 'Pinned' },
                { id: 'opt-hooked', name: 'Hooked' },
              ],
            },
          },
        },
      },
    };
  }

  private graphqlReadProjectStatus(variables: Record<string, unknown>) {
    const item = this.projectItems.get(String(variables.itemId));
    if (item === undefined) {
      return {
        data: { node: null },
        errors: [{ message: 'not found', type: 'NOT_FOUND' }],
      };
    }
    const node = {
      id: String(variables.itemId),
      fieldValueByName: item.optionId === undefined ? null : { optionId: item.optionId },
    };
    return { data: { node } };
  }

  private graphqlAddProjectItem(variables: Record<string, unknown>) {
    const itemId = `PVTI_${this.nextProjectItem++}`;
    const contentId = String(variables.contentId);
    this.projectItems.set(itemId, { contentId });
    this.contentToProjectItem.set(contentId, itemId);
    return { data: { addProjectV2ItemById: { item: { id: itemId } } } };
  }

  private graphqlSetProjectStatus(variables: Record<string, unknown>) {
    const item = this.projectItems.get(String(variables.itemId));
    if (item === undefined) return { errors: [{ message: 'project item missing' }] };
    item.optionId = String(variables.optionId);
    return {
      data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } },
    };
  }

  private graphqlIssueProjectItems(variables: Record<string, unknown>) {
    const itemId = this.contentToProjectItem.get(String(variables.issueId));
    const nodes = itemId === undefined ? [] : [{ id: itemId, project: { id: 'PVT_project' } }];
    return {
      data: {
        node: {
          projectItems: {
            nodes,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    };
  }

  private graphqlRemoveProjectItem(variables: Record<string, unknown>) {
    const itemId = String(variables.itemId);
    const item = this.projectItems.get(itemId);
    if (item !== undefined) this.contentToProjectItem.delete(item.contentId);
    this.projectItems.delete(itemId);
    return { data: { deleteProjectV2Item: { deletedItemId: variables.itemId } } };
  }

  private graphqlHandlers(): [string, (variables: Record<string, unknown>) => unknown][] {
    return [
      ['query MirrorProject(', () => this.graphqlProjectSetup()],
      ['query MirrorProjectItemStatus(', variables => this.graphqlReadProjectStatus(variables)],
      ['query MirrorIssueProjectItems(', variables => this.graphqlIssueProjectItems(variables)],
      ['mutation AddMirrorProjectItem(', variables => this.graphqlAddProjectItem(variables)],
      ['mutation SetMirrorProjectStatus(', variables => this.graphqlSetProjectStatus(variables)],
      ['mutation RemoveMirrorProjectItem(', variables => this.graphqlRemoveProjectItem(variables)],
    ];
  }

  async graphql(query: string, variables: Record<string, unknown>) {
    this.calls.push({ kind: 'graphql', query, variables: structuredClone(variables) });
    const handler = this.graphqlHandlers().find(([prefix]) => query.startsWith(prefix));
    if (handler !== undefined) return handler[1](variables);
    return { errors: [{ message: 'unhandled fake GraphQL operation' }] };
  }
}

export class MemoryQueue {
  state: MirrorQueueStateV1;

  constructor(state: MirrorQueueStateV1) {
    this.state = state;
  }

  static empty(project: MirrorQueueStateV1['key']['project'] = null): MemoryQueue {
    const key = { ...mirrorStateKey(), project };
    return new MemoryQueue(createMirrorQueueState(key));
  }

  static withEvents(events: MirrorEventV1[], project: MirrorQueueStateV1['key']['project'] = null) {
    const queue = MemoryQueue.empty(project);
    for (const event of events) queue.enqueue(event);
    return queue;
  }

  enqueue(event: MirrorEventV1): void {
    this.state = enqueueMirrorEvent(this.state, event).state;
  }

  readState(): MirrorQueueStateV1 {
    return this.state;
  }

  dueEvents(nowMs = 0) {
    return dueMirrorPendingEvents(this.state, nowMs);
  }

  trackProjection(event: MirrorEventV1): void {
    this.state = trackMirrorEventProjection(this.state, event);
  }

  markApplied(event: MirrorEventV1): void {
    this.state = markMirrorEventApplied(this.state, event).state;
  }

  recordFailure(event: MirrorEventV1, failure: MirrorFailureInput): void {
    this.state = recordMirrorEventFailure(this.state, event, failure, 0).state;
  }
}

export function baseConfig(project: GitHubMirrorConfigV1['project'] = null): GitHubMirrorConfigV1 {
  return { repository: 'owner/repo', project };
}

export function testProject(): NonNullable<GitHubMirrorConfigV1['project']> {
  return {
    ownerType: 'org',
    owner: 'owner',
    number: 7,
    statusField: 'Status',
    statusMap: {
      open: 'Open',
      in_progress: 'In progress',
      blocked: 'Blocked',
      deferred: 'Deferred',
      closed: 'Closed',
      pinned: 'Pinned',
      hooked: 'Hooked',
    },
  };
}

export function keyForProject(project: NonNullable<GitHubMirrorConfigV1['project']>) {
  return {
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  } as const;
}

export function resolvedProjectFixture() {
  return {
    projectId: 'PVT_project',
    statusFieldId: 'PVTSSF_status',
    options: [
      { id: 'opt-blocked', name: 'Blocked' },
      { id: 'opt-closed', name: 'Closed' },
      { id: 'opt-deferred', name: 'Deferred' },
      { id: 'opt-hooked', name: 'Hooked' },
      { id: 'opt-progress', name: 'In progress' },
      { id: 'opt-open', name: 'Open' },
      { id: 'opt-pinned', name: 'Pinned' },
    ],
  };
}

export function makeProjector(input: {
  transport: FakeGitHubTransport;
  queue: MemoryQueue;
  store: MemoryMirrorGitHubProjectionStore;
  project?: GitHubMirrorConfigV1['project'];
  mutationSpacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  issueTypeMap?: Record<string, string | null>;
}): GitHubMirrorProjector {
  const project = input.project ?? null;
  const config = {
    ...baseConfig(project),
    ...(input.issueTypeMap === undefined ? {} : { issueTypeMap: input.issueTypeMap }),
  };
  const sleep = input.sleep ?? (async () => undefined);
  return new GitHubMirrorProjector({
    config,
    transport: input.transport,
    queue: input.queue,
    projectionStore: input.store,
    mutationSpacingMs: input.mutationSpacingMs,
    sleep,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(project === null ? {} : { resolvedProject: resolvedProjectFixture() }),
  });
}

export function storeFor(project: MirrorQueueStateV1['key']['project'] = null) {
  return new MemoryMirrorGitHubProjectionStore({ ...mirrorStateKey(), project });
}

export function selectedEvent(input: {
  sequence: string;
  id?: string;
  item?: Partial<MirrorWorkItemV1>;
}) {
  return mirrorEvent({
    sequence: input.sequence,
    eventId: `event-${input.sequence}`,
    item: { id: input.id ?? 'bd-1', labels: [MIRROR_LEAF_LABEL], ...input.item },
  });
}

export function required<T>(
  value: T | null | undefined,
  message = 'required test fixture missing'
): T {
  if (value === undefined) assert.fail(message);
  if (value === null) assert.fail(message);
  return value;
}

export function firstRestBody(input: {
  transport: FakeGitHubTransport;
  method: string;
  includes: string;
}): Record<string, unknown> {
  const call = required(
    input.transport.restCalls({ method: input.method, includes: input.includes })[0],
    `missing ${input.method} ${input.includes} call`
  );
  return call.body as Record<string, unknown>;
}

export function graphqlVariables(input: {
  calls: RecordedCall[];
  prefix: string;
}): Record<string, unknown> | undefined {
  const call = input.calls.find(
    row => row.kind === 'graphql' && row.query.startsWith(input.prefix)
  );
  if (call?.kind !== 'graphql') return undefined;
  return call.variables;
}

export function graphqlCallCount(input: { calls: RecordedCall[]; prefix: string }): number {
  return input.calls.filter(call => call.kind === 'graphql' && call.query.startsWith(input.prefix))
    .length;
}

export function graphqlCallsOmitField(input: { calls: RecordedCall[]; field: string }): boolean {
  return input.calls
    .filter((call): call is RecordedGraphqlCall => call.kind === 'graphql')
    .every(call => !call.query.includes(input.field));
}

export function outcomeFailure(input: {
  summary: { outcomes: { failure?: unknown }[] };
  index: number;
}): Record<string, unknown> {
  const failure = input.summary.outcomes[input.index]?.failure;
  assert.notEqual(failure, undefined);
  return failure as Record<string, unknown>;
}

export function remoteMapping(input: {
  state: MirrorGitHubProjectionStateV1;
  backendId: string;
  issue: FakeIssue;
}): MirrorGitHubProjectionStateV1 {
  const item = input.state.items.find(row => row.backendId === input.backendId) ?? {
    backendId: input.backendId,
    desiredBlockedBy: [],
    omittedBlockedBy: [],
  };
  item.issueId = input.issue.id;
  item.issueNumber = input.issue.number;
  item.nodeId = input.issue.node_id;
  if (!input.state.items.includes(item)) input.state.items.push(item);
  input.state.items.sort((left, right) => (left.backendId < right.backendId ? -1 : 1));
  return input.state;
}
