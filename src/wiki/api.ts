/**
 * A subset of MediaWiki's Action API (/w/api.php), enough for bots and tools such as Pywikibot
 * and mwclient: query (siteinfo, tokens, userinfo, info, revisions, allpages, recentchanges,
 * search, usercontribs), parse, edit, login, clientlogin and logout.
 *
 * Output is JSON in either format version: formatversion=1 (MediaWiki's default: "*" keys, empty
 * strings for true, pages keyed by ID) or formatversion=2. Errors look like MediaWiki's:
 * {"error": {"code": …, "info": …}} with HTTP 200 and a MediaWiki-API-Error header.
 * The API reuses the wiki's own code paths (performEdit, tryLogin, render, …), so permissions,
 * rate limits and spam checks apply the same way.
 */
import { Effect, Option } from 'effect';
import type { APIContext, AstroGlobal } from 'astro';
import { performEdit, pst, render } from './actions';
import { checkCsrf, destroySession } from './auth';
import { runWiki } from './services/runtime';
import { Database, type DatabaseShape } from './services/Database';
import { config } from './config';
import { makeContext, type Ctx } from './context';
import { getActorByName, getActiveBlock, getPage, getPageById, getRevision, pagesExist, type PageRow } from './db';
import { buildMatch, searchText } from './search';
import { getSection } from './sections';
import { externalLinks } from './spam';
import { tryLogin } from './specials';
import { NAMESPACE_NAMES, normalizeUserName, NS, Title } from './title';
import { anonymousUser, can, editPermissionErrors } from './user';
import { isWatched } from './watchlist';
import { getRedirectTarget } from './parser';

/** The MediaWiki version whose API this imitates; tools read it from siteinfo's "generator". */
const API_COMPAT = 'MediaWiki 1.43.0-kakiawiki';

class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly info: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(info);
  }
}

type Json = Record<string, unknown>;

interface Api {
  ctx: Ctx;
  /** The Database service (the API is Promise-based: its queries run through runWiki). */
  db: DatabaseShape;
  v2: boolean;
  /** Request parameter (query string or POST body). */
  p(name: string): string | null;
  /** True for a boolean parameter that is present (MediaWiki: any value, even empty). */
  has(name: string): boolean;
  /** A multi-value parameter: "a|b|c", or "\x1fa\x1fb" when values contain "|". */
  multi(name: string): string[];
  /** true → true (v2) or "" (v1). */
  t(): true | '';
  int(name: string, def: number, max: number): number;
}

/** MediaWiki's timestamp format: no milliseconds. */
const ts = (iso: string) => iso.replace(/\.\d{3}Z$/, 'Z');

function tokenValue(ctx: Ctx): string {
  // MediaWiki tokens end in "+\"; clients sometimes check for it.
  return `${ctx.csrfToken}+\\`;
}

function checkToken(api: Api, name = 'token'): void {
  const token = api.p(name);
  if (token === null || token === '') throw new ApiError('missingparam', `The "${name}" parameter must be set.`);
  if (!checkCsrf(api.ctx.astro.cookies, token.replace(/\+\\$/, ''))) throw new ApiError('badtoken', 'Invalid CSRF token.');
}

function mustPost(api: Api, module: string): void {
  if (!api.ctx.isPost) throw new ApiError('mustbeposted', `The "${module}" module requires a POST request.`);
}

function required(api: Api, name: string): string {
  const v = api.p(name);
  if (v === null || v === '') throw new ApiError('missingparam', `The "${name}" parameter must be set.`);
  return v;
}

// ---- action=query -------------------------------------------------------------------------

interface QueryPage {
  title: Title;
  page: PageRow | null;
  /** revids= input: the revisions asked for on this page. */
  revids?: number[];
}

async function resolveTitles(api: Api, out: Json): Promise<{ pages: QueryPage[]; invalid: Json[] }> {
  const pages: QueryPage[] = [];
  const invalid: Json[] = [];
  const normalized: Json[] = [];
  const redirects: Json[] = [];
  for (const raw of api.multi('titles')) {
    const t = Title.newFromText(raw);
    if (!t || t.isExternal) {
      invalid.push({ title: raw, invalidreason: `The requested page title is invalid: "${raw}".`, invalid: api.t() });
      continue;
    }
    if (t.prefixedText !== raw) normalized.push({ from: raw, to: t.prefixedText, ...(api.v2 ? { fromencoded: false } : {}) });
    pages.push({ title: t, page: t.canExist ? Option.getOrNull(await runWiki(getPage(t))) : null });
  }
  for (const id of api.multi('pageids')) {
    const page = Option.getOrNull(await runWiki(getPageById(Number(id))));
    if (!page) invalid.push({ pageid: Number(id), missing: api.t() });
    else pages.push({ title: Title.make(page.page_namespace, page.page_title), page });
  }
  const revids = api.multi('revids').map(Number);
  for (const id of revids) {
    const rev = Option.getOrNull(await runWiki(getRevision(id, false)));
    if (!rev) {
      out.badrevids = { ...((out.badrevids as Json) ?? {}), [id]: { revid: id, missing: api.t() } };
      continue;
    }
    const existing = pages.find((p) => p.page?.page_id === rev.rev_page);
    if (existing) existing.revids = [...(existing.revids ?? []), id];
    else {
      const page = Option.getOrNull(await runWiki(getPageById(rev.rev_page)));
      if (page) pages.push({ title: Title.make(page.page_namespace, page.page_title), page, revids: [id] });
    }
  }
  if (api.has('redirects')) {
    for (const qp of pages) {
      if (!qp.page?.page_is_redirect) continue;
      const rev = Option.getOrNull(await runWiki(getRevision(qp.page.page_latest)));
      const target = getRedirectTarget(rev?.rev_content ?? '');
      if (!target || target.isExternal) continue;
      redirects.push({ from: qp.title.prefixedText, to: target.prefixedText, ...(target.fragment ? { tofragment: target.fragment } : {}) });
      qp.title = Title.make(target.ns, target.dbKey);
      qp.page = target.canExist ? Option.getOrNull(await runWiki(getPage(qp.title))) : null;
    }
  }
  if (normalized.length) out.normalized = normalized;
  if (redirects.length) out.redirects = redirects;
  // The same page asked for twice appears once.
  const seen = new Set<string>();
  return { pages: pages.filter((p) => !seen.has(p.title.key) && !!seen.add(p.title.key)), invalid };
}

