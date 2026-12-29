/**
 * bro configuration — three merged layers, precedence local > project >
 * global (spec: specs/bro-9vmx.md):
 *
 *   global  $XDG_CONFIG_HOME/bro/config.{ts,json} (default ~/.config/bro/)
 *           — this user's cross-project operator config (providers,
 *           judge, fleet caps, agent spawn templates)
 *   project bro.config.{ts,json} — committed, identical-for-everyone
 *           policy (act, sdd, guard, debt, stack, connectors)
 *   local   bro.config.local.{ts,json} — gitignored project-private
 *           overrides (autoApprove, machine paths, personal caps)
 *
 * Each layer resolves cwd → main worktree root (linked worktrees
 * inherit), `.ts` beats `.json` inside one dir, first file found wins
 * the layer. Layers deep-merge onto DEFAULT_CONFIG: plain objects
 * merge per key, arrays/scalars replace. The .ts file loads synchronously via createRequire —
 * native type stripping handles it on Node ≥22.18. `export default {…}`
 * is the canonical form (works in ESM and CJS repos); `module.exports`
 * only works where the repo is CommonJS. No bro import is required, so
 * the config resolves under a global install too.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type Node as JsonNode,
  parse,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser';
import { type BrouterConfig, parseBrouter, SpawnFormulaConfigError } from './brouter.ts';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDir } from './git.ts';
import {
  cacheKey,
  type FileProbe,
  hookCacheDir,
  isJsonData,
  probesHold,
  readCacheFile,
  statProbe,
  writeCacheFile,
} from './hook-cache.ts';
import { isMode, MODES, type Mode } from './ledger.ts';
import { type FleetMatrix, fleetMatrix } from './matrix.ts';
import {
  API_WIRES,
  type FleetProfile,
  isEnvName,
  type ProviderEntry,
  parseProviderEntry,
} from './providers.ts';
import {
  type FleetLeaseTtls,
  type FleetRouter,
  type FleetWallTtls,
  fleetLeases,
  fleetRouter,
  fleetRouting,
  fleetWalls,
  ON_WALL,
  type RoutingTable,
} from './routing.ts';

export const STORE_BACKENDS = ['jsonl', 'beads', 'gitref'] as const;
export type StoreBackend = (typeof STORE_BACKENDS)[number];
export const PERSONALITIES = ['terse', 'mentor', 'sarcastic'] as const;
export type Personality = (typeof PERSONALITIES)[number];

/** A JSON Schema (draft-07 subset — `validateSchemaValue` in
 *  config-schema.ts honors exactly these keywords) describing a config
 *  section's ACCEPTED INPUT: every value the parser accepts validates,
 *  everything it would drop or fall back on is a diagnostic. Extra
 *  draft keywords are legal in the emitted document; the validator
 *  ignores them. */
export interface JsonSchema {
  type?: string | readonly string[];
  enum?: readonly unknown[];
  const?: unknown;
  required?: readonly string[];
  properties?: Record<string, JsonSchema>;
  patternProperties?: Record<string, JsonSchema>;
  propertyNames?: JsonSchema | boolean;
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema | readonly JsonSchema[];
  anyOf?: readonly JsonSchema[];
  oneOf?: readonly JsonSchema[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minProperties?: number;
  pattern?: string;
  title?: string;
  description?: string;
  $id?: string;
  $schema?: string;
  [k: string]: unknown;
}

/** A plugin-owned config section: raw JSON value in, normalized section
 *  out. `schema(undefined)` MUST return the section default — that's the
 *  fallback when the raw value is missing or the schema throws.
 *  `.jsonSchema` (spec: specs/bro-d9dmx.md) is the section's declared
 *  input shape — IDE/agent autocompletion plus the diagnostics doctor,
 *  `bro doctor --strict`, and the mutation gate read. */
export type ConfigSection<T> = ((raw: unknown) => T) & { jsonSchema?: JsonSchema };

/** Compact builders for the `.jsonSchema` literals — keep each schema
 *  a few lines next to its parser (spec: specs/bro-d9dmx.md). `obj`
 *  defaults to a CLOSED shape: a key the parser ignores is a typo the
 *  diagnostics should name, so only true maps (connectors, providers,
 *  agents.<backend>) stay open. */
export const js: {
  str: JsonSchema;
  strOrEmpty: JsonSchema;
  bool: JsonSchema;
  strList: JsonSchema;
  int: (minimum?: number) => JsonSchema;
  num: (minimum?: number) => JsonSchema;
  obj: (
    properties: Record<string, JsonSchema>,
    opts?: {
      additional?: boolean | JsonSchema;
      required?: readonly string[];
      anyOf?: readonly JsonSchema[];
    }
  ) => JsonSchema;
  map: (values: JsonSchema, opts?: { keys?: JsonSchema }) => JsonSchema;
  oneOf: (...variants: JsonSchema[]) => JsonSchema;
  anyOf: (...variants: JsonSchema[]) => JsonSchema;
} = {
  // \S: parsers trim and drop whitespace-only input — a "present"
  // value that normalizes to nothing must validate as the defect it is
  str: { type: 'string', minLength: 1, pattern: String.raw`\S` },
  // empty is meaningful where the parser discriminates presence:
  // selfCheck "" reads "the gate names nothing" (act state isSelf)
  strOrEmpty: { type: 'string', pattern: String.raw`^$|\S` },
  bool: { type: 'boolean' },
  strList: { type: 'array', items: { type: 'string', minLength: 1, pattern: String.raw`\S` } },
  int: (minimum = 0) => ({ type: 'integer', minimum }),
  num: minimum => (minimum === undefined ? { type: 'number' } : { type: 'number', minimum }),
  obj: (properties, opts) => ({
    type: 'object',
    properties,
    additionalProperties: opts?.additional ?? false,
    ...(opts?.required === undefined ? {} : { required: [...opts.required] }),
    ...(opts?.anyOf === undefined ? {} : { anyOf: opts.anyOf }),
  }),
  map: (values, opts) => ({
    type: 'object',
    additionalProperties: values,
    ...(opts?.keys === undefined ? {} : { propertyNames: opts.keys }),
  }),
  oneOf: (...variants) => ({ oneOf: variants }),
  anyOf: (...variants) => ({ anyOf: variants }),
};

export const debtSection: ConfigSection<{
  dir: string;
  sources: string[];
  stale_days: number;
  sourceConfig: Record<string, Record<string, unknown>>;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  // Per-source knob bags pass through verbatim — core stays
  // vendor-neutral; each collector validates its own fields (see the
  // sources note below). Only plain-object entries survive.
  const sourceConfig: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(obj.sourceConfig)) {
    for (const [name, bag] of Object.entries(obj.sourceConfig)) {
      if (name !== '__proto__' && isPlainObject(bag)) {
        // eslint-disable-next-line security/detect-object-injection -- source names iterate the operator-owned config object being normalized, with __proto__ explicitly excluded
        sourceConfig[name] = bag;
      }
    }
  }
  return {
    // dir feeds path.join — a non-string or empty value must fall back to
    // the default, not throw mid-command
    dir: typeof obj.dir === 'string' && obj.dir.trim() !== '' ? obj.dir : DEFAULT_CONFIG.debt.dir,
    // Which collectors `debt collect` runs. Source names are validated by
    // the debt plugin (core stays vendor-neutral) — unknown entries are
    // dropped there with a warning, not silently accepted.
    sources:
      Array.isArray(obj.sources) &&
      obj.sources.every(s => typeof s === 'string' && s.trim() !== '') &&
      obj.sources.length > 0
        ? obj.sources
        : DEFAULT_CONFIG.debt.sources,
    stale_days:
      typeof obj.stale_days === 'number' && Number.isFinite(obj.stale_days) && obj.stale_days > 0
        ? obj.stale_days
        : DEFAULT_CONFIG.debt.stale_days,
    sourceConfig,
  };
};

debtSection.jsonSchema = js.obj({
  dir: js.str,
  sources: { type: 'array', items: js.str, minItems: 1 },
  stale_days: { type: 'number', exclusiveMinimum: 0 },
  // per-source knob bags pass through verbatim — core stays vendor-neutral
  sourceConfig: js.map({ type: 'object' }),
});

export const syncSection: ConfigSection<{
  ref: string;
  remote: string;
  beads: boolean;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    // only non-blank strings may reach git arg construction — a null,
    // non-string, or empty sync.ref/sync.remote falls back to the default
    ...DEFAULT_CONFIG.sync,
    ...Object.fromEntries(
      Object.entries(obj).filter(([, v]) => typeof v === 'string' && v.trim() !== '')
    ),
    beads: typeof obj.beads === 'boolean' ? obj.beads : DEFAULT_CONFIG.sync.beads,
  };
};

// every non-empty-string key merges through — the passthrough is the
// contract, so unknown keys are legal iff string-valued
syncSection.jsonSchema = {
  type: 'object',
  properties: { ref: js.str, remote: js.str, beads: js.bool },
  additionalProperties: js.str,
};

export const sweepSection: ConfigSection<{
  olderThanDays: number;
  dir: string;
  flatten: boolean;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    // the gate threshold and `bd prune --older-than` read the same knob
    // so the two can never disagree (spec: specs/bro-pj2g.1.md) —
    // Math.ceil keeps the integer `bd` expects from a fractional config
    olderThanDays:
      typeof obj.olderThanDays === 'number' &&
      Number.isFinite(obj.olderThanDays) &&
      obj.olderThanDays > 0
        ? Math.ceil(obj.olderThanDays)
        : DEFAULT_CONFIG.sweep.olderThanDays,
    dir: typeof obj.dir === 'string' && obj.dir.trim() !== '' ? obj.dir : DEFAULT_CONFIG.sweep.dir,
    flatten: typeof obj.flatten === 'boolean' ? obj.flatten : DEFAULT_CONFIG.sweep.flatten,
  };
};

sweepSection.jsonSchema = js.obj({
  olderThanDays: { type: 'number', exclusiveMinimum: 0 },
  dir: js.str,
  flatten: js.bool,
});

/** `bro groom` — the repo reset ritual (spec: specs/bro-zml.spec.md).
 *  `checkout` names the branch the main checkout returns to: `false`
 *  skips the switch/pull leg, `"default"` resolves origin/HEAD at run
 *  time, a literal branch name pins it. `clean` is the residue leg:
 *  `"local"` retires merged worktrees + local branches, `"all"` adds
 *  merged remote branches on origin, `false` cleans nothing. `sweep`
 *  chains the bead outflow (`bro sweep run`) after the git legs. */
export const groomSection: ConfigSection<{
  checkout: false | string;
  clean: 'local' | 'all' | false;
  sweep: boolean;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    checkout:
      typeof obj.checkout === 'string' && obj.checkout.trim() !== ''
        ? obj.checkout
        : typeof obj.checkout === 'boolean' && obj.checkout === false
          ? false
          : DEFAULT_CONFIG.groom.checkout,
    clean:
      obj.clean === 'local' || obj.clean === 'all' || obj.clean === false
        ? obj.clean
        : DEFAULT_CONFIG.groom.clean,
    sweep: typeof obj.sweep === 'boolean' ? obj.sweep : DEFAULT_CONFIG.groom.sweep,
  };
};

groomSection.jsonSchema = js.obj({
  checkout: js.oneOf(js.str, { type: 'boolean', const: false }),
  clean: js.oneOf({ type: 'string', enum: ['local', 'all'] }, { type: 'boolean', const: false }),
  sweep: js.bool,
});

/** `bro update` — self-update: the source checkout's fresh build becomes
 *  the pinned global install, then every installed/stale host client
 *  refreshes its bro plugin/adapter (spec: specs/bro-update.spec.md).
 *  `repo` is the source checkout the fresh build comes from — unset
 *  falls back to the sibling `bro-stable` of the current repo's parent
 *  (the rig layout: dev and stable checkouts side by side). */
export const updateSection: ConfigSection<{
  repo: string;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    repo:
      typeof obj.repo === 'string' && obj.repo.trim() !== ''
        ? obj.repo
        : DEFAULT_CONFIG.update.repo,
  };
};

updateSection.jsonSchema = js.obj({
  repo: js.str,
});

/** A conditional ignoreChecks entry — `name` keeps the bare-string
 *  substring match; the two knobs say when a *failing* check has earned
 *  the quiet ignore: `consecutiveFailures` failing head shas in a row
 *  AND thread activity by the check's bot inside `threadWindowDays`. A
 *  failing check without that evidence is an alert, not a pass. */
export interface IgnoreCheckRule {
  name: string;
  consecutiveFailures: number;
  threadWindowDays: number;
}

export type IgnoreCheckEntry = string | IgnoreCheckRule;

export const DEFAULT_IGNORE_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_IGNORE_THREAD_WINDOW_DAYS = 7;

function normalizeIgnoreEntry(v: unknown): IgnoreCheckRule | null {
  const posInt = (x: unknown, dflt: number, min: number): number =>
    typeof x === 'number' && Number.isInteger(x) && x >= min ? x : dflt;
  if (typeof v === 'string') {
    // a bare substring is a rule with default thresholds — the
    // silent-reviewer detection applies without a config migration
    return v.trim() === ''
      ? null
      : {
          name: v,
          consecutiveFailures: DEFAULT_IGNORE_CONSECUTIVE_FAILURES,
          threadWindowDays: DEFAULT_IGNORE_THREAD_WINDOW_DAYS,
        };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return null;
  }
  const o = v as { name?: unknown; consecutiveFailures?: unknown; threadWindowDays?: unknown };
  if (typeof o.name !== 'string' || o.name.trim() === '') {
    return null;
  }
  return {
    name: o.name,
    consecutiveFailures: posInt(o.consecutiveFailures, DEFAULT_IGNORE_CONSECUTIVE_FAILURES, 1),
    threadWindowDays: posInt(o.threadWindowDays, DEFAULT_IGNORE_THREAD_WINDOW_DAYS, 1),
  };
}

/** Optional text — a trimmed non-empty string, or ''. */
function textOr(v: unknown): string {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : '';
}

/** Optional counter — a non-negative integer, or the fallback. */
function countOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : fallback;
}

/** The merge-queue section — both fields are optional text. */
function parseMergeQueue(raw: unknown): { label?: string; comment?: string } {
  const queue = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    label?: unknown;
    comment?: unknown;
  };
  const out: { label?: string; comment?: string } = {};
  const label = textOr(queue.label);
  if (label !== '') {
    out.label = label;
  }
  const comment = textOr(queue.comment);
  if (comment !== '') {
    out.comment = comment;
  }
  return out;
}

/** The trusted-reviewer allowlist — absent/empty means any human
 *  account's current-head approval counts. A CONFIGURED list that yields
 *  zero usable logins is the opposite intent — 'trust nobody', not 'trust
 *  anybody': one entry no host login can ever equal keeps the allowlist
 *  non-empty and the gate fails closed (PR #636 review). */
function parseApprovers(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const valid = raw.map(v => (typeof v === 'string' ? v.trim() : '')).filter(v => v !== '');
  return raw.length > 0 && valid.length === 0 ? ['!'] : valid;
}

export const NOTE_REVIEWER_MODES = ['advisory', 'gate'] as const;
export type NoteReviewerMode = (typeof NOTE_REVIEWER_MODES)[number];

/** One watched top-level-note reviewer. `blockPattern` is regex source
 *  matched against the latest head-scoped note body; act owns compiling
 *  it so an invalid pattern can surface as a gate defect instead of a
 *  config-load crash. */
export interface NoteReviewerConfig {
  author: string;
  mode: NoteReviewerMode;
  blockPattern?: string;
}

function isNoteReviewerObject(
  raw: unknown
): raw is { author?: unknown; mode?: unknown; blockPattern?: unknown } {
  if (typeof raw !== 'object') return false;
  if (raw === null) return false;
  return !Array.isArray(raw);
}

function nonEmptyString(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  return raw.trim() !== '';
}

function noteReviewerMode(raw: unknown, index: number): NoteReviewerMode {
  if ((NOTE_REVIEWER_MODES as readonly unknown[]).includes(raw)) {
    return raw as NoteReviewerMode;
  }
  if (raw !== undefined) {
    console.error(
      `bro.config: act.noteReviewers[${index}].mode must be advisory or gate — using advisory`
    );
  }
  return 'advisory';
}

