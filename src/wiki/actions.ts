/**
 * Page actions: view, edit/submit, history, diff, raw, protect.
 */
import { Effect, Option } from 'effect';
import { config } from './config';
import type { Ctx } from './context';
import {
  byteLength,
  getAdjacentRevisionId,
  getEditRestriction,
  getHistory,
  getLogs,
  getOrCreateActor,
  getPage,
  getPageById,
  getPageTexts,
  getRestriction,
  getRevision,
  logStatement,
  pagesExist,
  saveRevision,
  type PageRow,
  type RevisionRow,
} from './db';
import { categoryInfo, categoryListing } from './category';
import { diffRows, merge3 } from './diff';
import { linkDataFromParse, linksUpdateStatements } from './links';
import { searchIndexStatements } from './search';
import { captchaHtml, captchaSiteKey, checkSpam, logAbuse, needsCaptcha, pingLimiter, RATE_LIMIT_MESSAGE, verifyCaptcha } from './antispam';
import { addedLinks } from './spam';
import { getParserCache, purgeParserCache, saveParserCache, touchBacklinksStatements } from './parsercache';
import { logListHtml, userLinkHtml } from './format';
import { deletedNotice } from './pageops';
import { filePageSections, getFiles } from './files';
import { isWatched, markSeen, notifyWatchersStatement, setWatched } from './watchlist';
import { sendEditNotifications } from './email';
import { escapeAttr, escapeHtml } from './html';
import { getRedirectTarget, parse, preSaveTransform, type ParseOutput } from './parser';
import { preprocess, substituteTemplates } from './preprocessor';
import { getSection, replaceSection, sectionHeading } from './sections';
import { formatTime, nowIso, parseExpiry } from './time';
import { NS, Title } from './title';
import { can, editPermissionErrors, PROTECTION_LEVELS } from './user';
import { errorView, type ArticleView, type DiffView, type EditView, type HistoryView, type ProtectView, type View } from './views';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';

/**
 * The parser and preprocessor still take Promise callbacks for the data they need. These run the
 * lookups as effects with the services of the current request.
 */
export function parserData(ctx: Ctx) {
  return Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context<Database>());
    return {
      linkExists: (titles: Title[]) => run(pagesExist(titles)),
      fetchTemplates: (titles: Title[]) => run(getPageTexts(titles)),
      fileInfo: (names: string[]) => run(getFiles(names)),
      server: ctx.url.origin,
    };
  });
}

export function render(ctx: Ctx, text: string, title: Title, editSections: boolean) {
  return Effect.gen(function* () {
    const data = yield* parserData(ctx);
    return yield* Effect.promise(() => parse(text, { title, editSections, ...data }));
  });
}

/**
 * After a save (or for Special:RefreshLinks): parse the revision once and update the link tables
 * and the search index.
 * Failures are logged, never shown to the editor: the edit itself has already been saved.
 */
export function updatePageLinks(
  ctx: Ctx,
  title: Title,
  pageId: number,
  revId: number,
  text: string,
  opts: { created?: boolean; touchBacklinks?: boolean } = {},
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const page = Option.getOrNull(yield* getPageById(pageId));
    const out = yield* render(ctx, text, title, true);
    yield* db.batch([
      ...linksUpdateStatements(db, pageId, revId, title, linkDataFromParse(title, out)),
      // MediaWiki's SearchUpdate.
      ...searchIndexStatements(db, pageId, revId, title, text),
      // Pages that transclude this one (or link to it, if it was just created) must re-render.
      ...(opts.touchBacklinks === false ? [] : touchBacklinksStatements(db, title, !!opts.created)),
    ]);
    // The save already rendered the page: keep that for the first view.
    if (page && page.page_latest === revId) yield* saveParserCache(pageId, revId, page.page_touched, out);
    return out;
  }).pipe(
    // Logged, not shown: by now the change itself has been saved.
    Effect.catchCause((cause) => Effect.logError('links update failed', title.prefixedText, cause).pipe(Effect.as(null))),
  );
}

/** MediaWiki's pre-save transform: {{subst:}} first, then signatures and the pipe trick. */
export function pst(ctx: Ctx, text: string, title: Title): WikiEffect<string> {
  return Effect.gen(function* () {
    const { linkExists, fetchTemplates, server } = yield* parserData(ctx);
    const substituted = yield* Effect.promise(() =>
      substituteTemplates(text.replace(/\r\n?/g, '\n'), { title, now: new Date(), linkExists, fetchTemplates, server }),
    );
    return preSaveTransform(substituted, ctx.user.name, ctx.user.isAnon);
  });
}

/** Transcluded pages with their existence, sorted like MediaWiki's list. */
function templateList(ctx: Ctx, titles: Title[]): WikiEffect<{ title: Title; exists: boolean }[]> {
  return Effect.gen(function* () {
    if (!titles.length) return [];
    const existing = yield* pagesExist(titles);
    return titles
      .map((t) => ({ title: t, exists: existing.has(t.key) }))
      .sort((a, b) => a.title.ns - b.title.ns || (a.title.dbKey < b.title.dbKey ? -1 : a.title.dbKey > b.title.dbKey ? 1 : 0));
  });
}

function tabState(ctx: Ctx, title: Title) {
  return Effect.gen(function* () {
    const subject = title.subjectPage();
    const talk = title.talkPage();
    const existing = yield* pagesExist([subject, talk]);
    return { pageExists: existing.has(title.key), talkExists: existing.has(talk.key), subjectExists: existing.has(subject.key) };
  });
}

// ---- view -----------------------------------------------------------------------------------

