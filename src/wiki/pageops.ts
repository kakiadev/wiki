/**
 * Moving, deleting and undeleting pages (MediaWiki's MovePage, DeletePage and UndeletePage).
 *
 * Each operation is one D1 batch, so it happens completely or not at all. The batch starts with
 * an assertion that the page is still at the revision the user saw; if someone edited it in the
 * meantime, the whole batch rolls back and the user is asked to try again.
 */
import { Effect, Option } from 'effect';
import { updatePageLinks, render } from './actions';
import type { Ctx } from './context';
import {
  assertStatement,
  byteLength,
  countArchived,
  getArchivedRevision,
  getArchivedRevisions,
  getLogs,
  getOrCreateActor,
  getPage,
  getRestriction,
  getRevision,
  guardedBatch,
  listArchivedTitles,
  logStatement,
  pagesExist,
  sha1Hex,
  type DB,
  type PageRow,
} from './db';
import { formatComment, link, logListHtml, specialPage, userLinkHtml } from './format';
import { escapeHtml } from './html';
import { deleteLinksStatements } from './links';
import { archiveFileStatements, fileMoveProblem, moveFileStatements, restoreFileStatements } from './files';
import { getRedirectTarget } from './parser';
import { touchBacklinksStatements } from './parsercache';
import { deleteSearchIndexStatement } from './search';
import { formatTime, nowIso } from './time';
import { NS, Title } from './title';
import { can, editPermissionErrors, rightForLevel } from './user';
import { copyWatchersStatements, notifyWatchersStatement } from './watchlist';
import { pingLimiter, RATE_LIMIT_MESSAGE } from './antispam';
import { errorView, type FormField, type FormView, type View } from './views';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';

const PAGE_GUARD = 'EXISTS (SELECT 1 FROM page WHERE page_id = ? AND page_latest = ?)';

function actorFor(ctx: Ctx): WikiEffect<number> {
  return getOrCreateActor(ctx.user.isAnon ? null : ctx.user.id, ctx.user.name);
}

/** Run a guarded batch; false if the guard failed or a concurrent change broke a constraint. */
function runGuarded(stmts: D1PreparedStatement[]): WikiEffect<boolean> {
  return guardedBatch(stmts).pipe(
    Effect.as(true),
    Effect.catchTag('ConcurrentChange', () => Effect.succeed(false)),
  );
}

// ---- delete ---------------------------------------------------------------------------------

/**
 * Statements that move every revision of `page` to the archive and remove the page with its
 * link-table rows, protection and cached rendering.
 */
function deleteStatements(db: DB, page: PageRow, title: Title, actorId: number, reason: string, logAction = 'delete'): D1PreparedStatement[] {
  const id = page.page_id;
  return [
    assertStatement(db, PAGE_GUARD, id, page.page_latest),
    db.prepare(
      `INSERT INTO archive (ar_namespace, ar_title, ar_rev_id, ar_page_id, ar_actor, ar_timestamp, ar_comment, ar_minor_edit, ar_len, ar_parent_id, ar_sha1, ar_content, ar_deleted_timestamp)
         SELECT ?, ?, rev_id, rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content, ? FROM revision WHERE rev_page = ?`,
      title.ns,
      title.dbKey,
      nowIso(),
      id,
    ),
    db.prepare('DELETE FROM revision WHERE rev_page = ?', id),
    ...deleteLinksStatements(db, id),
    db.prepare('DELETE FROM parser_cache WHERE pc_page = ?', id),
    deleteSearchIndexStatement(db, id),
    db.prepare('DELETE FROM page_restrictions WHERE pr_page = ?', id),
    db.prepare('DELETE FROM page WHERE page_id = ?', id),
    // Deleting a file page deletes the file (its versions are kept in the file archive).
    ...(title.ns === NS.FILE ? archiveFileStatements(db, title.dbKey) : []),
    logStatement(db, { type: 'delete', action: logAction, actorId, title, comment: reason }),
    // Links to the page turn red; pages that transclude it must re-render.
    ...touchBacklinksStatements(db, title, true),
  ];
}

