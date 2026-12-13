/**
 * Shared ship reads (specs/BRO-21-ship.spec.md) — the landed-commit
 * evidence observation and the PR-ref → PrTarget normalization. Used by
 * the `bro ship` fast path, `bro ship abandon` and the pipeline's bound
 * evidence engine (S7), so the wake-pass resume reads exactly what the
 * CLI reads.
 */
import {
  CommandError,
  type PrMeta,
  type PrTarget,
  type RequiredCheckSpec,
  type ReviewFacade,
} from '@broject/core';
import type {
  AbandonPrs,
  ActGatePrRef,
  EvidenceInheritance,
  EvidenceObservation,
  PrLifecycle,
  PrRef,
} from '@broject/pipeline';

/** The host surface an evidence read needs. */
export type EvidenceHost = Pick<
  ReviewFacade,
  | 'prMeta'
  | 'requiredStatusChecks'
  | 'requiredStatusCheckSpecs'
  | 'requiredCheckSnapshot'
  | 'commitChecks'
  | 'commitTree'
>;

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Normalize the stage's PR ref (number | string | record) onto the
 *  host's PrTarget — number → bound repo's PR; string → the facade's
 *  own ref parser; record → {repo, pr|number} fields. Undefined when the
 *  ref names no PR the facade can resolve. */
