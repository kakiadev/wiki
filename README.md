# Kakia Wiki

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kakiadev/wiki)

A MediaWiki-style wiki engine rebuilt on [Astro](https://astro.build), running on
Cloudflare Workers with its data in Cloudflare D1.

It is not a port of MediaWiki's PHP code: PHP doesn't run on Workers. It reimplements the core of
MediaWiki in TypeScript. That covers wikitext, URLs, page history, diffs, accounts and permissions,
and the schema follows MediaWiki's naming (`page`, `revision`, `actor`, `user_groups`,
`page_restrictions`, `logging`, …), so the wiki behaves the way MediaWiki users expect.

![An article in Kakia Wiki, with infobox, table and the MediaWiki-style layout](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/article.png)

| | |
|---|---|
| ![Source editor](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/editor.png) | ![Revision diff](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/diff.png) |
| Editing wikitext | Comparing two revisions |
| ![Page history](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/history.png) | ![Recent changes](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/recent-changes.png) |
| Page history | Recent changes |

## Features

**Reading and editing**

- Wikitext parser modelled on MediaWiki's legacy `Parser.php`:
  - bold/italic (including the apostrophe rules), headings with a TOC and `[edit]` section links
  - internal links with link trails, red links for missing pages, interwiki prefixes and categories
  - external and bare links
  - lists, definition lists and indents, `{| tables |}`
  - `<nowiki>`, `<pre>`, leading-space pre, `<syntaxhighlight>`
  - `#REDIRECT` and behaviour switches (`__NOTOC__`, …)
  - signatures (`~~~~`) and the pipe trick on save
  - images: `[[File:Name.png|thumb|left|200px|upright|alt=…|link=…|Caption]]` with MediaWiki's
    `<figure typeof="mw:File/Thumb">` markup, inline images, `[[Media:…]]` links and file
    redirects. A missing file links to the upload form.
- Templates, through a preprocessor modelled on MediaWiki's `Preprocessor_Hash` and `PPFrame`:
  - transclusion: `{{Foo}}`, `{{Foo|a|name=b}}`, `{{:Main Page}}`, `{{User:X/sig}}`, redirects
    followed
  - parameters with defaults: `{{{1}}}`, `{{{name|default}}}`
  - `<noinclude>`, `<includeonly>` and `<onlyinclude>`
  - `{{subst:…}}` and `{{safesubst:…}}` on save, one level deep, like MediaWiki
  - variables: `{{PAGENAME}}`, `{{FULLPAGENAME:…}}`, `{{CURRENTYEAR}}`, `{{SITENAME}}`, `{{!}}`, …
  - the core ParserFunctions: `#if`, `#ifeq`, `#iferror`, `#ifexpr`, `#ifexist`, `#switch`,
    `#expr`, `#time`, `#titleparts`, `#tag`
  - other parser functions: `lc`, `uc`, `lcfirst`, `ucfirst`, `urlencode`, `anchorencode`,
    `localurl`, `fullurl`, `ns`, `formatnum`, `plural`, `padleft`, `padright`, `msgnw`
  - limits as in MediaWiki: template loops, depth 40, 2 MB post-expand size, 100 `#ifexist` calls
  - template headings get no `[edit]` link and don't change section numbers
  - the edit form lists "Templates used on this page"
- References, like the Cite extension: `<ref>`, named refs reused with `<ref name="x" />`,
  `group="note"`, list-defined refs, and `<references />` placed directly or through a
  `{{reflist}}`-style template. Refs can come from templates and `{{#tag:ref|…}}`, and a `|`
  inside a ref doesn't split template arguments. The output has `[1]` superscripts and ↑ a b
  back-links, with MediaWiki's ids and its "Cite error" messages.
- HTML sanitizer: an allowlist of tags and attributes, CSS checks and tag balancing, following
  MediaWiki's `Sanitizer.php`.
- Editing: preview, "show changes", section editing (`&section=N`) and "Add topic" on talk pages.
  The edit conflict check is atomic. Edits to different sections are merged automatically.
- Undo (`action=edit&undo=N&undoafter=M`) with a three-way merge of the undone change into the
  current text, refused when later edits conflict. Rollback (sysop) reverts a user's consecutive
  latest edits in one click from history, diffs and contributions.
- History with "compare selected revisions", MediaWiki-style two-column diffs with word-level
  highlighting, old revisions, and `action=raw`.
