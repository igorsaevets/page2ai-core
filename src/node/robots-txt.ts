// robots.txt for Page2AI's own fetches (RFC 9309, https://www.rfc-editor.org/rfc/rfc9309.html, read 2026-12-01).
//
// fetchProtected reads the robots.txt of every origin a page request goes to (the first URL and each redirect
// hop) and does not request a path its group disallows. This module parses a file, picks the group, matches a
// path and caches the outcome per origin; fetch-protected.ts does the requests.
//
// - Product token: `Page2AI` (and `page2ai-core`, the name in the User-Agent since 0.1). RFC 9309 2.2.1 allows
//   only letters, `_` and `-` in a product token, and "Page2AI" has a digit, so this parser reads a user-agent
//   value's leading letters, digits, `_` and `-` (a parser that stops at the first digit would read "Page").
// - Groups naming a token are merged; without one, the `*` groups are; without those, nothing applies (2.2.1).
// - The longest matching rule wins, by octets of the rule; an equal Allow wins (2.2.2). `*` matches any
//   sequence, `$` at the end anchors the end (2.2.3). Matching is a greedy scan over the literal parts of a
//   rule (indexOf), never a regular expression: a site's file cannot make one match backtrack.
// - Paths are compared percent-encoded: characters outside printable ASCII are UTF-8 percent-encoded, an encoded
//   unreserved character is decoded, hex digits are upper-cased (2.2.2 and its Figure 4).
// - Other records do not end a group (2.2.4); Crawl-delay is read per group (not part of RFC 9309; Cloudflare's
//   Verified bots policy lists ignoring it as a breach, https://developers.cloudflare.com/bots/concepts/bot/verified-bots/).

/** The names a robots.txt group can use for Page2AI, lower case. */
export const ROBOTS_PRODUCT_TOKENS: readonly string[] = ['page2ai', 'page2ai-core'];

/** RFC 9309 2.5: the parsing limit MUST be at least 500 KiB; bytes past it are not read. */
export const ROBOTS_PARSE_LIMIT = 500 * 1024;

export interface RobotsRule {
  allow: boolean;
  /** The path as the file writes it. */
  path: string;
  /** 1-based line number in the file. */
  line: number;
}

interface CompiledRule extends RobotsRule {
  /** Literal parts of the normalized path between `*`s. */
  parts: string[];
  /** A trailing `$`: the path must end where the rule does. */
  anchored: boolean;
  /** Octets of the normalized rule, `*` and `$` included (the measure of 2.2.2's "most specific"). */
  length: number;
}

export interface RobotsGroup {
  /** The user-agent values as written. */
  agents: string[];
  line: number;
  rules: RobotsRule[];
  crawlDelaySeconds?: number;
}

export interface ParsedRobots {
  groups: RobotsGroup[];
}

export interface RobotsDecision {
  allowed: boolean;
  /** The user-agent value of the group that applied, as written (`*` for the default group), or none. */
  agent?: string;
  /** The rule that decided, when one matched. */
  rule?: RobotsRule;
  /** The largest Crawl-delay of the applied groups. */
  crawlDelaySeconds?: number;
}

const KEYS = new Map<string, 'user-agent' | 'allow' | 'disallow' | 'crawl-delay'>([
  ['user-agent', 'user-agent'],
  // Misspellings Google's parser accepts (RFC 9309 2.2.4 lets a crawler be lenient).
  ['useragent', 'user-agent'],
  ['user agent', 'user-agent'],
  ['allow', 'allow'],
  ['disallow', 'disallow'],
  ['dissallow', 'disallow'],
  ['dissalow', 'disallow'],
  ['disalow', 'disallow'],
  ['diasllow', 'disallow'],
  ['disallaw', 'disallow'],
  ['crawl-delay', 'crawl-delay'],
]);

const HEX = '0123456789ABCDEF';
const isHex = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isUnreserved = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95 || c === 126;

/** One form for a path from a URL or a rule (RFC 9309 2.2.2). */
export const normalizeRobotsPath = (s: string): string => {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 37 && i + 2 < s.length && isHex(s.charCodeAt(i + 1)) && isHex(s.charCodeAt(i + 2))) {
      const byte = parseInt(s.slice(i + 1, i + 3), 16);
      out += isUnreserved(byte) ? String.fromCharCode(byte) : '%' + s.slice(i + 1, i + 3).toUpperCase();
      i += 2;
    } else if (c > 32 && c < 127) {
      out += s[i];
    } else {
      const cp = s.codePointAt(i) ?? c;
      if (cp > 0xffff) i++;
      for (const b of Buffer.from(String.fromCodePoint(cp), 'utf-8')) out += '%' + HEX[b >> 4] + HEX[b & 15];
    }
  }
  return out;
};

const compileRule = (allow: boolean, written: string, line: number): CompiledRule => {
  // A path that starts with neither `/` nor `*` is read from the root.
  const path = written.startsWith('/') || written.startsWith('*') ? written : '/' + written;
  const normalized = normalizeRobotsPath(path);
  const anchored = normalized.endsWith('$');
  const body = anchored ? normalized.slice(0, -1) : normalized;
  return { allow, path: written, line, parts: body.split('*'), anchored, length: normalized.length };
};

