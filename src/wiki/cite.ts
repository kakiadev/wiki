/**
 * References, like MediaWiki's Cite extension: <ref>, <ref name="x" />, group="…", list-defined
 * references and <references />. Runs after the preprocessor, so templates (and {{#tag:ref|…}})
 * can produce refs and {{reflist}}-style templates can place the list.
 *
 * A ref becomes a "[1]" superscript; its content is parsed as inline wikitext and shown in the
 * list printed by the next <references /> of the same group.
 */
import { escapeAttr, escapeHtml } from './html';
import { anchorEncode, decodeHtmlEntities } from './title';

interface RefEntry {
  number: number;
  name: string | null;
  /** Parsed content (HTML with parser markers), or null while only `<ref name=x/>` was seen. */
  content: string | null;
  /** Raw content, to detect a name defined twice with different text. */
  raw: string | null;
  /** Anchor ids of the superscripts pointing here. */
  backlinks: string[];
  noteId: string;
}

interface Group {
  refs: RefEntry[];
  byName: Map<string, RefEntry>;
}

export interface CiteHost {
  /** Turn finished HTML into a marker: 'M' inline, 'B' block. */
  mark(html: string, kind: 'M' | 'B'): string;
  /** Parse ref content as inline wikitext (links, formatting, external links). */
  inline(wikitext: string): string;
}

const REF_RE = /<references(\s[^>]*?)?\s*(?:\/>|>([\s\S]*?)<\/references\s*>)|<ref(\s[^>]*?)?\s*(?:\/>|>([\s\S]*?)<\/ref\s*>)/gi;

/** The value of attribute `name` in a tag's attribute string. */
function attr(attrs: string | undefined, name: string): string | null {
  if (!attrs) return null;
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'/>]+))`, 'i').exec(attrs);
  if (!m) return null;
  const v = decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
  return v || null;
}

function error(message: string): string {
  return `<span class="error mw-ext-cite-error">Cite error: ${message}</span>`;
}

/** Labels for repeated uses of a named ref: a, b, … z, aa, ab, … */
function backlinkLabel(i: number): string {
  let s = '';
  for (let n = i; n >= 0; n = Math.floor(n / 26) - 1) s = String.fromCharCode(97 + (n % 26)) + s;
  return s;
}

