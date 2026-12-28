import type { AskSection, AskerEntry } from '@broject/core';
import { cliTransport } from './transports/cli.ts';
import { mcpTransport } from './transports/mcp.ts';

export interface ResolvedAsker {
  name: string;
  entry: AskerEntry;
}

export type AskerTransport = (asker: ResolvedAsker, prompt: string) => Promise<string>;
export type TransportRegistry = Map<string, AskerTransport>;

export class UnknownTransportError extends Error {
  constructor(transport: string, asker: ResolvedAsker) {
    super(`${asker.name}: unknown transport "${transport}"`);
    this.name = 'UnknownTransportError';
  }
}

const registry: TransportRegistry = new Map<string, AskerTransport>();
registerTransport('cli', cliTransport);
registerTransport('mcp', mcpTransport);

export function registerTransport(name: string, fn: AskerTransport): void {
  registry.set(name, fn);
}

export async function dispatchTransport(
  transport: string,
  asker: ResolvedAsker,
  prompt: string,
  transports = registry
): Promise<string> {
  const fn = transports.get(transport);
  if (fn === undefined) {
    throw new UnknownTransportError(transport, asker);
  }
  return await fn(asker, prompt);
}

export function selectAskers(
  cfg: AskSection,
  sel: { agents?: string[]; role?: string }
): ResolvedAsker[] {
  const agentSet = sel.agents === undefined ? undefined : new Set(sel.agents);
  const resolved = Object.entries(cfg.askers)
    .filter(
      ([name, entry]) =>
        (agentSet === undefined || agentSet.has(name)) &&
        (sel.role === undefined || entry.role === sel.role)
    )
    .map(([name, entry]) => ({ name, entry }));
  if (resolved.length === 0) {
    throw new Error(
      `no askers match — configured: ${configuredAskers(cfg)}; asked for: ${selectionText(sel)}`
    );
  }
  return resolved;
}

function configuredAskers(cfg: AskSection): string {
  const entries = Object.entries(cfg.askers).map(([name, entry]) => `${name}(${entry.role})`);
  return entries.length === 0 ? '(none)' : entries.join(', ');
}

function selectionText(sel: { agents?: string[]; role?: string }): string {
  const parts: string[] = [];
  if (sel.agents !== undefined) {
    parts.push(`agents ${sel.agents.map(a => `"${a}"`).join(', ')}`);
  }
  if (sel.role !== undefined) {
    parts.push(`role "${sel.role}"`);
  }
  return parts.length === 0 ? '(all)' : parts.join(', ');
}
