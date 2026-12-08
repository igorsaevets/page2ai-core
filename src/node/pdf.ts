// P2A-098 (core 0.5.0): reading the text layer of a PDF, for fetchAndConvert with `pdf: true`.
//
// Why it looks like this (DECISIONS T375, after a panel of 14 models; D:\AI_Scratch\web-to-md\t374-panel\READING.md):
// - The reader is unpdf 3.0.0 (pdf.js 6.5.438 inside), an OPTIONAL peer of core, so HTML-only users install nothing.
//   A missing reader, or another version of it, is refused with the install line, never loaded half-way.
// - It runs in a worker_threads Worker (pdf-worker.mjs), never on the caller's thread: pdf.js keeps globals per realm
//   (a host running its own pdf.js broke it in T374), and a thread can be stopped. The thread gets the PDF's bytes only.
// - Limits per PDF: a parse deadline (20 s by default, apart from the fetch timeout), a heap limit for the thread, a
//   watchdog on the process's resident memory, and at most MAX_PDF_JOBS threads per process (more wait their turn).
//   They are a courtesy to the host, NOT a security boundary: a Worker's heap limit leaves ArrayBuffers and wasm memory
//   out (a panel voice let 600 MB of Buffers through a 64 MB limit), and the watchdog samples. A server that reads PDFs
//   for strangers runs the reader in a child process under an operating-system memory cap.
// - The Node gate: pdf.js 6.5.438 declares node >=22.13.0 || >=24; unpdf declares nothing and fails at import on
//   Node 20 (no global Iterator). Below the gate the read is refused before anything is loaded.
// - Output: core's frontmatter with `extractor_source: pdf` and the page counts; one marker per page as an HTML comment
//   (never a heading: 207 «Page N» headings would bury the document's own); every line as extracted, with a backslash
//   before whatever would make it Markdown structure. No header or footer stripping, no dehyphenation, no paragraph
//   joining, no column reordering: what pdf.js gives, page by page, labelled as such.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ConversionResult, PdfSummary } from './convert.js';
import { FetchProtectionError, type FetchProtectionCode } from './fetch-protected.js';
import { currentFetchSignal } from './fetch-policy.js';
import { yamlString as yq } from './yaml-scalar.js';
import { CORE_VERSION } from '../shared/constants.js';

/** The oldest Node that reads PDFs (pdf.js 6.5.438's own engines field). */
export const PDF_MIN_NODE = '22.13.0';
/** The PDF reader package, an optional peer dependency, and the one version core reads with. */
export const PDF_READER = 'unpdf';
export const PDF_READER_VERSION = '3.0.0';
export const DEFAULT_MAX_PDF_PAGES = 500;
export const DEFAULT_MAX_PDF_CHARS = 2_000_000;
export const DEFAULT_PDF_TIMEOUT_MS = 20_000;
/** PDF threads one process runs at once; more reads wait for a free one. */
export const MAX_PDF_JOBS = 2;

const WORKER_HEAP_MB = 256;
const WORKER_STACK_MB = 8;
const RSS_GROWTH_LIMIT_BYTES = 1024 * 1024 * 1024;
const RSS_SAMPLE_MS = 100;

const num = (n: number): string => n.toLocaleString('en-US');

/** A page range: `first` to `last` (to the end when `last` is missing). */
export interface PdfPageRange {
  first: number;
  last?: number;
}

/** Parses "4", "4-9" or "4-" (to the end). Anything else is a RangeError. */
export const parsePdfPages = (spec: string): PdfPageRange => {
  const m = /^\s*(\d{1,7})\s*(?:(-)\s*(\d{1,7})?)?\s*$/.exec(spec);
  const first = m ? Number(m[1]) : NaN;
  const last = m && m[2] ? (m[3] === undefined ? undefined : Number(m[3])) : first;
  if (!m || first < 1 || (last !== undefined && last < first)) {
    throw new RangeError(`pdfPages "${spec}" is not a page or a page range: write "4", "4-9" or "4-" (pages count from 1)`);
  }
  return last === undefined ? { first } : { first, last };
};

/** The PDF options of fetchAndConvert, checked before anything is fetched. */
export interface PdfReadLimits {
  range: PdfPageRange;
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
}

