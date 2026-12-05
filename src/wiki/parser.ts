/**
 * A wikitext → HTML parser that follows the structure of MediaWiki's legacy Parser.php:
 * preprocessor (templates, parser functions, variables; see preprocessor.ts) →
 * strip (nowiki/pre/comments) → behaviour switches → HTML sanitizer → tables → headings →
 * internal links → quotes → external links → block levels (lists, paragraphs, <pre>) → TOC.
 *
 * References (<ref>, <references />) are handled in cite.ts, images ([[File:…]]) in media.ts.
 * Not supported (yet): <gallery>, Lua modules.
 */
import { escapeAttr, escapeHtml, stripTags } from './html';
import { sanitizeAttributes, sanitizeHtml } from './sanitizer';
import { anchorEncode, decodeHtmlEntities, NS, Title } from './title';
import { formatTime } from './time';
import { preprocess, type TemplateSource } from './preprocessor';
import { HEADING_RE, markSectionHeadings } from './sections';
import { doCite } from './cite';
import { parseImageOptions, renderImage, renderMediaLink, type FileInfo, type ImageOptions } from './media';

export { HEADING_RE };

export interface ParseOptions {
  /** The page being rendered. */
  title: Title;
  /** Given titles, return the keys (Title.key) of those that exist. */
  linkExists?: (titles: Title[]) => Promise<Set<string>>;
  /** Show [edit] links next to headings (current revision only). */
  editSections?: boolean;
  now?: Date;
  /** Load pages for transclusion: the latest wikitext, keyed by Title.key, null if missing. */
  fetchTemplates?: (titles: Title[]) => Promise<Map<string, TemplateSource | null>>;
  /** Origin used by {{fullurl:}} and {{SERVER}}. */
  server?: string;
  /** Look up uploaded files by DB key (no namespace); missing files are left out. */
  fileInfo?: (names: string[]) => Promise<Map<string, FileInfo>>;
}

export interface Heading {
  level: number;
  /** Section index used by action=edit&section=N; null for headings that come from a template. */
  index: number | null;
  anchor: string;
  /** Plain text of the heading. */
  text: string;
  number: string;
}

export interface ParseOutput {
  html: string;
  categories: Title[];
  /** Explicit sort keys from [[Category:X|key]], by category DB key. */
  categorySortKeys: Record<string, string>;
  /** Page properties (page_props): defaultsort, displaytitle and behaviour switches like hiddencat. */
  properties: Record<string, string>;
  redirect: Title | null;
  headings: Heading[];
  /** Titles linked from the page. */
  links: Title[];
  /** Pages transcluded by the page (templates), including missing ones. */
  templates: Title[];
  /** Seconds the output may be cached for; null means until something invalidates it. */
  cacheExpiry: number | null;
  /** Limit warnings from the preprocessor. */
  warnings: string[];
  /** Files used by the page ([[File:…]], [[Media:…]]), as DB keys without the namespace. */
  images: string[];
}

const MARK = '\u007f';
const MARK_RE = /\u007f([MBT])(\d+)\u007f/g;

const BEHAVIOR_SWITCHES = [
  'NOTOC',
  'FORCETOC',
  'TOC',
  'NOEDITSECTION',
  'NEWSECTIONLINK',
  'NONEWSECTIONLINK',
  'NOGALLERY',
  'HIDDENCAT',
  'NOCONTENTCONVERT',
  'NOCC',
  'NOTITLECONVERT',
  'NOTC',
  'INDEX',
  'NOINDEX',
  'STATICREDIRECT',
  'DISAMBIG',
  'EXPECTUNUSEDCATEGORY',
];

/** Behaviour switches stored as page properties (MediaWiki's page_props). */
const PAGE_PROP_SWITCHES = new Set([
  'HIDDENCAT',
  'NOINDEX',
  'INDEX',
  'NEWSECTIONLINK',
  'NONEWSECTIONLINK',
  'NOTOC',
  'NOEDITSECTION',
  'NOGALLERY',
  'DISAMBIG',
  'EXPECTUNUSEDCATEGORY',
  'STATICREDIRECT',
]);

const REDIRECT_RE = /^\s*#REDIRECT\s*:?\s*\[\[([^\[\]|\n]+)(?:\|[^\[\]\n]*)?\]\]/i;

export function getRedirectTarget(text: string): Title | null {
  const m = REDIRECT_RE.exec(text);
  if (!m) return null;
  const t = Title.newFromText(m[1]);
  return t && (t.canExist || t.isExternal) ? t : null;
}

/** One [[File:…]] or [[Media:…]] use, rendered once file information is loaded. */
interface MediaUse {
  kind: 'image' | 'media';
  title: Title;
  options: ImageOptions | null;
  captionHtml: string;
  captionText: string;
  link: { open: string; close: string } | null;
}

interface LinkRecord {
  kind: 'internal' | 'external' | 'interwiki' | 'anchor';
  title?: Title;
  href?: string;
  extraClass?: string;
}

