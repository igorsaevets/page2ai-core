// Two logs of the pages fetchProtected did not bring back (the owner's request, Page2AI T339, 2026-12-02):
//
//   refused.jsonl  a page Page2AI chose not to request because the site's robots.txt says so (a Disallow rule,
//                  or a Crawl-delay the request could not wait for); the line names the file, group, rule and line.
//   failed.jsonl   a page that could not be read for any other reason: the HTTP status and a few headers of the
//                  answer, the network, DNS or TLS error with its cause chain, a timeout, a size or type limit,
//                  and every redirect on the way (the full path from the URL asked for to the one that failed).
//
// One JSON object per line (JSON Lines), appended. Nothing is written unless a sink is set: by the caller
// (setFetchLogSink), or at start-up from the environment: PAGE2AI_LOG_DIR=<folder> turns the two files on;
// PAGE2AI_LOG_URLS=host keeps only host names (no path, no query, no message text), for a server that promises
// its users not to keep the URLs they ask for. A user name and password in a URL are never written.
// A sink never changes a fetch: it is called after the outcome is known, and whatever it throws is dropped.

import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type FetchLogKind = 'refused' | 'failed';

/** One redirect answered on the way to the page. */
export interface FetchLogRedirect { from: string; status: number; to: string }

export interface FetchLogEntry {
  /** When the outcome was known, ISO 8601 in UTC. */
  time: string;
  kind: FetchLogKind;
  /** The URL asked for, without a user name or password. */
  url: string;
  /** Its host name. */
  site: string;
  /**
   * refused: `robots.txt Disallow` or `robots.txt Crawl-delay`. failed: the step that failed: `http-status`,
   * `network`, `dns`, `tls`, `timeout`, `redirects`, `content-type`, `too-large`, `blocked-address`, `host-queue`,
   * `no-body` or `other`.
   */
  reason: string;
  /** What the caller was told, without the `fetch-protected: ` prefix. */
  message: string;
  /** The HTTP status of the last answer, when one came. */
  status?: number;
  /** The error code: Node or undici (ECONNRESET, UND_ERR_CONNECT_TIMEOUT...), or the TLS failure's kind. */
  code?: string;
  /** The error and its causes, outermost first, as `Name [code]: message`. */
  causes?: string[];
  /** The last URL requested or refused, when it is not `url`. */
  final_url?: string;
  /** Every redirect followed before the outcome, in order. */
  redirects?: FetchLogRedirect[];
  /** Headers of the last answer that tell a bot wall or a limit from an error (server, cf-mitigated...). */
  headers?: Record<string, string>;
  /** refused: the robots.txt rule that applied. */
  robots?: {
    file: string;
    group: string;
    rule?: string;
    line?: number;
    crawl_delay_s?: number;
    retry_after_s?: number;
  };
  /** failed: robots.txt files that could not be read; no rule applied and the page was requested. */
  robots_unread?: { file: string; reason: string }[];
  elapsed_ms: number;
  user_agent: string;
  /** The @page2ai/core version that made the request. */
  core: string;
}

export type FetchLogSink = (entry: FetchLogEntry) => void;

let sink: FetchLogSink | undefined;

/** Sets the process-wide sink (undefined turns logging off). */
export const setFetchLogSink = (next: FetchLogSink | undefined): void => {
  sink = next;
};

export const getFetchLogSink = (): FetchLogSink | undefined => sink;

/** Hands an entry to the sink, if any; a sink's error never reaches the fetch. */
export const emitFetchLog = (entry: FetchLogEntry): void => {
  const s = sink;
  if (!s) return;
  try {
    s(entry);
  } catch {
    /* a log must never change the outcome */
  }
};

/** The URL as written to a log: no user name or password, no fragment. Not a URL: returned as is. */
export const logUrl = (raw: string): string => {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.hash = '';
    return u.toString();
  } catch {
    return raw;
  }
};

const hostOf = (raw: string): string => {
  try {
    return new URL(raw).hostname;
  } catch {
    return '';
  }
};

