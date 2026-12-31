/**
 * BRO-73 server API skeleton — a transport over the lockfile projection,
 * not a sibling of the legacy `bro serve` conductor.
 *
 * v1 deliberately mounts routes without invoking facades: a projected slot
 * endpoint answers 501 with its lockfile provenance until the facade
 * invocation layer lands. That is fail-loud skeleton behavior, never an
 * empty success. Runtime input is exactly `bro.lock` plus operator binding
 * and token startup parameters — no plugin, alias, or config resolution.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  type BroLock,
  createServerEndpointsProjection,
  type ProjectedServerEndpoint,
  readBroLockDetailed,
  type ServerEndpointsProjection,
  serverEndpointsFromLock,
  ServerEndpointsProjectionError,
  validateBroLockShape,
} from '@broject/core';

export const BRO_SERVER_DEFAULT_HOST = '127.0.0.1';
export const BRO_SERVER_DEFAULT_PORT = 0;
export const BRO_SERVER_API_PREFIX = '/api/v1';

export type BroServerLifecycle = 'stopped' | 'starting' | 'listening' | 'stopping';

export interface BroServerOptions {
  /** Operator-selected lockfile. Runtime reads this artifact only. */
  lockPath: string;
  /** Loopback by default; LAN exposure is an explicit operator bind. */
  host?: string;
  /** 0 asks the OS for an ephemeral port, which keeps tests and first-run
   *  local use collision-free; callers print the bound address. */
  port?: number;
  /** Bearer token. There is no development default: token auth is the v1
   *  boundary even on loopback. */
  token: string;
}

export interface BroServerAddress {
  host: string;
  port: number;
  url: string;
}

interface MountedEndpoint {
  endpoint: ProjectedServerEndpoint;
  mode: string;
  implementations: string[];
}

interface LockedSurface {
  lockPresent: boolean;
  projection: ServerEndpointsProjection;
  mounted: Map<string, MountedEndpoint>;
}

interface RoutedRequest {
  method: string;
  pathname: string;
  response: ServerResponse;
}

export type BroServerErrorCode =
  | 'server.lock_invalid'
  | 'server.projection_inconsistent'
  | 'server.token_missing'
  | 'server.lifecycle';

export class BroServerError extends Error {
  constructor(
    readonly code: BroServerErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'BroServerError';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lockSlotMap(lock: BroLock): Map<string, BroLock['slots'][string]> {
  return new Map(Object.entries(lock.slots));
}

function mountRows(
  lock: BroLock,
  projection: ServerEndpointsProjection
): Map<string, MountedEndpoint> {
  const slots = lockSlotMap(lock);
  const mounted = new Map<string, MountedEndpoint>();
  for (const endpoint of projection.endpoints) {
    const slot = slots.get(endpoint.slot);
    if (slot === undefined || slot.active.length === 0) {
      throw new BroServerError(
        'server.projection_inconsistent',
        `endpoint ${endpoint.slot} exists without a filled lockfile slot`,
        { slot: endpoint.slot }
      );
    }
    mounted.set(endpoint.path, {
      endpoint,
      mode: slot.mode,
      implementations: [...slot.active],
    });
  }
  return mounted;
}

function validLockOrThrow(lock: BroLock): void {
  const issues = validateBroLockShape(lock);
  if (issues.length > 0) {
    throw new BroServerError('server.lock_invalid', 'bro.lock failed runtime shape validation', {
      issues,
    });
  }
}

/** Read and verify the lockfile surface. Absence is BRO-63's zero-plugin
 *  state; malformed JSON/shape/projection is corrupt local state and stops
 *  the server before it binds a port. */
export function loadBroServerSurface(lockPath: string): LockedSurface {
  const read = readBroLockDetailed({ path: lockPath });
  if (read.status === 'missing') {
    const projection = createServerEndpointsProjection([], {});
    return { lockPresent: false, projection, mounted: new Map() };
  }
  if (read.status === 'invalid') {
    throw new BroServerError('server.lock_invalid', `bro.lock is invalid: ${read.reason}`);
  }
  validLockOrThrow(read.lock);
  const projection = parseLockedProjection(read.lock);
  return { lockPresent: true, projection, mounted: mountRows(read.lock, projection) };
}

function parseLockedProjection(lock: BroLock): ServerEndpointsProjection {
  try {
    return serverEndpointsFromLock(lock);
  } catch (error) {
    if (error instanceof ServerEndpointsProjectionError) {
      throw new BroServerError(
        'server.lock_invalid',
        'bro.lock server endpoint projection invalid',
        {
          issues: [...error.issues],
        }
      );
    }
    throw error;
  }
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  // RFC 7235: the auth scheme is case-insensitive; the token itself is not.
  const match = /^bearer (\S+)$/i.exec(header);
  if (match === null) return false;
  const presented = match[1] as string;
  return timingSafeEqual(tokenDigest(presented), tokenDigest(token));
}

function requestUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '/', 'https://bro.invalid');
  } catch {
    // fail-open: a malformed request-target is a client defect (400), never
    // a server crash; the parse error carries no routing authority.
    return null;
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  response.end(payload);
}

