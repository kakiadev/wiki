/**
 * The preprocessor: expands templates ({{Foo|a|b=c}}), template parameters ({{{1|default}}}),
 * magic variables ({{PAGENAME}}) and parser functions ({{#if:…}}) before the main parser runs.
 *
 * It follows MediaWiki's design:
 *  - Preprocessor_Hash: the text is first turned into a tree by brace matching, so nesting,
 *    pipes inside [[links]], <nowiki> and comments are handled the way MediaWiki handles them.
 *  - PPFrame: each template call gets a frame; its arguments are expanded lazily, in the
 *    caller's frame, only when the template uses them.
 *  - <noinclude>, <includeonly> and <onlyinclude> behave as in MediaWiki.
 *  - {{subst:…}} is expanded by the pre-save transform (one level, like MediaWiki).
 */
import { config } from './config';
import { stripTags } from './html';
import { anchorEncode, decodeHtmlEntities, NAMESPACE_NAMES, namespaceFromName, NS, Title, wfUrlencode } from './title';

// ---- the tree -------------------------------------------------------------------------------

export type PNode = string | TplNode | ArgNode | RawNode | EqNode | ExtNode;
interface Part {
  nodes: PNode[];
  /** Index in `nodes` of the '=' that splits a named argument, or -1. */
  eq: number;
}
interface TplNode {
  t: 'tpl';
  parts: Part[];
  /** Did the call start at the beginning of a line? */
  lineStart: boolean;
}
interface ArgNode {
  t: 'arg';
  parts: Part[];
}
/** Text that is never expanded: comments, <nowiki>, <pre>, … */
interface RawNode {
  t: 'raw';
  text: string;
  /** Comments: dropped when expanding, kept when substituting. */
  comment?: boolean;
}
interface EqNode {
  t: 'eq';
}
/**
 * <ref>…</ref>: like MediaWiki's extension-tag nodes, opaque while splitting template arguments
 * (a "|" inside a ref doesn't start a new argument), but expanded with the frame, as Cite's
 * recursiveTagParse does.
 */
interface ExtNode {
  t: 'ext';
  open: string;
  close: string;
  inner: PNode[];
}
const EQ: EqNode = { t: 'eq' };

/**
 * How the text is read:
 *  - view: the page itself (drop <includeonly> blocks and the <noinclude>/<onlyinclude> tags)
 *  - include: a template being transcluded (drop <noinclude> blocks; honour <onlyinclude>)
 *  - pst: the pre-save transform; everything is kept so the source can be rebuilt exactly
 */
export type TreeMode = 'view' | 'include' | 'pst';

const RAW_TAGS = new Set(['nowiki', 'pre', 'syntaxhighlight', 'source']);
const INCLUSION_TAGS = new Set(['includeonly', 'noinclude', 'onlyinclude']);
const EXT_TAGS = new Set(['ref', 'references']);
const TAG_RE = /<(\/?)([a-zA-Z]+)(\s[^<>]*?)?(\/?)>/y;
const PLAIN_RE = /[^{}\[\]|=<]+/y;

const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

interface Piece {
  open: '{' | '[';
  count: number;
  parts: Part[];
  lineStart: boolean;
}

function newPart(): Part {
  return { nodes: [], eq: -1 };
}

function appendTo(part: Part, node: PNode): void {
  const last = part.nodes.length - 1;
  if (typeof node === 'string') {
    if (!node) return;
    if (last >= 0 && typeof part.nodes[last] === 'string') {
      part.nodes[last] += node;
      return;
    }
  }
  part.nodes.push(node);
}

/** Turn an unclosed (or [[link]]) piece back into plain nodes. */
function flatten(open: string, close: string, parts: Part[]): PNode[] {
  const out: Part = newPart();
  appendTo(out, open);
  parts.forEach((p, i) => {
    if (i) appendTo(out, '|');
    for (const n of p.nodes) appendTo(out, n === EQ ? '=' : n);
  });
  appendTo(out, close);
  return out.nodes;
}