const positiveInt = (name: string, value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a whole number of 1 or more, not ${String(value)}`);
  return value;
};

export const pdfReadLimits = (o: {
  pdfPages?: string;
  maxPdfPages?: number;
  maxPdfChars?: number;
  pdfTimeoutMs?: number;
}): PdfReadLimits => ({
  range: o.pdfPages === undefined ? { first: 1 } : parsePdfPages(o.pdfPages),
  maxPages: positiveInt('maxPdfPages', o.maxPdfPages, DEFAULT_MAX_PDF_PAGES),
  maxChars: positiveInt('maxPdfChars', o.maxPdfChars, DEFAULT_MAX_PDF_CHARS),
  timeoutMs: positiveInt('pdfTimeoutMs', o.pdfTimeoutMs, DEFAULT_PDF_TIMEOUT_MS),
});

const versionAtLeast = (version: string, min: string): boolean => {
  const a = version.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

interface ReaderModule {
  /** The reader's entry point as a file URL, resolved from core's own folder. */
  url: string;
  version: string;
}

const findReader = (): ReaderModule => {
  const entry = createRequire(import.meta.url).resolve(PDF_READER);
  let dir = dirname(entry);
  for (let i = 0; i < 4; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === PDF_READER) return { url: pathToFileURL(entry).href, version: String(pkg.version) };
    } catch { /* not this folder */ }
    dir = dirname(dir);
  }
  return { url: pathToFileURL(entry).href, version: 'of unknown version' };
};

const defaults = {
  workerUrl: new URL('./pdf-worker.mjs', import.meta.url),
  nodeVersion: undefined as string | undefined,
  findReader,
  heapMb: WORKER_HEAP_MB,
  rssGrowthLimitBytes: RSS_GROWTH_LIMIT_BYTES,
};

/** Test hooks (the worker, the Node version, the reader lookup, the memory limits) and counters. Not API. */
export const _pdfInternals = { ...defaults, live: 0, peak: 0 };
export const _resetPdfInternals = (): void => {
  Object.assign(_pdfInternals, defaults, { peak: _pdfInternals.live });
};

const supportCheck = (url: string): ReaderModule => {
  const node = _pdfInternals.nodeVersion ?? process.versions.node;
  if (!versionAtLeast(node, PDF_MIN_NODE)) {
    throw new FetchProtectionError(
      `reading PDFs needs Node ${PDF_MIN_NODE} or later (the PDF reader, pdf.js 6.5, does not run on older versions); ` +
        `this process runs Node ${node}`,
      url,
      'pdf-node-version',
    );
  }
  let reader: ReaderModule;
  try {
    reader = _pdfInternals.findReader();
  } catch {
    throw new FetchProtectionError(
      `reading PDFs needs the optional package ${PDF_READER} ${PDF_READER_VERSION}, which is not installed beside ` +
        `@page2ai/core: npm install ${PDF_READER}@${PDF_READER_VERSION}`,
      url,
      'pdf-reader-missing',
    );
  }
  if (reader.version !== PDF_READER_VERSION) {
    throw new FetchProtectionError(
      `reading PDFs needs ${PDF_READER} ${PDF_READER_VERSION} exactly (the version this core was tested with); ` +
        `${PDF_READER} ${reader.version} is installed: npm install ${PDF_READER}@${PDF_READER_VERSION}`,
      url,
      'pdf-reader-version',
    );
  }
  return reader;
};

/**
 * Whether this process can read PDFs: undefined when it can, else the code and reason every PDF read would be refused
 * with (pdf-node-version, pdf-reader-missing or pdf-reader-version). Nothing is loaded.
 */
export const pdfSupportProblem = (): { code: FetchProtectionCode; reason: string } | undefined => {
  try {
    supportCheck('');
    return undefined;
  } catch (e) {
    const f = e as FetchProtectionError;
    return { code: f.code as FetchProtectionCode, reason: f.reason };
  }
};

// At most MAX_PDF_JOBS threads at once, counted until each thread has exited (a stopped thread holds its memory until
// then); the rest wait in order, and a caller's signal takes a waiting read out.
let running = 0;
const waiting: (() => void)[] = [];

const abortError = (): Error => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

const acquire = (signal: AbortSignal | undefined): Promise<void> => {
  if (signal?.aborted) return Promise.reject(abortError());
  if (running < MAX_PDF_JOBS) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const grant = (): void => {
      signal?.removeEventListener('abort', onAbort);
      running++;
      resolve();
    };
    const onAbort = (): void => {
      const i = waiting.indexOf(grant);
      if (i >= 0) waiting.splice(i, 1);
      reject(abortError());
    };
    waiting.push(grant);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const release = (): void => {
  running--;
  waiting.shift()?.();
};

interface WorkerPage {
  n: number;
  label?: string;
  text: string;
  error?: string;
}
interface WorkerDone {
  type: 'done';
  total: number;
  pages: WorkerPage[];
  stop: { kind: 'pages' | 'chars'; next: number } | null;
  title: string;
  pdfjs: string;
}
interface WorkerError {
  type: 'error';
  kind: 'password' | 'invalid' | 'range' | 'reader' | 'other';
  message: string;
  total?: number;
}

const memoryRefusal = (url: string, detail: string): FetchProtectionError =>
  new FetchProtectionError(`the PDF needed more memory than its reader may use (${detail}); the reader was stopped`, url, 'pdf-memory');

const workerRefusal = (m: WorkerError, url: string, rangeText: string): Error => {
  switch (m.kind) {
    case 'password':
      return new FetchProtectionError(
        'the PDF is encrypted with a user password (a viewer asks for it before it shows anything); page2ai does not ' +
          'take passwords',
        url,
        'pdf-encrypted',
      );
    case 'range':
      return new FetchProtectionError(
        `the PDF has ${num(m.total ?? 0)} page${m.total === 1 ? '' : 's'}; pdfPages "${rangeText}" names none of them`,
        url,
        'pdf-page-range',
      );
    case 'reader':
      return new FetchProtectionError(`the PDF reader ${PDF_READER} could not be loaded: ${m.message}`, url, 'pdf-reader-missing');
    case 'invalid':
      return new FetchProtectionError(`pdf.js could not open the PDF: ${m.message}`, url, 'pdf-broken');
    default:
      return new FetchProtectionError(`the PDF reader failed: ${m.message}`, url, 'pdf-broken');
  }
};

const runReader = (
  reader: ReaderModule,
  bytes: Uint8Array,
  limits: PdfReadLimits,
  url: string,
  signal: AbortSignal | undefined,
): Promise<WorkerDone> =>
  new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(_pdfInternals.workerUrl, {
        workerData: {
          readerUrl: reader.url,
          bytes,
          first: limits.range.first,
          last: limits.range.last,
          maxPages: limits.maxPages,
          // The thread stops collecting text well past the character cap; the cut itself is made here, page-exact.
          maxRawChars: limits.maxChars * 2 + 65536,
        },
        resourceLimits: { maxOldGenerationSizeMb: _pdfInternals.heapMb, stackSizeMb: WORKER_STACK_MB },
        // None of the host's command-line flags: a thread inherits them by default, and some do not apply to a thread
        // started from a file (`node --input-type=module -e ...` made 0.5.0's reader fail to start, T376).
        execArgv: [],
        // The thread's stdout and stderr are not the process's: an MCP server's stdout carries its protocol.
        stdout: true,
        stderr: true,
      });
    } catch (e) {
      release();
      reject(new FetchProtectionError(`the PDF reader could not start: ${e instanceof Error ? e.message : String(e)}`, url, 'pdf-broken'));
      return;
    }
    _pdfInternals.live++;
    _pdfInternals.peak = Math.max(_pdfInternals.peak, _pdfInternals.live);
    worker.stdout.resume();
    worker.stderr.resume();
    const rssAtStart = process.memoryUsage.rss();
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearInterval(watchdog);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate().catch(() => undefined);
      outcome();
    };
    const deadline = setTimeout(() => {
      finish(() =>
        reject(
          new FetchProtectionError(
            `the PDF reader did not finish within ${num(limits.timeoutMs / 1000)} s (pdfTimeoutMs); it was stopped`,
            url,
            'pdf-timeout',
          ),
        ),
      );
    }, limits.timeoutMs);
    const watchdog = setInterval(() => {
      const grown = process.memoryUsage.rss() - rssAtStart;
      if (grown > _pdfInternals.rssGrowthLimitBytes) {
        finish(() => reject(memoryRefusal(url, `the process grew by ${num(Math.round(grown / 1048576))} MB while reading it`)));
      }
    }, RSS_SAMPLE_MS);
    const onAbort = (): void => finish(() => reject(abortError()));
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (m: WorkerDone | WorkerError) => {
      if (m.type === 'done') finish(() => resolve(m));
      else finish(() => reject(workerRefusal(m, url, rangeText(limits.range))));
    });
    worker.on('error', (e: Error & { code?: string }) => {
      finish(() =>
        reject(
          e.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? memoryRefusal(url, `the reader's heap passed its ${num(_pdfInternals.heapMb)} MB limit`)
            : new FetchProtectionError(`the PDF reader failed: ${String(e.message).slice(0, 300)}`, url, 'pdf-broken'),
        ),
      );
    });
    worker.on('exit', (code) => {
      _pdfInternals.live--;
      release();
      finish(() => reject(new FetchProtectionError(`the PDF reader stopped without an answer (exit code ${code})`, url, 'pdf-broken')));
    });
  });

