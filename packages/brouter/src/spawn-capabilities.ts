/**
 * The capability filter — a spawn task's declared needs against each
 * candidate's declared capability matrix (design §10). Declared, never
 * inferred: a task says `needs: ["slack"]`, an agent kind says what it
 * carries, and code decides. The model never gets a vote here.
 *
 * The third bucket is the honest one: a candidate whose matrix is
 * UNDECLARED cannot prove it lacks a need, so the candidate is
 * `pending` — neither kept nor rejected. Fail-open follows from that:
 * an unknown matrix is never a rejection, and the caller keeps the
 * candidate with the pending list journaled.
 */
export interface SpawnCandidate {
  /** the display name the card and journal use — route or provider id */
  name: string;
  /** the provider entry the candidate spawns through */
  provider: string;
  /** the upstream model id, when the candidate pins one */
  model?: string;
  /** the `providers.<name>` cost weight the lane orders by */
  costWeight?: number;
  /** the candidate's declared capabilities — absent = not declared,
   *  which reads as pending, never as "carries nothing" */
  capabilities?: readonly string[];
}

export interface CapabilityReject {
  name: string;
  reason: string;
}

export interface CapabilityVerdict<C extends SpawnCandidate> {
  kept: C[];
  rejected: CapabilityReject[];
  /** candidates whose matrix cannot prove or disprove a need — kept
   *  for dispatch, listed so the journal tells the truth */
  pending: string[];
}

/** Which needs a matrix proves absent — every need NOT in a declared
 *  matrix; an undeclared matrix proves nothing. */
function missingNeeds(candidate: SpawnCandidate, needs: readonly string[]): string[] | undefined {
  if (candidate.capabilities === undefined) {
    return undefined;
  }
  const declared = new Set(candidate.capabilities);
  return needs.filter(need => !declared.has(need));
}

/** The filter — needs are matched per candidate; a tick with no needs
 *  keeps every candidate untouched (the common case). */
export function capabilityFilter<C extends SpawnCandidate>(
  candidates: readonly C[],
  needs: readonly string[]
): CapabilityVerdict<C> {
  if (needs.length === 0) {
    return { kept: [...candidates], rejected: [], pending: [] };
  }
  const kept: C[] = [];
  const rejected: CapabilityReject[] = [];
  const pending: string[] = [];
  for (const candidate of candidates) {
    const missing = missingNeeds(candidate, needs);
    if (missing === undefined) {
      kept.push(candidate);
      pending.push(candidate.name);
      continue;
    }
    if (missing.length > 0) {
      rejected.push({
        name: candidate.name,
        reason: `capability — lacks ${missing.join(', ')}`,
      });
      continue;
    }
    kept.push(candidate);
  }
  return { kept, rejected, pending };
}
