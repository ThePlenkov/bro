import { exitFailure, runtimeFailure, usageFailure } from './command-failure.ts';
/**
 * `bro setup` — wire bro into the current repo.
 *
 *   bro setup [--beads] [--skills] [--pack [NAME]] [--personality NAME]
 *
 * Detects gh + bd, writes bro.config.local.json (never clobbers existing
 * keys — setup's stores/personality keys are operator config and land in
 * the gitignored local layer, spec: specs/bro-9vmx.md),
 * optionally runs `bd init --stealth`, and drops thin skill wrappers into
 * .agents/skills/. `--pack` installs the capability pack (skills/ +
 * formulas/ trees) from an npm package — the repo's own node_modules
 * first, then the CLI's — instead of the embedded snapshot.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BroConfig,
  CONFIG_SCHEMA_URL,
  checkSkillLock,
  decodeConfigText,
  hasHelpFlag,
  initBeadsStealth,
  type LockedSkill,
  PERSONALITIES,
  printUsage,
  probeBdCompat,
  readSkillLock,
  type SkillDrift,
  withFileLock,
} from '@broject/core';
import { type Node as JsonNode, applyEdits, modify, parseTree } from 'jsonc-parser';
import { materializeDevinSubagents } from '@broject/devin';
import { loadBroConfig } from '../plugins.ts';
import { FORMULA_FILES, SKILL_FILES } from '../skills-data.ts';
import {
  cliVersion,
  installCommitHook,
  installPostMergeHook,
  installRefGuardHook,
} from './githooks.ts';
import { parseFacadeLockArg, runFacadeLockResolution } from './setup-facade-lock.ts';

/** Probe commands get a wall-clock bound — a hung `bd --version` or
 *  stalled `gh auth status` must not freeze setup before a single file
 *  is written. Matches the bd compat probe's 10s bound. */
const PROBE_TIMEOUT_MS = 10_000;

function hasBin(name: string): boolean {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore', timeout: PROBE_TIMEOUT_MS }); // NOSONAR — user-installed CLI; PATH lookup is the contract
    return true;
  } catch {
    return false;
  }
}

function ghAuthed(): boolean {
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore', timeout: PROBE_TIMEOUT_MS }); // NOSONAR — PATH lookup is the contract
    return true;
  } catch {
    return false;
  }
}

/** The GitHub Issues fallback is only viable when the checkout's repo
 *  resolves AND its Issues feature is enabled — a repo with issues
 *  switched off can't serve tasks no matter how healthy `gh auth` is.
 *  `gh repo view` answers both (it fails outside a resolvable clone);
 *  any failure or a missing flag means "not viable". */
function githubTasksUsable(): boolean {
  try {
    const out = execFileSync(
      'gh', // NOSONAR — PATH lookup is the contract (same as ghAuthed)
      ['repo', 'view', '--json', 'hasIssuesEnabled', '--jq', '.hasIssuesEnabled'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS }
    ).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function readExistingConfig(path: string): Partial<BroConfig> | null {
  if (!existsSync(path)) {
    return {};
  }
  let parsed: unknown;
  try {
    // the local layer is hand-edited config — JSONC, like every loader
    // reads it (bro-2dc review wave); strict JSON was a setup-only
    // refusal of files every other surface accepts
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- setup reads the repo's own config path by design; never request input
    parsed = decodeConfigText(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`error: ${basename(path)} is not valid JSONC — ${(err as Error).message}`);
    runtimeFailure();
  }
  // Valid JSON can still be an invalid config — a non-object or a mistyped
  // `stores` would silently normalize to defaults and get overwritten by
  // setup. Fail before anything mutates.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.error(`error: ${basename(path)} must be a JSON object`);
    runtimeFailure();
  }
  if ('stores' in parsed && !Array.isArray(parsed.stores)) {
    console.error(`error: ${basename(path)} "stores" must be an array, e.g. ["jsonl", "beads"]`);
    runtimeFailure();
  }
  return parsed as Partial<BroConfig>;
}

/** The JSONC-aware local-config write (bro-2dc review wave): edits land
 *  per key on the raw text so the user's comments and formatting
 *  survive. Only CHANGED keys get edits — an unchanged subtree is never
 *  re-serialized, so comments inside it survive too (kody on #1824:
 *  rewriting an unchanged nested value strips its comments). Applied
 *  sequentially — one applyEdits per key — so two insertions never
 *  compute against the same span (overlapping edits are a hard error
 *  in applyEdits). */
function writeChangedKeys(
  path: string,
  existing: Partial<BroConfig>,
  out: Record<string, unknown>
): boolean {
  const before = existing as Record<string, unknown>;
  const changedKeys = Object.entries(out).filter(([key, value]) => {
    // eslint-disable-next-line security/detect-object-injection -- keys come from the config object setup itself just built, never external input
    const prev = before[key];
    if (key === 'connectors' && typeof value === 'object' && value !== null) {
      return connectorsChanged(prev, value);
    }
    return differs(prev, value);
  });
  // Nothing changed — the write must not happen at all: even a no-edit
  // rewrite would append a newline and report a phantom update
  // (coderabbit on #1824)
  if (changedKeys.length === 0) {
    return false;
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- setup edits the repo's own config path by design; never request input
  let text = readFileSync(path, 'utf8');
  // Duplicate property names make the mutation inconsistent: the
  // decoder keeps the LAST occurrence while jsonc-parser's editor
  // rewrites the FIRST (verified against jsonc-parser 3.3.1) — setup
  // would report success while the effective config never changes.
  // Refuse before anything mutates (coderabbit on #1824).
  const duplicates = duplicateKeysInText(text);
  if (duplicates.length > 0) {
    console.error(
      `error: ${path} has duplicate propert${duplicates.length === 1 ? 'y' : 'ies'} ${duplicates.map(d => `"${d}"`).join(', ')} — remove the duplicates before setup edits the file`
    );
    runtimeFailure();
  }
  for (const [key, value] of changedKeys) {
    text =
      key === 'connectors' && typeof value === 'object' && value !== null
        ? editConnectorEntries(text, before, value as Record<string, unknown>)
        : applyModify(text, [key], value);
  }
  // Preserve the file's own final-newline state — appending one blindly
  // is itself a phantom change on every run
  const finalText = text.endsWith('\n') ? text : `${text}\n`;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same repo-owned config path as the read above
  writeFileSync(path, finalText, 'utf8');
  return true;
}

/** Duplicate property names at any object level of a JSONC text —
 *  walked on the parse tree, not regexed: a string VALUE containing
 *  `"x":` is not a duplicate key. */
function duplicateKeysInText(text: string): string[] {
  // An iterative walk keeps the nesting shallow — the recursion shape
  // was itself a CodeScene deep-nesting finding on #1824
  const found = new Set<string>();
  const stack = [parseTree(text)].filter((n): n is JsonNode => n !== undefined);
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === 'object') {
      for (const dup of duplicatesInObject(node)) found.add(dup);
    }
    stack.push(...(node.children ?? []));
  }
  return [...found];
}

