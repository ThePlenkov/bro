import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { planeIO } from './io.ts';

const root = mkdtempSync(join(tmpdir(), 'pipeline-io-'));
const plane = planeIO(root);
after(() => rmSync(root, { recursive: true, force: true }));

const targetText = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

describe('pipeline io containment', () => {
  it('allows an in-plane filename that begins with dots', () => {
    const file = join(root, '..run.wake.json');
    plane.writeFile({ file, data: 'marked\n' });
    assert.equal(plane.readFile({ file }), 'marked\n');
  });

  it('rejects lexical traversal outside the plane', () => {
    assert.throws(
      () => plane.writeFile({ file: join(root, '..', 'outside.txt'), data: 'escaped\n' }),
      /escapes the plane/
    );
  });

  it('rejects a symlinked directory inside the plane', () => {
    const outside = mkdtempSync(join(tmpdir(), 'pipeline-io-outside-'));
    const linked = join(root, 'linked');
    symlinkSync(outside, linked, 'dir');

    try {
      assert.throws(
        () => plane.writeFile({ file: join(linked, 'new.txt'), data: 'escaped\n' }),
        /escapes the plane/
      );
      assert.equal(targetText(join(outside, 'new.txt')), undefined);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(linked, { force: true });
    }
  });

  it('rejects a FIFO without blocking the caller', {
    skip: process.platform === 'win32',
    timeout: 10_000,
  }, () => {
    const fifo = join(root, 'planted.fifo');
    execFileSync('mkfifo', [fifo]);

    try {
      assert.throws(() => plane.readFile({ file: fifo }), /not a regular file/);
      assert.throws(() => plane.writeFile({ file: fifo, data: 'x\n' }));
    } finally {
      rmSync(fifo, { force: true });
    }
  });

  it('does not follow a symlink in the final read or write component', () => {
    const outside = join(root, 'outside-target.txt');
    const link = join(root, 'link-target.txt');
    plane.writeFile({ file: outside, data: 'keep\n' });
    symlinkSync(outside, link);

    try {
      assert.throws(() => plane.readFile({ file: link }));
      assert.throws(() => plane.writeFile({ file: link, data: 'redirected\n' }));
      assert.equal(targetText(outside), 'keep\n');
    } finally {
      rmSync(link, { force: true });
    }
  });
});