function parseNoteReviewer(raw: unknown, index: number): NoteReviewerConfig | null {
  if (!isNoteReviewerObject(raw)) {
    console.error(`bro.config: act.noteReviewers[${index}] must be an object — dropped`);
    return null;
  }
  if (!nonEmptyString(raw.author)) {
    console.error(`bro.config: act.noteReviewers[${index}].author is required — dropped`);
    return null;
  }
  const out: NoteReviewerConfig = {
    author: raw.author.trim(),
    mode: noteReviewerMode(raw.mode, index),
  };
  if (raw.blockPattern !== undefined) {
    // Omission is valid advisory configuration; a present but empty,
    // whitespace-only, or non-string pattern is not. Preserve it as the
    // empty source so act reports the invalid gate loudly instead of
    // mistaking the row for an unconfigured advisory watcher.
    out.blockPattern = nonEmptyString(raw.blockPattern) ? raw.blockPattern : '';
  }
  return out;
}

function parseNoteReviewers(raw: unknown): NoteReviewerConfig[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: NoteReviewerConfig[] = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = parseNoteReviewer(entry, index);
    if (parsed !== null) {
      out.push(parsed);
    }
  }
  return out;
}

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .map(v => v.trim());
}

export const actSection: ConfigSection<{
  ignoreChecks: IgnoreCheckRule[];
  /** The check that IS the gate — the gate never counts itself. A
   *  project that publishes the gate as a required check (the workflow
   *  `.github/workflows/act-gate.yml`) would otherwise wait for its own
   *  pending check forever: the gate could never go green, and the
   *  required context could never report success. */
  selfCheck: string;
  maxRounds: number;
  docsPaths: string[];
  docsMaxRounds: number;
  /** Minutes a green gate must hold continuously before the wait
   *  settles it — review bots re-armed by a push or a ready-mark
   *  register late or not at all (Devin Review posts findings as
   *  comments, never a check-run), so instant green proves nothing
   *  about reviewers still writing. 0 settles immediately. */
  reviewSettleMinutes: number;
  requireApproval: boolean;
  approvers: string[];
  /** Additional regex sources marking bot/service accounts in note
   *  evidence — extends, never replaces, host metadata and built-in
   *  bot-name rules. */
  botPatterns: string[];
  /** Top-level-note authors act watches. Advisory rows always surface;
   *  a valid blockPattern makes the latest head-scoped note gate evidence. */
  noteReviewers: NoteReviewerConfig[];
  mergeQueue: { label?: string; comment?: string };
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    ignoreChecks?: unknown;
    selfCheck?: unknown;
    maxRounds?: unknown;
    docsPaths?: unknown;
    docsMaxRounds?: unknown;
    reviewSettleMinutes?: unknown;
    requireApproval?: unknown;
    approvers?: unknown;
    botPatterns?: unknown;
    noteReviewers?: unknown;
    mergeQueue?: unknown;
  };
  return {
    // only name substrings (bare or rule objects) may reach the check
    // filter — anything else falls back to the default
    ignoreChecks: Array.isArray(obj.ignoreChecks)
      ? obj.ignoreChecks.map(normalizeIgnoreEntry).filter((r): r is IgnoreCheckRule => r !== null)
      : [],
    // the gate's own context — an empty string means "no self check"
    selfCheck: textOr(obj.selfCheck),
    maxRounds: countOr(obj.maxRounds, DEFAULT_CONFIG.act.maxRounds),
    docsPaths: Array.isArray(obj.docsPaths)
      ? obj.docsPaths.filter(
          // an empty pattern would match EVERY path
          (v): v is string => typeof v === 'string' && v.trim() !== ''
        )
      : [...DEFAULT_CONFIG.act.docsPaths],
    docsMaxRounds: countOr(obj.docsMaxRounds, DEFAULT_CONFIG.act.docsMaxRounds),
    reviewSettleMinutes: countOr(obj.reviewSettleMinutes, DEFAULT_CONFIG.act.reviewSettleMinutes),
    // opt-in human-signoff gate — off by default, auto-merge stays
    // bot-only until a rig asks for the APPROVED verdict (bro-3vy93)
    requireApproval: obj.requireApproval === true,
    approvers: parseApprovers(obj.approvers),
    botPatterns: parseStringList(obj.botPatterns),
    noteReviewers: parseNoteReviewers(obj.noteReviewers),
    mergeQueue: parseMergeQueue(obj.mergeQueue),
  };
};

actSection.jsonSchema = js.obj({
  ignoreChecks: {
    type: 'array',
    items: {
      anyOf: [
        js.str,
        js.obj(
          {
            name: js.str,
            consecutiveFailures: js.int(1),
            threadWindowDays: js.int(1),
          },
          { required: ['name'] }
        ),
      ],
    },
  },
  selfCheck: js.strOrEmpty,
  maxRounds: js.int(),
  docsPaths: js.strList,
  docsMaxRounds: js.int(),
  reviewSettleMinutes: js.int(),
  requireApproval: js.bool,
  approvers: js.strList,
  botPatterns: js.strList,
  noteReviewers: {
    type: 'array',
    items: js.obj(
      {
        author: js.str,
        mode: { enum: NOTE_REVIEWER_MODES },
        blockPattern: js.str,
      },
      { required: ['author'] }
    ),
  },
  mergeQueue: js.obj({ label: js.str, comment: js.str }),
});

/** bro.config.json `providers` section — the typed provider registry
 *  (spec: specs/bro-ribc.1.md). A name → entry map, kind-validated via
 *  PROVIDER_REGISTRY with apiKeyEnv checked by isEnvName: unknown types
 *  and entries missing required fields are dropped with a warning. The
 *  absent/empty section is valid — consumers fall back to their
 *  pre-registry behavior, never to a vendor the user didn't name. */
export const providersSection: ConfigSection<Record<string, ProviderEntry>> = raw => {
  const out: Record<string, ProviderEntry> = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return out;
  }
  for (const [name, v] of Object.entries(raw)) {
    const trimmed = name.trim();
    if (trimmed === '') {
      continue;
    }
    // '__proto__' is a setter on Object.prototype, not an own-property
    // write — a provider named that would mutate the map instead of
    // naming an entry (the mesh section refuses it the same way)
    if (trimmed === '__proto__') {
      console.error('bro.config: providers.__proto__ is a reserved key — entry dropped');
      continue;
    }
    const entry = parseProviderEntry(trimmed, v);
    if (entry !== null) {
      // eslint-disable-next-line security/detect-object-injection -- provider names iterate the operator-owned config map after trimming, not outside data
      out[trimmed] = entry;
    }
  }
  return out;
};

const providerApiSchema = js.obj(
  {
    type: { const: 'api' },
    baseUrl: js.str,
    model: js.str,
    apiKeyEnv: { type: 'string', pattern: '^[A-Z_][A-Z0-9_]*$' },
    apiKeyCommand: js.str,
    account: js.str,
    capabilities: js.strList,
    // model → wire: a wire name, {wire}, or null (wire inferred).
    // minProperties: an empty map parses to a dropped provider —
    // "models": {} must not read as valid config
    models: {
      type: 'object',
      minProperties: 1,
      additionalProperties: {
        anyOf: [{ enum: API_WIRES }, { type: 'null' }, js.obj({ wire: { enum: API_WIRES } })],
      },
    },
  },
  { required: ['type', 'baseUrl', 'models'] }
);

/** Opt-in ACP worker MCP servers (spec bro-l8c4f.14) — stdio
 *  descriptors only; HTTP/SSE/ACP transports are admitted solely when
 *  the session negotiates the capability, which the headless worker
 *  does not wire. `name`/`command`/`args` are wire-required; `env`
 *  defaults to `[]` in the parser. Values ride a 0600 artifact — never
 *  argv or diagnostics. */
const mcpStdioSchema = js.obj(
  {
    type: { enum: ['stdio'] },
    name: js.str,
    command: js.str,
    args: { type: 'array', items: { type: 'string' } },
    env: {
      type: 'array',
      items: js.obj({ name: js.str, value: { type: 'string' } }, { required: ['name', 'value'] }),
    },
    _meta: { type: 'object' },
  },
  { required: ['name', 'command', 'args'] }
);

const providerAcpSchema = js.obj(
  {
    type: { const: 'acp' },
    command: js.str,
    profile: js.str,
    model: js.str,
    apiKeyEnv: { type: 'string', pattern: '^[A-Z_][A-Z0-9_]*$' },
    sessionRm: js.str,
    account: js.str,
    capabilities: js.strList,
    autoApprove: js.bool,
    wallPause: js.bool,
    mcpServers: { type: 'array', items: mcpStdioSchema },
  },
  { required: ['type', 'command'] }
);

const providerCliSchema = js.obj(
  {
    type: { const: 'cli' },
    command: js.str,
    model: js.str,
    // a model-catalog command, not a map — one id per line on stdout
    models: js.str,
    account: js.str,
    capabilities: js.strList,
    wallPause: js.bool,
  },
  { required: ['type', 'command'] }
);

providersSection.jsonSchema = {
  type: 'object',
  // '__proto__' is a reserved key — the loader drops it, so the schema
  // must not accept it either (a config that passes the diagnostics
  // must survive the load)
  patternProperties: {
    '^(?!__proto__$)': js.oneOf(providerApiSchema, providerAcpSchema, providerCliSchema),
  },
  additionalProperties: false,
};

/** bro.config.json `brouter` section — the model-centric routing
 *  registry (spec: specs/bro-n1p0s.md): `models` maps a canonical
 *  model id to its route — a provider name, {provider, model?}, or an
 *  ordered list of those (preference order; the first route is the
 *  primary pick). Absent/empty = model routing off; a route naming an
 *  unconfigured provider is a use-time config error naming the key. */
export const brouterSection: ConfigSection<BrouterConfig> = raw => parseBrouter(raw);

const brouterRouteSchema = js.oneOf(
  js.str,
  js.obj({ provider: js.str, model: js.str }, { required: ['provider'] })
);

brouterSection.jsonSchema = js.obj({
  models: js.map(
    js.oneOf(brouterRouteSchema, { type: 'array', items: brouterRouteSchema, minItems: 1 }),
    { keys: js.str }
  ),
  routes: js.str,
  // the routing formula — the md file whose frontmatter is the machine
  // contract (typed questions, hard filters, score weights) and whose
  // body is the prose the decision model reads
  formula: js.str,
  // the decision model — the judge that picks the route. The same shape
  // the fleet's router keeps (provider + mode: whether an answer is
  // TRUSTED) plus the cascade knobs (bro-0ykhg.2): invoke says whether
  // the judge is ASKED, escalate names the T3 provider, recall tunes T1.
  router: js.obj(
    {
      provider: js.str,
      mode: { enum: ['shadow', 'enforce', 'off'] },
      invoke: { enum: ['always', 'ambiguous', 'never'] },
      escalate: js.str,
      recall: js.obj({
        // the same bounds parseBrouter enforces — the schema says them
        // up front instead of silently dropping out-of-range values
        // (bro-0ykhg.2 review)
        k: js.int(1),
        minAgreement: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
        minRows: js.int(1),
      }),
      // the opt-in decision cache (bro-0ykhg.3) — 'off' is the default;
      // cacheTtlHours bounds an entry's answer window (default 24)
      cache: { enum: ['off', 'exact', 'recall'] },
      cacheTtlHours: { type: 'number', exclusiveMinimum: 0 },
    },
    { required: ['provider', 'mode'] }
  ),
  // the spawn decider (design brouter-spawn-router) — mode defaults to
  // off; the formula names the questions/lanes, the budget the hard
  // filter's source, the provider the systemone lane
  spawn: js.obj({
    mode: { enum: ['off', 'shadow', 'enforce'] },
    formula: js.str,
    provider: js.str,
    budget: js.obj(
      {
        source: { enum: ['gateway', 'ledger'] },
        path: js.str,
        capUsd: { type: 'number', minimum: 0 },
        providerCapsUsd: js.map({ type: 'number', minimum: 0 }),
      },
      { required: ['source'] }
    ),
  }),
  // the outcome namespace for standalone callers + the task-text
  // retention window (spec bro-0ykhg.4)
  contextId: js.str,
  taskTextRetentionDays: { type: 'integer', minimum: 0 },
});

/** bro.config.json `connectors` section — facade → connector precedence,
 *  e.g. { "reviews": "gitlab", "tasks": "jira" }. Only string→string
 *  entries survive; anything else is dropped. */
export const connectorsSection: ConfigSection<Record<string, string>> = raw => {
  const out: Record<string, string> = {};
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (k.trim() !== '' && typeof v === 'string' && v.trim() !== '') {
        out[k.trim()] = v.trim();
      }
    }
  }
  return out;
};

connectorsSection.jsonSchema = js.map(js.str);

export interface HookConnectorConfig {
  event: string;
  command: string;
  timeoutMs: number;
  failOpen: boolean;
}

export const hooksSection: ConfigSection<{ connectors: HookConnectorConfig[] }> = raw => {
  const obj = isPlainObject(raw) ? raw : {};
  const connectors = Array.isArray(obj.connectors)
    ? obj.connectors.flatMap(item => {
        if (
          !isPlainObject(item) ||
          typeof item.event !== 'string' ||
          typeof item.command !== 'string'
        ) {
          return [];
        }
        const event = item.event.trim();
        const command = item.command.trim();
        if (event === '' || command === '') return [];
        const timeoutMs =
          typeof item.timeoutMs === 'number' &&
          Number.isInteger(item.timeoutMs) &&
          Number.isFinite(item.timeoutMs) &&
          item.timeoutMs > 0
            ? item.timeoutMs
            : 10_000;
        return [
          {
            event,
            command,
            timeoutMs,
            failOpen: item.failOpen === true,
          },
        ];
      })
    : [];
  return { connectors };
};

hooksSection.jsonSchema = js.obj({
  connectors: {
    type: 'array',
    items: js.obj(
      {
        event: js.str,
        command: js.str,
        timeoutMs: { type: 'number', exclusiveMinimum: 0 },
        failOpen: js.bool,
      },
      { required: ['event', 'command'] }
    ),
  },
});

/** Default global-beads store — XDG data dir, not a repo path. */
export const DEFAULT_GLOBAL_BEADS_DIR = join(homedir(), '.local', 'share', 'bro', 'beads');

/** bro.config.json `beads` section — `beads.global` is the global store
 *  dir. BRO_GLOBAL_BEADS wins over the file: a per-machine path should
 *  not need a committed edit. `~` expands against the home dir. */
export const beadsSection: ConfigSection<{ global: string }> = raw => {
  const fromConfig =
    typeof raw === 'object' && raw !== null ? (raw as { global?: unknown }).global : undefined;
  const env = process.env.BRO_GLOBAL_BEADS;
  const v =
    (typeof env === 'string' && env.trim() !== '' ? env : undefined) ??
    (typeof fromConfig === 'string' && fromConfig.trim() !== '' ? fromConfig : undefined);
  if (v === undefined) {
    return { global: DEFAULT_GLOBAL_BEADS_DIR };
  }
  const p = v.trim();
  let dir = p;
  if (p === '~') {
    dir = homedir();
  } else if (p.startsWith('~/')) {
    dir = join(homedir(), p.slice(2));
  }
  return { global: dir };
};

beadsSection.jsonSchema = js.obj({ global: js.str });

export const SINK_TYPES = ['slack', 'telegram', 'webhook'] as const;
export type SinkType = (typeof SINK_TYPES)[number];

/** One outbound notify sink (spec: specs/bro-huy5o.8.md) — a webhook
 *  endpoint events matching `events` are POSTed to. Secrets are never
 *  literal: `urlEnv`/`tokenEnv`/`chatIdEnv` NAME the env var holding
 *  the value — the value itself never enters config, argv, or logs.
 *  `url`/`chatId` literals exist for non-secret endpoints. */
export interface SinkDef {
  /** Label for `bro sinks` output and dedup identity — defaults to the
   *  type when absent. */
  name?: string;
  type: SinkType;
  /** slack/webhook: literal endpoint for non-secret hooks. `urlEnv` wins. */
  url?: string;
  /** slack/webhook: env var holding the endpoint URL. */
  urlEnv?: string;
  /** telegram: env var holding the bot token. */
  tokenEnv?: string;
  /** telegram: literal chat id. */
  chatId?: string;
  /** telegram: env var holding the chat id. `chatId` wins. */
  chatIdEnv?: string;
  /** telegram: bot-API host override (default https://api.telegram.org). */
  apiBase?: string;
  /** Routing patterns — `topic` or `topic:kind`, `*` and trailing-`*`
   *  globs. Omitted/empty = every event (the EventFilter no-narrowing
   *  rule). */
  events?: string[];
  /** Per-request timeout, default 5000. */
  timeoutMs?: number;
  /** Identical-event resend floor, default 4h — `0` sends every time. */
  minIntervalMs?: number;
}

const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const SINK_STR_KEYS = [
  'name',
  'url',
  'urlEnv',
  'tokenEnv',
  'chatId',
  'chatIdEnv',
  'apiBase',
] as const;
const SINK_NUM_KEYS = ['timeoutMs', 'minIntervalMs'] as const;

