// @page2ai/core — Node.js entry point.
//
// Public API:
//   htmlToMarkdown(html, opts?)  — convert an HTML string to Markdown. It lives in convert.ts, which
//                                  is also published alone as '@page2ai/core/html' (no network code).
//   fetchAndConvert(url, opts?)  — SSRF-guarded fetch + convert
//
// What the conversion covers: the SCOPE note at the top of convert.ts.

import { htmlToMarkdown } from './convert.js';
import type { ConversionResult, HtmlToMarkdownOptions, SignInWall } from './convert.js';
import { DEFAULT_UA, FetchProtectionError, fetchProtected, type FetchProtectedResult } from './fetch-protected.js';
import { emitFetchLog, getFetchLogSink, logUrl } from './fetch-log.js';
import type { FetchPolicyOptions } from './fetch-policy.js';
import { assertSafeUrl } from './ssrf-guard.js';
import { pdfReadLimits, pdfToMarkdown } from './pdf.js';
import { yamlString as yq } from './yaml-scalar.js';
import { CORE_VERSION } from '../shared/constants.js';

export interface FetchAndConvertOptions extends HtmlToMarkdownOptions, FetchPolicyOptions {
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  // Stops the fetch like its timeout does (fetch-policy.ts: also reaches it through runWithFetchSignal).
  signal?: AbortSignal;
  /**
   * Read a PDF's text layer instead of refusing the PDF (0.5.0, P2A-098; off by default). Needs Node 22.13 or later
   * and the optional package unpdf 3.0.0 beside core (`npm install unpdf@3.0.0`); see pdf.ts.
   */
  pdf?: boolean;
  /** The most PDF bytes downloaded (default 32 MiB); `maxBytes` stays the cap for everything else. */
  maxPdfBytes?: number;
  /** The PDF pages to read: "4", "4-9" or "4-" (to the end). Default: from page 1. */
  pdfPages?: string;
  /** The most PDF pages read in one call (default 500). */
  maxPdfPages?: number;
  /** The most characters of PDF text in one call (default 2,000,000), cut at a page boundary. */
  maxPdfChars?: number;
  /** How long the PDF reader may take after the download (default 20,000 ms). */
  pdfTimeoutMs?: number;
}

type ResponseSource = 'markdown-response' | 'text-response';

// Wrap a raw markdown response in the frontmatter block so downstream consumers
// see the same shape as html-to-md output. `extractor_source` says that no
// conversion happened, because a caller measuring conversion quality needs to know.
const wrapMdWithFrontmatter = (raw: string, url: string, title: string, source: ResponseSource): string => {
  const fm = [
    '---',
    `title: ${yq(title)}`,
    `source: ${yq(url)}`,
    `captured_at: ${yq(new Date().toISOString())}`,
    `extractor: ${yq('page2ai-core')}`,
    `extractor_version: ${yq(CORE_VERSION)}`,
    `extractor_source: ${yq(source)}`,
    '---',
    '',
  ];
  return fm.join('\n') + raw.replace(/^﻿/, '').trim() + '\n';
};

// The Markdown path honours includeFrontmatter and counts characters the way htmlToMarkdown
// does (the whole returned Markdown). Until 0.1.12 it always prepended the frontmatter and
// counted only the body, so `include_frontmatter: false` in the MCP server was ignored
// (T121 panel, codex).
const mdResponseMarkdown = (
  raw: string,
  url: string,
  title: string,
  opts: FetchAndConvertOptions,
  source: ResponseSource = 'markdown-response',
): string =>
  (opts.includeFrontmatter ?? true)
    ? wrapMdWithFrontmatter(raw, url, title, source)
    : raw.replace(/^﻿/, '').trim() + '\n';

