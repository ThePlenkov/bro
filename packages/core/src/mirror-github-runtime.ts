/**
 * mirror-github-runtime — the projection's serialized transport runtime. It
 * owns target normalization, mutation spacing, exhaustive pagination, and the
 * single transport-error-to-projection-failure translation used by all stages.
 */
import type { MirrorEventV1 } from './mirror-event.ts';
import {
  failureRateLimited,
  failureRetryAfter,
  failureStatus,
  mirrorFailureClass,
  MirrorGitHubTransportError,
  MirrorProjectionFailure,
  parseIssueArray,
  responseIsRateLimited,
  retryAfterMs,
  isRecord,
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_GRAPHQL_URL,
  type GitHubMirrorConfigV1,
  type MirrorGitHubRestResponse,
  type MirrorGitHubTransport,
  type MirrorOperationClass,
  type RemoteIssue,
} from './mirror-github-types.ts';
import { MIRROR_LEAF_LABEL, MIRROR_SUBTREE_LABEL } from './mirror-selection.ts';

export const MIRROR_MUTATION_SPACING_MS = 1_000;

export interface NormalizedGitHubMirrorConfig {
  apiUrl: string;
  apiVersion: string;
  graphqlUrl: string;
  repository: string;
  owner: string;
  repo: string;
  tokenEnv: string;
  issueTypeMap?: Record<string, string | null>;
  leafLabel: string;
  subtreeLabel: string;
  reconcileIntervalHours: number;
  project: GitHubMirrorConfigV1['project'];
}

export function normalizeMirrorGitHubConfig(
  config: GitHubMirrorConfigV1
): NormalizedGitHubMirrorConfig {
  const repositoryParts = config.repository.split('/');
  if (repositoryParts.length !== 2 || repositoryParts.some(part => part.length === 0)) {
    throw new MirrorGitHubTransportError('mirror GitHub repository must be exactly owner/repo');
  }
  const [owner = '', repo = ''] = repositoryParts;
  return {
    apiUrl: config.apiUrl ?? GITHUB_API_URL,
    apiVersion: config.apiVersion ?? GITHUB_API_VERSION,
    graphqlUrl: config.graphqlUrl ?? GITHUB_GRAPHQL_URL,
    repository: config.repository,
    owner,
    repo,
    tokenEnv: config.tokenEnv ?? 'GITHUB_TOKEN',
    ...(config.issueTypeMap === undefined ? {} : { issueTypeMap: { ...config.issueTypeMap } }),
    leafLabel: config.leafLabel ?? MIRROR_LEAF_LABEL,
    subtreeLabel: config.subtreeLabel ?? MIRROR_SUBTREE_LABEL,
    reconcileIntervalHours: config.reconcileIntervalHours ?? 24,
    project: structuredClone(config.project),
  };
}

export interface MirrorRuntimeOptions {
  config: GitHubMirrorConfigV1;
  transport: MirrorGitHubTransport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  mutationSpacingMs?: number;
}

export interface MirrorStageInput {
  event: MirrorEventV1;
  operationClass: MirrorOperationClass;
  stage: string;
}

export interface MirrorRestInput extends MirrorStageInput {
  method: string;
  path: string;
  body?: unknown;
}

export interface MirrorGraphqlInput extends MirrorStageInput {
  query: string;
  variables: Record<string, unknown>;
  allowNotFound?: boolean;
}

function graphqlRejected(response: unknown): boolean {
  if (!isRecord(response)) return false;
  return Array.isArray(response.errors);
}

function graphqlNotFoundError(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const extensions = isRecord(value.extensions) ? value.extensions : {};
  return [value.type === 'NOT_FOUND', extensions.code === 'NOT_FOUND'].some(Boolean);
}