/** `events` routes → the trimmed list, 'drop' when a restrictive intent
 *  can't be honored as written, undefined when the field was absent.
 *  `events: []` stays legal — an explicitly empty list is the
 *  no-narrowing rule. */
function parseSinkRoutes(raw: unknown): string[] | 'drop' | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (Array.isArray(raw) && raw.length === 0) {
    return [];
  }
  const routes = Array.isArray(raw) ? raw.filter(nonEmptyStr).map(e => e.trim()) : [];
  return routes.length === 0 ? 'drop' : routes;
}

/** Structurally dead = no endpoint could ever resolve. An unset env
 *  VAR is a delivery-time state, not a parse failure. */
function sinkEndpointMissing(sink: SinkDef): boolean {
  if (sink.type === 'telegram') {
    return (
      sink.tokenEnv === undefined || (sink.chatId === undefined && sink.chatIdEnv === undefined)
    );
  }
  return sink.url === undefined && sink.urlEnv === undefined;
}

/** One raw sinks entry → a SinkDef, or null when the entry is
 *  structurally dead (bad type, or no endpoint could ever resolve).
 *  An unset env VAR is a delivery-time state, not a parse failure —
 *  `bro sinks list` reports it, the entry survives. */
function parseSinkDef(raw: unknown, i: number): SinkDef | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error(`bro.config: notify.sinks[${i}] must be an object — dropped`);
    return null;
  }
  const o = raw as Record<string, unknown>;
  if (!nonEmptyStr(o.type) || !(SINK_TYPES as readonly string[]).includes(o.type)) {
    console.error(
      `bro.config: notify.sinks[${i}].type must be one of ${SINK_TYPES.join('|')} — dropped`
    );
    return null;
  }
  const routes = parseSinkRoutes(o.events);
  // A supplied `events` says "restrict me" — when nothing in it parses
  // (non-array, or every entry unusable) honoring the field as written
  // is impossible, and omitting it would silently widen the sink to
  // every event. Fail closed: drop the sink, say why.
  if (routes === 'drop') {
    console.error(
      `bro.config: notify.sinks[${i}].events has no usable route — dropped (a restrictive intent must not widen to all events)`
    );
    return null;
  }
  const sink: SinkDef = { type: o.type as SinkType };
  for (const k of SINK_STR_KEYS) {
    // eslint-disable-next-line security/detect-object-injection -- keys iterate the fixed SINK_STR_KEYS allowlist
    const v = o[k];
    if (nonEmptyStr(v)) {
      // eslint-disable-next-line security/detect-object-injection -- keys iterate the fixed SINK_STR_KEYS allowlist onto the sink being built
      sink[k] = v.trim();
    }
  }
  for (const k of SINK_NUM_KEYS) {
    // eslint-disable-next-line security/detect-object-injection -- keys iterate the fixed SINK_NUM_KEYS allowlist
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      // eslint-disable-next-line security/detect-object-injection -- keys iterate the fixed SINK_NUM_KEYS allowlist onto the sink being built
      sink[k] = v;
    }
  }
  if (routes !== undefined && routes.length > 0) {
    sink.events = routes;
  }
  if (sinkEndpointMissing(sink)) {
    console.error(
      `bro.config: notify.sinks[${i}] (${sink.type}) has no endpoint it could ever resolve — dropped`
    );
    return null;
  }
  return sink;
}

/** `notify` config section — outbound event sinks (spec:
 *  specs/bro-huy5o.8.md). Operator-class: endpoints and chat ids are
 *  per-machine, so it belongs in the global or local layer. */
export const notifySection: ConfigSection<{ sinks: SinkDef[] }> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as { sinks?: unknown };
  if (!Array.isArray(obj.sinks)) {
    return { sinks: [] };
  }
  const sinks: SinkDef[] = [];
  for (const [i, entry] of obj.sinks.entries()) {
    const s = parseSinkDef(entry, i);
    if (s !== null) {
      sinks.push(s);
    }
  }
  return { sinks };
};

// per-type endpoint requirements mirror sinkEndpointMissing — a sink
// the parser drops must not validate: telegram needs tokenEnv plus a
// chat id source; url-typed sinks need a url source
const sinkFields = {
  name: js.str,
  url: js.str,
  urlEnv: js.str,
  tokenEnv: js.str,
  chatId: js.str,
  chatIdEnv: js.str,
  apiBase: js.str,
  // an explicitly empty list is the no-narrowing rule — no minItems
  events: { type: 'array', items: js.str },
  timeoutMs: js.num(0),
  minIntervalMs: js.num(0),
} satisfies Record<string, JsonSchema>;

notifySection.jsonSchema = js.obj({
  sinks: {
    type: 'array',
    items: js.oneOf(
      {
        ...js.obj(
          { ...sinkFields, type: { const: 'telegram' } },
          { required: ['type', 'tokenEnv'] }
        ),
        anyOf: [{ required: ['chatId'] }, { required: ['chatIdEnv'] }],
      },
      {
        ...js.obj({ ...sinkFields, type: { const: 'slack' } }, { required: ['type'] }),
        anyOf: [{ required: ['url'] }, { required: ['urlEnv'] }],
      },
      {
        ...js.obj({ ...sinkFields, type: { const: 'webhook' } }, { required: ['type'] }),
        anyOf: [{ required: ['url'] }, { required: ['urlEnv'] }],
      }
    ),
  },
});

/** bro.config.json `stack` section — how `bro work enter` picks the base
 *  for a new worktree when a session already produced a PR branch.
 *  'manual' (default): stack only on explicit --stack/--base.
 *  'auto': base on the current worktree's branch whenever it isn't the
 *  main checkout's branch — second+ PR in a session lands on the stack
 *  head; gh-stack then drives submit/sync/merge bottom-up. */
export const stackSection: ConfigSection<{ mode: 'auto' | 'manual' }> = raw => {
  const m = typeof raw === 'object' && raw !== null ? (raw as { mode?: unknown }).mode : undefined;
  if (m !== undefined && m !== 'auto' && m !== 'manual') {
    console.error(`bro.config: stack.mode must be "auto" or "manual" — got ${JSON.stringify(m)}`);
    return { mode: 'manual' };
  }
  return { mode: m ?? 'manual' };
};

stackSection.jsonSchema = js.obj({ mode: { enum: ['auto', 'manual'] } });

export const SDD_MODES = ['off', 'remind', 'gate'] as const;
export type SddMode = (typeof SDD_MODES)[number];

/** bro.config.json `sdd` section — spec-driven development policy.
 *  off (default): nothing emitted. remind: session-start/prompt context
 *  names claimed beads without a spec. gate: the stop gate also blocks
 *  once while an own claim lacks a spec. `dir` is where
 *  `specs/<id>.spec.md` lives; a `spec:` link in the bead description
 *  counts too. */
export const sddSection: ConfigSection<{ mode: SddMode; dir: string; lint: boolean }> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    mode?: unknown;
    dir?: unknown;
    lint?: unknown;
  };
  if (obj.mode !== undefined && !(SDD_MODES as readonly unknown[]).includes(obj.mode)) {
    console.error(
      `bro.config: sdd.mode must be one of ${SDD_MODES.map(m => `"${m}"`).join('|')} — got ${JSON.stringify(obj.mode)}`
    );
  }
  const mode = (
    obj.mode !== undefined && (SDD_MODES as readonly unknown[]).includes(obj.mode)
      ? obj.mode
      : DEFAULT_CONFIG.sdd.mode
  ) as SddMode;
  return {
    mode,
    dir:
      typeof obj.dir === 'string' && obj.dir.trim() !== ''
        ? obj.dir.trim()
        : DEFAULT_CONFIG.sdd.dir,
    lint: obj.lint === true,
  };
};

sddSection.jsonSchema = js.obj({ mode: { enum: SDD_MODES }, dir: js.str, lint: js.bool });

/** bro.config.json `modes` section — the project-wide session-mode
 *  default (specs/bro-izpyk.2.md). `default` names the mode a session
 *  resolves when it has NO mode file; absent means `observe` and —
 *  critically — nothing is materialized, so a project that never opts
 *  in pays zero per-hook cost. Per-session `bro mode <name>` files
 *  always win over this default. */
export const modesSection: ConfigSection<{ default?: Mode }> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as { default?: unknown };
  if (obj.default !== undefined && !isMode(obj.default)) {
    console.error(
      `bro.config: modes.default must be one of ${MODES.map(m => `"${m}"`).join('|')} — got ${JSON.stringify(obj.default)}`
    );
  }
  return isMode(obj.default) ? { default: obj.default } : {};
};

modesSection.jsonSchema = js.obj({ default: { enum: MODES } });

/** The claims-plane conflict policies (specs/bro-izpyk.8.md): how a
 *  session-mode-active tool call answers a standing claim conflict on a
 *  resource it touches. `warn` is the spec default — the conflict lands
 *  as additionalContext and the call runs; `block` is the project
 *  opt-in ("blocks only when the project config opts in"); `off` skips
 *  the claims read entirely. */
export const CLAIM_CONFLICT_POLICIES = ['warn', 'block', 'off'] as const;
export type ClaimConflictPolicy = (typeof CLAIM_CONFLICT_POLICIES)[number];

export function isClaimConflictPolicy(v: unknown): v is ClaimConflictPolicy {
  return typeof v === 'string' && (CLAIM_CONFLICT_POLICIES as readonly string[]).includes(v);
}

/** bro.config.json `claims` section — the claims plane's project policy.
 *  `conflicts` picks the pre-tool verdict severity; absent means `warn`
 *  (the spec default — a project that never configures it still gets the
 *  conflict context, never a veto it did not ask for). */
export const claimsSection: ConfigSection<{ conflicts: ClaimConflictPolicy }> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as { conflicts?: unknown };
  if (obj.conflicts !== undefined && !isClaimConflictPolicy(obj.conflicts)) {
    console.error(
      `bro.config: claims.conflicts must be one of ${CLAIM_CONFLICT_POLICIES.map(m => `"${m}"`).join('|')} — got ${JSON.stringify(obj.conflicts)}`
    );
  }
  return { conflicts: isClaimConflictPolicy(obj.conflicts) ? obj.conflicts : 'warn' };
};

claimsSection.jsonSchema = js.obj({ conflicts: { enum: [...CLAIM_CONFLICT_POLICIES] } });

/** The exposed providers — the ROUTES the gateway answers to. Two
 *  spellings: an array of entry names (route ≡ entry, today's form) or a
 *  map of route → entry name (the public name is chosen; the entry keeps
 *  its own). */
export type ServeProviders = string[] | Record<string, string>;

/** The exposed provider names — a list of non-blank strings, else
 *  undefined (the section carries no list). A value that is not a
 *  list, or an entry that is not a name, is a diagnostic — the lane
 *  it names would silently disappear otherwise. */
function providerNames(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    console.error(
      'bro.config: serve.providers must be an array of provider names — section dropped'
    );
    return undefined;
  }
  const names: string[] = [];
  for (const n of raw) {
    if (typeof n !== 'string' || n.trim() === '') {
      console.error(
        'bro.config: serve.providers entries must be non-empty strings — entry dropped'
      );
      continue;
    }
    names.push(n.trim());
  }
  return names;
}

/** An object key that JavaScript orders FIRST — the integer indexes.
 *  A route named like one cannot keep its declared position: the JSON
 *  object's own iteration puts it ahead of its siblings, so "the first
 *  declared route" would name a different lane than the operator
 *  wrote. */
export function isIntegerIndexKey(name: string): boolean {
  const n = Number(name);
  return Number.isInteger(n) && n >= 0 && n < 4_294_967_295 && String(n) === name;
}

/** One declared route — its name and the entry it reaches. A malformed
 *  one is a diagnostic, not a silent drop: a lane that vanished leaves
 *  the operator with a gateway that answers fewer models than they
 *  declared. */
function declareRoute(route: string, entry: unknown, routes: Record<string, string>): void {
  const name = route.trim();
  if (name === '') {
    console.error('bro.config: serve.providers route names must be non-empty — entry dropped');
    return;
  }
  if (isIntegerIndexKey(name)) {
    console.error(
      `bro.config: serve.providers route '${name}' is a numeric index — it would lose its declared order — entry dropped`
    );
    return;
  }
  if (typeof entry !== 'string' || entry.trim() === '') {
    console.error(
      `bro.config: serve.providers route '${route}' must name a provider entry — entry dropped`
    );
    return;
  }
  if (Object.hasOwn(routes, name)) {
    console.error(
      `bro.config: serve.providers route '${route}' duplicates an earlier route after trimming — entry dropped`
    );
    return;
  }
  if (name === '__proto__') {
    // '__proto__' is a setter on Object.prototype, not a mergeable key —
    // the config layer refuses it everywhere else (the layer merge skips
    // it, a mesh alias skips it), so a route named that could not survive
    // a layered merge anyway
    console.error(`bro.config: serve.providers route '${name}' is a reserved key — entry dropped`);
    return;
  }
  // eslint-disable-next-line security/detect-object-injection -- route names come from the validated operator config map being normalized
  routes[name] = entry.trim();
}

/** The exposed providers, in either spelling — the array of entry names
 *  (route ≡ entry) or the map of route → entry (the public name is
 *  chosen). */
function providerRoutes(raw: unknown): ServeProviders | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return providerNames(raw);
  if (typeof raw !== 'object' || raw === null) {
    console.error(
      'bro.config: serve.providers must be an array of provider names or a route→entry map — section dropped'
    );
    return undefined;
  }
  const routes: Record<string, string> = {};
  for (const [route, entry] of Object.entries(raw as Record<string, unknown>)) {
    declareRoute(route, entry, routes);
  }
  return routes;
}

function serveUpstream(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined;
  }
  // a slash-only value strips to '' — that must read as unset, not as
  // a configured base the proxy resolves every request against
  let upstream = raw.trim();
  while (upstream.endsWith('/')) upstream = upstream.slice(0, -1);
  return upstream === '' ? undefined : upstream;
}

function serveApiKeyEnv(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined;
  }
  const name = raw.trim();
  // the value NAMES an env var — an invalid name silently misses at
  // resolution time, so an unparsable one drops loud like providers.*
  // (the bad value stays out of the message — CodeQL reads anything
  // named *key* as sensitive, and a name is all the diagnostic needs)
  if (!isEnvName(name)) {
    console.error(
      'bro.config: serve.apiKeyEnv must name an env var (SCREAMING_SNAKE) — entry dropped'
    );
    return undefined;
  }
  return name;
}

/** bro.config.json `serve` section — the facade host's own knobs.
 *  `backend` names the acp provider `BRO_PROVIDER_BACKEND` falls back
 *  to: a repo that always wants its conductor can pin it in config
 *  instead of relying on the env var reaching every spawn path
 *  (apiKeyHelper children do not inherit settings.env).
 *  `providers` names the OTHER acp entries the gateway exposes: a
 *  request whose model carries one of their names routes there, so one
 *  listener serves every provider's models. It accepts two spellings —
 *  an array of entry names (the route IS the entry) or a map of route →
 *  entry, so the public name can be chosen independently of the
 *  entry's own name (spec bro-jxw7p).
 *  `upstream` is the Messages-API base for the byte proxy (owned by
 *  config; `BRO_PROVIDER_UPSTREAM` overrides). `apiKeyEnv` names the env
 *  var holding the real credential (secret channel; `BRO_PROVIDER_API_KEY`
 *  / `ANTHROPIC_*` override). `fastModel` pins the upstream model the
 *  conductor's fast lane rewrites, and `fastLane:false` returns every
 *  call to the session lane (spec bro-6asnu). */
/** One thin client's own knobs — where `bro router client` writes the
 *  model block, and which binary the launch stage execs.
 *
 *  The client reads its settings at START, so the order matters: the
 *  router must be up (the catalog is the truth) and the settings must
 *  carry the block BEFORE the client starts. This config says where
 *  that block lands — the machine-local path, not a committed one. */
export interface ServeClientConfig {
  /** the settings FILE the model block is merged into */
  settingsPath?: string;
  /** the client binary the launch stage execs */
  command?: string;
}

/** The client configs, keyed by client name (`claude-code`). */
export type ServeClients = Record<string, ServeClientConfig>;

/** A string field, trimmed — undefined when it is absent or blank. */
function trimmedField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** One client's config — its fields, trimmed. Undefined when the entry is
 *  malformed or carries nothing to configure. */
