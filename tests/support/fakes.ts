/**
 * Minimal fakes of the Cloudflare bindings, for testing the services without a Worker runtime.
 * The fake D1 answers queries from a handler and records every statement it runs.
 */
import type { WikiBindings } from '../../src/wiki/services/WikiEnv';

export interface RecordedStatement {
  sql: string;
  params: unknown[];
}

/** Rows for a query, an Error to throw, or `{ changes }` for a write. */
export type QueryHandler = (sql: string, params: unknown[]) => unknown[] | Error | { changes: number };

export function fakeD1(handler: QueryHandler = () => []) {
  const log: RecordedStatement[] = [];
  const answer = (sql: string, params: unknown[]) => {
    log.push({ sql, params });
    const rows = handler(sql, params);
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const rowsOf = (sql: string, params: unknown[]) => {
    const r = answer(sql, params);
    return Array.isArray(r) ? r : [];
  };
  const changesOf = (sql: string, params: unknown[]) => {
    const r = answer(sql, params);
    return Array.isArray(r) ? 1 : r.changes;
  };
  const statement = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind: (...p: unknown[]) => statement(sql, p),
    first: async () => rowsOf(sql, params)[0] ?? null,
    all: async () => ({ results: rowsOf(sql, params), success: true, meta: {} }),
    run: async () => ({ results: [], success: true, meta: { changes: changesOf(sql, params) } }),
  });
  const d1 = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: ReturnType<typeof statement>[]) =>
      statements.map((s) => {
        const r = answer(s.sql, s.params);
        return Array.isArray(r) ? { results: r, success: true, meta: { changes: 1 } } : { results: [], success: true, meta: { changes: r.changes } };
      }),
  };
  return { d1: d1 as unknown as D1Database, log };
}

export function bindings(overrides: Partial<WikiBindings> = {}): WikiBindings {
  return { DB: fakeD1().d1, ...overrides };
}

/** Records what a fake AstroCookies was asked to set and delete. */
export function fakeCookies(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const cookies = {
    get: (name: string) => (values.has(name) ? { value: values.get(name)! } : undefined),
    set: (name: string, value: string) => void values.set(name, value),
    delete: (name: string) => void values.delete(name),
  };
  return { cookies: cookies as unknown as import('astro').AstroCookies, values };
}
