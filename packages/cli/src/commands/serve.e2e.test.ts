/** `bro serve` e2e — the real built CLI as a long-running child: the
 *  loopback bind, the discovery file, and clean SIGTERM shutdown are
 *  process-lifecycle behavior, so they only exist at spawn distance.
 *  No chdir — the child takes `cwd`; the parent only cleans up. */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pidAlive } from '../agent-connectors.ts';
import { CLI_DIST, e2eEnv, initRepo, installFakeBd, runCli } from './testrepo.ts';

/** Spawn `bro serve` and resolve once stdout reports the bound URL. */
function startServe(
  cwd: string,
  env: Record<string, string>
): Promise<{ child: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST, 'serve', '--port', '0'], {
      cwd,
      env: e2eEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    // every reject path kills the child — an orphaned `bro serve`
    // outlives the fixture its caller is about to rmSync
    function fail(e: Error): void {
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(e);
    }
    const timer = setTimeout(
      () => fail(new Error(`serve never reported a URL — stdout: ${out} stderr: ${err}`)),
      15_000
    );
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const m = /bro serve — (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ child, url: m[1]! });
      }
    });
    child.stderr!.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.once('exit', code => {
      fail(new Error(`serve exited ${code} before binding — ${err}`));
    });
  });
}

async function stop(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('serve did not exit on SIGTERM')), 10_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

const nap = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** SIGTERM a detached serve pid and wait until it is gone. The listener
 *  `serve ensure`/the watchdog spawns is not our child — no 'exit'
 *  event — so death is polled. Awaiting it matters: a fire-and-forget
 *  SIGTERM lets the fixture rmSync run while the listener is still
 *  retracting serve.json, and the watchdog's next poll can read the
 *  dead-pid record mid-shutdown and respawn `bro serve` into the tree
 *  being deleted — its writes then ENOTEMPTY the exit sweep after every
 *  test already passed. */
async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return; // already gone
  }
  const deadline = Date.now() + 10_000;
  while (pidAlive(pid) && Date.now() < deadline) await nap(50);
  if (!pidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return; // already gone
  }
  const killDeadline = Date.now() + 5_000;
  while (pidAlive(pid) && Date.now() < killDeadline) await nap(50);
  if (pidAlive(pid)) throw new Error(`serve pid ${pid} survived SIGKILL`);
}

/** Fixture teardown order — the race the issue pins (bro-1855):
 *  neutralize the discovery record BEFORE killing the listener, never
 *  after. A cleared serve.json retires the watchdog leg at its next
 *  poll (`state === undefined` → 'retire'), so no respawn can ever be
 *  spawned into the tree being deleted. Killing first inverts the
 *  window: a slow graceful shutdown escalates to SIGKILL with the
 *  record still standing, and the watchdog's next poll reads a dead
 *  pid mid-`rmSync` — the respawn's first writes then ENOTEMPTY the
 *  sweep after every assertion already passed. Deleting first closes
 *  the window structurally: while the record is gone the watchdog
 *  retires no matter when the listener actually dies, and while the
 *  listener is still alive the verdict is 'alive' either way. */
function neutralizeServeState(stateFile: string): void {
  rmSync(stateFile, { force: true });
}

/** The exit sweep with backoff — even with the record neutralized
 *  first, a respawn armed BEFORE the deletion (or an unrelated writer)
 *  can land a write mid-rm. One-shot rmSync fails the whole shard on
 *  the first ENOTEMPTY; the retry rides out the stray writer — it
 *  exits within seconds once its discovery record never comes back. */
async function rmTreeWithRetry(root: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      const enotempty =
        err instanceof Error && 'code' in err && (err as { code?: string }).code === 'ENOTEMPTY';
      if (!enotempty || Date.now() >= deadline) {
        throw err;
      }
      await nap(200);
    }
  }
}

/** The full fixture teardown in one seam — neutralize the record,
 *  stop the listener, sweep the casualty window, then the tree.
 *  Keeping the order in one place is the point: the inversion IS the
 *  fix, and a teardown that reassembles it per-test eventually gets
 *  it wrong.
 *
 *  The casualty pass is NOT optional (greptile on the first round):
 *  the watchdog reads serve.json once per tick and holds it in
 *  memory — deleting the file does not reach a tick already in
 *  flight. If that process resumes after the listener's death, the
 *  verdict is 'respawn' against the stale read, and the replacement
 *  rewrites the record when it binds — even when the listener's own
 *  shutdown was graceful. The pass polls for exactly that
 *  reappearance: a rewritten record names the replacement pid, and
 *  killing it plus re-neutralizing converges because every
 *  generation's watchdog retires on the same cleared record. The
 *  window is boot time plus slack — in the common case nothing
 *  reappears and the wait is the price of knowing that. */
