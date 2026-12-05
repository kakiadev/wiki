/**
 * Cloudflare Turnstile as a service. CAPTCHAs are off unless both TURNSTILE_SITE_KEY and
 * TURNSTILE_SECRET_KEY are set.
 */
import { Context, Effect, Layer, Option } from 'effect';
import { CaptchaError } from './errors';
import { featuresOf, WikiEnv, type WikiBindings } from './WikiEnv';

export interface CaptchaShape {
  readonly siteKey: Option.Option<string>;
  /** Did Turnstile accept this response token? False when CAPTCHAs are off or the token is empty. */
  readonly verify: (token: string, ip: string) => Effect.Effect<boolean, CaptchaError>;
}

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function makeCaptcha(env: WikiBindings, fetchImpl: typeof fetch = fetch): CaptchaShape {
  const siteKey = Option.fromNullishOr(featuresOf(env).captchaSiteKey);
  const secret = env.TURNSTILE_SECRET_KEY;
  return {
    siteKey,
    verify: (token, ip) => {
      if (!token || !secret || Option.isNone(siteKey)) return Effect.succeed(false);
      return Effect.tryPromise({
        try: async () => {
          const res = await fetchImpl(SITEVERIFY, { method: 'POST', body: new URLSearchParams({ secret, response: token, remoteip: ip }) });
          const data = (await res.json()) as { success?: boolean };
          return data.success === true;
        },
        catch: (cause) => new CaptchaError({ cause }),
      });
    },
  };
}

export class Captcha extends Context.Service<Captcha, CaptchaShape>()('kakia-wiki/Captcha') {
  static readonly layer = Layer.effect(Captcha)(Effect.map(Effect.service(WikiEnv), (env) => makeCaptcha(env)));
}

/** Verify a Turnstile token, treating an unreachable Turnstile as a failed check (logged). */
export const verifyCaptchaToken = (token: string, ip: string): Effect.Effect<boolean, never, Captcha> =>
  Effect.gen(function* () {
    const captcha = yield* Captcha;
    return yield* captcha
      .verify(token, ip)
      .pipe(Effect.catchTag('CaptchaError', (e) => Effect.logError('turnstile verification failed', e.cause).pipe(Effect.as(false))));
  });
