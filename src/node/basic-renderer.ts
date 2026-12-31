// Basic Markdown renderer for the Node build. Covers the essentials:
// headings, paragraphs, lists, links, images, code blocks, tables, blockquotes,
// inline formatting, YAML frontmatter, plus STATIC tab discovery emitting
// '## Tab: {label}' sections (Spark P20 fix — prevents Python+TypeScript panel
// concatenation on docs.anthropic.com, platform.openai.com, Mintlify, etc.).
// NOT a port of the full extension renderer.
//
// A later release may replace this with the full lib/core/html-to-md.ts
// pipeline via PageAdapter, once the browser renderer accepts an adapter.

import type { PageAdapter } from '../shared/page-adapter.js';
import { CORE_VERSION } from '../shared/constants.js';
import { absUrl, chooseCodeFence, cleanInline, escapeMd, isSafeHref, longestRun } from '../shared/utils.js';
import { endsWithLetteredColon, InlineText, lineBreakRunsToSpace } from './linear-text.js';
import { displaysAsBlock } from './page-css.js';
import { yamlString as yq } from './yaml-scalar.js';

// HEAD/TITLE: the root can be documentElement (see usableBody). The form widgets and embeds hold
// option lists and "your browser does not support" fallbacks, never page text; they used to stay
// out only because the walk dropped all bare text (P2A-001), and must not arrive with the fix.
// The depth cap (depth-cap.ts) drops the content of these past its limit too, so it never shows what they hide.
export const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'HEAD', 'TITLE',
  'SELECT', 'DATALIST', 'TEXTAREA', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO',
]);
const INLINE_TAGS = new Set(['A', 'B', 'STRONG', 'I', 'EM', 'CODE', 'SPAN', 'SMALL', 'MARK', 'U', 'S', 'DEL', 'INS', 'SUB', 'SUP', 'ABBR', 'CITE', 'Q', 'DFN', 'KBD', 'SAMP', 'VAR', 'TIME']);
// Phrasing-level tags. Sitting directly in a container (`<div><span>Plan</span> starter</div>`)
// they join the text around them into one paragraph instead of being walked as containers.
const PHRASING_TAGS = new Set([
  ...INLINE_TAGS, 'IMG', 'BR', 'WBR', 'BUTTON', 'LABEL', 'OUTPUT', 'DATA', 'BDI', 'BDO', 'FONT',
  'BIG', 'TT', 'STRIKE', 'ACRONYM', 'NOBR', 'RUBY', 'RT', 'RP', 'METER', 'PROGRESS', 'INPUT',
]);
// A run made of nothing but these renders one element per line, as it did before runs existed.
const RUN_ATOMS = new Set(['A', 'IMG', 'BR']);
// Block-level tags met in INLINE position (a card <div> inside a link, a styling <div> folded into
// an <li>): the browser starts a new line for them, so their text is spaced from its neighbours.
const INLINE_BLOCK_GAP = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY',
  'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);
const KNOWN_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'console', 'shellsession', 'powershell', 'ps1', 'bat', 'cmd', 'python', 'py', 'javascript', 'js', 'typescript', 'ts', 'tsx', 'jsx', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'html', 'xml', 'css', 'scss', 'less', 'sass', 'sql', 'graphql', 'go', 'rust', 'java', 'kotlin', 'swift', 'c', 'cpp', 'csharp', 'php', 'ruby', 'r', 'lua', 'perl', 'dart', 'scala', 'elixir', 'haskell', 'markdown', 'md', 'mdx', 'mermaid', 'dockerfile', 'docker', 'nginx', 'diff', 'http', 'proto', 'tex', 'latex', 'vue', 'svelte', 'astro', 'plaintext', 'text', 'txt']);

// Appends one item at a time. `target.push(...items)` (and `Math.max(...xs)`) passes every element as a separate call
// argument, and V8 throws «RangeError: Maximum call stack size exceeded» once there are about 120,000 of them, fewer deep
// in the walk: a page that renders to that many lines, a table with that many rows or a <dl> group with that many
// children failed whole (P2A-031, a 90,000-row page). tests/node/long-page.test.ts keeps every call-argument spread out
// of src/.
const pushAll = <T>(target: T[], items: readonly T[]): void => {
  for (const item of items) target.push(item);
};

// The page's own <title>. querySelector('title') also finds an inline icon's <svg><title>, which became
// a fake `# IconName` heading on any page or fragment whose <head> has no title (grok, T109).
export const documentTitle = (doc: Document): string =>
  [...doc.querySelectorAll('title')].find((t) => !t.closest('svg'))?.textContent || '';

interface RenderOpts {
  // The base relative URLs resolve against: the page's <base href> when it names one, else the page's address.
  baseUrl: string;
  // The page's own address (default: baseUrl): the frontmatter's `source`, and what a link must name to stay on this
  // page. A <base href> never replaces it (0.5.4, P2A-105).
  pageUrl?: string;
  includeFrontmatter: boolean;
  includeImages: boolean;
  // Convert content under the `hidden` attribute too (isHiddenEl): the old behaviour, off by default.
  includeHidden?: boolean;
  // Leave out popup layers (isPopupLayer, P2A-113): set by renderOnce when the page has text of its own outside them.
  popupLayers?: boolean;
  // Rendering the text of a link: its text nodes escape `[`, `]` and `\`.
  inLink?: boolean;
  // Table cells: two adjacent elements get no space of ours (renderInlineNodes), as cells never had one. The space
  // split Sphinx's `asyncio.` + `FIRST_COMPLETED` into two words on the python-docs corpus page (T115 A/B).
  tight?: boolean;
  // Table cells and captions: an image that is not shown is written as its alt text (renderInlineNodes, IMG).
  imageAlt?: boolean;
  // Rendering a <button> that is kept (isControlButton): its aria-hidden elements are left out (an icon-font glyph).
  inButton?: boolean;
  // Rendering a navigation landmark that is kept (`<nav>`, role=navigation): its headings ("On this page", a menu's
  // visually hidden "Main navigation") do not count as the page's first heading for the title dedupe (P2A-086), and a
  // nav inside it is not tested again as a table of contents (one test per outermost nav keeps the cost linear).
  inNav?: boolean;
  // The root is <body> and its site chrome is left out (P2A-089, planPageChrome): set until the walk enters sectioning
  // content, where a landmark belongs to that content.
  pageChrome?: PageChrome;
}

// Result of static tab discovery. When `panels` is populated we treat the
// container as a tab group and emit each panel as a labelled section instead
// of walking normally.
interface TabGroup {
  container: Element;
  // `content` is false for a tab whose panel another tab of the same list also names: the panel is written once, under
  // the selected one of them, else the first (P2A-042).
  panels: Array<{ label: string; el: Element; content: boolean }>;
}

// #9: the synthetic title heading duplicates the page's own <h1> on most well-formed
// pages (h1 == title). While `pendingTitle` is set, the first heading the walk meets is
// skipped if it normalizes to the same string, and so is the first <h1> that does, wherever it
// stands (P2A-086): a heading above the page's <h1> (a docs table of contents' "On this page", a
// news kicker, a blog's site-name <h1>) had closed the window, and the title came out twice on 52
// of 1,065 saved pages and 4 of 236 live ones. An identical h2-h6 later in the page is content and
// still renders, and headings inside a kept navigation landmark are neither skipped nor counted.
interface TitleDedupe {
  pendingTitle: string;
  // A heading outside navigation has been written: from then on only an <h1> can be the title's twin.
  headingSeen: boolean;
}

// The caches are emptied when a render starts and again when it ends, so this module keeps no reference to a document
// it has converted (P2A-039: 0.4.9's id index held the last document until the next render, 45.7 MB after a 1.3 MB page).
export const renderBasicMarkdown = (doc: Document, adapter: PageAdapter, opts: RenderOpts): string => {
  try {
    return renderOnce(doc, adapter, opts);
  } finally {
    resetButtonCaches();
  }
};
const renderOnce = (
  doc: Document,
  adapter: PageAdapter,
  opts: RenderOpts,
): string => {
  resetButtonCaches();
  const parts: string[] = [];

  if (!opts.includeHidden && leavePopupLayersOut(doc)) opts = { ...opts, popupLayers: true };
  const root = pickContentRoot(doc, opts);
  if (root && (root.tagName === 'BODY' || root.tagName === 'HTML')) {
    const pageChrome = planPageChrome(root, opts);
    if (pageChrome) opts = { ...opts, pageChrome };
  }
  const rawTitle = cleanInline(documentTitle(doc));
  // The site suffix is dropped, not relocated: an earlier draft emitted it as a `site_name:`
  // frontmatter field, which put the exact chrome string the cleanup had just removed back
  // into the output one line lower. Provenance already lives in `source:`.
  const { title } = splitSiteSuffix(doc, root, rawTitle);

  if (opts.includeFrontmatter) {
    pushAll(parts, buildFrontmatter(doc, opts.pageUrl ?? opts.baseUrl, opts.baseUrl, title));
  }

  if (title) parts.push(`# ${title}`, '');
  if (root && root.children) {
    const tabGroups = discoverTabGroups(root, opts);
    void adapter;
    const pendingTitle = title ? squeezeText(title) : '';
    const render = (unwritten: Set<Element>): string[] => {
      const capturedPanelEls = new WeakSet<Element>();
      tabGroups.forEach((g) => g.panels.forEach((p) => {
        if (!unwritten.has(p.el)) capturedPanelEls.add(p.el);
      }));
      const out: string[] = [];
      const dedupe: TitleDedupe = { pendingTitle, headingSeen: false };
      inPlacePanels = unwritten;
      walkWithTabs(root, out, opts, tabGroups, capturedPanelEls, dedupe);
      return out;
    };
    let lines = render(new Set());
    // A captured panel is written by its group, not where it stands. A group the walk never reaches (its tab list
    // hidden, or in a hidden block) wrote nothing, and its panels were lost with it (P2A-047): the page is walked again
    // with those panels written where they stand, without the hidden tab labels. A group that sits inside one of them is
    // reached only on that second walk, and each of its panels is written once (inPlacePanels, P2A-050).
    const unwritten = new Set<Element>();
    tabGroups.forEach((g) => g.panels.forEach((p) => {
      if (!printedPanels.has(p.el)) unwritten.add(p.el);
    }));
    if (unwritten.size) {
      resetButtonCaches();
      lines = render(unwritten);
    }
    // An empty walk is said out loud: a bare "" or a lone title reads as "the page is empty"
    // when the cause is client-side rendering or markup the walk did not understand (P2A-003).
    if (lines.some((l) => l.trim())) pushAll(parts, lines);
    else parts.push('', '<!-- AI: page has no extractable body content -->', '');
  } else {
    parts.push('', '<!-- AI: page has no extractable body content -->', '');
  }

  return normalizeBlank(parts.join('\n')).trim() + '\n';
};

// Split "Page Title - Site Name" into the page title and the site brand. The suffix is
// stripped only on evidence, never on pattern alone: it must equal og:site_name, or the same
// string must occur in the page OUTSIDE the content root (a brand that repeats in the header
// or sidebar is chrome; a dash inside a real title has no such twin). Measured on the v0.2
// corpus: mdBook, Sphinx and GitBook all suffix <title> with a site name that also sits in
// their chrome, and that suffix was the single biggest source of boilerplate in our output.
const TITLE_SEPARATORS = [' - ', ' | ', ' — ', ' – ', ' · ', ' :: '];

// Unicode-aware: accented and non-Latin letters survive, so "Café - Süd" compares against
// chrome text without collapsing distinct words into accidental equality. (A reviewer caught
// the ASCII-only first draft destroying umlauts and CJK before this shipped.)
const squeezeText = (s: string): string =>
  s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();

// Does `needle` occur in the document text OUTSIDE the chosen content root? An element whose whole text is `wholeSq`
// (the squeezed title being split) does not count: a book-like site lists every page's WHOLE title in its page tree or
// breadcrumb, and that copy is the page's own name, not evidence that the title's dash half is a site name (P2A-111).
// Only a whole element is a copy: text that runs across elements (a breadcrumb's last item, then the site name in the
// next element) is not one - cutting such a run out took bibliothek2null.de's only standalone brand (T393 A/B).
const chromeContainsText = (doc: Document, root: Element | null, needle: string, wholeSq = ''): boolean => {
  const target = squeezeText(needle);
  if (!target) return false;
  const skipCopies = !!wholeSq && wholeSq !== target;
  // A copy is at most a few times longer than the title (punctuation the squeeze drops): longer text is never squeezed.
  const maxLen = wholeSq.length * 4 + 40;
  const walk = (node: Node): string => {
    if (node === (root as unknown as Node)) return '';
    if (node.nodeType === 3 /* TEXT_NODE */) return ' ' + (node.textContent || '');
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return '';
    const tag = (node as Element).tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return '';
    let text = '';
    for (const c of node.childNodes) text += walk(c);
    if (!skipCopies || text.length > maxLen || squeezeText(text) !== wholeSq) return text;
    // The page's <title> is not taken for a copy. Where linkedom leaves <head> under the walked <body>, its text was the
    // only evidence for the brand strip on alibabacloud.com, bibliothek2null.de and rutgers.edu (T393 A/B): dropping it
    // kept their brands, so this rule leaves that (circular) evidence as it was (BACKLOG BL-83).
    return tag === 'TITLE' || (node as Element).querySelector('title') ? text : '';
  };
  const top = (doc.body as unknown as Node) || (doc.documentElement as unknown as Node);
  if (!top) return false;
  return squeezeText(walk(top)).includes(target);
};

// An h1 the reader sees, so the page states its name with it. A screen-reader copy of <title>, brand included
// (umweltbundesamt.de's `<h1 class="visuallyhidden">`, T393 A/B), is not that statement.
const isShownH1 = (h: Element): boolean => {
  for (let e: Element | null = h; e; e = e.parentElement) {
    if (e.hasAttribute('hidden') || isAriaHidden(e)) return false;
    if (VISUALLY_HIDDEN_CLASS_RE.test(e.getAttribute('class') || '')) return false;
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(e.getAttribute('style') || '')) return false;
  }
  return true;
};

const splitOnce = (
  doc: Document,
  root: Element | null,
  ogSiteSq: string,
  t: string,
  ownH1s: ReadonlySet<string>,
): { title: string; siteName: string } => {
  // A title the page prints whole as an h1 is the page's name as the page states it, brand or dash half included:
  // cutting it printed the cut title above that h1 (P2A-111).
  const tSq = squeezeText(t);
  if (ownH1s.has(tSq)) return { title: t, siteName: '' };
  let cut = -1;
  let sepLen = 0;
  for (const sep of TITLE_SEPARATORS) {
    const i = t.lastIndexOf(sep);
    if (i > cut) {
      cut = i;
      sepLen = sep.length;
    }
  }
  // cut is the separator's index, i.e. the prefix length. 4 keeps "FAQ - Site" intact (a
  // 3-letter page name plus brand reads fine) while letting "Intro - Site" strip; the
  // evidence gate below, not this floor, is what prevents false strips.
  if (cut < 4) return { title: t, siteName: '' };
  const prefix = t.slice(0, cut).trim();
  const suffix = t.slice(cut + sepLen).trim();
  if (!prefix || suffix.length < 3 || suffix.length > 80) return { title: t, siteName: '' };
  const isSite =
    (ogSiteSq && squeezeText(suffix) === ogSiteSq) || chromeContainsText(doc, root, suffix, tSq);
  return isSite ? { title: prefix, siteName: suffix } : { title: t, siteName: '' };
};

const splitSiteSuffix = (
  doc: Document,
  root: Element | null,
  rawTitle: string,
): { title: string; siteName: string } => {
  const t = cleanInline(rawTitle);
  if (!t) return { title: t, siteName: '' };
  const ogSiteSq = squeezeText(
    cleanInline(doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || ''),
  );
  const ownH1s = new Set<string>();
  for (const h of Array.from(doc.querySelectorAll('h1')).slice(0, 20)) {
    const s = isShownH1(h) ? squeezeText(cleanInline(h.textContent || '')) : '';
    if (s) ownH1s.add(s);
  }
  // Up to two evidence-gated strips: "Gemini thinking | Gemini API | Google AI for Developers"
  // carries TWO chrome segments, and one pass leaves the middle one behind (reviewer-raised).
  // Each strip requires its own evidence, so a legitimate "A - B - C" title loses nothing.
  const first = splitOnce(doc, root, ogSiteSq, t, ownH1s);
  if (!first.siteName) return first;
  const second = splitOnce(doc, root, ogSiteSq, first.title, ownH1s);
  return second.siteName
    ? { title: second.title, siteName: `${second.siteName} ${first.siteName}`.trim() }
    : first;
};

