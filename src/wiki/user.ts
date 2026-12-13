/**
 * The current user and what they are allowed to do (MediaWiki's User + PermissionManager).
 */
import { Effect, Option } from 'effect';
import { config, type Right } from './config';
import { getActiveBlock, getEditRestriction, getUserGroups, type BlockRow, type PageRow, type UserRow } from './db';
import { NS, type Title } from './title';
import { formatTime } from './time';
import type { WikiEffect } from './services/layers';

export interface WikiUser {
  /** 0 for anonymous visitors. */
  id: number;
  /** User name, or the IP address for anonymous visitors. */
  name: string;
  isAnon: boolean;
  /** Explicit groups (sysop, bureaucrat, ...). */
  groups: string[];
  /** Explicit + implicit groups ('*', 'user', 'autoconfirmed'). */
  effectiveGroups: string[];
  rights: Set<Right>;
  editCount: number;
  registration: string | null;
  ip: string;
  /** The skin chosen in Special:Preferences, if any. */
  skin?: string;
}

export function rightsFor(groups: string[]): Set<Right> {
  const rights = new Set<Right>();
  for (const g of groups) {
    for (const [right, on] of Object.entries(config.groupPermissions[g] ?? {})) {
      if (on) rights.add(right as Right);
    }
  }
  return rights;
}

export function anonymousUser(ip: string): WikiUser {
  const effectiveGroups = ['*'];
  return { id: 0, name: ip, isAnon: true, groups: [], effectiveGroups, rights: rightsFor(effectiveGroups), editCount: 0, registration: null, ip };
}

export function loadUser(row: UserRow, ip: string) {
  return Effect.gen(function* () {
    const groups = yield* getUserGroups(row.user_id);
    const implicit = ['*', 'user'];
    const age = (Date.now() - new Date(row.user_registration).getTime()) / 1000;
    if (age >= config.autoConfirmAge && row.user_editcount >= config.autoConfirmCount) implicit.push('autoconfirmed');
    const effectiveGroups = [...implicit, ...groups];
    return {
      id: row.user_id,
      name: row.user_name,
      isAnon: false,
      groups,
      effectiveGroups,
      rights: rightsFor(effectiveGroups),
      editCount: row.user_editcount,
      registration: row.user_registration,
      ip,
      skin: skinPreference(row.user_options),
    };
  });
}

/** The skin stored in user_options (JSON; see UserOptions in email.ts). */
function skinPreference(options: string): string | undefined {
  try {
    const skin = JSON.parse(options || '{}').skin;
    return typeof skin === 'string' ? skin : undefined;
  } catch {
    return undefined;
  }
}

export function can(user: WikiUser, right: Right): boolean {
  return user.rights.has(right);
}

/** Right needed to edit a page protected at `level`. */
export function rightForLevel(level: string): Right | null {
  if (level === 'autoconfirmed') return 'editsemiprotected';
  if (level === 'sysop') return 'editprotected';
  return null;
}

export const PROTECTION_LEVELS: [string, string][] = [
  ['', 'Allow all users'],
  ['autoconfirmed', 'Allow only autoconfirmed users'],
  ['sysop', 'Allow only administrators'],
];

export interface PermissionError {
  code: string;
  message: string;
}

export function describeBlock(block: BlockRow): string {
  const expiry = block.bl_expiry ? formatTime(block.bl_expiry) : 'infinite';
  return `You have been blocked from editing by ${block.by_name}. The reason given is: ${block.bl_reason || '(no reason given)'}. Start of block: ${formatTime(block.bl_timestamp)}. Expiry of block: ${expiry}.`;
}

/** Everything that stops `user` from editing `title` (empty = allowed). */
export function editPermissionErrors(user: WikiUser, title: Title, page: PageRow | null): WikiEffect<PermissionError[]> {
  return Effect.gen(function* () {
    const errors: PermissionError[] = [];
    if (!title.canExist) {
      errors.push({ code: 'cantcreate', message: 'This page cannot be created or edited.' });
      return errors;
    }
    if (!can(user, 'edit')) {
      errors.push({
        code: 'badaccess',
        message: user.isAnon ? 'You must log in to edit pages.' : 'You do not have permission to edit pages.',
      });
    }
    if (!page) {
      const need: Right = title.isTalk ? 'createtalk' : 'createpage';
      if (can(user, 'edit') && !can(user, need)) {
        errors.push({ code: 'nocreate', message: user.isAnon ? 'You must log in to create pages.' : 'You do not have permission to create pages.' });
      }
    }
    if (title.ns === NS.MEDIAWIKI && !can(user, 'editinterface')) {
      errors.push({ code: 'editinterface', message: 'This page provides interface text for the software and is protected. Only administrators can edit it.' });
    }
    if (title.ns === NS.USER && title.text.includes('/') && /\.(css|js|json)$/.test(title.text)) {
      const own = title.text.split('/')[0] === user.name;
      if (!own && !can(user, 'editinterface')) {
        errors.push({ code: 'customcssjs', message: "You cannot edit another user's CSS or JavaScript pages." });
      }
    }
    const restriction = Option.getOrNull(yield* getEditRestriction(title, page));
    if (restriction) {
      const right = rightForLevel(restriction.level);
      if (right && !can(user, right)) {
        errors.push({
          code: page ? 'protectedpage' : 'titleprotected',
          message:
            restriction.level === 'sysop'
              ? page
                ? 'This page has been protected to prevent editing or other actions. Only administrators can edit it.'
                : 'This title has been protected from creation. Only administrators can create it.'
              : 'This page has been protected so that only autoconfirmed users can edit it.',
        });
      }
    }
    const block = yield* getActiveBlock(user.isAnon ? null : user.id, user.ip);
    if (Option.isSome(block)) {
      // Blocked users can still edit their own talk page, like MediaWiki's default.
      const ownTalk = title.ns === NS.USER_TALK && title.text === user.name;
      if (!ownTalk) errors.push({ code: 'blocked', message: describeBlock(block.value) });
    }
    return errors;
  });
}
