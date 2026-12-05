/**
 * Watchlists (MediaWiki's WatchedItemStore). A page and its talk page are always watched
 * together, so every operation acts on both rows.
 */
import { Effect, Option } from 'effect';
import type { DB } from './db';
import { Title } from './title';
import { Database } from './services/Database';

/** The subject page and its talk page. */
function pair(title: Title): Title[] {
  return [title.subjectPage(), title.talkPage()];
}

export function isWatched(userId: number, title: Title) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!userId || !title.canExist) return false;
    const row = yield* db.first('SELECT 1 AS x FROM watchlist WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ?', userId, title.ns, title.dbKey);
    return Option.isSome(row);
  });
}

function insertStatements(db: DB, userId: number, titles: Title[]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  // 3 parameters per row; D1 allows 100 per statement.
  for (let i = 0; i < titles.length; i += 33) {
    const chunk = titles.slice(i, i + 33);
    out.push(
      db.prepare(
        `INSERT OR IGNORE INTO watchlist (wl_user, wl_namespace, wl_title) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((t) => [userId, t.ns, t.dbKey]),
      ),
    );
  }
  return out;
}

export function watchStatements(db: DB, userId: number, title: Title): D1PreparedStatement[] {
  return insertStatements(db, userId, pair(title));
}

export function unwatchStatements(db: DB, userId: number, title: Title): D1PreparedStatement[] {
  return pair(title).map((t) => db.prepare('DELETE FROM watchlist WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ?', userId, t.ns, t.dbKey));
}

export function setWatched(userId: number, title: Title, watched: boolean) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!userId || !title.canExist) return;
    yield* db.batch(watched ? watchStatements(db, userId, title) : unwatchStatements(db, userId, title));
  });
}

/**
 * After an edit to `title`: mark it unseen for every other watcher who has seen everything so
 * far, with the timestamp of revision `revId`.
 */
export function notifyWatchersStatement(db: DB, title: Title, revId: number, editorUserId: number): D1PreparedStatement {
  return db.prepare(
    `UPDATE watchlist SET wl_notificationtimestamp = (SELECT rev_timestamp FROM revision WHERE rev_id = ?)
       WHERE wl_namespace = ? AND wl_title = ? AND wl_user != ? AND wl_notificationtimestamp IS NULL`,
    revId,
    title.ns,
    title.dbKey,
    editorUserId,
  );
}

/** The user has seen the current version of `title`. */
export function markSeen(userId: number, title: Title) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!userId || !title.canExist) return;
    yield* db.run(
      'UPDATE watchlist SET wl_notificationtimestamp = NULL WHERE wl_user = ? AND wl_namespace = ? AND wl_title = ? AND wl_notificationtimestamp IS NOT NULL',
      userId,
      title.ns,
      title.dbKey,
    );
  });
}

export function markAllSeen(userId: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.run('UPDATE watchlist SET wl_notificationtimestamp = NULL WHERE wl_user = ?', userId);
  });
}

/** Watchers of a moved page also watch its new title (both subject and talk). */
export function copyWatchersStatements(db: DB, from: Title, to: Title): D1PreparedStatement[] {
  const [fs, ft] = pair(from);
  const [ts, tt] = pair(to);
  return [
    [fs, ts],
    [ft, tt],
  ].map(([f, t]) =>
    db.prepare(
      `INSERT OR IGNORE INTO watchlist (wl_user, wl_namespace, wl_title)
         SELECT wl_user, ?, ? FROM watchlist WHERE wl_namespace = ? AND wl_title = ?`,
      t.ns,
      t.dbKey,
      f.ns,
      f.dbKey,
    ),
  );
}

/** Watched subject pages (talk pages are implied), sorted by namespace and title. */
export function getWatchedTitles(userId: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ wl_namespace: number; wl_title: string }>(
      'SELECT wl_namespace, wl_title FROM watchlist WHERE wl_user = ? AND wl_namespace % 2 = 0 ORDER BY wl_namespace, wl_title',
      userId,
    );
    return results.map((r) => Title.make(r.wl_namespace, r.wl_title));
  });
}

/** Replace the whole watchlist (Special:EditWatchlist/raw). */
export function replaceWatchlist(userId: number, titles: Title[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const all = [
      ...new Map(
        titles
          .filter((t) => t.canExist)
          .flatMap(pair)
          .map((t) => [t.key, t]),
      ).values(),
    ];
    yield* db.batch([db.prepare('DELETE FROM watchlist WHERE wl_user = ?', userId), ...insertStatements(db, userId, all)]);
  });
}

export function removeFromWatchlist(userId: number, titles: Title[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (titles.length) yield* db.batch(titles.flatMap((t) => unwatchStatements(db, userId, t)));
  });
}
