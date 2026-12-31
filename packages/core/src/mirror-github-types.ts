/**
 * mirror-github-types — shared transport contracts, sanitized failures, and
 * pure remote-shape parsing for BRO-72's GitHub projection. Keeping these
 * primitives independent lets each projection stage stay small and testable
 * without circular dependencies.
 */
import type { MirrorEventV1 } from './mirror-event.ts';
import type { MirrorFailureClass } from './mirror-queue.ts';

export const GITHUB_API_URL = 'https://api.github.com';
export const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
export const GITHUB_API_VERSION = '2022-11-28';

/** Configuration shape fixed by BRO-72. Token material is deliberately not
 *  represented here; the injected transport owns credential acquisition and
 *  must never expose it in errors returned to projection logic. */
export interface GitHubMirrorConfigV1 {
  apiUrl?: string;
  apiVersion?: string;
  graphqlUrl?: string;
  repository: string;
  tokenEnv?: string;
  issueTypeMap?: Record<string, string | null>;
  leafLabel?: string;
  subtreeLabel?: string;
  reconcileIntervalHours?: number;
  project: null | {
    ownerType: 'org' | 'user';
    owner: string;
    number: number;
    statusField: string;
    statusMap: Record<string, string>;
  };
}

export interface MirrorGitHubRestResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

/** Injectable network boundary. Implementations own authentication, base
 *  URLs, and sanitization of credential-bearing transport errors. */
export interface MirrorGitHubTransport {
  rest(method: string, path: string, body?: unknown): Promise<MirrorGitHubRestResponse>;
  graphql(query: string, variables: Record<string, unknown>): Promise<unknown>;
}

export type MirrorOperationClass = 'object' | 'sub-issue' | 'blocked-by' | 'project' | 'recovery';

export interface MirrorTransportFailureDetails {
  status?: number;
  retryAfterMs?: number;
  network?: boolean;
  rateLimit?: boolean;
}

/** Sanitized transport failure. Response bodies, URLs, headers, and
 *  credential-bearing transport text are intentionally not copied here. */
export class MirrorGitHubTransportError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly network: boolean;
  readonly rateLimit: boolean;

  constructor(message: string, details: MirrorTransportFailureDetails = {}) {
    super(message);
    this.name = 'MirrorGitHubTransportError';
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
    this.network = details.network === true;
    this.rateLimit = details.rateLimit === true;
  }
}

export interface MirrorProjectionFailureInput {
  event: MirrorEventV1;
  operationClass: MirrorOperationClass;
  stage: string;
  code: string;
  failureClass: MirrorFailureClass;
  sanitizedHttpStatus?: number;
  retryAfterMs?: number;
  remediation?: string;
}

export class MirrorProjectionFailure extends Error {
  readonly backendId: string;
  readonly sequence: string;
  readonly operationClass: MirrorOperationClass;
  readonly stage: string;
  readonly failureClass: MirrorFailureClass;
  readonly sanitizedHttpStatus?: number;
  readonly retryAfterMs?: number;
  readonly remediation: string;

  constructor(input: MirrorProjectionFailureInput) {
    super(
      `mirror projection failed for ${input.event.subject.id} at ${input.operationClass}/${input.stage}: ${input.code}`
    );
    this.name = 'MirrorProjectionFailure';
    this.backendId = input.event.subject.id;
    this.sequence = input.event.sequence;
    this.operationClass = input.operationClass;
    this.stage = input.stage;
    this.failureClass = input.failureClass;
    this.sanitizedHttpStatus = input.sanitizedHttpStatus;
    this.retryAfterMs = input.retryAfterMs;
    this.remediation =
      input.remediation ??
      `repair projection stage ${input.operationClass}/${input.stage}, then run bro mirror sync`;
  }
}

export interface RemoteIssue {
  id: number;
  number: number;
  nodeId: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  stateReason?: string | null;
  typeName: string | null;
  repositoryUrl?: string;
  pullRequest: boolean;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function remoteIdentity(
  value: Record<string, unknown>
): Pick<RemoteIssue, 'id' | 'number' | 'nodeId'> | undefined {
  const id = numberField(value.id);
  const number = numberField(value.number);
  const nodeId = stringField(value.node_id) ?? stringField(value.nodeId);
  if (id === undefined) return undefined;
  if (number === undefined) return undefined;
  if (nodeId === undefined) return undefined;
  return { id, number, nodeId };
}

function remoteTypeName(value: Record<string, unknown>): string | null {
  const nested = isRecord(value.type) ? stringField(value.type.name) : undefined;
  return nested ?? stringField(value.type) ?? null;
}

function remoteContent(value: Record<string, unknown>) {
  return {
    title: stringField(value.title) ?? '',
    body: stringField(value.body) ?? '',
    state: value.state === 'closed' ? ('closed' as const) : ('open' as const),
    stateReason: typeof value.state_reason === 'string' ? value.state_reason : null,
    typeName: remoteTypeName(value),
    pullRequest: value.pull_request !== undefined,
  };
}

export function parseRemoteIssue(value: unknown): RemoteIssue | undefined {
  if (!isRecord(value)) return undefined;
  const identity = remoteIdentity(value);
  if (identity === undefined) return undefined;
  const repositoryUrl = stringField(value.repository_url);
  return {
    ...identity,
    ...remoteContent(value),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
  };
}

export function parseIssueArray(value: unknown): RemoteIssue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = value.map(item => parseRemoteIssue(item));
  return parsed.every((item): item is RemoteIssue => item !== undefined) ? parsed : undefined;
}

