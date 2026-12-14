/**
 * Everything around the content that every skin shows in its own way: the document title, page
 * tabs, sidebar and tool links, personal links and the footer line. MediaWiki builds the same
 * data in SkinTemplate (content_navigation, sidebar, personal_urls) for skins to lay out.
 */
import { config } from '../wiki/config';
import type { Ctx } from '../wiki/context';
import { fileStore } from '../wiki/files';
import { specialPage, userPage, userTalkPage } from '../wiki/format';
import { NS, Title } from '../wiki/title';
import { can } from '../wiki/user';
import type { View } from '../wiki/views';

export interface Link {
  id?: string;
  label: string;
  href: string;
  selected?: boolean;
  /** The target page doesn't exist (a red link). */
  isNew?: boolean;
  /** Shown in a tooltip. */
  tooltip?: string;
}

export interface Chrome {
  siteName: string;
  /** Logo and favicon URL. */
  logo: string;
  docTitle: string;
  mainPageHref: string;
  searchHref: string;
  /** "Editing " / "View source for " … before the heading, and " (section)" after it. */
  headingPrefix: string;
  headingSuffix: string;
  isSpecial: boolean;
  /** Page and Discussion (namespace tabs). */
  namespaceTabs: Link[];
  /** Read, Edit, View history, Delete, Move, Protect. */
  viewTabs: Link[];
  /** The watch star; null when there's none. Its href is the POST target. */
  watch: { watched: boolean; href: string } | null;
  /** config.sidebar, plus Upload file for users who may upload. */
  navigation: Link[];
  /** Links about the page shown (What links here, Page logs, …). */
  pageTools: Link[];
  /** Links about the user whose page is shown. */
  userTools: Link[];
  /** Log in / Create account, or the logged-in user's links (logout is separate: it's a POST). */
  personal: Link[];
  logout: { href: string; token: string } | null;
  /** Ancestors of a subpage, root first ("Guide" for "Guide/Install"). */
  breadcrumbs: Link[];
  /** The heading without the parts the breadcrumbs show ("Install" for "Guide/Install"). */
  shortHeading: string;
  /** Latest-revision timestamp of an article, for "last edited". */
  lastEdited: string | null;
  footerLinks: Link[];
}

