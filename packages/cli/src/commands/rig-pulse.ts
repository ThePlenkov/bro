/**
 * The rig pulse — the rig freshness cadence under the session-pulse
 * model (bro-killn; spec specs/bro-killn.md). OS schedulers are outside
 * the agent-plugin horizon, so `bro rig install` never writes a
 * systemd unit or a crontab line — it writes a durable want-marker and
 * the session's checkpoint probes rearm a bounded `bro rig watch`
 * window from it. Three files under `<git-common>/bro/`:
 *
 *   rig-pulse.json        durable want-marker — `bro rig install` writes
 *                         it; session checkpoints rearm from it
 *   rig-pulse.lock        the liveness hold — a running `bro rig watch`
 *                         keeps it for its lifetime; live pulse =
 *                         lock-holder pid alive
 *   rig-pulse.spawn.json  the last rearm's child — a live recorded pid
 *                         suppresses the next rearm (the standby rule)
 *
 * The marker records the resolved `--repo`: the rearm must find the rig
 * again without re-running flag/config resolution. Orchestrator
 * sessions only — the BRO_AGENT_ID predicate is shared with the watch
 * pulse (`isOrchestratorSession`); spawned workers never rearm a
 * cadence they don't own.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  type Connector,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  loadConfig,
  lockHolderPid,
  pidAlive,
  procStat,
  staleLock,
  supervise,
  worktreeGitDir,
} from '@broject/core';
import { orchestratorRoleAllows, roleSessionOf } from './orchestrator-role.ts';
import { type RigConfig, rigSection } from './rig-config.ts';
import { SELF_ENTRY } from './self-entry.ts';
import { readWantMarker } from './want-marker.ts';
import {
  isOrchestratorSession,
  type PulseSpawn,
  parsePulseSpawn,
  spawnedAlive,
} from './watch-pulse.ts';

export interface RigPulseMarker {
  /** the resolved rig checkout — `bro rig watch --repo` on rearm */
  repo: string;
  everySec: number;
  armedAt: string;
}

export function rigPulseMarkerPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'rig-pulse.json');
}

export function rigPulseMarkerPathUncertain(dir: string): {
  path: string | null;
  uncertain: boolean;
} {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    // If we got null from bounded probe, could be timeout or truly missing
    // Try without timeout to distinguish
    const common2 = gitCommonDir(dir);
    if (common2 === null) {
      return { path: null, uncertain: false };
    }
    return { path: join(common2, 'bro', 'rig-pulse.json'), uncertain: false };
  }
  return { path: join(common, 'bro', 'rig-pulse.json'), uncertain: false };
}

export function rigPulseLockPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'rig-pulse.lock');
}

/** The want-record — null when absent, malformed, or the repo has no
 *  common dir; readWantMarker owns the torn/cadence verdict. `repo` is
 *  required — a rearm without it would land on whatever checkout cwd
 *  happens to resolve. */
export function readRigPulseMarker(dir: string): RigPulseMarker | null {
  const raw = readWantMarker(rigPulseMarkerPath(dir));
  return raw !== null && typeof raw.repo === 'string' && raw.repo.trim() !== ''
    ? { repo: raw.repo, everySec: raw.everySec, armedAt: raw.armedAt }
    : null;
}

export type ArmState = 'armed' | 'updated' | 'already';

/** Write the want-marker (tmp+rename — the mailbox drop rule). Same
 *  repo+cadence is `already`; a changed one is `updated`. */
