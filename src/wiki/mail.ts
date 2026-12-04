/**
 * Outgoing email behind a small interface, so the wiki works the same with email turned off.
 * Pick a provider with the MAIL_PROVIDER variable:
 *   cloudflare – Cloudflare Email Service through a `send_email` binding named SEND_EMAIL
 *   resend     – the Resend HTTP API, with the RESEND_API_KEY secret
 *   outbox     – development only: messages are stored in the mail_outbox table
 * MAIL_FROM is the sender address. Without a provider, email features are hidden.
 */
import { env } from 'cloudflare:workers';
import { config } from './config';
import type { DB } from './db';
import { nowIso } from './time';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

function from(): string {
  return env.MAIL_FROM || `wiki@localhost`;
}

export function getMailer(db: DB): Mailer | null {
  switch (env.MAIL_PROVIDER) {
    case 'cloudflare': {
      const binding = env.SEND_EMAIL;
      if (!binding) return null;
      return {
        async send(m) {
          await binding.send({ from: { name: config.siteName, email: from() }, to: m.to, subject: m.subject, text: m.text });
        },
      };
    }
    case 'resend': {
      const key = env.RESEND_API_KEY;
      if (!key) return null;
      return {
        async send(m) {
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: `${config.siteName} <${from()}>`, to: [m.to], subject: m.subject, text: m.text }),
          });
          if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
        },
      };
    }
    case 'outbox':
      return {
        async send(m) {
          await db.prepare('INSERT INTO mail_outbox (mo_timestamp, mo_to, mo_subject, mo_text) VALUES (?, ?, ?, ?)').bind(nowIso(), m.to, m.subject, m.text).run();
        },
      };
    default:
      return null;
  }
}

export function emailEnabled(): boolean {
  return ['cloudflare', 'resend', 'outbox'].includes(env.MAIL_PROVIDER ?? '');
}

/** Send, logging (not throwing) on failure: a failed notification must never break a save. */
export async function trySend(db: DB, message: MailMessage): Promise<boolean> {
  const mailer = getMailer(db);
  if (!mailer) return false;
  try {
    await mailer.send(message);
    return true;
  } catch (e) {
    console.error('sending mail failed', message.subject, e);
    return false;
  }
}
