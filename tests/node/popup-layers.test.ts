// P2A-113: popup layers a page keeps in its HTML until a reader opens one. A plugin wrote each staff bio as
// `<div role="dialog" aria-modal="false" class="pum pum-overlay">` at the end of <body>, shown on a click by its own
// external stylesheet, and core printed every bio into the article's Markdown.
//
// The rule (basic-renderer.ts isPopupLayer, leavePopupLayersOut): an element other than <dialog> whose role is "dialog"
// or "alertdialog" is left out, unless it is aria-hidden itself, its style attribute displays it, it holds a <main>, or
// the page has under 200 characters of its own text outside such layers. Everything below is synthetic.

import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../../src/node/index.js';

const md = (html: string, includeHidden = false): string =>
  htmlToMarkdown(html, { baseUrl: 'https://example.test/post', includeFrontmatter: false, includeHidden }).markdown.trim();
const ARTICLE =
  '<p>The first paragraph of the post explains what the reader came for, in plain words and at some length.</p>' +
  '<p>The second paragraph adds the details: dates, numbers and the names of the parts involved in the story.</p>' +
  '<p>The third paragraph closes the post with a short summary of what changed and what comes next.</p>';
const page = (inner: string, after = ''): string =>
  `<html><head><title>Post</title></head><body><div class="site"><h1>Post title</h1>${ARTICLE}${inner}</div>${after}</body></html>`;
const LAYER_TEXT = 'POPUPWORDS A short bio that opens on a click.';
const layer = (attrs: string, inner = `<p>${LAYER_TEXT}</p>`): string =>
  `<div ${attrs}><div class="popup-container"><div class="popup-content">${inner}</div><button>Close</button></div></div>`;
const printed = (out: string): boolean => out.includes('POPUPWORDS');
const article = (out: string): boolean => out.includes('closes the post with a short summary');

describe('popup layers a page keeps hidden until a click (P2A-113)', () => {
  it('leaves out a plugin popup at the end of <body> and keeps the article', () => {
    const out = md(page('', layer('id="popup-7" role="dialog" aria-modal="false" class="popup popup-overlay"')));
    expect(printed(out)).toBe(false);
    expect(article(out)).toBe(true);
  });

  it('leaves out a modal inside the content, an alertdialog and a role written in capitals or with a fallback', () => {
    for (const attrs of ['class="modal fade" role="dialog" tabindex="-1"', 'role="alertdialog" class="cookie-banner"',
      'role="Dialog"', 'role=" dialog document "']) {
      const out = md(page(layer(attrs)));
      expect(printed(out), attrs).toBe(false);
      expect(article(out), attrs).toBe(true);
    }
  });

  it('keeps a role whose first token is another role, and the other popup roles, as before', () => {
    for (const role of ['document dialog', 'menu', 'tooltip', 'listbox', 'region']) {
      const out = md(page(layer(`role="${role}"`)));
      expect(out, role).toBe(md(page(layer('class="plain"'))));
    }
  });

  it('keeps a layer its own style attribute displays: the page has it open', () => {
    for (const style of ['display: block', 'opacity:1;display:flex', 'DISPLAY:BLOCK']) {
      expect(printed(md(page('', layer(`role="dialog" style="${style}"`)))), style).toBe(true);
    }
    expect(printed(md(page('', layer('role="dialog" style="display: none"'))))).toBe(false);
    expect(printed(md(page('', layer('role="dialog" style="color: red"'))))).toBe(false);
  });

  it('keeps a layer that holds the page: a <main> or role="main" inside it', () => {
    expect(printed(md(page('', layer('role="dialog"', `<main><p>${LAYER_TEXT}</p></main>`))))).toBe(true);
    expect(printed(md(page('', layer('role="dialog"', `<div role="main"><p>${LAYER_TEXT}</p></div>`))))).toBe(true);
  });

  it('keeps every layer of a page with little text of its own outside them: a fragment of one dialog', () => {
    expect(printed(md(layer('role="dialog" aria-modal="true"')))).toBe(true);
    expect(printed(md(`<html><body><p>Short line.</p>${layer('role="dialog"')}</body></html>`))).toBe(true);
    // A site menu is not the page's own text: the dialog is still the page.
    const menu = `<nav><ul>${Array.from({ length: 30 }, (_, i) => `<li><a href="/s${i}">Section number ${i}</a></li>`).join('')}</ul></nav>`;
    expect(printed(md(`<html><body>${menu}${layer('role="dialog"')}</body></html>`))).toBe(true);
  });

  it('keeps an open modal on a page that hides everything else with aria-hidden', () => {
    const out = md(`<html><body><div aria-hidden="true"><h1>Behind</h1>${ARTICLE}</div>${layer('role="dialog" aria-modal="true"')}</body></html>`);
    expect(printed(out)).toBe(true);
    const inert = md(`<html><body><div inert><h1>Behind</h1>${ARTICLE}</div>${layer('role="dialog" aria-modal="true"')}</body></html>`);
    expect(printed(inert)).toBe(true);
    expect(article(inert)).toBe(true);
  });

  it('leaves a layer that is aria-hidden itself to the aria-hidden handling, as before', () => {
    const cell = (attrs: string): string =>
      page(`<table><tr><th>Term</th><th>Details</th></tr><tr><td>first</td><td><button aria-haspopup="dialog">chip</button>` +
        `<div ${attrs}>TIPWORDS details</div><span>+ 3 more</span></td></tr></table>`);
    expect(md(cell('role="dialog" aria-hidden="true"'))).toBe(md(cell('aria-hidden="true"')));
    expect(printed(md(page('', layer('role="dialog" aria-hidden="true"'))))).toBe(false);
  });

  it('measures the content root without the layers: an article no longer loses to a popup outside it', () => {
    const menu = '<nav><a href="/a">Home</a> <a href="/b">Services</a> <a href="/c">About</a></nav>';
    const big = layer('role="dialog"', `<p>${LAYER_TEXT}</p>` + '<p>More words of the popup that the reader never sees.</p>'.repeat(30));
    const out = md(`<html><head><title>Post</title></head><body>${menu}<article><h1>Post title</h1>${ARTICLE}</article>${big}</body></html>`);
    expect(printed(out)).toBe(false);
    expect(article(out)).toBe(true);
    expect(out).not.toContain('Services');
  });

  it('does not touch <dialog>, <body> or a page converted with includeHidden', () => {
    expect(printed(md(page('', `<dialog open><p>${LAYER_TEXT}</p></dialog>`)))).toBe(true);
    expect(printed(md(page('', `<dialog><p>${LAYER_TEXT}</p></dialog>`)))).toBe(false);
    const whole = md(`<html><body role="dialog"><h1>Post title</h1>${ARTICLE}</body></html>`);
    expect(article(whole)).toBe(true);
    expect(printed(md(page('', layer('role="dialog" class="popup popup-overlay"')), true))).toBe(true);
  });
});
