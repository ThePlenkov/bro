import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MirrorDrainLockError, parseMirrorExternalIssueRef } from './mirror-github.ts';
import {
  extractMirrorBodyMarkers,
  neutralizeMirrorBackendMarkers,
  percentEncodeMirrorComponent,
  renderMirrorIssueBody,
  renderMirrorTombstoneBody,
} from './mirror-github-format.ts';
import { mirrorProjectionItem } from './mirror-github-state.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent } from './mirror-test-utils.ts';
import {
  FakeGitHubTransport,
  type FakeIssue,
  graphqlCallCount,
  graphqlCallsOmitField,
  graphqlVariables,
  keyForProject,
  makeProjector,
  MemoryQueue,
  outcomeFailure,
  remoteMapping,
  required,
  firstRestBody,
  selectedEvent,
  storeFor,
  testProject,
} from './mirror-github-testkit.ts';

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
  const payload = required(creates[0]).body as Record<string, unknown>;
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
  assert.equal(required(mirrorProjectionItem(store.readState(), 'bd-1')).issueNumber, 1);
  const firstItem = required(queue.state.items[0]);
  assert.equal(firstItem.pending, undefined);
  assert.equal(firstItem.tracked, true);
});

interface NativeTypeCase {
  name: string;
  backendType: string;
  issueTypeMap?: Record<string, string | null>;
  expected: string | null;
  unmapped?: boolean;
}

const NATIVE_TYPE_CASES: NativeTypeCase[] = [
  { name: 'default epic', backendType: 'epic', expected: 'Epic' },
  { name: 'default task', backendType: 'task', expected: 'Task' },
  { name: 'default bug', backendType: 'bug', expected: 'Bug' },
  { name: 'default feature', backendType: 'feature', expected: 'Feature' },
  { name: 'default chore', backendType: 'chore', expected: 'Task' },
  {
    name: 'custom replacement',
    backendType: 'bug',
    issueTypeMap: { bug: 'Defect', task: null },
    expected: 'Defect',
  },
  {
    name: 'custom explicit null',
    backendType: 'task',
    issueTypeMap: { bug: 'Defect', task: null },
    expected: null,
  },
  {
    name: 'custom map replaces defaults',
    backendType: 'epic',
    issueTypeMap: { bug: 'Defect', task: null },
    expected: null,
    unmapped: true,
  },
];

test('native issue types use the full default map and replacement custom maps without type labels', async () => {
  for (const row of NATIVE_TYPE_CASES) {
    const transport = new FakeGitHubTransport();
    const event = selectedEvent({ sequence: '1', item: { issueType: row.backendType } });
    const queue = MemoryQueue.withEvents([event]);
    const summary = await makeProjector({
      transport,
      queue,
      store: storeFor(),
      issueTypeMap: row.issueTypeMap,
    }).drain();
    if (row.unmapped === true) {
      assert.equal(summary.failed, 1, row.name);
      assert.equal(outcomeFailure({ summary, index: 0 }).class, 'invalid-configuration', row.name);
      assert.equal(transport.mutatingCalls().length, 0, row.name);
      continue;
    }
    assert.equal(summary.failed, 0, row.name);
    const payload = firstRestBody({ transport, method: 'POST', includes: '/issues' });
    assert.equal(Object.hasOwn(payload, 'labels'), false, row.name);
    if (row.expected === null) assert.equal(Object.hasOwn(payload, 'type'), false, row.name);
    else assert.equal(payload.type, row.expected, row.name);
  }
});

