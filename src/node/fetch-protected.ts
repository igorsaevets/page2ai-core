// Hardened fetch for the Node MCP server:
// - SSRF guard with DNS resolution + pinning: every hop is checked (string +
//   DNS), and the connection is pinned to the validated addresses via an undici
//   Agent so a DNS rebinding between the check and the connect cannot reach
//   an internal address
// - Redirects followed MANUALLY (redirect: 'manual', max 10 hops; 5 for robots.txt) so an
//   internal target is rejected before the request is made, not after
// - robots.txt (RFC 9309, robots-txt.ts): the robots.txt of every origin a page request goes to is read (cached
//   per origin) before the request, and a path it disallows for Page2AI is not requested (RobotsTxtError); its
//   Crawl-delay spaces requests to that host (the first one and every redirect hop), waiting at most
//   CRAWL_DELAY_MAX_WAIT_MS
// - AbortController timeout (default 15s, covers the whole redirect chain; it starts at the first request, after
//   the robots.txt read and the host's wait)
// - Response size cap (default 10MB) — abort if body exceeds
// - Strips UTF-8 BOM from response text
// - Basic content-type guard: text/html, application/xhtml+xml, text/markdown, text/x-markdown
//   and text/plain by default; a caller may widen it (fetchAndConvert does for a URL that names
//   a text file)
// - The Accept header is the one Firefox sends when it navigates to a page (BROWSER_ACCEPT), so a
//   docs platform that negotiates (Fumadocs, Mintlify, Vercel, Supabase, Stripe, the Claude docs)
//   answers with the page a person sees, not with its own Markdown copy, which can be older than
//   the page (BL-49). It contains neither `markdown` nor `text/plain`, because servers match those
//   words in the header and ignore its q-values (T137, measured 2026-10-17: `text/html,
//   text/markdown;q=0` still got Markdown from platform.claude.com; `text/html,text/plain` got it
//   from fumadocs.dev). A URL that is itself a Markdown or text file is still served, through `*/*`.
//
// - Proxy support: honours HTTPS_PROXY / HTTP_PROXY / NO_PROXY env vars. When a
//   proxy is configured for the target URL, the request goes through an undici
//   ProxyAgent. DNS pinning is impossible through a proxy (the proxy resolves
//   the target hostname), so the SSRF DNS check becomes advisory: it still
//   catches hostnames that resolve to private IPs, but the proxy may re-resolve
//   to a different address. The proxy itself is trusted infrastructure — its URL
//   is NOT subject to the SSRF guard. When NO_PROXY matches the target, the
//   direct DNS-pinned path is used as before.
//
// - TLS: the cipher list of Mozilla's "intermediate" configuration (TLS_CIPHERS), not Node's
//   default one; a server that speaks none of it gets one retry with Node's defaults.
// - TLS certificates (P2A-085, tls-chain.ts): a chain the server sent without its intermediate is
//   completed from the certificate's AIA address, as browsers do, and the hop is retried once; every
//   other certificate failure (expired, self-signed, another host's name...) is thrown as a
//   TlsCertificateError that names it, instead of undici's bare «fetch failed».
//
// KNOWN LIMITATION: no charset detection for non-UTF-8 pages (Windows-1251 docs will
// mojibake); a later release may add it via `fetch-charset-detection`.

import { Agent, ProxyAgent, type Dispatcher } from 'undici';
import { requestSignatureHeaders } from './web-bot-auth.js';
import {
  assertSafeUrl,
  resolveAndValidate,
  SsrfBlockedError,
} from './ssrf-guard.js';
import {
  assertAddressAllowed,
  assertPortAllowed,
  currentFetchSignal,
  effectivePort,
  resolveFetchPolicy,
  type FetchPolicyOptions,
} from './fetch-policy.js';
import {
  cachedIssuerFetch,
  classifyTlsFailure,
  completeChain,
  defaultCaCertificates,
  describeTlsFailure,
  readPeerChain,
  type TlsFailure,
} from './tls-chain.js';
import { CORE_VERSION } from '../shared/constants.js';
import {
  ROBOTS_PARSE_LIMIT,
  ROBOTS_RETRY_TTL_MS,
  ROBOTS_TTL_MS,
  _robotsTxtCheck,
  evaluateRobots,
  getRobotsUnreachablePolicy,
  keepApplicableGroups,
  normalizeRobotsPath,
  normalizeRobotsUrlPath,
  parseRobotsTxt,
  robotsStateFor,
  type RobotsDecision,
  type RobotsRule,
  type RobotsState,
} from './robots-txt.js';
import { CRAWL_DELAY_MAX_WAIT_MS, HOST_MIN_INTERVAL_MS, bookHost, hostWaitMs, sleep } from './host-throttle.js';
import { emitFetchLog, getFetchLogSink, logUrl, type FetchLogEntry, type FetchLogRedirect } from './fetch-log.js';
import {
  WALL_BODY_PREFIX_BYTES,
  WALL_PAGE_MAX_BYTES,
  describeBotWall,
  wallFromErrorBody,
  wallFromHeaders,
  wallFromOkBody,
  wallFromRedirect,
  type BotWall,
} from './bot-wall.js';
import { aiAudienceLabels } from './ai-document.js';
import { DEFAULT_MAX_PDF_BYTES, PDF_CONTENT_TYPE, PDF_SNIFF_BYTES, PDF_SNIFF_CONTENT_TYPE, pdfHeaderOffset } from './pdf-detect.js';

export interface FetchProtectedOptions extends FetchPolicyOptions {
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  /** The Accept-Language of a page request; default DEFAULT_ACCEPT_LANGUAGE, '' sends none (P2A-116; none on the
   *  wire since 0.5.3, before it Node's fetch put its own `*` there: P2A-104). */
  acceptLanguage?: string;
  acceptContentTypes?: RegExp;
  /** Stops the fetch like its timeout does. Default: the signal of an enclosing runWithFetchSignal(). */
  signal?: AbortSignal;
  /**
   * Also accept a PDF (0.5.0, P2A-098): an answer typed `application/pdf` or `application/x-pdf`, or an untyped or
   * octet-stream answer whose first 1,024 bytes hold `%PDF-` (pdf-detect.ts). Its bytes come back in `pdf`.
   */
  pdf?: boolean;
  /** The most PDF bytes read (default DEFAULT_MAX_PDF_BYTES, 32 MiB); `maxBytes` stays the cap for everything else. */
  maxPdfBytes?: number;
}

export interface FetchProtectedResult {
  /** The body as UTF-8 text; empty when the body is a PDF (`pdf`). */
  text: string;
  /** The body's bytes when it is a PDF (only with the `pdf` option). */
  pdf?: Buffer;
  finalUrl: string;
  contentType: string;
  bytesRead: number;
  statusCode: number;
  /** Every redirect followed on the way to `finalUrl`, in order (0.4.35). */
  redirects: FetchLogRedirect[];
  /**
   * The headers by which the server labels its answer as written for AI clients, as `Name: value` strings
   * (ai-document.ts; `X-Human-Access: not-intended`...); empty when there is none (0.4.37, P2A-091).
   */
  audienceLabels?: string[];
}

