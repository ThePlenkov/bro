/**
 * Pure surface-inventory extraction and rendering. gen-surface-inventory.ts
 * owns filesystem reads/writes; this module is deterministic and testable.
 */

export interface CliSubContractRow {
  flags?: Record<string, string>;
  exits?: Record<string, string>;
  json?: string;
}

export interface CliContractRow extends CliSubContractRow {
  subs?: Record<string, CliSubContractRow>;
}

export interface ContractCommandInput {
  name: string;
  group?: string;
  summary: string;
  spellings?: string[];
  aliases?: string[];
  aliasOf?: string;
  facade?: true;
  deprecated?: string;
  flatDeprecated?: string;
  hidden?: boolean;
  skill?: string;
  configKey?: string;
  argvPrefix?: string[];
  external?: boolean;
  contract?: CliContractRow;
}

export interface ContractInput {
  groups?: Record<string, { summary?: string; members?: string[] }>;
  commands?: Record<string, ContractCommandInput>;
}

export interface LocalSkillInput {
  name: string;
  path: string;
  hasSkillMd: boolean;
  description?: string;
}

export interface LockedSkillInput {
  name: string;
  source: string;
  sourceType: string;
  skillPath: string;
  computedHash: string;
}

export interface ManifestInput {
  host: string;
  plugin: string;
  path: string;
  role: string;
  json: unknown;
}

export interface AgentCommandFileInput {
  host: string;
  plugin: string;
  path: string;
  text: string;
}

export interface HookFileInput {
  host: string;
  plugin: string;
  path: string;
  json: unknown;
}

export interface ModuleHookInput {
  host: string;
  plugin: string;
  path: string;
  event: string;
}

export interface SurfaceInput {
  contract: ContractInput;
  localSkills: LocalSkillInput[];
  lockedSkills: LockedSkillInput[];
  manifests: ManifestInput[];
  commandFiles: AgentCommandFileInput[];
  hookFiles: HookFileInput[];
  moduleHooks: ModuleHookInput[];
}

interface SubcommandInventory {
  name: string;
  flags: string[];
  exits: string[];
  json: string | null;
}

type SurfaceLayer = 'bootstrap-core' | 'facade-plugin' | 'implementation-plugin' | 'host-adapter';

interface CommandInventoryEntry {
  name: string;
  ownerPlugin: string;
  ownershipSource: 'contract/cli.json';
  group: string | null;
  isGroupHost: boolean;
  hidden: boolean;
  deprecated: string | null;
  flatDeprecated: string | null;
  aliasOf: string | null;
  facade: boolean;
  external: boolean;
  summary: string;
  skill: string | null;
  configKey: string | null;
  spellings: string[];
  argvPrefix: string[];
  flags: string[];
  exits: string[];
  json: string | null;
  layer: SurfaceLayer;
  layerBasis: string;
  subcommands: SubcommandInventory[];
}

interface FacadeInventoryEntry {
  name: string;
  ownerPlugin: string;
  group: string | null;
  aliasOf: string | null;
  summary: string;
  argvShapeEvidence: string;
}

interface GroupMemberEdge {
  plugin: string;
  contributesTo: string;
  hostPlugin: string | null;
  edge: 'host' | 'member' | 'alias' | 'facade-alias';
  hidden: boolean;
  external: boolean;
  modifiesGroupNamespace: boolean;
  modifiesHostNamespace: boolean;
}

interface GroupInventoryEntry {
  name: string;
  summary: string | null;
  hostPlugin: string | null;
  members: GroupMemberEdge[];
}

interface FacadeImplementationEdge {
  facadePlugin: string;
  implementationPlugin: string;
  group: string;
  evidence: 'group-member-namespace';
  hidden: boolean;
  external: boolean;
}

interface SkillInventoryEntry {
  name: string;
  kind: 'local' | 'locked-external';
  path: string;
  present: boolean | null;
  description: string | null;
  source: string | null;
  sourceType: string | null;
  computedHash: string | null;
  commandRefs: string[];
}

