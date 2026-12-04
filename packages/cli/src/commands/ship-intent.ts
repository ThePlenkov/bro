/**
 * `bro ship <target>` on the intent path (specs/BRO-21-ship.spec.md R1,
 * R11, bead bro-l42lx.2): free text, a bead id or a `KEY-N` mints ONE
 * @broject/pipeline run under the embedded ship.pipeline.toml — its item
 * the intent's epic bead, its entry the target's stage (or `--from`).
 * `--delegate judge[=…]` records the customer's standing delegation on
 * the run's channel before the first stage, so an orchestrated run
 * settles its questions through the judge with no human. Answers and
 * resume reuse `bro pipeline answer` / `bro pipeline wake`.
 */
import { mintRunId, type TaskRow, type TaskStore } from '@broject/core';
import {
  appendCustomerRecord,
  customerChannelPath,
  delegationRecord,
  type EngineMap,
  formulaSha,
  parseDelegateSpec,
  parsePipelineFormula,
  type RunResult,
  runPipeline,
  writeFormulaSidecar,
} from '@broject/pipeline';
import { parse, stringify } from 'smol-toml';
import type { LoadedFormula } from '../ship-drive.ts';
import type { Fail, ShipArgs, ShipMode, ShipTarget } from './ship-args.ts';

export type IntentTarget = Exclude<ShipTarget, { kind: 'pr' }>;
export type IntentOutcome = 'proven' | 'parked' | 'closed' | 'abandoned' | 'dry-run';

export interface ShipIntentDeps {
  dir: string;
  /** the ship formula — embeddedFormula(SHIP_FORMULA) in production */
  formula: LoadedFormula;
  /** the production map bound under a formula's identity */
  engines: (formula: LoadedFormula, args: ShipArgs) => EngineMap;
  tasks: Pick<TaskStore, 'get' | 'create'>;
  /** `--customer` → $BRO_CUSTOMER → the bd actor; throws when none */
  customer: (flag: string | undefined) => string;
  /** the channel signing key, when one is configured */
  key: () => string | undefined;
  /** a TTY or host agent is present — the default mode */
  interactive: () => boolean;
  out: (line: string) => void;
  log: (line: string) => void;
  runId?: () => string;
}

interface IntentPlan {
  entry: string;
  item?: string;
  title: string;
  /** the run ctx — `intent` is always the intent text, the epic's
   *  description when ship mints one */
  ctx: { intent: string; key?: string };
}

const ENTRY_ENGINE: Record<IntentTarget['kind'], string> = {
  text: 'interview',
  bead: 'interview',
  spec: 'incept',
};

function entryOf(
  formula: LoadedFormula,
  target: IntentTarget,
  from: string | undefined,
  fail: Fail
): string {
  if (from !== undefined) {
    if (!formula.formula.stages.some(s => s.name === from)) {
      fail(
        `--from ${from}: not a stage of ${formula.name} (${formula.formula.stages.map(s => s.name).join(', ')})`
      );
    }
    return from;
  }
  const stage = formula.formula.stages.find(s => s.engine === ENTRY_ENGINE[target.kind]);
  if (stage === undefined) fail(`${formula.name} has no ${ENTRY_ENGINE[target.kind]} stage`);
  return stage.name;
}

const oneLine = (s: string): string => {
  const line = s.split('\n', 1)[0]?.trim() ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
};

function beadPlan(row: TaskRow): Omit<IntentPlan, 'entry'> {
  const intent = [row.title ?? row.id, row.description ?? '']
    .filter(s => s.trim() !== '')
    .join('\n\n');
  return { item: row.id, title: row.title ?? row.id, ctx: { intent } };
}

function planOf(
  target: IntentTarget,
  tasks: ShipIntentDeps['tasks'],
  fail: Fail
): Omit<IntentPlan, 'entry'> {
  if (target.kind === 'text') {
    if (target.text === '') fail('the free-text target is empty');
    return { title: oneLine(target.text), ctx: { intent: target.text } };
  }
  if (target.kind === 'spec')
    return { title: `ship ${target.key}`, ctx: { key: target.key, intent: `ship ${target.key}` } };
  const row = tasks.get(target.id);
  if (row === undefined) fail(`bead ${target.id} not found`);
  return beadPlan(row);
}

/** The formula with `entry` declared first — declaration order IS the
 *  entry (formula.ts entryStage), so `--from` derives a formula whose
 *  bytes (and sha) the run's sidecar records; transitions are unchanged. */
export function formulaFrom(base: LoadedFormula, entry: string): LoadedFormula {
  if (base.formula.stages[0]?.name === entry) return base;
  const doc = parse(base.bytes);
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  const isEntry = (s: unknown): boolean =>
    typeof s === 'object' && s !== null && 'name' in s && s.name === entry;
  const bytes = `# ${base.name} entered at "${entry}" (bro ship --from)\n${stringify({
    ...doc,
    stages: [...stages.filter(isEntry), ...stages.filter(s => !isEntry(s))],
  })}\n`;
  return {
    name: base.name,
    formula: parsePipelineFormula(parse(bytes), base.name),
    sha: formulaSha(bytes),
    bytes,
  };
}

