/**
 * Special pages.
 */
import { Effect, Option } from 'effect';
import {
  clearFailedLogins,
  createSession,
  destroyAllSessions,
  destroySession,
  hashPassword,
  isLoginThrottled,
  passwordNeedsRehash,
  recordFailedLogin,
  verifyPassword,
} from './auth';
import { config } from './config';
import type { Ctx } from './context';
import {
  countUsers,
  getActiveBlock,
  getActorByName,
  getAllPages,
  getLogs,
  getOrCreateActor,
  getProtectedPages,
  getRandomPage,
  getRecentChanges,
  type ChangeRow,
  getUserByName,
  type UserRow,
  getUserGroups,
  listBlocks,
  listUsers,
  logStatement,
  pagesExist,
} from './db';
import { link, logLineHtml, logListHtml, specialPage, userLinkHtml, userPage, userTalkPage, userToolLinks } from './format';
import { escapeAttr, escapeHtml } from './html';
import { categoryInfo } from './category';
import { getBacklinks, getLonelyPages, getPagesFrom, getWanted } from './links';
import { rollbackCount, rollbackLink, updatePageLinks } from './actions';
import { movePageSpecial, undeleteSpecial } from './pageops';
import { filePathSpecial, fileStore, listFilesSpecial, uploadSpecial } from './files';
import { buildMatch, searchText } from './search';
import { changeEmail, confirmEmail, passwordReset, preferences, sendConfirmation } from './email';
import { emailEnabled } from './services/runtime';
import { captchaHtml, captchaSiteKey, getAbuseLog, logAbuse, needsCaptcha, pingLimiter, verifyCaptcha } from './antispam';
import { getWatchedTitles, markAllSeen, removeFromWatchlist, replaceWatchlist } from './watchlist';
import { formatDate, formatTime, EXPIRY_OPTIONS, nowIso, parseExpiry } from './time';
import { isIPAddress, NAMESPACE_NAMES, normalizeUserName, NS, Title } from './title';
import { can } from './user';
import { errorView, type FormSpec, type FormView, type ListView, type View } from './views';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';

type Handler = (ctx: Ctx, sub: string) => WikiEffect<View | Response>;

interface SpecialPage {
  name: string;
  heading: string;
  group: string;
  handler: Handler;
  /** Hide from Special:SpecialPages unless the user has this right. */
  restricted?: (ctx: Ctx) => boolean;
  /** Reachable even on wikis where '*' cannot read. */
  public?: boolean;
}

function formView(_ctx: Ctx, name: string, heading: string, form: FormSpec | null, extra: Partial<FormView> = {}): FormView {
  return {
    kind: 'form',
    heading,
    title: specialPage(name),
    action: 'special',
    errors: [],
    form,
    noindex: true,
    ...extra,
  };
}

function returnTo(ctx: Ctx): string {
  const t = Title.newFromText(ctx.param('returnto') ?? '');
  return t && !t.isExternal ? t.url() : Title.newFromText(config.mainPage)!.url();
}

const namespaceOptions = (withAll: boolean): [string, string][] => [
  ...(withAll ? ([['', 'all']] as [string, string][]) : []),
  ...Object.entries(NAMESPACE_NAMES)
    .filter(([id]) => Number(id) >= 0)
    .map(([id, name]) => [id, name ? name.replace(/_/g, ' ') : '(Main)'] as [string, string]),
];

// ---- Login / account ------------------------------------------------------------------------

const userLogin: Handler = (ctx) =>
  Effect.gen(function* () {
    const form = (name = ''): FormSpec => ({
      method: 'post',
      action: specialPage('UserLogin').url(ctx.param('returnto') ? { returnto: ctx.param('returnto')! } : undefined),
      submit: 'Log in',
      fields: [
        { type: 'text', name: 'wpName', label: 'Username', value: name, required: true, autocomplete: 'username', autofocus: !name },
        { type: 'password', name: 'wpPassword', label: 'Password', required: true, autocomplete: 'current-password', autofocus: !!name },
      ],
    });
    const create = specialPage('CreateAccount');
    const after =
      (emailEnabled() ? `<p class="mw-passwordreset-link">${link(specialPage('PasswordReset'), 'Forgot your password?')}</p>` : '') +
        (can(ctx.user, 'createaccount') ? `<p class="mw-createacct-benefits">Don't have an account? ${link(create, 'Join ' + config.siteName)}</p>` : '') ||
      undefined;
    if (!ctx.user.isAnon && !ctx.isPost) {
      return formView(ctx, 'UserLogin', 'Log in', null, { intro: `<p>You are already logged in as <b>${escapeHtml(ctx.user.name)}</b>.</p>` });
    }
    if (!ctx.isPost) return formView(ctx, 'UserLogin', 'Log in', form(), { after });

    const rawName = ctx.param('wpName') ?? '';
    const view = formView(ctx, 'UserLogin', 'Log in', form(rawName), { after, status: 400 });
    if (!ctx.tokenOk()) {
      view.errors.push(
        'There seems to be a problem with your login session; this action has been canceled as a precaution against session hijacking. Please resubmit the form.',
      );
      return view;
    }
    const result = yield* tryLogin(ctx, rawName, ctx.param('wpPassword') ?? '');
    if (!result.ok) {
      view.errors.push(result.message);
      if (result.code === 'throttled') view.status = 429;
      return view;
    }
    return ctx.redirect(returnTo(ctx), 303);
  });

export type LoginResult = { ok: true; user: UserRow } | { ok: false; code: 'failed' | 'throttled'; message: string };

/** Check a name and password (with the login throttle) and start a session. Used by api.php too. */
export function tryLogin(ctx: Ctx, rawName: string, password: string): WikiEffect<LoginResult> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const failed: LoginResult = { ok: false, code: 'failed', message: 'Incorrect username or password entered. Please try again.' };
    const name = normalizeUserName(rawName);
    if (!name) return failed;
    if (yield* isLoginThrottled(name)) {
      return { ok: false, code: 'throttled', message: 'You have made too many recent login attempts. Please wait a few minutes before trying again.' };
    }
    const user = Option.getOrNull(yield* getUserByName(name));
    // Hash even for unknown users so response time doesn't reveal which names exist.
    const ok = user ? yield* Effect.promise(() => verifyPassword(password, user.user_password)) : (yield* Effect.promise(() => hashPassword(password)), false);
    if (!user || !ok) {
      yield* recordFailedLogin(name);
      return failed;
    }
    yield* clearFailedLogins(name);
    // passwordIterations changed since this hash was made: store a new one (MediaWiki does the same).
    if (passwordNeedsRehash(user.user_password)) {
      yield* db.run(
        'UPDATE user SET user_password = ? WHERE user_id = ? AND user_password = ?',
        yield* Effect.promise(() => hashPassword(password)),
        user.user_id,
        user.user_password,
      );
    }
    yield* createSession(ctx.astro.cookies, user.user_id, ctx.secure);
    return { ok: true, user };
  });
}

