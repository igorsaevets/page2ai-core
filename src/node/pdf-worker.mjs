// @ts-check
// P2A-098 (core 0.5.0): the thread that reads a PDF. pdf.ts starts one per PDF and ends it when the answer comes, the
// deadline passes or memory runs over; why the reader lives here and not on the caller's thread is written there.
//
// workerData: { readerUrl, bytes, first, last, maxPages, maxRawChars }. The reader (unpdf, pdf.js inside) gets the
// PDF's bytes and nothing else: no URL, no font, CMap or wasm folder, no system fonts. Pages are read one at a time
// and each page's resources are released before the next (unpdf's own extractText keeps every page alive).
// One message back: { type: 'done', total, pages, stop, title, pdfjs } or { type: 'error', kind, message, total? }.
// Nothing here writes to stdout or stderr on purpose; pdf.ts does not pass this thread's output on in any case.
import { parentPort, workerData } from 'node:worker_threads';

/** @param {unknown} m */
const post = (m) => parentPort?.postMessage(m);

/** @param {unknown} e */
const messageOf = (e) => String(e && typeof e === 'object' && 'message' in e ? e.message : e).slice(0, 300);

/** @param {unknown} e */
const kindOf = (e) => {
  const name = e && typeof e === 'object' && 'name' in e ? String(e.name) : '';
  if (name === 'PasswordException') return 'password';
  if (name === 'InvalidPDFException' || name === 'FormatError' || name === 'MissingPDFException') return 'invalid';
  return 'other';
};

const main = async () => {
  const { readerUrl, bytes, first, last, maxPages, maxRawChars } = workerData;
  const unpdf = await import(readerUrl);
  const pdfjs = await unpdf.getResolvedPDFJS();
  let doc;
  try {
    doc = await unpdf.getDocumentProxy(bytes, {
      // Every value unpdf would otherwise take from the host is set here (its defaults point cMapUrl,
      // standardFontDataUrl and wasmUrl at an installed pdfjs-dist, and turn system fonts on).
      useSystemFonts: false,
      useWasm: false,
      disableFontFace: true,
      verbosity: 0,
      cMapUrl: undefined,
      standardFontDataUrl: undefined,
      wasmUrl: undefined,
    });
  } catch (e) {
    post({ type: 'error', kind: kindOf(e), message: messageOf(e) });
    return;
  }
  const total = doc.numPages;
  const to = Math.min(last ?? total, total);
  if (first > total) {
    post({ type: 'error', kind: 'range', message: '', total });
    await doc.destroy().catch(() => undefined);
    return;
  }
  /** @type {(string | null)[] | null} */
  let labels = null;
  try { labels = await doc.getPageLabels(); } catch { /* no labels: the numbers stand alone */ }
  let title = '';
  try {
    const meta = await doc.getMetadata();
    const t = meta && meta.info && /** @type {Record<string, unknown>} */ (meta.info).Title;
    if (typeof t === 'string') title = t;
  } catch { /* no title: the caller names the file */ }

  /** @type {{ n: number; label?: string; text: string; error?: string }[]} */
  const pages = [];
  /** @type {{ kind: 'pages' | 'chars'; next: number } | null} */
  let stop = null;
  let raw = 0;
  for (let n = first; n <= to; n++) {
    if (pages.length >= maxPages) { stop = { kind: 'pages', next: n }; break; }
    if (raw > maxRawChars) { stop = { kind: 'chars', next: n }; break; }
    const label = labels && typeof labels[n - 1] === 'string' ? /** @type {string} */ (labels[n - 1]) : undefined;
    let page;
    try {
      page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if ('str' in item && item.str != null) text += item.str + (item.hasEOL ? '\n' : '');
      }
      pages.push({ n, label, text });
      raw += text.length;
    } catch (e) {
      pages.push({ n, label, text: '', error: messageOf(e) });
    } finally {
      try { page?.cleanup(); } catch { /* the page goes with the thread anyway */ }
    }
  }
  post({ type: 'done', total, pages, stop, title, pdfjs: String(pdfjs.version ?? '') });
  await doc.destroy().catch(() => undefined);
};

main().catch((e) => post({ type: 'error', kind: 'other', message: messageOf(e) }));
