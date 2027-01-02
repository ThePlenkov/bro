import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  fixedExtension: false,
  // The absorbed AHP backend consumes the private acp-session substrate.
  // Bundle that workspace-internal implementation so the published public
  // package has no unresolvable private runtime dependency.
  noExternal: [/^@broject\/acp-/],
});
