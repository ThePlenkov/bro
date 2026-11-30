import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { ioExists, ioRead, ioReadDir } from './io.ts';
import { parseNativeSpec, type NativeSpecConfig } from './native-schema.ts';
import type { SpecAssessment, SpecLifecycle, SpecResolution, SpecStatus } from '@broject/core';

export type NativeStatusBead = { id: string; status?: string; title?: string };
export type NativeStatusOptions = {
  config?: NativeSpecConfig;
  beads?: readonly NativeStatusBead[];
  beadBackend?: string;
};

type NativeRecord = {
  spec: ReturnType<typeof parseNativeSpec>;
  path: string;
  parts: string[];
};

/** Read the native product index. The filename is deliberately not used as
 * identity: a slug rename leaves the frontmatter id authoritative. */
export function nativeStatuses(root: string, options: NativeStatusOptions = {}): SpecStatus[] {
  const records = scan(resolve(root), options.config ?? {});
  const aliases = new Map<string, string>();
  registerAliases(records, aliases);
  const citations = citationIndex(
    resolve(root),
    aliases,
    records.map(record => record.spec.id)
  );
  const removed = removedIds(resolve(root), records);
  const all = [...records, ...removed];
  return all
    .map(record => makeStatus(record, options, citations))
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function resolveNativeStatus(
  root: string,
  idOrAlias: string,
  options: NativeStatusOptions = {}
): SpecResolution | undefined {
  const records = scan(resolve(root), options.config ?? {});
  const aliases = new Map<string, string>();
  registerAliases(records, aliases);
  const [requested, part] = idOrAlias.split('/', 2);
  const id = aliases.get(requested) ?? requested;
  const record = records.find(item => item.spec.id === id);
  if (record === undefined) {
    const historical = removedIds(resolve(root), records).find(item => item.spec.id === id);
    return historical === undefined ? undefined : { id, live: false };
  }
  if (part !== undefined && !record.parts.includes(part)) {
    return undefined;
  }
  return { id, path: record.path, part, live: record.spec.status !== 'removed' };
}

function registerAliases(records: readonly NativeRecord[], aliases: Map<string, string>): void {
  for (const record of records) {
    for (const alias of record.spec.aliases) {
      const owner = aliases.get(alias);
      if (owner !== undefined && owner !== record.spec.id) {
        throw new Error(`native spec: ambiguous alias ${alias}: ${owner}, ${record.spec.id}`);
      }
      aliases.set(alias, record.spec.id);
    }
  }
}

function scan(root: string, config: NativeSpecConfig): NativeRecord[] {
  const records: NativeRecord[] = [];
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    if (!ioExists(dir)) return;
    for (const entry of ioReadDir(dir)) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const index = join(path, 'spec.md');
        if (ioExists(index)) add(index, path);
        visit(path);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (/^[A-Z][A-Z0-9]{0,99}-[1-9][0-9]{0,18}-.+\.md$/.test(entry.name)) add(path, path);
      }
    }
  };
  const add = (path: string, location: string): void => {
    if (seen.has(path)) return;
    const spec = parseNativeSpec(ioRead(path), config);
    if (seen.has(spec.id)) throw new Error(`native spec: duplicate product id ${spec.id}`);
    seen.add(path);
    records.push({ spec, path: relative(root, path), parts: partsFor(location, path) });
  };
  visit(root);
  return records;
}

function partsFor(location: string, specPath: string): string[] {
  if (location === specPath) return [];
  return ioReadDir(location)
    .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'spec.md')
    .map(entry => entry.name.replace(/\.spec\.md$|\.md$/u, ''))
    .sort();
}

function citationIndex(
  root: string,
  aliases: Map<string, string>,
  ids: string[]
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const known = new Map(ids.map(id => [id, id]));
  aliases.forEach((id, alias) => known.set(alias, id));
  const visit = (dir: string): void => {
    if (!ioExists(dir)) return;
    for (const entry of ioReadDir(dir)) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const text = ioRead(path);
        for (const match of text.matchAll(
          /\b([A-Za-z][A-Za-z0-9-]{0,99}-[1-9][0-9]{0,18})(?:\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}))?\b/gu
        )) {
          const id = known.get(match[1]!);
          const ref = relative(root, path);
          if (id !== undefined && !isSelfCitation(ref, id)) {
            const refs = out.get(id) ?? [];
            if (!refs.includes(ref)) refs.push(ref);
            out.set(id, refs);
          }
        }
      }
    }
  };
  visit(root);
  return out;
}

function isSelfCitation(path: string, id: string): boolean {
  const name = path.split('/').pop() ?? path;
  return (
    name.startsWith(`${id}-`) ||
    name === `${id}.md` ||
    path.split('/').some(segment => segment === id || segment.startsWith(`${id}-`))
  );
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
      assessment: 'unknown' as SpecAssessment,
      evidence: ['conformance evidence provider is unavailable'],
    },
    readiness,
    reachability: cited.length
      ? { state: 'cited', citations: cited.sort() }
      : { state: 'none', citations: [] },
    resolution,
    capabilities: {
      conformance: { available: false, reason: 'connector does not provide conformance evidence' },
      beads: options.beads
        ? { available: true }
        : { available: false, reason: 'linked-bead backend is inaccessible' },
      reachability: { available: true },
    },
  };
}

function readinessOf(
  ids: readonly string[],
  beads: readonly NativeStatusBead[],
  backend: string | undefined
): SpecStatus['readiness'] {
  if (ids.length === 0) return { state: 'ready', beads: [] };
  if (backend === undefined && beads.length === 0) {
    return { state: 'unknown', beads: [], reason: 'linked-bead backend is inaccessible' };
  }
  const missing = ids.filter(id => !beads.some(bead => bead.id === id));
  if (missing.length > 0) {
    return {
      state: 'unknown',
      beads: [...beads],
      reason: `linked beads unavailable: ${missing.join(', ')}`,
    };
  }
  const open = beads.filter(
    bead => bead.status !== undefined && !['closed', 'done', 'completed'].includes(bead.status)
  );
  return open.length === 0
    ? { state: 'ready', beads: [...beads] }
    : { state: 'blocked', beads: [...beads], reason: 'linked change bead is still open' };
}

function removedIds(root: string, current: readonly NativeRecord[]): NativeRecord[] {
  let text = '';
  try {
    text = execFileSync(
      process.platform === 'win32' ? 'git.exe' : '/usr/bin/git',
      ['-C', root, 'log', '--all', '--format=', '--name-only'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    return [];
  }
  const currentIds = new Set(current.map(record => record.spec.id));
  const ids = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const match = line.match(/(?:^|\/)([A-Z][A-Z0-9]{0,99}-[1-9][0-9]{0,18})-/u);
    if (match !== null && !currentIds.has(match[1]!)) ids.add(match[1]!);
  }
  return [...ids].map(id => ({
    spec: {
      id,
      title: '',
      status: 'removed',
      area: '',
      owns: [],
      beads: [],
      aliases: [],
    },
    path: '',
    parts: [],
  }));
}
