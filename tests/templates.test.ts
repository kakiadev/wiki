import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Parser from '../src/wiki/parser';
import { buildTree, evaluateExpression, formatDate, serialize, type TemplateSource } from '../src/wiki/preprocessor';
import { parse, substituteTemplates } from './support/render';
import { emptyRenderData, RenderData, type RenderDataShape } from '../src/wiki/renderdata';
import { DatabaseError } from '../src/wiki/services/errors';
import { Title } from '../src/wiki/title';

const title = Title.newFromText('Test page')!;
const now = new Date('2026-03-04T05:06:07Z');

/** A tiny in-memory wiki. */
function wiki(pages: Record<string, string>) {
  const byKey = new Map<string, { title: Title; text: string }>();
  for (const [name, text] of Object.entries(pages)) {
    const t = Title.newFromText(name)!;
    byKey.set(t.key, { title: t, text });
  }
  const fetched: string[][] = [];
  const fetchTemplates = async (titles: Title[]) => {
    fetched.push(titles.map((t) => t.prefixedText));
    const out = new Map<string, TemplateSource | null>();
    for (const t of titles) {
      const page = byKey.get(t.key);
      const redirect = page && /^#REDIRECT \[\[(.+?)\]\]/i.exec(page.text);
      if (redirect) {
        const target = byKey.get(Title.newFromText(redirect[1])!.key);
        out.set(t.key, target ?? null);
      } else out.set(t.key, page ?? null);
    }
    return out;
  };
  const linkExists = async (titles: Title[]) => new Set(titles.filter((t) => byKey.has(t.key)).map((t) => t.key));
  const render = async (text: string, t = title) =>
    (await parse(text, { title: t, now, fetchTemplates, linkExists, server: 'https://wiki.test' })).html;
  return { render, fetchTemplates, linkExists, fetched };
}

/** Strip the paragraph wrapper the parser adds around a single line. */
const inline = (html: string) => html.replace(/^<p>/, '').replace(/\n<\/p>$/, '');

describe('preprocessor tree', () => {
  it('rebuilds the exact source', () => {
    const src = '{{a|b=c|{{{1|x}}}|[[l|m]]}} {{{{{d}}}}} {{x <!-- }} --> <nowiki>{{y}}</nowiki> }} [[a]] {{unclosed| {{{';
    expect(serialize(buildTree(src, 'pst'))).toBe(src);
  });

  it('keeps pipes inside links and nowiki in one argument', async () => {
    const { render } = wiki({ 'Template:Echo': '[{{{1}}}]' });
    expect(inline(await render('{{Echo|[[Foo|bar]]}}'))).toContain('>bar</a>]');
    expect(inline(await render('{{Echo|<nowiki>|</nowiki>}}'))).toBe('[|]');
  });
});

