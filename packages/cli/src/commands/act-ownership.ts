/**
 * bro-1854 ownership-at-resolution state. Act commands write a local
 * resolution journal when an ownership verb learns its PR; hook events
 * correlate those entries with the shell call they wrapped and fold the
 * PR into the session's act-arm marker. Everything here is local-only
 * and fail-open: the journal is evidence for the coverage sweep, never
 * a gate on the command that wrote it.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  gitTry,
  normalizeRemote,
  stateCommonDir,
} from '@broject/core';
import { broCommandTail, shellCommandSegments } from './hook-command-classifiers.ts';

export const ACT_RESOLUTION_OWNERSHIP_VERBS = new Set([
  'wait',
  'resolve',
  'reply',
  'merge',
  'defer',
  'handoff',
]);

const JOURNAL_TTL_MS = 24 * 60 * 60 * 1000;
const EXECUTION_TTL_MS = 24 * 60 * 60 * 1000;
const PUSH_ASSOCIATION_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 1000;
const NON_ATTRIBUTING_PUSH_FLAGS = new Set([
  '--dry-run',
  '-n',
  '--delete',
  '-d',
  '--tags',
  '--all',
  '--mirror',
]);

interface ResolutionEntry {
  v: 1;
  at: number;
  pid: number;
  cwd: string;
  verb: string;
  repo: string;
  pr: number;
  source: string;
}

interface ExecutionContext {
  v: 1;
  at: number;
  sessionId: string;
  cwd: string;
  toolUseId: string;
  actCwds: string[] | null;
}

interface ResolutionTarget {
  repo: string;
  pr: number;
  source: string;
}

interface RootProbe {
  dir: string;
  kind: 'act-resolutions' | 'hook-executions';
}

interface AtomicWrite {
  path: string;
  text: string;
}

interface PruneProbe {
  root: string;
  ttlMs: number;
}

export interface ActCommandExecution {
  sessionId: string;
  cwd: string;
  command: string;
  toolUseId?: string;
}

interface ExecutionLocation extends ActCommandExecution {
  root: string;
}

interface PathProbe {
  path: string;
}

interface CwdProbe {
  entryCwd: string;
  hookCwd: string;
}

interface ConsumeProbe extends PathProbe {
  claimer: string;
}

interface ResolutionQuery {
  dir: string;
  verbs: string[];
  since?: number;
  cwd: string;
  claimer: string;
  executionCwds?: readonly string[] | null;
}

interface ClaimCursor extends ResolutionQuery {
  root: string;
  verbSet: Set<string>;
  invocationCounts: Map<string, number>;
  until: number;
  windowSince?: number;
}

interface EntryProbe {
  entry: ResolutionEntry;
  cursor: ClaimCursor;
}

interface ClaimProbe extends PathProbe {
  entry: ResolutionEntry;
  cursor: ClaimCursor;
}

interface BranchCommand {
  command: string;
  branch: string;
  allowImplicit?: boolean;
}

export interface PushCwdProbe {
  command: string;
  startDir: string;
}

interface PushSegmentProbe {
  words: readonly string[];
  branch: string;
  allowImplicit: boolean;
}

interface RefspecProbe {
  refspec: string;
  branch: string;
}

interface BranchProbe {
  dir: string;
  branch: string;
}

interface CacheRowProbe {
  row: CachedStateRow;
  branch: string;
}

let activeVerb: string | undefined;
const journaled = new Set<string>();

/** The dispatch layer's current act verb. One CLI process runs one act
 *  command; library callers that do not set this simply do not journal. */
export function setActCommandVerb(verb: string | undefined): void {
  activeVerb = verb;
  if (verb === undefined) {
    journaled.clear();
  }
}

function stateRoot(probe: RootProbe): string | null {
  const common = gitCommonDir(probe.dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  return probe.kind === 'act-resolutions'
    ? join(common, 'bro', 'act-resolutions')
    : join(common, 'bro', 'hooks', 'executions');
}

function writeAtomic(write: AtomicWrite): void {
  const tmp = `${write.path}.tmp.${process.pid}`;
  writeFileSync(tmp, write.text);
  renameSync(tmp, write.path);
}

function pruneJsonFiles(probe: PruneProbe): void {
  let names: string[];
  try {
    names = readdirSync(probe.root);
  } catch {
    return;
  }
  const cutoff = Date.now() - probe.ttlMs;
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const path = join(probe.root, name);
    try {
      if (statSync(path).mtimeMs < cutoff) {
        rmSync(path, { force: true });
      }
    } catch {
      // pruning is best-effort
    }
  }
}