function methodAllowed(response: ServerResponse, allow: string): void {
  sendJson(response, 405, { error: 'method not allowed' }, { allow });
}

/** The skeleton server. `start` re-reads the lockfile every time, so the
 *  operator-visible lifecycle after `bro setup` is an explicit restart —
 *  never hot resolution. */
export class BroApiServer {
  private server: Server | null = null;
  private surface: LockedSurface | null = null;
  private bound: BroServerAddress | null = null;
  private lifecycleState: BroServerLifecycle = 'stopped';

  constructor(private readonly options: BroServerOptions) {
    if (options.token.trim() === '') {
      throw new BroServerError('server.token_missing', 'a non-empty bearer token is required');
    }
  }

  get state(): BroServerLifecycle {
    return this.lifecycleState;
  }

  get address(): BroServerAddress | null {
    return this.bound === null ? null : { ...this.bound };
  }

  async start(): Promise<BroServerAddress> {
    if (this.lifecycleState === 'listening' && this.bound !== null) return { ...this.bound };
    if (this.lifecycleState !== 'stopped') {
      throw new BroServerError('server.lifecycle', `cannot start while ${this.lifecycleState}`);
    }
    this.lifecycleState = 'starting';
    try {
      this.surface = loadBroServerSurface(this.options.lockPath);
      const server = createServer((request, response) => {
        this.route(request, response);
      });
      this.server = server;
      await listen(server, this.options.host ?? BRO_SERVER_DEFAULT_HOST, this.port());
      this.bound = addressOf(server);
      this.lifecycleState = 'listening';
      return { ...this.bound };
    } catch (error) {
      await this.failStartup(error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.lifecycleState === 'stopped') return;
    if (this.lifecycleState !== 'listening') {
      throw new BroServerError('server.lifecycle', `cannot stop while ${this.lifecycleState}`);
    }
    this.lifecycleState = 'stopping';
    const server = this.server;
    try {
      if (server !== null) {
        await close(server);
      }
    } catch (error) {
      this.lifecycleState = 'listening';
      throw error;
    }
    this.server = null;
    this.surface = null;
    this.bound = null;
    this.lifecycleState = 'stopped';
  }

  private port(): number {
    return this.options.port ?? BRO_SERVER_DEFAULT_PORT;
  }

  private async closeAfterFailedStart(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.surface = null;
    this.bound = null;
    this.lifecycleState = 'stopped';
    if (server?.listening) await close(server);
  }

  private async failStartup(error: unknown): Promise<never> {
    try {
      await this.closeAfterFailedStart();
    } catch (cleanupError) {
      const code = error instanceof BroServerError ? error.code : 'server.lifecycle';
      const startupDetails = error instanceof BroServerError ? error.details : {};
      throw new BroServerError(
        code,
        `server startup failed (${errorText(error)}) and cleanup failed (${errorText(cleanupError)})`,
        {
          ...startupDetails,
          startupError: errorText(error),
          cleanupError: errorText(cleanupError),
        },
        { cause: error }
      );
    }
    throw error;
  }

  private surfaceOrThrow(): LockedSurface {
    if (this.surface === null) {
      throw new BroServerError(
        'server.lifecycle',
        'request routed before the lockfile surface loaded'
      );
    }
    return this.surface;
  }

  private mountedFor(pathname: string): MountedEndpoint | undefined {
    return this.surfaceOrThrow().mounted.get(pathname);
  }

  private route(request: IncomingMessage, response: ServerResponse): void {
    try {
      this.routeAuthenticated(request, response);
    } catch (error) {
      console.error(JSON.stringify({ event: 'bro.server.error', detail: errorText(error) }));
      sendJson(response, 500, { error: 'internal server error' });
    }
  }

  private routeAuthenticated(request: IncomingMessage, response: ServerResponse): void {
    if (!bearerMatches(request.headers.authorization, this.options.token)) {
      sendJson(
        response,
        401,
        { error: 'unauthorized' },
        { 'www-authenticate': 'Bearer realm="bro"' }
      );
      return;
    }
    this.routeAuthorized(request, response);
  }

  private routeAuthorized(request: IncomingMessage, response: ServerResponse): void {
    const url = requestUrl(request);
    if (url === null) {
      sendJson(response, 400, { error: 'malformed request target' });
      return;
    }
    const routed = { method: request.method ?? '', pathname: url.pathname, response };
    if (url.pathname === `${BRO_SERVER_API_PREFIX}/health`) {
      this.routeHealth(routed);
      return;
    }
    if (url.pathname === `${BRO_SERVER_API_PREFIX}/endpoints`) {
      this.routeEndpoints(routed);
      return;
    }
    this.routeProjected(routed);
  }

  private routeHealth(routed: RoutedRequest): void {
    if (routed.method !== 'GET') {
      methodAllowed(routed.response, 'GET');
      return;
    }
    const surface = this.surfaceOrThrow();
    sendJson(routed.response, 200, {
      ok: true,
      lock: {
        present: surface.lockPresent,
        endpoints: surface.projection.endpoints.length,
      },
      state: this.lifecycleState,
    });
  }

  private routeEndpoints(routed: RoutedRequest): void {
    if (routed.method !== 'GET') {
      methodAllowed(routed.response, 'GET');
      return;
    }
    sendJson(routed.response, 200, this.surfaceOrThrow().projection);
  }

  private routeProjected(routed: RoutedRequest): void {
    const mounted = this.mountedFor(routed.pathname);
    if (mounted === undefined) {
      sendJson(routed.response, 404, { error: 'not found' });
      return;
    }
    if (routed.method !== mounted.endpoint.method) {
      methodAllowed(routed.response, mounted.endpoint.method);
      return;
    }
    sendJson(routed.response, 501, {
      error: 'facade execution is not implemented in the BRO-73.1 server skeleton',
      code: 'server.execution_unimplemented',
      slot: mounted.endpoint.slot,
      shape: mounted.endpoint.shape,
      timeoutMs: mounted.endpoint.timeoutMs,
      mode: mounted.mode,
      implementations: mounted.implementations,
    });
  }
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => {
      if (error === undefined) resolve();
      else reject(error);
    });
    server.closeAllConnections();
  });
}

function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function invalidBindAddress(): never {
  throw new BroServerError('server.lifecycle', 'server did not report a TCP bind address');
}

function addressOf(server: Server): BroServerAddress {
  const address = server.address();
  if (!isObject(address)) invalidBindAddress();
  if (typeof address.address !== 'string') invalidBindAddress();
  if (typeof address.port !== 'number') invalidBindAddress();
  const host = address.address;
  const port = address.port;
  return { host, port, url: `http://${bracketHost(host)}:${port}` };
}