- Moving pages (Special:MovePage, `action=move`) keeps the page's history and adds a null revision.
  It can move the talk page too and leave a redirect behind; only sysops can choose not to. A page
  can be moved over a one-revision redirect back to it, and sysops can "delete and move" over an
  existing page. Move protection is set separately from edit protection.
- Deleting pages (sysop, `action=delete`) moves their revisions to an `archive` table, with an
  automatic reason like MediaWiki's. Special:Undelete restores all or some of them with their
  original revision IDs. A deleted title shows the deletion log, and an edit started before the
  deletion warns instead of recreating the page silently.
- MediaWiki URLs: `/wiki/Title` and `/w/index.php?title=…&action=edit|history|raw|protect|delete|move`, plus
  `&diff=…&oldid=…`.

**Link tables**

- `pagelinks`, `templatelinks`, `categorylinks`, `redirect` and `page_props` are updated on every
  save, like MediaWiki's LinksUpdate.
- Special:WhatLinksHere (links, transclusions and redirects), WantedPages, WantedTemplates,
  WantedCategories, UncategorizedPages and DeadendPages.
- Category pages list their subcategories (with member counts), pages and media. They are sorted by
  sort key (`[[Category:X|key]]`, `{{DEFAULTSORT:}}`), grouped by first letter and paged 200 at a
  time. `__HIDDENCAT__` categories aren't shown on their members. Special:Categories and
  Special:UnusedCategories list them.
