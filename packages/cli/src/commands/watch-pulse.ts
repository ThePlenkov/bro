/**
 * The session pulse — the orchestrator-owned cadence that replaced the
 * systemd/crontab installs (bro-killn; spec specs/bro-killn.md). Two
 * files under `<git-common>/bro/`:
 *
 *   pulse.json   durable want-marker — `bro watch install` writes it,
 *                session-start rearms a dead pulse from it
 *   pulse.lock   the liveness hold — a running `bro watch --every` keeps
 *                it renews its lock hold for its lifetime (spec bro-2duu9); live
 *                pulse = lock-holder pid alive
 *
 * The orchestrator predicate is the same one the mailbox uses for its
 * `orchestrator` address: `BRO_AGENT_ID` unset means the session is an
 * orchestrator — spawned workers pin it and must never arm the cadence.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  loadConfig,
  lockHolderPid,
  pidAlive,
  procStat,
  staleLock,
  type Connector,
} from '@broject/core';
import { MAX_INTERVAL_SEC, MIN_INTERVAL_SEC } from './drive-config.ts';
import { orchestratorRoleAllows, roleSessionOf } from './orchestrator-role.ts';
import { SELF_ENTRY } from './self-entry.ts';
import { readWantMarker } from './want-marker.ts';
import { type WatchConfig, watchSection } from './watch-config.ts';

export interface PulseMarker {
  /** tick cadence the armed pulse runs `--every` at */
  everySec: number;
  armedAt: string;
}

export function pulseMarkerPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'pulse.json');
}

export function pulseLockPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'pulse.lock');
}

/** The want-record — null when absent, malformed, or the repo has no
 *  common dir; readWantMarker owns the torn/cadence verdict. */
export function readPulseMarker(dir: string): PulseMarker | null {
  return readWantMarker(pulseMarkerPath(dir));
}

export type ArmState = 'armed' | 'updated' | 'already';

/** Write the want-marker (tmp+rename — the mailbox drop rule). Same
 *  cadence is `already` and leaves the file alone; a changed one is
 *  `updated`. */
export function armPulse(dir: string, everySec: number): { state: ArmState; marker: PulseMarker } {
  if (!Number.isFinite(everySec) || everySec < MIN_INTERVAL_SEC || everySec > MAX_INTERVAL_SEC) {
    throw new Error(
      `pulse cadence needs a seconds value ≥${MIN_INTERVAL_SEC} up to ${MAX_INTERVAL_SEC}s, got "${everySec}"`
    );
  }
  const file = pulseMarkerPath(dir);
  if (file === null) {
    throw new Error('not a git repository — the pulse marker has no common dir to live in');
  }
  const cur = readPulseMarker(dir);
  if (cur !== null && cur.everySec === everySec) {
    return { state: 'already', marker: cur };
  }
  const marker: PulseMarker = { everySec, armedAt: new Date().toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(tmp, JSON.stringify(marker, null, 2));
  renameSync(tmp, file);
  return { state: cur === null ? 'armed' : 'updated', marker };
}

export type DisarmState = 'disarmed' | 'absent' | 'unknown';

/** Remove the want-marker. The running pulse (if any) keeps its lock —
 *  disarming only drops the rearm intent. */
export function disarmPulse(dir: string): DisarmState {
  const file = pulseMarkerPath(dir);
  if (file === null) {
    return 'unknown';
  }
  if (!existsSync(file)) {
    return 'absent';
  }
  try {
    rmSync(file);
    return 'disarmed';
  } catch {
    return 'unknown';
  }
}

/** Is a `bro watch --every` alive on this repo? The lock's holder pid
 *  bounded by the contender's steal rule is the answer: `pidAlive`
 *  alone is reuse-blind (the token is `pid:hex`, no start time — a
 *  recycled pid would mask a dead pulse forever), so a hold whose
 *  lock hold aged past the abandoned bound doesn't count even while
 *  its pid lives. A real holder renews its lock hold far under the bound. */
export function pulseLive(dir: string): { live: boolean; pid?: number } {
  const lock = pulseLockPath(dir);
  if (lock === null || !existsSync(lock) || staleLock(lock)) {
    return { live: false };
  }
  const pid = lockHolderPid(lock);
  return pid !== null && pidAlive(pid) ? { live: true, pid } : { live: false };
}

/** The orchestrator predicate — `BRO_AGENT_ID` unset/empty, identical
 *  to the `orchestrator` mailbox address rule in core/notify.ts.
 *  Spawned workers pin the var at spawn; they never arm pulses. */
export function isOrchestratorSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const id = env.BRO_AGENT_ID;
  return id === undefined || id === '';
}

