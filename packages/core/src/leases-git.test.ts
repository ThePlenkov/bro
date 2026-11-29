import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { gitLeaseStore } from './leases-git.ts';

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

/** A hermetic origin: bare remote + one client clone, both in tmp. */
function setup(): { bare: string; client: string; clean: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bro-leasesgit-'));
  const bare = join(dir, 'origin.git');
  const client = join(dir, 'client');
  execFileSync('git', ['init', '--bare', bare], { encoding: 'utf8' });
  execFileSync('git', ['clone', bare, client], { encoding: 'utf8' });
  git(client, ['config', 'user.email', 't@t']);
  git(client, ['config', 'user.name', 't']);
  git(client, ['commit', '--allow-empty', '-m', 'init']);
  git(client, ['push', 'origin', 'HEAD:refs/heads/main']);
  return { bare, client, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

const HOLDER = { host: 'h1', pid: 12345, rig: 'rig1' };

describe('gitLeaseStore', () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test('acquire wins an uncontended key; a second acquire sees it held', () => {
    const { client, clean } = setup();
    try {
      const store = gitLeaseStore(client, { host: 'h1', pidAlive: () => true });
      const a = store.acquire('bead/x', HOLDER, 60_000);
      assert.equal(a.ok, true);
      if (!a.ok) return;
      const b = store.acquire('bead/x', { ...HOLDER, pid: 999 }, 60_000);
      assert.equal(b.ok, false);
      if (b.ok) return;
      assert.equal(b.held.token, a.lease.token);
    } finally {
      clean();
    }
  });

  test('a second client clone sees the lease — cross-host visibility', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-leasesgit-xh-'));
    dirs.push(dir);
    const bare = join(dir, 'origin.git');
    const c1 = join(dir, 'c1');
    const c2 = join(dir, 'c2');
    execFileSync('git', ['init', '--bare', bare], { encoding: 'utf8' });
    execFileSync('git', ['clone', bare, c1], { encoding: 'utf8' });
    git(c1, ['config', 'user.email', 't@t']);
    git(c1, ['config', 'user.name', 't']);
    git(c1, ['commit', '--allow-empty', '-m', 'init']);
    git(c1, ['push', 'origin', 'HEAD:refs/heads/main']);
    execFileSync('git', ['clone', bare, c2], { encoding: 'utf8' });

    const s1 = gitLeaseStore(c1, { host: 'h1', pidAlive: () => true });
    const s2 = gitLeaseStore(c2, { host: 'h2', pidAlive: () => true });
    const a = s1.acquire('bead/x', HOLDER, 60_000);
    assert.equal(a.ok, true);
    // the very hole the local store had: c2 cannot double-claim —
    // the foreign-host lease is live until expiry
    const b = s2.acquire('bead/x', { host: 'h2', pid: 1, rig: 'rig2' }, 60_000);
    assert.equal(b.ok, false);
    assert.deepEqual(
      s2.list().map((l) => l.key),
      ['bead/x']
    );
  });

  test('release is token-checked and idempotent; expired leases re-acquire', () => {
    const { client, clean } = setup();
    try {
      let now = 1_000_000;
      const store = gitLeaseStore(client, { host: 'h1', pidAlive: () => true, now: () => now });
      const a = store.acquire('bead/x', HOLDER, 1000);
      assert.equal(a.ok, true);
      if (!a.ok) return;
      // wrong token releases nothing
      store.release({ ...a.lease, token: 'foreign' });
      assert.equal(store.read('bead/x')?.token, a.lease.token);
      store.release(a.lease);
      assert.equal(store.read('bead/x'), undefined);
      store.release(a.lease); // idempotent, no throw

      // an expired lease is dead — a fresh acquire takes the key
      const e = store.acquire('bead/y', HOLDER, 1000);
      assert.equal(e.ok, true);
      now += 2000;
      const re = store.acquire('bead/y', { ...HOLDER, pid: 777 }, 1000);
      assert.equal(re.ok, true);
    } finally {
      clean();
    }
  });

  test('renew and rebind are token-checked; dead same-host pid is not live', () => {
    const { client, clean } = setup();
    try {
      let now = 1_000_000;
      const alive = new Set([12345]);
      const store = gitLeaseStore(client, {
        host: 'h1',
        pidAlive: (pid) => alive.has(pid),
        now: () => now,
      });
      const a = store.acquire('bead/x', HOLDER, 1000);
      assert.equal(a.ok, true);
      if (!a.ok) return;

      const renewed = store.renew(a.lease, 5000);
      assert.ok(renewed);
      assert.equal(Date.parse(renewed.expiresAt), now + 5000);
      assert.equal(store.renew({ ...a.lease, token: 'foreign' }, 5000), undefined);

      const rebound = store.rebind(a.lease, { agentId: 'ag-1' });
      assert.equal(rebound?.holder.agentId, 'ag-1');
      assert.equal(rebound?.expiresAt, renewed.expiresAt); // same expiry

      // same-host dead pid kills the lease even inside its ttl
      alive.delete(12345);
      assert.equal(store.read('bead/x'), undefined);
      const re = store.acquire('bead/x', { ...HOLDER, pid: 999 }, 1000);
      assert.equal(re.ok, true);
    } finally {
      clean();
    }
  });

  test('forceRelease reports existence; list filters the dead', () => {
    const { client, clean } = setup();
    try {
      let now = 1_000_000;
      const store = gitLeaseStore(client, { host: 'h1', pidAlive: () => true, now: () => now });
      assert.equal(store.forceRelease('bead/none'), false);
      const a = store.acquire('bead/x', HOLDER, 1500);
      assert.equal(a.ok, true);
      store.acquire('bead/expired', HOLDER, 500);
      now += 1000;
      assert.deepEqual(
        store.list().map((l) => l.key),
        ['bead/x']
      );
      assert.equal(store.forceRelease('bead/x'), true);
      assert.equal(store.forceRelease('bead/x'), false);
    } finally {
      clean();
    }
  });
});
