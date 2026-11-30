/** The ready-set read the engine's verdicts stand on — moved from
 *  `commands/next.ts` (bro-jamp7): `bro next`'s picking logic stays in
 *  the cli; the store resolution + `bd ready` contract are engine
 *  plumbing shared by `rigNext`'s dep-gate and the policies' pick
 *  lists. */
import { facade, gitTry, loadConfig, type FacadeOpts, type TaskStore } from '@broject/core';

export interface ReadyBead {
  id: string;
  title: string;
  description?: string;
  status: string;
  priority: number;
  issue_type: string;
  created_at: string;
  parent?: string;
  /** bd labels — present on `bd ready --json` rows; the labels scope
   *  filter in plans/argv only claims beads carrying a declared label. */
  labels?: string[];
  /** dep-graph edge counts — present on `bd ready --json` rows;
   *  `dependent_count` is the unblocking-leverage signal ordering
   *  consumes (spec bro-fgmf5). Optional: a bd that omits them reads
   *  as zero leverage, never a parse failure. */
  dependency_count?: number;
  dependent_count?: number;
}

/** Labels that mark coordination primitives, not work — excluded bd-side
 *  so a shared queue's semaphores can never look claimable. Gas Town's
 *  merge-slot bead (<prefix>-merge-slot) is the known instance. */
export const NEVER_CLAIM_LABELS = ['gt:slot'];

/** The serving tasks backend for `dir` — `connectors.tasks` in
 *  bro.config selects it (beads by default, github when pinned). The
 *  config lookup anchors at the git root so a run from a subdirectory
 *  resolves the same backend; the global store is beads-only by
 *  construction — its dir carries no bro.config, so resolution falls
 *  to the registry default anyway. `connectors` is a core config
 *  section, so `loadConfig` alone answers it — no plugin registry is
 *  needed (or wanted) on this side of the package boundary. */
export function storeFor(dir?: string, opts?: FacadeOpts): TaskStore {
  const root = dir ?? (gitTry(['rev-parse', '--show-toplevel']).out.trim() || process.cwd());
  return facade('tasks', { dir: root }, opts ?? { prefer: loadConfig(root).connectors });
}

/** bd's JSON is untyped at the boundary — a dep-graph count that isn't
 *  a nonnegative integer is dropped on read so every consumer
 *  (ordering, `--json`, the published `next --json` schema) sees
 *  either a real count or nothing, never a malformed value standing
 *  where a `number` was declared. */
const cleanCount = (n: number | undefined): number | undefined =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;

/** The single `bd ready` contract for next and loop: coordination
 *  primitives are filtered out by bd itself, before classification.
 *  `dir` retargets the query at another store — `bro next --global`.
 *  `opts.store` pins the store outright: a caller that already resolved
 *  one (loop/drive contexts) gets verdicts consistent with the rows it
 *  reads, and no second resolution runs behind its back. */
export function readyBeads(dir?: string, opts?: FacadeOpts & { store?: TaskStore }): ReadyBead[] {
  return (opts?.store ?? storeFor(dir, opts))
    .ready<ReadyBead>({
      excludeLabels: NEVER_CLAIM_LABELS,
    })
    .map(b => {
      const dependency_count = cleanCount(b.dependency_count);
      const dependent_count = cleanCount(b.dependent_count);
      // clean rows pass through by identity — the clone exists only to
      // shed a malformed count (JSON.stringify then omits the key)
      return dependency_count === b.dependency_count && dependent_count === b.dependent_count
        ? b
        : { ...b, dependency_count, dependent_count };
    });
}
