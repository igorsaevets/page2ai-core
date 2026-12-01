// TLS certificate failures and chain completion (P2A-085, src/node/tls-chain.ts). Part 1 runs the logic on public
// fixture certificates (tests/node/fixtures/tls-chain-certs.ts). Part 2 makes a throwaway PKI with openssl and real
// TLS servers on 127.0.0.1: what Node reports for each failure, what a leaf-only server presents, and that a fetched
// intermediate verifies only together with its root (trust still ends at a root). The fetchProtected path itself is
// in tls-chain-fetch.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  aiaIssuerUrls,
  certificatesFromPkcs7,
  classifyTlsFailure,
  completeChain,
  describeTlsFailure,
  parseCertificates,
  readPeerChain,
} from '../../src/node/tls-chain.js';
import { _createPinnedAgent } from '../../src/node/fetch-protected.js';
import {
  IMPOSTOR_ROOT,
  INTERMEDIATE,
  INTERMEDIATE_DER,
  INTERMEDIATE_NOT_CA,
  INTERMEDIATE_P7C,
  LEAF,
  LEAF_NO_AIA,
  OTHER_INTERMEDIATE,
  ROOT,
} from './fixtures/tls-chain-certs.js';

const x509 = (pem: string) => new X509Certificate(pem);
const fetchFailed = (code: string, message = code) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
const pemOf = (b: Buffer | string) => new X509Certificate(b).toString();