test('at-least-once redelivery is read-only across object, Project, hierarchy, and dependency state', async () => {
  const transport = new FakeGitHubTransport();
  const project = testProject();
  const keyProject = keyForProject(project);
  const parentEvent = selectedEvent({
    sequence: '1',
    id: 'bd-parent',
    item: { issueType: 'epic', structural: true, labels: [] },
  });
  const blockerEvent = selectedEvent({ sequence: '2', id: 'bd-blocker' });
  const childEvent = selectedEvent({
    sequence: '3',
    id: 'bd-child',
    item: {
      parentId: 'bd-parent',
      ancestors: [{ id: 'bd-parent', issueType: 'epic', structural: true, labels: [] }],
      blockedBy: ['bd-blocker'],
    },
  });
  const firstQueue = MemoryQueue.withEvents([parentEvent, blockerEvent, childEvent], keyProject);
  const store = storeFor(keyProject);
  await makeProjector({ transport, queue: firstQueue, store, project }).drain();
  const mutationsAfterCreate = transport.mutatingCalls().length;
  const projectSnapshot = structuredClone([...transport.projectItems.entries()]);
  const parentSnapshot = structuredClone([...transport.parentByChild.entries()]);
  const blockedSnapshot = structuredClone(
    [...transport.blockedBy.entries()].map(([number, ids]) => [number, [...ids]])
  );
  const redeliveryQueue = MemoryQueue.withEvents([childEvent], keyProject);
  const summary = await makeProjector({
    transport,
    queue: redeliveryQueue,
    store,
    project,
  }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(transport.mutatingCalls().length, mutationsAfterCreate);
  assert.deepEqual([...transport.projectItems.entries()], projectSnapshot);
  assert.deepEqual([...transport.parentByChild.entries()], parentSnapshot);
  assert.deepEqual(
    [...transport.blockedBy.entries()].map(([number, ids]) => [number, [...ids]]),
    blockedSnapshot
  );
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
    reactions: { '+1': 3 },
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
  const patch = firstRestBody({ transport, method: 'PATCH', includes: '/issues/1' });
  assert.equal(patch.title, 'Mirror me');
  assert.equal(patch.body, body);
  assert.equal(patch.state, 'open');
  assert.equal(patch.state_reason, 'reopened');
  assert.equal(patch.type, 'Task');
  assert.equal(Object.hasOwn(patch, 'labels'), false);
  assert.equal(Object.hasOwn(patch, 'assignees'), false);
  assert.equal(Object.hasOwn(patch, 'milestone'), false);
  assert.equal(Object.hasOwn(patch, 'comments'), false);
  assert.equal(Object.hasOwn(patch, 'reactions'), false);
  const updated = required(transport.issues.get(1));
  assert.deepEqual(updated.labels, ['human-label']);
  assert.equal(updated.comments, 4);
  assert.deepEqual(updated.reactions, { '+1': 3 });
});

test('an already closed remote with the wrong state reason is corrected to completed', async () => {
  const transport = new FakeGitHubTransport();
  const event = mirrorEvent({
    sequence: '1',
    eventId: 'close-1',
    op: 'close',
    item: { id: 'bd-1', status: 'closed', labels: [MIRROR_LEAF_LABEL] },
  });
  const body = renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' });
  const remote = transport.addIssue({
    title: 'Mirror me',
    body,
    state: 'closed',
    state_reason: 'not_planned',
    type: { name: 'Task' },
  });
  const store = storeFor();
  store.mutate(state => ({
    state: remoteMapping({ state, backendId: 'bd-1', issue: remote }),
    value: undefined,
  }));
  const summary = await makeProjector({
    transport,
    queue: MemoryQueue.withEvents([event]),
    store,
  }).drain();
  assert.equal(summary.failed, 0);
  const patch = firstRestBody({ transport, method: 'PATCH', includes: '/issues/1' });
  assert.deepEqual(patch, { state_reason: 'completed' });
  assert.equal(required(transport.issues.get(1)).state_reason, 'completed');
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
  assert.deepEqual(required(attach[0]).body, { sub_issue_id: 1001, replace_parent: true });
  assert.equal(transport.parentByChild.get(2), 1);
});

test('a parent mapping with only an issue number still attaches a parentless child', async () => {
  const transport = new FakeGitHubTransport();
  const parentIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-parent', backendBody: 'parent' }),
  });
  const child = mirrorEvent({
    sequence: '1',
    eventId: 'child',
    item: {
      id: 'bd-child',
      labels: [MIRROR_LEAF_LABEL],
      parentId: 'bd-parent',
      ancestors: [{ id: 'bd-parent', issueType: 'epic', structural: true, labels: [] }],
    },
  });
  const store = storeFor();
  store.mutate(state => {
    remoteMapping({ state, backendId: 'bd-parent', issue: parentIssue });
    const mapping = mirrorProjectionItem(state, 'bd-parent');
    if (mapping !== undefined) delete mapping.issueId;
    return { state, value: undefined };
  });
  const queue = MemoryQueue.withEvents([child]);
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 0);
  const attach = transport.restCalls({
    method: 'POST',
    includes: `/issues/${parentIssue.number}/sub_issues`,
  });
  assert.equal(attach.length, 1);
  assert.equal(transport.parentByChild.get(2), parentIssue.number);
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
  assert.deepEqual(required(removals[0]).body, { sub_issue_id: stranger.id });
  assert.equal(transport.parentByChild.has(stranger.number), false);
});

