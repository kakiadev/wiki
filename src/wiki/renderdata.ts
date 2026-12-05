/**
 * What rendering needs from the wiki: the text of transcluded pages, which pages exist, and the
 * files that [[File:…]] shows. The preprocessor and parser are effects that need this service, so
 * they run inside the request's effect and the lookups' failures are typed.
 *
 * The live implementation (renderdata.live.ts) reads D1; tests provide pages from memory.
 */
import { Context, Effect } from 'effect';
import type { FileInfo } from './media';
import type { TemplateSource } from './preprocessor';
import type { DatabaseError } from './services/errors';
import type { Title } from './title';

export interface RenderDataShape {
  /** The current wikitext of pages, keyed by Title.key (null: no such page). Redirects are followed once. */
  readonly templates: (titles: ReadonlyArray<Title>) => Effect.Effect<ReadonlyMap<string, TemplateSource | null>, DatabaseError>;
  /** The keys of the titles that exist. */
  readonly exists: (titles: ReadonlyArray<Title>) => Effect.Effect<ReadonlySet<string>, DatabaseError>;
  /** Uploaded files by DB key; missing files are left out. */
  readonly files: (names: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, FileInfo>, DatabaseError>;
}

export class RenderData extends Context.Service<RenderData, RenderDataShape>()('kakia-wiki/RenderData') {}

/** A wiki with no pages and no files: every link is red, every template missing. */
export const emptyRenderData: RenderDataShape = {
  templates: (titles) => Effect.succeed(new Map(titles.map((t) => [t.key, null]))),
  exists: () => Effect.succeed(new Set()),
  files: () => Effect.succeed(new Map()),
};
