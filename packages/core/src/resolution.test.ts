import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalLockJson, readBroLock, serializeBroLock } from './bro-lock.ts';
import type { EventSlotContract, QuerySlotContract, SlotContract } from './slot-contract.ts';
import {
  defaultBroLockPath,
  emitBroLockResolution,
  type HookOrderHints,
  type ResolutionPlugin,
  resolveBroLock,
  runBroLockSetup,
  SetupResolutionError,
  type SetupResolutionInput,
} from './resolution.ts';
import {
  createDecisionPolicyProjection,
  DECISION_POLICY_PROJECTION_KEY,
  DECISION_POLICY_SCHEMA,
} from './decision-policy.ts';
import {
  createStaticPriorityProjection,
  STATIC_PRIORITY_PROJECTION_KEY,
  STATIC_PRIORITY_TABLE_SCHEMA,
} from './priority-table.ts';
import { readResolutionInputFile } from './resolution-input.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

const QUERY: QuerySlotContract = {
  shape: 'query',
  id: '@broject/search.provider',
  semver: '2.1.0',
  supportedModes: ['single', 'multi'],
  shimMajors: [1],
  merge: 'tagged-union',
  timeoutMs: 1000,
  onError: 'fail-open-with-provenance',
};

const EVENT: EventSlotContract = {
  shape: 'event',
  id: '@broject/event.command.pre',
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['validate', 'transform', 'observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 100,
};

function makeArtifact(
  name: string,
  files: Record<string, string> = { 'index.js': 'export {}\n' }
): {
  path: string;
  treeHash: string;
} {
  const path = tmpDir(`bro-resolution-${name}-`);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(path, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return { path, treeHash: hashPluginTree(path).treeHash };
}

function plugin(
  ref: string,
  slot: string,
  semver = '^2',
  options: {
    origin?: ResolutionPlugin['origin'];
    phases?: ('validate' | 'transform' | 'observe')[];
  } = {}
): ResolutionPlugin {
  const artifact = makeArtifact(ref.slice(1).replace('/', '-'));
  const origin = options.origin ?? {
    type: 'file',
    path: artifact.path,
    treeHash: artifact.treeHash,
  };
  return {
    ref,
    version: '1.0.0',
    origin,
    implements: [
      { slot, semver, ...(options.phases === undefined ? {} : { phases: options.phases }) },
    ],
  };
}

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function activeQueryInput(p: ResolutionPlugin): SetupResolutionInput {
  return input({
    contracts: [QUERY],
    plugins: [p],
    slots: { [QUERY.id]: { mode: 'multi', active: [p.ref] } },
  });
}

function distilledPlugin(
  ref: string,
  artifact: { path: string; treeHash: string }
): ResolutionPlugin {
  return plugin(ref, QUERY.id, '^2', {
    origin: { type: 'distilled', path: artifact.path, treeHash: artifact.treeHash },
  });
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError, `expected SetupResolutionError, got ${err}`);
    return err.diagnostics[0]?.code ?? '';
  }
  assert.fail('expected resolution to fail');
}

test('an unqualified plugin reference fails setup instead of resolving against a default source', () => {
  const unqualified = plugin('@corp/search', QUERY.id);
  unqualified.ref = 'search';
  assert.equal(
    errorCode(() => resolveBroLock(input({ plugins: [unqualified] }))),
    'registry.unqualified_reference'
  );
});

test('plugin references use the BRO-65 namespace and name grammar', () => {
  for (const ref of ['@Broject/search', '@broject/Search', '@broject/search/extra']) {
    const malformed = plugin('@broject/search', QUERY.id);
    malformed.ref = ref;
    assert.equal(
      errorCode(() => resolveBroLock(input({ plugins: [malformed] }))),
      'registry.unqualified_reference',
      ref
    );
  }
});

test('an unqualified active reference without an alias fails setup explicitly', () => {
  const qualified = plugin('@corp/search', QUERY.id);
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY],
          plugins: [qualified],
          slots: { [QUERY.id]: { mode: 'multi', active: ['search'] } },
        })
      )
    ),
    'registry.unqualified_reference'
  );
});

test('zero-plugin resolution emits a valid empty lock and --check is byte-identical modulo generatedAt', () => {
  const dir = tmpDir('bro-resolution-zero-');
  const lockPath = join(dir, 'bro.lock');
  const first = runBroLockSetup(input({}), { lockPath });
  assert.equal(first.outcome, 'written');
  assert.deepEqual(readBroLock(lockPath)?.plugins, {});
  const second = resolveBroLock(
    input({ coreVersion: '0.3.4', generatedAt: '2027-01-01T00:00:00.000Z' })
  );
  const checked = emitBroLockResolution(second, lockPath, { check: true });
  assert.equal(checked.outcome, 'check-ok');
});

