/**
 * Data access for D1. Every function takes the D1 binding so the code stays testable.
 */
import { getRedirectTarget } from './parser';
import type { TemplateSource } from './preprocessor';
import { NS, Title } from './title';
import { nowIso } from './time';

export type DB = D1Database;

export interface PageRow {
  page_id: number;
  page_namespace: number;
  page_title: string;
  page_is_redirect: number;
  page_is_new: number;
  page_latest: number;
  page_touched: string;
  page_len: number;
}

export interface RevisionRow {
  rev_id: number;
  rev_page: number;
  rev_actor: number;
  rev_timestamp: string;
  rev_comment: string;
  rev_minor_edit: number;
  rev_len: number;
  rev_parent_id: number;
  rev_sha1: string;
  rev_content?: string;
  actor_name: string;
  actor_user: number | null;
  parent_len?: number | null;
  page_namespace?: number;
  page_title?: string;
  page_latest?: number;
}

export interface UserRow {
  user_id: number;
  user_name: string;
  user_password: string;
  user_email: string | null;
  /** When the email address was confirmed (null = unconfirmed). */
  user_email_authenticated: string | null;
  /** JSON preferences (see userOptions in email.ts). */
  user_options: string;
  user_registration: string;
  user_editcount: number;
  user_touched: string;
}

const REV_FIELDS = `rev_id, rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, actor_name, actor_user`;

export async function getPage(db: DB, title: Title): Promise<PageRow | null> {
  if (!title.canExist) return null;
  return db.prepare('SELECT * FROM page WHERE page_namespace = ? AND page_title = ?').bind(title.ns, title.dbKey).first<PageRow>();
}

export async function getPageById(db: DB, id: number): Promise<PageRow | null> {
  return db.prepare('SELECT * FROM page WHERE page_id = ?').bind(id).first<PageRow>();
}

export async function getRevision(db: DB, revId: number, withContent = true): Promise<RevisionRow | null> {
  return db
    .prepare(
      `SELECT ${REV_FIELDS}${withContent ? ', rev_content' : ''}, page_namespace, page_title, page_latest
       FROM revision JOIN actor ON actor_id = rev_actor JOIN page ON page_id = rev_page WHERE rev_id = ?`,
    )
    .bind(revId)
    .first<RevisionRow>();
}

/** Previous / next revision of the same page. */
export async function getAdjacentRevisionId(db: DB, pageId: number, revId: number, dir: 'prev' | 'next'): Promise<number | null> {
  const row = await db
    .prepare(
      dir === 'prev'
        ? 'SELECT rev_id FROM revision WHERE rev_page = ? AND rev_id < ? ORDER BY rev_id DESC LIMIT 1'
        : 'SELECT rev_id FROM revision WHERE rev_page = ? AND rev_id > ? ORDER BY rev_id ASC LIMIT 1',
    )
    .bind(pageId, revId)
    .first<{ rev_id: number }>();
  return row?.rev_id ?? null;
}

/** Which of the given titles exist? Returns a set of Title.key values. */
export async function pagesExist(db: DB, titles: Title[]): Promise<Set<string>> {
  const result = new Set<string>();
  const real = titles.filter((t) => t.canExist);
  // D1 allows 100 bound parameters per statement.
  for (let i = 0; i < real.length; i += 45) {
    const chunk = real.slice(i, i + 45);
    const where = chunk.map(() => '(page_namespace = ? AND page_title = ?)').join(' OR ');
    const { results } = await db
      .prepare(`SELECT page_namespace, page_title FROM page WHERE ${where}`)
      .bind(...chunk.flatMap((t) => [t.ns, t.dbKey]))
      .all<{ page_namespace: number; page_title: string }>();
    for (const r of results) result.add(`${r.page_namespace}:${r.page_title}`);
  }
  return result;
}

/**
 * The latest wikitext of each page, for template transclusion, keyed by the requested
 * Title.key. Redirects are followed once (MediaWiki transcludes the target); missing pages and
 * double redirects map to null.
 */
