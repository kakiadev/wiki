/**
 * Passwords (PBKDF2-SHA256 via WebCrypto), D1-backed sessions and CSRF tokens.
 */
import type { AstroCookies } from 'astro';
import { Effect, Option } from 'effect';
import { config } from './config';
import type { UserRow } from './db';
import { Database } from './services/Database';
import type { DatabaseError } from './services/errors';
import { nowIso } from './time';

export const SESSION_COOKIE = 'kakia_wiki_session';
export const CSRF_COOKIE = 'kakia_wiki_token';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (bytes: Uint8Array) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as Uint8Array<ArrayBuffer>, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = config.passwordIterations;
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(hash)}`;
}

/** Was this hash made with other settings than the current ones (so it should be redone at login)? */
export function passwordNeedsRehash(stored: string): boolean {
  const [scheme, iter] = stored.split('$');
  return scheme !== 'pbkdf2-sha256' || Number(iter) !== config.passwordIterations;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split('$');
  if (scheme !== 'pbkdf2-sha256' || !iter || !salt || !hash) return false;
  const actual = await pbkdf2(password, unb64(salt), Number(iter));
  return timingSafeEqual(actual, unb64(hash));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function cookieOptions(secure: boolean, maxAge?: number) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure, ...(maxAge ? { maxAge } : {}) };
}

const hashToken = (token: string) => Effect.promise(() => sha256Hex(token));

export const createSession = (cookies: AstroCookies, userId: number, secure: boolean): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const token = randomToken();
    const now = new Date();
    const expiry = new Date(now.getTime() + config.sessionLifetime * 1000);
    yield* db.run(
      'INSERT INTO session (session_id, session_user, session_created, session_expiry) VALUES (?, ?, ?, ?)',
      yield* hashToken(token),
      userId,
      now.toISOString(),
      expiry.toISOString(),
    );
    cookies.set(SESSION_COOKIE, token, cookieOptions(secure, config.sessionLifetime));
    // New session, new CSRF token (prevents session fixation of the token).
    cookies.set(CSRF_COOKIE, randomToken(), cookieOptions(secure));
  });

/** The user of the session cookie, if it names a session that hasn't expired. */
export const getSessionUser = (cookies: AstroCookies): Effect.Effect<Option.Option<UserRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const token = cookies.get(SESSION_COOKIE)?.value;
    if (!token || token.length > 100) return Option.none();
    const db = yield* Database;
    return yield* db.first<UserRow>(
      'SELECT user.* FROM session JOIN user ON user_id = session_user WHERE session_id = ? AND session_expiry > ?',
      yield* hashToken(token),
      nowIso(),
    );
  });

export const destroySession = (cookies: AstroCookies): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const token = cookies.get(SESSION_COOKIE)?.value;
    if (token) {
      const db = yield* Database;
      yield* db.run('DELETE FROM session WHERE session_id = ?', yield* hashToken(token));
    }
    cookies.delete(SESSION_COOKIE, { path: '/' });
    cookies.delete(CSRF_COOKIE, { path: '/' });
  });

export const destroyAllSessions = (userId: number): Effect.Effect<void, DatabaseError, Database> =>
  Effect.flatMap(Effect.service(Database), (db) => db.run('DELETE FROM session WHERE session_user = ?', userId)).pipe(Effect.asVoid);

/** Double-submit CSRF token: an HttpOnly cookie that every form echoes back in wpEditToken. */
export function getCsrfToken(cookies: AstroCookies, secure: boolean): string {
  let token = cookies.get(CSRF_COOKIE)?.value;
  if (!token || token.length < 20) {
    token = randomToken();
    cookies.set(CSRF_COOKIE, token, cookieOptions(secure));
  }
  return token;
}

export function checkCsrf(cookies: AstroCookies, submitted: FormDataEntryValue | null): boolean {
  const token = cookies.get(CSRF_COOKIE)?.value;
  if (!token || typeof submitted !== 'string' || submitted.length !== token.length) return false;
  return timingSafeEqual(new TextEncoder().encode(token), new TextEncoder().encode(submitted));
}

// ---- Login throttling -----------------------------------------------------------------------

export const isLoginThrottled = (name: string): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const since = new Date(Date.now() - config.loginThrottleWindow * 1000).toISOString();
    const row = yield* db.first<{ n: number }>('SELECT count(*) AS n FROM login_attempt WHERE la_key = ? AND la_timestamp > ?', name.toLowerCase(), since);
    return Option.match(row, { onNone: () => 0, onSome: (r) => r.n }) >= config.loginThrottleCount;
  });

export const recordFailedLogin = (name: string): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const old = new Date(Date.now() - 86400_000).toISOString();
    yield* db.batch([
      db.prepare('INSERT INTO login_attempt (la_key, la_timestamp) VALUES (?, ?)', name.toLowerCase(), nowIso()),
      db.prepare('DELETE FROM login_attempt WHERE la_timestamp < ?', old),
    ]);
  });

export const clearFailedLogins = (name: string): Effect.Effect<void, DatabaseError, Database> =>
  Effect.flatMap(Effect.service(Database), (db) => db.run('DELETE FROM login_attempt WHERE la_key = ?', name.toLowerCase())).pipe(Effect.asVoid);
