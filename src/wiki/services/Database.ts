/**
 * D1 as a service. Queries return effects that fail with DatabaseError instead of throwing, and
 * single rows come back as Option.
 *
 * `prepare` builds a statement without running it, for `batch` (D1's transactions). `raw` is the
 * binding itself, for code that hasn't moved to the service yet.
 */
import { Context, Effect, Layer, Option } from 'effect';
import { DatabaseError } from './errors';
import { WikiEnv } from './WikiEnv';

type Param = string | number | boolean | null | ArrayBuffer | ArrayBufferView;

export interface DatabaseShape {
  readonly raw: D1Database;
  readonly prepare: (sql: string, ...params: ReadonlyArray<Param>) => D1PreparedStatement;
  readonly first: <T>(sql: string, ...params: ReadonlyArray<Param>) => Effect.Effect<Option.Option<T>, DatabaseError>;
  readonly all: <T>(sql: string, ...params: ReadonlyArray<Param>) => Effect.Effect<ReadonlyArray<T>, DatabaseError>;
  readonly run: (sql: string, ...params: ReadonlyArray<Param>) => Effect.Effect<D1Meta, DatabaseError>;
  readonly batch: (statements: ReadonlyArray<D1PreparedStatement>) => Effect.Effect<ReadonlyArray<D1Result>, DatabaseError>;
}

/** The first line of a query, short enough for a log line. */
const describe = (sql: string) => sql.trim().split('\n')[0].slice(0, 80);

export function makeDatabase(d1: D1Database): DatabaseShape {
  const prepare = (sql: string, ...params: ReadonlyArray<Param>) => (params.length ? d1.prepare(sql).bind(...params) : d1.prepare(sql));
  const attempt = <A>(sql: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => new DatabaseError({ operation: describe(sql), cause }) });
  return {
    raw: d1,
    prepare,
    first: <T>(sql: string, ...params: ReadonlyArray<Param>) =>
      attempt(sql, () => prepare(sql, ...params).first<T>()).pipe(Effect.map(Option.fromNullishOr)),
    all: <T>(sql: string, ...params: ReadonlyArray<Param>) =>
      attempt(sql, () => prepare(sql, ...params).all<T>()).pipe(Effect.map((r) => r.results)),
    run: (sql, ...params) => attempt(sql, () => prepare(sql, ...params).run()).pipe(Effect.map((r) => r.meta)),
    batch: (statements) =>
      Effect.tryPromise({
        try: () => d1.batch([...statements]),
        catch: (cause) => new DatabaseError({ operation: `batch of ${statements.length}`, cause }),
      }),
  };
}

export class Database extends Context.Service<Database, DatabaseShape>()('kakia-wiki/Database') {
  static readonly layer = Layer.effect(Database)(Effect.map(Effect.service(WikiEnv), (env) => makeDatabase(env.DB)));
}
