import {
  type Download,
  type Options,
  type PutOptions,
  RemoteError,
  type RemoteObject,
  type RemoteStore,
  retry,
} from "./store";

type Call = { method: keyof RemoteStore; key: string; startAfter?: string };
export class FakeRemoteStore implements RemoteStore {
  private objects = new Map<string, Download>();
  private revision = 0;
  supportsPutIfMatch?: boolean;
  readonly calls: Call[] = [];
  before?: (call: Call) => void;
  after?: (call: Call) => void;
  private execute<T>(
    call: Call,
    signal: AbortSignal | undefined,
    run: () => T
  ) {
    return retry(
      async () => {
        this.calls.push(call);
        this.before?.(call);
        const result = run();
        this.after?.(call);
        return result;
      },
      signal,
      0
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
      return { ...obj, body: obj.body.slice(0) };
    });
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
      this.objects.set(key, { ...meta, body: copy });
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
