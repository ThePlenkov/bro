import { commandFailure } from './command-failure.ts';
/**
 * `bro convoy <sub>` — agent-internal execution over beads molecules.
 * bd owns the DAG (formula → pour → molecule); bro owns scheduling:
 * `next` emits the next executable step, `done` closes it, `status`
 * renders the DAG. All state lives in beads — a convoy survives
 * session restarts and compaction by construction.
 *
 *   status [mol]              DAG: every step as done/ready/blocked
 *   next [mol]                next executable step (JSON) — or gate/complete/blocked
 *   done <step> [--result T]  close a step, then emit the new `next`
 *   pour <formula> [--var K=V]…  register agent/human types, bd mol pour
 *   list                      open molecules in this workspace
 *   wait <mol>…               finite watcher — exits when every mol
 *                             settles (complete/gated/stuck/timeout);
 *                             the exit code is the wake verdict
 *   run <mol>… [--open]       the queue runner — spawn a convoy agent per
 *                             mol through the facade, sequential, to
 *                             'complete' (spec bro-7xgk.4)
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'smol-toml';
import {
  checkBeads,
  EXIT,
  facadeAuth,
  hasHelpFlag,
  printUsage,
  reviewHost,
  taskStore,
  type ExitCode,
} from '@broject/core';
import {
  beadsDir,
  claimStep,
  declAsIssue,
  formulaSteps,
  inlineFormulaDoc,
  listMolecules,
  loadMolecule,
  MERGE_STEP_TYPE,
  nextStep,
  pourFormula,
  resolveMolecule,
  stepInputs,
  stepKind,
  stepsOf,
  titleMatches,
  verifyMergeClose,
} from '@broject/convoy';
import type {
  ConvoyInline,
  ConvoyMolecule,
  ConvoyNext,
  ConvoyPlan,
  ConvoyStep,
  MergeClaim,
  MergeProbe,
  MergeTarget,
  MolIssue,
  Molecule,
  StepState,
} from '@broject/convoy';
import { flag, flagAll, flagZone, positionals } from './args.ts';
import { loadBroConfig } from '../plugins.ts';
import { publishGate, runConvoyRun, RUN_KNOWN_FLAGS } from './convoy-run.ts';
import { MAX_INTERVAL_SEC, MIN_INTERVAL_SEC } from './drive-config.ts';

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `Usage: bro convoy <command> [args…]

Commands:
  status [mol] [--mol ID]         Render the DAG — done/ready/blocked per step
  next [mol] [--mol ID]           Emit the next executable step as JSON
  done <step-id> [--result TEXT] [--pr N] [--mol ID]  Close a step and emit the new next
                                                  (a merge step closes only on a merged PR — the host
                                                   decides; --pr names it when the result does not)
  claim <step-id> [--mol ID]               Atomically claim a step (assignee + in_progress)
  pour <formula> [--var K=V]…     Pour a formula into a molecule (registers agent/human types)
  list                            Open molecules in this workspace
  wait <mol>… [--every SEC] [--timeout SEC] [--json]
                                Finite watcher — exits the moment every mol
                                settles: 0 = all complete, 2 = stuck, 3 = a
                                human gate is ready, 4 = timeout
  run <mol>… [--open] [--attempts N] [--poll SEC] [--retry-delay SEC] [--json]
                                The queue runner — spawn a convoy agent per mol
                                through the facade, sequential, to 'complete'

  With no mol id, the single open molecule is used; ambiguity is an error.`,
    exitCode
  );
}

const VALUE_FLAGS: ReadonlySet<string> = new Set(['--result', '--pr', '--var', '--mol']);

const convoyPositionals = (argv: string[]): string[] => positionals(argv, VALUE_FLAGS);

const GLYPH: Record<StepState, string> = { done: '✓', ready: '▸', blocked: '·', in_progress: '◐' };

/** Attach the upstream handoff — closed direct deps' close reasons. */
function withInputs(next: ConvoyNext, mol: Parameters<typeof stepInputs>[0]): ConvoyNext {
  if (!next.step) return next;
  const inputs = stepInputs(mol, next.step.id);
  return inputs.length > 0 ? { ...next, inputs } : next;
}

/** Is this step the merge step?
 *
 *  Two independent signals, because bd flattens an unregistered custom
 *  type to `task`: the poured issue's own type, and the formula the
 *  molecule was poured from (bd's `formula show` keeps the declared
 *  type). A molecule poured by plain `bd mol pour` still carries the
 *  declaration in its formula. */
