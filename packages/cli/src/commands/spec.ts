/**
 * `bro spec` — spec-driven development policy over claimed tasks.
 *
 * A bead has a spec when the resolved `specs` connector sees one
 * (native: <dir>/<id>.md or a <dir>/<id>/ dir whose spec.md/README.md
 * is the index — nesting IS the spec tree; speckit: a linked
 * specs/<NNN>-<slug>/spec.md; openspec: changes/<id>/proposal.md)
 * or its description carries a `spec:` link. Chores, molecule
 * ship-beads, and `trivial`-/`debt`-labeled beads are exempt — SDD
 * measures design mass, not bookkeeping.
 *
 * Evidence precedence (spec: specs/sdd/bro-xkrbk.md): exempt → the
 * declared `spec:` link → the connector's hasSpec discovery → missing.
 * A declaration outranks a discovered file — the bead's own statement
 * of where its spec lives is authoritative, and `bro spec drift`
 * audits the declared target for the same reason. Coverage reads the
 * working tree: an uncommitted spec file counts (the spec rides the
 * feature branch); drift freshness still needs its commit on the ref.
 *
 *   bro spec check [id…]   coverage over in_progress beads (exit 1 on
 *                          missing — CI-able); --all includes open
 *   bro spec drift [id…]   freshness over spec'd beads — STALE when
 *                          landed code moved past the spec; default
 *                          scans closed beads, --all scans all, --json
 *                          for agents, exit 1 on STALE
 *   bro spec key           reserve the next free KEY-N (BRO-21 S3 —
 *                          the allocator the ship spec stage uses)
 *   bro spec new <id>      scaffold a spec (--parent <id> nests inside
 *                          a dir spec, else frontmatter-links — native)
 *   bro spec tree          the spec hierarchy: roots, children, and
 *                          claimed beads still MISSING a spec
 *   bro spec init          bootstrap SDD — detect the project's tool,
 *                          write connectors.specs + sdd.mode, or
 *                          scaffold a native specs/ on a bare repo
 *
 * The same module owns sddConnector: session-start + prompt-submit
 * nudges and the 'task'-aspect stop-gate contribution, all gated on
 * bro.config.json `sdd.mode` (off|remind|gate — default off, so the
 * policy is opt-in per repo and committed, not per machine). Probes
 * delegate to the resolved spec connector — enforcement speaks the
 * project's own tool language. The nudge scope is own claims MINUS
 * delegated ones — a bead a NEWER live sibling-session marker also
 * claims belongs to the executor, not this session — and the missing
 * set reports once per change, stamped in the session's marker area,
 * never on every prompt (spec bro-6a3dq).
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  chmodSync,
  renameSync,
  rmSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import {
  facade,
  getTasks,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDirAsync,
  isOwnClaim,
  loadConfig,
  hasHelpFlag,
  markerLive,
  markerOwner,
  printUsage,
  sessionTaskClaimsAsync,
  specStore,
  tasksAsync,
  type Connector,
  type ConnectorCtx,
  type SpecNode,
  type SpecStore,
  type TaskRow,
  type TaskStore,
  type TaskStoreAsync,
  withFileLock,
} from '@broject/core';
import type { ExitCode } from '@broject/core';
import {
  hasSpecDoc,
  installReviewSddBlock,
  lintNativeSpecs,
  repoRoot,
  specDirAbs,
  validBeadId,
} from '@broject/spec';
import { driftEnv, driftRow, specLinkPath, SPEC_LINK } from '../spec-drift.ts';
import { allocateSpecKey, SpecKeyError } from '../spec-engines.ts';
import { runSpecMigrate } from '../spec-migrate.ts';
import { flag, flagZone, positionals } from './args.ts';

export type SpecState = 'spec' | 'link' | 'exempt' | 'missing';

/** Issue types that exempt a bead from the spec rule — `chore` is
 *  bookkeeping, `molecule` roots are convoy scaffolding (ship-beads
 *  claimed by `bro convoy run`), not design work. */
const EXEMPT_TYPES = ['chore', 'molecule'];

/** Labels that exempt a bead from the spec rule — `trivial` needs no
 *  design mass, `debt` rows are harvested findings that already carry
 *  their own evidence (file/line/severity). */
const EXEMPT_LABELS = ['trivial', 'debt'];

export function specState(row: TaskRow, spec: SpecStore): SpecState {
  if (
    EXEMPT_TYPES.includes(row.issue_type ?? '') ||
    (row.labels ?? []).some(l => EXEMPT_LABELS.includes(l))
  ) {
    return 'exempt';
  }
  // a declared spec: link outranks a discovered spec file — the bead's
  // own statement of where its spec lives wins, and check counts the
  // declaration itself (resolution is drift's audit, not coverage's)
  if (SPEC_LINK.test(row.description ?? '')) {
    return 'link';
  }
  if (spec.hasSpec(row.id)) {
    return 'spec';
  }
  return 'missing';
}

function tasks(dir: string): TaskStore {
  return facade('tasks', { dir }, { prefer: loadConfig(dir).connectors });
}

/** Positional ids → rows in request order — one bulk read where the
 *  backend batches (a serial `bd show` per id stacks the ~0.65s spawn
 *  floor). Unknown ids name the miss for the usage error. */