test('core catalog events are registered as empty locked hook tables in zero-plugin resolution', () => {
  const result = resolveBroLock(input({}));
  assert.deepEqual(Object.keys(result.lock.hooks).sort(), [
    '@broject/event.command.post',
    '@broject/event.command.pre',
    '@broject/event.gate.post',
    '@broject/event.gate.pre',
    '@broject/event.session.end',
    '@broject/event.session.start',
  ]);
  for (const table of Object.values(result.lock.hooks)) {
    assert.deepEqual(table, { validate: [], transform: [], observe: [] });
  }
});

test('decision role slots are bootstrap-core contracts and may be configured unfilled', () => {
  const result = resolveBroLock(
    input({ slots: { 'decide.router': { mode: 'single', active: [] } } })
  );
  assert.deepEqual(result.lock.slots['decide.router'], {
    mode: 'single',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 1);
});

test('every resolution emits the default empty static priority projection', () => {
  const result = resolveBroLock(input({}));
  const projection = result.lock.projections[STATIC_PRIORITY_PROJECTION_KEY] as {
    schema: string;
    rows: unknown[];
    tableHash: string;
  };
  assert.equal(projection.schema, STATIC_PRIORITY_TABLE_SCHEMA);
  assert.deepEqual(projection.rows, []);
  assert.match(projection.tableHash, /^[0-9a-f]{64}$/);
});

test('every resolution emits the default decision policy projection', () => {
  const result = resolveBroLock(input({}));
  const projection = result.lock.projections[DECISION_POLICY_PROJECTION_KEY] as {
    schema: string;
    metaBudgetRatio: number;
    shadowLogMaxBytes: number;
  };
  assert.equal(projection.schema, DECISION_POLICY_SCHEMA);
  assert.equal(projection.metaBudgetRatio, 0.05);
  assert.equal(projection.shadowLogMaxBytes, 10 * 1024 * 1024);
});

test('a forged decision policy projection fails setup loudly', () => {
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          projections: {
            [DECISION_POLICY_PROJECTION_KEY]: {
              schema: DECISION_POLICY_SCHEMA,
              metaBudgetRatio: 2,
              shadowLogMaxBytes: 1024,
            },
          },
        })
      )
    ),
    'decide.policy_invalid'
  );
});

test('an equal-specificity priority overlap fails setup as decide.priority_conflict', () => {
  const conflictProjection = {
    schema: STATIC_PRIORITY_TABLE_SCHEMA,
    tableHash: '0'.repeat(64),
    rows: [
      { eventType: '@broject/event.command.post', pluginId: '*', severity: 'warn', rank: 1 },
      { eventType: '*', pluginId: 'plugin.a', severity: 'warn', rank: 2 },
    ],
  };
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({ projections: { [STATIC_PRIORITY_PROJECTION_KEY]: conflictProjection } })
      )
    ),
    'decide.priority_conflict'
  );
});

test('an exact core catalog contract declaration dedupes but a redefinition fails setup', () => {
  const exact = resolveBroLock(input({ contracts: [EVENT] }));
  assert.ok(exact.lock.hooks[EVENT.id] !== undefined);
  const redefined = { ...EVENT, timeoutMs: EVENT.timeoutMs + 1 };
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [redefined] }))),
    'contract.duplicate_slot'
  );
  const extended = { ...EVENT, extensionPoint: true } as EventSlotContract;
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [extended] }))),
    'contract.duplicate_slot'
  );
});

test('identical inputs resolve deterministically — canonical bytes match across runs', () => {
  const p = plugin('@broject/search-a', QUERY.id);
  const make = (): SetupResolutionInput =>
    input({
      contracts: [QUERY],
      plugins: [p],
      slots: { [QUERY.id]: { mode: 'multi', active: [p.ref] } },
    });
  const a = resolveBroLock(make());
  const b = resolveBroLock(make());
  assert.equal(canonicalLockJson(a.lock), canonicalLockJson(b.lock));
  assert.equal(serializeBroLock(a.lock), serializeBroLock(b.lock));
});

