import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GitHubMirrorProjector,
  MirrorDrainLockError,
  parseMirrorExternalIssueRef,
  type GitHubMirrorConfigV1,
  type MirrorGitHubTransport,
} from './mirror-github.ts';
import {
  extractMirrorBodyMarkers,
  neutralizeMirrorBackendMarkers,
  percentEncodeMirrorComponent,
  renderMirrorIssueBody,
  renderMirrorTombstoneBody,
} from './mirror-github-format.ts';
import {
  MemoryMirrorGitHubProjectionStore,
  mirrorProjectionItem,
  type MirrorGitHubProjectionStateV1,
} from './mirror-github-state.ts';
import {
  createMirrorQueueState,
  dueMirrorPendingEvents,
  enqueueMirrorEvent,
  markMirrorEventApplied,
  recordMirrorEventFailure,
  type MirrorFailureInput,
  type MirrorQueueStateV1,
} from './mirror-queue.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent, mirrorStateKey } from './mirror-test-utils.ts';
import type { MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';

interface RecordedRestCall {
  kind: 'rest';
  method: string;
  path: string;
  body: unknown;
}

interface RecordedGraphqlCall {
  kind: 'graphql';
  query: string;
  variables: Record<string, unknown>;
}

type RecordedCall = RecordedRestCall | RecordedGraphqlCall;

interface FakeIssue {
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
}

interface FakeRestInput {
  method: string;
  path: string;
  body: unknown;
  url: URL;
  parts: string[];
}

class FakeGitHubTransport implements MirrorGitHubTransport {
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
      return { status: failure?.status ?? 503, body: {}, headers: failure?.headers ?? {} };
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

  private routeList(url: URL) {
    const page = Number(url.searchParams.get('page') ?? '1');
    return {
      status: 200,
      body: page === 1 ? [...this.issues.values()].map(issue => structuredClone(issue)) : [],
      headers: {},
    };
  }

  private routeCreate(body: unknown) {
    const input =
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const issue = this.addIssue({
      title: typeof input.title === 'string' ? input.title : '',
      body: typeof input.body === 'string' ? input.body : '',
      type:
        typeof input.type === 'string'
          ? { name: input.type }
          : input.type === null
            ? null
            : { name: 'Task' },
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
    return { status: 200, body: rows, headers: {} };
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
    const owned =
      child !== undefined && this.parentByChild.get(child.number) === this.issueNumber(input);
    if (owned && child !== undefined) this.parentByChild.delete(child.number);
    return { status: 204, body: {}, headers: {} };
  }

  private routeListBlockedBy(input: FakeRestInput) {
    const ids = this.blockedBy.get(this.issueNumber(input)) ?? new Set<number>();
    const rows = [...ids]
      .map(id => this.issueById(id))
      .filter(row => row !== undefined)
      .map(row => structuredClone(row));
    return { status: 200, body: rows, headers: {} };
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
    const node =
      item === undefined
        ? null
        : {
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
    if (item !== undefined) item.optionId = String(variables.optionId);
    return {
      data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } },
    };
  }

  private graphqlRemoveProjectItem(variables: Record<string, unknown>) {
    this.projectItems.delete(String(variables.itemId));
    return { data: { deleteProjectV2Item: { deletedItemId: variables.itemId } } };
  }

  private graphqlHandlers(): [string, (variables: Record<string, unknown>) => unknown][] {
    return [
      ['query MirrorProject(', () => this.graphqlProjectSetup()],
      ['query MirrorProjectItemStatus(', variables => this.graphqlReadProjectStatus(variables)],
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

class MemoryQueue {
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

  markApplied(event: MirrorEventV1): void {
    this.state = markMirrorEventApplied(this.state, event).state;
  }

  recordFailure(event: MirrorEventV1, failure: MirrorFailureInput): void {
    this.state = recordMirrorEventFailure(this.state, event, failure, 0).state;
  }
}

function baseConfig(project: GitHubMirrorConfigV1['project'] = null): GitHubMirrorConfigV1 {
  return { repository: 'owner/repo', project };
}

function testProject(): NonNullable<GitHubMirrorConfigV1['project']> {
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

function resolvedProjectFixture() {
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

function makeProjector(input: {
  transport: FakeGitHubTransport;
  queue: MemoryQueue;
  store: MemoryMirrorGitHubProjectionStore;
  project?: GitHubMirrorConfigV1['project'];
  mutationSpacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): GitHubMirrorProjector {
  const project = input.project ?? null;
  return new GitHubMirrorProjector({
    config: baseConfig(project),
    transport: input.transport,
    queue: input.queue,
    projectionStore: input.store,
    mutationSpacingMs: input.mutationSpacingMs ?? 0,
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    ...(project === null ? {} : { resolvedProject: resolvedProjectFixture() }),
  });
}

function storeFor(project: MirrorQueueStateV1['key']['project'] = null) {
  return new MemoryMirrorGitHubProjectionStore({ ...mirrorStateKey(), project });
}

function selectedEvent(input: { sequence: string; id?: string; item?: Partial<MirrorWorkItemV1> }) {
  return mirrorEvent({
    sequence: input.sequence,
    eventId: `event-${input.sequence}`,
    item: { id: input.id ?? 'bd-1', labels: [MIRROR_LEAF_LABEL], ...input.item },
  });
}

function graphqlVariables(input: {
  calls: RecordedCall[];
  prefix: string;
}): Record<string, unknown> | undefined {
  const call = input.calls.find(
    row => row.kind === 'graphql' && row.query.startsWith(input.prefix)
  );
  if (call?.kind !== 'graphql') return undefined;
  return call.variables;
}

function graphqlCallsOmitField(input: { calls: RecordedCall[]; field: string }): boolean {
  return input.calls
    .filter((call): call is RecordedGraphqlCall => call.kind === 'graphql')
    .every(call => !call.query.includes(input.field));
}

function outcomeFailure(input: {
  summary: { outcomes: { failure?: unknown }[] };
  index: number;
}): Record<string, unknown> {
  const failure = input.summary.outcomes[input.index]?.failure;
  assert.notEqual(failure, undefined);
  return failure as Record<string, unknown>;
}

function remoteMapping(input: {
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

test('generated bodies use exact RFC 3986 uppercase percent encoding and one readable marker', () => {
  assert.equal(percentEncodeMirrorComponent({ value: 'bd:α/ id' }), 'bd%3A%CE%B1%2F%20id');
  const body = renderMirrorIssueBody({
    backend: 'bd:local',
    id: 'bd-1/α',
    backendBody: 'first <!-- bro:mirror: second',
  });
  assert.match(body, /&lt;!-- bro:mirror:/);
  assert.equal((body.match(/<!-- bro:mirror:v1:backend=/g) ?? []).length, 1);
  assert.ok(body.endsWith('<!-- bro:mirror:v1:backend=bd%3Alocal:id=bd-1%2F%CE%B1 -->'));
  assert.deepEqual(extractMirrorBodyMarkers({ value: body }), [
    { backend: 'bd:local', id: 'bd-1/α' },
  ]);
  assert.equal(
    neutralizeMirrorBackendMarkers({ value: '<!-- bro:mirror:x' }),
    '&lt;!-- bro:mirror:x'
  );
  assert.ok(
    renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' }).includes(
      'was deleted; this issue is retained'
    )
  );
});

test('create projects title, generated body, native type, hierarchy and dependency reads through exact endpoints', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const projector = makeProjector({ transport, queue, store });
  const summary = await projector.drain();
  assert.equal(summary.applied, 1);
  const creates = transport.restCalls({ method: 'POST', includes: '/issues' });
  assert.equal(creates.length, 1);
  const payload = creates[0]?.body as Record<string, unknown>;
  assert.equal(payload.title, 'Mirror me');
  assert.equal(payload.type, 'Task');
  assert.equal(
    payload.body,
    renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' })
  );
  assert.ok(transport.restCalls({ method: 'GET', includes: '/issues?state=all' }).length > 0);
  assert.ok(transport.restCalls({ method: 'GET', includes: '/issues/1/parent' }).length > 0);
  assert.ok(transport.restCalls({ method: 'GET', includes: '/issues/1/sub_issues' }).length > 0);
  assert.ok(
    transport.restCalls({ method: 'GET', includes: '/issues/1/dependencies/blocked_by' }).length > 0
  );
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.issueNumber, 1);
  assert.equal(queue.state.items[0]?.pending, undefined);
  assert.equal(queue.state.items[0]?.tracked, true);
});

test('at-least-once redelivery against recovered durable mapping is read-only when remote state already converged', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1' });
  const firstQueue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  await makeProjector({ transport, queue: firstQueue, store }).drain();
  const mutationsAfterCreate = transport.mutatingCalls().length;
  const redeliveryQueue = MemoryQueue.withEvents([event]);
  const summary = await makeProjector({ transport, queue: redeliveryQueue, store }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(transport.mutatingCalls().length, mutationsAfterCreate);
});

test('human edits to owned fields are overwritten while non-owned issue fields are not sent', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1' });
  const body = renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' });
  const remote = transport.addIssue({
    title: 'human title',
    body: 'human-owned-field-edit',
    state: 'closed',
    state_reason: 'completed',
    type: null,
    labels: ['human-label'],
    assignees: ['octocat'],
    milestone: 'v1',
    comments: 4,
  });
  const store = storeFor();
  store.mutate(state => ({
    state: remoteMapping({ state, backendId: 'bd-1', issue: remote }),
    value: undefined,
  }));
  const queue = MemoryQueue.withEvents([event]);
  await makeProjector({ transport, queue, store }).drain();
  const patches = transport.restCalls({ method: 'PATCH', includes: '/issues/1' });
  assert.equal(patches.length, 1);
  const patch = patches[0]?.body as Record<string, unknown>;
  assert.equal(patch.title, 'Mirror me');
  assert.equal(patch.body, body);
  assert.equal(patch.state, 'open');
  assert.equal(patch.state_reason, 'reopened');
  assert.equal(patch.type, 'Task');
  assert.equal(Object.hasOwn(patch, 'labels'), false);
  assert.equal(Object.hasOwn(patch, 'assignees'), false);
  assert.equal(Object.hasOwn(patch, 'milestone'), false);
  assert.deepEqual(transport.issues.get(1)?.labels, ['human-label']);
  assert.equal(transport.issues.get(1)?.comments, 4);
});

test('nearest selected ancestor collapses unselected intermediates and attach uses replace_parent', async () => {
  const transport = new FakeGitHubTransport();
  const parent = selectedEvent({
    sequence: '1',
    id: 'bd-parent',
    item: { issueType: 'epic', structural: true, labels: [] },
  });
  const child = mirrorEvent({
    sequence: '2',
    eventId: 'child',
    item: {
      id: 'bd-child',
      labels: [MIRROR_LEAF_LABEL],
      parentId: 'bd-middle',
      ancestors: [
        { id: 'bd-middle', issueType: 'task', structural: false, labels: [] },
        { id: 'bd-parent', issueType: 'epic', structural: true, labels: [] },
      ],
    },
  });
  const queue = MemoryQueue.withEvents([parent, child]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.applied, 2);
  const attach = transport.restCalls({ method: 'POST', includes: '/issues/1/sub_issues' });
  assert.equal(attach.length, 1);
  assert.deepEqual(attach[0]?.body, { sub_issue_id: 1001, replace_parent: true });
  assert.equal(transport.parentByChild.get(2), 1);
});

test('owned hierarchy removes human-created children absent from the desired set', async () => {
  const transport = new FakeGitHubTransport();
  const parentEvent = selectedEvent({
    sequence: '1',
    id: 'bd-parent',
    item: { issueType: 'epic', structural: true, labels: [] },
  });
  const parentIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-parent', backendBody: 'backend body' }),
    type: { name: 'Epic' },
  });
  const stranger = transport.addIssue({ title: 'human child' });
  transport.parentByChild.set(stranger.number, parentIssue.number);
  const store = storeFor();
  store.mutate(state => ({
    state: remoteMapping({ state, backendId: 'bd-parent', issue: parentIssue }),
    value: undefined,
  }));
  const queue = MemoryQueue.withEvents([parentEvent]);
  await makeProjector({ transport, queue, store }).drain();
  const removals = transport.restCalls({
    method: 'DELETE',
    includes: `/issues/${parentIssue.number}/sub_issue`,
  });
  assert.equal(removals.length, 1);
  assert.deepEqual(removals[0]?.body, { sub_issue_id: stranger.id });
  assert.equal(transport.parentByChild.has(stranger.number), false);
});

test('blocked-by projection is exact: stale human links are removed and selected blockers are added', async () => {
  const transport = new FakeGitHubTransport();
  const blockerEvent = selectedEvent({ sequence: '1', id: 'bd-blocker' });
  const blockedEvent = selectedEvent({
    sequence: '2',
    id: 'bd-blocked',
    item: { blockedBy: ['bd-blocker'] },
  });
  const queue = MemoryQueue.withEvents([blockerEvent, blockedEvent]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.applied, 2);
  const blockedIssueNumber = 2;
  const adds = transport.restCalls({
    method: 'POST',
    includes: `/issues/${blockedIssueNumber}/dependencies/blocked_by`,
  });
  assert.equal(adds.length, 1);
  assert.deepEqual(adds[0]?.body, { issue_id: 1000 });
  assert.deepEqual([...(transport.blockedBy.get(blockedIssueNumber) ?? [])], [1000]);

  const human = transport.addIssue({ title: 'human blocker' });
  transport.blockedBy.get(blockedIssueNumber)?.add(human.id);
  const redelivery = MemoryQueue.withEvents([blockedEvent]);
  await makeProjector({ transport, queue: redelivery, store }).drain();
  const removals = transport.restCalls({
    method: 'DELETE',
    includes: `/issues/${blockedIssueNumber}/dependencies/blocked_by/${human.id}`,
  });
  assert.equal(removals.length, 1);
  assert.equal(transport.blockedBy.get(blockedIssueNumber)?.has(human.id), false);
});

test('unselected dependency targets are omitted in state while pending selected endpoints wait without failure', async () => {
  const transport = new FakeGitHubTransport();
  const waitingTarget = selectedEvent({ sequence: '2', id: 'bd-target' });
  const blocked = selectedEvent({
    sequence: '1',
    id: 'bd-blocked',
    item: { blockedBy: ['bd-target', 'bd-unselected'] },
  });
  const queue = MemoryQueue.withEvents([blocked, waitingTarget]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.waiting, 1);
  assert.equal(summary.failed, 0);
  const item = mirrorProjectionItem(store.readState(), 'bd-blocked');
  assert.deepEqual(item?.desiredBlockedBy, ['bd-target']);
  assert.deepEqual(item?.omittedBlockedBy, ['bd-unselected']);
  assert.deepEqual(store.readState().omissions, [
    { backendId: 'bd-blocked', kind: 'blocked-by', targetId: 'bd-unselected', sequence: '1' },
  ]);
  assert.equal(queue.state.items.find(row => row.id === 'bd-blocked')?.pending !== undefined, true);
});

test('creating an already closed item closes it as completed after creation', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1', id: 'bd-1', item: { status: 'closed' } });
  const queue = MemoryQueue.withEvents([event]);
  await makeProjector({ transport, queue, store: storeFor() }).drain();
  const patches = transport.restCalls({ method: 'PATCH', includes: '/issues/1' });
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0]?.body, { state: 'closed', state_reason: 'completed' });
  assert.equal(transport.issues.get(1)?.state, 'closed');
});

test('backend delete writes a retained not-planned tombstone and removes project membership and parent', async () => {
  const transport = new FakeGitHubTransport();
  const project = testProject();
  const parent = transport.addIssue();
  const remote = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
  });
  transport.parentByChild.set(remote.number, parent.number);
  const store = storeFor({
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  });
  store.mutate(state => {
    remoteMapping({ state, backendId: 'bd-1', issue: remote });
    const item = mirrorProjectionItem(state, 'bd-1');
    if (item !== undefined) item.projectItemId = 'PVTI_existing';
    return { state, value: undefined };
  });
  transport.projectItems.set('PVTI_existing', { contentId: remote.node_id, optionId: 'opt-open' });
  const create = selectedEvent({ sequence: '1' });
  const tombstone = mirrorEvent({
    sequence: '2',
    eventId: 'delete-2',
    op: 'delete',
    subject: { id: 'bd-1', deleted: true },
  });
  const queue = MemoryQueue.empty({
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  });
  queue.enqueue(create);
  queue.markApplied(create);
  queue.enqueue(tombstone);
  const summary = await makeProjector({ transport, queue, store, project }).drain();
  assert.equal(summary.failed, 0);
  const patch = transport.restCalls({ method: 'PATCH', includes: `/issues/${remote.number}` }).at(0)
    ?.body as Record<string, unknown>;
  assert.equal(patch.state, 'closed');
  assert.equal(patch.state_reason, 'not_planned');
  assert.equal(patch.body, renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' }));
  assert.equal(transport.parentByChild.has(remote.number), false);
  assert.equal(transport.projectItems.has('PVTI_existing'), false);
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.projectItemId, undefined);
});

