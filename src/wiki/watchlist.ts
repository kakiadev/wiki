/**
 * Watchlists (MediaWiki's WatchedItemStore). A page and its talk page are always watched
 * together, so every operation acts on both rows.
 */
import type { DB } from './db';
import { Title } from './title';

/** The subject page and its talk page. */
function pair(title: Title): Title[] {
  return [title.subjectPage(), title.talkPage()];
}

export async function isWatched(db: DB, userId: number, title: Title): Promise<boolean> {
  if (!userId || !title.canExist) return false;
  const row = await db
    .prepare('SELECT 1 AS x FROM watchlist WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ?')
    .bind(userId, title.ns, title.dbKey)
    .first();
  return !!row;
}

function insertStatements(db: DB, userId: number, titles: Title[]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  // 3 parameters per row; D1 allows 100 per statement.
  for (let i = 0; i < titles.length; i += 33) {
    const chunk = titles.slice(i, i + 33);
    out.push(
      db
        .prepare(`INSERT OR IGNORE INTO watchlist (wl_user, wl_namespace, wl_title) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`)
        .bind(...chunk.flatMap((t) => [userId, t.ns, t.dbKey])),
    );
  }
  return out;
}

export function watchStatements(db: DB, userId: number, title: Title): D1PreparedStatement[] {
  return insertStatements(db, userId, pair(title));
}

export function unwatchStatements(db: DB, userId: number, title: Title): D1PreparedStatement[] {
  return pair(title).map((t) => db.prepare('DELETE FROM watchlist WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ?').bind(userId, t.ns, t.dbKey));
}

export async function setWatched(db: DB, userId: number, title: Title, watched: boolean): Promise<void> {
  if (!userId || !title.canExist) return;
  await db.batch(watched ? watchStatements(db, userId, title) : unwatchStatements(db, userId, title));
}

/**
 * After an edit to `title`: mark it unseen for every other watcher who has seen everything so
 * far, with the timestamp of revision `revId`.
 */
export function notifyWatchersStatement(db: DB, title: Title, revId: number, editorUserId: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE watchlist SET wl_notificationtimestamp = (SELECT rev_timestamp FROM revision WHERE rev_id = ?)
       WHERE wl_namespace = ? AND wl_title = ? AND wl_user != ? AND wl_notificationtimestamp IS NULL`,
    )
    .bind(revId, title.ns, title.dbKey, editorUserId);
}

/** The user has seen the current version of `title`. */
export async function markSeen(db: DB, userId: number, title: Title): Promise<void> {
  if (!userId || !title.canExist) return;
  await db
    .prepare(
      'UPDATE watchlist SET wl_notificationtimestamp = NULL WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ? AND wl_notificationtimestamp IS NOT NULL',
    )
    .bind(userId, title.ns, title.dbKey)
    .run();
}

export async function markAllSeen(db: DB, userId: number): Promise<void> {
  await db.prepare('UPDATE watchlist SET wl_notificationtimestamp = NULL WHERE wl_user = ?').bind(userId).run();
}

/** Watchers of a moved page also watch its new title (both subject and talk). */
export function copyWatchersStatements(db: DB, from: Title, to: Title): D1PreparedStatement[] {
  const [fs, ft] = pair(from);
  const [ts, tt] = pair(to);
  return [
    [fs, ts],
    [ft, tt],
  ].map(([f, t]) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO watchlist (wl_user, wl_namespace, wl_title)
         SELECT wl_user, ?, ? FROM watchlist WHERE wl_namespace = ? AND wl_title = ?`,
      )
      .bind(t.ns, t.dbKey, f.ns, f.dbKey),
  );
}

/** Watched subject pages (talk pages are implied), sorted by namespace and title. */
export async function getWatchedTitles(db: DB, userId: number): Promise<Title[]> {
  const { results } = await db
    .prepare('SELECT wl_namespace, wl_title FROM watchlist WHERE wl_user = ? AND wl_namespace % 2 = 0 ORDER BY wl_namespace, wl_title')
    .bind(userId)
    .all<{ wl_namespace: number; wl_title: string }>();
  return results.map((r) => Title.make(r.wl_namespace, r.wl_title));
}

/** Replace the whole watchlist (Special:EditWatchlist/raw). */
export async function replaceWatchlist(db: DB, userId: number, titles: Title[]): Promise<void> {
  const all = [
    ...new Map(
      titles
        .filter((t) => t.canExist)
        .flatMap(pair)
        .map((t) => [t.key, t]),
    ).values(),
  ];
  await db.batch([db.prepare('DELETE FROM watchlist WHERE wl_user = ?').bind(userId), ...insertStatements(db, userId, all)]);
}

export async function removeFromWatchlist(db: DB, userId: number, titles: Title[]): Promise<void> {
  if (titles.length) await db.batch(titles.flatMap((t) => unwatchStatements(db, userId, t)));
}
