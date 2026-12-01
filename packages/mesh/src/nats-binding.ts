import type { MeshEnvelope } from './envelope.ts';
import { toEnvelope, validateEnvelope } from './envelope.ts';
import type { PublishResult, TransportFacade } from './facade.ts';
import { meshInboxSubject, meshReplySubject, parseSubject } from './subject.ts';

interface JetStreamManager {
  streams: { add(config: { name: string; subjects: string[] }): Promise<unknown> };
  consumers: {
    add(
      stream: string,
      config: { durable_name: string; ack_policy: 'explicit'; filter_subject: string }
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
    await addStream(manager, this.streamName(), [this.inboxSubject, this.replySubject]);
    await manager.consumers.add(this.streamName(), {
      durable_name: this.consumerName(),
      ack_policy: 'explicit',
      filter_subject: this.inboxSubject,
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
      // Slice 4 is deliberately live core NATS.  JetStream provisioning and
      // replay belong to the later durable-binding slice; using it here made
      // the CLI binding look wired while no normal peer could receive it.
      this.options.connection.publish(subject, new TextEncoder().encode(JSON.stringify(envelope)));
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
        this.seen.delete(this.seenKey(message.subject, result.envelope.id));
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
    if (!isAcceptedEnvelope(envelope, this.options.peerRig, this.options.rig)) return null;
    const key = this.seenKey(subject, envelope.id);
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
    return `MESH_${subjectName(this.options.rig)}`;
  }

  private consumerName(): string {
    return `MESH_${subjectName(this.options.rig)}_${subjectName(this.options.peerRig)}`;
  }

  private seenKey(subject: string, id: string): string {
    return JSON.stringify([subject, id]);
  }
}

async function addStream(
  manager: JetStreamManager,
  name: string,
  subjects: string[]
): Promise<void> {
  try {
    await manager.streams.add({ name, subjects });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
}

function subjectName(rig: string): string {
  let result = '';
  for (const character of rig.slice('mesh://'.length)) {
    const code = character.codePointAt(0) ?? 0;
    const safe = (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
    result += safe ? character : `X${code.toString(16).toUpperCase()}X`;
  }
  return result;
}

function isAcceptedEnvelope(
  envelope: MeshEnvelope | null,
  peerRig: string,
  rig: string
): envelope is MeshEnvelope {
  return envelope !== null && envelope.from === peerRig && envelope.to === rig;
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && /already exists|stream name already in use/u.test(error.message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'NATS mesh binding unavailable';
}