// A Markdown body must never reach the HTML parser. linkedom will happily accept
// it, find no <article> or <main>, and return an empty document, which reads as
// "extraction failed" when in fact the server handed over exactly what was asked
// for. See page2ai-benchmark RETRACTION-2026-07-25.md. Plain text fares no better: its line
// breaks collapse into one paragraph (T137: a README.md from raw.githubusercontent.com, served as
// text/plain, came out as one line with no heading and no code block, in 0.1.13 as well).
const MARKDOWN_CONTENT_TYPE = /^(text\/markdown|text\/x-markdown)/i;
const HTML_CONTENT_TYPE = /^(text\/html|application\/xhtml\+xml)/i;

// A path that names a Markdown file (.md, .markdown, .mdown, .mkd, .mdx) or a plain-text one (.txt,
// llms.txt among them). A browser shows such a file as its text whatever text type the server
// gives it: GitHub raw serves .md as text/plain, object stores often as application/octet-stream.
// That file is the page, so it is returned as is.
const TEXT_FILE_PATH = /\.(?:md|markdown|mdown|mkd|mdx|txt)$/i;
const TEXT_FILE_TYPES =
  /^(text\/html|application\/xhtml\+xml|text\/markdown|text\/x-markdown|text\/plain|application\/octet-stream|binary\/octet-stream)/i;

const pathOf = (u: string): string => {
  try {
    return new URL(u).pathname;
  } catch {
    return '';
  }
};

const looksLikeHtml = (s: string): boolean => /^\s*<(!doctype|html)\b/i.test(s);

// Any other text/plain response (source code, JSON, YAML, CSV, a log, a script) is shown by a browser
// as its text, every line kept, and never as HTML: the MIME Sniffing Standard (§7.1, §7.2) only checks
// a text/plain body for binary bytes, and Chrome trusts the type otherwise. Markdown has one way to say
// «this text as it is»: a fenced code block. Left bare, the file's lines would join into paragraphs, its
// `#` lines would become headings and markup inside it would become links, images or raw HTML (P2A-090:
// Readability.js from raw.githubusercontent.com, 2,812 lines, came out as 4 lines and an invented image).
const PLAIN_TEXT_CONTENT_TYPE = /^\s*text\/plain\s*(?:;|$)/i;

// A «binary data byte» of the MIME Sniffing Standard; a text/plain body whose first 1,445 bytes hold
// one is a binary file mislabelled as text, and a browser downloads it instead of showing it.
const BINARY_DATA_BYTE = /[\x00-\x08\x0B\x0E-\x1A\x1C-\x1F]/;
const RESOURCE_HEADER_LENGTH = 1445;

// The fence's language, from the file's extension (or its name, or a #! line): a hint for the reader
// and for syntax highlighting. An unknown kind gets a fence without one.
const FENCE_LANGUAGE: Readonly<Record<string, string>> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  py: 'python', pyi: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin',
  scala: 'scala', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp', php: 'php', pl: 'perl', pm: 'perl', lua: 'lua', r: 'r', dart: 'dart', ex: 'elixir',
  exs: 'elixir', sh: 'bash', bash: 'bash', zsh: 'zsh', fish: 'fish', ps1: 'powershell', psm1: 'powershell',
  bat: 'bat', cmd: 'bat', sql: 'sql', json: 'json', jsonc: 'jsonc', json5: 'json5', jsonl: 'json',
  yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml', svg: 'xml', xsl: 'xml', html: 'html', htm: 'html',
  css: 'css', scss: 'scss', less: 'less', csv: 'csv', tsv: 'tsv', ini: 'ini', cfg: 'ini', diff: 'diff',
  patch: 'diff', graphql: 'graphql', gql: 'graphql', proto: 'protobuf', tf: 'hcl', hcl: 'hcl', vue: 'vue',
  svelte: 'svelte', gradle: 'groovy', groovy: 'groovy',
  dockerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile',
};
const SHEBANG_LANGUAGE: Readonly<Record<string, string>> = {
  sh: 'bash', bash: 'bash', dash: 'bash', ksh: 'bash', zsh: 'zsh', python: 'python', node: 'javascript',
  deno: 'typescript', bun: 'javascript', ruby: 'ruby', perl: 'perl', pwsh: 'powershell', php: 'php',
};

