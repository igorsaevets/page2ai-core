// P2A-098 (core 0.5.0): with `pdf: true`, fetchAndConvert reads a PDF that carries a text layer and returns it as
// labelled Markdown (extractor_source: pdf, page markers as HTML comments, page counts in the frontmatter); a PDF it
// cannot read gets a coded refusal. Without the option nothing changes: the 0.4.37 refusal, byte for byte.
// The PDFs are synthetic (fixtures/pdf-fixture.ts, fixtures/pdf-encrypted.ts). DNS and fetch are stubbed as in
// ai-document.test.ts. Reading needs Node PDF_MIN_NODE or later; below it every read here must refuse with
// pdf-node-version instead (the Node 20 leg of CI checks that half).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));

import { parse as parseYaml } from 'yaml';
import { FetchProtectionError, fetchAndConvert, setFetchLogSink, type FetchLogEntry } from '../../src/node/index.js';
import type { ConversionResult } from '../../src/node/convert.js';
import { makePdf, numberedPages } from './fixtures/pdf-fixture.js';
import { OWNER_ONLY_PDF, USER_PASSWORD_PDF } from './fixtures/pdf-encrypted.js';

// 0.4.37 has no PDF module: the gate falls back to the value T375 planned, and every read below then fails as it must.
const MIN_NODE: string = await import('../../src/node/pdf.js').then(
  (m: Record<string, unknown>) => String(m.PDF_MIN_NODE),
  () => '22.13.0',
);
const atLeast = (version: string, min: string): boolean => {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};
const CAN_READ = atLeast(process.versions.node, MIN_NODE);

const URL_PDF = 'https://docs.site.test/files/report.pdf';
const pdfAnswer = (body: Buffer, type: string | null = 'application/pdf', headers: Record<string, string> = {}): Response =>
  new Response(new Uint8Array(body), { status: 200, statusText: 'OK', headers: type === null ? headers : { 'content-type': type, ...headers } });
const htmlAnswer = (body: string): Response =>
  new Response(body, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html; charset=utf-8' } });

const frontmatter = (md: string): Record<string, unknown> => {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) throw new Error('no frontmatter');
  return parseYaml(m[1]!) as Record<string, unknown>;
};
const bodyOf = (md: string): string => md.replace(/^---\n[\s\S]*?\n---\n/, '');
const lines = (md: string): string[] => bodyOf(md).split('\n').filter((l) => l.trim() !== '');