// `source` is the page's own address; the canonical link resolves against the base, as a browser resolves it.
const buildFrontmatter = (
  doc: Document,
  pageUrl: string,
  baseUrl: string,
  titleOverride?: string,
): string[] => {
  const title = titleOverride ?? cleanInline(documentTitle(doc));
  const description = cleanInline(
    doc.querySelector('meta[name="description"]')?.getAttribute('content') || '',
  );
  const lang = doc.documentElement?.getAttribute('lang') || 'unknown';
  const canonical = absUrl(
    doc.querySelector('link[rel="canonical"]')?.getAttribute('href') || '',
    baseUrl,
  );
  const ogTitle = cleanInline(
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || '',
  );
  const ogDescription = cleanInline(
    doc.querySelector('meta[property="og:description"]')?.getAttribute('content') || '',
  );
  const author = cleanInline(
    doc.querySelector('meta[name="author"]')?.getAttribute('content') ||
      doc.querySelector('meta[property="article:author"]')?.getAttribute('content') ||
      '',
  );
  const publishedTime = cleanInline(
    doc.querySelector('meta[property="article:published_time"]')?.getAttribute('content') || '',
  );

  const fm: string[] = ['---'];
  fm.push(`title: ${yq(title)}`);
  fm.push(`source: ${yq(pageUrl)}`);
  fm.push(`captured_at: ${yq(new Date().toISOString())}`);
  fm.push(`language: ${yq(lang)}`);
  if (description) fm.push(`description: ${yq(description)}`);
  if (canonical) fm.push(`canonical: ${yq(canonical)}`);
  if (ogTitle && ogTitle !== title) fm.push(`og_title: ${yq(ogTitle)}`);
  if (ogDescription && ogDescription !== description) fm.push(`og_description: ${yq(ogDescription)}`);
  if (author) fm.push(`author: ${yq(author)}`);
  if (publishedTime) fm.push(`published: ${yq(publishedTime)}`);
  fm.push(`extractor: ${yq('page2ai-core')}`);
  fm.push(`extractor_version: ${yq(CORE_VERSION)}`);
  fm.push('---', '');
  return fm;
};

// Tags that are page furniture rather than page content. Used ONLY to score candidate roots,
// never to skip anything during rendering: once a root is chosen the walker still emits
// everything inside it.
//
// FORM and DIALOG were here and were removed after being measured. A page whose content IS a
// form - a permit application, a calculator, a docs page with a playground - scored as empty,
// so a small unrelated card next to it became the highest-scoring <article> and won the root.
// On the test case the whole application disappeared from the output and a "related permits"
// teaser was returned in its place: the same failure this function exists to prevent, pointed
// the other way. A form inside real chrome is still excluded, because its NAV/HEADER/FOOTER/
// ASIDE ancestor is excluded and the walk never reaches it.
const CHROME_TAGS = new Set([
  'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'SCRIPT', 'STYLE', 'NOSCRIPT',
  'TEMPLATE', 'SVG', 'CANVAS',
]);

// Length of the text a reader would call content: chrome and hidden subtrees excluded, and popup layers when `popups`.
// Deliberately counts characters and not nodes - a nav with 60 one-word links outnumbers an
// article's paragraphs, so a node count ranks the navigation above the prose.
const contentTextLength = (el: Element, popups = false): number => {
  let n = 0;
  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      n += (node.textContent || '').replace(/\s+/g, ' ').trim().length + 1;
      return;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
    const e = node as Element;
    if (CHROME_TAGS.has(e.tagName)) return;
    if ((e.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return;
    if (e.hasAttribute('hidden') || isClosedDialog(e) || (popups && isPopupLayer(e))) return;
    for (const c of e.childNodes) walk(c);
  };
  walk(el);
  return n;
};

// Minimum share of its container's content text that an <article> must carry before we accept
// it AS the page. Measured 2026-08-02 on raw server HTML - the bytes this path actually
// receives, not a browser-rendered copy:
//
//   github.com/modelcontextprotocol/servers    1 article    5923/7065 = 0.84   the README
//   github.com/igorsaevets/page2ai-mcp         1 article    6048/7438 = 0.81   the README
//   docs.astro.build/en/getting-started/       5 articles    300/1362 = 0.22   <article class="card">
//   starlight.astro.build/                     5 articles    213/3171 = 0.07   cards again
//   blog.cloudflare.com/                      19 articles    471/6640 = 0.07   post teasers
//
// Real articles cluster at 0.8 and above, cards and teasers at 0.25 and below, and nothing
// observed lands between - so this threshold sits in an empty gap rather than on a boundary
// case it was fitted to.
const ARTICLE_DOMINANCE = 0.5;

// Second, independent way for an <article> to prove it is the page: dwarfing every other
// <article> on it. This exists because the container ratio alone has a blind spot - a real post
// followed by a large "related posts" rail of teasers can fall under 0.5 and lose to <main>,
// dragging fourteen teasers into the output. Measured on that shape: the post scored 6.2k
// against a 14.2k container, so the ratio said "not dominant" about the one thing on the page
// that was.
//
// A list of cards is a list because its members are COMPARABLE: Astro's five cards measured
// 300/181/155/127/107, a 1.7x spread. A page with one real article and some teasers is not:
// 6.2k against 0.5k is 12x. Three is comfortably inside that gap in both directions.
const ARTICLE_DWARFS_SIBLINGS = 3;

// linkedom can hand back a <body> with zero children while the content sits under
// documentElement. Reproduced 2026-08-02 on nodejs.org/api/fs.html: body.childNodes.length is 0
// and documentElement.textContent is 256,836 characters. Trusting doc.body there yields the
// "no extractable body content" comment for a page that is almost entirely content.
const usableBody = (doc: Document): Element | null => {
  const body = doc.body as unknown as Element | null;
  if (body && body.childNodes && body.childNodes.length > 0) return body;
  return (doc.documentElement as unknown as Element) || body || null;
};

const pickContentRoot = (doc: Document, opts: RenderOpts): Element | null => {
  // The semantic container first. <main> is unique per document by spec, so unlike <article>
  // it cannot be a component. Unique among the SHOWN ones: a page may hold several <main> elements as long as all but
  // one are hidden (HTML, "the main element"), and a hidden one became the root and printed its whole text (C7c, codex).
  // So only a <main> under no `hidden` at all: one under a hidden tab panel or `until-found` section is shown as one part
  // of the page, so as the root it printed only itself and dropped the visible <main> (T124 panel: codex, grok, mimo,
  // spark, agy). One inside a React streaming segment was taken when no other stood until 0.4.22: the replay has moved
  // every segment a browser reveals by then, and a <main> left in a hidden segment replaced the visible page with text
  // Chrome never shows (P2A-082, T285).
  const clearUp = (e: Element): boolean => {
    for (let a: Element | null = e; a; a = a.parentElement) if (underHiddenAttr(a, opts)) return false;
    return true;
  };
  const pick = (selector: string): Element | undefined =>
    ([...doc.querySelectorAll(selector)] as unknown as Element[]).find(clearUp);
  const semantic = pick('main') || pick('[role="main"]') || null;
  const container = semantic || usableBody(doc);
  if (!container) return null;

  // Why this is not `doc.querySelector('main article') || doc.querySelector('article')`:
  // querySelector returns the FIRST match in document order, and HTML5 defines <article> as any
  // independently distributable composition - which design systems spend on cards, teasers and
  // comments. On docs.astro.build the first <article> is `class="card sl-flex"` holding 155
  // characters while <main> holds 1,362, so the tool emitted a heading, one question and one
  // sentence for the whole page. Our own documentation site runs that framework.
  // An <article> under a hidden ancestor is not a candidate: as the root it would print what the browser hides.
  const articles = Array.from(container.querySelectorAll('article'))
    .filter((a) => !hiddenUpTo(a as unknown as Element, container, opts))
    .map((a) => ({ el: a as unknown as Element, n: contentTextLength(a as unknown as Element, !!opts.popupLayers) }))
    .sort((x, y) => y.n - x.n);

  if (articles.length) {
    const best = articles[0];
    // An <article> replaces the container when it dominates the container, OR when it dwarfs
    // every other <article> present. Either test alone has a blind spot the other covers:
    // the ratio misses a real post buried under a related-posts rail, and the sibling test
    // says nothing at all when there is only one <article> on the page.
    //
    // Both tests run whether or not the container is semantic. An earlier version short-cut
    // `if (!semantic) return best.el`, reasoning that a raw <body> carries every sidebar not
    // marked up as chrome and so the comparison meant nothing. That reasoning was right and the
    // conclusion was still wrong: it reinstated exactly the behaviour this function exists to
    // replace. Measured on a card grid inside `<div class="sl-main">` rather than <main> - a
    // shape older Starlight themes and many docs templates emit - it returned 32 characters for
    // the whole page, reproducing the original defect on the layout family that motivated the
    // fix. A body-relative ratio is a weaker signal than a <main>-relative one, but a weak
    // signal beats a known-bad default.
    const containerLen = contentTextLength(container, !!opts.popupLayers);
    const runnerUp = articles[1]?.n ?? 0;
    const dominatesContainer = containerLen > 0 && best.n / containerLen >= ARTICLE_DOMINANCE;
    const dwarfsSiblings = runnerUp > 0 && best.n / runnerUp >= ARTICLE_DWARFS_SIBLINGS;
    if (dominatesContainer || dwarfsSiblings) return best.el;
  }
  return container;
};

// Site chrome on a page converted from <body> (P2A-089). A page with no shown <main> and no dominant <article> is
// rendered from <body>, and every site menu, site header, footer and sidebar in it was printed, mostly ahead of the
// article: on a third of the pages agents open. A <main> leaves exactly these outside. On such a page a landmark that
// is not inside sectioning content is left out: <nav>, <header>, <footer>, <aside> and the roles navigation, banner,
// contentinfo and complementary (HTML-AAM maps a <header> or <footer> outside article, aside, main, nav and section to
// the page's banner and contentinfo; inside them they belong to that section and stay). Two exceptions keep content:
// - the landmark that holds the page's first shown <h1> stays (a hero <header> with the title and its text, a sidebar
//   that is the page); a menu inside it still goes;
// - nothing is left out when what remains would be too little: a page whose content is its navigation (a sitemap, a
//   table of contents page) or sits in a <footer> by broken markup is rendered whole, as before.
// Measured T295 (D:/AI_Scratch/web-to-md/t295-work/): on trafilatura's labelled evaluation set (960 pages with strings
// of the main text and boilerplate strings, its tests/evaldata.json) all 2,667 main-text strings found before are still
// found and 96 boilerplate strings are no longer printed; of 1,065 saved pages 185 change and of 236 live pages agents
// opened 42, by removal only: menus, footers with contact and copyright lines, sidebars (Tailwind's docs navigation).
// Each exception decides pages: without the sectioning one a main-text string is lost (skateboardmsm.de); without the
// <h1> one the hero of commoncrawl.org/about and the prices of rev.ai/pricing go. The guard kept 5 pages whole, all
// articles under heavy menus: it is there for the site map shape, which the samples lack, and its share sits in an
// empty gap of the measured shares (0.19 to 0.27).
const PAGE_LANDMARK_TAGS = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE']);
const PAGE_LANDMARK_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);
const SECTIONING_TAGS = new Set(['ARTICLE', 'SECTION', 'MAIN', 'ASIDE', 'NAV']);
const SECTIONING_ROLES = new Set(['article', 'region', 'main', 'complementary', 'navigation']);
const roleOf = (el: Element): string => (el.getAttribute('role') || '').trim().toLowerCase();
const isPageLandmark = (el: Element): boolean => PAGE_LANDMARK_TAGS.has(el.tagName) || PAGE_LANDMARK_ROLES.has(roleOf(el));
const isSectioning = (el: Element): boolean => SECTIONING_TAGS.has(el.tagName) || SECTIONING_ROLES.has(roleOf(el));
const PAGE_CHROME_MIN_KEPT_CHARS = 200;
const PAGE_CHROME_MIN_KEPT_SHARE = 0.25;
// At most this many <h1> elements are tried for the first shown one, so a page of hidden headings costs no more.
const PAGE_CHROME_H1_TRIES = 64;
interface PageChrome {
  // The page's first shown <h1> and its ancestors up to the root: a landmark among them stays.
  keep: Set<Element>;
}
const planPageChrome = (root: Element, opts: RenderOpts): PageChrome | null => {
  const shown = (el: Element): boolean => {
    for (let e: Element | null = el; e && e !== root; e = e.parentElement) {
      if (isAriaHidden(e) || isHiddenEl(e, opts)) return false;
    }
    return true;
  };
  let h1: Element | null = null;
  let tries = 0;
  for (const h of root.querySelectorAll('h1') as unknown as Iterable<Element>) {
    if (++tries > PAGE_CHROME_H1_TRIES) break;
    if (shown(h)) { h1 = h; break; }
  }
  const keep = new Set<Element>();
  for (let a: Element | null = h1; a && a !== root; a = a.parentElement) keep.add(a);
  // The text the walk would print and the part of it inside the landmarks left out, measured as renderNode decides.
  let all = 0;
  let chrome = 0;
  const walk = (node: Node, on: boolean, inChrome: boolean): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const n = (node.textContent || '').replace(/\s+/g, ' ').trim().length;
      if (n) { all += n + 1; if (inChrome) chrome += n + 1; }
      return;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
    const e = node as Element;
    if (SKIP_TAGS.has(e.tagName) || isAriaHidden(e) || hiddenKind(e, opts) === 'hidden') return;
    if (on && !inChrome) {
      if (isPageLandmark(e) && !keep.has(e)) inChrome = true;
      else if (isSectioning(e)) on = false;
    }
    for (const c of e.childNodes) walk(c, on, inChrome);
  };
  walk(root, true, false);
  const kept = all - chrome;
  if (!chrome || kept < PAGE_CHROME_MIN_KEPT_CHARS || kept < PAGE_CHROME_MIN_KEPT_SHARE * all) return null;
  return { keep };
};

// A tab heading keeps at most this many characters of its label. A label is written once per tab or panel that names
// it, so an unbounded one let a page multiply its own text: 6,000 panels naming one 12,000-character label wrote 72M
// characters, and one aria-labelledby naming a label 4,000 times a 48M-character heading (P2A-042). The longest tab
// heading on 1,065 saved pages is 189 characters (bun.html: a tab button holding a title, a command and a sentence).
const TAB_LABEL_MAX = 300;
// aria-selected as Chrome 157 reads it (CDP Accessibility.getFullAXTree): ASCII case-insensitive and NOT trimmed;
// `false` is not selected, an empty value and `undefined` are no state, and any other value (`True`, `1`, ` false `, a
// lone space) is selected. An exact `=== 'true'` put a shared panel under the wrong tab and dropped a selected tab's label
// (P2A-049); 0.4.13 trimmed, so ` false ` was not selected where Chrome selects it (T254).
const isSelectedTab = (el: Element): boolean => {
  const v = (el.getAttribute('aria-selected') || '').replace(/[A-Z]+/g, (s) => s.toLowerCase());
  return v !== '' && v !== 'false' && v !== 'undefined';
};
const clipLabel = (s: string): string => {
  if (s.length <= TAB_LABEL_MAX) return s;
  let end = TAB_LABEL_MAX;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1; // never split a surrogate pair
  return `${s.slice(0, end).trimEnd()}…`;
};