async function propInfo(api: Api, qp: QueryPage, entry: Json): Promise<void> {
  const page = qp.page;
  const props = new Set(api.multi('inprop'));
  entry.contentmodel = 'wikitext';
  entry.pagelanguage = 'en';
  entry.pagelanguagehtmlcode = 'en';
  entry.pagelanguagedir = 'ltr';
  if (page) {
    entry.touched = ts(page.page_touched);
    entry.lastrevid = page.page_latest;
    entry.length = page.page_len;
    if (page.page_is_redirect) entry.redirect = api.t();
    if (page.page_is_new) entry.new = api.t();
  }
  if (props.has('url')) {
    const origin = api.ctx.url.origin;
    entry.fullurl = origin + qp.title.url();
    entry.editurl = origin + qp.title.url({ action: 'edit' });
    entry.canonicalurl = origin + qp.title.url();
  }
  if (props.has('watched') && !api.ctx.user.isAnon) {
    const w = await runWiki(isWatched(api.ctx.user.id, qp.title));
    if (w || api.v2) entry.watched = api.v2 ? w : '';
  }
  if (props.has('protection')) entry.protection = [];
}

function contentFields(api: Api, content: string, slots: boolean): Json {
  if (slots) {
    const main: Json = { contentmodel: 'wikitext', contentformat: 'text/x-wiki' };
    if (api.v2) main.content = content;
    else main['*'] = content;
    return { slots: { main } };
  }
  return api.v2
    ? { contentformat: 'text/x-wiki', contentmodel: 'wikitext', content }
    : { contentformat: 'text/x-wiki', contentmodel: 'wikitext', '*': content };
}

interface RevRow {
  rev_id: number;
  rev_page: number;
  rev_timestamp: string;
  rev_comment: string;
  rev_minor_edit: number;
  rev_len: number;
  rev_parent_id: number;
  rev_sha1: string;
  rev_content?: string;
  actor_name: string;
  actor_user: number | null;
}

function revisionEntry(api: Api, r: RevRow, props: Set<string>, slots: boolean, section: number | null): Json {
  const e: Json = {};
  if (props.has('ids')) {
    e.revid = r.rev_id;
    e.parentid = r.rev_parent_id;
  }
  if (props.has('flags')) {
    if (api.v2) e.minor = !!r.rev_minor_edit;
    else if (r.rev_minor_edit) e.minor = '';
  }
  if (props.has('user')) {
    e.user = r.actor_name;
    if (!r.actor_user) e.anon = api.t();
  }
  if (props.has('userid')) e.userid = r.actor_user ?? 0;
  if (props.has('timestamp')) e.timestamp = ts(r.rev_timestamp);
  if (props.has('size')) e.size = r.rev_len;
  if (props.has('sha1')) e.sha1 = r.rev_sha1;
  if (props.has('comment')) e.comment = r.rev_comment;
  if (props.has('content')) {
    let content = r.rev_content ?? '';
    if (section !== null) {
      const s = getSection(content, section);
      if (s === null) throw new ApiError('nosuchsection', `There is no section ${section}.`);
      content = s;
    }
    Object.assign(e, contentFields(api, content, slots));
  }
  return e;
}

const REV_COLS = 'rev_id, rev_page, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, actor_name, actor_user';

async function propRevisions(api: Api, qps: QueryPage[], entries: Map<string, Json>, cont: Json): Promise<void> {
  const db = api.db;
  const props = new Set(api.multi('rvprop').length ? api.multi('rvprop') : ['ids', 'timestamp', 'flags', 'comment', 'user']);
  const slots = api.p('rvslots') !== null;
  const withContent = props.has('content');
  const cols = REV_COLS + (withContent ? ', rev_content' : '');
  const sectionParam = api.p('rvsection');
  const section = sectionParam !== null && sectionParam !== '' ? Number(sectionParam) : null;
  const enumMode = ['rvlimit', 'rvstartid', 'rvendid', 'rvdir', 'rvstart', 'rvend', 'rvcontinue', 'rvuser'].some((n) => api.p(n) !== null);
  const existing = qps.filter((q) => q.page);

  if (enumMode) {
    if (existing.length > 1) throw new ApiError('invalidparammix', 'The rvlimit, rvdir, rvstart… parameters can only be used with a single page.');
    const qp = existing[0];
    if (!qp) return;
    const limit = api.int('rvlimit', 1, withContent ? 50 : 500);
    const newer = api.p('rvdir') === 'newer';
    const where = ['rev_page = ?'];
    const binds: unknown[] = [qp.page!.page_id];
    const continueId = Number(api.p('rvcontinue')?.split('|').pop()) || 0;
    const startId = continueId || Number(api.p('rvstartid')) || 0;
    if (startId) {
      where.push(newer ? 'rev_id >= ?' : 'rev_id <= ?');
      binds.push(startId);
    }
    const endId = Number(api.p('rvendid')) || 0;
    if (endId) {
      where.push(newer ? 'rev_id <= ?' : 'rev_id >= ?');
      binds.push(endId);
    }
    if (api.p('rvstart')) {
      where.push(newer ? 'rev_timestamp >= ?' : 'rev_timestamp <= ?');
      binds.push(newer ? api.p('rvstart') : api.p('rvstart')!.replace(/Z$/, '.999Z'));
    }
    if (api.p('rvend')) {
      where.push(newer ? 'rev_timestamp <= ?' : 'rev_timestamp >= ?');
      binds.push(newer ? api.p('rvend')!.replace(/Z$/, '.999Z') : api.p('rvend'));
    }
    if (api.p('rvuser')) {
      where.push('actor_name = ?');
      binds.push(normalizeUserName(api.p('rvuser')!) ?? api.p('rvuser'));
    }
    const results = await runWiki(
      db.all<RevRow>(
        `SELECT ${cols} FROM revision JOIN actor ON actor_id = rev_actor WHERE ${where.join(' AND ')} ORDER BY rev_id ${newer ? 'ASC' : 'DESC'} LIMIT ?`,
        ...binds,
        limit + 1,
      ),
    );
    entries.get(qp.title.key)!.revisions = results.slice(0, limit).map((r) => revisionEntry(api, r, props, slots, section));
    if (results.length > limit) cont.rvcontinue = `${ts(results[limit].rev_timestamp).replace(/\D/g, '')}|${results[limit].rev_id}`;
    return;
  }

  // One revision per page: the latest, or those asked for with revids=.
  for (const qp of existing) {
    const ids = qp.revids ?? [qp.page!.page_latest];
    const results = await runWiki(
      db.all<RevRow>(
        `SELECT ${cols} FROM revision JOIN actor ON actor_id = rev_actor WHERE rev_id IN (${ids.map(() => '?').join(', ')}) ORDER BY rev_id DESC`,
        ...ids,
      ),
    );
    entries.get(qp.title.key)!.revisions = results.map((r) => revisionEntry(api, r, props, slots, section));
  }
}