interface AgentCommandInventoryEntry {
  host: string;
  plugin: string;
  invocation: string;
  name: string;
  path: string | null;
  manifest: string | null;
  section: 'commands' | 'agents' | 'command-file';
  source: 'manifest-section' | 'conventional-file';
  sourceSkill: string | null;
  description: string | null;
}

interface AgentManifestInventoryEntry {
  host: string;
  plugin: string;
  path: string;
  role: string;
  skills: string[];
  hooks: string[];
  extensions: string[];
  marketplacePlugins: string[];
  declaredCommandCount: number;
  declaredAgentCount: number;
}

interface HookInventoryEntry {
  host: string;
  plugin: string;
  path: string;
  event: string;
  matcher: string | null;
  command: string | null;
  activates: string | null;
  activation: 'launcher-command' | 'host-module';
  source: 'hooks-json' | 'host-module-convention';
}

export interface SurfaceInventory {
  version: 1;
  generatedBy: 'scripts/gen-surface-inventory.ts';
  sources: {
    contract: 'contract/cli.json';
    skillsDir: 'skills';
    skillsLock: 'skills-lock.json';
    manifests: string[];
    commandFiles: string[];
    hookFiles: string[];
  };
  commands: {
    count: number;
    entries: CommandInventoryEntry[];
    tree: Array<{
      type: 'group' | 'ungrouped';
      name: string | null;
      summary: string | null;
      commands: Array<{ name: string; hidden: boolean; subcommands: string[] }>;
    }>;
  };
  facades: FacadeInventoryEntry[];
  groups: GroupInventoryEntry[];
  facadeEdges: FacadeImplementationEdge[];
  skills: {
    entries: SkillInventoryEntry[];
    missingCommandSkillRefs: Array<{ command: string; skill: string }>;
  };
  agentCommands: {
    manifests: AgentManifestInventoryEntry[];
    entries: AgentCommandInventoryEntry[];
  };
  hooks: HookInventoryEntry[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Own-property lookup without a dynamic-index read — plugin/command names
 *  are data keys and must never resolve through Object.prototype. */
function own<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (map === undefined) return undefined;
  return Object.getOwnPropertyDescriptor(map, key)?.value;
}

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

function commandRows(contract: ContractInput): ContractCommandInput[] {
  return Object.values(contract.commands ?? {}).filter(row => typeof row.name === 'string');
}

function subcommands(row: ContractCommandInput): SubcommandInventory[] {
  return Object.entries(row.contract?.subs ?? {}).map(([name, sub]) => ({
    name,
    flags: Object.keys(sub.flags ?? {}),
    exits: Object.keys(sub.exits ?? {}),
    json: sub.json ?? null,
  }));
}

const BOOTSTRAP_CORE_COMMANDS = new Set([
  'clients',
  'contract',
  'docs',
  'doctor',
  'plugins',
  'setup',
  'update',
]);
const HOST_ADAPTER_COMMANDS = new Set([
  'acp',
  'acp-worker',
  'herdr',
  'hooks',
  'mcp',
  'provider',
  'serve',
]);
const VISION_FACADE_COMMANDS = new Set(['act', 'ask', 'drill', 'search']);

function directLayerOf(
  row: ContractCommandInput
): Pick<CommandInventoryEntry, 'layer' | 'layerBasis'> {
  if (HOST_ADAPTER_COMMANDS.has(row.name)) {
    return { layer: 'host-adapter', layerBasis: 'host transport/protocol edge' };
  }
  if (BOOTSTRAP_CORE_COMMANDS.has(row.name)) {
    return {
      layer: 'bootstrap-core',
      layerBasis: 'config, contract, marketplace, or dispatch seed',
    };
  }
  if (row.group === row.name) {
    return {
      layer: 'facade-plugin',
      layerBasis: 'same-named group host with namespace fallthrough',
    };
  }
  if (VISION_FACADE_COMMANDS.has(row.name)) {
    return { layer: 'facade-plugin', layerBasis: "facade example in Petr's refined vision" };
  }
  return {
    layer: 'implementation-plugin',
    layerBasis: 'default behavioral plugin pending ratification',
  };
}

function layerOf(
  row: ContractCommandInput,
  commands: Record<string, ContractCommandInput>
): Pick<CommandInventoryEntry, 'layer' | 'layerBasis'> {
  if (row.aliasOf === undefined) return directLayerOf(row);
  const target = own(commands, row.aliasOf.split(' ')[0] ?? '');
  if (target === undefined || target.name === row.name) return directLayerOf(row);
  const inherited = directLayerOf(target);
  return {
    layer: inherited.layer,
    layerBasis: `spelling inherits layer from ${target.name}`,
  };
}

function commandEntries(contract: ContractInput): CommandInventoryEntry[] {
  const commands = contract.commands ?? {};
  return commandRows(contract).map(row => ({
    name: row.name,
    ownerPlugin: row.name,
    ownershipSource: 'contract/cli.json',
    group: row.group ?? null,
    isGroupHost: row.group === row.name,
    hidden: row.hidden === true,
    deprecated: row.deprecated ?? null,
    flatDeprecated: row.flatDeprecated ?? null,
    aliasOf: row.aliasOf ?? null,
    facade: row.facade === true,
    external: row.external === true,
    summary: row.summary,
    skill: row.skill ?? null,
    configKey: row.configKey ?? null,
    spellings: row.spellings ?? [],
    argvPrefix: row.argvPrefix ?? [],
    flags: Object.keys(row.contract?.flags ?? {}),
    exits: Object.keys(row.contract?.exits ?? {}),
    json: row.contract?.json ?? null,
    ...layerOf(row, commands),
    subcommands: subcommands(row),
  }));
}

function commandTree(entries: CommandInventoryEntry[], contract: ContractInput) {
  const byGroup = new Map<string, CommandInventoryEntry[]>();
  const ungrouped: CommandInventoryEntry[] = [];
  for (const entry of entries) {
    if (entry.group === null) {
      ungrouped.push(entry);
    } else {
      byGroup.set(entry.group, [...(byGroup.get(entry.group) ?? []), entry]);
    }
  }
  const declared = Object.keys(contract.groups ?? {});
  const dynamic = [...byGroup.keys()].filter(group => !declared.includes(group));
  const asTreeCommand = (entry: CommandInventoryEntry) => ({
    name: entry.name,
    hidden: entry.hidden,
    subcommands: entry.subcommands.map(sub => sub.name),
  });
  const groupNodes = [...declared, ...dynamic].map(name => ({
    type: 'group' as const,
    name,
    summary: own(contract.groups, name)?.summary ?? null,
    commands: (byGroup.get(name) ?? []).map(asTreeCommand),
  }));
  return [
    ...groupNodes,
    {
      type: 'ungrouped' as const,
      name: null,
      summary: null,
      commands: ungrouped.map(asTreeCommand),
    },
  ];
}

function facadeEntries(entries: CommandInventoryEntry[]): FacadeInventoryEntry[] {
  return entries
    .filter(entry => entry.facade)
    .map(entry => ({
      name: entry.name,
      ownerPlugin: entry.ownerPlugin,
      group: entry.group,
      aliasOf: entry.aliasOf,
      summary: entry.summary,
      argvShapeEvidence:
        entry.aliasOf === null
          ? 'declared facade without aliasOf'
          : `declared facade for ${entry.aliasOf}; exact alias equivalence is not claimed`,
    }));
}

function edgeKind(entry: ContractCommandInput | undefined, host: string | null, member: string) {
  if (host === member) return 'host' as const;
  if (entry?.aliasOf !== undefined && entry.facade === true) return 'facade-alias' as const;
  if (entry?.aliasOf !== undefined) return 'alias' as const;
  return 'member' as const;
}

function groupEntries(contract: ContractInput): GroupInventoryEntry[] {
  const commands = contract.commands ?? {};
  return Object.entries(contract.groups ?? {}).map(([name, group]) => {
    const members = group.members ?? [];
    const hostPlugin = members.includes(name) ? name : null;
    return {
      name,
      summary: group.summary ?? null,
      hostPlugin,
      members: members.map(member => {
        const command = own(commands, member);
        return {
          plugin: member,
          contributesTo: name,
          hostPlugin,
          edge: edgeKind(command, hostPlugin, member),
          hidden: command?.hidden === true,
          external: command?.external === true,
          modifiesGroupNamespace: member !== name,
          modifiesHostNamespace: hostPlugin !== null && member !== hostPlugin,
        };
      }),
    };
  });
}

function facadeImplementationEdges(contract: ContractInput): FacadeImplementationEdge[] {
  const commands = contract.commands ?? {};
  return Object.entries(contract.groups ?? {}).flatMap(([group, row]) => {
    const members = row.members ?? [];
    if (!members.includes(group)) return [];
    return members
      .filter(member => member !== group)
      .filter(member => own(commands, member)?.aliasOf === undefined)
      .map(member => ({
        facadePlugin: group,
        implementationPlugin: member,
        group,
        evidence: 'group-member-namespace' as const,
        hidden: own(commands, member)?.hidden === true,
        external: own(commands, member)?.external === true,
      }));
  });
}

function skillEntries(
  input: SurfaceInput,
  entries: CommandInventoryEntry[]
): SkillInventoryEntry[] {
  const refsFor = (skill: string) =>
    entries.filter(entry => entry.skill === skill).map(entry => entry.name);
  const local = input.localSkills.map(skill => ({
    name: skill.name,
    kind: 'local' as const,
    path: skill.path,
    present: skill.hasSkillMd,
    description: skill.description ?? null,
    source: null,
    sourceType: null,
    computedHash: null,
    commandRefs: refsFor(skill.name),
  }));
  const locked = input.lockedSkills.map(skill => ({
    name: skill.name,
    kind: 'locked-external' as const,
    path: skill.skillPath,
    present: null,
    description: null,
    source: skill.source,
    sourceType: skill.sourceType,
    computedHash: skill.computedHash,
    commandRefs: refsFor(skill.name),
  }));
  return [...local, ...locked];
}

function missingSkillRefs(
  input: SurfaceInput,
  entries: CommandInventoryEntry[]
): Array<{ command: string; skill: string }> {
  const known = new Set([
    ...input.localSkills.map(skill => skill.name),
    ...input.lockedSkills.map(skill => skill.name),
  ]);
  return entries
    .filter(entry => entry.skill !== null && !known.has(entry.skill))
    .map(entry => ({ command: entry.name, skill: entry.skill ?? '' }));
}

function manifestRefs(json: unknown, key: string): string[] {
  if (!isRecord(json)) return [];
  const value = own(json, key);
  if (typeof value === 'string') return [value];
  return stringArray(value);
}

function marketplacePluginLabel(plugin: unknown): string | null {
  if (!isRecord(plugin)) return null;
  const name = stringOrNull(own(plugin, 'name'));
  if (name === null) return null;
  const source = stringOrNull(own(plugin, 'source'));
  if (source === null) return name;
  return `${name} (${source})`;
}

function marketplacePlugins(json: unknown): string[] {
  if (!isRecord(json)) return [];
  const plugins = own(json, 'plugins');
  if (!Array.isArray(plugins)) return [];
  return plugins.map(marketplacePluginLabel).filter((plugin): plugin is string => plugin !== null);
}

function contributionCount(json: unknown, key: 'commands' | 'agents'): number {
  if (!isRecord(json)) return 0;
  const value = own(json, key);
  if (Array.isArray(value)) return value.length;
  if (isRecord(value)) return Object.keys(value).length;
  return typeof value === 'string' ? 1 : 0;
}

function manifestInventory(input: SurfaceInput): AgentManifestInventoryEntry[] {
  return input.manifests.map(manifest => ({
    host: manifest.host,
    plugin: manifest.plugin,
    path: manifest.path,
    role: manifest.role,
    skills: manifestRefs(manifest.json, 'skills'),
    hooks: manifestRefs(manifest.json, 'hooks'),
    extensions: manifestExtensions(manifest.json),
    marketplacePlugins: marketplacePlugins(manifest.json),
    declaredCommandCount: contributionCount(manifest.json, 'commands'),
    declaredAgentCount: contributionCount(manifest.json, 'agents'),
  }));
}

interface ContributionBase {
  host: string;
  plugin: string;
  manifest: string;
  section: 'commands' | 'agents';
}

function manifestExtensions(json: unknown): string[] {
  if (!isRecord(json)) return [];
  const omp = own(json, 'omp');
  if (!isRecord(omp)) return [];
  return stringArray(own(omp, 'extensions'));
}

function contributionName(
  key: string | null,
  value: unknown
): { name: string; path: string | null } {
  if (typeof value === 'string') {
    return { name: key ?? value, path: value };
  }
  if (isRecord(value)) {
    const explicit =
      stringOrNull(own(value, 'name')) ?? stringOrNull(own(value, 'invocation')) ?? key;
    const path =
      stringOrNull(own(value, 'path')) ??
      stringOrNull(own(value, 'source')) ??
      stringOrNull(own(value, 'file'));
    return { name: explicit ?? 'unnamed', path };
  }
  return { name: key ?? 'unnamed', path: null };
}

function invocationFor(name: string): string {
  return name.startsWith('/') ? name : `/${name}`;
}

function contributionRow(
  base: ContributionBase,
  name: string,
  path: string | null,
  description: string | null
): AgentCommandInventoryEntry {
  return {
    ...base,
    invocation: invocationFor(name),
    name,
    path,
    source: 'manifest-section',
    sourceSkill: null,
    description,
  };
}

function itemDescription(item: unknown): string | null {
  return isRecord(item) ? stringOrNull(own(item, 'description')) : null;
}

function sectionContributions(
  base: ContributionBase,
  value: unknown
): AgentCommandInventoryEntry[] {
  if (typeof value === 'string') {
    return [contributionRow(base, value, value, null)];
  }
  if (Array.isArray(value)) {
    return value.map(item => {
      const named = contributionName(null, item);
      return contributionRow(base, named.name, named.path, itemDescription(item));
    });
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).map(([key, item]) => {
    const named = contributionName(key, item);
    return contributionRow(base, named.name, named.path, itemDescription(item));
  });
}

function manifestContributionRows(manifest: SurfaceInput['manifests'][number]) {
  if (!isRecord(manifest.json)) return [];
  return (['commands', 'agents'] as const).flatMap(section =>
    sectionContributions(
      {
        host: manifest.host,
        plugin: manifest.plugin,
        manifest: manifest.path,
        section,
      },
      own(manifest.json, section)
    )
  );
}

function manifestContributions(input: SurfaceInput): AgentCommandInventoryEntry[] {
  return input.manifests.flatMap(manifestContributionRows);
}

export function invocationFromCommandMarkdown(path: string, text: string): string {
  const heading = /^#\s+(\/[^\s—(]+)/m.exec(text);
  if (heading !== null) return heading[1];
  const base = path.split('/').pop() ?? path;
  return `/${base.replace(/\.md$/, '')}`;
}

export function generatedSkillSource(text: string): string | null {
  const match = /GENERATED from (skills\/[a-z0-9-]+\/SKILL\.md)/.exec(text);
  return match === null ? null : match[1];
}

function yamlScalar(value: string): string {
  if (/^".*"$/.test(value)) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

/** Read the one-line YAML description scalar used by skill/command frontmatter. */
export function frontmatterDescription(text: string): string | null {
  if (!text.startsWith('---\n')) return null;
  const end = text.indexOf('\n---', 4);
  if (end < 0) return null;
  for (const line of text.slice(4, end).split('\n')) {
    if (line.startsWith('description:')) {
      const value = line.slice('description:'.length).trim();
      return value === '' ? null : yamlScalar(value);
    }
  }
  return null;
}

function commandFileEntry(file: AgentCommandFileInput): AgentCommandInventoryEntry {
  const invocation = invocationFromCommandMarkdown(file.path, file.text);
  return {
    host: file.host,
    plugin: file.plugin,
    invocation,
    name: invocation.replace(/^\//, ''),
    path: file.path,
    manifest: null,
    section: 'command-file',
    source: 'conventional-file',
    sourceSkill: generatedSkillSource(file.text),
    description: frontmatterDescription(file.text),
  };
}

function commandFileEntries(input: SurfaceInput): AgentCommandInventoryEntry[] {
  return input.commandFiles.map(commandFileEntry);
}

function sortAgentCommands(rows: AgentCommandInventoryEntry[]): AgentCommandInventoryEntry[] {
  return [...rows].sort((a, b) =>
    `${a.host}\0${a.invocation}\0${a.path ?? ''}\0${a.manifest ?? ''}`.localeCompare(
      `${b.host}\0${b.invocation}\0${b.path ?? ''}\0${b.manifest ?? ''}`
    )
  );
}

export function activatedHookName(command: string): string | null {
  const match = /run\.sh"?\s+([a-z0-9][a-z0-9-]{0,63})/.exec(command);
  return match === null ? null : match[1];
}

function timeoutOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function looksLikeHookEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof own(value, 'command') === 'string') return true;
  return Array.isArray(own(value, 'hooks'));
}

function hookEventEntries(json: unknown): Array<[string, unknown[]]> {
  if (!isRecord(json)) return [];
  const nested = own(json, 'hooks');
  const map = isRecord(nested) ? nested : json;
  return Object.entries(map).filter(
    (entry): entry is [string, unknown[]] =>
      Array.isArray(entry[1]) && entry[1].some(looksLikeHookEntry)
  );
}

interface HookRowSeed {
  event: string;
  matcher: string | null;
  command: string;
  timeout: number | null;
}

function directHookSeed(event: string, entry: Record<string, unknown>): HookRowSeed[] {
  const command = stringOrNull(own(entry, 'command'));
  if (command === null) return [];
  return [
    {
      event,
      matcher: stringOrNull(own(entry, 'matcher')),
      command,
      timeout: timeoutOf(own(entry, 'timeout')),
    },
  ];
}

function nestedHookSeed(
  event: string,
  parent: Record<string, unknown>,
  nested: unknown
): HookRowSeed[] {
  if (!isRecord(nested)) return [];
  const command = stringOrNull(own(nested, 'command'));
  if (command === null) return [];
  return [
    {
      event,
      matcher: stringOrNull(own(nested, 'matcher')) ?? stringOrNull(own(parent, 'matcher')),
      command,
      timeout: timeoutOf(own(nested, 'timeout')) ?? timeoutOf(own(parent, 'timeout')),
    },
  ];
}

function hookEntrySeeds(event: string, entry: unknown): HookRowSeed[] {
  if (!isRecord(entry)) return [];
  const nestedRows = own(entry, 'hooks');
  const nested = Array.isArray(nestedRows)
    ? nestedRows.flatMap(row => nestedHookSeed(event, entry, row))
    : [];
  return [...directHookSeed(event, entry), ...nested];
}

function collectHookSeeds(json: unknown): HookRowSeed[] {
  return hookEventEntries(json).flatMap(([event, entries]) =>
    entries.flatMap(entry => hookEntrySeeds(event, entry))
  );
}

function hookEntries(input: SurfaceInput): HookInventoryEntry[] {
  const jsonRows = input.hookFiles.flatMap(file =>
    collectHookSeeds(file.json).map(seed => ({
      host: file.host,
      plugin: file.plugin,
      path: file.path,
      event: seed.event,
      matcher: seed.matcher,
      command: seed.command,
      activates: activatedHookName(seed.command),
      activation: 'launcher-command' as const,
      source: 'hooks-json' as const,
    }))
  );
  const moduleRows = input.moduleHooks.map(hook => ({
    host: hook.host,
    plugin: hook.plugin,
    path: hook.path,
    event: hook.event,
    matcher: null,
    command: null,
    activates: hook.event,
    activation: 'host-module' as const,
    source: 'host-module-convention' as const,
  }));
  return [...jsonRows, ...moduleRows].sort((a, b) =>
    `${a.host}\0${a.event}\0${a.path}\0${a.activates ?? ''}`.localeCompare(
      `${b.host}\0${b.event}\0${b.path}\0${b.activates ?? ''}`
    )
  );
}

export function buildSurfaceInventory(input: SurfaceInput): SurfaceInventory {
  const entries = commandEntries(input.contract);
  return {
    version: 1,
    generatedBy: 'scripts/gen-surface-inventory.ts',
    sources: {
      contract: 'contract/cli.json',
      skillsDir: 'skills',
      skillsLock: 'skills-lock.json',
      manifests: input.manifests.map(manifest => manifest.path),
      commandFiles: input.commandFiles.map(file => file.path),
      hookFiles: input.hookFiles.map(file => file.path),
    },
    commands: {
      count: entries.length,
      entries,
      tree: commandTree(entries, input.contract),
    },
    facades: facadeEntries(entries),
    groups: groupEntries(input.contract),
    facadeEdges: facadeImplementationEdges(input.contract),
    skills: {
      entries: skillEntries(input, entries),
      missingCommandSkillRefs: missingSkillRefs(input, entries),
    },
    agentCommands: {
      manifests: manifestInventory(input),
      entries: sortAgentCommands([...manifestContributions(input), ...commandFileEntries(input)]),
    },
    hooks: hookEntries(input),
  };
}

const cell = (value: unknown): string => {
  if (value === null) return '—';
  if (value === undefined) return '—';
  if (value === '') return '—';
  if (Array.isArray(value)) {
    if (value.length === 0) return '—';
    return value.map(cell).join(', ');
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', String.raw`\|`)
    .replaceAll('\n', ' ');
};

function table(headers: string[], rows: unknown[][]): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(row => `| ${row.map(cell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

function yesNo(value: boolean): string {
  return value ? 'yes' : '—';
}

function commandSummaryRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.commands.entries.map(entry => [
    `\`${entry.name}\``,
    entry.group === null ? '—' : `\`${entry.group}\``,
    yesNo(entry.hidden),
    entry.aliasOf === null ? '—' : `\`${entry.aliasOf}\``,
    yesNo(entry.facade),
    entry.layer,
    entry.flags.map(flag => `\`${flag}\``),
    entry.skill === null ? '—' : `\`${entry.skill}\``,
    entry.subcommands.map(sub => `\`${sub.name}\``),
    entry.summary,
  ]);
}

