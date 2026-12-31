import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SlotContract } from './slot-contract.ts';
import { readResolutionInputFile } from './resolution-input.ts';
import {
  activeQueryInput,
  distilledPlugin,
  makeResolutionArtifact as makeArtifact,
  resolutionErrorCode as errorCode,
  resolutionInput as input,
  resolutionTestPlugin as plugin,
  TEST_EVENT_CONTRACT as EVENT,
} from './resolution-testkit.ts';
import { TEST_QUERY_CONTRACT as QUERY } from './test-contracts.ts';
import { resolveBroLock, type ResolutionPlugin } from './resolution.ts';
import { tmpDir } from './testtmp.ts';

test('verified-tier signatures are behind the verifier seam; absence is a structured not-implemented failure', () => {
  const artifact = makeArtifact('verified');
  const p = plugin('@broject/search-a', QUERY.id, '^2', {
    origin: {
      type: 'registry',
      registry: 'official',
      source: 'official',
      artifactPath: artifact.path,
      treeHash: artifact.treeHash,
      signature: 'sig',
    },
  });
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }))),
    'fetch.signature_unimplemented'
  );
  assert.equal(
    errorCode(() =>
      resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }), {
        signatureVerifier: {
          verifyVerifiedSignature: () => ({ ok: false, reason: 'bad signature' }),
        },
      })
    ),
    'fetch.signature_invalid'
  );
});

test('step 2 assigns trust tiers from origin, including explicit untrusted installs', () => {
  const contracts: SlotContract[] = [QUERY];
  const rows = [
    ['official', 'verified'],
    ['private', 'org'],
    ['wild', 'untrusted'],
  ] as const;
  const plugins = rows.map(([registry, _tier], index) => {
    const artifact = makeArtifact(`tier-${registry}`);
    return plugin(`@broject/p${index}`, QUERY.id, '^2', {
      origin: {
        type: 'registry',
        registry,
        source: registry,
        artifactPath: artifact.path,
        treeHash: artifact.treeHash,
        signature: 'sig',
      },
    });
  });
  const verifier = { verifyVerifiedSignature: () => ({ ok: true }) as const };
  const result = resolveBroLock(input({ contracts, plugins, slots: {} }), {
    signatureVerifier: verifier,
  });
  assert.deepEqual(
    rows.map(
      ([_registry, _tier], index) => result.lock.plugins[`@broject/p${index}`]?.trustTier ?? ''
    ),
    rows.map(([_registry, tier]) => tier)
  );
  const localArtifact = makeArtifact('local-untrusted');
  const untrusted = plugin('@broject/u', QUERY.id, '^2', {
    origin: {
      type: 'file',
      path: localArtifact.path,
      treeHash: localArtifact.treeHash,
      untrusted: true,
    },
  });
  const explicit = resolveBroLock(input({ contracts, plugins: [untrusted], slots: {} }));
  assert.equal(explicit.lock.plugins['@broject/u']?.trustTier, 'untrusted');
});

test('step 2 assigns core, local, and distilled tiers purely from origin facts', () => {
  const rows = [
    ['core', { type: 'core' }],
    ['local', { type: 'file' }],
    ['distilled', { type: 'distilled' }],
  ] as const;
  const plugins = rows.map(([tier, kind], index) => {
    const artifact = makeArtifact(`tier-${tier}`);
    const base = { path: artifact.path, treeHash: artifact.treeHash };
    const origin = (
      kind.type === 'core' ? { type: 'core', path: artifact.path } : { ...kind, ...base }
    ) as ResolutionPlugin['origin'];
    return plugin(`@broject/t${index}`, QUERY.id, '^2', { origin });
  });
  const result = resolveBroLock(input({ contracts: [QUERY], plugins, slots: {} }), {
    approvalStorePath: join(tmpDir('bro-tier-approvals-'), 'approved-distilled.json'),
  });
  assert.deepEqual(
    rows.map((_row, index) => result.lock.plugins[`@broject/t${index}`]?.trustTier ?? ''),
    rows.map(([tier]) => tier)
  );
});

test('core artifacts are measured, not pin-verified, and pass the tier gate unconditionally', () => {
  const artifact = makeArtifact('core-shipped');
  const p = plugin('@broject/core-hooks', EVENT.id, '^1', {
    origin: { type: 'core', path: artifact.path },
    phases: ['transform'],
  });
  p.hostAdapterHooks = ['pre-tool'];
  const result = resolveBroLock(
    input({
      contracts: [EVENT],
      plugins: [p],
      slots: { [EVENT.id]: { mode: 'multi', active: [p.ref] } },
    })
  );
  const locked = result.lock.plugins[p.ref];
  assert.equal(locked?.trustTier, 'core');
  assert.equal(locked?.treeHash, artifact.treeHash);
  assert.deepEqual(result.lock.slots[EVENT.id]?.active, [p.ref]);
  // a core artifact filling an event slot produces no tier diagnostic.
  assert.deepEqual(result.diagnostics, []);
});