function resolveIds(store: TaskStore, ids: string[]): { rows: TaskRow[]; unknown: string[] } {
  const byId = new Map(getTasks(store, ids).map(r => [r.id, r]));
  const rows: TaskRow[] = [];
  const unknown: string[] = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (r === undefined) {
      unknown.push(id);
    } else {
      rows.push(r);
    }
  }
  return { rows, unknown };
}

/** The project's spec facade — a bad `connectors.specs` name (typo'd or
 *  uninstalled plugin) must never break a hook or a coverage run:
 *  degrade to agent-style policy text instead of throwing. */
function specs(dir: string): SpecStore {
  try {
    return specStore(dir, loadConfig(dir).connectors);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      hasSpec: () => false,
      remedy: () => `fix connectors.specs (${msg}) or add a spec: link`,
      policy: () => `spec before code — specs facade unavailable: ${msg}`,
      tree: () => [],
    };
  }
}

/** Async tasks facade — the probe path awaits instead of serializing
 *  bd spawns behind the event loop. */
function tasksProbe(dir: string): TaskStoreAsync {
  return tasksAsync(dir, loadConfig(dir).connectors);
}

/** The hooks dir all session-claim state lives under — the COMMON git
 *  dir, so linked worktrees resolve to the same marker area. null
 *  outside a repository: the probe degrades, never throws. */
async function sddHooksDir(ctx: ConnectorCtx): Promise<string | null> {
  const common = await gitCommonDirAsync(ctx.dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'hooks');
}

/** A sibling .task marker's live window when it carries no resolvable
 *  owner — the armed-work nudge's horizon (LIVE_SESSION_MS /
 *  @broject/rig LIVE_MARKER_MS). */
const LIVE_CLAIM_MS = 24 * 60 * 60 * 1000;

/** One marker's side of the claim ledger: this agent's when the file
 *  is this session's own or is stamped by this agent's process tree
 *  (rotated session ids fold in, bro-7022c); otherwise foreign, and
 *  only while live — a dead session's claim is residue, not an owner. */
function claimMarkerSide(
  file: string,
  stampLine: string,
  mtime: number,
  safe: string,
  self: { pid: number; start: string } | null | undefined,
  now: number
): 'own' | 'foreign' | null {
  const owner = markerOwner(stampLine);
  if (
    file === `${safe}.task` ||
    (self != null && owner !== null && owner.pid === self.pid && owner.start === self.start)
  ) {
    return 'own';
  }
  return markerLive(stampLine, mtime, LIVE_CLAIM_MS, now) ? 'foreign' : null;
}

/** Detail lines of one claim marker (line 0 is the stamp), its claim
 *  stamp, and its liveness mtime — null when the marker cannot be
 *  read. The claim stamp is the file's BIRTH time when the fs reports
 *  one (mtime otherwise): armSession rewrites line 0 and mtime on
 *  every arm, so under mtime-order a session claiming fresh unrelated
 *  work would silently reorder an older shared claim — birth never
 *  moves. Filesystems without statx-btime degrade to the old mtime
 *  order (Node reports ctime/epoch there; a nonzero stamp is still
 *  usable only when it predates mtime, i.e. real creation). */
function claimMarker(path: string): { lines: string[]; stamp: number; mtime: number } | null {
  try {
    const st = statSync(path);
    const birth = st.birthtimeMs;
    const stamp = birth > 0 && birth <= st.mtimeMs ? birth : st.mtimeMs;
    return { lines: readFileSync(path, 'utf8').split('\n'), stamp, mtime: st.mtimeMs };
  } catch {
    return null;
  }
}

/** Fold one marker's claimed ids into `stamps` — newest claim stamp
 *  per id. */
function foldMarkerStamps(stamps: Map<string, number>, lines: string[], stamp: number): void {
  for (const d of lines) {
    const id = d.trim();
    if (id !== '') {
      stamps.set(id, Math.max(stamps.get(id) ?? 0, stamp));
    }
  }
}

/** Store-confirmed sibling ownership, kept separate from marker scanning so
 * the delegation proof cannot confuse a session handle with a backend actor. */
function verifiedDelegatedIds(
  rows: TaskRow[],
  ownersById: Map<string, Set<string>>,
  actor: string
): Set<string> {
  if (actor === '') {
    return new Set();
  }
  return new Set(
    rows
      .filter(row => {
        const owners = ownersById.get(row.id);
        if (owners === undefined || row.assignee === undefined) {
          return false;
        }
        return row.assignee
          .split(',')
          .map(assignee => assignee.trim())
          .some(assignee => owners.has(assignee));
      })
      .map(row => row.id)
  );
}

interface DelegatedMarkerStamps {
  own: Map<string, number>;
  foreign: Map<string, number>;
  owners: Map<string, Set<string>>;
}

function scanDelegatedMarkers(
  hooks: string,
  safe: string,
  owner: ConnectorCtx['owner'],
  now: number
): DelegatedMarkerStamps {
  const result: DelegatedMarkerStamps = {
    own: new Map(),
    foreign: new Map(),
    owners: new Map(),
  };
  let files: string[];
  try {
    files = readdirSync(hooks);
  } catch {
    return result;
  }
  for (const file of files) {
    if (!file.endsWith('.task')) continue;
    const marker = claimMarker(join(hooks, file));
    if (marker === null) continue;
    const side = claimMarkerSide(file, marker.lines[0] ?? '', marker.mtime, safe, owner, now);
    if (side === 'own') {
      foldMarkerStamps(result.own, marker.lines.slice(1), marker.stamp);
    } else if (side === 'foreign') {
      foldMarkerStamps(result.foreign, marker.lines.slice(1), marker.stamp);
      const session = file.slice(0, -'.task'.length);
      for (const id of marker.lines
        .slice(1)
        .map(line => line.trim())
        .filter(Boolean)) {
        const sessions = result.owners.get(id) ?? new Set<string>();
        sessions.add(session);
        result.owners.set(id, sessions);
      }
    }
  }
  return result;
}