const createAccount: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const blocked = Option.getOrNull(yield* getActiveBlock(null, ctx.user.ip));
    if (!can(ctx.user, 'createaccount') || (blocked && blocked.bl_create_account)) {
      return errorView('Permission error', 'You are not allowed to create an account.', 403, specialPage('CreateAccount'));
    }
    const form = (name = '', email = ''): FormSpec => ({
      method: 'post',
      action: specialPage('CreateAccount').url(ctx.param('returnto') ? { returnto: ctx.param('returnto')! } : undefined),
      submit: 'Create your account',
      fields: [
        { type: 'text', name: 'wpName', label: 'Username', value: name, required: true, autocomplete: 'username', autofocus: true },
        {
          type: 'password',
          name: 'wpPassword',
          label: 'Password',
          required: true,
          autocomplete: 'new-password',
          help: `At least ${config.minPasswordLength} characters.`,
        },
        { type: 'password', name: 'retype', label: 'Confirm password', required: true, autocomplete: 'new-password' },
        {
          type: 'email',
          name: 'email',
          label: 'Email address (optional)',
          value: email,
          autocomplete: 'email',
          help: emailEnabled() ? 'Needed to reset your password if you forget it. We will send a link to confirm it.' : undefined,
        },
        ...(needsCaptcha(ctx, 'createAccount') ? [{ type: 'html' as const, name: 'captcha', html: captchaHtml(captchaSiteKey()!) }] : []),
      ],
    });
    const intro = `<p>Already have an account? ${link(specialPage('UserLogin'), 'Log in')}</p>`;
    if (!ctx.isPost) return formView(ctx, 'CreateAccount', 'Create account', form(), { intro });

    const rawName = ctx.param('wpName') ?? '';
    const email = (ctx.param('email') ?? '').trim();
    const view = formView(ctx, 'CreateAccount', 'Create account', form(rawName, email), { intro, status: 400 });
    if (!ctx.tokenOk()) {
      view.errors.push('Session data was lost. Please resubmit the form.');
      return view;
    }
    const name = normalizeUserName(rawName);
    const password = ctx.param('wpPassword') ?? '';
    if (!name) view.errors.push('That username is not valid. Usernames cannot contain #, <, >, [, ], |, {, }, :, @ or /, and cannot be an IP address.');
    else if (Option.getOrNull(yield* getUserByName(name)) || Option.getOrNull(yield* getActorByName(name)))
      view.errors.push('Username entered already in use. Please choose a different name.');
    if (password.length < config.minPasswordLength) view.errors.push(`Passwords must be at least ${config.minPasswordLength} characters.`);
    if (password !== (ctx.param('retype') ?? '')) view.errors.push('The passwords you entered do not match.');
    if (name && password.toLowerCase() === name.toLowerCase()) view.errors.push('Your password must be different from your username.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) view.errors.push('The email address is not valid.');
    if (view.errors.length || !name) return view;
    if (needsCaptcha(ctx, 'createAccount') && !(yield* verifyCaptcha(ctx))) {
      yield* logAbuse(ctx, 'createaccount', userPage(name), 'captcha', 'failed');
      view.errors.push('Please complete the anti-spam check before creating your account.');
      return view;
    }
    if (yield* pingLimiter(ctx, 'createaccount', userPage(name))) {
      const [max, secs] = config.rateLimits.createaccount?.ip ?? [0, 0];
      view.errors.push(
        `Visitors to this wiki using your IP address have created ${max} accounts in the last ${secs >= 86400 ? `${secs / 86400} day${secs === 86400 ? '' : 's'}` : `${secs} seconds`}, which is the maximum allowed. Please try again later.`,
      );
      view.status = 429;
      return view;
    }

    const now = nowIso();
    const isFirst = (yield* countUsers()) === 0;
    const hash = yield* Effect.promise(() => hashPassword(password));
    const row = Option.getOrNull(
      yield* db.first<{ user_id: number }>(
        `INSERT INTO user (user_name, user_password, user_email, user_registration, user_editcount, user_touched)
       VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (user_name) DO NOTHING RETURNING user_id`,
        name,
        hash,
        email || null,
        now,
        now,
      ),
    );
    if (!row) {
      view.errors.push('Username entered already in use. Please choose a different name.');
      return view;
    }
    const actorId = yield* getOrCreateActor(row.user_id, name);
    const statements = [logStatement(db, { type: 'newusers', action: 'create', actorId, title: userPage(name), comment: '' })];
    if (isFirst) {
      for (const g of config.bootstrapGroups) {
        statements.push(db.prepare('INSERT OR IGNORE INTO user_groups (ug_user, ug_group) VALUES (?, ?)', row.user_id, g));
      }
      statements.push(
        logStatement(db, {
          type: 'rights',
          action: 'autopromote',
          actorId,
          title: userPage(name),
          comment: 'First account on this wiki',
          params: { old: [], new: config.bootstrapGroups },
        }),
      );
    }
    yield* db.batch(statements);
    yield* createSession(ctx.astro.cookies, row.user_id, ctx.secure);
    if (email) yield* sendConfirmation(ctx, { user_id: row.user_id, user_name: name }, email);
    return ctx.redirect(ctx.param('returnto') ? returnTo(ctx) : userPage(name).url(), 303);
  });

const userLogout: Handler = (ctx) =>
  Effect.gen(function* () {
    if (ctx.user.isAnon) {
      return formView(ctx, 'UserLogout', 'Log out', null, { intro: '<p>You are not logged in.</p>' });
    }
    if (ctx.isPost && ctx.tokenOk()) {
      yield* destroySession(ctx.astro.cookies);
      return ctx.redirect(returnTo(ctx), 303);
    }
    return formView(
      ctx,
      'UserLogout',
      'Log out',
      {
        method: 'post',
        action: specialPage('UserLogout').url(ctx.param('returnto') ? { returnto: ctx.param('returnto')! } : undefined),
        submit: 'Log out',
        fields: [],
      },
      { intro: '<p>Do you want to log out?</p>' },
    );
  });

const changePassword: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (ctx.user.isAnon) return ctx.redirect(specialPage('UserLogin').url({ returnto: 'Special:ChangePassword' }));
    const form: FormSpec = {
      method: 'post',
      action: specialPage('ChangePassword').url(),
      submit: 'Change password',
      fields: [
        { type: 'password', name: 'oldpassword', label: 'Current password', required: true, autocomplete: 'current-password' },
        { type: 'password', name: 'password', label: 'New password', required: true, autocomplete: 'new-password' },
        { type: 'password', name: 'retype', label: 'Confirm new password', required: true, autocomplete: 'new-password' },
      ],
    };
    const view = formView(ctx, 'ChangePassword', 'Change password', form);
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Session data was lost. Please resubmit the form.');
      return view;
    }
    const user = Option.getOrNull(yield* getUserByName(ctx.user.name));
    const next = ctx.param('password') ?? '';
    if (!user || !(yield* Effect.promise(() => verifyPassword(ctx.param('oldpassword') ?? '', user.user_password))))
      view.errors.push('The current password is incorrect.');
    if (next.length < config.minPasswordLength) view.errors.push(`Passwords must be at least ${config.minPasswordLength} characters.`);
    if (next !== (ctx.param('retype') ?? '')) view.errors.push('The passwords you entered do not match.');
    if (view.errors.length || !user) return view;
    yield* db.run(
      'UPDATE user SET user_password = ?, user_touched = ? WHERE user_id = ?',
      yield* Effect.promise(() => hashPassword(next)),
      nowIso(),
      user.user_id,
    );
    // Log out everywhere else, then start a fresh session here.
    yield* destroyAllSessions(user.user_id);
    yield* createSession(ctx.astro.cookies, user.user_id, ctx.secure);
    return formView(ctx, 'ChangePassword', 'Change password', null, { success: 'Your password has been changed. Other sessions have been logged out.' });
  });

// ---- Lists ----------------------------------------------------------------------------------

function changeListOptions(ctx: Ctx) {
  const days = [1, 3, 7, 14, 30, 90].includes(Number(ctx.param('days'))) ? Number(ctx.param('days')) : 30;
  const limit = Math.min(Math.max(Number(ctx.param('limit')) || 50, 1), 500);
  const ns = ctx.param('namespace');
  return { days, limit, hideMinor: ctx.param('hideminor') === '1', namespace: ns !== null && ns !== '' && !isNaN(Number(ns)) ? Number(ns) : null };
}

const recentChanges: Handler = (ctx) =>
  Effect.gen(function* () {
    const options = changeListOptions(ctx);
    const before = Number(ctx.param('offset')) || undefined;
    const rows = yield* getRecentChanges({ ...options, limit: options.limit + 1, before });
    return {
      kind: 'changes',
      mode: 'recent',
      heading: 'Recent changes',
      title: specialPage('RecentChanges'),
      action: 'special',
      rows: rows.slice(0, options.limit),
      options,
      nextOffset: rows.length > options.limit ? rows[options.limit - 1].rev_id : null,
      noindex: true,
    };
  });

function loginToWatch(name: string): View {
  return errorView(
    'Not logged in',
    `You must <a href="${escapeAttr(specialPage('UserLogin').url({ returnto: `Special:${name}` }))}">log in</a> to view or edit your watchlist.`,
    401,
    specialPage(name),
  );
}

/** Special:Watchlist: recent changes to watched pages; unseen ones in bold. */
const watchlist: Handler = (ctx) =>
  Effect.gen(function* () {
    if (ctx.user.isAnon) return loginToWatch('Watchlist');
    if (ctx.isPost && ctx.tokenOk() && ctx.param('markseen') === '1') {
      yield* markAllSeen(ctx.user.id);
      return ctx.redirect(specialPage('Watchlist').url(), 303);
    }
    const options = changeListOptions(ctx);
    const before = Number(ctx.param('offset')) || undefined;
    const rows = yield* getRecentChanges({ ...options, limit: options.limit + 1, before, watcher: ctx.user.id });
    return {
      kind: 'changes',
      mode: 'watchlist',
      heading: 'Watchlist',
      title: specialPage('Watchlist'),
      action: 'special',
      rows: rows.slice(0, options.limit),
      options,
      watchCount: (yield* getWatchedTitles(ctx.user.id)).length,
      nextOffset: rows.length > options.limit ? rows[options.limit - 1].rev_id : null,
      noindex: true,
    };
  });

