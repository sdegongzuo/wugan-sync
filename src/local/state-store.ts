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
import type { CompactFileBlame } from "../core/blame";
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
  type ConflictVersion,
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
import {
  RETAINED_UNRECOVERED_META_KEY as RETAINED_META_KEY,
  type RetainedUnrecoveredRecord,
  retainedBytesFingerprint,
  retainedFingerprint,
  retainedRecordDigest,
  retainedRecordKey,
} from "../sync/epoch-join-guard";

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
  contentCommit?: {
    deviceId: string;
    seq: number;
    createdAtMs?: number;
    path?: string;
  };
};
export const BLAME_CUR_PREFIX = "cur:";
export const BLAME_STAGED_PREFIX = "staged:";
export const BLAME_HIST_PREFIX = "hist:";
export const BLAME_STAGED_MAX_ENTRIES = 32;
export const BLAME_STAGED_MAX_BYTES = 128 * 1024;
export const BLAME_HIST_MAX_ENTRIES = 32;
export const BLAME_HIST_MAX_BYTES = 2 * 1024 * 1024;

export type BlameCurRecord = {
  blobSha256: string;
  contentCommit: {
    deviceId: string;
    seq: number;
    createdAtMs?: number;
    path?: string;
  };
  blame: CompactFileBlame;
};
export type BlameStagedRecord = {
  plainSha256: string;
  blame: CompactFileBlame;
  textGz?: Bytes;
  updatedAtMs: number;
};
export type BlameHistRecord = {
  blame: CompactFileBlame;
  estimated?: true;
  usedAtMs: number;
  size: number;
};
export type BlameStoreRecord =
  BlameCurRecord | BlameStagedRecord | BlameHistRecord;

export type BlameTxOp =
  | { kind: "put"; key: string; value: BlameStoreRecord }
  | { kind: "delete"; key: string }
  | { kind: "renameCur"; from: string; to: string }
  | { kind: "renameStaged"; from: string; to: string };

// 16. Reduce ordered blameOps inside a single IDB readwrite transaction so rename chains and swaps never race.
function applyBlameOpsInTx(
  blameStore: IDBObjectStore,
  ops: readonly BlameTxOp[]
): void {
  if (!ops.length) return;
  const keysToRead = new Set<string>();
  for (const op of ops) {
    if (op.kind === "renameCur") {
      keysToRead.add(blameCurKey(op.from));
      keysToRead.add(blameCurKey(op.to));
    } else if (op.kind === "renameStaged") {
      keysToRead.add(blameStagedKey(op.from));
      keysToRead.add(blameStagedKey(op.to));
    }
  }
  const runReduction = (initial: Map<string, BlameStoreRecord | undefined>) => {
    const next = new Map<string, BlameStoreRecord | undefined>(initial);
    const touched = new Set<string>();
    for (const op of ops) {
      if (op.kind === "put") {
        next.set(op.key, op.value);
        touched.add(op.key);
      } else if (op.kind === "delete") {
        next.set(op.key, undefined);
        touched.add(op.key);
      } else {
        const keyOf = op.kind === "renameCur" ? blameCurKey : blameStagedKey;
        const fromKey = keyOf(op.from);
        const toKey = keyOf(op.to);
        if (fromKey === toKey) continue;
        const val = next.get(fromKey);
        next.set(fromKey, undefined);
        next.set(toKey, val);
        touched.add(fromKey);
        touched.add(toKey);
      }
    }
    for (const key of touched) {
      const val = next.get(key);
      if (val === undefined) blameStore.delete(key);
      else blameStore.put(val, key);
    }
  };
  if (keysToRead.size === 0) {
    runReduction(new Map());
    return;
  }
  const loaded = new Map<string, BlameStoreRecord | undefined>();
  let remaining = keysToRead.size;
  for (const key of keysToRead) {
    const req = blameStore.get(key) as IDBRequest<BlameStoreRecord | undefined>;
    req.onsuccess = () => {
      loaded.set(key, req.result);
      remaining--;
      if (remaining === 0) {
        runReduction(loaded);
      }
    };
  }
}

