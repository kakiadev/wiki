/**
 * HTML sanitizer for wikitext, modelled on MediaWiki's Sanitizer.php: a fixed allowlist of tags
 * and attributes, CSS checks, and tag balancing. Everything else is escaped and shown as text.
 */
import { escapeAttr, escapeHtml } from './html';
import { decodeHtmlEntities, isKnownEntity } from './title';

export const ALLOWED_TAGS = new Set([
  'abbr', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'data',
  'dd', 'del', 'dfn', 'div', 'dl', 'dt', 'em', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i',
  'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'q', 'rb', 'rp', 'rt', 'rtc', 'ruby', 's', 'samp', 'small',
  'span', 'strike', 'strong', 'sub', 'sup', 'table', 'td', 'th', 'time', 'tr', 'tt', 'u', 'ul', 'var',
  'wbr',
]);

const VOID_TAGS = new Set(['br', 'wbr', 'hr']);

const COMMON_ATTRS = ['id', 'class', 'style', 'lang', 'dir', 'title', 'role', 'aria-describedby', 'aria-flowto', 'aria-hidden', 'aria-label', 'aria-labelledby', 'aria-owns'];

const TAG_ATTRS: Record<string, string[]> = {
  table: ['border', 'cellpadding', 'cellspacing', 'align', 'width', 'bgcolor', 'frame', 'rules', 'summary'],
  tr: ['align', 'valign', 'bgcolor'],
  td: ['abbr', 'axis', 'headers', 'scope', 'rowspan', 'colspan', 'nowrap', 'width', 'height', 'bgcolor', 'align', 'valign'],
  th: ['abbr', 'axis', 'headers', 'scope', 'rowspan', 'colspan', 'nowrap', 'width', 'height', 'bgcolor', 'align', 'valign'],
  caption: ['align'],
  div: ['align'],
  p: ['align'],
  center: [],
  h1: ['align'], h2: ['align'], h3: ['align'], h4: ['align'], h5: ['align'], h6: ['align'],
  font: ['size', 'color', 'face'],
  ol: ['type', 'start', 'reversed'],
  ul: ['type'],
  li: ['type', 'value'],
  blockquote: ['cite'],
  q: ['cite'],
  del: ['cite', 'datetime'],
  ins: ['cite', 'datetime'],
  br: ['clear'],
  hr: ['width', 'size', 'noshade'],
  time: ['datetime'],
  data: ['value'],
  abbr: [],
};

const URL_ATTRS = new Set(['cite']);

