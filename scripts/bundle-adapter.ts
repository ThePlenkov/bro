/**
 * bundle-adapter — collapse an adapter module into one standalone file.
 *
 * The shared core lives in `packages/agent-plugins/adapter-core/src/` and
 * the build folds it into each shipped artifact (pi, omp) so the host can
 * load a single file with no node_modules resolution.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER_CORE = join(ROOT, 'packages/agent-plugins/adapter-core/src');
const BRO_CORE = join(ROOT, 'packages/core/src/index.ts');

/** Arena modules export pure schemas, constructors, and command-plane
 *  functions. They install nothing at import time, so an adapter that does
 *  not reference them must not inherit their validator implementation just
 *  because the core barrel re-exports them. */
const SIDE_EFFECT_FREE_ARENA_CORE =
  /[/\\]packages[/\\]core[/\\]src[/\\]arena-(?:abort|bundle|cell-summary|manifest|repetition|scoring)\.ts$/;

/** The ownership sentinel every shipped adapter carries. */
const SENTINEL =
  '// bro-adapter — ownership sentinel for `bro plugins` (isBroAdapter); do not remove';

export interface BundleAdapterOptions {
  /** Import specifiers the host provides at runtime — left as imports in
   *  the bundle instead of being folded in (e.g. `@kilocode/plugin`,
   *  `@opencode/plugin`). String prefixes match the specifier and any
   *  subpath. */
  external?: readonly (string | RegExp)[];
}

/** Bundle one adapter module into a single standalone ESM string. */
export async function bundleAdapter(
  entry: string,
  options: BundleAdapterOptions = {}
): Promise<string> {
  const bundle = await rolldown({
    input: { bro: resolve(entry) },
    platform: 'node',
    external: options.external,
    treeshake: {
      moduleSideEffects: [
        { test: SIDE_EFFECT_FREE_ARENA_CORE, sideEffects: false, external: false },
      ],
    },
    resolve: {
      alias: {
        '@broject/adapter-core/host': join(ADAPTER_CORE, 'host.ts'),
        '@broject/adapter-core/core': join(ADAPTER_CORE, 'core.ts'),
        '@broject/adapter-core': join(ADAPTER_CORE, 'index.ts'),
        '@broject/core': BRO_CORE,
        // jsonc-parser's `main` is the UMD build — inlined, its
        // `require('./impl/format')` calls resolve beside the shipped
        // bundle and the standalone plugin fails to load at all
        // (coderabbit on #1824, verified: Cannot find module
        // './impl/format'). The ESM build's static imports fold in
        // correctly; there is no exports map, so the alias is the
        // only way to reach it.
        'jsonc-parser': join(ROOT, 'node_modules/jsonc-parser/lib/esm/main.js'),
      },
    },
  });
  let closed = false;
  try {
    const generated = await bundle.generate({
      format: 'esm',
      entryFileNames: '[name].ts',
      banner: SENTINEL,
    });
    const chunks = generated.output.filter(row => row.type === 'chunk');
    const chunk = chunks.at(0);
    if (chunks.length !== 1 || chunk === undefined) {
      throw new Error(`adapter bundle must produce exactly one chunk, got ${chunks.length}`);
    }
    const code = chunk.code;
    await bundle.close();
    closed = true;
    return code;
  } catch (err) {
    if (!closed) {
      try {
        await bundle.close();
      } catch {
        // Cleanup failure must not mask the generation or first close error.
      }
    }
    throw err;
  }
}
