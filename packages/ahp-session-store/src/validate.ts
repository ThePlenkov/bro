import { AHP_DOCUMENT_VERSION, type AhpChatDocument } from '@broject/session-store';
import { SessionStoreDocumentError } from './errors.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]';

interface ValidationInput {
  value: unknown;
  path: string;
}

interface TurnValidationInput extends ValidationInput {
  active: boolean;
}

const failDoc = (message: string): never => {
  throw new SessionStoreDocumentError(message);
};

function requireString(input: ValidationInput): string {
  if (typeof input.value !== 'string') return failDoc(`${input.path} must be a non-empty string`);
  if (input.value === '') return failDoc(`${input.path} must be a non-empty string`);
  return input.value;
}

function requireRecord(input: ValidationInput): Record<string, unknown> {
  if (isRecord(input.value)) return input.value;
  return failDoc(`${input.path} must be an object`);
}

function requireArray(input: ValidationInput): unknown[] {
  if (Array.isArray(input.value)) return input.value;
  return failDoc(`${input.path} must be an array`);
}

const PART_KINDS = new Set([
  'markdown',
  'contentRef',
  'toolCall',
  'reasoning',
  'systemNotification',
  'inputRequest',
  'error',
]);

function validatePartKind(part: Record<string, unknown>, path: string): void {
  const kind = part.kind;
  if (typeof kind !== 'string') failDoc(`${path}.kind is missing or unsupported`);
  if (!PART_KINDS.has(kind as string)) failDoc(`${path}.kind is missing or unsupported`);
}

const CONTENT_PART_KINDS = new Set(['markdown', 'reasoning']);

function validatePartContent(part: Record<string, unknown>, path: string): void {
  if (!CONTENT_PART_KINDS.has(String(part.kind))) return;
  if (typeof part.content !== 'string') failDoc(`${path}.content must be a string`);
}

function validateToolPart(part: Record<string, unknown>, path: string): void {
  if (part.kind !== 'toolCall') return;
  if (!isRecord(part.toolCall)) failDoc(`${path}.toolCall must be an object`);
}

function validatePart(input: ValidationInput): void {
  const part = requireRecord(input);
  validatePartKind(part, input.path);
  validatePartContent(part, input.path);
  validateToolPart(part, input.path);
}

function validateFinishedState(turn: Record<string, unknown>, path: string): void {
  if (['complete', 'cancelled', 'error'].includes(String(turn.state))) return;
  failDoc(`${path}.state must be complete, cancelled, or error`);
}

function validateTurn(input: TurnValidationInput): void {
  const turn = requireRecord(input);
  requireString({ value: turn.id, path: `${input.path}.id` });
  const message = requireRecord({ value: turn.message, path: `${input.path}.message` });
  if (typeof message.text !== 'string') failDoc(`${input.path}.message.text must be a string`);
  const parts = requireArray({ value: turn.responseParts, path: `${input.path}.responseParts` });
  parts.forEach((part, index) => {
    validatePart({ value: part, path: `${input.path}.responseParts[${index}]` });
  });
  if (!input.active) validateFinishedState(turn, input.path);
}

function validateTurns(chat: Record<string, unknown>): void {
  const turns = requireArray({ value: chat.turns, path: 'chatState.turns' });
  turns.forEach((turn, index) => {
    validateTurn({ value: turn, path: `chatState.turns[${index}]`, active: false });
  });
  if (chat.activeTurn !== undefined) {
    validateTurn({ value: chat.activeTurn, path: 'chatState.activeTurn', active: true });
  }
}

function validateChatState(chat: Record<string, unknown>): void {
  requireString({ value: chat.resource, path: 'chatState.resource' });
  requireString({ value: chat.title, path: 'chatState.title' });
  requireString({ value: chat.modifiedAt, path: 'chatState.modifiedAt' });
  if (typeof chat.status !== 'number') failDoc('chatState.status must be the numeric bitset');
  validateTurns(chat);
}

/** Validate the versioned envelope and the load-bearing chat-state shape.
 *  TypeScript types pin the producer at compile time; this validator is the
 *  untrusted-input boundary for JSON read back from disk. */
export function parseAhpDocument(value: unknown): AhpChatDocument {
  const envelope = requireRecord({ value, path: 'AHP document' });
  if (envelope.ahpVersion !== AHP_DOCUMENT_VERSION) {
    failDoc(`unsupported ahpVersion ${JSON.stringify(envelope.ahpVersion)}`);
  }
  validateChatState(requireRecord({ value: envelope.chatState, path: 'chatState' }));
  return value as AhpChatDocument;
}
