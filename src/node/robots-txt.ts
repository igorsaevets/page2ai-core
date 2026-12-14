// robots.txt for Page2AI's own fetches (RFC 9309, https://www.rfc-editor.org/rfc/rfc9309.html, read 2026-12-01).
//
// fetchProtected reads the robots.txt of every origin a page request goes to (the first URL and each redirect
// hop) and does not request a path its group disallows. This module parses a file, picks the group, matches a
// path and caches the outcome per origin; fetch-protected.ts does the requests.
//
// - Product token: `Page2AI` (and `page2ai-core`, the name in the User-Agent since 0.1). RFC 9309 2.2.1 allows
//   only letters, `_` and `-` in a product token, and "Page2AI" has a digit, so this parser reads a user-agent
//   value's leading letters, digits, `_` and `-` (a parser that stops at the first digit would read "Page").
//   `*` names every crawler only alone or followed by a space (`*bot` names no one), as Google's parser reads it.
// - Groups naming a token are merged; without one, the `*` groups are; without those, nothing applies (2.2.1).
// - The longest matching rule wins, by octets of the rule; an equal Allow wins (2.2.2). `*` matches any
//   sequence, `$` at the end anchors the end (2.2.3). Matching is a greedy scan over the literal parts of a
//   rule (indexOf), never a regular expression: a site's file cannot make one match backtrack.
// - Paths are compared percent-encoded: characters outside printable ASCII are UTF-8 percent-encoded, an encoded
//   unreserved character is decoded, hex digits are upper-cased (2.2.2 and its Figure 4); in the URL's path a `*`
//   is %2A and a `$` is %24, so a rule matches them only written that way (2.2.3, Figure 6).
// - Lines are read as leniently as Google's parser reads them (github.com/google/robotstxt robots.cc, 2026-02-27):
//   a key matches by its start, case-insensitively, with Google's list of misspellings (`disallowed:` is
//   Disallow), and a line without a colon counts when it is exactly two words (`Disallow /private`). Site owners
//   test their files with Google's tools. A rule path that starts with neither `/` nor `*` is no rule: RFC 9309's
//   path-pattern starts with "/", and Google's matcher never matches one.
// - Other records do not end a group (2.2.4); Crawl-delay is read per group (not part of RFC 9309; Cloudflare's
//   Verified bots policy lists ignoring it as a breach, https://developers.cloudflare.com/bots/concepts/bot/verified-bots/).

/** The names a robots.txt group can use for Page2AI, lower case. */
export const ROBOTS_PRODUCT_TOKENS: readonly string[] = ['page2ai', 'page2ai-core'];

/** RFC 9309 2.5: the parsing limit MUST be at least 500 KiB; bytes past it are not read. */
export const ROBOTS_PARSE_LIMIT = 500 * 1024;

/** The longest Crawl-delay read, in seconds (one day); a longer value, however many digits, counts as this. */
export const ROBOTS_CRAWL_DELAY_MAX_S = 86_400;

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
  /**
   * The product token of the group that applied, lower case (`*` for the default group), or none. It is never
   * the user-agent line as written: a site's own text does not reach a refusal message.
   */
  agent?: string;
  /** The rule that decided, when one matched. */
  rule?: RobotsRule;
  /** The largest Crawl-delay of the applied groups. */
  crawlDelaySeconds?: number;
}

type RobotsKey = 'user-agent' | 'allow' | 'disallow' | 'crawl-delay';

// Google's KeyIsUserAgent / KeyIsAllow / KeyIsDisallow: the key starts with one of these, any case (RFC 9309
// 2.2.4 lets a crawler be lenient). Crawl-delay, which Google does not read, is matched the same way.
const KEY_PREFIXES: ReadonlyArray<readonly [string, RobotsKey]> = [
  ['user-agent', 'user-agent'],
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
];

