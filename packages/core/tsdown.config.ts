import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/artifact-fetch.ts',
    'src/signature-verifier.ts',
    'src/registry.ts',
    'src/registry-sources.ts',
  ],
  format: ['esm'],
  dts: true,
  fixedExtension: false,
});
