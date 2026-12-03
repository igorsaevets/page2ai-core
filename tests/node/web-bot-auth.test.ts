// Web Bot Auth (BL-74 (b), Page2AI T341): request signatures (RFC 9421) as draft-ietf-webbotauth-httpsig-protocol-01
// and Cloudflare describe them, and the signed key directory.
//
// The draft's Ed25519 test vectors (Appendix "Test vectors", key test-key-ed25519 of RFC 9421 Appendix B.1.4) are
// checked with the PUBLIC key only: each published signature must verify over the signature base this module
// builds, so a base that differs by one byte fails. No private test key is stored here. The signer itself is then
// checked the way a receiver checks it: a small verifier below re-reads the headers it sent, rebuilds the base
// from them and verifies with the public key.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';

const dns = vi.hoisted(() => ({ table: {} as Record<string, string> }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    const address = dns.table[host];
    if (address) return [{ address, family: 4 }];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }),
}));

import {
  WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE,
  contentDigestOf,
  createWebBotAuthSigner,
  directoryBody,
  directorySignatureBase,
  ed25519Thumbprint,
  requestSignatureBase,
  requestSignatureHeaders,
  setRequestSigner,
} from '../../src/node/web-bot-auth.js';
import { _resetRobotsCache, _robotsTxtCheck } from '../../src/node/robots-txt.js';
import { _resetHostThrottle, fetchProtected } from '../../src/node/fetch-protected.js';

// RFC 9421 Appendix B.1.4, the public half of test-key-ed25519.
const TEST_X = 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs';
const TEST_KEYID = 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U';
const testPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: TEST_X }, format: 'jwk' });

const verifies = (base: string, sigB64: string, pub: KeyObject = testPublicKey): boolean =>
  verify(null, Buffer.from(base, 'utf8'), pub, Buffer.from(sigB64, 'base64'));

// A receiver's reading of one signature: the label's Signature-Input member and Signature member.
const member = (header: string, label: string): string => {
  const parts = header.split(/,\s*(?=[a-z*][a-z0-9_\-.*]*=)/);
  const hit = parts.find((p) => p.startsWith(`${label}=`));
  if (!hit) throw new Error(`no member ${label} in ${header}`);
  return hit.slice(label.length + 1);
};
const sigBytes = (header: string, label: string): string => {
  const m = /^:([A-Za-z0-9+/=]+):$/.exec(member(header, label));
  if (!m) throw new Error('signature is not a byte sequence');
  return m[1];
};
// Rebuilds the base of a request signature from what was sent, as a verifier does (RFC 9421 3.2).
const receiverBase = (authority: string, headers: Record<string, string>, label: string): string => {
  const params = member(headers['signature-input'], label);
  const components = /^\(([^)]*)\)/.exec(params)![1].match(/"[^"]+"(?:;key="[^"]+")?/g)!;
  const lines = components.map((c) => {
    if (c === '"@authority"') return `"@authority": ${authority}`;
    if (c === '"signature-agent"') return `"signature-agent": ${headers['signature-agent'].trim()}`;
    const key = /^"signature-agent";key="([^"]+)"$/.exec(c);
    if (key) return `${c}: ${member(headers['signature-agent'], key[1])}`;
    throw new Error(`unexpected component ${c}`);
  });
  return `${lines.join('\n')}\n"@signature-params": ${params}`;
};
const paramOf = (params: string, name: string): string | undefined =>
  new RegExp(`;${name}=("[^"]*"|\\d+)`).exec(params)?.[1];
const independentThumbprint = (pub: KeyObject): string => {
  const { x } = pub.export({ format: 'jwk' }) as { x: string };
  return createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');
};

const newKey = () => generateKeyPairSync('ed25519');

