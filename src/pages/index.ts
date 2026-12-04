import type { APIRoute } from 'astro';
import { config } from '../wiki/config';
import { Title } from '../wiki/title';

export const GET: APIRoute = ({ redirect }) => redirect(Title.newFromText(config.mainPage)!.url(), 302);
