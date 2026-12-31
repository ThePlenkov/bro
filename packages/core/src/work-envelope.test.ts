import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isFailureCode,
  isWorkId,
  validateActor,
  validateCommandResult,
  validateFailure,
  validateImplResult,
  validateProvenance,
  validateQueryResult,
  validateQuerySource,
  type CommandResult,
  type ImplResult,
  type QueryResult,
} from './work-envelope.ts';

const provenance = { implementation: 'memory-task', backend: 'memory', latencyMs: 3.5 };
const failure = { code: 'conflict.revision', message: 'stale revision', retryable: false };

test('isWorkId treats ids as opaque non-empty strings', () => {
  assert.equal(isWorkId('bro-camm9'), true);
  assert.equal(isWorkId('backend/native:id'), true);
  assert.equal(isWorkId(''), false);
  assert.equal(isWorkId(42), false);
});

test('validateActor accepts the exact actor shape and rejects bad kinds and ids', () => {
  assert.deepEqual(validateActor({ kind: 'agent', id: 'devin', host: 'vm', session: 's1' }), []);
  assert.deepEqual(validateActor({ kind: 'human', id: 'petr' }), []);
  const bad = validateActor({ kind: 'robot', id: '' });
  assert.equal(
    bad.some(row => row.path === 'actor.kind'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'actor.id'),
    true
  );
});

test('validateProvenance requires implementation, backend, and non-negative latency', () => {
  assert.deepEqual(validateProvenance(provenance), []);
  const bad = validateProvenance({ implementation: '', backend: 'memory', latencyMs: -1 });
  assert.equal(
    bad.some(row => row.path === 'provenance.implementation'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'provenance.latencyMs'),
    true
  );
  assert.equal(
    validateProvenance({ ...provenance, extra: true }).some(row => row.path === 'provenance.extra'),
    true
  );
});

test('validateFailure checks the common error shape without claiming backend code namespaces', () => {
  assert.deepEqual(validateFailure(failure), []);
  assert.deepEqual(
    validateFailure({ code: 'bd.native_code', message: 'backend detail', retryable: true }),
    []
  );
  assert.equal(isFailureCode('not_found'), true);
  assert.equal(isFailureCode('invalid.parent'), true);
  assert.equal(isFailureCode('random'), false);
  assert.equal(isFailureCode('conflict.'), false);
  const bad = validateFailure({ code: '', message: 3, retryable: 'no' });
  assert.equal(
    bad.some(row => row.path === 'error.code'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'error.message'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'error.retryable'),
    true
  );
});

test('validateCommandResult accepts both union branches with mandatory provenance', () => {
  const ok: CommandResult<{ id: string }> = { status: 'ok', value: { id: 't1' }, provenance };
  const err: CommandResult<never> = { status: 'error', error: failure, provenance };
  assert.deepEqual(validateCommandResult(ok), []);
  assert.deepEqual(validateCommandResult(err), []);
});

test('validateCommandResult rejects cross-branch keys, missing payloads, and bad provenance', () => {
  const crossBranch = validateCommandResult({ status: 'ok', value: 1, error: failure, provenance });
  assert.equal(
    crossBranch.some(row => row.path === 'result.error'),
    true
  );
  const missing = validateCommandResult({ status: 'error', provenance });
  assert.equal(
    missing.some(row => row.path === 'result.error'),
    true
  );
  const badProvenance = validateCommandResult({
    status: 'ok',
    value: 1,
    provenance: { implementation: 'i', backend: 'b', latencyMs: Number.POSITIVE_INFINITY },
  });
  assert.equal(
    badProvenance.some(row => row.path === 'result.provenance.latencyMs'),
    true
  );
});

test('validateImplResult is the smaller implementation boundary and forbids provenance', () => {
  const ok: ImplResult<{ id: string }> = { status: 'ok', value: { id: 't1' } };
  assert.deepEqual(validateImplResult(ok), []);
  assert.equal(
    validateImplResult({ ...ok, provenance }).some(row => row.path === 'result.provenance'),
    true
  );
});

