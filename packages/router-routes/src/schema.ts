/**
 * The route table's schema — the TOML contract and its validator.
 *
 * The table is a plan-like artifact: a `kind` envelope, a version pin,
 * and one table of routes. The validator lists EVERY problem and throws
 * once, so the operator fixes the file in one pass — the same contract
 * the plan schemas keep.
 *
 * The path a problem names and the collector that keeps them are domain
 * objects, not bare strings: a validator that threads `at: string` and
 * `problems: string[]` through every function is a validator whose
 * signature says nothing about where it is.
 */
import { readFileSync } from 'node:fs';
import type { ChainEntry, OnWall } from '@broject/core';
import { ON_WALL } from '@broject/core';
import { parse } from 'smol-toml';
import { isRepoRelativePath } from './glob.ts';
import type { FeatureMatch, FeatureValue, Route, RouteMatch, RouteTable } from './types.ts';

/** The envelope's kind — the router's tables say what they are. */
export const ROUTE_KIND = 'route';

/** The schema version this parser speaks. */
export const ROUTE_VERSION = 1;

/** The keys a route may carry. */
const ROUTE_KEYS = new Set(['match', 'chain', 'onWall', 'prompt', 'description']);

/** The keys the envelope may carry. */
const TABLE_KEYS = new Set(['kind', 'version', 'routes']);

/** The match fields — the task's shape, as the operator spells it.
 *  `labels`/`paths` take lists of strings; `repo` takes one string;
 *  `features` takes the question→value table; the rest are scalars. */
const MATCH_KEYS = new Set(['type', 'complexity', 'priority', 'labels', 'paths', 'repo']);

/** Where a value sits in the table — the path every problem names. */
export class TablePath {
  /** the path as the operator reads it */
  readonly text: string;

  private constructor(text: string) {
    this.text = text;
  }

  /** The table's root — the path of the envelope itself. */
  static root(): TablePath {
    return new TablePath('');
  }

  /** A named child of this path — `routes`, `routes.edit`, `match.type`. */
  child(key: string): TablePath {
    return new TablePath(this.text === '' ? key : `${this.text}.${key}`);
  }

  /** An indexed child of this path — `chain[0]`. */
  index(i: number): TablePath {
    return new TablePath(`${this.text}[${i}]`);
  }

  /** The path as the operator reads it. */
  toString(): string {
    return this.text;
  }
}

/** The problems one table carries — collected, then thrown once. */
export class RouteProblems {
  /** every problem, in the order they were found */
  readonly list: string[] = [];

  /** One problem — where it sits and what is wrong with it. */
  add(at: TablePath, problem: string): void {
    this.list.push(at.text === '' ? problem : `${at.text}: ${problem}`);
  }

  /** No problems at all. */
  get empty(): boolean {
    return this.list.length === 0;
  }
}

/** Every problem the table carries — thrown once, listed once. */
export class RouteTableError extends Error {
  /** every problem, in the order they were found */
  readonly problems: string[];

