/**
 * Parser cache (MediaWiki's ParserCache): the rendered HTML of each page's latest revision.
 *
 * An entry is used only while the page's page_latest and page_touched are what they were when it
 * was rendered. Anything that changes how a page renders without editing it "touches" the page:
 *  - saving a page touches every page that transcludes it (templatelinks, nested included);
 *  - creating a page touches every page that links to it, so red links turn blue.
 * Output that depends on the time ({{CURRENTYEAR}}, {{#time:}}) expires after an hour.
 */
import type { DB, PageRow } from './db';
import type { Heading, ParseOutput } from './parser';
import { nowIso } from './time';
import { NS, type Title } from './title';

/** D1 rows are limited to 2 MB; very large pages are simply not cached. */
const MAX_ENTRY = 1_500_000;

export interface CachedOutput {
  html: string;
  headings: Heading[];
  /** Category DB keys. */
  categories: string[];
  /** When it was rendered. */
  time: string;
}

export async function getParserCache(db: DB, page: PageRow): Promise<CachedOutput | null> {
  const row = await db
    .prepare(
      `SELECT pc_data, pc_time FROM parser_cache
       WHERE pc_page = ? AND pc_rev = ? AND pc_touched = ? AND (pc_expiry IS NULL OR pc_expiry > ?)`,
    )
    .bind(page.page_id, page.page_latest, page.page_touched, nowIso())
    .first<{ pc_data: string; pc_time: string }>();
  if (!row) return null;
  try {
    return { ...(JSON.parse(row.pc_data) as Omit<CachedOutput, 'time'>), time: row.pc_time };
  } catch {
    return null;
  }
}

/** Store the output of `revId`. `touched` must be the page_touched read before rendering. */
export async function saveParserCache(db: DB, pageId: number, revId: number, touched: string, out: ParseOutput): Promise<void> {
  const data = JSON.stringify({ html: out.html, headings: out.headings, categories: out.categories.map((c) => c.dbKey) });
  if (data.length > MAX_ENTRY) return;
  const now = new Date();
  const expiry = out.cacheExpiry ? new Date(now.getTime() + out.cacheExpiry * 1000).toISOString() : null;
  // Only store it if the revision is still the latest one.
  await db
    .prepare(
      `INSERT OR REPLACE INTO parser_cache (pc_page, pc_rev, pc_touched, pc_time, pc_expiry, pc_data)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM page WHERE page_id = ? AND page_latest = ?)`,
    )
    .bind(pageId, revId, touched, now.toISOString(), expiry, data, pageId, revId)
    .run();
}

export async function purgeParserCache(db: DB, pageId: number): Promise<void> {
  await db.prepare('DELETE FROM parser_cache WHERE pc_page = ?').bind(pageId).run();
}

/**
 * Touch the pages whose rendering depends on `title`: those that transclude it and, when it was
 * created or deleted, those that link to it (blue/red links, {{#ifexist:}}) or redirect to it.
 */
export function touchBacklinksStatements(db: DB, title: Title, existenceChanged: boolean): D1PreparedStatement[] {
  const now = nowIso();
  const stmts = [
    db
      .prepare('UPDATE page SET page_touched = ? WHERE page_id IN (SELECT tl_from FROM templatelinks WHERE tl_namespace = ? AND tl_title = ?)')
      .bind(now, title.ns, title.dbKey),
  ];
  if (existenceChanged) {
    stmts.push(
      db
        .prepare('UPDATE page SET page_touched = ? WHERE page_id IN (SELECT pl_from FROM pagelinks WHERE pl_namespace = ? AND pl_title = ?)')
        .bind(now, title.ns, title.dbKey),
    );
    // A file page coming or going makes the file appear or disappear where it's used.
    if (title.ns === NS.FILE) {
      stmts.push(db.prepare('UPDATE page SET page_touched = ? WHERE page_id IN (SELECT il_from FROM imagelinks WHERE il_to = ?)').bind(now, title.dbKey));
    }
  }
  return stmts;
}
