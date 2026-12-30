import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createEmptyLock,
  writeBroLockAtomic,
  type BroLock,
  type LockedPlugin,
} from './bro-lock.ts';
import {
  configDriftDiagnostic,
  PluginIntegrityError,
  verifyPluginFileIntegrity,
  verifyPluginTreeIntegrity,
  verifyRuntimeLock,
} from './runtime-integrity.ts';
import { IoNotRegularFileError, ioReadRegularFileBytes } from './io.ts';
import { resolveBroLock } from './resolution.ts';
import { validateBroLockShape } from './runtime-lock-shape.ts';
import type { QuerySlotContract } from './slot-contract.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

function makePlugin(): { root: string; locked: LockedPlugin } {
  const root = tmpDir('bro-runtime-plugin-');
  mkdirSync(join(root, 'lib'), { recursive: true });
  writeFileSync(join(root, 'index.js'), 'export {}\n');
  writeFileSync(join(root, 'lib', 'helper.js'), 'export const answer = 42\n');
  writeFileSync(join(root, 'bin.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const tree = hashPluginTree(root);
  return {
    root,
    locked: {
      version: '1.0.0',
      origin: root,
      trustTier: 'local',
      treeHash: tree.treeHash,
      manifest: tree.entries,
    },
  };
}

function assertIntegrityFailure(
  fn: () => unknown,
  reason: string,
  path?: string
): PluginIntegrityError {
  let seen: PluginIntegrityError | undefined;
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof PluginIntegrityError);
    assert.equal(err.code, 'lockfile.integrity_mismatch');
    assert.equal(err.reason, reason);
    if (path !== undefined) assert.equal(err.path, path);
    assert.equal(err.diagnostic.plugin, '@test/plugin');
    seen = err;
    return true;
  });
  assert.ok(seen !== undefined);
  return seen;
}

test('a valid plugin tree verifies positively with its locked treeHash and manifest', () => {
  const { root, locked } = makePlugin();
  const verified = verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root });
  assert.equal(verified.treeHash, locked.treeHash);
  assert.deepEqual(verified.manifest, locked.manifest);
});

test('a valid manifest file verifies hash-on-read and returns the verified bytes', () => {
  const { root, locked } = makePlugin();
  const verified = verifyPluginFileIntegrity({
    pluginRef: '@test/plugin',
    locked,
    root,
    path: 'lib/helper.js',
  });
  assert.equal(verified.contents.toString('utf8'), 'export const answer = 42\n');
  assert.equal(verified.mode, '644');
  assert.equal(verified.sha256, locked.manifest.find(row => row.path === 'lib/helper.js')?.sha256);
});

test('the io seam refuses a final symlink instead of following it during the read', () => {
  const root = tmpDir('bro-runtime-io-symlink-');
  writeFileSync(join(root, 'target.js'), 'export {}\n');
  symlinkSync(join(root, 'target.js'), join(root, 'link.js'));
  assert.throws(
    () => ioReadRegularFileBytes(join(root, 'link.js')),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      Object.getOwnPropertyDescriptor(err, 'code')?.value === 'ELOOP'
  );
});

test('the io seam rejects a non-regular opened file without reading it', () => {
  const root = tmpDir('bro-runtime-io-kind-');
  assert.throws(() => ioReadRegularFileBytes(root), IoNotRegularFileError);
});

test('a tampered entrypoint refuses the whole plugin load', () => {
  const { root, locked } = makePlugin();
  writeFileSync(join(root, 'index.js'), 'export const tampered = true\n');
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked, root }),
    'sha256',
    'index.js'
  );
});

test('a tampered sibling file refuses the whole plugin load', () => {
  const { root, locked } = makePlugin();
  writeFileSync(join(root, 'lib', 'helper.js'), 'export const answer = 43\n');
  const err = assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'sha256',
    'lib/helper.js'
  );
  assert.equal(
    err.diagnostic.details?.expected,
    locked.manifest.find(row => row.path === 'lib/helper.js')?.sha256
  );
});

test('a missing manifest file refuses the load with file provenance', () => {
  const { root, locked } = makePlugin();
  rmSync(join(root, 'lib', 'helper.js'));
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'missing',
    'lib/helper.js'
  );
});

test('an extra file in the tree refuses the load even before it is imported', () => {
  const { root, locked } = makePlugin();
  writeFileSync(join(root, 'lib', 'added-after-setup.js'), 'export {}\n');
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'unexpected',
    'lib/added-after-setup.js'
  );
});

test('an executable-mode change refuses the load without any content change', () => {
  const { root, locked } = makePlugin();
  chmodSync(join(root, 'bin.sh'), 0o644);
  const err = assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'mode',
    'bin.sh'
  );
  assert.deepEqual(err.diagnostic.details, { reason: 'mode', expected: '755', actual: '644' });
});

