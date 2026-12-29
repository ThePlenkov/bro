/**
 * Agents facade — the orchestrator-connector contract for bro-managed
 * workers. Spec: specs/sessions/bro-f4ot/spec.md.
 *
 * A connector is one backend runtime (detached processes, multiplexer
 * sessions, managed fleets). Commands never name a backend — they resolve through
 * the `connectors.agents` seam in bro.config.json (explicit pick → config
 * → matchRemote/matchDir → registry order); `native` is the designed
 * default. Backend knobs live under `agents.<backend>`.
 *
 * Two state planes, correlated on every spawn:
 *  - the beads claim — molStep in_progress/assignee in the SHARED store
 *    (`SpawnSpec.beadsDir`), the single source of truth across backends;
 *  - the agentId registry — `<git-common-dir>/bro/agents.json`, an
 *    atomic-write map molStep → {agentId, backend, spawnedAt, …} so an
 *    agent's identity survives its process.
 */
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ConfigSection } from './config.ts';
import type { Lease } from './leases.ts';
import type { OnWall } from './routing.ts';
import { acquireFileLock } from './filelock.ts';
import { BD_NO_STORE } from './bd.ts';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDirAsync, gitTry } from './git.ts';
import { taskStoreAt } from './tasks.ts';
import type { SessionOrigin } from './ledger.ts';

export type AgentState = 'spawned' | 'running' | 'exited' | 'lost' | 'stopped' | 'blocked';

/**
 * The normalized session contract shared by provider adapters and the CLI.
 * Provider-native ids, timestamps, and metadata remain opaque; callers never
 * need to know how a provider discovered or stopped a session.
 */
