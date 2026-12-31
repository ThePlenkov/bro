/**
 * mirror-github-relationships — second projection stage: native sub-issue
 * hierarchy and blocked-by dependencies. Relationship endpoints that have no
 * remote issue yet stay pending without consuming dead-letter budget.
 */
import { extractMirrorBodyMarkers } from './mirror-github-format.ts';
import { comparePathBytes } from './tree-manifest.ts';
import type { MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';
import type { MirrorQueueStateV1 } from './mirror-queue.ts';
import type { MirrorGitHubRuntime } from './mirror-github-runtime.ts';
import {
  mirrorProjectionItem,
  type MirrorGitHubProjectionStateV1,
  type MirrorGitHubProjectionStore,
} from './mirror-github-state.ts';
import {
  MirrorProjectionFailure,
  parseRemoteIssue,
  type RemoteIssue,
} from './mirror-github-types.ts';

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(comparePathBytes);
}

function remoteRepositoryPath(input: { remote: RemoteIssue; fallback: string }): string {
  if (input.remote.repositoryUrl === undefined) return input.fallback;
  try {
    const parts = new URL(input.remote.repositoryUrl).pathname.split('/').filter(Boolean);
    const valid = [
      parts.length === 3,
      parts[0] === 'repos',
      parts.slice(1).every(part => part.length > 0 && !part.includes('/')),
    ];
    return valid.every(Boolean) ? `/repos/${parts[1]}/${parts[2]}` : input.fallback;
  } catch {
    return input.fallback;
  }
}

export interface MirrorDependencyPartition {
  desired: string[];
  waiting: string[];
  omitted: string[];
}

export interface MirrorRelationshipOptions {
  runtime: MirrorGitHubRuntime;
  projectionStore: MirrorGitHubProjectionStore;
}

type DependencyEvidence = 'mapped' | 'waiting' | 'omitted';

export class MirrorRelationshipProjector {
  private readonly runtime: MirrorGitHubRuntime;
  private readonly projectionStore: MirrorGitHubProjectionStore;

  constructor(options: MirrorRelationshipOptions) {
    this.runtime = options.runtime;
    this.projectionStore = options.projectionStore;
  }

  async readParent(input: {
    event: MirrorEventV1;
    issueNumber: number;
  }): Promise<RemoteIssue | undefined> {
    try {
      const response = await this.runtime.restRead({
        event: input.event,
        operationClass: 'sub-issue',
        stage: 'read-parent',
        method: 'GET',
        path: `${this.runtime.repoPath()}/issues/${input.issueNumber}/parent`,
      });
      const parent = parseRemoteIssue(response.body);
      if (parent !== undefined) return parent;
      throw new MirrorProjectionFailure({
        event: input.event,
        operationClass: 'sub-issue',
        stage: 'read-parent',
        code: 'mirror.parent_response_invalid',
        failureClass: 'server',
        sanitizedHttpStatus: 502,
      });
    } catch (error) {
      const missing = error instanceof MirrorProjectionFailure && error.sanitizedHttpStatus === 404;
      if (missing) return undefined;
      throw error;
    }
  }

  async removeSubIssue(input: {
    event: MirrorEventV1;
    parentNumber: number;
    childIssueId: number;
    stage: string;
    parentRepositoryPath?: string;
  }): Promise<void> {
    await this.runtime.restWrite({
      event: input.event,
      operationClass: 'sub-issue',
      stage: input.stage,
      method: 'DELETE',
      path: `${input.parentRepositoryPath ?? this.runtime.repoPath()}/issues/${input.parentNumber}/sub_issue`,
      body: { sub_issue_id: input.childIssueId },
    });
  }

  private desiredChildIssueIds(input: {
    parentBackendId: string;
    state: MirrorGitHubProjectionStateV1;
  }): Set<number> {
    return new Set(
      input.state.items.flatMap(item =>
        item.desiredParentId === input.parentBackendId && item.issueId !== undefined
          ? [item.issueId]
          : []
      )
    );
  }

