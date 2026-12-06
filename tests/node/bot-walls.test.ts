// Bot walls and sign-in walls (core 0.4.35, BL-74 items 2-3: P2A-096, P2A-097, P2A-115, P2A-122). Every positive shape
// here was measured on a live answer to core 0.4.34 on 2026-12-06 (D:\AI_Scratch\web-to-md\t355-work\pre_t355.json) or
// is quoted from the vendor's documentation; every negative is a page that must keep coming back as the page.
// DNS and fetch are stubbed as in fetch-log.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));

import { _resetRobotsCache, _robotsTxtCheck } from '../../src/node/robots-txt.js';
import { BotWallError, FetchProtectionError, _resetHostThrottle, fetchProtected } from '../../src/node/fetch-protected.js';
import { setFetchLogSink, hostOnlyEntry, type FetchLogEntry } from '../../src/node/fetch-log.js';
import { fetchAndConvert, looksLikeSignInUrl } from '../../src/node/index.js';
import { wallFromErrorBody, wallFromHeaders, wallFromOkBody, wallFromRedirect } from '../../src/node/bot-wall.js';

type Answer = () => Response;
// A Response built in a test has no status text unless given one; a server's answer has it.
const STATUS_TEXT: Record<number, string> = { 200: 'OK', 202: 'Accepted', 302: 'Found', 403: 'Forbidden', 405: 'Method Not Allowed' };
const html = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, statusText: STATUS_TEXT[status] ?? '', headers: { 'content-type': 'text/html; charset=UTF-8', ...headers } });
const redirect = (location: string): Response => new Response(null, { status: 302, statusText: 'Found', headers: { location } });
const robotsOpen = (): Response => new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });

// Shapes of the measured answers (2026-12-06), cut to what the rules read.
const AWS_WAF_202_BODY = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><script type="text/javascript">' +
  'window.awsWafCookieDomainList = [];window.gokuProps = {"key":"x"};</script>' +
  '<script src="https://abc.edge.sdk.awswaf.com/abc/def/challenge.js"></script></head><body><div id="challenge-container"></div>' +
  '<noscript><h1>JavaScript is disabled</h1></noscript></body></html>';
const CF_CHALLENGE_BODY = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body>' +
  '<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=1"></script></body></html>';
const CF_BLOCK_BODY = '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>' +
  '<h1 data-translate="block_headline">Sorry, you have been blocked</h1><h2>You are unable to access egov.example</h2>' +
  '<span>Cloudflare Ray ID: <strong>9a1b2c3d4e5f6789</strong></span></body></html>';
const CLOUDFRONT_BODY = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><HTML><HEAD><TITLE>ERROR: The request ' +
  'could not be satisfied</TITLE></HEAD><BODY><H1>403 ERROR</H1><H2>The request could not be satisfied.</H2><HR noshade ' +
  'size="1px">Request blocked. We can\'t connect to the server for this app or website at this time.</BODY></HTML>';
const AKAMAI_BODY = '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\n \nYou don\'t have ' +
  'permission to access "http&#58;&#47;&#47;www&#46;example&#46;com&#47;" on this server.<P>\nReference&#32;&#35;18&#46;' +
  '2f1a1402&#46;1765000000&#46;1a2b3c4d\n<P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;18&#46;2f1a1402</P>\n</BODY>\n</HTML>';
const DATADOME_BODY = '<html lang="en"><head><title>nytimes.com</title></head><body><p id="cmsg">Please enable JS and disable ' +
  'any ad blocker</p><script data-cfasync="false">var dd={"rt":"c","host":"geo.captcha-delivery.com"}</script>' +
  '<script src="https://ct.captcha-delivery.com/c.js"></script></body></html>';
// P2A-122 (pypi.org, measured by krokai-law K089 on 2026-12-04): the page core returned, as its title and first line.
const CLIENT_CHALLENGE_BODY = '<!DOCTYPE html><html lang="en"><head><title>Client Challenge</title></head><body>' +
  '<noscript><div><p>A required part of this site couldn’t load. This may be due to a browser extension, network issues, ' +
  'or browser settings. Please check your connection, disable any ad blockers, or try using a different browser.</p></div>' +
  '</noscript><script src="/_fs-ch-1T1wmsGaOgGaSxcX/script.js"></script></body></html>';
// quora.com, 2026-12-06: an ordinary 200 page carries Cloudflare's challenge-platform script.
const QUORA_LIKE_200 = '<!DOCTYPE html><html><head><title>Quora - A place to share knowledge</title></head><body>' +
  '<div id="root"><p>Something went wrong. Wait a moment and try again.</p></div>' +
  '<script>(function(){var a=document.createElement("script");a.src="/cdn-cgi/challenge-platform/scripts/jsd/main.js";' +
  'document.head.appendChild(a)})();</script></body></html>';
