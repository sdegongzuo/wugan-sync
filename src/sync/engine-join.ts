import { absenceReason } from "../core/attachments";
import {
  type CompactFileBlame,
  decodeFileBlame,
  encodeFileBlame,
  isBlameTextPath,
  type LineOrigin,
  makeEditOrigin,
  makeMergedOrigin,
  splitLines,
} from "../core/blame";
import { normalizeSyncPath } from "../core/path";
import { diffBlame } from "../core/patience-diff";
import type {
  BlobRef,
  ConflictEntry,
  ConflictVersion,
  Op,
} from "../core/schema";
import { unpackFile } from "../crypto/blob";
import {
  type Bytes,
  decode,
  random,
  randomUUID,
  sha256,
  utf8,
} from "../crypto/bytes";
import { base64, from64 } from "../crypto/keys";
import { parseSecretKey } from "../crypto/secret-key";
import {
  type CaseAliases,
  type ConflictInlineBytes,
  type ConflictRole,
  type ConflictSidecarTakeoverProof,
  EPOCH_LOCAL_SOURCE_META_KEY,
  isEpochLocalSource,
  type PendingResolution,
  PULL_CURSOR,
  PULL_PLAN,
  type StateStore,
} from "../local/state-store";
import { checkAbort, type RemoteStore } from "../remote/store";
import { admitHashKey, type computeAdmissionState } from "./admission";
import {
  admissionCursorMapKey,
  admissionCursorOf,
  readAdmission,
} from "./admission-io";
import {
  applyBlameOpsToL1,
  buildBlameCurOpsFromMap,
  clearBlameL1,
  isRecordLineBlameEnabled,
  resolveBlameFromCommit,
  resolveMergedOrigins,
} from "./blame";
import { reviewBatch } from "./bulk-guard";
import {
  mergeTextWithProvenance,
  shortConflictPath,
} from "./conflict-resolver";
import { conflictId, decodeBytesBase64, encodeBytesBase64 } from "./conflicts";
import type { SyncEngine } from "./engine";
import {
  deriveEpochBoxKek,
  EpochBoxError,
  type EpochBoxRecord,
  isEpochBoxRecord,
  openEpochBoxWithKek,
  sealEpochBoxWithKek,
} from "./epoch-box";
import {
  CAPACITY_C7_PRESERVE_META_KEY,
  type CapacityPreservedEdit,
  CUTOVER_BOX_META_KEY,
  CUTOVER_INDEX_META_KEY,
  capacityPreserveBytesValid,
  isCapacityPreserveRecord,
} from "./epoch-cutover";
import {
  assertDurableHeldPaths as assertDurableHeldPathsShared,
  assertUniqueAliasPhysicalOwnership,
  EPOCH_FRESH_INIT_MARKER_META_KEY,
  EPOCH_JOIN_BOX_META_KEY,
  EPOCH_JOIN_MARKER_META_KEY,
  EPOCH_JOIN_PLAN_INDEX_KEY,
  EPOCH_JOIN_RECEIPTS_META_KEY,
  EPOCH_SUPERSEDED_JOIN_BOX_META_KEY,
  EpochJoinCorruptBoxError,
  EpochJoinInProgressError,
  type EpochJoinReceipt,
  type EpochJoinReceiptsMap,
  getEpochFreshInitMarker,
  getRetainedUnrecoveredPaths,
  isDurableHeldConflict,
  isRetainedHeldRecord,
  parseEpochJoinMarker,
  type RetainedUnrecoveredRecord,
  retainedBytesFingerprint,
  retainedFingerprint,
} from "./epoch-join-guard";
import {
  diskOrigin,
  FRESH_MATERIALIZATION_KEY,
  freshJournal,
  type MaterializationOrigin,
  materializationOrigin,
} from "./epoch-materialization";
import { commitKeyFor, rootRecordKeyFor } from "./epoch-ns";
import { loadEpochTreeAtFrontier } from "./epoch-root";
import {
  type Change,
  resume as outboxResume,
  publishManyWithPermit,
} from "./outbox";
import { blobKey, commitKey, paths as opPaths, readCommit } from "./protocol";
import { takeoverPullPlanForJoin } from "./pull-writes";
import type { VaultSession } from "./vault";
import { verifiedSourceAdmission } from "./vault-v2";

export { EpochJoinCorruptBoxError, EpochJoinInProgressError };

export const EPOCH_JOIN_PURPOSE = "epoch-join" as const;
export { EPOCH_JOIN_PLAN_INDEX_KEY };

type JoinPlanIndexRecord = {
  version: 2;
  txId: string;
  deviceId?: string;
  vaultId?: string;
  targetEpoch?: number;
  targetEpochId: string;
  targetRootRecordSha256?: string;
  boxDataSha256: string;
  recordedAtMs: number;
  paths: Record<string, JoinPathPlan>;
  priorFiles: Record<string, PriorJoinFile>;
  baseInlineByPath: Record<string, string>;
  rFrontier: Record<string, number>;
  rRows: Record<string, JoinBaseR>;
  heldConflictPaths?: string[];
  retainedExtra?: RetainedUnrecoveredRecord[];
  oldCaseAliases?: CaseAliases;
  nextCaseAliases?: CaseAliases;
};

// 10-1 全局保全记录按内容键去重：同一 txId 整体替换，跨事务相同材料不重复
function retainedRecordKey(r: RetainedUnrecoveredRecord): string {
  const raw = [...(r.rawEntries ?? [])].sort().join("\u0001");
  const inlineFp =
    r.inlineDigest ??
    (r.inlineBytes
      ? `b:${retainedBytesFingerprint(r.inlineBytes)}`
      : r.inlineBytesBase64
        ? retainedFingerprint(r.inlineBytesBase64)
        : "");
  const copyFp =
    r.copyDigest ??
    (r.copyInlineBytes
      ? `b:${retainedBytesFingerprint(r.copyInlineBytes)}`
      : r.copyInlineBase64
        ? retainedFingerprint(r.copyInlineBase64)
        : "");
  return JSON.stringify([
    normalizeSyncPath(r.path).path,
    r.sourceKind ?? "",
    inlineFp,
    copyFp,
    r.deleted ? 1 : 0,
    r.unrecovered ? 1 : 0,
    raw,
  ]);
}
function mergeRetainedForTx(
  existing: RetainedUnrecoveredRecord[],
  txId: string,
  txRecords: RetainedUnrecoveredRecord[]
): RetainedUnrecoveredRecord[] {
  const base = existing.filter((r) => r.txId !== txId);
  const seen = new Set(base.map(retainedRecordKey));
  for (const r of txRecords) {
    const k = retainedRecordKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    base.push(r);
  }
  return base;
}

function planIndexRecordFor(
  tx: EpochJoinTx,
  boxDataSha256: string,
  recordedAtMs: number
): JoinPlanIndexRecord {
  return {
    version: 2,
    txId: tx.txId,
    deviceId: tx.newDeviceId,
    vaultId: tx.vaultId,
    targetEpoch: tx.targetEpoch,
    targetEpochId: tx.targetEpochId,
    targetRootRecordSha256: tx.rootRecordSha256,
    boxDataSha256,
    recordedAtMs,
    paths: JSON.parse(JSON.stringify(tx.paths)) as Record<string, JoinPathPlan>,
    priorFiles: JSON.parse(JSON.stringify(tx.priorFiles)) as Record<
      string,
      PriorJoinFile
    >,
    baseInlineByPath: { ...tx.baseInlineByPath },
    rFrontier: { ...tx.rFrontier },
    rRows: JSON.parse(JSON.stringify(tx.rRows)) as Record<string, JoinBaseR>,
    heldConflictPaths: [...tx.heldConflictPaths],
    retainedExtra: JSON.parse(
      JSON.stringify(tx.retainedExtra ?? [])
    ) as RetainedUnrecoveredRecord[],
    ...(tx.oldCaseAliases && Object.keys(tx.oldCaseAliases).length
      ? {
          oldCaseAliases: JSON.parse(
            JSON.stringify(tx.oldCaseAliases)
          ) as CaseAliases,
        }
      : {}),
    ...(tx.nextCaseAliases && Object.keys(tx.nextCaseAliases).length
      ? {
          nextCaseAliases: JSON.parse(
            JSON.stringify(tx.nextCaseAliases)
          ) as CaseAliases,
        }
      : {}),
  };
}

function parsePlanIndexRecord(
  raw: unknown,
  marker: { txId: string; targetEpochId?: string; boxDataSha256: string },
  legacyTxId: string
): { record: JoinPlanIndexRecord; full: boolean } | null {
  if (!isRecord(raw)) return null;
  if (!isRecord(raw.paths)) return null;
  if (raw.version === 1) {
    if (
      raw.txId !== marker.txId ||
      raw.targetEpochId !== marker.targetEpochId ||
      raw.boxDataSha256 !== marker.boxDataSha256
    )
      return null;
    const paths: Record<string, JoinPathPlan> = {};
    for (const [p, pl] of Object.entries(raw.paths)) {
      if (
        !isRecord(pl) ||
        typeof pl.intent !== "string" ||
        typeof pl.stage !== "string"
      )
        return null;
      paths[p] = {
        intent: pl.intent as JoinIntent,
        baseR: null,
        rFrontierRef: legacyTxId,
        expectedLocalSha256:
          typeof pl.expectedLocalSha256 === "string"
            ? pl.expectedLocalSha256
            : null,
        planDiskSha256:
          typeof pl.planDiskSha256 === "string" ? pl.planDiskSha256 : null,
        stage: pl.stage as JoinStage,
      };
    }
    return {
      record: {
        version: 2,
        txId: marker.txId,
        targetEpochId: marker.targetEpochId ?? legacyTxId,
        boxDataSha256: marker.boxDataSha256,
        recordedAtMs:
          typeof raw.recordedAtMs === "number" ? raw.recordedAtMs : 0,
        paths,
        priorFiles: {},
        baseInlineByPath: {},
        rFrontier: {},
        rRows: {},
        heldConflictPaths: [],
        retainedExtra: [],
      },
      full: false,
    };
  }
  if (raw.version !== 2) return null;
  if (
    raw.txId !== marker.txId ||
    raw.targetEpochId !== marker.targetEpochId ||
    (raw.targetEpoch !== undefined &&
      (typeof raw.targetEpoch !== "number" ||
        !Number.isSafeInteger(raw.targetEpoch))) ||
    (raw.targetRootRecordSha256 !== undefined &&
      typeof raw.targetRootRecordSha256 !== "string") ||
    raw.boxDataSha256 !== marker.boxDataSha256 ||
    !isRecord(raw.priorFiles) ||
    !isRecord(raw.baseInlineByPath) ||
    !isRecord(raw.rFrontier) ||
    !isRecord(raw.rRows) ||
    (raw.heldConflictPaths !== undefined &&
      (!Array.isArray(raw.heldConflictPaths) ||
        !raw.heldConflictPaths.every((x) => typeof x === "string"))) ||
    (raw.retainedExtra !== undefined &&
      (!Array.isArray(raw.retainedExtra) ||
        !raw.retainedExtra.every(
          (x) => isRecord(x) && typeof x.path === "string"
        )))
  )
    return null;
  for (const pl of Object.values(raw.paths)) {
    if (
      !isRecord(pl) ||
      typeof pl.intent !== "string" ||
      typeof pl.stage !== "string"
    )
      return null;
  }
  return {
    record: raw as unknown as JoinPlanIndexRecord,
    full: true,
  };
}
export class EpochJoinGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochJoinGateError";
  }
}

export type JoinBaseR = {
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
};

export type JoinIntent =
  "clean-align" | "replay-put" | "replay-delete" | "keep-conflict" | "skip";

export type JoinStage = "decided" | "disk-applied" | "replay-queued" | "done";

export type JoinPathPlan = {
  intent: JoinIntent;
  baseR: JoinBaseR | null;
  rFrontierRef: string;
  expectedLocalSha256: string | null;
  planDiskSha256: string | null;
  physicalPath?: string;
  plannedBytesInlineBase64?: string;
  plannedMtimeMs?: number;
  stagedBlame?: CompactFileBlame;
  deleteBaseBlob?: BlobRef;
  stage: JoinStage;
  conflictId?: string;
  conflictCopyPath?: string;
  outboxSeqs?: number[];
};

function replayState(
  path: string,
  plan: JoinPathPlan,
  receipts: EpochJoinReceipt[],
  deviceId: string,
  epochId: string,
  state: StateStore,
  admission: ReturnType<typeof computeAdmissionState> | null,
  admitted: boolean,
  diskSha?: string | null
): "planned" | "applied" | "admitted" | "settled" | "unknown" {
  if (admitted) return "admitted";
  const receipt = receipts.find((r) =>
    r.items.some(
      (it) =>
        it.path === path &&
        (plan.intent === "replay-delete"
          ? it.kind === "delete"
          : it.kind === "put" && it.plainSha256 === plan.planDiskSha256)
    )
  );
  const file = state.files.get(path);
  if (receipt) {
    if (
      !admission ||
      receipt.deviceId !== deviceId ||
      receipt.commitKey !== commitKeyFor(deviceId, receipt.seq, epochId) ||
      !/^[a-f0-9]{64}$/i.test(receipt.commitSha256) ||
      (admission.frozenCommitHashes ?? admission.admittedHashes).get(
        admitHashKey(deviceId, receipt.seq)
      ) !== receipt.commitSha256 ||
      (plan.intent === "replay-delete"
        ? !!file
        : file?.lastCommit.deviceId !== deviceId ||
          file.lastCommit.seq !== receipt.seq ||
          file.blob.plainSha256 !== plan.planDiskSha256)
    )
      return "unknown";
    return "settled";
  }
  if (
    plan.stage === "done" ||
    (file?.lastCommit.deviceId === deviceId &&
      file.lastCommit.seq !== plan.baseR?.lastCommit.seq)
  )
    return "unknown";
  if (plan.intent === "replay-delete" && plan.baseR && !file) return "unknown";
  if (
    plan.stage !== "decided" ||
    (diskSha !== undefined &&
      diskSha === plan.planDiskSha256 &&
      plan.planDiskSha256 !== plan.expectedLocalSha256)
  )
    return "applied";
  return "planned";
}

export type PriorJoinFile = {
  path: string;
  plainSha256: string;
  blob: BlobRef;
  mtimeMs: number;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};

export type EpochJoinTx = {
  v: 1;
  txId: string;
  vaultId: string;
  targetEpoch: number;
  targetEpochId: string;
  rootRecordSha256: string;
  rootRecordKey: string;
  newDeviceId: string;
  phase: "prepared" | "state-installed";
  createdAtMs: number;
  priorFiles: Record<string, PriorJoinFile>;
  oldOutbox: unknown[];
  oldPending: unknown[];
  oldConflicts: ConflictEntry[];
  oldResolution: unknown;
  oldScopeSkipped: Record<
    string,
    {
      materializedSha256: string | null;
      kind?: "put" | "delete" | "rename-source" | "rename-target";
      target?: string;
    }
  >;
  oldCaseAliases?: CaseAliases;
  nextCaseAliases?: CaseAliases;
  rFrontier: Record<string, number>;
  rRows: Record<string, JoinBaseR>;
  rootSnapshotSeen: Record<string, number>;
  rootSnapshotCreatedAtMs: number;
  preservedConflictIds: string[];
  heldConflictPaths: string[];
  unrecoveredConflictPaths: string[];
  unresolvedConflictsRaw: string[];
  retainedExtra?: RetainedUnrecoveredRecord[];
  capacityArchived?: boolean;
  baseInlineByPath: Record<string, string>;
  awaitingDeleteConfirm?: boolean;
  paths: Record<string, JoinPathPlan>;
};

export type EpochJoinResult =
  | {
      status: "completed";
      txId: string;
      pulledCommits: number;
      retainedUnrecoveredCount?: number;
      unrecoveredByteCount?: number;
    }
  | {
      status: "awaiting-delete-confirm";
      txId: string;
      pendingDeletes: string[];
    };

export type JoinDiskLike = {
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  apply(
    op: import("../core/schema").Op,
    content?: Bytes,
    expected?: string | null
  ): Promise<void>;
  list?():
    | { path: string; size: number; mtimeMs: number }[]
    | Promise<{ path: string; size: number; mtimeMs: number }[]>;
  assertOutboundAllowed?(): void;
  ignored?(path: string): boolean;
  exceedsLimit?(size: number, path?: string): boolean;
  size?(path: string): Promise<number | null> | number | null;
};

type BoxSession = {
  kek: CryptoKey;
  saltBoxB64: string;
  saltKekB64: string;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function assertDurableHeldPaths(
  heldPaths: string[],
  retained: RetainedUnrecoveredRecord[],
  conflicts: ConflictEntry[],
  unrecoveredPaths: string[],
  unresolvedRaw: string[]
) {
  try {
    assertDurableHeldPathsShared({
      heldPaths,
      retained,
      conflicts,
      unrecoveredPaths,
      unresolvedRaw,
      context: "纪元加入违反终态不变量",
    });
  } catch (err) {
    throw new EpochJoinGateError(
      err instanceof Error ? err.message : String(err)
    );
  }
}

export function validateEpochJoinTxShape(v: unknown): EpochJoinTx {
  if (
    !isRecord(v) ||
    v.v !== 1 ||
    typeof v.txId !== "string" ||
    typeof v.targetEpochId !== "string"
  )
    throw new EpochJoinCorruptBoxError("EpochJoinTx 结构损坏");
  if (v.phase !== "prepared" && v.phase !== "state-installed")
    throw new EpochJoinCorruptBoxError("EpochJoinTx phase 无效");
  if (
    !isRecord(v.paths) ||
    !isRecord(v.priorFiles) ||
    !isRecord(v.rRows) ||
    !isRecord(v.rFrontier)
  )
    throw new EpochJoinCorruptBoxError("EpochJoinTx 路径或基线字段损坏");
  return v as unknown as EpochJoinTx;
}

async function readJoinBoxRaw(state: StateStore): Promise<{
  marker: NonNullable<ReturnType<typeof parseEpochJoinMarker>>;
  rec: EpochBoxRecord;
} | null> {
  const markerRaw = await state.getMeta<unknown>(EPOCH_JOIN_MARKER_META_KEY);
  const boxRaw = await state.getMeta<unknown>(EPOCH_JOIN_BOX_META_KEY);
  const hasMarker = markerRaw !== undefined && markerRaw !== null;
  const hasBox = boxRaw !== undefined && boxRaw !== null;
  if (!hasMarker && !hasBox) return null;
  if (hasMarker !== hasBox)
    throw new EpochJoinCorruptBoxError(
      "epochJoinMarker 与加密盒缺一，fail-closed 拒绝猜测恢复"
    );
  const marker = parseEpochJoinMarker(markerRaw);
  if (!marker || !isEpochBoxRecord(boxRaw))
    throw new EpochJoinCorruptBoxError("加密盒结构损坏");
  if ((await sha256(boxRaw.data)) !== marker.boxDataSha256)
    throw new EpochJoinCorruptBoxError("加密盒密文哈希与 marker 绑定不符");
  return { marker, rec: boxRaw };
}

export async function hasEpochJoinInProgress(
  state: StateStore
): Promise<boolean> {
  return (await readJoinBoxRaw(state)) !== null;
}

function toInlineVersion(v: ConflictVersion, bytes: Bytes): ConflictVersion {
  return {
    inlineBase64: encodeBytesBase64(bytes),
    deviceId: v.deviceId,
    ...(v.seq !== undefined ? { seq: v.seq } : {}),
    createdAtMs: v.createdAtMs,
    plainSha256: v.plainSha256,
    plainSize: v.plainSize,
  };
}

function stripDanglingInlineKey(v: ConflictVersion): ConflictVersion {
  const { inlineBytesKey: _dropped, ...rest } = v;
  return { ...rest };
}

async function persistJoinBox(
  state: StateStore,
  boxSess: BoxSession,
  tx: EpochJoinTx,
  opts?: { conflicts?: ConflictEntry[]; removeConflicts?: string[] }
): Promise<void> {
  const rec = await sealEpochBoxWithKek({
    kek: boxSess.kek,
    appId: state.vaultAppId,
    vaultId: tx.vaultId,
    recordId: tx.txId,
    purpose: EPOCH_JOIN_PURPOSE,
    saltBoxB64: boxSess.saltBoxB64,
    saltKekB64: boxSess.saltKekB64,
    value: tx,
  });
  const dataHash = await sha256(rec.data);
  // 10-2 未裁决保全与盒/marker/计划索引同一事务落账，独立于 join 完成
  const retained = mergeRetainedForTx(
    state.getRetainedUnrecovered(),
    tx.txId,
    tx.retainedExtra ?? []
  );
  await state.writeEpochJoinBoxMarker({
    boxMetaKey: EPOCH_JOIN_BOX_META_KEY,
    boxVal: rec,
    markerMetaKey: EPOCH_JOIN_MARKER_META_KEY,
    marker: {
      txId: tx.txId,
      boxDataSha256: dataHash,
      phase: tx.phase,
      targetEpochId: tx.targetEpochId,
    },
    expectedDataSha256: dataHash,
    planIndex: planIndexRecordFor(tx, dataHash, tx.createdAtMs),
    retainedUnrecovered: retained,
    ...(opts?.conflicts?.length ? { conflicts: opts.conflicts } : {}),
    ...(opts?.removeConflicts?.length
      ? { removeConflicts: opts.removeConflicts }
      : {}),
  });
}

function isTextPath(path: string, bytes: Bytes): boolean {
  if (bytes.includes(0)) return false;
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".md") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".json") ||
    lower.endsWith(".canvas") ||
    lower.endsWith(".css") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml")
  );
}