const hostOf = (u: string): string => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};

const fileNameOf = (u: string): string => {
  const last = pathOf(u).split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};

const fenceLanguage = (name: string, text: string): string => {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const byName = FENCE_LANGUAGE[dot > 0 ? lower.slice(dot + 1) : lower];
  if (byName) return byName;
  if (dot > 0) return '';
  // No extension: a script's #! line names its interpreter (`#!/usr/bin/env python3`, `#!/bin/sh`).
  const shebang = /^#![ \t]*(\S+)([^\n]*)/.exec(text);
  if (!shebang) return '';
  let program = (shebang[1] ?? '').split('/').pop() ?? '';
  if (program === 'env') program = (shebang[2] ?? '').trim().split(/\s+/).find((w) => !w.startsWith('-')) ?? '';
  return SHEBANG_LANGUAGE[program.replace(/[\d.]+$/, '').toLowerCase()] ?? '';
};

// The file's text in a fence longer than any run of backticks inside it, so no line of the file can
// close it (CommonMark: a closing fence is at least as long as the opening one). Line endings become
// \n and blank lines around the text go; the first line's indentation stays.
const fencedText = (text: string, language: string): string => {
  const body = text.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
  let longest = 0;
  const runs = /`+/g;
  for (let m = runs.exec(body); m; m = runs.exec(body)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${body}${body ? '\n' : ''}${fence}`;
};

// Sign-in walls (BL-74 item 3, P2A-115): the site answered with its sign-in page or form instead of the page's content.
// The page that came back is still returned (it is what the site sent, and a URL may name a sign-in page on purpose),
// with `signIn` saying so in one factual sentence, and a line in the not-read log (fetch-log.ts, reason
// `sign-in-wall`). A URL that itself names a sign-in page is never a wall. Measured 2026-12-06 with core 0.4.34:
// mail.google.com/mail/ ended at accounts.google.com/v3/signin/identifier, figma.com/files/recent at figma.com/login,
// github.com/login is a sign-in page by name; goodreads.com shows «Continue with Amazon / Sign up with email» buttons
// over 13 KB of content and is no wall.
const SIGNIN_HOST = /^(login|signin|auth|accounts?|sso|id|identity)\./i;
const SIGNIN_PATH = /(^|\/)(log[-_]?in|sign[-_]?in|sign[-_]?on|sso|auth|oauth2?|authorize|session|servicelogin)(\/|\.|$)/i;
const SIGNIN_TITLE = /\b(sign|log)[ -]?in\b/i;
const PASSWORD_INPUT = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const NO_BODY_COMMENT = '<!-- AI: page has no extractable body content -->';
/** A password form counts as a wall when the whole Markdown body is at most this long. */
const SIGNIN_FORM_MAX_CHARS = 2000;

/** The address names a sign-in page: a host such as `login.`, `accounts.`, or a path segment such as `/login`. */
export const looksLikeSignInUrl = (url: string): boolean => {
  try {
    const u = new URL(url);
    return SIGNIN_HOST.test(u.hostname) || SIGNIN_PATH.test(u.pathname);
  } catch {
    return false;
  }
};

const pageKey = (url: string): string => {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href.replace(/\/$/, '');
  } catch {
    return url;
  }
};

const shownAddress = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
};

const markdownBody = (markdown: string): string => markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();

