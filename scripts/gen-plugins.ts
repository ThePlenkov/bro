/**
 * gen-plugins — materialize per-client plugin adapters under plugins/.
 *
 * The repo root is the Agent Plugin (plugin.json + skills/ per
 * agent-plugins.org and agentskills.io) and the provider plugin. Host
 * directories carry only that client's extras (manifest, hooks). Codex
 * installs the repo root, so it does not get a skills tree of its own.
 *
 *   plugins/devin/bro/   plugin.json + hooks.json copied from root
 *   .claude-plugin/plugin.json  Claude manifest at the repo root; skills
 *                        are ./skills/. The hook map is Claude-only:
 *                        plugins/claude/bro/hooks/hooks.json
 *   .codex-plugin/plugin.json  Codex manifest at the repo root; skills
 *                        resolve to ./skills/, hooks to the hand-written
 *                        plugins/codex/bro/hooks/hooks.json
 *   plugins/cursor/bro/  .cursor-plugin/plugin.json + hooks/hooks.json
 *                        (Cursor event names, command shape, output schema)
 *
 * Claude and Codex install the repo root, so neither gets a skills tree
 * of its own. Other adapters still link skills/ until their marketplace
 * does the same. Each of those copies hooks/run.sh. Claude and Codex
 * hooks wiring is authored by hand — Cursor's hooks.json is generated from
 * the event map below. `check:plugins` fails CI when an adapter drifts.
 *
 * `/bro` is the one dispatcher command every client ships: the canonical
 * content is skills/bro/SKILL.md (provider skills ARE slash commands, and
 * every skills/-linked client resolves the same file); Claude's native
 * surface is commands/bro.md, generated here from that body so
 * `check:plugins` catches drift.
 *
 *   node scripts/gen-plugins.ts           # write
 *   node scripts/gen-plugins.ts --check   # verify freshness, exit 1 on drift
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURSOR_SELF_TOOL_MATCHER } from '../packages/cli/src/cursor-hook.ts';
import { providerHooksJson } from '../packages/devin/src/plugin.ts';
import { bundleAdapter } from './bundle-adapter.ts';
import { renderSkillCommand, SkillCommandError, skillCommands } from './skill-command.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const drift = [];
const CHECK = process.argv.includes('--check');
const SYNC_VERSION = process.argv.includes('--sync-version');
if (SYNC_VERSION && CHECK) {
  console.error('--sync-version writes files — cannot combine with --check');
  process.exit(1);
}

function readJson(rel) {
  try {
    return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
  } catch (err) {
    console.error(`${rel}: failed to read or parse — ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

// the published CLI version is the release truth — every manifest must match
const cliVersion = readJson('packages/cli/package.json').version;

// release bumps packages/*/package.json only; --sync-version stamps that
// version into every hand-maintained manifest BEFORE the equality checks,
// so a release PR can't fail check:plugins on a stale version field
const MARKETPLACES = [
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.omp-plugin/marketplace.json',
];
if (SYNC_VERSION) {
  // surgical replace — reserializing churns unrelated formatting
  for (const f of ['plugin.json', ...MARKETPLACES]) {
    const p = join(ROOT, f);
    const text = readFileSync(p, 'utf8');
    const synced = text.replace(/"version":\s*"[^"]+"/g, () => `"version": "${cliVersion}"`);
    if (synced !== text) {
      writeFileSync(p, synced);
    }
  }
}

const manifest = readJson('plugin.json');

// One vision, host-specific expressions. These strings are the generated
// manifest/readme surface; specs/bro-vision-alignment.md owns the matrix.
const CLAUDE_DESCRIPTION =
  "Claude Code adapter for bro's bookkeeping core, orchestration engine, and self-correction machinery. Ships today: shared skills in migration toward instruction programs plus lifecycle hooks for rehydration, prompt context, post-tool bookkeeping and gate arming, and the stop gate. Direction: limited facade core plus unbounded plugin marketplace.";
const CODEX_DESCRIPTION =
  "Codex adapter for bro's bookkeeping core, orchestration engine, and self-correction machinery. Ships today: shared skills in migration toward instruction programs, Codex operating instructions, and lifecycle hooks that rehydrate state, handle compaction, answer bro/bd permission requests, and run the stop gate. Direction: limited facade core plus unbounded plugin marketplace.";
const CURSOR_DESCRIPTION =
  "Cursor plugin for bro's bookkeeping core, orchestration engine, and self-correction machinery. Ships today: shared skills in migration toward instruction programs plus Cursor-native hooks for rehydration, prompt context, post-tool arming, scoped bro/bd approval, and one stop-gate follow-up. Direction: limited facade core plus unbounded plugin marketplace.";
const DEVIN_DESCRIPTION =
  "Devin adapter for bro's bookkeeping core, orchestration engine, and self-correction machinery. Ships today: shared skills in migration toward instruction programs plus Devin-native hooks for rehydration, post-compaction recovery, prompt context, post-tool bookkeeping and gate arming, scoped bro/bd approval, and the stop gate. Direction: limited facade core plus unbounded plugin marketplace.";
const OMP_DESCRIPTION =
  "omp full plugin package for bro's bookkeeping core, orchestration engine, and self-correction machinery: live board, shared skills in migration toward instruction programs, lifecycle hooks, native stop gate, tool guard, watchdog brief, and mode bridges into Plan, Goal, Vibe, Prewalk and Advisor. Direction: limited facade core plus unbounded plugin marketplace.";

// null/array/index signature all index cleanly per-field — only a plain
// object may reach the field checks below
if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
  console.error('plugin.json: top-level value must be an object');
  process.exit(1);
}

