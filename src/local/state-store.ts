import { parse } from "valibot";
import {
  ACTIVITY_LOG_LIMIT,
  type ActivityEntry,
  parseActivityLog,
  trimActivityEntry,
} from "../core/activity";
import {
  type AttachmentState,
  cloneAttachmentState,
  emptyAttachmentState,
  isAttachmentStateEmpty,
  normalizeAttachmentState,
} from "../core/attachments";
import {
  DIAGNOSTIC_LOG_LIMIT,
  type DiagnosticEvent,
  parseDiagnosticLog,
  sanitizeDiagnosticEvent,
} from "../core/diagnostics";
import { normalizeSyncPath } from "../core/path";
import {
  BlobRef,
  ConflictEntry,
  type DeviceHead,
  Op,
  OutboxEntry,
} from "../core/schema";
import type { Seen } from "../core/vector";
import {
  type Bytes,
  decode,
  gunzip,
  gzip,
  random,
  randomUUID,
  sha256,
  utf8,
} from "../crypto/bytes";
import type { Keys } from "../crypto/keys";
import type { RetainedUnrecoveredRecord } from "../sync/epoch-join-guard";

export type SecretStore = {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
};

type FileRow = {
  path: string;
  foldPath: string;
  mtimeMs: number;
  blob: BlobRef;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};
type Pending = { opId: string; op: Op; retries: number; createdAtMs: number };
type Credentials = { accessKeyId: string; secretAccessKey: string };
type EncryptedCredentials = { v: 1; iv: Bytes; data: Bytes };
export type SalvageState = { affected: string[]; oldSeqs: number[] };
export type OssRiskAck = { version: 1; atMs: number };
export type OssUnknownVersioningAck = {
  version: 1;
  atMs: number;
  target: string;
};
export type LastSyncRecord = { atMs: number; pushed: number; pulled: number };
export type ScopeSkippedEntry = {
  materializedSha256: string | null;
  kind?: "put" | "delete" | "rename-source" | "rename-target";
  target?: string;
};
export type ScopeSkipped = Record<string, ScopeSkippedEntry>;
export type HeadLogCacheEntry = {
  gen: number;
  offset: number;
  etag: string;
  head: DeviceHead;
};
export type HeadLogCache = Record<string, HeadLogCacheEntry>;

export type V2VaultPin = {
  version: 1;
  vaultId: string;
  genesisSha256: string;
  minKeyVersion: number;
  effectiveWrapSha256: string;
  wrapHistory?: Record<string, string>;
  epoch?: number;
  epochId?: string;
  epochStartKeyVersion?: number;
  epochStartMac?: string;
  rootRecordSha256?: string;
  chainHistory?: Record<string, string>;
};

export type AdmissionCursorMeta = {
  offset: number;
  lastLineSha256: string;
  bootstrapLineSha256: string;
  epochKey?: string;
};
export type AdmissionCursorPut = {
  mapKey: string;
  cursor: AdmissionCursorMeta;
};
export type EpochReadyForSync = {
  vaultId: string;
  epoch: number;
  epochId: string;
  rootRecordSha256: string;
};
export const EPOCH_LOCAL_SOURCE_META_KEY = "epochLocalSourceV1" as const;
export type EpochLocalSource = {
  v: 1;
  vaultId: string;
  genesisSha256: string;
  epoch: number;
  epochId: string | null;
  rootRecordSha256: string | null;
  deviceId: string | null;
  recordedAtMs: number;
};
export function isEpochLocalSource(v: unknown): v is EpochLocalSource {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Partial<EpochLocalSource>;
  return (
    o.v === 1 &&
    typeof o.vaultId === "string" &&
    typeof o.genesisSha256 === "string" &&
    typeof o.epoch === "number" &&
    Number.isSafeInteger(o.epoch) &&
    o.epoch >= 1 &&
    (o.epochId === null || typeof o.epochId === "string") &&
    (o.rootRecordSha256 === null || typeof o.rootRecordSha256 === "string") &&
    (o.deviceId === null || typeof o.deviceId === "string") &&
    typeof o.recordedAtMs === "number"
  );
}

// 游标 map 单调合并：offset 只增不减；同 offset 链哈希冲突或 bootstrap 哈希不符直接拒绝
export function mergeAdmissionCursorMaps(
  current: unknown,
  put: AdmissionCursorPut
): Record<string, AdmissionCursorMeta> {
  const base: Record<string, AdmissionCursorMeta> =
    current && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, AdmissionCursorMeta>) }
      : {};
  const prev = base[put.mapKey];
  if (!prev) {
    base[put.mapKey] = { ...put.cursor };
    return base;
  }
  if (prev.bootstrapLineSha256 !== put.cursor.bootstrapLineSha256)
    throw new Error("admission 游标 bootstrap 链起点哈希冲突");
  if (put.cursor.offset > prev.offset) {
    base[put.mapKey] = { ...put.cursor };
  } else if (
    put.cursor.offset === prev.offset &&
    prev.lastLineSha256 !== put.cursor.lastLineSha256
  ) {
    throw new Error("admission 游标同 offset 尾部哈希不一致");
  }
  return base;
}
function applyCursorMergeInTx(m: IDBObjectStore, put: AdmissionCursorPut) {
  const req = m.get("admissionCursors") as IDBRequest<unknown>;
  req.onsuccess = () => {
    m.put(mergeAdmissionCursorMaps(req.result, put), "admissionCursors");
  };
}
export type V2InitDraft = {
  vaultId: string;
  genesisJson: string;
  secretKeyEncoded: string;
  recoveryKeyEncoded: string | null;
  targetKey?: string;
};

function sameWrapHistory(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
) {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => kb[i] === k && a?.[k] === b?.[k]);
}

function samePinSnapshot(a: V2VaultPin | undefined, b: V2VaultPin | undefined) {
  if (!a || !b) return a === b;
  return (
    a.vaultId === b.vaultId &&
    a.genesisSha256 === b.genesisSha256 &&
    a.minKeyVersion === b.minKeyVersion &&
    a.effectiveWrapSha256 === b.effectiveWrapSha256 &&
    sameWrapHistory(a.wrapHistory, b.wrapHistory) &&
    a.epoch === b.epoch &&
    a.epochId === b.epochId &&
    a.epochStartKeyVersion === b.epochStartKeyVersion &&
    a.epochStartMac === b.epochStartMac &&
    a.rootRecordSha256 === b.rootRecordSha256 &&
    sameWrapHistory(a.chainHistory, b.chainHistory)
  );
}

export function isV2VaultPin(value: unknown): value is V2VaultPin {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const baseOk =
    r.version === 1 &&
    typeof r.vaultId === "string" &&
    typeof r.genesisSha256 === "string" &&
    typeof r.minKeyVersion === "number" &&
    Number.isSafeInteger(r.minKeyVersion) &&
    r.minKeyVersion >= 1 &&
    typeof r.effectiveWrapSha256 === "string";
  if (!baseOk) return false;
  const strMapOk = (val: unknown) =>
    val === undefined ||
    (typeof val === "object" &&
      val !== null &&
      !Array.isArray(val) &&
      Object.entries(val as Record<string, unknown>).every(
        ([k, v]) => /^\d+$/.test(k) && typeof v === "string"
      ));
  if (!strMapOk(r.wrapHistory) || !strMapOk(r.chainHistory)) return false;
  if (
    r.epoch !== undefined &&
    (typeof r.epoch !== "number" ||
      !Number.isSafeInteger(r.epoch) ||
      r.epoch < 1)
  )
    return false;
  if (r.epochId !== undefined && typeof r.epochId !== "string") return false;
  if (
    r.epochStartKeyVersion !== undefined &&
    (typeof r.epochStartKeyVersion !== "number" ||
      !Number.isSafeInteger(r.epochStartKeyVersion))
  )
    return false;
  if (r.epochStartMac !== undefined && typeof r.epochStartMac !== "string")
    return false;
  if (
    r.rootRecordSha256 !== undefined &&
    typeof r.rootRecordSha256 !== "string"
  )
    return false;
  return true;
}