class ParserState {
  markers: string[] = [];
  links: LinkRecord[] = [];
  flags = new Set<string>();
  categories: Title[] = [];
  categorySortKeys: Record<string, string> = {};
  externalLinkCount = 0;
  media: MediaUse[] = [];

  /**
   * Replace finished HTML with a placeholder so later passes leave it alone.
   * Kinds: 'M' inline content, 'B' block content (<pre>), 'T' a sanitized HTML tag.
   */
  mark(html: string, kind: 'M' | 'B' | 'T' = 'M'): string {
    this.markers.push(html);
    return `${MARK}${kind}${this.markers.length - 1}${MARK}`;
  }

  /** Recursively expand markers, optionally only those of one kind. */
  unmark(text: string, onlyKind?: 'M' | 'B' | 'T'): string {
    for (let depth = 0; depth < 10 && text.includes(MARK); depth++) {
      const next = text.replace(MARK_RE, (m, kind, n) => {
        const html = this.markers[Number(n)];
        return html === undefined || (onlyKind && kind !== onlyKind) ? m : html;
      });
      if (next === text) break;
      text = next;
    }
    return text;
  }
}

export async function parse(input: string, opts: ParseOptions): Promise<ParseOutput> {
  const st = new ParserState();
  const now = opts.now ?? new Date();
  let text = input.replace(/\u007f/g, '').replace(/\r\n?/g, '\n');

  const redirect = getRedirectTarget(text);
  if (redirect) text = text.replace(REDIRECT_RE, '');

  // Number the page's own headings before templates can add more.
  text = markSectionHeadings(text, (n) => `${MARK}S${n}${MARK}`);
  const pre = await preprocess(text, {
    title: opts.title,
    now,
    fetchTemplates: opts.fetchTemplates,
    linkExists: opts.linkExists,
    server: opts.server,
  });
  text = pre.text;

  text = stripExtensionTags(text, st);
  text = doCite(text, { mark: (html, kind) => st.mark(html, kind), inline: (wikitext) => parseInline(wikitext, st) });
  text = doMagicWords(text, st);
  text = sanitizeHtml(text, (tag) => st.mark(tag, 'T'));
  text = doTables(text, st);
  const headingMarks: HeadingMark[] = [];
  text = doHeadings(text, headingMarks);
  text = doInternalLinks(text, st);
  // A second pass for [[File:…|…]] whose caption contained links, now turned into markers.
  if (text.includes('[[')) text = doInternalLinks(text, st, true);
  text = text.split('\n').map(doQuotes).join('\n');
  text = doExternalLinks(text, st);
  // Tag markers must be visible to the block-level pass so it can avoid wrapping them in <p>.
  text = st.unmark(text, 'T');
  text = doBlockLevels(text);

  // Headings, TOC and edit section links.
  const headings: Heading[] = [];
  const usedAnchors = new Map<string, number>();
  const counters: number[] = [];
  const levelStack: number[] = [];
  headingMarks.forEach((hm) => {
    const re = new RegExp(`${escapeRegex(hm.open)}([\\s\\S]*?)${escapeRegex(hm.close)}`);
    const m = re.exec(text);
    if (!m) return;
    const inner = st.unmark(m[1]).trim();
    const plain = decodeHtmlEntities(stripTags(inner)).trim();
    let anchor = anchorEncode(plain) || 'section';
    const seen = usedAnchors.get(anchor.toLowerCase()) ?? 0;
    usedAnchors.set(anchor.toLowerCase(), seen + 1);
    if (seen) anchor = `${anchor}_${seen + 1}`;

    // TOC numbering: nest by relative heading level, like MediaWiki.
    while (levelStack.length && levelStack[levelStack.length - 1] > hm.level) {
      levelStack.pop();
      counters.pop();
    }
    if (levelStack.length && levelStack[levelStack.length - 1] === hm.level) {
      counters[counters.length - 1]++;
    } else {
      levelStack.push(hm.level);
      counters.push(1);
    }
    const number = counters.join('.');
    headings.push({ level: hm.level, index: hm.section, anchor, text: plain, number });

    const editLink =
      opts.editSections !== false && !st.flags.has('NOEDITSECTION') && hm.section !== null
        ? `<span class="mw-editsection"><span class="mw-editsection-bracket">[</span><a href="${escapeAttr(
            opts.title.url({ action: 'edit', section: hm.section }),
          )}" title="Edit section: ${escapeAttr(plain)}">edit</a><span class="mw-editsection-bracket">]</span></span>`
        : '';
    const html = `<div class="mw-heading mw-heading${hm.level}"><h${hm.level} id="${escapeAttr(anchor)}">${inner}</h${hm.level}>${editLink}</div>`;
    text = text.slice(0, m.index) + html + text.slice(m.index + m[0].length);
  });

  const tocMarker = `${MARK}TOC${MARK}`;
  const wantToc = !st.flags.has('NOTOC') && (headings.length >= 4 || st.flags.has('FORCETOC') || (st.flags.has('TOC') && headings.length > 0));
  if (wantToc) {
    const toc = buildToc(headings);
    if (text.includes(tocMarker)) {
      text = text.replace(tocMarker, toc);
    } else {
      const first = text.indexOf('<div class="mw-heading');
      text = first === -1 ? text + toc : text.slice(0, first) + toc + text.slice(first);
    }
  }
  text = text.split(tocMarker).join('');
  // A __TOC__ on its own line leaves an empty paragraph behind.
  text = text.replace(/<p>\s*<\/p>\n?/g, '');

  // Resolve link existence (blue vs. red links) in one batch.
  const internal = st.links.filter((l) => l.kind === 'internal' && l.title).map((l) => l.title!);
  const toCheck = internal.filter((t) => t.ns >= 0);
  const existing = opts.linkExists && toCheck.length ? await opts.linkExists(dedupeTitles(toCheck)) : new Set<string>();

  text = st.unmark(text);
  if (st.media.length) {
    const names = [...new Set(st.media.map((m) => m.title.dbKey))];
    const files = opts.fileInfo ? await opts.fileInfo(names) : new Map<string, FileInfo>();
    text = text.replace(/\u007fF(\d+)\u007f/g, (_, n) => {
      const use = st.media[Number(n)];
      const file = files.get(use.title.dbKey) ?? null;
      if (use.kind === 'media') return renderMediaLink(use.title, file, use.captionHtml);
      return renderImage({ title: use.title, file, options: use.options!, captionHtml: use.captionHtml, captionText: use.captionText, link: use.link });
    });
  }
  text = text.replace(/\u007fL(\d+)\u007f/g, (_, n) => linkOpenTag(st.links[Number(n)], existing, opts.title));
  text = text.replace(/\u007fLC\u007f/g, '</a>').replace(/\u007f[^\u007f]*\u007f/g, '');

  return {
    html: text.trim(),
    categories: st.categories,
    categorySortKeys: st.categorySortKeys,
    properties: {
      ...pre.properties,
      ...Object.fromEntries([...st.flags].filter((f) => PAGE_PROP_SWITCHES.has(f)).map((f) => [f.toLowerCase(), ''])),
    },
    redirect,
    headings,
    links: dedupeTitles([...internal, ...pre.existenceLinks]),
    cacheExpiry: pre.volatile ? 3600 : null,
    templates: pre.templates,
    warnings: pre.warnings,
    images: [...new Set(st.media.map((m) => m.title.dbKey))],
  };
}

