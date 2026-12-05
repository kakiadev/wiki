/**
 * Failures of the wiki's infrastructure, as typed errors. Every service turns the exceptions of
 * the Cloudflare bindings and HTTP APIs it wraps into one of these, so they show up in the types
 * of the effects that can fail with them.
 */
import { Data } from 'effect';

/** A D1 query or batch failed. */
export class DatabaseError extends Data.TaggedError('DatabaseError')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Reading or writing the R2 file store failed, or it isn't configured. */
export class StorageError extends Data.TaggedError('StorageError')<{
  readonly operation: 'get' | 'put' | 'delete';
  readonly key: string;
  readonly cause: unknown;
}> {}

/** The Images binding couldn't make a thumbnail. */
export class ImageError extends Data.TaggedError('ImageError')<{
  readonly width: number;
  readonly cause: unknown;
}> {}

/** The mail provider refused or couldn't be reached. */
export class MailError extends Data.TaggedError('MailError')<{
  readonly provider: string;
  readonly cause: unknown;
}> {}

/** Turnstile couldn't be reached or answered something unexpected. */
export class CaptchaError extends Data.TaggedError('CaptchaError')<{
  readonly cause: unknown;
}> {}
