import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/artifact-fetch.ts',
    'src/signature-verifier.ts',
    'src/registry.ts',
    'src/registry-sources.ts',
    'src/arena-adapter.ts',
    'src/arena-isolation.ts',
  ],
  format: ['esm'],
  dts: true,
  fixedExtension: false,
});