function isMergeStep(mol: Molecule, step: ConvoyStep): boolean {
  if (step.type === MERGE_STEP_TYPE) return true;
  let declared: MolIssue[] = [];
  try {
    declared = formulaSteps(mol.root.title);
  } catch {
    // Classification is unavailable: fail closed rather than let a
    // flattened merge step close as a plain task without a verdict.
    return true;
  }
  return declared.some(s => s.issue_type === MERGE_STEP_TYPE && titleMatches(s.title, step.title));
}

/** The claim a merge step closes on — null when the step is not a merge
 *  step (nothing to verify). The PR comes from `--pr`, else the
 *  result's own words, else the upstream handoff. */
function mergeClaimFor(
  mol: Molecule,
  step: ConvoyStep,
  result: string,
  prFlag: string | undefined
): MergeClaim | null {
  if (!isMergeStep(mol, step)) return null;
  return {
    result,
    pr: prFlag === undefined ? undefined : Number(prFlag),
    inputs: stepInputs(mol, step.id).map(i => ({ id: i.id, reason: i.reason })),
  };
}

/** The host's answer about a PR — the merge record the verifier reads.
 *  The host is asked only when a merge step closes: a plain step must
 *  not pay for the call. */
async function probePr(target: MergeTarget): Promise<MergeProbe> {
  // one read of the config: auth and the host must agree on the connectors
  const broConfig = loadBroConfig();
  // the auth failure is a refusal, not a crash: the verifier turns it
  // into the actionable exit the caller reads (bro-4cxnd)
  const auth = facadeAuth('reviews', { dir: process.cwd() }, { prefer: broConfig.connectors });
  if (auth !== null) throw new Error(auth);
  const rev = reviewHost(undefined, broConfig.connectors);
  const repo = target.repo ?? rev.resolveRepo([]);
  const t = { repo, pr: target.pr };
  const meta = rev.prMetaAsync ? await rev.prMetaAsync(t) : rev.prMeta(t);
  return { state: meta.state, mergedBy: meta.mergedBy, mergeSha: meta.mergeSha };
}

function mergeRefIdentity(): import('@broject/core').ReviewFacade['refIdentity'] {
  const cfg = loadBroConfig();
  const rev = reviewHost(undefined, cfg.connectors);
  if (rev.refIdentity !== undefined) return rev.refIdentity;
  const host = new URL(rev.prLink('owner/repo', 1)).host;
  return {
    host,
    sameHost: (left, right) => left === right,
    sameRepo: (left, right) => left === right,
  };
}
const slugify = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 40) || 'convoy';

/** A molecule that forbids gates must not contain any — formulas are
 *  inspected pre-pour, inline steps were already checked at parse time
 *  but a direct caller can bypass the schema. */
function assertGateFree(m: ConvoyMolecule): void {
  const declared: MolIssue[] = 'formula' in m ? formulaSteps(m.formula) : m.steps.map(declAsIssue);
  const gated = declared.filter(s => stepKind(s) === 'human');
  if (gated.length > 0) {
    const name = 'formula' in m ? m.formula : m.title;
    throw new Error(
      `molecule "${name}" declares human gates (${gated.map(s => s.id).join(', ')}) but gates = "forbid"`
    );
  }
}

/** An inline molecule pours through a generated formula file in the
 *  resolved beads dir — the only path where declared agent/human types
 *  survive (`bd create` flattens them to task). The file is a pour-time
 *  artifact: removed as soon as the molecule exists. */
function pourInline(m: ConvoyInline): string {
  const name = `bro-plan-${slugify(m.title)}-${randomBytes(3).toString('hex')}`;
  const dir = join(beadsDir(), 'formulas');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.formula.toml`);
  writeFileSync(file, stringify(inlineFormulaDoc(m, name)));
  try {
    const rootId = pourFormula(name, {});
    // bd titles the root after the formula name — restore the plan's
    // title; if that fails the caller never sees rootId, so the molecule
    // escapes rollbackPoured — compensate here instead
    try {
      taskStore().update(rootId, { title: m.title });
    } catch (err) {
      const orphans = rollbackPoured([rootId]);
      if (orphans.length === 0) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${msg} — cleanup incomplete: molecule(s) left behind: ${orphans.join(', ')}`,
        { cause: err }
      );
    }
    return rootId;
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Materialize a convoy plan (`bro run convoy.toml`): pour each declared
 * molecule — registered formulas via `bd mol pour`, inline step lists via
 * a generated formula. Execution then proceeds through
 * `convoy next`/`done` as usual.
 */