describe('template transclusion', () => {
  const pages = {
    'Template:Hello': 'Hello, {{{1|world}}}!',
    'Template:Named': '{{{greeting}}} {{{name|you}}}.',
    'Template:Box': '<div class="box">{{{1}}}</div><noinclude>Docs: this template makes a box.</noinclude>',
    'Template:OnlyPart': 'before<onlyinclude>ONLY</onlyinclude>after',
    'Template:IncludeOnly': 'A<includeonly>B</includeonly>C',
    'Template:Loop': 'x{{Loop}}',
    'Template:Outer': '<{{Inner|{{{1}}}}}>',
    'Template:Inner': '({{{1}}})',
    'Template:List': '* item',
    'Template:Redir': '#REDIRECT [[Template:Hello]]',
    'Template:Heading': '== From template ==',
    'Template:Echo': '{{{1}}}',
    'Template:Ws': '[{{{1}}}][{{{a}}}]',
    'Main Page': 'main page text',
    'Template:Pname': '{{PAGENAME}}',
  };
  const { render, fetched } = wiki(pages);

  it('positional parameters and defaults', async () => {
    expect(inline(await render('{{Hello}}'))).toBe('Hello, world!');
    expect(inline(await render('{{Hello|Astro}}'))).toBe('Hello, Astro!');
    expect(inline(await render('{{hello|}}'))).toBe('Hello, !');
  });

  it('named parameters are trimmed, positional ones are not', async () => {
    expect(inline(await render('{{Named| greeting = Hi |name=Ann}}'))).toBe('Hi Ann.');
    expect(inline(await render('{{Ws| x | a = y }}'))).toBe('[ x ][y]');
  });

  it('noinclude, includeonly and onlyinclude', async () => {
    expect(await render('{{Box|inside}}')).toBe('<div class="box">inside</div>');
    expect(inline(await render('{{OnlyPart}}'))).toBe('ONLY');
    expect(inline(await render('{{IncludeOnly}}'))).toBe('ABC');
    // Viewing the template page itself.
    expect(inline(await render(pages['Template:IncludeOnly']))).toBe('AC');
    expect(await render(pages['Template:Box'])).toContain('Docs: this template makes a box.');
  });

  it('nested templates and argument passing', async () => {
    expect(inline(await render('{{Outer|z}}'))).toBe('&lt;(z)&gt;');
  });

  it('missing templates become red links; loops are reported', async () => {
    const missing = await render('{{Nope}}');
    expect(missing).toContain('class="new"');
    expect(missing).toContain('Template:Nope');
    expect(await render('{{Loop}}')).toContain('Template loop detected');
  });

  it('follows redirects and transcludes other namespaces', async () => {
    expect(inline(await render('{{Redir|you}}'))).toBe('Hello, you!');
    expect(inline(await render('{{:Main Page}}'))).toBe('main page text');
  });

  it('block syntax at the start of a template starts a new line', async () => {
    expect(await render('Items: {{List}}')).toMatch(/^<p>Items: \n<\/p>\n<ul><li>item\s*<\/li><\/ul>$/);
  });

  it('variables refer to the page being viewed, not the template', async () => {
    expect(inline(await render('{{Pname}}'))).toBe('Test page');
  });

  it('template headings have no edit link and do not shift section numbers', async () => {
    const html = await render('== One ==\n{{Heading}}\n== Two ==');
    expect(html).toContain('section=1');
    expect(html).toContain('section=2');
    expect(html).not.toContain('section=3');
    expect(html).toContain('id="From_template"');
  });

  it('batches template loads', async () => {
    fetched.length = 0;
    await render('{{Hello}} {{Named|greeting=a}} {{Box|b}}');
    expect(fetched.length).toBe(1);
  });

  it('collects the templates used', async () => {
    const out = await parse('{{Hello}} {{Nope}} {{Outer|1}}', { title, now, fetchTemplates: wiki(pages).fetchTemplates });
    expect(out.templates.map((t) => t.prefixedText).sort()).toEqual(['Template:Hello', 'Template:Inner', 'Template:Nope', 'Template:Outer']);
  });

  it('page-level parameters show literally unless they have a default', async () => {
    expect(inline(await render('{{{1}}} {{{1|d}}}'))).toBe('{{{1}}} d');
  });

  it('{{subst:}} shows as written on view', async () => {
    expect(inline(await render('{{subst:Hello}}'))).toBe('{{subst:Hello}}');
  });
});

