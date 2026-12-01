// Hardened fetch for the Node MCP server:
// - SSRF guard with DNS resolution + pinning: every hop is checked (string +
//   DNS), and the connection is pinned to the validated addresses via an undici
//   Agent so a DNS rebinding between the check and the connect cannot reach
//   an internal address
// - Redirects followed MANUALLY (redirect: 'manual', max 10 hops) so an
//   internal target is rejected before the request is made, not after
// - robots.txt (RFC 9309, robots-txt.ts): the robots.txt of every origin a page request goes to is read (cached
//   per origin) before the request, and a path it disallows for Page2AI is not requested (RobotsTxtError); its
//   Crawl-delay spaces requests to the entry host, waiting at most CRAWL_DELAY_MAX_WAIT_MS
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

import { Agent, ProxyAgent } from 'undici';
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
  parseRobotsTxt,
  robotsStateFor,
  type RobotsDecision,
  type RobotsRule,
  type RobotsState,
} from './robots-txt.js';

export interface FetchProtectedOptions extends FetchPolicyOptions {
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  acceptContentTypes?: RegExp;
  /** Stops the fetch like its timeout does. Default: the signal of an enclosing runWithFetchSignal(). */
  signal?: AbortSignal;
}

export interface FetchProtectedResult {
  text: string;
  finalUrl: string;
  contentType: string;
  bytesRead: number;
  statusCode: number;
}

export const DEFAULT_UA = `page2ai-core/${CORE_VERSION} (+https://github.com/igorsaevets/page2ai-core)`;
const DEFAULT_TIMEOUT = 15000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;  // 10 MB
const DEFAULT_ACCEPT = /^(text\/html|text\/markdown|text\/x-markdown|text\/plain|application\/xhtml\+xml)/i;
// Firefox 132 and later, top-level navigation (MDN, "List of default Accept values", read 2026-10-17:
// https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Content_negotiation/List_of_default_Accept_values).
// A server that answered this header with Markdown would answer every Firefox user with it.
export const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const MAX_REDIRECTS = 10;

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