function subcommandList(subcommands: string[]): string {
  return subcommands.map(sub => `\`${sub}\``).join(', ');
}

function treeLines(inventory: SurfaceInventory): string[] {
  const lines: string[] = [];
  for (const node of inventory.commands.tree) {
    if (node.commands.length === 0) continue;
    lines.push(`- **${node.type === 'group' ? node.name : 'ungrouped'}**`);
    for (const command of node.commands) {
      const hidden = command.hidden ? ' (hidden)' : '';
      const subs =
        command.subcommands.length === 0 ? '' : ` — ${subcommandList(command.subcommands)}`;
      lines.push(`  - \`${command.name}\`${hidden}${subs}`);
    }
  }
  return lines;
}

function facadeRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.facades.map(entry => [
    `\`${entry.name}\``,
    entry.group,
    entry.aliasOf,
    entry.argvShapeEvidence,
  ]);
}

function groupRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.groups.flatMap(group =>
    group.members.map(member => [
      `\`${group.name}\``,
      group.hostPlugin === null ? '—' : `\`${group.hostPlugin}\``,
      `\`${member.plugin}\``,
      member.edge,
      yesNo(member.modifiesGroupNamespace),
      yesNo(member.modifiesHostNamespace),
      yesNo(member.hidden),
    ])
  );
}

