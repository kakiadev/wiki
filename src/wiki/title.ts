import { config } from './config';

export const NS = {
  MEDIA: -2,
  SPECIAL: -1,
  MAIN: 0,
  TALK: 1,
  USER: 2,
  USER_TALK: 3,
  PROJECT: 4,
  PROJECT_TALK: 5,
  FILE: 6,
  FILE_TALK: 7,
  MEDIAWIKI: 8,
  MEDIAWIKI_TALK: 9,
  TEMPLATE: 10,
  TEMPLATE_TALK: 11,
  HELP: 12,
  HELP_TALK: 13,
  CATEGORY: 14,
  CATEGORY_TALK: 15,
} as const;

const metaNs = config.metaNamespace.replace(/ /g, '_');

/** Canonical namespace names (DB-key form, underscores). */
export const NAMESPACE_NAMES: Record<number, string> = {
  [-2]: 'Media',
  [-1]: 'Special',
  0: '',
  1: 'Talk',
  2: 'User',
  3: 'User_talk',
  4: metaNs,
  5: `${metaNs}_talk`,
  6: 'File',
  7: 'File_talk',
  8: 'MediaWiki',
  9: 'MediaWiki_talk',
  10: 'Template',
  11: 'Template_talk',
  12: 'Help',
  13: 'Help_talk',
  14: 'Category',
  15: 'Category_talk',
};

const NAMESPACE_LOOKUP = new Map<string, number>();
for (const [id, name] of Object.entries(NAMESPACE_NAMES)) {
  if (name) NAMESPACE_LOOKUP.set(name.toLowerCase(), Number(id));
}
NAMESPACE_LOOKUP.set('project', NS.PROJECT);
NAMESPACE_LOOKUP.set('project_talk', NS.PROJECT_TALK);
NAMESPACE_LOOKUP.set('image', NS.FILE);
NAMESPACE_LOOKUP.set('image_talk', NS.FILE_TALK);

export function namespaceFromName(name: string): number | undefined {
  return NAMESPACE_LOOKUP.get(name.trim().replace(/[ _]+/g, '_').toLowerCase());
}