/** Journal one resolved ownership target. Best-effort by contract — a
 *  broken store must never change the act command whose resolution this
 *  merely records. */
export function journalActResolution(target: ResolutionTarget): void {
  try {
    const inactive = [
      activeVerb === undefined,
      !ACT_RESOLUTION_OWNERSHIP_VERBS.has(activeVerb ?? ''),
      process.env.BRO_ACT_RESOLUTION_JOURNAL === '0',
    ].some(Boolean);
    if (inactive) {
      return;
    }
    const verb = activeVerb ?? '';
    const key = `${verb}:${target.repo}:${target.pr}`;
    if (journaled.has(key)) {
      return;
    }
    journaled.add(key);
    const root = stateRoot({ dir: process.cwd(), kind: 'act-resolutions' });
    if (root === null) {
      return;
    }
    mkdirSync(root, { recursive: true });
    const entry: ResolutionEntry = {
      v: 1,
      at: Date.now(),
      pid: process.pid,
      cwd: process.cwd(),
      verb,
      repo: target.repo,
      pr: target.pr,
      source: target.source,
    };
    const file = join(root, `${entry.at}-${entry.pid}-${randomUUID()}.json`);
    writeAtomic({ path: file, text: JSON.stringify(entry) });
    pruneJsonFiles({ root, ttlMs: JOURNAL_TTL_MS });
  } catch {
    // resolution journaling is evidence collection, never a command gate
  }
}

function actPathIndex(tail: readonly string[]): number {
  if (tail.at(0) === 'act') {
    return 0;
  }
  return tail.at(0) === 'review' && tail.at(1) === 'act' ? 1 : -1;
}

function ownershipVerbInWords(words: readonly string[]): string | null {
  const tail = broCommandTail(words);
  if (tail === null) {
    return null;
  }
  const index = actPathIndex(tail);
  if (index < 0) {
    return null;
  }
  const verb = tail.at(index + 1);
  return verb !== undefined && ACT_RESOLUTION_OWNERSHIP_VERBS.has(verb) ? verb : null;
}

/** Ownership verbs invoked at command position, quoted payloads excluded by
 *  the shared shell segmenter. Duplicates are significant in fallback
 *  correlation: two visible ownership invocations may claim two entries. */
export function actOwnershipVerbsInCommand(command: string): string[] {
  return shellCommandSegments(command).flatMap(words => {
    const verb = ownershipVerbInWords(words);
    return verb === null ? [] : [verb];
  });
}

function executionPath(location: ExecutionLocation): string {
  const key = createHash('sha256')
    .update(location.sessionId)
    .update('\0')
    .update(location.cwd)
    .update('\0')
    .update(location.toolUseId ?? '')
    .update('\0')
    .update(location.command)
    .digest('hex');
  return join(location.root, `${key}.json`);
}

function executionLocation(ctx: ActCommandExecution): ExecutionLocation | null {
  const root = stateRoot({ dir: ctx.cwd, kind: 'hook-executions' });
  if (root === null || ctx.sessionId === '') {
    return null;
  }
  return { ...ctx, root };
}

/** Record the start of a shell call that may contain an ownership verb.
 *  The post-event reads the row to bound journal correlation to this exact
 *  session+command execution window. */
export function recordActExecution(ctx: ActCommandExecution): void {
  try {
    if (actOwnershipVerbsInCommand(ctx.command).length === 0) {
      return;
    }
    const location = executionLocation(ctx);
    if (location === null) {
      return;
    }
    const path = executionPath(location);
    mkdirSync(dirname(path), { recursive: true });
    const row: ExecutionContext = {
      v: 1,
      at: Date.now(),
      sessionId: ctx.sessionId,
      cwd: ctx.cwd,
      toolUseId: ctx.toolUseId ?? '',
      actCwds: actCommandWorkingDirs({ command: ctx.command, startDir: ctx.cwd }),
    };
    writeAtomic({ path, text: JSON.stringify(row) });
    pruneJsonFiles({ root: location.root, ttlMs: EXECUTION_TTL_MS });
  } catch {
    // correlation state must never affect permission or execution
  }
}

