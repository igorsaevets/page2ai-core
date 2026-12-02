// The per-host throttle of fetch-protected.ts, in a module of its own with no imports: tests/setup.ts resets it
// before every test without loading fetch-protected (whose DNS import a test file mocks).

// Per-host rate limiting: prevents a looping agent from hammering one site.
// The Map survives across tool calls because the MCP server is a long-running process, and it is shared by
// every caller: a site asks its Crawl-delay of Page2AI as a whole.
// Each request books its start before it waits, so concurrent requests to one host queue instead of all
// starting after the same wait. A call's first request waits for its host's turn: one second apart, or the
// Crawl-delay of the host's robots.txt when that is longer. A redirect hop waits only when its own origin's
// robots.txt sets a Crawl-delay, booked on that hop's host. Any wait longer than CRAWL_DELAY_MAX_WAIT_MS (or than
// what is left of the call's timeout) is refused, never sent early.
interface HostBooking {
  /** The booked start of the host's latest request. */
  start: number;
  /** start + the interval it was booked with: until then the booking must not be forgotten. */
  holdUntil: number;
}
const hostBookings = new Map<string, HostBooking>();
export const HOST_MIN_INTERVAL_MS = 1000;
const HOST_MAP_CAP = 200;
/** The longest wait for a host's turn; past it the request is refused (RobotsTxtError `crawl-delay` or FetchProtectionError). */
export const CRAWL_DELAY_MAX_WAIT_MS = 10_000;

/** How long a request to `host` must wait to keep `intervalMs`, and any longer interval booked before, after the last booked start (0: none). */
export const hostWaitMs = (host: string, intervalMs: number): number => {
  const b = hostBookings.get(host);
  return b === undefined ? 0 : Math.max(0, Math.max(b.start + intervalMs, b.holdUntil) - Date.now());
};

/**
 * Books the host's next start: now plus the wait, with up to 500 ms of jitter when there is a wait. Past the cap
 * only bookings whose hold has ended are evicted, oldest first, so a full map never forgets a Crawl-delay; the
 * map may pass the cap while every booking still holds.
 */
export const bookHost = (host: string, waitMs: number, intervalMs: number): number => {
  const wait = waitMs > 0 ? waitMs + Math.random() * 500 : 0;
  const start = Date.now() + wait;
  hostBookings.delete(host);
  hostBookings.set(host, { start, holdUntil: start + intervalMs });
  if (hostBookings.size > HOST_MAP_CAP) {
    const now = Date.now();
    for (const [k, b] of hostBookings) {
      if (hostBookings.size <= HOST_MAP_CAP) break;
      if (b.holdUntil < now) hostBookings.delete(k);
    }
  }
  return wait;
};

/** Waits `ms`; a stopped call stops waiting, and its booking stays (the turn is spent, never handed out early). */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason);
    return;
  }
  const onAbort = (): void => {
    clearTimeout(timer);
    reject(signal?.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

export const _waitForHost = async (
  host: string,
  intervalMs: number = HOST_MIN_INTERVAL_MS,
  signal?: AbortSignal,
): Promise<void> => {
  const wait = bookHost(host, hostWaitMs(host, intervalMs), intervalMs);
  if (wait > 0) await sleep(wait, signal);
};

export const _resetHostThrottle = (): void => { hostBookings.clear(); };

/** Tests only: the hosts with a booking, oldest first. */
export const _bookedHosts = (): string[] => [...hostBookings.keys()];