function localBlobStub(sha: string, size: number, epochId?: string): BlobRef {
  return {
    kind: "single",
    blobId: sha,
    plainSha256: sha,
    plainSize: size,
    cipherSize: size,
    ...(epochId ? { epochId } : {}),
  };
}

async function fetchBlobPlain(args: {
  remote: RemoteStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  vaultId: string;
  blob: BlobRef;
  epochId: string | undefined;
  chunkWidth: 2 | 4;
  signal?: AbortSignal;
}): Promise<Bytes> {
  return unpackFile(
    args.keys,
    args.vaultId,
    args.blob,
    async (hash, chunk) => {
      const obj = await args.remote.get(blobKey(hash, args.epochId), {
        signal: args.signal,
        chunk,
      });
      if (!obj) throw new Error(`远端 Blob 不存在: ${hash}`);
      return new Uint8Array(obj.body) as Bytes;
    },
    args.chunkWidth,
    args.epochId
  );
}

type ConflictPreservation = {
  preserved: ConflictEntry[];
  heldPaths: string[];
  unrecoveredPaths: string[];
  unresolvedRaw: string[];
  partialRetained: Omit<RetainedUnrecoveredRecord, "txId">[];
  conflictSidecarProofs: ConflictSidecarTakeoverProof[];
};

async function preserveOldConflicts(args: {
  oldConflicts: ConflictEntry[];
  conflictInlineBytes?: Record<string, ConflictInlineBytes>;
  state: StateStore;
  disk: JoinDiskLike;
  remote: RemoteStore;
  priorSession?: VaultSession;
  session: VaultSession;
  chunkWidth: 2 | 4;
  signal?: AbortSignal;
}): Promise<ConflictPreservation> {
  const {
    oldConflicts,
    conflictInlineBytes,
    state,
    disk,
    remote,
    priorSession,
    session,
    chunkWidth,
    signal,
  } = args;
  const preserved: ConflictEntry[] = [];
  const heldPaths = new Set<string>();
  const unrecoveredPaths = new Set<string>();
  const unresolvedRaw: string[] = [];
  const partialRetained: Omit<RetainedUnrecoveredRecord, "txId">[] = [];
  const conflictSidecarProofs = new Map<string, ConflictSidecarTakeoverProof>();
  const addSidecarProof = async (
    oldKey: string | undefined,
    bytes: Bytes | null,
    target: ConflictSidecarTakeoverProof["target"]
  ) => {
    if (!oldKey || !bytes) return;
    conflictSidecarProofs.set(oldKey, {
      oldKey,
      plainSha256: await sha256(bytes),
      byteLength: bytes.byteLength,
      target,
    });
  };

  const tryDiskMatch = async (
    path: string,
    sha: string,
    atMs: number
  ): Promise<Bytes | null> => {
    for (const p of [path, shortConflictPath(path, atMs)]) {
      try {
        const d = await disk.read?.(p);
        if (d && (await sha256(d.data)) === sha) return d.data;
      } catch {}
    }
    return null;
  };

  const readVersion = async (
    v: ConflictVersion,
    path: string,
    preferDisk: boolean,
    detectedAtMs: number,
    entryId?: string,
    role?: ConflictRole
  ): Promise<Bytes | null> => {
    checkAbort(signal);
    const provided =
      entryId && role ? conflictInlineBytes?.[entryId]?.[role] : undefined;
    if (provided !== undefined) {
      if ((await sha256(provided)) === v.plainSha256) return provided;
    }
    if (entryId && role && v.inlineBytesKey) {
      // 27-7 旁键读取异常或摘要不符必须阻断纪元加入并完整保留旧旁键，严禁吞错降级为不可恢复。
      let b: Bytes | undefined;
      try {
        b = await state.readConflictVersionBytes(entryId, role);
      } catch (err) {
        throw new EpochJoinGateError(
          `读取冲突旁键失败，已阻断纪元加入并保留现场（${v.inlineBytesKey}）：${String(err)}`
        );
      }
      if (b !== undefined) {
        if ((await sha256(b)) !== v.plainSha256) {
          throw new EpochJoinGateError(
            `冲突旁键载荷摘要不符，已阻断纪元加入并保留现场：${v.inlineBytesKey}`
          );
        }
        return b;
      }
      const rawSidecar = await state.getMeta<unknown>(v.inlineBytesKey);
      if (rawSidecar !== undefined) {
        throw new EpochJoinGateError(
          `冲突旁键载荷损坏，已阻断纪元加入并保留现场：${v.inlineBytesKey}`
        );
      }
    }
    if (v.inlineBase64 !== undefined) {
      try {
        const b = decodeBytesBase64(v.inlineBase64);
        if ((await sha256(b)) === v.plainSha256) return b;
      } catch {}
    }
    if (preferDisk) {
      const fromDisk = await tryDiskMatch(path, v.plainSha256, detectedAtMs);
      if (fromDisk) return fromDisk;
    }
    if (v.blob) {
      const bEpoch = v.blob.epochId;
      const useSession =
        priorSession && (priorSession.epochId ?? undefined) === bEpoch
          ? priorSession
          : (session.epochId ?? undefined) === bEpoch
            ? session
            : null;
      if (useSession) {
        try {
          return await fetchBlobPlain({
            remote,
            keys: useSession.keys,
            vaultId: useSession.vaultId,
            blob: v.blob,
            epochId: bEpoch,
            chunkWidth,
            signal,
          });
        } catch {}
      }
    }
    return tryDiskMatch(path, v.plainSha256, detectedAtMs);
  };

  for (const entry of oldConflicts) {
    // 27-5 仅 local-held 冲突或无法恢复的冲突进入 heldPaths；可完整内联保存的 converged 仅保留历史分歧。
    if (isDurableHeldConflict(entry)) heldPaths.add(entry.path);
    const curB = await readVersion(
      entry.current,
      entry.path,
      entry.mode === "local-held",
      entry.detectedAtMs,
      entry.id,
      "current"
    );
    const othB = await readVersion(
      entry.other,
      entry.path,
      false,
      entry.detectedAtMs,
      entry.id,
      "other"
    );
    let baseB: Bytes | null = null;
    if (entry.baseVersion) {
      baseB = await readVersion(
        entry.baseVersion,
        entry.path,
        false,
        entry.detectedAtMs,
        entry.id,
        "base"
      );
    } else if (entry.baseBlob) {
      const oldEpoch = entry.baseBlob.epochId ?? priorSession?.epochId;
      try {
        const src =
          priorSession && (priorSession.epochId ?? undefined) === oldEpoch
            ? priorSession
            : (session.epochId ?? undefined) === oldEpoch
              ? session
              : null;
        if (src)
          baseB = await fetchBlobPlain({
            remote,
            keys: src.keys,
            vaultId: src.vaultId,
            blob: entry.baseBlob,
            epochId: oldEpoch,
            chunkWidth,
            signal,
          });
      } catch {}
    }
    if (!curB || !othB) {
      heldPaths.add(entry.path);
      // 27-6 逐版本载荷所有权接管：任何已成功读出的 current/other/base 字节立即转为自包含 retained 持久记录，
      // 严禁在 replaceAll 删除旧 conflict-bytes 旁键后丢失唯一载荷或遗留悬空 inlineBytesKey。
      const materializedEntry: ConflictEntry = {
        ...entry,
        current: curB
          ? toInlineVersion(entry.current, curB)
          : stripDanglingInlineKey(entry.current),
        other: othB
          ? toInlineVersion(entry.other, othB)
          : stripDanglingInlineKey(entry.other),
        ...(baseB
          ? {
              baseVersion: {
                inlineBase64: encodeBytesBase64(baseB),
                deviceId: entry.baseVersion?.deviceId ?? entry.other.deviceId,
                ...(entry.baseVersion?.seq !== undefined
                  ? { seq: entry.baseVersion.seq }
                  : {}),
                createdAtMs:
                  entry.baseVersion?.createdAtMs ?? entry.detectedAtMs,
                plainSha256: await sha256(baseB),
                plainSize: baseB.length,
              },
            }
          : entry.baseVersion
            ? { baseVersion: stripDanglingInlineKey(entry.baseVersion) }
            : {}),
      };
      const rawSnapshot = JSON.stringify(materializedEntry);
      unresolvedRaw.push(rawSnapshot);
      unrecoveredPaths.add(entry.path);
      const nowMs = Date.now();
      const recoveredRoles: Array<{
        role: "current" | "other" | "base";
        bytes: Bytes;
      }> = [];
      if (curB) recoveredRoles.push({ role: "current", bytes: curB });
      if (othB) recoveredRoles.push({ role: "other", bytes: othB });
      if (baseB) recoveredRoles.push({ role: "base", bytes: baseB });
      for (const item of recoveredRoles) {
        partialRetained.push({
          path: entry.path,
          recordedAtMs: nowMs,
          rawEntries: [rawSnapshot],
          inlineBytesBase64: encodeBytesBase64(item.bytes),
          unrecovered: false,
          sourceKind: `partial-conflict-${item.role}`,
        });
      }
      await addSidecarProof(
        entry.current.inlineBytesKey,
        curB,
        "retained-sidecar"
      );
      await addSidecarProof(
        entry.other.inlineBytesKey,
        othB,
        "retained-sidecar"
      );
      await addSidecarProof(
        entry.baseVersion?.inlineBytesKey,
        baseB,
        "retained-sidecar"
      );
      continue;
    }
    const next: ConflictEntry = {
      id: entry.id,
      path: entry.path,
      kind: entry.kind,
      mode: entry.mode,
      current: toInlineVersion(entry.current, curB),
      other: toInlineVersion(entry.other, othB),
      detectedAtMs: entry.detectedAtMs,
    };
    if (baseB) {
      next.baseVersion = {
        inlineBase64: encodeBytesBase64(baseB),
        deviceId: entry.baseVersion?.deviceId ?? entry.other.deviceId,
        ...(entry.baseVersion?.seq !== undefined
          ? { seq: entry.baseVersion.seq }
          : {}),
        createdAtMs: entry.baseVersion?.createdAtMs ?? entry.detectedAtMs,
        plainSha256: await sha256(baseB),
        plainSize: baseB.length,
      };
    } else {
      next.baseUnavailable = true;
    }
    await addSidecarProof(
      entry.current.inlineBytesKey,
      curB,
      "preserved-conflict"
    );
    await addSidecarProof(
      entry.other.inlineBytesKey,
      othB,
      "preserved-conflict"
    );
    await addSidecarProof(
      entry.baseVersion?.inlineBytesKey,
      baseB,
      "preserved-conflict"
    );
    preserved.push(next);
  }
  return {
    preserved,
    heldPaths: [...heldPaths],
    unrecoveredPaths: [...unrecoveredPaths],
    unresolvedRaw,
    partialRetained,
    conflictSidecarProofs: [...conflictSidecarProofs.values()],
  };
}

type DecisionDeps = {
  tx: EpochJoinTx;
  state: StateStore;
  disk: JoinDiskLike;
  remote: RemoteStore;
  session: VaultSession;
  priorSession?: VaultSession;
  chunkWidth: 2 | 4;
  heldPathSet: Set<string>;
  extraConflicts: Map<string, ConflictEntry>;
  allConflictsExistingIds: Set<string>;
  signal?: AbortSignal;
};

async function readPriorPlain(
  deps: DecisionDeps,
  p: string
): Promise<Bytes | null> {
  const prior = deps.tx.priorFiles[p];
  if (!prior) return null;
  const cachedInline = deps.tx.baseInlineByPath[p];
  if (cachedInline) {
    const b = decodeBytesBase64(cachedInline);
    if ((await sha256(b)) === prior.plainSha256) return b;
  }
  try {
    const cacheId =
      prior.blob.kind === "single"
        ? prior.blob.blobId
        : prior.blob.manifestBlobId;
    const cachedText = await deps.state.readText(cacheId);
    if (cachedText !== undefined) {
      const b = utf8(cachedText);
      if ((await sha256(b)) === prior.plainSha256) {
        deps.tx.baseInlineByPath[p] = encodeBytesBase64(b);
        return b;
      }
    }
  } catch {}
  if (prior.blob) {
    const bEpoch = prior.blob.epochId;
    const src =
      deps.priorSession && (deps.priorSession.epochId ?? undefined) === bEpoch
        ? deps.priorSession
        : (deps.session.epochId ?? undefined) === bEpoch
          ? deps.session
          : null;
    if (src) {
      try {
        const b = await fetchBlobPlain({
          remote: deps.remote,
          keys: src.keys,
          vaultId: src.vaultId,
          blob: prior.blob,
          epochId: bEpoch,
          chunkWidth: deps.chunkWidth,
          signal: deps.signal,
        });
        if ((await sha256(b)) === prior.plainSha256) {
          deps.tx.baseInlineByPath[p] = encodeBytesBase64(b);
          return b;
        }
      } catch {}
    }
  }
  return null;
}

async function readNewEpochBlob(
  deps: DecisionDeps,
  blob: BlobRef
): Promise<Bytes> {
  return fetchBlobPlain({
    remote: deps.remote,
    keys: deps.session.keys,
    vaultId: deps.session.vaultId,
    blob,
    epochId: deps.session.epochId,
    chunkWidth: deps.chunkWidth,
    signal: deps.signal,
  });
}

// 16-10 跨纪元大小写别名接管与终态归约器：严格输出互斥逐路径终态，禁止已退役别名回流到普通三方循环读取同 fold 胜方。
export type InterruptedAliasTakeoverState =
  | {
      kind: "owned";
      logicalPath: string;
      localPath: string;
      materializedSha256: string | null;
      origin: MaterializationOrigin;
    }
  | {
      kind: "retired";
      logicalPath: string;
      localPath: string;
      origin: "target";
    }
  | {
      kind: "held";
      logicalPath: string;
      localPath: string;
      materializedSha256: string | null;
      origin: "edited" | "unknown";
      missingOnDisk: boolean;
    };

export type AliasJoinTerminalDecision =
  | {
      kind: "retired-consumed";
      releaseLocalPathToRemote: boolean;
    }
  | {
      kind: "re-owned-materialize";
      materializedSha256: null;
      oldPhysicalDisposition:
        | "none"
        | "release-clean"
        | "hold-edited"
        | "hold-missing-on-new";
    }
  | {
      kind: "owned-skip";
      nextMaterializedSha256: string | null;
    }
  | {
      kind: "owned-clean-align";
      expectedLocalSha256: string | null;
      planDiskSha256: string | null;
      keepNextAlias: boolean;
      nextMaterializedSha256: string | null;
    }
  | {
      kind: "held";
      reason: "edited-copy" | "missing-copy";
      keepNextAlias: boolean;
      nextMaterializedSha256: string | null;
    };

export function reduceInterruptedAliasPlan(args: {
  logicalPath: string;
  physicalPath: string;
  beforeSha256: string | null;
  targetSha256: string | null;
  applied: boolean;
  actualSha256: string | null;
  physicalIgnored: boolean;
}): InterruptedAliasTakeoverState {
  const {
    logicalPath,
    physicalPath,
    beforeSha256,
    targetSha256,
    applied,
    actualSha256,
    physicalIgnored,
  } = args;
  if (physicalIgnored) {
    return {
      kind: "owned",
      logicalPath,
      localPath: physicalPath,
      materializedSha256: applied ? targetSha256 : beforeSha256,
      origin: "before",
    };
  }
  const origin = materializationOrigin(
    beforeSha256,
    targetSha256,
    actualSha256,
    applied
  );
  if (origin === "target") {
    if (targetSha256 === null) {
      return {
        kind: "retired",
        logicalPath,
        localPath: physicalPath,
        origin: "target",
      };
    }
    return {
      kind: "owned",
      logicalPath,
      localPath: physicalPath,
      materializedSha256: targetSha256,
      origin: "target",
    };
  }
  if (origin === "before") {
    return {
      kind: "owned",
      logicalPath,
      localPath: physicalPath,
      materializedSha256: beforeSha256,
      origin: "before",
    };
  }
  return {
    kind: "held",
    logicalPath,
    localPath: physicalPath,
    materializedSha256: applied ? targetSha256 : beforeSha256,
    origin,
    missingOnDisk: actualSha256 === null,
  };
}

export function decideAliasJoinTerminal(args: {
  state: InterruptedAliasTakeoverState;
  remotePresent: boolean;
  remoteSha256: string | null;
  remoteHasLocalPath: boolean;
  localPathOccupiedByOther?: boolean;
  copyIgnored: boolean;
  copyActualSha256: string | null;
  physicalAlreadyHeld: boolean;
}): AliasJoinTerminalDecision {
  const {
    state,
    remotePresent,
    remoteSha256,
    remoteHasLocalPath,
    copyIgnored,
    copyActualSha256,
    physicalAlreadyHeld,
  } = args;
  const occupiedByOther = args.localPathOccupiedByOther ?? remoteHasLocalPath;

  if (state.kind === "retired") {
    if (!remotePresent) {
      return {
        kind: "retired-consumed",
        releaseLocalPathToRemote: occupiedByOther,
      };
    }
    return {
      kind: "re-owned-materialize",
      materializedSha256: null,
      oldPhysicalDisposition: "none",
    };
  }

  // 16-11 全局物理路径唯一所有权：当原物理副本路径 Q（按 fold 规范化）已被另一独立认证逻辑路径或其他别名占用，
  // 且本逻辑路径在新纪元仍存在时，严禁任何状态（owned/held/ignored/same-digest）复用 Q；
  // 必须将本逻辑路径迁往全局唯一的新物理路径，同时无损处理原 Q 上的干净旧副本或用户编辑。
  if (remotePresent && occupiedByOther) {
    if (physicalAlreadyHeld) {
      return {
        kind: "re-owned-materialize",
        materializedSha256: null,
        oldPhysicalDisposition: "none",
      };
    }
    if (state.kind === "held") {
      if (state.missingOnDisk || copyActualSha256 === null) {
        return {
          kind: "re-owned-materialize",
          materializedSha256: null,
          oldPhysicalDisposition: "hold-missing-on-new",
        };
      }
      return {
        kind: "re-owned-materialize",
        materializedSha256: null,
        oldPhysicalDisposition: "hold-edited",
      };
    }
    const expectedMatSha = state.materializedSha256;
    const copyEdited =
      !copyIgnored &&
      copyActualSha256 !== null &&
      (expectedMatSha === null || copyActualSha256 !== expectedMatSha);
    const copyClean =
      !copyIgnored &&
      copyActualSha256 !== null &&
      expectedMatSha !== null &&
      copyActualSha256 === expectedMatSha;
    if (copyEdited) {
      return {
        kind: "re-owned-materialize",
        materializedSha256: null,
        oldPhysicalDisposition: "hold-edited",
      };
    }
    if (copyClean) {
      return {
        kind: "re-owned-materialize",
        materializedSha256: null,
        oldPhysicalDisposition: "release-clean",
      };
    }
    return {
      kind: "re-owned-materialize",
      materializedSha256: null,
      oldPhysicalDisposition: "none",
    };
  }

  if (physicalAlreadyHeld) {
    if (!remotePresent) {
      return {
        kind: "retired-consumed",
        releaseLocalPathToRemote: false,
      };
    }
    return {
      kind: "owned-skip",
      nextMaterializedSha256: state.materializedSha256,
    };
  }

  if (state.kind === "held") {
    if (state.missingOnDisk || copyActualSha256 === null) {
      if (!remotePresent) {
        return {
          kind: "retired-consumed",
          releaseLocalPathToRemote: occupiedByOther,
        };
      }
      return {
        kind: "held",
        reason: "missing-copy",
        keepNextAlias: true,
        nextMaterializedSha256: state.materializedSha256,
      };
    }
    if (
      remotePresent &&
      remoteSha256 !== null &&
      copyActualSha256 === remoteSha256
    ) {
      return {
        kind: "owned-skip",
        nextMaterializedSha256: remoteSha256,
      };
    }
    return {
      kind: "held",
      reason: "edited-copy",
      keepNextAlias: remotePresent,
      nextMaterializedSha256: state.materializedSha256,
    };
  }

  const expectedMatSha = state.materializedSha256;
  const copyEdited =
    !copyIgnored &&
    copyActualSha256 !== null &&
    (expectedMatSha === null || copyActualSha256 !== expectedMatSha);
  const copyClean =
    !copyIgnored &&
    copyActualSha256 !== null &&
    expectedMatSha !== null &&
    copyActualSha256 === expectedMatSha;

  if (!remotePresent) {
    if (copyIgnored || copyActualSha256 === null) {
      return {
        kind: "retired-consumed",
        releaseLocalPathToRemote: occupiedByOther,
      };
    }
    if (copyEdited) {
      return {
        kind: "held",
        reason: "edited-copy",
        keepNextAlias: false,
        nextMaterializedSha256: null,
      };
    }
    if (copyClean && occupiedByOther) {
      return {
        kind: "retired-consumed",
        releaseLocalPathToRemote: true,
      };
    }
    if (copyClean) {
      return {
        kind: "owned-clean-align",
        expectedLocalSha256: copyActualSha256,
        planDiskSha256: null,
        keepNextAlias: false,
        nextMaterializedSha256: null,
      };
    }
    return {
      kind: "retired-consumed",
      releaseLocalPathToRemote: occupiedByOther,
    };
  }

  if (copyIgnored) {
    return {
      kind: "owned-skip",
      nextMaterializedSha256: expectedMatSha,
    };
  }
  if (
    copyActualSha256 !== null &&
    remoteSha256 !== null &&
    copyActualSha256 === remoteSha256
  ) {
    return {
      kind: "owned-skip",
      nextMaterializedSha256: remoteSha256,
    };
  }
  if (copyEdited) {
    return {
      kind: "held",
      reason: "edited-copy",
      keepNextAlias: true,
      nextMaterializedSha256: expectedMatSha,
    };
  }
  if (copyClean) {
    return {
      kind: "owned-clean-align",
      expectedLocalSha256: copyActualSha256,
      planDiskSha256: remoteSha256,
      keepNextAlias: true,
      nextMaterializedSha256: expectedMatSha,
    };
  }
  if (expectedMatSha !== null && remoteSha256 === expectedMatSha) {
    return {
      kind: "owned-skip",
      nextMaterializedSha256: expectedMatSha,
    };
  }
  return {
    kind: "owned-clean-align",
    expectedLocalSha256: null,
    planDiskSha256: remoteSha256,
    keepNextAlias: true,
    nextMaterializedSha256: expectedMatSha,
  };
}