export function viewAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const oldidParam = ctx.param('oldid');
    if (oldidParam) {
      const rev = Option.getOrNull(yield* getRevision(Number(oldidParam)));
      if (!rev) return errorView('Revision not found', `The revision #${escapeHtml(oldidParam)} of the page does not exist.`, 404, title);
      const revTitle = Title.make(rev.page_namespace!, rev.page_title!);
      return yield* renderRevision(ctx, revTitle, rev, null);
    }

    const page = Option.getOrNull(yield* getPage(title));
    if (!page) {
      const tabs = yield* tabState(ctx, title);
      const restriction = Option.getOrNull(yield* getEditRestriction(title, null));
      const errors = yield* editPermissionErrors(ctx.user, title, null);
      return {
        kind: 'missing',
        heading: title.prefixedText,
        title,
        action: 'view',
        status: 404,
        noindex: true,
        canCreate: errors.length === 0,
        protectedLevel: restriction?.level ?? null,
        categoryListing: title.ns === NS.CATEGORY ? yield* categoryListing(ctx, title) : undefined,
        deletedNotice: (yield* deletedNotice(ctx, title, false)) || undefined,
        ...(title.ns === NS.FILE ? yield* filePageSections(ctx, title) : {}),
        ...tabs,
      };
    }

    const rev = Option.getOrNull(yield* getRevision(page.page_latest));
    if (!rev) return errorView('Error', 'The current revision of this page is missing.', 500, title);
    if (!ctx.user.isAnon) yield* markSeen(ctx.user.id, title);

    // Follow redirects (one hop), unless ?redirect=no.
    if (page.page_is_redirect && ctx.param('redirect') !== 'no') {
      const target = getRedirectTarget(rev.rev_content ?? '');
      if (target) {
        if (target.isExternal || target.isSpecial) return ctx.redirect(target.url());
        const targetPage = Option.getOrNull(yield* getPage(target));
        const targetRev = targetPage ? Option.getOrNull(yield* getRevision(targetPage.page_latest)) : null;
        const from = `<span class="mw-redirectedfrom">(Redirected from <a href="${escapeAttr(title.url({ redirect: 'no' }))}" class="mw-redirect">${escapeHtml(title.prefixedText)}</a>)</span>`;
        if (targetPage && targetRev) {
          const view = yield* renderRevision(ctx, target, targetRev, targetPage);
          if ('kind' in view && view.kind === 'article') view.subtitle = from + (view.subtitle ?? '');
          return view;
        }
        // Redirect to a missing page: show the redirect page itself.
      }
    }
    return yield* renderRevision(ctx, title, rev, page);
  });
}

function renderRevision(ctx: Ctx, title: Title, rev: RevisionRow, page: PageRow | null): WikiEffect<View> {
  return Effect.gen(function* () {
    const isLatest = rev.rev_id === rev.page_latest;
    const text = rev.rev_content ?? '';
    // The latest revision comes from the parser cache when it's still valid.
    const cached = isLatest && page ? Option.getOrNull(yield* getParserCache(page)) : null;
    let out: Pick<ParseOutput, 'html' | 'headings' | 'categories' | 'redirect'>;
    let cacheNote: string;
    if (cached) {
      out = { ...cached, categories: cached.categories.map((c) => Title.make(NS.CATEGORY, c)), redirect: getRedirectTarget(text) };
      cacheNote = `<!-- Parser cache hit: rendered ${cached.time}, revision ${rev.rev_id} -->`;
    } else {
      const parsed = yield* render(ctx, text, title, isLatest);
      out = parsed;
      if (isLatest && page) yield* saveParserCache(page.page_id, rev.rev_id, page.page_touched, parsed);
      cacheNote = isLatest && page ? `<!-- Parser cache miss: saved revision ${rev.rev_id} -->` : '';
    }
    const tabs = yield* tabState(ctx, title);
    const restriction = page ? Option.getOrNull(yield* getEditRestriction(title, page)) : null;

    const catInfo = yield* categoryInfo(out.categories.map((c) => c.dbKey));
    let html = out.html + (cacheNote ? '\n' + cacheNote : '');
    if (out.redirect) {
      const t = out.redirect;
      const exists = t.isExternal || (yield* pagesExist([t])).has(t.key);
      const href = exists ? t.url() : t.url({ action: 'edit', redlink: 1 });
      html =
        `<div class="redirectMsg"><p>Redirect to:</p><ul class="redirectText"><li><a href="${escapeAttr(href)}"${exists ? '' : ' class="new"'}>${escapeHtml(
          t.prefixedText + (t.fragment ? '#' + t.fragment : ''),
        )}</a></li></ul></div>` + html;
    }

    let subtitle: string | undefined;
    if (!isLatest) {
      const prev = Option.getOrNull(yield* getAdjacentRevisionId(rev.rev_page, rev.rev_id, 'prev'));
      const next = Option.getOrNull(yield* getAdjacentRevisionId(rev.rev_page, rev.rev_id, 'next'));
      const link = (href: string, label: string) => `<a href="${escapeAttr(href)}">${label}</a>`;
      subtitle =
        `<div class="mw-revision"><div id="mw-revision-info">Revision as of ${escapeHtml(formatTime(rev.rev_timestamp))} by ${userLinkHtml(rev.actor_name, !rev.actor_user)}` +
        (rev.rev_comment ? ` <span class="comment">(${escapeHtml(rev.rev_comment)})</span>` : '') +
        `</div><div id="mw-revision-nav">(` +
        (prev
          ? link(title.url({ diff: 'prev', oldid: rev.rev_id }), 'diff') + ') ' + link(title.url({ oldid: prev }), '← Older revision')
          : 'diff) ← Older revision') +
        ' | ' +
        link(title.url(), 'Latest revision') +
        ' (' +
        link(title.url({ diff: 'cur', oldid: rev.rev_id }), 'diff') +
        ') | ' +
        (next
          ? link(title.url({ oldid: next }), 'Newer revision →') + ' (' + link(title.url({ diff: 'next', oldid: rev.rev_id }), 'diff') + ')'
          : 'Newer revision → (diff)') +
        `</div></div>`;
    }

    const view: ArticleView = {
      kind: 'article',
      heading: title.prefixedText,
      title,
      action: 'view',
      html,
      headings: out.headings,
      // Hidden categories (__HIDDENCAT__) aren't shown on their members, as in MediaWiki.
      categories: out.categories.filter((c) => !catInfo.get(c.dbKey)?.hidden).map((c) => ({ title: c, exists: !!catInfo.get(c.dbKey)?.exists })),
      revision: { id: rev.rev_id, timestamp: rev.rev_timestamp, isLatest, userName: rev.actor_name, comment: rev.rev_comment },
      redirectTarget: out.redirect,
      protectedLevel: restriction?.level ?? null,
      subtitle,
      noindex: !isLatest,
      ...tabs,
    };
    if (title.ns === NS.FILE) Object.assign(view, yield* filePageSections(ctx, title));
    if (title.ns === NS.CATEGORY) {
      view.categoryListing = yield* categoryListing(ctx, title);
      view.hiddenCategory = !!(yield* categoryInfo([title.dbKey])).get(title.dbKey)?.hidden;
    }
    return view;
  });
}

