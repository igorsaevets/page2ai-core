// TLS certificate failures for fetchProtected (P2A-085): name each failure in plain words, and complete a chain
// that a server sent without its intermediate certificate, the way browsers do.
//
// Some servers send only their own (leaf) certificate. A browser then fetches the missing intermediate from the
// address the certificate itself names (Authority Information Access, "CA Issuers", RFC 5280 4.2.2.1): Chrome and
// Windows do this, Firefox ships the intermediates instead. Node's TLS does neither and fails with
// UNABLE_TO_VERIFY_LEAF_SIGNATURE, and the caller saw only «fetch failed». Measured 2026-12-01 (Page2AI T333):
// https://fam.state.gov/ sends one certificate; Node 24.21 refuses it, and accepts it once the intermediate from its
// AIA address is added to the default trust list, while that intermediate alone (no root) is still refused.
//
// Why the completion is safe on a server that fetches pages for other people:
// - The server's certificates are read on a connection that sends no data and is closed at once; it is the only
//   place that skips verification, so that it can read what the server presents.
// - Each issuer address is fetched by the caller's guarded fetch (fetch-protected.ts: scheme, ports, DNS, private
//   ranges, pinning, a size cap and a short timeout), at most MAX_FETCHED_ISSUERS certificates deep.
// - A fetched certificate is kept only if it is a CA certificate whose key verifies the signature on the
//   certificate below it. A self-issued one (a root) is never added: a root in the trust list would be a trust
//   anchor, and only roots that are already trusted may end the chain.
// - The retry adds the kept certificates to the default trust list. They are not self-signed, so OpenSSL can use
//   them to build the chain but not as its anchor (allowPartialTrustChain stays off): trust still ends at a root of
//   the default list, and the retry checks dates, host name and key usage as any connection does.
// Bundling Mozilla's list of intermediates (CCADB) instead was weighed: no request at run time, but several MB in
// the package and stale between releases, while new intermediates appear every month.

import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import tls from 'node:tls';

export type TlsFailureKind =
  | 'incomplete-chain'
  | 'expired'
  | 'not-yet-valid'
  | 'self-signed'
  | 'untrusted-root'
  | 'wrong-host'
  | 'revoked'
  | 'other';

export interface TlsFailure {
  kind: TlsFailureKind;
  /** Node's error code, e.g. UNABLE_TO_VERIFY_LEAF_SIGNATURE. */
  code: string;
  /** Node's own message, kept where it says more than the kind (the names a certificate covers). */
  detail?: string;
}

const KIND_BY_CODE: Record<string, TlsFailureKind> = {
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'incomplete-chain',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'incomplete-chain',
  UNABLE_TO_GET_ISSUER_CERT: 'incomplete-chain',
  CERT_HAS_EXPIRED: 'expired',
  CERT_NOT_YET_VALID: 'not-yet-valid',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'untrusted-root',
  ERR_TLS_CERT_ALTNAME_INVALID: 'wrong-host',
  HOSTNAME_MISMATCH: 'wrong-host',
  CERT_REVOKED: 'revoked',
};

// The rest of OpenSSL's certificate verification codes as Node names them (tls.md, "X509 certificate error codes").
const OTHER_CERT_CODES = new Set([
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'CERT_CHAIN_TOO_LONG',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
]);

/** The certificate failure behind a fetch error (undici puts it in `cause`), or null for any other error. */
export const classifyTlsFailure = (err: unknown): TlsFailure | null => {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code !== 'string') continue;
    const kind = KIND_BY_CODE[code] ?? (OTHER_CERT_CODES.has(code) ? 'other' : undefined);
    if (!kind) continue;
    const message = (e as { message?: unknown }).message;
    const detail = kind === 'wrong-host' && typeof message === 'string' ? message.slice(0, 300) : undefined;
    return { kind, code, detail };
  }
  return null;
};

