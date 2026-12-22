/**
 * Asynchronous check-run annotation evidence adapter.
 */
import { ghHost, ghJsonAsync, isDevinGhQuotaError, pooled } from '@broject/core';
import {
  annotationFailureCount,
  annotationScanArgs,
  batchedRunFailureCount,
  commitCheckRunsPath,
  parseAnnotationScanEvidence,
  recordAnnotationRunCount,
  restRunRelevant,
  runAnnotationsPath,
  type AnnotationCheckRun,
  type AnnotationRunCount,
  type AnnotationRunInput,
  type AnnotationScanInput,
  type AnnotationScanResponse,
  type AnnotationScanEvidence,
} from './annotation-core.ts';

async function batchedCheckAnnotationsAsync(
  input: AnnotationScanInput
): Promise<AnnotationScanEvidence | undefined> {
  if (ghHost() !== 'github.com') return undefined;
  try {
    return parseAnnotationScanEvidence(
      await ghJsonAsync<AnnotationScanResponse>(annotationScanArgs(input)),
      input.names
    );
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return undefined;
  }
}

async function annotationCheckRunsAsync(
  input: AnnotationScanInput,
  page: number
): Promise<AnnotationCheckRun[]> {
  const res = await ghJsonAsync<{ check_runs?: AnnotationCheckRun[] }>([
    'api',
    commitCheckRunsPath(input.repo, input.headSha, page),
  ]);
  return res.check_runs ?? [];
}

async function readRestRunAnnotationsAsync(
  input: AnnotationRunInput
): Promise<Array<Array<{ annotation_level?: string }>>> {
  return ghJsonAsync<Array<Array<{ annotation_level?: string }>>>([
    'api',
    '--paginate',
    '--slurp',
    runAnnotationsPath(input.repo, input.run),
  ]);
}

async function annotationRunCountAsync(input: AnnotationRunInput): Promise<number | null> {
  if (input.run.output?.annotations_count === 0) return 0;
  try {
    return annotationFailureCount(await readRestRunAnnotationsAsync(input));
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return null;
  }
}

async function restRunCountsAsync(
  input: AnnotationScanInput,
  runs: AnnotationCheckRun[],
  out: Map<string, number | null>,
  evidence?: ReadonlyMap<string, number>
): Promise<AnnotationRunCount[]> {
  // A page's annotation fetches are independent — overlap them, but bounded:
  // each fetch is a ~50MB gh child and a CI suite runs tens of check-runs.
  const relevant = runs.filter(run => restRunRelevant(out, run, input.names));
  const results: AnnotationRunCount[] = [];
  await pooled(relevant, 4, async run => {
    const count =
      batchedRunFailureCount(run, evidence) ??
      (await annotationRunCountAsync({ repo: input.repo, run }));
    results.push({ name: run.name, count });
  });
  return results;
}

async function checkAnnotationsRestAsync(
  input: AnnotationScanInput,
  evidence?: ReadonlyMap<string, number>
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (let page = 1; ; page += 1) {
    const runs = await annotationCheckRunsAsync(input, page);
    const results = await restRunCountsAsync(input, runs, out, evidence);
    for (const result of results) {
      recordAnnotationRunCount(out, result);
    }
    if (runs.length < 100) break;
  }
  return out;
}

export async function checkAnnotationsAsync(
  repo: string,
  headSha: string,
  names?: ReadonlySet<string>
): Promise<Map<string, number | null>> {
  const input = { repo, headSha, names };
  const scan = await batchedCheckAnnotationsAsync(input);
  return scan?.complete ?? checkAnnotationsRestAsync(input, scan?.runs);
}