async function listAllPages(api: Api, out: Json, cont: Json): Promise<void> {
  const ns = Number(api.p('apnamespace') ?? 0) || 0;
  const limit = api.int('aplimit', 10, 500);
  const from = (api.p('apcontinue') ?? api.p('apfrom') ?? '').replace(/ /g, '_');
  const prefix = (api.p('apprefix') ?? '').replace(/ /g, '_');
  const to = (api.p('apto') ?? '').replace(/ /g, '_');
  const filter = api.p('apfilterredir') ?? 'all';
  const where = ['page_namespace = ?', 'page_title >= ?'];
  const binds: unknown[] = [ns, from > prefix ? from : prefix];
  if (prefix) {
    where.push('substr(page_title, 1, ?) = ?');
    binds.push(prefix.length, prefix);
  }
  if (to) {
    where.push('page_title <= ?');
    binds.push(to);
  }
  if (filter === 'redirects') where.push('page_is_redirect = 1');
  if (filter === 'nonredirects') where.push('page_is_redirect = 0');
  const results = await runWiki(
    api.db.all<{ page_id: number; page_namespace: number; page_title: string }>(
      `SELECT page_id, page_namespace, page_title FROM page WHERE ${where.join(' AND ')} ORDER BY page_title LIMIT ?`,
      ...binds,
      limit + 1,
    ),
  );
  out.allpages = results
    .slice(0, limit)
    .map((r) => ({ pageid: r.page_id, ns: r.page_namespace, title: Title.make(r.page_namespace, r.page_title).prefixedText }));
  if (results.length > limit) cont.apcontinue = results[limit].page_title;
}

async function listRecentChanges(api: Api, out: Json, cont: Json): Promise<void> {
  const props = new Set(api.multi('rcprop').length ? api.multi('rcprop') : ['title', 'timestamp', 'ids']);
  const limit = api.int('rclimit', 10, 500);
  const types = api.multi('rctype');
  const show = new Set(api.multi('rcshow'));
  const where: string[] = [];
  const binds: unknown[] = [];
  const ns = api
    .multi('rcnamespace')
    .map(Number)
    .filter((n) => Number.isInteger(n));
  if (ns.length) {
    where.push(`page_namespace IN (${ns.map(() => '?').join(', ')})`);
    binds.push(...ns);
  }
  if (types.length && !types.includes('edit')) where.push('r.rev_parent_id = 0');
  if (types.length && !types.includes('new')) where.push('r.rev_parent_id != 0');
  if (types.length && !types.includes('edit') && !types.includes('new')) where.push('0');
  if (show.has('minor')) where.push('r.rev_minor_edit = 1');
  if (show.has('!minor')) where.push('r.rev_minor_edit = 0');
  if (show.has('anon')) where.push('actor_user IS NULL');
  if (show.has('!anon')) where.push('actor_user IS NOT NULL');
  if (api.p('rcuser')) {
    where.push('actor_name = ?');
    binds.push(normalizeUserName(api.p('rcuser')!) ?? api.p('rcuser'));
  }
  const newer = api.p('rcdir') === 'newer';
  const continueId = Number(api.p('rccontinue')?.split('|').pop()) || 0;
  if (continueId) {
    where.push(newer ? 'r.rev_id >= ?' : 'r.rev_id <= ?');
    binds.push(continueId);
  }
  if (api.p('rcstart')) {
    where.push(newer ? 'r.rev_timestamp >= ?' : 'r.rev_timestamp <= ?');
    binds.push(newer ? api.p('rcstart') : api.p('rcstart')!.replace(/Z$/, '.999Z'));
  }
  if (api.p('rcend')) {
    where.push(newer ? 'r.rev_timestamp <= ?' : 'r.rev_timestamp >= ?');
    binds.push(newer ? api.p('rcend')!.replace(/Z$/, '.999Z') : api.p('rcend'));
  }
  const results = await runWiki(
    api.db.all<RevRow & { old_len: number | null; page_namespace: number; page_title: string }>(
      `SELECT r.rev_id, r.rev_page, r.rev_timestamp, r.rev_comment, r.rev_minor_edit, r.rev_len, r.rev_parent_id, actor_name, actor_user,
         p.rev_len AS old_len, page_namespace, page_title
       FROM revision r JOIN actor ON actor_id = r.rev_actor JOIN page ON page_id = r.rev_page LEFT JOIN revision p ON p.rev_id = r.rev_parent_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.rev_id ${newer ? 'ASC' : 'DESC'} LIMIT ?`,
      ...binds,
      limit + 1,
    ),
  );
  out.recentchanges = results.slice(0, limit).map((r) => {
    const e: Json = { type: r.rev_parent_id ? 'edit' : 'new', ns: r.page_namespace };
    if (props.has('title')) e.title = Title.make(r.page_namespace, r.page_title).prefixedText;
    if (props.has('ids')) Object.assign(e, { pageid: r.rev_page, revid: r.rev_id, old_revid: r.rev_parent_id, rcid: r.rev_id });
    if (props.has('user')) {
      e.user = r.actor_name;
      if (!r.actor_user) e.anon = api.t();
    }
    if (props.has('userid')) e.userid = r.actor_user ?? 0;
    if (props.has('comment')) e.comment = r.rev_comment;
    if (props.has('timestamp')) e.timestamp = ts(r.rev_timestamp);
    if (props.has('sizes')) Object.assign(e, { oldlen: r.old_len ?? 0, newlen: r.rev_len });
    if (props.has('flags')) {
      if (api.v2) Object.assign(e, { minor: !!r.rev_minor_edit, new: !r.rev_parent_id, bot: false });
      else {
        if (r.rev_minor_edit) e.minor = '';
        if (!r.rev_parent_id) e.new = '';
      }
    }
    return e;
  });
  if (results.length > limit) cont.rccontinue = `${ts(results[limit].rev_timestamp).replace(/\D/g, '')}|${results[limit].rev_id}`;
}