export function applyConvoyPlan(plan: ConvoyPlan): void {
  checkBeads();
  // preflight every gate policy before pouring anything — a late
  // "forbid" failure must not leave earlier molecules poured
  for (const m of plan.molecules) {
    if ((m.gates ?? plan.gates ?? 'allow') === 'forbid') {
      assertGateFree(m);
    }
  }
  const poured: string[] = [];
  try {
    for (const m of plan.molecules) {
      const rootId = 'formula' in m ? pourFormula(m.formula, m.vars ?? {}) : pourInline(m);
      poured.push(rootId);
      console.log(`convoy ↓ ${rootId} ${'formula' in m ? m.formula : m.title}`);
    }
  } catch (err) {
    // bd has no transactions — a mid-flight failure deletes the molecules
    // this run poured (the applyDrillPlan convention): a retry converges
    // instead of leaving half the plan materialized
    const orphans = rollbackPoured(poured);
    if (orphans.length === 0) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${msg} — cleanup incomplete: molecule(s) left behind: ${orphans.join(', ')}`, {
      cause: err,
    });
  }
}

/** Delete the molecules this run poured, newest first — steps before
 *  their root since bd refuses a root with open children. Returns the
 *  root ids whose cleanup failed. */
function rollbackPoured(poured: string[]): string[] {
  const orphans: string[] = [];
  for (const rootId of [...poured].reverse()) {
    try {
      for (const s of stepsOf(loadMolecule(rootId))) taskStore().remove(s.id);
      taskStore().remove(rootId);
    } catch {
      orphans.push(rootId);
    }
  }
  return orphans;
}

export async function runConvoyCommand(
  argv: string[],
  deps?: { probe?: (target: MergeTarget) => Promise<MergeProbe> }
): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h') usage(0);
  if (!sub) usage();
  const SUBS = new Set(['list', 'status', 'next', 'done', 'claim', 'pour', 'wait', 'run']);
  if (!SUBS.has(sub)) {
    console.error(`unknown convoy command: ${sub}`);
    usage();
  }
  if (hasHelpFlag(rest)) usage(0);
  // reject unknown options — a misspelled flag (e.g. --reslut) must not
  // silently degrade a `done` into a close with no reason
  const KNOWN_FLAGS = new Set(
    sub === 'run'
      ? [...RUN_KNOWN_FLAGS]
      : sub === 'wait'
        ? [...VALUE_FLAGS, '--every', '--timeout', '--json']
        : [...VALUE_FLAGS]
  );
  for (const a of flagZone(rest)) {
    // `--x=v` — match the flag name, not the whole arg; flag()/flagAll()
    // accept both spellings, so the unknown-option check must too
    if (a.startsWith('--') && !KNOWN_FLAGS.has(a.split('=', 1)[0]!)) {
      console.error(`error: unknown option ${a}`);
      commandFailure('command failed', 'usage', 2);
    }
  }
  checkBeads();

  switch (sub) {
    case 'list': {
      const mols = listMolecules();
      if (mols.length === 0) {
        console.log('no open molecules');
        return;
      }
      for (const m of mols) console.log(`${m.id}\t${m.title}`);
      return;
    }
    case 'status': {
      const [id] = convoyPositionals(rest);
      const mol = resolveMolecule(id ?? flag(rest, '--mol'));
      const steps = stepsOf(mol);
      console.log(`${mol.root.id} ${mol.root.title}`);
      for (const s of steps) {
        const wait = s.blockedBy.length > 0 ? `  ⟵ ${s.blockedBy.join(', ')}` : '';
        const gate = s.kind === 'human' && s.state !== 'done' ? ' [human gate]' : '';
        const claimed = s.state === 'in_progress' ? ' [in progress]' : '';
        console.log(`  ${GLYPH[s.state]} ${s.id}  ${s.title}${gate}${claimed}${wait}`);
      }
      return;
    }
    case 'next': {
      const [id] = convoyPositionals(rest);
      const mol = resolveMolecule(id ?? flag(rest, '--mol'));
      console.log(JSON.stringify(withInputs(nextStep(mol), mol), null, 2));
      return;
    }
    case 'done': {
      const [stepId] = convoyPositionals(rest);
      if (!stepId) {
        console.error('error: done requires a step id');
        commandFailure('command failed', 'usage', 2);
      }
      // membership check before mutation — a mistyped/copied id must not
      // close an unrelated issue
      const mol = resolveMolecule(flag(rest, '--mol'));
      const step = stepsOf(mol).find(s => s.id === stepId);
      if (!step) {
        console.error(`error: ${stepId} is not a step of molecule ${mol.root.id}`);
        commandFailure('command failed', 'usage', 2);
      }
      // dependency order is the contract — a blocked step can't be done;
      // ready or claimed (in_progress) steps can
      if (step.state !== 'ready' && step.state !== 'in_progress') {
        console.error(
          `error: ${stepId} is ${step.state} — only ready or claimed steps can be done` +
            (step.blockedBy.length > 0 ? ` (waiting on ${step.blockedBy.join(', ')})` : '')
        );
        commandFailure('command failed', 'usage', 2);
      }
      const result = flag(rest, '--result');
      // the handoff is the contract — close_reason is what downstream
      // steps read via inputs[]
      if (!result) {
        console.error('error: done requires --result — the next steps read it as their input');
        commandFailure('command failed', 'usage', 2);
      }
      // A merge step closes on a VERDICT, not on a claim (bro-4cxnd):
      // the host says whether the PR is merged, and the verdict leads
      // the close reason. A step that is not a merge step closes as
      // before.
      const mergeClaim = mergeClaimFor(mol, step, result, flag(rest, '--pr'));
      if (mergeClaim) {
        const verdict = await verifyMergeClose(
          mergeClaim,
          deps?.probe ?? probePr,
          deps?.probe === undefined ? mergeRefIdentity() : undefined
        );
        if (!verdict.ok) {
          // exitCode + return, never process.exit: the caller reads the
          // code, and a hard exit would truncate a piped line
          console.error(`error: ${verdict.message}`);
          commandFailure(`command failed (exit code ${EXIT.actionable})`, 'runtime', EXIT.actionable);
          return;
        }
        taskStore().close(stepId, verdict.reason);
        const merged = resolveMolecule(mol.root.id);
        console.log(JSON.stringify(withInputs(nextStep(merged), merged), null, 2));
        return;
      }
      taskStore().close(stepId, result);
      const fresh = resolveMolecule(mol.root.id);
      console.log(JSON.stringify(withInputs(nextStep(fresh), fresh), null, 2));
      return;
    }
    case 'claim': {
      const [stepId] = convoyPositionals(rest);
      if (!stepId) {
        console.error('error: claim requires a step id');
        commandFailure('command failed', 'usage', 2);
      }
      const mol = resolveMolecule(flag(rest, '--mol'));
      const step = stepsOf(mol).find(s => s.id === stepId);
      if (!step) {
        console.error(`error: ${stepId} is not a step of molecule ${mol.root.id}`);
        commandFailure('command failed', 'usage', 2);
      }
      if (step.state !== 'ready') {
        console.error(`error: ${stepId} is ${step.state} — only ready steps can be claimed`);
        commandFailure('command failed', 'usage', 2);
      }
      claimStep(stepId);
      const fresh = resolveMolecule(mol.root.id);
      console.log(JSON.stringify(withInputs(nextStep(fresh), fresh), null, 2));
      return;
    }
    case 'wait': {
      const ids = positionals(rest, new Set([...VALUE_FLAGS, '--every', '--timeout']));
      if (ids.length === 0) {
        console.error('error: wait requires at least one mol id');
        commandFailure('command failed', 'usage', 2);
      }
      const everyRaw = flag(rest, '--every') ?? '30';
      const timeoutRaw = flag(rest, '--timeout') ?? '0';
      const every = Number(everyRaw);
      const timeout = Number(timeoutRaw);
      // a NaN --every spins setTimeout at ~0ms; one past the timer range
      // clamps to ~1ms — both are busy loops, not polls
      if (!Number.isFinite(every) || every < MIN_INTERVAL_SEC || every > MAX_INTERVAL_SEC) {
        console.error(
          `error: --every needs ${MIN_INTERVAL_SEC}..${MAX_INTERVAL_SEC}s, got "${everyRaw}"`
        );
        commandFailure('command failed', 'usage', 2);
      }
      // a --timeout whose ms conversion overflows the deadline is
      // unbounded — that is not a bound, refuse it
      if (!Number.isFinite(timeout) || timeout < 0 || !Number.isFinite(timeout * 1000)) {
        console.error(
          `error: --timeout needs a finite non-negative seconds value, got "${timeoutRaw}"`
        );
        commandFailure('command failed', 'usage', 2);
      }
      const json = flagZone(rest).includes('--json');
      // monotonic clock for the bound — a wall-clock step backward must
      // not stretch a --timeout past its elapsed budget
      const deadline = timeout > 0 ? performance.now() + timeout * 1000 : Number.POSITIVE_INFINITY;

      // A wait's exit IS the event the caller slept for — the code tells
      // the orchestrator which verdict it woke to, never just "done".
      // exitCode + return, never process.exit: a piped --json line would
      // truncate mid-write on a hard exit.
      for (;;) {
        const unsettled: string[] = [];
        const gated: string[] = [];
        const stuck: string[] = [];
        const bad: string[] = [];
        for (const id of ids) {
          let n: ReturnType<typeof nextStep>;
          try {
            n = nextStep(resolveMolecule(id));
          } catch {
            // a mistyped or vacuumed mol id must fail the wait loudly —
            // silently dropping it would stall the orchestrator forever
            bad.push(id);
            continue;
          }
          if (n.state === 'complete') continue;
          if (n.stuck.length > 0) {
            stuck.push(id);
            continue;
          }
          // a ready human step is actionable even while agent steps are
          // also selected — a gate surfaces the moment it exists. A mol
          // merely blocked on open outside work stays unsettled, not
          // stuck: the external blocker is still legitimately running.
          if (n.gates.length > 0) {
            gated.push(id);
            continue;
          }
          unsettled.push(id);
        }
        const emit = (verdict: string, code: number) => {
          const summary = {
            verdict,
            settled: ids.filter(i => ![...unsettled, ...gated, ...stuck, ...bad].includes(i)),
            unsettled,
            gated,
            stuck,
            bad,
          };
          console.log(
            json
              ? JSON.stringify(summary)
              : `convoy wait: ${verdict}` +
                  (unsettled.length > 0 ? ` (unsettled: ${unsettled.join(' ')})` : '')
          );
          if (code !== 0) {
            commandFailure(`command failed (exit code ${code})`, 'runtime', code);
          }
        };
        if (bad.length > 0) {
          emit(`error: unknown mol(s) ${bad.join(' ')}`, 2);
          return;
        }
        if (unsettled.length === 0 && gated.length === 0 && stuck.length === 0) {
          emit('complete', 0);
          return;
        }
        // a gate outranks still-running mols: human input is actionable
        // now — the caller re-arms the wait on the unsettled ids carried
        // in the summary
        if (gated.length > 0) {
          // the HUMAN GATE moment — sinks reach the person the gate is
          // for even when no session is live to drain the mailbox
          // (spec: specs/bro-huy5o.8.md)
          for (const id of gated) {
            await publishGate(process.cwd(), id, ''); // NOSONAR — gate alerts fan out serially, dedup order matters
          }
          emit(`gated: ${gated.join(' ')}`, 3);
          return;
        }
        if (stuck.length > 0) {
          emit(`stuck: ${stuck.join(' ')}`, 2);
          return;
        }
        if (performance.now() >= deadline) {
          emit(`timeout — still unsettled: ${unsettled.join(' ')}`, 4);
          return;
        }
        // cap the poll sleep at the remaining budget — a short --timeout
        // exits on its boundary, not one full interval late
        await new Promise(r => setTimeout(r, Math.min(every * 1000, deadline - performance.now())));
      }
    }
    case 'run': {
      await runConvoyRun(rest);
      return;
    }
    case 'pour': {
      const [formula] = convoyPositionals(rest);
      if (!formula) {
        console.error('error: pour requires a formula name');
        commandFailure('command failed', 'usage', 2);
      }
      const vars: Record<string, string> = {};
      for (const kv of flagAll(rest, '--var')) {
        const eq = kv.indexOf('=');
        if (eq < 1) {
          console.error(`error: --var must be K=V, got "${kv}"`);
          commandFailure('command failed', 'usage', 2);
        }
        vars[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
      const rootId = pourFormula(formula, vars);
      console.log(rootId);
      return;
    }
    default:
      usage();
  }
}
