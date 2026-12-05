import { Effect, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { assertStatement, getPage, guardedBatch, saveRevision } from '../src/wiki/db';
import { Database, makeDatabase } from '../src/wiki/services/Database';
import { Title } from '../src/wiki/title';
import { isWatched } from '../src/wiki/watchlist';
import { fakeD1, type QueryHandler } from './support/fakes';

const withDb = <A, E>(effect: Effect.Effect<A, E, Database>, handler: QueryHandler = () => []) => {
  const { d1, log } = fakeD1(handler);
  return { run: () => Effect.runPromise(effect.pipe(Effect.provideService(Database, makeDatabase(d1)))), log };
};

const page = { page_id: 3, page_namespace: 0, page_title: 'Foo', page_is_redirect: 0, page_is_new: 0, page_latest: 10, page_touched: 't', page_len: 5 };
const edit = { title: Title.make(0, 'Foo'), text: 'new text', summary: '', minor: false, actorId: 1, userId: null, baseRevId: 10, isRedirect: false };

describe('pages', () => {
  it('finds a page as Some, a missing one as None, and never queries for titles that cannot exist', async () => {
    const found = withDb(getPage(Title.make(0, 'Foo')), (sql) => (sql.includes('FROM page') ? [page] : []));
    expect(await found.run()).toEqual(Option.some(page));
    expect(await withDb(getPage(Title.make(0, 'Bar'))).run()).toEqual(Option.none());
    const special = withDb(getPage(Title.newFromText('Special:RecentChanges')!));
    expect(await special.run()).toEqual(Option.none());
    expect(special.log).toHaveLength(0);
  });
});

describe('saving', () => {
  it('fails with EditConflict when the page moved on since the editor loaded it', async () => {
    // The revision INSERT is guarded by page_latest = baseRevId: no rows changed means a conflict.
    const conflict = withDb(Effect.flip(saveRevision(edit)), (sql) => (sql.startsWith('INSERT INTO revision') ? { changes: 0 } : []));
    expect(await conflict.run()).toMatchObject({ _tag: 'EditConflict', title: 'Foo', baseRevId: 10 });
  });

  it('saves on top of the current revision', async () => {
    const saved = withDb(saveRevision(edit), (sql) => (sql.startsWith('SELECT * FROM page') ? [{ ...page, page_latest: 11 }] : []));
    expect(await saved.run()).toEqual({ status: 'saved', revId: 11, pageId: 3, created: false });
  });
});

describe('guarded batches', () => {
  it('reports a failed guard or a uniqueness clash as ConcurrentChange, and other failures as DatabaseError', async () => {
    const run = (error: Error) =>
      withDb(
        Database.use((db) => Effect.flip(guardedBatch([assertStatement(db, '1 = 1')]))),
        () => error,
      ).run();
    expect(await run(new Error('D1_ERROR: malformed JSON'))).toMatchObject({ _tag: 'ConcurrentChange' });
    expect(await run(new Error('D1_ERROR: UNIQUE constraint failed: page.page_title'))).toMatchObject({ _tag: 'ConcurrentChange' });
    expect(await run(new Error('D1_ERROR: no such table: page'))).toMatchObject({ _tag: 'DatabaseError' });
  });
});

describe('watchlist', () => {
  it('reads the watch state from whether a row exists', async () => {
    const title = Title.make(0, 'Foo');
    expect(await withDb(isWatched(7, title), () => [{ x: 1 }]).run()).toBe(true);
    expect(await withDb(isWatched(7, title), () => []).run()).toBe(false);
    expect(await withDb(isWatched(0, title)).run()).toBe(false);
  });
});