/** Special:EditWatchlist (remove titles) and Special:EditWatchlist/raw (one title per line). */
const editWatchlist: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    if (ctx.user.isAnon) return loginToWatch('EditWatchlist');
    const raw = sub.toLowerCase() === 'raw';
    const self = specialPage('EditWatchlist', raw ? 'raw' : undefined);
    const errors: string[] = [];
    let success: string | undefined;
    if (ctx.isPost) {
      if (!ctx.tokenOk()) errors.push('Your session expired. Please try again.');
      else if (raw) {
        const lines = (ctx.param('wpTitles') ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const titles: Title[] = [];
        const bad: string[] = [];
        for (const line of lines) {
          const t = Title.newFromText(line);
          if (t && t.canExist) titles.push(t);
          else bad.push(line);
        }
        if (bad.length) errors.push(`These titles are invalid and were not saved: ${bad.map(escapeHtml).join(', ')}`);
        else {
          yield* replaceWatchlist(ctx.user.id, titles);
          success = 'Your watchlist has been updated.';
        }
      } else {
        const titles = (ctx.form?.getAll('titles') ?? []).map((v) => Title.newFromText(String(v))).filter((t): t is Title => !!t && t.canExist);
        yield* removeFromWatchlist(ctx.user.id, titles);
        success = `${titles.length} title${titles.length === 1 ? ' was' : 's were'} removed from your watchlist.`;
      }
    }
    const watched = yield* getWatchedTitles(ctx.user.id);
    const links = `<p>${link(specialPage('Watchlist'), 'View relevant changes')} | ${raw ? link(specialPage('EditWatchlist'), 'View and edit watchlist') : link(specialPage('EditWatchlist', 'raw'), 'Edit raw watchlist')}</p>`;
    if (raw) {
      return formView(
        ctx,
        'EditWatchlist',
        'Edit raw watchlist',
        {
          method: 'post',
          action: self.url(),
          submit: 'Update watchlist',
          fields: [
            {
              type: 'textarea',
              name: 'wpTitles',
              label: 'Titles',
              value: watched.map((t) => t.prefixedText).join('\n'),
              help: 'One title per line. Talk pages are watched together with their subject pages.',
            },
          ],
        },
        {
          title: self,
          errors,
          success,
          intro: links + '<p>Titles on your watchlist are shown below, one per line. Add or remove lines and click "Update watchlist".</p>',
        },
      );
    }
    const byNs = new Map<number, Title[]>();
    for (const t of watched) byNs.set(t.ns, [...(byNs.get(t.ns) ?? []), t]);
    let html = '';
    for (const [ns, titles] of byNs) {
      html += `<h3>${escapeHtml(ns === NS.MAIN ? '(Main)' : (NAMESPACE_NAMES[ns] ?? String(ns)).replace(/_/g, ' '))}</h3><ul class="mw-watchlist-titles">`;
      html += titles
        .map(
          (t) =>
            `<li><label><input type="checkbox" name="titles" value="${escapeAttr(t.prefixedText)}"> </label>${link(t)} (${link(t.talkPage(), 'talk')} | ${link(t, 'history', { action: 'history' })})</li>`,
        )
        .join('');
      html += '</ul>';
    }
    return formView(
      ctx,
      'EditWatchlist',
      'Edit watchlist',
      watched.length
        ? {
            method: 'post',
            action: self.url(),
            submit: 'Remove titles',
            fields: [{ type: 'html', name: 'list', html }],
          }
        : null,
      {
        title: self,
        errors,
        success,
        intro:
          links +
          (watched.length
            ? `<p>Your watchlist has ${watched.length} title${watched.length === 1 ? '' : 's'}, not counting talk pages. To remove a title, check the box next to it and click "Remove titles".</p>`
            : '<p>Your watchlist is empty.</p>'),
      },
    );
  });

/** Special:AbuseLog: actions refused by rate limits, spam filters and CAPTCHAs. */
const abuseLog: Handler = (ctx) =>
  Effect.gen(function* () {
    if (!can(ctx.user, 'abuselog')) return errorView('Permission error', 'You do not have permission to view the abuse log.', 403, specialPage('AbuseLog'));
    const userParam = (ctx.param('wpSearchUser') ?? '').trim();
    const before = Number(ctx.param('offset')) || undefined;
    const limit = 50;
    const rows = yield* getAbuseLog({
      user: userParam ? (isIPAddress(userParam) ? userParam : (normalizeUserName(userParam) ?? userParam)) : undefined,
      limit: limit + 1,
      before,
    });
    const filters: Record<string, string> = {
      ratelimit: 'a rate limit',
      spamblacklist: 'the spam blacklist',
      spamregex: 'the spam filter',
      captcha: 'the CAPTCHA',
      svgscript: 'the SVG safety check',
    };
    const items = rows.slice(0, limit).map((r) => {
      const t = Title.make(r.afl_namespace, r.afl_title);
      const who = userToolLinks(r.afl_user_text, !r.afl_user) + (r.afl_user ? ` <span class="mw-abuselog-ip">(${escapeHtml(r.afl_ip)})</span>` : '');
      return (
        `${escapeHtml(formatTime(r.afl_timestamp))}: ${who} triggered ${escapeHtml(filters[r.afl_filter] ?? r.afl_filter)}, performing the action "${escapeHtml(r.afl_action)}" on ${t.isSpecial ? escapeHtml(t.prefixedText) : link(t)}.` +
        (r.afl_detail ? ` <span class="mw-abuselog-details">Details: <code>${escapeHtml(r.afl_detail)}</code></span>` : '') +
        ' Action taken: Disallow.'
      );
    });
    return {
      kind: 'list',
      heading: 'Abuse log',
      title: specialPage('AbuseLog'),
      action: 'special',
      noindex: true,
      intro:
        '<p>Saves, moves and account creations that were refused by a rate limit, the spam blacklist, the spam filter or a CAPTCHA. Entries are kept for 90 days.</p>',
      items,
      empty: 'No matching items in the abuse log.',
      form: {
        method: 'get',
        action: specialPage('AbuseLog').url(),
        submit: 'Search',
        inline: true,
        fields: [{ type: 'text', name: 'wpSearchUser', label: 'User', value: userParam }],
      },
      next:
        rows.length > limit ? { href: specialPage('AbuseLog').url({ wpSearchUser: userParam, offset: rows[limit - 1].afl_id }), label: 'Older entries' } : null,
    };
  });

/** "rollback" links for the contributions that are still the latest revision of their page. */
function contribRollbackLinks(ctx: Ctx, rows: ChangeRow[], name: string): WikiEffect<Record<number, string>> {
  return Effect.gen(function* () {
    const out: Record<number, string> = {};
    for (const r of rows.filter((r) => r.rev_id === r.page_latest).slice(0, 50)) {
      const info = yield* rollbackCount(r.rev_page);
      if (info && info.name === name) out[r.rev_id] = rollbackLink(Title.make(r.page_namespace, r.page_title), info);
    }
    return out;
  });
}

const contributions: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const target = (sub || ctx.param('target') || '').trim();
    const title = specialPage('Contributions', target || undefined);
    const options = { ...changeListOptions(ctx), target };
    if (!target) {
      return formView(ctx, 'Contributions', 'User contributions', {
        method: 'get',
        action: specialPage('Contributions').url(),
        submit: 'Search',
        inline: true,
        fields: [{ type: 'text', name: 'target', label: 'IP address or username' }],
      });
    }
    const isAnon = isIPAddress(target);
    const name = isAnon ? target : normalizeUserName(target);
    if (!name) return errorView('Invalid username', `"${escapeHtml(target)}" is not a valid username.`, 400, title);
    const actor = Option.getOrNull(yield* getActorByName(name));
    const before = Number(ctx.param('offset')) || undefined;
    const rows = actor ? yield* getRecentChanges({ ...options, limit: options.limit + 1, actorId: actor.actor_id, before }) : [];
    const user = isAnon ? null : Option.getOrNull(yield* getUserByName(name));
    const block = Option.getOrNull(yield* getActiveBlock(user?.user_id ?? null, isAnon ? name : null));
    return {
      kind: 'changes',
      mode: 'contribs',
      heading: `User contributions for ${name}`,
      title: specialPage('Contributions', name),
      action: 'special',
      rows: rows.slice(0, options.limit),
      options: { ...options, target: name },
      targetIsAnon: isAnon,
      targetExists: isAnon || !!user,
      nextOffset: rows.length > options.limit ? rows[options.limit - 1].rev_id : null,
      block,
      rollback: can(ctx.user, 'rollback') ? yield* contribRollbackLinks(ctx, rows.slice(0, options.limit), name) : undefined,
      noindex: true,
    };
  });

