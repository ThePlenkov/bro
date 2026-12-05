/**
 * Test kit for the pipeline suites — the fakes the judge-driven stage
 * tests (classify, route, …) drive instead of stores and judges:
 *
 *   row/choice/noul/score — the builders the decide scripts are
 *     written in (a bare TaskRow, a typed JudgeAnswer with a
 *     tunable confidence)
 *   judge — a scripted JudgeFacade that records every decide (state +
 *     asked questions) for assertions and plays the scripted answers
 *     back verbatim, flagging `lowConfidence` ids
 *   backlog — an in-memory RouteBacklog/ClassifyBacklog: label writes
 *     land on spy lists AND mutate the row, so the seam's re-read sees
 *     current labels like a real store would
 *
 * One kit keeps every stage suite asserting against the same spy
 * shape — same role as core's testkit for the wider repo.
 */
import type {
  DecideResult,
  JudgeAnswer,
  JudgeFacade,
  JudgeQuestion,
  TaskRow,
  TaskSpecFacade,
} from '@broject/core';
import { parseTaskSpecBody } from '@broject/core';
import { parse } from 'smol-toml';
import { parsePipelineFormula } from './formula.ts';
import { memoryJournal, type PipelineJournal } from './journal.ts';
import type {
  EngineAlert,
  EngineFn,
  EngineMap,
  EngineOutcome,
  EngineResult,
  RunOptions,
  StageCall,
} from './runner.ts';
import { runPipeline } from './runner.ts';
import { SPEC_FORMULA } from './spec-formula.fixture.ts';
import type { ClassifyBacklog } from './stages/classify.ts';

/** The engine-alert shape — `{alert, …}` vs EngineResult's
 *  `{verdict, …}`: disjoint on the `alert` key. */
const isAlertOutcome = (r: unknown): r is EngineAlert =>
  typeof r === 'object' && r !== null && 'alert' in r;

/** Narrow an engine outcome to a settling result — the stages these
 *  suites drive (judge/learn engines) never suspend or alert, so a
 *  'pending' or engine-alert here is a fixture bug, not a branch to
 *  assert through. */
export const settled = (r: EngineOutcome): EngineResult => {
  if (r === 'pending' || isAlertOutcome(r)) {
    throw new Error(`test stage did not settle — got ${JSON.stringify(r)}`);
  }
  return r;
};

export interface EngineSpy {
  calls: StageCall[];
  fn: EngineFn;
}

/** A scripted pipeline engine — answers each call with the next queued
 *  outcome and records every invocation for assertions. 'pending' is a
 *  valid outcome: the run parks leaving a verdict-less intent. */
export const engineSpy = (
  results: (EngineResult | Error | 'pending')[],
  calls: StageCall[] = []
): EngineSpy => ({
  calls,
  fn: async call => {
    calls.push(call);
    const next = results.shift();
    if (next === undefined) throw new Error(`scripted engine exhausted at ${call.stage.name}`);
    if (next instanceof Error) throw next;
    return next;
  },
});

/** The spec-formula happy-path engine script shared by the runner
 *  suites — one fixture owner so tests assert behavior instead of
 *  copying the same stage script between files. */
export const specEngineScript = (complexity = 'complex') => ({
  judge: engineSpy([
    { verdict: 'solo', payload: { group: 'solo', complexity, rank: 1 } },
    {
      verdict: 'spawn',
      payload: {
        class: 'interactive',
        kind: 'ts',
        orch: 'foreground',
        timing: 'now',
      },
    },
    { verdict: 'push', payload: { notes: 'looks good' } },
  ]),
  // intake re-runs on every route → spawn — a rate_limited/admit
  // refusal re-route crosses it again, so the script carries two
  intake: engineSpy([{ verdict: 'accepted' }, { verdict: 'accepted' }]),
  fleet: engineSpy([{ verdict: 'done', payload: { pr: 42 } }]),
  e2e: engineSpy([
    {
      verdict: 'verified',
      payload: {
        rows: [{ ac: 'ships', verdict: 'pass', proof: { kind: 'test-run', ref: 'run-1' } }],
      },
    },
  ]),
  accept: engineSpy([{ verdict: 'accepted', payload: { accepted_by: 'customer-1' } }]),
  'act-gate': engineSpy([{ verdict: 'landed' }]),
  learn: engineSpy([{ verdict: 'captured', payload: { lessons: 0, followups: [] } }]),
});

