import { describe, expect, it } from 'vitest';
import { sniffImage, svgProblem } from '../src/wiki/mediainfo';
import { displaySize, parseImageOptions, type FileInfo } from '../src/wiki/media';
import { parse } from '../src/wiki/parser';
import { Title } from '../src/wiki/title';

const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

describe('sniffImage', () => {
  it('reads PNG, GIF, JPEG and WebP sizes', () => {
    expect(sniffImage(bytes([0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(640), be32(480), [8, 6, 0, 0, 0]))).toEqual({ mime: 'image/png', width: 640, height: 480 });
    expect(sniffImage(bytes('GIF89a', [0x20, 0x01, 0x10, 0x00], [0, 0, 0]))).toEqual({ mime: 'image/gif', width: 288, height: 16 });
    // SOI, an APP0 segment, then SOF0 with height 100 and width 200.
    const jpeg = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 100, 0, 200, 3, 0, 0, 0, 0]);
    expect(sniffImage(jpeg)).toEqual({ mime: 'image/jpeg', width: 200, height: 100 });
    const webp = bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0], [0, 0, 0, 0], [99, 0, 0], [49, 0, 0], [0, 0]);
    expect(sniffImage(webp)).toEqual({ mime: 'image/webp', width: 100, height: 50 });
  });

  it('reads SVG sizes from width/height or the viewBox', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(sniffImage(enc('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"></svg>'))).toEqual({ mime: 'image/svg+xml', width: 120, height: 60 });
    expect(sniffImage(enc('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150"/>'))).toEqual({ mime: 'image/svg+xml', width: 300, height: 150 });
    expect(sniffImage(enc('<svg width="100" viewBox="0 0 50 25"/>'))?.height).toBe(50);
  });

  it('rejects things that are not images', () => {
    expect(sniffImage(new TextEncoder().encode('<html><body>hi</body></html>'))).toBeNull();
    expect(sniffImage(new TextEncoder().encode('just text'))).toBeNull();
    expect(sniffImage(bytes([0x89], 'PNG'))).toBeNull();
  });
});

describe('svgProblem', () => {
  it('accepts plain drawings', () => {
    expect(svgProblem('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><g id="a"/></defs><use xlink:href="#a"/><rect fill="url(#g)" width="1" height="1"/><text>metadata: fine</text></svg>')).toBeNull();
  });
  it.each([
    ['<svg><script>alert(1)</script></svg>'],
    ['<svg><svg:script>alert(1)</svg:script></svg>'],
    ['<svg onload="alert(1)"></svg>'],
    ['<svg><a href="javascript:alert(1)"><text>x</text></a></svg>'],
    ['<svg><a href="&#106;avascript:alert(1)">x</a></svg>'],
    ['<svg><image href="https://tracker.example/x.png"/></svg>'],
    ['<svg><use xlink:href="other.svg#a"/></svg>'],
    ['<svg><foreignObject><div>x</div></foreignObject></svg>'],
    ['<!DOCTYPE svg [<!ENTITY x "y">]><svg/>'],
    ['<svg><style>@import url(https://example.org/a.css);</style></svg>'],
    ['<svg><rect style="fill:url(https://example.org/a)"/></svg>'],
    ['<svg><set attributeName="href" to="javascript:alert(1)"/></svg>'],
    ['<svg><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>'],
  ])('refuses %s', (svg) => {
    expect(svgProblem(svg)).not.toBeNull();
  });
});