function registryPlugin(
  ref: string,
  registry: 'official' | 'private' | 'wild',
  artifact: { path: string; treeHash: string },
  extra: Record<string, unknown> = {}
): ResolutionPlugin {
  return plugin(ref, QUERY.id, '^2', {
    origin: {
      type: 'registry',
      registry,
      source: registry,
      artifactPath: artifact.path,
      treeHash: artifact.treeHash,
      ...extra,
    } as ResolutionPlugin['origin'],
  });
}

function lockTiers(result: ReturnType<typeof resolveBroLock>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(result.lock.plugins).map(([ref, row]) => [ref, row.trustTier])
  );
}

const passingVerifier = { verifyVerifiedSignature: () => ({ ok: true }) as const };

test('the same bytes resolve to different tiers by install origin — content never grants verified', () => {
  const shared = makeArtifact('shared-bytes');
  const official = registryPlugin('@broject/off', 'official', shared, { signature: 'sig' });
  // a wild artifact waving a signature field around changes nothing:
  // bytes alone never grant verified.
  const wild = registryPlugin('@broject/wild', 'wild', shared, { signature: 'sig' });
  const result = resolveBroLock(
    input({ contracts: [QUERY], plugins: [official, wild], slots: {} }),
    { signatureVerifier: passingVerifier }
  );
  assert.deepEqual(lockTiers(result), {
    '@broject/off': 'verified',
    '@broject/wild': 'untrusted',
  });
});

test('an explicit --untrusted official-registry install is untrusted despite verified bytes', () => {
  const shared = makeArtifact('flagged-bytes');
  const flagged = registryPlugin('@broject/flagged', 'official', shared, {
    signature: 'sig',
    untrusted: true,
  });
  const result = resolveBroLock(input({ contracts: [QUERY], plugins: [flagged], slots: {} }));
  assert.equal(result.lock.plugins['@broject/flagged']?.trustTier, 'untrusted');
});

test('manifest-claimed tier fields are inert and cannot negotiate or escalate', () => {
  const artifact = makeArtifact('claimed-bytes');
  const claimed = plugin('@broject/claimed', QUERY.id, '^2', {
    origin: { type: 'file', path: artifact.path, treeHash: artifact.treeHash },
  }) as ResolutionPlugin & { trustTier?: string; tier?: string };
  claimed.trustTier = 'core';
  claimed.tier = 'verified';
  const result = resolveBroLock(input({ contracts: [QUERY], plugins: [claimed], slots: {} }));
  assert.equal(result.lock.plugins['@broject/claimed']?.trustTier, 'local');
});

test('external JSON input can never mint the core tier', () => {
  // BRO-66: core means "shipped inside bro" — file- or repo-carried input
  // is external data, so a core origin declaration must fail structurally
  // instead of laundering a filesystem tree into the unconditional tier.
  const artifact = makeArtifact('core-input-file');
  const dir = tmpDir('bro-core-input-');
  const inputPath = join(dir, 'input.json');
  writeFileSync(
    inputPath,
    JSON.stringify({
      coreVersion: '0.3.4',
      plugins: [
        {
          ref: '@broject/core-file',
          version: '1.0.0',
          origin: { type: 'core', path: artifact.path },
          implements: [{ slot: QUERY.id, semver: '^2' }],
        },
      ],
      slots: {},
    })
  );
  assert.equal(
    errorCode(() => readResolutionInputFile(inputPath)),
    'config.input_invalid'
  );
});

test('a type-confused core origin carrying untrusted degrades downward', () => {
  // only type-abusing callers can produce this shape, but if they do the
  // explicit untrusted fact wins — conflicting facts never resolve upward.
  const artifact = makeArtifact('confused-core');
  const p = plugin('@broject/confused', QUERY.id, '^2', {
    origin: { type: 'core', path: artifact.path, untrusted: true } as ResolutionPlugin['origin'],
  });
  const result = resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }));
  assert.equal(result.lock.plugins['@broject/confused']?.trustTier, 'untrusted');
});

test('an origin mapping to no tier aborts setup instead of defaulting upward', () => {
  const artifact = makeArtifact('unmapped-origin');
  const p = plugin('@broject/unmapped', QUERY.id, '^2', {
    origin: {
      type: 'registry',
      registry: 'rogue',
      source: 'rogue',
      artifactPath: artifact.path,
      treeHash: artifact.treeHash,
    } as unknown as ResolutionPlugin['origin'],
  });
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }))),
    'trust.origin_unmapped'
  );
});

test('step 3 denies untrusted artifacts event slots and host-adapter hooks', () => {
  const artifact = makeArtifact('untrusted-event');
  const p = plugin('@broject/hooks', EVENT.id, '^1', {
    origin: {
      type: 'file',
      path: artifact.path,
      treeHash: artifact.treeHash,
      untrusted: true,
    },
    phases: ['transform'],
  });
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [EVENT],
          plugins: [p],
          slots: { [EVENT.id]: { mode: 'multi', active: [p.ref] } },
        })
      )
    ),
    'trust.tier_denied'
  );

  const q = plugin('@broject/hosty', QUERY.id);
  q.hostAdapterHooks = ['pre-tool'];
  (q.origin as { untrusted?: boolean }).untrusted = true;
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [QUERY], plugins: [q], slots: {} }))),
    'trust.tier_denied'
  );
});

