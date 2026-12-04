import { describe, expect, it } from 'vitest';
import { buildMatch, searchableText } from '../src/wiki/search';

describe('buildMatch', () => {
  it('requires every word and quotes them', () => {
    expect(buildMatch('astro wiki')).toBe('"astro" AND "wiki"');
  });
  it('supports phrases, prefixes, exclusions and intitle:', () => {
    expect(buildMatch('"red fox" jump* -cat intitle:zoo')).toBe('"red fox" AND "jump"* AND si_title : "zoo" NOT "cat"');
    expect(buildMatch('intitle:"main page"')).toBe('si_title : "main page"');
  });
  it('neutralises FTS5 syntax', () => {
    expect(buildMatch('a OR b NEAR(c) "d')).toBe('"a" AND "OR" AND "b" AND "NEAR c" AND "d"');
    expect(buildMatch('col:value')).toBe('"col value"');
    expect(buildMatch('-only -negative')).toBeNull();
    expect(buildMatch('!!! ***')).toBeNull();
  });
});

describe('searchableText', () => {
  it('keeps the words a reader sees', () => {
    const text = "== Intro ==\n'''Bold''' [[Target|label]] and [[Plain]] [https://x.org site] <ref>note</ref>\n* item\n{{Tpl|arg}}\n[[Category:Hidden]]<!-- secret -->__NOTOC__";
    expect(searchableText(text)).toBe('Intro Bold label and Plain site note item Tpl arg');
  });
});
