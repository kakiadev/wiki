/**
 * Uploaded files (MediaWiki's LocalFile / FileRepo / Special:Upload / ImagePage).
 *
 * File contents live in the R2 bucket bound as FILES, under files/<sha-256>: each version is
 * stored once, and the same content uploaded twice is stored once. The D1 tables say which
 * content each name has: `image` (current version), `oldimage` (earlier versions) and
 * `filearchive` (versions of deleted files). Thumbnails are made by the Cloudflare Images binding
 * IMAGES when it is configured and cached in R2 under thumbs/<sha-256>/<width>; without it the
 * browser scales the original.
 *
 * Files are served from /images/<hash prefix>/<Name>: a URL names one version, so it can be
 * cached forever. /images/<Name> redirects to the current version.
 */
import type { APIContext } from 'astro';
import { Effect, Option } from 'effect';
import { afterEdit, updatePageLinks } from './actions';
import { logAbuse, pingLimiter, RATE_LIMIT_MESSAGE } from './antispam';
import { config } from './config';
import type { Ctx } from './context';
import { assertStatement, getActiveBlock, getOrCreateActor, getPage, guardedBatch, logStatement, saveRevision, type DB } from './db';
import { formatComment, link, specialPage, userToolLinks } from './format';
import { escapeAttr, escapeHtml } from './html';
import { Database } from './services/Database';
import { FileStore } from './services/FileStore';
import { features, runWiki } from './services/runtime';
import { Thumbnailer } from './services/Thumbnailer';
import { fileUrl, formatBytes, imageSrc, type FileInfo } from './media';
import { extensionOf, isVector, MIME_BY_EXTENSION, sniffImage, svgProblem } from './mediainfo';
import { formatTime, nowIso } from './time';
import { NS, Title } from './title';
import { can, describeBlock, editPermissionErrors, rightsFor } from './user';
import { errorView, type FormSpec, type FormView, type MessageView, type View } from './views';
import type { WikiEffect } from './services/layers';

/** Are uploads enabled (is the FILES bucket bound)? */
export function fileStore(): boolean {
  return features().uploads;
}

const objectKey = (hash: string) => `files/${hash}`;

function sha256Hex(bytes: Uint8Array<ArrayBuffer>) {
  return Effect.gen(function* () {
    const digest = yield* Effect.promise(() => crypto.subtle.digest('SHA-256', bytes));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  });
}

// ---- queries --------------------------------------------------------------------------------

export interface ImageRow {
  img_name: string;
  img_size: number;
  img_width: number;
  img_height: number;
  img_mime: string;
  img_description: string;
  img_actor: number;
  img_timestamp: string;
  img_hash: string;
}

const toInfo = (r: ImageRow): FileInfo => ({
  name: r.img_name,
  width: r.img_width,
  height: r.img_height,
  mime: r.img_mime,
  size: r.img_size,
  hash: r.img_hash,
});

export function getFile(name: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.first<ImageRow>('SELECT * FROM image WHERE img_name = ?', name);
  });
}

/** Current versions of the named files (DB keys), for the parser. */
export function getFiles(names: string[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const out = new Map<string, FileInfo>();
    for (let i = 0; i < names.length; i += 90) {
      const chunk = names.slice(i, i + 90);
      const results = yield* db.all<ImageRow>(`SELECT * FROM image WHERE img_name IN (${chunk.map(() => '?').join(', ')})`, ...chunk);
      for (const r of results) out.set(r.img_name, toInfo(r));
    }
    // Like MediaWiki, a file page that redirects (e.g. after a move) shows the target's file.
    const missing = names.filter((n) => !out.has(n));
    for (let i = 0; i < missing.length; i += 90) {
      const chunk = missing.slice(i, i + 90);
      const results = yield* db.all<ImageRow & { from_name: string }>(
        `SELECT page_title AS from_name, image.* FROM page JOIN redirect ON rd_from = page_id JOIN image ON img_name = rd_title
         WHERE page_namespace = ${NS.FILE} AND rd_namespace = ${NS.FILE} AND rd_interwiki = '' AND page_title IN (${chunk.map(() => '?').join(', ')})`,
        ...chunk,
      );
      for (const r of results) out.set(r.from_name, toInfo(r));
    }
    return out;
  });
}