/** MediaWiki's automatic deletion reason: the start of the content, and the only author if there's one. */
function autoDeleteReason(page: PageRow) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const rev = Option.getOrNull(yield* getRevision(page.page_latest));
    const text = rev?.rev_content ?? '';
    const target = getRedirectTarget(text);
    if (target) return `Redirected page to [[${target.prefixedText}]]`;
    const results = yield* db.all<{ actor_name: string }>(
      'SELECT DISTINCT actor_name FROM revision JOIN actor ON actor_id = rev_actor WHERE rev_page = ? LIMIT 2',
      page.page_id,
    );
    let content = text;
    let message = 'content was';
    if (!text.trim() && rev?.rev_parent_id) {
      const prev = Option.getOrNull(yield* getRevision(rev.rev_parent_id));
      if (prev?.rev_content?.trim()) {
        content = prev.rev_content;
        message = 'content before blanking was';
      }
    }
    if (!content.trim()) return 'page was empty';
    const flat = content.replace(/\s+/g, ' ').trim();
    const excerpt = flat.length > 150 ? flat.slice(0, 150) + '...' : flat;
    let reason = `${message}: "${excerpt}"`;
    if (results.length === 1) {
      const who = results[0].actor_name;
      reason += `, and the only contributor was "[[Special:Contributions/${who}|${who}]]" ([[User talk:${who}|talk]])`;
    }
    return reason;
  });
}

function deleteOne(ctx: Ctx, title: Title, page: PageRow, reason: string): WikiEffect<boolean> {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* runGuarded(deleteStatements(db, page, title, yield* actorFor(ctx), reason));
  });
}

/** action=delete */
export function deleteAction(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!can(ctx.user, 'delete')) return errorView('Permission error', 'You do not have permission to delete pages.', 403, title);
    const page = Option.getOrNull(yield* getPage(title));
    if (!page) {
      return errorView(
        'Action failed',
        `Could not delete the page "${escapeHtml(title.prefixedText)}". It may have already been deleted by someone else.`,
        404,
        title,
      );
    }
    const talk = title.isTalk ? null : title.talkPage();
    const talkPage = talk ? Option.getOrNull(yield* getPage(talk)) : null;
    const errors: string[] = (yield* editPermissionErrors(ctx.user, title, page)).map((e) => e.message);

    if (ctx.isPost && !errors.length) {
      if (!ctx.tokenOk()) {
        errors.push('Your session expired. Please try again.');
      } else {
        const reason = (ctx.param('wpReason') ?? '').replace(/[\r\n]+/g, ' ').trim();
        if (!(yield* deleteOne(ctx, title, page, reason))) {
          errors.push('Someone else changed this page while you were deleting it. Please check the history and try again.');
        } else {
          let html = `<p>"${escapeHtml(title.prefixedText)}" has been deleted. See ${link(specialPage('Log', 'delete'), 'deletion log')} for a record of recent deletions.</p>`;
          if (talk && talkPage && ctx.param('wpDeleteTalk') === '1') {
            const ok = yield* deleteOne(ctx, talk, talkPage, reason);
            html += ok
              ? `<p>"${escapeHtml(talk.prefixedText)}" has been deleted.</p>`
              : `<p>The talk page could not be deleted because it changed meanwhile.</p>`;
          }
          return { kind: 'message', heading: 'Action complete', title, action: 'other', html, noindex: true, pageExists: false };
        }
      }
    }

    const revs = Option.getOrNull(yield* db.first<{ n: number }>('SELECT count(*) AS n FROM revision WHERE rev_page = ?', page.page_id));
    const fields: FormField[] = [
      { type: 'text', name: 'wpReason', label: 'Reason', value: ctx.isPost ? (ctx.param('wpReason') ?? '') : yield* autoDeleteReason(page) },
    ];
    if (talk && talkPage)
      fields.push({ type: 'checkbox', name: 'wpDeleteTalk', label: 'Delete the associated talk page', checked: ctx.param('wpDeleteTalk') === '1' });
    const logs = yield* getLogs({ type: ['delete', 'move'], title, limit: 10 });
    return {
      kind: 'form',
      heading: title.prefixedText,
      headingPrefix: 'Delete ',
      title,
      action: 'delete',
      noindex: true,
      status: errors.length ? 400 : undefined,
      errors,
      intro:
        '<p>You are about to delete a page along with all of its history. Please confirm that you intend to do this, that you understand the consequences, and that you are doing this in accordance with the policy.</p>' +
        ((revs?.n ?? 0) > 1
          ? `<p>This page has ${revs!.n} revisions. Administrators can restore them with ${link(specialPage('Undelete', title.prefixedText), 'Special:Undelete')}.</p>`
          : ''),
      form: { method: 'post', action: title.url({ action: 'delete' }), submit: 'Delete page', fields },
      after: logs.length ? `<h2>Deletion and move log</h2>${logListHtml(logs)}` : undefined,
    };
  });
}

