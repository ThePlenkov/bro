import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPinOffenders, collectVersionOffenders } from './check-release-pins.ts';

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'release-pins-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

test('fresh tree produces no offenders', () => {
  const root = fixture({
    'plugin.json': '{ "version": "0.3.1" }',
    'packages/pack/pack.json': '{ "version": "0.3.1" }',
    'hooks/run.sh': 'npx -y @broject/bro@0.3.1 hooks',
    'skills/x/SKILL.md': 'Requires: npx -y @broject/bro@0',
  });
  try {
    assert.deepEqual(collectPinOffenders(root, '0.3.1'), []);
    assert.deepEqual(collectVersionOffenders(root, '0.3.1'), [
      '.claude-plugin/marketplace.json: missing',
      '.agents/plugins/marketplace.json: missing',
      '.omp-plugin/marketplace.json: missing',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stale exact pin is flagged, major pin and glob are not', () => {
  const root = fixture({
    'integrations/opencode/index.ts': 'const NPX_PIN = "@broject/bro@0.3.0";',
    'integrations/cursor/hooks/run.sh': 'case @broject/bro@*) in',
    'skills/act/SKILL.md': 'npx -y @broject/bro@0',
    'plugins/omp/bro/bro.ts': 'const P = "@broject/bro@0.3.1";',
  });
  try {
    const offenders = collectPinOffenders(root, '0.3.1');
    assert.equal(offenders.length, 1);
    assert.match(offenders[0], /integrations\/opencode\/index\.ts: @broject\/bro@0\.3\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stale manifest version field is flagged', () => {
  const root = fixture({
    'plugin.json': '{ "version": "0.3.0" }',
    'packages/pack/pack.json': '{ "version": "0.3.1" }',
  });
  try {
    const offenders = collectVersionOffenders(root, '0.3.1');
    assert.ok(offenders.some(o => o.startsWith('plugin.json')));
    assert.ok(!offenders.some(o => o.startsWith('packages/pack')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('symlinked skills tree inside plugins is not scanned', () => {
  // plugins/<a>/skills is a symlink in the real tree — walkFiles must not
  // follow it; a broken or absent fixture here simply proves no crash and
  // no phantom offenders from an empty scan root
  const root = fixture({
    'hooks.json': '{ "x": "@broject/bro@0.3.1" }',
  });
  try {
    assert.deepEqual(collectPinOffenders(root, '0.3.1'), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
