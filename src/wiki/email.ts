/**
 * Account email: confirming addresses, password reset, changing the address, preferences and
 * email notifications (MediaWiki's Special:ConfirmEmail, PasswordReset, ChangeEmail,
 * Preferences and EmailNotification).
 *
 * Tokens are random, single use and expire; only their SHA-256 is stored. Password reset never
 * reveals whether an account or address exists.
 */
import { Effect, Option } from 'effect';
import { pingLimiter, RATE_LIMIT_MESSAGE } from './antispam';
import { createSession, destroyAllSessions, hashPassword, randomToken, sha256Hex, verifyPassword } from './auth';
import { config } from './config';
import type { Ctx } from './context';
import { getUserById, getUserByName, type UserRow } from './db';
import { formatComment, link, specialPage } from './format';
import { escapeHtml } from './html';
import { isSkin, SKIN_LABELS } from './skins';
import { trySend } from './services/Mailer';
import { emailEnabled } from './services/runtime';
import { formatDate, formatTime, nowIso } from './time';
import { normalizeUserName, NS, Title } from './title';
import { errorView, type FormField, type FormView, type View } from './views';
import { Database } from './services/Database';
import type { WikiEffect } from './services/layers';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface UserOptions {
  enotifusertalkpages: boolean;
  enotifwatchlistpages: boolean;
  /** Skin name; unset means the site default. */
  skin?: string;
}

const DEFAULT_OPTIONS: UserOptions = { enotifusertalkpages: true, enotifwatchlistpages: false };

export function userOptions(row: Pick<UserRow, 'user_options'>): UserOptions {
  try {
    return { ...DEFAULT_OPTIONS, ...JSON.parse(row.user_options || '{}') };
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
}

// ---- tokens ---------------------------------------------------------------------------------

type TokenType = 'confirm' | 'reset';

function createToken(userId: number, type: TokenType, ttlSeconds: number, email: string | null = null): WikiEffect<string> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const token = randomToken();
    const now = Date.now();
    yield* db.batch([
      // Drop expired tokens while we're here.
      db.prepare('DELETE FROM user_token WHERE ut_expiry < ?', new Date(now).toISOString()),
      db.prepare(
        'INSERT INTO user_token (ut_hash, ut_user, ut_type, ut_email, ut_created, ut_expiry) VALUES (?, ?, ?, ?, ?, ?)',
        yield* Effect.promise(() => sha256Hex(token)),
        userId,
        type,
        email,
        new Date(now).toISOString(),
        new Date(now + ttlSeconds * 1000).toISOString(),
      ),
    ]);
    return token;
  });
}

function findToken(token: string, type: TokenType) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return Option.none<{ ut_user: number; ut_email: string | null }>();
    return yield* db.first<{ ut_user: number; ut_email: string | null }>(
      'SELECT ut_user, ut_email FROM user_token WHERE ut_hash = ? AND ut_type = ? AND ut_expiry > ?',
      yield* Effect.promise(() => sha256Hex(token)),
      type,
      nowIso(),
    );
  });
}

function emailDisabled(name: string): View {
  return errorView('Email disabled', 'Email features are not enabled on this wiki. Ask an administrator for help.', 503, specialPage(name));
}

function page(name: string, heading: string, extra: Partial<FormView>): FormView {
  return { kind: 'form', heading, title: specialPage(name), action: 'special', errors: [], form: null, noindex: true, ...extra };
}

// ---- confirmation ---------------------------------------------------------------------------