// ---- move -----------------------------------------------------------------------------------

/** Moving over a page is allowed if it's a one-revision redirect back to the source. */
function isRedirectTo(page: PageRow, source: Title) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!page.page_is_redirect) return false;
    const n = Option.getOrNull(yield* db.first<{ n: number }>('SELECT count(*) AS n FROM revision WHERE rev_page = ?', page.page_id));
    if ((n?.n ?? 0) !== 1) return false;
    const rev = Option.getOrNull(yield* getRevision(page.page_latest));
    const target = getRedirectTarget(rev?.rev_content ?? '');
    return !!target && target.equals(source);
  });
}

function redirectText(to: Title): string {
  const colon = to.ns === NS.CATEGORY || to.ns === NS.FILE ? ':' : '';
  return `#REDIRECT [[${colon}${to.prefixedText}]]`;
}

/**
 * Rename `from` to `to`: the page keeps its id and history, gets a null revision recording the
 * move, and (optionally) leaves a redirect behind. `over` is the page currently at `to`, which
 * is deleted first (a redirect back to `from`, or any page with "delete and move").
 */
function moveOne(
  ctx: Ctx,
  from: Title,
  to: Title,
  page: PageRow,
  opts: { reason: string; redirect: boolean; over: PageRow | null; overIsRedirect: boolean },
): WikiEffect<boolean> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const actorId = yield* actorFor(ctx);
    const now = nowIso();
    const comment = `${ctx.user.name} moved page [[${from.prefixedText}]] to [[${to.prefixedText}]]${opts.reason ? ': ' + opts.reason : ''}`.slice(0, 500);
    const stmts: D1PreparedStatement[] = [assertStatement(db, PAGE_GUARD, page.page_id, page.page_latest)];
    if (opts.over) {
      stmts.push(
        ...deleteStatements(
          db,
          opts.over,
          to,
          actorId,
          opts.overIsRedirect
            ? `Deleted to make way for move from [[${from.prefixedText}]]`
            : `Deleted to make way for move from [[${from.prefixedText}]]${opts.reason ? ': ' + opts.reason : ''}`,
          opts.overIsRedirect ? 'delete_redir' : 'delete',
        ),
      );
    }
    if (from.ns === NS.FILE) stmts.push(...moveFileStatements(db, from.dbKey, to.dbKey));
    stmts.push(
      db.prepare('UPDATE page SET page_namespace = ?, page_title = ? WHERE page_id = ?', to.ns, to.dbKey, page.page_id),
      // The null revision: same content as the latest, recording the move in the history.
      db.prepare(
        `INSERT INTO revision (rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
         SELECT rev_page, ?, ?, ?, 1, rev_len, rev_id, rev_sha1, rev_content FROM revision WHERE rev_id = ?`,
        actorId,
        now,
        comment,
        page.page_latest,
      ),
      db.prepare(
        'UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page_id), page_touched = ? WHERE page_id = ?',
        now,
        page.page_id,
      ),
      db.prepare('DELETE FROM parser_cache WHERE pc_page = ?', page.page_id),
    );
    const text = redirectText(to);
    if (opts.redirect) {
      stmts.push(
        db.prepare(
          `INSERT INTO page (page_namespace, page_title, page_is_redirect, page_is_new, page_latest, page_touched, page_len) VALUES (?, ?, 1, 1, 0, ?, ?)`,
          from.ns,
          from.dbKey,
          now,
          byteLength(text),
        ),
        db.prepare(
          `INSERT INTO revision (rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
           SELECT page_id, ?, ?, ?, 0, ?, 0, ?, ? FROM page WHERE page_namespace = ? AND page_title = ?`,
          actorId,
          now,
          comment,
          byteLength(text),
          yield* sha1Hex(text),
          text,
          from.ns,
          from.dbKey,
        ),
        db.prepare(
          'UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page_id) WHERE page_namespace = ? AND page_title = ?',
          from.ns,
          from.dbKey,
        ),
      );
    }
    stmts.push(
      logStatement(db, {
        type: 'move',
        action: opts.over && opts.overIsRedirect ? 'move_redir' : 'move',
        actorId,
        title: from,
        comment: opts.reason,
        params: { target: to.prefixedText, noredir: !opts.redirect },
      }),
      ...touchBacklinksStatements(db, from, !opts.redirect),
      ...touchBacklinksStatements(db, to, true),
      ...copyWatchersStatements(db, from, to),
    );
    if (!(yield* runGuarded(stmts))) return false;

    // Link tables: the moved page under its new title (its category type may have changed) and the redirect.
    const moved = Option.getOrNull(yield* getPage(to));
    const movedRev = moved ? Option.getOrNull(yield* getRevision(moved.page_latest)) : null;
    if (moved && movedRev) {
      yield* updatePageLinks(ctx, to, moved.page_id, moved.page_latest, movedRev.rev_content ?? '', { touchBacklinks: false });
      yield* db.batch([notifyWatchersStatement(db, to, moved.page_latest, ctx.user.id)]);
    }
    if (opts.redirect) {
      const redirect = Option.getOrNull(yield* getPage(from));
      if (redirect) yield* updatePageLinks(ctx, from, redirect.page_id, redirect.page_latest, text, { touchBacklinks: false });
    }
    return true;
  });
}

