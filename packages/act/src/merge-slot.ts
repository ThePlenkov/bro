/**
 * Merge-slot integration — BRO-71 coordinate merge lanes serialize the merge
 * critical section across parallel agent sessions. The facade lease is the
 * authority; the small coordinate-state projection exists only because the
 * v1 contract has no merge-slot get/list operation and callers still need the
 * legacy holder string for diagnostics and crashed-owner compare-release.
 *
 * Everything here remains fail-open for backend unavailability: coordination
 * is a bonus, never a gate of the merge itself. Lockfile/plugin resolution
 * errors still fail loudly through the coordinate runtime.
 */
import { timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type Actor,
  beadsDirAsync,
  createCoordinateFacade,
  type CoordinateFacade,
  type SlotAcquire,
  gitCommonDir,
  gitTry,
  machineToken,
  mergeSlotOwnerName,
  parseSlotAcquire,
  parseSlotCheck,
  pidAlive,
  projectId,
  projectIdAsync,
} from '@broject/core';

export type MergeSlot = SlotAcquire;

/** `bd merge-slot acquire --json` output → slot outcome. Exported for
 *  tests — the shapes are the legacy connector's contract with bd. */
export const parseAcquire = parseSlotAcquire;

/** `bd merge-slot check --json` output → current holder or null. */
export const parseCheck = parseSlotCheck;

export interface SlotOwnerProcess {
  pid: number;
  start: string;
}

const PROJECTION_DIMENSION = 'merge-slot';
/** Legacy bd merge slots had no expiry, but BRO-71 leases require a positive
 *  TTL. Thirty minutes is long enough for a merge critical section while making
 *  a crashed or rebooted owner self-recovering; live owners renew through the
 *  heartbeat below. */
const MERGE_LEASE_TTL_MS = 30 * 60 * 1000;
const MERGE_HEARTBEAT_MS = 10 * 60 * 1000;
const PROJECTION_WRITE_ATTEMPTS = 3;

interface MergeProjection {
  holder: string | null;
  token?: string;
  acquiredAt?: string;
  expiresAt?: string;
}

interface HeldLease {
  lane: string;
  owner: Actor;
  token: string;
  active: boolean;
  heartbeat: NodeJS.Timeout;
}

/** Process-local lease memory. The projection is the cross-process recovery
 *  path; this map covers same-process release even when the state projection
 *  write is lost, preserves the exact acquired lane across identity-probe
 *  drift, and distinguishes an active nested acquire from a lease whose
 *  logical merge ended with a failed release. */
const heldLeases = new Map<string, HeldLease>();

function digitString(text: string): boolean {
  return text !== '' && Array.from(text).every(ch => ch >= '0' && ch <= '9');
}

/** Decode the strong process identity `mergeSlotOwnerName` writes, but
 *  only for the current machine — a pid in a synced replica means nothing
 *  somewhere else. Legacy actor-only holders, foreign/ambiguous machine
 *  identities, and malformed fields are unverifiable, never stale. */
