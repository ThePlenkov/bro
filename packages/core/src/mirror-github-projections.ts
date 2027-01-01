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

type ProjectItemsPage =
  | { kind: 'invalid' }
  | {
      kind: 'page';
      itemId?: string;
      hasNextPage: boolean;
      endCursor?: string;
    };

type ProjectItemsPagination =
  { kind: 'invalid' } | { kind: 'valid'; hasNextPage: boolean; endCursor?: string };

type NullableStringRead =
  | { kind: 'invalid' }
  | {
      kind: 'valid';
      value?: string;
    };

type ProjectItemsAdvance =
  { kind: 'done' } | { kind: 'invalid' } | { kind: 'next'; cursor: string };

type ProjectItemMatch =
  { kind: 'invalid' } | { kind: 'missing' } | { kind: 'found'; itemId: string };

function projectItemsConnection(response: unknown): Record<string, unknown> | undefined {
  if (!isRecord(response)) return undefined;
  if (!isRecord(response.data)) return undefined;
  const node = response.data.node;
  if (!isRecord(node)) return undefined;
  const connection = node.projectItems;
  return isRecord(connection) ? connection : undefined;
}

function projectItemRows(
  connection: Record<string, unknown>
): Record<string, unknown>[] | undefined {
  const rows = connection.nodes;
  if (!Array.isArray(rows)) return undefined;
  if (!rows.every(isRecord)) return undefined;
  return rows;
}

function nullableStringField(value: unknown): NullableStringRead {
  if (value === null || value === undefined) return { kind: 'valid' };
  const parsed = stringField(value);
  if (parsed === undefined) return { kind: 'invalid' };
  return { kind: 'valid', value: parsed };
}

function finalProjectItemsPagination(
  endCursor: Extract<NullableStringRead, { kind: 'valid' }>
): ProjectItemsPagination {
  const page: Extract<ProjectItemsPagination, { kind: 'valid' }> = {
    kind: 'valid',
    hasNextPage: false,
  };
  if (endCursor.value !== undefined) page.endCursor = endCursor.value;
  return page;
}

function projectItemsPagination(connection: Record<string, unknown>): ProjectItemsPagination {
  if (!isRecord(connection.pageInfo)) return { kind: 'invalid' };
  const hasNextPage = connection.pageInfo.hasNextPage;
  if (typeof hasNextPage !== 'boolean') return { kind: 'invalid' };
  const endCursor = nullableStringField(connection.pageInfo.endCursor);
  if (endCursor.kind === 'invalid') return { kind: 'invalid' };
  if (!hasNextPage) return finalProjectItemsPagination(endCursor);
  if (endCursor.value === undefined) return { kind: 'invalid' };
  return { kind: 'valid', hasNextPage, endCursor: endCursor.value };
}

function projectItemsAdvance(
  page: Extract<ProjectItemsPage, { kind: 'page' }>,
  seenEndCursors: Set<string>
): ProjectItemsAdvance {
  if (!page.hasNextPage) return { kind: 'done' };
  if (page.endCursor === undefined) return { kind: 'invalid' };
  if (seenEndCursors.has(page.endCursor)) return { kind: 'invalid' };
  seenEndCursors.add(page.endCursor);
  return { kind: 'next', cursor: page.endCursor };
}

function projectItemMatch(rows: Record<string, unknown>[], projectId: string): ProjectItemMatch {
  for (const row of rows) {
    if (!isRecord(row.project)) return { kind: 'invalid' };
    const rowProjectId = stringField(row.project.id);
    if (rowProjectId === undefined) return { kind: 'invalid' };
    if (rowProjectId !== projectId) continue;
    const itemId = stringField(row.id);
    return itemId === undefined ? { kind: 'invalid' } : { kind: 'found', itemId };
  }
  return { kind: 'missing' };
}