/** The same happy path with work crashing through its whole attempt
 *  budget — the exhaustion fixture shared by the runner suites. */
export const crashingSpecScript = () => {
  const e = specEngineScript();
  e.fleet = engineSpy(Array.from({ length: 4 }, () => ({ verdict: 'crash' as const })));
  return e;
};

/** The spec formula + harness the runner suites share. Keeping the
 *  harness here is behavioral, not cosmetic: every outage/happy-path
 *  test drives the same parsed TOML graph and admit-all default. */
export const specPipelineFormula = parsePipelineFormula(parse(SPEC_FORMULA));
export const specPipelineSha = 'deadbeef';
export const runSpecPipeline = (
  engines: EngineMap,
  opts: Partial<RunOptions> = {},
  journal: PipelineJournal = memoryJournal()
) =>
  runPipeline(specPipelineFormula, 'bro-7d5nb.2', {
    engines,
    journal,
    formulaSha: specPipelineSha,
    admit: () => true,
    ...opts,
  });

/** Spy map → EngineMap. */
export const spyEngineMap = (e: Record<string, EngineSpy>): EngineMap =>
  Object.fromEntries(Object.entries(e).map(([k, s]) => [k, s.fn])) as EngineMap;

/** A bare task row — id + title + open, extras spread over it. */
export const row = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  id,
  title: `task ${id}`,
  status: 'open',
  ...extra,
});

export const choice = (c: string, confidence = 0.9): JudgeAnswer => ({
  type: 'choice',
  choice: c,
  probabilities: {},
  confidence,
  decidedBy: 'fake',
});

export const noul = (n: number, confidence = 0.9): JudgeAnswer => ({
  type: 'noul',
  noul: n,
  confidence,
  decidedBy: 'fake',
});

export const score = (s: number, confidence = 0.9): JudgeAnswer => ({
  type: 'score',
  score: s,
  probabilities: {},
  confidence,
  decidedBy: 'fake',
});

export interface JudgeSpy {
  calls: { state: unknown; questions: Record<string, JudgeQuestion> }[];
  facade: JudgeFacade;
}

/** A scripted JudgeFacade — answers come from `answers`, every asked
 *  question id + the seen state are recorded for assertions. */
export const judge = (
  answers: Record<string, JudgeAnswer>,
  lowConfidence: string[] = []
): JudgeSpy => {
  const calls: JudgeSpy['calls'] = [];
  return {
    calls,
    facade: {
      decide: async (state, questions) => {
        calls.push({ state, questions });
        const res: DecideResult = {
          answers,
          model: 'fake-judge',
          latencyMs: 1,
          lowConfidence,
        };
        return res;
      },
    },
  };
};

export interface BacklogSpy extends ClassifyBacklog {
  added: [string, string][];
  removed: [string, string][];
  /** one ordered op log — '+' add / '-' remove — so tests can assert
   *  removals precede adds (the remove-then-add contract). */
  events: string[];
  peersAsked: number;
}

/** An in-memory backlog — label writes land on the spy lists, never
 *  on a store, and mutate the row so the seam's re-read sees current
 *  labels (mirroring a real store; stale-snapshot guards read through
 *  the same seam). `peers` fixes the candidate set a stage sees;
 *  the default mirrors prod's `taskBacklog` tiers (ready ∪ open ∪
 *  in_progress) — a closed or foreign-status row is never offered to
 *  the judge. A supplied peer is still a store row: item reads and
 *  label writes find it (tagMates reads `item()` before `addLabel`).
 *  Structurally satisfies the narrower RouteBacklog seam (item +
 *  label writes) too. */
export const backlog = (rows: TaskRow[], peers?: TaskRow[]): BacklogSpy => {
  const find = (id: string): TaskRow | undefined =>
    rows.find(r => r.id === id) ?? (peers ?? []).find(r => r.id === id);
  const spy: BacklogSpy = {
    added: [],
    removed: [],
    events: [],
    peersAsked: 0,
    item: find,
    peers: (item, opts) => {
      spy.peersAsked += 1;
      const ids = new Set(opts?.excludeIds ?? []);
      const labels = opts?.excludeLabels ?? [];
      const candidates =
        peers ??
        rows.filter(r => r.id !== item.id && (r.status === 'open' || r.status === 'in_progress'));
      return candidates.filter(
        r => !ids.has(r.id) && labels.every(l => !(r.labels ?? []).includes(l))
      );
    },
    addLabel: (id, l) => {
      spy.added.push([id, l]);
      spy.events.push(`+${id}:${l}`);
      // --add-label is set semantics — a standing label never doubles
      const r = find(id);
      if (r !== undefined && !(r.labels ?? []).includes(l)) {
        r.labels = [...(r.labels ?? []), l];
      }
    },
    removeLabel: (id, l) => {
      spy.removed.push([id, l]);
      spy.events.push(`-${id}:${l}`);
      const r = find(id);
      if (r !== undefined) r.labels = (r.labels ?? []).filter(x => x !== l);
    },
  };
  return spy;
};

