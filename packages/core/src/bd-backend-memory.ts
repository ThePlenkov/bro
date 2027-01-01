/**
 * bd-backend-memory — BRO-71 memory write/query implementation. Small
 * sequence/key indexes live in namespaced bd kv rows, while record payloads
 * are operator-private sequence-addressed files so recall and large content
 * never depend on one oversized or unbounded bd value. bd's own flat string
 * memory surface cannot carry the facade's revision, scope, tag, or tombstone
 * semantics.
 */
import { createHash } from 'node:crypto';
import type {
  MemoryQueryImplementation,
  MemoryQueryInput,
  MemoryRecord,
  MemoryScope,
  MemoryWriteImplementation,
  MemoryWriteInput,
  MemoryWriteImplResult,
} from './memory-facade.ts';
import type { Actor, ImplResult } from './work-envelope.ts';
import {
  appendAudit,
  captureBackend,
  compareUtf8,
  idempotent,
  kvGetJson,
  kvSetJson,
  lockedBackendMutation,
  need,
  ok,
  property,
  readBackendStorageText,
  stableJson,
  throwBackend,
  type BdBackendContext,
  writeBackendStorageText,
} from './bd-backend-store.ts';

const MEMORY_RECORD_DIRECTORY = 'bro-facade/memory';
const MEMORY_SEQUENCE_KEY = 'bro.facade.memory.sequence';
const MEMORY_KEY_INDEX_PREFIX = 'bro.facade.memory.key.';
const INDEXED_MEMORY_SCOPES: MemoryScope[] = ['project', 'local', 'session'];
const MEMORY_KINDS = new Set(['note', 'kv', 'episode', 'lesson']);

function isMemoryRecord(value: unknown): value is MemoryRecord {
  return (
    typeof property(value, 'id') === 'string' &&
    typeof property(value, 'revision') === 'string' &&
    MEMORY_KINDS.has(String(property(value, 'kind'))) &&
    typeof property(value, 'content') === 'string' &&
    Array.isArray(property(value, 'tags')) &&
    typeof property(value, 'scope') === 'string' &&
    typeof property(value, 'createdAt') === 'string' &&
    typeof property(value, 'updatedAt') === 'string'
  );
}

function memoryHighWater(ctx: BdBackendContext): number {
  const stored = need(kvGetJson<unknown>(ctx, MEMORY_SEQUENCE_KEY));
  if (stored === undefined) return 0;
  if (typeof stored !== 'number') {
    throwBackend({ code: 'unavailable', message: 'memory sequence counter is malformed' });
  }
  if (!Number.isSafeInteger(stored)) {
    throwBackend({ code: 'unavailable', message: 'memory sequence counter is malformed' });
  }
  if (stored < 0) {
    throwBackend({ code: 'unavailable', message: 'memory sequence counter is malformed' });
  }
  return stored;
}

function nextMemoryId(ctx: BdBackendContext): string {
  const sequence = memoryHighWater(ctx) + 1;
  need(kvSetJson(ctx, MEMORY_SEQUENCE_KEY, sequence));
  return `memory-${sequence}`;
}

function memoryRecordSequence(id: string): number | undefined {
  const match = /^memory-([1-9][0-9]*)$/.exec(id);
  if (match === null) return undefined;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

function memoryRecordFileName(sequence: number): string {
  return `${String(sequence).padStart(20, '0')}.json`;
}

function malformedMemoryRecord(detail = 'expected a memory record'): never {
  throwBackend({
    code: 'unavailable',
    message: `memory record is malformed backend JSON: ${detail}`,
  });
}

function parseMemoryRecord(text: string, id: string): MemoryRecord {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    malformedMemoryRecord(error instanceof Error ? error.message : String(error));
  }
  if (!isMemoryRecord(value) || value.id !== id) malformedMemoryRecord();
  return value;
}

function readRecord(ctx: BdBackendContext, id: string): MemoryRecord | undefined {
  const sequence = memoryRecordSequence(id);
  if (sequence === undefined) return undefined;
  const text = readBackendStorageText(ctx, {
    directory: MEMORY_RECORD_DIRECTORY,
    fileName: memoryRecordFileName(sequence),
  });
  return text === undefined ? undefined : parseMemoryRecord(text, id);
}

function memoryRows(ctx: BdBackendContext): MemoryRecord[] {
  const rows: MemoryRecord[] = [];
  const highWater = memoryHighWater(ctx);
  for (let sequence = 1; sequence <= highWater; sequence += 1) {
    const record = readRecord(ctx, `memory-${sequence}`);
    if (record !== undefined) rows.push(record);
  }
  return rows;
}

function writeRecord(ctx: BdBackendContext, record: MemoryRecord): void {
  const sequence = memoryRecordSequence(record.id);
  if (sequence === undefined) {
    throwBackend({
      code: 'unavailable',
      message: 'memory record has a malformed backend id',
    });
  }
  writeBackendStorageText(ctx, {
    directory: MEMORY_RECORD_DIRECTORY,
    fileName: memoryRecordFileName(sequence),
    content: stableJson(record),
  });
}