/** Characters MediaWiki never allows in titles ($wgLegalTitleChars inverse). */
const ILLEGAL = /[#<>\[\]|{}\u0000-\u001f\u007f�]/;

function ucfirst(s: string): string {
  if (!s) return s;
  const first = String.fromCodePoint(s.codePointAt(0)!);
  return first.toUpperCase() + s.slice(first.length);
}

export class Title {
  private constructor(
    /** Namespace number. */
    readonly ns: number,
    /** DB key without namespace, underscores instead of spaces. */
    readonly dbKey: string,
    /** Fragment (section anchor) without '#', or ''. */
    readonly fragment: string = '',
    /** Interwiki prefix, if this title points to another wiki. */
    readonly interwiki: string = '',
  ) {}

  /**
   * Parse user input such as "talk:foo bar#Section" into a normalised Title.
   * Returns null for invalid titles.
   */
  static newFromText(text: string, defaultNs: number = NS.MAIN): Title | null {
    if (text == null) return null;
    let s = text;
    try {
      // Titles in URLs may still be percent-encoded.
      if (/%[0-9A-Fa-f]{2}/.test(s)) s = decodeURIComponent(s);
    } catch {
      /* leave as-is */
    }
    s = decodeHtmlEntities(s);
    s = s.replace(/[ _  - 　]+/g, ' ').trim();

    let fragment = '';
    const hash = s.indexOf('#');
    if (hash !== -1) {
      fragment = s.slice(hash + 1).trim();
      s = s.slice(0, hash).trim();
    }
    // Leading colon forces the main namespace / suppresses special link behaviour.
    if (s.startsWith(':')) {
      s = s.slice(1).trim();
      defaultNs = NS.MAIN;
    }

    let ns = defaultNs;
    let interwiki = '';
    const colon = s.indexOf(':');
    if (colon > 0) {
      const prefix = s.slice(0, colon);
      const nsId = namespaceFromName(prefix);
      if (nsId !== undefined) {
        ns = nsId;
        s = s.slice(colon + 1).trim();
      } else if (prefix.toLowerCase() in config.interwiki) {
        interwiki = prefix.toLowerCase();
        s = s.slice(colon + 1).trim();
        return new Title(NS.MAIN, s.replace(/ /g, '_'), fragment, interwiki);
      }
    }

    if (s === '' && !fragment) return null;
    if (s === '' && ns !== defaultNs) return null; // "Talk:" alone
    if (ILLEGAL.test(s)) return null;
    if (s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.includes('/./') || s.includes('/../') || s.endsWith('/.') || s.endsWith('/..')) return null;
    if (s.startsWith('~~~')) return null;
    if (new TextEncoder().encode(s).length > 255) return null;

    if (config.capitalLinks || ns === NS.USER || ns === NS.USER_TALK) s = ucfirst(s);
    return new Title(ns, s.replace(/ /g, '_'), fragment);
  }

  static make(ns: number, dbKey: string): Title {
    return new Title(ns, dbKey.replace(/ /g, '_'));
  }

  /** "Main_Page" (DB key, no namespace). */
  get text(): string {
    return this.dbKey.replace(/_/g, ' ');
  }

  get nsText(): string {
    return (NAMESPACE_NAMES[this.ns] ?? '').replace(/_/g, ' ');
  }

  /** "User talk:Foo bar" */
  get prefixedText(): string {
    const nsName = this.nsText;
    return nsName ? `${nsName}:${this.text}` : this.text;
  }

  /** "User_talk:Foo_bar" */
  get prefixedDbKey(): string {
    return this.prefixedText.replace(/ /g, '_');
  }

  /** Base page name for subpages: "Foo/bar/baz" → "Foo/bar". */
  get baseText(): string {
    const i = this.text.lastIndexOf('/');
    return i > 0 ? this.text.slice(0, i) : this.text;
  }

  get isSpecial(): boolean {
    return this.ns === NS.SPECIAL;
  }

  get isTalk(): boolean {
    return this.ns > 0 && this.ns % 2 === 1;
  }

  get isExternal(): boolean {
    return this.interwiki !== '';
  }

  /** Can this title ever be a stored page? */
  get canExist(): boolean {
    return this.ns >= 0 && !this.isExternal && this.dbKey !== '';
  }

  talkPage(): Title {
    return new Title(this.isTalk ? this.ns : this.ns + 1, this.dbKey);
  }

  subjectPage(): Title {
    return new Title(this.isTalk ? this.ns - 1 : this.ns, this.dbKey);
  }

  withFragment(fragment: string): Title {
    return new Title(this.ns, this.dbKey, fragment, this.interwiki);
  }

  equals(other: Title): boolean {
    return this.ns === other.ns && this.dbKey === other.dbKey && this.interwiki === other.interwiki;
  }

  /** Key for maps/sets. */
  get key(): string {
    return `${this.ns}:${this.dbKey}`;
  }

  /** Pretty URL: /wiki/Talk:Foo_bar#Section (config.articlePath) */
  url(query?: Record<string, string | number | undefined | null>): string {
    if (this.isExternal) {
      const pattern = config.interwiki[this.interwiki];
      return pattern.replace('$1', wfUrlencode(this.dbKey)) + (this.fragment ? '#' + anchorEncode(this.fragment) : '');
    }
    const frag = this.fragment ? '#' + anchorEncode(this.fragment) : '';
    const q = query ? Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '') : [];
    if (q.length === 0) return `${config.articlePath}/${wfUrlencode(this.prefixedDbKey)}${frag}`;
    const params = [`title=${wfUrlencode(this.prefixedDbKey).replace(/&/g, '%26').replace(/\+/g, '%2B')}`];
    for (const [k, v] of q) params.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    return `${config.scriptPath}/index.php?${params.join('&')}${frag}`;
  }
}

/** MediaWiki's wfUrlencode: percent-encode, but keep a few characters readable. */
export function wfUrlencode(s: string): string {
  return encodeURIComponent(s)
    .replace(/%3A/gi, ':')
    .replace(/%2F/gi, '/')
    .replace(/%3B/gi, ';')
    .replace(/%40/gi, '@')
    .replace(/%24/gi, '$')
    .replace(/%21/gi, '!')
    .replace(/%2A/gi, '*')
    .replace(/%28/gi, '(')
    .replace(/%29/gi, ')')
    .replace(/%2C/gi, ',')
    .replace(/%7E/gi, '~');
}

/** Anchor for a heading / fragment (HTML5 style, like $wgFragmentMode = ['html5']). */
export function anchorEncode(s: string): string {
  return s.trim().replace(/[ \t\n\r\f]+/g, '_');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  middot: '·',
  times: '×',
  deg: '°',
  euro: '€',
};

export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, ent: string) => {
    if (ent[0] === '#') {
      const cp = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
      return m;
    }
    return NAMED_ENTITIES[ent] ?? m;
  });
}

export function isKnownEntity(name: string): boolean {
  return name in NAMED_ENTITIES;
}

/** Normalise a user name. Returns null if invalid. */
export function normalizeUserName(name: string): string | null {
  const t = Title.newFromText(name, NS.USER);
  if (!t || t.ns !== NS.USER || t.isExternal || t.fragment || t.dbKey.includes('/')) return null;
  const n = t.text;
  if (n.length > 85) return null;
  if (n.includes(':') || n.includes('@')) return null;
  if (isIPAddress(n)) return null;
  return n;
}

export function isIPAddress(s: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || /^[0-9a-fA-F:]+:[0-9a-fA-F:.]*$/.test(s);
}
