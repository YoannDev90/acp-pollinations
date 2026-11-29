/**
 * Shared HTTP helpers.
 *
 * The chat stream and the model catalogue meet the same transient failures —
 * a rate limit, a proxy answering 502 while the upstream restarts, a socket
 * that resets mid-connect — and answer them the same way. The backoff lives
 * here so the two cannot drift into different notions of "worth retrying".
 *
 * Base URLs land here for the same reason: one definition of a usable
 * endpoint, shared by the config loader and both request paths.
 */

/**
 * Removes every trailing slash from a base URL.
 *
 * Not `url.replace(/\/+$/, "")`: the base URL comes from the environment or
 * a config file, so the input is uncontrolled, and that pattern makes the
 * engine retry the quantifier at every offset of a slash run — quadratic
 * time, which CodeQL reports as a polynomial regular expression. Scanning
 * backwards once is linear and matches the same set of inputs.
 */
export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return end === url.length ? url : url.slice(0, end);
}

/** Whether a failed response is worth retrying (rate limits, transient 5xx). */
export function isRetryableStatus(status: number, body: string): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  return /too many requests|rate limit/i.test(body);
}

/** Delay before the next retry attempt. */
export function retryDelayMs(response: Response | undefined, attempt: number): number {
  const retryAfter = response?.headers?.get?.("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(Math.max(0, seconds) * 1000, 30_000);
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), 30_000);
  }
  return Math.min(1000 * 2 ** attempt, 8000);
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/** Resolves after `ms`, or rejects early when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(abortError());
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      rejectPromise(abortError());
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A function that waits until the next request slot is due. */
export type RequestPacer = (signal?: AbortSignal) => Promise<void>;

/**
 * Spaces request starts by at least `intervalMs`.
 *
 * Free Pollinations accounts allow one request every five seconds. Reserving
 * the next slot before waiting keeps concurrent calls from all waking at the
 * same instant, which is the pattern that earns a second 429. A non-positive
 * interval returns a no-op so paid accounts pay no latency.
 */
export function createRequestPacer(intervalMs: number): RequestPacer {
  let nextSlot = 0;
  return async (signal) => {
    if (!(intervalMs > 0)) return;
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + intervalMs;
    if (wait > 0) await sleep(wait, signal);
  };
}
