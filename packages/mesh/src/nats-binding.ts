import type { MeshEnvelope } from './envelope.ts';
import { toEnvelope, validateEnvelope } from './envelope.ts';
import type { PublishResult, TransportFacade } from './facade.ts';
import { meshInboxSubject, meshReplySubject, parseSubject } from './subject.ts';

interface JetStreamManager {
  streams: {
    add(config: {
      name: string;
      subjects: string[];
      retention?: 'limits' | 'interest' | 'workqueue';
      max_age?: number;
      max_msgs?: number;
      discard?: 'old' | 'new';
    }): Promise<unknown>;
  };
  consumers: {
    add(
      stream: string,
      config: {
        durable_name: string;
        ack_policy: 'explicit';
        filter_subjects: string[];
        ack_wait?: number;
        max_deliver?: number;
        deliver_group?: string;
        deliver_policy?: 'all' | 'new';
      }
    ): Promise<unknown>;
    get(stream: string, durable: string): Promise<JetStreamConsumer>;
  };
}

interface JetStreamConsumer {
  consume(): Promise<AsyncIterable<JetStreamMessage>>;
}

interface JetStreamMessage {
  data: Uint8Array;
  subject: string;
  ack(): void;
}

export interface NatsMeshConnection {
  publish(subject: string, data: Uint8Array): void;
  drain(): Promise<void>;
  jetstreamManager(): JetStreamManager | Promise<JetStreamManager>;
  jetstream(): {
    publish(subject: string, data: Uint8Array): Promise<unknown>;
    consumers: { get(stream: string, durable: string): Promise<JetStreamConsumer> };
  };
  /** Core-NATS subscriptions are the slice-4 live path. */
  subscribe?(subject: string): {
    unsubscribe(): void;
    [Symbol.asyncIterator](): AsyncIterator<{ subject: string; data: Uint8Array }>;
  };
}

export interface NatsMeshBindingOptions {
  /** This rig's canonical identity. */
  rig: string;
  /** The authenticated peer represented by this binding. */
  peerRig: string;
  url: string;
  credentialsRef?: string;
  connection: NatsMeshConnection;
  /** Resolve the configured credential reference immediately before connect. */
  credentials?: string;
  /** JetStream is opt-in; core NATS remains the default live mode. */
  jetStream?: boolean;
  retention?: { maxAgeMs?: number; maxMessages?: number };
  /** A queue group load-balances work between workers on one rig. */
  queueGroup?: string;
  /** `all` replays retained messages; `new` only receives future messages. */
  replay?: 'all' | 'new';
  ackWaitMs?: number;
  maxDeliver?: number;
}

export interface ReceivedMesh {
  envelope: MeshEnvelope;
  duplicate: boolean;
}

/**
 * JetStream-backed mesh/1 binding. NATS metadata stays outside the envelope:
 * the subject and authenticated binding provide provenance, while the JSON
 * body remains the vendor-neutral mesh/1 record.
 */
export class NatsMeshBinding implements TransportFacade {
  private readonly seen = new Map<string, MeshEnvelope>();
  private readonly maxSeen = 10_000;
  private closed = false;

  constructor(private readonly options: NatsMeshBindingOptions) {}

  get inboxSubject(): string {
    return meshInboxSubject({ recipient: this.options.rig });
  }

  get replySubject(): string {
    return meshReplySubject({ recipient: this.options.rig });
  }

  async prepare(): Promise<void> {
    const manager = await this.options.connection.jetstreamManager();
    await addStream({
      manager,
      name: this.streamName(),
      subjects: [this.inboxSubject, this.replySubject],
      retention: 'limits',
      discard: 'old',
      ...(this.options.retention?.maxAgeMs === undefined
        ? {}
        : { max_age: this.options.retention.maxAgeMs * 1_000_000 }),
      ...(this.options.retention?.maxMessages === undefined
        ? {}
        : { max_msgs: this.options.retention.maxMessages }),
    });
    await manager.consumers.add(this.streamName(), {
      durable_name: this.consumerName(),
      ack_policy: 'explicit',
      filter_subjects: [this.inboxSubject, this.replySubject],
      ...(this.options.ackWaitMs === undefined
        ? {}
        : { ack_wait: this.options.ackWaitMs * 1_000_000 }),
      ...(this.options.maxDeliver === undefined ? {} : { max_deliver: this.options.maxDeliver }),
      ...(this.options.queueGroup === undefined ? {} : { deliver_group: this.options.queueGroup }),
      ...(this.options.replay === undefined ? {} : { deliver_policy: this.options.replay }),
    });
  }

