import { type ChildProcess, spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import type { BusEnvelope } from '@broject/core';
import { connect, type NatsConnection } from 'nats';
import { eventSubject } from './subject.ts';

export interface LocalBusSubscription {
  close(): void;
}

export interface LocalBus {
  subscribe(
    filter: Record<string, never>,
    handlers: { onEvent: (event: BusEnvelope) => void; onClose?: () => void }
  ): Promise<LocalBusSubscription>;
}

export interface NatsBridgeOptions {
  url: string;
  rig: string;
  plane?: string;
  bus: LocalBus;
  credentials?: string;
  required?: boolean;
  allowSpawn?: boolean;
  serverCommand?: string;
  probe?: (url: string) => Promise<boolean>;
  spawn?: typeof spawn;
  maxReconnectAttempts?: number;
  reconnectDelayMs?: number;
  connect?: typeof connect;
}

export type NatsOwnerMode = 'adopted' | 'spawned' | 'offline';

export interface NatsLifecycleOptions {
  url: string;
  enabled: boolean;
  allowSpawn: boolean;
  serverCommand?: string;
  spawn?: typeof spawn;
  probe?: (url: string) => Promise<boolean>;
}

export type NatsLifecycle =
  | { mode: 'adopted'; diagnostic?: string }
  | { mode: 'spawned'; child: ChildProcess; diagnostic?: string }
  | { mode: 'offline'; diagnostic: string };

const DEFAULT_URL = 'nats://127.0.0.1:4222';
const DEFAULT_RECONNECT_DELAY_MS = 250;
const DEFAULT_RECONNECT_ATTEMPTS = 8;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'NATS bridge unavailable';
}

function endpoint(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  validateProtocol(parsed.protocol);
  validateTransport(parsed.protocol, parsed.hostname);
  const port = parsePort(parsed.port);
  return { host: parsed.hostname, port };
}

function validateProtocol(protocol: string): void {
  if (protocol === 'nats:' || protocol === 'tls:') return;
  throw new Error('NATS bridge requires a nats:// or tls:// URL');
}

function validateTransport(protocol: string, hostname: string): void {
  if (protocol !== 'nats:' || isLoopback(hostname)) return;
  throw new Error('remote NATS endpoints require tls://');
}

function parsePort(rawPort: string): number {
  const port = Number(rawPort || 4222);
  validatePort(port);
  return port;
}

function validatePort(port: number): void {
  if (!Number.isInteger(port)) throw new Error('NATS bridge requires a valid integer port');
  if (port < 1 || port > 65535) throw new Error('NATS bridge requires a valid integer port');
}

function isLoopback(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

async function tcpProbe(url: string): Promise<boolean> {
  const { host, port } = endpoint(url);
  return await new Promise(resolve => {
    const socket = createConnection({ host, port });
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250);
    socket.once('connect', function onConnect() {
      done(true);
    });
    socket.once('timeout', function onTimeout() {
      done(false);
    });
    socket.once('error', function onError() {
      done(false);
    });
  });
}

/** Adopt a listener first. A child is returned only when this invocation
 * actually spawned it, so shutdown can never kill an adopted server. */
export async function establishNats(options: NatsLifecycleOptions): Promise<NatsLifecycle> {
  if (!options.enabled) {
    return { mode: 'offline', diagnostic: 'NATS is not configured' };
  }
  const probe = options.probe ?? tcpProbe;
  if (await probe(options.url)) {
    return { mode: 'adopted' };
  }
  if (!options.allowSpawn) {
    return { mode: 'offline', diagnostic: 'NATS endpoint is unavailable' };
  }
  const target = endpoint(options.url);
  if (!isLoopback(target.host)) {
    return {
      mode: 'offline',
      diagnostic: 'managed NATS servers may only bind to loopback',
    };
  }
  const command = options.serverCommand ?? 'nats-server';
  const start = options.spawn ?? spawn;
  const child = start(command, ['-a', target.host, '-p', String(target.port)], {
    stdio: 'ignore',
  });
  return await awaitSpawnedNats(child, options.url, probe);
}

async function awaitSpawnedNats(
  child: ChildProcess,
  url: string,
  probe: (url: string) => Promise<boolean>
): Promise<NatsLifecycle> {
  let spawnError: Error | undefined;
  if (typeof child.once === 'function') {
    child.once('error', error => {
      spawnError = error;
    });
  }
  const ready = await pollNats(url, probe, () => spawnError);
  if (ready) return { mode: 'spawned', child };
  child.kill('SIGTERM');
  return { mode: 'offline', diagnostic: 'nats-server did not become ready' };
}

async function pollNats(
  url: string,
  probe: (url: string) => Promise<boolean>,
  getError: () => Error | undefined,
  attempt = 0
): Promise<boolean> {
  if (getError() !== undefined || attempt >= 10) return false;
  if (await probe(url)) return true;
  await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
  return pollNats(url, probe, getError, attempt + 1);
}

export class NatsBridge {
  private connection: NatsConnection | undefined;
  private subscription: LocalBusSubscription | undefined;
  private lifecycle: NatsLifecycle | undefined;
  private closed = false;
  private readonly connectClient: typeof connect;