/** What specStore records per annotate — the id, the heading, and the
 *  exact lines appended under it. */
export interface SpecAnnotateCall {
  id: string;
  heading: string;
  lines: string[];
}

export interface SpecStoreSpy extends TaskSpecFacade {
  /** every annotate call, in order */
  annotated: SpecAnnotateCall[];
  /** raw body text per item — tests seed spec sections through
   *  `description` on the rows and read appended artifacts back here */
  bodies: Map<string, string>;
}

/** Approximate mirror of the facade's artifact guard — the real
 *  probes live unexported in core's taskspec (`headingOf`/`fenceOf`);
 *  this covers their common shapes (≤3 leading spaces + 1–6 `#`s +
 *  space/tab/EOL, ≤3 spaces + a 3+ run of '`' or '~') so an
 *  unsanitized artifact throws here like prod does — a sanitize
 *  regression in a stage becomes a test failure, never a silent pass. */
const opensStructure = (seg: string): boolean =>
  /^ {0,3}#{1,6}(?:[ \t]|$)/.test(seg) || /^ {0,3}(?:`{3,}|~{3,})/.test(seg);

/** Every artifact segment must be inert body text — a line that
 *  opens a section or a fence is a sanitize regression the real
 *  facade refuses the same way. */
const assertInert = (lines: readonly string[]): void => {
  for (const line of lines) {
    for (const seg of line.split(/\r?\n/)) {
      if (opensStructure(seg)) {
        throw new Error(
          `specStore annotate: artifact line ${JSON.stringify(seg)} opens structure — ` +
            'artifact text never becomes a section or a fence'
        );
      }
    }
  }
};

/** The annotate contract's loud failures — heading shape, non-empty
 *  artifact, and no segment that opens structure. */
const guardAnnotate = (heading: string, lines: readonly string[]): void => {
  if (heading.trim() === '' || /[\r\n]/.test(heading)) {
    throw new Error('specStore annotate: heading must be a single non-empty line');
  }
  if (lines.length === 0) {
    throw new Error('specStore annotate: an artifact with no lines is no artifact');
  }
  assertInert(lines);
};

/** An in-memory TaskSpecFacade — `spec()` projects the stored body
 *  through the REAL parser (`parseTaskSpecBody`, the same read prod's
 *  adapter makes: a `## Acceptance` section becomes `acceptance[]`,
 *  `## Questions` stays body prose), and `annotate()` appends the
 *  `## heading` section the way prod's read-modify-write does while
 *  recording the call. Enforces the contract's loud failures an
 *  engine must hit — missing item, empty/multi-line heading, empty
 *  lines, artifact segments that open structure — but not the
 *  managed-section dup guard or the content dedup (an intake
 *  artifact never targets a managed name, and the spy records every
 *  call regardless). */
export const specStore = (rows: TaskRow[]): SpecStoreSpy => {
  const bodies = new Map(rows.map(r => [r.id, r.description ?? '']));
  const titles = new Map(rows.map(r => [r.id, r.title ?? `task ${r.id}`]));
  const spy: SpecStoreSpy = {
    annotated: [],
    bodies,
    spec: id => {
      const d = bodies.get(id);
      return d === undefined
        ? undefined
        : { id, title: titles.get(id) ?? '', ...parseTaskSpecBody(d) };
    },
    annotate: (id, heading, lines) => {
      guardAnnotate(heading, lines);
      const base = bodies.get(id);
      if (base === undefined) {
        throw new Error(`specStore annotate: item "${id}" is not in the store`);
      }
      spy.annotated.push({ id, heading, lines: [...lines] });
      const section = `## ${heading}\n${lines.join('\n')}`;
      bodies.set(id, base === '' ? section : `${base}\n\n${section}`);
    },
  };
  return spy;
};
