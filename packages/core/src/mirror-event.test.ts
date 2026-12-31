import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareUnsignedDecimal } from './mirror-queue.ts';
import {
  isMirrorEventV1,
  isRfc3339Timestamp,
  isUnsignedDecimal,
  MIRROR_CONTROL_SLOT_CONTRACT,
  MIRROR_CONTROL_TIMEOUT_MS,
  MIRROR_SINK_SLOT_CONTRACT,
  MIRROR_SINK_TIMEOUT_MS,
  validateMirrorEventV1,
  validateMirrorWorkItemV1,
} from './mirror-event.ts';
import { mirrorEvent, mirrorWorkItem } from './mirror-test-utils.ts';
import { validateSlotContract } from './slot-contract.ts';

test('mirror slot contracts are exactly the BRO-72 v1 sink and control declarations', () => {
  assert.equal(MIRROR_SINK_SLOT_CONTRACT.shape, 'event');
  assert.equal(MIRROR_SINK_SLOT_CONTRACT.id, 'mirror.sink');
  assert.equal(MIRROR_SINK_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual([...MIRROR_SINK_SLOT_CONTRACT.supportedModes], ['multi']);
  assert.deepEqual([...MIRROR_SINK_SLOT_CONTRACT.phases], ['observe']);
  assert.equal(MIRROR_SINK_SLOT_CONTRACT.maxReentrancyDepth, 0);
  assert.equal(MIRROR_SINK_SLOT_CONTRACT.timeoutMs, MIRROR_SINK_TIMEOUT_MS);
  assert.equal(MIRROR_SINK_TIMEOUT_MS, 100);
  assert.equal(MIRROR_CONTROL_SLOT_CONTRACT.shape, 'command');
  assert.equal(MIRROR_CONTROL_SLOT_CONTRACT.id, 'mirror.control');
  assert.deepEqual([...MIRROR_CONTROL_SLOT_CONTRACT.supportedModes], ['single']);
  assert.equal(MIRROR_CONTROL_SLOT_CONTRACT.timeoutMs, MIRROR_CONTROL_TIMEOUT_MS);
  assert.equal(MIRROR_CONTROL_TIMEOUT_MS, 900_000);
  assert.equal(Object.isFrozen(MIRROR_SINK_SLOT_CONTRACT), true);
  assert.equal(Object.isFrozen(MIRROR_CONTROL_SLOT_CONTRACT), true);
  assert.deepEqual(validateSlotContract(MIRROR_SINK_SLOT_CONTRACT), []);
  assert.deepEqual(validateSlotContract(MIRROR_CONTROL_SLOT_CONTRACT), []);
});

test('complete create, dependency, full-delete, and tombstone-delete events validate', () => {
  assert.deepEqual(validateMirrorEventV1(mirrorEvent({ op: 'create' })), []);
  assert.deepEqual(
    validateMirrorEventV1(
      mirrorEvent({
        op: 'dep_add',
        edge: { kind: 'blocks', targetId: 'bd-0' },
      })
    ),
    []
  );
  assert.deepEqual(validateMirrorEventV1(mirrorEvent({ op: 'delete' })), []);
  assert.deepEqual(
    validateMirrorEventV1(mirrorEvent({ op: 'delete', subject: { id: 'bd-1', deleted: true } })),
    []
  );
  assert.equal(isMirrorEventV1(mirrorEvent()), true);
});

test('sequence is arbitrary-precision unsigned decimal text', () => {
  assert.equal(isUnsignedDecimal('0'), true);
  assert.equal(isUnsignedDecimal('00042'), true);
  assert.equal(isUnsignedDecimal('999999999999999999999999999999'), true);
  assert.equal(isUnsignedDecimal('-1'), false);
  assert.equal(isUnsignedDecimal('1.0'), false);
  assert.equal(isUnsignedDecimal(''), false);
  assert.equal(compareUnsignedDecimal('0002', '2'), 0);
  assert.ok(compareUnsignedDecimal('10', '2') > 0);
  assert.ok(compareUnsignedDecimal('9007199254740993', '9007199254740992') > 0);
  assert.deepEqual(validateMirrorEventV1(mirrorEvent({ sequence: '00042' })), []);
});

test('RFC 3339 validation accepts real calendar timestamps and rejects impossible dates', () => {
  const valid = [
    '2026-01-02T03:04:05Z',
    '2026-01-02T03:04:05.123456Z',
    '2024-02-29T23:59:59+13:45',
    '2026-01-02T03:04:05-00:30',
    '2026-01-02t03:04:05z',
    '2026-06-30T23:59:60Z',
  ];
  const invalid = [
    '2025-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-02T24:00:00Z',
    '2026-01-02T03:04:05',
    '2026-01-02T03:04:05.Z',
    '2026-01-02T03:04:05+24:00',
  ];
  for (const value of valid) assert.equal(isRfc3339Timestamp(value), true, value);
  for (const value of invalid) assert.equal(isRfc3339Timestamp(value), false, value);
});

const INVALID_ROWS: [string, unknown, RegExp][] = [
  [
    'wrong event version',
    { ...mirrorEvent(), eventVersion: 2 },
    /event\.eventVersion must be exactly 1/,
  ],
  [
    'negative sequence',
    { ...mirrorEvent(), sequence: '-1' },
    /event\.sequence must be an unsigned decimal integer string/,
  ],
  [
    'invalid timestamp',
    mirrorEvent({ occurredAt: 'not-a-time' }),
    /event\.occurredAt must be an RFC 3339 timestamp/,
  ],
  [
    'unknown top-level field',
    { ...mirrorEvent(), extra: true },
    /event\.extra is not in the mirror event contract/,
  ],
  [
    'tombstone on update',
    mirrorEvent({ subject: { id: 'bd-1', deleted: true } }),
    /event\.subject must be a complete work item for a non-delete operation/,
  ],
  [
    'dependency edge missing',
    mirrorEvent({ op: 'dep_remove' }),
    /event\.edge is required for dependency operations/,
  ],
  [
    'edge on update',
    mirrorEvent({ edge: { kind: 'parent', targetId: 'bd-0' } }),
    /event\.edge is only present on dep_add and dep_remove operations/,
  ],
  [
    'bad edge kind',
    mirrorEvent({ op: 'dep_add', edge: { kind: 'related' as never, targetId: 'bd-0' } }),
    /event\.edge\.kind must be parent \| blocks/,
  ],
  [
    'lineage mismatch',
    mirrorEvent({
      item: {
        parentId: 'bd-parent',
        ancestors: [{ id: 'bd-other', issueType: 'epic', structural: true, labels: [] }],
      },
    }),
    /event\.subject\.ancestors\[0\]\.id must be the immediate parent id/,
  ],
  [
    'parent null with ancestors',
    mirrorEvent({
      item: {
        parentId: null,
        ancestors: [{ id: 'bd-parent', issueType: 'epic', structural: true, labels: [] }],
      },
    }),
    /event\.subject\.ancestors must be empty when parentId is null/,
  ],
  [
    'wrong item field type',
    mirrorEvent({ item: { labels: ['mirror:github', 1] as never } }),
    /event\.subject\.labels must be a string array/,
  ],
  [
    'accessor-free JSON algebra violation',
    { ...mirrorEvent(), occurredAt: Number.NaN },
    /event must be inside the closed JSON-value algebra/,
  ],
];

test('contract validation rejects malformed envelopes with precise paths', () => {
  for (const [name, event, pattern] of INVALID_ROWS) {
    const issues = validateMirrorEventV1(event);
    assert.ok(
      issues.some(issue => pattern.test(`${issue.path} ${issue.message}`)),
      `${name}: ${issues.map(issue => `${issue.path} ${issue.message}`).join('; ')}`
    );
  }
});

test('validation issue paths quote ambiguous keys instead of echoing raw path text', () => {
  const issues = validateMirrorEventV1({ ...mirrorEvent(), 'ambiguous.key': true });
  assert.ok(
    issues.some(
      issue =>
        issue.path === 'event["ambiguous.key"]' &&
        issue.message.includes('not in the mirror event contract')
    ),
    issues.map(issue => `${issue.path} ${issue.message}`).join('; ')
  );
});

test('standalone work-item validation uses the same closed JSON algebra as event validation', () => {
  const sparseLabels = mirrorWorkItem();
  sparseLabels.labels = new Array(1);
  assert.ok(
    validateMirrorWorkItemV1(sparseLabels).some(issue =>
      issue.message.includes('closed JSON-value algebra')
    )
  );
});

test('validation accepts the complete specced work-item shape including optional externalRef', () => {
  const item = mirrorWorkItem({
    externalRef: 'https://example.invalid/issues/1',
    parentId: 'bd-parent',
    ancestors: [
      {
        id: 'bd-parent',
        issueType: 'epic',
        structural: true,
        labels: ['mirror:github-tree'],
      },
    ],
    blockedBy: ['bd-0'],
  });
  assert.deepEqual(validateMirrorEventV1(mirrorEvent({ item })), []);
});
