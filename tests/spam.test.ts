import { describe, expect, it } from 'vitest';
import { addedLinks, externalLinks, limitBuckets, matchBlacklist, matchSpamRegex, parseBlacklist } from '../src/wiki/spam';
import { anonymousUser, rightsFor, type WikiUser } from '../src/wiki/user';

const user = (groups: string[], effective: string[] = ['*', 'user', ...groups]): WikiUser => ({
  id: 7, name: 'Carol', isAnon: false, groups, effectiveGroups: effective, rights: rightsFor(effective), editCount: 0, registration: null, ip: '203.0.113.9',
});

describe('rate limit buckets', () => {
  it('limits anonymous edits per IP', () => {
    expect(limitBuckets(anonymousUser('203.0.113.9'), 'edit')).toEqual([['edit:anon:203.0.113.9', 8, 60]]);
  });
  it('applies newbie and user limits to new accounts', () => {
    expect(limitBuckets(user([]), 'edit')).toEqual([['edit:newbie:7', 8, 60], ['edit:user:7', 90, 60]]);
  });
  it('drops the newbie limit for autoconfirmed users and skips sysops', () => {
    expect(limitBuckets(user([], ['*', 'user', 'autoconfirmed']), 'edit')).toEqual([['edit:user:7', 90, 60]]);
    expect(limitBuckets(user(['sysop']), 'edit')).toEqual([]);
  });
  it('limits account creation per IP', () => {
    expect(limitBuckets(anonymousUser('198.51.100.1'), 'createaccount')).toEqual([['createaccount:ip:198.51.100.1', 6, 86400]]);
  });
});

describe('spam filters', () => {
  it('finds external links, including protocol-relative ones', () => {
    expect(externalLinks('See [http://a.example/x y], https://b.example. and //c.example/z')).toEqual([
      'http://a.example/x', 'https://b.example', '//c.example/z',
    ]);
  });
  it('only reports links an edit adds', () => {
    expect(addedLinks('[http://old.example]', '[http://old.example] [https://new.example/p]')).toEqual(['https://new.example/p']);
  });
  it('matches blacklist entries against the host name', () => {
    const list = parseBlacklist('# comment\nspam-site\\.example  # trailing\n\ncasino-[a-z]+\\.example\n[invalid');
    expect(list).toEqual(['spam-site\\.example', 'casino-[a-z]+\\.example', '[invalid']);
    expect(matchBlacklist(['https://www.spam-site.example/buy'], list)).toBe('https://www.spam-site.example/buy');
    expect(matchBlacklist(['http://casino-royal.example'], list)).toBe('http://casino-royal.example');
    // Only the host name counts, not the path.
    expect(matchBlacklist(['https://ok.example/spam-site.example'], list)).toBeNull();
  });
  it('applies $wgSpamRegex to the whole text', () => {
    expect(matchSpamRegex('Buy cheap pills now', ['cheap\\s+pills'])).toBe('cheap pills');
    expect(matchSpamRegex('Nothing here', ['cheap\\s+pills', '(bad'])).toBeNull();
  });
});
