/**
 * View models: what a request handler returns for the skin to render. Each `kind` has a matching
 * component in src/components/views/.
 */
import type { ChangeRow, HistoryRow, RevisionRow, BlockRow } from './db';
import type { DiffRow } from './diff';
import type { Heading } from './parser';
import type { PermissionError } from './user';
import type { Title } from './title';

export type Action = 'view' | 'edit' | 'history' | 'protect' | 'delete' | 'special' | 'other';

export interface ViewBase {
  /** Page heading (plain text). */
  heading: string;
  /** Optional HTML heading prefix/suffix, e.g. "Editing " … */
  headingPrefix?: string;
  /** Context page for the tabs and the document title. */
  title: Title | null;
  action: Action;
  status?: number;
  /** HTML shown under the heading. */
  subtitle?: string;
  noindex?: boolean;
  /** Extra tab state. */
  pageExists?: boolean;
  talkExists?: boolean;
}

export interface ArticleView extends ViewBase {
  kind: 'article';
  html: string;
  categories: { title: Title; exists: boolean }[];
  headings: Heading[];
  revision: { id: number; timestamp: string; isLatest: boolean; userName: string; comment: string };
  redirectTarget: Title | null;
  protectedLevel: string | null;
  /** Category pages: the member listing (HTML) and whether the category is hidden. */
  categoryListing?: string;
  hiddenCategory?: boolean;
  /** File pages: the file above the text, its history and usage below (HTML). */
  fileTop?: string;
  fileBottom?: string;
}

export interface MissingView extends ViewBase {
  kind: 'missing';
  canCreate: boolean;
  protectedLevel: string | null;
  categoryListing?: string;
  /** "This page has been deleted" notice with the deletion log (HTML). */
  deletedNotice?: string;
  fileTop?: string;
  fileBottom?: string;
}

export interface EditView extends ViewBase {
  kind: 'edit';
  text: string;
  summary: string;
  minor: boolean;
  canMinor: boolean;
  baseRevId: number;
  section: string;
  errors: PermissionError[];
  /** Messages shown above the form (e.g. "session lost"). */
  notices: string[];
  previewHtml?: string;
  /** Pages transcluded by the text ("Templates used on this page"). */
  templates?: { title: Title; exists: boolean }[];
  /** Preprocessor limit warnings for the preview. */
  warnings?: string[];
  diff?: DiffRow[];
  conflict?: { yourText: string };
  isNew: boolean;
  /** Turnstile widget HTML when the save needs a CAPTCHA. */
  captchaHtml?: string;
  /** "Watch this page" checkbox state; undefined for anonymous users. */
  watchThis?: boolean;
  oldid?: number;
  protectedLevel: string | null;
}

export interface HistoryView extends ViewBase {
  kind: 'history';
  rows: HistoryRow[];
  latestId: number;
  nextOffset: number | null;
  limit: number;
  /** Show "undo" links. */
  canUndo: boolean;
  /** "rollback N edits" link HTML for the latest revision. */
  rollback?: string;
}

export interface DiffView extends ViewBase {
  kind: 'diff';
  oldRev: RevisionRow | null;
  newRev: RevisionRow;
  rows: DiffRow[];
  prevId: number | null;
  nextId: number | null;
  latestId: number;
  renderedHtml: string | null;
  undoHref?: string;
  rollback?: string;
}

export interface ProtectView extends ViewBase {
  kind: 'protect';
  currentLevel: string;
  currentExpiry: string | null;
  /** Move protection level ('' = same as edit or none). */
  currentMoveLevel: string;
  notices: string[];
  logHtml: string;
}

export interface ChangeListView extends ViewBase {
  kind: 'changes';
  mode: 'recent' | 'contribs' | 'watchlist';
  /** Watchlist: number of watched pages (not counting talk pages). */
  watchCount?: number;
  rows: ChangeRow[];
  options: { days: number; limit: number; hideMinor: boolean; namespace: number | null; target?: string };
  targetIsAnon?: boolean;
  targetExists?: boolean;
  nextOffset: number | null;
  block?: BlockRow | null;
  /** Rollback link HTML by rev_id, for the user's current revisions (contributions). */
  rollback?: Record<number, string>;
}

export interface ListView extends ViewBase {
  kind: 'list';
  /** Intro HTML. */
  intro?: string;
  /** Pre-rendered HTML list items. */
  items: string[];
  columns?: boolean;
  /** HTML for a filter form above the list. */
  form?: FormSpec;
  next?: { href: string; label: string } | null;
  empty?: string;
  /** HTML shown after the list. */
  after?: string;
}

/** Generic forms (login, block, user rights, …) built from a field list. */
export interface FormField {
  type: 'text' | 'password' | 'email' | 'select' | 'checkbox' | 'checkboxes' | 'hidden' | 'textarea' | 'html' | 'file';
  name: string;
  label?: string;
  value?: string;
  options?: [string, string][];
  checked?: boolean;
  /** For 'checkboxes': [value, label, checked, disabled]. */
  boxes?: [string, string, boolean, boolean][];
  required?: boolean;
  autocomplete?: string;
  help?: string;
  html?: string;
  autofocus?: boolean;
  /** For 'file': accepted extensions/types. */
  accept?: string;
}

export interface FormSpec {
  method: 'get' | 'post';
  action: string;
  /** multipart/form-data for forms with a file field. */
  enctype?: 'multipart/form-data';
  fields: FormField[];
  submit: string;
  /** Fieldset legend. */
  legend?: string;
  inline?: boolean;
}

export interface FormView extends ViewBase {
  kind: 'form';
  intro?: string;
  errors: string[];
  success?: string;
  form: FormSpec | null;
  /** HTML shown after the form. */
  after?: string;
}

export interface MessageView extends ViewBase {
  kind: 'message';
  /** HTML body. */
  html: string;
  isError?: boolean;
}

export type View = ArticleView | MissingView | EditView | HistoryView | DiffView | ProtectView | ChangeListView | ListView | FormView | MessageView;

export function errorView(heading: string, message: string, status = 400, title: Title | null = null): MessageView {
  return { kind: 'message', heading, html: message, isError: true, status, title, action: 'other', noindex: true };
}