describe('P2A-098: fetchAndConvert reads text-layer PDFs with pdf: true', () => {
  let entries: FetchLogEntry[] = [];
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    dns.table = { 'docs.site.test': '93.184.216.34' };
    entries = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  const stub = (answers: Record<string, () => Response>): void => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const answer = answers[String(input)];
      if (!answer) throw new Error(`unexpected fetch ${String(input)}`);
      return answer();
    });
  };

  // On a Node below the gate every read must refuse with pdf-node-version; above it the read must succeed.
  const read = async (url: string, opts: Record<string, unknown> = {}): Promise<ConversionResult | null> => {
    const run = fetchAndConvert(url, { pdf: true, ...opts } as Parameters<typeof fetchAndConvert>[1]);
    if (CAN_READ) return run;
    await expect(run).rejects.toMatchObject({ code: 'pdf-node-version' });
    return null;
  };
  // A refusal that only a reader can give (it needs the PDF parsed): below the gate the gate's refusal comes first.
  const refusal = async (url: string, opts: Record<string, unknown> = {}): Promise<FetchProtectionError | null> => {
    const err = await fetchAndConvert(url, { pdf: true, ...opts } as Parameters<typeof fetchAndConvert>[1]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(FetchProtectionError);
    if (!CAN_READ) {
      expect((err as FetchProtectionError).code).toBe('pdf-node-version');
      return null;
    }
    return err as FetchProtectionError;
  };

  it('reads application/pdf: extractor_source pdf, page markers as HTML comments, page counts', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Alpha line one', 'Alpha line two'], ['Beta line']], title: 'Synthetic Report' })) });
    const r = await read(URL_PDF);
    if (!r) return;
    expect(r.source).toBe('pdf');
    const fm = frontmatter(r.markdown);
    expect(fm).toMatchObject({
      title: 'Synthetic Report',
      source: URL_PDF,
      extractor: 'page2ai-core',
      extractor_source: 'pdf',
      pdf_pages: 2,
      pdf_pages_read: '1-2',
    });
    expect(String(fm.pdf_reader)).toMatch(/^unpdf 3\.0\.0 \(pdf\.js \d+\.\d+\.\d+\)$/);
    expect(fm.truncated).toBeUndefined();
    expect(lines(r.markdown)).toEqual(['<!-- page 1 -->', 'Alpha line one', 'Alpha line two', '<!-- page 2 -->', 'Beta line']);
    expect(r.title).toBe('Synthetic Report');
    expect(r.charCount).toBe(r.markdown.length);
  });

  it.each([
    'application/pdf; qs=0.001',
    'application/x-pdf',
    'Application/PDF',
  ])('reads a body labelled %s', async (type) => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Labelled body text']] }), type) });
    const r = await read(URL_PDF);
    if (!r) return;
    expect(frontmatter(r.markdown).extractor_source).toBe('pdf');
    expect(lines(r.markdown)).toContain('Labelled body text');
  });

  it.each([
    ['application/octet-stream', 0],
    ['application/octet-stream', 500],
    ['binary/octet-stream', 0],
    [null, 0],
  ])('reads %s when %PDF- comes after %i junk bytes (the bytes decide)', async (type, junk) => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Sniffed body text']], junkBefore: junk }), type) });
    const r = await read(URL_PDF);
    if (!r) return;
    expect(frontmatter(r.markdown).extractor_source).toBe('pdf');
    expect(lines(r.markdown)).toContain('Sniffed body text');
  });

  it('refuses a declared PDF whose first 1,024 bytes hold no %PDF- (an HTML error page): code pdf-not-pdf', async () => {
    const page = '<!doctype html><html><head><title>Error</title></head><body><p>Document not found.</p>' + 'x'.repeat(2000) + '</body></html>';
    stub({ [URL_PDF]: () => pdfAnswer(Buffer.from(page)) });
    const err = await fetchAndConvert(URL_PDF, { pdf: true }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FetchProtectionError);
    expect((err as FetchProtectionError).code).toBe('pdf-not-pdf');
    expect((err as FetchProtectionError).reason).toMatch(/1,024 bytes/);
    expect(entries.map((e) => e.reason)).toEqual(['pdf-not-pdf']);
  });

  it('refuses %PDF- that starts past byte 1,024 of a declared PDF', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Late header']], junkBefore: 1100 })) });
    await expect(fetchAndConvert(URL_PDF, { pdf: true })).rejects.toMatchObject({ code: 'pdf-not-pdf' });
  });

  it('refuses application/octet-stream that is not a PDF with the 0.4.37 message', async () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(3000, 7)]);
    stub({ [URL_PDF]: () => pdfAnswer(zip, 'application/octet-stream') });
    const err = await fetchAndConvert(URL_PDF, { pdf: true }).then(() => null, (e: unknown) => e);
    expect((err as Error).message).toBe(`fetch-protected: content-type "application/octet-stream" not in accepted set (url: ${URL_PDF})`);
  });

  it('reads a .pdf address that serves HTML as HTML', async () => {
    stub({ [URL_PDF]: () => htmlAnswer('<!doctype html><html><head><title>Viewer</title></head><body><main><h1>Viewer</h1><p>An HTML page at a .pdf address.</p></main></body></html>') });
    const r = await fetchAndConvert(URL_PDF, { pdf: true });
    expect(r.source).toBe('html-parse');
    expect(r.markdown).toContain('An HTML page at a .pdf address.');
  });

  it('refuses a PDF that needs a user password (code pdf-encrypted)', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(Buffer.from(USER_PASSWORD_PDF, 'base64')) });
    const err = await refusal(URL_PDF);
    if (!err) return;
    expect(err.code).toBe('pdf-encrypted');
    expect(err.reason).toMatch(/password/);
    expect(entries.map((e) => e.reason)).toEqual(['pdf-encrypted']);
  });

  it('reads a PDF with an owner password only, as every viewer opens it', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(Buffer.from(OWNER_ONLY_PDF, 'base64')) });
    const r = await read(URL_PDF);
    if (!r) return;
    expect(lines(r.markdown)).toEqual([
      '<!-- page 1 -->', 'Encrypted fixture page one', 'Second line of page one', '<!-- page 2 -->', 'Encrypted fixture page two',
    ]);
  });

  it('refuses a PDF with no text on any page: pdf-no-text, naming the page count', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [null, null, null] })) });
    const err = await refusal(URL_PDF);
    if (!err) return;
    expect(err.code).toBe('pdf-no-text');
    expect(err.reason).toMatch(/\b3 pages\b/);
    expect(entries.map((e) => e.reason)).toEqual(['pdf-no-text']);
  });

  it('writes a plain line for a page without text and counts it', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['First page text'], null, ['Third page text']] })) });
    const r = await read(URL_PDF);
    if (!r) return;
    const ls = lines(r.markdown);
    expect(ls[ls.indexOf('<!-- page 2 -->') + 1]).toMatch(/^\[no text on this page/);
    expect(frontmatter(r.markdown)).toMatchObject({ pdf_pages: 3, pdf_pages_read: '1-3', pdf_pages_without_text: 1 });
  });

  it('stops at the page cap with truncated and a visible line at the cut; a page range reads on', async () => {
    const pdf = makePdf({ pages: numberedPages(5) });
    stub({ [URL_PDF]: () => pdfAnswer(pdf) });
    const r = await read(URL_PDF, { maxPdfPages: 3 });
    if (!r) return;
    const fm = frontmatter(r.markdown);
    expect(fm).toMatchObject({ pdf_pages: 5, pdf_pages_read: '1-3', truncated: true });
    expect(String(fm.truncated_reason)).toMatch(/3-page cap/);
    const ls = lines(r.markdown);
    expect(ls).toContain('Page 3 text');
    expect(ls).not.toContain('Page 4 text');
    expect(ls[ls.length - 1]).toMatch(/^\[pages 4-5 of 5 not read: .*pdfPages "4-5"/);

    const rest = await read(URL_PDF, { pdfPages: '4-5' });
    if (!rest) return;
    expect(frontmatter(rest.markdown)).toMatchObject({ pdf_pages: 5, pdf_pages_read: '4-5' });
    expect(frontmatter(rest.markdown).truncated).toBeUndefined();
    expect(lines(rest.markdown)).toEqual(['<!-- page 4 -->', 'Page 4 text', '<!-- page 5 -->', 'Page 5 text']);
    const open = await read(URL_PDF, { pdfPages: '4-' });
    expect(open && frontmatter(open.markdown).pdf_pages_read).toBe('4-5');
    const one = await read(URL_PDF, { pdfPages: '2' });
    expect(one && lines(one.markdown)).toEqual(['<!-- page 2 -->', 'Page 2 text']);
  });

  it('refuses a page range past the last page, naming the page count', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: numberedPages(5) })) });
    const err = await refusal(URL_PDF, { pdfPages: '9-12' });
    if (!err) return;
    expect(err.code).toBe('pdf-page-range');
    expect(err.reason).toMatch(/\b5 pages\b/);
  });

  it.each(['0', '5-2', 'abc', '1-2-3', ''])('rejects the malformed page range %j before any request', async (pages) => {
    stub({});
    await expect(fetchAndConvert(URL_PDF, { pdf: true, pdfPages: pages } as Parameters<typeof fetchAndConvert>[1])).rejects.toThrow(RangeError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('cuts at the character cap at a page boundary', async () => {
    const long = 'x'.repeat(60);
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [[`A${long}`], [`B${long}`], [`C${long}`]] })) });
    const r = await read(URL_PDF, { maxPdfChars: 170 });
    if (!r) return;
    const fm = frontmatter(r.markdown);
    expect(fm).toMatchObject({ pdf_pages: 3, pdf_pages_read: '1-2', truncated: true });
    expect(String(fm.truncated_reason)).toMatch(/170-character cap/);
    expect(lines(r.markdown)).toContain(`B${long}`);
    expect(lines(r.markdown)).not.toContain(`C${long}`);
    expect(lines(r.markdown).at(-1)).toMatch(/pdfPages "3"/);
  });

  it('refuses a PDF over the byte cap with its size: from Content-Length, and while streaming', async () => {
    const pdf = makePdf({ pages: numberedPages(30, ['filler line for size']) });
    stub({ [URL_PDF]: () => pdfAnswer(pdf, 'application/pdf', { 'content-length': String(pdf.length) }) });
    const declared = await fetchAndConvert(URL_PDF, { pdf: true, maxPdfBytes: 1000 }).then(() => null, (e: unknown) => e);
    expect((declared as FetchProtectionError).code).toBe('pdf-too-large');
    expect((declared as FetchProtectionError).reason).toContain(pdf.length.toLocaleString('en-US'));
    fetchSpy?.mockRestore();
    stub({ [URL_PDF]: () => pdfAnswer(pdf) });
    const streamed = await fetchAndConvert(URL_PDF, { pdf: true, maxPdfBytes: 1000 }).then(() => null, (e: unknown) => e);
    expect((streamed as FetchProtectionError).code).toBe('pdf-too-large');
    expect((streamed as FetchProtectionError).reason).toMatch(/more than 1,000 bytes/);
    expect(entries.map((e) => e.reason)).toEqual(['pdf-too-large', 'pdf-too-large']);
  });

  it('refuses a PDF pdf.js cannot open: pdf-broken', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(Buffer.from('%PDF-1.7\n' + 'not a pdf body '.repeat(200))) });
    const err = await refusal(URL_PDF);
    if (!err) return;
    expect(err.code).toBe('pdf-broken');
  });

  it("reads with the caller's own pdf.js globals in place and leaves them untouched", async () => {
    const g = globalThis as Record<string, unknown>;
    const fakeWorker = { WorkerMessageHandler: { setup: () => { throw new Error('the caller\'s fake pdf.js worker'); } } };
    const before = { pdfjsWorker: g.pdfjsWorker, pdfjsLib: g.pdfjsLib, DOMMatrix: g.DOMMatrix };
    g.pdfjsWorker = fakeWorker;
    try {
      stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Realm check text']] })) });
      const r = await read(URL_PDF);
      if (r) expect(lines(r.markdown)).toContain('Realm check text');
      expect(g.pdfjsWorker).toBe(fakeWorker);
      expect(g.pdfjsLib).toBe(before.pdfjsLib);
      expect(g.DOMMatrix).toBe(before.DOMMatrix);
    } finally {
      if (before.pdfjsWorker === undefined) delete g.pdfjsWorker;
      else g.pdfjsWorker = before.pdfjsWorker;
    }
  });

  it('keeps PDF text from becoming Markdown structure (headings, HTML, fences, setext lines, references)', async () => {
    const hostile = [
      '# Not a heading', '###### Not one either', '<!-- page 99 -->', '<script>alert(1)</script>', '```', '~~~',
      'Setext candidate', '===', 'Another candidate', '---', '> not a quote', '[ref]: https://example.com/hidden',
      '| a | b |', '    four spaces before', '* * *',
    ];
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [hostile] })) });
    const r = await read(URL_PDF);
    if (!r) return;
    const ls = lines(r.markdown);
    expect(ls.filter((l) => /^ {0,3}#{1,6}(\s|$)/.test(l))).toEqual([]);
    expect(ls.filter((l) => /^ {0,3}</.test(l))).toEqual(['<!-- page 1 -->']);
    expect(ls.filter((l) => /^ {0,3}(`{3,}|~{3,})/.test(l))).toEqual([]);
    expect(ls.filter((l) => /^ {0,3}(=+|-+)[ \t]*$/.test(l))).toEqual([]);
    expect(ls.filter((l) => /^ {0,3}(\[[^\]]*\]:|>|\|)/.test(l))).toEqual([]);
    expect(ls.filter((l) => /^ {4}/.test(l))).toEqual([]);
    expect(ls.filter((l) => /^ {0,3}([-*_])( *\1){2,} *$/.test(l))).toEqual([]);
    for (const word of ['Not a heading', 'page 99', 'alert(1)', 'Setext candidate', 'not a quote', 'example.com/hidden', 'four spaces before']) {
      expect(bodyOf(r.markdown)).toContain(word);
    }
  });

  it('takes the title from the PDF, skipping empty, Untitled and «Microsoft Word - » names, else the file name', async () => {
    const url = 'https://docs.site.test/files/annual%20report%202026.pdf';
    for (const [title, expected] of [
      [undefined, 'annual report 2026.pdf'],
      ['', 'annual report 2026.pdf'],
      ['Untitled', 'annual report 2026.pdf'],
      ['Microsoft Word - draft.docx', 'annual report 2026.pdf'],
      ['Rules of the Road', 'Rules of the Road'],
    ] as const) {
      fetchSpy?.mockRestore();
      stub({ [url]: () => pdfAnswer(makePdf({ pages: [['Title check']], ...(title === undefined ? {} : { title }) })) });
      const r = await read(url);
      if (!r) return;
      expect(r.title).toBe(expected);
      expect(frontmatter(r.markdown).title).toBe(expected);
    }
  }, 30_000);

  it('writes the printed page label when it differs from the page number', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: numberedPages(3), romanFirst: 2 })) });
    const r = await read(URL_PDF);
    if (!r) return;
    expect(lines(r.markdown).filter((l) => l.startsWith('<!--'))).toEqual([
      '<!-- page 1 (printed i) -->', '<!-- page 2 (printed ii) -->', '<!-- page 3 (printed 1) -->',
    ]);
  });

  it('returns the body alone with includeFrontmatter: false', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [['Body only text']] })) });
    const r = await read(URL_PDF, { includeFrontmatter: false });
    if (!r) return;
    expect(r.markdown.startsWith('<!-- page 1 -->\n')).toBe(true);
    expect(r.markdown).toContain('Body only text');
  });

  it('logs no PDF metadata or text with a refusal', async () => {
    stub({ [URL_PDF]: () => pdfAnswer(makePdf({ pages: [null, null], title: 'Secret Memo Title' })) });
    await fetchAndConvert(URL_PDF, { pdf: true }).catch(() => undefined);
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries[0])).not.toContain('Secret Memo Title');
    expect(entries[0]).toMatchObject({ kind: 'failed', site: 'docs.site.test', status: 200, reason: CAN_READ ? 'pdf-no-text' : 'pdf-node-version' });
  });
});

describe('P2A-098: without pdf: true nothing changes', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
  let entries: FetchLogEntry[] = [];
  beforeEach(() => {
    dns.table = { 'docs.site.test': '93.184.216.34' };
    entries = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  it('refuses application/pdf with the 0.4.37 message, byte for byte (a control: green on 0.4.37 too)', async () => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => pdfAnswer(makePdf({ pages: [['Unread']] })));
    const err = await fetchAndConvert(URL_PDF).then(() => null, (e: unknown) => e);
    expect((err as Error).message).toBe(`fetch-protected: content-type "application/pdf" not in accepted set (url: ${URL_PDF})`);
    expect((err as FetchProtectionError).code).toBeUndefined();
    expect(entries.map((e) => e.reason)).toEqual(['content-type']);
  });
});
