import {
  type AppendResult,
  type Download,
  isStrongEtag,
  type Options,
  type PutOptions,
  type RangeGetOptions,
  type RangeGetResult,
  RemoteError,
  type RemoteObject,
  type RemoteStore,
  type RetryPolicy,
  retry,
} from "./store";

type Call = { method: keyof RemoteStore; key: string; startAfter?: string };
type Stored = Download & { appendable: boolean };
export type AppendArgs = {
  key: string;
  position: number;
  body: Uint8Array;
  contentType: string;
};
export class FakeRemoteStore implements RemoteStore {
  private objects = new Map<string, Stored>();
  private revision = 0;
  supportsPutIfMatch?: boolean;
  supportsAppendObject?: boolean;
  readonly calls: Call[] = [];
  before?: (call: Call) => void;
  after?: (call: Call) => void;
  appendInterceptor?: (
    args: AppendArgs,
    commit: () => AppendResult
  ) => AppendResult | Promise<AppendResult>;
  forceFullRange = false;
  private execute<T>(
    call: Call,
    signal: AbortSignal | undefined,
    run: () => T | Promise<T>,
    policy: RetryPolicy = "legacy"
  ) {
    return retry(
      async () => {
        this.calls.push(call);
        this.before?.(call);
        const result = await run();
        this.after?.(call);
        return result;
      },
      signal,
      0,
      policy
    );
  }
  list(
    key: string,
    {
      signal,
      startAfter = "",
      maxKeys,
    }: Options & { startAfter?: string; maxKeys?: number } = {}
  ) {
    return this.execute({ method: "list", key, startAfter }, signal, () =>
      [...this.objects.keys()]
        .filter((k) => k.startsWith(key) && k > startAfter)
        .sort()
        .slice(0, maxKeys)
        .map((k) => this.info(k) as RemoteObject)
    );
  }
  private info(key: string) {
    const obj = this.objects.get(key);
    if (!obj) return null;
    const { etag, size, modifiedAtMs } = obj;
    return { key, etag, size, modifiedAtMs };
  }
  head(key: string, signal?: AbortSignal) {
    return this.execute({ method: "head", key }, signal, () => this.info(key));
  }
  get(key: string, { signal, etag }: Options & { etag?: string } = {}) {
    return this.execute({ method: "get", key }, signal, () => {
      const obj = this.objects.get(key);
      if (!obj) return null;
      if (etag !== undefined && etag !== obj.etag) throw new RemoteError(412);
      const { appendable: _, ...rest } = obj;
      return { ...rest, body: rest.body.slice(0) };
    });
  }
  getRange(key: string, startByte: number, options: RangeGetOptions = {}) {
    if (!Number.isSafeInteger(startByte) || startByte < 0)
      return Promise.reject(new RangeError("Invalid range start"));
    return this.execute<RangeGetResult | null>(
      { method: "getRange", key },
      options.signal,
      () => {
        const obj = this.objects.get(key);
        if (!obj) return null;
        if (
          isStrongEtag(options.ifNoneMatch) &&
          options.ifNoneMatch === obj.etag
        ) {
          const nextAppendPosition = obj.appendable ? obj.size : undefined;
          return {
            status: 304,
            bytes: new Uint8Array(0),
            etag: obj.etag,
            rangeStart: startByte,
            rangeEnd: startByte - 1,
            ...(nextAppendPosition !== undefined
              ? { nextAppendPosition, totalSize: nextAppendPosition }
              : {}),
          };
        }
        const full = new Uint8Array(obj.body);
        const size = obj.size;
        if (this.forceFullRange || startByte >= size || size === 0)
          return {
            status: 200,
            bytes: full,
            etag: obj.etag,
            rangeStart: 0,
            rangeEnd: size - 1,
            totalSize: size,
          };
        return {
          status: 206,
          bytes: full.slice(startByte),
          etag: obj.etag,
          rangeStart: startByte,
          rangeEnd: size - 1,
          totalSize: size,
        };
      }
    );
  }
  appendObject(
    key: string,
    position: number,
    body: Uint8Array,
    contentType: string,
    options: Options = {}
  ) {
    if (!this.supportsAppendObject)
      return Promise.reject(new Error("AppendObject unsupported"));
    if (!Number.isSafeInteger(position) || position < 0)
      return Promise.reject(new RangeError("Invalid append position"));
    const bytes = new Uint8Array(body);
    return this.execute<AppendResult>(
      { method: "appendObject", key },
      options.signal,
      () => {
        const commit = (): AppendResult => {
          const existing = this.objects.get(key);
          if (existing && !existing.appendable)
            throw new RemoteError(409, "ObjectNotAppendable", {
              "x-oss-next-append-position": String(existing.size),
            });
          if ((existing?.size ?? 0) !== position)
            throw new RemoteError(409, "PositionNotEqualToLength", {
              "x-oss-next-append-position": String(existing?.size ?? 0),
            });
          const offset = existing?.size ?? 0;
          const merged = new Uint8Array(offset + bytes.byteLength);
          if (existing) merged.set(new Uint8Array(existing.body), 0);
          merged.set(bytes, offset);
          const meta = {
            key,
            size: merged.byteLength,
            modifiedAtMs: Date.now(),
            etag: `"${++this.revision}"`,
            appendable: true,
          };
          this.objects.set(key, { ...meta, body: merged.buffer });
          return { etag: meta.etag, nextAppendPosition: meta.size };
        };
        return this.appendInterceptor
          ? this.appendInterceptor(
              { key, position, body: bytes, contentType },
              commit
            )
          : commit();
      },
      "append"
    );
  }
  put(
    key: string,
    body: ArrayBuffer,
    _contentType: string,
    { signal, createOnly, ifMatch }: PutOptions = {}
  ) {
    const copy = body.slice(0);
    return this.execute({ method: "put", key }, signal, () => {
      if (createOnly && this.objects.has(key)) throw new RemoteError(412);
      if (ifMatch !== undefined && this.objects.get(key)?.etag !== ifMatch)
        throw new RemoteError(412);
      const meta = {
        key,
        size: copy.byteLength,
        modifiedAtMs: Date.now(),
        etag: `"${++this.revision}"`,
      };
      this.objects.set(key, { ...meta, body: copy, appendable: false });
      return { ...meta };
    });
  }
  delete(key: string, signal?: AbortSignal, etag?: string) {
    return this.execute({ method: "delete", key }, signal, () => {
      if (etag && this.objects.get(key)?.etag !== etag)
        throw new RemoteError(412);
      this.objects.delete(key);
    });
  }
}