const allPages: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const ns = Number(ctx.param('namespace') ?? 0) || 0;
    const from = (ctx.param('from') ?? sub ?? '').replace(/ /g, '_');
    const hideRedirects = ctx.param('hideredirects') === '1';
    const limit = 200;
    const rows = yield* getAllPages(ns, from ? (Title.newFromText(from, ns)?.dbKey ?? from) : '', limit, hideRedirects);
    const items = rows.slice(0, limit).map((r) => {
      const t = Title.make(r.page_namespace, r.page_title);
      const a = `<a href="${escapeAttr(t.url(r.page_is_redirect ? { redirect: 'no' } : undefined))}"${r.page_is_redirect ? ' class="mw-redirect"' : ''}>${escapeHtml(t.prefixedText)}</a>`;
      return r.page_is_redirect ? `<i>${a}</i>` : a;
    });
    const next = rows.length > limit ? Title.make(ns, rows[limit].page_title) : null;
    const view: ListView = {
      kind: 'list',
      heading: 'All pages',
      title: specialPage('AllPages'),
      action: 'special',
      items,
      columns: true,
      empty: 'No pages found.',
      form: {
        method: 'get',
        action: specialPage('AllPages').url(),
        submit: 'Go',
        inline: true,
        fields: [
          { type: 'text', name: 'from', label: 'Display pages starting at', value: from.replace(/_/g, ' ') },
          { type: 'select', name: 'namespace', label: 'Namespace', value: String(ns), options: namespaceOptions(false) },
          { type: 'checkbox', name: 'hideredirects', label: 'Hide redirects', checked: hideRedirects, value: '1' },
        ],
      },
      next: next
        ? {
            href: specialPage('AllPages').url({ from: next.text, namespace: ns, ...(hideRedirects ? { hideredirects: 1 } : {}) }),
            label: `Next page (${next.prefixedText})`,
          }
        : null,
    };
    return view;
  });

const randomPage: Handler = (ctx) =>
  Effect.gen(function* () {
    const page = Option.getOrNull(yield* getRandomPage());
    const t = page ? Title.make(page.page_namespace, page.page_title) : Title.newFromText(config.mainPage)!;
    return ctx.redirect(t.url());
  });

/** Special:Search: "Go" to an exact title, else ranked full-text results (FTS5). */
const search: Handler = (ctx) =>
  Effect.gen(function* () {
    const q = (ctx.param('search') ?? '').trim();
    const fulltext = ctx.param('fulltext') !== null;
    if (q && !fulltext) {
      const t = Title.newFromText(q);
      if (t && (t.isSpecial || (yield* pagesExist([t])).has(t.key))) return ctx.redirect(t.url());
    }
    const allNs = Object.keys(NAMESPACE_NAMES)
      .map(Number)
      .filter((n) => n >= 0);
    let namespaces = allNs.filter((n) => ctx.param(`ns${n}`) === '1');
    if (!namespaces.length) namespaces = [NS.MAIN];
    const limit = Math.min(Math.max(Number(ctx.param('limit')) || 20, 1), 100);
    const offset = Math.max(Number(ctx.param('offset')) || 0, 0);
    const nsBoxes = allNs
      .map(
        (n) =>
          `<label class="mw-search-ns"><input type="checkbox" name="ns${n}" value="1"${namespaces.includes(n) ? ' checked' : ''}> ${escapeHtml(n === NS.MAIN ? '(Main)' : NAMESPACE_NAMES[n].replace(/_/g, ' '))}</label>`,
      )
      .join(' ');
    const form: FormSpec = {
      method: 'get',
      action: specialPage('Search').url(),
      submit: 'Search',
      inline: true,
      fields: [
        { type: 'text', name: 'search', label: 'Search', value: q, autofocus: true },
        { type: 'hidden', name: 'fulltext', value: '1' },
        { type: 'html', name: 'namespaces', html: `<details class="mw-search-namespaces"><summary>Search in namespaces</summary>${nsBoxes}</details>` },
      ],
    };
    const base = { kind: 'list' as const, title: specialPage('Search'), action: 'special' as const, form, noindex: true };
    if (!q) return { ...base, heading: 'Search', items: [], empty: '' };

    const exact = Title.newFromText(q);
    let intro = '';
    if (exact && exact.canExist) {
      const exists = (yield* pagesExist([exact])).has(exact.key);
      intro = exists
        ? `<p class="mw-search-exists">There is a page named "${link(exact)}" on this wiki.</p>`
        : `<p class="mw-search-createlink">Create the page "<a href="${escapeAttr(exact.url({ action: 'edit' }))}" class="new">${escapeHtml(exact.prefixedText)}</a>" on this wiki!</p>`;
    }
    const match = buildMatch(q);
    if (!match) return { ...base, heading: 'Search results', items: [], intro, empty: 'The search query has no words to search for.' };
    // A malformed FTS5 query fails in D1: show it as a failed search, not an error page.
    const found = yield* searchText(match, { namespaces, limit, offset }).pipe(
      Effect.map(Option.some),
      Effect.catchTag('DatabaseError', (e) => Effect.logError('search failed', q, e.cause).pipe(Effect.as(Option.none()))),
    );
    if (Option.isNone(found)) {
      return { ...base, heading: 'Search results', items: [], intro, empty: 'An error has occurred while searching. Please try a different query.' };
    }
    const result = found.value;
    const items = result.hits.map((h) => {
      const t = Title.make(h.page_namespace, h.page_title);
      const name = (t.nsText ? escapeHtml(t.nsText.replace(/_/g, ' ')) + ':' : '') + h.titleHtml;
      return (
        `<div class="mw-search-result-heading"><a href="${escapeAttr(t.url())}" title="${escapeAttr(t.prefixedText)}">${name}</a></div>` +
        (h.snippet ? `<div class="searchresult">${h.snippet}</div>` : '') +
        `<div class="mw-search-result-data">${(h.page_len / 1024).toFixed(1)} KB - ${escapeHtml(formatTime(h.page_touched))}</div>`
      );
    });
    const pageUrl = (o: number) =>
      specialPage('Search').url({ search: q, fulltext: 1, limit, offset: o, ...Object.fromEntries(namespaces.map((n) => [`ns${n}`, 1])) });
    if (result.total) {
      intro += `<p class="results-info">Results <b>${offset + 1} – ${offset + result.hits.length}</b> of <b>${result.total}</b></p>`;
    }
    const prev = offset > 0 ? `<a href="${escapeAttr(pageUrl(Math.max(0, offset - limit)))}" class="mw-prevlink">previous ${limit}</a>` : `previous ${limit}`;
    const nextLink = offset + limit < result.total ? `<a href="${escapeAttr(pageUrl(offset + limit))}" class="mw-nextlink">next ${limit}</a>` : `next ${limit}`;
    return {
      ...base,
      heading: 'Search results',
      items,
      intro,
      empty: 'There were no results matching the query.',
      after: result.total > limit ? `<p class="mw-search-pager">View (${prev} | ${nextLink})</p>` : undefined,
    };
  });

const listUsersPage: Handler = (ctx) =>
  Effect.gen(function* () {
    const from = (ctx.param('username') ?? '').trim();
    const group = ctx.param('group') || undefined;
    const limit = 100;
    const rows = yield* listUsers(from ? (normalizeUserName(from) ?? from) : '', limit, group);
    const items = rows.slice(0, limit).map((r) => {
      const groups = r.groups
        ? r.groups
            .split(',')
            .map((g) => g)
            .join(', ')
        : '';
      return `${userToolLinks(r.user_name, false)}${groups ? ` (${escapeHtml(groups)})` : ''} [${r.user_editcount} edit${r.user_editcount === 1 ? '' : 's'}] <span class="mw-usercreated">Created on ${escapeHtml(formatDate(r.user_registration))}</span>`;
    });
    const groupOptions: [string, string][] = [
      ['', '(all)'],
      ...Object.keys(config.groupPermissions)
        .filter((g) => !['*', 'user', 'autoconfirmed'].includes(g))
        .map((g) => [g, g] as [string, string]),
    ];
    return {
      kind: 'list',
      heading: 'Users list',
      title: specialPage('ListUsers'),
      action: 'special',
      items,
      empty: 'No users found.',
      form: {
        method: 'get',
        action: specialPage('ListUsers').url(),
        submit: 'Show',
        inline: true,
        fields: [
          { type: 'text', name: 'username', label: 'Display users starting at', value: from },
          { type: 'select', name: 'group', label: 'Group', value: group ?? '', options: groupOptions },
        ],
      },
      next:
        rows.length > limit
          ? { href: specialPage('ListUsers').url({ username: rows[limit].user_name, ...(group ? { group } : {}) }), label: 'Next page' }
          : null,
    };
  });

