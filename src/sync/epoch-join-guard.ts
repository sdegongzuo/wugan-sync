import { normalizeSyncPath } from "../core/path";
import type { BlobRef } from "../core/schema";
import type { Seen } from "../core/vector";
import type { Bytes } from "../crypto/bytes";
import type {
  CaseAliases,
  EpochReadyForSync,
  StateStore,
} from "../local/state-store";
import type { RemoteStore } from "../remote/store";

export const EPOCH_JOIN_BOX_META_KEY = "epochJoinTxBox";
export const EPOCH_JOIN_MARKER_META_KEY = "epochJoinMarker";
export const RETAINED_UNRECOVERED_META_KEY = "retainedUnrecoveredConflicts";
export const EPOCH_JOIN_RECEIPTS_META_KEY = "epochJoinReceipts";
export const EPOCH_JOIN_PLAN_INDEX_KEY = "epochJoinPlanIndexV1" as const;
export const EPOCH_FRESH_INIT_MARKER_META_KEY = "epochFreshInitMarker";
export const EPOCH_READY_FOR_SYNC_META_KEY = "epochReadyForSync";

export class EpochJoinRequiredError extends Error {
  constructor(
    message = "本机尚未完成对当前密钥纪元的对账并入，请先完成纪元加入对账"
  ) {
    super(message);
    this.name = "EpochJoinRequiredError";
  }
}

export type EpochFreshInitMarker = {
  txId?: string;
  vaultId: string;
  epoch: number;
  epochId: string;
  rootRecordSha256: string;
  rootSeen: Record<string, number>;
  phase: "prepared" | "disk-applied";
};

export function parseEpochFreshInitMarker(
  v: unknown
): EpochFreshInitMarker | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v))
    throw new EpochJoinCorruptBoxError("epochFreshInitMarker 结构损坏");
  const r = v as Record<string, unknown>;
  if (
    (r.txId !== undefined && (typeof r.txId !== "string" || !r.txId)) ||
    typeof r.vaultId !== "string" ||
    typeof r.epoch !== "number" ||
    !Number.isSafeInteger(r.epoch) ||
    r.epoch < 2 ||
    typeof r.epochId !== "string" ||
    !r.epochId ||
    typeof r.rootRecordSha256 !== "string" ||
    !r.rootSeen ||
    typeof r.rootSeen !== "object" ||
    (r.phase !== "prepared" && r.phase !== "disk-applied")
  )
    throw new EpochJoinCorruptBoxError("epochFreshInitMarker 字段无效");
  const rootSeen: Record<string, number> = {};
  for (const [k, n] of Object.entries(r.rootSeen as Record<string, unknown>)) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      throw new EpochJoinCorruptBoxError("epochFreshInitMarker rootSeen 非法");
    rootSeen[k] = n;
  }
  return {
    ...(typeof r.txId === "string" ? { txId: r.txId } : {}),
    vaultId: r.vaultId,
    epoch: r.epoch,
    epochId: r.epochId,
    rootRecordSha256: r.rootRecordSha256,
    rootSeen,
    phase: r.phase,
  };
}

export async function getEpochFreshInitMarker(
  state: StateStore
): Promise<EpochFreshInitMarker | null> {
  return parseEpochFreshInitMarker(
    await state.getMeta<unknown>(EPOCH_FRESH_INIT_MARKER_META_KEY)
  );
}

export async function getEpochReadyForSync(
  state: StateStore
): Promise<EpochReadyForSync | null> {
  const raw = await state.getMeta<unknown>(EPOCH_READY_FOR_SYNC_META_KEY);
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new EpochJoinCorruptBoxError("epochReadyForSync 结构损坏");
  const r = raw as Record<string, unknown>;
  if (
    typeof r.vaultId !== "string" ||
    typeof r.epoch !== "number" ||
    !Number.isSafeInteger(r.epoch) ||
    typeof r.epochId !== "string" ||
    typeof r.rootRecordSha256 !== "string"
  )
    throw new EpochJoinCorruptBoxError("epochReadyForSync 字段无效");
  return {
    vaultId: r.vaultId,
    epoch: r.epoch,
    epochId: r.epochId,
    rootRecordSha256: r.rootRecordSha256,
  };
}

