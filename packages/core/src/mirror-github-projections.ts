/**
 * mirror-github-projections — final projection stage for Projects v2. This is
 * a projection of backend truth only: membership/status are written; derived
 * rollup fields and tracker-owned metadata fields are never touched.
 */
import type { MirrorEventV1 } from './mirror-event.ts';
import type { MirrorGitHubResolvedProjectV1 } from './mirror-github-project.ts';
import type { MirrorGitHubRuntime } from './mirror-github-runtime.ts';
import {
  upsertMirrorProjectionItem,
  type MirrorGitHubProjectedItemV1,
  type MirrorGitHubProjectionStore,
} from './mirror-github-state.ts';
import {
  isRecord,
  MirrorProjectionFailure,
  stringField,
  type RemoteIssue,
} from './mirror-github-types.ts';

export interface MirrorProjectOutcome {
  projectItemId?: string;
  projectStatus?: string;
}

export interface MirrorProjectProjectorOptions {
  runtime: MirrorGitHubRuntime;
  projectionStore: MirrorGitHubProjectionStore;
  resolvedProject?: MirrorGitHubResolvedProjectV1;
}

interface StatusOption {
  optionName: string;
  optionId: string;
}

type ProjectStatusRead =
  { kind: 'missing' } | { kind: 'present'; optionId?: string } | { kind: 'invalid' };

export class MirrorProjectProjector {
  private readonly runtime: MirrorGitHubRuntime;
  private readonly projectionStore: MirrorGitHubProjectionStore;
  private readonly resolvedProject?: MirrorGitHubResolvedProjectV1;

  constructor(options: MirrorProjectProjectorOptions) {
    this.runtime = options.runtime;
    this.projectionStore = options.projectionStore;
    this.resolvedProject = options.resolvedProject;
  }

