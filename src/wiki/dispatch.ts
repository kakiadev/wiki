/**
 * Request routing, like MediaWiki's index.php / ActionFactory.
 *   /wiki/Title                          → view
 *   /w/index.php?title=Title&action=X    → edit, submit, history, raw, protect, delete, move, …
 *   /w/index.php?title=Title&diff=N      → diff
 */
import { Effect } from 'effect';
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
import { runWiki } from './services/runtime';
import type { WikiEffect } from './services/layers';
import { isWatched } from './watchlist';

/**
 * Handle a page request: the result to render (or a Response), and whether the current user
 * watches the page shown (null when there's no watch star).
 */
export function handleRequest(astro: AstroGlobal, rawTitle: string | null): Promise<{ ctx: Ctx; result: View | Response; watched: boolean | null }> {
  return runWiki(
    Effect.gen(function* () {
      const ctx = yield* Effect.promise(() => makeContext(astro));
      const result = yield* route(ctx, rawTitle);
      const title = result instanceof Response ? null : result.title;
      const watched = title && !title.isSpecial && title.canExist && !ctx.user.isAnon ? yield* isWatched(ctx.user.id, title) : null;
      return { ctx, result, watched };
    }),
  );
}

function route(ctx: Ctx, rawTitle: string | null): WikiEffect<View | Response> {
  return Effect.gen(function* () {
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

    if (title.isSpecial) return yield* runSpecialPage(ctx, title);
    // Media:X is a link target for the file itself; as a page, it is the file's description page.
    if (title.ns === NS.MEDIA) return ctx.redirect(Title.make(NS.FILE, title.dbKey).url());

    const action = (ctx.param('action') ?? 'view').toLowerCase();
    if (ctx.param('diff') !== null && action === 'view') return yield* diffAction(ctx, title);

    switch (action) {
      case 'view':
        return yield* viewAction(ctx, title);
      case 'edit':
      case 'submit':
        return yield* editAction(ctx, title);
      case 'history':
        return yield* historyAction(ctx, title);
      case 'raw':
        return yield* rawAction(ctx, title);
      case 'rollback':
        return yield* rollbackAction(ctx, title);
      case 'purge':
        return yield* purgeAction(ctx, title);
      case 'delete':
        return yield* deleteAction(ctx, title);
      case 'move':
        return moveAction(ctx, title);
      case 'watch':
      case 'unwatch':
        return yield* watchAction(ctx, title, action === 'watch');
      case 'protect':
      case 'unprotect':
        return yield* protectAction(ctx, title);
      default:
        return errorView('No such action', 'The action specified by the URL is not recognized by the wiki.', 400, title);
    }
  });
}
