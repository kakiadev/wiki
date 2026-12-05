/**
 * Data access for D1. Queries are effects that need the Database service; functions that only
 * build statements (for a batch) take the service as an argument.
 */
import { Effect, Option } from 'effect';
import { getRedirectTarget } from './parser';
import { Database, type DatabaseShape } from './services/Database';
import type { DatabaseError } from './services/errors';
import { ConcurrentChange, EditConflict } from './errors';
import type { TemplateSource } from './preprocessor';
import { NS, Title } from './title';
import { nowIso } from './time';

export type DB = DatabaseShape;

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

export function getPage(title: Title) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!title.canExist) return Option.none<PageRow>();
    return yield* db.first<PageRow>('SELECT * FROM page WHERE page_namespace = ? AND page_title = ?', title.ns, title.dbKey);
  });
}

export function getPageById(id: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<PageRow>('SELECT * FROM page WHERE page_id = ?', id);
  });
}

export function getRevision(revId: number, withContent = true) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<RevisionRow>(
      `SELECT ${REV_FIELDS}${withContent ? ', rev_content' : ''}, page_namespace, page_title, page_latest
       FROM revision JOIN actor ON actor_id = rev_actor JOIN page ON page_id = rev_page WHERE rev_id = ?`,
      revId,
    );
  });
}

/** Previous / next revision of the same page. */
export function getAdjacentRevisionId(pageId: number, revId: number, dir: 'prev' | 'next') {
  return Effect.gen(function* () {
    const db = yield* Database;
    const row = yield* db.first<{ rev_id: number }>(
      dir === 'prev'
        ? 'SELECT rev_id FROM revision WHERE rev_page = ? AND rev_id < ? ORDER BY rev_id DESC LIMIT 1'
        : 'SELECT rev_id FROM revision WHERE rev_page = ? AND rev_id > ? ORDER BY rev_id ASC LIMIT 1',
      pageId,
      revId,
    );
    return Option.map(row, (r) => r.rev_id);
  });
}

/** Which of the given titles exist? Returns a set of Title.key values. */
export function pagesExist(titles: Title[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const result = new Set<string>();
    const real = titles.filter((t) => t.canExist);
    // D1 allows 100 bound parameters per statement.
    for (let i = 0; i < real.length; i += 45) {
      const chunk = real.slice(i, i + 45);
      const where = chunk.map(() => '(page_namespace = ? AND page_title = ?)').join(' OR ');
      const results = yield* db.all<{ page_namespace: number; page_title: string }>(
        `SELECT page_namespace, page_title FROM page WHERE ${where}`,
        ...chunk.flatMap((t) => [t.ns, t.dbKey]),
      );
      for (const r of results) result.add(`${r.page_namespace}:${r.page_title}`);
    }
    return result;
  });
}

/**
 * The latest wikitext of each page, for template transclusion, keyed by the requested
 * Title.key. Redirects are followed once (MediaWiki transcludes the target); missing pages and
 * double redirects map to null.
 */
export function getPageTexts(titles: Title[]) {
  return Effect.gen(function* () {
    const load = (list: Title[]) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const found = new Map<string, { text: string; redirect: boolean }>();
        const real = list.filter((t) => t.canExist);
        for (let i = 0; i < real.length; i += 45) {
          const chunk = real.slice(i, i + 45);
          const where = chunk.map(() => '(page_namespace = ? AND page_title = ?)').join(' OR ');
          const results = yield* db.all<{ page_namespace: number; page_title: string; page_is_redirect: number; rev_content: string | null }>(
            `SELECT page_namespace, page_title, page_is_redirect, rev_content FROM page
           JOIN revision ON rev_id = page_latest WHERE ${where}`,
            ...chunk.flatMap((t) => [t.ns, t.dbKey]),
          );
          for (const r of results) {
            found.set(`${r.page_namespace}:${r.page_title}`, { text: r.rev_content ?? '', redirect: !!r.page_is_redirect });
          }
        }
        return found;
      });

    const out = new Map<string, TemplateSource | null>();
    const first = yield* load(titles);
    const redirects: [Title, Title][] = [];
    for (const t of titles) {
      const row = first.get(t.key);
      const target = row?.redirect ? getRedirectTarget(row.text) : null;
      if (!row) out.set(t.key, null);
      else if (target && target.canExist && !target.equals(t)) redirects.push([t, target]);
      else out.set(t.key, { title: t, text: row.text });
    }
    if (redirects.length) {
      const second = yield* load(redirects.map(([, target]) => target));
      for (const [t, target] of redirects) {
        const row = second.get(target.key);
        out.set(t.key, row && !row.redirect ? { title: Title.make(target.ns, target.dbKey), text: row.text } : null);
      }
    }
    return out;
  });
}