/** MediaWiki's Sanitizer::checkCss (simplified): reject anything that can load or run code. */
export function checkCss(value: string): string {
  let v = decodeHtmlEntities(value);
  // Strip CSS escapes and comments before checking.
  v = v.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) => {
    const cp = parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
  v = v.replace(/\\/g, '');
  if (/\/\*|\*\//.test(v)) return '/* insecure input */';
  const lower = v.toLowerCase().normalize('NFKC');
  if (/expression|filter\s*:|accelerator\s*:|-o-link\s*:|-o-link-source\s*:|-o-replace\s*:|url\s*\(|image\s*\(|image-set\s*\(|attr\s*\(|-moz-binding|behavior|javascript|vbscript|@import|[<>]/.test(lower)) {
    return '/* insecure input */';
  }
  return v;
}

/**
 * Parse an attribute string ("class=foo style='x'") and keep only safe attributes for `tag`.
 * Returns a string starting with a space, or ''.
 */
export function sanitizeAttributes(raw: string, tag: string): string {
  if (!raw || !raw.trim()) return '';
  const allowed = new Set([...COMMON_ATTRS, ...(TAG_ATTRS[tag] ?? [])]);
  const out = new Map<string, string>();
  const re = /([^\s\/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const name = m[1].toLowerCase();
    let value = m[2] ?? m[3] ?? m[4] ?? '';
    const isData = /^data-[a-z0-9_.\-]+$/.test(name) && !/^data-(ooui|mw|parsoid)/.test(name);
    if (!allowed.has(name) && !isData) continue;
    value = decodeHtmlEntities(value).replace(/[\u0000-\u001f\u007f]/g, ' ');
    if (name === 'style') value = checkCss(value);
    if (name === 'id') value = value.replace(/\s+/g, '_');
    if (URL_ATTRS.has(name) && !/^(https?:|\/\/)/i.test(value.trim())) continue;
    if (name === 'nowrap' || name === 'reversed' || name === 'noshade') value = name;
    out.set(name, value);
  }
  let s = '';
  for (const [k, v] of out) s += ` ${k}="${escapeAttr(v)}"`;
  return s;
}

/** Escape text, keeping valid character references (&amp; &#123; &eacute;) as they are. */
export function escapeTextKeepEntities(s: string): string {
  return s
    .replace(/&(?!(?:#[0-9]+|#x[0-9a-fA-F]+|([a-zA-Z][a-zA-Z0-9]*));)/g, '&amp;')
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, name) => (isKnownEntity(name) || HTML_ENTITY_NAMES.has(name) ? m : `&amp;${name};`))
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// A broader set of named entities that browsers understand and that wiki pages commonly use.
const HTML_ENTITY_NAMES = new Set(
  (
    'aacute Aacute acirc Acirc agrave Agrave aring Aring atilde Atilde auml Auml aelig AElig ccedil Ccedil ' +
    'eacute Eacute ecirc Ecirc egrave Egrave euml Euml iacute Iacute icirc Icirc igrave Igrave iuml Iuml ' +
    'ntilde Ntilde oacute Oacute ocirc Ocirc ograve Ograve oslash Oslash otilde Otilde ouml Ouml szlig ' +
    'uacute Uacute ucirc Ucirc ugrave Ugrave uuml Uuml yacute Yacute yuml thorn THORN eth ETH ' +
    'alpha Alpha beta Beta gamma Gamma delta Delta epsilon Epsilon zeta eta theta Theta iota kappa lambda ' +
    'Lambda mu nu xi Xi omicron pi Pi rho sigma Sigma tau upsilon Upsilon phi Phi chi psi Psi omega Omega ' +
    'larr rarr uarr darr harr lArr rArr hArr le ge ne asymp equiv minus plusmn divide frac12 frac14 frac34 ' +
    'sup1 sup2 sup3 infin sum prod radic int part nabla isin notin cap cup and or not empty forall exist ' +
    'lsquo rsquo ldquo rdquo sbquo bdquo dagger Dagger bull prime Prime permil cent pound yen sect para ' +
    'iexcl iquest shy macr acute cedil ordf ordm micro ensp emsp thinsp zwnj zwj lrm rlm loz spades clubs ' +
    'hearts diams'
  ).split(' '),
);

/**
 * Escape everything except allowed HTML tags, sanitizing their attributes and balancing them.
 * `markTag` lets the caller replace emitted tags with placeholders so later wikitext passes can't
 * touch their attributes.
 */
export function sanitizeHtml(text: string, markTag: (html: string) => string = (h) => h): string {
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  const stack: string[] = [];
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out += escapeTextKeepEntities(text.slice(last, m.index));
    last = re.lastIndex;
    const [whole, slash, rawName, attrs, selfClose] = m;
    const name = rawName.toLowerCase();
    if (!ALLOWED_TAGS.has(name)) {
      out += escapeHtml(whole);
      continue;
    }
    if (VOID_TAGS.has(name)) {
      // <br>, <br/>, </br> all mean a line break.
      out += markTag(`<${name}${slash ? '' : sanitizeAttributes(attrs, name)}>`);
      continue;
    }
    if (slash) {
      const idx = stack.lastIndexOf(name);
      if (idx === -1) continue; // stray close tag: drop it
      while (stack.length > idx) out += markTag(`</${stack.pop()}>`);
      continue;
    }
    if (selfClose) {
      // <span/> is not valid HTML for non-void elements; emit an empty element.
      out += markTag(`<${name}${sanitizeAttributes(attrs, name)}></${name}>`);
      continue;
    }
    stack.push(name);
    out += markTag(`<${name}${sanitizeAttributes(attrs, name)}>`);
  }
  out += escapeTextKeepEntities(text.slice(last));
  while (stack.length) out += markTag(`</${stack.pop()}>`);
  return out;
}
