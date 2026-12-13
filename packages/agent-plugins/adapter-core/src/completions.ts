/**
 * `/bro` argument completion derived from the machine CLI contract.
 *
 * The adapter cannot shell out on every keystroke, and a hand-maintained
 * command table is exactly the drift this surface exists to prevent. So
 * the completer is a pure function over the contract rows completion can
 * consume. `scripts/gen-plugins.ts` reduces `contract/cli.json` to those
 * rows and rolldown inlines them into the shipped single-file adapters. A
 * command, group member, or contract-declared subcommand changes the
 * dropdown by regenerating the plugin artifacts — never by editing a
 * parallel vocabulary here.
 *
 * Position semantics mirror the host completion hook: the host passes
 * everything after `/bro` and replaces it with the accepted item's
 * `value`.
 *
 *   position 1  `/bro <x`        groups + flat verbs, prefix-filtered
 *   position 2  `/bro review <x` group → members
 *               `/bro act <x`    verb → contract-declared subcommands
 *   position 3  `/bro review act <x` grouped verb → subcommands
 *   deeper                       null — flags and values are not guessed
 *
 * An empty first token stays null so bare `/bro` still submits the board
 * refresh. An empty second token opens the member/subcommand list: that
 * discovery moment is why the dropdown exists.
 */
import { BRO_COMPLETION_CONTRACT_JSON } from './completion-contract.ts';

/** The completion item shape every host in the lineage accepts — the
 *  structural subset of the host's autocomplete item bro sets. */
export interface BroCompletion {
  value: string;
  label: string;
  description?: string;
}

/** The slice of `contract/cli.json` completion reads. Kept structural
 *  so tests can pass a mutated fixture without the whole command row. */
interface ContractCommandRow {
  hidden?: boolean;
  summary?: string;
  spellings?: string[];
  contract?: { subs?: Record<string, unknown> };
}

export interface CliCompletionContract {
  groups?: Record<string, { summary?: string; members?: string[] }>;
  commands?: Record<string, ContractCommandRow>;
}

interface Entry {
  name: string;
  description?: string;
}

interface EntrySink {
  entries: Entry[];
  seen: Set<string>;
}

interface ContractNameQuery {
  contract: CliCompletionContract;
  name: string;
}

interface SpellingProbe {
  spelling: string;
  prefix: string;
}

interface CommandSpellingProbe {
  command: ContractCommandRow;
  spelling: string;
}

interface CommandPrefixProbe {
  command: ContractCommandRow;
  prefix: string;
}

interface GroupedVerbQuery {
  contract: CliCompletionContract;
  group: string;
  member: string;
}

interface PickQuery {
  entries: readonly Entry[];
  token: string;
  head?: string;
}

interface CompletionRequest {
  contract: CliCompletionContract;
  tokens: readonly string[];
  token: string;
}

/** The committed machine contract, reduced and serialized by
 *  scripts/gen-plugins.ts. In the shipped adapter this module is bundled,
 *  so the rows are part of the single-file artifact. */
// fail-open at module load: the rows are a generated artifact, and a
// corrupted bundle must not crash the host session before any handler
// registers — completion degrades to no-dropdown instead (the adapter's
// documented fail-open guarantee).
export const BRO_COMPLETION_CONTRACT = (() => {
  try {
    return JSON.parse(BRO_COMPLETION_CONTRACT_JSON) as CliCompletionContract;
  } catch {
    return {};
  }
})();

function entrySink(): EntrySink {
  return { entries: [], seen: new Set<string>() };
}

function addEntry(sink: EntrySink, entry: Entry): void {
  if (sink.seen.has(entry.name)) {
    return;
  }
  sink.seen.add(entry.name);
  sink.entries.push(entry);
}

/** Position-1 vocabulary: groups first, then every visible flat verb.
 *  A group host (`plan`, `mesh`) has one value either way, so duplicates
 *  collapse by name. */
function firstEntries(contract: CliCompletionContract): Entry[] {
  const sink = entrySink();
  for (const [name, group] of Object.entries(contract.groups ?? {})) {
    addEntry(sink, { name, description: group.summary });
  }
  for (const [name, command] of Object.entries(contract.commands ?? {})) {
    if (command.hidden !== true) {
      addEntry(sink, { name, description: command.summary });
    }
  }
  return sink.entries;
}

/** The visible members of one group, read from invocation spellings
 *  rather than group membership alone. That distinction matters for a
 *  group host: `plan` is in the plan group but `bro plan plan` is not a
 *  spelling, so it must not complete. */
function memberName(probe: SpellingProbe): string | undefined {
  if (!probe.spelling.startsWith(probe.prefix)) {
    return undefined;
  }
  const member = probe.spelling.slice(probe.prefix.length);
  if (member === '') {
    return undefined;
  }
  return member.includes(' ') ? undefined : member;
}

function groupedMember(probe: CommandPrefixProbe): string | undefined {
  for (const spelling of probe.command.spellings ?? []) {
    const member = memberName({ spelling, prefix: probe.prefix });
    if (member !== undefined) {
      return member;
    }
  }
  return undefined;
}