export async function getPageTexts(db: DB, titles: Title[]): Promise<Map<string, TemplateSource | null>> {
  const load = async (list: Title[]) => {
    const found = new Map<string, { text: string; redirect: boolean }>();
    const real = list.filter((t) => t.canExist);
    for (let i = 0; i < real.length; i += 45) {
      const chunk = real.slice(i, i + 45);
      const where = chunk.map(() => '(page_namespace = ? AND page_title = ?)').join(' OR ');
      const { results } = await db
        .prepare(
          `SELECT page_namespace, page_title, page_is_redirect, rev_content FROM page
           JOIN revision ON rev_id = page_latest WHERE ${where}`,
        )
        .bind(...chunk.flatMap((t) => [t.ns, t.dbKey]))
        .all<{ page_namespace: number; page_title: string; page_is_redirect: number; rev_content: string | null }>();
      for (const r of results) {
        found.set(`${r.page_namespace}:${r.page_title}`, { text: r.rev_content ?? '', redirect: !!r.page_is_redirect });
      }
    }
    return found;
  };

  const out = new Map<string, TemplateSource | null>();
  const first = await load(titles);
  const redirects: [Title, Title][] = [];
  for (const t of titles) {
    const row = first.get(t.key);
    const target = row?.redirect ? getRedirectTarget(row.text) : null;
    if (!row) out.set(t.key, null);
    else if (target && target.canExist && !target.equals(t)) redirects.push([t, target]);
    else out.set(t.key, { title: t, text: row.text });
  }
  if (redirects.length) {
    const second = await load(redirects.map(([, target]) => target));
    for (const [t, target] of redirects) {
      const row = second.get(target.key);
      out.set(t.key, row && !row.redirect ? { title: Title.make(target.ns, target.dbKey), text: row.text } : null);
    }
  }
  return out;
}

export async function getOrCreateActor(db: DB, userId: number | null, name: string): Promise<number> {
  const existing = await db
    .prepare(userId ? 'SELECT actor_id FROM actor WHERE actor_user = ?' : 'SELECT actor_id FROM actor WHERE actor_name = ? AND actor_user IS NULL')
    .bind(userId ?? name)
    .first<{ actor_id: number }>();
  if (existing) return existing.actor_id;
  const row = await db
    .prepare('INSERT INTO actor (actor_user, actor_name) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING actor_id')
    .bind(userId, name)
    .first<{ actor_id: number }>();
  if (row) return row.actor_id;
  const again = await db.prepare('SELECT actor_id FROM actor WHERE actor_name = ?').bind(name).first<{ actor_id: number }>();
  if (!again) throw new Error(`Could not create actor for ${name}`);
  return again.actor_id;
}

export async function getActorByName(db: DB, name: string): Promise<{ actor_id: number; actor_user: number | null; actor_name: string } | null> {
  return db.prepare('SELECT * FROM actor WHERE actor_name = ?').bind(name).first();
}

export async function sha1Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type SaveResult = { status: 'saved'; revId: number; pageId: number; created: boolean } | { status: 'nochange' } | { status: 'conflict' };

/**
 * Save a new revision atomically. `baseRevId` is the page_latest the editor started from (0 for a
 * new page); if someone else saved in between, nothing is written and 'conflict' is returned.
 */
