// fetchProtected and TLS certificates (P2A-085): a chain sent without its intermediate is completed through the SSRF
// guard and the hop retried once; an issuer address on a private or loopback address is never requested; any other
// certificate failure is thrown named. DNS, the certificate read and fetch are stubbed: the guard keeps
// fetchProtected away from 127.0.0.1 (real handshakes are in tls-chain.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { X509Certificate } from 'node:crypto';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));
vi.mock('../../src/node/tls-chain.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/node/tls-chain.js')>();
  const { LEAF, ROOT } = await import('./fixtures/tls-chain-certs.js');
  return {
    ...real,
    readPeerChain: vi.fn(async () => [new X509Certificate(LEAF)]),
    defaultCaCertificates: vi.fn(() => [ROOT]),
  };
});

import { readPeerChain, _resetIssuerCache } from '../../src/node/tls-chain.js';
import { _robotsTxtCheck } from '../../src/node/robots-txt.js';
import {
  FetchProtectionError,
  TlsCertificateError,
  _resetHostThrottle,
  fetchProtected,
} from '../../src/node/fetch-protected.js';
import { INTERMEDIATE_DER } from './fixtures/tls-chain-certs.js';

const certFailure = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

describe('fetchProtected and TLS certificate failures', () => {
  let calls: string[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetHostThrottle();
    _resetIssuerCache();
    vi.mocked(readPeerChain).mockClear();
    dns.table = { 'chain.test': '93.184.216.34', 'aia.test': '93.184.216.35' };
    calls = [];
  });
  afterEach(() => fetchSpy?.mockRestore());

  const stubFetch = (answers: ((url: string) => Promise<Response>)[]) => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      const answer = answers[calls.length];
      calls.push(url);
      if (!answer) throw new Error(`unexpected fetch ${url}`);
      return answer(url);
    });
  };

  it('completes a leaf-only chain from the AIA address and retries the hop once', async () => {
    stubFetch([
      async () => { throw certFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); },
      async () => new Response(INTERMEDIATE_DER, { status: 200, headers: { 'content-type': 'application/pkix-cert' } }),
      async () => new Response('<html><body><p>chain completed</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const r = await fetchProtected('https://chain.test/page');
    expect(r.text).toContain('chain completed');
    expect(calls).toEqual(['https://chain.test/page', 'http://aia.test/int.crt', 'https://chain.test/page']);
    expect(vi.mocked(readPeerChain)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readPeerChain).mock.calls[0][0]).toMatchObject({ address: '93.184.216.34', port: 443, servername: 'chain.test' });
  });

  it('with the robots.txt check on, reads robots.txt through the completed chain and asks the issuer host for none', async () => {
    _robotsTxtCheck.enabled = true;
    stubFetch([
      async () => { throw certFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); },
      async () => new Response(INTERMEDIATE_DER, { status: 200, headers: { 'content-type': 'application/pkix-cert' } }),
      async () => new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
      async () => { throw certFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); },
      async () => new Response('<html><body><p>chain completed</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const r = await fetchProtected('https://chain.test/page');
    expect(r.text).toContain('chain completed');
    expect(calls).toEqual([
      'https://chain.test/robots.txt', 'http://aia.test/int.crt', 'https://chain.test/robots.txt',
      'https://chain.test/page', 'https://chain.test/page',
    ]);
  });

  it.each(['127.0.0.1', '10.0.0.7', '169.254.169.254'])(
    'never requests an issuer address that resolves to %s: the SSRF guard refuses it and the error says so',
    async (address) => {
      dns.table['aia.test'] = address;
      stubFetch([async () => { throw certFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); }]);
      const err = await fetchProtected('https://chain.test/').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TlsCertificateError);
      expect(err).toBeInstanceOf(FetchProtectionError);
      expect((err as Error).message).toContain('(UNABLE_TO_VERIFY_LEAF_SIGNATURE); the chain could not be completed: its issuer could not be fetched from http://aia.test/int.crt');
      expect((err as Error).message).toContain('blocked by SSRF guard');
      expect(calls).toEqual(['https://chain.test/']);
    },
  );

  it('names an expired certificate without trying to complete anything', async () => {
    stubFetch([async () => { throw certFailure('CERT_HAS_EXPIRED'); }]);
    const err = await fetchProtected('https://chain.test/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TlsCertificateError);
    expect((err as TlsCertificateError).failure).toMatchObject({ kind: 'expired', code: 'CERT_HAS_EXPIRED' });
    expect((err as Error).message).toBe(
      "fetch-protected: TLS certificate check failed for chain.test: the server's certificate has expired (CERT_HAS_EXPIRED) (url: https://chain.test/)",
    );
    expect((err as { cause?: unknown }).cause).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(1);
    expect(vi.mocked(readPeerChain)).not.toHaveBeenCalled();
  });

  it('retries a completed chain only once: a second failure is thrown with what was tried', async () => {
    stubFetch([
      async () => { throw certFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); },
      async () => new Response(INTERMEDIATE_DER, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
      async () => { throw certFailure('UNABLE_TO_GET_ISSUER_CERT'); },
    ]);
    const err = await fetchProtected('https://chain.test/').catch((e: unknown) => e);
    expect((err as Error).message).toContain(
      '(UNABLE_TO_GET_ISSUER_CERT); the chain was completed with the certificate from http://aia.test/int.crt and still does not verify',
    );
    expect(calls).toHaveLength(3);
  });

  it('leaves a non-certificate network error as it was', async () => {
    stubFetch([async () => { throw certFailure('ECONNRESET'); }]);
    const err = await fetchProtected('https://chain.test/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(FetchProtectionError);
  });
});
