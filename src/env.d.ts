/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    user: import('./wiki/user').WikiUser;
    csrfToken: string;
  }
}

declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    /** Cloudflare Turnstile keys; CAPTCHAs are off unless both are set. */
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_SECRET_KEY?: string;
    /** Email: 'cloudflare' (send_email binding SEND_EMAIL), 'resend' (RESEND_API_KEY) or 'outbox' (development). */
    MAIL_PROVIDER?: string;
    MAIL_FROM?: string;
    RESEND_API_KEY?: string;
    SEND_EMAIL?: SendEmail;
    /** Uploaded files; uploads are disabled without it. */
    FILES?: R2Bucket;
    /** Cloudflare Images, for thumbnails; without it browsers scale the originals. */
    IMAGES?: ImagesBinding;
  }
}

interface Env {
  DB: D1Database;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  MAIL_PROVIDER?: string;
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  SEND_EMAIL?: SendEmail;
  FILES?: R2Bucket;
  IMAGES?: ImagesBinding;
}