const WORDS: Record<TlsFailureKind, string> = {
  'incomplete-chain':
    "the server's certificate does not lead to a trusted root: an intermediate certificate is missing, or the " +
    'certificate authority is not a public one',
  expired: "the server's certificate has expired",
  'not-yet-valid': "the server's certificate is not valid yet",
  'self-signed': "the server's certificate is self-signed: no certificate authority vouches for it",
  'untrusted-root': "the server's certificate chain ends at a root certificate that is not trusted",
  'wrong-host': "the server's certificate was issued for another host name",
  revoked: "the server's certificate has been revoked",
  other: "the server's certificate failed verification",
};

const wordsFor = (f: TlsFailure): string =>
  f.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
    ? 'the server sent its certificate without the intermediate certificate that links it to a trusted root ' +
      '(an incomplete chain)'
    : WORDS[f.kind];

/** One plain sentence for a certificate failure: what is wrong, Node's code, and what the completion tried. */
export const describeTlsFailure = (f: TlsFailure, host: string, note?: string): string =>
  `TLS certificate check failed for ${host}: ${wordsFor(f)} (${f.code})` +
  (f.detail ? `: ${f.detail}` : '') +
  (note ? `; ${note}` : '');

/** Node's trust list for TLS clients: the bundled roots, plus system and NODE_EXTRA_CA_CERTS ones where enabled. */
export const defaultCaCertificates = (): string[] => {
  const get = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
  return typeof get === 'function' ? get('default') : [...tls.rootCertificates];
};

/** The "CA Issuers" addresses (http or https) of a certificate's AIA field, at most two. */
export const aiaIssuerUrls = (cert: X509Certificate): string[] => {
  const out: string[] = [];
  for (const raw of (cert.infoAccess ?? '').split('\n')) {
    const m = /^CA Issuers - URI:(.+)$/.exec(raw.trim());
    if (!m) continue;
    let value = m[1].trim();
    // Node writes a value that holds special characters as a JSON string (since 17.3.1, CVE-2021-44532).
    if (value.startsWith('"')) {
      try { value = JSON.parse(value) as string; } catch { continue; }
    }
    if (/^https?:\/\//i.test(value) && !out.includes(value)) out.push(value);
    if (out.length === 2) break;
  }
  return out;
};

// A DER TLV header at `p`: definite lengths only (a certs-only PKCS#7 in BER with indefinite lengths is refused).
const readTlv = (b: Buffer, p: number): { tag: number; body: number; end: number } => {
  if (p + 2 > b.length) throw new RangeError('truncated');
  const tag = b[p];
  let len = b[p + 1];
  let body = p + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || body + n > b.length) throw new RangeError('unsupported length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[body + i];
    body += n;
  }
  if (body + len > b.length) throw new RangeError('truncated');
  return { tag, body, end: body + len };
};

const SIGNED_DATA_OID = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);

/** The certificates of a DER certs-only PKCS#7 (CMS SignedData, RFC 5652 5.1), the second form RFC 5280 allows. */
export const certificatesFromPkcs7 = (b: Buffer): Buffer[] => {
  try {
    const info = readTlv(b, 0);
    if (info.tag !== 0x30) return [];
    const oid = readTlv(b, info.body);
    if (!b.subarray(info.body, oid.end).equals(SIGNED_DATA_OID)) return [];
    const wrapper = readTlv(b, oid.end);
    if (wrapper.tag !== 0xa0) return [];
    const signed = readTlv(b, wrapper.body);
    if (signed.tag !== 0x30) return [];
    let p = signed.body;
    for (const tag of [0x02, 0x31, 0x30]) { // version, digestAlgorithms, encapContentInfo
      const t = readTlv(b, p);
      if (t.tag !== tag) return [];
      p = t.end;
    }
    const set = readTlv(b, p);
    if (set.tag !== 0xa0) return []; // [0] IMPLICIT CertificateSet
    const out: Buffer[] = [];
    for (let q = set.body; q < set.end && out.length < 8;) {
      const c = readTlv(b, q);
      if (c.tag === 0x30) out.push(b.subarray(q, c.end));
      q = c.end;
    }
    return out;
  } catch {
    return [];
  }
};

const tryX509 = (input: string | Buffer): X509Certificate[] => {
  try { return [new X509Certificate(input)]; } catch { return []; }
};