// The product token stays `page2ai-core` (rules sites wrote for it keep matching); the link names the page that
// tells a site owner what this fetcher is and how to keep it out (RFC 9309 2.2.1; DECISIONS T338).
export const DEFAULT_UA = `page2ai-core/${CORE_VERSION} (+https://page2ai.net/fetcher/)`;
// Firefox's default for an en-US install. Before 0.4.32 core set none, and Node's fetch then sends `*`, which
// Google's developer pages answer with a machine translation into a random language: Polish (T334), Chinese (T339),
// Thai, Portuguese, German, Hindi (T318) (P2A-116, P2A-104). Measured T384 on three such pages: `*` 3 of 9 answers
// translated, this value 0 of 9, no header at all 0 of 9.
export const DEFAULT_ACCEPT_LANGUAGE = 'en-US,en;q=0.5';
const DEFAULT_TIMEOUT = 15000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;  // 10 MB
const DEFAULT_ACCEPT = /^(text\/html|text\/markdown|text\/x-markdown|text\/plain|application\/xhtml\+xml)/i;
// Firefox 132 and later, top-level navigation (MDN, "List of default Accept values", read 2026-10-17:
// https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Content_negotiation/List_of_default_Accept_values).
// A server that answered this header with Markdown would answer every Firefox user with it.
export const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
/** A robots.txt request asks for plain text (RFC 9309 2.3: the file is text/plain). */
const ROBOTS_ACCEPT = 'text/plain,*/*;q=0.8';
const MAX_REDIRECTS = 10;
/** RFC 9309 2.3.1.2: at least five redirects for robots.txt, past them it MAY be read as unavailable (Google: 404). */
const ROBOTS_MAX_REDIRECTS = 5;

// TLS cipher list for every outgoing connection: Mozilla's "intermediate" configuration, guidelines 6.0
// (https://ssl-config.mozilla.org/guidelines/6.0.json, read 2026-11-12): the three TLS 1.3 suites, then the six
// TLS 1.2 suites with ECDHE and AEAD (GCM, ChaCha20). Node's default list (24 entries on Node 24) also offers CBC
// and DHE suites, and Cloudflare's bot checks challenge that handshake whatever the User-Agent says. Measured
// 2026-11-12 from one PC with this module's own User-Agent: npmjs.com, openai.com and medium.com answered 403
// `cf-mitigated: challenge` to Node's default list and 200 with the page to this one, as they did to curl. The
// User-Agent does not change: a site still sees page2ai by name and can refuse it by name.
export const TLS_CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
].join(':');

// 'mozilla' = TLS_CIPHERS; 'node-default' = whatever Node offers, used once for a server that refused the first.
export type TlsProfile = 'mozilla' | 'node-default';
const tlsOptionsFor = (profile: TlsProfile): { ciphers?: string } =>
  profile === 'mozilla' ? { ciphers: TLS_CIPHERS } : {};

// The handshake failed on the protocol or the cipher list: the server sent a handshake_failure,
// protocol_version or insufficient_security alert, or nothing on offer matched. OpenSSL 3.0 (Node 20, 22)
// names the first alert `ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE`, OpenSSL 3.5 (Node 24)
// `ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE` (measured 2026-11-12). Certificate errors (CERT_HAS_EXPIRED,
// ERR_TLS_CERT_ALTNAME_INVALID, ...) do not match: another cipher list cannot fix them.
const TLS_NEGOTIATION_CODE =
  /^ERR_SSL_(?:(?:SSLV3|SSL\/TLS|TLSV1)_ALERT_(?:HANDSHAKE_FAILURE|PROTOCOL_VERSION|INSUFFICIENT_SECURITY)|NO_SHARED_CIPHER|NO_CIPHERS_AVAILABLE|NO_SUITABLE_SIGNATURE_ALGORITHM)$/;
export const isTlsNegotiationFailure = (err: unknown): boolean => {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && TLS_NEGOTIATION_CODE.test(code)) return true;
  }
  return false;
};

/** Where some FetchProtectionErrors come from, for a caller that must tell them apart (loadRobotsTxt does). */
// fetchAndConvert adds two (0.4.37): `markdown-copy`, Markdown sent for a page address, and `ai-document`, a text answer
// the server labels as written for AI clients (P2A-091).
// The `pdf-` codes (0.5.0, P2A-098) come with the `pdf` option only: `pdf-not-pdf` and `pdf-too-large` from the fetch,
// the others from the reader (pdf.ts).
export type FetchProtectionCode =
  | 'redirect' | 'ssrf' | 'dns' | 'no-body' | 'bot-wall' | 'markdown-copy' | 'ai-document'
  | 'pdf-not-pdf' | 'pdf-too-large' | 'pdf-encrypted' | 'pdf-no-text' | 'pdf-broken' | 'pdf-page-range' | 'pdf-timeout'
  | 'pdf-memory' | 'pdf-reader-missing' | 'pdf-reader-version' | 'pdf-node-version';

export class FetchProtectionError extends Error {
  /** The message without its `fetch-protected:` prefix and url suffix. */
  public readonly reason: string;
  constructor(reason: string, public readonly url: string, public readonly code?: FetchProtectionCode) {
    super(`fetch-protected: ${reason} (url: ${url})`);
    this.name = 'FetchProtectionError';
    this.reason = reason;
  }
}

/** A TLS certificate failure, named (tls-chain.ts); `cause` is Node's own error. */
export class TlsCertificateError extends FetchProtectionError {
  constructor(public readonly failure: TlsFailure, host: string, url: string, note: string | undefined, cause: unknown) {
    super(describeTlsFailure(failure, host, note), url);
    this.name = 'TlsCertificateError';
    Object.defineProperty(this, 'cause', { value: cause, enumerable: false, writable: true, configurable: true });
  }
}

/**
 * Why robots.txt kept a page from being requested; `target` is the refused path and query, `agent` the product
 * token of the group (never the line as written), `readAs` the form of the path the rule matched when it was not
 * the path itself (merged slashes or a decoded %2F), `redirected` true when the refused URL is a redirect hop of
 * the requested one (P2A-119). `unreachable` (the robots.txt could not be read, `reason` says how, and no copy of the
 * last 30 days is kept) is raised only under setRobotsUnreachablePolicy('refuse') (0.5.5); by default such a file
 * writes no rule, so the page is requested (0.4.32).
 */
export type RobotsRefusal =
  | { kind: 'disallowed'; robotsUrl: string; target: string; agent: string; rule: RobotsRule; readAs?: string; redirected?: true }
  | { kind: 'unreachable'; robotsUrl: string; target: string; reason: string; redirected?: true }
  | {
    kind: 'crawl-delay'; robotsUrl: string; target: string; agent: string; crawlDelaySeconds: number;
    retryAfterMs: number; redirected?: true;
  };

