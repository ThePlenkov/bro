import { isObject, protocolError } from './transports/mcp-rpc.ts';

const MAX_TOOL_PAGES = 10;
type ListTools = (params: { cursor?: string }, signal: AbortSignal) => Promise<unknown>;

function toolName(tool: unknown): string {
  if (!isObject(tool) || typeof tool.name !== 'string') {
    throw protocolError('tools/list: invalid tool name');
  }
  return tool.name;
}

/** Validate the entire page before making any of its names discoverable. */
function parsePage(listing: unknown) {
  if (!isObject(listing) || !Array.isArray(listing.tools)) {
    throw protocolError('tools/list: missing tools array');
  }
  const { nextCursor } = listing;
  if (nextCursor !== undefined && typeof nextCursor !== 'string') {
    throw protocolError('tools/list: invalid cursor');
  }
  return { names: listing.tools.map(tool => toolName(tool)), nextCursor };
}

/** A session's lazily paged catalogue. Waiters share one page at a time,
 * then independently decide whether they need the next one. */
export class ToolDiscovery {
  private readonly list: ListTools;
  private readonly names = new Set<string>();
  private cursor?: string;
  private pages = 0;
  private pending?: { controller: AbortController; page: Promise<void> };

  constructor(list: ListTools) {
    this.list = list;
  }

  async require(tool: string, signal: AbortSignal): Promise<void> {
    while (!this.names.has(tool)) {
      signal.throwIfAborted();
      this.pending ??= this.startPage(tool);
      await this.pending.page;
    }
  }

  cancelPending(): boolean {
    if (!this.pending) return false;
    this.pending.controller.abort();
    this.pending = undefined;
    return true;
  }

  private startPage(tool: string) {
    if (this.pages > 0 && this.cursor === undefined) {
      throw protocolError(`tools/list did not advertise ${tool}`);
    }
    if (this.pages >= MAX_TOOL_PAGES) {
      throw protocolError(`tools/list exceeded ${MAX_TOOL_PAGES} pages`);
    }
    const controller = new AbortController();
    const page = this.loadPage(controller.signal).finally(() => {
      // An abandoned page must not release a replacement's slot.
      if (this.pending?.controller === controller) this.pending = undefined;
    });
    return { controller, page };
  }

  private async loadPage(signal: AbortSignal): Promise<void> {
    const params = this.cursor === undefined ? {} : { cursor: this.cursor };
    const listing = await this.list(params, signal);
    signal.throwIfAborted();
    const { names, nextCursor } = parsePage(listing);
    for (const name of names) this.names.add(name);
    this.cursor = nextCursor;
    this.pages++;
  }
}