  constructor(problems: string[], source: string = 'route table') {
    super(`${source}: ${problems.length} problem(s)\n` + problems.map(p => `  ${p}`).join('\n'));
    this.name = 'RouteTableError';
    this.problems = problems;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Reads + TOML-parses a route table file. The error carries the path. */
export function parseRouteDoc(file: string): Record<string, unknown> {
  let text: string;
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${file}: cannot read route table — ${msg}`);
  }
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    throw new Error(`${file}: invalid TOML — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(doc)) {
    throw new Error(`${file}: route table must be a TOML table`);
  }
  return doc;
}

/** The version — a positive integer. */
function isVersionNumber(version: unknown): version is number {
  if (typeof version !== 'number') {
    return false;
  }
  if (!Number.isInteger(version)) {
    return false;
  }
  return version >= 1;
}

/** The envelope — the kind and the version pin. */
function envelope(doc: Record<string, unknown>, problems: RouteProblems): number {
  if (doc.kind !== ROUTE_KIND) {
    problems.add(
      TablePath.root().child('kind'),
      `expected "${ROUTE_KIND}", got ${JSON.stringify(doc.kind)}`
    );
  }
  const version = doc.version;
  if (version === undefined) {
    return ROUTE_VERSION;
  }
  if (!isVersionNumber(version)) {
    problems.add(TablePath.root().child('version'), 'must be a positive integer');
    return ROUTE_VERSION;
  }
  if (version > ROUTE_VERSION) {
    problems.add(
      TablePath.root().child('version'),
      `route schema v${version} is newer than this router understands (latest v${ROUTE_VERSION})`
    );
  }
  return version;
}

/** One match field — unknown key, empty value, or the pinned text. */
function matchField(
  key: string,
  value: unknown,
  at: TablePath,
  problems: RouteProblems
): string | undefined {
  const atKey = at.child(key);
  if (!MATCH_KEYS.has(key)) {
    problems.add(atKey, 'unknown key');
    return undefined;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') {
    problems.add(atKey, 'must be a non-empty string');
    return undefined;
  }
  return text;
}

/** One feature match value — a scalar, or a non-empty list of scalars.
 *  The formula cross-check owns the typing against the declared
 *  questions; the table only guarantees the shape. */
function featureValue(raw: unknown): FeatureValue | undefined {
  if (typeof raw === 'string' || typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  return undefined;
}

/** The `match.features` table — question name → value(s) the task must
 *  carry. Keys are the formula's question ids, so they stay dynamic;
 *  every VALUE must be a scalar or a non-empty list of scalars. */
function matchFeatures(
  raw: unknown,
  at: TablePath,
  problems: RouteProblems
): Record<string, FeatureMatch> | undefined {
  const atFeatures = at.child('features');
  if (!isRecord(raw)) {
    problems.add(atFeatures, 'must be a table');
    return undefined;
  }
  const out: Record<string, FeatureMatch> = {};
  for (const [key, value] of Object.entries(raw)) {
    const atKey = atFeatures.child(key);
    const single = featureValue(value);
    if (single !== undefined) {
      Object.defineProperty(out, key, {
        value: single,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      continue;
    }
    if (!Array.isArray(value) || value.length === 0) {
      problems.add(atKey, 'must be a scalar or a non-empty list of scalars');
      continue;
    }
    const list: FeatureValue[] = [];
    let bad = false;
    for (const [i, entry] of value.entries()) {
      const scalar = featureValue(entry);
      if (scalar === undefined) {
        problems.add(atKey.index(i), 'must be a string, number, or boolean');
        bad = true;
        break;
      }
      list.push(scalar);
    }
    if (!bad) {
      Object.defineProperty(out, key, {
        value: list,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** A list-of-strings match field — `labels` and `paths`. Every entry
 *  must be a non-empty string; an empty list pins nothing, which the
 *  table treats as an error (write no key instead). */
function matchStringList(
  key: string,
  value: unknown,
  at: TablePath,
  problems: RouteProblems
): string[] | undefined {
  const atKey = at.child(key);
  if (!Array.isArray(value) || value.length === 0) {
    problems.add(atKey, 'must be a non-empty list of strings');
    return undefined;
  }
  const out: string[] = [];
  let bad = false;
  for (const [i, entry] of value.entries()) {
    const text = typeof entry === 'string' ? entry.trim() : '';
    if (text === '') {
      problems.add(atKey.index(i), 'must be a non-empty string');
      bad = true;
      break;
    }
    out.push(text);
  }
  return bad ? undefined : out;
}

/** The match — the task's shape. An absent field matches any value. */
function match(raw: unknown, at: TablePath, problems: RouteProblems): RouteMatch {
  if (raw === undefined) {
    return {};
  }
  if (!isRecord(raw)) {
    problems.add(at.child('match'), 'must be a table');
    return {};
  }
  const atMatch = at.child('match');
  const out: RouteMatch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'features') {
      const features = matchFeatures(value, atMatch, problems);
      if (features !== undefined) {
        out.features = features;
      }
      continue;
    }
    if (key === 'labels' || key === 'paths') {
      const list = matchStringList(key, value, atMatch, problems);
      if (list !== undefined) {
        // path globs must stay repo-relative — a leading '/' would be
        // normalized away by the matcher and silently match anyway
        // (bro-0ykhg.2 review); labels carry no such constraint. The
        // writes name their fields — a computed key reads as an
        // injection sink to the security scanners
        if (key === 'paths') {
          for (const [i, glob] of list.entries()) {
            if (!isRepoRelativePath(glob)) {
              problems.add(atMatch.child('paths').index(i), 'must be a repo-relative glob');
            }
          }
          out.paths = list;
        } else {
          out.labels = list;
        }
      }
      continue;
    }
    const text = matchField(key, value, atMatch, problems);
    if (text !== undefined) {
      // matchField only answers the scalar keys — 'features' took the
      // other branch — so the write lands on a string field; the
      // fields are named outright, never indexed by the raw key
      if (key === 'type') {
        out.type = text;
      } else if (key === 'complexity') {
        out.complexity = text;
      } else if (key === 'priority') {
        out.priority = text;
      } else if (key === 'repo') {
        out.repo = text;
      }
    }
  }
  return out;
}

/** The optional model of a chain entry — three cases, three answers:
 *  absent (undefined), present and valid (the model), present and bad
 *  (null). An absent model is a bare provider; a bad one drops the entry. */
function chainModel(
  raw: unknown,
  at: TablePath,
  problems: RouteProblems
): string | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    problems.add(at.child('model'), 'must be a non-empty string');
    return null;
  }
  const model = raw.trim();
  if (model === '') {
    problems.add(at.child('model'), 'must be a non-empty string');
    return null;
  }
  return model;
}

/** A bare provider entry — the chain names a provider and no model. */
function bareProvider(raw: string, at: TablePath, problems: RouteProblems): ChainEntry | undefined {
  const provider = raw.trim();
  if (provider === '') {
    problems.add(at, 'must name a provider');
    return undefined;
  }
  return { provider };
}

/** A chain entry that carries a model — the provider, and the model when
 *  the route pinned one. */
function tableEntry(
  raw: Record<string, unknown>,
  at: TablePath,
  problems: RouteProblems
): ChainEntry | undefined {
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  if (provider === '') {
    problems.add(at.child('provider'), 'must be a non-empty string');
    return undefined;
  }
  const model = chainModel(raw.model, at, problems);
  if (model === null) {
    // the model was there and was bad: the entry is dropped, never
    // degraded into a bare provider — that would change the route
    return undefined;
  }
  return model === undefined ? { provider } : { provider, model };
}

/** One chain entry — a bare provider, or a table with the model. */
function chainEntry(raw: unknown, at: TablePath, problems: RouteProblems): ChainEntry | undefined {
  if (typeof raw === 'string') {
    return bareProvider(raw, at, problems);
  }
  if (!isRecord(raw)) {
    problems.add(at, 'must be a provider name or a table');
    return undefined;
  }
  return tableEntry(raw, at, problems);
}

/** The chain — the models a request on this route lands on, in order. */
function chain(raw: unknown, at: TablePath, problems: RouteProblems): ChainEntry[] {
  if (!Array.isArray(raw)) {
    problems.add(at.child('chain'), 'must be an array');
    return [];
  }
  if (raw.length === 0) {
    problems.add(at.child('chain'), 'must name at least one provider');
    return [];
  }
  const out: ChainEntry[] = [];
  raw.forEach((entry, i) => {
    const parsed = chainEntry(entry, at.child('chain').index(i), problems);
    if (parsed !== undefined) {
      out.push(parsed);
    }
  });
  return out;
}

/** The wall policy — the fleet's vocabulary, the same two words. */
function onWall(raw: unknown, at: TablePath, problems: RouteProblems): OnWall | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = (ON_WALL as readonly unknown[]).includes(raw) ? (raw as OnWall) : undefined;
  if (value === undefined) {
    problems.add(at.child('onWall'), `must be one of ${ON_WALL.join('|')}`);
  }
  return value;
}

/** The prose file a route points at — a path, or nothing. */
function routePrompt(
  raw: Record<string, unknown>,
  at: TablePath,
  problems: RouteProblems
): string | undefined {
  if (raw.prompt === undefined) {
    return undefined;
  }
  if (typeof raw.prompt !== 'string') {
    problems.add(at.child('prompt'), 'must be a path');
    return undefined;
  }
  return raw.prompt;
}

/** The one-liner the decision model sees as the criterion. */
function routeDescription(
  raw: Record<string, unknown>,
  at: TablePath,
  problems: RouteProblems
): string | undefined {
  if (raw.description === undefined) {
    return undefined;
  }
  if (typeof raw.description !== 'string') {
    problems.add(at.child('description'), 'must be a string');
    return undefined;
  }
  return raw.description;
}

/** One route — its match, its chain, and the prose beside it. */
function route(
  name: string,
  raw: unknown,
  at: TablePath,
  problems: RouteProblems
): Route | undefined {
  if (!isRecord(raw)) {
    problems.add(at, 'must be a table');
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!ROUTE_KEYS.has(key)) {
      problems.add(at.child(key), 'unknown key');
    }
  }
  const out: Route = {
    name,
    match: match(raw.match, at, problems),
    chain: chain(raw.chain, at, problems),
  };
  const wall = onWall(raw.onWall, at, problems);
  if (wall !== undefined) {
    out.onWall = wall;
  }
  const prompt = routePrompt(raw, at, problems);
  if (prompt !== undefined) {
    out.prompt = prompt;
  }
  const description = routeDescription(raw, at, problems);
  if (description !== undefined) {
    out.description = description;
  }
  return out;
}

/** The routes — the table's body. */
function routes(raw: unknown, at: TablePath, problems: RouteProblems): Route[] {
  if (!isRecord(raw)) {
    problems.add(at.child('routes'), 'must be a table');
    return [];
  }
  const atRoutes = at.child('routes');
  const out: Route[] = [];
  for (const [name, value] of Object.entries(raw)) {
    const parsed = route(name, value, atRoutes.child(name), problems);
    if (parsed !== undefined) {
      out.push(parsed);
    }
  }
  return out;
}

/** Validates a parsed table — every problem, one throw. */
export function routeTable(doc: Record<string, unknown>, source?: string): RouteTable {
  const problems = new RouteProblems();
  for (const key of Object.keys(doc)) {
    if (!TABLE_KEYS.has(key)) {
      problems.add(TablePath.root().child(key), 'unknown top-level key');
    }
  }
  const version = envelope(doc, problems);
  const parsed = routes(doc.routes, TablePath.root(), problems);
  if (!problems.empty) {
    throw new RouteTableError(problems.list, source);
  }
  return { kind: ROUTE_KIND, version, routes: parsed };
}

/** Reads + validates a route table file. */
export function readRouteTable(file: string): RouteTable {
  return routeTable(parseRouteDoc(file), file);
}