interface MemoryAuditInput {
  op: string;
  record: MemoryRecord;
  actor: Actor;
  before: unknown;
  reason?: string;
}

function auditMemory(ctx: BdBackendContext, input: MemoryAuditInput): void {
  need(
    appendAudit(ctx, {
      action: `memory.${input.op}`,
      objectKind: 'memory',
      objectId: input.record.id,
      actor: input.actor,
      before: input.before,
      after: input.record,
      reason: input.reason,
    })
  );
}

function revisionAfter(revision: string | undefined): string {
  const current = revision === undefined ? 0 : Number(revision);
  return String(Number.isSafeInteger(current) ? current + 1 : 1);
}

function memoryKeyIndexKey(scope: MemoryScope, key: string): string {
  const digest = createHash('sha256').update(stableJson([scope, key]), 'utf8').digest('hex');
  return `${MEMORY_KEY_INDEX_PREFIX}${digest}`;
}

function keyedRecord(
  ctx: BdBackendContext,
  scope: MemoryScope,
  key: string
): MemoryRecord | undefined {
  const indexed = need(kvGetJson<unknown>(ctx, memoryKeyIndexKey(scope, key)));
  if (indexed === undefined) return undefined;
  if (typeof indexed !== 'string') {
    throwBackend({ code: 'unavailable', message: 'memory key index is malformed' });
  }
  const record = readRecord(ctx, indexed);
  if (record === undefined) {
    throwBackend({ code: 'unavailable', message: 'memory key index is dangling' });
  }
  if (record.scope !== scope) {
    throwBackend({ code: 'unavailable', message: 'memory key index is dangling' });
  }
  if (record.key !== key) {
    throwBackend({ code: 'unavailable', message: 'memory key index is dangling' });
  }
  return record;
}

function writeKeyIndex(ctx: BdBackendContext, record: MemoryRecord): void {
  if (record.key === undefined) return;
  need(kvSetJson(ctx, memoryKeyIndexKey(record.scope, record.key), record.id));
}

function validateBaseRevision(
  existing: MemoryRecord | undefined,
  input: Extract<MemoryWriteInput, { op: 'remember' }>
): void {
  if (input.baseRevision === undefined) return;
  if (existing === undefined) {
    throwBackend({
      code: 'not_found',
      message: 'memory key was not found in the requested scope',
    });
  }
  if (existing.revision !== input.baseRevision) {
    throwBackend({
      code: 'conflict.revision',
      message: 'memory record revision does not match baseRevision',
    });
  }
}

function requireSupportedScope(scope: MemoryScope | undefined): void {
  if (scope !== 'global') return;
  throwBackend({
    code: 'unsupported',
    message:
      'bd embedded stealth stores have no portable cross-project global kv database; global memory is unsupported rather than silently project-local',
  });
}