// Static tab discovery: aria-controls chains, role="tablist" siblings, and
// data-state attribute pairs. Emits '## Tab: {label}' sections. Does NOT
// click — for Node we treat each panel as ALREADY present in the DOM.
const discoverTabGroups = (root: Element, opts: RenderOpts): TabGroup[] => {
  const groups: TabGroup[] = [];
  const seenContainers = new WeakSet<Element>();
  // The text of each labelling element, computed once: n panels naming one large label read it n times, and 6,000 of
  // them took 21 s in 0.4.9 (P2A-041). Kept with its whitespace collapsed and clipped, so joining it into a heading
  // costs no more than the heading keeps.
  const labelTexts = new Map<Element, string>();
  const labelText = (e: Element | null): string => {
    if (!e) return '';
    let t = labelTexts.get(e);
    if (t === undefined) labelTexts.set(e, (t = clipLabel(nameText(e, opts).replace(/\s+/g, ' ').trim())));
    return t;
  };
  // Path 1: [role="tablist"] with aria-controls chain.
  // A tab list inside another tab list adds nothing: the outer one holds every tab below it, so it is a group whenever
  // the inner one would be, and writing it replaces its whole subtree. Collecting each nested list again cost k × n for
  // k lists around n tabs (548 KB: 11.8 s and 1.6 GB, P2A-044); 0.4.12 skipped only the lists inside a group, so lists
  // whose tabs name no panel still cost k × n (500 lists around 5,000 tabs: 1.3 s, P2A-046). Lists come in document
  // order, so an outer list is met before the lists inside it. The climb stops at a list, or at an element already
  // known to have a list above it or none, and records the answer for every element it passed, so each element is
  // climbed past once. 0.4.13 recorded only «none»: 4,000 lists hanging off one chain inside an outer list each climbed
  // the chain again (199 KB: 312 ms, T254).
  const lists = new WeakSet<Element>();
  const listAbove = new WeakSet<Element>();
  const noListAbove = new WeakSet<Element>();
  const insideList = (tl: Element): boolean => {
    const path: Element[] = [];
    let inside = false;
    for (let a = tl.parentElement; a && a !== root; a = a.parentElement) {
      if (lists.has(a) || listAbove.has(a)) {
        inside = true;
        break;
      }
      if (noListAbove.has(a)) break;
      path.push(a);
    }
    const known = inside ? listAbove : noListAbove;
    for (const a of path) known.add(a);
    return inside;
  };
  root.querySelectorAll('[role="tablist"]').forEach((tl) => {
    lists.add(tl);
    if (insideList(tl)) return;
    const doc = tl.ownerDocument;
    if (!doc) return;
    const tabs = [...tl.querySelectorAll('[role="tab"], button')];
    const found: Array<{ label: string; el: Element; selected: boolean }> = [];
    for (const tab of tabs) {
      const controls = tab.getAttribute('aria-controls');
      if (!controls) continue;
      const panel = elementById(doc, controls);
      // A panel outside the content root is not part of it: a hidden block anywhere on the page was one aria-controls
      // away from being printed (T124 panel: ocmimo).
      if (!panel || !root.contains(panel)) continue;
      // A tab's label is its name, without the text of hidden elements (T124 panel: `One<span hidden>x</span>` read Onex).
      // Read only for a tab that names a panel: every button's name was read first (P2A-046).
      const label = clipLabel(cleanInline(nameText(tab, opts)));
      if (!label) continue;
      found.push({ label, el: panel, selected: isSelectedTab(tab) });
    }
    if (found.length >= 2) {
      // Tabs that name one panel each keep their heading, and the panel is written once, under the selected one of them,
      // else the first: the page holds what that tab shows. 0.4.10 wrote it under every tab, so n tabs naming one panel
      // wrote it n times (500 tabs and a 115 KB panel: 26 s, 6M characters, P2A-042); on bun.html five tour steps
      // naming one terminal printed the first step's output five times.
      const owner = new Map<Element, number>();
      found.forEach((f, i) => {
        const o = owner.get(f.el);
        if (o === undefined || (f.selected && !found[o].selected)) owner.set(f.el, i);
      });
      const panels = found.map((f, i) => ({ label: f.label, el: f.el, content: owner.get(f.el) === i }));
      groups.push({ container: tl, panels });
      seenContainers.add(tl);
    }
  });
  // Path 2: data-state="active"/"inactive" panels sharing a parent
  root.querySelectorAll('[data-state="active"], [data-state="inactive"]').forEach((el) => {
    if (el.getAttribute('role') !== 'tabpanel') return;
    const parent = el.parentElement;
    if (!parent || seenContainers.has(parent)) return;
    const siblingPanels = [...parent.children].filter(
      (c) => c.getAttribute('role') === 'tabpanel',
    );
    if (siblingPanels.length < 2) return;
    const panels = siblingPanels.map((p) => {
      // aria-labelledby is an IDREF list, not text: dereference it to the
      // labelling element's text instead of emitting the raw id as a heading.
      const labelledBy = p.getAttribute('aria-labelledby') || '';
      const doc = p.ownerDocument;
      let labelledText = '';
      if (labelledBy && doc) {
        for (const id of labelledBy.split(/\s+/)) {
          // A space before or after the ids made an empty token, and linkedom's getElementById('') answers <html>:
          // the panel was named with the whole page's text (P2A-040). HTML's token lists have no empty tokens.
          // A repeated id is read each time, as accname 1.2 (step 2B) and Chrome 157 read it: `x x x` names «Save Save
          // Save» (T253; 0.4.11 read it once). No more text than the heading keeps: the loop stops past the cap and a
          // label's text is computed once, so one aria-labelledby naming a label 4,000 times no longer writes 48M
          // characters and 2.8 GB (P2A-042).
          if (!id) continue;
          const t = labelText(elementById(doc, id));
          if (t) labelledText = labelledText ? `${labelledText} ${t}` : t;
          if (labelledText.length > TAB_LABEL_MAX) break;
        }
      }
      return {
        label: clipLabel(
          labelledText ||
            p.getAttribute('aria-label') ||
            p.getAttribute('data-value') ||
            p.id ||
            'Panel',
        ),
        el: p,
        content: true,
      };
    });
    groups.push({ container: parent, panels });
    seenContainers.add(parent);
  });
  return groups;
};

