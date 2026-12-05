/**
 * Full-text search over the FTS5 `searchindex` table (MediaWiki's SearchSqlite, roughly):
 * indexing cleaned page text, turning a user's query into a safe FTS5 MATCH expression, and
 * ranked, highlighted results.
 */
import { Effect } from 'effect';
import type { DB } from './db';
import { escapeHtml } from './html';
import type { Title } from './title';
import { Database } from './services/Database';

/** Wikitext reduced to the words a reader sees, for the index and the result snippets. */
export function searchableText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/\[\[\s*:?\s*Category\s*:[^\]]*\]\]/gi, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[(?:https?:|ftp:|mailto:|\/\/)[^\s\]]*\s*([^\]]*)\]/g, '$1')
    .replace(/'{2,}/g, '')
    .replace(/^=+\s*|\s*=+\s*$/gm, '')
    .replace(/^[*#:;]+\s*/gm, '')
    .replace(/^\s*\{\||^\s*\|\}|^\s*\|-.*$|^\s*[|!]|\|\||!!/gm, ' ')
    .replace(/\{\{\{?|\}\}\}?|\|/g, ' ')
    .replace(/__[A-Z]+__/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Statements that (re)index page `pageId` if `revId` is still its latest revision. */
export function searchIndexStatements(db: DB, pageId: number, revId: number, title: Title, text: string): D1PreparedStatement[] {
  const guard = 'EXISTS (SELECT 1 FROM page WHERE page_id = ? AND page_latest = ?)';
  return [
    db.prepare(`DELETE FROM searchindex WHERE rowid = ? AND ${guard}`, pageId, pageId, revId),
    db.prepare(`INSERT INTO searchindex (rowid, si_title, si_text) SELECT ?, ?, ? WHERE ${guard}`, pageId, title.text, searchableText(text), pageId, revId),
  ];
}

export function deleteSearchIndexStatement(db: DB, pageId: number): D1PreparedStatement {
  return db.prepare('DELETE FROM searchindex WHERE rowid = ?', pageId);
}

function quote(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Turn a search box query into an FTS5 MATCH expression. Supports words (all must match),
 * "quoted phrases", prefix* searches, -exclusions and intitle:word / intitle:"phrase".
 * Everything else is quoted, so no input can produce an FTS5 syntax error.
 * Returns null when nothing searchable is left.
 */
export function buildMatch(query: string): string | null {
  const positive: string[] = [];
  const negative: string[] = [];
  const re = /(-)?(intitle:)?(?:"([^"]*)"?|(\S+))/gi;
  for (const m of query.matchAll(re)) {
    const [, neg, intitle, phrase, word] = m;
    let expr: string | null = null;
    if (phrase !== undefined) {
      const words = phrase.match(/[\p{L}\p{N}]+/gu);
      if (words) expr = quote(words.join(' '));
    } else if (word !== undefined) {
      const prefix = word.endsWith('*');
      const words = word.match(/[\p{L}\p{N}]+/gu);
      if (words) expr = quote(words.join(' ')) + (prefix && words.length === 1 ? '*' : '');
    }
    if (!expr) continue;
    if (intitle) expr = `si_title : ${expr}`;
    (neg ? negative : positive).push(expr);
  }
  if (!positive.length) return null;
  return positive.join(' AND ') + negative.map((n) => ` NOT ${n}`).join('');
}

export interface SearchHit {
  page_id: number;
  page_namespace: number;
  page_title: string;
  page_len: number;
  page_touched: string;
  /** Snippet HTML with <span class="searchmatch"> highlights. */
  snippet: string;
  /** Title HTML with highlights. */
  titleHtml: string;
}

const OPEN = '\u0001';
const CLOSE = '\u0002';

function highlight(s: string): string {
  return escapeHtml(s).replaceAll(OPEN, '<span class="searchmatch">').replaceAll(CLOSE, '</span>');
}

/** Ranked results (titles weigh 10× the text) in the given namespaces, and the total count. */
export function searchText(match: string, opts: { namespaces: number[]; limit: number; offset: number }) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const ns = opts.namespaces.length ? opts.namespaces : [0];
    const nsList = ns.map(() => '?').join(', ');
    const where = `searchindex MATCH ? AND page_namespace IN (${nsList}) AND page_is_redirect = 0`;
    const [count, rows] = yield* db.batch<Record<string, unknown>>([
      db.prepare(`SELECT count(*) AS n FROM searchindex JOIN page ON page_id = searchindex.rowid WHERE ${where}`, match, ...ns),
      db.prepare(
        `SELECT page_id, page_namespace, page_title, page_len, page_touched,
           snippet(searchindex, 1, ?, ?, '…', 24) AS snip, highlight(searchindex, 0, ?, ?) AS title_hl
         FROM searchindex JOIN page ON page_id = searchindex.rowid
         WHERE ${where} ORDER BY bm25(searchindex, 10.0, 1.0), page_id LIMIT ? OFFSET ?`,
        OPEN,
        CLOSE,
        OPEN,
        CLOSE,
        match,
        ...ns,
        opts.limit,
        opts.offset,
      ),
    ]);
    return {
      total: Number(count.results[0]?.n ?? 0),
      hits: rows.results.map((r) => ({
        page_id: r.page_id as number,
        page_namespace: r.page_namespace as number,
        page_title: r.page_title as string,
        page_len: r.page_len as number,
        page_touched: r.page_touched as string,
        snippet: highlight(String(r.snip ?? '')),
        titleHtml: highlight(String(r.title_hl ?? '')),
      })),
    };
  });
}
