import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import type { SpecAssessment, SpecLifecycle, SpecResolution, SpecStatus } from '@broject/core';
import { ioExists, ioRead, ioReadDir } from './io.ts';
import { type NativeSpecConfig, parseNativeSpec } from './native-schema.ts';
import { assessConformance, type ConformanceEvidence } from './conformance.ts';

export type NativeStatusBead = { id: string; status?: string; title?: string };
export type NativeStatusOptions = {
  config?: NativeSpecConfig;
  beads?: readonly NativeStatusBead[];
  beadBackend?: string;
  conformance?: ConformanceEvidence;
};

type NativeRecord = {
  spec: ReturnType<typeof parseNativeSpec>;
  path: string;
  parts: string[];
};

type CitationIndexOptions = {
  root: string;
  aliases: Map<string, string>;
  ids: readonly string[];
  records: readonly NativeRecord[];
  specRoot: string;
};

type CitationContext = {
  out: Map<string, string[]>;
  known: ReadonlyMap<string, string>;
  root: string;
  records: readonly NativeRecord[];
  specRoot: string;
};

type StatusTarget = { requested: string; part?: string };
type MarkdownDocument = { path: string; text: string };
type HistoricalFileInput = { root: string; commit: string; path: string };
type TextValue = { value: string };
type PathPair = { location: string; specPath: string };
type ResolutionInput = { id: string; part?: string };

const STATUS_TEXT = {
  conformanceUnavailable: 'conformance evidence provider is unavailable',
  beadsUnavailable: 'linked-bead backend is inaccessible',
  missingBeads: 'linked beads unavailable',
  openBead: 'linked change bead is still open',
} as const;
const CLOSED_BEAD_STATUSES = new Set(['closed', 'done', 'completed']);
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules']);

/** Read the native product index. The filename is deliberately not used as
 * identity: a slug rename leaves the frontmatter id authoritative. */
export function nativeStatuses(root: string, options: NativeStatusOptions = {}): SpecStatus[] {
  const repoRoot = resolve(root);
  const records = scan(repoRoot, options.config ?? {});
  const aliases = new Map<string, string>();
  registerAliases(records, aliases);
  const removed = removedIds(repoRoot, records);
  registerHistoricalAliases(removed, aliases);
  const citations = citationIndex({
    root: options.config?.root ? resolve(options.config.root) : repoRoot,
    aliases,
    ids: [...records, ...removed].map(record => record.spec.id),
    records,
    specRoot: repoRoot,
  });
  const all = [...records, ...removed];
  const statuses = all.map(record => makeStatus(record, options, citations));
  return statuses.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function resolveNativeStatus(
  root: string,
  idOrAlias: string,
  options: NativeStatusOptions = {}
): SpecResolution | undefined {
  const repoRoot = resolve(root);
  const records = scan(repoRoot, options.config ?? {});
  const aliases = new Map<string, string>();
  registerAliases(records, aliases);
  const removed = removedIds(repoRoot, records);
  registerHistoricalAliases(removed, aliases);
  const target = parseStatusTarget({ value: idOrAlias });
  if (target === undefined) return undefined;
  const id = aliases.get(target.requested) ?? target.requested;
  const record = records.find(item => item.spec.id === id);
  return record === undefined
    ? historicalResolution(removed, { id, part: target.part })
    : liveResolution(record, { id, part: target.part });
}

function parseStatusTarget({ value }: TextValue): StatusTarget | undefined {
  const [requested, part, extra] = value.split('/');
  return extra === undefined ? { requested, part } : undefined;
}

function historicalResolution(
  records: readonly NativeRecord[],
  input: ResolutionInput
): SpecResolution | undefined {
  const record = records.find(item => item.spec.id === input.id);
  return record === undefined || (input.part !== undefined && !record.parts.includes(input.part))
    ? undefined
    : { id: input.id, live: false };
}

function liveResolution(record: NativeRecord, input: ResolutionInput): SpecResolution | undefined {
  if (input.part !== undefined && !record.parts.includes(input.part)) return undefined;
  return {
    id: input.id,
    path: record.path,
    part: input.part,
    live: record.spec.status !== 'removed',
  };
}

function registerAliases(records: readonly NativeRecord[], aliases: Map<string, string>): void {
  for (const record of records) {
    for (const alias of record.spec.aliases) {
      const owner = aliases.get(alias);
      if (owner !== undefined && owner !== record.spec.id) {
        throw new Error(`native spec: ambiguous alias ${alias}: ${owner}, ${record.spec.id}`);
      }
      if (alias === record.spec.id) {
        throw new Error(`native spec: alias shadows canonical id ${alias}`);
      }
      aliases.set(alias, record.spec.id);
    }
  }
}

function scan(root: string, config: NativeSpecConfig): NativeRecord[] {
  const records: NativeRecord[] = [];
  const visit = (dir: string): void => {
    if (!ioExists(dir)) return;
    for (const entry of ioReadDir(dir)) {
      visitEntry(dir, entry, add, visit);
    }
  };
  const add = (path: string, location: string): void => {
    const content = ioRead(path);
    // Legacy markdown files can share a configured tree with native specs.
    // They are not candidates unless they carry native frontmatter.
    if (!content.startsWith('---')) return;
    const spec = parseNativeSpec(content, config);
    if (records.some(record => record.spec.id === spec.id)) {
      throw new Error(`native spec: duplicate product id ${spec.id}`);
    }
    records.push({
      spec,
      path: relative(root, path),
      parts: partsFor({ location, specPath: path }),
    });
  };
  visit(root);
  return records;
}

function visitEntry(
  dir: string,
  entry: ReturnType<typeof ioReadDir>[number],
  add: (path: string, location: string) => void,
  visit: (dir: string) => void
): void {
  if (IGNORED_DIRECTORY_NAMES.has(entry.name)) return;
  const path = join(dir, entry.name);
  if (entry.isDirectory()) {
    visitDirectory(path, add, visit);
    return;
  }
  if (!entry.isFile()) return;
  addNativeFile(path, entry.name, add);
}

function visitDirectory(
  path: string,
  add: (path: string, location: string) => void,
  visit: (dir: string) => void
): void {
  const index = join(path, 'spec.md');
  if (ioExists(index)) add(index, path);
  visit(path);
}

function addNativeFile(
  path: string,
  name: string,
  add: (path: string, location: string) => void
): void {
  if (isNativeFilename({ value: name })) add(path, path);
}

function isNativeFilename({ value }: TextValue): boolean {
  return /^[A-Z][A-Z\d]{0,99}-[1-9]\d{0,18}(?:-[A-Za-z\d._-]{0,100}){0,1}\.md$/u.test(value);
}

function partsFor({ location, specPath }: PathPair): string[] {
  if (location === specPath) return [];
  return ioReadDir(location)
    .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'spec.md')
    .map(entry =>
      entry.name.endsWith('.spec.md')
        ? entry.name.slice(0, -'.spec.md'.length)
        : entry.name.slice(0, -'.md'.length)
    )
    .sort((a, b) => a.localeCompare(b));
}

