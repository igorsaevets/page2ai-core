import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../../src/node/index.js';

// Issue #9: the renderer emits a title-derived H1, then walks the DOM and renders the
// page's own <h1> — identical on most well-formed pages. The first heading the walk
// meets is skipped when it normalizes to the title, and so is the first <h1> that does
// wherever it stands (P2A-086, toc-nav.test.ts); a title-equal h2-h6 later is content.
describe('htmlToMarkdown — duplicate title heading (#9)', () => {
  const h1Lines = (md: string): string[] => md.split('\n').filter((l) => /^# /.test(l));

  it('emits one H1 when the page h1 equals the title (example.com shape)', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Example Domain</title></head><body><div><h1>Example Domain</h1><p>This domain is for use in illustrative examples in documents.</p></div></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Example Domain']);
    expect(markdown).toContain('illustrative examples');
  });

  it('keeps both headings when title and h1 differ', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Hi</title></head><body><article><h1>Hello</h1><p>World</p></article></body></html>',
      { includeFrontmatter: false },
    );
    expect(markdown).toContain('# Hi');
    expect(markdown).toContain('# Hello');
  });

  it('dedupes across case and punctuation differences', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Example Domain</title></head><body><div><h1>Example domain!</h1><p>Body text here.</p></div></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Example Domain']);
  });

  it('skips only the first heading; an identical heading later is content', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Docs</title></head><body><div><h1>Docs</h1><p>Intro.</p><h2>Docs</h2><p>Section about the docs.</p></div></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Docs']);
    expect(markdown).toContain('## Docs');
  });

  it('skips a title-equal <h1> that is not the first heading (P2A-086)', () => {
    // Until 0.4.23 the window closed at the first heading, matching or not, and a title-equal <h1> after any other
    // heading kept both copies. T289 measured what that first heading is on real pages: a docs table of contents'
    // «On this page», a news kicker, a menu's hidden heading, a blog's site-name <h1>, never a second article with the
    // page's name: the title came out twice on 52 of 1,065 saved pages and 4 of 236 live ones. Only an <h1> is skipped
    // that way; a title-equal h2-h6 after another heading stays (the test above).
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Docs</title></head><body><div><h2>Intro</h2><p>Lede.</p><h1>Docs</h1><p>Body.</p></div></body></html>',
      { includeFrontmatter: false },
    );
    expect(markdown).toContain('## Intro');
    expect(h1Lines(markdown)).toEqual(['# Docs']);
    expect(markdown).toContain('Body.');
  });

  it('renders the body h1 untouched when the page has no title', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head></head><body><div><h1>Standalone</h1><p>Body.</p></div></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Standalone']);
  });

  it('dedupes after the site suffix is stripped from the title', () => {
    // <title>Page - Site</title> with the brand repeated in chrome strips to "Page";
    // the body h1 "Page" must then match the STRIPPED title, not the raw one.
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Getting Started - AcmeDocs</title></head><body><header><span>AcmeDocs</span></header><main><h1>Getting Started</h1><p>Install the thing and run it.</p></main></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Getting Started']);
  });
});

// P2A-111: book-like sites list every page's WHOLE title in a page tree or breadcrumb. The second strip took the
// tree's copy of the title for evidence that « - Data Structures» is a site name, cut the title to «Chapter 2»
// and printed that above the page's own h1.
describe('htmlToMarkdown — a title its page tree repeats keeps its dash half (P2A-111)', () => {
  const h1Lines = (md: string): string[] => md.split('\n').filter((l) => /^# /.test(l));
  const tree =
    '<nav><ul><li><a href="/c1">Chapter 1 - Purpose and Background</a></li>' +
    '<li><a href="/c2">Chapter 2 - Data Structures</a></li></ul></nav>';
  const page = (title: string, main: string, chrome = tree): string =>
    `<html><head><title>${title}</title></head><body><header><span>Agency</span></header>${chrome}<main>${main}</main></body></html>`;

  it('keeps the whole title when the page tree lists it and the h1 states it', () => {
    const { markdown } = htmlToMarkdown(
      page('Chapter 2 - Data Structures | Agency',
        '<h1>Chapter 2 - Data Structures</h1><p>Arrays, lists and maps.</p>'),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Chapter 2 - Data Structures']);
    expect(markdown).not.toMatch(/Agency/);
  });

  it('keeps the whole title when its only twin outside the content is a copy of the whole title', () => {
    const { markdown } = htmlToMarkdown(
      page('Chapter 2 - Data Structures | Agency', '<p>Arrays, lists and maps.</p>'),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Chapter 2 - Data Structures']);
  });

  it('keeps a title the page prints whole as its h1, brand included', () => {
    const { markdown } = htmlToMarkdown(
      page('Pricing - Agency', '<h1>Pricing - Agency</h1><p>Plans and prices.</p>', ''),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Pricing - Agency']);
  });

  it('still strips a suffix that stands alone in the chrome, beside a tree that lists the page', () => {
    const { markdown } = htmlToMarkdown(
      page('Getting Started - Guides | Agency', '<h1>Getting Started</h1><p>Install it and run it.</p>',
        '<nav><a href="/guides">Guides</a><ul><li><a href="/gs">Getting Started</a></li></ul></nav>'),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Getting Started']);
  });

  it('still strips the brand when only a visually hidden h1 repeats the whole title', () => {
    // The hidden h1 stands in the page header, outside the content, as on umweltbundesamt.de (T393 A/B).
    const { markdown } = htmlToMarkdown(
      page('Pricing | Agency', '<h2>Pricing</h2><p>Plans.</p>', '<h1 class="visuallyhidden">Pricing | Agency</h1>'),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Pricing']);
  });

  it('still strips the brand when a breadcrumb item and the brand only run together across elements', () => {
    const { markdown } = htmlToMarkdown(
      '<html><head><title>Spring Notes | Library Blog</title></head><body>' +
        '<nav><ul><li><a href="/">Home</a></li><li><a href="/n">Spring Notes</a></li></ul></nav>' +
        '<div><span>Library Blog</span></div><main><h2>Spring Notes</h2><p>Text.</p></main></body></html>',
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Spring Notes']);
  });

  it('still strips the brand when the tree lists only the short page title', () => {
    const { markdown } = htmlToMarkdown(
      page('Chapter 2 - Data Structures | Agency', '<h1>Chapter 2 - Data Structures</h1><p>Text.</p>',
        '<nav><ul><li><a href="/c2">Chapter 2</a></li></ul></nav>'),
      { includeFrontmatter: false },
    );
    expect(h1Lines(markdown)).toEqual(['# Chapter 2 - Data Structures']);
  });
});
