/**
 * RenderData from D1. Answers are kept for the life of the RenderData (one parse), so a lookup
 * the parser repeats costs nothing.
 */
import { Effect } from 'effect';
import { getPageTexts, pagesExist } from './db';
import { getFiles } from './files';
import type { FileInfo } from './media';
import type { TemplateSource } from './preprocessor';
import type { RenderDataShape } from './renderdata';
import { Database } from './services/Database';
import type { DatabaseError } from './services/errors';
import type { Title } from './title';

/** Look up keys in batches, remembering every answer (including "missing"). */
function memo<K, V>(load: (keys: K[]) => Effect.Effect<(k: K) => V, DatabaseError>, id: (k: K) => string) {
  const known = new Map<string, V>();
  return (keys: ReadonlyArray<K>): Effect.Effect<ReadonlyArray<readonly [K, V]>, DatabaseError> => {
    const missing = [...new Map(keys.filter((k) => !known.has(id(k))).map((k) => [id(k), k])).values()];
    const answer = () => keys.map((k) => [k, known.get(id(k))!] as const);
    if (!missing.length) return Effect.sync(answer);
    return Effect.map(load(missing), (found) => {
      for (const k of missing) known.set(id(k), found(k));
      return answer();
    });
  };
}

/** A RenderData over D1, for one request. */
export const makeRenderData: Effect.Effect<RenderDataShape, never, Database> = Effect.gen(function* () {
  const db = yield* Database;
  const provide = <A, E>(effect: Effect.Effect<A, E, Database>) => Effect.provideService(effect, Database, db);

  const templates = memo<Title, TemplateSource | null>(
    (titles) => Effect.map(provide(getPageTexts(titles)), (found) => (t) => found.get(t.key) ?? null),
    (t) => t.key,
  );
  const exists = memo<Title, boolean>(
    (titles) => Effect.map(provide(pagesExist(titles)), (found) => (t) => found.has(t.key)),
    (t) => t.key,
  );
  const files = memo<string, FileInfo | null>(
    (names) => Effect.map(provide(getFiles(names)), (found) => (n) => found.get(n) ?? null),
    (n) => n,
  );

  return {
    templates: (titles) => Effect.map(templates(titles), (pairs) => new Map(pairs.map(([t, src]) => [t.key, src]))),
    exists: (titles) => Effect.map(exists(titles), (pairs) => new Set(pairs.filter(([, yes]) => yes).map(([t]) => t.key))),
    files: (names) => Effect.map(files(names), (pairs) => new Map(pairs.flatMap(([n, info]): [string, FileInfo][] => (info ? [[n, info]] : [])))),
  };
});