async function listSearch(api: Api, out: Json, cont: Json): Promise<void> {
  const query = required(api, 'srsearch');
  const limit = api.int('srlimit', 10, 500);
  const offset = Math.max(0, Number(api.p('sroffset')) || 0);
  const nsList = api
    .multi('srnamespace')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0);
  const props = new Set(api.multi('srprop').length ? api.multi('srprop') : ['size', 'wordcount', 'timestamp', 'snippet']);
  const match = buildMatch(
    api.p('srwhat') === 'title'
      ? query
          .split(/\s+/)
          .map((w) => `intitle:${w}`)
          .join(' ')
      : query,
  );
  const { total, hits } = match ? await runWiki(searchText(match, { namespaces: nsList.length ? nsList : [0], limit, offset })) : { total: 0, hits: [] };
  if (new Set(api.multi('srinfo').length ? api.multi('srinfo') : ['totalhits']).has('totalhits')) out.searchinfo = { totalhits: total };
  out.search = hits.map((h) => {
    const e: Json = { ns: h.page_namespace, title: Title.make(h.page_namespace, h.page_title).prefixedText, pageid: h.page_id };
    if (props.has('size')) e.size = h.page_len;
    if (props.has('timestamp')) e.timestamp = ts(h.page_touched);
    if (props.has('snippet')) e.snippet = h.snippet;
    if (props.has('titlesnippet')) e.titlesnippet = h.titleHtml;
    return e;
  });
  if (offset + hits.length < total) cont.sroffset = offset + hits.length;
}

async function listUserContribs(api: Api, out: Json, cont: Json): Promise<void> {
  const names = api.multi('ucuser');
  if (!names.length) throw new ApiError('missingparam', 'The "ucuser" parameter must be set.');
  const props = new Set(api.multi('ucprop').length ? api.multi('ucprop') : ['ids', 'title', 'timestamp', 'comment', 'size', 'flags']);
  const limit = api.int('uclimit', 10, 500);
  const actors = (await runWiki(Effect.forEach(names, (n) => getActorByName(normalizeUserName(n) ?? n)))).flatMap((a) => (Option.isSome(a) ? [a.value] : []));
  if (!actors.length) {
    out.usercontribs = [];
    return;
  }
  const where = [`r.rev_actor IN (${actors.map(() => '?').join(', ')})`];
  const binds: unknown[] = actors.map((a) => a!.actor_id);
  const ns = api
    .multi('ucnamespace')
    .map(Number)
    .filter((n) => Number.isInteger(n));
  if (ns.length) {
    where.push(`page_namespace IN (${ns.map(() => '?').join(', ')})`);
    binds.push(...ns);
  }
  const newer = api.p('ucdir') === 'newer';
  const continueId = Number(api.p('uccontinue')?.split('|').pop()) || 0;
  if (continueId) {
    where.push(newer ? 'r.rev_id >= ?' : 'r.rev_id <= ?');
    binds.push(continueId);
  }
  const results = await runWiki(
    api.db.all<RevRow & { page_namespace: number; page_title: string; page_latest: number }>(
      `SELECT r.rev_id, r.rev_page, r.rev_timestamp, r.rev_comment, r.rev_minor_edit, r.rev_len, r.rev_parent_id, actor_name, actor_user,
         page_namespace, page_title, page_latest
       FROM revision r JOIN actor ON actor_id = r.rev_actor JOIN page ON page_id = r.rev_page
       WHERE ${where.join(' AND ')} ORDER BY r.rev_id ${newer ? 'ASC' : 'DESC'} LIMIT ?`,
      ...binds,
      limit + 1,
    ),
  );
  out.usercontribs = results.slice(0, limit).map((r) => {
    const e: Json = { userid: r.actor_user ?? 0, user: r.actor_name };
    if (props.has('ids')) Object.assign(e, { pageid: r.rev_page, revid: r.rev_id, parentid: r.rev_parent_id });
    e.ns = r.page_namespace;
    if (props.has('title')) e.title = Title.make(r.page_namespace, r.page_title).prefixedText;
    if (props.has('timestamp')) e.timestamp = ts(r.rev_timestamp);
    if (props.has('flags')) {
      const flags = { new: !r.rev_parent_id, minor: !!r.rev_minor_edit, top: r.rev_id === r.page_latest };
      for (const [k, v] of Object.entries(flags))
        if (api.v2) e[k] = v;
        else if (v) e[k] = '';
    }
    if (props.has('comment')) e.comment = r.rev_comment;
    if (props.has('size')) e.size = r.rev_len;
    return e;
  });
  if (results.length > limit) cont.uccontinue = `${ts(results[limit].rev_timestamp).replace(/\D/g, '')}|${results[limit].rev_id}`;
}

