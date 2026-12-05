/**
 * The Worker's bindings and variables (see wrangler.jsonc and src/env.d.ts) as a service, so the
 * other services can be built from a real environment in production and from a fake one in tests.
 */
import { Context } from 'effect';

export type WikiBindings = Pick<
  Cloudflare.Env,
  'DB' | 'TURNSTILE_SITE_KEY' | 'TURNSTILE_SECRET_KEY' | 'MAIL_PROVIDER' | 'MAIL_FROM' | 'RESEND_API_KEY' | 'SEND_EMAIL' | 'FILES' | 'IMAGES'
>;

export class WikiEnv extends Context.Service<WikiEnv, WikiBindings>()('kakia-wiki/WikiEnv') {}

export type MailProvider = 'cloudflare' | 'resend' | 'outbox';

/** Which optional features this environment has turned on. Pure, so it can be used anywhere. */
export interface Features {
  /** The configured mail provider, if its binding or key is present. */
  readonly mail: MailProvider | null;
  /** The Turnstile site key, if both Turnstile keys are set. */
  readonly captchaSiteKey: string | null;
  /** Uploads need the R2 bucket. */
  readonly uploads: boolean;
  /** Thumbnails need the Images binding. */
  readonly thumbnails: boolean;
}

export function featuresOf(env: WikiBindings): Features {
  const provider = env.MAIL_PROVIDER;
  const mail: MailProvider | null =
    provider === 'cloudflare' && env.SEND_EMAIL ? 'cloudflare' : provider === 'resend' && env.RESEND_API_KEY ? 'resend' : provider === 'outbox' ? 'outbox' : null;
  return {
    mail,
    captchaSiteKey: env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? env.TURNSTILE_SITE_KEY : null,
    uploads: !!env.FILES,
    thumbnails: !!env.IMAGES,
  };
}