export function isReadyForSession(
  ready: EpochReadyForSync | null,
  session: {
    vaultId: string;
    epoch?: number;
    epochId?: string;
    rootRecordSha256?: string;
  }
): boolean {
  return (
    !!ready &&
    ready.vaultId === session.vaultId &&
    ready.epoch === (session.epoch ?? 1) &&
    ready.epochId === (session.epochId ?? "") &&
    ready.rootRecordSha256 === session.rootRecordSha256
  );
}

// 3. 普通同步引擎核心门禁：未完成 marker 一律拒绝；跨纪元必须精确匹配 ready 四元组
export async function assertEpochReadyForSession(
  state: StateStore,
  session: {
    vaultId: string;
    protocolVersion?: number;
    epoch?: number;
    epochId?: string;
    rootRecordSha256?: string;
  },
  opts: {
    allowFreshInitMarker?: boolean;
    allowJoinMarker?: boolean;
    remote?: RemoteStore;
    signal?: AbortSignal;
  } = {}
): Promise<void> {
  if (!opts.allowJoinMarker && (await getEpochJoinMarker(state)))
    throw new EpochJoinInProgressError();
  if (!opts.allowFreshInitMarker && (await getEpochFreshInitMarker(state)))
    throw new EpochJoinInProgressError(
      "新纪元空库初始化尚未完成，请完成恢复后再同步"
    );
  const isCrossEpoch =
    session.epochId !== undefined || (session.epoch ?? 1) >= 2;
  const freshPermitOk =
    !!opts.allowFreshInitMarker &&
    (await getEpochFreshInitMarker(state)) !== null;
  const joinPermitOk =
    !!opts.allowJoinMarker && (await getEpochJoinMarker(state)) !== null;
  if (
    isCrossEpoch &&
    !freshPermitOk &&
    !joinPermitOk &&
    !isReadyForSession(await getEpochReadyForSync(state), session)
  )
    throw new EpochJoinRequiredError();
  const pin = await state.getV2VaultPin();
  const pinEpoch = pin?.epoch ?? 1;
  if (
    pin &&
    !joinPermitOk &&
    (pinEpoch > (session.epoch ?? 1) ||
      (pinEpoch === (session.epoch ?? 1) &&
        (pin.epochId ?? undefined) !== (session.epochId ?? undefined)))
  )
    throw new Error(
      "本机已钉扎其他密钥纪元，当前旧会话禁止继续同步或写入，请解锁新纪元"
    );
  if (
    opts.remote &&
    session.protocolVersion === 2 &&
    !opts.allowFreshInitMarker &&
    !opts.allowJoinMarker
  ) {
    const { readAdmissionBoundEffectiveV2 } = await import("./vault-v2");
    const eff = await readAdmissionBoundEffectiveV2({
      remote: opts.remote,
      state,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (
      eff &&
      ((eff.epoch ?? 1) !== (session.epoch ?? 1) ||
        (eff.epochId ?? undefined) !== (session.epochId ?? undefined))
    )
      throw new Error("远端有效密钥纪元已变化，当前会话禁止继续普通同步或写入");
  }
}

export async function hasLocalEpochStateEvidence(
  state: StateStore
): Promise<boolean> {
  if (state.files.size > 0 || state.conflicts.size > 0) return true;
  if ((await state.outbox()).length > 0 || (await state.pending()).length > 0)
    return true;
  if ((await state.getResolution()) != null) return true;
  const seen = (await state.getSeen()) ?? {};
  if (Object.values(seen).some((n) => n > 0)) return true;
  const appliedRoot = await state.getMeta<string>("appliedRootSha256");
  if (typeof appliedRoot === "string" && appliedRoot.length > 0) return true;
  const snap = await state.lastSnapshot();
  if (snap?.seen && Object.values(snap.seen).some((n) => n > 0)) return true;
  return false;
}

export class EpochJoinInProgressError extends Error {
  constructor(
    message = "存在未完成的密钥纪元加入事务，须先完成 joinEpoch 恢复后才能进行普通同步"
  ) {
    super(message);
    this.name = "EpochJoinInProgressError";
  }
}

export class EpochJoinCorruptBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochJoinCorruptBoxError";
  }
}