async function metaSiteinfo(api: Api, out: Json): Promise<void> {
  const props = new Set(api.multi('siprop').length ? api.multi('siprop') : ['general']);
  const origin = api.ctx.url.origin;
  if (props.has('general')) {
    const main = Title.newFromText(config.mainPage)!;
    out.general = {
      mainpage: main.prefixedText,
      base: origin + main.url(),
      sitename: config.siteName,
      generator: API_COMPAT,
      lang: 'en',
      case: config.capitalLinks ? 'first-letter' : 'case-sensitive',
      server: origin,
      servername: api.ctx.url.hostname,
      articlepath: '/wiki/$1',
      scriptpath: '/w',
      script: '/w/index.php',
      wikiid: 'kakiawiki',
      timezone: 'UTC',
      timeoffset: 0,
      writeapi: api.t(),
      maxarticlesize: config.maxArticleSize,
      time: ts(new Date().toISOString()),
      uploadsenabled: api.t(),
      maxuploadsize: config.maxUploadSize,
      fileextensions: config.fileExtensions.map((ext) => ({ ext })),
    };
  }
  if (props.has('namespaces')) {
    const nss: Json = {};
    for (const [id, name] of Object.entries(NAMESPACE_NAMES)) {
      const n = Number(id);
      const entry: Json = { id: n, case: config.capitalLinks ? 'first-letter' : 'case-sensitive', canonical: name.replace(/_/g, ' ') };
      if (api.v2) entry.name = name.replace(/_/g, ' ');
      else entry['*'] = name.replace(/_/g, ' ');
      if (n === NS.MAIN) {
        delete entry.canonical;
        entry.content = api.t();
      }
      if (n >= 0 && n !== NS.MAIN && n !== NS.FILE && n !== NS.MEDIAWIKI && n !== NS.CATEGORY) entry.subpages = api.t();
      nss[id] = entry;
    }
    out.namespaces = nss;
  }
  if (props.has('namespacealiases')) {
    out.namespacealiases = [
      { id: NS.FILE, ...(api.v2 ? { alias: 'Image' } : { '*': 'Image' }) },
      { id: NS.FILE_TALK, ...(api.v2 ? { alias: 'Image talk' } : { '*': 'Image talk' }) },
      { id: NS.PROJECT, ...(api.v2 ? { alias: 'Project' } : { '*': 'Project' }) },
      { id: NS.PROJECT_TALK, ...(api.v2 ? { alias: 'Project talk' } : { '*': 'Project talk' }) },
    ];
  }
  if (props.has('statistics')) {
    const db = api.db;
    const [pages, articles, edits, users, images, admins] = await runWiki(
      db.batch<{ n: number }>([
        db.prepare('SELECT count(*) AS n FROM page'),
        db.prepare('SELECT count(*) AS n FROM page WHERE page_namespace = 0 AND page_is_redirect = 0'),
        db.prepare('SELECT count(*) AS n FROM revision'),
        db.prepare('SELECT count(*) AS n FROM user'),
        db.prepare('SELECT count(*) AS n FROM image'),
        db.prepare("SELECT count(*) AS n FROM user_groups WHERE ug_group = 'sysop'"),
      ]),
    );
    const n = (r: D1Result<{ n: number }>) => r.results[0]?.n ?? 0;
    out.statistics = {
      pages: n(pages),
      articles: n(articles),
      edits: n(edits),
      images: n(images),
      users: n(users),
      activeusers: 0,
      admins: n(admins),
      jobs: 0,
    };
  }
  if (props.has('interwikimap')) {
    out.interwikimap = Object.entries(config.interwiki).map(([prefix, url]) => ({ prefix, url }));
  }
}

async function metaUserinfo(api: Api, out: Json): Promise<void> {
  const user = api.ctx.user;
  const props = new Set(api.multi('uiprop'));
  const info: Json = { id: user.isAnon ? 0 : user.id, name: user.name };
  if (user.isAnon) info.anon = api.t();
  if (props.has('groups')) info.groups = user.effectiveGroups;
  if (props.has('rights')) info.rights = [...user.rights];
  if (props.has('editcount') && !user.isAnon) info.editcount = user.editCount;
  if (props.has('registrationdate') && !user.isAnon) info.registrationdate = user.registration ? ts(user.registration) : null;
  if (props.has('blockinfo')) {
    const block = Option.getOrNull(await runWiki(getActiveBlock(user.isAnon ? null : user.id, user.ip)));
    if (block)
      Object.assign(info, {
        blockid: block.bl_id,
        blockedby: block.by_name,
        blockreason: block.bl_reason,
        blockexpiry: block.bl_expiry ? ts(block.bl_expiry) : 'infinite',
      });
  }
  out.userinfo = info;
}

async function actionQuery(api: Api): Promise<Json> {
  const query: Json = {};
  const cont: Json = {};
  const prop = new Set(api.multi('prop'));
  const list = api.multi('list');
  const meta = api.multi('meta');
  for (const m of meta) {
    if (m === 'siteinfo') await metaSiteinfo(api, query);
    else if (m === 'userinfo') await metaUserinfo(api, query);
    else if (m === 'tokens') {
      const types = api.multi('type').length ? api.multi('type') : ['csrf'];
      query.tokens = Object.fromEntries(types.map((t) => [`${t}token`, tokenValue(api.ctx)]));
    } else throw new ApiError('badvalue', `Unrecognized value for parameter "meta": ${m}.`);
  }
  for (const l of list) {
    if (l === 'allpages') await listAllPages(api, query, cont);
    else if (l === 'recentchanges') await listRecentChanges(api, query, cont);
    else if (l === 'search') await listSearch(api, query, cont);
    else if (l === 'usercontribs') await listUserContribs(api, query, cont);
    else throw new ApiError('badvalue', `Unrecognized value for parameter "list": ${l}.`);
  }
  for (const p of prop) if (p !== 'info' && p !== 'revisions') throw new ApiError('badvalue', `Unrecognized value for parameter "prop": ${p}.`);

  if (api.p('titles') !== null || api.p('pageids') !== null || api.p('revids') !== null) {
    const { pages, invalid } = await resolveTitles(api, query);
    const entries = new Map<string, Json>();
    let missingId = -1;
    const keyed: [string, Json][] = [];
    for (const qp of pages) {
      const e: Json = qp.page ? { pageid: qp.page.page_id, ns: qp.title.ns, title: qp.title.prefixedText } : { ns: qp.title.ns, title: qp.title.prefixedText };
      if (!qp.page) {
        if (qp.title.isSpecial || qp.title.ns === NS.MEDIA) e.special = api.t();
        else e.missing = api.t();
      }
      if (prop.has('info')) await propInfo(api, qp, e);
      entries.set(qp.title.key, e);
      keyed.push([qp.page ? String(qp.page.page_id) : String(missingId--), e]);
    }
    if (prop.has('revisions')) await propRevisions(api, pages, entries, cont);
    for (const inv of invalid) keyed.push([String(missingId--), inv]);
    if (api.v2) {
      // formatversion=2 lists missing pages first, then by page ID.
      query.pages = keyed.sort(([a], [b]) => (Number(a) < 0 !== Number(b) < 0 ? (Number(a) < 0 ? -1 : 1) : Number(a) - Number(b))).map(([, e]) => e);
    } else {
      query.pages = Object.fromEntries(keyed);
    }
  }
  const result: Json = {};
  if (Object.keys(cont).length) result.continue = { ...cont, continue: '-||' };
  else result.batchcomplete = api.t();
  if (Object.keys(query).length) result.query = query;
  return result;
}