export class FetchProtectionError extends Error {
  /** The message without its `fetch-protected:` prefix and url suffix. */
  public readonly reason: string;
  constructor(reason: string, public readonly url: string) {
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

/** Why robots.txt kept a page from being requested; `target` is the refused path and query. */
export type RobotsRefusal =
  | { kind: 'disallowed'; robotsUrl: string; target: string; agent: string; rule: RobotsRule }
  | { kind: 'unreachable'; robotsUrl: string; target: string; reason: string }
  | { kind: 'crawl-delay'; robotsUrl: string; target: string; agent: string; crawlDelaySeconds: number; retryAfterMs: number };

const describeRobotsRefusal = (r: RobotsRefusal): string => {
  const site = new URL(r.robotsUrl).origin;
  if (r.kind === 'disallowed') {
    return `robots.txt of ${site} disallows ${r.target} for Page2AI: group "User-agent: ${r.agent}", rule ` +
      `"${r.rule.allow ? 'Allow' : 'Disallow'}: ${r.rule.path}" (line ${r.rule.line}); the page was not requested (RFC 9309)`;
  }
  if (r.kind === 'unreachable') {
    return `robots.txt of ${site} could not be read (${r.reason}), and RFC 9309 reads a robots.txt that cannot be ` +
      `read as disallowing the whole site, so ${r.target} was not requested; the answer is kept for ` +
      `${ROBOTS_RETRY_TTL_MS / 60000} minutes`;
  }
  const s = Math.ceil(r.retryAfterMs / 1000);
  return `robots.txt of ${site} asks for ${r.crawlDelaySeconds} s between requests (Crawl-delay, group "User-agent: ` +
    `${r.agent}"), and the requests already made leave the next free start ${s} s away, longer than the ` +
    `${CRAWL_DELAY_MAX_WAIT_MS / 1000} s Page2AI waits; ${r.target} was not requested, and a request ${s} s from now keeps the delay`;
};

/** robots.txt (RFC 9309) kept the page from being requested (robots-txt.ts). */
export class RobotsTxtError extends FetchProtectionError {
  constructor(public readonly refusal: RobotsRefusal, url: string) {
    super(describeRobotsRefusal(refusal), url);
    this.name = 'RobotsTxtError';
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

// Per-host rate limiting: prevents a looping agent from hammering one site.
// The Map survives across tool calls because the MCP server is a long-running
// process. Redirect hops within one fetchProtected call are not throttled
// against each other — only the entry-point host is rate-limited.
// Each request books its start before it waits, so concurrent requests to one host queue instead of all
// starting after the same wait. The interval is one second, or the Crawl-delay of the entry URL's robots.txt
// when that is longer; a request that would wait more than CRAWL_DELAY_MAX_WAIT_MS for a Crawl-delay is
// refused, never sent early.
const hostLastFetch = new Map<string, number>();
const HOST_MIN_INTERVAL_MS = 1000;
const HOST_MAP_CAP = 200;
/** The longest wait for a site's Crawl-delay; past it the request is refused (RobotsTxtError, `crawl-delay`). */
export const CRAWL_DELAY_MAX_WAIT_MS = 10_000;

/** How long a request to `host` must wait to keep `intervalMs` after the last booked start (0: none). */
const hostWaitMs = (host: string, intervalMs: number): number => {
  const last = hostLastFetch.get(host);
  return last === undefined ? 0 : Math.max(0, last + intervalMs - Date.now());
};

/** Books the host's next start: now plus the wait, with up to 500 ms of jitter when there is a wait. */
const bookHost = (host: string, waitMs: number): number => {
  const wait = waitMs > 0 ? waitMs + Math.random() * 500 : 0;
  hostLastFetch.set(host, Date.now() + wait);
  if (hostLastFetch.size > HOST_MAP_CAP) {
    const oldest = [...hostLastFetch.entries()]
      .sort((a, b) => a[1] - b[1])
      .slice(0, hostLastFetch.size - HOST_MAP_CAP);
    for (const [k] of oldest) hostLastFetch.delete(k);
  }
  return wait;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const _waitForHost = async (host: string, intervalMs: number = HOST_MIN_INTERVAL_MS): Promise<void> => {
  const wait = bookHost(host, hostWaitMs(host, intervalMs));
  if (wait > 0) await sleep(wait);
};

export const _resetHostThrottle = (): void => { hostLastFetch.clear(); };

interface RawFetchResult {
  body: Buffer;
  finalUrl: string;
  contentType: string;
  bytesRead: number;
  statusCode: number;
}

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

// One robots.txt request and what it comes to (RFC 9309 2.3.1).
const loadRobotsTxt = async (
  robotsUrl: string,
  opts: FetchProtectedOptions,
  signal: AbortSignal,
): Promise<RobotsState> => {
  try {
    const r = await fetchProtectedRaw(robotsUrl, {
      timeoutMs: ROBOTS_TIMEOUT_MS,
      maxBytes: ROBOTS_PARSE_LIMIT,
      acceptContentTypes: ANY_CONTENT_TYPE,
      userAgent: opts.userAgent,
      signal,
      allowedPorts: opts.allowedPorts,
      extraBlockedIps: opts.extraBlockedIps,
    }, 'robots');
    const status = r.statusCode;
    if (status >= 200 && status < 300) {
      return { kind: 'rules', robots: parseRobotsTxt(r.body.toString('utf-8')), ttlMs: ROBOTS_TTL_MS };
    }
    // 2.3.1.4: a server error means complete disallow. 429 too, as Google reads it: it treats every 4xx
    // "except 429" as no robots.txt (https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec).
    if (status === 429 || status >= 500) {
      return { kind: 'unreachable', reason: `status ${status}`, ttlMs: ROBOTS_RETRY_TTL_MS };
    }
    // 2.3.1.3: any other status means no rules apply.
    const ttlMs = status === 404 || status === 410 ? ROBOTS_TTL_MS : ROBOTS_REFUSED_TTL_MS;
    return { kind: 'none', reason: `status ${status}`, ttlMs };
  } catch (e) {
    if (signal.aborted) throw e;
    // The page's own request would fail on the same certificate, and names it.
    if (e instanceof TlsCertificateError) throw e;
    // A redirect loop, a broken redirect or one to an address the guard never opens: the rules cannot be had,
    // so none apply (2.3.1.2; Google reads such a chain as a 404). A name that does not resolve is unreachable.
    if (e instanceof FetchProtectionError && /redirect|blocked by SSRF guard|response body is null/.test(e.reason) &&
        !/DNS (?:resolution failed|returned no addresses)/.test(e.reason)) {
      return { kind: 'none', reason: e.reason, ttlMs: ROBOTS_RETRY_TTL_MS };
    }
    return { kind: 'unreachable', reason: robotsFailureText(e), ttlMs: ROBOTS_RETRY_TTL_MS };
  }
};

// The robots.txt of `target`'s origin, read or cached. Throws RobotsTxtError when it keeps the page from being
// requested; otherwise returns its decision (for the Crawl-delay) or nothing when no rules apply.
const checkRobotsTxt = async (
  target: URL,
  rawUrl: string,
  opts: FetchProtectedOptions,
  signal: AbortSignal,
): Promise<{ robotsUrl: string; decision?: RobotsDecision }> => {
  const robotsUrl = `${target.origin}/robots.txt`;
  const path = target.pathname + target.search;
  if (path === '/robots.txt') return { robotsUrl };
  const load = (): Promise<RobotsState> => loadRobotsTxt(robotsUrl, opts, signal);
  let state: RobotsState;
  try {
    state = await robotsStateFor(target.origin, load);
  } catch (e) {
    // A read started by a call that was then stopped: this call reads the file itself.
    if (!signal.aborted && isAbortError(e)) state = await robotsStateFor(target.origin, load);
    else throw e;
  }
  if (state.kind === 'unreachable') {
    throw new RobotsTxtError({ kind: 'unreachable', robotsUrl, target: path, reason: state.reason }, rawUrl);
  }
  if (state.kind === 'none') return { robotsUrl };
  const decision = evaluateRobots(state.robots, path);
  if (!decision.allowed && decision.rule) {
    throw new RobotsTxtError(
      { kind: 'disallowed', robotsUrl, target: path, agent: decision.agent ?? '*', rule: decision.rule },
      rawUrl,
    );
  }
  return { robotsUrl, decision };
};

// The fetch itself, returning bytes.
const fetchProtectedRaw = async (
  rawUrl: string,
  opts: FetchProtectedOptions,
  mode: FetchMode,
): Promise<RawFetchResult> => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const ua = opts.userAgent ?? DEFAULT_UA;
  const accept = opts.acceptContentTypes ?? DEFAULT_ACCEPT;
  // Before any wait or request: a policy that does not parse fails the call (fetch-policy.ts).
  const policy = resolveFetchPolicy(opts);

  // Rate-limit by the initial request's host (redirect hops are not throttled).
  const entryHost = normalizeHost(new URL(rawUrl).hostname);

  // The timeout runs from this call's first request: the robots.txt read and the wait for the host come before it.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armTimer = (): void => { timer ??= setTimeout(() => controller.abort(), timeoutMs); };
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

      // The robots.txt of this hop's origin, before any request to it (RFC 9309); then, at the first hop, the
      // host's turn, kept at least the Crawl-delay apart.
      let robots: { robotsUrl: string; decision?: RobotsDecision } | undefined;
      if (mode === 'page' && _robotsTxtCheck.enabled) {
        robots = await checkRobotsTxt(parsed, rawUrl, opts, controller.signal);
      }
      if (hops === 0 && mode !== 'robots') {
        const crawlDelaySeconds = robots?.decision?.crawlDelaySeconds;
        const waitMs = hostWaitMs(entryHost, Math.max(HOST_MIN_INTERVAL_MS, (crawlDelaySeconds ?? 0) * 1000));
        if (robots && crawlDelaySeconds !== undefined && waitMs > CRAWL_DELAY_MAX_WAIT_MS) {
          throw new RobotsTxtError({
            kind: 'crawl-delay',
            robotsUrl: robots.robotsUrl,
            target: parsed.pathname + parsed.search,
            agent: robots.decision?.agent ?? '*',
            crawlDelaySeconds,
            retryAfterMs: waitMs,
          }, rawUrl);
        }
        const wait = bookHost(entryHost, waitMs);
        if (wait > 0) await sleep(wait);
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
        const dispatcher = makeDispatcher(profile, ca);
        try {
          return await fetch(currentUrl, {
            signal: controller.signal,
            headers: {
              'user-agent': ua,
              accept: BROWSER_ACCEPT,
            },
            redirect: 'manual',
            dispatcher,
          } as RequestInit);
        } finally {
          dispatcher.close().catch(() => {});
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
          );
        }
        try { await resp.body?.cancel(); } catch { /* best effort */ }
        hops++;
        if (hops > MAX_REDIRECTS) {
          throw new FetchProtectionError(`more than ${MAX_REDIRECTS} redirects`, rawUrl);
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new FetchProtectionError(`unparseable redirect Location "${location}"`, rawUrl);
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    const finalUrl = currentUrl;
    const contentType = resp.headers.get('content-type') || '';
    // A robots.txt request: the status is the answer (loadRobotsTxt), so it is returned, not thrown.
    if (mode === 'robots' && !resp.ok) {
      try { await resp.body?.cancel(); } catch { /* best effort */ }
      return { body: Buffer.alloc(0), finalUrl, contentType, bytesRead: 0, statusCode: resp.status };
    }
    if (!resp.ok) {
      throw new FetchProtectionError(
        `HTTP ${resp.status} ${resp.statusText}, content-type=${contentType}`,
        rawUrl,
      );
    }
    if (!accept.test(contentType)) {
      throw new FetchProtectionError(
        `content-type "${contentType}" not in accepted set`,
        rawUrl,
      );
    }

    // Read with size cap. reader.read() returns Uint8Array chunks; abort if
    // cumulative bytes exceed maxBytes to prevent OOM on malicious 100MB pages.
    const reader = resp.body?.getReader();
    if (!reader) {
      throw new FetchProtectionError('response body is null', rawUrl);
    }
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        try { await reader.cancel(); } catch { /* best effort */ }
        // robots.txt is read up to its parse limit and the rest ignored (RFC 9309 2.5).
        if (mode === 'robots') {
          chunks.push(value.subarray(0, value.byteLength - (bytesRead - maxBytes)));
          bytesRead = maxBytes;
          break;
        }
        throw new FetchProtectionError(
          `response body exceeds ${maxBytes} bytes cap`,
          rawUrl,
        );
      }
      chunks.push(value);
    }

    const body = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return { body, finalUrl, contentType, bytesRead, statusCode: resp.status };
  } catch (e) {
    // Keep the SSRF reason visible to callers when a redirect hop was blocked.
    if (e instanceof SsrfBlockedError) {
      throw new FetchProtectionError(`blocked by SSRF guard: ${e.message}`, rawUrl);
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
};

export const fetchProtected = async (
  rawUrl: string,
  opts: FetchProtectedOptions = {},
): Promise<FetchProtectedResult> => {
  const r = await fetchProtectedRaw(rawUrl, opts, 'page');
  return {
    text: stripBom(r.body.toString('utf-8')),
    finalUrl: r.finalUrl,
    contentType: r.contentType,
    bytesRead: r.bytesRead,
    statusCode: r.statusCode,
  };
};