/** The certificates in an issuer download: PEM (one or more), DER, or a certs-only PKCS#7. */
export const parseCertificates = (body: Buffer): X509Certificate[] => {
  const pems = body.toString('latin1').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (pems) return pems.slice(0, 8).flatMap((p) => tryX509(p));
  const der = tryX509(body);
  return der.length > 0 ? der : certificatesFromPkcs7(body).flatMap((c) => tryX509(c));
};

const isSelfIssued = (c: X509Certificate): boolean => c.subject === c.issuer || c.checkIssued(c);

const signedBy = (child: X509Certificate, parent: X509Certificate): boolean => {
  try { return child.checkIssued(parent) && child.verify(parent.publicKey); } catch { return false; }
};

const commonName = (c: X509Certificate): string => /(?:^|\n)CN=([^\n]+)/.exec(c.subject)?.[1] ?? c.subject.replace(/\n/g, ', ');

interface RootIndex { bySubject: Map<string, X509Certificate[]>; fingerprints: Set<string> }

const indexRoots = (pems: readonly string[]): RootIndex => {
  const bySubject = new Map<string, X509Certificate[]>();
  const fingerprints = new Set<string>();
  for (const pem of pems) {
    for (const c of tryX509(pem)) {
      bySubject.set(c.subject, [...(bySubject.get(c.subject) ?? []), c]);
      fingerprints.add(c.fingerprint256);
    }
  }
  return { bySubject, fingerprints };
};

// Parsed on each completion (rare, ~150 certificates): the trust list can change while a server runs
// (tls.setDefaultCACertificates).
const rootIndexFor = (pems: readonly string[] | undefined): { pems: readonly string[]; index: RootIndex } => {
  const list = pems ?? defaultCaCertificates();
  return { pems: list, index: indexRoots(list) };
};

const issuedByRoot = (c: X509Certificate, roots: RootIndex): boolean =>
  (roots.bySubject.get(c.issuer) ?? []).some((r) => signedBy(c, r));

export const MAX_FETCHED_ISSUERS = 2;

export type ChainCompletion =
  | { ok: true; /** Trust list for the retry: the roots plus the fetched certificates. */ ca: string[]; sources: string[] }
  | { ok: false; reason: string };

/**
 * Completes the chain a server sent (leaf first) with issuers fetched from AIA addresses. `fetchIssuer` must be a
 * guarded fetch; `roots` defaults to Node's trust list. Never returns a self-issued certificate in `ca` beyond the
 * roots it was given.
 */
export const completeChain = async (input: {
  peer: readonly X509Certificate[];
  fetchIssuer: (url: string) => Promise<Buffer>;
  roots?: readonly string[];
}): Promise<ChainCompletion> => {
  if (input.peer.length === 0) return { ok: false, reason: 'the server presented no certificate' };
  const { pems: rootPems, index } = rootIndexFor(input.roots);
  // The top of what the server sent: follow the sent certificates while each one issued the one below it.
  let top = input.peer[0];
  for (const next of input.peer.slice(1)) {
    if (!signedBy(top, next)) break;
    top = next;
  }
  if (issuedByRoot(top, index) || index.fingerprints.has(top.fingerprint256)) {
    return { ok: false, reason: 'the certificates the server sent already lead to a trusted root' };
  }
  const added: string[] = [];
  const sources: string[] = [];
  for (let depth = 0; depth < MAX_FETCHED_ISSUERS; depth++) {
    const urls = aiaIssuerUrls(top);
    if (urls.length === 0) {
      return { ok: false, reason: `the certificate «${commonName(top)}» names no address for its issuer (no AIA CA Issuers entry)` };
    }
    let issuer: X509Certificate | undefined;
    let why = '';
    for (const url of urls) {
      let body: Buffer;
      try {
        body = await input.fetchIssuer(url);
      } catch (e) {
        why = `its issuer could not be fetched from ${url}: ${e instanceof Error ? e.message : String(e)}`;
        continue;
      }
      issuer = parseCertificates(body).find((c) => signedBy(top, c));
      if (issuer) { sources.push(url); break; }
      why = `${url} holds no certificate that issued «${commonName(top)}»`;
    }
    if (!issuer) return { ok: false, reason: why };
    if (isSelfIssued(issuer)) {
      // A root: usable only if it is one we already trust (some AIA addresses serve the root itself).
      if (index.fingerprints.has(issuer.fingerprint256)) return { ok: true, ca: [...rootPems, ...added], sources };
      return { ok: false, reason: `the issuer fetched from ${sources[sources.length - 1]} is a root certificate that is not trusted («${commonName(issuer)}»)` };
    }
    if (!issuer.ca) {
      return { ok: false, reason: `the certificate fetched from ${sources[sources.length - 1]} is not a CA certificate` };
    }
    added.push(issuer.toString());
    if (issuedByRoot(issuer, index)) return { ok: true, ca: [...rootPems, ...added], sources };
    top = issuer;
  }
  // Not proven within the depth limit by name and signature: let the retry's own verification decide.
  return { ok: true, ca: [...rootPems, ...added], sources };
};

