/**
 * Fleet routing — task-class → ordered provider chain plus provider
 * walls derived from the agent registry (spec:
 * specs/fleet-routing/bro-1x7p.md). The re-dispatch chain walk is
 * performed under the spawn registry lock from provider walls derived
 * from the registry.
 */
import { SpawnError, type AgentRegistryEntry } from './agents.ts';
import { taskStoreAt } from './tasks.ts';
import {
  ProviderSurfaceError,
  requireProviderSurface,
  UnknownProviderError,
  type ProviderEntry,
} from './providers.ts';

export const ON_WALL = ['park', 'fallthrough'] as const;
/** A walled step's verdict — `park` waits the current provider's wall
 *  out, `fallthrough` walks the chain to the next un-walled entry. */
export type OnWall = (typeof ON_WALL)[number];

/** One chain link — a `providers.<name>` plus an optional inline model
 *  pin for where the bare string form isn't enough. */
export interface ChainEntry {
  provider: string;
  model?: string;
}

/** One `fleet.routing.<class>` row — the ordered provider chain plus
 *  the class's wall policy. */
export interface RoutingClass {
  chain: ChainEntry[];
  onWall?: OnWall;
}

/** `fleet.routing` — task class → routing row. */
export type RoutingTable = Record<string, RoutingClass>;

export interface FleetWallTtls {
  rateTtlMinutes: number;
  quotaTtlMinutes: number;
}

export const DEFAULT_FLEET_WALL_TTLS: FleetWallTtls = {
  rateTtlMinutes: 15,
  quotaTtlMinutes: 360,
};

export interface FleetLeaseTtls {
  roleTtlSeconds: number;
  workTtlMinutes: number;
  /** which store backs lease reads/writes — 'local' is the per-host
   *  default (today's behavior); 'git' pins every op to the origin ref
   *  store so leases serialize across hosts. Absent = local. */
  store?: 'local' | 'git';
}

export const DEFAULT_FLEET_LEASE_TTLS: FleetLeaseTtls = {
  roleTtlSeconds: 60,
  workTtlMinutes: 360,
};

function positiveNumber(value: unknown): value is number {
  if (typeof value !== 'number') {
    return false;
  }
  return Number.isFinite(value) && value > 0;
}

/** `fleet.leases` TTLs — invalid fields fall back independently. */
export function fleetLeases(raw: unknown): FleetLeaseTtls {
  const out = { ...DEFAULT_FLEET_LEASE_TTLS };
  if (raw === undefined) {
    return out;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error('bro.config: fleet.leases must be an object — section dropped');
    return out;
  }
  const obj = raw as { roleTtlSeconds?: unknown; workTtlMinutes?: unknown; store?: unknown };
  if (obj.store !== undefined) {
    if (obj.store === 'local' || obj.store === 'git') {
      out.store = obj.store;
    } else {
      console.error("bro.config: fleet.leases.store must be 'local' or 'git' — field dropped");
    }
  }
  if (obj.roleTtlSeconds !== undefined) {
    if (positiveNumber(obj.roleTtlSeconds)) {
      out.roleTtlSeconds = obj.roleTtlSeconds;
    } else {
      console.error(
        'bro.config: fleet.leases.roleTtlSeconds must be a positive number — field dropped'
      );
    }
  }
  if (obj.workTtlMinutes !== undefined) {
    if (positiveNumber(obj.workTtlMinutes)) {
      out.workTtlMinutes = obj.workTtlMinutes;
    } else {
      console.error(
        'bro.config: fleet.leases.workTtlMinutes must be a positive number — field dropped'
      );
    }
  }
  return out;
}

