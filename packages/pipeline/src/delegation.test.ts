/**
 * standing delegation suite (specs/BRO-21-ship.spec.md §Interview
 * contract — standing delegation, R3): `--delegate` parses loud,
 * the record is customer-signed under the accept trust rules, the
 * latest row wins, and a worker-written or forged row never binds.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  activeDelegation,
  DelegationError,
  type DelegationQuery,
  delegationFingerprint,
  delegationRecord,
  hasDelegation,
  parseDelegateSpec,
  resolveDelegation,
} from './delegation.ts';

const KEY = 'k'.repeat(32);
const Q: DelegationQuery = {
  runId: 'r1',
  item: 'bro-1',
  stage: 'accept',
  customer: 'alice',
  key: KEY,
};
const TS = '2026-12-03T10:00:00.000Z';
const signed = (over: Partial<Parameters<typeof delegationRecord>[0]> = {}) =>
  delegationRecord({
    runId: 'r1',
    item: 'bro-1',
    spec: { delegate: 'judge' },
    by: 'alice',
    key: KEY,
    ts: TS,
    ...over,
  });

describe('parseDelegateSpec — --delegate judge[=<stage>,…]', () => {
  test('judge delegates every stage', () => {
    assert.deepEqual(parseDelegateSpec('judge'), { delegate: 'judge' });
  });
  test('judge=<stage>,… delegates the listed stages', () => {
    assert.deepEqual(parseDelegateSpec('judge=accept,triage'), {
      delegate: 'judge',
      stages: ['accept', 'triage'],
    });
  });
  test('none revokes', () => {
    assert.deepEqual(parseDelegateSpec('none'), { delegate: 'none' });
  });
  test('formula stage names beyond kebab-case are delegable — g3_review, QA', () => {
    assert.deepEqual(parseDelegateSpec('judge=g3_review,QA'), {
      delegate: 'judge',
      stages: ['g3_review', 'QA'],
    });
  });
  for (const bad of [
    '',
    'judges',
    'judge=',
    'judge=accept,,triage',
    'judge=accept,accept',
    'judge=end',
    'judge=park',
    'human',
  ]) {
    test(`invalid input fails loud — ${JSON.stringify(bad)}`, () => {
      assert.throws(() => parseDelegateSpec(bad), DelegationError);
    });
  }
});

describe('delegationRecord — the customer-signed channel record', () => {
  test('a keyed record carries its MAC; an unkeyed one does not', () => {
    assert.match(signed().signature ?? '', /^[0-9a-f]{64}$/);
    assert.equal(signed({ key: undefined }).signature, undefined);
  });
  test('an empty signer fails loud', () => {
    assert.throws(() => signed({ by: ' ' }), DelegationError);
  });
});

describe('resolveDelegation — latest row wins, workers cannot delegate', () => {
  test('no delegation row → none', () => {
    assert.deepEqual(resolveDelegation([{ kind: 'verdict' }], Q), { status: 'none' });
    assert.equal(hasDelegation([{ kind: 'verdict' }]), false);
  });
  test('a signed customer delegation is active for every stage', () => {
    const rec = signed();
    const got = resolveDelegation([rec], Q);
    assert.equal(got.status, 'active');
    assert.equal(hasDelegation([rec]), true);
    assert.equal(
      got.status === 'active' ? got.fingerprint : '',
      delegationFingerprint(rec as unknown as Record<string, unknown>)
    );
    for (const stage of ['triage', 'spec-author', 'g3_review']) {
      assert.equal(resolveDelegation([rec], { ...Q, stage }).status, 'active', stage);
    }
  });
  test('a scoped record round-trips a formula stage name the old kebab rule rejected', () => {
    const rec = signed({ spec: { delegate: 'judge', stages: ['g3_review'] } });
    assert.equal(resolveDelegation([rec], { ...Q, stage: 'g3_review' }).status, 'active');
  });
  test('the fingerprint is the row identity — any field change, key order irrelevant', () => {
    const rec = signed() as unknown as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(rec).reverse());
    assert.equal(delegationFingerprint(reordered), delegationFingerprint(rec));
    assert.notEqual(
      delegationFingerprint({ ...rec, ts: '2026-12-03T10:00:00.001Z' }),
      delegationFingerprint(rec)
    );
  });
  test('an unparseable ts is invalid and still carries the row fingerprint', () => {
    const bad = { ...signed(), ts: 'yesterday' };
    const got = resolveDelegation([bad], Q);
    assert.equal(got.status === 'invalid' ? got.fingerprint : '', delegationFingerprint(bad));
  });
  test('a stage list covers only the listed stages', () => {
    const rec = signed({ spec: { delegate: 'judge', stages: ['triage'] } });
    assert.deepEqual(resolveDelegation([rec], Q), { status: 'none' });
    assert.equal(resolveDelegation([rec], { ...Q, stage: 'triage' }).status, 'active');
  });
  test('a later none revokes an earlier delegation', () => {
    const revoke = signed({ spec: { delegate: 'none' }, ts: '2026-12-03T11:00:00.000Z' });
    assert.deepEqual(resolveDelegation([signed(), revoke], Q), { status: 'none' });
  });
  test('a worker-signed delegation never binds — signer mismatch', () => {
    const got = resolveDelegation([signed({ by: 'worker-7' })], Q);
    assert.equal(got.status, 'invalid');
    assert.match(got.status === 'invalid' ? got.detail : '', /worker-7/);
  });
  test('an unsigned row under a configured key is forged', () => {
    const got = resolveDelegation([signed({ key: undefined })], Q);
    assert.equal(got.status, 'invalid');
    assert.match(got.status === 'invalid' ? got.detail : '', /signature/);
  });
  test('widening the stages under a copied signature breaks the MAC', () => {
    const rec = { ...signed({ spec: { delegate: 'judge', stages: ['triage'] } }) };
    delete rec.stages;
    assert.match(
      (r => (r.status === 'invalid' ? r.detail : ''))(resolveDelegation([rec], Q)),
      /signature/
    );
  });
  test('stripping inheritance provenance under a copied signature breaks the MAC', () => {
    const rec = signed({ inheritedFrom: { run: 'parent', item: 'epic' } });
    const stripped = { ...rec };
    delete stripped.inherited_from;
    assert.equal(resolveDelegation([rec], Q).status, 'active');
    assert.equal(resolveDelegation([stripped], Q).status, 'invalid');
  });
  test('malformed inheritance provenance is invalid', () => {
    const rec = { ...signed(), inherited_from: { run: 'parent' } };
    assert.equal(resolveDelegation([rec], Q).status, 'invalid');
  });
  test('a forged LATEST row never falls back to an earlier valid one', () => {
    const forged = { ...signed({ ts: '2026-12-03T12:00:00.000Z' }), signature: 'f'.repeat(64) };
    assert.equal(resolveDelegation([signed(), forged], Q).status, 'invalid');
  });
  test('unkeyed mode label-checks the signer', () => {
    const q = { ...Q, key: undefined };
    assert.equal(resolveDelegation([signed({ key: undefined })], q).status, 'active');
    assert.equal(resolveDelegation([signed({ key: undefined, by: 'w' })], q).status, 'invalid');
  });
  test('a run with no recorded customer can never delegate', () => {
    assert.equal(resolveDelegation([signed()], { ...Q, customer: undefined }).status, 'invalid');
  });
  for (const [what, over] of [
    ['foreign item', { item: 'bro-2' }],
    ['bad delegate', { delegate: 'human' }],
    ['empty stages', { stages: [] }],
    ['terminal-action stage', { stages: ['end'] }],
    ['blank stage', { stages: [''] }],
    ['bad ts', { ts: 'yesterday' }],
  ] as const) {
    test(`a malformed record is invalid — ${what}`, () => {
      assert.equal(resolveDelegation([{ ...signed(), ...over }], Q).status, 'invalid');
    });
  }
});

describe('activeDelegation — the inheritance read (bro-7ppcu)', () => {
  const QN = { runId: Q.runId, item: Q.item, customer: Q.customer, key: Q.key };
  test('a valid customer delegation is inheritable regardless of stage coverage', () => {
    const rec = signed({ spec: { delegate: 'judge', stages: ['interview'] } });
    // 'interview' is a ship-formula stage the child formula never declares —
    // coverage is the child's to decide, so the inheritance read still
    // surfaces the row verbatim
    assert.equal(activeDelegation([rec], QN), rec);
    assert.equal(activeDelegation([signed()], QN)?.delegate, 'judge');
  });
  test('no row, a revoke, or an invalid row inherits nothing — never a fallback', () => {
    assert.equal(activeDelegation([], QN), undefined);
    const revoke = signed({ spec: { delegate: 'none' }, ts: '2026-12-03T11:00:00.000Z' });
    assert.equal(activeDelegation([signed(), revoke], QN), undefined);
    const forged = { ...signed({ ts: '2026-12-03T12:00:00.000Z' }), signature: 'f'.repeat(64) };
    assert.equal(activeDelegation([signed(), forged], QN), undefined);
    assert.equal(activeDelegation([signed({ by: 'worker-7' })], QN), undefined);
  });
  test('unkeyed mode inherits a label-matching row only', () => {
    const q = { ...QN, key: undefined };
    assert.equal(activeDelegation([signed({ key: undefined })], q)?.by, 'alice');
    assert.equal(activeDelegation([signed({ key: undefined, by: 'w' })], q), undefined);
  });
});
