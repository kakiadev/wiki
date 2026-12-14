import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { Effect, Option } from 'effect';
import { getCsrfToken, getSessionUser } from '../wiki/auth';
import { config } from '../wiki/config';
import { runWiki } from '../wiki/services/runtime';
import { anonymousUser, loadUser } from '../wiki/user';

/** Is this URL one of the wiki's routes? The rest of the site is left alone. */
const underPath = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);
const isWiki = (pathname: string) =>
  [config.articlePath, `${config.scriptPath}/index.php`, `${config.scriptPath}/api.php`, config.uploadPath].some((base) => underPath(pathname, base));

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = context.url;
  if (!isWiki(pathname)) return next();

  let ip = '127.0.0.1';
  try {
    ip = context.request.headers.get('cf-connecting-ip') ?? context.clientAddress ?? ip;
  } catch {
    /* clientAddress is unavailable in some dev setups */
  }

  context.locals.user = await runWiki(
    Effect.gen(function* () {
      const row = yield* getSessionUser(context.cookies);
      return Option.isSome(row) ? yield* loadUser(row.value, ip) : anonymousUser(ip);
    }),
  );
  // Uploaded files are cacheable and never take form posts: don't set the CSRF cookie on them.
  context.locals.csrfToken = underPath(pathname, config.uploadPath) ? '' : getCsrfToken(context.cookies, context.url.protocol === 'https:');

  let response = await next();
  try {
    response.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {
    // Some responses (e.g. fetched assets) have immutable headers; copy them.
    response = new Response(response.body, response);
  }
  const headers = response.headers;
  if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'private, no-cache, must-revalidate');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Wiki content can never contain scripts (the sanitizer strips them); CSP is defence in depth.
  // Only in production: the dev server injects inline scripts.
  // Uploaded files set their own, stricter policy.
  if (import.meta.env.PROD && !headers.has('Content-Security-Policy')) {
    // Cloudflare Turnstile (CAPTCHA) loads a script and an iframe from challenges.cloudflare.com.
    const turnstile = env.TURNSTILE_SITE_KEY ? ' https://challenges.cloudflare.com' : '';
    // Cloudflare Web Analytics, when turned on for the zone, injects its beacon script from
    // static.cloudflareinsights.com, which reports to cloudflareinsights.com.
    const analyticsScript = ' https://static.cloudflareinsights.com';
    const analyticsConnect = ' https://cloudflareinsights.com';
    headers.set(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'${turnstile}${analyticsScript}; connect-src 'self'${analyticsConnect}; frame-src 'self'${turnstile}; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`,
    );
  }
  return response;
});