export type RetainedFinalizePlan = {
  frontier: Record<string, number>;
  target: {
    blob: BlobRef;
    mtimeMs: number;
    lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
  } | null;
  beforeSha256: string | null;
  targetSha256: string | null;
  done: boolean;
};
export type PendingResolution = {
  entryId: string;
  phase: "prepared" | "copying" | "copy-pushed" | "pushing";
  path: string;
  nextBytes: Bytes;
  diskSha256: string | null;
  mainSha256: string;
  // 9-14 显式人工裁决删除意图：无内容可提交时以删除操作解除 held
  mainDeleted?: boolean;
  retainedPath?: string;
  copyPath?: string;
  copyBytes?: Bytes;
  copySha256?: string;
  now: number;
  copySeq?: number;
  mainSeq?: number;
  // 11-8 人工裁决恢复凭据：基线快照、精确提交哈希与已确认记录身份/摘要
  plannedBaseSha256?: string | null;
  mainCommitSha256?: string;
  confirmedRetained?: { key: string; digest: string }[];
  // 12-1 保全裁决只能按持久化选择恢复，且物化计划必须先于写盘持久化
  actionKey?: string;
  retainedAction?: "keep-local" | "take-remote";
  retainedEpochId?: string;
  retainedFinalize?: RetainedFinalizePlan;
  // 13-2 采用当前认证云端状态（含已删除）：授权前像与物化计划，不发布复活提交
  remoteLatest?: true;
  fileOverwrite?: true;
  remoteFinalize?: RetainedFinalizePlan;
  // 14-3 互斥持久化授权类型：历史动作裁决、保全裁决与采用云端最新不可相互恢复
  authorizationKind?: "history" | "retained" | "remote-latest";
  // 14-4 多并发 tip 冲突时，采用最新须先持久化并发布覆盖全部 tips 的认证裁决提交
  remoteResolutionCommit?: {
    frontier?: Seen;
    done: boolean;
    seq?: number;
    commitSha256?: string;
    targetSha256: string | null;
  };
};
export const PULL_PLAN = "admissionPullPlanV1";
export const PULL_CURSOR = "admissionPullCursorV1";
type Batch = {
  deviceId?: string;
  snapshot?: { seen: Seen; createdAtMs: number };
  headEtags?: Record<string, string>;
  headLogCache?: HeadLogCache;
  ossHeadLogMigrated?: boolean;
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
  salvage?: SalvageState | null;
  bulkRestore?: string[] | null;
  resolution?: PendingResolution | null;
  scopeSkipped?: ScopeSkipped;
  attachmentState?: AttachmentState;
  metaPut?: Record<string, unknown>;
  metaDelete?: string[];
  admissionCursorPut?: AdmissionCursorPut;
  replaceFiles?: boolean;
  clearTextBaseCache?: boolean;
};
const RETAINED_META_KEY = "retainedUnrecoveredConflicts";
function parseRetainedRows(v: unknown): RetainedUnrecoveredRecord[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (x): x is RetainedUnrecoveredRecord =>
      !!x &&
      typeof x === "object" &&
      typeof (x as { path?: unknown }).path === "string"
  );
}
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
function parseCredentials(value: unknown): Credentials | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.accessKeyId !== "string" ||
    typeof record.secretAccessKey !== "string"
  )
    return undefined;
  return {
    accessKeyId: record.accessKeyId,
    secretAccessKey: record.secretAccessKey,
  };
}
function asBytes(value: unknown): Bytes | undefined {
  if (!(value instanceof Uint8Array)) return undefined;
  return new Uint8Array(value);
}
function parseEncryptedCredentials(
  value: unknown
): EncryptedCredentials | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  const iv = asBytes(record.iv);
  const data = asBytes(record.data);
  if (!iv || !data || iv.length !== 12 || data.length < 16) return undefined;
  return { v: 1, iv, data };
}
function isAesKey(value: unknown): value is CryptoKey {
  if (typeof value !== "object" || value === null) return false;
  const key = value as Partial<CryptoKey>;
  return (
    key.extractable === false &&
    key.type === "secret" &&
    key.algorithm?.name === "AES-GCM"
  );
}
function clearBlockReason(key: string, value: unknown): string | undefined {
  if ((key === PULL_PLAN || key === PULL_CURSOR) && value != null)
    return "存在未完成的拉取物化计划，请先恢复未完成的拉取物化后再重置或解绑";
  if (key === "epochJoinMarker" && value != null)
    return "存在未完成的纪元加入事务，必须先完成迁移或按其恢复流程处理后再重置或解绑";
  if (key === "epochFreshInitMarker" && value != null)
    return "存在未完成的新纪元空库初始化事务，必须先完成恢复后再重置或解绑";
  if (key === "epochCutoverGuard" && value != null)
    return "密钥撤销处于不可逆提交阶段，禁止清除本地状态";
  if ((key === "resolution" || key === "salvage") && value != null)
    return "存在未完成的冲突解决或数据恢复事务，请先完成同步恢复后再重置或解绑";
  if (key === "bulkRestore" && Array.isArray(value) && value.length)
    return "存在未完成的批量恢复，请先完成恢复后再重置或解绑";
  if (key === "conflicts" && Array.isArray(value) && value.length)
    return "存在未解决的冲突记录，可能保存着未上传的唯一版本；请先在冲突收件箱处理后再重置或解绑";
}
async function secretId(appId: string) {
  return `wugan-sync-${(await sha256(utf8(appId))).slice(0, 16)}-creds`;
}
async function v2SecretStoreId(appId: string) {
  return `wugan-sync-${(await sha256(utf8(appId))).slice(0, 16)}-v2sk`;
}
function credAad(appId: string) {
  return utf8(`wugan-cred-v1:${appId}`);
}
function upgrade(db: IDBDatabase, tx: IDBTransaction, old: number) {
  const meta =
    old === 0 ? db.createObjectStore("meta") : tx.objectStore("meta");
  if (old === 0) meta.put("strict-v1", "snapshotGuard");
  if (old === 1) {
    const backup = meta.getAllKeys();
    backup.onsuccess = () => {
      for (const k of backup.result) {
        if (
          k === "keys" ||
          k === "credentials" ||
          k === "credKey" ||
          k === "v2SecretKeyBox" ||
          k === "v2SkKey" ||
          k === "pendingV2InitBox"
        )
          continue;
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
export class V2PinConcurrentUpdateError extends Error {
  constructor() {
    super("钉扎状态在并发期间已被更新，请重新校验后重试");
    this.name = "V2PinConcurrentUpdateError";
  }
}

export class StateStore {
  private readonly rows = new Map<string, FileRow>();
  private readonly rowsByFoldPath = new Map<string, Set<string>>();
  private readonly conflictRows = new Map<string, ConflictEntry>();
  private retainedRows: RetainedUnrecoveredRecord[] = [];
  private attachmentStateCache: AttachmentState = emptyAttachmentState();
  private volatileKeys?: Keys;
  private volatileV2SecretKey?: {
    vaultId: string;
    genesisSha256: string;
    encoded: string;
  };
  private volatileDraft?: V2InitDraft;
  private volatileV2AuthKey?: CryptoKey;
  private v2SkKeyResolved?: CryptoKey;
  private volatileCredentials?: Credentials;
  private constructor(
    private db: IDBDatabase,
    private limit: number,
    private appId: string,
    private secrets?: SecretStore
  ) {}
  get files(): ReadonlyMap<string, FileRow> {
    return this.rows;
  }
  findByFoldPath(foldPath: string): FileRow | undefined {
    const paths = this.rowsByFoldPath.get(foldPath.toLowerCase());
    if (!paths) return undefined;
    for (const path of paths) {
      const row = this.rows.get(path);
      if (row) return row;
    }
    return undefined;
  }
  private setRow(row: FileRow) {
    const prev = this.rows.get(row.path);
    if (prev && prev.foldPath !== row.foldPath) {
      const oldSet = this.rowsByFoldPath.get(prev.foldPath);
      if (oldSet) {
        oldSet.delete(row.path);
        if (!oldSet.size) this.rowsByFoldPath.delete(prev.foldPath);
      }
    }
    this.rows.set(row.path, row);
    let set = this.rowsByFoldPath.get(row.foldPath);
    if (!set) {
      set = new Set();
      this.rowsByFoldPath.set(row.foldPath, set);
    }
    set.add(row.path);
  }
  private deleteRow(path: string) {
    const prev = this.rows.get(path);
    if (!prev) return;
    this.rows.delete(path);
    const set = this.rowsByFoldPath.get(prev.foldPath);
    if (set) {
      set.delete(path);
      if (!set.size) this.rowsByFoldPath.delete(prev.foldPath);
    }
  }
  private clearRows() {
    this.rows.clear();
    this.rowsByFoldPath.clear();
  }
  get conflicts(): ReadonlyMap<string, ConflictEntry> {
    return this.conflictRows;
  }
  getConflicts(): ConflictEntry[] {
    return [...this.conflictRows.values()].sort(
      (a, b) => b.detectedAtMs - a.detectedAtMs
    );
  }
  getRetainedUnrecovered(): RetainedUnrecoveredRecord[] {
    return [...this.retainedRows];
  }
  static async open(
    appId: string,
    limit = 32 * 1024 * 1024,
    secrets?: SecretStore
  ) {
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
    const store = new StateStore(db, limit, appId, secrets);
    db.onversionchange = () => store.close();
    try {
      const files = await request<FileRow[]>(
        db.transaction("files").objectStore("files").getAll()
      );
      for (const row of files) store.setRow(row);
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
      const savedRetained = await request<unknown>(
        db.transaction("meta").objectStore("meta").get(RETAINED_META_KEY)
      );
      store.retainedRows = parseRetainedRows(savedRetained);
      const savedAttachmentState = await request<unknown>(
        db.transaction("meta").objectStore("meta").get("attachmentState")
      );
      store.attachmentStateCache =
        normalizeAttachmentState(savedAttachmentState);
      return store;
    } catch (e) {
      db.close();
      throw e;
    }
  }
  close() {
    this.volatileKeys = undefined;
    this.volatileCredentials = undefined;
    this.volatileV2AuthKey = undefined;
    this.volatileV2SecretKey = undefined;
    this.volatileDraft = undefined;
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
  get vaultAppId(): string {
    return this.appId;
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return this.meta<T>(key);
  }
  async compareAndSwapMeta<T, R>(
    key: string,
    mutate: (current: T | undefined) => {
      put?: T;
      delete?: boolean;
      result: R;
    }
  ): Promise<R> {
    let outcome!: R;
    let decided = false;
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction("meta", "readwrite");
      const store = tx.objectStore("meta");
      const req = store.get(key);
      let mutateErr: unknown;
      req.onsuccess = () => {
        try {
          const decision = mutate(req.result as T | undefined);
          outcome = decision.result;
          decided = true;
          if (decision.delete) store.delete(key);
          else if ("put" in decision && decision.put !== undefined)
            store.put(decision.put, key);
        } catch (err) {
          mutateErr = err;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(mutateErr ?? tx.error ?? new Error("Transaction aborted"));
      tx.onerror = () =>
        reject(mutateErr ?? tx.error ?? new Error("IndexedDB write failed"));
    });
    if (!decided) throw new Error("IndexedDB CAS transaction did not complete");
    return outcome;
  }
  async getAdmissionCursors(): Promise<Record<string, AdmissionCursorMeta>> {
    const raw = await this.meta<unknown>("admissionCursors");
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, AdmissionCursorMeta>)
      : {};
  }
  updateAdmissionCursor(put: AdmissionCursorPut): Promise<void> {
    return write(this.db, ["meta"], (tx) => {
      applyCursorMergeInTx(tx.objectStore("meta"), put);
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
  getHeadLogCache() {
    return this.meta<HeadLogCache>("headLogCache");
  }
  updateHeadLogCache(deviceId: string, entry: HeadLogCacheEntry) {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction("meta", "readwrite");
      const store = tx.objectStore("meta");
      const req = store.get("headLogCache");
      req.onsuccess = () => {
        const current = (req.result as HeadLogCache | undefined) ?? {};
        store.put({ ...current, [deviceId]: entry }, "headLogCache");
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
      tx.onerror = () =>
        reject(tx.error ?? new Error("IndexedDB write failed"));
    });
  }
  async isOssHeadLogMigrated() {
    return (await this.meta<boolean>("ossHeadLogMigrated")) === true;
  }
  getVaultId() {
    return this.meta<string>("vaultId");
  }
  async getOssRiskAck(): Promise<OssRiskAck | undefined> {
    const raw = await this.meta<unknown>("ossRiskAck");
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (
      record.version !== 1 ||
      typeof record.atMs !== "number" ||
      !Number.isFinite(record.atMs)
    )
      return;
    return { version: 1, atMs: record.atMs };
  }
  setOssRiskAck() {
    const ack: OssRiskAck = { version: 1, atMs: Date.now() };
    return write(this.db, ["meta"], (tx) =>
      tx.objectStore("meta").put(ack, "ossRiskAck")
    );
  }
  async getOssUnknownVersioningAck(): Promise<
    OssUnknownVersioningAck | undefined
  > {
    const raw = await this.meta<unknown>("ossUnknownVersioningAck");
    if (typeof raw !== "object" || raw === null) return;
    const record = raw as Record<string, unknown>;
    if (
      record.version !== 1 ||
      typeof record.atMs !== "number" ||
      !Number.isFinite(record.atMs) ||
      typeof record.target !== "string"
    )
      return;
    return { version: 1, atMs: record.atMs, target: record.target };
  }
  setOssUnknownVersioningAck(target: string) {
    const ack: OssUnknownVersioningAck = {
      version: 1,
      atMs: Date.now(),
      target,
    };
    return write(this.db, ["meta"], (tx) =>
      tx.objectStore("meta").put(ack, "ossUnknownVersioningAck")
    );
  }
  getSalvage() {
    return this.meta<SalvageState>("salvage");
  }
  getBulkRestore() {
    return this.meta<string[]>("bulkRestore");
  }
  getResolution() {
    return this.meta<PendingResolution>("resolution");
  }
  async getScopeSkipped(): Promise<ScopeSkipped> {
    return (await this.meta<ScopeSkipped>("scopeSkipped")) ?? {};
  }
  getAttachmentStateSync(): AttachmentState {
    return cloneAttachmentState(this.attachmentStateCache);
  }
  async getAttachmentState(): Promise<AttachmentState> {
    const raw = await this.meta<unknown>("attachmentState");
    const normalized = normalizeAttachmentState(raw);
    this.attachmentStateCache = normalized;
    return cloneAttachmentState(normalized);
  }
  setAttachmentState(next: AttachmentState) {
    const normalized = normalizeAttachmentState(next);
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (isAttachmentStateEmpty(normalized)) m.delete("attachmentState");
      else m.put(normalized, "attachmentState");
    }).then(() => {
      this.attachmentStateCache = normalized;
    });
  }
  async getIsolations(): Promise<Record<string, string>> {
    return (await this.meta<Record<string, string>>("isolations")) ?? {};
  }
  setIsolations(value: Record<string, string>) {
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (Object.keys(value).length) m.put(value, "isolations");
      else m.delete("isolations");
    });
  }
  async getActivityLog(): Promise<ActivityEntry[]> {
    return parseActivityLog(await this.meta<unknown>("activityLog"));
  }
  setActivityLog(entries: ActivityEntry[]) {
    const trimmed = entries
      .slice(-ACTIVITY_LOG_LIMIT)
      .map((entry) => trimActivityEntry(entry));
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (trimmed.length) m.put(trimmed, "activityLog");
      else m.delete("activityLog");
    });
  }
  async getDiagnosticLog(): Promise<DiagnosticEvent[]> {
    return parseDiagnosticLog(await this.meta<unknown>("diagnosticLog"));
  }
  setDiagnosticLog(entries: DiagnosticEvent[]) {
    const trimmed = entries
      .slice(-DIAGNOSTIC_LOG_LIMIT)
      .map((entry) => sanitizeDiagnosticEvent(entry))
      .filter((item): item is DiagnosticEvent => item !== undefined);
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (trimmed.length) m.put(trimmed, "diagnosticLog");
      else m.delete("diagnosticLog");
    });
  }
  async getLastSync(): Promise<LastSyncRecord | undefined> {
    const raw = await this.meta<unknown>("lastSync");
    if (typeof raw !== "object" || raw === null) return undefined;
    const r = raw as Record<string, unknown>;
    if (
      typeof r.atMs !== "number" ||
      !Number.isFinite(r.atMs) ||
      typeof r.pushed !== "number" ||
      !Number.isInteger(r.pushed) ||
      r.pushed < 0 ||
      typeof r.pulled !== "number" ||
      !Number.isInteger(r.pulled) ||
      r.pulled < 0
    )
      return undefined;
    return { atMs: r.atMs, pushed: r.pushed, pulled: r.pulled };
  }
  setLastSync(value: LastSyncRecord | null) {
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      if (value) m.put(value, "lastSync");
      else m.delete("lastSync");
    });
  }
  async snapshotTrusted() {
    return (await this.meta<string>("snapshotGuard")) === "strict-v1";
  }
  private clearIdbCredentials() {
    return write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      m.delete("credentials");
      m.delete("credKey");
    });
  }
  private async writeIdbCredentials(
    c: Credentials
  ): Promise<"persistent" | "memory"> {
    const pair: Credentials = {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
    };
    const existing = await this.meta<unknown>("credKey");
    const key = isAesKey(existing)
      ? existing
      : await crypto.subtle.generateKey(
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"]
        );
    const iv = random(12);
    const data = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: credAad(this.appId) },
        key,
        utf8(JSON.stringify(pair))
      )
    );
    const box: EncryptedCredentials = { v: 1, iv, data };
    try {
      await write(this.db, ["meta"], (tx) => {
        const m = tx.objectStore("meta");
        if (!isAesKey(existing)) m.put(key, "credKey");
        m.put(box, "credentials");
      });
      this.volatileCredentials = undefined;
      return "persistent";
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name !== "DataCloneError") throw e;
      await this.clearIdbCredentials();
      this.volatileCredentials = pair;
      return "memory";
    }
  }
  private async readIdbCredentials(): Promise<{
    credentials?: Credentials;
    legacy: boolean;
  }> {
    const raw = await this.meta<unknown>("credentials");
    if (!raw) return { legacy: false };
    const box = parseEncryptedCredentials(raw);
    if (box) {
      const key = await this.meta<unknown>("credKey");
      if (!isAesKey(key)) return { legacy: false };
      try {
        const plain = new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: box.iv,
              additionalData: credAad(this.appId),
            },
            key,
            box.data
          )
        );
        return {
          credentials: parseCredentials(JSON.parse(decode(plain))),
          legacy: false,
        };
      } catch {
        return { legacy: false };
      }
    }
    const plain = parseCredentials(raw);
    return plain ? { credentials: plain, legacy: true } : { legacy: false };
  }
  async getCredentials(): Promise<Credentials | undefined> {
    if (this.volatileCredentials) return { ...this.volatileCredentials };
    if (this.secrets) {
      const id = await secretId(this.appId);
      try {
        const raw = this.secrets.getSecret(id);
        if (raw) {
          const parsed = parseCredentials(JSON.parse(raw));
          if (parsed) return parsed;
        }
      } catch {}
      const { credentials } = await this.readIdbCredentials();
      if (credentials) {
        try {
          this.secrets.setSecret(id, JSON.stringify(credentials));
          await this.clearIdbCredentials();
        } catch {}
      }
      return credentials;
    }
    const { credentials, legacy } = await this.readIdbCredentials();
    if (credentials && legacy)
      await this.writeIdbCredentials(credentials).catch(() => undefined);
    return credentials;
  }
  async setCredentials(c: Credentials | null) {
    if (!c) {
      this.volatileCredentials = undefined;
      if (this.secrets) {
        try {
          this.secrets.setSecret(await secretId(this.appId), "");
        } catch {}
      }
      await this.clearIdbCredentials();
      return;
    }
    const pair: Credentials = {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
    };
    if (this.secrets) {
      try {
        this.secrets.setSecret(
          await secretId(this.appId),
          JSON.stringify(pair)
        );
        this.volatileCredentials = undefined;
        await this.clearIdbCredentials();
        return;
      } catch {}
    }
    await this.writeIdbCredentials(pair);
  }
  private async clearLocalState(
    keepMeta: Set<string>,
    options?: { requireEmptyOutbox?: boolean }
  ) {
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction(stores, "readwrite");
      let failure: Error | undefined;
      tx.oncomplete = () => {
        this.clearRows();
        this.conflictRows.clear();
        if (!keepMeta.has(RETAINED_META_KEY)) this.retainedRows = [];
        resolve();
      };
      tx.onabort = () =>
        reject(failure ?? tx.error ?? new Error("Transaction aborted"));
      const clearContents = () => {
        for (const name of [
          "files",
          "pending",
          "outbox",
          "textBaseCache",
        ] as const)
          tx.objectStore(name).clear();
        const meta = tx.objectStore("meta");
        const cursor = meta.openCursor();
        cursor.onsuccess = () => {
          const current = cursor.result;
          if (!current) return;
          const key = String(current.key);
          if (!keepMeta.has(key)) {
            const reason = clearBlockReason(key, current.value);
            if (reason) {
              failure = new Error(reason);
              tx.abort();
              return;
            }
            current.delete();
          }
          current.continue();
        };
      };
      if (options?.requireEmptyOutbox) {
        const countReq = tx.objectStore("outbox").count();
        countReq.onsuccess = () => {
          if (countReq.result > 0) {
            failure = new Error(
              "仍有未上传的 Outbox 变更，已拒绝解绑清理（未删除任何本地绑定或秘密）"
            );
            tx.abort();
            return;
          }
          clearContents();
        };
      } else clearContents();
    });
  }
  async assertResettable() {
    const entries: [string, unknown][] = [
      ["resolution", await this.getResolution()],
      ["salvage", await this.getSalvage()],
      ["bulkRestore", await this.getBulkRestore()],
      ["conflicts", await this.meta<unknown>("conflicts")],
      ["epochJoinMarker", await this.getMeta("epochJoinMarker")],
      ["epochFreshInitMarker", await this.getMeta("epochFreshInitMarker")],
      ["epochCutoverGuard", await this.getMeta("epochCutoverGuard")],
      [PULL_PLAN, await this.getMeta(PULL_PLAN)],
      [PULL_CURSOR, await this.getMeta(PULL_CURSOR)],
    ];
    for (const [key, value] of entries) {
      const reason = clearBlockReason(key, value);
      if (reason) throw new Error(reason);
    }
  }
  async getV2VaultPin(): Promise<V2VaultPin | undefined> {
    const raw = await this.meta<unknown>("v2VaultPin");
    return isV2VaultPin(raw) ? raw : undefined;
  }
  commitV2Pin(input: {
    vaultId: string;
    genesisSha256: string;
    keyVersion: number;
    effectiveWrapSha256: string;
    wrapHistory?: Record<string, string>;
    epoch?: number;
    epochId?: string;
    epochStartKeyVersion?: number;
    epochStartMac?: string;
    rootRecordSha256?: string;
    chainHistory?: Record<string, string>;
    expectedPrior?: V2VaultPin | null;
  }): Promise<V2VaultPin> {
    return new Promise<V2VaultPin>((resolve, reject) => {
      const tx = this.db.transaction("meta", "readwrite");
      const store = tx.objectStore("meta");
      let failure: Error | undefined;
      let next: V2VaultPin | undefined;
      tx.oncomplete = () => {
        if (next) resolve(next);
        else reject(failure ?? new Error("钉扎更新未生效"));
      };
      tx.onabort = () =>
        reject(failure ?? tx.error ?? new Error("钉扎事务已中止"));
      tx.onerror = () => {
        failure = failure ?? tx.error ?? new Error("钉扎持久化失败");
      };
      const abortWithError = (err: Error) => {
        failure = err;
        tx.abort();
      };
      const abortWith = (msg: string) => abortWithError(new Error(msg));
      const r1 = store.get("v2VaultPin");
      r1.onsuccess = () => {
        const existing = isV2VaultPin(r1.result) ? r1.result : undefined;
        const r2 = store.get("vaultId");
        r2.onsuccess = () => {
          const bound = r2.result as string | undefined;
          if (bound && bound !== input.vaultId)
            return abortWith("本机已绑定其他仓库标识，拒绝写入钉扎");
          if (
            input.expectedPrior !== undefined &&
            !samePinSnapshot(existing, input.expectedPrior ?? undefined)
          )
            return abortWithError(new V2PinConcurrentUpdateError());
          if (existing) {
            if (
              existing.vaultId !== input.vaultId ||
              existing.genesisSha256 !== input.genesisSha256
            )
              return abortWith(
                "创世指纹与本地钉扎不一致（疑似仓库被替换），已停止"
              );
            if (input.keyVersion < existing.minKeyVersion)
              return abortWith(
                "密钥版本低于本地已确认版本（疑似回滚），已停止"
              );
            if (
              input.keyVersion === existing.minKeyVersion &&
              input.effectiveWrapSha256 !== existing.effectiveWrapSha256
            )
              return abortWith("同一密钥版本对应内容不一致，拒绝接受");
          }
          const mergedHistory: Record<string, string> = {
            ...(existing?.wrapHistory ?? {}),
          };
          for (const [k, v] of Object.entries(input.wrapHistory ?? {})) {
            const prior = mergedHistory[k];
            if (prior !== undefined && prior !== v)
              return abortWith(
                "历史密钥版本已钉扎过不同的包裹指纹，拒绝覆盖历史钉扎"
              );
            mergedHistory[k] = v;
          }
          const sortedHistory: Record<string, string> = {};
          for (const k of Object.keys(mergedHistory).sort(
            (a, b) => Number(a) - Number(b)
          )) {
            const h = mergedHistory[k];
            if (h !== undefined) sortedHistory[k] = h;
          }
          const priorEpoch = existing?.epoch ?? 1;
          if (input.epoch !== undefined && input.epoch < priorEpoch)
            return abortWith(
              "密钥纪元低于本地已钉扎纪元（疑似回退），拒绝接受"
            );
          if (
            existing &&
            input.epoch !== undefined &&
            input.epoch === priorEpoch &&
            existing.epochId !== undefined &&
            input.epochId !== undefined &&
            existing.epochId !== input.epochId
          )
            return abortWith("同一纪元出现不同 epochId，拒绝接受");
          if (
            existing?.epochStartMac !== undefined &&
            input.epochStartMac !== undefined &&
            existing.epoch !== undefined &&
            input.epoch === existing.epoch &&
            existing.epochStartMac !== input.epochStartMac
          )
            return abortWith("同纪元起始记录 MAC 与已钉扎值不符，拒绝接受");
          const mergedChain: Record<string, string> = {
            ...(existing?.chainHistory ?? {}),
          };
          for (const [k, v] of Object.entries(input.chainHistory ?? {})) {
            const prior = mergedChain[k];
            if (prior !== undefined && prior !== v)
              return abortWith(
                "密钥日志滚动链哈希与本地已钉扎历史不符，拒绝覆盖"
              );
            mergedChain[k] = v;
          }
          const sortedChain: Record<string, string> = {};
          for (const k of Object.keys(mergedChain).sort(
            (a, b) => Number(a) - Number(b)
          )) {
            const h = mergedChain[k];
            if (h !== undefined) sortedChain[k] = h;
          }
          const epochVal = input.epoch ?? existing?.epoch;
          const epochIdVal = input.epochId ?? existing?.epochId;
          const eskvVal =
            input.epochStartKeyVersion ?? existing?.epochStartKeyVersion;
          const esmVal = input.epochStartMac ?? existing?.epochStartMac;
          const rrsVal = input.rootRecordSha256 ?? existing?.rootRecordSha256;
          next = {
            version: 1,
            vaultId: input.vaultId,
            genesisSha256: input.genesisSha256,
            minKeyVersion: Math.max(
              existing?.minKeyVersion ?? 1,
              input.keyVersion
            ),
            effectiveWrapSha256: input.effectiveWrapSha256,
            ...(Object.keys(sortedHistory).length
              ? { wrapHistory: sortedHistory }
              : {}),
            ...(epochVal !== undefined ? { epoch: epochVal } : {}),
            ...(epochIdVal !== undefined ? { epochId: epochIdVal } : {}),
            ...(eskvVal !== undefined ? { epochStartKeyVersion: eskvVal } : {}),
            ...(esmVal !== undefined ? { epochStartMac: esmVal } : {}),
            ...(rrsVal !== undefined ? { rootRecordSha256: rrsVal } : {}),
            ...(Object.keys(sortedChain).length
              ? { chainHistory: sortedChain }
              : {}),
          };
          const rDevice = store.get("deviceId");
          rDevice.onsuccess = () => {
            const rSource = store.get("epochLocalSourceV1");
            rSource.onsuccess = () => {
              const advanced =
                !!existing &&
                input.epoch !== undefined &&
                input.epoch > (existing.epoch ?? 1);
              if (advanced && !isEpochLocalSource(rSource.result)) {
                const dev =
                  typeof rDevice.result === "string" ? rDevice.result : null;
                store.put(
                  {
                    v: 1,
                    vaultId: existing.vaultId,
                    genesisSha256: existing.genesisSha256,
                    epoch: existing.epoch ?? 1,
                    epochId: existing.epochId ?? null,
                    rootRecordSha256: existing.rootRecordSha256 ?? null,
                    deviceId: dev,
                    recordedAtMs: Date.now(),
                  } satisfies EpochLocalSource,
                  EPOCH_LOCAL_SOURCE_META_KEY
                );
              }
              store.put(next, "v2VaultPin");
            };
          };
        };
      };
    });
  }
  getProtocolVersion() {
    return this.meta<number>("protocolVersion");
  }
  setProtocolVersion(v: 1 | 2) {
    return write(this.db, ["meta"], (tx) =>
      tx.objectStore("meta").put(v, "protocolVersion")
    );
  }
  private async v2SkBoxKey(create: boolean): Promise<CryptoKey | undefined> {
    const existing = await this.meta<unknown>("v2SkKey");
    if (isAesKey(existing)) return existing;
    if (!create) return undefined;
    const key = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = this.db.transaction("meta", "readwrite");
        const store = tx.objectStore("meta");
        let chosen: CryptoKey = key;
        tx.oncomplete = () => {
          this.v2SkKeyResolved = chosen;
          resolve();
        };
        tx.onabort = () => reject(tx.error ?? new Error("v2SkKey 事务中止"));
        const r = store.get("v2SkKey");
        r.onsuccess = () => {
          if (isAesKey(r.result)) chosen = r.result;
          else store.put(key, "v2SkKey");
        };
      });
      return this.v2SkKeyResolved ?? key;
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name === "DataCloneError")
        return key;
      throw e;
    }
  }
  private async encryptV2Text(aad: Bytes, text: string) {
    const key = await this.v2SkBoxKey(true);
    if (!key) throw new Error("缺少本地加密密钥");
    const iv = random(12);
    const data = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        key,
        utf8(text)
      )
    );
    return { iv, data };
  }
  private async decryptV2Text(aad: Bytes, box: { iv: Bytes; data: Bytes }) {
    const key = await this.v2SkBoxKey(false);
    if (!key) throw new Error("缺少本地解密密钥");
    return decode(
      new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: box.iv, additionalData: aad },
          key,
          box.data
        )
      )
    );
  }
  private skAad(vaultId: string, genesisSha256: string) {
    return utf8(
      `wugan-v2-sk-box-v1:${this.appId}:${vaultId}:${genesisSha256}:sk`
    );
  }
  async setV2SecretKey(
    encoded: string,
    pin: { vaultId: string; genesisSha256: string }
  ): Promise<void> {
    const payload = JSON.stringify({ v: 1, ...pin, encoded });
    if (this.secrets) {
      try {
        this.secrets.setSecret(await v2SecretStoreId(this.appId), payload);
        await write(this.db, ["meta"], (tx) =>
          tx.objectStore("meta").delete("v2SecretKeyBox")
        );
        this.volatileV2SecretKey = undefined;
        return;
      } catch {}
    }
    try {
      const box = await this.encryptV2Text(
        this.skAad(pin.vaultId, pin.genesisSha256),
        payload
      );
      await write(this.db, ["meta"], (tx) =>
        tx
          .objectStore("meta")
          .put({ v: 1, vaultId: pin.vaultId, ...box }, "v2SecretKeyBox")
      );
      this.volatileV2SecretKey = undefined;
    } catch {
      this.volatileV2SecretKey = { ...pin, encoded };
    }
  }
  async getV2SecretKey(pin: {
    vaultId: string;
    genesisSha256: string;
  }): Promise<string | undefined> {
    if (
      this.volatileV2SecretKey &&
      this.volatileV2SecretKey.vaultId === pin.vaultId &&
      this.volatileV2SecretKey.genesisSha256 === pin.genesisSha256
    )
      return this.volatileV2SecretKey.encoded;
    const validPayload = (text: string) => {
      try {
        const o = JSON.parse(text) as Record<string, unknown>;
        if (
          o.v === 1 &&
          o.vaultId === pin.vaultId &&
          o.genesisSha256 === pin.genesisSha256 &&
          typeof o.encoded === "string"
        )
          return o.encoded;
      } catch {}
      return undefined;
    };
    if (this.secrets) {
      try {
        const raw = this.secrets.getSecret(await v2SecretStoreId(this.appId));
        if (raw) {
          const hit = validPayload(raw);
          if (hit) return hit;
        }
      } catch {}
    }
    const rawBox = await this.meta<unknown>("v2SecretKeyBox");
    if (typeof rawBox !== "object" || rawBox === null) return undefined;
    const r = rawBox as Record<string, unknown>;
    if (
      r.v !== 1 ||
      r.vaultId !== pin.vaultId ||
      !(r.iv instanceof Uint8Array) ||
      !(r.data instanceof Uint8Array)
    )
      return undefined;
    try {
      const text = await this.decryptV2Text(
        this.skAad(pin.vaultId, pin.genesisSha256),
        {
          iv: new Uint8Array(r.iv as Uint8Array),
          data: new Uint8Array(r.data as Uint8Array),
        }
      );
      return validPayload(text);
    } catch {
      return undefined;
    }
  }
  async setV2InitDraft(draft: V2InitDraft): Promise<void> {
    try {
      const box = await this.encryptV2Text(
        utf8(`wugan-v2-init-draft-v1:${this.appId}:${draft.vaultId}`),
        JSON.stringify(draft)
      );
      await write(this.db, ["meta"], (tx) =>
        tx
          .objectStore("meta")
          .put({ v: 1, vaultId: draft.vaultId, ...box }, "pendingV2InitBox")
      );
      this.volatileDraft = undefined;
    } catch {
      this.volatileDraft = draft;
    }
  }
  async getV2InitDraft(): Promise<V2InitDraft | undefined> {
    if (this.volatileDraft) return this.volatileDraft;
    const raw = await this.meta<unknown>("pendingV2InitBox");
    if (typeof raw !== "object" || raw === null) return undefined;
    const r = raw as Record<string, unknown>;
    if (
      r.v !== 1 ||
      typeof r.vaultId !== "string" ||
      !(r.iv instanceof Uint8Array) ||
      !(r.data instanceof Uint8Array)
    )
      return undefined;
    try {
      const text = await this.decryptV2Text(
        utf8(`wugan-v2-init-draft-v1:${this.appId}:${r.vaultId}`),
        {
          iv: new Uint8Array(r.iv as Uint8Array),
          data: new Uint8Array(r.data as Uint8Array),
        }
      );
      const o = JSON.parse(text) as V2InitDraft;
      if (
        o &&
        o.vaultId === r.vaultId &&
        typeof o.genesisJson === "string" &&
        typeof o.secretKeyEncoded === "string" &&
        (o.targetKey === undefined || typeof o.targetKey === "string")
      )
        return o;
    } catch {}
    return undefined;
  }
  async clearV2InitDraft(): Promise<void> {
    this.volatileDraft = undefined;
    await write(this.db, ["meta"], (tx) =>
      tx.objectStore("meta").delete("pendingV2InitBox")
    );
  }
  private secretOpsChain: Promise<unknown> = Promise.resolve();

  private serializeSecretOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.secretOpsChain.then(fn, fn);
    this.secretOpsChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async setV2AuthKey(key: CryptoKey | null): Promise<void> {
    return this.serializeSecretOp(async () => {
      if (!key) {
        this.volatileV2AuthKey = undefined;
        await write(this.db, ["meta"], (tx) =>
          tx.objectStore("meta").delete("v2AuthKey")
        );
        return;
      }
      if (key.extractable || key.algorithm.name !== "HMAC")
        throw new Error("v2AuthKey 必须为非导出 HMAC 密钥");
      try {
        await write(this.db, ["meta"], (tx) =>
          tx.objectStore("meta").put(key, "v2AuthKey")
        );
        this.volatileV2AuthKey = undefined;
      } catch {
        this.volatileV2AuthKey = key;
      }
    });
  }
  async getV2AuthKey(): Promise<CryptoKey | undefined> {
    return this.volatileV2AuthKey ?? this.meta<CryptoKey>("v2AuthKey");
  }
  private async clearV2LocalSecrets() {
    this.volatileV2SecretKey = undefined;
    this.volatileDraft = undefined;
    if (this.secrets) {
      try {
        this.secrets.setSecret(await v2SecretStoreId(this.appId), "");
      } catch {}
    }
  }
  async resetSyncIndex() {
    if (await this.getMeta(PULL_PLAN))
      throw Error("请先恢复未完成的拉取物化，再重置索引");
    await this.clearLocalState(
      new Set([
        "schemaVersion",
        "snapshotGuard",
        "vaultId",
        "keys",
        "credentials",
        "credKey",
        "isolations",
        "syncLease",
        "activityLog",
        "diagnosticLog",
        "ossRiskAck",
        "ossUnknownVersioningAck",
        "protocolVersion",
        "v2VaultPin",
        "attachmentState",
        "epochJoinSupersededBox",
        "retainedUnrecoveredConflicts",
        "admissionCursors",
        "admissionCursor",
        "v2SecretKeyBox",
        "v2SkKey",
        "pendingV2InitBox",
        "v2AuthKey",
      ])
    );
  }
  async unbindRemote() {
    await this.clearLocalState(new Set(["schemaVersion", "snapshotGuard"]), {
      requireEmptyOutbox: true,
    });
    this.attachmentStateCache = emptyAttachmentState();
    this.volatileKeys = undefined;
    this.volatileCredentials = undefined;
    this.volatileV2AuthKey = undefined;
    await this.clearV2LocalSecrets();
  }
  async deviceId() {
    let id: string = "";
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      const r = m.get("deviceId") as IDBRequest<string | undefined>;
      r.onsuccess = () => {
        id = r.result ?? randomUUID();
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
    this.volatileV2AuthKey = undefined;
    await this.serializeSecretOp(async () => {
      this.volatileKeys = undefined;
      this.volatileV2AuthKey = undefined;
      await write(this.db, ["meta"], (tx) => {
        const m = tx.objectStore("meta");
        m.delete("keys");
        m.delete("v2AuthKey");
      });
    });
  }
  async setKeys(keys: Keys) {
    return this.serializeSecretOp(async () => {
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
        if ((e as { name?: unknown } | null)?.name !== "DataCloneError")
          throw e;
        await write(this.db, ["meta"], (tx) =>
          tx.objectStore("meta").delete("keys")
        ).catch(() => undefined);
        this.volatileKeys = pair;
        return "memory";
      }
    });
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
  private async verifyEpochJoinBoxPersisted(
    boxMetaKey: string,
    markerMetaKey: string,
    expectedDataSha256: string
  ) {
    const box = await this.getMeta<{ data?: unknown }>(boxMetaKey);
    const marker = await this.getMeta<{ boxDataSha256?: string }>(
      markerMetaKey
    );
    if (
      !box ||
      !(box.data instanceof Uint8Array) ||
      !marker ||
      marker.boxDataSha256 !== expectedDataSha256 ||
      (await sha256(new Uint8Array(box.data))) !== expectedDataSha256
    )
      throw new Error("纪元加入加密盒或 marker 未原子持久化，拒绝继续");
  }

  async writeEpochJoinBoxMarker(args: {
    boxMetaKey: string;
    boxVal: unknown;
    markerMetaKey: string;
    marker: unknown;
    expectedDataSha256: string;
    planIndex?: unknown;
    retainedUnrecovered?: RetainedUnrecoveredRecord[];
    conflicts?: ConflictEntry[];
    removeConflicts?: string[];
    extraMetaPut?: Record<string, unknown>;
    extraMetaDelete?: string[];
  }): Promise<void> {
    const touchConflicts =
      !!args.conflicts?.length || !!args.removeConflicts?.length;
    const nextConflicts = touchConflicts
      ? new Map(this.conflictRows)
      : undefined;
    if (nextConflicts) {
      for (const id of args.removeConflicts ?? []) nextConflicts.delete(id);
      for (const entry of args.conflicts ?? []) {
        const parsed = parse(ConflictEntry, {
          ...entry,
          path: normalizeSyncPath(entry.path).path,
        });
        nextConflicts.set(parsed.id, parsed);
      }
    }
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      m.put(args.boxVal, args.boxMetaKey);
      m.put(args.marker, args.markerMetaKey);
      if (args.planIndex !== undefined)
        m.put(args.planIndex, "epochJoinPlanIndexV1");
      if (args.retainedUnrecovered !== undefined) {
        if (args.retainedUnrecovered.length)
          m.put(args.retainedUnrecovered, RETAINED_META_KEY);
        else m.delete(RETAINED_META_KEY);
      }
      for (const [k, v] of Object.entries(args.extraMetaPut ?? {})) m.put(v, k);
      for (const k of args.extraMetaDelete ?? []) m.delete(k);
      if (nextConflicts) m.put([...nextConflicts.values()], "conflicts");
    });
    if (nextConflicts) {
      this.conflictRows.clear();
      for (const [id, entry] of nextConflicts) this.conflictRows.set(id, entry);
    }
    if (args.retainedUnrecovered !== undefined)
      this.retainedRows = parseRetainedRows(args.retainedUnrecovered);
    await this.verifyEpochJoinBoxPersisted(
      args.boxMetaKey,
      args.markerMetaKey,
      args.expectedDataSha256
    );
  }

  async commitEpochJoin(args: {
    boxMetaKey: string;
    boxVal: unknown;
    markerMetaKey: string;
    marker: unknown;
    expectedDataSha256: string;
    files: {
      path: string;
      blob: BlobRef;
      mtimeMs: number;
      lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
    }[];
    conflicts: ConflictEntry[];
    seen: Seen;
    deviceId: string;
    snapshotCreatedAtMs: number;
    rootRecordSha256: string;
    scopeSkipped: ScopeSkipped;
    attachmentState?: AttachmentState;
    admissionCursor?: unknown;
    admissionCursorPut?: AdmissionCursorPut;
    planIndex?: unknown;
    retainedUnrecovered?: RetainedUnrecoveredRecord[];
    extraMetaPut?: Record<string, unknown>;
    extraMetaDelete?: string[];
  }): Promise<void> {
    const rows = args.files.map((f) => ({
      path: normalizeSyncPath(f.path).path,
      foldPath: normalizeSyncPath(f.path).foldPath,
      mtimeMs: f.mtimeMs,
      blob: parse(BlobRef, f.blob),
      lastCommit: { ...f.lastCommit },
    }));
    const conflictMap = new Map<string, ConflictEntry>();
    for (const entry of args.conflicts) {
      const parsed = parse(ConflictEntry, {
        ...entry,
        path: normalizeSyncPath(entry.path).path,
      });
      conflictMap.set(parsed.id, parsed);
    }
    const nextConflicts = [...conflictMap.values()];
    await write(this.db, stores, (tx) => {
      const files = tx.objectStore("files");
      files.clear();
      for (const row of rows) files.put(row);
      tx.objectStore("outbox").clear();
      tx.objectStore("pending").clear();
      tx.objectStore("textBaseCache").clear();
      const m = tx.objectStore("meta");
      m.put(args.seen, "seen");
      m.put(
        { seen: args.seen, createdAtMs: args.snapshotCreatedAtMs },
        "snapshot"
      );
      m.put(args.deviceId, "deviceId");
      m.put({}, "headEtags");
      m.put({}, "headLogCache");
      m.put(true, "ossHeadLogMigrated");
      if (args.attachmentState) m.put(args.attachmentState, "attachmentState");
      if (Object.keys(args.scopeSkipped).length)
        m.put(args.scopeSkipped, "scopeSkipped");
      else m.delete("scopeSkipped");
      m.delete("bulkRestore");
      m.delete("salvage");
      m.delete("resolution");
      m.put(nextConflicts, "conflicts");
      m.put(args.rootRecordSha256, "appliedRootSha256");
      m.put(true, "admissionEnabled");
      m.delete("admissionCursor");
      if (args.admissionCursor !== undefined)
        m.put(args.admissionCursor, "admissionCursor");
      if (args.admissionCursorPut)
        applyCursorMergeInTx(m, args.admissionCursorPut);
      if (args.planIndex !== undefined)
        m.put(args.planIndex, "epochJoinPlanIndexV1");
      if (args.retainedUnrecovered !== undefined) {
        if (args.retainedUnrecovered.length)
          m.put(args.retainedUnrecovered, RETAINED_META_KEY);
        else m.delete(RETAINED_META_KEY);
      }
      for (const [k, v] of Object.entries(args.extraMetaPut ?? {})) m.put(v, k);
      for (const k of args.extraMetaDelete ?? []) m.delete(k);
      m.put(args.boxVal, args.boxMetaKey);
      m.put(args.marker, args.markerMetaKey);
    });
    this.clearRows();
    for (const row of rows) this.setRow(row);
    if (args.attachmentState)
      this.attachmentStateCache = normalizeAttachmentState(
        args.attachmentState
      );
    this.conflictRows.clear();
    for (const entry of nextConflicts) this.conflictRows.set(entry.id, entry);
    if (args.retainedUnrecovered !== undefined)
      this.retainedRows = parseRetainedRows(args.retainedUnrecovered);
    else if (args.extraMetaDelete?.includes(RETAINED_META_KEY))
      this.retainedRows = [];
    else if (args.extraMetaPut && RETAINED_META_KEY in args.extraMetaPut)
      this.retainedRows = parseRetainedRows(
        args.extraMetaPut[RETAINED_META_KEY]
      );
    await this.verifyEpochJoinBoxPersisted(
      args.boxMetaKey,
      args.markerMetaKey,
      args.expectedDataSha256
    );
  }

  async completeEpochJoin(args: {
    boxMetaKey: string;
    markerMetaKey: string;
    extraMetaDelete?: string[];
    retainedUnrecovered?: unknown;
    conflicts?: ConflictEntry[];
    ready?: EpochReadyForSync;
    admissionCursorPut?: AdmissionCursorPut;
  }): Promise<void> {
    const nextConflicts = args.conflicts
      ? args.conflicts.map((entry) =>
          parse(ConflictEntry, {
            ...entry,
            path: normalizeSyncPath(entry.path).path,
          })
        )
      : undefined;
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      m.delete(args.markerMetaKey);
      m.delete(args.boxMetaKey);
      for (const k of args.extraMetaDelete ?? []) m.delete(k);
      if (args.retainedUnrecovered !== undefined) {
        if (
          Array.isArray(args.retainedUnrecovered) &&
          args.retainedUnrecovered.length
        )
          m.put(args.retainedUnrecovered, "retainedUnrecoveredConflicts");
        else m.delete("retainedUnrecoveredConflicts");
      }
      if (nextConflicts) m.put(nextConflicts, "conflicts");
      if (args.ready !== undefined) m.put(args.ready, "epochReadyForSync");
      if (args.admissionCursorPut)
        applyCursorMergeInTx(m, args.admissionCursorPut);
    });
    if (nextConflicts) {
      this.conflictRows.clear();
      for (const entry of nextConflicts) this.conflictRows.set(entry.id, entry);
    }
    if (args.retainedUnrecovered !== undefined)
      this.retainedRows = parseRetainedRows(args.retainedUnrecovered);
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
    let nextRetained: RetainedUnrecoveredRecord[] | undefined;
    if (batch.metaDelete?.includes(RETAINED_META_KEY)) nextRetained = [];
    if (batch.metaPut && RETAINED_META_KEY in batch.metaPut)
      nextRetained = parseRetainedRows(batch.metaPut[RETAINED_META_KEY]);
    const touchedStores = batch.clearTextBaseCache
      ? [...stores]
      : stores.slice(0, 4);
    await write(this.db, touchedStores, (tx) => {
      const files = tx.objectStore("files");
      if (batch.replaceFiles) files.clear();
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
      if (batch.headLogCache) m.put(batch.headLogCache, "headLogCache");
      if (batch.ossHeadLogMigrated !== undefined) {
        if (batch.ossHeadLogMigrated) m.put(true, "ossHeadLogMigrated");
        else m.delete("ossHeadLogMigrated");
      }
      if (batch.vaultId) m.put(batch.vaultId, "vaultId");
      if (batch.salvage === null) m.delete("salvage");
      else if (batch.salvage) m.put(batch.salvage, "salvage");
      if (batch.bulkRestore === null) m.delete("bulkRestore");
      else if (batch.bulkRestore) m.put(batch.bulkRestore, "bulkRestore");
      if (batch.resolution === null) m.delete("resolution");
      else if (batch.resolution) m.put(batch.resolution, "resolution");
      if (batch.scopeSkipped !== undefined) {
        if (Object.keys(batch.scopeSkipped).length)
          m.put(batch.scopeSkipped, "scopeSkipped");
        else m.delete("scopeSkipped");
      }
      if (batch.attachmentState !== undefined) {
        const normalized = normalizeAttachmentState(batch.attachmentState);
        if (isAttachmentStateEmpty(normalized)) m.delete("attachmentState");
        else m.put(normalized, "attachmentState");
      }
      if (batch.clearTextBaseCache) tx.objectStore("textBaseCache").clear();
      for (const key of batch.metaDelete ?? []) m.delete(key);
      for (const [k, v] of Object.entries(batch.metaPut ?? {})) m.put(v, k);
      if (nextConflicts) m.put([...nextConflicts.values()], "conflicts");
      if (batch.admissionCursorPut)
        applyCursorMergeInTx(m, batch.admissionCursorPut);
    });
    if (batch.replaceFiles) this.clearRows();
    for (const path of remove) this.deleteRow(path);
    for (const row of rows) this.setRow(row);
    if (batch.attachmentState !== undefined)
      this.attachmentStateCache = normalizeAttachmentState(
        batch.attachmentState
      );
    if (nextConflicts) {
      this.conflictRows.clear();
      for (const [id, entry] of nextConflicts) this.conflictRows.set(id, entry);
    }
    if (nextRetained !== undefined) this.retainedRows = nextRetained;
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