export const detectSignInWall = (asked: string, finalUrl: string, html: string, result: ConversionResult): SignInWall | undefined => {
  if (looksLikeSignInUrl(asked)) return undefined;
  if (pageKey(asked) !== pageKey(finalUrl) && looksLikeSignInUrl(finalUrl)) {
    return {
      via: 'redirect',
      url: finalUrl,
      note: `The site redirected the request to its sign-in page ${shownAddress(finalUrl)}; the Markdown is of that ` +
        'sign-in page, not of the page asked for.',
    };
  }
  const body = markdownBody(result.markdown);
  if (PASSWORD_INPUT.test(html) && body.length <= SIGNIN_FORM_MAX_CHARS) {
    return {
      via: 'password-form',
      url: finalUrl,
      note: `The site answered with a sign-in form (a password field and ${body.length} characters of text in all), ` +
        'not with the page\'s content.',
    };
  }
  const title = result.title.trim();
  if (title && SIGNIN_TITLE.test(title) && body.includes(NO_BODY_COMMENT)) {
    return {
      via: 'title',
      url: finalUrl,
      note: `The site answered with a page titled "${title.slice(0, 80)}" and no text, not with the page's content.`,
    };
  }
  return undefined;
};

// A page that was fetched but is not the page asked for, in failed.jsonl: the site's sign-in form (`sign-in-wall`,
// the caller still gets it with `signIn` set), Markdown sent for a page address (`markdown-copy`) or a text the server
// labels as written for AI clients (`ai-document`, its labels in `headers`) (0.4.37, P2A-091).
const logPageNotRead = (
  url: string,
  resp: FetchProtectedResult,
  fields: { reason: string; message: string; wall?: string; headers?: Record<string, string> },
  opts: FetchAndConvertOptions,
  startedAt: number,
): void => {
  if (!getFetchLogSink()) return;
  let site = '';
  try { site = new URL(url).hostname; } catch { /* not a URL: site stays empty */ }
  const asked = logUrl(url);
  const last = logUrl(resp.finalUrl);
  emitFetchLog({
    time: new Date().toISOString(),
    kind: 'failed',
    url: asked,
    site,
    reason: fields.reason,
    ...(fields.wall ? { wall: fields.wall } : {}),
    message: fields.message,
    status: resp.statusCode,
    ...(fields.headers ? { headers: fields.headers } : {}),
    ...(last !== asked ? { final_url: last } : {}),
    ...(resp.redirects.length > 0
      ? { redirects: resp.redirects.map((r) => ({ from: logUrl(r.from), status: r.status, to: logUrl(r.to) })) }
      : {}),
    elapsed_ms: Date.now() - startedAt,
    user_agent: opts.userAgent ?? DEFAULT_UA,
    core: CORE_VERSION,
  });
};