function duplicatesInObject(node: JsonNode): string[] {
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const prop of node.children ?? []) {
    const keyNode = prop.children?.[0];
    if (keyNode === undefined || typeof keyNode.value !== 'string') continue;
    if (seen.has(keyNode.value)) dups.push(keyNode.value);
    seen.add(keyNode.value);
  }
  return dups;
}

function differs(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

function applyModify(text: string, path: string[], value: unknown): string {
  const edits = modify(text, path, value, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  });
  return edits.length > 0 ? applyEdits(text, edits) : text;
}

// Per-entry edits — replacing the whole connectors object would strip
// comments inside UNCHANGED entries (coderabbit on #1824). Entries are
// only ever merged in, never removed by setup, so a per-key walk covers
// every change setup can introduce.
function editConnectorEntries(
  text: string,
  before: Record<string, unknown>,
  connectors: Record<string, unknown>
): string {
  const prevMap = (
    typeof before.connectors === 'object' && before.connectors !== null ? before.connectors : {}
  ) as Record<string, unknown>;
  let out = text;
  for (const [name, entry] of Object.entries(connectors)) {
    // eslint-disable-next-line security/detect-object-injection -- names iterate the connectors object setup is writing, never external input
    if (!differs(prevMap[name], entry)) continue;
    out = applyModify(out, ['connectors', name], entry);
  }
  return out;
}

/** The local layer is machine-local state — the same `.git/info/exclude`
 *  contract the debt ledger and `bd init --stealth` already keep (spec:
 *  specs/bro-9vmx.md): what setup writes must never be committable by
 *  accident. Appends `bro.config.local.*` once; a repo already covering
 *  the pattern (.gitignore / global excludes) is left alone. Outside a
 *  worktree there is nothing to exclude from — quiet skip. */