export function slotOwnerProcess(
  holder: string,
  host: string = hostname(),
  machine: string = machineToken(host)
): SlotOwnerProcess | undefined {
  const fields = holder.split('|');
  if (fields[0] !== 'bro-pid' || fields.length < 5 || machine === '') {
    return undefined;
  }
  let ownerMachine: string;
  try {
    ownerMachine = decodeURIComponent(fields[1] ?? '');
  } catch {
    return undefined;
  }
  if (ownerMachine !== machine) {
    return undefined;
  }
  const pidText = fields[2] ?? '';
  let start: string;
  try {
    start = decodeURIComponent(fields[3] ?? '');
  } catch {
    return undefined;
  }
  const pid = Number(pidText);
  if (!digitString(pidText) || start === '' || !Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  return { pid, start };
}

/** Best-effort actor identity compatible with bd's public chain where the
 *  inputs are not backend-private: env first, then git user.name, then USER.
 *  bd's own config actor is backend-private and intentionally not read here. */
function firstText(values: string[]): string {
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function localActorId(dir: string): string {
  const env = firstText([process.env.BEADS_ACTOR ?? '', process.env.BD_ACTOR ?? '']);
  if (env !== '') return env;
  const git = gitTry(['-C', dir, 'config', 'user.name'], 3_000);
  if (git.code === 0 && git.out.trim() !== '') return git.out.trim();
  const user = process.env.USER?.trim();
  if (user === undefined || user === '') return 'unknown';
  return user;
}

function mergeActor(dir: string): Actor {
  const session = firstText([process.env.BRO_AGENT_ID ?? '', process.env.BRO_SESSION_ID ?? '']);
  return {
    kind: 'agent',
    id: mergeSlotOwnerName(localActorId(dir)),
    host: hostname(),
    ...(session === '' ? {} : { session }),
  };
}

function systemActor(): Actor {
  return { kind: 'system', id: 'bro-merge-slot' };
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectionOf(value: unknown): MergeProjection | undefined {
  if (!objectRecord(value)) return undefined;
  const holder = value.holder;
  if (holder !== null && typeof holder !== 'string') return undefined;
  const token = value.token;
  return {
    holder,
    ...(typeof token === 'string' ? { token } : {}),
    ...(typeof value.acquiredAt === 'string' ? { acquiredAt: value.acquiredAt } : {}),
    ...(typeof value.expiresAt === 'string' ? { expiresAt: value.expiresAt } : {}),
  };
}

/** The complete primitive triple every operation needs. Grouping it is not
 *  just a code-health seam: dir, facade, and lane must move together or one
 *  caller can accidentally project one repository's lane into another store. */
interface MergeSlotContext {
  dir: string;
  facade: CoordinateFacade;
  lane: string;
}

function readProjection(ctx: MergeSlotContext): MergeProjection | undefined {
  const result = ctx.facade.commandSync({
    op: 'state.get',
    dimension: PROJECTION_DIMENSION,
    key: ctx.lane,
    actor: systemActor(),
  });
  if (result.status === 'error') return undefined;
  return projectionOf(result.value.value);
}

interface ProjectionWrite {
  projection: MergeProjection;
  baseRevision?: string;
}

function putProjection(ctx: MergeSlotContext, write: ProjectionWrite): boolean {
  const result = ctx.facade.commandSync({
    op: 'state.put',
    dimension: PROJECTION_DIMENSION,
    key: ctx.lane,
    value: write.projection,
    ...(write.baseRevision === undefined ? {} : { baseRevision: write.baseRevision }),
    actor: systemActor(),
  });
  return result.status === 'ok';
}

/** The projection is derived, never authoritative. CAS retry where a row
 *  exists; first creation is intentionally unconditional because BRO-71 v1
 *  has no compare-and-create primitive (the same contract gap the pilot hit). */
function writeProjection(ctx: MergeSlotContext, projection: MergeProjection): boolean {
  for (let attempt = 0; attempt < PROJECTION_WRITE_ATTEMPTS; attempt += 1) {
    const current = ctx.facade.commandSync({
      op: 'state.get',
      dimension: PROJECTION_DIMENSION,
      key: ctx.lane,
      actor: systemActor(),
    });
    if (current.status === 'error' && current.error.code !== 'not_found') continue;
    const baseRevision = current.status === 'ok' ? current.value.revision : undefined;
    if (putProjection(ctx, { projection, baseRevision })) return true;
  }
  return false;
}

function mergeLane(dir: string): string | undefined {
  try {
    return `merge:${projectId(dir)}`;
  } catch {
    return undefined;
  }
}

async function mergeLaneAsync(dir: string): Promise<string | undefined> {
  try {
    return `merge:${await projectIdAsync(dir)}`;
  } catch {
    return undefined;
  }
}

interface LeaseSnapshot {
  owner: Actor;
  token: string;
  acquiredAt: string;
  expiresAt: string;
}

function heartbeatLease(ctx: MergeSlotContext, held: HeldLease): void {
  const result = ctx.facade.commandSync({
    op: 'merge.heartbeat',
    lane: held.lane,
    token: held.token,
    ttlMs: MERGE_LEASE_TTL_MS,
    actor: held.owner,
  });
  if (result.status === 'ok') {
    writeProjection(ctx, projectionForLease(result.value));
    return;
  }
  if (result.error.code !== 'conflict') return;
  const current = heldLeases.get(ctx.dir);
  if (current?.token === held.token) current.active = false;
  clearInterval(held.heartbeat);
}

function startHeartbeat(ctx: MergeSlotContext, lease: LeaseSnapshot): NodeJS.Timeout {
  const timer = setInterval(() => {
    const held = heldLeases.get(ctx.dir);
    if (held?.token === lease.token && held.active) heartbeatLease(ctx, held);
  }, MERGE_HEARTBEAT_MS);
  timer.unref();
  return timer;
}

function rememberHeld(ctx: MergeSlotContext, lease: LeaseSnapshot): void {
  heldLeases.set(ctx.dir, {
    lane: ctx.lane,
    owner: lease.owner,
    token: lease.token,
    active: true,
    heartbeat: startHeartbeat(ctx, lease),
  });
}

function deactivateHeld(ctx: MergeSlotContext): void {
  const held = heldLeases.get(ctx.dir);
  if (held?.lane !== ctx.lane) return;
  held.active = false;
  clearInterval(held.heartbeat);
}

function forgetHeld(ctx: MergeSlotContext): void {
  const held = heldLeases.get(ctx.dir);
  if (held !== undefined) clearInterval(held.heartbeat);
  heldLeases.delete(ctx.dir);
}

/** Bounded sync twin of core `beadsDir`: merge acquisition must fail open on
 *  a stalled repository probe rather than waiting forever before it can even
 *  construct the facade. */
function syncBeadsDir(dir: string): string | null {
  const env = process.env.BEADS_DIR;
  if (env !== undefined && env !== '') return env;
  const common = gitCommonDir(dir, 3_000);
  return common === null ? null : join(dirname(common), '.beads');
}

function facadeFor(dir: string, facade?: CoordinateFacade): CoordinateFacade {
  return facade ?? createCoordinateFacade({ cwd: dir });
}

function syncContext(dir: string, facade?: CoordinateFacade): MergeSlotContext | undefined {
  if (syncBeadsDir(dir) === null) return undefined;
  const resolved = facadeFor(dir, facade);
  const lane = mergeLane(dir);
  if (lane === undefined) return undefined;
  return { dir, facade: resolved, lane };
}

/** Release must prefer the lane remembered with the token. Project identity is
 *  only a lookup for cross-process crash recovery where this process has no
 *  acquisition memory; recomputing it after a remote/config change must not
 *  retarget the release at a different lane. */
function releaseContext(dir: string, facade?: CoordinateFacade): MergeSlotContext | undefined {
  if (syncBeadsDir(dir) === null) return undefined;
  const resolved = facadeFor(dir, facade);
  const lane = heldLeases.get(dir)?.lane ?? mergeLane(dir);
  if (lane === undefined) return undefined;
  return { dir, facade: resolved, lane };
}

function positiveString(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value === '') return undefined;
  return value;
}

function sameFencingToken(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  if (leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

function heldResult(projection: MergeProjection | undefined): MergeSlot {
  const holder = positiveString(projection?.holder) ?? 'unknown holder';
  return { kind: 'held', holder };
}

function projectionForLease(lease: LeaseSnapshot): MergeProjection {
  return {
    holder: lease.owner.id,
    token: lease.token,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
  };
}

function releaseLease(ctx: MergeSlotContext, target: ReleaseTarget): boolean {
  const token = target.token;
  if (typeof token !== 'string') return false;
  return (
    ctx.facade.commandSync({
      op: 'merge.release',
      lane: ctx.lane,
      token,
      actor: { kind: 'agent', id: target.holder },
    }).status === 'ok'
  );
}

function ownerAlive(ownerProcess: SlotOwnerProcess | undefined): boolean {
  if (ownerProcess === undefined) return true; // unverifiable is never stale
  return pidAlive(ownerProcess.pid, ownerProcess.start);
}

function reclaimDeadProjectionOwner(
  ctx: MergeSlotContext,
  projection: MergeProjection | undefined
): boolean {
  const holder = positiveString(projection?.holder);
  if (holder === undefined) return false;
  const token = projection?.token;
  if (typeof token !== 'string') return false;
  if (ownerAlive(slotOwnerProcess(holder))) return false;
  return (
    ctx.facade.commandSync({
      op: 'merge.release',
      lane: ctx.lane,
      token,
      actor: { kind: 'agent', id: holder },
    }).status === 'ok'
  );
}

function mergeAcquire(ctx: MergeSlotContext, actor: Actor) {
  return ctx.facade.commandSync({
    op: 'merge.acquire',
    lane: ctx.lane,
    ttlMs: MERGE_LEASE_TTL_MS,
    actor,
  });
}

function acquireLeaseWithReclaim(ctx: MergeSlotContext, actor: Actor) {
  const first = mergeAcquire(ctx, actor);
  if (first.status === 'ok' || first.error.code !== 'conflict') return first;
  const projection = readProjection(ctx);
  if (!reclaimDeadProjectionOwner(ctx, projection)) return first;
  return mergeAcquire(ctx, actor);
}

function retryInactiveLease(ctx: MergeSlotContext): void {
  const remembered = heldLeases.get(ctx.dir);
  if (remembered === undefined || remembered.active) return;
  const releaseCtx = { ...ctx, lane: remembered.lane };
  const target = { holder: remembered.owner.id, token: remembered.token };
  if (!releaseLease(releaseCtx, target)) return;
  forgetHeld(ctx);
  clearProjection(releaseCtx, target);
}

function acquireWithFacade(ctx: MergeSlotContext): MergeSlot {
  const active = heldLeases.get(ctx.dir);
  if (active?.active === true) return { kind: 'held', holder: active.owner.id };
  retryInactiveLease(ctx);

  const actor = mergeActor(ctx.dir);
  const acquired = acquireLeaseWithReclaim(ctx, actor);
  if (acquired.status === 'error') {
    return acquired.error.code === 'conflict'
      ? heldResult(readProjection(ctx))
      : { kind: 'unavailable' };
  }
  const lease = acquired.value;
  rememberHeld(ctx, lease);
  if (writeProjection(ctx, projectionForLease(lease))) return { kind: 'acquired' };
  if (!releaseLease(ctx, { holder: lease.owner.id, token: lease.token })) {
    return { kind: 'acquired' };
  }
  forgetHeld(ctx);
  return { kind: 'unavailable' };
}

interface ReleaseTarget {
  holder: string;
  token?: string;
}

function holderMatches(holder: string, expectedHolder: string | undefined): boolean {
  if (expectedHolder === undefined) return true;
  return holder === expectedHolder;
}

function rememberedReleaseTarget(
  ctx: MergeSlotContext,
  remembered: HeldLease | undefined,
  expectedHolder?: string
): ReleaseTarget | undefined {
  if (remembered?.lane !== ctx.lane) return undefined;
  const holder = remembered.owner.id;
  if (!holderMatches(holder, expectedHolder)) return undefined;
  return { holder, token: remembered.token };
}

function projectedRecoveryTarget(
  projection: MergeProjection | undefined,
  expectedHolder: string
): ReleaseTarget | undefined {
  const holder = positiveString(projection?.holder);
  if (holder === undefined || !holderMatches(holder, expectedHolder)) return undefined;
  return { holder, token: projection?.token };
}

function releaseTarget(
  ctx: MergeSlotContext,
  projection: MergeProjection | undefined,
  expectedHolder?: string
): ReleaseTarget | undefined {
  const remembered = rememberedReleaseTarget(ctx, heldLeases.get(ctx.dir), expectedHolder);
  if (remembered !== undefined) return remembered;
  // Implicit release is only for the lease this process remembers. Using a
  // projected foreign holder without an explicit recovery argument would let
  // any caller release another live session merely because it can read state.
  if (expectedHolder === undefined) return undefined;
  return projectedRecoveryTarget(projection, expectedHolder);
}

function projectionMatchesRelease(
  projection: MergeProjection | undefined,
  target: ReleaseTarget
): boolean {
  if (projection?.holder !== target.holder) return false;
  const token = projection.token;
  const targetToken = target.token;
  if (typeof token !== 'string' || typeof targetToken !== 'string') return false;
  return sameFencingToken(token, targetToken);
}

/** Clear only the projection row for the lease this call actually released.
 *  Unlike writeProjection's retry loop, a CAS conflict is not a reason to
 *  reissue the tombstone blindly: a successor may have acquired and projected
 *  its own holder between the backend release and this derived-state write. */
function clearProjection(ctx: MergeSlotContext, target: ReleaseTarget): void {
  for (let attempt = 0; attempt < PROJECTION_WRITE_ATTEMPTS; attempt += 1) {
    const current = ctx.facade.commandSync({
      op: 'state.get',
      dimension: PROJECTION_DIMENSION,
      key: ctx.lane,
      actor: systemActor(),
    });
    if (current.status === 'error') return;
    const projection = projectionOf(current.value.value);
    if (!projectionMatchesRelease(projection, target)) return;
    if (
      putProjection(ctx, {
        projection: { holder: null },
        baseRevision: current.value.revision,
      })
    ) {
      return;
    }
  }
}

function releaseWithFacade(ctx: MergeSlotContext, expectedHolder?: string): void {
  const projection = readProjection(ctx);
  const target = releaseTarget(ctx, projection, expectedHolder);
  if (target === undefined) return;
  deactivateHeld(ctx);
  if (!releaseLease(ctx, target)) return;
  forgetHeld(ctx);
  clearProjection(ctx, target);
}

function projectionExpired(projection: MergeProjection | undefined): boolean {
  const expiresAt = projection?.expiresAt;
  if (expiresAt === undefined) return false;
  return Date.parse(expiresAt) <= Date.now();
}

function projectionHolder(projection: MergeProjection | undefined): string | null {
  const holder = positiveString(projection?.holder);
  if (holder === undefined) return null;
  if (projectionExpired(projection)) return null;
  return holder;
}

/** Try to take the merge slot for this process. `unavailable` means the
 *  coordinate backend is not usable here — callers proceed, exactly as they
 *  did when a legacy task backend had no slot primitive. */
export function acquireMergeSlot(dir: string = process.cwd()): MergeSlot {
  const ctx = syncContext(dir);
  return ctx === undefined ? { kind: 'unavailable' } : acquireWithFacade(ctx);
}

/** Release the merge slot after a merge attempt. Best-effort — a lost
 *  projection or fencing mismatch must never throw over released work. */
export function releaseMergeSlot(dir: string = process.cwd(), expectedHolder?: string): void {
  const ctx = releaseContext(dir);
  if (ctx !== undefined) releaseWithFacade(ctx, expectedHolder);
}

/** Current holder for context surfaces (session-start line), or null when
 *  the slot is free / the projection is unavailable. */
export function mergeSlotHolder(dir: string = process.cwd()): string | null {
  const ctx = syncContext(dir);
  return ctx === undefined ? null : projectionHolder(readProjection(ctx));
}

/** Async twin — the session-start probe avoids the sync git probe by resolving
 *  the store path through the async core helper before constructing the facade. */
export async function mergeSlotHolderAsync(dir: string = process.cwd()): Promise<string | null> {
  const beadsDir = await beadsDirAsync(dir);
  if (beadsDir === null) return null;
  const lane = await mergeLaneAsync(dir);
  if (lane === undefined) return null;
  const ctx: MergeSlotContext = {
    dir,
    facade: createCoordinateFacade({ cwd: dir, beadsDir }),
    lane,
  };
  return projectionHolder(readProjection(ctx));
}

/** Test seam: exercise the migration adapter without constructing a store. */
export const mergeSlotInternals = {
  acquireWithFacade,
  releaseWithFacade,
  readProjection,
  writeProjection,
  clearProjection,
  projectionHolder,
  mergeLane,
  mergeLaneAsync,
  localActorId,
  syncContext,
  releaseContext,
  heartbeatLease,
  forgetHeld,
  heldLease: (dir: string) => heldLeases.get(dir),
};
