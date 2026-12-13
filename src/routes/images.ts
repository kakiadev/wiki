import type { APIRoute } from 'astro';
import { serveFile } from '../wiki/files';

export const prerender = false;

/** Uploaded files and thumbnails (see src/wiki/files.ts). */
export const GET: APIRoute = (context) => serveFile(context);
export const HEAD: APIRoute = async (context) => {
  const res = await serveFile(context);
  return new Response(null, { status: res.status, headers: res.headers });
};
