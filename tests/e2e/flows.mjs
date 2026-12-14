// End-to-end smoke test against a running dev server: node tests/e2e/flows.mjs [baseURL]
import { createRequire } from 'node:module';
// Resolve Playwright from the project or a global install.
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const BASE = process.argv[2] ?? 'http://localhost:4321';
const SHOTS = process.env.SHOTS;
const run = Date.now().toString(36);
const admin = `Admin${run}`;
const bob = `Bob${run}`;
const pw = 'correct horse battery';
const results = [];

async function step(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
    console.log('✓', name);
  } catch (e) {
    results.push(['FAIL', name]);
    console.log('✗', name, '\n   ', e.message.split("\n").slice(0, 14).join('\n    '));
  }
}

const browser = await chromium.launch();
const ctxA = await browser.newContext({ deviceScaleFactor: 1 });
const ctxB = await browser.newContext();
const ctxAnon = await browser.newContext();
const a = await ctxA.newPage();
const b = await ctxB.newPage();
const anon = await ctxAnon.newPage();

/** Click a link that some skins keep in a dropdown menu (<details>): open the menu first. */
async function clickMenuItem(page, selector) {
  await page.locator(selector).evaluate((el) => el.closest('details')?.setAttribute('open', ''));
  await page.click(selector);
}

async function signup(page, name) {
  await page.goto(`${BASE}/wiki/Special:CreateAccount`);
  await page.fill('input[name=wpName]', name);
  await page.fill('input[name=wpPassword]', pw);
  await page.fill('input[name=retype]', pw);
  await page.click('button.cdx-button--weight-primary');
  await page.waitForLoadState();
}

async function edit(page, title, text, summary = '', extra = '') {
  await page.goto(`${BASE}/w/index.php?title=${encodeURIComponent(title)}&action=edit${extra}`);
  await page.fill('#wpTextbox1', text);
  if (summary) await page.fill('#wpSummary', summary);
  await page.click('button[name=wpSave]');
  await page.waitForLoadState();
}

const page1 = `Test page ${run}`;

/** Mail "sent" to `to` by the development provider (MAIL_PROVIDER=outbox), read from local D1. */
function outbox(to) {
  const sql = `SELECT mo_subject AS subject, mo_text AS text FROM mail_outbox WHERE mo_to = '${to.replace(/'/g, "''")}' ORDER BY mo_id`;
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(out)[0].results;
}
const linkIn = (mail, path) => new RegExp(`https?://[^\\s]+${path}/[A-Za-z0-9_-]+`).exec(mail.text)?.[0];

await step('anonymous users cannot edit (default config)', async () => {
  await anon.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  assert.match(await anon.textContent('.cdx-message--error'), /log in to edit/);
  assert.equal(await anon.locator('button[name=wpSave]').count(), 0);
});

await step('account creation logs in; first account on a fresh wiki becomes sysop', async () => {
  await signup(a, admin);
  assert.match(a.url(), new RegExp(`/wiki/User:${admin}`));
  assert.equal(await a.textContent('.pt-userpage'), admin);
  await a.goto(`${BASE}/wiki/Special:UserRights/${admin}`);
  const groups = await a.textContent('.intro');
  console.log('    groups:', groups.replace(/\s+/g, ' ').trim());
});

await step('duplicate and invalid user names are rejected', async () => {
  await signup(anon, admin);
  assert.match(await anon.textContent('.cdx-message--error'), /already in use/);
  await signup(anon, 'bad[name]');
  assert.match(await anon.textContent('.cdx-message--error'), /not valid/);
});

await step('create a page with wikitext; red and blue links', async () => {
  await edit(a, page1, `'''Bold''' and ''italic''. Link to [[Main Page]] and [[Nonexistent ${run}]].\n\n== Section A ==\nText A\n\n== Section B ==\nText B ~~~~\n\n* one\n** two\n# three\n\n{| class="wikitable"\n! H1 !! H2\n|-\n| a || b\n|}\n[[Category:Tests]]`, 'first version');
  assert.match(a.url(), /\/wiki\/Test_page_/);
  assert.equal(await a.textContent('#firstHeading'), page1);
  assert.equal(await a.locator('.mw-parser-output b').first().textContent(), 'Bold');
  assert.equal(await a.locator('.mw-parser-output a[href="/wiki/Main_Page"]').count(), 1);
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="Nonexistent ${run}"]`).count(), 1);
  assert.match(await a.getAttribute(`.mw-parser-output a.new[title^="Nonexistent"]`, 'href'), /action=edit&redlink=1/);
  assert.equal(await a.locator('table.wikitable th').count(), 2);
  assert.match(await a.textContent('.mw-parser-output'), new RegExp(`${admin} \\(talk\\)`));
  assert.match(await a.textContent('#catlinks'), /Tests/);
});

await step('section edit replaces only that section', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit&section=1`);
  const text = await a.inputValue('#wpTextbox1');
  assert.equal(text, '== Section A ==\nText A');
  assert.match(await a.inputValue('#wpSummary'), /\/\* Section A \*\//);
  await a.fill('#wpTextbox1', '== Section A ==\nText A, edited');
  await a.click('button[name=wpSave]');
  await a.waitForLoadState();
  assert.match(a.url(), /#Section_A$/);
  const body = await a.textContent('.mw-parser-output');
  assert.match(body, /Text A, edited/);
  assert.match(body, /Text B/);
});

await step('preview and show changes do not save', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  const orig = await a.inputValue('#wpTextbox1');
  await a.fill('#wpTextbox1', orig + '\nPreview only');
  await a.click('button[name=wpPreview]');
  await a.waitForLoadState();
  assert.match(await a.textContent('#wikiPreview'), /Preview only/);
  assert.equal(await a.inputValue('#wpTextbox1'), orig + '\nPreview only');
  await a.click('button[name=wpDiff]');
  await a.waitForLoadState();
  assert.ok((await a.locator('#wikiDiff .diff-addedline').count()) >= 1);
  await a.goto(`${BASE}/wiki/${encodeURIComponent(page1.replace(/ /g, '_'))}`);
  assert.doesNotMatch(await a.textContent('.mw-parser-output'), /Preview only/);
});

await step('history lists revisions; diff between them', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=history`);
  const items = a.locator('#pagehistory li');
  assert.equal(await items.count(), 2);
  assert.match(await items.nth(1).textContent(), /first version/);
  await a.click('button.historysubmit');
  await a.waitForLoadState();
  assert.match(await a.textContent('table.diff'), /edited/);
  assert.ok(await a.locator('.diff-addedline .diffchange').count() >= 1);
});

await step('old revision view shows navigation', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=history`);
  await a.locator('#pagehistory li').nth(1).locator('a.mw-changeslist-date').click();
  await a.waitForLoadState();
  assert.match(await a.textContent('#mw-revision-info'), /Revision as of/);
  assert.doesNotMatch(await a.textContent('.mw-parser-output'), /edited/);
});

await step('second user signs up and is not sysop', async () => {
  await signup(b, bob);
  await b.goto(`${BASE}/wiki/Special:UserRights/${bob}`);
  assert.match(await b.textContent('.intro'), /\(none\)/);
  assert.equal(await b.locator('#ca-protect').count(), 0);
});

await step('edit conflict is detected', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  await b.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  await a.fill('#wpTextbox1', (await a.inputValue('#wpTextbox1')) + '\nAdmin change');
  await a.click('button[name=wpSave]');
  await a.waitForLoadState();
  await b.fill('#wpTextbox1', (await b.inputValue('#wpTextbox1')) + '\nBob change');
  await b.click('button[name=wpSave]');
  await b.waitForLoadState();
  assert.match(await b.textContent('#firstHeading'), /Edit conflict/);
  assert.match(await b.inputValue('#wpTextbox1'), /Admin change/);
  assert.match(await b.inputValue('#wpTextbox2'), /Bob change/);
});

await step('non-conflicting section edits merge automatically', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit&section=1`);
  await b.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit&section=2`);
  await a.fill('#wpTextbox1', '== Section A ==\nA by admin');
  await a.click('button[name=wpSave]');
  await a.waitForLoadState();
  await b.fill('#wpTextbox1', '== Section B ==\nB by bob');
  await b.click('button[name=wpSave]');
  await b.waitForLoadState();
  const body = await b.textContent('.mw-parser-output');
  assert.match(body, /A by admin/);
  assert.match(body, /B by bob/);
});

