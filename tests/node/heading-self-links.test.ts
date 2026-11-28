// P2A-095 (T298, fixed T312): a heading's self-link and Expressive Code's «Terminal window» label are not content.
// Docs frameworks put a link to the heading inside or beside it, so a reader can copy the section's address; a browser
// shows it as an icon on hover or not at all. Core 0.4.28 wrote each one out: Starlight's screen-reader text as a line
// under every heading (`[Section titled “Key findings”](…#key-findings)`), the zero-width-space link of Docusaurus and
// VitePress, the `¶` of MkDocs and Sphinx, Postmark's `#`, Mintlify's icon link before the heading's text; and Expressive
// Code's sr-only «Terminal window» caption as a paragraph over each terminal frame. The shapes are each framework's
// markup as saved pages carry it (D:/AI_Scratch/web-to-md/t312-work/shapes_t312.mjs: 0.4.28 fails 13 of 33 shapes,
// this build none). The sign is the link's target and place, not a class: core has no CSS, and visually hidden text
// elsewhere can be the only name a reader gets (an icon link's name, a table caption), so it stays.

import { describe, expect, it } from 'vitest';
import { htmlToMarkdown } from '../../src/node/index.js';

const md = (body: string): string =>
  htmlToMarkdown(`<html><body><main><h1>T</h1><p>Start.</p>${body}<p>End.</p></main></body></html>`,
    { baseUrl: 'https://example.test/', includeFrontmatter: false }).markdown;

// The text between "Start." and "End." in the output.
const between = (body: string): string => {
  const out = md(body);
  return out.slice(out.indexOf('Start.') + 'Start.'.length, out.lastIndexOf('End.')).trim();
};

const SVG = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M0 0h16v16H0z"></path></svg>';