const userRights: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const target = (sub || ctx.param('user') || '').trim();
    const canChange = can(ctx.user, 'userrights');
    const heading = canChange ? 'User rights management' : 'User group membership';
    const lookup: FormSpec = {
      method: 'get',
      action: specialPage('UserRights').url(),
      submit: 'Load user groups',
      inline: true,
      fields: [{ type: 'text', name: 'user', label: 'Username', value: target }],
    };
    if (!target) return formView(ctx, 'UserRights', heading, lookup);
    const name = normalizeUserName(target);
    const user = name ? Option.getOrNull(yield* getUserByName(name)) : null;
    if (!user) return formView(ctx, 'UserRights', heading, lookup, { errors: [`User "${target}" does not exist.`], status: 404 });

    const current = yield* getUserGroups(user.user_id);
    const view = formView(ctx, 'UserRights', heading, null);
    view.title = specialPage('UserRights', user.user_name);
    const groupList = current.length ? current.join(', ') : '(none)';
    view.intro = `<p>User: ${userToolLinks(user.user_name, false)}</p><p>Member of: <b>${escapeHtml(groupList)}</b></p>`;
    view.after = `<h2>Rights log</h2>` + logListHtml(yield* getLogs({ type: 'rights', title: userPage(user.user_name), limit: 20 }));

    if (canChange) {
      view.form = {
        method: 'post',
        action: specialPage('UserRights', user.user_name).url(),
        submit: 'Save user groups',
        legend: `Change user groups of ${user.user_name}`,
        fields: [
          { type: 'checkboxes', name: 'groups', label: 'Groups', boxes: config.assignableGroups.map((g) => [g, g, current.includes(g), false]) },
          { type: 'text', name: 'reason', label: 'Reason' },
        ],
      };
    }
    if (!ctx.isPost) return view;
    if (!canChange) return errorView('Permission error', 'You do not have permission to change user groups.', 403, view.title);
    if (!ctx.tokenOk()) {
      view.errors.push('Session data was lost. Please resubmit the form.');
      return view;
    }
    const wanted = new Set(
      ctx
        .form!.getAll('groups')
        .map(String)
        .filter((g) => config.assignableGroups.includes(g)),
    );
    const add = config.assignableGroups.filter((g) => wanted.has(g) && !current.includes(g));
    const remove = config.assignableGroups.filter((g) => !wanted.has(g) && current.includes(g));
    if (user.user_id === ctx.user.id && remove.includes('bureaucrat')) {
      view.errors.push('You cannot remove yourself from the bureaucrat group.');
      return view;
    }
    if (add.length || remove.length) {
      const actorId = yield* getOrCreateActor(ctx.user.id, ctx.user.name);
      const statements = [
        ...add.map((g) => db.prepare('INSERT OR IGNORE INTO user_groups (ug_user, ug_group) VALUES (?, ?)', user.user_id, g)),
        ...remove.map((g) => db.prepare('DELETE FROM user_groups WHERE ug_user = ? AND ug_group = ?', user.user_id, g)),
        logStatement(db, {
          type: 'rights',
          action: 'rights',
          actorId,
          title: userPage(user.user_name),
          comment: ctx.param('reason') ?? '',
          params: { old: current, new: [...current.filter((g) => !remove.includes(g)), ...add] },
        }),
      ];
      yield* db.batch(statements);
    }
    return ctx.redirect(specialPage('UserRights', user.user_name).url(), 303);
  });

// ---- Blocks ---------------------------------------------------------------------------------

const blockPage: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (!can(ctx.user, 'block')) return errorView('Permission error', 'You do not have permission to block users.', 403, specialPage('Block'));
    const targetRaw = (sub || ctx.param('wpTarget') || '').trim();
    const form = (target: string): FormSpec => ({
      method: 'post',
      action: specialPage('Block').url(),
      submit: 'Block',
      fields: [
        { type: 'text', name: 'wpTarget', label: 'Username or IP address', value: target, required: true },
        { type: 'select', name: 'wpExpiry', label: 'Expiration', options: EXPIRY_OPTIONS, value: 'infinite' },
        { type: 'text', name: 'wpReason', label: 'Reason' },
        { type: 'checkbox', name: 'wpCreateAccount', label: 'Prevent account creation', checked: true, value: '1' },
      ],
    });
    const view = formView(ctx, 'Block', 'Block user', form(targetRaw), {
      intro: '<p>Use the form below to block editing access from a specific IP address or username.</p>',
      after: `<p>${link(specialPage('BlockList'), 'View existing blocks')}</p>`,
    });
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Session data was lost. Please resubmit the form.');
      return view;
    }
    const isIp = isIPAddress(targetRaw);
    const name = isIp ? targetRaw : normalizeUserName(targetRaw);
    const user = name && !isIp ? Option.getOrNull(yield* getUserByName(name)) : null;
    if (!name || (!isIp && !user)) view.errors.push(`User "${targetRaw}" does not exist.`);
    if (user && user.user_id === ctx.user.id) view.errors.push('You cannot block yourself.');
    const expiry = parseExpiry(ctx.param('wpExpiry') ?? 'infinite');
    if (expiry === undefined) view.errors.push('Invalid expiry time.');
    if (view.errors.length || !name) return view;
    if (Option.getOrNull(yield* getActiveBlock(user?.user_id ?? null, isIp ? name : null))) {
      view.errors.push(`"${name}" is already blocked.`);
      return view;
    }
    const actorId = yield* getOrCreateActor(ctx.user.id, ctx.user.name);
    const reason = (ctx.param('wpReason') ?? '').trim();
    yield* db.batch([
      db.prepare(
        'INSERT INTO block (bl_user, bl_address, bl_by_actor, bl_reason, bl_timestamp, bl_expiry, bl_create_account) VALUES (?, ?, ?, ?, ?, ?, ?)',
        user?.user_id ?? null,
        isIp ? name : null,
        actorId,
        reason,
        nowIso(),
        expiry ?? null,
        ctx.param('wpCreateAccount') === '1' ? 1 : 0,
      ),
      logStatement(db, { type: 'block', action: 'block', actorId, title: userPage(name), comment: reason, params: { expiry: expiry ?? 'infinite' } }),
    ]);
    return formView(ctx, 'Block', 'Block succeeded', null, {
      success: `${name} has been blocked.`,
      after: `<p>${link(specialPage('BlockList'), 'View existing blocks')}</p>`,
    });
  });

const unblockPage: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (!can(ctx.user, 'block')) return errorView('Permission error', 'You do not have permission to unblock users.', 403, specialPage('Unblock'));
    const target = (sub || ctx.param('wpTarget') || '').trim();
    const view = formView(ctx, 'Unblock', 'Unblock user', {
      method: 'post',
      action: specialPage('Unblock').url(),
      submit: 'Unblock',
      fields: [
        { type: 'text', name: 'wpTarget', label: 'Username or IP address', value: target, required: true },
        { type: 'text', name: 'wpReason', label: 'Reason' },
      ],
    });
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Session data was lost. Please resubmit the form.');
      return view;
    }
    const isIp = isIPAddress(target);
    const name = isIp ? target : normalizeUserName(target);
    const user = name && !isIp ? Option.getOrNull(yield* getUserByName(name)) : null;
    const block = name ? Option.getOrNull(yield* getActiveBlock(user?.user_id ?? null, isIp ? name : null)) : null;
    if (!block || !name) {
      view.errors.push(`"${target}" is not blocked.`);
      return view;
    }
    const actorId = yield* getOrCreateActor(ctx.user.id, ctx.user.name);
    yield* db.batch([
      db.prepare('DELETE FROM block WHERE bl_id = ?', block.bl_id),
      logStatement(db, { type: 'block', action: 'unblock', actorId, title: userPage(name), comment: (ctx.param('wpReason') ?? '').trim() }),
    ]);
    return formView(ctx, 'Unblock', 'Unblocked', null, {
      success: `${name} has been unblocked.`,
      after: `<p>${link(specialPage('BlockList'), 'View existing blocks')}</p>`,
    });
  });

