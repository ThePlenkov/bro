import { callMcpTool, type McpBinding } from '../mcp-client.ts';
import type { ResolvedAsker } from '../transports.ts';
import { truncateAnswer } from './shared.ts';

export async function mcpTransport(asker: ResolvedAsker, prompt: string): Promise<string> {
  const { entry } = asker;
  const tool = entry.tool;
  if (tool === undefined) {
    throw new Error(`${asker.name}: mcp transport requires tool`);
  }
  const binding = bindingFor(asker);
  const answer = await callMcpTool(binding, tool, { prompt }, entry.timeoutSec);
  return truncateAnswer(answer, entry.maxAnswerChars);
}

function bindingFor(asker: ResolvedAsker): McpBinding {
  const { command, url } = asker.entry;
  const hasCommand = command !== undefined && command.length > 0;
  const hasUrl = url !== undefined;
  if (hasCommand === hasUrl) {
    throw new Error(`${asker.name}: mcp transport requires exactly one of command or url`);
  }
  if (hasCommand) {
    return { kind: 'stdio', command };
  }
  if (url === undefined) {
    throw new Error(`${asker.name}: mcp transport requires exactly one of command or url`);
  }
  return { kind: 'http', url };
}