function executionRowValid(row: Partial<ExecutionContext>, ctx: ActCommandExecution): boolean {
  return [
    row.v === 1,
    Number.isInteger(row.at),
    row.sessionId === ctx.sessionId,
    row.cwd === ctx.cwd,
    row.toolUseId === (ctx.toolUseId ?? ''),
    row.actCwds === null ||
      (Array.isArray(row.actCwds) && row.actCwds.every(cwd => typeof cwd === 'string')),
    Date.now() - Number(row.at) <= EXECUTION_TTL_MS,
  ].every(Boolean);
}

/** Read and consume the execution row for this exact session+command. */
export function takeActExecution(ctx: ActCommandExecution): ExecutionContext | null {
  try {
    const location = executionLocation(ctx);
    if (location === null) {
      return null;
    }
    const path = executionPath(location);
    const row = JSON.parse(readFileSync(path, 'utf8')) as Partial<ExecutionContext>;
    rmSync(path, { force: true });
    return executionRowValid(row, ctx) ? (row as ExecutionContext) : null;
  } catch {
    return null;
  }
}

function resolutionRowValid(row: Partial<ResolutionEntry>): boolean {
  return [
    row.v === 1,
    Number.isInteger(row.at),
    typeof row.cwd === 'string',
    typeof row.verb === 'string',
    typeof row.repo === 'string',
    typeof row.pr === 'number',
    Number.isInteger(Number(row.pr)),
    Number(row.pr) > 0,
  ].every(Boolean);
}

function readResolution(probe: PathProbe): ResolutionEntry | null {
  try {
    const row = JSON.parse(readFileSync(probe.path, 'utf8')) as Partial<ResolutionEntry>;
    return resolutionRowValid(row) ? (row as ResolutionEntry) : null;
  } catch {
    return null;
  }
}

function cwdLocal(probe: CwdProbe): boolean {
  const rel = relative(canonicalCwd(probe.hookCwd), canonicalCwd(probe.entryCwd));
  return rel === '' || (!(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel));
}

/** Exact execution-window correlation uses the ownership command's parsed
 *  working directories when the bounded shell subset can prove them. An
 *  unparsable command keeps time+command evidence alone; the weaker
 *  post-only fallback keeps hook-cwd locality as its parallel-session
 *  guard. */
function canonicalCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return canonicalizeMissing(cwd);
  }
}

/** A non-existent cwd still has a canonical nearest existing ancestor:
 *  realpath that ancestor and re-append the unresolved basename. On
 *  macOS temp roots /var is a symlink to /private/var, so a journal
 *  entry cwd naming a missing child (`<main>/..foo`) must canonicalize
 *  through the same symlinked prefix as the hook cwd or `relative()`
 *  misclassifies the child as outside. The basename is appended
 *  lexically — `..foo` stays a child whose name starts with dots, only
 *  a literal `..` segment keeps its parent meaning. */
function canonicalizeMissing(cwd: string): string {
  const parent = dirname(cwd);
  if (parent === cwd) {
    return cwd;
  }
  return join(canonicalCwd(parent), basename(cwd));
}

function exactCwdEvidence(probe: EntryProbe): boolean {
  if (probe.cursor.executionCwds === undefined || probe.cursor.executionCwds === null) {
    return true;
  }
  const entryCwd = canonicalCwd(probe.entry.cwd);
  return probe.cursor.executionCwds.some(cwd => canonicalCwd(cwd) === entryCwd);
}

function cwdEvidence(probe: EntryProbe): boolean {
  if (probe.cursor.windowSince !== undefined) {
    return exactCwdEvidence(probe);
  }
  return cwdLocal({ entryCwd: probe.entry.cwd, hookCwd: probe.cursor.cwd });
}

function consume(probe: ConsumeProbe): boolean {
  const claim = `${probe.path}.${probe.claimer}.claim`;
  try {
    renameSync(probe.path, claim);
    rmSync(claim, { force: true });
    return true;
  } catch {
    return false;
  }
}

function withinWindow(probe: EntryProbe): boolean {
  if (probe.cursor.windowSince === undefined) {
    return true;
  }
  return [
    probe.entry.at >= probe.cursor.windowSince,
    probe.entry.at <= probe.cursor.until + CLOCK_SKEW_MS,
  ].every(Boolean);
}

function invocationAvailable(probe: EntryProbe): boolean {
  return (probe.cursor.invocationCounts.get(probe.entry.verb) ?? 0) > 0;
}

function entryAcceptable(probe: EntryProbe): boolean {
  return [
    probe.cursor.verbSet.has(probe.entry.verb),
    cwdEvidence(probe),
    Date.now() - probe.entry.at <= JOURNAL_TTL_MS,
    withinWindow(probe),
    invocationAvailable(probe),
  ].every(Boolean);
}

