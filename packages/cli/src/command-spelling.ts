/** Privacy-safe command spellings for BRO-69 telemetry.
 *
 *  The spelling vocabulary is derived from the command registry and contract
 *  tables, never by copying positional argv tokens. A token that is not a
 *  declared command or subcommand ends the spelling, so operand text — even
 *  when it happens to be lowercase — is never written to telemetry.
 */
import type { CommandPlugin } from '@broject/command';
import { PLUGINS, pluginGroups } from './plugins.ts';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function subTable(node: unknown): Record<string, unknown> | null {
  if (!isObject(node)) return null;
  const subs = own(node, 'subs');
  return isObject(subs) ? subs : null;
}

function pluginSubs(plugin: CommandPlugin | undefined): Record<string, unknown> | null {
  if (plugin === undefined) return null;
  return subTable(own(plugin as unknown as Record<string, unknown>, 'contract'));
}

interface CommandLookup {
  name: string;
}

function registryPlugin(lookup: CommandLookup): CommandPlugin | undefined {
  return (PLUGINS as CommandPlugin[]).find(plugin => plugin.name === lookup.name);
}

interface GroupMemberLookup {
  group: string;
  name: string;
}

function groupMember(lookup: GroupMemberLookup): CommandPlugin | undefined {
  return (pluginGroups().get(lookup.group) ?? []).find(plugin => plugin.name === lookup.name);
}

interface NestedSpellingInput {
  tokens: string[];
  subs: Record<string, unknown> | null;
  argv: string[];
}

interface NestedLookup {
  nested: Record<string, unknown> | null;
  leaf: string | undefined;
}

function nestedDeclares(lookup: NestedLookup): boolean {
  if (lookup.leaf === undefined) return false;
  if (lookup.nested === null) return false;
  return own(lookup.nested, lookup.leaf) !== undefined;
}

function pushNestedSubcommand(input: NestedSpellingInput): void {
  const name = input.argv.at(input.tokens.length);
  if (name === undefined) return;
  if (input.subs === null) return;
  const node = own(input.subs, name);
  if (node === undefined) return;
  input.tokens.push(name);
  const leaf = input.argv.at(input.tokens.length);
  if (nestedDeclares({ nested: subTable(node), leaf })) input.tokens.push(leaf as string);
}

/** Return `bro` plus only registry/contract-declared command tokens. The
 *  result is deterministic and contains no operand values or option text. */
export function broCommandSpelling(argv: string[]): string {
  const first = argv.at(0);
  if (first === undefined) return 'bro';
  const tokens = [first];
  if (pluginGroups().has(first)) {
    const memberName = argv.at(1);
    const member =
      memberName === undefined ? undefined : groupMember({ group: first, name: memberName });
    if (memberName !== undefined && member !== undefined) {
      tokens.push(memberName);
      pushNestedSubcommand({ tokens, subs: pluginSubs(member), argv });
      return ['bro', ...tokens].join(' ');
    }
    const host = groupMember({ group: first, name: first });
    if (host !== undefined) pushNestedSubcommand({ tokens, subs: pluginSubs(host), argv });
    return ['bro', ...tokens].join(' ');
  }
  const plugin = registryPlugin({ name: first });
  if (plugin === undefined) return 'bro';
  pushNestedSubcommand({ tokens, subs: pluginSubs(plugin), argv });
  return ['bro', ...tokens].join(' ');
}