describe('image options and sizes', () => {
  const file: FileInfo = { name: 'Photo.jpg', width: 1000, height: 500, mime: 'image/jpeg', size: 1, hash: 'ab'.repeat(32) };
  it('parses options and the caption', () => {
    const o = parseImageOptions(['thumb', 'left', '300px', 'alt=A photo', 'upright=0.5', 'The caption']);
    expect(o).toMatchObject({ type: 'thumb', halign: 'left', width: 300, alt: 'A photo', upright: 0.5, caption: 'The caption' });
    expect(parseImageOptions(['x80px']).height).toBe(80);
    expect(parseImageOptions(['200x100px'])).toMatchObject({ width: 200, height: 100 });
  });
  it('computes the display size', () => {
    expect(displaySize(file, parseImageOptions(['thumb']))).toEqual({ width: 220, height: 110 });
    expect(displaySize(file, parseImageOptions(['thumb', 'upright']))).toEqual({ width: 170, height: 85 });
    expect(displaySize(file, parseImageOptions(['400x100px']))).toEqual({ width: 200, height: 100 });
    // Raster images are never enlarged; frames use the original size.
    expect(displaySize(file, parseImageOptions(['5000px']))).toEqual({ width: 1000, height: 500 });
    expect(displaySize(file, parseImageOptions(['frame', '100px']))).toEqual({ width: 1000, height: 500 });
    expect(displaySize(file, parseImageOptions([]))).toEqual({ width: 1000, height: 500 });
    expect(displaySize({ ...file, mime: 'image/svg+xml' }, parseImageOptions(['2000px']))).toEqual({ width: 2000, height: 1000 });
  });
});

describe('parser', () => {
  const file: FileInfo = { name: 'Photo.jpg', width: 1000, height: 500, mime: 'image/jpeg', size: 1, hash: 'ab'.repeat(32) };
  const run = (text: string) =>
    parse(text, {
      title: Title.newFromText('Test')!,
      linkExists: async () => new Set(),
      fileInfo: async (names) => new Map(names.filter((n) => n === 'Photo.jpg').map((n) => [n, file])),
    });

  it('renders thumbnails as figures outside paragraphs', async () => {
    const out = await run('Intro\n\n[[File:Photo.jpg|thumb|right|A [[Linked]] caption]]\n\nAfter');
    expect(out.html).toContain('<figure class="mw-halign-right" typeof="mw:File/Thumb"><a href="/wiki/File:Photo.jpg" class="mw-file-description">');
    expect(out.html).toContain('src="/images/thumb/abababababababab/220px-Photo.jpg"');
    expect(out.html).toContain('width="220" height="110"');
    expect(out.html).toMatch(/<figcaption>A <a href="\/w\/index.php\?title=Linked&amp;action=edit&amp;redlink=1" class="new"[^>]*>Linked<\/a> caption<\/figcaption><\/figure>/);
    expect(out.html).not.toMatch(/<p>\s*<figure/);
    expect(out.images).toEqual(['Photo.jpg']);
    expect(out.links.map((t) => t.prefixedText)).toEqual(['Linked']);
  });

  it('renders inline images, link= and missing files', async () => {
    const out = await run('Icon [[File:Photo.jpg|50px|Tooltip]] and [[File:Photo.jpg|50px|link=]] and [[File:Missing.png|thumb|Gone]] and [[Media:Photo.jpg|direct]].');
    expect(out.html).toContain('<span typeof="mw:File"><a href="/wiki/File:Photo.jpg" class="mw-file-description" title="Tooltip"><img alt="Tooltip"');
    expect(out.html).toMatch(/<span typeof="mw:File"><img alt="" src="[^"]+" decoding="async" width="50" height="25"/);
    expect(out.html).toContain('<figure class="mw-default-size" typeof="mw:Error mw:File/Thumb"><a href="/w/index.php?title=Special:Upload&amp;wpDestFile=Missing.png" class="new"');
    expect(out.html).toContain('<a href="/images/abababababababab/Photo.jpg" class="internal" title="Photo.jpg">direct</a>');
    expect(out.images.sort()).toEqual(['Missing.png', 'Photo.jpg']);
  });

  it('still links to file pages with a leading colon', async () => {
    const out = await run('[[:File:Photo.jpg|the file page]]');
    expect(out.html).toContain('>the file page</a>');
    expect(out.images).toEqual([]);
  });
});