const SHOWN_PATH_MAX = 120;

// A path in a refusal message is text a site wrote (a rule) or chose (a redirect): it is shown percent-encoded,
// with `"`, `\` and backquote encoded too and every space as %20, and cut at SHOWN_PATH_MAX characters, so it can
// neither close the quotes nor carry words such as "HTTP 200 ", which the MCP reads as the page's status.
const shownPath = (s: string): string => {
  const encoded = normalizeRobotsPath(s).replace(/["\\`]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return encoded.length > SHOWN_PATH_MAX ? `${encoded.slice(0, SHOWN_PATH_MAX)}...` : encoded;
};

const describeRobotsRefusal = (r: RobotsRefusal): string => {
  const site = new URL(r.robotsUrl).origin;
  if (r.kind === 'disallowed') {
    const readAs = r.readAs === undefined ? '' : ` (read as ${shownPath(r.readAs)})`;
    const rule = `group "User-agent: ${r.agent}", rule "${r.rule.allow ? 'Allow' : 'Disallow'}: ` +
      `${shownPath(r.rule.path)}" (line ${r.rule.line})`;
    // A hop: the requested page sent Page2AI elsewhere (often a bot wall), and that address is the one refused.
    if (r.redirected) {
      return `the requested page redirected to ${site}${shownPath(r.target)}, and robots.txt of ${site} disallows ` +
        `that path${readAs} for Page2AI: ${rule}; the redirect was not followed (RFC 9309)`;
    }
    return `robots.txt of ${site} disallows ${shownPath(r.target)}${readAs} for Page2AI: ${rule}; ` +
      'the page was not requested (RFC 9309)';
  }
  if (r.kind === 'unreachable') {
    const unread = `robots.txt of ${site} could not be read (${r.reason}) and no copy read in the last 30 days is ` +
      'kept, and RFC 9309 reads such a file as disallowing the whole site';
    const kept = `the answer is kept for ${ROBOTS_RETRY_TTL_MS / 60000} minutes`;
    if (r.redirected) {
      return `the requested page redirected to ${site}${shownPath(r.target)}, and ${unread}, so the redirect was not ` +
        `followed; ${kept}`;
    }
    return `${unread}, so ${shownPath(r.target)} was not requested; ${kept}`;
  }
  const s = Math.ceil(r.retryAfterMs / 1000);
  const delay = `asks for ${r.crawlDelaySeconds} s between requests (Crawl-delay, group "User-agent: ${r.agent}"), ` +
    `and the next free start is ${s} s away, longer than this request can wait (at most ` +
    `${CRAWL_DELAY_MAX_WAIT_MS / 1000} s)`;
  if (r.redirected) {
    return `the requested page redirected to ${site}${shownPath(r.target)}, and robots.txt of ${site} ${delay}; ` +
      'the redirect was not followed';
  }
  return `robots.txt of ${site} ${delay}; ${shownPath(r.target)} was not requested`;
};

/** robots.txt (RFC 9309) kept the page from being requested (robots-txt.ts). */
export class RobotsTxtError extends FetchProtectionError {
  constructor(public readonly refusal: RobotsRefusal, url: string) {
    super(describeRobotsRefusal(refusal), url);
    this.name = 'RobotsTxtError';
  }
}

/**
 * The site answered with its bot protection instead of the page (bot-wall.ts): a challenge, a CAPTCHA, a block page,
 * or a redirect to its bot check. `status` is the status of that answer (the redirect's own for kind 'redirect').
 */
export class BotWallError extends FetchProtectionError {
  constructor(public readonly wall: BotWall, public readonly status: number, statusText: string, url: string) {
    super(describeBotWall(wall, status, statusText), url, 'bot-wall');
    this.name = 'BotWallError';
  }
}

// An issuer certificate download (tls-chain.ts): small, quick, any content type (checked by signature, not label).
const ISSUER_TIMEOUT_MS = 5000;
const ISSUER_MAX_BYTES = 64 * 1024;
const ANY_CONTENT_TYPE = /(?:)/;

const stripBom = (s: string): string => s.replace(/^﻿/, '');

const normalizeHost = (hostname: string): string => {
  let h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.length > 1 && h.endsWith('.')) h = h.slice(0, -1);
  return h;
};

const isIpv4Literal = (host: string): boolean =>
  /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

// Read HTTPS_PROXY / HTTP_PROXY / NO_PROXY from env and return the proxy URL
// for this target, or null when the request should go direct.
// Lowercase env vars take precedence (curl, wget, Node convention).
export const getProxyForUrl = (target: URL): string | null => {
  const noProxy = process.env.no_proxy || process.env.NO_PROXY || '';
  if (noProxy === '*') return null;

  const hostname = normalizeHost(target.hostname);
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');

  for (const entry of noProxy.split(',')) {
    const raw = entry.trim().toLowerCase();
    if (!raw) continue;
    const [patternHost, patternPort] = raw.split(':');
    if (patternPort && patternPort !== port) continue;
    if (!patternHost) continue;
    if (hostname === patternHost) return null;
    const dotted = patternHost.startsWith('.') ? patternHost : '.' + patternHost;
    if (hostname.endsWith(dotted)) return null;
  }

  const proxy =
    target.protocol === 'https:'
      ? process.env.https_proxy || process.env.HTTPS_PROXY
      : process.env.http_proxy || process.env.HTTP_PROXY;

  return proxy || null;
};

// Node's fetch adds `accept-language: *` to a request that sets none (the Fetch standard lets a user agent append
// one; undici appends `*`). A request meant to carry none - robots.txt, an issuer download, a page with
// acceptLanguage '' - goes out through dropAcceptLanguage, which takes the header out of what is sent (P2A-104).
const isAcceptLanguage = (name: unknown): boolean => String(name).toLowerCase() === 'accept-language';
type DispatchHeaders = Dispatcher.DispatchOptions['headers'];
export const _withoutAcceptLanguage = (headers: DispatchHeaders): DispatchHeaders => {
  if (headers == null) return headers;
  if (Array.isArray(headers) && !Array.isArray(headers[0])) {
    // The flat form: name, value, name, value ...
    const flat: string[] = [];
    for (let i = 0; i + 1 < headers.length; i += 2) if (!isAcceptLanguage(headers[i])) flat.push(headers[i], headers[i + 1]);
    return flat;
  }
  if (typeof (headers as Iterable<unknown>)[Symbol.iterator] === 'function') {
    return [...(headers as Iterable<[string, string | string[] | undefined]>)].filter(([name]) => !isAcceptLanguage(name));
  }
  return Object.fromEntries(
    Object.entries(headers as Record<string, string | string[] | undefined>).filter(([name]) => !isAcceptLanguage(name)),
  ) as DispatchHeaders;
};
const dropAcceptLanguage: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (opts, handler) =>
  dispatch({ ...opts, headers: _withoutAcceptLanguage(opts.headers) }, handler);

// `ca`, when given, replaces Node's trust list for this agent: the default list plus fetched intermediates.
const createPinnedAgent = (
  addrs: { address: string; family: number }[],
  profile: TlsProfile,
  ca?: readonly string[],
): Agent =>
  new Agent({
    connect: {
      ...tlsOptionsFor(profile),
      ...(ca ? { ca: [...ca] } : {}),
      lookup: (
        _hostname: string,
        options: { all?: boolean },
        callback: Function,
      ) => {
        if (options.all) {
          callback(null, addrs);
        } else {
          callback(null, addrs[0].address, addrs[0].family);
        }
      },
    },
  });

/** Test-only: the dispatcher a hostname's hop uses without a proxy. */
export const _createPinnedAgent = createPinnedAgent;

// The per-host throttle lives in host-throttle.ts.
export { CRAWL_DELAY_MAX_WAIT_MS, _bookedHosts, _resetHostThrottle, _waitForHost } from './host-throttle.js';

/** What a page fetch went through, for the logs (fetch-log.ts). */
interface FetchTrack {
  /** Every redirect followed, in order. */
  redirects: FetchLogRedirect[];
  /** robots.txt files that could not be read (no rule applied). */
  robotsUnread: { file: string; reason: string }[];
  /** The last URL requested or refused. */
  lastUrl?: string;
  /** The last answer that was not a redirect. */
  answer?: { status: number; headers: Record<string, string> };
}

// Answer headers a log keeps: the ones that tell a bot wall, a rate limit or a sign-in from an error.
const LOGGED_HEADERS = [
  'server', 'content-type', 'retry-after', 'cf-mitigated', 'x-amzn-waf-action', 'x-datadome', 'www-authenticate',
];
const loggedHeaders = (h: Headers): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const name of LOGGED_HEADERS) {
    const v = h.get(name);
    if (v) out[name] = v.slice(0, 200);
  }
  return out;
};