test('plugin, contract, and slot input iteration order is not resolution semantics', () => {
  const a = plugin('@broject/search-a', QUERY.id);
  const b = plugin('@broject/search-b', QUERY.id);
  const single: QuerySlotContract = { ...QUERY, id: '@broject/single.only' };
  const make = (reverse: boolean): SetupResolutionInput => {
    const contracts = reverse ? [single, QUERY] : [QUERY, single];
    const plugins = reverse ? [b, a] : [a, b];
    const slots = Object.fromEntries(
      reverse
        ? [
            [single.id, { mode: 'multi' as const, active: [] }],
            [QUERY.id, { mode: 'multi' as const, active: [b.ref, a.ref] }],
          ]
        : [
            [QUERY.id, { mode: 'multi' as const, active: [b.ref, a.ref] }],
            [single.id, { mode: 'multi' as const, active: [] }],
          ]
    );
    return input({ contracts, plugins, slots });
  };
  assert.equal(
    canonicalLockJson(resolveBroLock(make(false)).lock),
    canonicalLockJson(resolveBroLock(make(true)).lock)
  );
});

test('step 1 verifies the pinned tree hash and fails fetch.hash_mismatch on tampering', () => {
  const p = plugin('@broject/search-a', QUERY.id);
  writeFileSync(join((p.origin as { path: string }).path, 'sibling.js'), 'tampered\n');
  assert.equal(
    errorCode(() => resolveBroLock(activeQueryInput(p))),
    'fetch.hash_mismatch'
  );
});

test('step 1 leaves registry network fetch to BRO-65 with a structured diagnostic', () => {
  const p = plugin('@broject/search-a', QUERY.id);
  p.origin = { type: 'registry', registry: 'private', source: 'corp', treeHash: '0'.repeat(64) };
  assert.equal(
    errorCode(() => resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }))),
    'fetch.registry_unsupported'
  );
});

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

test('resolution input files fail malformed JSON and malformed plugin shapes structurally', () => {
  const dir = tmpDir('bro-resolution-input-');
  const malformed = join(dir, 'malformed.json');
  writeFileSync(malformed, '{not json');
  assert.equal(
    errorCode(() => readResolutionInputFile(malformed)),
    'config.input_invalid'
  );
  const badPlugins = join(dir, 'bad-plugins.json');
  writeFileSync(badPlugins, JSON.stringify({ plugins: 'not-an-array' }));
  assert.equal(
    errorCode(() => readResolutionInputFile(badPlugins)),
    'config.input_invalid'
  );
  const badOrigin = join(dir, 'bad-origin.json');
  writeFileSync(
    badOrigin,
    JSON.stringify({
      plugins: [{ ref: '@broject/a', version: '1', origin: { type: 'file' }, implements: [] }],
    })
  );
  assert.equal(
    errorCode(() => readResolutionInputFile(badOrigin)),
    'config.input_invalid'
  );
});

test('step 4 accepts the current major and explicit shimMajors, disabling incompatible implementations', () => {
  const current = plugin('@broject/current', QUERY.id, '^2');
  const shim = plugin('@broject/shim', QUERY.id, '^1');
  const incompatible = plugin('@broject/incompatible', QUERY.id, '^3');
  const result = resolveBroLock(
    input({
      contracts: [QUERY],
      plugins: [current, shim, incompatible],
      slots: { [QUERY.id]: { mode: 'multi', active: [current.ref, shim.ref, incompatible.ref] } },
    })
  );
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, [current.ref, shim.ref]);
  const disabled = result.lock.slots[QUERY.id]?.disabled ?? [];
  assert.equal(disabled[0]?.plugin, incompatible.ref);
  assert.equal(disabled[0]?.code, 'resolve.semver_disabled');
});

function policyError(plugins: ResolutionPlugin[], slots: SetupResolutionInput['slots']): string {
  return errorCode(() => resolveBroLock(input({ contracts: [QUERY], plugins, slots })));
}

test('step 5 rejects active-list cardinality and exclusivity violations', () => {
  const a = plugin('@broject/a', QUERY.id);
  const b = plugin('@broject/b', QUERY.id);
  assert.equal(
    policyError([a, b], { [QUERY.id]: { mode: 'single', active: [a.ref, b.ref] } }),
    'config.single_violation'
  );
  assert.equal(
    policyError([a, b], {
      [QUERY.id]: {
        mode: 'multi',
        active: [a.ref, b.ref],
        exclusiveWith: { [a.ref]: [b.ref] },
      },
    }),
    'config.exclusivity_violation'
  );
});

