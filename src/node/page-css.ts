// The page's own <style> rules, read for one question only: does this element display as a block in the page's normal
// flow (P2A-112)? No CSSOM and no layout engine here; this is a reading of the simplest rules a page states itself.
//
// Some sites draw a line break with CSS instead of a <br>: a news site writes every paragraph boundary, and the break
// after each bold subheading, as an EMPTY `<span class="... br"></span>` whose class its own <style> sets to
// `display:block`. A browser breaks the line there; the HTML alone shows an empty inline span, and the words on both
// sides glued («…the text.A subheadingThe next paragraph…»). The class name is no evidence: on another page of the corpus `br`
// is a country code (a Brazil flag in a country menu), so the rule reads what the page's CSS says the class does.
//
// What is read, and what is not:
// - every <style> element of the document outside <template> and <noscript>, in document order, unless its `media`
//   is something other than `all` or `screen` (a query such as `screen and (min-width: 768px)` is left out);
// - top-level style rules only: a rule inside an at-rule (@media, @supports, @layer, @container) depends on the
//   viewport or on support, and is left out; so is a rule that nests other rules;
// - selectors that are exactly one class (`.br`, also inside a selector list `.a, .br`); a compound or descendant
//   selector (`span.br`, `.post .br`) is not matched;
// - the properties display, position and float; for each property the last rule in source order among the element's
//   classes wins (one class selector each, so the specificity is equal and source order decides), and the element's
//   own style attribute wins over all of them;
// - at most PAGE_CSS_MAX_CHARS characters of style text per document.
// The census behind it (T395, 1,344 saved pages): 419 pages carry simple class rules in a <style>; an empty inline
// element that such a rule displays as a block sat between two words on 2 pages (9 places), and in 447 other places
// on 48 pages next to white space or a block, where the renderer adds nothing.

export interface CssDeclared {
  display?: string;
  position?: string;
  float?: string;
}

type Prop = keyof CssDeclared;
const PROPS: readonly Prop[] = ['display', 'position', 'float'];
// Per class, per property: [source order, value] of the last declaration.
type ClassTable = Map<string, Partial<Record<Prop, [number, string]>>>;

export const PAGE_CSS_MAX_CHARS = 2_000_000;
const SINGLE_CLASS = /^\.(-?[_a-zA-Z][-_a-zA-Z0-9]*)$/;
const tables = new WeakMap<Document, ClassTable>();

// The declarations of one block: `display:block;margin:0` -> { display: 'block' }. A later declaration of the same
// property wins, as in CSS; `!important` is dropped from the value.
export const declarationsOf = (body: string): CssDeclared => {
  const out: CssDeclared = {};
  for (const decl of body.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (prop !== 'display' && prop !== 'position' && prop !== 'float') continue;
    const value = decl.slice(colon + 1).replace(/!\s*important/i, '').trim().toLowerCase();
    if (value) out[prop] = value;
  }
  return out;
};

const readStyles = (doc: Document): ClassTable => {
  const table: ClassTable = new Map();
  let order = 0;
  let budget = PAGE_CSS_MAX_CHARS;
  for (const style of doc.querySelectorAll('style')) {
    if (budget <= 0) break;
    // A <template> is not rendered and a <noscript> is not parsed as markup when scripts run, as they do in Chrome.
    if (style.closest('template, noscript')) continue;
    const media = (style.getAttribute('media') || '').trim().toLowerCase();
    if (media && !/^(?:all|screen)(?:\s*,\s*(?:all|screen))*$/.test(media)) continue;
    let css = style.textContent || '';
    if (css.length > budget) css = css.slice(0, budget);
    budget -= css.length;
    css = css.replace(/\/\*[\s\S]*?\*\//g, '');
    // One pass over the braces: a block opened at depth 0 is a top-level rule or an at-rule. Only a top-level style
    // rule without nested blocks is read; everything inside an at-rule sits at depth 1 or deeper and is skipped.
    const open: { prelude: string; body: number; nested: boolean }[] = [];
    let start = 0;
    for (let i = 0; i < css.length; i++) {
      const ch = css.charCodeAt(i);
      if (ch === 34 /* " */ || ch === 39 /* ' */) {
        // A quoted string (`content:"}"`) can hold a brace: skip to its closing quote, so a brace in it neither opens
        // nor closes a block (a `}` there would lift a rule out of an @media block).
        let j = i + 1;
        while (j < css.length && css.charCodeAt(j) !== ch) j += css.charCodeAt(j) === 92 /* \ */ ? 2 : 1;
        i = j;
      } else if (ch === 123 /* { */) {
        if (open.length) open[open.length - 1].nested = true;
        open.push({ prelude: css.slice(start, i).trim(), body: i + 1, nested: false });
        start = i + 1;
      } else if (ch === 125 /* } */) {
        const block = open.pop();
        if (block && !open.length && !block.nested && !block.prelude.startsWith('@')) {
          const decls = declarationsOf(css.slice(block.body, i));
          if (decls.display || decls.position || decls.float) {
            const at = order++;
            for (const sel of block.prelude.split(',')) {
              const m = SINGLE_CLASS.exec(sel.trim());
              if (!m) continue;
              const entry = table.get(m[1]) || {};
              for (const p of PROPS) {
                const v = decls[p];
                if (v) entry[p] = [at, v];
              }
              table.set(m[1], entry);
            }
          }
        }
        start = i + 1;
      } else if (ch === 59 /* ; */ && !open.length) {
        start = i + 1; // the end of a statement at-rule: @import, @charset, @namespace
      }
    }
  }
  return table;
};

// What the page's own CSS and the element's style attribute declare for it (see the header for what is read).
export const declaredStyle = (el: Element): CssDeclared => {
  const out: CssDeclared = {};
  const classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  const doc = el.ownerDocument;
  if (classes.length && doc) {
    let table = tables.get(doc);
    if (!table) {
      table = readStyles(doc);
      tables.set(doc, table);
    }
    for (const p of PROPS) {
      let best: [number, string] | undefined;
      for (const c of classes) {
        const v = table.get(c)?.[p];
        if (v && (!best || v[0] > best[0])) best = v;
      }
      if (best) out[p] = best[1];
    }
  }
  const own = declarationsOf(el.getAttribute('style') || '');
  for (const p of PROPS) if (own[p]) out[p] = own[p];
  return out;
};

// Outer display types that start a line: `display:block`, `flex`, `grid`, `table`, `list-item`, `flow-root`, the
// two-keyword forms that begin with `block`, and the old prefixed flex and grid values. `inline-block`, `inline-flex`,
// `contents` and `none` do not.
const BLOCK_DISPLAY = /^(?:block|flex|grid|table|list-item|flow-root|-webkit-box|-webkit-flex|-ms-flexbox|-ms-grid)$/;

// Does the element take a line of its own in the page's normal flow? Absolutely positioned, fixed and floated boxes
// leave the flow and break no line.
export const displaysAsBlock = (el: Element): boolean => {
  const { display, position, float } = declaredStyle(el);
  if (!display || !BLOCK_DISPLAY.test(display.split(/\s+/)[0])) return false;
  if (position === 'absolute' || position === 'fixed') return false;
  return !float || float === 'none';
};