const robotsKey = (key: string): RobotsKey | undefined => {
  const k = key.toLowerCase().replace(/\s+/g, ' ');
  for (const [prefix, name] of KEY_PREFIXES) if (k.startsWith(prefix)) return name;
  return undefined;
};

/** A line's key and value: around the first colon, or, without one, the two words of a two-word line (Google). */
const keyAndValue = (line: string): [string, string] | undefined => {
  const colon = line.indexOf(':');
  if (colon > 0) return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  if (colon === 0) return undefined;
  const words = /^(\S+)\s+(\S+)$/.exec(line);
  return words ? [words[1]!, words[2]!] : undefined;
};

const HEX = '0123456789ABCDEF';
const isHex = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isUnreserved = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95 || c === 126;

// ASCII characters a URL's path always carries percent-encoded (WHATWG path percent-encode set): `"` `<` `>`
// backquote `{` `}`. A rule that writes one plainly means the same character, so both sides encode them.
const ALWAYS_ENCODED = new Set([34, 60, 62, 96, 123, 125]);

const normalize = (s: string, urlPath: boolean): string => {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 37 && i + 2 < s.length && isHex(s.charCodeAt(i + 1)) && isHex(s.charCodeAt(i + 2))) {
      const byte = parseInt(s.slice(i + 1, i + 3), 16);
      out += isUnreserved(byte) ? String.fromCharCode(byte) : '%' + s.slice(i + 1, i + 3).toUpperCase();
      i += 2;
    } else if (urlPath && (c === 42 || c === 36)) {
      // In a URL `*` and `$` are characters, which a rule names as %2A and %24 (2.2.3, Figure 6).
      out += c === 42 ? '%2A' : '%24';
    } else if (c > 32 && c < 127 && !ALWAYS_ENCODED.has(c)) {
      out += s[i];
    } else {
      const cp = s.codePointAt(i) ?? c;
      if (cp > 0xffff) i++;
      for (const b of Buffer.from(String.fromCodePoint(cp), 'utf-8')) out += '%' + HEX[b >> 4] + HEX[b & 15];
    }
  }
  return out;
};

/** One form for a rule's path (RFC 9309 2.2.2); `*` and `$` keep their meaning. */
export const normalizeRobotsPath = (s: string): string => normalize(s, false);

/** One form for a URL's path and query, to match rules against: as a rule's, with `*` as %2A and `$` as %24. */
export const normalizeRobotsUrlPath = (s: string): string => normalize(s, true);

const compileRule = (allow: boolean, written: string, line: number): CompiledRule | undefined => {
  if (!written.startsWith('/') && !written.startsWith('*')) return undefined;
  const normalized = normalizeRobotsPath(written);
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

/**
 * The token a user-agent value names, lower case: `*` when the value is `*` alone or followed by a space (Google's
 * HandleUserAgent), else its leading letters, digits, `_` and `-` (`*bot` names no one: '').
 */
export const robotsAgentToken = (value: string): string => {
  if (value === '*' || /^\*\s/.test(value)) return '*';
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
    const kv = keyAndValue((hash >= 0 ? raw.slice(0, hash) : raw).trim());
    if (!kv) continue;
    const key = robotsKey(kv[0]);
    const value = kv[1];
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
      // An empty path is no rule ("Disallow:" allows everything); so is a path that is not one (see the header).
      const rule = value ? compileRule(key === 'allow', value, i + 1) : undefined;
      if (rule) current.rules.push(rule);
    } else if (key === 'crawl-delay') {
      if (!current || !/^\d+(?:\.\d+)?$/.test(value)) continue;
      const seconds = Math.min(Number(value), ROBOTS_CRAWL_DELAY_MAX_S);
      current.crawlDelaySeconds = Math.max(current.crawlDelaySeconds ?? 0, seconds);
    }
  }
  return { groups };
};