// ---- raw ------------------------------------------------------------------------------------

export function rawAction(ctx: Ctx, title: Title): WikiEffect<Response> {
  return Effect.gen(function* () {
    const oldid = ctx.param('oldid');
    let text: string | null = null;
    if (oldid) {
      text = Option.getOrNull(yield* getRevision(Number(oldid)))?.rev_content ?? null;
    } else {
      const page = Option.getOrNull(yield* getPage(title));
      if (page) text = Option.getOrNull(yield* getRevision(page.page_latest))?.rev_content ?? null;
    }
    if (text === null) return new Response('', { status: 404, headers: { 'Content-Type': 'text/x-wiki; charset=UTF-8' } });
    return new Response(text, { headers: { 'Content-Type': 'text/x-wiki; charset=UTF-8', 'Cache-Control': 'private, max-age=0' } });
  });
}

// ---- edit / submit --------------------------------------------------------------------------

export function editAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    if (!title.canExist) return errorView('Bad title', 'This page cannot be edited.', 400, title);
    const page = Option.getOrNull(yield* getPage(title));
    const latest = page ? Option.getOrNull(yield* getRevision(page.page_latest)) : null;
    const tabs = yield* tabState(ctx, title);
    const restriction = Option.getOrNull(yield* getEditRestriction(title, page));
    const errors = yield* editPermissionErrors(ctx.user, title, page);
    const sectionParam = ctx.param('section') ?? ctx.param('wpSection') ?? '';
    const section = sectionParam === 'new' ? 'new' : /^\d+$/.test(sectionParam) ? sectionParam : '';
    const canMinor = !ctx.user.isAnon && can(ctx.user, 'minoredit') && !!page;

    const base: Omit<EditView, 'text' | 'baseRevId'> = {
      kind: 'edit',
      heading: title.prefixedText,
      title,
      action: 'edit',
      noindex: true,
      summary: '',
      minor: false,
      canMinor,
      section,
      errors,
      notices: [],
      isNew: !page,
      protectedLevel: restriction?.level ?? null,
      // Like MediaWiki's default preference, pages you edit are added to your watchlist.
      watchThis: ctx.user.isAnon ? undefined : ctx.isPost ? ctx.param('wpWatchthis') === '1' : true,
      ...tabs,
    };

    if (!ctx.isPost) {
      let text = latest?.rev_content ?? '';
      let oldid: number | undefined;
      const oldidParam = ctx.param('oldid');
      if (oldidParam && page) {
        const old = Option.getOrNull(yield* getRevision(Number(oldidParam)));
        if (old && old.rev_page === page.page_id && old.rev_id !== page.page_latest) {
          text = old.rev_content ?? '';
          oldid = old.rev_id;
          base.notices.push(
            `<strong>Warning:</strong> You are editing an out-of-date revision of this page (${escapeHtml(formatTime(old.rev_timestamp))}). If you publish it, any changes made since this revision will be lost.`,
          );
        }
      }
      const undo = Number(ctx.param('undo')) || 0;
      let undoDiff: ReturnType<typeof diffRows> | undefined;
      if (undo && page && latest) {
        // Undo: merge "revision `undo` → revision `undoafter`" into the current text (diff3).
        const undoRev = Option.getOrNull(yield* getRevision(undo));
        const afterId = Number(ctx.param('undoafter')) || undoRev?.rev_parent_id || 0;
        const afterRev = afterId ? Option.getOrNull(yield* getRevision(afterId)) : null;
        const merged =
          undoRev && afterRev && undoRev.rev_page === page.page_id && afterRev.rev_page === page.page_id && afterRev.rev_id < undoRev.rev_id
            ? merge3(undoRev.rev_content ?? '', latest.rev_content ?? '', afterRev.rev_content ?? '')
            : null;
        if (merged === null || !undoRev) {
          base.notices.push('The edit could not be undone due to conflicting intermediate edits.');
        } else {
          text = merged;
          undoDiff = diffRows(latest.rev_content ?? '', merged);
          const who = undoRev.actor_name;
          const range =
            afterRev && afterRev.rev_id !== undoRev.rev_parent_id ? `revisions ${afterRev.rev_id + 1}–${undoRev.rev_id}` : `revision ${undoRev.rev_id}`;
          base.summary = `Undo ${range} by [[Special:Contributions/${who}|${who}]] ([[User talk:${who}|talk]])`;
          base.notices.push(
            'The edit can be undone. Please check the comparison below to verify that this is what you want to do, and then publish the changes below to finish undoing the edit.',
          );
        }
      }
      if (undoDiff) {
        return { ...base, text, baseRevId: page!.page_latest, diff: undoDiff };
      }
      if (section === 'new') {
        text = '';
      } else if (section) {
        const s = getSection(text, Number(section));
        if (s === null) return errorView('Section not found', `There is no section ${escapeHtml(section)} on this page.`, 404, title);
        text = s;
        base.summary = `/* ${sectionHeading(latest?.rev_content ?? '', Number(section)) ?? ''} */ `;
      }
      if (!page && title.ns === NS.MEDIAWIKI) text = '';
      if (!page) {
        const notice = yield* deletedNotice(ctx, title, true);
        if (notice) base.notices.push(notice);
      }
      // "Templates used on this page", like MediaWiki's edit form.
      const { linkExists, fetchTemplates, server } = yield* parserData(ctx);
      const used = text.includes('{{')
        ? (yield* Effect.promise(() => preprocess(text, { title, now: new Date(), fetchTemplates, linkExists, server }))).templates
        : [];
      return { ...base, text, baseRevId: page?.page_latest ?? 0, oldid, templates: yield* templateList(ctx, used) };
    }

    // POST: action=submit
    const text = (ctx.param('wpTextbox1') ?? '').replace(/\r\n?/g, '\n');
    const summary = (ctx.param('wpSummary') ?? '').replace(/[\r\n]+/g, ' ').trim();
    const minor = canMinor && ctx.param('wpMinoredit') === '1';
    const baseRevId = Number(ctx.param('wpBaseRevId') ?? 0) || 0;
    const view: EditView = { ...base, text, summary, minor, baseRevId };

    if (!ctx.tokenOk()) {
      view.notices.push(
        'Sorry! We could not process your edit due to a loss of session data. Please try again. If it still does not work, try logging out and logging back in.',
      );
      view.status = 400;
      return view;
    }

    const sectionNum = section && section !== 'new' ? Number(section) : null;
    const sectionTitle = section === 'new' ? summary : null;

    if (ctx.param('wpPreview') !== null) {
      let previewText = text;
      if (section === 'new' && sectionTitle) previewText = `== ${sectionTitle} ==\n\n${text}`;
      const out = yield* render(ctx, yield* pst(ctx, previewText, title), title, false);
      view.previewHtml = out.html;
      view.templates = yield* templateList(ctx, out.templates);
      view.warnings = out.warnings;
      return view;
    }
    if (ctx.param('wpDiff') !== null) {
      const current = latest?.rev_content ?? '';
      const before = sectionNum !== null ? (getSection(current, sectionNum) ?? '') : section === 'new' ? '' : current;
      view.diff = diffRows(before, text);
      return view;
    }

    // Save.
    if (errors.length) {
      view.status = 403;
      return view;
    }
    const result = yield* performEdit(ctx, title, { text, summary, minor, baseRevId, section, watch: view.watchThis }, page, latest);
    if (result.status === 'error') {
      switch (result.code) {
        case 'missingtitle':
          return errorView('Section not found', 'This page does not exist.', 404, title);
        case 'spamblacklist':
          view.notices.push(
            `<strong>The text you wanted to publish was blocked by the spam filter.</strong> This is probably caused by a link to a blacklisted external site. The following text is what triggered our spam filter: <code>${escapeHtml(result.match ?? '')}</code>`,
          );
          break;
        case 'captcha':
          view.notices.push(
            'Your edit includes new external links. To help protect against automated spam, please complete the check below and publish again.',
          );
          view.captchaHtml = captchaHtml(captchaSiteKey()!);
          break;
        case 'pagedeleted':
          // The page was deleted while the user was editing: keep their text, saving now recreates it.
          return {
            ...view,
            baseRevId: 0,
            isNew: true,
            section: '',
            text: result.fullText ?? text,
            notices: [
              '<strong>Warning: This page has been deleted since you started editing it.</strong> Check the deletion log to see why. If you publish your text, the page will be created again.',
              yield* deletedNotice(ctx, title, false),
            ].filter(Boolean),
            status: 409,
          };
        case 'editconflict': {
          const fresh = Option.getOrNull(yield* getPage(title));
          const freshRev = fresh ? Option.getOrNull(yield* getRevision(fresh.page_latest)) : null;
          const freshText = freshRev?.rev_content ?? '';
          return {
            ...view,
            heading: title.prefixedText,
            headingPrefix: 'Edit conflict: ',
            text: sectionNum !== null ? (getSection(freshText, sectionNum) ?? freshText) : freshText,
            baseRevId: fresh?.page_latest ?? 0,
            isNew: !fresh,
            conflict: { yourText: text },
            diff: diffRows(sectionNum !== null ? (getSection(freshText, sectionNum) ?? '') : freshText, text),
            notices: [
              'Someone else has changed this page since you started editing it. The upper text area contains the page text as it currently exists. Your changes are shown in the lower text area. You will have to merge your changes into the existing text. <strong>Only</strong> the text in the upper text area will be saved.',
            ],
            status: 409,
          };
        }
        default:
          view.notices.push(result.message);
      }
      if (result.httpStatus !== 200) view.status = result.httpStatus;
      return view;
    }
    const fullText = result.fullText;

    let anchor = '';
    if (sectionNum !== null) {
      const h = /^(={1,6})(.+?)\1\s*$/m.exec(text)?.[2]?.trim();
      if (h) anchor = '#' + h.replace(/ /g, '_');
    } else if (section === 'new' && sectionTitle) {
      anchor = '#' + sectionTitle.replace(/ /g, '_');
    }
    const after = getRedirectTarget(fullText) ? title.url({ redirect: 'no' }) : title.url();
    return ctx.redirect(after + (anchor ? encodeURI(anchor) : ''), 303);
  });
}

