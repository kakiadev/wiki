/**
 * Images in wikitext: the options of [[File:Name.png|thumb|left|200px|alt=…|Caption]] and the
 * HTML MediaWiki's parser produces for them (the <figure>/<span typeof="mw:File…"> structure of
 * MediaWiki 1.40+), plus the URLs files and thumbnails are served from (see files.ts).
 */
import { config } from './config';
import { escapeAttr, escapeHtml } from './html';
import { isVector } from './mediainfo';
import { NS, Title } from './title';

const uploadUrl = (title: Title) => Title.make(NS.SPECIAL, 'Upload').url({ wpDestFile: title.text });

/** What the parser needs to know about an uploaded file. */
export interface FileInfo {
  /** DB key, without the namespace. */
  name: string;
  width: number;
  height: number;
  mime: string;
  size: number;
  /** Hex SHA-256 of the content; it names the stored object. */
  hash: string;
}

/** The part of the hash used in URLs: enough to tell a file's versions apart. */
export function urlHash(hash: string): string {
  return hash.slice(0, 16);
}

function encodeName(name: string): string {
  return encodeURIComponent(name).replace(/%2C/g, ',').replace(/%3A/g, ':');
}

/** URL of the original file (a version: the URL never changes meaning, so it can be cached forever). */
export function fileUrl(f: Pick<FileInfo, 'name' | 'hash'>): string {
  return `${config.uploadPath}/${urlHash(f.hash)}/${encodeName(f.name)}`;
}

/** URL of the file scaled to `width` pixels (the original for vector images and when not smaller). */
export function imageSrc(f: FileInfo, width: number): string {
  if (isVector(f.mime) || !f.width || width >= f.width) return fileUrl(f);
  return `${config.uploadPath}/thumb/${urlHash(f.hash)}/${width}px-${encodeName(f.name)}`;
}

/** srcset with 1.5× and 2× versions for high-density screens, when the original is big enough. */
function srcset(f: FileInfo, width: number): string {
  if (isVector(f.mime) || !f.width) return '';
  const parts: string[] = [];
  for (const factor of [1.5, 2]) {
    const w = Math.round(width * factor);
    if (w > f.width) {
      if (width < f.width) parts.push(`${fileUrl(f)} ${factor}x`);
      break;
    }
    parts.push(`${imageSrc(f, w)} ${factor}x`);
  }
  return parts.join(', ');
}

export interface ImageOptions {
  type: 'thumb' | 'frame' | 'frameless' | null;
  border: boolean;
  halign: 'left' | 'right' | 'center' | 'none' | null;
  valign: string | null;
  width: number | null;
  height: number | null;
  /** upright factor (thumbs without an explicit size). */
  upright: number | null;
  /** link= target: null for the default (the file page), '' for no link. */
  link: string | null;
  alt: string | null;
  cls: string;
  /** The caption: the last parameter that isn't an option. */
  caption: string;
}

const VALIGN = new Set(['baseline', 'middle', 'sub', 'super', 'text-top', 'text-bottom', 'top', 'bottom']);

/** Parse the parameters after the file name. */
export function parseImageOptions(parts: string[]): ImageOptions {
  const o: ImageOptions = { type: null, border: false, halign: null, valign: null, width: null, height: null, upright: null, link: null, alt: null, cls: '', caption: '' };
  for (const raw of parts) {
    const p = raw.trim();
    const lower = p.toLowerCase();
    let m: RegExpExecArray | null;
    if (lower === 'thumb' || lower === 'thumbnail') o.type = 'thumb';
    else if (lower === 'frame' || lower === 'framed') o.type = 'frame';
    else if (lower === 'frameless') o.type = 'frameless';
    else if (lower === 'border') o.border = true;
    else if (lower === 'left' || lower === 'right' || lower === 'center' || lower === 'none') o.halign = lower;
    else if (lower === 'centre') o.halign = 'center';
    else if (VALIGN.has(lower)) o.valign = lower;
    else if ((m = /^upright(?:\s*=?\s*([\d.]+))?$/i.exec(p))) o.upright = m[1] ? parseFloat(m[1]) || 0.75 : 0.75;
    else if ((m = /^(\d*)(?:x(\d+))?\s*px$/i.exec(p)) && (m[1] || m[2])) {
      o.width = m[1] ? Number(m[1]) || null : null;
      o.height = m[2] ? Number(m[2]) || null : null;
    } else if ((m = /^link=([\s\S]*)$/i.exec(p))) o.link = m[1].trim();
    else if ((m = /^alt=([\s\S]*)$/i.exec(p))) o.alt = m[1];
    else if ((m = /^class=([\s\S]*)$/i.exec(p))) o.cls = m[1].replace(/[^\w\s-]/g, '').trim();
    else if (/^(?:page|lang|lossy|thumbnail|thumb|manualthumb)=/i.test(p)) {
      // Options for media types (or features) this wiki doesn't support; ignored.
    } else o.caption = raw;
  }
  return o;
}