interface RawFetchResult {
  body: Buffer;
  finalUrl: string;
  contentType: string;
  bytesRead: number;
  statusCode: number;
  /** The Cache-Control header of a robots.txt answer (loadRobotsTxt reads its max-age). */
  cacheControl?: string;
  /** A page answer's AI-audience labels (ai-document.ts), possibly empty. */
  audienceLabels?: string[];
  /** The body is a PDF (only with the `pdf` option). */
  pdf?: boolean;
}

const bytesText = (n: number): string => n.toLocaleString('en-US');

const errorText = (e: unknown): string => {
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : e instanceof Error ? e.message : String(e);
};

// What a request is for. A page is checked against the robots.txt of every origin it goes to and throttled
// per host. An issuer download (tls-chain.ts) is throttled and starts no chain completion of its own. A
// robots.txt request is neither checked nor throttled, returns any final status instead of throwing, and keeps
// at most ROBOTS_PARSE_LIMIT bytes.
type FetchMode = 'page' | 'issuer' | 'robots';

const ROBOTS_TIMEOUT_MS = 8000;
/** A robots.txt the site refused us (4xx other than 404, 410, 429): asked for again after an hour. */
const ROBOTS_REFUSED_TTL_MS = 60 * 60 * 1000;

const isAbortError = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';

const robotsFailureText = (e: unknown): string => {
  if (isAbortError(e)) return `no answer within ${ROBOTS_TIMEOUT_MS / 1000} s`;
  if (e instanceof FetchProtectionError) return e.reason;
  const cause = (e as { cause?: { code?: unknown } }).cause?.code;
  return typeof cause === 'string' ? cause : errorText(e);
};

/** The shortest time a robots.txt answer is kept (a max-age below it, no-cache, no-store). */
const ROBOTS_MIN_TTL_MS = 60 * 1000;

// How long a robots.txt read with 2xx is kept: RFC 9309 2.4 lets a crawler use standard cache control, and Google
// "may increase or decrease the cache lifetime based on max-age"; kept between ROBOTS_MIN_TTL_MS and 24 hours.
const robotsTtlMs = (cacheControl: string | undefined): number => {
  const cc = (cacheControl ?? '').toLowerCase();
  if (/(?:^|,)\s*no-(?:store|cache)\b/.test(cc)) return ROBOTS_MIN_TTL_MS;
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/.exec(cc);
  if (!maxAge) return ROBOTS_TTL_MS;
  return Math.min(ROBOTS_TTL_MS, Math.max(ROBOTS_MIN_TTL_MS, Number(maxAge[1]) * 1000));
};

// One robots.txt request and what it comes to (RFC 9309 2.3.1). Every call that waits for it shares it, so it
// runs on its own signal: no caller's stop ends it, its own timeout (ROBOTS_TIMEOUT_MS) does.
const loadRobotsTxt = async (robotsUrl: string, opts: FetchProtectedOptions): Promise<RobotsState> => {
  try {
    const r = await fetchProtectedRaw(robotsUrl, {
      timeoutMs: ROBOTS_TIMEOUT_MS,
      maxBytes: ROBOTS_PARSE_LIMIT,
      acceptContentTypes: ANY_CONTENT_TYPE,
      userAgent: opts.userAgent,
      signal: new AbortController().signal,
      allowedPorts: opts.allowedPorts,
      extraBlockedIps: opts.extraBlockedIps,
    }, 'robots');
    const status = r.statusCode;
    if (status >= 200 && status < 300) {
      // Only the groups Page2AI reads are kept: a 500 KiB file of rules for others costs no memory.
      const robots = keepApplicableGroups(parseRobotsTxt(r.body.toString('utf-8')));
      return { kind: 'rules', robots, ttlMs: robotsTtlMs(r.cacheControl) };
    }
    // 2.3.1.4: a server error means complete disallow. 429 is read as one too: Google's table treats every 4xx
    // "except 429" as no robots.txt (https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec,
    // read 2026-12-01), and a 429 asks for less traffic, not for none of the rules.
    if (status === 429 || status >= 500) {
      return { kind: 'unreachable', reason: `status ${status}`, ttlMs: ROBOTS_RETRY_TTL_MS };
    }
    // 2.3.1.3: any other status means no rules apply.
    const ttlMs = status === 404 || status === 410 ? ROBOTS_TTL_MS : ROBOTS_REFUSED_TTL_MS;
    return { kind: 'none', reason: `status ${status}`, ttlMs };
  } catch (e) {
    // The page's own request would fail on the same certificate, and names it.
    if (e instanceof TlsCertificateError) throw e;
    // A redirect loop, a broken redirect or one to an address the guard never opens: the rules cannot be had,
    // so none apply (2.3.1.2; Google reads such a chain as a 404). A name that does not resolve is unreachable.
    if (e instanceof FetchProtectionError && (e.code === 'redirect' || e.code === 'ssrf' || e.code === 'no-body')) {
      return { kind: 'none', reason: e.reason, ttlMs: ROBOTS_RETRY_TTL_MS };
    }
    return { kind: 'unreachable', reason: robotsFailureText(e), ttlMs: ROBOTS_RETRY_TTL_MS };
  }
};

