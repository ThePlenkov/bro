import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAcpxLocalSessionsCache,
  createArchiveClient,
  probeArchiveSessionLiveness,
  splitArchiveSessionKey,
} from './index.ts';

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

interface FakeAcpxOptions {
  dryRunJson?: string;
  statusJson?: string;
  exportRecordId?: string;
}

function fakeAcpx(
  dir: string,
  listJson: string,
  options: FakeAcpxOptions = {}
): { fake: string; calls(): string[][] } {
  const dryRunJson = options.dryRunJson ?? '{"pruned":["rec-1"]}';
  const statusJson = options.statusJson ?? '{}';
  const exportRecordId = options.exportRecordId ?? 'rec-1';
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
  *" status"*) printf '%s\\n' '${shellQuoted(statusJson)}' ;;
  *)
    out=''
    prev=''
    for arg in "$@"; do
      if [ "$prev" = '--output' ]; then out="$arg"; fi
      prev="$arg"
    done
    if [ -n "$out" ]; then printf '%s\\n' '${shellQuoted(JSON.stringify({ session: { record_id: exportRecordId } }))}' > "$out"; fi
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
  calls.some(
    call =>
      call[2] === 'claude' &&
      call[3] === 'sessions' &&
      call[4] === 'prune' &&
      !call.includes('--dry-run')
  );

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
  'export rejects when the portable document record id does not match the resolved record',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-export-mismatch-'));
    try {
      const rig = fakeAcpx(dir, recordList, { exportRecordId: 'rec-2' });
      await assert.rejects(
        createArchiveClient({ executable: rig.fake }).exportSession(
          'claude:sess-1',
          join(dir, 'out.json'),
          '/repo'
        ),
        /does not match the expected rec-1/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'export returns the verified record-id envelope for sidecar provenance',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-export-envelope-'));
    try {
      const rig = fakeAcpx(dir, recordList);
      const result = await createArchiveClient({ executable: rig.fake }).exportSession(
        'claude:sess-1',
        join(dir, 'out.json'),
        '/repo'
      );
      assert.deepEqual(result, {
        recordId: 'rec-1',
        result: { ok: true },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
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
      assert.deepEqual(calls[1]?.slice(0, 7), [
        '--format',
        'json',
        'claude',
        'sessions',
        'prune',
        '--dry-run',
        '--before',
      ]);
      assert.deepEqual(calls[2], calls[1]);
      assert.deepEqual(calls[3], [
        '--format',
        'json',
        'claude',
        'sessions',
        'prune',
        '--before',
        calls[1]?.[7],
      ]);
      assert.match(calls[1]?.[7] ?? '', /^\d{4}-\d{2}-\d{2}T/);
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
      const rig = fakeAcpx(dir, recordList, { dryRunJson });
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

const runtimeRecordList = (activePath: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify([
    {
      acpxRecordId: 'rec-1',
      acpSessionId: 'sess-1',
      name: 'work-one',
      cwd: '/repo',
      lastUsedAt: '2026-12-11T00:00:00.000Z',
      eventLog: { active_path: activePath },
      ...over,
    },
  ]);

const streamPath = (dir: string): string => join(dir, 'rec-1.stream.ndjson');
const lockPath = (dir: string): string => join(dir, 'rec-1.stream.lock');
const idleStatus = '{"action":"status_snapshot","status":"idle","acpxRecordId":"rec-1"}';

test(
  'acpx liveness treats a closed local record as inactive without a status probe',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-closed-'));
    try {
      const list = runtimeRecordList(streamPath(dir), {
        closed: true,
        closedAt: '2026-12-11T00:00:01.000Z',
      });
      const rig = fakeAcpx(dir, list);
      const probe = await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
        executable: rig.fake,
      });
      assert.equal(probe.state, 'inactive');
      assert.equal(probe.recordId, 'rec-1');
      assert.equal(probe.observedAt, Date.parse('2026-12-11T00:00:01.000Z'));
      assert.equal(
        rig.calls().some(call => call.includes('status')),
        false
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'acpx liveness requires idle owner plus no live turn lock for an open record',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-idle-'));
    try {
      const rig = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), { statusJson: idleStatus });
      const probe = await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
        executable: rig.fake,
      });
      assert.equal(probe.state, 'inactive');
      assert.equal(probe.reason, 'no acpx turn lock');
      assert.deepEqual(rig.calls()[1], [
        '--format',
        'json',
        '--cwd',
        '/repo',
        'claude',
        'status',
        '--session',
        'work-one',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('acpx liveness marks a live owner or live turn lock active', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-active-'));
  try {
    const aliveStatus = '{"action":"status_snapshot","status":"alive","acpxRecordId":"rec-1"}';
    const owner = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), { statusJson: aliveStatus });
    const ownerProbe = await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
      executable: owner.fake,
    });
    assert.equal(ownerProbe.state, 'active');

    writeFileSync(lockPath(dir), JSON.stringify({ pid: process.pid }), 'utf8');
    const turn = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), { statusJson: idleStatus });
    const turnProbe = await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
      executable: turn.fake,
    });
    assert.equal(turnProbe.state, 'active');
    assert.equal(turnProbe.reason, 'live acpx turn lock');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'acpx liveness fails closed without hanging when the turn lock is a FIFO',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-fifo-'));
    try {
      execFileSync('mkfifo', [lockPath(dir)]);
      const rig = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), { statusJson: idleStatus });
      const probe = await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
        executable: rig.fake,
      });
      assert.equal(probe.state, 'unverifiable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'acpx liveness fails closed on a status mismatch, dead owner, or malformed turn lock',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-closed-'));
    try {
      const mismatch = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), {
        statusJson: '{"action":"status_snapshot","status":"idle","acpxRecordId":"rec-2"}',
      });
      assert.equal(
        (await probeArchiveSessionLiveness('claude:sess-1', '/repo', { executable: mismatch.fake }))
          .state,
        'unverifiable'
      );
      const dead = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), {
        statusJson: '{"action":"status_snapshot","status":"dead","acpxRecordId":"rec-1"}',
      });
      assert.equal(
        (await probeArchiveSessionLiveness('claude:sess-1', '/repo', { executable: dead.fake }))
          .state,
        'unverifiable'
      );
      writeFileSync(lockPath(dir), 'not-json\n', 'utf8');
      const malformed = fakeAcpx(dir, runtimeRecordList(streamPath(dir)), {
        statusJson: idleStatus,
      });
      assert.equal(
        (
          await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
            executable: malformed.fake,
          })
        ).state,
        'unverifiable'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'acpx liveness reports missing separately from unverifiable backend failure',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-live-missing-'));
    try {
      const missing = fakeAcpx(dir, '[]');
      assert.equal(
        (await probeArchiveSessionLiveness('claude:sess-1', '/repo', { executable: missing.fake }))
          .state,
        'missing'
      );
      assert.equal(
        (
          await probeArchiveSessionLiveness('claude:sess-1', '/repo', {
            executable: join(dir, 'absent'),
          })
        ).state,
        'unverifiable'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'liveness probes share one sessions list spawn per agent through the cache',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-list-cache-'));
    try {
      const twoRecords = JSON.stringify([
        {
          acpxRecordId: 'rec-1',
          acpSessionId: 'sess-1',
          name: 'work-one',
          cwd: '/repo',
          closed: true,
        },
        {
          acpxRecordId: 'rec-2',
          acpSessionId: 'sess-2',
          name: 'work-two',
          cwd: '/repo',
          closed: true,
        },
      ]);
      const rig = fakeAcpx(dir, twoRecords);
      const cache = createAcpxLocalSessionsCache();
      const [first, second] = await Promise.all([
        probeArchiveSessionLiveness('claude:sess-1', '/repo', { executable: rig.fake }, cache),
        probeArchiveSessionLiveness('claude:sess-2', '/repo', { executable: rig.fake }, cache),
      ]);
      assert.equal(first.state, 'inactive');
      assert.equal(second.state, 'inactive');
      const lists = rig.calls().filter(call => call.includes('list'));
      assert.equal(lists.length, 1, 'two same-agent probes spawned more than one list');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'the list cache is keyed per agent — foreign agents still list their own records',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-list-cache-agents-'));
    try {
      const rig = fakeAcpx(dir, '[]');
      const cache = createAcpxLocalSessionsCache();
      await probeArchiveSessionLiveness('claude:nope', '/repo', { executable: rig.fake }, cache);
      await probeArchiveSessionLiveness('codex:nope', '/repo', { executable: rig.fake }, cache);
      const lists = rig.calls().filter(call => call.includes('list'));
      assert.equal(lists.length, 2, 'per-agent batching collapsed distinct agents');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  'a rejected list is evicted — the next probe retries instead of replaying the failure',
  posixOnly,
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpx-list-cache-evict-'));
    try {
      const failing = join(dir, 'failing-acpx');
      writeFileSync(failing, '#!/bin/sh\nexit 1\n', 'utf8');
      chmodSync(failing, 0o755);
      const cache = createAcpxLocalSessionsCache();
      const bad = await probeArchiveSessionLiveness(
        'claude:sess-1',
        '/repo',
        {
          executable: failing,
        },
        cache
      );
      assert.equal(bad.state, 'unverifiable');
      const rig = fakeAcpx(
        dir,
        JSON.stringify([
          {
            acpxRecordId: 'rec-1',
            acpSessionId: 'sess-1',
            name: 'work-one',
            cwd: '/repo',
            closed: true,
          },
        ])
      );
      const good = await probeArchiveSessionLiveness(
        'claude:sess-1',
        '/repo',
        { executable: rig.fake },
        cache
      );
      assert.equal(good.state, 'inactive', 'the evicted failure replayed instead of retrying');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