function countVerbs(verbs: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const verb of verbs) {
    counts.set(verb, (counts.get(verb) ?? 0) + 1);
  }
  return counts;
}

function noteInvocationConsumed(probe: EntryProbe): void {
  probe.cursor.invocationCounts.set(
    probe.entry.verb,
    (probe.cursor.invocationCounts.get(probe.entry.verb) ?? 0) - 1
  );
}

function claimResolution(probe: ClaimProbe): number | null {
  if (!entryAcceptable(probe)) {
    return null;
  }
  if (!consume({ path: probe.path, claimer: probe.cursor.claimer })) {
    return null;
  }
  noteInvocationConsumed(probe);
  return probe.entry.pr;
}

function claimCursor(query: ResolutionQuery, root: string): ClaimCursor {
  return {
    ...query,
    root,
    verbSet: new Set(query.verbs),
    invocationCounts: countVerbs(query.verbs),
    until: Date.now(),
    windowSince: query.since === undefined ? undefined : query.since - CLOCK_SKEW_MS,
  };
}

/** Consume matching resolution entries and return their PR numbers.
 *  With `since`, in-window entries are eligible; without it (hosts
 *  with no pre-event), recency is the only time evidence. Either way only
 *  as many newest entries per verb as the command text visibly invoked are
 *  eligible. Atomic rename makes consumption
 *  single-owner even when post-tool hooks race. */
export function claimActResolutions(query: ResolutionQuery): number[] {
  try {
    const root = stateRoot({ dir: query.dir, kind: 'act-resolutions' });
    if (root === null || query.verbs.length === 0) {
      return [];
    }
    const names = readdirSync(root)
      .filter(name => name.endsWith('.json'))
      .sort()
      .reverse();
    const cursor = claimCursor(query, root);
    const prs = new Set<number>();
    for (const name of names) {
      const path = join(root, name);
      const entry = readResolution({ path });
      if (entry === null) {
        continue;
      }
      const pr = claimResolution({ path, entry, cursor });
      if (pr !== null) {
        prs.add(pr);
      }
    }
    return [...prs];
  } catch {
    return [];
  }
}

function cdBuiltinOffset(words: readonly string[]): number {
  if (words.at(0) === 'cd') {
    return 0;
  }
  if (!['builtin', 'command'].includes(words.at(0) ?? '')) {
    return -1;
  }
  return words.at(1) === 'cd' ? 1 : -1;
}

function cdArgument(args: readonly string[]): string | null {
  if (args.length !== 1) {
    return null;
  }
  const target = args.at(0) ?? '';
  if (target.startsWith('-')) {
    return null;
  }
  if (['~', '*', '?', '[', ']'].some(char => target.includes(char))) {
    return null;
  }
  if (!target.includes('/') && !target.startsWith('.')) {
    return null;
  }
  return target;
}

function chdirTarget(words: readonly string[]): string | null | undefined {
  const offset = cdBuiltinOffset(words);
  return offset < 0 ? undefined : cdArgument(words.slice(offset + 1));
}

function isPushWords(words: readonly string[]): boolean {
  if (words.at(0) !== 'git') {
    return false;
  }
  return words.at(1) === 'push';
}

const SHELL_WHITESPACE = new Set([' ', '\t', '\r', '\n']);
const SHELL_TARGET_BOUNDARIES = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '>', '<']);
const DIGIT_CHARS = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);

interface CommandCursor {
  command: string;
  index: number;
}

function outputOperatorWidth(cursor: CommandCursor): number {
  if (cursor.command.startsWith('&>>', cursor.index)) {
    return 3;
  }
  if (cursor.command.startsWith('&>', cursor.index)) {
    return 2;
  }
  if (cursor.command.startsWith('>>', cursor.index)) {
    return 2;
  }
  return cursor.command.at(cursor.index) === '>' ? 1 : 0;
}

function trimNumericFdPrefix(out: string): string {
  let start = out.length;
  while (start > 0 && DIGIT_CHARS.has(out.at(start - 1) ?? '')) {
    start -= 1;
  }
  if (start === out.length) {
    return out;
  }
  if (start > 0 && !SHELL_WHITESPACE.has(out.at(start - 1) ?? '')) {
    return out;
  }
  return out.slice(0, start);
}