test('step 3 passes verified, org, and local artifacts through event slots', () => {
  const rows = [
    ['verified', 'official'],
    ['org', 'private'],
    ['local', null],
  ] as const;
  for (const [tier, registry] of rows) {
    const artifact = makeArtifact(`gate-${tier}`);
    const origin =
      registry === null
        ? { type: 'file' as const, path: artifact.path, treeHash: artifact.treeHash }
        : {
            type: 'registry' as const,
            registry,
            source: registry,
            artifactPath: artifact.path,
            treeHash: artifact.treeHash,
            signature: 'sig',
          };
    const p = plugin(`@broject/${tier}-hooks`, EVENT.id, '^1', {
      origin,
      phases: ['transform'],
    });
    const result = resolveBroLock(
      input({
        contracts: [EVENT],
        plugins: [p],
        slots: { [EVENT.id]: { mode: 'multi', active: [p.ref] } },
      }),
      { signatureVerifier: passingVerifier }
    );
    assert.deepEqual(result.lock.slots[EVENT.id]?.active, [p.ref], tier);
    assert.equal(result.lock.plugins[p.ref]?.trustTier, tier);
  }
});

test('step 3 is all-or-nothing: an untrusted artifact declaring any event slot is denied entirely', () => {
  const artifact = makeArtifact('untrusted-mixed');
  const p = plugin('@broject/mixed', QUERY.id, '^2', {
    origin: {
      type: 'file',
      path: artifact.path,
      treeHash: artifact.treeHash,
      untrusted: true,
    },
  });
  p.implements.push({ slot: EVENT.id, semver: '^1', phases: ['transform'] });
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY, EVENT],
          plugins: [p],
          slots: { [QUERY.id]: { mode: 'multi', active: [p.ref] } },
        })
      )
    ),
    'trust.tier_denied'
  );

  const queryOnly = plugin('@broject/query-only', QUERY.id, '^2', {
    origin: {
      type: 'file',
      path: artifact.path,
      treeHash: artifact.treeHash,
      untrusted: true,
    },
  });
  const allowed = resolveBroLock(activeQueryInput(queryOnly));
  assert.deepEqual(allowed.lock.slots[QUERY.id]?.active, [queryOnly.ref]);
});

test('step 3 quarantines unapproved distilled artifacts with a warning and disabled lock entry', () => {
  const artifact = makeArtifact('distilled');
  const p = distilledPlugin('@broject/distilled-search', artifact);
  const result = resolveBroLock(activeQueryInput(p), {
    approvalStorePath: join(tmpDir('bro-no-approvals-'), 'approved-distilled.json'),
  });
  assert.equal(result.diagnostics[0]?.code, 'trust.distilled_quarantined');
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, []);
  assert.equal(result.lock.slots[QUERY.id]?.disabled[0]?.code, 'trust.distilled_quarantined');
  assert.equal(result.summary.slotsUnfilled, 1);
});

test('an exact approved distilled tree hash passes the quarantine gate', () => {
  const artifact = makeArtifact('approved-distilled');
  const storeDir = tmpDir('bro-approvals-');
  const p = distilledPlugin('@broject/distilled-search', artifact);
  for (const approvedAt of ['2026-01-01T00:00:00.123456789Z', '0000-02-29t00:00:00.123456789z']) {
    writeFileSync(
      join(storeDir, 'approved-distilled.json'),
      JSON.stringify({
        schema: 'bro.approved-distilled.v1',
        approvals: {
          [artifact.treeHash]: { approvedAt, approvedBy: 'operator', source: 'run-1' },
        },
      })
    );
    const result = resolveBroLock(activeQueryInput(p), {
      approvalStorePath: join(storeDir, 'approved-distilled.json'),
    });
    assert.deepEqual(result.lock.slots[QUERY.id]?.active, [p.ref]);
    assert.deepEqual(result.diagnostics, []);
  }
});

test('approval entries without the owned approval record shape do not approve artifacts', () => {
  const artifact = makeArtifact('invalid-approval-distilled');
  const storeDir = tmpDir('bro-invalid-approvals-');
  const approvalPath = join(storeDir, 'approved-distilled.json');
  const p = distilledPlugin('@broject/distilled-search', artifact);
  for (const record of [
    null,
    {},
    { approvedAt: 'now', approvedBy: 'u', source: 's' },
    { approvedAt: '2024-02-30T00:00:00Z', approvedBy: 'u', source: 's' },
  ]) {
    writeFileSync(
      approvalPath,
      JSON.stringify({
        schema: 'bro.approved-distilled.v1',
        approvals: { [artifact.treeHash]: record },
      })
    );
    const result = resolveBroLock(activeQueryInput(p), { approvalStorePath: approvalPath });
    assert.equal(result.diagnostics[0]?.code, 'trust.approval_store_invalid');
    assert.equal(result.diagnostics[1]?.code, 'trust.distilled_quarantined');
    assert.deepEqual(result.lock.slots[QUERY.id]?.active, []);
  }
});
