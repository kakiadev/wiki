/**
 * Anti-abuse: rate limits ($wgRateLimits / User::pingLimiter), the spam blacklist and
 * $wgSpamRegex, Cloudflare Turnstile CAPTCHAs (like ConfirmEdit) and the abuse log of refused
 * actions (like Special:AbuseLog).
 */
import { env } from 'cloudflare:workers';
import { config } from './config';
import type { Ctx } from './context';
import { getPage, getRevision, type DB } from './db';
import { addedLinks, limitBuckets, matchBlacklist, matchSpamRegex, parseBlacklist } from './spam';
import { nowIso } from './time';
import { NS, Title } from './title';
import { can } from './user';

// ---- abuse log ------------------------------------------------------------------------------

export type AbuseFilter = 'ratelimit' | 'spamblacklist' | 'spamregex' | 'captcha' | 'svgscript';

export async function logAbuse(ctx: Ctx, action: string, title: Title | null, filter: AbuseFilter, detail = ''): Promise<void> {
  const t = title ?? Title.make(NS.SPECIAL, 'Badtitle');
  try {
    await ctx.db.batch([
      ctx.db
        .prepare(
          `INSERT INTO abuse_log (afl_timestamp, afl_user, afl_user_text, afl_ip, afl_action, afl_namespace, afl_title, afl_filter, afl_detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(nowIso(), ctx.user.id, ctx.user.name, ctx.user.ip, action, t.ns, t.dbKey, filter, detail.slice(0, 500)),
      // Keep 90 days.
      ctx.db.prepare('DELETE FROM abuse_log WHERE afl_timestamp < ?').bind(new Date(Date.now() - 90 * 86400_000).toISOString()),
    ]);
  } catch (e) {
    console.error('abuse log failed', e);
  }
}

export interface AbuseLogRow {
  afl_id: number;
  afl_timestamp: string;
  afl_user: number;
  afl_user_text: string;
  afl_ip: string;
  afl_action: string;
  afl_namespace: number;
  afl_title: string;
  afl_filter: AbuseFilter;
  afl_detail: string;
}

export async function getAbuseLog(db: DB, opts: { user?: string; limit: number; before?: number }): Promise<AbuseLogRow[]> {
  const where = ['1 = 1'];
  const binds: unknown[] = [];
  if (opts.user) {
    where.push('afl_user_text = ?');
    binds.push(opts.user);
  }
  if (opts.before) {
    where.push('afl_id < ?');
    binds.push(opts.before);
  }
  const { results } = await db
    .prepare(`SELECT * FROM abuse_log WHERE ${where.join(' AND ')} ORDER BY afl_id DESC LIMIT ?`)
    .bind(...binds, opts.limit)
    .all<AbuseLogRow>();
  return results;
}

// ---- rate limits ----------------------------------------------------------------------------

/**
 * Count one `action` against the user's limits. Returns true (and records nothing) if a limit
 * is already reached, like MediaWiki's User::pingLimiter.
 */
export async function pingLimiter(ctx: Ctx, action: string, title: Title | null = null): Promise<boolean> {
  const buckets = limitBuckets(ctx.user, action);
  if (!buckets.length) return false;
  const db = ctx.db;
  const now = Date.now();
  const counts = await db.batch<{ n: number }>(
    buckets.map(([key, , secs]) =>
      db.prepare('SELECT count(*) AS n FROM ratelimit WHERE rl_key = ? AND rl_timestamp > ?').bind(key, new Date(now - secs * 1000).toISOString()),
    ),
  );
  const hit = buckets.find(([, max], i) => (counts[i].results[0]?.n ?? 0) >= max);
  if (hit) {
    await logAbuse(ctx, action, title, 'ratelimit', `${hit[0].split(':')[1]}: ${hit[1]} per ${hit[2]} s`);
    return true;
  }
  const stamp = new Date(now).toISOString();
  await db.batch(
    buckets.flatMap(([key, , secs]) => [
      db.prepare('DELETE FROM ratelimit WHERE rl_key = ? AND rl_timestamp <= ?').bind(key, new Date(now - secs * 1000).toISOString()),
      db.prepare('INSERT INTO ratelimit (rl_key, rl_timestamp) VALUES (?, ?)').bind(key, stamp),
    ]),
  );
  return false;
}

export const RATE_LIMIT_MESSAGE =
  'As an anti-abuse measure, you are limited from performing this action too many times in a short space of time, and you have exceeded this limit. Please try again in a few minutes.';

// ---- spam -----------------------------------------------------------------------------------

async function wikiBlacklist(db: DB): Promise<string[]> {
  const page = await getPage(db, Title.make(NS.MEDIAWIKI, 'Spam-blacklist'));
  if (!page) return [];
  return parseBlacklist((await getRevision(db, page.page_latest))?.rev_content ?? '');
}

/**
 * Check a save against $wgSpamRegex and the spam blacklist. Returns the text that triggered a
 * filter (and logs it), or null.
 */
export async function checkSpam(ctx: Ctx, action: string, title: Title, oldText: string, newText: string): Promise<string | null> {
  const regexHit = matchSpamRegex(newText, config.spamRegex);
  if (regexHit) {
    await logAbuse(ctx, action, title, 'spamregex', regexHit);
    return regexHit;
  }
  const added = addedLinks(oldText, newText);
  if (!added.length) return null;
  const hit = matchBlacklist(added, [...config.spamBlacklist, ...(await wikiBlacklist(ctx.db))]);
  if (hit) await logAbuse(ctx, action, title, 'spamblacklist', hit);
  return hit;
}

// ---- CAPTCHA (Cloudflare Turnstile) ---------------------------------------------------------

export function captchaSiteKey(): string | null {
  return env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? env.TURNSTILE_SITE_KEY : null;
}

/** Does this user have to solve a CAPTCHA for this kind of action? */
export function needsCaptcha(ctx: Ctx, trigger: 'createAccount' | 'addUrl'): boolean {
  return !!captchaSiteKey() && config.captcha[trigger] && !can(ctx.user, 'skipcaptcha');
}

/** Verify the submitted Turnstile token with Cloudflare. */
export async function verifyCaptcha(ctx: Ctx): Promise<boolean> {
  const token = ctx.param('cf-turnstile-response');
  if (!token || !env.TURNSTILE_SECRET_KEY) return false;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ctx.user.ip }),
    });
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch (e) {
    console.error('turnstile verification failed', e);
    return false;
  }
}

/** The Turnstile widget. It needs JavaScript; without it the form explains why it can't be sent. */
export function captchaHtml(siteKey: string): string {
  return (
    `<div class="mw-captcha"><p>To help protect the wiki against automated spam, please complete the check below.</p>` +
    `<div class="cf-turnstile" data-sitekey="${siteKey.replace(/[^A-Za-z0-9_-]/g, '')}"></div>` +
    `<noscript><p>This check needs JavaScript. If you can't enable it, ask an administrator for help.</p></noscript>` +
    `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></div>`
  );
}
