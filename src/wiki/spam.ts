/**
 * The pure parts of the anti-abuse checks (no D1 or Workers APIs), so they can be unit tested:
 * rate-limit buckets, external link extraction and the spam filters.
 */
import { config } from './config';
import { can, type WikiUser } from './user';

/** The rate-limit buckets [key, max, seconds] that apply to `user` for `action`. */
export function limitBuckets(user: WikiUser, action: string): [string, number, number][] {
  const limits = config.rateLimits[action];
  if (!limits || can(user, 'noratelimit')) return [];
  const out: [string, number, number][] = [];
  const add = (kind: string, id: string | number, limit?: [number, number]) => {
    if (limit) out.push([`${action}:${kind}:${id}`, limit[0], limit[1]]);
  };
  const newbie = !user.isAnon && !user.effectiveGroups.includes('autoconfirmed');
  if (user.isAnon) add('anon', user.ip, limits.anon);
  if (user.isAnon || newbie) add('ip', user.ip, limits.ip);
  if (newbie) add('newbie', user.id, limits.newbie);
  if (!user.isAnon) {
    // The most generous of 'user' and the user's own groups.
    const candidates = ['user', ...user.groups].map((g) => limits[g]).filter((l): l is [number, number] => !!l);
    const best = candidates.sort((x, y) => y[0] / y[1] - x[0] / x[1])[0];
    add('user', user.id, best);
  }
  return out;
}

// ---- spam -----------------------------------------------------------------------------------

const URL_RE = /(?:\b(?:https?|ftp):)?\/\/[^\s\[\]<>"{}|]+/gi;

/** External link URLs in `text`. */
export function externalLinks(text: string): string[] {
  return [...new Set((text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:!?)]+$/, '')))];
}

/** URLs in `newText` that weren't in `oldText` (only added links are checked, as in SpamBlacklist). */
export function addedLinks(oldText: string, newText: string): string[] {
  const old = new Set(externalLinks(oldText).map((u) => u.toLowerCase()));
  return externalLinks(newText).filter((u) => !old.has(u.toLowerCase()));
}

/** Blacklist lines: regex fragments, one per line, '#' starts a comment. */
export function parseBlacklist(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/(^|[^\\])#.*$/, '$1').trim())
    .filter(Boolean);
}

function compile(source: string, wrap: (s: string) => string): RegExp | null {
  try {
    return new RegExp(wrap(source), 'i');
  } catch {
    return null; // an invalid line on MediaWiki:Spam-blacklist must not break saving
  }
}

/** The first added URL matching a blacklist entry (matched from the start of the host name). */
export function matchBlacklist(urls: string[], entries: string[]): string | null {
  const regexes = entries.map((e) => compile(e, (s) => `^(?:(?:https?|ftp):)?\\/\\/+[a-z0-9_\\-.]*(?:${s})`)).filter((r): r is RegExp => !!r);
  for (const url of urls) if (regexes.some((r) => r.test(url))) return url;
  return null;
}

export function matchSpamRegex(text: string, patterns: string[]): string | null {
  for (const p of patterns) {
    const m = compile(p, (s) => s)?.exec(text);
    if (m) return m[0];
  }
  return null;
}
