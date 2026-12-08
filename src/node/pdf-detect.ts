// P2A-098 (core 0.5.0): which answers to a page request are PDFs, when the caller asked for PDFs (`pdf: true`).
//
// A PDF is named by its type (`application/pdf`, `application/x-pdf`, parameters allowed) or found by its first bytes
// when the type says nothing (`application/octet-stream`, `binary/octet-stream`, the `download` types some servers use
// to force a save, or no Content-Type at all). Either way the bytes decide: a body whose first 1,024 bytes hold no
// `%PDF-` is not read as a PDF, whatever its label. pdf.js and Acrobat both accept junk before the header (an HTTP
// header glued in front, a BOM), so the header may start anywhere in that window. A `.pdf` address that serves HTML
// is HTML: the address is never the test. This module imports nothing (a vitest setup file may load it, E-1205).

/** A Content-Type that names a PDF. */
export const PDF_CONTENT_TYPE = /^\s*application\/(?:x-)?pdf\s*(?:;|$)/i;

/** A Content-Type that says nothing about the body (or none at all): its first bytes decide. */
export const PDF_SNIFF_CONTENT_TYPE =
  /^\s*$|^\s*(?:application\/octet-stream|binary\/octet-stream|application\/(?:x-)?(?:force-)?download)\s*(?:;|$)/i;

/** The window in which the `%PDF-` header must start and end. */
export const PDF_SNIFF_BYTES = 1024;

/** The most PDF bytes read by default (HTML keeps its own 10 MB cap). */
export const DEFAULT_MAX_PDF_BYTES = 32 * 1024 * 1024;

const HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** The offset of `%PDF-` inside the first PDF_SNIFF_BYTES bytes, or -1. */
export const pdfHeaderOffset = (bytes: Uint8Array): number => {
  const end = Math.min(bytes.length, PDF_SNIFF_BYTES) - HEADER.length;
  for (let i = 0; i <= end; i++) {
    let j = 0;
    while (j < HEADER.length && bytes[i + j] === HEADER[j]) j++;
    if (j === HEADER.length) return i;
  }
  return -1;
};
