/**
 * mirror-github-transport — production fetch transport for BRO-72 projection.
 * Credential handling is isolated here: the token is read once from the named
 * environment variable, held as a private field, and never copied into URLs,
 * errors, response diagnostics, or mirror state.
 */
import {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_GRAPHQL_URL,
  MirrorGitHubTransportError,
  type MirrorGitHubRestResponse,
  type MirrorGitHubTransport,
} from './mirror-github.ts';

export type MirrorFetch = typeof fetch;

export interface FetchMirrorGitHubTransportOptions {
  apiUrl?: string;
  graphqlUrl?: string;
  apiVersion?: string;
  /** Environment variable *name*, never token material. Defaults GITHUB_TOKEN. */
  tokenEnv?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: MirrorFetch;
}

function joinApiPath(input: { apiUrl: string; path: string }): string {
  return `${input.apiUrl.replace(/\/+$/, '')}${input.path}`;
}

function headerRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

async function responseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return null;
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Minimal authenticated GitHub API transport. It performs no retry policy of
 *  its own: BRO-72's durable queue owns Retry-After/backoff so attempts remain
 *  visible and resumable across process exits. */
export class FetchMirrorGitHubTransport implements MirrorGitHubTransport {
  readonly #token: string;
  private readonly apiUrl: string;
  private readonly graphqlUrl: string;
  private readonly apiVersion: string;
  private readonly fetchImpl: MirrorFetch;

  constructor(options: FetchMirrorGitHubTransportOptions = {}) {
    const env = options.env ?? process.env;
    const tokenEnv = options.tokenEnv ?? 'GITHUB_TOKEN';
    const token = Object.getOwnPropertyDescriptor(env, tokenEnv)?.value;
    if (token === undefined || token.length === 0) {
      throw new MirrorGitHubTransportError(
        `mirror token environment variable ${tokenEnv} is missing or empty`,
        { network: false }
      );
    }
    this.#token = token;
    this.apiUrl = options.apiUrl ?? GITHUB_API_URL;
    this.graphqlUrl = options.graphqlUrl ?? GITHUB_GRAPHQL_URL;
    this.apiVersion = options.apiVersion ?? GITHUB_API_VERSION;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.#token}`,
      'content-type': 'application/json',
      'x-github-api-version': this.apiVersion,
    };
  }

  private async request(input: {
    url: string;
    method: string;
    payload: unknown;
  }): Promise<MirrorGitHubRestResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(input.url, {
        method: input.method,
        headers: this.headers(),
        ...(input.payload === undefined ? {} : { body: JSON.stringify(input.payload) }),
      });
    } catch {
      throw new MirrorGitHubTransportError('GitHub mirror network request failed', {
        network: true,
      });
    }
    return {
      status: response.status,
      body: await responseBody(response),
      headers: {
        ...headerRecord(response.headers),
        'retry-after': response.headers.get('retry-after') ?? undefined,
      },
    };
  }

  rest(method: string, path: string, body?: unknown): Promise<MirrorGitHubRestResponse> {
    return this.request({ url: joinApiPath({ apiUrl: this.apiUrl, path }), method, payload: body });
  }

  async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const response = await this.request({
      url: this.graphqlUrl,
      method: 'POST',
      payload: { query, variables },
    });
    if (response.status >= 400) {
      throw new MirrorGitHubTransportError('GitHub mirror GraphQL request failed', {
        status: response.status,
        retryAfterMs: retryAfterMsObject(response.headers ?? {}),
        rateLimit:
          response.status === 429 ||
          retryAfterMsObject(response.headers ?? {}) !== undefined ||
          response.headers?.['x-ratelimit-remaining'] === '0',
      });
    }
    return response.body;
  }
}

function retryAfterMsObject(
  headers: Record<string, string | string[] | undefined>
): number | undefined {
  const raw = headers['retry-after'];
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (text === undefined) return undefined;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const dateMs = Date.parse(text);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}
