// P2A-098 (core 0.5.0): the limits around the PDF reader thread (pdf.ts), with stand-in readers from
// fixtures/pdf-workers/: a hung reader is stopped at the deadline (the thread ends; a rejected promise alone is not
// enough), memory that runs over is stopped (outside the heap by the watchdog, inside by the heap limit), at most
// MAX_PDF_JOBS run at once, a caller's signal stops a running and a waiting read, the reader's output never reaches the
// process's stdout (an MCP server's protocol channel), and the support checks (Node gate, reader present, its version)
// refuse before anything is loaded. Plus the pure helpers: page ranges, line escapes, the %PDF- window.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchProtectionError } from '../../src/node/fetch-protected.js';
import {
  MAX_PDF_JOBS,
  PDF_MIN_NODE,
  _pdfInternals,
  _resetPdfInternals,
  escapePdfLine,
  parsePdfPages,
  pdfReadLimits,
  pdfSupportProblem,
  pdfToMarkdown,
} from '../../src/node/pdf.js';
import { PDF_SNIFF_BYTES, pdfHeaderOffset } from '../../src/node/pdf-detect.js';

const fixture = (name: string): URL => new URL(`./fixtures/pdf-workers/${name}.mjs`, import.meta.url);
const URL_PDF = 'https://docs.site.test/a.pdf';
const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

const readWith = (worker: string, limits: Parameters<typeof pdfReadLimits>[0] = {}, signal?: AbortSignal) => {
  _pdfInternals.workerUrl = fixture(worker);
  return pdfToMarkdown(BYTES, { url: URL_PDF, fallbackTitle: 'a.pdf', limits: pdfReadLimits(limits), signal });
};
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(FetchProtectionError);
  return (e as FetchProtectionError).code;
};

describe('P2A-098: limits around the PDF reader thread', () => {
  beforeEach(() => {
    // The stand-in readers need neither unpdf nor a new Node: the gate and the lookup are passed here.
    _pdfInternals.nodeVersion = '24.0.0';
    _pdfInternals.findReader = () => ({ url: 'file:///not-loaded-by-the-stand-ins.mjs', version: '3.0.0' });
  });
  afterEach(async () => {
    await vi.waitFor(() => expect(_pdfInternals.live).toBe(0), { timeout: 5000 });
    _resetPdfInternals();
  });

  it('stops a hung reader at the deadline: pdf-timeout, and the thread ends', async () => {
    const started = Date.now();
    expect(await codeOf(readWith('hang', { pdfTimeoutMs: 300 }))).toBe('pdf-timeout');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(3000);
    await vi.waitFor(() => expect(_pdfInternals.live).toBe(0), { timeout: 2000 });
  });

  it('stops a reader whose memory outside the heap runs over (the RSS watchdog): pdf-memory', async () => {
    _pdfInternals.rssGrowthLimitBytes = 128 * 1024 * 1024;
    expect(await codeOf(readWith('grow-rss', { pdfTimeoutMs: 15000 }))).toBe('pdf-memory');
  }, 20000);

  it('stops a reader whose heap passes its limit: pdf-memory', async () => {
    _pdfInternals.heapMb = 16;
    expect(await codeOf(readWith('grow-heap', { pdfTimeoutMs: 15000 }))).toBe('pdf-memory');
  }, 20000);

  it("starts the reader without the host's command-line flags (0.5.1: --input-type broke 0.5.0)", async () => {
    const r = await readWith('execargv');
    expect(r.markdown).toContain('execArgv=[]');
  });

  it('refuses a reader that ends without an answer: pdf-broken', async () => {
    expect(await codeOf(readWith('exit'))).toBe('pdf-broken');
  });

  it(`runs at most ${MAX_PDF_JOBS} readers at once; the others wait their turn and still finish`, async () => {
    _pdfInternals.peak = 0;
    const results = await Promise.all([1, 2, 3, 4].map(() => readWith('slow')));
    expect(results.map((r) => r.markdown.includes('slow fixture text'))).toEqual([true, true, true, true]);
    expect(_pdfInternals.peak).toBe(MAX_PDF_JOBS);
  });

  it("stops a running read and a waiting one on the caller's signal", async () => {
    const controller = new AbortController();
    const reads = [1, 2, 3].map(() => readWith('hang', { pdfTimeoutMs: 15000 }, controller.signal).then(() => 'done', (e: Error) => e.name));
    setTimeout(() => controller.abort(), 150);
    expect(await Promise.all(reads)).toEqual(['AbortError', 'AbortError', 'AbortError']);
  });

  it("keeps the reader's stdout and stderr out of the process's", async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    try {
      const r = await readWith('noisy');
      expect(r.markdown).toContain('noisy fixture text');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const written = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0]));
      expect(written.filter((w) => w.includes('PDF-WORKER-NOISE'))).toEqual([]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it.each(['22.12.9', '20.19.0', '18.20.4'])('refuses on Node %s before loading anything: pdf-node-version', async (v) => {
    _pdfInternals.nodeVersion = v;
    const find = vi.fn(_pdfInternals.findReader);
    _pdfInternals.findReader = find;
    const e = await readWith('hang').then(() => null, (x: unknown) => x as FetchProtectionError);
    expect(e?.code).toBe('pdf-node-version');
    expect(e?.reason).toContain(`Node ${PDF_MIN_NODE} or later`);
    expect(find).not.toHaveBeenCalled();
    expect(pdfSupportProblem()?.code).toBe('pdf-node-version');
  });

  it('refuses without the reader, naming the install line: pdf-reader-missing', async () => {
    _pdfInternals.findReader = () => {
      throw Object.assign(new Error("Cannot find module 'unpdf'"), { code: 'MODULE_NOT_FOUND' });
    };
    const e = await readWith('hang').then(() => null, (x: unknown) => x as FetchProtectionError);
    expect(e?.code).toBe('pdf-reader-missing');
    expect(e?.reason).toContain('npm install unpdf@3.0.0');
    expect(pdfSupportProblem()).toEqual({ code: 'pdf-reader-missing', reason: e?.reason });
  });

  it('refuses another version of the reader: pdf-reader-version', async () => {
    _pdfInternals.findReader = () => ({ url: 'file:///x.mjs', version: '3.1.0' });
    const e = await readWith('hang').then(() => null, (x: unknown) => x as FetchProtectionError);
    expect(e?.code).toBe('pdf-reader-version');
    expect(e?.reason).toContain('unpdf 3.1.0 is installed');
  });

  it('finds the installed reader from core itself, and reports no problem on a supported Node', () => {
    _resetPdfInternals();
    _pdfInternals.nodeVersion = '24.0.0';
    expect(_pdfInternals.findReader()).toMatchObject({ version: '3.0.0' });
    expect(pdfSupportProblem()).toBeUndefined();
  });
});

