// P2A-099 (T304, fixed T379): a <pre> that a list item holds through an element which is not a block tag - a <span>, or
// a custom element such as Google's <devsite-code> (every code sample on developers.google.com) - came out of the item's
// inline run as one code span per line, its indentation gone and no fence; a list or a table there was folded into the
// item's line. Chrome lays each of them out as a block below the item's text. Such an element now goes below the bullet
// like a <div> that holds blocks when it holds a <pre>, a list, a table, a quote or a definition list; a link, a button,
// a label and an aria-hidden element keep the item's line, and so does a <p> or a <div> that carries only text.
// Synthetic shapes: D:/AI_Scratch/web-to-md/t379-work/shapes_t379.mjs (24 code shapes: 0.5.1 loses the block in 16,
// 0.5.2 in 3 - a link and a label around the <pre>, on purpose, and a table cell, where a GitHub table holds no fence).

import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../../src/node/index.js';

const CODE = 'alpha_one {\n  beta_two: 1,\n  gamma_three: 2\n}';
const PRE = `<pre>${CODE}</pre>`;

// The item text through the end of the list: what lies between the page's "Start." and "End." paragraphs.
const item = (list: string): string => {
  const out = htmlToMarkdown(`<html><body><main><h1>Title</h1><p>Start.</p>${list}<p>End.</p></main></body></html>`,
    { baseUrl: 'https://example.test/', includeFrontmatter: false }).markdown;
  return out.slice(out.indexOf('Start.') + 'Start.'.length, out.indexOf('End.')).trim();
};

// The fenced block under a `1. ` item: three spaces in, the code's own indentation kept.
const FENCED = '1. Step one text.\n\n   ```\n   alpha_one {\n     beta_two: 1,\n     gamma_three: 2\n   }\n   ```';

describe('P2A-099: a block inside a non-block element of a list item goes below the bullet', () => {
  it.each([
    ['a <devsite-code> (developers.google.com)', `<devsite-code>${PRE}</devsite-code>`],
    ['a <devsite-code> after an empty <div> (the Google page as served)', `<div></div><devsite-code>${PRE}</devsite-code>`],
    ['a <span>', `<span>${PRE}</span>`],
    ['a <span> in a <span>', `<span><span>${PRE}</span></span>`],
    ['a <div> in a <span>', `<span><div>${PRE}</div></span>`],
    ['a <div> in a custom element', `<devsite-code><div class="x">${PRE}</div></devsite-code>`],
    ['a <b>', `<b>${PRE}</b>`],
    ['a <font>', `<font>${PRE}</font>`],
    ['a <code>', `<code>${PRE}</code>`],
  ])('a <pre> in %s keeps its fence and indentation', (_label, wrapped) => {
    expect(item(`<ol><li>Step one text.${wrapped}</li></ol>`)).toBe(FENCED);
  });

  it('text after the block stays in the item, after a blank line', () => {
    expect(item(`<ol><li>Step one text.<span>${PRE}</span>Then run it.</li></ol>`)).toBe(`${FENCED}\n\n   Then run it.`);
  });

  it('the next item keeps its own bullet', () => {
    expect(item(`<ul><li>First item.<devsite-code>${PRE}</devsite-code></li><li>Second item.</li></ul>`))
      .toBe('- First item.\n\n   ```\n   alpha_one {\n     beta_two: 1,\n     gamma_three: 2\n   }\n   ```\n\n- Second item.');
  });

  it('a list inside a <span> stays a nested list', () => {
    expect(item('<ol><li>Step one text.<span><ul><li>sub a</li><li>sub b</li></ul></span></li></ol>'))
      .toBe('1. Step one text.\n   - sub a\n   - sub b');
  });

  it('a table inside a custom element stays a table', () => {
    expect(item('<ol><li>Step one text.<x-tbl><table><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr></table></x-tbl></li></ol>'))
      .toBe('1. Step one text.\n\n   | K | V |\n   | --- | --- |\n   | a | 1 |');
  });
});

describe('P2A-099: what keeps the item line', () => {
  it.each([
    ['text in a <span>', '<ol><li>Run the <span>build</span> step now.</li></ol>', '1. Run the build step now.'],
    ['text in a custom element', '<ol><li>Press <x-kbd>Ctrl</x-kbd> and go.</li></ol>', '1. Press Ctrl and go.'],
    ['a <span> in a custom element', '<ul><li>Lead <x-el><span>inner words</span></x-el> tail.</li></ul>', '- Lead inner words tail.'],
    ['inline code', '<ul><li>Use <code>npm ci</code> here.</li></ul>', '- Use `npm ci` here.'],
    ['a card link holding blocks', '<ul><li><a href="/c"><div><h3>Card title</h3><p>Card text here.</p></div></a></li></ul>',
      '- [Card title Card text here.](https://example.test/c)'],
    ['a link holding a <pre>', `<ol><li>Step one text.<a href="/x">${PRE}</a></li></ol>`,
      '1. Step one text. [`alpha_one {` `beta_two: 1,` `gamma_three: 2` `}`](https://example.test/x)'],
    ['an aria-hidden <span> holding a <pre>', `<ol><li>Step one text.<span aria-hidden="true">${PRE}</span></li></ol>`,
      '1. Step one text.\n   `alpha_one {`\n   `beta_two: 1,`\n   `gamma_three: 2`\n   `}`'],
    // A <p> or a <div> in a <span> carries text only (T379 corpus A/B: amazon.com, a Meta docs list, netaworld.org).
    ['a paragraph in a <span>', '<ol><li>Step one text.<span><p>A paragraph in a span.</p></span></li></ol>',
      '1. Step one text. A paragraph in a span.'],
    ['an icon beside its text in <div>s of a <span>',
      '<ul><li><span class="a-list-item"><div><img alt="" src="/i.png"></div><div>Coverage for accidental damage</div></span></li><li>Next item.</li></ul>',
      '- ![image](https://example.test/i.png) Coverage for accidental damage\n- Next item.'],
    ['an empty validation <div> in a <span> before a nested list',
      '<ul><li><span>Find records that match:</span> <span><div><div><span></span><span></span></div></div></span> <ul><li>All specified fields</li><li>At least one</li></ul></li></ul>',
      '- Find records that match:\n   - All specified fields\n   - At least one'],
  ])('%s', (_label, list, expected) => {
    expect(item(list)).toBe(expected);
  });
});