// The origin whose robots.txt applies: `example.com.` is the site `example.com` (one cache entry, one request).
// URL.origin has already lower-cased the host, punycoded it and dropped a default port.
const robotsOrigin = (target: URL): string => {
  const h = target.hostname;
  const host = h.length > 1 && h.endsWith('.') ? h.slice(0, -1) : h;
  return `${target.protocol}//${host}${target.port ? `:${target.port}` : ''}`;
};

// Forms in which a server may read the same path: runs of `/` merged (nginx merge_slashes) and an encoded `/`
// decoded. A path that any of them disallows is refused (fail closed, no extra request); the query is kept as is.
const robotsPathVariants = (pathname: string, search: string): string[] => {
  const merged = pathname.replace(/\/{2,}/g, '/');
  const decoded = pathname.replace(/%2F/gi, '/').replace(/\/{2,}/g, '/');
  return [...new Set([merged, decoded])].filter((p) => p !== pathname).map((p) => p + search);
};

// The robots.txt of `target`'s origin, read or cached. Throws RobotsTxtError when it keeps the page from being
// requested; otherwise returns its decision (for the Crawl-delay) or nothing when no rules apply. `signal` stops
// only this call's wait for a shared read.
const checkRobotsTxt = async (
  target: URL,
  rawUrl: string,
  opts: FetchProtectedOptions,
  signal: AbortSignal,
  redirected: boolean,
  track?: FetchTrack,
): Promise<{ robotsUrl: string; decision?: RobotsDecision }> => {
  const origin = robotsOrigin(target);
  const robotsUrl = `${origin}/robots.txt`;
  const path = target.pathname + target.search;
  // The robots.txt URI is implicitly allowed (2.2.2), however it is written.
  if (normalizeRobotsUrlPath(path) === '/robots.txt') return { robotsUrl };
  const state = await robotsStateFor(origin, () => loadRobotsTxt(robotsUrl, opts), signal);
  // A file that cannot be read (5xx, 429, no answer) and has no good copy of the last 30 days (robotsStateFor keeps
  // one as 'rules', and it applies above all else). By default only a rule written in the file keeps a page out (the
  // owner, T339): the page is requested, and the log says the file was not read. Under
  // setRobotsUnreachablePolicy('refuse') (the signed hosted server, T389) it is not requested: RFC 9309 2.3.1.4,
  // "complete disallow".
  if (state.kind === 'unreachable') {
    track?.robotsUnread.push({ file: robotsUrl, reason: state.reason });
    if (getRobotsUnreachablePolicy() === 'refuse') {
      throw new RobotsTxtError({
        kind: 'unreachable',
        robotsUrl,
        target: path,
        reason: state.reason,
        ...(redirected ? { redirected: true as const } : {}),
      }, rawUrl);
    }
    return { robotsUrl };
  }
  if (state.kind === 'none') return { robotsUrl };
  const decision = evaluateRobots(state.robots, path);
  let refused: { decision: RobotsDecision; readAs?: string } | undefined =
    decision.allowed ? undefined : { decision };
  for (const variant of refused ? [] : robotsPathVariants(target.pathname, target.search)) {
    const d = evaluateRobots(state.robots, variant);
    if (!d.allowed) {
      refused = { decision: d, readAs: variant };
      break;
    }
  }
  if (refused?.decision.rule) {
    throw new RobotsTxtError({
      kind: 'disallowed',
      robotsUrl,
      target: path,
      agent: refused.decision.agent ?? '*',
      rule: refused.decision.rule,
      ...(refused.readAs === undefined ? {} : { readAs: refused.readAs }),
      ...(redirected ? { redirected: true as const } : {}),
    }, rawUrl);
  }
  return { robotsUrl, decision };
};

// The fetch itself, returning bytes.
// The first `max` bytes of an answer's body as text, then the rest is dropped. Best effort: an error while reading
// returns what came, so a refusal is never turned into another failure by this read.
const readPrefix = async (resp: Response, max: number): Promise<string> => {
  const reader = resp.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < max) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value.subarray(0, Math.min(value.byteLength, max - n)));
      n += value.byteLength;
    }
  } catch { /* what came is enough */ }
  try { await reader.cancel(); } catch { /* best effort */ }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf-8');
};

