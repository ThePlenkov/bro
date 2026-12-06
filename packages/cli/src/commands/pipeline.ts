/**
 * `bro pipeline` — the customer-verdict surface for the agile
 * pipeline (specs/bro-7d5nb.md §accept, §customer channels). A run
 * suspended at a customer gate waits on durable input; this command
 * writes that input into the run's customer channel
 * (`<git-common>/bro/pipeline/<run>.customer.jsonl`):
 *
 *   bro pipeline accept <item> accepted|rejected|abandon [--notes …]
 *   bro pipeline answer <item> (-m <text>|--answers-file <path>)
 *
 * `accept` journals the verdict the accept gate's `verdictStore` seam
 * reads back on the next wake — signed with `accepted_by`, which the
 * gate compares against the run's recorded customer; only that
 * identity can move the gate (a worker can never self-accept, and a
 * `rejected` verdict without `--notes` is refused here — the gate
 * would park it the same way). `answer` lands the customer's replies
 * for an intake `questions` park.
 *
 * `wake` is the run-waker's manual pass (specs/bro-v0pvd.3.md): scan
 * the journal plane for live resume anchors and `resumePipeline` the
 * ones whose awaited input may have settled — customer records,
 * provider walls, fleet capacity, PR settle (probe seam), crash
 * residue. `bro drive` rides the same pass on its tick; this verb is
 * the operator/CI entry point. It never admits new work — that is
 * bro-qjji2.10's boundary.
 *
 * The target run resolves by scanning the pipeline plane for the run
 * parked at the gate for `<item>`; `--run` pins it explicitly.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bdActor,
  deriveProviderWalls,
  hasHelpFlag,
  printUsage,
  readAgentRegistry,
} from '@broject/core';
import {
  type AdmitFn,
  type AwaitingRun,
  appendCustomerRecord,
  awaitingCustomerRuns,
  contentDigest,
  customerChannelPath,
  DEFAULT_FIX_VERDICTS,
  type DelegationSpec,
  delegationRecord,
  type EngineMap,
  type JournalRow,
  loadPipelineFormula,
  type PipelineFormula,
  type PipelineRunView,
  parseDelegateSpec,
  pipelineDir,
  pipelineKey,
  type ResolvedRun,
  STAGE_INTENTS,
  type StartReport,
  signCustomerRecord,
  startRuns,
  transitionFor,
  verdictDigest,
  type WakeDeps,
  type WakeReport,
  wakePipeline,
} from '@broject/pipeline';
import { readyBeads } from '@broject/rig';
import { fleetCapOf, fleetOccupancyFor, loadAgentEnv } from '../agent-connectors.ts';
import {
  engines as productionEngines,
  productionEvidenceState,
  productionPrSettled,
} from '../pipeline-engines.ts';
import { inheritWakeDelegation } from '../ship-drive.ts';
import { flag, flagAll, positionals } from './args.ts';

const USAGE = `usage: bro pipeline <command> [args…]

commands:
  run [<item>…]             start fresh pipeline runs for queued items —
                            scans ready beads carrying --label (default
                            'pipeline'), or the explicit <item>/--item ids
  accept <item> <verdict>   record the customer's accept-gate verdict
                            (accepted|rejected|abandon; --notes required
                            on rejected — it is the fix scope)
  answer <item>             record the customer's answers for an intake
                            questions park
  delegate <item> <spec>    record a standing judge delegation —
                            judge (every question), judge=<stage>,…
                            (listed stages only) or none (revoke); the
                            judge then signs accept only at/above
                            judge.confidence, else hands it back
  wake                      one run-waker pass — resume journaled runs
                            whose awaited input may have settled
                            (customer records, walls, capacity, PR
                            settle seam, crash residue)

run flags:
  --formula <file>          REQUIRED — the pipeline formula (TOML) every
                            run stamps and drives
  --engines <module>        path to a module exporting 'engines' (an
                            EngineMap or (dir)=>EngineMap) — replaces the
                            built-in production map wholesale
  --customer <id>           the recorded customer (accept authority) —
                            default: $BRO_CUSTOMER, else the bd actor
  --label <label>           the queue label to scan (default 'pipeline')
  --item <id>               explicit bead id (repeatable) — bypasses the
                            label scan, not dedup/admission/occupancy
  --limit <n>               cap how many candidates this invocation scans
  --max-in-flight <n>       machine in-flight cap — narrows the formula's
                            limits.in_flight for every run this invocation
                            starts (0 = uncapped; absent = no machine cap)
  --dry-run                 resolve queue/customer/formula/dedup; report
                            what WOULD start without invoking runPipeline
  --json                    machine-readable report

flags:
  --notes <text>            the customer's notes (required on rejected)
  --by <id>                 signer identity — default: $BRO_AGENT_ID, else
                            the store's actor chain
  --run <id>                the run to write to — default: the sole run
                            parked at the gate for <item>
  -m, --message <text>      answer text for 'answer'
  --answers-file <path>     answers from a file (JSON parsed when it
                            parses, else the raw text)
  --engines <module>        wake: engine map module replacing the
                            built-in production map (exports 'engines'
                            — an EngineMap or a (dir)=>EngineMap fn)
  --formula <file>          wake: formula TOML for every run (default:
                            the run's <runId>.formula.toml sidecar)
  --formula-dir <dir>       wake: formula TOML dir — a file whose sha
                            matches the journaled formula_sha wins
  --json                    wake: emit the WakeReport as JSON
  --help                    this usage
`;

/** accept's declared verdict words — the formula enum's own order. */
const ACCEPT_VERDICTS = ['accepted', 'rejected', 'abandon'] as const;