// agent-plugins 1.0 shape — hand-rolled check (no ajv dep): a malformed
// manifest currently only fails at the client plugin install step
const REQUIRED_STRING_FIELDS = ['name', 'version', 'description'];
const KNOWN_TOP_LEVEL = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
]);
for (const f of REQUIRED_STRING_FIELDS) {
  if (typeof manifest[f] !== 'string' || manifest[f].trim() === '') {
    console.error(`plugin.json: "${f}" must be a non-empty string`);
    process.exit(1);
  }
}
for (const k of Object.keys(manifest)) {
  if (!KNOWN_TOP_LEVEL.has(k)) {
    // warn only — the spec can add fields; typos surface here too
    console.error(`plugin.json: warning — unknown top-level field "${k}"`);
  }
}
// trim guard first — JS $ matches before a trailing \n, so "bro\n" would
// pass the pattern alone; surrounding whitespace is never a valid slug
if (
  manifest.name !== manifest.name.trim() ||
  !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(manifest.name)
) {
  console.error(`plugin.json: name "${manifest.name}" is not a valid plugin slug`);
  process.exit(1);
}
// semver.org rules — one monolithic regex trips complexity gates, so
// split: numeric fields forbid leading zeros; prerelease/build are
// dot-separated identifiers (prerelease ids can't be all-digit-with-zero)
const SEMVER_CORE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SEMVER_PRE_ID = /^(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)$/;
const SEMVER_BUILD_ID = /^[0-9a-zA-Z-]+$/;
function isSemver(v) {
  const [head, build, ...extra] = v.split('+');
  if (
    extra.length > 0 ||
    (build !== undefined && !build.split('.').every(s => SEMVER_BUILD_ID.test(s)))
  ) {
    return false;
  }
  const dash = head.indexOf('-');
  const core = dash === -1 ? head : head.slice(0, dash);
  const pre = dash === -1 ? undefined : head.slice(dash + 1);
  return (
    SEMVER_CORE.test(core) &&
    (pre === undefined || pre.split('.').every(s => SEMVER_PRE_ID.test(s)))
  );
}
if (!isSemver(manifest.version)) {
  console.error(`plugin.json: version "${manifest.version}" is not semver`);
  process.exit(1);
}
if (manifest.version !== cliVersion) {
  console.error(`plugin.json: version ${manifest.version} != packages/cli version ${cliVersion}`);
  process.exit(1);
}
for (const m of MARKETPLACES) {
  for (const p of readJson(m).plugins ?? []) {
    if (p.version !== cliVersion) {
      console.error(
        `${m}: plugin "${p.name}" version ${p.version} != packages/cli version ${cliVersion}`
      );
      process.exit(1);
    }
  }
}

// Cursor's marketplace schema rejects a per-entry version, so this file
// is not in MARKETPLACES (nothing to stamp). The source path is the
// contract check:plugins can still enforce.
const cursorMarketplace = readJson('.cursor-plugin/marketplace.json');
const cursorEntry = (cursorMarketplace.plugins ?? []).find(p => p?.name === 'bro');
const codexMarketplace = readJson('.agents/plugins/marketplace.json');
const codexEntry = (codexMarketplace.plugins ?? []).find(p => p?.name === 'bro');
if (codexEntry?.source !== '.') {
  console.error(
    '.agents/plugins/marketplace.json: bro source must be "." — the repo root is the Agent Plugin'
  );
  process.exit(1);
}
const claudeMarketplace = readJson('.claude-plugin/marketplace.json');
const claudeEntry = (claudeMarketplace.plugins ?? []).find(p => p?.name === 'bro');
if (claudeEntry?.source !== './') {
  console.error(
    '.claude-plugin/marketplace.json: bro source must be "./" — the repo root is the plugin'
  );
  process.exit(1);
}
if (cursorMarketplace.name !== 'bro' || cursorEntry?.source !== 'plugins/cursor/bro') {
  console.error('.cursor-plugin/marketplace.json: name "bro" must source "plugins/cursor/bro"');
  process.exit(1);
}
if (cursorEntry.version !== undefined && cursorEntry.version !== cliVersion) {
  console.error(
    `.cursor-plugin/marketplace.json: version ${cursorEntry.version} != packages/cli version ${cliVersion}`
  );
  process.exit(1);
}
// omp's marketplace points at the plugin package, not the repo root —
// the omp plugin carries its own manifest and skills tree.
const ompMarketplace = readJson('.omp-plugin/marketplace.json');
const ompEntry = (ompMarketplace.plugins ?? []).find(p => p?.name === 'bro');
if (ompEntry?.source !== './plugins/omp/bro') {
  console.error(
    '.omp-plugin/marketplace.json: bro source must be "./plugins/omp/bro" — the omp plugin is its own package'
  );
  process.exit(1);
}

/** Claude/Codex manifests reuse the agent-plugins fields minus $schema. */
function clientManifest(extra = {}) {
  const { $schema: _drop, ...fields } = manifest;
  return `${JSON.stringify({ ...fields, ...extra }, null, 2)}\n`;
}

/** Devin consumes the agent-plugins shape verbatim, with only the host
 *  expression of the shared vision swapped in. */
function devinManifest() {
  return `${JSON.stringify({ ...manifest, description: DEVIN_DESCRIPTION }, null, 2)}\n`;
}

function cursorAuthorName(author) {
  if (typeof author === 'string') {
    return author.trim();
  }
  if (author && typeof author === 'object' && typeof author.name === 'string') {
    return author.name.trim();
  }
  return '';
}

/** Cursor's plugin schema is additionalProperties:false and its own
 * field set — don't spread agent-plugins fields it doesn't know. */