function serveClientConfig(raw: unknown, name: string): ServeClientConfig | undefined {
  if (!isPlainObject(raw)) {
    console.error(`bro.config: serve.client.${name} must be an object — client dropped`);
    return undefined;
  }
  const settingsPath = trimmedField(raw.settingsPath);
  const command = trimmedField(raw.command);
  const cfg: ServeClientConfig = {
    ...(settingsPath === undefined ? {} : { settingsPath }),
    ...(command === undefined ? {} : { command }),
  };
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

/** The client configs — a malformed entry drops ITS OWN fields, never
 *  the whole section (same discipline as the lane limits). */
function serveClients(raw: unknown): ServeClients | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    console.error(
      'bro.config: serve.client must be an object of client → config — section dropped'
    );
    return undefined;
  }
  const out: ServeClients = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name === '__proto__') continue;
    const cfg = serveClientConfig(value, name);
    // eslint-disable-next-line security/detect-object-injection -- client names iterate the operator-owned serve config with __proto__ explicitly excluded
    if (cfg !== undefined) out[name] = cfg;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Node's timer ceiling — a delay above it wraps and fires at once, so
 *  a window above the ceiling would be instant instead of late. Every
 *  window that reaches a timer is clamped to it. */
export const MAX_TIMER_MS = 2_147_483_647;

/** `serve.limits.<entry>` — one lane's quota budget (spec bro-ezboq).
 *  Every axis arms independently: the token bucket needs BOTH
 *  `requestsPerHour` and `spawnCost` (the LaneRateGate rule — a
 *  bucket that cannot afford one open is not a budget), the
 *  concurrency caps need only their own key. */
export interface ServeLaneLimits {
  /** Bucket refill — ACP spend units per hour. */
  requestsPerHour?: number;
  /** Bucket capacity — defaults to requestsPerHour. */
  burst?: number;
  /** Tokens per session/new — the open+discovery burn. */
  spawnCost?: number;
  /** Tokens per ACP prompt turn — defaults to 1. One prompt is not
   *  one provider request internally; the operator prices the
   *  multiplier honestly. */
  turnCost?: number;
  /** Per-lane concurrent session cap — sessions held + opens in
   *  flight. The account-wide kind cap (agents.<kind>.maxSessions)
   *  still applies on top. */
  maxSessions?: number;
  /** Per-lane in-flight turn cap — turns running + opens in flight. */
  maxQueue?: number;
}

function serveLaneLimits(raw: unknown): ServeLaneLimits | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const pos = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
  const posInt = (v: unknown): number | undefined => {
    const n = pos(v);
    return n !== undefined && Number.isInteger(n) ? n : undefined;
  };
  const out: ServeLaneLimits = {};
  const rph = pos(o.requestsPerHour);
  if (rph !== undefined) out.requestsPerHour = rph;
  const burst = pos(o.burst);
  if (burst !== undefined) out.burst = burst;
  const spawnCost = pos(o.spawnCost);
  if (spawnCost !== undefined) out.spawnCost = spawnCost;
  const turnCost = pos(o.turnCost);
  if (turnCost !== undefined) out.turnCost = turnCost;
  const maxSessions = posInt(o.maxSessions);
  if (maxSessions !== undefined) out.maxSessions = maxSessions;
  const maxQueue = posInt(o.maxQueue);
  if (maxQueue !== undefined) out.maxQueue = maxQueue;
  // a bucket that can never afford its work is a config error, not a
  // pace (the rateGate rule, spec bro-y3jvd): capacity is burst ?? rph,
  // and it must cover BOTH the open and a single turn — a gate that
  // refuses every prompt is as dead as one that refuses every spawn
  if (
    out.requestsPerHour !== undefined &&
    out.spawnCost !== undefined &&
    (() => {
      const capacity = out.burst ?? out.requestsPerHour;
      return capacity < out.spawnCost + (out.turnCost ?? 1);
    })()
  ) {
    return undefined;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function serveLimits(raw: unknown): Record<string, ServeLaneLimits> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, ServeLaneLimits> = {};
  for (const [entry, v] of Object.entries(raw as Record<string, unknown>)) {
    if (entry === '__proto__') continue;
    const limits = serveLaneLimits(v);
    // eslint-disable-next-line security/detect-object-injection -- lane names iterate the operator-owned serve config with __proto__ explicitly excluded
    if (limits !== undefined) out[entry] = limits;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export const serveSection: ConfigSection<{
  backend?: string;
  providers?: ServeProviders;
  upstream?: string;
  apiKeyEnv?: string;
  client?: ServeClients;
  fastModel?: string;
  fastLane?: boolean;
  idleReleaseMs?: number;
  /** The dead-loop budgets (spec bro-b961a) — sessions opened without a
   *  completed turn, per conversation and per peer. */
  acpMaxOpens?: number;
  acpMaxAbandoned?: number;
  /** The silence bound per ACP turn, ms — 0 disables the watchdog. */
  acpStallMs?: number;
  /** The provider wall's cooldown (spec bro-i6811) — how long a lane
   *  stays closed after the account refused a request. 0 disables the
   *  cooldown: the lane spawns through walls as before. */
  acpCooldownMs?: number;
  /** The session workspace pin (spec bro-sx4hr) — the cwd ACP sessions
   *  anchor at when the listener has no repo root of its own (the host
   *  gateway). Repo-scoped serve ignores it: the repo root IS the
   *  workspace. */
  acpCwd?: string;
  /** Per-entry quota budgets (spec bro-ezboq) — the lane's rate gate
   *  and concurrency caps, keyed by the lane's entry name. */
  limits?: Record<string, ServeLaneLimits>;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    backend?: unknown;
    providers?: unknown;
    upstream?: unknown;
    apiKeyEnv?: unknown;
    client?: unknown;
    fastModel?: unknown;
    fastLane?: unknown;
    idleReleaseMs?: unknown;
    acpMaxOpens?: unknown;
    acpMaxAbandoned?: unknown;
    acpStallMs?: unknown;
    acpCooldownMs?: unknown;
    acpCwd?: unknown;
    limits?: unknown;
  };
  const out: {
    backend?: string;
    providers?: ServeProviders;
    upstream?: string;
    apiKeyEnv?: string;
    client?: ServeClients;
    fastModel?: string;
    fastLane?: boolean;
    idleReleaseMs?: number;
    acpMaxOpens?: number;
    acpMaxAbandoned?: number;
    acpStallMs?: number;
    acpCooldownMs?: number;
    acpCwd?: string;
    limits?: Record<string, ServeLaneLimits>;
  } = {};
  if (typeof obj.backend === 'string' && obj.backend.trim() !== '') {
    out.backend = obj.backend.trim();
  }
  const providers = providerRoutes(obj.providers);
  if (providers !== undefined) out.providers = providers;
  const upstream = serveUpstream(obj.upstream);
  if (upstream !== undefined) out.upstream = upstream;
  const apiKeyEnv = serveApiKeyEnv(obj.apiKeyEnv);
  if (apiKeyEnv !== undefined) out.apiKeyEnv = apiKeyEnv;
  const client = serveClients(obj.client);
  if (client !== undefined) out.client = client;
  const fastModel = trimmedField(obj.fastModel);
  if (fastModel !== undefined) out.fastModel = fastModel;
  if (typeof obj.fastLane === 'boolean') out.fastLane = obj.fastLane;
  // the idle window — 0 disables the release, a negative or fractional
  // value is not a window at all (the loader drops it, the default wins),
  // and a window above the timer ceiling is clamped (late, not instant)
  if (typeof obj.idleReleaseMs === 'number' && Number.isInteger(obj.idleReleaseMs)) {
    if (obj.idleReleaseMs >= 0) out.idleReleaseMs = Math.min(obj.idleReleaseMs, MAX_TIMER_MS);
  }
  // the churn budgets — a budget is a COUNT, so a fractional or
  // non-positive value is not a budget (the loader drops it, the
  // default wins); the silence bound is a window and 0 disables it
  if (typeof obj.acpMaxOpens === 'number' && Number.isInteger(obj.acpMaxOpens)) {
    if (obj.acpMaxOpens > 0) out.acpMaxOpens = obj.acpMaxOpens;
  }
  if (typeof obj.acpMaxAbandoned === 'number' && Number.isInteger(obj.acpMaxAbandoned)) {
    if (obj.acpMaxAbandoned > 0) out.acpMaxAbandoned = obj.acpMaxAbandoned;
  }
  if (typeof obj.acpStallMs === 'number' && Number.isInteger(obj.acpStallMs)) {
    if (obj.acpStallMs >= 0) out.acpStallMs = Math.min(obj.acpStallMs, MAX_TIMER_MS);
  }
  // the wall cooldown (spec bro-i6811) — a WINDOW, so 0 is a deliberate
  // "off" and a fractional value is not a window at all (the loader
  // drops it, the default wins)
  if (typeof obj.acpCooldownMs === 'number' && Number.isInteger(obj.acpCooldownMs)) {
    if (obj.acpCooldownMs >= 0) out.acpCooldownMs = Math.min(obj.acpCooldownMs, MAX_TIMER_MS);
  }
  // the session workspace pin (spec bro-sx4hr) — a path, so only a
  // non-empty string counts; anything else drops and the default anchor
  // wins
  const acpCwd = trimmedField(obj.acpCwd);
  if (acpCwd !== undefined) out.acpCwd = acpCwd;
  // the per-entry quota budgets (spec bro-ezboq) — unknown keys drop,
  // malformed entries drop, an empty map reads as unset
  const limits = serveLimits(obj.limits);
  if (limits !== undefined) out.limits = limits;
  // an unset section reads as an empty bag — same shape as providers:{}
  return out;
};

serveSection.jsonSchema = js.obj({
  backend: js.str,
  providers: js.oneOf(js.strList, {
    // the KEY is a ROUTE name — it must carry a non-blank character (or
    // the loader drops it) and no '/' (a route is a model prefix: the
    // router reads the first segment, so a slash makes it unreachable).
    // The array form's names are ENTRY keys, which may carry a slash —
    // only the map's keys are routes.
    type: 'object',
    patternProperties: { [String.raw`^(?!__proto__$)[^\/]*[^\s\/][^\/]*$`]: js.str },
    additionalProperties: false,
  }),
  upstream: js.str,
  apiKeyEnv: { type: 'string', pattern: '^[A-Z_][A-Z0-9_]*$' },
  client: js.map(
    js.obj({
      settingsPath: js.str,
      command: js.str,
    })
  ),
  fastModel: js.str,
  fastLane: js.bool,
  // the idle window — 0 disables the release; a negative window is not
  // a window at all
  idleReleaseMs: js.int(0),
  // the churn budgets (spec bro-b961a) — counts, so the floor is 1
  acpMaxOpens: js.int(1),
  acpMaxAbandoned: js.int(1),
  // the silence bound — 0 disables the watchdog
  acpStallMs: js.int(0),
  // the wall cooldown (spec bro-i6811) — a window, so 0 disables it
  acpCooldownMs: js.int(0),
  // the session workspace pin (spec bro-sx4hr) — a path string
  acpCwd: js.str,
  // the per-entry quota budgets (spec bro-ezboq) — entry name → lane
  // limits; every axis optional, the loader drops malformed values
  limits: js.map(
    js.obj({
      requestsPerHour: { type: 'number', exclusiveMinimum: 0 },
      burst: { type: 'number', exclusiveMinimum: 0 },
      spawnCost: { type: 'number', exclusiveMinimum: 0 },
      turnCost: { type: 'number', exclusiveMinimum: 0 },
      maxSessions: js.int(1),
      maxQueue: js.int(1),
    })
  ),
});

/** bro.config.json `mirror` section — the bead→tracker projection
 *  policy (spec specs/backends/bro-z2z7f): which beads materialize as
 *  native tracker items at PR time. Beads stays the source of truth;
 *  this only picks what's board-worthy. */
export interface MirrorPolicy {
  /** Labels that force projection regardless of type/spec. */
  labels: string[];
  /** Extra labels vetoing projection — layered over the built-in sink
   *  set (debt/fixer/wtf/retro/drill beads and every mesh:* label). */
  excludeLabels: string[];
  /** issue_types that project without a spec link — default
   *  ['feature','bug']; 'task' stays opt-in: unspecced tasks are the
   *  internal churn the projection exists to hide. */
  types: string[];
  /** A spec-linked bead projects whatever its type — the `specs`
   *  facade's hasSpec or a `spec:` link in the description. Default
   *  true; false narrows projection to types/labels only. */
  specLinked: boolean;
}

export const mirrorSection: ConfigSection<MirrorPolicy> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const list = (k: string, dflt: string[] = []): string[] =>
    // eslint-disable-next-line security/detect-object-injection -- the key is a fixed field selector supplied by this parser, not external input
    Array.isArray(obj[k])
      ? // eslint-disable-next-line security/detect-object-injection -- the key is a fixed field selector supplied by this parser, not external input
        (obj[k] as unknown[])
          .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          .map(v => v.trim())
      : dflt;
  return {
    labels: list('labels'),
    excludeLabels: list('excludeLabels'),
    types: list('types', ['feature', 'bug']),
    specLinked: obj.specLinked !== false,
  };
};

mirrorSection.jsonSchema = js.obj({
  labels: js.strList,
  excludeLabels: js.strList,
  types: js.strList,
  specLinked: js.bool,
});

const strField = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

/** One fleet.profiles entry — {provider, model?, backend?,
 *  autoApprove?} (spec bro-5hx1.1). A missing provider drops the whole
 *  entry with a warning; a bad optional field drops just the field,
 *  providers.ts' convention. */
function fleetProfile(name: string, v: unknown): FleetProfile | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    console.error(`bro.config: fleet.profiles.${name} must be an object — entry dropped`);
    return null;
  }
  const p = v as Record<string, unknown>;
  const provider = strField(p.provider);
  if (provider === undefined) {
    console.error(`bro.config: fleet.profiles.${name} requires "provider" — entry dropped`);
    return null;
  }
  const prof: FleetProfile = { provider };
  for (const f of ['model', 'backend'] as const) {
    // eslint-disable-next-line security/detect-object-injection -- fields iterate the fixed model/backend allowlist
    const raw2 = p[f];
    if (raw2 === undefined) {
      continue;
    }
    const s = strField(raw2);
    if (s === undefined) {
      console.error(
        `bro.config: fleet.profiles.${name}.${f} must be a non-empty string — field dropped`
      );
      continue;
    }
    // eslint-disable-next-line security/detect-object-injection -- fields iterate the fixed model/backend allowlist onto the profile being built
    prof[f] = s;
  }
  if (p.autoApprove !== undefined) {
    if (typeof p.autoApprove === 'boolean') {
      prof.autoApprove = p.autoApprove;
    } else {
      console.error(
        `bro.config: fleet.profiles.${name}.autoApprove must be a boolean — field dropped`
      );
    }
  }
  return prof;
}

function fleetProfiles(raw: unknown): Record<string, FleetProfile> {
  if (raw === undefined) {
    return {};
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error('bro.config: fleet.profiles must be an object — section dropped');
    return {};
  }
  const out: Record<string, FleetProfile> = Object.create(null);
  for (const [name, v] of Object.entries(raw)) {
    if (name === 'constructor' || name === 'prototype' || name === '__proto__') {
      continue;
    }
    const prof = fleetProfile(name, v);
    if (prof !== null) {
      // eslint-disable-next-line security/detect-object-injection -- profile names iterate the operator-owned fleet config map
      out[name] = prof;
    }
  }
  return out;
}

function fleetProviderCaps(raw: unknown): Record<string, number> {
  if (raw === undefined) {
    return {};
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.error('bro.config: fleet.providerCaps must be an object — section dropped');
    return {};
  }
  const out: Record<string, number> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      console.error(
        `bro.config: fleet.providerCaps.${name} must be a non-negative integer — entry dropped`
      );
      continue;
    }
    // eslint-disable-next-line security/detect-object-injection -- profile names iterate the operator-owned fleet config map
    out[name] = v;
  }
  return out;
}

/** bro.config.json `fleet` section — the live-agent ceiling the spawn
 *  prologue enforces, the named spawn presets (`profiles`, spec
 *  bro-5hx1.1), and the dispatch routing table (`routing`, spec
 *  bro-1x7p: task class → ordered provider chain; absent = today's
 *  static resolution). `maxConcurrent` counts registry agents across
 *  ALL backends (the budget wall is per-account, not per-runtime); 0
 *  disables the cap, matching act.maxRounds' convention. `providerCaps`
 *  sets per-provider session caps (global operator policy) — counted
 *  machine-wide across all repos and all session sources. */