test('step 5 rejects modes the contract does not support', () => {
  const singleOnly: QuerySlotContract = {
    ...QUERY,
    id: '@broject/single.only',
    supportedModes: ['single'],
  };
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [singleOnly],
          plugins: [],
          slots: { [singleOnly.id]: { mode: 'multi', active: [] } },
        })
      )
    ),
    'config.mode_unsupported'
  );
});

test('step 5 keeps absent exclusivity inert and allows an empty active list', () => {
  const a = plugin('@broject/a', QUERY.id);
  const inert = resolveBroLock(
    input({
      contracts: [QUERY],
      plugins: [a],
      slots: {
        [QUERY.id]: {
          mode: 'multi',
          active: [a.ref],
          exclusiveWith: { [a.ref]: ['absent'] },
        },
      },
    })
  );
  assert.deepEqual(inert.lock.slots[QUERY.id]?.active, [a.ref]);
  const empty = resolveBroLock(
    input({ contracts: [QUERY], plugins: [], slots: { [QUERY.id]: { mode: 'multi', active: [] } } })
  );
  assert.deepEqual(empty.lock.slots[QUERY.id]?.active, []);
});

function hookPlugin(
  name: string,
  phases: ('validate' | 'transform' | 'observe')[]
): ResolutionPlugin {
  return plugin(`@broject/${name}`, EVENT.id, '^1', { phases });
}

function eventInput(
  plugins: ResolutionPlugin[],
  order?: Record<string, HookOrderHints>
): SetupResolutionInput {
  return input({
    contracts: [EVENT],
    plugins,
    slots: {
      [EVENT.id]: {
        mode: 'multi',
        active: plugins.map(p => p.ref),
        ...(order === undefined ? {} : { order }),
      },
    },
  });
}

test('step 6 topologically sorts transform hints and breaks ties by active-list position', () => {
  const alpha = hookPlugin('alpha', ['transform', 'validate']);
  const beta = hookPlugin('beta', ['transform']);
  const gamma = hookPlugin('gamma', ['transform', 'observe']);
  const result = resolveBroLock(
    eventInput([alpha, beta, gamma], {
      transform: {
        before: { [beta.ref]: [alpha.ref] },
        after: { [gamma.ref]: [beta.ref] },
      },
    })
  );
  // beta -> alpha and beta -> gamma; alpha/gamma tie at active positions 0/2.
  assert.deepEqual(result.lock.hooks[EVENT.id]?.transform, [beta.ref, alpha.ref, gamma.ref]);
  assert.deepEqual(result.lock.hooks[EVENT.id]?.validate, [alpha.ref]);
  assert.deepEqual(result.lock.hooks[EVENT.id]?.observe, [gamma.ref]);
  assert.deepEqual(result.lock.slots[EVENT.id]?.active, [alpha.ref, beta.ref, gamma.ref]);
});

test('step 6 keeps a total active-order sort when hints are independent', () => {
  const a = hookPlugin('a', ['transform']);
  const b = hookPlugin('b', ['transform']);
  const c = hookPlugin('c', ['transform']);
  const result = resolveBroLock(eventInput([a, b, c]));
  assert.deepEqual(result.lock.hooks[EVENT.id]?.transform, [a.ref, b.ref, c.ref]);
});

test('step 6 fails cycles with hook.order_cycle and names a concrete cycle', () => {
  const a = hookPlugin('a', ['transform']);
  const b = hookPlugin('b', ['transform']);
  try {
    resolveBroLock(
      eventInput([a, b], {
        transform: { before: { [a.ref]: [b.ref], [b.ref]: [a.ref] } },
      })
    );
    assert.fail('expected a cycle');
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError);
    assert.equal(err.diagnostics[0]?.code, 'hook.order_cycle');
    const cycle = err.diagnostics[0]?.details?.cycle;
    assert.ok(Array.isArray(cycle));
    assert.equal((cycle as string[]).length >= 3, true);
  }
});

test('step 6 rejects unknown hint plugins, non-transform phases, and dead phase hints', () => {
  const a = hookPlugin('a', ['transform']);
  const absent = '@broject/absent';
  assert.equal(
    errorCode(() =>
      resolveBroLock(eventInput([a], { transform: { before: { [a.ref]: [absent] } } }))
    ),
    'hook.order_unknown_plugin'
  );
  assert.equal(
    errorCode(() => resolveBroLock(eventInput([a], { transform: { before: { [absent]: [] } } }))),
    'hook.order_unknown_plugin'
  );
  assert.equal(
    errorCode(() => resolveBroLock(eventInput([a], { observe: { before: {} } }))),
    'hook.order_unknown_phase'
  );
  const validateOnly = hookPlugin('validate-only', ['validate']);
  const transform = hookPlugin('transform', ['transform']);
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        eventInput([validateOnly, transform], {
          transform: { before: { [validateOnly.ref]: [transform.ref] } },
        })
      )
    ),
    'hook.order_phase_not_implemented'
  );
});

