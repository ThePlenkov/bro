/**
 * mirror-github-target — setup-time proof for the repository target and
 * organization-native issue types. Runtime projection trusts this locked
 * evidence; it never probes permissions or type administration mid-drain.
 */
import { DEFAULT_MIRROR_ISSUE_TYPE_MAP } from './mirror-github-format.ts';
import type { MirrorGitHubTransport } from './mirror-github.ts';
import { comparePathBytes } from './tree-manifest.ts';

export class MirrorGitHubProjectConfigurationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MirrorGitHubProjectConfigurationError';
    this.code = code;
  }
}

export interface MirrorGitHubTargetInput {
  repository: string;
  issueTypeMap?: Record<string, string | null>;
  transport: MirrorGitHubTransport;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function repositoryPathParts(repository: string): [string, string] {
  const parts = repository.split('/');
  const valid = [parts.length === 2, parts.every(nonEmptyString)].every(Boolean);
  if (!valid) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.repository_invalid',
      'mirror GitHub repository must be exactly owner/repo'
    );
  }
  return [parts[0] ?? '', parts[1] ?? ''];
}

async function readRestJson(input: {
  transport: MirrorGitHubTransport;
  path: string;
  code: string;
}): Promise<unknown> {
  const response = await input.transport.rest('GET', input.path);
  if (response.status >= 400) {
    throw new MirrorGitHubProjectConfigurationError(
      input.code,
      'GitHub rejected mirror setup permission validation'
    );
  }
  return response.body;
}

function repositoryIssueWrite(repository: unknown): boolean {
  if (!isRecord(repository)) return false;
  if (!isRecord(repository.permissions)) return false;
  const permissions = repository.permissions;
  return [
    permissions.admin === true,
    permissions.maintain === true,
    permissions.push === true,
    permissions.triage === true,
  ].some(Boolean);
}

function repositoryOwnerType(repository: unknown): string | undefined {
  if (!isRecord(repository)) return undefined;
  if (!isRecord(repository.owner)) return undefined;
  const ownerType = repository.owner.type;
  return typeof ownerType === 'string' && ['Organization', 'User'].includes(ownerType)
    ? ownerType
    : undefined;
}

async function requireRepositoryAccess(input: MirrorGitHubTargetInput): Promise<string> {
  const [owner, repo] = repositoryPathParts(input.repository);
  const body = await readRestJson({
    transport: input.transport,
    path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    code: 'mirror.repository_read_missing',
  });
  if (!repositoryIssueWrite(body)) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.repository_issue_write_missing',
      'configured repository permissions do not prove issue write access'
    );
  }
  const ownerType = repositoryOwnerType(body);
  if (ownerType === undefined) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.repository_resolution_invalid',
      'repository setup resolution did not return a valid owner type'
    );
  }
  return ownerType;
}

function desiredIssueTypeNames(input: MirrorGitHubTargetInput): Set<string> {
  const map = input.issueTypeMap ?? DEFAULT_MIRROR_ISSUE_TYPE_MAP;
  return new Set(Object.values(map).filter(nonEmptyString));
}

function issueTypeEnabled(value: Record<string, unknown>): boolean {
  return [value.enabled === true, value.is_enabled === true].some(Boolean);
}

function enabledIssueTypeName(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (!issueTypeEnabled(value)) return undefined;
  return nonEmptyString(value.name) ? value.name : undefined;
}

async function readIssueTypePage(input: {
  transport: MirrorGitHubTransport;
  owner: string;
  page: number;
}): Promise<unknown[]> {
  const body = await readRestJson({
    transport: input.transport,
    path: `/orgs/${encodeURIComponent(input.owner)}/issue-types?per_page=100&page=${input.page}`,
    code: 'mirror.issue_type_read_missing',
  });
  if (!Array.isArray(body)) {
    throw new MirrorGitHubProjectConfigurationError(
      'mirror.issue_type_resolution_invalid',
      'organization issue-type setup resolution was not an array'
    );
  }
  return body;
}

async function readEnabledIssueTypes(input: {
  transport: MirrorGitHubTransport;
  owner: string;
}): Promise<Set<string>> {
  const enabled = new Set<string>();
  let page = 1;
  for (;;) {
    const rows = await readIssueTypePage({ ...input, page });
    for (const row of rows) {
      const name = enabledIssueTypeName(row);
      if (name !== undefined) enabled.add(name);
    }
    if (rows.length < 100) break;
    page += 1;
  }
  return enabled;
}

async function validateOrganizationIssueTypes(input: {
  target: MirrorGitHubTargetInput;
  owner: string;
  desired: Set<string>;
}): Promise<void> {
  const enabled = await readEnabledIssueTypes({
    transport: input.target.transport,
    owner: input.owner,
  });
  const missing = [...input.desired].filter(name => !enabled.has(name)).sort(comparePathBytes);
  if (missing.length === 0) return;
  throw new MirrorGitHubProjectConfigurationError(
    'mirror.issue_type_missing',
    `organization issue types are missing or disabled: ${missing.join(', ')}`
  );
}

function validateUserIssueTypes(desired: Set<string>): void {
  if (desired.size === 0) return;
  throw new MirrorGitHubProjectConfigurationError(
    'mirror.issue_type_unsupported',
    'user-owned repositories cannot write native issue types; map every effective type to null'
  );
}

/** Prove repository read plus issue-write evidence and validate every native
 *  issue-type name at setup. This function never creates or mutates types. */
export async function validateMirrorGitHubTargetAtSetup(
  input: MirrorGitHubTargetInput
): Promise<void> {
  const [owner] = repositoryPathParts(input.repository);
  const ownerType = await requireRepositoryAccess(input);
  const desired = desiredIssueTypeNames(input);
  if (ownerType === 'User') {
    validateUserIssueTypes(desired);
    return;
  }
  if (desired.size > 0) await validateOrganizationIssueTypes({ target: input, owner, desired });
}
