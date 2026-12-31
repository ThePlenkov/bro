/**
 * hook-catalog — BRO-67 event catalog v1. The catalog is core law: slot
 * ids, phase sets, depth caps, attention classes, and payload contracts are
 * owned here rather than by plugins or operator config. The concrete
 * per-handler timeout is the bootstrap-core v1 deployment constant; all
 * other catalog fields come directly from the spec table.
 */
import { comparePathBytes } from './tree-manifest.ts';
import type { HookCatalogEntry } from './hook-dispatch.ts';
import type { JsonValue } from './hook-event.ts';
import type { EventSlotContract, SlotMode } from './slot-contract.ts';

export const CORE_HOOK_EVENT_TIMEOUT_MS = 100;
export const CORE_HOOK_EVENT_SEMVER = '1.0.0';

type HookPhaseName = 'validate' | 'transform' | 'observe';
type AttentionName = 'blocking' | 'advisory';

type LeafKind =
  | 'string'
  | 'integer'
  | 'nonNegativeNumber'
  | 'stringArray'
  | 'absolutePath'
  | 'qualifiedId'
  | 'extensions';

type Schema =
  | { kind: LeafKind }
  | { kind: 'enum'; values: readonly string[] }
  | {
      kind: 'object';
      required: Record<string, Schema>;
      optional?: Record<string, Schema>;
    };

const STRING: Schema = { kind: 'string' };
const INTEGER: Schema = { kind: 'integer' };
const NON_NEGATIVE_NUMBER: Schema = { kind: 'nonNegativeNumber' };
const STRING_ARRAY: Schema = { kind: 'stringArray' };
const ABSOLUTE_PATH: Schema = { kind: 'absolutePath' };
const QUALIFIED_ID: Schema = { kind: 'qualifiedId' };
const EXTENSIONS: Schema = { kind: 'extensions' };

function objectSchema(required: Record<string, Schema>, optional?: Record<string, Schema>): Schema {
  return {
    kind: 'object',
    required,
    ...(optional === undefined ? {} : { optional }),
  };
}

const SESSION_IDENTITY = objectSchema({
  id: STRING,
  host: QUALIFIED_ID,
});

const COMMAND_IDENTITY = objectSchema({
  id: STRING,
  name: STRING,
  argv: STRING_ARRAY,
  cwd: ABSOLUTE_PATH,
});

const GATE_IDENTITY = objectSchema(
  {
    id: STRING,
    kind: STRING,
    action: STRING,
  },
  { target: STRING }
);

const SESSION_START_SCHEMA = objectSchema(
  {
    session: SESSION_IDENTITY,
    invocation: objectSchema(
      {
        argv: STRING_ARRAY,
        cwd: ABSOLUTE_PATH,
      },
      { repoPath: ABSOLUTE_PATH }
    ),
  },
  { extensions: EXTENSIONS }
);

const SESSION_END_SCHEMA = objectSchema(
  {
    session: objectSchema({ id: STRING }),
    reason: { kind: 'enum', values: ['completed', 'failed', 'aborted'] },
  },
  { exitCode: INTEGER, extensions: EXTENSIONS }
);

const COMMAND_PRE_SCHEMA = objectSchema(
  { command: COMMAND_IDENTITY },
  { sessionId: STRING, extensions: EXTENSIONS }
);

const COMMAND_POST_SCHEMA = objectSchema(
  {
    command: COMMAND_IDENTITY,
    result: objectSchema({
      exitCode: INTEGER,
      durationMs: NON_NEGATIVE_NUMBER,
    }),
  },
  {
    sessionId: STRING,
    error: objectSchema({ code: STRING, message: STRING }),
    extensions: EXTENSIONS,
  }
);

const GATE_PRE_SCHEMA = objectSchema(
  { gate: GATE_IDENTITY },
  { sessionId: STRING, extensions: EXTENSIONS }
);

const GATE_POST_SCHEMA = objectSchema(
  {
    gate: GATE_IDENTITY,
    result: objectSchema({
      decision: { kind: 'enum', values: ['pass', 'fail', 'blocked'] },
      reasons: STRING_ARRAY,
    }),
    durationMs: NON_NEGATIVE_NUMBER,
  },
  { sessionId: STRING, extensions: EXTENSIONS }
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asciiLetter(value: string): boolean {
  return (value >= 'a' && value <= 'z') || (value >= 'A' && value <= 'Z');
}

function rootedAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\');
}

function windowsAbsolutePath(value: string): boolean {
  if (value.length < 3) return false;
  const drive = value[0];
  const separator = value[2];
  return asciiLetter(drive) && value[1] === ':' && (separator === '/' || separator === '\\');
}

function absolutePath(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false;
  return rootedAbsolutePath(value) || windowsAbsolutePath(value);
}

function qualifiedId(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith('@')) return false;
  const slash = value.indexOf('/');
  return slash > 1 && slash < value.length - 1 && value.indexOf('/', slash + 1) < 0;
}