const walkWithTabs = (
  el: Element,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => walkNodes([...el.childNodes], out, opts, tabGroups, capturedPanelEls, dedupe);

const walkNodes = (
  nodes: Node[],
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => {
  // Child NODES, not element children. Text and phrasing elements sitting directly in a container
  // collect into a run that renders as one paragraph, flushed before each block child. The walk
  // used to iterate `el.children`, so text outside a recognised block tag vanished without a
  // trace: `<div>Hello</div>`, a metric tile's label and value, text beside a `<br>`, a section's
  // own sentence (P2A-001: on a server-rendered admin page 25 of 26 key/value labels and 10 of 12
  // tiles were lost while every heading and table survived, so the output looked complete).
  let run: Node[] = [];
  const flush = (): void => {
    if (!run.length) return;
    const nodes = run;
    run = [];
    const hasText = nodes.some((n) => n.nodeType === 3 && /\S/.test(n.textContent || ''));
    // Links and images with no text between them (a nav row, an icon strip) keep the old
    // one-per-line rendering, so a page without stray text renders exactly as before.
    if (!hasText && nodes.every((n) => n.nodeType !== 1 || RUN_ATOMS.has((n as Element).tagName))) {
      for (const n of nodes) {
        if (n.nodeType === 1) renderNodeWithTabs(n as Element, out, opts, tabGroups, capturedPanelEls, dedupe);
      }
      return;
    }
    // A tab panel nested inside a run element is rendered under its own `### Tab:` heading.
    const text = escapeBlockStarts(renderInlineNodes(nodes, opts, capturedPanelEls).trim());
    if (text) out.push('', text, '');
  };
  // A custom element (`<relative-time>`, `<my-badge>`) has no user-agent style, so it is inline unless
  // its own CSS says otherwise. Among the bare words of its parent it is part of the sentence
  // ("opened Oct 3 · 5 comments", not three paragraphs); among element siblings only (a Material
  // card's title and subtitle) it stays a block, which is how such components are usually styled.
  const parentHasText = nodes.some((n) => n.nodeType === 3 && /\S/.test(n.textContent || ''));
  for (const node of nodes) {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      run.push(node);
      continue;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) continue;
    const c = node as Element;
    // Skipped where they stand, without ending the run: renderNode would drop them anyway. A hidden block that holds code
    // goes on to renderNode, which prints only its code.
    if (SKIP_TAGS.has(c.tagName) || hiddenKind(c, opts) === 'hidden' || isControlButton(c, opts)) continue;
    const phrasing = PHRASING_TAGS.has(c.tagName) || (parentHasText && c.tagName.includes('-'));
    if (phrasing && !capturedPanelEls.has(c) && !groupOf(tabGroups, c)) {
      if (isAriaHidden(c)) continue;
      // A link wrapping a whole card (<a><div><h3>..</h3><p>..</p></div></a>) stays a block.
      if (!hasBlockContent(c)) {
        run.push(c);
        continue;
      }
    }
    flush();
    renderNodeWithTabs(c, out, opts, tabGroups, capturedPanelEls, dedupe);
  }
  flush();
};

const renderNodeWithTabs = (
  el: Element,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => {
  // If THIS element is a captured tab panel, skip — it will be rendered as
  // part of its tab group section, not inline.
  if (capturedPanelEls.has(el)) return;
  // Every element of the page passes here, and the walk goes one level deeper through this function, then renderNode or
  // writeGroup, then walkWithTabs: the depth a page survives is the stack divided by the frames of one level. Whatever
  // else an element needs runs in a call that returns before the walk goes deeper. 0.4.14 put one more function on every
  // level (P2A-053); 0.4.15 still on every level of a chain of second-walk panels and of tab groups (P2A-055).
  if (inPlacePanels.has(el) && !enterInPlace(el, out)) return;
  // If THIS element is a tab-group container, render its panels as sections.
  const group = groupOf(tabGroups, el);
  if (group) writeGroup(group, out, opts, tabGroups, capturedPanelEls, dedupe);
  else renderNode(el, out, opts, tabGroups, capturedPanelEls, dedupe);
  if (inPlacePanels.has(el)) leaveInPlace(el, out);
};

// A panel the second walk writes where it stands (P2A-050): skipped if a group reached on this walk wrote it, and marked
// before its walk, so a group inside it leaves it out. Unmarked again if nothing was written (a hidden panel): a group
// reached later may still write it. Where its output started is kept on a stack of its own, not in a frame of the walk.
const inPlaceStarts: number[] = [];
const enterInPlace = (el: Element, out: string[]): boolean => {
  if (printedPanels.has(el)) return false;
  printedPanels.add(el);
  inPlaceStarts.push(out.length);
  return true;
};
const leaveInPlace = (el: Element, out: string[]): void => {
  if (out.length === inPlaceStarts.pop()) printedPanels.delete(el);
};

const writeGroup = (
  group: TabGroup,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => {
  // A panel is written once per render (P2A-042). A tab whose panel another group wrote before this one started is
  // left out with its heading: a second tab list naming the same panels (a desktop and a mobile bar) wrote each panel
  // twice. The panel is marked before its walk, so a tab list inside a panel that names that panel no longer recurses
  // until the stack overflows, which failed the whole page (P2A-043). A panel written since this group started (by a tab
  // list inside an earlier panel of this group, or where it stands) keeps its heading, bare, as a second tab naming the
  // same panel does: that heading is the only place the tab's label is written (P2A-054; 0.4.14 left it out). One written
  // before this group started is left out with its label (on the second walk, a panel standing before its list: P2A-050).
  const panels = group.panels;
  const before = panels.map((p) => printedPanels.has(p.el));
  // A plain loop: a forEach callback put two more frames on every level of a chain of tab groups (P2A-055).
  for (let i = 0; i < panels.length; i++) {
    if (before[i]) continue;
    const panel = panels[i];
    out.push('', `### Tab: ${escapeMd(panel.label)}`, '');
    if (!panel.content || printedPanels.has(panel.el)) continue;
    printedPanels.add(panel.el);
    walkWithTabs(panel.el, out, opts, tabGroups, capturedPanelEls, dedupe);
  }
};

// P2A-014: label/value grids built from DIVs/SPANs with class hints (k/v, label/value).
// Without CSS nothing says <div>k</div><div>v</div> sit side-by-side, so each DIV
// became its own paragraph ("Plan\n\nstarter"). This heuristic restores the pairing
// as "Label: value" when every child is clearly a label or value by class name and
// both texts are short (≤30 chars). Only class-name signal is trusted — a generic
// "two short sibling divs" rule would also pair navigation links/badges. The
// threshold and class set are deliberately narrow; wider patterns (row wrappers,
// other token names) are handled in the same place if observed.
const hasLabelClass = (el: Element): boolean => {
  const c = (el.getAttribute('class') || '').toLowerCase();
  if (!c.trim()) return false;
  const toks = c.split(/\s+/).filter(Boolean);
  if (toks.includes('k') || toks.includes('label') || toks.includes('key') || toks.includes('dt')) return true;
  return toks.some((t) => t.includes('label'));
};
const hasValueClass = (el: Element): boolean => {
  const c = (el.getAttribute('class') || '').toLowerCase();
  if (!c.trim()) return false;
  const toks = c.split(/\s+/).filter(Boolean);
  if (toks.includes('v') || toks.includes('value') || toks.includes('val') || toks.includes('dd')) return true;
  return toks.some((t) => t.includes('value'));
};
const getKvPairs = (el: Element, opts: RenderOpts): Array<[Element, Element]> | null => {
  const kids = [...el.children].filter((c) => {
    const e = c as Element;
    if (isHiddenEl(e, opts)) return false;
    if (SKIP_TAGS.has(e.tagName)) return false;
    return true;
  }) as Element[];
  // Flat path: even number of direct label/value children
  if (kids.length >= 2 && kids.length % 2 === 0) {
    let flatOk = true;
    for (let i = 0; i < kids.length; i += 2) {
      const a = kids[i];
      const b = kids[i + 1];
      if (!hasLabelClass(a) || !hasValueClass(b)) { flatOk = false; break; }
      const at = cleanInline(a.textContent || '').trim();
      const bt = cleanInline(b.textContent || '').trim();
      if (!at || !bt || at.length > 30 || bt.length > 30) { flatOk = false; break; }
    }
    if (flatOk) {
      const allEl = [...el.children].filter((c) => !isHiddenEl(c as Element, opts) && !SKIP_TAGS.has((c as Element).tagName)).length;
      let hasText = false;
      for (const n of el.childNodes) if (n.nodeType === 3 && /\S/.test(n.textContent || '')) { hasText = true; break; }
      if (allEl === kids.length && !hasText) {
        const pairs: Array<[Element, Element]> = [];
        for (let i = 0; i < kids.length; i += 2) pairs.push([kids[i], kids[i + 1]]);
        return pairs;
      }
    }
  }
  // Row-wrapper path: <div class="kv"><div class="row"><div class="k">...</div><div class="v">...</div></div>…</div>
  if (kids.length >= 1) {
    const rowPairs: Array<[Element, Element]> = [];
    let rowsOk = true;
    for (const row of kids) {
      const cols = [...row.children].filter((c) => {
        const e = c as Element;
        if (isHiddenEl(e, opts)) return false;
        if (SKIP_TAGS.has(e.tagName)) return false;
        return true;
      }) as Element[];
      if (cols.length !== 2) { rowsOk = false; break; }
      const a = cols[0];
      const b = cols[1];
      if (!hasLabelClass(a) || !hasValueClass(b)) { rowsOk = false; break; }
      const at = cleanInline(a.textContent || '').trim();
      const bt = cleanInline(b.textContent || '').trim();
      if (!at || !bt || at.length > 30 || bt.length > 30) { rowsOk = false; break; }
      for (const n of row.childNodes) if (n.nodeType === 3 && /\S/.test(n.textContent || '')) { rowsOk = false; break; }
      if (!rowsOk) break;
      const allRowEl = [...row.children].filter((c) => !isHiddenEl(c as Element, opts) && !SKIP_TAGS.has((c as Element).tagName)).length;
      if (allRowEl !== cols.length) { rowsOk = false; break; }
      rowPairs.push([a, b]);
    }
    if (rowsOk && rowPairs.length === kids.length) {
      for (const n of el.childNodes) if (n.nodeType === 3 && /\S/.test(n.textContent || '')) { rowsOk = false; break; }
      const allEl = [...el.children].filter((c) => !isHiddenEl(c as Element, opts) && !SKIP_TAGS.has((c as Element).tagName)).length;
      if (rowsOk && allEl === kids.length) return rowPairs;
    }
  }
  return null;
};

// Every block renders flush left; a list item indents what it holds (renderListItem).
const renderNode = (
  el: Element,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => {
  const tag = el.tagName;
  if (SKIP_TAGS.has(tag) || isControlButton(el, opts)) return;
  if (isAriaHidden(el)) return;
  // A kept button with block content (an accordion's heading, a video card): its icon glyphs stay out (inButton).
  if (tag === 'BUTTON') opts = { ...opts, inButton: true };
  if (opts.pageChrome) {
    if (isPageLandmark(el) && !opts.pageChrome.keep.has(el)) return;
    if (isSectioning(el)) opts = { ...opts, pageChrome: undefined };
  }
  if (!opts.inNav && (tag === 'NAV' || (el.getAttribute('role') || '').trim().toLowerCase() === 'navigation')) {
    if (isInPageToc(el, opts)) return;
    opts = { ...opts, inNav: true };
  }
  const hidden = hiddenKind(el, opts);
  if (hidden === 'hidden') return;
  if (hidden === 'code') {
    for (const pre of outerPres(el, opts)) renderCodeBlock(pre, out, opts);
    return;
  }
  if (isCodeFrameSrLabel(el)) return;

  if (/^H[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    // A heading is one line, so a <br> in it, in its text or its code, is a space (T124 panel: mimo,
    // `<h2>Run <code>a<br>b</code> now</h2>` put the rest of the heading into a paragraph under it).
    // In one pass: `.replace(/\s*\n\s*/g, ' ')` took seconds on a heading holding a long run of blanks (T241).
    const text = lineBreakRunsToSpace(renderInline(el, opts)).trim();
    if (text) {
      if (dedupe.pendingTitle && !opts.inNav) {
        // Match on the text, not the rendered markdown: escaping and link syntax must not defeat the comparison, and
        // the synthetic heading is plain text. The text without hidden parts too: developer.chrome.com puts a hidden
        // «Stay organized with collections» widget inside every <h1>, so its textContent never matched (P2A-086).
        const isDup = squeezeText(cleanInline(el.textContent || '')) === dedupe.pendingTitle
          || squeezeText(cleanInline(nameText(el, opts))) === dedupe.pendingTitle;
        if (isDup && (!dedupe.headingSeen || level === 1)) {
          dedupe.pendingTitle = '';
          return;
        }
        dedupe.headingSeen = true;
      }
      out.push('', `${'#'.repeat(level)} ${text}`, '');
    }
    return;
  }

  if (tag === 'PRE') {
    renderCodeBlock(el, out, opts);
    return;
  }

  if (tag === 'P') {
    const text = escapeBlockStarts(renderInline(el, opts, capturedPanelEls).trim());
    if (text) out.push('', text, '');
    return;
  }

  if (tag === 'A') {
    if (isHeadingSelfLink(el, opts)) return;
    const rawHref = absUrl(el.getAttribute('href') || '', opts.baseUrl);
    const href = isSafeHref(rawHref) ? rawHref : '';
    const text = linkText(el, opts, href, capturedPanelEls);
    if (text && href) out.push(`[${text}](${mdUrl(href)})`);
    else if (text) out.push(escapeBlockStart(text));
    return;
  }

  if (tag === 'BLOCKQUOTE') {
    const inner: string[] = [];
    walkWithTabs(el, inner, opts, tabGroups, capturedPanelEls, dedupe);
    const text = inner.join('\n').trim();
    if (text) {
      out.push('');
      text.split('\n').forEach((l) => out.push(`> ${l}`));
      out.push('');
    }
    return;
  }

  if (tag === 'UL' || tag === 'OL') {
    // A hidden item takes no number, as in a browser.
    const items = [...el.children].filter((c) => c.tagName === 'LI' && !isHiddenEl(c, opts));
    let i = 1;
    for (const li of items) {
      const marker = tag === 'OL' ? `${i}.` : '-';
      renderListItem(li, marker, out, opts, tabGroups, capturedPanelEls, dedupe);
      i++;
    }
    return;
  }

  if (tag === 'TABLE') {
    // A layout table's cells convert as the blocks they hold, in source order. Its images keep the table-cell rule
    // (imageAlt): an HTML e-mail's spacers and open-tracking pixels have an empty alt and add nothing.
    if (isLayoutTable(el)) walkWithTabs(el, out, { ...opts, includeImages: false, imageAlt: true }, tabGroups, capturedPanelEls, dedupe);
    else renderTable(el, out, opts);
    return;
  }

  // A <dl> without <dt>/<dd> is a layout box and falls through to the generic walk.
  if (tag === 'DL' && renderDefinitionList(el, out, opts, tabGroups, capturedPanelEls, dedupe)) return;

  if (tag === 'IMG') {
    if (!opts.includeImages) {
      // An image alone in a layout table's cell is a run of its own and arrives here, not in the run's IMG branch, so the
      // cell rule (imageAlt) is applied here too: its alt text, and nothing for an empty alt.
      const alt = opts.imageAlt ? cleanInline(el.getAttribute('alt') || '') : '';
      if (alt) out.push(escapeBlockStart(alt));
      return;
    }
    const alt = cleanInline(el.getAttribute('alt') || '');
    const src = absUrl(el.getAttribute('src') || el.getAttribute('data-src') || '', opts.baseUrl);
    if (src && !(src.startsWith('data:') && src.length > DATA_URI_MAX_BYTES)) out.push(`![${escapeMd(alt || 'image')}](${mdUrl(src)})`);
    else if (src && alt) out.push(escapeMd(alt));
    return;
  }

  if (tag === 'HR') { out.push('', '---', ''); return; }
  if (tag === 'BR') { out.push(''); return; }

  // P2A-014: label/value grids as "Label: value" (heuristic, class-gated, short).
  {
    const kv = getKvPairs(el, opts);
    if (kv) {
      const lines: string[] = [];
      for (const [a, b] of kv) {
        const lab = renderInline(a, opts, capturedPanelEls).trim().replace(/\s+/g, ' ');
        const val = renderInline(b, opts, capturedPanelEls).trim().replace(/\s+/g, ' ');
        lines.push(`${lab}: ${val}`);
      }
      out.push('', escapeBlockStarts(lines.join('\n')), '');
      return;
    }
  }

  walkWithTabs(el, out, opts, tabGroups, capturedPanelEls, dedupe);
};

// Block tags that, as direct children of an <li>, render below the bullet instead of being
// flattened into its text. UL/OL were always here; the rest joined after the Sphinx measurement
// above. P is handled separately in renderListItem: it splits the inline run onto its own line
// (keeping loose-list paragraph breaks) without being demoted to a detached block.
const LI_BLOCK_TAGS = new Set(['UL', 'OL', 'PRE', 'TABLE', 'BLOCKQUOTE', 'DIV', 'FIGURE', 'DL', 'SECTION', 'DETAILS']);

// Does this element contain any block-level structure, or is it pure presentation around
// inline content? Decides whether a DIV inside an <li> is folded into the bullet text
// (`<li><div>text</div></li>` keeps its bullet) or rendered as a block below it.
const hasBlockContent = (el: Element): boolean =>
  !!el.querySelector('p, div, pre, table, ul, ol, blockquote, figure, dl, section, details, h1, h2, h3, h4, h5, h6');

// A phrasing element or a custom element of an <li> goes below the bullet as a block when it holds what the item's line
// cannot carry: code lines, list items, table rows, a quote, a definition list. A <span> or a custom element around a
// <pre> (every code sample on developers.google.com is a <devsite-code>, often in a numbered step) came out of the
// inline run as one code span per line with its indentation gone, and a list or a table in one was folded into the
// item's line (P2A-099); Chrome lays each out as a block below the item's text. A <p> or a <div> in one carries only
// text, which the line keeps: routed here as well, they split one-row flex and float items (an icon beside its text on
// amazon.com, a Meta docs list) into paragraphs, and an empty validation <div> left a blank line (T379 corpus A/B).
// Four kinds keep the item's line: a link (a card link stays `- [Title text](url)`, as menus and card lists are
// written), a button and a label (controls), and an aria-hidden element, which the block walk would drop while the
// inline run prints it (T109: aria-hidden is not hidden from the screen). Block tags outside LI_BLOCK_TAGS (<aside>,
// <article>, <header>, <form>) are left as they were: routed here, a Starlight aside lost its title, an aria-hidden
// <p> beside the aside's aria-label (T379 corpus A/B).
const LI_LINE_KEEPERS = new Set(['A', 'BUTTON', 'LABEL']);
const LINE_BREAKING_BLOCKS = 'pre, ul, ol, table, blockquote, dl';
const isItemBlockHolder = (c: Element): boolean =>
  (PHRASING_TAGS.has(c.tagName) || c.tagName.includes('-')) && !LI_LINE_KEEPERS.has(c.tagName) && !isAriaHidden(c) &&
  !!c.querySelector(LINE_BREAKING_BLOCKS);

// One <li>, rendered in DOCUMENT ORDER: inline runs and block children interleave exactly as
// authored. The first approach rendered all inline text first and all blocks after it, which
// reordered `<li>Text1 <pre>..</pre> Text2</li>` into Text1 Text2 pre — a reviewer-found
// defect, fixed before it ever shipped.
//
// Each block child renders flush left into its own buffer and is then indented under the marker,
// so a CommonMark parser keeps it inside the item (BL-37). Blocks used to start at column 0 after
// a blank line, which ends the list: the code of every "1. Install:" step left its list and the
// numbering restarted, an item STARTING with a block printed a bare `-` and a blank line (an
// empty item), and a nested list indented by depth alone did not nest under `10.`. A bare marker
// is never printed now: the first block line goes on the marker line (`- ```js`), because a bare
// `-` below a line of text is a setext underline and made that text a `##` heading.
const renderListItem = (
  li: Element,
  marker: string,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): void => {
  // The item's content starts one space after the marker. Later lines sit three spaces in, as
  // they always have, or at the content column when the marker is wider (`10. ` needs four). The
  // rest of a block opened on the marker line sits exactly at the content column: a fence opened
  // there strips no indentation from its code, so any extra space would enter the code.
  const exact = ' '.repeat(marker.length + 1);
  const cont = ' '.repeat(Math.max(3, marker.length + 1));
  let emittedMarker = false;
  // The last block ended on a content line (a nested list does): text after it needs a blank line,
  // or it continues that list's last item.
  let openBlock = false;
  // A <p> is its own paragraph: without a blank line between them, `<li><p>A</p><p>B</p></li>` printed
  // `- A` / `   B`, one paragraph "A B" to a parser (T110 panel: agy, grok; there before BL-37).
  let prev: 'text' | 'para' | 'block' | '' = '';
  let run: Node[] = [];
  const emit = (lines: string[], kind: 'text' | 'para' | 'block'): void => {
    let i = 0;
    let indent = cont;
    if (!emittedMarker) {
      while (i < lines.length && !lines[i].trim()) i++;
      if (i === lines.length) return;
      // `- ---` is a thematic break, not an item holding one (CommonMark 4.1: the break wins), so the item and
      // the text after it left the list. A rule opening a bulleted item is written with stars (T110 panel: grok).
      const first = lines[i++];
      out.push(`${marker} ${marker === '-' && /^-{3,}$/.test(first) ? '***' : first}`);
      emittedMarker = true;
      if (kind === 'block') indent = exact;
    } else if (
      out[out.length - 1] !== '' && (lines[0] ?? '').trim() !== '' &&
      (openBlock || kind === 'para' || (kind === 'text' && prev === 'para'))
    ) {
      // After a nested list a block needs the blank line too: `- - a` / `   x` made `x` part of item `a`
      // (T110 panel: mimo).
      out.push('');
    }
    for (; i < lines.length; i++) out.push(lines[i] ? indent + lines[i] : '');
    openBlock = kind === 'block' && lines[lines.length - 1].trim() !== '';
    prev = kind;
  };
  const emitText = (raw: string, kind: 'text' | 'para'): void => {
    // `- 1. x` would be a list inside the item and `- # x` a heading inside it.
    if (raw) emit(escapeBlockStarts(raw).split('\n'), kind);
  };
  const flushInline = (): void => {
    const text = renderInlineNodes(run, opts, capturedPanelEls).trim();
    run = [];
    emitText(text, 'text');
  };
  for (const node of li.childNodes) {
    if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const c = node as Element;
      if (hiddenKind(c, opts) === 'hidden') continue;
      if (c.tagName === 'P') {
        flushInline();
        emitText(renderInline(c, opts, capturedPanelEls).trim(), 'para');
        continue;
      }
      if (LI_BLOCK_TAGS.has(c.tagName) || isItemBlockHolder(c)) {
        // A DIV with no block structure of its own is a styling wrapper: fold it into the
        // inline run so the bullet survives. Pushed whole, not as its children, so two such
        // DIVs stay apart (INLINE_BLOCK_GAP) now that inline parts are no longer space-joined.
        if (c.tagName === 'DIV' && !hasBlockContent(c)) {
          run.push(c);
          continue;
        }
        flushInline();
        const inner: string[] = [];
        renderNodeWithTabs(c, inner, opts, tabGroups, capturedPanelEls, dedupe);
        emit(inner.join('\n').split('\n'), 'block');
        continue;
      }
    }
    run.push(node);
  }
  flushInline();
};

type ElementFilter = { has(el: Element): boolean };

const renderInline = (el: Element, opts: RenderOpts, excludeEls?: ElementFilter): string =>
  renderInlineNodes(hiddenKind(el, opts) === 'code' ? outerPres(el, opts) : [...el.childNodes], opts, excludeEls);

const isAriaHidden = (el: Element): boolean => (el.getAttribute('aria-hidden') || '').toLowerCase() === 'true';

// A <button> is a control, and its label names an action ("Copy page", "Search", a feedback "Yes"), not the page's
// content: it is left out, as the form controls in SKIP_TAGS are (P2A-019: Mintlify, Vercel and the Claude docs printed
// "Copy page" twice, the code-sample switcher and an icon-font glyph). Kept where the page's own text is in the button,
// each case measured on the T142 corpus against a build that left every button out:
// - beside a link: inside one, which is named by it, or holding one (the page's navigation written in a button);
// - holding block content (an accordion's heading written inside the button, a card with a paragraph, code) or an
//   image that is not aria-hidden (a zoomable image, a video card; a framework picker's icons are aria-hidden);
// - holding all the text of its table cell, heading or definition term: a sortable column's name, a row group's label,
//   an accordion's question (also under `role="heading"`, the WAI-ARIA accordion pattern). Beside the box's own words it
//   is judged like any other button: the words of a link are not running text, so an anchor-link button after a
//   heading's linked text ("Copy Anchor Link") stays out;
// - a disclosure (aria-expanded, no popup): its label names the section it opens, a changelog's "Fixes" and
//   "Improvements" above their lists;
// - an accessible name that is an action on the visible label: neon.com's button showing `npx neon@latest init` is named
//   "Copy command: npx neon@latest init", so the label is what the action applies to (namesItsLabel);
// - in running text: a tooltip on a word of a sentence ("stored in your documentation repository.");
// - alone in its run, right before a block with words: an accordion question written with neither aria-expanded nor a
//   heading (`<button class="accordion">Question?</button><div class="panel"><p>Answer.</p></div>`, the W3Schools
//   accordion; T144, the T143 panel's shapes);
// - the selected tab of a tab list whose panels the tab discovery did not find: it names the panel the page shows,
//   while the other tabs name panels that are not in it ("cURL CLI Python ... Ruby" above one Python sample);
// - a value, a term or a footnote marker with a hint: a popover's trigger (aria-haspopup="dialog") with letters or digits
//   of its own, in running text or beside the words of its cell, as a plain button there is. platform.claude.com's prices
//   are `<button aria-haspopup="dialog">$2</button> <small>/ MTok</small>` in a cell, and 0.5.8 printed `| / MTok |`
//   (P2A-148). Not as a disclosure or an accordion question, and not with an icon or a `?` alone: a Share or Embed
//   dialog's trigger in a toolbar and an info icon beside a column's name stay out. The words of a popup layer beside
//   it are not running text (hasProse): Google Trends' term buttons sit next to closed dialogs repeating the term.
// A menu, listbox, tree or grid opener (aria-haspopup true, menu, listbox, tree or grid) is a control even when it is a
// disclosure or stands in running text: its label names the menu or shows the option picked ("Newest first", "cURL",
// GitHub's "Code"); on the T409 corpus and live sample (1,301 pages, 290 such buttons) none in running text was content.
const BLOCK_IN_BUTTON = 'h1, h2, h3, h4, h5, h6, p, ul, ol, dl, table, pre, code, blockquote';
const LABEL_BOX = 'td, th, h1, h2, h3, h4, h5, h6, dt, [role="heading"]';
const isControlButton = (el: Element, opts: RenderOpts): boolean => {
  if (el.tagName !== 'BUTTON') return false;
  if (el.closest('a[href]') || el.querySelector(`${BLOCK_IN_BUTTON}, a[href]`)) return false;
  if ([...el.querySelectorAll('img, picture')].some((i) => !i.closest('[aria-hidden="true"]'))) return false;
  const box = el.closest(LABEL_BOX);
  if (box && !boxHasWords(box, opts)) return false;
  if ((el.getAttribute('role') || '').toLowerCase() === 'tab') return !isSelectedTab(el);
  const popup = (el.getAttribute('aria-haspopup') || '').trim().toLowerCase();
  if (popup && popup !== 'false') {
    return popup !== 'dialog' || !(/[\p{L}\p{N}]/u.test(visibleLabel(el, opts)) && runOf(el, opts).prose);
  }
  if (el.hasAttribute('aria-expanded') || namesItsLabel(el, opts)) return false;
  const run = runOf(el, opts);
  if (run.words) return false;
  return !(run.pieces === 1 && isPanel(run.next, opts) && anyWords(el, opts));
};

// Letters or digits outside buttons (and outside links unless `links`), skipped and hidden elements left out.
const hasWords = (n: Node, opts: RenderOpts, links: boolean): boolean => {
  if (n.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(n.textContent || '');
  if (n.nodeType !== 1 /* ELEMENT_NODE */) return false;
  const e = n as Element;
  if (e.tagName === 'BUTTON' || (!links && e.tagName === 'A') || SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts)) return false;
  return [...e.childNodes].some((c) => hasWords(c, opts, links));
};

// Letters or digits outside buttons, links and popup layers (a popup role, a <dialog>): the words of the sentence or cell
// around a button. A popup's own layer often sits right after its trigger and repeats its label: Google Trends puts a
// closed role="dialog" with the trigger's search term next to each term's button (T409, the T287 live sample).
const hasProse = (n: Node, opts: RenderOpts): boolean => {
  if (n.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(n.textContent || '');
  if (n.nodeType !== 1 /* ELEMENT_NODE */) return false;
  const e = n as Element;
  if (e.tagName === 'BUTTON' || e.tagName === 'A' || e.tagName === 'DIALOG' || SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts)) return false;
  if (POPUP_ROLES.has((e.getAttribute('role') || '').toLowerCase())) return false;
  return [...e.childNodes].some((c) => hasProse(c, opts));
};

// Letters or digits anywhere in a node, buttons and links included; skipped and hidden elements left out.
const anyWords = (n: Node, opts: RenderOpts): boolean => {
  if (n.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(n.textContent || '');
  if (n.nodeType !== 1 /* ELEMENT_NODE */) return false;
  const e = n as Element;
  if (SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts)) return false;
  return [...e.childNodes].some((c) => anyWords(c, opts));
};

// The text a button shows: skipped, hidden and aria-hidden parts left out, as the renderer leaves them out inside a button.
const visibleLabel = (el: Element, opts: RenderOpts): string => {
  let s = '';
  const walk = (n: Node): void => {
    if (n.nodeType === 3 /* TEXT_NODE */) { s += n.textContent || ''; return; }
    if (n.nodeType !== 1 /* ELEMENT_NODE */) return;
    const e = n as Element;
    if (SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts) || isAriaHidden(e)) return;
    for (const c of e.childNodes) walk(c);
  };
  for (const c of el.childNodes) walk(c);
  return collapseWs(s).trim();
};

// The accessible name is an action on the visible label, written "<action>: <label>"; the label holds a letter and leaves
// out aria-hidden parts (neon's `$` prompt). Not "Copy page" named "Copy page", not MUI's pagination ("Go to page 2" on
// a button showing 2) and not "Click to copy" on a "Copy" button: no colon before the label.
const namesItsLabel = (el: Element, opts: RenderOpts): boolean => {
  const name = collapseWs(el.getAttribute('aria-label') || '').trim().toLowerCase();
  if (!name) return false;
  const label = visibleLabel(el, opts).toLowerCase();
  // endsWithLetteredColon is `/\p{L}.*:\s*$/u.test` in one pass; the regex took seconds on a long aria-label (T241).
  return /\p{L}/u.test(label) && name.endsWith(label) && endsWithLetteredColon(name.slice(0, name.length - label.length));
};

// The run of phrasing content a button sits in, as walkNodes forms it, and what isControlButton asks about it: letters or
// digits outside buttons and links (running text: a row of controls and links, a toolbar or a search box beside the nav
// links, is not a sentence), its word-bearing pieces (each button, link and text node once, capped at 2) and the block
// right after it. Computed once per container and render: a picker or toolbar of thousands of sibling buttons scanned
// its whole run for each button, and 3,000 such buttons took 1.1 to 5.7 s in 0.2.1 (0.2.0: 33 to 62 ms; T144).
// `prose`: words outside popup layers too (hasProse), what a popover's trigger needs around it to count as content.
type Run = { words: boolean; prose: boolean; pieces: number; next: Node | null };
const NO_RUN: Run = { words: false, prose: false, pieces: 0, next: null };
let ownTextCache = new WeakMap<Element, boolean>();
let runCache = new WeakMap<Element, Map<Node, Run>>();
let boxCache = new WeakMap<Element, boolean>();
// How many <pre> an element holds (renderCodeBlock asks it of up to three ancestors of every <pre>, P2A-038), and
// whether a hidden element holds one (hiddenKind, asked of every hidden ancestor of every table row and article:
// 12,000 rows of one hidden <tbody> took 19 s in 0.4.8).
let preCountCache = new WeakMap<Element, number>();
let hasPreCache = new WeakMap<Element, boolean>();
// The first element with each id in document order, as linkedom's getElementById returns it. Its getElementById walks
// the whole tree, so a tab list of n tabs looked its panels up at O(n) each: 12,000 tabs took 13 s in 0.4.8 (P2A-038).
// The index walks every element as getElementById does, the children of a <template> included: linkedom keeps them as
// children, and querySelectorAll jumps over them, so 0.4.9's index (built with querySelectorAll('[id]')) lost the tab
// panels that sit in a <template> (P2A-039). Kept per document in a WeakMap: 0.4.9 held the last document in a plain
// Map until the next render, 40 MB after a 1.3 MB page.
let idIndexes = new WeakMap<Document, Map<string, Element>>();
// Per render: the caches hold answers about one document as renderBasicMarkdown sees it.
const resetButtonCaches = (): void => {
  ownTextCache = new WeakMap();
  runCache = new WeakMap();
  boxCache = new WeakMap();
  preCountCache = new WeakMap();
  hasPreCache = new WeakMap();
  idIndexes = new WeakMap();
  groupIndexes = new WeakMap();
  printedPanels = new WeakSet();
  inPlacePanels = new Set();
  inPlaceStarts.length = 0;
};
const elementById = (doc: Document, id: string): Element | null => {
  // An empty IDREF names nothing, as in a browser (linkedom's getElementById('') answers the first element without an
  // id, P2A-040). The callers pass none: aria-controls is checked for '' and aria-labelledby drops empty tokens.
  if (!id) return null;
  let index = idIndexes.get(doc);
  if (!index) {
    index = new Map();
    // Document order without recursion: a page can be thousands of levels deep (P2A-033).
    const stack: Element[] = [];
    const top = doc.children;
    for (let i = top.length - 1; i >= 0; i--) stack.push(top[i] as Element);
    for (let e = stack.pop(); e; e = stack.pop()) {
      const v = e.getAttribute('id');
      if (v && !index.has(v)) index.set(v, e);
      const kids = e.children;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as Element);
    }
    idIndexes.set(doc, index);
  }
  return index.get(id) ?? null;
};
// An in-page table of contents (P2A-086): a navigation landmark inside the content whose links lead to places further
// on this same page. It repeats the headings that follow, and docs sites put it inside <main> ahead of the article
// (Mintlify: 11,624 characters of «On this page» links before the text of code.claude.com/docs/en/mcp). HTML says user
// agents may use <nav> to decide what to skip in the initial rendering (WHATWG, the nav element); readers drop it.
// Only a nav that is nothing else is left out, so each test below keeps a nav that also carries content:
// - at least two links reach an element of this document by its id, outside the nav, and they are at least 80 % of the
//   links that do not just go to the top (`#`, `#top`): a menu whose `#` links open its own submenus (Bootstrap
//   collapse), a hash-routed app (`#/settings`) and a nav of links to other pages fail it;
// - no tab: a tab bar written as a nav (role=tab or tablist, aria-controls, data-toggle) names panels the tab code
//   writes by its labels;
// - almost no text outside the links: a label such as «On this page» or «Contents» (40 characters, or a quarter of the
//   nav's text). be.ch wraps its two skip links and 1,480 characters of the page header in one nav.
// Measured T289 (D:/AI_Scratch/web-to-md/t289-work/): left out on 15 of 236 live pages agents opened (Mintlify, Read the
// Docs, the Bootstrap docs, a W3C TAG finding, Datadog, a Hugging Face dataset card, blog sidebars) and 8 of 1,065 saved
// pages (MDN «In this article», Python docs «contents local»); the text they lose that the output does not repeat is the
// label and, on 2 pages, entries that paraphrase their sections. With each exception removed in turn, the label limit
// keeps one real table of contents that carries data (spencermortensen.com: «blocked 96%» on each entry); the tab and
// target tests decide none of those pages and guard the shapes in tests/node/toc-nav.test.ts.
const TOC_MIN_TARGETS = 2;
const TOC_TARGET_SHARE = 0.8;
const TOC_LABEL_CHARS = 40;
const TOC_LABEL_SHARE = 0.25;
const TOC_NOT_A_TOC = '[role="tab"], [role="tablist"], [aria-controls], [data-toggle], [data-bs-toggle]';
const isInPageToc = (nav: Element, opts: RenderOpts): boolean => {
  if (nav.querySelector(TOC_NOT_A_TOC)) return false;
  const doc = nav.ownerDocument as unknown as Document;
  // A link resolves against the base (a <base href> when the page names one) and stays on this page when it names the
  // page's own address. 0.5.3 compared it with the base, so under a <base href> elsewhere a link that names the page
  // itself (not a bare #fragment) did not count as staying on it (P2A-105).
  let page: URL | null = null;
  try { page = new URL(opts.pageUrl ?? opts.baseUrl); } catch { page = null; }
  const samePage = (href: string): string | null => {
    if (href.startsWith('#')) return href.slice(1);
    if (!page) return null;
    let u: URL;
    try { u = new URL(href, opts.baseUrl); } catch { return null; }
    if (u.origin !== page.origin || u.pathname !== page.pathname || u.search !== page.search) return null;
    return u.hash.slice(1);
  };
  let counted = 0;
  let targets = 0;
  let linkChars = 0;
  for (const a of nav.querySelectorAll('a[href]') as unknown as Iterable<Element>) {
    linkChars += (a.textContent || '').replace(/\s+/g, ' ').trim().length;
    const frag = samePage((a.getAttribute('href') || '').trim());
    if (frag === '' || (frag !== null && frag.toLowerCase() === 'top')) continue;
    counted++;
    if (frag === null) continue;
    let target = elementById(doc, frag);
    if (!target) {
      try { target = elementById(doc, decodeURIComponent(frag)); } catch { target = null; }
    }
    if (target && !nav.contains(target)) targets++;
  }
  if (targets < TOC_MIN_TARGETS || targets < TOC_TARGET_SHARE * counted) return false;
  const navChars = (nav.textContent || '').replace(/\s+/g, ' ').trim().length;
  return navChars - linkChars <= Math.max(TOC_LABEL_CHARS, TOC_LABEL_SHARE * navChars);
};

// The tab group whose container is el, the first one as tabGroups.find answered. The list was scanned for every element:
// 48,000 tab groups took 9.7 s in 0.4.9 (P2A-041). Keyed by the list, which discoverTabGroups builds once per render
// and nothing changes afterwards. Emptied with the other caches, though a WeakMap keyed by the list frees itself.
let groupIndexes = new WeakMap<TabGroup[], Map<Element, TabGroup>>();
// The tab panels already written in this render (P2A-042, P2A-043).
let printedPanels = new WeakSet<Element>();
// The panels the second walk writes where they stand (P2A-047); empty on the first walk, where every panel is captured.
// A group the second walk reaches inside one of them (a tab widget in a panel of a hidden tab list) names panels that are
// no longer captured: 0.4.13 wrote each of them twice, by the group and where it stands, and once more per level of
// nesting (P2A-050). Such a panel is written once, by whichever comes first: its group or its place.
let inPlacePanels: ReadonlySet<Element> = new Set();
const groupOf = (tabGroups: TabGroup[], el: Element): TabGroup | undefined => {
  if (!tabGroups.length) return undefined;
  let index = groupIndexes.get(tabGroups);
  if (!index) {
    index = new Map();
    for (const g of tabGroups) if (!index.has(g.container)) index.set(g.container, g);
    groupIndexes.set(tabGroups, index);
  }
  return index.get(el);
};

// A non-blank text node among an element's children: walkNodes' parentHasText, which makes a custom element phrasing.
const hasOwnText = (e: Element): boolean => {
  let v = ownTextCache.get(e);
  if (v === undefined) ownTextCache.set(e, (v = [...e.childNodes].some((n) => n.nodeType === 3 && /\S/.test(n.textContent || ''))));
  return v;
};

const boxHasWords = (box: Element, opts: RenderOpts): boolean => {
  let v = boxCache.get(box);
  if (v === undefined) boxCache.set(box, (v = hasWords(box, opts, true)));
  return v;
};

// The element whose children hold the button's run (box) and the child holding the button (member). Phrasing ancestors
// are in the run. A custom element is phrasing only where its container has text of its own, as walkNodes decides;
// otherwise it is walked as a container and the run lies inside it, so a card's action row is not read as part of the
// card's text (`<mat-card>...<mat-card-actions><button>LIKE</button>`, T143 panel: grok, goog38flash).
const runPlace = (el: Element): { box: Element; member: Element } | null => {
  const chain: Element[] = [];
  let e: Element | null = el;
  while (e && (PHRASING_TAGS.has(e.tagName) || e.tagName.includes('-'))) { chain.push(e); e = e.parentElement; }
  if (!e) return null;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (PHRASING_TAGS.has(chain[i].tagName) || hasOwnText(e)) return { box: e, member: chain[i] };
    e = chain[i];
  }
  return null;
};

// Word-bearing pieces of a node, capped at 2: each button and each link counts once, and so does each text node outside them.
// A button or link counts even under `hidden`: a group shows one of its buttons at a time (Microsoft Learn's feedback
// row: a visible "Yes" beside a hidden "No").
const pieces = (n: Node, opts: RenderOpts): number => {
  if (n.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(n.textContent || '') ? 1 : 0;
  if (n.nodeType !== 1 /* ELEMENT_NODE */) return 0;
  const e = n as Element;
  if (e.tagName === 'BUTTON' || e.tagName === 'A') return /[\p{L}\p{N}]/u.test(e.textContent || '') ? 1 : 0;
  if (SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts)) return 0;
  let c = 0;
  for (const k of e.childNodes) if ((c += pieces(k, opts)) >= 2) return 2;
  return c;
};

const runsOf = (box: Element, opts: RenderOpts): Map<Node, Run> => {
  let at = runCache.get(box);
  if (at) return at;
  at = new Map();
  const text = hasOwnText(box);
  let run: Run | null = null;
  for (const n of box.childNodes) {
    const e = n.nodeType === 1 /* ELEMENT_NODE */ ? (n as Element) : null;
    if (e && !SKIP_TAGS.has(e.tagName) && !PHRASING_TAGS.has(e.tagName) && !(text && e.tagName.includes('-'))) {
      if (run) run.next = e;
      run = null;
      continue;
    }
    if (!run) run = { words: false, prose: false, pieces: 0, next: null };
    at.set(n, run);
    if (!run.prose && hasWords(n, opts, false)) {
      run.words = true;
      if (hasProse(n, opts)) run.prose = true;
    }
    if (run.pieces < 2) run.pieces = Math.min(2, run.pieces + pieces(n, opts));
  }
  runCache.set(box, at);
  return at;
};

const runOf = (el: Element, opts: RenderOpts): Run => {
  const place = runPlace(el);
  return (place && runsOf(place.box, opts).get(place.member)) || NO_RUN;
};

// The block after an accordion's question: words outside buttons and code blocks, links counted. Not a heading (a back
// button above a page title), a landmark (a menu toggle above its navigation), a widget of its own (`<details>`, a form,
// a dialog, a menu: Microsoft Learn's feedback "Yes" is followed by a `<details>` popover) or a code block: a code
// sample's wrapper often starts with its "Copy" button (`<div><button>Copy</button><pre>...</pre></div>`).
const NOT_PANEL = /^(H[1-6]|NAV|HEADER|FOOTER|ASIDE|DETAILS|DIALOG|FORM)$/;
const POPUP_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'menubar', 'listbox', 'tooltip', 'navigation']);
const isPanel = (n: Node | null, opts: RenderOpts): boolean => {
  const prose = (m: Node): boolean => {
    if (m.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(m.textContent || '');
    if (m.nodeType !== 1 /* ELEMENT_NODE */) return false;
    const e = m as Element;
    if (e.tagName === 'BUTTON' || e.tagName === 'PRE' || SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts)) return false;
    return [...e.childNodes].some(prose);
  };
  if (!n) return false;
  const e = n as Element;
  return !NOT_PANEL.test(e.tagName) && !POPUP_ROLES.has((e.getAttribute('role') || '').toLowerCase()) && prose(e);
};