const ARTICLE = (extra = ''): string => '<!DOCTYPE html><html><head><title>A long article</title></head><body>' +
  '<header><a href="/login">Sign in</a> <a href="/join">Sign up</a></header><main><article><h1>A long article</h1>' +
  `${'<p>Real words of the article that a reader came for, sentence after sentence. </p>'.repeat(60)}${extra}</article></main></body></html>`;

describe('bot walls (fetchProtected)', () => {
  let entries: FetchLogEntry[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let seen: string[];

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = {
      'site.test': '93.184.216.34', 'www.federalregister.test': '93.184.216.36', 'unblock.federalregister.gov': '93.184.216.37',
    };
    entries = [];
    seen = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  const stub = (answers: Record<string, Answer>): void => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      const answer = answers[url];
      if (!answer) throw new Error(`unexpected fetch ${url}`);
      return answer();
    });
  };

  it('AWS WAF 202 + x-amzn-waf-action: challenge is a bot wall, not a page (P2A-096)', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/opinion/1': () => html(AWS_WAF_202_BODY, 202, { 'x-amzn-waf-action': 'challenge', server: 'CloudFront' }),
    });
    const err = await fetchProtected('https://site.test/opinion/1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BotWallError);
    expect(err).toBeInstanceOf(FetchProtectionError);
    expect((err as BotWallError).wall.kind).toBe('aws-waf-challenge');
    expect((err as BotWallError).message).toMatch(
      /^fetch-protected: HTTP 202 Accepted: the site's AWS WAF answered with a bot check \(x-amzn-waf-action: challenge\) instead of the page; the page itself was not received \(url: https:\/\/site\.test\/opinion\/1\)$/,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'failed', reason: 'bot-wall', wall: 'aws-waf-challenge', status: 202,
      headers: { 'x-amzn-waf-action': 'challenge', server: 'CloudFront' },
    });
  });

  it('AWS WAF CAPTCHA (405 + captcha) is named as a CAPTCHA', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/a': () => html('<html></html>', 405, { 'x-amzn-waf-action': 'captcha' }),
    });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/HTTP 405 Method Not Allowed: the site's AWS WAF answered with a CAPTCHA/);
    expect(entries[0]).toMatchObject({ reason: 'bot-wall', wall: 'aws-waf-captcha', status: 405 });
  });

  it('Cloudflare cf-mitigated: challenge (403) is named, the status line stays first', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/a': () => html(CF_CHALLENGE_BODY, 403, { server: 'cloudflare', 'cf-mitigated': 'challenge' }),
    });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow(
      /HTTP 403 Forbidden: the site's Cloudflare answered with a challenge page \(cf-mitigated: challenge\) instead of the page/,
    );
    expect(entries[0]).toMatchObject({ reason: 'bot-wall', wall: 'cloudflare-challenge', status: 403 });
  });

  it('Cloudflare, CloudFront and Akamai block pages and DataDome are named from the error answer', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/cf': () => html(CF_BLOCK_BODY, 403, { server: 'cloudflare' }),
      'https://site.test/cfr': () => html(CLOUDFRONT_BODY, 403, { server: 'CloudFront' }),
      'https://site.test/ak': () => html(AKAMAI_BODY, 403, { server: 'AkamaiGHost' }),
      'https://site.test/dd': () => html(DATADOME_BODY, 403, { server: 'DataDome', 'x-datadome': 'protected', 'x-dd-b': '1' }),
    });
    const kinds: string[] = [];
    for (const path of ['cf', 'cfr', 'ak', 'dd']) {
      _resetHostThrottle();
      const err = await fetchProtected(`https://site.test/${path}`).catch((e: unknown) => e);
      expect(err, path).toBeInstanceOf(BotWallError);
      kinds.push((err as BotWallError).wall.kind);
    }
    expect(kinds).toEqual(['cloudflare-block', 'cloudfront-block', 'akamai-access-denied', 'datadome']);
    expect(entries.map((e) => e.reason)).toEqual(['bot-wall', 'bot-wall', 'bot-wall', 'bot-wall']);
    expect(entries[3]!.headers).toMatchObject({ 'x-datadome': 'protected' });
  });

  it('a 200 «Client Challenge» page is a bot wall (P2A-122)', async () => {
    stub({ 'https://site.test/robots.txt': robotsOpen, 'https://site.test/project/x/': () => html(CLIENT_CHALLENGE_BODY) });
    const err = await fetchProtected('https://site.test/project/x/').catch((e: unknown) => e);
    expect((err as BotWallError).wall?.kind).toBe('client-challenge');
    expect(String((err as Error).message)).toMatch(/^fetch-protected: HTTP 200 OK: the site answered with a script check for browsers/);
  });

  it('a redirect to unblock.federalregister.gov is not followed: its robots.txt and page are never requested (P2A-097)', async () => {
    stub({
      'https://www.federalregister.test/robots.txt': robotsOpen,
      'https://www.federalregister.test/documents/1': () => redirect('https://unblock.federalregister.gov/'),
    });
    const err = await fetchProtected('https://www.federalregister.test/documents/1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BotWallError);
    expect((err as Error).message).toMatch(
      /HTTP 302 Found: the site redirected the request to its bot check at https:\/\/unblock\.federalregister\.gov\/ instead of the page/,
    );
    expect(seen).toEqual(['https://www.federalregister.test/robots.txt', 'https://www.federalregister.test/documents/1']);
    expect(entries[0]).toMatchObject({
      kind: 'failed', reason: 'bot-wall', wall: 'redirect', status: 302, final_url: 'https://unblock.federalregister.gov/',
      redirects: [{ from: 'https://www.federalregister.test/documents/1', status: 302, to: 'https://unblock.federalregister.gov/' }],
    });
    // host-only log keeps the kind and drops the path and the message text
    expect(hostOnlyEntry(entries[0]!)).toMatchObject({ wall: 'redirect', message: 'HTTP 302', final_url: 'unblock.federalregister.gov' });
  });

  it('negatives: Cloudflare script in a 200 page, a 202 without the WAF header, a plain 403, an article saying «Access Denied»', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/quora': () => html(QUORA_LIKE_200, 200, { server: 'cloudflare' }),
      'https://site.test/job': () => new Response('Accepted', { status: 202, headers: { 'content-type': 'text/plain' } }),
      'https://site.test/plain403': () => html('<html><title>Forbidden</title><body>Forbidden</body></html>', 403, { server: 'nginx' }),
      'https://site.test/essay': () => html(ARTICLE('<p>Access Denied. Reference #18.0 is a line in an essay about errors.</p>' +
        '<p>Sorry, you have been blocked, said the essay. Cloudflare Ray ID is explained here.</p>')),
    });
    await expect(fetchProtected('https://site.test/quora')).resolves.toMatchObject({ statusCode: 200 });
    _resetHostThrottle();
    await expect(fetchProtected('https://site.test/job')).resolves.toMatchObject({ statusCode: 202, text: 'Accepted' });
    _resetHostThrottle();
    const plain = await fetchProtected('https://site.test/plain403').catch((e: unknown) => e);
    expect(plain).toBeInstanceOf(FetchProtectionError);
    expect(plain).not.toBeInstanceOf(BotWallError);
    expect((plain as Error).message).toMatch(/HTTP 403 Forbidden, content-type=/);
    _resetHostThrottle();
    await expect(fetchProtected('https://site.test/essay')).resolves.toMatchObject({ statusCode: 200 });
    expect(entries.map((e) => e.reason)).toEqual(['http-status']);
  });

  it('the rules alone: header values are exact, DataDome needs an error status, a big 200 body is never checked', () => {
    const h = (o: Record<string, string>) => (n: string): string | null => o[n] ?? null;
    expect(wallFromHeaders(200, h({ 'x-amzn-waf-action': 'allow' }))).toBeNull();
    expect(wallFromHeaders(403, h({ 'cf-mitigated': 'block' }))).toBeNull();
    expect(wallFromHeaders(200, h({ 'x-datadome': 'protected' }))).toBeNull();
    expect(wallFromHeaders(403, h({ 'x-datadome': 'protected' }))?.kind).toBe('datadome');
    expect(wallFromErrorBody(200, h({ server: 'cloudflare' }), CF_BLOCK_BODY)).toBeNull();
    expect(wallFromErrorBody(403, h({ server: 'nginx' }), CF_BLOCK_BODY)).toBeNull();
    expect(wallFromOkBody(CLIENT_CHALLENGE_BODY + ' '.repeat(70 * 1024))).toBeNull();
    expect(wallFromOkBody('<title>Client Challenge</title><p>An article about client challenges.</p>')).toBeNull();
    expect(wallFromRedirect('https://www.federalregister.gov/documents/2')).toBeNull();
    expect(wallFromRedirect('https://unblock.federalregister.gov/?return=1')?.kind).toBe('redirect');
  });
});