function delegationSpecOf(raw: string | undefined, fail: Fail) {
  if (raw === undefined) return undefined;
  try {
    return parseDelegateSpec(raw);
  } catch (e) {
    return fail(`--delegate ${raw}: ${(e as Error).message}`);
  }
}

const OUTCOME: Record<RunResult['outcome'], IntentOutcome> = {
  end: 'proven',
  park: 'parked',
  close: 'closed',
  abandon: 'abandoned',
};

interface Resolved {
  plan: IntentPlan;
  formula: LoadedFormula;
  mode: ShipMode;
  customer: string;
  delegate: ReturnType<typeof parseDelegateSpec> | undefined;
}

function resolveIntent(
  args: ShipArgs,
  target: IntentTarget,
  deps: ShipIntentDeps,
  fail: Fail
): Resolved {
  const delegate = delegationSpecOf(args.delegate, fail);
  const base = planOf(target, deps.tasks, fail);
  const entry = entryOf(deps.formula, target, args.from, fail);
  return {
    plan: { ...base, entry },
    formula: formulaFrom(deps.formula, entry),
    mode: args.mode ?? (deps.interactive() ? 'interactive' : 'orchestrated'),
    customer: deps.customer(args.customer),
    delegate,
  };
}

function printDryRun(
  r: Resolved,
  target: IntentTarget,
  args: ShipArgs,
  deps: ShipIntentDeps
): void {
  const stages = r.formula.formula.stages.map(s => s.name);
  const view = {
    dryRun: true,
    target: target.kind,
    entry: r.plan.entry,
    stages,
    formula: r.formula.name,
    mode: r.mode,
    customer: r.customer,
    delegate: args.delegate ?? null,
    item: r.plan.item ?? null,
    title: r.plan.title,
    // the interview's questions are the DoR elements the judge cannot
    // read off the intent — settled at run time, never invented here
    questions: [],
    slices: [],
    ...(args.maxSlices !== undefined ? { maxSlices: args.maxSlices } : {}),
  };
  if (args.json) {
    deps.out(JSON.stringify(view));
    return;
  }
  deps.out(`ship dry-run (${target.kind}): entry ${r.plan.entry} — ${stages.join(' → ')}`);
  const delegate = args.delegate ? ` · delegate ${args.delegate}` : '';
  deps.out(`mode ${r.mode} · customer ${r.customer}${delegate}`);
}

function report(
  r: RunResult,
  resolved: Resolved,
  args: ShipArgs,
  deps: ShipIntentDeps
): IntentOutcome {
  const outcome = OUTCOME[r.outcome];
  const view = {
    run: r.runId,
    item: r.item,
    entry: resolved.plan.entry,
    outcome,
    stage: r.stage,
    verdict: r.verdict ?? null,
    alert: r.alert ?? null,
    detail: r.detail ?? null,
  };
  if (args.json) deps.out(JSON.stringify(view));
  else {
    const verdict = r.verdict ? ` (${r.verdict})` : '';
    const alert = r.alert ? ` — ${r.alert}` : '';
    deps.out(`ship ${r.runId}: ${outcome} at ${r.stage}${verdict}${alert}`);
  }
  if (outcome === 'parked')
    deps.log(`answer with \`bro pipeline answer ${r.runId} …\`, resume with \`bro pipeline wake\``);
  return outcome;
}

function recordDelegation(deps: ShipIntentDeps, runId: string, item: string, r: Resolved): void {
  if (r.delegate === undefined) return;
  const file = customerChannelPath({ dir: deps.dir, runId });
  if (file === null) throw new Error(`ship: no pipeline plane under ${deps.dir} — not a git repo`);
  const key = deps.key();
  appendCustomerRecord(
    file,
    delegationRecord({
      runId,
      item,
      spec: r.delegate,
      by: r.customer,
      ...(key !== undefined ? { key } : {}),
    })
  );
}

/** Mint and drive the ship run. `--dry-run` resolves everything and
 *  writes nothing — no epic bead, no journal, no channel record. */
export async function runShipIntent(
  args: ShipArgs,
  target: IntentTarget,
  deps: ShipIntentDeps,
  fail: Fail
): Promise<IntentOutcome> {
  const r = resolveIntent(args, target, deps, fail);
  if (args.dryRun) {
    printDryRun(r, target, args, deps);
    return 'dry-run';
  }
  const item =
    r.plan.item ??
    deps.tasks.create({
      title: r.plan.title,
      description: r.plan.ctx.intent,
      type: 'epic',
      labels: ['ship'],
    }).id;
  const runId = (deps.runId ?? mintRunId)();
  writeFormulaSidecar(deps.dir, runId, r.formula.bytes);
  recordDelegation(deps, runId, item, r);
  deps.log(`ship ${runId}: ${item} enters ${r.plan.entry} (${r.mode})`);
  const result = await runPipeline(r.formula.formula, item, {
    dir: deps.dir,
    runId,
    engines: deps.engines(r.formula, args),
    formulaSha: r.formula.sha,
    customer: r.customer,
    ctx: { ...r.plan.ctx, mode: r.mode },
    admit: () => true,
  });
  return report(result, r, args, deps);
}