test('Projects membership and configured status use GraphQL ids and never write derived rollup fields', async () => {
  const transport = new FakeGitHubTransport();
  const project = testProject();
  const event = selectedEvent({
    sequence: '1',
    id: 'bd-1',
    item: { status: 'in_progress' },
  });
  const keyProject = {
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  } as const;
  const queue = MemoryQueue.withEvents([event], keyProject);
  const store = storeFor(keyProject);
  const summary = await makeProjector({ transport, queue, store, project }).drain();
  assert.equal(summary.failed, 0);
  assert.deepEqual(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation AddMirrorProjectItem(' }),
    { projectId: 'PVT_project', contentId: 'I_node_1000' }
  );
  assert.deepEqual(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation SetMirrorProjectStatus(' }),
    {
      projectId: 'PVT_project',
      itemId: 'PVTI_1',
      fieldId: 'PVTSSF_status',
      optionId: 'opt-progress',
    }
  );
  assert.equal(
    graphqlCallsOmitField({ calls: transport.calls, field: 'Sub-issue progress' }),
    true
  );
  assert.equal(graphqlCallsOmitField({ calls: transport.calls, field: 'Parent issue' }), true);
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.projectStatus, 'in_progress');
});

test('marker recovery adopts an existing issue instead of creating a duplicate', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1' });
  const existing = transport.addIssue({
    title: 'Mirror me',
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
    type: { name: 'Task' },
  });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(transport.restCalls({ method: 'POST', includes: '/issues' }).length, 0);
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.issueNumber, existing.number);
});