function ensureLocalConfigExcluded(): void {
  const git = (args: string[], cwd = process.cwd()): string =>
    execFileSync(
      // NOSONAR must sit on the program-name token's line — Sonar pins
      // S4036 there; a comment on the options line does not reach it
      'git', // NOSONAR — PATH lookup is the contract
      ['-C', cwd, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
  let root: string;
  try {
    root = git(['rev-parse', '--show-toplevel']);
  } catch (err) {
    // Quiet skip only on a proven "not a worktree" (or missing git) — a
    // transient git/perm failure warns instead, since a silently
    // trackable local config is exactly what this guard prevents.
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT' || (e.stderr ?? '').includes('not a git repository')) {
      return;
    }
    console.error(
      `warning: could not resolve git root — ` +
        `${(e.stderr ?? '').trim() || e.message}; the local config may be trackable`
    );
    return;
  }
  // The config lands in cwd — possibly a repo subdir a root-anchored
  // .gitignore rule doesn't reach — so coverage is checked at the write
  // location, and BOTH supported local extensions must be covered
  // before the exclusion step is skipped.
  const isIgnored = (name: string): boolean => {
    try {
      execFileSync(
        // NOSONAR must sit on the program-name token's line — Sonar pins
        // S4036 there; a comment on the options line does not reach it
        'git', // NOSONAR — git PATH lookup is the contract
        ['-C', process.cwd(), 'check-ignore', '-q', '--', name],
        { stdio: 'ignore' }
      );
      return true;
    } catch {
      return false;
    }
  };
  const names = ['bro.config.local.json', 'bro.config.local.ts'];
  try {
    if (!names.every(isIgnored)) {
      // --git-path answers relative to the -C dir: run it from the root so
      // a relative result is root-relative. From a subdir cwd git would
      // answer ../… and join(root, …) would land outside the repo.
      const excludePath = git(['rev-parse', '--git-path', 'info/exclude'], root);
      const path = isAbsolute(excludePath) ? excludePath : join(root, excludePath);
      // The exclude file is DATA — the lock lives on a sibling path.
      // withFileLock's contract is create-if-absent + stale-lock steal: a
      // pre-existing exclude file at the lock path would be judged a dead
      // hold, renamed aside and deleted, then rewritten as a lock token.
      withFileLock(`${path}.lock`, () => {
        const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
        const entry = 'bro.config.local.*';
        if (!existing.split('\n').includes(entry)) {
          const nl = existing === '' || existing.endsWith('\n') ? '' : '\n';
          // atomic write inside the lock — a truncated exclude would drop
          // unrelated local rules, not just ours
          const tmpPath = `${path}.tmp.${process.pid}`;
          writeFileSync(tmpPath, `${existing}${nl}${entry}\n`, 'utf8');
          renameSync(tmpPath, path);
        }
      });
      // .gitignore outranks info/exclude — a `!pattern` negation keeps the
      // file trackable even after the write. Re-check at the write
      // location instead of reporting "gitignored" on faith.
      if (!names.every(isIgnored)) {
        console.error(
          'warning: bro.config.local.* still trackable — a .gitignore ' +
            '"!pattern" negation overrides .git/info/exclude; fix the rule manually'
        );
      }
    }
    // Ignores never override the index — an already-tracked local config
    // stays tracked and any exclusion is a no-op for it. The check runs
    // whether or not a rule covers the name: ignored-but-tracked is the
    // silent case this warning exists for. Untracking is a staged change
    // only the repo owner should make.
    const tracked = execFileSync(
      // NOSONAR must sit on the program-name token's line — Sonar pins
      // S4036 there; a comment on the options line does not reach it
      'git', // NOSONAR — git PATH lookup is the contract
      ['-C', root, 'ls-files', '--', 'bro.config.local.*'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (tracked !== '') {
      console.error(
        'warning: bro.config.local.* has tracked files — .git/info/exclude ' +
          "can't hide index entries; run `git rm --cached` to untrack"
      );
    }
  } catch (err) {
    console.error(
      `warning: could not git-exclude bro.config.local.* — ` +
        `${err instanceof Error ? err.message : err}; the local config may be trackable`
    );
  }
}

/** Exported for tests — writes/merges the gitignored local layer. */
/** Connectors compare per key — an unchanged subtree is never
 *  re-serialized, so comments inside it survive (kody on #1824).
 *  Extracted flat: nesting this inside writeConfig's filter arrow was
 *  the depth-2 block codescene flags as a bumpy road. */
function connectorsChanged(prev: unknown, value: object): boolean {
  const prevMap = (typeof prev === 'object' && prev !== null ? prev : {}) as Record<
    string,
    unknown
  >;
  // eslint-disable-next-line security/detect-object-injection -- keys iterate the connectors object setup is writing, never external input
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => differs(prevMap[k], v));
}

export function writeConfig(opts: {
  beads: boolean;
  personality?: string;
  connectors?: Record<string, string>;
  stores?: string[];
}): string {
  // The written file is called "gitignored" by every doc that mentions
  // it — make that true here, not only in repos whose .gitignore
  // already carries the pattern.
  ensureLocalConfigExcluded();
  // setup's keys (stores, personality) are operator config — they land in
  // the gitignored local layer, never the committed bro.config.* files
  // (spec: specs/bro-9vmx.md). bro.config.local.ts shadows the .json —
  // writing under it would report success while the .ts stays effective
  if (existsSync(join(process.cwd(), 'bro.config.local.ts'))) {
    // --beads still initialized .beads above — flag it if the effective
    // (.ts) config doesn't actually enable the store
    const orphan =
      opts.beads && !loadBroConfig().stores.includes('beads')
        ? '\n    note: .beads initialized but "beads" is not in bro.config.local.ts stores'
        : '';
    return `bro.config.local.ts present and takes precedence — edit it directly, not writing bro.config.local.json${orphan}`;
  }
  const path = join(process.cwd(), 'bro.config.local.json');
  // Two writers — parallel setups, or setup racing an operator edit —
  // must not lose each other's keys: the read-modify-write rides the
  // same create-if-absent lock the exclude write uses.
  return withFileLock(`${path}.lock`, () => {
    const existed = existsSync(path);
    const existing = readExistingConfig(path)!;
    // Only local-layer keys land in the file: spreading the merged
    // effective config here would pin project/global values into the
    // highest-precedence layer and mask later project edits.
    const effective = loadBroConfig();
    const merged: Partial<BroConfig> = { ...existing };
    if (opts.stores !== undefined) {
      merged.stores = opts.stores as BroConfig['stores'];
    } else if (opts.beads && !effective.stores.includes('beads')) {
      merged.stores = [...(merged.stores ?? effective.stores), 'beads'];
    }
    if (opts.personality) {
      merged.personality = opts.personality as BroConfig['personality'];
    }
    if (opts.connectors !== undefined && Object.keys(opts.connectors).length > 0) {
      // Only the supplied overrides land in the local layer — copying the
      // effective map would pin project/global connector choices here and
      // mask their later edits (highest-precedence layer wins).
      merged.connectors = { ...(merged.connectors ?? {}), ...opts.connectors };
    }
    // $schema first — IDEs/agents get completion+validation for free;
    // an existing $schema pin wins the spread (never clobbered). Compare
    // the RAW file keys against the output — a file lacking $schema is a
    // diff, so the upgrade lands on the next setup run
    const out = { $schema: CONFIG_SCHEMA_URL, ...merged };
    if (existed && JSON.stringify(existing) === JSON.stringify(out)) {
      return 'bro.config.local.json already up to date';
    }
    if (!existed) {
      writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    } else {
      if (!writeChangedKeys(path, existing, out)) {
        return 'bro.config.local.json already up to date';
      }
    }
    const stores = merged.stores ?? effective.stores;
    const hint = existed ? '' : ' — gitignored (machine-local overrides live here)';
    return `${existed ? 'updated' : 'wrote'} bro.config.local.json (stores: ${stores.join(', ')})${hint}`;
  });
}

/** Install files under root; returns installed count. Warns on drift. */
export function installFiles(root: string, files: Record<string, string>, what: string): number {
  if (refuseSymlinkedSkills(root, what)) {
    return -1;
  }
  return Object.entries(files).reduce(
    (installed, [rel, content]) => installed + installFile(root, rel, content, what),
    0
  );
}

function refuseSymlinkedSkills(root: string, what: string): boolean {
  // `.agents/skills/` is also the generated link plane used by
  // `bro skills sync`. Writing through one of its entries would follow the
  // link into the repo-owned source tree (and can overwrite SKILL.md).
  // Refuse the whole materialisation rather than trying to unlink or
  // repoint a link that another command owns.
  const skillsRoot = join('.agents', 'skills');
  if (resolve(process.cwd(), root) === resolve(process.cwd(), skillsRoot)) {
    const absoluteSkillsRoot = join(process.cwd(), skillsRoot);
    const linked = linkedSkillEntries(absoluteSkillsRoot);
    if (linked.length > 0) {
      console.error(
        `  refusing to materialise ${what}s through symlinked .agents/skills ` +
          `(${linked.join(', ')}); run \`bro skills sync\` instead`
      );
      return true;
    }
  }
  return false;
}

function linkedSkillEntries(skillsRoot: string): string[] {
  try {
    if (lstatSync(skillsRoot).isSymbolicLink()) {
      return ['.agents/skills'];
    }
    if (!statSync(skillsRoot).isDirectory()) {
      return [];
    }
    return findSymlinks(skillsRoot);
  } catch {
    // An absent skills root is safe: mkdirSync below will create it.
    return [];
  }
}

function findSymlinks(root: string, relative = ''): string[] {
  return readdirSync(join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const entryRelative = join(relative, entry.name);
    const entryPath = join(root, entryRelative);
    if (lstatSync(entryPath).isSymbolicLink()) {
      return [entryRelative];
    }
    return entry.isDirectory() ? findSymlinks(root, entryRelative) : [];
  });
}

function installFile(root: string, rel: string, content: string, what: string): number {
  const path = join(process.cwd(), root, rel);
  if (existsSync(path) && readFileSync(path, 'utf8') === content) {
    return 0;
  }
  if (existsSync(path)) {
    console.error(`  warning: overwriting modified ${what} ${rel}`);
  }
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
  console.error(`  installed ${root}/${rel}`);
  return 1;
}

const DEFAULT_PACK = '@broject/bro-pack';

/** Resolves `<spec>/package.json` — the repo's node_modules first (a
 *  project-installed pack wins), then the CLI's own install tree so the
 *  published binary finds its bundled dependency. */
export function resolvePackDir(spec: string, cwd = process.cwd()): string | null {
  for (const referrer of [join(cwd, 'noop.js'), fileURLToPath(import.meta.url)]) {
    try {
      return dirname(createRequire(referrer).resolve(`${spec}/package.json`));
    } catch {
      // specifier not visible from this referrer — try the next
    }
  }
  return null;
}

/** Reads every file under dir into {relpath: utf8} — the pack's skills/
 *  and formulas/ trees are flat capability bundles, not modules.
 *  Symlinks are not followed: a pack must be self-contained, and
 *  lstat over stat keeps the walk inside the package tree. */
export function readPackTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue; // dangling/vanished entry — a pack is a snapshot, skip it
      }
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.isDirectory()) {
        walk(path, rel);
      } else if (st.isFile()) {
        try {
          out[rel] = readFileSync(path, 'utf8');
        } catch {}
      }
      // non-file non-dir entries (devices, sockets, fifos) are skipped —
      // a pack's tree must never materialise one into a repo
    }
  };
  walk(dir, '');
  return out;
}