export function buildTree(text: string, mode: TreeMode): PNode[] {
  if (mode === 'include' && /<onlyinclude>/i.test(text)) {
    // Only the <onlyinclude> parts are transcluded.
    const pieces: string[] = [];
    const re = /<onlyinclude>([\s\S]*?)(?:<\/onlyinclude>|$)/gi;
    for (let m; (m = re.exec(text));) pieces.push(m[1]);
    text = pieces.join('');
  }

  const root = newPart();
  const stack: Piece[] = [];
  const cur = (): Part => (stack.length ? stack[stack.length - 1].parts[stack[stack.length - 1].parts.length - 1] : root);
  const push = (node: PNode) => appendTo(cur(), node);
  const len = text.length;
  /** '=' signs before this offset are part of a heading line, not argument names. */
  let headingUntil = -1;

  let i = 0;
  while (i < len) {
    const c = text[i];

    if (c === '<') {
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4);
        const stop = end === -1 ? len : end + 3;
        push({ t: 'raw', text: text.slice(i, stop), comment: true });
        i = stop;
        continue;
      }
      TAG_RE.lastIndex = i;
      const m = TAG_RE.exec(text);
      const name = m?.[2].toLowerCase();
      if (m && name && RAW_TAGS.has(name) && !m[1]) {
        if (m[4]) {
          push({ t: 'raw', text: m[0] });
          i += m[0].length;
          continue;
        }
        const closeRe = new RegExp(`</${name}\\s*>`, 'gi');
        closeRe.lastIndex = i + m[0].length;
        const cm = closeRe.exec(text);
        const stop = cm ? cm.index + cm[0].length : len;
        push({ t: 'raw', text: text.slice(i, stop) });
        i = stop;
        continue;
      }
      if (m && name && EXT_TAGS.has(name) && !m[1] && !m[4]) {
        const closeRe = new RegExp(`</${name}\\s*>`, 'gi');
        closeRe.lastIndex = i + m[0].length;
        const cm = closeRe.exec(text);
        if (cm) {
          // MediaWiki doesn't substitute inside extension tags either.
          if (mode === 'pst') push({ t: 'raw', text: text.slice(i, cm.index + cm[0].length) });
          else push({ t: 'ext', open: m[0], close: cm[0], inner: buildTree(text.slice(i + m[0].length, cm.index), mode) });
          i = cm.index + cm[0].length;
          continue;
        }
      }
      if (m && name && INCLUSION_TAGS.has(name)) {
        const closing = !!m[1];
        // The block whose contents are skipped entirely in this mode.
        const skipped = mode === 'view' ? 'includeonly' : mode === 'include' ? 'noinclude' : mode === 'pst' ? 'includeonly' : '';
        if (name === skipped && !closing && !m[4]) {
          const closeRe = new RegExp(`</${name}\\s*>`, 'gi');
          closeRe.lastIndex = i + m[0].length;
          const cm = closeRe.exec(text);
          const stop = cm ? cm.index + cm[0].length : len;
          // The pre-save transform keeps <includeonly> blocks untouched (no subst inside them).
          if (mode === 'pst') push({ t: 'raw', text: text.slice(i, stop) });
          i = stop;
          continue;
        }
        if (mode === 'pst') push({ t: 'raw', text: m[0] });
        i += m[0].length;
        continue;
      }
      push('<');
      i++;
      continue;
    }

    if (c === '{' || c === '[') {
      let run = 1;
      while (text[i + run] === c) run++;
      if (run >= 2) {
        stack.push({ open: c, count: run, parts: [newPart()], lineStart: i === 0 || text[i - 1] === '\n' });
      } else {
        push(c);
      }
      i += run;
      continue;
    }

    if ((c === '}' || c === ']') && stack.length) {
      const top = stack[stack.length - 1];
      if (top.open !== (c === '}' ? '{' : '[')) {
        push(c);
        i++;
        continue;
      }
      // Only up to three closing braces (two brackets) can match at once.
      const max = Math.min(top.count, c === '}' ? 3 : 2);
      let run = 1;
      while (run < max && text[i + run] === c) run++;
      const matching = c === '}' ? (run >= 3 ? 3 : run >= 2 ? 2 : 0) : run >= 2 ? 2 : 0;
      if (!matching) {
        push(c.repeat(run));
        i += run;
        continue;
      }
      stack.pop();
      let element: PNode[];
      if (c === ']') {
        element = flatten('[[', ']]', top.parts);
      } else if (matching === 3) {
        element = [{ t: 'arg', parts: top.parts }];
      } else {
        const remainingOpen = top.count - matching;
        element = [{ t: 'tpl', parts: top.parts, lineStart: top.lineStart && remainingOpen === 0 }];
      }
      const remaining = top.count - matching;
      if (remaining >= 2) {
        const piece: Piece = { open: top.open, count: remaining, parts: [newPart()], lineStart: top.lineStart };
        stack.push(piece);
      } else if (remaining === 1) {
        push(top.open);
      }
      for (const n of element) push(n);
      i += matching;
      continue;
    }

    if (c === '|' && stack.length) {
      stack[stack.length - 1].parts.push(newPart());
      i++;
      continue;
    }

    if (c === '=') {
      if (i === 0 || text[i - 1] === '\n') {
        // A heading line: its '=' signs never split template arguments.
        const nl = text.indexOf('\n', i);
        const lineEnd = nl === -1 ? len : nl;
        if (/=[ \t]*$/.test(text.slice(i + 1, lineEnd))) headingUntil = lineEnd;
      }
      const top = stack[stack.length - 1];
      if (top && top.open === '{' && top.parts.length > 1 && i >= headingUntil) {
        const part = top.parts[top.parts.length - 1];
        if (part.eq === -1) {
          part.nodes.push(EQ);
          part.eq = part.nodes.length - 1;
          i++;
          continue;
        }
      }
      push('=');
      i++;
      continue;
    }

    PLAIN_RE.lastIndex = i;
    const pm = PLAIN_RE.exec(text);
    if (pm) {
      push(pm[0]);
      i += pm[0].length;
    } else {
      push(c);
      i++;
    }
  }

  // Unclosed braces are plain text.
  while (stack.length) {
    const p = stack.pop()!;
    for (const n of flatten(p.open.repeat(p.count), '', p.parts)) push(n);
  }
  return root.nodes;
}

/** Rebuild the source text of a tree (used by the pre-save transform). */
export function serialize(nodes: PNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (typeof n === 'string') out += n;
    else if (n.t === 'eq') out += '=';
    else if (n.t === 'raw') out += n.text;
    else if (n.t === 'ext') out += n.open + serialize(n.inner) + n.close;
    else {
      const b = n.t === 'tpl' ? ['{{', '}}'] : ['{{{', '}}}'];
      out += b[0] + n.parts.map((p) => serialize(p.nodes)).join('|') + b[1];
    }
  }
  return out;
}

// ---- expansion ------------------------------------------------------------------------------

export interface TemplateSource {
  /** The page the text came from (after following a redirect). */
  title: Title;
  text: string;
}

export interface PreprocessOptions {
  /** The page being rendered. */
  title: Title;
  now: Date;
  /** Load the current wikitext of pages, keyed by Title.key (null: no such page). */
  fetchTemplates?: (titles: Title[]) => Promise<Map<string, TemplateSource | null>>;
  /** For {{#ifexist:}}: return the keys of the titles that exist. */
  linkExists?: (titles: Title[]) => Promise<Set<string>>;
  /** Origin for {{fullurl:}} and {{SERVER}}, e.g. "https://wiki.example". */
  server?: string;
}

export interface PreprocessResult {
  text: string;
  /** Page properties set by magic words: defaultsort, displaytitle. */
  properties: Record<string, string>;
  /** Pages whose existence was checked ({{#ifexist:}}); they count as links, as in MediaWiki. */
  existenceLinks: Title[];
  /** The output depends on the current time (CURRENT*, #time): cache it only briefly. */
  volatile: boolean;
  /** Pages transcluded (including missing ones). */
  templates: Title[];
  /** Warnings about limits that were hit. */
  warnings: string[];
}

/** MediaWiki's $wgMaxTemplateDepth is 100; most wikis never get near 40. */
export const MAX_DEPTH = 40;
/** Post-expand include size limit, like $wgMaxArticleSize for transclusions (2 MB). */
export const MAX_INCLUDE_SIZE = 2 * 1024 * 1024;
/** Nesting of expansions (templates, arguments, parser functions), like $wgMaxPPExpandDepth. */
export const MAX_EXPAND_DEPTH = 200;
/** Template calls and parser functions per page. */
export const MAX_EXPANSIONS = 20000;
/** Distinct pages that can be transcluded per page. */
export const MAX_TEMPLATES = 500;
/** {{#ifexist:}} calls per page (MediaWiki's expensive parser function limit). */
export const MAX_EXPENSIVE = 100;

type Mode = 'full' | 'subst';

interface ArgValue {
  nodes: PNode[];
  frame: Frame;
  trim: boolean;
  cache: Partial<Record<Mode, string>>;
}

