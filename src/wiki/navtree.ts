/**
 * The docs skin's page tree: pages nested by subpage, so "Guide/Install" sits under "Guide".
 */
import { Effect } from 'effect';
import { config } from './config';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';
import { Title } from './title';

export interface NavNode {
  /** The last part of the title ("Install" for "Guide/Install"). */
  label: string;
  /** Full title text, without namespace. */
  text: string;
  ns: number;
  href: string;
  /**
   * false when only subpages exist ("Guide/Install" without "Guide"): the node is shown as a
   * group heading that links to the missing page's create form.
   */
  exists: boolean;
  /** The page shown. */
  current: boolean;
  /** The page shown is below this node: the skin opens it. */
  open: boolean;
  children: NavNode[];
}

/**
 * Build the tree from page titles in one namespace (title text, with spaces). `current` is the
 * page shown, if it's in this namespace.
 */
export function buildNavTree(ns: number, titles: readonly string[], current: Title | null): NavNode[] {
  const roots: NavNode[] = [];
  const byText = new Map<string, NavNode>();
  const existing = new Set(titles);
  const currentText = current && current.ns === ns ? current.text : null;

  const node = (text: string): NavNode => {
    let n = byText.get(text);
    if (n) return n;
    const slash = text.lastIndexOf('/');
    // "/etc" or "Foo/" are ordinary titles, not subpages.
    const parentText = slash > 0 && slash < text.length - 1 ? text.slice(0, slash) : null;
    const t = Title.newFromText(text, ns);
    const exists = existing.has(text);
    n = {
      label: parentText ? text.slice(slash + 1) : text,
      text,
      ns,
      href: t ? (exists ? t.url() : t.url({ action: 'edit', redlink: 1 })) : '#',
      exists,
      current: text === currentText,
      open: currentText !== null && currentText.startsWith(`${text}/`),
      children: [],
    };
    byText.set(text, n);
    (parentText ? node(parentText).children : roots).push(n);
    return n;
  };
  for (const text of titles) node(text);

  // The main page first, then by title. Children keep the database's order (by title).
  const main = Title.newFromText(config.mainPage);
  const sort = (list: NavNode[]) => {
    list.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  if (main && main.ns === ns) {
    const i = roots.findIndex((n) => n.text === main.text);
    if (i > 0) roots.unshift(...roots.splice(i, 1));
  }
  return roots;
}

export interface NavSection {
  ns: number;
  nodes: NavNode[];
  /** More pages exist than config.docs.navLimit. */
  truncated: boolean;
}

/** Load the tree for each namespace in config.docs.navNamespaces. */
export function loadNavTree(current: Title | null): WikiEffect<NavSection[]> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const limit = config.docs.navLimit;
    const sections: NavSection[] = [];
    for (const ns of config.docs.navNamespaces) {
      const rows = yield* db.all<{ page_title: string }>(
        'SELECT page_title FROM page WHERE page_namespace = ? AND page_is_redirect = 0 ORDER BY page_title LIMIT ?',
        ns,
        limit + 1,
      );
      const titles = rows.slice(0, limit).map((r) => r.page_title.replace(/_/g, ' '));
      sections.push({ ns, nodes: buildNavTree(ns, titles, current), truncated: rows.length > limit });
    }
    return sections;
  });
}