/** The groups that apply to `tokens` (2.2.1): those naming one of them, merged, else the `*` groups, else none. */
export const applicableRobotsGroups = (
  robots: ParsedRobots,
  tokens: readonly string[] = ROBOTS_PRODUCT_TOKENS,
): { groups: RobotsGroup[]; agent?: string } => {
  const wanted = new Set(tokens.map((t) => t.toLowerCase()));
  let agent: string | undefined;
  const named = robots.groups.filter((g) => g.agents.some((a) => {
    const token = robotsAgentToken(a);
    if (!wanted.has(token)) return false;
    agent ??= token;
    return true;
  }));
  if (named.length > 0) return { groups: named, agent };
  const star = robots.groups.filter((g) => g.agents.some((a) => robotsAgentToken(a) === '*'));
  return star.length > 0 ? { groups: star, agent: '*' } : { groups: [] };
};

/** What robots.txt says about `pathAndQuery` (a URL's path and query) for `tokens`. */
export const evaluateRobots = (
  robots: ParsedRobots,
  pathAndQuery: string,
  tokens: readonly string[] = ROBOTS_PRODUCT_TOKENS,
): RobotsDecision => {
  const { groups: applied, agent } = applicableRobotsGroups(robots, tokens);
  let crawlDelaySeconds: number | undefined;
  for (const g of applied) {
    if (g.crawlDelaySeconds !== undefined) crawlDelaySeconds = Math.max(crawlDelaySeconds ?? 0, g.crawlDelaySeconds);
  }
  const path = normalizeRobotsUrlPath(pathAndQuery);
  // The robots.txt URI is implicitly allowed (2.2.2), however it is written (`/%72obots.txt`).
  if (path === '/robots.txt') return { allowed: true, agent, crawlDelaySeconds };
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
/**
 * While a site's robots.txt cannot be read, its last good copy is used for up to 30 days after it was read (RFC
 * 9309 2.3.1.4 and 2.4 allow a cached copy while the file is unreachable; Google uses it 30 days). Memory only.
 */
export const ROBOTS_STALE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const ROBOTS_CACHE_CAP = 500;
/** The cache's estimated size limit; the oldest origins go first past it. */
export const ROBOTS_CACHE_BUDGET_BYTES = 64 * 1024 * 1024;

interface CacheEntry { state: RobotsState; expires: number; fetchedAt: number; bytes: number }
const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<RobotsState>>();
let cacheBytes = 0;

/**
 * The heap a cached state keeps, estimated: T335 measured ~5.8 MiB for a parsed 500 KiB file of short rules
 * (bench_match_t335.mjs), ~200 B per rule; 160 B plus 4 per path character covers the rule, its path and parts.
 */
export const estimateRobotsStateBytes = (state: RobotsState): number => {
  let n = 200;
  if (state.kind === 'rules') {
    for (const g of state.robots.groups) {
      n += 100;
      for (const r of g.rules) n += 160 + 4 * r.path.length;
    }
  }
  return n;
};

/** Only what Page2AI's tokens read is worth keeping: the groups that apply to them (see robotsStateFor). */
export const keepApplicableGroups = (robots: ParsedRobots): ParsedRobots =>
  ({ groups: applicableRobotsGroups(robots).groups });

const dropEntry = (origin: string): void => {
  const e = cache.get(origin);
  if (!e) return;
  cacheBytes -= e.bytes;
  cache.delete(origin);
};

const storeEntry = (origin: string, state: RobotsState, fetchedAt: number): void => {
  dropEntry(origin);
  const bytes = estimateRobotsStateBytes(state);
  cache.set(origin, { state, expires: Date.now() + state.ttlMs, fetchedAt, bytes });
  cacheBytes += bytes;
  // The newest entry always stays: no single file comes near the budget (500 KiB parses to ~6 MiB).
  while (cache.size > 1 && (cache.size > ROBOTS_CACHE_CAP || cacheBytes > ROBOTS_CACHE_BUDGET_BYTES)) {
    dropEntry(cache.keys().next().value as string);
  }
};

/** Rejects when `signal` stops, without stopping `p` (others may wait for it). */
const untilAborted = <T>(p: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
};

/**
 * The cached state for `origin`, or `load()`'s, shared by concurrent callers; a load that throws is not cached.
 * The load runs on its own (`load` must not take a caller's signal): `signal` stops only this caller's wait, and
 * the load still fills the cache for the others. A load that finds the file unreachable keeps the last good rules
 * (ROBOTS_STALE_MAX_MS) and asks again after ROBOTS_RETRY_TTL_MS.
 */
export const robotsStateFor = async (
  origin: string,
  load: () => Promise<RobotsState>,
  signal?: AbortSignal,
): Promise<RobotsState> => {
  const hit = cache.get(origin);
  if (hit && hit.expires > Date.now()) return hit.state;
  let p = pending.get(origin);
  if (!p) {
    p = (async () => {
      try {
        const state = await load();
        const prev = cache.get(origin);
        if (state.kind === 'unreachable' && prev?.state.kind === 'rules' &&
            Date.now() - prev.fetchedAt < ROBOTS_STALE_MAX_MS) {
          const kept: RobotsState = { kind: 'rules', robots: prev.state.robots, ttlMs: ROBOTS_RETRY_TTL_MS };
          storeEntry(origin, kept, prev.fetchedAt);
          return kept;
        }
        storeEntry(origin, state, Date.now());
        return state;
      } finally {
        pending.delete(origin);
      }
    })();
    pending.set(origin, p);
    // A load whose every caller stopped waiting may still fail; that is no unhandled rejection.
    p.catch(() => {});
  }
  return signal ? untilAborted(p, signal) : p;
};

/**
 * What a page request does when its site's robots.txt cannot be read (429, 5xx, no answer within 8 s, a network
 * error) and no copy read in the last 30 days is kept (robotsStateFor):
 * - `'request'`, the default (0.4.32, the owner's rule, Page2AI T339): the file writes no rule, so the page is
 *   requested, and the fetch log names the file that was not read (`robots_unread`);
 * - `'refuse'` (0.5.5): the page is not requested (RobotsTxtError, kind `unreachable`), as RFC 9309 2.3.1.4 asks a
 *   crawler ("MUST assume complete disallow"). Page2AI's hosted server sets it where it signs its requests
 *   (Cloudflare's review of its bot submission asked for it, 2026-12-13); a local install keeps the default.
 * One setting for the process, like setRequestSigner.
 */
export type RobotsUnreachablePolicy = 'request' | 'refuse';

let robotsUnreachablePolicy: RobotsUnreachablePolicy = 'request';

export const setRobotsUnreachablePolicy = (next: RobotsUnreachablePolicy): void => {
  // A value from plain JavaScript or a config file that is neither is an error, never a silent default.
  if (next !== 'request' && next !== 'refuse') {
    throw new TypeError(`setRobotsUnreachablePolicy: expected 'request' or 'refuse', got ${String(next)}`);
  }
  robotsUnreachablePolicy = next;
};

export const getRobotsUnreachablePolicy = (): RobotsUnreachablePolicy => robotsUnreachablePolicy;

/** Tests only: the check is on in every build; the test setup turns it off for tests that stub fetch. */
export const _robotsTxtCheck = { enabled: true };

export const _resetRobotsCache = (): void => {
  cache.clear();
  pending.clear();
  cacheBytes = 0;
};

/** Tests only: the cache's origins (oldest first) and its estimated size. */
export const _robotsCacheStats = (): { origins: string[]; bytes: number } => ({ origins: [...cache.keys()], bytes: cacheBytes });

/** Tests only: ages the cached entry of `origin` as if `ms` had passed since it was read. */
export const _ageRobotsCacheEntry = (origin: string, ms: number): void => {
  const e = cache.get(origin);
  if (e) { e.expires -= ms; e.fetchedAt -= ms; }
};
