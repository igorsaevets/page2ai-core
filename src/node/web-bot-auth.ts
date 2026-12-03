// Web Bot Auth: signs outgoing requests with HTTP Message Signatures (RFC 9421) so that a site can tell the
// server that holds a key from anyone who copies its User-Agent (BL-74 (b), Page2AI T341, T342).
//
// Off by default. Nothing is signed until a program calls setRequestSigner() with a signer built from its own
// Ed25519 key, so npm users of core and the local MCP server keep sending unsigned requests; core reads no key from
// the environment.
//
// The wire format follows these sources, read 2026-12-03:
// - draft-ietf-webbotauth-httpsig-protocol-01 (2026-10-29): cover "@authority" and the Signature-Agent member;
//   agents SHOULD also cover "@method" and "@path", since "A signature covering @authority alone verifies against any
//   method, path, or body sent to that authority until it expires"; parameters created, expires (at most 24 h
//   later), keyid = the key's JWK SHA-256 thumbprint (RFC 7638, RFC 8037 A.3), tag="web-bot-auth". Signature-Agent
//   is a Dictionary keyed by the signature label, and its member is the URL a verifier fetches the key set from.
// - Cloudflare's Web Bot Auth page: Cloudflare documents the older form, a bare String (Signature-Agent:
//   "https://origin", the origin serving /.well-known/http-message-signatures-directory, directory draft -03), and
//   lists the dictionary form as a reason a message fails validation. Its production test endpoint
//   (crawltest.com/cdn-cgi/web-bot-auth, measured T342) parsed both forms and the "@method" "@path" cover with an
//   unknown key; whether a registered key verifies the dictionary form was not measurable without one.
// The signer sends the form it is given, 'string' by default; the IETF draft lets a verifier accept that form as a
// one-member dictionary.
//
// Only https page and robots.txt requests are signed (the draft: clients SHOULD use TLS with message signatures);
// certificate issuer downloads never are. The key directory a signer describes is served by the program that holds
// the key (directoryResponse) with one possession proof for its one key, over "@authority";req and content-digest:
// the draft's Appendix B ("Each key SHOULD be used to provide one signature"), and what Cloudflare's directory
// validator and its research verifier require. It is signed only for the signer's own authority, so its key set
// cannot be re-served as someone else's.
import { KeyObject, createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import type { webcrypto } from 'node:crypto';

type JsonWebKey = webcrypto.JsonWebKey;

export const WEB_BOT_AUTH_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
const REQUEST_TAG = 'web-bot-auth';
const DIRECTORY_TAG = 'http-message-signatures-directory';
const DIRECTORY_LABEL = 'binding';
const DEFAULT_EXPIRES_IN_S = 60;
const MAX_EXPIRES_IN_S = 3600;
// A verifier rejects a signature created in the future (the draft's Appendix B for the directory; http-message-sig
// for any signature), so a clock a few seconds ahead of the verifier's would void every signature: `created` is set
// this far back, and `expires` still counts from now.
const CREATED_BACKDATE_S = 5;
// The directory proof outlives the directory's cache lifetime: the draft (Appendix C.8) says a short `expires` on
// it "buys nothing and costs availability".
const DIRECTORY_EXPIRES_IN_S = 86_400;
const DIRECTORY_MAX_AGE_S = 3600;

/** 'string': Signature-Agent: "https://origin" (the form Cloudflare documents). 'dictionary': the IETF draft's form,
 * Signature-Agent: <label>="https://origin/.well-known/http-message-signatures-directory". */
export type SignatureAgentForm = 'string' | 'dictionary';

/** 'request': "@method" "@authority" "@path", one method and one resource (the draft's SHOULD). 'authority':
 * "@authority" alone, the draft's minimum. Signature-Agent is covered in both. */
export type SignatureCover = 'request' | 'authority';

export interface WebBotAuthSignerOptions {
  /** The Ed25519 private key: a KeyObject, a PKCS#8 PEM, a private JWK object, or that JWK as a JSON string. */
  privateKey: KeyObject | string | JsonWebKey;
  /** The https origin that serves this key at /.well-known/http-message-signatures-directory. */
  signatureAgent: string;
  /** Default 'string'. */
  signatureAgentForm?: SignatureAgentForm;
  /** Default 'request'. */
  cover?: SignatureCover;
  /** How long a request signature stays valid after it is made, in seconds: 1 to 3600, default 60 (Cloudflare: "A
   * minute is often sufficient"). `created` is set 5 s back for clock skew. */
  expiresInSeconds?: number;
  /** The signature label, a Structured Field key; default 'sig1'. */
  label?: string;
}

export interface WebBotAuthPublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  kid: string;
  x: string;
  use: 'sig';
}

