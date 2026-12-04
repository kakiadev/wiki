/**
 * Passwords (PBKDF2-SHA256 via WebCrypto), D1-backed sessions and CSRF tokens.
 */
import type { AstroCookies } from 'astro';
import { config } from './config';
import type { DB, UserRow } from './db';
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

export async function createSession(db: DB, cookies: AstroCookies, userId: number, secure: boolean): Promise<void> {
  const token = randomToken();
  const now = new Date();
  const expiry = new Date(now.getTime() + config.sessionLifetime * 1000);
  await db
    .prepare('INSERT INTO session (session_id, session_user, session_created, session_expiry) VALUES (?, ?, ?, ?)')
    .bind(await sha256Hex(token), userId, now.toISOString(), expiry.toISOString())
    .run();
  cookies.set(SESSION_COOKIE, token, cookieOptions(secure, config.sessionLifetime));
  // New session, new CSRF token (prevents session fixation of the token).
  cookies.set(CSRF_COOKIE, randomToken(), cookieOptions(secure));
}

export async function getSessionUser(db: DB, cookies: AstroCookies): Promise<UserRow | null> {
  const token = cookies.get(SESSION_COOKIE)?.value;
  if (!token || token.length > 100) return null;
  return db
    .prepare('SELECT user.* FROM session JOIN user ON user_id = session_user WHERE session_id = ? AND session_expiry > ?')
    .bind(await sha256Hex(token), nowIso())
    .first<UserRow>();
}

export async function destroySession(db: DB, cookies: AstroCookies): Promise<void> {
  const token = cookies.get(SESSION_COOKIE)?.value;
  if (token) await db.prepare('DELETE FROM session WHERE session_id = ?').bind(await sha256Hex(token)).run();
  cookies.delete(SESSION_COOKIE, { path: '/' });
  cookies.delete(CSRF_COOKIE, { path: '/' });
}

export async function destroyAllSessions(db: DB, userId: number): Promise<void> {
  await db.prepare('DELETE FROM session WHERE session_user = ?').bind(userId).run();
}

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

export async function isLoginThrottled(db: DB, name: string): Promise<boolean> {
  const since = new Date(Date.now() - config.loginThrottleWindow * 1000).toISOString();
  const row = await db
    .prepare('SELECT count(*) AS n FROM login_attempt WHERE la_key = ? AND la_timestamp > ?')
    .bind(name.toLowerCase(), since)
    .first<{ n: number }>();
  return (row?.n ?? 0) >= config.loginThrottleCount;
}

export async function recordFailedLogin(db: DB, name: string): Promise<void> {
  const old = new Date(Date.now() - 86400_000).toISOString();
  await db.batch([
    db.prepare('INSERT INTO login_attempt (la_key, la_timestamp) VALUES (?, ?)').bind(name.toLowerCase(), nowIso()),
    db.prepare('DELETE FROM login_attempt WHERE la_timestamp < ?').bind(old),
  ]);
}

export async function clearFailedLogins(db: DB, name: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempt WHERE la_key = ?').bind(name.toLowerCase()).run();
}
