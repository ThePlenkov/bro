/**
 * The ship run's production drive seams (specs/BRO-21-ship.spec.md R1,
 * beads bro-l42lx.2 + bro-vzatz): the fanout stage's `drive` starts or
 * resumes one child contract run per slice under the embedded
 * contract.pipeline.toml (the canonical bro-7d5nb stage set), and the
 * bound-e2e stage's `push` pushes a verified slice's worktree — through
 * its git hooks, never with a bypass.
 */
import { execFileSync } from 'node:child_process';
import { gitBin, type MaybePromise, type ReviewFacade } from '@broject/core';
import {
  activeDelegation,
  type ChildOutcome,
  appendCustomerRecord,
  customerChannelPath,
  delegationRecord,
  type EngineMap,
  type FanoutChild,
  fileJournal,
  formulaSha,
  hasDelegation,
  type PipelineFormula,
  parsePipelineFormula,
  pipelineJournalPath,
  pipelineKey,
  type RunOptions,
  readCustomerFile,
  readJournalFile,
  resumePipeline,
  runPipeline,
  SHIP_LINEAGE_CTX,
  type StageCall,
  writeFormulaSidecar,
} from '@broject/pipeline';
import { parse } from 'smol-toml';
import { FORMULA_FILES } from './skills-data.ts';

export const SHIP_FORMULA = 'ship.pipeline.toml';
export const CONTRACT_FORMULA = 'contract.pipeline.toml';

export interface LoadedFormula {
  name: string;
  formula: PipelineFormula;
  sha: string;
  bytes: string;
}

/** An embedded pipeline formula by file name — in-repo runs read the
 *  live formulas/ tree, published builds the generated bundle. */
export function embeddedFormula(name: string): LoadedFormula {
  const bytes = new Map(Object.entries(FORMULA_FILES)).get(name);
  if (bytes === undefined)
    throw new Error(`ship: the embedded formula ${name} is missing — rebuild bro`);
  return { name, formula: parsePipelineFormula(parse(bytes), name), sha: formulaSha(bytes), bytes };
}

/** The engine factory the child run binds — the production map under
 *  the contract formula's name and sha. */
export type ChildEngines = (formula: LoadedFormula) => EngineMap;

/** A child with journaled rows resumes; a missing file reads empty. */
const hasJournal = (file: string | null): file is string =>
  file !== null && readJournalFile(file).length > 0;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A channel's rows scoped to the item the gate reads for — item-less
 *  rows stay in (the validation rejects them loud), sibling items drop. */
const itemRows = (rows: unknown[], item: string): unknown[] =>
  rows.filter(r => !isRecord(r) || typeof r.item !== 'string' || r.item === item);

/** The parent run's active judge grant, validated under the parent's own
 *  run identity — undefined whenever there is nothing honest to inherit:
 *  no recorded customer, no pipeline plane, or no valid active row (an
 *  invalid or forged row never propagates, and never falls back). */
function parentGrant(dir: string, call: StageCall, key: string | undefined) {
  if (call.customer === undefined || call.customer === '') {
    return undefined;
  }
  const file = customerChannelPath({ dir, runId: call.runId });
  if (file === null) {
    return undefined;
  }
  return activeDelegation(itemRows(readCustomerFile(file), call.item), {
    runId: call.runId,
    item: call.item,
    customer: call.customer,
    key,
  });
}

/** The child-scoped derivative — the spec verbatim (stage names are the
 *  child formula's to interpret), the customer signer, a fresh MAC over
 *  the child's own run id: the parent row's signature binds the parent
 *  runId and cannot transpose, so the ship machinery the customer
 *  authorized signs the derivative. */
function derivativeOf(child: FanoutChild, grant: { by: string; stages?: string[] }, key?: string) {
  return delegationRecord({
    runId: child.run,
    item: child.slice.id,
    spec: {
      delegate: 'judge',
      ...(grant.stages !== undefined ? { stages: grant.stages } : {}),
    },
    by: grant.by,
    ...(key !== undefined ? { key } : {}),
  });
}

/** The standing-delegation inheritance (bro-7ppcu, specs/BRO-21-ship.spec.md
 *  §standing delegation): `--delegate judge` is the customer's authority
 *  grant for the WHOLE ship run, so a fanout child must see it too — the
 *  parent's record lives on the parent run's channel, which the child's
 *  accept gate never reads. Before the child starts or resumes, the drive
 *  derives a child-scoped record: same `delegate`/`stages` verbatim (stage
 *  names are the child formula's to interpret), same customer signer,
 *  re-signed for the child's run id under the same channel key — the
 *  parent row's MAC cannot transpose (it binds the parent runId), so the
 *  derivative is signed fresh by the ship machinery the customer already
 *  authorized. Inheritance never overrides a direct customer decision:
 *  once the child channel carries ANY delegation row (a revocation, a
 *  narrower scope) the derivative is not written. No valid active parent
 *  delegation → nothing inherited; the child's gates ask the customer,
 *  exactly as an undelegated run does. */