interface VersionRow extends ImageRow {
  actor_name: string;
  actor_user: number | null;
  current: number;
}

/** Every version of a file, newest first. */
function getFileHistory(name: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<VersionRow>(
      `SELECT img_name, img_size, img_width, img_height, img_mime, img_description, img_actor, img_timestamp, img_hash, 1 AS current, actor_name, actor_user
         FROM image JOIN actor ON actor_id = img_actor WHERE img_name = ?
       UNION ALL
       SELECT oi_name, oi_size, oi_width, oi_height, oi_mime, oi_description, oi_actor, oi_timestamp, oi_hash, 0, actor_name, actor_user
         FROM oldimage JOIN actor ON actor_id = oi_actor WHERE oi_name = ?
       ORDER BY current DESC, img_timestamp DESC`,
      name,
      name,
    );
    return results;
  });
}

/** Other files whose current version has exactly this content. */
function getDuplicates(hash: string, except: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ img_name: string }>('SELECT img_name FROM image WHERE img_hash = ? AND img_name != ? LIMIT 20', hash, except);
    return results.map((r) => r.img_name);
  });
}

/** Pages that use the file (imagelinks). */
function getFileUsage(name: string, limit: number) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const results = yield* db.all<{ page_namespace: number; page_title: string }>(
      'SELECT page_namespace, page_title FROM imagelinks JOIN page ON page_id = il_from WHERE il_to = ? ORDER BY page_namespace, page_title LIMIT ?',
      name,
      limit,
    );
    return results.map((r) => Title.make(r.page_namespace, r.page_title));
  });
}

// ---- statements used by delete, undelete and move -------------------------------------------

const VERSION_COLS = 'name, size, width, height, mime, description, actor, timestamp, hash';
const cols = (prefix: string) =>
  VERSION_COLS.split(', ')
    .map((c) => `${prefix}_${c}`)
    .join(', ');

/** Touch pages that show the file, so they re-render with (or without) it. */
function touchUsersStatement(db: DB, name: string): D1PreparedStatement {
  return db.prepare('UPDATE page SET page_touched = ? WHERE page_id IN (SELECT il_from FROM imagelinks WHERE il_to = ?)', nowIso(), name);
}

/** Deleting a file page: every version of the file goes to the file archive. */
export function archiveFileStatements(db: DB, name: string): D1PreparedStatement[] {
  const now = nowIso();
  return [
    db.prepare(
      `INSERT INTO filearchive (${cols('fa')}, fa_current, fa_deleted_timestamp) SELECT ${cols('img')}, 1, ? FROM image WHERE img_name = ?`,
      now,
      name,
    ),
    db.prepare(
      `INSERT INTO filearchive (${cols('fa')}, fa_current, fa_deleted_timestamp) SELECT ${cols('oi')}, 0, ? FROM oldimage WHERE oi_name = ?`,
      now,
      name,
    ),
    db.prepare('DELETE FROM image WHERE img_name = ?', name),
    db.prepare('DELETE FROM oldimage WHERE oi_name = ?', name),
  ];
}

/** Undeleting a file page: its archived versions come back, unless a new file took the name. */
export function restoreFileStatements(db: DB, name: string): D1PreparedStatement[] {
  const free = 'NOT EXISTS (SELECT 1 FROM image WHERE img_name = ?)';
  const latest = 'SELECT fa_id FROM filearchive WHERE fa_name = ? ORDER BY fa_current DESC, fa_timestamp DESC, fa_id DESC LIMIT 1';
  return [
    db.prepare(
      `INSERT INTO oldimage (${cols('oi')}) SELECT ${cols('fa')} FROM filearchive WHERE fa_name = ? AND fa_id != (${latest}) AND ${free}`,
      name,
      name,
      name,
    ),
    db.prepare(`INSERT INTO image (${cols('img')}) SELECT ${cols('fa')} FROM filearchive WHERE fa_id = (${latest}) AND ${free}`, name, name),
    // Once restored, the name is taken by these versions: clear the archive.
    db.prepare('DELETE FROM filearchive WHERE fa_name = ? AND EXISTS (SELECT 1 FROM image WHERE img_name = ?)', name, name),
    touchUsersStatement(db, name),
  ];
}