/** Validates a pack spec early — setup must fail on a missing/broken
 *  pack BEFORE any mutation (beads init, config write, skill installs). */
export function checkedPackDir(spec: string): string {
  const dir = resolvePackDir(spec);
  if (dir === null) {
    console.error(`error: pack ${spec} not resolvable — install it or check the "pack" config key`);
    runtimeFailure();
  }
  // The skills root itself must be a real directory — the tree walk
  // skips symlinked FILES but a symlinked root would silently resolve
  // outside the package, and a plain file named `skills` isn't a tree.
  const skillsPath = join(dir, 'skills');
  const notAPack = (): never => {
    console.error(`error: ${spec} resolved to ${dir} but has no skills/ tree — not a bro pack`);
    runtimeFailure();
  };
  try {
    if (lstatSync(skillsPath).isSymbolicLink() || !statSync(skillsPath).isDirectory()) {
      notAPack();
    }
  } catch {
    notAPack();
  }
  return dir;
}

function setupPack(dir: string, spec: string, wantsBeads: boolean): void {
  console.error(`  pack: ${spec} → ${dir}`);
  installFiles(join('.agents', 'skills'), readPackTree(join(dir, 'skills')), 'skill');
  const formulasDir = join(dir, 'formulas');
  if (wantsBeads && existsSync(formulasDir)) {
    installFiles(join('.beads', 'formulas'), readPackTree(formulasDir), 'formula');
  }
}

