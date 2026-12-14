import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // The integration's options module (integration/index.js); tests run with the defaults.
      'virtual:kakia-wiki/options': fileURLToPath(new URL('./tests/support/options.ts', import.meta.url)),
    },
  },
});