  private invalidConfiguration(input: {
    event: MirrorEventV1;
    stage: string;
    code: string;
    remediation: string;
  }): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event: input.event,
      operationClass: 'project',
      stage: input.stage,
      code: input.code,
      failureClass: 'invalid-configuration',
      remediation: input.remediation,
    });
  }

  private resolvedOrThrow(event: MirrorEventV1): MirrorGitHubResolvedProjectV1 {
    if (this.resolvedProject !== undefined) return this.resolvedProject;
    throw this.invalidConfiguration({
      event,
      stage: 'require-setup-resolution',
      code: 'mirror.project_setup_resolution_missing',
      remediation: 'run bro setup to resolve the Project field and option ids before projection',
    });
  }

  private projectOptionOrThrow(input: {
    event: MirrorEventV1;
    resolved: MirrorGitHubResolvedProjectV1;
    status: string;
  }): StatusOption {
    const statusMap = this.runtime.config.project?.statusMap ?? {};
    const optionName = Object.getOwnPropertyDescriptor(statusMap, input.status)?.value;
    const optionId = input.resolved.options.find(option => option.name === optionName)?.id;
    if (optionName !== undefined && optionId !== undefined) return { optionName, optionId };
    throw this.invalidConfiguration({
      event: input.event,
      stage: 'resolve-status-option',
      code: 'mirror.project_status_unmapped',
      remediation:
        'map the backend status to an existing Project single-select option and run setup again',
    });
  }

  private invalidAddResponse(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'project',
      stage: 'add-project-item',
      code: 'mirror.project_add_response_invalid',
      failureClass: 'server',
      sanitizedHttpStatus: 502,
    });
  }

  private addedItemId(response: unknown): string | undefined {
    if (!isRecord(response) || !isRecord(response.data)) return undefined;
    const mutation = response.data.addProjectV2ItemById;
    if (!isRecord(mutation) || !isRecord(mutation.item)) return undefined;
    return stringField(mutation.item.id);
  }

  private async addProjectItem(input: {
    event: MirrorEventV1;
    resolved: MirrorGitHubResolvedProjectV1;
    nodeId: string;
  }): Promise<string> {
    const response = await this.runtime.graphqlWrite({
      event: input.event,
      operationClass: 'project',
      stage: 'add-project-item',
      query:
        'mutation AddMirrorProjectItem($projectId: ID!, $contentId: ID!) { addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } } }',
      variables: { projectId: input.resolved.projectId, contentId: input.nodeId },
    });
    const id = this.addedItemId(response);
    if (id !== undefined) return id;
    throw this.invalidAddResponse(input.event);
  }

  private projectStatusValue(response: unknown): ProjectStatusRead {
    if (!isRecord(response) || !isRecord(response.data)) return { kind: 'invalid' };
    const node = response.data.node;
    if (node === null) return { kind: 'missing' };
    if (!isRecord(node)) return { kind: 'invalid' };
    const field = node.fieldValueByName;
    if (field === null) return { kind: 'present' };
    if (!isRecord(field)) return { kind: 'invalid' };
    const optionId = stringField(field.optionId);
    return optionId === undefined ? { kind: 'invalid' } : { kind: 'present', optionId };
  }

  private invalidStatusRead(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'project',
      stage: 'read-project-status',
      code: 'mirror.project_status_response_invalid',
      failureClass: 'server',
      sanitizedHttpStatus: 502,
      remediation:
        'retry mirror synchronization; if the response shape persists, check GitHub Projects API availability',
    });
  }

  private async readProjectOption(input: {
    event: MirrorEventV1;
    itemId: string;
  }): Promise<ProjectStatusRead> {
    const response = await this.runtime.graphqlRead({
      event: input.event,
      operationClass: 'project',
      stage: 'read-project-status',
      query:
        'query MirrorProjectItemStatus($itemId: ID!, $statusField: String!) { node(id: $itemId) { ... on ProjectV2Item { id fieldValueByName(name: $statusField) { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } } } }',
      variables: {
        itemId: input.itemId,
        statusField: this.runtime.config.project?.statusField ?? '',
      },
      allowNotFound: true,
    });
    const value = this.projectStatusValue(response);
    if (value.kind === 'invalid') throw this.invalidStatusRead(input.event);
    return value;
  }

  private recordProjectItemFact(event: MirrorEventV1, projectItemId: string): void {
    this.projectionStore.mutate(state => {
      const item = upsertMirrorProjectionItem(state, event.subject.id);
      item.projectItemId = projectItemId;
      return { state, value: undefined };
    });
  }

  private async setProjectOption(input: {
    event: MirrorEventV1;
    resolved: MirrorGitHubResolvedProjectV1;
    itemId: string;
    optionId: string;
  }): Promise<void> {
    await this.runtime.graphqlWrite({
      event: input.event,
      operationClass: 'project',
      stage: 'set-project-status',
      query:
        'mutation SetMirrorProjectStatus($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) { updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }) { projectV2Item { id } } }',
      variables: {
        projectId: input.resolved.projectId,
        itemId: input.itemId,
        fieldId: input.resolved.statusFieldId,
        optionId: input.optionId,
      },
    });
  }

  private async convergeDelete(input: {
    event: MirrorEventV1;
    resolved: MirrorGitHubResolvedProjectV1;
    projectionItem: MirrorGitHubProjectedItemV1;
  }): Promise<MirrorProjectOutcome> {
    if (input.projectionItem.projectItemId === undefined) return {};
    const current = await this.readProjectOption({
      event: input.event,
      itemId: input.projectionItem.projectItemId,
    });
    if (current.kind === 'missing') return {};
    await this.runtime.graphqlWrite({
      event: input.event,
      operationClass: 'project',
      stage: 'remove-project-item',
      query:
        'mutation RemoveMirrorProjectItem($projectId: ID!, $itemId: ID!) { deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) { deletedItemId } }',
      variables: {
        projectId: input.resolved.projectId,
        itemId: input.projectionItem.projectItemId,
      },
    });
    return {};
  }

  private async ensureProjectItem(input: {
    event: MirrorEventV1;
    resolved: MirrorGitHubResolvedProjectV1;
    nodeId: string;
    itemId: string | undefined;
    desiredOptionId: string;
  }): Promise<string | undefined> {
    if (input.itemId === undefined) {
      const created = await this.addProjectItem(input);
      this.recordProjectItemFact(input.event, created);
      return created;
    }
    const current = await this.readProjectOption({ event: input.event, itemId: input.itemId });
    if (current.kind === 'present' && current.optionId === input.desiredOptionId) return undefined;
    if (current.kind === 'present') return input.itemId;
    const recreated = await this.addProjectItem(input);
    this.recordProjectItemFact(input.event, recreated);
    return recreated;
  }

  private async convergeUpsert(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    resolved: MirrorGitHubResolvedProjectV1;
    projectionItem: MirrorGitHubProjectedItemV1;
  }): Promise<MirrorProjectOutcome> {
    if (!('status' in input.event.subject)) return {};
    const desired = this.projectOptionOrThrow({
      event: input.event,
      resolved: input.resolved,
      status: input.event.subject.status,
    });
    const itemId = await this.ensureProjectItem({
      event: input.event,
      resolved: input.resolved,
      nodeId: input.remote.nodeId,
      itemId: input.projectionItem.projectItemId,
      desiredOptionId: desired.optionId,
    });
    if (itemId === undefined) {
      return {
        projectItemId: input.projectionItem.projectItemId,
        projectStatus: input.event.subject.status,
      };
    }
    await this.setProjectOption({
      event: input.event,
      resolved: input.resolved,
      itemId,
      optionId: desired.optionId,
    });
    return { projectItemId: itemId, projectStatus: input.event.subject.status };
  }

  async convergeProject(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    projectionItem: MirrorGitHubProjectedItemV1;
  }): Promise<MirrorProjectOutcome> {
    if (this.runtime.config.project === null) return {};
    const resolved = this.resolvedOrThrow(input.event);
    if (input.event.op === 'delete') return this.convergeDelete({ ...input, resolved });
    return this.convergeUpsert({ ...input, resolved });
  }
}