function setupBeads(): void {
  if (initBeadsStealth()) {
    console.error('  initialized .beads (stealth — nothing lands in git)');
  } else {
    console.error('  .beads already initialized');
  }
  installFiles(join('.beads', 'formulas'), FORMULA_FILES, 'formula');
}

interface SetupArgs {
  beads: boolean;
  skills: boolean;
  /** --pack without a value means "the configured/default pack". */
  pack: false | string;
  personality?: string;
  /** Materialise the locked external skills (skills-lock.json). */
  lock: boolean;
  /** Report what --lock would do, without installing. */
  dryRun: boolean;
  /** Verify the installed skills against the lock, without installing. */
  checkOnly: boolean;
  /** BRO-63 facade resolution: false off, '' zero-plugin/default input, otherwise JSON input path. */
  facadeLock: false | string;
}

function parseSetupArgs(argv: string[]): SetupArgs {
  const pIdx = argv.indexOf('--personality');
  const pVal = pIdx >= 0 ? argv[pIdx + 1] : undefined;
  if (pIdx >= 0 && (!pVal || pVal.startsWith('--'))) {
    console.error('error: --personality requires a value');
    usageFailure();
  }
  if (pVal && !(PERSONALITIES as readonly string[]).includes(pVal)) {
    console.error(`error: --personality must be one of: ${PERSONALITIES.join(', ')}`);
    usageFailure();
  }
  const kIdx = argv.indexOf('--pack');
  let pack: SetupArgs['pack'] = false;
  if (kIdx >= 0) {
    const kVal = argv[kIdx + 1];
    // `--pack off` disables pack install — same false sentinel as bare
    pack = kVal === 'off' ? false : kVal !== undefined && !kVal.startsWith('--') ? kVal : '';
  }
  return {
    beads: argv.includes('--beads'),
    skills: argv.includes('--skills'),
    pack,
    personality: pVal,
    lock: argv.includes('--lock'),
    dryRun: argv.includes('--dry-run'),
    checkOnly: argv.includes('--check'),
    facadeLock: parseFacadeLockArg(argv),
  };
}

function checkPrereqs(needBeads: boolean, allowFallback = false): void {
  const gh = hasBin('gh');
  const ghOk = gh && ghAuthed();
  const bd = hasBin('bd');
  let ghState = '✗ missing';
  if (gh) {
    ghState = ghOk ? '✓ authed' : '✗ not authed';
  }
  console.error(`bro setup: gh ${ghState} | bd ${bd ? '✓' : '✗ missing'}`);

  if (!gh) {
    console.error('error: gh CLI is required — https://cli.github.com');
    runtimeFailure();
  }
  if (!ghOk) {
    console.error('error: gh not authenticated — run `gh auth login` first');
    runtimeFailure();
  }
  // Validate prerequisites before writing anything — a config pointing at a
  // store we can't run would strand the repo. A selected GitHub Issues
  // fallback makes bd optional for this run.
  if (needBeads && !bd && !allowFallback) {
    console.error(
      'error: bd not found — install beads (https://github.com/gastownhall/beads) ' +
        'or opt out with "stores": ["jsonl"] in bro.config.local.json'
    );
    runtimeFailure();
  }
}

/**
 * Materialise the locked external skills — the ones bro does not own.
 *
 * The lockfile says which skill came from where and what its content hash
 * was. bro does not re-implement the fetching: `npx skills` already produces
 * this lockfile, so bro drives the same CLI and then checks the installed
 * copies against the lock. A copy whose hash drifted is reported, not
 * silently updated.
 *
 * Fail-open: no lockfile means nothing to do, no `npx` means the install is
 * skipped with a line saying so, and one unreachable upstream does not stop
 * the rest.
 */
/** A lockfile is still external input: a `--flag`-shaped `source` or
 *  `name` would be parsed by npx/skills as an option instead of a
 *  positional — a path to arbitrary-code install, not just a failed
 *  add. Admit only plain tokens (no leading dash, no whitespace); `--`
 *  cannot sit mid-argv here because real flags follow the positional. */
