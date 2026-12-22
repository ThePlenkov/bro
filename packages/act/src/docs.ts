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
type GlobPosition = readonly [patternAt: number, targetAt: number];

interface GlobInput {
  glob: string;
  target: string;
}

class GlobMatcher {
  private readonly memo = new Map<string, boolean>();
  private readonly glob: string;
  private readonly target: string;

  constructor(input: GlobInput) {
    this.glob = input.glob;
    this.target = input.target;
  }

  matches(): boolean {
    return this.match([0, 0]);
  }

  private match(position: GlobPosition): boolean {
    const key = JSON.stringify(position);
    const cached = this.memo.get(key);
    if (cached !== undefined) return cached;
    const matched = this.matchUncached(position);
    this.memo.set(key, matched);
    return matched;
  }

  private matchUncached(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    if (patternAt === this.glob.length) return targetAt === this.target.length;
    if (this.glob.startsWith('**/', patternAt)) return this.matchGlobstarSlash(position);
    if (this.glob.startsWith('**', patternAt)) return this.matchGlobstar(position);
    if (this.glob.charAt(patternAt) === '*') return this.matchSingleStar(position);
    if (this.glob.charAt(patternAt) === '?') return this.matchQuestion(position);
    return this.matchLiteral(position);
  }

  private matchGlobstarSlash(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    // Zero directories, or any prefix that ends at a path boundary.
    if (this.match([patternAt + 3, targetAt])) return true;
    for (let end = targetAt + 1; end <= this.target.length; end += 1) {
      if (this.target.charAt(end - 1) === '/' && this.match([patternAt + 3, end])) return true;
    }
    return false;
  }

  private matchGlobstar(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    for (let end = targetAt; end <= this.target.length; end += 1) {
      if (this.match([patternAt + 2, end])) return true;
    }
    return false;
  }

  private matchSingleStar(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    for (let end = targetAt; ; end += 1) {
      if (this.match([patternAt + 1, end])) return true;
      if (end >= this.target.length || this.target.charAt(end) === '/') return false;
    }
  }

  private matchQuestion(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    return (
      targetAt < this.target.length &&
      this.target.charAt(targetAt) !== '/' &&
      this.match([patternAt + 1, targetAt + 1])
    );
  }

  private matchLiteral(position: GlobPosition): boolean {
    const [patternAt, targetAt] = position;
    return (
      this.glob.charAt(patternAt) === this.target.charAt(targetAt) &&
      this.match([patternAt + 1, targetAt + 1])
    );
  }
}

export function isDocsPath(path: string, pattern: string): boolean {
  // 'docs/' is a dir at any depth — '**/docs/**' — and the dir name
  // itself may glob ('docs*/' hits docs-v2/)
  const glob = pattern.endsWith('/') ? `**/${pattern}**` : pattern;
  const target = glob.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  return new GlobMatcher({ glob, target }).matches();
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