function redirectionTargetEnd(cursor: CommandCursor): number | null {
  let index = cursor.index;
  if (cursor.command.at(index) === '&') {
    index += 1;
  }
  while (index < cursor.command.length && SHELL_WHITESPACE.has(cursor.command.at(index) ?? '')) {
    index += 1;
  }
  const targetStart = index;
  while (
    index < cursor.command.length &&
    !SHELL_TARGET_BOUNDARIES.has(cursor.command.at(index) ?? '')
  ) {
    index += 1;
  }
  return index === targetStart ? null : index;
}

interface StrippedRedirection {
  out: string;
  index: number;
}

interface OutputStripScan extends CommandCursor {
  out: string;
  valid: boolean;
}

function stripOutputAt(scan: OutputStripScan): StrippedRedirection | null {
  const width = outputOperatorWidth(scan);
  const end = redirectionTargetEnd({ command: scan.command, index: scan.index + width });
  if (end === null) {
    return null;
  }
  return { out: `${trimNumericFdPrefix(scan.out)} `, index: end };
}

function scanOutputStrip(scan: OutputStripScan): OutputStripScan {
  if (!scan.valid) {
    return scan;
  }
  if (outputOperatorWidth(scan) === 0) {
    return {
      ...scan,
      out: scan.out + (scan.command.at(scan.index) ?? ''),
      index: scan.index + 1,
    };
  }
  const stripped = stripOutputAt(scan);
  if (stripped === null) {
    return { ...scan, valid: false };
  }
  return { ...scan, out: stripped.out, index: stripped.index };
}

/** Remove simple output redirections before the deliberately small shell
 *  parser reads command words. Input redirection and here-documents are
 *  outside the attributable subset: they are irrelevant to a normal push and
 *  parsing them optimistically would risk treating redirect targets as Git
 *  refspecs. Quotes are rejected by the caller before this lexer runs. */
function stripOutputRedirections(command: string): string | null {
  if (command.includes('<')) {
    return null;
  }
  let scan: OutputStripScan = { command, out: '', index: 0, valid: true };
  while (scan.valid && scan.index < command.length) {
    scan = scanOutputStrip(scan);
  }
  return scan.valid ? scan.out : null;
}

function backgroundAmpersand(command: string): boolean {
  return [...command].some((char, index) => {
    if (char !== '&') {
      return false;
    }
    if (command.at(index - 1) === '&' || command.at(index + 1) === '&') {
      return false;
    }
    return command.at(index - 1) !== '>' && command.at(index + 1) !== '>';
  });
}

function parsablePushCommand(command: string): string | null {
  const commentIndex = [...command].findIndex(
    (char, index) =>
      char === '#' && (index === 0 || SHELL_WHITESPACE.has(command.at(index - 1) ?? ''))
  );
  if (commentIndex >= 0 && command.includes('\n', commentIndex)) {
    return null;
  }
  const uncommented = commentIndex < 0 ? command : command.slice(0, commentIndex);
  const unparsable = ['"', "'", '(', ')', '{', '}', '`', '$', '\\', ';', '|', '\n'];
  if (unparsable.some(char => uncommented.includes(char))) {
    return null;
  }
  if (backgroundAmpersand(uncommented)) {
    return null;
  }
  return stripOutputRedirections(uncommented);
}

function isBranchMutationWords(words: readonly string[]): boolean {
  const gitIndex = words.indexOf('git');
  if (gitIndex < 0) {
    return false;
  }
  const tail = words.slice(gitIndex + 1);
  if (['checkout', 'switch', 'symbolic-ref'].some(word => tail.includes(word))) {
    return true;
  }
  if (!tail.includes('branch')) {
    return false;
  }
  return ['-m', '-M', '--move'].some(flag => tail.includes(flag));
}

function noteBranchMutation(scan: PushCwdScan, words: readonly string[]): PushCwdScan {
  if (scan.pushes === 0) {
    return scan;
  }
  return isBranchMutationWords(words) ? { ...scan, unknown: true } : scan;
}

interface ShellCwdScan {
  cwd: string;
  unknown: boolean;
}

interface PushCwdScan extends ShellCwdScan {
  pushCwd: string | null;
  pushes: number;
}

interface ActCwdScan extends ShellCwdScan {
  actCwds: string[];
}

function noteChdir<TScan extends ShellCwdScan>(
  scan: TScan,
  target: string | null | undefined
): TScan {
  if (target === undefined) {
    return scan;
  }
  if (target === null) {
    return { ...scan, unknown: true };
  }
  return { ...scan, cwd: resolve(scan.cwd, target) };
}

