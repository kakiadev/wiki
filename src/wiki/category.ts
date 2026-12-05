/**
 * Category pages (MediaWiki's CategoryViewer): below a category page's own text, list its
 * subcategories, pages and media from the categorylinks table, sorted by sort key, grouped by
 * first letter, 200 per section with paging (subcatfrom / pagefrom / filefrom and …until).
 */
import { Effect } from 'effect';
import type { Ctx } from './context';
import { escapeAttr, escapeHtml } from './html';
import { NS, Title } from './title';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';

const PER_PAGE = 200;

type MemberType = 'subcat' | 'page' | 'file';

interface MemberRow {
  page_id: number;
  page_namespace: number;
  page_title: string;
  page_is_redirect: number;
  cl_sortkey: string;
}

const SECTIONS: { type: MemberType; param: string; heading: (cat: string) => string; intro: (shown: number, total: number) => string }[] = [
  {
    type: 'subcat',
    param: 'subcat',
    heading: () => 'Subcategories',
    intro: (shown, total) =>
      total === 1 ? 'This category has only the following subcategory.' : `This category has the following ${shown} subcategories, out of ${total} total.`,
  },
  {
    type: 'page',
    param: 'page',
    heading: (cat) => `Pages in category "${cat}"`,
    intro: (shown, total) =>
      total === 1 ? 'The following page is in this category.' : `The following ${shown} pages are in this category, out of ${total} total.`,
  },
  {
    type: 'file',
    param: 'file',
    heading: (cat) => `Media in category "${cat}"`,
    intro: (shown, total) =>
      total === 1 ? 'The following file is in this category.' : `The following ${shown} files are in this category, out of ${total} total.`,
  },
];

/** Member counts of categories by type, for "(3 C, 12 P)" and Special:Categories. */
export function categoryCounts(names: string[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const out = new Map<string, Record<MemberType, number>>();
    for (let i = 0; i < names.length; i += 90) {
      const chunk = names.slice(i, i + 90);
      const results = yield* db.all<{ cl_to: string; cl_type: MemberType; n: number }>(
        `SELECT cl_to, cl_type, count(*) AS n FROM categorylinks WHERE cl_to IN (${chunk.map(() => '?').join(', ')}) GROUP BY cl_to, cl_type`,
        ...chunk,
      );
      for (const r of results) {
        const c = out.get(r.cl_to) ?? { subcat: 0, page: 0, file: 0 };
        c[r.cl_type] = r.n;
        out.set(r.cl_to, c);
      }
    }
    return out;
  });
}

/** Existence and __HIDDENCAT__ of categories, keyed by DB key. */
export function categoryInfo(names: string[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const out = new Map<string, { exists: boolean; hidden: boolean }>(names.map((n) => [n, { exists: false, hidden: false }]));
    for (let i = 0; i < names.length; i += 90) {
      const chunk = names.slice(i, i + 90);
      const results = yield* db.all<{ page_title: string; hidden: number }>(
        `SELECT page_title, pp_page IS NOT NULL AS hidden FROM page
         LEFT JOIN page_props ON pp_page = page_id AND pp_propname = 'hiddencat'
         WHERE page_namespace = ${NS.CATEGORY} AND page_title IN (${chunk.map(() => '?').join(', ')})`,
        ...chunk,
      );
      for (const r of results) out.set(r.page_title, { exists: true, hidden: !!r.hidden });
    }
    return out;
  });
}

function members(cat: string, type: MemberType, from: string | null, until: string | null) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const base = `SELECT page_id, page_namespace, page_title, page_is_redirect, cl_sortkey FROM categorylinks JOIN page ON page_id = cl_from
                WHERE cl_to = ? AND cl_type = ?`;
    if (until !== null) {
      const results = yield* db.all<MemberRow>(`${base} AND cl_sortkey < ? ORDER BY cl_sortkey DESC, cl_from DESC LIMIT ?`, cat, type, until, PER_PAGE + 1);
      return [...results].reverse();
    }
    const results = yield* db.all<MemberRow>(`${base} AND cl_sortkey >= ? ORDER BY cl_sortkey, cl_from LIMIT ?`, cat, type, from ?? '', PER_PAGE + 1);
    return results;
  });
}

