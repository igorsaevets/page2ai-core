import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));

import { fetchAndConvert, htmlToMarkdown } from '../../src/node/index.js';

// P2A-105 (incoming-bugs/page2ai-bugs.md, found in Page2AI T319 on an app studio's support article whose head holds a
// <base href> naming the site root): core wrote the <base href> as the page's `source` and returned it as `baseUrl`
// (measured on 0.4.29 and 0.5.3; older versions not checked), and the MCP took that for a redirect. In a browser a <base href> sets only the base that relative URLs
// resolve against (HTML Standard §2.4.3 document base URL, §4.2.3 frozen base URL); the document keeps its own address
// (DOM Standard §4.5, document.URL). Core now does the same: the page's address for `source`, `baseUrl` and the
// same-page test of a table of contents; the <base href> for links, images and the canonical link.

const PAGE = 'https://page2ai.test/docs/page/';
const page = (head: string, body: string): string =>
  `<!doctype html><html><head><title>Base test</title>${head}</head><body><main><h1>Base test</h1>${body}</main></body></html>`;
const BODY = '<p>Body text of the page at its own address, long enough to be kept as the main content.</p>' +
  '<p><a href="guide/start">Start here</a> and <img src="img/shot.png" alt="Shot"></p>';
const sourceOf = (md: string): string => (md.match(/^source: (.*)$/m) ?? ['', '<none>'])[1];

describe('P2A-105: a <base href> sets the base for links, not the page address', () => {
  it('the bug file case: source and baseUrl keep the page address; links and images resolve against the base', () => {
    const r = htmlToMarkdown(page('<base href="https://example.com/">', BODY), { baseUrl: PAGE });
    expect(r.baseUrl).toBe(PAGE);
    expect(sourceOf(r.markdown)).toBe(`"${PAGE}"`);
    expect(r.markdown).toContain('[Start here](https://example.com/guide/start)');
    expect(r.markdown).toContain('(https://example.com/img/shot.png)');
  });

  it('a relative <base href> (an Angular app writes "/") resolves against the page address', () => {
    const r = htmlToMarkdown(page('<base href="/app/">', BODY), { baseUrl: 'https://site.test/a/b' });
    expect(r.baseUrl).toBe('https://site.test/a/b');
    expect(sourceOf(r.markdown)).toBe('"https://site.test/a/b"');
    expect(r.markdown).toContain('[Start here](https://site.test/app/guide/start)');
  });

  it('the canonical link resolves against the base, as a browser resolves it', () => {
    const head = '<base href="https://example.com/"><link rel="canonical" href="docs/page/">';
    const r = htmlToMarkdown(page(head, BODY), { baseUrl: PAGE });
    expect(r.markdown).toMatch(/^canonical: "https:\/\/example\.com\/docs\/page\/"$/m);
    expect(sourceOf(r.markdown)).toBe(`"${PAGE}"`);
  });

  it('without a baseUrl the address stays about:blank: a <base href> is not the page address', () => {
    const r = htmlToMarkdown(page('<base href="https://example.com/">', BODY));
    expect(r.baseUrl).toBe('about:blank');
    expect(sourceOf(r.markdown)).toBe('"about:blank"');
    expect(r.markdown).toContain('[Start here](https://example.com/guide/start)');
  });

  it.each([
    ['javascript:', '<base href="javascript:void(0)">'],
    ['data:', '<base href="data:text/html,hi">'],
    ['unparsable', '<base href="https://[bad">'],
  ])('a %s <base href> leaves the page address as the base', (_label, head) => {
    const r = htmlToMarkdown(page(head, BODY), { baseUrl: 'https://site.test/a/b' });
    expect(r.markdown).toContain('[Start here](https://site.test/a/guide/start)');
    expect(r.baseUrl).toBe('https://site.test/a/b');
  });

  it('only the first <base> with an href counts', () => {
    const head = '<base target="_top"><base href="https://a.test/"><base href="https://b.test/">';
    const r = htmlToMarkdown(page(head, BODY), { baseUrl: PAGE });
    expect(r.markdown).toContain('[Start here](https://a.test/guide/start)');
  });
});

describe('P2A-105: the same-page test of a table of contents uses the page address', () => {
  const SECTIONS = '<h2 id="a">Section A</h2><p>Text of section A.</p><h2 id="b">Section B</h2><p>Text of section B.</p>';
  const doc = (nav: string): string => '<html><head><title>Doc title</title><base href="/"></head><body><main>' +
    `<h1>Doc title</h1>${nav}<p>Intro paragraph of the document body.</p>${SECTIONS}</main></body></html>`;
  const md = (html: string): string =>
    htmlToMarkdown(html, { baseUrl: 'https://site.test/docs/page', includeFrontmatter: false }).markdown.trim();
  const ARTICLE = '# Doc title\n\nIntro paragraph of the document body.\n\n## Section A\n\nText of section A.\n\n' +
    '## Section B\n\nText of section B.';

  it('links that name the page by its path under <base href="/"> make an in-page table of contents: left out', () => {
    expect(md(doc('<nav><a href="docs/page#a">Section A</a><a href="docs/page#b">Section B</a></nav>'))).toBe(ARTICLE);
  });

  it('links to another page with the same fragments stay', () => {
    const out = md(doc('<nav><a href="docs/other#a">Section A</a><a href="docs/other#b">Section B</a></nav>'));
    expect(out).toContain('[Section A](https://site.test/docs/other#a)');
  });
});

describe('P2A-105: fetchAndConvert gives the address the fetch ended on, whatever the <base href> names', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(() => {
    dns.table = { 'site.test': '93.184.216.34' };
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });
  const stub = (answers: Record<string, () => Response>): void => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const answer = answers[String(input)];
      if (!answer) throw new Error(`unexpected fetch ${String(input)}`);
      return answer();
    });
  };
  const html = (body: string): Response =>
    new Response(body, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html; charset=UTF-8' } });
  const ARTICLE_URL = 'https://site.test/support/article-1';

  it('no redirect: baseUrl and source are the address asked for', async () => {
    stub({ [ARTICLE_URL]: () => html(page('<base href="https://cdn.site.test/">', BODY)) });
    const r = await fetchAndConvert(ARTICLE_URL);
    expect(r.baseUrl).toBe(ARTICLE_URL);
    expect(sourceOf(r.markdown)).toBe(`"${ARTICLE_URL}"`);
    expect(r.markdown).toContain('[Start here](https://cdn.site.test/guide/start)');
  });

  it('a redirect: baseUrl and source are where the fetch ended, not the <base href>', async () => {
    stub({
      'https://site.test/old': () =>
        new Response(null, { status: 301, statusText: 'Moved Permanently', headers: { location: ARTICLE_URL } }),
      [ARTICLE_URL]: () => html(page('<base href="https://cdn.site.test/">', BODY)),
    });
    const r = await fetchAndConvert('https://site.test/old');
    expect(r.baseUrl).toBe(ARTICLE_URL);
    expect(sourceOf(r.markdown)).toBe(`"${ARTICLE_URL}"`);
  });
});