const fetchProtectedRaw = async (
  rawUrl: string,
  opts: FetchProtectedOptions,
  mode: FetchMode,
  track?: FetchTrack,
): Promise<RawFetchResult> => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const ua = opts.userAgent ?? DEFAULT_UA;
  const acceptLanguage = opts.acceptLanguage ?? DEFAULT_ACCEPT_LANGUAGE;
  const accept = opts.acceptContentTypes ?? DEFAULT_ACCEPT;
  // Before any wait or request: a policy that does not parse fails the call (fetch-policy.ts).
  const policy = resolveFetchPolicy(opts);

  // The timeout runs from this call's first request: the robots.txt read and the wait for the host come before it.
  // A later hop's wait for its host comes out of it.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerArmedAt: number | undefined;
  const armTimer = (): void => {
    if (timer !== undefined) return;
    timerArmedAt = Date.now();
    timer = setTimeout(() => controller.abort(), timeoutMs);
  };
  // A caller's signal ends the fetch the way the timeout does (an AbortError).
  const outer = opts.signal ?? currentFetchSignal();
  const onOuterAbort = (): void => controller.abort();
  if (outer?.aborted) controller.abort();
  else outer?.addEventListener('abort', onOuterAbort, { once: true });

  // Issuer downloads for a chain completion: the same guard, policy, User-Agent and abort signal as this fetch.
  const fetchIssuer = cachedIssuerFetch(async (url) =>
    (await fetchProtectedRaw(url, {
      timeoutMs: ISSUER_TIMEOUT_MS,
      maxBytes: ISSUER_MAX_BYTES,
      acceptContentTypes: ANY_CONTENT_TYPE,
      userAgent: ua,
      signal: controller.signal,
      allowedPorts: opts.allowedPorts,
      extraBlockedIps: opts.extraBlockedIps,
    }, 'issuer')).body);

  try {
    // Follow redirects by hand: validate every hop (string checks + DNS)
    // BEFORE connecting to it, AND pin the connection to the validated IPs
    // so a DNS rebinding between our check and the connect cannot redirect
    // the socket to an internal address.
    let currentUrl = rawUrl;
    let resp: Response;
    let hops = 0;
    for (;;) {
      const parsed = assertSafeUrl(currentUrl);
      assertPortAllowed(parsed, policy, currentUrl);
      const host = normalizeHost(parsed.hostname);
      const proxyUrl = getProxyForUrl(parsed);
      let addrs: { address: string; family: number }[] | null = null;

      if (isIpv4Literal(host) || host.includes(':')) {
        assertAddressAllowed(host, host, policy, currentUrl);
      } else {
        addrs = await resolveAndValidate(host, currentUrl);
        for (const { address } of addrs) assertAddressAllowed(address, host, policy, currentUrl);
      }

      // The robots.txt of this hop's origin, before any request to it (RFC 9309); then the host's turn: always at
      // the first hop, at a later hop when its robots.txt sets a Crawl-delay (see host-throttle.ts).
      let robots: { robotsUrl: string; decision?: RobotsDecision } | undefined;
      if (track) track.lastUrl = currentUrl;
      if (mode === 'page' && _robotsTxtCheck.enabled) {
        robots = await checkRobotsTxt(parsed, rawUrl, opts, controller.signal, hops > 0, track);
      }
      const crawlDelaySeconds = robots?.decision?.crawlDelaySeconds;
      if (mode !== 'robots' && (hops === 0 || crawlDelaySeconds !== undefined)) {
        const intervalMs = Math.max(HOST_MIN_INTERVAL_MS, (crawlDelaySeconds ?? 0) * 1000);
        const waitMs = hostWaitMs(host, intervalMs);
        const leftMs = timerArmedAt === undefined ? Infinity : timeoutMs - (Date.now() - timerArmedAt);
        if (waitMs > Math.min(CRAWL_DELAY_MAX_WAIT_MS, leftMs)) {
          if (robots && crawlDelaySeconds !== undefined) {
            throw new RobotsTxtError({
              kind: 'crawl-delay',
              robotsUrl: robots.robotsUrl,
              target: parsed.pathname + parsed.search,
              agent: robots.decision?.agent ?? '*',
              crawlDelaySeconds,
              retryAfterMs: waitMs,
              ...(hops > 0 ? { redirected: true as const } : {}),
            }, rawUrl);
          }
          throw new FetchProtectionError(
            `requests to ${host} are spaced ${intervalMs / 1000} s apart and the next free start is ` +
              `${Math.ceil(waitMs / 1000)} s away, longer than the ${CRAWL_DELAY_MAX_WAIT_MS / 1000} s Page2AI ` +
              'waits; the page was not requested',
            rawUrl,
          );
        }
        const wait = bookHost(host, waitMs, intervalMs);
        if (wait > 0) await sleep(wait, controller.signal);
      }
      // Through a proxy the proxy resolves the target (see the header); otherwise the socket is pinned
      // to the validated addresses. An IP literal needs no pinning, only the TLS options.
      const makeDispatcher = (profile: TlsProfile, ca?: readonly string[]): Agent | ProxyAgent => {
        const tlsOptions = { ...tlsOptionsFor(profile), ...(ca ? { ca: [...ca] } : {}) };
        if (proxyUrl) return new ProxyAgent({ uri: proxyUrl, requestTls: tlsOptions });
        if (addrs) return createPinnedAgent(addrs, profile, ca);
        return new Agent({ connect: tlsOptions });
      };
      const send = async (profile: TlsProfile, ca?: readonly string[]): Promise<Response> => {
        const agent = makeDispatcher(profile, ca);
        // Only a page request with a language names one; every other request goes out with none.
        const sendsLanguage = mode === 'page' && !!acceptLanguage;
        try {
          return await fetch(currentUrl, {
            signal: controller.signal,
            headers: {
              'user-agent': ua,
              accept: mode === 'robots' ? ROBOTS_ACCEPT : BROWSER_ACCEPT,
              ...(sendsLanguage ? { 'accept-language': acceptLanguage } : {}),
              // Web Bot Auth (web-bot-auth.ts): only when a program set a signer; a fresh signature per send.
              ...requestSignatureHeaders(parsed, mode),
            },
            redirect: 'manual',
            dispatcher: sendsLanguage ? agent : agent.compose(dropAcceptLanguage),
          } as RequestInit);
        } finally {
          agent.close().catch(() => {});
        }
      };

      // Completes the chain this hop's server sent (tls-chain.ts) on a connection to the address this hop
      // validated: the trust list for one retry, or a note that says why it could not be completed.
      const completeHopChain = async (profile: TlsProfile): Promise<{ ca?: string[]; note: string }> => {
        if (proxyUrl) return { note: 'the chain is not completed through a proxy' };
        let peer;
        try {
          peer = await readPeerChain({
            address: addrs ? addrs[0].address : host,
            port: effectivePort(parsed),
            servername: host,
            ciphers: tlsOptionsFor(profile).ciphers,
            signal: controller.signal,
          });
        } catch (e) {
          return { note: `its certificates could not be read to complete the chain (${errorText(e)})` };
        }
        const done = await completeChain({ peer, fetchIssuer, roots: defaultCaCertificates() });
        if (!done.ok) return { note: `the chain could not be completed: ${done.reason}` };
        return {
          ca: done.ca,
          note: `the chain was completed with the certificate from ${done.sources.join(' and ')} and still does not verify`,
        };
      };

      // One hop and its recoveries. A server that speaks none of TLS_CIPHERS (TLS 1.2 with CBC suites
      // only) refuses the handshake before any HTTP is sent: the same hop once more with Node's default
      // list. A chain sent without its intermediate is completed and the hop retried once (P2A-085).
      // Any other certificate failure is thrown named.
      const sendHop = async (): Promise<Response> => {
        let profile: TlsProfile = 'mozilla';
        let ca: string[] | undefined;
        let note: string | undefined;
        for (;;) {
          try {
            return await send(profile, ca);
          } catch (err) {
            if (controller.signal.aborted) throw err;
            if (profile === 'mozilla' && isTlsNegotiationFailure(err)) {
              profile = 'node-default';
              continue;
            }
            const failure = classifyTlsFailure(err);
            if (!failure) throw err;
            if (failure.kind === 'incomplete-chain' && mode !== 'issuer' && note === undefined) {
              const done = await completeHopChain(profile);
              if (controller.signal.aborted) throw controller.signal.reason ?? err;
              note = done.note;
              if (done.ca) {
                ca = done.ca;
                continue;
              }
            }
            throw new TlsCertificateError(failure, host, rawUrl, note, err);
          }
        }
      };

      armTimer();
      resp = await sendHop();

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) {
          throw new FetchProtectionError(
            `HTTP ${resp.status} redirect without a Location header`,
            rawUrl,
            'redirect',
          );
        }
        try { await resp.body?.cancel(); } catch { /* best effort */ }
        hops++;
        const maxRedirects = mode === 'robots' ? ROBOTS_MAX_REDIRECTS : MAX_REDIRECTS;
        if (hops > maxRedirects) {
          throw new FetchProtectionError(`more than ${maxRedirects} redirects`, rawUrl, 'redirect');
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new FetchProtectionError(`unparseable redirect Location "${location}"`, rawUrl, 'redirect');
        }
        track?.redirects.push({ from: currentUrl, status: resp.status, to: nextUrl });
        // A redirect to the site's bot check is not followed: that page is never the one asked for (P2A-097).
        const redirectWall = mode === 'page' ? wallFromRedirect(nextUrl) : null;
        if (redirectWall) {
          if (track) {
            track.lastUrl = nextUrl;
            track.answer = { status: resp.status, headers: loggedHeaders(resp.headers) };
          }
          throw new BotWallError(redirectWall, resp.status, resp.statusText, rawUrl);
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    const finalUrl = currentUrl;
    const contentType = resp.headers.get('content-type') || '';
    if (track) track.answer = { status: resp.status, headers: loggedHeaders(resp.headers) };
    // A robots.txt request: the status is the answer (loadRobotsTxt), so it is returned, not thrown.
    if (mode === 'robots' && !resp.ok) {
      try { await resp.body?.cancel(); } catch { /* best effort */ }
      return { body: Buffer.alloc(0), finalUrl, contentType, bytesRead: 0, statusCode: resp.status };
    }
    // A bot wall (bot-wall.ts): named by its headers at any status, or by the first bytes of an error answer's body.
    if (mode === 'page') {
      const header = (name: string): string | null => resp.headers.get(name);
      let wall = wallFromHeaders(resp.status, header);
      if (!wall && !resp.ok) wall = wallFromErrorBody(resp.status, header, await readPrefix(resp, WALL_BODY_PREFIX_BYTES));
      if (wall) {
        try { await resp.body?.cancel(); } catch { /* best effort */ }
        throw new BotWallError(wall, resp.status, resp.statusText, rawUrl);
      }
    }
    // Every refusal from here on cancels the body: an unread body keeps its connection busy (P2A-098, T375).
    if (!resp.ok) {
      try { await resp.body?.cancel(); } catch { /* best effort */ }
      throw new FetchProtectionError(
        `HTTP ${resp.status} ${resp.statusText}, content-type=${contentType}`,
        rawUrl,
      );
    }
    // A PDF (0.5.0, P2A-098; pdf-detect.ts), only when the caller asked for PDFs: a body typed as a PDF, or a body
    // whose type says nothing, may be one; its first PDF_SNIFF_BYTES bytes decide. Without the option nothing here
    // changes the answer (the same refusal, the same caps).
    const pdfMode = mode === 'page' && opts.pdf === true;
    const pdfDeclared = pdfMode && PDF_CONTENT_TYPE.test(contentType);
    const pdfSniffed = pdfMode && !pdfDeclared && PDF_SNIFF_CONTENT_TYPE.test(contentType);
    if (!pdfDeclared && !pdfSniffed && !accept.test(contentType)) {
      try { await resp.body?.cancel(); } catch { /* best effort */ }
      throw new FetchProtectionError(
        `content-type "${contentType}" not in accepted set`,
        rawUrl,
      );
    }
    const maxPdfBytes = opts.maxPdfBytes ?? DEFAULT_MAX_PDF_BYTES;
    if (pdfDeclared) {
      const declared = Number(resp.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > maxPdfBytes) {
        try { await resp.body?.cancel(); } catch { /* best effort */ }
        throw new FetchProtectionError(
          `the PDF is ${bytesText(declared)} bytes (its Content-Length), over the ${bytesText(maxPdfBytes)}-byte cap for ` +
            'PDFs (maxPdfBytes)',
          rawUrl,
          'pdf-too-large',
        );
      }
    }

    // Read with size cap. reader.read() returns Uint8Array chunks; abort if
    // cumulative bytes exceed maxBytes to prevent OOM on malicious 100MB pages.
    const reader = resp.body?.getReader();
    if (!reader) {
      throw new FetchProtectionError('response body is null', rawUrl, 'no-body');
    }
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;
    // 'maybe-pdf' until PDF_SNIFF_BYTES bytes (or the whole body) came; 'not-pdf': typed as a PDF without being one,
    // read only as far as a bot wall or an error page needs.
    let kind = (pdfDeclared || pdfSniffed ? 'maybe-pdf' : 'text') as 'text' | 'pdf' | 'maybe-pdf' | 'not-pdf';
    const decide = async (): Promise<'text' | 'pdf' | 'not-pdf'> => {
      const head = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
      if (pdfHeaderOffset(head) >= 0) return 'pdf';
      if (pdfDeclared) return 'not-pdf';
      if (accept.test(contentType)) return 'text';
      try { await reader.cancel(); } catch { /* best effort */ }
      throw new FetchProtectionError(`content-type "${contentType}" not in accepted set`, rawUrl);
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytesRead += value.byteLength;
      chunks.push(value);
      if (kind === 'maybe-pdf' && bytesRead >= PDF_SNIFF_BYTES) kind = await decide();
      if (kind === 'not-pdf' && bytesRead > WALL_PAGE_MAX_BYTES) {
        try { await reader.cancel(); } catch { /* best effort */ }
        break;
      }
      const cap = kind === 'text' ? maxBytes : maxPdfBytes;
      if (bytesRead > cap) {
        try { await reader.cancel(); } catch { /* best effort */ }
        // robots.txt is read up to its parse limit and the rest ignored (RFC 9309 2.5).
        if (mode === 'robots') {
          chunks[chunks.length - 1] = value.subarray(0, value.byteLength - (bytesRead - maxBytes));
          bytesRead = maxBytes;
          break;
        }
        if (kind !== 'text') {
          throw new FetchProtectionError(
            `the PDF is more than ${bytesText(cap)} bytes, the cap for PDFs (maxPdfBytes)`,
            rawUrl,
            'pdf-too-large',
          );
        }
        throw new FetchProtectionError(
          `response body exceeds ${maxBytes} bytes cap`,
          rawUrl,
        );
      }
    }
    if (kind === 'maybe-pdf') kind = await decide();

    const body = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    // A 2xx wall page is small; a larger body is never checked (bot-wall.ts).
    if (mode === 'page' && kind !== 'pdf' && bytesRead <= WALL_PAGE_MAX_BYTES) {
      const okWall = wallFromOkBody(body.toString('utf-8'));
      if (okWall) throw new BotWallError(okWall, resp.status, resp.statusText, rawUrl);
    }
    if (kind === 'not-pdf') {
      const start = body.subarray(0, PDF_SNIFF_BYTES).toString('latin1');
      throw new FetchProtectionError(
        `the server labelled its answer "${contentType.split(';')[0]!.trim()}", but its first ${bytesText(PDF_SNIFF_BYTES)} ` +
          'bytes hold no %PDF- header, so it is not a PDF' +
          (/^\s*<(?:!doctype|html|head|body|\?xml|!--)/i.test(start) ? '; it starts like an HTML page (an error page?)' : ''),
        rawUrl,
        'pdf-not-pdf',
      );
    }
    const cacheControl = mode === 'robots' ? resp.headers.get('cache-control') ?? undefined : undefined;
    const audienceLabels = mode === 'page' ? aiAudienceLabels((name) => resp.headers.get(name)) : undefined;
    return { body, finalUrl, contentType, bytesRead, statusCode: resp.status, cacheControl, audienceLabels, pdf: kind === 'pdf' };
  } catch (e) {
    // Keep the SSRF reason visible to callers when a redirect hop was blocked.
    if (e instanceof SsrfBlockedError) {
      const dns = /\bDNS (?:resolution failed|returned no addresses)\b/.test(e.message);
      throw new FetchProtectionError(`blocked by SSRF guard: ${e.message}`, rawUrl, dns ? 'dns' : 'ssrf');
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
};

// The error and its causes, outermost first, and the first error code on the way (Node, undici, OpenSSL). The
// codes FetchProtectionError carries ('redirect', 'dns'...) are its own categories and become the log's reason.
const causeChain = (e: unknown): { causes: string[]; code?: string } => {
  const causes: string[] = [];
  let code: string | undefined;
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    const c = (x as { code?: unknown }).code;
    const own = x instanceof FetchProtectionError;
    if (code === undefined && typeof c === 'string' && !own) code = c;
    const name = x instanceof Error ? x.name : typeof x;
    const msg = x instanceof Error ? x.message : String(x);
    causes.push(`${name}${typeof c === 'string' && !own ? ` [${c}]` : ''}: ${msg}`.slice(0, 300));
  }
  return code === undefined ? { causes } : { causes, code };
};

// The step a failed page fetch stopped at (fetch-log.ts lists them).
const failureReason = (e: unknown): string => {
  if (isAbortError(e)) return 'timeout';
  if (e instanceof TlsCertificateError || isTlsNegotiationFailure(e)) return 'tls';
  if (e instanceof BotWallError) return 'bot-wall';
  if (e instanceof FetchProtectionError) {
    if (e.code?.startsWith('pdf-')) return e.code;
    if (e.code === 'redirect') return 'redirects';
    if (e.code === 'dns') return 'dns';
    if (e.code === 'ssrf') return 'blocked-address';
    if (e.code === 'no-body') return 'no-body';
    if (e.reason.startsWith('HTTP ')) return 'http-status';
    if (e.reason.startsWith('content-type ')) return 'content-type';
    if (e.reason.startsWith('response body exceeds')) return 'too-large';
    if (e.reason.startsWith('requests to ')) return 'host-queue';
    return 'other';
  }
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return 'network';
  return 'other';
};

// One line for refused.jsonl or failed.jsonl (fetch-log.ts), when a sink is set. A fetch the caller stopped is
// not the site's doing and is not logged.
const logFetchOutcome = (
  e: unknown,
  rawUrl: string,
  opts: FetchProtectedOptions,
  track: FetchTrack,
  startedAt: number,
): void => {
  if (!getFetchLogSink()) return;
  if ((opts.signal ?? currentFetchSignal())?.aborted) return;
  const url = logUrl(rawUrl);
  let site = '';
  try { site = new URL(rawUrl).hostname; } catch { /* not a URL: site stays empty */ }
  const base = {
    time: new Date().toISOString(),
    url,
    site,
    elapsed_ms: Date.now() - startedAt,
    user_agent: opts.userAgent ?? DEFAULT_UA,
    core: CORE_VERSION,
  };
  const last = track.lastUrl === undefined ? undefined : logUrl(track.lastUrl);
  const extra: Pick<FetchLogEntry, 'final_url' | 'redirects'> = {};
  if (last !== undefined && last !== url) extra.final_url = last;
  if (track.redirects.length > 0) {
    extra.redirects = track.redirects.map((r) => ({ from: logUrl(r.from), status: r.status, to: logUrl(r.to) }));
  }
  if (e instanceof RobotsTxtError) {
    const r = e.refusal;
    if (r.kind === 'unreachable') {
      // setRobotsUnreachablePolicy('refuse'): no rule refused it, the file that could not be read did.
      emitFetchLog({
        ...base,
        kind: 'refused',
        reason: 'robots.txt unreachable',
        message: e.reason,
        ...extra,
        robots_unread: track.robotsUnread,
      });
      return;
    }
    emitFetchLog({
      ...base,
      kind: 'refused',
      reason: r.kind === 'disallowed' ? 'robots.txt Disallow' : 'robots.txt Crawl-delay',
      message: e.reason,
      ...extra,
      robots: r.kind === 'disallowed'
        ? { file: r.robotsUrl, group: `User-agent: ${r.agent}`, rule: `${r.rule.allow ? 'Allow' : 'Disallow'}: ${r.rule.path}`, line: r.rule.line }
        : { file: r.robotsUrl, group: `User-agent: ${r.agent}`, crawl_delay_s: r.crawlDelaySeconds, retry_after_s: Math.ceil(r.retryAfterMs / 1000) },
    });
    return;
  }
  const reason = failureReason(e);
  const { causes, code } = causeChain(e);
  const entry: FetchLogEntry = {
    ...base,
    kind: 'failed',
    reason,
    message: reason === 'timeout'
      ? `no complete answer within ${(opts.timeoutMs ?? DEFAULT_TIMEOUT) / 1000} s`
      : e instanceof FetchProtectionError ? e.reason : e instanceof Error ? e.message : String(e),
    ...extra,
    causes,
    ...(e instanceof TlsCertificateError ? { code: e.failure.kind } : code === undefined ? {} : { code }),
  };
  if (track.answer && (['http-status', 'content-type', 'too-large', 'no-body', 'bot-wall'].includes(reason) || reason.startsWith('pdf-'))) {
    entry.status = track.answer.status;
    if (Object.keys(track.answer.headers).length > 0) entry.headers = track.answer.headers;
  }
  if (e instanceof BotWallError) entry.wall = e.wall.kind;
  if (track.robotsUnread.length > 0) entry.robots_unread = track.robotsUnread;
  emitFetchLog(entry);
};

export const fetchProtected = async (
  rawUrl: string,
  opts: FetchProtectedOptions = {},
): Promise<FetchProtectedResult> => {
  const startedAt = Date.now();
  const track: FetchTrack = { redirects: [], robotsUnread: [] };
  let r: RawFetchResult;
  try {
    r = await fetchProtectedRaw(rawUrl, opts, 'page', track);
  } catch (e) {
    try { logFetchOutcome(e, rawUrl, opts, track, startedAt); } catch { /* a log never changes the outcome */ }
    throw e;
  }
  return {
    text: r.pdf ? '' : stripBom(r.body.toString('utf-8')),
    ...(r.pdf ? { pdf: r.body } : {}),
    finalUrl: r.finalUrl,
    contentType: r.contentType,
    bytesRead: r.bytesRead,
    statusCode: r.statusCode,
    redirects: track.redirects,
    audienceLabels: r.audienceLabels ?? [],
  };
};