function projectItemsPageFromConnection(
  connection: Record<string, unknown>,
  projectId: string
): ProjectItemsPage {
  const rows = projectItemRows(connection);
  if (rows === undefined) return { kind: 'invalid' };
  const pagination = projectItemsPagination(connection);
  if (pagination.kind === 'invalid') return { kind: 'invalid' };
  const match = projectItemMatch(rows, projectId);
  if (match.kind === 'invalid') return { kind: 'invalid' };
  const page: Extract<ProjectItemsPage, { kind: 'page' }> = {
    kind: 'page',
    hasNextPage: pagination.hasNextPage,
  };
  if (pagination.endCursor !== undefined) page.endCursor = pagination.endCursor;
  if (match.kind === 'found') page.itemId = match.itemId;
  return page;
}

function projectItemsPage(response: unknown, projectId: string): ProjectItemsPage {
  const connection = projectItemsConnection(response);
  if (connection === undefined) return { kind: 'invalid' };
  return projectItemsPageFromConnection(connection, projectId);
}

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

  private invalidMembershipRead(event: MirrorEventV1): MirrorProjectionFailure {
    return new MirrorProjectionFailure({
      event,
      operationClass: 'project',
      stage: 'recover-project-membership',
      code: 'mirror.project_membership_response_invalid',
      failureClass: 'server',
      sanitizedHttpStatus: 502,
      remediation:
        'retry mirror synchronization; if the response shape persists, check GitHub Projects API availability',
    });
  }

  private async readProjectItemsPage(input: {
    event: MirrorEventV1;
    nodeId: string;
    projectId: string;
    after?: string;
  }): Promise<ProjectItemsPage> {
    const response = await this.runtime.graphqlRead({
      event: input.event,
      operationClass: 'project',
      stage: 'recover-project-membership',
      query:
        'query MirrorIssueProjectItems($issueId: ID!, $after: String) { node(id: $issueId) { ... on Issue { projectItems(first: 100, after: $after, includeArchived: true) { nodes { id project { id } } pageInfo { hasNextPage endCursor } } } } }',
      variables: { issueId: input.nodeId, after: input.after ?? null },
    });
    return projectItemsPage(response, input.projectId);
  }

  private async recoverProjectItemId(input: {
    event: MirrorEventV1;
    nodeId: string;
    projectId: string;
  }): Promise<string | undefined> {
    let after: string | undefined;
    const seenEndCursors = new Set<string>();
    for (;;) {
      const page = await this.readProjectItemsPage({ ...input, after });
      if (page.kind === 'invalid') throw this.invalidMembershipRead(input.event);
      if (page.itemId !== undefined) return page.itemId;
      const advance = projectItemsAdvance(page, seenEndCursors);
      if (advance.kind === 'invalid') throw this.invalidMembershipRead(input.event);
      if (advance.kind === 'done') return undefined;
      after = advance.cursor;
    }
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

  private async projectItemIdOrRecover(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    resolved: MirrorGitHubResolvedProjectV1;
    projectionItem: MirrorGitHubProjectedItemV1;
  }): Promise<string | undefined> {
    if (input.projectionItem.projectItemId !== undefined) return input.projectionItem.projectItemId;
    const recovered = await this.recoverProjectItemId({
      event: input.event,
      nodeId: input.remote.nodeId,
      projectId: input.resolved.projectId,
    });
    if (recovered !== undefined) this.recordProjectItemFact(input.event, recovered);
    return recovered;
  }

  private async convergeDelete(input: {
    event: MirrorEventV1;
    remote: RemoteIssue;
    resolved: MirrorGitHubResolvedProjectV1;
    projectionItem: MirrorGitHubProjectedItemV1;
  }): Promise<MirrorProjectOutcome> {
    const itemId = await this.projectItemIdOrRecover(input);
    if (itemId === undefined) return {};
    const current = await this.readProjectOption({
      event: input.event,
      itemId,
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
        itemId,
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
    const existingItemId = await this.projectItemIdOrRecover(input);
    const itemId = await this.ensureProjectItem({
      event: input.event,
      resolved: input.resolved,
      nodeId: input.remote.nodeId,
      itemId: existingItemId,
      desiredOptionId: desired.optionId,
    });
    if (itemId === undefined) {
      return {
        projectItemId: existingItemId,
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
