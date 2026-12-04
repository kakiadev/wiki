import { describe, expect, it } from 'vitest';
import { parse } from '../src/wiki/parser';
import { Title } from '../src/wiki/title';

const render = async (text: string) => (await parse(text, { title: Title.newFromText('Cite test')!, linkExists: async () => new Set() })).html;

describe('references', () => {
  it('numbers refs and lists them at <references />', async () => {
    const html = await render("Fact.<ref>Source '''one'''</ref> Other.<ref>[https://example.org Two]</ref>\n\n<references />");
    expect(html).toContain('<sup id="cite_ref-1" class="reference"><a href="#cite_note-1"><span class="cite-bracket">[</span>1<span class="cite-bracket">]</span></a></sup>');
    expect(html).toContain('<li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1" aria-label="Jump up">↑</a></span> <span class="reference-text">Source <b>one</b></span></li>');
    expect(html).toContain('<a rel="nofollow" class="external text" href="https://example.org">Two</a>');
    expect(html).toMatch(/<div class="mw-references-wrap"><ol class="references">/);
    expect(html).not.toMatch(/<p>\s*<div class="mw-references-wrap/);
  });

  it('reuses named refs with a b backlinks', async () => {
    const html = await render('A<ref name="src">Shared</ref> B<ref name="src" /> C<ref name=src/>\n<references/>');
    expect(html.match(/href="#cite_note-src-1"/g)).toHaveLength(3);
    expect(html).toContain('id="cite_ref-src_1-0"');
    expect(html).toContain('id="cite_ref-src_1-2"');
    expect(html).toContain('<span class="mw-cite-backlink">↑ <sup><a href="#cite_ref-src_1-0">a</a></sup> <sup><a href="#cite_ref-src_1-1">b</a></sup> <sup><a href="#cite_ref-src_1-2">c</a></sup></span>');
  });

  it('supports groups and list-defined refs', async () => {
    const html = await render(
      'A<ref group="note">A note</ref> B<ref name="ld" />\n==Notes==\n<references group="note" />\n==Refs==\n<references>\n<ref name="ld">Defined in the list</ref>\n</references>',
    );
    expect(html).toContain('[</span>note 1<span class="cite-bracket">]');
    expect(html).toContain('<ol class="references" data-mw-group="note"><li id="cite_note-note-1">');
    expect(html).toContain('<span class="reference-text">Defined in the list</span>');
  });

  it('reports refs without <references />, empty unnamed refs and conflicting names', async () => {
    expect(await render('Text<ref>x</ref>')).toContain('the references will not show without');
    expect(await render('Text<ref></ref>\n<references/>')).toContain('refs with no content must have a name');
    expect(await render('A<ref name="n">one</ref>B<ref name="n">two</ref>\n<references/>')).toContain('defined multiple times with different content');
    expect(await render('A<ref name="missing" />\n<references/>')).toContain('was invoked but never defined');
  });

  it('works with {{#tag:ref}} and escapes attribute injection', async () => {
    const html = await render('A{{#tag:ref|Via tag|name="t"}}\n<references />');
    expect(html).toContain('<span class="reference-text">Via tag</span>');
    const evil = await render('A<ref name=\'"><script>x</script>\'>c</ref>\n<references />');
    expect(evil).not.toContain('<script>');
  });

  it('leaves refs inside <nowiki> alone', async () => {
    expect(await render('<nowiki><ref>x</ref></nowiki>')).toContain('&lt;ref&gt;x&lt;/ref&gt;');
  });
});

describe('refs from templates', () => {
  const templates = new Map([
    ['10:Cite', { title: Title.newFromText('Template:Cite')!, text: '<ref name="{{{name}}}">{{{1}}}, p. {{{page|1}}}</ref>' }],
    ['10:Reflist', { title: Title.newFromText('Template:Reflist')!, text: '<div class="reflist"><references /></div>' }],
    ['10:Wrap', { title: Title.newFromText('Template:Wrap')!, text: '[{{{1}}}]' }],
  ]);
  const opts = {
    title: Title.newFromText('Cite test')!,
    linkExists: async () => new Set<string>(),
    fetchTemplates: async (titles: Title[]) => new Map(titles.map((t) => [t.key, templates.get(t.key) ?? null])),
  };
  it('expands parameters inside refs and places the list with {{reflist}}', async () => {
    const html = (await parse('Claim{{cite|Book|name=b|page=7}}\n{{reflist}}', opts)).html;
    expect(html).toContain('<span class="reference-text">Book, p. 7</span>');
    expect(html).toContain('<div class="reflist"><div class="mw-references-wrap">');
  });
  it('does not split template arguments on a | inside a ref', async () => {
    const html = (await parse('{{wrap|text<ref>a|b</ref>}}\n<references />', opts)).html;
    expect(html).toContain('<span class="reference-text">a|b</span>');
  });
});
