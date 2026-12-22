/**
 * Shared check-run annotation evidence parsing and pure aggregation helpers.
 */
import { isDevinGhQuotaError } from '@broject/core';
import { splitRepo } from './repo.ts';

export interface AnnotationScanInput {
  readonly repo: string;
  readonly headSha: string;
  readonly names?: ReadonlySet<string>;
}

export interface AnnotationRunInput {
  readonly repo: string;
  readonly run: AnnotationCheckRun;
}

interface AnnotationScanPageInfo {
  hasNextPage?: boolean | null;
}

interface AnnotationScanRun {
  id?: string | null;
  name?: string | null;
  annotations?: {
    totalCount?: number | null;
    pageInfo?: AnnotationScanPageInfo | null;
    nodes?: Array<{ annotationLevel?: string | null } | null> | null;
  } | null;
}

interface AnnotationScanSuite {
  checkRuns?: {
    pageInfo?: AnnotationScanPageInfo | null;
    nodes?: Array<AnnotationScanRun | null> | null;
  } | null;
}

export interface AnnotationScanResponse {
  data?: {
    repository?: {
      object?: {
        checkSuites?: {
          pageInfo?: AnnotationScanPageInfo | null;
          nodes?: Array<AnnotationScanSuite | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
}

const ANNOTATION_SCAN_QUERY =
  'query($o:String!,$r:String!,$sha:GitObjectID!){repository(owner:$o,name:$r){object(oid:$sha){... on Commit {checkSuites(first:50){pageInfo{hasNextPage} nodes{checkRuns(first:10){pageInfo{hasNextPage} nodes{id name annotations(first:50){totalCount pageInfo{hasNextPage} nodes{annotationLevel}}}}}}}}}}';

function completeScanPage(pageInfo: AnnotationScanPageInfo | null | undefined): boolean {
  return pageInfo?.hasNextPage === false;
}

function scanRunFailures(run: AnnotationScanRun): number | undefined {
  const annotations = run.annotations;
  if (!annotations || !Array.isArray(annotations.nodes)) return undefined;
  if (!completeScanPage(annotations.pageInfo)) return undefined;
  if (typeof annotations.totalCount !== 'number') return undefined;
  if (annotations.nodes.length !== annotations.totalCount) return undefined;
  return annotations.nodes.filter(annotation => annotation?.annotationLevel === 'FAILURE').length;
}

function annotationScanSuites(
  raw: AnnotationScanResponse
): Array<AnnotationScanSuite | null> | undefined {
  const suites = raw.data?.repository?.object?.checkSuites;
  if (!suites || !Array.isArray(suites.nodes)) return undefined;
  if (!completeScanPage(suites.pageInfo)) return undefined;
  return suites.nodes;
}

function scanRuns(suite: AnnotationScanSuite | null): Array<AnnotationScanRun | null> | undefined {
  const runs = suite?.checkRuns;
  if (!runs || !Array.isArray(runs.nodes)) return undefined;
  if (!completeScanPage(runs.pageInfo)) return undefined;
  return runs.nodes;
}

function validScanRun(run: AnnotationScanRun | null): run is AnnotationScanRun & { name: string } {
  return run !== null && typeof run.name === 'string' && run.name !== '';
}

export interface AnnotationScanEvidence {
  /** Name-aggregated counts when the whole scan universe is complete —
   *  null when any page/run/annotation connection is truncated or
   *  malformed. */
  complete: Map<string, number> | null;
  /** Per-run counts keyed by the check-run's stable node id. Even when
   *  the scan universe is incomplete, each entry is complete evidence
   *  for that one run and can spare its REST annotations read. */
  runs: ReadonlyMap<string, number>;
}

/** Batched annotation evidence. The all-scan aggregate remains
 *  fail-closed: any truncated or malformed connection makes `complete`
 *  null. Individual fully-read runs are still retained by id — a missing
 *  sibling suite cannot change what one already-complete run's
 *  annotations contained, so the REST merge can reuse exactly those
 *  runs instead of discarding every successful part of the batch. */
export function parseAnnotationScanEvidence(
  raw: AnnotationScanResponse,
  names?: ReadonlySet<string>
): AnnotationScanEvidence {
  const suiteRows = raw.data?.repository?.object?.checkSuites?.nodes;
  let scanComplete = annotationScanSuites(raw) !== undefined;
  const byName = new Map<string, number>();
  const byRun = new Map<string, number>();
  if (!Array.isArray(suiteRows)) {
    return { complete: null, runs: byRun };
  }
  for (const suite of suiteRows) {
    if (scanRuns(suite) === undefined) {
      scanComplete = false;
    }
    const runRows = suite?.checkRuns?.nodes;
    if (!Array.isArray(runRows)) {
      continue;
    }
    for (const run of runRows) {
      if (!validScanRun(run)) {
        scanComplete = false;
        continue;
      }
      const name = run.name;
      if (names !== undefined && !names.has(name)) {
        continue;
      }
      const failures = scanRunFailures(run);
      if (failures === undefined) {
        scanComplete = false;
        continue;
      }
      if (typeof run.id === 'string' && run.id !== '') {
        byRun.set(run.id, failures);
      }
      byName.set(name, (byName.get(name) ?? 0) + failures);
    }
  }
  return { complete: scanComplete ? byName : null, runs: byRun };
}

export function annotationScanArgs(input: AnnotationScanInput): string[] {
  const { owner, name } = splitRepo(input.repo);
  return [
    'api',
    'graphql',
    '-f',
    `query=${ANNOTATION_SCAN_QUERY}`,
    '-f',
    `o=${owner}`,
    '-f',
    `r=${name}`,
    '-f',
    `sha=${input.headSha}`,
  ];
}

export interface AnnotationCheckRun {
  id: number;
  node_id?: string;
  name: string;
  output?: { annotations_count?: number | null } | null;
}

export interface AnnotationRunCount {
  name: string;
  count: number | null;
}

/** Complete batched evidence for exactly this REST check-run, keyed by
 *  the stable node id shared by GraphQL and REST. Undefined means the
 *  run must pay its own annotations read — never guess across runs. */
export function batchedRunFailureCount(
  run: AnnotationCheckRun,
  evidence: ReadonlyMap<string, number> | undefined
): number | undefined {
  return run.node_id === undefined ? undefined : evidence?.get(run.node_id);
}

export function recordAnnotationRunCount(
  out: Map<string, number | null>,
  result: AnnotationRunCount
): void {
  const previous = out.get(result.name);
  if (previous === null) return;
  out.set(result.name, result.count === null ? null : (previous ?? 0) + result.count);
}

export function annotationFailureCount(pages: Array<Array<{ annotation_level?: string }>>): number {
  return pages.flat().filter(annotation => annotation.annotation_level === 'failure').length;
}

export function annotationRunCount(
  run: AnnotationCheckRun,
  readPages: () => Array<Array<{ annotation_level?: string }>>
): number | null {
  if (run.output?.annotations_count === 0) return 0;
  try {
    return annotationFailureCount(readPages());
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return null;
  }
}

export function restRunRelevant(
  out: Map<string, number | null>,
  run: AnnotationCheckRun,
  names: ReadonlySet<string> | undefined
): boolean {
  if (out.get(run.name) === null) return false;
  return names === undefined || names.has(run.name);
}

export function commitCheckRunsPath(repo: string, headSha: string, page: number): string {
  return `repos/${repo}/commits/${headSha}/check-runs?per_page=100&page=${page}`;
}

export function runAnnotationsPath(repo: string, run: AnnotationCheckRun): string {
  return `repos/${repo}/check-runs/${run.id}/annotations?per_page=100`;
}