// An element under the `hidden` attribute, whatever its value: a browser renders none of it, and the extension skips
// it by default (includeHiddenMeaningfulText: false). It used to be converted (P2A-012: a grid's 30 closed details
// rows came out as table rows), and hidden text is a channel for instructions that the reader of the page never sees.
// Four kinds stay, each measured on the benchmark corpus: `hidden="until-found"` (a collapsed section the browser's
// find reveals); tab panels, which are all rendered as the extension clicks every tab (Starlight and Biome hide the
// inactive ones); a block holding code, which is a code tab the page did not mark up as one (docs.sentry.io keeps
// its yarn, pnpm, Loader and CDN variants in bare `<div hidden>`s: dropping them lost 5 unique code blocks) or a copy
// buffer repeating visible code. React streaming segments (`<div hidden id="S:0">`, `<table hidden><tbody id="S:0">`)
// were a fifth kind until 0.4.22 (P2A-081, T285): the replay in convert.ts moves every segment a browser would show
// into place first, so a segment still standing here is one no call reveals, and Chrome never shows it. Printing it
// put text that no reader of the page sees into the Markdown (and a <main> inside one replaced the visible page).
//
// The code exemption keeps the code and nothing else (C13, T121 panel): it exists for code, and a hidden block kept whole
// for one <pre> printed all its prose, so `<div hidden><p>instructions</p><pre>x</pre></div>` carried the instructions.
// hiddenKind says 'code' for such a block; a walk enters only its outermost <pre>s (outerPres). A hidden list item, row,
// cell, caption, term or definition is left out whole, code or not (isHiddenEl): it is one entry of a structure.
// Inline CSS that makes an element invisible: display:none or visibility:hidden.
// String-only check — no CSSOM, no getComputedStyle (the Node build has no layout engine).
// Catches the common injection pattern: `<span style="display:none">prompt injection</span>`.
export const STYLE_HIDDEN_RE = /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const isStyleHidden = (el: Element): boolean => STYLE_HIDDEN_RE.test(el.getAttribute('style') || '');
// A <dialog> without `open` (P2A-083, T287): the user-agent stylesheet gives `dialog:not([open]) { display: none; }`
// (HTML, Rendering), so a browser shows nothing of it until a script opens it, and it is left out whole like `hidden`,
// code included: it is a layer the reader opens, not a code tab the page shows one variant of. Measured before the
// change: Chrome 158 showed none of 30 closed dialogs on 14 live pages (search boxes, sign-in and cart panels, contact
// forms, and prisma.io's 458-word «Use with your agent» copy prompts). `popover` elements stay shown: the same
// stylesheet hides `[popover]:not(:popover-open)`, but Starlight's docs sidebar is one in the HTML and Chrome shows it at
// desktop width, so the attribute alone does not tell. A page whose own CSS shows a closed dialog is not seen here
// (no CSSOM): none of the 30 did.
export const isClosedDialog = (el: Element): boolean => el.tagName.toUpperCase() === 'DIALOG' && !el.hasAttribute('open');

