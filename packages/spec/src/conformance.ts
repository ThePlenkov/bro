import { z } from 'zod';
import type { SpecAssessment } from '@broject/core';

const beadSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1).optional(),
});

/** Evidence supplied by a diff/review provider. Omitted directions are
 * unknown; they are never treated as evidence of conformance. */
export const conformanceEvidenceSchema = z.object({
  available: z.boolean().default(true),
  specAhead: z.boolean().optional(),
  codeAhead: z.boolean().optional(),
  linkedBeads: z.array(beadSchema).default([]),
  noBehaviorChange: z
    .object({
      reason: z.string().min(1),
      reviewed: z.boolean(),
    })
    .optional(),
});

export type ConformanceEvidence = z.input<typeof conformanceEvidenceSchema>;
export type ConformanceFinding = {
  direction: 'spec-ahead' | 'code-ahead';
  detail: string;
  permitted: boolean;
};
export type ConformanceResult = {
  assessment: SpecAssessment;
  evidence: string[];
  findings: ConformanceFinding[];
};

const CLOSED_STATUSES = new Set(['closed', 'done', 'completed']);

function openLinkedBead(beads: readonly { id: string; status?: string }[]): boolean {
  return beads.some(bead => bead.status === undefined || !CLOSED_STATUSES.has(bead.status));
}

/** Compute conformance solely from revision-tied evidence.
 *
 * A no-behavior exception is evidence only when it has a non-empty reason
 * and an explicit semantic review. It cannot excuse code-ahead behavior.
 * Both directions are retained in findings even though the public
 * assessment remains the single product assessment enum. */
export function assessConformance(input: ConformanceEvidence): ConformanceResult {
  const evidence = conformanceEvidenceSchema.parse(input);
  if (!evidence.available) {
    return {
      assessment: 'unknown',
      evidence: ['conformance evidence is unavailable'],
      findings: [],
    };
  }

  const specAhead = evidence.specAhead === true;
  const codeAhead = evidence.codeAhead === true;
  const findings: ConformanceFinding[] = [];
  if (specAhead) {
    findings.push({
      direction: 'spec-ahead',
      detail: openLinkedBead(evidence.linkedBeads)
        ? 'spec-ahead is covered by an open linked change bead'
        : 'spec-ahead has no open linked change bead',
      permitted: openLinkedBead(evidence.linkedBeads),
    });
  }
  if (codeAhead) {
    findings.push({
      direction: 'code-ahead',
      detail: 'code-ahead is always a defect',
      permitted: false,
    });
  }
  if (codeAhead) {
    return {
      assessment: 'code-ahead',
      evidence: findings.map(finding => finding.detail),
      findings,
    };
  }
  if (specAhead) {
    return {
      assessment: 'spec-ahead',
      evidence: findings.map(finding => finding.detail),
      findings,
    };
  }
  if (evidence.noBehaviorChange !== undefined) {
    const exception = evidence.noBehaviorChange;
    if (exception.reviewed) {
      return {
        assessment: 'conformant',
        evidence: [`no-behavior exception: ${exception.reason}`],
        findings: [],
      };
    }
    return {
      assessment: 'unknown',
      evidence: ['no-behavior exception lacks semantic review'],
      findings: [],
    };
  }
  if (evidence.specAhead === undefined || evidence.codeAhead === undefined) {
    return {
      assessment: 'unknown',
      evidence: ['directional conformance evidence is incomplete'],
      findings: [],
    };
  }
  return { assessment: 'conformant', evidence: ['bidirectional evidence is conformant'], findings };
}