export function getOrCreateActor(userId: number | null, name: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const existing = yield* db.first<{ actor_id: number }>(
      userId ? 'SELECT actor_id FROM actor WHERE actor_user = ?' : 'SELECT actor_id FROM actor WHERE actor_name = ? AND actor_user IS NULL',
      userId ?? name,
    );
    if (Option.isSome(existing)) return existing.value.actor_id;
    const row = yield* db.first<{ actor_id: number }>(
      'INSERT INTO actor (actor_user, actor_name) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING actor_id',
      userId,
      name,
    );
    if (Option.isSome(row)) return row.value.actor_id;
    const again = yield* db.first<{ actor_id: number }>('SELECT actor_id FROM actor WHERE actor_name = ?', name);
    if (Option.isNone(again)) return yield* Effect.die(new Error(`Could not create actor for ${name}`));
    return again.value.actor_id;
  });
}

export function getActorByName(name: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<{ actor_id: number; actor_user: number | null; actor_name: string }>('SELECT * FROM actor WHERE actor_name = ?', name);
  });
}

export function sha1Hex(text: string) {
  return Effect.gen(function* () {
    const buf = yield* Effect.promise(() => crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  });
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type SaveResult = { status: 'saved'; revId: number; pageId: number; created: boolean } | { status: 'nochange' };

/**
 * Save a new revision atomically. `baseRevId` is the page_latest the editor started from (0 for a
 * new page); if someone else saved in between, nothing is written and it fails with EditConflict.
 */
export function saveRevision(opts: {
  title: Title;
  text: string;
  summary: string;
  minor: boolean;
  actorId: number;
  userId: number | null;
  baseRevId: number;
  isRedirect: boolean;
}): Effect.Effect<SaveResult, EditConflict | DatabaseError, Database> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { title, text } = opts;
    const now = nowIso();
    const len = byteLength(text);
    const sha1 = yield* sha1Hex(text);

    if (opts.baseRevId) {
      const base = yield* db.first<{ rev_sha1: string }>('SELECT rev_sha1 FROM revision WHERE rev_id = ?', opts.baseRevId);
      const page = yield* getPage(title);
      const unchanged = Option.isSome(page) && page.value.page_latest === opts.baseRevId && Option.isSome(base) && base.value.rev_sha1 === sha1;
      if (unchanged) return { status: 'nochange' } as const;
    }

    // Only a new page gets a page row: saving on top of a revision of a page that has since been
    // deleted must fail as a conflict, not recreate an empty page.
    const results = yield* db.batch([
      db.prepare(
        `INSERT INTO page (page_namespace, page_title, page_is_redirect, page_is_new, page_latest, page_touched, page_len)
         SELECT ?, ?, 0, 1, 0, ?, 0 WHERE ? = 0 ON CONFLICT (page_namespace, page_title) DO NOTHING`,
        title.ns,
        title.dbKey,
        now,
        opts.baseRevId,
      ),
      db.prepare(
        `INSERT INTO revision (rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
         SELECT page_id, ?, ?, ?, ?, ?, page_latest, ?, ? FROM page
         WHERE page_namespace = ? AND page_title = ? AND page_latest = ?`,
        opts.actorId,
        now,
        opts.summary.slice(0, 500),
        opts.minor ? 1 : 0,
        len,
        sha1,
        text,
        title.ns,
        title.dbKey,
        opts.baseRevId,
      ),
      db.prepare(
        `UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page.page_id),
           page_touched = ?, page_len = ?, page_is_redirect = ?, page_is_new = (page_latest = 0)
         WHERE page_namespace = ? AND page_title = ? AND page_latest = ?
           AND EXISTS (SELECT 1 FROM revision WHERE rev_page = page.page_id AND rev_id > page.page_latest)`,
        now,
        len,
        opts.isRedirect ? 1 : 0,
        title.ns,
        title.dbKey,
        opts.baseRevId,
      ),
    ]);
    if (!results[1].meta.changes) return yield* new EditConflict({ title: title.prefixedText, baseRevId: opts.baseRevId });
    const page = yield* getPage(title).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);
    if (opts.userId) {
      yield* db.run('UPDATE user SET user_editcount = user_editcount + 1 WHERE user_id = ?', opts.userId);
    }
    return { status: 'saved', revId: page.page_latest, pageId: page.page_id, created: opts.baseRevId === 0 } as const;
  });
}

