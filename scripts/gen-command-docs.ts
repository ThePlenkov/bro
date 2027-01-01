/**
 * Command reference generator — one docs page per registry command,
 * emitted from the live `bro contract dump --json` output (the frozen
 * registry — spec bro-k9ces). Curated guides stay in
 * `site/content/docs/commands/`; `reference/` is the complete,
 * never-rotting index.
 *
 *   node scripts/gen-command-docs.ts          # write
 *   node scripts/gen-command-docs.ts --check  # diff-only drift gate
 *
 * Requires `npm run build` first — the registry is read from dist, not
 * re-declared here.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ioPathKind, ioReadText, ioWriteText } from '../packages/core/src/io.ts';
import { hasFlagWord, loadPublishedSurface } from './published-surface.ts';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const outDir = join(root, 'site/content/docs/reference');
const distCli = join(root, 'packages/cli/dist/index.js');

// the npm-published surface is the docs' version boundary — commands
// the tarball does not dispatch get an `npm latest` row marking them
// unreleased (spec bro-l8c4f.17); absent manifest → no row
const published = loadPublishedSurface();

interface Row {
  name: string;
  group?: string;
  summary: string;
  skill?: string;
  configKey?: string;
  hidden: boolean;
  aliasOf?: string;
  deprecated?: string;
  plan: boolean;
  planVersion?: number;
  external: boolean;
}

interface ContractDump {
  commands: Record<string, Row>;
}

if (!existsSync(distCli)) {
  console.error('packages/cli/dist/index.js missing — run `npm run build` first');
  process.exit(2);
}

const rows = Object.values(
  (
    JSON.parse(
      execFileSync(process.execPath, [distCli, 'contract', 'dump', '--json'], {
        encoding: 'utf8',
      })
    ) as ContractDump
  ).commands
);

/** command → curated guide page (site/content/docs/commands/<page>.md).
 *  Wrong links are worse than none — only mapped names get a link. */
const GUIDES: Record<string, string> = {
  acp: 'acp',
  act: 'act',
  convoy: 'convoy',
  debt: 'debt',
  drill: 'drill',
  fleet: 'fleet',
  agents: 'fleet',
  daemon: 'fleet',
  drive: 'fleet',
  pulse: 'fleet',
  resume: 'fleet',
  rig: 'fleet',
  watch: 'fleet',
  notify: 'events',
  msg: 'events',
  bus: 'events',
  sinks: 'events',
  judge: 'judge',
  guard: 'guard',
  learn: 'learn',
  loop: 'loop',
  next: 'next',
  mcp: 'mcp',
  mesh: 'mesh',
  goal: 'goal',
  providers: 'providers',
  provider: 'provider',
  trace: 'trace',
  query: 'query',
  retrospect: 'retrospect',
  spec: 'spec',
  stack: 'stack',
  work: 'stack',
  status: 'status',
  serve: 'status',
  ship: 'ship',
  sweep: 'sweep',
  check: 'utility',
  cleanup: 'utility',
  doctor: 'utility',
  plugins: 'utility',
  setup: 'utility',
  stamp: 'utility',
  sync: 'utility',
};

const GROUP_ORDER = ['flow', 'fleet', 'review', 'work', 'comms', 'self', 'spec', 'plan', 'mesh'];
const GROUP_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    flow: 'Flow',
    fleet: 'Fleet',
    review: 'Review',
    work: 'Work',
    comms: 'Comms',
    self: 'Self',
    spec: 'Spec',
    plan: 'Plan',
    mesh: 'Mesh',
    utility: 'Utility',
  })
);
const groupOf = (r: Row): string => r.group ?? 'utility';

// YAML double-quoted scalar — backslash first, then the delimiter,
// then newlines (frontmatter must stay single-line)
const esc = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
// prose single-line — a summary with a newline would split the entry,
// and a raw <token> parses as an unclosed MDX tag (bro-mcp's
// `bro_<plane>_<read>` broke the site build) — entities, never <, >
const plain = (s: string): string =>
  s.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\s+/g, ' ').trim();

const SIGNATURE_OVERRIDES: ReadonlyMap<string, string> = new Map([
  [
    'skills',
    'bro skills [--dormant] [--json]; bro skills show ID; bro skills distill observe|document ID|wrap ID|converge HASH; bro skills approve HASH; bro skills sync|list',
  ],
]);