/** The size an image is shown at (MediaWiki never enlarges raster images). */
export function displaySize(file: FileInfo | null, o: ImageOptions, defaultWidth = config.thumbWidth): { width: number; height: number } {
  const fw = file?.width ?? 0;
  const fh = file?.height ?? 0;
  if (o.type === 'frame' && fw) return { width: fw, height: fh };
  let width = o.width;
  const height = o.height;
  if (width === null && height === null) {
    if (o.type === 'thumb' || o.type === 'frameless' || !fw) {
      width = o.upright ? Math.round((defaultWidth * o.upright) / 10) * 10 || defaultWidth : defaultWidth;
    } else {
      return { width: fw, height: fh };
    }
  }
  if (!fw || !fh) return { width: width ?? defaultWidth, height: 0 };
  if (height !== null && (width === null || (fw * height) / fh < width)) width = Math.round((fw * height) / fh);
  if (!isVector(file!.mime) && width! > fw) width = fw;
  width = Math.max(1, width!);
  return { width, height: Math.max(1, Math.round((fh * width) / fw)) };
}

export interface ImageRender {
  title: Title;
  file: FileInfo | null;
  options: ImageOptions;
  /** Caption HTML (parsed inline wikitext). */
  captionHtml: string;
  /** Caption as plain text, for alt and title attributes. */
  captionText: string;
  /** For link=: the opening and closing tags of the link, or null for the default (file page). */
  link: { open: string; close: string } | null;
}

/** The HTML for one [[File:…]] use. */
export function renderImage(r: ImageRender): string {
  const { title, file, options: o } = r;
  const framed = o.type === 'thumb' || o.type === 'frame';
  const block = framed || o.halign !== null;
  const typeOf = `mw:File${o.type === 'thumb' ? '/Thumb' : o.type === 'frame' ? '/Frame' : o.type === 'frameless' ? '/Frameless' : ''}`;
  const classes: string[] = [];
  if (o.halign) classes.push(`mw-halign-${o.halign}`);
  else if (framed) classes.push('mw-default-size');
  if (!block && o.valign) classes.push(`mw-valign-${o.valign}`);
  if (o.border) classes.push('mw-image-border');
  if (o.cls) classes.push(...o.cls.split(/\s+/));
  const classAttr = classes.length ? ` class="${escapeAttr(classes.join(' '))}"` : '';
  const caption = framed ? r.captionHtml.trim() : '';

  let inner: string;
  if (!file) {
    // A missing file links to the upload form.
    const href = uploadUrl(title);
    const size = displaySize(null, o);
    inner = `<a href="${escapeAttr(href)}" class="new" title="${escapeAttr(title.prefixedText)}"><span class="mw-file-element mw-broken-media" data-width="${size.width}">${escapeHtml(title.prefixedText)}</span></a>`;
    const tag = block ? 'figure' : 'span';
    return `<${tag}${classAttr} typeof="mw:Error ${typeOf}">${inner}${block ? `<figcaption>${caption}</figcaption>` : ''}</${tag}>`;
  }

  const size = displaySize(file, o);
  const alt = o.alt ?? (framed ? '' : r.captionText);
  const set = srcset(file, size.width);
  const img =
    `<img alt="${escapeAttr(alt)}" src="${escapeAttr(imageSrc(file, size.width))}" decoding="async" width="${size.width}"` +
    (size.height ? ` height="${size.height}"` : '') +
    (set ? ` srcset="${escapeAttr(set)}"` : '') +
    ` class="mw-file-element">`;
  if (r.link) inner = r.link.open + img + r.link.close;
  else {
    const titleAttr = !framed && r.captionText ? ` title="${escapeAttr(r.captionText)}"` : '';
    inner = `<a href="${escapeAttr(title.url())}" class="mw-file-description"${titleAttr}>${img}</a>`;
  }
  if (!block) return `<span${classAttr} typeof="${typeOf}">${inner}</span>`;
  return `<figure${classAttr} typeof="${typeOf}">${inner}<figcaption>${caption}</figcaption></figure>`;
}

/** [[Media:Name.png|label]]: a direct link to the file. */
export function renderMediaLink(title: Title, file: FileInfo | null, labelHtml: string): string {
  if (!file) {
    return `<a href="${escapeAttr(uploadUrl(title))}" class="new" title="${escapeAttr(title.text)}">${labelHtml}</a>`;
  }
  return `<a href="${escapeAttr(fileUrl(file))}" class="internal" title="${escapeAttr(title.text)}">${labelHtml}</a>`;
}

/** "120 KB" style sizes. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${+(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MB`;
}