async function availableJoinCopyPath(
  disk: JoinDiskLike,
  tx: EpochJoinTx,
  path: string,
  atMs: number,
  extraTaken?: ReadonlySet<string>
): Promise<string> {
  const base = normalizeSyncPath(shortConflictPath(path, atMs)).path;
  const takenFolds = extraTaken
    ? new Set(
        Array.from(extraTaken, (taken) => normalizeSyncPath(taken).foldPath)
      )
    : undefined;
  for (let n = 0; n < 1000; n++) {
    let candidate = base;
    if (n > 0) {
      const dot = base.lastIndexOf(".");
      const pos = dot > base.lastIndexOf("/") + 1 ? dot : base.length;
      candidate = `${base.slice(0, pos)}-${n}${base.slice(pos)}`;
    }
    const takenInPlan = Object.values(tx.paths).some(
      (pl) => pl.conflictCopyPath === candidate || pl.physicalPath === candidate
    );
    const takenExtra =
      extraTaken?.has(candidate) ||
      takenFolds?.has(normalizeSyncPath(candidate).foldPath);
    if (
      !takenInPlan &&
      !takenExtra &&
      !disk.ignored?.(candidate) &&
      !(await disk.read?.(candidate))
    )
      return candidate;
  }
  throw new EpochJoinGateError("无法分配冲突副本文件名");
}

type RawPathDecision = {
  plan: JoinPathPlan;
  conflictEntry?: ConflictEntry;
};

async function decideJoinPath(
  deps: DecisionDeps,
  p: string,
  observed?: { data: Bytes; mtimeMs: number }
): Promise<RawPathDecision> {
  const { tx, disk } = deps;
  const baseR: JoinBaseR | null = tx.rRows[p] ? { ...tx.rRows[p] } : null;
  const prior = tx.priorFiles[p];
  const hasP = !!prior;
  const skipBase = { baseR, rFrontierRef: tx.txId };
  if (tx.oldScopeSkipped[p] !== undefined || disk.ignored?.(p)) {
    return {
      plan: {
        ...skipBase,
        intent: "skip",
        expectedLocalSha256: null,
        planDiskSha256: null,
        stage: "done",
      },
    };
  }
  let lBytes: Bytes | null = null;
  let lMtimeOf = Date.now();
  try {
    const read = observed ?? (await disk.read?.(p));
    lBytes = read ? read.data : null;
    if (read) lMtimeOf = read.mtimeMs;
  } catch {
    return {
      plan: {
        ...skipBase,
        intent: "skip",
        expectedLocalSha256: null,
        planDiskSha256: null,
        stage: "done",
      },
    };
  }
  const lMtime = lBytes ? lMtimeOf : Date.now();
  const lSha = lBytes ? await sha256(lBytes) : null;
  const lPresent = lBytes !== null;
  const rSha = baseR?.blob.plainSha256 ?? null;
  const pSha = prior?.plainSha256 ?? null;
  let deletedIntent = false;
  if (hasP && !lPresent) {
    const second = await disk.read?.(p);
    deletedIntent = second === null;
  }

  const clean = (
    targetSha: string | null,
    targetMtime?: number
  ): RawPathDecision => ({
    plan: {
      ...skipBase,
      intent: "clean-align",
      expectedLocalSha256: lSha,
      planDiskSha256: targetSha,
      ...(targetMtime !== undefined ? { plannedMtimeMs: targetMtime } : {}),
      ...(targetSha === null
        ? prior
          ? { deleteBaseBlob: prior.blob }
          : {}
        : {}),
      stage: "decided",
    },
  });

  // ① held 冲突保护路径
  if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) {
    return {
      plan: {
        ...skipBase,
        intent: "keep-conflict",
        expectedLocalSha256: lSha,
        planDiskSha256: lSha,
        ...(lBytes
          ? { plannedBytesInlineBase64: encodeBytesBase64(lBytes) }
          : {}),
        stage: "done",
      },
    };
  }
  // ② L === R 已收敛
  if (lPresent && rSha !== null && lSha === rSha) return clean(lSha);
  // ③ 本地无编辑 L === P 对齐到 R
  if (lPresent && hasP && lSha === pSha) return clean(rSha, baseR?.mtimeMs);
  // ④ 本地无文件且非删除意图
  if (!lPresent && !deletedIntent) return clean(rSha, baseR?.mtimeMs);
  // ⑤ 本地删除意图
  if (deletedIntent) {
    if (!baseR) return clean(null);
    if (rSha === pSha) {
      return {
        plan: {
          ...skipBase,
          intent: "replay-delete",
          expectedLocalSha256: null,
          planDiskSha256: null,
          ...(baseR.blob ? { deleteBaseBlob: baseR.blob } : {}),
          stage: "decided",
        },
      };
    }
    return clean(rSha, baseR.mtimeMs);
  }
  // ⑥ 远端未改 R === P、本地已改 L !== P
  if (lPresent && lBytes && baseR && hasP && rSha === pSha) {
    return {
      plan: {
        ...skipBase,
        intent: "replay-put",
        expectedLocalSha256: lSha,
        planDiskSha256: lSha,
        plannedMtimeMs: lMtime,
        stage: "decided",
      },
    };
  }
  // ⑧ 本地 L 存在但 R 不存在
  if (lPresent && lBytes && !baseR) {
    if (!hasP)
      return {
        plan: {
          ...skipBase,
          intent: "replay-put",
          expectedLocalSha256: lSha,
          planDiskSha256: lSha,
          plannedMtimeMs: lMtime,
          stage: "decided",
        },
      };
    if (lSha === pSha) return clean(null);
    return {
      plan: {
        ...skipBase,
        intent: "replay-put",
        expectedLocalSha256: lSha,
        planDiskSha256: lSha,
        plannedMtimeMs: lMtime,
        stage: "decided",
      },
    };
  }

  // ⑦ 并发双改或本地新文件与 R 碰撞
  if (lPresent && lBytes && baseR) {
    let mergedOut: Bytes | undefined;
    let mergedStagedBlame: CompactFileBlame | undefined;
    if (hasP) {
      const baseB = await readPriorPlain(deps, p);
      if (baseB && isTextPath(p, lBytes) && isTextPath(p, baseB)) {
        try {
          const rB = await readNewEpochBlob(deps, baseR.blob);
          if (isTextPath(p, rB)) {
            const localText = decode(lBytes);
            const baseText = decode(baseB);
            const remoteText = decode(rB);
            const mergedRes = mergeTextWithProvenance(
              localText,
              baseText,
              remoteText,
              {
                local: { deviceId: tx.newDeviceId, createdAtMs: lMtime },
                remote: {
                  deviceId: baseR.lastCommit.deviceId,
                  createdAtMs: baseR.lastCommit.createdAtMs ?? baseR.mtimeMs,
                },
              }
            );
            if (mergedRes !== undefined) {
              mergedOut = utf8(mergedRes.text);
              if (isBlameTextPath(p)) {
                try {
                  let remoteOrigins: LineOrigin[] | undefined;
                  try {
                    const rcRef: {
                      deviceId: string;
                      seq: number;
                      createdAtMs?: number;
                      path?: string;
                    } = baseR.contentCommit ?? baseR.lastCommit;
                    const ck = commitKey(
                      rcRef.deviceId,
                      rcRef.seq,
                      deps.session.epochId
                    );
                    const cObj = await deps.remote.get(ck, {
                      signal: deps.signal,
                    });
                    if (cObj) {
                      const rc = await readCommit(
                        deps.session,
                        new Uint8Array(cObj.body),
                        rcRef.deviceId,
                        rcRef.seq
                      );
                      const compact = rc.blame
                        ? resolveBlameFromCommit(
                            rc,
                            p,
                            baseR.blob.plainSha256,
                            rcRef.path
                          )
                        : undefined;
                      if (compact) remoteOrigins = decodeFileBlame(compact);
                    }
                  } catch {}
                  let localOrigins: LineOrigin[] | undefined;
                  try {
                    const cur = await deps.state.getBlameCur(p);
                    if (cur) {
                      const decoded = decodeFileBlame(cur.blame);
                      if (decoded) {
                        if (
                          cur.blobSha256 === lSha &&
                          decoded.length === splitLines(localText).length
                        ) {
                          localOrigins = decoded;
                        } else if (
                          cur.blobSha256 === pSha &&
                          decoded.length === splitLines(baseText).length
                        ) {
                          localOrigins = diffBlame(
                            baseText,
                            decoded,
                            localText,
                            makeEditOrigin(tx.newDeviceId, 0, lMtime)
                          );
                        }
                      }
                    }
                  } catch {}
                  const localEpoch = deps.priorSession?.epochId ?? "1";
                  const resolved = resolveMergedOrigins({
                    mergedText: mergedRes.text,
                    sources: mergedRes.sources,
                    localOrigins,
                    remoteOrigins,
                    mergeOrigin: makeMergedOrigin(
                      tx.newDeviceId,
                      0,
                      Date.now(),
                      tx.newDeviceId
                    ),
                    crossEpoch: { localEpoch },
                  });
                  if (resolved) {
                    mergedStagedBlame = encodeFileBlame(resolved, {
                      allowZeroSeq: true,
                    });
                  }
                } catch {}
              }
            }
          }
        } catch {}
      }
    }
    if (mergedOut) {
      const mSha = await sha256(mergedOut);
      if (rSha !== null && mSha === rSha) return clean(rSha, baseR.mtimeMs);
      if (mSha === lSha) {
        return {
          plan: {
            ...skipBase,
            intent: "replay-put",
            expectedLocalSha256: lSha,
            planDiskSha256: lSha,
            plannedMtimeMs: lMtime,
            stage: "decided",
          },
        };
      }
      return {
        plan: {
          ...skipBase,
          intent: "replay-put",
          expectedLocalSha256: lSha,
          planDiskSha256: mSha,
          plannedBytesInlineBase64: encodeBytesBase64(mergedOut),
          plannedMtimeMs: lMtime,
          ...(mergedStagedBlame ? { stagedBlame: mergedStagedBlame } : {}),
          stage: "decided",
        },
      };
    }
    // 无法合并：保全 L inlineBase64 冲突项 + 本地冲突副本路径，主盘保持 local-held
    let cid = conflictId(p, tx.newDeviceId, "edit");
    if (
      deps.allConflictsExistingIds.has(cid) ||
      [...deps.extraConflicts.values()].some((e) => e.id === cid)
    )
      cid = `${cid}-${tx.txId.slice(0, 8)}`;
    deps.allConflictsExistingIds.add(cid);
    const entry: ConflictEntry = {
      id: cid,
      path: p,
      kind: "edit",
      mode: "local-held",
      current: {
        inlineBase64: encodeBytesBase64(lBytes),
        deviceId: tx.newDeviceId,
        createdAtMs: lMtime,
        plainSha256: lSha as string,
        plainSize: lBytes.length,
      },
      other: {
        blob: baseR.blob,
        deviceId: baseR.lastCommit.deviceId,
        ...(baseR.lastCommit.seq > 0 ? { seq: baseR.lastCommit.seq } : {}),
        createdAtMs: baseR.lastCommit.createdAtMs ?? baseR.mtimeMs,
        plainSha256: baseR.blob.plainSha256,
        plainSize: baseR.blob.plainSize,
      },
      ...(prior ? {} : { baseUnavailable: true as const }),
      detectedAtMs: Date.now(),
    };
    const baseB = hasP ? await readPriorPlain(deps, p) : null;
    if (baseB) {
      entry.baseVersion = {
        inlineBase64: encodeBytesBase64(baseB),
        deviceId: prior?.lastCommit.deviceId ?? tx.newDeviceId,
        ...(prior?.lastCommit.seq ? { seq: prior.lastCommit.seq } : {}),
        createdAtMs: prior?.lastCommit.createdAtMs ?? lMtime,
        plainSha256: await sha256(baseB),
        plainSize: baseB.length,
      };
      delete entry.baseUnavailable;
    } else if (!entry.baseUnavailable) {
      entry.baseUnavailable = true;
    }
    deps.extraConflicts.set(p, entry);
    deps.heldPathSet.add(p);
    tx.heldConflictPaths.push(p);
    const copyPath = await availableJoinCopyPath(
      deps.disk,
      tx,
      p,
      entry.detectedAtMs
    );
    return {
      plan: {
        ...skipBase,
        intent: "keep-conflict",
        expectedLocalSha256: lSha,
        planDiskSha256: lSha,
        plannedBytesInlineBase64: encodeBytesBase64(lBytes),
        stage: "decided",
        conflictId: cid,
        conflictCopyPath: copyPath,
      },
      conflictEntry: entry,
    };
  }
  return {
    plan: {
      ...skipBase,
      intent: "skip",
      expectedLocalSha256: lSha,
      planDiskSha256: lSha,
      stage: "done",
    },
  };
}
// 9-4 同纪元 join 与跨纪元接续共用物化归约；target===expected 时无磁盘物化动作
function joinPlanOrigin(
  plan: Pick<JoinPathPlan, "expectedLocalSha256" | "planDiskSha256" | "stage">,
  actual: string | null
): "noop" | "target" | "before" | "edited" | "unknown" {
  const expected = plan.expectedLocalSha256;
  const target = plan.planDiskSha256;
  if (expected === target) {
    if (actual === target) return "target";
    return plan.stage === "decided" ? "noop" : "edited";
  }
  return materializationOrigin(
    expected,
    target,
    actual,
    plan.stage !== "decided"
  );
}

async function buildHeldPlan(
  deps: DecisionDeps,
  p: string
): Promise<JoinPathPlan> {
  const rd = (await deps.disk.read?.(p)) ?? null;
  const lSha = rd ? await sha256(rd.data) : null;
  const bR = deps.tx.rRows[p] ? { ...deps.tx.rRows[p] } : null;
  return {
    baseR: bR,
    rFrontierRef: deps.tx.txId,
    intent: "keep-conflict",
    expectedLocalSha256: lSha,
    planDiskSha256: lSha,
    ...(rd ? { plannedBytesInlineBase64: encodeBytesBase64(rd.data) } : {}),
    stage: "done",
  };
}

// 9-5 applied 证据存在但磁盘已变：先把 P 推进到 target，再三方对账
function advancePriorToPlanTarget(
  deps: DecisionDeps,
  p: string,
  plan: JoinPathPlan
) {
  const tx = deps.tx;
  const target = plan.planDiskSha256;
  if (target === null) {
    delete tx.priorFiles[p];
    return;
  }
  if (plan.baseR && plan.baseR.blob.plainSha256 === target) {
    tx.priorFiles[p] = {
      path: p,
      plainSha256: target,
      blob: plan.baseR.blob,
      mtimeMs: plan.baseR.mtimeMs,
      lastCommit: { ...plan.baseR.lastCommit },
    };
    return;
  }
  let size =
    plan.baseR?.blob.plainSize ?? tx.priorFiles[p]?.blob.plainSize ?? 0;
  if (plan.plannedBytesInlineBase64) {
    try {
      size = decodeBytesBase64(plan.plannedBytesInlineBase64).length;
    } catch {}
  }
  const lastCommit = plan.baseR?.lastCommit ??
    tx.priorFiles[p]?.lastCommit ?? { deviceId: tx.newDeviceId, seq: 0 };
  tx.priorFiles[p] = {
    path: p,
    plainSha256: target,
    blob: localBlobStub(target, size, deps.session.epochId),
    mtimeMs: plan.plannedMtimeMs ?? plan.baseR?.mtimeMs ?? Date.now(),
    lastCommit: { ...lastCommit },
  };
}

// 9-6 物化结果不确定：真实字节或明确删除标记写入持久保留，并标记 held
async function preserveUnknownJoinPath(args: {
  tx: EpochJoinTx;
  deps: DecisionDeps;
  session: VaultSession;
  engine: SyncEngine;
  p: string;
  physicalPath?: string;
  save?: (opts?: {
    conflicts?: ConflictEntry[];
    removeConflicts?: string[];
  }) => Promise<void>;
}): Promise<void> {
  const { tx, deps, session, p } = args;
  const diskPath = args.physicalPath ?? p;
  const state = deps.state;
  const read = (await deps.disk.read?.(diskPath)) ?? null;
  const lSha = read ? await sha256(read.data) : null;
  const remoteRow = tx.rRows[p] ?? null;
  const now = Date.now();
  const record: RetainedUnrecoveredRecord = {
    path: diskPath,
    txId: tx.txId,
    recordedAtMs: now,
    sourceKind: "uncertain-materialization",
    rawEntries: [
      JSON.stringify({
        logicalPath: p,
        physicalPath: diskPath,
        local: lSha,
        remote: remoteRow?.blob ?? null,
        localPresent: !!read,
        origin: "unknown",
      }),
    ],
    ...(read
      ? { inlineBytesBase64: encodeBytesBase64(read.data) }
      : { deleted: true }),
    unrecovered: false,
  };
  tx.retainedExtra = [
    ...(tx.retainedExtra ?? []).filter(
      (r) =>
        !(r.path === diskPath && r.sourceKind === "uncertain-materialization")
    ),
    record,
  ];
  let conflictEntry: ConflictEntry | undefined;
  if (read && remoteRow) {
    const already = [
      ...state.conflicts.values(),
      ...deps.extraConflicts.values(),
    ].some((c) => c.path === diskPath && c.mode === "local-held");
    if (!already) {
      let other: ConflictVersion = {
        blob: remoteRow.blob,
        deviceId: remoteRow.lastCommit.deviceId,
        ...(remoteRow.lastCommit.seq > 0
          ? { seq: remoteRow.lastCommit.seq }
          : {}),
        createdAtMs: remoteRow.lastCommit.createdAtMs ?? remoteRow.mtimeMs,
        plainSha256: remoteRow.blob.plainSha256,
        plainSize: remoteRow.blob.plainSize,
      };
      try {
        const plain = await fetchBlobPlain({
          remote: deps.remote,
          keys: session.keys,
          vaultId: session.vaultId,
          blob: remoteRow.blob,
          epochId: session.epochId,
          chunkWidth: deps.chunkWidth,
          signal: deps.signal,
        });
        if ((await sha256(plain)) === remoteRow.blob.plainSha256)
          other = { ...other, inlineBase64: encodeBytesBase64(plain) };
      } catch {}
      let cid = conflictId(diskPath, tx.newDeviceId, "edit");
      if (deps.allConflictsExistingIds.has(cid) || state.conflicts.has(cid))
        cid = `${cid}-${tx.txId.slice(0, 8)}`;
      deps.allConflictsExistingIds.add(cid);
      const entry: ConflictEntry = {
        id: cid,
        path: diskPath,
        kind: "edit",
        mode: "local-held",
        baseUnavailable: true,
        current: {
          inlineBase64: encodeBytesBase64(read.data),
          deviceId: tx.newDeviceId,
          createdAtMs: read.mtimeMs || now,
          plainSha256: lSha as string,
          plainSize: read.data.length,
        },
        other,
        detectedAtMs: now,
      };
      deps.extraConflicts.set(`${cid}:${diskPath}`, entry);
      conflictEntry = entry;
    }
  }
  deps.heldPathSet.add(diskPath);
  if (!tx.heldConflictPaths.includes(diskPath))
    tx.heldConflictPaths.push(diskPath);
  const heldPlan: JoinPathPlan = {
    baseR: remoteRow ? { ...remoteRow } : null,
    rFrontierRef: tx.txId,
    intent: "keep-conflict",
    expectedLocalSha256: lSha,
    planDiskSha256: lSha,
    ...(read ? { plannedBytesInlineBase64: encodeBytesBase64(read.data) } : {}),
    stage: "done",
  };
  if (diskPath !== p) {
    tx.paths[p] = {
      baseR: remoteRow ? { ...remoteRow } : null,
      rFrontierRef: tx.txId,
      intent: "skip",
      expectedLocalSha256: null,
      planDiskSha256: null,
      stage: "done",
    };
    tx.paths[diskPath] = heldPlan;
  } else {
    tx.paths[p] = heldPlan;
  }
  if (args.save)
    await args.save(conflictEntry ? { conflicts: [conflictEntry] } : undefined);
}

