/**
 * mirror-github-object — first projection stage: create/update/close/tombstone
 * the issue object itself and verify the write by re-read before any
 * relationship or Project mutation is allowed.
 */
import {
  mirrorIssueState,
  renderMirrorIssueBody,
  renderMirrorTombstoneBody,
  resolveMirrorIssueType,
} from './mirror-github-format.ts';
import type { MirrorRecoveryScanner } from './mirror-github-recovery.ts';
import type { MirrorGitHubRuntime } from './mirror-github-runtime.ts';
import {
  mirrorProjectionItem,
  type MirrorGitHubProjectionStateV1,
  type MirrorGitHubProjectionStore,
} from './mirror-github-state.ts';
import type { MirrorEventV1, MirrorWorkItemV1 } from './mirror-event.ts';
import {
  MirrorProjectionFailure,
  parseRemoteIssue,
  repositoryUrlMatches,
  type MirrorGitHubRestResponse,
  type RemoteIssue,
} from './mirror-github-types.ts';

export interface DesiredMirrorObject {
  title: string;
  body: string;
  state: 'open' | 'closed';
  /** Reason required when the desired state is closed; ordinary backend closure
   *  is completed, while deletion tombstones are not_planned. */
  closedStateReason?: 'completed' | 'not_planned';
  typeName: string | null;
}

export interface MirrorObjectProjectorOptions {
  runtime: MirrorGitHubRuntime;
  projectionStore: MirrorGitHubProjectionStore;
  recovery: MirrorRecoveryScanner;
}

export class MirrorObjectProjector {
  private readonly runtime: MirrorGitHubRuntime;
  private readonly projectionStore: MirrorGitHubProjectionStore;
  private readonly recovery: MirrorRecoveryScanner;

  constructor(options: MirrorObjectProjectorOptions) {
    this.runtime = options.runtime;
    this.projectionStore = options.projectionStore;
    this.recovery = options.recovery;
  }

