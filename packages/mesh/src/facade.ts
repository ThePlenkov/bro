import type { BusEnvelope } from '@broject/core';
import type { MeshEnvelope } from './envelope.ts';
import { eventSubject, meshInboxSubject, meshReplySubject } from './subject.ts';

export type PublishStatus = 'published' | 'offline' | 'rejected';

export interface PublishResult {
  status: PublishStatus;
  published: boolean;
  subject?: string;
  reason?: string;
}

export interface TransportFacade {
  publishEvent(event: BusEnvelope): Promise<PublishResult>;
  sendMesh(envelope: MeshEnvelope): Promise<PublishResult>;
  close(): Promise<void>;
}

export interface FakeTransportRecord {
  subject: string;
  payload: BusEnvelope | MeshEnvelope;
}

export interface FakeTransportOptions {
  rig: string;
  plane?: string;
  online?: boolean;
}

export class FakeTransport implements TransportFacade {
  readonly records: FakeTransportRecord[] = [];
  private readonly rig: string;
  private readonly plane: string;
  private online: boolean;

  constructor(options: FakeTransportOptions) {
    this.rig = options.rig;
    this.plane = options.plane ?? 'comms';
    this.online = options.online ?? true;
  }

  setOnline(online: boolean): void {
    this.online = online;
  }

  async publishEvent(event: BusEnvelope): Promise<PublishResult> {
    if (!this.online) {
      return { status: 'offline', published: false, reason: 'transport offline' };
    }
    try {
      const subject = eventSubject({
        rig: this.rig,
        plane: this.plane,
        topic: event.topic,
        kind: event.kind,
        to: event.to,
      });
      this.records.push({ subject, payload: snapshot(event) });
      return { status: 'published', published: true, subject };
    } catch (error) {
      return { status: 'rejected', published: false, reason: errorMessage(error) };
    }
  }

  async sendMesh(envelope: MeshEnvelope): Promise<PublishResult> {
    if (!this.online) {
      return { status: 'offline', published: false, reason: 'transport offline' };
    }
    try {
      const subject =
        envelope.kind === 'request'
          ? meshInboxSubject({ recipient: envelope.to })
          : meshReplySubject({ recipient: envelope.from });
      this.records.push({ subject, payload: snapshot(envelope) });
      return { status: 'published', published: true, subject };
    } catch (error) {
      return { status: 'rejected', published: false, reason: errorMessage(error) };
    }
  }

  async close(): Promise<void> {
    this.online = false;
  }
}

function snapshot<T>(value: T): T {
  return structuredClone(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'invalid transport payload';
}