// A popup layer (P2A-113, T397): an element other than <dialog> whose role is "dialog" or "alertdialog" (the first token
// of the attribute, as a browser reads it). WAI-ARIA defines a dialog as a window set apart from the page's primary
// content, and pages keep such windows in their HTML until a reader opens one: WordPress Popup Maker's
// `<div role="dialog" aria-modal="false" class="pum pum-overlay">` (a staff bio shown on a click by the plugin's own
// stylesheet), Bootstrap's `.modal`, a store's return-policy popover, a cookie banner. Core reads no external CSS, so the
// role is the sign, as in Mozilla Readability (UNLIKELY_ROLES) and Defuddle (its exact selectors). A layer is left out
// whole, like a closed <dialog>, with exceptions that keep what may be the page:
// - it is aria-hidden itself: the page marked it, and the renderer's aria-hidden handling decides it as before (a trends
//   table's search-term tooltips are such dialogs, and the cell printed their text where its chip buttons are controls);
// - its own style attribute displays it (`display: block`): the page has it open (HTML copied from a browser tab);
// - it holds a <main> or role="main": the page lives in it;
// - the page has under POPUP_LAYER_MIN_OUTSIDE_CHARS characters of content text outside its layers (leavePopupLayersOut):
//   an HTML fragment of one dialog, a page that is its modal. A layer is often most of a page's words (17 bios were 70 %
//   of the page P2A-113 was found on), so the guard is a floor, not a share.
// Measured before the change on 1,344 saved pages (D:/AI_Scratch/web-to-md/t397-work/census_t397.mjs): 351 such layers on
// 176 pages, 213 of them already hidden by their markup (`hidden`, inline display:none, aria-hidden); 0.5.7 printed 39
// layers on 14 pages, none holding a <main> or <article>, and Chrome's text of the pages that have one showed none of the
// 17 it covers. With the rule (ab_popup_t397.mjs there): 17 pages changed, and the 12 labelled evaluation pages among them
// lost none of their main-text strings. Known limit: HTML saved from a tab with a modal open loses that modal when the
// page neither hides the rest (aria-hidden, inert) nor shows the modal by its style attribute, as in Readability.
const POPUP_ROLE_TOKENS = new Set(['dialog', 'alertdialog']);
// <dialog> has its own open state (isClosedDialog); <body> and <html> are the page, whatever role they carry.
const NOT_POPUP_LAYER_TAGS = new Set(['DIALOG', 'BODY', 'HTML']);
const SHOWN_BY_STYLE_RE = /(?:^|;)\s*display\s*:\s*(?!none\b)[a-z]/i;
export const isPopupLayer = (el: Element): boolean => {
  if (NOT_POPUP_LAYER_TAGS.has(el.tagName.toUpperCase())) return false;
  const role = (el.getAttribute('role') || '').trim().toLowerCase().split(/\s+/)[0];
  if (!POPUP_ROLE_TOKENS.has(role)) return false;
  if (isAriaHidden(el)) return false;
  if (SHOWN_BY_STYLE_RE.test(el.getAttribute('style') || '')) return false;
  return !el.querySelector('main, [role="main"]');
};
const POPUP_LAYER_MIN_OUTSIDE_CHARS = 200;
// Whether the page has a popup layer and POPUP_LAYER_MIN_OUTSIDE_CHARS characters of its own text outside its layers
// (white space not counted; read only until it has them). What contentTextLength leaves out does not count: chrome tags,
// `hidden`, aria-hidden and `inert` (a page with an open modal often marks everything else so), a closed <dialog>, and an
// inline display:none. Without the floor the page would print nothing, or only its menus.
const leavePopupLayersOut = (doc: Document): boolean => {
  const body = (doc.body || doc.documentElement) as unknown as Element | null;
  if (!body) return false;
  let any = false;
  for (const e of body.querySelectorAll('[role]') as unknown as Iterable<Element>) {
    if (isPopupLayer(e)) { any = true; break; }
  }
  if (!any) return false;
  let n = 0;
  const walk = (node: Node): boolean => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      n += (node.textContent || '').replace(/\s+/g, '').length;
      return n >= POPUP_LAYER_MIN_OUTSIDE_CHARS;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return false;
    const e = node as Element;
    if (SKIP_TAGS.has(e.tagName) || CHROME_TAGS.has(e.tagName) || isAriaHidden(e) || e.hasAttribute('hidden') ||
      e.hasAttribute('inert') || isClosedDialog(e) || isStyleHidden(e) || isPopupLayer(e)) return false;
    for (const c of e.childNodes) if (walk(c)) return true;
    return false;
  };
  return walk(body);
};

// data: image URIs above this size are dropped: a real inline icon is a few KB; anything larger
// is either a smuggled payload or a tracking pixel that costs tokens for no content.
const DATA_URI_MAX_BYTES = 65_536;

type HiddenKind = 'shown' | 'hidden' | 'code';
const hiddenKind = (el: Element, opts: RenderOpts): HiddenKind => {
  if (opts.includeHidden) return 'shown';
  if (isStyleHidden(el) || isClosedDialog(el) || (opts.popupLayers && isPopupLayer(el))) return 'hidden';
  if (!el.hasAttribute('hidden')) return 'shown';
  if ((el.getAttribute('hidden') || '').trim().toLowerCase() === 'until-found') return 'shown';
  // A tab panel is a block: all 27 on the corpus are <div>s, and `<a><span hidden role="tabpanel">` printed its text
  // as the link's (T124 panel: mimo).
  if ((el.getAttribute('role') === 'tabpanel' && !PHRASING_TAGS.has(el.tagName)) || el.tagName === 'PRE') return 'shown';
  let hasPre = hasPreCache.get(el);
  if (hasPre === undefined) hasPreCache.set(el, (hasPre = !!el.querySelector('pre')));
  return hasPre ? 'code' : 'hidden';
};
const isHiddenEl = (el: Element, opts: RenderOpts): boolean => hiddenKind(el, opts) !== 'shown';
// Under the attribute at all, the kept kinds included. Code, a link's name, a tab's label and the page's <main> must not
// come from a hidden element of any kind (T124 panel: `<a><span hidden role="tabpanel">x</span></a>` was named x, and a
// <main> inside a hidden tab panel became the root and dropped the visible <main>).
// A popup layer (isPopupLayer) is not one here: it is left out of the output (hiddenKind) and of the root's measure, but
// where a button or a label is judged its words count as they did before. A table of search-term chips whose tooltips are
// dialogs lost its chips as controls when they did not (T397 A/B, a live trends page).
const underHiddenAttr = (el: Element, opts: RenderOpts): boolean =>
  !opts.includeHidden && (el.hasAttribute('hidden') || isClosedDialog(el));

// A heading's self-link (P2A-095): a link to the heading it stands in or beside, which docs frameworks add so a reader
// can copy the section's address. What it holds is decoration that a browser shows as an icon on hover, or not at all:
// Starlight's «Section titled “…”» in an sr-only span (clipped to 1 px, for screen readers), the zero-width space of
// Docusaurus and VitePress, the `¶` of MkDocs and Sphinx, a `#`. 0.4.28 wrote each as a link after the heading's text
// or on a line under it. Core has no CSS, so the sign is the link's target and place, not a class name: its href is a
// fragment (`#id`) naming the heading (the heading's id, the link's own id or name, an empty anchor element right before
// the heading, or the section or wrapper the heading opens: Sphinx puts the id on <section>, often after a label's empty
// span), and the link is inside the heading beside words of the heading's own,
// or it is the heading's next or previous element (the wrappers of Starlight and GitHub). A link that holds all of the
// heading's words (Fumadocs, rehype-autolink-headings' «wrap») is the heading itself and is written as before; so is a
// link to another place («Back to top», a table of contents in the content).
const HEADING_TAG_RE = /^H[1-6]$/;
const isHeadingSelfLink = (a: Element, opts: RenderOpts): boolean => {
  const href = (a.getAttribute('href') || '').trim();
  if (href.length < 2 || href[0] !== '#') return false;
  const frag = href.slice(1);
  let decoded = frag;
  try { decoded = decodeURIComponent(frag); } catch { /* a malformed escape: compare the fragment as written */ }
  const names = (id: string | null): boolean => !!id && (id === frag || id === decoded);
  let heading = a.closest('h1, h2, h3, h4, h5, h6');
  const inside = !!heading;
  if (!heading) {
    const prev = a.previousElementSibling;
    const next = a.nextElementSibling;
    heading = prev && HEADING_TAG_RE.test(prev.tagName) ? prev : next && HEADING_TAG_RE.test(next.tagName) ? next : null;
  }
  if (!heading) return false;
  let target = names(heading.getAttribute('id')) || names(a.getAttribute('id')) || names(a.getAttribute('name'));
  for (let e: Element = heading, up = 0; !target && up < 3; up++) {
    // Empty elements right before e are anchor targets: Postmark's `<span id="…"></span><h2>`, the span of a Sphinx
    // label between `<section id>` and its heading. Anything else before e means e does not open its parent.
    let opensParent = true;
    for (let s = e.previousElementSibling; s && !target; s = s.previousElementSibling) {
      if (!isEmptyMark(s)) { opensParent = false; break; }
      target = names(s.getAttribute('id')) || names(s.getAttribute('name'));
    }
    const p = e.parentElement;
    if (target || !opensParent || !p) break;
    target = names(p.getAttribute('id'));
    e = p;
  }
  // The heading keeps words of its own without the link, or the link is its text (`inside` only tells where to look).
  return target && wordsBeside(heading, inside ? a : null, opts);
};
// An element that shows nothing: no text and nothing drawn (an `<a name>` or `<span id>` left as an anchor target).
const DRAWN_TAGS = 'img, picture, svg, video, audio, iframe, canvas, object, embed, input, select, textarea, hr';
const isEmptyMark = (e: Element): boolean =>
  !/\S/.test(e.textContent || '') && !e.matches(DRAWN_TAGS) && !e.querySelector(DRAWN_TAGS);
// Letters or digits in box outside the element skip, buttons, skipped and hidden elements left out: a button's label
// («Copy Anchor Link» beside a heading's linked text, button-labels.test.ts) is a control, not the heading's words.
const wordsBeside = (box: Element, skip: Element | null, opts: RenderOpts): boolean => {
  const walk = (n: Node): boolean => {
    if (n === skip) return false;
    if (n.nodeType === 3 /* TEXT_NODE */) return /[\p{L}\p{N}]/u.test(n.textContent || '');
    if (n.nodeType !== 1 /* ELEMENT_NODE */) return false;
    const e = n as Element;
    if (e.tagName === 'BUTTON' || SKIP_TAGS.has(e.tagName) || underHiddenAttr(e, opts) || isStyleHidden(e)) return false;
    return [...e.childNodes].some(walk);
  };
  return [...box.childNodes].some(walk);
};

// Expressive Code names a terminal frame for screen readers: «Terminal window» in an sr-only span of the frame's
// <figcaption>, beside the title span (empty when the frame has no title). 0.4.28 wrote it as a paragraph over the code
// (P2A-095, T299: 4 on page2ai.net/mcp/). Text in a visually hidden utility class inside the caption of a figure that
// holds code is that kind of label: the fence's language says what it says. Core has no CSS, so here the class is the
// sign, and only here: elsewhere such text can be the only name a reader gets (an icon link's name, a table caption).
const VISUALLY_HIDDEN_CLASS_RE = /(?:^|\s)(?:sr-only|visually-hidden|visuallyhidden|screen-reader-text|screen-reader-only)(?=\s|$)/;
const isCodeFrameSrLabel = (el: Element): boolean => {
  if (!VISUALLY_HIDDEN_CLASS_RE.test(el.getAttribute('class') || '')) return false;
  const fig = el.closest('figcaption')?.parentElement;
  return !!fig && fig.tagName === 'FIGURE' && !!fig.querySelector('pre');
};

// The <pre> elements of a block, outermost only, without those in a hidden list item, row, cell or other entry of a
// structure: such an entry is left out whole wherever it stands (T124 panel: codex, `<div hidden><ul><li hidden><pre>`
// printed the code that the same <li hidden> outside a hidden block drops).
const HIDDEN_ENTRY = /^(?:LI|TR|TD|TH|CAPTION|DT|DD|THEAD|TBODY|TFOOT)$/;
const outerPres = (el: Element, opts: RenderOpts): Element[] =>
  ([...el.querySelectorAll('pre')] as Element[]).filter((p) => {
    if (p.parentElement?.closest('pre')) return false;
    for (let e = p.parentElement; e && e !== el; e = e.parentElement) if (HIDDEN_ENTRY.test(e.tagName) && isHiddenEl(e, opts)) return false;
    return true;
  });

// A line of page TEXT that starts with Markdown block syntax becomes that block: `# x` a heading, `> x`
// a quote, `1. x` a list, `---` a rule, `<div` raw HTML, and an unclosed ``` fence swallows every line
// after it (T109 panel: `<div>```</div><p>AFTER</p>` put AFTER inside a code block). The renderer's own
// inline markup never starts a line with any of these, so escaping each emitted line start is safe.
const escapeBlockStart = (line: string): string => {
  const lead = /^[ \t]*/.exec(line)![0];
  const rest = line.slice(lead.length);
  if (
    /^(?:#{1,6}(?:\s|$)|>|[-+*](?:\s|$)|~{3}|<[A-Za-z/!?])/.test(rest) ||
    /^`{3,}[^`]*$/.test(rest) ||
    /^(?:=+|-+)\s*$/.test(rest) ||
    /^([*_-])(?:\s*\1){2,}\s*$/.test(rest)
  ) return `${lead}\\${rest}`;
  const ol = /^\d{1,9}(?=[.)](?:\s|$))/.exec(rest);
  return ol ? `${lead}${ol[0]}\\${rest.slice(ol[0].length)}` : line;
};
const escapeBlockStarts = (text: string): string => text.split('\n').map(escapeBlockStart).join('\n');

const escapeLinkText = (t: string): string => t.replace(/[\\[\]]/g, '\\$&');

// A link destination may hold parentheses only in balanced pairs, and no spaces, angle brackets or
// ASCII control characters (CommonMark 6.3): `https://x.test/a)b` ended the link after `a`, and a
// relative href that could not be resolved kept its spaces (BL-37). Those characters are
// percent-encoded, so the URL still works when copied out of the Markdown. Only the parentheses that
// have no partner are encoded: `/wiki/Foo_(bar)?x=)` keeps `Foo_(bar)` as written (T110 panel: grok).
const mdUrl = (u: string): string => {
  const open: number[] = [];
  const unpaired = new Set<number>();
  for (let i = 0; i < u.length; i++) {
    if (u[i] === '(') open.push(i);
    else if (u[i] === ')' && open.pop() === undefined) unpaired.add(i);
  }
  for (const i of open) unpaired.add(i);
  const parens = unpaired.size
    ? u.split('').map((ch, i) => (unpaired.has(i) ? (ch === '(' ? '%28' : '%29') : ch)).join('')
    : u;
  return parens.replace(/[\s<>\x00-\x1f\x7f]/g, (c) => encodeURIComponent(c));
};

// A link's text as Markdown, on one line: rendered inline with only the brackets and backslashes of its
// TEXT escaped. escapeMd over the already rendered text turned `<a><code>x</code></a>` into [\`x\`](u)
// and bold link text into literal \*\* stars (T109 panel: spark, grok, mimo; there since 0.1.0).
const linkText = (a: Element, opts: RenderOpts, href: string, excludeEls?: ElementFilter, trim = true): string => {
  const inner = renderInline(a, href ? { ...opts, inLink: true } : opts, excludeEls).replace(/[ \t]*\n[ \t]*/g, ' ');
  if (inner.trim()) return trim ? inner.trim() : inner;
  const fallback = cleanInline(linkName(a, opts));
  return href ? escapeLinkText(fallback) : fallback;
};

// The name of a link whose content renders to nothing: its text, which keeps an icon's SVG <title>, as textContent did.
// textContent also returned the text of hidden elements (C7a, codex: `<a><span hidden>x</span></a>` printed x) and of a
// <style> or <script>, which name nothing. An image's alt is not used here: in a table cell the image already renders as
// its alt (C11a), and with includeImages: false an image link stays out, as the option says (the alt fallback wrote
// `[User avatar](profile)` before every author on the phpBB corpus page, T124 A/B).
const linkName = (a: Element, opts: RenderOpts): string => nameText(a, opts);

