export type RemoteObject = {
  key: string;
  etag: string;
  size: number;
  modifiedAtMs: number;
};
export type BucketVersioning = "enabled" | "suspended" | "disabled" | "unknown";
export type BucketVersioningFailure =
  | "missing-credentials"
  | "auth-error"
  | "permission-denied"
  | "clock-skew"
  | "network-error"
  | "parse-error"
  | "unknown";
export type BucketVersioningProbe = {
  state: BucketVersioning;
  failure?: BucketVersioningFailure;
  errorCode?: string;
  httpStatus?: number;
};
export type Download = RemoteObject & { body: ArrayBuffer };
export type Options = { signal?: AbortSignal };
export type PutOptions = Options & {
  createOnly?: boolean;
  ifMatch?: string;
  chunk?: boolean;
  retryHint?: "frozen-idempotent";
};
export type AppendResult = {
  etag: string;
  nextAppendPosition: number | undefined;
};
export type RangeGetOptions = Options & { ifNoneMatch?: string };
export type RangeGetResult =
  | {
      status: 200 | 206;
      bytes: Uint8Array;
      etag: string;
      rangeStart: number;
      rangeEnd: number;
      totalSize: number;
    }
  | {
      status: 304;
      bytes: Uint8Array;
      etag: string;
      rangeStart: number;
      rangeEnd: number;
      totalSize?: number;
      nextAppendPosition?: number;
    };
// RFC 9110 §8.8.3 单个合法强实体标签（DQUOTE *etagc DQUOTE），拒绝弱标签、多标签列表、通配符、空白与控制字符
const STRONG_ETAG_RE = /^"[\x21\x23-\x7e\x80-\xff]+"$/;
export function isStrongEtag(etag: string | null | undefined): etag is string {
  return typeof etag === "string" && STRONG_ETAG_RE.test(etag);
}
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
    options?: RangeGetOptions
  ): Promise<RangeGetResult | null>;
  bucketVersioning?(
    signal?: AbortSignal
  ): Promise<BucketVersioning | undefined>;
  probeBucketVersioning?(
    signal?: AbortSignal
  ): Promise<BucketVersioningProbe | undefined>;
  list(
    prefix: string,
    options?: Options & {
      startAfter?: string;
      maxKeys?: number;
      unordered?: boolean;
    }
  ): Promise<RemoteObject[]>;
  head(key: string, signal?: AbortSignal): Promise<RemoteObject | null>;
  get(
    key: string,
    options?: Options & { etag?: string; chunk?: boolean }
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
export function classifyBucketVersioningFailure(
  err: unknown,
  context: { credentialsPresent?: boolean; listAuthFailed?: boolean } = {}
): BucketVersioningFailure {
  if (context.credentialsPresent === false) return "missing-credentials";
  const message = err instanceof Error ? err.message : "";
  if (/Invalid storage configuration/i.test(message))
    return "missing-credentials";
  if (err instanceof RemoteError) {
    const code = err.code || "";
    if (code === "RequestTimeTooSkewed") return "clock-skew";
    if (err.status === 401) return "auth-error";
    if (
      [
        "InvalidAccessKeyId",
        "SignatureDoesNotMatch",
        "InvalidToken",
        "SecurityTokenExpired",
        "AccessKeyDisabled",
      ].includes(code)
    )
      return "auth-error";
    if (err.status === 403)
      return code === "AccessDenied" && !context.listAuthFailed
        ? "permission-denied"
        : "auth-error";
    if (err.status === 408) return "network-error";
    if (err.status === 429 || err.status >= 500) return "network-error";
    return "unknown";
  }
  if (err instanceof Error && err.name === "AbortError") return "network-error";
  if (/parse|xml|unexpected token|invalid character/i.test(message))
    return "parse-error";
  return "network-error";
}
export function bucketVersioningFailureMessage(
  failure: BucketVersioningFailure,
  httpStatus?: number,
  errorCode?: string
): string {
  if (failure === "missing-credentials")
    return "未读取到存储凭据，请在设置中重新填写或解锁";
  if (failure === "auth-error") {
    const detail =
      errorCode === "InvalidAccessKeyId"
        ? "AccessKey ID 无效或已被禁用"
        : errorCode === "SignatureDoesNotMatch"
          ? "AccessKey Secret 不正确，或区域与 Endpoint 不匹配"
          : errorCode === "SecurityTokenExpired"
            ? "临时安全令牌已过期，请更新存储服务凭据"
            : `认证失败${httpStatus ? `（${httpStatus}）` : ""}`;
    return `云存储凭据认证失败：${detail}，请检查 AccessKey 与凭据权限`;
  }
  if (failure === "permission-denied")
    return "已连接 OSS，但缺少 oss:GetBucketVersioning 权限，请在控制台核实未开启版本控制";
  if (failure === "clock-skew")
    return "本机时间与服务器偏差过大，请校准系统时间后重试";
  if (failure === "network-error")
    return "网络异常或服务暂不可用，暂无法核实 OSS 版本控制状态，请稍后重试";
  if (failure === "parse-error")
    return "OSS 版本控制响应格式异常，请检查服务地址或控制台状态";
  return `未能核实 OSS 版本控制状态${httpStatus ? `（状态码 ${httpStatus}）` : ""}`;
}
export async function probeRemoteBucketVersioning(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<BucketVersioningProbe | undefined> {
  if (remote.probeBucketVersioning) return remote.probeBucketVersioning(signal);
  if (remote.bucketVersioning) {
    try {
      const state = await remote.bucketVersioning(signal);
      return state === undefined ? undefined : { state };
    } catch (err) {
      checkAbort(signal);
      if (err instanceof Error && err.name === "AbortError") throw err;
      return {
        state: "unknown",
        failure: classifyBucketVersioningFailure(err),
        ...(err instanceof RemoteError
          ? {
              ...(err.code ? { errorCode: err.code } : {}),
              httpStatus: err.status,
            }
          : {}),
      };
    }
  }
  return undefined;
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
  | "read"
  | "content"
  | "write"
  | "unsafe-write"
  | "frozen-idempotent"
  | "append"
  | "legacy";
export function requestRetryPolicy(
  method: string,
  key: string,
  unsafeWrite = false,
  append = false,
  retryHint?: "frozen-idempotent"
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
  if (method === "PUT" && retryHint === "frozen-idempotent")
    return "frozen-idempotent";
  if (unsafeWrite) return "unsafe-write";
  if (
    method === "PUT" &&
    (/^wugan\/vault-v2\.json$/.test(key) ||
      /^wugan\/key-wrap-v2\.json$/.test(key))
  )
    return "unsafe-write";
  return "write";
}
function parseRetryAfterMs(err: RemoteError): number | undefined {
  const raw = err.headers["retry-after"];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, 10_000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, 10_000) : 0;
  }
  return undefined;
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
          ? policy === "append" || policy === "frozen-idempotent"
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
      const retryAfter =
        e instanceof RemoteError ? parseRetryAfterMs(e) : undefined;
      const waitMs =
        retryAfter !== undefined
          ? retryAfter
          : base * 2 ** attempt * (0.5 + Math.random());
      await delay(waitMs, signal);
    }
  }
}