export const fleetSection: ConfigSection<{
  maxConcurrent: number;
  profiles: Record<string, FleetProfile>;
  routing: RoutingTable;
  walls: FleetWallTtls;
  leases: FleetLeaseTtls;
  router?: FleetRouter;
  matrix?: FleetMatrix;
  providerCaps: Record<string, number>;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    maxConcurrent?: unknown;
    profiles?: unknown;
    routing?: unknown;
    walls?: unknown;
    leases?: unknown;
    router?: unknown;
    matrix?: unknown;
    providerCaps?: unknown;
  };
  const router = fleetRouter(obj.router);
  const matrix = fleetMatrix(obj.matrix);
  return {
    maxConcurrent:
      typeof obj.maxConcurrent === 'number' &&
      Number.isInteger(obj.maxConcurrent) &&
      obj.maxConcurrent >= 0
        ? obj.maxConcurrent
        : DEFAULT_CONFIG.fleet.maxConcurrent,
    profiles: fleetProfiles(obj.profiles),
    routing: fleetRouting(obj.routing),
    providerCaps: fleetProviderCaps(obj.providerCaps),
    walls: fleetWalls(obj.walls),
    leases: fleetLeases(obj.leases),
    ...(router === undefined ? {} : { router }),
    ...(matrix === undefined ? {} : { matrix }),
  };
};

const fleetChainEntry: JsonSchema = {
  anyOf: [js.str, js.obj({ provider: js.str, model: js.str }, { required: ['provider'] })],
};

fleetSection.jsonSchema = js.obj({
  maxConcurrent: js.int(),
  profiles: js.map(
    js.obj(
      { provider: js.str, model: js.str, backend: js.str, autoApprove: js.bool },
      { required: ['provider'] }
    )
  ),
  routing: js.map(
    js.obj(
      {
        chain: { type: 'array', items: fleetChainEntry, minItems: 1 },
        onWall: { enum: ON_WALL },
      },
      { required: ['chain'] }
    )
  ),
  router: js.obj(
    { provider: js.str, mode: { enum: ['shadow', 'enforce', 'off'] } },
    { required: ['provider', 'mode'] }
  ),
  matrix: js.obj({
    provider: js.str,
    mode: { enum: ['shadow', 'enforce', 'off'] },
    complexity: js.strList,
    modes: js.strList,
    models: js.map(
      js.obj({ modes: js.strList, complexity: js.strList, profile: js.str, provider: js.str }, {})
    ),
  }),
  providerCaps: js.map(js.int()),
  walls: js.obj({
    rateTtlMinutes: { type: 'number', exclusiveMinimum: 0 },
    quotaTtlMinutes: { type: 'number', exclusiveMinimum: 0 },
  }),
  leases: js.obj({
    roleTtlSeconds: { type: 'number', exclusiveMinimum: 0 },
    workTtlMinutes: { type: 'number', exclusiveMinimum: 0 },
    store: { type: 'string', enum: ['local', 'git'] },
  }),
});

/** bro.config.json `query` section — `query`-plan defaults (spec
 *  bro-14h8.1). `concurrency` is the plan-level default a plan's own
 *  `concurrency` overrides; `env` is a literal overlay applied UNDER
 *  each step's `env` — instance pinning (`GITLAB_HOST`, `GH_HOST`,
 *  `ATLASSIAN_API_URL`), never credentials. */
export const querySection: ConfigSection<{
  concurrency: number;
  env: Record<string, string>;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    concurrency?: unknown;
    env?: unknown;
  };
  const env: Record<string, string> = {};
  if (typeof obj.env === 'object' && obj.env !== null) {
    for (const [k, v] of Object.entries(obj.env)) {
      if (typeof v === 'string') {
        // eslint-disable-next-line security/detect-object-injection -- environment names iterate the operator-owned config env object
        env[k] = v;
      }
    }
  }
  return {
    concurrency:
      typeof obj.concurrency === 'number' &&
      Number.isInteger(obj.concurrency) &&
      obj.concurrency >= 1
        ? obj.concurrency
        : DEFAULT_CONFIG.query.concurrency,
    env,
  };
};

// env values are a literal overlay — the parser keeps empty strings
// (explicit unset), so the schema must too
querySection.jsonSchema = js.obj({ concurrency: js.int(1), env: js.map({ type: 'string' }) });

export interface AskerEntry {
  role: string;
  transport: string;
  command?: string[];
  promptIn?: 'argv' | 'stdin';
  url?: string;
  tool?: string;
  timeoutSec: number;
  maxAnswerChars: number;
}

export interface AskSection {
  concurrency: number;
  events: { fullAnswers: boolean };
  askers: Record<string, AskerEntry>;
}

function askerLimit(raw: unknown, path: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(`${path}: must be a positive integer`);
  }
  return raw;
}

/** Never filter an argv: removing an invalid element can change the executable
 * or turn a positional argument into the value of an unrelated flag. */