/**
 * The same entry with host names only: no path, query or fragment anywhere, no message text (a message may quote
 * a path), causes kept as their codes. For a server that tells its users it keeps no full URL.
 */
export const hostOnlyEntry = (e: FetchLogEntry): FetchLogEntry => {
  const out: FetchLogEntry = {
    time: e.time,
    kind: e.kind,
    url: e.site,
    site: e.site,
    reason: e.reason,
    message: e.status !== undefined ? `HTTP ${e.status}` : e.code ?? e.reason,
    elapsed_ms: e.elapsed_ms,
    user_agent: e.user_agent,
    core: e.core,
  };
  if (e.status !== undefined) out.status = e.status;
  if (e.code !== undefined) out.code = e.code;
  if (e.final_url !== undefined) out.final_url = hostOf(e.final_url);
  if (e.redirects) out.redirects = e.redirects.map((r) => ({ from: hostOf(r.from), status: r.status, to: hostOf(r.to) }));
  if (e.headers) out.headers = e.headers;
  if (e.robots) {
    // The group and rule are the site's own robots.txt text, not the user's; the rule path is kept.
    out.robots = { ...e.robots, file: hostOf(e.robots.file) };
  }
  if (e.robots_unread) out.robots_unread = e.robots_unread.map((r) => ({ file: hostOf(r.file), reason: r.reason }));
  return out;
};

/** A log file is moved to `<name>.1.jsonl` (replacing the older one) once it passes this size. */
export const FETCH_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface JsonlSinkOptions {
  /** `full` (default) writes URLs as asked for; `host` keeps host names only (hostOnlyEntry). */
  urls?: 'full' | 'host';
  /** Rotation size; default FETCH_LOG_MAX_BYTES. */
  maxBytes?: number;
}

/**
 * A sink that appends to `<dir>/refused.jsonl` and `<dir>/failed.jsonl`, creating the folder on first use. Writes
 * from one process are queued per file, so a rotation never races a write; a write that fails is dropped.
 */
// Every queued write of every jsonl sink, so flushFetchLog can wait for them.
const pendingWrites = new Set<Promise<void>>();

export const jsonlFetchLogSink = (dir: string, opts: JsonlSinkOptions = {}): FetchLogSink => {
  const maxBytes = opts.maxBytes ?? FETCH_LOG_MAX_BYTES;
  const queues = new Map<string, Promise<void>>();
  let made: Promise<unknown> | undefined;
  const write = async (name: string, line: string): Promise<void> => {
    made ??= mkdir(dir, { recursive: true });
    await made;
    const file = join(dir, `${name}.jsonl`);
    const size = await stat(file).then((s) => s.size, () => 0);
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
      await rename(file, join(dir, `${name}.1.jsonl`)).catch(() => {});
    }
    await appendFile(file, line, 'utf8');
  };
  return (entry) => {
    const shown = opts.urls === 'host' ? hostOnlyEntry(entry) : entry;
    const line = JSON.stringify(shown) + '\n';
    const name = entry.kind;
    const next = (queues.get(name) ?? Promise.resolve()).then(() => write(name, line)).catch(() => {});
    queues.set(name, next);
    pendingWrites.add(next);
    void next.then(() => pendingWrites.delete(next));
  };
};

/** Waits until every queued write of every jsonl sink has finished (tests, and a process about to exit). */
export const flushFetchLog = async (): Promise<void> => {
  while (pendingWrites.size > 0) await Promise.all([...pendingWrites]);
};

/** The sink the environment asks for: PAGE2AI_LOG_DIR (and PAGE2AI_LOG_URLS=host), or none. */
export const fetchLogSinkFromEnv = (env: NodeJS.ProcessEnv = process.env): FetchLogSink | undefined => {
  const dir = env.PAGE2AI_LOG_DIR?.trim();
  if (!dir) return undefined;
  return jsonlFetchLogSink(dir, { urls: env.PAGE2AI_LOG_URLS?.trim().toLowerCase() === 'host' ? 'host' : 'full' });
};

sink = fetchLogSinkFromEnv();