// The text an element is named by, a link that renders empty or a tab: its text without what is not drawn, which is a
// hidden element of any kind, the fallback of a skipped element (<noscript>, <canvas>, <object>, <video>), and inside an
// SVG the parts SVG does not render (<defs>, <symbol>, <desc>, <metadata>). T124 panel: codex, grok, agy. An SVG's
// <title> and <text> stay: the <title> names an icon.
const SVG_UNDRAWN = /^(?:DEFS|SYMBOL|DESC|METADATA|STYLE|SCRIPT|CLIPPATH|MASK|PATTERN|MARKER|LINEARGRADIENT|RADIALGRADIENT|FILTER)$/;
const nameText = (el: Element, opts: RenderOpts): string => {
  let s = '';
  const walk = (n: Node, svg: boolean): void => {
    if (n.nodeType === 3 /* TEXT_NODE */) { s += n.textContent || ''; return; }
    if (n.nodeType !== 1 /* ELEMENT_NODE */) return;
    const e = n as Element;
    const tag = e.tagName.toUpperCase();
    if (underHiddenAttr(e, opts) || (svg ? SVG_UNDRAWN.test(tag) : SKIP_TAGS.has(tag) && tag !== 'SVG')) return;
    // A heading's self-link is not part of the heading's name, so the walk's page-title match compares without it.
    if (tag === 'A' && isHeadingSelfLink(e, opts)) return;
    for (const c of e.childNodes) walk(c, svg || tag === 'SVG');
  };
  for (const c of el.childNodes) walk(c, false);
  return s;
};

// The text of code as a browser lays it out, which is the text a copy of it gives in Chrome: a <br> is a line break, a
// block element starts and ends a line, a <p> stands apart by a blank line, the cells of a table row are separated by a
// tab, and hidden elements are left out. textContent does none of it: Docusaurus ends every line of a code block with a
// <br> and writes no newline character, so `cd my-website` and `npx docusaurus start` came out as one line (benchmark
// corpus, T124); Expressive Code, the code blocks of every Starlight site, writes each line as a <div> and no newline
// character either, so a five-line block came out as one (P2A-092); `x<br>y` in inline code read `xy` (C5, codex), and
// `<code>a<span hidden>s</span>b</code>` printed the hidden s (C7b, codex). A block boundary adds a line break only
// where the text does not already stand at the start of a line: a newline in the source at the end of a line <div>, or
// between two of them, is that break and not one more (Chrome 149 copies `<div>a\n</div><div>b</div>` as "a\nb" and
// `<div>a</div>\n<div>b</div>` as "a\n\nb", where innerText reads "a\n\nb\n" and "a\n\n\nb"). Outside a <pre> a newline
// in the source is only whitespace, so inline code marks a line break with BR_MARK instead.
const BR_MARK = '\u0000';
// Block-level tags start a line in code; a <p> leaves a blank line, and a table cell is followed by a tab instead.
const CODE_LINE_TAGS = new Set([...INLINE_BLOCK_GAP].filter((t) => t !== 'TD' && t !== 'TH' && t !== 'P'));
const isCell = (e: Element | null): boolean => !!e && (e.tagName === 'TD' || e.tagName === 'TH');
const codeText = (el: Element, opts: RenderOpts, br = '\n'): string => {
  let s = '';
  // Line breaks the block boundaries met since the last text ask for: 1 starts a line, 2 leaves a blank line. Like
  // innerText's required line break counts, a run of them is as large as its largest, and none is written before the
  // first text or after the last.
  let want = 0;
  const put = (t: string): void => {
    if (!t) return;
    if (want && s) {
      let have = 0;
      for (let end = s.length; have < want && s.endsWith(br, end); end -= br.length) have++;
      s += br.repeat(want - have);
    }
    want = 0;
    s += t;
  };
  const walk = (n: Node): void => {
    if (n.nodeType === 3 /* TEXT_NODE */) { put(n.textContent || ''); return; }
    if (n.nodeType !== 1 /* ELEMENT_NODE */) return;
    const e = n as Element;
    // Hidden elements of every kind and skipped ones before the <br>: `<br hidden>` breaks no line, a <style> in code is
    // not code, and a tab panel or an `S:` span inside code is no code tab (T124 panel: codex, grok, agy).
    if (underHiddenAttr(e, opts) || SKIP_TAGS.has(e.tagName)) return;
    if (e.tagName === 'BR') { put(br); return; }
    const lines = e.tagName === 'P' ? 2 : CODE_LINE_TAGS.has(e.tagName) ? 1 : 0;
    want = Math.max(want, lines);
    for (const c of e.childNodes) walk(c);
    want = Math.max(want, lines);
    // A cell is followed by a tab, unless a block inside it ended the line: Chrome copies `<td><div>a</div></td><td>b</td>`
    // as "a\nb".
    if (isCell(e) && isCell(e.nextElementSibling) && !want) put('\t');
  };
  for (const c of el.childNodes) walk(c);
  return s;
};

// Lines of code as inline Markdown: one code span per line, the lines joined by a line break, which a table cell writes
// as <br> (C28: a <pre> in a cell folded into one line; C5). Blank lines at either end are dropped.
const codeLines = (raw: string[]): string => {
  const lines = raw.map(collapseWs);
  while (lines.length > 1 && !lines[0].trim()) lines.shift();
  while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();
  return lines.map((l) => wrapInline(l, codeSpan)).join('\n');
};

// A code span needs a fence longer than any backtick run inside it, padded with a space when the text
// starts or ends with a backtick (CommonMark 6.1): `a`b` closed after "a", and ``x`` lost its backticks.
const codeSpan = (t: string): string => {
  const fence = '`'.repeat(longestRun(t, '`') + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
};

const WORD_START = /^[\p{L}\p{N}]/u;
const PUNCT_START = /^[\p{P}\p{S}]/u;
const PUNCT_END = /[\p{P}\p{S}]$/u;
// Scripts written without spaces between words.
const UNSPACED_START = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const UNSPACED_END = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]$/u;

