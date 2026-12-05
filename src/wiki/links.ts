/**
 * Link tables (MediaWiki's LinksUpdate): after a save, record what the new revision links to,
 * transcludes and is categorised in. Every statement is guarded by "the page's latest revision
 * is still the one we parsed", so a slow update can never overwrite a newer one.
 */
import { Effect } from 'effect';
import type { DB } from './db';
import type { ParseOutput } from './parser';
import { nowIso } from './time';
import { NS, Title } from './title';
import { Database } from './services/Database';

/** D1 allows 100 bound parameters per statement. */
const MAX_PARAMS = 100;

export interface LinkData {
  links: Title[];
  templates: Title[];
  categories: { name: string; sortkey: string; prefix: string }[];
  redirect: Title | null;
  properties: Record<string, string>;
  /** Files used ([[File:…]]), DB keys. */
  images: string[];
}

/** The category sort key: explicit key, then {{DEFAULTSORT:}}, then the page title. */
export function linkDataFromParse(title: Title, out: ParseOutput): LinkData {
  const defaultSort = out.properties.defaultsort ?? '';
  return {
    links: out.links.filter((t) => t.canExist),
    templates: out.templates.filter((t) => t.canExist),
    categories: out.categories.map((c) => {
      const prefix = out.categorySortKeys[c.dbKey] ?? defaultSort;
      return { name: c.dbKey, prefix, sortkey: (prefix || title.text).toUpperCase() };
    }),
    redirect: out.redirect,
    properties: out.properties,
    images: out.images,
  };
}

function categoryType(ns: number): string {
  return ns === NS.CATEGORY ? 'subcat' : ns === NS.FILE ? 'file' : 'page';
}

const GUARD = 'EXISTS (SELECT 1 FROM page WHERE page_id = ? AND page_latest = ?)';

/** INSERT … SELECT … FROM (VALUES …) WHERE <guard>, split into chunks that fit D1's limits. */
function guardedInserts(db: DB, table: string, fixed: [string, unknown][], cols: string[], rows: unknown[][], guard: [number, number]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  const per = Math.max(1, Math.floor((MAX_PARAMS - fixed.length - guard.length) / cols.length));
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const values = chunk.map((r) => `(${r.map(() => '?').join(', ')})`).join(', ');
    const sql =
      `INSERT OR IGNORE INTO ${table} (${[...fixed.map(([c]) => c), ...cols].join(', ')}) ` +
      `SELECT ${[...fixed.map(() => '?'), ...cols.map((_, j) => `column${j + 1}`)].join(', ')} FROM (VALUES ${values}) WHERE ${GUARD}`;
    out.push(db.prepare(sql, ...fixed.map(([, v]) => v), ...chunk.flat(), ...guard));
  }
  return out;
}

/** Statements that replace the link tables of page `pageId` with `data`, if `revId` is still current. */
export function linksUpdateStatements(db: DB, pageId: number, revId: number, title: Title, data: LinkData): D1PreparedStatement[] {
  const guard: [number, number] = [pageId, revId];
  const now = nowIso();
  const del = (table: string, col: string) => db.prepare(`DELETE FROM ${table} WHERE ${col} = ? AND ${GUARD}`, pageId, ...guard);
  const dedupe = (ts: Title[]) => [...new Map(ts.map((t) => [t.key, t])).values()];
  const props = Object.entries(data.properties).map(([k, v]) => [k, v.slice(0, 255)]);
  const stmts = [
    del('pagelinks', 'pl_from'),
    ...guardedInserts(
      db,
      'pagelinks',
      [['pl_from', pageId]],
      ['pl_namespace', 'pl_title'],
      dedupe(data.links).map((t) => [t.ns, t.dbKey]),
      guard,
    ),
    del('templatelinks', 'tl_from'),
    ...guardedInserts(
      db,
      'templatelinks',
      [['tl_from', pageId]],
      ['tl_namespace', 'tl_title'],
      dedupe(data.templates).map((t) => [t.ns, t.dbKey]),
      guard,
    ),
    del('categorylinks', 'cl_from'),
    ...guardedInserts(
      db,
      'categorylinks',
      [
        ['cl_from', pageId],
        ['cl_timestamp', now],
        ['cl_type', categoryType(title.ns)],
      ],
      ['cl_to', 'cl_sortkey', 'cl_sortkey_prefix'],
      data.categories.map((c) => [c.name, c.sortkey, c.prefix]),
      guard,
    ),
    del('imagelinks', 'il_from'),
    ...guardedInserts(
      db,
      'imagelinks',
      [['il_from', pageId]],
      ['il_to'],
      [...new Set(data.images)].map((n) => [n]),
      guard,
    ),
    del('redirect', 'rd_from'),
    del('page_props', 'pp_page'),
    ...guardedInserts(db, 'page_props', [['pp_page', pageId]], ['pp_propname', 'pp_value'], props, guard),
  ];
  if (data.redirect) {
    const r = data.redirect;
    stmts.push(
      db.prepare(
        `INSERT OR REPLACE INTO redirect (rd_from, rd_namespace, rd_title, rd_fragment, rd_interwiki) SELECT ?, ?, ?, ?, ? WHERE ${GUARD}`,
        pageId,
        r.ns,
        r.dbKey,
        r.fragment,
        r.interwiki,
        ...guard,
      ),
    );
  }
  return stmts;
}

export function updateLinks(pageId: number, revId: number, title: Title, data: LinkData) {
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.batch(linksUpdateStatements(db, pageId, revId, title, data));
  });
}

