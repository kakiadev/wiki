# kakia-wiki

An [Astro integration](https://docs.astro.build/en/guides/integrations-guide/) that adds a
MediaWiki-style wiki to your Astro site. It runs on Cloudflare Workers, with pages in D1 and
uploads in R2.

You get wikitext editing, templates and parser functions, references, page history and diffs,
accounts and permissions, search, file uploads and spam protection. The wiki can live at any path
of your site, and the rest of the site stays as it is.

**Live demo:** [wiki.kakia.dev](https://wiki.kakia.dev) · **Source:** [github.com/kakiadev/wiki](https://github.com/kakiadev/wiki)

![An article in Kakia Wiki, with an infobox, a table and the MediaWiki-style layout](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/article.png)

## Requirements

- Astro 7.4 or later
- The Cloudflare adapter, `@astrojs/cloudflare` 14.4 or later (`npx astro add cloudflare`).
  The rest of your site can stay static; only the wiki's routes are rendered on demand.
- A Cloudflare D1 database

## Install

```bash
npm install kakia-wiki
```

Add the integration to `astro.config.mjs`:

```js
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import kakiaWiki from 'kakia-wiki';

export default defineConfig({
  adapter: cloudflare(),
  integrations: [kakiaWiki()],
});
```

With no options, pages are served at `/wiki/Main_Page`, editing and history at `/w/index.php`,
the API at `/w/api.php`, and uploaded files at `/images`.

Bind a D1 database as `DB` in `wrangler.jsonc`, using the migrations that ship with the package:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "my-wiki",
    "database_id": "…",
    "migrations_dir": "node_modules/kakia-wiki/migrations"
  }
]
```

```bash
npx wrangler d1 create my-wiki                   # prints the database_id
npx wrangler d1 migrations apply DB --local      # for astro dev
npx wrangler d1 migrations apply DB --remote     # before deploying
```

Start the site and create an account. **The first account becomes the administrator**, so sign up
as soon as a new wiki is deployed.

## Configure

Pass options to `kakiaWiki()`:

```js
kakiaWiki({
  siteName: 'Acme Docs',
  articlePath: '/docs',       // pages at /docs/Main_Page
  scriptPath: '/docs-w',      // edit, history and api.php
  uploadPath: '/docs-files',  // uploaded files
  defaultSkin: 'docs',
  groupPermissions: { '*': { edit: true, createpage: true } }, // anyone can edit
})
```

Objects are merged with the defaults key by key, so the example above turns on anonymous editing
and keeps every other permission. Strings, numbers and arrays replace the default. Unknown options
and clashing paths stop the build with an error that names them.

| Option | Default | What it does |
|---|---|---|
| `siteName` | `'Kakia Wiki'` | The wiki's name (`$wgSitename`) |
| `metaNamespace` | same as `siteName` | Name of the project namespace |
| `mainPage` | `'Main Page'` | The front page |
| `articlePath` | `'/wiki'` | Where pages are served |
| `scriptPath` | `'/w'` | Where `index.php` (edit, history, …) and `api.php` are served |
| `uploadPath` | `'/images'` | Where uploaded files are served |
| `logo` | `null` | Logo and favicon URL; `null` uses the Kakia Wiki logo |
| `defaultSkin` | `'vector'` | `'vector'` (MediaWiki's look) or `'docs'` (a documentation layout) |
| `skins` | `['vector', 'docs']` | Skins users may choose in Special:Preferences |
| `docs` | `{ navNamespaces: [0], navLimit: 1000 }` | The docs skin's page tree |
| `groupPermissions` | see source | Rights per group (`$wgGroupPermissions`); anonymous editing is off |
| `sidebar` | Main page, Recent changes, … | Sidebar links as `[label, page or URL]` |
| `interwiki` | `wikipedia`, `wikt`, `mw`, `commons` | Interwiki prefixes |
| `rateLimits`, `spamBlacklist`, `spamRegex`, `captcha` | MediaWiki's defaults | Spam protection |
| `fileExtensions`, `maxUploadSize`, `thumbWidth` | images, 10 MB, 220 px | Uploads |
| `passwordIterations` | `50_000` | PBKDF2 iterations; fits the Workers Free plan's CPU limit |

The full list, with comments, is in
[`src/wiki/config.ts`](https://github.com/kakiadev/wiki/blob/main/src/wiki/config.ts). The package
ships TypeScript types for every option.

## Skins

| | |
|---|---|
| ![Vector skin](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/skin-vector.png) | ![Docs skin](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/skin-docs.png) |
| `vector` | `docs` |

The `docs` skin builds its page tree from subpages, so `Guide/Install` sits under `Guide`.
Logged-in users can choose a skin in Special:Preferences, and `?useskin=docs` shows any page in
another skin for one request.

## Optional bindings

Set these in `wrangler.jsonc` (and secrets with `npx wrangler secret put`):

| Binding or variable | Turns on |
|---|---|
| `FILES` (R2 bucket) | File uploads. Without it, Special:Upload explains that uploads are off. |
| `IMAGES` (Cloudflare Images) | Resized thumbnails. Without it, the browser scales the original. |
| `MAIL_PROVIDER`, `MAIL_FROM` | Email: confirmation, password resets and watchlist notices. Providers: `cloudflare` (with a `send_email` binding named `SEND_EMAIL`) or `resend` (secret `RESEND_API_KEY`). |
| `TURNSTILE_SITE_KEY`, secret `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile on sign-up and on edits that add links |

## Updating

After updating the package, apply any new migrations:

```bash
npx wrangler d1 migrations apply DB --remote
```

## More

- [Full documentation and feature list](https://github.com/kakiadev/wiki#readme)
- [Run Kakia Wiki as a standalone site](https://github.com/kakiadev/wiki#deploy-to-cloudflare)
- [Issues](https://github.com/kakiadev/wiki/issues)

## License

GPL-2.0-or-later