function outboxCoversPath(
  row: { blobs: { path: string }[]; ops?: { kind: string }[] | undefined },
  p: string
): boolean {
  if (row.blobs.some((b) => b.path === p)) return true;
  for (const op of row.ops ?? []) {
    if ("path" in op && (op as { path: string }).path === p) return true;
    if ("from" in op && (op as { from: string }).from === p) return true;
  }
  void opPaths;
  return false;
}

async function executeJoinLoop(ctx: {
  engine: SyncEngine;
  tx: EpochJoinTx;
  boxSess: BoxSession;
  deps: DecisionDeps;
  confirmDeletes: boolean;
  signal?: AbortSignal;
}): Promise<
  | { status: "completed" }
  | { status: "awaiting-delete-confirm"; pendingDeletes: string[] }
> {
  const { engine, tx, boxSess, deps } = ctx;
  const { state, session } = engine;
  const disk = engine.disk as unknown as JoinDiskLike;
  const signal = ctx.signal;
  const permitBase = {
    txId: tx.txId,
    epochId: tx.targetEpochId,
    deviceId: tx.newDeviceId,
    fixedSeen: tx.rFrontier,
  };
  const save = (opts?: {
    conflicts?: ConflictEntry[];
    removeConflicts?: string[];
  }) => persistJoinBox(state, boxSess, tx, opts);
  const redecideCounts: Record<string, number> = {};
  const redecide = async (p: string) => {
    const existingPlan = tx.paths[p];
    if (existingPlan?.physicalPath) {
      await preserveUnknownJoinPath({
        tx,
        deps,
        session,
        engine,
        p,
        physicalPath: existingPlan.physicalPath,
        save,
      });
      return;
    }
    redecideCounts[p] = (redecideCounts[p] ?? 0) + 1;
    if (redecideCounts[p] > 4)
      throw new EpochJoinGateError(
        `路径在 join 期间本地内容持续变化，请稍后重试恢复: ${p}`
      );
    const d = await decideJoinPath(deps, p);
    tx.paths[p] = d.plan;
    await save(d.conflictEntry ? { conflicts: [d.conflictEntry] } : undefined);
  };

  for (let round = 0; round < 20; round++) {
    checkAbort(signal);
    // 1. 先恢复已有新纪元 Outbox（绝不重造 commit）
    const initialOutbox = await state.outbox();
    if (initialOutbox.length) {
      await outboxResume(engine, signal, false, permitBase);
    }

    // 2. 核对 admit 落账收据，已落账但未来得及标 done 的路径直接补标 done
    const allReceipts =
      (await state.getMeta<EpochJoinReceiptsMap>(
        EPOCH_JOIN_RECEIPTS_META_KEY
      )) ?? {};
    const txReceipts = Object.values(allReceipts[tx.txId] ?? {});
    const admission = txReceipts.length
      ? (await readAdmission(engine, { full: true, signal })).state
      : null;
    const receiptFor = (p: string, plan: JoinPathPlan) => {
      const status = replayState(
        p,
        plan,
        txReceipts,
        tx.newDeviceId,
        tx.targetEpochId,
        state,
        admission,
        false
      );
      if (status === "unknown")
        throw new EpochJoinGateError("回放收据与本地落账状态不一致");
      return status === "settled";
    };
    let receiptDirty = false;
    for (const [p, plan] of Object.entries(tx.paths)) {
      if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) continue;
      if (plan.intent === "skip" && plan.stage !== "done") {
        plan.stage = "done";
        receiptDirty = true;
      } else if (
        (plan.intent === "replay-put" || plan.intent === "replay-delete") &&
        receiptFor(p, plan) &&
        plan.stage !== "done"
      ) {
        plan.stage = "done";
        receiptDirty = true;
      }
    }
    if (receiptDirty) await save();

    // 3. 先完成非删除路径（clean-align / keep-conflict / replay-put）
    for (const p of Object.keys(tx.paths).sort()) {
      checkAbort(signal);
      let plan = tx.paths[p];
      // 9-7 held 优先于所有自动分支（含已保存旧计划与跨纪元保留路径）；
      // 但新生成的 keep-conflict 计划仍需保留冲突副本落盘流程
      if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) {
        if (plan.intent !== "keep-conflict") {
          tx.paths[p] = await buildHeldPlan(deps, p);
          await save();
          continue;
        }
      }
      if (plan.stage === "done" || plan.intent === "replay-delete") continue;
      if (plan.intent === "skip") {
        plan.stage = "done";
        await save();
        continue;
      }
      if (plan.intent === "keep-conflict") {
        if (plan.conflictCopyPath && plan.plannedBytesInlineBase64) {
          const bytes = decodeBytesBase64(plan.plannedBytesInlineBase64);
          const sha = await sha256(bytes);
          const existing = await disk.read?.(plan.conflictCopyPath);
          if (!existing) {
            await disk.apply(
              {
                kind: "put",
                path: plan.conflictCopyPath,
                blob: localBlobStub(sha, bytes.length, session.epochId),
                mtimeMs: Date.now(),
              },
              bytes,
              null
            );
          }
          const back = await disk.read?.(plan.conflictCopyPath);
          if (!back || (await sha256(back.data)) !== sha)
            throw new EpochJoinGateError(
              "冲突副本落盘校验失败，保留 join 现场"
            );
        }
        plan.stage = "done";
        await save();
        continue;
      }

      for (let inner = 0; inner < 8; inner++) {
        plan = tx.paths[p];
        if (plan.stage === "done") break;
        if (plan.intent !== "clean-align" && plan.intent !== "replay-put") {
          await redecide(p);
          continue;
        }
        // 9-8 held 路径在恢复分支前再次强制保持
        if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) {
          tx.paths[p] = await buildHeldPlan(deps, p);
          await save();
          break;
        }
        const diskPath = plan.physicalPath ?? p;
        if (
          diskPath !== p &&
          (deps.heldPathSet.has(diskPath) ||
            tx.heldConflictPaths.includes(diskPath))
        ) {
          tx.paths[p] = {
            baseR: plan.baseR,
            rFrontierRef: tx.txId,
            intent: "skip",
            expectedLocalSha256: null,
            planDiskSha256: null,
            stage: "done",
          };
          tx.paths[diskPath] = await buildHeldPlan(deps, diskPath);
          await save();
          break;
        }
        const curDisk = (await disk.read?.(diskPath)) ?? null;
        const curSha = curDisk ? await sha256(curDisk.data) : null;

        if (plan.intent === "clean-align") {
          const origin = joinPlanOrigin(plan, curSha);
          if (origin === "target") {
            plan.stage = "done";
            await save();
            break;
          }
          if (origin === "unknown") {
            await preserveUnknownJoinPath({
              tx,
              deps,
              session,
              engine,
              p,
              ...(plan.physicalPath ? { physicalPath: plan.physicalPath } : {}),
              save,
            });
            break;
          }
          if (origin === "edited") {
            if (plan.physicalPath) {
              await preserveUnknownJoinPath({
                tx,
                deps,
                session,
                engine,
                p,
                physicalPath: plan.physicalPath,
                save,
              });
              break;
            }
            advancePriorToPlanTarget(deps, p, plan);
            await redecide(p);
            continue;
          }
          if (origin !== "before") {
            await redecide(p);
            continue;
          }
          try {
            if (plan.planDiskSha256 === null) {
              await disk.apply(
                {
                  kind: "delete",
                  path: diskPath,
                  ...(plan.deleteBaseBlob
                    ? { baseBlob: plan.deleteBaseBlob }
                    : {}),
                },
                undefined,
                plan.expectedLocalSha256
              );
            } else {
              const bytes = plan.plannedBytesInlineBase64
                ? decodeBytesBase64(plan.plannedBytesInlineBase64)
                : plan.baseR
                  ? await fetchBlobPlain({
                      remote: engine.remote,
                      keys: session.keys,
                      vaultId: session.vaultId,
                      blob: plan.baseR.blob,
                      epochId: session.epochId,
                      chunkWidth: engine.chunkWidth,
                      signal,
                    })
                  : null;
              if (!bytes || (await sha256(bytes)) !== plan.planDiskSha256)
                throw new EpochJoinGateError("clean-align 目标字节哈希不符");
              const targetBlob = plan.baseR
                ? plan.baseR.blob
                : localBlobStub(
                    plan.planDiskSha256,
                    bytes.length,
                    session.epochId
                  );
              await disk.apply(
                {
                  kind: "put",
                  path: diskPath,
                  blob: targetBlob,
                  mtimeMs:
                    plan.plannedMtimeMs ?? plan.baseR?.mtimeMs ?? Date.now(),
                },
                bytes,
                plan.expectedLocalSha256
              );
            }
          } catch (err) {
            checkAbort(signal);
            const after = (await disk.read?.(diskPath)) ?? null;
            const afterSha = after ? await sha256(after.data) : null;
            const afterOrigin = materializationOrigin(
              plan.expectedLocalSha256,
              plan.planDiskSha256,
              afterSha,
              false
            );
            if (afterOrigin === "target") {
              plan.stage = "disk-applied";
              await save();
              plan.stage = "done";
              await save();
              break;
            }
            if (afterOrigin === "unknown" || afterOrigin === "edited") {
              await preserveUnknownJoinPath({
                tx,
                deps,
                session,
                engine,
                p,
                ...(plan.physicalPath
                  ? { physicalPath: plan.physicalPath }
                  : {}),
                save,
              });
              break;
            }
            throw err;
          }
          plan.stage = "disk-applied";
          await save();
          plan.stage = "done";
          await save();
          break;
        }

        // replay-put
        {
          const origin = joinPlanOrigin(plan, curSha);
          if (origin === "unknown") {
            await preserveUnknownJoinPath({
              tx,
              deps,
              session,
              engine,
              p,
              save,
            });
            break;
          }
          if (origin === "edited") {
            advancePriorToPlanTarget(deps, p, plan);
            await redecide(p);
            continue;
          }
          if (origin === "noop") {
            await redecide(p);
            continue;
          }
          if (plan.stage === "decided") {
            if (origin === "before") {
              const targetSha = plan.planDiskSha256;
              if (targetSha === null || !plan.plannedBytesInlineBase64) {
                await redecide(p);
                continue;
              }
              const bytes = decodeBytesBase64(plan.plannedBytesInlineBase64);
              try {
                await disk.apply(
                  {
                    kind: "put",
                    path: p,
                    blob: localBlobStub(
                      targetSha,
                      bytes.length,
                      session.epochId
                    ),
                    mtimeMs: plan.plannedMtimeMs ?? Date.now(),
                  },
                  bytes,
                  plan.expectedLocalSha256
                );
              } catch (err) {
                checkAbort(signal);
                const after = (await disk.read?.(p)) ?? null;
                const afterSha = after ? await sha256(after.data) : null;
                const afterOrigin = materializationOrigin(
                  plan.expectedLocalSha256,
                  plan.planDiskSha256,
                  afterSha,
                  false
                );
                if (afterOrigin === "target") {
                  // 已落盘但尚未保存 disk-applied，继续发布流程
                } else if (
                  afterOrigin === "unknown" ||
                  afterOrigin === "edited"
                ) {
                  await preserveUnknownJoinPath({
                    tx,
                    deps,
                    session,
                    engine,
                    p,
                    save,
                  });
                  break;
                } else {
                  throw err;
                }
              }
            }
            tx.paths[p].stage = "disk-applied";
            await save();
          }
        }

        // disk-applied 或 replay-queued 且无 Outbox：核对收据与盘 sha 后决定是否补发
        if (receiptFor(p, tx.paths[p])) {
          tx.paths[p].stage = "done";
          await save();
          break;
        }
        const curDisk2 = (await disk.read?.(p)) ?? null;
        const curSha2 = curDisk2 ? await sha256(curDisk2.data) : null;
        plan = tx.paths[p];
        const planSha = plan.planDiskSha256;
        if (curSha2 !== planSha || !curDisk2 || planSha === null) {
          const origin2 = joinPlanOrigin(plan, curSha2);
          if (origin2 === "unknown") {
            await preserveUnknownJoinPath({
              tx,
              deps,
              session,
              engine,
              p,
              save,
            });
            break;
          }
          if (origin2 === "edited") {
            advancePriorToPlanTarget(deps, p, plan);
          }
          await redecide(p);
          continue;
        }
        const data = plan.plannedBytesInlineBase64
          ? decodeBytesBase64(plan.plannedBytesInlineBase64)
          : curDisk2.data;
        if ((await sha256(data)) !== planSha) {
          await redecide(p);
          continue;
        }
        const change: Change = {
          path: p,
          data,
          mtimeMs: plan.plannedMtimeMs ?? curDisk2.mtimeMs,
          expectedHash: planSha,
        };
        if (plan.stage !== "replay-queued") {
          plan.stage = "replay-queued";
          await save();
        }
        if (plan.stagedBlame && isRecordLineBlameEnabled(engine)) {
          try {
            await state.putBlameStaged(p, {
              plainSha256: planSha,
              blame: plan.stagedBlame,
              updatedAtMs: Date.now(),
            });
          } catch {}
        }
        await publishManyWithPermit(
          engine,
          [change],
          {
            ...permitBase,
            fixedBaseBlobs: { [p]: plan.baseR ? plan.baseR.blob : null },
          },
          signal
        );
        plan.stage = "done";
        await save();
        break;
      }
    }

    const outboxNow = await state.outbox();

    // 4. 统一处理 replay-delete（带 bulk 删除守卫；任何待确认项挂起整个 join）
    const pendingDeletePaths = Object.keys(tx.paths).filter((p) => {
      const plan = tx.paths[p];
      if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p))
        return false;
      if (plan.intent !== "replay-delete" || plan.stage === "done")
        return false;
      if (outboxNow.some((r) => outboxCoversPath(r, p))) return false;
      return !receiptFor(p, plan);
    });

    if (pendingDeletePaths.length) {
      const deleteChanges: Change[] = pendingDeletePaths.map((p) => ({
        kind: "delete",
        path: p,
        ...(tx.paths[p].baseR ? { baseBlob: tx.paths[p].baseR.blob } : {}),
      }));
      let approved = false;
      if (ctx.confirmDeletes) {
        approved = true;
        tx.awaitingDeleteConfirm = false;
        await state.commit({ bulkRestore: null });
      } else {
        try {
          const reviewed = await reviewBatch(
            engine,
            deleteChanges,
            false,
            signal
          );
          const reviewedSet = new Set(
            reviewed
              .filter((c) => "kind" in c && c.kind === "delete")
              .map((c) => c.path)
          );
          approved = pendingDeletePaths.every((p) => reviewedSet.has(p));
        } catch (err) {
          if (signal?.aborted) checkAbort(signal);
          void err;
          approved = false;
        }
      }
      if (!approved) {
        tx.awaitingDeleteConfirm = true;
        await state.commit({ bulkRestore: null });
        await save();
        return {
          status: "awaiting-delete-confirm",
          pendingDeletes: pendingDeletePaths,
        };
      }

      for (const p of pendingDeletePaths) {
        checkAbort(signal);
        let plan = tx.paths[p];
        const curDisk = (await disk.read?.(p)) ?? null;
        if (curDisk !== null) {
          await redecide(p);
          plan = tx.paths[p];
          if (plan.intent !== "replay-delete") continue;
        }
        if (plan.stage !== "replay-queued") {
          plan.stage = "replay-queued";
          await save();
        }
        const change: Change = {
          kind: "delete",
          path: p,
          ...(plan.baseR ? { baseBlob: plan.baseR.blob } : {}),
        };
        await publishManyWithPermit(
          engine,
          [change],
          {
            ...permitBase,
            fixedBaseBlobs: { [p]: plan.baseR ? plan.baseR.blob : null },
          },
          signal
        );
        plan.stage = "done";
        await save();
      }
    }

    // 5. 完成判定：所有非 skip 路径 done 且 Outbox 清空
    const remaining = Object.values(tx.paths).some((pl) => pl.stage !== "done");
    if (!remaining && !(await state.outbox()).length)
      return { status: "completed" };
  }
  throw new EpochJoinGateError("join 尚未收敛完成，请稍后重试 resumeEpochJoin");
}

export async function joinEpoch(args: {
  engine: SyncEngine;
  password: string;
  newDeviceId?: string;
  secretKeyEncoded?: string;
  secretKeyRaw?: Bytes;
  priorSession?: VaultSession;
  confirmDeletes?: boolean;
  signal?: AbortSignal;
}): Promise<EpochJoinResult> {
  return runEpochJoin(args, false);
}

export async function resumeEpochJoin(args: {
  engine: SyncEngine;
  password: string;
  newDeviceId?: string;
  secretKeyEncoded?: string;
  secretKeyRaw?: Bytes;
  priorSession?: VaultSession;
  confirmDeletes?: boolean;
  signal?: AbortSignal;
}): Promise<EpochJoinResult> {
  return runEpochJoin(args, true);
}