await step('talk page: add topic with signature', async () => {
  await b.goto(`${BASE}/w/index.php?title=Talk:${encodeURIComponent(page1)}&action=edit&section=new`);
  await b.fill('#wpSummary', 'A question');
  await b.fill('#wpTextbox1', 'Why? ~~~~');
  await b.click('button[name=wpSave]');
  await b.waitForLoadState();
  assert.match(await b.textContent('.mw-parser-output h2'), /A question/);
  assert.match(await b.textContent('.mw-parser-output'), new RegExp(`${bob} \\(talk\\)`));
});

await step('protect page (sysop only); others see "View source"', async () => {
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=protect`);
  await a.check('input[value=sysop]');
  await a.fill('#mwProtect-reason', 'testing');
  await a.click('form.wiki-form button.cdx-button--weight-primary');
  await a.waitForLoadState();
  await b.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  assert.match(await b.textContent('#firstHeading'), /View source/);
  assert.match(await b.textContent('.cdx-message--error'), /protected/);
  // Forged POST is refused too.
  const token = await b.inputValue('input[name=wpEditToken]');
  const res = await b.request.post(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=submit`, {
    form: { wpTextbox1: 'vandalism', wpEditToken: token, wpBaseRevId: '0', wpSave: '1', wpSection: '' },
    headers: { Origin: BASE },
  });
  assert.equal(res.status(), 403);
  // Sysop can still edit.
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  assert.equal(await a.locator('button[name=wpSave]').count(), 1);
  await a.goto(`${BASE}/wiki/Special:ProtectedPages`);
  assert.match(await a.textContent('.special-list'), new RegExp(page1));
});

await step('CSRF: edit without a valid token is refused', async () => {
  const res = await b.request.post(`${BASE}/w/index.php?title=CSRF_${run}&action=submit`, {
    form: { wpTextbox1: 'x', wpEditToken: 'wrong-token-wrong-token', wpBaseRevId: '0', wpSave: '1' },
    headers: { Origin: BASE },
  });
  assert.equal(res.status(), 400);
  const missing = await anon.request.get(`${BASE}/wiki/CSRF_${run}`);
  assert.equal(missing.status(), 404);
});

await step('XSS attempts are neutralised', async () => {
  const evil = `XSS ${run}`;
  await edit(b, evil, `<script>window.pwned=1</script>\n<img src=x onerror="window.pwned=1">\n<span onmouseover="window.pwned=1" style="background:url(javascript:alert(1))">hover</span>\n[javascript:window.pwned=1 click]\n{| class="x" onclick="window.pwned=1"\n| cell\n|}\n<div style="x:expression(alert(1))">e</div>`);
  const bad = await b.evaluate(() => {
    const root = document.querySelector('.mw-parser-output');
    const found = [];
    for (const el of root.querySelectorAll('*')) {
      if (['SCRIPT', 'IMG', 'IFRAME', 'OBJECT'].includes(el.tagName)) found.push(el.tagName);
      for (const attr of el.attributes) {
        if (attr.name.startsWith('on')) found.push(attr.name);
        if (/javascript:/i.test(attr.value) && attr.name !== 'title') found.push(`${attr.name}=${attr.value}`);
        if (attr.name === 'style' && /url\(|expression/i.test(attr.value)) found.push(attr.value);
      }
    }
    return found;
  });
  assert.deepEqual(bad, []);
  assert.match(await b.textContent('.mw-parser-output'), /<script>window.pwned=1<\/script>/, 'shown as text');
  assert.equal(await b.evaluate(() => window.pwned), undefined);
});

await step('block user prevents editing; unblock restores it', async () => {
  await a.goto(`${BASE}/wiki/Special:Block/${bob}`);
  await a.fill('input[name=wpReason]', 'spam');
  await a.click('form.wiki-form button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('.cdx-message--success'), /blocked/);
  await b.goto(`${BASE}/w/index.php?title=Sandbox_${run}&action=edit`);
  assert.match(await b.textContent('.cdx-message--error'), /blocked from editing/);
  await b.goto(`${BASE}/w/index.php?title=User_talk:${bob}&action=edit`);
  assert.equal(await b.locator('button[name=wpSave]').count(), 1, 'can edit own talk page');
  await a.goto(`${BASE}/wiki/Special:BlockList`);
  assert.match(await a.textContent('.special-list'), new RegExp(bob));
  await a.goto(`${BASE}/wiki/Special:Unblock/${bob}`);
  await a.click('form.wiki-form button.cdx-button--weight-primary');
  await a.waitForLoadState();
  await b.goto(`${BASE}/w/index.php?title=Sandbox_${run}&action=edit`);
  assert.equal(await b.locator('button[name=wpSave]').count(), 1);
});

await step('bureaucrat grants sysop; log records it', async () => {
  await a.goto(`${BASE}/wiki/Special:UserRights/${bob}`);
  await a.check('input[name=groups][value=sysop]');
  await a.click('form.wiki-form button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('.intro'), /sysop/);
  await b.goto(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=edit`);
  assert.equal(await b.locator('button[name=wpSave]').count(), 1, 'new sysop can edit protected page');
  await a.goto(`${BASE}/wiki/Special:Log/rights`);
  assert.match(await a.textContent('.special-list'), /changed group membership/);
});

await step('templates: parameters, parser functions, noinclude, subst and red links', async () => {
  const tpl = `Template:Greet ${run}`;
  const user = `Uses template ${run}`;
  await edit(a, tpl, 'Hello, {{{1|world}}}!{{#if:{{{2|}}}| Two={{{2}}}|}}<noinclude>\nDocs for the template.</noinclude>\n== Tpl heading ==');
  assert.match(await a.textContent('.mw-parser-output'), /Docs for the template/);
  await edit(a, user, `== Own ==\n{{Greet ${run}|Astro|x}}\n\n{{Missing template ${run}}}\n\n{{subst:Greet ${run}|Saved}}`);
  const body = await a.textContent('.mw-parser-output');
  assert.match(body, /Hello, Astro!Two=x/); // #if trims its result, like MediaWiki
  assert.match(body, /Hello, Saved!/);
  assert.doesNotMatch(body, /Docs for the template/);
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="Template:Missing template ${run}"]`).count(), 1);
  // Three headings: "Own", the transcluded template's, and the one subst: copied into the page.
  // Only the page's own two get [edit] links, numbered 1 and 2.
  assert.equal(await a.locator('.mw-parser-output h2').count(), 3);
  assert.equal(await a.locator('.mw-editsection').count(), 2);
  assert.equal(await a.locator('.mw-editsection a[href*="section=2"]').count(), 1);
  // subst: was expanded when saving.
  const raw = await (await a.request.get(`${BASE}/w/index.php?title=${encodeURIComponent(user)}&action=raw`)).text();
  assert.match(raw, /Hello, Saved!/);
  assert.doesNotMatch(raw, /subst:/);
  assert.match(raw, new RegExp(`\\{\\{Greet ${run}\\|Astro\\|x\\}\\}`));
  // The edit form lists the templates used.
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(user)}&action=edit`);
  const used = await a.textContent('.templatesUsed');
  assert.match(used, new RegExp(`Template:Greet ${run}`));
  assert.match(used, new RegExp(`Template:Missing template ${run}`));
  // Template changes show up straight away.
  await edit(a, tpl, 'Howdy, {{{1}}}.');
  await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
  assert.match(await a.textContent('.mw-parser-output'), /Howdy, Astro\./);
});

await step('link tables: WhatLinksHere, wanted pages, RefreshLinks', async () => {
  const wlh = async (target) => {
    await a.goto(`${BASE}/wiki/Special:WhatLinksHere/${encodeURIComponent(target.replace(/ /g, '_'))}`);
    return a.textContent('#bodyContent');
  };
  assert.match(await wlh(`Template:Greet ${run}`), new RegExp(`Uses template ${run} \\(transclusion\\)`));
  assert.match(await wlh('Main Page'), new RegExp(page1));
  await a.goto(`${BASE}/wiki/Special:WantedPages`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`Nonexistent ${run} \\(1 link\\)`));
  await a.goto(`${BASE}/wiki/Special:WantedTemplates`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`Template:Missing template ${run}`));
  await edit(a, `Cat member ${run}`, `In a category. [[Category:Wanted cat ${run}]]`);
  await a.goto(`${BASE}/wiki/Special:WantedCategories`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`Category:Wanted cat ${run} \\(1 member\\)`));
  // Sidebar link from an article.
  await a.goto(`${BASE}/wiki/${encodeURIComponent(page1.replace(/ /g, '_'))}`);
  assert.equal(await a.locator('a:text("What links here")').count(), 1);
  // RefreshLinks runs in batches until done; ordinary users can't use it.
  await anon.goto(`${BASE}/wiki/Special:RefreshLinks`);
  assert.match(await anon.textContent('#bodyContent'), /do not have permission/);
  await a.goto(`${BASE}/wiki/Special:RefreshLinks`);
  for (let i = 0; i < 20; i++) {
    await a.click('button.cdx-button--weight-primary');
    await a.waitForLoadState();
    if (/Done\./.test(await a.textContent('#bodyContent'))) break;
  }
  assert.match(await a.textContent('.cdx-message--success'), /Done\. Link tables are up to date/);
  assert.match(await wlh(`Template:Greet ${run}`), new RegExp(`Uses template ${run}`));
});

await step('parser cache: hit after save, invalidated by template edits and page creation, purge', async () => {
  const tpl = `Template:CacheT ${run}`;
  const user = `Cache user ${run}`;
  const target = `Cache target ${run}`;
  const view = async () => {
    await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
    return a.content();
  };
  await edit(a, tpl, 'version one');
  await edit(a, user, `{{CacheT ${run}}} [[${target}]]`);
  let html = await view();
  assert.match(html, /Parser cache hit/); // the save already rendered it
  assert.match(html, /version one/);
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="${target}"]`).count(), 1);
  // Editing the template invalidates the page that uses it.
  await edit(a, tpl, 'version two');
  html = await view();
  assert.match(html, /Parser cache miss/);
  assert.match(html, /version two/);
  assert.match(await view(), /Parser cache hit/);
  // Creating the linked page turns the red link blue.
  await edit(a, target, 'Now it exists.');
  html = await view();
  assert.match(html, /Parser cache miss/);
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="${target}"]`).count(), 0);
  assert.equal(await a.locator(`.mw-parser-output a[title="${target}"]`).count(), 1);
  // Purge needs a POST.
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(user)}&action=purge`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.content(), /Parser cache miss/);
  // Time-dependent pages are cached too, but only for an hour.
  await edit(a, `Clock ${run}`, '{{CURRENTYEAR}}');
  await a.goto(`${BASE}/wiki/Clock_${run}`);
  assert.match(await a.content(), /Parser cache hit/);
});

