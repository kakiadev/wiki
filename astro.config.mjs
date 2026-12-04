// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  output: 'server',
  // Astro's image optimisation is not used: uploaded files are served and resized by
  // src/wiki/files.ts (R2 and the Cloudflare Images binding).
  adapter: cloudflare({ imageService: 'passthrough' }),
  // Sessions live in D1 (see src/wiki/auth.ts), so Astro's KV session driver is not needed.
  session: false,
  // Wiki titles are case-sensitive and may contain dots, colons etc.
  trailingSlash: 'ignore',
  devToolbar: { enabled: false },
});