export interface WebBotAuthSigner {
  /** The key's JWK SHA-256 thumbprint, sent as keyid. */
  readonly keyid: string;
  /** The https origin named in Signature-Agent. */
  readonly signatureAgent: string;
  readonly publicJwk: WebBotAuthPublicJwk;
  /** The Signature-Agent, Signature-Input and Signature headers for one request to url (method GET unless given).
   * `created` and `nonce` are for tests only; by default the clock (5 s back) and 64 random bytes. */
  signRequest(url: URL, opts?: { method?: string; created?: number; nonce?: string }): Record<string, string>;
  /** The key directory response for a request whose Host is `requestAuthority`, or undefined when that is not a
   * plain host[:port] naming this signer's own authority. `created` is for tests only. */
  directoryResponse(requestAuthority: string, opts?: { created?: number }):
    | { body: string; headers: Record<string, string> }
    | undefined;
}

const b64url = (buf: Buffer): string => buf.toString('base64url');

/** RFC 8941 sf-string: printable ASCII only, with \ and " escaped. */
const sfString = (value: string): string => {
  if (!/^[\x20-\x7e]*$/.test(value)) throw new TypeError('web-bot-auth: a structured string must be printable ASCII');
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
};

const SF_KEY = /^[a-z*][a-z0-9_\-.*]*$/;

/** The JWK SHA-256 thumbprint of an Ed25519 public key given as its base64url x (RFC 7638, RFC 8037 A.3). */
export const ed25519Thumbprint = (x: string): string =>
  b64url(createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest());

/** The @authority of a URL (RFC 9421 2.2.3): the lower-case host, with the port only when it is not the default. */
export const authorityOf = (url: URL): string => url.host.toLowerCase();

// A Host header value: a registered name or IPv4 address, or a bracketed IPv6 literal, and an optional port.
// Anything else (userinfo, a path, a space inside) is refused instead of being parsed leniently by URL.
const HOST_VALUE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;

/** Normalises a Host header value the same way (a default port is dropped); undefined for anything else. */
const normalizeAuthority = (raw: string, scheme: 'https:' | 'http:'): string | undefined => {
  const value = raw.trim();
  if (!HOST_VALUE.test(value)) return undefined;
  try {
    return authorityOf(new URL(`${scheme}//${value}`));
  } catch {
    return undefined;
  }
};

const loadPrivateKey = (input: WebBotAuthSignerOptions['privateKey']): KeyObject => {
  let key: KeyObject;
  // A parse error can quote the text it failed on, so no message from the key material is passed on.
  try {
    if (input instanceof KeyObject) key = input;
    else if (typeof input === 'string') {
      const text = input.trim();
      key = text.startsWith('{')
        ? createPrivateKey({ key: JSON.parse(text) as JsonWebKey, format: 'jwk' })
        : createPrivateKey(text);
    } else key = createPrivateKey({ key: input, format: 'jwk' });
  } catch {
    throw new TypeError('web-bot-auth: the private key could not be read (PKCS#8 PEM or a private Ed25519 JWK)');
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('web-bot-auth: the key must be an Ed25519 private key');
  }
  return key;
};

