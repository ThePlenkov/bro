import type { SpecAssessment } from '@broject/core';
import { z } from 'zod';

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
type ParsedConformanceEvidence = z.output<typeof conformanceEvidenceSchema>;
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

type DirectionalEvidence = {
  specAhead: boolean;
  codeAhead: boolean;
};

function collectEvidence(input: ConformanceEvidence): ParsedConformanceEvidence {
  return conformanceEvidenceSchema.parse(input);
}

function classifyDirection(evidence: ParsedConformanceEvidence): DirectionalEvidence {
  return {
    specAhead: evidence.specAhead === true,
    codeAhead: evidence.codeAhead === true,
  };
}

type FindingRule = {
  matches: (direction: DirectionalEvidence) => boolean;
  evaluate: (evidence: ParsedConformanceEvidence) => ConformanceFinding;
};

const findingRules: readonly FindingRule[] = [
  {
    matches: direction => direction.specAhead,
    evaluate: evidence => {
      const permitted = openLinkedBead(evidence.linkedBeads);
      return {
        direction: 'spec-ahead',
        detail: permitted
          ? 'spec-ahead is covered by an open linked change bead'
          : 'spec-ahead has no open linked change bead',
        permitted,
      };
    },
  },
  {
    matches: direction => direction.codeAhead,
    evaluate: () => ({
      direction: 'code-ahead',
      detail: 'code-ahead is always a defect',
      permitted: false,
    }),
  },
];

function collectFindings(
  evidence: ParsedConformanceEvidence,
  direction: DirectionalEvidence
): ConformanceFinding[] {
  return findingRules.filter(rule => rule.matches(direction)).map(rule => rule.evaluate(evidence));
}

function assessDirections(
  direction: DirectionalEvidence,
  findings: ConformanceFinding[]
): ConformanceResult | undefined {
  if (direction.codeAhead) {
    return {
      assessment: 'code-ahead',
      evidence: findings.map(finding => finding.detail),
      findings,
    };
  }
  if (direction.specAhead) {
    return {
      assessment: 'spec-ahead',
      evidence: findings.map(finding => finding.detail),
      findings,
    };
  }
  return undefined;
}

function assessException(evidence: ParsedConformanceEvidence): ConformanceResult | undefined {
  const exception = evidence.noBehaviorChange;
  if (exception === undefined) {
    return undefined;
  }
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

function assessIncompleteDirections(
  evidence: ParsedConformanceEvidence
): ConformanceResult | undefined {
  if (evidence.specAhead === undefined || evidence.codeAhead === undefined) {
    return {
      assessment: 'unknown',
      evidence: ['directional conformance evidence is incomplete'],
      findings: [],
    };
  }
  return undefined;
}

/** Compute conformance solely from revision-tied evidence.
 *
 * A no-behavior exception is evidence only when it has a non-empty reason
 * and an explicit semantic review. It cannot excuse code-ahead behavior.
 * Both directions are retained in findings even though the public
 * assessment remains the single product assessment enum. */
export function assessConformance(input: ConformanceEvidence): ConformanceResult {
  const evidence = collectEvidence(input);
  if (!evidence.available) {
    return {
      assessment: 'unknown',
      evidence: ['conformance evidence is unavailable'],
      findings: [],
    };
  }

  const direction = classifyDirection(evidence);
  const findings = collectFindings(evidence, direction);
  const directionalAssessment = assessDirections(direction, findings);
  if (directionalAssessment !== undefined) {
    return directionalAssessment;
  }
  const exceptionAssessment = assessException(evidence);
  if (exceptionAssessment !== undefined) {
    return exceptionAssessment;
  }
  const incompleteAssessment = assessIncompleteDirections(evidence);
  if (incompleteAssessment !== undefined) {
    return incompleteAssessment;
  }
  return { assessment: 'conformant', evidence: ['bidirectional evidence is conformant'], findings };
}