/**
 * The certificates a server presents (leaf first), read on a TLS connection that sends no data and is closed at
 * once. `address` is an address the caller has already checked; `servername` is the host name for SNI.
 */
export const readPeerChain = (o: {
  address: string;
  port: number;
  servername?: string;
  ciphers?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<X509Certificate[]> =>
  new Promise((resolve, reject) => {
    if (o.signal?.aborted) { reject(new Error('aborted')); return; }
    const socket = tls.connect({
      host: o.address,
      port: o.port,
      servername: o.servername && isIP(o.servername) === 0 ? o.servername : undefined,
      ciphers: o.ciphers,
      ALPNProtocols: ['http/1.1'],
      // Read-only: verification is what failed, and this connection exists to see why. Nothing is sent on it.
      rejectUnauthorized: false,
    });
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      fn();
    };
    const onAbort = (): void => finish(() => reject(new Error('aborted')));
    const timer = setTimeout(() => finish(() => reject(new Error('timed out'))), o.timeoutMs ?? 5000);
    o.signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', () => {
      const chain: X509Certificate[] = [];
      try {
        const seen = new Set<string>();
        for (let c = socket.getPeerCertificate(true); c?.raw && chain.length < 10; c = c.issuerCertificate) {
          if (seen.has(c.fingerprint256)) break;
          seen.add(c.fingerprint256);
          chain.push(new X509Certificate(c.raw));
        }
      } catch (e) {
        finish(() => reject(e));
        return;
      }
      finish(() => resolve(chain));
    });
    socket.once('error', (e) => finish(() => reject(e)));
  });

// Issuer downloads, per address: a certificate changes rarely and the same intermediates serve many sites.
const issuerCache = new Map<string, { at: number; body?: Buffer; error?: string }>();
const ISSUER_TTL_MS = 24 * 60 * 60 * 1000;
const ISSUER_ERROR_TTL_MS = 5 * 60 * 1000;
const ISSUER_CACHE_CAP = 256;

export const cachedIssuerFetch =
  (fetcher: (url: string) => Promise<Buffer>) =>
  async (url: string): Promise<Buffer> => {
    const hit = issuerCache.get(url);
    const now = Date.now();
    if (hit && now - hit.at < (hit.body ? ISSUER_TTL_MS : ISSUER_ERROR_TTL_MS)) {
      if (hit.body) return hit.body;
      throw new Error(hit.error);
    }
    try {
      const body = await fetcher(url);
      issuerCache.set(url, { at: now, body });
      return body;
    } catch (e) {
      // An abort of the caller's fetch says nothing about the address: not cached.
      const aborted = e instanceof Error && e.name === 'AbortError';
      if (!aborted) issuerCache.set(url, { at: now, error: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      if (issuerCache.size > ISSUER_CACHE_CAP) {
        const oldest = issuerCache.keys().next().value;
        if (oldest !== undefined) issuerCache.delete(oldest);
      }
    }
  };

/** Test-only: forget cached issuer downloads. */
export const _resetIssuerCache = (): void => { issuerCache.clear(); };
