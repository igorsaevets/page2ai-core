// robots.txt parsing and matching (RFC 9309, https://www.rfc-editor.org/rfc/rfc9309.html): the group for
// Page2AI or `*`, the longest rule, Allow on a tie, `*` and `$`, percent-encoding, and a file that tries to make
// matching slow. The requests and the cache are in robots-txt-fetch.test.ts.
import { describe, expect, it } from 'vitest';
import {
  evaluateRobots,
  normalizeRobotsPath,
  parseRobotsTxt,
  robotsAgentToken,
} from '../../src/node/robots-txt.js';

const allowed = (file: string, path: string): boolean => evaluateRobots(parseRobotsTxt(file), path).allowed;

describe('robots.txt groups', () => {
  it('uses the * group when no group names Page2AI', () => {
    const file = 'User-agent: *\nDisallow: /private\n\nUser-agent: BazBot\nDisallow: /baz\n';
    expect(allowed(file, '/private/a')).toBe(false);
    expect(allowed(file, '/baz')).toBe(true);
    expect(evaluateRobots(parseRobotsTxt(file), '/private').agent).toBe('*');
  });

  it('a group naming Page2AI replaces the * group whole, even with no rules', () => {
    const file = 'User-agent: *\nDisallow: /\n\nUser-agent: Page2AI\n';
    expect(allowed(file, '/anything')).toBe(true);
    const file2 = 'User-agent: *\nDisallow: /\n\nUser-agent: Page2AI\nDisallow: /drafts\n';
    expect(allowed(file2, '/docs')).toBe(true);
    expect(allowed(file2, '/drafts/1')).toBe(false);
  });

  it('matches the token case-insensitively, after a version, and under the page2ai-core name', () => {
    for (const ua of ['page2ai', 'PAGE2AI', 'Page2AI/1.0', 'page2ai-core', 'Page2AI-Core/0.4']) {
      const d = evaluateRobots(parseRobotsTxt(`User-agent: ${ua}\nDisallow: /x\n`), '/x');
      expect(d.allowed, ua).toBe(false);
      expect(d.agent).toBe(ua);
    }
    // Another bot whose name starts the same is not Page2AI.
    expect(allowed('User-agent: Page2AIbot\nDisallow: /\n', '/x')).toBe(true);
    expect(allowed('User-agent: Page\nDisallow: /\n', '/x')).toBe(true);
  });

  it('merges every group that names Page2AI (RFC 9309 2.2.1, Figure 2)', () => {
    const file = 'User-agent: Page2AI\nDisallow: /foo\n\nUser-agent: *\nDisallow: /all\n\nUser-agent: page2ai-core\nDisallow: /baz\n';
    expect(allowed(file, '/foo')).toBe(false);
    expect(allowed(file, '/baz')).toBe(false);
    expect(allowed(file, '/all')).toBe(true);
  });

  it('consecutive user-agent lines share a group; a Sitemap line does not end it (2.2.4)', () => {
    const file = 'User-agent: a\nUser-agent: Page2AI\nDisallow: /shared\n';
    expect(allowed(file, '/shared')).toBe(false);
    const file2 = 'User-agent: Page2AI\nSitemap: https://example.com/sitemap.xml\nUser-agent: b\nDisallow: /\n';
    expect(allowed(file2, '/x')).toBe(false);
  });

  it('a user-agent line after a rule starts a new group', () => {
    const file = 'User-agent: Page2AI\nDisallow: /a\nUser-agent: other\nDisallow: /b\n';
    expect(allowed(file, '/a')).toBe(false);
    expect(allowed(file, '/b')).toBe(true);
  });

  it('ignores rules before the first user-agent line; no groups at all means no rules', () => {
    expect(allowed('Disallow: /\nUser-agent: other\nDisallow: /\n', '/x')).toBe(true);
    expect(allowed('', '/x')).toBe(true);
    expect(allowed('# only a comment\n', '/x')).toBe(true);
    expect(allowed('<!doctype html><html><body>Not found</body></html>', '/x')).toBe(true);
  });
});

