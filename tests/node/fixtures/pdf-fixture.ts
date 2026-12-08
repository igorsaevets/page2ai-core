// Synthetic PDFs for the P2A-098 tests (core 0.5.0): hand-built objects and a cross-reference table, Helvetica (a
// standard font: nothing embedded), WinAnsi text. Byte offsets count from the `%PDF-` header, which is where pdf.js and
// Acrobat count from when junk precedes it. No real document's content is in the repo.

export interface PdfFixture {
  /** One entry per page: its text lines, or null for a page that draws a rectangle and holds no text. */
  pages: (string[] | null)[];
  /** The document information dictionary's /Title. */
  title?: string;
  /** /PageLabels: the first `romanFirst` pages are numbered i, ii, ...; the rest 1, 2, ... */
  romanFirst?: number;
  /** Bytes of junk before the `%PDF-` header. */
  junkBefore?: number;
}

const escapeString = (s: string): string => s.replace(/[\\()]/g, (c) => '\\' + c);

const latin1 = (s: string): number => Buffer.byteLength(s, 'latin1');

export const makePdf = (f: PdfFixture): Buffer => {
  const n = f.pages.length;
  const pageObj = (i: number): number => 4 + i * 2;
  const infoObj = 4 + n * 2;
  const objs: string[] = [];
  const labels = f.romanFirst ? ` /PageLabels << /Nums [0 << /S /r >> ${f.romanFirst} << /S /D >>] >>` : '';
  objs.push(`<< /Type /Catalog /Pages 2 0 R${labels} >>`);
  objs.push(`<< /Type /Pages /Kids [${f.pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  f.pages.forEach((lines, i) => {
    const content = lines && lines.length > 0
      ? ['BT', '/F1 12 Tf', '14 TL', '72 720 Td', ...lines.flatMap((l, j) => [...(j > 0 ? ['T*'] : []), `(${escapeString(l)}) Tj`]), 'ET'].join('\n')
      : '0.5 g 72 72 200 200 re f';
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`,
    );
    objs.push(`<< /Length ${latin1(content)} >>\nstream\n${content}\nendstream`);
  });
  objs.push(`<< /Producer (page2ai-core tests)${f.title === undefined ? '' : ` /Title (${escapeString(f.title)})`} >>`);
  // A binary comment line after the header, as real PDFs carry (four bytes above 127).
  let out = '%PDF-1.7\n%' + String.fromCharCode(0xe2, 0xe3, 0xcf, 0xd3) + '\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(latin1(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = latin1(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const pdf = Buffer.from(out, 'latin1');
  return f.junkBefore ? Buffer.concat([Buffer.alloc(f.junkBefore, 0x41), pdf]) : pdf;
};

/** `count` pages whose text is `Page <n> text` plus `extra` more lines. */
export const numberedPages = (count: number, extra: string[] = []): string[][] =>
  Array.from({ length: count }, (_, i) => [`Page ${i + 1} text`, ...extra]);