function cursorManifest() {
  const authorName = cursorAuthorName(manifest.author);
  const body = {
    name: manifest.name,
    displayName: 'bro',
    version: manifest.version,
    description: CURSOR_DESCRIPTION,
    ...(authorName ? { author: { name: authorName } } : {}),
    homepage: manifest.homepage,
    repository: manifest.repository,
    license: manifest.license,
    keywords: manifest.keywords,
    category: 'developer-tools',
    skills: './skills/',
    hooks: './hooks/hooks.json',
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** ${CURSOR_PLUGIN_ROOT} is a bare token so Cursor expands it before the
 * shell runs. Quoted, so a path with spaces survives. The command is the
 * thin contract every client shares — one root var, one direct run.sh
 * call, fail-fast: the launcher owns root resolution, the run_bounded
 * watchdog, the mode fast-paths, and the no-CLI answers, so a
 * manifest-level `bro hooks` fallback would only bypass all of it
 * unbounded. permission keeps its no-opinion — Cursor reads empty
 * stdout as a deny, so a run.sh that cannot exec still answers `ask`.
 * Always exit 0. */
function cursorHookCommand(event) {
  // events are code-owned literals today; keep that a checked invariant —
  // the string lands in a shell command, so a future caller passing
  // metachars must fail here, not in the generated hooks.json
  if (!/^[a-z-]+$/.test(event)) {
    throw new Error(`invalid hook event name: ${event}`);
  }
  if (event === 'permission') {
    return `"\${CURSOR_PLUGIN_ROOT}/hooks/run.sh" permission || printf '%s\\n' '{"permission":"ask"}'`;
  }
  return `"\${CURSOR_PLUGIN_ROOT}/hooks/run.sh" ${event} || true`;
}

function cursorHook(event, timeout, extra = {}) {
  return { command: cursorHookCommand(event), timeout, ...extra };
}

/** sessionStart is absent on cloud agents, and a loaded repo's
 * session-start probe measures 20–40s — the first beforeSubmitPrompt
 * does that work, so both timeouts sit above it. stop's loop_limit is
 * 1: one follow-up, then the turn ends (gates, not loops). */
function cursorHooksJson() {
  const body = {
    version: 1,
    hooks: {
      sessionStart: [cursorHook('session-start', 45)],
      preCompact: [cursorHook('pre-compact', 20)],
      beforeSubmitPrompt: [cursorHook('prompt-submit', 45)],
      postToolUse: [cursorHook('post-tool', 10, { matcher: '^Shell$' })],
      postToolUseFailure: [cursorHook('post-tool', 10, { matcher: '^Shell$' })],
      stop: [cursorHook('stop', 25, { loop_limit: 1 })],
      beforeShellExecution: [cursorHook('permission', 10, { matcher: CURSOR_SELF_TOOL_MATCHER })],
    },
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

function opencodeReadme() {
  return `# bro — opencode plugin

bro's opencode adapter carries the bookkeeping core, orchestration state,
and self-correction machinery into opencode's native V2 plugin bus
(\`https://opencode.ai/docs/build/plugins\`). This directory is a **catalog
plugin** — server, TUI, and RPC in one directory. opencode loads a plugin
as a DIRECTORY, and it raises the TUI half only for a package that also
has a server, so the three modules here belong together:

\`index.ts\` — the server half, a bundle of
\`packages/agent-plugins/opencode/src/opencode.ts\` with the shared
adapter core folded in (same build as the pi/omp extensions). A
\`Plugin.define({ id,
setup })\` default export: the context/compaction/prompt session hooks, the
tool guard + result enrichment, the permission evaluate hook, the shell env,
the bro tool namespace (\`bro_status\`, \`bro_convoy_status\`, \`bro_act_status\`,
\`bro_fleet\`, \`bro_next\`, \`bro_drill_status\`, \`bro_review_threads\`), the
\`/bro\` and \`/act\` commands, bro's skills registered into opencode's skill
registry, and the RPC registration (the \`bro\` contract: the \`board\`,
\`notify\` and \`prompt\` methods plus the \`changed\` and \`attention\` events —
the channel bro pushes state INTO opencode through).

Skills: the plugin registers the skills it finds beside itself (the checkout
layout). Installed as a directory, bro's skills reach opencode through
opencode's own plane — \`~/.agents/skills/\`, where \`bro skills sync\` puts
them — so the two paths never double-register.

\`tui.tsx\` — the terminal half, a verbatim copy of
\`packages/agent-plugins/opencode/src/tui.tsx\`. A SolidJS/OpenTUI module: the
\`sidebar.content\` slot carries a collapsible \`bro\` board (in-work beads, the
ready set, live fleet agents, the watch heartbeat), the \`session.panel\` slot
the same board full width, \`bro.status\`/\`bro.board\` keymap commands, and the
\`attention\` event renders a toast with a sound. The board arrives over RPC —
the TUI never spawns bro itself, so the widget and the model tools can never
disagree.

\`rpc.ts\` — the typed contract both halves share, a verbatim copy of
\`packages/agent-plugins/opencode/src/rpc.ts\`. The server registers it, the
TUI calls it (\`context.client.rpc(Bro)\`), and any client can reach it over
HTTP: \`POST /api/rpc/bro/<method>\` with \`{"input": {...}}\`.

All three are generated by \`npm run gen:plugins\`; \`check:plugins\` fails when
they drift.

## Install

\`\`\`sh
bro plugins install opencode            # one scope — opencode can't dedupe project+global copies
bro plugins install opencode --global   # ~/.config/opencode/plugins/bro/
bro plugins install opencode --local    # <repo>/.opencode/plugins/bro/
\`\`\`

Repo-distributed: this directory inside a bro clone is itself the adapter —
point opencode at it, or let \`bro plugins install --local\` copy the three
modules into the project's \`.opencode/plugins/bro/\`.

The in-process TypeScript module resolves the CLI as local dist (bundled sibling or the
checkout's \`packages/cli/dist/index.js\` found walking up), then \`bro\`
on PATH passing the \`bro hooks\` probe, then \`npx -y --prefer-offline
@broject/bro@${manifest.version}\`. Every hook call is async and
fail-open — a missing CLI means no context, never an error.
`;
}

function kiloReadme() {
  return `# bro — kilo plugin

bro's kilo adapter carries the bookkeeping core, orchestration state, and
self-correction machinery into kilo's native plugin bus: bro subcommands
as a tool, session-start rehydration, a stop-gate warn on \`session.idle\`,
and auto-approve for bro/bd shell calls. \`bro.ts\` is a bundle of
\`packages/agent-plugins/kilo/src/kilo.ts\` with the shared adapter core
folded in (same build as the pi/omp extensions), generated by
\`npm run gen:plugins\`; \`check:plugins\` fails when it drifts.

## Install

\`\`\`sh
bro plugins install kilo            # one scope — kilo can't dedupe project+global copies
bro plugins install kilo --global   # ~/.config/kilo/bro/bro.ts + kilo.json plugin[] entry
bro plugins install kilo --local    # <repo>/.kilo/plugin/bro.ts
\`\`\`

The module imports \`@kilocode/plugin\` — kilo provisions a
\`package.json\` + \`node_modules\` in any config dir that carries a
\`plugin/\` folder, so the specifier resolves inside kilo's plugin
environment. Local installs are auto-loaded from \`.kilo/plugin/\`;
global installs register a \`file:///\` entry in
\`~/.config/kilo/kilo.json\`.

The module resolves the CLI as the checkout's
\`packages/cli/dist/index.js\` found walking up, then \`bro\` on PATH.
Every hook call is fail-open — a missing CLI means no context, never an
error.
`;
}

function piReadme() {
  return `# bro — pi extension

bro's pi extension carries the bookkeeping core, orchestration state, and
self-correction machinery into pi's in-process extension API: the live
project board on pi's TUI plus the lifecycle mechanics the shell adapters
carry. \`bro.ts\` is generated from \`packages/agent-plugins/*/src/pi.ts\` —
the shared adapter core folded into one self-contained module (node
builtins only) by \`npm run gen:plugins\`; \`check:plugins\` fails when it
drifts.

## What it wires

- **board widget** — \`bro status --json\` rendered via
  \`ctx.ui.setWidget\`/\`setStatus\`, refreshed on session start, turn
  end, and agent settle.
- **lifecycle** — pi events → \`bro hooks <event>\`: session-start and
  post-compaction rehydration injected once as a hidden context message,
  pre-compact carried across, prompt-submit nudges, post-tool arming,
  and \`agent_before_settle\` → the stop gate (a real gate: block lands
  the blocker as a message and continues the turn, once per session).
- **\`/bro\`** — bare refreshes the board; \`/bro act|next|fleet|…\`
  runs the CLI and drops the output into the transcript.
- **\`bro_status\` tool** — the board JSON as a model-callable read.

## Install

\`\`\`sh
bro plugins install pi            # one scope — pi can't dedupe project+global copies
bro plugins install pi --global   # ~/.pi/agent/extensions/bro.ts
bro plugins install pi --local    # <repo>/.pi/extensions/bro.ts
\`\`\`

Pi discovers extensions from \`<cwd>/.pi/extensions/\` and
\`~/.pi/agent/extensions/\` (jiti loads the raw .ts — no build needed),
or load it ad hoc: \`pi --extension <path>/bro.ts\`.

The in-process TypeScript module resolves the CLI as local dist (bundled sibling or the
checkout's \`packages/cli/dist/index.js\` found walking up), then \`bro\`
on PATH passing the \`bro hooks\` probe, then \`npx -y --prefer-offline
@broject/bro@${manifest.version}\`. Every call is async and fail-open —
a missing CLI or a non-bro directory means no widget and no context,
never an error.
`;
}

/** The omp plugin manifest — the `omp.extensions` entry point plus the
 *  metadata omp's plugin manager and marketplace show. */
function ompManifest() {
  return `${JSON.stringify(
    {
      name: 'bro',
      version: manifest.version,
      description: OMP_DESCRIPTION,
      author: { name: 'Petr Plenkov' },
      homepage: 'https://broject.dev',
      repository: {
        type: 'git',
        url: 'git+https://github.com/ThePlenkov/bro.git',
        directory: 'plugins/omp/bro',
      },
      license: 'MIT',
      keywords: [
        'agent-rig',
        'orchestration',
        'fleet',
        'convoy',
        'mesh',
        'pr-review',
        'merge-gate',
        'review-debt',
        'beads',
        'agent-workflow',
      ],
      omp: { extensions: ['./bro.ts'] },
    },
    null,
    2
  )}\n`;
}

function ompReadme() {
  return `# bro — omp plugin

bro's full omp plugin package carries the bookkeeping core, orchestration
state, and self-correction machinery into omp's in-process extension API:
the live project board, the lifecycle mechanics, the shared skills link,
the pre-tool guard, \`WATCHDOG.md\`, and the mode bridges. Both install paths
carry the extension's board, lifecycle wiring, and native stop gate; the
difference is that \`bro clients install omp\` writes only the loose
\`bro.ts\` extension without those package-only files. The extension itself is
generated from \`packages/agent-plugins/*/src/omp.ts\` — the shared adapter
core folded into one self-contained module (node builtins only) by
\`npm run gen:plugins\`; \`check:plugins\` fails when it drifts.

## What it wires

- **board widget** — \`bro status --json\` rendered via
  \`ctx.ui.setWidget\`/\`setStatus\`, refreshed on session start, turn
  end, and after a gate.
- **lifecycle** — omp events → \`bro hooks <event>\`: session-start and
  post-compaction rehydration injected once as a hidden context message,
  pre-compact carried across, prompt-submit nudges, post-tool arming,
  and \`session_stop\` → the stop gate.
- **the stop gate is native** — omp's \`session_stop\` accepts
  \`{decision:"block", reason}\` and re-fires with
  \`stop_hook_active: true\`. bro's gate maps straight onto it, and
  omp's flag goes straight back into bro's hook payload. No synthetic
  re-prompt, no hand-rolled continuation.
- **\`/bro\`** — bare refreshes the board; \`/bro act|next|fleet|…\`
  runs the CLI and drops the output into the transcript.
- **\`bro_status\` tool** — the board JSON as a model-callable read.

## The mode bridges

omp already has Plan, Goal, Vibe, Prewalk and Advisor. bro does not
reimplement them — it supplies the state they cannot have. See
\`modes.ts\` for the full mapping; the short version:

| omp mode | what bro adds |
| --- | --- |
| Plan | the bead and spec the plan must answer, plus the claims in flight |
| Goal | the bead the objective belongs to, and the judge that says "met" |
| Vibe | the claims — who owns which bead, so two workers never edit one |
| Prewalk | the provider routing that says which model is fast *here* |
| Advisor | \`WATCHDOG.md\` — bro's review priorities, plus the debt ledger |

## Install

\`\`\`sh
omp plugin install ./plugins/omp/bro     # from a checkout
omp plugin install bro@bro               # from the marketplace
\`\`\`

Or load it ad hoc: \`omp --extension ./plugins/omp/bro/bro.ts\`.

The in-process TypeScript module resolves the CLI as local dist (bundled sibling or the
checkout's \`packages/cli/dist/index.js\` found walking up), then \`bro\`
on PATH passing the \`bro hooks\` probe, then \`npx -y --prefer-offline
@broject/bro@${manifest.version}\`. Every call is async and fail-open —
a missing CLI or a non-bro directory means no widget and no context,
never an error.
`;
}

function cursorReadme() {
  return `# bro — Cursor plugin

bro's Cursor plugin connects the shared skills tree — mixed today,
migrating toward instruction programs — to the bookkeeping core,
orchestration state, and self-correction machinery through Cursor-native
lifecycle hooks. This directory is the Cursor plugin — skills plus hooks;
the mechanics stay in the \`bro\` CLI.

## Install

In Cursor:

\`\`\`text
/add-plugin https://github.com/ThePlenkov/bro
\`\`\`

Then install **bro** from Customize. The marketplace manifest is
\`.cursor-plugin/marketplace.json\` at the repo root; this directory is
the plugin it points at.

For a local checkout, symlink \`plugins/cursor/bro\` to
\`~/.cursor/plugins/local/bro\`. \`skills\` in that directory is a link to
the repository \`skills/\` tree — one copy for every client — so the
adapter has to stay inside the checkout.

Context and stop hooks stay quiet until the workspace opts in
(\`bro.config.json\` or \`.beads/\`, which \`bro setup\` writes). A missing
CLI or a timeout never stalls the session. \`beforeShellExecution\` still
answers when the workspace has not opted in — Cursor treats an empty
reply as a deny. A plain \`bro\` / \`bd\` / \`npx @broject/bro\` is allowed;
anything else that matched is left as a prompt.

## Hooks

| Cursor hook | bro event | Effect |
| --- | --- | --- |
| \`sessionStart\` | \`session-start\` | Rehydrate beads, drill, debt, and PR state |
| \`beforeSubmitPrompt\` | \`prompt-submit\` | Prompt context. The first one also rehydrates when \`sessionStart\` did not run (cloud agents) |
| \`preCompact\` | \`pre-compact\` | Drop the rehydration mark so the next prompt reloads state |
| \`postToolUse\` / \`postToolUseFailure\` | \`post-tool\` | Arm the stop gate, cite the governing skill, drain \`bro notify\` |
| \`stop\` | \`stop\` | One follow-up when this session armed a gate (\`loop_limit: 1\`) |
| \`beforeShellExecution\` | \`permission\` | Auto-approve a plain \`bro\` / \`bd\` / \`npx @broject/bro\` command |

A chained command (\`bro act status && …\`) is not auto-approved.

Requires Node ≥ 26.4. The hook resolves a built checkout, then \`bro\` on
PATH, then \`npx -y @broject/bro@${manifest.version}\`.
`;
}

/** Reduce the CLI contract to the rows /bro completion can consume.
 *  Hidden rows are omitted entirely; subs keep only their machine-declared
 *  keys. The generated adapter embeds this serialized form rather than the
 *  whole contract so generated bundles do not carry unrelated flag/exit
 *  schemas. */
function completionCommandRow(command) {
  const row = {
    summary: command?.summary,
    spellings: Array.isArray(command?.spellings)
      ? command.spellings.filter(spelling => typeof spelling === 'string')
      : undefined,
  };
  const subs = Object.keys(command?.contract?.subs ?? {}).sort((a, b) => a.localeCompare(b));
  if (subs.length === 0) {
    return row;
  }
  return { ...row, contract: { subs: Object.fromEntries(subs.map(sub => [sub, {}])) } };
}

function completionContractJson() {
  const cli = readJson('contract/cli.json');
  const groups = Object.fromEntries(
    Object.entries(cli.groups ?? {}).map(([name, group]) => [name, { summary: group?.summary }])
  );
  const commands = Object.fromEntries(
    Object.entries(cli.commands ?? {})
      .filter(([, command]) => command?.hidden !== true)
      .map(([name, command]) => [name, completionCommandRow(command)])
  );
  return JSON.stringify({ groups, commands });
}

function completionContractModule() {
  return `// GENERATED from contract/cli.json by scripts/gen-plugins.ts — do not hand-edit.
// eslint-disable-next-line xss/no-mixed-html -- serialized completion-contract JSON, not HTML.
export const BRO_COMPLETION_CONTRACT_JSON = ${JSON.stringify(completionContractJson())};
`;
}

// Materialize the adapter-core contract module before bundling: rolldown
// reads this file while building the standalone pi/omp adapters, and check
// mode records it as drift like every other generated artifact.
emit('packages/agent-plugins/adapter-core/src/completion-contract.ts', completionContractModule());

/** Per-adapter opt-outs — opencode plugins are bare modules: no skills
 *  tree, no shell hook launcher. Anything not listed gets both. */
const ADAPTER_OPTS: Record<string, { skills?: boolean; runSh?: boolean }> = {
  'plugins/opencode/bro': { skills: false, runSh: false },
  'plugins/kilo/bro': { skills: false, runSh: false },
  'plugins/pi/bro': { skills: false, runSh: false },
  // omp loads hook modules, not the shell launcher: the omp plugin's
  // hook is hooks/pre/permission.ts, and omp discovers .ts/.js children
  // of hooks/pre and hooks/post. A run.sh there is dead weight.
  'plugins/omp/bro': { runSh: false },
  // Claude and Codex install the repo root. A skills entry in the
  // adapter would be a second package. Claude's hook map stays in the
  // adapter; the shared hooks/ dir is only run.sh.
  'plugins/codex/bro': { skills: false },
  'plugins/claude/bro': { skills: false, runSh: false },
};

// The bundles below are built from the adapter SOURCES — the npx fallback
// pin inside them must already be the release version when rolldown reads
// the file. Stamping sources after bundling (the pre-fix order) ships
// bundles pinned one release behind (bro-6ntui: every release PR carried
// bro@<previous> in its regenerated adapters). The full VERSIONED_SOURCES
// pass further down still corrects generated artifacts; this early pass
// covers only the four adapter entrypoints the bundler reads.
const ADAPTER_SOURCE_ENTRIES = [
  'packages/agent-plugins/opencode/src/opencode.ts',
  'packages/agent-plugins/pi/src/pi.ts',
  'packages/agent-plugins/omp/src/omp.ts',
  'packages/agent-plugins/kilo/src/kilo.ts',
];
const ADAPTER_PIN_RE = /@broject\/bro@[\w.:-]+/g;
for (const src of ADAPTER_SOURCE_ENTRIES) {
  const p = join(ROOT, src);
  if (!existsSync(p)) continue;
  const text = readFileSync(p, 'utf8');
  const synced = text.replace(ADAPTER_PIN_RE, `@broject/bro@${manifest.version}`);
  if (!CHECK && synced !== text) writeFileSync(p, synced);
}

// files written per adapter — value is source path, [text] literal
// content, or null for a hand-written file that must already exist
const ADAPTERS = {
  'plugins/opencode/bro': {
    // the v2 catalog plugin — one directory, three modules. opencode
    // loads a plugin as a directory and raises the TUI half only for a
    // package that also has a server, so they belong together. The
    // server half is BUNDLED like pi/omp: the shared adapter core is
    // folded in and rpc.ts inlines with it; the emitted rpc.ts stays
    // for tui.tsx, which imports it relatively.
    'index.ts': [
      await bundleAdapter('packages/agent-plugins/opencode/src/opencode.ts', {
        external: [/^@opencode\/plugin/],
      }),
    ],
    'tui.tsx': 'packages/agent-plugins/opencode/src/tui.tsx',
    'rpc.ts': 'packages/agent-plugins/opencode/src/rpc.ts',
    'README.md': [opencodeReadme()],
  },
  'plugins/kilo/bro': {
    // BUNDLED like pi/omp: the adapter imports the shared core, and the
    // shipped file has to stand alone — kilo loads it with no
    // node_modules to resolve against. `@kilocode/plugin` stays an
    // import: the host provides it.
    'bro.ts': [
      await bundleAdapter('packages/agent-plugins/kilo/src/kilo.ts', {
        external: [/^@kilocode\/plugin/],
      }),
    ],
    'README.md': [kiloReadme()],
  },
  'plugins/pi/bro': {
    // BUNDLED, not copied: the adapter imports the shared core
    // (packages/agent-plugins/*/src/), and the shipped file has to stand
    // alone — jiti loads it with no node_modules to resolve against.
    'bro.ts': [await bundleAdapter('packages/agent-plugins/pi/src/pi.ts')],
    'README.md': [piReadme()],
  },
  'plugins/omp/bro': {
    // BUNDLED, not copied: the adapter imports the shared core
    // (packages/agent-plugins/*/src/), and the shipped file has to stand
    // alone — the host loads it with no node_modules to resolve
    // against. The bundle folds the core in; see scripts/bundle-adapter.ts.
    'bro.ts': [await bundleAdapter('packages/agent-plugins/omp/src/omp.ts')],
    'modes.ts': 'packages/agent-plugins/omp/src/omp-modes.ts',
    'package.json': [ompManifest()],
    'WATCHDOG.md': 'packages/agent-plugins/omp/src/omp-assets/WATCHDOG.md',
    'hooks/pre/permission.ts': 'packages/agent-plugins/omp/src/omp-hook.ts',
    'README.md': [ompReadme()],
  },
  'plugins/devin/bro': {
    'plugin.json': [devinManifest()],
    'hooks.json': [providerHooksJson()],
  },
  'plugins/claude/bro': {
    // hand-written (Claude event names). Not hooks/hooks.json: that path
    // is the shared launcher directory, and Claude's root var stays here.
    'hooks/hooks.json': null,
  },
  'plugins/codex/bro': {
    // hand-written (Codex event names) — listed so --check doesn't flag it.
    // The manifest lives at the repo root: this directory is hooks only.
    'hooks/hooks.json': null,
    'INSTRUCTIONS.md': null,
  },
  'plugins/cursor/bro': {
    '.cursor-plugin/plugin.json': [cursorManifest()],
    'hooks/hooks.json': [cursorHooksJson()],
    'README.md': [cursorReadme()],
    LICENSE: 'LICENSE',
  },
};

// the npx fallback pin always equals plugin.json's version — rewrite it in
// the hook sources so a version bump can't leave a stale pin behind
const VERSIONED_SOURCES = [
  'hooks.json',
  'hooks/run.sh',
  'plugins/codex/bro/hooks/hooks.json',
  // the materialized opencode modules carry the npx fallback pin
  'packages/agent-plugins/opencode/src/opencode.ts',
  // the pi, omp and kilo extensions carry the same pin
  'packages/agent-plugins/pi/src/pi.ts',
  'packages/agent-plugins/omp/src/omp.ts',
  'packages/agent-plugins/kilo/src/kilo.ts',
  // the integrations/ install surface (`bro plugins install` copies from
  // here) carries exact npx fallback pins and README install examples —
  // nothing else regenerates these committed files, so a release must
  // stamp them or documented install paths serve the ancient CLI
  // (bro-5q2ev)
  'integrations/opencode/index.ts',
  'integrations/opencode/README.md',
  'integrations/omp/bro.ts',
  'integrations/omp/README.md',
  'integrations/pi/bro.ts',
  'integrations/pi/README.md',
  'integrations/cursor/README.md',
  'integrations/kilo/bro.ts',
  'integrations/kilo/README.md',
];
const PIN_RE = /@broject\/bro@[\w.:-]+/g;

/** Remove symlinked path components above `path` so generated writes can't
 *  follow a link outside the checkout. Returns true when drift was recorded
 *  (check mode) so the caller can skip. */
function guardSymlinkedParents(path) {
  const parts = path.split(/[\\/]/);
  let cur = ROOT;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    let pst: ReturnType<typeof lstatSync> | undefined;
    try {
      pst = lstatSync(cur);
    } catch {
      pst = undefined;
    }
    if (!pst?.isSymbolicLink()) {
      continue;
    }
    if (CHECK) {
      drift.push(path);
      return true;
    }
    rmSync(cur, { recursive: true, force: true });
  }
  return false;
}

function emit(path, content) {
  const p = join(ROOT, path);
  // Guard every path component: if any parent (or the file itself) is a
  // symlink, the write/read would follow it and could touch a file outside
  // the checkout. Treat a symlinked component as stale drift in check mode
  // and remove + recreate it as a real directory in write mode.
  if (guardSymlinkedParents(path)) {
    return;
  }
  // lstat, not exists/stat: a stale directory or symlink where a file is
  // expected must be REPLACED — readFileSync would crash on the dir and
  // writeFileSync would write through the link to an external target
  let st;
  try {
    st = lstatSync(p);
  } catch {
    st = undefined;
  }
  const stale = st !== undefined && (st.isDirectory() || st.isSymbolicLink());
  if (CHECK) {
    if (st === undefined || stale || readFileSync(p, 'utf8') !== content) {
      drift.push(path);
    }
    return;
  }
  if (stale) {
    rmSync(p, { recursive: true, force: true });
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

// The provider-owned hook manifest is generated like every other artifact.
emit('hooks.json', providerHooksJson());

// keep every `@broject/bro@…` npx pin equal to plugin.json's version
for (const src of VERSIONED_SOURCES) {
  const p = join(ROOT, src);
  if (!existsSync(p)) {
    drift.push(src);
    continue;
  }
  const text = readFileSync(p, 'utf8');
  const synced = text.replace(PIN_RE, `@broject/bro@${manifest.version}`);
  if (CHECK ? synced !== text : false) {
    drift.push(src);
  } else if (!CHECK && synced !== text) {
    writeFileSync(p, synced);
  }
}

// skill frontmatter pins the MAJOR line (`Requires: npx -y @broject/bro@0`)
// — rewrite every skills/*/SKILL.md pin to plugin.json's major so the
// version-bump commit flips the whole tree at once and a hand-edited
// foreign major surfaces as check:plugins drift
const PIN_MAJOR_RE = /@broject\/bro@\d+/g;
const skillsRoot = join(ROOT, 'skills');
for (const name of readdirSync(skillsRoot).sort()) {
  const p = join(skillsRoot, name, 'SKILL.md');
  if (!existsSync(p)) {
    continue;
  }
  const text = readFileSync(p, 'utf8');
  const synced = text.replace(PIN_MAJOR_RE, `@broject/bro@${manifest.version.split('.')[0]}`);
  if (CHECK ? synced !== text : false) {
    drift.push(`skills/${name}/SKILL.md`);
  } else if (!CHECK && synced !== text) {
    // a symlinked SKILL.md is a pointer managed elsewhere — writing
    // through it could land outside this checkout; report, don't write
    if (lstatSync(p).isSymbolicLink()) {
      drift.push(`skills/${name}/SKILL.md (symlink — skipped)`);
    } else {
      writeFileSync(p, synced);
    }
  }
}

/** plugins/<client>/bro/skills → the one repo skills/ tree. Forward
 * slashes so the git symlink is the same on every OS. */
function skillsLinkTarget(adapterRel) {
  return relative(join(ROOT, adapterRel), join(ROOT, 'skills')).split(sep).join('/');
}

function skillsLinkFresh(adapterRel) {
  const link = join(ROOT, adapterRel, 'skills');
  try {
    const st = lstatSync(link);
    if (!st.isSymbolicLink()) {
      return false;
    }
    // Windows junctions (mklink /J) report as symlinks but resolve
    // readlink() to an absolute path, so compare realpath trees too.
    try {
      return realpathSync(link) === realpathSync(join(ROOT, 'skills'));
    } catch {
      return readlinkSync(link) === skillsLinkTarget(adapterRel);
    }
  } catch {
    return false;
  }
}

function ensureSkillsLink(adapterRel) {
  if (skillsLinkFresh(adapterRel)) {
    return;
  }
  const link = join(ROOT, adapterRel, 'skills');
  // recursive+force removes every stale shape — a real skills dir, an
  // empty one, a symlink, a junction; rmSync lstat()s the entry so a
  // link goes, never the tree it points at
  rmSync(link, { recursive: true, force: true });
  mkdirSync(join(ROOT, adapterRel), { recursive: true });
  try {
    // a junction stores an ABSOLUTE target — the relative link string
    // would resolve against the reader's cwd, not the repo's
    const target =
      process.platform === 'win32' ? join(ROOT, 'skills') : skillsLinkTarget(adapterRel);
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : undefined);
  } catch {
    symlinkSync(skillsLinkTarget(adapterRel), link);
  }
}

emit(
  '.claude-plugin/plugin.json',
  clientManifest({
    description: CLAUDE_DESCRIPTION,
    hooks: './plugins/claude/bro/hooks/hooks.json',
  })
);

emit(
  '.codex-plugin/plugin.json',
  clientManifest({
    description: CODEX_DESCRIPTION,
    interface: { displayName: 'bro' },
    skills: './skills/',
    hooks: './plugins/codex/bro/hooks/hooks.json',
  })
);

// Plugin commands derived from skill bodies (scripts/skill-command.ts).
// `/bro` — one dispatcher command across clients: skills/bro/SKILL.md is
// the canonical content (the provider client resolves skills as slash
// commands, codex and every skills/-linked adapter read the same file).
// Claude's native surface is commands/<name>.md, derived from the skill
// body here so a hand edit on either side surfaces as check:plugins
// drift. `/bro:ship` (BRO-21) is namespaced: Claude Code owns the bare
// `/ship`. (Codex has no custom prompt surface: it reads the canonical
// skill.) opencode's /bro is native (opencode-tui.ts).
// the npx fallback pin tracks the release line (major.minor) the skill
// advertises — the grouped `bro review`/`bro flow` surface needs 0.3+
const broReleaseLine = cliVersion.split('.').slice(0, 2).join('.');
for (const cmd of skillCommands(broReleaseLine)) {
  if (!existsSync(join(ROOT, cmd.skill))) {
    // same convention as the `null` adapter entries: generation can't
    // create a missing hand-written source — error in write mode, drift
    // in check mode
    if (!CHECK) {
      console.error(`required canonical file missing: ${cmd.skill}`);
      process.exit(1);
    }
    drift.push(cmd.skill);
    continue;
  }
  try {
    emit(cmd.out, renderSkillCommand(cmd, readFileSync(join(ROOT, cmd.skill), 'utf8')));
  } catch (err) {
    if (!(err instanceof SkillCommandError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
// opencode: /bro is handled by the plugin (TUI/V2 command). A file-based
// command here makes opencode expand/dump the template visibly — don't ship it.
const ocCmd = join(ROOT, '.opencode/commands/bro.md');
if (existsSync(ocCmd)) {
  if (CHECK) drift.push('.opencode/commands/bro.md');
  else rmSync(ocCmd, { force: true });
}

for (const [dir, files] of Object.entries(ADAPTERS)) {
  // A symlinked adapter dir is replaced before any write. emit() only
  // notices a symlink at the file itself; a link at the directory would
  // let mkdir/writeFile follow it and modify a tree outside the checkout.
  const dirPath = join(ROOT, dir);
  let dirStat;
  try {
    dirStat = lstatSync(dirPath);
  } catch {
    dirStat = undefined;
  }
  if (dirStat !== undefined && !dirStat.isDirectory()) {
    if (CHECK) {
      drift.push(dir);
      continue;
    }
    rmSync(dirPath, { recursive: true, force: true });
    dirStat = undefined;
  }
  const opts = ADAPTER_OPTS[dir] ?? {};
  const linkSkills = opts.skills !== false;
  const wantRunSh = opts.runSh !== false;
  // expected file set: declared entries + the skills symlink + hooks/run.sh.
  // A copied skills tree lists every file so the stale sweep can see them.
  const expected = new Set(Object.keys(files).map(rel => `${dir}/${rel}`));
  for (const [rel, src] of Object.entries(files)) {
    if (src === null) {
      // hand-written source — generation can't create it, so its absence
      // is an error in write mode too, not just check drift
      if (!existsSync(join(ROOT, `${dir}/${rel}`))) {
        if (!CHECK) {
          console.error(`required hand-written file missing: ${dir}/${rel}`);
          process.exit(1);
        }
        drift.push(`${dir}/${rel}`);
      }
      continue;
    }
    emit(`${dir}/${rel}`, Array.isArray(src) ? src[0] : readFileSync(join(ROOT, src), 'utf8'));
  }
  const skillsOut = `${dir}/skills`;
  const runShOut = `${dir}/hooks/run.sh`;
  if (linkSkills) {
    expected.add(skillsOut);
  }
  if (wantRunSh) {
    expected.add(runShOut);
  }
  if (!CHECK) {
    if (linkSkills) {
      ensureSkillsLink(dir);
    }
  } else if (linkSkills && !skillsLinkFresh(dir)) {
    drift.push(skillsOut);
  }
  if (CHECK) {
    if (wantRunSh) {
      const wantSh = readFileSync(join(ROOT, 'hooks/run.sh'), 'utf8');
      if (
        !existsSync(join(ROOT, runShOut)) ||
        readFileSync(join(ROOT, runShOut), 'utf8') !== wantSh
      ) {
        drift.push(runShOut);
      }
    }
    // stale leftovers — files on disk that generation no longer produces
    if (dirStat !== undefined) {
      for (const f of walk(dirPath)) {
        // the skills symlink is checked by skillsLinkFresh — don't flag
        // the link itself. Adapters without skills get no carve-out: a
        // `skills` entry there IS the drift.
        if (linkSkills && (f === 'skills' || f.startsWith('skills/'))) {
          continue;
        }
        if (!expected.has(`${dir}/${f}`)) {
          drift.push(`${dir}/${f}`);
        }
      }
    }
  } else {
    // remove stale outputs first so `gen:plugins` repairs what --check
    // flags; declared hand-written files are in `expected` and survive.
    // skills/ is already the symlink, so this walk does not enter it.
    if (dirStat !== undefined) {
      for (const f of walk(join(ROOT, dir))) {
        if (!expected.has(`${dir}/${f}`)) {
          rmSync(join(ROOT, dir, f));
        }
      }
    }
    if (wantRunSh) {
      // run.sh is a real file, never a symlink: remove a stale link/dir
      // first so cpSync cannot follow it outside the checkout
      let rsh: ReturnType<typeof lstatSync> | undefined;
      try {
        rsh = lstatSync(join(ROOT, runShOut));
      } catch {
        rsh = undefined;
      }
      if (rsh?.isSymbolicLink() || rsh?.isDirectory()) {
        rmSync(join(ROOT, runShOut), { recursive: true, force: true });
      }
      mkdirSync(join(ROOT, `${dir}/hooks`), { recursive: true });
      cpSync(join(ROOT, 'hooks/run.sh'), join(ROOT, runShOut));
    }
  }
}

function* walk(dir, prefix = '') {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const rel = prefix ? `${prefix}/${e}` : e;
    // lstat — a symlinked directory is a LEAF: recursing through it would
    // surface external paths that the stale-cleanup then deletes outside
    // the repo. rmSync on the yielded link removes the link, not the target.
    const st = lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      yield* walk(p, rel);
    } else {
      yield rel;
    }
  }
}

if (CHECK && drift.length > 0) {
  console.error(
    `plugin adapters out of date — run \`npm run gen:plugins\`:\n  ${[...new Set(drift)].join('\n  ')}`
  );
  process.exit(1);
}
console.log(CHECK ? 'plugin adapters fresh' : 'plugin adapters generated');