describe('parser functions', () => {
  const { render } = wiki({ 'Existing': 'x', 'Template:Echo': '{{{1}}}', 'Template:Choice': '{{#if:{{{1|}}}|yes|no}}' });
  const r = async (s: string) => inline(await render(s));

  it('#if, #ifeq, #iferror', async () => {
    expect(await r('{{#if: x | yes | no }}')).toBe('yes');
    expect(await r('{{#if: | yes | no }}')).toBe('no');
    expect(await r('{{#if:  |yes}}')).toBe('');
    expect(await r('{{Choice|a}}/{{Choice}}/{{Choice|}}')).toBe('yes/no/no');
    expect(await r('{{#ifeq: 01 | 1 | same | different }}')).toBe('same');
    expect(await r('{{#ifeq: a | b | same | different }}')).toBe('different');
    expect(await r('{{#iferror: {{#expr: 1/0}} | bad | good }}')).toBe('bad');
    expect(await r('{{#iferror: fine | bad }}')).toBe('fine');
  });

  it('#if only expands the branch it takes', async () => {
    const { render: rr, fetched } = wiki({ 'Template:A': 'a', 'Template:B': 'b' });
    fetched.length = 0;
    // Prefetching loads both, but only one is expanded and output.
    expect(inline(await rr('{{#if:1|{{A}}|{{B}}}}'))).toBe('a');
  });

  it('#switch', async () => {
    const sw = (v: string) => r(`{{#switch: ${v} | a = Apple | b | c = Bee or Sea | 10 = ten | #default = Other }}`);
    expect(await sw('a')).toBe('Apple');
    expect(await sw('b')).toBe('Bee or Sea');
    expect(await sw('c')).toBe('Bee or Sea');
    expect(await sw('1e1')).toBe('ten');
    expect(await sw('zzz')).toBe('Other');
    expect(await r('{{#switch: q | a = 1 | last }}')).toBe('last');
    expect(await r('{{#switch: q | a = 1 }}')).toBe('');
  });

  it('#expr and #ifexpr', async () => {
    expect(await r('{{#expr: 1 + 2 * 3 }}')).toBe('7');
    expect(await r('{{#expr: (1 + 2) * 3 }}')).toBe('9');
    expect(await r('{{#expr: 10 mod 3 }}')).toBe('1');
    expect(await r('{{#expr: 2 ^ 10 }}')).toBe('1024');
    expect(await r('{{#expr: 1/3 }}')).toBe('0.33333333333333');
    expect(await r('{{#expr: 3.14159 round 2 }}')).toBe('3.14');
    expect(await r('{{#expr: not 0 and 1 }}')).toBe('1');
    expect(await r('{{#expr: 1/0 }}')).toContain('Division by zero.');
    expect(await r('{{#expr: foo }}')).toContain('Unrecognized word');
    expect(await r('{{#ifexpr: 5 > 3 | big | small }}')).toBe('big');
    expect(evaluateExpression('-2^2')).toBe(4);
    expect(evaluateExpression('2e3')).toBe(2000);
    expect(evaluateExpression('')).toBeNull();
  });

  it('#ifexist', async () => {
    expect(await r('{{#ifexist: Existing | yes | no }}')).toBe('yes');
    expect(await r('{{#ifexist: Missing | yes | no }}')).toBe('no');
  });

  it('string and URL functions', async () => {
    expect(await r('{{lc:ABC}} {{uc:abc}} {{ucfirst:abc}} {{lcfirst:ABC}}')).toBe('abc ABC Abc aBC');
    expect(await r('{{urlencode:a b&c}}')).toBe('a+b%26c');
    expect(await r('{{urlencode:a b|WIKI}}')).toBe('a_b');
    expect(await r('{{padleft:7|3|0}} {{padright:ab|4|-}}')).toBe('007 ab--');
    expect(await r('{{formatnum:1234567.5}}')).toBe('1,234,567.5');
    expect(await r('{{plural:1|item|items}} {{plural:3|item|items}}')).toBe('item items');
    expect(await r('{{ns:10}} {{ns:project}}')).toBe('Template Kakia Wiki');
    expect(await r('{{localurl:Foo bar|action=edit}}')).toBe('/w/index.php?title=Foo_bar&amp;action=edit');
    expect(await r('{{fullurl:Foo}}')).toContain('href="https://wiki.test/wiki/Foo"');
    expect(await r('{{#titleparts: A/B/C | 1 | 2 }}')).toBe('B');
    expect(await r('{{#tag:code|x}}')).toBe('<code>x</code>');
  });

  it('variables', async () => {
    expect(await r('{{PAGENAME}}|{{FULLPAGENAME}}|{{NAMESPACE}}|{{SITENAME}}')).toBe('Test page|Test page||Kakia Wiki');
    expect(await r('{{PAGENAME:Talk:Foo/bar}} {{SUBPAGENAME:Help:A/B}}')).toBe('Foo/bar B');
    expect(await r('{{CURRENTYEAR}}-{{CURRENTMONTH}}-{{CURRENTDAY2}}')).toBe('2026-03-04');
    expect(await r('a{{!}}b')).toBe('a|b');
    expect(await r('{{DISPLAYTITLE:x}}y')).toBe('y');
  });

  it('#time', async () => {
    expect(await r('{{#time: Y-m-d }}')).toBe('2026-03-04');
    expect(await r('{{#time: j F Y | 2024-02-29 }}')).toBe('29 February 2024');
    expect(formatDate('D, d M Y H:i', '+1 day', now)).toBe('Thu, 05 Mar 2026 05:06');
    expect(formatDate('"Year" Y', '', now)).toBe('Year 2026');
    expect(formatDate('Y', 'not a date', now)).toContain('Invalid time');
  });

  it('unknown functions show as written', async () => {
    expect(await r('{{#nosuch: x}}')).toBe('{{#nosuch: x}}');
    expect(await r('{{#invoke:Mod|f}}')).toContain('Lua modules');
  });

  it('the {{{|safesubst:}}} idiom works on view', async () => {
    expect(await r('{{ {{{|safesubst:}}}#if: 1 | ok }}')).toBe('ok');
  });
});

