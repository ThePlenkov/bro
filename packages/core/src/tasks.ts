/**
 * TaskStore — the typed issue-level surface every bro package consumes.
 * Workflow code never calls bd()/bdJson() for issue ops; it asks for
 * `taskStore(dir)` — or the configured facade — and gets a narrow
 * contract. Swapping the backend means reimplementing this interface,
 * not every command.
 *
 * Scope is a construction concern: `dir` is the store's working dir —
 * the repo root for project beads, the resolved global dir for
 * user-level ones. The beads CLI routes by cwd; the TaskStore doesn't
 * care which store it fronts. `taskStoreAt(beadsDir)` is the second
 * routing mode — BEADS_DIR pinning for the shared-claim plane.
 *
 * Relations speak domain vocabulary — `parent | blocked | related |
 * discovered | tracks` — never backend-native names. Connectors map to
 * their own dialects (`parent-child`, `blocks`, `discovered-from`),
 * and edge rows come back normalized to the generic names.
 *
 * Optional members (`sync`, `dataDir`, `init`, `slot`) advertise
 * capabilities — absence is honest, callers degrade rather than fake.
 *
 * Deliberately absent — beads subsystems that aren't tasks:
 * mol/wisp (molecules), provenance (evidence), kv/docs, config.
 * Those keep calling bd() until they get doc types.
 */
import { type Dirent, readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import {
  bd,
  BdCompatError,
  bdAt,
  BD_NO_STORE,
  bdJson,
  bdJsonAsync,
  bdTry,
  bdTryAsync,
  isBdNotFound,
} from './bd.ts';
import {
  bridgeFetch,
  bridgePublish,
  doltHeadHealth,
  DOLT_DATA_REF,
  doltSyncPlan,
  type DoltBridge,
} from './dolt-bridge.ts';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitTry, gitTryAsync } from './git.ts';
import { machineToken } from './machine-identity.ts';
import { procStat } from './proc.ts';

/** The `bd sync` probe budget — a hardcoded 120s wall turned the fsck
 *  incident into a crash loop: the operator's 2G store needs longer,
 *  and the caller-side env pin (BEADS_FSCK_TIMEOUT) only helps when the
 *  probe outlives it (bro-lvj0j). BRO_BD_SYNC_TIMEOUT_MS overrides; the
 *  floor scales with the on-disk store so a big replica never hits the
 *  default wall — ~30s per 500MB over the first gigabyte. */
export function bdSyncTimeoutMs(storeDir?: string): number {
  const env = Number(process.env.BRO_BD_SYNC_TIMEOUT_MS);
  if (Number.isInteger(env) && env > 0) {
    return env;
  }
  let floor = 120_000;
  if (storeDir !== undefined) {
    const bytes = storeSizeBytes(storeDir);
    const gib = bytes / (1024 * 1024 * 1024);
    if (gib > 1) {
      floor = Math.max(floor, 120_000 + Math.ceil((gib - 1) * 2) * 30_000);
    }
  }
  return floor;
}

/** Store size memoized per dir — the walk is synchronous and a big
 *  store must not re-pay it on every sync probe in the process. The
 *  cache is TTL-bound: a store only grows, and a transient unreadable
 *  entry must not pin a too-small budget forever (kody on bro-lvj0j). */
const STORE_SIZE_TTL_MS = 60_000;
const storeSizeCache = new Map<string, { bytes: number; at: number }>();

function storeSizeBytes(storeDir: string): number {
  // canonicalize once — the walk must stay inside the resolved store
  // path even if the input carried segments or symlinks (kody on #1236)
  storeDir = resolve(storeDir);
  const hit = storeSizeCache.get(storeDir);
  if (hit !== undefined && Date.now() - hit.at < STORE_SIZE_TTL_MS) {
    return hit.bytes;
  }
  const walk = (dir: string): { bytes: number; clean: boolean } => {
    let entries: Dirent[];
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir starts at the resolved store root and descends through Dirent names returned by that same walk
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // an unreadable dir contributes nothing, the walk survives
      return { bytes: 0, clean: false };
    }
    let bytes = 0;
    let clean = true;
    for (const e of entries) {
      const p = join(dir, e.name);
      try {
        if (e.isDirectory()) {
          const child = walk(p);
          bytes += child.bytes;
          clean = clean && child.clean;
        } else if (e.isFile()) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- p is a file entry inside the resolved store root, composed only from readdir results
          bytes += statSync(p).size;
        }
      } catch {
        // a vanishing/unreadable entry loses its own bytes, never the walk
        clean = false;
      }
    }
    return { bytes, clean };
  };
  const result = walk(storeDir);
  // a partial measurement is never cached — next probe re-walks rather
  // than pinning a low budget on a transient error
  if (result.clean) {
    storeSizeCache.set(storeDir, { bytes: result.bytes, at: Date.now() });
  }
  return result.bytes;
}

/** Resolved probe results per dir — hook surfaces ask for the actor
 *  several times per event in one process, and each probe is a sync
 *  bd+git shell-out. Processes that call this are short-lived hooks,
 *  so a stale entry is not a real concern. Env stays outside the
 *  cache: it wins unconditionally and is read fresh every call. */
const actorCache = new Map<string, string>();

/** The identity `bd … --claim` writes to assignee — bd's actor chain
 *  (BEADS_ACTOR → BD_ACTOR → config `actor` → git user.name → $USER),
 *  minus the --actor flag no bro call passes. '' when nothing resolves;
 *  ownership checks treat that as unverifiable, never as a match. */
export function bdActor(dir: string): string {
  const env = process.env.BEADS_ACTOR?.trim() || process.env.BD_ACTOR?.trim() || '';
  if (env !== '') {
    return env;
  }
  let actor = actorCache.get(dir);
  if (actor === undefined) {
    actor = probeActor(dir);
    actorCache.set(dir, actor);
  }
  return actor;
}

/** A git/user actor is shared by every checkout on a machine. Claims that
 * cross the sync edge need the addressed local replica in their identity when
 * a session identity is available. Keep the normal bd actor unchanged when
 * it is not: existing local stores and older bd installations publish that
 * actor in the merged row, and changing it would make their claims appear
 * raced. */
function replicaActor(actor: string): string {
  const session = process.env.BRO_AGENT_ID?.trim() || process.env.BRO_SESSION_ID?.trim() || '';
  if (session !== '') {
    return session;
  }
  return actor;
}

/** The `config get actor` output line → actor name — 'actor = name'
 *  takes the value side; '(not set)'/empty lines fall through. */