interface Frame {
  /** The template this frame expands, or null for the page itself. */
  title: Title | null;
  args: Map<string, ArgValue>;
  depth: number;
  parent: Frame | null;
}

/** Arguments of a parser function, expanded on demand. */
interface FnArg {
  /** The whole argument, "a=b" included, untrimmed. */
  full(): Promise<string>;
  /** "name = value" split, trimmed; name is null for an unnamed argument. */
  split(): Promise<{ name: string | null; value: string }>;
}

class ExpansionError extends Error {}
/** Substitution can't finish; the pre-save transform then leaves the text as it was. */
class SubstAbort extends Error {}

const SUBST_RE = /^\s*(safesubst|subst)\s*:/i;

export class Preprocessor {
  private cache = new Map<string, TemplateSource | null>();
  private trees = new Map<string, PNode[]>();
  private used = new Map<string, Title>();
  private prefetched = new WeakSet<PNode[]>();
  private expensive = 0;
  private expansions = 0;
  private includeSize = 0;
  private expandDepth = 0;
  readonly warnings = new Set<string>();
  readonly properties: Record<string, string> = {};
  readonly existenceLinks = new Map<string, Title>();
  volatile = false;

  constructor(readonly opts: PreprocessOptions) {}

  /** Expand a page's wikitext for viewing. */
  async expandPage(text: string): Promise<PreprocessResult> {
    const tree = buildTree(text, 'view');
    const frame: Frame = { title: null, args: new Map(), depth: 0, parent: null };
    await this.prefetch(tree);
    const out = await this.expand(tree, frame, 'full');
    return {
      text: out,
      properties: this.properties,
      existenceLinks: [...this.existenceLinks.values()],
      volatile: this.volatile,
      templates: [...this.used.values()],
      warnings: [...this.warnings],
    };
  }

  /** Expand only {{subst:…}} calls, leaving the rest of the source as it was. */
  async substitute(text: string): Promise<string> {
    const tree = buildTree(text, 'pst');
    const frame: Frame = { title: null, args: new Map(), depth: 0, parent: null };
    await this.prefetch(tree);
    try {
      return await this.expand(tree, frame, 'subst');
    } catch (e) {
      if (e instanceof SubstAbort) return text;
      throw e;
    }
  }

  // -- templates ------------------------------------------------------------------------------

  private async getTemplate(t: Title): Promise<TemplateSource | null> {
    if (!this.cache.has(t.key)) await this.fetch([t]);
    return this.cache.get(t.key) ?? null;
  }

  private async fetch(titles: Title[]): Promise<void> {
    const wanted = titles.filter((t) => !this.cache.has(t.key));
    if (!wanted.length) return;
    const room = MAX_TEMPLATES - this.cache.size;
    const batch = wanted.slice(0, Math.max(0, room));
    for (const t of wanted.slice(batch.length)) this.cache.set(t.key, null);
    if (batch.length < wanted.length) this.warnings.add('This page transcludes too many pages; some were left out.');
    if (!batch.length) return;
    const found = this.opts.fetchTemplates ? await this.opts.fetchTemplates(batch) : new Map<string, TemplateSource | null>();
    for (const t of batch) {
      const src = found.get(t.key) ?? null;
      this.cache.set(t.key, src ? { title: src.title, text: src.text.replace(/\u007f/g, '').replace(/\r\n?/g, '\n') } : null);
    }
  }

  /** Load every template the tree obviously uses in one batch, instead of one query each. */
  private async prefetch(tree: PNode[]): Promise<void> {
    if (!this.opts.fetchTemplates || this.prefetched.has(tree)) return;
    this.prefetched.add(tree);
    const titles: Title[] = [];
    // An explicit stack: trees can be nested far deeper than the call stack allows.
    const todo: PNode[][] = [tree];
    while (todo.length && titles.length < MAX_TEMPLATES) {
      for (const n of todo.pop()!) {
        if (typeof n === 'string' || n.t === 'raw' || n.t === 'eq') continue;
        if (n.t === 'ext') {
          todo.push(n.inner);
          continue;
        }
        if (n.t === 'tpl') {
          const name = n.parts[0].nodes;
          if (name.length === 1 && typeof name[0] === 'string') {
            const t = this.templateTitle(name[0].trim().replace(SUBST_RE, ''));
            if (t && !this.cache.has(t.key)) titles.push(t);
          }
        }
        for (const p of n.parts) todo.push(p.nodes);
      }
    }
    if (titles.length) await this.fetch(dedupe(titles));
  }

  /** The page a {{name}} call transcludes, or null if `name` is a variable or function. */
  private templateTitle(name: string): Title | null {
    if (!name || name.startsWith('#') || own(VARIABLES, name)) return null;
    // A leading colon means the main namespace: {{:Main Page}}.
    if (name.startsWith(':')) {
      const t = Title.newFromText(name.slice(1), NS.MAIN);
      return t && t.canExist ? t : null;
    }
    const colon = name.indexOf(':');
    if (colon > 0) {
      const prefix = name.slice(0, colon).trim();
      if (own(FUNCTIONS, prefix.toLowerCase()) || own(TITLE_VARIABLES, prefix) || NO_OUTPUT.has(prefix)) return null;
      if (/^(msgnw|msg|raw)$/i.test(prefix)) return this.templateTitle(name.slice(colon + 1).trim());
    }
    const t = Title.newFromText(name, NS.TEMPLATE);
    return t && t.canExist ? t : null;
  }

  private tree(src: TemplateSource): PNode[] {
    const key = src.title.key;
    let tree = this.trees.get(key);
    if (!tree) {
      tree = buildTree(src.text, 'include');
      this.trees.set(key, tree);
    }
    return tree;
  }

  // -- expansion ------------------------------------------------------------------------------

  async expand(nodes: PNode[], frame: Frame, mode: Mode): Promise<string> {
    if (this.expandDepth >= MAX_EXPAND_DEPTH) {
      if (mode === 'subst') throw new SubstAbort();
      this.warnings.add(`Expansion depth limit exceeded (${MAX_EXPAND_DEPTH}).`);
      return '<span class="error">Expansion depth limit exceeded</span>';
    }
    this.expandDepth++;
    try {
      let out = '';
      for (const n of nodes) {
        if (typeof n === 'string') out += n;
        else if (n.t === 'eq') out += '=';
        else if (n.t === 'raw') out += n.comment && mode === 'full' ? '' : n.text;
        else if (n.t === 'ext') out += n.open + (await this.expand(n.inner, frame, mode)) + n.close;
        else if (n.t === 'arg') out += await this.expandArg(n, frame, mode);
        else out += await this.expandTemplate(n, frame, mode);
      }
      return out;
    } finally {
      this.expandDepth--;
    }
  }

