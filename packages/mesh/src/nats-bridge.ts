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

export interface NatsLifecycle {
  mode: NatsOwnerMode;
  child?: ChildProcess;
  diagnostic?: string;
}

const DEFAULT_URL = 'nats://127.0.0.1:4222';
const DEFAULT_RECONNECT_DELAY_MS = 250;
const DEFAULT_RECONNECT_ATTEMPTS = 8;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'NATS bridge unavailable';
}

function endpoint(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  if (parsed.protocol !== 'nats:') {
    throw new Error('NATS bridge requires a nats:// URL');
  }
  return { host: parsed.hostname, port: Number(parsed.port || 4222) };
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
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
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
  const command = options.serverCommand ?? 'nats-server';
  const start = options.spawn ?? spawn;
  const child = start(
    command,
    ['-a', endpoint(options.url).host, '-p', String(endpoint(options.url).port)],
    {
      stdio: 'ignore',
    }
  );
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await probe(options.url)) {
      return { mode: 'spawned', child };
    }
    await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
  }
  child.kill('SIGTERM');
  return { mode: 'offline', diagnostic: 'nats-server did not become ready' };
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

  async start(): Promise<NatsOwnerMode> {
    if (this.closed) throw new Error('NATS bridge is closed');
    try {
      this.lifecycle = await establishNats({
        url: this.options.url || DEFAULT_URL,
        enabled: true,
        allowSpawn: this.options.allowSpawn ?? false,
        serverCommand: this.options.serverCommand,
        probe: this.options.probe,
        spawn: this.options.spawn,
      });
    } catch (error) {
      this.lifecycle = { mode: 'offline', diagnostic: errorText(error) };
    }
    if (this.lifecycle.mode === 'offline') {
      if (this.options.required) throw new Error(this.lifecycle.diagnostic);
      return 'offline';
    }
    try {
      this.connection = await this.connectClient({
        servers: this.options.url,
        ...(this.options.credentials === undefined ? {} : { token: this.options.credentials }),
        maxReconnectAttempts: this.options.maxReconnectAttempts ?? DEFAULT_RECONNECT_ATTEMPTS,
        reconnectTimeWait: this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS,
      });
      this.subscription = await this.options.bus.subscribe(
        {},
        { onEvent: event => void this.publish(event) }
      );
      return this.lifecycle.mode;
    } catch (error) {
      if (this.lifecycle?.mode === 'spawned') {
        this.lifecycle.child?.kill('SIGTERM');
      }
      this.lifecycle = { mode: 'offline', diagnostic: errorText(error) };
      if (this.options.required) throw error;
      return 'offline';
    }
  }

  private async publish(event: BusEnvelope): Promise<void> {
    if (this.connection === undefined || this.closed) return;
    try {
      const subject = eventSubject({
        rig: this.options.rig,
        plane: this.options.plane ?? 'comms',
        topic: event.topic,
        kind: event.kind,
      });
      this.connection.publish(subject, new TextEncoder().encode(JSON.stringify(event)));
    } catch {
      // Local publication is the source of record; NATS fan-out is optional.
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.subscription?.close();
    if (this.connection !== undefined) {
      await this.connection.drain();
      this.connection = undefined;
    }
    if (this.lifecycle?.mode === 'spawned') {
      this.lifecycle.child?.kill('SIGTERM');
    }
  }
}