const SKILL_ARG = /^(?!-)[^\s]+$/;

/** The skills installer is pinned, never floating: `npx skills` without a
 *  version executes whatever the latest registry release is — a compromised
 *  publish would run arbitrary code on every `bro setup --lock`. Bump this
 *  deliberately when upstream releases (bro-zha74). */
const SKILLS_CLI_SPEC = 'skills@1.9.0';

function installOneLockedSkill(dir: string, skill: LockedSkill): void {
  // `npx skills add` owns the fetch, the symlink and the lockfile
  // update; bro only decides what to ask for.
  if (!SKILL_ARG.test(skill.source) || !SKILL_ARG.test(skill.name)) {
    console.error(`  ${skill.name}: lock entry has an unsafe source/name — skipped`);
    return;
  }
  try {
    execFileSync(
      'npx', // NOSONAR — argv array, no shell; PATH lookup is the contract (same as gh)
      ['--yes', SKILLS_CLI_SPEC, 'add', skill.source, '--skill', skill.name, '-y'],
      { cwd: dir, stdio: 'pipe' }
    );
  } catch (e) {
    // one unreachable upstream does not stop the rest — but the reason
    // must surface: a silent "could not fetch" leaves the operator
    // guessing between network, auth, and a gone upstream
    // (bro-5oivv/bro-f9xsg/bro-0ap6j)
    const detail = spawnErrorDetail(e);
    console.error(`  ${skill.name}: could not fetch from ${skill.source} — ${detail}`);
  }
}

/** First useful line of a failed spawn — stderr's head when the child
 *  spoke, else the errno-style message. */
function spawnErrorDetail(e: unknown): string {
  if (typeof e !== 'object' || e === null) {
    return String(e);
  }
  const err = e as { stderr?: Buffer | string; message?: string };
  const stderr = typeof err.stderr === 'string' ? err.stderr : (err.stderr?.toString('utf8') ?? '');
  const line = stderr.split('\n').find(l => l.trim() !== '');
  return (line ?? err.message ?? 'unknown error').trim().slice(0, 200);
}

function installLockedSkills(
  dir: string,
  locked: Map<string, LockedSkill>,
  skillsDir: string
): void {
  if (!hasBin('npx')) {
    console.error('  npx not on PATH — skipping the locked skills');
    return;
  }
  // drift check BEFORE any install: `skills add -y` cleans and recreates
  // the canonical directory, so a copy whose content drifted from the lock
  // (local edits, pinned older content) would be clobbered before the drift
  // report even prints. Drifted copies are skipped — the report below names
  // them, and the operator decides whether to reset.
  const drifted = new Set(
    checkSkillLock(locked, { skillsDir })
      .filter(d => d.kind !== 'missing')
      .map(d => d.name)
  );
  for (const skill of locked.values()) {
    if (drifted.has(skill.name)) {
      console.error(
        `  ${skill.name}: installed copy drifted from the lock — kept as-is, not replaced`
      );
      continue;
    }
    installOneLockedSkill(dir, skill);
  }
}

/** Install, then put the committed lockfile back: `npx skills add` rewrites
 *  skills-lock.json with freshly fetched hashes, which would silently advance
 *  the lock on disk — later checks accept changed upstream content instead of
 *  reporting drift (bro-illox). The in-memory drift check compares against the
 *  original either way; a failed restore just leaves the installer's rewrite. */
function installLockedSkillsPreservingLock(
  dir: string,
  locked: Map<string, LockedSkill>,
  skillsDir: string
): void {
  const lockPath = join(dir, 'skills-lock.json');
  let originalLock: string | null = null;
  try {
    originalLock = readFileSync(lockPath, 'utf8');
  } catch {
    originalLock = null;
  }
  installLockedSkills(dir, locked, skillsDir);
  if (originalLock === null) {
    return;
  }
  try {
    // tmp+rename — an interrupted direct write would leave a torn lockfile,
    // and a torn lock is worse than the installer's rewrite it replaces
    const tmpLock = `${lockPath}.tmp-${process.pid}`;
    writeFileSync(tmpLock, originalLock);
    renameSync(tmpLock, lockPath);
  } catch {
    // best-effort — see the doc comment
  }
}

function reportSkillDrift(locked: Map<string, LockedSkill>, drift: SkillDrift[]): void {
  if (drift.length === 0) {
    console.error(`  ${locked.size} locked skill(s) match the lock`);
    return;
  }
  for (const d of drift) {
    console.error(
      `  ${d.name}: ${d.kind === 'missing' ? 'not installed' : 'content drifted from the lock'} (${d.source})`
    );
  }
}