function askerCommand(raw: unknown, path: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${path}: must be a non-empty array of non-empty strings`);
  }
  return Array.from(raw, (arg: unknown, index) => {
    if (!nonEmptyString(arg)) throw new Error(`${path}[${index}]: must be a non-empty string`);
    return arg;
  });
}

function parseAskerEntry(name: string, raw: unknown): AskerEntry {
  const path = `ask.askers.${name}`;
  if (!isPlainObject(raw)) throw new Error(`${path}: must be an object`);
  if (!nonEmptyString(raw.role)) throw new Error(`${path}.role: must be a non-empty token`);
  if (!nonEmptyString(raw.transport))
    throw new Error(`${path}.transport: must be a non-empty string`);
  const { promptIn = 'stdin' } = raw;
  if (promptIn !== 'argv' && promptIn !== 'stdin') {
    throw new Error(`${path}.promptIn: must be "argv" or "stdin"`);
  }
  const command = askerCommand(raw.command, `${path}.command`);
  if (promptIn === 'argv' && (!command?.includes('{prompt}', 1) || command[0] === '{prompt}')) {
    throw new Error(
      `${path}.command: promptIn "argv" requires a standalone {prompt} argument after the executable`
    );
  }
  return {
    role: raw.role.trim(),
    transport: raw.transport,
    promptIn,
    ...(command === undefined ? {} : { command }),
    ...(nonEmptyString(raw.url) ? { url: raw.url } : {}),
    ...(nonEmptyString(raw.tool) ? { tool: raw.tool } : {}),
    timeoutSec: askerLimit(raw.timeoutSec, `${path}.timeoutSec`, 60),
    maxAnswerChars: askerLimit(raw.maxAnswerChars, `${path}.maxAnswerChars`, 65536),
  };
}

/** bro.config.json `ask` section — fleet advisors with roles (plan kind
 *  ask, askers plane, bro ask). `concurrency` is the parallel fan-out
 *  cap (default 4); `events.fullAnswers` controls whether answer text
 *  emits to session events (default false); `askers` is the named advisor
 *  registry. */
export const askSection: ConfigSection<AskSection> = raw => {
  const obj = isPlainObject(raw) ? raw : {};
  const { askers: registry = {} } = obj;
  if (!isPlainObject(registry)) {
    throw new Error('ask.askers: must be an object mapping asker names to bindings');
  }
  // Even "__proto__" is an advisor name. Define data properties on the final map.
  const askers: Record<string, AskerEntry> = Object.create(null);
  for (const [name, entry] of Object.entries(registry)) {
    Object.defineProperty(askers, name, {
      value: parseAskerEntry(name, entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return {
    concurrency:
      typeof obj.concurrency === 'number' &&
      Number.isInteger(obj.concurrency) &&
      obj.concurrency >= 1
        ? obj.concurrency
        : DEFAULT_CONFIG.ask.concurrency,
    events: { fullAnswers: isPlainObject(obj.events) && obj.events.fullAnswers === true },
    askers,
  };
};

const askerSchema: JsonSchema = {
  ...js.obj(
    {
      role: js.str,
      transport: { ...js.str, description: 'cli for a binary or mcp for a server tool.' },
      command: {
        ...js.strList,
        minItems: 1,
        description: 'Executable followed by individual non-blank arguments; never a shell string.',
      },
      promptIn: {
        enum: ['stdin', 'argv'],
        description:
          'CLI input defaults to stdin. argv requires a standalone {prompt} argument after the executable.',
      },
      url: js.str,
      tool: { ...js.str, description: 'MCP tool accepting { prompt }; wrap other input schemas.' },
      timeoutSec: js.int(1),
      maxAnswerChars: js.int(1),
    },
    { required: ['role', 'transport'] }
  ),
  // The published draft-07 schema can express this cross-field rule. The
  // local subset validator cannot, so parseAskerEntry enforces it at load.
  if: { required: ['promptIn'], properties: { promptIn: { const: 'argv' } } },
  then: {
    required: ['command'],
    properties: {
      command: {
        type: 'array',
        items: [{ not: { const: '{prompt}' } }],
        contains: { const: '{prompt}' },
      },
    },
  },
};

askSection.jsonSchema = js.obj({
  concurrency: js.int(1),
  events: js.obj({
    fullAnswers: {
      ...js.bool,
      description:
        'Opt into full answer text in events. Default: length and SHA-256 only. Error diagnostics are never included.',
    },
  }),
  askers: {
    ...js.map(askerSchema),
    description:
      'Operators must bind trusted, read-only advisor binaries or MCP servers. shell: false prevents shell interpretation, not actions by the executable or server. Act-capable services are not allowed in v1.',
  },
});

/** One `mesh.peers.<alias>` entry — rig must be a mesh:// URI, remote a
 *  non-empty string; transport survives verbatim (parsePeer judges it —
 *  stripping it here would silently downgrade explicit bindings). */
function meshPeerEntry(entry: unknown): {
  rig: string;
  remote: string;
  transport?: string;
  login?: string;
  url?: string;
  credentialsRef?: string;
} | null {
  if (typeof entry !== 'object' || entry === null) {
    return null;
  }
  const e = entry as {
    rig?: unknown;
    remote?: unknown;
    transport?: unknown;
    login?: unknown;
    url?: unknown;
    credentials?: unknown;
    credentialsRef?: unknown;
  };
  if (typeof e.rig !== 'string' || !e.rig.startsWith('mesh://')) {
    return null;
  }
  const remote = typeof e.remote === 'string' && e.remote !== '' ? e.remote : e.url;
  if (typeof remote !== 'string' || remote === '') return null;
  const p: {
    rig: string;
    remote: string;
    transport?: string;
    login?: string;
    url?: string;
    credentialsRef?: string;
  } = {
    rig: e.rig,
    remote,
  };
  if (typeof e.transport === 'string' && e.transport !== '') {
    p.transport = e.transport;
  }
  if (typeof e.login === 'string' && e.login !== '') {
    p.login = e.login;
  }
  if (typeof e.url === 'string' && e.url !== '') p.url = e.url;
  const credentials =
    typeof e.credentialsRef === 'string' && e.credentialsRef !== ''
      ? e.credentialsRef
      : e.credentials;
  if (typeof credentials === 'string' && credentials !== '') p.credentialsRef = credentials;
  return p;
}

/** bro.config.json `mesh` section — the federation seam (specs/mesh).
 *  `rig` pins this repo's mesh:// identity when the origin remote
 *  doesn't derive one; `peers` is a map of alias → { rig, remote } —
 *  the remote is a git/dolt remote the peer's beads store federates
 *  over (beads-remote binding). */
export const meshSection: ConfigSection<{
  rig?: string;
  peers: Record<
    string,
    {
      rig: string;
      remote: string;
      transport?: string;
      login?: string;
      url?: string;
      credentialsRef?: string;
    }
  >;
  nats?: {
    url: string;
    enabled: boolean;
    allowSpawn: boolean;
    serverCommand?: string;
    credentialsEnv?: string;
    credentialsRef?: string;
    account?: string;
    accountRef?: string;
    required: boolean;
  };
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    rig?: unknown;
    peers?: unknown;
    nats?: unknown;
  };
  const peers: Record<
    string,
    {
      rig: string;
      remote: string;
      transport?: string;
      login?: string;
      url?: string;
      credentialsRef?: string;
    }
  > = {};
  if (Array.isArray(obj.peers)) {
    // ignore arrays to avoid treating numeric indices as peer aliases
  } else if (typeof obj.peers === 'object' && obj.peers !== null) {
    for (const [alias, entry] of Object.entries(obj.peers)) {
      // __proto__ is a setter on Object.prototype, not an own-property
      // write — a peer alias with that name would mutate the map
      if (alias === '__proto__' || alias === 'constructor' || alias === 'prototype') {
        continue;
      }
      const p = meshPeerEntry(entry);
      if (p !== null) {
        Object.defineProperty(peers, alias, {
          value: p,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
  }
  const out: {
    rig?: string;
    peers: Record<
      string,
      {
        rig: string;
        remote: string;
        transport?: string;
        login?: string;
        url?: string;
        credentialsRef?: string;
      }
    >;
    nats?: {
      url: string;
      enabled: boolean;
      allowSpawn: boolean;
      serverCommand?: string;
      credentialsEnv?: string;
      credentialsRef?: string;
      account?: string;
      accountRef?: string;
      required: boolean;
    };
  } = { peers };
  if (typeof obj.rig === 'string' && obj.rig.startsWith('mesh://')) {
    out.rig = obj.rig;
  }
  if (typeof obj.nats === 'object' && obj.nats !== null) {
    const n = obj.nats as Record<string, unknown>;
    const url = typeof n.url === 'string' && n.url !== '' ? n.url : 'nats://127.0.0.1:4222';
    const nats: {
      url: string;
      enabled: boolean;
      allowSpawn: boolean;
      serverCommand?: string;
      credentialsEnv?: string;
      credentialsRef?: string;
      account?: string;
      accountRef?: string;
      required: boolean;
    } = {
      url,
      enabled: n.enabled !== false,
      allowSpawn: n.allowSpawn === true,
      required: n.required === true,
    };
    if (typeof n.serverCommand === 'string' && n.serverCommand !== '')
      nats.serverCommand = n.serverCommand;
    if (typeof n.credentialsEnv === 'string' && n.credentialsEnv !== '')
      nats.credentialsEnv = n.credentialsEnv;
    if (typeof n.credentialsRef === 'string' && n.credentialsRef !== '')
      nats.credentialsRef = n.credentialsRef;
    if (typeof n.account === 'string' && n.account !== '') nats.account = n.account;
    if (typeof n.accountRef === 'string' && n.accountRef !== '') nats.accountRef = n.accountRef;
    out.nats = nats;
  }
  return out;
};

const meshUri: JsonSchema = { type: 'string', pattern: '^mesh://' };

meshSection.jsonSchema = js.obj({
  rig: meshUri,
  peers: js.map(
    js.obj(
      {
        rig: meshUri,
        remote: js.str,
        transport: js.str,
        login: js.str,
        url: js.str,
        credentials: js.str,
        credentialsRef: js.str,
      },
      {
        required: ['rig'],
        anyOf: [{ required: ['remote'] }, { required: ['url'] }],
      }
    )
  ),
  nats: js.obj({
    url: js.str,
    enabled: js.bool,
    allowSpawn: js.bool,
    serverCommand: js.str,
    credentialsEnv: js.str,
    credentialsRef: js.str,
    account: js.str,
    accountRef: js.str,
    required: js.bool,
  }),
});

/** bro.config.json `mcp` section — the `bro mcp` stdio server's plane
 *  exposure (specs/bro-9rls.1.md). Absent/empty section = every read
 *  plane; `planes: []` disables all; a non-empty list is an allowlist.
 *  The catalog itself is never enumerated here — config picks which
 *  planes are *exposed*, never which exist. `planes` stays `undefined`
 *  only when unwritten — a present non-array value is a malformed
 *  allowlist and fails closed (`[]`), never silently widens to every
 *  plane. */
export const mcpSection: ConfigSection<{ planes?: string[] }> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as { planes?: unknown };
  const out: { planes?: string[] } = {};
  if (Array.isArray(obj.planes)) {
    out.planes = obj.planes
      .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      .map(p => p.trim());
  } else if (obj.planes !== undefined) {
    out.planes = [];
  }
  return out;
};

mcpSection.jsonSchema = js.obj({ planes: js.strList });

/** bro.config.json `spawn` section — the spawn guard's own knobs (spec
 *  bro-eqi2d): `externalBlock` arms the external-agent exclusion at
 *  every `prepareSpawn` path, `externalIdleSec` is the idle window a
 *  foreign session's proven activity must sit inside to hold the guard.
 *  Defaults arm the guard — a shared account is the common case; the
 *  opt-out is explicit. */
export const spawnSection: ConfigSection<{
  externalBlock: boolean;
  externalIdleSec: number;
}> = raw => {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    externalBlock?: unknown;
    externalIdleSec?: unknown;
  };
  return {
    externalBlock: obj.externalBlock !== false,
    externalIdleSec:
      typeof obj.externalIdleSec === 'number' &&
      Number.isFinite(obj.externalIdleSec) &&
      obj.externalIdleSec > 0
        ? obj.externalIdleSec
        : DEFAULT_CONFIG.spawn.externalIdleSec,
  };
};

spawnSection.jsonSchema = js.obj({
  externalBlock: js.bool,
  externalIdleSec: { type: 'number', exclusiveMinimum: 0 },
});

/** Sections core normalizes itself — identical to what the built-in
 *  plugins declare as their configSchema. Exported for the schema
 *  registry in config-schema.ts (spec: bro-d9dmx) — the .jsonSchema
 *  slot on each is the machine-readable contract. */
export const CORE_SECTIONS: Record<string, ConfigSection<unknown>> = {
  debt: debtSection as ConfigSection<unknown>,
  sync: syncSection as ConfigSection<unknown>,
  sweep: sweepSection as ConfigSection<unknown>,
  groom: groomSection as ConfigSection<unknown>,
  update: updateSection as ConfigSection<unknown>,
  act: actSection as ConfigSection<unknown>,
  connectors: connectorsSection as ConfigSection<unknown>,
  hooks: hooksSection as ConfigSection<unknown>,
  providers: providersSection as ConfigSection<unknown>,
  brouter: brouterSection as ConfigSection<unknown>,
  sdd: sddSection as ConfigSection<unknown>,
  modes: modesSection as ConfigSection<unknown>,
  claims: claimsSection as ConfigSection<unknown>,
  fleet: fleetSection as ConfigSection<unknown>,
  query: querySection as ConfigSection<unknown>,
  ask: askSection as ConfigSection<unknown>,
  spawn: spawnSection as ConfigSection<unknown>,
  mesh: meshSection as ConfigSection<unknown>,
  mcp: mcpSection as ConfigSection<unknown>,
  mirror: mirrorSection as ConfigSection<unknown>,
  notify: notifySection as ConfigSection<unknown>,
  serve: serveSection as ConfigSection<unknown>,
};

/** Every config key core normalizes itself — the authoritative "known
 *  section" set for surfaces that check bro.config for typos (doctor's
 *  unknown-key warn). Exported so a new core section can't drift the
 *  checker: sections without a plugin configKey (connectors, fleet,
 *  providers) are still real config. */
export const CORE_CONFIG_SECTIONS: readonly string[] = Object.keys(CORE_SECTIONS);

export interface BroConfig {
  /** Active stores. The JSONL ledger is always on — extra backends are
   *  projections written alongside it. beads is on by default; gitref is
   *  opt-in — it pushes artifact dirs to a standalone data ref. */
  stores: StoreBackend[];
  personality: Personality;
  debt: {
    /** Directory holding the review-debt ledger, relative to cwd. */
    dir: string;
    /** Collectors `bro debt collect` runs. Default: review-threads only —
     *  the pre-multi-source contract. Others opt in: dependabot,
     *  code-scanning, secret-scanning, stale-prs, failed-ci, sonarcloud,
     *  codacy, codescene. */
    sources: string[];
    /** Idle days before an open PR counts as stale (stale-prs collector). */
    stale_days: number;
    /** Per-source knob bags, keyed by collector name
     *  (`debt.sourceConfig.sonarcloud.project_key` overrides
     *  `sonar-project.properties`). Core carries the bags verbatim —
     *  field validation is the collector's job, keeping core
     *  vendor-neutral. */
    sourceConfig: Record<string, Record<string, unknown>>;
  };
  sync: {
    /** Data ref holding synced artifacts — outside refs/heads so it
     *  never shows up as a branch. */
    ref: string;
    /** Remote the data ref pushes to / pulls from. */
    remote: string;
    /** Also run `bd sync` — beads state (drill frames, wtfs, retros) has
     *  its own transport, not the data ref. Default true; set false to
     *  sync only bro artifacts. */
    beads: boolean;
  };
  /** `bro sweep` — gated lifecycle disposal for closed beads
   *  (spec: specs/bro-pj2g.1.md). `olderThanDays` feeds both the gate
   *  and `bd prune --older-than`; `dir` is the JSONL archive dir under
   *  the synced set (`.agents/`); `flatten` controls the post-prune
   *  `bd flatten` stage. BRO_SWEEP_DIR wins over `dir` at use sites. */
  sweep: { olderThanDays: number; dir: string; flatten: boolean };
  /** `bro update` — self-update (spec: specs/bro-update.spec.md). `repo`
   *  is the source checkout the fresh build comes from; unset falls back
   *  to the sibling `bro-stable` of the current repo's parent. */
  update: { repo: string };
  /** `bro groom` — the repo reset ritual (spec: specs/bro-zml.spec.md).
   *  `checkout` names where the main checkout returns to (`false` skips
   *  the leg, `"default"` resolves origin/HEAD at run time); `clean` is
   *  the residue leg (`"local"` = merged worktrees + local branches,
   *  `"all"` adds merged remote branches on origin); `sweep` chains the
   *  bead outflow after the git legs. */
  groom: { checkout: false | string; clean: 'local' | 'all' | false; sweep: boolean };
  act: {
    /** Advisory checks excluded from the exit gate — a flaky external
     *  reviewer's infra is not this repo's problem. The ignore is
     *  conditional: a *failing* check stays quiet only after
     *  `consecutiveFailures` failing heads in a row WITH thread
     *  activity inside `threadWindowDays` — otherwise it surfaces as a
     *  silent-reviewer alert (still non-blocking). */
    ignoreChecks: IgnoreCheckRule[];
    /** The check that IS the gate — never counted by the gate itself. */
    selfCheck: string;
    /** Inline fix-round cap — past it, remaining threads must defer to
     *  debt beads instead of another push. 0 disables the cap. */
    maxRounds: number;
    /** Path patterns classifying a file as docs — a pattern without a
     *  slash matches the basename glob (`*.md`), one ending in `/`
     *  matches the dir anywhere (`docs/`), anything else is a full-path
     *  glob. A PR whose changed files all match is "docs-only". */
    docsPaths: string[];
    /** Round cap applied instead of maxRounds (whichever is tighter)
     *  on a docs-only PR — doc threads churn per push, so inline fixing
     *  converges slower for less value. 0 disables the docs-specific cap. */
    docsMaxRounds: number;
    /** Minutes a green gate must hold continuously before the wait
     *  settles it — review bots re-armed by a push or a ready-mark
     *  register late or not at all (Devin Review posts findings as
     *  comments, never a check-run), so instant green proves nothing
     *  about reviewers still writing. 0 settles immediately. */
    reviewSettleMinutes: number;
    /** Human-signoff gate (bro-3vy93): when true the act exit gate —
     *  and every auto-merge driven off it — also requires a trusted
     *  human's approving review on the current head (latest review per
     *  reviewer; a standing CHANGES_REQUESTED vetoes). Opt-in
     *  hostile-input hardening; default off keeps bot-only auto-merge. */
    requireApproval: boolean;
    /** Trusted reviewer logins for requireApproval — an approval counts
     *  only from these accounts; empty means any human (`User`) actor.
     *  The knob that keeps a machine `User` account from satisfying the
     *  gate on its own output. */
    approvers: string[];
    /** Additional bot username regex sources for top-level note evidence. */
    botPatterns: string[];
    /** Watched top-level-note reviewers — advisory visibility plus an
     *  optional blockPattern gate on the latest current-head note. */
    noteReviewers: NoteReviewerConfig[];
    /** External-merge-queue knobs (spec specs/bro-huy5o.6.md) — the
     *  connector pick lives in `connectors.mergeQueue`; these are the
     *  enqueue mechanics it reads. `label` adds a queue label on the
     *  PR (mergify's label-triggered rules), `comment` overrides the
     *  posted queue command (default `@mergifyio queue`). */
    mergeQueue: { label?: string; comment?: string };
  };
  /** Facade → connector precedence, e.g. { reviews: 'gitlab' }. */
  connectors: Record<string, string>;
  /** Named provider registry — judge (`judge.provider`) and fleet
   *  (`agents.<backend>.provider`) reference entries by name. Empty
   *  means provider behavior is off, not defaulted to a vendor. */
  providers: Record<string, ProviderEntry>;
  /** Model-centric provider routing registry (spec: specs/bro-n1p0s.md)
   *  — `models` maps a canonical model id to its provider route(s).
   *  Empty means model routing is off, never a default route. */
  brouter: BrouterConfig;
  /** Spec-driven development policy — spec before code for claimed
   *  beads. `off` (default) emits nothing; `remind` adds session/prompt
   *  context; `gate` also lets the stop gate block once. `dir` holds
   *  `specs/<id>.spec.md` files; a `spec:` link in the description
   *  counts. */
  sdd: { mode: SddMode; dir: string; lint: boolean };
  /** Session-mode project policy (specs/bro-izpyk.2.md) — `default`
   *  names the mode sessions without a mode file resolve to; absent
   *  means `observe` and no mode file is ever materialized. */
  modes: { default?: Mode };
  /** Claims-plane project policy (specs/bro-izpyk.8.md) — `conflicts`
   *  picks the pre-tool verdict on a standing claim conflict: `warn`
   *  (default — context, the call runs), `block` (the spec's opt-in
   *  veto), `off` (no claims read on the pre-tool path). */
  claims: { conflicts: ClaimConflictPolicy };
  /** Fleet knobs. `maxConcurrent` is the cap `prepareSpawn` enforces
   *  on every backend's spawn — counts live registry agents across all
   *  backends; 0 means uncapped. Default 3. `profiles` holds the named
   *  spawn presets `bro agents up --profile` resolves (spec bro-5hx1.1).
   *  `routing` maps a task class to an ordered provider chain (spec
   *  bro-1x7p) — absent/empty = today's static resolution; `router`
   *  names the optional judge classifier (M7). `matrix` declares the
   *  model capability lanes a judge-scored complexity+mode verdict
   *  routes over (spec bro-v0pvd.1) — absent = off. `providerCaps`
   *  sets per-provider session caps from the global config layer. */
  fleet: {
    maxConcurrent: number;
    profiles: Record<string, FleetProfile>;
    routing: RoutingTable;
    walls: FleetWallTtls;
    leases: FleetLeaseTtls;
    router?: FleetRouter;
    matrix?: FleetMatrix;
    providerCaps: Record<string, number>;
  };
  /** `query` plan defaults — `concurrency` is the fan-out cap a plan's
   *  own field overrides (default 4); `env` is the global literal
   *  overlay applied under each step's `env`. */
  query: { concurrency: number; env: Record<string, string> };
  /** `ask` plan & advisor defaults — fleet advisors with roles asked in
   *  parallel by `bro ask` or `kind = "ask"` plans. */
  ask: AskSection;
  /** Spawn-guard knobs (spec bro-eqi2d). `externalBlock` arms the
   *  external-agent exclusion — bro refuses to start a session while an
   *  agent it does not own is actively working (default true).
   *  `externalIdleSec` is the idle window: an external session whose
   *  proven activity is older releases the guard (default 480s). */
  spawn: { externalBlock: boolean; externalIdleSec: number };
  /** Inter-rig federation (specs/mesh). `rig` pins this repo's mesh://
   *  identity when origin doesn't derive one; `peers` maps alias →
   *  { rig, remote, transport? } — remote is the git URL the peer's
   *  beads store federates over (read-only pulls, sovereignty rule),
   *  transport overrides derivation. */
  mesh: {
    rig?: string;
    peers: Record<string, { rig: string; remote: string; transport?: string; login?: string }>;
    nats?: {
      url: string;
      enabled: boolean;
      allowSpawn: boolean;
      serverCommand?: string;
      credentialsEnv?: string;
      required: boolean;
    };
  };
  /** `bro mcp` plane exposure. `planes` undefined = every read plane
   *  (the default — spawning the server IS the consent), `[]` = none,
   *  a list = allowlist. Backend selection stays on connectors.*. */
  mcp: { planes?: string[] };
  /** `bro serve` — the facade host's own knobs. `backend` names the acp
   *  provider the conductor wires when `BRO_PROVIDER_BACKEND` is unset —
   *  a repo that always wants its conductor pins it here instead of
   *  relying on env reaching every spawn path. `providers` lists the
   *  other acp entries the gateway routes to. `upstream`/`apiKeyEnv`
   *  configure the byte proxy (env overrides and supplies the secret).
   *  `fastModel` pins the upstream model the conductor's fast lane
   *  rewrites classifier calls to (spec bro-6asnu); `fastLane:false`
   *  returns every call to the session lane. */
  serve: {
    backend?: string;
    providers?: ServeProviders;
    upstream?: string;
    apiKeyEnv?: string;
    fastModel?: string;
    fastLane?: boolean;
    /** The idle window — the pooled peer is released after it (spec
     *  bro-7ira8). 0 disables the release. */
    idleReleaseMs?: number;
    /** The dead-loop budgets (spec bro-b961a) — sessions opened and not
     *  completed, per conversation (acpMaxOpens) and per peer
     *  (acpMaxAbandoned). */
    acpMaxOpens?: number;
    acpMaxAbandoned?: number;
    /** The silence bound per ACP turn, ms — 0 disables the watchdog. */
    acpStallMs?: number;
    /** The provider wall's cooldown (spec bro-i6811) — how long a lane
     *  stays closed after the account refused a request. 0 disables the
     *  cooldown: the lane spawns through walls as before. */
    acpCooldownMs?: number;
    /** The session workspace pin (spec bro-sx4hr) — the cwd ACP
     *  sessions anchor at when the listener has no repo root of its
     *  own (the host gateway). Repo-scoped serve ignores it: the repo
     *  root IS the workspace. */
    acpCwd?: string;
    /** The per-entry quota budgets (spec bro-ezboq) — `serve.limits`
     *  keyed by lane entry name. */
    limits?: Record<string, ServeLaneLimits>;
  };
  /** Bead→tracker projection policy (spec specs/backends/bro-z2z7f) —
   *  which beads materialize as native tracker items at PR time. */
  mirror: MirrorPolicy;
  /** Outbound event sinks (spec: specs/bro-huy5o.8.md) — matching
   *  events published through the `events` facade are POSTed to
   *  operator-configured webhooks (slack/telegram/generic). */
  notify: { sinks: SinkDef[] };
  hooks: { connectors: HookConnectorConfig[] };
  /** External plugin specifiers — relative paths or package names the CLI
   *  resolves from the repo and imports at startup. Each module's default
   *  export must be a BroPlugin (or an array of them). */
  plugins: string[];
  /** Capability pack `bro setup --pack` installs — an npm package name
   *  carrying skills/ + formulas/ trees. Default @broject/bro-pack;
   *  project-local node_modules are resolved before the CLI's own. */
  pack?: string;
}

export const DEFAULT_CONFIG: BroConfig = {
  stores: ['jsonl', 'beads'],
  personality: 'terse',
  debt: {
    dir: '.agents/review-debt',
    sources: ['review-threads'],
    stale_days: 14,
    sourceConfig: {},
  },
  sync: { ref: 'refs/bro/data', remote: 'origin', beads: true },
  sweep: { olderThanDays: 30, dir: '.agents/sweep', flatten: true },
  groom: { checkout: 'default', clean: 'local', sweep: false },
  update: { repo: '' },
  act: {
    ignoreChecks: [],
    selfCheck: '',
    maxRounds: 3,
    // no '*.txt' — requirements.txt and test fixtures are not docs
    docsPaths: ['*.md', '*.mdx', '*.rst', 'docs/'],
    docsMaxRounds: 2,
    reviewSettleMinutes: 5,
    requireApproval: false,
    approvers: [],
    botPatterns: [],
    noteReviewers: [],
    mergeQueue: {},
  },
  connectors: {},
  hooks: { connectors: [] },
  providers: {},
  brouter: { models: {} },
  sdd: { mode: 'off', dir: 'specs', lint: false },
  modes: {},
  claims: { conflicts: 'warn' },
  fleet: {
    maxConcurrent: 3,
    profiles: {},
    routing: {},
    providerCaps: {},
    walls: { rateTtlMinutes: 15, quotaTtlMinutes: 360 },
    leases: { roleTtlSeconds: 60, workTtlMinutes: 360 },
  },
  query: { concurrency: 4, env: {} },
  ask: { concurrency: 4, events: { fullAnswers: false }, askers: Object.create(null) },
  spawn: { externalBlock: true, externalIdleSec: 480 },
  mesh: { peers: {} },
  mcp: {},
  serve: {},
  mirror: { labels: [], excludeLabels: [], types: ['feature', 'bug'], specLinked: true },
  notify: { sinks: [] },
  plugins: [],
};

interface RawConfig extends Partial<Omit<BroConfig, 'stores' | 'plugins' | 'pack'>> {
  /** New: explicit backend list. */
  stores?: unknown;
  /** External plugin specifiers — normalized to a string list. */
  plugins?: unknown;
  /** Capability pack name — must normalize to a string, anything else
   *  (object, array, number) is rejected rather than reaching `pack`. */
  pack?: unknown;
  /** Legacy v0.1.0 field — 'beads'/'both' meant jsonl + beads projection. */
  store?: string;
}

function normalizePack(raw: unknown): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw;
  }
  console.error('warning: bro.config "pack" must be a non-empty string — ignoring');
  return undefined;
}

function normalizeStores(raw: RawConfig): StoreBackend[] {
  const isBackend = (s: unknown): s is StoreBackend =>
    typeof s === 'string' && (STORE_BACKENDS as readonly string[]).includes(s);
  if (Array.isArray(raw.stores)) {
    return [...new Set<StoreBackend>(['jsonl', ...raw.stores.filter(isBackend)])];
  }
  if (raw.stores !== undefined) {
    // Present but not an array — a malformed config must not silently
    // widen into the beads projection.
    console.error('warning: bro.config.json "stores" must be an array — using jsonl-only');
    return ['jsonl'];
  }
  if (raw.store === 'beads' || raw.store === 'both') {
    return ['jsonl', 'beads'];
  }
  if (raw.store !== undefined) {
    // Legacy explicit opt-out — and any mistyped value ('beed'): an
    // unrecognized legacy field must fall back to jsonl-only, not silently
    // widen into the beads projection.
    return ['jsonl'];
  }
  return [...DEFAULT_CONFIG.stores];
}

/** Identity helper for bro.config.ts: `export default defineConfig({…})`
 *  gives typed sections when @broject/core is a local dep; a plain object
 *  works without it. Extra keys are plugin sections (see bro-akl). */
export function defineConfig<T extends Partial<BroConfig> & Record<string, unknown>>(config: T): T {
  return config;
}

// Unwrap the default export — a real ESM namespace (Module tag) OR tsx's
// plain {default: …} shape — while `export default null` must still hit
// the non-object fallback, not leak a wrapper through `??`
export function unwrapDefault(mod: unknown): unknown {
  if (typeof mod !== 'object' || mod === null) {
    return mod;
  }
  const m = mod as Record<string | symbol, unknown>;
  const wrapper =
    m[Symbol.toStringTag] === 'Module' ||
    Object.keys(m).every(k => k === 'default' || k === '__esModule');
  return wrapper && 'default' in m ? m.default : mod;
}

function loadTsConfig(name: string, path: string): unknown {
  // the published CLI still installs on Node 22.0–22.17 where type
  // stripping is absent — detect it up front, not by catching the
  // require failure
  if (!(process.features as { typescript?: unknown }).typescript) {
    console.error(
      `warning: ${name} needs Node >=22.18 (native type stripping) — using jsonl-only stores`
    );
    return undefined;
  }
  // resolving from the config itself keeps any relative imports inside it
  // rooted at the repo, not at the CLI install location. createRequire
  // needs an ABSOLUTE referrer — a relative cwd would throw here while
  // the .json path happily loads.
  const abs = resolve(path);
  const req = createRequire(abs);
  try {
    return unwrapDefault(req(abs));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Node ≤24's require() treats every .ts as CJS-TS — `export default`
    // can't transform there. Fall back to a real ESM import() in a
    // subprocess: same loader semantics, and `import` statements in the
    // config keep working. Config values must be JSON-serializable.
    if (!/Transform failed|Expected identifier|Cannot use export|ERR_REQUIRE/.test(msg)) {
      throw err;
    }
    const out = execFileSync(
      process.execPath,
      [
        '--eval',
        `import(${JSON.stringify(pathToFileURL(abs).href)}).then(m => process.stdout.write(JSON.stringify(m.default ?? null)))`,
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    return JSON.parse(out);
  }
}

/** The load-failure warning both config-file read twins emit — the
 *  hint translates the loader's raw error into the repo's fix. */
export function warnConfigLoadFailure(name: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  let hint = ` (${msg})`;
  if (/module is not defined|exports is not defined/.test(msg)) {
    hint = ' (this repo is ESM — use `export default`, not module.exports)';
  } else if (/Transform failed|Expected identifier/.test(msg)) {
    hint =
      ' (this dir resolves as CommonJS — use `module.exports` or add `"type": "module"` to package.json)';
  }
  console.error(`warning: ${name} failed to load — skipping${hint}`);
}

/** The JSONC decode both config loaders share: hand-edited user config
 *  is JSONC (CONTRIBUTING) — comments and trailing commas parse,
 *  collected errors throw with a readable code. The `__proto__` key
 *  keeps its JSON.parse semantics (own property → refused downstream);
 *  the reserved-key scan runs on comment-stripped, escape-decoded text
 *  so a comment merely mentioning the key cannot route the file to the
 *  strict path (codeant on #1824). One helper so the sync and async
 *  loaders cannot drift. */
/** Structural reserved-key detection: walked on the parse tree so a
 *  string VALUE containing `"__proto__":` is not a key (coderabbit on
 *  #1824 — the raw-text regex matched inside strings and routed valid
 *  JSONC files to the strict path, skipping the whole layer). The key
 *  node's value is escape-decoded by the parser, so the `\u005f` form
 *  is caught here without a separate decoding pass. */
function hasProtoKey(text: string): boolean {
  const walk = (node: JsonNode | undefined): boolean => {
    if (node === undefined) return false;
    if (node.type === 'object') {
      for (const prop of node.children ?? []) {
        const keyNode = prop.children?.[0];
        if (keyNode !== undefined && keyNode.value === '__proto__') return true;
      }
    }
    return (node.children ?? []).some(child => walk(child));
  };
  return walk(parseTree(text));
}

export function decodeConfigText(text: string): unknown {
  if (hasProtoKey(text)) {
    // JSON.parse makes '__proto__' an own property, which the config
    // layer refuses downstream with a warning; jsonc-parser builds by
    // assignment, where the key would set the prototype instead. Plain
    // JSON keeps that exact path; a JSONC file carrying the reserved
    // key is refused outright.
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('__proto__ is a reserved key — it is refused everywhere in bro.config');
    }
  }
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    // ParseError.error is a numeric ParseErrorCode enum — print it or
    // the message reads as a bare number (amazon-q + kilo on #1824).
    // offset is non-optional in the ParseError type and jsonc-parser
    // always assigns it, so it prints unconditionally (kilo on #1824:
    // verified against the parser source — every push carries offset)
    const first = errors[0];
    throw new Error(`${printParseErrorCode(first.error)} (offset ${first.offset})`);
  }
  return parsed;
}

/** Reads one config file; undefined = failed (caller falls back to
 *  jsonl-only — a broken file must not silently enable beads). Hand-edited
 *  user config is JSONC, not JSON (CONTRIBUTING: parse with jsonc-parser,
 *  throw on collected errors) — strict JSON is a subset, so this widens
 *  nothing and un-breaks commented configs. The `__proto__` key keeps
 *  its JSON.parse semantics (own property → refused downstream); see
 *  the guard inside. */
function readConfigFile(name: string, path: string): unknown {
  try {
    if (name.endsWith('.ts')) {
      return loadTsConfig(name, path);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- config discovery reads dynamic paths by design; path comes from the layer scan, never from request input
    return decodeConfigText(readFileSync(path, 'utf8'));
  } catch (err) {
    warnConfigLoadFailure(name, err);
    return undefined;
  }
}

/** Diagnostic probe for `bro doctor` — loads ONE config file through the
 *  same readConfigFile path loadConfig uses (so a throwing bro.config.ts
 *  reports broken here exactly when loadConfig would skip it). Returns
 *  'ok' | 'broken' | null (file absent). */
export function probeConfigFile(path: string): 'ok' | 'broken' | null {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is the explicit probe target supplied by the config loader, not shell input
  if (!existsSync(path)) {
    return null;
  }
  const raw = readConfigFile(basename(path), path);
  if (raw === undefined) {
    return 'broken'; // warned inside readConfigFile
  }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? 'ok' : 'broken';
}

/** Run section schemas. Ordinary section errors warn and use defaults;
 * an explicitly pinned but invalid spawn policy must be rejected. */
function applySections(
  config: BroConfig & Record<string, unknown>,
  raw: Record<string, unknown>,
  sections: Record<string, ConfigSection<unknown>>
): void {
  // core wins on a key collision — an external configKey must never
  // shadow a section whose semantics the CLI enforces (fleet cap)
  for (const [key, schema] of Object.entries({ ...sections, ...CORE_SECTIONS })) {
    try {
      // eslint-disable-next-line security/detect-object-injection -- keys iterate the static section registry while normalizing raw config
      config[key] = schema(raw[key]);
    } catch (err) {
      if (err instanceof SpawnFormulaConfigError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`warning: bro.config "${key}" invalid (${msg}) — using defaults`);
      // eslint-disable-next-line security/detect-object-injection -- keys iterate the static section registry while applying defaults
      config[key] = schema(undefined);
    }
  }
}

/** The main checkout's root when cwd sits in a linked worktree —
 *  `--git-common-dir` resolves to `<main>/.git` there (and to
 *  `<cwd>/.git` in the main checkout itself, which dedupes). */
function mainWorktreeRoot(cwd: string): string | null {
  // bounded + cached — config layers load on hook probes, where a
  // wedged git probe must fail fast rather than stall dispatch
  const common = gitCommonDir(cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  if (basename(common) === '.git') {
    return dirname(common);
  }
  // `--separate-git-dir` detaches the git dir from the checkout and git
  // keeps no back-pointer (`worktree list` reports the git dir itself).
  // The only link is the checkout's own `.git` file (`gitdir: <common>`)
  // — scan the common dir's siblings for it. A worktree of a BARE repo
  // finds no such checkout (linked worktrees point at
  // `<bare>/worktrees/<name>`, not the common dir) → nothing to inherit.
  const parent = dirname(common);
  let names: string[] = [];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- parent is the directory being walked by the repository-root probe
    names = readdirSync(parent);
  } catch {
    return null;
  }
  for (const name of names) {
    const dir = join(parent, name);
    const gitfile = join(dir, '.git');
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- gitfile is the .git marker path constructed inside the repository-root probe
      if (!statSync(gitfile).isFile()) {
        continue;
      }
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- gitfile is the sibling-dir .git marker the scan itself constructed
      if (gitfilePinsCommon(readFileSync(gitfile, 'utf8'), dir, common)) {
        return dir;
      }
    } catch {
      // unreadable sibling — skip
    }
  }
  return null;
}

/** The pure `.git`-file match both mainWorktreeRoot twins share — the
 *  checkout's own marker is the only back-pointer a `--separate-git-dir`
 *  layout leaves. */
export function gitfilePinsCommon(content: string, dir: string, common: string): boolean {
  const target = /^gitdir:\s*(.+)$/m.exec(content)?.[1];
  return target !== undefined && resolve(dir, target.trim()) === common;
}

/** The three config layers, ascending precedence — global user, then
 *  committed project, then gitignored local override. */
export const CONFIG_LAYERS = ['global', 'project', 'local'] as const;
export type ConfigLayerName = (typeof CONFIG_LAYERS)[number];

/** File names tried per layer, in order — `.ts` shadows `.json`. */
export const CONFIG_LAYER_FILES: Record<ConfigLayerName, readonly string[]> = {
  global: ['config.ts', 'config.json'],
  project: ['bro.config.ts', 'bro.config.json'],
  local: ['bro.config.local.ts', 'bro.config.local.json'],
};

/** Sections and their owning layer audience — `doctor` warns (never
 *  blocks) on a mismatch: operator config committed for everyone, or
 *  project policy applied globally to every repo this user touches.
 *  Unlisted sections are neutral (`mesh` mixes shared rig identity with
 *  machine-local remotes; plugin sections are the plugin's call). */
export const CONFIG_SECTION_LAYERS: Record<string, 'operator' | 'policy'> = {
  // operator — the user's subscription/credentials/machine, global or local
  stores: 'operator',
  personality: 'operator',
  providers: 'operator',
  judge: 'operator',
  agents: 'operator',
  fleet: 'operator',
  beads: 'operator',
  rig: 'operator',
  notify: 'operator',
  otel: 'operator',
  // policy — identical-for-everyone project rules
  act: 'policy',
  debt: 'policy',
  sdd: 'policy',
  modes: 'policy',
  claims: 'policy',
  guard: 'policy',
  sweep: 'policy',
  groom: 'policy',
  update: 'policy',
  stack: 'policy',
  connectors: 'policy',
  query: 'policy',
  ask: 'policy',
  drill: 'policy',
  learn: 'policy',
  watch: 'policy',
  check: 'policy',
  loop: 'policy',
  drive: 'policy',
  mirror: 'policy',
  sync: 'policy',
  mesh: 'policy',
  plugins: 'policy',
  pack: 'policy',
};

/** Repo opt-in probe — walks up from startDir for any project/local
 *  bro.config.* file or a .beads/ dir. The global layer never counts:
 *  it is the user's machine, not the repo's choice. pi.ts carries a
 *  standalone copy of the same list — jiti loads it raw, so it cannot
 *  import this package; keep the name list in sync. */
export function repoOptedIn(startDir: string): boolean {
  const markers = [...CONFIG_LAYER_FILES.project, ...CONFIG_LAYER_FILES.local, '.beads'];
  let dir = startDir;
  for (;;) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the marker names are fixed config filenames joined to the directory being walked
    if (markers.some(m => existsSync(join(dir, m)))) {
      return true;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

/** Directory holding the global user layer — XDG config dir + `bro`. */
export function globalConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(
    typeof xdg === 'string' && xdg.trim() !== '' ? xdg : join(homedir(), '.config'),
    'bro'
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep-merge overlay onto base — plain objects merge per key, arrays
 *  and scalars replace (never concat). `__proto__` is skipped: it is a
 *  setter on Object.prototype, not a mergeable key. Exported so
 *  configDiagnostics can judge the same merged view loadConfig reads. */
export function deepMerge(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    if (k === '__proto__') {
      continue;
    }
    // eslint-disable-next-line security/detect-object-injection -- keys iterate the config object being deep-merged
    const cur = out[k];
    // eslint-disable-next-line security/detect-object-injection -- keys iterate the config object being deep-merged onto the result
    out[k] = isPlainObject(v) && isPlainObject(cur) ? deepMerge(cur, v) : v;
  }
  return out;
}

/** One loaded layer — `file` is the absolute path of the winning file,
 *  `raw` the parsed object (relative `plugins` specs already anchored
 *  to `dir` so the merge can't re-root them at the wrong layer). */
export interface ConfigLayerHit {
  layer: ConfigLayerName;
  dir: string;
  file: string;
  raw: Record<string, unknown>;
  /** The file's `plugins` value before normalizePluginSpecs filtered
   *  it — diagnostics validate what the user wrote, not the cleaned
   *  list (a non-string or blank entry must not vanish). */
  pluginsRaw?: unknown;
}

export interface ConfigLayersResult {
  /** Present layers, ascending precedence (global → project → local). */
  layers: ConfigLayerHit[];
  /** Files that exist but failed to parse. The broken file contributes
   *  nothing and the scan falls through to the layer's next dir — but
   *  when NO layer loads at all, loadConfig collapses `stores` to
   *  jsonl-only: a half-read file must never silently enable the beads
   *  projection. */
  broken: string[];
}

/** Reads the raw layer objects loadConfig merges — exported so `bro
 *  doctor` reports effective layers and per-section provenance from the
 *  same load path instead of re-reading files. */
export function loadConfigLayers(
  cwd: string = process.cwd(),
  /** Restrict the scan to these layers — the host gateway reads ONLY the
   *  global file so a state dir inside a checkout (or a dotfiles $HOME)
   *  can't smuggle repo-level serve.backend/providers into the shared
   *  listener's config. */
  only?: readonly ConfigLayerName[]
): ConfigLayersResult {
  const base = resolve(cwd);
  // the hook-path cache (spec bro-gwh2a): one record per (resolved cwd,
  // layer) under <git-common>/bro/hooks/cache — null outside a repo or
  // under BRO_HOOK_CACHE=0, both meaning "scan live" (status quo)
  const cacheDir = hookCacheDir(base);
  // Linked worktrees share the main checkout's machine-local config —
  // bro.config.local.* is gitignored, so a fresh `git worktree add`
  // otherwise loses act.ignoreChecks and store choices (a bare `act
  // wait` stalls on a flaky reviewer the main checkout knows to ignore).
  // mainWorktreeRoot returns an absolute path, so a relative cwd must be
  // absolute too or the Set dedupe compares 'foo' against '/abs/foo'.
  // Resolved lazily — a cache hit on the repo layers must not pay for a
  // worktree-root probe the scan never needed.
  let projectDirs: string[] | null = null;
  const dirs = (): string[] =>
    (projectDirs ??= [
      ...new Set(
        [base, mainWorktreeRoot(base)].filter((d): d is string => d !== null && d.trim() !== '')
      ),
    ]);
  const layers: ConfigLayerHit[] = [];
  const broken: string[] = [];
  const want = (layer: ConfigLayerName): boolean => only === undefined || only.includes(layer);
  for (const layer of CONFIG_LAYERS) {
    if (!want(layer)) {
      continue;
    }
    const record = readLayerRecord(cacheDir, base, layer);
    if (record !== undefined) {
      if (record.hit !== null) {
        layers.push(record.hit);
      }
      broken.push(...record.broken);
      continue;
    }
    // miss — run the real scan with a probe recorder, then persist it.
    // Layer-local buffers keep `layers`/`broken` ordering identical to
    // the sequential scan (global → project → local).
    const layerHits: ConfigLayerHit[] = [];
    const layerBroken: string[] = [];
    const probes: FileProbe[] = [];
    scanConfigLayer(
      layer,
      layer === 'global' ? [globalConfigDir()] : dirs(),
      layerHits,
      layerBroken,
      probes
    );
    layers.push(...layerHits);
    broken.push(...layerBroken);
    writeLayerRecord(cacheDir, base, layer, probes, layerHits[0] ?? null, layerBroken);
  }
  return { layers, broken };
}

