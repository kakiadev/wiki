/**
 * Site configuration — the Kakia Wiki equivalent of LocalSettings.php.
 *
 * `defaults` are the settings a new wiki starts with. The options given to the Astro integration
 * (`kakiaWiki({ ... })` in astro.config.mjs) are merged over them: objects are merged key by key,
 * everything else (strings, numbers, arrays) is replaced.
 */
import options from 'virtual:kakia-wiki/options';

export type Right =
  | 'read'
  | 'edit'
  | 'createpage'
  | 'createtalk'
  | 'minoredit'
  | 'createaccount'
  | 'editsemiprotected' // edit pages protected at level "autoconfirmed"
  | 'editprotected' // edit pages protected at level "sysop"
  | 'editinterface' // edit the MediaWiki: namespace
  | 'protect'
  | 'block'
  | 'userrights'
  | 'refreshlinks' // run Special:RefreshLinks
  | 'rollback' // one-click revert of a user's latest edits
  | 'move' // rename pages
  | 'suppressredirect' // move without leaving a redirect behind
  | 'delete' // delete pages (and see deleted history)
  | 'undelete' // restore deleted pages
  | 'noratelimit' // not affected by rateLimits
  | 'skipcaptcha' // never asked to solve a CAPTCHA
  | 'abuselog' // view Special:AbuseLog
  | 'upload' // upload new files
  | 'reupload'; // upload a new version of an existing file

export type SkinName = 'vector' | 'docs';

