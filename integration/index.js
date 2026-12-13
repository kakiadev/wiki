// @ts-check
/**
 * Kakia Wiki as an Astro integration:
 *
 *   import kakiaWiki from 'kakia-wiki';
 *   export default defineConfig({
 *     adapter: cloudflare(),
 *     integrations: [kakiaWiki({ siteName: 'My Wiki', defaultSkin: 'docs' })],
 *   });
 *
 * It adds the wiki's routes (pages, index.php, api.php, uploads, the logo) and its middleware, and
 * passes the options to the wiki through a virtual module. The options are merged over the
 * defaults in src/wiki/config.ts when the Worker starts.
 *
 * This file is plain JavaScript because Node loads astro.config.mjs and its imports directly,
 * and Node doesn't run TypeScript from node_modules. The wiki itself (src/) is compiled by Vite.
 */
import { OPTION_KEYS } from './keys.js';

const NAME = 'kakia-wiki';
const VIRTUAL_ID = 'virtual:kakia-wiki/options';
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

/** @param {string} path */
const src = (path) => new URL(`../src/${path}`, import.meta.url);

/**
 * Check what the routes depend on here, so mistakes fail the build instead of the first request.
 * The rest of the options are checked when the wiki starts (mergeConfig in src/wiki/config.ts).
 * @param {Record<string, unknown>} options
 */
export function checkOptions(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('Kakia Wiki: the options must be an object.');
  }
  const unknown = Object.keys(options).filter((k) => !OPTION_KEYS.includes(k));
  if (unknown.length) {
    throw new Error(`Kakia Wiki: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}.`);
  }
  try {
    JSON.stringify(options);
  } catch {
    throw new Error('Kakia Wiki: the options must be plain data (strings, numbers, booleans, arrays and objects).');
  }
  /** @type {{ articlePath: string, scriptPath: string, uploadPath: string }} */
  const paths = /** @type {any} */ ({
    articlePath: options.articlePath ?? '/wiki',
    scriptPath: options.scriptPath ?? '/w',
    uploadPath: options.uploadPath ?? '/images',
  });
  for (const [name, path] of Object.entries(paths)) {
    if (typeof path !== 'string' || !/^(\/[A-Za-z0-9._~-]+)+$/.test(path)) {
      throw new Error(`Kakia Wiki: ${name} must start with "/" and have no trailing slash, like "/wiki" or "/docs" (got ${JSON.stringify(path)}).`);
    }
  }
  const values = Object.values(paths);
  if (new Set(values).size !== values.length) throw new Error('Kakia Wiki: articlePath, scriptPath and uploadPath must be different.');
  for (const name of /** @type {const} */ (['scriptPath', 'uploadPath'])) {
    if (paths[name].startsWith(`${paths.articlePath}/`)) {
      throw new Error(`Kakia Wiki: ${name} can't be inside articlePath: its URLs would also be page titles. Use a sibling, like "${paths.articlePath}-${name === 'scriptPath' ? 'w' : 'files'}".`);
    }
  }
  return paths;
}

/**
 * @param {import('./index').KakiaWikiOptions} [options]
 * @returns {import('astro').AstroIntegration}
 */
export default function kakiaWiki(options = {}) {
  const paths = checkOptions(/** @type {Record<string, unknown>} */ (options));
  return {
    name: NAME,
    hooks: {
      'astro:config:setup': ({ config, injectRoute, addMiddleware, updateConfig, logger }) => {
        if (config.adapter?.name !== '@astrojs/cloudflare') {
          throw new Error(
            'Kakia Wiki runs on Cloudflare Workers: add the Cloudflare adapter (`npx astro add cloudflare`), with the D1 database bound as DB.',
          );
        }
        if (config.trailingSlash === 'always') {
          logger.warn('trailingSlash: "always" breaks wiki titles that end without a slash; use "ignore" (the default) or "never".');
        }

        injectRoute({ pattern: `${paths.articlePath}/[...title]`, entrypoint: src('routes/article.astro') });
        injectRoute({ pattern: `${paths.scriptPath}/index.php`, entrypoint: src('routes/index.php.astro') });
        injectRoute({ pattern: `${paths.scriptPath}/api.php`, entrypoint: src('routes/api.php.ts') });
        injectRoute({ pattern: `${paths.scriptPath}/logo.svg`, entrypoint: src('routes/logo.ts') });
        injectRoute({ pattern: `${paths.uploadPath}/[...path]`, entrypoint: src('routes/images.ts') });
        addMiddleware({ order: 'pre', entrypoint: src('routes/middleware.ts') });

        const json = JSON.stringify(options);
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'kakia-wiki:options',
                resolveId: (id) => (id === VIRTUAL_ID ? RESOLVED_ID : undefined),
                load: (id) => (id === RESOLVED_ID ? `export default ${json};` : undefined),
              },
            ],
            // The wiki ships as TypeScript and .astro source, so Vite must compile it.
            ssr: { noExternal: [NAME] },
          },
        });
      },
    },
  };
}