function setupLockedSkills(dir: string, dryRun: boolean, checkOnly: boolean): void {
  const locked = readSkillLock(dir);
  if (locked.size === 0) {
    console.error('  no skills-lock.json — nothing locked');
    return;
  }
  const skillsDir = join(dir, '.agents', 'skills');

  if (!checkOnly && !dryRun) {
    installLockedSkillsPreservingLock(dir, locked, skillsDir);
  }

  // Compare against the original committed lock snapshot, not a re-read:
  // `npx skills add` rewrites the lockfile with the freshly fetched hash,
  // so re-reading it would make that new hash the expected value and
  // silently advance the lock instead of reporting drift.
  const drift = checkSkillLock(locked, { skillsDir });
  if (dryRun) {
    // the spec's dry-run contract: name EVERY locked skill, its source,
    // and whether the installed copy matches — a bare count or the
    // drifted subset never says what would be installed (bro-53bp9)
    const drifted = new Map(drift.map(d => [d.name, d.kind]));
    for (const skill of locked.values()) {
      const state = drifted.get(skill.name) ?? 'matches';
      // entries whose name/source fail the install-time SKILL_ARG guard are
      // skipped; a drifted copy is KEPT, not replaced — the install path
      // refuses to clobber drift (bro-emlsg), so the dry-run verb must say so
      // precedence mirrors the real install path: the drift-keep happens
      // BEFORE the SKILL_ARG guard ever runs — a drifted copy is kept even
      // when its lock entry would also fail validation
      const valid = SKILL_ARG.test(skill.source) && SKILL_ARG.test(skill.name);
      const verb =
        state === 'drifted'
          ? 'would keep (drifted — not replaced)'
          : !valid
            ? 'would skip (invalid name/source)'
            : 'would install';
      console.error(`  ${verb} ${skill.name} (${skill.source}) — installed copy: ${state}`);
    }
    return;
  }
  reportSkillDrift(locked, drift);
}

function installGitHooks(): void {
  // git hooks ride setup — a repo that opts into bro gets both
  // without a second step; `bro hooks uninstall` is the opt-out:
  //   commit provenance (bro-fzot): Agent/Session/Bead trailers on
  //     machine-made commits
  //   refguard (bro-1c78): non-ff moves of shared branch refs vetoed
  //   post-merge (bro-sovl3): install → build → patch after a merge
  // Best-effort: a non-git dir just skips.
  const hook = installCommitHook(process.cwd(), cliVersion());
  if (hook.state === 'error') {
    console.error(`  note: commit-provenance hook not installed — ${hook.err}`);
  } else if (hook.state !== 'already') {
    console.error(`  ${hook.state} prepare-commit-msg hook (${hook.path})`);
  }
  const guard = installRefGuardHook(process.cwd(), cliVersion());
  if (guard.state === 'error') {
    console.error(`  note: refguard hook not installed — ${guard.err}`);
  } else if (guard.state !== 'already') {
    console.error(`  ${guard.state} reference-transaction hook (${guard.path})`);
  }
  const fresh = installPostMergeHook(process.cwd(), cliVersion());
  if (fresh.state === 'error') {
    console.error(`  note: post-merge hook not installed — ${fresh.err}`);
  } else if (fresh.state !== 'already') {
    console.error(`  ${fresh.state} post-merge hook (${fresh.path})`);
  }
}

interface SetupMutations {
  beads: boolean;
  skills: boolean;
  pack: string | false;
  personality: string | undefined;
  packDir: string | null;
  wantsBeads: boolean;
  fallbackToGithub: boolean;
}

interface TasksBackendResolution {
  wantsBeads: boolean;
  fallbackToGithub: boolean;
  bdFailure: string | null;
}

function resolveTasksBackend(wantsBeads: boolean): TasksBackendResolution {
  if (!wantsBeads) {
    return { wantsBeads, fallbackToGithub: false, bdFailure: null };
  }

  const compat = probeBdCompat(process.cwd());
  const bdUnusable = compat.missing || compat.broken || !compat.ok || compat.store === 'error';
  if (!bdUnusable) {
    return { wantsBeads, fallbackToGithub: false, bdFailure: null };
  }

  // A pinned non-github tasks connector is the operator's own answer —
  // never clobber it with the fallback.
  const pinnedTasks = loadBroConfig().connectors?.tasks;
  const mayPin = pinnedTasks === undefined || pinnedTasks === 'github';
  if (mayPin && githubTasksUsable()) {
    return { wantsBeads: false, fallbackToGithub: true, bdFailure: null };
  }

  return {
    wantsBeads,
    fallbackToGithub: false,
    bdFailure: compat.problems.join('; ') || compat.storeErr || 'bd present but unusable',
  };
}

function runSetupMutations(m: SetupMutations): void {
  // bd init + formulas land BEFORE the config write — if beads setup fails,
  // no config claiming store=both is left behind.
  if (m.wantsBeads) {
    setupBeads();
  }

  if (m.fallbackToGithub) {
    if (existsSync(join(process.cwd(), 'bro.config.local.ts'))) {
      // The .ts layer shadows the .json setup writes — claiming the
      // fallback landed while it silently didn't would strand the repo.
      console.error(
        '  bd unusable — GitHub Issues can serve tasks, but bro.config.local.ts ' +
          'shadows the local layer: set connectors.tasks="github" and stores=["jsonl"] there'
      );
    } else {
      console.error(
        '  bd unusable — falling back to GitHub Issues (connectors.tasks=github, stores=["jsonl"])'
      );
    }
    console.error(
      `  ${writeConfig({ beads: false, personality: m.personality, connectors: { tasks: 'github' }, stores: ['jsonl'] })}`
    );
    console.error(
      '  upgrade path: install beads (https://github.com/gastownhall/beads), drop the ' +
        'connectors.tasks/stores pins from bro.config.local.json, re-run `bro setup`'
    );
  } else {
    console.error(`  ${writeConfig({ beads: m.beads, personality: m.personality })}`);
  }

  if (m.skills) {
    if (installFiles(join('.agents', 'skills'), SKILL_FILES, 'skill') === 0) {
      console.error('  skills already installed and current');
    }
  }

  if (m.packDir !== null) {
    setupPack(m.packDir, m.pack || loadBroConfig().pack || DEFAULT_PACK, m.wantsBeads);
  }

  installGitHooks();
  materializeConfiguredDevinSubagents();
}