describe('classifyTlsFailure / describeTlsFailure', () => {
  it.each([
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'incomplete-chain'],
    ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'incomplete-chain'],
    ['UNABLE_TO_GET_ISSUER_CERT', 'incomplete-chain'],
    ['CERT_HAS_EXPIRED', 'expired'],
    ['CERT_NOT_YET_VALID', 'not-yet-valid'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed'],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'untrusted-root'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'wrong-host'],
    ['CERT_REVOKED', 'revoked'],
    ['INVALID_CA', 'other'],
  ])('%s under undici\'s «fetch failed» is %s', (code, kind) => {
    expect(classifyTlsFailure(fetchFailed(code))).toMatchObject({ kind, code });
  });

  it('is null for a network error and for a handshake (cipher) failure', () => {
    expect(classifyTlsFailure(fetchFailed('ECONNRESET'))).toBeNull();
    expect(classifyTlsFailure(fetchFailed('ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE'))).toBeNull();
    expect(classifyTlsFailure(new Error('plain'))).toBeNull();
  });

  it('names the failure in plain words with the code, and keeps the names a wrong-host certificate covers', () => {
    const leaf = describeTlsFailure(classifyTlsFailure(fetchFailed('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))!, 'fam.state.gov');
    expect(leaf).toBe(
      'TLS certificate check failed for fam.state.gov: the server sent its certificate without the intermediate ' +
        'certificate that links it to a trusted root (an incomplete chain) (UNABLE_TO_VERIFY_LEAF_SIGNATURE)',
    );
    expect(describeTlsFailure(classifyTlsFailure(fetchFailed('CERT_HAS_EXPIRED'))!, 'expired.test', 'a note'))
      .toBe("TLS certificate check failed for expired.test: the server's certificate has expired (CERT_HAS_EXPIRED); a note");
    const altnames = "Hostname/IP does not match certificate's altnames: Host: x.test. is not in the cert's altnames: DNS:y.test";
    expect(describeTlsFailure(classifyTlsFailure(fetchFailed('ERR_TLS_CERT_ALTNAME_INVALID', altnames))!, 'x.test'))
      .toContain(`was issued for another host name (ERR_TLS_CERT_ALTNAME_INVALID): ${altnames}`);
  });
});

describe('aiaIssuerUrls / parseCertificates', () => {
  it('reads the CA Issuers address, plain or JSON-quoted, http(s) only', () => {
    expect(aiaIssuerUrls(x509(LEAF))).toEqual(['http://aia.test/int.crt']);
    expect(aiaIssuerUrls(x509(LEAF_NO_AIA))).toEqual([]);
    const quoted = { infoAccess: 'OCSP - URI:http://ocsp.test\nCA Issuers - URI:"http://a.test/x,y.crt"\nCA Issuers - URI:ldap://l.test/c\n' };
    expect(aiaIssuerUrls(quoted as unknown as X509Certificate)).toEqual(['http://a.test/x,y.crt']);
  });

  it('reads DER, PEM and a certs-only PKCS#7, and nothing from other bytes', () => {
    const fp = x509(INTERMEDIATE).fingerprint256;
    expect(parseCertificates(INTERMEDIATE_DER).map((c) => c.fingerprint256)).toEqual([fp]);
    expect(parseCertificates(Buffer.from(INTERMEDIATE)).map((c) => c.fingerprint256)).toEqual([fp]);
    expect(parseCertificates(INTERMEDIATE_P7C).map((c) => c.fingerprint256)).toEqual([fp]);
    expect(certificatesFromPkcs7(INTERMEDIATE_P7C.subarray(0, 40))).toEqual([]);
    expect(parseCertificates(Buffer.from('<html>not a certificate</html>'))).toEqual([]);
  });
});

describe('completeChain', () => {
  const peer = [x509(LEAF)];
  const serve = (body: Buffer | string) => async () => (typeof body === 'string' ? Buffer.from(body) : body);

  it('adds the intermediate from the AIA address and proves it reaches a trusted root (DER and PKCS#7)', async () => {
    for (const body of [INTERMEDIATE_DER, INTERMEDIATE_P7C]) {
      const asked: string[] = [];
      const done = await completeChain({ peer, roots: [ROOT], fetchIssuer: async (u) => { asked.push(u); return body; } });
      expect(asked).toEqual(['http://aia.test/int.crt']);
      expect(done).toEqual({ ok: true, ca: [ROOT, pemOf(INTERMEDIATE)], sources: ['http://aia.test/int.crt'] });
    }
  });

  it('never adds a self-signed certificate, even one with the issuer\'s name and key (it would be a trust anchor)', async () => {
    const done = await completeChain({ peer, roots: [ROOT], fetchIssuer: serve(IMPOSTOR_ROOT) });
    expect(done.ok).toBe(false);
    expect(done.ok ? '' : done.reason).toContain('is a root certificate that is not trusted');
  });

  it('follows a second hop to an untrusted root and refuses it', async () => {
    const bodies: Record<string, string | Buffer> = { 'http://aia.test/int.crt': INTERMEDIATE_DER, 'http://aia.test/root.crt': ROOT };
    const done = await completeChain({ peer, roots: [], fetchIssuer: async (u) => Buffer.from(bodies[u]) });
    expect(done).toEqual({
      ok: false,
      reason: 'the issuer fetched from http://aia.test/root.crt is a root certificate that is not trusted («Page2AI Test Root»)',
    });
  });

  it('refuses a non-CA certificate, a certificate with another key, a leaf with no AIA, and a failed download', async () => {
    const reason = async (input: Parameters<typeof completeChain>[0]) => {
      const done = await completeChain(input);
      expect(done.ok).toBe(false);
      return done.ok ? '' : done.reason;
    };
    // The issuer's name and key with CA:FALSE and no keyCertSign: OpenSSL's check_issued already refuses it (the
    // `.ca` test after it is a second line of defence).
    expect(await reason({ peer, roots: [ROOT], fetchIssuer: serve(INTERMEDIATE_NOT_CA) })).toBe(
      'http://aia.test/int.crt holds no certificate that issued «chain.test»',
    );
    expect(await reason({ peer, roots: [ROOT], fetchIssuer: serve(OTHER_INTERMEDIATE) })).toBe(
      'http://aia.test/int.crt holds no certificate that issued «chain.test»',
    );
    expect(await reason({ peer: [x509(LEAF_NO_AIA)], roots: [ROOT], fetchIssuer: serve(INTERMEDIATE) })).toBe(
      'the certificate «chain.test» names no address for its issuer (no AIA CA Issuers entry)',
    );
    const failing = async () => { throw new Error('blocked by SSRF guard: private range'); };
    expect(await reason({ peer, roots: [ROOT], fetchIssuer: failing })).toBe(
      'its issuer could not be fetched from http://aia.test/int.crt: blocked by SSRF guard: private range',
    );
    expect(await reason({ peer: [x509(LEAF), x509(INTERMEDIATE)], roots: [ROOT], fetchIssuer: serve(INTERMEDIATE) })).toBe(
      'the certificates the server sent already lead to a trusted root',
    );
  });
});

// ---- Part 2: real handshakes against a throwaway PKI ----

const findOpenssl = (): string | null => {
  const candidates = [process.env.OPENSSL_BIN, 'openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'];
  for (const c of candidates) {
    if (!c) continue;
    try { execFileSync(c, ['version'], { stdio: 'pipe' }); return c; } catch { /* next */ }
  }
  return null;
};
const OPENSSL = findOpenssl();
// CI must run these: a missing openssl there is a failure, not a skip.
if (!OPENSSL && process.env.CI) throw new Error('openssl not found: the TLS handshake tests cannot run');

const EXT = `[ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:chain.test
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
authorityInfoAccess = caIssuers;URI:http://aia.test/int.crt
`;

describe.skipIf(!OPENSSL)('real handshakes (throwaway PKI on 127.0.0.1)', () => {
  let dir = '';
  const pki: Record<string, string> = {};
  const servers: Server[] = [];
  const ports: Record<string, number> = {};

  const listen = async (name: string, key: string, cert: string) => {
    const server = createServer({ key, cert }, (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    ports[name] = (server.address() as { port: number }).port;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'p2a-tls-chain-'));
    const run = (...args: string[]) => execFileSync(OPENSSL!, args, { cwd: dir, stdio: 'pipe' });
    writeFileSync(join(dir, 'ext.cnf'), EXT);
    for (const k of ['root', 'int', 'leaf', 'self']) run('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', `${k}.key`);
    run('req', '-x509', '-new', '-key', 'root.key', '-out', 'root.pem', '-days', '3650', '-subj', '/CN=Run Root',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
    run('req', '-new', '-key', 'int.key', '-out', 'int.csr', '-subj', '/CN=Run Intermediate');
    run('x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-days', '3650',
      '-extfile', 'ext.cnf', '-extensions', 'ca', '-out', 'int.pem');
    run('req', '-new', '-key', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=chain.test');
    run('x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-days', '3650',
      '-extfile', 'ext.cnf', '-extensions', 'leaf', '-out', 'leaf.pem');
    run('req', '-x509', '-new', '-key', 'self.key', '-out', 'self.pem', '-days', '3650', '-subj', '/CN=chain.test',
      '-addext', 'subjectAltName=DNS:chain.test', '-addext', 'basicConstraints=critical,CA:FALSE');
    for (const f of ['root.pem', 'int.pem', 'leaf.pem', 'self.pem', 'leaf.key', 'self.key']) pki[f] = readFileSync(join(dir, f), 'utf8');
    await listen('leafOnly', pki['leaf.key'], pki['leaf.pem']);
    await listen('selfSigned', pki['self.key'], pki['self.pem']);
  }, 30_000);

  afterAll(() => {
    for (const s of servers) s.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const get = async (server: string, ca?: string[], host = 'chain.test') => {
    const dispatcher = _createPinnedAgent([{ address: '127.0.0.1', family: 4 }], 'mozilla', ca);
    try {
      const res = await fetch(`https://${host}:${ports[server]}/`, { dispatcher } as RequestInit);
      return `HTTP ${res.status} ${await res.text()}`;
    } catch (e) {
      const f = classifyTlsFailure(e);
      return f ? `${f.kind} ${f.code}` : `other ${String(e)}`;
    } finally {
      await dispatcher.close();
    }
  };

  it('a leaf-only server presents one certificate, carrying its AIA address', async () => {
    const chain = await readPeerChain({ address: '127.0.0.1', port: ports.leafOnly, servername: 'chain.test' });
    expect(chain.map((c) => c.subject)).toEqual(['CN=chain.test']);
    expect(aiaIssuerUrls(chain[0])).toEqual(['http://aia.test/int.crt']);
  });

  it('is refused as an incomplete chain, verifies with root + intermediate, and NOT with the intermediate alone', async () => {
    expect(await get('leafOnly', [pki['root.pem']])).toBe('incomplete-chain UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    expect(await get('leafOnly', [pki['root.pem'], pki['int.pem']])).toBe('HTTP 200 ok');
    // The intermediate in the trust list is not an anchor: without its root the chain is still refused.
    expect(await get('leafOnly', [pki['int.pem']])).toMatch(/^incomplete-chain UNABLE_TO_GET_ISSUER_CERT/);
  });

  it('names a self-signed certificate and a certificate for another host', async () => {
    expect(await get('selfSigned')).toBe('self-signed DEPTH_ZERO_SELF_SIGNED_CERT');
    expect(await get('leafOnly', [pki['root.pem'], pki['int.pem']], 'other.test')).toBe('wrong-host ERR_TLS_CERT_ALTNAME_INVALID');
  });
});
