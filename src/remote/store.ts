export type RemoteObject = {
  key: string;
  etag: string;
  size: number;
  modifiedAtMs: number;
};
export type BucketVersioning = "enabled" | "suspended" | "disabled" | "unknown";
export type BucketVersioningProbe = {
  state: BucketVersioning;
  errorCode?: string;
  httpStatus?: number;
};
export type Download = RemoteObject & { body: ArrayBuffer };
export type Options = { signal?: AbortSignal };
export type PutOptions = Options & {
  createOnly?: boolean;
  ifMatch?: string;
  chunk?: boolean;
};
export type AppendResult = {
  etag: string;
  nextAppendPosition: number | undefined;
};
export type RangeGetResult = {
  status: 200 | 206;
  bytes: Uint8Array;
  etag: string;
  rangeStart: number;
  rangeEnd: number;
  totalSize: number;
};
export interface RemoteStore {
  readonly supportsPutIfMatch?: boolean;
  readonly supportsAppendObject?: boolean;
  appendObject?(
    key: string,
    position: number,
    body: Uint8Array,
    contentType: string,
    options?: Options
  ): Promise<AppendResult>;
  getRange?(
    key: string,
    startByte: number,
    options?: Options
  ): Promise<RangeGetResult | null>;
  bucketVersioning?(
    signal?: AbortSignal
  ): Promise<BucketVersioning | undefined>;
  probeBucketVersioning?(
    signal?: AbortSignal
  ): Promise<BucketVersioningProbe | undefined>;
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
  readonly headers: Record<string, string>;
  constructor(
    readonly status: number,
    readonly code = "",
    headers?: Record<string, string>
  ) {
    super(`Remote request failed (${status}) ${code}`);
    this.headers = Object.fromEntries(
      Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    );
  }
}
export function isAppendPositionConflict(err: unknown): err is RemoteError {
  return (
    err instanceof RemoteError &&
    err.status === 409 &&
    (!err.code || err.code === "PositionNotEqualToLength")
  );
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
  "read" | "content" | "write" | "unsafe-write" | "append" | "legacy";
export function requestRetryPolicy(
  method: string,
  key: string,
  unsafeWrite = false,
  append = false
): RetryPolicy {
  if (["GET", "HEAD", "PROPFIND"].includes(method)) return "read";
  if (
    method === "PUT" &&
    (/^wugan\/(e\/[a-zA-Z0-9_-]{1,128}\/)?blobs\/[a-f0-9]{64}$/.test(key) ||
      /^wugan\/(e\/[a-zA-Z0-9_-]{1,128}\/)?snapshots\/[^/]+-[a-f0-9]{64}\.json\.gz\.enc$/.test(
        key
      ))
  )
    return "content";
  if (append) return "append";
  if (unsafeWrite) return "unsafe-write";
  if (
    method === "PUT" &&
    (/^wugan\/vault-v2\.json$/.test(key) ||
      /^wugan\/key-wrap-v2\.json$/.test(key))
  )
    return "unsafe-write";
  return "write";
}
const TRANSIENT_NETWORK_RE =
  /^(?:Failed to fetch|fetch failed|NetworkError(?:\s+when attempting to fetch resource\.?)?|Load failed|net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT|CONNECTION_REFUSED|NAME_NOT_RESOLVED)|Request Failed\.\s*(?:[a-zA-Z0-9_$.]*\.)?(?:IOException|SocketException|SocketTimeoutException|EOFException|UnknownHostException|ConnectException|SSLHandshakeException|SSLException|ProtocolException|InterruptedIOException|HttpRetryException)\b|(?:java\.(?:io|net)\.|javax\.net\.ssl\.)?(?:IOException|SocketException|SocketTimeoutException|EOFException|UnknownHostException|ConnectException|SSLHandshakeException|SSLException|ProtocolException|InterruptedIOException)\b|Unexpected end of stream|Stream closed|Broken pipe|Connection reset(?: by peer)?|Software caused connection abort)/i;
export function isTransientNetworkMessage(message: string): boolean {
  return TRANSIENT_NETWORK_RE.test(message.trim());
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
          ? policy === "append"
            ? [429, 503].includes(e.status)
            : (policy !== "write" &&
                policy !== "unsafe-write" &&
                e.status === 408) ||
              (policy !== "unsafe-write" && [429, 503].includes(e.status)) ||
              (policy === "read" && [500, 502, 504].includes(e.status))
          : policy === "read" &&
            e instanceof Error &&
            isTransientNetworkMessage(e.message);
      if (attempt >= 3 || !transient) throw e;
      await delay(base * 2 ** attempt * (0.5 + Math.random()), signal);
    }
  }
}
