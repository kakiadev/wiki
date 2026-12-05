/**
 * The runtime that runs the wiki's effects inside the Worker.
 *
 * The bindings are the same for every request an isolate serves, so the services are built once
 * per isolate. Request-specific values (the user, the request) are passed to effects as arguments.
 *
 * `runWiki` is the bridge for code that is still Promise-based: it runs an effect and returns a
 * Promise, rejecting on failure as the old code threw. It goes away once the callers are effects.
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