describe('Web Bot Auth: the draft test vectors', () => {
  it('computes the JWK thumbprint of the RFC 9421 test key', () => {
    expect(ed25519Thumbprint(TEST_X)).toBe(TEST_KEYID);
  });

  it('builds the dictionary-form base the draft signed (sig2, Signature-Agent member)', () => {
    const base = requestSignatureBase({
      authority: 'example.com',
      form: 'dictionary',
      label: 'sig2',
      agentHeader: 'sig2="https://signature-agent.test"',
      agentMember: '"https://signature-agent.test"',
      created: 1735689600,
      expires: 4889289600,
      keyid: TEST_KEYID,
      nonce: 'n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==',
    });
    expect(base).toBe(
      '"@authority": example.com\n' +
        '"signature-agent";key="sig2": "https://signature-agent.test"\n' +
        '"@signature-params": ("@authority" "signature-agent";key="sig2");created=1735689600' +
        ';keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=4889289600' +
        ';nonce="n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA=="' +
        ';tag="web-bot-auth"',
    );
    const sig = 'CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==';
    expect(verifies(base, sig)).toBe(true);
    expect(verifies(base.replace('example.com', 'example.org'), sig)).toBe(false);
  });

  it('builds the legacy string-form base the draft signed (the form Cloudflare verifies)', () => {
    const base = requestSignatureBase({
      authority: 'example.com',
      form: 'string',
      label: 'sig2',
      agentHeader: '"https://signature-agent.test"',
      created: 1735689600,
      expires: 1735693200,
      keyid: TEST_KEYID,
      nonce: 'e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==',
    });
    const sig = 'jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==';
    expect(verifies(base, sig)).toBe(true);
    expect(verifies(base.replace(';tag=', ';tag= '), sig)).toBe(false);
  });

  it('builds the directory body, Content-Digest and possession-proof base the draft signed', () => {
    const body = directoryBody({ kty: 'OKP', crv: 'Ed25519', kid: TEST_KEYID, x: TEST_X, use: 'sig' });
    expect(body).toBe(
      '{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U",' +
        '"x":"JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs","use":"sig"}]}',
    );
    const contentDigest = contentDigestOf(body);
    expect(contentDigest).toBe('sha-256=:CADMT2aBdV/rqQr/NIru64ERQkCobVvllA4V0fLFDu0=:');
    const base = directorySignatureBase('binding', {
      authority: 'signature-agent.test',
      contentDigest,
      keyid: TEST_KEYID,
      created: 1735689600,
      expires: 4889289600,
      nonce: 'unused in this form',
    });
    const sig = 'l6P8R67tm3kujAxbHWio7ll01qrEZ0dKD/WWlGhNYEmTnFZM8Wt0VQ9zqGfvo7T/UMkBxsigzChM1Gpz7gOVBg==';
    expect(verifies(base, sig)).toBe(true);
  });
});

describe('Web Bot Auth: the signer, read back as a receiver reads it', () => {
  it('signs @authority and Signature-Agent (string form by default), 60 s, a 64-byte nonce, keyid = thumbprint', () => {
    const { privateKey, publicKey } = newKey();
    const signer = createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example' });
    expect(signer.keyid).toBe(independentThumbprint(publicKey));
    const headers = signer.signRequest(new URL('https://Example.COM:443/a/b?c=d'));
    expect(headers['signature-agent']).toBe('"https://agent.example"');
    const params = member(headers['signature-input'], 'sig1');
    expect(params.startsWith('("@authority" "signature-agent");created=')).toBe(true);
    expect(paramOf(params, 'tag')).toBe('"web-bot-auth"');
    expect(paramOf(params, 'keyid')).toBe(`"${signer.keyid}"`);
    expect(Number(paramOf(params, 'expires')) - Number(paramOf(params, 'created'))).toBe(60);
    expect(Buffer.from(JSON.parse(paramOf(params, 'nonce')!), 'base64')).toHaveLength(64);
    const base = receiverBase('example.com', headers, 'sig1');
    expect(verifies(base, sigBytes(headers.signature, 'sig1'), publicKey)).toBe(true);
    // The authority is part of what is signed: the same headers do not verify for another host.
    expect(verifies(receiverBase('example.org', headers, 'sig1'), sigBytes(headers.signature, 'sig1'), publicKey)).toBe(false);
  });

  it('keeps a non-default port in @authority and signs every request afresh', () => {
    const { privateKey, publicKey } = newKey();
    const signer = createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example/' });
    const a = signer.signRequest(new URL('https://example.com:8443/x'));
    const b = signer.signRequest(new URL('https://example.com:8443/x'));
    expect(verifies(receiverBase('example.com:8443', a, 'sig1'), sigBytes(a.signature, 'sig1'), publicKey)).toBe(true);
    expect(a.signature).not.toBe(b.signature);
  });

  it('sends the IETF dictionary form when asked: the member names the well-known directory URL', () => {
    const { privateKey, publicKey } = newKey();
    const signer = createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example', signatureAgentForm: 'dictionary' });
    const headers = signer.signRequest(new URL('https://example.com/'));
    expect(headers['signature-agent']).toBe('sig1="https://agent.example/.well-known/http-message-signatures-directory"');
    expect(member(headers['signature-input'], 'sig1').startsWith('("@authority" "signature-agent";key="sig1")')).toBe(true);
    expect(verifies(receiverBase('example.com', headers, 'sig1'), sigBytes(headers.signature, 'sig1'), publicKey)).toBe(true);
  });

  it('reads the key as a KeyObject, a PKCS#8 PEM, a JWK object or a JWK string, and nothing but Ed25519', () => {
    const { privateKey } = newKey();
    const keyids = [
      privateKey,
      privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      privateKey.export({ format: 'jwk' }),
      JSON.stringify(privateKey.export({ format: 'jwk' })),
    ].map((k) => createWebBotAuthSigner({ privateKey: k, signatureAgent: 'https://agent.example' }).keyid);
    expect(new Set(keyids).size).toBe(1);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(() => createWebBotAuthSigner({ privateKey: rsa, signatureAgent: 'https://agent.example' })).toThrow(/Ed25519/);
    // A key that does not parse is refused without quoting it.
    let message = '';
    try {
      createWebBotAuthSigner({ privateKey: '{"kty":"OKP","d":"SECRET-MARKER-T341"', signatureAgent: 'https://agent.example' });
    } catch (e) {
      message = String(e);
    }
    expect(message).toMatch(/could not be read/);
    expect(message).not.toContain('SECRET-MARKER-T341');
  });

  it('refuses an agent that is not an https origin, a bad label and an out-of-range lifetime', () => {
    const { privateKey } = newKey();
    for (const signatureAgent of ['http://agent.example', 'https://agent.example/keys', 'https://u:p@agent.example', 'agent.example']) {
      expect(() => createWebBotAuthSigner({ privateKey, signatureAgent })).toThrow(/web-bot-auth/);
    }
    expect(() => createWebBotAuthSigner({ privateKey, signatureAgent: 'https://a.example', label: 'Sig' })).toThrow(/label/);
    for (const expiresInSeconds of [0, 86_401, 1.5]) {
      expect(() => createWebBotAuthSigner({ privateKey, signatureAgent: 'https://a.example', expiresInSeconds })).toThrow(/expiresInSeconds/);
    }
  });
});