function noteDirectoryStack<TScan extends ShellCwdScan>(
  scan: TScan,
  words: readonly string[]
): TScan {
  if (words.at(0) === 'pushd') {
    return { ...scan, unknown: true };
  }
  return words.at(0) === 'popd' ? { ...scan, unknown: true } : scan;
}

function notePush(scan: PushCwdScan, words: readonly string[]): PushCwdScan {
  if (!isPushWords(words)) {
    return scan;
  }
  return { ...scan, pushes: scan.pushes + 1, pushCwd: scan.cwd };
}

function assignmentPrefixedCd(words: readonly string[]): boolean {
  const cdIndex = words.indexOf('cd');
  if (cdIndex <= 0) {
    return false;
  }
  return words.slice(0, cdIndex).some(word => word.includes('='));
}

function envChdirWords(words: readonly string[]): boolean {
  if (words.at(0) !== 'env') {
    return false;
  }
  return words.slice(1).some(word => word === '-C' || word.startsWith('--chdir'));
}

function noteHiddenChdir<TScan extends ShellCwdScan>(scan: TScan, words: readonly string[]): TScan {
  return assignmentPrefixedCd(words) || envChdirWords(words) ? { ...scan, unknown: true } : scan;
}

function scanPushSegment(scan: PushCwdScan, words: readonly string[]): PushCwdScan {
  return notePush(
    noteBranchMutation(
      noteDirectoryStack(noteHiddenChdir(noteChdir(scan, chdirTarget(words)), words), words),
      words
    ),
    words
  );
}

function noteActCwd(scan: ActCwdScan, words: readonly string[]): ActCwdScan {
  if (ownershipVerbInWords(words) === null) {
    return scan;
  }
  return scan.actCwds.includes(scan.cwd) ? scan : { ...scan, actCwds: [...scan.actCwds, scan.cwd] };
}

function scanActSegment(scan: ActCwdScan, words: readonly string[]): ActCwdScan {
  return noteActCwd(
    noteDirectoryStack(noteHiddenChdir(noteChdir(scan, chdirTarget(words)), words), words),
    words
  );
}

/** Working directories in which this command's visible ownership verbs run,
 *  or null when the bounded shell subset cannot prove them. This is not a
 *  full shell interpreter: it exists only to keep exact-window journal
 *  correlation from charging a sibling worktree's resolution to the wrong
 *  parallel shell call. */
export function actCommandWorkingDirs(probe: PushCwdProbe): string[] | null {
  const command = parsablePushCommand(probe.command);
  if (command === null) {
    return null;
  }
  const scan = shellCommandSegments(command).reduce<ActCwdScan>(
    (scan, words) => scanActSegment(scan, words),
    { cwd: probe.startDir, unknown: false, actCwds: [] }
  );
  return scan.unknown ? null : scan.actCwds;
}

/** The working directory of ONE simple current-branch push command. Shell
 *  cwd is tracked only through plainly spelled unquoted `cd` builtins;
 *  quoted paths, pushd/popd, multiple pushes, and every ambiguous shape are
 *  a null (no ownership) rather than a guess in the hook's own checkout. */
export function gitPushWorkingDir(probe: PushCwdProbe): string | null {
  const command = parsablePushCommand(probe.command);
  if (command === null) {
    return null;
  }
  const initial: PushCwdScan = {
    cwd: probe.startDir,
    pushCwd: null,
    unknown: false,
    pushes: 0,
  };
  const scan = shellCommandSegments(command).reduce<PushCwdScan>(
    (scan, words) => scanPushSegment(scan, words),
    initial
  );
  if (scan.pushes !== 1) {
    return null;
  }
  return scan.unknown ? null : scan.pushCwd;
}