export type EditErrorCode =
  'toolong' | 'emptynewsection' | 'nosuchsection' | 'missingtitle' | 'emptypage' | 'spamblacklist' | 'captcha' | 'ratelimited' | 'editconflict' | 'pagedeleted';

export type EditResult =
  | { status: 'saved'; fullText: string; revId: number; pageId: number; created: boolean; oldRevId: number; timestamp: string }
  | { status: 'nochange'; fullText: string; pageId: number; revId: number }
  | { status: 'error'; code: EditErrorCode; message: string; httpStatus: number; match?: string; fullText?: string };

/**
 * Save an edit: sections, pre-save transform, spam checks, CAPTCHA, rate limits, conflict
 * detection, link tables and watchlists. Used by the edit form and by api.php?action=edit.
 * Permission checks (editPermissionErrors) are the caller's job.
 */
export function performEdit(
  ctx: Ctx,
  title: Title,
  input: { text: string; summary: string; minor: boolean; baseRevId: number; section: string; watch?: boolean },
  page: PageRow | null,
  latest: RevisionRow | null,
): WikiEffect<EditResult> {
  return Effect.gen(function* () {
    const { text, summary, minor, baseRevId, section } = input;
    const fail = (code: EditErrorCode, message: string, httpStatus = 200, extra: { match?: string; fullText?: string } = {}): EditResult => ({
      status: 'error',
      code,
      message,
      httpStatus,
      ...extra,
    });
    const sectionNum = section && section !== 'new' ? Number(section) : null;
    const sectionTitle = section === 'new' ? summary : null;

    if (byteLength(text) > config.maxArticleSize) {
      return fail('toolong', `The text you have submitted is too long (maximum ${config.maxArticleSize / 1024} KiB).`);
    }

    let fullText: string;
    let effectiveBase = baseRevId;
    const current = latest?.rev_content ?? '';
    if (section === 'new') {
      if (!text.trim()) return fail('emptynewsection', 'You must enter some text for the new section.');
      const heading = sectionTitle ? `== ${sectionTitle} ==\n\n` : '';
      fullText = current ? `${current.replace(/\s+$/, '')}\n\n${heading}${text}` : `${heading}${text}`;
      effectiveBase = page?.page_latest ?? 0; // adding a section never conflicts
    } else if (sectionNum !== null) {
      if (!page || !latest) return fail('missingtitle', "The page you specified doesn't exist.", 404);
      let baseText = current;
      if (baseRevId && baseRevId !== page.page_latest) {
        // Someone saved meanwhile. If our section is unchanged since our base, merge automatically.
        const baseRev = Option.getOrNull(yield* getRevision(baseRevId));
        const was = baseRev ? getSection(baseRev.rev_content ?? '', sectionNum) : null;
        const now = getSection(current, sectionNum);
        if (was !== null && was === now) effectiveBase = page.page_latest;
        else baseText = current;
      }
      const replaced = replaceSection(baseText, sectionNum, text);
      if (replaced === null) return fail('nosuchsection', 'The section you were editing no longer exists.');
      fullText = replaced;
    } else {
      fullText = text;
    }

    if (!page && !fullText.trim()) return fail('emptypage', 'You cannot create an empty page.');

    fullText = yield* pst(ctx, fullText, title);
    let finalSummary = summary;
    if (section === 'new' && sectionTitle) finalSummary = `/* ${sectionTitle} */ new section`;
    if (!finalSummary && !page) finalSummary = autoSummaryForNew(fullText);
    if (!finalSummary && page && !fullText.trim()) finalSummary = 'Blanked the page';

    // Anti-spam: blacklisted links, CAPTCHA for new external links, then rate limits.
    const spam = yield* checkSpam(ctx, 'edit', title, current, fullText);
    if (spam) return fail('spamblacklist', `The text you wanted to publish was blocked by the spam filter: ${spam}`, 403, { match: spam });
    if (addedLinks(current, fullText).length && needsCaptcha(ctx, 'addUrl')) {
      const solved = ctx.param('cf-turnstile-response') !== null && (yield* verifyCaptcha(ctx));
      if (!solved) {
        if (ctx.param('cf-turnstile-response') !== null) yield* logAbuse(ctx, 'edit', title, 'captcha', 'failed');
        return fail('captcha', 'This edit adds external links and needs a CAPTCHA.', 400);
      }
    }
    if (yield* pingLimiter(ctx, 'edit', title)) return fail('ratelimited', RATE_LIMIT_MESSAGE, 429);

    const actorId = yield* getOrCreateActor(ctx.user.isAnon ? null : ctx.user.id, ctx.user.name);
    const result = yield* saveRevision({
      title,
      text: fullText,
      summary: finalSummary,
      minor,
      actorId,
      userId: ctx.user.isAnon ? null : ctx.user.id,
      baseRevId: effectiveBase,
      isRedirect: !!getRedirectTarget(fullText),
    }).pipe(
      Effect.catchTag('EditConflict', () =>
        Effect.gen(function* () {
          const fresh = yield* getPage(title);
          if (Option.isNone(fresh) && effectiveBase)
            return fail('pagedeleted', 'The page has been deleted since you fetched its timestamp.', 409, { fullText });
          return fail('editconflict', 'Edit conflict.', 409);
        }),
      ),
    );
    if (result.status === 'error') return result;
    if (result.status === 'nochange') return { status: 'nochange', fullText, pageId: page?.page_id ?? 0, revId: page?.page_latest ?? 0 };

    yield* updatePageLinks(ctx, title, result.pageId, result.revId, fullText, { created: result.created });
    yield* afterEdit(ctx, title, result.revId, input.watch);
    const saved = Option.getOrNull(yield* getRevision(result.revId, false));
    return {
      status: 'saved',
      fullText,
      revId: result.revId,
      pageId: result.pageId,
      created: result.created,
      oldRevId: page?.page_latest ?? 0,
      timestamp: saved?.rev_timestamp ?? nowIso(),
    };
  });
}