export function doCite(text: string, host: CiteHost): string {
  const groups = new Map<string, Group>();
  const group = (g: string) => {
    let entry = groups.get(g);
    if (!entry) groups.set(g, (entry = { refs: [], byName: new Map() }));
    return entry;
  };
  let sawReferences = false;
  const idPrefix = (g: string) => (g ? `${anchorEncode(g)}-` : '');

  /** Record one <ref>; returns the superscript HTML (marked) or an error. */
  const addRef = (attrs: string | undefined, inner: string | undefined): string => {
    const name = attr(attrs, 'name');
    const g = attr(attrs, 'group') ?? '';
    const content = inner !== undefined && inner.trim() !== '' ? inner.trim() : null;
    if (name !== null && /^\d+$/.test(name)) return host.mark(error('Invalid <code>&lt;ref&gt;</code> tag; name cannot be a simple integer. Use a descriptive title.'), 'M');
    if (name === null && content === null) {
      return host.mark(error('Invalid <code>&lt;ref&gt;</code> tag; refs with no content must have a name.'), 'M');
    }
    const grp = group(g);
    let entry = name !== null ? grp.byName.get(name) : undefined;
    let problem = '';
    if (entry) {
      if (content !== null) {
        if (entry.raw === null) {
          entry.raw = content;
          entry.content = host.inline(content);
        } else if (entry.raw !== content) {
          problem = error(`Invalid <code>&lt;ref&gt;</code> tag; name "${escapeHtml(name!)}" defined multiple times with different content.`);
        }
      }
    } else {
      const number = grp.refs.length + 1;
      entry = {
        number,
        name,
        content: content !== null ? host.inline(content) : null,
        raw: content,
        backlinks: [],
        noteId: `cite_note-${idPrefix(g)}${name !== null ? `${anchorEncode(name)}-${number}` : number}`,
      };
      grp.refs.push(entry);
      if (name !== null) grp.byName.set(name, entry);
    }
    const refId =
      entry.name !== null
        ? `cite_ref-${idPrefix(g)}${anchorEncode(entry.name)}_${entry.number}-${entry.backlinks.length}`
        : `cite_ref-${idPrefix(g)}${entry.number}`;
    entry.backlinks.push(refId);
    const label = g ? `${escapeHtml(g)} ${entry.number}` : String(entry.number);
    return host.mark(
      `<sup id="${escapeAttr(refId)}" class="reference"><a href="#${escapeAttr(entry.noteId)}"><span class="cite-bracket">[</span>${label}<span class="cite-bracket">]</span></a></sup>${problem}`,
      'M',
    );
  };

  /** The list for one group; refs printed here are cleared so later refs start a new list. */
  const renderList = (g: string, responsive: boolean): string => {
    const grp = groups.get(g);
    groups.delete(g);
    if (!grp || !grp.refs.length) return '';
    const items = grp.refs.map((r) => {
      let back: string;
      if (r.backlinks.length === 0) back = '';
      else if (r.backlinks.length === 1) back = `<span class="mw-cite-backlink"><a href="#${escapeAttr(r.backlinks[0])}" aria-label="Jump up">↑</a></span> `;
      else {
        back =
          '<span class="mw-cite-backlink">↑ ' +
          r.backlinks.map((id, i) => `<sup><a href="#${escapeAttr(id)}">${backlinkLabel(i)}</a></sup>`).join(' ') +
          '</span> ';
      }
      const content =
        r.content ??
        error(`The named reference <code>${escapeHtml(r.name ?? '')}</code> was invoked but never defined.`);
      const unused = r.backlinks.length === 0 ? ' ' + error(`A list-defined reference named "${escapeHtml(r.name ?? '')}" is not used in the content.`) : '';
      return `<li id="${escapeAttr(r.noteId)}">${back}<span class="reference-text">${content}</span>${unused}</li>`;
    });
    const columns = responsive && grp.refs.length > 10 ? ' mw-references-columns' : '';
    return `<div class="mw-references-wrap${columns}"><ol class="references"${g ? ` data-mw-group="${escapeAttr(g)}"` : ''}>${items.join('')}</ol></div>`;
  };

  const out = text.replace(REF_RE, (_, refsAttrs: string | undefined, refsInner: string | undefined, refAttrs: string | undefined, refInner: string | undefined) => {
    if (refAttrs !== undefined || refInner !== undefined || !/^<references/i.test(_)) {
      return addRef(refAttrs, refInner);
    }
    sawReferences = true;
    const g = attr(refsAttrs, 'group') ?? '';
    // List-defined references: <references><ref name="x">…</ref></references>.
    const errors: string[] = [];
    if (refsInner) {
      for (const m of refsInner.matchAll(/<ref(\s[^>]*?)?\s*(?:\/>|>([\s\S]*?)<\/ref\s*>)/gi)) {
        const name = attr(m[1], 'name');
        const content = m[2]?.trim();
        if (!name || !content) {
          errors.push(error('A <code>&lt;ref&gt;</code> tag inside <code>&lt;references&gt;</code> needs a name and content.'));
          continue;
        }
        const grp = group(attr(m[1], 'group') ?? g);
        const entry = grp.byName.get(name);
        if (entry) {
          if (entry.raw === null) {
            entry.raw = content;
            entry.content = host.inline(content);
          }
        } else {
          const number = grp.refs.length + 1;
          const created: RefEntry = {
            number, name, content: host.inline(content), raw: content, backlinks: [], noteId: `cite_note-${idPrefix(g)}${anchorEncode(name)}-${number}`,
          };
          grp.refs.push(created);
          grp.byName.set(name, created);
        }
      }
    }
    const responsive = attr(refsAttrs, 'responsive') !== '0';
    return host.mark(renderList(g, responsive) + errors.join(''), 'B');
  });

  // Refs that no <references /> printed.
  let tail = '';
  for (const [g, grp] of groups) {
    if (!grp.refs.length) continue;
    tail += g
      ? error(`<code>&lt;ref&gt;</code> tags exist for a group named "${escapeHtml(g)}", but no corresponding <code>&lt;references group="${escapeHtml(g)}"/&gt;</code> tag was found.`)
      : error(
          sawReferences
            ? '<code>&lt;ref&gt;</code> tags exist after the last <code>&lt;references /&gt;</code> tag; add another one below them.'
            : 'There are <code>&lt;ref&gt;</code> tags on this page, but the references will not show without a <code>{{reflist}}</code> template or a <code>&lt;references /&gt;</code> tag.',
        );
  }
  return tail ? out + '\n\n' + host.mark(`<p>${tail}</p>`, 'B') : out;
}
