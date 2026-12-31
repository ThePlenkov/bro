import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type AttentionPriorityCandidate,
  type StaticPriorityRow,
  STATIC_PRIORITY_TABLE_SCHEMA,
  StaticPriorityTableError,
  canonicalizeStaticPriorityRows,
  createStaticPriorityProjection,
  parseStaticPriorityProjection,
  findStaticPriorityConflict,
  resolveStaticPriority,
  validateStaticPriorityRows,
  verifyStaticPriorityProjection,
} from './priority-table.ts';

const EVENT = '@broject/event.command.post';

function candidate(
  messageId: string,
  pluginId: string,
  severity: 'info' | 'warn' | 'urgent',
  blocking = false
): AttentionPriorityCandidate {
  return { messageId, pluginId, severity, blocking };
}

const ROWS: StaticPriorityRow[] = [
  { eventType: '*', pluginId: '*', severity: '*', rank: 100, maxAdvisory: 3 },
  { eventType: EVENT, pluginId: '*', severity: '*', rank: 90, maxAdvisory: 2 },
  { eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 20 },
  { eventType: EVENT, pluginId: 'plugin.a', severity: 'warn', rank: 10 },
  { eventType: EVENT, pluginId: 'plugin.b', severity: '*', rank: 5 },
];

function resolveWith(
  rows: StaticPriorityRow[],
  candidates: AttentionPriorityCandidate[]
): ReturnType<typeof resolveStaticPriority<AttentionPriorityCandidate>> {
  return resolveStaticPriority({
    table: canonicalizeStaticPriorityRows(rows),
    eventType: EVENT,
    candidates,
  });
}

test('static priority row validation accepts the specced key algebra', () => {
  assert.deepEqual(validateStaticPriorityRows(ROWS), []);
});

test('static priority row validation rejects malformed rows and unknown keys', () => {
  const issues = validateStaticPriorityRows([
    {
      eventType: '',
      pluginId: 'plugin.a',
      severity: 'critical',
      rank: 1.5,
      maxAdvisory: -1,
      noise: true,
    },
  ]);
  for (const path of [
    '[0].eventType',
    '[0].severity',
    '[0].rank',
    '[0].maxAdvisory',
    '[0].noise',
  ]) {
    assert.equal(
      issues.some(row => row.path === path),
      true,
      path
    );
  }
  assert.deepEqual(validateStaticPriorityRows({ rows: [] }), [
    { path: '', message: 'priority table must be an array of rows' },
  ]);
});

test('sparse tables and ill-formed UTF row keys fail validation before projection creation', () => {
  assert.deepEqual(validateStaticPriorityRows(Array(1)), [
    { path: '[0]', message: 'priority row must be present, not a hole' },
  ]);
  assert.throws(
    () => createStaticPriorityProjection(Array(2)),
    (err: unknown) =>
      err instanceof StaticPriorityTableError && err.code === 'decide.priority_invalid'
  );
  for (const key of ['eventType', 'pluginId'] as const) {
    const row = { eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 1, [key]: '\ud800' };
    assert.equal(
      validateStaticPriorityRows([row]).some(issue => issue.path === `[0].${key}`),
      true
    );
  }
});

test('parsing a mutable valid projection copies and freezes its rows', () => {
  const projection = JSON.parse(JSON.stringify(createStaticPriorityProjection(ROWS))) as ReturnType<
    typeof createStaticPriorityProjection
  >;
  const parsed = parseStaticPriorityProjection(projection);
  assert.equal(Object.isFrozen(parsed.rows), true);
  assert.equal(Object.isFrozen(parsed.rows[0]), true);
  projection.rows[0].rank = 999;
  assert.notEqual(parsed.rows[0].rank, 999);
});

test('canonicalization is independent of input row order and hashes stably', () => {
  const rows = [
    { eventType: 'z.event', pluginId: 'plugin.z', severity: 'info', rank: 2 },
    { eventType: 'a.event', pluginId: 'plugin.a', severity: '*', rank: 1 },
  ];
  const forward = createStaticPriorityProjection(rows);
  const reverse = createStaticPriorityProjection([...rows].reverse());
  assert.deepEqual(reverse, forward);
  assert.equal(forward.schema, STATIC_PRIORITY_TABLE_SCHEMA);
  assert.match(forward.tableHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    forward.rows.map(row => row.eventType),
    ['a.event', 'z.event']
  );
});

test('equal-specificity overlapping rows fail as decide.priority_conflict', () => {
  const rows: StaticPriorityRow[] = [
    { eventType: EVENT, pluginId: '*', severity: 'warn', rank: 1 },
    { eventType: '*', pluginId: 'plugin.a', severity: 'warn', rank: 2 },
  ];
  assert.notEqual(findStaticPriorityConflict(rows), null);
  assert.throws(
    () => canonicalizeStaticPriorityRows(rows),
    (err: unknown) =>
      err instanceof StaticPriorityTableError && err.code === 'decide.priority_conflict'
  );
});

