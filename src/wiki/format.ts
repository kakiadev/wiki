import { escapeAttr, escapeHtml } from './html';
import type { LogRow } from './db';
import { formatTime } from './time';
import { anchorEncode, decodeHtmlEntities, NS, Title } from './title';

/**
 * Format an edit summary like MediaWiki's Linker::formatComment: "/* Section *\/" becomes a
 * section link and [[links]] become links. Returns HTML.
 */
export function formatComment(comment: string, title?: Title | null): string {
  if (!comment) return '';
  let html = escapeHtml(comment);
  html = html.replace(/\/\*\s*(.*?)\s*\*\/(\s*)(.?)/, (_, section: string, _space: string, next: string) => {
    const target = title ? title.withFragment(decodeHtmlEntities(section)) : null;
    const link = target ? `<a href="${escapeAttr(target.url())}">→${section}</a>` : `→${section}`;
    // "/* Foo */ text" → "→Foo: text"; a bare "/* Foo */" has no colon.
    return next ? `<span class="autocomment">${link}: </span>${next}` : `<span class="autocomment">${link}</span>`;
  });
  html = html.replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]*))?\]\]/g, (whole, target: string, text: string | undefined) => {
    const t = Title.newFromText(decodeHtmlEntities(target));
    if (!t) return whole;
    return `<a href="${escapeAttr(t.url())}">${text || target.replace(/^:/, '')}</a>`;
  });
  return html;
}

/** "(+123)" byte change, with MediaWiki's classes. */
export function formatSizeDiff(newLen: number, oldLen: number | null | undefined): { text: string; cls: string } {
  const delta = newLen - (oldLen ?? 0);
  const cls = delta > 0 ? 'mw-plusminus-pos' : delta < 0 ? 'mw-plusminus-neg' : 'mw-plusminus-null';
  const text = `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${Math.abs(delta).toLocaleString('en-US')}`;
  return { text, cls: Math.abs(delta) > 500 ? `${cls} mw-plusminus-bold` : cls };
}

export function userPage(name: string): Title {
  return Title.make(NS.USER, name);
}

export function userTalkPage(name: string): Title {
  return Title.make(NS.USER_TALK, name);
}

export function specialPage(name: string, sub?: string): Title {
  return Title.make(NS.SPECIAL, sub ? `${name}/${sub}` : name);
}

export function sectionAnchor(heading: string): string {
  return anchorEncode(heading);
}

export function userLinkHtml(name: string, isAnon: boolean): string {
  const contribs = Title.make(NS.SPECIAL, `Contributions/${name}`);
  if (isAnon) return `<a href="${escapeAttr(contribs.url())}" class="mw-userlink mw-anonuserlink">${escapeHtml(name)}</a>`;
  return `<a href="${escapeAttr(Title.make(NS.USER, name).url())}" class="mw-userlink">${escapeHtml(name)}</a>`;
}

export const link = (t: Title, text?: string, query?: Record<string, string | number>) =>
  `<a href="${escapeAttr(t.url(query))}">${escapeHtml(text ?? t.prefixedText)}</a>`;

export function userToolLinks(name: string, isAnon: boolean): string {
  const talk = userTalkPage(name);
  const contribs = specialPage('Contributions', name);
  return `${userLinkHtml(name, isAnon)} <span class="mw-usertoollinks">(${link(talk, 'talk')} | ${link(contribs, 'contribs')})</span>`;
}

export function logListHtml(rows: ReadonlyArray<LogRow>): string {
  if (!rows.length) return '<p>No matching items in log.</p>';
  return '<ul>' + rows.map((r) => `<li>${logLineHtml(r)}</li>`).join('') + '</ul>';
}

export function logLineHtml(r: LogRow): string {
  const t = Title.make(r.log_namespace, r.log_title);
  const params = JSON.parse(r.log_params || '{}');
  const who = userToolLinks(r.actor_name, !r.actor_user);
  const page = link(t);
  let action: string;
  switch (`${r.log_type}/${r.log_action}`) {
    case 'newusers/create': return `${escapeHtml(formatTime(r.log_timestamp))} User account ${who} was created`;
    case 'rights/rights': action = `changed group membership for ${page} from ${escapeHtml((params.old ?? []).join(', ') || '(none)')} to ${escapeHtml((params.new ?? []).join(', ') || '(none)')}`; break;
    case 'rights/autopromote': action = `was automatically added to ${escapeHtml((params.new ?? []).join(', '))}`; break;
    case 'block/block': action = `blocked ${page} with an expiration time of ${escapeHtml(params.expiry === 'infinite' ? 'infinite' : formatTime(params.expiry))}`; break;
    case 'block/unblock': action = `unblocked ${page}`; break;
    case 'protect/protect':
    case 'protect/modify': action = `${r.log_action === 'modify' ? 'changed protection settings for' : 'protected'} ${page} [${params.create ? 'create' : 'edit'}=${escapeHtml(params.level)}]${params.move ? ` [move=${escapeHtml(params.move)}]` : ''} (${params.expiry ? 'expires ' + escapeHtml(formatTime(params.expiry)) : 'indefinite'})`; break;
    case 'protect/unprotect': action = `removed protection from ${page}`; break;
    case 'move/move':
    case 'move/move_redir': {
      const target = Title.newFromText(params.target ?? '');
      action = `moved page ${page} to ${target ? link(target) : escapeHtml(params.target ?? '')}${r.log_action === 'move_redir' ? ' over redirect' : ''}${params.noredir ? ' without leaving a redirect' : ''}`;
      break;
    }
    case 'delete/delete': action = `deleted page ${page}`; break;
    case 'delete/delete_redir': action = `deleted redirect ${page} by overwriting`; break;
    case 'upload/upload': action = `uploaded ${page}`; break;
    case 'upload/overwrite': action = `uploaded a new version of ${page}`; break;
    case 'delete/restore': action = `restored page ${page}${params.count ? ` (${params.count} revision${params.count === 1 ? '' : 's'})` : ''}`; break;
    default: action = `${escapeHtml(r.log_type)}/${escapeHtml(r.log_action)} ${page}`;
  }
  const comment = r.log_comment ? ` <span class="comment">(${formatComment(r.log_comment)})</span>` : '';
  return `${escapeHtml(formatTime(r.log_timestamp))} ${who} ${action}${comment}`;
}