test('external-ref recovery adopts an unmarked configured-repository issue and writes the marker', async () => {
  const transport = new FakeGitHubTransport();
  const external = transport.addIssue({
    title: 'old title',
    body: 'human body',
    type: null,
  });
  const event = mirrorEvent({
    sequence: '1',
    item: {
      id: 'bd-1',
      labels: [MIRROR_LEAF_LABEL],
      externalRef: 'https://github.com/owner/repo/issues/1',
    },
  });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  await makeProjector({ transport, queue, store }).drain();
  assert.equal(transport.restCalls({ method: 'POST', includes: '/issues' }).length, 0);
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.issueNumber, external.number);
  assert.equal(
    transport.issues.get(external.number)?.body,
    renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' })
  );
});

test('duplicate recovery markers become a provenance-carrying dead letter', async () => {
  const transport = new FakeGitHubTransport();
  transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'one' }),
  });
  transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'two' }),
  });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  const failure = outcomeFailure({ summary, index: 0 });
  assert.equal(failure.class, 'duplicate-marker');
  assert.equal(failure.operationClass, 'recovery');
  const item = queue.state.items.find(row => row.id === 'bd-1');
  assert.equal(item?.pending, undefined);
  assert.equal(item?.deadLetters[0]?.code, 'mirror.duplicate-marker');
  assert.equal(store.readState().lastError?.stage, 'scan-repository-markers');
});

