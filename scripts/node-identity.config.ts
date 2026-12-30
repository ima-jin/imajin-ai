import { defineConfig } from 'tsup';

// Kernel .ts files are normally compiled by Next. These operator entrypoints
// need the same ESM boundary: DFOS's import-only packages cannot be required by
// tsx's CJS transform in this repository. Keep bare dependencies external and
// place output under the kernel so its workspace dependencies resolve normally.
export default defineConfig({
  entry: ['scripts/mint-node-genesis.ts', 'scripts/bootstrap-node-identity.ts'],
  outDir: 'apps/kernel/dist/node-identity',
  format: ['esm'],
  outExtension: () => ({ js: '.mjs' }),
  platform: 'node',
  target: 'node22',
  tsconfig: 'apps/kernel/tsconfig.json',
  skipNodeModulesBundle: true,
  splitting: true,
  clean: true,
  dts: false,
});