/** Watchlist bookkeeping after a save: notify other watchers, apply "Watch this page". */
export function afterEdit(ctx: Ctx, title: Title, revId: number, watchThis?: boolean) {
  return Effect.gen(function* () {
    const db = yield* Database;
    // Emails first: they go only to watchers who haven't been notified since their last visit.
    yield* sendEditNotifications(ctx, title, revId);
    yield* db.batch([notifyWatchersStatement(db, title, revId, ctx.user.id)]);
    if (!ctx.user.isAnon && watchThis !== undefined) {
      const was = yield* isWatched(ctx.user.id, title);
      if (was !== watchThis) yield* setWatched(ctx.user.id, title, watchThis);
    }
  }).pipe(
    // Logged, not shown: by now the change itself has been saved.
    Effect.catchCause((cause) => Effect.logError('watchlist update failed', title.prefixedText, cause)),
  );
}

function autoSummaryForNew(text: string): string {
  const target = getRedirectTarget(text);
  if (target) return `Redirected page to [[${target.prefixedText}]]`;
  const flat = text.replace(/\s+/g, ' ').trim();
  return `Created page with "${flat.length > 150 ? flat.slice(0, 150) + '…' : flat}"`;
}

// ---- rollback -------------------------------------------------------------------------------

/** How many consecutive latest edits of a page are by the same actor (for "rollback N edits"). */
export function rollbackCount(pageId: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ actor_name: string; rev_actor: number }>(
      `SELECT actor_name, rev_actor FROM revision JOIN actor ON actor_id = rev_actor
       WHERE rev_page = ? ORDER BY rev_id DESC LIMIT 11`,
      pageId,
    );
    if (results.length < 2) return null;
    let count = 1;
    while (count < results.length && results[count].rev_actor === results[0].rev_actor) count++;
    // Every revision is by the same person: there is nothing to roll back to.
    if (count === results.length && results.length < 11) return null;
    return { name: results[0].actor_name, count };
  });
}

