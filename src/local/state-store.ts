import { parse } from "valibot";
import { normalizeSyncPath } from "../core/path";
import { BlobRef, ConflictEntry, Op, OutboxEntry } from "../core/schema";
import type { Seen } from "../core/vector";
import { type Bytes, decode, gunzip, gzip, utf8 } from "../crypto/bytes";
import type { Keys } from "../crypto/keys";

type FileRow = {
  path: string;
  foldPath: string;
  mtimeMs: number;
  blob: BlobRef;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};
type Pending = { opId: string; op: Op; retries: number; createdAtMs: number };
type Credentials = { accessKeyId: string; secretAccessKey: string };
type Batch = {
  deviceId?: string;
  snapshot?: { seen: Seen; createdAtMs: number };
  headEtags?: Record<string, string>;
  files?: Omit<FileRow, "foldPath">[];
  removeFiles?: string[];
  pending?: Pending[];
  removePending?: string[];
  outbox?: OutboxEntry[];
  removeOutbox?: number[];
  conflicts?: ConflictEntry[];
  removeConflicts?: string[];
  seen?: Seen;
  vaultId?: string;
};
type Cached = { blobId: string; bytes: Bytes; used: number };
type Lease = { owner: string; until: number };
const version = 2;
const stores = ["meta", "files", "pending", "outbox", "textBaseCache"];

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  let message = fallback;
  let name = "Error";
  if (typeof value === "object" && value !== null) {
    if ("message" in value && typeof value.message === "string")
      message = value.message;
    if ("name" in value && typeof value.name === "string") name = value.name;
  }
  const error = new Error(message);
  error.name = name;
  return error;
}
function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(toError(req.error, "IndexedDB request failed"));
  });
}
function write(
  db: IDBDatabase,
  names: string[],
  run: (tx: IDBTransaction) => void
) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(names, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
    try {
      run(tx);
    } catch (e) {
      tx.abort();
      reject(toError(e, "IndexedDB write failed"));
    }
  });
}
function upgrade(db: IDBDatabase, tx: IDBTransaction, old: number) {
  const meta =
    old === 0 ? db.createObjectStore("meta") : tx.objectStore("meta");
  if (old === 1) {
    const backup = meta.getAllKeys();
    backup.onsuccess = () => {
      for (const k of backup.result) {
        if (k === "keys" || k === "credentials") continue;
        const entry = meta.get(k) as IDBRequest<unknown>;
        entry.onsuccess = () => meta.put(entry.result, ["backup-v1", k]);
      }
      meta.put(version, "schemaVersion");
    };
  } else meta.put(version, "schemaVersion");
  for (const [name, keyPath] of Object.entries({
    files: "path",
    pending: "opId",
    outbox: "seq",
    textBaseCache: "blobId",
  })) {
    const store = db.objectStoreNames.contains(name)
      ? tx.objectStore(name)
      : db.createObjectStore(name, { keyPath });
    const index =
      name === "files"
        ? "foldPath"
        : name === "textBaseCache"
          ? "used"
          : undefined;
    if (index && !store.indexNames.contains(index))
      store.createIndex(index, index === "used" ? ["used", "size"] : index);
  }
}
export class StateStore {
  private readonly rows = new Map<string, FileRow>();
  private readonly conflictRows = new Map<string, ConflictEntry>();
  private volatileKeys?: Keys;
  private constructor(
    private db: IDBDatabase,
    private limit: number
  ) {}
  get files(): ReadonlyMap<string, FileRow> {
    return this.rows;
  }
  get conflicts(): ReadonlyMap<string, ConflictEntry> {
    return this.conflictRows;
  }
  getConflicts(): ConflictEntry[] {
    return [...this.conflictRows.values()].sort(
      (a, b) => b.detectedAtMs - a.detectedAtMs
    );
  }
  static async open(appId: string, limit = 32 * 1024 * 1024) {
    if (
      !appId.trim() ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 * 1024 * 1024
    )
      throw new Error("Invalid local store options");
    const req = indexedDB.open(`wugan-sync-${appId}`, version);
    req.onupgradeneeded = (e) => {
      if (req.transaction) upgrade(req.result, req.transaction, e.oldVersion);
    };
    const db = await request<IDBDatabase>(req);
    const store = new StateStore(db, limit);
    db.onversionchange = () => store.close();
    try {
      const files = await request<FileRow[]>(
        db.transaction("files").objectStore("files").getAll()
      );
      for (const row of files) store.rows.set(row.path, row);
      const savedConflicts = await request<unknown>(
        db.transaction("meta").objectStore("meta").get("conflicts")
      );
      if (Array.isArray(savedConflicts)) {
        for (const item of savedConflicts) {
          try {
            const entry = parse(ConflictEntry, item);
            store.conflictRows.set(entry.id, entry);
          } catch {}
        }
      }
      return store;
    } catch (e) {
      db.close();
      throw e;
    }
  }
  close() {
    this.volatileKeys = undefined;
    this.db.close();
  }
  async lease(owner: string, ttlMs: number, renew = false) {
    let acquired = false;
    await write(this.db, ["meta"], (tx) => {
      const meta = tx.objectStore("meta");
      const r = meta.get("syncLease") as IDBRequest<Lease | undefined>;
      r.onsuccess = () => {
        const current = r.result;
        if (renew && current?.owner !== owner) return;
        if (current && current.owner !== owner && current.until > Date.now())
          return;
        if (ttlMs === 0) {
          if (current?.owner === owner) meta.delete("syncLease");
          return;
        }
        meta.put({ owner, until: Date.now() + ttlMs }, "syncLease");
        acquired = true;
      };
    });
    return acquired;
  }
  private meta<T>(key: string): Promise<T | undefined> {
    return request(this.db.transaction("meta").objectStore("meta").get(key));
  }
  autoGC() {
    return this.meta<{ vaultId: string; checkedAt: number; digest?: string }>(
      "autoGC"
    );
  }
  setAutoGC(value?: { vaultId: string; checkedAt: number; digest?: string }) {
    return write(this.db, ["meta"], (tx) => {
      const meta = tx.objectStore("meta");
      if (value) meta.put(value, "autoGC");
      else meta.delete("autoGC");
    });
  }
  getSeen() {
    return this.meta<Seen>("seen");
  }
  lastSnapshot() {
    return this.meta<{ seen: Seen; createdAtMs: number }>("snapshot");
  }
  getHeadEtags() {
    return this.meta<Record<string, string>>("headEtags");
  }
  getVaultId() {
    return this.meta<string>("vaultId");
  }
  getCredentials() {
    return this.meta<Credentials>("credentials");
  }
  setCredentials(c: Credentials | null) {
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (c)
        m.put(
          { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
          "credentials"
        );
      else m.delete("credentials");
    });
  }
  async deviceId() {
    let id: string = "";
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      const r = m.get("deviceId") as IDBRequest<string | undefined>;
      r.onsuccess = () => {
        id = r.result ?? crypto.randomUUID();
        if (!r.result) m.put(id, "deviceId");
      };
    });
    return id;
  }
  async getKeys() {
    return this.volatileKeys ?? this.meta<Keys>("keys");
  }
  async lock() {
    this.volatileKeys = undefined;
    await write(this.db, ["meta"], (tx) =>
      tx.objectStore("meta").delete("keys")
    );
  }
  async setKeys(keys: Keys) {
    for (const key of [keys.contentKey, keys.metaKey]) {
      if (
        key.extractable !== false ||
        key.algorithm.name !== "AES-GCM" ||
        key.type !== "secret"
      )
        throw new Error("Expected non-extractable AES keys");
    }
    const pair = { contentKey: keys.contentKey, metaKey: keys.metaKey };
    try {
      await write(this.db, ["meta"], (tx) =>
        tx.objectStore("meta").put(pair, "keys")
      );
      this.volatileKeys = undefined;
      return "persistent";
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name !== "DataCloneError") throw e;
      await this.lock();
      this.volatileKeys = pair;
      return "memory";
    }
  }
  async pending(): Promise<Pending[]> {
    return request<Pending[]>(
      this.db.transaction("pending").objectStore("pending").getAll()
    );
  }
  async outbox(): Promise<OutboxEntry[]> {
    return request<OutboxEntry[]>(
      this.db.transaction("outbox").objectStore("outbox").getAll()
    );
  }
  async commit(batch: Batch) {
    const remove = (batch.removeFiles ?? []).map(
      (p) => normalizeSyncPath(p).path
    );
    const rows = (batch.files ?? []).map((f) => ({
      ...f,
      ...normalizeSyncPath(f.path),
      blob: parse(BlobRef, f.blob),
      lastCommit: { ...f.lastCommit },
    }));
    const touchConflicts =
      !!batch.conflicts?.length || !!batch.removeConflicts?.length;
    const nextConflicts = touchConflicts
      ? new Map(this.conflictRows)
      : undefined;
    if (nextConflicts) {
      for (const id of batch.removeConflicts ?? []) nextConflicts.delete(id);
      for (const entry of batch.conflicts ?? []) {
        const parsed = parse(ConflictEntry, {
          ...entry,
          path: normalizeSyncPath(entry.path).path,
        });
        nextConflicts.set(parsed.id, parsed);
      }
    }
    await write(this.db, stores.slice(0, 4), (tx) => {
      const files = tx.objectStore("files");
      for (const path of remove) files.delete(path);
      for (const row of rows) files.put(row);
      const pending = tx.objectStore("pending");
      for (const id of batch.removePending ?? []) pending.delete(id);
      for (const row of batch.pending ?? [])
        pending.put({ ...row, op: parse(Op, row.op) });
      const outbox = tx.objectStore("outbox");
      for (const id of batch.removeOutbox ?? []) outbox.delete(id);
      for (const row of batch.outbox ?? []) outbox.put(parse(OutboxEntry, row));
      const m = tx.objectStore("meta");
      if (batch.seen) m.put(batch.seen, "seen");
      if (batch.snapshot) m.put(batch.snapshot, "snapshot");
      if (batch.deviceId) m.put(batch.deviceId, "deviceId");
      if (batch.headEtags) m.put(batch.headEtags, "headEtags");
      if (batch.vaultId) m.put(batch.vaultId, "vaultId");
      if (nextConflicts) m.put([...nextConflicts.values()], "conflicts");
    });
    for (const path of remove) this.rows.delete(path);
    for (const row of rows) this.rows.set(row.path, row);
    if (nextConflicts) {
      this.conflictRows.clear();
      for (const [id, entry] of nextConflicts) this.conflictRows.set(id, entry);
    }
  }
  private touch(fn: (cache: IDBObjectStore, used: number) => void) {
    return write(this.db, ["textBaseCache", "meta"], (tx) => {
      const meta = tx.objectStore("meta");
      const counter = meta.get("cacheAccess") as IDBRequest<number | undefined>;
      counter.onsuccess = () => {
        const used = (counter.result ?? 0) + 1;
        meta.put(used, "cacheAccess");
        fn(tx.objectStore("textBaseCache"), used);
      };
    });
  }
  async cacheText(path: string, blobId: string, text: string) {
    if (!normalizeSyncPath(path).foldPath.endsWith(".md")) return;
    const bytes = await gzip(utf8(text));
    if (bytes.length > this.limit) return;
    await this.touch((cache, used) => {
      cache.put({ blobId, bytes, used, size: bytes.length });
      let total = 0;
      const r = cache.index("used").openKeyCursor(null, "prev");
      r.onsuccess = () => {
        const cursor = r.result;
        if (!cursor) return;
        total += (cursor.key as number[])[1];
        if (total > this.limit) cache.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
  }
  async readText(blobId: string) {
    const row = await request<Cached | undefined>(
      this.db
        .transaction("textBaseCache")
        .objectStore("textBaseCache")
        .get(blobId)
    );
    if (!row) return;
    await this.touch((cache, used) => cache.put({ ...row, used }));
    return decode(await gunzip(row.bytes));
  }
}