describe('robots.txt rules', () => {
  it('the longest match wins (RFC 9309 5.2)', () => {
    const file = 'User-Agent: Page2AI\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n';
    expect(allowed(file, '/example/page/disallowed.gif')).toBe(false);
    expect(allowed(file, '/example/page/other.gif')).toBe(true);
    const d = evaluateRobots(parseRobotsTxt(file), '/example/page/disallowed.gif');
    expect(d.rule).toEqual({ allow: false, path: '/example/page/disallowed.gif', line: 3 });
  });

  it('an Allow and a Disallow of the same length: Allow wins, whichever comes first', () => {
    expect(allowed('User-agent: *\nDisallow: /p\nAllow: /p\n', '/p')).toBe(true);
    expect(allowed('User-agent: *\nAllow: /p\nDisallow: /p\n', '/p')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /page\nAllow: /pag*\n', '/page')).toBe(true);
  });

  it('an empty Disallow is no rule', () => {
    expect(allowed('User-agent: *\nDisallow:\n', '/anything')).toBe(true);
  });

  it('the example of RFC 9309 5.1', () => {
    const file = [
      'User-Agent: *', 'Disallow: *.gif$', 'Disallow: /example/', 'Allow: /publications/', '',
      'User-Agent: foobot', 'Disallow:/', 'Allow:/example/page.html', 'Allow:/example/allowed.gif', '',
      'User-Agent: barbot', 'User-Agent: bazbot', 'Disallow: /example/page.html', '',
      'User-Agent: quxbot', '', 'EOF',
    ].join('\n');
    const p = parseRobotsTxt(file);
    const as = (token: string, path: string): boolean => evaluateRobots(p, path, [token]).allowed;
    expect(as('page2ai', '/image.gif')).toBe(false);
    expect(as('page2ai', '/image.gif?x=1')).toBe(true);
    expect(as('page2ai', '/example/x')).toBe(false);
    expect(as('page2ai', '/publications/x')).toBe(true);
    expect(as('foobot', '/example/page.html')).toBe(true);
    expect(as('foobot', '/example/other.html')).toBe(false);
    expect(as('bazbot', '/example/page.html')).toBe(false);
    expect(as('bazbot', '/x.gif')).toBe(true);
    expect(as('quxbot', '/example/page.html')).toBe(true);
  });

  it('* matches any sequence and $ ends the path', () => {
    const file = 'User-agent: *\nDisallow: /fish*.php\nDisallow: /*.pdf$\nDisallow: /exact$\n';
    expect(allowed(file, '/fishheads/catfish.php?parameters')).toBe(false);
    expect(allowed(file, '/Fish.php')).toBe(true);
    expect(allowed(file, '/docs/a.pdf')).toBe(false);
    expect(allowed(file, '/docs/a.pdf?download=1')).toBe(true);
    expect(allowed(file, '/exact')).toBe(false);
    expect(allowed(file, '/exactly')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /$\n', '/')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /$\n', '/page')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /a*b*c$\n', '/a-b-c')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /a*b*c$\n', '/a-c-b')).toBe(true);
  });

  it('matching is case-sensitive and includes the query', () => {
    expect(allowed('User-agent: *\nDisallow: /Private\n', '/private')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /search?q=\n', '/search?q=robots')).toBe(false);
  });

  it('a path written without its leading slash is read from the root', () => {
    expect(allowed('User-agent: *\nDisallow: private\n', '/private/x')).toBe(false);
  });

  it('/robots.txt itself is always allowed', () => {
    expect(allowed('User-agent: *\nDisallow: /\n', '/robots.txt')).toBe(true);
  });
});