/** Moving a file page renames the file (the stored content doesn't change). */
export function moveFileStatements(db: DB, from: string, to: string): D1PreparedStatement[] {
  return [
    db.prepare('UPDATE image SET img_name = ? WHERE img_name = ?', to, from),
    db.prepare('UPDATE oldimage SET oi_name = ? WHERE oi_name = ?', to, from),
    touchUsersStatement(db, from),
    touchUsersStatement(db, to),
  ];
}

/** Why a file page can't be moved to `to` (MediaWiki's file-specific move checks), or null. */
export function fileMoveProblem(from: Title, to: Title, deletingTarget: boolean) {
  return Effect.gen(function* () {
    const file = Option.getOrNull(yield* getFile(from.dbKey));
    if (file) {
      const ext = extensionOf(to.dbKey);
      if (MIME_BY_EXTENSION[ext] !== file.img_mime)
        return `The new file name must keep a file extension that matches the file's type (${escapeHtml(file.img_mime)}).`;
      if (to.dbKey.includes('/')) return 'File names cannot contain "/".';
    }
    if (!deletingTarget && Option.getOrNull(yield* getFile(to.dbKey))) return 'A file with the new name already exists.';
    return null;
  });
}

// ---- serving --------------------------------------------------------------------------------

function fileHeaders(mime: string, name: string, hash: string, isPublic: boolean): Headers {
  return new Headers({
    'Content-Type': mime,
    'Cache-Control': `${isPublic ? 'public' : 'private'}, max-age=31536000, immutable`,
    ETag: `"${hash}"`,
    // Opened directly, a file is never a page: no scripts, no requests to anywhere.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
}

const textResponse = (body: string, status: number) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=UTF-8' } });

/** GET /images/… */
export function serveFile(context: APIContext): Promise<Response> {
  return runWiki(
    serveFileEffect(context).pipe(
      Effect.catchTags({
        DatabaseError: (e) => Effect.logError('serving a file failed', e.operation, e.cause).pipe(Effect.as(textResponse('Internal error', 500))),
        StorageError: (e) => Effect.logError('serving a file failed', e.operation, e.key, e.cause).pipe(Effect.as(textResponse('Internal error', 500))),
      }),
    ),
  );
}

const serveFileEffect = (context: APIContext) =>
  Effect.gen(function* () {
    const notFound = textResponse('File not found', 404);
    if (!can(context.locals.user, 'read')) return textResponse('Login required', 403);
    const store = yield* FileStore;
    if (!store.enabled) return notFound;
    const db = yield* Database;
    let parts: string[];
    try {
      parts = context.url.pathname
        .slice(config.uploadPath.length + 1)
        .split('/')
        .map(decodeURIComponent);
    } catch {
      return notFound;
    }

    // /images/Name → the current version.
    if (parts.length === 1) {
      const t = Title.newFromText(parts[0], NS.FILE);
      if (!t || t.ns !== NS.FILE) return notFound;
      const file = yield* db.first<ImageRow>('SELECT * FROM image WHERE img_name = ?', t.dbKey);
      return Option.match(file, {
        onNone: () => notFound,
        onSome: (f) => context.redirect(fileUrl({ name: f.img_name, hash: f.img_hash }), 302),
      });
    }

    let width = 0;
    let prefix: string;
    let name: string;
    if (parts.length === 3 && parts[0] === 'thumb') {
      const m = /^(\d+)px-(.+)$/.exec(parts[2]);
      if (!m) return notFound;
      width = Number(m[1]);
      [prefix, name] = [parts[1], m[2]];
    } else if (parts.length === 2) {
      [prefix, name] = parts;
    } else return notFound;
    if (!/^[0-9a-f]{16}$/.test(prefix)) return notFound;

    // Only versions of existing files are served, not deleted ones.
    const found = yield* db.first<{ hash: string; mime: string; width: number }>(
      `SELECT img_hash AS hash, img_mime AS mime, img_width AS width FROM image WHERE img_name = ?1 AND substr(img_hash, 1, 16) = ?2
       UNION ALL SELECT oi_hash, oi_mime, oi_width FROM oldimage WHERE oi_name = ?1 AND substr(oi_hash, 1, 16) = ?2 LIMIT 1`,
      name,
      prefix,
    );
    if (Option.isNone(found)) return notFound;
    const version = found.value;

    // Private wikis (no read right for everyone) must not let shared caches keep files.
    const isPublic = rightsFor(['*']).has('read');
    const headers = fileHeaders(version.mime, name, version.hash, isPublic);
    if (context.request.headers.get('If-None-Match') === `"${version.hash}"`) return new Response(null, { status: 304, headers });

    if (width) {
      if (width >= version.width || isVector(version.mime)) return context.redirect(fileUrl({ name, hash: version.hash }), 302);
      const thumb = yield* thumbnail(version.hash, version.mime, width);
      if (Option.isSome(thumb)) {
        headers.set('Content-Type', thumb.value.contentType);
        return new Response(thumb.value.body, { headers });
      }
      // No resizing available: the browser scales the original.
    }
    const object = yield* store.get(objectKey(version.hash));
    if (Option.isNone(object)) return notFound;
    headers.set('Content-Length', String(object.value.size));
    return new Response(object.value.body, { headers });
  });

/**
 * A scaled version from the R2 thumbnail cache, or made with the Images binding and cached.
 * None if resizing isn't available or fails; the browser then scales the original.
 */
const thumbnail = (hash: string, mime: string, width: number) =>
  Effect.gen(function* () {
    const store = yield* FileStore;
    const thumbnailer = yield* Thumbnailer;
    if (!thumbnailer.enabled) return Option.none<{ body: ReadableStream | ArrayBuffer; contentType: string }>();
    const key = `thumbs/${hash}/${width}`;
    const cached = yield* store.get(key);
    if (Option.isSome(cached)) return Option.some({ body: cached.value.body, contentType: cached.value.httpMetadata?.contentType ?? mime });
    const original = yield* store.get(objectKey(hash));
    if (Option.isNone(original)) return Option.none();
    const made = yield* thumbnailer.resize(original.value.body, mime, width);
    if (Option.isNone(made)) return Option.none();
    yield* store.put(key, made.value.data, { httpMetadata: { contentType: made.value.contentType } });
    return Option.some({ body: made.value.data as ReadableStream | ArrayBuffer, contentType: made.value.contentType });
  }).pipe(
    Effect.catchTags({
      ImageError: (e) => Effect.logError('thumbnail failed', hash, width, e.cause).pipe(Effect.as(Option.none())),
      StorageError: (e) => Effect.logError('thumbnail failed', hash, width, e.cause).pipe(Effect.as(Option.none())),
    }),
  );

// ---- file description pages -----------------------------------------------------------------

/** Fit inside a box without enlarging. */
function fit(w: number, h: number, maxW: number, maxH: number): { width: number; height: number } {
  if (!w || !h) return { width: Math.min(maxW, w || maxW), height: 0 };
  const scale = Math.min(1, maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function imgTag(f: FileInfo, size: { width: number; height: number }, alt: string): string {
  return `<img alt="${escapeAttr(alt)}" src="${escapeAttr(imageSrc(f, size.width))}" decoding="async" width="${size.width}"${size.height ? ` height="${size.height}"` : ''}>`;
}

const dims = (w: number, h: number) => `${w.toLocaleString('en-US')} × ${h.toLocaleString('en-US')}`;

/** The file itself above a file page's text, and its history and usage below. */
export function filePageSections(ctx: Ctx, title: Title): WikiEffect<{ fileTop: string; fileBottom: string }> {
  return Effect.gen(function* () {
    const history = yield* getFileHistory(title.dbKey);
    const current = history.find((v) => v.current);
    const canUpload = !!fileStore() && can(ctx.user, 'upload');
    const uploadHref = specialPage('Upload').url({ wpDestFile: title.text });

    let fileTop: string;
    if (current) {
      const f = toInfo(current);
      const preview = fit(f.width, f.height, 800, 600);
      const original = fileUrl(f);
      const meta = `file size: ${formatBytes(f.size)}, MIME type: ${escapeHtml(f.mime)}`;
      const info =
        preview.width < f.width
          ? `Size of this preview: ${dims(preview.width, preview.height)} pixels. <a href="${escapeAttr(original)}">Original file</a> (${dims(f.width, f.height)} pixels, ${meta})`
          : `<a href="${escapeAttr(original)}">${escapeHtml(title.text)}</a> (${dims(f.width, f.height)} pixels, ${meta})`;
      fileTop = `<div class="fullImageLink" id="file"><a href="${escapeAttr(original)}">${imgTag(f, preview, title.prefixedText)}</a><div class="mw-filepage-resolutioninfo">${info}</div></div>`;
    } else {
      fileTop = `<div class="mw-filepage-missing"><p>No file by this name exists${canUpload ? `, but you can <a href="${escapeAttr(uploadHref)}">upload it</a>` : ''}.</p></div>`;
    }

    let fileBottom = '';
    if (history.length) {
      const rows = history.map((v) => {
        const f = toInfo(v);
        const thumb = fit(f.width, f.height, 120, 120);
        return (
          `<tr${v.current ? ' class="filehistory-selected"' : ''}><td>${v.current ? 'current' : ''}</td>` +
          `<td><a href="${escapeAttr(fileUrl(f))}">${escapeHtml(formatTime(v.img_timestamp))}</a></td>` +
          `<td><a href="${escapeAttr(fileUrl(f))}">${imgTag(f, thumb, `Thumbnail for version as of ${formatTime(v.img_timestamp)}`)}</a></td>` +
          `<td>${dims(f.width, f.height)} <span class="mw-filehistory-size">(${formatBytes(f.size)})</span></td>` +
          `<td>${userToolLinks(v.actor_name, !v.actor_user)}</td>` +
          `<td>${v.img_description ? `<span class="comment">${formatComment(v.img_description)}</span>` : ''}</td></tr>`
        );
      });
      fileBottom +=
        `<h2 id="filehistory">File history</h2><p>Click on a date/time to view the file as it appeared at that time.</p>` +
        `<table class="wikitable filehistory"><tr><th></th><th>Date/Time</th><th>Thumbnail</th><th>Dimensions</th><th>User</th><th>Comment</th></tr>${rows.join('')}</table>`;
      if (canUpload && can(ctx.user, 'reupload'))
        fileBottom += `<p class="mw-upload-newversion"><a href="${escapeAttr(uploadHref)}">Upload a new version of this file</a></p>`;
    }
    const usage = yield* getFileUsage(title.dbKey, 101);
    fileBottom += `<h2 id="filelinks">File usage</h2>`;
    fileBottom += usage.length
      ? `<p>The following ${usage.length > 100 ? 'first 100 pages use' : usage.length === 1 ? 'page uses' : `${usage.length} pages use`} this file:</p><ul class="mw-imagepage-linkstoimage">${usage
          .slice(0, 100)
          .map((t) => `<li>${link(t)}</li>`)
          .join('')}</ul>`
      : '<p>There are no pages that use this file.</p>';
    return { fileTop, fileBottom };
  });
}

// ---- Special:Upload -------------------------------------------------------------------------

/** MediaWiki turns characters that are illegal in file names into hyphens. */
function cleanFileName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[:/\\#<>[\]|{}]/g, '-')
    .trim();
}

function uploadForm(dest: string, description: string, watch: boolean, withIgnore: boolean): FormSpec {
  const types = config.fileExtensions.join(', ');
  return {
    method: 'post',
    action: specialPage('Upload').url(),
    enctype: 'multipart/form-data',
    submit: 'Upload file',
    fields: [
      {
        type: 'file',
        name: 'wpUploadFile',
        label: 'Source file',
        required: true,
        accept: config.fileExtensions.map((e) => '.' + e).join(','),
        help: `Permitted file types: ${types}. Maximum file size: ${formatBytes(config.maxUploadSize)}.`,
      },
      { type: 'text', name: 'wpDestFile', label: 'Destination filename', value: dest, help: 'Leave empty to keep the name of the file you choose.' },
      {
        type: 'textarea',
        name: 'wpUploadDescription',
        label: 'Summary',
        value: description,
        help: 'For a new file, this becomes the text of its description page.',
      },
      { type: 'checkbox', name: 'wpWatchthis', label: 'Watch this file', checked: watch },
      ...(withIgnore ? [{ type: 'checkbox' as const, name: 'wpIgnoreWarning', label: 'Ignore any warnings', checked: true }] : []),
    ],
  };
}

/** Special:Upload */
export function uploadSpecial(ctx: Ctx): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const self = specialPage('Upload');
    if (!fileStore()) {
      return errorView(
        'Uploads disabled',
        'File uploads are not enabled on this wiki: no R2 bucket is bound as <code>FILES</code>. See the README for how to enable them.',
        503,
        self,
      );
    }
    if (ctx.user.isAnon) {
      return errorView(
        'Login required',
        `You need to <a href="${escapeAttr(specialPage('UserLogin').url({ returnto: 'Special:Upload' }))}">log in</a> to upload files.`,
        401,
        self,
      );
    }
    if (!can(ctx.user, 'upload')) {
      return errorView(
        'Permission error',
        'You do not have permission to upload files. Uploading is open to autoconfirmed users (accounts that are a few days old and have made a few edits).',
        403,
        self,
      );
    }
    const block = Option.getOrNull(yield* getActiveBlock(ctx.user.id, ctx.user.ip));
    if (block) return errorView('You are blocked', escapeHtml(describeBlock(block)), 403, self);

    const dest = (ctx.param('wpDestFile') ?? '').trim();
    const description = ctx.param('wpUploadDescription') ?? '';
    const watch = ctx.isPost ? ctx.param('wpWatchthis') === '1' : true;
    const intro = '<p>Use the form below to upload files. Uploaded files can be used on pages with <code>[[File:Name.png|thumb|Caption]]</code>.</p>';
    const view = (errors: string[], extra: Partial<FormView> = {}): FormView => ({
      kind: 'form',
      heading: 'Upload file',
      title: self,
      action: 'special',
      noindex: true,
      intro,
      errors,
      form: uploadForm(dest, description, watch, false),
      ...extra,
    });
    if (!ctx.isPost) return view([]);
    if (!ctx.tokenOk()) return view(['Sorry, we could not process your upload because of a loss of session data. Please try again.']);

    const upload = ctx.form?.get('wpUploadFile');
    if (!(upload instanceof File) || upload.size === 0) return view(['The file you submitted was empty, or no file was chosen.']);
    if (upload.size > config.maxUploadSize)
      return view([`The file is ${formatBytes(upload.size)}, more than the maximum of ${formatBytes(config.maxUploadSize)}.`]);

    const name = cleanFileName(dest || upload.name);
    const title = Title.newFromText(`File:${name}`);
    if (!title || title.ns !== NS.FILE || title.fragment || title.dbKey.includes('/') || !title.canExist)
      return view(['The file name is not valid. Please choose another one.']);
    const ext = extensionOf(title.dbKey);
    if (!ext) return view(['The file name needs an extension, such as ".png".']);
    if (!config.fileExtensions.includes(ext))
      return view([`".${ext}" is not a permitted file type. Permitted file types: ${config.fileExtensions.join(', ')}.`]);

    const bytes = new Uint8Array(yield* Effect.promise(() => upload.arrayBuffer()));
    const info = sniffImage(bytes);
    if (!info) return view(['The file is not a supported image, or its contents are corrupt.']);
    if (MIME_BY_EXTENSION[ext] !== info.mime) return view([`The file extension ".${ext}" does not match the type of the file's contents (${info.mime}).`]);
    if (isVector(info.mime)) {
      const problem = svgProblem(new TextDecoder().decode(bytes));
      if (problem) {
        yield* logAbuse(ctx, 'upload', title, 'svgscript', problem);
        return view([`This file contains code that might be run by a web browser (${problem}), so it cannot be uploaded.`]);
      }
    }

    const page = Option.getOrNull(yield* getPage(title));
    const permission = yield* editPermissionErrors(ctx.user, title, page);
    if (permission.length) return view([...new Set(permission.map((e) => e.message))]);
    const current = Option.getOrNull(yield* getFile(title.dbKey));
    if (current && !can(ctx.user, 'reupload')) return view(['You do not have permission to overwrite an existing file.']);
    const hash = yield* sha256Hex(bytes);
    if (current?.img_hash === hash) return view([`This is an exact duplicate of the current version of ${title.prefixedText}.`]);

    // Warnings the uploader can override (MediaWiki's UploadBase::checkWarnings).
    if (ctx.param('wpIgnoreWarning') !== '1') {
      const warnings: string[] = [];
      if (current) warnings.push(`A file with this name already exists. Please check ${link(title)} if you are not sure whether you want to replace it.`);
      const dupes = yield* getDuplicates(hash, title.dbKey);
      if (dupes.length) warnings.push(`This file is a duplicate of: ${dupes.map((n) => link(Title.make(NS.FILE, n))).join(', ')}.`);
      const archived = Option.getOrNull(yield* db.first('SELECT 1 FROM filearchive WHERE fa_name = ? LIMIT 1', title.dbKey));
      if (archived && !current)
        warnings.push(
          `A file with this name was deleted before. Check the ${link(specialPage('Log', 'delete'), 'deletion log', { page: title.prefixedText })} before uploading it again.`,
        );
      if (warnings.length) {
        return view([], {
          heading: 'Upload warning',
          intro: `<div class="cdx-message cdx-message--block cdx-message--warning"><span class="cdx-message__icon"></span><div class="cdx-message__content"><ul>${warnings.map((w) => `<li>${w}</li>`).join('')}</ul><p>Choose the file again and keep "Ignore any warnings" ticked to upload it anyway.</p></div></div>`,
          form: uploadForm(title.text, description, watch, true),
        });
      }
    }
    if (yield* pingLimiter(ctx, 'upload', title)) return view([RATE_LIMIT_MESSAGE], { status: 429 });

    // Store the content (once per distinct content), then record the version.
    const key = objectKey(hash);
    yield* Effect.gen(function* () {
      const store = yield* FileStore;
      if (!(yield* store.exists(key))) yield* store.put(key, bytes, { httpMetadata: { contentType: info.mime }, sha256: hash });
    });

    const actorId = yield* getOrCreateActor(ctx.user.id, ctx.user.name);
    const now = nowIso();
    const comment = description.trim().replace(/\s+/g, ' ').slice(0, 500);
    const dbKey = title.dbKey;
    const stmts: D1PreparedStatement[] = [
      current
        ? assertStatement(
            db,
            'EXISTS (SELECT 1 FROM image WHERE img_name = ? AND img_hash = ? AND img_timestamp = ?)',
            dbKey,
            current.img_hash,
            current.img_timestamp,
          )
        : assertStatement(db, 'NOT EXISTS (SELECT 1 FROM image WHERE img_name = ?)', dbKey),
      db.prepare(`INSERT INTO oldimage (${cols('oi')}) SELECT ${cols('img')} FROM image WHERE img_name = ?`, dbKey),
      db.prepare(
        `INSERT OR REPLACE INTO image (${cols('img')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        dbKey,
        bytes.length,
        info.width,
        info.height,
        info.mime,
        comment,
        actorId,
        now,
        hash,
      ),
      logStatement(db, {
        type: 'upload',
        action: current ? 'overwrite' : 'upload',
        actorId,
        title,
        comment,
        params: { hash, size: bytes.length, width: info.width, height: info.height },
      }),
      touchUsersStatement(db, dbKey),
    ];
    if (page) {
      // A null revision records the new version in the page history, like MediaWiki.
      const summary = `Uploaded a new version of [[${title.prefixedText}]]${comment ? ': ' + comment : ''}`.slice(0, 500);
      stmts.push(
        db.prepare(
          `INSERT INTO revision (rev_page, rev_actor, rev_timestamp, rev_comment, rev_minor_edit, rev_len, rev_parent_id, rev_sha1, rev_content)
           SELECT rev_page, ?, ?, ?, 0, rev_len, rev_id, rev_sha1, rev_content FROM revision WHERE rev_id = (SELECT page_latest FROM page WHERE page_id = ?)`,
          actorId,
          now,
          summary,
          page.page_id,
        ),
        db.prepare(
          'UPDATE page SET page_latest = (SELECT max(rev_id) FROM revision WHERE rev_page = page_id), page_touched = ? WHERE page_id = ?',
          now,
          page.page_id,
        ),
      );
    }
    const stored = yield* guardedBatch(stmts).pipe(
      Effect.as(true),
      Effect.catchTag('ConcurrentChange', () => Effect.succeed(false)),
    );
    if (!stored) return view(['Someone else uploaded a version of this file at the same time. Please check the file page and try again.']);

    if (!page) {
      const result = yield* saveRevision({
        title,
        text: description,
        summary: comment || `Uploaded ${title.prefixedText}`,
        minor: false,
        actorId,
        userId: ctx.user.id,
        baseRevId: 0,
        isRedirect: false,
      }).pipe(Effect.catchTag('EditConflict', () => Effect.succeed(null)));
      // A conflict means someone created the description page at the same moment: keep theirs.
      if (result?.status === 'saved') {
        yield* updatePageLinks(ctx, title, result.pageId, result.revId, description, { created: true });
        yield* afterEdit(ctx, title, result.revId, watch);
      }
    } else {
      const updated = Option.getOrNull(yield* getPage(title));
      if (updated) yield* afterEdit(ctx, title, updated.page_latest, watch);
    }
    return ctx.redirect(title.url(), 303);
  });
}

// ---- Special:ListFiles, Special:FilePath -----------------------------------------------------

export function listFilesSpecial(ctx: Ctx): WikiEffect<MessageView> {
  return Effect.gen(function* () {
    const db = yield* Database;
    const limit = 50;
    const before = ctx.param('offset') ?? '';
    const results = yield* db.all<ImageRow & { actor_name: string; actor_user: number | null }>(
      `SELECT image.*, actor_name, actor_user FROM image JOIN actor ON actor_id = img_actor
       WHERE ? = '' OR img_timestamp < ? ORDER BY img_timestamp DESC LIMIT ?`,
      before,
      before,
      limit + 1,
    );
    const rows = results.slice(0, limit).map((r) => {
      const f = toInfo(r);
      const t = Title.make(NS.FILE, r.img_name);
      return (
        `<tr><td>${escapeHtml(formatTime(r.img_timestamp))}</td><td>${link(t, t.text)} (<a href="${escapeAttr(fileUrl(f))}">file</a>)</td>` +
        `<td><a href="${escapeAttr(t.url())}">${imgTag(f, fit(f.width, f.height, 180, 180), t.text)}</a></td>` +
        `<td>${formatBytes(f.size)}</td><td>${userToolLinks(r.actor_name, !r.actor_user)}</td>` +
        `<td>${r.img_description ? `<span class="comment">${formatComment(r.img_description)}</span>` : ''}</td></tr>`
      );
    });
    const next =
      results.length > limit
        ? `<p class="mw-nextlink-wrap">${link(specialPage('ListFiles'), 'Older files', { offset: results[limit - 1].img_timestamp })}</p>`
        : '';
    const html = rows.length
      ? `<table class="wikitable mw-listfiles"><tr><th>Date</th><th>Name</th><th>Thumbnail</th><th>Size</th><th>User</th><th>Description</th></tr>${rows.join('')}</table>${next}`
      : `<p>No files have been uploaded yet.${fileStore() && can(ctx.user, 'upload') ? ` ${link(specialPage('Upload'), 'Upload a file')}.` : ''}</p>`;
    return { kind: 'message', heading: 'File list', title: specialPage('ListFiles'), action: 'special', html };
  });
}

export function filePathSpecial(ctx: Ctx, sub: string): WikiEffect<View | Response> {
  return Effect.gen(function* () {
    const name = sub || ctx.param('file') || '';
    const t = name ? Title.newFromText(name, NS.FILE) : null;
    const file = t && t.ns === NS.FILE ? Option.getOrNull(yield* getFile(t.dbKey)) : null;
    if (file) return ctx.redirect(fileUrl({ name: file.img_name, hash: file.img_hash }));
    return errorView('No such file', `The file "${escapeHtml(name)}" does not exist.`, 404, specialPage('FilePath'));
  });
}
