// P2A-112: a line break that the page's own CSS draws with an EMPTY element. A site wrote every paragraph boundary,
// and the break after each bold subheading, as `<span class="... br"></span>` with `.br{display:block}` in its <style>;
// core saw an empty inline span and glued the words on both sides («…the text.A subheadingThe next paragraph…»).
//
// The rule (basic-renderer.ts isCssLineBreak, page-css.ts): an empty inline element whose class the page's top-level
// <style> rules display as a block, or whose style attribute does, writes a line break like a <br>, and only where the
// text on both sides would otherwise touch. Everything below is synthetic.

import { describe, expect, it } from 'vitest';
import { parseHTML } from 'linkedom';
import { htmlToMarkdown } from '../../src/node/index.js';
import { declarationsOf, declaredStyle, displaysAsBlock } from '../../src/node/page-css.js';

const md = (html: string): string =>
  htmlToMarkdown(html, { baseUrl: 'https://example.test/story', includeFrontmatter: false }).markdown.trim();
const page = (sep: string, style = '', bodyStyle = ''): string =>
  `<html><head><title>T</title>${style}</head><body>${bodyStyle}<main><h1>Story</h1><div class="body">` +
  `First paragraph of the story text.${sep}<span class="strong">A subheading</span>${sep}` +
  'The next paragraph goes on.</div></main></body></html>';
const SPAN = '<span class="part br"></span>';
const BLOCK = '<style>.x{color:red}.br{display:block;margin:16px 0 0}</style>';
const glued = (m: string): boolean => /text\.A subheading|subheadingThe/.test(m);
const unchanged = (sep: string, style: string): void => {
  expect(md(page(sep, style))).toBe(md(page('', style)));
};

