/**
 * `bro act <sub>` — the open-PR review loop as mechanics, not prompts.
 *
 *   status [PR] [--json]   PR state + exit gate (open threads, CI, SAST)
 *   annotations [PR] [--json] check-run annotations for the PR head
 *   merge [PR]             merge only when the exit gate is green
 *   threads [PR]           unresolved review threads, TSV
 *   notes [PR]             top-level non-resolvable PR/MR notes
 *   resolve --thread ID [--comment TEXT] [--unresolve]
 *   reply   --thread ID --comment TEXT | --file TSV
 *   dismiss [PR] [--dry-run] [--message T]
 *                          dismiss STALE veto reviews — a standing
 *                          CHANGES_REQUESTED whose referenced threads
 *                          are all resolved+outdated (bro-n1foa)
 */
import { readFileSync } from 'node:fs';
import {
  type ActPlan,
  type ActThreadVerdict,
  checkHistory,
  evaluateExitGate,
  clearHandoff,
  fetchPrActState,
  prStateCache,
  readHandoff,
  resolveLedger,
  staleStatus,
  writeHandoff,
} from '@broject/act';
import {
  CommandError,
  EXIT,
  emitLifecycle,
  ensureAuth,
  hasHelpFlag,
  isDevinGhQuotaError,
  type PrTarget,
  type ReviewFacade,
  type ReviewThread,
  type ReviewThreadMutation,
  type ReviewThreadMutationOutcome,
  remoteUrl,
  reviewHost,
  type TaskStore,
} from '@broject/core';
import { annotateThreads, judgeConfig, judgeFacade, recordDisposition } from '@broject/judge';
import { loadBroConfig } from '../plugins.ts';
import { cmdAnnotations } from './act-annotations.ts';
import {
  commentArg,
  resolvePr,
  prArgFrom,
  resolvePrLenient,
  threadArg,
  usage,
  VALUE_FLAGS,
} from './act-args.ts';
import { cmdDismiss } from './act-dismiss.ts';
import { claimStore, cmdMerge, dropActState } from './act-land.ts';
import { cmdNotes } from './act-notes.ts';
import { printStatus } from './act-report.ts';
import { cmdRearm, cmdWait } from './act-wait.ts';
import { journalActResolution, setActCommandVerb } from './act-ownership.ts';
import { flag } from './args.ts';

export type { ResolvedTarget, ResolveMode } from './act-args.ts';
export { mergeMethod, resolvePr } from './act-args.ts';
export {
  cleanupAfterMerge,
  closeLandedBead,
  defaultBranch,
  landPr,
  reportActOutcome,
  warnHumanOwned,
} from './act-land.ts';
export {
  gateStateFetcher,
  rearmPass,
  respawnWatcher,
  waitOpts,
} from './act-wait.ts';

async function cmdStatus(argv: string[]): Promise<void> {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const json = argv.includes('--json');
  const t = resolvePr(rev, argv);
  const act = loadBroConfig().act;
  const state = await fetchPrActState(rev, t, {
    ignoreChecks: act.ignoreChecks,
    selfCheck: act.selfCheck,
    checkHistory: checkHistory(process.cwd()),
    maxRounds: act.maxRounds,
    docsPaths: act.docsPaths,
    docsMaxRounds: act.docsMaxRounds,
    requireApproval: act.requireApproval,
    approvers: act.approvers,
    botPatterns: act.botPatterns,
    noteReviewers: act.noteReviewers,
    stateCache: prStateCache(process.cwd()),
    resolveLedger: resolveLedger(process.cwd()),
  });
  const gate = evaluateExitGate(state, { requireApproval: act.requireApproval });
  const cache = prStateCache(process.cwd());
  const stale = staleStatus(process.cwd(), t, state, cache);

  if (json) {
    console.log(JSON.stringify({ pr: state, exit_gate: gate, stale }, null, 2));
    // JSON status is a contract document even when the gate is blocked.  The
    // dispatcher still reports the non-zero verdict, but emission must not
    // depend on command success: callers need the structured blockers to
    // decide what to do next.
    if (!gate.ok) {
      throw new CommandError('command failed', { kind: 'runtime' });
    }
    return;
  }
  printStatus(state, gate, stale);
  // Human status is a contract document too: emit the complete gate and
  // veto detail before the dispatcher reports the blocked exit. The typed
  // error only replaces the old process.exitCode assignment; it must not
  // move the failure before the observable status output.
  if (!gate.ok) {
    throw new CommandError('command failed', { kind: 'runtime' });
  }
}