/** "rollback N edits" link HTML, or '' if the user can't roll back this page. */
export function rollbackLink(title: Title, info: { name: string; count: number } | null): string {
  if (!info) return '';
  const label = info.count > 10 ? 'rollback more than 10 edits' : `rollback ${info.count} edit${info.count === 1 ? '' : 's'}`;
  return `<span class="mw-rollback-link">[<a href="${escapeAttr(title.url({ action: 'rollback', from: info.name }))}">${label}</a>]</span>`;
}

/**
 * action=rollback: revert all consecutive latest edits by one user to the last revision by
 * someone else, in one minor edit. Needs the 'rollback' right and a POST with the edit token.
 */
export function rollbackAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const from = (ctx.param('from') ?? '').trim();
    const fail = (msg: string, status = 400) => errorView('Rollback failed', msg, status, title);
    if (!can(ctx.user, 'rollback')) return errorView('Permission error', 'You do not have permission to roll back edits.', 403, title);
    const page = Option.getOrNull(yield* getPage(title));
    if (!page) return fail('There is no page with this title.', 404);
    const latest = Option.getOrNull(yield* getRevision(page.page_latest, false));
    if (!latest || latest.actor_name !== from) {
      return fail(
        `Cannot rollback last edit of ${escapeHtml(title.prefixedText)} by ${escapeHtml(from)}: someone else has edited the page since, or the edit was already rolled back.`,
        409,
      );
    }

    if (!ctx.isPost || !ctx.tokenOk()) {
      return {
        kind: 'form',
        heading: title.prefixedText,
        headingPrefix: 'Roll back edits to ',
        title,
        action: 'other',
        noindex: true,
        errors: ctx.isPost ? ['Your session expired. Please try again.'] : [],
        intro: `<p>Revert the latest consecutive edits by ${userLinkHtml(from, !latest.actor_user)} to the last revision by another user?</p>`,
        form: { method: 'post', action: title.url({ action: 'rollback', from }), submit: 'Rollback', fields: [] },
      };
    }

    const blockErrors = yield* editPermissionErrors(ctx.user, title, page);
    if (blockErrors.length) return errorView('Permission error', blockErrors.map((e) => escapeHtml(e.message)).join('<br>'), 403, title);
    if (yield* pingLimiter(ctx, 'rollback', title)) return errorView('Action throttled', RATE_LIMIT_MESSAGE, 429, title);

    const target = Option.getOrNull(
      yield* db.first<{ rev_id: number }>(
        `SELECT rev_id FROM revision WHERE rev_page = ? AND rev_actor != ? ORDER BY rev_id DESC LIMIT 1`,
        page.page_id,
        latest.rev_actor,
      ),
    );
    if (!target) return fail(`Cannot rollback: ${escapeHtml(from)} is the only editor of this page.`);
    const targetRev = Option.getOrNull(yield* getRevision(target.rev_id))!;
    const text = targetRev.rev_content ?? '';
    const summary =
      `Reverted edits by [[Special:Contributions/${from}|${from}]] ([[User talk:${from}|talk]]) to last revision by ` +
      (targetRev.actor_user
        ? `[[User:${targetRev.actor_name}|${targetRev.actor_name}]]`
        : `[[Special:Contributions/${targetRev.actor_name}|${targetRev.actor_name}]]`);
    const actorId = yield* getOrCreateActor(ctx.user.isAnon ? null : ctx.user.id, ctx.user.name);
    const result = yield* saveRevision({
      title,
      text,
      summary,
      minor: true,
      actorId,
      userId: ctx.user.isAnon ? null : ctx.user.id,
      baseRevId: page.page_latest,
      isRedirect: !!getRedirectTarget(text),
    }).pipe(Effect.catchTag('EditConflict', () => Effect.succeed(null)));
    if (!result) return fail('Someone else edited the page while you were rolling back. Please try again.', 409);
    if (result.status === 'saved') {
      yield* updatePageLinks(ctx, title, result.pageId, result.revId, text);
      yield* afterEdit(ctx, title, result.revId);
    }
    return {
      kind: 'message',
      heading: 'Rollback finished',
      title,
      action: 'other',
      html: `<p>Reverted edits by ${userLinkHtml(from, !latest.actor_user)}; changed back to last revision by ${userLinkHtml(targetRev.actor_name, !targetRev.actor_user)}.</p><p>Return to <a href="${escapeAttr(title.url())}">${escapeHtml(title.prefixedText)}</a>.</p>`,
    };
  });
}

// ---- purge ----------------------------------------------------------------------------------