  private deferRecoveredMirrorChild(input: {
    event: MirrorEventV1;
    child: RemoteIssue;
    state: MirrorGitHubProjectionStateV1;
  }): boolean {
    const markers = extractMirrorBodyMarkers({ value: input.child.body });
    if (markers.length !== 1 || markers[0]?.backend !== input.event.backend) return false;
    const fact = mirrorProjectionItem(input.state, markers[0].id);
    return fact?.desiredParentId === undefined;
  }

  private async convergeOwnedChildren(input: {
    event: MirrorEventV1;
    parentBackendId: string;
    parentNumber: number;
  }): Promise<void> {
    const state = this.projectionStore.readState();
    const desired = this.desiredChildIssueIds({
      parentBackendId: input.parentBackendId,
      state,
    });
    const rows = await this.runtime.readPaginatedIssues({
      event: input.event,
      operationClass: 'sub-issue',
      stage: 'list-sub-issues',
      path: `${this.runtime.repoPath()}/issues/${input.parentNumber}/sub_issues`,
    });
    const stale = rows.filter(
      child =>
        !desired.has(child.id) &&
        !this.deferRecoveredMirrorChild({ event: input.event, child, state })
    );
    for (const child of stale) {
      await this.removeSubIssue({
        event: input.event,
        parentNumber: input.parentNumber,
        childIssueId: child.id,
        stage: 'remove-stale-sub-issue',
      });
    }
  }

  private endpointMissing(input: {
    desiredParentId: string | null;
    parentIssueNumber: number | undefined;
  }): boolean {
    return input.desiredParentId !== null && input.parentIssueNumber === undefined;
  }

  private async attachSubIssue(input: {
    event: MirrorEventV1;
    parentNumber: number;
    childIssueId: number;
  }): Promise<void> {
    await this.runtime.restWrite({
      event: input.event,
      operationClass: 'sub-issue',
      stage: 'attach-sub-issue',
      method: 'POST',
      path: `${this.runtime.repoPath()}/issues/${input.parentNumber}/sub_issues`,
      body: { sub_issue_id: input.childIssueId, replace_parent: true },
    });
  }

  private removalRequired(input: {
    desiredParentId: string | null;
    current: RemoteIssue | undefined;
  }): boolean {
    return [input.desiredParentId === null, input.current !== undefined].every(Boolean);
  }

  private currentIsDesiredParent(input: {
    parentIssueNumber: number | undefined;
    parentIssueId: number | undefined;
    current: RemoteIssue | undefined;
  }): boolean {
    if (input.current === undefined) return false;
    if (input.parentIssueId !== undefined) return input.current.id === input.parentIssueId;
    const currentPath = remoteRepositoryPath({
      remote: input.current,
      fallback: this.runtime.repoPath(),
    });
    return [
      input.current.number === input.parentIssueNumber,
      currentPath === this.runtime.repoPath(),
    ].every(Boolean);
  }

  private attachmentRequired(input: {
    desiredParentId: string | null;
    parentIssueNumber: number | undefined;
    parentIssueId: number | undefined;
    current: RemoteIssue | undefined;
  }): boolean {
    return [
      input.desiredParentId !== null,
      input.parentIssueNumber !== undefined,
      !this.currentIsDesiredParent(input),
    ].every(Boolean);
  }

