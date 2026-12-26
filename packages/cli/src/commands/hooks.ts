/**
 * `bro hooks <event>` — agent lifecycle hooks as bro mechanics. Thin
 * `hooks.json` at the plugin root calls this; all policy lives here.
 *
 *   session-start | post-compaction | pre-compact
 *                                       rehydrate: connector probes — beads ready,
 *                                       drill frame, PR gate, debt, merge slot, work nudge
 *   prompt-submit                     connector prompt probes — drill-frame reminder;
 *                                       the review host parses its own PR URLs → act snapshot
 *   pre-tool                          connector preTool verdicts — the guard plane:
 *                                       first block vetoes the call, input overrides merge
 *   post-tool                         exec nudges: gh pr create → act gate + the
 *                                       detached trace-stamp footer (bro-7d5nb);
 *                                       merge → debt sweep;
 *                                       first mutating bro subcommand per session cites its
 *                                       governing skill (skills/<name>/SKILL.md); arms the
 *                                       stop gate for this session (bro act/drill/
 *                                       work, gh pr, git push, worktree add, bd --claim) via a
 *                                       per-session marker in .git; connector postTool probes
 *                                       run on every event — notify drains the session mailbox
 *   stop                              connector GateContributions — each system reports
 *                                       unfinished work; the hook blocks only aspects this
 *                                       session armed, ambient state is passive context
 *   permission                        auto-approve bro/bd invocations
 *   install | uninstall               (git-hook ops, not events) write/remove the
 *                                       git shims: prepare-commit-msg provenance
 *                                       (specs/bro-fzot.md) + reference-transaction
 *                                       shared-branch ref guard (specs/bro-1c78.md)
 *                                       + post-merge dep-graph freshness
 *                                       (specs/bro-sovl3.md)
 *   prepare-commit-msg                git-hook entrypoint — appends Agent/Agent-Model/
 *                                       Session/Bead/Molecule trailers to the message file
 *   reference-transaction             git-hook entrypoint — vetoes non-fast-forward
 *                                       moves of refs/heads/* by ref-mover verbs
 *                                       (reset/fetch/update-ref/branch/checkout/switch)
 *   post-merge                        git-hook entrypoint — dispatches the detached
 *   post-merge-run                      refresh worker: install (dep manifests moved in
 *                                       the merge) → build → machine patch slot
 *
 * Contract: read the event payload on stdin, print hook control JSON on
 * stdout, exit 0. Everything is best-effort — hooks only fire in bro-enabled
 * repos (bro.config.json or .beads/ walking up) and every connector probe is
 * fail-open so a missing bd/gh or a dead network can never stall the session.
 * `BRO_HOOKS=0` marks the tree a machine backend (the acp provider pins it on
 * spawned agents — spec bro-ddksm): session events no-op; installed git-hook
 * events are unaffected.
 *
 * Cursor's stdin (`cursor_version` / `hook_event_name`) is translated at
 * this edge: `conversation_id` → session id, `loop_count > 0` →
 * `stop_hook_active`, successful `postToolUse` → `tool_response.success`.
 * Stdout becomes `additional_context`, `followup_message`, or `permission`.
 * Cloud agents do not fire sessionStart, so the first Cursor prompt
 * rehydrates once; preCompact clears that mark.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync as nodeAppendFileSync,
  existsSync as nodeExistsSync,
  linkSync as nodeLinkSync,
  mkdirSync as nodeMkdirSync,
  readFileSync as nodeReadFileSync,
  readdirSync as nodeReaddirSync,
  renameSync as nodeRenameSync,
  rmSync,
  statSync as nodeStatSync,
  writeFileSync as nodeWriteFileSync,
  writeSync,
} from 'node:fs';
import type { Stats, WriteFileOptions } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as nodeSetTimeout } from 'node:timers';
import {
  acquireFileLock,
  appendSessionInbox,
  claimsFacade,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  gitTry,
  hasHelpFlag,
  isMode,
  ledgerFacade,
  loadConfig,
  modeFilePath,
  parallelWorkProbe,
  parseModeCommand,
  postToolLines,
  preToolVerdicts,
  promptContextLines,
  readModeSnapshot,
  repoOptedIn,
  sessionMode,
  sessionProject,
  sessionSnapshotProject,
  sessionStartProbe,
  snapshotModeDir,
  stopGateContributions,
  unrefPendingChildren,
  withFileLock,
  writeModeFile,
  GUARD_EVENTS,
  MODE_SNAPSHOT_EVENTS,
  type ClaimFacade,
  type ClaimRow,
  type ConnectorCtx,
  type GateContribution,
  type GuardEvent,
  type Mode,
  type ModeSnapshotEvent,
  type PreToolVerdict,
  type ProbeReporter,
  type ProbeResult,
  type ProbeTiming,
} from '@broject/core';
import { hookHostOf } from '../hook-host.ts';
import { deadSignature } from './dead-sig.ts';
import {
  agentOwner,
  CHECKOUT_DETAIL_PREFIX,
  markerLive,
  markerOwner,
  ownerTag,
} from '@broject/rig';
import {
  acquireOrchestratorRole,
  orchestratorRoleHeldBy,
  releaseOrchestratorRole,
} from './orchestrator-role.ts';
import { emitHook } from '@broject/otel';
import type { GuardConfig, GuardJudgeInput, GuardRun } from '@broject/guard';
// .guard config resolves through core's loadConfig with the guard
// package's own section schema — NOT loadBroConfig from ../plugins.ts,
// whose import evaluates the whole PLUGINS registry on every hook event
// (review #9, specs/bro-36sx7.7.md)
import type { InstallResult } from './githooks.ts';
import { sessionCapRefusalForHook } from './session-cap.ts';
import {
  classifyArmCommands,
  classifyExecCommand,
  shellCommandSegments,
  type GateAspect,
} from './hook-command-classifiers.ts';
export {
  classifyArmCommand,
  classifyArmCommands,
  classifyExecCommand,
  type GateAspect,
} from './hook-command-classifiers.ts';
import type { MatchContext } from '@broject/learn';
import { HOOK_DISPATCH_ERR } from './hook-signal.ts';
import { adapterEmitBegin } from './hook-emit.ts';
import { drainHookSpool } from '@broject/core';
import {
  CURSOR_HYDRATED_SKILL,
  cursorStopIgnored,
  cursorToHookInput,
  cursorWorkspaceRoots,
  isCursorHookPayload,
  toCursorHookOutput,
} from '../cursor-hook.ts';
import { deriveToolSuccess } from '../host-matrix.ts';
import {
  actOwnershipVerbsInCommand,
  cachedOpenPrForBranch,
  claimActResolutions,
  gitPushTargetsCurrentBranch,
  gitPushRemoteEvidence,
  gitPushWorkingDir,
  gitRepoForRemote,
  recordActExecution,
  takeActExecution,
} from './act-ownership.ts';

/** Explicit operator help for the hidden lifecycle plane. A bare
 *  `bro hooks` is the launcher capability probe and must stay silent, so
 *  discoverability lives behind the standard help spellings only. */
const HOOKS_USAGE = `bro hooks — agent lifecycle hook plumbing (hidden)

Usage:
  bro hooks <event>                    dispatch one host lifecycle event: JSON stdin → control JSON stdout
  bro hooks install|uninstall          write/remove the git-hook shims
  bro hooks perf [--session <id>] [--json]
                                       hook + command latency report
  bro hooks status [--since <dur>] [--json]
                                       launcher spool health report
  bro hooks --help                     this text

Lifecycle events:
  session-start post-compaction pre-compact prompt-submit pre-tool post-tool stop permission

Git-hook and worker entrypoints:
  prepare-commit-msg reference-transaction post-merge post-merge-run snapshot-render

Contract:
  Hooks are silent by design: lifecycle events exit 0, write only hook-control
  JSON on stdout, and fail open. Unknown events are forward-compatible no-ops.
  A bare \`bro hooks\` is the launcher capability probe and stays silent.

Surface:
  This command is hidden plumbing for agent hosts. \`bro telemetry\` is the
  visible operator alias for \`bro hooks perf\`; root help therefore renders it
  as \`telemetry→hooks perf\`. Use \`bro fleet telemetry\` for the grouped spelling.`;

// --- hook filesystem boundary -------------------------------------------------
//
// Hooks are filesystem mechanics: marker, journal, cache, and guard-coverage
// paths are dynamic by design. Their provenance is narrow — bro-owned state
// below the repository's common git dir with session/skill names normalized to
// `[\w.-]`, directory entries re-joined beneath the scanned dir, plus trusted
// local process/plugin paths supplied by the host or operator. The scanner
// cannot prove that chain, so the justified non-literal seams live here once
// instead of being repeated across every marker and journal mutation. These
// helpers are intentionally private to this entrypoint, not a general-purpose
// filesystem API.

function readHookText(path: string | number, encoding: 'utf8'): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: bro-owned local state path or the explicit stdin descriptor
  return nodeReadFileSync(path, encoding);
}

function readHookDir(path: string): string[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: scans only bro-owned local state directories
  return nodeReaddirSync(path);
}

function statHookPath(path: string): Stats {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: stats only bro-owned local state files
  return nodeStatSync(path);
}

function hookPathExists(path: string): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: existence probe on a bro-owned state file or trusted local executable path
  return nodeExistsSync(path);
}

function mkdirHookPath(path: string, options: { recursive: true }): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: creates only bro-owned local state directories
  nodeMkdirSync(path, options);
}

function writeHookFile(path: string, data: string, options?: WriteFileOptions): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: writes only bro-owned local state files
  nodeWriteFileSync(path, data, options);
}

function appendHookFile(path: string, data: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: appends only bro-owned local journal files
  nodeAppendFileSync(path, data);
}

function renameHookFile(oldPath: string, newPath: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: atomic rename within bro-owned local state directories
  nodeRenameSync(oldPath, newPath);
}

function linkHookFile(existingPath: string, newPath: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- hook boundary: atomic restore within bro-owned local state directories
  nodeLinkSync(existingPath, newPath);
}

// Lazy-loaded heavy deps to cut hook startup time
// (@broject/guard is imported inline in guardLines — runGuards and
// guardSection ride the same module instance)
const lazyAppendRow = async () => (await import('@broject/judge')).appendRow;
const lazyJudgeConfig = async () => (await import('@broject/judge')).judgeConfig;
const lazyJudgeFacade = async () => (await import('@broject/judge')).judgeFacade;
const lazyOtelSpan = async () => (await import('@broject/providers')).otelSpan;
const lazyLearn = async () => import('@broject/learn');
const lazyGithooks = async () => import('./githooks.ts');
const lazyGoal = async () => import('./goal.ts');
const lazyHeartbeat = async () => import('./watch-heartbeat.ts');
const lazyGuardProbes = async () => import('../guard-probes.ts');
const lazyWasteGuard = async () => import('./waste-guard.ts');
const lazyPostMerge = async () => import('./postmerge.ts');
const lazyTrace = async () => import('./trace.ts');
const lazyTraceResolve = async () => import('./trace-resolve.ts');
const lazyStackPublish = async () => import('./stack-publish.ts');
const lazyRefguard = async () => import('./refguard.ts');
const lazyDeadloop = async () => import('./deadloop.ts');
const lazyHookSpool = async () => import('./hook-spool.ts');
const lazyModeSnapshots = async () => import('./mode-snapshots.ts');

interface HookInput {
  tool_name?: unknown;
  /** The client's id for this tool call — the two hook events of ONE
   *  call (a pre-tool and a permission request) share it, and the
   *  guard's slot claim is keyed by it (spec bro-bww9v). */
  tool_use_id?: unknown;
  tool_input?: {
    command?: unknown;
    file_path?: unknown;
    path?: unknown;
    files?: unknown;
  } | null;
  tool_response?: { success?: unknown } | null;
  /** The firing event verbatim — Claude requires emitted
   *  `hookSpecificOutput.hookEventName` to match it (PostToolUse and
   *  PostToolUseFailure reach the same bro event). */
  hook_event_name?: unknown;
  prompt?: unknown;
  stop_hook_active?: unknown;
  session_id?: unknown;
}

/** A repo opts in to bro hooks with any bro.config.* file or a .beads/
 *  dir — the local layer counts too (spec: specs/bro-9vmx.md). Shared
 *  with pi's spawn gate via core's repoOptedIn so the two never drift. */
const broEnabled = repoOptedIn;

function readRaw(): unknown {
  try {
    return JSON.parse(readHookText(0, 'utf8')) as unknown;
  } catch {
    return {};
  }
}

function asHookInput(raw: unknown): HookInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  return raw as HookInput;
}

/** Set for the life of this process when stdin is a Cursor payload.
 * Each hook invocation is its own process. */
let cursorClient = false;

let permissionAnswerEmitted = false;

/** Codex adds `turn_id` to every hook payload. Devin and Claude do not,
 * so permission and pre-tool answers stay on their legacy shapes unless
 * this is set. */
let codexClient = false;

/** The firing session's resolved mode (specs/bro-izpyk.2.md) — set once
 *  per hook invocation in runHooksCommand: mode file > `modes.default`
 *  > `observe`. `undefined` outside the dispatch path (library callers
 *  like the acp proxy) means unrestricted — every probe runs, today's
 *  behavior. `observe` is the cheapest resolved value, never absent. */
let hookMode: Mode | undefined;

/** The firing session's host — hookHostOf's answer, resolved alongside
 *  hookMode so `bro mode` command binding writes the same file run.sh
 *  gated on. */
let hookHost: string | undefined;

/** The session repo's project id, resolved lazily on first snapshot
 *  need — sessionProject runs git probes, so it must not pay on events
 *  that never touch snapshots. `null` caches "unresolvable". */

function emit(out: unknown): void {
  const payload = cursorClient ? toCursorHookOutput(out) : out;
  const line = `${JSON.stringify(payload)}\n`;
  emitBytesTotal += Buffer.byteLength(line);
  // synchronous — the answer must be on the wire before whatever
  // blocking I/O follows it (the deadline flush, exit); a buffered
  // write only queues behind it. The stream fallback covers a closed
  // or non-fd stdout.
  try {
    writeSync(1, line);
  } catch {
    try {
      process.stdout.write(line);
    } catch {
      // stdout is gone — nothing left to answer through
    }
  }
}

function isAbsoluteProject(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

/** Cursor plugin hooks run with cwd = the open folder, which is not
 * always the workspace root. Prefer `CURSOR_PROJECT_DIR`, then cwd,
 * then `workspace_roots` — the first absolute path that walks up to a
 * bro-enabled repo. Non-Cursor hosts keep the Devin/cwd rule. */
function hookProjectDir(raw: unknown): string {
  if (!cursorClient) {
    return process.env.DEVIN_PROJECT_DIR ?? process.cwd();
  }
  const candidates = [process.env.CURSOR_PROJECT_DIR, process.cwd(), ...cursorWorkspaceRoots(raw)];
  for (const c of candidates) {
    if (c && isAbsoluteProject(c) && broEnabled(c)) {
      return c;
    }
  }
  return process.env.DEVIN_PROJECT_DIR ?? process.cwd();
}

function context(event: string, text: string): void {
  emit({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}

const CODEX_INSTRUCTIONS = 'plugins/codex/bro/INSTRUCTIONS.md';

/** Codex session steer. The plugin file is the source; a missing root
 *  or an unreadable file stays silent so the hook cannot fail closed. */
export function readCodexInstructions(pluginRoot: string | undefined): string | undefined {
  if (pluginRoot === undefined || !isAbsolute(pluginRoot)) {
    return undefined;
  }
  try {
    const text = readHookText(join(pluginRoot, CODEX_INSTRUCTIONS), 'utf8').trim();
    return text === '' ? undefined : text;
  } catch {
    return undefined;
  }
}

// --- pure probes (testable without gh/bd) -----------------------------------

// Command classification lives in the dependency-free hook-command-classifiers
// module so this entrypoint keeps its orchestration seams small.

/** Strip single/double-quoted spans so separators inside arguments cannot
 * fake a command position (`echo "x; gh pr merge"` is one echo, not two
 * commands). Escaped characters inside quotes do not close the span —
 * `echo "a\"; gh pr"` is still one echo. */
function unquoted(cmd: string): string {
  return cmd.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
}

// GateAspect is defined by the pure classifier module.

const NPX_FLAG_TOKEN_RE = /^--?[\w-]+(?:$|=\S)/;
const SKILL_BRO_PACKAGE_RE = /^(?:@broject\/)?bro(?:$|@[\w.:-]+$)/;
const BRO_PACKAGE_SPEC_RE = /^(?:@broject\/)?bro(?:$|@[\w.-]+$)/;
const LOWERCASE_PLUGIN_PREFIX_RE = /^([a-z]+)\b/;

/** One token in the `npx` flag run accepted by the mutation classifier.
 *  Tokens are already whitespace-split, so a nonempty `=` suffix is
 *  exactly `\S+` here. */
function isNpxFlagToken(word: string): boolean {
  return NPX_FLAG_TOKEN_RE.test(word);
}

/** The package spelling the skill classifier recognizes. Unlike the
 *  permission auto-approver this historical classifier admits ':' in the
 *  version charset; keep that behavior — its output is only a hint. */
function isSkillBroPackage(word: string | undefined): boolean {
  return word !== undefined && SKILL_BRO_PACKAGE_RE.test(word);
}

/** Lowercase plugin prefix at a word boundary. A following word character
 *  means no boundary; punctuation stays as the first byte of the rest text. */
function lowercasePluginPrefix(token: string): { plugin: string; suffix: string } | undefined {
  const m = LOWERCASE_PLUGIN_PREFIX_RE.exec(token);
  if (m === null) {
    return undefined;
  }
  const [, plugin] = m;
  return { plugin, suffix: token.slice(plugin.length) };
}

/** Resolve one shell segment to the bro plugin token and its remainder,
 *  or null when the command position is not a supported bro/npx spelling. */
function skillInvocation(words: readonly string[]): { plugin: string; rest: string } | null {
  let packageIndex = 0;
  const first = words.at(0);
  if (first !== 'bro') {
    if (first !== 'npx') {
      return null;
    }
    let index = 1;
    while (isNpxFlagToken(words.at(index) ?? '')) {
      index++;
    }
    if (!isSkillBroPackage(words.at(index))) {
      return null;
    }
    packageIndex = index;
  }
  const pluginToken = words.at(packageIndex + 1);
  if (pluginToken === undefined) {
    return null;
  }
  const parsed = lowercasePluginPrefix(pluginToken);
  if (parsed === undefined) {
    return null;
  }
  const restWords = [parsed.suffix, ...words.slice(packageIndex + 2)].filter(word => word !== '');
  return { plugin: parsed.plugin, rest: restWords.join(' ') };
}

// --- governing-skill citation ---------------------------------------------------
//
// Skills load on user triggers (/act, bro: pings) — a mid-flow
// `bro act resolve` shell call never reads the document that governs it
// (retro bro-cj0). The first mutating subcommand per session names its
// governing skill so policy reaches the point of use. Reads never cite:
// the hint exists because prose misses mutations, not because bro ran.

/** plugin name → mutating verbs (the verb is the first token after the
 *  subcommand; reads like status/list/threads are absent by design). */
const MUTATION_VERBS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['act', new Set(['resolve', 'reply', 'merge'])],
  ['drill', new Set(['down', 'up', 'distill'])],
  ['retrospect', new Set(['capture', 'record'])],
  ['debt', new Set(['collect', 'mark', 'set', 'sync'])],
  ['work', new Set(['enter', 'leave', 'prune'])],
  ['convoy', new Set(['pour', 'claim', 'done'])],
  ['spec', new Set(['new'])],
]);

/** plugin → skill where the cited name differs from argv[0] —
 *  aliases (unwind → drill) and shared skills (retrospect → wtf). */
const PLUGIN_SKILL: ReadonlyMap<string, string> = new Map([
  ['retrospect', 'wtf'],
  ['wtf', 'wtf'],
  ['unwind', 'drill'],
  ['spec', 'sdd'],
]);

/** Plugins whose bare invocation mutates — `next` claims the top bead,
 *  `loop` runs claim→agent→gate→close, `sync` writes the data ref,
 *  `unwind` is `drill up`. A listed read flag suppresses the hint. */
const BARE_MUTATIONS = new Set(['next', 'loop', 'sync', 'unwind']);
const BARE_READ_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ['next', /--list\b/],
  ['loop', /--dry-run\b/],
]);