test('delete recovery tombstones a marked remote issue when durable projection mapping is lost', async () => {
  const transport = new FakeGitHubTransport();
  const remote = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
  });
  const create = selectedEvent({ sequence: '1' });
  const tombstone = mirrorEvent({
    sequence: '2',
    eventId: 'delete-2',
    op: 'delete',
    subject: { id: 'bd-1', deleted: true },
  });
  const queue = MemoryQueue.empty();
  queue.enqueue(create);
  queue.markApplied(create);
  queue.enqueue(tombstone);
  const summary = await makeProjector({ transport, queue, store: storeFor() }).drain();
  assert.equal(summary.failed, 0);
  assert.equal(transport.issues.get(remote.number)?.state, 'closed');
  assert.equal(transport.issues.get(remote.number)?.state_reason, 'not_planned');
  assert.equal(
    transport.issues.get(remote.number)?.body,
    renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' })
  );
});

test('project delete is idempotent when the project item was already removed', async () => {
  const transport = new FakeGitHubTransport();
  const project = testProject();
  const keyProject = {
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  } as const;
  const remote = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
  });
  const store = storeFor(keyProject);
  store.mutate(state => {
    remoteMapping({ state, backendId: 'bd-1', issue: remote });
    const item = mirrorProjectionItem(state, 'bd-1');
    if (item !== undefined) item.projectItemId = 'PVTI_already_removed';
    return { state, value: undefined };
  });
  const create = selectedEvent({ sequence: '1' });
  const tombstone = mirrorEvent({
    sequence: '2',
    eventId: 'delete-2',
    op: 'delete',
    subject: { id: 'bd-1', deleted: true },
  });
  const queue = MemoryQueue.empty(keyProject);
  queue.enqueue(create);
  queue.markApplied(create);
  queue.enqueue(tombstone);
  const summary = await makeProjector({ transport, queue, store, project }).drain();
  assert.equal(summary.failed, 0);
  assert.equal(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation RemoveMirrorProjectItem(' }),
    undefined
  );
});