interface MoveCheck {
  errors: string[];
  /** The target exists and could be deleted with "delete and move". */
  needsDelete: boolean;
  over: PageRow | null;
  overIsRedirect: boolean;
}

function checkMove(ctx: Ctx, from: Title, page: PageRow, to: Title, deleteAndMove: boolean): WikiEffect<MoveCheck> {
  return Effect.gen(function* () {
    const result: MoveCheck = { errors: [], needsDelete: false, over: null, overIsRedirect: false };
    if (!to.canExist) {
      result.errors.push('You cannot move a page to this location: the title is invalid or in a namespace that cannot hold pages.');
      return result;
    }
    if (to.equals(from)) {
      result.errors.push('The source and destination titles are the same; cannot move a page over itself.');
      return result;
    }
    if ((from.ns === NS.FILE) !== (to.ns === NS.FILE)) {
      result.errors.push(from.ns === NS.FILE ? 'Cannot move a file to a non-file namespace.' : 'Cannot move a non-file page to the file namespace.');
      return result;
    }
    const target = Option.getOrNull(yield* getPage(to));
    const permission = [...(yield* editPermissionErrors(ctx.user, from, page)), ...(yield* editPermissionErrors(ctx.user, to, target))];
    const moveProtection = Option.getOrNull(yield* getRestriction(page.page_id, 'move')) ?? Option.getOrNull(yield* getRestriction(page.page_id, 'edit'));
    const need = moveProtection ? rightForLevel(moveProtection.level) : null;
    if (need && !can(ctx.user, need)) permission.push({ code: 'protectedpage', message: 'This page has been protected from moving.' });
    result.errors.push(...new Set(permission.map((e) => e.message)));

    if (target) {
      if (yield* isRedirectTo(target, from)) {
        result.over = target;
        result.overIsRedirect = true;
      } else if (can(ctx.user, 'delete')) {
        if (deleteAndMove) result.over = target;
        else {
          result.needsDelete = true;
          result.errors.push(`The destination page "${escapeHtml(to.prefixedText)}" already exists. Do you want to delete it to make way for the move?`);
        }
      } else {
        result.errors.push('A page of that name already exists, or the name you have chosen is not valid. Please choose another name.');
      }
    }
    if (from.ns === NS.FILE) {
      const problem = yield* fileMoveProblem(from, to, !!result.over || result.needsDelete);
      if (problem) result.errors.push(problem);
    }
    return result;
  });
}