/** Verbs that mutate only under a flag — `act wait` reads until
 *  --merge/--cleanup, `debt next` lists until --claim CAS-claims. */
const FLAG_MUTATIONS: ReadonlyMap<string, ReadonlyMap<string, RegExp>> = new Map([
  ['act', new Map([['wait', /--(?:merge|cleanup)\b/]])],
  ['debt', new Map([['next', /--claim\b/]])],
]);

/** One `bro <plugin> <verb>` invocation → the cite it earns, or null for
 *  a read. Per-plugin quirks live here so the matchAll scan stays flat:
 *  `wtf` is bare-status vs arg-capture, flag-verbs read unless their
 *  mutation flag is present, bare mutations read only under a listed flag. */
function mutationCite(
  plugin: string,
  verb: string | undefined,
  rest: string,
  cmd: string
): { plugin: string; skill: string } | null {
  const cite = { plugin, skill: PLUGIN_SKILL.get(plugin) ?? plugin };
  // `bro wtf <arg>` captures; bare `bro wtf` reports status. Quoted args
  // are stripped from `c`, so an empty rest falls back to spotting the
  // quote in the raw command — the real command position is proven.
  if (plugin === 'wtf') {
    return verb !== undefined || /wtf\s+["']/.test(cmd) ? cite : null;
  }
  const verbs = MUTATION_VERBS.get(plugin);
  if (verbs !== undefined) {
    const flagRe = FLAG_MUTATIONS.get(plugin)?.get(verb ?? '');
    const hit = flagRe ? flagRe.test(rest) : verb !== undefined && verbs.has(verb);
    return hit ? cite : null;
  }
  const bareReadFlag = BARE_READ_FLAGS.get(plugin);
  return BARE_MUTATIONS.has(plugin) && bareReadFlag?.test(rest) !== true ? cite : null;
}

/** The mutating `bro <cmd>` in a shell command → { plugin, skill } to
 *  cite, or null for reads/other tools. Command position is proven on
 *  the quote-stripped text; the verb comes from the same text (verbs are
 *  bare words — quoting only ever hides argument values). */
export function classifySkillMutation(cmd: string): { plugin: string; skill: string } | null {
  const c = unquoted(cmd);
  // chained commands may carry several bro calls — the first mutation wins
  for (const words of shellCommandSegments(c)) {
    const invocation = skillInvocation(words);
    if (invocation === null) {
      continue;
    }
    const verb = /\S+/.exec(invocation.rest)?.[0];
    const cite = mutationCite(invocation.plugin, verb, invocation.rest, cmd);
    if (cite) {
      return cite;
    }
  }
  return null;
}

/** bro/bd are the plugin's own tools — permission hooks approve them
 * outright. Chained, piped, or redirected commands are NOT self-tool calls:
 * the second stage could be anything, so it falls through to a prompt. */
export function isSelfToolCommand(cmd: string): boolean {
  if (/[;&|`$()<>\n\\]/.test(cmd)) {
    return false;
  }
  if (/^\s*(bro|bd)(\s|$)/.test(cmd)) {
    return true;
  }
  if (!/^\s*npx\b/.test(cmd)) {
    return false;
  }
  const exec = npxExecutable(cmd.trim().split(/\s+/).slice(1));
  return exec !== undefined && isBroPackageSpec(exec);
}

/** Exact npx executable-spec acceptance. ':' stays excluded from the
 *  version charset because npm protocol aliases (`bro@npm:other`) resolve
 *  to a DIFFERENT package and must fall through to a prompt, never an
 *  auto-approve. */
function isBroPackageSpec(exec: string): boolean {
  return BRO_PACKAGE_SPEC_RE.test(exec);
}

/** `-p`/`--package` in every spelling npx accepts — the package-set
 *  selector means `bro` in the argv is not necessarily what runs. */
const NPX_PACKAGE_RE = /^(?:-p|--package)(?:=|$)/;

/** Flags that take no value and change nothing about what runs —
 *  the only flags allowed between `npx` and its executable. */
const NO_VALUE_NPX_FLAGS = new Set(['-y', '--yes', '--no-install', '-q', '--quiet']);

/** The executable npx will run, or undefined when the argv says `bro`
 *  isn't it: a package override anywhere vetoes, and the first token
 *  that is not a known no-value flag must be the executable — a flag
 *  in its place can rename the run (`--call`), repoint the fetch
 *  (`--registry`), or eat the next token as its value (`--prefix`,
 *  `--cache`), so the command falls through to a prompt. */
function npxExecutable(tokens: string[]): string | undefined {
  if (tokens.some(t => NPX_PACKAGE_RE.test(t))) {
    return undefined;
  }
  const exec = tokens.find(t => !NO_VALUE_NPX_FLAGS.has(t));
  return exec !== undefined && !exec.startsWith('-') ? exec : undefined;
}

// --- session arming -----------------------------------------------------------
//
// The stop gate must never convert ambient repo state into a session
// obligation: a checkout sitting on a branch with an open PR, or a drill
// frame another session left open, is context — not this agent's work.
// post-tool records which gate aspects the session touched in
// <git-dir>/bro/hooks/<session>.<aspect>; stop only hard-blocks armed
// aspects. No session_id or no git dir → unarmed → passive (fail-open).

const MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOOK_OCCUPANCY_WAIT_MS = 500;
/** "Live" for parallel-session detection is tighter than the stop-gate
 *  TTL — a marker older than a day is residue, not a working session. */
const LIVE_SESSION_MS = 24 * 60 * 60 * 1000;

/** Markers live under the common git dir — shared across all linked
 *  worktrees of the repo, so a session in one worktree can detect work
 *  armed by a session in another. `--git-dir` would be per-worktree.
 *  `dir` is the repo the question is about — hook events pass their own
 *  project root, the ACP proxy passes the session's `session/new` cwd. */
function hooksStateDir(dir: string = process.cwd()): string | null {
  // gitCommonDir resolves the relative `.git` forms against `dir` and
  // scrubs inherited GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR — an inline
  // rev-parse would let git output (or the proxy's ambient env) point
  // marker reads/writes at a different repository's state
  const gd = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return gd !== null ? join(gd, 'bro', 'hooks') : null;
}

/** One marker file per aspect (<session>.<aspect>) — arming is a pure file
 * create with no read-modify-write, so concurrent post-tool hooks from
 * parallel tool calls cannot lose an aspect to a torn JSON rewrite. `dir`
 * is the session's repo root — hook events leave it at process.cwd(); the
 * acp proxy passes the session's `session/new` cwd (spec bro-u2eps). */
function markerPath(
  sessionId: string,
  aspect: GateAspect,
  dir: string = process.cwd()
): string | null {
  const stateDir = hooksStateDir(dir);
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  return stateDir && safe ? join(stateDir, `${safe}.${aspect}`) : null;
}

/** Aspects this session armed, or empty when no marker exists. The
 * marker dir is scanned by the `<session>.` prefix — an aspect is any
 * suffix, so connector-owned aspects (armed by external tooling that
 * writes the same marker shape) are armed without a CLI-side list.
 * Markers older than MARKER_TTL_MS count as unarmed even if on disk. */
export function readArmed(sessionId: string, repoDir: string = process.cwd()): Set<string> {
  const armed = new Set<string>();
  const dir = hooksStateDir(repoDir);
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  if (!dir || !safe) {
    return armed;
  }
  const cutoff = Date.now() - MARKER_TTL_MS;
  try {
    for (const f of readHookDir(dir)) {
      if (!f.startsWith(`${safe}.`)) {
        continue;
      }
      try {
        if (statHookPath(join(dir, f)).mtimeMs >= cutoff) {
          armed.add(f.slice(safe.length + 1));
        }
      } catch {
        // unreadable marker = unarmed aspect
      }
    }
  } catch {
    // unreadable dir = unarmed session
  }
  return armed;
}

/** Other sessions' live work-arm markers — the parallel-work signal.
 *  Markers carry `<millis> [<owner-pid> <start>]\n<detail>`; an owned
 *  marker is live while its owner pid is (idle sessions past the
 *  window stay claimed), an ownerless marker falls back to mtime
 *  within LIVE_SESSION_MS, and a 7-day-old marker is always residue. */
export function otherLiveWork(
  dir: string,
  selfId: string,
  now: number = Date.now(),
  selfOwner: { pid: number; start: string } | null = agentOwner()
): Array<{ session: string; detail: string; ageMs: number }> {
  const out: Array<{ session: string; detail: string; ageMs: number }> = [];
  let files: string[];
  try {
    files = readHookDir(dir);
  } catch {
    return out; // no marker dir yet — nothing armed
  }
  for (const f of files) {
    const m = /^([\w.-]+)\.work$/.exec(f);
    if (m === null) {
      continue;
    }
    const [, session] = m;
    if (session === selfId) {
      continue;
    }
    try {
      const path = join(dir, f);
      const st = statHookPath(path);
      const lines = readHookText(path, 'utf8').split('\n');
      if (!markerLive(lines[0], st.mtimeMs, LIVE_SESSION_MS, now)) {
        continue;
      }
      // a marker owned by THIS agent's process tree is own work under a
      // rotated session id (restart/rehydrate) — not a foreign session
      // (bro-7022c)
      const owner = markerOwner(lines[0]);
      if (
        selfOwner !== null &&
        owner !== null &&
        owner.pid === selfOwner.pid &&
        owner.start === selfOwner.start
      ) {
        continue;
      }
      const detail = lines[1]?.trim() ?? '';
      // leave/list/remove leave detail-less markers — every work-CREATING
      // command carries a detail, so '' reliably means residue, not work
      if (!detail) {
        continue;
      }
      out.push({ session, detail, ageMs: now - st.mtimeMs });
    } catch {
      // unreadable marker — skip
    }
  }
  return out;
}

function formatAge(ageMs: number): string {
  if (ageMs < 60_000) {
    return 'just now';
  }
  if (ageMs < 3_600_000) {
    return `${Math.round(ageMs / 60_000)}m ago`;
  }
  return `${Math.round(ageMs / 3_600_000)}h ago`;
}

/** Connector ctx for hook events — sessionId plus this process's
 *  agent-root owner so claim probes treat markers stamped by the same
 *  agent tree under a rotated session id as own work (bro-7022c).
 *  `dir` is the session's repo root — every probe resolves inside it.
 *  `mode` is the session's resolved mode — collectors apply each
 *  connector's `activeIn` declaration against it (specs/bro-izpyk.2.md);
 *  undefined (library callers) means unrestricted. `host` is the
 *  hook-resolved host (hookHostOf's answer, stamped by
 *  resolveHookSessionMode) — the notify connector's F4 inbox leg reads
 *  `inbox/<host>-<sid>` only when it names a proven host; undefined
 *  means no inbox drain, the mailbox `to: <sid>` path still serves. */
function hookCtx(dir: string, sessionId: string, toolUseId?: string): ConnectorCtx {
  return {
    dir,
    sessionId,
    owner: agentOwner(),
    toolUseId,
    mode: hookMode,
    ...(hookHost !== undefined ? { host: hookHost } : {}),
  };
}

/** `modes.default` from the merged config — undefined when the section
 *  is absent (the common case: observe stays implicit and no mode file
 *  is ever materialized). */
function hookModesDefault(dir: string): Mode | undefined {
  try {
    const d = loadConfig(dir).modes.default;
    return isMode(d) ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the firing session's mode once per hook invocation —
 *  file > `modes.default` > `observe` (core's sessionMode). When the
 *  file is absent but `modes.default` names a mode, the file is
 *  materialized (sync write — the cheap Tier-0 check must keep working
 *  without a config probe on every event) and the ledger projection is
 *  updated best-effort. Every failure degrades to `observe`: a mode
 *  bug must never break a host hook. */
function resolveHookSessionMode(root: string, sessionId: string, raw: unknown): void {
  hookHost = hookHostOf(process.env, raw);
  hookMode = undefined;
  try {
    const res = sessionMode({
      env: process.env,
      host: hookHost,
      sid: sessionId,
      defaultMode: hookModesDefault(root),
    });
    hookMode = res.mode;
    if (res.materialize !== undefined && res.file !== null) {
      try {
        writeModeFile(res.file, res.materialize, sessionProject(root) ?? '');
      } catch {
        // materialization is best-effort — the resolution still holds
      }
      void ledgerFacade()
        .setMode({ host: hookHost, sid: sessionId }, res.materialize)
        .catch(() => {});
    }
  } catch {
    // resolution itself failed — observe is the spec's fail-open
    // answer: passive beats activating behavior nobody asked for
    hookMode = 'observe';
  }
}

/** `bro mode <name>` typed into an agent session binds here — the CLI
 *  cannot always see session env from an agent shell, so the post-tool
 *  event carries the identity. parseModeCommand accepts only a bare
 *  `bro mode <mode|off>` invocation (no --session/--host — explicit
 *  targeting means the CLI already wrote the file). Writes the mode
 *  file + best-effort ledger projection; the mode applies from the
 *  NEXT event (this process already resolved its own).
 *
 *  `orchestrate` is exclusive per project (bro-izpyk.3): the bind
 *  acquires `role:orchestrator@<project>` first — a live foreign holder
 *  leaves the mode file UNWRITTEN and reports the conflict as a context
 *  line (the hook can't fail the tool call, but it can refuse the
 *  bind). The role claim and the mode file must agree: the claim is
 *  released only after a non-orchestrate write LANDS (a failed write
 *  leaves the old mode standing, so its role stays), and a fresh
 *  orchestrate acquire is undone when the write cannot land. Returns
 *  warning lines for the caller's context payload. */
async function bindModeCommand(cmd: string, sessionId: string, dir: string): Promise<string[]> {
  if (sessionId === '' || cmd === '') {
    return [];
  }
  const mode = parseModeCommand(cmd);
  if (mode === null || hookHost === undefined) {
    return [];
  }
  const sessionKey = { host: hookHost, sid: sessionId };
  // a re-bind of orchestrate renews a role the session may already hold —
  // snapshot that so a failed write undoes only a FRESH acquire (the
  // pre-existing claim belongs to the mode file still on disk)
  const preHeld =
    mode === 'orchestrate' ? await orchestratorRoleHeldBy({ dir, session: sessionKey }) : false;
  const refusal = await bindOrchestrateRole(mode, dir, sessionKey);
  if (refusal !== null) {
    return [refusal];
  }
  return finishModeBind(mode, dir, sessionKey, preHeld);
}

/** Write the bound mode file + ledger projection, then reconcile the
 *  role claim with what actually landed (see bindModeCommand's
 *  contract). Always resolves — a bind never fails the tool call. */
async function finishModeBind(
  mode: Mode,
  dir: string,
  sessionKey: { host: string; sid: string },
  preHeld: boolean
): Promise<string[]> {
  const file = modeFilePath(process.env, sessionKey.host, sessionKey.sid);
  const wrote = writeBoundModeFile(file, mode, dir);
  if (!wrote) {
    // the mode was not applied — undo a FRESH orchestrate acquire, and
    // release anyway when no mode file exists at all (the session then
    // resolves its default, never orchestrate, so any role claim is
    // stale). A pre-existing role stays: the old file may still say
    // orchestrate; a FAILED write on a non-orchestrate bind keeps it
    // for the same reason.
    if ((mode === 'orchestrate' && !preHeld) || (mode !== 'orchestrate' && file === null)) {
      await releaseOrchestratorRole({ dir, session: sessionKey }).catch(() => {});
    }
    return [];
  }
  if (mode !== 'orchestrate') {
    await releaseOrchestratorRole({ dir, session: sessionKey }).catch(() => {});
  }
  void ledgerFacade()
    .setMode({ host: sessionKey.host, sid: sessionKey.sid }, mode)
    .catch(() => {});
  return [];
}

/** `orchestrate` binds are exclusive per project — acquire the role
 *  claim before the mode file lands; returns the refusal line, or null
 *  when the bind may proceed (non-orchestrate modes need no acquire). */
async function bindOrchestrateRole(
  mode: Mode,
  dir: string,
  sessionKey: { host: string; sid: string }
): Promise<string | null> {
  if (mode !== 'orchestrate') {
    return null;
  }
  const agentId = process.env.BRO_AGENT_ID;
  if (agentId !== undefined && agentId !== '') {
    return 'bro mode orchestrate refused — BRO_AGENT_ID is set; spawned workers never orchestrate';
  }
  // the hook fires inside the target session — its agent pid is the
  // right liveness proof for the claim
  const role = await acquireOrchestratorRole({
    dir,
    session: sessionKey,
    opts: { ownSession: true },
  }).catch(() => ({
    ok: false as const,
    conflict: null,
  }));
  if (role.ok) {
    return null;
  }
  const c = role.conflict;
  return `bro mode orchestrate refused — the orchestrator role is held by ${
    c === undefined || c === null ? 'another session' : `${c.host}-${c.sid}`
  }; mode unchanged`;
}

/** The mode-file write half of the bind — false when no state dir
 *  resolves or the write throws; the ledger is only projected after a
 *  landed write (hooks keep reading the old file otherwise). */
function writeBoundModeFile(file: string | null, mode: Mode, dir: string): boolean {
  if (file === null) {
    return false;
  }
  try {
    writeModeFile(file, mode, hookProjectIdFor(dir) ?? '');
    return true;
  } catch {
    // binding is best-effort — and a failed write must NOT project the
    // requested mode into the ledger: hooks keep reading the old file,
    // so the ledger would claim a mode nothing runs
    return false;
  }
}

/** The session repo's project id for snapshot paths. */
function hookProjectIdFor(dir: string): string | null {
  try {
    return sessionSnapshotProject(dir) ?? null;
  } catch {
    return null;
  }
}

/** cliEvent → snapshot event file — prompt-submit's cursor-hydrate leg
 *  reuses the session-start snapshot (same probe set, same content). */
function snapshotEventFor(cliEvent: string): ModeSnapshotEvent | undefined {
  if (cliEvent === 'prompt-submit') {
    return 'session-start';
  }
  return (MODE_SNAPSHOT_EVENTS as readonly string[]).includes(cliEvent)
    ? (cliEvent as ModeSnapshotEvent)
    : undefined;
}

/** Throttled detached snapshot render — a mode-active session whose
 *  snapshot missed or went stale re-renders for next time without
 *  paying the sweep on THIS event's critical path. Every hook event is
 *  a fresh process, so the throttle cursor is a `.spawned` file inside
 *  the mode dir — its mtime bounds respawns to one per
 *  SNAPSHOT_SPAWN_MIN_MS per (project, mode) across ALL hook processes. */
const SNAPSHOT_SPAWN_MIN_MS = 60_000;

/** Tier-1 snapshot lines for a rehydrate event (specs/bro-izpyk.2.md):
 *  a mode-active session reads the pre-rendered sessionStart sweep when
 *  the stamp is fresh — identical lines, zero probe cost. A miss/stale
 *  falls through to the live sweep (undefined) and queues a detached
 *  re-render for next time. The session-scoped remainder (parallel
 *  nudge, goal, heartbeat) always runs live — it is per-session by
 *  definition and cannot pre-render. */
function snapshotContextLines(dir: string, cliEvent: string): string[] | undefined {
  const snapEvent = hookMode === undefined ? undefined : snapshotEventFor(cliEvent);
  if (snapEvent === undefined || hookMode === undefined) {
    return undefined;
  }
  const project = hookProjectIdFor(dir);
  if (project === null) {
    return undefined;
  }
  const snapshot = readModeSnapshot(process.env, project, hookMode, snapEvent);
  if (snapshot === undefined) {
    maybeSpawnSnapshotRender(dir, hookMode);
    return undefined;
  }
  return snapshot === '' ? [] : snapshot.split('\n');
}

function maybeSpawnSnapshotRender(dir: string, mode: Mode): void {
  const projectId = hookProjectIdFor(dir);
  if (projectId === null || mode === 'observe') {
    return;
  }
  const entry = process.argv.at(1);
  if (entry === undefined || !hookPathExists(entry)) {
    return;
  }
  const modeDir = snapshotModeDir(process.env, projectId, mode);
  if (modeDir === null) {
    return;
  }
  const cursor = join(modeDir, '.spawned');
  const now = Date.now();
  try {
    if (now - statHookPath(cursor).mtimeMs < SNAPSHOT_SPAWN_MIN_MS) {
      return;
    }
  } catch {
    // no cursor yet — this miss spawns the render
  }
  try {
    mkdirHookPath(modeDir, { recursive: true });
    writeHookFile(cursor, `${now}\n`);
  } catch {
    // cursor is best-effort — a failed write just re-spawns next miss
  }
  try {
    const child = spawn(
      process.execPath,
      [entry, 'snapshot-render', '--dir', dir, '--mode', mode],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
  } catch {
    // a failed spawn just means the next miss re-renders live again
  }
}

/** The host client's id for this tool call — the two hook events of
 *  ONE call (a pre-tool and a permission request) share it, and a
 *  guard that budgets per call keys its slot on it. */
function callIdOf(input: HookInput): string | undefined {
  return typeof input.tool_use_id === 'string' ? input.tool_use_id : undefined;
}

/** The claims leg's resource label — `worktree:` URIs collapse to the
 *  basename for the nudge line; everything else renders verbatim. */
function claimResourceLabel(resource: string): string {
  return resource.startsWith('worktree:')
    ? `worktree ${basename(resource.slice('worktree:'.length))}`
    : resource;
}

/** Live claims → parallel-work nudge lines (bro-izpyk.10). Pure —
 *  `self` is the asking session's key plus its agent-tree owner so own
 *  session (host+sid) and own tree under a rotated sid (pid+start,
 *  the bro-7022c rule the marker leg encodes) self-exclude; `role:`
 *  claims are orchestration, not work; `skipShortSids` dedups against
 *  sessions the marker leg already printed (the marker line carries
 *  the detail + age a claim lacks). */
export function claimNudgeLines(
  rows: ClaimRow[],
  self: { host: string; sid: string; owner: { pid: number; start: string } | null },
  skipShortSids?: ReadonlySet<string>
): string[] {
  return rows
    .filter(
      row =>
        !row.resource.startsWith('role:') &&
        !(row.host === self.host && row.sid === self.sid) &&
        !(
          self.owner !== null &&
          row.pid === self.owner.pid &&
          (row.pidStart ?? '') === self.owner.start
        ) &&
        skipShortSids?.has(row.sid.slice(0, 8)) !== true
    )
    .map(row => `session ${row.sid.slice(0, 8)} claims ${claimResourceLabel(row.resource)}`);
}

/** Foreign sessions' live claims on this project — the ledger twin of
 *  the .work marker nudge (bro-izpyk.10): machine-wide, heartbeat-
 *  renewed, liveness-swept. Empty when the session can't self-exclude
 *  (no session id or unproven host — own claims must never nudge back),
 *  when the project can't be resolved — an unscoped list is machine-
 *  wide and would nudge OTHER projects' claims as work in this repo —
 *  and on any read failure: the marker leg still answers. `deps` is
 *  the test seam — production callers leave it to the module
 *  singletons (hookHost, the hookClaims facade, hookProjectIdFor). */
export async function otherLiveClaims(
  dir: string,
  sessionId: string,
  deps?: { claims?: ClaimFacade; host?: string; project?: string | null }
): Promise<ClaimRow[]> {
  try {
    const host = deps?.host ?? hookHost;
    if (sessionId === '' || !identifiedHost(host)) {
      return [];
    }
    const claims = deps?.claims ?? (hookClaims ??= claimsFacade());
    const project = deps?.project === undefined ? hookProjectIdFor(dir) : deps.project;
    if (project === null) {
      return [];
    }
    return await claims.list({ project });
  } catch {
    return [];
  }
}

/** Only a concrete host identity can safely self-exclude this session's
 * claims. Empty and sentinel host values are machine-wide, not identities. */
function identifiedHost(host: string | undefined): host is string {
  return host !== undefined && host !== '' && host !== 'unknown';
}

/** Parallel-session nudge at session start: another live session armed
 *  work here — session markers and ledger claims (bro-izpyk.10) — or a
 *  connector reports live work (claimed beads, sibling worktrees, held
 *  slots): passive context naming what's occupied, never a block. */
async function parallelLines(
  dir: string,
  sessionId: string,
  onProbe?: ProbeReporter
): Promise<ProbeResult> {
  try {
    const stateDir = hooksStateDir(dir);
    const [local, claims, work] = await Promise.all([
      Promise.resolve().then(() => {
        if (!stateDir) return [] as ReturnType<typeof otherLiveWork>;
        try {
          return otherLiveWork(stateDir, sessionId);
        } catch {
          return [] as ReturnType<typeof otherLiveWork>;
        }
      }),
      otherLiveClaims(dir, sessionId),
      parallelWorkProbe(hookCtx(dir, sessionId), onProbe),
    ]);
    // a session whose marker already landed gets the marker line — it
    // carries the detail + age the claim lacks; dedup on the short sid
    // both legs print
    const marked = new Set(local.map(w => w.session.slice(0, 8)));
    const parts = [
      ...local.map(w => {
        const on = w.detail ? ` on ${w.detail}` : '';
        return `session ${w.session.slice(0, 8)} armed work${on} (${formatAge(w.ageMs)})`;
      }),
      ...(hookHost === undefined
        ? []
        : claimNudgeLines(claims, { host: hookHost, sid: sessionId, owner: agentOwner() }, marked)),
      ...work.lines,
    ];
    if (parts.length === 0) {
      return { lines: [], settled: work.settled };
    }
    return {
      lines: [
        'parallel work detected in this repo:',
        ...parts.map(p => `  ${p}`),
        '  → for new work prefer `bro work enter <slug>` — a separate worktree, not this checkout',
      ],
      settled: work.settled,
    };
  } catch {
    // detection is passive — a probe failure must not break rehydrate,
    // but the sweep did not settle, so hydration may retry
    return { lines: [], settled: false };
  }
}

const WORKTREE_VALUE_FLAGS = new Set(['-b', '--orphan', '--lock-reason']);

/** First positional token after `worktree add|create`, skipping flags
 *  and the values of flags that take one (`-b <branch>`). */
function worktreeTarget(args: string): string {
  const toks = args.split(/\s+/);
  for (let i = 0; i < toks.length; i++) {
    const t = toks.at(i);
    if (t === undefined) {
      break;
    }
    if (!t.startsWith('-')) {
      return t;
    }
    if (WORKTREE_VALUE_FLAGS.has(t)) {
      i++;
    }
  }
  return '';
}

function taskArmDetail(c: string): string {
  // the claimed bead id — `bd update bro-x --claim`, `bro work enter bro-x`.
  // hyphenated tails stay whole: `run-dMVHOz-6w9` truncated to
  // `run-dMVHOz` arms the stop-gate on a marker nothing wrote
  // (dogfood df-agt-hooks verdict, bro-qj1jo)
  const m = /\b([a-z]+-[\w.-]+)\b/i.exec(c);
  if (m === null) {
    return '';
  }
  const [, bead] = m;
  return bead;
}

function workArmDetail(c: string): string {
  const enter = /\bwork\s+enter\s+(\w[\w.-]*)/.exec(c);
  if (enter !== null) {
    const [, slug] = enter;
    return slug;
  }
  const add = /\bworktree\s+(?:add|create)\s+/.exec(c);
  return add ? worktreeTarget(c.slice(add.index + add[0].length)) : '';
}

// verbs that take ownership of the PR's continuation (spec bro-1623) —
// a fix round, a merge, a watch, a recorded handoff. Status/threads/
// annotations/rearm inspect; `gh pr view|checks|diff` inspect. Only
// ownership verbs earn the `own:#<pr>` detail line the coverage sweep
// reads — read-only inspection creates no ownership.
const ACT_OWN_VERBS = /\bact\s+(?:wait|resolve|reply|merge|defer|handoff)\b/;
const GH_OWN_VERBS = /\bgh\s+pr\s+(?:merge|comment|edit|ready|close|reopen)\b/;

function actArmDetail(c: string): string {
  // The PR the command names — and ONLY that. The first number in the
  // command is not it: `bro act wait --interval 60` names a poll
  // interval, and a marker that claims PR #60 for it is a lie the
  // bus would act on.
  // both spellings: `bro act wait 599` and `bro act wait --pr 599`.
  // every hit counts: a compound command
  // (`bro act handoff 7 --owner x && bro act handoff 8 --clear`) acts on
  // every one of its targets, and recording only the first silently
  // uncovers the rest (coderabbit on #1846)
  // [^&|;\n] in the lazy arm — a command separator ends the match's
  // ownership context, so `--pr` never binds across segments
  const hits = [
    ...c.matchAll(
      /\bact\s+(?:status|wait|threads|resolve|reply|defer|merge|rearm|handoff)(?:\s+(\d{1,7})|\b[^&|;\n]*?--pr(?:\s+|=)(\d{1,7}))/g
    ),
  ];
  if (hits.length > 0) {
    const lines: string[] = [];
    for (const m of hits) {
      const pr = m.at(1) ?? m.at(2);
      if (pr === undefined) {
        continue;
      }
      // ownership is per-match, never per-command: in
      // `bro act handoff 7 --owner x && bro act status 8` only #7 is
      // owned — claiming #8 would hard-block a stop over work this
      // session never took on (greptile on the round-2 head)
      const own = ACT_OWN_VERBS.test(m[0]);
      lines.push(`#${pr}`);
      if (own) {
        lines.push(`own:#${pr}`);
      }
    }
    return lines.join('\n');
  }
  const gh =
    /\bgh\s+pr\s+(?:view|checks|diff|merge|comment|edit|ready|close|reopen)\s+(\d{1,7})\b/.exec(c);
  if (gh === null) {
    return '';
  }
  const [, pr] = gh;
  // a `--repo other/project` (or `-R`) command acts on a foreign PR —
  // the number must not enter THIS repo's sweep, whose coverage probe
  // would interrogate the wrong PR entirely (coderabbit on #1846).
  // The act aspect still arms; only the PR detail is omitted.
  if (/(?:^|\s)(?:--repo|-R)(?:=|\s)\S/.test(c)) {
    return '';
  }
  return GH_OWN_VERBS.test(c) ? `#${pr}\nown:#${pr}` : `#${pr}`;
}

/** What a session armed — recorded in the marker so a parallel session
 *  can name the bead/worktree it would collide with. */
export function armDetail(cmd: string, aspect: GateAspect): string {
  const c = unquoted(cmd);
  if (aspect === 'task') {
    return taskArmDetail(c);
  }
  if (aspect === 'work') {
    return workArmDetail(c);
  }
  if (aspect === 'act') {
    return actArmDetail(c);
  }
  return '';
}

/** The `checkout:<root>` detail a `.work` arm records — the session's own
 *  checkout toplevel, so a foreign reader can answer "who owns this dirty
 *  state?" (bro-bswx5). '' for other aspects and outside a repo — the
 *  prefix keeps the path out of the bare-absolute shape the janitor reads
 *  as a claimed worktree. */
function checkoutDetail(aspect: GateAspect, dir: string): string {
  if (aspect !== 'work') {
    return '';
  }
  const top = gitTry(
    ['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel'],
    GIT_SYNC_PROBE_TIMEOUT_MS
  );
  const root = top.code === 0 ? top.out.trim() : '';
  return root === '' ? '' : `${CHECKOUT_DETAIL_PREFIX}${root}`;
}

/** Record that this session touched `aspect`. Best-effort; also prunes
 * markers older than a week so stale sessions don't accumulate. `dir` is
 * the repo the marker resolves in — hook events leave it at
 * process.cwd(), the acp proxy's in-process arming passes the session
 * cwd (spec bro-u2eps). */
export function armSession(
  sessionId: string,
  aspect: GateAspect,
  detail: string = '',
  dir: string = process.cwd()
): void {
  try {
    const path = markerPath(sessionId, aspect, dir);
    if (!path) {
      return;
    }
    mkdirHookPath(dirname(path), { recursive: true });
    // line 2+ are the arming details (slug/branch/PR/bead) — accumulated
    // so a session claiming two beads keeps both
    let rest = '';
    try {
      rest = readHookText(path, 'utf8').split('\n').slice(1).join('\n');
    } catch {
      // fresh marker — no details yet
    }
    // line 1 re-stamps `<millis> [<owner-pid> <start>]` on every arm —
    // the owner pair lets readers prove the session is alive instead of
    // trusting mtime, and a resumed session must not keep its previous
    // dead owner (the marker would read as residue while it still works)
    let body = `${Date.now()}${ownerTag()}\n${rest}`;
    for (const line of [...detail.split('\n'), checkoutDetail(aspect, dir)]) {
      if (line !== '' && !body.split('\n').includes(line)) {
        body = `${body.replace(/\n?$/, '\n')}${line}\n`;
      }
    }
    // A .work arm shares the drive occupancy lock so the marker normally
    // lands before its probe or after the action (bro-qry9). The 500ms
    // wait is far below the host's 10s hook timeout; on contention, write
    // anyway, and drive's next occupancy refresh sees the marker.
    let release: () => void = () => {};
    if (aspect === 'work') {
      try {
        release = acquireFileLock(join(dirname(dirname(path)), 'agents.json.lock'), {
          waitMs: HOOK_OCCUPANCY_WAIT_MS,
          label: 'occupancy lock',
        });
      } catch {
        // held past the bound — write anyway; the marker is the record
      }
    }
    try {
      writeHookFile(path, body);
    } finally {
      release();
    }
    const cutoff = Date.now() - MARKER_TTL_MS;
    for (const f of readHookDir(dirname(path))) {
      try {
        if (statHookPath(join(dirname(path), f)).mtimeMs < cutoff) {
          rmSync(join(dirname(path), f));
        }
      } catch {
        // prune is best-effort
      }
    }
  } catch {
    // arming must never stall a session — unarmed degrades to passive context
  }
}

/** Hinted-skill markers live in a `hinted/` subdir of the hooks state
 *  dir — `readArmed` scans `<session>.*` files as gate aspects, so dedup
 *  state must not sit flat beside the arming markers. `dir` follows the
 *  same rule as markerPath: the session's repo root, not the caller's. */
function hintedPath(sessionId: string, skill: string, dir: string = process.cwd()): string | null {
  const stateDir = hooksStateDir(dir);
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  return stateDir && safe ? join(stateDir, 'hinted', `${safe}.${skill}`) : null;
}

/** Records this stop's gate hints and reports whether they differ from
 *  what the session was last told. An empty set is recorded too, so a
 *  hint that clears and later returns is shown again. Fail-open: an
 *  unreadable or unwritable marker reports a change. */
function stopHintsChanged(sessionId: string, hints: string[], dir?: string): boolean {
  const path = hintedPath(sessionId, 'stop-gate', dir);
  if (!path) {
    return hints.length > 0;
  }
  const digest = createHash('sha256').update(hints.join('\n')).digest('hex');
  try {
    if (readHookText(path, 'utf8').trim() === digest) {
      return false;
    }
  } catch {
    // no marker yet — first stop of the session
  }
  try {
    mkdirHookPath(dirname(path), { recursive: true });
    writeHookFile(path, `${digest}\n`);
  } catch {
    // dedup is best-effort — a failed marker must never stall the hook
  }
  return hints.length > 0;
}

/** Gates, not loops — each aspect's hard block goes back ONCE per
 *  session. The host drivers hold an in-memory one-shot (`gatedSession`)
 *  and a host that re-enters the same stop says so through
 *  `stop_hook_active`, but a plugin host whose hooks are one process per
 *  event (devin's hooks/run.sh) hands every stop a fresh
 *  `stop_hook_active: false` — and a blocked stop wakes the session as a
 *  NEW turn whose stop re-blocks. That ping-pong is a loop, not a gate:
 *  it burned a session's whole budget in minutes (observed 2026-11-04:
 *  11 blocks in 5 minutes, one per answered block message). So the
 *  one-shot lives HERE, in a marker beside the hint-dedup ones — and the
 *  marker is the contract for EVERY host: a `stop_hook_active` stop
 *  exits before this runs, so flag-correct hosts only reach it where
 *  their in-memory one-shot demoted anyway, or where the host process
 *  restarted — precisely the case the flag cannot cover.
 *
 *  The marker is keyed per ASPECT (`stop-gate-block.<aspect>`): an early
 *  spec or claim block must not spend the worktree gate's one shot —
 *  GATE_PRIORITY says uncommitted work is never shadowed — and loops
 *  stay bounded because each aspect blocks at most once. The first
 *  block stamps the marker, later blocks demote to a hint. Same TTL as
 *  skillHinted — a week-old marker is a new session and gets its gate
 *  back.
 *
 *  Concurrency: every claim goes through the single exclusive create
 *  (`wx`), which alone arbitrates concurrent stops. The stale-marker
 *  re-arm cannot delete-then-create — a loser of that race would unlink
 *  the winner's fresh marker and let both block — so the stale file is
 *  stolen aside with `renameSync` (one atomic op, one winner) and a
 *  marker fresher than the one we stat'd is put back (`linkSync` is
 *  atomic too, and loses cleanly to a marker armed meanwhile). Littered
 *  `.stolen.*` files expire under the hinted/ sweep's TTL. Fail-open on
 *  an unstampable session (no hooks state dir): the gate keeps its
 *  block — a rig that cannot arm aspects never reaches the block branch
 *  anyway. */
export function takeStopGateBlock(sessionId: string, aspect: string, dir?: string): boolean {
  const safeAspect = aspect.replace(/[^\w.-]/g, '_') || 'gate';
  const path = hintedPath(sessionId, `stop-gate-block.${safeAspect}`, dir);
  if (!path) {
    return true;
  }
  const now = Date.now();
  const fresh = (mtimeMs: number): boolean => mtimeMs >= now - MARKER_TTL_MS;
  try {
    if (fresh(statHookPath(path).mtimeMs)) {
      return false;
    }
    // a stale marker is a session that left and came back — re-arm by
    // stealing it aside; two re-armers cannot both win the rename, the
    // loser's ENOENT falls through to the exclusive create below
    const stolen = `${path}.stolen.${process.pid}`;
    try {
      renameHookFile(path, stolen);
      // the steal took whatever the path held — if a fresher marker
      // landed between our stat and the rename, restore it and demote:
      // the block is already spent
      if (fresh(statHookPath(stolen).mtimeMs)) {
        try {
          linkHookFile(stolen, path);
        } catch {
          // another stop armed the marker while it sat aside
        }
        rmSync(stolen, { force: true });
        return false;
      }
      rmSync(stolen, { force: true });
    } catch {
      // no steal — another re-armer beat us to the stale marker
    }
  } catch {
    // no marker yet — this aspect's first block of the session
  }
  try {
    mkdirHookPath(dirname(path), { recursive: true });
    writeHookFile(path, `${now}\n`, { flag: 'wx' });
    return true;
  } catch {
    // a concurrent stop took the block, or a stale marker could not be
    // replaced — demote either way: a gate that cannot remember it
    // already blocked must never loop
    return false;
  }
}

/** True when this session was already pointed at the skill — a marker
 *  younger than MARKER_TTL_MS counts; older re-hints (a week-old session
 *  is a new session). */
function skillHinted(sessionId: string, skill: string, dir?: string): boolean {
  const path = hintedPath(sessionId, skill, dir);
  if (!path) {
    return false;
  }
  try {
    return statHookPath(path).mtimeMs >= Date.now() - MARKER_TTL_MS;
  } catch {
    return false;
  }
}

function markSkillHinted(sessionId: string, skill: string, dir?: string): void {
  try {
    const path = hintedPath(sessionId, skill, dir);
    if (!path) {
      return;
    }
    mkdirHookPath(dirname(path), { recursive: true });
    // exclusive create — concurrent post-tool hooks in the same session
    // both see no marker; only the first write wins, the loser's EEXIST
    // skips the prune too
    try {
      writeHookFile(path, `${Date.now()}\n`, { flag: 'wx' });
    } catch {
      return;
    }
    // hinted/ sits below the dir armSession prunes, so stale markers
    // need their own sweep — same TTL, same best-effort
    const cutoff = Date.now() - MARKER_TTL_MS;
    for (const f of readHookDir(dirname(path))) {
      try {
        if (statHookPath(join(dirname(path), f)).mtimeMs < cutoff) {
          rmSync(join(dirname(path), f));
        }
      } catch {
        // prune is best-effort
      }
    }
  } catch {
    // hinting is best-effort — a failed marker must never stall the hook
  }
}

// --- session trace journal ------------------------------------------------------
//
// The learn connector's evidence plane: emitPostTool appends one JSONL
// line per event to `<git-common>/bro/hooks/trace/<session>.jsonl` —
// `{ts, tool, command?, paths?, ok}`. The journal lives in a `trace/`
// SUBDIR, never flat beside the markers: readArmed scans `<session>.*`
// files as gate aspects, so a flat `<session>.trace.jsonl` would arm a
// phantom `trace.jsonl` aspect on every post-tool event (same rule as
// `hinted/`). Fields the payload lacks stay absent from the line.

/** One trace entry from a post-tool payload — the fields each tool
 *  family actually carries (`command` on exec, `file_path`/`path` on
 *  edit/write, `files` where present). */
export function traceEntry(input: HookInput, ts: number = Date.now()): Record<string, unknown> {
  const entry: Record<string, unknown> = { ts };
  if (typeof input.tool_name === 'string' && input.tool_name !== '') {
    entry.tool = input.tool_name;
  }
  const ti = input.tool_input;
  if (typeof ti?.command === 'string') {
    entry.command = ti.command;
  }
  const paths = [
    ...(typeof ti?.file_path === 'string' ? [ti.file_path] : []),
    ...(typeof ti?.path === 'string' ? [ti.path] : []),
    ...(Array.isArray(ti?.files) ? ti.files.filter((f): f is string => typeof f === 'string') : []),
  ];
  if (paths.length > 0) {
    entry.paths = paths;
  }
  if (typeof input.tool_response?.success === 'boolean') {
    entry.ok = input.tool_response.success;
  }
  // the dead-loop identity is stamped once, at write time, by the same
  // function the gate compares with — journal-side reconstruction would
  // drift the pair and silently disarm detection. Tool-less payloads
  // carry no identity the gate could match.
  if (typeof input.tool_name === 'string' && input.tool_name !== '') {
    entry.sig = deadSignature(input);
  }
  return entry;
}

/** `<git-common>/bro/hooks/trace/<session>.jsonl` — null without a git
 *  dir or session id (untraceable events degrade to nothing). */
function traceFile(dir: string, sessionId: string): string | null {
  const stateDir = hooksStateDir(dir);
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  return stateDir && safe ? join(stateDir, 'trace', `${safe}.jsonl`) : null;
}

/** Journal bound — a long session must not grow a file every probe
 *  rereads whole. MAX_BYTES is the trim trigger, not a size cap: past
 *  it the oldest lines drop and the keep window (KEEP_LINES) stays well
 *  beyond the connector's tail read (100 lines). Entries carry no size
 *  limit, so the trimmed file can still sit above MAX_BYTES. */
const TRACE_JOURNAL_MAX_BYTES = 256 * 1024;
const TRACE_JOURNAL_KEEP_LINES = 500;

/** Append the post-tool event to this session's journal, bound it, and
 *  — only on the session's first event — prune trace files past the
 *  marker TTL. The journal shares the arming markers' per-session
 *  lifecycle, but a weekly TTL doesn't need a per-event dir scan: a new
 *  journal is the once-per-session tick that sweeps residue. Best-effort
 *  like arming: a failed append must never stall the hook. */
export function journalTrace(
  input: HookInput,
  sessionId: string,
  dir: string = process.cwd()
): void {
  try {
    const path = traceFile(dir, sessionId);
    if (!path) {
      return;
    }
    mkdirHookPath(dirname(path), { recursive: true });
    const fresh = !hookPathExists(path);
    // append + cap-check + trim is one critical section: concurrent
    // post-tool hooks are separate processes, and an append landing
    // between the snapshot read and the rewrite would be silently
    // discarded. Best-effort — a lock timeout degrades to the plain
    // append, never a stalled hook.
    const append = (): void => {
      const entry = traceEntry(input);
      // env pins are session context, not payload — spawned workers
      // carry BRO_BEAD_ID/BRO_AGENT_ID so fleet work attributes to its
      // bead; interactive sessions simply omit the fields (absent
      // fields stay absent, same rule as paths)
      if (process.env.BRO_BEAD_ID !== undefined && process.env.BRO_BEAD_ID !== '') {
        entry.bead = process.env.BRO_BEAD_ID;
      }
      if (process.env.BRO_AGENT_ID !== undefined && process.env.BRO_AGENT_ID !== '') {
        entry.agent = process.env.BRO_AGENT_ID;
      }
      appendHookFile(path, `${JSON.stringify(entry)}\n`);
      if (statHookPath(path).size > TRACE_JOURNAL_MAX_BYTES) {
        const kept = readHookText(path, 'utf8')
          .split('\n')
          .filter(l => l !== '')
          .slice(-TRACE_JOURNAL_KEEP_LINES);
        writeHookFile(path, `${kept.join('\n')}\n`);
      }
    };
    try {
      withFileLock(`${path}.lock`, append, {
        waitMs: 0,
        label: 'trace journal lock',
      });
    } catch {
      append();
    }
    if (!fresh) {
      return;
    }
    const cutoff = Date.now() - MARKER_TTL_MS;
    for (const f of readHookDir(dirname(path))) {
      try {
        if (statHookPath(join(dirname(path), f)).mtimeMs < cutoff) {
          rmSync(join(dirname(path), f));
        }
      } catch {
        // prune is best-effort
      }
    }
  } catch {
    // journaling must never stall a session
  }
}

// --- perf journal --------------------------------------------------------------

/** One perf row — a per-probe timing (`probe` set) or the event total
 *  (`probes` set, no probe). Same journal discipline as trace/: locked
 *  append, bounded file, prune on first write, fail-open. */
interface PerfRow extends ProbeTiming {
  ts: number;
  event: string;
  probe?: string;
  /** Total-row marker: how many probe rows the event produced. */
  probes?: number;
  /** Total-row marker: stdout bytes the event emitted — the injected
   *  context size, the quota-cost dimension of hooks. */
  bytes?: number;
  /** Cmd rows: the numeric exit code and subcommand — verdict exits
   *  (act gate-red = 1) separate from crashes only through these. */
  code?: number;
  sub?: string;
  deadline?: boolean;
}

/** `<git-common>/bro/hooks/perf/<session>.jsonl` — null without a git
 *  dir or session id, same as the trace journal. */
function perfFile(sessionId: string): string | null {
  const dir = hooksStateDir();
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  return dir && safe ? join(dir, 'perf', `${safe}.jsonl`) : null;
}

/** Buffer for the current dispatch — rows land here via probeReporter
 *  and flush once at event end: one locked write per hook, not one
 *  per probe. */
let perfBuf: PerfRow[] | null = null;

/** Emitted stdout bytes for the in-flight event — summed across every
 *  emit() the event performs, flushed onto its total row. The injected
 *  context size is the quota cost of hooks (drill 4b7e19) and was
 *  unmeasured until now. */
let emitBytesTotal = 0;

/** Build the collector's callback: stamps probe + event onto each
 *  timing row and buffers it for the event-end flush. Also opens the
 *  probe's otel span — created inline with the probe call and ended
 *  when rows arrive, so span duration ≈ probe duration (spec
 *  bro-xeozo telemetry). */
function probeReporter(event: string, probe: string): ProbeReporter {
  let span: any | undefined;
  let pendingEnd: Record<string, unknown> | undefined;
  void lazyOtelSpan()
    .then((otelSpan: any) => {
      try {
        const created = otelSpan(`hook.probe.${probe}`, { 'hook.event': event });
        if (pendingEnd) {
          created.end(pendingEnd);
        } else {
          span = created;
        }
      } catch {
        span = undefined;
      }
    })
    // a failed dynamic import is fail-open — span stays undefined,
    // ends land in pendingEnd and drop
    .catch(() => {});
  return rows => {
    const attrs = { 'hook.rows': rows.length };
    try {
      if (span) {
        span.end(attrs);
      } else {
        pendingEnd = attrs;
      }
    } catch {
      // ignore
    }
    if (!perfBuf) {
      return;
    }
    const ts = Date.now();
    for (const r of rows) {
      perfBuf.push({ ts, event, probe, ...r });
    }
  };
}

/** Locked bounded append shared by the trace/perf/commands journals —
 *  append + cap-check + trim is one critical section (concurrent hooks
 *  are separate processes); a lock timeout degrades to the plain
 *  append, never a stall. */
function appendJournal(path: string, line: string, waitMs = 0): void {
  mkdirHookPath(dirname(path), { recursive: true });
  const append = (): void => {
    appendHookFile(path, line);
    if (statHookPath(path).size > TRACE_JOURNAL_MAX_BYTES) {
      const kept = readHookText(path, 'utf8')
        .split('\n')
        .filter(l => l !== '')
        .slice(-TRACE_JOURNAL_KEEP_LINES);
      writeHookFile(path, `${kept.join('\n')}\n`);
    }
  };
  try {
    withFileLock(`${path}.lock`, append, { waitMs, label: 'journal lock' });
  } catch {
    append();
  }
}

/** Journal one CLI invocation — `<git-common>/bro/hooks/perf/
 *  commands.jsonl`, a shared repo-wide file (commands aren't
 *  sessions). Called from `process.on('exit')` in the CLI entry:
 *  synchronous, one git spawn + one locked append (~10–20ms),
 *  fail-open — telemetry must never change an exit code.
 *
 *  `bro hooks` is the exception (review #11, bro-36sx7.9): every
 *  spelling is already a hook-path process — stdin events write their
 *  perf row through `flushPerf`, and the pre-gate/operator spellings
 *  (`perf`, `status`, git-hook events) run off the agent's hook
 *  budget — so a cmd row here is a second journal write (git spawn +
 *  locked append) inside the exit handler of a latency-critical
 *  process. `bro telemetry`, the user-facing alias for `hooks perf`,
 *  still journals under its own cmd name. */
export function journalCommand(cmd: string, ms: number, exitCode: number, sub?: string): void {
  try {
    if (cmd === 'hooks' || process.env.BRO_TELEMETRY === '0') {
      return;
    }
    const dir = hooksStateDir();
    if (dir === null) {
      return;
    }
    const row: PerfRow = {
      ts: Date.now(),
      event: 'cmd',
      probe: 'run',
      connector: cmd,
      ms,
      // the numeric code rides alongside `failed` — an exit-1 semantic
      // verdict (act's gate-red) is not a crash, and only the number
      // lets the aggregate separate the two (drill 7c1a9d: 49 of 79
      // "failures" were verdicts)
      code: exitCode,
      ...(sub !== undefined ? { sub } : {}),
      ...(exitCode !== 0 ? { failed: true as const } : {}),
    };
    // A contended lock must not stall the exit handler — the fallback
    // plain append lands the line without the cap check.
    appendJournal(join(dir, 'perf', 'commands.jsonl'), `${JSON.stringify(row)}\n`);
  } catch {
    // telemetry must never stall or fail the caller
  }
}

/** Flush the buffered rows plus the event total to the session's perf
 *  journal. Called in a finally — a hook that threw still reports the
 *  time it burned. */
function flushPerf(sessionId: string, event: string, t0: number, deadline = false): void {
  try {
    const path = perfFile(sessionId);
    if (!path || !perfBuf) {
      return;
    }
    const rows = perfBuf;
    perfBuf = null;
    rows.push({
      ts: Date.now(),
      event,
      ms: Date.now() - t0,
      connector: '',
      probes: rows.length,
      bytes: emitBytesTotal,
      ...(deadline ? { deadline: true } : {}),
    });
    emitBytesTotal = 0;
    const fresh = !hookPathExists(path);
    appendJournal(path, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`);
    if (fresh) {
      const cutoff = Date.now() - MARKER_TTL_MS;
      for (const f of readHookDir(dirname(path))) {
        try {
          if (statHookPath(join(dirname(path), f)).mtimeMs < cutoff) {
            rmSync(join(dirname(path), f));
          }
        } catch {
          // prune is best-effort
        }
      }
    }
  } catch {
    // perf must never stall a session
  }
}

/** Whole-dispatch hard deadline (spec: specs/bro-36sx7.13.md) — under
 *  the host's ~10s hook timeout with room for run.sh's watchdog
 *  (BRO_HOOK_WATCHDOG_S, default 8s) behind it. */
const HOOK_DEADLINE_MS = 6_000;

export function hookDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.BRO_HOOK_DEADLINE_MS);
  // Node schedules a delay past the 32-bit timer ceiling as ~1ms — an
  // over-ceiling override would expire the deadline immediately and
  // strip every gate's verdict, so it falls back like any invalid value.
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : HOOK_DEADLINE_MS;
}

// --- event handlers -----------------------------------------------------------

const require = createRequire(import.meta.url);

/** Trace tail for this session — the MatchContext's structured half.
 *  No hooks dir or session id means an empty tail, never a throw. */
async function sessionTail(
  dir: string,
  sessionId: string
): Promise<{ entries: any[]; raw: string }> {
  const path = traceFile(dir, sessionId);
  if (path === null) {
    return { entries: [], raw: '' };
  }
  try {
    const learn = await lazyLearn();
    (globalThis as any).__bro_learn_cache = learn;
    return learn.readTraceTail(path);
  } catch {
    return { entries: [], raw: '' };
  }
}

/** `sessionContextText` costs a cold bd/dolt handshake plus git spawns —
 *  1.5–2s built fresh — but carries only advisory claims/branch state that
 *  barely moves inside a turn. A 30s per-(dir,session) file cache
 *  collapses repeat builds across hook invocations (session-start's guard
 *  mctx → the next stop's goal context read the same answers). Never fed
 *  to gate contributions — the stop gate always probes live. */
const CONTEXT_CACHE_TTL_MS = 30_000;

function cachedContextRead(file: string): string | undefined {
  try {
    const row = JSON.parse(readHookText(file, 'utf8')) as { ts?: number; text?: string };
    if (
      typeof row.ts === 'number' &&
      typeof row.text === 'string' &&
      Date.now() - row.ts < CONTEXT_CACHE_TTL_MS
    ) {
      return row.text;
    }
  } catch {
    // torn or absent cache — recompute
  }
  return undefined;
}

function cachedContextWrite(file: string, text: string, t0: number): void {
  try {
    const existing = JSON.parse(readHookText(file, 'utf8')) as { ts?: number };
    if (typeof existing.ts === 'number' && existing.ts >= t0) {
      return;
    }
  } catch {
    // absent/torn — proceed to write
  }
  try {
    mkdirHookPath(dirname(file), { recursive: true });
    // tmp+rename — a torn write never poisons a later reader
    const tmp = `${file}.${process.pid}.tmp`;
    writeHookFile(tmp, JSON.stringify({ ts: Date.now(), text }));
    renameHookFile(tmp, file);
    // opportunistic sweep — past-TTL entries are garbage anyway
    for (const f of readHookDir(dirname(file))) {
      try {
        if (
          f.startsWith('ctx-') &&
          statHookPath(join(dirname(file), f)).mtimeMs < Date.now() - CONTEXT_CACHE_TTL_MS
        ) {
          rmSync(join(dirname(file), f));
        }
      } catch {
        // sweep is best-effort
      }
    }
  } catch {
    // caching is best-effort — a failed write degrades to recompute
  }
}

async function sessionContextTextCached(dir: string, sessionId: string): Promise<string> {
  const base = hooksStateDir(dir);
  const file =
    base === null
      ? null
      : join(
          base,
          'cache',
          `ctx-${createHash('sha256').update(`${dir}|${sessionId}`).digest('hex').slice(0, 16)}.json`
        );
  if (file !== null) {
    const hit = cachedContextRead(file);
    if (hit !== undefined) {
      return hit;
    }
  }
  // t0 before the build: a concurrent hook that finished first wrote a
  // FRESHER snapshot — never overwrite it with this older one
  const t0 = Date.now();
  let text = '';
  try {
    const learn = await lazyLearn();
    text = await learn.sessionContextText({ dir, sessionId });
  } catch {
    try {
      const { createRequire } = require('node:module');
      const req = createRequire(import.meta.url);
      const learn = req('@broject/learn');
      text = await learn.sessionContextText({ dir, sessionId });
    } catch {
      text = '';
    }
  }
  if (file !== null && text) {
    cachedContextWrite(file, text, t0);
  }
  return text;
}

/** Soft-bound an advisory read — the value joins a hook's output budget,
 *  so an unbounded build must degrade to undefined, never stretch the
 *  event past the probe budget it bypasses. */
function boundedMs<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    p,
    new Promise<undefined>(r => nodeSetTimeout(() => r(undefined), ms).unref()),
  ]);
}

/** Resolved guard coverage for the shell fast-path (spec: bro-arm83).
 *  run.sh can't see connector `guards()` or computed defs, so the hook
 *  that ran the engine writes which events any collected def targets —
 *  `guards/<event>` marker files plus a `.stamp` freshness anchor under
 *  the hooks state dir. Write order is the consistency contract:
 *  presence files first, `.stamp` second, deletes last — a reader
 *  mid-write sees a stale stamp or a stale extra file, both of which
 *  only defer to Node. Skipped on a degraded collection: an
 *  incomplete map must never masquerade as "nothing armed". */
function pruneStaleGuardEvents(gdir: string, coverageEvents: readonly string[]): void {
  for (const ev of GUARD_EVENTS) {
    if (!coverageEvents.includes(ev)) {
      try {
        rmSync(join(gdir, ev), { force: true });
      } catch {
        // ignore
      }
    }
  }
  if (!coverageEvents.includes('.trace')) {
    // handled separately
  }
}

export function recordGuardEvents(
  coverage: GuardRun['coverage'],
  repoDir: string = process.cwd()
): void {
  const dir = hooksStateDir(repoDir);
  if (dir === null) {
    return;
  }
  try {
    const gdir = join(dir, 'guards');
    if (coverage?.complete !== true) {
      try {
        rmSync(join(gdir, '.stamp'), { force: true });
      } catch {
        // ignore
      }
      return;
    }
    mkdirHookPath(gdir, { recursive: true });
    for (const ev of coverage.events) {
      writeHookFile(join(gdir, ev), '');
    }
    if (coverage.trace) {
      writeHookFile(join(gdir, '.trace'), '');
    }
    const body = [...coverage.events, ...(coverage.trace ? ['.trace'] : [])].join('\n') + '\n';
    const tmp = join(gdir, `.stamp-${process.pid}`);
    writeHookFile(tmp, body);
    renameHookFile(tmp, join(gdir, '.stamp'));
    pruneStaleGuardEvents(gdir, coverage.events);
    if (!coverage.trace) {
      try {
        rmSync(join(gdir, '.trace'), { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // a failed record only costs future spawns — never stall a hook
  }
}

/** The guard sweep's trace half — this session's tail entries
 *  relativized through the learn index. An unloaded learn package or a
 *  relativize throw degrades to an empty trace, never a thrown event:
 *  a guard losing its match haystack is a miss, not a broken hook. */
async function guardTrace(dir: string, entries: any[]): Promise<any[]> {
  try {
    const learn = await lazyLearn().catch(() => null);
    return learn ? learn.relativize(dir, entries) : [];
  } catch {
    return [];
  }
}

/** One guard-engine call per emit path (spec: bro-nkn6). Declarations
 *  resolve here — connectors only contribute `guards()`, evaluation is
 *  centralized. Fail-open like every probe: a wedged engine emits
 *  nothing rather than stall a hook. */
async function guardLines(
  dir: string,
  event: GuardEvent,
  sessionId: string,
  mctx: () => Promise<MatchContext>
): Promise<string[]> {
  // observe is fully passive — user-declared guards are active behavior
  // and stay off (specs/bro-izpyk.2.md). Library callers (hookMode
  // undefined) keep the sweep.
  if (hookMode === 'observe') {
    return [];
  }
  try {
    // .guard is a plugin configKey, not a core section — scoping the
    // section map resolves it exactly as loadBroConfig's full registry
    // scan did, without importing plugins.ts (specs/bro-36sx7.7.md)
    const guardMod = await import('@broject/guard');
    const cfg = (loadConfig(dir, { guard: guardMod.guardSection }) as Record<string, unknown>)
      .guard as GuardConfig;
    const runGuards = guardMod.runGuards;
    const judgeConfigMod = await lazyJudgeConfig().catch(() => null);
    const judgeFacadeMod = await lazyJudgeFacade().catch(() => null);
    const appendRowMod = await lazyAppendRow().catch(() => null);
    const run = await runGuards({
      dir,
      sessionId,
      event,
      mctx,
      defs: cfg.defs,
      cfg,
      record: true,
      armed: () => readArmed(sessionId, dir),
      probes: (await lazyGuardProbes()).GUARD_PROBES,
      // the veto seam — resolved lazily and only when a judge-clause
      // guard's deterministic clauses pass. mode:'off' abstains here;
      // mode:'shadow' decides + journals kind:'guard' verdicts
      judge: () => {
        if (!judgeConfigMod) {
          return undefined;
        }
        if (!judgeFacadeMod) {
          return undefined;
        }
        if (!appendRowMod) {
          return undefined;
        }
        try {
          const jcfg = judgeConfigMod(dir).judge;
          if (jcfg.mode !== 'shadow') {
            return undefined;
          }
          const input: GuardJudgeInput = {
            facade: judgeFacadeMod(dir),
            confidence: jcfg.confidence,
            maxDecisions: jcfg.maxDecisionsPerRun,
            journal: (v: any) => appendRowMod(dir, v),
          };
          return input;
        } catch {
          return undefined;
        }
      },
    });
    recordGuardEvents(run.coverage, dir);
    return run.lines;
  } catch {
    return [];
  }
}

/** The session-start probe set minus the guard sweep — sessionStart
 *  probes collect from every connector (beads reports the ready queue,
 *  drill the open frame, act the PR gate + merge slot, debt the open
 *  findings; a jira connector would add assigned issues), parallelLines
 *  covers the occupancy nudge, and the goal/heartbeat lines ride along.
 *  Shared by the session-start collector and the cursor-hydrate leg of
 *  prompt-submit — cloud agents never fire SessionStart, so their
 *  first prompt carries the same rehydration. */
async function rehydrateLines(
  dir: string,
  sessionId: string,
  cliEvent: string
): Promise<ProbeResult> {
  // observe is fully passive (specs/bro-izpyk.2.md): the only context a
  // passive session still gets is the activeIn-filtered sessionStart
  // sweep — notify's inbox drain and any connector that declared
  // observe. No parallel-work nudge, no goal, no heartbeat.
  if (hookMode === 'observe') {
    const start = await sessionStartProbe(
      hookCtx(dir, sessionId),
      probeReporter(cliEvent, 'sessionStart')
    );
    return { lines: start.lines, settled: start.settled };
  }
  const snapLines = snapshotContextLines(dir, cliEvent);
  // every leg resolves to its own lines INSIDE the sweep — the goal and
  // heartbeat reads overlap the probe work instead of queueing behind
  // it, and the assembly below keeps the original output order
  const [start, par, goalLines, hbLine] = await Promise.all([
    snapLines !== undefined
      ? Promise.resolve<ProbeResult>({ lines: snapLines, settled: true })
      : sessionStartProbe(hookCtx(dir, sessionId), probeReporter(cliEvent, 'sessionStart')),
    parallelLines(dir, sessionId, probeReporter(cliEvent, 'parallelWork')),
    // the session's active goal rehydrates like every other durable
    // state — resume/compaction restores it (spec:
    // specs/goal/bro-6vcll.md). Load or read failure contributes
    // nothing, same as the probes
    lazyGoal()
      .then(mod => {
        try {
          return mod.goalContextLines(dir, sessionId);
        } catch {
          return [] as string[];
        }
      })
      .catch(() => [] as string[]),
    // rig liveness comes from the durable heartbeat file, not from
    // whether a session happened to poll — mailbox drops expire in an
    // hour (bro-dxoa5); absent file contributes nothing
    lazyHeartbeat()
      .then(mod => {
        try {
          return mod.heartbeatLine(dir);
        } catch {
          return null;
        }
      })
      .catch(() => null),
  ]);
  const parts = [...start.lines, ...par.lines, ...goalLines];
  if (hbLine !== null) {
    parts.push(`watch heartbeat: ${hbLine}`);
  }
  return { lines: parts, settled: start.settled && par.settled };
}

/** Session-start context as a library — the emit path's collection
 *  half minus the hook envelope, for the `bro acp proxy` seam
 *  (specs/bro-bhyo1.md). `dir` is the session's repo root — hook events
 *  pass their project dir, the proxy passes `session/new`'s cwd —
 *  every probe, marker read, trace tail, and cache key resolves inside
 *  it. Fail-open identical to the hook: a dir outside a bro-enabled
 *  repo yields `lines: []`. */
async function previousTraceTail(
  dir: string,
  sessionId: string
): Promise<{ entries: any[]; raw: string }> {
  let tail: { entries: any[]; raw: string } = { entries: [], raw: '' };
  try {
    const learn = await lazyLearn().catch(() => null);
    if (!learn) {
      return tail;
    }
    const hooks = learn.hooksDir(dir);
    const prev =
      hooks !== null && sessionId !== '' ? learn.previousTraceFile(hooks, sessionId) : null;
    tail = prev !== null ? learn.readTraceTail(prev) : { entries: [], raw: '' };
  } catch {
    // ignore
  }
  return tail;
}

export async function collectSessionContext(
  dir: string,
  sessionId: string,
  cliEvent = 'session-start'
): Promise<{ lines: string[]; settled: boolean }> {
  // the runHooksCommand gate doesn't cover direct callers — the seam's
  // documented contract (a dir outside a bro-enabled repo yields
  // lines: []) has to live here
  if (!broEnabled(dir)) {
    return { lines: [], settled: true };
  }
  // probes and the guard sweep are independent reads — overlapping them
  // keeps the total at the slowest single probe, not their sum
  // (spec: specs/bro-wc0i6.md)
  const [rehydrate, guards] = await Promise.all([
    rehydrateLines(dir, sessionId, cliEvent),
    // 'session-start' covers all three rehydrate events; the match
    // haystack is the same session-context text + previous-session trace
    // tail the learn connector assembles
    guardLines(dir, 'session-start', sessionId, async () => {
      const tail = await previousTraceTail(dir, sessionId);
      return {
        text: `${await sessionContextTextCached(dir, sessionId)}\n${tail.raw}`,
        trace: await guardTrace(dir, tail.entries),
      };
    }),
  ]);
  return { lines: [...rehydrate.lines, ...guards], settled: rehydrate.settled };
}

/** Prompt-submit context as a library — the prompt probes plus the
 *  prompt-submit guard sweep, minus the hook envelope (specs/bro-bhyo1.md).
 *  `dir` is the session's repo root; `prompt` is the flattened prompt
 *  text the probes match against. */
export async function collectPromptContext(
  dir: string,
  sessionId: string,
  prompt: string
): Promise<{ lines: string[] }> {
  if (!broEnabled(dir)) {
    return { lines: [] };
  }
  const [promptLines, guards] = await Promise.all([
    promptContextLines(
      hookCtx(dir, sessionId),
      prompt,
      probeReporter('prompt-submit', 'promptSubmit')
    ),
    // guards on prompt-submit: match.terms sees the raw prompt, trace
    // keys see this session's tail, state sees the live repo
    guardLines(dir, 'prompt-submit', sessionId, async () => {
      const tail = await sessionTail(dir, sessionId);
      return { text: prompt, trace: await guardTrace(dir, tail.entries) };
    }),
  ]);
  return { lines: [...promptLines, ...guards] };
}

/** The acp proxy's view of a tool call — the same shape
 *  `AcpProxyToolCall` carries in @broject/providers, declared here so
 *  this module keeps no import edge into providers: the proxy hands
 *  its session/update fields over verbatim and this collector reads
 *  the hook-shaped parts out (spec bro-u2eps). */
export interface AcpToolCall {
  /** 'start' is the `tool_call` announce, 'end' the terminal
   *  `tool_call_update` (completed|failed). */
  phase: 'start' | 'end';
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  /** `rawInput` verbatim — the classifier pulls `command` /
   *  `file_path` / `files` out of it, exactly like a hook's
   *  `tool_input`. */
  input?: unknown;
  output?: unknown;
}

interface AcpRememberedCommand {
  command: string;
}

/** ACP terminal updates often omit rawInput. The announce and completion
 *  cross this same long-lived proxy process, so the command can ride a
 *  bounded in-memory toolCallId keyed row; persistent cross-process state
 *  is unnecessary and a missing completion can never grow the map. */
const acpToolCommands = new Map<string, AcpRememberedCommand>();
const ACP_TOOL_COMMAND_LIMIT = 200;

function acpToolCommandKey(dir: string, sessionId: string, toolCallId: string): string {
  return `${dir}\0${sessionId}\0${toolCallId}`;
}

function rememberAcpToolCommand(key: string, command: string): void {
  if (!acpToolCommands.has(key) && acpToolCommands.size >= ACP_TOOL_COMMAND_LIMIT) {
    const oldest = acpToolCommands.keys().next().value;
    if (oldest !== undefined) {
      acpToolCommands.delete(oldest);
    }
  }
  acpToolCommands.set(key, { command });
}

function acpCallCommand(
  dir: string,
  sessionId: string,
  call: AcpToolCall,
  announced: string
): string {
  const key = acpToolCommandKey(dir, sessionId, call.toolCallId);
  if (call.phase === 'start') {
    if (announced !== '') {
      rememberAcpToolCommand(key, announced);
    }
    return announced;
  }
  const remembered = acpToolCommands.get(key)?.command ?? '';
  acpToolCommands.delete(key);
  return announced !== '' ? announced : remembered;
}

function failedAcpEnd(call: AcpToolCall): boolean {
  if (call.phase !== 'end') {
    return false;
  }
  return call.status === 'failed';
}

function armAcpToolCall(dir: string, sessionId: string, call: AcpToolCall, cmd: string): string[] {
  if (failedAcpEnd(call)) {
    armProvenOwnershipEvidence(cmd, sessionId, dir, call.toolCallId);
    return [];
  }
  return armPostTool(cmd, sessionId, dir, {
    ownership: call.phase === 'end',
    toolUseId: call.toolCallId,
  });
}

async function acpPostToolGuards(dir: string, sessionId: string): Promise<string[]> {
  return guardLines(dir, 'post-tool', sessionId, async () => {
    const tail = await sessionTail(dir, sessionId);
    return { text: tail.raw, trace: await guardTrace(dir, tail.entries) };
  });
}

async function acpCompletionLines(
  dir: string,
  sessionId: string,
  call: AcpToolCall,
  cmd: string
): Promise<string[]> {
  if (call.phase !== 'end') {
    return [];
  }
  const lines: string[] = [];
  if (call.status === 'completed') {
    // world-state nudges are statements of fact — they read only
    // where the call provably succeeded, same as the hook
    lines.push(...execNudges(cmd));
  }
  lines.push(...(await acpPostToolGuards(dir, sessionId)));
  return lines;
}

/** The PostToolUse event as a library call for `bro acp proxy` (spec
 *  bro-u2eps §1) — emitPostTool's in-process half, no run.sh
 *  subprocess: the call journals into the session trace, its command
 *  arms the same aspects classifyArmCommands names, and a terminal
 *  update runs the post-tool guard sweep. The returned lines are the
 *  advisory text the hook would print as context — the proxy buffers
 *  them onto the next crossed prompt.
 *
 *  `call.phase` is the update stream's own distinction: 'start' is the
 *  announce — arming runs there with the hook's own
 *  unproven-outcome over-approximation (a call whose completion never
 *  arrives still arms, a missed arm loses the gate entirely); 'end'
 *  is the post-tool analog the guard sweep actually wants, because
 *  state-matching guards must see the repo AFTER the call. A proven
 *  failure (status 'failed') journals but arms nothing — the hook's
 *  same rule. Connector postTool probes stay hook-side: the seam's
 *  contract is arming + guards, not a mailbox delivery plane. */
export async function collectToolCallGuards(
  dir: string,
  sessionId: string,
  call: AcpToolCall
): Promise<{ lines: string[] }> {
  if (!broEnabled(dir) || sessionId === '') {
    return { lines: [] };
  }
  journalTrace(
    {
      tool_name: call.name ?? call.title,
      tool_use_id: call.toolCallId,
      tool_input: call.input as HookInput['tool_input'],
      tool_response: call.phase === 'end' ? { success: call.status !== 'failed' } : undefined,
    },
    sessionId,
    dir
  );
  const input = (call.input ?? {}) as Record<string, unknown>;
  const announced = typeof input.command === 'string' ? input.command : '';
  const cmd = acpCallCommand(dir, sessionId, call, announced);
  if (call.phase === 'start' && cmd !== '') {
    recordActExecution({ sessionId, cwd: dir, command: cmd, toolUseId: call.toolCallId });
  }
  const lines = armAcpToolCall(dir, sessionId, call, cmd);
  lines.push(...(await acpCompletionLines(dir, sessionId, call, cmd)));
  return { lines };
}

/** The acp proxy's view of a permission ask — the seam-side twin of
 *  `AcpProxyPermissionCall` in @broject/providers, declared here for
 *  the same reason `AcpToolCall` is: no import edge into providers
 *  (spec bro-9qopj). `input` is the call's `rawInput` verbatim — the
 *  `tool_input` analog every classifier below reads `command` out of. */
export interface AcpPermissionCall {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  input?: unknown;
}

/** The seam's verdict on one ask, in the hook pipeline's own order:
 *  connector `preTool` block vetoes first (the PreToolUse event
 *  precedes PermissionRequest on every host that fires both — a
 *  wedged connector fails open inside preToolVerdicts the same as in
 *  emitPreTool); the session cap's refusal denies second (the
 *  devin-shape veto point IS this request — spec bro-bww9v); a
 *  self-tool command (bro/bd/npx @broject/bro — isSelfToolCommand's
 *  chained/piped exclusions included) auto-approves. `warn` verdicts
 *  come back as hints — everything unopposed lands `ask`: silence
 *  means the human decides. */
async function permissionVerdict(
  dir: string,
  sessionId: string,
  call: AcpPermissionCall
): Promise<{ verdict: 'allow' | 'deny' | 'ask'; reason?: string; hints?: string[] }> {
  const input = (call.input ?? {}) as Record<string, unknown>;
  const cmd = typeof input.command === 'string' ? input.command : '';
  const verdicts = await preToolVerdicts(
    hookCtx(dir, sessionId, call.toolCallId),
    call.name ?? call.title ?? '',
    input
  );
  const deny =
    verdicts.find(v => v.block !== undefined)?.block ??
    sessionCapRefusalForHook(cmd, dir, sessionId, undefined, call.toolCallId);
  if (deny !== undefined) {
    return { verdict: 'deny', reason: deny };
  }
  if (isSelfToolCommand(cmd)) {
    return { verdict: 'allow' };
  }
  const hints = verdicts.flatMap(v => (v.warn === undefined ? [] : [v.warn]));
  return hints.length > 0 ? { verdict: 'ask', hints } : { verdict: 'ask' };
}

/** The PermissionRequest hook as a library call for `bro acp proxy`
 *  (spec bro-9qopj) — emitPermission's policy minus the hook envelope,
 *  plus the connector preTool sweep the hook host would have run
 *  alongside it. `input` rewrites have no wire path (the call's
 *  rawInput already announced) and degrade silently, same as the
 *  seam's contract; `warn` verdicts return as `hints`, the proxy's
 *  next-prompt buffer — exactly the additionalContext tier the hook
 *  emits. Fails open the same way: a non-bro dir, an empty session
 *  id, a cap that cannot be computed, a wedged connector — every one
 *  is `ask`, never a corrupt wire. */
export async function collectPermission(
  dir: string,
  sessionId: string,
  call: AcpPermissionCall
): Promise<{ verdict: 'allow' | 'deny' | 'ask'; reason?: string; hints?: string[] }> {
  // fails open the same way as the hook: a non-bro dir or an empty
  // session id is `ask`, never a corrupt wire
  if (!broEnabled(dir) || sessionId === '') {
    return { verdict: 'ask' };
  }
  return permissionVerdict(dir, sessionId, call);
}

/** The stop gate as a library call for `bro acp proxy` (spec bro-u2eps
 *  §2) — emitStopGateBody's contribution walk minus the hook envelope:
 *  the armed-marker policy, GATE_PRIORITY ordering, and the per-aspect
 *  one-shot all resolve inside `dir`, the session's repo root. The
 *  'stop' guard sweep and goal reminder stay hook-side — the seam's
 *  verdict is the gate's. `block` is the gate message the proxy
 *  re-prompts the agent with; `hints` are the dedup'd advisory set —
 *  an unchanged set returns empty so an idle turn-end never re-wakes
 *  the agent (the stopHintsChanged rule, same as the hook's). */
export async function collectStopGate(
  dir: string,
  sessionId: string
): Promise<{ block?: string; hints: string[] }> {
  if (!broEnabled(dir) || sessionId === '') {
    return { hints: [] };
  }
  const armed = readArmed(sessionId, dir);
  const rank = (a: string): number => {
    const i = GATE_PRIORITY.indexOf(a);
    return i === -1 ? GATE_PRIORITY.length : i;
  };
  const contributions = await stopGateContributions(
    hookCtx(dir, sessionId),
    probeReporter('stop', 'stopGate')
  ).then(rows => rows.sort((a, b) => rank(a.aspect) - rank(b.aspect)));
  const outcome = stopGateOutcome(contributions, armed, sessionId, dir);
  if (outcome.block !== undefined) {
    return { block: outcome.block, hints: [] };
  }
  return { hints: stopHintsChanged(sessionId, outcome.hints, dir) ? outcome.hints : [] };
}

async function emitSessionContext(
  event: 'SessionStart' | 'PostCompaction' | 'PostCompact' | 'PreCompact',
  sessionId = '',
  cliEvent: string = event
): Promise<boolean> {
  const { lines, settled } = await collectSessionContext(process.cwd(), sessionId, cliEvent);
  const parts = [...lines];
  if (codexClient && (event === 'SessionStart' || event === 'PostCompact')) {
    const steer = readCodexInstructions(process.env.PLUGIN_ROOT);
    if (steer) {
      parts.push(steer);
    }
  }
  if (parts.length > 0) {
    context(event, `bro state — resume from here:\n${parts.join('\n')}`);
  }
  return settled;
}

async function emitPromptContext(input: HookInput): Promise<void> {
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const parts: string[] = [];
  // Cloud agents never fire sessionStart. The first prompt carries that
  // rehydration; a later prompt does not repeat it. preCompact drops the
  // mark so the summary's successor turn loads fresh state. Mark only
  // after the probes return — a throw retries next prompt.
  const dir = process.cwd();
  const hydrate = cursorClient && sessionId && !skillHinted(sessionId, CURSOR_HYDRATED_SKILL);
  let settled = true;
  // hydrate probes, prompt probes, and the guard sweep are independent
  // reads — one parallel flight, emission order unchanged below
  const [hydratePair, promptCtx] = await Promise.all([
    hydrate ? rehydrateLines(dir, sessionId, 'prompt-submit') : undefined,
    collectPromptContext(dir, sessionId, prompt),
  ]);
  if (hydratePair) {
    parts.push(...hydratePair.lines);
    settled = hydratePair.settled;
  }
  const sessionCount = parts.length;
  parts.push(...promptCtx.lines);
  // a timed-out or thrown probe masquerades as "no state" — mark only
  // when every probe answered, else the marker suppresses a retry for
  // the marker's whole TTL
  if (hydrate && settled) {
    markSkillHinted(sessionId, CURSOR_HYDRATED_SKILL);
  }
  if (parts.length === 0) {
    return;
  }
  const text =
    sessionCount > 0 ? `bro state — resume from here:\n${parts.join('\n')}` : parts.join('\n');
  context('UserPromptSubmit', text);
}

/** F3 claims bridge (bro-izpyk.3): a `work` arm also leases
 *  `worktree:<cwd>` in the session ledger — the marker file stays the
 *  gate-time truth, the claim is the machine-wide occupancy record
 *  `bro claim list` reads. Fire-and-forget: the hook never waits on
 *  sqlite, and a lost write costs one claim row, not a gate. */
let hookClaims: import('@broject/core').ClaimFacade | undefined;

function claimWorktreeArm(
  sessionId: string,
  detail: string,
  dir: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): void {
  try {
    const host = hookHost ?? hookHostOf(env);
    if (host === '' || host === 'unknown') {
      return;
    }
    hookClaims ??= claimsFacade();
    const owner = agentOwner();
    void hookClaims
      .claim(
        `worktree:${dir}`,
        { host, sid: sessionId },
        {
          ...(detail !== '' ? { detail } : {}),
          ...(owner !== null ? { pid: owner.pid, pidStart: owner.start } : {}),
          dir,
        }
      )
      .then(res => {
        // a refused arm claim was silently dropped before bro-izpyk.8 —
        // the result resolves after this event's output, so the note
        // rides the session inbox and drains on the NEXT hook (the
        // pre-tool verdict separately re-derives the standing state).
        if (res.ok) {
          return;
        }
        const c = res.conflict;
        const holder = c === undefined || c === null ? 'another session' : `${c.host}-${c.sid}`;
        appendSessionInbox(env, host, sessionId, {
          ts: Date.now(),
          from: 'bro',
          kind: 'info',
          text: `claim conflict — worktree:${dir} is held by ${holder}; work arm is not leased`,
        });
      })
      .catch(() => {});
  } catch {
    // claims are best-effort — arming must never stall a session
  }
}

/** Arm the session aspects a command implies, plus the once-per-session
 *  governing-skill citation for mutating bro subcommands (bro-d8s).
 *  `dir` is the session's repo root — hook events run in it, the acp
 *  proxy's in-process arming passes the session's cwd (spec bro-u2eps). */
function resolutionOwnershipDetail(
  cmd: string,
  sessionId: string,
  dir: string,
  toolUseId?: string
): string {
  const verbs = actOwnershipVerbsInCommand(cmd);
  if (sessionId === '' || verbs.length === 0) {
    return '';
  }
  const execution = takeActExecution({ sessionId, cwd: dir, command: cmd, toolUseId });
  const prs = claimActResolutions({
    dir,
    verbs,
    cwd: dir,
    claimer: `${process.pid}-${Date.now()}`,
    ...(execution === null ? {} : { since: execution.at, executionCwds: execution.actCwds }),
  });
  return prs.flatMap(pr => [`#${pr}`, `own:#${pr}`]).join('\n');
}

function mentionsGitPush(cmd: string): boolean {
  return shellCommandSegments(cmd).some(words => words[0] === 'git' && words.includes('push'));
}

function sameGitRepository(left: string, right: string): boolean {
  const leftCommon = gitCommonDir(left, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (leftCommon === null) {
    return false;
  }
  const rightCommon = gitCommonDir(right, GIT_SYNC_PROBE_TIMEOUT_MS);
  return rightCommon !== null && rightCommon === leftCommon;
}

interface ImplicitPushConfigScan {
  configuredRefspec: boolean;
  pushDefault: string | null;
}

function scanImplicitPushConfigLine(
  scan: ImplicitPushConfigScan,
  line: string
): ImplicitPushConfigScan {
  const separator = line.indexOf('=');
  if (separator < 0) {
    return scan;
  }
  const key = line.slice(0, separator).toLowerCase();
  if (key.startsWith('remote.') && key.endsWith('.push')) {
    return { ...scan, configuredRefspec: true };
  }
  return key === 'push.default'
    ? {
        ...scan,
        pushDefault: line
          .slice(separator + 1)
          .trim()
          .toLowerCase(),
      }
    : scan;
}

function implicitPushConfigurationUnclear(dir: string): boolean {
  const result = gitTry(['-C', dir, 'config', '--list'], GIT_SYNC_PROBE_TIMEOUT_MS);
  if (result.code !== 0) {
    return true;
  }
  const scan = result.out
    .split('\n')
    .reduce<ImplicitPushConfigScan>((scan, line) => scanImplicitPushConfigLine(scan, line), {
      configuredRefspec: false,
      pushDefault: null,
    });
  if (scan.configuredRefspec) {
    return true;
  }
  return scan.pushDefault !== null && !['simple', 'current', 'upstream'].includes(scan.pushDefault);
}

function gitConfigValue(dir: string, key: string): string | null {
  const result = gitTry(['-C', dir, 'config', '--get', key], GIT_SYNC_PROBE_TIMEOUT_MS);
  return result.code === 0 && result.out.trim() !== '' ? result.out.trim() : null;
}

function defaultPushRemote(dir: string, branch: string): string {
  const keys = [`branch.${branch}.pushRemote`, 'remote.pushDefault', `branch.${branch}.remote`];
  for (const key of keys) {
    const value = gitConfigValue(dir, key);
    if (value !== null) {
      return value;
    }
  }
  return 'origin';
}

function sameRemoteRepository(dir: string, remote: string): boolean {
  const origin = gitRepoForRemote({ dir, remote: 'origin' });
  const pushed = gitRepoForRemote({ dir, remote });
  return origin !== null && pushed !== null && origin.toLowerCase() === pushed.toLowerCase();
}

function pushTargetsOriginRepository(cmd: string, dir: string, branch: string): boolean {
  const evidence = gitPushRemoteEvidence(cmd);
  if (!evidence.parsable) {
    return false;
  }
  const remote = evidence.remote ?? defaultPushRemote(dir, branch);
  return sameRemoteRepository(dir, remote);
}

function pushOwnershipDetail(cmd: string, dir: string): string {
  if (!mentionsGitPush(cmd)) {
    return '';
  }
  const pushDir = gitPushWorkingDir({ command: cmd, startDir: dir });
  if (pushDir === null) {
    return '';
  }
  if (!sameGitRepository(dir, pushDir)) {
    return '';
  }
  const branchResult = gitTry(
    ['-C', pushDir, 'branch', '--show-current'],
    GIT_SYNC_PROBE_TIMEOUT_MS
  );
  const branch = branchResult.code === 0 ? branchResult.out.trim() : '';
  const allowImplicit = !implicitPushConfigurationUnclear(pushDir);
  if (branch === '' || !gitPushTargetsCurrentBranch({ command: cmd, branch, allowImplicit })) {
    return '';
  }
  if (!pushTargetsOriginRepository(cmd, pushDir, branch)) {
    return '';
  }
  const pr = cachedOpenPrForBranch({ dir: pushDir, branch });
  return pr === null ? '' : `#${pr}\nown:#${pr}`;
}

function ownershipDetail(
  cmd: string,
  sessionId: string,
  dir: string,
  probe: { aspect: GateAspect; toolUseId?: string }
): string {
  if (probe.aspect !== 'act') {
    return '';
  }
  return [
    resolutionOwnershipDetail(cmd, sessionId, dir, probe.toolUseId),
    pushOwnershipDetail(cmd, dir),
  ]
    .filter(detail => detail !== '')
    .join('\n');
}

/** A failed compound shell can still contain a completed act mutation
 *  (`bro act resolve … && false`). Resolution journal entries are
 *  proof-bearing local evidence, unlike the success-only arming heuristic
 *  or a push's mere branch association, so consume them even when the
 *  shell as a whole failed. No journal evidence means no arm — this
 *  cannot resurrect a failed command as ownership. */
function armProvenOwnershipEvidence(
  cmd: string,
  sessionId: string,
  dir: string,
  toolUseId?: string
): void {
  if (sessionId === '') {
    return;
  }
  const detail = resolutionOwnershipDetail(cmd, sessionId, dir, toolUseId);
  if (detail !== '') {
    armSession(sessionId, 'act', detail, dir);
  }
}

function armPostTool(
  cmd: string,
  sessionId: string,
  dir: string = process.cwd(),
  opts: { ownership?: boolean; toolUseId?: string } = {}
): string[] {
  const aspects = classifyArmCommands(cmd);
  if (sessionId) {
    for (const aspect of aspects) {
      const ownership =
        opts.ownership === false
          ? ''
          : ownershipDetail(cmd, sessionId, dir, { aspect, toolUseId: opts.toolUseId });
      const detail = [armDetail(cmd, aspect), ownership].filter(part => part !== '').join('\n');
      armSession(sessionId, aspect, detail, dir);
    }
    if (aspects.includes('work')) {
      claimWorktreeArm(sessionId, armDetail(cmd, 'work'), dir);
    }
  }
  const mutation = classifySkillMutation(cmd);
  if (mutation && sessionId && !skillHinted(sessionId, mutation.skill, dir)) {
    markSkillHinted(sessionId, mutation.skill, dir);
    return [
      `bro ${mutation.plugin} mutations are governed by the ${mutation.skill} skill ` +
        `— read skills/${mutation.skill}/SKILL.md before continuing`,
    ];
  }
  return [];
}

/** World-state nudges are statements of fact — emitPostTool reads them
 *  only where the host proved the call succeeded. */
function execNudges(cmd: string): string[] {
  switch (classifyExecCommand(cmd)) {
    case 'pr-merge':
      return ['PR merged — sweep review debt with `bro debt collect`; queue: `bro debt prs`'];
    case 'pr-create':
      return [
        'PR created — `bro act status` is the review gate; `bro act threads` lists open threads',
      ];
    default:
      return [];
  }
}

interface ArmingOutcomeInput {
  outcome: unknown;
  cmd: string;
  sessionId: string;
  dir: string;
  toolUseId?: string;
}

async function armingLinesForOutcome(probe: ArmingOutcomeInput): Promise<string[]> {
  const { outcome, cmd, sessionId, dir, toolUseId } = probe;
  const lines: string[] = [];
  if (outcome !== false) {
    lines.push(...armPostTool(cmd, sessionId, dir, { toolUseId }));
    // a `gh pr create` in a formula-attested session earns the detached
    // PR-body footer stamp (spec bro-7d5nb §traceability) — same
    // over-approximation as arming: hosts that can't observe the exit
    // (Codex reports no success field) still stamp, a failed create
    // just buys one `gh pr view` that finds nothing. The stamp reads
    // worker-env pins, so like every stamp it is a hint the resolver
    // verifies against the registry, not proof
    if (classifyExecCommand(cmd) === 'pr-create') {
      void lazyTraceResolve()
        .then(m => m.maybeSpawnTraceStamp(process.cwd()))
        .catch(() => {});
      // the PR IS a chain member — the chain registers itself with the
      // host, so nobody adds the PRs to the stack by hand (bro-awbgd)
      void lazyStackPublish()
        .then(m => m.maybeSpawnStackPublish(process.cwd()))
        .catch(() => {});
    }
  } else {
    armProvenOwnershipEvidence(cmd, sessionId, dir, toolUseId);
  }
  if (outcome === true) {
    lines.push(...execNudges(cmd));
  }
  return lines;
}

/** The observe post-tool leg — activeIn-filtered probes only; no
 *  arming, nudges, or guard sweep (specs/bro-izpyk.2.md). `bindLines`
 *  carries the mode-bind verdicts (a refused orchestrate bind is the
 *  user's only signal the mode stayed put — dropping it would hide the
 *  refusal entirely in observe mode). */
async function emitPostToolObserve(
  input: HookInput,
  sessionId: string,
  bindLines: string[] = []
): Promise<void> {
  const dir = process.cwd();
  const postLines = await postToolLines(
    hookCtx(dir, sessionId),
    probeReporter('post-tool', 'postTool')
  );
  const all = [...bindLines, ...postLines];
  if (all.length > 0) {
    const eventName =
      typeof input.hook_event_name === 'string' ? input.hook_event_name : 'PostToolUse';
    context(eventName, all.join('\n'));
  }
}

/** The waste-guard's post-tool marker commit, boxed so the payload
 *  field reads (`??`/ternary decision points) live here instead of
 *  growing emitPostTool's branch count. */
async function wasteRecordFor(
  input: HookInput,
  sessionId: string,
  outcome: unknown
): Promise<void> {
  const { wasteGuardRecord } = await lazyWasteGuard();
  wasteGuardRecord(process.cwd(), sessionId, {
    tool: typeof input.tool_name === 'string' ? input.tool_name : '',
    input: (input.tool_input ?? {}) as Record<string, unknown>,
    outcome,
  });
}

async function emitPostTool(input: HookInput): Promise<void> {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const lines: string[] = [];
  // journal before the probes run — a lesson triggered on this exact
  // tool landing must see its own trace line in the same event
  journalTrace(input, sessionId);
  lines.push(...(await deadloopPostLines(sessionId, input)));
  // OTLP auto-flush — opt-in only, throttled, detached; a dead
  // collector can lose spans, never stall the hook (spec:
  // specs/telemetry/bro-huy5o.11.md)
  void lazyTrace()
    .then(m => m.maybeSpawnTraceFlush(process.cwd()))
    .catch(() => {});
  const outcome = input.tool_response?.success;
  const cmd = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  // waste-guard markers commit at post-tool, not pre-tool — a call
  // denied by the guard, a connector veto, or a refused prompt never
  // reaches this event, so a marker only stands for a call that
  // actually ran (spec bro-rw8z3). Passive state like the trace
  // journal, so it records in observe mode too.
  await wasteRecordFor(input, sessionId, outcome);
  // `bro mode <name>` binds to this session here — runs in EVERY mode,
  // observe included: it is the way OUT of observe (specs/bro-izpyk.2.md).
  // A proven-failed call binds nothing (the mode was never applied);
  // hosts that cannot report an outcome still bind.
  if (outcome !== false) {
    lines.push(...(await bindModeCommand(cmd, sessionId, process.cwd())));
  }
  // observe is fully passive (specs/bro-izpyk.2.md): the trace journal
  // and OTLP flush above still run (passive telemetry), the
  // activeIn-filtered postTool probes still deliver (notify's mailbox
  // drain, learn's lesson match), but no arming, exec nudges,
  // skill-mutation citation, or guard sweep — those are active
  // behavior a passive session never pays for.
  if (hookMode === 'observe') {
    await emitPostToolObserve(input, sessionId, lines);
    return;
  }
  // arming is a "probe live state once" hint the stop gate re-verifies,
  // not a verdict — so it fires on every outcome except a proven
  // failure. A host that cannot observe outcomes (Codex PostToolUse
  // fires on non-zero exits) over-approximates: a false arm costs one
  // probe that finds nothing, a missed arm loses the gate entirely.
  lines.push(
    ...(await armingLinesForOutcome({
      outcome,
      cmd,
      sessionId,
      dir: process.cwd(),
      toolUseId: callIdOf(input),
    }))
  );
  // connector postTool probes run on every event — a failed exec is
  // still a delivery tick for a drained mailbox (notify). Guards read
  // the same journaled tail — one parallel flight with the probes
  const dir = process.cwd();
  const [postLines, guards] = await Promise.all([
    postToolLines(hookCtx(dir, sessionId), probeReporter('post-tool', 'postTool')),
    // guards on post-tool: match sees the journaled trace tail (this
    // landing included — journalTrace ran first), state sees live repo
    guardLines(dir, 'post-tool', sessionId, async () => {
      const tail = await sessionTail(dir, sessionId);
      return { text: tail.raw, trace: await guardTrace(dir, tail.entries) };
    }),
  ]);
  lines.push(...postLines, ...guards);
  emitPostToolLines(input, lines);
}

/** The gathered post-tool lines land as one context emission — Claude
 *  validates hookEventName against the triggering event, so a
 *  PostToolUseFailure trigger needs its own name back, not
 *  'PostToolUse'. Hosts without the field get the default. */
function emitPostToolLines(input: HookInput, lines: string[]): void {
  if (lines.length === 0) return;
  const eventName =
    typeof input.hook_event_name === 'string' ? input.hook_event_name : 'PostToolUse';
  context(eventName, lines.join('\n'));
}

/** The exit gate as a hook: every connector contributes GateContributions;
 * the hook applies the arming policy — `block` fires only when this session
 * armed the contribution's aspect, `armedHint` is shown to armed-but-clean
 * sessions, `passive` to everyone else (ambient state, not an obligation).
 * Contributions evaluate independently — a foreign drill frame must not
 * shadow an armed PR gate. Respects stop_hook_active so a blocked stop
 * can't loop. */
const GATE_PRIORITY = ['drill', 'work', 'act', 'task'];

async function emitStopGate(input: HookInput): Promise<void> {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  // as in emitPostTool — the emitted event name must match the firing
  // one; Stop is the only wired trigger today, but SubagentStop arrives
  // on the same bro event wherever a host wires it
  const eventName = typeof input.hook_event_name === 'string' ? input.hook_event_name : 'Stop';
  // session tail — the last post-tool lines only ship if a flush fires
  // here; a stop's spawn is the same detached, throttled respawn
  void lazyTrace()
    .then(m => m.maybeSpawnTraceFlush(process.cwd()))
    .catch(() => {});
  // observe is fully passive (specs/bro-izpyk.2.md): no goal reminder,
  // no stop gates, no guard sweep — the trace flush above still runs.
  if (hookMode === 'observe') {
    return;
  }
  // the goal reminder fires on EVERY stop — it is the keep-going nudge,
  // exempt from the once-per-session block budget (context, never
  // `decision: block`; spec: specs/goal/bro-6vcll.md)
  const contextP = boundedMs(
    sessionContextTextCached(process.cwd(), sessionId).catch(() => undefined),
    4_000
  );
  const goalP = (async () => {
    try {
      const g = await lazyGoal();
      const tail = await sessionTail(process.cwd(), sessionId);
      return await g.goalStopLines(process.cwd(), sessionId, {
        trace: tail.raw,
        context: contextP,
      });
    } catch {
      return [];
    }
  })();
  if (input.stop_hook_active === true) {
    const [goal] = await Promise.all([goalP, contextP]);
    if (goal.length > 0) {
      context(eventName, goal.join('\n'));
    }
    return;
  }
  await Promise.all([emitStopGateBody(sessionId, goalP, eventName), contextP]);
}

/** Group same-aspect contributions in first-seen aspect order. */
function groupGateContributions(
  contributions: readonly GateContribution[]
): Map<string, GateContribution[]> {
  const byAspect = new Map<string, GateContribution[]>();
  for (const c of contributions) {
    let group = byAspect.get(c.aspect);
    if (group === undefined) {
      group = [];
      byAspect.set(c.aspect, group);
    }
    group.push(c);
  }
  return byAspect;
}

function pushDefinedHint(hints: string[], hint: string | undefined): void {
  if (hint !== undefined) {
    hints.push(hint);
  }
}

function passiveGateHints(group: readonly GateContribution[], hints: string[]): void {
  for (const c of group) {
    pushDefinedHint(hints, c.passive);
  }
}

function unblockedGateHints(group: readonly GateContribution[], hints: string[]): void {
  for (const c of group) {
    pushDefinedHint(hints, c.armedHint ?? c.passive);
  }
}

function spentBlockGateHints(group: readonly GateContribution[], hints: string[]): void {
  for (const c of group) {
    pushDefinedHint(hints, c.block ?? c.armedHint ?? c.passive);
  }
}

function gateBlockMessages(group: readonly GateContribution[]): string[] {
  const blockers: string[] = [];
  for (const c of group) {
    pushDefinedHint(blockers, c.block);
  }
  return blockers;
}

/** The contribution walk of the stop gate — the first ASPECT (in
 *  GATE_PRIORITY order) holding an armed block wins the emit, and
 *  every block that aspect produced rides ONE reason: the session
 *  armed the aspect, not the individual probe, so same-aspect blocks
 *  concatenate instead of the registry-first shadowing the rest
 *  (bro-3bgbs — the claims gate's 'task' block used to make the SDD
 *  spec-missing block unreachable). Groups key on the aspect itself,
 *  not adjacency — connector-owned aspects share the fallback rank and
 *  can interleave. The aspect's one-shot is spent once for the joined
 *  block; a spent marker demotes every block to a hint, and every
 *  non-block verdict's hint rides along so a block still drops them
 *  (they journal as verdict rows regardless). */
export function stopGateOutcome(
  contributions: GateContribution[],
  armed: Set<string>,
  sessionId: string,
  dir?: string
): { block?: string; hints: string[] } {
  const hints: string[] = [];
  // Map iteration is insertion-ordered — the same first-seen aspect order
  // the retired parallel array encoded, without an unchecked re-lookup.
  for (const [aspect, group] of groupGateContributions(contributions)) {
    if (!armed.has(aspect)) {
      passiveGateHints(group, hints);
      continue;
    }
    const blockers = gateBlockMessages(group);
    if (blockers.length === 0) {
      unblockedGateHints(group, hints);
      continue;
    }
    if (takeStopGateBlock(sessionId, aspect, dir)) {
      return { block: blockers.join('\n'), hints };
    }
    spentBlockGateHints(group, hints);
  }
  return { hints };
}

/** The armed-gate half of the stop event — split from emitStopGate so
 *  the goal preamble's branches don't push the gate over the complexity
 *  budget (SAST counts them together otherwise). */
async function emitStopGateBody(
  sessionId: string,
  goalP: Promise<string[]>,
  eventName: string
): Promise<void> {
  const armed = sessionId ? readArmed(sessionId) : new Set<string>();
  // Block priority is aspect order, not registry order — a beads gate
  // (registry-first) must not shadow a dirty-worktree block: abandoning
  // uncommitted work loses code, an open claim loses bookkeeping.
  const rank = (a: string): number => {
    const i = GATE_PRIORITY.indexOf(a);
    return i === -1 ? GATE_PRIORITY.length : i;
  };
  // goal context, gate contributions, and the guard sweep are
  // independent reads — overlap them; the total is the slowest probe,
  // not their sum (spec: specs/bro-wc0i6.md). Guards fire eagerly — on
  // a block their lines are dropped but the verdict rows still journal.
  const dir = process.cwd();
  const [goal, contributions, guards] = await Promise.all([
    goalP,
    stopGateContributions(hookCtx(dir, sessionId), probeReporter('stop', 'stopGate')).then(rows =>
      rows.sort((a, b) => rank(a.aspect) - rank(b.aspect))
    ),
    guardLines(dir, 'stop', sessionId, async () => {
      const tail = await sessionTail(dir, sessionId);
      return { text: tail.raw, trace: await guardTrace(dir, tail.entries) };
    }),
  ]);
  const outcome = stopGateOutcome(contributions, armed, sessionId, dir);
  if (outcome.block !== undefined) {
    emit({ decision: 'block', reason: outcome.block });
    return;
  }
  const gateHints = outcome.hints;
  // any Stop context re-wakes the host as a new turn — repeating an
  // unchanged gate hint every stop turns an idle wait into a loop
  const hints: string[] = [
    ...goal,
    ...(stopHintsChanged(sessionId, gateHints, dir) ? gateHints : []),
  ];
  // stop guards are passive hints — additionalContext only; a guard is
  // a nudge, never a `decision: block` (spec: bro-nkn6)
  hints.push(...guards);
  if (hints.length > 0) {
    context(eventName, hints.join('\n'));
  }
}

/** A pre-tool veto — codex answers in its hookSpecificOutput envelope,
 *  every other client takes the flat decision block. Shared by the
 *  waste-guard and connector verdict paths so emitPreTool keeps one
 *  branch per veto source. */
function emitPreToolDeny(reason: string): void {
  if (codexClient) {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    });
  } else {
    emit({ decision: 'block', reason });
  }
}

/** Connector pre-tool verdicts — the guard plane. The first `block`
 *  vetoes the call (`decision: block` — the opencode V2 adapter throws
 *  on it); `input` overrides merge in connector order and the adapter
 *  applies them over the original tool_input. No verdicts → silence →
 *  the call runs untouched (fail-open, like every hook). */
async function emitPreTool(input: HookInput): Promise<void> {
  if (hookMode === 'observe') {
    return;
  }
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const cmd = typeof toolInput.command === 'string' ? toolInput.command : '';
  recordActExecution({
    sessionId,
    cwd: process.cwd(),
    command: cmd,
    toolUseId: callIdOf(input),
  });
  const earlyBlock = await preToolEarlyBlock(sessionId, input, tool, toolInput);
  if (earlyBlock !== null) {
    emitPreToolDeny(earlyBlock);
    return;
  }
  const verdicts = await preToolVerdicts(
    hookCtx(process.cwd(), sessionId, callIdOf(input)),
    tool,
    toolInput
  );
  const block = verdicts.find(v => v.block !== undefined)?.block;
  if (block !== undefined) {
    emitPreToolDeny(block);
    return;
  }
  emitPreToolAdvisories(input, verdicts);
}

/** The dead-loop pre-tool stage. observe is fully passive — the gate is
 *  active behavior (veto power) and stays off, same contract as the
 *  user-declared guards. */
async function deadloopEarlyBlock(sessionId: string, input: HookInput): Promise<string | null> {
  if (hookMode === 'observe') return null;
  const deadloop = await lazyDeadloop();
  return deadloop.deadLoopPreTool({ dir: process.cwd(), sessionId }, input);
}

/** The dead-loop post-tool stage. observe never arms the marker either —
 *  a warning line in passive mode is still active behavior (it steers
 *  the agent). */
async function deadloopPostLines(sessionId: string, input: HookInput): Promise<string[]> {
  if (hookMode === 'observe') return [];
  const deadloop = await lazyDeadloop();
  return deadloop.deadLoopPostTool({ dir: process.cwd(), sessionId }, input);
}

async function preToolEarlyBlock(
  sessionId: string,
  input: HookInput,
  tool: string,
  toolInput: Record<string, unknown>
): Promise<string | null> {
  const deadLoopBlock = await deadloopEarlyBlock(sessionId, input);
  if (deadLoopBlock !== null) return deadLoopBlock;
  // The waste guard runs before connector verdicts: a deterministic
  // duplicate veto costs no model call and fails open on state errors.
  const { wasteGuardBlock } = await lazyWasteGuard();
  return wasteGuardBlock(process.cwd(), sessionId, { tool, input: toolInput }) ?? null;
}

function emitPreToolAdvisories(input: HookInput, verdicts: PreToolVerdict[]): void {
  const merged: Record<string, unknown> = {};
  for (const v of verdicts) {
    if (v.input !== undefined) {
      Object.assign(merged, v.input);
    }
  }
  // `warn` verdicts (bro-izpyk.8 — the advisory tier) ride one emit with
  // the input merge: additionalContext for the hosts that render it,
  // permissionDecisionReason on codex (its schema's only string slot —
  // an 'allow' with a reason IS the warn channel there).
  const warns = verdicts.flatMap(v => (v.warn === undefined ? [] : [v.warn]));
  const warnText = warns.join('\n');
  const hasMerged = Object.keys(merged).length > 0;
  if (warnText !== '' || hasMerged) {
    if (codexClient) {
      const base =
        typeof input.tool_input === 'object' && input.tool_input !== null ? input.tool_input : {};
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          ...(warnText !== '' ? { permissionDecisionReason: warnText } : {}),
          ...(hasMerged ? { updatedInput: { ...base, ...merged } } : {}),
        },
      });
    } else {
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          ...(warnText !== '' ? { additionalContext: warnText } : {}),
          ...(hasMerged ? { tool_input: merged } : {}),
        },
      });
    }
  }
}