test('marker and externalRef disagreement is a recovery dead letter, not an adoption', async () => {
  const transport = new FakeGitHubTransport();
  transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
  });
  transport.addIssue({ title: 'external candidate', body: 'human body' });
  const event = selectedEvent({
    sequence: '1',
    item: { externalRef: 'https://github.com/owner/repo/issues/2' },
  });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  const failure = outcomeFailure({ summary, index: 0 });
  assert.equal(failure.class, 'duplicate-marker');
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-1')?.issueNumber, undefined);
  assert.equal(transport.restCalls({ method: 'PATCH', includes: '/issues/1' }).length, 0);
});

test('enterprise recovery accepts only the configured server issue host', () => {
  const input = {
    repository: 'owner/repo',
    apiUrl: 'https://ghe.example.com/api/v3',
  };
  assert.equal(
    parseMirrorExternalIssueRef({
      ...input,
      externalRef: 'https://github.com/owner/repo/issues/42',
    }),
    undefined
  );
  assert.equal(
    parseMirrorExternalIssueRef({
      ...input,
      externalRef: 'https://ghe.example.com/owner/repo/issues/42',
    }),
    42
  );
});

test('recovery keeps a mirror-marked child link while desired hierarchy facts are unknown', async () => {
  const transport = new FakeGitHubTransport();
  const parentEvent = selectedEvent({
    sequence: '1',
    id: 'bd-parent',
    item: { issueType: 'epic', structural: true, labels: [] },
  });
  const parentIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-parent', backendBody: 'parent body' }),
  });
  const childIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-child', backendBody: 'child body' }),
  });
  transport.parentByChild.set(childIssue.number, parentIssue.number);
  const queue = MemoryQueue.withEvents([parentEvent]);
  const summary = await makeProjector({ transport, queue, store: storeFor() }).drain();
  assert.equal(summary.failed, 0);
  assert.equal(
    transport.restCalls({ method: 'DELETE', includes: `/issues/${parentIssue.number}/sub_issue` })
      .length,
    0
  );
  assert.equal(transport.parentByChild.get(childIssue.number), parentIssue.number);
});