export async function saveRevision(
  db: DB,
  opts: { title: Title; text: string; summary: string; minor: boolean; actorId: number; userId: number | null; baseRevId: number; isRedirect: boolean },
): Promise<SaveResult> {
  const { title, text } = opts;
  const now = nowIso();
  const len = byteLength(text);
  const sha1 = await sha1Hex(text);

  if (opts.baseRevId) {
    const base = await db.prepare('SELECT rev_sha1 FROM revision WHERE rev_id = ?').bind(opts.baseRevId).first<{ rev_sha1: string }>();
    const page = await getPage(db, title);
    if (page && page.page_latest === opts.baseRevId && base?.rev_sha1 === sha1) return { status: 'nochange' };
  }

  // Only a new page gets a page row: saving on top of a revision of a page that has since been
  // deleted must fail as a conflict, not recreate an empty page.
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO page (page_namespace, page_title, page_is_redirect, page_is_new, page_latest, page_touched, page_len)
         SELECT ?, ?, 0, 1, 0, ?, 0 WHERE ? = 0 ON CONFLICT (page_namespace, page_title) DO NOTHING`,
      )
      .bind(title.ns, title.dbKey, now, opts.baseRevId),
    db
      .prepare(
        `INSERT INTO revision (rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
         SELECT page_id, ?, ?, ?, ?, ?, page_latest, ?, ? FROM page
         WHERE page_namespace = ? AND page_title = ? AND page_latest = ?`,
      )
      .bind(opts.actorId, now, opts.summary.slice(0, 500), opts.minor ? 1 : 0, len, sha1, text, title.ns, title.dbKey, opts.baseRevId),
    db
      .prepare(
        `UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page.page_id),
           page_touched = ?, page_len = ?, page_is_redirect = ?, page_is_new = (page_latest = 0)
         WHERE page_namespace = ? AND page_title = ? AND page_latest = ?
           AND EXISTS (SELECT 1 FROM revision WHERE rev_page = page.page_id AND rev_id > page.page_latest)`,
      )
      .bind(now, len, opts.isRedirect ? 1 : 0, title.ns, title.dbKey, opts.baseRevId),
  ]);
  if (!results[1].meta.changes) return { status: 'conflict' };
  const page = await getPage(db, title);
  if (opts.userId) {
    await db.prepare('UPDATE user SET user_editcount = user_editcount + 1 WHERE user_id = ?').bind(opts.userId).run();
  }
  return { status: 'saved', revId: page!.page_latest, pageId: page!.page_id, created: opts.baseRevId === 0 };
}

export interface HistoryRow extends RevisionRow {
  parent_len: number | null;
}

export async function getHistory(db: DB, pageId: number, limit: number, before?: number): Promise<HistoryRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ${REV_FIELDS.replace(/rev_/g, 'r.rev_')}, p.rev_len AS parent_len
       FROM revision r JOIN actor ON actor_id = r.rev_actor LEFT JOIN revision p ON p.rev_id = r.rev_parent_id
       WHERE r.rev_page = ? ${before ? 'AND r.rev_id < ?' : ''} ORDER BY r.rev_id DESC LIMIT ?`,
    )
    .bind(...(before ? [pageId, before, limit] : [pageId, limit]))
    .all<HistoryRow>();
  return results;
}

export interface ChangeRow extends HistoryRow {
  page_namespace: number;
  page_title: string;
  page_latest: number;
  /** Watchlist only: first unseen edit time, if any. */
  wl_notificationtimestamp?: string | null;
}

export async function getRecentChanges(
  db: DB,
  opts: { limit: number; days: number; hideMinor?: boolean; namespace?: number | null; actorId?: number; before?: number; watcher?: number },
): Promise<ChangeRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  // Special:Watchlist: only pages the user watches.
  const watchJoin = opts.watcher ? 'JOIN watchlist ON wl_user = ? AND wl_namespace = page_namespace AND wl_title = page_title' : '';
  if (opts.watcher) params.push(opts.watcher);
  if (opts.actorId) {
    where.push('r.rev_actor = ?');
    params.push(opts.actorId);
  } else {
    where.push('r.rev_timestamp >= ?');
    params.push(new Date(Date.now() - opts.days * 86400_000).toISOString());
  }
  if (opts.hideMinor) where.push('r.rev_minor_edit = 0');
  if (opts.namespace !== undefined && opts.namespace !== null) {
    where.push('page_namespace = ?');
    params.push(opts.namespace);
  }
  if (opts.before) {
    where.push('r.rev_id < ?');
    params.push(opts.before);
  }
  params.push(opts.limit);
  const { results } = await db
    .prepare(
      `SELECT ${REV_FIELDS.replace(/rev_/g, 'r.rev_')}, p.rev_len AS parent_len, page_namespace, page_title, page_latest
         ${opts.watcher ? ', wl_notificationtimestamp' : ''}
       FROM revision r JOIN actor ON actor_id = r.rev_actor JOIN page ON page_id = r.rev_page ${watchJoin}
       LEFT JOIN revision p ON p.rev_id = r.rev_parent_id
       WHERE ${where.join(' AND ')} ORDER BY r.rev_id DESC LIMIT ?`,
    )
    .bind(...params)
    .all<ChangeRow>();
  return results;
}