function dedupeTitles(titles: Title[]): Title[] {
  const seen = new Map<string, Title>();
  for (const t of titles) if (!seen.has(t.key)) seen.set(t.key, t);
  return [...seen.values()];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function linkOpenTag(link: LinkRecord, existing: Set<string>, current: Title): string {
  if (!link) return '<a>';
  switch (link.kind) {
    case 'anchor':
      return `<a href="${escapeAttr(link.href!)}">`;
    case 'external':
      return `<a rel="nofollow" class="external ${link.extraClass ?? 'text'}" href="${escapeAttr(link.href!)}">`;
    case 'interwiki':
      return `<a href="${escapeAttr(link.href!)}" class="extiw" title="${escapeAttr(link.title!.interwiki + ':' + link.title!.text)}">`;
    case 'internal': {
      const t = link.title!;
      if (t.equals(current) && !t.fragment) return '<a class="mw-selflink selflink">';
      const exists = t.isSpecial || existing.has(t.key);
      if (exists) return `<a href="${escapeAttr(t.url())}" title="${escapeAttr(t.prefixedText)}">`;
      return `<a href="${escapeAttr(t.url({ action: 'edit', redlink: 1 }))}" class="new" title="${escapeAttr(t.prefixedText + ' (page does not exist)')}">`;
    }
  }
}

/** <nowiki>, <pre>, <syntaxhighlight>/<source>, <!-- comments -->. */
function stripExtensionTags(text: string, st: ParserState): string {
  text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  text = text.replace(/<nowiki\s*\/>/gi, '');
  text = text.replace(/<nowiki(?:\s[^>]*)?>([\s\S]*?)(?:<\/nowiki>|$)/gi, (_, inner: string) => st.mark(escapeHtml(decodeHtmlEntities(inner))));
  text = text.replace(/<pre(\s[^>]*)?>([\s\S]*?)(?:<\/pre>|$)/gi, (_, attrs: string | undefined, inner: string) =>
    st.mark(`<pre${sanitizeAttributes(attrs ?? '', 'pre')}>${escapeHtml(inner.replace(/^\n/, ''))}</pre>`, 'B'),
  );
  text = text.replace(/<(syntaxhighlight|source)(\s[^>]*)?>([\s\S]*?)(?:<\/\1>|$)/gi, (_, _tag, attrs: string | undefined, inner: string) => {
    const lang = /lang\s*=\s*["']?([\w+#-]+)/i.exec(attrs ?? '')?.[1];
    const inline = /\binline\b/i.test(attrs ?? '');
    const code = escapeHtml(inner.replace(/^\n/, '').replace(/\s+$/, ''));
    const cls = `mw-highlight${lang ? ' mw-highlight-lang-' + escapeAttr(lang.toLowerCase()) : ''}`;
    return inline ? st.mark(`<code class="${cls}">${code}</code>`) : st.mark(`<div class="${cls}"><pre>${code}</pre></div>`, 'B');
  });
  return text;
}

/** Inline wikitext (ref content): HTML, links, bold/italic and external links, no block structure. */
function parseInline(text: string, st: ParserState): string {
  let out = sanitizeHtml(text, (tag) => st.mark(tag, 'T'));
  out = doInternalLinks(out, st);
  out = out.split('\n').map(doQuotes).join('\n');
  return doExternalLinks(out, st);
}

/** Behaviour switches (__NOTOC__, …). Templates and variables are handled by the preprocessor. */
function doMagicWords(text: string, st: ParserState): string {
  for (const sw of BEHAVIOR_SWITCHES) {
    const re = new RegExp(`__${sw}__`, 'g');
    if (re.test(text)) {
      st.flags.add(sw);
      text = text.replace(re, sw === 'TOC' ? `${MARK}TOC${MARK}` : '');
    }
  }
  // Template parameters left over on the page itself ({{{1}}}) are shown literally.
  text = text.replace(/\{\{\{[^{}]*\}\}\}/g, (m) => st.mark(escapeHtml(m)));
  return text;
}

function doTables(text: string, st: ParserState): string {
  const lines = text.split('\n');
  const out: string[] = [];
  const tdHistory: boolean[] = [];
  const lastTagHistory: string[] = [];
  const trHistory: boolean[] = [];
  const trAttributes: string[] = [];
  const hasOpenedTr: boolean[] = [];
  const indentHistory: number[] = [];
  // Attributes in table syntax may contain tag markers; unmark them so the attribute parser sees text.
  const attrs = (raw: string, tag: string) => sanitizeAttributes(st.unmark(raw), tag);

  for (const outLine of lines) {
    let line = outLine.trim();
    if (line === '') {
      out.push(outLine);
      continue;
    }
    const first2 = line.slice(0, 2);
    const open = /^(:*)\s*\{\|(.*)$/.exec(line);
    if (open) {
      const indent = open[1].length;
      out.push('<dl><dd>'.repeat(indent) + `<table${attrs(open[2], 'table')}>`);
      tdHistory.push(false);
      lastTagHistory.push('');
      trHistory.push(false);
      trAttributes.push('');
      hasOpenedTr.push(false);
      indentHistory.push(indent);
      continue;
    }
    if (tdHistory.length === 0) {
      out.push(outLine);
      continue;
    }
    if (first2 === '|}') {
      line = '</table>' + line.slice(2);
      const lastTag = lastTagHistory.pop()!;
      if (!hasOpenedTr.pop()) line = '<tr><td></td></tr>' + line;
      if (trHistory.pop()) line = '</tr>' + line;
      if (tdHistory.pop()) line = `</${lastTag}>` + line;
      trAttributes.pop();
      out.push(line + '</dd></dl>'.repeat(indentHistory.pop() ?? 0));
      continue;
    }
    if (first2 === '|-') {
      const top = tdHistory.length - 1;
      trAttributes[top] = attrs(line.replace(/^\|-+/, ''), 'tr');
      let l = '';
      const lastTag = lastTagHistory.pop()!;
      hasOpenedTr[top] = true;
      if (trHistory.pop()) l = '</tr>';
      if (tdHistory.pop()) l = `</${lastTag}>` + l;
      out.push(l);
      trHistory.push(false);
      tdHistory.push(false);
      lastTagHistory.push('');
      continue;
    }
    const firstChar = line[0];
    if (firstChar === '|' || firstChar === '!' || first2 === '|+') {
      let kind: string;
      if (first2 === '|+') {
        kind = '+';
        line = line.slice(2);
      } else {
        kind = firstChar;
        line = line.slice(1);
      }
      if (kind === '!') line = line.replace(/!!/g, '||');
      const cells = line.split('||');
      let result = '';
      const top = tdHistory.length - 1;
      for (const cell of cells) {
        let previous = '';
        if (kind !== '+') {
          if (!trHistory[top]) {
            previous = `<tr${trAttributes[top]}>\n`;
            trHistory[top] = true;
            trAttributes[top] = '';
          }
          hasOpenedTr[top] = true;
        }
        let lastTag = lastTagHistory.pop()!;
        if (tdHistory.pop()) previous = `</${lastTag}>\n` + previous;
        lastTag = kind === '|' ? 'td' : kind === '!' ? 'th' : 'caption';
        lastTagHistory.push(lastTag);

        // "attrs | content", unless the first '|' belongs to a link.
        const pipe = cell.indexOf('|');
        let cellAttrs = '';
        let content = cell;
        if (pipe !== -1 && !cell.slice(0, pipe).includes('[[')) {
          cellAttrs = attrs(cell.slice(0, pipe), lastTag);
          content = cell.slice(pipe + 1);
        }
        result += `${previous}<${lastTag}${cellAttrs}>${content}`;
        tdHistory.push(true);
      }
      out.push(result);
      continue;
    }
    out.push(outLine);
  }
  // Close tables left open at the end of the text.
  while (tdHistory.length) {
    const lastTag = lastTagHistory.pop();
    if (tdHistory.pop()) out.push(`</${lastTag}>`);
    if (trHistory.pop()) out.push('</tr>');
    if (!hasOpenedTr.pop()) out.push('<tr><td></td></tr>');
    out.push('</table>' + '</dd></dl>'.repeat(indentHistory.pop() ?? 0));
  }
  return out.join('\n');
}

interface HeadingMark {
  open: string;
  close: string;
  level: number;
  /** Section number in the page's wikitext, or null for a heading produced by a template. */
  section: number | null;
}

const SECTION_MARK_RE = /\u007fS(\d+)\u007f/;

function doHeadings(text: string, marks: HeadingMark[]): string {
  return text
    .split('\n')
    .map((line) => {
      const m = HEADING_RE.exec(line);
      if (!m) return line;
      const level = m[1].length;
      const n = marks.length;
      const open = `${MARK}H${n}O${MARK}`;
      const close = `${MARK}H${n}C${MARK}`;
      const sm = SECTION_MARK_RE.exec(m[2]);
      marks.push({ open, close, level, section: sm ? Number(sm[1]) : null });
      return open + m[2].replace(SECTION_MARK_RE, '').trim() + close;
    })
    .join('\n');
}

/** Plain text of parsed inline HTML (markers resolved and removed), for alt and title attributes. */
function plainText(html: string, st: ParserState): string {
  return decodeHtmlEntities(stripTags(st.unmark(html).replace(/\u007f[^\u007f]*\u007f/g, '')))
    .replace(/\s+/g, ' ')
    .trim();
}

/** [[File:Name|options|caption]] → a marker resolved once the file's size is known. */
function imageLink(title: Title, rawText: string | undefined, st: ParserState): string {
  const options = parseImageOptions(rawText !== undefined ? rawText.split('|') : []);
  const captionHtml = options.caption ? parseInline(options.caption, st) : '';
  const captionText = plainText(captionHtml, st);
  if (options.alt !== null) options.alt = plainText(options.alt, st);
  let link: MediaUse['link'] = null;
  if (options.link !== null) {
    const target = plainText(options.link, st);
    if (target === '') link = { open: '', close: '' };
    else if (new RegExp(`^${URL_PROTOCOLS}`, 'i').test(target)) {
      st.links.push({ kind: 'external', href: target, extraClass: 'image' });
      link = { open: `${MARK}L${st.links.length - 1}${MARK}`, close: `${MARK}LC${MARK}` };
    } else {
      const t = Title.newFromText(target);
      if (t) {
        st.links.push(t.isExternal ? { kind: 'interwiki', title: t, href: t.url() } : { kind: 'internal', title: t });
        link = { open: `${MARK}L${st.links.length - 1}${MARK}`, close: `${MARK}LC${MARK}` };
      }
    }
  }
  st.media.push({ kind: 'image', title: Title.make(NS.FILE, title.dbKey), options, captionHtml, captionText, link });
  const marker = `${MARK}F${st.media.length - 1}${MARK}`;
  // Framed and aligned images are blocks (<figure>): keep them out of paragraphs.
  return options.type === 'thumb' || options.type === 'frame' || options.halign !== null ? st.mark(marker, 'B') : st.mark(marker);
}

function doInternalLinks(text: string, st: ParserState, filesOnly = false): string {
  const re = /\[\[([^\[\]|\n]+)(?:\|((?:[^\[\]\n]|\[(?!\[)|\](?!\]))*))?\]\]([a-z]+)?/g;
  return text.replace(re, (whole, rawTarget: string, rawText: string | undefined, trail: string | undefined) => {
    const target = decodeHtmlEntities(st.unmark(rawTarget)).trim();
    const leadingColon = target.startsWith(':');
    if (filesOnly) {
      const t = leadingColon ? null : Title.newFromText(target);
      if (!t || t.ns !== NS.FILE || t.isExternal) return whole;
    }

    if (target.startsWith('#')) {
      st.links.push({ kind: 'anchor', href: '#' + anchorEncode(target.slice(1)) });
      const label = rawText !== undefined && rawText !== '' ? rawText : rawTarget.trim();
      return `${MARK}L${st.links.length - 1}${MARK}${label}${trail ?? ''}${MARK}LC${MARK}`;
    }

    const title = Title.newFromText(target);
    if (!title) return whole;

    if (!leadingColon && title.ns === NS.CATEGORY && !title.isExternal) {
      if (!st.categories.some((c) => c.dbKey === title.dbKey)) st.categories.push(Title.make(title.ns, title.dbKey));
      if (rawText !== undefined && rawText.trim() !== '') {
        st.categorySortKeys[title.dbKey] = decodeHtmlEntities(stripTags(st.unmark(rawText))).trim();
      }
      return '';
    }

    if (!leadingColon && title.ns === NS.FILE && !title.isExternal) return imageLink(title, rawText, st) + (trail ?? '');
    if (title.ns === NS.MEDIA) {
      const label = rawText !== undefined && rawText !== '' ? parseInline(rawText, st) : escapeHtml(title.text);
      st.media.push({ kind: 'media', title: Title.make(NS.FILE, title.dbKey), options: null, captionHtml: label + (trail ?? ''), captionText: '', link: null });
      return st.mark(`${MARK}F${st.media.length - 1}${MARK}`);
    }

    const label = (rawText !== undefined && rawText !== '' ? rawText : rawTarget.trim().replace(/^:/, '')) + (trail ?? '');

    if (title.isExternal) {
      st.links.push({ kind: 'interwiki', title, href: title.url() });
    } else {
      st.links.push({ kind: 'internal', title });
    }
    return `${MARK}L${st.links.length - 1}${MARK}${label}${MARK}LC${MARK}`;
  });
}

const URL_PROTOCOLS = '(?:https?:\\/\\/|ftp:\\/\\/|mailto:|irc:\\/\\/|ircs:\\/\\/|news:|\\/\\/)';
const URL_CHARS = `(?:(?!&(?:lt|gt|quot|nbsp);)[^\\s\\[\\]"<>\\u007f])+`;

function doExternalLinks(text: string, st: ParserState): string {
  // [http://example.com label]
  const bracketed = new RegExp(`\\[(${URL_PROTOCOLS}${URL_CHARS})(?:[ \\t]+([^\\]\\n]*))?\\]`, 'g');
  text = text.replace(bracketed, (_, url: string, label: string | undefined) => {
    const href = decodeHtmlEntities(url);
    let extraClass = 'text';
    if (label === undefined || label.trim() === '') {
      label = `[${++st.externalLinkCount}]`;
      extraClass = 'autonumber';
    }
    st.links.push({ kind: 'external', href, extraClass });
    return `${MARK}L${st.links.length - 1}${MARK}${label}${MARK}LC${MARK}`;
  });

  // Bare URLs, outside existing links.
  const bare = new RegExp(`(^|[^\\w/])((?:https?|ftp):\\/\\/${URL_CHARS})`, 'g');
  const segments = text.split(/(\u007fL\d+\u007f[\s\S]*?\u007fLC\u007f)/);
  return segments
    .map((seg, i) => {
      if (i % 2 === 1) return seg;
      return seg.replace(bare, (_, pre: string, url: string) => {
        let trailing = '';
        // Trailing punctuation is not part of the URL (keep ')' if the URL has a '(').
        const punct = url.includes('(') ? /[,;.:!?]+$/ : /[,;.:!?)]+$/;
        const m = punct.exec(url);
        if (m) {
          trailing = m[0];
          url = url.slice(0, -trailing.length);
        }
        st.links.push({ kind: 'external', href: decodeHtmlEntities(url), extraClass: 'free' });
        return `${pre}${MARK}L${st.links.length - 1}${MARK}${url}${MARK}LC${MARK}${trailing}`;
      });
    })
    .join('');
}

/** '''bold''' and ''italic'', ported from Parser::doQuotes. */
export function doQuotes(line: string): string {
  const arr = line.split(/(''+)/);
  if (arr.length === 1) return line;
  let numItalics = 0;
  let numBold = 0;
  for (let i = 1; i < arr.length; i += 2) {
    const len = arr[i].length;
    if (len === 4) {
      arr[i - 1] += "'";
      arr[i] = "'''";
    } else if (len > 5) {
      arr[i - 1] += "'".repeat(len - 5);
      arr[i] = "'''''";
    }
    const l = arr[i].length;
    if (l === 2) numItalics++;
    else if (l === 3) numBold++;
    else if (l === 5) {
      numItalics++;
      numBold++;
    }
  }
  if (numItalics % 2 === 1 && numBold % 2 === 1) {
    let firstSingleLetter = -1;
    let firstMultiLetter = -1;
    let firstSpace = -1;
    for (let i = 1; i < arr.length; i += 2) {
      if (arr[i].length !== 3) continue;
      const x1 = arr[i - 1].slice(-1);
      const x2 = arr[i - 1].slice(-2, -1);
      if (x1 === ' ') {
        if (firstSpace === -1) firstSpace = i;
      } else if (x2 === ' ' || x2 === '') {
        firstSingleLetter = i;
        break;
      } else if (firstMultiLetter === -1) {
        firstMultiLetter = i;
      }
    }
    const pick = firstSingleLetter > -1 ? firstSingleLetter : firstMultiLetter > -1 ? firstMultiLetter : firstSpace;
    if (pick > -1) {
      arr[pick] = "''";
      arr[pick - 1] += "'";
    }
  }

  let output = '';
  let buffer = '';
  let state = '';
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i];
    if (i % 2 === 0) {
      if (state === 'both') buffer += r;
      else output += r;
      continue;
    }
    const len = r.length;
    if (len === 2) {
      if (state === 'i') {
        output += '</i>';
        state = '';
      } else if (state === 'bi') {
        output += '</i>';
        state = 'b';
      } else if (state === 'ib') {
        output += '</b></i><b>';
        state = 'b';
      } else if (state === 'both') {
        output += `<b><i>${buffer}</i>`;
        state = 'b';
      } else {
        output += '<i>';
        state += 'i';
      }
    } else if (len === 3) {
      if (state === 'b') {
        output += '</b>';
        state = '';
      } else if (state === 'bi') {
        output += '</i></b><i>';
        state = 'i';
      } else if (state === 'ib') {
        output += '</b>';
        state = 'i';
      } else if (state === 'both') {
        output += `<i><b>${buffer}</b>`;
        state = 'i';
      } else {
        output += '<b>';
        state += 'b';
      }
    } else if (len === 5) {
      if (state === 'b') {
        output += '</b><i>';
        state = 'i';
      } else if (state === 'i') {
        output += '</i><b>';
        state = 'b';
      } else if (state === 'bi') {
        output += '</i></b>';
        state = '';
      } else if (state === 'ib') {
        output += '</b></i>';
        state = '';
      } else if (state === 'both') {
        output += `<i><b>${buffer}</b></i>`;
        state = '';
      } else {
        buffer = '';
        state = 'both';
      }
    }
  }
  if (state === 'b' || state === 'ib') output += '</b>';
  if (state === 'i' || state === 'bi' || state === 'ib') output += '</i>';
  if (state === 'bi') output += '</b>';
  if (state === 'both' && buffer) output += `<b><i>${buffer}</i></b>`;
  return output;
}