test('overlapping drains for one memory projection store are rejected as mirror.locked', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => {
    openGate = resolve;
  });
  let entered = false;
  const sleep = async (ms: number): Promise<void> => {
    if (ms === 1 && !entered) {
      entered = true;
      await gate;
    }
  };
  const first = makeProjector({ transport, queue, store, mutationSpacingMs: 1, sleep });
  const second = makeProjector({ transport, queue, store });
  const firstDrain = first.drain();
  let lockError: unknown;
  try {
    await second.drain();
  } catch (error) {
    lockError = error;
  }
  assert.ok(lockError instanceof MirrorDrainLockError);
  assert.equal(lockError.code, 'mirror.locked');
  openGate();
  const summary = await firstDrain;
  assert.equal(summary.applied, 1);
});

test('server failure keeps work pending with sanitized status, stage provenance, and backoff', async () => {
  const transport = new FakeGitHubTransport();
  transport.failNextRest({ method: 'POST', includes: '/issues', status: 503 });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.outcomes[0]?.failure, {
    class: 'server',
    operationClass: 'object',
    stage: 'create-issue',
    sanitizedHttpStatus: 503,
  });
  const item = queue.state.items.find(row => row.id === 'bd-1');
  assert.equal(item?.pending?.consecutiveFailures, 1);
  assert.equal(item?.pending?.nextAttemptAt, 1_000);
  assert.deepEqual(store.readState().lastError, {
    backendId: 'bd-1',
    sequence: '1',
    operationClass: 'object',
    stage: 'create-issue',
    sanitizedHttpStatus: 503,
    code: 'server',
  });
});