/** Email a confirmation link for `email` (the user's current address). */
export function sendConfirmation(ctx: Ctx, user: { user_id: number; user_name: string }, email: string): WikiEffect<boolean> {
  return Effect.gen(function* () {
    if (!emailEnabled()) return false;
    const token = yield* createToken(user.user_id, 'confirm', config.emailConfirmationExpiry, email);
    const url = ctx.url.origin + specialPage('ConfirmEmail', token).url();
    const days = Math.round(config.emailConfirmationExpiry / 86400);
    return yield* trySend({
      to: email,
      subject: `${config.siteName} email address confirmation`,
      text:
        `Someone, probably you, from IP address ${ctx.user.ip}, has registered an account "${user.user_name}" with this email address on ${config.siteName}.\n\n` +
        `To confirm that this account really does belong to you and activate email features on ${config.siteName}, open this link in your browser:\n\n${url}\n\n` +
        `If you did not register the account, ignore this email. This confirmation code will expire in ${days} days.`,
    });
  });
}

/** Special:ConfirmEmail (send a code) and Special:ConfirmEmail/TOKEN (confirm). */
export const confirmEmail = (ctx: Ctx, sub: string): WikiEffect<View | Response> =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (!emailEnabled()) return emailDisabled('ConfirmEmail');
    if (sub) {
      const row = Option.getOrNull(yield* findToken(sub.replace(/ /g, '_'), 'confirm'));
      const user = row ? Option.getOrNull(yield* getUserById(row.ut_user)) : null;
      if (!row || !user || user.user_email !== row.ut_email) {
        return errorView(
          'Confirm email address',
          'Invalid or expired confirmation code. You can request a new one on ' + link(specialPage('ConfirmEmail'), 'Special:ConfirmEmail') + '.',
          400,
          specialPage('ConfirmEmail'),
        );
      }
      yield* db.batch([
        db.prepare('UPDATE user SET user_email_authenticated = ? WHERE user_id = ? AND user_email = ?', nowIso(), user.user_id, row.ut_email),
        db.prepare("DELETE FROM user_token WHERE ut_user = ? AND ut_type = 'confirm'", user.user_id),
      ]);
      return page('ConfirmEmail', 'Confirm email address', { success: "Your email address has been confirmed. You can now use the wiki's email features." });
    }
    if (ctx.user.isAnon) return ctx.redirect(specialPage('UserLogin').url({ returnto: 'Special:ConfirmEmail' }));
    const user = Option.getOrNull(yield* getUserById(ctx.user.id))!;
    if (!user.user_email) {
      return page('ConfirmEmail', 'Confirm email address', {
        intro: `<p>You have no email address. ${link(specialPage('ChangeEmail'), 'Set one')} first.</p>`,
      });
    }
    if (user.user_email_authenticated) {
      return page('ConfirmEmail', 'Confirm email address', {
        intro: `<p>Your email address was confirmed on ${escapeHtml(formatTime(user.user_email_authenticated))}.</p>`,
      });
    }
    const view = page('ConfirmEmail', 'Confirm email address', {
      intro: `<p>${config.siteName} needs you to confirm your email address (<b>${escapeHtml(user.user_email)}</b>) before using email features. Click the button below to send a confirmation link to it.</p>`,
      form: { method: 'post', action: specialPage('ConfirmEmail').url(), submit: 'Send a confirmation code', fields: [] },
    });
    if (ctx.isPost) {
      if (!ctx.tokenOk()) view.errors.push('Your session expired. Please try again.');
      else if (yield* pingLimiter(ctx, 'confirmemail')) view.errors.push(RATE_LIMIT_MESSAGE);
      else if (yield* sendConfirmation(ctx, user, user.user_email)) {
        view.success = 'A confirmation code has been sent to your email address. Follow the link in the email to confirm it.';
        view.form = null;
      } else view.errors.push('The confirmation email could not be sent. Please try again later.');
    }
    return view;
  });

// ---- password reset -------------------------------------------------------------------------