async function runEpochJoin(
  args: {
    engine: SyncEngine;
    password: string;
    newDeviceId?: string;
    secretKeyEncoded?: string;
    secretKeyRaw?: Bytes;
    priorSession?: VaultSession;
    confirmDeletes?: boolean;
    signal?: AbortSignal;
  },
  mustResume: boolean
): Promise<EpochJoinResult> {
  const { engine, signal } = args;
  const { state, remote, session } = engine;
  const disk = engine.disk as unknown as JoinDiskLike;
  engine.assertWritable();
  const secretRaw =
    args.secretKeyRaw ??
    (args.secretKeyEncoded
      ? (await parseSecretKey(args.secretKeyEncoded.trim())).raw
      : undefined);
  if (secretRaw?.length !== 16)
    throw new EpochBoxError("join 加密盒需要 16 字节 SK_E 原始秘密解锁");
  if (!disk.read) throw new EpochJoinGateError("join 需要本地磁盘读取能力");

  let existing = await readJoinBoxRaw(state);
  let crossEpochArchive: ArchivedJoin[] | undefined;
  let crossEpochPlanIdx: JoinPlanIndexRecord | undefined;
  let crossEpochPlanFull = false;
  if (existing) {
    let crossEpoch =
      existing.marker.targetEpochId !== undefined &&
      existing.marker.targetEpochId !== session.epochId;
    if (existing.marker.targetEpochId === undefined && !mustResume) {
      try {
        const kekTry = await deriveEpochBoxKek({
          password: args.password,
          secretRaw,
          saltBox: from64(existing.rec.saltBox),
          saltKek: from64(existing.rec.saltKek),
          appId: state.vaultAppId,
          vaultId: session.vaultId,
          recordId: existing.marker.txId,
          purpose: EPOCH_JOIN_PURPOSE,
        });
        const txTry = await openEpochBoxWithKek({
          kek: kekTry,
          rec: existing.rec,
          appId: state.vaultAppId,
          vaultId: session.vaultId,
          recordId: existing.marker.txId,
          purpose: EPOCH_JOIN_PURPOSE,
          validate: validateEpochJoinTxShape,
        });
        crossEpoch = txTry.targetEpochId !== session.epochId;
      } catch (err) {
        if (err instanceof EpochBoxError) crossEpoch = true;
        else throw err;
      }
    }
    if (crossEpoch) {
      if (mustResume)
        throw new EpochJoinGateError(
          "本地存在旧纪元的未完成 join 事务，请为新纪元发起新的 join 对账"
        );
      if (existing.marker.phase === "state-installed") {
        let oldTx: EpochJoinTx | null = null;
        try {
          const oldKek = await deriveEpochBoxKek({
            password: args.password,
            secretRaw,
            saltBox: from64(existing.rec.saltBox),
            saltKek: from64(existing.rec.saltKek),
            appId: state.vaultAppId,
            vaultId: session.vaultId,
            recordId: existing.marker.txId,
            purpose: EPOCH_JOIN_PURPOSE,
          });
          oldTx = await openEpochBoxWithKek({
            kek: oldKek,
            rec: existing.rec,
            appId: state.vaultAppId,
            vaultId: session.vaultId,
            recordId: existing.marker.txId,
            purpose: EPOCH_JOIN_PURPOSE,
            validate: validateEpochJoinTxShape,
          });
        } catch (err) {
          if (!(err instanceof EpochBoxError)) throw err;
        }
        if (oldTx) {
          crossEpochPlanIdx = planIndexRecordFor(
            oldTx,
            existing.marker.boxDataSha256,
            oldTx.createdAtMs
          );
          crossEpochPlanFull = true;
        } else {
          const rawIdx = await state.getMeta<unknown>(
            EPOCH_JOIN_PLAN_INDEX_KEY
          );
          const parsedIdx = parsePlanIndexRecord(
            rawIdx,
            existing.marker,
            existing.marker.txId
          );
          if (parsedIdx) {
            crossEpochPlanIdx = parsedIdx.record;
            crossEpochPlanFull = parsedIdx.full;
          } else {
            throw new EpochJoinGateError(
              "旧 join 事务已安装基线但旧盒无法用当前凭据解密且缺少与 marker 绑定的原子完整路径计划索引，无法区分未落盘合并、已执行路径与本地新编辑；旧事务盒与 marker 已原样保留，请先恢复旧纪元会话完成或取消旧 join 后重试"
            );
          }
        }
      }
      const archives = await archivedJoins(state);
      if (archives.some((a) => a.marker.txId === existing?.marker.txId))
        throw new EpochJoinCorruptBoxError("旧 join 事务标识重复");
      crossEpochArchive = [
        ...archives,
        {
          vaultId: session.vaultId,
          supersededAtMs: Date.now(),
          fromTargetEpochId: existing.marker.targetEpochId ?? null,
          marker: existing.marker,
          rec: existing.rec,
        },
      ];
      existing = null;
    }
  }
  let tx: EpochJoinTx;
  let boxSess: BoxSession;
  let deps: DecisionDeps;

  if (!existing) {
    if (mustResume)
      throw new EpochJoinGateError("本地不存在未完成的 join 事务");
    if (!session.epochId || !session.rootRecordSha256 || !session.epoch)
      throw new EpochJoinGateError(
        "join 需要已认证的新纪元会话（含 epochId/rootRecordSha256）"
      );
    if (!disk.list)
      throw new EpochJoinGateError("join 需要可信本地磁盘扫描 disk.list");
    disk.assertOutboundAllowed?.();
    const listed = await disk.list();
    disk.assertOutboundAllowed?.();

    const savedSource = await state.getMeta<unknown>(
      EPOCH_LOCAL_SOURCE_META_KEY
    );
    const pin = await state.getV2VaultPin();
    const oldOutbox = await state.outbox();
    const oldLocalDeviceId = await state.deviceId();
    // 10-3 跨纪元接续接管旧盒/索引中的 keep-conflict 与未裁决保全字节
    const baseRetained = state.getRetainedUnrecovered();
    const carriedHeldPaths = new Set<string>();
    const carriedRetained: RetainedUnrecoveredRecord[] = [];
    if (crossEpochPlanIdx) {
      const idx = crossEpochPlanIdx;
      for (const r of idx.retainedExtra ?? []) {
        carriedRetained.push(r);
        if (isRetainedHeldRecord(r))
          carriedHeldPaths.add(normalizeSyncPath(r.path).path);
      }
      const covered = new Set<string>([
        ...baseRetained.map((r) => normalizeSyncPath(r.path).path),
        ...carriedRetained.map((r) => normalizeSyncPath(r.path).path),
        ...state
          .getConflicts()
          .filter((c) => c.mode === "local-held")
          .map((c) => normalizeSyncPath(c.path).path),
      ]);
      const synthCarried = async (p: string, pl?: JoinPathPlan) => {
        if (covered.has(p)) return;
        covered.add(p);
        let bytes: Bytes | null = null;
        if (pl?.plannedBytesInlineBase64) {
          try {
            bytes = decodeBytesBase64(pl.plannedBytesInlineBase64);
          } catch {}
        }
        if (!bytes) {
          const rd = await disk.read?.(p);
          if (rd) bytes = rd.data;
        }
        carriedRetained.push({
          path: p,
          txId: idx.txId,
          recordedAtMs: idx.recordedAtMs || Date.now(),
          rawEntries: [
            JSON.stringify({
              carriedFromTxId: idx.txId,
              intent: pl?.intent ?? "keep-conflict",
              stage: pl?.stage ?? "done",
            }),
          ],
          ...(bytes
            ? { inlineBytesBase64: encodeBytesBase64(bytes) }
            : { deleted: true }),
          unrecovered: false,
          sourceKind: "cross-epoch-keep-conflict",
        });
        carriedHeldPaths.add(p);
      };
      const normalizedPlans = new Map<string, JoinPathPlan>();
      for (const [rawP, pl] of Object.entries(idx.paths)) {
        const p = normalizeSyncPath(rawP).path;
        normalizedPlans.set(p, pl);
        if (pl.intent !== "keep-conflict") continue;
        carriedHeldPaths.add(p);
        await synthCarried(p, pl);
      }
      for (const hp of idx.heldConflictPaths ?? []) {
        const p = normalizeSyncPath(hp).path;
        carriedHeldPaths.add(p);
        await synthCarried(p, normalizedPlans.get(p));
      }
    }
    // 9-9 上一纪元遗留的未裁决保全路径在本次 join 中仍为 held
    const prevRetainedPaths = new Set([
      ...(await getRetainedUnrecoveredPaths(state)),
      ...carriedHeldPaths,
    ]);
    const prior = args.priorSession;
    const source =
      savedSource === undefined && pin && (pin.epoch ?? 1) < session.epoch
        ? {
            v: 1,
            vaultId: pin.vaultId,
            genesisSha256: pin.genesisSha256,
            epoch: pin.epoch ?? 1,
            epochId: pin.epochId ?? null,
            rootRecordSha256: pin.rootRecordSha256 ?? null,
            deviceId: oldLocalDeviceId,
            recordedAtMs: Date.now(),
          }
        : savedSource;
    const sourceKnown = isEpochLocalSource(source);
    const emptyFresh =
      sourceKnown &&
      source.deviceId === null &&
      !oldOutbox.length &&
      !state.files.size &&
      !crossEpochPlanIdx &&
      !!(await state.getMeta(EPOCH_FRESH_INIT_MARKER_META_KEY));
    if (
      (source !== undefined &&
        (!sourceKnown ||
          source.vaultId !== session.vaultId ||
          source.genesisSha256 !== pin?.genesisSha256 ||
          (!emptyFresh && source.deviceId !== oldLocalDeviceId) ||
          source.epoch >= session.epoch ||
          (prior &&
            (prior.vaultId !== source.vaultId ||
              (prior.epoch ?? 1) !== source.epoch ||
              (prior.epochId ?? null) !== source.epochId ||
              (prior.rootRecordSha256 ?? null) !==
                source.rootRecordSha256)))) ||
      ((oldOutbox.length || crossEpochPlanIdx) && !sourceKnown) ||
      (sourceKnown &&
        oldOutbox.some(
          (row) =>
            (row.source &&
              (row.source.vaultId !== source.vaultId ||
                row.source.epoch !== source.epoch ||
                (row.source.epochId ?? null) !== source.epochId ||
                row.source.deviceId !== source.deviceId)) ||
            (crossEpochPlanIdx
              ? row.joinTxId !== crossEpochPlanIdx.txId
              : !!row.joinTxId)
        )) ||
      (crossEpochPlanIdx &&
        sourceKnown &&
        (source.epochId !== crossEpochPlanIdx.targetEpochId ||
          (crossEpochPlanIdx.targetEpoch !== undefined &&
            source.epoch !== crossEpochPlanIdx.targetEpoch) ||
          (crossEpochPlanIdx.targetRootRecordSha256 !== undefined &&
            source.rootRecordSha256 !==
              crossEpochPlanIdx.targetRootRecordSha256) ||
          (crossEpochPlanIdx.deviceId !== undefined &&
            crossEpochPlanIdx.deviceId !== oldLocalDeviceId) ||
          (crossEpochPlanIdx.vaultId !== undefined &&
            crossEpochPlanIdx.vaultId !== session.vaultId)))
    )
      throw new EpochJoinGateError(
        "本地来源纪元、设备或旧会话身份不匹配，已保留现场"
      );
    const adm = await readAdmission({ remote, state, session }, { signal });
    if (adm.state.status !== "PUBLISHING")
      throw new EpochJoinGateError(
        "目标新纪元 admission 不在 PUBLISHING，拒绝执行 join"
      );

    const priorFiles: Record<string, PriorJoinFile> = {};
    for (const [p, row] of state.files) {
      priorFiles[p] = {
        path: row.path,
        plainSha256: row.blob.plainSha256,
        blob: row.blob,
        mtimeMs: row.mtimeMs,
        lastCommit: { ...row.lastCommit },
      };
    }
    const marker = await getEpochFreshInitMarker(state);
    const fresh =
      marker &&
      !marker.txId &&
      listed.length === 0 &&
      state.files.size === 0 &&
      !(await state.getMeta(FRESH_MATERIALIZATION_KEY))
        ? null
        : await freshJournal(state);
    const freshClean = new Map<string, string | null>();
    const uncertainPaths = new Set<string>();
    const sameFresh =
      fresh &&
      !sourceKnown &&
      !oldOutbox.length &&
      !crossEpochPlanIdx &&
      fresh.vaultId === session.vaultId &&
      fresh.epoch === session.epoch &&
      fresh.epochId === session.epochId &&
      fresh.rootRecordSha256 === session.rootRecordSha256 &&
      pin?.vaultId === session.vaultId &&
      pin.epoch === session.epoch &&
      pin.epochId === session.epochId &&
      pin.rootRecordSha256 === session.rootRecordSha256;
    for (const write of fresh?.writes ?? []) {
      if (prevRetainedPaths.has(write.path)) continue;
      if (
        !sameFresh &&
        (!fresh ||
          !sourceKnown ||
          fresh.vaultId !== source.vaultId ||
          fresh.epoch !== source.epoch ||
          fresh.epochId !== source.epochId ||
          fresh.rootRecordSha256 !== source.rootRecordSha256)
      )
        throw new EpochJoinGateError("fresh 物化计划与本机来源不符");
      const current = await disk.read?.(write.path);
      const actual = current ? await sha256(current.data) : null;
      const origin = diskOrigin(write.before, write.target, actual, write.done);
      if (origin === "unknown") {
        uncertainPaths.add(write.path);
        continue;
      }
      if (origin !== "edited") freshClean.set(write.path, actual);
      if (origin === "before") continue;
      if (write.target === null) delete priorFiles[write.path];
      else if (priorFiles[write.path]?.plainSha256 !== write.target) {
        if (!write.blob || !write.lastCommit || write.mtimeMs === undefined)
          throw new EpochJoinGateError("缺少 fresh 物化基线证据，已保留现场");
        priorFiles[write.path] = {
          path: write.path,
          plainSha256: write.target,
          blob: write.blob,
          mtimeMs: write.mtimeMs,
          lastCommit: write.lastCommit,
        };
      }
    }
    const oldPending = await state.pending();
    const oldConflicts = state.getConflicts();
    const oldResolution = await state.getResolution();
    const oldScopeSkipped = await state.getScopeSkipped();
    const oldCaseAliases = await state.getCaseAliases();
    let oldAdmState: ReturnType<typeof computeAdmissionState> | null = null;
    if (args.priorSession && (oldOutbox.length || crossEpochPlanIdx)) {
      if (!args.priorSession.authKey || !args.priorSession.keys)
        throw new EpochJoinGateError("旧会话缺少取证凭据");
      oldAdmState = await verifiedSourceAdmission({
        remote,
        state,
        session,
        prior: args.priorSession,
        signal,
      });
    }
    const outboxClassBySeq = new Map<
      number,
      "admitted" | "unpublished" | "unknown"
    >();
    for (const row of oldOutbox) {
      if (!row.commitBytesSha256) {
        outboxClassBySeq.set(
          row.seq,
          row.state === "Preparing" && !row.commitSent && !row.commitBytes
            ? "unpublished"
            : "unknown"
        );
        continue;
      }
      if (!oldAdmState?.frozenFrontier || !oldAdmState.frozenCommitHashes) {
        outboxClassBySeq.set(row.seq, "unknown");
        continue;
      }
      const cur = oldAdmState.frozenFrontier?.[oldLocalDeviceId] ?? 0;
      const hash = oldAdmState.frozenCommitHashes?.get(
        admitHashKey(oldLocalDeviceId, row.seq)
      );
      if (cur >= row.seq && hash && hash === row.commitBytesSha256) {
        outboxClassBySeq.set(row.seq, "admitted");
      } else if (cur >= row.seq || hash) {
        outboxClassBySeq.set(row.seq, "unknown");
      } else {
        outboxClassBySeq.set(row.seq, "unpublished");
      }
    }
    const unknownOutboxRows = oldOutbox.filter(
      (r) => outboxClassBySeq.get(r.seq) === "unknown"
    );
    if (unknownOutboxRows.length) {
      throw new EpochJoinGateError(
        `有 ${unknownOutboxRows.length} 条本地 Outbox 记录无法核实是否已在旧纪元 admit（缺少可验证的旧纪元会话/admission 或哈希不一致）；已挂起并完整保留 Outbox 与现场，请提供旧纪元会话 priorSession 核验后再 join`
      );
    }
    const unpublishedOldOutbox = oldOutbox.filter(
      (row) => outboxClassBySeq.get(row.seq) === "unpublished"
    );
    const unpublishedSeqSet = new Set(unpublishedOldOutbox.map((r) => r.seq));
    const admittedPaths = new Set<string>();
    const admittedUnapplied = oldOutbox
      .filter((r) => !unpublishedSeqSet.has(r.seq))
      .sort((a, b) => a.seq - b.seq);
    if (admittedUnapplied.length) {
      if (!args.priorSession)
        throw new EpochJoinGateError(
          "存在已 admit 的待落账 Outbox，但缺少旧纪元会话无法恢复 P 基线"
        );
      const pMap = new Map<string, PriorJoinFile>(Object.entries(priorFiles));
      for (const row of admittedUnapplied) {
        checkAbort(signal);
        const ck = commitKeyFor(
          oldLocalDeviceId,
          row.seq,
          args.priorSession.epochId
        );
        if (!row.commitBytesSha256)
          throw new EpochJoinGateError(
            `已 admit 的旧 commit 缺少冻结哈希: ${ck}`
          );
        let cbytes: Bytes | undefined;
        if (row.commitBytes) {
          const localRaw = new Uint8Array(row.commitBytes as Uint8Array);
          if (
            localRaw.byteLength > 0 &&
            (await sha256(localRaw)) === row.commitBytesSha256
          )
            cbytes = localRaw as Bytes;
        }
        if (!cbytes) {
          const obj = await remote.get(ck, { ...(signal ? { signal } : {}) });
          if (!obj)
            throw new EpochJoinGateError(
              `已 admit 的旧 commit 对象缺失: ${ck}`
            );
          const remoteBytes = new Uint8Array(obj.body) as Bytes;
          if ((await sha256(remoteBytes)) !== row.commitBytesSha256)
            throw new EpochJoinGateError(
              `已 admit 的旧 commit 哈希不符: ${ck}`
            );
          cbytes = remoteBytes;
        }
        let commit: Awaited<ReturnType<typeof readCommit>>;
        try {
          commit = await readCommit(
            args.priorSession,
            cbytes,
            oldLocalDeviceId,
            row.seq
          );
        } catch (err) {
          throw new EpochJoinGateError(
            `已 admit 的旧 commit 解码失败: ${ck}: ${String(err)}`
          );
        }
        for (const op of commit.ops) {
          for (const path of opPaths(op)) admittedPaths.add(path);
          if (op.kind === "put") {
            pMap.set(op.path, {
              path: op.path,
              plainSha256: op.blob.plainSha256,
              blob: op.blob,
              mtimeMs: op.mtimeMs,
              lastCommit: {
                deviceId: oldLocalDeviceId,
                seq: row.seq,
                createdAtMs: commit.createdAtMs,
              },
            });
          } else if (op.kind === "delete") {
            pMap.delete(op.path);
          } else if (op.kind === "rename") {
            const prev = pMap.get(op.from);
            pMap.delete(op.from);
            if (prev) pMap.set(op.to, { ...prev, path: op.to });
          }
        }
      }
      for (const k of Object.keys(priorFiles)) delete priorFiles[k];
      for (const [k, v] of pMap) priorFiles[k] = v;
    }

    const savedIntents = new Map<string, string>();
    const carriedBaseInline: Record<string, string> = {};
    // 9-10 跨纪元接续的旧计划也用统一物化归约器分类，未知则进入持久保全
    const crossBaselineTargets: { p: string; plan: JoinPathPlan }[] = [];
    if (crossEpochPlanIdx) {
      const oldReceipts = crossEpochPlanFull
        ? Object.values(
            (
              await state.getMeta<EpochJoinReceiptsMap>(
                EPOCH_JOIN_RECEIPTS_META_KEY
              )
            )?.[crossEpochPlanIdx.txId] ?? {}
          )
        : [];
      const restoreOldPrior = (p: string) => {
        const oldPrior = crossEpochPlanIdx?.priorFiles[p];
        if (oldPrior) priorFiles[p] = JSON.parse(JSON.stringify(oldPrior));
        else delete priorFiles[p];
        const cached = crossEpochPlanIdx?.baseInlineByPath[p];
        if (cached !== undefined) carriedBaseInline[p] = cached;
        else delete carriedBaseInline[p];
      };
      for (const [p, oldPlan] of Object.entries(crossEpochPlanIdx.paths)) {
        if (prevRetainedPaths.has(p)) continue;
        if (
          oldPlan.intent !== "replay-put" &&
          oldPlan.intent !== "replay-delete"
        )
          continue;
        const rd = await disk.read?.(p);
        const curSha = rd ? await sha256(rd.data) : null;
        const oldOrigin = joinPlanOrigin(oldPlan, curSha);
        if (oldOrigin === "unknown") {
          uncertainPaths.add(p);
          continue;
        }
        if (oldOrigin === "edited") {
          crossBaselineTargets.push({ p, plan: oldPlan });
          continue;
        }
        const status = replayState(
          p,
          oldPlan,
          oldReceipts,
          oldLocalDeviceId,
          crossEpochPlanIdx.targetEpochId,
          state,
          oldAdmState,
          admittedPaths.has(p),
          curSha
        );
        if (status === "unknown")
          throw new EpochJoinGateError(
            "旧回放缺少可验证的落账证据，已保留现场"
          );
        if (status === "admitted" || status === "settled") continue;
        if (!crossEpochPlanFull)
          throw new EpochJoinGateError("旧回放缺少完整计划，已保留现场");
        if (
          oldPlan.plannedBytesInlineBase64 &&
          curSha !== oldPlan.planDiskSha256
        ) {
          const bytes = decodeBytesBase64(oldPlan.plannedBytesInlineBase64);
          if ((await sha256(bytes)) !== oldPlan.planDiskSha256)
            throw new EpochJoinGateError("旧回放计划字节哈希不符");
          savedIntents.set(p, oldPlan.plannedBytesInlineBase64);
        }
        if (status === "planned") {
          restoreOldPrior(p);
        } else if (oldPlan.intent === "replay-put") {
          if (oldPlan.baseR) {
            priorFiles[p] = {
              path: p,
              plainSha256: oldPlan.baseR.blob.plainSha256,
              blob: oldPlan.baseR.blob,
              mtimeMs: oldPlan.baseR.mtimeMs,
              lastCommit: { ...oldPlan.baseR.lastCommit },
            };
          } else {
            delete priorFiles[p];
          }
        }
      }
    }

    const rRes = await loadEpochTreeAtFrontier({
      remote,
      state,
      session,
      signal,
    });
    const rRows: Record<string, JoinBaseR> = {};
    for (const [p, row] of rRes.files) {
      rRows[p] = {
        path: p,
        blob: row.blob,
        mtimeMs: row.mtimeMs,
        lastCommit: { ...row.lastCommit },
        ...(row.contentCommit
          ? { contentCommit: { ...row.contentCommit } }
          : {}),
      };
    }

    // 26-7 跨纪元接管未完成的 PullWrites（冲突内联字节、合并输出、待办重命名、游标与盘面核验）
    const pullTakeover = await takeoverPullPlanForJoin({
      state,
      disk,
      vaultId: session.vaultId,
      ...(sourceKnown
        ? {
            source: {
              vaultId: source.vaultId,
              epochId: source.epochId,
              rootRecordSha256: source.rootRecordSha256,
            },
          }
        : {}),
      rRows,
      existingConflicts: oldConflicts,
    });
    const baseRetainedEffective = pullTakeover
      ? baseRetained.filter(
          (r) =>
            !(
              r.txId === pullTakeover.planId && r.sourceKind === "pull-write-v1"
            )
        )
      : baseRetained;
    const effectivePrevRetainedPaths = new Set<string>();
    for (const r of baseRetainedEffective)
      if (isRetainedHeldRecord(r))
        effectivePrevRetainedPaths.add(normalizeSyncPath(r.path).path);
    for (const p of carriedHeldPaths) effectivePrevRetainedPaths.add(p);
    if (pullTakeover) {
      for (const p of pullTakeover.heldPaths) {
        carriedHeldPaths.add(p);
        effectivePrevRetainedPaths.add(p);
      }
      for (const [p, nextRow] of pullTakeover.advancePrior) {
        if (effectivePrevRetainedPaths.has(p) || uncertainPaths.has(p))
          continue;
        if (nextRow) priorFiles[p] = nextRow;
        else delete priorFiles[p];
      }
    }
    const effectiveOldConflicts = pullTakeover?.conflicts.length
      ? [...oldConflicts, ...pullTakeover.conflicts]
      : oldConflicts;
    const effectiveOldPending = pullTakeover?.pending.length
      ? [...oldPending, ...pullTakeover.pending]
      : oldPending;
    if (pullTakeover?.caseAliases) {
      for (const [lp, entry] of Object.entries(pullTakeover.caseAliases)) {
        if (!(lp in oldCaseAliases)) oldCaseAliases[lp] = { ...entry };
      }
    }

    let staleCapacity: CapacityPreservedEdit[] = [];
    const changedCapacity = new Map<
      CapacityPreservedEdit,
      { data: Bytes } | null
    >();
    const capacityEntries = new Map<string, CapacityPreservedEdit>();
    const capRaw = await state.getMeta<unknown>(CAPACITY_C7_PRESERVE_META_KEY);
    if (capRaw !== undefined && !isCapacityPreserveRecord(capRaw))
      throw new EpochJoinGateError("容量保全记录损坏，已保留现场");
    if (isCapacityPreserveRecord(capRaw)) {
      const frontiersEqual = (
        a: Record<string, number>,
        b: Record<string, number>
      ) => {
        const ak = Object.keys(a);
        const bk = Object.keys(b);
        return ak.length === bk.length && ak.every((k) => a[k] === b[k]);
      };
      const bindingMatch =
        capRaw.vaultId === session.vaultId &&
        capRaw.sourceEpoch === (session.epoch ?? 1) - 1 &&
        capRaw.targetEpoch === session.epoch &&
        capRaw.targetEpochId === session.epochId &&
        capRaw.sourceEpochId === rRes.rootFromEpochId &&
        capRaw.rotationId === rRes.rootRotationId &&
        capRaw.frozenAdmissionFrontier !== undefined &&
        frontiersEqual(capRaw.frozenAdmissionFrontier, rRes.rootFrozenFrontier);
      if (!(await capacityPreserveBytesValid(capRaw)))
        throw new EpochJoinGateError(
          "容量保全记录字节哈希校验失败，拒绝 join 并保留现场与记录"
        );
      if (!bindingMatch)
        staleCapacity = capRaw.entries.filter(
          (e) => !effectivePrevRetainedPaths.has(normalizeSyncPath(e.path).path)
        );
      if (bindingMatch) {
        for (const e of capRaw.entries) {
          const p = normalizeSyncPath(e.path).path;
          if (effectivePrevRetainedPaths.has(p)) continue;
          const rd = await disk.read?.(p);
          const curSha = rd ? await sha256(rd.data) : null;
          if (curSha !== (e.deleted ? null : e.localPlainSha256)) {
            changedCapacity.set(e, rd ?? null);
          }
          if (
            isRecord(e.priorBlob) &&
            typeof e.priorBlob.plainSha256 === "string"
          ) {
            const pb = e.priorBlob as unknown as BlobRef;
            priorFiles[p] = {
              path: p,
              plainSha256: pb.plainSha256,
              blob: pb,
              mtimeMs:
                typeof e.priorMtimeMs === "number"
                  ? e.priorMtimeMs
                  : Date.now(),
              lastCommit:
                e.priorLastCommit &&
                typeof e.priorLastCommit.deviceId === "string" &&
                typeof e.priorLastCommit.seq === "number"
                  ? {
                      deviceId: e.priorLastCommit.deviceId,
                      seq: e.priorLastCommit.seq,
                      ...(typeof e.priorLastCommit.createdAtMs === "number"
                        ? { createdAtMs: e.priorLastCommit.createdAtMs }
                        : {}),
                    }
                  : { deviceId: oldLocalDeviceId, seq: 0 },
            };
          } else {
            delete priorFiles[p];
          }
          capacityEntries.set(p, e);
        }
      }
    }

    const preservation = await preserveOldConflicts({
      oldConflicts: effectiveOldConflicts,
      ...(pullTakeover?.conflictInlineBytes
        ? { conflictInlineBytes: pullTakeover.conflictInlineBytes }
        : {}),
      state,
      disk,
      remote,
      ...(args.priorSession ? { priorSession: args.priorSession } : {}),
      session,
      chunkWidth: engine.chunkWidth,
      signal,
    });

    const cutIdx = await state.getMeta<{
      newDeviceId?: string;
      targetEpochId?: string;
    }>(CUTOVER_INDEX_META_KEY);
    const defaultNewDeviceId =
      cutIdx &&
      cutIdx.targetEpochId === session.epochId &&
      typeof cutIdx.newDeviceId === "string"
        ? cutIdx.newDeviceId
        : randomUUID();
    const txId = randomUUID();
    const saltBoxB64 = base64(random(16));
    const saltKekB64 = base64(random(16));
    const kek = await deriveEpochBoxKek({
      password: args.password,
      secretRaw,
      saltBox: from64(saltBoxB64),
      saltKek: from64(saltKekB64),
      appId: state.vaultAppId,
      vaultId: session.vaultId,
      recordId: txId,
      purpose: EPOCH_JOIN_PURPOSE,
    });
    boxSess = { kek, saltBoxB64, saltKekB64 };

    tx = {
      v: 1,
      txId,
      vaultId: session.vaultId,
      targetEpoch: session.epoch,
      targetEpochId: session.epochId,
      rootRecordSha256: session.rootRecordSha256,
      rootRecordKey: rootRecordKeyFor(session.epochId),
      newDeviceId: args.newDeviceId ?? defaultNewDeviceId,
      phase: "state-installed",
      createdAtMs: Date.now(),
      priorFiles,
      oldOutbox: oldOutbox as unknown[],
      oldPending: effectiveOldPending as unknown[],
      oldConflicts: effectiveOldConflicts,
      oldResolution,
      oldScopeSkipped: JSON.parse(
        JSON.stringify(oldScopeSkipped)
      ) as EpochJoinTx["oldScopeSkipped"],
      oldCaseAliases: JSON.parse(JSON.stringify(oldCaseAliases)) as CaseAliases,
      nextCaseAliases: {},
      rFrontier: { ...rRes.frontier },
      rRows,
      rootSnapshotSeen: rRes.rootSnapshotSeen,
      rootSnapshotCreatedAtMs: rRes.rootSnapshotCreatedAtMs,
      preservedConflictIds: preservation.preserved.map((c) => c.id),
      heldConflictPaths: [
        ...new Set([...preservation.heldPaths, ...effectivePrevRetainedPaths]),
      ],
      unrecoveredConflictPaths: preservation.unrecoveredPaths,
      unresolvedConflictsRaw: preservation.unresolvedRaw,
      retainedExtra: [],
      capacityArchived: capRaw !== undefined,
      baseInlineByPath: carriedBaseInline,
      paths: {},
    };
    delete tx.rFrontier[""];

    deps = {
      tx,
      state,
      disk,
      remote,
      session,
      ...(args.priorSession ? { priorSession: args.priorSession } : {}),
      chunkWidth: engine.chunkWidth,
      heldPathSet: new Set([
        ...preservation.heldPaths,
        ...effectivePrevRetainedPaths,
      ]),
      extraConflicts: new Map(),
      allConflictsExistingIds: new Set(preservation.preserved.map((c) => c.id)),
      signal,
    };
    // 9-11 跨纪元接续中已落盘后被编辑的路径：P 推进到旧目标后再三方对账
    for (const { p, plan } of crossBaselineTargets)
      advancePriorToPlanTarget(deps, p, plan);
    // P1-6：R 并发幸存版本、未完成远端 pending/冲突 rename、resolution 生成自包含 held 冲突与真实字节保留记录
    const extraSourceConflicts: ConflictEntry[] = [];
    const retainedExtra: RetainedUnrecoveredRecord[] = [
      ...carriedRetained,
      ...preservation.partialRetained.map((r) => ({ ...r, txId })),
      ...(pullTakeover?.retained.map((r) => {
        const { inlineBytes, copyInlineBytes, ...rest } = r;
        return {
          ...rest,
          txId,
          ...(inlineBytes
            ? { inlineBytesBase64: encodeBytesBase64(inlineBytes) }
            : {}),
          ...(copyInlineBytes
            ? { copyInlineBase64: encodeBytesBase64(copyInlineBytes) }
            : {}),
        };
      }) ?? []),
    ];
    for (const entry of staleCapacity) {
      retainedExtra.push({
        path: entry.path,
        txId,
        recordedAtMs: Date.now(),
        sourceKind: "capacity-archive",
        rawEntries: [
          JSON.stringify({
            deleted: entry.deleted,
            hash: entry.localPlainSha256,
          }),
        ],
        ...(entry.deleted ? {} : { inlineBytesBase64: entry.localBytesBase64 }),
        unrecovered: false,
      });
    }
    for (const [path, bytes] of savedIntents) {
      retainedExtra.push({
        path,
        txId,
        recordedAtMs: Date.now(),
        sourceKind: "join-intent",
        rawEntries: [JSON.stringify({ oldTxId: crossEpochPlanIdx?.txId })],
        inlineBytesBase64: bytes,
        unrecovered: false,
      });
    }
    for (const [entry, current] of changedCapacity) {
      const path = normalizeSyncPath(entry.path).path;
      retainedExtra.push({
        path,
        txId,
        recordedAtMs: Date.now(),
        sourceKind: "capacity-intent",
        rawEntries: [
          JSON.stringify({
            deleted: entry.deleted,
            hash: entry.localPlainSha256,
            currentDeleted: !current,
            remote: rRows[path]?.blob ?? null,
          }),
        ],
        ...(entry.deleted ? {} : { inlineBytesBase64: entry.localBytesBase64 }),
        ...(current
          ? { copyInlineBase64: encodeBytesBase64(current.data) }
          : {}),
        unrecovered: false,
      });
    }
    const extraHeld = new Set<string>();
    const uniqueEntryId = (path: string, tag: string) => {
      let cid = conflictId(path, tx.newDeviceId, "edit");
      let n = 0;
      while (
        deps.allConflictsExistingIds.has(cid) ||
        [...extraSourceConflicts, ...deps.extraConflicts.values()].some(
          (e) => e.id === cid
        )
      )
        cid = `${conflictId(path, tx.newDeviceId, "edit")}-${tag}-${++n}`;
      deps.allConflictsExistingIds.add(cid);
      return cid;
    };
    const rOtherVersion = async (path: string) => {
      const rRow = rRows[path];
      if (!rRow) return null;
      const plain = await fetchBlobPlain({
        remote,
        keys: session.keys,
        vaultId: session.vaultId,
        blob: rRow.blob,
        epochId: session.epochId,
        chunkWidth: engine.chunkWidth,
        signal,
      });
      return {
        blob: rRow.blob,
        inlineBase64: encodeBytesBase64(plain),
        deviceId: rRow.lastCommit.deviceId,
        ...(rRow.lastCommit.seq > 0 ? { seq: rRow.lastCommit.seq } : {}),
        createdAtMs: rRow.lastCommit.createdAtMs ?? rRow.mtimeMs,
        plainSha256: await sha256(plain),
        plainSize: plain.byteLength,
      };
    };
    const pushHeldConflict = (entry: ConflictEntry, paths: string[]) => {
      extraSourceConflicts.push(entry);
      deps.extraConflicts.set(`${entry.id}:${entry.path}`, entry);
      for (const hp of paths) {
        extraHeld.add(hp);
        deps.heldPathSet.add(hp);
        if (!tx.heldConflictPaths.includes(hp)) tx.heldConflictPaths.push(hp);
      }
    };
    for (const cc of rRes.concurrentConflicts) {
      const firstPlain = await fetchBlobPlain({
        remote,
        keys: session.keys,
        vaultId: session.vaultId,
        blob: cc.blobs[0],
        epochId: session.epochId,
        chunkWidth: engine.chunkWidth,
        signal,
      });
      const firstSha = await sha256(firstPlain);
      const seenPlainSha = new Set<string>([firstSha]);
      const seenBlobIds = new Set(cc.blobs.map((b) => b.plainSha256));
      for (let bi = 1; bi < cc.blobs.length; bi++) {
        const bp = await fetchBlobPlain({
          remote,
          keys: session.keys,
          vaultId: session.vaultId,
          blob: cc.blobs[bi],
          epochId: session.epochId,
          chunkWidth: engine.chunkWidth,
          signal,
        });
        const bpSha = await sha256(bp);
        if (seenPlainSha.has(bpSha)) continue;
        seenPlainSha.add(bpSha);
        pushHeldConflict(
          {
            id: uniqueEntryId(cc.path, `rcon${bi}`),
            path: cc.path,
            kind: "edit",
            mode: "local-held",
            ...(rRows[cc.path] ? { baseBlob: rRows[cc.path].blob } : {}),
            baseUnavailable: true,
            current: {
              inlineBase64: encodeBytesBase64(firstPlain),
              deviceId: tx.newDeviceId,
              createdAtMs: Date.now(),
              plainSha256: firstSha,
              plainSize: firstPlain.byteLength,
            },
            other: {
              inlineBase64: encodeBytesBase64(bp),
              deviceId: tx.newDeviceId,
              createdAtMs: Date.now(),
              plainSha256: bpSha,
              plainSize: bp.byteLength,
            },
            detectedAtMs: Date.now(),
          },
          [cc.path]
        );
      }
      if (rRows[cc.path] && !seenBlobIds.has(rRows[cc.path].blob.plainSha256)) {
        const rFinalVer = await rOtherVersion(cc.path);
        if (rFinalVer && !seenPlainSha.has(rFinalVer.plainSha256)) {
          seenPlainSha.add(rFinalVer.plainSha256);
          pushHeldConflict(
            {
              id: uniqueEntryId(cc.path, "rconFinal"),
              path: cc.path,
              kind: "edit",
              mode: "local-held",
              baseBlob: rRows[cc.path].blob,
              baseUnavailable: true,
              current: {
                inlineBase64: encodeBytesBase64(firstPlain),
                deviceId: tx.newDeviceId,
                createdAtMs: Date.now(),
                plainSha256: firstSha,
                plainSize: firstPlain.byteLength,
              },
              other: rFinalVer,
              detectedAtMs: Date.now(),
            },
            [cc.path]
          );
        }
      }
    }
    const readSourceBlobPlain = async (
      blob: BlobRef
    ): Promise<Bytes | null> => {
      const bEp = blob.epochId ?? undefined;
      const src =
        args.priorSession && (args.priorSession.epochId ?? undefined) === bEp
          ? args.priorSession
          : (session.epochId ?? undefined) === bEp
            ? session
            : null;
      if (!src) return null;
      try {
        return await fetchBlobPlain({
          remote,
          keys: src.keys,
          vaultId: src.vaultId,
          blob,
          epochId: bEp,
          chunkWidth: engine.chunkWidth,
          signal,
        });
      } catch {
        return null;
      }
    };
    for (const rawP of effectiveOldPending) {
      if (!isRecord(rawP) || !isRecord(rawP.op)) continue;
      const op = rawP.op as Op;
      if (
        op.kind === "rename" &&
        oldCaseAliases[normalizeSyncPath(op.from).path]?.localPath ===
          normalizeSyncPath(op.to).path
      ) {
        // 16-7 属于独立 caseAliases 正式所有权的待发改名交由跨纪元 caseAliases 统一契约收口，
        // 严禁在 oldPending 分支按逻辑路径 op.from 读盘误采胜方字节或把胜方/落败方盲目转 held。
        continue;
      }
      const opPathsList = [
        ...new Set(opPaths(op).map((p) => normalizeSyncPath(p).path)),
      ];
      const mainPath = normalizeSyncPath(
        op.kind === "rename" ? op.to : op.path
      ).path;
      const bytesByPath = new Map<string, Bytes | null>();
      for (const cand of opPathsList) {
        try {
          const d = await disk.read?.(cand);
          bytesByPath.set(cand, d ? d.data : null);
        } catch {
          bytesByPath.set(cand, null);
        }
      }
      let bytes: Bytes | null = bytesByPath.get(mainPath) ?? null;
      if (!bytes)
        for (const cand of opPathsList) {
          const b = bytesByPath.get(cand);
          if (b) {
            bytes = b;
            break;
          }
        }
      if (!bytes && op.kind === "put")
        bytes = await readSourceBlobPlain(op.blob);
      if (!bytes)
        for (const pth of opPathsList) {
          const pr = priorFiles[pth];
          if (pr) {
            const b = await readSourceBlobPlain(pr.blob);
            if (b) {
              bytes = b;
              break;
            }
          }
        }
      const rVer = await rOtherVersion(mainPath);
      const fallbackVer = {
        ...(op.kind === "put" ? { blob: op.blob } : {}),
        deviceId: tx.newDeviceId,
        createdAtMs:
          typeof rawP.createdAtMs === "number" ? rawP.createdAtMs : Date.now(),
        plainSha256:
          op.kind === "put"
            ? op.blob.plainSha256
            : (priorFiles[mainPath]?.plainSha256 ??
              rRows[mainPath]?.blob.plainSha256 ??
              "0".repeat(64)),
        plainSize:
          op.kind === "put"
            ? op.blob.plainSize
            : (priorFiles[mainPath]?.blob.plainSize ??
              rRows[mainPath]?.blob.plainSize ??
              0),
      };
      const curVer = bytes
        ? {
            inlineBase64: encodeBytesBase64(bytes),
            deviceId: tx.newDeviceId,
            createdAtMs:
              typeof rawP.createdAtMs === "number"
                ? rawP.createdAtMs
                : Date.now(),
            plainSha256: await sha256(bytes),
            plainSize: bytes.byteLength,
          }
        : fallbackVer;
      const otherVer = rVer ?? fallbackVer;
      if (curVer && otherVer) {
        pushHeldConflict(
          {
            id: uniqueEntryId(mainPath, "oldp"),
            path: mainPath,
            kind: op.kind === "rename" ? "rename-target" : "edit",
            mode: "local-held",
            baseUnavailable: true,
            current: curVer,
            other: otherVer,
            detectedAtMs: Date.now(),
          },
          opPathsList
        );
      }
      const stripped = JSON.stringify({
        ...rawP,
        op: undefined,
        opKind: op.kind,
        opPaths: opPathsList,
      });
      retainedExtra.push({
        path: mainPath,
        txId: tx.txId,
        recordedAtMs: Date.now(),
        rawEntries: [stripped],
        ...(bytes ? { inlineBytesBase64: encodeBytesBase64(bytes) } : {}),
        unrecovered: !bytes,
        sourceKind: op.kind === "rename" ? "oldPending-rename" : "oldPending",
      });
      if (!bytes && !tx.unrecoveredConflictPaths.includes(mainPath))
        tx.unrecoveredConflictPaths.push(mainPath);
      // 26-14 rename 待办的副路径（op.from）同样进入 heldConflictPaths，必须逐路径落下持久保全记录。
      for (const pth of opPathsList) {
        if (pth === mainPath) continue;
        let secBytes = bytesByPath.get(pth) ?? null;
        if (!secBytes && priorFiles[pth])
          secBytes = await readSourceBlobPlain(priorFiles[pth].blob);
        retainedExtra.push({
          path: pth,
          txId: tx.txId,
          recordedAtMs: Date.now(),
          rawEntries: [stripped],
          ...(secBytes
            ? { inlineBytesBase64: encodeBytesBase64(secBytes) }
            : { deleted: true }),
          unrecovered: false,
          sourceKind: op.kind === "rename" ? "oldPending-rename" : "oldPending",
        });
      }
    }
    if (isRecord(oldResolution)) {
      const res = oldResolution as unknown as PendingResolution;
      const pPath = normalizeSyncPath(res.path).path;
      const resBytes =
        res.nextBytes instanceof Uint8Array ? res.nextBytes : null;
      const rVer = await rOtherVersion(pPath);
      if (resBytes) {
        const curVer: ConflictVersion = {
          inlineBase64: encodeBytesBase64(resBytes),
          deviceId: tx.newDeviceId,
          createdAtMs: res.now || Date.now(),
          plainSha256: await sha256(resBytes),
          plainSize: resBytes.byteLength,
        };
        const otherVer: ConflictVersion = rVer ?? {
          ...curVer,
          ...(priorFiles[pPath] ? { blob: priorFiles[pPath].blob } : {}),
        };
        pushHeldConflict(
          {
            id: uniqueEntryId(pPath, "res"),
            path: pPath,
            kind: "edit",
            mode: "local-held",
            baseUnavailable: true,
            current: curVer,
            other: otherVer,
            detectedAtMs: Date.now(),
          },
          [pPath]
        );
      }
      const restObj: Record<string, unknown> = { ...res };
      delete restObj.nextBytes;
      delete restObj.copyBytes;
      retainedExtra.push({
        path: pPath,
        txId: tx.txId,
        recordedAtMs: Date.now(),
        rawEntries: [JSON.stringify(restObj)],
        ...(resBytes ? { inlineBytesBase64: encodeBytesBase64(resBytes) } : {}),
        ...(res.copyPath ? { copyPath: res.copyPath } : {}),
        ...(res.copyBytes instanceof Uint8Array
          ? { copyInlineBase64: encodeBytesBase64(res.copyBytes) }
          : {}),
        unrecovered: !resBytes,
        sourceKind: "oldResolution",
      });
      if (!resBytes && !tx.unrecoveredConflictPaths.includes(pPath))
        tx.unrecoveredConflictPaths.push(pPath);
    }
    // 后文 unpublishedOutbox 循环继续向同一数组追加，必须保持别名
    tx.retainedExtra = retainedExtra;
    tx.preservedConflictIds = [
      ...preservation.preserved.map((c) => c.id),
      ...extraSourceConflicts.map((c) => c.id),
    ];
    const unpublishedOutboxPaths = new Set<string>();
    for (const r of unpublishedOldOutbox) {
      let opsList: Op[] = r.ops ?? [];
      if (r.commitBytes && args.priorSession) {
        try {
          const fc = await readCommit(
            args.priorSession,
            new Uint8Array(r.commitBytes),
            oldLocalDeviceId,
            r.seq
          );
          if (fc.ops.length) opsList = fc.ops;
        } catch {}
      }
      for (const op of opsList)
        for (const p of opPaths(op))
          unpublishedOutboxPaths.add(normalizeSyncPath(p).path);
      const rowMeta = JSON.stringify({
        outboxSeq: r.seq,
        commitBytesSha256: r.commitBytesSha256 ?? null,
        ops: opsList,
      });
      let anyBytes = false;
      let missingPut = false;
      for (const op of opsList) {
        if (op.kind !== "put") continue;
        const b = await readSourceBlobPlain(op.blob);
        if (b) anyBytes = true;
        else missingPut = true;
        const p = normalizeSyncPath(op.path).path;
        retainedExtra.push({
          path: p,
          txId: tx.txId,
          recordedAtMs: Date.now(),
          rawEntries: [rowMeta],
          ...(b ? { inlineBytesBase64: encodeBytesBase64(b) } : {}),
          unrecovered: !b,
          sourceKind: "unpublishedOutbox-blob",
        });
      }
      if (!anyBytes && !missingPut) {
        const firstOpPath = opsList.length ? opPaths(opsList[0])[0] : undefined;
        const candPath =
          firstOpPath ??
          unpublishedOutboxPaths.values().next().value ??
          `outbox-seq-${r.seq}`;
        retainedExtra.push({
          path: normalizeSyncPath(candPath).path,
          txId: tx.txId,
          recordedAtMs: Date.now(),
          rawEntries: [rowMeta],
          unrecovered: false,
          sourceKind: "unpublishedOutbox-ops",
        });
      }
    }
    const allPaths = [
      ...new Set([
        ...Object.keys(priorFiles),
        ...Object.keys(rRows),
        ...listed.map((f) => normalizeSyncPath(f.path).path),
        ...Object.keys(oldScopeSkipped),
        ...Object.keys(oldCaseAliases),
        ...Object.values(oldCaseAliases).map((a) => a.localPath),
        ...unpublishedOutboxPaths,
        ...capacityEntries.keys(),
        ...effectivePrevRetainedPaths,
        ...uncertainPaths,
        ...crossBaselineTargets.map((e) => e.p),
      ]),
    ].sort();
    const crossCleanExpected = freshClean;
    if (pullTakeover) {
      for (const [p, align] of pullTakeover.cleanAlignToTarget) {
        if (
          effectivePrevRetainedPaths.has(p) ||
          uncertainPaths.has(p) ||
          deps.heldPathSet.has(p)
        )
          continue;
        if (rRows[p]?.blob.plainSha256 === align.targetSha256)
          crossCleanExpected.set(p, align.expectedLocalSha256);
      }
    }
    const aliasStates = new Map<string, InterruptedAliasTakeoverState>();
    for (const [lp, entry] of Object.entries(oldCaseAliases)) {
      aliasStates.set(lp, {
        kind: "owned",
        logicalPath: lp,
        localPath: entry.localPath,
        materializedSha256: entry.materializedSha256 ?? null,
        origin: "before",
      });
    }
    if (crossEpochPlanIdx) {
      // 16-8 连续跨纪元接管：用互斥归约器收拢全部中断别名计划（继续拥有 / 已完成退役 / 持久 held），
      // 保留已消费的逻辑与物理身份，严禁已确认退役的逻辑路径回流到普通三方循环读取同 fold 胜方。
      for (const [lp, entry] of Object.entries(
        crossEpochPlanIdx.nextCaseAliases ?? {}
      )) {
        if (!aliasStates.has(lp)) {
          aliasStates.set(lp, {
            kind: "owned",
            logicalPath: lp,
            localPath: entry.localPath,
            materializedSha256: entry.materializedSha256 ?? null,
            origin: "before",
          });
        }
      }
      for (const [lp, entry] of Object.entries(
        crossEpochPlanIdx.oldCaseAliases ?? {}
      )) {
        const pi = crossEpochPlanIdx.paths[lp];
        if (
          !aliasStates.has(lp) &&
          pi?.intent === "clean-align" &&
          pi.physicalPath === entry.localPath
        ) {
          aliasStates.set(lp, {
            kind: "owned",
            logicalPath: lp,
            localPath: entry.localPath,
            materializedSha256: entry.materializedSha256 ?? null,
            origin: "before",
          });
        } else if (
          !aliasStates.has(lp) &&
          !(lp in (crossEpochPlanIdx.nextCaseAliases ?? {}))
        ) {
          aliasStates.set(lp, {
            kind: "retired",
            logicalPath: lp,
            localPath: entry.localPath,
            origin: "target",
          });
        }
      }
      for (const [p, pi] of Object.entries(crossEpochPlanIdx.paths)) {
        if (effectivePrevRetainedPaths.has(p)) continue;
        if (pi.intent !== "clean-align") continue;
        if (pi.expectedLocalSha256 === pi.planDiskSha256) continue;
        const diskPath = pi.physicalPath ?? p;
        if (pi.physicalPath) {
          const physicalIgnored = disk.ignored?.(diskPath) === true;
          const rd = physicalIgnored
            ? null
            : ((await disk.read?.(diskPath)) ?? null);
          const curSha = rd ? await sha256(rd.data) : null;
          const outcome = reduceInterruptedAliasPlan({
            logicalPath: p,
            physicalPath: diskPath,
            beforeSha256: pi.expectedLocalSha256,
            targetSha256: pi.planDiskSha256,
            applied: pi.stage !== "decided",
            actualSha256: curSha,
            physicalIgnored,
          });
          aliasStates.set(p, outcome);
          continue;
        }
        const rd = await disk.read?.(diskPath);
        const curSha = rd ? await sha256(rd.data) : null;
        const origin = materializationOrigin(
          pi.expectedLocalSha256,
          pi.planDiskSha256,
          curSha,
          pi.stage !== "decided"
        );
        if (origin === "unknown") uncertainPaths.add(diskPath);
        else if (origin === "before") crossCleanExpected.set(p, curSha);
        else advancePriorToPlanTarget(deps, p, pi);
      }
      for (const [lp, outcome] of aliasStates) {
        if (outcome.kind === "retired") {
          delete oldCaseAliases[lp];
        } else {
          oldCaseAliases[lp] = {
            localPath: outcome.localPath,
            materializedSha256: outcome.materializedSha256,
          };
        }
      }
      tx.oldCaseAliases = JSON.parse(
        JSON.stringify(oldCaseAliases)
      ) as CaseAliases;
      for (const [lp, outcome] of aliasStates) {
        if (!allPaths.includes(lp)) allPaths.push(lp);
        if (!allPaths.includes(outcome.localPath))
          allPaths.push(outcome.localPath);
      }
      allPaths.sort();
    }
    const attachCapacityBytes = (p: string) => {
      const capE = capacityEntries.get(p);
      const pl = tx.paths[p];
      if (
        capE &&
        !capE.deleted &&
        pl &&
        pl.planDiskSha256 !== null &&
        pl.planDiskSha256 === capE.localPlainSha256
      )
        pl.plannedBytesInlineBase64 = capE.localBytesBase64;
    };
    const attachmentState = await state.getAttachmentState();
    // 16-6 跨纪元接管大小写别名所有权：先按 fold 建立全局物理路径占用表，严格按互斥终态裁决每个别名，
    // 保证任意物理路径（按 fold）至多归属一个逻辑版本，严禁按逻辑路径 p 读/删磁盘误伤同 fold 胜方。
    const remoteFoldOwners = new Map<string, string[]>();
    for (const rp of Object.keys(rRows)) {
      const f = normalizeSyncPath(rp).foldPath;
      const list = remoteFoldOwners.get(f) ?? [];
      list.push(rp);
      remoteFoldOwners.set(f, list);
    }
    const nextCaseAliases: CaseAliases = {};
    const aliasLocalToLogical = new Map<string, string>();
    const consumedAliasLogicalPaths = new Set<string>();
    const usedAliasLocalPaths = new Set<string>();
    const usedAliasLocalFolds = new Set<string>();
    for (const [logicalPath, aliasState] of aliasStates) {
      checkAbort(signal);
      consumedAliasLogicalPaths.add(logicalPath);
      const prior = priorFiles[logicalPath];
      const baseR = rRows[logicalPath] ? { ...rRows[logicalPath] } : null;
      const expectedMatSha =
        aliasState.kind === "retired"
          ? null
          : (aliasState.materializedSha256 ?? prior?.plainSha256 ?? null);
      const effectiveState: InterruptedAliasTakeoverState =
        aliasState.kind === "retired"
          ? aliasState
          : { ...aliasState, materializedSha256: expectedMatSha };
      const copyIgnored = disk.ignored?.(aliasState.localPath) === true;
      const copyActual = copyIgnored
        ? null
        : ((await disk.read?.(aliasState.localPath)) ?? null);
      const copySha = copyActual ? await sha256(copyActual.data) : null;
      const physicalAlreadyHeld =
        deps.heldPathSet.has(aliasState.localPath) ||
        tx.heldConflictPaths.includes(aliasState.localPath);
      const qFold = normalizeSyncPath(aliasState.localPath).foldPath;
      const independentRemoteOwnersAtQ = (
        remoteFoldOwners.get(qFold) ?? []
      ).filter((rp) => rp !== logicalPath && !aliasStates.has(rp));
      const localPathOccupiedByOther =
        independentRemoteOwnersAtQ.length > 0 || usedAliasLocalFolds.has(qFold);

      const holdEditedCopy = (targetPath = aliasState.localPath) => {
        if (!copyActual || !copySha) return;
        const alreadyHeld = (tx.retainedExtra ?? []).some(
          (r) =>
            r.path === targetPath &&
            r.sourceKind === "case-alias-join-edited-copy"
        );
        if (!alreadyHeld) {
          tx.retainedExtra = [
            ...(tx.retainedExtra ?? []),
            {
              path: targetPath,
              txId: tx.txId,
              recordedAtMs: Date.now(),
              sourceKind: "case-alias-join-edited-copy",
              rawEntries: [
                JSON.stringify({
                  logicalPath,
                  physicalPath: targetPath,
                  expectedMatSha,
                  actualSha: copySha,
                  remotePresent: !!baseR,
                  remoteSha: baseR?.blob.plainSha256 ?? null,
                }),
              ],
              inlineBytesBase64: encodeBytesBase64(copyActual.data),
              unrecovered: false,
            },
          ];
        }
        deps.heldPathSet.add(targetPath);
        if (!tx.heldConflictPaths.includes(targetPath))
          tx.heldConflictPaths.push(targetPath);
      };

      const holdMissingCopy = (targetPath = aliasState.localPath) => {
        const alreadyHeld = (tx.retainedExtra ?? []).some(
          (r) =>
            r.path === targetPath &&
            r.sourceKind === "case-alias-join-missing-copy"
        );
        if (!alreadyHeld) {
          tx.retainedExtra = [
            ...(tx.retainedExtra ?? []),
            {
              path: targetPath,
              txId: tx.txId,
              recordedAtMs: Date.now(),
              sourceKind: "case-alias-join-missing-copy",
              rawEntries: [
                JSON.stringify({
                  logicalPath,
                  physicalPath: targetPath,
                  expectedMatSha,
                  actualSha: null,
                  remotePresent: !!baseR,
                  remoteSha: baseR?.blob.plainSha256 ?? null,
                }),
              ],
              deleted: true,
              unrecovered: false,
            },
          ];
        }
        deps.heldPathSet.add(targetPath);
        if (!tx.heldConflictPaths.includes(targetPath))
          tx.heldConflictPaths.push(targetPath);
      };

      const decision = decideAliasJoinTerminal({
        state: effectiveState,
        remotePresent: !!baseR,
        remoteSha256: baseR?.blob.plainSha256 ?? null,
        remoteHasLocalPath: aliasState.localPath in rRows,
        localPathOccupiedByOther,
        copyIgnored,
        copyActualSha256: copySha,
        physicalAlreadyHeld,
      });

      if (decision.kind === "retired-consumed") {
        aliasLocalToLogical.set(aliasState.localPath, logicalPath);
        if (
          decision.releaseLocalPathToRemote &&
          copyActual &&
          copySha &&
          effectiveState.kind === "owned" &&
          expectedMatSha !== null &&
          copySha === expectedMatSha
        ) {
          for (const remoteOwner of independentRemoteOwnersAtQ) {
            if (rRows[remoteOwner]?.blob.plainSha256 !== copySha) {
              crossCleanExpected.set(remoteOwner, copySha);
            }
          }
        }
        tx.paths[logicalPath] = {
          baseR: null,
          rFrontierRef: tx.txId,
          intent: "skip",
          expectedLocalSha256: null,
          planDiskSha256: null,
          stage: "done",
        };
        continue;
      }

      if (decision.kind === "re-owned-materialize" && baseR) {
        if (decision.oldPhysicalDisposition === "hold-edited") {
          holdEditedCopy(aliasState.localPath);
          for (const remoteOwner of independentRemoteOwnersAtQ) {
            if (remoteOwner !== aliasState.localPath) {
              holdEditedCopy(remoteOwner);
            }
          }
        } else if (
          decision.oldPhysicalDisposition === "release-clean" &&
          copyActual &&
          copySha
        ) {
          for (const remoteOwner of independentRemoteOwnersAtQ) {
            if (rRows[remoteOwner]?.blob.plainSha256 !== copySha) {
              crossCleanExpected.set(remoteOwner, copySha);
            }
          }
        }
        const canReuseOldLocalPath =
          !localPathOccupiedByOther &&
          !physicalAlreadyHeld &&
          !usedAliasLocalPaths.has(aliasState.localPath) &&
          (copyIgnored || !copyActual);
        const takenPaths = new Set<string>([
          ...Object.keys(rRows),
          ...allPaths,
          ...Object.keys(tx.paths),
          ...usedAliasLocalPaths,
          ...aliasLocalToLogical.keys(),
          ...deps.heldPathSet,
          ...tx.heldConflictPaths,
        ]);
        const targetLocalPath = canReuseOldLocalPath
          ? aliasState.localPath
          : await availableJoinCopyPath(
              disk,
              tx,
              logicalPath,
              Date.now(),
              takenPaths
            );
        usedAliasLocalPaths.add(targetLocalPath);
        usedAliasLocalFolds.add(normalizeSyncPath(targetLocalPath).foldPath);
        aliasLocalToLogical.set(targetLocalPath, logicalPath);
        if (!allPaths.includes(targetLocalPath)) allPaths.push(targetLocalPath);
        if (decision.oldPhysicalDisposition === "hold-missing-on-new") {
          holdMissingCopy(targetLocalPath);
          nextCaseAliases[logicalPath] = {
            localPath: targetLocalPath,
            materializedSha256: expectedMatSha,
          };
          tx.paths[logicalPath] = {
            baseR,
            rFrontierRef: tx.txId,
            intent: "skip",
            expectedLocalSha256: null,
            planDiskSha256: null,
            stage: "done",
          };
          continue;
        }
        const targetIgnored = disk.ignored?.(targetLocalPath) === true;
        nextCaseAliases[logicalPath] = {
          localPath: targetLocalPath,
          materializedSha256: null,
        };
        if (targetIgnored) {
          tx.paths[logicalPath] = {
            baseR,
            rFrontierRef: tx.txId,
            intent: "skip",
            expectedLocalSha256: null,
            planDiskSha256: null,
            stage: "done",
          };
        } else {
          tx.paths[logicalPath] = {
            baseR,
            rFrontierRef: tx.txId,
            intent: "clean-align",
            physicalPath: targetLocalPath,
            expectedLocalSha256: null,
            planDiskSha256: baseR.blob.plainSha256,
            plannedMtimeMs: baseR.mtimeMs,
            stage: "decided",
          };
        }
        continue;
      }

      usedAliasLocalPaths.add(aliasState.localPath);
      usedAliasLocalFolds.add(qFold);
      aliasLocalToLogical.set(aliasState.localPath, logicalPath);

      if (decision.kind === "owned-skip") {
        nextCaseAliases[logicalPath] = {
          localPath: aliasState.localPath,
          materializedSha256: decision.nextMaterializedSha256,
        };
        const matched =
          copyActual !== null &&
          baseR !== null &&
          copySha === baseR.blob.plainSha256;
        tx.paths[logicalPath] = {
          baseR,
          rFrontierRef: tx.txId,
          intent: "skip",
          expectedLocalSha256: matched ? copySha : null,
          planDiskSha256: matched ? copySha : null,
          stage: "done",
        };
        continue;
      }

      if (decision.kind === "owned-clean-align") {
        if (decision.keepNextAlias) {
          nextCaseAliases[logicalPath] = {
            localPath: aliasState.localPath,
            materializedSha256: decision.nextMaterializedSha256,
          };
        }
        tx.paths[logicalPath] = {
          baseR,
          rFrontierRef: tx.txId,
          intent: "clean-align",
          physicalPath: aliasState.localPath,
          expectedLocalSha256: decision.expectedLocalSha256,
          planDiskSha256: decision.planDiskSha256,
          ...(baseR
            ? { plannedMtimeMs: baseR.mtimeMs }
            : prior
              ? { deleteBaseBlob: prior.blob }
              : {}),
          stage: "decided",
        };
        continue;
      }

      if (decision.kind === "held") {
        if (decision.reason === "missing-copy") holdMissingCopy();
        else holdEditedCopy();
        if (decision.keepNextAlias) {
          nextCaseAliases[logicalPath] = {
            localPath: aliasState.localPath,
            materializedSha256: decision.nextMaterializedSha256,
          };
        }
        tx.paths[logicalPath] = {
          baseR,
          rFrontierRef: tx.txId,
          intent: "skip",
          expectedLocalSha256: null,
          planDiskSha256: null,
          stage: "done",
        };
      }
    }
    tx.nextCaseAliases = nextCaseAliases;
    allPaths.sort();

    for (const p of allPaths) {
      checkAbort(signal);
      if (p in tx.paths) continue;
      const aliasedFrom = aliasLocalToLogical.get(p);
      if (aliasedFrom !== undefined) {
        if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) {
          tx.paths[p] = await buildHeldPlan(deps, p);
          continue;
        }
        if (!rRows[p]) {
          tx.paths[p] = {
            baseR: null,
            rFrontierRef: tx.txId,
            intent: "skip",
            expectedLocalSha256: null,
            planDiskSha256: null,
            stage: "done",
          };
          continue;
        }
        if (!priorFiles[p] && priorFiles[aliasedFrom]) {
          priorFiles[p] = { ...priorFiles[aliasedFrom], path: p };
        }
      }
      const prior = priorFiles[p];
      const entry = attachmentState.entries[p];
      let observed: { data: Bytes; mtimeMs: number } | undefined;
      if (entry && tx.oldScopeSkipped[p] && !disk.ignored?.(p) && disk.read) {
        const actual = await disk.read(p);
        if (actual) {
          observed = actual;
          delete tx.oldScopeSkipped[p];
          delete attachmentState.entries[p];
        } else if (
          prior &&
          !absenceReason(
            prior.blob,
            tx.oldScopeSkipped[p],
            entry,
            false,
            !!disk.exceedsLimit?.(prior.blob.plainSize, p)
          )
        ) {
          delete tx.oldScopeSkipped[p];
          delete attachmentState.entries[p];
          delete priorFiles[p];
        }
      }
      // 9-12 held 路径优先于 clean-align/crossCleanExpected/容量 overlay/重放
      if (deps.heldPathSet.has(p) || tx.heldConflictPaths.includes(p)) {
        tx.paths[p] = await buildHeldPlan(deps, p);
        continue;
      }
      if (uncertainPaths.has(p)) {
        const local = await disk.read?.(p);
        const remoteRow = rRows[p];
        const hash = local ? await sha256(local.data) : null;
        if (hash !== (remoteRow?.blob.plainSha256 ?? null)) {
          await preserveUnknownJoinPath({ tx, deps, session, engine, p });
          continue;
        }
        if (local && remoteRow) delete priorFiles[p];
      }
      if (crossCleanExpected.has(p)) {
        const bR = rRows[p] ? { ...rRows[p] } : null;
        const expected = crossCleanExpected.get(p) ?? null;
        tx.paths[p] = bR
          ? {
              baseR: bR,
              rFrontierRef: tx.txId,
              intent: "clean-align",
              expectedLocalSha256: expected,
              planDiskSha256: bR.blob.plainSha256,
              plannedMtimeMs: bR.mtimeMs,
              stage: "decided",
            }
          : {
              baseR: null,
              rFrontierRef: tx.txId,
              intent: "clean-align",
              expectedLocalSha256: expected,
              planDiskSha256: null,
              ...(priorFiles[p] ? { deleteBaseBlob: priorFiles[p].blob } : {}),
              stage: "decided",
            };
        attachCapacityBytes(p);
        continue;
      }
      const d = await decideJoinPath(deps, p, observed);
      tx.paths[p] = d.plan;
      attachCapacityBytes(p);
    }

    // 17-3 只将明确跳过或无需保护本地编辑的空缺转为按需附件，保留删除与冲突计划。
    for (const [path, plan] of Object.entries(tx.paths)) {
      if (
        consumedAliasLogicalPaths.has(path) ||
        path in nextCaseAliases ||
        plan.physicalPath !== undefined
      )
        continue;
      const row = rRows[path];
      const priorEntry = attachmentState.entries[path];
      if (!row) {
        delete attachmentState.entries[path];
        continue;
      }
      if (
        plan.intent !== "skip" &&
        !(plan.intent === "clean-align" && plan.expectedLocalSha256 === null)
      )
        continue;
      if (disk.ignored?.(path) || !disk.read || (await disk.read(path)))
        continue;
      const evicted = priorEntry?.status === "evicted";
      if (!evicted && !disk.exceedsLimit?.(row.blob.plainSize, path)) continue;
      plan.intent = "skip";
      plan.stage = "done";
      plan.planDiskSha256 = null;
      tx.oldScopeSkipped[path] = { kind: "put", materializedSha256: null };
      attachmentState.entries[path] = {
        status: evicted ? "evicted" : "cloud-only",
        plainSha256: row.blob.plainSha256,
        plainSize: row.blob.plainSize,
        updatedAtMs: Date.now(),
      };
    }
    const allConflicts = [
      ...preservation.preserved,
      ...deps.extraConflicts.values(),
    ];
    const nextRetainedForCommit = mergeRetainedForTx(
      baseRetainedEffective,
      tx.txId,
      tx.retainedExtra ?? []
    );
    // 26-12 逐路径终态不变量：安装基线与删除旧 PULL_PLAN 前，所有 held 路径必须有持久记录支撑。
    assertDurableHeldPaths(
      tx.heldConflictPaths,
      nextRetainedForCommit,
      allConflicts,
      tx.unrecoveredConflictPaths,
      tx.unresolvedConflictsRaw
    );
    const rec = await sealEpochBoxWithKek({
      kek,
      appId: state.vaultAppId,
      vaultId: tx.vaultId,
      recordId: tx.txId,
      purpose: EPOCH_JOIN_PURPOSE,
      saltBoxB64,
      saltKekB64,
      value: tx,
    });
    const dataHash = await sha256(rec.data);
    const rFileRows = Object.values(rRows).map((r) => ({
      path: r.path,
      blob: r.blob,
      mtimeMs: r.mtimeMs,
      lastCommit: r.lastCommit,
      ...(r.contentCommit ? { contentCommit: r.contentCommit } : {}),
    }));
    const joinBlameOps = buildBlameCurOpsFromMap(rRes.blameMap, rFileRows);
    // 16-9 state-installed 阶段不得提前丢弃未完成物化清理的退役别名所有权，
    // 仅在 completeEpochJoin 核实目标达成或持久 held 接管完成后才最终退役。
    const commitCaseAliases: CaseAliases = { ...(tx.nextCaseAliases ?? {}) };
    for (const [lp, alias] of Object.entries(oldCaseAliases)) {
      const pl = tx.paths[lp];
      if (
        pl?.intent === "clean-align" &&
        pl.physicalPath === alias.localPath &&
        pl.stage !== "done" &&
        !(lp in commitCaseAliases)
      ) {
        commitCaseAliases[lp] = {
          localPath: alias.localPath,
          materializedSha256: pl.expectedLocalSha256,
        };
      }
    }
    assertUniqueAliasPhysicalOwnership(
      Object.keys(rRows),
      commitCaseAliases,
      "commitEpochJoin 物理路径所有权唯一性校验"
    );
    await state.commitEpochJoin({
      boxMetaKey: EPOCH_JOIN_BOX_META_KEY,
      boxVal: rec,
      markerMetaKey: EPOCH_JOIN_MARKER_META_KEY,
      marker: {
        txId: tx.txId,
        boxDataSha256: dataHash,
        phase: tx.phase,
        targetEpochId: tx.targetEpochId,
      },
      expectedDataSha256: dataHash,
      files: rFileRows,
      ...(joinBlameOps.length ? { blameOps: joinBlameOps } : {}),
      conflicts: allConflicts,
      seen: tx.rFrontier,
      deviceId: tx.newDeviceId,
      snapshotCreatedAtMs: tx.rootSnapshotCreatedAtMs,
      rootRecordSha256: tx.rootRecordSha256,
      attachmentState,
      scopeSkipped:
        tx.oldScopeSkipped as import("../local/state-store").ScopeSkipped,
      caseAliases: commitCaseAliases,
      admissionCursorPut: {
        mapKey: await admissionCursorMapKey(state, session),
        cursor: admissionCursorOf(adm.state),
      },
      planIndex: planIndexRecordFor(tx, dataHash, Date.now()),
      retainedUnrecovered: nextRetainedForCommit,
      conflictSidecarProofs: preservation.conflictSidecarProofs,
      extraMetaPut: {
        ...(crossEpochArchive
          ? { [EPOCH_SUPERSEDED_JOIN_BOX_META_KEY]: crossEpochArchive }
          : {}),
        ...(pin
          ? {
              [EPOCH_LOCAL_SOURCE_META_KEY]: {
                v: 1,
                vaultId: session.vaultId,
                genesisSha256: pin.genesisSha256,
                epoch: session.epoch,
                epochId: session.epochId,
                rootRecordSha256: session.rootRecordSha256,
                deviceId: tx.newDeviceId,
                recordedAtMs: Date.now(),
              },
            }
          : {}),
      },
      extraMetaDelete: [
        ...(pullTakeover ? [PULL_PLAN, PULL_CURSOR] : []),
        EPOCH_FRESH_INIT_MARKER_META_KEY,
        FRESH_MATERIALIZATION_KEY,
      ],
    });
    clearBlameL1(engine);
    if (joinBlameOps.length) applyBlameOpsToL1(engine, joinBlameOps);
    // 首次落盘后回读并用重新派生的 KEK 解密断言，证明跨重启可解
    const persistedRec = await readJoinBoxRaw(state);
    if (!persistedRec) throw new EpochBoxError("join 盒持久化后丢失");
    const verifyKek = await deriveEpochBoxKek({
      password: args.password,
      secretRaw,
      saltBox: from64(persistedRec.rec.saltBox),
      saltKek: from64(persistedRec.rec.saltKek),
      appId: state.vaultAppId,
      vaultId: session.vaultId,
      recordId: tx.txId,
      purpose: EPOCH_JOIN_PURPOSE,
    });
    await openEpochBoxWithKek({
      kek: verifyKek,
      rec: persistedRec.rec,
      appId: state.vaultAppId,
      vaultId: session.vaultId,
      recordId: tx.txId,
      purpose: EPOCH_JOIN_PURPOSE,
      validate: validateEpochJoinTxShape,
    });
    engine.deviceId = tx.newDeviceId;
  } else {
    // 已有 marker/盒：严格交叉核对后解密恢复
    const kek = await deriveEpochBoxKek({
      password: args.password,
      secretRaw,
      saltBox: from64(existing.rec.saltBox),
      saltKek: from64(existing.rec.saltKek),
      appId: state.vaultAppId,
      vaultId: session.vaultId,
      recordId: existing.marker.txId,
      purpose: EPOCH_JOIN_PURPOSE,
    });
    tx = await openEpochBoxWithKek({
      kek,
      rec: existing.rec,
      appId: state.vaultAppId,
      vaultId: session.vaultId,
      recordId: existing.marker.txId,
      purpose: EPOCH_JOIN_PURPOSE,
      validate: validateEpochJoinTxShape,
    });
    if (
      tx.txId !== existing.marker.txId ||
      tx.phase !== existing.marker.phase ||
      tx.phase !== "state-installed"
    )
      throw new EpochJoinCorruptBoxError(
        "EpochJoinTx 与 marker 的 txId/phase 不一致，fail-closed"
      );
    if (
      session.epochId !== tx.targetEpochId ||
      !session.epochId ||
      session.epoch !== tx.targetEpoch ||
      session.rootRecordSha256 !== tx.rootRecordSha256 ||
      session.vaultId !== tx.vaultId ||
      (await state.deviceId()) !== tx.newDeviceId ||
      (await state.outbox()).some(
        (row) =>
          row.joinTxId !== tx.txId ||
          (row.source &&
            (row.source.deviceId !== tx.newDeviceId ||
              row.source.vaultId !== tx.vaultId ||
              row.source.epoch !== tx.targetEpoch ||
              row.source.epochId !== tx.targetEpochId))
      )
    )
      throw new EpochJoinGateError(
        "当前会话纪元与未完成 join 事务的目标纪元不符"
      );
    boxSess = {
      kek,
      saltBoxB64: existing.rec.saltBox,
      saltKekB64: existing.rec.saltKek,
    };
    engine.deviceId = tx.newDeviceId;
    deps = {
      tx,
      state,
      disk,
      remote,
      session,
      ...(args.priorSession ? { priorSession: args.priorSession } : {}),
      chunkWidth: engine.chunkWidth,
      heldPathSet: new Set(tx.heldConflictPaths),
      extraConflicts: new Map(),
      allConflictsExistingIds: new Set(state.getConflicts().map((c) => c.id)),
      signal,
    };
    // 9-13 resume 也加载持久保全路径并入 held，并持久化回盒
    const resumeRetained = await getRetainedUnrecoveredPaths(state);
    let resumeHeldDirty = false;
    for (const hp of resumeRetained) {
      deps.heldPathSet.add(hp);
      if (!tx.heldConflictPaths.includes(hp)) {
        tx.heldConflictPaths.push(hp);
        resumeHeldDirty = true;
      }
    }
    if (resumeHeldDirty) await persistJoinBox(state, boxSess, tx);
  }

  const exec = await executeJoinLoop({
    engine,
    tx,
    boxSess,
    deps,
    confirmDeletes: !!args.confirmDeletes,
    signal,
  });
  if (exec.status === "awaiting-delete-confirm") {
    return {
      status: "awaiting-delete-confirm",
      txId: tx.txId,
      pendingDeletes: exec.pendingDeletes,
    };
  }

  // 迁移 unresolvedConflictsRaw 到独立持久人工恢复记录（绝不随盒删除而丢失）
  const prevRetained = state.getRetainedUnrecovered();
  const rawByPath = new Map<string, string[]>();
  for (const raw of tx.unresolvedConflictsRaw) {
    try {
      const parsed = JSON.parse(raw) as { path?: string };
      if (parsed && typeof parsed.path === "string") {
        const arr = rawByPath.get(parsed.path) ?? [];
        arr.push(raw);
        rawByPath.set(parsed.path, arr);
      }
    } catch {}
  }
  // 26-8 按原始条目覆盖判定，禁止仅因同路径已有其他 retained 记录而丢弃未恢复冲突条目；
  // 同时若磁盘当前存在与已保存 partial-conflict 载荷不同的本地编辑，一并保全避免丢失。
  const extraRawByPath = new Map<string, Set<string>>();
  const extraBytesFpByPath = new Map<string, Set<string>>();
  for (const r of tx.retainedExtra ?? []) {
    const set = extraRawByPath.get(r.path) ?? new Set<string>();
    for (const entry of r.rawEntries ?? []) set.add(entry);
    extraRawByPath.set(r.path, set);
    const fps = extraBytesFpByPath.get(r.path) ?? new Set<string>();
    if (r.inlineBytesBase64 !== undefined) {
      try {
        fps.add(
          retainedBytesFingerprint(decodeBytesBase64(r.inlineBytesBase64))
        );
      } catch {}
    } else if (r.inlineBytes !== undefined) {
      fps.add(retainedBytesFingerprint(r.inlineBytes));
    } else if (r.inlineDigest) {
      fps.add(r.inlineDigest);
    }
    extraBytesFpByPath.set(r.path, fps);
  }
  const newRetained: RetainedUnrecoveredRecord[] = [];
  for (const path of tx.unrecoveredConflictPaths) {
    const raws = rawByPath.get(path) ?? [];
    const covered = extraRawByPath.get(path);
    const missingRaws = covered ? raws.filter((x) => !covered.has(x)) : raws;
    let diskBytes: Bytes | undefined;
    try {
      const d = await disk.read?.(path);
      if (d) diskBytes = d.data;
    } catch {}
    const existingFps = extraBytesFpByPath.get(path);
    const diskAlreadySaved =
      diskBytes !== undefined &&
      existingFps !== undefined &&
      existingFps.has(retainedBytesFingerprint(diskBytes));
    if (covered && !missingRaws.length) {
      if (diskBytes !== undefined && !diskAlreadySaved) {
        newRetained.push({
          path,
          txId: tx.txId,
          recordedAtMs: Date.now(),
          rawEntries: raws,
          inlineBytesBase64: encodeBytesBase64(diskBytes),
          unrecovered: false,
          sourceKind: "partial-conflict-disk",
        });
      }
      continue;
    }
    const inline =
      diskBytes !== undefined ? encodeBytesBase64(diskBytes) : undefined;
    newRetained.push({
      path,
      txId: tx.txId,
      recordedAtMs: Date.now(),
      rawEntries: missingRaws,
      ...(inline !== undefined ? { inlineBytesBase64: inline } : {}),
      unrecovered: inline === undefined,
    });
  }
  newRetained.push(...(tx.retainedExtra ?? []));
  // 10-4 完成事务按当前 txId 替换并去重，避免与中途原子落账重复
  const retainedAll = mergeRetainedForTx(prevRetained, tx.txId, newRetained);
  // 26-13 完成 join 删除事务盒前再次校验终态不变量（此时 unresolvedRaw 必须已迁移至 retainedAll，禁止再以事务盒字段充数）。
  assertDurableHeldPaths(
    tx.heldConflictPaths,
    retainedAll,
    state.getConflicts(),
    [],
    []
  );
  const unrecoveredByteCount = retainedAll.filter((r) => r.unrecovered).length;
  const targetAdm = await readAdmission(
    { remote, state, session },
    { full: true, ...(signal ? { signal } : {}) }
  );

  const finalCaseAliases: CaseAliases = {};
  for (const [lp, entry] of Object.entries(tx.nextCaseAliases ?? {})) {
    const pl = tx.paths[lp];
    if (
      pl?.intent === "clean-align" &&
      pl.physicalPath === entry.localPath &&
      pl.stage === "done" &&
      pl.planDiskSha256 !== null
    ) {
      finalCaseAliases[lp] = {
        localPath: entry.localPath,
        materializedSha256: pl.planDiskSha256,
      };
    } else {
      finalCaseAliases[lp] = { ...entry };
    }
  }

  assertUniqueAliasPhysicalOwnership(
    state.files.keys(),
    finalCaseAliases,
    "completeEpochJoin 物理路径所有权唯一性校验"
  );

  await state.completeEpochJoin({
    boxMetaKey: EPOCH_JOIN_BOX_META_KEY,
    markerMetaKey: EPOCH_JOIN_MARKER_META_KEY,
    extraMetaDelete: [
      "epochCutoverGuard",
      CUTOVER_BOX_META_KEY,
      CUTOVER_INDEX_META_KEY,
      EPOCH_FRESH_INIT_MARKER_META_KEY,
      EPOCH_JOIN_PLAN_INDEX_KEY,
      ...(tx.capacityArchived ? [CAPACITY_C7_PRESERVE_META_KEY] : []),
      EPOCH_LOCAL_SOURCE_META_KEY,
    ],
    retainedUnrecovered: retainedAll,
    caseAliases: finalCaseAliases,
    ready: {
      vaultId: session.vaultId,
      epoch: session.epoch as number,
      epochId: session.epochId as string,
      rootRecordSha256: session.rootRecordSha256 as string,
    },
    admissionCursorPut: {
      mapKey: await admissionCursorMapKey(state, session),
      cursor: admissionCursorOf(targetAdm.state),
    },
  });

  // 清理完成后执行一次正常 pull 补齐 R 之后刚 admitted 的 commit（正常三方合并）
  const report = await engine.pull(signal);
  return {
    status: "completed",
    txId: tx.txId,
    pulledCommits: report.commits,
    retainedUnrecoveredCount: retainedAll.length,
    unrecoveredByteCount,
  };
}

