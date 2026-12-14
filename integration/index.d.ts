import type { AstroIntegration } from 'astro';
import type { Options } from '../src/wiki/config';

/**
 * Settings for the wiki; anything left out keeps its default (see src/wiki/config.ts).
 * Objects are merged key by key, everything else is replaced.
 */
export type KakiaWikiOptions = Options;

/** Kakia Wiki as an Astro integration. Needs the Cloudflare adapter and a D1 database bound as DB. */
export default function kakiaWiki(options?: KakiaWikiOptions): AstroIntegration;

export function checkOptions(options: Record<string, unknown>): { articlePath: string; scriptPath: string; uploadPath: string };