export interface ProviderSession {
  readonly id: string;
  readonly status: 'starting' | 'running' | 'stopped' | 'failed' | 'unknown';
  readonly provider?: string;
  readonly nativeId?: string;
  readonly cwd?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly stoppedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderSessionCreateInput {
  readonly cwd?: string;
  readonly command?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderSessionListInput {
  readonly cwd?: string;
  readonly includeStopped?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderSessionStatusInput {
  readonly id: string;
}

export interface ProviderSessionStopInput {
  readonly id: string;
  readonly force?: boolean;
}

export type ProviderSessionErrorCategory =
  'auth' | 'conflict' | 'input' | 'not_found' | 'timeout' | 'unavailable' | 'unknown';

export class ProviderSessionError extends Error {
  override name = 'ProviderSessionError';
  readonly category: ProviderSessionErrorCategory;
  readonly provider?: string;

  constructor(
    message: string,
    category: ProviderSessionErrorCategory = 'unknown',
    provider?: string
  ) {
    super(message);
    this.category = category;
    this.provider = provider;
  }
}

export interface ProviderSessionClient {
  create(input: ProviderSessionCreateInput): ProviderMaybePromise<ProviderSession>;
  list(input?: ProviderSessionListInput): ProviderMaybePromise<readonly ProviderSession[]>;
  status(input: ProviderSessionStatusInput): ProviderMaybePromise<ProviderSession>;
  stop(input: ProviderSessionStopInput): ProviderMaybePromise<void>;
}

type ProviderMaybePromise<T> = T | Promise<T>;

/**
 * A provider module is deliberately smaller than an AgentConnector. It is
 * safe for core and tests to register one without loading a provider package.
 * Provider packages own authentication, native process discovery, and error
 * translation; the rest of bro sees only this normalized client.
 */
export interface AgentProviderModule {
  readonly id: string;
  readonly sessions: ProviderSessionClient;
}

const providerModules = new Map<string, AgentProviderModule>();

export function registerAgentProviderModule(module: AgentProviderModule): (() => void) | undefined {
  if (providerModules.has(module.id)) {
    return undefined;
  }
  providerModules.set(module.id, module);
  return () => {
    if (providerModules.get(module.id) === module) {
      providerModules.delete(module.id);
    }
  };
}

export function agentProviderModule(id: string): AgentProviderModule | undefined {
  return providerModules.get(id);
}

export function agentProviderModules(): readonly AgentProviderModule[] {
  return [...providerModules.values()];
}

export function clearAgentProviderModules(): void {
  providerModules.clear();
}

/** Why a recorded exit happened — classified from the agent's log TAIL,
 *  never the exit code: the same rc=1 covers a crash and a provider
 *  budget wall (specs/bro-7xgk.2.md). */
export const AGENT_CAUSES = ['ok', 'crash', 'rate_limited', 'quota', 'auth'] as const;
export type AgentCause = (typeof AGENT_CAUSES)[number];

export const isAgentCause = (v: unknown): v is AgentCause =>
  typeof v === 'string' && (AGENT_CAUSES as readonly string[]).includes(v);

/** Exit-harvest learn/retro verdict (spec bro-xkv42.2): `ok` =
 *  qualifying evidence found, `miss` = proven absent, `skipped` = the
 *  check could not run honestly (budget wall, remote lane, unreadable
 *  store) — never a miss on unproven absence. */
export const AGENT_LEARN_CHECKS = ['ok', 'miss', 'skipped'] as const;
export type AgentLearnCheck = (typeof AGENT_LEARN_CHECKS)[number];

export const isAgentLearnCheck = (v: unknown): v is AgentLearnCheck =>
  typeof v === 'string' && (AGENT_LEARN_CHECKS as readonly string[]).includes(v);

export interface ExitClassification {
  cause: AgentCause;
  /** Provider-reported reset, ISO — parsed from the same log tail. */
  resetAt?: string;
}

const CAUSE_PATTERNS: [AgentCause, RegExp[]][] = [
  // no trailing \b on the rate-limit stem — identifier forms
  // (`rate_limit_exceeded`, `RateLimitError`) continue with word chars
  [
    'rate_limited',
    [
      /\brate[_ -]?limits?/i,
      /\b429\b/,
      /too many requests/i,
      /requests?\s*(?:per|[-/])\s*(?:window|second|minute|hour|day)\b/i,
    ],
  ],
  [
    'quota',
    [
      /\bquota\b/i,
      /insufficient[_ ]?(?:credits?|funds?|balance)/i,
      // 'billing' only counts beside an account-wall word — a transient
      // billing-service error is a crash, not the quota block that only
      // a manual `bro agents down` lifts. Vague states need a payment
      // object as well: a failed billing webhook must not become a wall,
      // while "billing info missing" remains a real account wall.
      /\bbilling\b(?:\W+\w+){0,5}\W+\b(?:limits?|exceed\w*|declin\w*|disabl\w*|deactivat\w*|suspen\w*|overdue|unpaid|delinquen\w*|requir\w*|inactiv\w*)/i,
      /\b(?:overdue|unpaid|delinquen\w*|declin\w*|disabl\w*|deactivat\w*|suspen\w*|requir\w*|inactiv\w*)\b(?:\W+\w+){0,5}\W+\bbilling\b/i,
      /\bbilling\b(?:\W+\w+){0,5}\W+\b(?:missing|invalid)\b(?:\W+\w+){0,3}\W+\b(?:payment|invoice|subscription)\b/i,
      /\bbilling\b(?:\W+\w+){0,5}\W+\b(?:payment|invoice|subscription)\b(?:\W+\w+){0,3}\W+\b(?:missing|invalid)\b/i,
      /\b(?:missing|invalid)\b(?:\W+\w+){0,3}\W+\b(?:payment|invoice|subscription)\b(?:\W+\w+){0,5}\W+\bbilling\b/i,
      /\b(?:payment|invoice|subscription)\b(?:\W+\w+){0,3}\W+\b(?:missing|invalid)\b(?:\W+\w+){0,5}\W+\bbilling\b/i,
      /\bbilling\b(?:\W+\w+){0,5}\W+\binfo\b\W+\b(?:missing|invalid)\b/i,
      /\b(?:missing|invalid)\b\W+\binfo\b(?:\W+\w+){0,5}\W+\bbilling\b/i,
      /out of (?:credits?|funds?)/i,
      /spend(?:ing)? limit/i,
      /(?:monthly|daily|usage) limit (?:reached|exceeded)/i,
    ],
  ],
  [
    'auth',
    [
      /\b401\b/,
      /\bunauthori[sz]ed\b/i,
      /invalid (?:api[_ -]?key|token|credentials?)/i,
      /authentication (?:failed|required|error)/i,
      /not (?:authenticated|logged in|signed in)/i,
      /(?:api[_ -]?key|token|credentials?) (?:expired|revoked|invalid)/i,
      /expired (?:api[_ -]?key|token|credentials?)/i,
    ],
  ],
];

const UNIT_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/** Safety margin on FUZZY reset forms (spec bro-9eeld): the quoted clock
 *  mark and the "in N minutes" paraphrase both undershot the real wall
 *  by ~66-90s in the wild — the loop unblocked early and spawned into a
 *  still-locked provider. Protocol-exact forms (retry-after, HTTP-date,
 *  ISO, epoch) carry no margin. */
export const RESET_MARK_MARGIN_MS = 90_000;

const toIso = (ms: number): string | undefined => {
  // an absurd but finite delay overflows Date — toISOString() throws
  // RangeError, so validate before formatting and fall through
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

/** `retry-after: 120` — the exact protocol-seconds form (a header
 *  value, no margin). The HTTP-date sibling lives in httpDateReset. */
function retryAfterReset(text: string, now: number): string | undefined {
  const hdr = /retry[- ]?after\s*[:=]\s*(\d+)\b/i.exec(text);
  if (hdr === null) {
    return undefined;
  }
  const n = Number(hdr[1]);
  if (!Number.isFinite(n) || n < 0) {
    return undefined;
  }
  return toIso(now + n * 1_000);
}

/** `try again in 5 minutes`, `resets in 1h 55m` — the prose phrase sums
 *  EVERY number+unit pair: "1 hour 55 minutes" is 115m, not 1h
 *  (bro-9eeld — the single-pair read truncated the deadline by the
 *  trailing units). */
function relReset(text: string, now: number): string | undefined {
  // every phrase gets its own scan — prose like "retry in the app"
  // must not hide a later "try again in 5 minutes" behind one match
  const REL = /(?:try again|retry|resets?|available|ready) in\b/gi;
  let rel: RegExpExecArray | null;
  while ((rel = REL.exec(text)) !== null) {
    const got = relScanFrom(text, rel.index + rel[0].length);
    if (got !== undefined) {
      return toIso(now + got);
    }
    if (REL.lastIndex === rel.index) break; // paranoia — zero-width guard
  }
  return undefined;
}

/** Whitespace runs are bounded so a giant tail cannot make the parser do
 * unbounded work. Sticky regexes keep each helper local to `i`. */
const INLINE_BLANK = /[ \t\f\v]{1,4096}/y;

/** Whitespace on the SAME line — unlike skipBlank this never crosses
 *  a newline, so a duration phrase can't pair with numbers printed on
 *  an unrelated later line. */
function skipBlankInline(text: string, i: number): number {
  INLINE_BLANK.lastIndex = i;
  return i + (INLINE_BLANK.exec(text)?.[0].length ?? 0);
}

/** One duration separator — a comma and/or a word-bounded 'and'
 *  ('1 hour, and 30 minutes'). Returns the index past it, or the
 *  input position when neither sits there. */
function separatorEnd(text: string, i: number): number {
  let j = i;
  if (text.charCodeAt(j) === 44) {
    j = skipBlankInline(text, j + 1);
  }
  if (
    j > 0 &&
    !/[A-Za-z0-9_]/.test(text[j - 1]!) &&
    text.slice(j, j + 3).toLowerCase() === 'and' &&
    (j + 3 >= text.length || !/[A-Za-z0-9_]/.test(text[j + 3]!))
  ) {
    j = skipBlankInline(text, j + 3);
  }
  return j;
}

const DIGITS = /\d{1,6}/y;

/** Up to 6 digits at i — the value and the index past them, or undefined
 * when i is not a digit. */
function digitsAt(text: string, i: number): { value: number; end: number } | undefined {
  DIGITS.lastIndex = i;
  const match = DIGITS.exec(text);
  return match === null ? undefined : { value: Number(match[0]), end: i + match[0].length };
}

/** Exact duration units — a bare first-letter fallback maps any
 *  adjacent word ('30 seconds 5 more' → +5 minutes) into the hold,
 *  so an unrecognized word stops the pair scan instead of parsing. */
const UNIT_WORDS: Record<string, 'h' | 'm' | 's' | 'ms'> = {
  h: 'h',
  hr: 'h',
  hrs: 'h',
  hour: 'h',
  hours: 'h',
  m: 'm',
  min: 'm',
  mins: 'm',
  minute: 'm',
  minutes: 'm',
  s: 's',
  sec: 's',
  secs: 's',
  second: 's',
  seconds: 's',
  ms: 'ms',
  msec: 'ms',
  milli: 'ms',
  millis: 'ms',
  millisecond: 'ms',
  milliseconds: 'ms',
};

const UNIT_WORD = /[A-Za-z]{1,11}/y;

/** The alphabetic run at i as a UNIT_MS key — undefined when the word
 *  is not an exact unit. */
function unitKeyAt(
  text: string,
  i: number
): { key: 'h' | 'm' | 's' | 'ms'; end: number } | undefined {
  UNIT_WORD.lastIndex = i;
  const match = UNIT_WORD.exec(text);
  if (match === null) {
    return undefined;
  }
  const key = UNIT_WORDS[match[0].toLowerCase()];
  return key === undefined ? undefined : { key, end: i + match[0].length };
}

function skipDurationSeparators(text: string, i: number): number {
  let next = separatorEnd(text, i);
  while (next !== i) {
    i = next;
    next = separatorEnd(text, i);
  }
  return i;
}

function durationPairAt(
  text: string,
  i: number
): { milliseconds: number; end: number } | undefined {
  const number = digitsAt(text, i);
  if (number === undefined) {
    return undefined;
  }
  const unit = unitKeyAt(text, skipBlankInline(text, number.end));
  return unit === undefined
    ? undefined
    : { milliseconds: number.value * (UNIT_MS[unit.key] ?? 1_000), end: unit.end };
}

/** The duration tail of one `... in ` match — the summed number+unit
 *  pairs in milliseconds (margin included), or undefined when the
 *  phrase carries none. */
function relScanFrom(text: string, start: number): number | undefined {
  // pairs bind to the phrase line — the scan can't cross a newline,
  // so the line end is the loop bound instead of a bail-out branch
  let lineEnd = text.indexOf('\n', start);
  if (lineEnd === -1) {
    lineEnd = text.length;
  }
  let i = start;
  let ms = 0;
  let found = false;
  while (i < lineEnd) {
    i = skipDurationSeparators(text, skipBlankInline(text, i));
    const pair = durationPairAt(text, i);
    if (pair === undefined) {
      break;
    }
    ms += pair.milliseconds;
    i = pair.end;
    found = true;
    // '_' closes the phrase ('5m_ago' is not a duration); a digit is
    // the NEXT compact pair ('1h30m'), not a boundary
    if (text[i] === '_') {
      break;
    }
  }
  if (!found) {
    return undefined;
  }
  // "try again in 0 seconds" is a valid immediate reset — do not leave
  // the entry blocked indefinitely (bro-9eeld)
  return ms === 0 ? RESET_MARK_MARGIN_MS : ms + RESET_MARK_MARGIN_MS;
}

/** The provider's quoted clock mark — `reset at 19:01 UTC`, `(reset
 *  at 09:01)`, `until at 18:04:50Z`. The mark must sit in reset context
 *  — a reset-ish keyword within ~24 chars (inside the parens counts:
 *  `(reset at …)`) — so a prose or parenthesized EVENT timestamp
 *  ("died at 18:05:44", "(at 18:05)") can't fabricate a wall reset.
 *  An explicit zone must be UTC/GMT/Z — anything else (PST, UTC+2)
 *  rejects the mark rather than misreading it as UTC. Day-ambiguous
 *  marks resolve to the NEAREST of yesterday's/today's/tomorrow's UTC
 *  occurrence at `now`: a mark already past is the lifted wall, not a
 *  24h block — lazy classification can read the tail hours after the
 *  death it stamps, and rolling a stale quote forward would fabricate
 *  a day-long hold. A `YYYY-MM-DD` date after `at` is left to
 *  isoReset. */
const CLOCK_MARK = /at\s+(?!\d{4}-)(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)(\s*[A-Za-z+-][\w:+-]*)?/i;
const MARK_CONTEXT =
  /\b(?:resets?|resetting|try again|retry|until|available|ready|window)\b[^\n]{0,24}?at\s/i;

function clockReset(text: string, now: number): string | undefined {
  // the mark must sit in reset context — a reset-ish keyword within ~24
  // chars — so a prose timestamp can't fabricate a reset; the mark
  // itself then parses on its own simpler pattern
  const ctx = MARK_CONTEXT.exec(text);
  if (ctx === null) {
    return undefined;
  }
  // bind to the reset mark identified by context, not any later "at" in the slice
  const atIdx = ctx.index + ctx[0].lastIndexOf('at');
  const m = CLOCK_MARK.exec(text.slice(atIdx));
  if (m === null || m.index !== 0) {
    return undefined;
  }
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] === undefined ? 0 : Number(m[3]);
  // an explicit zone word must be UTC/GMT/Z — anything else (PST,
  // UTC+2, -0500) rejects the mark rather than misreading it as UTC
  const zone = m[4]?.trim();
  if (
    hh > 23 ||
    mm > 59 ||
    ss > 59 ||
    (zone !== undefined && zone !== '' && !/^(?:UTC|GMT|Z)$/i.test(zone))
  ) {
    return undefined;
  }
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm, ss);
  // nearest occurrence across the day boundary — an evening mark read
  // just after midnight was YESTERDAY's, not 23h out
  let best = today;
  for (const cand of [today - 86_400_000, today + 86_400_000]) {
    if (Math.abs(cand - now) < Math.abs(best - now)) {
      best = cand;
    }
  }
  return toIso(best + RESET_MARK_MARGIN_MS);
}

/** Retry-After's HTTP-date form — the numeric matcher above skips it */
function httpDateReset(text: string): string | undefined {
  const m =
    /retry[- ]?after\s*[:=]\s*([a-z]{3},\s*\d{1,2}\s+[a-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s*GMT)/i.exec(
      text
    );
  return m === null ? undefined : toIso(Date.parse(m[1]!));
}

/** Keyword-anchored ISO stamps (`resets at 2026-10-05T23:00:00Z`) */
function isoReset(text: string): string | undefined {
  const m =
    /(?:resets?|resetting|try again|retry|until|available)\b[^\d\n]{0,32}?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
      text
    );
  if (m === null) {
    return undefined;
  }
  const raw = m[1]!;
  return toIso(Date.parse(/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`));
}

/** Epoch-seconds rate-limit reset headers */
function epochReset(text: string): string | undefined {
  const m = /(?:x-ratelimit-reset|rate[_ -]?limit[_ -]?reset)\s*[:=]\s*(\d{10})\b/i.exec(text);
  return m === null ? undefined : toIso(Number(m[1]) * 1000);
}

const DEVIN_RATE_LIMIT_RE = /reached free model rate limit/i;
const RATE_LIMIT_GRACE_MS = 10 * 60 * 1000;

/** Provider reset extraction across the known header/prose forms —
 *  protocol-exact forms (retry-after seconds/HTTP-date, anchored ISO,
 *  epoch header) win over the fuzzy marks, and of the fuzzy forms the
 *  quoted clock mark still beats the same message's "in N minutes"
 *  paraphrase (bro-9eeld: the relative read unblocked ~66s before the
 *  mark the provider actually quoted). A Devin free-tier wall
 *  (`Reached free model rate limit …`) parks a grace beat past the
 *  advertised reset — the window is a rolling refill, so spawning
 *  exactly at the stamp re-drains it half-empty. */
function parseResetAt(text: string, now: number): string | undefined {
  const base =
    retryAfterReset(text, now) ??
    httpDateReset(text) ??
    isoReset(text) ??
    epochReset(text) ??
    clockReset(text, now) ??
    relReset(text, now);
  if (base === undefined || !DEVIN_RATE_LIMIT_RE.test(text)) {
    return base;
  }
  const t = Date.parse(base);
  return Number.isFinite(t) ? toIso(t + RATE_LIMIT_GRACE_MS) : base;
}

/** Classify a recorded exit from the log tail — the exit code only
 *  proves death; the TEXT says why. exit 0 is always `ok`; a non-zero
 *  exit matching no budget/auth pattern is `crash`. Reset parsing runs
 *  for the budget causes (a quota can carry a reset too). */
export function classifyExitCause(
  logTail: string,
  exitStatus: number,
  now = Date.now()
): ExitClassification {
  return classifyExitCauseParts([logTail], exitStatus, now);
}

/** The multi-tail form — each tail matches on its own. Concatenating
 *  them first would let a pattern be fabricated across the join
 *  boundary ('…4' + '29…' → '429'), and no separator chars fix that:
 *  `\s`- and `.`-spanning patterns cross every delimiter. Cause
 *  precedence is unchanged — the first CAUSE_PATTERNS cause with a
 *  matching tail wins, and resetAt parses from THAT tail. */
export function classifyExitCauseParts(
  tails: string[],
  exitStatus: number,
  now = Date.now()
): ExitClassification {
  if (exitStatus === 0) {
    return { cause: 'ok' };
  }
  for (const [cause, patterns] of CAUSE_PATTERNS) {
    const hit = tails.find(t => patterns.some(re => re.test(t)));
    if (hit !== undefined) {
      const resetAt =
        cause === 'rate_limited' || cause === 'quota' ? parseResetAt(hit, now) : undefined;
      return resetAt === undefined ? { cause } : { cause, resetAt };
    }
  }
  return { cause: 'crash' };
}

/** The resolved worker payload the provider layer computed for one
 *  spawn (spec bro-5hx1.1). Opaque to the backend: when present, run
 *  IT instead of the connector's own command template.
 *    - `template`: a command string with the existing `{promptFile}`
 *      contract — cli providers and anything else that wraps an agent
 *      CLI directly.
 *    - `argv`: an executable argv — the acp driver. Backends MUST NOT
 *      string-concat it into `sh -c`; the prepared prompt file is
 *      appended as the LAST element. */
export type SpawnWorker =
  | { kind: 'template'; command: string }
  | {
      kind: 'argv';
      argv: string[];
      /** Display/agent-cli name for pins and trailers — the wrapped
       *  agent's own cli name, not the driver's. */
      cliName?: string;
      /** ACP worker MCP server descriptors (opt-in). Bulk data rides
       *  the payload — never argv, where a stdio server's `env`
       *  credentials would be world-readable in ps/procfs. The backend
       *  lands it as a 0600 artifact the worker reads via the
       *  BRO_MCP_FILE pin. */
      mcpServers?: unknown[];
    };

/** The pipeline context a formula-driven spawn carries (spec
 *  bro-7d5nb §traceability). Set by the pipeline driver — never by the
 *  worker: the registry stamps it verbatim and the commit trailers it
 *  feeds (`BRO-Formula`) are driver-attested hints `bro trace`
 *  verifies against the registry, so a forged stamp is reported, not
 *  trusted. Absent on ad-hoc and legacy spawns — provenance is never
 *  fabricated. */
export interface PipelineProvenance {
  /** The formula's identity — its logical/file name. */
  formula: string;
  /** sha256 over the formula's raw bytes — the version identity
   *  (`formulaSha()` in @broject/pipeline computes it). */
  formulaSha: string;
  /** The pipeline stage that produced this spawn (e.g. `work`). */
  stage?: string;
  /** The session the run attests — pinned into the worker's
   *  BRO_SESSION_ID and recorded as the registry's `session_id`.
   *  Defaults to the spawn's agentId pin. */
  sessionId?: string;
}

/** What a backend needs to start a worker. `beadsDir` is the resolved
 *  shared-store identity — connectors MUST claim there, never in a
 *  backend-private store. */
export interface SpawnSpec {
  /** Bead id the agent claims — the stable dedup/dedup-respawn key. */
  molStep: string;
  /** `--for <bead>` semantics (spec bro-7dila): the id is promised to be
   *  a real bead — a probe miss fails the claim loud instead of taking
   *  the `adhoc-*` phantom shortcut, so a mistyped id never spawns
   *  unclaimed work. Unset on minted adhoc spawns and `up` respawns. */
  claimRequired?: boolean;
  /** Worktree path the agent runs in. */
  repoRoot: string;
  /** Resolved shared beads store dir — pin it into bd via BEADS_DIR. */
  beadsDir: string;
  /** Rendered instructions (convoy formula text). */
  prompt: string;
  env?: Record<string, string>;
  /** Provider provenance — the configured `providers.<name>` this
   *  spawn resolved to. Recorded into the registry and pinned into
   *  the worker's env; never set for the legacy template path. */
  provider?: string;
  /** Opaque provider-account identity; defaults to the provider name. */
  account?: string;
  /** The effective model (spawn flag > profile > provider entry). */
  model?: string;
  /** The routing lane the spawn resolved to (fleet.routing class —
   *  spec bro-1x7p). Provenance like provider; absent on unrouted
   *  spawns (no fleet.routing declared). */
  class?: string;
  /** The fleet.matrix lane the spawn routed to (the enforce pick's
   *  row name — spec bro-v0pvd.1.1). Provenance like class; absent
   *  on shadow/unrouted spawns. */
  matrix?: string;
  /** The agentId of the agent that delegated this spawn
   *  (`bro fleet delegate --detach` — spec bro-z8tng). Provenance like
   *  provider; stamped into the registry and pinned into the worker's
   *  env as BRO_DELEGATED_BY. Absent on direct (non-delegated) spawns. */
  delegatedBy?: string;
  /** Resume an existing acp session instead of opening a fresh one
   *  (spec bro-5qsnr §3) — spliced into argv workers as `--resume`. */
  resumeSessionId?: string;
  /** Pipeline provenance — stamped into the registry and pinned into
   *  the worker's env (BRO_FORMULA feeds the `BRO-Formula` commit
   *  trailer). Absent on non-formula spawns. */
  pipeline?: PipelineProvenance;
  /** Provider-resolved spawn payload — see SpawnWorker. */
  worker?: SpawnWorker;
  /** Pre-resolved fleet-routing candidates, in declared chain order.
   *  prepareSpawn rewrites provider/account/model/worker/class from the
   *  walked candidate under the registry lock; callers read them only
   *  after prepareSpawn returns. */
  route?: {
    class: string;
    onWall: OnWall;
    candidates: Array<{
      provider: string;
      account: string;
      model?: string;
      worker: SpawnWorker;
    }>;
  };
  /** The chain position the walk selected — prepareSpawn stamps it so
   *  commitSpawn can pin the resume point (a respawn of a chain that
   *  repeats a provider must continue from ITS occurrence). Callers
   *  never set it; absent on unrouted spawns. */
  routeIndex?: number;
  /** Spawn owns the enter transition (rig bro-oy3k1.4): when set,
   *  `repoRoot` doesn't exist yet — prepareSpawn mints it as a
   *  worktree under the registry lock before the claim lands, so
   *  enter/claim/spawn is one lifecycle step. */
  enter?: {
    branch: string;
    base?: string;
    /** the repo's primary worktree — path for the sibling convention,
     *  branch/head for the stacked-edge comparison. */
    mainPath: string;
    mainBranch?: string;
    mainHead?: string;
  };
}

export interface AgentInfo {
  /** Stable per molStep — survives process death, reused on respawn. */
  id: string;
  /** Registry generation token — a respawn reuses `id` but re-stamps
   *  spawnedAt, so a liveness verdict probed for one generation must
   *  not be inherited by the next. */
  spawnedAt?: string;
  /** Per-attempt token — a respawn mints a fresh one, scoping the
   *  attempt's artifacts (`<agentId>.<runId>.{handle,go,exit}`) so a
   *  dead generation's late writes can't alias the live run's (spec
   *  bro-l8c4f.5). Absent on pre-runId entries and remote backends. */
  runId?: string;
  /** Backend-liveness handle; absent for remote backends. */
  pid?: number;
  molStep: string;
  backend: string;
  state: AgentState;
  /** Exit classification — set once a recorded death was classified;
   *  absent on live agents, unclassifiable deaths, and pre-taxonomy
   *  entries not yet re-read. */
  cause?: AgentCause;
  /** The recorded hold deadline (ISO) riding a rate_limited/quota
   *  cause — the provider's reported reset PLUS any fuzzy-mark margin
   *  or instant-death backoff. Not necessarily the verbatim provider
   *  value; consumers must treat it as the effective hold, not the
   *  quote. */
  resetAt?: string;
  /** Provider provenance — which `providers.<name>` ran this agent,
   *  and the effective model the worker reported or was pinned to.
   *  Absent on legacy template spawns. */
  provider?: string;
  model?: string;
  /** Routing lane the spawn resolved to (fleet.routing class) —
   *  absent on unrouted spawns. */
  class?: string;
  /** The fleet.matrix lane the spawn routed to (enforce pick's row
   *  name) — absent on shadow/unrouted spawns (spec bro-v0pvd.1.1). */
  matrix?: string;
  /** agentId of the delegating agent — `bro fleet delegate --detach`
   *  provenance; absent on direct spawns. */
  delegatedBy?: string;
  worktree?: string;
  log?: string;
  /** The worker's stderr capture beside `log` — local backends split fd
   *  2 into `<agentId>.stderr` so `log` stays the agent-updates stream
   *  (spec bro-e2ec0); absent on remote backends and pre-split entries. */
  stderrLog?: string;
  /** Exit-harvest learn/retro verdict (spec bro-xkv42.2) — set once per
   *  run at classification; absent on live agents and runs harvested
   *  before the check existed. */
  learnCheck?: AgentLearnCheck;
  /** What satisfied the check (`ok`) or why it didn't run (`skipped`);
   *  absent on `miss` — the miss itself is the signal. */
  learnEvidence?: string;
}

export interface AgentCapabilities {
  /** A live session can be attached to (a multiplexer backend yes, a
   *  detached log-only backend no). */
  attach?: boolean;
  /** spawn() can rebind a dead agent's claim to a new worker. */
  respawn?: boolean;
  /** A live worker can accept a mid-run text steer — a multiplexer
   *  backend with an input channel; a detached native process no. */
  steer?: boolean;
  /** spawn() can run a provider-resolved SpawnWorker — backends that own
   *  their provider session (gascity's city.toml), dispatch remotely
   *  (copilot), or never spawn (devin) report false; absent means the
   *  worker contract holds. */
  workers?: boolean;
  supervisor: 'none' | 'ondemand' | 'required';
}

/** `degraded` = the backend itself is unreachable — a failed read, NOT a
 *  dead fleet. Fleet views render it `unknown`, never `lost`. */
export interface ListResult {
  agents: AgentInfo[];
  degraded?: string;
}

export interface AgentConnector {
  readonly name: string;
  /** Remote-URL matcher — same precedence role as Connector.matchRemote. */
  matchRemote?(url: string): boolean;
  /** Project-layout matcher — e.g. a fleet backend claims a configDir layout. */
  matchDir?(dir: string): boolean;
  /** Start a worker for spec.molStep. Throws SpawnError on
   *  duplicate/conflict (claimed by a LIVE agent). */
  spawn(spec: SpawnSpec): Promise<AgentInfo>;
  list(): Promise<ListResult>;
  /** Throws AgentNotFound for an id the registry doesn't know. */
  status(id: string): Promise<AgentInfo>;
  /** Idempotent — a gone agent is the desired end state, not an error. */
  stop(id: string): Promise<void>;
  /** Deliver text to a live agent mid-run. `interrupt` first cancels
   *  the in-flight turn (the backend's key event) so the text becomes
   *  the NEXT instruction, not a queued composer follow-up consumed
   *  after the current turn. Declared by capabilities().steer;
   *  backends without a live input channel never implement it. */
  steer?(
    id: string,
    text: string,
    opts?: { interrupt?: boolean }
  ): Promise<{ state: string; interrupted: boolean }>;
  /** Supervisor lifecycle, capability-declared: `supervisor: 'none'`
   *  backends (native) never implement these — `bro agents up|down` with
   *  no target reports them as no-ops. A supervised backend WITHOUT the
   *  methods is reported as a gap, not silently ignored. */
  up?(): Promise<void>;
  down?(): Promise<void>;
  capabilities(): AgentCapabilities;
}

/** Why a spawn refused — the reply surface maps the kind to a status
 *  (409/400/500/503) instead of string-matching the message. */
export type SpawnErrorKind =
  /** claim refused, live agent, foreign backend — a real conflict */
  | 'conflict'
  /** fleet admission refused — capacity, not conflict; callers wait.
   *  The kind rides the error so a post-refusal occupancy re-read can't
   *  race the slot that just freed */
  | 'cap'
  /** caller input — a worktree path that doesn't exist, an unsafe name */
  | 'input'
  /** server-side misconfiguration — no agent command, no common dir */
  | 'config'
  /** an enforce-mode verdict refusal — the spawn decider said no. A
   *  per-mol answer from working machinery: burn the attempt, never
   *  retry as infrastructure */
  | 'refused'
  /** backend tooling missing or down — the multiplexer absent, the fleet manager unreachable */
  | 'unavailable';

/** Duplicate/conflict on spawn — distinct from operational failures so
 *  callers can tell "already running" apart from "backend broken". */
export class SpawnError extends Error {
  override name = 'SpawnError';
  /** assigned in the body — parameter properties don't survive node's
   *  strip-only TS mode, and this file is spawned as a subprocess */
  readonly kind: SpawnErrorKind;
  /** Which cap lane refused when kind === 'cap' — 'provider_cap' for
   *  the account-wide provider lane (spec bro-x601l), absent on the
   *  repo-local kind/worker/budget lanes. The same token the message
   *  carries, as a FIELD: a classifier branches on structure instead
   *  of re-parsing the formatted text. The message keeps the token for
   *  the string-only surfaces (the wire's rate class, hook verdicts). */
  readonly capCause?: 'provider_cap';
  constructor(message: string, kind: SpawnErrorKind = 'conflict', capCause?: 'provider_cap') {
    super(message);
    this.kind = kind;
    this.capCause = capCause;
  }
}

export class AgentNotFound extends Error {
  override name = 'AgentNotFound';
}

// --- agentId registry ----------------------------------------------------------

/** One agents.json entry — molStep → handle. Connector-private fields
 *  (pid, exitStatus, log, worktree, stopped) ride along untyped.
 *  `provider`/`model`/`acpSessionId` are typed because they carry the
 *  fleet's provenance contract (spec bro-5hx1.1), not a backend's
 *  bookkeeping — `acpSessionId` is written by the acp driver AFTER
 *  session/new, proving which protocol session ran the prompt. */
export interface AgentRegistryEntry {
  agentId: string;
  backend: string;
  spawnedAt: string;
  provider?: string;
  /** Opaque account identity; legacy rows fall back to provider. */
  account?: string;
  leaseKey?: string;
  leaseToken?: string;
  leaseRecord?: Lease;
  observedAt?: string;
  model?: string;
  acpSessionId?: string;
  /** Session-kind lane the run was admitted under — written at spawn so
   *  status/debug can see which session quota a live agent consumes. */
  sessionKind?: string;
  /** Routing lane the run resolved to (fleet.routing class) — same
   *  provenance role as provider/model (spec bro-1x7p). */
  class?: string;
  /** The fleet.matrix lane the run routed to (enforce pick's row
   *  name — spec bro-v0pvd.1.1); absent on shadow/unrouted entries. */
  matrix?: string;
  /** The chain position the routed run was admitted at — the resume
   *  point the next chain walk reads when the chain repeats this
   *  provider (spec bro-1x7p). Absent on unrouted entries. */
  routeIndex?: number;
  /** agentId of the delegating agent (spec bro-z8tng) — same
   *  provenance role as provider/model; absent on direct spawns. */
  delegatedBy?: string;
  /** Per-attempt token minted at commitSpawn — names the attempt's
   *  artifacts (`<agentId>.<runId>.{handle,go,exit}`, spec
   *  bro-l8c4f.5). A respawn mints a fresh one; entries written before
   *  the handshake contract carry none. */
  runId?: string;
  /** Pipeline provenance (spec bro-7d5nb §traceability) — the formula
   *  the run was admitted under (id + sha256 over its raw bytes), the
   *  stage that produced the spawn, and the session the run attests
   *  (the pinned BRO_SESSION_ID value). Snake_case on purpose: these
   *  are the spec's wire names, shared with the journal's `formula_sha`
   *  rows, so every stamped surface speaks one vocabulary. Absent on
   *  non-pipeline spawns. */
  formula?: string;
  formula_sha?: string;
  session_id?: string;
  pipeline_stage?: string;
  /** Exit-harvest learn/retro verdict (spec bro-xkv42.2) — written once
   *  per run at exit classification; commitSpawn clears it on respawn
   *  like cause/resetAt. */
  learnCheck?: AgentLearnCheck;
  /** The evidence that satisfied the check, or the skip reason —
   *  absent on 'miss'. */
  learnEvidence?: string;
  /** The beads store dir the run was pinned to at spawn
   *  (SpawnSpec.beadsDir) — the exit-harvest learn check reads THIS
   *  store, not whatever beadsDir(dir) resolves, so a --beads-dir or
   *  env-pinned spawn is checked where its worker actually wrote
   *  (spec bro-xkv42.2). Absent on pre-storeDir entries — the check
   *  falls back to beadsDir(dir). */
  storeDir?: string;
  /** Spawn edge (spec bro-w1i Route 2) — the parent session key, the
   *  session plane and the trace the spawn handed down. Written at
   *  commitSpawn; hook ingest back-fills the session row's
   *  parent_sid/parent_host/origin/trace_id from it (COALESCE) once the
   *  worker's own hooks land. The child's native sid is unknown at
   *  spawn, so the edge waits here instead of splitting ancestry and
   *  activity across two rows. */
  parentSid?: string;
  parentHost?: string;
  origin?: SessionOrigin;
  traceId?: string;
  [key: string]: unknown;
}

/** A spawn→exit under this line proves nothing but the wall — no real
 *  work could have happened in the window (spec bro-9eeld). */
export const INSTANT_DEATH_MS = 60_000;
/** The instant-death ramp: the wait added over the provider's word
 *  doubles per consecutive fast rate death — 30s, 60s, 120s… capped. */
export const RATE_BACKOFF_BASE_MS = 30_000;
export const RATE_BACKOFF_CAP_MS = 30 * 60_000;

/** The first instant-rate-death backoff unit. BRO_RATE_BACKOFF_BASE_MS
 *  is the operator/test escape hatch; invalid input fails loud rather
 *  than silently discarding the wall-protection ramp. */
export function rateBackoffBaseMs(): number {
  const raw = process.env.BRO_RATE_BACKOFF_BASE_MS;
  if (raw === undefined) return RATE_BACKOFF_BASE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`BRO_RATE_BACKOFF_BASE_MS must be a positive millisecond number, got "${raw}"`);
  }
  return n;
}

/** The recorded hold after a rate_limited death (spec bro-9eeld). A run
 *  dead inside INSTANT_DEATH_MS of spawn proves the last-reported mark
 *  undershot — consecutive instant deaths escalate the added wait
 *  (`RATE_BACKOFF_BASE_MS · 2^(streak-1)`, capped) over
 *  `max(reported, exitAt)`, so a stale mark escalates from the death
 *  itself. Every slower death did real work and clears the streak;
 *  `rateStreak` survives respawns on the registry entry — it is the
 *  step's wall history, not one run's. A death with no reported reset
 *  stays indefinite — the `bro agents down` escape is that wall's
 *  contract. `exitAt` is the .exit file's mtime — the honest death
 *  stamp a late lazy read cannot inflate. */
export function rateDeathBackoff(
  entry: { spawnedAt?: unknown; rateStreak?: unknown },
  cause: AgentCause,
  resetAt: string | undefined,
  exitAt: number
): { streak: number; resetAt: string | undefined } {
  const spawned = typeof entry.spawnedAt === 'string' ? Date.parse(entry.spawnedAt) : Number.NaN;
  const prev = typeof entry.rateStreak === 'number' ? entry.rateStreak : 0;
  // a negative span is not an instant death — a skewed exit stamp or a
  // spawn stamp written after the fact must not fabricate backoff
  const fast =
    cause === 'rate_limited' &&
    Number.isFinite(spawned) &&
    exitAt - spawned >= 0 &&
    exitAt - spawned < INSTANT_DEATH_MS;
  if (!fast) {
    return { streak: 0, resetAt };
  }
  const streak = prev + 1;
  if (resetAt === undefined) {
    return { streak, resetAt };
  }
  const extra = Math.min(rateBackoffBaseMs() * 2 ** (streak - 1), RATE_BACKOFF_CAP_MS);
  const reported = Date.parse(resetAt);
  const base = Number.isNaN(reported) ? exitAt : Math.max(reported, exitAt);
  return { streak, resetAt: toIso(base + extra) ?? resetAt };
}

/** Whether the entry's recorded cause still forbids respawn — a
 *  `rate_limited` death blocks until the provider's `resetAt` passes,
 *  or indefinitely when none was reported; `quota` is an account wall
 *  and holds until the operator clears it whatever resetAt says.
 *  `stopped` lifts it: `bro agents down` is the manual clear. */
export function agentEntryBlocked(entry: AgentRegistryEntry, now = Date.now()): boolean {
  if (entry.stopped === true) {
    return false;
  }
  if (entry.cause === 'quota') {
    return true;
  }
  if (entry.cause !== 'rate_limited') {
    return false;
  }
  const reset = typeof entry.resetAt === 'string' ? Date.parse(entry.resetAt) : Number.NaN;
  return Number.isNaN(reset) || reset > now;
}

/** `<git-common-dir>/bro/agents.json` — shared across linked worktrees,
 *  same anchor as the hooks markers and stack edges. */
export function agentRegistryPath(dir: string): string | null {
  // bounded like every sync probe — a stalled git (hung mount, dead
  // credential helper) must not freeze a read surface that walks many
  // cwds; a timeout reads as "no registry", the bead stays unresolved
  const r = gitTry(
    ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    GIT_SYNC_PROBE_TIMEOUT_MS
  );
  const common = r.code === 0 ? r.out.trim() : '';
  return common === '' ? null : join(common, 'bro', 'agents.json');
}

export function readAgentRegistry(dir: string): Record<string, AgentRegistryEntry> {
  const path = agentRegistryPath(dir);
  if (!path) {
    return {};
  }
  return readAgentRegistryFile(path);
}

/** Async registry path — probe sweeps use the bounded async git twin so
 *  machine-wide enumeration never serializes behind spawnSync. */
export async function agentRegistryPathAsync(dir: string): Promise<string | null> {
  // Registry identity must follow the worktree's CURRENT repository, not a
  // path-only positive cache entry: a retargeted/replaced worktree path can
  // otherwise read the previous owner's agents.json for the cache TTL. The
  // probe is still bounded and async; it simply re-resolves on every read.
  const common = await gitCommonDirAsync(dir, GIT_SYNC_PROBE_TIMEOUT_MS, { cache: false });
  return common === null ? null : join(common, 'bro', 'agents.json');
}

/** Async readAgentRegistry — genuine fs/promises IO at the edge, not a
 *  promise wrapper around the sync probe path. */
export async function readAgentRegistryAsync(
  dir: string
): Promise<Record<string, AgentRegistryEntry>> {
  const path = await agentRegistryPathAsync(dir);
  if (path === null) {
    return {};
  }
  return readAgentRegistryFileAsync(path);
}

/** Parse the registry document once for both IO twins. Entries with no
 *  agentId/backend are torn writes — drop rather than let them masquerade
 *  as live agents in dedup. */
const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

function registryEntry(value: unknown): AgentRegistryEntry | undefined {
  if (typeof value !== 'object') return undefined;
  if (value === null) return undefined;
  if (Array.isArray(value)) return undefined;
  const ent = value as { agentId?: unknown; backend?: unknown };
  if (!nonEmptyString(ent.agentId)) return undefined;
  if (!nonEmptyString(ent.backend)) return undefined;
  return value as AgentRegistryEntry;
}

function parseAgentRegistryDocument(text: string): Record<string, AgentRegistryEntry> {
  const v = JSON.parse(text) as unknown;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new SyntaxError('agents.json must contain an object');
  }
  const entries: [string, AgentRegistryEntry][] = [];
  for (const [key, value] of Object.entries(v)) {
    const ent = registryEntry(value);
    if (ent !== undefined) entries.push([key, ent]);
  }
  return Object.fromEntries(entries);
}

/** Read the registry at a KNOWN path — no git probe. Callers that
 *  already resolved (or must distinguish) the path use this: an
 *  unresolvable agentRegistryPath can then answer "unverifiable"
 *  instead of being flattened into the empty registry a failed probe
 *  would fake (the tmp sweep's orphan verdict needs the difference —
 *  'unknown' keeps a live worker's pinned root, 'free' rmdir's it). */
export function readAgentRegistryFile(path: string): Record<string, AgentRegistryEntry> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is agentRegistryPath's git-common-derived agents.json or an explicit caller-owned registry path
    return parseAgentRegistryDocument(readFileSync(path, 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }
    // corruption/EACCES/EIO is degradation, not emptiness — a silent {}
    // lets a read-modify-write discard every known agent and lets a
    // reaper orphan every home file (bro-f6zp review)
    throw err;
  }
}

/** Async twin of readAgentRegistryFile — the same degradation rules with
 *  non-blocking file IO. */
export async function readAgentRegistryFileAsync(
  path: string
): Promise<Record<string, AgentRegistryEntry>> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is agentRegistryPathAsync's git-common-derived agents.json or an explicit caller-owned registry path, same trust boundary as the sync twin
    return parseAgentRegistryDocument(await readFile(path, 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

/** tmp+rename — readers never see a half-written registry. */
export function writeAgentRegistry(dir: string, reg: Record<string, AgentRegistryEntry>): void {
  const path = agentRegistryPath(dir);
  if (!path) {
    throw new Error('no git common dir — cannot write agents.json');
  }
  mkdirSync(dirname(path), { recursive: true });
  // pid+random — a tmp name a crashed writer's leftover can't collide with
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(reg, null, 2)}\n`);
  renameSync(tmp, path);
}

// --- registry lock ---------------------------------------------------------------

/** Advisory inter-process lock on `<agents.json>.lock` — serializes
 *  registry read-modify-write across bro processes: without it two
 *  spawns both read the pre-write state and the loser's patch is
 *  silently dropped. Mechanics live in filelock.ts — liveness-proven
 *  steal for dead holders, an abandoned bound for live ones, atomic
 *  publish, and exit-hook release. Returns the release. */
export function acquireAgentRegistryLock(dir: string, opts: { waitMs?: number } = {}): () => void {
  const path = agentRegistryPath(dir);
  if (!path) {
    throw new Error('no git common dir — cannot lock agents.json');
  }
  return acquireFileLock(`${path}.lock`, {
    label: 'agents.json lock',
    waitMs: opts.waitMs,
  });
}

/** Reentrancy count for `withAgentRegistryLock` — >0 means the caller
 *  is inside a registry critical section. Callers holding store-probe
 *  budgets (the learn/retro exit check) read this to defer work that
 *  would stall every other spawn behind slow `bd` calls. */
let registryLockDepth = 0;
export function agentRegistryLockDepth(): number {
  return registryLockDepth;
}

/** Run `fn` under the registry lock. Sync-only on purpose — an async
 *  fn would release-and-reattach semantics nobody needs here; the
 *  native spawn section is synchronous top to bottom. */
export function withAgentRegistryLock<T>(dir: string, fn: () => T): T {
  const release = acquireAgentRegistryLock(dir);
  registryLockDepth += 1;
  try {
    return fn();
  } finally {
    registryLockDepth -= 1;
    release();
  }
}

/** Read-modify-write one molStep entry; `patch` merges over the existing
 *  entry (or over {agentId, backend, spawnedAt} when absent). */
export function patchAgentRegistry(
  dir: string,
  molStep: string,
  patch: Partial<AgentRegistryEntry>
): AgentRegistryEntry {
  return withAgentRegistryLock(dir, () => {
    const reg = readAgentRegistry(dir);
    const cur = reg[molStep] ?? { agentId: '', backend: '', spawnedAt: '' };
    const next = { ...cur, ...patch };
    // the manual clear covers the retained `attempts` too — a superseded
    // death must stay cleared with its entry (spec bro-1x7p), otherwise a
    // shallow top-level stamp leaves the old record walling its provider
    if (patch.stopped === true && Array.isArray(next.attempts)) {
      next.attempts = (next.attempts as unknown[]).map(a =>
        a !== null && typeof a === 'object' ? { ...a, stopped: true } : a
      );
    }
    reg[molStep] = next;
    writeAgentRegistry(dir, reg);
    return next;
  });
}

/** Conditional read-modify-write — `patch` lands only while `onlyIf`
 *  still accepts the CURRENT entry, all under the one registry lock.
 *  This is the patch-shaped CAS twin of `removeAgentRegistryEntries`'s
 *  `expected`: a caller settling a failed attempt must never rewrite a
 *  row a parallel respawn replaced between its probe and its write —
 *  the check and the write are one critical section here. Returns the
 *  patched entry, or undefined when the predicate refused. */
export function patchAgentRegistryIf(
  dir: string,
  molStep: string,
  patch: Partial<AgentRegistryEntry>,
  onlyIf: (cur: AgentRegistryEntry | undefined) => boolean
): AgentRegistryEntry | undefined {
  return withAgentRegistryLock(dir, () => {
    const reg = readAgentRegistry(dir);
    const cur = reg[molStep];
    if (!onlyIf(cur)) {
      return undefined;
    }
    const next = { ...(cur ?? { agentId: '', backend: '', spawnedAt: '' }), ...patch };
    if (patch.stopped === true && Array.isArray(next.attempts)) {
      next.attempts = (next.attempts as unknown[]).map(a =>
        a !== null && typeof a === 'object' ? { ...a, stopped: true } : a
      );
    }
    reg[molStep] = next;
    writeAgentRegistry(dir, reg);
    return next;
  });
}

/** Remove entries by molStep key — the prune path for terminal
 *  records (the caller decides which states are reapable; this only
 *  guarantees the same lock+atomic-write discipline as a patch).
 *  `expected` pins the observed entry: a respawn between the caller's
 *  status snapshot and this removal rewrites agentId/spawnedAt/pid, and
 *  a changed entry is a different agent whose state was never verified
 *  — it stays. Returns the keys that were actually present and removed. */
export function removeAgentRegistryEntries(
  dir: string,
  molSteps: string[],
  expected?: ReadonlyMap<string, Partial<Pick<AgentRegistryEntry, 'agentId' | 'spawnedAt' | 'pid'>>>
): string[] {
  return withAgentRegistryLock(dir, () => {
    const reg = readAgentRegistry(dir);
    const removed: string[] = [];
    for (const k of molSteps) {
      const cur = reg[k];
      if (cur === undefined) {
        continue;
      }
      const seen = expected?.get(k);
      if (
        seen !== undefined &&
        (cur.agentId !== seen.agentId || cur.spawnedAt !== seen.spawnedAt || cur.pid !== seen.pid)
      ) {
        continue;
      }
      delete reg[k];
      removed.push(k);
    }
    if (removed.length > 0) {
      writeAgentRegistry(dir, reg);
    }
    return removed;
  });
}

/** Fresh id for a molStep's first spawn — respawns reuse the registry
 *  entry's id instead of minting again. */
export function mintAgentId(backend: string): string {
  return `${backend}-${randomBytes(4).toString('hex')}`;
}

/** Fresh attempt id — minted on EVERY spawn (respawns included): it
 *  scopes the attempt's artifacts (`<agentId>.<runId>.{handle,go,exit}`)
 *  so a previous attempt's late writes land in files the live run never
 *  reads (spec bro-l8c4f.5). */
export function mintRunId(): string {
  return randomBytes(4).toString('hex');
}

/** The attempt-scoped `.exit` name — `<agentId>.<runId>.exit` for a
 *  runId'd entry, the legacy `<agentId>.exit` for entries written
 *  before the handshake contract. */
export function agentExitFileName(agentId: string, runId: string | undefined): string {
  return runId === undefined ? `${agentId}.exit` : `${agentId}.${runId}.exit`;
}

/** The entry's attempt token — undefined on pre-handshake rows, which
 *  keep the legacy `<agentId>.*` artifact names. Anything path-unsafe
 *  (a hand-edited `'../x'` or a dotted value) reads as absent so the
 *  scoped filenames it builds can never escape the agents home. */
export function entryRunId(entry: AgentRegistryEntry): string | undefined {
  return typeof entry.runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.runId)
    ? entry.runId
    : undefined;
}

/** Fresh phantom step id for an ad-hoc spawn (`bro agents run`,
 *  `bro fleet delegate --detach`; spec bro-fqen0, bro-ejblu) —
 *  `adhoc-<8hex>`, re-minted while the candidate already keys a
 *  registry entry: a blind hit would die on the live-agent conflict
 *  or respawn over a dead row this run never owned (spec bro-ejblu).
 *  The check rides the registry lock so the read can't go stale
 *  mid-verdict; the spawn's own locked prologue still revalidates, so
 *  the residual mint→spawn window degrades to the loud conflict,
 *  never a silent overwrite of a live agent. Outside a git common dir
 *  there is no registry to collide with — mint and go. `mint` is the
 *  test seam — scripted candidates force a registry hit. */
export function mintAdhocStep(
  dir: string,
  mint: () => string = () => `adhoc-${randomBytes(4).toString('hex')}`
): string {
  if (agentRegistryPath(dir) === null) {
    return mint();
  }
  return withAgentRegistryLock(dir, () => {
    const registry = readAgentRegistry(dir);
    let candidate = mint();
    while (registry[candidate] !== undefined) {
      candidate = mint();
    }
    return candidate;
  });
}

// --- shared-store claims -------------------------------------------------------

/** The store a shared-store claim addresses — BEADS_DIR-pinned via
 *  taskStoreAt so a connector claims where the spec says, not wherever
 *  cwd happens to resolve. The claim plane speaks the port's verbs;
 *  `bdAt` stays underneath as the env-pinned exec. */
function claimStore(beadsDir: string): ReturnType<typeof taskStoreAt> {
  return taskStoreAt(beadsDir);
}

/** The agent command's cli name — first token, basename'd and
 *  sanitized; 'agent' when nothing usable resolves. A fleet backend's
 *  provider label and the `Agent:` commit-trailer pin
 *  (specs/bro-fzot.md) both read it. */
export function commandCliName(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? '';
  const base = first.split('/').pop() ?? '';
  return /^[a-zA-Z][\w-]*$/.test(base) ? base : 'agent';
}

/** The molStep's molecule parent — the `parent` field, the `Molecule:`
 *  commit trailer's source. Best-effort like probeStep: a root bead or
 *  a dead store resolves nothing. */
export function stepParent(beadsDir: string, molStep: string): string | undefined {
  try {
    const parent = claimStore(beadsDir).get(molStep)?.parent;
    return typeof parent === 'string' && parent !== '' ? parent : undefined;
  } catch {
    return undefined;
  }
}

/** The molStep's claim state in the shared store — undefined when the
 *  bead doesn't exist (or the store can't answer). */
export function probeStep(
  beadsDir: string,
  molStep: string
): { status?: string; assignee?: string } | undefined {
  try {
    const row = claimStore(beadsDir).get(molStep);
    return row === undefined ? undefined : { status: row.status, assignee: row.assignee };
  } catch {
    return undefined;
  }
}

/** Store failure → 'unavailable' (503 territory), a real refusal →
 *  'conflict'. `ran:false` marks a spawn failure/timeout — the store
 *  never answered. But bd can also RUN and report its store missing;
 *  that exit is the same outage, not a claim refusal. `ran`'s absence
 *  means the error came from inside the port (JSON drift) — still a
 *  refusal of a kind, not a dead store. */
function spawnClass(err: unknown): 'conflict' | 'unavailable' {
  const e = err as { ran?: unknown; stderr?: unknown; message?: string };
  if (e.ran === false) {
    return 'unavailable';
  }
  const text = `${typeof e.message === 'string' ? e.message : ''}\n${
    typeof e.stderr === 'string' ? e.stderr : ''
  }`;
  return BD_NO_STORE.test(text) ? 'unavailable' : 'conflict';
}

/** Fresh claim — `claim()` writes the caller's actor as assignee and
 *  flips to in_progress; refused claims throw SpawnError. */
export function claimStep(beadsDir: string, molStep: string): void {
  try {
    claimStore(beadsDir).claim(molStep);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new SpawnError(`claim of ${molStep} refused — ${why}`, spawnClass(err));
  }
}

/** Respawn rebind — the dead worker's claim transfers to the new actor.
 *  Status is already in_progress; only the assignee moves. */
export function rebindStep(beadsDir: string, molStep: string, actor: string): void {
  try {
    claimStore(beadsDir).update(molStep, { assignee: actor });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new SpawnError(`rebind of ${molStep} failed — ${why}`, spawnClass(err));
  }
}

// --- config --------------------------------------------------------------------

/** bro.config.json `agents` section — per-backend knob bags
 *  (`agents.<backend>.configDir`, `agents.<backend>.command`). Only
 *  object-valued entries survive; connector selection stays in
 *  `connectors.agents`, not here. */
export const agentsSection: ConfigSection<Record<string, Record<string, unknown>>> = raw => {
  const out: Record<string, Record<string, unknown>> = {};
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (k.trim() !== '' && typeof v === 'object' && v !== null && !Array.isArray(v)) {
        out[k.trim()] = v as Record<string, unknown>;
      }
    }
  }
  return out;
};

// per-backend knob bags pass through verbatim — connector-owned keys
// (command template, configDir, env, maxBatchWorkers, …) are not
// enumerable here, so entries stay open. Literal, not `js.map` —
// routing.ts imports this module and config.ts imports routing.ts, so
// a runtime config.ts import would cycle.
agentsSection.jsonSchema = { type: 'object', additionalProperties: { type: 'object' } };
