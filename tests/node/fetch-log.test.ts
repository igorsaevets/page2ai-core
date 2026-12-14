// The refused / failed logs (fetch-log.ts, Page2AI T339), the default User-Agent and Accept-Language (0.4.32).
// DNS and fetch are stubbed as in robots-txt-fetch.test.ts; the jsonl sink writes to a fresh temp folder.
// The headers checked here are the ones core hands to fetch. Node's fetch adds `accept-language: *` after them when
// none is set (P2A-104), so what goes out on the wire is read in accept-language-wire.test.ts.
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));

import { _resetRobotsCache, _robotsTxtCheck, setRobotsUnreachablePolicy } from '../../src/node/robots-txt.js';
import { DEFAULT_ACCEPT_LANGUAGE, DEFAULT_UA, _resetHostThrottle, fetchProtected } from '../../src/node/fetch-protected.js';
import {
  fetchLogSinkFromEnv,
  flushFetchLog,
  hostOnlyEntry,
  jsonlFetchLogSink,
  logUrl,
  setFetchLogSink,
  type FetchLogEntry,
} from '../../src/node/fetch-log.js';
import { CORE_VERSION } from '../../src/shared/constants.js';

type Answer = (url: string, init?: RequestInit) => Response | Promise<Response>;
const page = (status = 200, headers: Record<string, string> = {}): Response =>
  new Response('<html><body><p>text</p></body></html>', { status, headers: { 'content-type': 'text/html', ...headers } });
const robots = (text: string, status = 200): Response =>
  new Response(text, { status, headers: { 'content-type': 'text/plain' } });