const rangeText = (r: PdfPageRange): string => (r.last === undefined ? `${r.first}-` : r.first === r.last ? `${r.first}` : `${r.first}-${r.last}`);
const span = (first: number, last: number): string => (first === last ? `${first}` : `${first}-${last}`);

// Control characters other than tab and line feed (pdf.js passes some through from broken fonts) are dropped.
const cleanText = (s: string): string => s.replace(/\p{Cc}/gu, (c) => (c === '\n' || c === '\t' ? c : ''));

// What a Markdown reader takes as structure at the start of a line: an ATX heading, an HTML block (and so a forged
// page marker), a block quote, a link reference definition (which hides its line), a table row, a code fence; and a
// whole line of `=` or `-` (a setext underline turns the line above into a heading) or a thematic break. Leading
// spaces go too, so no line becomes an indented code block. A backslash before the first character keeps it text.
const STRUCTURE_START = /^(?:#|<|>|\[|\||`{3}|~{3})/;
const WHOLE_LINE_STRUCTURE = /^(?:=+|-+|([-*_])(?:[ \t]*\1){2,})[ \t]*$/;

/** One line of PDF text as Markdown text: trimmed, and escaped where it would start Markdown structure. */
export const escapePdfLine = (raw: string): string => {
  const line = raw.trim();
  if (line === '') return '';
  return STRUCTURE_START.test(line) || WHOLE_LINE_STRUCTURE.test(line) ? '\\' + line : line;
};

const pageMarker = (page: WorkerPage): string => {
  const label = (page.label ?? '').replace(/[^\p{L}\p{N} ._/-]/gu, '').trim().slice(0, 24);
  return `<!-- page ${page.n}${label && label !== String(page.n) ? ` (printed ${label})` : ''} -->`;
};

const NO_TEXT_LINE = '[no text on this page: it may be a scan or a picture]';

const pageBlock = (page: WorkerPage): { text: string; hasText: boolean } => {
  const out = [pageMarker(page)];
  if (page.error !== undefined) {
    out.push(`[page ${page.n} could not be read: ${page.error.replace(/\s+/g, ' ').slice(0, 150)}]`);
    return { text: out.join('\n'), hasText: false };
  }
  const kept: string[] = [];
  for (const line of cleanText(page.text).split(/\r\n?|\n/)) {
    const l = escapePdfLine(line);
    if (l === '' && (kept.length === 0 || kept[kept.length - 1] === '')) continue;
    kept.push(l);
  }
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
  if (kept.length === 0) out.push(NO_TEXT_LINE);
  // No argument spread (long-page.test.ts): a page can hold more lines than a call has room for arguments.
  else for (const l of kept) out.push(l);
  return { text: out.join('\n'), hasText: kept.length > 0 };
};

// A PDF title is skipped when it names nothing: empty, «Untitled», or the «Microsoft Word - file.docx» that Office
// writes when nobody set one.
const EMPTY_TITLE = /^(?:untitled\b|microsoft (?:word|powerpoint|excel|office word) - )/i;
const pickTitle = (pdfTitle: string, fallback: string): string => {
  const t = cleanText(pdfTitle).replace(/\s+/g, ' ').trim();
  return t !== '' && !EMPTY_TITLE.test(t) ? t.slice(0, 300) : fallback;
};

export interface PdfToMarkdownOptions {
  /** The address the PDF came from (the frontmatter's `source`). */
  url: string;
  /** The title when the PDF names none (the file name). */
  fallbackTitle: string;
  includeFrontmatter?: boolean;
  limits: PdfReadLimits;
  signal?: AbortSignal;
}

/** Reads a PDF's text layer into core's Markdown (see the top of this file), or throws a coded FetchProtectionError. */
export const pdfToMarkdown = async (bytes: Uint8Array, o: PdfToMarkdownOptions): Promise<ConversionResult> => {
  const reader = supportCheck(o.url);
  const signal = o.signal ?? currentFetchSignal();
  // The slot is held until the reader's thread has exited, not until its answer came (runReader releases it).
  await acquire(signal);
  const done = await runReader(reader, bytes, o.limits, o.url, signal);

  const { total, pages } = done;
  const requestedLast = Math.min(o.limits.range.last ?? total, total);
  const blocks: string[] = [];
  let length = 0;
  let withText = 0;
  let withoutText = 0;
  const failed: number[] = [];
  let next: number | undefined;
  let cap: string | undefined;
  for (const page of pages) {
    const block = pageBlock(page);
    const added = (blocks.length > 0 ? 2 : 0) + block.text.length;
    if (length + added > o.limits.maxChars) {
      if (blocks.length === 0) {
        // One page longer than the whole cap: it is cut, and the reader goes on from the next page.
        blocks.push(block.text.slice(0, o.limits.maxChars));
        length = blocks[0]!.length;
        if (block.hasText) withText++;
        next = page.n + 1;
      } else {
        next = page.n;
      }
      cap = `the ${num(o.limits.maxChars)}-character cap (maxPdfChars)`;
      break;
    }
    blocks.push(block.text);
    length += added;
    if (page.error !== undefined) failed.push(page.n);
    else if (block.hasText) withText++;
    else withoutText++;
  }
  if (next === undefined && done.stop) {
    next = done.stop.next;
    cap = done.stop.kind === 'pages'
      ? `the ${num(o.limits.maxPages)}-page cap (maxPdfPages)`
      : `the ${num(o.limits.maxChars)}-character cap (maxPdfChars)`;
  }
  const readCount = blocks.length;
  const first = o.limits.range.first;
  const lastRead = first + readCount - 1;

  if (withText === 0) {
    if (failed.length === readCount) {
      throw new FetchProtectionError(`pdf.js could not read any page of the PDF (${num(total)} pages)`, o.url, 'pdf-broken');
    }
    const scope = first === 1 && lastRead === total ? 'none of them holds' : `pages ${span(first, lastRead)} hold no`;
    throw new FetchProtectionError(
      `the PDF has ${num(total)} page${total === 1 ? '' : 's'} and ${scope} text: it is a scan or pictures, and page2ai ` +
        'reads the text layer only (no OCR)',
      o.url,
      'pdf-no-text',
    );
  }

  const truncated = next !== undefined && next <= requestedLast && cap !== undefined
    ? { next: span(next, requestedLast), reason: `${cap}; pages ${span(next, requestedLast)} not read` }
    : undefined;
  if (truncated) {
    const more = next! === requestedLast;
    blocks.push(
      `[${more ? 'page' : 'pages'} ${truncated.next} of ${num(total)} not read: ${cap}; pass pdfPages ` +
        `"${truncated.next}" to read ${more ? 'it' : 'them'}]`,
    );
  }
  const body = blocks.join('\n\n') + '\n';
  const title = pickTitle(done.title, o.fallbackTitle);
  const readerText = `${PDF_READER} ${reader.version} (pdf.js ${done.pdfjs || 'unknown'})`;
  const summary: PdfSummary = {
    pages: total,
    pagesRead: span(first, lastRead),
    pagesWithoutText: withoutText,
    failedPages: failed,
    reader: readerText,
    ...(truncated ? { truncated } : {}),
  };
  const extractedAt = new Date().toISOString();
  const frontmatter = [
    '---',
    `title: ${yq(title)}`,
    `source: ${yq(o.url)}`,
    `captured_at: ${yq(extractedAt)}`,
    `extractor: ${yq('page2ai-core')}`,
    `extractor_version: ${yq(CORE_VERSION)}`,
    `extractor_source: ${yq('pdf')}`,
    `pdf_reader: ${yq(readerText)}`,
    `pdf_pages: ${total}`,
    `pdf_pages_read: ${yq(summary.pagesRead)}`,
    ...(withoutText > 0 ? [`pdf_pages_without_text: ${withoutText}`] : []),
    ...(failed.length > 0 ? [`pdf_pages_failed: ${yq(failed.join(', '))}`] : []),
    ...(truncated ? ['truncated: true', `truncated_reason: ${yq(truncated.reason)}`] : []),
    '---',
    '',
  ].join('\n');
  const markdown = (o.includeFrontmatter ?? true) ? frontmatter + body : body;
  return {
    markdown,
    title,
    baseUrl: o.url,
    charCount: markdown.length,
    extractedAt,
    source: 'pdf',
    pdf: summary,
  };
};