describe('robots.txt encoding', () => {
  it('compares paths percent-encoded (RFC 9309 Figure 4)', () => {
    expect(normalizeRobotsPath('/foo/bar/ツ')).toBe('/foo/bar/%E3%83%84');
    expect(normalizeRobotsPath('/foo/bar/%e3%83%84')).toBe('/foo/bar/%E3%83%84');
    expect(normalizeRobotsPath('/foo/bar/%62%61%7A')).toBe('/foo/bar/baz');
    expect(normalizeRobotsPath('/foo/bar?baz=https%3A%2F%2Ffoo.bar')).toBe('/foo/bar?baz=https%3A%2F%2Ffoo.bar');
    expect(allowed('User-agent: *\nDisallow: /foo/bar/ツ\n', '/foo/bar/%E3%83%84')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /foo/bar/%62%61%7A\n', '/foo/bar/baz')).toBe(false);
    // An encoded `*` is a character in the path, not a wildcard.
    expect(allowed('User-agent: *\nDisallow: /a%2Ab\n', '/aXb')).toBe(true);
  });

  it('reads a BOM, CRLF and CR line ends, comments, spacing and key misspellings', () => {
    const file = String.fromCharCode(0xfeff) + 'User-Agent : *   # all\r\nDISALLOW:/a # comment\rdisalow: /b\r\n  allow :  /a/ok  \n';
    expect(allowed(file, '/a/x')).toBe(false);
    expect(allowed(file, '/b')).toBe(false);
    expect(allowed(file, '/a/ok')).toBe(true);
  });

  it('reads the user-agent token: *, else its leading letters, digits, _ and -', () => {
    expect(robotsAgentToken('*')).toBe('*');
    expect(robotsAgentToken('Page2AI/1.0 (+https://page2ai.net)')).toBe('page2ai');
    expect(robotsAgentToken('MJ12bot')).toBe('mj12bot');
    expect(robotsAgentToken('')).toBe('');
  });
});

describe('robots.txt Crawl-delay', () => {
  it('reads the Crawl-delay of the group that applies, the largest when groups merge', () => {
    const file = 'User-agent: *\nDisallow: /tmp\nCrawl-delay: 30\n\nUser-agent: Page2AI\nCrawl-delay: 2\nDisallow: /x\n\n' +
      'User-agent: page2ai-core\nCrawl-delay: 5\nDisallow: /y\n';
    expect(evaluateRobots(parseRobotsTxt(file), '/a').crawlDelaySeconds).toBe(5);
    expect(evaluateRobots(parseRobotsTxt('User-agent: *\nCrawl-delay: 1.5\n'), '/a').crawlDelaySeconds).toBe(1.5);
    expect(evaluateRobots(parseRobotsTxt('User-agent: *\nCrawl-delay: soon\n'), '/a').crawlDelaySeconds).toBeUndefined();
    expect(evaluateRobots(parseRobotsTxt('User-agent: other\nCrawl-delay: 9\n'), '/a').crawlDelaySeconds).toBeUndefined();
  });

  it('a group with no rule runs on into the next user-agent line, as RFC 9309 and Google read it', () => {
    // RFC 9309 2.2 (a group is user-agent lines, then rules; blank lines change nothing) and 2.2.4 (other records
    // never end a group); Google's spec shows the same with a Sitemap line. A site that means the first group for
    // everyone writes a rule into it (Cloudflare's managed robots.txt has "Allow: /").
    expect(allowed('User-agent: *\nCrawl-delay: 10\n\nUser-agent: GPTBot\nDisallow: /\n', '/x')).toBe(false);
    expect(allowed('User-agent: *\nAllow: /\nCrawl-delay: 10\n\nUser-agent: GPTBot\nDisallow: /\n', '/x')).toBe(true);
  });

  it('a Crawl-delay line does not end the user-agent lines of its group', () => {
    const file = 'User-agent: other\nCrawl-delay: 3\nUser-agent: Page2AI\nDisallow: /\n';
    expect(allowed(file, '/x')).toBe(false);
  });
});

describe('robots.txt matching cost', () => {
  it('a file built to make matching backtrack is matched quickly', () => {
    const rules = Array.from({ length: 20_000 }, (_, i) => `Disallow: /*a*a*a*a*a*a*a*a*a*a*b${i}$`).join('\n');
    const p = parseRobotsTxt(`User-agent: *\n${rules}\n`);
    const path = '/' + 'a'.repeat(8_000);
    const t0 = performance.now();
    expect(evaluateRobots(p, path).allowed).toBe(true);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
