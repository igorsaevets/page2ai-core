// SSRF guard for the Node MCP server: block outbound requests to loopback,
// private ranges, cloud metadata endpoints, and dangerous schemes.
//
// Two layers:
//   assertSafeUrl(url)          - synchronous string-level checks: scheme,
//                                 blocked hostnames (trailing dot stripped),
//                                 IP-literal ranges (IPv6 on the parsed
//                                 128-bit address since 0.4.36).
//   assertSafeUrlResolved(url)  - assertSafeUrl + DNS resolution: EVERY address
//                                 the hostname resolves to must pass the IP
//                                 checks. Closes the v0.1 gap where a public
//                                 name resolving to 127.0.0.1 / 169.254.169.254
//                                 sailed through the string-only check.
//
// DNS pinning (BL-22): fetchProtected now creates an undici Agent with a
// connect.lookup that returns only the addresses we validated, so the runtime
// cannot re-resolve to a different (internal) address between our check and
// the connect.

import { lookup } from 'node:dns/promises';

const BLOCKED_IPV4_PATTERNS: RegExp[] = [
  /^127\./,                             // 127.0.0.0/8 loopback
  /^10\./,                              // 10.0.0.0/8 private
  /^169\.254\./,                        // 169.254.0.0/16 link-local (AWS/GCP metadata)
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,     // 172.16.0.0/12 private
  /^192\.168\./,                        // 192.168.0.0/16 private
  /^0\./,                               // 0.0.0.0/8 current network
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,  // 100.64.0.0/10 CGNAT
  /^(22[4-9]|23\d)\./,                  // 224.0.0.0/4 multicast
  /^(24\d|25[0-5])\./,                  // 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  /^192\.0\.[02]\./,                    // 192.0.0.0/24 IETF Protocol Assignments + 192.0.2.0/24 TEST-NET-1
  /^192\.88\.99\./,                     // 192.88.99.0/24 deprecated 6to4 relay anycast (RFC 7526)
  /^198\.51\.100\./,                    // 198.51.100.0/24 TEST-NET-2
  /^203\.0\.113\./,                     // 203.0.113.0/24 TEST-NET-3
  /^198\.1[89]\./,                      // 198.18.0.0/15 benchmarking
  /^192\.31\.196\./,                    // 192.31.196.0/24 AS112-v4 (RFC 7535)
  /^192\.52\.193\./,                    // 192.52.193.0/24 AMT (RFC 7450)
  /^192\.175\.48\./,                    // 192.175.48.0/24 Direct Delegation AS112 Service (RFC 7534)
];

// IPv6 is decided on the parsed 128-bit address (P2A-127, core 0.4.36). Until 0.4.35 the check compared text
// prefixes, and the IPv4-compatible form ::/96 (RFC 4291 2.5.5.1, deprecated) matched none of them: [::7f00:1]
// (127.0.0.1) and [::a9fe:a9fe] (169.254.169.254) passed. Now an IPv6 address is allowed only inside global unicast
// 2000::/3 and outside every block below: the blocks of the IANA IPv6 Special-Purpose Address Space (last updated
// 2025-10-09) that are not globally reachable or carry an IPv4 address, plus the deprecated site-local range and
// multicast. All of 2001::/23 is refused, its globally reachable anycast and AMT entries included: none of them
// serves web pages. Outside 2000::/3 everything is refused (::/8 with every IPv4-embedding form, the reserved and
// unassigned space, unique local, link-local, multicast), and so is text that does not parse as an address.
// The first matching block names the reason, so a narrow block comes before the wide one that holds it.
const IPV6_BLOCKS: ReadonlyArray<readonly [network: string, bits: number, name: string]> = [
  ['::', 128, 'unspecified ::/128'],
  ['::1', 128, 'loopback ::1/128'],
  ['::ffff:0:0', 96, 'IPv4-mapped ::ffff:0:0/96'],
  ['::ffff:0:0:0', 96, 'IPv4-translated ::ffff:0:0:0/96'],
  ['::', 96, 'IPv4-compatible ::/96'],
  ['64:ff9b::', 32, 'NAT64 64:ff9b::/96 and 64:ff9b:1::/48'],
  ['100::', 64, 'discard-only 100::/64'],
  ['2001::', 32, 'Teredo 2001::/32'],
  ['2001::', 23, 'IETF protocol assignments 2001::/23'],
  ['2001:db8::', 32, 'documentation 2001:db8::/32'],
  ['2002::', 16, '6to4 2002::/16'],
  ['3fff::', 20, 'documentation 3fff::/20'],
  ['5f00::', 16, 'SRv6 SIDs 5f00::/16'],
  ['fc00::', 7, 'unique local fc00::/7'],
  ['fe80::', 10, 'link-local fe80::/10'],
  ['fec0::', 10, 'site-local fec0::/10'],
  ['ff00::', 8, 'multicast ff00::/8'],
];