async function cmdThreads(argv: string[]): Promise<void> {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const t = resolvePr(rev, argv);
  // threads only needs the threads API — fetching checks/SAST here would
  // make a read-only listing fail on unrelated check-service flakes
  const threads = await rev.reviewThreads(t);
  // shadow-mode judge verdicts render beside each unresolved thread —
  // annotation only, never applied; every failure mode degrades to
  // "no annotation" (a judge that can stall `act threads` gets turned
  // off, per the spec's fail-open rule)
  // judging runs behind the listing, not beside it — TSV rows print
  // first; shadowNotes can open with a slow prMeta call, and starting
  // it before the row loop would still stall the listing. Annotations
  // land on stderr once the batch resolves.
  const open = printThreadRows(threads);
  const notes = await shadowNotes(rev, t, threads).catch(() => undefined);
  printShadowNotes(threads, notes);
  console.error(`act threads: ${open} unresolved`);
}

/** The TSV row per unresolved thread — the listing's stdout contract;
 *  returns the unresolved count the summary line reports. */
function printThreadRows(threads: ReviewThread[]): number {
  let open = 0;
  for (const thread of threads) {
    if (thread.resolved) {
      continue;
    }
    open += 1;
    const c = thread.comment;
    const author = c?.author ?? '-';
    const path = c?.path ?? '-';
    const line = c?.line ?? '-';
    const body = (c?.body ?? '').replace(/[\n\t]/g, ' ').slice(0, 120);
    console.log(`${thread.id}\t${author}\t${path}:${line}\t${body}`);
  }
  return open;
}

/** The shadow verdict under each row — stderr, never the TSV stream. */
function printShadowNotes(threads: ReviewThread[], notes: Map<string, string> | undefined): void {
  for (const thread of threads) {
    const note = notes?.get(thread.id);
    if (note !== undefined) {
      // stderr — stdout is the documented TSV contract; a `judge:` line
      // there reads as a malformed thread record to TSV consumers
      console.error(`${thread.id} ${note}`);
    }
  }
}

/** Shadow-mode judge annotation for the threads listing — the
 *  `judge: …` line under each unresolved row when `judge.mode:
 *  shadow`, undefined otherwise. The journal dedups on
 *  (threadId, commentSha, headSha), so repeat polls annotate for
 *  free and only a moved subject pays for a fresh decide(). */