/** `fleet.walls` TTLs — invalid fields fall back independently. */
export function fleetWalls(raw: unknown): FleetWallTtls {
  const out = { ...DEFAULT_FLEET_WALL_TTLS };
  if (raw === undefined) {
    return out;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error('bro.config: fleet.walls must be an object — section dropped');
    return out;
  }
  const obj = raw as Record<string, unknown>;
  for (const key of ['rateTtlMinutes', 'quotaTtlMinutes'] as const) {
    const value = obj[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      console.error(`bro.config: fleet.walls.${key} must be a positive number — field dropped`);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** `fleet.router` — the optional judge classifier (M7): a call-surface
 *  provider that picks which lane an unclassed step takes. `off` is
 *  the spelled-out absent — static classes only, same as no section. */
export interface FleetRouter {
  provider: string;
  mode: 'shadow' | 'enforce' | 'off';
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

/** One chain entry — a bare provider name or {provider, model}.
 *  Bad entries drop with a warning; an empty surviving chain drops the
 *  whole class (providers.ts' field-vs-entry convention). */
function chainEntry(cls: string, i: number, v: unknown): ChainEntry | null {
  const key = `fleet.routing.${cls}.chain[${i}]`;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s !== '') {
      return { provider: s };
    }
  } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const provider = str(o.provider);
    if (provider === undefined) {
      console.error(`bro.config: ${key} requires "provider" — entry dropped`);
      return null;
    }
    const e: ChainEntry = { provider };
    if (o.model !== undefined) {
      const model = str(o.model);
      if (model === undefined) {
        console.error(`bro.config: ${key}.model must be a non-empty string — field dropped`);
      } else {
        e.model = model;
      }
    }
    return e;
  }
  console.error(`bro.config: ${key} must be a provider name or {provider, model} — entry dropped`);
  return null;
}

/** `fleet.routing` section parse — shape only; chain entries resolve
 *  against `providers` at class-resolution time (the sections parse
 *  independently, so an unknown name or an api entry is a use-time
 *  config error naming class + key, not a parse-time drop). */
export function fleetRouting(raw: unknown): RoutingTable {
  if (raw === undefined) {
    return {};
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error('bro.config: fleet.routing must be an object — section dropped');
    return {};
  }
  const out: RoutingTable = {};
  for (const [cls, v] of Object.entries(raw)) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      console.error(`bro.config: fleet.routing.${cls} must be an object — class dropped`);
      continue;
    }
    const o = v as Record<string, unknown>;
    if (!Array.isArray(o.chain)) {
      console.error(`bro.config: fleet.routing.${cls}.chain must be an array — class dropped`);
      continue;
    }
    const chain = o.chain
      .map((e, i) => chainEntry(cls, i, e))
      .filter((e): e is ChainEntry => e !== null);
    if (chain.length === 0) {
      console.error(`bro.config: fleet.routing.${cls}.chain has no usable entries — class dropped`);
      continue;
    }
    const rc: RoutingClass = { chain };
    if (o.onWall !== undefined) {
      if ((ON_WALL as readonly unknown[]).includes(o.onWall)) {
        rc.onWall = o.onWall as OnWall;
      } else {
        console.error(
          `bro.config: fleet.routing.${cls}.onWall must be one of ${ON_WALL.join('|')} — field dropped`
        );
      }
    }
    // defineProperty, not assignment — a class literally named
    // '__proto__' must land as an own key, never trigger the
    // prototype setter (same guard as providers' model ids)
    Object.defineProperty(out, cls, {
      value: rc,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** `fleet.router` section parse — {provider, mode} or nothing; either
 *  missing field drops the section (a router that can't name its
 *  provider is no router). */
export function fleetRouter(raw: unknown): FleetRouter | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const o = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  const provider = str(o.provider);
  const mode = str(o.mode);
  if (provider === undefined || (mode !== 'shadow' && mode !== 'enforce' && mode !== 'off')) {
    console.error(
      'bro.config: fleet.router requires provider + mode (shadow|enforce|off) — section dropped'
    );
    return undefined;
  }
  return { provider, mode };
}

// --- class resolution -----------------------------------------------------------

export const DEFAULT_STEP_CLASS = 'default';
export const CLASS_LABEL_PREFIX = 'class:';

/** The step bead's routing inputs — one `bd show` read: labels carry
 *  the `class:<name>` lane pin, priority feeds the onWall default, and
 *  title/description are the judge router's state (M7 — the same read
 *  serves both so a routed spawn never pays a second `bd show`).
 *  Best-effort like probeStep: a missing bead or dead store reads as
 *  "no lane declared". */
export function stepClassInfo(
  beadsDir: string,
  molStep: string
): { label?: string; priority?: number; title?: string; description?: string; needs?: string[] } {
  try {
    const row = taskStoreAt(beadsDir).get(molStep);
    const labels = Array.isArray(row?.labels) ? row.labels : [];
    const hit = labels.find(
      (l): l is string => typeof l === 'string' && l.startsWith(CLASS_LABEL_PREFIX)
    );
    const name = hit === undefined ? undefined : hit.slice(CLASS_LABEL_PREFIX.length).trim();
    const rawNeeds = row?.metadata?.['needs'];
    const needs = Array.isArray(rawNeeds)
      ? rawNeeds.filter((need): need is string => typeof need === 'string' && need.trim() !== '')
      : undefined;
    return {
      ...(name === undefined || name === '' ? {} : { label: name }),
      ...(typeof row?.priority === 'number' ? { priority: row.priority } : {}),
      ...(str(row?.title) === undefined ? {} : { title: str(row?.title) }),
      ...(str(row?.description) === undefined ? {} : { description: str(row?.description) }),
      ...(needs === undefined ? {} : { needs }),
    };
  } catch {
    return {};
  }
}

/** The resolution verdict — the lane name, its declared chain, the
 *  effective wall policy, and the chain head's initial provider/model
 *  pair. The spawn may walk forward from its current provider. */
export interface ResolvedClass {
  class: string;
  chain: ChainEntry[];
  /** `entry.onWall` ?? priority default — P0/P1 park, P2+ fallthrough. */
  onWall: OnWall;
  /** The chain head's slot — `provider`/`model` are a PAIR: the pin
   *  applies only when that provider is selected; an override must not
   *  inherit this model. */
  provider: string;
  model?: string;
}

/** Total class resolution, first hit wins (spec §"Class resolution"):
 *  the explicit request field → the bead's `class:<name>` label →
 *  `default`. A resolved class with no routing entry is a config error
 *  naming the class — never a silent `default`. Every chain entry must
 *  resolve to a configured provider with a spawn surface; a bad entry
 *  is a config error naming class + key, same rule as
 *  `agents.<backend>.provider`. */
export function resolveStepClass(
  routing: RoutingTable,
  providers: Record<string, ProviderEntry>,
  sel: { class?: string; label?: string; priority?: number } = {}
): ResolvedClass {
  const cls = sel.class ?? sel.label ?? DEFAULT_STEP_CLASS;
  const row = Object.hasOwn(routing, cls) ? routing[cls] : undefined;
  if (row === undefined) {
    throw new SpawnError(
      `fleet.routing has no class "${cls}" — declare fleet.routing.${cls}.chain`,
      'config'
    );
  }
  for (const [i, e] of row.chain.entries()) {
    try {
      requireProviderSurface(providers, e.provider, 'spawn');
    } catch (err) {
      if (err instanceof UnknownProviderError || err instanceof ProviderSurfaceError) {
        throw new SpawnError(`fleet.routing.${cls}.chain[${i}] — ${err.message}`, 'config');
      }
      throw err;
    }
  }
  const onWall = row.onWall ?? ((sel.priority ?? 2) <= 1 ? 'park' : 'fallthrough');
  const head = row.chain[0]!;
  return { class: cls, chain: row.chain, onWall, provider: head.provider, model: head.model };
}

/** The spawn-side seam — reads the bead for label/priority and
 *  resolves the lane. `undefined` when no `fleet.routing` is declared:
 *  absent (or declared-empty) routing leaves today's static
 *  resolution untouched — bro never picks a route the operator didn't
 *  declare. */
export function routeStepClass(
  fleet: { routing?: RoutingTable } | undefined,
  providers: Record<string, ProviderEntry>,
  beadsDir: string | undefined,
  molStep: string,
  explicitClass?: string,
  /** Optional pre-read bead info — callers that already hold the bead's
   *  labels/priority (a `bd ready` row, a non-beads task store) hand it
   *  in rather than paying a `bd show`; with no beadsDir it is the only
   *  read available. */
  info?: { label?: string; priority?: number }
): ResolvedClass | undefined {
  const routing = fleet?.routing;
  if (routing === undefined || Object.keys(routing).length === 0) {
    return undefined;
  }
  const read = info ?? (beadsDir === undefined ? {} : stepClassInfo(beadsDir, molStep));
  return resolveStepClass(routing, providers, {
    class: explicitClass,
    label: read.label,
    priority: read.priority,
  });
}

// --- provider walls ---------------------------------------------------------------

/** A provider-level blocked state — derived from the registry's newest
 *  wallable classified death, never stored (spec §"Provider walls —
 *  derived, not stored"). */
export interface ProviderWall {
  provider: string;
  account?: string;
  cause: 'rate_limited' | 'quota';
  /** rate_limited always carries one — the provider-reported reset
   *  when it parsed, else the death stamp + the lane's cooldown (a
   *  missing mark never reads as indefinite, bro-uswqn). `quota`
   *  walls carry none: a quota death holds until it is stopped. */
  until?: string;
  /** true when `until` is the lane's own cooldown bound, not a reset
   *  the provider reported — a caller may hold for the provider's
   *  word but never for a bound we invented (bro-36bhc: the convoy
   *  contract parks on walls with no advertised end). */
  bound?: true;
}

export interface AccountWall {
  account: string;
  cause: 'rate_limited' | 'quota';
  until?: string;
  /** true when `until` is a locally-derived bound (TTL/cooldown), not
   *  a reset the provider reported — see ProviderWall.bound */
  bound?: true;
  resetAt?: string;
  provider?: string;
  rig?: string;
  step?: string;
  observedAt?: string;
}

export type ChainWalk =
  | { verdict: 'spawn'; index: number; entry: ChainEntry; skipped: ProviderWall[] }
  | {
      verdict: 'park';
      reason: 'policy' | 'exhausted';
      index: number;
      entry: ChainEntry;
      wall: ProviderWall;
    };

export function walkChain(
  chain: ChainEntry[],
  onWall: OnWall,
  walls: ProviderWall[],
  from?: string,
  /** The chain position `from` was recorded at — a respawn resumes at
   *  its own occurrence when the chain repeats a provider (spec
   *  bro-1x7p). Only trusted while the entry still names `from`; a
   *  redeclared chain falls back to the provider lookup. */
  fromIndex?: number
): ChainWalk {
  if (chain.length === 0) {
    throw new SpawnError('fleet.routing chain must not be empty', 'config');
  }
  let found = -1;
  if (from !== undefined) {
    // the recorded resume point stands while it still names `from` —
    // a redeclared chain falls back to the provider lookup
    found =
      fromIndex !== undefined && chain[fromIndex]?.provider === from
        ? fromIndex
        : chain.findIndex(entry => entry.provider === from);
  }
  const start = Math.max(found, 0);
  const wallFor = (entry: ChainEntry) => walls.find(wall => wall.provider === entry.provider);
  const startEntry = chain[start]!;
  const startWall = wallFor(startEntry);
  if (startWall === undefined) {
    return { verdict: 'spawn', index: start, entry: startEntry, skipped: [] };
  }
  if (onWall === 'park') {
    return { verdict: 'park', reason: 'policy', index: start, entry: startEntry, wall: startWall };
  }
  const skipped = [startWall];
  for (let index = start + 1; index < chain.length; index++) {
    const entry = chain[index]!;
    const wall = wallFor(entry);
    if (wall === undefined) {
      return { verdict: 'spawn', index, entry, skipped };
    }
    skipped.push(wall);
  }
  const index = chain.length - 1;
  return {
    verdict: 'park',
    reason: 'exhausted',
    index,
    entry: chain[index]!,
    wall: wallFor(chain[index]!) ?? startWall,
  };
}

/** The spec's render: `<provider> [(account <account>)] walled — <cause>[ til <resetAt>]`. */
export function wallText(w: ProviderWall): string {
  const til = w.until === undefined ? '' : ` til ${w.until}`;
  const account =
    w.account === undefined || w.account === w.provider ? '' : ` (account ${w.account})`;
  return `${w.provider}${account} walled — ${w.cause}${til}`;
}

/** Provider walls accumulate per provider — `quota` sticks (a stopped
 *  entry clears it, nothing else does); `rate` keeps the newest
 *  unstopped rate_limited death (spawnedAt — a respawn re-stamps it). */
interface WallAcc {
  quota?: WallRecord & { provider: string };
  rate?: WallRecord & { provider: string };
}

/** A scannable death record — a live registry entry or one `attempts`
 *  record a re-dispatch retains (spec bro-1x7p: provider, model, cause,
 *  resetAt, spawnedAt, stopped verbatim). Only the scanned fields are
 *  contracted — everything else rides untyped. */
interface WallRecord {
  provider?: unknown;
  account?: unknown;
  stopped?: unknown;
  cause?: unknown;
  resetAt?: unknown;
  spawnedAt?: unknown;
  observedAt?: unknown;
  rig?: unknown;
  step?: unknown;
}

/** A wallable death with provider provenance — `crash`/`auth`/`ok` say
 *  something about the worker, never the service, and a legacy spawn
 *  without provider provenance can't map to a wall. */
function wallable(e: WallRecord): e is WallRecord & { provider: string } {
  return (
    e !== null &&
    typeof e === 'object' &&
    typeof e.provider === 'string' &&
    e.provider !== '' &&
    e.stopped !== true &&
    (e.cause === 'rate_limited' || e.cause === 'quota')
  );
}

function stamp(e: WallRecord): string {
  // the death stamp when the record carries one — the newest DEATH
  // dominates the fold, and a retained attempt's spawn is older than
  // its death (observedAt rides along since bro-uswqn)
  const s = typeof e.observedAt === 'string' ? e.observedAt : e.spawnedAt;
  return typeof s === 'string' ? s : '';
}

/** The fallback horizon a `rate_limited` death with no usable `resetAt`
 *  holds to when the lane declares no `rateGate` — unknown reset never
 *  means infinite wall (bro-uswqn: an unreported mark walled a healthy
 *  provider for hours, refusing every batch spawn). */
export const DEFAULT_RATE_WALL_COOLDOWN_MS = 30 * 60_000;

const parseTs = (v: unknown): number | undefined => {
  const t = typeof v === 'string' && v !== '' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The lane's cooldown after a mark-less rate death — the token
 *  bucket's regen time for one spawn's cost (`spawnCost` requests at
 *  `requestsPerHour`, spec bro-y3jvd) when `providers.<name>.rateGate`
 *  is armed, else `DEFAULT_RATE_WALL_COOLDOWN_MS`. */
function rateWallCooldownMs(
  providers: Record<string, ProviderEntry> | undefined,
  provider: string
): number {
  const entry = providers?.[provider];
  const gate = entry !== undefined && 'rateGate' in entry ? entry.rateGate : undefined;
  if (gate === undefined) {
    return DEFAULT_RATE_WALL_COOLDOWN_MS;
  }
  const ms = (gate.spawnCost / gate.requestsPerHour) * 3_600_000;
  // a degenerate gate (requestsPerHour ≤ 0, spawnCost ≤ 0, NaN) must not
  // defeat the bound — Infinity would re-create the indefinite wall and a
  // non-positive regen would lift it instantly; both fall back to the default
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_RATE_WALL_COOLDOWN_MS;
}

/** The horizon a `rate_limited` record walls until — `null` when the
 *  wall has already lifted. The provider's own `resetAt` wins: a
 *  parseable future mark is its word, a passed one is the proof of
 *  lift. A missing or unparseable mark BOUNDS at the death's stamp
 *  (`observedAt`, then `spawnedAt`) + the lane's cooldown — a death
 *  that named no reset still walls, but never indefinitely. A record
 *  carrying no parseable stamp at all anchors at the read: bounded
 *  per snapshot rather than honestly anchored (pathological — spawn
 *  stamps `spawnedAt` unconditionally). */
function rateDeathUntil(e: WallRecord, cooldownMs: number, now: number): string | null {
  const mark = parseTs(e.resetAt);
  if (mark !== undefined) {
    // horizons are ISO-normalized so `until` values compare uniformly
    return mark <= now ? null : new Date(mark).toISOString();
  }
  const anchor = parseTs(e.observedAt) ?? parseTs(e.spawnedAt) ?? now;
  const until = anchor + cooldownMs;
  return until <= now ? null : new Date(until).toISOString();
}

/** One entry's wall-scannable records — the live fields plus each
 *  retained `attempts` record (a re-dispatch appends the outgoing
 *  attempt verbatim, and a superseded death still walls the provider
 *  it died on — spec bro-1x7p). A stopped entry scans as NOTHING:
 *  `bro agents down` is the manual clear, and it must lift the step's
 *  whole wall footprint — an attempt snapshot keeps its own
 *  `stopped: false`, so without the entry-level rule a quota wall
 *  recorded by a retained attempt could never be cleared. */
function wallRecords(e: AgentRegistryEntry): WallRecord[] {
  if (e.stopped === true) {
    return [];
  }
  return Array.isArray(e.attempts) ? [e, ...(e.attempts as WallRecord[])] : [e];
}

/** The steps whose records hold `provider`'s wall — the `bro agents
 *  down <step>` targets a wall refusal names. Every record must clear
 *  before the wall lifts (quota dominates in accWall), so the clear
 *  names them all. */
export function providerWallOwners(
  registry: Record<string, AgentRegistryEntry>,
  provider: string
): string[] {
  return Object.entries(registry)
    .filter(([, e]) => wallRecords(e).some(rec => wallable(rec) && rec.provider === provider))
    .map(([step]) => step)
    .sort((a, b) => a.localeCompare(b));
}

function foldEntry(acc: WallAcc, e: WallRecord & { provider: string }): void {
  if (e.cause === 'quota') {
    if (acc.quota === undefined || stamp(e) > stamp(acc.quota)) {
      acc.quota = e;
    }
  } else if (acc.rate === undefined || stamp(e) > stamp(acc.rate)) {
    acc.rate = e;
  }
}

/** One provider's verdict — quota dominates; otherwise the newest
 *  rate_limited walls until its resetAt, or its death stamp + the
 *  lane's cooldown when the provider reported none (a missing mark
 *  never walls indefinitely, bro-uswqn); a passed horizon is the
 *  proof of lift. */
function accWall(
  provider: string,
  acc: WallAcc,
  now: number,
  providers?: Record<string, ProviderEntry>
): ProviderWall | undefined {
  if (acc.quota !== undefined) {
    const account = typeof acc.quota.account === 'string' ? acc.quota.account : acc.quota.provider;
    return { provider, account, cause: 'quota' };
  }
  const e = acc.rate;
  if (e === undefined) {
    return undefined; // unreachable — a non-quota acc exists only via a rate death
  }
  const until = rateDeathUntil(e, rateWallCooldownMs(providers, provider), now);
  if (until === null) {
    return undefined;
  }
  return {
    provider,
    account: typeof e.account === 'string' ? e.account : e.provider,
    cause: 'rate_limited',
    until,
    // a death the provider gave no reset for produced a cooldown
    // bound — callers holding for a reported reset must not wait on it
    ...(parseTs(e.resetAt) === undefined ? { bound: true as const } : {}),
  };
}

/** Derive walls from registry entries — `rate_limited`/`quota` deaths
 *  wall the provider; `crash`/`auth`/`ok` say something about the
 *  worker, never the service. `stopped` entries are the manual clear
 *  (`bro agents down`, same as the per-entry respawn block).
 *
 *  quota dominates: ANY unstopped quota death walls until every
 *  quota-caused entry on the provider is stopped. Otherwise the
 *  newest unstopped `rate_limited` death (spawnedAt — a respawn
 *  re-stamps it) walls until its `resetAt`; a missing or unparseable
 *  mark bounds at the death stamp + the lane's `rateGate` cooldown
 *  (`providers` — `DEFAULT_RATE_WALL_COOLDOWN_MS` when the lane arms
 *  no gate), never indefinite (bro-uswqn). A passed horizon is the
 *  proof of lift. Deliberately pessimistic — one worker's rate limit
 *  may not be the provider's, but routing around a healthy provider
 *  costs seconds while a retry-storm burns the budget the taxonomy
 *  protects. */
export function deriveProviderWalls(
  registry: Record<string, AgentRegistryEntry>,
  now = Date.now(),
  providers?: Record<string, ProviderEntry>
): ProviderWall[] {
  const byProvider = new Map<string, WallAcc>();
  for (const e of Object.values(registry)) {
    for (const rec of wallRecords(e)) {
      if (!wallable(rec)) {
        continue;
      }
      const acc = byProvider.get(rec.provider) ?? {};
      foldEntry(acc, rec);
      byProvider.set(rec.provider, acc);
    }
  }
  return [...byProvider]
    .map(([provider, acc]) => accWall(provider, acc, now, providers))
    .filter((w): w is ProviderWall => w !== undefined)
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

/** Fold the same live registry deaths by account identity. Legacy rows
 *  use their provider name, preserving provider-scoped walls. */
interface AccountWallAccumulator {
  acc: WallAcc;
}

function foldAccountWallRecord(
  byAccount: Map<string, AccountWallAccumulator>,
  step: string,
  record: WallRecord
): void {
  if (!wallable(record)) {
    return;
  }
  const account = typeof record.account === 'string' ? record.account : record.provider;
  const row = byAccount.get(account) ?? { acc: {} };
  // the containing step is the fallback label — a record that carries
  // its own `step` (a retained attempt re-dispatched from elsewhere)
  // keeps its real provenance instead of inheriting this entry's key
  foldEntry(row.acc, { step, ...record });
  byAccount.set(account, row);
}

function accountWallFrom(
  account: string,
  { acc }: AccountWallAccumulator,
  now: number,
  providers?: Record<string, ProviderEntry>
): AccountWall | undefined {
  const source = acc.quota ?? acc.rate;
  if (source === undefined) {
    return undefined;
  }
  const cause = acc.quota === undefined ? 'rate_limited' : 'quota';
  const until = accountWallUntil(source, cause, now, providers);
  if (until === null) {
    return undefined;
  }
  return {
    account,
    provider: source.provider,
    cause,
    ...(until === undefined ? {} : { until }),
    // cooldown-bounded horizons are not the provider's word — see bound
    ...(until !== undefined && parseTs(source.resetAt) === undefined
      ? { bound: true as const }
      : {}),
    ...accountWallMetadata(source),
  };
}

/** Quota holds open-ended (a genuine exhaustion lifts by the operator's
 *  hand); a rate death shares `rateDeathUntil`'s bounded horizon —
 *  the cooldown reads the observing provider's `rateGate`. */
function accountWallUntil(
  source: WallRecord & { provider: string },
  cause: AccountWall['cause'],
  now: number,
  providers?: Record<string, ProviderEntry>
): string | null | undefined {
  if (cause === 'quota') {
    return undefined;
  }
  return rateDeathUntil(source, rateWallCooldownMs(providers, source.provider), now);
}

function accountWallMetadata(
  source: WallRecord & { provider: string }
): Pick<AccountWall, 'step' | 'observedAt' | 'rig'> {
  const observedAt =
    typeof source.observedAt === 'string'
      ? source.observedAt
      : typeof source.spawnedAt === 'string'
        ? source.spawnedAt
        : undefined;
  return {
    ...(typeof source.step === 'string' ? { step: source.step } : {}),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(typeof source.rig === 'string' ? { rig: source.rig } : {}),
  };
}

export function deriveAccountWalls(
  registry: Record<string, AgentRegistryEntry>,
  now = Date.now(),
  providers?: Record<string, ProviderEntry>
): AccountWall[] {
  const byAccount = new Map<string, AccountWallAccumulator>();
  for (const [step, entry] of Object.entries(registry)) {
    // wallRecords, not a raw attempts scan — a stopped entry scans
    // empty so `bro agents down` lifts the account wall its retained
    // attempts would otherwise keep holding (same rule
    // deriveProviderWalls walks)
    for (const rec of wallRecords(entry)) {
      foldAccountWallRecord(byAccount, step, rec);
    }
  }
  return [...byAccount]
    .map(([account, row]) => accountWallFrom(account, row, now, providers))
    .filter((wall): wall is AccountWall => wall !== undefined)
    .sort((a, b) => a.account.localeCompare(b.account));
}
