/**
 * Section editing (action=edit&section=N), like MediaWiki: section 0 is the text before the
 * first heading; section N runs from heading N up to the next heading of the same or higher level,
 * so it includes its subsections.
 */
export const HEADING_RE = /^(={1,6})(.+)\1[ \t]*$/;

interface SectionBounds {
  start: number;
  level: number;
}

/** Hide comments, <nowiki> and <pre> contents so headings inside them aren't counted. */
function mask(text: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
    .replace(/<nowiki(?:\s[^>]*)?>[\s\S]*?(?:<\/nowiki>|$)/gi, blank)
    .replace(/<pre(?:\s[^>]*)?>[\s\S]*?(?:<\/pre>|$)/gi, blank)
    .replace(/<(syntaxhighlight|source)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1>|$)/gi, blank);
}

function findHeadings(text: string): SectionBounds[] {
  const masked = mask(text.replace(/\r\n?/g, '\n'));
  const out: SectionBounds[] = [];
  let pos = 0;
  for (const line of masked.split('\n')) {
    const m = HEADING_RE.exec(line);
    if (m) out.push({ start: pos, level: m[1].length });
    pos += line.length + 1;
  }
  return out;
}

/**
 * Tag each heading line of the page's own wikitext with its section number (after the leading
 * '=' signs), so the parser can tell them apart from headings that templates produce. Those get
 * no [edit] link, and don't shift the numbering, just as in MediaWiki.
 */
export function markSectionHeadings(text: string, marker: (n: number) => string): string {
  const hs = findHeadings(text);
  for (let i = hs.length - 1; i >= 0; i--) {
    const at = hs[i].start + hs[i].level;
    text = text.slice(0, at) + marker(i + 1) + text.slice(at);
  }
  return text;
}

export function sectionCount(text: string): number {
  return findHeadings(text).length;
}

function bounds(text: string, n: number): [number, number] | null {
  const hs = findHeadings(text);
  if (n === 0) return [0, hs.length ? hs[0].start : text.length];
  const h = hs[n - 1];
  if (!h) return null;
  let end = text.length;
  for (let i = n; i < hs.length; i++) {
    if (hs[i].level <= h.level) {
      end = hs[i].start;
      break;
    }
  }
  return [h.start, end];
}

export function getSection(text: string, n: number): string | null {
  text = text.replace(/\r\n?/g, '\n');
  const b = bounds(text, n);
  return b ? text.slice(b[0], b[1]).replace(/\s+$/, '') : null;
}

export function replaceSection(text: string, n: number, replacement: string): string | null {
  text = text.replace(/\r\n?/g, '\n');
  const b = bounds(text, n);
  if (!b) return null;
  const before = text.slice(0, b[0]);
  const after = text.slice(b[1]);
  let middle = replacement.replace(/\s+$/, '');
  if (after) middle += '\n\n';
  return (before + middle + after).replace(/\n{3,}(?==)/g, '\n\n');
}

/** Heading text of section N, for the default edit summary "/* Heading *\/". */
export function sectionHeading(text: string, n: number): string | null {
  const s = getSection(text, n);
  if (!s || n === 0) return null;
  const m = HEADING_RE.exec(s.split('\n')[0]);
  return m ? m[2].trim() : null;
}
