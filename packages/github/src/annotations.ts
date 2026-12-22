/**
 * Synchronous check-run annotation evidence adapter.
 */
import { ghHost, ghJson, isDevinGhQuotaError } from '@broject/core';
import {
  annotationRunCount,
  annotationScanArgs,
  batchedRunFailureCount,
  commitCheckRunsPath,
  parseAnnotationScanEvidence,
  recordAnnotationRunCount,
  restRunRelevant,
  runAnnotationsPath,
  type AnnotationCheckRun,
  type AnnotationRunInput,
  type AnnotationScanInput,
  type AnnotationScanResponse,
  type AnnotationScanEvidence,
} from './annotation-core.ts';

function batchedCheckAnnotations(input: AnnotationScanInput): AnnotationScanEvidence | undefined {
  if (ghHost() !== 'github.com') return undefined;
  try {
    return parseAnnotationScanEvidence(
      ghJson<AnnotationScanResponse>(annotationScanArgs(input)),
      input.names
    );
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return undefined;
  }
}

function readRestRunAnnotations(
  input: AnnotationRunInput
): Array<Array<{ annotation_level?: string }>> {
  // --paginate emits one JSON array per page — --slurp folds them into a
  // single array-of-arrays that JSON.parse can handle.
  return ghJson<Array<Array<{ annotation_level?: string }>>>([
    'api',
    '--paginate',
    '--slurp',
    runAnnotationsPath(input.repo, input.run),
  ]);
}

function addRestRunAnnotations(
  input: AnnotationScanInput,
  out: Map<string, number | null>,
  run: AnnotationCheckRun,
  evidence: ReadonlyMap<string, number> | undefined
): void {
  // A re-run check reports one run per attempt — every attempt counts, not
  // just the latest id's. Failed fetches mark the name unknown, never partial.
  if (!restRunRelevant(out, run, input.names)) return;
  const count =
    batchedRunFailureCount(run, evidence) ??
    annotationRunCount(run, () => readRestRunAnnotations({ repo: input.repo, run }));
  recordAnnotationRunCount(out, { name: run.name, count });
}

function annotationCheckRuns(input: AnnotationScanInput, page: number): AnnotationCheckRun[] {
  const res = ghJson<{ check_runs?: AnnotationCheckRun[] }>([
    'api',
    commitCheckRunsPath(input.repo, input.headSha, page),
  ]);
  return res.check_runs ?? [];
}

function checkAnnotationsRest(
  input: AnnotationScanInput,
  evidence?: ReadonlyMap<string, number>
): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (let page = 1; ; page += 1) {
    const runs = annotationCheckRuns(input, page);
    for (const run of runs) {
      addRestRunAnnotations(input, out, run, evidence);
    }
    if (runs.length < 100) break;
  }
  return out;
}

export function checkAnnotations(
  repo: string,
  headSha: string,
  names?: ReadonlySet<string>
): Map<string, number | null> {
  const input = { repo, headSha, names };
  const scan = batchedCheckAnnotations(input);
  return scan?.complete ?? checkAnnotationsRest(input, scan?.runs);
}