export async function getAllPages(db: DB, ns: number, from: string, limit: number, hideRedirects: boolean) {
  const { results } = await db
    .prepare(
      `SELECT page_namespace, page_title, page_is_redirect FROM page
       WHERE page_namespace = ? AND page_title >= ? ${hideRedirects ? 'AND page_is_redirect = 0' : ''}
       ORDER BY page_title LIMIT ?`,
    )
    .bind(ns, from, limit + 1)
    .all<{ page_namespace: number; page_title: string; page_is_redirect: number }>();
  return results;
}

export async function getRandomPage(db: DB, ns = NS.MAIN): Promise<PageRow | null> {
  return db.prepare('SELECT * FROM page WHERE page_namespace = ? AND page_is_redirect = 0 ORDER BY random() LIMIT 1').bind(ns).first<PageRow>();
}

// ---- Users ----------------------------------------------------------------------------------

export async function getUserByName(db: DB, name: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM user WHERE user_name = ?').bind(name).first<UserRow>();
}

export async function getUserById(db: DB, id: number): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM user WHERE user_id = ?').bind(id).first<UserRow>();
}

export async function getUserGroups(db: DB, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT ug_group FROM user_groups WHERE ug_user = ? AND (ug_expiry IS NULL OR ug_expiry > ?)')
    .bind(userId, nowIso())
    .all<{ ug_group: string }>();
  return results.map((r) => r.ug_group);
}

export async function countUsers(db: DB): Promise<number> {
  const row = await db.prepare('SELECT count(*) AS n FROM user').first<{ n: number }>();
  return row?.n ?? 0;
}

export async function listUsers(db: DB, from: string, limit: number, group?: string) {
  const { results } = await db
    .prepare(
      `SELECT user_id, user_name, user_editcount, user_registration,
         (SELECT group_concat(ug_group, ',') FROM user_groups WHERE ug_user = user_id) AS groups
       FROM user WHERE user_name >= ? ${group ? 'AND user_id IN (SELECT ug_user FROM user_groups WHERE ug_group = ?)' : ''}
       ORDER BY user_name LIMIT ?`,
    )
    .bind(...(group ? [from, group, limit + 1] : [from, limit + 1]))
    .all<{ user_id: number; user_name: string; user_editcount: number; user_registration: string; groups: string | null }>();
  return results;
}

// ---- Logging --------------------------------------------------------------------------------

export function logStatement(
  db: DB,
  entry: { type: string; action: string; actorId: number; title: Title; comment: string; params?: Record<string, unknown> },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO logging (log_type, log_action, log_timestamp, log_actor, log_namespace, log_title, log_comment, log_params)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      entry.type,
      entry.action,
      nowIso(),
      entry.actorId,
      entry.title.ns,
      entry.title.dbKey,
      entry.comment.slice(0, 500),
      JSON.stringify(entry.params ?? {}),
    );
}

export interface LogRow {
  log_id: number;
  log_type: string;
  log_action: string;
  log_timestamp: string;
  log_namespace: number;
  log_title: string;
  log_comment: string;
  log_params: string;
  actor_name: string;
  actor_user: number | null;
}