const REFERENCE_NOTES: ReadonlyMap<string, string[]> = new Map([
  [
    'skills',
    [
      'Bare `bro skills` lists active locked catalog rows; `--dormant` lists dormant rows with machine-readable reason codes.',
      '`bro skills list` is the legacy declared ↔ locked ↔ installed dependency reconcile, not the lifecycle catalog. `ID` is the required skill identifier for `show`.',
      'Distillation is local-only: `observe`, `document`, `wrap`, and `converge` write inspectable machine state; `approve HASH` is interactive and records only the exact artifact tree hash.',
    ],
  ],
]);

/** The command signature — the `a|b|c` subcommand list a registry
 *  summary embeds ("Agent supervisor — status|up|down over …"),
 *  rendered as `bro <name> <list>`; absent when the summary declares
 *  none. Commands whose subcommands carry positional arguments use the
 *  explicit override because the compressed registry summary cannot
 *  represent that grammar. */
interface SummaryScan {
  text: string;
  start: number;
}

function subcommandTokenEnd(scan: SummaryScan): number {
  const first = scan.text.at(scan.start) ?? '';
  if (!/^[a-z0-9]$/.test(first)) return scan.start;
  let end = scan.start + 1;
  while (/^[a-z0-9-]$/.test(scan.text.at(end) ?? '')) end += 1;
  return end;
}

function compressedListAt(scan: SummaryScan): string | undefined {
  if (!/^[a-z]$/.test(scan.text.at(scan.start) ?? '')) return undefined;
  let end = subcommandTokenEnd(scan);
  let pipes = 0;
  while (scan.text.at(end) === '|') {
    const next = subcommandTokenEnd({ text: scan.text, start: end + 1 });
    if (next === end + 1) break;
    pipes += 1;
    end = next;
  }
  if (pipes === 0) return undefined;
  return scan.text.slice(scan.start, end);
}

/** Extract the compressed `a|b|c` token with a bounded scanner rather
 *  than nested regex repetition. Starting positions inside `--flag` are
 *  still visible, matching the legacy signature extraction. */
function compressedSubcommands(summary: string): string | undefined {
  for (let start = 0; start < summary.length; start += 1) {
    const compressed = compressedListAt({ text: summary, start });
    if (compressed !== undefined) return compressed;
  }
  return undefined;
}

function signature(r: Row): string | undefined {
  const override = SIGNATURE_OVERRIDES.get(r.name);
  if (override !== undefined) return override;
  const compressed = compressedSubcommands(r.summary);
  return compressed === undefined ? undefined : `bro ${r.name} ${compressed}`;
}

/** `a|b` subcommand signature in a registry summary — same extraction
 *  `signature()` uses; compared against the published manifest's subs.
 *  Tokens spelled `--x` elsewhere in the summary are flags
 *  (`--json|install|uninstall` leaks `json`), not subs. */
function currentSubs(r: Row): string[] {
  const compressed = compressedSubcommands(r.summary);
  if (compressed === undefined) return [];
  return compressed.split('|').filter(s => !hasFlagWord(r.summary, `--${s}`));
}

/** The npm version boundary for this command: the published version
 *  that ships it, a `— new in <next>` tail when main grew subs the
 *  tarball lacks, or `unreleased` when the tarball has no such command. */
function npmRow(r: Row): string | undefined {
  if (published === undefined) {
    return undefined;
  }
  const subs = Object.getOwnPropertyDescriptor(published.commands, r.name)?.value;
  if (subs === undefined) {
    return `unreleased — lands in \`${published.next}\``;
  }
  const missing = currentSubs(r).filter(s => !subs.includes(s));
  if (missing.length === 0) {
    return `\`${published.version}\``;
  }
  return `\`${published.version}\` — new in \`${published.next}\`: ${missing.join(', ')}`;
}

function frontmatterLines(r: Row): string[] {
  return [
    '---',
    `title: "${esc(`bro ${r.name}`)}"`,
    `description: "${esc(r.summary)}"`,
    '---',
    '',
    `**\`bro ${r.name}\`** — ${plain(r.summary)}`,
  ];
}

function signatureLines(r: Row): string[] {
  const sig = signature(r);
  const signatureRows = sig === undefined ? [] : ['', `\`${sig}\``];
  const notes = (REFERENCE_NOTES.get(r.name) ?? []).flatMap(note => ['', note]);
  return [...signatureRows, ...notes];
}

function present(value: string | undefined, render: (value: string) => string): string | undefined {
  return value === undefined ? undefined : render(value);
}

function planRow(r: Row): string | undefined {
  if (!r.plan) return undefined;
  return `| plan | \`kind = "${r.name}"\` (v${r.planVersion ?? 1}) |`;
}

