import { describe, expect, it } from 'vitest';
import { preSaveTransform, doQuotes, getRedirectTarget } from '../src/wiki/parser';
import { parse } from './support/render';
import { getSection, replaceSection, sectionCount } from '../src/wiki/sections';
import { Title } from '../src/wiki/title';

const title = Title.newFromText('Test page')!;
const exists = async (titles: Title[]) => new Set(titles.filter((t) => t.text === 'Existing').map((t) => t.key));
const render = async (text: string) => (await parse(text, { title, linkExists: exists })).html;

describe('inline markup', () => {
  it('bold and italic', () => {
    expect(doQuotes("''a'' '''b''' '''''c'''''")).toBe('<i>a</i> <b>b</b> <i><b>c</b></i>');
    // Odd bold + odd italics: a single-letter word before ''' is treated as an apostrophe.
    expect(doQuotes("l'''amour'' x")).toBe("l'<i>amour</i> x");
  });

  it('paragraphs', async () => {
    expect(await render('a\nb\n\nc')).toBe('<p>a\nb\n</p>\n<p>c\n</p>');
  });

  it('internal links: blue, red, trail, self', async () => {
    const html = await render('[[Existing]] [[Missing|label]] [[existing]]s [[Test page]]');
    expect(html).toContain('<a href="/wiki/Existing" title="Existing">Existing</a>');
    expect(html).toContain('class="new"');
    expect(html).toContain('href="/w/index.php?title=Missing&amp;action=edit&amp;redlink=1"');
    expect(html).toContain('>existings</a>');
    expect(html).toContain('<a class="mw-selflink selflink">Test page</a>');
  });

  it('categories are collected, not rendered', async () => {
    const out = await parse('Hi [[Category:Foo bar]]', { title });
    expect(out.html).toBe('<p>Hi \n</p>');
    expect(out.categories.map((c) => c.prefixedText)).toEqual(['Category:Foo bar']);
  });

  it('external links', async () => {
    const html = await render('[https://example.com Example] [https://a.org] see https://b.org/x?y=1&z=2.');
    expect(html).toContain('<a rel="nofollow" class="external text" href="https://example.com">Example</a>');
    expect(html).toContain('class="external autonumber" href="https://a.org">[1]</a>');
    expect(html).toContain('href="https://b.org/x?y=1&amp;z=2">https://b.org/x?y=1&amp;z=2</a>.');
  });

  it('interwiki', async () => {
    expect(await render('[[wikipedia:Astro]]')).toContain('href="https://en.wikipedia.org/wiki/Astro"');
  });
});

describe('security', () => {
  it('escapes disallowed tags and attributes', async () => {
    const html = await render('<script>alert(1)</script><b onclick="x" class="c">x</b><img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<b class="c">x</b>');
    expect(html).not.toContain('onclick');
  });

  it('rejects dangerous CSS', async () => {
    const html = await render('<span style="background:url(javascript:alert(1))">x</span>');
    expect(html).toContain('/* insecure input */');
  });

  it('rejects javascript: links', async () => {
    const html = await render('[javascript:alert(1) x]');
    expect(html).not.toContain('href="javascript');
  });

  it('balances tags', async () => {
    const html = await render('<div><b>open\n\n</div></div></div>');
    expect(html.match(/<div/g)?.length).toBe(html.match(/<\/div>/g)?.length);
  });

  it('attribute quotes cannot break out', async () => {
    const html = await render(`{| class="a\\" onmouseover=alert(1) x"\n| y\n|}`);
    expect(html).not.toMatch(/\sonmouseover=/);
  });

  it('nowiki', async () => {
    expect(await render("<nowiki>[[x]] ''y'' <b></nowiki>")).toBe("<p>[[x]] ''y'' &lt;b&gt;\n</p>");
  });
});