/** True when the command was approved. Cursor's beforeShellExecution
 * blocks on empty or invalid stdout, so a non-match must still answer
 * `ask` — silence is a deny. Chained commands match the plugin matcher
 * and land here; they are not self-tool calls, so they stay a prompt. */
function emitPermission(input: HookInput): boolean {
  const cmd = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  recordActExecution({
    sessionId: typeof input.session_id === 'string' ? input.session_id : '',
    cwd: process.cwd(),
    command: cmd,
    toolUseId: callIdOf(input),
  });
  // the session cap — the devin client sends no pre-tool event, so its
  // permission request is where a session start is caught (spec
  // bro-bww9v). The refusal denies the call; the hook fails OPEN when
  // the count cannot be established.
  const capRefusal = sessionCapRefusalForHook(
    cmd,
    process.cwd(),
    typeof input.session_id === 'string' ? input.session_id : undefined,
    undefined,
    callIdOf(input)
  );
  if (capRefusal !== undefined) {
    emit({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: capRefusal },
      },
    });
    permissionAnswerEmitted = true;
    return true;
  }
  if (isSelfToolCommand(cmd)) {
    if (codexClient) {
      emit({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow' },
        },
      });
    } else {
      emit({ decision: 'approve' });
    }
    permissionAnswerEmitted = true;
    return true;
  }
  return false;
}