function sendReset(ctx: Ctx, user: UserRow): WikiEffect<void> {
  return Effect.gen(function* () {
    const db = yield* Database;
    // At most one reset email per account every 5 minutes.
    const recent = Option.getOrNull(
      yield* db.first(
        "SELECT 1 AS x FROM user_token WHERE ut_user = ? AND ut_type = 'reset' AND ut_created > ?",
        user.user_id,
        new Date(Date.now() - 300_000).toISOString(),
      ),
    );
    if (recent || !user.user_email) return;
    const token = yield* createToken(user.user_id, 'reset', config.passwordResetExpiry);
    const url = ctx.url.origin + specialPage('PasswordReset', token).url();
    const minutes = Math.round(config.passwordResetExpiry / 60);
    yield* trySend({
      to: user.user_email,
      subject: `${config.siteName} password reset`,
      text:
        `Someone (probably you, from IP address ${ctx.user.ip}) requested a reset of your password for ${config.siteName}.\n\n` +
        `To choose a new password for the account "${user.user_name}", open this link within ${minutes} minutes:\n\n${url}\n\n` +
        `If you did not ask for this, or you remember your password and no longer want to change it, ignore this email and keep using your current password.`,
    });
  });
}

/** Special:PasswordReset (ask for a link) and Special:PasswordReset/TOKEN (choose a new password). */
export const passwordReset = (ctx: Ctx, sub: string): WikiEffect<View | Response> =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (!emailEnabled()) return emailDisabled('PasswordReset');
    if (sub) return yield* choosePassword(ctx, sub.replace(/ /g, '_'));
    const view = page('PasswordReset', 'Reset password', {
      intro: '<p>Forgotten your password? Enter your username or the email address you confirmed, and we will email you a link to choose a new password.</p>',
      form: {
        method: 'post',
        action: specialPage('PasswordReset').url(),
        submit: 'Reset password',
        fields: [
          { type: 'text', name: 'wpUsername', label: 'Username', autocomplete: 'username' },
          { type: 'email', name: 'wpEmail', label: 'Email address', autocomplete: 'email' },
        ],
      },
    });
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Your session expired. Please try again.');
      return view;
    }
    const nameParam = (ctx.param('wpUsername') ?? '').trim();
    const emailParam = (ctx.param('wpEmail') ?? '').trim();
    if (!nameParam && !emailParam) {
      view.errors.push('Enter a username or an email address.');
      return view;
    }
    if (yield* pingLimiter(ctx, 'mailpassword')) {
      view.errors.push(RATE_LIMIT_MESSAGE);
      view.status = 429;
      return view;
    }
    // Only confirmed addresses get reset links, so a mistyped address can't take over an account.
    const users: UserRow[] = [];
    if (nameParam) {
      const name = normalizeUserName(nameParam);
      const u = name ? Option.getOrNull(yield* getUserByName(name)) : null;
      if (u && u.user_email && u.user_email_authenticated) users.push(u);
    } else if (EMAIL_RE.test(emailParam)) {
      const results = yield* db.all<UserRow>(
        'SELECT * FROM user WHERE user_email = ? COLLATE NOCASE AND user_email_authenticated IS NOT NULL LIMIT 5',
        emailParam,
      );
      users.push(...results);
    }
    for (const u of users) yield* sendReset(ctx, u);
    // The same answer whether or not anything was sent.
    view.success = 'If there is a confirmed email address for this account, an email with a password reset link has been sent to it.';
    view.form = null;
    return view;
  });