async function shadowNotes(
  rev: ReviewFacade,
  t: PrTarget,
  threads: ReviewThread[]
): Promise<Map<string, string> | undefined> {
  const dir = process.cwd();
  const cfg = judgeConfig(dir).judge;
  if (cfg.mode !== 'shadow') {
    return undefined;
  }
  try {
    // headSha is the "inputs moved" half of the dedup key — a push
    // re-judges the thread; an unfetchable head just loosens the key
    let headSha: string | undefined;
    try {
      // async twin when the facade has one — a sync CLI call inside an
      // async fn still freezes the loop this listing shares
      const meta = rev.prMetaAsync !== undefined ? await rev.prMetaAsync(t) : rev.prMeta(t);
      headSha = meta.headSha;
    } catch {
      // no head — dedup keys on commentSha alone
    }
    const res = await annotateThreads(threads, {
      dir,
      pr: t.pr,
      headSha,
      judge: judgeFacade(dir),
      budget: cfg.maxDecisionsPerRun,
      // a listing must stay a listing — a slow-but-alive backend gets a
      // few decide rounds, then the rows print unjudged
      deadlineMs: 10_000,
    });
    if (res.decided > 0) {
      console.error(`act: judge decided ${res.decided} thread(s) — verdicts journaled`);
    }
    return res.annotations;
  } catch (err) {
    console.error(
      `act: judge annotation skipped — ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
}

/** The observed outcome for a thread — journaled beside its shadow
 *  verdict so stats can score judge-vs-outcome agreement. The lifecycle
 *  journal records the verdict unconditionally (it is THE thread
 *  transition); the shadow journal runs only in shadow mode (off
 *  writes no judge artifacts). A failed journal write never fails the
 *  mutation that produced the outcome. */
function disposition(threadId: string, outcome: string, pr?: number): void {
  const dir = process.cwd();
  emitLifecycle(dir, {
    kind: 'verdict',
    ...(pr !== undefined ? { pr } : {}),
    to: outcome,
    detail: { via: 'act', thread: threadId },
  });
  if (judgeConfig(dir).judge.mode !== 'shadow') {
    return;
  }
  try {
    recordDisposition(dir, { pr, threadId }, outcome);
  } catch (err) {
    console.error(
      `act: disposition not journaled — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Write one row into the resolve ledger. Best-effort by contract —
 *  the reopen guard degrades, never crashes. */
function ledgerRecord(repo: string, pr: number, threadId: string): void {
  try {
    resolveLedger(process.cwd())?.record({ repo, pr, thread: threadId });
  } catch {
    // recording is best-effort — the resolve itself already landed
  }
}

/** The PR a thread mutation can honestly be attributed to. Explicit and
 *  branch resolutions are evidence; the recency row is only a guess and
 *  must never become ownership just because a thread id mutated. */
function attributableTarget(rev: ReviewFacade, argv: string[]) {
  try {
    const target = resolvePrLenient(rev, argv);
    return target?.source === 'auto' ? null : target;
  } catch {
    return null;
  }
}

/** Best-effort ownership evidence for thread-id mutations. The mutation
 *  already landed by the time this runs; a missing or ambiguous target
 *  only means the sweep falls back to older evidence, never that the
 *  reply/resolve is reconsidered. */
function journalAttributableTarget(rev: ReviewFacade, argv: string[]): void {
  const target = attributableTarget(rev, argv);
  if (target !== null) {
    journalActResolution(target);
  }
}

/** Record a resolve in the ledger — the source of "this thread was
 *  resolved before" for the reopened-thread cycle-guard. Best-effort: a
 *  missing git dir or an unwritable ledger means the reopen is not
 *  detected, never a crash. */
function recordResolve(rev: ReviewFacade, argv: string[], threadId: string): void {
  try {
    // resolvePrLenient, not resolvePr — resolvePr exits on an invalid
    // number or a missing implicit PR, and cmdResolve calls this AFTER
    // the thread is already resolved: an exit here would strand the
    // disposition journal and dropActState (bro-6mjla)
    const target = resolvePrLenient(rev, argv);
    if (target === null) {
      return;
    }
    if (target.source === 'auto') {
      // the auto row is a recency guess — recording a thread under the
      // wrong PR poisons the reopen guard just as much as losing the
      // row would, so the row is dropped with a note instead (codeant)
      console.error(
        `act: note — no branch PR for this thread; ledger record of ${threadId} skipped`
      );
      return;
    }
    journalActResolution(target);
    const ledger = resolveLedger(process.cwd());
    if (ledger === null) {
      return;
    }
    ledger.record({ repo: target.repo, pr: target.pr, thread: threadId });
  } catch {
    // recording is best-effort — the resolve itself already landed
  }
}

/** Batch-file rows — `<id><TAB><body>` per line, `\\n`/`\\t` escapes
 *  expanded. Reply and resolve share one parser: the file shape is the
 *  same contract on both verbs (bro-71a10). Lines without the tab yield
 *  a null body — resolve reads them as silent fixes, reply skips them. */
function parseBatchRows(file: string): {
  rows: { id: string; body: string }[];
  tabless: string[];
  blankId: number;
} {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the operator-selected batch document this command was told to read
    text = readFileSync(file, 'utf8');
  } catch (err) {
    // a missing batch file is a usage error, not a raw ENOENT stack
    console.error(
      `error: cannot read --file ${file} — ${err instanceof Error ? err.message : String(err)}`
    );
    throw new CommandError('', EXIT.usage);
  }
  // trimEnd only: the leading tab of a blank-id row is STRUCTURAL —
  // trimming it away would turn the row into a bare "tabless" id and
  // silently resolve whatever the comment column named (codeant)
  const lines = text
    .split('\n')
    .map(l => l.trimEnd())
    .filter(l => l.trim().length > 0);
  const rows: { id: string; body: string }[] = [];
  const tabless: string[] = [];
  let blankId = 0;
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab === -1) {
      // no structural tab — the whole line is the id, and whitespace
      // around it is noise (the trimEnd above keeps leading spaces so
      // the tab test stays honest; the id itself must not carry them —
      // kody on #1203)
      tabless.push(line.trim());
      continue;
    }
    const id = line.slice(0, tab).trim();
    // a tab-only line has no thread to act on — an empty id would hit
    // the host API as a malformed mutation (amazon-q on #1203)
    if (id === '') {
      blankId += 1;
      continue;
    }
    rows.push({
      id,
      body: line
        .slice(tab + 1)
        .replaceAll(String.raw`\n`, '\n')
        .replaceAll(String.raw`\t`, '\t'),
    });
  }
  if (blankId > 0) {
    // silent skips read as success — the operator must know rows were
    // dropped, or a malformed batch file looks fully applied (kody)
    console.error(`act: note — ${blankId} blank-id row(s) skipped in the batch file`);
  }
  return { rows, tabless, blankId };
}

/** One thread through the resolve/unresolve flow — the batch --file
 *  path and the single --thread path share it exactly (bro-71a10). */
function resolveOne(
  rev: ReviewFacade,
  argv: string[],
  opts: { id: string; comment?: string; unresolve: boolean }
): void {
  const { id, comment, unresolve } = opts;
  if (comment) {
    if (!unresolve) {
      // the verdict on a fix is the push — comments on resolved-as-fixed
      // threads are boilerplate noise on the PR (skills/act/SKILL.md)
      console.error('act: note — fixes resolve silently; --comment is for reject/defer reasons');
    }
    rev.replyThread(id, comment);
    console.error(`act: replied on ${id}`);
  }
  if (unresolve) {
    rev.resolveThread(id, true);
    console.error(`act: unresolved ${id}`);
    journalAttributableTarget(rev, argv);
    emitLifecycle(process.cwd(), {
      kind: 'verdict',
      to: 'unresolved',
      detail: { via: 'act', thread: id },
    });
  } else {
    rev.resolveThread(id);
    console.error(`act: resolved ${id}`);
    // Record the resolve — the reopened-thread cycle-guard needs to know
    // this thread was resolved before. The ledger, not the state cache:
    // the cache TTL is 30s, so its entry is gone between polls.
    recordResolve(rev, argv, id);
    // a silent resolve is the fix verdict; a comment is a reject/defer
    // reason (skills/act/SKILL.md) — the documented defer reply names
    // its bead ("deferred to <id>"), which is the one defer signal a
    // bare resolve can see
    disposition(id, verdictOfComment(comment));
  }
}