test('a malformed parent read is loud server evidence rather than a missing parent', async () => {
  class MalformedParentTransport extends FakeGitHubTransport {
    override async rest(method: string, path: string, body?: unknown) {
      if (method === 'GET' && path.endsWith('/parent')) {
        return { status: 200, body: {}, headers: {} };
      }
      return super.rest(method, path, body);
    }
  }
  const transport = new MalformedParentTransport();
  const event = selectedEvent({ sequence: '1' });
  const remote = transport.addIssue({
    title: 'Mirror me',
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
    type: { name: 'Task' },
  });
  const store = storeFor();
  store.mutate(state => ({
    state: remoteMapping({ state, backendId: 'bd-1', issue: remote }),
    value: undefined,
  }));
  const summary = await makeProjector({
    transport,
    queue: MemoryQueue.withEvents([event]),
    store,
  }).drain();
  assert.equal(summary.failed, 1);
  const failure = outcomeFailure({ summary, index: 0 });
  assert.equal(failure.operationClass, 'sub-issue');
  assert.equal(failure.stage, 'read-parent');
});

test('relationship reads exhaust paginated sub-issue and blocked-by pages', async () => {
  const transport = new FakeGitHubTransport();
  const parentEvent = selectedEvent({
    sequence: '1',
    id: 'bd-parent',
    item: { issueType: 'epic', structural: true, labels: [] },
  });
  const blockedEvent = selectedEvent({ sequence: '2', id: 'bd-blocked' });
  const parentIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-parent', backendBody: 'parent' }),
  });
  const blockedIssue = transport.addIssue({
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-blocked', backendBody: 'blocked' }),
  });
  for (let index = 0; index < 101; index += 1) {
    const stale = transport.addIssue({ title: `stale ${index}` });
    transport.parentByChild.set(stale.number, parentIssue.number);
    const set = transport.blockedBy.get(blockedIssue.number) ?? new Set<number>();
    set.add(stale.id);
    transport.blockedBy.set(blockedIssue.number, set);
  }
  const store = storeFor();
  store.mutate(state => {
    remoteMapping({ state, backendId: 'bd-parent', issue: parentIssue });
    remoteMapping({ state, backendId: 'bd-blocked', issue: blockedIssue });
    return { state, value: undefined };
  });
  const queue = MemoryQueue.withEvents([parentEvent, blockedEvent]);
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 0);
  assert.equal(transport.parentByChild.size, 0);
  assert.equal(required(transport.blockedBy.get(blockedIssue.number)).size, 0);
  assert.equal(
    transport.restCalls({ method: 'GET', includes: 'sub_issues?per_page=100&page=2' }).length,
    1
  );
  assert.equal(
    transport.restCalls({ method: 'GET', includes: 'blocked_by?per_page=100&page=2' }).length,
    1
  );
  assert.equal(transport.restCalls({ method: 'DELETE', includes: '/sub_issue' }).length, 101);
  assert.equal(
    transport.restCalls({ method: 'DELETE', includes: '/dependencies/blocked_by/' }).length,
    101
  );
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
  assert.deepEqual(required(adds[0]).body, { issue_id: 1000 });
  assert.deepEqual([...required(transport.blockedBy.get(blockedIssueNumber))], [1000]);

  const human = transport.addIssue({ title: 'human blocker' });
  required(transport.blockedBy.get(blockedIssueNumber)).add(human.id);
  const redelivery = MemoryQueue.withEvents([blockedEvent]);
  await makeProjector({ transport, queue: redelivery, store }).drain();
  const removals = transport.restCalls({
    method: 'DELETE',
    includes: `/issues/${blockedIssueNumber}/dependencies/blocked_by/${human.id}`,
  });
  assert.equal(removals.length, 1);
  assert.deepEqual([...required(transport.blockedBy.get(blockedIssueNumber))], [1000]);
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
  const projector = makeProjector({ transport, queue, store });
  const summary = await projector.drain();
  assert.equal(summary.waiting, 1);
  assert.equal(summary.failed, 0);
  const item = mirrorProjectionItem(store.readState(), 'bd-blocked');
  const fact = required(item);
  assert.deepEqual(fact.desiredBlockedBy, ['bd-target']);
  assert.deepEqual(fact.omittedBlockedBy, ['bd-unselected']);
  assert.deepEqual(store.readState().omissions, [
    { backendId: 'bd-blocked', kind: 'blocked-by', targetId: 'bd-unselected', sequence: '1' },
  ]);
  assert.notEqual(
    required(queue.state.items.find(row => row.id === 'bd-blocked')).pending,
    undefined
  );
  const retry = await projector.drain();
  assert.equal(retry.applied, 1);
  assert.equal(retry.waiting, 0);
  assert.deepEqual([...required(transport.blockedBy.get(1))], [1001]);
});