const OPEN_MATCH = /(?:<table|<h1|<h2|<h3|<h4|<h5|<h6|<pre|<tr|<p[\s>]|<ul|<ol|<dl|<li|<\/tr|<\/td|<\/th|<div)/i;
const CLOSE_MATCH =
  /(?:<\/table|<\/h1|<\/h2|<\/h3|<\/h4|<\/h5|<\/h6|<td|<th|<\/?blockquote|<\/div|<hr|<\/pre|<\/p>|<\/ul|<\/ol|<\/dl|<\/?center|\u007fH\d+[OC]\u007f|\u007fTOC\u007f|\u007fB\d+\u007f)/i;

/** Lists, definition lists, indentation, <pre> by leading space, <hr>, and paragraphs. */
function doBlockLevels(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let lastPrefix = '';
  let inBlockElem = false;
  let inPre = false; // leading-space pre
  let paragraph: string[] | null = null;

  const closeParagraph = () => {
    if (paragraph && paragraph.some((l) => l.trim() !== '')) out.push(`<p>${paragraph.join('\n')}\n</p>`);
    paragraph = null;
  };
  const closePre = () => {
    if (inPre) {
      out[out.length - 1] += '</pre>';
      inPre = false;
    }
  };

  const openFor = (c: string) => (c === '*' ? '<ul><li>' : c === '#' ? '<ol><li>' : c === ';' ? '<dl><dt>' : '<dl><dd>');
  const closeFor = (c: string) => (c === '*' ? '</li></ul>' : c === '#' ? '</li></ol>' : c === ';' ? '</dt></dl>' : '</dd></dl>');
  const nextItem = (c: string, prev: string) => {
    if (c === '*' || c === '#') return '</li><li>';
    const closePrev = prev === ';' ? '</dt>' : '</dd>';
    return closePrev + (c === ';' ? '<dt>' : '<dd>');
  };

  for (const rawLine of lines) {
    let line = rawLine;
    const prefixMatch = !inPre ? /^([*#:;]+)/.exec(line) : null;

    if (prefixMatch) {
      closeParagraph();
      closePre();
      const prefix = prefixMatch[1];
      line = line.slice(prefix.length);
      // ';' and ':' continue the same <dl>.
      const norm = (p: string) => p.replace(/;/g, ':');
      let common = 0;
      while (common < prefix.length && common < lastPrefix.length && norm(prefix[common]) === norm(lastPrefix[common])) common++;

      let html = '';
      // Close deeper levels of the previous list.
      for (let i = lastPrefix.length - 1; i >= common; i--) html += closeFor(lastPrefix[i]);
      if (common === prefix.length && common > 0) {
        // Same depth: new item at the last level.
        html += nextItem(prefix[common - 1], lastPrefix[common - 1]);
      }
      for (let i = common; i < prefix.length; i++) html += openFor(prefix[i]);

      // "; term : definition" on one line.
      let content = line.trim();
      if (prefix.endsWith(';')) {
        const colon = findColonOutsideMarkup(content);
        if (colon !== -1) {
          const term = content.slice(0, colon).trim();
          const def = content.slice(colon + 1).trim();
          content = `${term}</dt><dd>${def}`;
          // The item now ends in a <dd>; record it as ':' so the next line closes it correctly.
          lastPrefix = prefix.slice(0, -1) + ':';
          out.push(html + content);
          continue;
        }
      }
      out.push(html + content);
      lastPrefix = prefix;
      continue;
    }

    // Not a list line: close any open list.
    if (lastPrefix) {
      let html = '';
      for (let i = lastPrefix.length - 1; i >= 0; i--) html += closeFor(lastPrefix[i]);
      out.push(html);
      lastPrefix = '';
    }

    const openMatch = OPEN_MATCH.test(line);
    const closeMatch = CLOSE_MATCH.test(line);
    if (openMatch || closeMatch) {
      closeParagraph();
      closePre();
      inBlockElem = !closeMatch;
      out.push(line);
      continue;
    }
    if (inBlockElem) {
      out.push(line);
      continue;
    }
    if (line.startsWith(' ') && line.trim() !== '') {
      closeParagraph();
      if (!inPre) {
        out.push('<pre>' + line.slice(1));
        inPre = true;
      } else {
        out.push(line.slice(1));
      }
      continue;
    }
    closePre();
    if (/^-{4,}/.test(line)) {
      closeParagraph();
      out.push('<hr>' + line.replace(/^-{4,}/, ''));
      continue;
    }
    if (line.trim() === '') {
      closeParagraph();
      continue;
    }
    if (!paragraph) paragraph = [];
    paragraph.push(line);
  }
  closeParagraph();
  closePre();
  if (lastPrefix) {
    let html = '';
    for (let i = lastPrefix.length - 1; i >= 0; i--) html += closeFor(lastPrefix[i]);
    out.push(html);
  }
  return out.join('\n');
}

/** First ':' in a definition-list line that isn't inside a tag. */
function findColonOutsideMarkup(s: string): number {
  let inTag = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '<') inTag = true;
    else if (c === '>') inTag = false;
    else if (c === ':' && !inTag) return i;
  }
  return -1;
}

