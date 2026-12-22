/**
 * Docs-only classification — gitignore-lite path patterns. A pattern
 * without a slash matches the basename glob (`*.md` hits `docs/x.md`);
 * one ending in `/` matches the directory at any depth (`docs/` hits
 * `a/docs/x`); anything else is a full-path glob where `*` stays inside
 * a segment and `**` crosses `/`.
 */
import { DEFAULT_CONFIG } from '@broject/core';
import type { PrTarget, ReviewFacade } from '@broject/core';

// '**/' before '**' — '**/' is zero-or-more directories, so '**/*.md'
// hits a root-level README.md, not only slashed paths. This matcher keeps
// operator/host text out of RegExp construction entirely; memoization
// bounds every wildcard backtracking state to one (pattern, path) pair.
function globMatches(glob: string, target: string): boolean {
  const memo = new Map<string, boolean>();
  const match = (patternAt: number, targetAt: number): boolean => {
    const key = JSON.stringify([patternAt, targetAt]);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const finish = (matched: boolean): boolean => {
      memo.set(key, matched);
      return matched;
    };
    if (patternAt === glob.length) return finish(targetAt === target.length);
    if (glob.startsWith('**/', patternAt)) {
      // Zero directories, or any prefix that ends at a path boundary.
      if (match(patternAt + 3, targetAt)) return finish(true);
      for (let end = targetAt + 1; end <= target.length; end += 1) {
        if (target.charAt(end - 1) === '/' && match(patternAt + 3, end)) return finish(true);
      }
      return finish(false);
    }
    if (glob.startsWith('**', patternAt)) {
      for (let end = targetAt; end <= target.length; end += 1) {
        if (match(patternAt + 2, end)) return finish(true);
      }
      return finish(false);
    }
    if (glob.charAt(patternAt) === '*') {
      let end = targetAt;
      for (;;) {
        if (match(patternAt + 1, end)) return finish(true);
        if (end >= target.length || target.charAt(end) === '/') return finish(false);
        end += 1;
      }
    }
    if (glob.charAt(patternAt) === '?') {
      return finish(
        targetAt < target.length &&
          target.charAt(targetAt) !== '/' &&
          match(patternAt + 1, targetAt + 1)
      );
    }
    return finish(
      glob.charAt(patternAt) === target.charAt(targetAt) && match(patternAt + 1, targetAt + 1)
    );
  };
  return match(0, 0);
}

export function isDocsPath(path: string, pattern: string): boolean {
  // 'docs/' is a dir at any depth — '**/docs/**' — and the dir name
  // itself may glob ('docs*/' hits docs-v2/)
  const glob = pattern.endsWith('/') ? `**/${pattern}**` : pattern;
  const target = glob.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return globMatches(glob, target);
}

/** True only when every changed path is docs — an empty file list or
 *  empty pattern list is unknown scope, not a docs PR. */
export function docsOnly(files: string[], patterns: string[]): boolean {
  return (
    files.length > 0 &&
    patterns.length > 0 &&
    files.every(f => patterns.some(p => isDocsPath(f, p)))
  );
}

/** Docs-only verdict for a PR — positive evidence only. Already-observed
 *  complete files may be supplied; otherwise the facade probe runs. A
 *  facade without `prFiles`, a failed fetch, or an empty diff is unknown
 *  scope and reports false: the cap may only tighten on real data. */
export async function docsOnlyPr(
  rev: ReviewFacade,
  t: PrTarget,
  opts?: { docsPaths?: string[]; files?: string[] }
): Promise<boolean> {
  try {
    const files =
      opts?.files ??
      (rev.prFilesAsync === undefined ? rev.prFiles?.(t) : await rev.prFilesAsync(t));
    return files !== undefined && docsOnly(files, opts?.docsPaths ?? DEFAULT_CONFIG.act.docsPaths);
  } catch {
    // best-effort — same rule as reviewedShas
    return false;
  }
}

/** The cap a docs-only PR runs under: docsMaxRounds when set, never
 *  above the general cap — the knob tightens, it never loosens. */
export function effectiveMaxRounds(
  maxRounds: number,
  docsOnlyPr: boolean,
  docsMaxRounds: number
): number {
  if (!docsOnlyPr || docsMaxRounds <= 0) {
    return maxRounds;
  }
  return maxRounds > 0 ? Math.min(maxRounds, docsMaxRounds) : docsMaxRounds;
}