/** action=move → Special:MovePage/Title, like MediaWiki. */
export function moveAction(ctx: Ctx, title: Title): Response {
  return ctx.redirect(specialPage('MovePage', title.prefixedText).url(), 302);
}

/** Special:MovePage/Title */
export function movePageSpecial(ctx: Ctx, sub: string): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const from = Title.newFromText(sub || ctx.param('target') || ctx.param('wpOldTitle') || '');
    const self = specialPage('MovePage', from?.prefixedText);
    const base = { kind: 'form' as const, heading: 'Move page', title: self, action: 'special' as const, noindex: true };
    if (!can(ctx.user, 'move')) {
      return errorView('Permission error', ctx.user.isAnon ? 'You must log in to move pages.' : 'You do not have permission to move pages.', 403, self);
    }
    if (!from || !from.canExist) {
      return {
        ...base,
        errors: ['No page was specified, or the title is invalid.'],
        form: { method: 'get', action: specialPage('MovePage').url(), submit: 'Go', fields: [{ type: 'text', name: 'target', label: 'Page to move' }] },
      };
    }
    const page = Option.getOrNull(yield* getPage(from));
    if (!page) return errorView('Move page', `The page "${escapeHtml(from.prefixedText)}" does not exist.`, 404, self);

    const fromTalk = from.isTalk ? null : from.talkPage();
    const fromTalkPage = fromTalk ? Option.getOrNull(yield* getPage(fromTalk)) : null;
    const canSuppress = can(ctx.user, 'suppressredirect');
    const post = ctx.isPost;
    const newText = (ctx.param('wpNewTitle') ?? from.prefixedText).trim();
    const reason = (ctx.param('wpReason') ?? '').replace(/[\r\n]+/g, ' ').trim();
    const moveTalk = post ? ctx.param('wpMovetalk') === '1' : true;
    const leaveRedirect = canSuppress ? (post ? ctx.param('wpLeaveRedirect') === '1' : true) : true;
    const deleteAndMove = ctx.param('wpDeleteAndMove') === '1';

    const errors: string[] = [];
    let needsDelete = false;
    if (post) {
      const to = Title.newFromText(newText);
      if (!ctx.tokenOk()) errors.push('Your session expired. Please try again.');
      else if (!to || to.isExternal) errors.push(`The requested page title is invalid: "${escapeHtml(newText)}".`);
      else {
        const check = yield* checkMove(ctx, from, page, to, deleteAndMove);
        needsDelete = check.needsDelete;
        errors.push(...check.errors);
        if (!errors.length && (yield* pingLimiter(ctx, 'move', from))) errors.push(RATE_LIMIT_MESSAGE);
        if (!errors.length) {
          const ok = yield* moveOne(ctx, from, to, page, { reason, redirect: leaveRedirect, over: check.over, overIsRedirect: check.overIsRedirect });
          if (!ok) errors.push('Someone else changed one of the pages while you were moving it. Please try again.');
          else {
            let html = `<p>"${link(from)}" has been moved to "${link(to)}". ${leaveRedirect ? 'A redirect has been created.' : 'The creation of a redirect has been suppressed.'}</p>`;
            if (fromTalk && fromTalkPage && moveTalk && !to.isTalk) {
              const toTalk = to.talkPage();
              const talkCheck = yield* checkMove(ctx, fromTalk, fromTalkPage, toTalk, false);
              if (talkCheck.errors.length) {
                html += `<p>The associated talk page could not be moved: ${talkCheck.errors.join(' ')}</p>`;
              } else if (
                yield* moveOne(ctx, fromTalk, toTalk, fromTalkPage, {
                  reason,
                  redirect: leaveRedirect,
                  over: talkCheck.over,
                  overIsRedirect: talkCheck.overIsRedirect,
                })
              ) {
                html += `<p>"${link(fromTalk)}" has been moved to "${link(toTalk)}".</p>`;
              } else {
                html += '<p>The associated talk page could not be moved because it changed meanwhile.</p>';
              }
            }
            return { kind: 'message', heading: 'Move succeeded', title: self, action: 'special', html, noindex: true };
          }
        }
      }
    }

    const fields: FormField[] = [
      { type: 'text', name: 'wpNewTitle', label: 'New title', value: newText, autofocus: true },
      { type: 'textarea', name: 'wpReason', label: 'Reason', value: reason },
    ];
    if (fromTalkPage) fields.push({ type: 'checkbox', name: 'wpMovetalk', label: 'Move associated talk page', checked: moveTalk });
    if (canSuppress) fields.push({ type: 'checkbox', name: 'wpLeaveRedirect', label: 'Leave a redirect behind', checked: leaveRedirect });
    if (needsDelete) fields.push({ type: 'checkbox', name: 'wpDeleteAndMove', label: 'Yes, delete the existing page', checked: false });
    const logs = yield* getLogs({ type: 'move', title: from, limit: 10 });
    const view: FormView = {
      ...base,
      heading: from.prefixedText,
      headingPrefix: 'Move ',
      status: errors.length ? 400 : undefined,
      errors,
      intro:
        `<p>Using the form below will rename a page, moving all of its history to the new name. The old title will become a redirect page to the new title. ` +
        `Links to the old page title will not be changed; be sure to check for ${link(specialPage('WhatLinksHere', from.prefixedText), 'double or broken redirects')}.</p>` +
        `<p>Moving <b>${link(from)}</b>.</p>`,
      form: { method: 'post', action: self.url(), submit: 'Move page', fields },
      after: logs.length ? `<h2>Move log</h2>${logListHtml(logs)}` : undefined,
    };
    return view;
  });
}

