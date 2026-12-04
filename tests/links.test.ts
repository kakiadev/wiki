import { describe, expect, it } from 'vitest';
import { linkDataFromParse } from '../src/wiki/links';
import { parse } from '../src/wiki/parser';
import { Title } from '../src/wiki/title';

describe('link data for the link tables', () => {
  const title = Title.newFromText('Some page')!;
  const data = async (text: string) => linkDataFromParse(title, await parse(text, { title }));

  it('collects links, templates and categories with sort keys', async () => {
    const d = await data('[[Foo]] [[foo]] [[Special:RecentChanges]] [[wikipedia:X]] {{Tpl}} [[Category:A]] [[Category:B|Zed]]');
    // A missing template renders as a red link, so it's a page link too (as in MediaWiki).
    expect(d.links.map((t) => t.prefixedText)).toEqual(['Foo', 'Template:Tpl']);
    expect(d.templates.map((t) => t.prefixedText)).toEqual(['Template:Tpl']);
    expect(d.categories).toEqual([
      { name: 'A', prefix: '', sortkey: 'SOME PAGE' },
      { name: 'B', prefix: 'Zed', sortkey: 'ZED' },
    ]);
  });

  it('uses DEFAULTSORT and records page properties', async () => {
    const d = await data('{{DEFAULTSORT:Page, Some}} __HIDDENCAT__ __NOTOC__ [[Category:A]]');
    expect(d.categories[0]).toEqual({ name: 'A', prefix: 'Page, Some', sortkey: 'PAGE, SOME' });
    expect(d.properties).toEqual({ defaultsort: 'Page, Some', hiddencat: '', notoc: '' });
  });

  it('records redirects', async () => {
    const d = await data('#REDIRECT [[Target page#Sec]]');
    expect(d.redirect?.prefixedText).toBe('Target page');
    expect(d.redirect?.fragment).toBe('Sec');
  });
});