export interface PulseSpawn {
  pid: number;
  spawnedAt: string;
  /** the child's /proc start time — pins the pid against reuse; absent
   *  on older records, which the rearm decision trusts only briefly
   *  after `spawnedAt` (the pre-lock window is seconds anyway) */
  pidStart?: string;
}

/** `<git-common>/bro/pulse.spawn.json` — the last rearm's child. A live
 *  recorded pid suppresses the next rearm whether it already holds the
 *  lock (the pulse) or still waits behind another contender (a standby)
 *  — without it every postTool would pile another standby on a dead
 *  incumbent. */
export function pulseSpawnPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'pulse.spawn.json');
}

/** Shared record parse — the rig pulse stores the same spawn contract at
 *  its own path, so the shape lives once here (sonar duplication cap). */
export function parsePulseSpawn(raw: unknown): PulseSpawn | null {
  const r = raw as { pid?: unknown; spawnedAt?: unknown; pidStart?: unknown };
  return typeof r.pid === 'number' &&
    Number.isInteger(r.pid) &&
    r.pid > 0 &&
    typeof r.spawnedAt === 'string'
    ? {
        pid: r.pid,
        spawnedAt: r.spawnedAt,
        pidStart: typeof r.pidStart === 'string' ? r.pidStart : undefined,
      }
    : null;
}

