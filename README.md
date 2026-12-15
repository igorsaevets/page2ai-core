# @page2ai/core

> Webpage-to-Markdown extraction engine for LLM context (ChatGPT, Claude, Gemini).
> The engine of the [`@page2ai/mcp` server](https://github.com/igorsaevets/page2ai-mcp). The
> [Page2AI Chrome & Firefox extensions](https://github.com/igorsaevets/page2ai-extension) run their own
> pipeline in the browser (see below).
> Preserves code blocks with language hints, tables, and reading structure.
> Zero telemetry, MIT-licensed.

Works in Node.js (via linkedom) and in browsers.

- **Node.js**: `htmlToMarkdown(html, opts)` or `fetchAndConvert(url, opts)` — zero external API calls, uses linkedom for parsing
- **Browser tab or Web Worker**: `import { htmlToMarkdown } from '@page2ai/core/html'` — the same converter with no network code and no Node.js built-in, so a bundler ships it as is and the HTML never leaves the page (the [online converter](https://page2ai.net/convert/?utm_source=page2ai-core&utm_medium=readme) runs it this way)
- **Browser, live page**: exports `BrowserAdapter` and the `PageAdapter` interface; the full extract pipeline lives in the extension repo (a migration is planned)
- **Zero data collection**: no telemetry, no analytics, no third-party calls
- **MIT** licensed

## Install

```bash
npm install @page2ai/core
```

## Quick start

```javascript
import { htmlToMarkdown, fetchAndConvert } from '@page2ai/core';

// From an HTML string
const html = `<article><h1>Hello</h1><p>World</p></article>`;
const { markdown, title, charCount } = htmlToMarkdown(html, {
  baseUrl: 'https://example.com/hello',
  includeFrontmatter: true,
});
console.log(markdown);

// From a URL
const result = await fetchAndConvert('https://docs.anthropic.com/en/api/messages', {
  timeoutMs: 15000,
});
console.log(result.markdown);
```

## API

### `htmlToMarkdown(html, opts?)`

Converts an HTML string to Markdown. Synchronous.

- `html` (string) — the HTML to parse: a whole document or a fragment (an HTMX partial, a template snippet, plain text)
- `opts.baseUrl` (string) — the page's address (default: `'about:blank'`): written as the frontmatter `source` and returned as `baseUrl`. Relative links, images and the canonical link resolve against it, or against the page's `<base href>` when it names one, as a browser does; a `<base href>` never replaces the page's address (since 0.5.4; 0.5.3 and earlier wrote the `<base href>` as `source` and returned it as `baseUrl`)
- `opts.profile` (string) — accepted, but **ignored by the Node build in this version**: `'dashboard'`, `'marketing'` and the rest produce the same output here. The profiles switch the browser extension's live-page pipeline (clicking tabs, waiting for lazy content), which the Node renderer does not run
- `opts.includeFrontmatter` (boolean) — emit YAML frontmatter block (default: `true`)
- `opts.includeImages` (boolean) — emit image links (default: `true`). Inside a table cell, a layout table's included, an image is written as its alt text either way, and an image with an empty alt or `aria-hidden="true"` adds nothing
- `opts.includeHidden` (boolean) — also convert content under the HTML `hidden` attribute and inside a `<dialog>` without `open` (a closed dialog: search boxes, sign-in panels, copy-prompt windows), which a browser does not show (default: `false`; closed dialogs since 0.4.23). Since 0.5.8 the same goes for a popup window that the page marks with `role="dialog"` or `role="alertdialog"` on an element other than `<dialog>` (a modal, a lightbox, a login form, a cookie banner, shown on a click by the page's own style sheet): it is left out unless it is `aria-hidden` itself, its own `style` attribute displays it, it holds a `<main>`, or the page has under 200 characters of its own text outside such windows (a fragment of one dialog, or a page whose open modal marks the rest `aria-hidden` or `inert`). A `popover` element is converted either way: its attribute alone does not tell whether the page shows it (a docs sidebar can be one). Tab panels and `hidden="until-found"` sections are converted either way (a React streaming segment is put in place by the replay described below; since 0.4.22 one that no call reveals stays out, as in a browser), and a hidden block that holds code contributes its code blocks and nothing else; past 200 levels of nesting (the depth cap) every hidden kind is left out with its content, with or without this option (text under `aria-hidden="true"` is not one of them: it is on screen, so it stays). Code, link names and tab labels never take text from a hidden element. A `<main>` under `hidden` or in a closed dialog is not taken as the page's main content while a visible one exists, and one inside a hidden tab panel or `until-found` section never is. The default is not a security boundary: those kept kinds are set by the page's own attributes, so a page can still put text a reader does not see into the output that way, and the converter reads no style sheet (an element a style sheet sets to `display: none`, or moves off screen, is converted; only an inline `style` with `display:none` or `visibility:hidden` hides it)

Returns `{ markdown, title, baseUrl, charCount, extractedAt }`; `baseUrl` is `opts.baseUrl`, the page's address. When nothing can be extracted the Markdown says so with `<!-- AI: page has no extractable body content -->` instead of coming back empty.

The same function is published alone as `@page2ai/core/html` (since 0.4.5). That entry imports only linkedom, css.escape and the renderer: no `fetch`, no undici, no `node:` module. Bundled for a browser tab or a Web Worker it gives the Markdown the package root gives in Node for the same HTML and options, and it loads nothing the HTML names: no script runs and no image, stylesheet or font is requested, because linkedom only parses.

```javascript
import { htmlToMarkdown } from '@page2ai/core/html';
const { markdown } = htmlToMarkdown(await file.text(), { baseUrl: 'https://example.com/page' });
```

### `fetchAndConvert(url, opts?)`

Fetches a URL and converts it to Markdown. Async.

- `url` (string) — the URL to fetch
- `opts.timeoutMs` (number) — abort after N ms (default: `15000`)
- `opts.userAgent` (string) — custom user agent (default since 0.4.32: `page2ai-core/<version> (+https://page2ai.net/fetcher/)`; before it the link went to this repository); robots.txt is read for the product tokens `Page2AI` and `page2ai-core` whatever user agent is sent
- `opts.acceptLanguage` (string) — the page request's `Accept-Language` (default since 0.4.32: `en-US,en;q=0.5`, Firefox's for an en-US install; `''` sends none). Node's fetch adds `Accept-Language: *` to a request that sets none, and some sites answer `*` in a language of their own choosing (Google's developer pages with a machine translation: Polish, Chinese, Thai and others). Since 0.5.3 nothing is sent for `''`, for robots.txt or for a certificate-chain download; before it these carried that `*`
- `opts.allowedPorts` (number[]) — ports the fetch may use, on the URL and on every redirect hop (default: any port, or the comma-separated list in `PAGE2AI_ALLOWED_PORTS`)
- `opts.extraBlockedIps` (string[]) — IP addresses or CIDR ranges refused besides the built-in ones below (default: none, or the comma-separated list in `PAGE2AI_EXTRA_BLOCKED_IPS`)
- `opts.signal` (AbortSignal) — stops the fetch the way the timeout does; `runWithFetchSignal(signal, fn)` makes a signal reach every fetch inside `fn` when code in between does not pass options along
- `opts.pdf` (boolean, 0.5.0) — read a PDF's text layer instead of refusing the PDF (default: off); see [PDFs](#pdfs). With it: `opts.maxPdfBytes` (default 32 MiB), `opts.pdfPages` (`"4"`, `"4-9"` or `"4-"`), `opts.maxPdfPages` (default 500), `opts.maxPdfChars` (default 2,000,000), `opts.pdfTimeoutMs` (default 20,000)
- ...all `htmlToMarkdown` options

The two lists and the variables only restrict: they cannot allow an address the guard refuses. They are meant for a server that fetches pages for other people (the hosted Page2AI MCP endpoint sets `PAGE2AI_ALLOWED_PORTS=80,443` and blocks its own public address). A value that does not parse makes every fetch fail rather than run without the rule.

Uses Node 18+ built-in `fetch()`. Follows redirects; passes the final URL to `htmlToMarkdown` as `baseUrl` unless overridden, so the result's `baseUrl` and the frontmatter's `source` name the address the fetch ended on, whatever `<base href>` the page carries. It requests only the URL you pass: no `<url>.md` twin, no `llms.txt`, and the Accept header is the one Firefox sends when it opens a page (`text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8`), so a docs platform that negotiates (Fumadocs, Mintlify, Vercel, Supabase, Stripe, the Claude docs) answers with the page a person sees, not its own Markdown copy, which can be older than the page. A URL whose path names a Markdown or text file (`.md`, `.markdown`, `.mdown`, `.mkd`, `.mdx`, `.txt`) is the page and is returned as is, whether the server sends it as `text/markdown`, `text/x-markdown`, `text/plain` (GitHub raw does) or `application/octet-stream`. Markdown sent for any other address is refused with a `FetchProtectionError` (code `markdown-copy`): the request asked for HTML, so that Markdown is the site's copy, not the page. So is a `text/plain` answer for such an address that the server labels as written for AI clients (`X-Human-Access: not-intended`, `X-Content-Audience: llm` or `X-Content-Type: llm-instruction`, as docs.jina.ai sends to every client that is not a browser; code `ai-document`). Any other `text/plain` response (source code, JSON, YAML, CSV, a log, a script; GitHub raw serves every text file this way) is returned as its text in a fenced code block, every line kept, with the language taken from the file's extension, its name (`Dockerfile`, `Makefile`) or its `#!` line: a browser shows such a response as text, never as HTML. A `text/plain` body that starts with `<!doctype html>` or `<html>` is still converted as HTML, and one whose first bytes are binary is refused. `source` in the result says which way it came (`html-parse`, `markdown-response` or `text-response`), and `includeFrontmatter` applies on all three. The body is decoded as UTF-8 whatever charset the server declares, so a page in another encoding comes out garbled.

The fetch refuses anything that is not public, on the URL and on every redirect hop, after DNS resolution: `localhost`, loopback `127.0.0.0/8` and `::1`, `0.0.0.0/8`, private `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, link-local `169.254.0.0/16` (cloud metadata) and `fe80::/10`, CGNAT `100.64.0.0/10` (this includes Tailscale addresses), every IPv6 address outside global unicast `2000::/3` (unique-local `fc00::/7`, multicast, the unspecified address `::`, and the forms that carry an IPv4 address: IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, NAT64 `64:ff9b::/96`), the blocks inside `2000::/3` that are not globally reachable (Teredo, 6to4, documentation, benchmarking), and the hostnames `metadata` and `metadata.google.internal`. IPv6 is decided on the parsed address, whatever its spelling. So a page on your own intranet or tailnet cannot be fetched this way: fetch the HTML yourself and pass it to `htmlToMarkdown`. `assertSafeUrlResolved(url)` runs the same check without fetching, and `findIpBlockReason(address)` applies its address rule; both are exported.

## What it does

- Parses HTML with [linkedom](https://github.com/WebReflection/linkedom) (fast, browser-DOM-fidelity, no layout engine)
- Places React streaming content first. A page streamed by React (Next.js App Router, Remix, Mintlify) sends a fallback such as "Loading..." where content will go and the content itself later, hidden at the end of the page; the page's own inline scripts (`$RC`, `$RR`, `$RS`; with React's external runtime, `<template data-rci>`, `data-rri` and `data-rsi` that its script runs, replayed since 0.4.22) move it into place in a browser. The converter runs no scripts, so it makes those moves itself and drops the fallback, only where a browser runs the call: in a classic script (not one with `src`, `nomodule` or a non-JavaScript `type`, not inside `<noscript>` or `<template>`), as a statement of its own, on nodes parsed before that script and on the markup React writes for them. It makes them in the order React's own runtime does (measured in Chrome 158 with react-dom 19.3.1): every call looks its elements up as its script would run, `$RS` moves at once, and the `$RC`/`$RR` fills follow in call order once the page is read; a fill removes everything from the boundary to its end comment, or to the end of the parent when there is none. What a script would do when run is not checked: call text in a script that redefines `$RC` still moves a segment. A segment whose boundary is gone is dropped, as React drops it; so is a segment that holds its own boundary, and as in a browser, where that move throws, no later fill is made. A hidden segment that no call places stays where it stands: inside the content root it is converted there, outside it is left out. React's external runtime (`<template data-rci>`, an opt-in that no page we sampled uses) is not replayed
- Picks a content root: `<main>` (else `[role="main"]`, else `<body>`), replaced by its largest `<article>` when that article holds at least half of the root's text or is three times larger than every other `<article>`. Text outside the root (beside `<main>`, or beside such an article) is not converted
- Emits: headings (`# `), paragraphs, lists (ordered/unordered, nested), links `[text](url)`, images `![alt](src)`, code blocks (with language tag when detectable; their lines are the lines Chrome copies from the block, so a `<br>` or a block element, such as the `<div>` Expressive Code writes for each line of a Starlight code block, starts a line), tables (`| a | b |`; a cell spanning columns or rows leaves empty cells, so every value stays under its header; a span ends with its row group, as browsers lay it out, and a table whose spans would cover more than 100,000 cells is written in the plain layout, cells in source order), blockquotes, definition lists (`**term**` then `: definition`), inline formatting (bold, italic, code). Text sitting directly in a `<div>`, `<section>` or `<span>` is kept as its own paragraph, so dashboards and admin pages built from bare `<div>`s convert too
- Converts a layout table, `role="presentation"` or `role="none"` (the role takes the table semantics away; HTML e-mails are built from nested ones), as the blocks in its cells, in source order, not as a Markdown table. A data table inside it stays a table. Only the first token of a `role` list is read
- Leaves out interface buttons. A `<button>` is a control, so its label («Copy page», «Search», a feedback «Yes», a code-sample switcher) is not converted, and neither is an icon-font glyph inside it. A button that holds the page's text is converted: the whole text of a heading or a table cell (an accordion's question, a sortable column's name), a button holding block content or an image that is not `aria-hidden`, a button inside a link or holding one, the term of a definition list or a `role="heading"` element it fills, an accordion's question that stands alone right before its panel, a label that the button's accessible name acts on (`aria-label="Copy command: npx …"` on a button showing the command), a disclosure's label (`aria-expanded` without `aria-haspopup`), a word of a sentence (a tooltip), and the selected tab of a tab list whose panels the converter cannot pair with it (the other tabs name content that is not in the page). The extension labels buttons instead (`[Button: …]`)
- Extracts metadata into YAML frontmatter: `title`, `source`, `captured_at`, `language`, `description`, `canonical`, `og_title`, `og_description`, `author`, `published`, `extractor`, `extractor_version`

## robots.txt

`fetchProtected` and `fetchAndConvert`, the server path of Page2AI, follow
[RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html) since 0.4.31. The browser extension reads what its user
opens and does not read robots.txt. For site owners, what the fetcher sends and how to write rules for it:
[page2ai.net/fetcher](https://page2ai.net/fetcher/?utm_source=page2ai-core&utm_medium=readme).

- **Names.** A group for `Page2AI` or `page2ai-core` applies (any case; the value's leading letters, digits, `_` and
  `-`, so `Page2AI/1.0` counts); without one, the `*` group. RFC 9309 allows no digit in a product token: a parser
  that stops at the digit reads the group as `Page`.
- **To keep Page2AI off a site:**

  ```
  User-agent: Page2AI
  Disallow: /
  ```

- **Only a written rule keeps a page out.** An `Allow`/`Disallow` rule decides whether a page is requested. A line
  about how content may be used once it is read (Cloudflare's `Content-Signal: ai-train=no, ai-input=no`, the IETF
  draft's `Content-Usage:`) is not an access rule (draft-ietf-aipref-attach-05, section 3.1: «Acquisition relies on
  Allow/Disallow rules; usage preference relies on Content-Usage rules») and does not stop the request; neither does
  a group for another product (`GPTBot`, `CCBot`, `Google-Extended`...). Page2AI does not read these lines today.
- **Statuses.** 2xx: the rules apply. 4xx other than 429: no rules. 5xx, 429, a timeout or a network error: the file
  cannot be read (it is asked for again after 2 minutes), and a copy read in the last 30 days, while it is still in
  memory, decides instead. With no such copy, by default (since 0.4.32) the file writes no rule and the page is
  requested: RFC 9309 (2.3.1.4) asks a crawler to read such a file as complete disallow, and Page2AI fetches the one
  page a person asked for. `setRobotsUnreachablePolicy('refuse')` (0.5.5) follows the RFC instead: the page is not
  requested. It is one setting for the process; Page2AI's hosted server turns it on where it signs its requests, and
  `getRobotsUnreachablePolicy()` reads it. More than 5 redirects: no rules.
- **Caching.** 24 hours per origin, or the file's `Cache-Control: max-age` between one minute and 24 hours.
- **Crawl-delay.** Requests to one host are spaced by the larger of one second and its Crawl-delay, at the first
  request and at every redirect hop whose robots.txt sets one. Page2AI waits at most 10 seconds; a longer wait is
  refused, never shortened.
- **Where RFC 9309 and Google's parser differ:** keys are read as leniently as Google reads them (`Disallowed:`, a
  two-word line without its colon, Google's misspellings); paths follow the RFC: a percent-encoded unreserved
  character is decoded before matching (Google's library does not), and `/index.html` is not read as `/` (a
  Google-only rule).
- A refusal is a `RobotsTxtError` (`refusal.kind`: `disallowed` or `crawl-delay`; `unreachable`, with the file and
  why it could not be read, only under `setRobotsUnreachablePolicy('refuse')`) whose message names the rule and its
  line; the page itself is not requested. When the refused address is one the requested page redirected to (often a
  bot wall on another host), the message starts «the requested page redirected to <address>, and robots.txt of <site>
  ...», the redirect is not followed, and `refusal.redirected` is `true` (0.4.32, P2A-119).

## Logs of pages not read

Since 0.4.32, `fetchProtected` (and `fetchAndConvert`) can write two logs, one JSON object per line, appended:

- `refused.jsonl` — pages not requested because robots.txt says so: time, the URL asked for, the robots.txt file,
  group, rule and line (or the Crawl-delay), every redirect on the way and the refused URL. Under
  `setRobotsUnreachablePolicy('refuse')` (0.5.5) also pages whose site's robots.txt could not be read: reason
  `robots.txt unreachable`, the file and why in `robots_unread`.
- `failed.jsonl` — pages that could not be read for any other reason: time, URL, the step that failed (`http-status`,
  `network`, `dns`, `tls`, `timeout`, `redirects`, `content-type`, `too-large`, `blocked-address`, `host-queue`,
  `no-body`, `other`), the HTTP status and a few headers of the answer (`server`, `cf-mitigated`, `retry-after`...),
  the error code and its cause chain, every redirect (the full path), any robots.txt that could not be read, the
  time taken, the User-Agent and the core version. Since 0.4.35 also `bot-wall` (the site answered with its bot
  protection: AWS WAF, a Cloudflare challenge or block page, DataDome, CloudFront's or Akamai's block page, a «Client
  Challenge» page, a redirect to its bot check; the kind is in `wall`) and `sign-in-wall` (`fetchAndConvert` got the
  site's sign-in page or form instead of the page's content).

## Bot walls and sign-in walls

Since 0.4.35 an answer that is a site's bot protection is not returned as the page. `fetchProtected` throws a
`BotWallError` (a `FetchProtectionError`) whose message keeps the status line first and states what the site did, for
example `HTTP 202 Accepted: the site's AWS WAF answered with a bot check (x-amzn-waf-action: challenge) instead of the
page; the page itself was not received`; `wall.kind` names the class. A redirect to a site's bot check (Federal
Register and eCFR send automated requests to unblock.federalregister.gov) is not followed. A sign-in wall is not an
error: the page that came back is returned, and `fetchAndConvert`'s result carries `signIn` (`via`: `redirect`,
`password-form` or `title`, and a `note` of one factual sentence). An address that itself names a sign-in page
(`/login`, `accounts.`...) is never reported as a wall.

Nothing is written unless you ask: set `PAGE2AI_LOG_DIR=<folder>` in the environment of the process (for example in
the `env` of an MCP server's config), or call `setFetchLogSink(jsonlFetchLogSink(folder))` (or any function that takes
a `FetchLogEntry`). `PAGE2AI_LOG_URLS=host` keeps host names only, with no path, query or message text: for a server
that tells its users it keeps no full URL. A URL's user name, password and fragment are never written. A file past
5 MB is moved to `<name>.1.jsonl` (replacing the older one). A fetch the caller stopped is not logged, and a log that
cannot be written never changes a fetch.

## Signed requests (Web Bot Auth)

Off by default: core signs nothing and reads no key from the environment. A program that holds its own Ed25519 key
can sign every https request `fetchProtected` sends (robots.txt reads and pages; never a certificate issuer download,
never plain http) with HTTP Message Signatures (RFC 9421), so a site can tell that program from anyone who copies its
User-Agent:

```ts
import { createWebBotAuthSigner, setRequestSigner } from '@page2ai/core';

const signer = createWebBotAuthSigner({
  privateKey: process.env.MY_ED25519_JWK!, // a private JWK (JSON), a PKCS#8 PEM or a KeyObject
  signatureAgent: 'https://bot.example',  // the https origin that serves the key directory
});
setRequestSigner(signer);
// Serve signer.directoryResponse(req.headers.host) at /.well-known/http-message-signatures-directory.
```

Each request carries `Signature-Agent`, `Signature-Input` and `Signature`, covering `@method`, `@authority`, `@path`
and `Signature-Agent` (`cover: 'authority'` signs `@authority` alone, the draft's minimum), with `created` (5 s back,
for clock skew), `expires` (60 s after signing by default, at most an hour), a 64-byte nonce, `keyid` (the key's JWK
thumbprint) and `tag="web-bot-auth"`. `Signature-Agent` is sent as a bare string by default (`"https://bot.example"`),
the form Cloudflare documents; `signatureAgentForm: 'dictionary'` sends the form of draft-ietf-webbotauth-httpsig-protocol
(`sig1="https://bot.example/.well-known/http-message-signatures-directory"`). A verifier that follows the draft fetches a
bare-string agent's key set from the origin itself, so serve the directory at the origin's root as well when it is free.
`directoryResponse` returns the JWK Set with its media type, `Content-Digest` and one possession proof for the key, over
`"@authority";req` and `content-digest` (valid for 24 hours, cached for one), and returns nothing for a Host that is not
a plain host[:port] naming the signer's own, so the key set cannot be re-served as another host's.

## PDFs

Since 0.5.0, `fetchAndConvert(url, { pdf: true })` reads a PDF that carries a text layer (P2A-098). It is off by
default: without the option a PDF is refused as before.

```bash
npm install @page2ai/core unpdf@3.0.0   # unpdf is an optional peer: needed for PDFs only
```

- **What counts as a PDF:** an answer typed `application/pdf` or `application/x-pdf`, or an untyped or octet-stream
  answer whose first 1,024 bytes hold `%PDF-`. The bytes decide; a `.pdf` address that serves HTML is HTML.
- **What comes back:** the frontmatter says `extractor_source: pdf` and gives `pdf_reader`, `pdf_pages`,
  `pdf_pages_read` (plus `pdf_pages_without_text`, `pdf_pages_failed`, `truncated`, `truncated_reason` when they apply).
  Each page starts with an HTML comment, `<!-- page 12 -->` (`<!-- page 3 (printed iii) -->` when the printed number
  differs). Lines come as pdf.js extracts them: running headers and footers stay, hyphenated words stay split, columns
  come in pdf.js order. Text that would read as Markdown structure gets a backslash. A page with no text gets a line
  saying so. `result.pdf` holds the same counts.
- **Caps:** 32 MiB (`maxPdfBytes`), 500 pages (`maxPdfPages`), 2,000,000 characters cut at a page boundary
  (`maxPdfChars`), 20 s for the reader after the download (`pdfTimeoutMs`). A capped read ends with a line naming the
  pages not read and the `pdfPages` value that reads them. The fetch timeout (`timeoutMs`, 15 s) still covers the
  download: raise it for large PDFs on slow servers.
- **Refused, with a code** (`FetchProtectionError.code`, and the same `reason` in failed.jsonl): `pdf-encrypted` (needs
  a user password; owner-password-only PDFs are read), `pdf-no-text` (a scan: no OCR), `pdf-broken`, `pdf-page-range`,
  `pdf-timeout`, `pdf-memory`, `pdf-not-pdf`, `pdf-too-large`, `pdf-reader-missing`, `pdf-reader-version` (core reads
  with unpdf 3.0.0 exactly), `pdf-node-version`. `pdfSupportProblem()` answers at start-up, loading nothing.
- **Node:** reading needs Node 22.13.0 or later (`PDF_MIN_NODE`, pdf.js 6.5.438's own floor). Core itself still runs
  on Node 20.18.1 and later for everything else.
- **Isolation, and its limits:** the reader runs in a `worker_threads` thread with the PDF's bytes only (no URL, no
  font, CMap or wasm folder, no system fonts), a 256 MB heap limit, a watchdog on the process's resident memory, at
  most 2 such threads per process, and its stdout and stderr kept from the process's. These are a courtesy to the host,
  **not a security boundary**: a thread shares the process, and its heap limit leaves Buffers and wasm memory out. A
  service that reads PDFs for other people should run the reader in a child process under an operating-system memory
  cap. PDFs whose fonts need predefined CMaps (some CJK documents) may lose text: no CMap folder is given to pdf.js.

## What it does NOT do

- No tab/dropdown expansion (browser-only interactive machinery)
- No lazy-load activation (Node has no runtime images)
- No `<details>` clicking, and none is needed: the body of a closed `<details>` is in the HTML and is converted with the rest of the page
- No computed-style-based visibility filtering (linkedom has no layout engine)
- No badge detection via font weight
- No shadow DOM traversal (linkedom has no shadow DOM support)
- No pseudo-element `::before` / `::after` content

**All the above ship with the Chrome/Firefox extension**, which runs the full `lib/core/*` pipeline against a live browser DOM. See [github.com/igorsaevets/page2ai-extension](https://github.com/igorsaevets/page2ai-extension).

## Roadmap

- **Now** — Node basic renderer, browser adapter interface published; `fetchAndConvert` reads only the page (0.2.0, BL-49)
- **Next** — full port of `lib/core/html-to-md.ts` via PageAdapter, browser entry migrated from extension repo
- **Later** — headless-browser adapter (Playwright or Puppeteer) for React/Vue/SPA rendering, profile auto-detection in Node path, structured-data extraction. A client-rendered page that ships a nearly empty `<div id="root">` in its static HTML produces a graceful fallback error until then; the docs platforms above render on the server and convert today.

## Architecture

Two implementations behind a single `PageAdapter` interface:

```
src/
├── shared/           # No DOM assumptions — works with any adapter
│   ├── page-adapter.ts    # PageAdapter interface + defaults + nodeCssEscape
│   ├── utils.ts           # pure helpers (absUrl, escapeMd, etc.)
│   ├── types.ts           # all TypeScript interfaces
│   ├── constants.ts       # DEFAULTS, BLOCK_TAGS, PII patterns
│   └── profiles.ts        # profile presets
├── node/             # LinkedomAdapter + htmlToMarkdown + basic-renderer
│   ├── index.ts           # package root: re-exports convert.ts, adds the guarded fetch
│   ├── convert.ts         # htmlToMarkdown alone = '@page2ai/core/html' (no network code)
│   ├── linkedom-adapter.ts
│   └── basic-renderer.ts
└── browser/          # BrowserAdapter; extract() comes with the port
    ├── index.ts
    └── browser-adapter.ts
```

## Development

```bash
git clone https://github.com/igorsaevets/page2ai-core
cd page2ai-core
npm install
npm run build     # tsc → dist/
npm test          # vitest
npm run typecheck # tsc --noEmit
```

## Related

- [Page2AI Chrome extension](https://github.com/igorsaevets/page2ai-extension) — the human-facing browser extension
- [`@page2ai/mcp`](https://github.com/igorsaevets/page2ai-mcp) — MCP server for Claude Desktop, Cursor, Windsurf, Zed
- [Software Heritage archive](https://archive.softwareheritage.org/) — SWHID `swh:1:snp:05123c51ef9e7c0aeb06f42b1263c07a8d26999a`


## Build provenance

Releases from v0.1.1 onward are published from GitHub Actions with
[npm provenance](https://docs.npmjs.com/generating-provenance-statements). Each published
version carries a Sigstore attestation recording which commit and which workflow run produced
the tarball, logged in the public Rekor transparency ledger. npmjs.com shows a provenance badge
next to the version, linking to both.

Verify it yourself, without trusting this README:

```bash
npm audit signatures
npm view @page2ai/core --json | jq '.dist.attestations'
```

The point is that the link between the source you can read and the artifact you install is
checkable by a third party rather than asserted here.

## License

MIT — Copyright (c) 2026 Igor Saevets. See [LICENSE](./LICENSE).