describe('fetch logs, User-Agent, Accept-Language', () => {
  let entries: FetchLogEntry[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let seen: { url: string; headers: Record<string, string> }[];

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = { 'site.test': '93.184.216.34', 'wall.test': '93.184.216.35' };
    entries = [];
    seen = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  const stubFetch = (answers: Record<string, Answer>) => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      const answer = answers[url];
      if (!answer) throw new Error(`unexpected fetch ${url}`);
      return answer(url, init);
    });
  };

  it('the default User-Agent links the fetcher page and keeps the product token', () => {
    expect(DEFAULT_UA).toBe(`page2ai-core/${CORE_VERSION} (+https://page2ai.net/fetcher/)`);
  });

  it('core hands fetch an Accept-Language for a page only (P2A-116), none for robots.txt or ""', async () => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('User-agent: *\nAllow: /\n'), 'https://site.test/a': () => page() });
    await fetchProtected('https://site.test/a');
    expect(seen[0]!.headers['accept-language']).toBeUndefined();
    expect(seen[1]!.headers['accept-language']).toBe(DEFAULT_ACCEPT_LANGUAGE);
    expect(seen[1]!.headers['user-agent']).toBe(DEFAULT_UA);
    _resetHostThrottle();
    await fetchProtected('https://site.test/a', { acceptLanguage: '' });
    expect(seen[2]!.headers['accept-language']).toBeUndefined();
  });

  it('a Disallow refusal goes to the refused log with the file, group, rule and line', async () => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('User-agent: *\nDisallow: /private\n') });
    await expect(fetchProtected('https://site.test/private/doc?q=1')).rejects.toThrow();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'refused', reason: 'robots.txt Disallow', url: 'https://site.test/private/doc?q=1', site: 'site.test',
      robots: { file: 'https://site.test/robots.txt', group: 'User-agent: *', rule: 'Disallow: /private', line: 2 },
      user_agent: DEFAULT_UA, core: CORE_VERSION,
    });
    expect(entries[0]!.message).toMatch(/^robots\.txt of https:\/\/site\.test disallows/);
    expect(entries[0]).not.toHaveProperty('final_url');
    expect(Date.parse(entries[0]!.time)).not.toBeNaN();
  });

  it('a refusal on a redirect hop logs the full path: every redirect and the refused URL (P2A-119)', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('User-agent: *\nAllow: /\n'),
      'https://site.test/article': () => new Response(null, { status: 302, headers: { location: 'https://wall.test/check?u=1' } }),
      'https://wall.test/robots.txt': () => robots('User-agent: *\nDisallow: /check\n'),
    });
    await expect(fetchProtected('https://site.test/article')).rejects.toThrow(/the requested page redirected to/);
    expect(entries[0]).toMatchObject({
      kind: 'refused', url: 'https://site.test/article', final_url: 'https://wall.test/check?u=1',
      redirects: [{ from: 'https://site.test/article', status: 302, to: 'https://wall.test/check?u=1' }],
      robots: { file: 'https://wall.test/robots.txt', rule: 'Disallow: /check' },
    });
  });

  // A 403 that names its bot wall (cf-mitigated...) is reason 'bot-wall' since 0.4.35: tests/node/bot-walls.test.ts.
  it('an HTTP error goes to the failed log with its status and the headers that tell a bot wall', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('', 404),
      'https://site.test/a': () => page(403, { server: 'cloudflare', 'retry-after': '30', 'set-cookie': 'x=1' }),
    });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/HTTP 403/);
    expect(entries[0]).toMatchObject({
      kind: 'failed', reason: 'http-status', status: 403,
      headers: { server: 'cloudflare', 'retry-after': '30', 'content-type': 'text/html' },
    });
    expect(entries[0]!.headers).not.toHaveProperty('set-cookie');
  });

  it('a network error goes to the failed log with its code and cause chain', async () => {
    stubFetch({
      'https://site.test/robots.txt': () => robots('', 404),
      'https://site.test/a': () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      },
    });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow('fetch failed');
    expect(entries[0]).toMatchObject({ kind: 'failed', reason: 'network', code: 'ECONNRESET' });
    expect(entries[0]!.causes).toEqual(['TypeError: fetch failed', 'Error [ECONNRESET]: read ECONNRESET']);
    expect(entries[0]).not.toHaveProperty('status');
  });

  it('a robots.txt that could not be read is named in the failed entry of the page', async () => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('', 503), 'https://site.test/a': () => page(503) });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/HTTP 503/);
    expect(entries[0]).toMatchObject({
      kind: 'failed', status: 503, robots_unread: [{ file: 'https://site.test/robots.txt', reason: 'status 503' }],
    });
  });

  // T389: under setRobotsUnreachablePolicy('refuse') the page is not requested, and the line is a refusal.
  it("a page kept out by a robots.txt that could not be read is a refused entry (policy 'refuse')", async () => {
    setRobotsUnreachablePolicy('refuse');
    try {
      stubFetch({ 'https://site.test/robots.txt': () => robots('', 503), 'https://site.test/a': () => page() });
      await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/could not be read \(status 503\)/);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        kind: 'refused', reason: 'robots.txt unreachable', site: 'site.test',
        robots_unread: [{ file: 'https://site.test/robots.txt', reason: 'status 503' }],
      });
      expect(entries[0]).not.toHaveProperty('robots');
      expect(entries[0]).not.toHaveProperty('status');
      expect(hostOnlyEntry(entries[0]!)).toMatchObject({
        kind: 'refused', reason: 'robots.txt unreachable', url: 'site.test', message: 'robots.txt unreachable',
        robots_unread: [{ file: 'site.test', reason: 'status 503' }],
      });
    } finally {
      setRobotsUnreachablePolicy('request');
    }
  });

  it('a name that does not resolve is a dns failure', async () => {
    stubFetch({});
    await expect(fetchProtected('https://nowhere.test/a')).rejects.toThrow();
    expect(entries[0]).toMatchObject({ kind: 'failed', reason: 'dns', site: 'nowhere.test' });
  });

  it('nothing is logged for a page read, or for a fetch the caller stopped', async () => {
    stubFetch({ 'https://site.test/robots.txt': () => robots('', 404), 'https://site.test/a': () => page() });
    await fetchProtected('https://site.test/a');
    const stop = new AbortController();
    stop.abort();
    await expect(fetchProtected('https://site.test/a', { signal: stop.signal })).rejects.toThrow();
    expect(entries).toEqual([]);
  });

  it('a sink that throws changes nothing', async () => {
    setFetchLogSink(() => { throw new Error('disk full'); });
    stubFetch({ 'https://site.test/robots.txt': () => robots('', 404), 'https://site.test/a': () => page(404) });
    await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/HTTP 404/);
  });

  it('a URL is logged without its user name, password and fragment', () => {
    expect(logUrl('https://user:secret@site.test/a?b=1#frag')).toBe('https://site.test/a?b=1');
  });

  describe('jsonl files', () => {
    let dir: string;
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'p2a-log-')); });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    const refused: FetchLogEntry = {
      time: '2026-12-02T12:00:00.000Z', kind: 'refused', url: 'https://site.test/private/doc?token=abc', site: 'site.test',
      reason: 'robots.txt Disallow', message: 'robots.txt of https://site.test disallows /private/doc?token=abc ...',
      final_url: 'https://wall.test/x?y=1', redirects: [{ from: 'https://site.test/p', status: 302, to: 'https://wall.test/x?y=1' }],
      robots: { file: 'https://wall.test/robots.txt', group: 'User-agent: *', rule: 'Disallow: /x', line: 2 },
      elapsed_ms: 12, user_agent: 'ua', core: '0.4.32',
    };

    it('writes refused and failed entries to two files, one JSON object per line', async () => {
      const sink = jsonlFetchLogSink(dir);
      sink(refused);
      sink({ ...refused, kind: 'failed', reason: 'network' });
      sink(refused);
      await flushFetchLog();
      expect((await readdir(dir)).sort()).toEqual(['failed.jsonl', 'refused.jsonl']);
      const lines = (await readFile(join(dir, 'refused.jsonl'), 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual(refused);
    });

    it('host mode keeps host names only: no path, query or message text', async () => {
      const sink = jsonlFetchLogSink(dir, { urls: 'host' });
      sink(refused);
      await flushFetchLog();
      const text = await readFile(join(dir, 'refused.jsonl'), 'utf8');
      expect(text).not.toContain('/private');
      expect(text).not.toContain('token');
      expect(text).not.toContain('y=1');
      expect(JSON.parse(text)).toMatchObject({ url: 'site.test', final_url: 'wall.test', robots: { file: 'wall.test', rule: 'Disallow: /x' } });
      expect(hostOnlyEntry(refused).redirects).toEqual([{ from: 'site.test', status: 302, to: 'wall.test' }]);
    });

    it('moves a file past its size to <name>.1.jsonl and starts a new one', async () => {
      await writeFile(join(dir, 'failed.jsonl'), 'x'.repeat(900));
      const sink = jsonlFetchLogSink(dir, { maxBytes: 1000 });
      sink({ ...refused, kind: 'failed' });
      await flushFetchLog();
      expect((await readFile(join(dir, 'failed.1.jsonl'), 'utf8'))).toBe('x'.repeat(900));
      expect(JSON.parse(await readFile(join(dir, 'failed.jsonl'), 'utf8'))).toMatchObject({ kind: 'failed' });
    });

    it('PAGE2AI_LOG_DIR turns the files on; without it there is no sink', async () => {
      expect(fetchLogSinkFromEnv({})).toBeUndefined();
      const sink = fetchLogSinkFromEnv({ PAGE2AI_LOG_DIR: dir, PAGE2AI_LOG_URLS: 'host' });
      sink!(refused);
      await flushFetchLog();
      expect(JSON.parse(await readFile(join(dir, 'refused.jsonl'), 'utf8'))).toMatchObject({ url: 'site.test' });
    });

    // 0.4.33: the live check of 0.4.32 found both files empty: the MCP server exited right after its answer and the
    // queued asynchronous append never ran. The line must be on disk when the fetch's error reaches the caller.
    it('the line is on disk when fetchProtected rejects, with no flush', async () => {
      setFetchLogSink(jsonlFetchLogSink(dir));
      stubFetch({ 'https://site.test/robots.txt': () => robots('', 404), 'https://site.test/a': () => page(500) });
      await expect(fetchProtected('https://site.test/a')).rejects.toThrow(/HTTP 500/);
      const { readFileSync } = await import('node:fs');
      expect(JSON.parse(readFileSync(join(dir, 'failed.jsonl'), 'utf8'))).toMatchObject({ kind: 'failed', status: 500 });
    });

    it('a page fetch with the file sink set writes its refusal to disk', async () => {
      setFetchLogSink(jsonlFetchLogSink(dir));
      stubFetch({ 'https://site.test/robots.txt': () => robots('User-agent: Page2AI\nDisallow: /\n') });
      await expect(fetchProtected('https://site.test/a')).rejects.toThrow();
      await flushFetchLog();
      expect(JSON.parse(await readFile(join(dir, 'refused.jsonl'), 'utf8'))).toMatchObject({
        kind: 'refused', url: 'https://site.test/a', robots: { group: 'User-agent: page2ai' },
      });
    });
  });
});