export const fetchAndConvert = async (
  url: string,
  opts: FetchAndConvertOptions = {},
): Promise<ConversionResult> => {
  const startedAt = Date.now();
  // The PDF options are checked before anything is fetched: a malformed page range is the caller's error.
  const pdfLimits = opts.pdf ? pdfReadLimits(opts) : undefined;
  assertSafeUrl(url);
  // Only the URL the caller named is fetched: no `<url>.md` twin, no llms.txt, and the Accept
  // header is a browser's (BL-49, Igor 2026-10-17: such copies are often stale).
  const resp = await fetchProtected(url, {
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    userAgent: opts.userAgent,
    allowedPorts: opts.allowedPorts,
    extraBlockedIps: opts.extraBlockedIps,
    signal: opts.signal,
    acceptContentTypes: TEXT_FILE_PATH.test(pathOf(url)) ? TEXT_FILE_TYPES : undefined,
    ...(pdfLimits ? { pdf: true, maxPdfBytes: opts.maxPdfBytes } : {}),
  });

  // A PDF (P2A-098, 0.5.0): its text layer, read off the caller's thread (pdf.ts); a refusal is logged with its code.
  if (resp.pdf && pdfLimits) {
    try {
      return await pdfToMarkdown(resp.pdf, {
        url: resp.finalUrl,
        fallbackTitle: fileNameOf(resp.finalUrl) || hostOf(resp.finalUrl),
        includeFrontmatter: opts.includeFrontmatter,
        limits: pdfLimits,
        signal: opts.signal,
      });
    } catch (e) {
      if (e instanceof FetchProtectionError && e.code?.startsWith('pdf-')) {
        try {
          logPageNotRead(url, resp, { reason: e.code, message: e.reason }, opts, startedAt);
        } catch { /* a log never changes the outcome */ }
      }
      throw e;
    }
  }

  if (!HTML_CONTENT_TYPE.test(resp.contentType) && !looksLikeHtml(resp.text)) {
    // The URL names a Markdown or text file: that file is the page. Handing it to the HTML parser
    // would wreck it, so it is returned as is and labelled.
    if (TEXT_FILE_PATH.test(pathOf(resp.finalUrl))) {
      if (resp.text.includes('\u0000')) {
        throw new FetchProtectionError('the file is not text (its body holds a NUL byte)', resp.finalUrl);
      }
      const raw = resp.text.replace(/^﻿/, '').trim();
      const title = (raw.match(/^#\s+(.+)$/m)?.[1] || '').trim();
      const markdown = mdResponseMarkdown(raw, resp.finalUrl, title, opts);
      return {
        markdown,
        title,
        baseUrl: resp.finalUrl,
        charCount: markdown.length,
        extractedAt: new Date().toISOString(),
        source: 'markdown-response',
      };
    }
    // Markdown for a page address, although the request asked for HTML as a browser does: the
    // server picked a Markdown copy by something other than Accept (User-Agent, a cache). That copy
    // is what BL-49 removed, so it is refused, not returned as the page (T136 panel: spark13cont,
    // grokbuild and goog38flash each named this path).
    if (MARKDOWN_CONTENT_TYPE.test(resp.contentType)) {
      const err = new FetchProtectionError(
        `the server answered with Markdown (${resp.contentType.split(';')[0]!.trim()}) for a page address ` +
          'although the request asked for HTML as a browser does; page2ai returns only the page, never a ' +
          'Markdown copy of it. If the address is a Markdown file, pass its .md URL',
        resp.finalUrl,
        'markdown-copy',
      );
      try {
        logPageNotRead(url, resp, { reason: 'markdown-copy', message: err.reason }, opts, startedAt);
      } catch { /* a log never changes the outcome */ }
      throw err;
    }
    // Any other text/plain body is a text file (P2A-090): its text, every line kept, in a fence. Until
    // 0.4.25 it went to the HTML parser, which joined its lines and read markup inside it as tags.
    if (PLAIN_TEXT_CONTENT_TYPE.test(resp.contentType)) {
      if (BINARY_DATA_BYTE.test(resp.text.slice(0, RESOURCE_HEADER_LENGTH)) || resp.text.includes('\u0000')) {
        throw new FetchProtectionError('the file is not text (its first bytes hold binary data)', resp.finalUrl);
      }
      // A text the server itself labels as written for AI clients is not the page, whatever it holds (P2A-091,
      // ai-document.ts): docs.jina.ai sends such a «meta-prompt» to every client that is not a browser.
      const labels = resp.audienceLabels ?? [];
      if (labels.length > 0) {
        const err = new FetchProtectionError(
          `the server answered with a text it labels as written for AI clients (${labels.join(', ')}), ` +
            'not with the page a person sees; page2ai returns only the page, never a copy written for AI clients',
          resp.finalUrl,
          'ai-document',
        );
        try {
          const headers = Object.fromEntries(labels.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 2)]));
          logPageNotRead(url, resp, { reason: 'ai-document', message: err.reason, headers }, opts, startedAt);
        } catch { /* a log never changes the outcome */ }
        throw err;
      }
      const name = fileNameOf(resp.finalUrl);
      const fenced = fencedText(resp.text, fenceLanguage(name, resp.text));
      const markdown = mdResponseMarkdown(fenced, resp.finalUrl, name, opts, 'text-response');
      return {
        markdown,
        title: name,
        baseUrl: resp.finalUrl,
        charCount: markdown.length,
        extractedAt: new Date().toISOString(),
        source: 'text-response',
      };
    }
  }

  const result = htmlToMarkdown(resp.text, { ...opts, baseUrl: opts.baseUrl ?? resp.finalUrl });
  const signIn = detectSignInWall(url, resp.finalUrl, resp.text, result);
  if (signIn) {
    result.signIn = signIn;
    try {
      logPageNotRead(url, resp, { reason: 'sign-in-wall', wall: signIn.via, message: signIn.note }, opts, startedAt);
    } catch { /* a log never changes the outcome */ }
  }
  return result;
};