// --- layer record cache (spec bro-gwh2a) -------------------------------------
//
// One JSON record per (resolved cwd, layer): the probe list is the
// fingerprint — every candidate the scan touched, with existence and
// mtime/size. A hit replays the cached {hit, broken} without a single
// file read or warning; a flip anywhere in the probe set rescans. `.ts`
// files may evaluate dynamically, so a scan that touched an existing
// `.ts` is recorded with a TTL only when its raw is JSON data — the
// record still serves N calls, but staleness is bounded.

interface LayerRecord {
  v: 1;
  dir: string;
  layer: ConfigLayerName;
  /** Write time — TTL anchor for .ts-tainted records (absent = mtime
   *  fingerprint alone, .json files are pure data). */
  ts?: number;
  probes: FileProbe[];
  hit: ConfigLayerHit | null;
  broken: string[];
}

/** `.ts` configs can compute — a tainted record refreshes this often;
 *  .json-only scans have no expiry (the fingerprint IS the content). */
const TS_LAYER_RECORD_TTL_MS = 60_000;

export function layerRecordFile(cacheDir: string, dirHash: string, layer: ConfigLayerName): string {
  return join(cacheDir, `config-layer-${layer}-${dirHash}.json`);
}

/** The record filename's hash input — the global layer's scan root is
 *  env-derived (XDG_CONFIG_HOME, HOME via homedir), which the file
 *  probes cannot see: an env flip leaving the old files intact would
 *  replay the old root's record. Keying on the resolved dir instead —
 *  a changed env hashes to a different file → miss → rescan, and the
 *  stale record sweeps out with the rest. Project/local dirs derive
 *  from `base` (already the record's `dir` pin); recomputing their
 *  worktree-root twin on every read would cost a git probe a hit must
 *  not pay. */
