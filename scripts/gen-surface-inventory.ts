/**
 * Surface inventory generator — materialize the machine and human views of
 * bro's CLI/plugin/skill/agent-command/hook surface.
 *
 *   node scripts/gen-surface-inventory.ts           # write
 *   node scripts/gen-surface-inventory.ts --check   # freshness gate
 *
 * Inputs are committed source artifacts. contract/cli.json itself stays owned
 * by gen:contract; this generator never writes it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSurfaceInventory,
  type ContractInput,
  frontmatterDescription,
  type LockedSkillInput,
  renderSurfaceMarkdown,
  type SurfaceInput,
} from './surface-inventory-lib.ts';

/** Repo-relative path — the domain type crossing the filesystem boundary. */
type RepoRelPath = string & { readonly repoRelPath: unique symbol };
type SkillLockField = string & { readonly skillLockField: unique symbol };
type LockedSkillName = string & { readonly lockedSkillName: unique symbol };

interface RepoFile {
  path: RepoRelPath;
  content: string;
}

function repoRel(path: string): RepoRelPath {
  return path as RepoRelPath;
}

function lockField(name: string): SkillLockField {
  return name as SkillLockField;
}

function lockedSkillName(name: string): LockedSkillName {
  return name as LockedSkillName;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const JSON_OUT = repoRel('contract/surface-inventory.json');
const MD_OUT = repoRel('docs/surface-inventory.md');

/** The only filesystem boundary — every generated/input path is repo-relative
 *  and resolved inside ROOT before node:fs sees it. */
function repoPath(rel: RepoRelPath): string {
  const root = resolve(ROOT);
  const path = resolve(root, rel);
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    throw new Error(`path escapes the checkout: ${rel}`);
  }
  return path;
}

function readText(rel: RepoRelPath): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  return readFileSync(repoPath(rel), 'utf8');
}

function existsRepo(rel: RepoRelPath): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  return existsSync(repoPath(rel));
}

function listRepo(rel: RepoRelPath): string[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  return readdirSync(repoPath(rel));
}

function listRepoDirents(rel: RepoRelPath) {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  return readdirSync(repoPath(rel), { withFileTypes: true });
}

function makeRepoDir(rel: RepoRelPath): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  mkdirSync(repoPath(rel), { recursive: true });
}

function writeRepo(file: RepoFile): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- repoPath bounds rel to the checkout
  writeFileSync(repoPath(file.path), file.content);
}

function readJson(rel: RepoRelPath): unknown {
  try {
    return JSON.parse(readText(rel));
  } catch (err) {
    console.error(`${rel}: failed to read or parse — ${err instanceof Error ? err.message : err}`);
    process.exit(1);
    throw new Error('unreachable: process.exit returned');
  }
}

const MANIFESTS = [
  { host: 'agent-plugins', plugin: 'bro', path: 'plugin.json', role: 'root-agent-plugin' },
  { host: 'claude', plugin: 'bro', path: '.claude-plugin/plugin.json', role: 'host-plugin' },
  { host: 'claude', plugin: 'bro', path: '.claude-plugin/marketplace.json', role: 'marketplace' },
  { host: 'codex', plugin: 'bro', path: '.codex-plugin/plugin.json', role: 'host-plugin' },
  { host: 'codex', plugin: 'bro', path: '.agents/plugins/marketplace.json', role: 'marketplace' },
  { host: 'cursor', plugin: 'bro', path: '.cursor-plugin/marketplace.json', role: 'marketplace' },
  {
    host: 'cursor',
    plugin: 'bro',
    path: 'plugins/cursor/bro/.cursor-plugin/plugin.json',
    role: 'host-plugin',
  },
  { host: 'devin', plugin: 'bro', path: 'plugins/devin/bro/plugin.json', role: 'host-plugin' },
  { host: 'omp', plugin: 'bro', path: '.omp-plugin/marketplace.json', role: 'marketplace' },
  { host: 'omp', plugin: 'bro', path: 'plugins/omp/bro/package.json', role: 'host-package' },
] as const;

const COMMAND_FILE_DIRS = [
  { host: 'claude', plugin: 'bro', dir: 'commands' },
  { host: 'opencode', plugin: 'bro', dir: '.opencode/command' },
] as const;

const HOOK_FILES = [
  { host: 'devin', plugin: 'bro', path: 'hooks.json' },
  { host: 'devin', plugin: 'bro', path: 'plugins/devin/bro/hooks.json' },
  { host: 'claude', plugin: 'bro', path: 'plugins/claude/bro/hooks/hooks.json' },
  { host: 'codex', plugin: 'bro', path: 'plugins/codex/bro/hooks/hooks.json' },
  { host: 'cursor', plugin: 'bro', path: 'plugins/cursor/bro/hooks/hooks.json' },
] as const;