/** action=purge: drop the cached rendering. Needs a POST, like MediaWiki. */
export function purgeAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const page = Option.getOrNull(yield* getPage(title));
    if (!page) return errorView('No such page', 'There is no page with this title to purge.', 404, title);
    if (ctx.isPost && ctx.tokenOk()) {
      if (yield* pingLimiter(ctx, 'purge', title)) return errorView('Action throttled', RATE_LIMIT_MESSAGE, 429, title);
      yield* purgeParserCache(page.page_id);
      return ctx.redirect(title.url(), 303);
    }
    return {
      kind: 'form',
      heading: title.prefixedText,
      headingPrefix: 'Purge ',
      title,
      action: 'other',
      noindex: true,
      errors: ctx.isPost ? ['Your session expired. Please try again.'] : [],
      intro: '<p>Clear the cached version of this page? It will be rendered again from its wikitext.</p>',
      form: { method: 'post', action: title.url({ action: 'purge' }), submit: 'OK', fields: [] },
    };
  });
}

// ---- history --------------------------------------------------------------------------------

export function historyAction(ctx: Ctx, title: Title): WikiEffect<View> {
  return Effect.gen(function* () {
    const page = Option.getOrNull(yield* getPage(title));
    const tabs = yield* tabState(ctx, title);
    if (!page) {
      return {
        kind: 'message',
        heading: title.prefixedText,
        headingPrefix: 'Revision history of ',
        title,
        action: 'history',
        status: 404,
        html: '<p>There is no revision history for this page, which may have been deleted or moved.</p>',
        noindex: true,
        ...tabs,
      };
    }
    const limit = Math.min(Math.max(Number(ctx.param('limit')) || 50, 1), 500);
    const offset = Number(ctx.param('offset')) || undefined;
    const rows = yield* getHistory(page.page_id, limit + 1, offset);
    const view: HistoryView = {
      kind: 'history',
      heading: title.prefixedText,
      headingPrefix: 'Revision history of ',
      title,
      action: 'history',
      rows: rows.slice(0, limit),
      latestId: page.page_latest,
      nextOffset: rows.length > limit ? rows[limit - 1].rev_id : null,
      limit,
      canUndo: can(ctx.user, 'edit'),
      rollback: !offset && can(ctx.user, 'rollback') ? rollbackLink(title, yield* rollbackCount(page.page_id)) : undefined,
      noindex: true,
      ...tabs,
    };
    return view;
  });
}

// ---- diff -----------------------------------------------------------------------------------

export function diffAction(ctx: Ctx, title: Title): WikiEffect<View> {
  return Effect.gen(function* () {
    const diffParam = ctx.param('diff') ?? '';
    const oldidParam = ctx.param('oldid');
    let oldRev: RevisionRow | null = null;
    let newRev: RevisionRow | null = null;

    const load = (id: number | null) => (id ? getRevision(id).pipe(Effect.map(Option.getOrNull)) : Effect.succeed(null));

    if (oldidParam && /^\d+$/.test(oldidParam)) {
      const base = yield* load(Number(oldidParam));
      if (!base) return errorView('Revision not found', 'The revision you asked for does not exist.', 404, title);
      if (diffParam === 'prev') {
        newRev = base;
        oldRev = yield* load(Option.getOrNull(yield* getAdjacentRevisionId(base.rev_page, base.rev_id, 'prev')));
      } else if (diffParam === 'next') {
        oldRev = base;
        newRev = (yield* load(Option.getOrNull(yield* getAdjacentRevisionId(base.rev_page, base.rev_id, 'next')))) ?? base;
      } else if (diffParam === 'cur' || diffParam === '0' || diffParam === '') {
        oldRev = base;
        newRev = yield* load(base.page_latest!);
      } else if (/^\d+$/.test(diffParam)) {
        oldRev = base;
        newRev = yield* load(Number(diffParam));
      }
    } else if (/^\d+$/.test(diffParam)) {
      newRev = yield* load(Number(diffParam));
      if (newRev) oldRev = yield* load(Option.getOrNull(yield* getAdjacentRevisionId(newRev.rev_page, newRev.rev_id, 'prev')));
    } else if (diffParam === 'cur' || diffParam === 'prev') {
      const page = Option.getOrNull(yield* getPage(title));
      newRev = page ? yield* load(page.page_latest) : null;
      if (newRev) oldRev = yield* load(Option.getOrNull(yield* getAdjacentRevisionId(newRev.rev_page, newRev.rev_id, 'prev')));
    }
    if (!newRev) return errorView('Revision not found', 'The revision you asked for does not exist.', 404, title);

    // Show the older revision on the left.
    if (oldRev && oldRev.rev_id > newRev.rev_id) [oldRev, newRev] = [newRev, oldRev];

    const pageTitle = Title.make(newRev.page_namespace!, newRev.page_title!);
    const tabs = yield* tabState(ctx, pageTitle);
    const rows = diffRows(oldRev?.rev_content ?? '', newRev.rev_content ?? '');
    const diffOnly = ctx.param('diffonly') === '1';
    const renderedHtml = diffOnly ? null : (yield* render(ctx, newRev.rev_content ?? '', pageTitle, false)).html;

    const view: DiffView = {
      kind: 'diff',
      heading: pageTitle.prefixedText,
      headingPrefix: 'Difference between revisions of ',
      title: pageTitle,
      action: 'history',
      oldRev,
      newRev,
      rows,
      prevId: oldRev ? Option.getOrNull(yield* getAdjacentRevisionId(oldRev.rev_page, oldRev.rev_id, 'prev')) : null,
      nextId: Option.getOrNull(yield* getAdjacentRevisionId(newRev.rev_page, newRev.rev_id, 'next')),
      latestId: newRev.page_latest!,
      renderedHtml,
      undoHref: oldRev && can(ctx.user, 'edit') ? pageTitle.url({ action: 'edit', undoafter: oldRev.rev_id, undo: newRev.rev_id }) : undefined,
      rollback: newRev.rev_id === newRev.page_latest && can(ctx.user, 'rollback') ? rollbackLink(pageTitle, yield* rollbackCount(newRev.rev_page)) : undefined,
      noindex: true,
      ...tabs,
    };
    return view;
  });
}

