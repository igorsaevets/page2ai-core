import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { htmlToMarkdown } from '../../src/node/convert.js';
import { fetchAndConvert } from '../../src/node/index.js';
import { yamlString } from '../../src/node/yaml-scalar.js';
import { cleanInline } from '../../src/shared/utils.js';

// P2A-126 (Codex audit C-AUD-01; measured on npm core 0.4.34 in T354 and 0.4.35 in T361): every frontmatter writer
// escaped only the double quote, so a page titled `C:\Users\Igor` got `title: "C:\Users\Igor"`, which no YAML parser
// accepts (`\U` starts an 8-digit escape), and an agent parsing the frontmatter lost every field of the page.
// Each block below is read back by the `yaml` package as YAML 1.2 and as YAML 1.1 (PyYAML, js-yaml 3 and gray-matter
// read 1.1). Characters are built from code points: the editing tools once turned source escapes into raw characters.

const ch = (...codes: number[]): string => String.fromCodePoint(...codes);

const readBoth = (src: string): unknown[] => [parseYaml(src, { version: '1.2' }), parseYaml(src, { version: '1.1' })];

// Code points a YAML parser refuses raw or reads as a line break, and lone surrogates.
const rawUnsafe = (s: string): number[] =>
  [...s]
    .map((c) => c.codePointAt(0) as number)
    .filter((c) => c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || c === 0xfeff ||
      c === 0xfffe || c === 0xffff || (c >= 0xd800 && c <= 0xdfff));

// Values with no whitespace or control character: the HTML parser and cleanInline keep them as they are.
const BACKSLASH_AND_QUOTE_VALUES = [
  String.raw`C:\Users\Igor`,
  String.raw`Regex \q test`,
  String.raw`\U0001F600 is text, not an escape`,
  'ends with a backslash ' + String.fromCharCode(92),
  'She said "hi" and left',
  "it's 'single' quoted",
  '# not a comment: {a: [b]} & *ref !tag |> %',
];

const CONTROL_VALUES = [
  'tab' + ch(9) + 'inside',
  'line' + ch(10) + 'break and' + ch(13) + 'return',
  'C0 ' + ch(1, 7, 8, 11, 12, 27, 31) + ' end',
  'DEL ' + ch(0x7f) + ' NEL ' + ch(0x85) + ' C1 ' + ch(0x9b, 0x9f) + ' end',
  'LS ' + ch(0x2028) + ' PS ' + ch(0x2029) + ' end',
  'BOM ' + ch(0xfeff) + ' and ' + ch(0xfffe, 0xffff) + ' end',
  'emoji ' + ch(0x1f600) + ' and NBSP' + ch(0xa0) + 'ok',
  'NUL ' + ch(0) + ' end',
  '',
];

const frontmatterOf = (markdown: string): string => {
  expect(markdown.startsWith('---\n')).toBe(true);
  const end = markdown.indexOf('\n---\n', 4);
  expect(end).toBeGreaterThan(0);
  return markdown.slice(4, end);
};

const html = (value: string): string => {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  return `<!doctype html><html lang="${esc(value)}"><head><title>${esc(value)}</title>` +
    `<meta name="description" content="${esc(value)}"><meta name="author" content="${esc(value)}">` +
    `<meta property="og:title" content="og ${esc(value)}"></head>` +
    '<body><main><h1>Doc</h1><p>Body text here.</p></main></body></html>';
};