  private missingRemote(event: MirrorEventV1, stage: string): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'object',
      stage,
      code: 'mirror.missing_remote',
      failureClass: 'missing-remote',
      remediation:
        'restore the mapped GitHub issue in the configured repository or repair durable mirror state before retrying',
    });
  }

  private missingStatus(error: MirrorProjectionFailure): boolean {
    return error.sanitizedHttpStatus === 404;
  }

  private notFoundFailure(input: { event: MirrorEventV1; stage: string }): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event: input.event,
      operationClass: 'object',
      stage: input.stage,
      code: 'mirror.missing_remote',
      failureClass: 'missing-remote',
      sanitizedHttpStatus: 404,
      remediation:
        'restore the mapped GitHub issue in the configured repository or repair durable mirror state before retrying',
    });
  }

  private async readIssueResponse(input: {
    event: MirrorEventV1;
    issueNumber: number;
    stage: string;
  }): Promise<MirrorGitHubRestResponse> {
    try {
      return await this.runtime.restRead({
        event: input.event,
        operationClass: 'object',
        stage: input.stage,
        method: 'GET',
        path: `${this.runtime.repoPath()}/issues/${input.issueNumber}`,
      });
    } catch (error) {
      if (!(error instanceof MirrorProjectionFailure)) throw error;
      if (!this.missingStatus(error)) throw error;
      throw this.notFoundFailure(input);
    }
  }

  async readIssue(input: {
    event: MirrorEventV1;
    issueNumber: number;
    stage?: string;
  }): Promise<RemoteIssue> {
    const stage = input.stage ?? 'read-issue';
    const response = await this.readIssueResponse({ ...input, stage });
    const issue = parseRemoteIssue(response.body);
    const sameRepository = repositoryUrlMatches({
      value: issue?.repositoryUrl,
      owner: this.runtime.config.owner,
      repo: this.runtime.config.repo,
    });
    if (issue === undefined || !sameRepository) throw this.missingRemote(input.event, stage);
    return issue;
  }

  private issueTypeOrThrow(event: MirrorEventV1, item: MirrorWorkItemV1): string | null {
    const resolved = resolveMirrorIssueType({
      backendType: item.issueType,
      issueTypeMap: this.runtime.config.issueTypeMap,
    });
    if (resolved.kind === 'type') return resolved.name;
    throw new MirrorProjectionFailure({
      event,
      operationClass: 'object',
      stage: 'resolve-issue-type',
      code: 'mirror.unmapped_issue_type',
      failureClass: 'invalid-configuration',
      remediation:
        'add the backend issue type to the locked issueTypeMap or map it explicitly to null, then run full reconciliation',
    });
  }

  private tombstoneReuse(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'object',
      stage: 'verify-not-tombstone',
      code: 'mirror.tombstone_reuse',
      failureClass: 'tombstone-reuse',
      remediation:
        'do not reopen a retained mirror tombstone; repair the backend identity and run full reconciliation',
    });
  }

  private assertReusableRemote(event: MirrorEventV1, remote: RemoteIssue): void {
    const tombstone = renderMirrorTombstoneBody({
      backend: event.backend,
      id: event.subject.id,
    });
    if (remote.body === tombstone) throw this.tombstoneReuse(event);
  }

  private objectStatePatch(input: {
    remote: RemoteIssue;
    desired: DesiredMirrorObject;
  }): Record<string, unknown> {
    const closedReason = input.desired.closedStateReason ?? 'completed';
    if (input.remote.state !== input.desired.state) {
      return {
        state: input.desired.state,
        state_reason: input.desired.state === 'closed' ? closedReason : 'reopened',
      };
    }
    if (input.desired.state === 'closed' && input.remote.stateReason !== closedReason) {
      return { state_reason: closedReason };
    }
    return {};
  }

  objectPatch(input: {
    remote: RemoteIssue;
    desired: DesiredMirrorObject;
  }): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (input.remote.title !== input.desired.title) patch.title = input.desired.title;
    if (input.remote.body !== input.desired.body) patch.body = input.desired.body;
    Object.assign(patch, this.objectStatePatch(input));
    if (input.remote.typeName !== input.desired.typeName) patch.type = input.desired.typeName;
    return patch;
  }

  private writeNotRetained(input: {
    event: MirrorEventV1;
    stage: string;
  }): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event: input.event,
      operationClass: 'object',
      stage: input.stage,
      code: 'mirror.object_write_not_retained',
      failureClass: 'server',
      sanitizedHttpStatus: 502,
      remediation:
        'check GitHub issue type availability and repository permissions, then retry mirror synchronization',
    });
  }

  private async verifyWrite(input: {
    event: MirrorEventV1;
    issueNumber: number;
    desired: DesiredMirrorObject;
    tombstone: boolean;
  }): Promise<RemoteIssue> {
    const stage = input.tombstone ? 'verify-tombstone-write' : 'verify-object-write';
    const verified = await this.readIssue({
      event: input.event,
      issueNumber: input.issueNumber,
      stage,
    });
    this.recovery.validateIssueMarker(input.event, verified);
    const patch = input.tombstone
      ? this.tombstonePatch({ remote: verified, desired: input.desired })
      : this.objectPatch({ remote: verified, desired: input.desired });
    if (Object.keys(patch).length > 0) {
      throw this.writeNotRetained({ event: input.event, stage });
    }
    return verified;
  }

  private invalidCreateResponse(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'object',
      stage: 'create-issue',
      code: 'mirror.create_response_invalid',
      failureClass: 'server',
      sanitizedHttpStatus: 502,
    });
  }

  private async closeCreatedIssue(input: {
    event: MirrorEventV1;
    created: RemoteIssue;
    desired: DesiredMirrorObject;
  }): Promise<void> {
    if (input.desired.state !== 'closed') return;
    await this.runtime.restWrite({
      event: input.event,
      operationClass: 'object',
      stage: 'close-created-issue',
      method: 'PATCH',
      path: `${this.runtime.repoPath()}/issues/${input.created.number}`,
      body: { state: 'closed', state_reason: 'completed' },
    });
  }

  private async createIssue(input: {
    event: MirrorEventV1;
    desired: DesiredMirrorObject;
  }): Promise<RemoteIssue> {
    const body: Record<string, unknown> = {
      title: input.desired.title,
      body: input.desired.body,
    };
    if (input.desired.typeName !== null) body.type = input.desired.typeName;
    const response = await this.runtime.restWrite({
      event: input.event,
      operationClass: 'object',
      stage: 'create-issue',
      method: 'POST',
      path: `${this.runtime.repoPath()}/issues`,
      body,
    });
    const created = parseRemoteIssue(response.body);
    if (created === undefined) throw this.invalidCreateResponse(input.event);
    this.recovery.adoptRemoteIssue(input.event, created);
    await this.closeCreatedIssue({ ...input, created });
    return this.verifyWrite({
      event: input.event,
      issueNumber: created.number,
      desired: input.desired,
      tombstone: false,
    });
  }

  private desiredObject(event: MirrorEventV1, item: MirrorWorkItemV1): DesiredMirrorObject {
    return {
      title: item.title,
      body: renderMirrorIssueBody({ backend: event.backend, id: item.id, backendBody: item.body }),
      state: mirrorIssueState({ value: item.status }),
      typeName: this.issueTypeOrThrow(event, item),
    };
  }

  private async mappedOrRecoveredIssue(input: {
    event: MirrorEventV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): Promise<RemoteIssue | undefined> {
    let remote = await this.recovery.recoverRemoteIssue(input);
    if (remote !== undefined) {
      const fresh = await this.readIssue({ event: input.event, issueNumber: remote.number });
      this.recovery.validateIssueMarker(input.event, fresh);
      this.recovery.adoptRemoteIssue(input.event, fresh);
      remote = fresh;
    }
    const mapped = mirrorProjectionItem(this.projectionStore.readState(), input.event.subject.id);
    if (mapped?.issueNumber !== undefined) {
      remote = await this.readIssue({ event: input.event, issueNumber: mapped.issueNumber });
    }
    return remote;
  }

  private async patchIssue(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    patch: Record<string, unknown>;
    stage: string;
  }): Promise<void> {
    if (Object.keys(input.patch).length === 0) return;
    await this.runtime.restWrite({
      event: input.event,
      operationClass: 'object',
      stage: input.stage,
      method: 'PATCH',
      path: `${this.runtime.repoPath()}/issues/${input.remote.number}`,
      body: input.patch,
    });
  }

  async convergeObject(input: {
    event: MirrorEventV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): Promise<RemoteIssue | undefined> {
    if (input.event.op === 'delete') return this.convergeDeleteObject(input);
    if (!('title' in input.event.subject)) return undefined;
    const desired = this.desiredObject(input.event, input.event.subject);
    const remote = await this.mappedOrRecoveredIssue(input);
    if (remote === undefined) return this.createIssue({ event: input.event, desired });
    this.recovery.validateIssueMarker(input.event, remote);
    this.assertReusableRemote(input.event, remote);
    const patch = this.objectPatch({ remote, desired });
    if (Object.keys(patch).length === 0) return remote;
    await this.patchIssue({ event: input.event, remote, patch, stage: 'patch-issue' });
    return this.verifyWrite({
      event: input.event,
      issueNumber: remote.number,
      desired,
      tombstone: false,
    });
  }

  private tombstonePatch(input: {
    remote: RemoteIssue;
    desired: DesiredMirrorObject;
  }): Record<string, unknown> {
    return this.objectPatch(input);
  }

  private async recoverDeleteRemote(input: {
    event: MirrorEventV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): Promise<RemoteIssue | undefined> {
    const mapped = mirrorProjectionItem(input.projectionState, input.event.subject.id);
    if (mapped?.issueNumber !== undefined) {
      return this.readIssue({ event: input.event, issueNumber: mapped.issueNumber });
    }
    const recovered = await this.recovery.recoverRemoteIssue(input);
    if (recovered === undefined) return undefined;
    const fresh = await this.readIssue({ event: input.event, issueNumber: recovered.number });
    this.recovery.validateIssueMarker(input.event, fresh);
    this.recovery.adoptRemoteIssue(input.event, fresh);
    return fresh;
  }

  private async convergeDeleteObject(input: {
    event: MirrorEventV1;
    projectionState: MirrorGitHubProjectionStateV1;
  }): Promise<RemoteIssue | undefined> {
    const remote = await this.recoverDeleteRemote(input);
    if (remote === undefined) return undefined;
    this.recovery.validateIssueMarker(input.event, remote);
    const desired: DesiredMirrorObject = {
      title: remote.title,
      body: renderMirrorTombstoneBody({ backend: input.event.backend, id: input.event.subject.id }),
      state: 'closed',
      closedStateReason: 'not_planned',
      typeName: remote.typeName,
    };
    await this.patchIssue({
      event: input.event,
      remote,
      patch: this.tombstonePatch({ remote, desired }),
      stage: 'tombstone-issue',
    });
    return this.verifyWrite({
      event: input.event,
      issueNumber: remote.number,
      desired,
      tombstone: true,
    });
  }
}
