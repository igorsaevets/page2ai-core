// fetchProtected and robots.txt (BL-74 (a)): the robots.txt of every origin a page request goes to is read before
// the request; a disallowed path is never requested and the error names the group and the rule; 4xx means no
// rules, 5xx / 429 / no answer means the whole site is closed; one read per origin is cached; a redirect to
// another origin is checked again; Crawl-delay spaces requests and a wait past the cap is refused, not shortened;
// robots.txt itself is not checked and is read up to 500 KiB. DNS and fetch are stubbed: the SSRF guard keeps
// fetchProtected away from 127.0.0.1.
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
import {
  CRAWL_DELAY_MAX_WAIT_MS,
  FetchProtectionError,
  RobotsTxtError,
  _resetHostThrottle,
  fetchProtected,
} from '../../src/node/fetch-protected.js';

type Answer = (url: string) => Response | Promise<Response>;

const page = (text = 'page text'): Response =>
  new Response(`<html><body><p>${text}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
const robots = (text: string, status = 200): Response =>
  new Response(text, { status, headers: { 'content-type': 'text/plain' } });

describe('fetchProtected and robots.txt', () => {
  let calls: string[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = { 'site.test': '93.184.216.34', 'other.test': '93.184.216.35', 'third.test': '93.184.216.36' };
    calls = [];
  });
  afterEach(() => fetchSpy?.mockRestore());

  // Answers by URL; every request is recorded in order.
  const stubFetch = (answers: Record<string, Answer>) => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const answer = answers[url];
      if (!answer) throw new Error(`unexpected fetch ${url}`);
      return answer(url);
    });
  };

  it('does not request a path robots.txt disallows, and names the group and the rule', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nAllow: /private/open\nDisallow: /private\n'),
      'https://site.test/private/doc': () => page(),
    });
    const err = await fetchProtected('https://site.test/private/doc').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RobotsTxtError);
    expect(err).toBeInstanceOf(FetchProtectionError);
    expect((err as RobotsTxtError).refusal).toMatchObject({
      kind: 'disallowed', target: '/private/doc', agent: '*', rule: { allow: false, path: '/private', line: 3 },
    });
    expect((err as Error).message).toContain('robots.txt of https://site.test disallows /private/doc for Page2AI');
    expect((err as Error).message).toContain('group "User-agent: *", rule "Disallow: /private" (line 3)');
    expect(calls).toEqual(['https://site.test/robots.txt']);
  });

  it('requests an allowed path after robots.txt, and reads robots.txt once per origin', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow: /private\n\nUser-agent: Page2AI\nAllow: /\n'),
      'https://site.test/private/a': () => page('a'),
      'https://site.test/b': () => page('b'),
    });
    expect((await fetchProtected('https://site.test/private/a')).text).toContain('a');
    _resetHostThrottle();
    expect((await fetchProtected('https://site.test/b')).text).toContain('b');
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/private/a', 'https://site.test/b']);
  });

  it.each([404, 403, 401, 410])('robots.txt answering %i means no rules apply', async (status) => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow: /\n', status),
      'https://site.test/a': () => page(),
    });
    expect((await fetchProtected('https://site.test/a')).statusCode).toBe(200);
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/a']);
  });

  it.each([503, 500, 429])('robots.txt answering %i closes the whole site, and the error says why', async (status) => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('', status) });
    const err = await fetchProtected('https://site.test/a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RobotsTxtError);
    expect((err as RobotsTxtError).refusal).toMatchObject({ kind: 'unreachable', reason: `status ${status}` });
    expect((err as Error).message).toContain(`robots.txt of https://site.test could not be read (status ${status})`);
    // The MCP reads «HTTP <code> » as the page's own status; this refusal never says it.
    expect((err as Error).message).not.toMatch(/\bHTTP \d{3} /);
    expect(calls).toEqual(['https://site.test/robots.txt']);
  });

  it('a robots.txt that gets no answer closes the site; the refusal is cached for a while', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
      },
    });
    const err = await fetchProtected('https://site.test/a').catch((e: unknown) => e);
    expect((err as RobotsTxtError).refusal).toMatchObject({ kind: 'unreachable', reason: 'ECONNREFUSED' });
    await expect(fetchProtected('https://site.test/b')).rejects.toBeInstanceOf(RobotsTxtError);
    expect(calls).toEqual(['https://site.test/robots.txt']);
  });

  it('checks the robots.txt of the origin a redirect goes to, before requesting it', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow:\n'),
      'https://site.test/go': () => new Response(null, { status: 301, headers: { location: 'https://other.test/landing' } }),
      'https://other.test/robots.txt': () => robots('User-agent: page2ai-core\nDisallow: /landing\n'),
    });
    const err = await fetchProtected('https://site.test/go').catch((e: unknown) => e);
    expect((err as RobotsTxtError).refusal).toMatchObject({
      kind: 'disallowed', robotsUrl: 'https://other.test/robots.txt', target: '/landing', agent: 'page2ai-core',
    });
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/go', 'https://other.test/robots.txt']);
  });

  it('a same-origin redirect to a disallowed path is refused from the cached file', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow: /members\n'),
      'https://site.test/go': () => new Response(null, { status: 302, headers: { location: '/members/home' } }),
    });
    await expect(fetchProtected('https://site.test/go')).rejects.toBeInstanceOf(RobotsTxtError);
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/go']);
  });

  it('applies the rules a robots.txt redirect leads to, for the first origin', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => new Response(null, { status: 301, headers: { location: 'https://third.test/robots.txt' } }),
      'https://third.test/robots.txt': () => robots('User-agent: *\nDisallow: /x\n'),
    });
    await expect(fetchProtected('https://site.test/x')).rejects.toBeInstanceOf(RobotsTxtError);
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://third.test/robots.txt']);
  });

  it('a robots.txt request is not checked against robots.txt', async () => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow: /\n') });
    expect((await fetchProtected('https://site.test/robots.txt', { acceptContentTypes: /text\/plain/ })).text)
      .toContain('Disallow: /');
    expect(calls).toEqual(['https://site.test/robots.txt']);
  });

  it('reads robots.txt up to 500 KiB and ignores the rest', async () => {
    const filler = `# ${'x'.repeat(1000)}\n`.repeat(520);
    stubFetch({
      'https://site.test/robots.txt': () => robots(`User-agent: *\nDisallow: /early\n${filler}Disallow: /late\n`),
      'https://site.test/late': () => page(),
    });
    await expect(fetchProtected('https://site.test/early')).rejects.toBeInstanceOf(RobotsTxtError);
    _resetHostThrottle();
    expect((await fetchProtected('https://site.test/late')).statusCode).toBe(200);
  });

  it('refuses a request its Crawl-delay would make wait longer than the cap, and never sends it early', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nCrawl-delay: 30\n'),
      'https://site.test/a': () => page(),
    });
    await fetchProtected('https://site.test/a');
    const err = await fetchProtected('https://site.test/a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RobotsTxtError);
    const refusal = (err as RobotsTxtError).refusal;
    expect(refusal).toMatchObject({ kind: 'crawl-delay', crawlDelaySeconds: 30, agent: '*' });
    expect(refusal.kind === 'crawl-delay' && refusal.retryAfterMs).toBeGreaterThan(CRAWL_DELAY_MAX_WAIT_MS);
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/a']);
  });

  it('waits out a Crawl-delay under the cap', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nCrawl-delay: 1.5\n'),
      'https://site.test/a': () => page(),
    });
    await fetchProtected('https://site.test/a');
    const t0 = Date.now();
    await fetchProtected('https://site.test/a');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(calls).toEqual(['https://site.test/robots.txt', 'https://site.test/a', 'https://site.test/a']);
  });

  it('a name that does not resolve fails as before, without a robots.txt request', async () => {
    stubFetch({});
    const err = await fetchProtected('https://nowhere.test/a').catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(RobotsTxtError);
    expect((err as Error).message).toContain('DNS resolution failed');
    expect(calls).toEqual([]);
  });
});
