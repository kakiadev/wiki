import { describe, expect, it } from 'vitest';
import { config } from '../src/wiki/config';
import { buildNavTree, type NavNode } from '../src/wiki/navtree';
import { chooseSkin } from '../src/wiki/skins';
import { NS, Title } from '../src/wiki/title';

const shape = (nodes: NavNode[]): unknown => nodes.map((n) => (n.children.length ? [n.label, shape(n.children)] : n.label));

describe('buildNavTree', () => {
  const titles = ['Alpha', 'Guide', 'Guide/Install', 'Guide/Install/Linux', 'Guide/Usage', 'Main Page', 'Zeta/Child'];

  it('nests pages by subpage, main page first', () => {
    expect(shape(buildNavTree(NS.MAIN, titles, null))).toEqual([
      'Main Page',
      'Alpha',
      ['Guide', [['Install', ['Linux']], 'Usage']],
      ['Zeta', ['Child']],
    ]);
  });

  it('marks parents that only exist through their subpages', () => {
    const zeta = buildNavTree(NS.MAIN, titles, null).find((n) => n.text === 'Zeta')!;
    expect(zeta.exists).toBe(false);
    expect(zeta.href).toContain('redlink=1');
    expect(zeta.children[0].exists).toBe(true);
    expect(zeta.children[0].href).toBe('/wiki/Zeta/Child');
  });

  it('opens the path to the current page', () => {
    const tree = buildNavTree(NS.MAIN, titles, Title.newFromText('Guide/Install/Linux'));
    const guide = tree.find((n) => n.text === 'Guide')!;
    const install = guide.children[0];
    expect([guide.open, install.open, install.children[0].current]).toEqual([true, true, true]);
    expect(tree.find((n) => n.text === 'Zeta')!.open).toBe(false);
    expect(guide.children[1].open).toBe(false);
  });

  it('ignores the current page from another namespace', () => {
    const tree = buildNavTree(NS.MAIN, titles, Title.newFromText('Help:Guide/Install'));
    expect(tree.some((n) => n.open || n.current)).toBe(false);
  });

  it('treats leading or trailing slashes as plain titles', () => {
    expect(shape(buildNavTree(NS.MAIN, ['/etc', 'Foo/'], null))).toEqual(['/etc', 'Foo/']);
  });
});

describe('chooseSkin', () => {
  it('prefers ?useskin, then the user preference, then the default', () => {
    expect(chooseSkin('docs', 'vector')).toBe('docs');
    expect(chooseSkin('DOCS', undefined)).toBe('docs');
    expect(chooseSkin(null, 'docs')).toBe('docs');
    expect(chooseSkin('monobook', 'docs')).toBe('docs');
    expect(chooseSkin(null, 'nonsense')).toBe(config.defaultSkin);
    expect(chooseSkin(null, undefined)).toBe(config.defaultSkin);
  });
});
