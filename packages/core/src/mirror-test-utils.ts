/** Shared mirror fixtures for the BRO-72 unit tests. */
import type { MirrorEventOp, MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';
import type { MirrorStateKeyV1 } from './mirror-queue.ts';

export function mirrorWorkItem(patch: Partial<MirrorWorkItemV1> = {}): MirrorWorkItemV1 {
  return {
    id: 'bd-1',
    issueType: 'task',
    structural: false,
    ephemeral: false,
    title: 'Mirror me',
    body: 'backend body',
    status: 'open',
    labels: [],
    parentId: null,
    ancestors: [],
    blockedBy: [],
    ...patch,
  };
}

export interface MirrorEventFixture {
  eventId?: string;
  backend?: string;
  backendInstance?: string;
  sequence?: string;
  op?: MirrorEventOp;
  item?: Partial<MirrorWorkItemV1>;
  subject?: MirrorEventV1['subject'];
  edge?: MirrorEventV1['edge'];
  occurredAt?: string;
}

export function mirrorEvent(fixture: MirrorEventFixture = {}): MirrorEventV1 {
  return {
    eventVersion: 1,
    eventId: fixture.eventId ?? `event-${fixture.sequence ?? '1'}`,
    backend: fixture.backend ?? 'bd',
    backendInstance: fixture.backendInstance ?? 'bd:0123456789abcdef',
    sequence: fixture.sequence ?? '1',
    occurredAt: fixture.occurredAt ?? '2026-01-02T03:04:05.000Z',
    op: fixture.op ?? 'update',
    subject: fixture.subject ?? mirrorWorkItem(fixture.item),
    ...(fixture.edge === undefined ? {} : { edge: fixture.edge }),
  };
}

export function mirrorStateKey(): MirrorStateKeyV1 {
  return {
    backend: 'bd',
    backendInstance: 'bd:0123456789abcdef',
    apiUrl: 'https://api.github.com',
    repository: 'owner/repo',
    project: null,
  };
}
