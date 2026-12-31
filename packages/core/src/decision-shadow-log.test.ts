import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildDecisionShadowRecord,
  decisionEventSignature,
  FileDecisionShadowLog,
  truncateJsonlOldestFirst,
  validateDecisionShadowRecord,
  type DecisionShadowCandidate,
  type DecisionShadowRecordInput,
} from './decision-shadow-log.ts';
import { tmpDir } from './testtmp.ts';

const REPO_HASH = '1'.repeat(64);
const TABLE_HASH = '2'.repeat(64);

function candidate(
  messageId: string,
  input: Partial<DecisionShadowCandidate> = {}
): DecisionShadowCandidate {
  return {
    messageId,
    pluginId: input.pluginId ?? 'plugin.a',
    severity: input.severity ?? 'warn',
    class: input.class ?? 'advisory',
    tokenEstimate: input.tokenEstimate ?? 7,
  };
}

function decision(input: Partial<DecisionShadowRecordInput> = {}): DecisionShadowRecordInput {
  const candidates = input.candidates ?? [candidate('b'), candidate('a')];
  return {
    eventType: input.eventType ?? 'hook.preCommand',
    repoStateHash: input.repoStateHash ?? REPO_HASH,
    tableHash: input.tableHash ?? TABLE_HASH,
    candidates,
    shown: input.shown ?? candidates.map(row => row.messageId),
    suppressed: input.suppressed ?? [],
    fallback: input.fallback ?? null,
  };
}

function record(input: Partial<DecisionShadowRecordInput> = {}) {
  return buildDecisionShadowRecord({
    seq: 1,
    ts: '2026-01-01T00:00:00.000Z',
    decision: decision(input),
  });
}

test('eventSignature uses UTF-8 byte ordering and excludes wall-clock time', () => {
  const inputOrder = ['😀', 'z', '\ue000', 'a'];
  const first = decisionEventSignature({
    eventType: 'hook.preCommand',
    repoStateHash: REPO_HASH,
    candidateIds: inputOrder,
  });
  const reversedInput = decisionEventSignature({
    eventType: 'hook.preCommand',
    repoStateHash: REPO_HASH,
    candidateIds: [...inputOrder].reverse(),
  });
  // UTF-8 bytes sort U+E000 before the astral U+1F600, even though UTF-16
  // code units sort the astral character's high surrogate first.
  const canonical = JSON.stringify(['hook.preCommand', REPO_HASH, ['a', 'z', '\ue000', '😀']]);
  const expected = createHash('sha256').update(canonical, 'utf8').digest('hex');
  assert.equal(first, reversedInput);
  assert.equal(first, expected);
  assert.match(first, /^[0-9a-f]{64}$/);
});

test('shadow record validation accepts the specced shape and rejects missing provenance', () => {
  const valid = record({
    candidates: [candidate('blocking', { class: 'blocking' }), candidate('advisory')],
    shown: ['blocking'],
    suppressed: ['advisory'],
  });
  assert.deepEqual(validateDecisionShadowRecord(valid), []);
  for (const key of ['eventSignature', 'candidates', 'shown', 'suppressed'] as const) {
    const broken = { ...valid, [key]: undefined };
    assert.ok(validateDecisionShadowRecord(broken).length > 0, `expected ${key} to be required`);
  }
  const forged = { ...valid, eventSignature: '0'.repeat(64) };
  assert.ok(
    validateDecisionShadowRecord(forged).some(row => row.path === 'eventSignature'),
    'a forged signature must not validate'
  );
});

test('shadow integer fields reject values JavaScript cannot represent exactly', () => {
  const valid = record();
  assert.ok(
    validateDecisionShadowRecord({ ...valid, seq: Number.MAX_SAFE_INTEGER + 1 }).some(
      row => row.path === 'seq'
    ),
    'sequence precision must never be rounded silently'
  );
});

test('shadow candidate enums are strings rather than coercible values', () => {
  const valid = record();
  for (const [key, value] of [
    ['severity', ['warn']],
    ['class', ['advisory']],
    ['severity', { toString: null }],
  ] as const) {
    const candidates = [{ ...valid.candidates[0], [key]: value }];
    const issues = validateDecisionShadowRecord({ ...valid, candidates });
    assert.ok(
      issues.some(row => row.path === `candidates[0].${key}`),
      `${key} must reject non-string input without coercion`
    );
  }
});

