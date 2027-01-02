import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { normalizeSyncPath } from "../../src/core/path";
import type { BlobRef, ConflictEntry } from "../../src/core/schema";
import { type Bytes, decode, utf8 } from "../../src/crypto/bytes";
import type { Transport } from "../../src/remote/s3-store";
import type { RemoteStore } from "../../src/remote/store";
import { encodeBytesBase64 } from "../../src/sync/conflicts";

export type BenchFileRow = {
  path: string;
  foldPath: string;
  mtimeMs: number;
  blob: BlobRef;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};

type TransportResponse = Pick<
  RequestUrlResponse,
  "status" | "headers" | "arrayBuffer"
>;

export const DEFAULT_BENCH_SEED = 20270101;

// 1 Mulberry32 确定性伪随机数生成器，保证跨次运行数据可复现
export function mulberry32(seed = DEFAULT_BENCH_SEED): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deterministicHex64(prng: () => number): string {
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += Math.floor(prng() * 0x100000000)
      .toString(16)
      .padStart(8, "0");
  }
  return out;
}

export function jsonUtf8Bytes(value: unknown): number {
  return utf8(JSON.stringify(value)).byteLength;
}

export function base64EncodedLength(rawBytes: number): number {
  return 4 * Math.ceil(rawBytes / 3);
}

export function makeIncompressibleBytes(
  length: number,
  prng: () => number
): Bytes {
  const out = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i += 4) {
    const v = Math.floor(prng() * 0x100000000);
    out[i] = v & 0xff;
    if (i + 1 < length) out[i + 1] = (v >>> 8) & 0xff;
    if (i + 2 < length) out[i + 2] = (v >>> 16) & 0xff;
    if (i + 3 < length) out[i + 3] = (v >>> 24) & 0xff;
  }
  return out;
}

export function makeCompressibleBytes(length: number): Bytes {
  const line = utf8(
    "# 测试笔记段落\n这是一段可压缩的重复 Markdown 内容用于基准对照。\n"
  );
  const out = new Uint8Array(new ArrayBuffer(length));
  for (let offset = 0; offset < length; offset += line.byteLength) {
    const end = Math.min(offset + line.byteLength, length);
    out.set(line.subarray(0, end - offset), offset);
  }
  return out;
}

export type WireCounterSnapshot = {
  total: number;
  byMethod: Record<string, number>;
  byMethodStatus: Record<string, number>;
  sequence: string[];
  statuses429: number;
  statuses409: number;
  statuses404: number;
  statuses5xx: number;
  requestBytes: number;
  responseBytes: number;
};

export function createCountingTransport(inner: Transport) {
  let state: WireCounterSnapshot = emptyWireSnapshot();
  const send: Transport = async (req: RequestUrlParam) => {
    const method = (req.method ?? "GET").toUpperCase();
    const reqBytes =
      req.body instanceof ArrayBuffer
        ? req.body.byteLength
        : typeof req.body === "string"
          ? utf8(req.body).byteLength
          : 0;
    state.total += 1;
    state.byMethod[method] = (state.byMethod[method] ?? 0) + 1;
    state.requestBytes += reqBytes;
    const res = await inner(req);
    const key = `${method}:${res.status}`;
    state.byMethodStatus[key] = (state.byMethodStatus[key] ?? 0) + 1;
    state.sequence.push(key);
    state.responseBytes += res.arrayBuffer.byteLength;
    if (res.status === 429) state.statuses429 += 1;
    if (res.status === 409) state.statuses409 += 1;
    if (res.status === 404) state.statuses404 += 1;
    if (res.status >= 500) state.statuses5xx += 1;
    return res;
  };
  return {
    send,
    reset() {
      state = emptyWireSnapshot();
    },
    snapshot(): WireCounterSnapshot {
      return {
        ...state,
        byMethod: { ...state.byMethod },
        byMethodStatus: { ...state.byMethodStatus },
        sequence: [...state.sequence],
      };
    },
  };
}

function emptyWireSnapshot(): WireCounterSnapshot {
  return {
    total: 0,
    byMethod: {},
    byMethodStatus: {},
    sequence: [],
    statuses429: 0,
    statuses409: 0,
    statuses404: 0,
    statuses5xx: 0,
    requestBytes: 0,
    responseBytes: 0,
  };
}

export type LogicalCounterSnapshot = {
  list: number;
  head: number;
  get: number;
  put: number;
  delete: number;
  deleteMany: number;
  getRange: number;
  appendObject: number;
  bucketVersioning: number;
  probeBucketVersioning: number;
  downloadBytes: number;
  uploadBytes: number;
  rangeBytes: number;
};