function choosePassword(ctx: Ctx, token: string): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const self = specialPage('PasswordReset', token);
    const row = Option.getOrNull(yield* findToken(token, 'reset'));
    const user = row ? Option.getOrNull(yield* getUserById(row.ut_user)) : null;
    if (!row || !user) {
      return errorView(
        'Reset password',
        `This password reset link is invalid or has expired. ${link(specialPage('PasswordReset'), 'Request a new one')}.`,
        400,
        specialPage('PasswordReset'),
      );
    }
    const view = page('PasswordReset', 'Reset password', {
      title: self,
      intro: `<p>Choose a new password for <b>${escapeHtml(user.user_name)}</b>. You will be logged out everywhere else.</p>`,
      form: {
        method: 'post',
        action: self.url(),
        submit: 'Change password',
        fields: [
          {
            type: 'password',
            name: 'password',
            label: 'New password',
            required: true,
            autocomplete: 'new-password',
            help: `At least ${config.minPasswordLength} characters.`,
          },
          { type: 'password', name: 'retype', label: 'Confirm new password', required: true, autocomplete: 'new-password' },
        ],
      },
    });
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Your session expired. Please try again.');
      return view;
    }
    const password = ctx.param('password') ?? '';
    if (password.length < config.minPasswordLength) view.errors.push(`Passwords must be at least ${config.minPasswordLength} characters.`);
    if (password !== (ctx.param('retype') ?? '')) view.errors.push('The passwords you entered do not match.');
    if (password.toLowerCase() === user.user_name.toLowerCase()) view.errors.push('Your password must be different from your username.');
    if (view.errors.length) return view;
    const hash = yield* Effect.promise(() => hashPassword(password));
    // Single use: the token goes with the password change, in one batch.
    const [, update] = yield* db.batch([
      db.prepare("DELETE FROM user_token WHERE ut_user = ? AND ut_type = 'reset'", user.user_id),
      db.prepare('UPDATE user SET user_password = ?, user_touched = ? WHERE user_id = ?', hash, nowIso(), user.user_id),
    ]);
    if (!update.meta.changes) return errorView('Reset password', 'The password could not be changed.', 500, self);
    yield* destroyAllSessions(user.user_id);
    yield* createSession(ctx.astro.cookies, user.user_id, ctx.secure);
    return page('PasswordReset', 'Reset password', {
      success: `Your password has been changed and you are now logged in as ${user.user_name}. Other sessions have been logged out.`,
      intro: `<p>${link(Title.newFromText(config.mainPage)!, 'Return to ' + config.mainPage)}.</p>`,
    });
  });
}

// ---- change email ---------------------------------------------------------------------------

export const changeEmail = (ctx: Ctx): WikiEffect<View | Response> =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (ctx.user.isAnon) return ctx.redirect(specialPage('UserLogin').url({ returnto: 'Special:ChangeEmail' }));
    const user = Option.getOrNull(yield* getUserById(ctx.user.id))!;
    const view = page('ChangeEmail', 'Change or remove email address', {
      intro:
        `<p>Current email address: <b>${user.user_email ? escapeHtml(user.user_email) : '(none)'}</b>` +
        (user.user_email ? (user.user_email_authenticated ? ' (confirmed)' : ` (not confirmed; ${link(specialPage('ConfirmEmail'), 'confirm it')})`) : '') +
        '</p><p>Leave the new address empty to remove it. Without a confirmed address you cannot reset a forgotten password.</p>',
      form: {
        method: 'post',
        action: specialPage('ChangeEmail').url(),
        submit: 'Change email',
        fields: [
          { type: 'password', name: 'wpPassword', label: 'Password', required: true, autocomplete: 'current-password' },
          { type: 'email', name: 'wpNewEmail', label: 'New email address', value: ctx.param('wpNewEmail') ?? '', autocomplete: 'email' },
        ],
      },
    });
    if (!ctx.isPost) return view;
    if (!ctx.tokenOk()) {
      view.errors.push('Your session expired. Please try again.');
      return view;
    }
    const email = (ctx.param('wpNewEmail') ?? '').trim();
    if (email && !EMAIL_RE.test(email)) view.errors.push('The email address is not valid.');
    else if (!(yield* Effect.promise(() => verifyPassword(ctx.param('wpPassword') ?? '', user.user_password))))
      view.errors.push('The password you entered is incorrect.');
    else if (yield* pingLimiter(ctx, 'changeemail')) view.errors.push(RATE_LIMIT_MESSAGE);
    if (view.errors.length) return view;

    yield* db.batch([
      db.prepare('UPDATE user SET user_email = ?, user_email_authenticated = NULL, user_touched = ? WHERE user_id = ?', email || null, nowIso(), user.user_id),
      db.prepare("DELETE FROM user_token WHERE ut_user = ? AND ut_type = 'confirm'", user.user_id),
    ]);
    // Tell the old (confirmed) address, so a hijacked account doesn't go unnoticed.
    if (user.user_email && user.user_email_authenticated && user.user_email !== email) {
      yield* trySend({
        to: user.user_email,
        subject: `${config.siteName} email address changed`,
        text: `Someone (probably you, from IP address ${ctx.user.ip}) changed the email address of the account "${user.user_name}" on ${config.siteName} ${email ? 'to another address' : 'by removing it'}.\n\nIf this wasn't you, contact an administrator immediately.`,
      });
    }
    const sent = email ? yield* sendConfirmation(ctx, user, email) : false;
    view.form = null;
    view.intro = undefined;
    view.success = email
      ? `Your email address has been changed to ${email}.${sent ? ' A confirmation link has been sent to it.' : ''}`
      : 'Your email address has been removed.';
    return view;
  });

