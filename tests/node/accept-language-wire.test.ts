// What a server receives as Accept-Language (P2A-104, 0.5.3). Node's fetch adds `accept-language: *` to a request
// that sets none (the Fetch standard lets a user agent append one; undici appends `*`), and Google's developer pages
// answer `*` with a machine translation into a random language. fetch-log.test.ts reads the headers core hands to
// fetch, where that `*` never shows: this test reads them where a site would, through a real fetch, a real undici
// ProxyAgent (http_proxy) and a local proxy that tunnels each CONNECT to a local server.
// DNS is stubbed to a public address: the guard resolves the name first, then the proxy carries the request.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { ProxyAgent } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

import { _resetRobotsCache, _robotsTxtCheck } from '../../src/node/robots-txt.js';
import {
  DEFAULT_ACCEPT_LANGUAGE,
  _resetHostThrottle,
  _withoutAcceptLanguage,
  fetchProtected,
} from '../../src/node/fetch-protected.js';

const PROXY_ENV = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY'];

describe('Accept-Language on the wire (P2A-104)', () => {
  const got: { path: string; acceptLanguage: string | undefined }[] = [];
  const sockets = new Set<Socket>();
  const savedEnv: Record<string, string | undefined> = {};
  let site: Server;
  let proxy: Server;
  let proxyUri: string;

  const answer = (req: IncomingMessage, res: ServerResponse): void => {
    const path = new URL(req.url ?? '/', 'http://wire.test').pathname;
    got.push({ path, acceptLanguage: req.headers['accept-language'] });
    if (path === '/robots.txt') res.writeHead(200, { 'content-type': 'text/plain' }).end('User-agent: *\nAllow: /\n');
    else res.writeHead(200, { 'content-type': 'text/html' }).end('<html lang="en"><body><p>text</p></body></html>');
  };
  const listen = (server: Server): Promise<number> =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

  beforeAll(async () => {
    site = createServer(answer);
    const sitePort = await listen(site);
    proxy = createServer(answer); // a request sent to the proxy without CONNECT would land here
    proxy.on('connect', (_req: IncomingMessage, client: Socket, head: Buffer) => {
      const upstream = connect(sitePort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      for (const s of [client, upstream]) {
        sockets.add(s);
        s.on('error', () => {});
        s.on('close', () => sockets.delete(s));
      }
    });
    proxyUri = `http://127.0.0.1:${await listen(proxy)}`;
    for (const name of PROXY_ENV) savedEnv[name] = process.env[name];
    for (const name of PROXY_ENV) delete process.env[name];
    process.env.http_proxy = proxyUri;
  });

  afterAll(async () => {
    for (const name of PROXY_ENV) delete process.env[name];
    for (const name of PROXY_ENV) if (savedEnv[name] !== undefined) process.env[name] = savedEnv[name];
    for (const s of sockets) s.destroy();
    for (const server of [site, proxy]) server.closeAllConnections();
    await Promise.all([site, proxy].map((server) => new Promise((resolve) => server.close(resolve))));
  });

  // tests/setup.ts turns the robots.txt check off before every test; these read the file as a real call does.
  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    got.length = 0;
    _resetRobotsCache();
    _resetHostThrottle();
  });

  it('the harness sees the header: Node fetch sends "*" when none is set, a set one as set', async () => {
    const agent = new ProxyAgent({ uri: proxyUri });
    try {
      await (await fetch('http://wire.test/plain', { dispatcher: agent } as RequestInit)).text();
      await (await fetch('http://wire.test/set', { headers: { 'accept-language': 'de' }, dispatcher: agent } as RequestInit)).text();
    } finally {
      await agent.close();
    }
    expect(got).toEqual([{ path: '/plain', acceptLanguage: '*' }, { path: '/set', acceptLanguage: 'de' }]);
  });

  it('core by default: robots.txt goes out with none, the page with DEFAULT_ACCEPT_LANGUAGE', async () => {
    await fetchProtected('http://wire.test/a');
    expect(got).toEqual([
      { path: '/robots.txt', acceptLanguage: undefined },
      { path: '/a', acceptLanguage: DEFAULT_ACCEPT_LANGUAGE },
    ]);
  });

  it('core with acceptLanguage "": none on robots.txt and none on the page', async () => {
    await fetchProtected('http://wire.test/b', { acceptLanguage: '' });
    expect(got).toEqual([
      { path: '/robots.txt', acceptLanguage: undefined },
      { path: '/b', acceptLanguage: undefined },
    ]);
  });

  it("core with a caller's language: the page carries it as given", async () => {
    await fetchProtected('http://wire.test/c', { acceptLanguage: 'de-DE,de;q=0.9' });
    expect(got).toEqual([
      { path: '/robots.txt', acceptLanguage: undefined },
      { path: '/c', acceptLanguage: 'de-DE,de;q=0.9' },
    ]);
  });
});

// fetch hands the dispatcher an object; undici also takes a flat name/value array and [name, value] pairs.
describe('_withoutAcceptLanguage', () => {
  it('drops the header in every form undici takes, whatever its case, and keeps the rest', () => {
    expect(_withoutAcceptLanguage({ accept: 'x', 'accept-language': '*' })).toEqual({ accept: 'x' });
    expect(_withoutAcceptLanguage(['accept', 'x', 'Accept-Language', '*', 'user-agent', 'y'])).toEqual(['accept', 'x', 'user-agent', 'y']);
    expect(_withoutAcceptLanguage([['ACCEPT-LANGUAGE', '*'], ['accept', 'x']] as Iterable<[string, string]>)).toEqual([['accept', 'x']]);
    expect(_withoutAcceptLanguage(new Map([['accept-language', '*'], ['accept', 'x']]))).toEqual([['accept', 'x']]);
    expect(_withoutAcceptLanguage(null)).toBeNull();
    expect(_withoutAcceptLanguage(undefined)).toBeUndefined();
  });
});
