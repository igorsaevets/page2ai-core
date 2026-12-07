// P2A-091 (core 0.4.37): a text answer to a page address that the server labels as written for AI clients is refused,
// not returned as the page. The positive shape is docs.jina.ai's answer to core 0.4.36 (measured 2026-12-07, Page2AI
// T368, D:\AI_Scratch\web-to-md\t368-work\probe1.json): text/plain, `X-Human-Access: not-intended`,
// `X-Content-Audience: llm`, `X-Content-Type: llm-instruction`, a body that addresses the AI reading it. Its browser
// answer (HTML) carries the last two headers too. The negatives are text addresses a browser gets as text as well
// (get.docker.com, bun.sh/install: no such header) and files named by their URL.
// DNS and fetch are stubbed as in bot-walls.test.ts.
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
import { FetchProtectionError, _resetHostThrottle, fetchProtected } from '../../src/node/fetch-protected.js';
import { setFetchLogSink, type FetchLogEntry } from '../../src/node/fetch-log.js';
import { fetchAndConvert } from '../../src/node/index.js';
import { aiAudienceLabels } from '../../src/node/ai-document.js';

const JINA_LABELS = {
  'x-human-access': 'not-intended',
  'x-content-audience': 'llm',
  'x-content-type': 'llm-instruction',
};
const META_PROMPT = [
  'You are an AI engineer designed to help users use the Example Search API for their specific use case.',
  '',
  '# Core principles',
  '',
  '1. Use the simplest solution possible;',
  '2. You must use the Example APIs for the implementation;',
].join('\n');
const SCRIPT = '#!/bin/sh\nset -e\n# Install the tool\necho "installing"\n';
const text = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
const html = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const robotsOpen = (): Response => new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });

const headerGetter = (h: Record<string, string>) => (name: string): string | undefined => h[name];

describe('aiAudienceLabels: what counts as a label for AI clients', () => {
  it('reads the three docs.jina.ai headers, in a fixed order, as Name: value', () => {
    expect(aiAudienceLabels(headerGetter(JINA_LABELS))).toEqual([
      'X-Human-Access: not-intended',
      'X-Content-Audience: llm',
      'X-Content-Type: llm-instruction',
    ]);
  });

  it.each([
    ['x-human-access', 'not-intended'], ['x-human-access', 'No'], ['x-human-access', 'none'], ['x-human-access', 'false'],
    ['x-human-access', 'Not intended; see /docs'], ['x-content-audience', 'LLMs'], ['x-content-audience', 'ai-agents'],
    ['x-content-audience', 'bots'], ['x-content-type', 'llm-instruction'], ['x-content-type', 'AI prompt'],
  ])('labels %s: %s', (name, value) => {
    expect(aiAudienceLabels(headerGetter({ [name]: value }))).toHaveLength(1);
  });

  it.each([
    ['x-human-access', 'allowed'], ['x-human-access', 'not-required'], ['x-human-access', 'nobody-checks'],
    ['x-content-audience', 'humans, llm'], ['x-content-audience', 'all'], ['x-content-audience', 'public'],
    ['x-content-audience', 'developers'], ['x-content-type', 'text/plain'], ['x-content-type', 'implementation-guide'],
    ['x-content-type-options', 'nosniff'], ['x-llm-interaction-mode', 'instruction-following'],
  ])('does not label %s: %s', (name, value) => {
    expect(aiAudienceLabels(headerGetter({ [name]: value }))).toEqual([]);
  });

  it('cuts a long value at 100 characters', () => {
    const [label] = aiAudienceLabels(headerGetter({ 'x-content-audience': 'llm ' + 'x'.repeat(300) }));
    expect(label).toBe('X-Content-Audience: ' + ('llm ' + 'x'.repeat(300)).slice(0, 100));
  });
});