// htmlToMarkdown and its types come from convert.ts, the network-free module behind '@page2ai/core/html'.
export { htmlToMarkdown } from './convert.js';
export type { ConversionResult, HtmlToMarkdownOptions, PdfSummary, SignInWall } from './convert.js';
// PDF reading (0.5.0, P2A-098): the defaults, the page-range parser, and a check a caller can run at start-up.
export {
  DEFAULT_MAX_PDF_CHARS,
  DEFAULT_MAX_PDF_PAGES,
  DEFAULT_PDF_TIMEOUT_MS,
  MAX_PDF_JOBS,
  PDF_MIN_NODE,
  PDF_READER,
  PDF_READER_VERSION,
  escapePdfLine,
  parsePdfPages,
  pdfSupportProblem,
  type PdfPageRange,
} from './pdf.js';
export { DEFAULT_MAX_PDF_BYTES, pdfHeaderOffset } from './pdf-detect.js';
export { BotWallError } from './fetch-protected.js';
export {
  describeBotWall,
  wallFromErrorBody,
  wallFromHeaders,
  wallFromOkBody,
  wallFromRedirect,
  type BotWall,
  type BotWallKind,
} from './bot-wall.js';
// Re-export public types + errors for consumers (MCP server catches these).
export type { ProfileName } from '../shared/types.js';
export { LinkedomAdapter } from './linkedom-adapter.js';
// assertSafeUrlResolved is the exact check fetchAndConvert runs on the URL and on every redirect
// hop, so a caller can learn before fetching whether a URL will be refused; findIpBlockReason is
// its address rule. Both sat in the published .d.ts without being importable (P2A-009).
export { SsrfBlockedError, assertSafeUrl, assertSafeUrlResolved, findIpBlockReason } from './ssrf-guard.js';
export { DEFAULT_UA, FetchProtectionError, TlsCertificateError, fetchProtected, getProxyForUrl, _resetHostThrottle, type FetchProtectionCode } from './fetch-protected.js';
export { CRAWL_DELAY_MAX_WAIT_MS, DEFAULT_ACCEPT_LANGUAGE, RobotsTxtError, type RobotsRefusal } from './fetch-protected.js';
export {
  FETCH_LOG_MAX_BYTES,
  fetchLogSinkFromEnv,
  flushFetchLog,
  getFetchLogSink,
  hostOnlyEntry,
  jsonlFetchLogSink,
  setFetchLogSink,
  type FetchLogEntry,
  type FetchLogKind,
  type FetchLogRedirect,
  type FetchLogSink,
  type JsonlSinkOptions,
} from './fetch-log.js';
export {
  ROBOTS_PRODUCT_TOKENS,
  evaluateRobots,
  getRobotsUnreachablePolicy,
  parseRobotsTxt,
  setRobotsUnreachablePolicy,
  type RobotsDecision,
  type RobotsRule,
  type RobotsUnreachablePolicy,
} from './robots-txt.js';
export {
  WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE,
  WEB_BOT_AUTH_DIRECTORY_PATH,
  createWebBotAuthSigner,
  ed25519Thumbprint,
  getRequestSigner,
  setRequestSigner,
  type SignatureAgentForm,
  type SignatureCover,
  type WebBotAuthPublicJwk,
  type WebBotAuthSigner,
  type WebBotAuthSignerOptions,
} from './web-bot-auth.js';
export type { TlsFailure, TlsFailureKind } from './tls-chain.js';
export { runWithFetchSignal, resolveFetchPolicy, effectivePort } from './fetch-policy.js';
export type { FetchPolicyOptions } from './fetch-policy.js';