type ArchivedJoin = NonNullable<Awaited<ReturnType<typeof readJoinBoxRaw>>> & {
  vaultId?: string;
  supersededAtMs: number;
  fromTargetEpochId: string | null;
};

async function archivedJoins(state: StateStore): Promise<ArchivedJoin[]> {
  const saved = await state.getMeta<ArchivedJoin | ArchivedJoin[]>(
    EPOCH_SUPERSEDED_JOIN_BOX_META_KEY
  );
  if (saved === undefined) return [];
  const archives = Array.isArray(saved) ? saved : [saved];
  const vaultId = await state.getVaultId();
  for (const archive of archives) {
    const marker = parseEpochJoinMarker(archive?.marker);
    if (
      !marker ||
      !isEpochBoxRecord(archive.rec) ||
      (archive.vaultId !== undefined && archive.vaultId !== vaultId) ||
      archive.fromTargetEpochId !== (marker.targetEpochId ?? null) ||
      (await sha256(archive.rec.data)) !== marker.boxDataSha256
    )
      throw new EpochJoinCorruptBoxError("旧 join 归档损坏或来源不符");
  }
  return archives;
}

export async function listArchivedJoins(state: StateStore) {
  return (await archivedJoins(state)).map(({ marker, supersededAtMs }) => ({
    txId: marker.txId,
    epochId: marker.targetEpochId,
    supersededAtMs,
  }));
}