  private async executeParentDecision(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    desiredParentId: string | null;
    parentIssueNumber: number | undefined;
    parentIssueId: number | undefined;
    current: RemoteIssue | undefined;
    waiting: Set<string>;
    action: 'wait' | 'remove' | 'attach' | 'none';
  }): Promise<void> {
    if (input.action === 'wait' && input.desiredParentId !== null) {
      input.waiting.add(input.desiredParentId);
    }
    if (input.action === 'remove' && input.current !== undefined) {
      await this.removeSubIssue({
        event: input.event,
        parentNumber: input.current.number,
        childIssueId: input.remote.id,
        stage: 'remove-parent',
        parentRepositoryPath: remoteRepositoryPath({
          remote: input.current,
          fallback: this.runtime.repoPath(),
        }),
      });
    }
    if (input.action === 'attach' && input.parentIssueNumber !== undefined) {
      await this.attachSubIssue({
        event: input.event,
        parentNumber: input.parentIssueNumber,
        childIssueId: input.remote.id,
      });
    }
  }

  private async convergeDesiredParent(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    desiredParentId: string | null;
    parentIssueNumber: number | undefined;
    parentIssueId: number | undefined;
    current: RemoteIssue | undefined;
    waiting: Set<string>;
  }): Promise<void> {
    const rules = [
      {
        action: 'wait' as const,
        matches: this.endpointMissing({
          desiredParentId: input.desiredParentId,
          parentIssueNumber: input.parentIssueNumber,
        }),
      },
      { action: 'remove' as const, matches: this.removalRequired(input) },
      { action: 'attach' as const, matches: this.attachmentRequired(input) },
    ];
    const action = rules.find(rule => rule.matches)?.action ?? 'none';
    await this.executeParentDecision({ ...input, action });
  }

  async convergeParent(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    desiredParentId: string | null;
    waiting: Set<string>;
  }): Promise<void> {
    const current = await this.readParent({ event: input.event, issueNumber: input.remote.number });
    const projectionState = this.projectionStore.readState();
    const parentMapping =
      input.desiredParentId === null
        ? undefined
        : mirrorProjectionItem(projectionState, input.desiredParentId);
    await this.convergeDesiredParent({
      event: input.event,
      remote: input.remote,
      desiredParentId: input.desiredParentId,
      parentIssueNumber: parentMapping?.issueNumber,
      parentIssueId: parentMapping?.issueId,
      current,
      waiting: input.waiting,
    });
    await this.convergeOwnedChildren({
      event: input.event,
      parentBackendId: input.event.subject.id,
      parentNumber: input.remote.number,
    });
    if (input.desiredParentId !== null && parentMapping?.issueNumber !== undefined) {
      await this.convergeOwnedChildren({
        event: input.event,
        parentBackendId: input.desiredParentId,
        parentNumber: parentMapping.issueNumber,
      });
    }
  }

  async removeCurrentParent(input: { event: MirrorEventV1; remote: RemoteIssue }): Promise<void> {
    const current = await this.readParent({ event: input.event, issueNumber: input.remote.number });
    if (current === undefined) return;
    await this.removeSubIssue({
      event: input.event,
      parentNumber: current.number,
      childIssueId: input.remote.id,
      stage: 'remove-parent',
      parentRepositoryPath: remoteRepositoryPath({
        remote: current,
        fallback: this.runtime.repoPath(),
      }),
    });
  }

  private dependencyEvidence(input: {
    targetId: string;
    queueState: MirrorQueueStateV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): DependencyEvidence {
    const mapped = mirrorProjectionItem(input.projectionState, input.targetId)?.issueId;
    if (mapped !== undefined) return 'mapped';
    const queued = input.queueState.items.find(item => item.id === input.targetId);
    if (queued?.tracked === true) return 'waiting';
    if (queued?.pending !== undefined && queued.pending.canceled !== true) return 'waiting';
    return 'omitted';
  }

  partitionDependencies(input: {
    item: MirrorWorkItemV1;
    queueState: MirrorQueueStateV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): MirrorDependencyPartition {
    const output: MirrorDependencyPartition = { desired: [], waiting: [], omitted: [] };
    for (const targetId of uniqueSorted(input.item.blockedBy)) {
      const evidence = this.dependencyEvidence({
        targetId,
        queueState: input.queueState,
        projectionState: input.projectionState,
      });
      if (evidence === 'omitted') output.omitted.push(targetId);
      else output.desired.push(targetId);
      if (evidence === 'waiting') output.waiting.push(targetId);
    }
    return output;
  }

  private desiredDependencyIssueIds(input: { backendIds: readonly string[] }): Set<number> {
    return new Set(
      input.backendIds.flatMap(backendId => {
        const issueId = mirrorProjectionItem(this.projectionStore.readState(), backendId)?.issueId;
        return issueId === undefined ? [] : [issueId];
      })
    );
  }

  private async removeStaleDependencies(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    rows: RemoteIssue[];
    desiredIssueIds: Set<number>;
  }): Promise<void> {
    const stale = input.rows.filter(row => !input.desiredIssueIds.has(row.id));
    for (const row of stale) {
      await this.runtime.restWrite({
        event: input.event,
        operationClass: 'blocked-by',
        stage: 'remove-blocked-by',
        method: 'DELETE',
        path: `${this.runtime.repoPath()}/issues/${input.remote.number}/dependencies/blocked_by/${row.id}`,
      });
    }
  }

  private async addMissingDependencies(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    current: Set<number>;
    desiredIssueIds: Set<number>;
  }): Promise<void> {
    const missing = [...input.desiredIssueIds]
      .sort((left, right) => left - right)
      .filter(issueId => !input.current.has(issueId));
    for (const issueId of missing) {
      await this.runtime.restWrite({
        event: input.event,
        operationClass: 'blocked-by',
        stage: 'add-blocked-by',
        method: 'POST',
        path: `${this.runtime.repoPath()}/issues/${input.remote.number}/dependencies/blocked_by`,
        body: { issue_id: issueId },
      });
    }
  }

  async convergeBlockedBy(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    desiredBackendIds: readonly string[];
    unresolved: readonly string[];
    waiting: Set<string>;
  }): Promise<void> {
    for (const endpoint of input.unresolved) input.waiting.add(endpoint);
    if (input.unresolved.length > 0) return;
    const desiredIssueIds = this.desiredDependencyIssueIds({ backendIds: input.desiredBackendIds });
    const rows = await this.runtime.readPaginatedIssues({
      event: input.event,
      operationClass: 'blocked-by',
      stage: 'list-blocked-by',
      path: `${this.runtime.repoPath()}/issues/${input.remote.number}/dependencies/blocked_by`,
    });
    const current = new Set(rows.map(row => row.id));
    await this.removeStaleDependencies({ ...input, rows, desiredIssueIds });
    await this.addMissingDependencies({ ...input, current, desiredIssueIds });
  }
}