function fail(msg: string, code = 1): never {
  console.error(`pipeline: ${msg}`);
  process.exit(code);
}

/** The env-badge identity — `BRO_AGENT_ID` set and non-empty, else
 *  undefined (an empty badge is no badge — never a signer). */
const envSigner = (): string | undefined => {
  const badge = process.env.BRO_AGENT_ID?.trim();
  return badge === undefined || badge === '' ? undefined : badge;
};

/** One command's invocation — the normalized argv it parses and the
 *  repo dir it resolves the pipeline plane under. Internal only;
 *  the exported command surfaces keep their argv shape. */
interface CmdCtx {
  argv: string[];
  dir: string;
}

/** The gate a record targets — which stage's park for which item the
 *  run scan looks for (verdicts narrow the parked wait state). */
interface Gate {
  item: string;
  stage: string;
  verdicts?: readonly string[];
}

/** The command's flag reads — parsed once per invocation so
 *  downstream code reads fields instead of repeated argv lookups. */
interface Flags {
  run?: string;
  by?: string;
  notes?: string;
  message?: string;
  answersFile?: string;
}

const flagsOf = (argv: string[]): Flags => ({
  run: flag(argv, '--run'),
  by: flag(argv, '--by'),
  notes: flag(argv, '--notes'),
  message: flag(argv, '--message'),
  answersFile: flag(argv, '--answers-file'),
});

/** The signer identity — explicit --by wins, else the env badge a
 *  spawned agent-customer carries, else the store's actor chain. An
 *  unresolvable identity is a hard fail: a verdict with no signer
 *  can never pass the gate, so recording it is worse than refusing.
 *  An explicit but blank `--by` is that same unresolvable identity —
 *  it never falls through to the env badge, and never reaches the
 *  record builder's throw. */
function signer(ctx: CmdCtx, f: Flags): string {
  const by = (f.by ?? envSigner() ?? bdActor(ctx.dir)).trim();
  if (by === '') {
    fail('cannot resolve the signer — pass --by or set BRO_AGENT_ID');
  }
  return by;
}

/** The run this record belongs to: --run pins it, else the sole run
 *  parked at the gate wins, else we refuse — a verdict for no run
 *  (or an ambiguous one) must never land in a channel. */
function targetRun(ctx: CmdCtx, gate: Gate, f: Flags): AwaitingRun {
  const pinned = f.run;
  if (pinned !== undefined) {
    return { runId: pinned, stage: gate.stage, via: 'pending' };
  }
  const hits = awaitingCustomerRuns(ctx.dir, gate);
  if (hits.length === 0) {
    fail(`no run parked at ${gate.stage} for ${gate.item} — nothing awaits this input`);
  }
  if (hits.length > 1) {
    fail(
      `${hits.length} runs parked at ${gate.stage} for ${gate.item} — pin one with --run ` +
        `(${hits.map(h => h.runId).join(', ')})`
    );
  }
  return hits[0] ?? fail(`no run parked at ${gate.stage} for ${gate.item}`);
}

/** Append a record to a run's channel — the path's null case means no
 *  pipeline plane exists under this repo at all. */
function appendToRun(
  ctx: CmdCtx,
  run: AwaitingRun,
  rec: Parameters<typeof appendCustomerRecord>[1]
): void {
  const file = ((): string | null => {
    try {
      return customerChannelPath({ dir: ctx.dir, runId: run.runId });
    } catch (e) {
      fail(`unsafe run id: ${(e as Error).message}`, 2);
    }
  })();
  if (file === null) {
    fail(`no pipeline plane under ${ctx.dir} — not a git repo`);
  }
  appendCustomerRecord(file, rec);
}

/** A string with no non-whitespace content — no answer, no fix
 *  scope, nothing to record. */
const blank = (v: string | undefined): boolean => v === undefined || v.trim() === '';

