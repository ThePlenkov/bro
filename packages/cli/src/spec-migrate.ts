import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const MappingEntry = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  product: z.string().min(1).optional(),
  format: z.string().min(1).optional(),
  ownership: z.array(z.string()).default([]),
  part: z.string().min(1).optional(),
  aliases: z.array(z.string()).default([]),
  beads: z.array(z.string()).default([]),
  sourceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const Mapping = z.object({
  version: z.literal(1),
  sourceRevision: z.string().min(1),
  entries: z.array(MappingEntry),
  targets: z.record(z.string(), z.string()).default({}),
});
export type SpecMigrationMapping = z.infer<typeof Mapping>;

type Source = { path: string; format: string; content: string; sha256: string };
type PreparedSource = {
  entry: SpecMigrationMapping['entries'][number];
  path: string;
  content: string;
};
type MigrationContext = { root: string; mapping: SpecMigrationMapping; sources: PreparedSource[] };
type GitRequest = { dir: string; args: string[] };
type PathRequest = { root: string; path: string };
type FormatRequest = { path: string };
type CandidateRequest = { content: string; path: string; index: number };
const FORMAT_DIRECTORIES = [
  { directory: 'openspec/changes/', format: 'openspec' },
  { directory: 'openspec/specs/', format: 'openspec' },
  { directory: '.specify/', format: 'speckit' },
] as const;

function git({ dir, args }: GitRequest): string {
  // Do not let a repository-controlled PATH choose the executable used for
  // migration's revision checks. The CI images and supported Unix installs
  // keep git in these system-owned directories.
  if (process.platform === 'win32') {
    return execFileSync(String.raw`C:\Program Files\Git\bin\git.exe`, ['-C', dir, ...args], {
      encoding: 'utf8',
    }).trim();
  }
  return execFileSync('/usr/bin/git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function safePath({ root, path }: PathRequest): string {
  const full = resolve(root, path);
  assert(!isAbsolute(path), `migration path must be relative: ${path}`);
  assert(
    full === root || full.startsWith(`${root}${sep}`),
    `migration path must stay inside repository: ${path}`
  );
  return full;
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isSymbolicLink()) continue;
      if (statSync(path).isDirectory()) visit(path);
      else if (name.endsWith('.md') && !isNativeProductSpec(path)) out.push(path);
    }
  };
  // These are deliberately layout rules, not format parsers. Connector
  // formats remain free to add richer readers without changing migration.
  visit(join(root, 'specs'));
  visit(join(root, 'openspec'));
  visit(join(root, '.specify'));
  return [...new Set(out)].filter(path => !path.endsWith('README.md'));
}

function isNativeProductSpec(path: string): boolean {
  const content = readFileSync(path, 'utf8');
  return (
    content.includes('template: brotocol/spec@') &&
    /^id:\s*[A-Z][A-Z0-9]{0,99}-[1-9][0-9]{0,18}\s*$/m.test(content)
  );
}

function formatOf({ path }: FormatRequest): string {
  const normalized = path.replaceAll('\\', '/');
  const directoryFormat = FORMAT_DIRECTORIES.find(({ directory }) =>
    normalized.includes(directory)
  )?.format;
  if (directoryFormat !== undefined) return directoryFormat;
  if (/(?:^|\/)\d+-[^/]+\/spec\.md$/.test(normalized)) return 'speckit';
  return 'bead-spec';
}

function candidateId({ content, path, index }: CandidateRequest): string {
  const id = /^id:\s*([A-Za-z]+-\d+)\s*$/m.exec(content)?.[1];
  if (id !== undefined) return id;
  const bead = /(?:^|[^a-z])((?:bro|[a-z][a-z0-9]*)-[a-z0-9]+)(?:$|[^a-z])/i.exec(path);
  if (bead?.[1] !== undefined) return bead[1].toUpperCase();
  return `MIGRATION-${index + 1}`;
}