// ---- preferences ----------------------------------------------------------------------------

export const preferences = (ctx: Ctx): WikiEffect<View | Response> =>
  Effect.gen(function* () {
    const db = yield* Database;
    if (ctx.user.isAnon) return ctx.redirect(specialPage('UserLogin').url({ returnto: 'Special:Preferences' }));
    const user = Option.getOrNull(yield* getUserById(ctx.user.id))!;
    let options = userOptions(user);
    let success: string | undefined;
    const errors: string[] = [];
    if (ctx.isPost) {
      if (!ctx.tokenOk()) errors.push('Your session expired. Please try again.');
      else {
        const skin = ctx.param('skin');
        options = {
          ...options,
          // Without email the checkboxes aren't shown, so keep what was stored.
          ...(emailEnabled() ? { enotifusertalkpages: ctx.param('enotifusertalkpages') === '1', enotifwatchlistpages: ctx.param('enotifwatchlistpages') === '1' } : {}),
          skin: isSkin(skin) ? skin : undefined,
        };
        yield* db.run('UPDATE user SET user_options = ?, user_touched = ? WHERE user_id = ?', JSON.stringify(options), nowIso(), user.user_id);
        // Show this response in the newly chosen skin.
        ctx.user.skin = options.skin;
        success = 'Your preferences have been saved.';
      }
    }
    const email = user.user_email
      ? `${escapeHtml(user.user_email)} ${user.user_email_authenticated ? `(confirmed on ${escapeHtml(formatDate(user.user_email_authenticated))})` : `(not confirmed; ${link(specialPage('ConfirmEmail'), 'confirm')})`}`
      : '(none)';
    const info =
      `<table class="wikitable mw-prefs"><tr><th>Username</th><td>${escapeHtml(user.user_name)}</td></tr>` +
      `<tr><th>Member of groups</th><td>${escapeHtml(ctx.user.groups.join(', ') || '(none)')}</td></tr>` +
      `<tr><th>Number of edits</th><td>${user.user_editcount}</td></tr>` +
      `<tr><th>Registration time</th><td>${escapeHtml(formatTime(user.user_registration))}</td></tr>` +
      `<tr><th>Password</th><td>${link(specialPage('ChangePassword'), 'Change password')}</td></tr>` +
      `<tr><th>Email address</th><td>${email} ${link(specialPage('ChangeEmail'), user.user_email ? 'Change or remove email address' : 'Set an email address')}</td></tr></table>`;
    const skinOptions: [string, string][] = [['', `Site default (${SKIN_LABELS[config.defaultSkin]})`], ...config.skins.map((s): [string, string] => [s, SKIN_LABELS[s]])];
    const fields: FormField[] = [
      { type: 'select', name: 'skin', label: 'Skin', options: skinOptions, value: isSkin(options.skin) ? options.skin : '' },
      ...(emailEnabled()
        ? ([
            { type: 'checkbox', name: 'enotifusertalkpages', label: 'Email me when my user talk page is changed', checked: options.enotifusertalkpages },
            { type: 'checkbox', name: 'enotifwatchlistpages', label: 'Email me when a page on my watchlist is changed', checked: options.enotifwatchlistpages },
          ] satisfies FormField[])
        : [{ type: 'html', name: 'noemail', html: '<p>Email notifications are not enabled on this wiki.</p>' } satisfies FormField]),
    ];
    return page('Preferences', 'Preferences', {
      errors,
      success,
      intro: info + (user.user_email && !user.user_email_authenticated && emailEnabled() ? '<p>Notifications are only sent to a confirmed address.</p>' : ''),
      form: { method: 'post', action: specialPage('Preferences').url(), submit: 'Save', legend: emailEnabled() ? 'Appearance and email' : 'Appearance', fields },
    });
  });

