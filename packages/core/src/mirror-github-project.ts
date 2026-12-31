/**
 * mirror-github-project — setup-time GitHub Projects v2 resolution for
 * BRO-72. Runtime projection receives this module's resolved ids as locked
 * configuration evidence; it never rediscovers Project, field, or option ids
 * during a drain.
 */
import { BD_REQUIRED_PROJECT_STATUSES } from './mirror-github-format.ts';
import type { GitHubMirrorConfigV1, MirrorGitHubTransport } from './mirror-github.ts';
import {
  MirrorGitHubProjectConfigurationError,
  validateMirrorGitHubTargetAtSetup,
} from './mirror-github-target.ts';
import { comparePathBytes } from './tree-manifest.ts';
export { MirrorGitHubProjectConfigurationError } from './mirror-github-target.ts';

export interface MirrorGitHubProjectOptionV1 {
  id: string;
  name: string;
}

/** JSON-serializable setup resolution suitable for bro.lock. */
export interface MirrorGitHubResolvedProjectV1 {
  projectId: string;
  statusFieldId: string;
  /** UTF-8 byte order by option name. */
  options: MirrorGitHubProjectOptionV1[];
}

export type MirrorGitHubProjectConfigV1 = NonNullable<GitHubMirrorConfigV1['project']>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Validate status-map law without network. bd's enumerated operational
 *  statuses must all be mapped before setup may call the mirror green. */
export function validateMirrorProjectStatusMap(
  project: MirrorGitHubProjectConfigV1,
  backend: string
): void {
  if (backend !== 'bd') return;
  const missing = BD_REQUIRED_PROJECT_STATUSES.filter(
    status => !Object.hasOwn(project.statusMap, status)
  );
  if (missing.length > 0) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.project_status_map_incomplete',
      `mirror Project status map is missing bd statuses: ${missing.join(', ')}`
    );
  }
}

function projectQuery(ownerType: 'org' | 'user'): string {
  const ownerRoot = ownerType === 'user' ? 'user' : 'organization';
  return `query MirrorProject($owner: String!, $number: Int!, $statusField: String!) {\n  ${ownerRoot}(login: $owner) {\n    projectV2(number: $number) {\n      id\n      viewerCanUpdate\n      field(name: $statusField) {\n        ... on ProjectV2SingleSelectField {\n          id\n          options { id name }\n        }\n      }\n    }\n  }\n}`;
}

function projectNode(response: unknown, ownerType: 'org' | 'user'): unknown {
  if (!isRecord(response) || !isRecord(response.data)) return undefined;
  const owner = ownerType === 'user' ? response.data.user : response.data.organization;
  return isRecord(owner) ? owner.projectV2 : undefined;
}

function parseOptionsInputOrder(value: unknown): MirrorGitHubProjectOptionV1[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(option => {
    if (!isRecord(option)) return [];
    const id = stringField(option.id);
    const name = stringField(option.name);
    return id === undefined || name === undefined ? [] : [{ id, name }];
  });
}

function parseOptions(value: unknown): MirrorGitHubProjectOptionV1[] {
  return parseOptionsInputOrder(value).sort((left, right) =>
    comparePathBytes(left.name, right.name)
  );
}

function requireProjectNodeRecord(projectNodeValue: unknown): Record<string, unknown> {
  if (!isRecord(projectNodeValue)) throw projectOrFieldMissing();
  if (!isRecord(projectNodeValue.field)) throw projectOrFieldMissing();
  return projectNodeValue;
}

function projectOrFieldMissing(): MirrorGitHubProjectConfigurationError {
  return new MirrorGitHubProjectConfigurationError(
    'mirror.project_or_field_missing',
    'mirror Project or configured single-select status field does not exist'
  );
}