await step('category pages list subcategories and pages by sort key; hidden categories', async () => {
  const cat = `Fruit ${run}`;
  await edit(a, `Category:Hidden ${run}`, '__HIDDENCAT__ Tracking category.');
  await edit(a, `Apple ${run}`, `An apple. [[Category:${cat}]] [[Category:Hidden ${run}]]`);
  await edit(a, `Banana ${run}`, `A banana. [[Category:${cat}]]`);
  await edit(a, `Cherry ${run}`, `A cherry. [[Category:${cat}|Aardvark]]`);
  await edit(a, `Date ${run}`, `{{DEFAULTSORT:Zzz}}A date. [[Category:${cat}]]`);
  await edit(a, `Category:Berries ${run}`, `Berries. [[Category:${cat}]]`);
  await edit(a, `Strawberry ${run}`, `[[Category:Berries ${run}]]`);
  // The category page itself doesn't exist, but still lists its members.
  await a.goto(`${BASE}/wiki/Category:${encodeURIComponent(cat.replace(/ /g, '_'))}`);
  assert.match(await a.textContent('.noarticletext'), /There is currently no text/);
  assert.deepEqual(await a.locator('#mw-pages li').allTextContents(), [`Cherry ${run}`, `Apple ${run}`, `Banana ${run}`, `Date ${run}`]);
  assert.deepEqual(await a.locator('#mw-pages h3').allTextContents(), ['A', 'B', 'Z']);
  assert.match(await a.textContent('#mw-pages'), /The following 4 pages are in this category, out of 4 total/);
  assert.match(await a.textContent('#mw-subcategories'), new RegExp(`Berries ${run} \\(1 P\\)`));
  // Hidden categories aren't shown on member pages.
  await a.goto(`${BASE}/wiki/Apple_${run}`);
  const catlinks = await a.textContent('#catlinks');
  assert.match(catlinks, new RegExp(cat));
  assert.doesNotMatch(catlinks, /Hidden/);
  await a.goto(`${BASE}/wiki/Category:Hidden_${run}`);
  assert.match(await a.textContent('#bodyContent'), /This category is a hidden category/);
  await a.goto(`${BASE}/wiki/Special:Categories?from=${encodeURIComponent(cat)}`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`${cat} \\(5 members\\)`));
});

await step('undo an older edit (three-way merge) and rollback', async () => {
  const p = `Undo test ${run}`;
  const raw = async () => (await a.request.get(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=raw`)).text();
  const history = async () => a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=history`);
  await edit(a, p, 'line one\nline two\nline three\nline four');
  await edit(b, p, 'line one\nline TWO by bob\nline three\nline four');
  await edit(a, p, 'line one\nline TWO by bob\nline three\nline four edited');
  // Undo Bob's edit from the history page; the later edit to line four is kept.
  await history();
  await a.locator('#pagehistory li').nth(1).locator('a:text("undo")').click();
  await a.waitForLoadState();
  assert.equal(await a.inputValue('#wpTextbox1'), 'line one\nline two\nline three\nline four edited');
  assert.match(await a.inputValue('#wpSummary'), new RegExp(`^Undo revision \\d+ by \\[\\[Special:Contributions/${bob}`));
  assert.match(await a.textContent('#bodyContent'), /The edit can be undone/);
  assert.ok((await a.locator('#wikiDiff .diff-deletedline').count()) >= 1);
  await a.click('button[name=wpSave]');
  await a.waitForLoadState();
  assert.equal(await raw(), 'line one\nline two\nline three\nline four edited');
  // Once line two has changed again, undoing Bob's edit conflicts and is refused.
  await edit(a, p, 'line one\nline two again\nline three\nline four edited');
  await history();
  await a.locator('#pagehistory li').nth(3).locator('a:text("undo")').click();
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), /could not be undone due to conflicting intermediate edits/);
  // Rollback: two edits by Bob go back to the admin's version in one click.
  await edit(b, p, 'vandalism 1');
  await edit(b, p, 'vandalism 2');
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=history`);
  await a.click('.mw-rollback-link a:text("rollback 2 edits")');
  await a.waitForLoadState();
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), new RegExp(`Reverted edits by ${bob}`));
  assert.equal(await raw(), 'line one\nline two again\nline three\nline four edited');
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=history`);
  assert.match(await a.textContent('#pagehistory li:first-child'), new RegExp(`Reverted edits by ${bob}`));
  // Rolling back again finds nothing to do; anonymous users can't roll back.
  await anon.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=rollback&from=${encodeURIComponent(bob)}`);
  assert.match(await anon.textContent('#bodyContent'), /do not have permission/);
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=rollback&from=${encodeURIComponent(bob)}`);
  assert.match(await a.textContent('#bodyContent'), /someone else has edited the page since/);
});