function skillDescription(path: RepoRelPath, present: boolean): string | undefined {
  if (!present) return undefined;
  return frontmatterDescription(readText(path)) ?? undefined;
}

function localSkills() {
  const rows = [];
  for (const dirent of listRepoDirents(repoRel('skills')).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (!dirent.isDirectory()) continue;
    const skillMd = repoRel(`skills/${dirent.name}/SKILL.md`);
    const hasSkillMd = existsRepo(skillMd);
    rows.push({
      name: dirent.name,
      path: `skills/${dirent.name}`,
      hasSkillMd,
      description: skillDescription(skillMd, hasSkillMd),
    });
  }
  return rows;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object') return null;
  if (value === null) return null;
  if (Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function textField(row: Record<string, unknown>, key: SkillLockField): string {
  const value = Object.getOwnPropertyDescriptor(row, key)?.value;
  return typeof value === 'string' ? value : '';
}

function lockedSkillRow(name: LockedSkillName, value: unknown): LockedSkillInput {
  const row = asRecord(value) ?? {};
  const skillPath = textField(row, lockField('skillPath'));
  return {
    name,
    source: textField(row, lockField('source')),
    sourceType: textField(row, lockField('sourceType')),
    skillPath,
    computedHash: textField(row, lockField('computedHash')),
    present: skillPath !== '' && existsRepo(repoRel(skillPath)),
  };
}

function lockedSkills(): LockedSkillInput[] {
  const skills = asRecord(asRecord(readJson(repoRel('skills-lock.json')))?.skills);
  if (skills === null) return [];
  return Object.entries(skills).map(([name, value]) =>
    lockedSkillRow(lockedSkillName(name), value)
  );
}

function commandMarkdownFiles(spec: (typeof COMMAND_FILE_DIRS)[number]) {
  if (!existsRepo(repoRel(spec.dir))) return [];
  return listRepo(repoRel(spec.dir))
    .filter(name => name.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b))
    .map(name => {
      const path = `${spec.dir}/${name}`;
      return {
        host: spec.host,
        plugin: spec.plugin,
        path,
        text: readText(repoRel(path)),
      };
    });
}

function commandFiles() {
  return COMMAND_FILE_DIRS.flatMap(commandMarkdownFiles);
}

function isOmpHookModule(name: string): boolean {
  return name.endsWith('.ts') || name.endsWith('.js');
}

function ompHookPhase(phase: 'pre' | 'post') {
  const relDir = `plugins/omp/bro/hooks/${phase}`;
  if (!existsRepo(repoRel(relDir))) return [];
  return listRepo(repoRel(relDir))
    .filter(isOmpHookModule)
    .sort((a, b) => a.localeCompare(b))
    .map(name => ({
      host: 'omp',
      plugin: 'bro',
      path: `plugins/omp/bro/hooks/${phase}/${name}`,
      event: `${phase}/${name.replace(/\.(?:ts|js)$/, '')}`,
    }));
}

function moduleHooks() {
  return (['pre', 'post'] as const).flatMap(ompHookPhase);
}

function input(): SurfaceInput {
  return {
    contract: readJson(repoRel('contract/cli.json')) as ContractInput,
    localSkills: localSkills(),
    lockedSkills: lockedSkills(),
    manifests: MANIFESTS.map(manifest => ({ ...manifest, json: readJson(repoRel(manifest.path)) })),
    commandFiles: commandFiles(),
    hookFiles: HOOK_FILES.map(file => ({ ...file, json: readJson(repoRel(file.path)) })),
    moduleHooks: moduleHooks(),
  };
}

function emit(file: RepoFile, drift: RepoRelPath[]): void {
  if (CHECK) {
    if (!existsRepo(file.path) || readText(file.path) !== file.content) drift.push(file.path);
    return;
  }
  makeRepoDir(repoRel(dirname(file.path)));
  writeRepo(file);
}

const inventory = buildSurfaceInventory(input());
const drift: RepoRelPath[] = [];
emit({ path: JSON_OUT, content: `${JSON.stringify(inventory, null, 2)}\n` }, drift);

emit({ path: MD_OUT, content: renderSurfaceMarkdown(inventory) }, drift);

if (CHECK && drift.length > 0) {
  console.error(
    `surface inventory out of date — run \`npm run gen:surface\`:\n  ${drift.join('\n  ')}`
  );
  process.exit(1);
}
