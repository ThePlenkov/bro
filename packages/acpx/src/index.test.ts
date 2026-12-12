import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArchiveClient, splitArchiveSessionKey } from './index.ts';

test('archive client keeps the CLI JSON seam in one place', () => {
  const client = createArchiveClient({ executable: 'acpx' });
  assert.equal(typeof client.exportSession, 'function');
  assert.equal(typeof client.importSession, 'function');
  assert.equal(typeof client.pruneSession, 'function');
});

test('session keys split at the first colon only', () => {
  assert.deepEqual(splitArchiveSessionKey('claude:a:b'), { agent: 'claude', name: 'a:b' });
  assert.throws(() => splitArchiveSessionKey('sid-without-host'), /<agent>:<session>/);
});

const posixOnly = { skip: process.platform === 'win32' };
const recordList =
  '[{"acpxRecordId":"rec-1","acpSessionId":"sess-1","name":"work-one","cwd":"/repo"}]';

function shellQuoted(value: string): string {
  return value.replaceAll("'", "'\\''");
}

function fakeAcpx(
  dir: string,
  listJson: string,
  dryRunJson = '{"pruned":["rec-1"]}'
): { fake: string; calls(): string[][] } {
  const argsFile = join(dir, 'args');
  const fake = join(dir, 'fake-acpx');
  writeFileSync(
    fake,
    `#!/bin/sh
printf -- '--call--\\n' >> ${JSON.stringify(argsFile)}
printf '%s\\n' "$@" >> ${JSON.stringify(argsFile)}
case "$*" in
  *" sessions list"*) printf '%s\\n' '${shellQuoted(listJson)}' ;;
  *" sessions prune --dry-run"*) printf '%s\\n' '${shellQuoted(dryRunJson)}' ;;
  *)
    out=''
    prev=''
    for arg in "$@"; do
      if [ "$prev" = '--output' ]; then out="$arg"; fi
      prev="$arg"
    done
    if [ -n "$out" ]; then printf '%s\\n' '{"session":{"record_id":"rec-1"}}' > "$out"; fi
    printf '%s\\n' '{"ok":true}' ;;
esac
`,
    'utf8'
  );
  chmodSync(fake, 0o755);
  return {
    fake,
    calls: () =>
      readFileSync(argsFile, 'utf8')
        .split('--call--\n')
        .slice(1)
        .map(call => call.trimEnd().split('\n')),
  };
}

const finalPruneIssued = (calls: string[][]): boolean =>
  calls.some(call => call.join(' ') === '--format json claude sessions prune');

test(
  'export resolves the ACP sid to a local record, then uses <agent> sessions export',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-argv-'));
    try {
      const rig = fakeAcpx(dir, recordList);
      await createArchiveClient({ executable: rig.fake }).exportSession(
        'claude:sess-1',
        '/tmp/archive with space.json',
        '/repo'
      );
      const calls = rig.calls();
      assert.deepEqual(calls[0], ['--format', 'json', 'claude', 'sessions', 'list', '--local']);
      assert.deepEqual(calls[1], [
        '--format',
        'json',
        'claude',
        'sessions',
        'export',
        'work-one',
        '--output',
        '/tmp/archive with space.json',
        '--cwd',
        '/repo',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('an unresolvable acpx identity fails before export', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-missing-'));
  try {
    const rig = fakeAcpx(dir, '[]');
    await assert.rejects(
      createArchiveClient({ executable: rig.fake }).exportSession(
        'claude:sess-1',
        join(dir, 'out.json'),
        '/repo'
      ),
      /resolved to no local record/
    );
    assert.equal(
      rig.calls().some(call => call.includes('export')),
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an ambiguous acpx identity fails before export', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-ambiguous-'));
  try {
    const rig = fakeAcpx(
      dir,
      '[{"acpxRecordId":"rec-1","acpSessionId":"sess-1","cwd":"/repo"},{"acpxRecordId":"rec-2","acpSessionId":"sess-1","cwd":"/repo"}]'
    );
    await assert.rejects(
      createArchiveClient({ executable: rig.fake }).exportSession(
        'claude:sess-1',
        join(dir, 'out.json'),
        '/repo'
      ),
      /resolved to 2 local record/
    );
    assert.equal(
      rig.calls().some(call => call.includes('export')),
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'prune resolves the cwd-bound acpx record id and re-checks the dry-run set immediately before prune',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-prune-'));
    try {
      const rig = fakeAcpx(dir, recordList);
      await createArchiveClient({ executable: rig.fake }).pruneSession('claude:sess-1', '/repo');
      const calls = rig.calls();
      assert.equal(calls.length, 4);
      assert.deepEqual(calls[1], ['--format', 'json', 'claude', 'sessions', 'prune', '--dry-run']);
      assert.deepEqual(calls[2], ['--format', 'json', 'claude', 'sessions', 'prune', '--dry-run']);
      assert.deepEqual(calls[3], ['--format', 'json', 'claude', 'sessions', 'prune']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'prune refuses a record from another worktree before any prune command',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-prune-cwd-'));
    try {
      const rig = fakeAcpx(dir, recordList);
      await assert.rejects(
        createArchiveClient({ executable: rig.fake }).pruneSession('claude:sess-1', '/other'),
        /resolved to no local record/
      );
      assert.equal(finalPruneIssued(rig.calls()), false);
      assert.equal(
        rig.calls().some(call => call.includes('prune')),
        false
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

for (const [name, dryRunJson, pattern] of [
  ['multiple ids', '{"pruned":["rec-1","rec-2"]}', /selects 2 closed record/],
  ['a different id', '{"pruned":["rec-2"]}', /selects a different record/],
  ['a malformed id', '{"pruned":["rec-1",42]}', /non-string id/],
] as const) {
  test(`prune refuses when the dry-run set contains ${name}`, posixOnly, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-prune-refuse-'));
    try {
      const rig = fakeAcpx(dir, recordList, dryRunJson);
      await assert.rejects(
        createArchiveClient({ executable: rig.fake }).pruneSession('claude:sess-1', '/repo'),
        pattern
      );
      assert.equal(finalPruneIssued(rig.calls()), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
