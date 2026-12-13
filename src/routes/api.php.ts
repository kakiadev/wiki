import type { APIRoute } from 'astro';
import { handleApi } from '../wiki/api';

export const prerender = false;

/** MediaWiki's Action API (a subset, see src/wiki/api.ts). */
export const GET: APIRoute = (context) => handleApi(context);
export const POST: APIRoute = (context) => handleApi(context);