test('loading a dynamically imported file absent from the manifest is an integrity failure', () => {
  const { root, locked } = makePlugin();
  writeFileSync(join(root, 'lib', 'dynamic.js'), 'export {}\n');
  assertIntegrityFailure(
    () =>
      verifyPluginFileIntegrity({
        pluginRef: '@test/plugin',
        locked,
        root,
        path: 'lib/dynamic.js',
      }),
    'unlisted',
    'lib/dynamic.js'
  );
});

test('a traversal-shaped request is refused before any filesystem read', () => {
  const { root, locked } = makePlugin();
  assertIntegrityFailure(
    () =>
      verifyPluginFileIntegrity({ pluginRef: '@test/plugin', locked, root, path: '../outside.js' }),
    'path_invalid',
    '../outside.js'
  );
});

test('a symlink replacing a manifest parent directory is refused without traversal', () => {
  const { root, locked } = makePlugin();
  rmSync(join(root, 'lib'), { recursive: true });
  symlinkSync(join(root, 'index.js'), join(root, 'lib'));
  assertIntegrityFailure(
    () =>
      verifyPluginFileIntegrity({ pluginRef: '@test/plugin', locked, root, path: 'lib/helper.js' }),
    'symlink',
    'lib/helper.js'
  );
});

test('a symlink replacing a manifest file is refused without following it', () => {
  const { root, locked } = makePlugin();
  rmSync(join(root, 'lib', 'helper.js'));
  symlinkSync(join(root, 'index.js'), join(root, 'lib', 'helper.js'));
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'symlink',
    'lib/helper.js'
  );
});

test('an internally inconsistent lock treeHash is an integrity failure even when files match', () => {
  const { root, locked } = makePlugin();
  const corrupted = { ...locked, treeHash: '0'.repeat(64) };
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: corrupted, root }),
    'tree_hash'
  );
});

test('manifest divergence ordering uses UTF-8 byte order across the BMP boundary', () => {
  const root = tmpDir('bro-runtime-byte-order-');
  writeFileSync(join(root, '𐀀'), 'actual');
  const missingPath = '￿';
  const locked: LockedPlugin = {
    version: '1.0.0',
    origin: root,
    trustTier: 'local',
    treeHash: '0'.repeat(64),
    manifest: [{ path: missingPath, sha256: '1'.repeat(64), mode: '644' }],
  };
  // UTF-8 byte order puts U+FFFF before astral U+10000; UTF-16 code-unit
  // order would report the astral extra file first instead.
  assertIntegrityFailure(
    () => verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: locked, root }),
    'missing',
    missingPath
  );
});

test('a real setup-time resolution passes runtime shape validation and artifact verification', () => {
  const { root, locked } = makePlugin();
  const contract: QuerySlotContract = {
    shape: 'query',
    id: '@broject/search.provider',
    semver: '2.1.0',
    supportedModes: ['multi'],
    merge: 'tagged-union',
    timeoutMs: 1000,
    onError: 'fail-open-with-provenance',
  };
  const resolved = resolveBroLock({
    coreVersion: '0.3.4',
    generatedAt: '2026-01-01T00:00:00.000Z',
    contracts: [contract],
    plugins: [
      {
        ref: '@test/plugin',
        version: locked.version,
        origin: { type: 'file', path: root, treeHash: locked.treeHash },
        implements: [{ slot: contract.id, semver: '^2' }],
      },
    ],
    slots: { [contract.id]: { mode: 'multi', active: ['@test/plugin'] } },
  });
  assert.deepEqual(validateBroLockShape(resolved.lock), []);
  const runtimePlugin = resolved.lock.plugins['@test/plugin'];
  assert.ok(runtimePlugin !== undefined);
  assert.equal(
    verifyPluginTreeIntegrity({ pluginRef: '@test/plugin', locked: runtimePlugin, root }).treeHash,
    locked.treeHash
  );
});

function writeRuntimeLock(configHashes: BroLock['configHashes'] = {}): {
  dir: string;
  path: string;
} {
  const dir = tmpDir('bro-runtime-lock-');
  const path = join(dir, '.bro', 'bro.lock');
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.configHashes = configHashes;
  writeBroLockAtomic(path, lock);
  return { dir, path };
}

test('a missing lockfile is the zero-plugin state with lockfile.missing and a setup fix', () => {
  const dir = tmpDir('bro-runtime-missing-lock-');
  const verified = verifyRuntimeLock({
    lockPath: join(dir, '.bro', 'bro.lock'),
    recomputeConfigHashes: () => ({}),
  });
  assert.equal(verified.lock, null);
  assert.equal(verified.diagnostics.length, 1);
  assert.equal(verified.diagnostics[0].code, 'lockfile.missing');
  assert.equal(verified.diagnostics[0].fix, 'bro setup');
});

test('a malformed lockfile is invalid, never confused with a valid empty resolution', () => {
  const { path } = writeRuntimeLock();
  writeFileSync(path, '{not json', 'utf8');
  const verified = verifyRuntimeLock({ lockPath: path, recomputeConfigHashes: () => ({}) });
  assert.equal(verified.lock, null);
  assert.equal(verified.diagnostics[0].code, 'lockfile.invalid');
});