// ---- notifications --------------------------------------------------------------------------

/**
 * Email the owner of a changed user talk page and watchers who asked for it (MediaWiki's
 * EmailNotification). Watchers get one email until they visit the page again, so this must run
 * before the watchlist notification timestamps are set.
 */
export function sendEditNotifications(ctx: Ctx, title: Title, revId: number): WikiEffect<void> {
  return Effect.gen(function* () {
    const db = yield* Database;
    if (!emailEnabled()) return;
    const recipients = new Map<number, { user: UserRow; reason: 'talk' | 'watch' }>();
    if (title.ns === NS.USER_TALK && !title.text.includes('/')) {
      const owner = Option.getOrNull(yield* getUserByName(title.text));
      if (owner && owner.user_id !== ctx.user.id && owner.user_email_authenticated && userOptions(owner).enotifusertalkpages) {
        recipients.set(owner.user_id, { user: owner, reason: 'talk' });
      }
    }
    const results = yield* db.all<UserRow>(
      `SELECT user.* FROM watchlist JOIN user ON user_id = wl_user
       WHERE wl_namespace = ? AND wl_title = ? AND wl_user != ? AND wl_notificationtimestamp IS NULL
         AND user_email IS NOT NULL AND user_email_authenticated IS NOT NULL LIMIT 50`,
      title.ns,
      title.dbKey,
      ctx.user.id,
    );
    for (const u of results) if (!recipients.has(u.user_id) && userOptions(u).enotifwatchlistpages) recipients.set(u.user_id, { user: u, reason: 'watch' });
    if (!recipients.size) return;

    const rev = Option.getOrNull(
      yield* db.first<{ rev_comment: string; rev_parent_id: number; rev_timestamp: string }>(
        'SELECT rev_comment, rev_parent_id, rev_timestamp FROM revision WHERE rev_id = ?',
        revId,
      ),
    );
    const origin = ctx.url.origin;
    const editor = ctx.user.name;
    const changed = rev?.rev_parent_id ? 'changed' : 'created';
    for (const { user, reason } of recipients.values()) {
      const diff = rev?.rev_parent_id ? `\n\nTo see this change: ${origin}${title.url({ diff: revId, oldid: rev.rev_parent_id })}` : '';
      yield* trySend({
        to: user.user_email!,
        subject: `${config.siteName} page ${title.prefixedText} has been ${changed} by ${editor}`,
        text:
          `Dear ${user.user_name},\n\n` +
          `The ${config.siteName} page ${title.prefixedText} has been ${changed} on ${formatTime(rev?.rev_timestamp ?? nowIso())} by ${editor}, ` +
          `see ${origin}${title.url()} for the current revision.${diff}\n\n` +
          `Editor's summary: ${rev?.rev_comment ? stripLinks(rev.rev_comment) : '(none)'}\n\n` +
          (reason === 'watch' ? 'There will be no other notifications for further changes unless you visit this page while logged in.\n\n' : '') +
          `To change your email notification settings, visit ${origin}${specialPage('Preferences').url()}`,
      });
    }
  });
}

/** Edit summaries as plain text: "[[A|b]]" → "b", "/* S *\/" → "→S:". */
function stripLinks(comment: string): string {
  return formatComment(comment)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}