function refspecBranchName(value: string): string {
  return value.replace(/^\+/, '').replace(/^refs\/heads\//, '');
}

function refspecTargetsBranch(probe: RefspecProbe): boolean {
  const separator = probe.refspec.indexOf(':');
  const rawSource = separator < 0 ? probe.refspec : probe.refspec.slice(0, separator);
  const rawDestination = separator < 0 ? undefined : probe.refspec.slice(separator + 1);
  const source = refspecBranchName(rawSource);
  if (![source === 'HEAD', source === probe.branch].some(Boolean)) {
    return false;
  }
  if (rawDestination === undefined) {
    return true;
  }
  if (rawDestination.includes(':')) {
    return false;
  }
  return refspecBranchName(rawDestination) === probe.branch;
}

const SEPARATE_VALUE_PUSH_OPTIONS = new Set(['-o', '--push-option', '--receive-pack', '--exec']);

function repositoryPushOption(word: string): boolean {
  return word === '--repo' || word.startsWith('--repo=');
}

function separateValuePushOption(word: string): boolean {
  if (SEPARATE_VALUE_PUSH_OPTIONS.has(word)) {
    return true;
  }
  if (!word.startsWith('-') || word.startsWith('--')) {
    return false;
  }
  return word.indexOf('o') === word.length - 1;
}

function nonAttributingPushFlag(word: string): boolean {
  if (NON_ATTRIBUTING_PUSH_FLAGS.has(word)) {
    return true;
  }
  if (!word.startsWith('-') || word.startsWith('--')) {
    return false;
  }
  return word.includes('n') || word.includes('d');
}

interface PushArgsScan {
  positional: string[];
  skipValue: boolean;
  invalid: boolean;
}

function scanPushArg(scan: PushArgsScan, word: string): PushArgsScan {
  if (scan.invalid) {
    return scan;
  }
  if (scan.skipValue) {
    return { ...scan, skipValue: false };
  }
  if (repositoryPushOption(word)) {
    return { ...scan, invalid: true };
  }
  if (separateValuePushOption(word)) {
    return { ...scan, skipValue: true };
  }
  if (word.startsWith('-')) {
    return scan;
  }
  return { ...scan, positional: [...scan.positional, word] };
}

/** Positional push arguments after consuming the few git-push options that
 *  take a separate value. `--repo` replaces the positional remote rather
 *  than decorating it, so this conservative parser rejects that spelling
 *  instead of guessing which positional arguments remain. Inline
 *  `--push-option=value`/`-ovalue` forms carry no separate positional-looking
 *  value and need no consumption. */
function pushPositionalArgs(rest: readonly string[]): string[] | null {
  const scan = rest.reduce<PushArgsScan>((state, word) => scanPushArg(state, word), {
    positional: [],
    skipValue: false,
    invalid: false,
  });
  if (scan.invalid) {
    return null;
  }
  return scan.skipValue ? null : scan.positional;
}

/** True when one shell segment is a push of the checked-out branch. The
 *  conservative refspec rule is intentional: `git push` at command position,
 *  remote plus zero refspecs, or a refspec whose source is HEAD/the current
 *  branch. Global `-C`/config rewrite forms and other-branch pushes are
 *  outside bro-1854's local-only scope. */
function pushSegmentTargetsBranch(probe: PushSegmentProbe): boolean {
  if (![probe.words.at(0) === 'git', probe.words.at(1) === 'push'].every(Boolean)) {
    return false;
  }
  const rest = probe.words.slice(2);
  if (rest.some(word => nonAttributingPushFlag(word))) {
    return false;
  }
  const positional = pushPositionalArgs(rest);
  if (positional === null) {
    return false;
  }
  if (positional.length <= 1) {
    return probe.allowImplicit;
  }
  const refspecs = positional.slice(1);
  if (refspecs.includes('tag')) {
    return false;
  }
  return refspecs.some(refspec => refspecTargetsBranch({ refspec, branch: probe.branch }));
}

export interface PushRemoteEvidence {
  parsable: boolean;
  remote: string | null;
}

/** The positional remote of the one plainly parsable push in a command, or
 *  null when the push uses Git's implicit remote resolution. */
export function gitPushRemoteEvidence(command: string): PushRemoteEvidence {
  const parsable = parsablePushCommand(command);
  if (parsable === null) {
    return { parsable: false, remote: null };
  }
  const pushes = shellCommandSegments(parsable).filter(words => isPushWords(words));
  if (pushes.length !== 1) {
    return { parsable: false, remote: null };
  }
  const positional = pushPositionalArgs(pushes.at(0)?.slice(2) ?? []);
  if (positional === null || positional.length === 0) {
    return { parsable: positional !== null, remote: null };
  }
  return { parsable: true, remote: positional.at(0) ?? null };
}

export function gitPushTargetsCurrentBranch(probe: BranchCommand): boolean {
  // The shared segmenter drops quoted payloads, so a quoted refspec is
  // indistinguishable from no refspec. Treat quoting and shell grouping as
  // unparsable rather than risk claiming another branch's push; unquoted
  // bare and HEAD/current-branch refspecs remain the covered forms.
  const command = parsablePushCommand(probe.command);
  if (command === null) {
    return false;
  }
  return shellCommandSegments(command).some(words =>
    pushSegmentTargetsBranch({
      words,
      branch: probe.branch,
      allowImplicit: probe.allowImplicit !== false,
    })
  );
}

interface CachedStateRow {
  fetchedAt?: unknown;
  state?: {
    pr?: unknown;
    headRef?: unknown;
    state?: unknown;
  };
}

function cachedOpenPr(probe: CacheRowProbe): number | null {
  const state = probe.row.state;
  const usable = [
    Number.isInteger(probe.row.fetchedAt),
    Date.now() - Number(probe.row.fetchedAt) <= PUSH_ASSOCIATION_MAX_AGE_MS,
    state?.headRef === probe.branch,
    state?.state === 'OPEN',
    typeof state?.pr === 'number',
    Number.isInteger(Number(state?.pr)),
    Number(state?.pr) > 0,
  ].every(Boolean);
  return usable ? Number(state?.pr) : null;
}

interface RemoteProbe {
  dir: string;
  remote: string;
}

function repoFromUrl(url: string): string | null {
  try {
    const parts = normalizeRemote(url).split('/');
    return parts.length >= 3 ? parts.slice(1).join('/') : null;
  } catch {
    return null;
  }
}

/** Repository identity for a configured remote name or a literal push URL. */
export function gitRepoForRemote(probe: RemoteProbe): string | null {
  const remote = gitTry(
    ['-C', probe.dir, 'remote', 'get-url', probe.remote],
    GIT_SYNC_PROBE_TIMEOUT_MS
  );
  const url = remote.code === 0 && remote.out.trim() !== '' ? remote.out.trim() : probe.remote;
  return repoFromUrl(url);
}

function localRepo(dir: string): string | null {
  return gitRepoForRemote({ dir, remote: 'origin' });
}

function decimalSuffix(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  if (value.length > 20) {
    return false;
  }
  return [...value].every(char => DIGIT_CHARS.has(char));
}

function cacheRowForRepo(name: string, encodedRepo: string): boolean {
  const normalized = name.toLowerCase();
  const prefix = `${encodedRepo.toLowerCase()}-`;
  const suffix = '.json';
  if (!normalized.startsWith(prefix)) {
    return false;
  }
  if (!normalized.endsWith(suffix)) {
    return false;
  }
  return decimalSuffix(normalized.slice(prefix.length, -suffix.length));
}

interface CacheHitProbe {
  at: number;
  pr: number;
}

function readCacheHit(path: string, branch: string): CacheHitProbe | null {
  try {
    const row = JSON.parse(readFileSync(path, 'utf8')) as CachedStateRow;
    const pr = cachedOpenPr({ row, branch });
    return pr === null ? null : { at: Number(row.fetchedAt), pr };
  } catch {
    // one corrupt cache row is a miss, never a hook failure
    return null;
  }
}

function newerCacheHit(best: CacheHitProbe | null, hit: CacheHitProbe): CacheHitProbe {
  if (best === null) {
    return hit;
  }
  return hit.at > best.at ? hit : best;
}

function bestCacheHit(
  root: string,
  names: readonly string[],
  branch: string
): CacheHitProbe | null {
  let best: CacheHitProbe | null = null;
  for (const name of names) {
    const hit = readCacheHit(join(root, name), branch);
    if (hit !== null) {
      best = newerCacheHit(best, hit);
    }
  }
  return best;
}

/** Resolve branch → open PR from the shared act-state feed only. The
 *  feed row is association evidence for a push; it is never a host call
 *  and never a freshness verdict about the gate. */
export function cachedOpenPrForBranch(probe: BranchProbe): number | null {
  try {
    const common = stateCommonDir(probe.dir, GIT_SYNC_PROBE_TIMEOUT_MS);
    if (common === null) {
      return null;
    }
    if (probe.branch === '') {
      return null;
    }
    const repo = localRepo(probe.dir);
    if (repo === null) {
      return null;
    }
    const encodedRepo = encodeURIComponent(repo);
    const root = join(common, 'bro', 'act-state');
    const names = readdirSync(root).filter(
      name => name.endsWith('.json') && cacheRowForRepo(name, encodedRepo)
    );
    return bestCacheHit(root, names, probe.branch)?.pr ?? null;
  } catch {
    return null;
  }
}