/** Whether `path` (normalized) starts with a match of the rule. */
const ruleMatches = (rule: CompiledRule, path: string): boolean => {
  const { parts, anchored } = rule;
  const first = parts[0]!;
  if (parts.length === 1) return anchored ? path === first : path.startsWith(first);
  if (!path.startsWith(first)) return false;
  let pos = first.length;
  const last = parts.length - 1;
  // The leftmost place for each middle part leaves the most room for the parts after it.
  for (let k = 1; k < last; k++) {
    const part = parts[k]!;
    if (!part) continue;
    const at = path.indexOf(part, pos);
    if (at < 0) return false;
    pos = at + part.length;
  }
  const tail = parts[last]!;
  if (anchored) return path.length - tail.length >= pos && path.endsWith(tail);
  return !tail || path.indexOf(tail, pos) >= 0;
};

/** The token a user-agent value names: `*`, or its leading letters, digits, `_` and `-`, lower case. */
export const robotsAgentToken = (value: string): string => {
  if (value.startsWith('*')) return '*';
  return (/^[A-Za-z0-9_-]+/.exec(value)?.[0] ?? '').toLowerCase();
};

export const parseRobotsTxt = (input: string): ParsedRobots => {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let ruleSeen = false;
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const hash = raw.indexOf('#');
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = KEYS.get(line.slice(0, colon).trim().toLowerCase().replace(/\s+/g, ' '));
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      // Consecutive user-agent lines share a group; one after a rule starts the next group.
      if (!current || ruleSeen) {
        current = { agents: [], line: i + 1, rules: [] };
        groups.push(current);
        ruleSeen = false;
      }
      current.agents.push(value);
    } else if (key === 'allow' || key === 'disallow') {
      // A rule before the first user-agent line belongs to no group (2.2.2).
      if (!current) continue;
      ruleSeen = true;
      // An empty path is no rule ("Disallow:" allows everything).
      if (value) current.rules.push(compileRule(key === 'allow', value, i + 1));
    } else if (key === 'crawl-delay') {
      if (!current || !/^\d+(?:\.\d+)?$/.test(value)) continue;
      current.crawlDelaySeconds = Math.max(current.crawlDelaySeconds ?? 0, Number(value));
    }
  }
  return { groups };
};

/** What robots.txt says about `pathAndQuery` (a URL's path and query) for `tokens`. */
export const evaluateRobots = (
  robots: ParsedRobots,
  pathAndQuery: string,
  tokens: readonly string[] = ROBOTS_PRODUCT_TOKENS,
): RobotsDecision => {
  const wanted = new Set(tokens.map((t) => t.toLowerCase()));
  let agent: string | undefined;
  let applied = robots.groups.filter((g) => g.agents.some((a) => {
    const hit = wanted.has(robotsAgentToken(a));
    if (hit && agent === undefined) agent = a;
    return hit;
  }));
  if (applied.length === 0) {
    applied = robots.groups.filter((g) => g.agents.some((a) => robotsAgentToken(a) === '*'));
    if (applied.length > 0) agent = '*';
  }
  let crawlDelaySeconds: number | undefined;
  for (const g of applied) {
    if (g.crawlDelaySeconds !== undefined) crawlDelaySeconds = Math.max(crawlDelaySeconds ?? 0, g.crawlDelaySeconds);
  }
  // The robots.txt URI is implicitly allowed (2.2.2).
  if (pathAndQuery === '/robots.txt') return { allowed: true, agent, crawlDelaySeconds };
  const path = normalizeRobotsPath(pathAndQuery);
  let best: CompiledRule | undefined;
  for (const g of applied) {
    for (const r of g.rules as CompiledRule[]) {
      if (best && (r.length < best.length || (r.length === best.length && (best.allow || !r.allow)))) continue;
      if (ruleMatches(r, path)) best = r;
    }
  }
  const rule = best ? { allow: best.allow, path: best.path, line: best.line } : undefined;
  return { allowed: !best || best.allow, agent, rule, crawlDelaySeconds };
};

/** What a robots.txt request came to: rules, or none apply (RFC 9309 2.3.1.3), or the site is closed (2.3.1.4). */
export type RobotsState =
  | { kind: 'rules'; robots: ParsedRobots; ttlMs: number }
  | { kind: 'none'; reason: string; ttlMs: number }
  | { kind: 'unreachable'; reason: string; ttlMs: number };

/** RFC 9309 2.4: a cached robots.txt SHOULD NOT be used for more than 24 hours. */
export const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
/** A file that could not be read is asked for again after two minutes. */
export const ROBOTS_RETRY_TTL_MS = 2 * 60 * 1000;
const ROBOTS_CACHE_CAP = 500;

const cache = new Map<string, { state: RobotsState; expires: number }>();
const pending = new Map<string, Promise<RobotsState>>();

/** The cached state for `origin`, or `load()`'s, shared by concurrent callers; a load that throws is not cached. */
export const robotsStateFor = async (origin: string, load: () => Promise<RobotsState>): Promise<RobotsState> => {
  const hit = cache.get(origin);
  if (hit && hit.expires > Date.now()) return hit.state;
  const inflight = pending.get(origin);
  if (inflight) return inflight;
  const p = (async () => {
    try {
      const state = await load();
      cache.delete(origin);
      cache.set(origin, { state, expires: Date.now() + state.ttlMs });
      while (cache.size > ROBOTS_CACHE_CAP) cache.delete(cache.keys().next().value as string);
      return state;
    } finally {
      pending.delete(origin);
    }
  })();
  pending.set(origin, p);
  return p;
};

/** Tests only: the check is on in every build; the test setup turns it off for tests that stub fetch. */
export const _robotsTxtCheck = { enabled: true };

export const _resetRobotsCache = (): void => {
  cache.clear();
  pending.clear();
};
