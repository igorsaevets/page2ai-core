// Bot walls (BL-74 item 2; P2A-096, P2A-097, P2A-122): an answer that is a site's bot protection, not the page asked
// for. fetchProtected used to count a 2xx wall as the page (AWS WAF answers its challenge with HTTP 202) and to report
// a 4xx wall as a bare status, so the not-read log never heard of the first kind and named neither.
//
// Every class below was measured on a live answer to core's own request or is written in the vendor's documentation:
//   AWS WAF: `x-amzn-waf-action: challenge` with HTTP 202, `captcha` with HTTP 405 (AWS WAF Developer Guide, «CAPTCHA
//     and Challenge action behavior», read 2026-12-06; measured: courtlistener.com, eur-lex.europa.eu, 2026-12-06).
//   Cloudflare challenge: `cf-mitigated: challenge` on every Challenge Page type, its only value (Cloudflare docs,
//     «Detect a Challenge Page response», read 2026-12-06; measured: law.justia.com, congress.gov, glassdoor.com).
//   Cloudflare block page: HTTP 403, server cloudflare, «Attention Required! | Cloudflare» / «Sorry, you have been
//     blocked» with a Cloudflare Ray ID (measured: egov.uscis.gov, travel.state.gov).
//   DataDome: HTTP 403 with `x-datadome` (measured: nytimes.com, `x-datadome: protected`, server DataDome).
//   Amazon CloudFront: HTTP 403, server CloudFront, «The request could not be satisfied» + «Request blocked» (measured:
//     regulations.gov).
//   Akamai: HTTP 403 «Access Denied» with a «Reference #» line, the edge's own error page (BL-74 item 2; not measured in
//     this release: no catalog page answered with it on 2026-12-06).
//   «Client Challenge»: a page of that title saying «A required part of this site couldn't load» (P2A-122, pypi.org,
//     measured by another project 2026-12-04; pypi.org served the page itself on 2026-12-06).
//   The Federal Register / eCFR wall: a redirect to unblock.federalregister.gov (P2A-097, measured since T301).
// A marker that also appears on ordinary pages is never enough alone: Cloudflare puts its `/cdn-cgi/challenge-platform/`
// script into normal 200 pages (quora.com, 2026-12-06), so the body rules apply to error answers, and the one rule for
// a 2xx body (the «Client Challenge» page) needs its title and its sentence both.
//
// Each wall is described by one factual sentence: what the site's answer was. It names no tool and asks the model for
// nothing (BL-70: Google's Connected Apps policy).
//
// This module imports nothing (a leaf, like host-throttle.ts), so tests can load it without the network stack.

export type BotWallKind =
  | 'aws-waf-challenge'
  | 'aws-waf-captcha'
  | 'cloudflare-challenge'
  | 'cloudflare-block'
  | 'datadome'
  | 'cloudfront-block'
  | 'akamai-access-denied'
  | 'client-challenge'
  | 'redirect';

export interface BotWall {
  kind: BotWallKind;
  /** What in the answer names the wall: a header and its value, the page's own words, or the redirect target. */
  evidence: string;
}

/** How much of an error answer's body is read to recognise a wall page; such pages are a few KB. */
export const WALL_BODY_PREFIX_BYTES = 32 * 1024;
/** A 2xx answer larger than this is never a wall page (the «Client Challenge» page is about 2 KB). */
export const WALL_PAGE_MAX_BYTES = 64 * 1024;

type HeaderGet = (name: string) => string | null;