// ---- undelete -------------------------------------------------------------------------------

/** "This page has been deleted" notice for a missing page or the edit form, '' if it never was. */
export function deletedNotice(ctx: Ctx, title: Title, editing: boolean): WikiEffect<string> {
  return Effect.gen(function* () {
    const archived = yield* countArchived(title);
    const logs = yield* getLogs({ type: ['delete', 'move'], title, limit: 10 });
    if (!archived && !logs.some((l) => l.log_type === 'delete')) return '';
    let html = editing
      ? '<p><strong>Warning: You are recreating a page that was previously deleted.</strong> You should consider whether it is appropriate to continue editing this page. The deletion and move log for this page are provided here for convenience:</p>'
      : '<p>This page has been deleted. The deletion and move log for the page are provided below for reference.</p>';
    html += logListHtml(logs);
    if (archived && can(ctx.user, 'undelete')) {
      html += `<p>${link(specialPage('Undelete', title.prefixedText), `View or undelete ${archived} deleted edit${archived === 1 ? '' : 's'}`)}?</p>`;
    }
    return `<div class="mw-warning-with-logexcerpt">${html}</div>`;
  });
}

/** Restore archived revisions of `title` (all of them if `ids` is empty). Returns how many. */
function restore(ctx: Ctx, title: Title, ids: number[], reason: string): WikiEffect<{ count: number; created: boolean } | null> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const existing = Option.getOrNull(yield* getPage(title));
    const now = nowIso();
    const actorId = yield* actorFor(ctx);
    const where = 'ar_namespace = ? AND ar_title = ?';
    const chunks: number[][] = [];
    if (ids.length) for (let i = 0; i < ids.length; i += 90) chunks.push(ids.slice(i, i + 90));
    else chunks.push([]);
    const count = ids.length || (yield* countArchived(title));
    if (!count) return null;

    const stmts: D1PreparedStatement[] = [
      existing
        ? assertStatement(db, PAGE_GUARD, existing.page_id, existing.page_latest)
        : assertStatement(db, 'NOT EXISTS (SELECT 1 FROM page WHERE page_namespace = ? AND page_title = ?)', title.ns, title.dbKey),
    ];
    if (!existing) {
      stmts.push(
        db.prepare(
          'INSERT INTO page (page_namespace, page_title, page_is_redirect, page_is_new, page_latest, page_touched, page_len) VALUES (?, ?, 0, 1, 0, ?, 0)',
          title.ns,
          title.dbKey,
          now,
        ),
      );
    }
    for (const chunk of chunks) {
      const inList = chunk.length ? ` AND ar_rev_id IN (${chunk.map(() => '?').join(', ')})` : '';
      stmts.push(
        db.prepare(
          `INSERT INTO revision (rev_id, rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
           SELECT ar_rev_id, (SELECT page_id FROM page WHERE page_namespace = ? AND page_title = ?), ar_actor, ar_timestamp, ar_comment, ar_minor_edit, ar_len, ar_parent_id, ar_sha1, ar_content
           FROM archive WHERE ${where}${inList}`,
          title.ns,
          title.dbKey,
          title.ns,
          title.dbKey,
          ...chunk,
        ),
        db.prepare(`DELETE FROM archive WHERE ${where}${inList}`, title.ns, title.dbKey, ...chunk),
      );
    }
    stmts.push(
      db.prepare(
        `UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page_id), page_touched = ?,
           page_len = (SELECT rev_len FROM revision WHERE rev_page = page_id ORDER BY rev_id DESC LIMIT 1),
           page_is_new = ((SELECT count(*) FROM revision WHERE rev_page = page_id) = 1)
         WHERE page_namespace = ? AND page_title = ?`,
        now,
        title.ns,
        title.dbKey,
      ),
      ...(title.ns === NS.FILE ? restoreFileStatements(db, title.dbKey) : []),
      logStatement(db, { type: 'delete', action: 'restore', actorId, title, comment: reason, params: { count } }),
      ...touchBacklinksStatements(db, title, !existing),
    );
    if (!(yield* runGuarded(stmts))) return null;

    const page = Option.getOrNull(yield* getPage(title));
    const rev = page ? Option.getOrNull(yield* getRevision(page.page_latest)) : null;
    if (page && rev) {
      const text = rev.rev_content ?? '';
      yield* db.run('UPDATE page SET page_is_redirect = ? WHERE page_id = ?', getRedirectTarget(text) ? 1 : 0, page.page_id);
      yield* updatePageLinks(ctx, title, page.page_id, page.page_latest, text, { created: !existing, touchBacklinks: false });
    }
    return { count, created: !existing };
  });
}