export async function getLogs(
  db: DB,
  opts: { type?: string | string[]; performer?: number; title?: Title; limit: number; before?: number },
): Promise<LogRow[]> {
  const where: string[] = ['1 = 1'];
  const params: unknown[] = [];
  const types = typeof opts.type === 'string' ? [opts.type] : (opts.type ?? []);
  if (types.length) {
    where.push(`log_type IN (${types.map(() => '?').join(', ')})`);
    params.push(...types);
  }
  if (opts.performer) {
    where.push('log_actor = ?');
    params.push(opts.performer);
  }
  if (opts.title) {
    where.push('log_namespace = ? AND log_title = ?');
    params.push(opts.title.ns, opts.title.dbKey);
  }
  if (opts.before) {
    where.push('log_id < ?');
    params.push(opts.before);
  }
  params.push(opts.limit);
  const { results } = await db
    .prepare(
      `SELECT logging.*, actor_name, actor_user FROM logging JOIN actor ON actor_id = log_actor
       WHERE ${where.join(' AND ')} ORDER BY log_id DESC LIMIT ?`,
    )
    .bind(...params)
    .all<LogRow>();
  return results;
}

// ---- Protection -----------------------------------------------------------------------------

export interface Restriction {
  level: string;
  expiry: string | null;
}

/** Protection of an existing page for one action ('edit' or 'move'). */
export async function getRestriction(db: DB, pageId: number, type: 'edit' | 'move'): Promise<Restriction | null> {
  return (
    (await db
      .prepare(
        `SELECT pr_level AS level, pr_expiry AS expiry FROM page_restrictions WHERE pr_page = ? AND pr_type = ? AND (pr_expiry IS NULL OR pr_expiry > ?)`,
      )
      .bind(pageId, type, nowIso())
      .first<Restriction>()) ?? null
  );
}

/** Current edit protection for a title (existing page or protected missing title). */
export async function getEditRestriction(db: DB, title: Title, page: PageRow | null): Promise<Restriction | null> {
  const now = nowIso();
  if (page) {
    const r = await db
      .prepare(
        `SELECT pr_level AS level, pr_expiry AS expiry FROM page_restrictions WHERE pr_page = ? AND pr_type = 'edit' AND (pr_expiry IS NULL OR pr_expiry > ?)`,
      )
      .bind(page.page_id, now)
      .first<Restriction>();
    return r ?? null;
  }
  const r = await db
    .prepare(
      `SELECT pt_level AS level, pt_expiry AS expiry FROM protected_titles WHERE pt_namespace = ? AND pt_title = ? AND (pt_expiry IS NULL OR pt_expiry > ?)`,
    )
    .bind(title.ns, title.dbKey, now)
    .first<Restriction>();
  return r ?? null;
}

export async function getProtectedPages(db: DB, limit: number) {
  const now = nowIso();
  const { results } = await db
    .prepare(
      `SELECT page_namespace AS ns, page_title AS title, pr_level AS level, pr_expiry AS expiry, 1 AS page_exists
         FROM page_restrictions JOIN page ON page_id = pr_page WHERE pr_type = 'edit' AND (pr_expiry IS NULL OR pr_expiry > ?)
       UNION ALL
       SELECT pt_namespace, pt_title, pt_level, pt_expiry, 0 FROM protected_titles WHERE pt_expiry IS NULL OR pt_expiry > ?
       ORDER BY 1, 2 LIMIT ?`,
    )
    .bind(now, now, limit)
    .all<{ ns: number; title: string; level: string; expiry: string | null; page_exists: number }>();
  return results;
}

// ---- Blocks ---------------------------------------------------------------------------------

export interface BlockRow {
  bl_id: number;
  bl_user: number | null;
  bl_address: string | null;
  bl_reason: string;
  bl_timestamp: string;
  bl_expiry: string | null;
  bl_create_account: number;
  by_name: string;
  target_name: string | null;
}