describe('P2A-095: a heading\'s self-link is left out', () => {
  it.each([
    ['Starlight: the link after the heading in its wrapper, named in an sr-only span',
      `<div class="sl-heading-wrapper level-h2"><h2 id="key-findings">Key findings</h2><a class="sl-anchor-link" href="#key-findings"><span aria-hidden="true" class="sl-anchor-icon">${SVG}</span><span class="sr-only">Section titled “Key findings”</span></a></div><p>Body.</p>`,
      '## Key findings\n\nBody.'],
    ['an sr-only self-link inside the heading',
      `<h2 id="setup">Setup<a class="anchor-link" href="#setup"><span aria-hidden="true">${SVG}</span><span class="sr-only">Section titled Setup</span></a></h2><p>Body.</p>`,
      '## Setup\n\nBody.'],
    ['Docusaurus: a zero-width space',
      '<h2 class="anchor" id="install">Install<a href="#install" class="hash-link" aria-label="Direct link to Install" title="Direct link to Install">\u200B</a></h2><p>Body.</p>',
      '## Install\n\nBody.'],
    ['VitePress: a zero-width space after a space',
      '<h2 id="usage" tabindex="-1">Usage <a class="header-anchor" href="#usage" aria-label="Permalink to &quot;Usage&quot;">\u200B</a></h2><p>Body.</p>',
      '## Usage\n\nBody.'],
    ['MkDocs: a pilcrow',
      '<h2 id="config">Config<a class="headerlink" href="#config" title="Permanent link">¶</a></h2><p>Body.</p>',
      '## Config\n\nBody.'],
    ['Sphinx: the id on the <section> the heading opens',
      '<section id="api"><h2>API<a class="headerlink" href="#api" title="Link to this heading">¶</a></h2><p>Body.</p></section>',
      '## API\n\nBody.'],
    ['Sphinx: a label\'s empty span between the <section> and its heading',
      '<section id="ansible"><span id="mod-cc-ansible"></span><h3>Ansible<a class="headerlink" href="#ansible" title="Permalink to this heading">¶</a></h3><p>Body.</p></section>',
      '### Ansible\n\nBody.'],
    ['Postmark: the id on an empty span right before the heading',
      '<p>Intro.</p><span id="what-next"></span><h2>What next? <a class="content-anchor" href="#what-next" aria-label="Direct link to What next?">#</a></h2><p>Body.</p>',
      'Intro.\n\n## What next?\n\nBody.'],
    ['Mintlify: an icon link before the heading\'s text',
      `<h2 class="flex" id="auth"><div class="absolute"><a href="#auth" aria-label="Navigate to header">\u200B<div>${SVG}</div></a></div><span>Authentication</span></h2><p>Body.</p>`,
      '## Authentication\n\nBody.'],
    ['a `#` after a space',
      '<h2 id="limits">Limits <a class="anchor" href="#limits">#</a></h2><p>Body.</p>',
      '## Limits\n\nBody.'],
    ['the link\'s own id names it (a percent-encoded fragment)',
      '<h2>Café<a id="café" href="#caf%C3%A9">¶</a></h2><p>Body.</p>',
      '## Café\n\nBody.'],
  ])('%s', (_label, body, expected) => {
    expect(between(body)).toBe(expected);
  });

  it.each([
    ['Fumadocs: the link holds the heading\'s text, so it is the heading',
      `<h2 id="cli"><a data-card="" href="#cli" class="peer">CLI</a>${SVG}</h2><p>Body.</p>`,
      '## [CLI](https://example.test/#cli)\n\nBody.'],
    ['a linked heading text beside a «Copy Anchor Link» button (the button is a control, not the heading\'s words)',
      `<h2 id="o"><a href="#o">Overview</a><button aria-live="polite">${SVG}<span>Copy Anchor Link</span></button></h2><p>Body.</p>`,
      '## [Overview](https://example.test/#o)\n\nBody.'],
    ['Sphinx: the back-reference to the contents stays, the pilcrow goes',
      '<section id="coroutines"><h2><a class="toc-backref" href="#id2" role="doc-backlink">Coroutines</a><a class="headerlink" href="#coroutines" title="Link to this heading">¶</a></h2><p>Body.</p></section>',
      '## [Coroutines](https://example.test/#id2)\n\nBody.'],
    ['a link from the text to a heading',
      '<p>See <a href="#key-findings">Key findings</a> below.</p><h2 id="key-findings">Key findings</h2><p>Body.</p>',
      'See [Key findings](https://example.test/#key-findings) below.\n\n## Key findings\n\nBody.'],
    ['«Back to top» in a heading: it names another place',
      '<h2 id="end">The end <a href="#top">Back to top</a></h2><p>Body.</p>',
      '## The end [Back to top](https://example.test/#top)\n\nBody.'],
    ['a heading that is not the one before the link',
      '<h2 id="one">One</h2><a href="#two">Two</a><h2 id="two">Two</h2><p>Body.</p>',
      '## One\n\n[Two](https://example.test/#two)\n\n## Two\n\nBody.'],
    ['an icon link named in an sr-only span',
      `<p>Source: <a href="https://github.com/example/repo">${SVG}<span class="sr-only">GitHub repository</span></a>.</p>`,
      'Source: [GitHub repository](https://github.com/example/repo).'],
    ['an sr-only table caption',
      '<table><caption class="sr-only">Monthly prices</caption><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Free</td><td>$0</td></tr></tbody></table>',
      'Monthly prices\n\n| Plan | Price |\n| --- | --- |\n| Free | $0 |'],
  ])('kept: %s', (_label, body, expected) => {
    expect(between(body)).toBe(expected);
  });

  it('the page-title match compares the <h1> without its self-link (0.4.28 printed the title twice)', () => {
    const page = htmlToMarkdown('<html><head><title>Configuration</title></head><body><main><h1 id="configuration">Configuration<a class="anchor" href="#configuration"><span class="sr-only">Section titled Configuration</span></a></h1><p>Body text.</p></main></body></html>',
      { baseUrl: 'https://example.test/', includeFrontmatter: false }).markdown;
    expect(page.split('\n').filter((l) => /^#{1,6} /.test(l))).toEqual(['# Configuration']);
  });
});

describe('P2A-095: Expressive Code\'s screen-reader label of a terminal frame is left out', () => {
  const frame = (cls: string, title: string, sr: string, lang: string, code: string): string =>
    `<div class="expressive-code"><figure class="frame ${cls} not-content"><figcaption class="header"><span class="title">${title}</span>${sr}</figcaption><pre data-language="${lang}"><code><div class="ec-line"><div class="code"><span>${code}</span></div></div></code></pre><div class="copy"><button title="Copy to clipboard" data-copied="Copied!" data-code="${code}"><div></div></button></div></figure></div>`;

  it.each([
    ['a terminal frame without a title',
      frame('is-terminal', '', '<span class="sr-only">Terminal window</span>', 'bash', 'npm install @page2ai/core'),
      '```bash\nnpm install @page2ai/core\n```'],
    ['a terminal frame with a title: the title stays',
      frame('is-terminal has-title', 'Install the package', '<span class="sr-only">Terminal window</span>', 'bash', 'npm i x'),
      'Install the package\n\n```bash\nnpm i x\n```'],
    ['a translated label (expressiveCode.terminalWindowFallbackTitle)',
      frame('is-terminal', '', '<span class="sr-only">Terminalfenster</span>', 'sh', 'ls'),
      '```sh\nls\n```'],
    ['kept: an editor frame\'s file name',
      frame('has-title', 'src/index.ts', '', 'ts', 'export {};'),
      'src/index.ts\n\n```ts\nexport {};\n```'],
    ['kept: an sr-only caption of a figure without code',
      '<figure><img src="https://example.test/chart.png" alt="Sales chart"><figcaption><span class="sr-only">Chart: sales by month</span></figcaption></figure>',
      '![Sales chart](https://example.test/chart.png)\n\nChart: sales by month'],
  ])('%s', (_label, body, expected) => {
    expect(between(body)).toBe(expected);
  });
});