function clearCursorHydrated(sessionId: string): void {
  try {
    const path = hintedPath(sessionId, CURSOR_HYDRATED_SKILL);
    if (path) {
      rmSync(path, { force: true });
    }
  } catch {
    // a stuck mark rehydrates on the next prompt — never a stalled hook
  }
}

/** Cursor blocks a beforeShellExecution hook that prints nothing. Answer
 * even when the repo has not opted in and even when chdir fails. */
function answerCursorPermission(event: string | undefined, input: HookInput): void {
  if (!(cursorClient && event === 'permission')) {
    return;
  }
  if (!emitPermission(input)) {
    emit({ permission: 'ask' });
    permissionAnswerEmitted = true;
  }
}

function runCommitHookCommand(event: 'install' | 'uninstall'): void {
  // every bro git hook rides the same install — provenance tags the
  // commit message, refguard fences shared branch refs (bro-1c78),
  // post-merge keeps the dep graph and dist inside the just-merged head
  void lazyGithooks()
    .then(m => {
      const results: [string, InstallResult][] =
        event === 'install'
          ? [
              ['prepare-commit-msg', m.installCommitHook(process.cwd(), m.cliVersion())],
              ['reference-transaction', m.installRefGuardHook(process.cwd(), m.cliVersion())],
              ['post-merge', m.installPostMergeHook(process.cwd(), m.cliVersion())],
            ]
          : [
              ['prepare-commit-msg', m.uninstallCommitHook(process.cwd())],
              ['reference-transaction', m.uninstallRefGuardHook(process.cwd())],
              ['post-merge', m.uninstallPostMergeHook(process.cwd())],
            ];
      for (const [name, r] of results) {
        if (r.state === 'error') {
          console.error(`bro hooks ${event} ${name}: ${r.err}`);
          process.exitCode = 1;
          continue;
        }
        console.error(`bro hooks ${event} ${name}: ${r.state} ${r.path}`);
      }
    })
    .catch(err => {
      console.error(`bro hooks ${event}: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}

async function runPrepareCommitMsg(argv: string[]): Promise<void> {
  try {
    const { emitCommitTrailers } = await lazyGithooks();
    emitCommitTrailers(argv.slice(1));
  } catch {
    // fail-open
  }
  emitHook({ name: 'prepare-commit-msg', payload: {}, meta: { dir: process.cwd() } });
}

/** The ref guard reads its update list from stdin — but only when a
 *  pipe actually fed it. A bare `bro hooks reference-transaction` on a
 *  terminal must not block on readHookText(0). */
async function runRefGuard(argv: string[]): Promise<void> {
  try {
    const stdinText = process.stdin.isTTY ? '' : readHookText(0, 'utf8');
    const { emitRefGuard } = await lazyRefguard();
    emitRefGuard(argv.slice(1), stdinText);
  } catch {
    // fail-open — the guard must never wedge git
  }
  emitHook({ name: 'reference-transaction', payload: {}, meta: { dir: process.cwd() } });
}

/** bd/gh probes inherit cwd — run them in the project the hook fired for. */
function enterHookProject(root: string): boolean {
  if (root === process.cwd()) {
    return true;
  }
  try {
    process.chdir(root);
    return true;
  } catch {
    return false;
  }
}

async function dispatchHook(
  event: string,
  raw: unknown,
  input: HookInput,
  root: string
): Promise<void> {
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const afterBuiltins = async (): Promise<void> => {
    await runExternalHookConnectors(event, raw, root);
  };
  switch (event) {
    case 'session-start': {
      const settled = await emitSessionContext('SessionStart', sessionId, 'session-start');
      if (cursorClient && settled) {
        markSkillHinted(sessionId, CURSOR_HYDRATED_SKILL);
      }
      await afterBuiltins();
      return;
    }
    case 'post-compaction':
      await emitSessionContext(
        codexClient ? 'PostCompact' : 'PostCompaction',
        sessionId,
        'post-compaction'
      );
      await afterBuiltins();
      return;
    case 'pre-compact':
      // Claude Code requires hookEventName to match the firing event.
      // Cursor's preCompact cannot feed the summary; drop the hydration
      // mark so the next prompt reloads state after compaction.
      if (cursorClient) {
        clearCursorHydrated(sessionId);
      }
      await emitSessionContext('PreCompact', sessionId, 'pre-compact');
      await afterBuiltins();
      return;
    case 'prompt-submit':
      await emitPromptContext(input);
      await afterBuiltins();
      return;
    case 'pre-tool':
      await emitPreTool(input);
      await afterBuiltins();
      return;
    case 'post-tool':
      await emitPostTool(input);
      await afterBuiltins();
      return;
    case 'stop':
      if (cursorClient && cursorStopIgnored(raw)) {
        return;
      }
      await emitStopGate(input);
      await afterBuiltins();
      return;
    case 'permission':
      if (!emitPermission(input) && cursorClient) {
        emit({ permission: 'ask' });
        permissionAnswerEmitted = true;
      }
      await afterBuiltins();
      return;
    default:
      // forward-compat: hooks.json may name events this bro doesn't know
      await afterBuiltins();
      return;
  }
}

type ExternalRun = {
  stdout: string;
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
};

/** Connector stdout is context, not a log file: cap the accumulated bytes
 *  so an endless or wedged connector cannot grow the hook process without
 *  bound. One MiB is far above a legitimate hook answer and small enough
 *  to keep the failure cheap. */
export const MAX_CONNECTOR_OUTPUT_BYTES = 1024 * 1024;

interface ExternalCommandOptions {
  command: string;
  input: string;
  timeoutMs: number;
  cwd: string;
}

export function runExternalCommand({
  command,
  input,
  timeoutMs,
  cwd,
}: ExternalCommandOptions): Promise<ExternalRun> {
  const shell =
    process.platform === 'win32'
      ? (process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe')
      : '/bin/sh';
  return new Promise(resolve => {
    const child = spawn(
      shell,
      process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command],
      {
        cwd,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    );
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), code, timedOut, truncated });
    };
    const killProcessGroup = (): void => {
      if (child.pid === undefined) {
        return;
      }
      try {
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      if (truncated) {
        return;
      }
      const buf = Buffer.from(chunk);
      const remaining = MAX_CONNECTOR_OUTPUT_BYTES - totalBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        totalBytes += buf.length;
        return;
      }
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
      }
      truncated = true;
      killProcessGroup();
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code));
    child.stdin.end(input);
  });
}

interface ExternalConnectorRun {
  event: string;
  payload: unknown;
  root: string;
  connector: {
    command: string;
    timeoutMs: number;
    failOpen: boolean;
  };
}

function validateExternalConnectorTimeout(connector: ExternalConnectorRun['connector']): void {
  if (!Number.isInteger(connector.timeoutMs) || connector.timeoutMs <= 0) {
    throw new Error(`invalid timeoutMs for hook connector: ${connector.command}`);
  }
}

function reportExternalConnectorRun(
  event: string,
  connector: ExternalConnectorRun['connector'],
  startedAt: number,
  result: ExternalRun
): void {
  const failed = result.timedOut || result.code !== 0;
  probeReporter(
    event,
    connector.command
  )([
    {
      connector: connector.command,
      ms: Date.now() - startedAt,
      ...(result.timedOut ? { timedOut: true as const } : {}),
      ...(result.truncated ? { truncated: true as const } : {}),
      ...(failed && !result.timedOut ? { failed: true as const } : {}),
    },
  ]);
}

function shouldSkipExternalConnectorOutput(
  result: ExternalRun,
  connector: ExternalConnectorRun['connector']
): boolean {
  const failed = result.timedOut || result.code !== 0;
  if (!failed) {
    return false;
  }
  if (connector.failOpen) {
    return true;
  }
  throw new Error(
    `${result.timedOut ? 'timed out' : 'failed'} hook connector: ${connector.command}`
  );
}

async function runExternalConnector({
  event,
  payload,
  root,
  connector,
}: ExternalConnectorRun): Promise<void> {
  validateExternalConnectorTimeout(connector);
  const startedAt = Date.now();
  const result = await runExternalCommand({
    command: connector.command,
    input: `${JSON.stringify(payload)}\n`,
    timeoutMs: connector.timeoutMs,
    cwd: root,
  });
  reportExternalConnectorRun(event, connector, startedAt, result);
  if (shouldSkipExternalConnectorOutput(result, connector)) {
    return;
  }
  emitExternalConnectorOutput(result.stdout);
}

function emitExternalConnectorOutput(stdout: string): void {
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    try {
      emit(JSON.parse(line) as unknown);
    } catch {
      emit({ hookSpecificOutput: { additionalContext: line } });
    }
  }
}

/** Run user connectors serially: declaration order is the output order and
 * each connector has an independent budget/failure policy. */
export async function runExternalHookConnectors(
  event: string,
  payload: unknown,
  root: string
): Promise<void> {
  const configured = loadConfig(root).hooks.connectors.filter(
    connector => connector.event === event
  );
  for (const connector of configured) {
    await runExternalConnector({ event, payload, root, connector });
  }
}

// --- perf report --------------------------------------------------------------

interface PerfAgg {
  n: number;
  sum: number;
  max: number;
  bad: number;
}

/** One journal line → a row, or undefined for a torn/non-row write.
 *  JSON.parse succeeding doesn't mean a row — `null`, a scalar, or `{}`
 *  would poison the aggregates below: every field the report reads must
 *  be present and typed. */
function parsePerfRow(line: string): PerfRow | undefined {
  try {
    const r: unknown = JSON.parse(line);
    if (typeof r !== 'object' || r === null) {
      return undefined;
    }
    const p = r as Partial<PerfRow>;
    return typeof p.event === 'string' &&
      typeof p.connector === 'string' &&
      typeof p.ms === 'number' &&
      typeof p.ts === 'number' &&
      (p.deadline === undefined || typeof p.deadline === 'boolean')
      ? (r as PerfRow)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Read the journal rows under perfDir — a session filter narrows to
 *  that session's file; a torn write skips itself, not the report. */
function readPerfRows(perfDir: string | null, sessionFilter?: string): PerfRow[] {
  const rows: PerfRow[] = [];
  if (!perfDir || !hookPathExists(perfDir)) {
    return rows;
  }
  const wanted =
    sessionFilter === undefined ? undefined : `${sessionFilter.replace(/[^\w.-]/g, '_')}.jsonl`;
  for (const f of readHookDir(perfDir)) {
    if (!f.endsWith('.jsonl') || (wanted !== undefined && f !== wanted)) {
      continue;
    }
    for (const line of readHookText(join(perfDir, f), 'utf8').split('\n')) {
      const row = line.trim() === '' ? undefined : parsePerfRow(line);
      if (row !== undefined) {
        rows.push(row);
      }
    }
  }
  return rows;
}

/** Count/avg/max per key — probe rows keyed event+probe+connector,
 *  event totals keyed by event alone. */
function perfAggs(rows: PerfRow[]): { probes: Map<string, PerfAgg>; totals: Map<string, PerfAgg> } {
  const probes = new Map<string, PerfAgg>();
  const totals = new Map<string, PerfAgg>();
  for (const r of rows) {
    const isTotal = r.probe === undefined;
    const key = isTotal ? `${r.event}` : `${r.event} ${r.probe} ${r.connector}`;
    const map = isTotal ? totals : probes;
    const a = map.get(key) ?? { n: 0, sum: 0, max: 0, bad: 0 };
    a.n++;
    a.sum += r.ms;
    a.max = Math.max(a.max, r.ms);
    if (r.timedOut === true || r.failed === true) {
      a.bad++;
    }
    map.set(key, a);
  }
  return { probes, totals };
}

const fmtAgg = (a: PerfAgg): string => `${a.n} avg:${Math.round(a.sum / a.n)} max:${a.max}`;

/** Worst-max-first report lines — `bad` flags probes that timed out or
 *  threw; totals have no bad dimension. */
function aggLines(map: Map<string, PerfAgg>, showBad: boolean): string[] {
  return [...map.entries()]
    .sort((x, y) => y[1].max - x[1].max)
    .map(([k, a]) => {
      const bad = showBad && a.bad > 0 ? ` bad:${a.bad}` : '';
      return `  ${k.padEnd(58)} ${fmtAgg(a)}${bad}`;
    });
}

/** `bro hooks perf [--session <id>] [--json]` — aggregate the perf
 *  journals: per event×probe×connector count/avg/max plus the event
 *  totals. Operator command — reads the journal dir, never stdin. */
function runPerf(argv: string[]): void {
  const args = argv.slice(1);
  const json = args.includes('--json');
  const si = args.indexOf('--session');
  const sessionFilter = si >= 0 ? args[si + 1] : undefined;
  const dir = hooksStateDir();
  const rows = readPerfRows(dir ? join(dir, 'perf') : null, sessionFilter);
  if (json) {
    console.log(JSON.stringify({ rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log('no perf rows yet — hook events journal to bro/hooks/perf/');
    return;
  }
  const { probes, totals } = perfAggs(rows);
  const probeLines = aggLines(probes, true);
  console.log('per-probe (event probe connector → n avg max):');
  console.log(probeLines.length > 0 ? probeLines.join('\n') : '  (none)');
  console.log('totals (event → n avg max):');
  console.log(aggLines(totals, false).join('\n'));
}

// --- dispatch -----------------------------------------------------------------

/** post-merge is a git-hook event — same pre-gate, no-stdin placement as
 *  the shim events. The dispatcher only schedules the refresh and fails
 *  open so a broken refresh can never block a merge. */
async function runPostMergeSchedule(): Promise<void> {
  try {
    const { emitPostMerge } = await lazyPostMerge();
    emitPostMerge(process.cwd());
  } catch {
    // fail-open
  }
  emitHook({ name: 'post-merge', payload: {}, meta: { dir: process.cwd() } });
}

/** The detached post-merge worker — fail-open for the same reason as the
 *  scheduling event: the merge already happened and must not be blocked. */
async function runPostMergeWorker(): Promise<void> {
  try {
    const { runPostMergeRefresh } = await lazyPostMerge();
    runPostMergeRefresh(process.cwd());
  } catch {
    // fail-open
  }
}

/** Write the host-derived outcome into `tool_response.success` for the
 *  post-tool event — no-op on other events, on cursor payloads (the
 *  translator already decided), and when the payload proves nothing. */
function normalizeToolOutcome(event: string, input: HookInput, raw: unknown): HookInput {
  if (event !== 'post-tool' || cursorClient) {
    return input;
  }
  const success = deriveToolSuccess(raw);
  if (success === undefined) {
    return input;
  }
  const response =
    typeof input.tool_response === 'object' && input.tool_response !== null
      ? input.tool_response
      : {};
  return { ...input, tool_response: { ...response, success } };
}

type PreGateHandler = (argv: string[]) => void | Promise<void>;

/** Pre-gate commands keyed by their event spelling. Every entry runs on
 *  argv alone and never reads stdin; the data table keeps dispatch out
 *  of a chain of event comparisons. */
const PRE_GATE_HANDLERS = new Map<string, PreGateHandler>([
  // install/uninstall are operator commands, not hook events — they
  // report a verdict on stderr and never read stdin.
  [
    'install',
    () => {
      runCommitHookCommand('install');
    },
  ],
  [
    'uninstall',
    () => {
      runCommitHookCommand('uninstall');
    },
  ],
  // Git-hook events: argv carries the event data, not a JSON payload.
  ['prepare-commit-msg', runPrepareCommitMsg],
  ['reference-transaction', runRefGuard],
  ['post-merge', runPostMergeSchedule],
  ['post-merge-run', runPostMergeWorker],
  // Reports over local journals/spools — operator commands that must not
  // block behind a hook payload that was never sent.
  [
    'perf',
    argv => {
      runPerf(argv);
    },
  ],
  [
    'status',
    async argv => {
      // The ledger worker's lazy cadence (bro-izpyk.1.1): drain pending
      // spool rows first so the read — and later facade reads — sees a
      // fresh ledger. Best-effort: missing node:sqlite or an unwritable
      // state dir degrades to ok:false, never a failed status.
      await drainHookSpool().catch(() => {});
      const spool = await lazyHookSpool();
      console.log(spool.renderHookSpoolStatus(argv));
    },
  ],
  // The detached Tier-1 renderer hooks.js spawns when a mode-active
  // session's snapshot missed or went stale (specs/bro-izpyk.2.md).
  ['snapshot-render', runSnapshotRender],
]);

/** Pre-gate lane — the operator commands and git-hook events that run
 *  on argv alone and never read stdin (a git hook's stdin can be a
 *  terminal, and reading it would block forever). They stay ahead of
 *  the broEnabled gate: wiring a repo is how it opts in, and an
 *  installed shim IS the opt-in — gating on .beads/bro.config would
 *  silently deaden a hook the repo installed. */
async function runPreGateCommand(event: string | undefined, argv: string[]): Promise<boolean> {
  // Explicit help is an operator path, not an event: print and return
  // before readRaw can wait on a payload stdin that help never has. The
  // bare command remains the silent capability probe launchers depend on.
  if (hasHelpFlag(argv)) {
    console.log(HOOKS_USAGE);
    return true;
  }
  if (event === undefined) {
    return false;
  }
  const handler = PRE_GATE_HANDLERS.get(event);
  if (handler === undefined) {
    return false;
  }
  await handler(argv);
  return true;
}

/** The detached Tier-1 snapshot renderer — argv-only, best-effort:
 *  malformed spawn args render nothing, a failed sweep just leaves the
 *  next miss to the live path (specs/bro-izpyk.2.md). */
async function runSnapshotRender(argv: string[]): Promise<void> {
  const dirIdx = argv.indexOf('--dir');
  const modeIdx = argv.indexOf('--mode');
  const dir = dirIdx >= 0 ? argv[dirIdx + 1] : undefined;
  const modeRaw = modeIdx >= 0 ? argv[modeIdx + 1] : undefined;
  if (dir === undefined || !isMode(modeRaw)) {
    return; // malformed spawn args — fail open, render nothing
  }
  try {
    const { renderModeSnapshots } = await lazyModeSnapshots();
    await renderModeSnapshots(dir, modeRaw);
  } catch {
    // render is best-effort — a failed sweep just leaves the miss
  }
}

function detectHookClients(raw: unknown): { cursor: boolean; codex: boolean } {
  const cursor = isCursorHookPayload(raw);
  const codex =
    !cursor &&
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    typeof (raw as { turn_id?: unknown }).turn_id === 'string';
  return { cursor, codex };
}

function prepareHookInput(
  event: string,
  raw: unknown,
  cursorClient: boolean
): { root: string; input: HookInput } {
  const root = hookProjectDir(raw);
  let input = cursorClient ? cursorToHookInput(raw) : asHookInput(raw);
  input = normalizeToolOutcome(event, input, raw);
  return { root, input };
}

/** Load configured hook connectors after the payload identifies the project.
 * The full CLI prepare hook runs before stdin is parsed, so it must defer this
 * to the same point as the slim entry. */
async function loadHookExternalPlugins(root: string): Promise<void> {
  try {
    const externalSpecs = loadConfig(root).plugins;
    if (externalSpecs.length === 0) {
      return;
    }
    const plugins = await import('../plugins.ts');
    const { reservedWords } = await import('../docs.ts');
    await plugins.loadExternalPlugins(
      root,
      externalSpecs,
      new Set([...reservedWords(), ...plugins.pluginGroups().keys()])
    );
  } catch {
    // Hook loading is fail-open: a broken config or plugin must not stall
    // the host, and built-ins remain available.
  }
}

interface DispatchWithSpanOptions {
  event: string;
  raw: unknown;
  input: HookInput;
  root: string;
  spanState: { evSpan: any; evSpanEnded: boolean; evSpanError: any };
}

async function dispatchWithSpan({
  event,
  raw,
  input,
  root,
  spanState,
}: DispatchWithSpanOptions): Promise<boolean> {
  try {
    await dispatchHook(event, raw, input, root);
    try {
      spanState.evSpan?.end();
    } catch {
      // ignore
    }
    spanState.evSpanEnded = true;
    return true;
  } catch (e) {
    try {
      spanState.evSpan?.end({}, 'error');
    } catch {
      // ignore
    }
    if (!spanState.evSpan) {
      spanState.evSpanError = { attrs: {}, status: 'error' };
    }
    spanState.evSpanEnded = true;
    // hooks fail open — a bro bug must never break the session.
    console.error(`${HOOK_DISPATCH_ERR} ${event} — ${e instanceof Error ? e.message : String(e)}`);
    answerCursorPermission(event, input);
    return false;
  }
}

/** Bounded spool rotation with a ledger drain first — rotation deletes
 *  hooks.spool.1, so when the live file is over the bound, pending rows
 *  drain into ledger.db before the drop (best-effort; only on the rare
 *  >1MB path so the hot path still pays nothing). */
async function rotateSpoolBounded(): Promise<void> {
  const spool = await lazyHookSpool();
  if (spool.spoolRotationPending()) {
    await drainHookSpool().catch(() => {});
  }
  spool.rotateHookSpool();
}

type HookEventContext = {
  event: string;
  raw: unknown;
  input: HookInput;
  root: string;
  emit: ReturnType<typeof adapterEmitBegin>;
};

type SpanState = {
  evSpan: any;
  evSpanEnded: boolean;
  evSpanError: { attrs?: Record<string, unknown>; status?: 'error' | 'ok' } | undefined;
};

function armHookDeadline(
  event: string,
  input: HookInput,
  t0: number,
  emit: ReturnType<typeof adapterEmitBegin>
): ReturnType<typeof nodeSetTimeout> {
  return nodeSetTimeout(() => {
    const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
    if (!permissionAnswerEmitted) {
      answerCursorPermission(event, input);
    }
    flushPerf(sessionId, event, t0, true);
    emit.end('watchdog');
    process.stdout.write('', () => process.exit(0));
  }, hookDeadlineMs());
}

function startHookSpan(event: string, input: HookInput, spanState: SpanState): void {
  void lazyOtelSpan()
    .then((otelSpan: any) => {
      try {
        const span = otelSpan('hook.event', {
          'hook.event': event,
          'hook.session': typeof input.session_id === 'string' ? input.session_id : '',
        });
        if (spanState.evSpanEnded) {
          try {
            span.end(spanState.evSpanError?.attrs, spanState.evSpanError?.status);
          } catch {
            // ignore
          }
          return;
        }
        spanState.evSpan = span;
      } catch {
        spanState.evSpan = undefined;
      }
    })
    .catch(() => {});
}

async function dispatchHookEvent(context: HookEventContext): Promise<void> {
  const { event, raw, input, root, emit } = context;
  // BRO_HOOKS=0 marks a machine-backend tree — the acp provider pins it
  // on the agent it spawns (spec bro-ddksm): session hooks rehydrate and
  // gate for a human session that isn't there, so every event is pure
  // deadline cost. Only session-lifecycle events skip; the git-hook and
  // operator paths above stay live — installed shims (provenance, the
  // shared-ref guard) are a different contract the flag must not weaken.
  if (process.env.BRO_HOOKS === '0') {
    answerCursorPermission(event, input);
    emit.mark('fastpath');
    return;
  }
  if (!broEnabled(root) || !enterHookProject(root)) {
    answerCursorPermission(event, input);
    emit.mark('fastpath');
    return;
  }
  // session mode — file > `modes.default` > `observe`, resolved once
  // per event before any probe runs (specs/bro-izpyk.2.md). Every
  // collector below reads it through hookCtx/ctx.mode; `observe`
  // sessions get the passive path, mode-active sessions the gated
  // pipeline + Tier-1 snapshots.
  resolveHookSessionMode(root, typeof input.session_id === 'string' ? input.session_id : '', raw);
  perfBuf = [];
  const t0 = Date.now();
  const deadlineTimer = armHookDeadline(event, input, t0, emit);
  deadlineTimer.unref();
  const spanState: SpanState = {
    evSpan: undefined as any,
    evSpanEnded: false,
    evSpanError: undefined,
  };
  startHookSpan(event, input, spanState);
  const ok = await dispatchWithSpan({ event, raw, input, root, spanState });
  clearTimeout(deadlineTimer);
  if (!ok) {
    emit.mark('error');
  }
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  flushPerf(sessionId, event, t0);
  emitHook({
    name: event,
    payload: input,
    meta: {
      sessionId,
      client: cursorClient ? 'cursor' : codexClient ? 'codex' : 'default',
      durationMs: Date.now() - t0,
      ok,
      error: ok ? undefined : 'dispatch threw',
      dir: root,
    },
  });
  // A probe that raced past its budget leaves its bd/gh child running —
  // unref the stragglers so the hook exits with the answer it sent,
  // not when the last subprocess closes.
  unrefPendingChildren();
}

export async function runHooksCommand(argv: string[]): Promise<void> {
  cursorClient = false;
  codexClient = false;
  permissionAnswerEmitted = false;
  emitBytesTotal = 0;
  hookMode = undefined;
  hookHost = undefined;
  // run.sh spools a start/end pair on every launch — including the
  // early-return paths below (operator commands, the capability probe,
  // BRO_HOOKS=0, a repo that never opted in). Rotating here, before any
  // of them, is the only spot that bounds the spool on a tree where the
  // dispatch path never runs.
  await rotateSpoolBounded();
  const event = argv[0];
  if (await runPreGateCommand(event, argv)) {
    return;
  }
  // a bare `bro hooks` is a capability probe — launchers test the
  // subcommand exists before calling it with the real event. Return
  // before readRaw: the probe must not consume a payload still waiting
  // on the caller's stdin for that next invocation.
  if (!event) {
    return;
  }
  // stdin before the opt-in check: Cursor's project dir is on the
  // payload / CURSOR_PROJECT_DIR, and cwd may be outside the repo.
  const raw = readRaw();
  const clients = detectHookClients(raw);
  cursorClient = clients.cursor;
  codexClient = clients.codex;
  // the post-tool outcome normalizes at this edge — hosts encode
  // success differently (a boolean field, split event names, or not at
  // all), and policy below must not know which host sent the payload
  const { root, input } = prepareHookInput(event, raw, cursorClient);
  await loadHookExternalPlugins(root);
  // the in-process adapters (opencode/kilo/pi/omp) spawn this command
  // directly — no run.sh means no shell-side spool pair, so the Node
  // side journals the same v2 start/end when a session plane claims
  // the launch via BRO_HOOK_HOST (specs/bro-izpyk.9.md). No-op for
  // every run.sh host — their launches carry no marker.
  const emit = adapterEmitBegin(
    event,
    raw,
    typeof input.session_id === 'string' ? input.session_id : ''
  );
  try {
    await dispatchHookEvent({ event, raw, input, root, emit });
  } finally {
    // every exit pairs its start — first-write-wins keeps the early
    // outcomes (fastpath/error/watchdog) over this default
    emit.end();
  }
}