function citationIndex(options: CitationIndexOptions): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const known = new Map(options.ids.map(id => [id, id]));
  for (const [alias, id] of options.aliases) {
    known.set(alias, id);
  }
  const context: CitationContext = { ...options, out, known };
  visitMarkdown(options.root, document => {
    addCitations(context, document);
  });
  return out;
}

function visitMarkdown(root: string, callback: (document: MarkdownDocument) => void): void {
  if (!ioExists(root)) return;
  for (const entry of ioReadDir(root)) {
    if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) visitMarkdown(path, callback);
    else if (entry.isFile() && entry.name.endsWith('.md')) callback({ path, text: ioRead(path) });
  }
}

function addCitations(context: CitationContext, document: MarkdownDocument): void {
  const ref = relative(context.root, document.path);
  for (const match of document.text.matchAll(
    /\b([A-Za-z][A-Za-z\d-]{0,99}(?:-[1-9]\d{0,18}){0,1})(?:\/([A-Za-z\d][A-Za-z\d._-]{0,99})){0,1}\b/gu
  )) {
    const candidate = match[1];
    const id = context.known.get(candidate);
    if (id === undefined || isSelfCitation(context, document.path, id)) continue;
    const refs = context.out.get(id) ?? [];
    if (!refs.includes(ref)) refs.push(ref);
    context.out.set(id, refs);
  }
}

function isSelfCitation(context: CitationContext, path: string, id: string): boolean {
  const record = context.records.find(item => item.spec.id === id);
  if (record === undefined) return false;
  if (record.path === '') return false;
  const specPath = resolve(join(context.specRoot, record.path));
  return (
    resolve(path) === specPath ||
    resolve(path).startsWith(`${resolve(dirname({ value: specPath }))}${pathSep()}`)
  );
}

function dirname({ value }: TextValue): string {
  const index = value.lastIndexOf('/');
  return index < 0 ? '.' : value.slice(0, index);
}

function pathSep(): string {
  return process.platform === 'win32' ? '\\' : '/';
}