describe('yamlString (P2A-126)', () => {
  it('writes a scalar that YAML 1.2, YAML 1.1 and JSON read back unchanged', () => {
    for (const value of [...BACKSLASH_AND_QUOTE_VALUES, ...CONTROL_VALUES]) {
      const written = yamlString(value);
      for (const doc of readBoth(`k: ${written}`)) expect((doc as { k: string }).k, JSON.stringify(value)).toBe(value);
      expect(JSON.parse(written), JSON.stringify(value)).toBe(value);
      expect(rawUnsafe(written), JSON.stringify(value)).toEqual([]);
    }
  });

  it('writes a lone surrogate as U+FFFD and keeps a surrogate pair', () => {
    const value = 'a' + String.fromCharCode(0xd800) + 'b' + String.fromCharCode(0xdc00) + ch(0x1f600);
    const written = yamlString(value);
    expect(rawUnsafe(written)).toEqual([]);
    for (const doc of readBoth(`k: ${written}`)) {
      expect((doc as { k: string }).k).toBe('a' + ch(0xfffd) + 'b' + ch(0xfffd) + ch(0x1f600));
    }
  });

  it('was needed: the 0.4.35 writer (quote only) fails on a backslash title', () => {
    const old = (s: string): string => '"' + String(s).replace(/"/g, '\\"') + '"';
    expect(() => parseYaml(`k: ${old(String.raw`C:\Users\Igor`)}`, { version: '1.2' })).toThrow();
    expect(() => parseYaml(`k: ${old(String.raw`Regex \q test`)}`, { version: '1.1' })).toThrow();
  });
});

describe('htmlToMarkdown frontmatter parses for every value (P2A-126)', () => {
  it('keeps backslashes and quotes in title, description, author, og_title, language and source', () => {
    for (const value of BACKSLASH_AND_QUOTE_VALUES) {
      const baseUrl = 'https://example.com/a?q=' + String.raw`C:\Users\x` + '#' + String.raw`\frag`;
      const result = htmlToMarkdown(html(value), { baseUrl, includeFrontmatter: true });
      for (const doc of readBoth(frontmatterOf(result.markdown))) {
        const fm = doc as Record<string, string>;
        expect(fm.title, value).toBe(value);
        expect(fm.title).toBe(result.title);
        expect(fm.description, value).toBe(value);
        expect(fm.author, value).toBe(value);
        expect(fm.og_title, value).toBe('og ' + value);
        expect(fm.language, value).toBe(value);
        expect(fm.source).toBe(result.baseUrl);
        expect(fm.source).toContain('\\');
      }
    }
  });

  it('parses with control characters, line breaks and noncharacters in every field', () => {
    for (const value of CONTROL_VALUES) {
      const result = htmlToMarkdown(html(value), { baseUrl: 'https://example.com/', includeFrontmatter: true });
      const block = frontmatterOf(result.markdown);
      expect(rawUnsafe(block.replace(/\n/g, ' ')), JSON.stringify(value)).toEqual([]);
      for (const doc of readBoth(block)) {
        const fm = doc as Record<string, string>;
        // result.title is the raw <title>; the frontmatter writes it through cleanInline (spaces, tabs, line breaks).
        expect(fm.title, JSON.stringify(value)).toBe(cleanInline(result.title));
        for (const key of ['description', 'author', 'og_title', 'language']) {
          if (key in fm) expect(typeof fm[key], key).toBe('string');
        }
      }
    }
  });

  it('writes a parseable error frontmatter when the extraction fails', () => {
    const baseUrl = String.raw`C:\Users\"x"`;
    const message = String.raw`boom at C:\Temp\"q" ` + ch(0x2028) + ' end';
    // An option read inside the conversion throws, so the catch writes its fallback document.
    const opts = {
      baseUrl,
      includeFrontmatter: true,
      get includeHidden(): boolean {
        throw new Error(message);
      },
    };
    const result = htmlToMarkdown('<p>x</p>', opts);
    expect(result.markdown).toContain('# Page2AI extraction failed');
    for (const doc of readBoth(frontmatterOf(result.markdown))) {
      const fm = doc as Record<string, string>;
      expect(fm.title).toBe('Page2AI extraction failed');
      expect(fm.source).toBe(baseUrl);
      expect(fm.error).toBe(message);
    }
  });
});

describe('fetchAndConvert frontmatter of a text file parses (P2A-126)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a backslash and a quote of the decoded file name in the title', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('let a = 1;\n', { status: 200, headers: { 'content-type': 'text/plain' } })),
    );
    const result = await fetchAndConvert('https://example.com/a/C%5CUsers%5C%22x%22.js');
    expect(result.title).toBe(String.raw`C\Users\"x".js`);
    for (const doc of readBoth(frontmatterOf(result.markdown))) {
      expect((doc as Record<string, string>).title).toBe(result.title);
    }
  });
});