export async function getActiveBlock(db: DB, userId: number | null, ip: string | null): Promise<BlockRow | null> {
  return db
    .prepare(
      `SELECT block.*, a.actor_name AS by_name, user_name AS target_name FROM block
       JOIN actor a ON a.actor_id = bl_by_actor LEFT JOIN user ON user_id = bl_user
       WHERE (bl_user = ? OR bl_address = ?) AND (bl_expiry IS NULL OR bl_expiry > ?)
       ORDER BY bl_id DESC LIMIT 1`,
    )
    .bind(userId ?? -1, ip ?? '', nowIso())
    .first<BlockRow>();
}

export async function listBlocks(db: DB, limit: number): Promise<BlockRow[]> {
  const { results } = await db
    .prepare(
      `SELECT block.*, a.actor_name AS by_name, user_name AS target_name FROM block
       JOIN actor a ON a.actor_id = bl_by_actor LEFT JOIN user ON user_id = bl_user
       WHERE bl_expiry IS NULL OR bl_expiry > ? ORDER BY bl_id DESC LIMIT ?`,
    )
    .bind(nowIso(), limit)
    .all<BlockRow>();
  return results;
}

// ---- Guards ---------------------------------------------------------------------------------

/**
 * A statement that makes a D1 batch fail (and so roll back entirely) unless `condition` holds
 * when the batch runs. json() of an invalid string raises an error, which is the only way to abort
 * from plain SQL outside a trigger.
 */
export function assertStatement(db: DB, condition: string, ...binds: unknown[]): D1PreparedStatement {
  return db.prepare(`SELECT json(CASE WHEN ${condition} THEN '1' ELSE 'guard failed' END)`).bind(...binds);
}

export function isAssertFailure(e: unknown): boolean {
  return /malformed JSON/i.test(String((e as Error)?.message ?? e));
}

// ---- Archive (deleted revisions) ------------------------------------------------------------

export interface ArchiveRow {
  ar_rev_id: number;
  ar_page_id: number;
  ar_actor: number;
  ar_timestamp: string;
  ar_comment: string;
  ar_minor_edit: number;
  ar_len: number;
  ar_parent_id: number;
  ar_content?: string;
  actor_name: string;
  actor_user: number | null;
}

export async function countArchived(db: DB, title: Title): Promise<number> {
  if (!title.canExist) return 0;
  const row = await db.prepare('SELECT count(*) AS n FROM archive WHERE ar_namespace = ? AND ar_title = ?').bind(title.ns, title.dbKey).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function getArchivedRevisions(db: DB, title: Title, limit = 500): Promise<ArchiveRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ar_rev_id, ar_page_id, ar_actor, ar_timestamp, ar_comment, ar_minor_edit, ar_len, ar_parent_id, actor_name, actor_user
       FROM archive JOIN actor ON actor_id = ar_actor WHERE ar_namespace = ? AND ar_title = ? ORDER BY ar_rev_id DESC LIMIT ?`,
    )
    .bind(title.ns, title.dbKey, limit)
    .all<ArchiveRow>();
  return results;
}

export async function getArchivedRevision(db: DB, title: Title, revId: number): Promise<ArchiveRow | null> {
  return db
    .prepare(
      `SELECT archive.*, actor_name, actor_user FROM archive JOIN actor ON actor_id = ar_actor
       WHERE ar_namespace = ? AND ar_title = ? AND ar_rev_id = ?`,
    )
    .bind(title.ns, title.dbKey, revId)
    .first<ArchiveRow>();
}

/** Titles with deleted revisions (Special:Undelete), optionally starting with `prefix`. */
export async function listArchivedTitles(db: DB, prefix: string, limit: number) {
  const like = prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const { results } = await db
    .prepare(
      `SELECT ar_namespace, ar_title, count(*) AS n FROM archive WHERE ar_title LIKE ? ESCAPE '\\'
       GROUP BY ar_namespace, ar_title ORDER BY ar_namespace, ar_title LIMIT ?`,
    )
    .bind(like, limit)
    .all<{ ar_namespace: number; ar_title: string; n: number }>();
  return results;
}