describe('sign-in walls (fetchAndConvert)', () => {
  let entries: FetchLogEntry[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = { 'site.test': '93.184.216.34', 'accounts.site.test': '93.184.216.38' };
    entries = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  const stub = (answers: Record<string, Answer>): void => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const answer = answers[String(input)];
      if (!answer) throw new Error(`unexpected fetch ${String(input)}`);
      return answer();
    });
  };

  const SIGNIN_FORM = '<!DOCTYPE html><html><head><title>Example</title></head><body><main><h1>Sign in to continue</h1>' +
    '<form action="/session" method="post"><label>Email or phone<input type="email" name="u"></label>' +
    '<label>Password<input type="password" name="p"></label><button>Sign in</button></form>' +
    '<a href="/forgot">Forgot password?</a></main></body></html>';

  it('a redirect to a sign-in address: the page comes back with a factual note and one log line', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://accounts.site.test/robots.txt': robotsOpen,
      'https://site.test/mail/': () => redirect('https://accounts.site.test/v3/signin/identifier?continue=x'),
      'https://accounts.site.test/v3/signin/identifier?continue=x': () => html(SIGNIN_FORM),
    });
    const r = await fetchAndConvert('https://site.test/mail/');
    expect(r.signIn).toMatchObject({ via: 'redirect', url: 'https://accounts.site.test/v3/signin/identifier?continue=x' });
    expect(r.signIn!.note).toBe('The site redirected the request to its sign-in page https://accounts.site.test/v3/signin/identifier; ' +
      'the Markdown is of that sign-in page, not of the page asked for.');
    expect(r.markdown).toContain('Sign in to continue');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'failed', reason: 'sign-in-wall', wall: 'redirect', status: 200, url: 'https://site.test/mail/',
      final_url: 'https://accounts.site.test/v3/signin/identifier?continue=x',
      redirects: [{ from: 'https://site.test/mail/', status: 302, to: 'https://accounts.site.test/v3/signin/identifier?continue=x' }],
    });
  });

  it('a password form with little else, served in place, is a sign-in wall', async () => {
    stub({ 'https://site.test/robots.txt': robotsOpen, 'https://site.test/inbox': () => html(SIGNIN_FORM) });
    const r = await fetchAndConvert('https://site.test/inbox');
    expect(r.signIn?.via).toBe('password-form');
    expect(r.signIn?.note).toMatch(/^The site answered with a sign-in form \(a password field and \d+ characters of text in all\), not with the page's content\.$/);
    expect(entries.map((e) => [e.reason, e.wall])).toEqual([['sign-in-wall', 'password-form']]);
  });

  it('a sign-in title over a page with no text is a sign-in wall', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/files/recent': () => html('<html><head><title>Login | Example</title></head><body><div id="root"></div>' +
        '<script>start()</script></body></html>'),
    });
    const r = await fetchAndConvert('https://site.test/files/recent');
    expect(r.signIn?.via).toBe('title');
  });

  it('negatives: an address that names a sign-in page, an article with sign-in links and a password box, a landing page', async () => {
    stub({
      'https://site.test/robots.txt': robotsOpen,
      'https://site.test/login': () => html(SIGNIN_FORM),
      'https://site.test/article': () => html(ARTICLE('<aside><form><input type="password" name="p"></form></aside>')),
      'https://site.test/': () => html('<html><head><title>Books</title></head><body><main><h1>Meet your next favorite book</h1>' +
        '<a href="/ap/signin">Continue with Amazon</a> <a href="/user/sign_up">Sign up with email</a>' +
        `${'<p>Readers share reviews and lists of the books they love, shelf after shelf. </p>'.repeat(40)}</main></body></html>`),
    });
    for (const path of ['login', 'article', '']) {
      _resetHostThrottle();
      const r = await fetchAndConvert(`https://site.test/${path}`);
      expect(r.signIn, path).toBeUndefined();
    }
    expect(entries).toEqual([]);
  });

  it('looksLikeSignInUrl reads hosts and path segments, not words inside them', () => {
    expect(looksLikeSignInUrl('https://accounts.google.com/v3/signin/identifier')).toBe(true);
    expect(looksLikeSignInUrl('https://www.figma.com/login?is_not_gen_0=true')).toBe(true);
    expect(looksLikeSignInUrl('https://gitlab.com/users/sign_in')).toBe(true);
    expect(looksLikeSignInUrl('https://example.com/blog/login-tips-for-users')).toBe(false);
    expect(looksLikeSignInUrl('https://author.example.com/books')).toBe(false);
  });
});
