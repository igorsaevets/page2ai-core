// One writer for every value of the YAML frontmatter core prints (P2A-126, core 0.4.36).
//
// Until 0.4.35 each frontmatter writer escaped only the double quote, so a title holding a backslash (a Windows path,
// a regex, LaTeX) made a double-quoted scalar no YAML parser accepts (`"C:\Users\Igor"`: `\U` starts an 8-digit
// escape), and an agent that parses the frontmatter lost every field of that page. A source URL can carry a raw
// backslash too: the URL parser keeps it in the query.
//
// The value is written as a double-quoted scalar that uses only the escapes JSON, YAML 1.1 and YAML 1.2 share:
// a backslash and the quote are escaped, line feed, carriage return and tab are written as their short escapes, and
// every other character a YAML parser refuses raw or reads as something else is written as a 4-digit unicode escape:
// the C0 controls, DEL and the C1 controls (YAML's printable set excludes them; NEL, U+0085, is a line break in YAML
// 1.1), U+2028 and U+2029 (line breaks in YAML 1.1, folded to a space inside a scalar), the byte-order mark and the
// noncharacters U+FFFE and U+FFFF. A lone surrogate is not a character: it is written as U+FFFD. Everything else,
// emoji included, stays as it is. Measured with PyYAML 6.0, js-yaml 4 and yaml 2 in both of its YAML versions.
// No code point is written as a source escape in this file: the editing tools turned such escapes into the raw
// characters before (ledger E-810), so the ranges below are numbers.

const needsUnicodeEscape = (c: number): boolean =>
  c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || c === 0xfeff || c === 0xfffe || c === 0xffff;

const unicodeEscape = (c: number): string => '\\u' + c.toString(16).padStart(4, '0');

export const yamlString = (value: unknown): string => {
  let out = '"';
  for (const ch of String(value)) {
    const c = ch.codePointAt(0) as number;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c >= 0xd800 && c <= 0xdfff) out += unicodeEscape(0xfffd);
    else if (needsUnicodeEscape(c)) out += unicodeEscape(c);
    else out += ch;
  }
  return out + '"';
};
