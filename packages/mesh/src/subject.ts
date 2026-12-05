import { z } from 'zod';
import { formatRigUri, parseRigUri, type RigRef } from './identity.ts';

const TOKEN = z
  .string()
  .min(1)
  .refine(value => {
    for (const character of value) {
      const code = character.codePointAt(0) ?? 0;
      const whitespace =
        code === 9 || code === 10 || code === 11 || code === 12 || code === 13 || code === 32;
      if (character === '.' || character === '*' || character === '>' || whitespace) {
        return false;
      }
    }
    return true;
  }, 'subject components must be non-empty NATS tokens');

const RIG_TOKEN = z
  .string()
  .min(1)
  .refine(value => {
    const separator = value.indexOf('~');
    return (
      separator > 0 &&
      separator === value.lastIndexOf('~') &&
      separator < value.length - 1 &&
      TOKEN.safeParse(value.slice(0, separator)).success &&
      TOKEN.safeParse(value.slice(separator + 1)).success
    );
  }, 'invalid rig subject token');

const EVENT_COMPONENT = z
  .string()
  .min(1)
  .refine(value => !/[*> \t\n\v\f\r]/u.test(value), 'invalid event component');

export type CommsSubject = {
  grammar: 'comms';
  rig: string;
  plane: string;
  event: string;
  to?: string;
};

export type MeshSubject = {
  grammar: 'mesh';
  rig: string;
  kind: 'inbox' | 'reply';
};

export type Subject = CommsSubject | MeshSubject;

export interface CommsSubjectParts {
  rig: string;
  plane: string;
  event: string;
}

export interface MeshSubjectParts {
  recipient: string;
}

export function rigSubjectToken(rigUri: string): string {
  const rig = parseRigUri(rigUri);
  if (rig === null) {
    throw new Error(`invalid rig recipient: ${rigUri}`);
  }
  return `${subjectToken(rig.org)}~${subjectToken(rig.repo)}`;
}

export function rigFromSubjectToken(token: string): string {
  RIG_TOKEN.parse(token);
  const separator = token.indexOf('~');
  return formatRigUri({
    org: decodeSubjectToken(token.slice(0, separator)),
    repo: decodeSubjectToken(token.slice(separator + 1)),
  });
}

export function commsSubject(parts: CommsSubjectParts): string {
  const parsedPlane = TOKEN.parse(parts.plane);
  const parsedEvent = TOKEN.parse(parts.event);
  return `bro.${rigSubjectToken(parts.rig)}.${parsedPlane}.${parsedEvent}`;
}

export function meshInboxSubject(parts: MeshSubjectParts): string {
  return `mesh.${rigSubjectToken(parts.recipient)}.inbox`;
}

export function meshReplySubject(parts: MeshSubjectParts): string {
  return `mesh.${rigSubjectToken(parts.recipient)}.reply`;
}

export function parseSubject(subject: string): Subject {
  const parts = subject.split('.');
  if (parts[0] === 'bro' && (parts.length === 5 || parts.length === 6)) {
    const rig = parts[1];
    const marker = parts[2];
    const address = parts.length === 6 ? parts[3] : undefined;
    const topic = parts.length === 6 ? parts[4] : parts[3];
    const kind = parts.length === 6 ? parts[5] : parts[4];
    RIG_TOKEN.parse(rig);
    if (marker === 'evt') {
      if (address !== undefined) {
        throw new Error(`invalid broadcast subject: ${subject}`);
      }
      TOKEN.parse(topic);
      TOKEN.parse(kind);
      return {
        grammar: 'comms',
        rig: rigFromSubjectToken(rig),
        plane: 'comms',
        event: `${decodeSubjectToken(topic)}:${decodeSubjectToken(kind)}`,
      };
    }
    if (marker === 'to' && address !== undefined) {
      TOKEN.parse(address);
      TOKEN.parse(topic);
      TOKEN.parse(kind);
      return {
        grammar: 'comms',
        rig: rigFromSubjectToken(rig),
        plane: 'comms',
        to: decodeSubjectToken(address),
        event: `${decodeSubjectToken(topic)}:${decodeSubjectToken(kind)}`,
      };
    }
  }
  if (parts[0] === 'mesh' && parts.length === 3) {
    const [, rig, kind] = parts;
    RIG_TOKEN.parse(rig);
    if (kind !== 'inbox' && kind !== 'reply') {
      throw new Error(`invalid mesh subject kind: ${kind ?? ''}`);
    }
    return { grammar: 'mesh', rig: rigFromSubjectToken(rig), kind };
  }
  throw new Error(`invalid subject: ${subject}`);
}

export interface EventSubjectParts {
  rig: string;
  plane: string;
  topic: string;
  kind: string;
  to?: string;
}

export function eventSubject(parts: EventSubjectParts): string {
  const topic = EVENT_COMPONENT.parse(parts.topic);
  const kind = EVENT_COMPONENT.parse(parts.kind);
  const prefix = `bro.${rigSubjectToken(parts.rig)}`;
  const address = parts.to === undefined ? 'evt' : `to.${subjectToken(parts.to)}`;
  return `${prefix}.${address}.${subjectToken(topic)}.${subjectToken(kind)}`;
}

function subjectToken(value: string): string {
  return encodeURIComponent(value).replaceAll('.', '%2E');
}

function decodeSubjectToken(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`invalid encoded subject token: ${value}`);
  }
}

export function parseRigSubjectToken(token: string): RigRef {
  const uri = rigFromSubjectToken(token);
  const rig = parseRigUri(uri);
  if (rig === null) {
    throw new Error(`invalid rig subject token: ${token}`);
  }
  return rig;
}