/** Ids this session's claims share with a NEWER live claim of another
 *  session — delegated work: the executor's fresher marker owns the
 *  bead and its spec, so the delegator's copy is foreign. The scan is
 *  the session-start 'armed work' nudge's mechanism applied to `.task`
 *  markers. Per-bead claim times are not recorded, so the marker's
 *  claim stamp is the granularity — newer claim marker wins, and a
 *  later re-arm (which rewrites a marker's stamp line and mtime)
 *  cannot reorder it. Read failures are empty: a lost marker never
 *  masks a nudge. */
function delegatedTaskClaims(
  hooks: string,
  mine: Set<string>,
  ctx: ConnectorCtx,
  rows: TaskRow[],
  actor: string,
  now: number = Date.now()
): Set<string> {
  const safe = (ctx.sessionId ?? '').replace(/[^\w.-]/g, '_');
  const markers = scanDelegatedMarkers(hooks, safe, ctx.owner, now);
  const out = new Set<string>();
  // A marker records an attempted claim, not its outcome. The marker's
  // session id is the only identity available for a sibling, so only rows
  // whose assignee confirms that sibling are eligible for delegation. The
  // actor probe must also succeed; if either side cannot be verified, leave
  // the id with this session rather than turn an unavailable probe into a
  // false ownership proof.
  const verified = verifiedDelegatedIds(rows, markers.owners, actor);
  for (const id of mine) {
    const foreign = markers.foreign.get(id);
    if (verified.has(id) && foreign !== undefined && foreign > (markers.own.get(id) ?? 0)) {
      out.add(id);
    }
  }
  return out;
}

/** Record the missing set this session was just told; true when it
 *  differs from the last record. The stamp sits in `hinted/` beside
 *  the hook's other dedup marks — never flat beside the markers,
 *  where readArmed would scan `<session>.*` as a gate aspect — and
 *  `sdd-missing` cannot collide with the `sdd` skill-cite mark. An
 *  empty set records too, so a resolved-then-reclaimed claim reports
 *  again. Fail-open like stopHintsChanged: a session we cannot stamp
 *  always reports. */