async function teardownServeFixture(
  root: string,
  stateFile: string,
  stopListener: () => Promise<void>
): Promise<void> {
  neutralizeServeState(stateFile);
  await stopListener();
  let windowEnd = Date.now() + 3_000;
  while (Date.now() < windowEnd) {
    if (existsSync(stateFile)) {
      try {
        const replacement = (JSON.parse(readFileSync(stateFile, 'utf8')) as { pid: number }).pid;
        neutralizeServeState(stateFile);
        await stopPid(replacement);
        // a fresh replacement re-arms the window — its own boot is
        // the clock for a chained in-flight tick
        windowEnd = Date.now() + 3_000;
        continue;
      } catch {
        /* record mid-write or already gone — keep polling */
      }
    }
    await nap(100);
  }
  await rmTreeWithRetry(root);
}

describe('bro serve e2e', () => {
  test('binds loopback, serves the facade planes, publishes + retracts serve.json', async () => {
    const { root, main } = initRepo('bro-serve-e2e-');
    const { binDir, db } = installFakeBd(root, []);
    // child starts unbound — a startServe reject still enters the
    // finally, and the teardown sweeps the tree either way (greptile:
    // startup outside try skipped cleanup entirely). startServe kills
    // its own child on every reject path, so the stopListener only
    // fires when startup succeeded.
    let child: ChildProcess | undefined;
    try {
      const started = await startServe(main, {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FAKE_BD_DB: db,
      });
      child = started.child;
      const { url } = started;
      const health = await fetch(`${url}/api/v1/health`);
      assert.equal(health.status, 200);
      const h = (await health.json()) as { ok: boolean; pid: number; dir: string };
      assert.equal(h.ok, true);
      assert.equal(h.pid, started.child.pid);

      const agents = await fetch(`${url}/api/v1/agents`);
      const plane = (await agents.json()) as { backends: { name: string }[] };
      assert.ok(plane.backends.some(b => b.name === 'native'));

      // the snapshot composes even with an empty store — planes degrade
      // inside the payload, they don't take the host down
      const snap = await fetch(`${url}/api/v1/snapshot`);
      assert.equal(snap.status, 200);
      assert.ok('mols' in ((await snap.json()) as object));

      const miss = await fetch(`${url}/api/v1/agents/native-nope`);
      assert.equal(miss.status, 404);

      // a credential-less write is refused — the session-token check
      // ("local session context"): loopback alone authorizes nothing
      const anon = await fetch(`${url}/api/v1/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(anon.status, 401);
      assert.equal(anon.headers.get('www-authenticate'), 'Bearer');

      // discovery file lives in the common dir while the server runs —
      // owner-only: it carries the token writes must present
      const stateFile = join(main, '.git', 'bro', 'serve.json');
      assert.equal(existsSync(stateFile), true);
      assert.equal(statSync(stateFile).mode & 0o077, 0);
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        pid: number;
        url: string;
        token: string;
      };
      assert.equal(state.pid, started.child.pid);
      assert.equal(state.url, url);
      assert.equal(typeof state.token, 'string');
      assert.ok(state.token.length > 0);
      const auth = {
        'content-type': 'application/json',
        authorization: `Bearer ${state.token}`,
      };

      const bad = await fetch(`${url}/api/v1/agents`, {
        method: 'POST',
        headers: auth,
        body: '{}',
      });
      assert.equal(bad.status, 400);

      // a non-JSON write is refused — the loopback CSRF guard
      const forged = await fetch(`${url}/api/v1/agents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${state.token}` },
        body: '{"molStep":"fx-1"}',
      });
      assert.equal(forged.status, 415);

      await stop(child);
      // shutdown retracts the discovery file — a stale URL must not
      // outlive the server it points at
      assert.equal(existsSync(stateFile), false);
    } finally {
      await teardownServeFixture(root, join(main, '.git', 'bro', 'serve.json'), async () => {
        if (child !== undefined && child.exitCode === null) {
          child.kill('SIGKILL');
        }
      });
    }
  });

  test('a second serve refuses while the first is alive', async () => {
    const { root, main } = initRepo('bro-serve-e2e-');
    const { binDir, db } = installFakeBd(root, []);
    const env = {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FAKE_BD_DB: db,
    };
    let child: ChildProcess | undefined;
    try {
      child = (await startServe(main, env)).child;
      const second = spawn(process.execPath, [CLI_DIST, 'serve'], {
        cwd: main,
        env: e2eEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = await new Promise<{ code: number | null; err: string }>(resolve => {
        let err = '';
        // bounded wait — if the refuse logic regresses and the second
        // serve binds instead of exiting, kill it and fail the test
        // rather than hanging the suite
        const timer = setTimeout(() => {
          second.kill('SIGKILL');
          resolve({ code: null, err: `${err} — timed out waiting for exit` });
        }, 15_000);
        second.stderr!.on('data', (d: Buffer) => {
          err += d.toString('utf8');
        });
        second.once('exit', code => {
          clearTimeout(timer);
          resolve({ code, err });
        });
      });
      assert.equal(result.code, 1);
      assert.match(result.err, /already serving/);
    } finally {
      await teardownServeFixture(root, join(main, '.git', 'bro', 'serve.json'), async () => {
        if (child !== undefined) {
          const c = child;
          await stop(c).catch(() => c.kill('SIGKILL'));
        }
      });
    }
  });

  test('a killed listener is respawned on its bound port by the watchdog', async () => {
    const { root, main } = initRepo('bro-watchdog-e2e-');
    const { binDir, db } = installFakeBd(root, []);
    const stateFile = join(main, '.git', 'bro', 'serve.json');
    let livePid: number | undefined;
    try {
      const { child, url } = await startServe(main, {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FAKE_BD_DB: db,
      });
      const firstPid = child.pid!;
      child.kill('SIGKILL');
      // the watchdog polls serve.json, finds the recorded pid dead, and
      // respawns `bro serve` on the bound port — no client call needed
      const deadline = Date.now() + 30_000;
      let pid = firstPid;
      while (Date.now() < deadline && pid === firstPid) {
        try {
          pid = (JSON.parse(readFileSync(stateFile, 'utf8')) as { pid: number }).pid;
        } catch {
          /* record momentarily absent mid-handoff */
        }
        await new Promise(r => setTimeout(r, 250));
      }
      assert.notEqual(pid, firstPid, 'watchdog never respawned the listener');
      livePid = pid;
      const health = await fetch(`${url}/api/v1/health`);
      assert.equal(health.status, 200);
      const h = (await health.json()) as { ok: boolean; pid: number };
      assert.equal(h.pid, pid);
    } finally {
      await teardownServeFixture(root, stateFile, async () => {
        if (livePid !== undefined) {
          await stopPid(livePid);
        }
      });
    }
  });

  test('ensure on a dead port spawns the listener and prints its token', async () => {
    const { root, main } = initRepo('bro-ensure-e2e-');
    const { binDir, db } = installFakeBd(root, []);
    const port = 45300 + (process.pid % 500);
    let spawnedPid: number | undefined;
    try {
      const r = runCli(['serve', 'ensure', '--port', String(port)], {
        cwd: main,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, FAKE_BD_DB: db },
      });
      assert.equal(r.code, 0, r.stderr);
      const token = r.stdout.trim();
      assert.ok(token.length > 0);

      // the spawned serve is detached — its discovery file is the
      // handle; token + health must agree with it
      const stateFile = join(main, '.git', 'bro', 'serve.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        pid: number;
        url: string;
        token: string;
      };
      spawnedPid = state.pid;
      assert.equal(state.url, `http://127.0.0.1:${port}`);
      assert.equal(state.token, token);
      const health = await fetch(`${state.url}/api/v1/health`);
      assert.equal(health.status, 200);

      // a second ensure is idempotent — same live listener, same token
      const again = runCli(['serve', 'ensure', '--port', String(port)], {
        cwd: main,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, FAKE_BD_DB: db },
      });
      assert.equal(again.code, 0, again.stderr);
      assert.equal(again.stdout.trim(), token);
    } finally {
      await teardownServeFixture(root, join(main, '.git', 'bro', 'serve.json'), async () => {
        if (spawnedPid !== undefined) {
          await stopPid(spawnedPid);
        }
      });
    }
  });
});
