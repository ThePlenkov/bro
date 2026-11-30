import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allocateKey } from './allocation.ts';

function withRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'bro-spec-allocation-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('allocates NAMESPACE-1 for an empty tree', () => {
  withRoot(root => {
    assert.equal(allocateKey(root), 'BRO-1');
  });
});

test('advances past existing reservations and markdown ids', () => {
  withRoot(root => {
    writeFileSync(join(root, 'notes.md'), 'Related work: BRO-4 and BRO-12.\n');
    mkdirSync(join(root, '.sverka-key-reservations', 'BRO', '9'), { recursive: true });

    assert.equal(allocateKey(root), 'BRO-13');
  });
});

test('skips a reservation created for the candidate during compare-and-swap', () => {
  withRoot(root => {
    writeFileSync(join(root, 'notes.md'), 'The current product is BRO-4.\n');
    mkdirSync(join(root, '.sverka-key-reservations', 'BRO', '5'), { recursive: true });

    assert.equal(allocateKey(root), 'BRO-6');
  });
});

test('allocates unique keys when concurrent callers contend for the same candidate', async () => {
  await new Promise<void>((resolve, reject) => {
    const root = mkdtempSync(join(tmpdir(), 'bro-spec-allocation-contention-'));
    const moduleUrl = new URL('./allocation.ts', import.meta.url).href;
    const script = `import { allocateKey } from ${JSON.stringify(moduleUrl)}; console.log(allocateKey(${JSON.stringify(root)}));`;
    const children = Array.from({ length: 8 }, () =>
      spawn(process.execPath, ['--import', 'tsx/esm', '--eval', script])
    );
    const keys: string[] = [];
    let finished = 0;
    let failed = false;
    for (const child of children) {
      let output = '';
      child.stdout.on('data', chunk => {
        output += String(chunk);
      });
      child.on('error', error => {
        if (!failed) {
          failed = true;
          reject(error);
        }
      });
      child.on('close', code => {
        if (failed) return;
        if (code !== 0) {
          failed = true;
          reject(new Error(`allocator child exited with ${code}`));
          return;
        }
        keys.push(output.trim());
        finished += 1;
        if (finished === children.length) {
          try {
            assert.deepEqual(
              keys.sort((left, right) => Number(left.split('-')[1]) - Number(right.split('-')[1])),
              Array.from({ length: 8 }, (_, index) => `BRO-${index + 1}`)
            );
            resolve();
          } catch (error: unknown) {
            reject(error);
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }
      });
    }
  });
});

test('counts ids in git history and does not crash outside a git repository', () => {
  withRoot(root => {
    writeFileSync(
      join(root, 'BRO-27-history.md'),
      'This fixture intentionally has no key in its text.\n'
    );
    execFileSync('git', ['init', '--quiet', root]);
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', [
      '-C',
      root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ]);

    assert.equal(allocateKey(root), 'BRO-28');
  });

  withRoot(root => {
    assert.equal(allocateKey(root), 'BRO-1');
  });
});

test('rejects invalid namespaces and honors a custom key namespace', () => {
  withRoot(root => {
    assert.throws(() => allocateKey(root, { keyNamespace: 'lowercase' }), /invalid key namespace/);
    assert.throws(() => allocateKey(root, { key: 'BAD-NAME' }), /invalid key namespace/);
    assert.equal(allocateKey(root, { keyNamespace: 'SPEC' }), 'SPEC-1');
  });
});

test('increments large bigint allocation values without precision loss', () => {
  withRoot(root => {
    writeFileSync(join(root, 'large.md'), 'BRO-9007199254740993 is reserved in text.\n');

    assert.equal(allocateKey(root), 'BRO-9007199254740994');
  });
});