function sddSetChanged(hooks: string | null, ctx: ConnectorCtx, ids: string[]): boolean {
  const safe = (ctx.sessionId ?? '').replace(/[^\w.-]/g, '_');
  if (hooks === null || safe === '') {
    return true;
  }
  const path = join(hooks, 'hinted', `${safe}.sdd-missing`);
  const digest = createHash('sha256')
    .update([...ids].sort((a, b) => a.localeCompare(b)).join('\n'))
    .digest('hex');
  try {
    if (readFileSync(path, 'utf8').trim() === digest) {
      return false;
    }
  } catch {
    /* absent or unreadable stamp — a set this session never saw */
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${digest}\n`);
  } catch {
    /* an unwritable stamp never blocks a nudge */
  }
  return true;
}

/** This session's claimed beads that lack a spec — the nudge scope is
 *  always own claims; foreign work is never this session's to spec.
 *  Fail-open: a dead task store must not eat the policy line. */
async function ownClaimsMissingSpec(ctx: ConnectorCtx): Promise<TaskRow[]> {
  try {
    const [mine, hooks] = await Promise.all([sessionTaskClaimsAsync(ctx), sddHooksDir(ctx)]);
    if (mine.size === 0) {
      return [];
    }
    // marker ids are attempted claims — a task held by another actor is
    // foreign work, never this session's to spec. The actor identity is
    // the serving store's: a non-beads backend's assignee lives in that
    // backend's identity space — comparing it to beads/git identity
    // would wrongly disprove every claim; a store that exposes no actor
    // keeps the marker's word (fail-open)
    const store = tasksProbe(ctx.dir);
    const [me, rows] = await Promise.all([
      store.actor?.() ?? Promise.resolve(''),
      store.list({ status: 'in_progress' }),
    ]);
    const spec = specs(ctx.dir);
    // a bead ANOTHER live session claims under a newer marker is
    // delegated work — the executor owns its spec, not this session
    const delegated =
      hooks === null ? new Set<string>() : delegatedTaskClaims(hooks, mine, ctx, rows, me);
    return rows.filter(
      r => isOwnClaim(r, mine, me) && !delegated.has(r.id) && specState(r, spec) === 'missing'
    );
  } catch {
    return [];
  }
}

const shortTitle = (t: string | undefined): string => {
  const flat = (t ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
};

const fmt = (r: TaskRow): string => `${r.id} ${shortTitle(r.title)}`.trim();

export const sddConnector: Connector = {
  name: 'sdd',
  hooks: () => ({
    async sessionStart(ctx) {
      const { mode } = loadConfig(ctx.dir).sdd;
      if (mode === 'off') {
        return [];
      }
      const spec = specs(ctx.dir);
      const missing = await ownClaimsMissingSpec(ctx);
      // rehydrate re-reminds every start (post-compaction needs the
      // signal back) — and records the set so a prompt does not
      // repeat what the start already told
      sddSetChanged(
        await sddHooksDir(ctx),
        ctx,
        missing.map(r => r.id)
      );
      return [`SDD (${mode}): ${spec.policy()}`, ...missing.map(r => `  spec missing: ${fmt(r)}`)];
    },
    async promptSubmit(ctx) {
      const { mode } = loadConfig(ctx.dir).sdd;
      if (mode === 'off') {
        return [];
      }
      const missing = await ownClaimsMissingSpec(ctx);
      // report the missing set once per change, not on every prompt —
      // the stamp lives in the session's marker area
      const changed = sddSetChanged(
        await sddHooksDir(ctx),
        ctx,
        missing.map(r => r.id)
      );
      if (missing.length === 0 || !changed) {
        return [];
      }
      const spec = specs(ctx.dir);
      return [
        `SDD: claimed beads without a spec: ${missing.map(fmt).join(', ')} — ${missing.length === 1 ? spec.remedy(missing[0]!.id) : 'write the spec first'}`,
      ];
    },
    async stopGate(ctx) {
      const { mode } = loadConfig(ctx.dir).sdd;
      if (mode === 'off') {
        return [];
      }
      const [missing, hooks] = await Promise.all([ownClaimsMissingSpec(ctx), sddHooksDir(ctx)]);
      // the gate reports truth every time — a 'gate' block must hold
      // while the violation does — and records what it told so a
      // later prompt does not re-nag the same set. A 'gate' block can
      // be DROPPED by emitStopGateBody two ways — an unarmed 'task'
      // aspect (pins, a rotated session's marker), or an armed
      // drill/work/act block outranking 'task' in GATE_PRIORITY — and
      // a connector cannot see the sibling contributions to tell.
      // So gate mode stamps only the empty set (which can hide no
      // nudge) and lets the next prompt re-report once rather than
      // risk a tell nobody saw; remind's passive always lands as
      // context, so it records
      const told = missing.length === 0 || mode === 'remind';
      if (told) {
        sddSetChanged(
          hooks,
          ctx,
          missing.map(r => r.id)
        );
      }
      if (missing.length === 0) {
        return [];
      }
      const spec = specs(ctx.dir);
      const line = `bro: SDD — claimed beads without a spec: ${missing.map(fmt).join(', ')} — ${missing.length === 1 ? spec.remedy(missing[0]!.id) : spec.policy()}`;
      return [
        mode === 'gate'
          ? { aspect: 'task', block: line }
          : { aspect: 'task', passive: `${line} (remind mode)` },
      ];
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): SDD coverage nudges serve the
  // sessions that write specs and code against them — plan and code;
  // review/orchestrate/observe stay passive (a spec gate belongs to the
  // plane that owns the claim).
  activeIn: {
    sessionStart: ['plan', 'code'],
    promptSubmit: ['plan', 'code'],
    stopGate: ['plan', 'code'],
  },
};

// --- commands -----------------------------------------------------------------

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `Usage: bro spec <command> [args…]

  Commands:
  status [KEY-N] show lifecycle, conformance, readiness and citations;
                --json emits one stable object
  show KEY-N    show one product status (alias of status KEY-N)
  list          list product specs; --json emits stable objects
  check [id…]   spec coverage for in_progress beads (or the given ids);
                --all also scans open beads. Exit 1 when any MISSING.
                verdicts spec | link | exempt | MISSING — a declared
                spec: link outranks a discovered spec file, and an
                uncommitted spec file already counts (working tree).
  drift [id…]   spec freshness over spec'd beads — STALE when landed
                code moved past the spec. Default scans closed beads;
                --all scans every spec'd bead, --json emits rows as
                objects, --ref overrides the comparison ref. Exit 1 on
                any STALE.
  lint           validate native metadata, references, ownership and diffs;
                --base/--head select revisions, --json emits findings.
  key           reserve and print the next free KEY-N (markdown tree +
                git history scanned, the number reserved atomically);
                --namespace <NS> picks the prefix (default BRO),
                --json emits {"key": …}.
  new <id>      scaffold a spec from the bead title (refuses to
                overwrite). --parent <id> nests inside a dir spec, or
                links a flat parent via frontmatter (native connector).
  migrate       inventory legacy formats as a JSON dry-run (default);
                --apply --mapping <file> validates and removes sources.
  tree          spec hierarchy from the serving connector's tree() —
                roots, children, MISSING for claimed beads without one.
  init          bootstrap SDD: detect the project's tool (.specify/,
                openspec/) and write connectors.specs + sdd.mode;
                --tool overrides detection. On a bare repo scaffolds a
                native specs/ root spec-of-specs.`,
    exitCode
  );
}

function cmdLint(dir: string, options: { base?: string; head?: string; json: boolean }): void {
  const result = lintNativeSpecs(dir, {
    root: loadConfig(dir).sdd.dir,
    base: options.base,
    head: options.head,
  });
  printLintResult(result, options.json);
  if (result.findings.length > 0) process.exit(1);
}

function printLintResult(result: ReturnType<typeof lintNativeSpecs>, json: boolean): void {
  const findings = [...result.findings].sort((a, b) =>
    `${a.path ?? ''}:${a.code}:${a.message}`.localeCompare(`${b.path ?? ''}:${b.code}:${b.message}`)
  );
  if (json) {
    console.log(JSON.stringify({ findings }));
  } else if (findings.length > 0) {
    findings.forEach(finding => {
      const field = finding.field === undefined ? '' : ` (${finding.field})`;
      console.error(
        `spec lint ${finding.code}: ${finding.path ?? '<repository>'}${field}: ${finding.message}`
      );
    });
  } else {
    console.log(`spec lint: ${result.specs.length} specs valid`);
  }
}

function cmdKey(dir: string, namespace: string | undefined, json: boolean): void {
  let key: string;
  try {
    key = allocateSpecKey(dir, namespace);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : err}`);
    process.exit(err instanceof SpecKeyError ? 2 : 1);
  }
  console.log(json ? JSON.stringify({ key }) : key);
}