/** Remove a page's rows from every link table (when the page is deleted). */
export function deleteLinksStatements(db: DB, pageId: number): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM pagelinks WHERE pl_from = ?', pageId),
    db.prepare('DELETE FROM templatelinks WHERE tl_from = ?', pageId),
    db.prepare('DELETE FROM categorylinks WHERE cl_from = ?', pageId),
    db.prepare('DELETE FROM imagelinks WHERE il_from = ?', pageId),
    db.prepare('DELETE FROM redirect WHERE rd_from = ?', pageId),
    db.prepare('DELETE FROM page_props WHERE pp_page = ?', pageId),
  ];
}

// ---- queries --------------------------------------------------------------------------------

export interface BacklinkRow {
  page_id: number;
  page_namespace: number;
  page_title: string;
  page_is_redirect: number;
  is_link: number;
  is_transclusion: number;
  is_redirect: number;
}

/** Pages that link to, transclude or redirect to `target` (Special:WhatLinksHere). */
export function getBacklinks(
  target: Title,
  opts: { links?: boolean; transclusions?: boolean; redirects?: boolean; namespace?: number | null; from?: number; limit: number },
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const parts: string[] = [];
    const binds: unknown[] = [];
    if (opts.links !== false) {
      parts.push('SELECT pl_from AS id, 1 AS l, 0 AS t, 0 AS r FROM pagelinks WHERE pl_namespace = ? AND pl_title = ?');
      binds.push(target.ns, target.dbKey);
    }
    if (opts.transclusions !== false) {
      parts.push('SELECT tl_from, 0, 1, 0 FROM templatelinks WHERE tl_namespace = ? AND tl_title = ?');
      binds.push(target.ns, target.dbKey);
    }
    if (opts.redirects !== false) {
      parts.push("SELECT rd_from, 0, 0, 1 FROM redirect WHERE rd_namespace = ? AND rd_title = ? AND rd_interwiki = ''");
      binds.push(target.ns, target.dbKey);
    }
    if (!parts.length) return [];
    const nsFilter = opts.namespace !== null && opts.namespace !== undefined ? 'AND page_namespace = ?' : '';
    if (nsFilter) binds.push(opts.namespace);
    binds.push(opts.from ?? 0, opts.limit);
    const results = yield* db.all<BacklinkRow>(
      `SELECT page_id, page_namespace, page_title, page_is_redirect, max(l) AS is_link, max(t) AS is_transclusion, max(r) AS is_redirect
       FROM (${parts.join(' UNION ALL ')}) JOIN page ON page_id = id
       WHERE 1 = 1 ${nsFilter} AND page_id >= ?
       GROUP BY page_id ORDER BY page_id LIMIT ?`,
      ...binds,
    );
    return results;
  });
}

export interface WantedRow {
  namespace: number;
  title: string;
  n: number;
}

/** Most-linked missing pages (Special:WantedPages), templates or categories. */
export function getWanted(kind: 'pages' | 'templates' | 'categories', limit: number, offset: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const sql = {
      pages: `SELECT pl_namespace AS namespace, pl_title AS title, count(*) AS n FROM pagelinks
            LEFT JOIN page ON page_namespace = pl_namespace AND page_title = pl_title
            WHERE page_id IS NULL AND pl_namespace >= 0 GROUP BY pl_namespace, pl_title`,
      templates: `SELECT tl_namespace AS namespace, tl_title AS title, count(*) AS n FROM templatelinks
            LEFT JOIN page ON page_namespace = tl_namespace AND page_title = tl_title
            WHERE page_id IS NULL GROUP BY tl_namespace, tl_title`,
      categories: `SELECT ${NS.CATEGORY} AS namespace, cl_to AS title, count(*) AS n FROM categorylinks
            LEFT JOIN page ON page_namespace = ${NS.CATEGORY} AND page_title = cl_to
            WHERE page_id IS NULL GROUP BY cl_to`,
    }[kind];
    const results = yield* db.all<WantedRow>(`${sql} ORDER BY n DESC, title LIMIT ? OFFSET ?`, limit, offset);
    return results;
  });
}

export interface PageListRow {
  page_id: number;
  page_namespace: number;
  page_title: string;
}

/** Content pages with no categories (Special:UncategorizedPages) or no outgoing links (DeadendPages). */
export function getLonelyPages(kind: 'uncategorized' | 'deadend', namespace: number, limit: number, offset: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const cond =
      kind === 'uncategorized'
        ? 'NOT EXISTS (SELECT 1 FROM categorylinks WHERE cl_from = page_id)'
        : 'NOT EXISTS (SELECT 1 FROM pagelinks WHERE pl_from = page_id)';
    const results = yield* db.all<PageListRow>(
      `SELECT page_id, page_namespace, page_title FROM page WHERE page_namespace = ? AND page_is_redirect = 0 AND ${cond} ORDER BY page_title LIMIT ? OFFSET ?`,
      namespace,
      limit,
      offset,
    );
    return results;
  });
}

/** Pages to (re)process for Special:RefreshLinks, in page_id order. */
export function getPagesFrom(fromId: number, limit: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ page_id: number; page_namespace: number; page_title: string; page_latest: number; rev_content: string }>(
      `SELECT page_id, page_namespace, page_title, page_latest, rev_content FROM page
       JOIN revision ON rev_id = page_latest WHERE page_id >= ? ORDER BY page_id LIMIT ?`,
      fromId,
      limit,
    );
    return results;
  });
}
