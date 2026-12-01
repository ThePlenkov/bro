import { z } from 'zod';

export type UsageFormat = 'journal' | 'otel' | 'native';

export interface CanonicalUsageRow {
  runId: string | null;
  eventId: string | null;
  provider: string | null;
  model: string | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  toolCalls: number | null;
  actRounds: number | null;
  contextPeakTokens: number | null;
  unknownFields: string[];
  source: UsageFormat;
  raw: Record<string, unknown>;
}

const eventSchema = z.record(z.string(), z.unknown());
const paths: Record<UsageFormat, Record<string, string[]>> = {
  journal: {
    runId: ['runId', 'benchmark.runId'],
    eventId: ['eventId', 'id'],
    provider: ['provider'],
    model: ['model'],
    input: ['usage.input', 'tokens.input'],
    output: ['usage.output', 'tokens.output'],
    cacheRead: ['usage.cacheRead', 'tokens.cacheRead'],
    cacheWrite: ['usage.cacheWrite', 'tokens.cacheWrite'],
    toolCalls: ['toolCalls'],
    actRounds: ['actRounds'],
    contextPeakTokens: ['contextPeakTokens'],
  },
  otel: {
    runId: ['attributes.bro.run_id', 'attributes.runId', 'runId'],
    eventId: ['spanId', 'eventId'],
    provider: ['attributes.gen_ai.system', 'provider'],
    model: ['attributes.gen_ai.request.model', 'model'],
    input: ['attributes.gen_ai.usage.input_tokens', 'usage.input_tokens'],
    output: ['attributes.gen_ai.usage.output_tokens', 'usage.output_tokens'],
    cacheRead: ['attributes.gen_ai.usage.cache_read_input_tokens'],
    cacheWrite: ['attributes.gen_ai.usage.cache_write_input_tokens'],
    toolCalls: ['attributes.bro.tool_calls', 'toolCalls'],
    actRounds: ['attributes.bro.act_rounds', 'actRounds'],
    contextPeakTokens: ['attributes.bro.context_peak_tokens', 'contextPeakTokens'],
  },
  native: {
    runId: ['runId', 'session_id', 'sessionId'],
    eventId: ['event_id', 'eventId', 'id'],
    provider: ['provider', 'source'],
    model: ['model', 'model_name'],
    input: ['usage.input_tokens', 'usage.input', 'input_tokens'],
    output: ['usage.output_tokens', 'usage.output', 'output_tokens'],
    cacheRead: ['usage.cache_read_input_tokens', 'usage.cacheRead'],
    cacheWrite: ['usage.cache_creation_input_tokens', 'usage.cacheWrite'],
    toolCalls: ['tool_calls', 'toolCalls'],
    actRounds: ['turns', 'actRounds'],
    contextPeakTokens: ['context_peak_tokens', 'contextPeakTokens'],
  },
};

function atPath(value: Record<string, unknown>, path: string): unknown {
  if (path in value) return value[path];
  const parts = path.split('.');
  let current: unknown = value;
  for (let index = 0; index < parts.length; index += 1) {
    const key = parts[index];
    if (current !== null && typeof current === 'object') {
      const object = current as Record<string, unknown>;
      const remainder = parts.slice(index).join('.');
      if (remainder in object) return object[remainder];
      current = key in object ? object[key] : undefined;
    } else {
      return undefined;
    }
  }
  return current;
}

function numberAt(value: Record<string, unknown>, alternatives: string[]): number | null {
  for (const path of alternatives) {
    const candidate = atPath(value, path);
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return null;
}

function stringAt(value: Record<string, unknown>, alternatives: string[]): string | null {
  for (const path of alternatives) {
    const candidate = atPath(value, path);
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

function knownTopLevelKeys(format: UsageFormat): Set<string> {
  return new Set(
    Object.values(paths[format])
      .flat()
      .map(path => path.split('.')[0])
  );
}

/** Normalize one provider event without inventing unavailable measurements.
 * The original event and unrecognized top-level fields remain attached. */
export function normalizeProviderEvent(value: unknown, source: UsageFormat): CanonicalUsageRow {
  const raw = eventSchema.parse(value);
  const table = paths[source];
  const keys = knownTopLevelKeys(source);
  return {
    runId: stringAt(raw, table.runId),
    eventId: stringAt(raw, table.eventId),
    provider: stringAt(raw, table.provider),
    model: stringAt(raw, table.model),
    input: numberAt(raw, table.input),
    output: numberAt(raw, table.output),
    cacheRead: numberAt(raw, table.cacheRead),
    cacheWrite: numberAt(raw, table.cacheWrite),
    toolCalls: numberAt(raw, table.toolCalls),
    actRounds: numberAt(raw, table.actRounds),
    contextPeakTokens: numberAt(raw, table.contextPeakTokens),
    unknownFields: Object.keys(raw).filter(key => !keys.has(key)),
    source,
    raw,
  };
}

export function normalizeProviderEvents(
  events: readonly unknown[],
  source: UsageFormat
): CanonicalUsageRow[] {
  return events.map(event => normalizeProviderEvent(event, source));
}