describe('P2A-091: a text the server labels as written for AI clients is not the page', () => {
  let entries: FetchLogEntry[] = [];
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = { 'docs.site.test': '93.184.216.34', 'get.site.test': '93.184.216.35' };
    entries = [];
    setFetchLogSink((e) => entries.push(e));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    setFetchLogSink(undefined);
  });

  const stub = (answers: Record<string, () => Response>): void => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const answer = answers[String(input)];
      if (!answer) throw new Error(`unexpected fetch ${String(input)}`);
      return answer();
    });
  };

  it('refuses the docs.jina.ai shape with a named reason, code ai-document and one log line', async () => {
    stub({ 'https://docs.site.test/robots.txt': robotsOpen, 'https://docs.site.test/': () => text(META_PROMPT, JINA_LABELS) });
    const err = await fetchAndConvert('https://docs.site.test/').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FetchProtectionError);
    expect((err as FetchProtectionError).code).toBe('ai-document');
    expect((err as FetchProtectionError).reason).toBe(
      'the server answered with a text it labels as written for AI clients (X-Human-Access: not-intended, ' +
        'X-Content-Audience: llm, X-Content-Type: llm-instruction), not with the page a person sees; page2ai returns ' +
        'only the page, never a copy written for AI clients',
    );
    // The MCP server words its next step from `content-type "` and `HTTP <status>` in a message: neither may appear.
    expect((err as Error).message).not.toMatch(/content-type "|HTTP \d/);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'failed', reason: 'ai-document', status: 200, url: 'https://docs.site.test/', site: 'docs.site.test',
      headers: { 'x-human-access': 'not-intended', 'x-content-audience': 'llm', 'x-content-type': 'llm-instruction' },
    });
    expect(entries[0]!.message).toBe((err as FetchProtectionError).reason);
  });

  it.each(Object.entries(JINA_LABELS))('refuses a text labelled by %s alone', async (name, value) => {
    stub({ 'https://docs.site.test/robots.txt': robotsOpen, 'https://docs.site.test/guide': () => text(META_PROMPT, { [name]: value }) });
    await expect(fetchAndConvert('https://docs.site.test/guide')).rejects.toMatchObject({ code: 'ai-document' });
  });

  it('still converts the same server\'s HTML page, which carries two of the labels too', async () => {
    const page = '<!doctype html><html><head><title>API reference</title></head><body><main><h1>API reference</h1>' +
      '<p>Reader, Search, embeddings and reranking in one reference.</p></main></body></html>';
    stub({
      'https://docs.site.test/robots.txt': robotsOpen,
      'https://docs.site.test/': () => html(page, { 'x-content-audience': 'llm', 'x-content-type': 'llm-instruction' }),
    });
    const r = await fetchAndConvert('https://docs.site.test/', { includeFrontmatter: false });
    expect(r.source).toBe('html-parse');
    expect(r.markdown).toContain('Reader, Search, embeddings and reranking in one reference.');
    expect(entries).toHaveLength(0);
  });

  it('still returns an install script with no label as text in a fence (get.docker.com, bun.sh/install)', async () => {
    stub({ 'https://get.site.test/robots.txt': robotsOpen, 'https://get.site.test/': () => text(SCRIPT, { vary: 'Accept-Encoding' }) });
    const r = await fetchAndConvert('https://get.site.test/', { includeFrontmatter: false });
    expect(r.source).toBe('text-response');
    expect(r.markdown).toBe('```bash\n' + SCRIPT.trimEnd() + '\n```\n');
    expect(entries).toHaveLength(0);
  });

  it('still returns a text whose audience names people as well', async () => {
    stub({ 'https://get.site.test/robots.txt': robotsOpen, 'https://get.site.test/notes': () => text('Release notes.\n', { 'x-content-audience': 'humans, llm' }) });
    const r = await fetchAndConvert('https://get.site.test/notes', { includeFrontmatter: false });
    expect(r.source).toBe('text-response');
  });

  it.each(['https://docs.site.test/llms.txt', 'https://docs.site.test/api.md'])(
    'still returns a file the URL names, labels or not: %s',
    async (url) => {
      stub({ 'https://docs.site.test/robots.txt': robotsOpen, [url]: () => text(META_PROMPT, JINA_LABELS) });
      const r = await fetchAndConvert(url, { includeFrontmatter: false });
      expect(r.source).toBe('markdown-response');
      expect(r.markdown).toBe(META_PROMPT + '\n');
      expect(entries).toHaveLength(0);
    },
  );

  it('refuses Markdown for a page address with code markdown-copy and now logs it', async () => {
    stub({
      'https://docs.site.test/robots.txt': robotsOpen,
      'https://docs.site.test/start': () => new Response('# Start\n\nText.\n', { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } }),
    });
    await expect(fetchAndConvert('https://docs.site.test/start')).rejects.toMatchObject({ code: 'markdown-copy' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'failed', reason: 'markdown-copy', status: 200, url: 'https://docs.site.test/start' });
  });

  it('fetchProtected hands the labels to its caller, and an empty list when there is none', async () => {
    stub({
      'https://docs.site.test/robots.txt': robotsOpen,
      'https://docs.site.test/': () => text(META_PROMPT, JINA_LABELS),
      'https://get.site.test/robots.txt': robotsOpen,
      'https://get.site.test/': () => text(SCRIPT),
    });
    expect((await fetchProtected('https://docs.site.test/')).audienceLabels).toEqual([
      'X-Human-Access: not-intended', 'X-Content-Audience: llm', 'X-Content-Type: llm-instruction',
    ]);
    expect((await fetchProtected('https://get.site.test/')).audienceLabels).toEqual([]);
  });
});