const CLIENT_CHALLENGE_TITLE = /<title[^>]*>\s*Client Challenge\s*<\/title>/i;
const CLIENT_CHALLENGE_TEXT = /A required part of this site couldn(?:'|’|&#39;|&#x27;|&rsquo;)t load/i;
const CLOUDFLARE_RAY = /Cloudflare Ray ID/i;
const CLOUDFLARE_BLOCKED = /Sorry, you have been blocked|<title[^>]*>\s*Attention Required!\s*\|\s*Cloudflare\s*<\/title>/i;
const CLOUDFRONT_PAGE = /The request could not be satisfied/i;
const CLOUDFRONT_BLOCKED = /Request blocked/i;
const AKAMAI_TITLE = /<title[^>]*>\s*Access Denied\s*<\/title>/i;
// Akamai writes the line with entities: `Reference&#32;&#35;18&#46;2f1a...`.
const AKAMAI_REFERENCE = /Reference(?:\s|&#32;)*(?:#|&#35;)\s*\d+(?:\.|&#46;)[0-9a-f]/i;

/**
 * A wall named by the answer's headers alone, whatever its status: AWS WAF and Cloudflare set these headers only on
 * their challenge answers; DataDome's header counts on an error status only (it may ride on ordinary pages too).
 */
export const wallFromHeaders = (status: number, header: HeaderGet): BotWall | null => {
  const waf = header('x-amzn-waf-action')?.trim().toLowerCase();
  if (waf === 'challenge') return { kind: 'aws-waf-challenge', evidence: 'x-amzn-waf-action: challenge' };
  if (waf === 'captcha') return { kind: 'aws-waf-captcha', evidence: 'x-amzn-waf-action: captcha' };
  if (header('cf-mitigated')?.trim().toLowerCase() === 'challenge') {
    return { kind: 'cloudflare-challenge', evidence: 'cf-mitigated: challenge' };
  }
  if (status >= 400) {
    const dd = header('x-datadome');
    if (dd !== null) return { kind: 'datadome', evidence: `x-datadome: ${dd.trim().slice(0, 40)}` };
  }
  return null;
};

/** A wall page recognised by its own words: on an error answer (4xx, 5xx), from the first bytes of its body. */
export const wallFromErrorBody = (status: number, header: HeaderGet, body: string): BotWall | null => {
  if (status < 400 || !body) return null;
  const server = header('server') ?? '';
  if (/cloudflare/i.test(server) && CLOUDFLARE_RAY.test(body) && CLOUDFLARE_BLOCKED.test(body)) {
    return { kind: 'cloudflare-block', evidence: '«Sorry, you have been blocked» (Cloudflare Ray ID)' };
  }
  if (/cloudfront/i.test(server) && CLOUDFRONT_PAGE.test(body) && CLOUDFRONT_BLOCKED.test(body)) {
    return { kind: 'cloudfront-block', evidence: '«The request could not be satisfied. Request blocked.»' };
  }
  if (AKAMAI_TITLE.test(body) && AKAMAI_REFERENCE.test(body)) {
    return { kind: 'akamai-access-denied', evidence: '«Access Denied» with a «Reference #» line' };
  }
  if (server.trim().toLowerCase() === 'datadome') return { kind: 'datadome', evidence: 'server: DataDome' };
  return null;
};

/** A 2xx answer that is a wall page, from its whole body (only a body of at most WALL_PAGE_MAX_BYTES is checked). */
export const wallFromOkBody = (body: string): BotWall | null => {
  if (body.length > WALL_PAGE_MAX_BYTES) return null;
  if (CLIENT_CHALLENGE_TITLE.test(body) && CLIENT_CHALLENGE_TEXT.test(body)) {
    return { kind: 'client-challenge', evidence: '«Client Challenge»: «A required part of this site couldn\'t load»' };
  }
  return null;
};

// Redirect targets that are a site's bot check, by host (and path prefix when the host serves pages too).
const WALL_REDIRECTS: { host: string; pathPrefix?: string }[] = [
  { host: 'unblock.federalregister.gov' },  // federalregister.gov and ecfr.gov (P2A-097)
];

/** The redirect target is a bot check, so the redirect is not followed. */
export const wallFromRedirect = (location: string): BotWall | null => {
  let u: URL;
  try {
    u = new URL(location);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  for (const w of WALL_REDIRECTS) {
    if (host === w.host && (w.pathPrefix === undefined || u.pathname.startsWith(w.pathPrefix))) {
      return { kind: 'redirect', evidence: `${u.origin}${u.pathname}` };
    }
  }
  return null;
};

const SENTENCES: Record<BotWallKind, (w: BotWall) => string> = {
  'aws-waf-challenge': (w) => `the site's AWS WAF answered with a bot check (${w.evidence}) instead of the page`,
  'aws-waf-captcha': (w) => `the site's AWS WAF answered with a CAPTCHA (${w.evidence}) instead of the page`,
  'cloudflare-challenge': (w) => `the site's Cloudflare answered with a challenge page (${w.evidence}) instead of the page`,
  'cloudflare-block': (w) => `the site's Cloudflare answered with its block page, ${w.evidence}, instead of the page`,
  'datadome': (w) => `the site's DataDome answered with a bot check (${w.evidence}) instead of the page`,
  'cloudfront-block': (w) => `the site's Amazon CloudFront answered with its error page, ${w.evidence}, instead of the page`,
  'akamai-access-denied': (w) => `the site's Akamai answered with its error page, ${w.evidence}, instead of the page`,
  'client-challenge': (w) => `the site answered with a script check for browsers, ${w.evidence}, instead of the page`,
  'redirect': (w) => `the site redirected the request to its bot check at ${w.evidence} instead of the page`,
};

/**
 * The refusal text: the status line first, in the `HTTP <status> <text>` form callers already read (the MCP server
 * takes the status from it), then the fact. `HTTP 202 Accepted: the site's AWS WAF answered with a bot check
 * (x-amzn-waf-action: challenge) instead of the page; the page itself was not received`.
 */
export const describeBotWall = (wall: BotWall, status: number, statusText: string): string =>
  `HTTP ${status} ${statusText}: ${SENTENCES[wall.kind](wall)}; the page itself was not received`;
