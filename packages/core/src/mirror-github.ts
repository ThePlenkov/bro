/**
 * mirror-github — BRO-72 GitHub projection orchestrator. The four projection
 * stages (object, relationships, Project, recovery) live in separate modules;
 * this class only orders them, records deterministic facts/outcomes, and
 * serializes queue drains.
 */
import { holdFileLock, lockHolderPid, LockTimeout, staleLock } from './filelock.ts';
import { ioAppendPrivateText } from './io.ts';
import { MirrorObjectProjector } from './mirror-github-object.ts';
import { MirrorProjectProjector, type MirrorProjectOutcome } from './mirror-github-projections.ts';
import {
  validateMirrorGitHubResolvedProjectV1,
  validateMirrorProjectStatusMap,
  type MirrorGitHubResolvedProjectV1,
} from './mirror-github-project.ts';
import { MirrorRecoveryScanner } from './mirror-github-recovery.ts';
import {
  MirrorRelationshipProjector,
  nearestSelectedMirrorAncestor,
  orderedWaitingEndpoints,
  type MirrorDependencyPartition,
} from './mirror-github-relationships.ts';
import { MirrorGitHubRuntime, type NormalizedGitHubMirrorConfig } from './mirror-github-runtime.ts';
import {
  FileMirrorGitHubProjectionStore,
  mirrorProjectionItem,
  replaceMirrorProjectionOmissions,
  upsertMirrorProjectionItem,
  type MirrorGitHubProjectionStateV1,
  type MirrorGitHubProjectionStore,
} from './mirror-github-state.ts';
import type { MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';
import type {
  MirrorFailureClass,
  MirrorQueueStateV1,
  MirrorQueuedEventV1,
} from './mirror-queue.ts';
import type { MirrorSelectionOptions } from './mirror-selection.ts';
import {
  MirrorGitHubTransportError,
  MirrorProjectionFailure,
  type GitHubMirrorConfigV1,
  type MirrorGitHubTransport,
  type MirrorOperationClass,
  type RemoteIssue,
} from './mirror-github-types.ts';
import { comparePathBytes } from './tree-manifest.ts';

export {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_GRAPHQL_URL,
  MirrorGitHubTransportError,
  MirrorProjectionFailure,
  parseMirrorExternalIssueRef,
} from './mirror-github-types.ts';
export type {
  GitHubMirrorConfigV1,
  MirrorGitHubRestResponse,
  MirrorGitHubTransport,
  MirrorOperationClass,
  MirrorTransportFailureDetails,
  RemoteIssue,
} from './mirror-github-types.ts';
export { MIRROR_MUTATION_SPACING_MS } from './mirror-github-runtime.ts';
export {
  neutralizeMirrorBackendMarkers,
  percentEncodeMirrorComponent,
  renderMirrorIssueBody,
} from './mirror-github-format.ts';

export interface MirrorProjectionQueue {
  readState(): MirrorQueueStateV1;
  dueEvents(nowMs?: number): MirrorQueuedEventV1[];
  trackProjection(event: unknown): unknown;
  markApplied(event: unknown): unknown;
  recordFailure(
    event: unknown,
    failure: {
      class: MirrorFailureClass;
      sanitizedHttpStatus?: number;
      retryAfterMs?: number;
      remediation?: string;
    }
  ): unknown;
}

export interface GitHubMirrorProjectorOptions {
  config: GitHubMirrorConfigV1;
  transport: MirrorGitHubTransport;
  queue: MirrorProjectionQueue;
  projectionStore: MirrorGitHubProjectionStore;
  selection?: MirrorSelectionOptions;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  mutationSpacingMs?: number;
  recoverByMarker?: boolean;
  resolvedProject?: MirrorGitHubResolvedProjectV1;
}

export type MirrorProjectionOutcomeKind = 'applied' | 'waiting-for-endpoint' | 'failed';

export interface MirrorProjectionOutcome {
  backendId: string;
  sequence: string;
  kind: MirrorProjectionOutcomeKind;
  waitingEndpoints?: string[];
  failure?: {
    class: MirrorFailureClass;
    operationClass: MirrorOperationClass;
    stage: string;
    sanitizedHttpStatus: number | null;
  };
}

export interface MirrorProjectionDrainSummary {
  attempted: number;
  applied: number;
  waiting: number;
  failed: number;
  outcomes: MirrorProjectionOutcome[];
}

/** A competing live drain owns this state key. This is a drain-level refusal,
 *  not event provenance: no queue row consumed it and no item retry budget is
 *  spent. */
export class MirrorDrainLockError extends Error {
  readonly code = 'mirror.locked';
  readonly ownerPid: number | null;

  constructor(input: { ownerPid: number | null }) {
    super(
      input.ownerPid === null
        ? 'mirror.locked: another mirror projection drain owns this state key'
        : `mirror.locked: mirror projection drain already owned by pid ${input.ownerPid}`
    );
    this.name = 'MirrorDrainLockError';
    this.ownerPid = input.ownerPid;
  }
}

interface ProjectionFacts {
  isDelete: boolean;
  desiredParentId: string | null;
  dependencies: MirrorDependencyPartition;
}

interface StageResult {
  remote: RemoteIssue;
  project: MirrorProjectOutcome;
  waiting: Set<string>;
}

class MirrorWaitingForEndpoint extends Error {
  readonly endpoints: string[];

  constructor(endpoints: readonly string[]) {
    super(
      `mirror projection is waiting for endpoint issues: ${[...endpoints].sort(comparePathBytes).join(', ')}`
    );
    this.name = 'MirrorWaitingForEndpoint';
    this.endpoints = Object.freeze([...endpoints].sort(comparePathBytes)) as string[];
  }
}

function projectKeyMatches(input: {
  left: MirrorQueueStateV1['key']['project'];
  right: { ownerType: 'org' | 'user'; owner: string; number: number } | null;
}): boolean {
  if (input.left === null || input.right === null) return input.left === input.right;
  const same = [
    input.left.ownerType === input.right.ownerType,
    input.left.owner === input.right.owner,
    input.left.number === input.right.number,
  ];
  return same.every(Boolean);
}

function sameMirrorStateKey(
  left: MirrorQueueStateV1['key'],
  right: MirrorQueueStateV1['key']
): boolean {
  return [
    left.backend === right.backend,
    left.backendInstance === right.backendInstance,
    left.apiUrl === right.apiUrl,
    left.repository === right.repository,
    projectKeyMatches({ left: left.project, right: right.project }),
  ].every(Boolean);
}

function eventIdentity(
  event: MirrorEventV1
): Pick<MirrorProjectionOutcome, 'backendId' | 'sequence'> {
  return { backendId: event.subject.id, sequence: event.sequence };
}

/** Queue drain orchestration. Observe remains durable-enqueue-only; this
 *  class is the explicit later drain that consumes BRO-72 queue rows. */
export class GitHubMirrorProjector {
  private static readonly activeMemoryStateKeys = new Set<string>();
  private static readonly activeFileLeasePaths = new Set<string>();

  private readonly runtime: MirrorGitHubRuntime;
  private readonly config: NormalizedGitHubMirrorConfig;
  private readonly queue: MirrorProjectionQueue;
  private readonly projectionStore: MirrorGitHubProjectionStore;
  private readonly selection: MirrorSelectionOptions;
  private readonly now: () => number;
  private readonly recovery: MirrorRecoveryScanner;
  private readonly objectProjector: MirrorObjectProjector;
  private readonly relationships: MirrorRelationshipProjector;
  private readonly projects: MirrorProjectProjector;

  constructor(options: GitHubMirrorProjectorOptions) {
    this.runtime = new MirrorGitHubRuntime({
      config: options.config,
      transport: options.transport,
      now: options.now,
      sleep: options.sleep,
      mutationSpacingMs: options.mutationSpacingMs,
    });
    this.config = this.runtime.config;
    this.queue = options.queue;
    this.projectionStore = options.projectionStore;
    this.selection = { ...options.selection };
    this.now = options.now ?? Date.now;
    this.recovery = new MirrorRecoveryScanner({
      runtime: this.runtime,
      projectionStore: this.projectionStore,
      recoverByMarker: options.recoverByMarker,
    });
    this.objectProjector = new MirrorObjectProjector({
      runtime: this.runtime,
      projectionStore: this.projectionStore,
      recovery: this.recovery,
    });
    this.relationships = new MirrorRelationshipProjector({
      runtime: this.runtime,
      projectionStore: this.projectionStore,
    });
    this.projects = new MirrorProjectProjector({
      runtime: this.runtime,
      projectionStore: this.projectionStore,
      resolvedProject: options.resolvedProject,
    });
    this.validateStateKey();
    this.validateProjectResolution(options.resolvedProject);
  }

  private validateProjectResolution(value: unknown): void {
    if (this.config.project === null) return;
    validateMirrorProjectStatusMap(
      this.config.project,
      this.projectionStore.readState().key.backend
    );
    if (!validateMirrorGitHubResolvedProjectV1(value)) {
      throw new MirrorGitHubTransportError(
        'mirror Project configuration requires setup-time resolution before projection'
      );
    }
  }

  private validateStateKey(): void {
    const key = this.projectionStore.readState().key;
    const queueKey = this.queue.readState().key;
    const sameProject = projectKeyMatches({ left: this.config.project, right: key.project });
    const valid = [
      this.config.apiUrl === key.apiUrl,
      this.config.repository === key.repository,
      sameProject,
      sameMirrorStateKey(queueKey, key),
    ];
    if (!valid.every(Boolean)) {
      throw new MirrorGitHubTransportError(
        'mirror projection configuration does not match the locked durable-state and queue keys'
      );
    }
  }

  private fullSubject(event: MirrorEventV1): MirrorWorkItemV1 | undefined {
    return 'title' in event.subject ? event.subject : undefined;
  }

  private emptyDependencies(): MirrorDependencyPartition {
    return { desired: [], waiting: [], omitted: [] };
  }

  private projectionFacts(input: {
    event: MirrorEventV1;
    queueState: MirrorQueueStateV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): ProjectionFacts {
    const subject = this.fullSubject(input.event);
    const isDelete = input.event.op === 'delete' || subject === undefined;
    const desiredParentId = isDelete
      ? null
      : nearestSelectedMirrorAncestor({
          item: subject as MirrorWorkItemV1,
          queueState: input.queueState,
          projectionState: input.projectionState,
          leafLabel: this.selection.leafLabel ?? this.config.leafLabel,
          subtreeLabel: this.selection.subtreeLabel ?? this.config.subtreeLabel,
        });
    const dependencies = isDelete
      ? this.emptyDependencies()
      : this.relationships.partitionDependencies({
          item: subject as MirrorWorkItemV1,
          queueState: input.queueState,
          projectionState: input.projectionState,
        });
    this.prepareFacts({
      event: input.event,
      desiredParentId,
      dependencies,
    });
    return { isDelete, desiredParentId, dependencies };
  }

  private prepareFacts(input: {
    event: MirrorEventV1;
    desiredParentId: string | null;
    dependencies: MirrorDependencyPartition;
  }): void {
    this.projectionStore.mutate(state => {
      const item = upsertMirrorProjectionItem(state, input.event.subject.id);
      item.desiredParentId = input.desiredParentId;
      item.desiredBlockedBy = [...new Set(input.dependencies.desired)].sort(comparePathBytes);
      item.omittedBlockedBy = [...new Set(input.dependencies.omitted)].sort(comparePathBytes);
      replaceMirrorProjectionOmissions(
        state,
        input.event.subject.id,
        input.dependencies.omitted,
        input.event.sequence
      );
      return { state, value: undefined };
    });
  }

  private async convergeRelationships(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    facts: ProjectionFacts;
    waiting: Set<string>;
  }): Promise<void> {
    if (input.facts.isDelete) {
      await this.relationships.removeCurrentParent({ event: input.event, remote: input.remote });
      return;
    }
    await this.relationships.convergeParent({
      event: input.event,
      remote: input.remote,
      desiredParentId: input.facts.desiredParentId,
      waiting: input.waiting,
    });
    await this.relationships.convergeBlockedBy({
      event: input.event,
      remote: input.remote,
      desiredBackendIds: input.facts.dependencies.desired,
      unresolved: input.facts.dependencies.waiting,
      waiting: input.waiting,
    });
  }

  private projectionFactsMissing(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'object',
      stage: 'read-projection-facts',
      code: 'mirror.projection_facts_missing',
      failureClass: 'other',
    });
  }

  private refreshedItem(event: MirrorEventV1) {
    const item = mirrorProjectionItem(this.projectionStore.readState(), event.subject.id);
    if (item === undefined) throw this.projectionFactsMissing(event);
    return item;
  }

  private async runStages(input: {
    event: MirrorEventV1;
    facts: ProjectionFacts;
    remote: RemoteIssue;
  }): Promise<StageResult> {
    const waiting = new Set<string>(input.facts.dependencies.waiting);
    await this.convergeRelationships({ ...input, waiting });
    const projectionItem = this.refreshedItem(input.event);
    const project = await this.projects.convergeProject({
      event: input.event,
      remote: input.remote,
      projectionItem,
    });
    return { remote: input.remote, project, waiting };
  }

  private recordSuccess(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    project: MirrorProjectOutcome;
  }): void {
    this.projectionStore.mutate(state => {
      const item = upsertMirrorProjectionItem(state, input.event.subject.id);
      item.issueId = input.remote.id;
      item.issueNumber = input.remote.number;
      item.nodeId = input.remote.nodeId;
      item.lastSuccessSequence = input.event.sequence;
      if (input.event.op === 'delete') {
        delete item.projectItemId;
        delete item.projectStatus;
      } else {
        if (input.project.projectItemId !== undefined)
          item.projectItemId = input.project.projectItemId;
        if (input.project.projectStatus !== undefined)
          item.projectStatus = input.project.projectStatus;
      }
      delete state.lastError;
      return { state, value: undefined };
    });
  }

  private appliedOutcome(event: MirrorEventV1): MirrorProjectionOutcome {
    return { ...eventIdentity(event), kind: 'applied' };
  }

  private waitingOutcome(input: {
    event: MirrorEventV1;
    waiting: Set<string>;
  }): MirrorProjectionOutcome {
    return {
      ...eventIdentity(input.event),
      kind: 'waiting-for-endpoint',
      waitingEndpoints: orderedWaitingEndpoints(input.waiting),
    };
  }

  private finishSuccess(input: {
    event: MirrorEventV1;
    result: StageResult;
  }): MirrorProjectionOutcome {
    if (input.result.waiting.size > 0) {
      return this.waitingOutcome({ event: input.event, waiting: input.result.waiting });
    }
    this.recordSuccess({
      event: input.event,
      remote: input.result.remote,
      project: input.result.project,
    });
    this.queue.markApplied(input.event);
    return this.appliedOutcome(input.event);
  }

  private recordDiagnostic(event: MirrorEventV1, failure: MirrorProjectionFailure): void {
    this.projectionStore.mutate(state => {
      state.lastError = {
        backendId: event.subject.id,
        sequence: event.sequence,
        operationClass: failure.operationClass,
        stage: failure.stage,
        sanitizedHttpStatus: failure.sanitizedHttpStatus ?? null,
        code: failure.failureClass,
      };
      return { state, value: undefined };
    });
  }

  private normalizeFailure(input: {
    error: unknown;
    event: MirrorEventV1;
  }): MirrorProjectionFailure {
    if (input.error instanceof MirrorProjectionFailure) return input.error;
    return this.runtime.projectionFailure({
      error: input.error,
      event: input.event,
      operationClass: 'object',
      stage: 'unknown',
    });
  }

  private recordQueueFailure(input: {
    event: MirrorEventV1;
    failure: MirrorProjectionFailure;
  }): void {
    this.queue.recordFailure(input.event, {
      class: input.failure.failureClass,
      ...(input.failure.sanitizedHttpStatus === undefined
        ? {}
        : { sanitizedHttpStatus: input.failure.sanitizedHttpStatus }),
      ...(input.failure.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: input.failure.retryAfterMs }),
      remediation: `${input.failure.operationClass}/${input.failure.stage}: ${input.failure.remediation}`,
    });
  }

  private failureOutcome(input: {
    event: MirrorEventV1;
    failure: MirrorProjectionFailure;
  }): MirrorProjectionOutcome {
    return {
      ...eventIdentity(input.event),
      kind: 'failed',
      failure: {
        class: input.failure.failureClass,
        operationClass: input.failure.operationClass,
        stage: input.failure.stage,
        sanitizedHttpStatus: input.failure.sanitizedHttpStatus ?? null,
      },
    };
  }

  private finishFailure(input: { error: unknown; event: MirrorEventV1 }): MirrorProjectionOutcome {
    const failure = this.normalizeFailure(input);
    this.recordDiagnostic(input.event, failure);
    this.recordQueueFailure({ event: input.event, failure });
    return this.failureOutcome({ event: input.event, failure });
  }

  private waitingExceptionOutcome(input: {
    error: MirrorWaitingForEndpoint;
    event: MirrorEventV1;
  }): MirrorProjectionOutcome {
    return {
      ...eventIdentity(input.event),
      kind: 'waiting-for-endpoint',
      waitingEndpoints: [...input.error.endpoints],
    };
  }

  private async projectEvent(input: {
    queued: MirrorQueuedEventV1;
    queueState: MirrorQueueStateV1;
  }): Promise<MirrorProjectionOutcome> {
    const event = input.queued.event;
    try {
      const facts = this.projectionFacts({
        event,
        queueState: input.queueState,
        projectionState: this.projectionStore.readState(),
      });
      const remote = await this.objectProjector.convergeObject({
        event,
        projectionState: this.projectionStore.readState(),
      });
      if (remote === undefined) {
        this.queue.markApplied(event);
        return this.appliedOutcome(event);
      }
      if (event.op !== 'delete') this.queue.trackProjection(event);
      const result = await this.runStages({ event, facts, remote });
      return this.finishSuccess({ event, result });
    } catch (error) {
      if (error instanceof MirrorWaitingForEndpoint) {
        return this.waitingExceptionOutcome({ error, event });
      }
      return this.finishFailure({ error, event });
    }
  }

  private lockError(path?: string): MirrorDrainLockError {
    return new MirrorDrainLockError({
      ownerPid: path === undefined ? null : lockHolderPid(path),
    });
  }

  private memoryDrainLease(): () => void {
    const key = this.projectionStore.readState().key;
    const leaseKey = JSON.stringify([
      key.backend,
      key.backendInstance,
      key.apiUrl,
      key.repository,
      key.project === null ? null : [key.project.ownerType, key.project.owner, key.project.number],
    ]);
    if (GitHubMirrorProjector.activeMemoryStateKeys.has(leaseKey)) throw this.lockError();
    GitHubMirrorProjector.activeMemoryStateKeys.add(leaseKey);
    return () => {
      GitHubMirrorProjector.activeMemoryStateKeys.delete(leaseKey);
    };
  }

  private recordExpiredLeaseBreak(path: string): void {
    const ownerPid = lockHolderPid(path);
    if (ownerPid === null || !staleLock(path)) return;
    const key = this.projectionStore.readState().key;
    ioAppendPrivateText({
      path: `${path}.breaks.jsonl`,
      content: `${JSON.stringify({
        code: 'mirror.lease_broken',
        ownerPid,
        expiredBeforeMs: this.now(),
        backend: key.backend,
        backendInstance: key.backendInstance,
        repository: key.repository,
      })}\n`,
    });
  }

  private fileDrainLease(path: string): () => void {
    if (GitHubMirrorProjector.activeFileLeasePaths.has(path)) throw this.lockError(path);
    GitHubMirrorProjector.activeFileLeasePaths.add(path);
    try {
      this.recordExpiredLeaseBreak(path);
      const releaseFile = holdFileLock(path, {
        waitMs: 0,
        label: 'mirror projection drain lease',
      });
      return () => {
        releaseFile();
        GitHubMirrorProjector.activeFileLeasePaths.delete(path);
      };
    } catch (error) {
      GitHubMirrorProjector.activeFileLeasePaths.delete(path);
      if (error instanceof LockTimeout) throw this.lockError(path);
      throw error;
    }
  }

  private currentPendingRow(queued: MirrorQueuedEventV1): MirrorQueuedEventV1 | undefined {
    const item = this.queue.readState().items.find(row => row.id === queued.event.subject.id);
    const pending = item?.pending;
    if (pending?.event.eventId !== queued.event.eventId || pending.canceled === true) {
      return undefined;
    }
    return pending;
  }

  private acquireDrainLease(): () => void {
    if (this.projectionStore instanceof FileMirrorGitHubProjectionStore) {
      return this.fileDrainLease(`${this.projectionStore.path}.drain.lock`);
    }
    return this.memoryDrainLease();
  }

  /** Drain due queue rows in deterministic ancestor-first order. Rows waiting
   *  on unmirrored relationship endpoints remain pending without consuming
   *  the eight-failure dead-letter budget. */
  async drain(nowMs = this.now()): Promise<MirrorProjectionDrainSummary> {
    const releaseLease = this.acquireDrainLease();
    try {
      this.recovery.reset();
      const outcomes: MirrorProjectionOutcome[] = [];
      for (const queued of this.queue.dueEvents(nowMs)) {
        const current = this.currentPendingRow(queued);
        if (current === undefined) continue;
        outcomes.push(
          await this.projectEvent({ queued: current, queueState: this.queue.readState() })
        );
      }
      return {
        attempted: outcomes.length,
        applied: outcomes.filter(outcome => outcome.kind === 'applied').length,
        waiting: outcomes.filter(outcome => outcome.kind === 'waiting-for-endpoint').length,
        failed: outcomes.filter(outcome => outcome.kind === 'failed').length,
        outcomes,
      };
    } finally {
      releaseLease();
    }
  }
}
