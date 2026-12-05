/**
 * Failures of the wiki's own operations, as typed errors (infrastructure failures are in
 * services/errors.ts).
 */
import { Data } from 'effect';

/** Someone else saved the page after the editor loaded it, so the save was not applied. */
export class EditConflict extends Data.TaggedError('EditConflict')<{
  readonly title: string;
  readonly baseRevId: number;
}> {}

/**
 * A guarded batch (delete, move, undelete, upload) found that the page changed since the user saw
 * it, or a concurrent change broke a uniqueness constraint. Nothing was written.
 */
export class ConcurrentChange extends Data.TaggedError('ConcurrentChange')<{
  readonly cause: unknown;
}> {}
