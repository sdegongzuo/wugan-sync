export type RemoteObject = {
  key: string;
  etag: string;
  size: number;
  modifiedAtMs: number;
};
export type BucketVersioning = "enabled" | "suspended" | "disabled" | "unknown";
export type Download = RemoteObject & { body: ArrayBuffer };
export type Options = { signal?: AbortSignal };
export type PutOptions = Options & {
  createOnly?: boolean;
  ifMatch?: string;
  chunk?: boolean;
};
export interface RemoteStore {
  readonly supportsPutIfMatch?: boolean;
  bucketVersioning?(
    signal?: AbortSignal
  ): Promise<BucketVersioning | undefined>;
  list(
    prefix: string,
    options?: Options & { startAfter?: string; maxKeys?: number }
  ): Promise<RemoteObject[]>;
  head(key: string, signal?: AbortSignal): Promise<RemoteObject | null>;
  get(
    key: string,
    options?: Options & { etag?: string }
  ): Promise<Download | null>;
  put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    options?: PutOptions
  ): Promise<RemoteObject>;
  delete(key: string, signal?: AbortSignal, etag?: string): Promise<void>;
  deleteMany?(keys: string[], signal?: AbortSignal): Promise<void>;
}
export class RemoteError extends Error {
  constructor(
    readonly status: number,
    readonly code = ""
  ) {
    super(`Remote request failed (${status}) ${code}`);
  }
}
export function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}
export const requestTimeoutMs = 30000;
export function withTimeout<T>(
  run: () => Promise<T>,
  ms = requestTimeoutMs,
  signal?: AbortSignal
) {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    let settled = false;
    const finish = (next: () => void) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      next();
    };
    function abort() {
      finish(() => reject(new DOMException("Aborted", "AbortError")));
    }
    const timer = globalThis.setTimeout(
      () => finish(() => reject(new RemoteError(408, "Timeout"))),
      ms
    );
    signal?.addEventListener("abort", abort, { once: true });
    run().then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    );
  });
}
export function delay(ms: number, signal?: AbortSignal) {
  checkAbort(signal);
  return new Promise<void>((resolve, reject) => {
    function abort() {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
export type RetryPolicy =
  "read" | "content" | "write" | "unsafe-write" | "legacy";
export function requestRetryPolicy(
  method: string,
  key: string,
  unsafeWrite = false
): RetryPolicy {
  if (["GET", "HEAD", "PROPFIND"].includes(method)) return "read";
  if (
    method === "PUT" &&
    (/^wugan\/blobs\/[a-f0-9]{64}$/.test(key) ||
      /^wugan\/snapshots\/[^/]+-[a-f0-9]{64}\.json\.gz\.enc$/.test(key))
  )
    return "content";
  if (unsafeWrite) return "unsafe-write";
  return "write";
}
export async function retry<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
  base = 200,
  policy: RetryPolicy = "legacy"
) {
  for (let attempt = 0; ; attempt++) {
    checkAbort(signal);
    try {
      const result = await run();
      checkAbort(signal);
      return result;
    } catch (e) {
      checkAbort(signal);
      const transient =
        e instanceof RemoteError
          ? (policy !== "write" &&
              policy !== "unsafe-write" &&
              e.status === 408) ||
            (policy !== "unsafe-write" && [429, 503].includes(e.status)) ||
            (policy === "read" && [500, 502, 504].includes(e.status))
          : policy === "read" &&
            e instanceof Error &&
            /^(Failed to fetch|fetch failed|NetworkError when attempting to fetch resource\.?|net::ERR_(CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|INTERNET_DISCONNECTED))$/i.test(
              e.message
            );
      if (attempt >= 3 || !transient) throw e;
      await delay(base * 2 ** attempt * (0.5 + Math.random()), signal);
    }
  }
}