export interface HistoryRow extends RevisionRow {
  parent_len: number | null;
}

export function getHistory(pageId: number, limit: number, before?: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<HistoryRow>(
      `SELECT ${REV_FIELDS.replace(/rev_/g, 'r.rev_')}, p.rev_len AS parent_len
       FROM revision r JOIN actor ON actor_id = r.rev_actor LEFT JOIN revision p ON p.rev_id = r.rev_parent_id
       WHERE r.rev_page = ? ${before ? 'AND r.rev_id < ?' : ''} ORDER BY r.rev_id DESC LIMIT ?`,
      ...(before ? [pageId, before, limit] : [pageId, limit]),
    );
    return results;
  });
}

export interface ChangeRow extends HistoryRow {
  page_namespace: number;
  page_title: string;
  page_latest: number;
  /** Watchlist only: first unseen edit time, if any. */
  wl_notificationtimestamp?: string | null;
}

export function getRecentChanges(opts: {
  limit: number;
  days: number;
  hideMinor?: boolean;
  namespace?: number | null;
  actorId?: number;
  before?: number;
  watcher?: number;
}) {
  return Effect.gen(function* () {
    const db = yield* Database;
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
    const results = yield* db.all<ChangeRow>(
      `SELECT ${REV_FIELDS.replace(/rev_/g, 'r.rev_')}, p.rev_len AS parent_len, page_namespace, page_title, page_latest
         ${opts.watcher ? ', wl_notificationtimestamp' : ''}
       FROM revision r JOIN actor ON actor_id = r.rev_actor JOIN page ON page_id = r.rev_page ${watchJoin}
       LEFT JOIN revision p ON p.rev_id = r.rev_parent_id
       WHERE ${where.join(' AND ')} ORDER BY r.rev_id DESC LIMIT ?`,
      ...params,
    );
    return results;
  });
}

export function getAllPages(ns: number, from: string, limit: number, hideRedirects: boolean) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ page_namespace: number; page_title: string; page_is_redirect: number }>(
      `SELECT page_namespace, page_title, page_is_redirect FROM page
       WHERE page_namespace = ? AND page_title >= ? ${hideRedirects ? 'AND page_is_redirect = 0' : ''}
       ORDER BY page_title LIMIT ?`,
      ns,
      from,
      limit + 1,
    );
    return results;
  });
}

export function getRandomPage(ns = NS.MAIN) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<PageRow>('SELECT * FROM page WHERE page_namespace = ? AND page_is_redirect = 0 ORDER BY random() LIMIT 1', ns);
  });
}

// ---- Users ----------------------------------------------------------------------------------

export function getUserByName(name: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<UserRow>('SELECT * FROM user WHERE user_name = ?', name);
  });
}

export function getUserById(id: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<UserRow>('SELECT * FROM user WHERE user_id = ?', id);
  });
}

export function getUserGroups(userId: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ ug_group: string }>(
      'SELECT ug_group FROM user_groups WHERE ug_user = ? AND (ug_expiry IS NULL OR ug_expiry > ?)',
      userId,
      nowIso(),
    );
    return results.map((r) => r.ug_group);
  });
}

