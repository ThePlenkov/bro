import type { DecideResult, JudgeAnswer, JudgeQuestion } from '@broject/core';

type Questions = Record<string, JudgeQuestion>;
type SpawnAnswer = Exclude<JudgeAnswer, { type: 'score' }>;
type Choice = Extract<SpawnAnswer, { type: 'choice' }>;
type Top = { value: string; probability: number };
type Decoded = { result: DecideResult; dropped: boolean } | { problem: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function own(raw: object, key: string): unknown {
  return Object.hasOwn(raw, key) ? Reflect.get(raw, key) : undefined;
}

function decodeChoice(
  raw: Record<string, unknown>,
  question: Extract<JudgeQuestion, { type: 'choice' }>,
  provenance: Pick<Choice, 'confidence' | 'decidedBy'>
): Choice | undefined {
  const choice = raw['choice'];
  const probabilities = record(raw['probabilities']);
  if (typeof choice !== 'string' || !Object.hasOwn(question.criteria, choice)) return undefined;
  if (probabilities === undefined) return undefined;
  const selected = own(probabilities, choice);
  if (!probability(selected)) return undefined;
  // Only the offered, selected value is spawn evidence. Other fields from
  // the backend must not be copied verbatim into persistent storage.
  return { type: 'choice', choice, probabilities: { [choice]: selected }, ...provenance };
}

function decodeAnswer(value: unknown, question: JudgeQuestion): SpawnAnswer | undefined {
  const raw = record(value);
  if (raw === undefined || raw['type'] !== question.type) return undefined;
  const confidence = raw['confidence'];
  const decidedBy = raw['decidedBy'];
  if (!probability(confidence) || typeof decidedBy !== 'string') return undefined;
  const provenance = { confidence, decidedBy };
  if (question.type === 'choice') return decodeChoice(raw, question, provenance);
  const noul = raw['noul'];
  if (question.type !== 'noul' || !probability(noul)) return undefined;
  return { type: 'noul', noul, ...provenance };
}

function requiredProblem(answers: Partial<Record<string, JudgeAnswer>>): string | undefined {
  const capacity = topAnswer(answers['capacity'])?.value;
  if (capacity !== 'current' && capacity !== 'subagent' && capacity !== 'worker') return 'capacity';
  if (capacity !== 'current' && answers['lane'] === undefined) return 'lane';
  return undefined;
}

interface SpawnEnvelope {
  raw: Record<string, unknown>;
  inner: Record<string, unknown>;
  model: string;
}

function envelopeOf(value: unknown): SpawnEnvelope | undefined {
  const raw = record(value);
  const inner = record(raw?.['answers']);
  const model = raw?.['model'];
  if (raw === undefined) return undefined;
  if (inner === undefined) return undefined;
  if (typeof model !== 'string') return undefined;
  return { raw, inner, model };
}

function decodeAnswers(inner: Record<string, unknown>, questions: Questions) {
  const entries = Object.entries(questions).flatMap(([id, question]) => {
    const answer = decodeAnswer(own(inner, id), question);
    return answer === undefined ? [] : ([[id, answer]] as const);
  });
  return { answers: Object.fromEntries(entries), count: entries.length };
}

function latencyOf(raw: Record<string, unknown>): number {
  const latency = raw['latencyMs'];
  return typeof latency === 'number' && Number.isFinite(latency) ? latency : 0;
}

/** Strip untrusted optional answers. Missing/invalid applicable required
 * evidence is a protocol failure, independently of confidence policy. */
export function decodeSpawnResult(value: unknown, questions: Questions): Decoded {
  const envelope = envelopeOf(value);
  if (envelope === undefined) return { problem: 'result envelope' };
  const { answers, count } = decodeAnswers(envelope.inner, questions);
  const problem = requiredProblem(answers);
  if (problem !== undefined) return { problem };
  return {
    dropped: Object.keys(envelope.inner).length !== count,
    result: {
      answers,
      model: envelope.model,
      latencyMs: latencyOf(envelope.raw),
      lowConfidence: [],
    },
  };
}

export function topAnswer(answer: JudgeAnswer | undefined): Top | undefined {
  if (answer?.type === 'noul') {
    const yes = answer.noul >= 0.5;
    return { value: yes ? 'yes' : 'no', probability: yes ? answer.noul : 1 - answer.noul };
  }
  if (answer?.type !== 'choice') return undefined;
  const selected = own(answer.probabilities, answer.choice);
  return probability(selected) ? { value: answer.choice, probability: selected } : undefined;
}
