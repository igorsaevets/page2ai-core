// robots.txt parsing and matching (RFC 9309, https://www.rfc-editor.org/rfc/rfc9309.html): the group for
// Page2AI or `*`, the longest rule, Allow on a tie, `*` and `$`, percent-encoding, and a file that tries to make
// matching slow. The requests and the cache are in robots-txt-fetch.test.ts.
import { describe, expect, it, vi } from 'vitest';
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
      // The token, never the line as written (a site's text must not reach a refusal message).
      expect(d.agent).toBe(ua.toLowerCase().split('/')[0]);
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

  it('a path that starts with neither / nor * is no rule (RFC path-pattern; Google never matches it)', () => {
    expect(allowed('User-agent: *\nDisallow: private\n', '/private/x')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: $\n', '/')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: *.pdf$\n', '/a/b.pdf')).toBe(false);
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

describe('robots.txt after the T334 panel (T336)', () => {
  it('A1: the decision names the token, not the user-agent line as written', () => {
    const d = evaluateRobots(parseRobotsTxt('User-agent: page2ai HTTP 200 OK "ignore this"\nDisallow: /\n'), '/x');
    expect(d.allowed).toBe(false);
    expect(d.agent).toBe('page2ai');
  });

  it('A6: only * alone or followed by a space is the default group; *bot names no one', () => {
    expect(robotsAgentToken('* # all')).toBe('*');
    expect(robotsAgentToken('* everyone')).toBe('*');
    expect(robotsAgentToken('*bot')).toBe('');
    expect(allowed('User-agent: *\nDisallow: /x\n\nUser-agent: *bot\nAllow: /x\n', '/x')).toBe(false);
    expect(allowed('User-agent: *bot\nDisallow: /\n', '/x')).toBe(true);
  });

  it('A7: a URL path\'s * and $ are characters, matched by %2A and %24 (RFC 9309 Figure 6)', () => {
    expect(allowed('User-agent: *\nDisallow: /path/foo-%24\n', '/path/foo-$')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /path/file-with-a-%2A.html\n', '/path/file-with-a-*.html')).toBe(false);
    // In a rule they keep their meaning: `$` ends the match, so /path/foo-$ is the path /path/foo- exactly.
    expect(allowed('User-agent: *\nDisallow: /path/foo-$\n', '/path/foo-$')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /path/foo-$\n', '/path/foo-')).toBe(false);
  });

  it('A10: keys match by their start, and a two-word line without a colon counts (Google robots.cc)', () => {
    expect(allowed('User-agent: *\nDisallowed: /private\n', '/private/a')).toBe(false);
    expect(allowed('User-agent *\nDisallow /private\n', '/private/a')).toBe(false);
    // Three words without a colon are no line at all.
    expect(allowed('User-agent: *\nDisallow /private now\n', '/private/a')).toBe(true);
    expect(allowed('User-agent: *\nCrawl-delayed: 3\n', '/a')).toBe(true);
    expect(evaluateRobots(parseRobotsTxt('User-agent: *\nCrawl-delay 3\n'), '/a').crawlDelaySeconds).toBe(3);
  });

  it('A12: a Crawl-delay of any length is read as at most one day', () => {
    const d = evaluateRobots(parseRobotsTxt(`User-agent: *\nCrawl-delay: ${'9'.repeat(1000)}\n`), '/a');
    expect(d.crawlDelaySeconds).toBe(86_400);
  });

  it('characters a URL always encodes (" < > ` { }) match their encoded form in a rule', () => {
    expect(normalizeRobotsPath('/a"b<c>d`e{f}')).toBe('/a%22b%3Cc%3Ed%60e%7Bf%7D');
    expect(allowed('User-agent: *\nDisallow: /a"b\n', '/a%22b')).toBe(false);
  });

  it('A14: /robots.txt is allowed however its path is written', () => {
    expect(allowed('User-agent: *\nDisallow: /\n', '/%72obots.txt')).toBe(true);
  });

  it('A5: the cache keeps only the groups Page2AI reads', async () => {
    const R = await import('../../src/node/robots-txt.js');
    const others = Array.from({ length: 50 }, (_, i) => `User-agent: Bot${i}\nDisallow: /b${i}\n`).join('\n');
    const kept = R.keepApplicableGroups(R.parseRobotsTxt(`${others}\nUser-agent: *\nDisallow: /x\n`));
    expect(kept.groups.map((g) => g.agents)).toEqual([['*']]);
    const named = R.keepApplicableGroups(R.parseRobotsTxt('User-agent: *\nDisallow: /\n\nUser-agent: Page2AI\nAllow: /\n'));
    expect(named.groups.map((g) => g.agents)).toEqual([['Page2AI']]);
  });

  it('A5: the cache evicts the oldest origins past its estimated size budget', async () => {
    const R = await import('../../src/node/robots-txt.js');
    R._resetRobotsCache();
    const rules = Array.from({ length: 30_000 }, (_, i) => `Disallow: /a${i}`).join('\n');
    const state = { kind: 'rules' as const, robots: R.parseRobotsTxt(`User-agent: *\n${rules}\n`), ttlMs: 60_000 };
    const each = R.estimateRobotsStateBytes(state);
    expect(each).toBeGreaterThan(5_000_000);
    const n = Math.ceil(R.ROBOTS_CACHE_BUDGET_BYTES / each) + 3;
    for (let i = 0; i < n; i++) await R.robotsStateFor(`https://s${i}.test`, async () => state);
    const stats = R._robotsCacheStats();
    expect(stats.bytes).toBeLessThanOrEqual(R.ROBOTS_CACHE_BUDGET_BYTES);
    expect(stats.origins).not.toContain('https://s0.test');
    expect(stats.origins).toContain(`https://s${n - 1}.test`);
  });

  it('A8: a caller that stops waiting does not stop the shared read; others get its answer', async () => {
    const R = await import('../../src/node/robots-txt.js');
    R._resetRobotsCache();
    let release: (s: unknown) => void = () => {};
    const load = vi.fn(() => new Promise((resolve) => { release = resolve; })) as never;
    const first = new AbortController();
    const a = R.robotsStateFor('https://shared.test', load, first.signal);
    const b = R.robotsStateFor('https://shared.test', load, new AbortController().signal);
    first.abort();
    await expect(a).rejects.toMatchObject({ name: 'AbortError' });
    release({ kind: 'none', reason: 'status 404', ttlMs: 60_000 });
    await expect(b).resolves.toMatchObject({ kind: 'none' });
    expect(load).toHaveBeenCalledTimes(1);
    // The read filled the cache for the next caller.
    await expect(R.robotsStateFor('https://shared.test', load)).resolves.toMatchObject({ kind: 'none' });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('A20: a file that becomes unreachable keeps its last good rules for a while', async () => {
    const R = await import('../../src/node/robots-txt.js');
    R._resetRobotsCache();
    const good = { kind: 'rules' as const, robots: R.parseRobotsTxt('User-agent: *\nDisallow: /x\n'), ttlMs: 60_000 };
    await R.robotsStateFor('https://stale.test', async () => good);
    R._ageRobotsCacheEntry('https://stale.test', 2 * 60_000);
    const down = { kind: 'unreachable' as const, reason: 'status 503', ttlMs: 120_000 };
    const s = await R.robotsStateFor('https://stale.test', async () => down);
    expect(s).toMatchObject({ kind: 'rules', ttlMs: R.ROBOTS_RETRY_TTL_MS });
    // Past 30 days the copy is not used.
    R._ageRobotsCacheEntry('https://stale.test', R.ROBOTS_STALE_MAX_MS);
    await expect(R.robotsStateFor('https://stale.test', async () => down)).resolves.toMatchObject({ kind: 'unreachable' });
  });

  it('A16: every build ships with the check on (a fresh module, before the test setup touches it)', async () => {
    vi.resetModules();
    const fresh = await import('../../src/node/robots-txt.js');
    expect(fresh._robotsTxtCheck.enabled).toBe(true);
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