/** The verdict a resolve-with-comment records: a silent resolve is the
 *  fix verdict; a present comment is a defer or a reject. Pure helper —
 *  extraction keeps the resolve branch flat (no mutable verdict bump). */
function verdictOfComment(comment: string | undefined): 'fixed' | 'deferred' | 'rejected' {
  if (!comment) {
    return 'fixed';
  }
  return isDeferComment(comment) ? 'deferred' : 'rejected';
}

/** Both reply and resolve record the same defer marker. Keep the accepted
 * spellings in one place so `act reply` cannot mis-score a defer as a reply. */
export function isDeferComment(comment: string): boolean {
  return /deferred (?:to|->) \S+/i.test(comment);
}

/** Persist the debt bead before resolving any selected host thread. */
type DeferOptions = { bead?: string; newBead?: string; pr?: number };

function validateDeferRequest(ids: string[], opts: DeferOptions): void {
  if ((opts.bead === undefined) === (opts.newBead === undefined)) {
    throw new CommandError('error: exactly one of --bead or --new-bead is required', EXIT.usage);
  }
  if (ids.length === 0) {
    throw new CommandError('error: at least one thread id is required', EXIT.usage);
  }
}

async function selectDeferThreads(
  rev: ReviewFacade,
  ids: string[],
  pr: number | undefined
): Promise<ReviewThread[]> {
  const target =
    pr === undefined ? resolvePr(rev, [], 'strict') : { repo: rev.resolveRepo([]), pr };
  const threads = await rev.reviewThreads(target);
  const byId = new Map(threads.map(thread => [thread.id, thread]));
  return ids.map(id => {
    const thread = byId.get(id);
    if (thread === undefined) throw new CommandError(`error: thread not found: ${id}`, EXIT.usage);
    if (thread.resolved) {
      throw new CommandError(`error: thread already resolved: ${id}`, EXIT.usage);
    }
    return thread;
  });
}

function deferDetail(thread: ReviewThread): string {
  return `PRRT ${thread.id}: ${thread.comment?.body.trim() || '(no comment body)'}`;
}

function ensureDeferBead(store: TaskStore, first: ReviewThread, opts: DeferOptions): string {
  if (opts.bead !== undefined) {
    if (store.get(opts.bead) === undefined) {
      throw new CommandError(`error: bead not found: ${opts.bead}`, EXIT.usage);
    }
    return opts.bead;
  }
  const title = opts.newBead;
  if (title === undefined) {
    throw new CommandError('error: --new-bead requires a title', EXIT.usage);
  }
  return store.create({
    title,
    labels: ['debt'],
    description: deferDetail(first),
    externalRef: JSON.stringify([first.id]),
  }).id;
}

export function deferExternalRef(threadIds: string[]): string {
  return JSON.stringify(threadIds);
}

function recordDeferNotes(
  store: TaskStore,
  bead: string,
  threads: ReviewThread[],
  existing: boolean
): void {
  for (const [index, thread] of threads.entries()) {
    if (existing || index > 0) store.note(bead, deferDetail(thread));
  }
}

function resolveDeferredThreads(
  rev: ReviewFacade,
  bead: string,
  threads: ReviewThread[],
  pr: number | undefined
): void {
  const resolveArgv = pr === undefined ? [] : ['--pr', String(pr)];
  for (const thread of threads) {
    resolveOne(rev, resolveArgv, {
      id: thread.id,
      comment: `deferred -> ${bead}`,
      unresolve: false,
    });
    console.error(`act: deferred ${thread.id} -> ${bead}`);
  }
}

export async function deferThreads(
  rev: ReviewFacade,
  store: TaskStore,
  ids: string[],
  opts: DeferOptions
): Promise<void> {
  validateDeferRequest(ids, opts);
  const selected = await selectDeferThreads(rev, ids, opts.pr);
  const first = selected[0];
  const bead = ensureDeferBead(store, first, opts);
  // Notes are useful to humans, but replay's durable join is the bead's
  // external_ref. Update existing beads too: --bead must not strand the
  // later thread ids in notes that replay never reads.
  store.update(bead, { 'external-ref': deferExternalRef(selected.map(thread => thread.id)) });
  recordDeferNotes(store, bead, selected, opts.bead !== undefined);
  resolveDeferredThreads(rev, bead, selected, opts.pr);
  dropActState();
}

function deferArgIds(argv: string[]): string[] {
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv.at(i);
    if (arg === undefined) continue;
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-')) {
      ids.push(
        ...arg
          .split(',')
          .map(id => id.trim())
          .filter(Boolean)
      );
    }
  }
  return ids;
}

