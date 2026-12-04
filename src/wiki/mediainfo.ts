/**
 * What an uploaded file really is, read from its bytes rather than trusted from the browser:
 * the type and pixel size of PNG, GIF, JPEG, WebP and SVG files, and the SVG safety check
 * (MediaWiki's UploadBase::detectScriptInSvg). Pure functions, so they can be unit tested.
 */

export interface MediaInfo {
  mime: string;
  width: number;
  height: number;
}

/** Permitted extensions and the type each must contain ($wgFileExtensions). */
export const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** The lower-case extension of a file name, or ''. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isVector(mime: string): boolean {
  return mime === 'image/svg+xml';
}

function ascii(b: Uint8Array, start: number, len: number): string {
  return String.fromCharCode(...b.subarray(start, start + len));
}

function be16(b: Uint8Array, i: number): number {
  return (b[i] << 8) | b[i + 1];
}
function be32(b: Uint8Array, i: number): number {
  return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
}
function le16(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8);
}
function le24(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
}

function png(b: Uint8Array): MediaInfo | null {
  if (b.length < 24 || be32(b, 0) !== 0x89504e47 || be32(b, 4) !== 0x0d0a1a0a || ascii(b, 12, 4) !== 'IHDR') return null;
  return { mime: 'image/png', width: be32(b, 16), height: be32(b, 20) };
}

function gif(b: Uint8Array): MediaInfo | null {
  if (b.length < 10 || !/^GIF8[79]a$/.test(ascii(b, 0, 6))) return null;
  return { mime: 'image/gif', width: le16(b, 6), height: le16(b, 8) };
}

function jpeg(b: Uint8Array): MediaInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Start-of-frame markers (not DHT/JPG/DAC) carry the size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { mime: 'image/jpeg', width: be16(b, i + 7), height: be16(b, i + 5) };
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    i += 2 + be16(b, i + 2);
  }
  return null;
}

function webp(b: Uint8Array): MediaInfo | null {
  if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') return { mime: 'image/webp', width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
  if (chunk === 'VP8L') {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { mime: 'image/webp', width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
  return null;
}

/** A CSS length in an SVG attribute, in pixels (unitless, px, pt, mm, cm, in, em); null for % or junk. */
function svgLength(v: string | undefined): number | null {
  const m = /^\s*([\d.]+)\s*(px|pt|pc|mm|cm|in|em|ex)?\s*$/i.exec(v ?? '');
  if (!m) return null;
  const n = parseFloat(m[1]);
  const factor = { px: 1, pt: 1.25, pc: 15, mm: 3.543307, cm: 35.43307, in: 90, em: 16, ex: 8 }[(m[2] ?? 'px').toLowerCase()] ?? 1;
  return Number.isFinite(n) ? n * factor : null;
}

function svg(text: string): MediaInfo | null {
  const root = /<svg\b([^>]*)>/i.exec(text);
  if (!root) return null;
  // Only XML-ish preamble may come before the root element.
  const before = text.slice(0, root.index).replace(/<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>|\s+/gi, '');
  if (before !== '' && before !== '﻿') return null;
  const attrs = root[1];
  const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)?.slice(1).find((x) => x !== undefined);
  let width = svgLength(attr('width'));
  let height = svgLength(attr('height'));
  const vb = attr('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
    if (width === null && height === null) [width, height] = [vb[2], vb[3]];
    else if (width === null) width = (height! * vb[2]) / vb[3];
    else if (height === null) height = (width * vb[3]) / vb[2];
  }
  // MediaWiki's default for SVGs without a size.
  return { mime: 'image/svg+xml', width: Math.round(width ?? 512), height: Math.round(height ?? 512) };
}

/** Detect the type and size of an image; null if it isn't a supported image. */
export function sniffImage(bytes: Uint8Array): MediaInfo | null {
  const info = png(bytes) ?? gif(bytes) ?? jpeg(bytes) ?? webp(bytes);
  if (info) return info.width > 0 && info.height > 0 ? info : null;
  // SVG is text: only look at it if it decodes as UTF-8.
  try {
    return svg(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Reasons to refuse an SVG: anything that could run script or load other resources when the
 * file is opened directly (MediaWiki's checks, simplified and stricter). Returns null if safe.
 */
export function svgProblem(text: string): string | null {
  // Character references could hide any of the patterns below.
  const t = text.replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, n: string) => {
    const code = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : parseInt(n, 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
  const checks: [RegExp, string][] = [
    [/<!ENTITY/i, 'entity declarations'],
    [/<\?xml-stylesheet/i, 'a stylesheet processing instruction'],
    [/<(?:[\w-]+:)?(?:script|handler|foreignObject|iframe|object|embed|audio|video)\b/i, 'a script or embedded HTML element'],
    [/\son[a-z]+\s*=/i, 'an event handler attribute'],
    [/(?:java|vb)script\s*:/i, 'a script URL'],
    [/["'(]\s*data\s*:\s*(?!image\/(?:png|gif|jpeg|webp)[;,])/i, 'a data URL'],
    // Links may only point inside the file (#id) or embed a raster image as a data URL.
    [/\bhref\s*=(?!\s*["']\s*(?:#|data:image\/(?:png|gif|jpeg|webp)[;,]))/i, 'a link to another resource'],
    [/url\s*\(\s*["']?\s*(?!#)[^)\s'"]/i, 'a reference to another resource in CSS'],
    [/@import/i, 'a CSS import'],
    [/<(?:[\w-]+:)?set\b[^>]*attributeName\s*=\s*["']?(?:xlink:)?href/i, 'an animated link'],
    [/<(?:[\w-]+:)?animate\w*\b[^>]*attributeName\s*=\s*["']?(?:xlink:)?href/i, 'an animated link'],
  ];
  for (const [re, what] of checks) if (re.test(t)) return what;
  return null;
}