test('malformed JSON diagnostics do not copy parser text that can quote the lockfile', () => {
  const { path } = writeRuntimeLock();
  writeFileSync(path, '{"secret":"lockfile-content-marker"', 'utf8');
  const verified = verifyRuntimeLock({ lockPath: path, recomputeConfigHashes: () => ({}) });
  assert.equal(verified.diagnostics[0].code, 'lockfile.invalid');
  assert.equal(verified.diagnostics[0].message.includes('lockfile-content-marker'), false);
  assert.equal(verified.diagnostics[0].message.endsWith('invalid JSON'), true);
});

test('shape diagnostics scrub control characters and bound untrusted lockfile keys', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  const hostileKey = `unknown\n\u001b[31m${'x'.repeat(300)}`;
  Object.defineProperty(lock, hostileKey, { value: true, enumerable: true });
  const dir = tmpDir('bro-runtime-hostile-lock-');
  const path = join(dir, '.bro', 'bro.lock');
  writeBroLockAtomic(path, lock);
  const verified = verifyRuntimeLock({ lockPath: path, recomputeConfigHashes: () => ({}) });
  const message = verified.diagnostics[0].message;
  assert.equal(verified.diagnostics[0].code, 'lockfile.invalid');
  assert.equal(message.includes('\n'), false);
  assert.equal(message.includes('\u001b'), false);
  assert.equal(message.includes('x'.repeat(160)), false);
  assert.equal(message.includes('unknown�'), true);
});

test('a structurally invalid lockfile is rejected by runtime shape validation', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.plugins['@test/plugin'] = {
    version: '1.0.0',
    origin: '/tmp/plugin',
    trustTier: 'local',
    treeHash: '0'.repeat(64),
    manifest: [
      { path: 'z.js', sha256: '1'.repeat(64), mode: '644' },
      { path: 'a.js', sha256: '2'.repeat(64), mode: '644' },
    ],
  };
  const issues = validateBroLockShape(lock);
  assert.equal(
    issues.some(row => row.message.includes('sorted by path bytes')),
    true
  );
});

test('lock shape validation rejects a treeHash inconsistent with its embedded manifest', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.plugins['@test/plugin'] = {
    version: '1.0.0',
    origin: '/tmp/plugin',
    trustTier: 'local',
    treeHash: '0'.repeat(64),
    manifest: [{ path: 'a.js', sha256: '1'.repeat(64), mode: '644' }],
  };
  const issues = validateBroLockShape(lock);
  assert.equal(
    issues.some(row => row.message.includes('tree hash of the embedded manifest')),
    true
  );
});

test('matching recomputed config hashes produce no drift and keep the lock usable', () => {
  const hashes = { global: 'a'.repeat(64), project: 'b'.repeat(64) };
  const { path } = writeRuntimeLock(hashes);
  const verified = verifyRuntimeLock({ lockPath: path, recomputeConfigHashes: () => hashes });
  assert.ok(verified.lock !== null);
  assert.deepEqual(verified.diagnostics, []);
});

test('changed, created, and deleted config hashes produce exactly one config.drift warning', () => {
  const expected = {
    global: 'a'.repeat(64),
    project: 'b'.repeat(64),
  };
  const drift = configDriftDiagnostic(expected, {
    global: '0'.repeat(64),
    local: 'c'.repeat(64),
  });
  assert.equal(drift?.code, 'config.drift');
  assert.equal(drift?.severity, 'warning');
  assert.equal(drift?.fix, 'bro setup');
  assert.deepEqual(drift?.details?.layers, ['global', 'project', 'local']);
});

test('config drift warns but still returns the last locked resolution', () => {
  const expected = { project: 'b'.repeat(64) };
  const { path } = writeRuntimeLock(expected);
  let probes = 0;
  const verified = verifyRuntimeLock({
    lockPath: path,
    recomputeConfigHashes: () => {
      probes += 1;
      return { project: 'd'.repeat(64) };
    },
  });
  assert.equal(probes, 1);
  assert.ok(verified.lock !== null);
  assert.equal(verified.diagnostics.length, 1);
  assert.equal(verified.diagnostics[0].code, 'config.drift');
  assert.equal(verified.diagnostics[0].severity, 'warning');
});

test('a config hash probe failure warns as drift instead of failing the invocation', () => {
  const { path } = writeRuntimeLock({ project: 'b'.repeat(64) });
  const verified = verifyRuntimeLock({
    lockPath: path,
    recomputeConfigHashes: () => {
      throw new Error('unreadable closure');
    },
  });
  assert.ok(verified.lock !== null);
  assert.equal(verified.diagnostics.length, 1);
  assert.equal(verified.diagnostics[0].code, 'config.drift');
  assert.equal(verified.diagnostics[0].details?.probeError, 'unreadable closure');
});