describe('P2A-098: page ranges, line escapes and the %PDF- window', () => {
  it.each([
    ['4', { first: 4, last: 4 }],
    ['4-9', { first: 4, last: 9 }],
    [' 4 - 9 ', { first: 4, last: 9 }],
    ['4-', { first: 4 }],
    ['1-1', { first: 1, last: 1 }],
  ])('parses %j', (spec, range) => {
    expect(parsePdfPages(spec)).toEqual(range);
  });

  it.each(['', '0', '0-3', '5-2', 'abc', '1-2-3', '-3', '1,3', '1.5'])('rejects %j with a RangeError', (spec) => {
    expect(() => parsePdfPages(spec)).toThrow(RangeError);
  });

  it.each([
    ['# heading', '\\# heading'], ['<!-- page 3 -->', '\\<!-- page 3 -->'], ['> quote', '\\> quote'],
    ['[a]: https://x.test', '\\[a]: https://x.test'], ['| a | b |', '\\| a | b |'], ['```js', '\\```js'],
    ['~~~', '\\~~~'], ['===', '\\==='], ['-', '\\-'], ['---', '\\---'], ['* * *', '\\* * *'], ['___', '\\___'],
    ['    indented', 'indented'], ['plain text', 'plain text'], ['- a list item', '- a list item'],
    ['1. Introduction', '1. Introduction'], ['a # not at the start', 'a # not at the start'], ['   ', ''],
  ])('escapes %j as %j', (line, escaped) => {
    expect(escapePdfLine(line)).toBe(escaped);
  });

  it('finds %PDF- only when it ends inside the first 1,024 bytes', () => {
    const at = (offset: number): Uint8Array => new Uint8Array([...new Uint8Array(offset).fill(0x41), 0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(pdfHeaderOffset(at(0))).toBe(0);
    expect(pdfHeaderOffset(at(500))).toBe(500);
    expect(pdfHeaderOffset(at(PDF_SNIFF_BYTES - 5))).toBe(PDF_SNIFF_BYTES - 5);
    expect(pdfHeaderOffset(at(PDF_SNIFF_BYTES - 4))).toBe(-1);
    expect(pdfHeaderOffset(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(-1);
  });

  it('rejects caps that are not whole numbers of 1 or more', () => {
    expect(() => pdfReadLimits({ maxPdfPages: 0 })).toThrow(RangeError);
    expect(() => pdfReadLimits({ maxPdfChars: 1.5 })).toThrow(RangeError);
    expect(() => pdfReadLimits({ pdfTimeoutMs: -1 })).toThrow(RangeError);
    expect(pdfReadLimits({})).toMatchObject({ range: { first: 1 }, maxPages: 500, maxChars: 2_000_000, timeoutMs: 20_000 });
  });
});