const blockList: Handler = (ctx) =>
  Effect.gen(function* () {
    const blocks = yield* listBlocks(200);
    const items = blocks.map((b) => {
      const target = b.target_name ?? b.bl_address ?? '?';
      const unblock = can(ctx.user, 'block') ? ` (${link(specialPage('Unblock', target), 'unblock')})` : '';
      return `${escapeHtml(formatTime(b.bl_timestamp))}, ${userLinkHtml(b.by_name, false)} blocked ${userToolLinks(target, !b.target_name)} (expires ${escapeHtml(
        b.bl_expiry ? formatTime(b.bl_expiry) : 'infinite',
      )}${b.bl_create_account ? ', account creation disabled' : ''}) <span class="comment">(${escapeHtml(b.bl_reason)})</span>${unblock}`;
    });
    return {
      kind: 'list',
      heading: 'Blocked users',
      title: specialPage('BlockList'),
      action: 'special',
      items,
      empty: 'There are currently no active blocks.',
    };
  });

// ---- Logs -----------------------------------------------------------------------------------

const LOG_TYPES: [string, string][] = [
  ['', 'All public logs'],
  ['block', 'Block log'],
  ['delete', 'Deletion log'],
  ['move', 'Move log'],
  ['newusers', 'User creation log'],
  ['protect', 'Protection log'],
  ['rights', 'User rights log'],
  ['upload', 'File upload log'],
];

const logPage: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const type = (sub || ctx.param('type') || '').trim();
    const performer = (ctx.param('user') ?? '').trim();
    const pageParam = (ctx.param('page') ?? '').trim();
    const actor = performer ? Option.getOrNull(yield* getActorByName(normalizeUserName(performer) ?? performer)) : null;
    const title = pageParam ? Title.newFromText(pageParam) : null;
    const before = Number(ctx.param('offset')) || undefined;
    const limit = 50;
    const rows =
      performer && !actor
        ? []
        : yield* getLogs({
            type: LOG_TYPES.some(([t]) => t === type) ? type || undefined : undefined,
            performer: actor?.actor_id,
            title: title ?? undefined,
            limit: limit + 1,
            before,
          });
    const heading = LOG_TYPES.find(([t]) => t === type)?.[1] ?? 'Logs';
    return {
      kind: 'list',
      heading,
      title: specialPage('Log', type || undefined),
      action: 'special',
      items: rows.slice(0, limit).map(logLineHtml),
      empty: 'No matching items in log.',
      form: {
        method: 'get',
        action: specialPage('Log').url(),
        submit: 'Show',
        inline: true,
        fields: [
          { type: 'select', name: 'type', label: 'Log', value: type, options: LOG_TYPES },
          { type: 'text', name: 'user', label: 'Performer', value: performer },
          { type: 'text', name: 'page', label: 'Target', value: pageParam },
        ],
      },
      next:
        rows.length > limit
          ? { href: specialPage('Log').url({ type, user: performer, page: pageParam, offset: rows[limit - 1].log_id }), label: 'Older entries' }
          : null,
    };
  });

const protectedPages: Handler = (ctx) =>
  Effect.gen(function* () {
    const rows = yield* getProtectedPages(500);
    const items = rows.map((r) => {
      const t = Title.make(r.ns, r.title);
      const a = r.page_exists ? link(t) : `<a href="${escapeAttr(t.url({ action: 'edit', redlink: 1 }))}" class="new">${escapeHtml(t.prefixedText)}</a>`;
      return `${a} (${r.page_exists ? 'edit' : 'create'}=${escapeHtml(r.level)}${r.expiry ? ', expires ' + escapeHtml(formatTime(r.expiry)) : ''}) (${link(t, 'change', { action: 'protect' })})`;
    });
    return {
      kind: 'list',
      heading: 'Protected pages',
      title: specialPage('ProtectedPages'),
      action: 'special',
      items,
      empty: 'No pages are currently protected.',
    };
  });

// ---- Info pages -----------------------------------------------------------------------------

const statistics: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const [pages, articles, edits, users] = yield* db.batch<{ n: number }>([
      db.prepare('SELECT count(*) AS n FROM page'),
      db.prepare('SELECT count(*) AS n FROM page WHERE page_namespace = 0 AND page_is_redirect = 0'),
      db.prepare('SELECT count(*) AS n FROM revision'),
      db.prepare('SELECT count(*) AS n FROM user'),
    ]);
    const row = (label: string, v: number) => `<tr><td>${label}</td><td class="mw-statistics-numbers">${v.toLocaleString('en-US')}</td></tr>`;
    const n = (r: D1Result<{ n: number }>) => r.results[0]?.n ?? 0;
    return {
      kind: 'message',
      heading: 'Statistics',
      title: specialPage('Statistics'),
      action: 'special',
      html: `<table class="wikitable mw-statistics-table"><tr><th colspan="2">Page statistics</th></tr>${row('Content pages', n(articles))}${row('Pages', n(pages))}<tr><th colspan="2">Edit statistics</th></tr>${row('Page edits', n(edits))}<tr><th colspan="2">User statistics</th></tr>${row(`${link(specialPage('ListUsers'), 'Registered users')}`, n(users))}</table>`,
    };
  });

const version: Handler = () =>
  Effect.gen(function* () {
    return {
      kind: 'message',
      heading: 'Version',
      title: specialPage('Version'),
      action: 'special',
      html: `<p>This wiki runs <b>Kakia Wiki</b>, a MediaWiki-style wiki engine built on <a class="external" href="https://astro.build">Astro</a>, running on Cloudflare Workers with D1. It is not affiliated with MediaWiki or the Wikimedia Foundation.</p>
<table class="wikitable"><tr><th>Component</th><th>Notes</th></tr>
<tr><td>Wikitext parser</td><td>Port of MediaWiki's legacy parser: formatting, links, lists, tables, headings, TOC, nowiki/pre, signatures.</td></tr>
<tr><td>Preprocessor</td><td>Template transclusion with parameters, &lt;noinclude&gt;/&lt;includeonly&gt;/&lt;onlyinclude&gt;, subst, magic variables and the core ParserFunctions (#if, #ifeq, #switch, #expr, #time, …). No Lua modules, references or images yet.</td></tr>
<tr><td>Storage</td><td>Cloudflare D1 (SQLite)</td></tr></table>`,
    };
  });

const specialPagesList: Handler = (ctx) =>
  Effect.gen(function* () {
    const groups = new Map<string, string[]>();
    for (const sp of SPECIAL_PAGES) {
      if (sp.restricted && !sp.restricted(ctx)) continue;
      const list = groups.get(sp.group) ?? [];
      list.push(`<li>${link(specialPage(sp.name), sp.heading)}</li>`);
      groups.set(sp.group, list);
    }
    let html = '';
    for (const [g, items] of groups) html += `<h2>${escapeHtml(g)}</h2><ul class="mw-specialpages-list">${items.join('')}</ul>`;
    return { kind: 'message', heading: 'Special pages', title: specialPage('SpecialPages'), action: 'special', html };
  });

const myPage =
  (target: 'page' | 'talk' | 'contribs'): Handler =>
  (ctx) =>
    Effect.gen(function* () {
      if (ctx.user.isAnon && target !== 'contribs') return ctx.redirect(specialPage('UserLogin').url());
      const t = target === 'page' ? userPage(ctx.user.name) : target === 'talk' ? userTalkPage(ctx.user.name) : specialPage('Contributions', ctx.user.name);
      return ctx.redirect(t.url());
    });

// ---- Link tables: WhatLinksHere, maintenance reports, RefreshLinks ----------------------------