function makeStatus(
  record: NativeRecord,
  options: NativeStatusOptions,
  citations: Map<string, string[]>
): SpecStatus {
  const beads = options.beads?.filter(bead => record.spec.beads.includes(bead.id)) ?? [];
  const beadIds = record.spec.beads;
  const readiness = readinessOf(beadIds, beads, options.beadBackend);
  const cited = citations.get(record.spec.id) ?? [];
  const resolution: SpecResolution = {
    id: record.spec.id,
    path: record.path,
    live: record.spec.status !== 'removed',
  };
  return {
    id: record.spec.id,
    title: record.spec.title,
    lifecycle: record.spec.status as SpecLifecycle,
    conformance: {
      ...conformanceOf(options.conformance),
    },
    readiness,
    reachability: cited.length
      ? { state: 'cited', citations: cited.slice().sort((a, b) => a.localeCompare(b)) }
      : { state: 'none', citations: [] },
    resolution,
    capabilities: {
      conformance:
        options.conformance === undefined
          ? { available: false, reason: 'connector does not provide conformance evidence' }
          : { available: true },
      beads: options.beads
        ? { available: true }
        : { available: false, reason: STATUS_TEXT.beadsUnavailable },
      reachability: { available: true },
    },
  };
}

function conformanceOf(input: ConformanceEvidence | undefined): SpecStatus['conformance'] {
  if (input === undefined) {
    return {
      assessment: 'unknown' as SpecAssessment,
      evidence: [STATUS_TEXT.conformanceUnavailable],
    };
  }
  return assessConformance(input);
}

function readinessOf(
  ids: readonly string[],
  beads: readonly NativeStatusBead[],
  backend: string | undefined
): SpecStatus['readiness'] {
  if (ids.length === 0) return { state: 'ready', beads: [] };
  if (backend === undefined && beads.length === 0) {
    return { state: 'unknown', beads: [], reason: STATUS_TEXT.beadsUnavailable };
  }
  const missing = missingBeads(ids, beads);
  if (missing.length > 0) {
    return {
      state: 'unknown',
      beads: [...beads],
      reason: `${STATUS_TEXT.missingBeads}: ${missing.join(', ')}`,
    };
  }
  const open = beads.filter(bead => bead.status === undefined || !isClosed({ value: bead.status }));
  return open.length === 0
    ? { state: 'ready', beads: [...beads] }
    : { state: 'blocked', beads: [...beads], reason: STATUS_TEXT.openBead };
}

function missingBeads(ids: readonly string[], beads: readonly NativeStatusBead[]): string[] {
  return ids.filter(id => !beads.some(bead => bead.id === id));
}

function isClosed({ value }: TextValue): boolean {
  return CLOSED_BEAD_STATUSES.has(value);
}

function registerHistoricalAliases(
  records: readonly NativeRecord[],
  aliases: Map<string, string>
): void {
  for (const record of records) {
    for (const alias of record.spec.aliases) {
      if (!aliases.has(alias)) aliases.set(alias, record.spec.id);
    }
  }
}

function removedIds(root: string, current: readonly NativeRecord[]): NativeRecord[] {
  let text = '';
  try {
    text = execFileSync(
      process.platform === 'win32' ? 'git.exe' : '/usr/bin/git',
      ['-C', root, 'log', '--all', '--diff-filter=D', '--format=%H', '--name-only'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 2_000_000 }
    );
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return [];
  }
  return historicalRecords(root, text, new Set(current.map(record => record.spec.id)));
}

function historicalRecords(
  root: string,
  text: string,
  currentIds: ReadonlySet<string>
): NativeRecord[] {
  const records = new Map<string, NativeRecord>();
  let commit = '';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (/^[0-9a-f]{40}$/u.test(line)) {
      commit = line;
      continue;
    }
    const record = historicalLine({ root, commit, path: line }, currentIds);
    if (record !== undefined) {
      records.set(record.spec.id, record);
    }
  }
  return [...records.values()];
}

function historicalLine(
  input: HistoricalFileInput,
  currentIds: ReadonlySet<string>
): NativeRecord | undefined {
  if (input.commit === '' || !input.path.endsWith('.md')) return undefined;
  const record = historicalRecord(input);
  return record !== undefined && !currentIds.has(record.spec.id) ? record : undefined;
}

function historicalRecord(input: HistoricalFileInput): NativeRecord | undefined {
  const content = historicalFile(input);
  if (content === undefined) return undefined;
  try {
    return { spec: parseNativeSpec(content), path: '', parts: [] };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
}

function historicalFile({ root, commit, path }: HistoricalFileInput): string | undefined {
  try {
    return execFileSync(
      process.platform === 'win32' ? 'git.exe' : '/usr/bin/git',
      ['-C', root, 'show', `${commit}^:${path}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500, maxBuffer: 100_000 }
    );
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
}