export const EPOCH_SUPERSEDED_JOIN_BOX_META_KEY = "epochJoinSupersededBox";

export type EpochJoinMarker = {
  txId: string;
  boxDataSha256: string;
  phase: "prepared" | "state-installed";
  targetEpochId?: string;
};

export type EpochJoinReceiptItem = {
  path: string;
  kind: "put" | "delete";
  plainSha256?: string;
};

export type EpochJoinReceipt = {
  txId: string;
  deviceId: string;
  seq: number;
  commitSha256: string;
  commitKey: string;
  items: EpochJoinReceiptItem[];
  recordedAtMs: number;
};

export type EpochJoinReceiptsMap = Record<
  string,
  Record<string, EpochJoinReceipt>
>;
export type RetainedUnrecoveredRecord = {
  path: string;
  txId: string;
  recordedAtMs: number;
  rawEntries: string[];
  inlineBytesBase64?: string;
  inlineBytes?: Bytes;
  copyPath?: string;
  copyInlineBase64?: string;
  copyInlineBytes?: Bytes;
  inlineBytesKey?: string;
  copyInlineBytesKey?: string;
  inlineByteLength?: number;
  copyByteLength?: number;
  inlineDigest?: string;
  copyDigest?: string;
  contentDigest?: string;
  unrecovered?: boolean;
  deleted?: boolean;
  sourceKind?: string;
};

export function parseEpochJoinMarker(v: unknown): EpochJoinMarker | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object")
    throw new EpochJoinCorruptBoxError("epochJoinMarker 结构损坏");
  const r = v as Record<string, unknown>;
  if (
    typeof r.txId !== "string" ||
    typeof r.boxDataSha256 !== "string" ||
    (r.phase !== "prepared" && r.phase !== "state-installed")
  )
    throw new EpochJoinCorruptBoxError("epochJoinMarker 字段无效");
  return {
    txId: r.txId,
    boxDataSha256: r.boxDataSha256,
    phase: r.phase,
    ...(typeof r.targetEpochId === "string"
      ? { targetEpochId: r.targetEpochId }
      : {}),
  };
}

export async function getEpochJoinMarker(
  state: StateStore
): Promise<EpochJoinMarker | null> {
  const raw = await state.getMeta<unknown>(EPOCH_JOIN_MARKER_META_KEY);
  if (raw === undefined || raw === null) return null;
  return parseEpochJoinMarker(raw);
}

export async function assertNoEpochJoinInProgress(
  state: StateStore
): Promise<void> {
  if ((await state.getMeta<unknown>(EPOCH_JOIN_MARKER_META_KEY)) != null)
    throw new EpochJoinInProgressError();
}