test('creating an already closed item closes it as completed after creation', async () => {
  const transport = new FakeGitHubTransport();
  const event = selectedEvent({ sequence: '1', id: 'bd-1', item: { status: 'closed' } });
  const queue = MemoryQueue.withEvents([event]);
  await makeProjector({ transport, queue, store: storeFor() }).drain();
  const patches = transport.restCalls({ method: 'PATCH', includes: '/issues/1' });
  assert.equal(patches.length, 1);
  assert.deepEqual(required(patches[0]).body, { state: 'closed', state_reason: 'completed' });
  const create = firstRestBody({ transport, method: 'POST', includes: '/issues' });
  assert.equal(create.title, 'Mirror me');
  assert.equal(create.type, 'Task');
  assert.equal(
    create.body,
    renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' })
  );
  const closed = required(transport.issues.get(1));
  assert.equal(closed.state, 'closed');
  assert.equal(required(closed.type).name, 'Task');
  assert.equal(closed.body, create.body);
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
  const patch = firstRestBody({
    transport,
    method: 'PATCH',
    includes: `/issues/${remote.number}`,
  });
  assert.equal(patch.state, 'closed');
  assert.equal(patch.state_reason, 'not_planned');
  assert.equal(patch.body, renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' }));
  assert.equal(transport.parentByChild.has(remote.number), false);
  assert.equal(transport.projectItems.has('PVTI_existing'), false);
  assert.equal(required(mirrorProjectionItem(store.readState(), 'bd-1')).projectItemId, undefined);
});

test('Projects membership and configured status use GraphQL ids and never write derived rollup fields', async () => {
  const transport = new FakeGitHubTransport();
  const project = testProject();
  const event = selectedEvent({
    sequence: '1',
    id: 'bd-1',
    item: { status: 'in_progress' },
  });
  const keyProject = keyForProject(project);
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
  assert.equal(
    required(mirrorProjectionItem(store.readState(), 'bd-1')).projectStatus,
    'in_progress'
  );
  assert.deepEqual(
    [
      graphqlCallCount({ calls: transport.calls, prefix: 'mutation AddMirrorProjectItem(' }),
      graphqlCallCount({ calls: transport.calls, prefix: 'mutation SetMirrorProjectStatus(' }),
    ],
    [1, 1]
  );
  assert.equal(required(transport.projectItems.get('PVTI_1')).optionId, 'opt-progress');
  const setStatus = transport.calls.find(
    call => call.kind === 'graphql' && call.query.startsWith('mutation SetMirrorProjectStatus(')
  );
  if (setStatus?.kind !== 'graphql') assert.fail('missing SetMirrorProjectStatus GraphQL call');
  assert.equal(setStatus.query.includes('$optionId: String!'), true);
});

test('mutation spacing uses the one-second target interval through the injected clock', async () => {
  const transport = new FakeGitHubTransport();
  let now = 0;
  const slept: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    slept.push(ms);
    now += ms;
  };
  const event = selectedEvent({ sequence: '1', item: { status: 'closed' } });
  const queue = MemoryQueue.withEvents([event]);
  const summary = await makeProjector({
    transport,
    queue,
    store: storeFor(),
    sleep,
    now: () => now,
  }).drain();
  assert.equal(summary.failed, 0);
  assert.deepEqual(slept, [1_000]);
  assert.equal(now, 1_000);
});