export function prTargetFor(
  rev: Pick<ReviewFacade, 'resolveRepo' | 'parsePrRef'>,
  ref: ActGatePrRef
): PrTarget | undefined {
  if (typeof ref === 'number') return boundTarget(rev, ref);
  if (typeof ref === 'string')
    return rev.parsePrRef(ref) ?? boundTarget(rev, Number(ref.replace(/^#/, '')));
  return recordTarget(rev, ref as Record<string, unknown>);
}

const isPrNumber = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0;

/** A bare PR number on the bound repo — undefined when it is not one. */
function boundTarget(rev: Pick<ReviewFacade, 'resolveRepo'>, n: number): PrTarget | undefined {
  return isPrNumber(n) ? { repo: rev.resolveRepo(), pr: n } : undefined;
}

/** `{repo?, pr | number}` — the record's repo, else the bound one. */
function recordTarget(
  rev: Pick<ReviewFacade, 'resolveRepo'>,
  rec: Record<string, unknown>
): PrTarget | undefined {
  const pr = [rec.pr, rec.number].find(isPrNumber);
  if (pr === undefined) return undefined;
  return { repo: typeof rec.repo === 'string' ? rec.repo : rev.resolveRepo(), pr };
}

const missingNames = (required: readonly string[], checks: readonly { name: string }[]): string[] =>
  [...new Set(required)].filter(name => !checks.some(c => c.name === name));

const presentTree = (tree: string | undefined): tree is string =>
  typeof tree === 'string' && tree !== '';

/** Read both commit trees as one opportunistic probe. A host/tree read
 *  failure only means inheritance is unavailable — the landed-commit
 *  checks already read keep their existing semantics. */
function commitTreePair(
  rev: EvidenceHost,
  repo: string,
  landedSha: string,
  headSha: string
): Pick<EvidenceInheritance, 'headTree' | 'landedTree'> | undefined {
  if (rev.commitTree === undefined) return undefined;
  try {
    const landedTree = rev.commitTree(repo, landedSha);
    if (!presentTree(landedTree)) return undefined;
    const headTree = rev.commitTree(repo, headSha);
    if (!presentTree(headTree)) return undefined;
    if (landedTree !== headTree) return undefined;
    return { landedTree, headTree };
  } catch {
    return undefined;
  }
}

/** PR-head checks may stand in for checks that never run on the landed
 *  sha only after content identity is proven by one shared git tree. */
function treeInheritance(
  rev: EvidenceHost,
  t: PrTarget,
  meta: PrMeta,
  landedSha: string,
  required: readonly string[],
  checks: readonly { name: string }[]
): EvidenceInheritance | undefined {
  if (meta.headSha === '' || meta.headSha === landedSha) return undefined;
  if (missingNames(required, checks).length === 0) return undefined;
  const trees = commitTreePair(rev, t.repo, landedSha, meta.headSha);
  if (trees === undefined || rev.commitChecks === undefined) return undefined;
  try {
    return {
      headSha: meta.headSha,
      ...trees,
      checks: rev.commitChecks(t.repo, meta.headSha),
    };
  } catch {
    return undefined;
  }
}

/** Required-check name → the app/integration the ruleset pins it to
 *  (bro-3ski8) — the scoping key inheritance matches PR-head rows on.
 *  undefined when the host cannot say or no context is pinned. The
 *  table is prototype-less: a context literally named `__proto__` is
 *  a legitimate pin key and must store like any other. */
function appPinTable(
  specs: readonly RequiredCheckSpec[] | undefined
): Record<string, string> | undefined {
  if (specs === undefined) return undefined;
  const pins: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const spec of specs) {
    if (spec.app !== undefined && spec.app !== '') pins[spec.name] = spec.app;
  }
  return Object.keys(pins).length > 0 ? pins : undefined;
}

/** The ruleset read — one snapshot when the host offers it, the two
 *  separate reads otherwise. The contexts are primary evidence input
 *  (their failure propagates, as before); the specs are supplementary
 *  — they only scope inheritance — so a failing specs read degrades
 *  itself to pin-less and never takes the direct landed evidence
 *  down with it. */
function rulesetReads(
  rev: EvidenceHost,
  t: PrTarget
): { contexts: string[]; specs?: readonly RequiredCheckSpec[] } {
  if (rev.requiredCheckSnapshot !== undefined) return rev.requiredCheckSnapshot(t);
  const contexts = rev.requiredStatusChecks?.(t) ?? [];
  let specs: readonly RequiredCheckSpec[] | undefined;
  try {
    specs = rev.requiredStatusCheckSpecs?.(t);
  } catch {
    specs = undefined;
  }
  return specs === undefined ? { contexts } : { contexts, specs };
}

/** One evidence read — host failures are unverifiable, never green. A
 *  pinned sha (the fanout-validated merge commit) wins over the host's
 *  prMeta answer: the evidence checks the exact commit the child
 *  landed, never a stale or inconsistent re-read. */
export function observeEvidence(
  rev: EvidenceHost,
  t: PrTarget,
  pinSha?: string
): { obs: EvidenceObservation; meta?: PrMeta } {
  let meta: PrMeta;
  try {
    meta = rev.prMeta(t);
  } catch (err) {
    return { obs: { required: [], error: `prMeta: ${errText(err)}` } };
  }
  const sha = pinSha ?? meta.mergeSha;
  const base: EvidenceObservation = { branch: meta.baseRef, required: [] };
  if (sha !== undefined) base.sha = sha;
  if (rev.commitChecks === undefined || sha === undefined) return { obs: base, meta };
  try {
    return { obs: landedObservation({ rev, t, meta, base, sha }), meta };
  } catch (err) {
    return { obs: { ...base, error: errText(err) }, meta };
  }
}

/** The landed commit's checks plus every opportunistic overlay the
 *  host can answer — ruleset app pins and tree-identical PR-head
 *  inheritance. Throws propagate: the caller reads them as
 *  unverifiable, never green. */
function landedObservation(read: {
  rev: EvidenceHost;
  t: PrTarget;
  meta: PrMeta;
  base: EvidenceObservation;
  sha: string;
}): EvidenceObservation {
  const { rev, t, meta, base, sha } = read;
  const rulesets = rulesetReads(rev, t);
  const checks = rev.commitChecks?.(t.repo, sha) ?? [];
  const obs: EvidenceObservation = { ...base, required: rulesets.contexts, checks };
  const pins = appPinTable(rulesets.specs);
  if (pins !== undefined) obs.requiredApps = pins;
  const inherit = treeInheritance(rev, t, meta, sha, rulesets.contexts, checks);
  if (inherit !== undefined) obs.inherit = inherit;
  return obs;
}

const LIFECYCLES: ReadonlySet<string> = new Set<PrLifecycle>(['OPEN', 'MERGED', 'CLOSED']);
const isLifecycle = (s: string): s is PrLifecycle => LIFECYCLES.has(s);

type AbandonHost = Pick<ReviewFacade, 'resolveRepo' | 'parsePrRef' | 'prMeta' | 'closePr'>;

/** `bro ship abandon`'s PR surface over the review host — a ref the
 *  host cannot resolve reads as unresolved; closing one fails loud. */
export function hostAbandonPrs(rev: AbandonHost): AbandonPrs {
  const target = (ref: PrRef): PrTarget => {
    const t = prTargetFor(rev, ref);
    if (t === undefined)
      throw new CommandError(`ship abandon: no PR target for ${JSON.stringify(ref)}`);
    return t;
  };
  return {
    state: ref => {
      const t = prTargetFor(rev, ref);
      if (t === undefined) return undefined;
      const meta = rev.prMeta(t);
      const state = meta.state.toUpperCase();
      return isLifecycle(state) ? { state, branch: meta.headRef } : undefined;
    },
    close: ref => {
      if (rev.closePr === undefined) {
        throw new CommandError(`ship abandon: the review host cannot close ${JSON.stringify(ref)}`);
      }
      rev.closePr(target(ref));
    },
  };
}
