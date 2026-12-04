/**
 * The ship molecule's spec-side bindings (specs/BRO-21-ship.spec.md
 * slice S3) — KEY-N allocation and the spec-author stage's
 * workspace seams over `@broject/spec`. `bro spec key` and the
 * `spec-author` stage allocate through the SAME function, so a key a
 * human reserves on the CLI and one a run reserves never collide.
 *
 * Publishing the slice-0 PR is not bound here: bro owns no PR-create
 * host surface — the stage's `publish` seam is bound by the caller
 * that drives the run (the `bro ship` intent path).
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { loadConfig } from '@broject/core';
import type { SpecAuthorDeps, SpecLintFinding } from '@broject/pipeline';
import { allocateKey, lintNativeSpecs, repoRoot } from '@broject/spec';
import { writeContained } from './spec-io.ts';

/** A spec key namespace — the `BRO` of `BRO-21`. */
export const SPEC_KEY_NAMESPACE = /^[A-Z][A-Z0-9]{0,15}$/;

export class SpecKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpecKeyError';
  }
}

/** Reserve the next free KEY-N for this repo — the markdown tree and
 *  git history are scanned and the number is reserved atomically
 *  (`allocateKey`'s mkdir reservation), so concurrent callers in one
 *  checkout get distinct keys. Default namespace: `BRO`. */
export function allocateSpecKey(dir: string, namespace?: string): string {
  if (namespace !== undefined && !SPEC_KEY_NAMESPACE.test(namespace)) {
    throw new SpecKeyError(
      `invalid key namespace ${JSON.stringify(namespace)} — expected ${SPEC_KEY_NAMESPACE.source}`
    );
  }
  return allocateKey(repoRoot(dir), namespace === undefined ? {} : { keyNamespace: namespace });
}

/** Ways a spec-root-relative path escapes: the root itself, a parent
 *  hop, another drive. */
const ESCAPES: readonly ((rel: string) => boolean)[] = [
  rel => rel === '',
  rel => rel === '..' || rel.startsWith(`..${sep}`),
  isAbsolute,
];

/** A repo-relative path that must stay inside the spec root — the
 *  lexical half; {@link writeContained} proves it on disk. */
export function insideSpecRoot(root: string, specDir: string, path: string): string {
  const abs = resolve(root, path);
  const rel = relative(resolve(root, specDir), abs);
  if (isAbsolute(path) || ESCAPES.some(escapes => escapes(rel))) {
    throw new SpecKeyError(`spec path ${JSON.stringify(path)} escapes the spec root ${specDir}`);
  }
  return abs;
}

/** Characters that continue a KEY-N token on either side — a key named
 *  inside a longer token (`XBRO-8`, `BRO-80`) is not this key. */
const KEY_CHAR_BEFORE = /^[A-Z0-9-]$/;
const DIGIT = /^\d$/;

/** A spec as the lint seam names it. */
export interface SpecRef {
  path: string;
  key: string;
}

/** `key` occurs in `text` as a whole KEY-N token — a linear scan over
 *  every occurrence, no pattern built from the key. */
function namesKey(text: string, { key }: SpecRef): boolean {
  for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(at + key.length);
    if (!KEY_CHAR_BEFORE.test(before) && !DIGIT.test(after)) return true;
  }
  return false;
}

/** The findings the new spec causes — its own file, or a message
 *  naming its key (an ownership overlap names every owner). Findings
 *  that predate the draft belong to other specs. */
export function findingsFor(
  findings: readonly SpecLintFinding[],
  spec: SpecRef
): SpecLintFinding[] {
  if (spec.key === '') throw new SpecKeyError('findingsFor needs a non-empty spec key');
  return findings.filter(f => f.path === spec.path || namesKey(f.message, spec));
}

/** The spec-author stage's workspace seams over the repo at `dir`:
 *  allocation, the write under `sdd.dir`, and `bro spec lint`. */
export function specWorkspace(
  dir: string,
  namespace?: string
): Pick<SpecAuthorDeps, 'allocate' | 'write' | 'lint' | 'dir'> {
  const root = repoRoot(dir);
  const specDir = loadConfig(dir).sdd.dir;
  return {
    dir: specDir,
    allocate: () => allocateSpecKey(dir, namespace),
    write: (_call, file) => {
      const path = insideSpecRoot(root, specDir, file.path);
      writeContained({ root: resolve(root, specDir), path, text: file.text });
    },
    lint: (_call, spec) => {
      const result = lintNativeSpecs(root, { root: specDir });
      return findingsFor(result.findings, spec);
    },
  };
}