test('payload validators receive the operation payload and its envelope path', () => {
  const issues = validateCommandResult(
    { status: 'ok', value: { id: '' }, provenance },
    (payload, path) =>
      (payload as { id?: unknown }).id === '' ? [{ path: `${path}.id`, message: 'empty' }] : []
  );
  assert.deepEqual(issues, [{ path: 'result.value.id', message: 'empty' }]);
});

test('validateQuerySource preserves distinct statuses and validates optional error/cursor shape', () => {
  for (const status of ['ok', 'empty', 'error', 'timeout'] as const) {
    assert.deepEqual(validateQuerySource({ provenance, status, items: [] }), []);
  }
  const timeout = validateQuerySource({
    provenance,
    status: 'timeout',
    items: [],
    error: { code: 'timeout', message: 'deadline', retryable: true },
    nextCursor: 'cursor-1',
  });
  assert.deepEqual(timeout, []);
  const bad = validateQuerySource({ provenance, status: 'missing', items: {}, error: 'no' });
  assert.equal(
    bad.some(row => row.path === 'source.status'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'source.items'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'source.error'),
    true
  );
});

test('validateQueryResult validates tagged sources without merging or ranking them', () => {
  const result: QueryResult<string> = {
    incomplete: true,
    sources: [
      { provenance, status: 'ok', items: ['a'] },
      { provenance: { ...provenance, implementation: 'other' }, status: 'timeout', items: [] },
    ],
  };
  assert.deepEqual(validateQueryResult(result), []);
  const bad = validateQueryResult({ sources: 'none', incomplete: 'yes' });
  assert.equal(
    bad.some(row => row.path === 'result.sources'),
    true
  );
  assert.equal(
    bad.some(row => row.path === 'result.incomplete'),
    true
  );
});

test('validateQueryResult requires incomplete when any source is error, timeout, or partial', () => {
  for (const status of ['error', 'timeout'] as const) {
    const issues = validateQueryResult({
      incomplete: false,
      sources: [{ provenance, status, items: [] }],
    });
    assert.deepEqual(issues, [
      {
        path: 'result.incomplete',
        message: 'must be true when any source is error, timeout, or partial',
      },
    ]);
    assert.deepEqual(
      validateQueryResult({ incomplete: true, sources: [{ provenance, status, items: [] }] }),
      []
    );
  }
  assert.deepEqual(
    validateQueryResult({
      incomplete: false,
      sources: [{ provenance, status: 'empty', items: [] }],
    }),
    []
  );
});

test('validateQueryResult treats a follow-up cursor as a known partial page', () => {
  const partial = { provenance, status: 'ok', items: ['a'], nextCursor: 'cursor-1' };
  assert.deepEqual(validateQueryResult({ incomplete: false, sources: [partial] }), [
    {
      path: 'result.incomplete',
      message: 'must be true when any source is error, timeout, or partial',
    },
  ]);
  assert.deepEqual(validateQueryResult({ incomplete: true, sources: [partial] }), []);
});

test('validators reject sparse arrays instead of skipping holes', () => {
  const sparseItems: unknown[] = [];
  sparseItems.length = 1;
  assert.deepEqual(validateQuerySource({ provenance, status: 'ok', items: sparseItems }), [
    { path: 'source.items[0]', message: 'must not be a sparse array hole' },
  ]);

  const sparseSources: unknown[] = [];
  sparseSources.length = 1;
  assert.deepEqual(validateQueryResult({ incomplete: false, sources: sparseSources }), [
    { path: 'result.sources[0]', message: 'must not be a sparse array hole' },
  ]);
  assert.deepEqual(validateQueryResult({ incomplete: false, sources: [] }), []);
});

test('item validation is reported per tagged source item', () => {
  const issues = validateQueryResult(
    {
      incomplete: false,
      sources: [{ provenance, status: 'ok', items: ['ok', ''] }],
    },
    (item, path) => (item === '' ? [{ path, message: 'empty item' }] : [])
  );
  assert.deepEqual(issues, [{ path: 'result.sources[0].items[1]', message: 'empty item' }]);
});
