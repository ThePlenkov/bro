import { z } from 'zod';
import { formatRigUri, parseRigUri, type RigRef } from './identity.ts';

const TOKEN = z
  .string()
  .min(1)
  .refine(
    value =>
      value === value.toLowerCase() &&
      !value
        .split('')
        .some(character => ['.', '*', '>'].includes(character) || character.trim() === ''),
    'subject components must be non-empty lowercase NATS tokens'
  );

const RIG_TOKEN = z
  .string()
  .min(1)
  .refine(value => {
    const separator = value.indexOf('~');
    const parts = separator === -1 ? [] : [value.slice(0, separator), value.slice(separator + 1)];
    return (
      parts.length === 2 &&
      parts.every(part => TOKEN.safeParse(part).success) &&
      !parts.some(part => part.split('%2e').join('').includes('%'))
    );
  }, 'invalid rig subject token');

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
  if (rig === null || formatRigUri(rig) !== rigUri) {
    throw new Error(`invalid rig recipient: ${rigUri}`);
  }
  return `${encodeRigPart(rig.org)}~${encodeRigPart(rig.repo)}`;
}

export function rigFromSubjectToken(token: string): string {
  RIG_TOKEN.parse(token);
  const separator = token.indexOf('~');
  const decoded = {
    org: decodeRigPart(token.slice(0, separator)),
    repo: decodeRigPart(token.slice(separator + 1)),
  };
  const uri = `mesh://${decoded.org}/${decoded.repo}`;
  const rig = parseRigUri(uri);
  if (rig === null || formatRigUri(rig) !== uri) {
    throw new Error(`invalid rig subject token: ${token}`);
  }
  return uri;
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
  const grammar = parts[0];
  const parser = SUBJECT_PARSERS.get(grammar ?? '');
  if (parser === undefined) {
    throw new Error(`invalid subject: ${subject}`);
  }
  return parser(parts, subject);
}

export interface EventSubjectParts {
  rig: string;
  plane: string;
  topic: string;
  kind: string;
  to?: string;
}

export function eventSubject(parts: EventSubjectParts): string {
  const topic = eventPart(parts.topic);
  const kind = eventPart(parts.kind);
  const event = `${topic}%3a${kind}`;
  const base = commsSubject({
    rig: parts.rig,
    plane: parts.plane,
    event,
  });
  return parts.to === undefined ? base : `${base}.${TOKEN.parse(parts.to)}`;
}

export function parseRigSubjectToken(token: string): RigRef {
  const uri = rigFromSubjectToken(token);
  const rig = parseRigUri(uri);
  if (rig === null) {
    throw new Error(`invalid rig subject token: ${token}`);
  }
  return rig;
}

function encodeRigPart(part: string): string {
  return part.split('.').join('%2e');
}

function decodeRigPart(part: string): string {
  return part.split('%2e').join('.');
}

function eventPart(value: string): string {
  const parsed = TOKEN.parse(value);
  if (parsed.includes(':')) {
    throw new Error('event components must not contain colon');
  }
  if (parsed.includes('%')) {
    throw new Error('event components must not contain percent encoding');
  }
  return parsed;
}

type SubjectParser = (parts: string[], subject: string) => Subject;

const SUBJECT_PARSERS = new Map<string, SubjectParser>([
  ['bro', parseCommsSubject],
  ['mesh', parseMeshSubject],
]);

function parseCommsSubject(parts: string[], subject: string): CommsSubject {
  if (parts.length !== 4 && parts.length !== 5) {
    throw new Error(`invalid subject: ${subject}`);
  }
  const [, rig, plane, event, to] = parts;
  RIG_TOKEN.parse(rig);
  TOKEN.parse(plane);
  TOKEN.parse(event);
  const [topic, kind] = event.split('%3a');
  if (topic === undefined || kind === undefined || event !== `${topic}%3a${kind}`) {
    throw new Error(`invalid event subject: ${subject}`);
  }
  eventPart(topic);
  eventPart(kind);
  return {
    grammar: 'comms',
    rig: rigFromSubjectToken(rig),
    plane,
    event: `${topic}:${kind}`,
    ...(to === undefined ? {} : { to: TOKEN.parse(to) }),
  };
}

function parseMeshSubject(parts: string[], subject: string): MeshSubject {
  if (parts.length !== 3) {
    throw new Error(`invalid subject: ${subject}`);
  }
  const [, rig, kind] = parts;
  RIG_TOKEN.parse(rig);
  if (kind !== 'inbox' && kind !== 'reply') {
    throw new Error(`invalid mesh subject kind: ${kind ?? ''}`);
  }
  return { grammar: 'mesh', rig: rigFromSubjectToken(rig), kind };
}