// ---- action=parse ---------------------------------------------------------------------------

async function actionParse(api: Api): Promise<Json> {
  const ctx = api.ctx;
  const props = new Set(
    api.multi('prop').length
      ? api.multi('prop')
      : ['text', 'categories', 'links', 'templates', 'images', 'externallinks', 'sections', 'revid', 'displaytitle', 'properties', 'parsewarnings'],
  );
  let title: Title;
  let text: string;
  let revid: number | null = null;
  let pageid: number | null = null;

  if (api.p('page') !== null || api.p('pageid') !== null || api.p('oldid') !== null) {
    let page: PageRow | null;
    if (api.p('oldid') !== null) {
      const rev = Option.getOrNull(await runWiki(getRevision(Number(api.p('oldid')))));
      if (!rev) throw new ApiError('nosuchrevid', `There is no revision with ID ${api.p('oldid')}.`);
      page = Option.getOrNull(await runWiki(getPageById(rev.rev_page)));
      revid = rev.rev_id;
      text = rev.rev_content ?? '';
    } else {
      if (api.p('pageid') !== null) page = Option.getOrNull(await runWiki(getPageById(Number(api.p('pageid')))));
      else {
        const t = Title.newFromText(api.p('page')!);
        if (!t || !t.canExist) throw new ApiError('invalidtitle', `Bad title "${api.p('page')}".`);
        page = Option.getOrNull(await runWiki(getPage(t)));
      }
      if (!page) throw new ApiError('missingtitle', "The page you specified doesn't exist.");
      if (api.has('redirects') && page.page_is_redirect) {
        const target = getRedirectTarget(Option.getOrNull(await runWiki(getRevision(page.page_latest)))?.rev_content ?? '');
        const targetPage = target?.canExist ? Option.getOrNull(await runWiki(getPage(target))) : null;
        if (targetPage) page = targetPage;
      }
      const rev = Option.getOrNull(await runWiki(getRevision(page.page_latest)));
      revid = page.page_latest;
      text = rev?.rev_content ?? '';
    }
    if (!page) throw new ApiError('missingtitle', "The page you specified doesn't exist.");
    title = Title.make(page.page_namespace, page.page_title);
    pageid = page.page_id;
  } else {
    const t = Title.newFromText(api.p('title') ?? 'API');
    if (!t) throw new ApiError('invalidtitle', `Bad title "${api.p('title')}".`);
    title = t;
    text = api.p('text') ?? '';
    if (api.p('contentmodel') && api.p('contentmodel') !== 'wikitext') throw new ApiError('badvalue', 'Only the wikitext content model is supported.');
  }

  const sectionParam = api.p('section');
  if (sectionParam !== null && sectionParam !== '' && sectionParam !== 'new') {
    const s = getSection(text, Number(sectionParam));
    if (s === null) throw new ApiError('nosuchsection', `There is no section ${sectionParam}.`);
    text = s;
  }
  if (api.has('pst') || api.has('onlypst')) text = await runWiki(pst(ctx, text, title));
  if (api.has('onlypst')) return { parse: { title: title.prefixedText, text: api.v2 ? text : { '*': text } } };

  const out = await runWiki(render(ctx, text, title, !api.has('disableeditsection') && revid !== null));
  const result: Json = { title: title.prefixedText, pageid: pageid ?? 0 };
  if (props.has('revid') && revid !== null) result.revid = revid;
  if (props.has('text')) {
    const html = `<div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">${out.html}</div>`;
    result.text = api.v2 ? html : { '*': html };
  }
  const exists = await runWiki(pagesExist([...out.links, ...out.templates, ...out.categories].filter((t) => t.canExist)));
  const titleEntry = (t: Title) => {
    const e: Json = { ns: t.ns };
    if (exists.has(t.key)) e.exists = api.t();
    if (api.v2) e.title = t.prefixedText;
    else e['*'] = t.prefixedText;
    return e;
  };
  if (props.has('categories')) {
    result.categories = out.categories.map((c) => {
      const e: Json = { sortkey: out.categorySortKeys[c.dbKey] ?? '' };
      if (api.v2) e.category = c.dbKey;
      else e['*'] = c.dbKey;
      if (!exists.has(c.key)) e.missing = api.t();
      return e;
    });
  }
  if (props.has('links')) result.links = out.links.map(titleEntry);
  if (props.has('templates')) result.templates = out.templates.map(titleEntry);
  if (props.has('images')) result.images = out.images;
  if (props.has('externallinks')) result.externallinks = [...new Set(externalLinks(text))];
  if (props.has('sections')) {
    result.sections = out.headings.map((h, i) => ({
      toclevel: h.number.split('.').length,
      level: String(h.level),
      line: h.text,
      number: h.number,
      index: h.index !== null ? String(h.index) : `T-${i + 1}`,
      fromtitle: h.index !== null ? title.prefixedDbKey : false,
      byteoffset: null,
      anchor: h.anchor,
      linkAnchor: h.anchor,
    }));
  }
  if (props.has('displaytitle')) result.displaytitle = out.properties.displaytitle ?? title.prefixedText;
  if (props.has('properties')) {
    result.properties = api.v2 ? out.properties : Object.entries(out.properties).map(([name, value]) => ({ name, '*': value }));
  }
  if (props.has('parsewarnings')) result.parsewarnings = out.warnings;
  return { parse: result };
}