async function cmdDefer(argv: string[]): Promise<void> {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const bead = flag(argv, '--bead');
  const newBead = flag(argv, '--new-bead');
  const prRaw = flag(argv, '--pr');
  const parsedPr = prRaw === undefined ? undefined : Number(prRaw);
  const invalidPr = typeof parsedPr !== 'number' || !Number.isInteger(parsedPr) || parsedPr <= 0;
  if (prRaw !== undefined && invalidPr) {
    throw new CommandError(`error: invalid PR number "${prRaw}"`, EXIT.usage);
  }
  await deferThreads(rev, claimStore(process.cwd()), deferArgIds(argv), {
    bead,
    newBead,
    pr: parsedPr,
  });
}

/** Batch shape mirrors reply --file: one <thread_id> or
 *  <thread_id><TAB><comment> per line — a resolve sweep over N threads
 *  under one verdict comment is one command, not a hand-rolled loop
 *  (bro-71a10). Commentless lines resolve silently (the fix verdict). */

/** The full repo path parsed out of the git remote — local-only
 *  evidence, never a host call. The path is everything after the
 *  host, NOT the last two segments: GitLab nested groups are real
 *  (`a/b/c`), and truncating them keys the handoff under a repo the
 *  cache never writes (greptile/kilo on #1846). Both ssh and https
 *  shapes; anything unparseable is undefined, which the handoff
 *  store treats as never-auto-retire — the safe direction. */
function repoFromRemote(dir: string): string | undefined {
  const url = remoteUrl(dir);
  if (url === undefined) {
    return undefined;
  }
  // url shape first: scheme://host/full/path.git — everything after
  // the host. It must win when both match, because a port colon in a
  // scheme url would otherwise read as the ssh separator
  const web = /\/\/[^/\s]+\/([^\s]+?)(?:\.git)?\/?$/.exec(url);
  // ssh shape: git@host:full/path.git — everything after the colon
  const ssh = url.includes('://') ? null : /:[^/:\s][^\s]*$/.exec(url);
  const path = web !== null ? web[1] : ssh !== null ? ssh[0].slice(1) : undefined;
  if (path === undefined) {
    return undefined;
  }
  return path.replace(/\.git$/, '').replace(/\/$/, '');
}

/** `bro act handoff` — terminal coverage's third mechanism (spec
 *  bro-1623): record that the PR's continuation belongs to a named
 *  owner, or clear the record when coverage moves elsewhere. Local
 *  store only — no host calls; the coverage probe reads what this
 *  writes. */
async function cmdHandoff(argv: string[]): Promise<void> {
  const json = argv.includes('--json');
  // the record is local — an explicit `bro act handoff 42 --owner x`
  // has everything it needs without a host round-trip, and must keep
  // working with GitHub down or unauthenticated (greptile P1 on
  // #1846). Implicit resolution still needs the host, and it resolves
  // strict: silently falling to the most-recently-updated open PR
  // would handoff — or worse, --clear — an unrelated PR's coverage
  // (codeant on #1846).
  const explicit = prArgFrom(argv);
  if (explicit !== null) {
    const pr = Number(explicit);
    if (!Number.isInteger(pr) || pr <= 0) {
      throw new CommandError(`act handoff: invalid PR number "${explicit}"`, { kind: 'usage' });
    }
    if (argv.includes('--clear')) {
      handoffClear(pr, json);
    } else {
      // best-effort LOCAL repo resolution: the git remote is not the
      // host, so the offline contract holds; an unparseable remote
      // just means the record never auto-retires (safe direction)
      handoffWrite(argv, pr, json, repoFromRemote(process.cwd()));
    }
    return;
  }
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const t = resolvePr(rev, argv, 'strict');
  if (argv.includes('--clear')) {
    handoffClear(t.pr, json);
    return;
  }
  handoffWrite(argv, t.pr, json, t.repo);
}

function handoffClear(pr: number, json: boolean): void {
  // the record still supplies coverage when removal fails — reporting
  // cleared:true there is a lie that uncovers nothing and hides the
  // failure (coderabbit on #1846)
  if (!clearHandoff(process.cwd(), pr)) {
    throw new CommandError(`act handoff: failed to remove the record for #${pr}`, {
      kind: 'runtime',
    });
  }
  if (json) {
    console.log(JSON.stringify({ pr, handoff: null, cleared: true }));
  } else {
    console.error(`act: handoff cleared for #${pr}`);
  }
}

function handoffWrite(argv: string[], pr: number, json: boolean, repo?: string): void {
  const owner = flag(argv, '--owner');
  if (!owner) {
    throw new CommandError('act handoff needs --owner <who> (or --clear)', { kind: 'usage' });
  }
  const note = flag(argv, '--note');
  const path = writeHandoff(process.cwd(), pr, {
    owner,
    ...(note ? { note } : {}),
    ...(repo === undefined ? {} : { repo }),
  });
  if (path === null) {
    throw new CommandError('act handoff: no writable state store (not in a repository?)', {
      kind: 'runtime',
    });
  }
  const rec = readHandoff(process.cwd(), pr);
  if (json) {
    console.log(JSON.stringify({ pr, handoff: rec }));
  } else {
    console.error(`act: #${pr} handoff recorded — owner ${owner}`);
  }
}