export function armRigPulse(
  dir: string,
  repo: string,
  everySec: number
): { state: ArmState; marker: RigPulseMarker } {
  const file = rigPulseMarkerPath(dir);
  if (file === null) {
    throw new Error('not a git repository — the rig pulse marker has no common dir to live in');
  }
  const cur = readRigPulseMarker(dir);
  if (cur !== null && cur.repo === repo && cur.everySec === everySec) {
    return { state: 'already', marker: cur };
  }
  const marker: RigPulseMarker = { repo, everySec, armedAt: new Date().toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(tmp, JSON.stringify(marker, null, 2));
  renameSync(tmp, file);
  return { state: cur === null ? 'armed' : 'updated', marker };
}

/** Remove the want-marker. A running `bro rig watch` keeps its lock —
 *  disarming only drops the rearm intent. */
export type DisarmRigState = 'disarmed' | 'absent' | 'unknown';

export function disarmRigPulse(dir: string): DisarmRigState {
  const file = rigPulseMarkerPath(dir);
  if (file === null) {
    // Could not determine git common dir (timeout or error) - treat as unknown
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

/** Is a `bro rig watch` alive on this repo? The lock's holder pid
 *  bounded by the contender's steal rule is the answer: `pidAlive`
 *  alone is reuse-blind (the token is `pid:hex`, no start time — a
 *  recycled pid would mask a dead pulse forever), so a hold whose
 *  lock hold aged past the abandoned bound doesn't count even while
 *  its pid lives. A real holder renews its lock hold far under the bound. */
export function rigPulseLive(dir: string): { live: boolean; pid?: number } {
  const lock = rigPulseLockPath(dir);
  if (lock === null || !existsSync(lock) || staleLock(lock)) {
    return { live: false };
  }
  const pid = lockHolderPid(lock);
  return pid !== null && pidAlive(pid) ? { live: true, pid } : { live: false };
}

/** The status read — what `rig status` prints as the cadence state. */
export function rigPulseState(dir: string): string {
  const marker = readRigPulseMarker(dir);
  if (marker === null) {
    return 'absent — `bro rig install` arms the session pulse';
  }
  const live = rigPulseLive(dir);
  return live.live
    ? `armed every ${marker.everySec}s — live (pid ${live.pid})`
    : `armed every ${marker.everySec}s — dead (session checkpoints rearm)`;
}

export type { PulseSpawn };

export function rigPulseSpawnPath(dir: string): string | null {
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'rig-pulse.spawn.json');
}

export function readRigPulseSpawn(dir: string): PulseSpawn | null {
  const file = rigPulseSpawnPath(dir);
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

export function writeRigPulseSpawn(dir: string, record: PulseSpawn): void {
  const file = rigPulseSpawnPath(dir);
  if (file === null) {
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, file);
}

export type RigPulseRearm =
  | { kind: 'quiet' }
  | { kind: 'rearm'; repo: string; everySec: number; forSec: number };

/** The checkpoint decision — armed marker + dead pulse + orchestrator +
 *  no live spawned child → rearm the bounded window. Pure: the probe
 *  spawns on 'rearm', everything else stays quiet. */
export function rigPulseRearm(
  dir: string,
  pulseSec: number,
  env: NodeJS.ProcessEnv = process.env
): RigPulseRearm {
  if (!isOrchestratorSession(env)) {
    return { kind: 'quiet' };
  }
  const marker = readRigPulseMarker(dir);
  if (marker === null || rigPulseLive(dir).live) {
    return { kind: 'quiet' };
  }
  const spawned = readRigPulseSpawn(dir);
  if (spawned !== null && spawnedAlive(spawned)) {
    return { kind: 'quiet' };
  }
  return {
    kind: 'rearm',
    repo: marker.repo,
    everySec: marker.everySec,
    forSec: Math.max(pulseSec, marker.everySec),
  };
}

/** Fire-and-forget the bounded window — detached, unref'd, stdio
 *  ignored, `SELF_ENTRY` re-runs this CLI entry so npx/dist/source
 *  installs all re-spawn themselves (a relative argv[1] would resolve
 *  against the child's cwd and never find the CLI). The marker's repo
 *  rides `--repo` explicitly — the child never re-derives the target
 *  from cwd. */
export function spawnRigPulse(
  dir: string,
  repo: string,
  everySec: number,
  forSec: number
): number | null {
  // the marker is repo-local writable state — before its `repo` can
  // steer the child it must name a worktree of THIS repo: an absolute
  // path whose common dir is the marker's own. A foreign checkout's
  // refresh commands would otherwise run under our cadence (CWE-73).
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (
    SELF_ENTRY === null ||
    common === null ||
    !isAbsolute(repo) ||
    !existsSync(repo) ||
    worktreeGitDir(repo) === null ||
    gitCommonDir(repo, GIT_SYNC_PROBE_TIMEOUT_MS) !== common
  ) {
    return null;
  }
  try {
    const child = spawn(
      process.execPath,
      [
        SELF_ENTRY,
        'rig',
        'watch',
        '--repo',
        repo,
        '--every',
        String(everySec),
        '--for',
        String(forSec),
      ],
      { cwd: repo, detached: true, stdio: 'ignore' }
    );
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}

/** The rig connector — the rig pulse's contribution to the lifecycle:
 *  session-start (and every tool call, same probe) rearms the armed
 *  marker when no live `bro rig watch` holds its lock. Orchestrator
 *  sessions only — same guard as the watch pulse (bro-killn). */
export const rigConnector: Connector = {
  name: 'rig',
  hooks: () => ({
    sessionStart(ctx) {
      return rigPulseCheckpoint(ctx.dir, 'session start', ctx.sessionId);
    },
    postTool(ctx) {
      return rigPulseCheckpoint(ctx.dir, 'tool call', ctx.sessionId);
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): rig supervision is a code+
  // plane duty — orchestrate supervises, code works; passive modes
  // never checkpoint.
  activeIn: {
    sessionStart: ['code', 'orchestrate'],
    postTool: ['code', 'orchestrate'],
  },
};

/** One checkpoint for every lifecycle event: decide, spawn, record,
 *  report. A failure anywhere stays silent — a probe must never break
 *  the hook event it rode in on. */
async function rigPulseCheckpoint(
  dir: string,
  where: string,
  sessionId?: string
): Promise<string[]> {
  try {
    const r = rigPulseRearm(dir, rigCfg(dir).pulseSec);
    if (r.kind !== 'rearm') {
      return [];
    }
    // role gate (bro-izpyk.3) — only when a rearm is due, same ordering
    // argument as watch-pulse's checkpoint
    if (!(await orchestratorRoleAllows({ dir, session: roleSessionOf({ sessionId }) }))) {
      return [];
    }
    const ownership = await supervise<number | null>({
      name: 'rig freshness',
      env: process.env,
      detached: async () => spawnRigPulse(dir, r.repo, r.everySec, r.forSec),
    });
    const pid = ownership.handle;
    if (pid === null) {
      return [];
    }
    writeRigPulseSpawn(dir, {
      pid,
      spawnedAt: new Date().toISOString(),
      pidStart: procStat(pid)?.start,
    });
    return [
      `rig pulse rearmed on ${where} — spawned ` +
        `\`bro rig watch --repo ${r.repo} --every ${r.everySec} --for ${r.forSec}\` (pid ${pid})`,
    ];
  } catch {
    return [];
  }
}

function rigCfg(dir: string): RigConfig {
  return (
    (loadConfig(dir, { rig: rigSection }).rig as RigConfig | undefined) ?? rigSection(undefined)
  );
}