export function countUsers() {
  return Effect.gen(function* () {
    const db = yield* Database;
    const row = yield* db.first<{ n: number }>('SELECT count(*) AS n FROM user');
    return Option.match(row, { onNone: () => 0, onSome: (r) => r.n });
  });
}

export function listUsers(from: string, limit: number, group?: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ user_id: number; user_name: string; user_editcount: number; user_registration: string; groups: string | null }>(
      `SELECT user_id, user_name, user_editcount, user_registration,
         (SELECT group_concat(ug_group, ',') FROM user_groups WHERE ug_user = user_id) AS groups
       FROM user WHERE user_name >= ? ${group ? 'AND user_id IN (SELECT ug_user FROM user_groups WHERE ug_group = ?)' : ''}
       ORDER BY user_name LIMIT ?`,
      ...(group ? [from, group, limit + 1] : [from, limit + 1]),
    );
    return results;
  });
}

// ---- Logging --------------------------------------------------------------------------------

export function logStatement(
  db: DB,
  entry: { type: string; action: string; actorId: number; title: Title; comment: string; params?: Record<string, unknown> },
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO logging (log_type, log_action, log_timestamp, log_actor, log_namespace, log_title, log_comment, log_params)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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

export function getLogs(opts: { type?: string | string[]; performer?: number; title?: Title; limit: number; before?: number }) {
  return Effect.gen(function* () {
    const db = yield* Database;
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
    const results = yield* db.all<LogRow>(
      `SELECT logging.*, actor_name, actor_user FROM logging JOIN actor ON actor_id = log_actor
       WHERE ${where.join(' AND ')} ORDER BY log_id DESC LIMIT ?`,
      ...params,
    );
    return results;
  });
}

// ---- Protection -----------------------------------------------------------------------------

export interface Restriction {
  level: string;
  expiry: string | null;
}

/** Protection of an existing page for one action ('edit' or 'move'). */
export function getRestriction(pageId: number, type: 'edit' | 'move') {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<Restriction>(
      `SELECT pr_level AS level, pr_expiry AS expiry FROM page_restrictions WHERE pr_page = ? AND pr_type = ? AND (pr_expiry IS NULL OR pr_expiry > ?)`,
      pageId,
      type,
      nowIso(),
    );
  });
}

/** Current edit protection for a title (existing page or protected missing title). */
export function getEditRestriction(title: Title, page: PageRow | null) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const now = nowIso();
    if (page) {
      return yield* db.first<Restriction>(
        `SELECT pr_level AS level, pr_expiry AS expiry FROM page_restrictions WHERE pr_page = ? AND pr_type = 'edit' AND (pr_expiry IS NULL OR pr_expiry > ?)`,
        page.page_id,
        now,
      );
    }
    return yield* db.first<Restriction>(
      `SELECT pt_level AS level, pt_expiry AS expiry FROM protected_titles WHERE pt_namespace = ? AND pt_title = ? AND (pt_expiry IS NULL OR pt_expiry > ?)`,
      title.ns,
      title.dbKey,
      now,
    );
  });
}

export function getProtectedPages(limit: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const now = nowIso();
    const results = yield* db.all<{ ns: number; title: string; level: string; expiry: string | null; page_exists: number }>(
      `SELECT page_namespace AS ns, page_title AS title, pr_level AS level, pr_expiry AS expiry, 1 AS page_exists
         FROM page_restrictions JOIN page ON page_id = pr_page WHERE pr_type = 'edit' AND (pr_expiry IS NULL OR pr_expiry > ?)
       UNION ALL
       SELECT pt_namespace, pt_title, pt_level, pt_expiry, 0 FROM protected_titles WHERE pt_expiry IS NULL OR pt_expiry > ?
       ORDER BY 1, 2 LIMIT ?`,
      now,
      now,
      limit,
    );
    return results;
  });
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