function groupEntries(query: ContractNameQuery): Entry[] {
  const sink = entrySink();
  const prefix = `${query.name} `;
  for (const command of Object.values(query.contract.commands ?? {})) {
    if (command.hidden === true) {
      continue;
    }
    const member = groupedMember({ command, prefix });
    if (member !== undefined) {
      addEntry(sink, { name: member, description: command.summary });
    }
  }
  return sink.entries;
}

function mergeEntries(lists: readonly Entry[][]): Entry[] {
  const sink = entrySink();
  for (const list of lists) {
    for (const entry of list) {
      addEntry(sink, entry);
    }
  }
  return sink.entries;
}

/** Items for one vocabulary filtered by the typed token. `value` is
 *  the full replacement of the argument prefix, so position-2 items
 *  carry the head word. */
function pick(query: PickQuery): BroCompletion[] {
  const out: BroCompletion[] = [];
  for (const entry of query.entries) {
    if (!entry.name.startsWith(query.token)) {
      continue;
    }
    const value = query.head === undefined ? entry.name : `${query.head} ${entry.name}`;
    const item: BroCompletion = { value, label: entry.name };
    if (entry.description !== undefined) {
      item.description = entry.description;
    }
    out.push(item);
  }
  return out;
}

function firstPosition(request: CompletionRequest): BroCompletion[] | null {
  if (request.token.length === 0) {
    return null;
  }
  return pick({ entries: firstEntries(request.contract), token: request.token });
}

function commandRow(query: ContractNameQuery): ContractCommandRow | undefined {
  for (const [name, row] of Object.entries(query.contract.commands ?? {})) {
    if (name === query.name) {
      return row;
    }
  }
  return undefined;
}

function verbEntries(query: ContractNameQuery): Entry[] {
  const command = commandRow(query);
  if (command === undefined) {
    return [];
  }
  if (command.hidden === true) {
    return [];
  }
  return Object.keys(command.contract?.subs ?? {}).map(name => ({ name }));
}

function groupExists(query: ContractNameQuery): boolean {
  return Object.hasOwn(query.contract.groups ?? {}, query.name);
}

/** Position 2 — the head's group members, else the verb's
 *  contract-declared subcommands. A group host (`pipeline`, `mesh`) is
 *  both, so its members and subcommands merge; an unknown head offers
 *  nothing. */
function secondPosition(request: CompletionRequest): BroCompletion[] | null {
  const head = request.tokens[0] ?? '';
  const query = { contract: request.contract, name: head };
  if (groupExists(query)) {
    return pick({
      entries: mergeEntries([groupEntries(query), verbEntries(query)]),
      token: request.token,
      head,
    });
  }
  const subs = verbEntries(query);
  if (subs.length === 0) {
    return null;
  }
  return pick({ entries: subs, token: request.token, head });
}

function visibleGroupedCommand(probe: CommandSpellingProbe): boolean {
  if (probe.command.hidden === true) {
    return false;
  }
  return (probe.command.spellings ?? []).includes(probe.spelling);
}

function groupedVerbSubs(query: GroupedVerbQuery): Entry[] {
  const spelling = `${query.group} ${query.member}`;
  for (const command of Object.values(query.contract.commands ?? {})) {
    if (visibleGroupedCommand({ command, spelling })) {
      return Object.keys(command.contract?.subs ?? {}).map(name => ({ name }));
    }
  }
  return [];
}

/** Position 3 — a grouped verb's contract-declared subcommands. The
 *  value carries the full grouped spelling because the host replaces
 *  the whole argument prefix. */
function thirdPosition(request: CompletionRequest): BroCompletion[] | null {
  const group = request.tokens[0] ?? '';
  const member = request.tokens[1] ?? '';
  if (!groupExists({ contract: request.contract, name: group })) {
    return null;
  }
  if (member === '') {
    return null;
  }
  const subs = groupedVerbSubs({ contract: request.contract, group, member });
  if (subs.length === 0) {
    return null;
  }
  return pick({ entries: subs, token: request.token, head: `${group} ${member}` });
}

function blockedToken(token: string): boolean {
  if (token.startsWith('"')) {
    return true;
  }
  if (token.startsWith("'")) {
    return true;
  }
  return token.startsWith('-');
}

/** `/bro` argument completion over one CLI contract. Returns null when
 *  there is nothing honest to offer: an empty first token, a quoted
 *  token, a flag, an unknown head, a verb with no contract-declared
 *  subcommands, or anything past the grouped-verb subcommand
 *  position. */
export function completeBroArguments(
  contract: CliCompletionContract,
  argumentPrefix: string
): BroCompletion[] | null {
  const tokens = argumentPrefix.split(' ');
  const request: CompletionRequest = {
    contract,
    tokens,
    token: tokens[tokens.length - 1] ?? '',
  };
  if (blockedToken(request.token)) {
    return null;
  }
  if (tokens.length === 1) {
    return firstPosition(request);
  }
  if (tokens.length === 2) {
    return secondPosition(request);
  }
  if (tokens.length === 3) {
    return thirdPosition(request);
  }
  return null;
}

/** The adapter's completion hook — the live checkout contract in
 *  development, the inlined contract in a shipped bundle. */
export function broArgumentCompletions(argumentPrefix: string): BroCompletion[] | null {
  return completeBroArguments(BRO_COMPLETION_CONTRACT, argumentPrefix);
}
