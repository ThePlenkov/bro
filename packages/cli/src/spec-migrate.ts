import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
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

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else if (name.endsWith('.md')) out.push(path);
    }
  };
  // These are deliberately layout rules, not format parsers. Connector
  // formats remain free to add richer readers without changing migration.
  visit(join(root, 'specs'));
  visit(join(root, 'openspec'));
  visit(join(root, '.specify'));
  return [...new Set(out)].filter(path => !path.endsWith('README.md'));
}

function formatOf(path: string): string {
  if (path.includes(`${join('openspec', 'changes')}${join('', '/')}`)) return 'openspec';
  if (path.includes(`${join('openspec', 'specs')}${join('', '/')}`)) return 'openspec';
  if (path.includes(`${join('.specify')}${join('', '/')}`)) return 'speckit';
  if (/[/\\]\d+-[^/\\]+[/\\]spec\.md$/.test(path)) return 'speckit';
  return 'bead-spec';
}

function candidateId(content: string, path: string, index: number): string {
  const id = /^id:\s*([A-Za-z]+-\d+)\s*$/m.exec(content)?.[1];
  if (id !== undefined) return id;
  const bead = /(?:^|[^a-z])((?:bro|[a-z][a-z0-9]*)-[a-z0-9]+)(?:$|[^a-z])/i.exec(path);
  if (bead?.[1] !== undefined) return bead[1].toUpperCase();
  return `MIGRATION-${index + 1}`;
}

export function inventorySpecMigration(dir: string): SpecMigrationMapping & { sources: Source[] } {
  const root = git(dir, ['rev-parse', '--show-toplevel']);
  const revision = git(root, ['rev-parse', 'HEAD']);
  const sources = sourceFiles(root).map(path => {
    const content = readFileSync(path, 'utf8');
    return {
      path: relative(root, path),
      format: formatOf(relative(root, path)),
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
      target: `specs/${candidateId(source.content, source.path, index)}.md`,
      product: candidateId(source.content, source.path, index),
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
  if (git(root, ['status', '--porcelain']) !== '') {
    throw new Error('migration requires a clean worktree; commit or stash changes before --apply');
  }
}

function validateCoverage(root: string, mapping: SpecMigrationMapping): void {
  const grouped = new Map<string, string[]>();
  for (const entry of mapping.entries) {
    const source = join(root, entry.source);
    const target = join(root, entry.target);
    if (!existsSync(source)) throw new Error(`source is missing: ${entry.source}`);
    const content = readFileSync(source, 'utf8');
    const targetContent = existsSync(target) ? readFileSync(target, 'utf8') : '';
    // Requiring the complete source in the target is intentionally conservative:
    // a reviewer may reduce it later, but the migration cannot lose requirements.
    if (!targetContent.includes(content)) {
      throw new Error(
        `target does not preserve source content: ${entry.source} -> ${entry.target}`
      );
    }
    grouped.set(entry.target, [...(grouped.get(entry.target) ?? []), entry.source]);
  }
  for (const [target, sources] of grouped) {
    if (sources.length > 1 && !existsSync(join(root, target))) {
      throw new Error(`consolidated target must be staged before validation: ${target}`);
    }
  }
}

export function applySpecMigration(dir: string, mappingInput: unknown): void {
  const mapping = Mapping.parse(mappingInput);
  const root = git(dir, ['rev-parse', '--show-toplevel']);
  if (git(root, ['rev-parse', 'HEAD']) !== mapping.sourceRevision) {
    throw new Error('source revision changed since review; create a fresh dry-run mapping');
  }
  const missing = mapping.entries.filter(entry => !existsSync(join(root, entry.source)));
  if (
    missing.length === mapping.entries.length &&
    mapping.entries.every(entry => existsSync(join(root, entry.target)))
  ) {
    console.log('spec migrate: already applied; nothing to do');
    return;
  }
  assertClean(root);
  if (missing.length > 0)
    throw new Error(`source is missing: ${missing.map(entry => entry.source).join(', ')}`);
  const sources = mapping.entries.map(entry => ({
    entry,
    path: join(root, entry.source),
    content: readFileSync(join(root, entry.source), 'utf8'),
  }));
  for (const source of sources) {
    if (
      source.entry.sourceSha256 !== undefined &&
      createHash('sha256').update(source.content).digest('hex') !== source.entry.sourceSha256
    ) {
      throw new Error(`source content changed since review: ${source.entry.source}`);
    }
  }
  const backup = new Map<string, string>();
  try {
    for (const { entry, content } of sources) {
      const target = join(root, entry.target);
      mkdirSync(dirname(target), { recursive: true });
      const proposed = mapping.targets[entry.target] ?? content;
      if (!existsSync(target)) writeFileSync(target, proposed);
      else if (!readFileSync(target, 'utf8').includes(content))
        throw new Error(`target conflict: ${entry.target}`);
    }
    validateCoverage(root, mapping);
    for (const { entry, content } of sources) {
      const current = readFileSync(join(root, entry.source), 'utf8');
      if (current !== content) throw new Error(`source changed during apply: ${entry.source}`);
      backup.set(entry.source, content);
      rmSync(join(root, entry.source));
    }
  } catch (error) {
    for (const [path, content] of backup) writeFileSync(join(root, path), content);
    for (const entry of mapping.entries) {
      const target = join(root, entry.target);
      let tracked = true;
      try {
        git(root, ['ls-files', '--error-unmatch', entry.target]);
      } catch {
        tracked = false;
      }
      if (existsSync(target) && !tracked) {
        // Only remove files created by this transaction; pre-existing targets
        // are never rolled back.
        if (!git(root, ['ls-files', '--error-unmatch', entry.target]).trim()) rmSync(target);
      }
    }
    throw error;
  }
}

export function runSpecMigrate(dir: string, mappingPath: string | undefined, apply: boolean): void {
  const root = git(dir, ['rev-parse', '--show-toplevel']);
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
