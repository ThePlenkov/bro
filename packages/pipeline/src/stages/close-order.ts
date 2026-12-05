/**
 * Close-ordering shared by ship triage and abandon compensation.
 * Beads refuses to close an issue while one of its blockers is open;
 * when a run closes several beads at once, blockers inside the close
 * set must therefore close first. The helper is deliberately small and
 * pure apart from the one `deps` read: callers own the close writes.
 */
import type { DepOpts, TaskDepEdge } from '@broject/core';

/** The dep-reading surface the ordering helper needs. */
export interface CloseOrderTasks {
  deps<T = TaskDepEdge>(ids: string[], opts?: DepOpts): T[];
}

export class CloseOrderError extends Error {
  constructor(message: string) {
    super(`close-order: ${message}`);
    this.name = 'CloseOrderError';
  }
}

const wantedEdge = (wanted: ReadonlySet<string>, e: TaskDepEdge): boolean =>
  e.type === 'blocked' && wanted.has(e.issue_id) && wanted.has(e.depends_on_id);

function blockersById(
  ids: readonly string[],
  edges: readonly TaskDepEdge[]
): Map<string, Set<string>> {
  const wanted = new Set(ids);
  return edges
    .filter(edge => wantedEdge(wanted, edge))
    .reduce((out, e) => {
      const blockers = out.get(e.issue_id) ?? new Set<string>();
      blockers.add(e.depends_on_id);
      out.set(e.issue_id, blockers);
      return out;
    }, new Map<string, Set<string>>());
}

function nextClosable(
  ids: readonly string[],
  remaining: ReadonlySet<string>,
  blockers: ReadonlyMap<string, Set<string>>
): string | undefined {
  return ids.find(id => {
    if (!remaining.has(id)) return false;
    return [...(blockers.get(id) ?? [])].every(blocker => !remaining.has(blocker));
  });
}

/** Order `ids` so every in-set blocker closes before its dependent.
 *  Input order breaks ties; duplicate ids close once. A cycle cannot be
 *  closed without changing the graph, so it fails loud. */
export function closeOrder(ids: readonly string[], edges: readonly TaskDepEdge[]): string[] {
  const unique = [...new Set(ids)];
  const blockers = blockersById(unique, edges);
  const remaining = new Set(unique);
  const out: string[] = [];
  // The input array drives exactly one step per id — bounded iteration,
  // never a state-conditional loop.
  unique.forEach(() => {
    const next = nextClosable(unique, remaining, blockers);
    if (next === undefined) {
      throw new CloseOrderError(`blocked cycle among ${[...remaining].join(', ')}`);
    }
    remaining.delete(next);
    out.push(next);
  });
  return out;
}

const DEPS_UNSUPPORTED = 'deps not supported';

/** A backend declaring the capability absent — exact suffix only. A
 *  transport failure or a malformed-store error must keep failing loud:
 *  degrading those would order closes against a graph we failed to read. */
export const depsUnsupported = (error: unknown): boolean =>
  error instanceof Error && error.message.endsWith(DEPS_UNSUPPORTED);

function blockedEdges(tasks: CloseOrderTasks, ids: string[]): TaskDepEdge[] {
  try {
    return tasks.deps<TaskDepEdge>(ids, { rel: 'blocked', direction: 'down' });
  } catch (error) {
    // Capability absence is honest on remote stores (GitLab cannot read
    // dep edges). Their close write does not enforce beads-style blockers,
    // so the caller's input order is the only ordering available; every
    // other read failure remains fatal.
    if (depsUnsupported(error)) return [];
    throw error;
  }
}

/** Read the blocked edges touching `ids` and order the close set.
 *  An empty set never shells out to the backend. A store without dep
 *  reads degrades to input order; a store whose dep read failed does
 *  not. */
export function blockedCloseOrder(tasks: CloseOrderTasks, ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  return closeOrder(unique, blockedEdges(tasks, unique));
}

const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : '';
};

const compact = (text: string): string =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' | ')
    .slice(0, 1000);

/** The most useful detail a close failure carries — stderr first, then
 *  stdout, then the exception message. Bounded so a chatty backend cannot
 *  flood the journal. */
export function closeFailureDetail(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const stderr = compact(textOf(record.stderr));
  if (stderr !== '') return stderr;
  const stdout = compact(textOf(record.stdout));
  if (stdout !== '') return stdout;
  const message = error instanceof Error ? error.message : String(error);
  return compact(message);
}