await step('move, delete and undelete pages', async () => {
  const src = `Move source ${run}`;
  const dst = `Move target ${run}`;
  const blocker = `Move blocker ${run}`;
  const linker = `Move linker ${run}`;
  const url = (t, q = '') => `${BASE}/w/index.php?title=${encodeURIComponent(t)}${q}`;
  const raw = async (t) => (await a.request.get(url(t, '&action=raw'))).text();
  const move = async (from, to) => {
    await a.goto(`${BASE}/wiki/Special:MovePage/${encodeURIComponent(from)}`);
    await a.fill('input[name=wpNewTitle]', to);
    await a.fill('textarea[name=wpReason]', 'better name');
    await a.click('button.cdx-button--weight-primary');
    await a.waitForLoadState();
    return a.textContent('#bodyContent');
  };
  await edit(a, src, 'Original text');
  await edit(a, src, 'Second revision');
  await edit(a, `Talk:${src}`, 'Talk text');
  await edit(a, linker, `See [[${src}]] and [[${dst}]].`);
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="${dst}"]`).count(), 1);
  await edit(a, blocker, 'In the way');

  // Anonymous users cannot move; the Move tab leads to Special:MovePage.
  await anon.goto(`${BASE}/wiki/Special:MovePage/${encodeURIComponent(src)}`);
  assert.match(await anon.textContent('#bodyContent'), /log in to move pages/);
  await a.goto(url(src));
  await clickMenuItem(a, '#ca-move a');
  await a.waitForLoadState();
  assert.match(await a.textContent('#firstHeading'), new RegExp(`Move ${src}`));

  // Move with the talk page; the old title becomes a redirect.
  let text = await move(src, dst);
  assert.match(text, new RegExp(`"${src}" has been moved to "${dst}". A redirect has been created.`));
  assert.match(text, new RegExp(`"Talk:${src}" has been moved to "Talk:${dst}"`));
  assert.equal(await raw(dst), 'Second revision');
  assert.equal(await raw(`Talk:${dst}`), 'Talk text');
  assert.equal(await raw(src), `#REDIRECT [[${dst}]]`);
  await a.goto(`${BASE}/wiki/${encodeURIComponent(src.replace(/ /g, '_'))}`);
  assert.equal(await a.textContent('#firstHeading'), dst);
  await a.goto(url(dst, '&action=history'));
  assert.equal(await a.locator('#pagehistory li').count(), 3);
  assert.match(await a.textContent('#pagehistory li:first-child'), new RegExp(`moved page ${src} to ${dst}: better name`));
  // Links to the new title turn blue.
  await a.goto(url(linker));
  assert.equal(await a.locator(`.mw-parser-output a.new[title^="${dst}"]`).count(), 0);
  await a.goto(`${BASE}/wiki/Special:Log/move`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`moved page ${src} to ${dst}`));

  // Moving back over the redirect is allowed; moving onto a real page needs "delete and move".
  text = await move(dst, src);
  assert.match(text, /has been moved to/);
  assert.equal(await raw(src), 'Second revision');
  text = await move(src, blocker);
  assert.match(text, /already exists. Do you want to delete it/);
  await a.check('input[name=wpDeleteAndMove]', { force: true });
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  text = await a.textContent('#bodyContent');
  assert.match(text, new RegExp(`"${src}" has been moved to "${blocker}"`));
  assert.equal(await raw(blocker), 'Second revision');

  // Delete: automatic reason, then the page is gone and links to it are red again.
  await b.goto(url(blocker, '&action=edit'));
  await a.goto(url(blocker));
  await clickMenuItem(a, '#ca-delete a');
  await a.waitForLoadState();
  assert.match(await a.inputValue('input[name=wpReason]'), /content was: "Second revision"/);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), new RegExp(`"${blocker}" has been deleted`));
  const gone = await a.goto(url(blocker));
  assert.equal(gone.status(), 404);
  assert.match(await a.textContent('#bodyContent'), /This page has been deleted/);
  // 5 revisions of the moved page (2 edits + 3 null revisions) and 1 of the page it replaced.
  assert.match(await a.textContent('#bodyContent'), /View or undelete 6 deleted edits/);
  await anon.goto(url(blocker));
  assert.equal(await anon.locator('text=View or undelete').count(), 0);

  // Saving an edit started before the deletion warns instead of silently recreating.
  await b.fill('#wpTextbox1', 'Stale edit');
  await b.click('button[name=wpSave]');
  await b.waitForLoadState();
  assert.match(await b.textContent('#bodyContent'), /deleted since you started editing/);
  assert.equal(await b.inputValue('#wpTextbox1'), 'Stale edit');

  // Undelete everything, with the original revision IDs.
  await a.click('text=View or undelete 6 deleted edits');
  await a.waitForLoadState();
  assert.equal(await a.locator('.mw-undelete-revlist li').count(), 6);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), /6 revisions have been restored/);
  assert.equal(await raw(blocker), 'Second revision');
  await a.goto(url(blocker, '&action=history'));
  assert.equal(await a.locator('#pagehistory li').count(), 6);
  await a.goto(`${BASE}/wiki/Special:Log/delete`);
  assert.match(await a.textContent('#bodyContent'), new RegExp(`restored page ${blocker} \\(6 revisions\\)`));
  assert.match(await a.textContent('#bodyContent'), new RegExp(`deleted page ${blocker}`));
});

await step('watchlist: watch star, unseen changes, edit and raw editor', async () => {
  const w = `Watched ${run}`;
  const other = `Also watched ${run}`;
  const url = (t, q = '') => `${BASE}/w/index.php?title=${encodeURIComponent(t)}${q}`;
  const watchlistRows = async () => {
    await a.goto(`${BASE}/wiki/Special:Watchlist`);
    return a.locator('.changeslist li', { hasText: w });
  };
  // Pages you create are watched by default, with their talk page.
  await edit(a, w, 'Watch me');
  assert.equal(await a.locator('#ca-unwatch').count(), 1);
  await a.goto(url(`Talk:${w}`));
  assert.equal(await a.locator('#ca-unwatch').count(), 1);
  // Someone else's edit shows in bold until the page is visited.
  await edit(b, w, 'Watch me, edited by Bob');
  let rows = await watchlistRows();
  assert.ok((await rows.count()) >= 2);
  assert.match(await rows.first().getAttribute('class'), /mw-changeslist-line-watched/);
  assert.match(await a.textContent('.watchlist-header'), /Mark all pages as seen/);
  await a.goto(url(w));
  rows = await watchlistRows();
  assert.doesNotMatch((await rows.first().getAttribute('class')) ?? '', /mw-changeslist-line-watched/);
  // The star toggles; unchecking "Watch this page" when saving unwatches too.
  await a.goto(url(w));
  await a.click('#ca-unwatch button');
  await a.waitForLoadState();
  assert.equal(await a.locator('#ca-watch').count(), 1);
  assert.equal(await (await watchlistRows()).count(), 0);
  await a.goto(url(w));
  await a.click('#ca-watch button');
  await a.waitForLoadState();
  assert.equal(await a.locator('#ca-unwatch').count(), 1);
  await a.goto(url(w, '&action=edit'));
  assert.equal(await a.isChecked('#wpWatchthis'), true);
  await a.fill('#wpTextbox1', 'Watch me, third version');
  await a.uncheck('#wpWatchthis', { force: true });
  await a.click('button[name=wpSave]');
  await a.waitForLoadState();
  assert.equal(await a.locator('#ca-watch').count(), 1);
  // The raw editor replaces the list; the normal editor removes checked titles.
  await a.goto(`${BASE}/wiki/Special:EditWatchlist/raw`);
  await a.fill('textarea[name=wpTitles]', `${w}\n${other}`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), /Your watchlist has been updated/);
  await a.goto(`${BASE}/wiki/Special:EditWatchlist`);
  assert.equal(await a.locator(`.mw-watchlist-titles input[value="${w}"]`).count(), 1);
  assert.equal(await a.locator(`.mw-watchlist-titles input[value="${other}"]`).count(), 1);
  await a.check(`.mw-watchlist-titles input[value="${other}"]`, { force: true });
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('#bodyContent'), /1 title was removed/);
  assert.equal(await a.locator(`.mw-watchlist-titles input[value="${other}"]`).count(), 0);
  // Moving a page keeps it on the watchlist under the new name.
  await a.goto(`${BASE}/wiki/Special:MovePage/${encodeURIComponent(w)}`);
  await a.fill('input[name=wpNewTitle]', `${w} moved`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  await a.goto(url(`${w} moved`));
  assert.equal(await a.locator('#ca-unwatch').count(), 1);
  // Anonymous users have no watchlist.
  await anon.goto(`${BASE}/wiki/Special:Watchlist`);
  assert.match(await anon.textContent('#bodyContent'), /log in/);
  assert.equal(await anon.locator('#ca-watch, #ca-unwatch').count(), 0);
});

