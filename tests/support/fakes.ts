/**
 * Minimal fakes of the Cloudflare bindings, for testing the services without a Worker runtime.
 * The fake D1 answers queries from a handler and records every statement it runs.
 */
import type { WikiBindings } from '../../src/wiki/services/WikiEnv';

export interface RecordedStatement {
  sql: string;
  params: unknown[];
}

export type QueryHandler = (sql: string, params: unknown[]) => unknown[] | Error;

export function fakeD1(handler: QueryHandler = () => []) {
  const log: RecordedStatement[] = [];
  const answer = (sql: string, params: unknown[]) => {
    log.push({ sql, params });
    const rows = handler(sql, params);
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const statement = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind: (...p: unknown[]) => statement(sql, p),
    first: async () => answer(sql, params)[0] ?? null,
    all: async () => ({ results: answer(sql, params), success: true, meta: {} }),
    run: async () => {
      answer(sql, params);
      return { results: [], success: true, meta: { changes: 1 } };
    },
  });
  const d1 = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: ReturnType<typeof statement>[]) =>
      statements.map((s) => {
        answer(s.sql, s.params);
        return { results: [], success: true, meta: {} };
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