test('overlapping drains for one memory state key are rejected as mirror.locked', async () => {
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
  const second = makeProjector({ transport, queue, store: storeFor() });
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

test('a canceled dormant blocker is omitted rather than waited on forever', async () => {
  const transport = new FakeGitHubTransport();
  const blockerSelected = selectedEvent({ sequence: '1', id: 'bd-blocker' });
  const blockerOptOut = mirrorEvent({
    sequence: '2',
    eventId: 'blocker-opt-out',
    item: { id: 'bd-blocker', labels: [] },
  });
  const blocked = selectedEvent({
    sequence: '3',
    id: 'bd-blocked',
    item: { blockedBy: ['bd-blocker'] },
  });
  const queue = MemoryQueue.withEvents([blockerSelected, blockerOptOut, blocked]);
  const summary = await makeProjector({ transport, queue, store: storeFor() }).drain();
  assert.equal(summary.waiting, 0);
  assert.equal(summary.applied, 1);
  assert.equal(
    transport.restCalls({ method: 'POST', includes: '/dependencies/blocked_by' }).length,
    0
  );
});

test('queue and projection state keys must agree before projection construction', () => {
  const transport = new FakeGitHubTransport();
  const queue = MemoryQueue.empty();
  const store = storeFor();
  store.mutate(state => {
    state.key.backendInstance = 'other-instance';
    return { state, value: undefined };
  });
  assert.throws(
    () => makeProjector({ transport, queue, store }),
    /does not match the locked durable-state and queue keys/
  );
});

test('a row canceled by a newer observation while an earlier item projects is skipped', async () => {
  const transport = new FakeGitHubTransport();
  const first = selectedEvent({ sequence: '1', id: 'bd-first' });
  const canceled = selectedEvent({ sequence: '2', id: 'bd-canceled' });
  const queue = MemoryQueue.withEvents([first, canceled]);
  const originalRest = transport.rest.bind(transport);
  let replaced = false;
  transport.rest = async (method, path, body) => {
    const firstCreate = [method === 'POST', path.endsWith('/issues'), !replaced].every(Boolean);
    if (firstCreate) {
      replaced = true;
      queue.enqueue(
        mirrorEvent({
          sequence: '3',
          eventId: 'canceling-update',
          item: { id: 'bd-canceled', labels: [] },
        })
      );
    }
    return originalRest(method, path, body);
  };
  const summary = await makeProjector({ transport, queue, store: storeFor() }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(transport.issues.size, 1);
  assert.equal(
    required(required(queue.state.items.find(row => row.id === 'bd-canceled')).pending).canceled,
    true
  );
});

test('server failure keeps work pending with sanitized status, stage provenance, and backoff', async () => {
  const transport = new FakeGitHubTransport();
  transport.failNextRest({ method: 'POST', includes: '/issues', status: 503 });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.failed, 1);
  assert.deepEqual(required(summary.outcomes[0]).failure, {
    class: 'server',
    operationClass: 'object',
    stage: 'create-issue',
    sanitizedHttpStatus: 503,
  });
  const item = required(queue.state.items.find(row => row.id === 'bd-1'));
  const pending = required(item.pending);
  assert.equal(pending.consecutiveFailures, 1);
  assert.equal(pending.nextAttemptAt, 1_000);
  assert.deepEqual(store.readState().lastError, {
    backendId: 'bd-1',
    sequence: '1',
    operationClass: 'object',
    stage: 'create-issue',
    sanitizedHttpStatus: 503,
    code: 'server',
  });
  assert.deepEqual(item.deadLetters, []);
  transport.failNextRest({ method: 'POST', includes: '/issues', status: 503 });
  const second = await makeProjector({ transport, queue, store }).drain(1_000);
  assert.equal(second.failed, 1);
  const retried = required(queue.state.items.find(row => row.id === 'bd-1'));
  const retryPending = required(retried.pending);
  assert.equal(retryPending.consecutiveFailures, 2);
  assert.equal(retryPending.nextAttemptAt, 2_000);
  assert.deepEqual(retried.deadLetters, []);
  const recovered = await makeProjector({ transport, queue, store }).drain(2_000);
  assert.equal(recovered.applied, 1);
  assert.equal(transport.issues.size, 1);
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
  assert.equal(outcomeFailure({ summary, index: 0 }).class, 'invalid-configuration');
  assert.equal(
    required(required(queue.state.items[0]).deadLetters[0]).code,
    'mirror.invalid-configuration'
  );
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
  assert.equal(outcomeFailure({ summary, index: 0 }).class, 'missing-remote');
  assert.equal(transport.restCalls({ method: 'POST', includes: '/issues' }).length, 0);
  assert.equal(
    required(required(queue.state.items[0]).deadLetters[0]).code,
    'mirror.missing-remote'
  );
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
  assert.equal(outcomeFailure({ summary, index: 0 }).class, 'rate-limit');
  const item = required(queue.state.items.find(row => row.id === 'bd-1'));
  const pending = required(item.pending);
  assert.equal(pending.consecutiveFailures, 1);
  assert.equal(pending.nextAttemptAt, 2_000);
  assert.deepEqual(item.deadLetters, []);
});
