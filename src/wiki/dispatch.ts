/**
 * Request routing, like MediaWiki's index.php / ActionFactory.
 *   /wiki/Title                          → view
 *   /w/index.php?title=Title&action=X    → edit, submit, history, raw, protect, delete, move, …
 *   /w/index.php?title=Title&diff=N      → diff
 */
import type { AstroGlobal } from 'astro';
import { diffAction, editAction, historyAction, protectAction, purgeAction, rawAction, rollbackAction, viewAction, watchAction } from './actions';
import { config } from './config';
import { deleteAction, moveAction } from './pageops';
import { makeContext, type Ctx } from './context';
import { escapeHtml } from './html';
import { isPublicSpecial, runSpecialPage } from './specials';
import { NS, Title } from './title';
import { can } from './user';
import { errorView, type View } from './views';

export async function handleRequest(astro: AstroGlobal, rawTitle: string | null): Promise<{ ctx: Ctx; result: View | Response }> {
  const ctx = await makeContext(astro);
  return { ctx, result: await route(ctx, rawTitle) };
}

async function route(ctx: Ctx, rawTitle: string | null): Promise<View | Response> {
  const text = rawTitle ?? ctx.url.searchParams.get('title') ?? ctx.form?.get('title')?.toString() ?? '';
  if (text === '') return ctx.redirect(Title.newFromText(config.mainPage)!.url());

  const title = Title.newFromText(text);
  if (!title || title.isExternal) {
    return errorView(
      'Bad title',
      `The requested page title is invalid: "${escapeHtml(text)}". It may be empty or contain characters that cannot be used in titles.`,
      400,
    );
  }
  if (title.fragment && !title.dbKey) return ctx.redirect(Title.newFromText(config.mainPage)!.url());

  // Redirect to the canonical URL (e.g. /wiki/main_page → /wiki/Main_Page).
  if (rawTitle !== null && !ctx.isPost && title.prefixedDbKey !== rawTitle.replace(/ /g, '_')) {
    return ctx.redirect(title.url() + ctx.url.search, 301);
  }

  if (!can(ctx.user, 'read') && !(title.isSpecial && isPublicSpecial(title))) {
    return errorView(
      'Login required',
      `Please <a href="/wiki/Special:UserLogin?returnto=${encodeURIComponent(title.prefixedDbKey)}">log in</a> to view other pages.`,
      401,
      title,
    );
  }

  if (title.isSpecial) return runSpecialPage(ctx, title);
  // Media:X is a link target for the file itself; as a page, it is the file's description page.
  if (title.ns === NS.MEDIA) return ctx.redirect(Title.make(NS.FILE, title.dbKey).url());

  const action = (ctx.param('action') ?? 'view').toLowerCase();
  if (ctx.param('diff') !== null && action === 'view') return diffAction(ctx, title);

  switch (action) {
    case 'view':
      return viewAction(ctx, title);
    case 'edit':
    case 'submit':
      return editAction(ctx, title);
    case 'history':
      return historyAction(ctx, title);
    case 'raw':
      return rawAction(ctx, title);
    case 'rollback':
      return rollbackAction(ctx, title);
    case 'purge':
      return purgeAction(ctx, title);
    case 'delete':
      return deleteAction(ctx, title);
    case 'move':
      return moveAction(ctx, title);
    case 'watch':
    case 'unwatch':
      return watchAction(ctx, title, action === 'watch');
    case 'protect':
    case 'unprotect':
      return protectAction(ctx, title);
    default:
      return errorView('No such action', 'The action specified by the URL is not recognized by the wiki.', 400, title);
  }
}
