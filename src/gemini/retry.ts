import { ApiError } from "@google/genai";

export interface RetryOptions {
  maxRetries: number;
  initialDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export function isRetryableError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 429 || (err.status >= 500 && err.status < 600);
  }
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") {
      return status === 429 || (status >= 500 && status < 600);
    }
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes("fetch failed") || msg.includes("econnreset") || msg.includes("etimedout")) {
      return true;
    }
  }
  return false;
}

export function isSafetyBlockError(err: unknown): boolean {
  const pattern = /safety|prohibited_content|blocklist|image_safety|content_blocked/i;
  if (err instanceof ApiError && err.status === 400) {
    return pattern.test(err.message);
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as { status?: unknown; code?: unknown; message?: unknown };
    if (rec.status === 400) {
      if (typeof rec.code === "string" && pattern.test(rec.code)) return true;
      if (typeof rec.message === "string" && pattern.test(rec.message)) return true;
    }
  }
  return false;
}

function getRetryAfterMs(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const headers = (err as { headers?: Headers | Record<string, string> }).headers;
  if (!headers) return undefined;
  const val =
    typeof (headers as Headers).get === "function"
      ? (headers as Headers).get("retry-after")
      : (headers as Record<string, string>)["retry-after"];
  if (!val) return undefined;
  const seconds = Number(val);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return undefined;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const initialDelayMs = opts.initialDelayMs ?? 400;
  const maxDelayMs = opts.maxDelayMs ?? 15_000;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= opts.maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const retryAfter = getRetryAfterMs(err);
      const backoff = Math.min(maxDelayMs, initialDelayMs * 2 ** attempt);
      const delay = retryAfter ?? Math.floor(Math.random() * backoff + backoff * 0.25);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        if (opts.signal) {
          const onAbort = (): void => {
            clearTimeout(timer);
            reject(opts.signal?.reason ?? new Error("Aborted"));
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = Array.from({ length: items.length });
  let nextIdx = 0;

  async function runLoop(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx] as T;
      results[idx] = await worker(item, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runLoop()));
  return results;
}
