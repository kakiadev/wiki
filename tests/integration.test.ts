import { describe, expect, it } from 'vitest';
import kakiaWiki, { checkOptions } from '../integration/index.js';
import { OPTION_KEYS } from '../integration/keys.js';
import { defaults, mergeConfig } from '../src/wiki/config';

describe('integration options', () => {
  it('accepts exactly the keys of the defaults', () => {
    expect([...OPTION_KEYS].sort()).toEqual(Object.keys(defaults).sort());
  });

  it('checks the paths the routes use', () => {
    expect(checkOptions({})).toEqual({ articlePath: '/wiki', scriptPath: '/w', uploadPath: '/images' });
    expect(checkOptions({ articlePath: '/docs', scriptPath: '/docs-w', uploadPath: '/docs-files' }).articlePath).toBe('/docs');
    for (const bad of ['docs', '/docs/', '/', '', '/a b', 7]) {
      expect(() => checkOptions({ articlePath: bad })).toThrow(/articlePath must start with "\/"/);
    }
    expect(() => checkOptions({ scriptPath: '/wiki' })).toThrow(/must be different/);
    expect(() => checkOptions({ articlePath: '/docs', scriptPath: '/docs/w' })).toThrow(/scriptPath can't be inside articlePath/);
    expect(checkOptions({ articlePath: '/docs', scriptPath: '/docs-w' }).scriptPath).toBe('/docs-w');
  });

  it('rejects unknown options and non-data', () => {
    expect(() => checkOptions({ sitename: 'x' })).toThrow(/unknown option "sitename"/);
    const loop: Record<string, unknown> = {};
    loop.sidebar = loop;
    expect(() => checkOptions(loop)).toThrow(/plain data/);
  });

  it('needs the Cloudflare adapter', () => {
    const hook = kakiaWiki().hooks['astro:config:setup']!;
    const params = { config: { adapter: { name: '@astrojs/node' } } } as unknown as Parameters<typeof hook>[0];
    expect(() => hook(params)).toThrow(/Cloudflare adapter/);
  });

  it('injects the routes and the options module at the configured paths', () => {
    const routes: string[] = [];
    let plugin: { resolveId: (id: string) => string | undefined; load: (id: string) => string | undefined } | undefined;
    const hook = kakiaWiki({ articlePath: '/docs', siteName: 'Docs' }).hooks['astro:config:setup']!;
    hook({
      config: { adapter: { name: '@astrojs/cloudflare' }, trailingSlash: 'ignore' },
      injectRoute: (r: { pattern: string }) => routes.push(r.pattern),
      addMiddleware: () => {},
      updateConfig: (c: { vite: { plugins: (typeof plugin)[] } }) => (plugin = c.vite.plugins[0]),
      logger: { warn: () => {} },
    } as unknown as Parameters<typeof hook>[0]);
    expect(routes).toEqual(['/docs/[...title]', '/w/index.php', '/w/api.php', '/w/logo.svg', '/images/[...path]']);
    const id = plugin!.resolveId('virtual:kakia-wiki/options')!;
    expect(plugin!.load(id)).toBe('export default {"articlePath":"/docs","siteName":"Docs"};');
  });
});

describe('mergeConfig', () => {
  it('merges objects key by key and replaces the rest', () => {
    const c = mergeConfig(defaults, {
      groupPermissions: { '*': { edit: true } },
      sidebar: [['Home', 'Main Page']],
      docs: { navLimit: 50 },
    });
    expect(c.groupPermissions['*']).toEqual({ read: true, createaccount: true, edit: true });
    expect(c.groupPermissions.sysop).toEqual(defaults.groupPermissions.sysop);
    expect(c.sidebar).toEqual([['Home', 'Main Page']]);
    expect(c.docs).toEqual({ navNamespaces: [0], navLimit: 50 });
    expect(defaults.groupPermissions['*']).toEqual({ read: true, createaccount: true });
  });

  it('names the project namespace after the site unless it is set', () => {
    expect(mergeConfig(defaults, { siteName: 'Acme Docs' }).metaNamespace).toBe('Acme Docs');
    expect(mergeConfig(defaults, { siteName: 'Acme Docs', metaNamespace: 'Project' }).metaNamespace).toBe('Project');
    expect(mergeConfig(defaults, {}).metaNamespace).toBe('Kakia Wiki');
  });

  it('rejects unknown options and a default skin that is not offered', () => {
    expect(() => mergeConfig(defaults, { nope: 1 } as never)).toThrow(/unknown option "nope"/);
    expect(() => mergeConfig(defaults, { skins: ['vector'], defaultSkin: 'docs' })).toThrow(/defaultSkin "docs"/);
  });
});