// 10-8 仅真正处于未裁决状态的保全记录拦截路径；纯材料归档不阻断该路径的正常同步/落盘
const ARCHIVAL_RETAINED_KINDS = new Set([
  "unpublishedOutbox-blob",
  "unpublishedOutbox-ops",
  "join-intent",
]);
export function isRetainedHeldRecord(r: { sourceKind?: string }): boolean {
  return !r.sourceKind || !ARCHIVAL_RETAINED_KINDS.has(r.sourceKind);
}
// 11-6 统一记录分类：纯归档材料与真正待裁决 held 分开
export function retainedRecordKind(r: {
  sourceKind?: string;
}): "held" | "archive" {
  return isRetainedHeldRecord(r) ? "held" : "archive";
}
export type RetainedRecordConfirmation = { key: string; digest: string };
export function retainedRecordKey(r: RetainedUnrecoveredRecord): string {
  return JSON.stringify([
    r.path,
    r.txId,
    r.sourceKind ?? "",
    r.recordedAtMs,
    r.deleted === true,
    r.unrecovered === true,
    r.copyPath ?? "",
  ]);
}
function fnv1a32(text: string, seed: number) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
export function retainedFingerprint(text: string): string {
  const a = fnv1a32(text, 0x811c9dc5);
  const b = fnv1a32(text, 0x9e3779b9);
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}
export function retainedBytesFingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5 >>> 0;
  let b = 0x9e3779b9 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i];
    a ^= v;
    a = Math.imul(a, 0x01000193) >>> 0;
    b ^= v;
    b = Math.imul(b, 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}
// 11-7 记录内容摘要覆盖原始条目与全部保全字节，授权绑定具体内容
// 14-8 分键存储剥离 base64 后回退持久化 contentDigest，保持与原记录摘要比特级一致
export function retainedRecordDigest(r: RetainedUnrecoveredRecord): string {
  if (
    r.inlineBytes === undefined &&
    r.copyInlineBytes === undefined &&
    r.inlineBytesBase64 === undefined &&
    r.copyInlineBase64 === undefined &&
    typeof r.contentDigest === "string" &&
    r.contentDigest.length > 0
  )
    return r.contentDigest;
  const inlinePart =
    r.inlineBytes !== undefined
      ? `b:${retainedBytesFingerprint(r.inlineBytes)}`
      : (r.inlineBytesBase64 ?? "");
  const copyPart =
    r.copyInlineBytes !== undefined
      ? `b:${retainedBytesFingerprint(r.copyInlineBytes)}`
      : (r.copyInlineBase64 ?? "");
  const content = JSON.stringify([
    retainedRecordKey(r),
    inlinePart,
    copyPart,
    r.rawEntries ?? [],
  ]);
  return retainedFingerprint(content);
}
export function retainedConfirmationFor(
  r: RetainedUnrecoveredRecord
): RetainedRecordConfirmation {
  return { key: retainedRecordKey(r), digest: retainedRecordDigest(r) };
}
export function matchesRetainedConfirmation(
  r: RetainedUnrecoveredRecord,
  c: RetainedRecordConfirmation
) {
  return c.key === retainedRecordKey(r) && c.digest === retainedRecordDigest(r);
}
export function extractRetainedUnrecoveredPaths(v: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(v)) {
    for (const item of v) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string" &&
        isRetainedHeldRecord(item as { sourceKind?: string })
      )
        out.add((item as { path: string }).path);
    }
  }
  return out;
}

export async function getRetainedUnrecoveredPaths(
  state: StateStore
): Promise<Set<string>> {
  const out = new Set<string>();
  const rows =
    typeof state.getRetainedUnrecovered === "function"
      ? state.getRetainedUnrecovered()
      : undefined;
  if (rows) {
    for (const item of rows) {
      if (item && typeof item.path === "string" && isRetainedHeldRecord(item))
        out.add(item.path);
    }
    return out;
  }
  return extractRetainedUnrecoveredPaths(
    await state.getMeta<unknown>(RETAINED_UNRECOVERED_META_KEY)
  );
}

// 27-3 与 Cycle/Outbox 共享同一生效 held 判定：普通 converged 冲突仅记录历史分歧，不算生效 held 保护。
export function isDurableHeldConflict(c: { mode?: string }): boolean {
  return c.mode === "local-held";
}