// ---- action=edit ----------------------------------------------------------------------------

const PERMISSION_CODES: Record<string, string> = {
  badaccess: 'permissiondenied',
  nocreate: 'cantcreate',
  cantcreate: 'invalidtitle',
  editinterface: 'protectednamespace-interface',
  customcssjs: 'customcssprotected',
  protectedpage: 'protectedpage',
  titleprotected: 'protectedtitle',
  blocked: 'blocked',
};

async function actionEdit(api: Api): Promise<Json> {
  mustPost(api, 'edit');
  checkToken(api);
  const ctx = api.ctx;
  const db = api.db;
  let title: Title | null;
  if (api.p('pageid') !== null) {
    const p = Option.getOrNull(await runWiki(getPageById(Number(api.p('pageid')))));
    if (!p) throw new ApiError('nosuchpageid', `There is no page with ID ${api.p('pageid')}.`);
    title = Title.make(p.page_namespace, p.page_title);
  } else {
    title = Title.newFromText(required(api, 'title'));
  }
  if (!title || !title.canExist) throw new ApiError('invalidtitle', `Bad title "${api.p('title')}".`);
  const page = Option.getOrNull(await runWiki(getPage(title)));
  const latest = page ? Option.getOrNull(await runWiki(getRevision(page.page_latest))) : null;

  const errors = await runWiki(editPermissionErrors(ctx.user, title, page));
  if (errors.length) throw new ApiError(PERMISSION_CODES[errors[0].code] ?? 'permissiondenied', errors[0].message);
  if (api.has('createonly') && page) throw new ApiError('articleexists', 'The article you tried to create has been created already.');
  if (api.has('nocreate') && !page) throw new ApiError('missingtitle', "The page you specified doesn't exist.");

  const section = api.p('section') ?? '';
  if (section !== '' && section !== 'new' && !/^\d+$/.test(section))
    throw new ApiError('invalidsection', 'The section parameter must be a valid section ID or "new".');
  let text = api.p('text');
  const append = api.p('appendtext');
  const prepend = api.p('prependtext');
  if (text === null && append === null && prepend === null)
    throw new ApiError('missingparam', 'One of the parameters "text", "appendtext" and "prependtext" is required.');
  if (append !== null || prepend !== null) {
    let current = section === 'new' ? (text ?? '') : (latest?.rev_content ?? '');
    if (section !== '' && section !== 'new') {
      const s = getSection(current, Number(section));
      if (s === null) throw new ApiError('nosuchsection', `There is no section ${section}.`);
      current = s;
    }
    text = (prepend ?? '') + current + (append ?? '');
  }

  // The base revision, for edit conflict detection.
  let baseRevId = page?.page_latest ?? 0;
  const baserevid = Number(api.p('baserevid')) || 0;
  const basetimestamp = api.p('basetimestamp');
  if (baserevid) {
    const rev = Option.getOrNull(await runWiki(getRevision(baserevid, false)));
    if (!rev || (page && rev.rev_page !== page.page_id)) throw new ApiError('nosuchrevid', `There is no revision with ID ${baserevid}.`);
    baseRevId = baserevid;
  } else if (basetimestamp && page) {
    const row = await runWiki(
      db.first<{ rev_id: number }>(
        'SELECT rev_id FROM revision WHERE rev_page = ? AND rev_timestamp < ? ORDER BY rev_timestamp DESC, rev_id DESC LIMIT 1',
        page.page_id,
        basetimestamp.replace(/Z$/, '.999Z'),
      ),
    );
    if (Option.isSome(row)) baseRevId = row.value.rev_id;
  } else if ((basetimestamp || api.p('starttimestamp')) && !page && !api.has('recreate')) {
    // The page was there when the client started: it has been deleted since.
    const deleted = await runWiki(db.first('SELECT 1 FROM archive WHERE ar_namespace = ? AND ar_title = ? LIMIT 1', title.ns, title.dbKey));
    if (Option.isSome(deleted) && basetimestamp) throw new ApiError('pagedeleted', 'The page has been deleted since you fetched its timestamp.');
  }

  const watchParam = api.p('watchlist') ?? 'preferences';
  const watch = ctx.user.isAnon ? undefined : watchParam === 'watch' ? true : watchParam === 'unwatch' ? false : watchParam === 'nochange' ? undefined : true;
  const summary = section === 'new' ? (api.p('sectiontitle') ?? api.p('summary') ?? '') : (api.p('summary') ?? '');
  const minor = api.has('minor') && !api.has('notminor') && !ctx.user.isAnon && can(ctx.user, 'minoredit') && !!page;

  const result = await runWiki(performEdit(ctx, title, { text: text ?? '', summary, minor, baseRevId, section, watch }, page, latest));
  if (result.status === 'error') {
    if (result.code === 'captcha') {
      return { edit: { result: 'Failure', captcha: { type: 'turnstile', mime: 'text/html', id: 'cf-turnstile-response' } } };
    }
    const codes: Record<string, string> = { toolong: 'contenttoolarge', emptypage: 'emptypage' };
    const extra = result.code === 'spamblacklist' ? { spamblacklist: { matches: [result.match] } } : {};
    throw new ApiError(codes[result.code] ?? result.code, result.message, extra);
  }
  const edit: Json = { result: 'Success', pageid: result.pageId, title: title.prefixedText, contentmodel: 'wikitext' };
  if (result.status === 'nochange') edit.nochange = api.t();
  else {
    Object.assign(edit, { oldrevid: result.oldRevId, newrevid: result.revId, newtimestamp: ts(result.timestamp) });
    if (result.created) edit.new = api.t();
  }
  if (watch !== undefined) edit[watch ? 'watched' : 'unwatched'] = api.t();
  return { edit };
}

// ---- login / logout -------------------------------------------------------------------------