const parseIpv4Dotted = (text: string): number | null => {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
};

// Any RFC 4291 text form: zero compression, leading zeros, either case, an embedded dotted IPv4 tail (getaddrinfo
// prints ::/96 and ::ffff:0:0/96 answers that way), a %zone suffix. Returns the 128-bit value, or null when the text
// is not one IPv6 address. Exported for the tests; the package root does not export it.
export const parseIpv6 = (text: string): bigint | null => {
  let s = text.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(':');
  if (lastColon < 0) return null;
  if (s.includes('.', lastColon)) {
    const v4 = parseIpv4Dotted(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  const zeros = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (halves.length === 2 ? zeros < 1 : head.length !== 8) return null;
  let value = 0n;
  for (const group of [...head, ...new Array<string>(zeros).fill('0'), ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
};

const IPV6_RANGES = IPV6_BLOCKS.map(([network, bits, name]) => {
  const shift = BigInt(128 - bits);
  return { shift, top: (parseIpv6(network) as bigint) >> shift, name };
});

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  '0.0.0.0',
  'metadata.google.internal',
  'metadata',
]);

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

export class SsrfBlockedError extends Error {
  constructor(reason: string, public readonly url: string) {
    super(`SSRF guard blocked ${url}: ${reason}`);
    this.name = 'SsrfBlockedError';
  }
}

const isIpv4Literal = (host: string): boolean =>
  /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

// A fully-qualified name may carry a trailing dot ("metadata.google.internal.")
// and still resolve to the same host; strip it so the blocklist cannot be
// stepped around with one character.
const normalizeHost = (hostname: string): string => {
  let h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.length > 1 && h.endsWith('.')) h = h.slice(0, -1);
  return h;
};

// Pure address check, shared by the literal path and the DNS path.
// Returns a human-readable reason when the address is blocked, else null.
export const findIpBlockReason = (addr: string): string | null => {
  const a = addr.toLowerCase();
  if (a.includes(':')) {
    const value = parseIpv6(a);
    if (value === null) return 'IPv6 address that does not parse';
    for (const { shift, top, name } of IPV6_RANGES) {
      if (value >> shift === top) return `IPv6 in blocked range (${name})`;
    }
    if (value >> 125n !== 1n) return 'IPv6 outside global unicast 2000::/3';
    return null;
  }
  if (isIpv4Literal(a)) {
    for (const p of BLOCKED_IPV4_PATTERNS) {
      if (p.test(a)) return 'IPv4 in private range';
    }
  }
  return null;
};

export const assertSafeUrl = (rawUrl: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('malformed URL', rawUrl);
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new SsrfBlockedError(`scheme "${parsed.protocol}" not in {http:, https:}`, rawUrl);
  }
  const host = normalizeHost(parsed.hostname);
  if (BLOCKED_HOSTNAMES.has(host)) {
    throw new SsrfBlockedError(`hostname "${host}" blocked`, rawUrl);
  }
  const reason = findIpBlockReason(host);
  if (reason) {
    throw new SsrfBlockedError(`${reason}: "${host}"`, rawUrl);
  }
  return parsed;
};

// Resolve a hostname via DNS, check every returned address, return them.
// Exported so fetchProtected can pin the connection to these addresses.
export const resolveAndValidate = async (
  hostname: string,
  rawUrl: string,
): Promise<{ address: string; family: number }[]> => {
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SsrfBlockedError(`DNS resolution failed for "${hostname}"`, rawUrl);
  }
  if (!addrs || addrs.length === 0) {
    throw new SsrfBlockedError(`DNS returned no addresses for "${hostname}"`, rawUrl);
  }
  for (const { address } of addrs) {
    const reason = findIpBlockReason(address);
    if (reason) {
      throw new SsrfBlockedError(
        `hostname "${hostname}" resolves to blocked address ${address} (${reason})`,
        rawUrl,
      );
    }
  }
  return addrs;
};

// String checks plus DNS: resolve the hostname and run every returned address
// through the same IP rules. Fail closed on resolution errors.
export const assertSafeUrlResolved = async (rawUrl: string): Promise<URL> => {
  const parsed = assertSafeUrl(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isIpv4Literal(host) || host.includes(':')) {
    return parsed;
  }
  await resolveAndValidate(host, rawUrl);
  return parsed;
};