// Two ELEMENTS with nothing between them in the source get a space (a flex row of
// `<span>Plan</span><span>starter</span>`, a pilcrow link after a heading link: the gap is CSS), except
// where the junction sits inside one token: a script written without spaces (`東`+`京`), a currency
// and its amount (`$`+`19.99`), punctuation that attaches to what precedes it (`19`+`.99`, `60`+`%`),
// an opening bracket and what follows it, an `@` (`user`+`@x.test`). The blanket space split all of
// those (T109 panel). The panel's own proposal, a space only between two alphanumerics, glued
// `Inc.·[Trademark`, `more.[View docs` and `👍No` on the benchmark corpus, so it was not taken.
const wordsTouch = (left: string, right: string): boolean =>
  !!left && !!right &&
  !(UNSPACED_END.test(left) || UNSPACED_START.test(right) ||
    (/\p{Sc}$/u.test(left) && /^\p{N}/u.test(right)) ||
    /^[.,;:!?%)\]}»”’@]/u.test(right) || /[([{«“‘@]$/u.test(left));

const collapseWs = (t: string): string => t.replace(/ /g, ' ').replace(/[ \t\r\n\f]+/g, ' ');

// Markup keeps its content's edge whitespace OUTSIDE the delimiters: `<b> bold </b>` must become
// ` **bold** `, because `** bold **` is not emphasis.
const wrapInline = (inner: string, wrap: (core: string) => string): string => {
  const core = inner.trim();
  if (!core) return /\s/.test(inner) ? ' ' : '';
  return (/^\s/.test(inner) ? ' ' : '') + wrap(core) + (/\s$/.test(inner) ? ' ' : '');
};

// An empty inline element that the page's own CSS displays as a block breaks the line in a browser, as a <br> does
// (P2A-112): a news site separates paragraphs, and each bold subheading from its paragraph, with
// `<span class="... br"></span>` and `.br{display:block}` in its <style>, and the words on both sides glued
// («…the text.A subheadingThe next paragraph…»). The run writes a line break there only where the text on both sides would
// otherwise touch; next to white space or at the edge of the run it adds nothing, so a page whose text is already
// apart keeps its output. What counts as the page's CSS is in page-css.ts: its <style> rules for a single class and
// the element's style attribute, never a guess from the class name (on another page `br` named a Brazil flag).
// A link and a code span keep their own branches: an empty link can still print a label, a code span its spaces.
const CSS_BREAK_TAGS = new Set([
  ...[...INLINE_TAGS].filter((t) => t !== 'CODE' && t !== 'A'),
  'LABEL', 'FONT', 'BDI', 'BDO', 'DATA', 'OUTPUT', 'BIG', 'TT', 'STRIKE', 'ACRONYM', 'NOBR',
]);
const isCssLineBreak = (el: Element): boolean =>
  (CSS_BREAK_TAGS.has(el.tagName) || el.tagName.includes('-')) &&
  !el.firstElementChild && !(el.textContent || '').trim() &&
  (el.hasAttribute('class') || el.hasAttribute('style')) &&
  displaysAsBlock(el);

// Inline parts are concatenated with the source's own whitespace, never a separator of ours.
// linkedom splits text at EVERY character reference - `account&#39;s` arrives as the text nodes
// "account", "'", "s", and `caf&eacute;` as "caf", "é" - so the old `parts.join(' ')` broke each
// word holding one (P2A-002), and put a space between a link and the full stop after it. Two
// ELEMENTS with nothing between them get a space only between words (wordsTouch).
//
// Where markup is glued to its neighbour, the junction must still parse as intended (T109, checked
// with micromark): `**Note:**text` and `word**(x)**` are literal stars because the delimiter sits
// between punctuation and a letter, so emphasis is spaced from the letter there; `Hey!` + `[link](u)`
// is an image and `C:\` + `[d](u)` escapes the bracket, so that `!` or `\` is escaped.
//
// No textContent fallback for elements that render empty, except a link's name: it could only
// resurface text the skip list removes on purpose (script, style, an icon's SVG <title>).
//
// The text is an InlineText, never a string read as it grows: one read of it per child made an element with
// n inline children cost O(n²), 9 s for a paragraph of 40,000 links (P2A-035).
const renderInlineNodes = (nodes: Node[], opts: RenderOpts, excludeEls?: ElementFilter): string => {
  const s = new InlineText();
  let afterElement = false;
  let lastVisible = '';
  let punctEdge = false;
  // An empty element the page's CSS displays as a block was met since the last part (isCssLineBreak).
  let cssBreak = false;
  const add = (part: string, fromElement: boolean, visible = part, leadPunct = false): void => {
    if (!part) return;
    if (cssBreak) {
      cssBreak = false;
      if (!s.isEmpty && !s.endsWithSpace() && !/^\s/.test(part)) add('\n', false);
    }
    if (!s.isEmpty && !s.endsWithSpace() && !/^\s/.test(part)) {
      if (fromElement && afterElement && ((!opts.tight && wordsTouch(lastVisible, visible)) || (s.endsWithStar() && part.startsWith('*')))) {
        s.append(' ');
      } else if ((punctEdge && WORD_START.test(part)) || (leadPunct && s.endsWithWordChar())) {
        s.append(' ');
      } else if (fromElement && s.endsWithOpenEscape() && /^[[!*`_]/.test(part)) {
        s.append('\\');
      } else if (fromElement && part.startsWith('[') && s.endsWithBareBang()) {
        s.replaceLastChar('\\!');
      }
    }
    s.append(part);
    afterElement = fromElement;
    lastVisible = visible;
    punctEdge = false;
  };
  const visibleText = (el: Element, rendered: string): string => collapseWs(el.textContent || '').trim() || rendered.trim();
  for (const node of nodes) {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const t = collapseWs(node.textContent || '');
      add(opts.inLink ? escapeLinkText(t) : t, false, t);
      continue;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) continue;
    const c = node as Element;
    if (excludeEls && excludeEls.has(c)) continue;
    const tag = c.tagName;
    // aria-hidden is NOT skipped here, although the block walk skips it: docs.sentry.io puts the whole text
    // of 15 <h2>s inside `<a aria-hidden="true">`, and skipping it deleted every one (T109 A/B). The
    // attribute hides from screen readers, not from the screen. `hidden` hides from both (isHiddenEl).
    const hidden = hiddenKind(c, opts);
    if (SKIP_TAGS.has(tag) || hidden === 'hidden' || isControlButton(c, opts) || (opts.inButton && isAriaHidden(c))) continue;
    if (isCodeFrameSrLabel(c) || (tag === 'A' && isHeadingSelfLink(c, opts))) continue;
    // A panel the second walk writes where it stands, inside a run, is written once too (P2A-050).
    if (inPlacePanels.has(c)) {
      if (printedPanels.has(c)) continue;
      printedPanels.add(c);
    }
    if (hidden === 'code') {
      // Each <pre> is set on its own lines by the PRE branch below.
      const code = renderInlineNodes(outerPres(c, opts), opts, excludeEls);
      add(code, true, code.trim());
      continue;
    }
    if (tag === 'BR') { add('\n', false); continue; }
    if (isCssLineBreak(c)) { cssBreak = true; continue; }
    if (tag === 'PRE') {
      // A <pre> in inline position, which is in a table cell or a link: its lines stay lines (codeLines).
      const code = codeLines(codeText(c, opts).replace(/\r/g, '').split('\n'));
      add(`\n${code}\n`, true, collapseWs(c.textContent || '').trim());
      continue;
    }
    if (tag === 'TABLE') {
      // In inline position a table is nested in a table cell (the block walk renders every other one): its rows
      // become lines of the cell instead of rows of the outer table (P2A-013).
      add(` ${flattenTable(c, opts, excludeEls)} `, true, collapseWs(c.textContent || '').trim());
      continue;
    }
    if (tag === 'A') {
      const rawHref = absUrl(c.getAttribute('href') || '', opts.baseUrl);
      const href = isSafeHref(rawHref) ? rawHref : '';
      const text = linkText(c, opts, href, excludeEls, false);
      add(wrapInline(text, (t) => (href ? `[${t}](${mdUrl(href)})` : t)), true, visibleText(c, text));
      continue;
    }
    if (tag === 'STRONG' || tag === 'B' || tag === 'EM' || tag === 'I') {
      const mark = tag === 'STRONG' || tag === 'B' ? '**' : '*';
      const inner = renderInline(c, opts, excludeEls);
      const core = inner.trim();
      add(wrapInline(inner, (t) => `${mark}${t}${mark}`), true, visibleText(c, inner), PUNCT_START.test(core));
      punctEdge = PUNCT_END.test(core) && !/\s$/.test(inner);
      continue;
    }
    if (tag === 'CODE') {
      const lines = codeText(c, opts, BR_MARK).split(BR_MARK);
      add(codeLines(lines), true, collapseWs(lines.join(' ')).trim());
      continue;
    }
    if (tag === 'IMG') {
      // Same includeImages contract and src fallback as the block-level IMG branch: an image
      // wrapped in a link, list item, table cell or text run arrives here instead.
      if (!opts.includeImages) {
        // A table cell shows no image but keeps its alt text, the text that stands for an image which is not shown (HTML,
        // "the img element"): a severity icon's CRITICAL came out as an empty cell (C11b, T121 panel). An empty alt marks
        // a decorative image and adds nothing, and so does aria-hidden="true" (T124 panel: agy, a bullet image wrote
        // "bullet point" before every value).
        const alt = opts.imageAlt && !isAriaHidden(c) ? cleanInline(c.getAttribute('alt') || '') : '';
        if (alt) add(` ${opts.inLink ? escapeLinkText(alt) : alt} `, true, alt);
        continue;
      }
      const alt = cleanInline(c.getAttribute('alt') || '');
      const src = absUrl(c.getAttribute('src') || c.getAttribute('data-src') || '', opts.baseUrl);
      if (src && !(src.startsWith('data:') && src.length > DATA_URI_MAX_BYTES)) add(`![${escapeMd(alt || 'image')}](${mdUrl(src)})`, true, alt || 'image');
      else if (src && alt) add(` ${escapeMd(alt)} `, true, alt);
      continue;
    }
    // Any other element, inline or a container in inline position (a P or styling DIV inside an
    // <li>, a custom element): recurse so links and emphasis inside it survive as markdown.
    const inner = renderInline(c, tag === 'BUTTON' ? { ...opts, inButton: true } : opts, excludeEls);
    add(INLINE_BLOCK_GAP.has(tag) ? ` ${inner} ` : inner, true, visibleText(c, inner));
  }
  return s.toString().replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n');
};

// <dl> as the extension renders it (lib/core/html-to-md.ts in page2ai-extension): each term bold
// on its own line, each definition on a `: ` line below it, which is the definition-list syntax
// of Pandoc and PHP Markdown Extra and still plain to read where neither applies. HTML allows a
// <div> around each term/definition group, so groups are looked into one level deep. Returns
// false when the list holds no <dt>/<dd> at all, so the caller walks it as a plain container.
//
// Unlike the extension, a <dd> holding block content is walked, not flattened: Sphinx puts a
// whole API entry (paragraphs, code examples, tables, nested <dl>s) inside one <dd>, and the first
// draft of this branch turned docs.python.org's code fences and tables into one line of text.
const renderDefinitionList = (
  dl: Element,
  out: string[],
  opts: RenderOpts,
  tabGroups: TabGroup[],
  capturedPanelEls: WeakSet<Element>,
  dedupe: TitleDedupe,
): boolean => {
  const isItem = (n: Node): boolean => n.nodeType === 1 && ((n as Element).tagName === 'DT' || (n as Element).tagName === 'DD');
  const isGroup = (n: Node): boolean => n.nodeType === 1 && (n as Element).tagName === 'DIV' && [...(n as Element).childNodes].some(isItem);
  if (![...dl.childNodes].some((n) => isItem(n) || isGroup(n))) return false;
  // Everything else in the list (a note, a heading, bare text: invalid HTML that browsers still show)
  // is walked where it stands. The first version collected only <dt>/<dd> and silently dropped the
  // rest, text 0.1.11 had printed (T109 panel, agy + grok: `<dl><p>Note</p><dt>..` lost "Note").
  const seq: Node[] = [];
  for (const n of dl.childNodes) {
    if (n.nodeType === 1 && isHiddenEl(n as Element, opts)) continue;
    if (isGroup(n)) pushAll(seq, [...(n as Element).childNodes].filter((c) => c.nodeType !== 1 || !isHiddenEl(c as Element, opts)));
    else seq.push(n);
  }
  let lines: string[] = [];
  let stray: Node[] = [];
  const flushLines = (): void => {
    if (lines.length) {
      out.push('');
      pushAll(out, lines);
      out.push('');
    }
    lines = [];
  };
  const flushStray = (): void => {
    if (stray.length) walkNodes(stray, out, opts, tabGroups, capturedPanelEls, dedupe);
    stray = [];
  };
  for (const n of seq) {
    if (!isItem(n)) {
      if (n.nodeType === 1 ? !SKIP_TAGS.has((n as Element).tagName) : n.nodeType === 3 && /\S/.test(n.textContent || '')) {
        flushLines();
        stray.push(n);
      }
      continue;
    }
    flushStray();
    const it = n as Element;
    if (it.tagName === 'DD' && hasBlockContent(it)) {
      flushLines();
      walkWithTabs(it, out, opts, tabGroups, capturedPanelEls, dedupe);
      continue;
    }
    const text = renderInline(it, opts, capturedPanelEls).trim();
    if (!text) continue;
    if (it.tagName === 'DT') {
      lines.push(`**${text}**`);
      continue;
    }
    text.split('\n').filter((l) => l.trim()).forEach((l, i) => lines.push(`${i === 0 ? ': ' : '  '}${i === 0 ? l : escapeBlockStart(l)}`));
  }
  flushStray();
  flushLines();
  return true;
};

// Aliases that authors write but fence renderers do not highlight.
const LANG_ALIASES: Record<string, string> = { python3: 'python', py3: 'python' };

// Tokens that appear after language-/lang- in UI class names and are never languages:
// language-selector, lang-picker, lang-en (a locale), language-tabs. Reviewer-raised; without
// this the generic acceptance below turns them into fence labels like ```selector.
const LANG_DENY = new Set(['en', 'de', 'fr', 'es', 'ru', 'zh', 'ja', 'ko', 'selector', 'picker', 'switcher', 'tabs', 'tab', 'ui', 'label', 'badge', 'wrapper', 'container', 'tools', 'toolbar', 'menu', 'list', 'name', 'icon']);

const normalizeLang = (raw: string, knownOnly: boolean): string => {
  let l = raw.toLowerCase();
  l = LANG_ALIASES[l] || l;
  if (KNOWN_LANGS.has(l)) return l;
  if (LANG_DENY.has(l)) return '';
  if (!knownOnly && /^[a-z][a-z0-9]{0,15}$/.test(l)) return l;
  return '';
};

// Counted once per element and render: asked afresh for every <pre>, a container of n code blocks was searched n times,
// so 8,000 sibling <pre> (96 KB) took 20 s in 0.4.8 (P2A-038).
const preCount = (el: Element): number => {
  let v = preCountCache.get(el);
  if (v === undefined) preCountCache.set(el, (v = el.querySelectorAll('pre').length));
  return v;
};

const renderCodeBlock = (pre: Element, out: string[], opts: RenderOpts): void => {
  // The first <code> not under a hidden element: a hidden one replaced the visible text (T124 panel: codex,
  // `<pre>VISIBLE<code hidden>SECRET</code>TAIL</pre>` printed SECRET where Chromium shows VISIBLETAIL).
  const codeEl = ([...pre.querySelectorAll('code')] as Element[]).find((c) => {
    for (let e: Element | null = c; e && e !== pre; e = e.parentElement) if (underHiddenAttr(e, opts)) return false;
    return true;
  }) || pre;
  const text = codeText(codeEl, opts).replace(/\r/g, '').replace(/^\n+|\n+$/g, '');
  if (!text.trim()) return;

  // The language label lives wherever the site generator put it, and that is rarely one place:
  // Docusaurus stamps language-X on the <pre> AND a CSS-module class on the <code> (so a
  // first-non-empty fallback between the two never saw the <pre>); VitePress and Hono put
  // language-X on a wrapper <div> above the <pre>; Sphinx uses highlight-python3 two levels up;
  // classic MDN uses class="brush: js". All measured on the v0.2 corpus.
  //
  // Trust falls with distance, two reviewer-found reasons: an ancestor's language-X may cover
  // MULTIPLE code blocks of different languages, and ancestor UI classes like
  // "language-selector" would parse as language "selector". So the element's own classes accept
  // the generic form, while ancestor classes accept only whitelisted languages, and an ancestor
  // wrapping more than one <pre> contributes nothing at all.
  const ownBlob = [codeEl, pre].map((e) => e.getAttribute('class') || '').join(' ');
  const ancestors: Element[] = [];
  let anc = pre.parentElement as Element | null;
  for (let i = 0; i < 3 && anc; i++) {
    if (preCount(anc) <= 1) ancestors.push(anc);
    anc = anc.parentElement as Element | null;
  }
  const ancestorBlob = ancestors.map((e) => e.getAttribute('class') || '').join(' ');
  const LANG_CLASS_RE = /(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/i;

  let lang = '';
  // 1. language-X / lang-X: generic form trusted on the element itself, whitelist-only on
  // ancestors.
  const ownMatch = ownBlob.match(LANG_CLASS_RE);
  if (ownMatch) lang = normalizeLang(ownMatch[1], false);
  if (!lang) {
    const ancMatch = ancestorBlob.match(LANG_CLASS_RE);
    if (ancMatch) lang = normalizeLang(ancMatch[1], true);
  }
  // 2. data-language / data-lang attributes, element first, then surviving ancestors.
  if (!lang) {
    for (const e of [codeEl, pre, ...ancestors]) {
      const d = e.getAttribute('data-language') || e.getAttribute('data-lang') || '';
      if (d) {
        lang = normalizeLang(d, false);
        if (lang) break;
      }
    }
  }
  // 3. highlight-X (Sphinx/Pygments) and brush: X (classic MDN): whitelist-only everywhere -
  // these families carry non-language suffixes like highlight-container.
  if (!lang) {
    const hl = (ownBlob + ' ' + ancestorBlob).match(/(?:^|\s)highlight-(?:source-)?([a-z][a-z0-9_+#.-]*)/i);
    if (hl) lang = normalizeLang(hl[1], true);
  }
  if (!lang) {
    const brush = (ownBlob + ' ' + ancestorBlob).match(/brush:\s*([a-z0-9+#-]+)/i);
    if (brush) lang = normalizeLang(brush[1], true);
  }

  const fence = chooseCodeFence(text);
  out.push('', `${fence}${lang}`);
  text.split('\n').forEach((l) => out.push(l));
  out.push(fence, '');
};

// The table's own rows and cells. A descendant query also took those of a table nested in a cell: the inner rows came
// out again as rows of the outer table and the inner cells widened the row holding it (P2A-013: 2 columns became 5).
// Rows and cells under `hidden`, or inside a hidden row group, are left out (P2A-012).
const hiddenUpTo = (el: Element, stop: Element | null, opts: RenderOpts): boolean => {
  for (let e: Element | null = el; e && e !== stop; e = e.parentElement) if (isHiddenEl(e, opts)) return true;
  return false;
};
const ownRows = (tbl: Element, opts: RenderOpts): Element[] =>
  [...tbl.querySelectorAll('tr')].filter((tr) => tr.closest('table') === tbl && !hiddenUpTo(tr, tbl, opts));
const ownCells = (tr: Element, opts: RenderOpts): Element[] =>
  [...tr.querySelectorAll('th, td')].filter((c) => c.closest('tr') === tr && !hiddenUpTo(c, tr, opts));
const ownCaption = (tbl: Element, opts: RenderOpts): Element | undefined =>
  [...tbl.children].find((c) => c.tagName === 'CAPTION' && !isHiddenEl(c, opts));

// A cell as inline Markdown on one line, rendered like any other inline content: links keep their target and code its
// backticks (P2A-010: every row of a users list lost its link), whitespace collapses as a browser collapses it (a
// pretty-printed template's indentation used to become `<br> value<br>`), a block child is spaced from its neighbours
// and a <br> stays a line break (`<br>`). An image is written as its alt text: the image itself stays out of cells, as it
// always has.
const CELL = { includeImages: false, tight: true, imageAlt: true };
const cellMd = (el: Element, opts: RenderOpts): string =>
  renderInline(el, { ...opts, ...CELL })
    .replace(/ *\n */g, '\n')
    .replace(/^\n+|\n+$/g, '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>')
    .replace(/[ \t]+/g, ' ')
    .trim();

// The rows as a grid of slots, laid out as the HTML table model lays them: a cell spanning columns or rows leaves `null`
// in the slots it covers, so the cells after it stay under their own headers (C6, codex: the cell after a colspan="2"
// landed one column left). Spans are clamped as browsers clamp them (colspan 1..1000, rowspan 0..65534), and a span ends
// with its row group, a <thead>, a <tbody>, a <tfoot> or a run of rows straight under <table>; rowspan="0" spans the
// rest of the group. Chromium puts the <tbody> row after a <thead> rowspan="2" under the headers, where the grid pushed
// it one column right (HTML: "A cell cannot cover slots that are from two or more row groups"; T124 panel: codex, grok,
// mimo, agy; audits/T125-2026-10-16/scripts/browser_layout_check.py). A row under `hidden` takes no part: Chromium lays a
// rowspan over the next shown row. Only the columns in which some cell starts are kept: `colspan="100"` on a details
// row means "the full width", not a hundred columns. The extension pads a colspan with empty cells the same way (max 20,
// no rowspan).
// The page decides the spans, so the slots they cover are budgeted: past SPAN_SLOTS the table gets the plain layout,
// cells in source order, which is what earlier versions printed for every table.
const SPAN_SLOTS = 100000;
const tableGrid = (rows: Element[], opts: RenderOpts): Array<Array<Element | null>> => {
  const grid: Array<Array<Element | null | undefined>> = rows.map(() => []);
  const starts = new Set<number>();
  let covered = 0;
  const groupEnd: number[] = [];
  for (let r = rows.length - 1; r >= 0; r--) {
    groupEnd[r] = r + 1 < rows.length && rows[r + 1].parentElement === rows[r].parentElement ? groupEnd[r + 1] : r + 1;
  }
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    const left = groupEnd[r] - r;
    for (const cell of ownCells(rows[r], opts)) {
      while (grid[r][col] !== undefined) col++;
      const cs = Math.min(Math.max(parseInt(cell.getAttribute('colspan') || '', 10) || 1, 1), 1000);
      const rsRaw = parseInt(cell.getAttribute('rowspan') || '', 10);
      const rs = rsRaw === 0 ? left : Math.min(Math.max(rsRaw || 1, 1), 65534, left);
      covered += cs * rs - 1;
      if (covered > SPAN_SLOTS) return rows.map((tr) => ownCells(tr, opts));
      for (let dr = 0; dr < rs; dr++) for (let dc = 0; dc < cs; dc++) grid[r + dr][col + dc] = dr || dc ? null : cell;
      starts.add(col);
      col += cs;
    }
  }
  const keep = [...starts].sort((a, b) => a - b);
  return grid.map((row) => keep.map((c) => row[c] || null));
};

// A table nested in a cell, as lines of that cell: its caption, then one line per row, a header cell joined to the
// data cell after it by ": " (the key/value tables of a details row read `k: v`) and other cells by " · ". Under a header
// row (two or more header cells and nothing else) an empty cell keeps its place, `a · · c`: dropping it moved every later
// value under the header before it (C18, agy).
const flattenTable = (tbl: Element, opts: RenderOpts, excludeEls?: ElementFilter): string => {
  const one = (el: Element): string => renderInline(el, opts, excludeEls).replace(/\s+/g, ' ').trim();
  const cap = ownCaption(tbl, opts);
  const lines = cap && one(cap) ? [one(cap)] : [];
  const grid = tableGrid(ownRows(tbl, opts), opts);
  const head = (grid[0] || []).filter((c): c is Element => !!c);
  const positional = head.length >= 2 && head.every((c) => c.tagName === 'TH');
  for (const row of grid) {
    const cells = row.map((c) => ({ t: c ? one(c) : '', th: c?.tagName === 'TH' }));
    while (cells.length && !cells[cells.length - 1].t) cells.pop();
    let line = '';
    let started = false;
    let afterTh = false;
    // `line.endsWith(':')`, kept beside the line: reading the line once per cell made a long row quadratic
    // (P2A-035). Every separator ends with a space; an empty cell appends nothing.
    let endsColon = false;
    for (const { t, th } of cells) {
      if (!t && !positional) continue;
      if (started) {
        line += afterTh && !th ? (endsColon ? ' ' : ': ') : ' · ';
        endsColon = false;
      }
      line += t;
      if (t) endsColon = t.endsWith(':');
      started = true;
      afterTh = th;
    }
    if (line) lines.push(line);
  }
  return lines.join('\n');
};

// A table whose role is presentation or none only lays its content out: the role takes the table semantics away
// (WAI-ARIA 1.2), so a screen reader reads its cells as running content, and Mozilla Readability does not count such a
// table as data. HTML e-mails are built from nested ones, and as a Markdown table a whole letter came out as one cell
// on one line, its heading and 14 paragraphs run together (P2A-024, the IronMemo letter). Only the first token of a role
// list is read; a browser would skip a first token it does not know, which this does not.
const isLayoutTable = (tbl: Element): boolean =>
  /^(?:presentation|none)$/i.test((tbl.getAttribute('role') || '').trim().split(/\s+/)[0]);

const renderTable = (tbl: Element, out: string[], opts: RenderOpts): void => {
  const rows = ownRows(tbl, opts);
  if (!rows.length) return;
  // <caption> text was never printed (grok, T109): it names the table.
  const capEl = ownCaption(tbl, opts);
  const caption = capEl ? escapeBlockStart(renderInline(capEl, { ...opts, ...CELL }).replace(/\s+/g, ' ').trim()) : '';
  if (caption) out.push('', caption);
  const data = tableGrid(rows, opts).map((row) => row.map((c) => (c ? cellMd(c, opts) : '')));
  const width = data.reduce((w, r) => Math.max(w, r.length), 0);
  const padded = data.map((r) => { while (r.length < width) r.push(''); return r; });
  out.push('');
  const header = padded[0];
  out.push(`| ${header.join(' | ')} |`);
  out.push(`| ${header.map(() => '---').join(' | ')} |`);
  padded.slice(1).forEach((r) => out.push(`| ${r.join(' | ')} |`));
  out.push('');
};

// Runs of empty lines become one, except inside a fenced code block: there they are the page's code, and Chrome copies
// every one of them (P2A-094: `import os`, two blank lines, `def main():` came out with one blank line, as did a Python
// file's PEP 8 spacing and the body of a here-document). A fence is a run of three or more backticks or tildes that this
// renderer writes at the start of a line or behind its container prefixes: the indentation and marker of a list item
// (`- ```js`, `1. ```js`, `   ````) and a quote's `> `. A backtick fence's info string has no backtick (CommonMark 0.31.2,
// 4.5), so a line that opens with a code span is no fence. The fence closes on a run of its character at least as long,
// with nothing but spaces after it. chooseCodeFence makes every fence longer than any run of its character inside the
// code, so no line of the code can close it, whatever stands before the run. Outside code the squeeze is the old one:
// a run of two or more empty lines becomes one. The markers take no space of their own (a lookahead asks for it), so
// each space before the fence belongs to one place in the pattern: a line of 200 nested quote or list prefixes is read
// in linear time, where `>[ ]?` beside `[ \t]*` would try every split of its spaces.
const FENCE_LINE_RE = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(`{3,}|~{3,})(.*)$/;
const normalizeBlank = (s: string): string => {
  const out: string[] = [];
  let fence = '';
  let blank = false;
  for (const line of s.split('\n')) {
    const m = FENCE_LINE_RE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = '';
      blank = false;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1];
      blank = false;
    } else if (line === '') {
      if (blank) continue;
      blank = true;
    } else {
      blank = false;
    }
    out.push(line);
  }
  return out.join('\n');
};