function cmdResolve(argv: string[]): void {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const unresolve = argv.includes('--unresolve');
  const fileIdx = argv.indexOf('--file');
  if (fileIdx >= 0) {
    const file = argv[fileIdx + 1];
    if (!file) {
      console.error('error: --file requires a path');
      throw new CommandError('', EXIT.usage);
    }
    const { rows, tabless } = parseBatchRows(file);
    let resolved = 0;
    for (const row of rows) {
      resolveOne(rev, argv, { id: row.id, comment: row.body, unresolve });
      resolved += 1;
    }
    for (const id of tabless) {
      resolveOne(rev, argv, { id, unresolve });
      resolved += 1;
    }
    console.error(`act resolve: ${resolved} thread(s)`);
    dropActState();
    return;
  }
  const id = threadArg(argv);
  const comment = commentArg(argv);
  resolveOne(rev, argv, { id, comment: comment ?? undefined, unresolve });
  dropActState();
}

function cmdReply(argv: string[]): void {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  const fileIdx = argv.indexOf('--file');
  const reply = fileIdx >= 0 ? () => replyBatch(rev, argv, fileIdx) : () => replyOne(rev, argv);
  reply();
}

function replyBatch(rev: ReviewFacade, argv: string[], fileIdx: number): void {
  const file = argv[fileIdx + 1];
  if (!file) {
    console.error('error: --file requires a path');
    throw new CommandError('', EXIT.usage);
  }
  const { rows, tabless, blankId } = parseBatchRows(file);
  for (const row of rows) {
    rev.replyThread(row.id, row.body);
    console.error(`act: replied on ${row.id}`);
    disposition(row.id, isDeferComment(row.body) ? 'deferred' : 'replied');
  }
  if (rows.length > 0) {
    journalAttributableTarget(rev, argv);
  }
  console.error(`act reply: ${rows.length} repl(ies)`);
  if (tabless.length > 0) {
    throw new CommandError(
      `warning: ${tabless.length} line(s) had no <thread_id><TAB><body> shape — skipped`,
      { kind: 'runtime' }
    );
  }
  // A batch of only malformed rows replied nothing at all — exiting 0
  // would report success for a no-op (macroscope on #1203).
  if (rows.length === 0 && blankId > 0) {
    throw new CommandError('command failed', { kind: 'runtime' });
  }
  dropActState();
}

function replyOne(rev: ReviewFacade, argv: string[]): void {
  const id = threadArg(argv);
  const comment = commentArg(argv);
  if (!comment) {
    console.error('error: --comment required (or --file TSV)');
    usage();
  }
  rev.replyThread(id, comment);
  console.error(`act: replied on ${id}`);
  journalAttributableTarget(rev, argv);
  // The documented defer flow replies "deferred to <bead>" then
  // resolves silently — journaled as deferred here so the silent
  // resolve's "fixed" cannot mask it.
  disposition(id, isDeferComment(comment) ? 'deferred' : 'replied');
  dropActState();
}

// a Map keeps the dispatch table off dynamic object indexing — a
// runtime-keyed `COMMANDS[cmd]` retrieval-then-call trips
// object-injection scanners
const COMMANDS = new Map<string, (argv: string[]) => void | Promise<void>>([
  ['status', cmdStatus],
  ['annotations', cmdAnnotations],
  ['wait', cmdWait],
  ['merge', cmdMerge],
  ['rearm', cmdRearm],
  ['threads', cmdThreads],
  ['notes', cmdNotes],
  ['resolve', cmdResolve],
  ['defer', cmdDefer],
  ['handoff', cmdHandoff],
  ['reply', cmdReply],
  ['dismiss', cmdDismiss],
]);

interface PreparedVerdict {
  threadId: string;
  mutationIndexes: number[];
  /** Local bookkeeping that is correct only after every host mutation
   *  for the verdict succeeded. */
  succeed: () => void;
}

/** The shared preparation context — grouping it keeps the verdict
 *  builders below the argument-count ceiling without changing what they do. */
interface VerdictPreparation {
  rev: ReviewFacade;
  plan: ActPlan;
  mutations: ReviewThreadMutation[];
  repoForDefers: () => string | null;
}

function pushMutation(mutations: ReviewThreadMutation[], mutation: ReviewThreadMutation): number {
  mutations.push(mutation);
  return mutations.length - 1;
}

function verdictComment(v: ActThreadVerdict, noun: string): string {
  if (!v.comment) {
    throw new Error(`${noun} verdict for ${v.thread_id} has no comment`);
  }
  return v.comment;
}