  private async expandParts(parts: Part[], frame: Frame, mode: Mode): Promise<string[]> {
    const out: string[] = [];
    for (const p of parts) out.push(await this.expand(p.nodes, frame, mode));
    return out;
  }

  private async expandArg(node: ArgNode, frame: Frame, mode: Mode): Promise<string> {
    // On the page itself (or when substituting into the page), parameters stay as they are.
    if (mode === 'subst' && !frame.title) {
      return `{{{${(await this.expandParts(node.parts, frame, mode)).join('|')}}}}`;
    }
    const name = (await this.expand(node.parts[0].nodes, frame, mode)).trim();
    const arg = frame.args.get(name);
    if (arg) {
      let value = arg.cache[mode];
      if (value === undefined) {
        value = await this.expand(arg.nodes, arg.frame, mode);
        if (arg.trim) value = value.trim();
        arg.cache[mode] = value;
      }
      return value;
    }
    if (node.parts.length > 1) return this.expand(node.parts[1].nodes, frame, mode);
    return `{{{${name}}}}`;
  }

  private async expandTemplate(node: TplNode, frame: Frame, mode: Mode): Promise<string> {
    if (++this.expansions > MAX_EXPANSIONS) {
      if (mode === 'subst') throw new SubstAbort();
      this.warnings.add('Expansion limit exceeded: this page uses too many templates or parser functions.');
      return '';
    }
    let name = (await this.expand(node.parts[0].nodes, frame, mode)).trim();

    const subst = SUBST_RE.exec(name);
    if (subst) {
      const isSafe = subst[1].toLowerCase() === 'safesubst';
      // {{subst:…}} is only expanded when saving; on view it shows as written, like MediaWiki.
      if (mode === 'full' && !isSafe) return this.literal(node, frame, mode);
      name = name.slice(subst[0].length).trim();
    } else if (mode === 'subst') {
      // Not substituted: keep the call, with any substitutions inside it done.
      return `{{${(await this.expandParts(node.parts, frame, mode)).join('|')}}}`;
    }

    if (frame.depth >= MAX_DEPTH) {
      return `<span class="error">Template recursion depth limit exceeded (${MAX_DEPTH})</span>`;
    }

    // Variables: {{PAGENAME}}, {{CURRENTYEAR}}, …
    if (node.parts.length === 1 && own(VARIABLES, name)) {
      if (/^(CURRENT|LOCAL)/.test(name)) this.volatile = true;
      return VARIABLES[name](this);
    }

    const colon = name.indexOf(':');
    if (colon > 0) {
      const prefix = name.slice(0, colon).trim();
      const first = name.slice(colon + 1).trim();
      const args = node.parts.slice(1).map((p) => this.fnArg(p, frame, mode));
      if (NO_OUTPUT.has(prefix)) {
        if (mode === 'full') this.properties[prefix === 'DISPLAYTITLE' ? 'displaytitle' : 'defaultsort'] = first;
        return '';
      }
      if (own(TITLE_VARIABLES, prefix)) {
        const t = Title.newFromText(first);
        return t ? escapeWikiText(TITLE_VARIABLES[prefix](t)) : '';
      }
      if (own(FUNCTIONS, prefix.toLowerCase())) {
        if (/^#time/i.test(prefix)) this.volatile = true;
        try {
          return await FUNCTIONS[prefix.toLowerCase()](this, first, args, frame, mode);
        } catch (e) {
          if (e instanceof ExpansionError) return `<strong class="error">${e.message}</strong>`;
          throw e;
        }
      }
      if (/^msgnw$/i.test(prefix)) {
        const t = this.templateTitle(first);
        const src = t ? await this.getTemplate(t) : null;
        if (t) this.used.set(t.key, t);
        return src ? escapeWikiText(src.text) : t ? `[[:${t.prefixedText}]]` : '';
      }
      if (/^(msg|raw)$/i.test(prefix)) name = first;
    }
    if (name.startsWith('#') || !name) return this.literal(node, frame, mode);

    const title = this.templateTitle(name);
    if (!title) return this.literal(node, frame, mode);
    this.used.set(title.key, title);
    const src = await this.getTemplate(title);
    if (!src) return `[[:${title.prefixedText}]]`;
    if (!src.title.equals(title)) this.used.set(src.title.key, src.title);

    // Loop check on the chain of calling frames (MediaWiki's PPFrame::loopCheck). Arguments are
    // expanded in the caller's frame, so {{Foo|{{Foo}}}} is not a loop.
    let loop = false;
    for (let f: Frame | null = frame; f; f = f.parent) if (f.title?.equals(src.title)) loop = true;
    if (loop) {
      return `<span class="error">Template loop detected: [[:${src.title.prefixedText}]]</span>`;
    }

    // Arguments: positional ones are numbered from 1 and keep their whitespace; named ones are trimmed.
    const args = new Map<string, ArgValue>();
    let position = 0;
    for (const part of node.parts.slice(1)) {
      if (part.eq >= 0) {
        const argName = (await this.expand(part.nodes.slice(0, part.eq), frame, mode)).trim();
        args.set(argName, { nodes: part.nodes.slice(part.eq + 1), frame, trim: true, cache: {} });
      } else {
        args.set(String(++position), { nodes: part.nodes, frame, trim: false, cache: {} });
      }
    }
    const child: Frame = { title: src.title, args, depth: frame.depth + 1, parent: frame };
    const tree = this.tree(src);
    await this.prefetch(tree);

    let out = await this.expand(tree, child, mode);

    if (mode === 'full') {
      this.includeSize += out.length;
      if (this.includeSize > MAX_INCLUDE_SIZE) {
        this.warnings.add('Post-expand include size too large: some templates were not included.');
        return `[[:${title.prefixedText}]]`;
      }
    }
    // Block syntax at the start of a template needs to start a line (MediaWiki T2529).
    if (!node.lineStart && /^(?:\{\||[:;#*])/.test(out)) out = '\n' + out;
    return out;
  }

  /** Show a call we can't expand as it was written (with its contents expanded). */
  private async literal(node: TplNode, frame: Frame, mode: Mode): Promise<string> {
    const parts: string[] = [];
    for (const p of node.parts) parts.push(await this.expand(p.nodes, frame, mode));
    return `{{${parts.join('|')}}}`;
  }

  private fnArg(part: Part, frame: Frame, mode: Mode): FnArg {
    let full: Promise<string> | undefined;
    return {
      full: () => (full ??= this.expand(part.nodes, frame, mode)),
      split: async () => {
        if (part.eq < 0) return { name: null, value: (await (full ??= this.expand(part.nodes, frame, mode))).trim() };
        const name = (await this.expand(part.nodes.slice(0, part.eq), frame, mode)).trim();
        const value = (await this.expand(part.nodes.slice(part.eq + 1), frame, mode)).trim();
        return { name, value };
      },
    };
  }

  async pageExists(t: Title): Promise<boolean> {
    if (!t.canExist) return false;
    this.existenceLinks.set(t.key, t);
    if (this.cache.has(t.key)) return this.cache.get(t.key) !== null;
    if (++this.expensive > MAX_EXPENSIVE) {
      this.warnings.add(`This page has too many expensive parser function calls (more than ${MAX_EXPENSIVE}).`);
      return false;
    }
    if (!this.opts.linkExists) return false;
    return (await this.opts.linkExists([t])).has(t.key);
  }
}

function dedupe(titles: Title[]): Title[] {
  const seen = new Map<string, Title>();
  for (const t of titles) if (!seen.has(t.key)) seen.set(t.key, t);
  return [...seen.values()];
}

// ---- variables ------------------------------------------------------------------------------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** Variables that take a title: {{PAGENAME}} or {{PAGENAME:Other page}}. */
const TITLE_VARIABLES: Record<string, (t: Title) => string> = {
  PAGENAME: (t) => t.text,
  PAGENAMEE: (t) => wfUrlencode(t.dbKey),
  FULLPAGENAME: (t) => t.prefixedText,
  FULLPAGENAMEE: (t) => wfUrlencode(t.prefixedDbKey),
  BASEPAGENAME: (t) => t.baseText,
  BASEPAGENAMEE: (t) => wfUrlencode(t.baseText.replace(/ /g, '_')),
  ROOTPAGENAME: (t) => t.text.split('/')[0],
  ROOTPAGENAMEE: (t) => wfUrlencode(t.dbKey.split('/')[0]),
  SUBPAGENAME: (t) => t.text.slice(t.text.lastIndexOf('/') + 1),
  SUBPAGENAMEE: (t) => wfUrlencode(t.dbKey.slice(t.dbKey.lastIndexOf('/') + 1)),
  NAMESPACE: (t) => t.nsText,
  NAMESPACEE: (t) => wfUrlencode(t.nsText.replace(/ /g, '_')),
  NAMESPACENUMBER: (t) => String(t.ns),
  TALKSPACE: (t) => (t.ns >= 0 ? t.talkPage().nsText : ''),
  SUBJECTSPACE: (t) => (t.ns >= 0 ? t.subjectPage().nsText : t.nsText),
  ARTICLESPACE: (t) => (t.ns >= 0 ? t.subjectPage().nsText : t.nsText),
  TALKPAGENAME: (t) => (t.ns >= 0 ? t.talkPage().prefixedText : ''),
  SUBJECTPAGENAME: (t) => t.subjectPage().prefixedText,
  ARTICLEPAGENAME: (t) => t.subjectPage().prefixedText,
};

/** Magic words that set page properties we don't use: they produce no output. */
const NO_OUTPUT = new Set(['DISPLAYTITLE', 'DEFAULTSORT', 'DEFAULTSORTKEY', 'DEFAULTCATEGORYSORT']);

function isoWeek(d: Date): { week: number; year: number } {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return { week: Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7), year: t.getUTCFullYear() };
}

const timeVars = (prefix: string): Record<string, (p: Preprocessor) => string> => ({
  [`${prefix}YEAR`]: (p) => String(p.opts.now.getUTCFullYear()),
  [`${prefix}MONTH`]: (p) => pad2(p.opts.now.getUTCMonth() + 1),
  [`${prefix}MONTH2`]: (p) => pad2(p.opts.now.getUTCMonth() + 1),
  [`${prefix}MONTH1`]: (p) => String(p.opts.now.getUTCMonth() + 1),
  [`${prefix}MONTHNAME`]: (p) => MONTHS[p.opts.now.getUTCMonth()],
  [`${prefix}MONTHNAMEGEN`]: (p) => MONTHS[p.opts.now.getUTCMonth()],
  [`${prefix}MONTHABBREV`]: (p) => MONTHS[p.opts.now.getUTCMonth()].slice(0, 3),
  [`${prefix}DAY`]: (p) => String(p.opts.now.getUTCDate()),
  [`${prefix}DAY2`]: (p) => pad2(p.opts.now.getUTCDate()),
  [`${prefix}DOW`]: (p) => String(p.opts.now.getUTCDay()),
  [`${prefix}DAYNAME`]: (p) => DAYS[p.opts.now.getUTCDay()],
  [`${prefix}TIME`]: (p) => `${pad2(p.opts.now.getUTCHours())}:${pad2(p.opts.now.getUTCMinutes())}`,
  [`${prefix}HOUR`]: (p) => pad2(p.opts.now.getUTCHours()),
  [`${prefix}WEEK`]: (p) => String(isoWeek(p.opts.now).week),
  [`${prefix}TIMESTAMP`]: (p) => p.opts.now.toISOString().replace(/[-:T]/g, '').slice(0, 14),
});

const VARIABLES: Record<string, (p: Preprocessor) => string> = {
  ...Object.fromEntries(Object.entries(TITLE_VARIABLES).map(([k, f]) => [k, (p: Preprocessor) => escapeWikiText(f(p.opts.title))])),
  ...timeVars('CURRENT'),
  ...timeVars('LOCAL'),
  SITENAME: () => config.siteName,
  SERVER: (p) => p.opts.server ?? '',
  SERVERNAME: (p) => (p.opts.server ? new URL(p.opts.server).host : ''),
  SCRIPTPATH: () => '/w',
  CURRENTVERSION: () => 'Kakia Wiki',
  CONTENTLANGUAGE: () => 'en',
  CONTENTLANG: () => 'en',
  '!': () => '|',
  '=': () => '=',
};

// ---- parser functions -----------------------------------------------------------------------

type ParserFunction = (p: Preprocessor, first: string, args: FnArg[], frame: Frame, mode: Mode) => Promise<string> | string;

const arg = async (args: FnArg[], i: number): Promise<string> => (args[i] ? (await args[i].full()).trim() : '');

function isNumeric(s: string): boolean {
  return /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(s);
}

/** PHP-style loose comparison used by #ifeq and #switch: numbers compare as numbers. */
function looseEquals(a: string, b: string): boolean {
  if (isNumeric(a) && isNumeric(b)) return Number(a) === Number(b);
  return a === b;
}

const ERROR_RE = /<(?:strong|span|p|div)\s(?:[^>]*\s)?class="(?:[^"]*\s)?error(?:\s[^"]*)?"/;

const FUNCTIONS: Record<string, ParserFunction> = {
  '#if': async (_p, first, args) => (first.trim() !== '' ? arg(args, 0) : arg(args, 1)),

  '#ifeq': async (_p, first, args) => (looseEquals(first.trim(), await arg(args, 0)) ? arg(args, 1) : arg(args, 2)),

  '#iferror': async (_p, first, args) => {
    if (ERROR_RE.test(first)) return arg(args, 0);
    return args.length > 1 ? arg(args, 1) : first;
  },

  '#ifexpr': async (_p, first, args) => {
    const r = evaluateExpression(first);
    return r !== null && r !== 0 ? arg(args, 0) : arg(args, 1);
  },

  '#expr': (_p, first) => {
    const r = evaluateExpression(first);
    return r === null ? '' : formatNumber(r);
  },

  '#ifexist': async (p, first, args) => {
    const t = Title.newFromText(first);
    return t && (await p.pageExists(t)) ? arg(args, 0) : arg(args, 1);
  },

  '#switch': async (_p, first, args) => {
    const value = first.trim();
    let found = false;
    let defaultFound = false;
    let lastNoEquals: string | null = null;
    let defaultArg: FnArg | null = null;
    for (const a of args) {
      const { name, value: v } = await a.split();
      if (name !== null) {
        lastNoEquals = null;
        if (found || looseEquals(name, value)) return v;
        if (defaultFound || name === '#default') {
          defaultArg = a;
          defaultFound = false;
        }
      } else {
        lastNoEquals = v;
        if (looseEquals(v, value)) found = true;
        else if (v === '#default') defaultFound = true;
      }
    }
    if (lastNoEquals !== null) return lastNoEquals;
    return defaultArg ? (await defaultArg.split()).value : '';
  },

  '#time': async (p, first, args) => formatDate(first, await arg(args, 0), p.opts.now),
  '#timel': async (p, first, args) => formatDate(first, await arg(args, 0), p.opts.now),

  '#titleparts': async (_p, first, args) => {
    const t = Title.newFromText(first);
    if (!t) return first;
    const segments = t.prefixedText.split('/');
    const count = parseInt(await arg(args, 0), 10) || 0;
    let offset = parseInt(await arg(args, 1), 10) || 0;
    if (offset > 0) offset--;
    let out = offset >= 0 ? segments.slice(offset) : segments.slice(Math.max(0, segments.length + offset));
    if (count > 0) out = out.slice(0, count);
    else if (count < 0) out = out.slice(0, count);
    return out.join('/');
  },

  '#tag': async (_p, first, args) => {
    const name = first.trim().toLowerCase();
    if (!/^[a-z][a-z0-9]*$/.test(name)) return `<strong class="error">Invalid tag name</strong>`;
    const content = args.length ? await args[0].full() : null;
    let attrs = '';
    for (const a of args.slice(1)) {
      const { name: k, value } = await a.split();
      if (k && /^[a-zA-Z][\w-]*$/.test(k)) attrs += ` ${k}="${value.replace(/^(["'])(.*)\1$/, '$2').replace(/"/g, '&quot;')}"`;
    }
    return content === null ? `<${name}${attrs} />` : `<${name}${attrs}>${content}</${name}>`;
  },

  '#invoke': () => {
    throw new ExpansionError('Script error: Lua modules (Scribunto) are not supported on this wiki.');
  },

  lc: (_p, first) => first.toLowerCase(),
  uc: (_p, first) => first.toUpperCase(),
  lcfirst: (_p, first) => (first ? first[0].toLowerCase() + first.slice(1) : ''),
  ucfirst: (_p, first) => (first ? first[0].toUpperCase() + first.slice(1) : ''),

  urlencode: async (_p, first, args) => {
    const kind = (await arg(args, 0)).toUpperCase();
    if (kind === 'WIKI') return wfUrlencode(first.replace(/ /g, '_'));
    const raw = encodeURIComponent(first).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return kind === 'PATH' ? raw : raw.replace(/%20/g, '+');
  },
  anchorencode: (_p, first) => anchorEncode(decodeHtmlEntities(stripTags(first))),

  localurl: async (_p, first, args) => titleUrl(first, await arg(args, 0)),
  localurle: async (_p, first, args) => titleUrl(first, await arg(args, 0)),
  fullurl: async (p, first, args) => (p.opts.server ?? '') + titleUrl(first, await arg(args, 0)),
  fullurle: async (p, first, args) => (p.opts.server ?? '') + titleUrl(first, await arg(args, 0)),
  canonicalurl: async (p, first, args) => (p.opts.server ?? '') + titleUrl(first, await arg(args, 0)),

  ns: (_p, first) => namespaceName(first),
  nse: (_p, first) => wfUrlencode(namespaceName(first).replace(/ /g, '_')),

  formatnum: async (_p, first, args) => {
    const flag = (await arg(args, 0)).toUpperCase();
    if (flag === 'R') return first.replace(/,/g, '');
    const m = /^([+-]?)(\d+)(\.\d+)?$/.exec(first.trim());
    if (!m || flag === 'NOSEP') return first;
    return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (m[3] ?? '');
  },

  plural: async (_p, first, args) => {
    const n = Number(first.replace(/,/g, ''));
    const forms: string[] = [];
    for (let i = 0; i < args.length; i++) forms.push(await arg(args, i));
    if (!forms.length) return '';
    return Math.abs(n) === 1 ? forms[0] : (forms[1] ?? forms[0]);
  },

  padleft: async (_p, first, args) => pad(first, await arg(args, 0), args[1] ? await args[1].full() : '0', 'left'),
  padright: async (_p, first, args) => pad(first, await arg(args, 0), args[1] ? await args[1].full() : '0', 'right'),
};

function pad(s: string, lenText: string, padding: string, side: 'left' | 'right'): string {
  const len = Math.min(500, parseInt(lenText, 10) || 0);
  if (!padding) return s;
  return side === 'left' ? s.padStart(len, padding) : s.padEnd(len, padding);
}

function namespaceName(s: string): string {
  const n = /^-?\d+$/.test(s.trim()) ? Number(s) : namespaceFromName(s);
  if (n === undefined || !(n in NAMESPACE_NAMES)) return '';
  return NAMESPACE_NAMES[n].replace(/_/g, ' ');
}

function titleUrl(text: string, query: string): string {
  const t = Title.newFromText(text);
  if (!t) return '';
  const params: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(query)) params[k] = v;
  return Object.keys(params).length ? t.url(params) : t.url();
}

/** Escape text so the parser shows it literally (MediaWiki's wfEscapeWikiText). */
export function escapeWikiText(s: string): string {
  let out = s.replace(/["&'<=>\[\]{|}]/g, (c) => `&#${c.charCodeAt(0)};`);
  out = out.replace(/^([#*:; ])/, (c) => `&#${c.charCodeAt(0)};`);
  out = out.replace(/\n([#*:; ])/g, (_, c: string) => `\n&#${c.charCodeAt(0)};`);
  return out.replace(/__/g, '_&#95;').replace(/~~~/g, '~~&#126;').replace(/:\/\//g, '&#58;//');
}

// ---- {{#time:}} -----------------------------------------------------------------------------

const UNITS: Record<string, number> = { second: 1e3, sec: 1e3, minute: 6e4, min: 6e4, hour: 36e5, day: 864e5, week: 6048e5, fortnight: 12096e5 };

function parseDate(input: string, now: Date): Date | null {
  let s = input.trim().toLowerCase();
  if (!s || s === 'now') return now;
  if (/^@-?\d+$/.test(s)) return new Date(Number(s.slice(1)) * 1000);
  const relative = parseRelative(s, now);
  if (relative) return relative;
  const absolute = Date.parse(/^\d{4}-\d\d-\d\d[ t]\d\d:\d\d(:\d\d)?$/.test(s) ? s.replace(' ', 'T') + 'Z' : input.trim());
  return Number.isNaN(absolute) ? null : new Date(absolute);
}

function parseRelative(s: string, now: Date): Date | null {
  // Relative times: "today", "+1 day", "2 weeks ago", "yesterday +3 hours".
  const d = new Date(now.getTime());
  let rest = s;
  const midnight = () => d.setUTCHours(0, 0, 0, 0);
  rest = rest.replace(/\b(today|midnight|tomorrow|yesterday)\b/g, (w) => {
    midnight();
    if (w === 'tomorrow') d.setUTCDate(d.getUTCDate() + 1);
    if (w === 'yesterday') d.setUTCDate(d.getUTCDate() - 1);
    return '';
  });
  const unitRe = /([+-]?\s*\d+)\s*(second|sec|minute|min|hour|day|week|fortnight|month|year)s?(\s+ago)?/g;
  rest = rest.replace(unitRe, (_, nText: string, unit: string, ago: string | undefined) => {
    let n = Number(nText.replace(/\s/g, ''));
    if (ago) n = -n;
    if (unit === 'month') d.setUTCMonth(d.getUTCMonth() + n);
    else if (unit === 'year') d.setUTCFullYear(d.getUTCFullYear() + n);
    else d.setTime(d.getTime() + n * UNITS[unit]);
    return '';
  });
  return rest.trim() === '' ? d : null;
}

export function formatDate(format: string, dateText: string, now: Date): string {
  const d = parseDate(dateText, now);
  if (!d || Number.isNaN(d.getTime())) return '<strong class="error">Error: Invalid time.</strong>';
  const Y = d.getUTCFullYear();
  const mo = d.getUTCMonth();
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  const leap = (Y % 4 === 0 && Y % 100 !== 0) || Y % 400 === 0;
  let out = '';
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    switch (c) {
      case 'Y':
        out += Y;
        break;
      case 'y':
        out += pad2(Y % 100);
        break;
      case 'L':
        out += leap ? '1' : '0';
        break;
      case 'o':
        out += isoWeek(d).year;
        break;
      case 'n':
        out += mo + 1;
        break;
      case 'm':
        out += pad2(mo + 1);
        break;
      case 'M':
        out += MONTHS[mo].slice(0, 3);
        break;
      case 'F':
        out += MONTHS[mo];
        break;
      case 't':
        out += new Date(Date.UTC(Y, mo + 1, 0)).getUTCDate();
        break;
      case 'j':
        out += day;
        break;
      case 'd':
        out += pad2(day);
        break;
      case 'z':
        out += Math.floor((Date.UTC(Y, mo, day) - Date.UTC(Y, 0, 1)) / 864e5);
        break;
      case 'W':
        out += pad2(isoWeek(d).week);
        break;
      case 'D':
        out += DAYS[d.getUTCDay()].slice(0, 3);
        break;
      case 'l':
        out += DAYS[d.getUTCDay()];
        break;
      case 'N':
        out += d.getUTCDay() || 7;
        break;
      case 'w':
        out += d.getUTCDay();
        break;
      case 'a':
        out += h < 12 ? 'am' : 'pm';
        break;
      case 'A':
        out += h < 12 ? 'AM' : 'PM';
        break;
      case 'g':
        out += h % 12 || 12;
        break;
      case 'h':
        out += pad2(h % 12 || 12);
        break;
      case 'G':
        out += h;
        break;
      case 'H':
        out += pad2(h);
        break;
      case 'i':
        out += pad2(d.getUTCMinutes());
        break;
      case 's':
        out += pad2(d.getUTCSeconds());
        break;
      case 'U':
        out += Math.floor(d.getTime() / 1000);
        break;
      case 'c':
        out += d.toISOString().slice(0, 19) + '+00:00';
        break;
      case 'r':
        out += `${DAYS[d.getUTCDay()].slice(0, 3)}, ${pad2(day)} ${MONTHS[mo].slice(0, 3)} ${Y} ${pad2(h)}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} +0000`;
        break;
      case '\\':
        if (i + 1 < format.length) out += format[++i];
        else out += '\\';
        break;
      case '"': {
        const end = format.indexOf('"', i + 1);
        if (end === -1) out += '"';
        else {
          out += format.slice(i + 1, end);
          i = end;
        }
        break;
      }
      default:
        out += c;
    }
  }
  return out;
}

// ---- {{#expr:}} -----------------------------------------------------------------------------

const BINARY: Record<string, { prec: number; apply: (a: number, b: number) => number }> = {
  or: { prec: 2, apply: (a, b) => (a || b ? 1 : 0) },
  and: { prec: 3, apply: (a, b) => (a && b ? 1 : 0) },
  '=': { prec: 4, apply: (a, b) => (a === b ? 1 : 0) },
  '<>': { prec: 4, apply: (a, b) => (a !== b ? 1 : 0) },
  '!=': { prec: 4, apply: (a, b) => (a !== b ? 1 : 0) },
  '<': { prec: 4, apply: (a, b) => (a < b ? 1 : 0) },
  '>': { prec: 4, apply: (a, b) => (a > b ? 1 : 0) },
  '<=': { prec: 4, apply: (a, b) => (a <= b ? 1 : 0) },
  '>=': { prec: 4, apply: (a, b) => (a >= b ? 1 : 0) },
  round: {
    prec: 5,
    apply: (a, b) => {
      const f = 10 ** Math.trunc(b);
      return (Math.sign(a) * Math.round(Math.abs(a) * f)) / f;
    },
  },
  '+': { prec: 6, apply: (a, b) => a + b },
  '-': { prec: 6, apply: (a, b) => a - b },
  '*': { prec: 7, apply: (a, b) => a * b },
  '/': { prec: 7, apply: (a, b) => divide(a, b) },
  div: { prec: 7, apply: (a, b) => divide(a, b) },
  mod: {
    prec: 7,
    apply: (a, b) => {
      const d = Math.trunc(b);
      if (d === 0) throw new ExpansionError('Division by zero.');
      return Math.trunc(a) % d;
    },
  },
  fmod: {
    prec: 7,
    apply: (a, b) => {
      if (b === 0) throw new ExpansionError('Division by zero.');
      return a % b;
    },
  },
  '^': { prec: 8, apply: (a, b) => a ** b },
  e: { prec: 10, apply: (a, b) => a * 10 ** b },
};

function divide(a: number, b: number): number {
  if (b === 0) throw new ExpansionError('Division by zero.');
  return a / b;
}

const UNARY_FUNCTIONS: Record<string, (x: number) => number> = {
  not: (x) => (x ? 0 : 1),
  abs: Math.abs,
  floor: Math.floor,
  ceil: Math.ceil,
  trunc: Math.trunc,
  exp: Math.exp,
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  atan: Math.atan,
  ln: (x) => {
    if (x <= 0) throw new ExpansionError('Invalid argument for ln: <= 0.');
    return Math.log(x);
  },
  asin: (x) => {
    if (x < -1 || x > 1) throw new ExpansionError('Invalid argument for asin: < -1 or > 1.');
    return Math.asin(x);
  },
  acos: (x) => {
    if (x < -1 || x > 1) throw new ExpansionError('Invalid argument for acos: < -1 or > 1.');
    return Math.acos(x);
  },
};

type Token = { kind: 'num'; value: number } | { kind: 'op'; value: string };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  const s = expr
    .replace(/\u2212/g, '-')
    .replace(/\u00d7/g, '*')
    .replace(/\u00f7/g, '/');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (num) {
      tokens.push({ kind: 'num', value: parseFloat(num[0]) });
      i += num[0].length;
      continue;
    }
    const word = /^[a-z]+/i.exec(s.slice(i));
    if (word) {
      const w = word[0].toLowerCase();
      if (w === 'pi') tokens.push({ kind: 'num', value: Math.PI });
      else if (w in BINARY || w in UNARY_FUNCTIONS) tokens.push({ kind: 'op', value: w });
      else throw new ExpansionError(`Expression error: Unrecognized word "${escapeForError(w)}".`);
      i += w.length;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (two === '<>' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/^()=<>'.includes(c)) {
      tokens.push({ kind: 'op', value: c });
      i++;
      continue;
    }
    throw new ExpansionError(`Expression error: Unrecognized punctuation character "${escapeForError(c)}".`);
  }
  return tokens;
}

function escapeForError(s: string): string {
  return s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Evaluate a {{#expr:}} expression. Returns null for an empty expression. */
export function evaluateExpression(expr: string): number | null {
  const tokens = tokenize(expr);
  if (!tokens.length) return null;
  let pos = 0;

  const primary = (context: string): number => {
    const tok = tokens[pos++];
    if (!tok) throw new ExpansionError(`Expression error: Missing operand for ${context}.`);
    if (tok.kind === 'num') return tok.value;
    switch (tok.value) {
      case '(': {
        const v = binary(0, '(');
        if (tokens[pos]?.kind !== 'op' || tokens[pos].value !== ')') throw new ExpansionError('Expression error: Unclosed bracket.');
        pos++;
        return v;
      }
      case ')':
        throw new ExpansionError('Expression error: Unexpected closing bracket.');
      case '-':
        return -primary('-');
      case '+':
        return primary('+');
      case 'e':
        return Math.E;
    }
    const fn = UNARY_FUNCTIONS[tok.value];
    if (fn) return fn(primary(tok.value));
    throw new ExpansionError(`Expression error: Unexpected ${tok.value} operator.`);
  };

  const binary = (minPrec: number, context: string): number => {
    let left = primary(context);
    for (;;) {
      const tok = tokens[pos];
      if (!tok) return left;
      if (tok.kind === 'num') throw new ExpansionError('Expression error: Unexpected number.');
      if (tok.value === ')') return left;
      const op = BINARY[tok.value];
      if (!op) throw new ExpansionError(`Expression error: Unexpected ${tok.value} operator.`);
      if (op.prec < minPrec) return left;
      pos++;
      const right = binary(op.prec + 1, tok.value);
      left = op.apply(left, right);
    }
  };

  const result = binary(0, 'expression');
  if (pos < tokens.length) throw new ExpansionError('Expression error: Unexpected closing bracket.');
  return result;
}

/** Format a number the way PHP prints floats in {{#expr:}} (14 significant digits). */
export function formatNumber(n: number): string {
  if (Number.isNaN(n)) return 'NAN';
  if (!Number.isFinite(n)) return n > 0 ? 'INF' : '-INF';
  if (Object.is(n, -0) || n === 0) return '0';
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const s = String(Number(n.toPrecision(14)));
  const m = /^(-?[\d.]+)e([+-])(\d+)$/.exec(s);
  if (!m) return s;
  return `${m[1].includes('.') ? m[1] : m[1] + '.0'}E${m[2]}${m[3]}`;
}

/** Make the expression evaluator's errors usable outside a parser function. */
export function expressionError(e: unknown): string | null {
  return e instanceof ExpansionError ? e.message : null;
}

// ---- entry points ---------------------------------------------------------------------------

export function preprocess(text: string, opts: PreprocessOptions): Promise<PreprocessResult> {
  return new Preprocessor(opts).expandPage(text);
}

/** Pre-save transform step: expand {{subst:…}} and {{safesubst:…}}. */
export async function substituteTemplates(text: string, opts: PreprocessOptions): Promise<string> {
  if (!/subst\s*:/i.test(text)) return text;
  return new Preprocessor(opts).substitute(text);
}