function parseActorLine(line: string): string {
  if (line === '' || /not set/i.test(line)) {
    return '';
  }
  const eq = line.indexOf('=');
  return (eq >= 0 ? line.slice(eq + 1) : line).trim().replace(/^['"]|['"]$/g, '');
}

function probeActor(dir: string): string {
  // 'actor = name' — take the value side; 'actor (not set…)' falls through
  const cfg = bdTry(['config', 'get', 'actor'], 3_000, dir);
  const line = cfg.code === 0 ? (cfg.out.trim().split('\n').pop()?.trim() ?? '') : '';
  const v = parseActorLine(line);
  if (v !== '') {
    return v;
  }
  const git = gitTry(['-C', dir, 'config', 'user.name'], GIT_SYNC_PROBE_TIMEOUT_MS);
  if (git.code === 0 && git.out.trim() !== '') {
    return git.out.trim();
  }
  return process.env.USER?.trim() ?? '';
}

/** bdActor for an env-pinned store — same resolution chain, probed
 *  through bdAt so the shared-store claim plane resolves the actor the
 *  pin's store would write. */
function bdActorAt(beadsDir: string): string {
  const env = process.env.BEADS_ACTOR?.trim() || process.env.BD_ACTOR?.trim() || '';
  if (env !== '') {
    return env;
  }
  const key = `at:${beadsDir}`;
  const cached = actorCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const cfg = bdAt(beadsDir, ['config', 'get', 'actor'], 3_000);
  const line = cfg.code === 0 ? (cfg.out.trim().split('\n').pop()?.trim() ?? '') : '';
  const configActor = parseActorLine(line);
  if (configActor !== '') {
    // only the store's own config is beadsDir-keyed — the git/USER
    // fallback reads the CALLER's cwd, so caching it would lend one
    // caller's identity to every later caller of the pinned store
    actorCache.set(key, configActor);
    return configActor;
  }
  const git = gitTry(['config', 'user.name'], GIT_SYNC_PROBE_TIMEOUT_MS);
  return git.code === 0 && git.out.trim() !== ''
    ? git.out.trim()
    : (process.env.USER?.trim() ?? '');
}

/** Async bdActor — same resolution chain, but the bd probe doesn't
 *  block the event loop. Hook sweeps await this; the sync twin stays
 *  for command paths where a Promise would just be awaited anyway. */
export async function bdActorAsync(dir: string): Promise<string> {
  const env = process.env.BEADS_ACTOR?.trim() || process.env.BD_ACTOR?.trim() || '';
  if (env !== '') {
    return env;
  }
  const cached = actorCache.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  const cfg = await bdTryAsync(['config', 'get', 'actor'], 3_000, dir);
  const line = cfg.code === 0 ? (cfg.out.trim().split('\n').pop()?.trim() ?? '') : '';
  let actor = parseActorLine(line);
  if (actor === '') {
    const git = await gitTryAsync(['-C', dir, 'config', 'user.name'], GIT_SYNC_PROBE_TIMEOUT_MS);
    actor =
      git.code === 0 && git.out.trim() !== '' ? git.out.trim() : (process.env.USER?.trim() ?? '');
  }
  actorCache.set(dir, actor);
  return actor;
}

/** The row shape the task backend returns — fields optional, extras
 *  pass through so callers can read backend-specific data without the
 *  contract widening. No index signature: concrete row types (DrillRow,
 *  BeadRow, …) must satisfy this structurally without declaring one. */
export interface TaskRow {
  id: string;
  title?: string;
  status?: string;
  /** claim holder — the actor `claim()` wrote; ownership checks read it */
  assignee?: string;
  issue_type?: string;
  priority?: number;
  labels?: string[];
  description?: string;
  notes?: string;
  parent?: string;
  external_ref?: string | null;
  close_reason?: string;
  /** creation timestamp — `bd list`/`ready` emit it on live rows */
  created_at?: string;
  /** close timestamp — `bd list` emits it on closed rows */
  closed_at?: string;
  /** backend-level ephemeral/wisp flag — sweep's harvest set skips it */
  ephemeral?: boolean;
  metadata?: Record<string, unknown> | null;
}

export interface TaskFilter {
  status?: string;
  labels?: string[];
  excludeLabels?: string[];
  /** include closed/done rows */
  all?: boolean;
  /** row cap — 0 or negative means no cap (bd's own `-n 0` convention);
   *  remote connectors honor the same reading inside their fetch cap */
  limit?: number;
  type?: string;
}

export interface TaskInput {
  title: string;
  description?: string;
  type?: string;
  priority?: number;
  labels?: string[];
  /** dep specs — '<rel>:<id>' in the generic rel vocabulary */
  deps?: string[];
  /** parent id — shorthand for a parent dep edge */
  parent?: string;
  noInheritLabels?: boolean;
  externalRef?: string;
  /** opaque backend metadata — serialized as JSON */
  metadata?: Record<string, unknown>;
  /** backend-level ephemeral/wisp flag — no audit trail */
  ephemeral?: boolean;
}

/** Generic relation names — the port's vocabulary, never backend
 *  dialect. `blocked` is directional: `link(a, b, 'blocked')` means
 *  "a is blocked by b" (bd `dep add a b`, github blocked-by). Unknown
 *  strings pass through so backend-specific rels still work. */
export type TaskRel = 'parent' | 'blocked' | 'related' | 'discovered' | 'tracks' | (string & {});

/** Canonical dep edge — `issue_id` depends on `depends_on_id`; `type`
 *  is a generic rel name on the way out regardless of backend. */
export interface TaskDepEdge {
  issue_id: string;
  depends_on_id: string;
  type: string;
}

export interface DepOpts {
  /** generic rel name — 'parent', 'blocked', 'related', 'discovered' */
  rel?: TaskRel;
  /** 'down' = what the ids depend on; 'up' = what depends on them */
  direction?: 'up' | 'down' | (string & {});
}

/** generic rel → backend-native name. Native names pass through on
 *  input — mid-flight callers don't break — but nothing new should
 *  emit them. 'blocked-by' is a same-meaning alias some callers use. */
const REL_TO_NATIVE = new Map<string, string>(
  Object.entries({
    parent: 'parent-child',
    blocked: 'blocks',
    'blocked-by': 'blocks',
    related: 'related',
    discovered: 'discovered-from',
    tracks: 'tracks',
  })
);
const REL_FROM_NATIVE = new Map<string, string>(
  Object.entries({
    'parent-child': 'parent',
    blocks: 'blocked',
    'blocked-by': 'blocked',
    related: 'related',
    'discovered-from': 'discovered',
    tracks: 'tracks',
  })
);

/** The backend-native dep-type name for a generic rel — beads and the
 *  remote connectors share this table; unknown names pass through. */
export function nativeTaskRel(rel: string): string {
  return REL_TO_NATIVE.get(rel) ?? rel;
}

/** The generic rel for a backend-native dep type — emitted edges and
 *  filter values normalize through it, so a caller never sees
 *  'parent-child'. Unknown names pass through. */
export function canonicalTaskRel(type: string): string {
  return REL_FROM_NATIVE.get(type) ?? type;
}

/** A cross-session coordination slot on the store — 'merge' is the
 *  merge critical section. `unavailable` is the fail-open verdict:
 *  a dead store coordinates nothing and must not gate the work. */
export type SlotAcquire =
  | { kind: 'acquired' }
  | { kind: 'held'; holder: string }
  | { kind: 'unavailable' };

export interface TaskSlot {
  acquire(): SlotAcquire;
  /** Best-effort — a wedged store leaves the slot held; implementors
   *  report on stderr rather than throwing over released work. When
   *  `expectedHolder` is present the backend verifies that identity
   *  before releasing, making stale-owner cleanup compare-and-release. */
  release(expectedHolder?: string): void;
  /** Current holder for context surfaces, or null when free/absent. */
  holder(): string | null;
}

/** The bead→native-item projection's outcome (spec
 *  specs/backends/bro-z2z7f). `item` is the tracker's own row — its
 *  `id`/`external_ref` are the native ref the caller persists back on
 *  the source row as the dedup map. */
export interface PublishResult {
  item: TaskRow;
  /** The epic's container ref (a milestone URL on github) when the
   *  projection joined one — the caller persists it on the epic row's
   *  external_ref. Absent when no container was needed. */
  epicRef?: string;
  /** Set when the task's nonempty external_ref mapped to a MISSING item
   *  on this store — the connector re-published and the caller must
   *  overwrite the stale ref, or the next pass duplicates again.
   *  Foreign refs never carry it: they decline (undefined) instead. */
  replaceExternalRef?: boolean;
}

/** What `claim()` actually guarantees on this store — declared, never
 *  assumed (spec specs/bro-l8c4f.12). Remote connectors all implement
 *  assign→verify-reread, which detects a held claim and settles most
 *  races but cannot promise a single winner; only a backend whose
 *  claim is a single-winner write (bd's `--claim` against one store)
 *  may declare `exclusive`. */
export interface ClaimCapability {
  /** 'exclusive' — a successful claim() return is sole ownership
   *  within `authority`. 'best-effort' — claim() performs the
   *  assignment and refuses claims it can see, but a residual
   *  interleaving window can still seat two winners: a marker, never
   *  a lease. */
  strength: 'exclusive' | 'best-effort';
  /** The identity a claim binds — 'actor' resolves per worker (bd's
   *  actor chain); 'viewer' is the API account the credential
   *  presents, so every worker on one token claims as ONE identity. */
  identity: 'actor' | 'viewer';
  /** The boundary `strength` holds inside — 'store': the addressed
   *  store instance alone (independently syncing replicas are
   *  separate authorities, never one); 'service': the backend's
   *  shared namespace (workspace, site, repo). */
  authority: 'store' | 'service';
}

export interface TaskStore {
  list<T extends TaskRow = TaskRow>(filter?: TaskFilter): T[];
  /** the claimable queue — backend applies its own ordering/filters */
  ready<T extends TaskRow = TaskRow>(filter?: TaskFilter): T[];
  get<T extends TaskRow = TaskRow>(id: string): T | undefined;
  /** Bounded variants of get/list — a caller holding a deadline
   *  (bro wait's remaining poll budget) hands its slice in instead of
   *  accepting the backend's per-call default; the same miss/throw
   *  contract as the unbounded read (getWithTimeout answers `null`
   *  where `get` answers `undefined`). OPTIONAL capability — a
   *  backend that can't bound a call omits the member; callers fall
   *  back to the plain read, never to a fake bound. */
  getWithTimeout?<T extends TaskRow = TaskRow>(id: string, timeoutMs: number): T | null;
  listWithTimeout?<T extends TaskRow = TaskRow>(filter: TaskFilter, timeoutMs: number): T[];
  /** rows for `ids` — one backend call where the backend batches
   *  (beads: `bd show id…`). Missing ids are absent from the result —
   *  the same miss semantics as `get`, per id; ordering is the
   *  backend's, so callers that need request order re-key by `id`.
   *  Optional capability — a backend that can't batch omits it and
   *  callers degrade to serial `get` via getTasks. */
  getMany?<T extends TaskRow = TaskRow>(ids: string[]): T[];
  /** Bounded variant of getMany for callers with a batch deadline —
   *  same rows/miss semantics, never a fake bound. OPTIONAL capability;
   *  callers fall back to the plain batched read when it is absent. */
  getManyWithTimeout?<T extends TaskRow = TaskRow>(ids: string[], timeoutMs: number): T[];
  create<T extends TaskRow = TaskRow>(input: TaskInput): T;
  /** field patch — keys map to `--<key> <value>` on the backend */
  update(id: string, patch: Record<string, string | number>): void;
  /** assignee + in_progress transition — throws when already claimed.
   *  What a successful return MEANS is `claimCapability`'s word:
   *  'exclusive' makes it sole ownership inside the declared
   *  authority; 'best-effort' makes it an assignment marker — it
   *  refuses every race it can see but cannot promise a single
   *  winner, and two workers behind one 'viewer' credential claim as
   *  one identity. */
  claim(id: string): void;
  /** The claim guarantee this backend makes — OPTIONAL capability:
   *  absence means undeclared, and exclusivity-seeking callers treat
   *  it as non-exclusive (fail closed) while assignment flows keep
   *  working regardless (fail open). A store never upcodes: a
   *  best-effort implementation never reports 'exclusive'. */
  claimCapability?(): ClaimCapability;
  /** the identity `claim()` writes to assignee — '' when unresolvable.
   *  Stores without a claim-actor concept omit it; ownership checks then
   *  keep the claim marker's word (fail-open) rather than disprove a
   *  foreign assignee against an identity space that isn't theirs. */
  actor?(): string;
  reopen(id: string): void;
  close(id: string, reason?: string): void;
  /** close through the backend's documented gate-bypass path (beads:
   *  `bd close --force`). OPTIONAL capability — callers use it only for
   *  closes that cancel redundant work rather than attest incomplete
   *  work done (a duplicate superseded by another bead); stores without
   *  such a path omit it and the caller keeps the ordinary close. */
  forceClose?(id: string, reason?: string): void;
  /** hard delete — use close() for lifecycle transitions */
  remove(id: string): void;
  note(id: string, text: string): void;
  children<T extends TaskRow = TaskRow>(id: string): T[];
  /** dep edges touching `ids` — canonical TaskDepEdge rows with the
   *  `type` normalized to generic rel names. */
  deps<T = TaskDepEdge>(ids: string[], opts?: DepOpts): T[];
  /** hydrated neighbor rows of one id — the row-plane read for the
   *  same edges deps() reports as records. */
  neighbors<T extends TaskRow = TaskRow>(id: string, opts?: DepOpts): T[];
  /** wire `from`'s rel to `to` — `link(a, b, 'blocked')` = "a is
   *  blocked by b". Default 'related'. */
  link(from: string, to: string, rel?: TaskRel): void;
  /** the store's id prefix — undefined when unset; THROWS when the
   *  probe fails (a shared db must fail closed, not reopen
   *  cross-repo claiming) */
  prefix(): string | undefined;
  /** Backend replication — one full cycle (beads: `bd sync` dolt-refs
   *  pull+merge+push). Remote backends typically sync on write and
   *  omit this. Returns output for the caller to print; '' when
   *  nothing moved. Optional capability. */
  sync?(): string;
  /** The backend's own data directory — beads answers `bd where`
   *  (pinned into spawned envs as BEADS_DIR); file-less backends omit
   *  it. Throws when the store can't answer. Optional capability. */
  dataDir?(): string | undefined;
  /** Store provisioning — beads runs `bd init --non-interactive
   *  --init-if-missing [--prefix]`; remote backends omit it. Returns
   *  captured output for the caller to print. Optional capability. */
  init?(opts?: { prefix?: string }): string;
  /** Named cross-session slot ('merge') — absent when the backend has
   *  no slot primitive; callers treat that as 'unavailable'. */
  slot?(name: string): TaskSlot | undefined;
  /** The projection port — "materialize this source-store task as a
   *  native item" (spec specs/backends/bro-z2z7f). `task` is the
   *  SOURCE row; `epic` its epic parent when the caller resolved one
   *  (the connector picks the container mapping — github: epic →
   *  milestone). Returns the published item, or undefined when the
   *  task already projects elsewhere — a foreign external_ref is
   *  another system's map, never overwritten. Idempotent: an
   *  external_ref naming an item this store owns returns that item.
   *  Absent = no outward read-model; callers skip stamping entirely. */
  publish?(task: TaskRow, opts?: { epic?: TaskRow }): PublishResult | undefined;
}

/** A parsed `--json` payload must be the shape the contract declares —
 *  valid JSON in a drifted shape (object envelope, bare strings) is a
 *  compat failure to name now, not a TypeError five calls later. */
function taskRows<T extends TaskRow>(v: unknown, cmd: string): T[] {
  if (!Array.isArray(v)) {
    throw new BdCompatError(
      `bd ${cmd} --json returned ${v === null ? 'null' : typeof v} — expected an array`
    );
  }
  for (const r of v) {
    if (typeof r !== 'object' || r === null || typeof (r as TaskRow).id !== 'string') {
      throw new BdCompatError(`bd ${cmd} --json rows lack a string \`id\` — output shape drifted`);
    }
  }
  return v as T[];
}

/** `bd show id…` answers the found rows — a partial miss omits the
 *  misses and still exits 0; a TOTAL miss answers an
 *  `{error: "no issues found matching the provided IDs"}` object
 *  instead of an array, also exit 0. Both are the port's miss
 *  semantics — absent rows, not a thrown error. Any other non-array
 *  shape is drift. */
function showRows<T extends TaskRow>(v: unknown): T[] {
  if (!Array.isArray(v)) {
    if (
      typeof v === 'object' &&
      v !== null &&
      typeof (v as { error?: unknown }).error === 'string' &&
      /no issues found matching the provided IDs/i.test((v as { error: string }).error)
    ) {
      return [];
    }
    throw new BdCompatError('bd show --json returned a non-array shape — output drifted');
  }
  return taskRows<T>(v, 'show');
}

function taskRow(v: unknown, cmd: string): TaskRow | undefined {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v !== 'object' || typeof (v as TaskRow).id !== 'string') {
    throw new BdCompatError(`bd ${cmd} --json returned a non-row shape — output drifted`);
  }
  return v as TaskRow;
}

/** `bd dep list --json` rows for one queried id answer hydrated
 *  neighbors (`dependency_type`); multi-id queries answer edge records
 *  (`issue_id`/`depends_on_id`/`type`). Detect by shape and emit
 *  canonical edges either way — for a hydrated row the queried id is
 *  the edge's other endpoint (direction decides which side). `type`
 *  comes back normalized to the generic rel vocabulary. */
function foldDepRows<T>(v: unknown, ids: string[], opts: DepOpts): T[] {
  if (!Array.isArray(v)) {
    throw new BdCompatError('bd dep list --json returned a non-array — output drifted');
  }
  const edges: TaskDepEdge[] = [];
  for (const r of v) {
    const e = depRowToEdge(r, ids, opts);
    if (e !== undefined) {
      edges.push(e);
    }
  }
  return edges as T[];
}

function directDepEdge(e: Record<string, unknown>): TaskDepEdge | undefined {
  if (typeof e.issue_id !== 'string' || typeof e.depends_on_id !== 'string') return undefined;
  return {
    issue_id: e.issue_id,
    depends_on_id: e.depends_on_id,
    type: canonicalTaskRel(typeof e.type === 'string' ? e.type : ''),
  };
}

function neighborDepEdge(
  e: Record<string, unknown>,
  ids: string[],
  opts: DepOpts
): TaskDepEdge | undefined {
  const id = ids.length === 1 ? ids.at(0) : undefined;
  if (id === undefined || typeof e.id !== 'string') return undefined;
  const rel = typeof e.dependency_type === 'string' ? canonicalTaskRel(e.dependency_type) : '';
  return opts.direction === 'up'
    ? { issue_id: e.id, depends_on_id: id, type: rel }
    : { issue_id: id, depends_on_id: e.id, type: rel };
}

function depRowToEdge(r: unknown, ids: string[], opts: DepOpts): TaskDepEdge | undefined {
  if (typeof r !== 'object' || r === null) return undefined;
  const e = r as Record<string, unknown>;
  return directDepEdge(e) ?? neighborDepEdge(e, ids, opts);
}

/** `bd dep list <id>` rows are hydrated neighbors — `dependency_type`
 *  names the edge. Normalized in place so callers read generic rels. */
function neighborRows<T extends TaskRow>(v: unknown): T[] {
  if (!Array.isArray(v)) {
    throw new BdCompatError('bd dep list --json returned a non-array — output drifted');
  }
  for (const r of v) {
    const e = r as { dependency_type?: unknown } | null;
    if (e !== null && typeof e === 'object' && typeof e.dependency_type === 'string') {
      e.dependency_type = canonicalTaskRel(e.dependency_type);
    }
  }
  return v as T[];
}

function filterArgs(f: TaskFilter): string[] {
  const args: string[] = [];
  if (f.status) args.push('--status', f.status);
  for (const l of f.labels ?? []) args.push('-l', l);
  for (const l of f.excludeLabels ?? []) args.push('--exclude-label', l);
  if (f.all) args.push('--all');
  if (f.limit !== undefined) args.push('-n', String(f.limit));
  if (f.type) args.push('--type', f.type);
  return args;
}

function depArgs(ids: string[], opts: DepOpts): string[] {
  return [
    'dep',
    'list',
    ...ids,
    ...(opts.rel ? ['-t', nativeTaskRel(opts.rel)] : []),
    ...(opts.direction ? [`--direction=${opts.direction}`] : []),
  ];
}

function createArgs(i: TaskInput): string[] {
  const args = ['create', '--title', i.title];
  if (i.description) args.push('-d', i.description);
  if (i.type) args.push('-t', i.type);
  if (i.priority !== undefined) args.push('-p', String(i.priority));
  for (const l of i.labels ?? []) args.push('-l', l);
  if (i.deps?.length) {
    args.push(
      '--deps',
      i.deps.map(d => d.replace(/^([\w-]+):/, m => `${nativeTaskRel(m.slice(0, -1))}:`)).join(',')
    );
  }
  if (i.parent) args.push('--parent', i.parent);
  if (i.ephemeral) args.push('--ephemeral');
  if (i.noInheritLabels) args.push('--no-inherit-labels');
  if (i.externalRef) args.push('--external-ref', i.externalRef);
  if (i.metadata) args.push('--metadata', JSON.stringify(i.metadata));
  return args;
}

// --- merge-slot payloads (bd ≥1.2) ----------------------------------------------
//   check   → { available: boolean, holder: string|null, waiters }
//   acquire → { acquired: boolean, holder: string }

/** The merge-slot holder name this process acquires under. The proc
 *  adapter's start token makes pid reuse distinguishable, and the machine
 *  token keeps same-named replicas from mistaking a foreign pid for a
 *  local one. Platforms without both identities keep the legacy
 *  actor-only holder rather than risk a false stale-owner verdict. */
export function mergeSlotOwnerName(
  actor: string,
  host: string = hostname(),
  pid: number = process.pid,
  machine: string = machineToken(host)
): string {
  const start = procStat(pid)?.start ?? '';
  if (start === '' || machine === '') {
    return actor;
  }
  return `bro-pid|${encodeURIComponent(machine)}|${pid}|${encodeURIComponent(start)}|${actor}`;
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `merge-slot acquire` output → slot outcome. Exported for tests —
 *  the shapes are the connector's contract with the backend. */
export function parseSlotAcquire(out: string): SlotAcquire {
  const body = parseJson(out);
  if (body?.acquired === true) {
    return { kind: 'acquired' };
  }
  // a held slot reports acquired:false + the current holder — distinguish
  // real contention from "no store here" by whether we got JSON at all;
  // an empty holder string is degenerate output, fail open instead of
  // refusing a merge with a nameless holder
  if (body && typeof body.holder === 'string' && body.holder.length > 0) {
    return { kind: 'held', holder: body.holder };
  }
  return { kind: 'unavailable' };
}

/** `merge-slot check` output → current holder or null. Exported for tests. */
export function parseSlotCheck(out: string): string | null {
  const body = parseJson(out);
  const holder = body?.holder;
  return body?.available === false && typeof holder === 'string' ? holder : null;
}

/** The exec triple the store is built over — cwd routing for
 *  taskStore(dir), BEADS_DIR pinning for taskStoreAt(beadsDir). `probe`
 *  is the non-throwing run for capabilities that must degrade;
 *  `storeDir` is the local `.beads` dir when one is addressed, for the
 *  replication leg's presence check. */
interface StoreExec {
  run(args: string[]): string;
  json<T>(args: string[]): T;
  probe(args: string[], ms: number): { code: number; out: string; err: string };
  actor(): string;
  storeDir?: string;
}

/** `defer_until` rows whose snooze already ended — `bd list --deferred`
 *  output parsed down to due ids. Malformed/missing fields just don't
 *  wake; a non-array payload answers none. */
function dueSnoozeId(row: unknown, now: number): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const r = row as { id?: unknown; defer_until?: unknown };
  if (typeof r.id !== 'string') return undefined;
  const t = typeof r.defer_until === 'string' ? Date.parse(r.defer_until) : Number.NaN;
  return Number.isFinite(t) && t <= now ? r.id : undefined;
}

function dueSnoozes(out: string): string[] {
  let rows: unknown;
  try {
    rows = JSON.parse(out);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const now = Date.now();
  return rows.flatMap(row => {
    const id = dueSnoozeId(row, now);
    return id === undefined ? [] : [id];
  });
}

/** The snooze's wake half. bd documents defer-with-date as "once
 *  --until passes, the next ready-front read returns the issue to open
 *  automatically" — bd 1.3.1's dolt store never performs the wake, so
 *  a parked/snoozed bead would stay deferred forever (spec bro-hl22w).
 *  ready() pays one probe to undefer every due row before the ready
 *  query — the documented lazy wake, where the contract puts it.
 *  Best-effort: an unreadable store or a failed undefer leaves the
 *  rows snoozed for the next read rather than breaking the queue. */
function wakeSnoozed(x: StoreExec): void {
  // --limit 0: a configured list.limit (or bd's default page) must not
  // hide due rows — a snooze past the page edge would stay iced forever
  const res = x.probe(['list', '--deferred', '--limit', '0', '--json'], 15_000);
  if (res.code !== 0) {
    return;
  }
  const due = dueSnoozes(res.out);
  if (due.length > 0) {
    x.probe(['undefer', ...due], 15_000);
  }
}

/** Post-`bd sync` publish of one bridge — dolt can write a manifest
 *  naming tables it never uploaded; publishing that head corrupts the
 *  store for every replica's next bootstrap (spec: specs/bro-orcdv.md).
 *  Withhold the publish on corruption — upstream keeps its last
 *  bootstrappable head. An unverifiable/absent manifest warns but
 *  publishes — an unknown format must not wedge replication. The
 *  publish pins the head just validated: a concurrent sync can move
 *  the ref between check and publish, and the unpinned refspec would
 *  ship the unchecked replacement. Returns the warning lines. */
function publishDoltBridge(b: DoltBridge): string[] {
  const notes: string[] = [];
  const health = doltHeadHealth(b.mirror, DOLT_DATA_REF);
  if (health.missing.length > 0) {
    notes.push(
      `warning: ${b.mirror} manifest names ${health.missing.length} missing table(s) ` +
        `(${health.missing.slice(0, 3).join(', ')}) — publish withheld; re-push from a ` +
        `healthy store or restore per docs/restore.md`
    );
    return notes;
  }
  if (health.error !== undefined && health.head !== '') {
    notes.push(`warning: ${b.mirror} head unverifiable — ${health.error}; publishing as-is`);
  }
  const err = bridgePublish(
    b,
    health.head === '' ? undefined : { pin: new Map([[DOLT_DATA_REF, health.head]]) }
  );
  if (err !== null) {
    // infra — a moved remote or a timed-out publish is a retry, not a
    // verdict (spec bro-cu3q8)
    notes.push(`warning: bridge publish ${b.mirror} failed — ${err}; the next sync retries`);
  }
  return notes;
}

function makeStore(x: StoreExec): TaskStore {
  return {
    list: (f = {}) => taskRows(x.json(['list', '--json', ...filterArgs(f)]), 'list'),
    ready: (f = {}) => {
      wakeSnoozed(x);
      return taskRows(x.json(['ready', ...filterArgs(f)]), 'ready');
    },
    get: id => {
      let r: TaskRow | TaskRow[];
      try {
        r = x.json<TaskRow | TaskRow[]>(['show', id]);
      } catch (err) {
        // a missing id exits nonzero on bd — that miss is the contract's
        // `undefined`. Every other failure stays thrown: reporting a
        // dead backend as "absent" would mask a live row as gone
        if (isBdNotFound(err)) {
          return undefined as never;
        }
        throw err;
      }
      // bd show answers an array; empty/undefined = no such task
      return taskRow(Array.isArray(r) ? r[0] : r, 'show') as never;
    },
    getWithTimeout: (id, ms) => {
      // the deadline-aware get — a sub-millisecond slice still runs
      // (clamped to 1ms): a spent budget reports a killed call, never
      // a silent unbounded spawn (spawnSync timeout:0 = no kill)
      const r = x.probe(['show', id, '--json'], Math.max(1, Math.floor(ms)));
      if (r.code !== 0) {
        if (isBdNotFound({ message: r.err, stderr: r.err, stdout: r.out })) {
          return null;
        }
        throw new Error(`bd show ${id} failed (${r.code}): ${r.err}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.out);
      } catch (err) {
        throw new Error(
          `bd returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return (showRows<TaskRow>(parsed)[0] ?? null) as never;
    },
    listWithTimeout: (f, ms) => {
      const r = x.probe(['list', '--json', ...filterArgs(f)], Math.max(1, Math.floor(ms)));
      if (r.code !== 0) {
        throw new Error(`bd list failed (${r.code}): ${r.err}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.out);
      } catch (err) {
        throw new Error(
          `bd returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return taskRows(parsed, 'list') as never;
    },
    getMany: ids => {
      // bare `bd show` answers a usage-error envelope, not rows — an
      // empty request is a spawn saved, not a query
      if (ids.length === 0) {
        return [] as never;
      }
      try {
        return showRows(x.json(['show', ...ids])) as never;
      } catch (err) {
        // a single-id miss exits nonzero — same miss contract as get
        if (isBdNotFound(err)) {
          return [] as never;
        }
        throw err;
      }
    },
    getManyWithTimeout: (ids, ms) => {
      if (ids.length === 0) {
        return [] as never;
      }
      const r = x.probe(['show', ...ids, '--json'], Math.max(1, Math.floor(ms)));
      if (r.code !== 0) {
        if (isBdNotFound({ message: r.err, stderr: r.err, stdout: r.out })) {
          return [] as never;
        }
        throw new Error(`bd show failed (${r.code}): ${r.err}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.out);
      } catch (err) {
        throw new Error(
          `bd returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return showRows(parsed) as never;
    },
    create: i => {
      const r = x.json<TaskRow | TaskRow[]>(createArgs(i));
      const row = taskRow(Array.isArray(r) ? r[0] : r, 'create');
      if (!row) {
        throw new BdCompatError('bd create returned no row — backend contract broken');
      }
      return row as never;
    },
    update: (id, patch) => {
      const args = ['update', id];
      for (const [k, v] of Object.entries(patch)) {
        // boolean 'true' stays a bare flag (`--claim`-style); real
        // string values pass as --k v
        args.push(...(v === 'true' ? [`--${k}`] : [`--${k}`, String(v)]));
      }
      x.run(args);
    },
    claim: id => {
      x.run(['update', id, '--claim']);
      // `--claim` uses bd's ambient actor. Rebind immediately to the
      // replica-qualified identity used by wonRow; otherwise two stores
      // sharing git user.name both verify the same merged assignee.
      x.run(['update', id, '--assignee', x.actor()]);
    },
    // `bd update --claim` is a single-winner write against the
    // ADDRESSED store — two workers pinned to one store get a real
    // lease. 'store' authority keeps it honest: two syncing replicas
    // are two stores, so exclusivity never crosses the sync edge
    // (spec specs/bro-l8c4f.12).
    claimCapability: () => ({ strength: 'exclusive', identity: 'actor', authority: 'store' }),
    actor: () => x.actor(),
    reopen: id => {
      // NOT `bd reopen` — that verb is closed→open only and no-ops on
      // an in_progress claim ("not closed; nothing to do"), stranding
      // the claim (bro-aqjji). `update --status open` covers both legs:
      // claim release and closed reopen.
      x.run(['update', id, '--status', 'open', '--assignee', '']);
    },
    close: (id, reason) => {
      x.run(['close', id, ...(reason ? ['--reason', reason] : [])]);
    },
    forceClose: (id, reason) => {
      x.run(['close', id, '--force', ...(reason ? ['--reason', reason] : [])]);
    },
    remove: id => {
      x.run(['delete', id, '--force']);
    },
    note: (id, text) => {
      x.run(['note', id, text]);
    },
    children: id => taskRows(x.json(['children', id]), 'children'),
    deps: (ids, opts = {}) => foldDepRows(x.json(depArgs(ids, opts)), ids, opts),
    neighbors: (id, opts = {}) => neighborRows(x.json(depArgs([id], opts))),
    link: (from, to, rel = 'related') => {
      // `dep add` rather than `link` — same edge, but dep add also
      // accepts `external:<project>:<id>` targets (mesh request wiring)
      x.run(['dep', 'add', from, to, '--type', nativeTaskRel(rel)]);
    },
    prefix: () => {
      const probe = x.probe(['config', 'get', 'issue_prefix'], 15_000);
      if (probe.code !== 0) {
        throw new Error(`task store unreachable — ${probe.err || 'bd error'}`);
      }
      // output may be 'issue_prefix = bro' — take the value side
      const line = probe.out.trim().split('\n').pop()?.trim() ?? '';
      const v = parseActorLine(line);
      return v === '' ? undefined : v;
    },
    sync: () => {
      // replicate whatever store bd itself routes to — bd finds the
      // project db through the git common dir, so a linked worktree
      // without its own .beads still shares a store with state to move.
      // bd's own verdicts ("no database", missing binary) mean nothing
      // to move; a stat of <cwd>/.beads would guess the routing wrong.
      if (x.storeDir === undefined) {
        return '';
      }
      // git-scheme dolt remotes can't authenticate under go-git — the
      // bridge repoints them at a local mirror real git relays
      // (spec specs/bro-wxgt3.md). Provisioning/leg failures degrade
      // to the plain call + a warning line, never a worse outcome.
      const plan = doltSyncPlan(x.probe, x.storeDir);
      const notes = [...plan.notes];
      for (const b of plan.bridges) {
        const err = bridgeFetch(b);
        if (err !== null) {
          notes.push(`warning: bridge fetch ${b.mirror} failed — ${err}; the next sync retries`);
        }
      }
      const r = x.probe(['sync', ...plan.args], bdSyncTimeoutMs(x.storeDir));
      if (r.code !== 0) {
        if (/ENOENT/.test(r.err) || BD_NO_STORE.test(r.err)) {
          return ''; // no bd, or no routed store — state simply doesn't move
        }
        const why = r.err || `bd exited ${r.code}`;
        throw new Error(`task store sync failed — ${why}`);
      }
      for (const b of plan.bridges) {
        notes.push(...publishDoltBridge(b));
      }
      return [r.out, ...notes].filter(s => s.trim() !== '').join('\n');
    },
    dataDir: () => {
      const r = x.probe(['where', '--json'], 15_000);
      if (r.code !== 0) {
        throw new Error(`task store unreachable — ${r.err || 'bd error'}`);
      }
      try {
        const path = (JSON.parse(r.out) as { path?: unknown }).path;
        return typeof path === 'string' && path !== '' ? path : undefined;
      } catch {
        return undefined;
      }
    },
    init: (opts = {}) => {
      const args = ['init', '--non-interactive', '--init-if-missing'];
      if (opts.prefix) {
        args.push('--prefix', opts.prefix);
      }
      // dolt bootstrap can outlast the 15s default — and ENOENT (no bd
      // binary) must stay classifiable on the thrown error for the
      // store doctype's "install beads" diagnostic
      const r = x.probe(args, 120_000);
      if (r.code !== 0) {
        throw Object.assign(new Error(r.err || `bd init exited ${r.code}`), {
          code: /ENOENT/.test(r.err) ? 'ENOENT' : r.code,
        });
      }
      return r.out;
    },
    slot: name => {
      if (name !== 'merge') {
        return undefined;
      }
      return {
        acquire: () => {
          // slot bead may not exist yet in a fresh db — create is
          // idempotent, so a missing slot is not a failure path
          x.probe(['merge-slot', 'create'], 15_000);
          const holder = mergeSlotOwnerName(x.actor());
          return parseSlotAcquire(
            x.probe(['merge-slot', 'acquire', '--json', '--holder', holder], 15_000).out
          );
        },
        release: expectedHolder => {
          const args = ['merge-slot', 'release', '--json'];
          if (expectedHolder !== undefined) {
            args.push('--holder', expectedHolder);
          }
          const res = x.probe(args, 15_000);
          if (res.code !== 0) {
            console.error(
              `bro: merge-slot release failed (${res.err || `exit ${res.code}`}) — ` +
                'slot may stay held; recover with `bd merge-slot release`'
            );
          }
        },
        holder: () => {
          // hooks call this inline on every lifecycle event — a wedged
          // store must cost ~seconds, not the default 15s budget
          const res = x.probe(['merge-slot', 'check', '--json'], 3_000);
          return res.code === 0 ? parseSlotCheck(res.out) : null;
        },
      };
    },
  };
}

/** Remote-atomic claim (spec specs/bro-4i4q4.md) — `claim()` is
 *  exclusive only inside this replica (`claimCapability`:
 *  authority 'store'); independently syncing replicas each hold a
 *  separate authority, so the claim is real once it lands on the
 *  shared head. Publish via `sync()`, then read the merged truth:
 *  in_progress + our assignee = won; anything else = raced — the head
 *  carries another owner and the row is theirs, so we must NOT
 *  reopen. A `sync` failure leaves an invisible local draft — undo it
 *  best-effort and rethrow: a claim that cannot be published must not
 *  pretend to exist. A verify failure after a successful publish is
 *  the same shape one step later — pull the claim back best-effort
 *  (reopen + republish) so the shared head never keeps an orphaned
 *  assignee, then rethrow. Backends without `sync` write through to
 *  the service already — skip the publish and verify by re-read. */
export function claimRemote(ts: TaskStore, id: string): boolean {
  ts.claim(id);
  if (ts.sync === undefined) {
    return wonRow(ts, ts.get(id));
  }
  try {
    ts.sync();
  } catch (err) {
    undoClaim(ts, id, false);
    throw err;
  }
  try {
    return wonRow(ts, ts.get(id));
  } catch (err) {
    undoClaim(ts, id, true);
    throw err;
  }
}

/** Undo a claim we can no longer stand behind — best-effort: the
 *  original error is the verdict, never the undo's. `published` also
 *  re-syncs so the undo reaches the shared head; a republish may
 *  itself race the merged row (bd merge semantics, spec non-goal),
 *  but an orphaned assignee on the head is the worse outcome. */
function undoClaim(ts: TaskStore, id: string, published: boolean): void {
  try {
    ts.reopen(id);
    if (published) {
      ts.sync?.();
    }
  } catch {
    /* best-effort */
  }
}

/** The merged head's verdict on our claim. */
function wonRow(ts: TaskStore, row: TaskRow | undefined): boolean {
  if (row === undefined) {
    return false;
  }
  if ((row.status ?? '').toLowerCase() !== 'in_progress') {
    return false;
  }
  const actor = ts.actor?.() ?? '';
  // '' = unverifiable identity — the claim marker's word stands
  return actor === '' || (row.assignee ?? '').trim() === actor;
}

/** The beads-backed TaskStore. `dir` selects the store via cwd —
 *  callers that need the global store resolve it themselves
 *  (`resolveGlobalDir` lives in the cli layer). */
export function taskStore(dir?: string): TaskStore {
  const storeDir = join(dir ?? process.cwd(), '.beads');
  return makeStore({
    run: args => bd(args, dir),
    json: args => bdJson(args, dir),
    probe: (args, ms) => bdTry(args, ms, dir),
    actor: () => replicaActor(bdActor(dir ?? process.cwd())),
    storeDir,
  });
}

/** The store pinned by BEADS_DIR, not cwd — the shared-claim plane's
 *  addressing mode: spawned workers and the registry read/claim on the
 *  shared dolt regardless of the caller's checkout. Same contract as
 *  taskStore — only the routing differs. */
export function taskStoreAt(beadsDir: string): TaskStore {
  const fail = (
    args: string[],
    r: { code: number; out: string; err: string; ran: boolean }
  ): never => {
    throw Object.assign(new Error(`bd ${args.join(' ')} failed (${r.code}): ${r.err}`), {
      code: r.code,
      stderr: r.err,
      stdout: r.out,
      ran: r.ran,
    });
  };
  return makeStore({
    run: args => {
      const r = bdAt(beadsDir, args);
      if (r.code !== 0) {
        fail(args, r);
      }
      return r.out;
    },
    json: <T>(args: string[]): T => {
      const r = bdAt(beadsDir, [...args, '--json']);
      if (r.code !== 0) {
        fail(args, r);
      }
      try {
        return JSON.parse(r.out) as T;
      } catch (err) {
        throw new Error(
          `bd returned malformed JSON — ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    probe: (args, ms) => bdAt(beadsDir, args, ms),
    actor: () => replicaActor(bdActorAt(beadsDir)),
    storeDir: beadsDir,
  });
}

/** The read surface of TaskStore in Promise form — the hook-probe
 *  contract. Mutations stay sync: they run on command paths, never in
 *  a connector sweep where parallel probes are the whole point. The
 *  same taskRows/taskRow guards apply — drift fails the same way. */
export interface TaskStoreAsync {
  list(f?: TaskFilter): Promise<TaskRow[]>;
  ready(f?: TaskFilter): Promise<TaskRow[]>;
  get<T extends TaskRow = TaskRow>(id: string): Promise<T | undefined>;
  /** async twin of `getMany` — same optional capability, same miss
   *  semantics; degrade with getTasksAsync. */
  getMany?<T extends TaskRow = TaskRow>(ids: string[]): Promise<T[]>;
  children<T extends TaskRow = TaskRow>(id: string): Promise<T[]>;
  deps<T = TaskDepEdge>(ids: string[], opts?: DepOpts): Promise<T[]>;
  neighbors<T extends TaskRow = TaskRow>(id: string, opts?: DepOpts): Promise<T[]>;
  actor?(): Promise<string>;
  /** Probe-path half of `slot` — the merge slot's session-start read.
   *  Absent when the backend has no slot primitive. */
  slotHolder?(name: string): Promise<string | null>;
}

type BatchingTaskStoreAsync = TaskStoreAsync & {
  getMany: NonNullable<TaskStoreAsync['getMany']>;
};

function hasBatchReads(store: TaskStoreAsync): store is BatchingTaskStoreAsync {
  return store.getMany !== undefined;
}

/** Async twin of taskStore — reads only. Every call lands on
 *  bdJsonAsync, so a connector sweep's bd spawns overlap instead of
 *  serializing through the event loop. */
export function taskStoreAsync(dir?: string): TaskStoreAsync {
  return {
    list: async (f = {}) =>
      taskRows(await bdJsonAsync(['list', '--json', ...filterArgs(f)], dir), 'list'),
    ready: async (f = {}) => {
      // same lazy wake as the sync store — a due snooze the session
      // sweep surfaces must read as ready work, not stay iced
      const res = await bdTryAsync(['list', '--deferred', '--limit', '0', '--json'], 15_000, dir);
      if (res.code === 0) {
        const due = dueSnoozes(res.out);
        if (due.length > 0) {
          await bdTryAsync(['undefer', ...due], 15_000, dir);
        }
      }
      return taskRows(await bdJsonAsync(['ready', ...filterArgs(f)], dir), 'ready');
    },
    get: async id => {
      let r: TaskRow | TaskRow[];
      try {
        r = await bdJsonAsync<TaskRow | TaskRow[]>(['show', id], dir);
      } catch (err) {
        if (isBdNotFound(err)) {
          return undefined as never;
        }
        throw err;
      }
      return taskRow(Array.isArray(r) ? r[0] : r, 'show') as never;
    },
    getMany: async ids => {
      if (ids.length === 0) {
        return [] as never;
      }
      try {
        return showRows(await bdJsonAsync(['show', ...ids], dir)) as never;
      } catch (err) {
        if (isBdNotFound(err)) {
          return [] as never;
        }
        throw err;
      }
    },
    children: async id => taskRows(await bdJsonAsync(['children', id], dir), 'children'),
    deps: async (ids, opts = {}) =>
      foldDepRows(await bdJsonAsync(depArgs(ids, opts), dir), ids, opts),
    neighbors: async (id, opts = {}) => neighborRows(await bdJsonAsync(depArgs([id], opts), dir)),
    actor: () => bdActorAsync(dir ?? process.cwd()),
    slotHolder: async name => {
      if (name !== 'merge') {
        return null;
      }
      const res = await bdTryAsync(['merge-slot', 'check', '--json'], 3_000, dir);
      return res.code === 0 ? parseSlotCheck(res.out) : null;
    },
  };
}

/** Ids per `getMany` call — a batching backend turns the list into one
 *  argv (`bd show id…`), and argv is bounded: win32's ~32K-char
 *  command line caps out in the low thousands of bead ids, well under
 *  Linux's MiB-scale ARG_MAX. An unbounded queue would E2BIG the spawn
 *  and, at callers that degrade on failure, read as "no rows at all".
 *  500 keeps a chunk far under every platform limit while a huge id
 *  set still pays only ceil(N/500) backend calls. */
const GET_MANY_CHUNK = 500;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** The bulk-read degrade path — `getMany` where the store batches,
 *  serial `get` where it can't. Kept in the port so a caller never
 *  hand-rolls the fallback (nor pays one `bd show` per id by
 *  accident). Backend failures propagate — miss semantics cover
 *  absent ids, not a dead store. `timeoutMs` selects the store's
 *  bounded batch capability when it exists; stores without one keep
 *  their plain contract rather than faking a bound. */
export function getTasks<T extends TaskRow = TaskRow>(
  store: TaskStore,
  ids: string[],
  timeoutMs?: number
): T[] {
  if (timeoutMs !== undefined && store.getManyWithTimeout !== undefined) {
    const out: T[] = [];
    // `timeoutMs` is the batch deadline, not a per-chunk allowance: a
    // 1201-id sweep read must still fit the caller's one budget after
    // argv chunking. Each backend call receives what remains; the
    // bounded capability clamps a spent slice to a minimal probe rather
    // than silently degrading to an unbounded spawn.
    const deadline = Date.now() + timeoutMs;
    for (const chunk of chunks(ids, GET_MANY_CHUNK)) {
      out.push(...store.getManyWithTimeout<T>(chunk, Math.max(0, deadline - Date.now())));
    }
    return out;
  }
  if (store.getMany !== undefined) {
    const out: T[] = [];
    for (const chunk of chunks(ids, GET_MANY_CHUNK)) {
      out.push(...store.getMany<T>(chunk));
    }
    return out;
  }
  const out: T[] = [];
  for (const id of ids) {
    const r = store.get<T>(id);
    if (r !== undefined) {
      out.push(r);
    }
  }
  return out;
}

/** Async twin of getTasks — the degrade overlaps `get`s rather than
 *  serializing them: same N backend calls, one latency. Batched
 *  chunks overlap too. */
export async function getTasksAsync<T extends TaskRow = TaskRow>(
  store: TaskStoreAsync,
  ids: string[]
): Promise<T[]> {
  if (hasBatchReads(store)) {
    const parts = await Promise.all(chunks(ids, GET_MANY_CHUNK).map(c => store.getMany<T>(c)));
    return parts.flat();
  }
  const rows = await Promise.all(ids.map(id => store.get<T>(id)));
  return rows.filter(r => r !== undefined) as T[];
}