function rememberNow(
  ctx: BdBackendContext,
  input: Extract<MemoryWriteInput, { op: 'remember' }>
): MemoryRecord {
  requireSupportedScope(input.scope);
  const now = ctx.now().toISOString();
  const existing = input.key === undefined ? undefined : keyedRecord(ctx, input.scope, input.key);
  validateBaseRevision(existing, input);
  const record: MemoryRecord = {
    id: existing?.id ?? nextMemoryId(ctx),
    revision: revisionAfter(existing?.revision),
    kind: input.kind,
    content: input.content,
    tags: [...(input.tags ?? [])].sort(compareUtf8),
    scope: input.scope,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (input.key !== undefined) record.key = input.key;
  writeRecord(ctx, record);
  writeKeyIndex(ctx, record);
  auditMemory(ctx, { op: 'remember', record, actor: input.actor, before: existing });
  return record;
}

function rememberNowResult(
  ctx: BdBackendContext,
  input: Extract<MemoryWriteInput, { op: 'remember' }>
): ImplResult<MemoryRecord> {
  return captureBackend(() => rememberNow(ctx, input));
}

function remember(
  ctx: BdBackendContext,
  input: Extract<MemoryWriteInput, { op: 'remember' }>
): ImplResult<MemoryRecord> {
  const { idempotencyKey: _key, ...canonical } = input;
  return idempotent(ctx, {
    namespace: 'memory.remember',
    key: input.idempotencyKey,
    input: canonical,
    operation: () => rememberNowResult(ctx, input),
  });
}

function forgetNow(
  ctx: BdBackendContext,
  input: Extract<MemoryWriteInput, { op: 'forget' }>
): MemoryRecord {
  const before = readRecord(ctx, input.id);
  if (before === undefined)
    throwBackend({ code: 'not_found', message: 'memory record was not found' });
  if (before.forgottenAt !== undefined) return before;
  const now = ctx.now().toISOString();
  const record: MemoryRecord = {
    ...before,
    revision: revisionAfter(before.revision),
    updatedAt: now,
    forgottenAt: now,
  };
  writeRecord(ctx, record);
  auditMemory(ctx, {
    op: 'forget',
    record,
    actor: input.actor,
    before,
    reason: input.reason,
  });
  return record;
}

function forget(
  ctx: BdBackendContext,
  input: Extract<MemoryWriteInput, { op: 'forget' }>
): ImplResult<MemoryRecord> {
  return captureBackend(() => forgetNow(ctx, input));
}

type MemoryWriteHandler = (input: MemoryWriteInput) => MemoryWriteImplResult;

export function createBdMemoryWrite(ctx: BdBackendContext): MemoryWriteImplementation {
  const handlers = new Map<MemoryWriteInput['op'], MemoryWriteHandler>([
    ['remember', input => remember(ctx, input as Extract<MemoryWriteInput, { op: 'remember' }>)],
    ['forget', input => forget(ctx, input as Extract<MemoryWriteInput, { op: 'forget' }>)],
  ]);
  const implementation = (input: MemoryWriteInput): MemoryWriteImplResult => {
    const handler = handlers.get(input.op);
    if (handler === undefined) {
      return captureBackend(() =>
        throwBackend({ code: 'invalid', message: 'unknown memory write operation' })
      );
    }
    return lockedBackendMutation(ctx, () => handler(input));
  };
  return implementation as MemoryWriteImplementation;
}

function visible(record: MemoryRecord, includeForgotten: boolean | undefined): boolean {
  return includeForgotten === true || record.forgottenAt === undefined;
}

function recallOrdered(rows: MemoryRecord[]): MemoryRecord[] {
  return [...rows].sort((left, right) => {
    if (left.updatedAt === right.updatedAt) return compareUtf8(left.id, right.id);
    return compareUtf8(right.updatedAt, left.updatedAt);
  });
}

function substringHit(record: MemoryRecord, needle: string): boolean {
  const folded = needle.toLowerCase();
  return [record.key ?? '', record.content, ...record.tags].some(value =>
    value.toLowerCase().includes(folded)
  );
}

function recall(
  rows: MemoryRecord[],
  input: Extract<MemoryQueryInput, { op: 'recall' }>
): MemoryRecord[] {
  if (input.match === 'semantic') {
    throwBackend({
      code: 'unsupported',
      message: 'bd kv memory provides deterministic substring recall only',
    });
  }
  return recallOrdered(
    rows
      .filter(row => visible(row, input.includeForgotten))
      .filter(row => input.scope === undefined || row.scope === input.scope)
      .filter(row => input.kinds === undefined || input.kinds.includes(row.kind))
      .filter(row => input.tags === undefined || input.tags.every(tag => row.tags.includes(tag)))
      .filter(row => substringHit(row, input.text))
  ).slice(0, input.limit);
}

function getRecord(
  ctx: BdBackendContext,
  input: Extract<MemoryQueryInput, { op: 'get' }>
): MemoryRecord[] {
  const record = readRecord(ctx, input.id);
  return record !== undefined && visible(record, input.includeForgotten) ? [record] : [];
}

function getKeyedRecords(
  ctx: BdBackendContext,
  input: Extract<MemoryQueryInput, { op: 'get-key' }>
): MemoryRecord[] {
  const scopes = input.scope === undefined ? INDEXED_MEMORY_SCOPES : [input.scope];
  const rows: MemoryRecord[] = [];
  for (const scope of scopes) {
    const record = keyedRecord(ctx, scope, input.key);
    if (record !== undefined && visible(record, input.includeForgotten)) rows.push(record);
  }
  return rows;
}

type MemoryQueryHandler = (ctx: BdBackendContext, input: MemoryQueryInput) => MemoryRecord[];

function queryHandler(input: MemoryQueryInput): MemoryQueryHandler | undefined {
  const handlers = new Map<MemoryQueryInput['op'], MemoryQueryHandler>([
    ['get', (ctx, query) => getRecord(ctx, query as Extract<MemoryQueryInput, { op: 'get' }>)],
    [
      'get-key',
      (ctx, query) => getKeyedRecords(ctx, query as Extract<MemoryQueryInput, { op: 'get-key' }>),
    ],
    [
      'recall',
      (ctx, query) => recall(memoryRows(ctx), query as Extract<MemoryQueryInput, { op: 'recall' }>),
    ],
  ]);
  return handlers.get(input.op);
}

export function createBdMemoryQuery(ctx: BdBackendContext): MemoryQueryImplementation {
  const implementation = (input: MemoryQueryInput) =>
    captureBackend(() => {
      const handler = queryHandler(input);
      if (handler === undefined)
        throwBackend({ code: 'invalid', message: 'unknown memory query operation' });
      if ('scope' in input) requireSupportedScope(input.scope);
      return { items: handler(ctx, input) };
    });
  return implementation as MemoryQueryImplementation;
}
