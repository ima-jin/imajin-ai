import { defineConfig } from 'tsup';
import { resolve } from 'node:path';

export default defineConfig({
  entry: {
    guest: resolve(__dirname, 'guest-entry.mjs'),
    wire: resolve(__dirname, 'wire.ts'),
  },
  outDir: resolve(__dirname, 'dist'),
  format: ['esm'],
  outExtension: () => ({ js: '.mjs' }),
  target: 'node24',
  platform: 'node',
  splitting: false,
  dts: false,
  clean: true,
  noExternal: [/.*/],
  esbuildOptions(options) {
    options.alias = {
      '@imajin/auth': resolve(__dirname, 'guest-auth.ts'),
      '@imajin/logger': resolve(__dirname, '../../packages/logger/src/adapters/pino.ts'),
    };
    options.banner = { js: "import { createRequire as __imajinRequire } from 'node:module'; const require = __imajinRequire(import.meta.url);" };
  },
});