export function readPulseSpawn(dir: string): PulseSpawn | null {
  const file = pulseSpawnPath(dir);
  if (file === null || !existsSync(file)) {
    return null;
  }
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    return parsePulseSpawn(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export function writePulseSpawn(dir: string, record: PulseSpawn): void {
  const file = pulseSpawnPath(dir);
  if (file === null) {
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, file);
}

/** Records without a `pidStart` are trusted only within this window of
 *  `spawnedAt` — long enough to cover the pre-lock window, short enough
 *  that a reused pid can't impersonate the child forever. Either side:
 *  a future-dated record (a stepped clock, a foreign write) must not
 *  turn a negative age into unlimited trust. */
const SPAWN_TRUST_MS = 120_000;

/** A recorded pid is trusted with its stored start time; records that
 *  predate the field get the bounded post-spawn window only — a reused
 *  pid must not suppress the rearm forever. Shared with the rig pulse
 *  (same spawn-record contract) so the pin can't drift. */
export function spawnedAlive(spawned: PulseSpawn, now: number = Date.now()): boolean {
  if (spawned.pidStart !== undefined) {
    return pidAlive(spawned.pid, spawned.pidStart);
  }
  const spawnedAt = Date.parse(spawned.spawnedAt);
  if (!Number.isFinite(spawnedAt) || Math.abs(now - spawnedAt) > SPAWN_TRUST_MS) {
    return false;
  }
  return pidAlive(spawned.pid);
}

export type PulseRearm = { kind: 'quiet' } | { kind: 'rearm'; everySec: number; forSec: number };

/** The postTool checkpoint decision — armed marker + dead pulse +
 *  orchestrator + no live spawned child → rearm the bounded window.
 *  Pure: the probe spawns on 'rearm', everything else stays quiet. */
export function pulseRearm(
  dir: string,
  pulseSec: number,
  env: NodeJS.ProcessEnv = process.env
): PulseRearm {
  if (!isOrchestratorSession(env)) {
    return { kind: 'quiet' };
  }
  const marker = readPulseMarker(dir);
  if (marker === null || pulseLive(dir).live) {
    return { kind: 'quiet' };
  }
  const spawned = readPulseSpawn(dir);
  if (spawned !== null && spawnedAlive(spawned)) {
    return { kind: 'quiet' };
  }
  return { kind: 'rearm', everySec: marker.everySec, forSec: Math.max(pulseSec, marker.everySec) };
}

/** Fire-and-forget the bounded window — detached, unref'd, stdio
 *  ignored: the hook exits on its timeout budget while the child takes
 *  pulse.lock (or stands by behind a contender and inherits later).
 *  `SELF_ENTRY` re-runs this CLI entry so npx/dist/source installs
 *  all re-spawn themselves. */
export function spawnPulse(dir: string, everySec: number, forSec: number): number | null {
  if (SELF_ENTRY === null) {
    return null;
  }
  try {
    const child = spawn(
      process.execPath,
      [SELF_ENTRY, 'watch', '--every', String(everySec), '--for', String(forSec), '--notify'],
      { cwd: dir, detached: true, stdio: 'ignore' }
    );
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}

/** The session-start rearm nudge — armed marker + no live pulse +
 *  orchestrator session → the rearm command; everything else is quiet.
 *  `--for` floors at the cadence so a weird config can't suggest an
 *  invalid pair (`--for` must be ≥ `--every`). */
export function pulseNudge(
  dir: string,
  pulseSec: number,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!isOrchestratorSession(env)) {
    return null;
  }
  const marker = readPulseMarker(dir);
  if (marker === null || pulseLive(dir).live) {
    return null;
  }
  const win = Math.max(pulseSec, marker.everySec);
  return (
    `watch pulse armed (every ${marker.everySec}s) but not live — rearm: ` +
    `\`bro watch --every ${marker.everySec} --for ${win} --notify\`; ` +
    'on window end run one `bro drive` pass, digest, re-arm'
  );
}

/** The watch connector — the pulse's contribution to the lifecycle:
 *  session-start (and post-compaction, same probe) rearms the armed
 *  marker when no live `bro watch --every` holds the pulse lock.
 *  Orchestrator sessions only — a spawned worker (BRO_AGENT_ID pinned)
 *  never sees the nudge, so workers never recurse watchers (bro-killn).
 *  Lives here, not in watch.ts, so plugins.ts can register it without
 *  pulling the command's dependency tree into a circular import. */
export const watchConnector: Connector = {
  name: 'watch',
  hooks: () => ({
    // Session start is the only rearm checkpoint. A watch window already
    // performs its own repeated sweep; rearming from every postTool event
    // made a dead/short-lived child start another full gh fleet sweep on
    // every subsequent tool call (and multiplied that cost across sessions).
    // An operator can start another bounded window explicitly after expiry.
    sessionStart(ctx) {
      return pulseCheckpoint(ctx.dir, 'session start', ctx.sessionId);
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): supervisor rearm belongs to the
  // code+ planes — orchestrate runs supervisors, code works under them;
  // plan/review/observe never pay the checkpoint.
  activeIn: {
    sessionStart: ['code', 'orchestrate'],
  },
};

/** One checkpoint for every lifecycle event: decide, spawn, record,
 *  report. A failure anywhere stays silent — a probe must never break
 *  the hook event it rode in on. The role gate (bro-izpyk.3) runs only
 *  when a rearm is actually due — the claims read is the expensive leg,
 *  so quiet checkpoints never pay it. */
async function pulseCheckpoint(dir: string, where: string, sessionId?: string): Promise<string[]> {
  try {
    const r = pulseRearm(dir, pulseCfg(dir).pulseSec);
    if (r.kind !== 'rearm') {
      return [];
    }
    if (!(await orchestratorRoleAllows({ dir, session: roleSessionOf({ sessionId }) }))) {
      return [];
    }
    const pid = spawnPulse(dir, r.everySec, r.forSec);
    if (pid === null) {
      return [];
    }
    writePulseSpawn(dir, {
      pid,
      spawnedAt: new Date().toISOString(),
      pidStart: procStat(pid)?.start,
    });
    return [
      `watch pulse rearmed on ${where} — spawned ` +
        `\`bro watch --every ${r.everySec} --for ${r.forSec} --notify\` (pid ${pid})`,
    ];
  } catch {
    return [];
  }
}

function pulseCfg(dir: string): WatchConfig {
  return (
    (loadConfig(dir, { watch: watchSection }).watch as WatchConfig | undefined) ??
    watchSection(undefined)
  );
}