function cmdNew(dir: string, id: string | undefined, parent: string | undefined): void {
  if (!id) {
    console.error('error: bro spec new needs a bead id — `bro spec new bro-123`');
    process.exit(2);
  }
  if (!validBeadId(id)) {
    console.error(String.raw`error: invalid bead id "${id}" — ids match [\w.-]+ without '..'`);
    process.exit(2);
  }
  if (parent !== undefined && !validBeadId(parent)) {
    console.error(
      String.raw`error: invalid parent id "${parent}" — ids match [\w.-]+ without '..'`
    );
    process.exit(2);
  }
  const spec = specs(dir);
  if (!spec.scaffold) {
    console.error(`error: the serving specs connector owns spec files — ${spec.remedy(id)}`);
    process.exit(1);
  }
  let title = '';
  try {
    title = tasks(dir).get(id)?.title ?? '';
  } catch {
    // no task backend readable — scaffold with the bare id
  }
  try {
    console.log(`spec: wrote ${spec.scaffold(id, { parent, title })}`);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

function cmdSpecStatus(dir: string, id: string | undefined, json: boolean): void {
  const store = specs(dir);
  if (store.status === undefined) {
    console.error(`error: status is unavailable — ${store.policy()}`);
    process.exit(1);
  }
  const row = id === undefined ? undefined : store.status(id);
  if (id !== undefined && row === undefined) {
    console.error(
      `error: spec "${id}" was not found (aliases and parts are resolved by the connector)`
    );
    process.exit(2);
  }
  const rows = row === undefined ? (store.list?.() ?? []) : [row];
  if (json) {
    console.log(JSON.stringify(id === undefined ? rows : rows[0]));
    return;
  }
  for (const value of rows) {
    console.log(
      `${value.id}\tlifecycle=${value.lifecycle}\tconformance=${value.conformance.assessment}` +
        `\treadiness=${value.readiness.state}\treachability=${value.reachability.state}` +
        `\tcitations=${value.reachability.citations.join(',') || '-'}`
    );
  }
}

function cmdSpecList(dir: string, rest: string[]): void {
  const store = specs(dir);
  if (store.list === undefined) {
    console.error(`error: list is unavailable — ${store.policy()}`);
    process.exit(1);
  }
  const filter = {
    lifecycle: enumFlag(rest, '--lifecycle', ['draft', 'active', 'deprecated', 'removed']),
    conformance: enumFlag(rest, '--conformance', [
      'conformant',
      'spec-ahead',
      'code-ahead',
      'unknown',
    ]),
    readiness: enumFlag(rest, '--readiness', ['ready', 'blocked', 'unknown']),
    cited: rest.includes('--cited') ? true : rest.includes('--uncited') ? false : undefined,
  };
  const rows = store
    .list(filter)
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  if (rest.includes('--json')) {
    console.log(JSON.stringify(rows));
    return;
  }
  for (const row of rows) {
    console.log(
      `${row.id}\t${row.lifecycle}\t${row.conformance.assessment}\t` +
        `${row.readiness.state}\t${row.reachability.state}\t${row.reachability.citations.join(',') || '-'}`
    );
  }
}

function enumFlag<T extends string>(
  args: string[],
  name: string,
  values: readonly T[]
): T | undefined {
  const value = flag(args, name);
  if (value === undefined) return undefined;
  if (!values.includes(value as T)) {
    console.error(`error: invalid ${name} value "${value}"`);
    process.exit(2);
  }
  return value as T;
}

function cmdCheck(dir: string, ids: string[], all: boolean): void {
  const store = tasks(dir);
  const spec = specs(dir);
  const resolved = ids.length > 0 ? resolveIds(store, ids) : undefined;
  const unknown = resolved?.unknown ?? [];
  const rows =
    resolved?.rows ??
    // limit 0 — a backend default cap must not silently drop rows
    // from a coverage audit
    store
      .list({ status: 'in_progress', limit: 0 })
      .concat(all ? store.list({ status: 'open', limit: 0 }) : []);
  // an explicit id that doesn't resolve is a usage failure — partial
  // results would report silent success for a bead that doesn't exist
  if (unknown.length > 0) {
    console.error(`error: bead(s) not found: ${unknown.join(', ')}`);
    process.exit(2);
  }
  let missing = 0;
  for (const r of rows) {
    const state = specState(r, spec);
    if (state === 'missing') {
      missing += 1;
    }
    console.log(`${r.id}\t${state === 'missing' ? 'MISSING' : state}\t${shortTitle(r.title)}`);
  }
  if (missing > 0) {
    console.error(`spec check: ${missing} bead(s) without a spec — ${spec.policy()}`);
    // exitCode, not exit() — process.exit can cut pending piped stdout
    process.exitCode = 1;
  }
}

/** `bro spec drift` — the freshness audit (spec: specs/bro-fvhz.md).
 *  Same TSV + exit-code contract as check: a row per spec'd bead,
 *  sorted by id, exit 1 when any STALE. `unverifiable`/`no-scope`
 *  report coverage gaps without failing. */
function cmdDrift(
  dir: string,
  ids: string[],
  opts: { all: boolean; json: boolean; ref?: string }
): void {
  const store = tasks(dir);
  const spec = specs(dir);
  const resolved = ids.length > 0 ? resolveIds(store, ids) : undefined;
  const unknown = resolved?.unknown ?? [];
  const rows =
    resolved?.rows ??
    // closed beads need `all` — the filter's documented switch for
    // including them; a backend may drop closed rows without it.
    // limit 0 — a backend default cap must not silently drop rows
    store.list(opts.all ? { all: true, limit: 0 } : { status: 'closed', all: true, limit: 0 });
  // an explicit id that doesn't resolve is a usage failure — partial
  // results would report silent success for a bead that doesn't exist
  if (unknown.length > 0) {
    console.error(`error: bead(s) not found: ${unknown.join(', ')}`);
    process.exit(2);
  }
  // the audit set is spec'd beads — spec|link states; exempt (chore /
  // molecule / trivial / debt) and unspec'd beads never enter it. An explicit id
  // always yields a row — dropping it would report a clean pass for an
  // audit that never ran (driftRow answers 'no local spec file')
  const audited = rows.filter(r => {
    const s = specState(r, spec);
    return s === 'spec' || s === 'link' || ids.length > 0;
  });
  const env = driftEnv(dir, opts.ref);
  const drifted = audited
    .map(r => {
      // a declared `spec:` that resolves to no local file is
      // unverifiable on its own — the tree pick must not silently
      // substitute a spec the bead never declared
      const link = specLinkPath(dir, r.description);
      return SPEC_LINK.test(r.description ?? '') && link === undefined
        ? { id: r.id, state: 'unverifiable' as const, detail: 'no local spec file to date' }
        : driftRow(dir, r.id, spec, env, link);
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  if (opts.json) {
    console.log(JSON.stringify(drifted));
  } else {
    for (const r of drifted) {
      console.log(`${r.id}\t${r.state}\t${r.detail}`);
    }
  }
  const stale = drifted.filter(r => r.state === 'STALE').length;
  if (stale > 0) {
    console.error(`spec drift: ${stale} stale spec(s)`);
    // exitCode, not exit() — process.exit can cut pending piped stdout
    // (`bro spec drift --json | jq` would read a truncated array)
    process.exitCode = 1;
  }
}

/** Render the facade's tree: children indent under their parent, nodes
 *  no bead claims are plain rows, and in_progress beads without a spec
 *  report MISSING so the audit sees the gaps the gate would block. */
function cmdTree(dir: string): void {
  const spec = specs(dir);
  const nodes = spec.tree();
  const byId = new Map<string, SpecNode[]>();
  for (const n of nodes) {
    byId.set(n.id, [...(byId.get(n.id) ?? []), n]);
  }
  /** A child's parent resolves to a node, not an id — duplicate ids at
   *  different depths (flat `specs/foo.md` beside dir spec
   *  `specs/x/foo/`) share one id. A positional edge belongs to the dir
   *  spec whose tree contains the child's path (only an index-bearing
   *  dir can contain a child — flat files never enclose); an explicit
   *  frontmatter edge resolves deterministically to the path-first
   *  candidate. Self-parent (a hand-authored `parent: <self>`) is
   *  root-level — keying under itself orphans the node. */
  const parentOf = (n: SpecNode): SpecNode | undefined => {
    const p = n.parent;
    if (p === undefined || p === n.id) {
      return undefined;
    }
    const cands = byId.get(p) ?? [];
    if (cands.length <= 1) {
      return cands[0];
    }
    const byPath = cands.slice().sort((a, b) => (a.path ?? '').localeCompare(b.path ?? ''));
    if (n.parentVia === 'frontmatter') {
      return byPath[0];
    }
    const enclosing = cands
      .filter(
        c =>
          c.path !== undefined &&
          basename(dirname(c.path)) === c.id &&
          n.path !== undefined &&
          n.path.startsWith(`${dirname(c.path)}${sep}`)
      )
      .sort((a, b) => b.path!.length - a.path!.length);
    return enclosing[0] ?? byPath[0];
  };
  const byParent = new Map<SpecNode | undefined, SpecNode[]>();
  for (const n of nodes) {
    const key = parentOf(n);
    byParent.set(key, [...(byParent.get(key) ?? []), n]);
  }
  const rendered = new Set<SpecNode>();
  const walk = (parent: SpecNode | undefined, depth: number): void => {
    for (const n of byParent.get(parent) ?? []) {
      const path = n.path !== undefined ? `  ${n.path}` : '';
      console.log(`${'  '.repeat(depth)}${n.id}${path}`);
      rendered.add(n);
      walk(n, depth + 1);
    }
  };
  walk(undefined, 0);
  // a hand-authored cycle (a↔b) keys every member under a partner the
  // root walk never reaches — name the dropped subtree, don't drop it
  // silently
  const orphaned = nodes.filter(n => !rendered.has(n));
  if (orphaned.length > 0) {
    console.error(
      `spec tree: cyclic parent edge(s) — not rendered: ${orphaned.map(n => n.id).join(', ')}`
    );
  }
  let missing: TaskRow[] = [];
  try {
    const store = tasks(dir);
    missing = store.list({ status: 'in_progress' }).filter(r => specState(r, spec) === 'missing');
  } catch {
    // no task backend — tree alone still renders
  }
  for (const r of missing) {
    console.log(`  ${r.id}  MISSING  ${shortTitle(r.title)}`);
  }
  if (nodes.length === 0 && missing.length === 0) {
    console.log('spec tree: empty — `bro spec init` bootstraps the first spec');
  }
}

/** Object-or-empty for config merges — malformed sections (string where
 *  an object was expected) must not spread chars into the patch. */
function sectionObj(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? { ...(v as Record<string, unknown>) }
    : {};
}

/** Config merge — write the detected tool + sdd.mode without clobbering
 *  unrelated sections the repo already set. An absent connector clears
 *  a stale connectors.specs override — auto-detected native must not
 *  leave a prior pick in force. An explicit `--tool native` instead
 *  pins `connectors.specs: "native"`: absence now means auto-detect,
 *  and a `*.spec.md` tree would resolve `brose` over the user's choice. */
function writeConfig(dir: string, patch: { sddMode: string; connector?: string }): string {
  const path = join(dir, 'bro.config.json');
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    // absent or unreadable config — start fresh
  }
  cfg.sdd = { ...sectionObj(cfg.sdd), mode: patch.sddMode };
  const connectors = sectionObj(cfg.connectors);
  if (patch.connector === undefined) {
    delete connectors.specs;
  } else {
    connectors.specs = patch.connector;
  }
  if (Object.keys(connectors).length === 0) {
    delete cfg.connectors;
  } else {
    cfg.connectors = connectors;
  }
  // under the writers' lock, tmp+rename — the gate validates under the
  // same lock (bro-gyvfp), and a torn write would read as invalid policy
  withFileLock(`${path}.lock`, () => {
    const tmp = `${path}.tmp.${process.pid}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
      // carry the existing file's mode across the rename — a 0600 config
      // must not come back 0644 under the umask (same bro-kztfl rule the
      // otel writer follows)
      if (existsSync(path)) {
        chmodSync(tmp, statSync(path).mode & 0o777);
      }
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  });
  return path;
}

/** Project-layout detection for `spec init` — the order is the claim
 *  precedence the connectors use. */
function detectSpecTool(dir: string): string {
  // tool layouts live at the checkout root — a subdirectory invocation
  // must not miss them and mislabel the repo 'brose'/'native'
  const root = repoRoot(dir);
  if (existsSync(join(root, '.specify'))) {
    return 'speckit';
  }
  if (existsSync(join(root, 'openspec'))) {
    return 'openspec';
  }
  const specDir = specDirAbs(dir, loadConfig(dir).sdd.dir);
  if (specDir !== null && existsSync(specDir) && hasSpecDoc(specDir)) {
    return 'brose';
  }
  // a populated spec dir without *.spec.md is a legacy/native tree;
  // an absent dir resolves to native at runtime — the registry's
  // no-match fallback — so init names the same tool the facade picks
  return 'native';
}

const SPEC_TOOLS = ['native', 'brose', 'speckit', 'openspec', 'agent'];

function cmdInit(dir: string, tool: string | undefined): void {
  const detected = tool ?? detectSpecTool(dir);
  if (!SPEC_TOOLS.includes(detected)) {
    console.error(`error: unknown spec tool "${detected}" — one of ${SPEC_TOOLS.join(', ')}`);
    process.exit(2);
  }
  const reviewPath = join(dir, 'REVIEW.md');
  const reviewPlan = withFileLock(`${reviewPath}.lock`, () => installReviewSddBlock(reviewPath));
  const cfgPath = writeConfig(dir, {
    sddMode: 'remind',
    // auto-detected native leaves the key absent (auto agrees);
    // an explicit --tool always pins, native included
    connector: detected === 'native' && tool === undefined ? undefined : detected,
  });
  const specDir = loadConfig(dir).sdd.dir;
  if (
    detected === 'native' &&
    specDirAbs(dir, specDir) !== null &&
    !existsSync(join(dir, specDir))
  ) {
    try {
      const path = specs(dir).scaffold?.('project', { title: 'spec of specs' });
      if (path) {
        console.log(`spec: wrote ${path}`);
      }
    } catch {
      // scaffold failure is non-fatal — config still landed
    }
  }
  const note = detected === 'agent' ? ' (policy-only: link specs via spec:)' : '';
  const reviewNote = reviewPlan.changed ? `; managed SDD block written to ${reviewPath}` : '';
  console.log(`spec init: ${detected} — sdd.mode=remind written to ${cfgPath}${reviewNote}${note}`);
}

const VALUE_FLAGS = new Set([
  '--parent',
  '--namespace',
  '--tool',
  '--mapping',
  '--lifecycle',
  '--conformance',
  '--readiness',
]);

/** drift's own value flag — kept out of the shared set so a stray
 *  `--ref` on another subcommand stays an unknown flag, not a swallowed
 *  positional. */
const DRIFT_VALUE_FLAGS = new Set([...VALUE_FLAGS, '--ref', '--base', '--head']);

/** Per-subcommand option allowlist — a misspelled or misplaced option
 *  must fail loudly. Without it `--jso` runs a TSV audit the caller
 *  expected as JSON, and `--ref HEAD` on `new` leaks HEAD into
 *  positionals as the bead id. `=`-spellings pass for value flags. */
const KNOWN_FLAGS: Record<string, Set<string>> = {
  new: new Set(['--parent']),
  key: new Set(['--namespace', '--json']),
  check: new Set(['--all']),
  drift: new Set([...DRIFT_VALUE_FLAGS, '--all', '--json']),
  tree: new Set(),
  init: new Set(['--tool']),
  migrate: new Set(['--apply', '--mapping']),
  status: new Set(['--json']),
  show: new Set(['--json']),
  list: new Set(['--json', '--lifecycle', '--conformance', '--readiness', '--cited', '--uncited']),
  lint: new Set(['--base', '--head', '--json']),
};

/** Reject options the subcommand doesn't serve — unknown names, and
 *  `=` spellings on boolean flags (`--all=true` used to pass the
 *  allowlist yet miss the exact `includes('--all')` check — a silently
 *  ignored option, the same class the allowlist exists for). */
function assertSpecFlags(key: string, known: Set<string>, rest: string[]): void {
  for (const a of flagZone(rest)) {
    if (!a.startsWith('--')) {
      continue;
    }
    const name = a.split('=', 1)[0]!;
    if (!known.has(name)) {
      console.error(`error: unknown option "${a}" for spec ${key}`);
      process.exit(2);
    }
    if (a.includes('=') && !DRIFT_VALUE_FLAGS.has(name)) {
      console.error(`error: option "${name}" takes no value for spec ${key}`);
      process.exit(2);
    }
  }
}

export function runSpecCommand(argv: string[]): void {
  const dir = process.cwd();
  const [sub, ...rest] = argv;
  // help before config load — a malformed config's stderr warning must
  // never pollute a help request's clean stdout+0 contract
  if (sub === '--help' || sub === '-h' || hasHelpFlag(rest)) {
    usage(0);
  }
  const { mode } = loadConfig(dir).sdd;
  // own-key lookup — an inherited key like `toString` is not a
  // subcommand; bare `bro spec` dispatches to check
  const key = sub ?? 'check';
  const known = Object.hasOwn(KNOWN_FLAGS, key) ? KNOWN_FLAGS[key] : undefined;
  if (known === undefined) {
    usage();
  }
  assertSpecFlags(key, known, rest);
  const positional = positionals(rest, VALUE_FLAGS);
  dispatchSpecCommand(sub, dir, rest, positional, mode);
}

function dispatchSpecCommand(
  sub: string | undefined,
  dir: string,
  rest: string[],
  positional: string[],
  mode: string
): void {
  const command = sub ?? 'check';
  if (!isSpecCommandName(command)) usage();
  const handler = SPEC_COMMANDS.get(command);
  if (handler === undefined) usage();
  handler({ dir, rest, positional, mode });
}

type SpecDispatchContext = {
  dir: string;
  rest: string[];
  positional: string[];
  mode: string;
};

type SpecCommandHandler = (context: SpecDispatchContext) => void;

const SPEC_COMMAND_NAMES = [
  'key',
  'new',
  'status',
  'show',
  'list',
  'check',
  'drift',
  'lint',
  'tree',
  'init',
  'migrate',
] as const;
type SpecCommandName = (typeof SPEC_COMMAND_NAMES)[number];

function isSpecCommandName(value: string): value is SpecCommandName {
  return SPEC_COMMAND_NAMES.some(name => name === value);
}

const SPEC_COMMANDS = new Map<SpecCommandName, SpecCommandHandler>([
  [
    'key',
    ({ dir, rest, positional }) => {
      if (positional.length > 0) usage();
      cmdKey(dir, flag(rest, '--namespace'), rest.includes('--json'));
    },
  ],
  ['new', ({ dir, rest, positional }) => cmdNew(dir, positional[0], flag(rest, '--parent'))],
  [
    'status',
    ({ dir, rest }) => {
      const ids = positionals(rest, VALUE_FLAGS);
      if (ids.length > 1) usage();
      cmdSpecStatus(dir, ids[0], rest.includes('--json'));
    },
  ],
  [
    'show',
    ({ dir, rest }) => {
      const ids = positionals(rest, VALUE_FLAGS);
      if (ids.length !== 1) usage();
      cmdSpecStatus(dir, ids[0], rest.includes('--json'));
    },
  ],
  ['list', ({ dir, rest }) => cmdSpecList(dir, rest)],
  [
    'check',
    ({ dir, rest, positional, mode }) => {
      if (mode === 'off') {
        console.error('note: sdd.mode is off — enable it in bro.config.json to make this a policy');
      }
      cmdCheck(dir, positional, rest.includes('--all'));
    },
  ],
  [
    'drift',
    ({ dir, rest }) =>
      cmdDrift(dir, positionals(rest, DRIFT_VALUE_FLAGS), {
        all: rest.includes('--all'),
        json: rest.includes('--json'),
        ref: flag(rest, '--ref'),
      }),
  ],
  [
    'lint',
    ({ dir, rest }) =>
      cmdLint(dir, {
        base: flag(rest, '--base'),
        head: flag(rest, '--head'),
        json: rest.includes('--json'),
      }),
  ],
  ['tree', ({ dir }) => cmdTree(dir)],
  ['init', ({ dir, rest }) => cmdInit(dir, flag(rest, '--tool'))],
  [
    'migrate',
    ({ dir, rest }) => runSpecMigrate(dir, flag(rest, '--mapping'), rest.includes('--apply')),
  ],
]);