export interface MirrorFailureEvidence {
  status?: number;
  network: boolean;
  rateLimit?: boolean;
}

interface FailureRule {
  class: MirrorFailureClass;
  matches: (input: MirrorFailureEvidence) => boolean;
}

const FAILURE_RULES: readonly FailureRule[] = [
  { class: 'rate-limit', matches: input => input.rateLimit === true || input.status === 429 },
  { class: 'authentication', matches: input => input.status === 401 || input.status === 403 },
  {
    class: 'server',
    matches: input => input.status !== undefined && input.status >= 500,
  },
  { class: 'network', matches: input => input.network || input.status === undefined },
];

export function mirrorFailureClass(input: MirrorFailureEvidence): MirrorFailureClass {
  return FAILURE_RULES.find(rule => rule.matches(input))?.class ?? 'other';
}

export function failureStatus(error: unknown): number | undefined {
  if (error instanceof MirrorGitHubTransportError) return error.status;
  if (!isRecord(error)) return undefined;
  const status = error.status;
  const valid = [
    typeof status === 'number',
    Number.isInteger(status),
    (status as number) >= 100,
    (status as number) <= 599,
  ];
  return valid.every(Boolean) ? (status as number) : undefined;
}

export function failureRetryAfter(error: unknown): number | undefined {
  if (error instanceof MirrorGitHubTransportError) return error.retryAfterMs;
  if (!isRecord(error)) return undefined;
  const value = error.retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function failureRateLimited(error: unknown): boolean {
  if (error instanceof MirrorGitHubTransportError) return error.rateLimit;
  return failureStatus(error) === 429;
}

export function headerValue(input: {
  headers: Record<string, string | string[] | undefined> | undefined;
  name: string;
}): string | undefined {
  const headers = input.headers ?? {};
  const value =
    Object.getOwnPropertyDescriptor(headers, input.name)?.value ??
    Object.getOwnPropertyDescriptor(headers, input.name.toLowerCase())?.value;
  return Array.isArray(value) ? value[0] : value;
}

export interface RetryAfterInput {
  headers: Record<string, string | string[] | undefined> | undefined;
  nowMs?: number;
}

export function retryAfterMs(input: RetryAfterInput): number | undefined {
  const nowMs = input.nowMs ?? Date.now();
  const raw = headerValue({ headers: input.headers, name: 'retry-after' });
  if (raw !== undefined) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  }
  const remaining = headerValue({ headers: input.headers, name: 'x-ratelimit-remaining' });
  const reset = headerValue({ headers: input.headers, name: 'x-ratelimit-reset' });
  const resetSeconds = reset === undefined ? Number.NaN : Number(reset);
  if (remaining !== '0' || !Number.isFinite(resetSeconds)) return undefined;
  return Math.max(0, resetSeconds * 1_000 - nowMs);
}

function rateLimitMessage(value: unknown): boolean {
  return typeof value === 'string' && value.toLowerCase().includes('rate limit');
}

/** Boolean-only rate-limit evidence in a response body. The body text itself
 *  is never copied into mirror errors or durable state. */
export function bodyReportsRateLimit(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (rateLimitMessage(value.message)) return true;
  if (!Array.isArray(value.errors)) return false;
  return value.errors
    .slice(0, 20)
    .some(error => isRecord(error) && rateLimitMessage(error.message));
}

export function responseIsRateLimited(input: {
  status: number;
  headers: Record<string, string | string[] | undefined> | undefined;
  body?: unknown;
}): boolean {
  if (input.status === 429) return true;
  if (input.status !== 403) return false;
  const remaining = headerValue({ headers: input.headers, name: 'x-ratelimit-remaining' });
  return [
    retryAfterMs({ headers: input.headers }) !== undefined,
    remaining === '0',
    bodyReportsRateLimit(input.body),
  ].some(Boolean);
}

export interface ExternalIssueRefInput {
  externalRef: string;
  repository: string;
  apiUrl?: string;
}

function externalRefParts(value: string): string[] | undefined {
  try {
    return new URL(value).pathname.split('/').filter(part => part.length > 0);
  } catch {
    return undefined;
  }
}

function externalRefHostMatches(input: ExternalIssueRefInput, url: URL): boolean {
  const apiHost = new URL(input.apiUrl ?? GITHUB_API_URL).hostname.toLowerCase();
  const canonicalHost = apiHost === 'api.github.com' ? 'github.com' : apiHost;
  return url.hostname.toLowerCase() === canonicalHost;
}

/** Parse the canonical tracker issue URL form accepted for adoption. Host,
 *  owner, repository, and path shape must all agree exactly; there is no
 *  fuzzy or title-based recovery. */
export function parseMirrorExternalIssueRef(input: ExternalIssueRefInput): number | undefined {
  let url: URL;
  try {
    url = new URL(input.externalRef);
  } catch {
    return undefined;
  }
  const parts = externalRefParts(input.externalRef) ?? [];
  const [owner = '', repo = ''] = input.repository.split('/');
  const shape = [
    externalRefHostMatches(input, url),
    parts.length === 4,
    parts.at(0)?.toLowerCase() === owner.toLowerCase(),
    parts.at(1)?.toLowerCase() === repo.toLowerCase(),
    parts.at(2) === 'issues',
  ];
  if (!shape.every(Boolean)) return undefined;
  const number = Number(parts.at(3));
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

export function repositoryUrlMatches(input: {
  value: string | undefined;
  owner: string;
  repo: string;
}): boolean {
  if (input.value === undefined) return true;
  const expected = `/repos/${input.owner}/${input.repo}`.toLowerCase();
  return input.value.toLowerCase().endsWith(expected);
}
