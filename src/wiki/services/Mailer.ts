/**
 * Outgoing email as a service, so the wiki works the same with email turned off.
 * Pick a provider with the MAIL_PROVIDER variable:
 *   cloudflare – Cloudflare Email Service through a `send_email` binding named SEND_EMAIL
 *   resend     – the Resend HTTP API, with the RESEND_API_KEY secret
 *   outbox     – development only: messages are stored in the mail_outbox table
 * MAIL_FROM is the sender address. Without a provider, `provider` is None and email features are hidden.
 */
import { Context, Effect, Layer, Option } from 'effect';
import { config } from '../config';
import { nowIso } from '../time';
import { Database, type DatabaseShape } from './Database';
import { MailError } from './errors';
import { featuresOf, WikiEnv, type MailProvider, type WikiBindings } from './WikiEnv';

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface MailerShape {
  readonly provider: Option.Option<MailProvider>;
  readonly send: (message: MailMessage) => Effect.Effect<void, MailError>;
}

export function makeMailer(env: WikiBindings, db: DatabaseShape, fetchImpl: typeof fetch = fetch): MailerShape {
  const provider = featuresOf(env).mail;
  const from = env.MAIL_FROM || 'wiki@localhost';
  const fail = (cause: unknown) => new MailError({ provider: provider ?? 'none', cause });

  const send = (m: MailMessage): Effect.Effect<void, MailError> => {
    switch (provider) {
      case 'cloudflare':
        return Effect.tryPromise({
          try: () => env.SEND_EMAIL!.send({ from: { name: config.siteName, email: from }, to: m.to, subject: m.subject, text: m.text }),
          catch: fail,
        }).pipe(Effect.asVoid);
      case 'resend':
        return Effect.tryPromise({
          try: async () => {
            const res = await fetchImpl('https://api.resend.com/emails', {
              method: 'POST',
              headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: `${config.siteName} <${from}>`, to: [m.to], subject: m.subject, text: m.text }),
            });
            if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
          },
          catch: fail,
        });
      case 'outbox':
        return db
          .run('INSERT INTO mail_outbox (mo_timestamp, mo_to, mo_subject, mo_text) VALUES (?, ?, ?, ?)', nowIso(), m.to, m.subject, m.text)
          .pipe(Effect.asVoid, Effect.mapError((e) => fail(e)));
      default:
        return Effect.fail(fail('email is not configured'));
    }
  };

  return { provider: Option.fromNullishOr(provider), send };
}

export class Mailer extends Context.Service<Mailer, MailerShape>()('kakia-wiki/Mailer') {
  static readonly layer = Layer.effect(Mailer)(
    Effect.gen(function* () {
      const env = yield* WikiEnv;
      const db = yield* Database;
      return makeMailer(env, db);
    }),
  );
}

/**
 * Send, logging (not failing) on errors: a failed notification must never break a save.
 * Succeeds with whether the message went out; false without a provider.
 */
export const trySend = (message: MailMessage): Effect.Effect<boolean, never, Mailer> =>
  Effect.gen(function* () {
    const mailer = yield* Mailer;
    if (Option.isNone(mailer.provider)) return false;
    return yield* mailer.send(message).pipe(
      Effect.as(true),
      Effect.catchTag('MailError', (e) => Effect.logError('sending mail failed', message.subject, e.cause).pipe(Effect.as(false))),
    );
  });