  constructor(private readonly options: NatsBridgeOptions) {
    this.connectClient = options.connect ?? connect;
  }

  get ownerMode(): NatsOwnerMode | undefined {
    return this.lifecycle?.mode;
  }

  get diagnostic(): string | undefined {
    return this.lifecycle?.diagnostic;
  }

  async start(): Promise<NatsOwnerMode> {
    this.assertOpen();
    if (this.hasActiveLifecycle()) {
      return this.lifecycle?.mode ?? 'offline';
    }
    const url = this.options.url || DEFAULT_URL;
    this.lifecycle = await this.establishLifecycle(url);
    if (this.lifecycle.mode === 'offline') {
      return this.handleOffline();
    }
    return await this.finishStartup(url);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('NATS bridge is closed');
  }

  private hasActiveLifecycle(): boolean {
    return this.lifecycle?.mode !== undefined && this.lifecycle.mode !== 'offline';
  }

  private handleOffline(): NatsOwnerMode {
    if (this.options.required)
      throw new Error(this.lifecycle?.diagnostic ?? 'NATS bridge unavailable');
    return 'offline';
  }

  private async finishStartup(url: string): Promise<NatsOwnerMode> {
    const lifecycle = this.lifecycle;
    if (lifecycle === undefined || lifecycle.mode === 'offline') return this.handleOffline();
    return await this.connectLifecycle(url, lifecycle);
  }

  private async connectLifecycle(
    url: string,
    lifecycle: Exclude<NatsLifecycle, { mode: 'offline' }>
  ): Promise<NatsOwnerMode> {
    if (this.closed) {
      await this.close();
      return 'offline';
    }
    try {
      await this.connectAndSubscribe(url);
      if (this.closed) {
        await this.close();
        return 'offline';
      }
      return lifecycle.mode;
    } catch (error) {
      return this.handleStartupFailure(error, lifecycle);
    }
  }

  private handleStartupFailure(
    error: unknown,
    lifecycle: Exclude<NatsLifecycle, { mode: 'offline' }>
  ): NatsOwnerMode {
    if (lifecycle.mode === 'spawned') lifecycle.child.kill('SIGTERM');
    this.lifecycle = { mode: 'offline', diagnostic: errorText(error) };
    if (this.options.required) throw error;
    return 'offline';
  }

  private async establishLifecycle(url: string): Promise<NatsLifecycle> {
    try {
      return await establishNats({
        url,
        enabled: true,
        allowSpawn: this.options.allowSpawn ?? false,
        serverCommand: this.options.serverCommand,
        probe: this.options.probe,
        spawn: this.options.spawn,
      });
    } catch (error) {
      return { mode: 'offline', diagnostic: errorText(error) };
    }
  }

  private reconnectOptions(): {
    maxReconnectAttempts: number;
    reconnectTimeWait: number;
  } {
    const configuredAttempts = this.options.maxReconnectAttempts;
    const configuredDelay = this.options.reconnectDelayMs;
    return {
      maxReconnectAttempts:
        typeof configuredAttempts === 'number' &&
        Number.isInteger(configuredAttempts) &&
        configuredAttempts >= 0
          ? configuredAttempts
          : DEFAULT_RECONNECT_ATTEMPTS,
      reconnectTimeWait:
        typeof configuredDelay === 'number' &&
        Number.isInteger(configuredDelay) &&
        configuredDelay >= 0
          ? configuredDelay
          : DEFAULT_RECONNECT_DELAY_MS,
    };
  }

  private async connectAndSubscribe(url: string): Promise<void> {
    this.connection = await this.connectClient({
      servers: url,
      ...(this.options.credentials === undefined ? {} : { token: this.options.credentials }),
      ...this.reconnectOptions(),
    });
    try {
      this.subscription = await this.options.bus.subscribe(
        {},
        {
          onEvent: event => {
            void this.publish(event);
          },
          onClose: () => {
            this.lifecycle = {
              mode: 'offline',
              diagnostic: 'local event bus subscription closed',
            };
          },
        }
      );
    } catch (error) {
      await this.discardConnection();
      throw error;
    }
  }

  private async discardConnection(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    if (connection === undefined) return;
    try {
      await connection.drain();
    } catch {
      // Preserve the subscription failure; cleanup is best effort.
    }
  }

  private publish(event: BusEnvelope): void {
    if (this.connection === undefined || this.closed) return;
    try {
      const subject = eventSubject({
        rig: this.options.rig,
        plane: this.options.plane ?? 'comms',
        topic: event.topic,
        kind: event.kind,
        ...(event.to === undefined ? {} : { to: event.to }),
      });
      this.connection.publish(subject, new TextEncoder().encode(JSON.stringify(event)));
    } catch {
      // Local publication is the source of record; NATS fan-out is optional.
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.subscription?.close();
    this.subscription = undefined;
    if (this.connection !== undefined) {
      try {
        await this.connection.drain();
      } finally {
        this.connection = undefined;
      }
    }
    if (this.lifecycle?.mode === 'spawned') {
      this.lifecycle.child.kill('SIGTERM');
    }
  }
}
