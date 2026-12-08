import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripUnresolvableBrojectDeps } from './pack-cli-core.ts';

test('strips every @broject devDependency regardless of privacy', () => {
  const pkg = {
    devDependencies: { '@broject/core': '^0.3.1', '@broject/mesh': '^0.3.1', typescript: '^5' },
  };
  stripUnresolvableBrojectDeps(pkg, () => false);
  assert.deepEqual(pkg.devDependencies, { typescript: '^5' });
});

test('strips every workspace runtime dep, private or public — the release-window ETARGET shape', () => {
  const pkg = {
    dependencies: {
      '@broject/act': '^0.3.2',
      '@broject/core': '^0.3.2',
      '@broject/mesh': '^0.3.2',
      acp: '^1',
    },
  };
  const workspacePkgs = new Set(['@broject/act', '@broject/core', '@broject/mesh']);
  stripUnresolvableBrojectDeps(pkg, name => workspacePkgs.has(name));
  assert.deepEqual(pkg.dependencies, { acp: '^1' });
});

test('keeps @broject deps that do not resolve to a workspace package', () => {
  const pkg = { dependencies: { '@broject/external-only': '^1' } };
  stripUnresolvableBrojectDeps(pkg, () => false);
  assert.deepEqual(pkg.dependencies, { '@broject/external-only': '^1' });
});

test('never touches non-broject deps', () => {
  const pkg = { dependencies: { react: '^19' }, devDependencies: { vitest: '^3' } };
  stripUnresolvableBrojectDeps(pkg, () => true);
  assert.deepEqual(pkg.dependencies, { react: '^19' });
  assert.deepEqual(pkg.devDependencies, { vitest: '^3' });
});

test('tolerates missing dependency blocks', () => {
  assert.doesNotThrow(() => stripUnresolvableBrojectDeps({}, () => true));
});