test('an unmapped backend issue type is an invalid-configuration dead letter', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({
    sequence: '1',
    id: 'bd-1',
    item: { issueType: 'custom' },
  });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.equal(summary.outcomes[0]?.failure?.class, 'invalid-configuration');
  assert.equal(queue.state.items[0]?.deadLetters[0]?.code, 'mirror.invalid-configuration');
  assert.equal(transport.mutatingCalls().length, 0);
});

test('a state-mapped missing remote issue is a missing-remote dead letter, never a duplicate create', async () => {
  const transport = new FakeGitHubTransport();
  const ghost = {
    id: 9999,
    number: 99,
    node_id: 'I_missing',
  } as FakeIssue;
  const store = storeFor();
  store.mutate(state => ({
    state: remoteMapping({ state, backendId: 'bd-1', issue: ghost }),
    value: undefined,
  }));
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.equal(summary.outcomes[0]?.failure?.class, 'missing-remote');
  assert.equal(transport.restCalls({ method: 'POST', includes: '/issues' }).length, 0);
  assert.equal(queue.state.items[0]?.deadLetters[0]?.code, 'mirror.missing-remote');
});

test('a same-id marker owned by another backend is a conflict rather than adoption evidence', async () => {
  const transport = new FakeGitHubTransport();
  transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'other-backend', id: 'bd-1', backendBody: 'foreign' }),
  });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.equal(summary.outcomes[0]?.failure?.class, 'duplicate-marker');
  assert.equal(transport.restCalls({ method: 'POST', includes: '/issues' }).length, 0);
});

test('rate-limit failure honors Retry-After and remains retryable rather than dead-lettered', async () => {
  const transport = new FakeGitHubTransport();
  transport.failNextRest({
    method: 'POST',
    includes: '/issues',
    status: 429,
    headers: { 'retry-after': '2' },
  });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.equal(summary.outcomes[0]?.failure?.class, 'rate-limit');
  const item = queue.state.items.find(row => row.id === 'bd-1');
  assert.equal(item?.pending?.consecutiveFailures, 1);
  assert.equal(item?.pending?.nextAttemptAt, 2_000);
  assert.deepEqual(item?.deadLetters, []);
});
