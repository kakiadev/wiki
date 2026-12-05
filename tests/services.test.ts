import { Effect, Exit, Option } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { createSession, getSessionUser, isLoginThrottled, recordFailedLogin, sha256Hex, SESSION_COOKIE, CSRF_COOKIE } from '../src/wiki/auth';
import { config } from '../src/wiki/config';
import { makeCaptcha, Captcha, verifyCaptchaToken } from '../src/wiki/services/Captcha';
import { Database, makeDatabase } from '../src/wiki/services/Database';
import { makeFileStore } from '../src/wiki/services/FileStore';
import { layerFromBindings, type WikiServices } from '../src/wiki/services/layers';
import { makeMailer, trySend } from '../src/wiki/services/Mailer';
import { featuresOf } from '../src/wiki/services/WikiEnv';
import { bindings, fakeCookies, fakeD1, type QueryHandler } from './support/fakes';

const run = <A, E>(effect: Effect.Effect<A, E, WikiServices>, b = bindings()) => Effect.runPromise(Effect.provide(effect, layerFromBindings(b)));
const message = { to: 'someone@example.org', subject: 'Hello', text: 'Body' };

describe('features', () => {
  it('turns optional features on only when their bindings are present', () => {
    expect(featuresOf(bindings())).toEqual({ mail: null, captchaSiteKey: null, uploads: false, thumbnails: false });
    expect(featuresOf(bindings({ MAIL_PROVIDER: 'resend' })).mail).toBe(null);
    expect(featuresOf(bindings({ MAIL_PROVIDER: 'resend', RESEND_API_KEY: 'k' })).mail).toBe('resend');
    expect(featuresOf(bindings({ MAIL_PROVIDER: 'outbox' })).mail).toBe('outbox');
    expect(featuresOf(bindings({ TURNSTILE_SITE_KEY: 'site' })).captchaSiteKey).toBe(null);
    expect(featuresOf(bindings({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' })).captchaSiteKey).toBe('site');
  });
});

describe('Database', () => {
  it('returns single rows as Option', async () => {
    const { d1 } = fakeD1((sql) => (sql.includes('id = 1') ? [{ id: 1 }] : []));
    const db = makeDatabase(d1);
    expect(await Effect.runPromise(db.first('SELECT * FROM t WHERE id = 1'))).toEqual(Option.some({ id: 1 }));
    expect(await Effect.runPromise(db.first('SELECT * FROM t WHERE id = 2'))).toEqual(Option.none());
  });

  it('turns D1 exceptions into DatabaseError naming the query', async () => {
    const db = makeDatabase(fakeD1(() => new Error('D1_ERROR: no such table')).d1);
    const exit = await Effect.runPromiseExit(db.all('SELECT * FROM missing\nWHERE x = 1'));
    expect(Exit.isFailure(exit)).toBe(true);
    const error = await Effect.runPromise(Effect.flip(db.all('SELECT * FROM missing\nWHERE x = 1')));
    expect(error._tag).toBe('DatabaseError');
    expect(error.operation).toBe('SELECT * FROM missing');
  });
});

describe('FileStore', () => {
  it('finds nothing and refuses writes without a bucket', async () => {
    const store = makeFileStore(undefined);
    expect(store.enabled).toBe(false);
    expect(await Effect.runPromise(store.get('files/x'))).toEqual(Option.none());
    const error = await Effect.runPromise(Effect.flip(store.put('files/x', 'data')));
    expect(error).toMatchObject({ _tag: 'StorageError', operation: 'put', key: 'files/x' });
  });
});

describe('Mailer', () => {
  it('sends nothing without a provider', async () => {
    expect(await run(trySend(message))).toBe(false);
  });

  it('stores messages in the outbox in development', async () => {
    const { d1, log } = fakeD1();
    expect(await run(trySend(message), bindings({ DB: d1, MAIL_PROVIDER: 'outbox' }))).toBe(true);
    expect(log).toHaveLength(1);
    expect(log[0].sql).toContain('INSERT INTO mail_outbox');
    expect(log[0].params.slice(1)).toEqual([message.to, message.subject, message.text]);
  });

  it('posts to Resend, and reports a refusal as MailError', async () => {
    const env = bindings({ MAIL_PROVIDER: 'resend', RESEND_API_KEY: 'key', MAIL_FROM: 'wiki@example.org' });
    const ok = vi.fn(async () => new Response('{}', { status: 200 }));
    await Effect.runPromise(makeMailer(env, makeDatabase(env.DB), ok).send(message));
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect(JSON.parse(init.body as string)).toMatchObject({ to: [message.to], subject: 'Hello', from: `${config.siteName} <wiki@example.org>` });

    const refused = vi.fn(async () => new Response('invalid key', { status: 401 }));
    const error = await Effect.runPromise(Effect.flip(makeMailer(env, makeDatabase(env.DB), refused).send(message)));
    expect(error).toMatchObject({ _tag: 'MailError', provider: 'resend' });
  });

  it('never fails a save: trySend logs mail errors and returns false', async () => {
    const { d1 } = fakeD1(() => new Error('disk full'));
    expect(await run(trySend(message), bindings({ DB: d1, MAIL_PROVIDER: 'outbox' }))).toBe(false);
  });
});

describe('Captcha', () => {
  const env = bindings({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });

  it('is off without both keys, and then never passes', async () => {
    const fetchImpl = vi.fn();
    const captcha = makeCaptcha(bindings({ TURNSTILE_SITE_KEY: 'site' }), fetchImpl);
    expect(captcha.siteKey).toEqual(Option.none());
    expect(await Effect.runPromise(captcha.verify('token', '1.2.3.4'))).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("passes on Turnstile's answer", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ success: true }));
    expect(await Effect.runPromise(makeCaptcha(env, fetchImpl).verify('token', '1.2.3.4'))).toBe(true);
    const body = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({ secret: 'secret', response: 'token', remoteip: '1.2.3.4' });
  });

  it('fails the check when Turnstile is unreachable', async () => {
    const captcha = makeCaptcha(env, async () => {
      throw new TypeError('network down');
    });
    const result = await Effect.runPromise(verifyCaptchaToken('token', '1.2.3.4').pipe(Effect.provideService(Captcha, captcha)));
    expect(result).toBe(false);
  });
});

describe('sessions', () => {
  it('stores only the hash of the session token, and rotates the CSRF token', async () => {
    const { d1, log } = fakeD1();
    const { cookies, values } = fakeCookies({ [CSRF_COOKIE]: 'old-token-old-token-old' });
    await run(createSession(cookies, 7, true), bindings({ DB: d1 }));
    const token = values.get(SESSION_COOKIE)!;
    expect(log[0].sql).toContain('INSERT INTO session');
    expect(log[0].params[0]).toBe(await sha256Hex(token));
    expect(log[0].params[1]).toBe(7);
    expect(values.get(CSRF_COOKIE)).not.toBe('old-token-old-token-old');
  });

  it('looks up the user of a session cookie, and ignores missing or oversized ones', async () => {
    const user = { user_id: 7, user_name: 'Kibru' };
    const handler: QueryHandler = (sql) => (sql.includes('FROM session') ? [user] : []);
    const { d1, log } = fakeD1(handler);
    const env = bindings({ DB: d1 });
    expect(await run(getSessionUser(fakeCookies().cookies), env)).toEqual(Option.none());
    expect(await run(getSessionUser(fakeCookies({ [SESSION_COOKIE]: 'x'.repeat(101) }).cookies), env)).toEqual(Option.none());
    expect(log).toHaveLength(0);
    expect(await run(getSessionUser(fakeCookies({ [SESSION_COOKIE]: 'token' }).cookies), env)).toEqual(Option.some(user));
  });
});

describe('login throttling', () => {
  it('throttles after the configured number of failures', async () => {
    const count = (n: number) => bindings({ DB: fakeD1((sql) => (sql.includes('count(*)') ? [{ n }] : [])).d1 });
    expect(await run(isLoginThrottled('Kibru'), count(config.loginThrottleCount - 1))).toBe(false);
    expect(await run(isLoginThrottled('Kibru'), count(config.loginThrottleCount))).toBe(true);
  });

  it('records a failure and prunes old ones in one batch', async () => {
    const { d1, log } = fakeD1();
    await run(recordFailedLogin('Kibru'), bindings({ DB: d1 }));
    expect(log.map((s) => s.sql.split(' ')[0])).toEqual(['INSERT', 'DELETE']);
    expect(log[0].params[0]).toBe('kibru');
  });

  it('runs against the Database service', async () => {
    // The functions only need Database, so a test can provide just that.
    const { d1 } = fakeD1((sql) => (sql.includes('count(*)') ? [{ n: 0 }] : []));
    const result = await Effect.runPromise(isLoginThrottled('x').pipe(Effect.provideService(Database, makeDatabase(d1))));
    expect(result).toBe(false);
  });
});
