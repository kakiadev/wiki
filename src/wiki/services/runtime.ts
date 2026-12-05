/**
 * The runtime that runs the wiki's effects inside the Worker.
 *
 * The bindings are the same for every request an isolate serves, so the services are built once
 * per isolate. Request-specific values (the user, the request) are passed to effects as arguments.
 *
 * `runWiki` runs an effect for one of Astro's entry points, which are Promise-based: the
 * middleware, page dispatch (dispatch.ts), api.php (api.ts) and file serving (files.ts). Everything
 * below them is effects.
 */
import { env } from 'cloudflare:workers';
import { type Effect, ManagedRuntime } from 'effect';
import { layerFromBindings, type WikiServices } from './layers';
import { featuresOf, type Features } from './WikiEnv';

let runtime: ManagedRuntime.ManagedRuntime<WikiServices, never> | undefined;

export function wikiRuntime(): ManagedRuntime.ManagedRuntime<WikiServices, never> {
  return (runtime ??= ManagedRuntime.make(layerFromBindings(env)));
}

export function runWiki<A, E>(effect: Effect.Effect<A, E, WikiServices>): Promise<A> {
  return wikiRuntime().runPromise(effect);
}

/** Which optional features the Worker's environment turns on, for synchronous callers. */
export function features(): Features {
  return featuresOf(env);
}

/** Is a mail provider configured? Email features are hidden without one. */
export const emailEnabled = (): boolean => features().mail !== null;
