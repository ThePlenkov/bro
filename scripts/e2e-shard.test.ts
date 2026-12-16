import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseShardSpec, selectShard } from '../packages/cli/scripts/test-selection.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliSrc = join(repoRoot, 'packages', 'cli', 'src');

describe('e2e shard selection', () => {
  it('assigns files round-robin by sorted index', () => {
    const files = ['a', 'b', 'c', 'd', 'e'];

    assert.deepEqual(selectShard(files, { index: 1, total: 2 }), ['a', 'c', 'e']);
    assert.deepEqual(selectShard(files, { index: 2, total: 2 }), ['b', 'd']);
    assert.deepEqual(selectShard(files, undefined), files);
  });

  it('covers every real cli e2e file exactly once for shard counts 1 through 5', () => {
    const files = readdirSync(cliSrc, { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.e2e.test.ts') || name.endsWith('.e2e.test.tsx'))
      .sort((a, b) => a.localeCompare(b));
    assert.ok(files.length > 0, 'expected cli e2e files to exist');

    for (let total = 1; total <= 5; total += 1) {
      const seen = new Map<string, number>();
      let selected = 0;
      for (let index = 1; index <= total; index += 1) {
        for (const file of selectShard(files, { index, total })) {
          selected += 1;
          seen.set(file, (seen.get(file) ?? 0) + 1);
        }
      }
      assert.equal(selected, files.length, `shard count ${total}`);
      assert.equal(seen.size, files.length, `shard count ${total}`);
      for (const file of files) {
        assert.equal(seen.get(file), 1, `${file} in shard count ${total}`);
      }
    }
  });

  it('parses the 1-based k/n form and rejects invalid input loudly', () => {
    assert.deepEqual(parseShardSpec({ BRO_E2E_SHARD: '2/4' }), { index: 2, total: 4 });
    assert.equal(parseShardSpec({}), undefined);
    assert.equal(parseShardSpec({ BRO_E2E_SHARD: '' }), undefined);
    assert.throws(() => parseShardSpec({ BRO_E2E_SHARD: '0/4' }), /Invalid BRO_E2E_SHARD/);
    assert.throws(() => parseShardSpec({ BRO_E2E_SHARD: '5/4' }), /Invalid BRO_E2E_SHARD/);
    assert.throws(() => parseShardSpec({ BRO_E2E_SHARD: 'x/4' }), /Invalid BRO_E2E_SHARD/);
  });
});
