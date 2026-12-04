const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** MediaWiki's default date format: "08:21, 3 December 2026" (UTC). */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Parse an expiry such as "infinite", "1 day", "2 weeks", "3 months" or an ISO date.
 * Returns null for infinite, undefined if invalid.
 */
export function parseExpiry(input: string, now = new Date()): string | null | undefined {
  const s = input.trim().toLowerCase();
  if (s === '' || s === 'infinite' || s === 'indefinite' || s === 'infinity' || s === 'never') return null;
  const m = /^(\d+)\s*(minute|hour|day|week|month|year)s?$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const d = new Date(now);
    switch (m[2]) {
      case 'minute': d.setUTCMinutes(d.getUTCMinutes() + n); break;
      case 'hour': d.setUTCHours(d.getUTCHours() + n); break;
      case 'day': d.setUTCDate(d.getUTCDate() + n); break;
      case 'week': d.setUTCDate(d.getUTCDate() + 7 * n); break;
      case 'month': d.setUTCMonth(d.getUTCMonth() + n); break;
      case 'year': d.setUTCFullYear(d.getUTCFullYear() + n); break;
    }
    return d.toISOString();
  }
  const d = new Date(input);
  if (!isNaN(d.getTime()) && d > now) return d.toISOString();
  return undefined;
}

export const EXPIRY_OPTIONS: [string, string][] = [
  ['infinite', 'indefinite'],
  ['1 hour', '1 hour'],
  ['1 day', '1 day'],
  ['1 week', '1 week'],
  ['2 weeks', '2 weeks'],
  ['1 month', '1 month'],
  ['3 months', '3 months'],
  ['6 months', '6 months'],
  ['1 year', '1 year'],
];