export function inventorySpecMigration(dir: string): SpecMigrationMapping & { sources: Source[] } {
  const root = git({ dir, args: ['rev-parse', '--show-toplevel'] });
  const revision = git({ dir: root, args: ['rev-parse', 'HEAD'] });
  const sources = sourceFiles(root).map(path => {
    const content = readFileSync(path, 'utf8');
    return {
      path: relative(root, path),
      format: formatOf({ path: relative(root, path) }),
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  });
  return {
    version: 1,
    sourceRevision: revision,
    targets: {},
    entries: sources.map((source, index) => ({
      source: source.path,
      target: `specs/${candidateId({ content: source.content, path: source.path, index })}.md`,
      product: candidateId({ content: source.content, path: source.path, index }),
      format: source.format,
      ownership: [],
      aliases: [],
      beads: [],
      sourceSha256: source.sha256,
    })),
    sources,
  };
}

function assertClean(root: string): void {
  if (git({ dir: root, args: ['status', '--porcelain'] }) !== '') {
    throw new Error('migration requires a clean worktree; commit or stash changes before --apply');
  }
}

function validateEntry(root: string, source: PreparedSource): void {
  const target = safePath({ root, path: source.entry.target });
  const targetContent = existsSync(target) ? readFileSync(target, 'utf8') : '';
  // Requiring the complete source in the target is intentionally conservative:
  // a reviewer may reduce it later, but the migration cannot lose requirements.
  assert(
    targetContent.includes(source.content),
    `target does not preserve source content: ${source.entry.source} -> ${source.entry.target}`
  );
}

function validateCoverage(context: MigrationContext): void {
  const targets = new Map<string, number>();
  for (const source of context.sources) {
    validateEntry(context.root, source);
    targets.set(source.entry.target, (targets.get(source.entry.target) ?? 0) + 1);
  }
  for (const [target, count] of targets) {
    if (count > 1 && !existsSync(safePath({ root: context.root, path: target }))) {
      assert(false, `consolidated target must be staged before validation: ${target}`);
    }
  }
}

function preparedSources(root: string, mapping: SpecMigrationMapping): PreparedSource[] {
  return mapping.entries.map(entry => {
    const path = safePath({ root, path: entry.source });
    assert(existsSync(path), `source is missing: ${entry.source}`);
    if (lstatSync(path).isSymbolicLink() || !statSync(path).isFile())
      assert(false, `source must be a regular file: ${entry.source}`);
    const content = readFileSync(path, 'utf8');
    if (
      entry.sourceSha256 !== undefined &&
      createHash('sha256').update(content).digest('hex') !== entry.sourceSha256
    ) {
      assert(false, `source content changed since review: ${entry.source}`);
    }
    return { entry, path, content };
  });
}

function migrationContext(dir: string, mapping: SpecMigrationMapping): MigrationContext {
  const root = git({ dir, args: ['rev-parse', '--show-toplevel'] });
  if (git({ dir: root, args: ['rev-parse', 'HEAD'] }) !== mapping.sourceRevision) {
    throw new Error('source revision changed since review; create a fresh dry-run mapping');
  }
  const missing = mapping.entries.filter(
    entry => !existsSync(safePath({ root, path: entry.source }))
  );
  if (
    missing.length === mapping.entries.length &&
    mapping.entries.every(entry => existsSync(safePath({ root, path: entry.target })))
  ) {
    throw new Error('already applied');
  }
  assertClean(root);
  if (missing.length > 0)
    throw new Error(`source is missing: ${missing.map(entry => entry.source).join(', ')}`);
  return { root, mapping, sources: preparedSources(root, mapping) };
}

function writeTargets(context: MigrationContext): Map<string, string | undefined> {
  const originals = new Map<string, string | undefined>();
  const targets = new Map(Object.entries(context.mapping.targets));
  for (const source of context.sources) {
    const target = safePath({ root: context.root, path: source.entry.target });
    if (existsSync(target) && lstatSync(target).isSymbolicLink())
      assert(false, `target must not be a symbolic link: ${source.entry.target}`);
    mkdirSync(dirname(target), { recursive: true });
    const parent = realpathSync(dirname(target));
    if (parent !== context.root && !parent.startsWith(`${context.root}${sep}`))
      assert(false, `target parent must stay inside repository: ${source.entry.target}`);
    const proposed = targets.get(source.entry.target) ?? source.content;
    const current = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
    if (current !== proposed) {
      if (!originals.has(target)) originals.set(target, current);
      writeFileSync(target, proposed);
    }
  }
  return originals;
}

function removeSources(context: MigrationContext): void {
  for (const source of context.sources) {
    if (readFileSync(source.path, 'utf8') !== source.content) {
      assert(false, `source changed during apply: ${source.entry.source}`);
    }
    rmSync(source.path);
  }
}

function rollback(context: MigrationContext, originals: Map<string, string | undefined>): void {
  for (const source of context.sources) writeFileSync(source.path, source.content);
  for (const [target, original] of originals) {
    if (original === undefined) {
      if (existsSync(target)) rmSync(target);
    } else {
      writeFileSync(target, original);
    }
  }
}

export function applySpecMigration(dir: string, mappingInput: unknown): void {
  const mapping = Mapping.parse(mappingInput);
  let context: MigrationContext;
  try {
    context = migrationContext(dir, mapping);
  } catch (error) {
    if (error instanceof Error && error.message === 'already applied') {
      console.log('spec migrate: already applied; nothing to do');
      return;
    }
    throw error;
  }
  let originals = new Map<string, string | undefined>();
  try {
    originals = writeTargets(context);
    validateCoverage(context);
    removeSources(context);
  } catch (error) {
    rollback(context, originals);
    throw error;
  }
}

export function runSpecMigrate(dir: string, mappingPath: string | undefined, apply: boolean): void {
  const root = git({ dir, args: ['rev-parse', '--show-toplevel'] });
  if (!apply) {
    const report = inventorySpecMigration(root);
    console.log(
      JSON.stringify(
        { mode: 'dry-run', sourceRevision: report.sourceRevision, entries: report.entries },
        null,
        2
      )
    );
    return;
  }
  if (mappingPath === undefined) throw new Error('--apply requires --mapping <file>');
  const mapping = JSON.parse(readFileSync(join(dir, mappingPath), 'utf8')) as unknown;
  applySpecMigration(root, mapping);
  console.log('spec migrate: applied; source files removed after validation');
}
