import type { APIRoute } from 'astro';
import logo from './logo.svg?raw';

export const prerender = false;

/** The default logo and favicon (config.logo is null). */
export const GET: APIRoute = () =>
  new Response(logo, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