function prepareReplyVerdict(
  v: ActThreadVerdict,
  mutations: ReviewThreadMutation[],
  pr?: number
): PreparedVerdict {
  const comment = verdictComment(v, 'reply');
  return {
    threadId: v.thread_id,
    mutationIndexes: [
      pushMutation(mutations, { action: 'reply', threadId: v.thread_id, body: comment }),
    ],
    succeed: () => {
      console.error(`act: replied on ${v.thread_id}`);
      disposition(v.thread_id, 'replied', pr);
    },
  };
}

function prepareResolveVerdict(
  v: ActThreadVerdict,
  mutations: ReviewThreadMutation[],
  plan: ActPlan,
  repoForDefers: () => string | null
): PreparedVerdict {
  const indexes: number[] = [];
  if (v.comment) {
    indexes.push(
      pushMutation(mutations, { action: 'reply', threadId: v.thread_id, body: v.comment })
    );
  }
  indexes.push(pushMutation(mutations, { action: 'resolve', threadId: v.thread_id }));
  return {
    threadId: v.thread_id,
    mutationIndexes: indexes,
    succeed: () => {
      console.error(`act: resolved ${v.thread_id}`);
      disposition(v.thread_id, v.comment ? 'rejected' : 'fixed', plan.pr);
      ledgerRowFor(plan, v, repoForDefers());
    },
  };
}

/** Create the defer's debt bead and derive its reply — no host write yet.
 *  Fails loudly when bd can't create: an unresolved defer that never
 *  landed is exactly the skill's fallback rule. */
function deferBead(
  rev: ReviewFacade,
  v: ActThreadVerdict,
  ownerRepo: string | null,
  pr?: number
): { bead: string; reply: string } {
  const desc =
    pr && ownerRepo
      ? `deferred from PR ${rev.prLink(ownerRepo, pr)} thread ${v.thread_id}`
      : pr
        ? `deferred from PR #${pr} thread ${v.thread_id}`
        : `deferred thread ${v.thread_id}`;
  if (!v.title) {
    throw new Error(`defer verdict for ${v.thread_id} has no title`);
  }
  const bead = claimStore(process.cwd()).create({
    title: v.title,
    labels: ['debt'],
    description: desc,
    externalRef: v.thread_id,
  }).id;
  return { bead, reply: `deferred to ${bead}${v.comment ? ` — ${v.comment}` : ''}` };
}

function prepareDeferVerdict(
  prep: VerdictPreparation,
  v: ActThreadVerdict,
  ownerRepo: string | null
): PreparedVerdict {
  const { bead, reply } = deferBead(prep.rev, v, ownerRepo, prep.plan.pr);
  return {
    threadId: v.thread_id,
    mutationIndexes: [
      pushMutation(prep.mutations, { action: 'reply', threadId: v.thread_id, body: reply }),
      pushMutation(prep.mutations, { action: 'resolve', threadId: v.thread_id }),
    ],
    succeed: () => {
      console.error(`act: deferred ${v.thread_id} → ${bead}`);
      disposition(v.thread_id, 'deferred', prep.plan.pr);
      // A defer resolves the thread on the host, so it feeds the reopened
      // thread guard just like a plain resolve.
      ledgerRowFor(prep.plan, v, prep.repoForDefers());
    },
  };
}

/** One plan verdict → one ledger row. No row without BOTH the plan's
 *  PR and a resolvable repo — a half-keyed row poisons the reopen
 *  guard worse than no row, and the write is best-effort anyway. */
function ledgerRowFor(plan: ActPlan, v: ActThreadVerdict, ownerRepo: string | null): void {
  if (plan.pr !== undefined && ownerRepo !== null) {
    ledgerRecord(ownerRepo, plan.pr, v.thread_id);
  }
}

function prepareVerdict(prep: VerdictPreparation, v: ActThreadVerdict): PreparedVerdict {
  if (v.action === 'reply') {
    return prepareReplyVerdict(v, prep.mutations, prep.plan.pr);
  }
  if (v.action === 'resolve') {
    return prepareResolveVerdict(v, prep.mutations, prep.plan, prep.repoForDefers);
  }
  // parseActPlan rejects every other action before this dispatch — the
  // remaining union member is defer.
  return prepareDeferVerdict(prep, v, prep.repoForDefers());
}

function noteActFailure(failed: string[], threadId: string, err: unknown): void {
  failed.push(threadId);
  console.error(`act: ${threadId} failed — ${err instanceof Error ? err.message : String(err)}`);
}

function applyOneMutation(rev: ReviewFacade, mutation: ReviewThreadMutation): void {
  if (mutation.action === 'reply') {
    rev.replyThread(mutation.threadId, mutation.body);
    return;
  }
  rev.resolveThread(mutation.threadId);
}

/** Per-thread fallback for hosts without a batch edge. A failed first
 *  mutation skips that verdict's dependent writes (the pre-batch reply
 *  → resolve ordering); other verdicts still run. */
