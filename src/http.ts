import { Agent, setGlobalDispatcher } from "undici";

/** Reuse TLS connections to the Datasphere tenant (saves ~100–300 ms on repeat calls). */
setGlobalDispatcher(
  new Agent({
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    connections: 32,
    pipelining: 1,
  }),
);

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : fallback;
}

/** Per-attempt timeout; a hung tenant must never block an MCP tool call forever. */
export const HTTP_TIMEOUT_MS = envInt("DSP_HTTP_TIMEOUT_SECONDS", 120, 1, 600) * 1000;
/** Extra attempts for idempotent requests on connection errors, 429 and 502/503/504 (not on timeouts). */
export const HTTP_RETRIES = envInt("DSP_HTTP_RETRIES", 2, 0, 5);

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(attempt: number, res?: Response): number {
  const header = res?.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, 10_000);
  }
  return Math.min(250 * 2 ** attempt, 4_000) + Math.floor(Math.random() * 100);
}

export type DspFetchInit = RequestInit & {
  /** Override the per-attempt timeout. */
  timeoutMs?: number;
  /** Force-enable/disable retries. Default: only GET/HEAD are retried (POST may not be idempotent). */
  retry?: boolean;
};

/**
 * fetch with a per-attempt timeout and bounded retries for idempotent requests.
 * POST control actions (run/start/stop) are never retried automatically, so a transient error cannot
 * trigger a second start.
 */
export async function dspFetch(url: string, init: DspFetchInit = {}): Promise<Response> {
  const { timeoutMs = HTTP_TIMEOUT_MS, retry, signal: callerSignal, ...rest } = init;
  const method = (rest.method ?? "GET").toUpperCase();
  const retries = (retry ?? (method === "GET" || method === "HEAD")) ? HTTP_RETRIES : 0;
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    let res: Response | undefined;
    try {
      res = await fetch(url, { ...rest, signal });
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      const name = (error as { name?: unknown } | null)?.name;
      if (timeout.aborted || name === "TimeoutError") {
        // Not retried: a backend that is too slow once will usually be too slow again.
        const timeoutError = new Error(`${method} ${url.split("?")[0]} timed out after ${timeoutMs / 1000}s (DSP_HTTP_TIMEOUT_SECONDS).`);
        timeoutError.name = "TimeoutError";
        throw timeoutError;
      }
      if (attempt >= retries) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${method} ${url.split("?")[0]} failed: ${reason}${attempt ? ` (after ${attempt + 1} attempts)` : ""}`);
      }
      await sleep(retryDelay(attempt));
      continue;
    }
    if (!RETRY_STATUS.has(res.status) || attempt >= retries) return res;
    await res.body?.cancel().catch(() => undefined);
    await sleep(retryDelay(attempt, res));
  }
}

/** Run `fn` over `items` with at most `limit` concurrent executions, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

/** Minimal counting semaphore. */
export class Semaphore {
  private waiting: (() => void)[] = [];
  private active = 0;
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // A released slot is handed directly to the next waiter, so the limit can never be exceeded.
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