describe('block structure', () => {
  it('headings, TOC and edit links', async () => {
    const out = await parse('== A ==\n=== B ===\n== C ==\n== A ==\ntext', { title });
    expect(out.headings.map((h) => [h.number, h.anchor])).toEqual([
      ['1', 'A'],
      ['1.1', 'B'],
      ['2', 'C'],
      ['3', 'A_2'],
    ]);
    expect(out.html).toContain('id="toc"');
    expect(out.html).toContain('<h2 id="A">A</h2>');
    expect(out.html).toContain('section=2');
  });

  it('lists', async () => {
    expect((await render('* a\n** b\n* c\n# d')).replace(/\n/g, '')).toBe(
      '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul><ol><li>d</li></ol>',
    );
  });

  it('definition lists and indents', async () => {
    expect((await render('; term : def\n: more')).replace(/\n/g, '')).toBe('<dl><dt>term</dt><dd>def</dd><dd>more</dd></dl>');
  });

  it('tables', async () => {
    const html = await render('{| class="wikitable"\n|+ Cap\n! H1 !! H2\n|-\n| a || style="color:red" | b\n|}');
    expect(html).toContain('<table class="wikitable">');
    expect(html).toContain('<caption> Cap');
    expect(html).toContain('<th> H1 </th>');
    expect(html).toContain('<td style="color:red"> b');
    expect(html).toContain('</table>');
  });

  it('preformatted', async () => {
    expect(await render(' code\n  more')).toBe('<pre>code\n more</pre>');
    expect(await render('<pre>a\n  [[b]]</pre>')).toBe('<pre>a\n  [[b]]</pre>');
  });

  it('redirects', () => {
    expect(getRedirectTarget('#REDIRECT [[Foo bar#x]]')?.prefixedText).toBe('Foo bar');
    expect(getRedirectTarget('not #REDIRECT [[Foo]]')).toBeNull();
  });
});

describe('pre-save transform', () => {
  it('signatures', () => {
    const now = new Date('2026-12-03T08:21:00Z');
    expect(preSaveTransform('Hi ~~~~', 'Alice', false, now)).toBe(
      'Hi [[User:Alice|Alice]] ([[User talk:Alice|talk]]) 08:21, 3 December 2026 (UTC)',
    );
    expect(preSaveTransform('<nowiki>~~~~</nowiki>', 'Alice', false, now)).toBe('<nowiki>~~~~</nowiki>');
  });
  it('pipe trick', () => {
    expect(preSaveTransform('[[Foo (bar)|]] [[Help:Baz|]]', 'A', false)).toBe('[[Foo (bar)|Foo]] [[Help:Baz|Baz]]');
  });
});

describe('sections', () => {
  const text = 'intro\n== A ==\na\n=== A1 ===\na1\n== B ==\nb\n<nowiki>\n== not ==\n</nowiki>';
  it('counts and extracts', () => {
    expect(sectionCount(text)).toBe(3);
    expect(getSection(text, 0)).toBe('intro');
    expect(getSection(text, 1)).toBe('== A ==\na\n=== A1 ===\na1');
    expect(getSection(text, 2)).toBe('=== A1 ===\na1');
    expect(getSection(text, 3)).toBe('== B ==\nb\n<nowiki>\n== not ==\n</nowiki>');
  });
  it('replaces', () => {
    expect(replaceSection(text, 2, '=== A1 ===\nchanged')).toBe(text.replace('a1\n', 'changed\n\n'));
  });
});

describe('titles', () => {
  it('normalises', () => {
    expect(Title.newFromText('user talk:foo_bar')!.prefixedText).toBe('User talk:Foo bar');
    expect(Title.newFromText('foo#Bar baz')!.fragment).toBe('Bar baz');
    expect(Title.newFromText('a[b]')).toBeNull();
    expect(Title.newFromText('Main%20Page')!.prefixedDbKey).toBe('Main_Page');
    expect(Title.newFromText('Talk:Foo')!.url({ action: 'edit' })).toBe('/w/index.php?title=Talk:Foo&action=edit');
  });
});