export function buildChrome(view: View, ctx: Ctx, watched: boolean | null): Chrome {
  const user = ctx.user;
  const title = view.title;

  let docTitle = `${view.headingPrefix ?? ''}${view.heading}`;
  if (view.kind === 'edit') {
    docTitle = view.errors.length ? `View source for ${view.heading}` : `${view.isNew ? 'Creating' : 'Editing'} ${view.heading}`;
  }

  const namespaceTabs: Link[] = [];
  const viewTabs: Link[] = [];
  if (title && !title.isSpecial) {
    const subject = title.subjectPage();
    const talk = title.talkPage();
    const subjectLabel: Record<number, string> = {
      [NS.USER]: 'User page', [NS.PROJECT]: 'Project page', [NS.FILE]: 'File', [NS.MEDIAWIKI]: 'Message',
      [NS.TEMPLATE]: 'Template', [NS.HELP]: 'Help page', [NS.CATEGORY]: 'Category',
    };
    const subjectExists = title.isTalk ? true : view.pageExists ?? true;
    const talkExists = view.talkExists ?? false;
    namespaceTabs.push({
      id: 'ca-nstab',
      label: subjectLabel[subject.ns] ?? 'Page',
      href: subjectExists || !title.isTalk ? subject.url() : subject.url({ action: 'edit', redlink: 1 }),
      selected: !title.isTalk,
      isNew: !title.isTalk ? view.pageExists === false : false,
    });
    namespaceTabs.push({
      id: 'ca-talk',
      label: 'Discussion',
      href: talkExists || title.isTalk ? talk.url() : talk.url({ action: 'edit', redlink: 1 }),
      selected: title.isTalk,
      isNew: title.isTalk ? view.pageExists === false : !talkExists,
    });
    const exists = view.pageExists !== false;
    viewTabs.push({ id: 'ca-view', label: 'Read', href: title.url(), selected: view.action === 'view' });
    const editLabel = !exists ? 'Create' : view.kind === 'edit' && view.errors.length ? 'View source' : 'Edit';
    viewTabs.push({ id: 'ca-edit', label: editLabel, href: title.url({ action: 'edit' }), selected: view.action === 'edit' && !(view.kind === 'edit' && view.section === 'new') });
    if (title.isTalk && exists) {
      viewTabs.push({ id: 'ca-addsection', label: 'Add topic', href: title.url({ action: 'edit', section: 'new' }), selected: view.kind === 'edit' && view.section === 'new' });
    }
    if (exists) viewTabs.push({ id: 'ca-history', label: 'View history', href: title.url({ action: 'history' }), selected: view.action === 'history' });
    if (exists && can(user, 'delete')) viewTabs.push({ id: 'ca-delete', label: 'Delete', href: title.url({ action: 'delete' }), selected: view.action === 'delete' });
    if (exists && can(user, 'move')) viewTabs.push({ id: 'ca-move', label: 'Move', href: specialPage('MovePage', title.prefixedText).url() });
    if (can(user, 'protect')) {
      viewTabs.push({ id: 'ca-protect', label: view.kind === 'article' && view.protectedLevel ? 'Change protection' : 'Protect', href: title.url({ action: 'protect' }), selected: view.action === 'protect' });
    }
  } else if (title?.isSpecial) {
    namespaceTabs.push({ label: 'Special page', href: title.url(), selected: true });
  }

  const returnto = title && !(title.isSpecial && /^(UserLogin|UserLogout|CreateAccount)/i.test(title.dbKey)) ? title.prefixedDbKey : undefined;
  const q = returnto ? { returnto } : undefined;
  const personal: Link[] = user.isAnon
    ? [
        { id: 'pt-createaccount', label: 'Create account', href: specialPage('CreateAccount').url(q) },
        { id: 'pt-login', label: 'Log in', href: specialPage('UserLogin').url(q) },
      ]
    : [
        { id: 'pt-userpage', label: user.name, href: userPage(user.name).url() },
        { id: 'pt-mytalk', label: 'Talk', href: userTalkPage(user.name).url() },
        { id: 'pt-watchlist', label: 'Watchlist', href: specialPage('Watchlist').url() },
        { id: 'pt-mycontris', label: 'Contributions', href: specialPage('Contributions', user.name).url() },
        { id: 'pt-preferences', label: 'Preferences', href: specialPage('Preferences').url() },
      ];

  const navigation: Link[] = config.sidebar.map(([label, target]) => {
    const t = /^https?:/.test(target) ? null : Title.newFromText(target);
    return { label, href: t ? t.url() : target };
  });
  if (fileStore() && can(user, 'upload')) navigation.push({ label: 'Upload file', href: specialPage('Upload').url() });

  const pageTools: Link[] = [];
  const userTools: Link[] = [];
  if (title && !title.isSpecial) {
    pageTools.push({ id: 't-whatlinkshere', label: 'What links here', href: specialPage('WhatLinksHere', title.prefixedText).url() });
    pageTools.push({ id: 't-log', label: 'Page logs', href: specialPage('Log').url({ page: title.prefixedText }) });
    if (view.pageExists !== false) pageTools.push({ id: 't-raw', label: 'Raw wikitext', href: title.url({ action: 'raw' }) });
    if (view.kind === 'article') pageTools.push({ id: 't-permalink', label: 'Permanent link', href: title.url({ oldid: view.revision.id }) });
    if (title.ns === NS.USER || title.ns === NS.USER_TALK) {
      const name = title.text.split('/')[0];
      userTools.push({ label: 'User contributions', href: specialPage('Contributions', name).url() });
      userTools.push({ label: 'User logs', href: specialPage('Log').url({ user: name }) });
      userTools.push({ label: 'User groups', href: specialPage('UserRights', name).url() });
      if (can(user, 'block')) userTools.push({ label: 'Block user', href: specialPage('Block', name).url() });
    }
  }

  const breadcrumbs: Link[] = [];
  if (title && !title.isSpecial) {
    const parts = title.text.split('/');
    for (let i = 1; i < parts.length; i++) {
      const text = parts.slice(0, i).join('/');
      breadcrumbs.push({ label: parts[i - 1], href: Title.make(title.ns, text.replace(/ /g, '_')).url() });
    }
  }

  let headingPrefix = view.headingPrefix ?? '';
  if (view.kind === 'edit') headingPrefix = view.errors.length ? 'View source for ' : view.headingPrefix ?? (view.isNew ? 'Creating ' : 'Editing ');
  const headingSuffix = view.kind === 'edit' && !view.errors.length && view.section ? (view.section === 'new' ? ' (new section)' : ' (section)') : '';

  return {
    siteName: config.siteName,
    logo: config.logo ?? `${config.scriptPath}/logo.svg`,
    docTitle: `${docTitle} - ${config.siteName}`,
    mainPageHref: Title.newFromText(config.mainPage)!.url(),
    searchHref: specialPage('Search').url(),
    headingPrefix,
    headingSuffix,
    isSpecial: !!title?.isSpecial,
    namespaceTabs,
    viewTabs,
    watch: watched !== null && title ? { watched, href: title.url({ action: watched ? 'unwatch' : 'watch' }) } : null,
    navigation,
    pageTools,
    userTools,
    personal,
    logout: user.isAnon ? null : { href: specialPage('UserLogout').url(q), token: ctx.csrfToken },
    breadcrumbs,
    shortHeading: breadcrumbs.length && title && view.heading === title.prefixedText ? title.text.slice(title.text.lastIndexOf('/') + 1) : view.heading,
    lastEdited: view.kind === 'article' && view.revision.isLatest ? view.revision.timestamp : null,
    footerLinks: [
      { label: 'About this software', href: specialPage('Version').url() },
      { label: 'Special pages', href: specialPage('SpecialPages').url() },
    ],
  };
}
