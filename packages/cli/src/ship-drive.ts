/**
 * The ship run's production drive seams (specs/BRO-21-ship.spec.md R1,
 * beads bro-l42lx.2 + bro-vzatz): the fanout stage's `drive` starts or
 * resumes one child contract run per slice under the embedded
 * contract.pipeline.toml (the canonical bro-7d5nb stage set), and the
 * bound-e2e stage's `push` pushes a verified slice's worktree — through
 * its git hooks, never with a bypass.
 */
import { execFileSync } from 'node:child_process';
import { gitBin, type MaybePromise } from '@broject/core';
import {
  type ChildOutcome,
  type EngineMap,
  type FanoutChild,
  fileJournal,
  formulaSha,
  type PipelineFormula,
  parsePipelineFormula,
  pipelineJournalPath,
  type RunOptions,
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
