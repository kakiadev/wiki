import type { AstroGlobal } from 'astro';
import { env } from 'cloudflare:workers';
import { checkCsrf } from './auth';
import type { DB } from './db';
import type { WikiUser } from './user';

export interface Ctx {
  astro: AstroGlobal;
  db: DB;
  user: WikiUser;
  csrfToken: string;
  url: URL;
  isPost: boolean;
  form: FormData | null;
  secure: boolean;
  /** Query string or form value. */
  param(name: string): string | null;
  redirect(url: string, status?: 301 | 302 | 303): Response;
  /** Was the submitted wpEditToken valid? */
  tokenOk(): boolean;
}

export async function makeContext(astro: AstroGlobal): Promise<Ctx> {
  const isPost = astro.request.method === 'POST';
  let form: FormData | null = null;
  if (isPost) {
    try {
      form = await astro.request.formData();
    } catch {
      form = new FormData();
    }
  }
  const url = astro.url;
  return {
    astro,
    db: env.DB,
    user: astro.locals.user,
    csrfToken: astro.locals.csrfToken,
    url,
    isPost,
    form,
    secure: url.protocol === 'https:',
    param(name) {
      const v = form?.get(name);
      if (typeof v === 'string') return v;
      return url.searchParams.get(name);
    },
    redirect(to, status = 302) {
      return astro.redirect(to, status);
    },
    tokenOk() {
      return checkCsrf(astro.cookies, form?.get('wpEditToken') ?? null);
    },
  };
}