test('plugin facts that legislate mode, ordering, exclusivity, or removal fail setup', () => {
  const p = plugin('@broject/naughty', QUERY.id);
  (p.implements[0] as unknown as Record<string, unknown>).before = ['@broject/other'];
  assert.equal(
    errorCode(() => resolveBroLock(activeQueryInput(p))),
    'plugin.legislative_fact'
  );
});

test('aliases expand active references and ordering hints into the locked qualified table', () => {
  const a = hookPlugin('alpha', ['transform']);
  const b = hookPlugin('beta', ['transform']);
  const result = resolveBroLock(
    input({
      contracts: [EVENT],
      plugins: [a, b],
      aliases: { alpha: a.ref, beta: b.ref },
      slots: {
        [EVENT.id]: {
          mode: 'multi',
          active: ['alpha', 'beta'],
          order: { transform: { before: { beta: ['alpha'] } } },
        },
      },
    })
  );
  assert.deepEqual(result.lock.slots[EVENT.id]?.active, [a.ref, b.ref]);
  assert.deepEqual(result.lock.hooks[EVENT.id]?.transform, [b.ref, a.ref]);
  assert.deepEqual(result.lock.aliases, { alpha: a.ref, beta: b.ref });
});

test('aliases deduplicate after expansion and dangling targets fail setup', () => {
  const p = plugin('@broject/search-a', QUERY.id);
  const result = resolveBroLock(
    input({
      contracts: [QUERY],
      plugins: [p],
      aliases: { search: p.ref },
      slots: { [QUERY.id]: { mode: 'multi', active: ['search', p.ref] } },
    })
  );
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, [p.ref]);
  assert.equal(
    errorCode(() => resolveBroLock(input({ aliases: { missing: '@broject/absent' } }))),
    'registry.alias_dangling'
  );
  assert.equal(
    errorCode(() => resolveBroLock(input({ aliases: { missing: '@broject/absent.slot' } }))),
    'registry.alias_dangling'
  );
});

test('alias targets must be fully qualified plugin refs or slot ids', () => {
  const p = plugin('@broject/search', QUERY.id);
  const targets = [
    'search',
    '@broject',
    '@broject/',
    '@/search',
    '@broject/search/extra',
    '@Broject/search',
    '@broject/Search',
  ];
  for (const target of targets) {
    assert.equal(
      errorCode(() =>
        resolveBroLock(input({ contracts: [QUERY], plugins: [p], aliases: { search: target } }))
      ),
      'registry.alias_dangling',
      target
    );
  }
});

test('alias chains are forbidden because targets must be qualified', () => {
  const p = plugin('@broject/search', QUERY.id);
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY],
          plugins: [p],
          aliases: { search: 'finder', finder: p.ref },
        })
      )
    ),
    'registry.alias_dangling'
  );
});

test('a qualified alias key cannot silently rebind an existing reference', () => {
  const p = plugin('@broject/search', QUERY.id);
  const other = plugin('@broject/other-search', QUERY.id);
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY],
          plugins: [p, other],
          aliases: { [p.ref]: other.ref },
        })
      )
    ),
    'registry.alias_collision'
  );
});

test('slot aliases expand to the qualified locked slot and the alias table is byte ordered', () => {
  const p = plugin('@broject/search', QUERY.id);
  const result = resolveBroLock(
    input({
      contracts: [QUERY],
      plugins: [p],
      aliases: { zeta: p.ref, alpha: p.ref, 'search.provider': QUERY.id },
      slots: { 'search.provider': { mode: 'multi', active: ['alpha'] } },
    })
  );
  assert.deepEqual(Object.keys(result.lock.slots), [QUERY.id]);
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, [p.ref]);
  assert.deepEqual(Object.keys(result.lock.aliases), ['alpha', 'search.provider', 'zeta']);
});