// 27-1 统一逐路径终态不变量：任何清除 PULL_PLAN/PULL_CURSOR 或提交/完成 join 的边界，
// 所有 held 路径必须至少有一条会被下次 Cycle/Outbox 实际识别的持久记录支撑（非归档 retained 或 local-held 冲突）。
export function assertDurableHeldPaths(args: {
  heldPaths: Iterable<string>;
  retained: readonly RetainedUnrecoveredRecord[];
  conflicts: readonly { path: string; mode?: string }[];
  unrecoveredPaths?: readonly string[];
  unresolvedRaw?: readonly string[];
  extraDurablePaths?: Iterable<string>;
  context?: string;
}): void {
  const durable = new Set<string>();
  for (const r of args.retained)
    if (isRetainedHeldRecord(r)) durable.add(normalizeSyncPath(r.path).path);
  for (const c of args.conflicts)
    if (isDurableHeldConflict(c)) durable.add(normalizeSyncPath(c.path).path);
  for (const p of args.unrecoveredPaths ?? [])
    durable.add(normalizeSyncPath(p).path);
  for (const raw of args.unresolvedRaw ?? []) {
    try {
      const parsed = JSON.parse(raw) as { path?: string };
      if (typeof parsed?.path === "string")
        durable.add(normalizeSyncPath(parsed.path).path);
    } catch {}
  }
  for (const p of args.extraDurablePaths ?? [])
    durable.add(normalizeSyncPath(p).path);
  for (const hp of args.heldPaths) {
    const norm = normalizeSyncPath(hp).path;
    if (!durable.has(norm))
      throw new Error(
        `${args.context ?? "终态不变量校验"}，held 路径缺少生效的持久保全或 local-held 冲突记录: ${norm}`
      );
  }
}

// 27-4 全局物理路径唯一所有权不变量：任意已激活或挂起的大小写别名所占物理路径（按 fold 规范化），
// 严禁与任何其他认证逻辑路径的物化路径或其他别名的物理路径重叠。
export function physicalPathForLogical(
  logicalPath: string,
  caseAliases: CaseAliases
): string {
  return caseAliases[logicalPath]?.localPath ?? logicalPath;
}

export function assertUniqueAliasPhysicalOwnership(
  logicalPaths: Iterable<string>,
  caseAliases: CaseAliases,
  context = "物理路径所有权唯一性校验"
): void {
  const aliasEntries = Object.entries(caseAliases);
  if (!aliasEntries.length) return;
  const aliasByFold = new Map<
    string,
    { logicalPath: string; localPath: string }
  >();
  for (const [lp, entry] of aliasEntries) {
    const normLp = normalizeSyncPath(lp).path;
    const normLocal = normalizeSyncPath(entry.localPath).path;
    const localFold = normalizeSyncPath(normLocal).foldPath;
    const prev = aliasByFold.get(localFold);
    if (prev && prev.logicalPath !== normLp) {
      throw new Error(
        `${context}失败：物理路径 ${normLocal}（fold=${localFold}）被多个别名共同占用（${prev.logicalPath} 与 ${normLp}）`
      );
    }
    aliasByFold.set(localFold, { logicalPath: normLp, localPath: normLocal });
  }
  for (const lp of logicalPaths) {
    const normLp = normalizeSyncPath(lp).path;
    const phys = physicalPathForLogical(normLp, caseAliases);
    const physFold = normalizeSyncPath(phys).foldPath;
    const aliasOwner = aliasByFold.get(physFold);
    if (aliasOwner && aliasOwner.logicalPath !== normLp) {
      throw new Error(
        `${context}失败：物理路径 ${phys}（fold=${physFold}）同时归属独立逻辑路径 ${normLp} 与别名 ${aliasOwner.logicalPath} -> ${aliasOwner.localPath}`
      );
    }
  }
}

export type EpochJoinPermit = {
  txId: string;
  epochId: string;
  deviceId: string;
  fixedBaseBlobs?: Record<string, BlobRef | null>;
  fixedSeen?: Seen;
};