- A parser cache (MediaWiki's ParserCache) in D1. Saving a template re-renders the pages that use
  it, and creating a page turns links to it blue. Time-dependent output (`{{CURRENTYEAR}}`,
  `#time`) expires after an hour. `action=purge` clears a page's entry.
- Special:RefreshLinks (sysops) rebuilds the tables in batches. Run it once after upgrading a wiki
  created before the link tables existed.

**Search**

- Special:Search uses a SQLite FTS5 index (`searchindex`) with the porter stemmer, so "run" also
  finds "running". Results are ranked with `bm25()`, with titles counting ten times as much as the
  text, and show highlighted snippets.
- Queries support "quoted phrases", `prefix*`, `-exclusions` and `intitle:`, plus namespace
  checkboxes (`ns0=1&ns12=1`) and paging (`limit`, `offset`). Any other FTS5 syntax is quoted, so a
  query can't cause an error. "Go" still jumps straight to an exact title match.
- The index stores cleaned page text (no markup) and is updated after every save, move, deletion
  and undeletion. Special:RefreshLinks rebuilds it.
- D1 supports FTS5, but `wrangler d1 export` can't export virtual tables. Drop `searchindex` before
  exporting, then recreate it with migration 0006 and Special:RefreshLinks.

**Watchlists**

- A ☆/★ tab (a plain form, no JavaScript) and `action=watch` / `action=unwatch` watch a page together
  with its talk page. "Watch this page" on the edit form is checked by default, like MediaWiki's
  default preference.
- Special:Watchlist lists recent changes to watched pages. Edits by others since your last visit
  are shown in bold until you view the page, or until you click "Mark all pages as seen".
- Special:EditWatchlist removes titles; Special:EditWatchlist/raw edits the list as plain text.
  Moving a page keeps it on its watchers' lists.

**Files**

- Special:Upload stores files in Cloudflare R2. Uploading needs the `upload` right, which
  autoconfirmed users and sysops have; replacing a file needs `reupload`.
  - Only PNG, GIF, JPEG, WebP and SVG are accepted (`fileExtensions`), up to 10 MB
    (`maxUploadSize`). The type is read from the content, which must match the extension.
  - SVGs with scripts, event handlers, embedded HTML or references to other resources are
    refused. Every file is served with `Content-Security-Policy: default-src 'none'; sandbox`, so a
    file opened directly can't run anything either.
  - Warnings, like MediaWiki: the name exists, the content duplicates another file, or a file
    with that name was deleted. Uploads are rate-limited.
- File pages show the file, its version history and the pages that use it (`imagelinks`).
  Special:ListFiles lists every file, and Special:FilePath/Name redirects to it.
- Each version is stored once in R2, named by its SHA-256, so old versions stay available.
  URLs name a version (`/images/<hash>/<Name>`) and are cached for a year. `/images/<Name>`
  redirects to the current version.
- Deleting a file page archives the file and undeleting restores it. Moving a file page renames
  the file, keeping the extension.
- Thumbnails come from the Cloudflare Images binding when it's enabled (see below) and are cached
  in R2. Without it, browsers scale the originals.

**Accounts and permissions**

- Accounts: sign up, log in and log out, change password, login throttling.
  - Passwords are hashed with PBKDF2-SHA256.
  - Sessions live in D1.
  - Forms are protected with CSRF tokens and Astro's origin check.
- Email (when a mail provider is configured, see below):
  - addresses are confirmed by emailed link (Special:ConfirmEmail)
  - Special:PasswordReset sends a single-use link that expires after an hour, only to confirmed
    addresses. It never says whether an account exists, is rate-limited, and logs out every other
    session when the password changes.
  - Special:ChangeEmail asks for the password and warns the old address
  - Special:Preferences turns on email for changes to your user talk page (on by default) and to
    watched pages (off by default). Watchers get one email until they visit the page again.
  - only SHA-256 hashes of tokens are stored
- `$wgGroupPermissions`-style rights in `src/wiki/config.ts`:
  - built-in groups `*`, `user`, `autoconfirmed`, `sysop` and `bureaucrat`
  - the first account created becomes sysop and bureaucrat
- Page protection (semi or full, with expiry, including protection against creating a title),
  blocks for users and IPs (with expiry, optionally preventing account creation), user rights
  management, and logs for all of these.

**API**

`/w/api.php` implements a subset of the
[MediaWiki Action API](https://www.mediawiki.org/wiki/API:Main_page), so bots and tools such as
Pywikibot and mwclient can read and edit the wiki:

- `action=query`:
  - `meta=siteinfo|tokens|userinfo`
  - `prop=info|revisions`: `rvprop=content|ids|timestamp|user|comment|…` and `rvslots=main`;
    `titles`, `pageids` and `revids`; `redirects`
  - `list=allpages|recentchanges|search|usercontribs`, with `continue`
- `action=parse`: wikitext or a page to HTML, with links, templates, categories and sections
- `action=edit`:
  - `text`, `appendtext`, `prependtext`, `section` (including `new`) and `summary`
  - conflict detection with `baserevid` or `basetimestamp`; `createonly` and `nocreate`
  - `watchlist`
- `action=login`, `action=clientlogin` and `action=logout`
- `format=json` in `formatversion=1` or `2`, MediaWiki-style errors (`{"error": {"code": …}}` and
  a `MediaWiki-API-Error` header), `assert=user|anon`, and `origin=*` for anonymous CORS
  requests. `maxlag` is accepted and ignored.

Writes need a POST and the CSRF token from `meta=tokens`, so a client has to keep cookies. Edits
go through the same code as the edit form, with the same permissions, spam checks and rate
limits. siteinfo reports `MediaWiki 1.43.0-kakiawiki` as the generator because clients check the
MediaWiki version to choose which API features to use.

**Special pages**

RecentChanges, Watchlist, EditWatchlist, AbuseLog, Preferences, ChangeEmail, ConfirmEmail, PasswordReset, Contributions, AllPages, Categories, WhatLinksHere, MovePage, Undelete, Upload, ListFiles, FilePath, Search, Random, ListUsers,
UserRights, Block, Unblock, BlockList, Log, ProtectedPages, Statistics, Version, SpecialPages, MyPage, MyTalk.

**Skins**

Two skins render the same pages, both built on [Codex](https://doc.wikimedia.org/codex/latest/),
the Wikimedia design system:

- **Vector** (the default): MediaWiki's Vector layout, with page tabs, a sidebar and the article in
  a card.
- **Docs:** a documentation layout. A page tree on the left is built from subpages, so
  `Guide/Install` sits under `Guide`. The page's contents are on the right, breadcrumbs lead back
  to parent pages, and Edit and View history sit in a toolbar with the other actions in a menu.

| | |
|---|---|
| ![Vector skin](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/skin-vector.png) | ![Docs skin](https://raw.githubusercontent.com/kakiadev/wiki/main/docs/screenshots/skin-docs.png) |
| Vector | Docs |

Choosing a skin works like MediaWiki: `defaultSkin` in `config.ts` sets the site default, logged-in
users can pick their own in Special:Preferences, and `?useskin=docs` shows a page in another skin
for that one request.

- **Design tokens:** colours, type, spacing and borders all use Codex tokens
  (`@wikimedia/codex-design-tokens`). Dark mode uses Codex's dark token set.
- **Components:** buttons, text inputs, text areas, selects, checkboxes, radios, the search box and
  messages use Codex's CSS-only components (`@wikimedia/codex`). Only their stylesheets are loaded;
  the pages still need no client-side JavaScript.
- Each skin is a layout in `src/skins/<name>/` around the same content (`src/components/ViewBody.astro`)
  and the same tabs, links and menus (`src/skins/chrome.ts`). Shared content styles are in
  `src/styles/content.css`; each skin's stylesheet is scoped to its body class.

### Not implemented yet

Lua modules (`{{#invoke:}}`), `<gallery>`, non-image files (PDF, audio, video), reverting a file
to an old version, moving subpages,
interface-language preferences, and most of the MediaWiki API beyond the modules
listed above.

## Run locally

```bash
npm install
npm run db:migrate:local   # creates the local D1 database (.wrangler/state)
npm run dev                # http://localhost:4321
```

Create an account. The first one becomes the administrator.

## Add it to an Astro site

Kakia Wiki is also an [Astro integration](https://docs.astro.build/en/guides/integrations-guide/):
add a wiki to an existing site, at any path, and configure it in `astro.config.mjs`. The site needs
the Cloudflare adapter (`npx astro add cloudflare`); the rest of it can stay static.

```bash
npm install kakia-wiki
```

```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import kakiaWiki from 'kakia-wiki';

export default defineConfig({
  adapter: cloudflare(),
  integrations: [
    kakiaWiki({
      siteName: 'Acme Docs',
      articlePath: '/docs',     // pages at /docs/Main_Page (default /wiki)
      scriptPath: '/docs-w',    // edit, history, api.php (default /w)
      uploadPath: '/docs-files', // uploaded files (default /images)
      defaultSkin: 'docs',
      groupPermissions: { '*': { edit: true, createpage: true } }, // anyone can edit
    }),
  ],
});
```

Every option in `src/wiki/config.ts` can be set here. Objects are merged with the defaults key by
key, so the example above adds anonymous editing and keeps every other permission. Strings,
numbers and arrays replace the default. Unknown options and bad paths stop the build with an
error that names them.

Then bind a D1 database as `DB` in `wrangler.jsonc`, with the wiki's migrations:

```jsonc
"d1_databases": [
  { "binding": "DB", "database_name": "acme-wiki", "migrations_dir": "node_modules/kakia-wiki/migrations" }
]
```

```bash
npx wrangler d1 migrations apply DB --local    # and --remote before deploying
```

The optional bindings work as in a standalone wiki: `FILES` (R2) for uploads, `IMAGES` for
thumbnails, and the mail and Turnstile settings below. Run the migrations again after updating the
package. The wiki's middleware only handles the wiki's own paths and leaves the rest of the site
alone.

## Deploy to Cloudflare

**One click:** use the **Deploy to Cloudflare** button at the top of this README. Cloudflare copies
the repository to your GitHub or GitLab account, creates the D1 database, runs `npm run build`,
then `npm run deploy` (which applies the migrations and deploys the Worker). It also creates the R2
bucket for uploads (R2 has to be enabled on the account first, in the dashboard), and it sets up
builds on every push. The button only works while this repository is public.

**From the command line:**

```bash
npx wrangler login
npx wrangler d1 create kakia-wiki          # add the printed database_id to the DB entry in wrangler.jsonc
npx wrangler r2 bucket create kakia-wiki-files
npm run build
npm run deploy                            # applies migrations, then deploys
```

Create your account as soon as the deploy finishes: whoever signs up first becomes the
administrator.

> Passwords are hashed with PBKDF2 at 50,000 iterations by default, about 7 ms of CPU, so sign-up
> and login fit the Workers Free plan's 10 ms limit. On a paid plan you can raise
> `passwordIterations` in `src/wiki/config.ts` (100,000 is the most Workers allows). Each hash
> stores its own iteration count, and passwords are re-hashed with the current count at the next
> login, so changing it never locks anyone out.

## Configuration

Everything that would live in `LocalSettings.php` is in `src/wiki/config.ts`: site name, project
namespace name, paths, logo, group permissions, autoconfirm thresholds, sidebar, skins
(`defaultSkin`, `skins` and the docs skin's page tree in `docs`), interwiki prefixes and password
policy. Change the defaults there, or pass options to `kakiaWiki()` in `astro.config.mjs` (see
[Add it to an Astro site](#add-it-to-an-astro-site)). Anonymous editing is off by default. Set `'*': { edit: true, createpage: true, createtalk: true }`
to turn it on.

### File uploads

Uploads use the R2 bucket bound as `FILES` in `wrangler.jsonc`. To run without uploads, remove
the `r2_buckets` entry: Special:Upload then explains that uploads are off, and pages show uploaded
files as missing.

Thumbnails: uncomment the `images` binding in `wrangler.jsonc` to resize images with
[Cloudflare Images](https://developers.cloudflare.com/images/transform-images/bindings/). Each new
thumbnail size counts as a transformation (the free allowance is 5,000 unique transformations a
month). Thumbnails are stored in R2 after the first request. If the binding is missing or a
transformation fails, the original file is sent and the browser scales it.

### Email

Email is off until you choose a provider with the `MAIL_PROVIDER` variable and set `MAIL_FROM` to
the sender address:

- `cloudflare`: [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) through
  a `send_email` binding named `SEND_EMAIL`. No API key is needed. The sender must be on a domain
  in your Cloudflare account with Email Sending turned on:

  ```sh
  npx wrangler email sending enable mail.example.org   # adds the SPF/DKIM records
  npx wrangler email sending list                      # domains that can send
  ```

  Then uncomment the `vars` and `send_email` lines at the end of `wrangler.jsonc`, put your
  address in both, and deploy.
- `resend`: the Resend API. Store the key with `npx wrangler secret put RESEND_API_KEY`.
- `outbox`: for development and tests only. Messages are stored in the `mail_outbox` table instead
  of being sent. `.dev.vars.example` turns it on locally.

The provider is behind the `Mailer` service in `src/wiki/services/Mailer.ts`.

### Spam protection

- **Rate limits** (`rateLimits` in `config.ts`, like `$wgRateLimits`) cap edits, moves, rollbacks,
  purges and account creations. The limits can apply per IP address, to new accounts, or per
  account and group. The defaults are MediaWiki's: for example, 8 edits a minute for logged-out
  users and new accounts, and 6 new accounts a day per IP. Sysops are exempt (`noratelimit`).
  Counts are kept in D1.
- **Spam blacklist:** an edit is refused if it adds an external link whose host name matches a
  regex in `spamBlacklist` or on the page MediaWiki:Spam-blacklist (one per line, `#` for
  comments). `spamRegex` (`$wgSpamRegex`) is matched against the whole text.
- **CAPTCHA:** to use Cloudflare Turnstile, set its keys and the wiki will ask for it when someone
  creates an account or adds external links. Autoconfirmed users and sysops are not asked
  (`skipcaptcha`).

  ```bash
  npx wrangler secret put TURNSTILE_SECRET_KEY
  ```

  Then add `"vars": { "TURNSTILE_SITE_KEY": "…" }` to `wrangler.jsonc`. The widget needs
  JavaScript. Without the keys, no CAPTCHA is shown.
- **Special:AbuseLog** (sysops) lists every refused action for 90 days: user, IP, the filter that
  triggered and what matched.

## Tests

```bash
npm test                    # parser, templates, sanitizer, sections, titles, search, spam filters, references, images (Vitest)
cp .dev.vars.example .dev.vars   # local mail goes to the mail_outbox table, which the e2e tests read
npm run db:reset:local && npm run dev
npm run test:e2e            # Playwright flows against the dev server (first account must be new)
```

The end-to-end suite covers:

- sign-up and the admin bootstrap
- editing, section editing, preview and diffs
- history and old revisions
- edit conflicts and automatic section merging
- talk-page topics and signatures
- templates: parameters, parser functions, `<noinclude>`, `subst:` and missing templates
- references: numbering, named reuse, groups, `{{reflist}}` and the missing-list error
- protection, blocks and user rights
- CSRF and XSS attempts
- redirects, search and special pages
- link tables: WhatLinksHere, wanted pages and categories, RefreshLinks
- the parser cache and its invalidation
- category listings, sort keys and hidden categories
- undo and rollback
- moving (with talk page, over a redirect, delete-and-move), deleting and undeleting
- full-text search: stemming, highlighting, `intitle:`, namespaces, paging and deleted pages
- email: confirmation, password reset (single use, no account enumeration, sessions logged
  out), change of address and notifications
- anti-spam: the link blacklist, the new-account edit rate limit and the abuse log
- watchlists: the watch tab, unseen changes, the edit checkbox and both watchlist editors
- file uploads: permissions, type and SVG checks, the file page, thumbnails and inline images,
  serving headers, new versions, delete and undelete, and moves
- api.php: siteinfo, tokens, login, edits (sections, conflicts, append, no-change), revisions in
  both format versions, parse, lists with continuation, errors and logout
- login throttling, logging out and logging back in

## Releasing

The npm package is published by GitHub Actions (`.github/workflows/publish.yml`) using npm
trusted publishing, so no npm token is stored anywhere. To release, bump `version` in
`package.json` and merge it to `main`.

The package's npm page uses `README.npm.md`, which is about installing and configuring the
integration; the workflow puts it in place of this README before publishing. Keep it in step with
the options in `src/wiki/config.ts`.

When `main` has a version that isn't on npm yet, the workflow runs the checks and tests, runs
`npm publish --provenance`, then tags the commit `v<version>` and creates a GitHub release with
generated notes.

## Layout

```
migrations/               D1 schema (MediaWiki-style tables)
integration/              the Astro integration: injects the routes and middleware, passes the options
src/wiki/config.ts        LocalSettings equivalent: the defaults, merged with the integration's options
src/routes/               the routes and middleware the integration injects
src/wiki/preprocessor.ts  templates, parameters, parser functions, subst
src/wiki/parser.ts        wikitext → HTML
src/wiki/renderdata.ts    what rendering reads (templates, existence, files); renderdata.live.ts reads D1
src/wiki/cite.ts          <ref> and <references /> (Cite)
src/wiki/media.ts         [[File:…]] options, sizes and HTML (mediainfo.ts: file type sniffing, SVG checks)
src/wiki/files.ts         uploads, R2 storage, serving and thumbnails, file pages
src/wiki/sanitizer.ts     HTML allowlist, CSS checks, tag balancing
src/wiki/actions.ts       view, edit/submit, history, diff, raw, protect, rollback, purge
src/wiki/pageops.ts       move, delete and undelete
src/wiki/watchlist.ts     watchlist storage and notifications
src/wiki/search.ts        full-text index (FTS5), query parsing and ranked results
src/wiki/antispam.ts      rate limits, spam blacklist, Turnstile CAPTCHA, abuse log (pure parts in spam.ts)
src/wiki/specials.ts      special pages
src/wiki/dispatch.ts      /wiki/… and /w/index.php routing (paths from config.ts)
src/wiki/api.ts           /w/api.php (Action API subset)
src/wiki/db.ts            D1 queries (effects on the Database service); errors.ts: EditConflict, ConcurrentChange
src/wiki/links.ts         link tables (LinksUpdate) and their reports
src/wiki/parsercache.ts   rendered-page cache and invalidation
src/wiki/auth.ts          passwords, sessions, CSRF, login throttle
src/wiki/email.ts         confirmation, password reset, preferences, notifications
src/wiki/user.ts          rights and edit permission checks
src/wiki/services/        Effect services over the bindings: Database (D1), FileStore (R2), Thumbnailer
                          (Images), Mailer, Captcha (Turnstile); layers.ts wires them, runtime.ts runs them.
                          Page requests run as one effect (dispatch.ts); api.ts still calls in with runWiki
src/wiki/skins.ts         choosing the skin (useskin, preference, default)
src/wiki/navtree.ts       the docs skin's page tree, from subpages
src/skins/                the skins (vector/, docs/) and chrome.ts, the tabs and links they lay out
src/components/           the view components (src/components/cdx: Codex wrappers)
src/styles/               codex.css (tokens + component CSS) and content.css (shared content styles)
```

## Contributing

**We only accept LLM-generated changes.** We do not accept human-written code, including tests.
See the [contribution guide](CONTRIBUTING.md) for the required authorship declaration and PR
checklist.

## License

GPL-2.0-or-later, the same license as MediaWiki. Parts of the parser are ports of algorithms
from MediaWiki's `Parser.php`, `Preprocessor_Hash.php`, `Sanitizer.php` and the ParserFunctions
extension. Kakia Wiki is not affiliated with MediaWiki or the Wikimedia Foundation.