test('equal-specificity rows whose key spaces cannot overlap are legal', () => {
  const rows: StaticPriorityRow[] = [
    { eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 1 },
    { eventType: EVENT, pluginId: 'plugin.b', severity: '*', rank: 2 },
  ];
  assert.equal(findStaticPriorityConflict(rows), null);
  assert.equal(canonicalizeStaticPriorityRows(rows).length, 2);
});

test('priority resolution orders by specificity before rank', () => {
  const result = resolveWith(ROWS, [
    candidate('generic', 'plugin.c', 'info'),
    candidate('plugin-b', 'plugin.b', 'warn'),
    candidate('exact', 'plugin.a', 'warn'),
    candidate('plugin-a-info', 'plugin.a', 'info'),
  ]);
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['exact', 'plugin-b']
  );
  assert.deepEqual(
    result.suppressed.map(row => row.messageId),
    ['plugin-a-info', 'generic']
  );
  assert.equal(result.maxAdvisory, 2);
});

test('rank and same-rank tie breakers are deterministic', () => {
  const cases: readonly {
    rows: StaticPriorityRow[];
    candidates: AttentionPriorityCandidate[];
    key: 'messageId' | 'pluginId';
    expected: readonly string[];
  }[] = [
    {
      rows: [
        { eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 20 },
        { eventType: EVENT, pluginId: 'plugin.b', severity: '*', rank: 5 },
      ],
      candidates: [candidate('a', 'plugin.a', 'warn'), candidate('b', 'plugin.b', 'warn')],
      key: 'messageId',
      expected: ['b', 'a'],
    },
    {
      rows: [
        { eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 5 },
        { eventType: EVENT, pluginId: 'plugin.b', severity: '*', rank: 5 },
      ],
      candidates: [candidate('b', 'plugin.b', 'warn'), candidate('a', 'plugin.a', 'warn')],
      key: 'pluginId',
      expected: ['plugin.a', 'plugin.b'],
    },
  ];
  for (const item of cases) {
    assert.deepEqual(
      resolveWith(item.rows, item.candidates).shown.map(row => row[item.key]),
      item.expected
    );
  }
});

test('UTF-8 byte order differs from UTF-16 order where the spec requires byte order', () => {
  const upper = 'plugin.\u{10000}';
  const lower = 'plugin.￿';
  const result = resolveWith(
    [
      { eventType: EVENT, pluginId: upper, severity: '*', rank: 5 },
      { eventType: EVENT, pluginId: lower, severity: '*', rank: 5 },
    ],
    [candidate('upper', upper, 'warn'), candidate('lower', lower, 'warn')]
  );
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['lower', 'upper']
  );
});

test('blocking candidates pass in emission order and never consume the advisory cap', () => {
  const result = resolveWith(
    [{ eventType: '*', pluginId: '*', severity: '*', rank: 1, maxAdvisory: 0 }],
    [
      candidate('advisory', 'plugin.a', 'urgent'),
      candidate('blocking-1', 'plugin.b', 'info', true),
      candidate('blocking-2', 'plugin.c', 'warn', true),
    ]
  );
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['blocking-1', 'blocking-2']
  );
  assert.deepEqual(
    result.suppressed.map(row => row.messageId),
    ['advisory']
  );
  assert.equal(
    result.suppressed.some(row => row.blocking),
    false
  );
});

test('unmatched advisory rows sort after matched rows with deterministic emission order', () => {
  const result = resolveWith(
    [{ eventType: EVENT, pluginId: 'plugin.a', severity: '*', rank: 1 }],
    [
      candidate('unmatched-1', 'plugin.x', 'info'),
      candidate('matched', 'plugin.a', 'info'),
      candidate('unmatched-2', 'plugin.y', 'info'),
    ]
  );
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['matched', 'unmatched-1', 'unmatched-2']
  );
});

test('projection verification accepts a valid projection and rejects row or hash tampering', () => {
  const projection = createStaticPriorityProjection(ROWS);
  assert.deepEqual(verifyStaticPriorityProjection(projection), []);
  assert.notDeepEqual(
    verifyStaticPriorityProjection({ ...projection, tableHash: '0'.repeat(64) }),
    []
  );
  assert.deepEqual(verifyStaticPriorityProjection({ ...projection, extension: true }), [
    { path: 'extension', message: 'is not a static priority projection field' },
  ]);
  const tampered = {
    ...projection,
    rows: [{ ...projection.rows[0], rank: 999 }, ...projection.rows.slice(1)],
  };
  assert.notDeepEqual(verifyStaticPriorityProjection(tampered), []);
  const reordered = { ...projection, rows: [...projection.rows].reverse() };
  assert.deepEqual(verifyStaticPriorityProjection(reordered), [
    { path: 'rows', message: 'must be in canonical UTF-8 byte order' },
  ]);
});