function buildToc(headings: Heading[]): string {
  let html = '<div id="toc" class="toc" role="navigation" aria-labelledby="mw-toc-heading"><div class="toctitle"><h2 id="mw-toc-heading">Contents</h2></div>\n';
  let depth = 0;
  for (const h of headings) {
    const d = h.number.split('.').length;
    if (d > depth) {
      html += '<ul>'.repeat(d - depth);
    } else {
      html += '</li>';
      if (d < depth) html += '</ul></li>'.repeat(depth - d);
    }
    depth = d;
    html += `<li class="toclevel-${d} tocsection-${h.index ?? 'T'}"><a href="#${escapeAttr(h.anchor)}"><span class="tocnumber">${h.number}</span> <span class="toctext">${escapeHtml(h.text)}</span></a>`;
  }
  if (depth) html += '</li>' + '</ul></li>'.repeat(depth - 1) + '</ul>';
  return html + '</div>\n';
}

/** Pre-save transform: signatures and the pipe trick, like MediaWiki's PST. */
export function preSaveTransform(text: string, userName: string, isAnon: boolean, now: Date = new Date()): string {
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t\n]+$/, '');
  // Leave signatures inside <nowiki>/<pre> alone.
  const parts = text.split(/(<nowiki>[\s\S]*?<\/nowiki>|<pre[\s\S]*?<\/pre>|<!--[\s\S]*?-->)/i);
  const sigName = isAnon ? `[[Special:Contributions/${userName}|${userName}]]` : `[[User:${userName}|${userName}]] ([[User talk:${userName}|talk]])`;
  const ts = formatTime(now.toISOString()) + ' (UTC)';
  return parts
    .map((p, i) => {
      if (i % 2 === 1) return p;
      return (
        p
          .replace(/~~~~~/g, ts)
          .replace(/~~~~/g, `${sigName} ${ts}`)
          .replace(/~~~/g, sigName)
          // Pipe trick: [[Foo (bar)|]] → [[Foo (bar)|Foo]], [[Help:Foo|]] → [[Help:Foo|Foo]]
          .replace(/\[\[([^\[\]|\n]+)\|\]\]/g, (_, target: string) => {
            let label = target.replace(/^:/, '');
            label = label.replace(/^[^:]*:/, (m) => (Title.newFromText(m + 'X')?.ns ? '' : m));
            label = label.replace(/\s*\([^()]*\)\s*$/, '').replace(/,.*$/, '');
            return `[[${target}|${label.trim()}]]`;
          })
      );
    })
    .join('');
}