test('shadow record timestamps are strict RFC 3339 calendar values', () => {
  const valid = record();
  assert.deepEqual(
    validateDecisionShadowRecord({ ...valid, ts: '2024-02-29T23:59:59.999+05:30' }),
    []
  );
  for (const ts of [
    '2023-02-29T00:00:00Z',
    '2026-01-01',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:00:00.',
    'not a date',
  ]) {
    assert.ok(
      validateDecisionShadowRecord({ ...valid, ts }).some(row => row.path === 'ts'),
      `${ts} must not validate as RFC 3339`
    );
  }
});

test('shadow record validation requires every blocking candidate in shown', () => {
  const suppressed = record({
    candidates: [candidate('blocking', { class: 'blocking' })],
    shown: [],
    suppressed: ['blocking'],
  });
  assert.deepEqual(
    validateDecisionShadowRecord(suppressed).map(row => row.path),
    ['shown', 'suppressed[0]']
  );
  const omitted = record({
    candidates: [candidate('blocking', { class: 'blocking' })],
    shown: [],
    suppressed: [],
  });
  assert.deepEqual(
    validateDecisionShadowRecord(omitted).map(row => row.path),
    ['shown'],
    'a blocking candidate absent from every routing list is incomplete evidence'
  );
});

test('file sink appends schema-valid JSONL records without message text', () => {
  const dir = tmpDir('bro-shadow-log-');
  const path = join(dir, 'shadow-log.jsonl');
  const sink = new FileDecisionShadowLog({ path, now: () => 0 });
  const first = sink.append(decision({ candidates: [candidate('one')], shown: ['one'] }));
  const second = sink.append(decision({ candidates: [candidate('two')], shown: ['two'] }));
  assert.equal(first.record.seq, 1);
  assert.equal(second.record.seq, 2);
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const rows = lines.map(line => JSON.parse(line) as unknown);
  assert.deepEqual(
    rows.map(row => validateDecisionShadowRecord(row)),
    [[], []]
  );
  assert.equal((rows[0] as { ts: string }).ts, '1970-01-01T00:00:00.000Z');
  assert.equal((rows[0] as { fallback: null }).fallback, null);
  assert.equal((rows[0] as { candidates: object[] }).candidates.length, 1);
  assert.ok(!readFileSync(path, 'utf8').includes('message text'));
});