function extensionsObject(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).every(qualifiedId);
}

const LEAF_VALIDATORS: ReadonlyMap<LeafKind, (value: unknown) => boolean> = new Map([
  ['string', value => typeof value === 'string'],
  ['integer', value => Number.isInteger(value)],
  ['nonNegativeNumber', value => typeof value === 'number' && Number.isFinite(value) && value >= 0],
  ['stringArray', value => Array.isArray(value) && value.every(item => typeof item === 'string')],
  ['absolutePath', absolutePath],
  ['qualifiedId', qualifiedId],
  ['extensions', extensionsObject],
]);

interface ValidationFrame {
  readonly schema: Schema;
  readonly value: unknown;
  readonly path: readonly string[];
  readonly issues: string[];
}

type ObjectSchema = Extract<Schema, { kind: 'object' }>;
type EnumSchema = Extract<Schema, { kind: 'enum' }>;
type LeafSchema = Extract<Schema, { kind: LeafKind }>;

interface ObjectValidationFrame {
  readonly schema: ObjectSchema;
  readonly value: Record<string, unknown>;
  readonly path: readonly string[];
  readonly issues: string[];
}

interface ObjectChild {
  readonly key: string;
  readonly schema: Schema;
  readonly required: boolean;
}

const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function displayKey(key: string): string {
  return IDENTIFIER_KEY.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function displayPath(path: readonly string[]): string {
  return `payload${path.map(displayKey).join('')}`;
}

function pushFrameIssue(frame: ValidationFrame, message: string): void {
  frame.issues.push(`${displayPath(frame.path)} ${message}`);
}

function sortedEntries<T>(record: Record<string, T>): [string, T][] {
  return Object.entries(record).sort(([left], [right]) => comparePathBytes(left, right));
}

function childEntries(schema: ObjectSchema): ObjectChild[] {
  const required = sortedEntries(schema.required).map(([key, child]) => ({
    key,
    schema: child,
    required: true,
  }));
  const optional = sortedEntries(schema.optional ?? {}).map(([key, child]) => ({
    key,
    schema: child,
    required: false,
  }));
  return [...required, ...optional];
}

function unknownKeyIssues(frame: ObjectValidationFrame): string[] {
  const allowed = new Set(childEntries(frame.schema).map(child => child.key));
  return Object.keys(frame.value)
    .filter(key => !allowed.has(key))
    .sort(comparePathBytes)
    .map(key => `${displayPath([...frame.path, key])} is not in the payload contract`);
}

function validateObjectChild(frame: ObjectValidationFrame, child: ObjectChild): void {
  const descriptor = Object.getOwnPropertyDescriptor(frame.value, child.key);
  if (descriptor !== undefined && 'value' in descriptor) {
    validateSchemaValue({
      schema: child.schema,
      value: descriptor.value,
      path: [...frame.path, child.key],
      issues: frame.issues,
    });
    return;
  }
  if (descriptor !== undefined) {
    frame.issues.push(`${displayPath([...frame.path, child.key])} must be a JSON data property`);
    return;
  }
  if (child.required) {
    frame.issues.push(`${displayPath([...frame.path, child.key])} is required`);
  }
}

function validateObjectShape(frame: ObjectValidationFrame): void {
  frame.issues.push(...unknownKeyIssues(frame));
  for (const child of childEntries(frame.schema)) {
    validateObjectChild(frame, child);
  }
}

const LEAF_MESSAGES: ReadonlyMap<LeafKind, string> = new Map([
  ['string', 'must be a string'],
  ['integer', 'must be an integer'],
  ['nonNegativeNumber', 'must be a non-negative number'],
  ['stringArray', 'must be a string array'],
  ['absolutePath', 'must be an absolute path'],
  ['qualifiedId', 'must be a fully qualified id'],
  ['extensions', 'must be an object keyed by fully qualified plugin ids'],
]);

function leafMessage(kind: LeafKind): string {
  return LEAF_MESSAGES.get(kind) ?? 'must satisfy the payload contract';
}

function validateObjectBranch(frame: ValidationFrame, schema: ObjectSchema): void {
  if (!isRecord(frame.value)) {
    pushFrameIssue(frame, 'must be an object');
    return;
  }
  validateObjectShape({
    schema,
    value: frame.value,
    path: frame.path,
    issues: frame.issues,
  });
}

function validateEnumBranch(frame: ValidationFrame, schema: EnumSchema): void {
  if (typeof frame.value !== 'string' || !schema.values.includes(frame.value)) {
    pushFrameIssue(frame, `must be one of ${schema.values.join(' | ')}`);
  }
}

function validateLeafBranch(frame: ValidationFrame, schema: LeafSchema): void {
  const leafValidator = LEAF_VALIDATORS.get(schema.kind);
  if (leafValidator === undefined || !leafValidator(frame.value)) {
    pushFrameIssue(frame, leafMessage(schema.kind));
  }
}

function validateSchemaValue(frame: ValidationFrame): void {
  const schema = frame.schema;
  if (schema.kind === 'object') {
    validateObjectBranch(frame, schema);
    return;
  }
  if (schema.kind === 'enum') {
    validateEnumBranch(frame, schema);
    return;
  }
  validateLeafBranch(frame, schema);
}

function payloadValidator(schema: Schema): (payload: JsonValue) => string[] {
  return payload => {
    const issues: string[] = [];
    validateSchemaValue({ schema, value: payload, path: [], issues });
    return issues;
  };
}

export interface CoreHookCatalogEntry extends HookCatalogEntry {
  validatePayload: (payload: JsonValue) => string[];
}

export interface CoreHookEventDefinition {
  id: string;
  phases: readonly HookPhaseName[];
  attention: AttentionName;
  contract: EventSlotContract;
  validatePayload: (payload: JsonValue) => string[];
}

interface CatalogRow {
  id: string;
  phases: readonly HookPhaseName[];
  attention: AttentionName;
  schema: Schema;
}

const CATALOG_ROWS: readonly CatalogRow[] = [
  {
    id: '@broject/event.session.start',
    phases: ['validate', 'transform', 'observe'],
    attention: 'blocking',
    schema: SESSION_START_SCHEMA,
  },
  {
    id: '@broject/event.session.end',
    phases: ['observe'],
    attention: 'advisory',
    schema: SESSION_END_SCHEMA,
  },
  {
    id: '@broject/event.command.pre',
    phases: ['validate', 'transform', 'observe'],
    attention: 'blocking',
    schema: COMMAND_PRE_SCHEMA,
  },
  {
    id: '@broject/event.command.post',
    phases: ['transform', 'observe'],
    attention: 'advisory',
    schema: COMMAND_POST_SCHEMA,
  },
  {
    id: '@broject/event.gate.pre',
    phases: ['validate', 'transform', 'observe'],
    attention: 'blocking',
    schema: GATE_PRE_SCHEMA,
  },
  {
    id: '@broject/event.gate.post',
    phases: ['observe'],
    attention: 'advisory',
    schema: GATE_POST_SCHEMA,
  },
];

function catalogContract(row: CatalogRow): EventSlotContract {
  const supportedModes = Object.freeze(['multi']) as unknown as SlotMode[];
  const phases = Object.freeze([...row.phases]) as unknown as EventSlotContract['phases'];
  return Object.freeze({
    shape: 'event',
    id: row.id,
    semver: CORE_HOOK_EVENT_SEMVER,
    supportedModes,
    phases,
    maxReentrancyDepth: 0,
    timeoutMs: CORE_HOOK_EVENT_TIMEOUT_MS,
  });
}

function defineCatalogRow(row: CatalogRow): CoreHookEventDefinition {
  return Object.freeze({
    id: row.id,
    phases: Object.freeze([...row.phases]),
    attention: row.attention,
    contract: catalogContract(row),
    validatePayload: payloadValidator(row.schema),
  });
}

/** The six v1 core lifecycle events in spec-table order. */
export const CORE_HOOK_EVENTS: readonly CoreHookEventDefinition[] = Object.freeze(
  CATALOG_ROWS.map(defineCatalogRow)
);

export const CORE_HOOK_EVENT_IDS: readonly string[] = Object.freeze(
  CORE_HOOK_EVENTS.map(entry => entry.id)
);

function immutableMap<K, V>(entries: readonly (readonly [K, V])[]): ReadonlyMap<K, V> {
  const backing = new Map(entries);
  let view: ReadonlyMap<K, V>;
  view = Object.freeze({
    size: backing.size,
    get: (key: K) => backing.get(key),
    has: (key: K) => backing.has(key),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    forEach: (
      callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
      thisArg?: unknown
    ) => {
      backing.forEach((value, key) => callbackfn.call(thisArg, value, key, view));
    },
    [Symbol.iterator]: () => backing[Symbol.iterator](),
  });
  return view;
}

/** Contracts for setup-time resolution and dispatcher construction. The
 *  registry is a read-only view at runtime as well as at the type level:
 *  catalog law cannot be rewritten by mutating the exported map. */
export const CORE_HOOK_EVENT_CONTRACTS: ReadonlyMap<string, EventSlotContract> = immutableMap(
  CORE_HOOK_EVENTS.map(entry => [entry.id, entry.contract] as const)
);

/** Payload validators plus catalog-law attention classification. */
export const CORE_HOOK_EVENT_CATALOG: ReadonlyMap<string, CoreHookCatalogEntry> = immutableMap(
  CORE_HOOK_EVENTS.map(
    entry =>
      [
        entry.id,
        Object.freeze({ attention: entry.attention, validatePayload: entry.validatePayload }),
      ] as const
  )
);