await step('full-text search: stemming, highlights, intitle:, namespaces, paging, deletions', async () => {
  const word = `zyx${run}`;
  const search = async (q, extra = '') => {
    await anon.goto(`${BASE}/wiki/Special:Search?search=${encodeURIComponent(q)}&fulltext=1${extra}`);
    return anon.locator('.mw-search-result-heading a');
  };
  await edit(a, `Search alpha ${run}`, `The quick '''foxes''' were running through the ${word} forest. [[Category:Search ${run}]]`);
  await edit(a, `Search beta ${run}`, `Another ${word} page, about [[Search alpha ${run}|alpha]].`);
  await edit(a, `Search gamma ${word}`, 'Only the title has the word.');
  await edit(a, `Help:Search help ${run}`, `Help text with ${word}.`);
  // Word forms match ("run" finds "running"), and the match is highlighted.
  let hits = await search(`run fox ${word}`);
  assert.equal(await hits.count(), 1);
  assert.equal(await hits.first().getAttribute('title'), `Search alpha ${run}`);
  assert.match(await anon.innerHTML('.searchresult'), /<span class="searchmatch">running<\/span>/);
  // Title matches rank first.
  hits = await search(word);
  assert.equal(await hits.count(), 3);
  assert.equal(await hits.first().getAttribute('title'), `Search gamma ${word}`);
  assert.match(await anon.textContent('.results-info'), /Results 1 – 3 of 3/);
  // intitle:, exclusions, namespaces.
  hits = await search(`intitle:${word}`);
  assert.equal(await hits.count(), 1);
  hits = await search(`${word} -forest`);
  assert.equal(await hits.count(), 2);
  hits = await search(word, '&ns12=1');
  assert.equal(await hits.count(), 1);
  assert.equal(await hits.first().getAttribute('title'), `Help:Search help ${run}`);
  // Paging.
  hits = await search(word, '&limit=2');
  assert.equal(await hits.count(), 2);
  await anon.click('.mw-nextlink');
  await anon.waitForLoadState();
  assert.equal(await anon.locator('.mw-search-result-heading a').count(), 1);
  // FTS5 syntax in the query is harmless.
  const odd = await anon.goto(`${BASE}/wiki/Special:Search?search=${encodeURIComponent(`${word} OR NEAR( "unclosed`)}&fulltext=1`);
  assert.equal(odd.status(), 200);
  assert.match(await anon.textContent('#bodyContent'), /There were no results|Results/);
  // Moved pages are found under their new title; deleted pages disappear.
  await a.goto(`${BASE}/wiki/Special:MovePage/${encodeURIComponent(`Search beta ${run}`)}`);
  await a.fill('input[name=wpNewTitle]', `Search delta ${run}`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  hits = await search(`intitle:delta ${word}`);
  assert.equal(await hits.count(), 1);
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(`Search delta ${run}`)}&action=delete`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  hits = await search(word);
  assert.equal(await hits.count(), 2);
});

await step('anti-spam: blacklisted links, newbie rate limit and the abuse log', async () => {
  const ctxC = await browser.newContext();
  const c = await ctxC.newPage();
  const carol = `Carol${run}`;
  await signup(c, carol);
  const spamPage = `Spam test ${run}`;
  const domain = `spam-site-${run}.example`;
  // A link that was there before it was blacklisted doesn't block later edits.
  await edit(a, spamPage, `Old link: [http://www.${domain}/old old].`);
  await edit(a, 'MediaWiki:Spam-blacklist', `# Blocked domains\nspam-site-${run}\\.example\n`);
  await edit(c, `Spam attempt ${run}`, `Buy now: [https://shop.${domain}/buy cheap]`);
  assert.match(await c.textContent('#bodyContent'), /blocked by the spam filter/);
  assert.match(await c.textContent('#bodyContent'), new RegExp(`shop\\.${domain}`));
  assert.match(await c.inputValue('#wpTextbox1'), /Buy now/);
  await edit(c, spamPage, `Old link: [http://www.${domain}/old old]. Carol was here.`);
  assert.match(await (await a.request.get(`${BASE}/w/index.php?title=${encodeURIComponent(spamPage)}&action=raw`)).text(), /Carol was here/);
  // New accounts may save 8 edits a minute; the blocked save above didn't count.
  let refusedAt = 0;
  for (let i = 1; i <= 9 && !refusedAt; i++) {
    await c.goto(`${BASE}/w/index.php?title=${encodeURIComponent(`Rate ${run}`)}&action=edit`);
    await c.fill('#wpTextbox1', `Edit number ${i}`);
    const [resp] = await Promise.all([c.waitForResponse((r) => r.request().method() === 'POST'), c.click('button[name=wpSave]')]);
    if (resp.status() === 429) refusedAt = i;
  }
  assert.equal(refusedAt, 8);
  assert.match(await c.textContent('#bodyContent'), /limited from performing this action too many times/);
  // Sysops see the refusals in Special:AbuseLog; others can't.
  await a.goto(`${BASE}/wiki/Special:AbuseLog?wpSearchUser=${encodeURIComponent(carol)}`);
  const log = await a.textContent('.special-list');
  assert.match(log, /triggered the spam blacklist, performing the action "edit"/);
  assert.match(log, /triggered a rate limit, performing the action "edit"/);
  await c.goto(`${BASE}/wiki/Special:AbuseLog`);
  assert.match(await c.textContent('#bodyContent'), /do not have permission/);
  await ctxC.close();
});

await step('references: footnotes, named reuse, groups and {{reflist}}', async () => {
  const p = `Cited ${run}`;
  await edit(a, `Template:Reflist ${run}`, '<div class="reflist"><references /></div>');
  await edit(
    a,
    p,
    `Water is wet.<ref>[https://example.org A source], p. 1</ref> Fire is hot.<ref name="b">Book ''B''</ref> Again.<ref name="b" />\n` +
      `A note.<ref group="note">Just a note</ref>\n== Notes ==\n<references group="note" />\n== References ==\n{{Reflist ${run}}}`,
  );
  assert.equal(await a.locator('sup.reference').count(), 4);
  assert.equal(await a.locator('sup.reference').nth(0).textContent(), '[1]');
  assert.equal(await a.locator('sup.reference').nth(2).textContent(), '[2]');
  assert.equal(await a.locator('sup.reference').nth(3).textContent(), '[note 1]');
  assert.equal(await a.locator('.reflist ol.references > li').count(), 2);
  assert.equal(await a.locator('ol.references[data-mw-group="note"] > li').count(), 1);
  assert.match(await a.textContent('.reflist ol.references > li:nth-child(2)'), /↑ a b Book B/);
  assert.equal(await a.locator('.reflist .reference-text a.external').count(), 1);
  // Superscripts and back-links point at each other.
  await a.click('sup.reference >> nth=1');
  assert.equal(await a.evaluate(() => location.hash), '#cite_note-b-2');
  await a.click('#cite_note-b-2 .mw-cite-backlink a >> text=b');
  assert.equal(await a.evaluate(() => location.hash), '#cite_ref-b_2-1');
  // Refs without a list show MediaWiki's error.
  await a.goto(`${BASE}/w/index.php?title=${encodeURIComponent(p)}&action=edit`);
  await a.fill('#wpTextbox1', 'Claim.<ref>Orphan</ref>');
  await a.click('button[name=wpPreview]');
  await a.waitForLoadState();
  assert.match(await a.textContent('#wikiPreview'), /Cite error: There are <ref> tags on this page/);
});

await step('email: confirmation, password reset, change of address and notifications', async () => {
  const ctxD = await browser.newContext();
  const d = await ctxD.newPage();
  const ctxR = await browser.newContext();
  const r = await ctxR.newPage();
  const dave = `Dave${run}`;
  const mail = `dave-${run}@example.org`;
  await d.goto(`${BASE}/wiki/Special:CreateAccount`);
  await d.fill('input[name=wpName]', dave);
  await d.fill('input[name=wpPassword]', pw);
  await d.fill('input[name=retype]', pw);
  await d.fill('input[name=email]', mail);
  await d.click('button.cdx-button--weight-primary');
  await d.waitForLoadState();
  let mails = outbox(mail);
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /email address confirmation/);
  const confirm = linkIn(mails[0], 'Special:ConfirmEmail');
  assert.ok(confirm, 'confirmation link');

  // Password reset never says whether the account exists, and needs a confirmed address.
  const requestReset = async (field, value) => {
    await r.goto(`${BASE}/wiki/Special:PasswordReset`);
    await r.fill(`input[name=${field}]`, value);
    await r.click('button.cdx-button--weight-primary');
    await r.waitForLoadState();
    return r.textContent('#bodyContent');
  };
  const notice = /If there is a confirmed email address for this account, an email with a password reset link has been sent/;
  assert.match(await requestReset('wpUsername', dave), notice);
  assert.match(await requestReset('wpUsername', `Nobody${run}`), notice);
  assert.equal(outbox(mail).length, 1, 'no reset mail for an unconfirmed address');

  await d.goto(confirm);
  assert.match(await d.textContent('#bodyContent'), /Your email address has been confirmed/);
  await d.goto(`${BASE}/wiki/Special:Preferences`);
  assert.match(await d.textContent('.mw-prefs'), /confirmed on/);

  assert.match(await requestReset('wpEmail', mail), notice);
  mails = outbox(mail);
  assert.equal(mails.length, 2);
  assert.match(mails[1].subject, /password reset/);
  const reset = linkIn(mails[1], 'Special:PasswordReset');
  await r.goto(reset);
  await r.fill('input[name=password]', 'brand new password');
  await r.fill('input[name=retype]', 'brand new password');
  await r.click('button.cdx-button--weight-primary');
  await r.waitForLoadState();
  assert.match(await r.textContent('#bodyContent'), new RegExp(`now logged in as ${dave}`));
  // The link works once, and other sessions were logged out.
  await r.goto(reset);
  assert.match(await r.textContent('#bodyContent'), /invalid or has expired/);
  await d.goto(`${BASE}/wiki/Main_Page`);
  assert.equal(await d.locator('.pt-userpage').count(), 0);

  // Notifications: watched pages (opt-in) and the user talk page (on by default), once per visit.
  await r.goto(`${BASE}/wiki/Special:Preferences`);
  await r.check('input[name=enotifwatchlistpages]', { force: true });
  await r.click('button.cdx-button--weight-primary');
  await r.waitForLoadState();
  assert.match(await r.textContent('#bodyContent'), /preferences have been saved/);
  const watched = `Dave watches ${run}`;
  await edit(r, watched, 'Created by Dave');
  await edit(a, watched, 'Changed by the admin', 'tweak');
  await edit(a, watched, 'Changed again by the admin');
  await edit(a, `User talk:${dave}`, 'Hello Dave ~~~~');
  mails = outbox(mail).slice(2);
  assert.equal(mails.length, 2, mails.map((m) => m.subject).join(' / '));
  assert.match(mails[0].subject, new RegExp(`page ${watched} has been changed by ${admin}`));
  assert.match(mails[0].text, /Editor's summary: tweak/);
  assert.match(mails[1].subject, new RegExp(`page User talk:${dave} has been created by ${admin}`));

  // Changing the address needs the password, re-confirms and warns the old address.
  const newMail = `dave2-${run}@example.org`;
  await r.goto(`${BASE}/wiki/Special:ChangeEmail`);
  await r.fill('input[name=wpPassword]', 'wrong password');
  await r.fill('input[name=wpNewEmail]', newMail);
  await r.click('button.cdx-button--weight-primary');
  await r.waitForLoadState();
  assert.match(await r.textContent('#bodyContent'), /password you entered is incorrect/);
  await r.fill('input[name=wpPassword]', 'brand new password');
  await r.click('button.cdx-button--weight-primary');
  await r.waitForLoadState();
  assert.match(await r.textContent('#bodyContent'), /A confirmation link has been sent/);
  assert.match(outbox(newMail)[0].subject, /email address confirmation/);
  assert.match(outbox(mail).at(-1).subject, /email address changed/);
  await ctxD.close();
  await ctxR.close();
});

await step('redirects are followed with "Redirected from"', async () => {
  await edit(a, `Redirect ${run}`, `#REDIRECT [[${page1}]]`);
  assert.match(await a.textContent('.redirectMsg'), /Redirect to/);
  await a.goto(`${BASE}/wiki/Redirect_${run}`);
  assert.equal(await a.textContent('#firstHeading'), page1);
  assert.match(await a.textContent('#contentSub'), /Redirected from/);
});

await step('recent changes, contributions, all pages, search, random', async () => {
  await anon.goto(`${BASE}/wiki/Special:RecentChanges`);
  assert.match(await anon.textContent('.changeslist'), new RegExp(page1));
  await anon.goto(`${BASE}/wiki/Special:Contributions/${bob}`);
  assert.match(await anon.textContent('.changeslist'), /Talk:/);
  await anon.goto(`${BASE}/wiki/Special:AllPages`);
  assert.match(await anon.textContent('.special-list'), new RegExp(page1));
  await anon.goto(`${BASE}/wiki/Special:Search?search=${encodeURIComponent('B by bob')}&fulltext=1`);
  assert.match(await anon.textContent('.special-list'), new RegExp(page1));
  await anon.goto(`${BASE}/wiki/Special:Search?search=${encodeURIComponent(page1.toLowerCase())}`);
  assert.equal(await anon.textContent('#firstHeading'), page1, '"Go" jumps to an existing page');
  const r = await anon.request.get(`${BASE}/wiki/Special:Random`, { maxRedirects: 0 });
  assert.equal(r.status(), 302);
});

await step('raw action and canonical URL redirects', async () => {
  const raw = await anon.request.get(`${BASE}/w/index.php?title=${encodeURIComponent(page1)}&action=raw`);
  assert.match(raw.headers()['content-type'], /text\/x-wiki/);
  assert.match(await raw.text(), /A by admin/);
  // Only the first letter is case-insensitive, as in MediaWiki.
  const r = await anon.request.get(`${BASE}/wiki/main_Page`, { maxRedirects: 0 });
  assert.equal(r.status(), 301);
  assert.equal(r.headers()['location'], '/wiki/Main_Page');
});

/** A solid-colour RGB PNG of the given size. */
function makePng(width, height, [r, g, bl]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, bl]).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function upload(page, file, dest = '', summary = '', ignoreWarnings = false) {
  await page.goto(`${BASE}/wiki/Special:Upload`);
  await page.setInputFiles('input[name=wpUploadFile]', file);
  if (dest) await page.fill('input[name=wpDestFile]', dest);
  if (summary) await page.fill('textarea[name=wpUploadDescription]', summary);
  await page.click('button.cdx-button--weight-primary');
  await page.waitForLoadState();
  if (ignoreWarnings && (await page.locator('input[name=wpIgnoreWarning]').count())) {
    await page.setInputFiles('input[name=wpUploadFile]', file);
    await page.click('button.cdx-button--weight-primary');
    await page.waitForLoadState();
  }
}

await step('file uploads: Special:Upload, file pages, [[File:]] thumbnails, versions, delete and undelete', async () => {
  const fileName = `Sample ${run}.png`;
  const fileKey = fileName.replace(/ /g, '_');
  const user = `Gallery ${run}`;

  // Logged-out visitors and accounts that aren't autoconfirmed (Carol, from the anti-spam step) can't upload.
  await anon.goto(`${BASE}/wiki/Special:Upload`);
  assert.match(await anon.textContent('#content'), /log in/);
  const ctxC = await browser.newContext();
  const c = await ctxC.newPage();
  await c.goto(`${BASE}/wiki/Special:UserLogin`);
  await c.fill('input[name=wpName]', `Carol${run}`);
  await c.fill('input[name=wpPassword]', pw);
  await c.click('button.cdx-button--weight-primary');
  await c.waitForLoadState();
  await c.goto(`${BASE}/wiki/Special:Upload`);
  assert.match(await c.textContent('#content'), /do not have permission to upload/);
  await ctxC.close();

  // Wrong content for the extension, and an SVG with a script, are refused.
  await upload(a, { name: 'Fake.png', mimeType: 'image/png', buffer: Buffer.from('<html><script>alert(1)</script></html>') });
  assert.match(await a.textContent('.cdx-message--error'), /not a supported image/);
  await upload(a, { name: `Bad ${run}.svg`, mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>') });
  assert.match(await a.textContent('.cdx-message--error'), /cannot be uploaded/);
  await upload(a, { name: `Mismatch ${run}.jpg`, mimeType: 'image/jpeg', buffer: makePng(4, 4, [0, 0, 0]) });
  assert.match(await a.textContent('.cdx-message--error'), /does not match/);

  // A page that uses the file before it exists links to the upload form.
  await edit(a, user, `[[File:${fileName}|thumb|left|200px|A ''red'' [[${page1}|square]]]]\n\nInline [[File:${fileName}|20px|tiny]] and [[Media:${fileName}|download]].`);
  assert.equal(await a.locator('figure[typeof~="mw:Error"] a.new').count(), 1);

  // Upload: the file page shows the file; the page using it now shows it.
  await upload(a, { name: 'red.png', mimeType: 'image/png', buffer: makePng(400, 300, [220, 30, 30]) }, fileName, 'A red square');
  assert.equal(await a.textContent('#firstHeading'), `File:${fileName}`);
  const src = await a.getAttribute('.fullImageLink img', 'src');
  assert.match(src, new RegExp(`^/images/[0-9a-f]{16}/${encodeURIComponent(fileKey)}$`));
  assert.match(await a.textContent('.mw-filepage-resolutioninfo'), /400 × 300 pixels/);
  assert.match(await a.textContent('.mw-parser-output'), /A red square/);
  assert.equal(await a.locator('table.filehistory tr').count(), 2);

  const res = await a.request.get(`${BASE}${src}`);
  assert.equal(res.status(), 200);
  assert.equal(res.headers()['content-type'], 'image/png');
  assert.match(res.headers()['content-security-policy'], /default-src 'none'/);
  assert.match(res.headers()['cache-control'], /immutable/);
  assert.equal((await res.body()).length, makePng(400, 300, [220, 30, 30]).length);
  const current = await a.request.get(`${BASE}/images/${encodeURIComponent(fileKey)}`, { maxRedirects: 0 });
  assert.equal(current.status(), 302);
  assert.equal(current.headers()['location'], src);

  await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
  const fig = a.locator('figure[typeof="mw:File/Thumb"].mw-halign-left');
  assert.equal(await fig.count(), 1);
  assert.equal(await fig.locator('img').getAttribute('width'), '200');
  assert.equal(await fig.locator('img').getAttribute('height'), '150');
  assert.match(await fig.locator('img').getAttribute('src'), /\/images\/thumb\/[0-9a-f]{16}\/200px-/);
  assert.equal(await fig.locator('figcaption i').textContent(), 'red');
  assert.equal(await fig.locator('figcaption a').textContent(), 'square');
  assert.equal(await a.locator('.mw-parser-output p span[typeof="mw:File"] img[width="20"]').count(), 1);
  assert.equal(await a.locator(`a.internal[href="${src}"]`).textContent(), 'download');
  // The thumbnail URL works (resized with Cloudflare Images when configured, the original otherwise).
  const thumb = await a.request.get(`${BASE}${await fig.locator('img').getAttribute('src')}`);
  assert.equal(thumb.status(), 200);
  assert.match(thumb.headers()['content-type'], /^image\//);

  // File usage, the upload log and the file list.
  await a.goto(`${BASE}/wiki/File:${encodeURIComponent(fileKey)}`);
  assert.match(await a.textContent('.mw-imagepage-linkstoimage'), new RegExp(user));
  await a.goto(`${BASE}/wiki/Special:Log/upload`);
  assert.match(await a.textContent('#content'), new RegExp(`uploaded File:${fileName}`));
  await a.goto(`${BASE}/wiki/Special:ListFiles`);
  assert.match(await a.textContent('table.mw-listfiles'), new RegExp(fileName));

  // A new version: warned first, then the history has two versions and pages show the new one.
  await upload(a, { name: 'blue.png', mimeType: 'image/png', buffer: makePng(300, 300, [30, 30, 220]) }, fileName, 'Now blue');
  assert.match(await a.textContent('#content'), /A file with this name already exists/);
  await a.setInputFiles('input[name=wpUploadFile]', { name: 'blue.png', mimeType: 'image/png', buffer: makePng(300, 300, [30, 30, 220]) });
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal(await a.locator('table.filehistory tr').count(), 3);
  assert.match(await a.textContent('.mw-filepage-resolutioninfo'), /300 × 300 pixels/);
  const newSrc = await a.getAttribute('.fullImageLink img', 'src');
  assert.notEqual(newSrc, src);
  assert.equal((await a.request.get(`${BASE}${src}`)).status(), 200, 'old versions stay available');
  await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
  assert.equal(await a.locator('figure[typeof="mw:File/Thumb"] img').getAttribute('height'), '200');

  // Deleting the file page deletes the file; undeleting brings both back.
  await a.goto(`${BASE}/w/index.php?title=File:${encodeURIComponent(fileKey)}&action=delete`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal((await a.request.get(`${BASE}${newSrc}`)).status(), 404);
  await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
  assert.equal(await a.locator('figure[typeof~="mw:Error"]').count(), 1);
  await a.goto(`${BASE}/wiki/Special:Undelete/File:${encodeURIComponent(fileKey)}`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal((await a.request.get(`${BASE}${newSrc}`)).status(), 200);
  await a.goto(`${BASE}/wiki/File:${encodeURIComponent(fileKey)}`);
  assert.equal(await a.locator('table.filehistory tr').count(), 3);

  // Moving the file page renames the file; the extension must stay.
  await a.goto(`${BASE}/wiki/Special:MovePage/File:${encodeURIComponent(fileKey)}`);
  await a.fill('input[name=wpNewTitle]', `File:Renamed ${run}.jpg`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.match(await a.textContent('.cdx-message--error'), /extension/);
  await a.fill('input[name=wpNewTitle]', `File:Renamed ${run}.png`);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  await a.goto(`${BASE}/wiki/File:Renamed_${run}.png`);
  assert.match(await a.getAttribute('.fullImageLink img', 'src'), new RegExp(`/Renamed_${run}\\.png$`));
  // Pages still using the old name show the file through the redirect left behind.
  await a.goto(`${BASE}/wiki/${encodeURIComponent(user.replace(/ /g, '_'))}`);
  assert.match(await a.locator('figure[typeof="mw:File/Thumb"] img').getAttribute('src'), new RegExp(`Renamed_${run}\\.png$`));
});

await step('api.php: siteinfo, login, edit with conflicts, revisions, parse, lists, errors, logout', async () => {
  const ctxApi = await browser.newContext();
  const req = ctxApi.request;
  const api = async (params, post = false) => {
    const res = post
      ? await req.post(`${BASE}/w/api.php`, { form: { format: 'json', ...params } })
      : await req.get(`${BASE}/w/api.php?${new URLSearchParams({ format: 'json', ...params })}`);
    assert.equal(res.status(), 200);
    return res.json();
  };
  const v2 = { formatversion: '2' };

  const si = await api({ action: 'query', meta: 'siteinfo', siprop: 'general|namespaces|statistics', ...v2 });
  assert.match(si.query.general.generator, /^MediaWiki 1\.\d+/);
  assert.equal(si.query.general.articlepath, '/wiki/$1');
  assert.equal(si.query.namespaces['10'].name, 'Template');
  assert.ok(si.query.statistics.edits > 0);
  assert.equal(si.batchcomplete, true);

  // Not logged in: the edit is refused, assert=user fails, writes must be POSTed with a token.
  let tokens = await api({ action: 'query', meta: 'tokens', type: 'csrf|login', ...v2 });
  assert.match(tokens.query.tokens.csrftoken, /\+\\$/);
  let r = await api({ action: 'edit', title: 'API test', text: 'x', token: tokens.query.tokens.csrftoken, ...v2 }, true);
  assert.equal(r.error.code, 'permissiondenied');
  r = await api({ action: 'query', meta: 'userinfo', assert: 'user', ...v2 });
  assert.equal(r.error.code, 'assertuserfailed');
  r = await api({ action: 'edit', title: 'API test', text: 'x', token: tokens.query.tokens.csrftoken });
  assert.equal(r.error.code, 'mustbeposted');
  r = await api({ action: 'nonsense', ...v2 });
  assert.equal(r.error.code, 'badvalue');

  // action=login with a login token, then clientlogin with a wrong password.
  r = await api({ action: 'login', lgname: admin, lgpassword: pw, lgtoken: tokens.query.tokens.logintoken, ...v2 }, true);
  assert.equal(r.login.result, 'Success');
  assert.equal(r.login.lgusername, admin);
  // Logging in changes the tokens: the old one is refused.
  r = await api({ action: 'clientlogin', username: admin, password: 'wrong', logintoken: tokens.query.tokens.logintoken, loginreturnurl: BASE, ...v2 }, true);
  assert.equal(r.error.code, 'badtoken');
  tokens = await api({ action: 'query', meta: 'tokens', type: 'login', ...v2 });
  r = await api({ action: 'clientlogin', username: `Nobody ${run}`, password: 'wrong', logintoken: tokens.query.tokens.logintoken, loginreturnurl: BASE, ...v2 }, true);
  assert.equal(r.clientlogin.status, 'FAIL');
  r = await api({ action: 'query', meta: 'userinfo', uiprop: 'groups|rights', assert: 'user', maxlag: '5', ...v2 });
  assert.equal(r.query.userinfo.name, admin);
  assert.ok(r.query.userinfo.groups.includes('sysop'));

  tokens = await api({ action: 'query', meta: 'tokens', ...v2 });
  const token = tokens.query.tokens.csrftoken;
  const title = `API page ${run}`;
  r = await api({ action: 'edit', title, text: `Created by the API. [[${page1}]]\n\n== One ==\nfirst`, summary: 'via api', token, ...v2 }, true);
  assert.equal(r.edit.result, 'Success');
  assert.equal(r.edit.new, true);
  const firstRev = r.edit.newrevid;
  r = await api({ action: 'edit', title, text: `Created by the API. [[${page1}]]\n\n== One ==\nfirst`, token, ...v2 }, true);
  assert.equal(r.edit.nochange, true);
  r = await api({ action: 'edit', title, section: '1', text: '== One ==\nsecond', baserevid: String(firstRev), token, ...v2 }, true);
  assert.equal(r.edit.oldrevid, firstRev);
  // A full-page edit based on the first revision conflicts with the section edit.
  r = await api({ action: 'edit', title, text: 'stale', baserevid: String(firstRev), token, ...v2 }, true);
  assert.equal(r.error.code, 'editconflict');
  r = await api({ action: 'edit', title, appendtext: '\nappended', token, ...v2 }, true);
  assert.equal(r.edit.result, 'Success');
  r = await api({ action: 'edit', title, text: 'x', createonly: '1', token, ...v2 }, true);
  assert.equal(r.error.code, 'articleexists');
  r = await api({ action: 'edit', title, text: 'x', token: 'bad+\\', ...v2 }, true);
  assert.equal(r.error.code, 'badtoken');

  // prop=revisions with slots, in both format versions.
  r = await api({ action: 'query', prop: 'revisions|info', titles: `${title}|Nonexistent ${run}`, rvprop: 'content|ids|user|comment|timestamp', rvslots: 'main', ...v2 });
  const [missing, pageEntry] = r.query.pages;
  assert.equal(missing.missing, true);
  assert.equal(pageEntry.revisions[0].slots.main.content, `Created by the API. [[${page1}]]\n\n== One ==\nsecond\nappended`);
  assert.equal(pageEntry.revisions[0].user, admin);
  assert.equal(pageEntry.lastrevid, pageEntry.revisions[0].revid);
  r = await api({ action: 'query', prop: 'revisions', titles: title, rvprop: 'content|ids', rvlimit: '2' });
  const v1page = Object.values(r.query.pages)[0];
  assert.equal(v1page.revisions.length, 2);
  assert.match(v1page.revisions[0]['*'], /appended/);
  assert.ok(r.continue.rvcontinue);
  r = await api({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids', rvlimit: '2', rvcontinue: r.continue.rvcontinue, ...v2 });
  assert.equal(r.query.pages[0].revisions[0].revid, firstRev);

  // action=parse.
  r = await api({ action: 'parse', text: `'''Hi''' [[${page1}]] [[Missing ${run}]] {{PAGENAME}}\n== H ==`, title: 'Sandbox', prop: 'text|links|sections', ...v2 });
  assert.match(r.parse.text, /<b>Hi<\/b>/);
  assert.match(r.parse.text, /Sandbox/);
  assert.deepEqual(r.parse.links.map((l) => [l.title, !!l.exists]), [[page1, true], [`Missing ${run}`, false]]);
  assert.equal(r.parse.sections[0].line, 'H');
  r = await api({ action: 'parse', page: title, prop: 'text|revid' });
  assert.match(r.parse.text['*'], /appended/);

  // Lists.
  r = await api({ action: 'query', list: 'allpages', apprefix: title, ...v2 });
  assert.deepEqual(r.query.allpages.map((p) => p.title), [title]);
  r = await api({ action: 'query', list: 'allpages', aplimit: '1', ...v2 });
  assert.ok(r.continue.apcontinue);
  r = await api({ action: 'query', list: 'recentchanges', rcprop: 'title|ids|user|sizes|flags', rclimit: '3', ...v2 });
  assert.equal(r.query.recentchanges[0].title, title);
  assert.equal(r.query.recentchanges[0].user, admin);
  r = await api({ action: 'query', list: 'usercontribs', ucuser: admin, uclimit: '1', ...v2 });
  assert.equal(r.query.usercontribs[0].top, true);
  r = await api({ action: 'query', list: 'search', srsearch: 'appended', ...v2 });
  assert.ok(r.query.search.some((h) => h.title === title));
  assert.ok(r.query.searchinfo.totalhits >= 1);

  // The edits show up in the wiki like any other.
  await anon.goto(`${BASE}/w/index.php?title=${encodeURIComponent(title)}&action=history`);
  assert.equal(await anon.locator('#pagehistory li').count(), 3);

  // Logout ends the session.
  r = await api({ action: 'logout', token, ...v2 }, true);
  assert.deepEqual(Object.keys(r), ['servedby']);
  r = await api({ action: 'query', meta: 'userinfo', ...v2 });
  assert.equal(r.query.userinfo.anon, true);
  await ctxApi.close();
});

await step('login throttle and wrong password', async () => {
  for (let i = 0; i < 5; i++) {
    await anon.goto(`${BASE}/wiki/Special:UserLogin`);
    await anon.fill('input[name=wpName]', bob);
    await anon.fill('input[name=wpPassword]', 'wrong password ' + i);
    await anon.click('button.cdx-button--weight-primary');
    await anon.waitForLoadState();
    assert.match(await anon.textContent('.cdx-message--error'), /Incorrect username or password/);
  }
  await anon.goto(`${BASE}/wiki/Special:UserLogin`);
  await anon.fill('input[name=wpName]', bob);
  await anon.fill('input[name=wpPassword]', pw);
  await anon.click('button.cdx-button--weight-primary');
  await anon.waitForLoadState();
  assert.match(await anon.textContent('.cdx-message--error'), /too many recent login attempts/);
});

await step('skins: useskin, the Preferences choice and the docs page tree', async () => {
  const skinOf = async (page) => (await page.getAttribute('body', 'class')).match(/skin-(\w+)/)[1];
  const parent = `Skin guide ${run}`;
  await edit(a, parent, 'Parent page.');
  await edit(a, `${parent}/Install`, 'Child page.\n\n== One ==\nx\n\n== Two ==\ny');
  await anon.goto(`${BASE}/wiki/${encodeURIComponent(parent)}/Install?useskin=docs`);
  assert.equal(await skinOf(anon), 'docs');
  assert.equal(await anon.textContent('.docs-tree .is-current'), 'Install');
  assert.equal(await anon.locator('.docs-crumbs a').last().textContent(), parent);
  assert.deepEqual(await anon.locator('.docs-toc a').allTextContents(), ['One', 'Two']);
  await anon.goto(`${BASE}/wiki/${encodeURIComponent(parent)}?useskin=nonsense`);
  assert.equal(await skinOf(anon), 'vector', 'unknown skins fall back to the default');

  await a.goto(`${BASE}/wiki/Special:Preferences`);
  await a.selectOption('select[name=skin]', 'docs');
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal(await skinOf(a), 'docs', 'the saved preference applies straight away');
  await a.goto(`${BASE}/wiki/${encodeURIComponent(parent)}`);
  assert.equal(await skinOf(a), 'docs');
  await a.goto(`${BASE}/wiki/${encodeURIComponent(parent)}?useskin=vector`);
  assert.equal(await skinOf(a), 'vector', 'useskin overrides the preference');
  await a.goto(`${BASE}/wiki/Special:Preferences`);
  await a.selectOption('select[name=skin]', '');
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal(await skinOf(a), 'vector');
});

await step('logout and log back in', async () => {
  await clickMenuItem(a, '.logout-form button');
  await a.waitForLoadState();
  assert.equal(await a.locator('.pt-userpage').count(), 0);
  await a.goto(`${BASE}/wiki/Special:UserLogin?returnto=${encodeURIComponent(page1)}`);
  await a.fill('input[name=wpName]', admin.toLowerCase()); // first letter is case-insensitive
  await a.fill('input[name=wpPassword]', pw);
  await a.click('button.cdx-button--weight-primary');
  await a.waitForLoadState();
  assert.equal(await a.textContent('.pt-userpage'), admin);
  assert.equal(await a.textContent('#firstHeading'), page1);
});

if (SHOTS) {
  const shot = async (page, url, file, opts = {}) => {
    await page.goto(`${BASE}${url}`);
    await page.screenshot({ path: `${SHOTS}/${file}`, fullPage: true, ...opts });
  };
  await a.setViewportSize({ width: 1280, height: 900 });
  await shot(a, `/wiki/${encodeURIComponent(page1.replace(/ /g, '_'))}`, 'article.png');
  await shot(a, `/w/index.php?title=${encodeURIComponent(page1)}&action=edit`, 'edit.png');
  await shot(a, `/w/index.php?title=${encodeURIComponent(page1)}&action=history`, 'history.png');
  await shot(a, `/w/index.php?title=${encodeURIComponent(page1)}&diff=cur&oldid=1`, 'diff.png');
  await shot(a, `/wiki/Special:RecentChanges`, 'rc.png');
  await shot(a, `/wiki/Gallery_${run}`, 'images.png');
  await shot(a, `/wiki/File:Renamed_${run}.png`, 'filepage.png');
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const m = await mobile.newPage();
  await shot(m, `/wiki/${encodeURIComponent(page1.replace(/ /g, '_'))}`, 'mobile.png');
  const dark = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1280, height: 900 } });
  const d = await dark.newPage();
  await shot(d, `/wiki/${encodeURIComponent(page1.replace(/ /g, '_'))}`, 'dark.png');
}

await browser.close();
const failed = results.filter(([s]) => s === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