describe('subst on save', () => {
  const { fetchTemplates, linkExists } = wiki({
    'Template:Welcome': 'Welcome, {{{1}}}! {{PAGENAME}} <!-- keep -->',
    'Template:Sub': '{{{{{|safesubst:}}}#if: {{{1|}}} | one | none }}',
    'Template:Echo': '{{{1}}}',
  });
  const subst = (text: string) => substituteTemplates(text, { title, now, fetchTemplates, linkExists });

  it('substitutes one level and keeps everything else', async () => {
    expect(await subst('{{subst:Welcome|Ann}} {{Echo|x}}')).toBe('Welcome, Ann! {{PAGENAME}} <!-- keep --> {{Echo|x}}');
    expect(await subst('{{subst:PAGENAME}}')).toBe('Test page');
    expect(await subst('{{subst:Sub|1}}')).toBe('one');
    expect(await subst('{{Echo|{{subst:uc:a}}}}')).toBe('{{Echo|A}}');
  });

  it('leaves nowiki, comments and includeonly alone', async () => {
    const src = '<nowiki>{{subst:Echo|x}}</nowiki> <!-- {{subst:Echo|y}} --> <includeonly>{{subst:Echo|z}}</includeonly>';
    expect(await subst(src)).toBe(src);
  });
});

describe('loading and errors', () => {
  it('leaves the source as it was when substitution hits a limit', async () => {
    const { fetchTemplates } = wiki({ 'Template:Echo': '{{{1}}}' });
    const deep = '{{Echo|'.repeat(250) + '{{subst:Echo|x}}' + '}}'.repeat(250);
    expect(await substituteTemplates(deep, { title, now, fetchTemplates })).toBe(deep);
  });

  it('loads templates whose name is computed, then expands again', async () => {
    const { render, fetched } = wiki({ 'Template:Echo': '{{{1}}}', 'Template:Hello': 'hi {{Inner}}', 'Template:Inner': 'there' });
    fetched.length = 0;
    expect(inline(await render('{{ {{Echo|Hello}} }} {{#ifexist: Template:Inner | yes | no }}'))).toBe('hi there yes');
    // The named one first, then the computed one, then what that one names.
    expect(fetched).toEqual([['Template:Echo'], ['Template:Hello'], ['Template:Inner']]);
  });

  it('shows expression errors from inside a parser function', async () => {
    const { render } = wiki({});
    expect(inline(await render('{{#ifexpr: 1/0 | a | b }}'))).toContain('Division by zero.');
    expect(inline(await render('{{#if: x | {{#expr: 1/0 }} }}'))).toContain('Division by zero.');
  });

  it('fails with the database error when pages cannot be loaded', async () => {
    const failing: RenderDataShape = {
      ...emptyRenderData,
      templates: () => Effect.fail(new DatabaseError({ operation: 'all', cause: new Error('D1 is down') })),
    };
    const exit = await Effect.runPromiseExit(Parser.parse('{{Hello}}', { title, now }).pipe(Effect.provideService(RenderData, failing)));
    expect(exit._tag).toBe('Failure');
    expect(String(exit)).toContain('DatabaseError');
  });
});