/** Special:Undelete: list deleted pages; Special:Undelete/Title: view and restore its revisions. */
export function undeleteSpecial(ctx: Ctx, sub: string): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    if (!can(ctx.user, 'undelete'))
      return errorView('Permission error', 'You do not have permission to view or restore deleted pages.', 403, specialPage('Undelete'));
    const target = Title.newFromText(sub || ctx.param('target') || '');

    if (!target || !target.canExist) {
      const prefix = (ctx.param('prefix') ?? '').trim().replace(/ /g, '_');
      const rows = yield* listArchivedTitles(prefix, 500);
      return {
        kind: 'list',
        heading: 'Undelete pages',
        title: specialPage('Undelete'),
        action: 'special',
        noindex: true,
        intro: '<p>Deleted pages are kept in an archive. Choose one to see its deleted revisions and restore it.</p>',
        form: {
          method: 'get',
          action: specialPage('Undelete').url(),
          submit: 'Search',
          inline: true,
          fields: [{ type: 'text', name: 'prefix', label: 'Search for deleted pages', value: prefix.replace(/_/g, ' ') }],
        },
        items: rows.map((r) => {
          const t = Title.make(r.ar_namespace, r.ar_title);
          return `${link(specialPage('Undelete', t.prefixedText), t.prefixedText)} (${r.n} revision${r.n === 1 ? '' : 's'} archived)`;
        }),
        empty: 'No matching pages in the archive.',
      };
    }

    const self = specialPage('Undelete', target.prefixedText);
    const revParam = Number(ctx.param('revision')) || 0;
    if (revParam) {
      const ar = Option.getOrNull(yield* getArchivedRevision(target, revParam));
      if (!ar) return errorView('Revision not found', 'This deleted revision does not exist; it may have been restored.', 404, self);
      const out = yield* render(ctx, ar.ar_content ?? '', target, false);
      return {
        kind: 'message',
        heading: target.prefixedText,
        headingPrefix: 'Deleted revision of ',
        title: self,
        action: 'special',
        noindex: true,
        html:
          `<div class="mw-undelete-revision"><p>Deleted revision of ${link(target)} (as of ${escapeHtml(formatTime(ar.ar_timestamp))}) by ${userLinkHtml(ar.actor_name, !ar.actor_user)}` +
          (ar.ar_comment ? ` <span class="comment">(${formatComment(ar.ar_comment, target)})</span>` : '') +
          `.</p></div><div class="mw-parser-output">${out.html}</div><h2>Wikitext</h2><textarea readonly class="mw-undelete-text" rows="15">${escapeHtml(ar.ar_content ?? '')}</textarea>` +
          `<p>${link(self, '← Back to the list of deleted revisions')}</p>`,
      };
    }

    const errors: string[] = [];
    if (ctx.isPost) {
      if (!ctx.tokenOk()) errors.push('Your session expired. Please try again.');
      else {
        const blocked = (yield* editPermissionErrors(ctx.user, target, Option.getOrNull(yield* getPage(target)))).filter((e) => e.code === 'blocked');
        if (blocked.length) errors.push(...blocked.map((e) => e.message));
        else {
          const ids = (ctx.form?.getAll('ids') ?? []).map((v) => Number(v)).filter((n) => n > 0);
          const reason = (ctx.param('wpComment') ?? '').replace(/[\r\n]+/g, ' ').trim();
          const done = yield* restore(ctx, target, ids, reason);
          if (!done) errors.push('The page could not be restored: it has no deleted revisions, or it changed while you were restoring it.');
          else {
            return {
              kind: 'message',
              heading: 'Undelete pages',
              title: self,
              action: 'special',
              noindex: true,
              html: `<p>${done.count} revision${done.count === 1 ? ' has' : 's have'} been restored to ${link(target)}.</p>`,
            };
          }
        }
      }
    }

    const revs = yield* getArchivedRevisions(target);
    const logs = yield* getLogs({ type: 'delete', title: target, limit: 20 });
    const exists = (yield* pagesExist([target])).has(target.key);
    if (!revs.length) {
      return {
        kind: 'message',
        heading: 'Undelete pages',
        title: self,
        action: 'special',
        noindex: true,
        html: `<p>No revisions of ${link(target)} are in the archive.</p>${logs.length ? `<h2>Deletion log</h2>${logListHtml(logs)}` : ''}`,
      };
    }
    const list =
      '<ul class="mw-undelete-revlist">' +
      revs
        .map((r) => {
          const view = link(self, formatTime(r.ar_timestamp), { revision: r.ar_rev_id });
          return (
            `<li><label><input type="checkbox" name="ids" value="${r.ar_rev_id}"> </label>${view} ${userLinkHtml(r.actor_name, !r.actor_user)} ` +
            `(${r.ar_len.toLocaleString('en-US')} bytes)${r.ar_minor_edit ? ' <abbr class="minoredit" title="This is a minor edit">m</abbr>' : ''}` +
            (r.ar_comment ? ` <span class="comment">(${formatComment(r.ar_comment, target)})</span>` : '') +
            '</li>'
          );
        })
        .join('') +
      '</ul>';
    return {
      kind: 'form',
      heading: target.prefixedText,
      headingPrefix: 'Undelete ',
      title: self,
      action: 'special',
      noindex: true,
      status: errors.length ? 400 : undefined,
      errors,
      intro:
        `<p>To restore the page's history, check the revisions you want to restore and click Restore. If no revisions are checked, all of them are restored.</p>` +
        (exists
          ? `<p><strong>A page with this title exists.</strong> Restored revisions are added to its history; the newest revision becomes the current one.</p>`
          : ''),
      form: {
        method: 'post',
        action: self.url(),
        submit: 'Restore',
        fields: [
          { type: 'text', name: 'wpComment', label: 'Reason' },
          { type: 'html', name: 'revisions', html: `<h2>Page history</h2>${list}` },
        ],
      },
      after: logs.length ? `<h2>Deletion log</h2>${logListHtml(logs)}` : undefined,
    };
  });
}
