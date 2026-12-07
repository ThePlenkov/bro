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

test('strips private workspace runtime deps — the bro-msah5 leak shape', () => {
  const pkg = {
    dependencies: {
      '@broject/core': '^0.3.1',
      '@broject/mesh': '^0.3.1',
      '@broject/query': '^0.3.1',
      acp: '^1',
    },
  };
  const privatePkgs = new Set(['@broject/mesh', '@broject/query']);
  stripUnresolvableBrojectDeps(pkg, name => privatePkgs.has(name));
  assert.deepEqual(pkg.dependencies, { '@broject/core': '^0.3.1', acp: '^1' });
});

test('keeps public workspace runtime deps — published packages stay resolvable', () => {
  const pkg = { dependencies: { '@broject/core': '^0.3.1', '@broject/brose': '^0.3.1' } };
  stripUnresolvableBrojectDeps(pkg, () => false);
  assert.deepEqual(pkg.dependencies, { '@broject/core': '^0.3.1', '@broject/brose': '^0.3.1' });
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