test('file sink repairs a missing trailing newline without losing sequence', () => {
  const dir = tmpDir('bro-shadow-newline-');
  const path = join(dir, 'shadow-log.jsonl');
  const sink = new FileDecisionShadowLog({ path, now: () => 0 });
  const first = sink.append(decision({ candidates: [candidate('one')], shown: ['one'] }));
  assert.equal(first.record.seq, 1);
  writeFileSync(path, readFileSync(path, 'utf8').trimEnd(), 'utf8');
  const second = sink.append(decision({ candidates: [candidate('two')], shown: ['two'] }));
  assert.equal(second.record.seq, 2);
  const rows = readFileSync(path, 'utf8').trim().split('\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(validateDecisionShadowRecord(JSON.parse(rows[1] ?? '')), []);
});

test('a foreign final row falls back to whole-log sequence repair', () => {
  const dir = tmpDir('bro-shadow-foreign-');
  const path = join(dir, 'shadow-log.jsonl');
  const sink = new FileDecisionShadowLog({ path, now: () => 0 });
  const first = sink.append(decision({ candidates: [candidate('one')], shown: ['one'] }));
  assert.equal(first.record.seq, 1);
  writeFileSync(
    path,
    `${readFileSync(path, 'utf8')}{"seq":1}
`,
    'utf8'
  );
  const second = sink.append(decision({ candidates: [candidate('two')], shown: ['two'] }));
  assert.equal(second.record.seq, 3, 'foreign rows count toward repair instead of reusing seq');
});

test('invalid UTF-8 evidence fails loudly instead of lossy recovery', () => {
  const dir = tmpDir('bro-shadow-utf8-');
  const path = join(dir, 'shadow-log.jsonl');
  writeFileSync(path, Buffer.from([0xff, 0xfe]));
  const sink = new FileDecisionShadowLog({ path, now: () => 0 });
  assert.throws(
    () => sink.append(decision({ candidates: [candidate('one')], shown: ['one'] })),
    TypeError,
    'corrupt evidence bytes must not be silently skipped or lossy-decoded'
  );
});

test('rotation drops oldest whole records first, continues seq, and announces provenance', () => {
  const dir = tmpDir('bro-shadow-rotate-');
  const path = join(dir, 'shadow-log.jsonl');
  const rotations: unknown[] = [];
  const probe = buildDecisionShadowRecord({
    seq: 1,
    ts: '1970-01-01T00:00:00.000Z',
    decision: decision({ candidates: [candidate('first')], shown: ['first'] }),
  });
  const oneRecordBytes = Buffer.byteLength(`${JSON.stringify(probe)}\n`, 'utf8');
  const sink = new FileDecisionShadowLog({
    path,
    maxBytes: oneRecordBytes + 30,
    now: () => 0,
    onRotation: event => rotations.push(event),
  });
  const first = sink.append(decision({ candidates: [candidate('first')], shown: ['first'] }));
  const second = sink.append(decision({ candidates: [candidate('second')], shown: ['second'] }));
  assert.equal(first.rotated, undefined);
  assert.ok(second.rotated !== undefined, 'small bound must force oldest-first rotation');
  assert.equal(second.rotated?.event, 'shadowlog.rotated');
  assert.equal(rotations.length, 1);
  assert.equal(second.record.seq, 2);
  const rows = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { seq: number; candidates: { messageId: string }[] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.seq, 2);
  assert.equal(rows[0]?.candidates[0]?.messageId, 'second');
  assert.ok((second.rotated?.droppedRecords ?? 0) >= 1);
  assert.ok((second.rotated?.bytesAfter ?? 0) <= (second.rotated?.maxBytes ?? 0));
});

test('rotation retains below the hard cap to amortize full-log rewrites', () => {
  const dir = tmpDir('bro-shadow-retention-');
  const path = join(dir, 'shadow-log.jsonl');
  const probeSink = new FileDecisionShadowLog({ path, now: () => 0 });
  const probe = probeSink.append(decision({ candidates: [candidate('probe')], shown: ['probe'] }));
  const recordBytes = Buffer.byteLength(`${JSON.stringify(probe.record)}\n`, 'utf8');
  writeFileSync(path, '', 'utf8');
  const maxBytes = recordBytes * 4;
  const sink = new FileDecisionShadowLog({ path, maxBytes, now: () => 0 });
  for (let index = 1; index <= 4; index += 1) {
    sink.append(decision({ candidates: [candidate(`row-${index}`)], shown: [`row-${index}`] }));
  }
  const rotated = sink.append(decision({ candidates: [candidate('row-5')], shown: ['row-5'] }));
  assert.ok(rotated.rotated !== undefined, 'fifth similarly sized record crosses the hard cap');
  assert.ok(
    (rotated.rotated?.bytesAfter ?? 0) <= Math.floor(maxBytes * 0.8),
    'rotation leaves headroom instead of truncating exactly to the cap edge'
  );
  assert.equal(rotated.rotated?.maxBytes, maxBytes, 'provenance still reports the hard cap');
});

test('pure JSONL truncation keeps newest whole lines and never tears Unicode', () => {
  const text = `${JSON.stringify({ id: 'old-ä' })}\n${JSON.stringify({ id: 'new-ä' })}\n`;
  const newestBytes = Buffer.byteLength(`${JSON.stringify({ id: 'new-ä' })}\n`, 'utf8');
  const truncated = truncateJsonlOldestFirst({ text, maxBytes: newestBytes });
  assert.equal(truncated.droppedRecords, 1);
  assert.equal(truncated.text, `${JSON.stringify({ id: 'new-ä' })}\n`);
  assert.equal(truncated.bytesAfter, newestBytes);
});