function applyMutationsIndividually(
  rev: ReviewFacade,
  prepared: PreparedVerdict[],
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] {
  const ownerByIndex = new Map<number, number>();
  prepared.forEach((p, owner) => {
    for (const index of p.mutationIndexes) {
      ownerByIndex.set(index, owner);
    }
  });
  const failedOwners = new Set<number>();
  return mutations.map((mutation, index) => {
    const owner = ownerByIndex.get(index);
    if (owner !== undefined && failedOwners.has(owner)) {
      return { ok: false, error: 'not attempted after an earlier mutation for this thread failed' };
    }
    try {
      applyOneMutation(rev, mutation);
      return { ok: true };
    } catch (err) {
      if (isDevinGhQuotaError(err)) {
        throw err;
      }
      if (owner !== undefined) {
        failedOwners.add(owner);
      }
      return { ok: false, error: 'host thread mutation failed' };
    }
  });
}

function batchMutationOutcomes(
  rev: ReviewFacade,
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] | undefined {
  if (rev.applyThreadMutations === undefined) {
    return undefined;
  }
  try {
    const outcomes = rev.applyThreadMutations(mutations);
    if (outcomes.length === mutations.length) {
      return outcomes;
    }
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    // a connector violating the outcome contract cannot attribute what
    // it already wrote; fail the batch honestly rather than guessing
  }
  return mutations.map(() => ({ ok: false, error: 'host thread mutation batch failed' }));
}

function mutationOutcomes(
  rev: ReviewFacade,
  prepared: PreparedVerdict[],
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] {
  if (mutations.length === 0) {
    return [];
  }
  return (
    batchMutationOutcomes(rev, mutations) ?? applyMutationsIndividually(rev, prepared, mutations)
  );
}

function verdictMutationFailure(
  p: PreparedVerdict,
  outcomes: readonly ReviewThreadMutationOutcome[]
): string | undefined {
  for (const index of p.mutationIndexes) {
    const outcome = outcomes.at(index);
    if (outcome !== undefined && !outcome.ok) {
      return outcome.error;
    }
  }
  return undefined;
}

function settlePreparedVerdicts(
  prepared: PreparedVerdict[],
  outcomes: readonly ReviewThreadMutationOutcome[],
  failed: string[]
): void {
  for (const p of prepared) {
    const mutationFailure = verdictMutationFailure(p, outcomes);
    if (mutationFailure !== undefined) {
      noteActFailure(failed, p.threadId, new Error(mutationFailure));
      continue;
    }
    try {
      p.succeed();
    } catch (err) {
      noteActFailure(failed, p.threadId, err);
    }
  }
}

/** Apply an `act` plan (`bro run act.toml`) — batch thread verdicts.
 *  One bad verdict doesn't abort the rest; failures list at the end. */
export function applyActPlan(plan: ActPlan): void {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const rev = reviewHost(undefined, loadBroConfig().connectors);
  // no upfront beads check — a defer without bd/.beads fails that one
  // verdict (thread stays unresolved, per the skill's fallback rule)
  // instead of blocking every other verdict in the plan
  const failed: string[] = [];
  // lazy: only a defer/resolve verdict pays the repo-resolution call —
  // outside a clone it can't pay at all; null falls back to the bare-#
  // bead description rather than failing a valid defer plan.
  // undefined = not yet attempted.
  let ownerRepo: string | null | undefined;
  const repoForDefers = (): string | null => {
    if (ownerRepo !== undefined) {
      return ownerRepo;
    }
    // a failed resolve isn't cached — one transient outage must not
    // degrade every later defer in the same plan
    try {
      ownerRepo = rev.resolveRepo([]);
      return ownerRepo;
    } catch {
      return null;
    }
  };
  const mutations: ReviewThreadMutation[] = [];
  const prepared: PreparedVerdict[] = [];
  const prep = { rev, plan, mutations, repoForDefers };
  for (const v of plan.threads) {
    try {
      prepared.push(prepareVerdict(prep, v));
    } catch (err) {
      noteActFailure(failed, v.thread_id, err);
    }
  }
  settlePreparedVerdicts(prepared, mutationOutcomes(rev, prepared, mutations), failed);
  if (plan.threads.length > 0) {
    dropActState();
  }
  if (failed.length > 0) {
    throw new CommandError(`act plan: ${failed.length} verdict(s) failed: ${failed.join(', ')}`, {
      kind: 'runtime',
    });
  }
}

export async function runActCommand(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  // zero-arg magic: bare `bro act` is the gate on the current branch's PR
  if (!cmd) {
    await cmdStatus([]);
    return;
  }
  if (cmd === '--help' || cmd === '-h') {
    usage(0);
  }
  const handler = COMMANDS.get(cmd);
  if (!handler) {
    console.error(`unknown command: ${cmd}`);
    usage();
  }
  if (hasHelpFlag(rest)) {
    usage(0);
  }
  setActCommandVerb(cmd);
  try {
    await handler(rest);
  } finally {
    setActCommandVerb(undefined);
  }
}
