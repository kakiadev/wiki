/**
 * Image resizing with the Cloudflare Images binding (IMAGES). Optional: without the binding, or
 * for formats it can't write, `resize` returns None and the browser scales the original.
 */
import { Context, Effect, Layer, Option } from 'effect';
import { ImageError } from './errors';
import { WikiEnv } from './WikiEnv';

/** Formats the Images binding can write. */
export const RASTER_OUTPUT = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface Thumbnail {
  readonly data: ArrayBuffer;
  readonly contentType: string;
}

export interface ThumbnailerShape {
  readonly enabled: boolean;
  readonly resize: (original: ReadableStream, mime: string, width: number) => Effect.Effect<Option.Option<Thumbnail>, ImageError>;
}

export function makeThumbnailer(images: ImagesBinding | undefined): ThumbnailerShape {
  return {
    enabled: !!images,
    resize: (original, mime, width) => {
      if (!images || !RASTER_OUTPUT.has(mime)) return Effect.succeed(Option.none());
      return Effect.tryPromise({
        try: async () => {
          const result = await images
            .input(original)
            .transform({ width })
            .output({ format: mime as 'image/png' | 'image/jpeg' | 'image/webp' });
          return Option.some({ data: await new Response(result.image()).arrayBuffer(), contentType: result.contentType() });
        },
        catch: (cause) => new ImageError({ width, cause }),
      });
    },
  };
}

export class Thumbnailer extends Context.Service<Thumbnailer, ThumbnailerShape>()('kakia-wiki/Thumbnailer') {
  static readonly layer = Layer.effect(Thumbnailer)(Effect.map(Effect.service(WikiEnv), (env) => makeThumbnailer(env.IMAGES)));
}