function subtreeAtOrAbove(input: {
  item: MirrorWorkItemV1;
  index: number;
  label: string;
}): boolean {
  return input.item.ancestors
    .slice(input.index)
    .some(candidate => candidate.labels.includes(input.label));
}

function directlySelectedAncestor(input: {
  ancestor: MirrorWorkItemV1['ancestors'][number];
  item: MirrorWorkItemV1;
  index: number;
  leafLabel: string;
  subtreeLabel: string;
}): boolean {
  const labels = input.ancestor.labels;
  const selected = [
    input.ancestor.structural,
    labels.includes(input.leafLabel),
    subtreeAtOrAbove({ item: input.item, index: input.index, label: input.subtreeLabel }),
  ];
  return selected.some(Boolean);
}

function trackedAncestor(input: {
  ancestorId: string;
  queueState: MirrorQueueStateV1;
  projectionState: MirrorGitHubProjectionStateV1;
}): boolean {
  const queued = input.queueState.items.find(row => row.id === input.ancestorId)?.tracked;
  const projected = mirrorProjectionItem(input.projectionState, input.ancestorId)?.issueNumber;
  return queued === true || projected !== undefined;
}

/** Collapse excluded intermediary ancestors to the nearest selected ancestor,
 *  in UTF-8-independent ancestor order supplied by the backend event. */
export function nearestSelectedMirrorAncestor(input: {
  item: MirrorWorkItemV1;
  queueState: MirrorQueueStateV1;
  projectionState: MirrorGitHubProjectionStateV1;
  leafLabel: string;
  subtreeLabel: string;
}): string | null {
  for (const [index, ancestor] of input.item.ancestors.entries()) {
    const direct = directlySelectedAncestor({ ...input, ancestor, index });
    const tracked = trackedAncestor({
      ancestorId: ancestor.id,
      queueState: input.queueState,
      projectionState: input.projectionState,
    });
    if (direct || tracked) return ancestor.id;
  }
  return null;
}

export function orderedWaitingEndpoints(waiting: Set<string>): string[] {
  return [...waiting].sort(comparePathBytes);
}
