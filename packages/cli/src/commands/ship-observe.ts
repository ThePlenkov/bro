/**
 * Shared ship reads (specs/BRO-21-ship.spec.md) — the landed-commit
 * evidence observation and the PR-ref → PrTarget normalization. Used by
 * the `bro ship` fast path, `bro ship abandon` and the pipeline's bound
 * evidence engine (S7), so the wake-pass resume reads exactly what the
 * CLI reads.
 */
import { CommandError, type PrMeta, type PrTarget, type ReviewFacade } from '@broject/core';
import type {
  AbandonPrs,
  ActGatePrRef,
  EvidenceObservation,
  PrLifecycle,
  PrRef,
} from '@broject/pipeline';

/** The host surface an evidence read needs. */
export type EvidenceHost = Pick<ReviewFacade, 'prMeta' | 'requiredStatusChecks' | 'commitChecks'>;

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
    const required = rev.requiredStatusChecks?.(t) ?? [];
    return { obs: { ...base, required, checks: rev.commitChecks(t.repo, sha) }, meta };
  } catch (err) {
    return { obs: { ...base, error: errText(err) }, meta };
  }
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