  async publishEvent(): Promise<PublishResult> {
    return {
      status: 'rejected',
      published: false,
      reason: 'NATS mesh binding carries mesh envelopes only',
    };
  }

  async sendMesh(envelope: MeshEnvelope): Promise<PublishResult> {
    if (this.closed) return { status: 'offline', published: false, reason: 'transport closed' };
    const errors = validateEnvelope(envelope);
    if (errors.length > 0)
      return { status: 'rejected', published: false, reason: errors.join('; ') };
    if (envelope.from !== this.options.rig || envelope.to !== this.options.peerRig) {
      return {
        status: 'rejected',
        published: false,
        reason: 'envelope is outside this peer binding',
      };
    }
    try {
      const subject =
        envelope.kind === 'request'
          ? meshInboxSubject({ recipient: envelope.to })
          : meshReplySubject({ recipient: envelope.to });
      const data = new TextEncoder().encode(JSON.stringify(envelope));
      if (this.options.jetStream === true)
        await this.options.connection.jetstream().publish(subject, data);
      else this.options.connection.publish(subject, data);
      return { status: 'published', published: true, subject };
    } catch (error) {
      return { status: 'offline', published: false, reason: errorMessage(error) };
    }
  }

  /** Consume acknowledged offline messages after a rig rejoins the bus. */
  async consume(onEnvelope: (message: ReceivedMesh) => Promise<void> | void): Promise<void> {
    const consumer = await this.options.connection
      .jetstream()
      .consumers.get(this.streamName(), this.consumerName());
    const messages = await consumer.consume();
    for await (const message of messages) {
      const result = this.decode(message.subject, message.data);
      if (result === null) {
        message.ack();
        continue;
      }
      try {
        await onEnvelope(result);
        message.ack();
      } catch (error) {
        this.seen.delete(this.seenKey({ subject: message.subject, id: result.envelope.id }));
        throw error;
      }
    }
  }

  decode(subject: string, data: Uint8Array): ReceivedMesh | null {
    let parsed: ReturnType<typeof parseSubject>;
    try {
      parsed = parseSubject(subject);
    } catch {
      return null;
    }
    if (parsed.grammar !== 'mesh' || parsed.rig !== this.options.rig) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(data)) as unknown;
    } catch {
      return null;
    }
    const envelope = toEnvelope(raw);
    if (
      envelope === null ||
      !isAcceptedEnvelope({
        envelope,
        peerRig: this.options.peerRig,
        rig: this.options.rig,
      })
    )
      return null;
    const key = this.seenKey({ subject, id: envelope.id });
    const previous = this.seen.get(key);
    if (previous !== undefined) return { envelope: previous, duplicate: true };
    this.seen.set(key, envelope);
    while (this.seen.size > this.maxSeen) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return { envelope, duplicate: false };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.options.connection.drain();
  }

  private streamName(): string {
    return `MESH_${subjectName({ rig: this.options.rig })}`;
  }

  private consumerName(): string {
    return `MESH_${subjectName({ rig: this.options.rig })}_${subjectName({
      rig: this.options.peerRig,
    })}`;
  }

  private seenKey(options: { subject: string; id: string }): string {
    return JSON.stringify([options.subject, options.id]);
  }
}

async function addStream(options: {
  manager: JetStreamManager;
  name: string;
  subjects: string[];
  retention?: 'limits' | 'interest' | 'workqueue';
  max_age?: number;
  max_msgs?: number;
  discard?: 'old' | 'new';
}): Promise<void> {
  try {
    await options.manager.streams.add(options);
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}

function subjectName(options: { rig: string }): string {
  let result = '';
  for (const character of options.rig.slice('mesh://'.length)) {
    const code = character.codePointAt(0) ?? 0;
    const safe = (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
    result += safe ? character : `X${code.toString(16).toUpperCase()}X`;
  }
  return result;
}

function isAcceptedEnvelope(options: {
  envelope: MeshEnvelope | null;
  peerRig: string;
  rig: string;
}): boolean {
  return (
    options.envelope !== null &&
    options.envelope.from === options.peerRig &&
    options.envelope.to === options.rig
  );
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && /already exists|stream name already in use/u.test(error.message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'NATS mesh binding unavailable';
}