function optionalMetadataRows(r: Row): Array<string | undefined> {
  return [
    present(npmRow(r), value => `| npm latest | ${value} |`),
    present(r.skill, value => `| skill | \`${value}\` |`),
    present(r.configKey, value => `| config | \`${value}\` in bro.config |`),
    planRow(r),
    present(GUIDES[r.name], value => `| guide | [commands/${value}](/docs/commands/${value}) |`),
  ];
}

function metadataTableLines(r: Row): string[] {
  const optional = optionalMetadataRows(r).filter((row): row is string => row !== undefined);
  return ['', '| | |', '| --- | --- |', `| group | \`${groupOf(r)}\` |`, ...optional, ''];
}

function aliasTargetLine(r: Row, visible: Set<string>, target: string): string {
  if (visible.has(target)) {
    return `Alias for [\`bro ${target}\`](/docs/reference/${target}) — see that page.`;
  }
  // a hidden/internal target has no page to link — name it, don't promise one
  return `Alias for \`bro ${r.aliasOf ?? target}\` (internal — no reference page).`;
}

function aliasLines(r: Row, visible: Set<string>): string[] {
  // the loader doesn't type-check aliasOf — a non-string would throw
  // here and abort the whole generation; treat drift as "no alias"
  if (typeof r.aliasOf !== 'string' || r.aliasOf === '') return [];
  const target = r.aliasOf.split(' ')[0] ?? r.aliasOf;
  const deprecated = r.deprecated === undefined ? [] : ['', `> Deprecated — ${r.deprecated}`];
  return [aliasTargetLine(r, visible, target), ...deprecated, ''];
}

function page(r: Row, visible: Set<string>): string {
  return (
    [
      ...frontmatterLines(r),
      ...signatureLines(r),
      ...metadataTableLines(r),
      ...aliasLines(r, visible),
    ].join('\n') + '\n'
  );
}

const visible = new Set(rows.filter(r => !r.hidden).map(r => r.name));
const files = new Map<string, string>();

/** A page name must be a filename — an external plugin's name lands in
 *  `<name>.md` verbatim, so `../../../../README` would write outside
 *  reference/. Anything else is skipped loudly, never written. */
const SAFE_PAGE = /^[a-z0-9][a-z0-9._-]*$/;

for (const r of rows) {
  // external plugins resolve from the CALLER's config — generated
  // pages must be the core registry only or output varies by checkout
  if (r.hidden || r.external) continue;
  if (!SAFE_PAGE.test(r.name)) {
    console.error(`skip: unsafe page name "${r.name}" — not a filename`);
    continue;
  }
  files.set(`${r.name}.md`, page(r, visible));
}

// meta.json — grouped sections in fixed order, registry order inside
const grouped = new Map<string, string[]>();
for (const r of rows) {
  if (r.hidden || r.external || !SAFE_PAGE.test(r.name)) continue;
  const g = groupOf(r);
  const names = grouped.get(g) ?? [];
  names.push(r.name);
  grouped.set(g, names);
}
const pages: string[] = [];
for (const g of [...GROUP_ORDER, ...[...grouped.keys()].filter(k => !GROUP_ORDER.includes(k))]) {
  const names = grouped.get(g);
  if (names === undefined) continue;
  pages.push(`---${GROUP_LABELS.get(g) ?? g}---`, ...names);
}
files.set('meta.json', JSON.stringify({ pages }, null, 2) + '\n');

function generatedFileText(path: string): string | undefined {
  if (ioPathKind(path) !== 'file') return undefined;
  return ioReadText(path);
}

function writeGeneratedFile(path: string, content: string): void {
  ioWriteText(path, content);
}

const check = process.argv.includes('--check');
if (!check) {
  mkdirSync(outDir, { recursive: true });
}
const onDisk = existsSync(outDir) ? new Set(readdirSync(outDir)) : new Set<string>();
let drift = 0;
for (const [name, content] of files) {
  const p = join(outDir, name);
  if (generatedFileText(p) !== content) {
    if (check) {
      console.error(`stale: reference/${name}`);
      drift++;
    } else {
      writeGeneratedFile(p, content);
    }
  }
  onDisk.delete(name);
}
for (const extra of onDisk) {
  if (check) {
    console.error(`stray: reference/${extra} — not in the registry`);
    drift++;
  } else {
    rmSync(join(outDir, extra));
  }
}
if (check && drift > 0) {
  console.error(`${drift} stale file(s) — run \`npm run gen:command-docs\``);
  process.exit(1);
}
if (!check) {
  console.log(`reference/: ${files.size - 1} pages + meta.json`);
}