function presenceCell(value: boolean | null): string {
  if (value === null) return 'not tracked';
  return yesNo(value);
}

function skillRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.skills.entries.map(skill => [
    skill.kind,
    `\`${skill.name}\``,
    skill.path,
    presenceCell(skill.present),
    skill.commandRefs.map(name => `\`${name}\``),
    skill.source,
  ]);
}

function facadeEdgeRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.facadeEdges.map(edge => [
    `\`${edge.facadePlugin}\``,
    `\`${edge.implementationPlugin}\``,
    `\`${edge.group}\``,
    edge.evidence,
    yesNo(edge.hidden),
  ]);
}

function manifestRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.agentCommands.manifests.map(manifest => [
    manifest.host,
    manifest.plugin,
    manifest.path,
    manifest.role,
    manifest.declaredCommandCount,
    manifest.declaredAgentCount,
    [...manifest.skills, ...manifest.hooks, ...manifest.extensions],
  ]);
}

function agentRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.agentCommands.entries.map(entry => [
    entry.host,
    `\`${entry.invocation}\``,
    entry.section,
    entry.path ?? entry.manifest,
    entry.sourceSkill,
    entry.description,
  ]);
}

function hookRows(inventory: SurfaceInventory): unknown[][] {
  return inventory.hooks.map(hook => [
    hook.host,
    hook.plugin,
    hook.event,
    hook.activates,
    hook.matcher,
    hook.path,
    hook.activation,
  ]);
}

