import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMirrorExternalIssueRef } from './mirror-github.ts';
import { renderMirrorIssueBody, renderMirrorTombstoneBody } from './mirror-github-format.ts';
import { mirrorProjectionItem } from './mirror-github-state.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent } from './mirror-test-utils.ts';
import {
  FakeGitHubTransport,
  graphqlVariables,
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

class MembershipSequenceTransport extends FakeGitHubTransport {
  membershipReads = 0;
  private readonly pages: unknown[];

  constructor(pages: unknown[]) {
    super();
    this.pages = pages;
  }

  override async graphql(query: string, variables: Record<string, unknown>) {
    if (query.startsWith('query MirrorIssueProjectItems(')) {
      this.membershipReads += 1;
      return (
        this.pages.shift() ?? {
          data: {
            node: {
              projectItems: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        }
      );
    }
    return super.graphql(query, variables);
  }
}

function membershipPage(input: { nodes?: unknown[]; pageInfo: Record<string, unknown> }) {
  return {
    data: {
      node: {
        projectItems: {
          nodes: input.nodes ?? [],
          pageInfo: input.pageInfo,
        },
      },
    },
  };
}

function membershipRecoveryFixture(transport: FakeGitHubTransport) {
  const project = testProject();
  const keyProject = {
    ownerType: project.ownerType,
    owner: project.owner,
    number: project.number,
  } as const;
  const event = selectedEvent({ sequence: '1' });
  const remote = transport.addIssue({
    title: 'Mirror me',
    body: renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' }),
    type: { name: 'Task' },
  });
  return {
    event,
    remote,
    keyProject,
    project,
    queue: MemoryQueue.withEvents([event], keyProject),
    store: storeFor(keyProject),
  };
}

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

test('marker recovery reuses existing Project membership instead of adding a duplicate', async () => {
  const transport = new FakeGitHubTransport();
  const fixture = membershipRecoveryFixture(transport);
  transport.projectItems.set('PVTI_recovered', {
    contentId: fixture.remote.node_id,
    optionId: 'opt-open',
  });
  transport.contentToProjectItem.set(fixture.remote.node_id, 'PVTI_recovered');
  const summary = await makeProjector({
    transport,
    queue: fixture.queue,
    store: fixture.store,
    project: fixture.project,
  }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation AddMirrorProjectItem(' }),
    undefined
  );
  assert.equal(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation SetMirrorProjectStatus(' }),
    undefined
  );
  assert.equal(
    mirrorProjectionItem(fixture.store.readState(), 'bd-1')?.projectItemId,
    'PVTI_recovered'
  );
});

const MEMBERSHIP_PAGINATION_FAILURES = [
  {
    name: 'a malformed pagination flag instead of stopping early',
    pages: () => [membershipPage({ pageInfo: { hasNextPage: null, endCursor: null } })],
    expectedReads: 1,
  },
  {
    name: 'a malformed project row instead of adding a duplicate membership',
    pages: () => [
      membershipPage({
        nodes: [{ id: 'PVTI_malformed' }],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    ],
    expectedReads: 1,
  },
  {
    name: 'a repeated cursor instead of looping forever',
    pages: () => {
      const repeated = membershipPage({
        pageInfo: { hasNextPage: true, endCursor: 'cursor-a' },
      });
      return [repeated, repeated];
    },
    expectedReads: 2,
  },
];

for (const row of MEMBERSHIP_PAGINATION_FAILURES) {
  test(`project membership recovery rejects ${row.name}`, async () => {
    const transport = new MembershipSequenceTransport(row.pages());
    const fixture = membershipRecoveryFixture(transport);
    const summary = await makeProjector({
      transport,
      queue: fixture.queue,
      store: fixture.store,
      project: fixture.project,
    }).drain();
    assert.equal(summary.failed, 1);
    const failure = outcomeFailure({ summary, index: 0 });
    assert.equal(failure.operationClass, 'project');
    assert.equal(failure.stage, 'recover-project-membership');
    assert.equal(transport.membershipReads, row.expectedReads);
    assert.equal(transport.mutatingCalls().length, 0);
  });
}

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
  const final = required(transport.issues.get(external.number));
  assert.equal(
    final.body,
    renderMirrorIssueBody({ backend: 'bd', id: 'bd-1', backendBody: 'backend body' })
  );
  assert.equal(final.title, 'Mirror me');
  assert.equal(required(final.type).name, 'Task');
  assert.equal(final.state, 'open');
  const patch = firstRestBody({
    transport,
    method: 'PATCH',
    includes: `/issues/${external.number}`,
  });
  assert.equal(patch.title, 'Mirror me');
  assert.equal(patch.type, 'Task');
  assert.equal(patch.body, final.body);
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
  const item = required(queue.state.items.find(row => row.id === 'bd-1'));
  const deadLetter = required(item.deadLetters[0]);
  assert.equal(item.pending, undefined);
  assert.equal(deadLetter.code, 'mirror.duplicate-marker');
  assert.equal(deadLetter.backendId, 'bd-1');
  assert.equal(deadLetter.operation, 'update');
  assert.equal(deadLetter.sequence, '1');
  assert.notEqual(deadLetter.remediation, undefined);
  assert.equal(required(store.readState().lastError).stage, 'scan-repository-markers');
  assert.equal(transport.mutatingCalls().length, 0);
  assert.equal(required(transport.issues.get(1)).body.includes('one'), true);
  assert.equal(required(transport.issues.get(2)).body.includes('two'), true);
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
  const tombstoned = required(transport.issues.get(remote.number));
  assert.equal(tombstoned.state, 'closed');
  assert.equal(tombstoned.state_reason, 'not_planned');
  assert.equal(tombstoned.body, renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' }));
});

test('delete recovery removes Project membership rediscovered through issue recovery', async () => {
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
  transport.projectItems.set('PVTI_recovered', { contentId: remote.node_id, optionId: 'opt-open' });
  transport.contentToProjectItem.set(remote.node_id, 'PVTI_recovered');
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
  const summary = await makeProjector({
    transport,
    queue,
    store: storeFor(keyProject),
    project,
  }).drain();
  assert.equal(summary.failed, 0);
  assert.equal(transport.projectItems.has('PVTI_recovered'), false);
  const removal = required(
    graphqlVariables({ calls: transport.calls, prefix: 'mutation RemoveMirrorProjectItem(' })
  );
  assert.equal(removal.itemId, 'PVTI_recovered');
  assert.equal(
    transport.calls.some(
      call => call.kind === 'graphql' && call.query.startsWith('query MirrorIssueProjectItems(')
    ),
    true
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

test('a retained tombstone is a dead letter rather than reusable for a reappearing id', async () => {
  const transport = new FakeGitHubTransport();
  transport.addIssue({
    body: renderMirrorTombstoneBody({ backend: 'bd', id: 'bd-1' }),
    state: 'closed',
    state_reason: 'not_planned',
  });
  const event = selectedEvent({ sequence: '1' });
  const queue = MemoryQueue.withEvents([event]);
  const summary = await makeProjector({ transport, queue, store: storeFor() }).drain();
  assert.equal(summary.failed, 1);
  assert.equal(outcomeFailure({ summary, index: 0 }).class, 'tombstone-reuse');
  assert.equal(transport.restCalls({ method: 'PATCH', includes: '/issues/1' }).length, 0);
});

test('stale recovery scan evidence is validated by a fresh read before adoption', async () => {
  const transport = new FakeGitHubTransport();
  transport.addIssue({ title: 'shared external', body: 'human body' });
  const first = selectedEvent({
    sequence: '1',
    id: 'bd-a',
    item: { externalRef: 'https://github.com/owner/repo/issues/1' },
  });
  const second = selectedEvent({
    sequence: '2',
    id: 'bd-b',
    item: { externalRef: 'https://github.com/owner/repo/issues/1' },
  });
  const queue = MemoryQueue.withEvents([first, second]);
  const store = storeFor();
  const summary = await makeProjector({ transport, queue, store }).drain();
  assert.equal(summary.applied, 1);
  assert.equal(summary.failed, 1);
  assert.equal(outcomeFailure({ summary, index: 1 }).class, 'duplicate-marker');
  assert.equal(mirrorProjectionItem(store.readState(), 'bd-b')?.issueNumber, undefined);
  assert.equal(transport.issues.size, 1);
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
  assert.equal(outcomeFailure({ summary, index: 0 }).class, 'duplicate-marker');
  assert.equal(transport.mutatingCalls().length, 0);
  const issue = required(transport.issues.get(1));
  assert.equal(issue.title, 'issue 1');
  assert.equal(
    issue.body,
    renderMirrorIssueBody({ backend: 'other-backend', id: 'bd-1', backendBody: 'foreign' })
  );
  const deadLetter = required(required(queue.state.items[0]).deadLetters[0]);
  assert.equal(deadLetter.backendId, 'bd-1');
  assert.equal(deadLetter.operation, 'update');
  assert.equal(deadLetter.sequence, '1');
  assert.notEqual(deadLetter.remediation, undefined);
});
