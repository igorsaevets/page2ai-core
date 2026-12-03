// Web Bot Auth: signs outgoing requests with HTTP Message Signatures (RFC 9421) so that a site can tell the
// server that holds a key from anyone who copies its User-Agent (BL-74 (b), Page2AI T341).
//
// Off by default. Nothing is signed until a program calls setRequestSigner() with a signer built from its own
// Ed25519 key, so npm users of core and the local MCP server keep sending unsigned requests; core reads no key from
// the environment.
//
// The wire format follows two sources, read 2026-12-03:
// - draft-ietf-webbotauth-httpsig-protocol-01 (2026-10-29): cover "@authority" and the Signature-Agent member;
//   parameters created, expires (at most 24 h later), keyid = the key's JWK SHA-256 thumbprint (RFC 7638, RFC 8037
//   A.3), tag="web-bot-auth". Signature-Agent is a Dictionary keyed by the signature label, and its member is the
//   URL a verifier fetches the key set from.
// - Cloudflare's Web Bot Auth page: Cloudflare verifies the older form only, a bare String
//   (Signature-Agent: "https://origin", the origin serving /.well-known/http-message-signatures-directory,
//   directory draft -03), and names the dictionary form as a reason a message fails validation.
// The signer sends the form it is given; 'string' by default, the one Cloudflare verifies. The IETF draft lets a
// verifier accept that form as a one-member dictionary.
//
// Only https requests are signed (the draft: clients SHOULD use TLS with message signatures), and certificate
// issuer downloads never are. The key directory a signer describes is served by the program that holds the key
// (directoryResponse); it signs only for its own authority, so its key set cannot be re-served as someone else's.
import { KeyObject, createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import type { webcrypto } from 'node:crypto';

type JsonWebKey = webcrypto.JsonWebKey;

export const WEB_BOT_AUTH_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
const REQUEST_TAG = 'web-bot-auth';
const DIRECTORY_TAG = 'http-message-signatures-directory';
const DEFAULT_EXPIRES_IN_S = 60;
const DIRECTORY_EXPIRES_IN_S = 300;
const DIRECTORY_MAX_AGE_S = 3600;

/** 'string': Signature-Agent: "https://origin" (what Cloudflare verifies). 'dictionary': the IETF draft's form,
 * Signature-Agent: <label>="https://origin/.well-known/http-message-signatures-directory". */
export type SignatureAgentForm = 'string' | 'dictionary';

export interface WebBotAuthSignerOptions {
  /** The Ed25519 private key: a KeyObject, a PKCS#8 PEM, a private JWK object, or that JWK as a JSON string. */
  privateKey: KeyObject | string | JsonWebKey;
  /** The https origin that serves this key at /.well-known/http-message-signatures-directory. */
  signatureAgent: string;
  /** Default 'string'. */
  signatureAgentForm?: SignatureAgentForm;
  /** How long a request signature stays valid, in seconds: 1 to 86400, default 60. */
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
  /** The Signature-Agent, Signature-Input and Signature headers for a request to url. `at` fixes the time and nonce
   * (tests); by default the clock and 64 random bytes. */
  signRequest(url: URL, at?: { created?: number; nonce?: string }): Record<string, string>;
  /** The key directory response for a request whose Host is `requestAuthority`, or undefined when that is not
   * this signer's own authority. */
  directoryResponse(requestAuthority: string, at?: { created?: number; nonce?: string }):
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

/** Normalises a Host header value the same way (a default port is dropped). */
const normalizeAuthority = (raw: string, scheme: 'https:' | 'http:'): string | undefined => {
  try {
    return authorityOf(new URL(`${scheme}//${raw.trim()}`));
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

/** The covered-component list and parameters of a request signature, as Signature-Input carries them. */
export const requestSignatureParams = (b: RequestBaseInput): string => {
  const agentComponent = b.form === 'dictionary' ? `"signature-agent";key=${sfString(b.label)}` : '"signature-agent"';
  return `("@authority" ${agentComponent});created=${b.created};keyid=${sfString(b.keyid)};alg="ed25519"` +
    `;expires=${b.expires};nonce=${sfString(b.nonce)};tag="${REQUEST_TAG}"`;
};

/** The signature base of a request signature (RFC 9421 2.5). */
export const requestSignatureBase = (b: RequestBaseInput): string => {
  const agentLine = b.form === 'dictionary'
    ? `"signature-agent";key=${sfString(b.label)}: ${b.agentMember}`
    : `"signature-agent": ${b.agentHeader}`;
  return `"@authority": ${b.authority}\n${agentLine}\n"@signature-params": ${requestSignatureParams(b)}`;
};

/** The two directory-response signatures: Cloudflare's documented form (label sig1, "@authority";req) and the
 * IETF draft's possession proof (label binding, "@authority";req and content-digest, Appendix B). */
export const directorySignatureParams = (
  kind: 'cloudflare' | 'binding',
  p: { keyid: string; created: number; expires: number; nonce: string },
): string =>
  kind === 'cloudflare'
    ? `("@authority";req);alg="ed25519";keyid=${sfString(p.keyid)};nonce=${sfString(p.nonce)}` +
      `;tag="${DIRECTORY_TAG}";created=${p.created};expires=${p.expires}`
    : `("@authority";req "content-digest");created=${p.created};expires=${p.expires}` +
      `;keyid=${sfString(p.keyid)};tag="${DIRECTORY_TAG}"`;

export const directorySignatureBase = (
  kind: 'cloudflare' | 'binding',
  p: { authority: string; contentDigest: string; keyid: string; created: number; expires: number; nonce: string },
): string =>
  kind === 'cloudflare'
    ? `"@authority";req: ${p.authority}\n"@signature-params": ${directorySignatureParams(kind, p)}`
    : `"@authority";req: ${p.authority}\n"content-digest": ${p.contentDigest}\n` +
      `"@signature-params": ${directorySignatureParams(kind, p)}`;

/** The key directory body: a JWK Set of one key, members in a fixed order. */
export const directoryBody = (jwk: WebBotAuthPublicJwk): string =>
  `{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"${jwk.kid}","x":"${jwk.x}","use":"sig"}]}`;

export const contentDigestOf = (body: string): string =>
  `sha-256=:${createHash('sha256').update(body, 'utf8').digest('base64')}:`;

const randomNonce = (): string => randomBytes(64).toString('base64');
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const createWebBotAuthSigner = (opts: WebBotAuthSignerOptions): WebBotAuthSigner => {
  const key = loadPrivateKey(opts.privateKey);
  const origin = signatureAgentOrigin(opts.signatureAgent);
  const form: SignatureAgentForm = opts.signatureAgentForm ?? 'string';
  if (form !== 'string' && form !== 'dictionary') throw new TypeError('web-bot-auth: signatureAgentForm is string or dictionary');
  const label = opts.label ?? 'sig1';
  if (!SF_KEY.test(label)) throw new TypeError('web-bot-auth: label must be a structured field key');
  const expiresIn = opts.expiresInSeconds ?? DEFAULT_EXPIRES_IN_S;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 86_400) {
    throw new TypeError('web-bot-auth: expiresInSeconds must be an integer from 1 to 86400');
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
    signRequest(url, at) {
      const created = at?.created ?? nowSeconds();
      const input: RequestBaseInput = {
        authority: authorityOf(url),
        form,
        label,
        agentHeader,
        agentMember,
        created,
        expires: created + expiresIn,
        keyid,
        nonce: at?.nonce ?? randomNonce(),
      };
      return {
        'signature-agent': agentHeader,
        'signature-input': `${label}=${requestSignatureParams(input)}`,
        signature: `${label}=:${signB64(requestSignatureBase(input))}:`,
      };
    },
    directoryResponse(requestAuthority, at) {
      if (normalizeAuthority(requestAuthority, 'https:') !== agentAuthority) return undefined;
      const body = directoryBody(publicJwk);
      const contentDigest = contentDigestOf(body);
      const created = at?.created ?? nowSeconds();
      const p = {
        authority: agentAuthority,
        contentDigest,
        keyid,
        created,
        expires: created + DIRECTORY_EXPIRES_IN_S,
        nonce: at?.nonce ?? randomNonce(),
      };
      return {
        body,
        headers: {
          'content-type': WEB_BOT_AUTH_DIRECTORY_MEDIA_TYPE,
          'cache-control': `max-age=${DIRECTORY_MAX_AGE_S}`,
          'content-digest': contentDigest,
          'signature-input':
            `sig1=${directorySignatureParams('cloudflare', p)}, binding=${directorySignatureParams('binding', p)}`,
          signature:
            `sig1=:${signB64(directorySignatureBase('cloudflare', p))}:, ` +
            `binding=:${signB64(directorySignatureBase('binding', p))}:`,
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

/** The headers that sign one request of fetchProtected: none without a signer, for a request that is not https,
 * or for a certificate issuer download. A fresh signature per request. */
export const requestSignatureHeaders = (url: URL, kind: 'page' | 'robots' | 'issuer'): Record<string, string> =>
  current && kind !== 'issuer' && url.protocol === 'https:' ? current.signRequest(url) : {};