function cmdAccept(argv: string[]): void {
  const pos = positionals(argv, new Set(['--notes', '--by', '--run']), { strict: true });
  if (pos.length !== 2) {
    console.error('usage: bro pipeline accept <item> <accepted|rejected|abandon> [--notes …]');
    process.exit(2);
  }
  const [item, verdict] = pos as [string, string];
  if (!(ACCEPT_VERDICTS as readonly string[]).includes(verdict)) {
    fail(`verdict must be one of ${ACCEPT_VERDICTS.join('|')} — got ${JSON.stringify(verdict)}`, 2);
  }
  const f = flagsOf(argv);
  if (verdict === 'rejected' && blank(f.notes)) {
    fail("--notes is required on rejected — it is the customer's fix scope", 2);
  }
  const ctx: CmdCtx = { argv, dir: process.cwd() };
  const run = targetRun(ctx, { item, stage: 'accept' }, f);
  const acceptedBy = signer(ctx, f);
  const ts = new Date().toISOString();
  const key = pipelineKey();
  appendToRun(ctx, run, {
    kind: 'verdict',
    item,
    verdict,
    accepted_by: acceptedBy,
    ...(f.notes !== undefined ? { notes: f.notes } : {}),
    // a channel key resolved → the record carries its MAC proof;
    // the accept gate will require it. The content slot digests the
    // {verdict, notes} payload — rewritten fix-scope notes break
    // the MAC too. No key → unsigned (the label-check degraded
    // mode — operator trust)
    ...(key !== undefined
      ? {
          signature: signCustomerRecord(key, {
            runId: run.runId,
            item,
            kind: 'verdict',
            content: verdictDigest({ verdict, notes: f.notes }),
            signer: acceptedBy,
            ts,
          }),
        }
      : {}),
    ts,
  });
  console.log(
    `recorded ${verdict} for ${item} on run ${run.runId} — resume the run to settle the gate`
  );
}

/** The --answers-file payload — JSON when the file parses (a
 *  structured qid→answer map), the raw text otherwise. An unreadable
 *  file is a hard fail — recording nothing is worse than refusing. */