/** Human rendering of the same machine inventory — no hand-written rows. */
export function renderSurfaceMarkdown(inventory: SurfaceInventory): string {
  const missingRows = inventory.skills.missingCommandSkillRefs.map(row => [row.command, row.skill]);

  return `<!-- GENERATED by scripts/gen-surface-inventory.ts — do not hand-edit; run \`npm run gen:surface\` -->

# bro surface inventory

Machine source: \`contract/surface-inventory.json\`. Inputs: \`contract/cli.json\`, \`skills/\`, \`skills-lock.json\`, plugin manifests, conventional agent-command files, and hook manifests.

Counts: ${inventory.commands.count} CLI entries, ${inventory.facades.length} declared argv-shape facades, ${inventory.groups.length} groups, ${inventory.facadeEdges.length} facade→implementation edges, ${inventory.skills.entries.length} skills, ${inventory.agentCommands.entries.length} agent-host command contributions, ${inventory.hooks.length} hook activation edges.

## 1. Commands and subcommands

${table(['entry', 'group', 'hidden', 'aliasOf', 'argv-shape facade', 'approximate layer', 'bare flags', 'skill', 'declared subcommands', 'summary'], commandSummaryRows(inventory))}

### Tree

${treeLines(inventory).join('\n')}

## 2. Facades

${table(['facade', 'group', 'aliasOf', 'machine-readable evidence'], facadeRows(inventory))}

## 3. Groups and member edges

${table(['group', 'host plugin', 'contributing plugin entry', 'edge', 'modifies group namespace', 'modifies host namespace', 'hidden'], groupRows(inventory))}

### Facade-plugin → implementation-plugin edges

These edges are today's structural approximation: a non-alias plugin hosted inside a same-named facade plugin's group namespace. Groups without a same-named host expose the namespace but have no current facade-plugin owner to emit an edge from.

${table(['facade plugin', 'implementation plugin', 'group', 'evidence', 'hidden'], facadeEdgeRows(inventory))}

## 4. Skills

${table(['kind', 'skill', 'path', 'present', 'CLI entries declaring it', 'external source'], skillRows(inventory))}

${missingRows.length === 0 ? 'All CLI skill references resolve to a local or locked skill row.' : `### Missing skill references\n\n${table(['command', 'missing skill'], missingRows)}`}

## 5. Agent-host commands

### Plugin manifests

${table(['host', 'plugin', 'manifest', 'role', 'commands declared', 'agents declared', 'surface refs'], manifestRows(inventory))}

### Command and agent contributions

${table(['host', 'invocation', 'section', 'path / manifest', 'source skill', 'description'], agentRows(inventory))}

## 6. Hook activation edges

${table(['host', 'plugin', 'host event', 'bro hook', 'matcher', 'manifest path', 'activation'], hookRows(inventory))}
`;
}
