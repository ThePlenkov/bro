import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createCoordinateFacade, machineToken } from '@broject/core';
import { mergeSlotInternals, parseAcquire, parseCheck, slotOwnerProcess } from './merge-slot.ts';

const MACHINE_TOKEN = machineToken(hostname());

function testContext(...args: Parameters<typeof mergeSlotInternals.syncContext>) {
  const ctx = mergeSlotInternals.syncContext(...args);
  if (ctx === undefined) throw new Error('fixture project lane did not resolve');
  return ctx;
}

function mergeFixture(now?: () => Date) {
  const root = mkdtempSync(join(tmpdir(), 'bro-merge-slot-'));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const beads = join(root, '.beads');
  mkdirSync(beads, { recursive: true });
  const facade = createCoordinateFacade({
    cwd: root,
    beadsDir: beads,
    ...(now === undefined ? {} : { now }),
  });
  return {
    root,
    facade,
    ctx: testContext(root, facade),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('parseAcquire', () => {
  test('acquired slot', () => {
    assert.deepEqual(parseAcquire('{"acquired":true,"holder":"devin","id":"x-merge-slot"}'), {
      kind: 'acquired',
    });
  });

  test('held slot names the holder', () => {
    assert.deepEqual(
      parseAcquire('{"acquired":false,"holder":"other-session","id":"x-merge-slot"}'),
      { kind: 'held', holder: 'other-session' }
    );
  });

  test('non-JSON output (no bd / no database) is unavailable, not held', () => {
    assert.deepEqual(parseAcquire('Error: no beads database found'), {
      kind: 'unavailable',
    });
    assert.deepEqual(parseAcquire(''), { kind: 'unavailable' });
    assert.deepEqual(parseAcquire('{"acquired":false}'), {
      kind: 'unavailable',
    });
  });

  test('empty holder is degenerate output — unavailable, not held', () => {
    assert.deepEqual(parseAcquire('{"acquired":false,"holder":"","id":"x-merge-slot"}'), {
      kind: 'unavailable',
    });
  });
});

describe('parseCheck', () => {
  test('held slot reports the holder', () => {
    assert.equal(
      parseCheck('{"available":false,"holder":"devin","id":"x-merge-slot","waiters":null}'),
      'devin'
    );
  });

  test('available or malformed → null', () => {
    assert.equal(parseCheck('{"available":true,"holder":null}'), null);
    assert.equal(parseCheck('Error: no beads database found'), null);
    assert.equal(parseCheck('{"available":false,"holder":null}'), null);
  });
});

describe('slotOwnerProcess', () => {
  test('decodes a same-host process-identified holder', () => {
    assert.deepEqual(
      slotOwnerProcess('bro-pid|machine-x|123|start%201|devin', 'host a', 'machine-x'),
      {
        pid: 123,
        start: 'start 1',
      }
    );
  });

  test('legacy, malformed, and foreign-host holders are unverifiable', () => {
    assert.equal(slotOwnerProcess('devin', 'host a'), undefined);
    assert.equal(
      slotOwnerProcess('bro-pid|machine-x|123|%|devin', 'host a', 'machine-x'),
      undefined
    );
    assert.equal(slotOwnerProcess('bro-pid|other|123|456|devin', 'host a', 'machine-x'), undefined);
    assert.equal(
      slotOwnerProcess('bro-pid|machine-x|0|start|devin', 'host a', 'machine-x'),
      undefined
    );
    assert.equal(
      slotOwnerProcess('bro-pid|machine-x|12x|start|devin', 'host a', 'machine-x'),
      undefined
    );
    assert.equal(
      slotOwnerProcess('bro-pid|machine-x|123||devin', 'host a', 'machine-x'),
      undefined
    );
  });
});

describe('coordinate merge-slot adapter', () => {
  test('acquire projects the holder, contention reports it, and release clears it', () => {
    const fixture = mergeFixture();
    try {
      const { ctx } = fixture;
      const lane = ctx.lane;
      assert.match(lane, /^merge:/);

      const first = mergeSlotInternals.acquireWithFacade(ctx);
      assert.deepEqual(first, { kind: 'acquired' });
      const projection = mergeSlotInternals.readProjection(ctx);
      assert.equal(typeof projection?.holder, 'string');
      assert.equal(typeof projection?.token, 'string');

      const second = mergeSlotInternals.acquireWithFacade(ctx);
      assert.deepEqual(second, { kind: 'held', holder: projection?.holder });

      mergeSlotInternals.releaseWithFacade(ctx, 'not-the-holder');
      assert.equal(mergeSlotInternals.readProjection(ctx)?.holder, projection?.holder);

      mergeSlotInternals.releaseWithFacade(ctx);
      assert.equal(mergeSlotInternals.readProjection(ctx)?.holder, null);
      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), {
        kind: 'acquired',
      });
      mergeSlotInternals.releaseWithFacade(ctx);
    } finally {
      fixture.cleanup();
    }
  });

  test('a verifiably dead process-identified holder is reclaimed and reacquired', {
    skip: MACHINE_TOKEN === '',
  }, () => {
    const fixture = mergeFixture();
    try {
      const { facade, ctx } = fixture;
      const lane = ctx.lane;
      const deadHolder = `bro-pid|${encodeURIComponent(MACHINE_TOKEN)}|999999999|1|crashed`;
      const stale = facade.commandSync({
        op: 'merge.acquire',
        lane,
        ttlMs: 10 * 365 * 24 * 60 * 60 * 1000,
        actor: { kind: 'agent', id: deadHolder },
      });
      assert.equal(stale.status, 'ok');
      if (stale.status !== 'ok') return;
      mergeSlotInternals.writeProjection(ctx, {
        holder: deadHolder,
        token: stale.value.token,
        acquiredAt: stale.value.acquiredAt,
        expiresAt: stale.value.expiresAt,
      });

      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), {
        kind: 'acquired',
      });
      const projection = mergeSlotInternals.readProjection(ctx);
      assert.notEqual(projection?.holder, deadHolder);
      mergeSlotInternals.releaseWithFacade(ctx);
    } finally {
      fixture.cleanup();
    }
  });

  test('a stale release tombstone does not clobber a successor projection', () => {
    const fixture = mergeFixture();
    try {
      const { facade, ctx } = fixture;

      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), { kind: 'acquired' });
      const firstProjection = mergeSlotInternals.readProjection(ctx);
      const firstHolder = firstProjection?.holder;
      const firstToken = firstProjection?.token;
      assert.equal(typeof firstHolder, 'string');
      assert.equal(typeof firstToken, 'string');
      if (typeof firstHolder !== 'string' || typeof firstToken !== 'string') return;

      const released = facade.commandSync({
        op: 'merge.release',
        lane: ctx.lane,
        token: firstToken,
        actor: { kind: 'agent', id: firstHolder },
      });
      assert.equal(released.status, 'ok');
      mergeSlotInternals.forgetHeld(ctx); // simulate the successor being another process
      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), { kind: 'acquired' });
      const successor = mergeSlotInternals.readProjection(ctx);
      assert.notEqual(successor?.token, firstToken);

      mergeSlotInternals.clearProjection(ctx, { holder: firstHolder, token: firstToken });
      assert.deepEqual(mergeSlotInternals.readProjection(ctx), successor);
      mergeSlotInternals.releaseWithFacade(ctx);
    } finally {
      fixture.cleanup();
    }
  });

  test('implicit release never uses a foreign projected holder', () => {
    const fixture = mergeFixture();
    try {
      const { facade, ctx } = fixture;
      const foreign = facade.commandSync({
        op: 'merge.acquire',
        lane: ctx.lane,
        ttlMs: 30 * 60 * 1000,
        actor: { kind: 'agent', id: 'foreign-session' },
      });
      assert.equal(foreign.status, 'ok');
      if (foreign.status !== 'ok') return;
      mergeSlotInternals.writeProjection(ctx, {
        holder: 'foreign-session',
        token: foreign.value.token,
        acquiredAt: foreign.value.acquiredAt,
        expiresAt: foreign.value.expiresAt,
      });

      mergeSlotInternals.releaseWithFacade(ctx);
      assert.equal(mergeSlotInternals.readProjection(ctx)?.holder, 'foreign-session');
      mergeSlotInternals.releaseWithFacade(ctx, 'foreign-session');
      assert.equal(mergeSlotInternals.readProjection(ctx)?.holder, null);
    } finally {
      fixture.cleanup();
    }
  });

  test('heartbeat renews the authoritative lease and projected expiry', () => {
    let nowMs = Date.parse('2027-01-02T00:00:00.000Z');
    const fixture = mergeFixture(() => new Date(nowMs));
    try {
      const { root, facade, ctx } = fixture;
      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), { kind: 'acquired' });
      const initialExpiry = Date.parse(
        mergeSlotInternals.readProjection(ctx)?.expiresAt ?? '1970-01-01T00:00:00.000Z'
      );
      const held = mergeSlotInternals.heldLease(root);
      assert.notEqual(held, undefined);
      if (held === undefined) return;

      nowMs += 20 * 60 * 1000;
      mergeSlotInternals.heartbeatLease(ctx, held);
      const renewedExpiry = Date.parse(
        mergeSlotInternals.readProjection(ctx)?.expiresAt ?? '1970-01-01T00:00:00.000Z'
      );
      assert.ok(renewedExpiry > initialExpiry);

      nowMs += 20 * 60 * 1000;
      const contender = facade.commandSync({
        op: 'merge.acquire',
        lane: ctx.lane,
        ttlMs: 30 * 60 * 1000,
        actor: { kind: 'agent', id: 'contender' },
      });
      assert.equal(contender.status, 'error');
      mergeSlotInternals.releaseWithFacade(ctx);
    } finally {
      fixture.cleanup();
    }
  });

  test('release retains the acquired lane across project-identity drift', () => {
    const fixture = mergeFixture();
    try {
      const { root, facade, ctx } = fixture;
      assert.deepEqual(mergeSlotInternals.acquireWithFacade(ctx), { kind: 'acquired' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/drifted.git'], {
        cwd: root,
      });
      assert.notEqual(mergeSlotInternals.mergeLane(root), ctx.lane);

      const releaseCtx = mergeSlotInternals.releaseContext(root, facade);
      assert.notEqual(releaseCtx, undefined);
      assert.equal(releaseCtx?.lane, ctx.lane);
      if (releaseCtx === undefined) return;
      mergeSlotInternals.releaseWithFacade(releaseCtx);
      const probe = facade.commandSync({
        op: 'merge.acquire',
        lane: ctx.lane,
        ttlMs: 30 * 60 * 1000,
        actor: { kind: 'agent', id: 'lane-probe' },
      });
      assert.equal(probe.status, 'ok');
      if (probe.status === 'ok') {
        facade.commandSync({
          op: 'merge.release',
          lane: ctx.lane,
          token: probe.value.token,
          actor: { kind: 'agent', id: 'lane-probe' },
        });
      }
    } finally {
      fixture.cleanup();
    }
  });

  test('unresolved project identity has no fallback lane to split', () => {
    const root = mkdtempSync(join(tmpdir(), 'bro-merge-slot-nogit-'));
    try {
      const beads = join(root, '.beads');
      mkdirSync(beads, { recursive: true });
      const facade = createCoordinateFacade({ cwd: root, beadsDir: beads });
      assert.equal(mergeSlotInternals.syncContext(root, facade), undefined);
      assert.equal(mergeSlotInternals.mergeLane(root), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
