/**
 * The structural omp surface.
 *
 * Declared, never imported — the shipped plugin is loaded by omp at
 * runtime, and a dependency on `@oh-my-pi/pi-coding-agent` would drag
 * omp's whole type tree into this repo for fidelity omp itself
 * guarantees. Field names are verbatim; upstream is the only place they
 * should change. (Same convention as the pi and opencode adapters.)
 */
import type { BroContext } from '@broject/adapter-core/host';

/** A UI notification level. */
export type OmpLevel = 'info' | 'warning' | 'error';

/** A rows-object custom view — the dependency-free render contract the
 *  overlay uses. The host cuts rows to width and sends raw terminal input
 *  to `handleInput`. */
export interface OmpRowsView {
  render(width: number): readonly string[];
  handleInput?(data: string): void;
  dispose?(): void;
}

/** The host handle a custom factory receives. Only the surface this
 *  adapter uses is declared; upstream carries the full contract. */
export interface OmpCustomUiHost {
  requestRender(): void;
  size(): { readonly columns: number; readonly rows: number };
  suspend<R>(run: () => Promise<R>): Promise<R>;
}

export type OmpCustomFactory<T> = (
  ui: OmpCustomUiHost,
  theme: unknown,
  keybindings: unknown,
  done: (result: T) => void
) => OmpRowsView | Promise<OmpRowsView>;

export interface OmpCustomOptions {
  overlay?: boolean;
  fullscreen?: boolean;
  mouse?: 'click' | 'drag' | 'any' | 'off';
  onHandle?: (handle: { readonly closed: boolean; close(): void; isFocused(): boolean }) => void;
  signal?: AbortSignal;
}

/** The UI surface an extension may touch. `custom` is absent on older
 *  hosts and unsupported outside the interactive TUI, so callers probe it
 *  together with `hasUI` and `mode`. */
export interface OmpUi {
  notify(message: string, type?: OmpLevel): void;
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, content: string[] | undefined): void;
  custom?<T>(factory: OmpCustomFactory<T>, options?: OmpCustomOptions): Promise<T>;
}

/** The session reader — the id is what bro's markers are keyed by. */
export interface OmpSessionReader {
  getSessionId(): string | undefined;
}

/** The context every handler receives — the lineage's shape, spelled
 *  out here so the shipped plugin carries no import of its own. */
export interface OmpContext extends BroContext {
  ui: OmpUi;
  sessionManager: OmpSessionReader;
}

/** A tool result — the content blocks the model reads. */
export interface OmpToolResult {
  content: Array<{ type: 'text'; text: string }>;
}

/** A tool definition — `parameters` arrives as JSON schema from the
 *  shared driver; the omp boundary converts it to a schema-builder
 *  product before calling the real registerTool. `loadMode`/`approval`
 *  are omp-native policy fields the shared hints carry through. */
export interface OmpToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  loadMode?: string;
  approval?: string;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: OmpContext
  ): Promise<OmpToolResult>;
}

/** The zod surface omp injects for tool parameter schemas — declared
 *  structurally, only the constructors the adapter's converter needs. */
export interface OmpZod {
  object(shape: Record<string, unknown>): unknown;
  string(): unknown;
  number(): unknown;
  boolean(): unknown;
  array(item: unknown): unknown;
  enum(values: readonly string[]): unknown;
  union(options: unknown[]): unknown;
  any(): unknown;
}

/** The extension API omp hands to a plugin factory. `zod` is present
 *  on the real runtime object but optional in the type — the adapter
 *  degrades to passthrough params when it is absent. */
export interface OmpApi {
  zod?: OmpZod;
  on(event: string, handler: (event: unknown, ctx: OmpContext) => unknown): void;
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: OmpContext) => Promise<void> | void;
    }
  ): void;
  registerTool(tool: OmpToolDefinition): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { deliverAs?: 'steer' | 'followUp' | 'nextTurn'; triggerTurn?: boolean }
  ): void;
}