// ---- protect --------------------------------------------------------------------------------

export function protectAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!title.canExist) return errorView('Bad title', 'This page cannot be protected.', 400, title);
    const page = Option.getOrNull(yield* getPage(title));
    const tabs = yield* tabState(ctx, title);
    const current = Option.getOrNull(yield* getEditRestriction(title, page));
    const currentMove = page ? Option.getOrNull(yield* getRestriction(page.page_id, 'move')) : null;
    const view: ProtectView = {
      kind: 'protect',
      heading: title.prefixedText,
      headingPrefix: can(ctx.user, 'protect') ? 'Change protection level of ' : 'View protection level of ',
      title,
      action: 'protect',
      currentLevel: current?.level ?? '',
      currentExpiry: current?.expiry ?? null,
      currentMoveLevel: currentMove?.level ?? current?.level ?? '',
      notices: [],
      logHtml: logListHtml(yield* getLogs({ type: 'protect', title, limit: 10 })),
      noindex: true,
      ...tabs,
    };
    if (!ctx.isPost) return view;

    if (!can(ctx.user, 'protect')) return errorView('Permission error', 'You do not have permission to change protection levels.', 403, title);
    if (!ctx.tokenOk()) {
      view.notices.push('Session data was lost. Please try again.');
      return view;
    }
    const level = ctx.param('mwProtect-level-edit') ?? '';
    // Move protection defaults to the edit level, like MediaWiki's chained protection form.
    const moveLevel = page ? (ctx.param('mwProtect-level-move') ?? level) : '';
    if (!PROTECTION_LEVELS.some(([l]) => l === level) || !PROTECTION_LEVELS.some(([l]) => l === moveLevel)) {
      view.notices.push('Invalid protection level.');
      return view;
    }
    const expiry = parseExpiry(ctx.param('mwProtect-expiry') ?? 'infinite');
    if (expiry === undefined) {
      view.notices.push('Invalid expiry time.');
      return view;
    }
    const reason = (ctx.param('mwProtect-reason') ?? '').trim();
    const actorId = yield* getOrCreateActor(ctx.user.id, ctx.user.name);
    const statements: D1PreparedStatement[] = [];
    if (page) {
      statements.push(
        level
          ? db.prepare(
              `INSERT INTO page_restrictions (pr_page, pr_type, pr_level, pr_expiry) VALUES (?, 'edit', ?, ?)
                      ON CONFLICT (pr_page, pr_type) DO UPDATE SET pr_level = excluded.pr_level, pr_expiry = excluded.pr_expiry`,
              page.page_id,
              level,
              expiry,
            )
          : db.prepare(`DELETE FROM page_restrictions WHERE pr_page = ? AND pr_type = 'edit'`, page.page_id),
        moveLevel
          ? db.prepare(
              `INSERT INTO page_restrictions (pr_page, pr_type, pr_level, pr_expiry) VALUES (?, 'move', ?, ?)
                      ON CONFLICT (pr_page, pr_type) DO UPDATE SET pr_level = excluded.pr_level, pr_expiry = excluded.pr_expiry`,
              page.page_id,
              moveLevel,
              expiry,
            )
          : db.prepare(`DELETE FROM page_restrictions WHERE pr_page = ? AND pr_type = 'move'`, page.page_id),
      );
    } else {
      statements.push(
        level
          ? db.prepare(
              `INSERT INTO protected_titles (pt_namespace, pt_title, pt_level, pt_expiry) VALUES (?, ?, ?, ?)
                      ON CONFLICT (pt_namespace, pt_title) DO UPDATE SET pt_level = excluded.pt_level, pt_expiry = excluded.pt_expiry`,
              title.ns,
              title.dbKey,
              level,
              expiry,
            )
          : db.prepare('DELETE FROM protected_titles WHERE pt_namespace = ? AND pt_title = ?', title.ns, title.dbKey),
      );
    }
    statements.push(
      logStatement(db, {
        type: 'protect',
        action: level || moveLevel ? (current || currentMove ? 'modify' : 'protect') : 'unprotect',
        actorId,
        title,
        comment: reason,
        params: { level, expiry, create: !page, move: moveLevel !== level ? moveLevel : undefined },
      }),
    );
    yield* db.batch(statements);
    return ctx.redirect(title.url(), 303);
  });
}

// ---- watch ----------------------------------------------------------------------------------

/** action=watch / action=unwatch: a POST from the ☆ tab, or a confirmation form. */
export function watchAction(ctx: Ctx, title: Title, watch: boolean): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    if (ctx.user.isAnon) {
      return errorView(
        'Login required',
        `Please <a href="${escapeAttr(Title.make(NS.SPECIAL, 'UserLogin').url({ returnto: title.prefixedDbKey }))}">log in</a> to modify your watchlist.`,
        401,
        title,
      );
    }
    if (!title.canExist) return errorView('Bad title', 'This page cannot be watched.', 400, title);
    if (ctx.isPost && ctx.tokenOk()) {
      yield* setWatched(ctx.user.id, title, watch);
      return ctx.redirect(title.url(), 303);
    }
    return {
      kind: 'form',
      heading: title.prefixedText,
      headingPrefix: watch ? 'Watch ' : 'Unwatch ',
      title,
      action: 'other',
      noindex: true,
      errors: ctx.isPost ? ['Your session expired. Please try again.'] : [],
      intro: watch
        ? `<p>Add "${escapeHtml(title.prefixedText)}" and its talk page to your watchlist?</p>`
        : `<p>Remove "${escapeHtml(title.prefixedText)}" and its talk page from your watchlist?</p>`,
      form: { method: 'post', action: title.url({ action: watch ? 'watch' : 'unwatch' }), submit: 'OK', fields: [] },
    };
  });
}