export async function readEpochJoinTx(args: {
  state: StateStore;
  password: string;
  secretKeyEncoded?: string;
  secretKeyRaw?: Bytes;
  archivedTxId?: string;
}): Promise<EpochJoinTx | null> {
  const raw = args.archivedTxId
    ? (await archivedJoins(args.state)).find(
        (a) => a.marker.txId === args.archivedTxId
      )
    : await readJoinBoxRaw(args.state);
  if (!raw) return null;
  const secretRaw =
    args.secretKeyRaw ??
    (args.secretKeyEncoded
      ? (await parseSecretKey(args.secretKeyEncoded.trim())).raw
      : undefined);
  if (secretRaw?.length !== 16)
    throw new EpochBoxError("需要 SK_E 解锁 join 加密盒");
  const kek = await deriveEpochBoxKek({
    password: args.password,
    secretRaw,
    saltBox: from64(raw.rec.saltBox),
    saltKek: from64(raw.rec.saltKek),
    appId: args.state.vaultAppId,
    vaultId: (await args.state.getVaultId()) ?? "",
    recordId: raw.marker.txId,
    purpose: EPOCH_JOIN_PURPOSE,
  });
  const vaultId = (await args.state.getVaultId()) ?? "";
  const tx = await openEpochBoxWithKek({
    kek,
    rec: raw.rec,
    appId: args.state.vaultAppId,
    vaultId,
    recordId: raw.marker.txId,
    purpose: EPOCH_JOIN_PURPOSE,
    validate: validateEpochJoinTxShape,
  });
  if (
    tx.txId !== raw.marker.txId ||
    tx.phase !== raw.marker.phase ||
    tx.vaultId !== vaultId ||
    (raw.marker.targetEpochId && tx.targetEpochId !== raw.marker.targetEpochId)
  )
    throw new EpochJoinCorruptBoxError("EpochJoinTx 与 marker 不一致");
  return tx;
}