export async function runSetupCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) {
    printUsage(
      'usage: bro setup [--beads] [--skills] [--pack <name|off>] [--personality <name>] [--lock] [--facade-lock [input.json]] [--dry-run] [--check]',
      0
    );
  }
  const args = parseSetupArgs(argv);
  // Facade-lock mode is deliberately a separate setup surface: legacy
  // `bro setup` owns repo wiring and already uses --lock/--check for the
  // skills lock. Until BRO-64 config evaluation exists, BRO-63 resolution
  // runs here without imposing gh/bd repo-wiring prerequisites.
  if (args.facadeLock !== false) {
    await runFacadeLockResolution(args.facadeLock, args.checkOnly, args.dryRun);
    return;
  }
  runLegacySetupCommand(args);
}

function runLegacySetupCommand(args: SetupArgs): void {
  const { beads, skills, pack, personality, lock, dryRun, checkOnly } = args;
  // A malformed config file must fail BEFORE any mutation (bd init,
  // file installs) — readExistingConfig exits on a parse error; loadConfig
  // alone would silently fall back to defaults and setup would init beads
  // on top of a broken config.
  // …but a .ts shadows the .json in the same layer — validating the
  // inert file would fail setup on a config that isn't even effective.
  if (!existsSync(join(process.cwd(), 'bro.config.ts'))) {
    readExistingConfig(join(process.cwd(), 'bro.config.json'));
  }
  if (!existsSync(join(process.cwd(), 'bro.config.local.ts'))) {
    readExistingConfig(join(process.cwd(), 'bro.config.local.json'));
  }
  // beads is a default store — setup needs bd whenever the effective config
  // keeps it on, not only when --beads was passed explicitly.
  // When bd can't serve this repo, pick the zero-install GitHub Issues path
  // when it is available instead of failing the first run.
  const wantsBeads = beads || loadBroConfig().stores.includes('beads');
  const tasksBackend = resolveTasksBackend(wantsBeads);
  // Validate the pack BEFORE beads init/config/skills mutate anything —
  // a bad spec must fail setup on a clean tree, not a half-written one.
  const packDir =
    pack === false ? null : checkedPackDir(pack || loadBroConfig().pack || DEFAULT_PACK);
  checkPrereqs(tasksBackend.wantsBeads, tasksBackend.fallbackToGithub);
  // bd unusable and GitHub couldn't take over — fail BEFORE mutations
  // (a `bd init` into a store that already errors only obscures the cause).
  if (tasksBackend.bdFailure !== null) {
    console.error(
      `error: bd unusable — ${tasksBackend.bdFailure}.\n` +
        '  fix: install/repair beads (https://github.com/gastownhall/beads), ' +
        'auth `gh` in a repo with Issues enabled for the zero-install fallback, ' +
        'or set "stores": ["jsonl"] with a working tasks connector in bro.config.local.json'
    );
    runtimeFailure();
  }

  // In --check / --dry-run mode we verify without mutating: no beads
  // init, no config write, no skill/pack installs, no hook installs.
  // Only the locked-skill drift check (setupLockedSkills) runs.
  if (!checkOnly && !dryRun) {
    runSetupMutations({
      beads,
      skills,
      pack,
      personality,
      packDir,
      wantsBeads: tasksBackend.wantsBeads,
      fallbackToGithub: tasksBackend.fallbackToGithub,
    });
  }

  if (lock) {
    setupLockedSkills(process.cwd(), dryRun, checkOnly);
  }

  if (!checkOnly && !dryRun) {
    materializeConfiguredDevinSubagents();
  }

  console.error(
    'bro setup: done. Next: `bro debt prs` to see the queue, `bro debt collect` to sweep.'
  );
}

function materializeConfiguredDevinSubagents(): void {
  const configuredAgents = loadBroConfig().agents as Record<string, unknown> | undefined;
  const devin = configuredAgents?.devin;
  if (!isRecord(devin)) return;

  const config = devin as { subagent_model?: unknown; profiles?: unknown; subagents?: unknown };
  const configuredProfiles = config.profiles ?? config.subagents;
  const profiles =
    typeof configuredProfiles === 'object' &&
    configuredProfiles !== null &&
    !Array.isArray(configuredProfiles)
      ? configuredProfiles
      : {};
  const written = materializeDevinSubagents({
    config: {
      ...(typeof config.subagent_model === 'string'
        ? { subagent_model: config.subagent_model }
        : {}),
      profiles: profiles as Record<string, { model: string; tools?: string[]; prompt?: string }>,
    },
  });
  if (written.length > 0) {
    console.error(`bro setup: materialized ${written.length} Devin subagent file(s)`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}