export function getActiveBlock(userId: number | null, ip: string | null) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<BlockRow>(
      `SELECT block.*, a.actor_name AS by_name, user_name AS target_name FROM block
       JOIN actor a ON a.actor_id = bl_by_actor LEFT JOIN user ON user_id = bl_user
       WHERE (bl_user = ? OR bl_address = ?) AND (bl_expiry IS NULL OR bl_expiry > ?)
       ORDER BY bl_id DESC LIMIT 1`,
      userId ?? -1,
      ip ?? '',
      nowIso(),
    );
  });
}

export function listBlocks(limit: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<BlockRow>(
      `SELECT block.*, a.actor_name AS by_name, user_name AS target_name FROM block
       JOIN actor a ON a.actor_id = bl_by_actor LEFT JOIN user ON user_id = bl_user
       WHERE bl_expiry IS NULL OR bl_expiry > ? ORDER BY bl_id DESC LIMIT ?`,
      nowIso(),
      limit,
    );
    return results;
  });
}

// ---- Guards ---------------------------------------------------------------------------------

/**
 * A statement that makes a D1 batch fail (and so roll back entirely) unless `condition` holds
 * when the batch runs. json() of an invalid string raises an error, which is the only way to abort
 * from plain SQL outside a trigger.
 */
export function assertStatement(db: DB, condition: string, ...binds: unknown[]): D1PreparedStatement {
  return db.prepare(`SELECT json(CASE WHEN ${condition} THEN '1' ELSE 'guard failed' END)`, ...binds);
}

function isAssertFailure(e: unknown): boolean {
  return /malformed JSON/i.test(String((e as Error)?.message ?? e));
}

/**
 * Run a batch that starts with guards (assertStatement). If a guard fails, or a concurrent change
 * broke a uniqueness constraint, nothing was written and it fails with ConcurrentChange.
 */
export function guardedBatch(stmts: ReadonlyArray<D1PreparedStatement>): Effect.Effect<void, ConcurrentChange | DatabaseError, Database> {
  const concurrent = (cause: unknown) => isAssertFailure(cause) || /UNIQUE constraint/i.test(String((cause as Error)?.message ?? cause));
  return Database.use((db) => db.batch(stmts)).pipe(
    Effect.asVoid,
    Effect.catchTag('DatabaseError', (e): Effect.Effect<never, ConcurrentChange | DatabaseError> =>
      concurrent(e.cause) ? Effect.fail(new ConcurrentChange({ cause: e.cause })) : Effect.fail(e),
    ),
  );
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

export function countArchived(title: Title) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!title.canExist) return 0;
    const row = yield* db.first<{ n: number }>('SELECT count(*) AS n FROM archive WHERE ar_namespace = ? AND ar_title = ?', title.ns, title.dbKey);
    return Option.match(row, { onNone: () => 0, onSome: (r) => r.n });
  });
}

export function getArchivedRevisions(title: Title, limit = 500) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<ArchiveRow>(
      `SELECT ar_rev_id, ar_page_id, ar_actor, ar_timestamp, ar_comment, ar_minor_edit, ar_len, ar_parent_id, actor_name, actor_user
       FROM archive JOIN actor ON actor_id = ar_actor WHERE ar_namespace = ? AND ar_title = ? ORDER BY ar_rev_id DESC LIMIT ?`,
      title.ns,
      title.dbKey,
      limit,
    );
    return results;
  });
}

export function getArchivedRevision(title: Title, revId: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<ArchiveRow>(
      `SELECT archive.*, actor_name, actor_user FROM archive JOIN actor ON actor_id = ar_actor
       WHERE ar_namespace = ? AND ar_title = ? AND ar_rev_id = ?`,
      title.ns,
      title.dbKey,
      revId,
    );
  });
}

/** Titles with deleted revisions (Special:Undelete), optionally starting with `prefix`. */
export function listArchivedTitles(prefix: string, limit: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const like = prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const results = yield* db.all<{ ar_namespace: number; ar_title: string; n: number }>(
      `SELECT ar_namespace, ar_title, count(*) AS n FROM archive WHERE ar_title LIKE ? ESCAPE '\\'
       GROUP BY ar_namespace, ar_title ORDER BY ar_namespace, ar_title LIMIT ?`,
      like,
      limit,
    );
    return results;
  });
}