function graphqlOnlyNotFound(response: unknown): boolean {
  if (!isRecord(response)) return false;
  if (!Array.isArray(response.errors)) return false;
  if (response.errors.length === 0) return false;
  return response.errors.every(graphqlNotFoundError);
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** Serialized access to one GitHub target. Reads are unpaced; every mutation
 *  is separated by the configured target interval. */
export class MirrorGitHubRuntime {
  readonly config: NormalizedGitHubMirrorConfig;
  readonly transport: MirrorGitHubTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly mutationSpacingMs: number;
  private lastMutationAt: number | undefined;

  constructor(options: MirrorRuntimeOptions) {
    this.config = normalizeMirrorGitHubConfig(options.config);
    this.transport = options.transport;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleepDefault;
    this.mutationSpacingMs = options.mutationSpacingMs ?? MIRROR_MUTATION_SPACING_MS;
  }

  repoPath(): string {
    return `/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}`;
  }

  private async paceMutation(): Promise<void> {
    if (this.mutationSpacingMs === 0) {
      this.lastMutationAt = this.now();
      return;
    }
    const elapsed =
      this.lastMutationAt === undefined ? this.mutationSpacingMs : this.now() - this.lastMutationAt;
    if (elapsed < this.mutationSpacingMs) await this.sleep(this.mutationSpacingMs - elapsed);
    this.lastMutationAt = this.now();
  }

  projectionFailure(input: MirrorStageInput & { error: unknown }): MirrorProjectionFailure {
    if (input.error instanceof MirrorProjectionFailure) return input.error;
    const status = failureStatus(input.error);
    const network =
      input.error instanceof MirrorGitHubTransportError
        ? input.error.network
        : status === undefined;
    return new MirrorProjectionFailure({
      event: input.event,
      operationClass: input.operationClass,
      stage: input.stage,
      code: `mirror.${input.operationClass}_io`,
      failureClass: mirrorFailureClass({
        status,
        network,
        rateLimit: failureRateLimited(input.error),
      }),
      ...(status === undefined ? {} : { sanitizedHttpStatus: status }),
      ...(failureRetryAfter(input.error) === undefined
        ? {}
        : { retryAfterMs: failureRetryAfter(input.error) }),
    });
  }

  private transportFailure(input: {
    response: MirrorGitHubRestResponse;
    write: boolean;
  }): MirrorGitHubTransportError {
    return new MirrorGitHubTransportError(
      input.write ? 'GitHub mirror write failed' : 'GitHub mirror read failed',
      {
        status: input.response.status,
        retryAfterMs: retryAfterMs({ headers: input.response.headers, nowMs: this.now() }),
        rateLimit: responseIsRateLimited({
          status: input.response.status,
          headers: input.response.headers,
          body: input.response.body,
        }),
      }
    );
  }

  private async executeTransportCall<T>(input: {
    stage: MirrorStageInput;
    write: boolean;
    execute: () => Promise<T>;
    validate: (response: T) => void;
  }): Promise<T> {
    try {
      if (input.write) await this.paceMutation();
      const response = await input.execute();
      input.validate(response);
      return response;
    } catch (error) {
      throw this.projectionFailure({ ...input.stage, error });
    }
  }

  private validateRestResponse(input: {
    response: MirrorGitHubRestResponse;
    write: boolean;
  }): void {
    if (input.response.status >= 400) throw this.transportFailure(input);
  }

  private graphqlFailure(write: boolean): MirrorGitHubTransportError {
    return new MirrorGitHubTransportError(
      write ? 'GitHub mirror GraphQL write failed' : 'GitHub mirror GraphQL read failed',
      { status: 502 }
    );
  }

  private validateGraphqlResponse(input: {
    response: unknown;
    write: boolean;
    allowNotFound?: boolean;
  }): void {
    if (!graphqlRejected(input.response)) return;
    if (input.allowNotFound === true) {
      if (graphqlOnlyNotFound(input.response)) return;
    }
    throw this.graphqlFailure(input.write);
  }

  private transportOperation(input: {
    kind: 'rest' | 'graphql';
    request: MirrorRestInput | MirrorGraphqlInput;
    write: boolean;
  }): { execute: () => Promise<unknown>; validate: (response: unknown) => void } {
    if (input.kind === 'rest') {
      const request = input.request as MirrorRestInput;
      return {
        execute: () => this.transport.rest(request.method, request.path, request.body),
        validate: response => {
          this.validateRestResponse({
            response: response as MirrorGitHubRestResponse,
            write: input.write,
          });
        },
      };
    }
    const request = input.request as MirrorGraphqlInput;
    return {
      execute: () => this.transport.graphql(request.query, request.variables),
      validate: response => {
        this.validateGraphqlResponse({
          response,
          write: input.write,
          allowNotFound: request.allowNotFound,
        });
      },
    };
  }

  private operation(input: {
    kind: 'rest' | 'graphql';
    request: MirrorRestInput | MirrorGraphqlInput;
    write: boolean;
  }): Promise<unknown> {
    const operation = this.transportOperation(input);
    return this.executeTransportCall({
      stage: input.request,
      write: input.write,
      execute: operation.execute,
      validate: operation.validate,
    });
  }

  restRead(input: MirrorRestInput): Promise<MirrorGitHubRestResponse> {
    return this.operation({
      kind: 'rest',
      request: input,
      write: false,
    }) as Promise<MirrorGitHubRestResponse>;
  }

  restWrite(input: MirrorRestInput): Promise<MirrorGitHubRestResponse> {
    return this.operation({
      kind: 'rest',
      request: input,
      write: true,
    }) as Promise<MirrorGitHubRestResponse>;
  }

  graphqlRead(input: MirrorGraphqlInput): Promise<unknown> {
    return this.operation({ kind: 'graphql', request: input, write: false });
  }

  graphqlWrite(input: MirrorGraphqlInput): Promise<unknown> {
    return this.operation({ kind: 'graphql', request: input, write: true });
  }

  private pagePath(path: string, page: number): string {
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}per_page=100&page=${page}`;
  }

  /** Exhaustively read one paginated issue-list endpoint. */
  async readPaginatedIssues(input: MirrorStageInput & { path: string }): Promise<RemoteIssue[]> {
    const output: RemoteIssue[] = [];
    for (let page = 1; ; page += 1) {
      const response = await this.restRead({
        ...input,
        method: 'GET',
        path: this.pagePath(input.path, page),
      });
      const rows = parseIssueArray(response.body);
      if (rows === undefined) {
        throw new MirrorProjectionFailure({
          event: input.event,
          operationClass: input.operationClass,
          stage: input.stage,
          code: 'mirror.issue_list_response_invalid',
          failureClass: 'server',
          sanitizedHttpStatus: 502,
        });
      }
      output.push(...rows);
      if (rows.length < 100) return output;
    }
  }
}