function answersFromFile(f: Flags): unknown {
  const file = f.answersFile ?? fail('answer needs -m/--message or --answers-file', 2);
  let text: string;
  try {
    /* eslint-disable-next-line security/detect-non-literal-fs-filename -- explicit operator input */
    text = readFileSync(file, 'utf8'); // NOSONAR — --answers-file is explicit operator input; the command contract is to read exactly that file
  } catch (e) {
    fail(`cannot read --answers-file ${file}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The answers payload: -m/--message is raw text; --answers-file
 *  reads a file that parses as JSON when it can (a structured
 *  qid→answer map), else the raw text. */
function answersPayload(f: Flags): unknown {
  if (f.message !== undefined && f.answersFile !== undefined) {
    fail('pass --message OR --answers-file, not both', 2);
  }
  if (f.message !== undefined) {
    return f.message;
  }
  if (f.answersFile === undefined) {
    fail('answer needs -m/--message or --answers-file', 2);
  }
  return answersFromFile(f);
}

/** Flag spellings that take the NEXT token as their value — a bare
 *  token consumes it verbatim (even when it spells `-m`), an inline
 *  `=<v>` spelling never does. */
const VALUE_FLAGS = new Set(['-m', '--message', '--answers-file', '--by', '--run']);

/** One token's emitted spelling + how many further tokens it
 *  consumes, where `next` is the following argv token (undefined at
 *  the tail). `-m` in option position rewrites to `--message`
 *  (`-m=<v>` lands inline, a bare `-m` takes `next` verbatim); a bare
 *  value flag copies `next` untouched even when it spells `-m`; an
 *  inline `=<v>` token carries its value inside and consumes
 *  nothing. Segment equality decides the flag name — `-mfoo` is
 *  literal text, never the option. */
const emitFor = (t: {
  a: string;
  next: string | undefined;
}): { tokens: string[]; consumed: number } => {
  const { a, next } = t;
  const name = a.split('=', 1).at(0) ?? a;
  if (name === '-m') {
    // `-m=<v>` lands inline; a bare `-m` takes `next` verbatim
    if (name !== a) {
      return { tokens: [`--message=${a.slice(name.length + 1)}`], consumed: 0 };
    }
    return next === undefined
      ? { tokens: ['--message'], consumed: 0 }
      : { tokens: ['--message', next], consumed: 1 };
  }
  // an inline `=<v>` token carries its value inside — consumes none;
  // only a BARE value flag takes `next`
  if (name !== a) {
    return { tokens: [a], consumed: 0 };
  }
  const bareValueFlag = VALUE_FLAGS.has(a) && next !== undefined;
  return bareValueFlag ? { tokens: [a, next], consumed: 1 } : { tokens: [a], consumed: 0 };
};

/** `-m` → `--message`, ONLY in option position: a `-m` token that is
 *  another option's value (or sits past `--`) is literal answer text,
 *  never a flag — rewriting it would corrupt the very payload being
 *  recorded. Walk once: a bare value flag consumes the next token
 *  verbatim (even when it spells `-m`), and `--` ends flag scanning. */
function normalizeShortFlag(argv: string[]): string[] {
  const out: string[] = [];
  let verbatim = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv.at(i);
    if (a === undefined) {
      continue;
    }
    if (verbatim) {
      out.push(a);
      continue;
    }
    if (a === '--') {
      verbatim = true;
      out.push(a);
      continue;
    }
    const step = emitFor({ a, next: argv[i + 1] });
    out.push(...step.tokens);
    i += step.consumed;
  }
  return out;
}

function cmdAnswer(argv: string[]): void {
  // -m is a single-dash spelling — normalize it before the flag pass
  // so the shared parser (which only speaks --flags) sees it
  const norm = normalizeShortFlag(argv);
  const pos = positionals(norm, new Set(['--message', '--answers-file', '--by', '--run']), {
    strict: true,
  });
  if (pos.length !== 1) {
    console.error('usage: bro pipeline answer <item> (-m <text>|--answers-file <path>)');
    process.exit(2);
  }
  const [item] = pos as [string];
  const f = flagsOf(norm);
  const answers = answersPayload(f);
  const ctx: CmdCtx = { argv: norm, dir: process.cwd() };
  // intake's wait states: parked on the `questions` verdict, a pending
  // intake intent, or a repairable intake alert
  const run = targetRun(ctx, { item, stage: 'intake', verdicts: ['questions'] }, f);
  const ts = new Date().toISOString();
  const key = pipelineKey();
  appendToRun(ctx, run, {
    kind: 'answer',
    item,
    answers,
    ...(f.by !== undefined ? { by: f.by } : {}),
    // same keyed MAC as verdicts — the content slot binds a digest
    // of `answers` so swapped payload bytes fail to verify
    ...(key !== undefined
      ? {
          signature: signCustomerRecord(key, {
            runId: run.runId,
            item,
            kind: 'answer',
            content: contentDigest(answers),
            signer: f.by,
            ts,
          }),
        }
      : {}),
    ts,
  });
  console.log(
    `recorded answers for ${item} on run ${run.runId} — resume the run to continue intake`
  );
}

/** `bro pipeline delegate <item> judge[=<stage>,…]|none` — the
 *  customer-signed standing delegation record (specs/BRO-21-ship.spec.md
 *  §Interview contract). Same trust as accept: the record binds only
 *  when `by` is the run's recorded customer, MAC'd when a channel key
 *  resolves — keyed, a worker cannot delegate on the customer's behalf;
 *  unkeyed, the record is a label only and the output says so. */
function cmdDelegate(argv: string[]): void {
  const pos = positionals(argv, new Set(['--by', '--run']), { strict: true });
  if (pos.length !== 2) {
    console.error('usage: bro pipeline delegate <item> <judge|judge=<stage>,…|none> [--by …]');
    process.exit(2);
  }
  const [item, raw] = pos as [string, string];
  let spec: DelegationSpec;
  try {
    spec = parseDelegateSpec(raw);
  } catch (e) {
    fail((e as Error).message, 2);
  }
  const f = flagsOf(argv);
  const ctx: CmdCtx = { argv, dir: process.cwd() };
  const by = signer(ctx, f);
  const run = targetRun(ctx, { item, stage: 'accept' }, f);
  const key = pipelineKey();
  appendToRun(
    ctx,
    run,
    delegationRecord({ runId: run.runId, item, spec, by, ...(key !== undefined ? { key } : {}) })
  );
  const trust =
    key === undefined
      ? `UNSIGNED (no channel key — labeled by ${by}, label-checked only)`
      : `signed by ${by}`;
  console.log(`recorded delegation ${raw} for ${item} on run ${run.runId} — ${trust}`);
}

// --- run — the queue→runPipeline starter (specs/bro-qjji2.10.md) -----------

/** run's flag reads — the value flags it declares plus the boolean
 *  switches. `--item` is repeatable (flagAll), so it is not in the
 *  single-value flag set. */
interface RunFlags {
  formula?: string;
  engines?: string;
  customer?: string;
  label?: string;
  limit?: string;
  maxInFlight?: string;
  dryRun: boolean;
  json: boolean;
}

/** The value-flags `run` consumes a following token for — everything
 *  `positionals` must skip over when collecting explicit item ids. */
const RUN_VALUE_FLAGS = new Set([
  '--formula',
  '--engines',
  '--customer',
  '--label',
  '--limit',
  '--max-in-flight',
  '--item',
]);
const RUN_BOOL_FLAGS = new Set(['--dry-run', '--json']);

const runFlagsOf = (argv: string[]): RunFlags => ({
  formula: flag(argv, '--formula'),
  engines: flag(argv, '--engines'),
  customer: flag(argv, '--customer'),
  label: flag(argv, '--label'),
  limit: flag(argv, '--limit'),
  maxInFlight: flag(argv, '--max-in-flight'),
  dryRun: argv.includes('--dry-run'),
  json: argv.includes('--json'),
});

/** The admit-intent set the run and the engine map share — spawn-like
 *  intents only (the runner's DEFAULT_ADMIT_INTENTS). stageDispatch's
 *  recheck consults the SAME set, so it is computed once and passed to
 *  both; a drift between them would silently change park/re-fire
 *  behavior. */
const RUN_ADMIT_INTENTS = ['spawn'] as const;

/** Resolve the recorded customer — the accept-gate authority. Precedence:
 *  --customer > $BRO_CUSTOMER > the bd actor chain. BRO_AGENT_ID is
 *  deliberately absent: it is the running agent's badge, and letting it
 *  default the customer would let whatever worker invokes `run` become
 *  its own acceptance authority. An unresolvable customer is a hard
 *  fail — a run whose accept gate can never be signed is worse than no
 *  run. */
function resolveRunCustomer(dir: string, f: RunFlags): string {
  const envCustomer = process.env.BRO_CUSTOMER?.trim();
  const actor = bdActor(dir).trim();
  const customer =
    f.customer ??
    (envCustomer !== undefined && envCustomer !== '' ? envCustomer : undefined) ??
    (actor !== '' ? actor : undefined);
  if (customer === undefined) {
    fail('customer-unresolved — pass --customer, set BRO_CUSTOMER, or configure the bd actor', 1);
  }
  return customer;
}

/** The candidate items: explicit ids (positionals + repeatable --item)
 *  bypass the label scan; otherwise the ready-queue scan for beads
 *  carrying --label (default 'pipeline'). Explicit items are NOT
 *  label-filtered — naming a bead is the operator's opt-in. */
function runCandidates(ctx: CmdCtx, argv: string[], f: RunFlags): string[] {
  const explicit = [
    ...positionals(argv, RUN_VALUE_FLAGS, { boolFlags: RUN_BOOL_FLAGS, strict: true }),
    ...flagAll(argv, '--item'),
  ];
  if (explicit.length > 0) {
    return explicit;
  }
  const label = f.label ?? 'pipeline';
  return readyBeads(ctx.dir)
    .filter(b => (b.labels ?? []).includes(label))
    .map(b => b.id);
}

/** `--limit` → a non-negative integer cap on candidates scanned; a
 *  malformed value is a usage error, never a silent drop. */
function runLimit(f: RunFlags): number | undefined {
  if (f.limit === undefined) {
    return undefined;
  }
  const n = Number(f.limit);
  if (!Number.isInteger(n) || n < 0) {
    fail(`--limit must be a non-negative integer, got ${JSON.stringify(f.limit)}`, 2);
  }
  return n;
}

/** `--max-in-flight` → the machine budget every started run narrows
 *  `limits.in_flight` with (RunOptions.maxInFlight — 0/absent = no
 *  machine cap). Same non-negative-integer contract as --limit. */
function runMaxInFlight(f: RunFlags): number | undefined {
  if (f.maxInFlight === undefined) {
    return undefined;
  }
  const n = Number(f.maxInFlight);
  if (!Number.isInteger(n) || n < 0) {
    fail(`--max-in-flight must be a non-negative integer, got ${JSON.stringify(f.maxInFlight)}`, 2);
  }
  return n;
}

/** Import a user-supplied `--engines` module — `path` resolves against
 *  `dir` (an absolute path passes through unchanged). Naming the module
 *  IS the trust boundary: whatever it exports runs with this process's
 *  credentials, the same as the formula file it drives — the flag is
 *  operator input, never customer/queue-controlled. Throws the raw
 *  import error; each caller maps it to its own failure policy. */
async function importEnginesModule(path: string, dir: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(resolve(dir, path)).href)) as Record<string, unknown>;
}

/** Resolve the engine map: `--engines <module>` replaces the WHOLE map
 *  (the waker's contract — no per-slot merge); absent → the built-in
 *  production map bound to this dir + the run's formula identity and
 *  admit-intent set. The module's `engines` export is an EngineMap or a
 *  `(dir) => EngineMap` factory. */
async function resolveRunEngines(ctx: CmdCtx, f: RunFlags, formulaSha: string): Promise<EngineMap> {
  if (f.engines !== undefined) {
    let mod: Record<string, unknown>;
    try {
      mod = await importEnginesModule(f.engines, ctx.dir);
    } catch (e) {
      fail(
        `--engines ${f.engines}: cannot load module — ${e instanceof Error ? e.message : String(e)}`,
        2
      );
    }
    const bound = mod.engines;
    if (bound === undefined) {
      fail(`--engines ${f.engines}: module exports no 'engines'`, 2);
    }
    const resolved: unknown =
      typeof bound === 'function'
        ? await (bound as (d: string) => EngineMap | Promise<EngineMap>)(ctx.dir)
        : bound;
    if (typeof resolved !== 'object' || resolved === null || Array.isArray(resolved)) {
      fail(`--engines ${f.engines}: 'engines' must be an EngineMap or (dir)=>EngineMap`, 2);
    }
    return resolved as EngineMap;
  }
  return productionEngines(ctx.dir, {
    formula: basename(f.formula ?? 'pipeline'),
    formulaSha,
    admitIntents: RUN_ADMIT_INTENTS,
  });
}

/** Human-readable run report — one line per candidate plus a summary.
 *  The JSON form is the StartReport verbatim. */
function printRunReport(report: StartReport): void {
  const sha = report.formulaSha.slice(0, 12);
  console.log(
    `pipeline run — formula ${sha} customer ${report.customer ?? '(none)'}${report.dryRun ? ' (dry-run)' : ''}`
  );
  for (const it of report.items) {
    switch (it.action) {
      case 'started':
        console.log(
          `  ${it.item}: started run ${it.runId} → ${it.outcome}/${it.stage}` +
            (it.sidecar === true ? ' · formula sidecar' : '') +
            (it.alert !== undefined ? ` · alert ${it.alert}` : '')
        );
        break;
      case 'already-running':
        console.log(`  ${it.item}: already-running`);
        break;
      case 'would-start':
        console.log(`  ${it.item}: would-start`);
        break;
      case 'failed':
        console.log(`  ${it.item}: failed — ${it.error ?? 'unknown'}`);
        break;
    }
  }
  console.log(
    `summary: ${report.started} started, ` +
      `${report.items.filter(i => i.action === 'already-running').length} already-running, ` +
      `${report.items.filter(i => i.action === 'failed').length} failed ` +
      `(scanned ${report.scanned})`
  );
}

/** `bro pipeline run` — scan the queue, resolve the customer, bind the
 *  engine map, stamp formulaSha, and invoke fresh runPipeline runs. The
 *  starter owns dedup/admission/sidecar; this command owns queue
 *  selection, customer resolution, formula loading, and the engine map. */
async function cmdRun(argv: string[]): Promise<void> {
  const f = runFlagsOf(argv);
  const ctx: CmdCtx = { argv, dir: process.cwd() };
  if (f.formula === undefined) {
    fail('run needs --formula <file> — the pipeline formula every run drives', 2);
  }
  let loaded: ReturnType<typeof loadPipelineFormula>;
  try {
    loaded = loadPipelineFormula(f.formula);
  } catch (e) {
    fail(`--formula ${f.formula}: ${e instanceof Error ? e.message : String(e)}`, 2);
  }
  // the sidecar archives the SAME bytes the sha covers — a second read
  // could catch a mid-command edit and journal hash A while storing B
  const formulaBytes = loaded.bytes;
  const customer = resolveRunCustomer(ctx.dir, f);
  const items = runCandidates(ctx, argv, f);
  const limit = runLimit(f);
  const bounded = limit === undefined ? items : items.slice(0, limit);
  const maxInFlight = runMaxInFlight(f);
  const engines = await resolveRunEngines(ctx, f, loaded.sha);
  const report = await startRuns({
    dir: ctx.dir,
    formula: loaded,
    formulaBytes,
    customer,
    engines,
    items: bounded,
    dryRun: f.dryRun,
    runOptions: {
      admit: () => true,
      admitIntents: [...RUN_ADMIT_INTENTS],
      ...(maxInFlight !== undefined ? { maxInFlight } : {}),
    },
  });
  if (f.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printRunReport(report);
  }
}

// --- wake ------------------------------------------------------------------

/** The `--engines` module — `engines` export as an EngineMap or a
 *  `(dir) => EngineMap` factory; `default` is the fallback name. A
 *  module without one resolves nothing (every run reports
 *  `unresolved` — the waker never guesses an engine map). */
async function loadEnginesModule(path: string, dir: string): Promise<EngineMap | undefined> {
  let mod: Record<string, unknown>;
  try {
    mod = await importEnginesModule(path, dir);
  } catch (e) {
    // usage error (2), same as run's --engines path — a module the
    // operator named but cannot load is bad input, not a plane failure.
    fail(`cannot load --engines ${path}: ${(e as Error).message}`, 2);
  }
  const raw = mod.engines ?? mod.default;
  const bound = typeof raw === 'function' ? await (raw as (d: string) => unknown)(dir) : raw;
  return typeof bound === 'object' && bound !== null ? (bound as EngineMap) : undefined;
}

interface FormulaSource {
  formulaPath?: string;
  formulaDir?: string;
}

/** The run's formula — precedence: explicit --formula, the run's
 *  `<runId>.formula.toml` sidecar (the .10 creation convention), then
 *  sha-matched files under --formula-dir (a dir holds many formulas —
 *  only the one whose sha equals the journaled `formula_sha` can serve
 *  this run; the waker's drift gate covers the named sources). `file`
 *  rides along for engine provenance (the fleet worker's formula
 *  stamp). Undefined = this pass can't serve the run. A corrupt
 *  candidate is skipped, never fatal to the pass. */
function formulaFor(
  view: PipelineRunView,
  src: FormulaSource,
  dir: string
): { loaded: ReturnType<typeof loadPipelineFormula>; file: string } | undefined {
  const candidates: { file: string; matchSha: boolean }[] = [];
  if (src.formulaPath !== undefined) {
    candidates.push({ file: resolve(dir, src.formulaPath), matchSha: false });
  } else {
    const d = pipelineDir({ dir });
    if (d !== null) {
      const sidecar = join(d, `${view.runId}.formula.toml`);
      candidates.push({ file: sidecar, matchSha: false });
    }
    if (src.formulaDir !== undefined) {
      const fd = resolve(dir, src.formulaDir);
      let files: string[] = [];
      try {
        /* eslint-disable-next-line security/detect-non-literal-fs-filename -- explicit operator input */
        files = readdirSync(fd) // NOSONAR — --formula-dir is explicit operator input and only its directory entries are enumerated
          .filter(f => f.endsWith('.toml'))
          .sort();
      } catch {
        // unreadable --formula-dir — no candidates from it
      }
      for (const f of files) {
        candidates.push({ file: join(fd, f), matchSha: true });
      }
    }
  }
  for (const c of candidates) {
    try {
      const loaded = loadPipelineFormula(c.file);
      if (c.matchSha && loaded.sha !== view.formulaSha) {
        continue;
      }
      return { loaded, file: c.file };
    } catch {
      // unreadable/invalid candidate — try the next source
    }
  }
  return undefined;
}

interface WakeBindings {
  enginesPath?: string;
  formulaPath?: string;
  formulaDir?: string;
}

const nonBlank = (v: unknown): v is string => {
  if (typeof v !== 'string') {
    return false;
  }
  return v.trim() !== '';
};

/** A positive integer fix round — the runner's continuation shape. */
const positiveRound = (round: number | undefined): boolean => {
  if (round === undefined) {
    return false;
  }
  if (!Number.isInteger(round)) {
    return false;
  }
  return round > 0;
};

/** The scoped continuation marker — round and scope are independent
 *  checks so a partial marker fails closed, never half-admits. */
const scopedContinuation = (round: number | undefined, notes: unknown): boolean => {
  if (!positiveRound(round)) {
    return false;
  }
  return nonBlank(notes);
};

/** A settled payload's scoped-fix notes — own-key data only. */
const payloadNotes = (payload: unknown): string | undefined => {
  if (typeof payload !== 'object') {
    return undefined;
  }
  if (payload === null) {
    return undefined;
  }
  if (Array.isArray(payload)) {
    return undefined;
  }
  const notes = Object.getOwnPropertyDescriptor(payload, 'notes')?.value;
  return nonBlank(notes) ? notes : undefined;
};

/** Does this verdict transition directly into a spawn-intent stage? */
function spawnReentryTarget(formula: PipelineFormula, stage: string, verdict: string): boolean {
  const target = transitionFor(formula, stage, verdict);
  const next = formula.stages.find(s => s.name === target);
  if (next === undefined) {
    return false;
  }
  return STAGE_INTENTS[next.engine] === 'spawn';
}

/** The runner-minted scoped-fix evidence: a settled verdict the run's
 *  configured fix set owns, carrying non-empty notes and transitioning
 *  directly into a spawn-intent stage. */
const scopedFixMint = (
  row: JournalRow,
  formula: PipelineFormula,
  fixVerdicts: readonly string[]
): boolean => {
  if (row.verdict === undefined) {
    return false;
  }
  if (!fixVerdicts.includes(row.verdict)) {
    return false;
  }
  if (payloadNotes(row.payload) === undefined) {
    return false;
  }
  return spawnReentryTarget(formula, row.stage, row.verdict);
};

/** The durable scoped-fix marker this view carries. A settled
 *  configured fix verdict is the mint: its non-empty notes are the
 *  runner's fix scope and its transition names the spawn stage. Once
 *  the runner has re-entered, the pending/alert/settled rows it writes
 *  carry the same `fix_round` + notes forward — but those rows are a
 *  continuation only when an earlier mint exists in the same journal.
 *  A bare tail-shaped `fix_round` + notes pair is not a grant. Anything
 *  else stays on bro-qjji2.10's queue→run boundary with no admit seam. */
function scopedFixReentry(view: PipelineRunView, formula: PipelineFormula): boolean {
  const tail = view.tail;
  const fixVerdicts = view.fixVerdicts ?? DEFAULT_FIX_VERDICTS;
  if (scopedContinuation(tail.fix_round, tail.notes)) {
    return view.records.some(row => row.seq < tail.seq && scopedFixMint(row, formula, fixVerdicts));
  }
  return scopedFixMint(tail, formula, fixVerdicts);
}

/** Admission for a journaled scoped-fix continuation. This never
 *  mints a marker by itself: the resolver binds it only after the
 *  journal proves the scoped re-entry, and the callback still refuses
 *  a spawn call that lost its round or scope. */
const scopedFixAdmission: AdmitFn = call => {
  if (!scopedContinuation(call.fixRound, call.notes)) {
    return { verdict: 'rate_limited', payload: { reason: 'go-marker' } };
  }
  return true;
};

/** The waker's dependency bundle — engine map (--engines overrides the
 *  built-in production map wholesale, same contract as `run`), formula
 *  sources, and the prod probes (walls over the agents registry, fleet
 *  load over occupancy). Fresh/queued spawn intents keep bro-qjji2.10's
 *  boundary: no `admit` seam is bound, so they park
 *  `admission-unavailable` rather than spawning without a go-marker.
 *  A journaled scoped-fix re-entry is different — the runner already
 *  minted its continuation marker (`fix_round` + non-empty notes, or
 *  the settled fix verdict they derive from) inside a run the starter
 *  admitted. For exactly those views the waker rebinds the same seam,
 *  with the callback re-checking the marker instead of bypassing it.
 *  The production map binds per (formula,file) — the fleet worker's
 *  provenance stamp carries the run's own formula identity, and views
 *  sharing one formula share one map. */
async function wakeDeps(dir: string, b: WakeBindings): Promise<WakeDeps> {
  const override =
    b.enginesPath === undefined ? undefined : await loadEnginesModule(b.enginesPath, dir);
  const src: FormulaSource = {
    ...(b.formulaPath !== undefined ? { formulaPath: b.formulaPath } : {}),
    ...(b.formulaDir !== undefined ? { formulaDir: b.formulaDir } : {}),
  };
  const env = loadAgentEnv(dir);
  const prodCache = new Map<string, EngineMap>();
  const enginesFor = (file: string, sha: string): EngineMap => {
    if (override !== undefined) {
      return override;
    }
    const key = JSON.stringify([file, sha]);
    let map = prodCache.get(key);
    if (map === undefined) {
      map = productionEngines(dir, {
        formula: basename(file),
        formulaSha: sha,
        admitIntents: RUN_ADMIT_INTENTS,
      });
      prodCache.set(key, map);
    }
    return map;
  };
  return {
    dir,
    resolve: async (view): Promise<ResolvedRun | undefined> => {
      // an explicit --engines module that carries no map leaves every
      // run unresolvable — the waker never guesses an engine map
      if (b.enginesPath !== undefined && override === undefined) {
        return undefined;
      }
      const hit = formulaFor(view, src, dir);
      if (hit === undefined) {
        return undefined;
      }
      // A ship child woken directly never passes through childDriver, so
      // the waker owns the same pre-resume delegation reconciliation.
      inheritWakeDelegation(dir, view);
      return {
        formula: hit.loaded.formula,
        opts: {
          engines: enginesFor(hit.file, hit.loaded.sha),
          dir,
          formulaSha: hit.loaded.sha,
          ...(scopedFixReentry(view, hit.loaded.formula) ? { admit: scopedFixAdmission } : {}),
          ...(view.fixVerdicts !== undefined ? { fixVerdicts: view.fixVerdicts } : {}),
          ...(view.maxInFlight !== undefined ? { maxInFlight: view.maxInFlight } : {}),
        },
      };
    },
    probes: {
      walls: () => deriveProviderWalls(readAgentRegistry(dir), Date.now(), env.providers),
      fleetLoad: () => ({ live: fleetOccupancyFor(dir, env), cap: fleetCapOf(env) }),
      prSettled: productionPrSettled(dir),
      evidenceState: productionEvidenceState(dir),
    },
  };
}

/** `bro pipeline wake` — one waker pass over the journal plane. */
async function cmdWake(argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(['--engines', '--formula', '--formula-dir']), {
    boolFlags: new Set(['--json']),
    strict: true,
  });
  if (pos.length !== 0) {
    console.error(
      'usage: bro pipeline wake [--engines <module>] [--formula <file>] [--formula-dir <dir>] [--json]'
    );
    process.exit(2);
  }
  const dir = process.cwd();
  let report: WakeReport;
  try {
    report = await wakePipeline(
      await wakeDeps(dir, {
        ...(flag(argv, '--engines') !== undefined ? { enginesPath: flag(argv, '--engines') } : {}),
        ...(flag(argv, '--formula') !== undefined ? { formulaPath: flag(argv, '--formula') } : {}),
        ...(flag(argv, '--formula-dir') !== undefined
          ? { formulaDir: flag(argv, '--formula-dir') }
          : {}),
      })
    );
  } catch (e) {
    fail(`wake pass failed — ${e instanceof Error ? e.message : String(e)}`, 1);
  }
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.dir === null) {
    console.log('wake: no pipeline plane under this repo — nothing journaled');
    return;
  }
  if (report.locked) {
    console.log('wake: another pass holds the lock — skipped');
    return;
  }
  for (const f of report.unreadable ?? []) {
    console.log(`wake: unreadable journal ${f} — skipped this pass`);
  }
  for (const r of report.runs) {
    const detail = r.detail === undefined ? '' : ` — ${r.detail}`;
    console.log(`${r.runId} ${r.item} @${r.stage}: ${r.action}${detail}`);
  }
  const counts = new Map<string, number>();
  for (const r of report.runs) {
    counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  }
  const summary = [...counts.entries()].map(([k, n]) => `${n} ${k}`).join(', ');
  console.log(
    `wake: ${report.scanned} run(s) scanned — ${summary === '' ? 'no live anchors' : summary}`
  );
}

/** The drive tick's wake pass (bro-v0pvd.3) — the same waker with no
 *  CLI bindings: the production engine map (.10) and the
 *  `<runId>.formula.toml` sidecar convention resolve runs by default;
 *  `--engines`/`--formula*` overrides stay CLI-only. Probes (walls,
 *  fleet load) are ambient and always bound. */
export async function pipelineWakePass(dir: string): Promise<WakeReport> {
  return wakePipeline(await wakeDeps(dir, {}));
}

/** Verb → handler — `run`/`wake` return their Promise for the
 *  dispatcher to await; the channel writers stay synchronous. */
const VERBS = new Map<string, (rest: string[]) => void | Promise<void>>([
  ['run', cmdRun],
  ['accept', cmdAccept],
  ['answer', cmdAnswer],
  ['delegate', cmdDelegate],
  ['wake', cmdWake],
]);

/** `bro pipeline <command>` — the customer channel's write surface, the
 *  queue→run starter, and the run-waker pass. `run`/`wake` are the async
 *  verbs (they await runPipeline/resumePipeline work) — their Promises
 *  are returned for the dispatcher to await; accept/answer stay
 *  synchronous so their exit()/output contract is unchanged. */
export function runPipelineCommand(argv: string[]): void | Promise<void> {
  const verb = argv.at(0);
  const rest = argv.slice(1);
  if (hasHelpFlag(argv) || verb === undefined) {
    printUsage(USAGE, hasHelpFlag(argv) ? 0 : 2);
  }
  const run = VERBS.get(verb);
  if (run === undefined) {
    console.error(`pipeline: unknown command ${JSON.stringify(verb)}`);
    printUsage(USAGE, 2);
  }
  return run(rest);
}