export const defaults = {
  /** $wgSitename */
  siteName: 'Kakia Wiki',
  /** Name of the project namespace (ns 4). MediaWiki uses $wgSitename by default. */
  metaNamespace: 'Kakia Wiki',
  /** $wgMainPageTitle */
  mainPage: 'Main Page',
  /** $wgCapitalLinks: uppercase the first letter of titles. */
  capitalLinks: true,

  /**
   * Where the wiki lives in the site, without a trailing slash:
   *   articlePath – pages: /wiki/Main_Page ($wgArticlePath)
   *   scriptPath  – index.php (edit, history, …), api.php and the logo ($wgScriptPath)
   *   uploadPath  – uploaded files and thumbnails ($wgUploadPath)
   */
  articlePath: '/wiki',
  scriptPath: '/w',
  uploadPath: '/images',
  /** $wgLogo: the logo and favicon URL. null serves the Kakia Wiki logo from scriptPath. */
  logo: null as string | null,

  /**
   * $wgGroupPermissions. '*' is everyone (including anonymous visitors), 'user' is every
   * logged-in account and 'autoconfirmed' is accounts that meet the thresholds below.
   * Other groups are assigned through Special:UserRights.
   *
   * Anonymous editing is OFF by default (MediaWiki ships with it on). Set
   * `'*': { edit: true, createpage: true, createtalk: true }` to allow it.
   */
  groupPermissions: {
    '*': { read: true, createaccount: true },
    user: { edit: true, createpage: true, createtalk: true, minoredit: true, move: true },
    autoconfirmed: { editsemiprotected: true, skipcaptcha: true, upload: true, reupload: true },
    sysop: { editsemiprotected: true, editprotected: true, editinterface: true, protect: true, block: true, refreshlinks: true, rollback: true,
      suppressredirect: true, delete: true, undelete: true, noratelimit: true, skipcaptcha: true, abuselog: true, upload: true, reupload: true },
    bureaucrat: { userrights: true, noratelimit: true },
  } as Record<string, Partial<Record<Right, boolean>>>,

  /** Groups a bureaucrat can add or remove on Special:UserRights. */
  assignableGroups: ['sysop', 'bureaucrat'],

  /** $wgAutoConfirmAge (seconds) and $wgAutoConfirmCount. */
  autoConfirmAge: 4 * 24 * 3600,
  autoConfirmCount: 10,

  /** The first account created on a fresh wiki gets these groups. */
  bootstrapGroups: ['sysop', 'bureaucrat'],

  /** Sidebar links ([label, page title or URL]). */
  sidebar: [
    ['Main page', 'Main Page'],
    ['Recent changes', 'Special:RecentChanges'],
    ['Random page', 'Special:Random'],
    ['All pages', 'Special:AllPages'],
    ['Special pages', 'Special:SpecialPages'],
  ] as [string, string][],

  /**
   * $wgDefaultSkin: the layout for visitors and for accounts that haven't chosen one.
   *   vector – MediaWiki's Vector look: tabs, a left sidebar and the article in a card
   *   docs   – a documentation layout: a page tree built from subpages, contents on the right
   * Logged-in users can pick another in Special:Preferences, and ?useskin=docs shows a page in
   * another skin for that one request.
   */
  defaultSkin: 'vector' as SkinName,
  /** The skins users may choose (MediaWiki's $wgSkipSkins, inverted). */
  skins: ['vector', 'docs'] as SkinName[],
  /**
   * The docs skin's page tree. Pages in these namespaces are nested by subpage ("Guide/Install"
   * goes under "Guide"); redirects are left out. A wiki with more than navLimit pages shows the
   * first navLimit by title.
   */
  docs: { navNamespaces: [0] as number[], navLimit: 1000 },

  /** Interwiki prefixes: [[wikipedia:Foo]] → https://en.wikipedia.org/wiki/Foo */
  interwiki: {
    wikipedia: 'https://en.wikipedia.org/wiki/$1',
    w: 'https://en.wikipedia.org/wiki/$1',
    wikt: 'https://en.wiktionary.org/wiki/$1',
    mw: 'https://www.mediawiki.org/wiki/$1',
    commons: 'https://commons.wikimedia.org/wiki/$1',
  } as Record<string, string>,

  /**
   * PBKDF2 iterations for password hashing. 50,000 costs about 7 ms of CPU, which fits the Workers
   * Free plan's 10 ms limit; 100,000 (the maximum Workers' WebCrypto allows) costs about 13 ms. On a
   * paid plan you can raise it. Each hash stores its own iteration count, and a password is
   * re-hashed with the current count the next time its owner logs in.
   */
  passwordIterations: 50_000,
  minPasswordLength: 8,
  /** Session lifetime in seconds. */
  sessionLifetime: 30 * 24 * 3600,
  /** Failed logins allowed per account name within loginThrottleWindow seconds. */
  loginThrottleCount: 5,
  loginThrottleWindow: 300,

  /**
   * $wgRateLimits: per action, [max actions, per seconds] for each kind of limit:
   *   anon   – logged-out visitors, per IP address
   *   ip     – logged-out visitors and new accounts, per IP address
   *   newbie – accounts that are not autoconfirmed yet, per account
   *   user   – every account; a group name (e.g. sysop) overrides it with a more generous limit
   * Users with the 'noratelimit' right (sysops) are never limited. The defaults are MediaWiki's.
   */
  rateLimits: {
    edit: { anon: [8, 60], newbie: [8, 60], user: [90, 60] },
    move: { newbie: [2, 120], user: [8, 60] },
    rollback: { user: [10, 60] },
    purge: { anon: [30, 60] },
    createaccount: { ip: [6, 86400] },
    mailpassword: { ip: [5, 3600] },
    confirmemail: { newbie: [3, 86400], user: [10, 86400] },
    changeemail: { newbie: [1, 86400], user: [4, 86400] },
    upload: { newbie: [8, 60], user: [30, 60] },
  } as Record<string, Record<string, [number, number]>>,

  /**
   * SpamBlacklist: regular expressions matched against the host name of every external link an
   * edit adds (e.g. 'casino-[a-z]+\\.example'). Sysops can add more on the page
   * MediaWiki:Spam-blacklist, one per line, with # comments, as with the SpamBlacklist extension.
   */
  spamBlacklist: [] as string[],
  /** $wgSpamRegex: regular expressions matched against the whole text of a save. */
  spamRegex: [] as string[],

  /**
   * Cloudflare Turnstile CAPTCHA (ConfirmEdit). It's on when the TURNSTILE_SITE_KEY variable and
   * the TURNSTILE_SECRET_KEY secret are set. Users with 'skipcaptcha' (autoconfirmed users and
   * sysops) never see it.
   */
  captcha: { createAccount: true, addUrl: true },

  /** Lifetime in seconds of email confirmation links (7 days) and password reset links (1 hour). */
  emailConfirmationExpiry: 7 * 24 * 3600,
  passwordResetExpiry: 3600,

  /**
   * File uploads (stored in the R2 bucket bound as FILES; uploads are off without it).
   * $wgFileExtensions: only these types are accepted, and the content must match the extension.
   * SVG files containing scripts, event handlers or references to other resources are refused.
   */
  fileExtensions: ['png', 'gif', 'jpg', 'jpeg', 'webp', 'svg'],
  /** $wgMaxUploadSize in bytes. Workers accept request bodies up to 100 MB on the Free plan. */
  maxUploadSize: 10 * 1024 * 1024,
  /** Default thumbnail width in pixels ([[File:X|thumb]]); upright scales it. */
  thumbWidth: 220,

  /** Max page size in bytes ($wgMaxArticleSize, MediaWiki default 2 MiB). */
  maxArticleSize: 2 * 1024 * 1024,
};

export type Config = typeof defaults;

/** Options for the integration: any part of the config. */
export type Options = DeepPartial<Config>;
type DeepPartial<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Merge options over defaults: objects key by key, everything else replaced. */
export function mergeConfig(base: Config, opts: Options): Config {
  const unknown = Object.keys(opts).filter((k) => !(k in base));
  if (unknown.length) {
    throw new Error(`Kakia Wiki: unknown option${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}. See src/wiki/config.ts for the options.`);
  }
  const merge = (a: unknown, b: unknown): unknown => {
    if (b === undefined) return a;
    if (!isPlainObject(a) || !isPlainObject(b)) return b;
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = merge(a[k], v);
    return out;
  };
  const merged = merge(base, opts) as Config;
  // MediaWiki names the project namespace after the site unless told otherwise.
  if (opts.siteName !== undefined && opts.metaNamespace === undefined) merged.metaNamespace = merged.siteName;
  if (!merged.skins.includes(merged.defaultSkin)) {
    throw new Error(`Kakia Wiki: defaultSkin "${merged.defaultSkin}" is not one of skins (${merged.skins.join(', ')}).`);
  }
  return merged;
}

export const config: Config = mergeConfig(defaults, options as Options);