const signatureAgentOrigin = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('web-bot-auth: signatureAgent must be an absolute https URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('web-bot-auth: signatureAgent must be an https origin with no path, query or credentials');
  }
  return url;
};

export interface RequestBaseInput {
  /** "request" adds "@method" and "@path"; `method` and `path` are then required. */
  cover: SignatureCover;
  method?: string;
  /** The request's path as sent (RFC 9421 2.2.6: percent-encoded, no query). */
  path?: string;
  authority: string;
  form: SignatureAgentForm;
  label: string;
  /** The Signature-Agent header value as sent. */
  agentHeader: string;
  /** For the dictionary form: the member's value, serialised (a quoted string). */
  agentMember?: string;
  created: number;
  expires: number;
  keyid: string;
  nonce: string;
}

const agentComponent = (b: RequestBaseInput): string =>
  b.form === 'dictionary' ? `"signature-agent";key=${sfString(b.label)}` : '"signature-agent"';

/** The covered-component list and parameters of a request signature, as Signature-Input carries them. */
export const requestSignatureParams = (b: RequestBaseInput): string => {
  const components = b.cover === 'request'
    ? ['"@method"', '"@authority"', '"@path"', agentComponent(b)]
    : ['"@authority"', agentComponent(b)];
  return `(${components.join(' ')});created=${b.created};keyid=${sfString(b.keyid)};alg="ed25519"` +
    `;expires=${b.expires};nonce=${sfString(b.nonce)};tag="${REQUEST_TAG}"`;
};

/** The signature base of a request signature (RFC 9421 2.5). */
export const requestSignatureBase = (b: RequestBaseInput): string => {
  const agentLine = b.form === 'dictionary'
    ? `${agentComponent(b)}: ${b.agentMember}`
    : `"signature-agent": ${b.agentHeader}`;
  if (b.cover === 'request' && (b.method === undefined || b.path === undefined)) {
    throw new TypeError('web-bot-auth: a request cover needs the method and the path');
  }
  const lines = b.cover === 'request'
    ? [`"@method": ${b.method}`, `"@authority": ${b.authority}`, `"@path": ${b.path}`, agentLine]
    : [`"@authority": ${b.authority}`, agentLine];
  return `${lines.join('\n')}\n"@signature-params": ${requestSignatureParams(b)}`;
};

/** The directory response's one possession proof (the draft's Appendix B): "@authority";req and content-digest. */
export const directorySignatureParams = (p: { keyid: string; created: number; expires: number }): string =>
  `("@authority";req "content-digest");created=${p.created};expires=${p.expires}` +
  `;keyid=${sfString(p.keyid)};tag="${DIRECTORY_TAG}"`;

export const directorySignatureBase = (
  p: { authority: string; contentDigest: string; keyid: string; created: number; expires: number },
): string =>
  `"@authority";req: ${p.authority}\n"content-digest": ${p.contentDigest}\n` +
  `"@signature-params": ${directorySignatureParams(p)}`;

/** The key directory body: a JWK Set of one key, members in a fixed order. */
export const directoryBody = (jwk: WebBotAuthPublicJwk): string =>
  JSON.stringify({ keys: [{ kty: jwk.kty, crv: jwk.crv, kid: jwk.kid, x: jwk.x, use: jwk.use }] });

export const contentDigestOf = (body: string): string =>
  `sha-256=:${createHash('sha256').update(body, 'utf8').digest('base64')}:`;