async function actionLogin(api: Api): Promise<Json> {
  mustPost(api, 'login');
  const token = api.p('lgtoken');
  if (!token) return { login: { result: 'NeedToken', token: tokenValue(api.ctx) } };
  if (!checkCsrf(api.ctx.astro.cookies, token.replace(/\+\\$/, ''))) return { login: { result: 'WrongToken' } };
  const res = await runWiki(tryLogin(api.ctx, required(api, 'lgname'), api.p('lgpassword') ?? ''));
  if (!res.ok) return { login: { result: 'Failed', reason: res.message } };
  return { login: { result: 'Success', lguserid: res.user.user_id, lgusername: res.user.user_name } };
}

async function actionClientLogin(api: Api): Promise<Json> {
  mustPost(api, 'clientlogin');
  checkToken(api, 'logintoken');
  const res = await runWiki(tryLogin(api.ctx, required(api, 'username'), api.p('password') ?? ''));
  if (!res.ok) return { clientlogin: { status: 'FAIL', message: res.message, messagecode: res.code === 'throttled' ? 'login-throttled' : 'wrongpassword' } };
  return { clientlogin: { status: 'PASS', username: res.user.user_name } };
}

async function actionLogout(api: Api): Promise<Json> {
  mustPost(api, 'logout');
  checkToken(api);
  await runWiki(destroySession(api.ctx.astro.cookies));
  return {};
}

// ---- entry point ----------------------------------------------------------------------------

const ACTIONS: Record<string, (api: Api) => Promise<Json>> = {
  query: actionQuery,
  parse: actionParse,
  edit: actionEdit,
  login: actionLogin,
  clientlogin: actionClientLogin,
  logout: actionLogout,
};

function helpPage(): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>API – ${config.siteName}</title>
<h1>${config.siteName} API</h1>
<p>A subset of the <a href="https://www.mediawiki.org/wiki/API:Main_page">MediaWiki Action API</a>. Use <code>format=json</code>; <code>formatversion=2</code> is recommended.</p>
<ul>
<li><code>action=query</code>: <code>meta=siteinfo|tokens|userinfo</code>, <code>prop=info|revisions</code>, <code>list=allpages|recentchanges|search|usercontribs</code></li>
<li><code>action=parse</code>, <code>action=edit</code>, <code>action=login</code>, <code>action=clientlogin</code>, <code>action=logout</code></li>
</ul>
<p>Example: <a href="?action=query&amp;meta=siteinfo&amp;format=json&amp;formatversion=2">?action=query&amp;meta=siteinfo&amp;format=json&amp;formatversion=2</a></p>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export async function handleApi(context: APIContext): Promise<Response> {
  const ctx = await makeContext(context as unknown as AstroGlobal);
  const param = ctx.param.bind(ctx);
  const action = param('action');
  if (!action || action === 'help') return helpPage();
  const v2 = param('formatversion') === '2' || param('formatversion') === 'latest';
  const format = param('format') ?? 'json';
  const headers = new Headers({ 'Cache-Control': 'private, must-revalidate, max-age=0', 'X-Content-Type-Options': 'nosniff' });

  // origin=*: an anonymous CORS request (cookies are ignored), as in MediaWiki.
  if (param('origin') === '*') {
    ctx.user = anonymousUser(ctx.user.ip);
    headers.set('Access-Control-Allow-Origin', '*');
  }

  const api: Api = {
    ctx,
    db: await runWiki(Database),
    v2,
    p: param,
    // MediaWiki booleans are true when present, whatever the value.
    has: (n) => param(n) !== null,
    multi: (n) => {
      const v = param(n);
      if (v === null || v === '') return [];
      return v.startsWith('\u001f') ? v.slice(1).split('\u001f') : v.split('|');
    },
    t: () => (v2 ? true : ''),
    int: (n, def, max) => {
      const v = param(n);
      if (v === 'max') return max;
      const i = Number(v);
      return v === null || !Number.isFinite(i) ? def : Math.max(1, Math.min(max, Math.floor(i)));
    },
  };

  let body: Json;
  try {
    if (format !== 'json' && format !== 'jsonfm') throw new ApiError('badvalue', `Unrecognized value for parameter "format": ${format}.`);
    const assert = param('assert');
    if (assert === 'user' && ctx.user.isAnon) throw new ApiError('assertuserfailed', 'You are no longer logged in, so the action could not be completed.');
    if (assert === 'anon' && !ctx.user.isAnon) throw new ApiError('assertanonfailed', 'You are logged in. The action could not be completed.');
    if (assert === 'bot' && !ctx.user.effectiveGroups.includes('bot'))
      throw new ApiError('assertbotfailed', 'You do not have the "bot" right, so the action could not be completed.');
    // maxlag is accepted and ignored: D1 has no replication lag to report.
    const handler = ACTIONS[action];
    if (!handler) throw new ApiError('badvalue', `Unrecognized value for parameter "action": ${action}.`);
    if (
      !can(ctx.user, 'read') &&
      !['login', 'clientlogin', 'logout'].includes(action) &&
      !(action === 'query' && api.multi('meta').every((m) => m === 'tokens' || m === 'siteinfo') && !api.multi('list').length && !api.multi('prop').length)
    ) {
      throw new ApiError('readapidenied', 'You need read permission to use this module.');
    }
    body = await handler(api);
  } catch (e) {
    if (!(e instanceof ApiError)) {
      console.error('api error', e);
      e = new ApiError('internal_api_error_Error', 'An internal error occurred.');
    }
    const err = e as ApiError;
    headers.set('MediaWiki-API-Error', err.code);
    const docref = `See ${ctx.url.origin}/w/api.php for API usage.`;
    body = { error: { code: err.code, info: err.info, ...err.extra, ...(v2 ? { docref } : { '*': docref }) } };
  }
  body.servedby = 'kakiawiki';

  const json = JSON.stringify(body, null, format === 'jsonfm' ? 2 : undefined);
  if (format === 'jsonfm') {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    const escaped = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return new Response(`<!doctype html><meta charset="utf-8"><title>API result</title><pre>${escaped}</pre>`, { headers });
  }
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(json, { headers });
}