/** First "letter" of a sort key, for the group headings. */
function firstChar(sortkey: string): string {
  const c = String.fromCodePoint(sortkey.codePointAt(0) ?? 32);
  return c.trim() ? c.toUpperCase() : ' ';
}

function columns(items: { sortkey: string; html: string }[], continuedFrom: string | null): string {
  let html = '<div class="mw-category">';
  let current: string | null = null;
  for (const item of items) {
    const ch = firstChar(item.sortkey);
    if (ch !== current) {
      if (current !== null) html += '</ul></div>';
      const cont = current === null && continuedFrom !== null && firstChar(continuedFrom) === ch ? ' cont.' : '';
      html += `<div class="mw-category-group"><h3>${escapeHtml(ch)}${cont}</h3><ul>`;
      current = ch;
    }
    html += `<li>${item.html}</li>`;
  }
  if (current !== null) html += '</ul></div>';
  return html + '</div>';
}

/** HTML for the member listing of category `title`, or '' if it has no members. */
export function categoryListing(ctx: Ctx, title: Title): WikiEffect<string> {
  return Effect.gen(function* () {
    const cat = title.dbKey;
    const totals = (yield* categoryCounts([cat])).get(cat) ?? { subcat: 0, page: 0, file: 0 };
    let html = '';

    for (const section of SECTIONS) {
      const total = totals[section.type];
      if (!total) continue;
      const from = ctx.param(`${section.param}from`);
      const until = ctx.param(`${section.param}until`);
      const rows = yield* members(cat, section.type, from?.toUpperCase() ?? null, until?.toUpperCase() ?? null);
      const hasMore = rows.length > PER_PAGE;
      const shown = until !== null ? rows.slice(-PER_PAGE) : rows.slice(0, PER_PAGE);
      const nextKey = until !== null ? until.toUpperCase() : hasMore ? rows[PER_PAGE].cl_sortkey : null;
      const prevKey = (from || (until !== null && hasMore)) && shown.length ? shown[0].cl_sortkey : null;

      let counts = new Map<string, Record<MemberType, number>>();
      if (section.type === 'subcat') counts = yield* categoryCounts(shown.map((r) => r.page_title));
      const items = shown.map((r) => {
        const t = Title.make(r.page_namespace, r.page_title);
        const label = section.type === 'subcat' ? t.text : t.prefixedText;
        const a = `<a href="${escapeAttr(t.url())}"${r.page_is_redirect ? ' class="mw-redirect"' : ''} title="${escapeAttr(t.prefixedText)}">${escapeHtml(label)}</a>`;
        if (section.type === 'subcat') {
          const c = counts.get(r.page_title) ?? { subcat: 0, page: 0, file: 0 };
          const desc = [c.subcat ? `${c.subcat} C` : '', c.page ? `${c.page} P` : '', c.file ? `${c.file} F` : ''].filter(Boolean).join(', ') || 'empty';
          return { sortkey: r.cl_sortkey, html: `<span class="CategoryTreeItem">${a} <span class="mw-category-count">(${desc})</span></span>` };
        }
        return { sortkey: r.cl_sortkey, html: r.page_is_redirect ? `<span class="redirect-in-category">${a}</span>` : a };
      });

      const nav =
        prevKey || nextKey
          ? `<div class="mw-category-nav">(${prevKey ? `<a href="${escapeAttr(title.url({ [`${section.param}until`]: prevKey }))}">previous page</a>` : 'previous page'}) (${
              nextKey ? `<a href="${escapeAttr(title.url({ [`${section.param}from`]: nextKey }))}">next page</a>` : 'next page'
            })</div>`
          : '';
      const id = section.type === 'subcat' ? 'mw-subcategories' : section.type === 'page' ? 'mw-pages' : 'mw-category-media';
      html +=
        `<div id="${id}"><h2>${escapeHtml(section.heading(title.text))}</h2><p>${section.intro(shown.length, total)}</p>` +
        nav +
        columns(items, from ? from.toUpperCase() : null) +
        nav +
        '</div>';
    }
    return html;
  });
}