const whatLinksHere: Handler = (ctx, sub) =>
  Effect.gen(function* () {
    const targetText = (sub || ctx.param('target') || '').trim();
    const target = targetText ? Title.newFromText(targetText) : null;
    const nsParam = ctx.param('namespace');
    const namespace = nsParam !== null && nsParam !== '' ? Number(nsParam) : null;
    const hide = (k: string) => ctx.param(k) === '1';
    const form: FormSpec = {
      method: 'get',
      action: specialPage('WhatLinksHere').url(),
      submit: 'Go',
      inline: true,
      fields: [
        { type: 'text', name: 'target', label: 'Page', value: target?.prefixedText ?? targetText, required: true },
        { type: 'select', name: 'namespace', label: 'Namespace', value: nsParam ?? '', options: namespaceOptions(true) },
        { type: 'checkbox', name: 'hidelinks', label: 'Hide links', checked: hide('hidelinks'), value: '1' },
        { type: 'checkbox', name: 'hidetrans', label: 'Hide transclusions', checked: hide('hidetrans'), value: '1' },
        { type: 'checkbox', name: 'hideredirs', label: 'Hide redirects', checked: hide('hideredirs'), value: '1' },
      ],
    };
    const base: Omit<ListView, 'heading' | 'items'> = {
      kind: 'list',
      title: specialPage('WhatLinksHere', target?.prefixedText),
      action: 'special',
      form,
      noindex: true,
    };
    if (!target || !target.canExist) {
      return { ...base, heading: 'What links here', items: [], empty: targetText ? 'Invalid title.' : '' };
    }
    const limit = 100;
    const from = Number(ctx.param('from')) || 0;
    const rows = yield* getBacklinks(target, {
      links: !hide('hidelinks'),
      transclusions: !hide('hidetrans'),
      redirects: !hide('hideredirs'),
      namespace,
      from,
      limit: limit + 1,
    });
    const items = rows.slice(0, limit).map((r) => {
      const t = Title.make(r.page_namespace, r.page_title);
      const notes = [
        r.is_redirect ? 'redirect page' : '',
        r.is_transclusion ? 'transclusion' : '',
        r.is_link && (r.is_redirect || r.is_transclusion) ? 'link' : '',
      ]
        .filter(Boolean)
        .join(' + ');
      const a = `<a href="${escapeAttr(t.url(r.page_is_redirect ? { redirect: 'no' } : undefined))}"${r.page_is_redirect ? ' class="mw-redirect"' : ''}>${escapeHtml(t.prefixedText)}</a>`;
      return `${a}${notes ? ` (${notes})` : ''} <span class="mw-whatlinkshere-tools">(${link(specialPage('WhatLinksHere', t.prefixedText), '← links')})</span>`;
    });
    const keep = (extra: Record<string, string | number>) => {
      const q: Record<string, string | number> = { target: target.prefixedText, ...extra };
      if (nsParam) q.namespace = nsParam;
      for (const k of ['hidelinks', 'hidetrans', 'hideredirs']) if (hide(k)) q[k] = 1;
      return q;
    };
    return {
      ...base,
      heading: `Pages that link to "${target.prefixedText}"`,
      intro: `<p>The following pages link to ${link(target)}:</p>`,
      items,
      empty: `No pages link to ${escapeHtml(target.prefixedText)}.`,
      next: rows.length > limit ? { href: specialPage('WhatLinksHere').url(keep({ from: rows[limit].page_id })), label: `Next ${limit}` } : null,
    };
  });

const wantedPage =
  (kind: 'pages' | 'templates' | 'categories', name: string, heading: string, unit: string): Handler =>
  (ctx) =>
    Effect.gen(function* () {
      const limit = 100;
      const offset = Number(ctx.param('offset')) || 0;
      const rows = yield* getWanted(kind, limit + 1, offset);
      const items = rows.slice(0, limit).map((r) => {
        const t = Title.make(r.namespace, r.title);
        const red = `<a href="${escapeAttr(t.url({ action: 'edit', redlink: 1 }))}" class="new" title="${escapeAttr(t.prefixedText + ' (page does not exist)')}">${escapeHtml(t.prefixedText)}</a>`;
        return `${red} (${link(specialPage('WhatLinksHere', t.prefixedText), `${r.n} ${r.n === 1 ? unit : unit + 's'}`)})`;
      });
      return {
        kind: 'list',
        heading,
        title: specialPage(name),
        action: 'special',
        items,
        empty: 'There are no results for this report.',
        intro: '<p>The following pages are linked to but do not exist, most-wanted first.</p>',
        next: rows.length > limit ? { href: specialPage(name).url({ offset: offset + limit }), label: `Next ${limit}` } : null,
      };
    });

const lonelyPage =
  (kind: 'uncategorized' | 'deadend', name: string, heading: string, intro: string): Handler =>
  (ctx) =>
    Effect.gen(function* () {
      const limit = 200;
      const offset = Number(ctx.param('offset')) || 0;
      const ns = Number(ctx.param('namespace') ?? 0) || 0;
      const rows = yield* getLonelyPages(kind, ns, limit + 1, offset);
      return {
        kind: 'list',
        heading,
        title: specialPage(name),
        action: 'special',
        columns: true,
        intro: `<p>${intro}</p>`,
        items: rows.slice(0, limit).map((r) => link(Title.make(r.page_namespace, r.page_title))),
        empty: 'There are no results for this report.',
        next: rows.length > limit ? { href: specialPage(name).url({ offset: offset + limit, namespace: ns }), label: `Next ${limit}` } : null,
      };
    });

/** Rebuild the link tables for every page, a batch per request (like refreshLinks.php). */
const refreshLinks: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (!can(ctx.user, 'refreshlinks'))
      return errorView('Permission error', 'You do not have permission to rebuild the link tables.', 403, specialPage('RefreshLinks'));
    const batch = 20;
    const intro =
      '<p>Rebuilds the link tables (links, transclusions, categories, redirects and page properties) for every page. Run it once after upgrading from a version without link tables, or after changing templates that many pages use.</p>';
    const formFor = (from: number, submit: string): FormSpec => ({
      method: 'post',
      action: specialPage('RefreshLinks').url(),
      submit,
      fields: [{ type: 'hidden', name: 'from', value: String(from) }],
    });
    if (!ctx.isPost) return formView(ctx, 'RefreshLinks', 'Refresh links', formFor(0, 'Start'), { intro });
    if (!ctx.tokenOk())
      return formView(ctx, 'RefreshLinks', 'Refresh links', formFor(0, 'Start'), { intro, errors: ['Your session expired. Please try again.'] });

    const from = Number(ctx.param('from')) || 0;
    const pages = yield* getPagesFrom(from, batch + 1);
    for (const p of pages.slice(0, batch)) {
      yield* updatePageLinks(ctx, Title.make(p.page_namespace, p.page_title), p.page_id, p.page_latest, p.rev_content, { touchBacklinks: false });
    }
    const total = Option.getOrNull(yield* db.first<{ n: number; last: number }>('SELECT count(*) AS n, max(page_id) AS last FROM page')) ?? { n: 0, last: 0 };
    const done = pages.length <= batch;
    const lastId = pages.slice(0, batch).at(-1)?.page_id ?? from;
    if (done) {
      return formView(ctx, 'RefreshLinks', 'Refresh links', null, {
        intro,
        success: `Done. Link tables are up to date for all ${total.n.toLocaleString('en-US')} pages.`,
      });
    }
    return formView(ctx, 'RefreshLinks', 'Refresh links', formFor(pages[batch].page_id, 'Continue'), {
      intro,
      success: `Processed pages up to ID ${lastId} of ${total.last}. Continue with the next batch.`,
    });
  });

// ---- Categories -----------------------------------------------------------------------------

/** Special:Categories: every category with members or a page, with member counts. */
const categoriesPage: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const limit = 200;
    const from = (ctx.param('from') ?? '').trim().replace(/ /g, '_');
    const fromKey = from ? (Title.newFromText(from, NS.CATEGORY)?.dbKey ?? from) : '';
    const results = yield* db.all<{ name: string; n: number }>(
      `SELECT name, sum(n) AS n FROM (
         SELECT cl_to AS name, count(*) AS n FROM categorylinks GROUP BY cl_to
         UNION ALL SELECT page_title, 0 FROM page WHERE page_namespace = ${NS.CATEGORY}
       ) WHERE name >= ? GROUP BY name ORDER BY name LIMIT ?`,
      fromKey,
      limit + 1,
    );
    const info = yield* categoryInfo(results.slice(0, limit).map((r) => r.name));
    const items = results.slice(0, limit).map((r) => {
      const t = Title.make(NS.CATEGORY, r.name);
      const exists = info.get(r.name)?.exists;
      const a = exists ? link(t, t.text) : `<a href="${escapeAttr(t.url({ action: 'edit', redlink: 1 }))}" class="new">${escapeHtml(t.text)}</a>`;
      return `${a} (${r.n} ${r.n === 1 ? 'member' : 'members'})`;
    });
    return {
      kind: 'list',
      heading: 'Categories',
      title: specialPage('Categories'),
      action: 'special',
      items,
      columns: true,
      intro: '<p>The following categories exist on the wiki, or have pages in them.</p>',
      empty: 'There are no categories yet.',
      form: {
        method: 'get',
        action: specialPage('Categories').url(),
        submit: 'Go',
        inline: true,
        fields: [{ type: 'text', name: 'from', label: 'Display categories starting at', value: from.replace(/_/g, ' ') }],
      },
      next: results.length > limit ? { href: specialPage('Categories').url({ from: results[limit].name }), label: 'Next page' } : null,
    };
  });