describe('an empty element the page CSS displays as a block (P2A-112)', () => {
  it('breaks the line where the words would glue, as a <br> does', () => {
    const out = md(page(SPAN, BLOCK));
    expect(glued(out)).toBe(false);
    expect(out).toBe(md(page('<br>')));
    expect(out).toContain('First paragraph of the story text.\nA subheading\nThe next paragraph');
  });

  it('invents nothing without the page CSS: the class name is not evidence', () => {
    unchanged(SPAN, '');
    unchanged(SPAN, '<style>.brand{display:block}.br-x{display:block}</style>');
  });

  it('leaves inline-level and out-of-flow displays alone', () => {
    unchanged(SPAN, '<style>.br{display:inline-block}</style>');
    unchanged(SPAN, '<style>.br{display:inline}</style>');
    unchanged(SPAN, '<style>.br{display:contents}</style>');
    unchanged(SPAN, '<style>.br{display:block;position:absolute}</style>');
    unchanged(SPAN, '<style>.br{display:block;position:fixed}</style>');
    unchanged(SPAN, '<style>.br{display:block;float:left}</style>');
  });

  it('reads the other block-level displays', () => {
    for (const d of ['flex', 'grid', 'table', 'list-item', 'flow-root', 'block flow', 'block !important']) {
      expect(glued(md(page(SPAN, `<style>.br{display:${d}}</style>`)))).toBe(false);
    }
  });

  it('lets the last rule in source order win, across the element\'s classes', () => {
    unchanged(SPAN, '<style>.br{display:block}.br{display:none}</style>');
    unchanged(SPAN, '<style>.br{display:block}</style><style>.part{display:inline}</style>');
    expect(glued(md(page(SPAN, '<style>.br{display:inline}.part{display:block}</style>')))).toBe(false);
  });

  it('reads top-level single-class rules only: not @media, not compound selectors', () => {
    unchanged(SPAN, '<style>@media (min-width: 768px){.br{display:block}}</style>');
    unchanged(SPAN, '<style>@supports (display:grid){.br{display:block}}</style>');
    unchanged(SPAN, '<style>span.br{display:block}.body .br{display:block}</style>');
    expect(glued(md(page(SPAN, '<style>.x, .br{display:block}</style>')))).toBe(false);
    // A rule after an @media block is top-level again.
    expect(glued(md(page(SPAN, '<style>@media print{.a{color:red}}.br{display:block}</style>')))).toBe(false);
  });

  it('is not fooled by a brace in a string or a comment', () => {
    unchanged(SPAN, '<style>@media (min-width:1px){.a::before{content:"}"}.br{display:block}}</style>');
    unchanged(SPAN, '<style>@media (min-width:1px){/* } */.br{display:block}}</style>');
    expect(glued(md(page(SPAN, '<style>.a::before{content:"{"}.br{display:block}</style>')))).toBe(false);
  });

  it('ignores styles that do not apply on screen with scripts on', () => {
    unchanged(SPAN, '<template><style>.br{display:block}</style></template>');
    unchanged(SPAN, '<noscript><style>.br{display:block}</style></noscript>');
    unchanged(SPAN, '<style media="print">.br{display:block}</style>');
    unchanged(SPAN, '<style media="screen and (min-width: 768px)">.br{display:block}</style>');
    expect(glued(md(page(SPAN, '<style media="screen">.br{display:block}</style>')))).toBe(false);
    expect(glued(md(page(SPAN, '<style media="all">.br{display:block}</style>')))).toBe(false);
  });

  it('reads a <style> in the body too', () => {
    expect(glued(md(page(SPAN, '', BLOCK)))).toBe(false);
  });

  it('honours the style attribute, over the class rules', () => {
    expect(glued(md(page('<span style="display:block"></span>')))).toBe(false);
    unchanged('<span class="br" style="display:inline"></span>', BLOCK);
  });

  it('adds nothing where the text is already apart', () => {
    const spaced = (sep: string): string =>
      `<html><head>${BLOCK}</head><body><main><p>One sentence. ${sep}Two sentence.</p><p>${sep}Three.${sep}</p></main></body></html>`;
    expect(md(spaced(SPAN))).toBe(md(spaced('')));
  });

  it('keeps elements with content, links and code as they were: the CSS changes nothing for them', () => {
    for (const sep of [
      '<span class="br">x</span>',
      '<span class="br"><img src="a.png" alt="A"></span>',
      '<a class="br" href="/x"></a>',
      '<a class="br" href="/x" aria-label="Home"></a>',
      '<code class="br"></code>',
    ]) {
      expect(md(page(sep, BLOCK))).toBe(md(page(sep)));
    }
  });

  it('works for a custom element and inside emphasis', () => {
    expect(glued(md(page('<x-sep class="br"></x-sep>', BLOCK)))).toBe(false);
    const out = md(`<html><head>${BLOCK}</head><body><main><p><strong>Lead<span class="br"></span>Rest</strong></p></main></body></html>`);
    expect(out).not.toContain('LeadRest');
  });
});

describe('page-css', () => {
  it('declarationsOf reads display, position and float, last one wins', () => {
    expect(declarationsOf('color:red; display : Block ;display:flex !important;float:none')).toEqual({ display: 'flex', float: 'none' });
    expect(declarationsOf('position:absolute;margin:0')).toEqual({ position: 'absolute' });
    expect(declarationsOf('')).toEqual({});
  });

  it('declaredStyle and displaysAsBlock on a parsed document', () => {
    const { document } = parseHTML(
      '<html><head><style>@import url(a.css);@charset "utf-8";.a{display:block}.b{display:inline}.c{float:right}</style></head>' +
        '<body><span id="1" class="a"></span><span id="2" class="a b"></span><span id="3" class="b a"></span>' +
        '<span id="4" class="a c"></span><span id="5"></span><span id="6" style="display:grid"></span></body></html>',
    );
    const el = (id: string): Element => document.getElementById(id) as unknown as Element;
    expect(declaredStyle(el('1'))).toEqual({ display: 'block' });
    // .b comes after .a in the sheet: the class order in the attribute does not matter.
    expect(displaysAsBlock(el('2'))).toBe(false);
    expect(displaysAsBlock(el('3'))).toBe(false);
    expect(displaysAsBlock(el('1'))).toBe(true);
    expect(displaysAsBlock(el('4'))).toBe(false);
    expect(displaysAsBlock(el('5'))).toBe(false);
    expect(displaysAsBlock(el('6'))).toBe(true);
  });
});
