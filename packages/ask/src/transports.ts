/**
 * Trust boundary: operators bind trusted, read-only advisor binaries and MCP
 * servers. `shell: false` prevents shell interpretation, not actions by the
 * executable or server. Act-capable services are out of scope for v1.
 */
import type { AskSection, AskerEntry } from '@broject/core';
import type { McpSession } from './mcp-client.ts';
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

/** Keep the binding registry global but give live sessions exactly one plan's lifetime. */
export async function withRunTransports<T>(
  run: (transports: TransportRegistry) => Promise<T>,
  transports = registry
): Promise<T> {
  const scoped = new Map(transports);
  const sessions = new Map<string, McpSession>();
  if (scoped.get('mcp') === mcpTransport) {
    scoped.set('mcp', (asker, prompt) => mcpTransport(asker, prompt, sessions));
  }
  try {
    return await run(scoped);
  } finally {
    for (const session of sessions.values()) session.close();
  }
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

export class AskSelectionError extends Error {
  override name = 'AskSelectionError';
}

export interface AskSelection {
  agents?: string[];
  role?: string;
}

export function requireAsker(cfg: AskSection, name: string, source: string): AskerEntry {
  const entry = Object.getOwnPropertyDescriptor(cfg.askers, name)?.value as AskerEntry | undefined;
  if (!entry) {
    throw new AskSelectionError(
      `${source}: unknown asker "${name}" — configure ask.askers.${name}; configured: ${configuredAskers(cfg)}`
    );
  }
  return entry;
}

/** Check every explicit binding before applying the role filter. Iterate
 * the registry, not the selector, so duplicates never reorder or repeat work. */
function namedAskers(cfg: AskSection, agents?: string[]): [string, AskerEntry][] {
  if (agents === undefined) return Object.entries(cfg.askers);
  const names = new Set(agents);
  for (const name of names) requireAsker(cfg, name, '--agents');
  return Object.entries(cfg.askers).filter(([name]) => names.has(name));
}

export function selectAskers(cfg: AskSection, sel: AskSelection): ResolvedAsker[] {
  // no selector is never an all-askers default — an untargeted prompt
  // fanned to every advisor is an accident waiting to bill, so the
  // caller must say which askers (agents) or which role it means
  if (sel.agents === undefined && sel.role === undefined) {
    throw emptySelection(cfg, sel);
  }
  const resolved = namedAskers(cfg, sel.agents)
    .filter(([, entry]) => sel.role === undefined || entry.role === sel.role)
    .map(([name, entry]) => ({ name, entry }));
  if (resolved.length === 0) {
    throw emptySelection(cfg, sel);
  }
  return resolved;
}

function emptySelection(cfg: AskSection, sel: AskSelection): AskSelectionError {
  return new AskSelectionError(
    `no askers match — configured: ${configuredAskers(cfg)}; asked for: ${selectionText(sel)}`
  );
}

function configuredAskers(cfg: AskSection): string {
  const entries = Object.entries(cfg.askers).map(([name, entry]) => `${name}(${entry.role})`);
  return entries.length === 0 ? '(none)' : entries.join(', ');
}

function selectionText(sel: AskSelection): string {
  const parts: string[] = [];
  if (sel.agents !== undefined) {
    const agents = sel.agents.map(a => `"${a}"`).join(', ');
    parts.push(`agents ${agents}`);
  }
  if (sel.role !== undefined) {
    parts.push(`role "${sel.role}"`);
  }
  return parts.length === 0 ? '(all)' : parts.join(', ');
}