test('aliases do not create trust for quarantined distilled targets', () => {
  const artifact = makeArtifact('aliased-distilled');
  const p = distilledPlugin('@broject/distilled-search', artifact);
  const result = resolveBroLock(
    input({
      contracts: [QUERY],
      plugins: [p],
      aliases: { distilled: p.ref },
      slots: { [QUERY.id]: { mode: 'multi', active: ['distilled'] } },
    }),
    { approvalStorePath: join(tmpDir('bro-alias-no-approvals-'), 'approved-distilled.json') }
  );
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, []);
  assert.equal(result.lock.slots[QUERY.id]?.disabled[0]?.code, 'trust.distilled_quarantined');
});

test('slot aliases colliding with qualified keys and exclusivity key collisions fail loudly', () => {
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY],
          aliases: { 'search.provider': QUERY.id },
          slots: {
            'search.provider': { mode: 'multi', active: [] },
            [QUERY.id]: { mode: 'multi', active: [] },
          },
        })
      )
    ),
    'config.duplicate_slot'
  );
  const a = plugin('@broject/a', QUERY.id);
  const b = plugin('@broject/b', QUERY.id);
  assert.equal(
    errorCode(() =>
      resolveBroLock(
        input({
          contracts: [QUERY],
          plugins: [a, b],
          aliases: { alpha: a.ref },
          slots: {
            [QUERY.id]: {
              mode: 'multi',
              active: [a.ref, b.ref],
              exclusiveWith: { [a.ref]: [], alpha: [b.ref] },
            },
          },
        })
      )
    ),
    'config.exclusivity_violation'
  );
});

test('--check fails when canonical content differs, ignoring only generatedAt', () => {
  const dir = tmpDir('bro-resolution-check-');
  const lockPath = join(dir, 'bro.lock');
  const first = runBroLockSetup(input({}), { lockPath });
  assert.equal(first.outcome, 'written');
  assert.equal(
    errorCode(() =>
      emitBroLockResolution(resolveBroLock(input({ coreVersion: '9.9.9' })), lockPath, {
        check: true,
      })
    ),
    'lockfile.check_failed'
  );
  assert.equal(
    errorCode(() =>
      emitBroLockResolution(resolveBroLock(input({ coreVersion: '9.9.9' })), lockPath, {
        check: true,
        dryRun: true,
      })
    ),
    'lockfile.check_failed'
  );
  const later = resolveBroLock(
    input({ coreVersion: '0.3.4', generatedAt: '2030-01-01T00:00:00.000Z' })
  );
  assert.equal(emitBroLockResolution(later, lockPath, { check: true }).outcome, 'check-ok');
});

test('unknown projection keys are preserved verbatim across setups while fresh outputs replace their own key', () => {
  const dir = tmpDir('bro-resolution-projections-');
  const lockPath = join(dir, 'bro.lock');
  const firstPriority = createStaticPriorityProjection([]);
  const secondPriority = createStaticPriorityProjection([
    { eventType: '*', pluginId: '*', severity: '*', rank: 100 },
  ]);
  runBroLockSetup(
    input({
      projections: { 'bro-68.priorityTable': firstPriority, 'bro-99.unknown': { keep: true } },
    }),
    { lockPath }
  );
  const second = runBroLockSetup(
    input({ projections: { 'bro-68.priorityTable': secondPriority } }),
    {
      lockPath,
    }
  );
  assert.deepEqual(second.lock.projections, {
    'bro-68.decisionPolicy': createDecisionPolicyProjection(),
    'bro-68.priorityTable': secondPriority,
    'bro-69.skillIndex': { schema: 'bro.skill-index.v1', index: [], skills: [] },
    'bro-99.unknown': { keep: true },
  });
});

test('the default lock path belongs to the current linked worktree, not the main checkout', () => {
  const root = tmpDir('bro-worktree-lock-');
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  mkdirSync(main, { recursive: true });
  execFileSync('git', ['init'], { cwd: main, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bro@example.com'], { cwd: main });
  execFileSync('git', ['config', 'user.name', 'bro test'], { cwd: main });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: main, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'linked', linked], { cwd: main, stdio: 'ignore' });
  assert.equal(defaultBroLockPath(linked), join(linked, '.bro', 'bro.lock'));
});

test('plugin tree faults surface as structured setup diagnostics', () => {
  const p = plugin('@broject/search-a', QUERY.id);
  const path = (p.origin as { path: string }).path;
  writeFileSync(join(path, 'bad\nname.txt'), 'x');
  try {
    resolveBroLock(input({ contracts: [QUERY], plugins: [p], slots: {} }));
    assert.fail('expected plugin.path_invalid');
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError);
    assert.equal(err.diagnostics[0]?.code, 'plugin.path_invalid');
    assert.equal(err.diagnostics[0]?.plugin, p.ref);
  }
});
