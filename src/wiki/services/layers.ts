/**
 * How the services fit together. `servicesLayer` builds every service from a WikiEnv; the
 * runtime provides the real Worker environment, and tests provide a fake one.
 */
import { type Effect, Layer } from 'effect';
import { Captcha } from './Captcha';
import { Database } from './Database';
import { FileStore } from './FileStore';
import { Mailer } from './Mailer';
import { Thumbnailer } from './Thumbnailer';
import type { DatabaseError, StorageError } from './errors';
import { WikiEnv, type WikiBindings } from './WikiEnv';

/** Every service the wiki's effects may need. */
export type WikiServices = WikiEnv | Database | FileStore | Thumbnailer | Mailer | Captcha;

/** The infrastructure failures a request handler can end with; the runtime turns them into a 500. */
export type WikiError = DatabaseError | StorageError;

/** An effect of the wiki's request handling: needs some of the services, may fail with WikiError. */
export type WikiEffect<A> = Effect.Effect<A, WikiError, WikiServices>;

export const servicesLayer: Layer.Layer<Exclude<WikiServices, WikiEnv>, never, WikiEnv> = Layer.mergeAll(
  FileStore.layer,
  Thumbnailer.layer,
  Captcha.layer,
  Mailer.layer.pipe(Layer.provideMerge(Database.layer)),
);

/** All services, built from the given bindings. */
export const layerFromBindings = (bindings: WikiBindings): Layer.Layer<WikiServices> =>
  servicesLayer.pipe(Layer.provideMerge(Layer.succeed(WikiEnv, bindings)));