function emptyLogicalSnapshot(): LogicalCounterSnapshot {
  return {
    list: 0,
    head: 0,
    get: 0,
    put: 0,
    delete: 0,
    deleteMany: 0,
    getRange: 0,
    appendObject: 0,
    bucketVersioning: 0,
    probeBucketVersioning: 0,
    downloadBytes: 0,
    uploadBytes: 0,
    rangeBytes: 0,
  };
}

export function createCountingRemote<T extends RemoteStore>(inner: T) {
  let state: LogicalCounterSnapshot = emptyLogicalSnapshot();
  const proxy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "list") {
        return async (...args: Parameters<RemoteStore["list"]>) => {
          state.list += 1;
          return target.list(...args);
        };
      }
      if (prop === "head") {
        return async (...args: Parameters<RemoteStore["head"]>) => {
          state.head += 1;
          return target.head(...args);
        };
      }
      if (prop === "get") {
        return async (...args: Parameters<RemoteStore["get"]>) => {
          state.get += 1;
          const res = await target.get(...args);
          if (res) state.downloadBytes += res.body.byteLength;
          return res;
        };
      }
      if (prop === "put") {
        return async (...args: Parameters<RemoteStore["put"]>) => {
          state.put += 1;
          state.uploadBytes += args[1].byteLength;
          return target.put(...args);
        };
      }
      if (prop === "delete") {
        return async (...args: Parameters<RemoteStore["delete"]>) => {
          state.delete += 1;
          return target.delete(...args);
        };
      }
      if (prop === "deleteMany" && typeof target.deleteMany === "function") {
        return async (
          ...args: Parameters<NonNullable<RemoteStore["deleteMany"]>>
        ) => {
          state.deleteMany += 1;
          return target.deleteMany?.(...args);
        };
      }
      if (prop === "getRange" && typeof target.getRange === "function") {
        return async (
          ...args: Parameters<NonNullable<RemoteStore["getRange"]>>
        ) => {
          state.getRange += 1;
          const res = await target.getRange?.(...args);
          if (res) state.rangeBytes += res.bytes.byteLength;
          return res;
        };
      }
      if (
        prop === "appendObject" &&
        typeof target.appendObject === "function"
      ) {
        return async (
          ...args: Parameters<NonNullable<RemoteStore["appendObject"]>>
        ) => {
          state.appendObject += 1;
          state.uploadBytes += args[2].byteLength;
          return target.appendObject?.(...args);
        };
      }
      if (
        prop === "bucketVersioning" &&
        typeof target.bucketVersioning === "function"
      ) {
        return async (
          ...args: Parameters<NonNullable<RemoteStore["bucketVersioning"]>>
        ) => {
          state.bucketVersioning += 1;
          return target.bucketVersioning?.(...args);
        };
      }
      if (
        prop === "probeBucketVersioning" &&
        typeof target.probeBucketVersioning === "function"
      ) {
        return async (
          ...args: Parameters<NonNullable<RemoteStore["probeBucketVersioning"]>>
        ) => {
          state.probeBucketVersioning += 1;
          return target.probeBucketVersioning?.(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    remote: proxy,
    reset() {
      state = emptyLogicalSnapshot();
    },
    snapshot(): LogicalCounterSnapshot {
      return { ...state };
    },
  };
}

export type IdbOpCounts = {
  transactions: number;
  storeOps: Record<string, Record<string, number>>;
  metaPutKeys: Record<string, number>;
  metaDeleteKeys: Record<string, number>;
};

export function createIdbCounter() {
  let state: IdbOpCounts = {
    transactions: 0,
    storeOps: {},
    metaPutKeys: {},
    metaDeleteKeys: {},
  };
  const bump = (store: string, op: string) => {
    let bucket = state.storeOps[store];
    if (!bucket) {
      bucket = {};
      state.storeOps[store] = bucket;
    }
    bucket[op] = (bucket[op] ?? 0) + 1;
  };
  const wrapStore = (name: string, store: IDBObjectStore): IDBObjectStore => {
    return new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return (value: unknown, key?: IDBValidKey) => {
            bump(name, "put");
            if (name === "meta" && typeof key === "string") {
              state.metaPutKeys[key] = (state.metaPutKeys[key] ?? 0) + 1;
            }
            return target.put(value, key);
          };
        }
        if (prop === "delete") {
          return (key: IDBValidKey | IDBKeyRange) => {
            bump(name, "delete");
            if (name === "meta" && typeof key === "string") {
              state.metaDeleteKeys[key] = (state.metaDeleteKeys[key] ?? 0) + 1;
            }
            return target.delete(key);
          };
        }
        if (prop === "clear") {
          return () => {
            bump(name, "clear");
            return target.clear();
          };
        }
        if (prop === "get") {
          return (key: IDBValidKey | IDBKeyRange) => {
            bump(name, "get");
            return target.get(key);
          };
        }
        if (prop === "getAll") {
          return (query?: IDBValidKey | IDBKeyRange | null, count?: number) => {
            bump(name, "getAll");
            return target.getAll(query, count);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const wrapDb = (db: IDBDatabase) => {
    const origTx = db.transaction.bind(db);
    db.transaction = ((
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions
    ) => {
      state.transactions += 1;
      const tx = origTx(storeNames, mode, options);
      const origObjectStore = tx.objectStore.bind(tx);
      tx.objectStore = (name: string) => wrapStore(name, origObjectStore(name));
      return tx;
    }) as IDBDatabase["transaction"];
  };
  return {
    // 2 仅在 open() 期间临时包裹 indexedDB.open，将计数挂到单个 IDBDatabase 实例
    async openWithCounter<T>(fn: () => Promise<T>): Promise<T> {
      const origOpen = indexedDB.open.bind(indexedDB);
      const wrappedOpen: typeof indexedDB.open = (
        name: string,
        version?: number
      ) => {
        const req = origOpen(name, version);
        const attach = () => {
          if (req.result) wrapDb(req.result);
        };
        req.addEventListener("success", attach, { once: true });
        return req;
      };
      indexedDB.open = wrappedOpen;
      try {
        return await fn();
      } finally {
        indexedDB.open = origOpen;
      }
    },
    reset() {
      state = {
        transactions: 0,
        storeOps: {},
        metaPutKeys: {},
        metaDeleteKeys: {},
      };
    },
    snapshot(): IdbOpCounts {
      return {
        transactions: state.transactions,
        storeOps: Object.fromEntries(
          Object.entries(state.storeOps).map(([k, v]) => [k, { ...v }])
        ),
        metaPutKeys: { ...state.metaPutKeys },
        metaDeleteKeys: { ...state.metaDeleteKeys },
      };
    },
  };
}

export function createFileRows(
  count: number,
  prng: () => number,
  options: { collisionRate?: number; maxDepth?: number } = {}
): BenchFileRow[] {
  const collisionRate = options.collisionRate ?? 0.001;
  const maxDepth = options.maxDepth ?? 3;
  const rows: BenchFileRow[] = [];
  const used = new Set<string>();
  const folders = Math.max(4, Math.min(200, Math.floor(count / 25)));
  const collisionPairs: string[] = [];

  for (let i = 0; i < count; i++) {
    const depth = 1 + Math.floor(prng() * maxDepth);
    const segs: string[] = [];
    for (let d = 0; d < depth; d++) {
      segs.push(`dir-${(i + d * 17) % folders}`);
    }
    let path: string;
    if (collisionPairs.length && prng() < collisionRate) {
      const base = collisionPairs[Math.floor(prng() * collisionPairs.length)];
      const variant = `${base.slice(0, -3).toUpperCase()}-${i}.md`;
      path = variant;
      // 3 仅制造大小写折叠碰撞（同名不同大小写）
      const twin = `${base.replace(/\.md$/i, "")}.MD`;
      if (!used.has(twin)) path = twin;
    } else {
      path = `${segs.join("/")}/note-${String(i).padStart(6, "0")}.md`;
    }
    if (used.has(path)) {
      path = `${segs.join("/")}/note-${String(i).padStart(6, "0")}-dup.md`;
    }
    used.add(path);
    if (i % 10 === 0) collisionPairs.push(path);
    const norm = normalizeSyncPath(path);
    const plainSize = 512 + Math.floor(prng() * 8192);
    const blob: BlobRef = {
      kind: "single",
      blobId: deterministicHex64(prng),
      plainSha256: deterministicHex64(prng),
      plainSize,
      cipherSize: plainSize + 34,
    };
    rows.push({
      path: norm.path,
      foldPath: norm.foldPath,
      mtimeMs: 1700000000000 + i * 1000,
      blob,
      lastCommit: { deviceId: "dev-bench", seq: i + 1 },
    });
  }
  return rows;
}

export function createConflictEntry(
  id: string,
  path: string,
  inlineBytes: Bytes,
  prng: () => number
): ConflictEntry {
  const norm = normalizeSyncPath(path);
  return {
    id,
    path: norm.path,
    kind: "rename-target",
    mode: "local-held",
    current: {
      inlineBase64: encodeBytesBase64(inlineBytes),
      deviceId: "dev-local",
      createdAtMs: 1700000000000,
      plainSha256: deterministicHex64(prng),
      plainSize: inlineBytes.byteLength,
    },
    other: {
      blob: {
        kind: "single",
        blobId: deterministicHex64(prng),
        plainSha256: deterministicHex64(prng),
        plainSize: 1024,
        cipherSize: 1058,
      },
      deviceId: "dev-remote",
      seq: 1,
      createdAtMs: 1700000001000,
      plainSha256: deterministicHex64(prng),
      plainSize: 1024,
    },
    detectedAtMs: 1700000002000,
  };
}

export type InMemoryWebDavOptions = {
  root?: string;
  delayMs?: number;
  maxConcurrentBefore429?: number;
  retryAfterSeconds?: number;
  truncatePut?: boolean;
};

export function createInMemoryWebDavTransport(
  options: InMemoryWebDavOptions = {}
) {
  const rootPrefix = options.root
    ? `/${options.root.replace(/^\/+|\/+$/g, "")}`
    : "";
  const dirs = new Set<string>(["/"]);
  if (rootPrefix) {
    const parts = rootPrefix.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur += `/${p}`;
      dirs.add(`${cur}/`);
    }
  }
  const files = new Map<
    string,
    { body: Bytes; etag: string; modifiedAt: string }
  >();
  let rev = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let rateLimitHits = 0;

  const normalizePathname = (urlStr: string) => {
    const pathname = decodeURIComponent(new URL(urlStr).pathname);
    return pathname.startsWith("/") ? pathname : `/${pathname}`;
  };
  const parentDir = (p: string) => {
    const clean = p.replace(/\/+$/, "");
    const idx = clean.lastIndexOf("/");
    return idx <= 0 ? "/" : `${clean.slice(0, idx)}/`;
  };
  const makeResponse = (
    status: number,
    body: Bytes | string = "",
    headers: Record<string, string> = {}
  ): TransportResponse => {
    const bytes = typeof body === "string" ? utf8(body) : body;
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    return { status, headers, arrayBuffer: buf };
  };
  const sleep = async (ms: number) => {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };
  const xmlEscape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const transport: Transport = async (req) => {
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    try {
      await sleep(options.delayMs ?? 0);
      if (
        options.maxConcurrentBefore429 &&
        inFlight > options.maxConcurrentBefore429
      ) {
        rateLimitHits += 1;
        return makeResponse(429, "Too Many Requests", {
          "retry-after": String(options.retryAfterSeconds ?? 1),
        });
      }
      const method = (req.method ?? "GET").toUpperCase();
      const rawPath = normalizePathname(req.url);
      if (method === "PROPFIND") {
        const dirPath = rawPath.endsWith("/") ? rawPath : `${rawPath}/`;
        if (!dirs.has(dirPath)) return makeResponse(404);
        const items: string[] = [];
        const addItem = (
          href: string,
          isDir: boolean,
          etag?: string,
          len?: number,
          date?: string
        ) => {
          items.push(
            `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop><d:resourcetype>${isDir ? "<d:collection/>" : ""}</d:resourcetype>${isDir ? "" : `<d:getetag>${xmlEscape(etag ?? "")}</d:getetag><d:getcontentlength>${len ?? 0}</d:getcontentlength><d:getlastmodified>${date ?? ""}</d:getlastmodified>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        };
        addItem(dirPath, true);
        for (const d of dirs) {
          if (d !== dirPath && parentDir(d) === dirPath) addItem(d, true);
        }
        for (const [f, meta] of files) {
          if (parentDir(f) === dirPath) {
            addItem(f, false, meta.etag, meta.body.byteLength, meta.modifiedAt);
          }
        }
        return makeResponse(
          207,
          `<d:multistatus xmlns:d="DAV:">${items.join("")}</d:multistatus>`,
          { "content-type": "application/xml" }
        );
      }
      if (method === "MKCOL") {
        const dirPath = rawPath.endsWith("/") ? rawPath : `${rawPath}/`;
        if (dirs.has(dirPath)) return makeResponse(405);
        if (!dirs.has(parentDir(dirPath))) return makeResponse(409);
        dirs.add(dirPath);
        return makeResponse(201);
      }
      if (method === "PUT") {
        const parent = parentDir(rawPath);
        if (!dirs.has(parent)) return makeResponse(409);
        const incoming =
          req.body instanceof ArrayBuffer
            ? new Uint8Array(req.body.slice(0))
            : typeof req.body === "string"
              ? utf8(req.body)
              : new Uint8Array(0);
        const stored =
          options.truncatePut && incoming.byteLength > 0
            ? incoming.subarray(0, incoming.byteLength - 1)
            : incoming;
        rev += 1;
        const etag = `"etag-${rev}"`;
        files.set(rawPath, {
          body: stored,
          etag,
          modifiedAt: "Fri, 01 Jan 2027 00:00:00 GMT",
        });
        return makeResponse(201, "", { etag });
      }
      if (method === "HEAD") {
        const meta = files.get(rawPath);
        if (!meta) return makeResponse(404);
        return makeResponse(200, "", {
          etag: meta.etag,
          "content-length": String(meta.body.byteLength),
          "last-modified": meta.modifiedAt,
        });
      }
      if (method === "GET") {
        const meta = files.get(rawPath);
        if (!meta) return makeResponse(404);
        return makeResponse(200, meta.body, {
          etag: meta.etag,
          "content-length": String(meta.body.byteLength),
          "last-modified": meta.modifiedAt,
        });
      }
      if (method === "DELETE") {
        files.delete(rawPath);
        return makeResponse(204);
      }
      return makeResponse(405);
    } finally {
      inFlight -= 1;
    }
  };

  return {
    transport,
    seedFile(key: string, body: Bytes | string = "x") {
      const clean = key.replace(/^\/+/, "");
      const fullPath = `${rootPrefix}/${clean}`;
      const parts = fullPath.split("/").filter(Boolean);
      let cur = "";
      for (let i = 0; i < parts.length - 1; i++) {
        cur += `/${parts[i]}`;
        dirs.add(`${cur}/`);
      }
      rev += 1;
      const bytes = typeof body === "string" ? utf8(body) : body;
      files.set(fullPath, {
        body: bytes,
        etag: `"seed-${rev}"`,
        modifiedAt: "Fri, 01 Jan 2027 00:00:00 GMT",
      });
    },
    seedDirectoryTree(dirCount: number, filesPerDir: number, deep = false) {
      for (let d = 0; d < dirCount; d++) {
        const dirPath = deep
          ? `wugan/blobs/chain-${Math.floor(d / 10)}/l${d % 10}`
          : `wugan/blobs/b-${String(d).padStart(4, "0")}`;
        for (let f = 0; f < filesPerDir; f++) {
          this.seedFile(`${dirPath}/obj-${String(f).padStart(3, "0")}`, "v");
        }
      }
    },
    getText(key: string) {
      const fullPath = `${rootPrefix}/${key.replace(/^\/+/, "")}`;
      const meta = files.get(fullPath);
      return meta ? decode(meta.body) : null;
    },
    stats() {
      return {
        dirs: dirs.size,
        files: files.size,
        peakInFlight,
        rateLimitHits,
      };
    },
    resetStats() {
      peakInFlight = 0;
      rateLimitHits = 0;
    },
  };
}

export type SampleSummary = {
  n: number;
  median: number;
  min: number;
  max: number;
  mad: number;
  iqr: number;
  p95?: number;
  p99?: number;
};

function quantile(sorted: number[], p: number): number {
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function summarizeSamples(samples: number[]): SampleSummary {
  if (!samples.length) {
    return { n: 0, median: 0, min: 0, max: 0, mad: 0, iqr: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const absDevs = sorted.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  const mad = quantile(absDevs, 0.5);
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
  const out: SampleSummary = {
    n: sorted.length,
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mad,
    iqr,
  };
  // 4 样本量门禁：仅在足够独立观测下输出尾分位，避免误导
  if (sorted.length >= 40) out.p95 = quantile(sorted, 0.95);
  if (sorted.length >= 200) out.p99 = quantile(sorted, 0.99);
  return out;
}

export function fitLogLogSlope(points: { n: number; y: number }[]): number {
  const valid = points.filter((p) => p.n > 0 && p.y > 0);
  if (valid.length < 2) return 0;
  const xs = valid.map((p) => Math.log(p.n));
  const ys = valid.map((p) => Math.log(p.y));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx;
    num += dx * (ys[i] - my);
    den += dx * dx;
  }
  return den === 0 ? 0 : num / den;
}