/** Special:UnusedCategories: category pages with no members. */
const unusedCategories: Handler = (ctx) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ page_title: string }>(`SELECT page_title FROM page WHERE page_namespace = ${NS.CATEGORY}
       AND NOT EXISTS (SELECT 1 FROM categorylinks WHERE cl_to = page_title)
       AND NOT EXISTS (SELECT 1 FROM page_props WHERE pp_page = page_id AND pp_propname = 'expectunusedcategory')
       ORDER BY page_title LIMIT 500`);
    return {
      kind: 'list',
      heading: 'Unused categories',
      title: specialPage('UnusedCategories'),
      action: 'special',
      columns: true,
      intro: '<p>The following category pages exist, although no other page or category uses them.</p>',
      items: results.map((r) => link(Title.make(NS.CATEGORY, r.page_title))),
      empty: 'There are no results for this report.',
    };
  });

export const SPECIAL_PAGES: SpecialPage[] = [
  { name: 'UserLogin', heading: 'Log in', group: 'Login / create account', handler: userLogin, public: true },
  { name: 'CreateAccount', heading: 'Create account', group: 'Login / create account', handler: createAccount, public: true },
  { name: 'UserLogout', heading: 'Log out', group: 'Login / create account', handler: userLogout, public: true, restricted: (c) => !c.user.isAnon },
  { name: 'PasswordReset', heading: 'Reset password', group: 'Login / create account', handler: passwordReset, public: true, restricted: () => emailEnabled() },
  {
    name: 'ConfirmEmail',
    heading: 'Confirm email address',
    group: 'Users and rights',
    handler: confirmEmail,
    public: true,
    restricted: (c) => emailEnabled() && !c.user.isAnon,
  },
  { name: 'ChangeEmail', heading: 'Change or remove email address', group: 'Users and rights', handler: changeEmail, restricted: (c) => !c.user.isAnon },
  { name: 'Preferences', heading: 'Preferences', group: 'Users and rights', handler: preferences, restricted: (c) => !c.user.isAnon },
  { name: 'ChangePassword', heading: 'Change password', group: 'Login / create account', handler: changePassword, restricted: (c) => !c.user.isAnon },
  { name: 'RecentChanges', heading: 'Recent changes', group: 'Recent changes and logs', handler: recentChanges },
  { name: 'Watchlist', heading: 'Watchlist', group: 'Recent changes and logs', handler: watchlist, restricted: (c) => !c.user.isAnon },
  { name: 'EditWatchlist', heading: 'Edit watchlist', group: 'Recent changes and logs', handler: editWatchlist, restricted: (c) => !c.user.isAnon },
  { name: 'AbuseLog', heading: 'Abuse log', group: 'Recent changes and logs', handler: abuseLog, restricted: (c) => can(c.user, 'abuselog') },
  { name: 'Log', heading: 'Logs', group: 'Recent changes and logs', handler: logPage },
  { name: 'AllPages', heading: 'All pages', group: 'Lists of pages', handler: allPages },
  { name: 'ProtectedPages', heading: 'Protected pages', group: 'Lists of pages', handler: protectedPages },
  { name: 'Categories', heading: 'Categories', group: 'Lists of pages', handler: categoriesPage },
  {
    name: 'Upload',
    heading: 'Upload file',
    group: 'Media reports and uploads',
    handler: uploadSpecial,
    restricted: (c) => !!fileStore() && can(c.user, 'upload'),
  },
  { name: 'ListFiles', heading: 'File list', group: 'Media reports and uploads', handler: listFilesSpecial },
  { name: 'FilePath', heading: 'File path', group: 'Media reports and uploads', handler: filePathSpecial },
  { name: 'UnusedCategories', heading: 'Unused categories', group: 'Maintenance reports', handler: unusedCategories },
  { name: 'WhatLinksHere', heading: 'What links here', group: 'Page tools', handler: whatLinksHere },
  { name: 'WantedPages', heading: 'Wanted pages', group: 'Maintenance reports', handler: wantedPage('pages', 'WantedPages', 'Wanted pages', 'link') },
  {
    name: 'WantedTemplates',
    heading: 'Wanted templates',
    group: 'Maintenance reports',
    handler: wantedPage('templates', 'WantedTemplates', 'Wanted templates', 'transclusion'),
  },
  {
    name: 'WantedCategories',
    heading: 'Wanted categories',
    group: 'Maintenance reports',
    handler: wantedPage('categories', 'WantedCategories', 'Wanted categories', 'member'),
  },
  {
    name: 'UncategorizedPages',
    heading: 'Uncategorized pages',
    group: 'Maintenance reports',
    handler: lonelyPage('uncategorized', 'UncategorizedPages', 'Uncategorized pages', 'The following pages are not in any category.'),
  },
  {
    name: 'DeadendPages',
    heading: 'Dead-end pages',
    group: 'Maintenance reports',
    handler: lonelyPage('deadend', 'DeadendPages', 'Dead-end pages', 'The following pages do not link to other pages in this wiki.'),
  },
  { name: 'MovePage', heading: 'Move page', group: 'Page tools', handler: movePageSpecial, restricted: (c) => can(c.user, 'move') },
  { name: 'Undelete', heading: 'Undelete pages', group: 'Page tools', handler: undeleteSpecial, restricted: (c) => can(c.user, 'undelete') },
  { name: 'RefreshLinks', heading: 'Refresh links', group: 'Wiki data and tools', handler: refreshLinks, restricted: (c) => can(c.user, 'refreshlinks') },
  { name: 'Random', heading: 'Random page', group: 'Lists of pages', handler: randomPage },
  { name: 'Search', heading: 'Search', group: 'Lists of pages', handler: search },
  { name: 'ListUsers', heading: 'User list', group: 'Users and rights', handler: listUsersPage },
  { name: 'Contributions', heading: 'User contributions', group: 'Users and rights', handler: contributions },
  { name: 'UserRights', heading: 'User group management', group: 'Users and rights', handler: userRights },
  { name: 'BlockList', heading: 'Blocked users', group: 'Users and rights', handler: blockList },
  { name: 'Block', heading: 'Block user', group: 'Users and rights', handler: blockPage, restricted: (c) => can(c.user, 'block') },
  { name: 'Unblock', heading: 'Unblock user', group: 'Users and rights', handler: unblockPage, restricted: (c) => can(c.user, 'block') },
  { name: 'Statistics', heading: 'Statistics', group: 'Wiki data and tools', handler: statistics },
  { name: 'Version', heading: 'Version', group: 'Wiki data and tools', handler: version },
  { name: 'SpecialPages', heading: 'Special pages', group: 'Wiki data and tools', handler: specialPagesList },
  { name: 'MyPage', heading: 'My user page', group: 'Redirecting special pages', handler: myPage('page') },
  { name: 'MyTalk', heading: 'My talk page', group: 'Redirecting special pages', handler: myPage('talk') },
  { name: 'MyContributions', heading: 'My contributions', group: 'Redirecting special pages', handler: myPage('contribs') },
];

const ALIASES: Record<string, string> = {
  login: 'UserLogin',
  logout: 'UserLogout',
  signup: 'CreateAccount',
  contribs: 'Contributions',
  ipblocklist: 'BlockList',
  listusers: 'ListUsers',
  randompage: 'Random',
  resetpass: 'PasswordReset',
  mypreferences: 'Preferences',
  movepage: 'MovePage',
  imagelist: 'ListFiles',
  listimages: 'ListFiles',
};

export function findSpecialPage(name: string): SpecialPage | undefined {
  const lower = name.toLowerCase();
  const target = ALIASES[lower]?.toLowerCase() ?? lower;
  return SPECIAL_PAGES.find((sp) => sp.name.toLowerCase() === target);
}

export function runSpecialPage(ctx: Ctx, title: Title): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const [name, ...rest] = title.dbKey.split('/');
    const sp = findSpecialPage(name);
    if (!sp) {
      return errorView(
        'No such special page',
        `You have requested an invalid special page. A list of valid special pages can be found at ${link(specialPage('SpecialPages'), 'Special pages')}.`,
        404,
        title,
      );
    }
    // Canonicalise the URL (Special:recentchanges → Special:RecentChanges).
    if (sp.name !== name && !ctx.isPost) {
      const canonical = specialPage(sp.name, rest.length ? rest.join('/') : undefined);
      const q = new URLSearchParams(ctx.url.searchParams);
      q.delete('title');
      const qs = q.toString();
      return ctx.redirect(canonical.url() + (qs ? '?' + qs : ''), 301);
    }
    const sub = rest.join('/').replace(/_/g, ' ');
    const result = yield* sp.handler(ctx, sub);
    if (!(result instanceof Response) && !result.heading) result.heading = sp.heading;
    return result;
  });
}

export function isPublicSpecial(title: Title): boolean {
  return !!findSpecialPage(title.dbKey.split('/')[0])?.public;
}
