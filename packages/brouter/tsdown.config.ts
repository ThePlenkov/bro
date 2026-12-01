import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['esm'],
  dts: true,
  fixedExtension: false,
  // the acp-* family is bundled-only (private) — inline it like providers does
  noExternal: [/^@broject\/acp-/],
});