export function layerRecordKey(base: string, layer: ConfigLayerName): string {
  return cacheKey(layer === 'global' ? `${base}@${globalConfigDir()}` : base);
}

/** The hit payload half of record validation — a hand-edited or
 *  version-stale record must not feed a malformed hit to the merge. */
function layerRecordHitValid(hit: Partial<ConfigLayerHit> | null, layer: ConfigLayerName): boolean {
  if (hit === null) {
    return true;
  }
  if (typeof hit !== 'object' || Array.isArray(hit)) {
    return false;
  }
  if (hit.layer !== layer || typeof hit.dir !== 'string' || typeof hit.file !== 'string') {
    return false;
  }
  // `hit` is cache input wearing a partial compile-time shape — keep the
  // runtime payload unknown until the object/array checks below prove it.
  const raw: unknown = hit.raw;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  if (!isJsonData(raw)) {
    return false;
  }
  return hit.pluginsRaw === undefined || isJsonData(hit.pluginsRaw);
}

/** Pure record validation both layer-record read twins share: every
 *  field the merge contract needs is proven here, EXCEPT the probe
 *  fingerprint hold (that check is IO — statProbe vs statProbeAsync).
 *  Undefined means miss → live scan (fail-open). */
export function layerRecordShape(
  rec: Record<string, unknown>,
  base: string,
  layer: ConfigLayerName
): { probes: FileProbe[]; hit: ConfigLayerHit | null; broken: string[] } | undefined {
  if (rec.v !== 1 || rec.dir !== base || rec.layer !== layer) {
    return undefined;
  }
  if (!Array.isArray(rec.probes) || !Array.isArray(rec.broken)) {
    return undefined;
  }
  if (!rec.broken.every(b => typeof b === 'string')) {
    return undefined;
  }
  // TTL only bounds records whose scan touched .ts — everything else
  // lives purely on the mtime/size fingerprint
  if (typeof rec.ts === 'number' && Date.now() - rec.ts >= TS_LAYER_RECORD_TTL_MS) {
    return undefined;
  }
  const hit = rec.hit as Partial<ConfigLayerHit> | null;
  if (!layerRecordHitValid(hit, layer)) {
    return undefined;
  }
  return {
    probes: rec.probes as FileProbe[],
    hit: hit as ConfigLayerHit | null,
    broken: rec.broken as string[],
  };
}

function readLayerRecord(
  cacheDir: string | null,
  base: string,
  layer: ConfigLayerName
): { hit: ConfigLayerHit | null; broken: string[] } | undefined {
  if (cacheDir === null) {
    return undefined;
  }
  try {
    const file = layerRecordFile(cacheDir, layerRecordKey(base, layer), layer);
    const rec = readCacheFile(file);
    if (rec === undefined) {
      return undefined;
    }
    const shape = layerRecordShape(rec, base, layer);
    if (shape === undefined || !probesHold(shape.probes)) {
      return undefined;
    }
    return { hit: shape.hit, broken: shape.broken };
  } catch {
    return undefined; // any cache failure → live scan (fail-open)
  }
}

/** Pure record construction both write twins share. Undefined means the
 *  scan result must not be cached: a scan that touched an existing .ts
 *  may have evaluated code, so the record is written only when the
 *  parsed shapes serialize losslessly — functions/cycles would silently
 *  corrupt on the way back. */
export function buildLayerRecord(
  base: string,
  layer: ConfigLayerName,
  probes: FileProbe[],
  hit: ConfigLayerHit | null,
  broken: string[]
): LayerRecord | undefined {
  const tsTainted = probes.some(p => p.exists && p.path.endsWith('.ts'));
  if (
    hit !== null &&
    (!isJsonData(hit.raw) || (hit.pluginsRaw !== undefined && !isJsonData(hit.pluginsRaw)))
  ) {
    return undefined;
  }
  return {
    v: 1,
    dir: base,
    layer,
    ...(tsTainted ? { ts: Date.now() } : {}),
    probes,
    hit,
    broken,
  };
}

function writeLayerRecord(
  cacheDir: string | null,
  base: string,
  layer: ConfigLayerName,
  probes: FileProbe[],
  hit: ConfigLayerHit | null,
  broken: string[]
): void {
  if (cacheDir === null) {
    return;
  }
  const record = buildLayerRecord(base, layer, probes, hit, broken);
  if (record === undefined) {
    return;
  }
  writeCacheFile(
    layerRecordFile(cacheDir, layerRecordKey(base, layer), layer),
    record,
    'config-layer-'
  );
}

/** One candidate config file — 'missing' lets the next name try,
 *  'broken' retires the dir (a parse failure already warned inside
 *  readConfigFile; a non-object root warns here), 'loaded' settles the
 *  layer. `probes`, when passed, records the stat fingerprint of every
 *  candidate looked at — the layer record cache's invalidation set
 *  (spec bro-gwh2a). */
/** The pure half of a candidate probe, given the file's loaded raw —
 *  both scan IO twins share it. A valid non-object root ("str", […], 42)
 *  is not a config — spreading it would silently produce garbage keys. */
export function absorbLayerRaw(
  layer: ConfigLayerName,
  dir: string,
  name: string,
  path: string,
  raw: unknown,
  layers: ConfigLayerHit[],
  broken: string[]
): 'broken' | 'loaded' {
  if (raw === undefined || !isPlainObject(raw)) {
    if (raw !== undefined) {
      console.error(`${name}: root must be an object — skipping`);
    }
    broken.push(path);
    return 'broken';
  }
  // anchor relative plugin specs at this layer's dir — post-merge
  // they must not re-root at the winning layer's location. Only
  // touch the key when present: provenance reads own-keys.
  const anchored =
    'plugins' in raw ? { ...raw, plugins: normalizePluginSpecs(dir, raw.plugins) } : raw;
  layers.push({
    layer,
    dir,
    file: path,
    raw: anchored,
    ...('plugins' in raw ? { pluginsRaw: raw.plugins } : {}),
  });
  return 'loaded';
}

function probeLayerCandidate(
  layer: ConfigLayerName,
  dir: string,
  name: string,
  layers: ConfigLayerHit[],
  broken: string[],
  probes?: FileProbe[]
): 'missing' | 'broken' | 'loaded' {
  const path = join(dir, name);
  const probe = statProbe(path);
  probes?.push(probe);
  if (!probe.exists) {
    return 'missing';
  }
  return absorbLayerRaw(layer, dir, name, path, readConfigFile(name, path), layers, broken);
}

/** Probe one dir's candidate names for a layer — the first existing
 *  file wins the dir. A broken file stops the dir's remaining names
 *  (.ts precedence never promotes the sibling .json) but not the layer:
 *  the next dir still gets its shot, matching pre-layering fallback.
 *  Returns true once a file was consumed — the layer is settled. */
function scanConfigLayerDir(
  layer: ConfigLayerName,
  dir: string,
  layers: ConfigLayerHit[],
  broken: string[],
  probes?: FileProbe[]
): boolean {
  // eslint-disable-next-line security/detect-object-injection -- layer is the fixed config-layer enum selecting whose filenames to probe
  for (const name of CONFIG_LAYER_FILES[layer]) {
    const verdict = probeLayerCandidate(layer, dir, name, layers, broken, probes);
    if (verdict !== 'missing') {
      return verdict === 'loaded';
    }
  }
  return false;
}

function scanConfigLayer(
  layer: ConfigLayerName,
  dirs: string[],
  layers: ConfigLayerHit[],
  broken: string[],
  probes?: FileProbe[]
): void {
  for (const dir of dirs) {
    if (scanConfigLayerDir(layer, dir, layers, broken, probes)) {
      return;
    }
  }
}

/** The pure merge tail both loadConfig twins share — given the layer
 *  scan result, every step here is computation: precedence merge,
 *  section schemas, the global-only fleet-cap pin, and the routing
 *  chain cross-validation. */
export function configFromLayers(
  { layers, broken }: ConfigLayersResult,
  sections: Record<string, ConfigSection<unknown>>
): BroConfig & Record<string, unknown> {
  // every exit path applies section schemas — a registered plugin
  // section must resolve to its defaults even with no usable config file
  const fallback = (stores: StoreBackend[]): BroConfig & Record<string, unknown> => {
    const config = { ...DEFAULT_CONFIG, stores } as BroConfig & Record<string, unknown>;
    applySections(config, {}, sections);
    return config;
  };
  if (layers.length === 0) {
    // a config that exists but fails never silently enables beads —
    // jsonl-only in that case, defaults otherwise
    return fallback(broken.length > 0 ? ['jsonl'] : [...DEFAULT_CONFIG.stores]);
  }
  let merged: Record<string, unknown> = {};
  for (const hit of layers) {
    merged = deepMerge(merged, hit.raw);
  }
  const { stores: _s, store: _legacy, plugins: _p, pack: _pk, ...rest } = merged as RawConfig;
  const pack = normalizePack(_pk);
  const config: BroConfig & Record<string, unknown> = {
    ...DEFAULT_CONFIG,
    ...rest,
    ...(pack !== undefined ? { pack } : {}),
    stores: normalizeStores(merged as RawConfig),
    // per-layer anchoring already resolved relative specs — anything left
    // is a package name or an absolute path
    plugins: Array.isArray(merged.plugins)
      ? merged.plugins.filter((v): v is string => typeof v === 'string')
      : [],
  };
  applySections(config, merged, sections);
  pinGlobalFleetCaps(config, layers);
  dropUnpinnedRoutingEntries(config);
  return config;
}

/** fleet.providerCaps is machine-wide operator policy — the caps are
 *  counted across every repo and every session source, so only the
 *  global layer may set them. A repo-layer entry (committed policy or
 *  a checkout's local file) would let one repo raise its own ceiling;
 *  warn and pin the global-layer value over whatever the merge made. */
function pinGlobalFleetCaps(
  config: BroConfig & Record<string, unknown>,
  layers: readonly ConfigLayerHit[]
): void {
  const repoCaps = layers.some(
    l => l.layer !== 'global' && isPlainObject(l.raw.fleet) && 'providerCaps' in l.raw.fleet
  );
  if (repoCaps) {
    console.error(
      'bro.config: fleet.providerCaps is global-only operator policy — repo-layer value ignored (set it in the global config)'
    );
  }
  const globalFleet = layers.find(l => l.layer === 'global')?.raw.fleet;
  config.fleet = {
    ...config.fleet,
    providerCaps: fleetProviderCaps(
      isPlainObject(globalFleet) ? globalFleet.providerCaps : undefined
    ),
  };
}

/** One routing-chain entry is sound only WITH its model pin — inline,
 *  or inherited from providers.<name>.model. An unpinned entry falls
 *  back to the lane default at use-time and leaks the wrong model into
 *  the lane (drill 2026-10-30 minimax-model-mismatch, bro-1lvvx). */
function routingEntryPinned(
  cls: string,
  config: BroConfig & Record<string, unknown>,
  entry: { provider: string; model?: string }
): boolean {
  if (entry.model !== undefined) {
    return true;
  }
  // hasOwn pins the lookup to configured keys — a routing entry naming an
  // unknown provider must read as unpinned here, never as an inherited member.
  const provider = Object.hasOwn(config.providers, entry.provider)
    ? config.providers[entry.provider]
    : undefined;
  if (provider?.model !== undefined) {
    return true;
  }
  console.error(
    `bro.config: fleet.routing.${cls}.chain entry '${entry.provider}' pins no model and providers.${entry.provider} carries none — entry dropped`
  );
  return false;
}

/** Cross-section validation — the sections parse independently, so the
 *  routing chain drops land here where both sides are resolved. An
 *  entry naming an unknown provider stays a use-time error, not a
 *  parse-time drop. */
function dropUnpinnedRoutingEntries(config: BroConfig & Record<string, unknown>): void {
  for (const [cls, row] of Object.entries(config.fleet.routing)) {
    const chain = row.chain.filter(e => routingEntryPinned(cls, config, e));
    if (chain.length === row.chain.length) {
      continue;
    }
    if (chain.length === 0) {
      console.error(`bro.config: fleet.routing.${cls} has no usable entries — class dropped`);
      // eslint-disable-next-line security/detect-object-injection -- class iterates the static routing-class config being validated
      delete config.fleet.routing[cls];
    } else {
      row.chain = chain;
    }
  }
}

export function loadConfig(
  cwd: string = process.cwd(),
  /** Plugin-registered section schemas — key = configKey, applied over the
   *  merged raw. A throwing schema falls back to schema(undefined). */
  sections: Record<string, ConfigSection<unknown>> = {},
  /** Layer subset — forwarded to loadConfigLayers. */
  only?: readonly ConfigLayerName[]
): BroConfig & Record<string, unknown> {
  return configFromLayers(loadConfigLayers(cwd, only), sections);
}

/** Relative specs anchor at the config's own dir — an inherited config's
 *  `./x.ts` plugin must resolve in the main worktree, not the linked
 *  one. Containment is kept here: a spec escaping its anchor is dropped,
 *  so the absolute path reaching importPluginModule can't bypass its
 *  repo-root guard. */
function normalizePluginSpecs(dir: string, plugins: unknown): string[] {
  if (!Array.isArray(plugins)) {
    return [];
  }
  return plugins
    .filter((v): v is string => typeof v === 'string')
    .map(v => v.trim())
    .filter(v => v !== '')
    .flatMap(v => {
      if (!v.startsWith('.')) {
        return [v];
      }
      // anchor must be absolute too — a relative cwd would compare an
      // absolute path against 'foo/' and drop every legit spec
      const anchor = resolve(dir);
      const abs = resolve(dir, v);
      if (abs !== anchor && !abs.startsWith(anchor + sep)) {
        console.error(`warning: plugin spec "${v}" escapes ${dir} — skipped`);
        return [];
      }
      return [abs];
    });
}