export function inheritDelegation(dir: string, call: StageCall, child: FanoutChild): void {
  const key = pipelineKey();
  const grant = parentGrant(dir, call, key);
  const file = customerChannelPath({ dir, runId: child.run });
  if (grant === undefined || file === null) {
    return;
  }
  if (hasDelegation(readCustomerFile(file))) {
    return;
  }
  appendCustomerRecord(file, derivativeOf(child, grant, key));
}

function startChild(dir: string, child: FanoutChild, f: LoadedFormula, opts: RunOptions) {
  // the sidecar is what `bro pipeline wake` resumes the child under
  writeFormulaSidecar(dir, child.run, f.bytes);
  return runPipeline(f.formula, child.slice.id, opts);
}

/** fanout's `drive`: a child run per slice, resumed from its journal
 *  when one exists (a parked child wakes where it stopped). */
export function childDriver(
  dir: string,
  engines: ChildEngines,
  load = () => embeddedFormula(CONTRACT_FORMULA)
) {
  return async (call: StageCall, child: FanoutChild): Promise<ChildOutcome> => {
    const f = load();
    // the customer's standing delegation is the whole run's authority
    // grant — the child contract run inherits it before any of its
    // gates can park on a channel nobody answers (bro-7ppcu)
    inheritDelegation(dir, call, child);
    const file = pipelineJournalPath({ dir, runId: child.run });
    const opts: RunOptions = {
      dir,
      runId: child.run,
      engines: engines(f),
      formulaSha: f.sha,
      admit: () => true,
      ctx: {
        work_order: child.workOrder,
        slice: child.slice.key,
        [SHIP_LINEAGE_CTX]: { run: call.runId, item: call.item },
      },
      ...(call.customer !== undefined ? { customer: call.customer } : {}),
    };
    const r = hasJournal(file)
      ? await resumePipeline(f.formula, child.slice.id, fileJournal(file), opts)
      : await startChild(dir, child, f, opts);
    return {
      runId: r.runId,
      outcome: r.outcome,
      stage: r.stage,
      ...(r.verdict !== undefined ? { verdict: r.verdict } : {}),
      ...(r.alert !== undefined ? { alert: r.alert } : {}),
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
    };
  };
}

/** The git seam the push runs through — injectable for tests. Returns
 *  stdout so callers can probe remote state (`ls-remote`, `show`). */
export type GitRun = (args: string[], cwd: string) => string;

// gitBin() — the absolute resolved binary, never a PATH lookup at spawn
// (SonarCloud S4036, same seam as skills-spawn/otel). The env stays
// inherited on purpose: the push runs the worktree's git hooks, which
// resolve their own toolchain (node, npm, …) through the operator's PATH.
export const gitRun: GitRun = (args, cwd) =>
  execFileSync(gitBin(), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');

/** bound-e2e's `push`: the verified slice's HEAD to its upstream branch.
 *  Hooks run (no `--no-verify`, ever); a refused push throws. */
export function worktreePush(git: GitRun = gitRun) {
  return (_call: StageCall, worktree: string): MaybePromise<void> => {
    git(['push', '--set-upstream', 'origin', 'HEAD'], worktree);
  };
}

/** bound-e2e's `publish` (bro-blzlc): the pushed slice branch becomes
 *  ONE pull request through the review host's idempotent-by-head
 *  `createPr` — the same seam spec-author publish uses, so an externally
 *  created PR is found and journaled, never duplicated. The branch is
 *  read off the worktree itself (the push published exactly this HEAD's
 *  branch); a host without PR creation fails loud — a pushed slice with
 *  no review object is precisely the defect this seam closes, never a
 *  skippable step. The returned url is what verify journals as
 *  `draft_pr` — review/accept/merge all resolve the same identity. */
export function slicePrPublish(
  host: () => ReviewFacade,
  title: (call: StageCall) => string,
  git: GitRun = gitRun
) {
  return (call: StageCall, worktree: string): { pr: string } => {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).trim();
    if (branch === '' || branch === 'HEAD') {
      throw new Error(
        `slice ${call.item}: the worktree is detached — the pushed branch cannot be named`
      );
    }
    const review = host();
    const repo = review.resolveRepo([]);
    if (review.createPr === undefined) {
      throw new Error(`review host for ${repo} cannot create pull requests`);
    }
    const body =
      `Slice ${call.item} of ship run ${call.runId}.\n\n` +
      'Opened by the verify stage after the verified slice branch was pushed — ' +
      'the implementation PR the review/accept/merge gates act on.';
    return { pr: review.createPr({ repo, head: branch, title: title(call), body }).url };
  };
}