function requireProjectIds(projectNodeValue: Record<string, unknown>): {
  projectId: string;
  statusFieldId: string;
} {
  const field = projectNodeValue.field as Record<string, unknown>;
  const projectId = stringField(projectNodeValue.id);
  const statusFieldId = stringField(field.id);
  if (projectId !== undefined && statusFieldId !== undefined) return { projectId, statusFieldId };
  throw new MirrorGitHubProjectConfigurationError(
    'mirror.project_resolution_invalid',
    'mirror Project resolution did not return project and status-field ids'
  );
}

function requireProjectUpdateAccess(projectNodeValue: Record<string, unknown>): void {
  if (projectNodeValue.viewerCanUpdate === true) return;
  throw new MirrorGitHubProjectConfigurationError(
    'mirror.project_update_permission_missing',
    'configured mirror Project does not report viewerCanUpdate: true'
  );
}

function requireResolvedShape(projectNodeValue: unknown): MirrorGitHubResolvedProjectV1 {
  const node = requireProjectNodeRecord(projectNodeValue);
  const ids = requireProjectIds(node);
  requireProjectUpdateAccess(node);
  const field = node.field as Record<string, unknown>;
  return { ...ids, options: parseOptions(field.options) };
}

function requireMappedOptions(
  project: MirrorGitHubProjectConfigV1,
  resolved: MirrorGitHubResolvedProjectV1
): void {
  const available = new Set(resolved.options.map(option => option.name));
  const missing = [...new Set(Object.values(project.statusMap))]
    .filter(name => !available.has(name))
    .sort(comparePathBytes);
  if (missing.length > 0) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.project_option_missing',
      `mirror Project status options do not exist: ${missing.join(', ')}`
    );
  }
}

export interface ResolveMirrorGitHubProjectInput {
  backend: string;
  repository: string;
  issueTypeMap?: Record<string, string | null>;
  project: MirrorGitHubProjectConfigV1;
  transport: MirrorGitHubTransport;
}

/** Resolve Project, single-select field, and option ids at setup time. This
 *  function validates that every configured statusMap target already exists;
 *  it never creates a Project, field, or option. */
export async function resolveMirrorGitHubProjectAtSetup(
  input: ResolveMirrorGitHubProjectInput
): Promise<MirrorGitHubResolvedProjectV1> {
  validateMirrorProjectStatusMap(input.project, input.backend);
  await validateMirrorGitHubTargetAtSetup(input);
  const response = await input.transport.graphql(projectQuery(input.project.ownerType), {
    owner: input.project.owner,
    number: input.project.number,
    statusField: input.project.statusField,
  });
  if (isRecord(response) && Array.isArray(response.errors)) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.project_resolution_rejected',
      'GitHub rejected mirror Project setup resolution'
    );
  }
  const resolved = requireResolvedShape(projectNode(response, input.project.ownerType));
  requireMappedOptions(input.project, resolved);
  return resolved;
}

/** Validate locked resolution shape before a runtime projector trusts it.
 *  This is shape validation only; the network evidence was already produced
 *  at setup time. */
function lockedResolutionIdsPresent(value: Record<string, unknown>): boolean {
  return [stringField(value.projectId), stringField(value.statusFieldId)].every(
    id => id !== undefined
  );
}

function strictlySortedOptionBytes(options: MirrorGitHubProjectOptionV1[]): boolean {
  return options.every((option, index) => {
    if (index === 0) return true;
    return comparePathBytes(options.at(index - 1)?.name ?? '', option.name) < 0;
  });
}

function lockedResolutionOptionsValid(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.options)) return false;
  const options = parseOptionsInputOrder(value.options);
  if (options.length !== value.options.length) return false;
  return strictlySortedOptionBytes(options);
}

export function validateMirrorGitHubResolvedProjectV1(
  value: unknown
): value is MirrorGitHubResolvedProjectV1 {
  if (!isRecord(value)) return false;
  return [lockedResolutionIdsPresent(value), lockedResolutionOptionsValid(value)].every(Boolean);
}