describe('Web Bot Auth: the key directory response', () => {
  it('serves the JWK Set with its media type, Content-Digest and two signatures that verify', () => {
    const { privateKey, publicKey } = newKey();
    const signer = createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example' });
    const res = signer.directoryResponse('agent.example')!;
    expect(res.headers['content-type']).toBe(WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE);
    expect(JSON.parse(res.body)).toEqual({ keys: [{ ...signer.publicJwk }] });
    expect(res.headers['content-digest']).toBe(
      `sha-256=:${createHash('sha256').update(res.body).digest('base64')}:`,
    );
    const input = res.headers['signature-input'];
    const cf = member(input, 'sig1');
    expect(cf.startsWith('("@authority";req);alg="ed25519";keyid=')).toBe(true);
    expect(paramOf(cf, 'tag')).toBe('"http-message-signatures-directory"');
    expect(verifies(`"@authority";req: agent.example\n"@signature-params": ${cf}`, sigBytes(res.headers.signature, 'sig1'), publicKey)).toBe(true);
    const binding = member(input, 'binding');
    expect(binding.startsWith('("@authority";req "content-digest");created=')).toBe(true);
    const bindingBase =
      `"@authority";req: agent.example\n"content-digest": ${res.headers['content-digest']}\n"@signature-params": ${binding}`;
    expect(verifies(bindingBase, sigBytes(res.headers.signature, 'binding'), publicKey)).toBe(true);
  });

  it('signs only for its own authority, so the key set cannot be re-served under another host', () => {
    const { privateKey } = newKey();
    const signer = createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example' });
    expect(signer.directoryResponse('AGENT.example:443')).toBeDefined();
    expect(signer.directoryResponse('evil.example')).toBeUndefined();
    expect(signer.directoryResponse('agent.example:8443')).toBeUndefined();
    expect(signer.directoryResponse('agent.example.evil.example')).toBeUndefined();
  });
});

describe('Web Bot Auth in fetchProtected', () => {
  let seen: { url: string; headers: Record<string, string> }[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _robotsTxtCheck.enabled = true;
    _resetRobotsCache();
    _resetHostThrottle();
    dns.table = { 'site.test': '93.184.216.34' };
    seen = [];
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      return new Response('<html><body><p>page text</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    });
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    setRequestSigner(undefined);
  });

  it('sends nothing extra by default', async () => {
    await fetchProtected('https://site.test/page');
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(Object.keys(s.headers).filter((h) => h.startsWith('signature'))).toEqual([]);
  });

  it('signs the robots.txt read and the page request over https once a signer is set', async () => {
    const { privateKey, publicKey } = newKey();
    setRequestSigner(createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example' }));
    await fetchProtected('https://site.test/page');
    expect(seen.map((s) => s.url)).toEqual(['https://site.test/robots.txt', 'https://site.test/page']);
    for (const s of seen) {
      expect(s.headers['user-agent']).toMatch(/^page2ai-core\//);
      expect(verifies(receiverBase('site.test', s.headers, 'sig1'), sigBytes(s.headers.signature, 'sig1'), publicKey)).toBe(true);
    }
  });

  it('never signs a plain-http request or a certificate issuer download', async () => {
    const { privateKey } = newKey();
    setRequestSigner(createWebBotAuthSigner({ privateKey, signatureAgent: 'https://agent.example' }));
    await fetchProtected('http://site.test/page');
    for (const s of seen) expect(s.headers.signature).toBeUndefined();
    expect(requestSignatureHeaders(new URL('https://site.test/ca.crt'), 'issuer')).toEqual({});
    expect(Object.keys(requestSignatureHeaders(new URL('https://site.test/x'), 'page')).sort()).toEqual(
      ['signature', 'signature-agent', 'signature-input'],
    );
  });
});