const randomNonce = (): string => randomBytes(64).toString('base64');
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const createWebBotAuthSigner = (opts: WebBotAuthSignerOptions): WebBotAuthSigner => {
  const key = loadPrivateKey(opts.privateKey);
  const origin = signatureAgentOrigin(opts.signatureAgent);
  const form: SignatureAgentForm = opts.signatureAgentForm ?? 'string';
  if (form !== 'string' && form !== 'dictionary') throw new TypeError('web-bot-auth: signatureAgentForm is string or dictionary');
  const cover: SignatureCover = opts.cover ?? 'request';
  if (cover !== 'request' && cover !== 'authority') throw new TypeError('web-bot-auth: cover is request or authority');
  const label = opts.label ?? 'sig1';
  if (!SF_KEY.test(label)) throw new TypeError('web-bot-auth: label must be a structured field key');
  const expiresIn = opts.expiresInSeconds ?? DEFAULT_EXPIRES_IN_S;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_EXPIRES_IN_S) {
    throw new TypeError(`web-bot-auth: expiresInSeconds must be an integer from 1 to ${MAX_EXPIRES_IN_S}`);
  }
  const x = String((createPublicKey(key).export({ format: 'jwk' }) as JsonWebKey).x);
  const keyid = ed25519Thumbprint(x);
  const publicJwk: WebBotAuthPublicJwk = { kty: 'OKP', crv: 'Ed25519', kid: keyid, x, use: 'sig' };
  const agentOrigin = origin.origin;
  const agentAuthority = authorityOf(origin);
  const agentMember = sfString(`${agentOrigin}${WEB_BOT_AUTH_DIRECTORY_PATH}`);
  const agentHeader = form === 'dictionary' ? `${label}=${agentMember}` : sfString(agentOrigin);
  const signB64 = (base: string): string => sign(null, Buffer.from(base, 'utf8'), key).toString('base64');

  return {
    keyid,
    signatureAgent: agentOrigin,
    publicJwk,
    signRequest(url, o) {
      const method = o?.method ?? 'GET';
      if (!/^[A-Z]+$/.test(method)) throw new TypeError('web-bot-auth: method must be an upper-case HTTP method name');
      const created = o?.created ?? nowSeconds() - CREATED_BACKDATE_S;
      const input: RequestBaseInput = {
        cover,
        method,
        path: url.pathname,
        authority: authorityOf(url),
        form,
        label,
        agentHeader,
        agentMember,
        created,
        expires: created + CREATED_BACKDATE_S + expiresIn,
        keyid,
        nonce: o?.nonce ?? randomNonce(),
      };
      return {
        'signature-agent': agentHeader,
        'signature-input': `${label}=${requestSignatureParams(input)}`,
        signature: `${label}=:${signB64(requestSignatureBase(input))}:`,
      };
    },
    directoryResponse(requestAuthority, o) {
      if (normalizeAuthority(requestAuthority, 'https:') !== agentAuthority) return undefined;
      const body = directoryBody(publicJwk);
      const contentDigest = contentDigestOf(body);
      const created = o?.created ?? nowSeconds() - CREATED_BACKDATE_S;
      const p = { authority: agentAuthority, contentDigest, keyid, created, expires: created + DIRECTORY_EXPIRES_IN_S };
      return {
        body,
        headers: {
          'content-type': WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE,
          'cache-control': `max-age=${DIRECTORY_MAX_AGE_S}`,
          'content-digest': contentDigest,
          'signature-input': `${DIRECTORY_LABEL}=${directorySignatureParams(p)}`,
          signature: `${DIRECTORY_LABEL}=:${signB64(directorySignatureBase(p))}:`,
        },
      };
    },
  };
};

let current: WebBotAuthSigner | undefined;

/** Sets the process-wide request signer; undefined (the default) sends every request unsigned. */
export const setRequestSigner = (next: WebBotAuthSigner | undefined): void => {
  current = next;
};

export const getRequestSigner = (): WebBotAuthSigner | undefined => current;

/** The headers that sign one request of fetchProtected: none without a signer, for a request that is not https, or
 * for anything but a page or robots.txt request (a certificate issuer download never is). A fresh signature per
 * request. */
export const requestSignatureHeaders = (
  url: URL,
  kind: 'page' | 'robots' | 'issuer',
  method = 'GET',
): Record<string, string> =>
  current && (kind === 'page' || kind === 'robots') && url.protocol === 'https:'
    ? current.signRequest(url, { method })
    : {};