export function blameCurKey(path: string): string {
  return `${BLAME_CUR_PREFIX}${normalizeSyncPath(path).path}`;
}
export function blameStagedKey(path: string): string {
  return `${BLAME_STAGED_PREFIX}${normalizeSyncPath(path).path}`;
}
export function blameHistKey(
  epochKey: string,
  deviceId: string,
  seq: number,
  path: string
): string {
  return `${BLAME_HIST_PREFIX}${epochKey}:${deviceId}:${String(seq).padStart(12, "0")}:${normalizeSyncPath(path).path}`;
}
function estimateBlameRecordSize(record: BlameStoreRecord): number {
  const jsonBytes = JSON.stringify({
    ...record,
    ...("textGz" in record ? { textGz: undefined } : {}),
  }).length;
  const gzBytes =
    "textGz" in record && record.textGz ? record.textGz.byteLength : 0;
  return jsonBytes + gzBytes;
}
type Pending = { opId: string; op: Op; retries: number; createdAtMs: number };
type Credentials = { accessKeyId: string; secretAccessKey: string };
type EncryptedCredentials = { v: 1; iv: Bytes; data: Bytes };
export type StoredCredBundleV2 = {
  v: 2;
  rev: number;
  updatedAtMs: number;
  deleted?: true;
  accessKeyId?: string;
  secretAccessKey?: string;
};
export type StoredV2SecretBundle = {
  v: 2;
  rev: number;
  updatedAtMs: number;
  deleted?: true;
  vaultId?: string;
  genesisSha256?: string;
  encoded?: string;
};
export class CredentialPersistError extends Error {
  constructor(message = "凭据未能持久化，请检查存储空间或系统密钥库后重试") {
    super(message);
    this.name = "CredentialPersistError";
  }
}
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
export type CaseAliasEntry = {
  localPath: string;
  materializedSha256: string | null;
};
export type CaseAliases = Record<string, CaseAliasEntry>;
export type BulkRestorePlanEntry = {
  path: string;
  beforeSha256: string | null;
  targetBlob: BlobRef;
  targetMtimeMs: number;
  done: boolean;
};
export type BulkRestorePlan = {
  version: 2;
  txId: string;
  entries: BulkRestorePlanEntry[];
};
export type BulkRestoreState = string[] | BulkRestorePlan;
export function bulkRestorePaths(raw?: BulkRestoreState | null): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (raw.version === 2 && Array.isArray(raw.entries))
    return raw.entries.map((entry) => entry.path);
  return [];
}
export type ConflictSidecarTakeoverProof = {
  oldKey: string;
  plainSha256: string;
  byteLength: number;
  target: "preserved-conflict" | "retained-sidecar";
};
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
function applyDirtyPathsInTx(
  m: IDBObjectStore,
  add?: string[],
  remove?: string[]
) {
  if (!add?.length && !remove?.length) return;
  const req = m.get("dirtyPaths") as IDBRequest<unknown>;
  req.onsuccess = () => {
    const set = new Set<string>(
      Array.isArray(req.result)
        ? (req.result as unknown[]).filter(
            (item): item is string => typeof item === "string"
          )
        : []
    );
    for (const p of remove ?? []) set.delete(p);
    for (const p of add ?? []) set.add(p);
    if (set.size) m.put([...set].sort(), "dirtyPaths");
    else m.delete("dirtyPaths");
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

import {
  metaClearBlockReason,
  PULL_CURSOR,
  PULL_PLAN,
  resetBlockExactKeys,
  resetKeepMetaKeys,
  shouldPreserveMetaKey,
  unbindBlockExactKeys,
  unbindKeepMetaKeys,
} from "./meta-registry";

export { PULL_CURSOR, PULL_PLAN };
export type ConflictRole = "current" | "other" | "base";
export type ConflictInlineBytes = Partial<Record<ConflictRole, Bytes>>;
export const CONFLICT_KEY_PREFIX = "conflict:";
export const CONFLICT_BYTES_PREFIX = "conflict-bytes:";
export function conflictMetaKey(id: string): string {
  return `${CONFLICT_KEY_PREFIX}${id}`;
}
export function conflictBytesKey(id: string, role: ConflictRole): string {
  return `${CONFLICT_BYTES_PREFIX}${id}:${role}`;
}
function conflictKeyRange(prefix: string): IDBKeyRange {
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}
function decodeBase64ToBytes(b64: string): Bytes {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const CONFLICT_ROLES: readonly ConflictRole[] = ["current", "other", "base"];
function getConflictVersionByRole(
  entry: ConflictEntry,
  role: ConflictRole
): ConflictVersion | undefined {
  return role === "current"
    ? entry.current
    : role === "other"
      ? entry.other
      : entry.baseVersion;
}
type ConflictWritePlan = {
  metaPuts: [string, ConflictEntry][];
  bytePuts: [string, Bytes][];
  deletes: string[];
  preservedByteKeys: Set<string>;
  nextRows: Map<string, ConflictEntry>;
};
function normalizeConflictWritePlan(args: {
  existing: ReadonlyMap<string, ConflictEntry>;
  upsert?: ConflictEntry[];
  removeIds?: string[];
  inlineBytes?: Record<string, ConflictInlineBytes>;
  replaceAll?: boolean;
}): ConflictWritePlan {
  const metaPuts: [string, ConflictEntry][] = [];
  const bytePuts: [string, Bytes][] = [];
  const deleteSet = new Set<string>();
  const preservedByteKeys = new Set<string>();
  const nextRows = args.replaceAll
    ? new Map<string, ConflictEntry>()
    : new Map(args.existing);

  const scheduleEntryDelete = (id: string, prev?: ConflictEntry) => {
    deleteSet.add(conflictMetaKey(id));
    for (const role of CONFLICT_ROLES) {
      deleteSet.add(conflictBytesKey(id, role));
      const oldKey = prev
        ? getConflictVersionByRole(prev, role)?.inlineBytesKey
        : undefined;
      if (oldKey) deleteSet.add(oldKey);
    }
  };

  if (!args.replaceAll) {
    for (const id of args.removeIds ?? []) {
      scheduleEntryDelete(id, args.existing.get(id));
      nextRows.delete(id);
    }
  }

  const upsertIds = new Set<string>();
  for (const raw of args.upsert ?? []) {
    const parsed = parse(ConflictEntry, {
      ...raw,
      path: normalizeSyncPath(raw.path).path,
    });
    upsertIds.add(parsed.id);
    const prev = args.existing.get(parsed.id);
    const provided = args.inlineBytes?.[parsed.id];
    const nextEntry: ConflictEntry = {
      ...parsed,
      current: { ...parsed.current },
      other: { ...parsed.other },
      ...(parsed.baseVersion ? { baseVersion: { ...parsed.baseVersion } } : {}),
    };
    for (const role of CONFLICT_ROLES) {
      const ver = getConflictVersionByRole(nextEntry, role);
      const prevKey = prev
        ? getConflictVersionByRole(prev, role)?.inlineBytesKey
        : undefined;
      const defaultKey = conflictBytesKey(parsed.id, role);
      if (!ver) {
        deleteSet.add(defaultKey);
        if (prevKey) deleteSet.add(prevKey);
        continue;
      }
      const rawBytes = provided?.[role];
      if (rawBytes !== undefined) {
        const copy = new Uint8Array(rawBytes);
        bytePuts.push([defaultKey, copy]);
        ver.inlineBytesKey = defaultKey;
        delete ver.inlineBase64;
        if (prevKey && prevKey !== defaultKey) deleteSet.add(prevKey);
        preservedByteKeys.add(defaultKey);
        deleteSet.delete(defaultKey);
      } else if (ver.inlineBase64 !== undefined) {
        const decoded = decodeBase64ToBytes(ver.inlineBase64);
        bytePuts.push([defaultKey, decoded]);
        ver.inlineBytesKey = defaultKey;
        delete ver.inlineBase64;
        if (prevKey && prevKey !== defaultKey) deleteSet.add(prevKey);
        preservedByteKeys.add(defaultKey);
        deleteSet.delete(defaultKey);
      } else if (ver.inlineBytesKey !== undefined) {
        preservedByteKeys.add(ver.inlineBytesKey);
        deleteSet.delete(ver.inlineBytesKey);
        if (prevKey && prevKey !== ver.inlineBytesKey) deleteSet.add(prevKey);
      } else {
        deleteSet.add(defaultKey);
        if (prevKey) deleteSet.add(prevKey);
      }
    }
    metaPuts.push([conflictMetaKey(parsed.id), nextEntry]);
    nextRows.set(parsed.id, nextEntry);
  }

  if (args.replaceAll) {
    for (const [oldId, oldEntry] of args.existing) {
      if (!upsertIds.has(oldId)) deleteSet.add(conflictMetaKey(oldId));
      for (const role of CONFLICT_ROLES) {
        const k = getConflictVersionByRole(oldEntry, role)?.inlineBytesKey;
        if (k && !preservedByteKeys.has(k)) deleteSet.add(k);
        const defKey = conflictBytesKey(oldId, role);
        if (!preservedByteKeys.has(defKey)) deleteSet.add(defKey);
      }
    }
  }

  return {
    metaPuts,
    bytePuts,
    deletes: [...deleteSet],
    preservedByteKeys,
    nextRows,
  };
}
function applyConflictWritePlanInTx(
  m: IDBObjectStore,
  plan: ConflictWritePlan,
  replaceAll: boolean,
  provenDeletableKeys?: ReadonlySet<string>,
  onUnprovenKey?: (key: string) => void
) {
  if (replaceAll) {
    m.delete("conflicts");
    m.delete(conflictKeyRange(CONFLICT_KEY_PREFIX));
    // 14-5 replaceAll 时仅清理未被新记录引用且持有真实接管证明的旧 conflict-bytes:* 键
    const cursorReq = m.openKeyCursor(conflictKeyRange(CONFLICT_BYTES_PREFIX));
    cursorReq.onsuccess = () => {
      const c = cursorReq.result;
      if (!c) return;
      const key = String(c.key);
      if (!plan.preservedByteKeys.has(key)) {
        if (
          provenDeletableKeys !== undefined &&
          !provenDeletableKeys.has(key)
        ) {
          onUnprovenKey?.(key);
          m.transaction.abort();
          return;
        }
        m.delete(key);
      }
      c.continue();
    };
  } else {
    for (const key of plan.deletes) m.delete(key);
  }
  for (const [key, bytes] of plan.bytePuts) m.put(bytes, key);
  for (const [key, entry] of plan.metaPuts) m.put(entry, key);
}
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
  conflictInlineBytes?: Record<string, ConflictInlineBytes>;
  seen?: Seen;
  vaultId?: string;
  salvage?: SalvageState | null;
  bulkRestore?: BulkRestoreState | null;
  resolution?: PendingResolution | null;
  scopeSkipped?: ScopeSkipped;
  caseAliases?: CaseAliases;
  attachmentState?: AttachmentState;
  metaPut?: Record<string, unknown>;
  metaDelete?: string[];
  addDirtyPaths?: string[];
  removeDirtyPaths?: string[];
  admissionCursorPut?: AdmissionCursorPut;
  replaceFiles?: boolean;
  clearTextBaseCache?: boolean;
  clearBlame?: boolean;
  blameOps?: BlameTxOp[];
};
export const RETAINED_KEY_PREFIX = "retained:";
export const RETAINED_BYTES_PREFIX = "retained-bytes:";
export type RetainedByteRole = "inline" | "copy";
export function retainedMetaKey(id: string) {
  return `${RETAINED_KEY_PREFIX}${id}`;
}
export function retainedBytesKey(id: string, role: RetainedByteRole) {
  return `${RETAINED_BYTES_PREFIX}${id}:${role}`;
}
function isRetainedRecordLike(v: unknown): v is RetainedUnrecoveredRecord {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as { path?: unknown }).path === "string"
  );
}
function parseRetainedRows(v: unknown): RetainedUnrecoveredRecord[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isRetainedRecordLike);
}
type RetainedWritePlan = {
  metaPuts: [string, RetainedUnrecoveredRecord][];
  bytePuts: [string, Bytes][];
  deletes: string[];
  clearAll: boolean;
  deleteLegacy: boolean;
  nextEntries: Map<string, RetainedUnrecoveredRecord>;
};
function retainedMetaEqual(
  a: RetainedUnrecoveredRecord,
  b: RetainedUnrecoveredRecord
) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function normalizeRetainedWritePlan(args: {
  existing: ReadonlyMap<string, RetainedUnrecoveredRecord>;
  next: RetainedUnrecoveredRecord[];
  deleteLegacy?: boolean;
}): RetainedWritePlan {
  const metaPuts: [string, RetainedUnrecoveredRecord][] = [];
  const bytePuts: [string, Bytes][] = [];
  const deleteSet = new Set<string>();
  const preservedByteKeys = new Set<string>();
  const nextEntries = new Map<string, RetainedUnrecoveredRecord>();
  const dupCounts = new Map<string, number>();

  for (const raw of args.next) {
    if (!isRetainedRecordLike(raw)) continue;
    const contentDigest = retainedRecordDigest(raw);
    const baseId = retainedFingerprint(
      JSON.stringify([
        retainedRecordKey(raw),
        contentDigest,
        raw.rawEntries ?? [],
      ])
    );
    const dup = dupCounts.get(baseId) ?? 0;
    dupCounts.set(baseId, dup + 1);
    const id = dup === 0 ? baseId : `${baseId}#${dup}`;
    const prev = args.existing.get(id);
    const {
      inlineBytes: rawInlineBytes,
      copyInlineBytes: rawCopyBytes,
      inlineBytesBase64: rawInlineB64,
      copyInlineBase64: rawCopyB64,
      ...rest
    } = raw;
    const nextEntry: RetainedUnrecoveredRecord = {
      ...rest,
      rawEntries: [...(raw.rawEntries ?? [])],
      contentDigest,
    };

    if (rawInlineBytes instanceof Uint8Array) {
      const inlineKey = retainedBytesKey(id, "inline");
      const inlineDigest = retainedBytesFingerprint(rawInlineBytes);
      preservedByteKeys.add(inlineKey);
      if (
        prev?.inlineBytesKey === inlineKey &&
        prev.inlineDigest === inlineDigest &&
        prev.inlineByteLength !== undefined
      ) {
        nextEntry.inlineBytesKey = inlineKey;
        nextEntry.inlineByteLength = prev.inlineByteLength;
        nextEntry.inlineDigest = inlineDigest;
      } else {
        const copy = new Uint8Array(rawInlineBytes);
        bytePuts.push([inlineKey, copy]);
        nextEntry.inlineBytesKey = inlineKey;
        nextEntry.inlineByteLength = copy.length;
        nextEntry.inlineDigest = inlineDigest;
      }
      if (prev?.inlineBytesKey && prev.inlineBytesKey !== inlineKey)
        deleteSet.add(prev.inlineBytesKey);
    } else if (typeof rawInlineB64 === "string") {
      const inlineKey = retainedBytesKey(id, "inline");
      const inlineDigest = retainedFingerprint(rawInlineB64);
      preservedByteKeys.add(inlineKey);
      if (
        prev?.inlineBytesKey === inlineKey &&
        prev.inlineDigest === inlineDigest &&
        prev.inlineByteLength !== undefined
      ) {
        nextEntry.inlineBytesKey = inlineKey;
        nextEntry.inlineByteLength = prev.inlineByteLength;
        nextEntry.inlineDigest = inlineDigest;
      } else {
        const bytes = decodeBase64ToBytes(rawInlineB64);
        bytePuts.push([inlineKey, bytes]);
        nextEntry.inlineBytesKey = inlineKey;
        nextEntry.inlineByteLength = bytes.length;
        nextEntry.inlineDigest = inlineDigest;
      }
      if (prev?.inlineBytesKey && prev.inlineBytesKey !== inlineKey)
        deleteSet.add(prev.inlineBytesKey);
    } else if (nextEntry.inlineBytesKey) {
      preservedByteKeys.add(nextEntry.inlineBytesKey);
      if (
        prev?.inlineBytesKey &&
        prev.inlineBytesKey !== nextEntry.inlineBytesKey
      )
        deleteSet.add(prev.inlineBytesKey);
    } else {
      const defInline = retainedBytesKey(id, "inline");
      deleteSet.add(defInline);
      if (prev?.inlineBytesKey) deleteSet.add(prev.inlineBytesKey);
    }

    if (rawCopyBytes instanceof Uint8Array) {
      const copyKey = retainedBytesKey(id, "copy");
      const copyDigest = retainedBytesFingerprint(rawCopyBytes);
      preservedByteKeys.add(copyKey);
      if (
        prev?.copyInlineBytesKey === copyKey &&
        prev.copyDigest === copyDigest &&
        prev.copyByteLength !== undefined
      ) {
        nextEntry.copyInlineBytesKey = copyKey;
        nextEntry.copyByteLength = prev.copyByteLength;
        nextEntry.copyDigest = copyDigest;
      } else {
        const copy = new Uint8Array(rawCopyBytes);
        bytePuts.push([copyKey, copy]);
        nextEntry.copyInlineBytesKey = copyKey;
        nextEntry.copyByteLength = copy.length;
        nextEntry.copyDigest = copyDigest;
      }
      if (prev?.copyInlineBytesKey && prev.copyInlineBytesKey !== copyKey)
        deleteSet.add(prev.copyInlineBytesKey);
    } else if (typeof rawCopyB64 === "string") {
      const copyKey = retainedBytesKey(id, "copy");
      const copyDigest = retainedFingerprint(rawCopyB64);
      preservedByteKeys.add(copyKey);
      if (
        prev?.copyInlineBytesKey === copyKey &&
        prev.copyDigest === copyDigest &&
        prev.copyByteLength !== undefined
      ) {
        nextEntry.copyInlineBytesKey = copyKey;
        nextEntry.copyByteLength = prev.copyByteLength;
        nextEntry.copyDigest = copyDigest;
      } else {
        const bytes = decodeBase64ToBytes(rawCopyB64);
        bytePuts.push([copyKey, bytes]);
        nextEntry.copyInlineBytesKey = copyKey;
        nextEntry.copyByteLength = bytes.length;
        nextEntry.copyDigest = copyDigest;
      }
      if (prev?.copyInlineBytesKey && prev.copyInlineBytesKey !== copyKey)
        deleteSet.add(prev.copyInlineBytesKey);
    } else if (nextEntry.copyInlineBytesKey) {
      preservedByteKeys.add(nextEntry.copyInlineBytesKey);
      if (
        prev?.copyInlineBytesKey &&
        prev.copyInlineBytesKey !== nextEntry.copyInlineBytesKey
      )
        deleteSet.add(prev.copyInlineBytesKey);
    } else {
      const defCopy = retainedBytesKey(id, "copy");
      deleteSet.add(defCopy);
      if (prev?.copyInlineBytesKey) deleteSet.add(prev.copyInlineBytesKey);
    }

    nextEntries.set(id, nextEntry);
    if (!prev || !retainedMetaEqual(prev, nextEntry))
      metaPuts.push([retainedMetaKey(id), nextEntry]);
  }

  for (const key of preservedByteKeys) deleteSet.delete(key);

  if (nextEntries.size > 0) {
    for (const [oldId, oldEntry] of args.existing) {
      if (!nextEntries.has(oldId)) deleteSet.add(retainedMetaKey(oldId));
      const oldInline =
        oldEntry.inlineBytesKey ?? retainedBytesKey(oldId, "inline");
      if (!preservedByteKeys.has(oldInline)) deleteSet.add(oldInline);
      const oldCopy =
        oldEntry.copyInlineBytesKey ?? retainedBytesKey(oldId, "copy");
      if (!preservedByteKeys.has(oldCopy)) deleteSet.add(oldCopy);
      const defInline = retainedBytesKey(oldId, "inline");
      if (!preservedByteKeys.has(defInline)) deleteSet.add(defInline);
      const defCopy = retainedBytesKey(oldId, "copy");
      if (!preservedByteKeys.has(defCopy)) deleteSet.add(defCopy);
    }
  }

  return {
    metaPuts,
    bytePuts,
    deletes: [...deleteSet],
    clearAll: nextEntries.size === 0,
    deleteLegacy: args.deleteLegacy ?? true,
    nextEntries,
  };
}
function applyRetainedWritePlanInTx(
  m: IDBObjectStore,
  plan: RetainedWritePlan
) {
  if (plan.deleteLegacy) m.delete(RETAINED_META_KEY);
  if (plan.clearAll) {
    m.delete(conflictKeyRange(RETAINED_KEY_PREFIX));
    m.delete(conflictKeyRange(RETAINED_BYTES_PREFIX));
    return;
  }
  for (const key of plan.deletes) m.delete(key);
  for (const [key, bytes] of plan.bytePuts) m.put(bytes, key);
  for (const [key, entry] of plan.metaPuts) m.put(entry, key);
}
type Cached = { blobId: string; bytes: Bytes; used: number };
type Lease = { owner: string; until: number };
const version = 4;
const stores = ["meta", "files", "pending", "outbox", "textBaseCache", "blame"];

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
function bundleBase(value: unknown):
  | {
      rev: number;
      updatedAtMs: number;
      deleted?: true;
    }
  | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const r = value as Record<string, unknown>;
  if (r.v !== 2) return undefined;
  if (
    typeof r.rev !== "number" ||
    !Number.isSafeInteger(r.rev) ||
    r.rev < 1 ||
    typeof r.updatedAtMs !== "number" ||
    !Number.isFinite(r.updatedAtMs) ||
    r.updatedAtMs < 0
  )
    return undefined;
  if (r.deleted !== undefined && r.deleted !== true) return undefined;
  return {
    rev: r.rev,
    updatedAtMs: r.updatedAtMs,
    ...(r.deleted === true ? { deleted: true as const } : {}),
  };
}
function parseCredBundlePayload(
  value: unknown
): { bundle: StoredCredBundleV2; isV2: boolean } | undefined {
  const base = bundleBase(value);
  if (base) {
    const r = value as Record<string, unknown>;
    if (base.deleted) return { bundle: { v: 2, ...base }, isV2: true };
    if (
      typeof r.accessKeyId === "string" &&
      typeof r.secretAccessKey === "string"
    )
      return {
        bundle: {
          v: 2,
          ...base,
          accessKeyId: r.accessKeyId,
          secretAccessKey: r.secretAccessKey,
        },
        isV2: true,
      };
    return undefined;
  }
  const legacy = parseCredentials(value);
  if (!legacy) return undefined;
  return {
    bundle: { v: 2, rev: 1, updatedAtMs: 0, ...legacy },
    isV2: false,
  };
}
function parseV2SecretBundlePayload(
  value: unknown,
  pin: { vaultId: string; genesisSha256: string }
): { bundle: StoredV2SecretBundle; isV2: boolean } | undefined {
  if (typeof value === "object" && value !== null) {
    const r = value as Record<string, unknown>;
    const base = bundleBase(value);
    if (base) {
      if (r.vaultId !== pin.vaultId || r.genesisSha256 !== pin.genesisSha256)
        return undefined;
      if (base.deleted) return { bundle: { v: 2, ...base }, isV2: true };
      if (typeof r.encoded !== "string") return undefined;
      return {
        bundle: {
          v: 2,
          ...base,
          vaultId: pin.vaultId,
          genesisSha256: pin.genesisSha256,
          encoded: r.encoded,
        },
        isV2: true,
      };
    }
    if (
      r.v === 1 &&
      r.vaultId === pin.vaultId &&
      r.genesisSha256 === pin.genesisSha256 &&
      typeof r.encoded === "string"
    )
      return {
        bundle: {
          v: 2,
          rev: 1,
          updatedAtMs: 0,
          vaultId: pin.vaultId,
          genesisSha256: pin.genesisSha256,
          encoded: r.encoded,
        },
        isV2: false,
      };
  }
  return undefined;
}
function compareBundleVersion(
  a: { rev: number; updatedAtMs: number },
  b: { rev: number; updatedAtMs: number }
) {
  return a.rev !== b.rev ? a.rev - b.rev : a.updatedAtMs - b.updatedAtMs;
}
function sameCredBundle(a: StoredCredBundleV2, b: StoredCredBundleV2) {
  return (
    a.v === b.v &&
    a.rev === b.rev &&
    a.updatedAtMs === b.updatedAtMs &&
    a.deleted === b.deleted &&
    a.accessKeyId === b.accessKeyId &&
    a.secretAccessKey === b.secretAccessKey
  );
}
function sameV2SecretBundle(a: StoredV2SecretBundle, b: StoredV2SecretBundle) {
  return (
    a.v === b.v &&
    a.rev === b.rev &&
    a.updatedAtMs === b.updatedAtMs &&
    a.deleted === b.deleted &&
    a.vaultId === b.vaultId &&
    a.genesisSha256 === b.genesisSha256 &&
    a.encoded === b.encoded
  );
}
function legacyCredentialFieldIds(appId: string): [string, string] {
  const key =
    appId
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 24) || "vault";
  return [`wugan-${key}-access-key-id`, `wugan-${key}-secret-access-key`];
}
function clearBlockReason(key: string, value: unknown): string | undefined {
  return metaClearBlockReason(
    key,
    value,
    (v) => bulkRestorePaths(v as BulkRestoreState | null | undefined).length
  );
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
      meta.put(
        {
          version,
          format: "sharded-conflicts-v1",
          upgradedAtMs: Date.now(),
        },
        "storageFormat"
      );
    };
  } else {
    meta.put(version, "schemaVersion");
    meta.put(
      {
        version,
        format: "sharded-conflicts-v1",
        upgradedAtMs: Date.now(),
      },
      "storageFormat"
    );
  }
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
  if (!db.objectStoreNames.contains("blame")) {
    db.createObjectStore("blame");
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
  // 13 紧凑折叠索引：无碰撞时内联单路径字符串，消除 >96% 单例 Set 分配
  private readonly rowsByFoldPath = new Map<string, string | Set<string>>();
  private readonly conflictRows = new Map<string, ConflictEntry>();
  private readonly retainedEntries = new Map<
    string,
    RetainedUnrecoveredRecord
  >();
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
  private idbCredBoxUnsupported = false;
  private volatileV2SkKey?: CryptoKey;
  private v2SkKeyUnsupported = false;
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
    const entry = this.rowsByFoldPath.get(foldPath.toLowerCase());
    if (!entry) return undefined;
    if (typeof entry === "string") return this.rows.get(entry);
    for (const path of entry) {
      const row = this.rows.get(path);
      if (row) return row;
    }
    return undefined;
  }
  findOtherByFoldPath(path: string): FileRow | undefined {
    const entry = this.rowsByFoldPath.get(path.toLowerCase());
    if (!entry) return undefined;
    if (typeof entry === "string")
      return entry === path ? undefined : this.rows.get(entry);
    for (const candidate of entry) {
      if (candidate === path) continue;
      const row = this.rows.get(candidate);
      if (row) return row;
    }
    return undefined;
  }
  private addFoldEntry(foldPath: string, path: string) {
    const entry = this.rowsByFoldPath.get(foldPath);
    if (entry === undefined) {
      this.rowsByFoldPath.set(foldPath, path);
      return;
    }
    if (typeof entry === "string") {
      if (entry !== path) {
        this.rowsByFoldPath.set(foldPath, new Set([entry, path]));
      }
      return;
    }
    entry.add(path);
  }
  private removeFoldEntry(foldPath: string, path: string) {
    const entry = this.rowsByFoldPath.get(foldPath);
    if (!entry) return;
    if (typeof entry === "string") {
      if (entry === path) this.rowsByFoldPath.delete(foldPath);
      return;
    }
    entry.delete(path);
    if (entry.size === 0) this.rowsByFoldPath.delete(foldPath);
    else if (entry.size === 1) {
      const only = entry.values().next().value;
      if (only !== undefined) this.rowsByFoldPath.set(foldPath, only);
    }
  }
  private setRow(row: FileRow) {
    const prev = this.rows.get(row.path);
    if (prev && prev.foldPath !== row.foldPath) {
      this.removeFoldEntry(prev.foldPath, row.path);
    }
    this.rows.set(row.path, row);
    this.addFoldEntry(row.foldPath, row.path);
  }
  private deleteRow(path: string) {
    const prev = this.rows.get(path);
    if (!prev) return;
    this.rows.delete(path);
    this.removeFoldEntry(prev.foldPath, path);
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
  async readConflictVersionBytes(
    id: string,
    role: ConflictRole
  ): Promise<Bytes | undefined> {
    const entry = this.conflictRows.get(id);
    const ver = entry ? getConflictVersionByRole(entry, role) : undefined;
    const key = ver?.inlineBytesKey;
    if (key) {
      const raw = await request<unknown>(
        this.db.transaction("meta").objectStore("meta").get(key)
      );
      if (raw instanceof Uint8Array) return new Uint8Array(raw);
      if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    }
    const defaultKey = conflictBytesKey(id, role);
    if (defaultKey !== key) {
      const raw = await request<unknown>(
        this.db.transaction("meta").objectStore("meta").get(defaultKey)
      );
      if (raw instanceof Uint8Array) return new Uint8Array(raw);
      if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    }
    if (ver?.inlineBase64 !== undefined)
      return decodeBase64ToBytes(ver.inlineBase64);
    return undefined;
  }
  getRetainedUnrecovered(): RetainedUnrecoveredRecord[] {
    return [...this.retainedRows];
  }
  async readRetainedBytes(
    record: RetainedUnrecoveredRecord,
    role: RetainedByteRole
  ): Promise<Bytes | undefined> {
    const key =
      role === "inline" ? record.inlineBytesKey : record.copyInlineBytesKey;
    if (key) {
      const raw = await request<unknown>(
        this.db.transaction("meta").objectStore("meta").get(key)
      );
      if (raw instanceof Uint8Array) return new Uint8Array(raw);
      if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    }
    const fallback =
      role === "inline" ? record.inlineBytesBase64 : record.copyInlineBase64;
    if (typeof fallback === "string") return decodeBase64ToBytes(fallback);
    return undefined;
  }
  private setRetainedEntries(entries: Map<string, RetainedUnrecoveredRecord>) {
    this.retainedEntries.clear();
    for (const [id, entry] of entries) this.retainedEntries.set(id, entry);
    this.retainedRows = [...this.retainedEntries.values()];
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
    let db: IDBDatabase;
    try {
      db = await request<IDBDatabase>(req);
    } catch (err) {
      if (err instanceof Error && err.name === "VersionError") {
        const downgradeErr = new Error(
          "本地同步数据库由更新版本的插件创建，不支持直接降级打开；请升级至最新版本插件后再使用"
        );
        downgradeErr.name = "VersionError";
        throw downgradeErr;
      }
      throw err;
    }
    const store = new StateStore(db, limit, appId, secrets);
    db.onversionchange = () => store.close();
    try {
      const files = await request<FileRow[]>(
        db.transaction("files").objectStore("files").getAll()
      );
      for (const row of files) store.setRow(row);
      const savedConflictEntries = await request<unknown[]>(
        db
          .transaction("meta")
          .objectStore("meta")
          .getAll(conflictKeyRange(CONFLICT_KEY_PREFIX))
      );
      for (const item of savedConflictEntries) {
        try {
          const entry = parse(ConflictEntry, item);
          store.conflictRows.set(entry.id, entry);
        } catch {}
      }
      const savedConflicts = await request<unknown>(
        db.transaction("meta").objectStore("meta").get("conflicts")
      );
      if (Array.isArray(savedConflicts)) {
        const legacyValid: ConflictEntry[] = [];
        let allMigrated = true;
        for (const item of savedConflicts) {
          try {
            const entry = parse(ConflictEntry, item);
            if (!store.conflictRows.has(entry.id)) legacyValid.push(entry);
          } catch {
            allMigrated = false;
          }
        }
        if (
          legacyValid.length ||
          (allMigrated && savedConflicts.length === 0)
        ) {
          let plan: ConflictWritePlan | undefined;
          try {
            plan = normalizeConflictWritePlan({
              existing: store.conflictRows,
              upsert: legacyValid,
            });
          } catch {
            allMigrated = false;
          }
          if (plan) {
            try {
              await write(db, ["meta"], (tx) => {
                const m = tx.objectStore("meta");
                applyConflictWritePlanInTx(m, plan, false);
                // 14-6 仅当旧数组全部合法且成功转存分键后才删除 legacy meta["conflicts"]
                if (allMigrated) m.delete("conflicts");
              });
              for (const [id, entry] of plan.nextRows)
                store.conflictRows.set(id, entry);
            } catch {
              for (const entry of legacyValid)
                store.conflictRows.set(entry.id, entry);
            }
          } else {
            for (const entry of legacyValid)
              store.conflictRows.set(entry.id, entry);
          }
        } else if (allMigrated) {
          try {
            await write(db, ["meta"], (tx) => {
              tx.objectStore("meta").delete("conflicts");
            });
          } catch {}
        }
      }
      const loadedRetained = new Map<string, RetainedUnrecoveredRecord>();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("meta", "readonly");
        const reqCursor = tx
          .objectStore("meta")
          .openCursor(conflictKeyRange(RETAINED_KEY_PREFIX));
        reqCursor.onsuccess = () => {
          const cursor = reqCursor.result;
          if (!cursor) {
            resolve();
            return;
          }
          const key = String(cursor.key);
          const id = key.slice(RETAINED_KEY_PREFIX.length);
          if (id && isRetainedRecordLike(cursor.value))
            loadedRetained.set(id, cursor.value);
          cursor.continue();
        };
        reqCursor.onerror = () =>
          reject(toError(reqCursor.error, "Failed to read retained entries"));
      });
      store.setRetainedEntries(loadedRetained);
      const savedRetained = await request<unknown>(
        db.transaction("meta").objectStore("meta").get(RETAINED_META_KEY)
      );
      if (Array.isArray(savedRetained)) {
        const legacyValid: RetainedUnrecoveredRecord[] = [];
        let allRetainedMigrated = true;
        for (const item of savedRetained) {
          if (isRetainedRecordLike(item)) legacyValid.push(item);
          else allRetainedMigrated = false;
        }
        if (allRetainedMigrated && legacyValid.length === 0) {
          try {
            await write(db, ["meta"], (tx) => {
              tx.objectStore("meta").delete(RETAINED_META_KEY);
            });
          } catch {}
        } else if (legacyValid.length) {
          let retainedPlan: RetainedWritePlan | undefined;
          try {
            const combined = [
              ...store.retainedEntries.values(),
              ...legacyValid,
            ];
            retainedPlan = normalizeRetainedWritePlan({
              existing: store.retainedEntries,
              next: combined,
              // 14-9 仅当旧 retainedUnrecoveredConflicts 数组全部合法且成功转存分键后才删除 legacy 键
              deleteLegacy: allRetainedMigrated,
            });
          } catch {
            allRetainedMigrated = false;
          }
          if (retainedPlan) {
            try {
              await write(db, ["meta"], (tx) => {
                applyRetainedWritePlanInTx(
                  tx.objectStore("meta"),
                  retainedPlan
                );
              });
              store.setRetainedEntries(retainedPlan.nextEntries);
            } catch {
              store.retainedRows = [
                ...store.retainedEntries.values(),
                ...legacyValid,
              ];
            }
          } else {
            store.retainedRows = [
              ...store.retainedEntries.values(),
              ...legacyValid,
            ];
          }
        }
      }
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
    this.volatileV2SkKey = undefined;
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
    return this.meta<BulkRestoreState>("bulkRestore");
  }
  getResolution() {
    return this.meta<PendingResolution>("resolution");
  }
  async getScopeSkipped(): Promise<ScopeSkipped> {
    return (await this.meta<ScopeSkipped>("scopeSkipped")) ?? {};
  }
  async getCaseAliases(): Promise<CaseAliases> {
    const raw = (await this.meta<CaseAliases>("caseAliases")) ?? {};
    const out: CaseAliases = { ...raw };
    const skipped = (await this.meta<Record<string, unknown>>(
      "scopeSkipped"
    )) as
      | Record<
          string,
          {
            kind?: string;
            target?: string;
            materializedSha256?: string | null;
          }
        >
      | undefined;
    if (skipped) {
      for (const [path, entry] of Object.entries(skipped)) {
        if (
          entry?.kind === "case-collision" &&
          typeof entry.target === "string" &&
          !(path in out)
        ) {
          out[path] = {
            localPath: entry.target,
            materializedSha256: entry.materializedSha256 ?? null,
          };
        }
      }
    }
    return out;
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
  private async readIdbCredentialSource(): Promise<{
    bundle?: StoredCredBundleV2;
    isV2?: boolean;
  }> {
    let raw = await this.meta<unknown>("credentials");
    if (raw === undefined) raw = await this.meta<unknown>("credentialsBox");
    if (raw === undefined || raw === null) return {};
    const box = parseEncryptedCredentials(raw);
    if (box) {
      const key = await this.meta<unknown>("credKey");
      if (!isAesKey(key)) return {};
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
        const parsed = parseCredBundlePayload(JSON.parse(decode(plain)));
        return parsed ?? {};
      } catch {
        return {};
      }
    }
    const plain = parseCredBundlePayload(raw);
    return plain ?? {};
  }
  private readSecretCredentialSource(id: string): {
    bundle?: StoredCredBundleV2;
    isV2?: boolean;
  } {
    if (!this.secrets) return {};
    try {
      const raw = this.secrets.getSecret(id);
      if (!raw) return {};
      const parsed = parseCredBundlePayload(JSON.parse(raw));
      return parsed ?? {};
    } catch {
      return {};
    }
  }
  private readLegacyCredentialFields(): {
    bundle?: StoredCredBundleV2;
    isV2?: boolean;
  } {
    if (!this.secrets) return {};
    try {
      const [idKey, secretKey] = legacyCredentialFieldIds(this.appId);
      const accessKeyId = this.secrets.getSecret(idKey);
      const secretAccessKey = this.secrets.getSecret(secretKey);
      if (!accessKeyId || !secretAccessKey) return {};
      return {
        bundle: {
          v: 2,
          rev: 1,
          updatedAtMs: 0,
          accessKeyId,
          secretAccessKey,
        },
        isV2: false,
      };
    } catch {
      return {};
    }
  }
  private async writeIdbCredBundle(
    bundle: StoredCredBundleV2
  ): Promise<"persistent" | "unsupported" | "failed"> {
    if (this.idbCredBoxUnsupported) return "unsupported";
    try {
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
          utf8(JSON.stringify(bundle))
        )
      );
      const box: EncryptedCredentials = { v: 1, iv, data };
      await write(this.db, ["meta"], (tx) => {
        const m = tx.objectStore("meta");
        if (!isAesKey(existing)) m.put(key, "credKey");
        m.put(box, "credentials");
        m.delete("credentialsBox");
      });
      return "persistent";
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name === "DataCloneError") {
        this.idbCredBoxUnsupported = true;
        return "unsupported";
      }
      return "failed";
    }
  }
  private writeSecretCredBundle(
    id: string,
    bundle: StoredCredBundleV2
  ): boolean {
    if (!this.secrets) return false;
    try {
      this.secrets.setSecret(id, JSON.stringify(bundle));
      return true;
    } catch {
      return false;
    }
  }
  private async healCredentialBundle(
    id: string,
    chosen: { bundle: StoredCredBundleV2; isV2: boolean },
    secret: { bundle?: StoredCredBundleV2; isV2?: boolean },
    idb: { bundle?: StoredCredBundleV2; isV2?: boolean }
  ) {
    const matches = (source: { bundle?: StoredCredBundleV2; isV2?: boolean }) =>
      chosen.isV2 &&
      source.isV2 === true &&
      !!source.bundle &&
      sameCredBundle(source.bundle, chosen.bundle);
    if (!matches(idb)) {
      try {
        await this.writeIdbCredBundle(chosen.bundle);
      } catch {}
    }
    if (!matches(secret)) this.writeSecretCredBundle(id, chosen.bundle);
  }
  async getCredentials(): Promise<Credentials | undefined> {
    return this.serializeSecretOp(async () => {
      if (this.volatileCredentials) return { ...this.volatileCredentials };
      const id = await secretId(this.appId);
      const [secret, idb] = await Promise.all([
        Promise.resolve(this.readSecretCredentialSource(id)),
        this.readIdbCredentialSource(),
      ]);
      const legacyFields = this.readLegacyCredentialFields();
      const s = secret.bundle
        ? { bundle: secret.bundle, isV2: secret.isV2 === true }
        : undefined;
      const i = idb.bundle
        ? { bundle: idb.bundle, isV2: idb.isV2 === true }
        : undefined;
      const l = legacyFields.bundle
        ? { bundle: legacyFields.bundle, isV2: false }
        : undefined;
      let chosen: { bundle: StoredCredBundleV2; isV2: boolean } | undefined;
      if (s?.isV2 && i?.isV2)
        chosen = compareBundleVersion(s.bundle, i.bundle) >= 0 ? s : i;
      else if (s?.isV2) chosen = s;
      else if (i?.isV2) chosen = i;
      else if (s) chosen = s;
      else if (i) chosen = i;
      else chosen = l;
      if (!chosen) return undefined;
      await this.healCredentialBundle(id, chosen, secret, idb);
      if (chosen.bundle.deleted) return undefined;
      return {
        accessKeyId: chosen.bundle.accessKeyId ?? "",
        secretAccessKey: chosen.bundle.secretAccessKey ?? "",
      };
    });
  }
  async setCredentials(c: Credentials | null) {
    return this.serializeSecretOp(async () => {
      const id = await secretId(this.appId);
      const [secret, idb] = await Promise.all([
        Promise.resolve(this.readSecretCredentialSource(id)),
        this.readIdbCredentialSource(),
      ]);
      const legacyFields = this.readLegacyCredentialFields();
      const maxRev = Math.max(
        0,
        secret.bundle?.rev ?? 0,
        idb.bundle?.rev ?? 0,
        legacyFields.bundle?.rev ?? 0
      );
      const bundle: StoredCredBundleV2 = c
        ? {
            v: 2,
            rev: maxRev + 1,
            updatedAtMs: Date.now(),
            accessKeyId: c.accessKeyId,
            secretAccessKey: c.secretAccessKey,
          }
        : {
            v: 2,
            rev: maxRev + 1,
            updatedAtMs: Date.now(),
            deleted: true,
          };
      const idbResult = await this.writeIdbCredBundle(bundle);
      const secretOk = this.writeSecretCredBundle(id, bundle);
      if (!c) this.volatileCredentials = undefined;
      if (idbResult === "persistent" || secretOk) {
        if (c) this.volatileCredentials = undefined;
        return;
      }
      if (idbResult === "unsupported" && !this.secrets && c) {
        this.volatileCredentials = { ...c };
        return;
      }
      if (idbResult === "unsupported" && !this.secrets && !c) return;
      if (c) this.volatileCredentials = { ...c };
      throw new CredentialPersistError();
    });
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
        this.pendingTextTouches.clear();
        this.lastTextTouchAtMs = 0;
        this.blameStagedCount = undefined;
        if (!keepMeta.has(RETAINED_META_KEY)) {
          this.retainedEntries.clear();
          this.retainedRows = [];
        }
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
          "blame",
        ] as const)
          tx.objectStore(name).clear();
        const meta = tx.objectStore("meta");
        const cursor = meta.openCursor();
        cursor.onsuccess = () => {
          const current = cursor.result;
          if (!current) return;
          const key = String(current.key);
          if (!shouldPreserveMetaKey(key, keepMeta)) {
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
  async assertResettable(options?: { allowRetained?: boolean }) {
    const conflictEntryCount = await request<number>(
      this.db
        .transaction("meta")
        .objectStore("meta")
        .count(conflictKeyRange(CONFLICT_KEY_PREFIX))
    );
    const conflictBytesCount = await request<number>(
      this.db
        .transaction("meta")
        .objectStore("meta")
        .count(conflictKeyRange(CONFLICT_BYTES_PREFIX))
    );
    const retainedEntryCount = options?.allowRetained
      ? 0
      : await request<number>(
          this.db
            .transaction("meta")
            .objectStore("meta")
            .count(conflictKeyRange(RETAINED_KEY_PREFIX))
        );
    const retainedBytesCount = options?.allowRetained
      ? 0
      : await request<number>(
          this.db
            .transaction("meta")
            .objectStore("meta")
            .count(conflictKeyRange(RETAINED_BYTES_PREFIX))
        );
    const entries: [string, unknown][] = [];
    for (const key of resetBlockExactKeys()) {
      entries.push([key, await this.getMeta(key)]);
    }
    if (conflictEntryCount > 0)
      entries.push([`${CONFLICT_KEY_PREFIX}count`, conflictEntryCount]);
    if (conflictBytesCount > 0)
      entries.push([`${CONFLICT_BYTES_PREFIX}count`, conflictBytesCount]);
    if (!options?.allowRetained) {
      for (const key of unbindBlockExactKeys()) {
        entries.push([key, await this.getMeta(key)]);
      }
      if (retainedEntryCount > 0)
        entries.push([`${RETAINED_KEY_PREFIX}count`, retainedEntryCount]);
      if (retainedBytesCount > 0)
        entries.push([`${RETAINED_BYTES_PREFIX}count`, retainedBytesCount]);
    }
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
    if (this.volatileV2SkKey) return this.volatileV2SkKey;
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
      if ((e as { name?: unknown } | null)?.name === "DataCloneError") {
        this.v2SkKeyUnsupported = true;
        this.volatileV2SkKey = key;
        return key;
      }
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
  private readSecretV2SecretSource(
    id: string,
    pin: { vaultId: string; genesisSha256: string }
  ): { bundle?: StoredV2SecretBundle; isV2?: boolean } {
    if (!this.secrets) return {};
    try {
      const raw = this.secrets.getSecret(id);
      if (!raw) return {};
      const parsed = parseV2SecretBundlePayload(JSON.parse(raw), pin);
      return parsed ?? {};
    } catch {
      return {};
    }
  }
  private async readIdbV2SecretSource(pin: {
    vaultId: string;
    genesisSha256: string;
  }): Promise<{ bundle?: StoredV2SecretBundle; isV2?: boolean }> {
    const rawBox = await this.meta<unknown>("v2SecretKeyBox");
    if (typeof rawBox !== "object" || rawBox === null) return {};
    const r = rawBox as Record<string, unknown>;
    if (
      r.v !== 1 ||
      r.vaultId !== pin.vaultId ||
      !(r.iv instanceof Uint8Array) ||
      !(r.data instanceof Uint8Array)
    )
      return {};
    try {
      const text = await this.decryptV2Text(
        this.skAad(pin.vaultId, pin.genesisSha256),
        {
          iv: new Uint8Array(r.iv as Uint8Array),
          data: new Uint8Array(r.data as Uint8Array),
        }
      );
      const parsed = parseV2SecretBundlePayload(JSON.parse(text), pin);
      return parsed ?? {};
    } catch {
      return {};
    }
  }
  private async writeIdbV2SecretBundle(
    pin: { vaultId: string; genesisSha256: string },
    bundle: StoredV2SecretBundle
  ): Promise<"persistent" | "unsupported" | "failed"> {
    if (this.v2SkKeyUnsupported) return "unsupported";
    try {
      const box = await this.encryptV2Text(
        this.skAad(pin.vaultId, pin.genesisSha256),
        JSON.stringify(bundle)
      );
      if (this.v2SkKeyUnsupported) return "unsupported";
      await write(this.db, ["meta"], (tx) =>
        tx
          .objectStore("meta")
          .put({ v: 1, vaultId: pin.vaultId, ...box }, "v2SecretKeyBox")
      );
      return "persistent";
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name === "DataCloneError") {
        this.v2SkKeyUnsupported = true;
        return "unsupported";
      }
      return "failed";
    }
  }
  private writeSecretV2SecretBundle(
    id: string,
    bundle: StoredV2SecretBundle
  ): boolean {
    if (!this.secrets) return false;
    try {
      this.secrets.setSecret(id, JSON.stringify(bundle));
      return true;
    } catch {
      return false;
    }
  }
  private async healV2SecretBundle(
    id: string,
    pin: { vaultId: string; genesisSha256: string },
    chosen: { bundle: StoredV2SecretBundle; isV2: boolean },
    secret: { bundle?: StoredV2SecretBundle; isV2?: boolean },
    idb: { bundle?: StoredV2SecretBundle; isV2?: boolean }
  ) {
    const matches = (source: {
      bundle?: StoredV2SecretBundle;
      isV2?: boolean;
    }) =>
      chosen.isV2 &&
      source.isV2 === true &&
      !!source.bundle &&
      sameV2SecretBundle(source.bundle, chosen.bundle);
    if (!matches(idb)) {
      try {
        await this.writeIdbV2SecretBundle(pin, chosen.bundle);
      } catch {}
    }
    if (!matches(secret)) this.writeSecretV2SecretBundle(id, chosen.bundle);
  }
  async setV2SecretKey(
    encoded: string,
    pin: { vaultId: string; genesisSha256: string }
  ): Promise<void> {
    return this.serializeSecretOp(async () => {
      const id = await v2SecretStoreId(this.appId);
      const [secret, idb] = await Promise.all([
        Promise.resolve(this.readSecretV2SecretSource(id, pin)),
        this.readIdbV2SecretSource(pin),
      ]);
      const maxRev = Math.max(0, secret.bundle?.rev ?? 0, idb.bundle?.rev ?? 0);
      const bundle: StoredV2SecretBundle = {
        v: 2,
        rev: maxRev + 1,
        updatedAtMs: Date.now(),
        vaultId: pin.vaultId,
        genesisSha256: pin.genesisSha256,
        encoded,
      };
      const idbResult = await this.writeIdbV2SecretBundle(pin, bundle);
      const secretOk = this.writeSecretV2SecretBundle(id, bundle);
      if (idbResult === "persistent" || secretOk) {
        this.volatileV2SecretKey = undefined;
        return;
      }
      if (idbResult === "unsupported" && !this.secrets) {
        this.volatileV2SecretKey = { ...pin, encoded };
        return;
      }
      this.volatileV2SecretKey = { ...pin, encoded };
      throw new CredentialPersistError(
        "密钥材料未能持久化，请检查存储空间或系统密钥库后重试"
      );
    });
  }
  async getV2SecretKey(pin: {
    vaultId: string;
    genesisSha256: string;
  }): Promise<string | undefined> {
    return this.serializeSecretOp(async () => {
      if (
        this.volatileV2SecretKey &&
        this.volatileV2SecretKey.vaultId === pin.vaultId &&
        this.volatileV2SecretKey.genesisSha256 === pin.genesisSha256
      )
        return this.volatileV2SecretKey.encoded;
      const id = await v2SecretStoreId(this.appId);
      const [secret, idb] = await Promise.all([
        Promise.resolve(this.readSecretV2SecretSource(id, pin)),
        this.readIdbV2SecretSource(pin),
      ]);
      const s = secret.bundle
        ? { bundle: secret.bundle, isV2: secret.isV2 === true }
        : undefined;
      const i = idb.bundle
        ? { bundle: idb.bundle, isV2: idb.isV2 === true }
        : undefined;
      let chosen: { bundle: StoredV2SecretBundle; isV2: boolean } | undefined;
      if (s?.isV2 && i?.isV2)
        chosen = compareBundleVersion(s.bundle, i.bundle) >= 0 ? s : i;
      else if (s?.isV2) chosen = s;
      else if (i?.isV2) chosen = i;
      else if (s) chosen = s;
      else if (i) chosen = i;
      if (!chosen) return undefined;
      await this.healV2SecretBundle(id, pin, chosen, secret, idb);
      if (chosen.bundle.deleted) return undefined;
      return chosen.bundle.encoded;
    });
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
  private async currentV2SecretPin(): Promise<
    { vaultId: string; genesisSha256: string } | undefined
  > {
    const pin = await this.getV2VaultPin();
    if (pin) return { vaultId: pin.vaultId, genesisSha256: pin.genesisSha256 };
    if (!this.secrets) return undefined;
    try {
      const id = await v2SecretStoreId(this.appId);
      const raw = this.secrets.getSecret(id);
      if (!raw) return undefined;
      const o = JSON.parse(raw) as Record<string, unknown>;
      if (typeof o.vaultId === "string" && typeof o.genesisSha256 === "string")
        return { vaultId: o.vaultId, genesisSha256: o.genesisSha256 };
    } catch {}
    return undefined;
  }
  private async clearV2LocalSecrets(pin?: {
    vaultId: string;
    genesisSha256: string;
  }) {
    this.volatileV2SecretKey = undefined;
    this.volatileDraft = undefined;
    const id = await v2SecretStoreId(this.appId);
    const effectivePin = pin ?? (await this.currentV2SecretPin());
    if (!effectivePin) {
      if (this.secrets) {
        try {
          this.secrets.setSecret(id, "");
        } catch {}
      }
      return;
    }
    await this.serializeSecretOp(async () => {
      const [secret, idb] = await Promise.all([
        Promise.resolve(this.readSecretV2SecretSource(id, effectivePin)),
        this.readIdbV2SecretSource(effectivePin),
      ]);
      const maxRev = Math.max(0, secret.bundle?.rev ?? 0, idb.bundle?.rev ?? 0);
      const tombstone: StoredV2SecretBundle = {
        v: 2,
        rev: maxRev + 1,
        updatedAtMs: Date.now(),
        deleted: true,
        vaultId: effectivePin.vaultId,
        genesisSha256: effectivePin.genesisSha256,
      };
      await this.writeIdbV2SecretBundle(effectivePin, tombstone);
      this.writeSecretV2SecretBundle(id, tombstone);
    });
  }
  async resetSyncIndex() {
    if (await this.getMeta(PULL_PLAN))
      throw Error("请先恢复未完成的拉取物化，再重置索引");
    await this.clearLocalState(resetKeepMetaKeys());
  }
  async unbindRemote() {
    const v2Pin = await this.currentV2SecretPin();
    await this.clearLocalState(unbindKeepMetaKeys(), {
      requireEmptyOutbox: true,
    });
    this.attachmentStateCache = emptyAttachmentState();
    this.volatileKeys = undefined;
    this.volatileCredentials = undefined;
    this.volatileV2AuthKey = undefined;
    await this.clearV2LocalSecrets(v2Pin);
    await this.setCredentials(null);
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
  async getDirtyPaths(): Promise<string[]> {
    const raw = await this.meta<unknown>("dirtyPaths");
    return Array.isArray(raw)
      ? raw.filter((item): item is string => typeof item === "string")
      : [];
  }
  async migrateConfigPaths(
    localConfigDir: string,
    platform: "desktop" | "mobile"
  ): Promise<number> {
    const rawConfigDir =
      localConfigDir
        .trim()
        .replace(/^\/+|\/+$/g, "")
        .normalize("NFC") || ".obsidian";
    const configDir = rawConfigDir.toLowerCase();
    if (configDir === ".obsidian") return 0;
    const marker = await this.getMeta<{
      configDir?: string;
      platform?: string;
    }>("configCanonicalMigrated");
    if (marker?.configDir === rawConfigDir && marker?.platform === platform)
      return 0;
    const cfgParts = configDir.split("/");
    const mapPath = (path: string): string => {
      let normalized: ReturnType<typeof normalizeSyncPath>;
      try {
        normalized = normalizeSyncPath(path);
      } catch {
        return path;
      }
      const foldParts = normalized.foldPath.split("/");
      if (
        foldParts.length <= cfgParts.length ||
        !cfgParts.every((part, idx) => foldParts[idx] === part)
      )
        return path;
      const origParts = normalized.path.split("/");
      const relOrig = origParts.slice(cfgParts.length);
      const relFold = foldParts.slice(cfgParts.length);
      if (relFold[0] === ".platform")
        return [".obsidian", ...relOrig].join("/");
      if (
        (relFold.length === 1 && relFold[0] === "community-plugins.json") ||
        relFold[0] === "plugins"
      )
        return [".obsidian", ".platform", platform, ...relOrig].join("/");
      return [".obsidian", ...relOrig].join("/");
    };
    const isLegacyConfigPath = (path: string) => mapPath(path) !== path;
    // 14-11 未完成事务阻断校验：存在进行中的拉取计划/纪元加入/冲突裁决/涉及旧配置目录的 Outbox 时，
    // 拒绝盲目改写路径，保留原状态等待恢复完成后再迁移。
    if ((await this.getMeta<unknown>(PULL_PLAN)) != null)
      throw new Error("存在未完成的拉取物化计划，暂不迁移配置路径");
    if ((await this.getMeta<unknown>("epochJoinMarker")) != null)
      throw new Error("存在未完成的纪元加入事务，暂不迁移配置路径");
    if ((await this.getMeta<unknown>("epochFreshInitMarker")) != null)
      throw new Error("存在未完成的新纪元初始化事务，暂不迁移配置路径");
    const outboxRows = await this.outbox();
    for (const row of outboxRows) {
      const ops = row.ops;
      const blobPaths = row.blobs.map((b) => b.path);
      if (
        (!ops && blobPaths.length === 0) ||
        blobPaths.some(isLegacyConfigPath) ||
        (ops ?? []).some((op) =>
          (op.kind === "rename" ? [op.from, op.to] : [op.path]).some(
            isLegacyConfigPath
          )
        )
      ) {
        throw new Error(
          "Outbox 中存在未上传的旧配置目录或未解析变更，暂不迁移配置路径"
        );
      }
    }
    const resolution = await this.getResolution();
    if (resolution && isLegacyConfigPath(resolution.path))
      throw new Error("存在未完成的旧配置目录冲突裁决，暂不迁移配置路径");
    const salvage = await this.getSalvage();
    if (salvage?.affected.some(isLegacyConfigPath))
      throw new Error("存在未完成的旧配置目录恢复事务，暂不迁移配置路径");
    const bulkRestore = await this.getBulkRestore();
    if (bulkRestorePaths(bulkRestore).some(isLegacyConfigPath))
      throw new Error("存在未完成的旧配置目录批量恢复，暂不迁移配置路径");
    const mapOp = (op: Op): Op => {
      if (op.kind === "rename") {
        const from = mapPath(op.from);
        const to = mapPath(op.to);
        return from === op.from && to === op.to ? op : { ...op, from, to };
      }
      const path = mapPath(op.path);
      return path === op.path ? op : ({ ...op, path } as Op);
    };
    const removeFiles: string[] = [];
    const dirtyAdditions = new Set<string>();
    const legacyEvidence: Array<{
      legacyPath: string;
      canonicalPath: string;
      legacyPlainSha256: string;
      remoteCanonicalPresent: boolean;
    }> = [];
    let migrated = 0;
    const pendingRows: Pending[] = [];
    const removePending: string[] = [];
    const mismatchedPendingRetained: RetainedUnrecoveredRecord[] = [];
    for (const row of await this.pending()) {
      const op = mapOp(row.op);
      if (op !== row.op) {
        const opPaths = op.kind === "rename" ? [op.from, op.to] : [op.path];
        for (const path of opPaths) dirtyAdditions.add(path);
        const canonicalSourcePath =
          op.kind === "delete"
            ? op.path
            : op.kind === "rename"
              ? op.from
              : undefined;
        const canonicalRow = canonicalSourcePath
          ? this.rows.get(canonicalSourcePath)
          : undefined;
        const legacySourcePath =
          row.op.kind === "delete"
            ? row.op.path
            : row.op.kind === "rename"
              ? row.op.from
              : undefined;
        const legacyRow = legacySourcePath
          ? this.rows.get(legacySourcePath)
          : undefined;
        // 14-13 旧配置目录 pending 映射必须严格核验原 op.baseBlob 身份：
        // 缺少 baseBlob 时严禁借 legacyRow 兜底，必须撤销自动待办并保留 held 记录交由人工确认；
        // 仅当原 baseBlob 摘要与规范路径当前基线完全一致（且无版本冲突与目标碰撞）时才允许保留。
        const expectedBaseSha = row.op.baseBlob?.plainSha256;
        const legacyConsistent =
          !legacyRow || legacyRow.blob.plainSha256 === expectedBaseSha;
        const baseMatchesCanonical =
          !!expectedBaseSha &&
          legacyConsistent &&
          !!canonicalRow &&
          canonicalRow.blob.plainSha256 === expectedBaseSha;
        const canKeepMappedPending =
          op.kind === "delete"
            ? baseMatchesCanonical
            : op.kind === "rename"
              ? baseMatchesCanonical && !this.rows.has(op.to)
              : false;
        if (canKeepMappedPending) {
          pendingRows.push({
            ...row,
            op: {
              ...op,
              baseBlob: canonicalRow!.blob,
            } as Op,
          });
        } else {
          removePending.push(row.opId);
          if (canonicalRow) {
            mismatchedPendingRetained.push({
              path: canonicalRow.path,
              txId: `config-migration:${row.opId}`,
              recordedAtMs: Date.now(),
              sourceKind: "legacy-config-pending-mismatch",
              rawEntries: [
                JSON.stringify({
                  opId: row.opId,
                  legacyOp: row.op,
                  mappedOp: op,
                  expectedBaseSha: expectedBaseSha ?? null,
                  canonicalPlainSha256: canonicalRow.blob.plainSha256,
                }),
              ],
              unrecovered: false,
            });
          }
        }
        migrated++;
      }
    }
    for (const row of [...this.rows.values()]) {
      const mapped = mapPath(row.path);
      if (mapped === row.path) continue;
      removeFiles.push(row.path);
      // 14-12 严禁把旧自定义配置目录的 FileRow 伪造为已认证的规范路径基线：
      // 若远端尚未提交规范路径，移除旧行并将规范路径标脏，让后续 Cycle 先 pull 对账再按需上传。
      const canonical = normalizeSyncPath(mapped).path;
      dirtyAdditions.add(canonical);
      legacyEvidence.push({
        legacyPath: row.path,
        canonicalPath: canonical,
        legacyPlainSha256: row.blob.plainSha256,
        remoteCanonicalPresent: this.rows.has(canonical),
      });
      migrated++;
    }
    const mappedPending = pendingRows.length ? pendingRows : undefined;
    const originalConflicts = this.getConflicts();
    const conflicts = originalConflicts.map((entry) => {
      const path = mapPath(entry.path);
      return path === entry.path ? entry : { ...entry, path };
    });
    const conflictChanged = conflicts.some(
      (entry, idx) => entry !== originalConflicts[idx]
    );
    if (conflictChanged) migrated++;
    const originalRetained = this.getRetainedUnrecovered();
    const mappedRetained = originalRetained.map((entry) => {
      const path = mapPath(entry.path);
      const copyPath = entry.copyPath ? mapPath(entry.copyPath) : undefined;
      if (path === entry.path && copyPath === entry.copyPath) return entry;
      return {
        ...entry,
        path,
        ...(copyPath !== undefined ? { copyPath } : {}),
      };
    });
    const nextRetained = mismatchedPendingRetained.length
      ? [...mappedRetained, ...mismatchedPendingRetained]
      : mappedRetained;
    const retainedChanged =
      mismatchedPendingRetained.length > 0 ||
      mappedRetained.some((entry, idx) => entry !== originalRetained[idx]);
    if (retainedChanged) migrated++;
    const skipped = await this.getScopeSkipped();
    const nextSkipped: ScopeSkipped = {};
    let skippedChanged = false;
    for (const [path, entry] of Object.entries(skipped)) {
      const mapped = mapPath(path);
      if (mapped !== path || entry.target) {
        const target = entry.target ? mapPath(entry.target) : undefined;
        const next = { ...entry, ...(target ? { target } : {}) };
        nextSkipped[mapped] = next;
        if (mapped !== path || target !== entry.target) skippedChanged = true;
      } else nextSkipped[path] = entry;
    }
    if (skippedChanged) migrated++;
    const aliases = await this.getCaseAliases();
    const nextAliases: CaseAliases = {};
    let aliasesChanged = false;
    for (const [path, entry] of Object.entries(aliases)) {
      const mapped = mapPath(path);
      const localPath = mapPath(entry.localPath);
      nextAliases[mapped] = { ...entry, localPath };
      if (mapped !== path || localPath !== entry.localPath)
        aliasesChanged = true;
    }
    if (aliasesChanged) migrated++;
    const attachmentRaw = await this.getAttachmentState();
    const attachmentState = {
      ...attachmentRaw,
      entries: Object.fromEntries(
        Object.entries(attachmentRaw.entries).map(([path, entry]) => [
          mapPath(path),
          entry,
        ])
      ),
    };
    const attachmentChanged = Object.keys(attachmentRaw.entries).some(
      (path) => mapPath(path) !== path
    );
    if (attachmentChanged) migrated++;
    const dirtyRaw = await this.getDirtyPaths();
    const dirtySet = new Set(dirtyRaw.map(mapPath));
    for (const p of dirtyAdditions) dirtySet.add(p);
    const dirtyList = [...dirtySet].sort();
    const priorLegacy =
      (await this.getMeta<string[]>("legacyConfigPrefixes")) ?? [];
    const legacyPrefixes = [...new Set([...priorLegacy, rawConfigDir])];
    await this.commit({
      ...(removeFiles.length ? { removeFiles } : {}),
      ...(mappedPending ? { pending: mappedPending } : {}),
      ...(removePending.length ? { removePending } : {}),
      ...(conflictChanged ? { conflicts } : {}),
      ...(skippedChanged ? { scopeSkipped: nextSkipped } : {}),
      ...(aliasesChanged ? { caseAliases: nextAliases } : {}),
      ...(attachmentChanged ? { attachmentState } : {}),
      metaPut: {
        ...(retainedChanged ? { [RETAINED_META_KEY]: nextRetained } : {}),
        configCanonicalMigrated: {
          configDir: rawConfigDir,
          platform,
          migratedAtMs: Date.now(),
        },
        ...(legacyEvidence.length
          ? { legacyConfigMaterializedEvidence: legacyEvidence }
          : {}),
        legacyConfigPrefixes: legacyPrefixes,
        dirtyPaths: dirtyList,
      },
    });
    return migrated;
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
    conflictInlineBytes?: Record<string, ConflictInlineBytes>;
    extraMetaPut?: Record<string, unknown>;
    extraMetaDelete?: string[];
  }): Promise<void> {
    const touchConflicts =
      !!args.conflicts?.length || !!args.removeConflicts?.length;
    const conflictPlan = touchConflicts
      ? normalizeConflictWritePlan({
          existing: this.conflictRows,
          upsert: args.conflicts,
          removeIds: args.removeConflicts,
          inlineBytes: args.conflictInlineBytes,
        })
      : undefined;
    const retainedInput =
      args.retainedUnrecovered !== undefined
        ? args.retainedUnrecovered
        : args.extraMetaDelete?.includes(RETAINED_META_KEY)
          ? []
          : args.extraMetaPut && RETAINED_META_KEY in args.extraMetaPut
            ? parseRetainedRows(args.extraMetaPut[RETAINED_META_KEY])
            : undefined;
    const retainedPlan =
      retainedInput !== undefined
        ? normalizeRetainedWritePlan({
            existing: this.retainedEntries,
            next: retainedInput,
          })
        : undefined;
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      m.put(args.boxVal, args.boxMetaKey);
      m.put(args.marker, args.markerMetaKey);
      if (args.planIndex !== undefined)
        m.put(args.planIndex, "epochJoinPlanIndexV1");
      for (const [k, v] of Object.entries(args.extraMetaPut ?? {})) {
        if (k === RETAINED_META_KEY) continue;
        m.put(v, k);
      }
      for (const k of args.extraMetaDelete ?? []) {
        if (k === RETAINED_META_KEY) continue;
        m.delete(k);
      }
      if (retainedPlan) applyRetainedWritePlanInTx(m, retainedPlan);
      if (conflictPlan) applyConflictWritePlanInTx(m, conflictPlan, false);
    });
    if (conflictPlan) {
      this.conflictRows.clear();
      for (const [id, entry] of conflictPlan.nextRows)
        this.conflictRows.set(id, entry);
    }
    if (retainedPlan) this.setRetainedEntries(retainedPlan.nextEntries);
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
      contentCommit?: {
        deviceId: string;
        seq: number;
        createdAtMs?: number;
        path?: string;
      };
    }[];
    blameOps?: BlameTxOp[];
    conflicts: ConflictEntry[];
    conflictInlineBytes?: Record<string, ConflictInlineBytes>;
    seen: Seen;
    deviceId: string;
    snapshotCreatedAtMs: number;
    rootRecordSha256: string;
    scopeSkipped: ScopeSkipped;
    caseAliases?: CaseAliases;
    attachmentState?: AttachmentState;
    admissionCursor?: unknown;
    admissionCursorPut?: AdmissionCursorPut;
    planIndex?: unknown;
    retainedUnrecovered?: RetainedUnrecoveredRecord[];
    conflictSidecarProofs?: ConflictSidecarTakeoverProof[];
    extraMetaPut?: Record<string, unknown>;
    extraMetaDelete?: string[];
  }): Promise<void> {
    const rows = args.files.map((f) => ({
      path: normalizeSyncPath(f.path).path,
      foldPath: normalizeSyncPath(f.path).foldPath,
      mtimeMs: f.mtimeMs,
      blob: parse(BlobRef, f.blob),
      lastCommit: { ...f.lastCommit },
      ...(f.contentCommit ? { contentCommit: { ...f.contentCommit } } : {}),
    }));
    const conflictPlan = normalizeConflictWritePlan({
      existing: this.conflictRows,
      upsert: args.conflicts,
      inlineBytes: args.conflictInlineBytes,
      replaceAll: true,
    });
    const joinRetainedInput =
      args.retainedUnrecovered !== undefined
        ? args.retainedUnrecovered
        : args.extraMetaDelete?.includes(RETAINED_META_KEY)
          ? []
          : args.extraMetaPut && RETAINED_META_KEY in args.extraMetaPut
            ? parseRetainedRows(args.extraMetaPut[RETAINED_META_KEY])
            : undefined;
    const joinRetainedPlan =
      joinRetainedInput !== undefined
        ? normalizeRetainedWritePlan({
            existing: this.retainedEntries,
            next: joinRetainedInput,
          })
        : undefined;
    // 14-10 真实逐版本载荷接管校验：仅当旧旁键实际字节与证明一致、且新事务确定写入或保留相同 SHA-256 与长度的字节时，才授予删除资格。
    const preservedTargetDigests = new Set<string>();
    for (const [, bytes] of conflictPlan.bytePuts) {
      preservedTargetDigests.add(`${await sha256(bytes)}:${bytes.byteLength}`);
    }
    const retainedTargetDigests = new Set<string>();
    const retainedPutKeys = new Set<string>();
    for (const [key, bytes] of joinRetainedPlan?.bytePuts ?? []) {
      retainedPutKeys.add(key);
      retainedTargetDigests.add(`${await sha256(bytes)}:${bytes.byteLength}`);
    }
    for (const entry of joinRetainedPlan?.nextEntries.values() ?? []) {
      for (const existingKey of [
        entry.inlineBytesKey,
        entry.copyInlineBytesKey,
      ]) {
        if (!existingKey || retainedPutKeys.has(existingKey)) continue;
        const raw = await this.meta<unknown>(existingKey);
        const rawBytes =
          raw instanceof Uint8Array
            ? new Uint8Array(raw)
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : undefined;
        if (rawBytes) {
          retainedTargetDigests.add(
            `${await sha256(rawBytes)}:${rawBytes.byteLength}`
          );
        }
      }
    }
    const provenDeletableKeys = new Set<string>();
    for (const proof of args.conflictSidecarProofs ?? []) {
      const sig = `${proof.plainSha256}:${proof.byteLength}`;
      const targetOk =
        proof.target === "preserved-conflict"
          ? preservedTargetDigests.has(sig)
          : retainedTargetDigests.has(sig);
      if (!targetOk)
        throw new Error(
          `冲突旁键接管证明无效（新事务未持久化匹配字节）：${proof.oldKey}`
        );
      const existingRaw = await this.meta<unknown>(proof.oldKey);
      if (existingRaw !== undefined) {
        const existingBytes =
          existingRaw instanceof Uint8Array
            ? new Uint8Array(existingRaw)
            : existingRaw instanceof ArrayBuffer
              ? new Uint8Array(existingRaw)
              : undefined;
        if (
          !existingBytes ||
          existingBytes.byteLength !== proof.byteLength ||
          (await sha256(existingBytes)) !== proof.plainSha256
        ) {
          throw new Error(
            `旧冲突旁键内容与接管证明不符，拒绝删除：${proof.oldKey}`
          );
        }
      }
      provenDeletableKeys.add(proof.oldKey);
    }
    const actualConflictByteKeys = (
      await request<IDBValidKey[]>(
        this.db
          .transaction("meta")
          .objectStore("meta")
          .getAllKeys(conflictKeyRange(CONFLICT_BYTES_PREFIX))
      )
    ).map((k) => String(k));
    for (const key of actualConflictByteKeys) {
      if (
        !conflictPlan.preservedByteKeys.has(key) &&
        !provenDeletableKeys.has(key)
      ) {
        throw new Error(`拒绝删除未经真实载荷接管证明的冲突旁键：${key}`);
      }
    }
    let txAbortError: Error | undefined;
    try {
      await write(this.db, stores, (tx) => {
        const files = tx.objectStore("files");
        files.clear();
        for (const row of rows) files.put(row);
        tx.objectStore("outbox").clear();
        tx.objectStore("pending").clear();
        tx.objectStore("textBaseCache").clear();
        const blameStore = tx.objectStore("blame");
        blameStore.clear();
        if (args.blameOps?.length) {
          applyBlameOpsInTx(blameStore, args.blameOps);
        }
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
        if (args.attachmentState)
          m.put(args.attachmentState, "attachmentState");
        if (Object.keys(args.scopeSkipped).length)
          m.put(args.scopeSkipped, "scopeSkipped");
        else m.delete("scopeSkipped");
        if (args.caseAliases && Object.keys(args.caseAliases).length)
          m.put(args.caseAliases, "caseAliases");
        else m.delete("caseAliases");
        m.delete("bulkRestore");
        m.delete("salvage");
        m.delete("resolution");
        applyConflictWritePlanInTx(
          m,
          conflictPlan,
          true,
          provenDeletableKeys,
          (key) => {
            txAbortError = new Error(
              `拒绝删除未经真实载荷接管证明的冲突旁键：${key}`
            );
          }
        );
        m.delete("dirtyPaths");
        m.put(args.rootRecordSha256, "appliedRootSha256");
        m.put(true, "admissionEnabled");
        m.delete("admissionCursor");
        if (args.admissionCursor !== undefined)
          m.put(args.admissionCursor, "admissionCursor");
        if (args.admissionCursorPut)
          applyCursorMergeInTx(m, args.admissionCursorPut);
        if (args.planIndex !== undefined)
          m.put(args.planIndex, "epochJoinPlanIndexV1");
        for (const [k, v] of Object.entries(args.extraMetaPut ?? {})) {
          if (k === RETAINED_META_KEY) continue;
          m.put(v, k);
        }
        for (const k of args.extraMetaDelete ?? []) {
          if (k === RETAINED_META_KEY) continue;
          m.delete(k);
        }
        if (joinRetainedPlan) applyRetainedWritePlanInTx(m, joinRetainedPlan);
        m.put(args.boxVal, args.boxMetaKey);
        m.put(args.marker, args.markerMetaKey);
      });
    } catch (err) {
      throw txAbortError ?? err;
    }
    this.clearRows();
    for (const row of rows) this.setRow(row);
    this.pendingTextTouches.clear();
    this.lastTextTouchAtMs = 0;
    this.blameStagedCount = undefined;
    if (args.attachmentState)
      this.attachmentStateCache = normalizeAttachmentState(
        args.attachmentState
      );
    this.conflictRows.clear();
    for (const [id, entry] of conflictPlan.nextRows)
      this.conflictRows.set(id, entry);
    if (joinRetainedPlan) this.setRetainedEntries(joinRetainedPlan.nextEntries);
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
    conflictInlineBytes?: Record<string, ConflictInlineBytes>;
    caseAliases?: CaseAliases;
    ready?: EpochReadyForSync;
    admissionCursorPut?: AdmissionCursorPut;
  }): Promise<void> {
    const conflictPlan = args.conflicts
      ? normalizeConflictWritePlan({
          existing: this.conflictRows,
          upsert: args.conflicts,
          inlineBytes: args.conflictInlineBytes,
          replaceAll: true,
        })
      : undefined;
    const completeRetainedPlan =
      args.retainedUnrecovered !== undefined
        ? normalizeRetainedWritePlan({
            existing: this.retainedEntries,
            next: parseRetainedRows(args.retainedUnrecovered),
          })
        : undefined;
    await write(this.db, ["meta"], (tx) => {
      const m = tx.objectStore("meta");
      m.delete(args.markerMetaKey);
      m.delete(args.boxMetaKey);
      for (const k of args.extraMetaDelete ?? []) {
        if (k === RETAINED_META_KEY) continue;
        m.delete(k);
      }
      if (completeRetainedPlan)
        applyRetainedWritePlanInTx(m, completeRetainedPlan);
      if (conflictPlan) applyConflictWritePlanInTx(m, conflictPlan, true);
      if (args.caseAliases !== undefined) {
        if (Object.keys(args.caseAliases).length)
          m.put(args.caseAliases, "caseAliases");
        else m.delete("caseAliases");
      }
      if (args.ready !== undefined) m.put(args.ready, "epochReadyForSync");
      if (args.admissionCursorPut)
        applyCursorMergeInTx(m, args.admissionCursorPut);
    });
    if (conflictPlan) {
      this.conflictRows.clear();
      for (const [id, entry] of conflictPlan.nextRows)
        this.conflictRows.set(id, entry);
    }
    if (completeRetainedPlan)
      this.setRetainedEntries(completeRetainedPlan.nextEntries);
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
      ...(f.contentCommit ? { contentCommit: { ...f.contentCommit } } : {}),
    }));
    const touchConflicts =
      !!batch.conflicts?.length || !!batch.removeConflicts?.length;
    const conflictPlan = touchConflicts
      ? normalizeConflictWritePlan({
          existing: this.conflictRows,
          upsert: batch.conflicts,
          removeIds: batch.removeConflicts,
          inlineBytes: batch.conflictInlineBytes,
        })
      : undefined;
    const commitRetainedInput =
      batch.metaPut && RETAINED_META_KEY in batch.metaPut
        ? parseRetainedRows(batch.metaPut[RETAINED_META_KEY])
        : batch.metaDelete?.includes(RETAINED_META_KEY)
          ? []
          : undefined;
    const retainedPlan =
      commitRetainedInput !== undefined
        ? normalizeRetainedWritePlan({
            existing: this.retainedEntries,
            next: commitRetainedInput,
          })
        : undefined;
    const baseStores = batch.clearTextBaseCache
      ? stores.slice(0, 5)
      : stores.slice(0, 4);
    const hasBlameOps = !!batch.clearBlame || !!batch.blameOps?.length;
    const touchedStores = hasBlameOps ? [...baseStores, "blame"] : baseStores;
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
      if (batch.caseAliases !== undefined) {
        if (Object.keys(batch.caseAliases).length)
          m.put(batch.caseAliases, "caseAliases");
        else m.delete("caseAliases");
      }
      if (batch.attachmentState !== undefined) {
        const normalized = normalizeAttachmentState(batch.attachmentState);
        if (isAttachmentStateEmpty(normalized)) m.delete("attachmentState");
        else m.put(normalized, "attachmentState");
      }
      if (batch.clearTextBaseCache) tx.objectStore("textBaseCache").clear();
      for (const key of batch.metaDelete ?? []) {
        if (key === RETAINED_META_KEY) continue;
        m.delete(key);
      }
      for (const [k, v] of Object.entries(batch.metaPut ?? {})) {
        if (k === RETAINED_META_KEY) continue;
        m.put(v, k);
      }
      if (retainedPlan) applyRetainedWritePlanInTx(m, retainedPlan);
      if (conflictPlan) applyConflictWritePlanInTx(m, conflictPlan, false);
      if (batch.admissionCursorPut)
        applyCursorMergeInTx(m, batch.admissionCursorPut);
      applyDirtyPathsInTx(m, batch.addDirtyPaths, batch.removeDirtyPaths);
      if (hasBlameOps) {
        const blameStore = tx.objectStore("blame");
        if (batch.clearBlame) blameStore.clear();
        if (batch.blameOps?.length) {
          applyBlameOpsInTx(blameStore, batch.blameOps);
        }
      }
    });
    if (batch.replaceFiles) this.clearRows();
    for (const path of remove) this.deleteRow(path);
    for (const row of rows) this.setRow(row);
    if (batch.clearTextBaseCache) {
      this.pendingTextTouches.clear();
      this.lastTextTouchAtMs = 0;
    }
    if (hasBlameOps) this.blameStagedCount = undefined;
    if (batch.attachmentState !== undefined)
      this.attachmentStateCache = normalizeAttachmentState(
        batch.attachmentState
      );
    if (conflictPlan) {
      this.conflictRows.clear();
      for (const [id, entry] of conflictPlan.nextRows)
        this.conflictRows.set(id, entry);
    }
    if (retainedPlan) this.setRetainedEntries(retainedPlan.nextEntries);
  }
  private pendingTextTouches = new Set<string>();
  private lastTextTouchAtMs = 0;
  private blameStagedCount?: number;
  private touch(fn: (cache: IDBObjectStore, used: number) => void, step = 1) {
    return write(this.db, ["textBaseCache", "meta"], (tx) => {
      const meta = tx.objectStore("meta");
      const counter = meta.get("cacheAccess") as IDBRequest<number | undefined>;
      counter.onsuccess = () => {
        const base = counter.result ?? 0;
        const used = base + step;
        meta.put(used, "cacheAccess");
        fn(tx.objectStore("textBaseCache"), used);
      };
    });
  }
  async cacheText(path: string, blobId: string, text: string) {
    if (!normalizeSyncPath(path).foldPath.endsWith(".md")) return;
    const bytes = await gzip(utf8(text));
    if (bytes.length > this.limit) return;
    const pendingTouches =
      this.pendingTextTouches.size > 0
        ? [...this.pendingTextTouches]
        : undefined;
    if (pendingTouches) {
      this.pendingTextTouches.clear();
      this.lastTextTouchAtMs = Date.now();
    }
    const bump = pendingTouches?.length ? 2 : 1;
    await this.touch((cache, used) => {
      const writeAndTrim = () => {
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
      };
      if (!pendingTouches?.length) {
        writeAndTrim();
        return;
      }
      const touchUsed = used - 1;
      let remaining = pendingTouches.length;
      for (const id of pendingTouches) {
        const req = cache.get(id) as IDBRequest<Cached | undefined>;
        req.onsuccess = () => {
          if (req.result) cache.put({ ...req.result, used: touchUsed });
          remaining--;
          if (remaining === 0) writeAndTrim();
        };
      }
    }, bump);
  }
  async readText(blobId: string) {
    const row = await request<Cached | undefined>(
      this.db
        .transaction("textBaseCache")
        .objectStore("textBaseCache")
        .get(blobId)
    );
    if (!row) return;
    // 17. Throttle approximate LRU touch writes (flush every >=50 hits or >=60s) to cut IDB write amplification.
    this.pendingTextTouches.add(blobId);
    const now = Date.now();
    if (
      this.pendingTextTouches.size >= 50 ||
      (this.lastTextTouchAtMs > 0 && now - this.lastTextTouchAtMs >= 60_000)
    ) {
      const batch = [...this.pendingTextTouches];
      this.pendingTextTouches.clear();
      this.lastTextTouchAtMs = now;
      void this.touch((cache, used) => {
        for (const id of batch) {
          const req = cache.get(id) as IDBRequest<Cached | undefined>;
          req.onsuccess = () => {
            if (req.result) cache.put({ ...req.result, used });
          };
        }
      }).catch(() => undefined);
    } else if (this.lastTextTouchAtMs === 0) {
      this.lastTextTouchAtMs = now;
    }
    return decode(await gunzip(row.bytes));
  }
  // 15. Blame table operations are strictly keyed on-demand; StateStore.open() never calls getAll() on blame.
  async getBlameCur(path: string): Promise<BlameCurRecord | undefined> {
    return request<BlameCurRecord | undefined>(
      this.db.transaction("blame").objectStore("blame").get(blameCurKey(path))
    );
  }
  async putBlameCur(path: string, record: BlameCurRecord): Promise<void> {
    await write(this.db, ["blame"], (tx) => {
      tx.objectStore("blame").put(record, blameCurKey(path));
    });
  }
  async deleteBlameCur(path: string): Promise<void> {
    await write(this.db, ["blame"], (tx) => {
      tx.objectStore("blame").delete(blameCurKey(path));
    });
  }
  async getBlameStaged(path: string): Promise<BlameStagedRecord | undefined> {
    return request<BlameStagedRecord | undefined>(
      this.db
        .transaction("blame")
        .objectStore("blame")
        .get(blameStagedKey(path))
    );
  }
  async putBlameStaged(path: string, record: BlameStagedRecord): Promise<void> {
    const key = blameStagedKey(path);
    const trimmed: BlameStagedRecord =
      record.textGz && estimateBlameRecordSize(record) > BLAME_STAGED_MAX_BYTES
        ? {
            plainSha256: record.plainSha256,
            blame: record.blame,
            updatedAtMs: record.updatedAtMs,
          }
        : record;
    const range = IDBKeyRange.bound(
      BLAME_STAGED_PREFIX,
      `${BLAME_STAGED_PREFIX}\uffff`
    );
    if (this.blameStagedCount === undefined) {
      this.blameStagedCount = await request<number>(
        this.db.transaction("blame").objectStore("blame").count(range)
      );
    }
    const existing = await this.getBlameStaged(path);
    const predictedCount = this.blameStagedCount + (existing ? 0 : 1);
    const shouldTrim = predictedCount > BLAME_STAGED_MAX_ENTRIES + 16;
    await write(this.db, ["blame"], (tx) => {
      const store = tx.objectStore("blame");
      store.put(trimmed, key);
      if (!shouldTrim) return;
      const entries: Array<{ key: string; updatedAtMs: number }> = [];
      const cursorReq = store.openCursor(range);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const val = cursor.value as Partial<BlameStagedRecord> | undefined;
          entries.push({
            key: String(cursor.key),
            updatedAtMs:
              typeof val?.updatedAtMs === "number" ? val.updatedAtMs : 0,
          });
          cursor.continue();
          return;
        }
        if (entries.length <= BLAME_STAGED_MAX_ENTRIES) return;
        entries.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
        const dropCount = entries.length - BLAME_STAGED_MAX_ENTRIES;
        for (let i = 0; i < dropCount; i++) {
          if (entries[i].key !== key) store.delete(entries[i].key);
        }
      };
    });
    // 18. Only mutate/invalidate cached count after the transaction commits.
    this.blameStagedCount = shouldTrim ? undefined : predictedCount;
  }
  async deleteBlameStaged(path: string): Promise<void> {
    const existing = await this.getBlameStaged(path);
    await write(this.db, ["blame"], (tx) => {
      tx.objectStore("blame").delete(blameStagedKey(path));
    });
    if (existing && this.blameStagedCount !== undefined) {
      this.blameStagedCount = Math.max(0, this.blameStagedCount - 1);
    }
  }
  async getBlameHist(
    epochKey: string,
    deviceId: string,
    seq: number,
    path: string
  ): Promise<BlameHistRecord | undefined> {
    const key = blameHistKey(epochKey, deviceId, seq, path);
    const row = await request<BlameHistRecord | undefined>(
      this.db.transaction("blame").objectStore("blame").get(key)
    );
    if (!row) return undefined;
    const now = Date.now();
    // 18. Throttle blameHist usedAtMs write-back (10 min window) to avoid IDB writes on hot reads.
    if (now - row.usedAtMs < 10 * 60_000) return row;
    const updated: BlameHistRecord = { ...row, usedAtMs: now };
    void write(this.db, ["blame"], (tx) => {
      tx.objectStore("blame").put(updated, key);
    }).catch(() => undefined);
    return updated;
  }
  async putBlameHist(
    epochKey: string,
    deviceId: string,
    seq: number,
    path: string,
    blame: CompactFileBlame,
    estimated?: boolean
  ): Promise<void> {
    const key = blameHistKey(epochKey, deviceId, seq, path);
    const size = JSON.stringify(blame).length;
    if (size > BLAME_HIST_MAX_BYTES) return;
    const record: BlameHistRecord = {
      blame,
      ...(estimated ? { estimated: true as const } : {}),
      usedAtMs: Date.now(),
      size,
    };
    await write(this.db, ["blame"], (tx) => {
      const store = tx.objectStore("blame");
      const existingReq = store.get(key) as IDBRequest<
        BlameHistRecord | undefined
      >;
      existingReq.onsuccess = () => {
        const existing = existingReq.result;
        if (estimated && existing && !existing.estimated) return;
        store.put(record, key);
        const entries: Array<{ key: string; usedAtMs: number; size: number }> =
          [];
        const cursorReq = store.openCursor(
          IDBKeyRange.bound(BLAME_HIST_PREFIX, `${BLAME_HIST_PREFIX}\uffff`)
        );
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            const val = cursor.value as Partial<BlameHistRecord> | undefined;
            entries.push({
              key: String(cursor.key),
              usedAtMs: typeof val?.usedAtMs === "number" ? val.usedAtMs : 0,
              size: typeof val?.size === "number" ? val.size : 0,
            });
            cursor.continue();
            return;
          }
          entries.sort((a, b) => b.usedAtMs - a.usedAtMs);
          let totalSize = 0;
          let kept = 0;
          for (const item of entries) {
            if (
              kept < BLAME_HIST_MAX_ENTRIES &&
              totalSize + item.size <= BLAME_HIST_MAX_BYTES
            ) {
              kept++;
              totalSize += item.size;
            } else if (item.key !== key) {
              store.delete(item.key);
            }
          }
        };
      };
    });
  }
}
