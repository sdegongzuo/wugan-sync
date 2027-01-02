import { parse } from "valibot";
import {
  buildCommitBlame,
  decodeFileBlame,
  isBlameTextPath,
  type LineOrigin,
  splitLines,
} from "../core/blame";
import { DeviceHead } from "../core/schema";
import {
  type EpochRecoveryCard,
  EpochRecoveryCard as EpochRecoveryCardSchema,
  type KeyWrapV2Crypto,
  KeyWrapV2Entry,
  type RecoveryWrapV2,
} from "../core/schema-v2";
import { packFile, unpackFile } from "../crypto/blob";
import { type Bytes, decode, random, sha256 } from "../crypto/bytes";
import { encodeMetadata } from "../crypto/envelope";
import { base64, from64 } from "../crypto/keys";
import {
  formatRecoveryKey,
  generateSecretKey,
  parseSecretKey,
} from "../crypto/secret-key";
import {
  buildKeyWrapV2,
  buildRecoveryWrapV2,
  verifyEntryMacV2,
  verifyEntryPrevMacV2,
  verifyKeyCheckValue,
  withUnlockedMasterV2,
} from "../crypto/two-secret";
import type { BlameCurRecord, StateStore } from "../local/state-store";
import {
  bucketVersioningFailureMessage,
  checkAbort,
  isAppendPositionConflict,
  probeRemoteBucketVersioning,
  type RemoteStore,
} from "../remote/store";
import {
  ADMISSION_HARD_LIMIT,
  ADMISSION_NORMAL_LIMIT,
  type AdmissionState,
  admitHashKey,
  buildAdmissionRow,
  computeAdmissionState,
  EpochFrozenError,
  type ParsedAdmissionLine,
  verifyAdmissionBytes,
} from "./admission";
import {
  bootstrapNamespaceAdmission,
  type CommitIntentCandidate,
  commitIntentAdmission,
  isAdmissionActive,
  openAdmission,
  probeAdmission,
  readAdmission,
} from "./admission-io";
import { expandAdmissionLines } from "./admission-manifest";
import { toCrossEpochOrigin } from "./blame";
import {
  deleteEpochBox,
  EpochBoxError,
  readEpochBox,
  writeEpochBox,
} from "./epoch-box";
import {
  activationCandidateKeyFor,
  admissionKeyFor,
  blobKeyFor,
  commitKeyFor,
  rootRecordKeyFor,
} from "./epoch-ns";
import {
  assertFreezeProof,
  buildAndEncodeInitialCommit,
  compareCodePoint,
  computeFilesManifestSha256,
  computeRootAuthTag,
  type EpochTreeFile,
  epochOneBase,
  foldTreeFromCommits,
  freezeProof,
  initEpochBlameMap,
  putImmutableVerified,
  serializeRootRecord,
  verifyAndDecodeEpochRoot,
  verifyFullRemoteTree,
} from "./epoch-root";
import { appendHeadLog, listHeadRefs } from "./head-store";
import { blobKey, readCommit, required } from "./protocol";
import { SnapshotSchema, snapshotObjectKey } from "./snapshot-manager";
import type { VaultSession } from "./vault";
import {
  assertWrapLogAppendCapacity,
  authenticateEpoch,
  buildEpochRotateEntryV2,
  commitV2KeyWrapEntry,
  keyWrapV2LogPath,
  readEffectiveV2,
  serializeKeyWrapLine,
  type V2Effective,
  type V2OssWriteAuth,
  v2RowMacFields,
} from "./vault-v2";

export const CUTOVER_BOX_META_KEY = "epochCutoverDraftBoxV2";
export const CUTOVER_INDEX_META_KEY = "epochCutoverDraftIndexV2";

export type EpochCutoverPhase =
  | "prepared"
  | "frozen"
  | "root-built"
  | "final-card-ready"
  | "committing"
  | "activation-sent"
  | "activated"
  | "aborted";

export type EpochCutoverDraft = {
  v: 1;
  vaultId: string;
  fromEpoch: number;
  fromEpochId: string | null;
  targetEpoch: number;
  targetEpochId: string;
  rotationId: string;
  newDeviceId: string;
  createdByDeviceId: string;
  crypto: KeyWrapV2Crypto;
  cryptoWrapKeyVersion: number;
  recoveryWrap: RecoveryWrapV2;
  secretKeyEncoded: string;
  recoveryKeyEncoded: string;
  fileSeeds: Record<string, string>;
  seedFormatVersion: 1;
  chunkSize: number;
  phase: EpochCutoverPhase;
  finalCardConfirmed: boolean;
  headLogOpId?: string;
  sourceRootRecordSha256?: string;
  rootCreatedAtMs?: number;
  initialCommitKey?: string;
  initialCommitSha256?: string;
  initialCommitBytesBase64?: string;
  snapshotKey?: string;
  snapshotSha256?: string;
  snapshotCiphertextBase64?: string;
  filesManifestSha256?: string;
  fileCount?: number;
  rootRecordKey?: string;
  rootRecordSha256?: string;
  rootJsonBytesBase64?: string;
  finalCard?: EpochRecoveryCard;
  freezeSent?: boolean;
  freezeLineSha256?: string;
  freezeOffset?: number;
  freezeBytesBase64?: string;
  freezeAttempts?: {
    offset: number;
    bytesBase64: string;
    lineSha256: string;
  }[];
  c7CheckedAtMs?: number;
  frozenAdmissionFrontier?: Record<string, number>;
  frozenCommitHashes?: Record<string, string>;
  sourceWrapKeyVersion?: number;
  sourceWrapLogSha256?: string;
  candidateLines?: Record<string, string>;
  candidateOpIds?: Record<string, string>;
  candidateActivationLine?: string;
  candidateLineBytesBase64?: string;
  candidateLineSha256?: string;
  candidateKey?: string;
  committingRevision?: number;
  keyWrapExpectedPosition?: number;
  sourceKeyWrapByteLength?: number;
  sourceKeyWrapLogSha256?: string;
  activationSent?: boolean;
  createdAtMs: number;
  updatedAtMs: number;
};

const PHASES: readonly EpochCutoverPhase[] = [
  "prepared",
  "frozen",
  "root-built",
  "final-card-ready",
  "committing",
  "activation-sent",
  "activated",
  "aborted",
];

function validateDraft(u: unknown): EpochCutoverDraft {
  if (!u || typeof u !== "object") throw new EpochBoxError("切钥草稿结构损坏");
  const d = u as Partial<EpochCutoverDraft>;
  if (
    d.v !== 1 ||
    typeof d.vaultId !== "string" ||
    typeof d.rotationId !== "string" ||
    typeof d.targetEpochId !== "string" ||
    typeof d.newDeviceId !== "string" ||
    typeof d.secretKeyEncoded !== "string" ||
    typeof d.recoveryKeyEncoded !== "string" ||
    typeof d.phase !== "string" ||
    !PHASES.includes(d.phase as EpochCutoverPhase) ||
    !d.crypto ||
    !d.recoveryWrap ||
    !d.fileSeeds ||
    typeof d.fileSeeds !== "object" ||
    typeof d.targetEpoch !== "number" ||
    typeof d.fromEpoch !== "number" ||
    typeof d.cryptoWrapKeyVersion !== "number" ||
    typeof d.createdAtMs !== "number"
  )
    throw new EpochBoxError("切钥草稿字段校验失败，拒绝继续");
  return u as EpochCutoverDraft;
}

export type CutoverPublicInfo = Omit<
  EpochCutoverDraft,
  | "secretKeyEncoded"
  | "recoveryKeyEncoded"
  | "snapshotCiphertextBase64"
  | "initialCommitBytesBase64"
  | "rootJsonBytesBase64"
  | "crypto"
  | "recoveryWrap"
  | "candidateLineBytesBase64"
  | "candidateLines"
> & { hasCandidateLine: boolean };

export function cutoverPublicInfo(d: EpochCutoverDraft): CutoverPublicInfo {
  const {
    secretKeyEncoded: _s,
    recoveryKeyEncoded: _r,
    snapshotCiphertextBase64: _sc,
    initialCommitBytesBase64: _ic,
    rootJsonBytesBase64: _rj,
    crypto: _c,
    recoveryWrap: _rw,
    candidateLineBytesBase64: _cb,
    candidateLines: _cl,
    ...rest
  } = d;
  return { ...rest, hasCandidateLine: !!d.candidateActivationLine };
}

export class EpochCutoverGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochCutoverGateError";
  }
}

export class EpochCutoverPositionPreemptedError extends Error {
  constructor(message = "key-wrap 预期位置已被其他记录占据（确凿未写入）") {
    super(message);
    this.name = "EpochCutoverPositionPreemptedError";
  }
}

export class EpochCommittingNeedsOldKeyError extends Error {
  constructor(
    message = "key-wrap 预期位置已被抢占，异机续传需提供旧纪元口令与 Secret Key 解锁旧会话后重包新 revision"
  ) {
    super(message);
    this.name = "EpochCommittingNeedsOldKeyError";
  }
}

export class EpochCutoverUncertainError extends Error {
  constructor(message = "激活写入结果暂不确定，请重试发送完全相同的候选字节") {
    super(message);
    this.name = "EpochCutoverUncertainError";
  }
}

export async function assertStrictVersioningDisabled(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<void> {
  if (
    remote.supportsAppendObject !== true ||
    typeof remote.appendObject !== "function"
  )
    throw new EpochCutoverGateError("远端不支持 AppendObject，拒绝撤销写入");
  const probe = await probeRemoteBucketVersioning(remote, signal);
  if (!probe)
    throw new EpochCutoverGateError(
      "无法核实桶版本控制状态（缺少 bucketVersioning），拒绝撤销写入"
    );
  const v = probe.state;
  if (v !== "disabled") {
    const detail = probe.failure
      ? bucketVersioningFailureMessage(
          probe.failure,
          probe.httpStatus,
          probe.errorCode
        )
      : `桶版本控制状态为 ${v}`;
    throw new EpochCutoverGateError(
      `${detail}，撤销与清扫写入要求版控严格 disabled`
    );
  }
}

// 2. Explicit decorator implementing every RemoteStore method so future write methods fail closed by default.
export class StrictWriteRemote implements RemoteStore {
  readonly appendObject?: RemoteStore["appendObject"];
  readonly getRange?: RemoteStore["getRange"];
  readonly bucketVersioning?: RemoteStore["bucketVersioning"];
  readonly probeBucketVersioning?: RemoteStore["probeBucketVersioning"];

  constructor(private readonly inner: RemoteStore) {
    if (typeof inner.appendObject === "function") {
      const fn = inner.appendObject.bind(inner);
      this.appendObject = async (key, position, body, contentType, options) => {
        await assertStrictVersioningDisabled(this.inner, options?.signal);
        return fn(key, position, body, contentType, options);
      };
    }
    if (typeof inner.getRange === "function") {
      this.getRange = inner.getRange.bind(inner);
    }
    if (typeof inner.bucketVersioning === "function") {
      this.bucketVersioning = inner.bucketVersioning.bind(inner);
    }
    if (typeof inner.probeBucketVersioning === "function") {
      this.probeBucketVersioning = inner.probeBucketVersioning.bind(inner);
    }
  }
  get supportsPutIfMatch(): boolean | undefined {
    return this.inner.supportsPutIfMatch;
  }
  get supportsAppendObject(): boolean | undefined {
    return this.inner.supportsAppendObject;
  }
  list(prefix: string, options?: Parameters<RemoteStore["list"]>[1]) {
    return this.inner.list(prefix, options);
  }
  head(key: string, signal?: AbortSignal) {
    return this.inner.head(key, signal);
  }
  get(key: string, options?: Parameters<RemoteStore["get"]>[1]) {
    return this.inner.get(key, options);
  }
  async put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    options?: Parameters<RemoteStore["put"]>[3]
  ) {
    await assertStrictVersioningDisabled(this.inner, options?.signal);
    return this.inner.put(key, body, contentType, options);
  }
  async delete(key: string, signal?: AbortSignal, etag?: string) {
    await assertStrictVersioningDisabled(this.inner, signal);
    return this.inner.delete(key, signal, etag);
  }
  async deleteMany(keys: string[], signal?: AbortSignal) {
    if (this.inner.deleteMany) {
      await assertStrictVersioningDisabled(this.inner, signal);
      return this.inner.deleteMany(keys, signal);
    }
    for (const key of keys) {
      await assertStrictVersioningDisabled(this.inner, signal);
      await this.inner.delete(key, signal);
    }
  }
}

// 版控与 AppendObject 门禁包裹 RemoteStore 的全部真实写方法，每次写请求前实时校验
export function strictWriteRemote(remote: RemoteStore): RemoteStore {
  return new StrictWriteRemote(remote);
}

export const CAPACITY_C7_PRESERVE_META_KEY =
  "epochCapacityPreserveC7V1" as const;

export type CapacityPreservedEdit = {
  path: string;
  priorBlob?: import("../core/schema").BlobRef;
  priorMtimeMs?: number;
  priorLastCommit?: { deviceId: string; seq: number; createdAtMs?: number };
  deleted?: boolean;
  localPlainSha256: string;
  localBytesBase64: string;
  localSize: number;
  localMtimeMs: number;
};

export type CapacityC7PreserveRecord = {
  version: 2;
  recordedAtMs: number;
  admissionLastOffset: number;
  vaultId: string;
  sourceEpoch: number;
  sourceEpochId: string | null;
  targetEpoch?: number;
  targetEpochId?: string;
  rotationId?: string;
  sourceRootRecordSha256?: string;
  frozenAdmissionFrontier?: Record<string, number>;
  frozenAdmissionLastOffset?: number;
  entries: CapacityPreservedEdit[];
};

export function capacityRecordBoundToSource(
  r: CapacityC7PreserveRecord,
  source: {
    vaultId: string;
    epoch: number;
    epochId?: string | null;
    rootRecordSha256?: string;
  }
): boolean {
  if (
    r.vaultId !== source.vaultId ||
    r.sourceEpoch !== source.epoch ||
    r.sourceEpochId !== (source.epochId ?? null)
  )
    return false;
  if (
    r.sourceRootRecordSha256 !== undefined &&
    r.sourceRootRecordSha256 !== (source.rootRecordSha256 ?? undefined)
  )
    return false;
  return true;
}

export async function capacityPreserveBytesValid(
  r: CapacityC7PreserveRecord
): Promise<boolean> {
  const emptySha = await sha256(new Uint8Array(0));
  for (const e of r.entries) {
    let bytes: Bytes;
    try {
      bytes = from64(e.localBytesBase64);
    } catch {
      return false;
    }
    if (bytes.length !== e.localSize) return false;
    if ((await sha256(bytes)) !== e.localPlainSha256) return false;
    if (e.deleted) {
      if (bytes.length !== 0 || e.localPlainSha256 !== emptySha) return false;
    }
  }
  return true;
}

export function isNearAdmissionSoftLimitState(st: {
  status: string;
  lastOffset: number;
}): boolean {
  const nearMargin = Math.min(
    256 * 1024,
    Math.floor(ADMISSION_NORMAL_LIMIT / 4)
  );
  return (
    (st.status === "PUBLISHING" || st.status === "FROZEN") &&
    st.lastOffset >= ADMISSION_NORMAL_LIMIT - nearMargin
  );
}

export function isCapacityPreserveRecord(
  v: unknown
): v is CapacityC7PreserveRecord {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (
    r.version !== 2 ||
    !Array.isArray(r.entries) ||
    typeof r.recordedAtMs !== "number" ||
    typeof r.admissionLastOffset !== "number" ||
    typeof r.vaultId !== "string" ||
    typeof r.sourceEpoch !== "number" ||
    !(typeof r.sourceEpochId === "string" || r.sourceEpochId === null)
  )
    return false;
  return r.entries.every((e) => {
    if (!e || typeof e !== "object") return false;
    const x = e as Record<string, unknown>;
    if (x.deleted !== undefined && typeof x.deleted !== "boolean") return false;
    const deleted = x.deleted === true;
    return (
      typeof x.path === "string" &&
      typeof x.localPlainSha256 === "string" &&
      typeof x.localBytesBase64 === "string" &&
      typeof x.localSize === "number" &&
      Number.isSafeInteger(x.localSize) &&
      x.localSize >= 0 &&
      typeof x.localMtimeMs === "number" &&
      (!deleted || (x.localSize === 0 && x.localBytesBase64 === ""))
    );
  });
}

export async function assertLocalC7Clean(
  state: StateStore,
  opts?: {
    remote?: RemoteStore;
    session?: VaultSession;
    signal?: AbortSignal;
  }
): Promise<void> {
  const outboxRows = await state.outbox();
  if (outboxRows.length) {
    let softLimitPreserved = false;
    if (opts?.remote && opts?.session) {
      try {
        const adm = await readAdmission(
          { remote: opts.remote, state, session: opts.session },
          { ...(opts.signal ? { signal: opts.signal } : {}) }
        );
        const st = adm.state;
        const nearMargin = Math.min(
          256 * 1024,
          Math.floor(ADMISSION_NORMAL_LIMIT / 4)
        );
        const nearSoftLimit =
          st.lastOffset >= ADMISSION_NORMAL_LIMIT - nearMargin;
        if (
          nearSoftLimit &&
          (st.status === "PUBLISHING" || st.status === "FROZEN")
        ) {
          const localDev = await state.deviceId();
          const sorted = [...outboxRows].sort((a, b) => a.seq - b.seq);
          let expectedSeq = (st.admittedSeq[localDev] ?? 0) + 1;
          softLimitPreserved = sorted.every((r) => {
            const unadmitted =
              r.commitBytesSha256 &&
              ((st.admittedSeq[localDev] ?? 0) < r.seq ||
                st.admittedHashes.get(admitHashKey(localDev, r.seq)) !==
                  r.commitBytesSha256);
            const ok = !!unadmitted && r.seq === expectedSeq;
            expectedSeq++;
            return ok;
          });
        }
      } catch {
        softLimitPreserved = false;
      }
    }
    if (!softLimitPreserved)
      throw new EpochCutoverGateError(
        "C7 不满足：本机仍存在未发布 Outbox，拒绝切钥"
      );
  }
  if ((await state.pending()).length)
    throw new EpochCutoverGateError(
      "C7 不满足：本机仍存在未处理 pending，拒绝切钥"
    );
  if (state.conflicts.size > 0)
    throw new EpochCutoverGateError(
      "C7 不满足：本机仍存在未解决冲突，拒绝切钥"
    );
  if ((await state.getResolution()) != null)
    throw new EpochCutoverGateError(
      "C7 不满足：本机存在未完成的冲突解决操作，拒绝切钥"
    );
  if (!(await state.snapshotTrusted()))
    throw new EpochCutoverGateError("C7 不满足：本地快照基线不受信，拒绝切钥");
}

function mustWrapBytes(st: V2Effective): Bytes {
  return st.rawWrapLogBytes ?? new Uint8Array(0);
}

function findLineStartAt(raw: Bytes, pos: number): Bytes | null {
  if (pos < 0 || pos >= raw.byteLength) return null;
  let end = pos;
  while (end < raw.byteLength && raw[end] !== 0x0a) end++;
  if (end >= raw.byteLength) return null;
  return raw.subarray(pos, end + 1);
}

function exactLineAt(raw: Bytes, pos: number, lineBytes: Bytes): boolean {
  if (pos + lineBytes.byteLength > raw.byteLength) return false;
  for (let i = 0; i < lineBytes.byteLength; i++) {
    if (raw[pos + i] !== lineBytes[i]) return false;
  }
  return true;
}

function requireKeyWrapCapacityReserved(st: V2Effective): void {
  assertWrapLogAppendCapacity(st.position, st.entries.length + 10, 4096);
}

async function persistDraft(
  state: StateStore,
  draft: EpochCutoverDraft,
  newPassword: string,
  skERaw: Bytes
): Promise<void> {
  draft.updatedAtMs = Date.now();
  await writeEpochBox({
    state,
    boxMetaKey: CUTOVER_BOX_META_KEY,
    indexMetaKey: CUTOVER_INDEX_META_KEY,
    indexValue: {
      v: 1,
      boxKey: CUTOVER_BOX_META_KEY,
      vaultId: draft.vaultId,
      rotationId: draft.rotationId,
      newDeviceId: draft.newDeviceId,
      targetEpochId: draft.targetEpochId,
      phase: draft.phase,
    },
    recordId: draft.rotationId,
    purpose: "cutover-draft",
    vaultId: draft.vaultId,
    password: newPassword,
    secretRaw: skERaw,
    value: draft,
    ...((draft.phase as string) === "committing" ||
    (draft.phase as string) === "activation-sent" ||
    (draft.phase as string) === "activated"
      ? {
          extraMetaPut: {
            epochCutoverGuard: {
              rotationId: draft.rotationId,
              targetEpochId: draft.targetEpochId,
              phase: draft.phase,
            },
          },
        }
      : {}),
  });
}

export async function hasEpochCutoverBox(state: StateStore): Promise<boolean> {
  return !!(await state.getMeta(CUTOVER_INDEX_META_KEY));
}

export async function peekEpochCutoverIndex(state: StateStore): Promise<{
  rotationId: string;
  targetEpochId: string;
  phase: EpochCutoverPhase;
} | null> {
  const idx = await state.getMeta<{
    rotationId?: string;
    targetEpochId?: string;
    phase?: EpochCutoverPhase;
  }>(CUTOVER_INDEX_META_KEY);
  if (!idx?.rotationId || !idx.targetEpochId || !idx.phase) return null;
  return {
    rotationId: idx.rotationId,
    targetEpochId: idx.targetEpochId,
    phase: idx.phase,
  };
}

export async function loadEpochCutoverDraft(args: {
  state: StateStore;
  password: string;
  secretKeyEncoded: string;
}): Promise<{ draft: EpochCutoverDraft; skERaw: Bytes } | null> {
  const idx = await args.state.getMeta<{
    rotationId?: string;
    vaultId?: string;
  }>(CUTOVER_INDEX_META_KEY);
  if (!idx?.rotationId || !idx.vaultId) return null;
  const skE = await parseSecretKey(args.secretKeyEncoded.trim());
  const draft = await readEpochBox<EpochCutoverDraft>({
    state: args.state,
    boxMetaKey: CUTOVER_BOX_META_KEY,
    recordId: idx.rotationId,
    purpose: "cutover-draft",
    vaultId: idx.vaultId,
    password: args.password,
    secretRaw: skE.raw,
    validate: validateDraft,
  });
  if (!draft) return null;
  if (draft.secretKeyEncoded !== skE.encoded)
    throw new EpochCutoverGateError("提供的 SK_E 与草稿内新 Secret Key 不一致");
  return { draft, skERaw: skE.raw };
}

async function mustLoadDraft(args: {
  state: StateStore;
  password: string;
  secretKeyEncoded: string;
}): Promise<{
  draft: EpochCutoverDraft;
  skE: Awaited<ReturnType<typeof parseSecretKey>>;
}> {
  const skE = await parseSecretKey(args.secretKeyEncoded.trim());
  const loaded = await loadEpochCutoverDraft({
    state: args.state,
    password: args.password,
    secretKeyEncoded: skE.encoded,
  });
  if (!loaded)
    throw new EpochCutoverGateError("本地不存在未完成的切钥加密草稿");
  return { draft: loaded.draft, skE };
}

export async function unlockDraftKeys(
  draft: EpochCutoverDraft,
  newPassword: string,
  skERaw: Bytes
): Promise<{
  masterCopy: Bytes;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  authKey: CryptoKey;
}> {
  return withUnlockedMasterV2(
    {
      password: newPassword,
      secretKeyRaw: skERaw,
      crypto: draft.crypto,
      vaultId: draft.vaultId,
      keyVersion: draft.cryptoWrapKeyVersion,
    },
    async (master, keys, authKey) => {
      await verifyKeyCheckValue(
        keys.metaKey,
        draft.vaultId,
        draft.crypto.keyCheck
      );
      return { masterCopy: new Uint8Array(master), keys, authKey };
    }
  );
}

function epochTargetSession(
  draft: EpochCutoverDraft,
  keys: { contentKey: CryptoKey; metaKey: CryptoKey },
  authKey: CryptoKey
): VaultSession {
  return {
    vaultId: draft.vaultId,
    keys,
    authKey,
    protocolVersion: 2,
    epoch: draft.targetEpoch,
    epochId: draft.targetEpochId,
    keyVersion: draft.cryptoWrapKeyVersion,
    rootRecordKey: draft.rootRecordKey ?? rootRecordKeyFor(draft.targetEpochId),
    ...(draft.rootRecordSha256
      ? { rootRecordSha256: draft.rootRecordSha256 }
      : {}),
  };
}

export async function prepareEpochCutover(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  newPassword: string;
  stage1SecretsConfirmed: boolean;
  targetEpochId?: string;
  rotationId?: string;
  newDeviceId?: string;
  verifyLocalClean?: (signal?: AbortSignal) => Promise<boolean>;
  allowCapacitySoftLimitLocalEdits?: boolean;
  signal?: AbortSignal;
}): Promise<{
  draft: CutoverPublicInfo;
  secretKeyEncoded: string;
  recoveryKeyEncoded: string;
}> {
  if (!args.stage1SecretsConfirmed)
    throw new EpochCutoverGateError(
      "必须显式确认新 SK_E 与 RK_E 将离线备份后再准备切钥草稿"
    );
  if (!args.newPassword) throw new EpochCutoverGateError("新口令不能为空");
  const { remote, state, session } = args;
  const st = await readEffectiveV2(remote, args.signal);
  if (!st) throw new Error("远端缺少 v2 创世对象");
  if (
    st.updateMode !== "oss-append-log" ||
    remote.supportsAppendObject !== true
  )
    throw new EpochCutoverGateError(
      "密钥纪元撤销仅支持 OSS AppendObject 密钥日志模式"
    );
  const sourceEpoch = st.epoch ?? 1;
  if ((session.epoch ?? 1) !== sourceEpoch)
    throw new EpochCutoverGateError("当前会话 epoch 与远端有效 epoch 不一致");
  if (!session.authKey)
    throw new EpochCutoverGateError("源纪元会话缺少 authKey");
  if (!(await isAdmissionActive({ remote, state, session }, args.signal)))
    throw new EpochCutoverGateError(
      "请先在 C8 显式确认启用 admission 权威后再发起密钥撤销"
    );

  const existing = await probeAdmission(
    { remote, state, session },
    { full: true, signal: args.signal }
  );
  if (existing?.state.status !== "PUBLISHING")
    throw new EpochCutoverGateError(
      "源纪元 admission 未处于 PUBLISHING，不能发起撤销"
    );
  if (existing.state.lastOffset > ADMISSION_HARD_LIMIT - 256 * 1024)
    throw new EpochCutoverGateError("admission 剩余控制预算不足，拒绝开始冻结");
  requireKeyWrapCapacityReserved(st);
  await assertLocalC7Clean(state, {
    remote: args.remote,
    session: args.session,
    ...(args.signal ? { signal: args.signal } : {}),
  });
  if (args.verifyLocalClean && !(await args.verifyLocalClean(args.signal)))
    throw new EpochCutoverGateError(
      "本地磁盘存在未同步或未可信扫描的编辑，拒绝发起切钥；请先执行普通同步并处理批量删除确认后重试"
    );
  let capacityRecord: CapacityC7PreserveRecord | undefined;
  if (args.allowCapacitySoftLimitLocalEdits) {
    const capAdm = await readAdmission(
      { remote, state, session },
      { ...(args.signal ? { signal: args.signal } : {}) }
    );
    if (isNearAdmissionSoftLimitState(capAdm.state)) {
      const capRaw = await state.getMeta<unknown>(
        CAPACITY_C7_PRESERVE_META_KEY
      );
      if (
        !isCapacityPreserveRecord(capRaw) ||
        !capacityRecordBoundToSource(capRaw, {
          vaultId: st.vaultId,
          epoch: sourceEpoch,
          epochId: st.epochId ?? null,
          ...(st.rootRecordSha256
            ? { rootRecordSha256: st.rootRecordSha256 }
            : {}),
        }) ||
        !(await capacityPreserveBytesValid(capRaw))
      )
        throw new EpochCutoverGateError(
          "容量保全切钥缺少与当前源纪元绑定且字节哈希有效的本地未同步修改保全记录，拒绝切钥"
        );
      capacityRecord = capRaw;
    }
  }

  const prev = await peekEpochCutoverIndex(state);
  if (prev && prev.phase !== "aborted")
    throw new EpochCutoverGateError(
      "已存在未完成的切钥草稿，请先恢复或放弃原切钥流程"
    );

  const sk = await generateSecretKey();
  const rkRaw = random(32);
  const targetEpochId = args.targetEpochId ?? crypto.randomUUID();
  const rotationId = args.rotationId ?? crypto.randomUUID();
  const newDeviceId = args.newDeviceId ?? crypto.randomUUID();
  const targetEpoch = sourceEpoch + 1;
  const cryptoWrapKeyVersion = st.keyVersion + 1;
  const masterE = random(32);
  try {
    const newCrypto = await buildKeyWrapV2({
      password: args.newPassword,
      secretKeyRaw: sk.raw,
      master: masterE,
      vaultId: st.vaultId,
      keyVersion: cryptoWrapKeyVersion,
    });
    const recoveryWrap = await buildRecoveryWrapV2({
      recoveryKeyRaw: rkRaw,
      master: masterE,
      vaultId: st.vaultId,
      recoveryVersion: (st.recoveryWrap?.recoveryVersion ?? 0) + 1,
    });
    const now = Date.now();
    const draft: EpochCutoverDraft = {
      v: 1,
      vaultId: st.vaultId,
      fromEpoch: sourceEpoch,
      fromEpochId: sourceEpoch >= 2 ? (st.epochId ?? null) : null,
      targetEpoch,
      targetEpochId,
      rotationId,
      newDeviceId,
      createdByDeviceId: await state.deviceId(),
      crypto: newCrypto,
      cryptoWrapKeyVersion,
      recoveryWrap,
      secretKeyEncoded: sk.encoded,
      recoveryKeyEncoded: await formatRecoveryKey(rkRaw),
      fileSeeds: {},
      seedFormatVersion: 1,
      chunkSize: 4 * 1024 * 1024,
      phase: "prepared",
      finalCardConfirmed: false,
      c7CheckedAtMs: Date.now(),
      ...(st.rootRecordSha256
        ? { sourceRootRecordSha256: st.rootRecordSha256 }
        : {}),
      createdAtMs: now,
      updatedAtMs: now,
    };
    await persistDraft(state, draft, args.newPassword, sk.raw);
    if (capacityRecord) {
      await state.commit({
        metaPut: {
          [CAPACITY_C7_PRESERVE_META_KEY]: {
            ...capacityRecord,
            vaultId: draft.vaultId,
            sourceEpoch: draft.fromEpoch,
            sourceEpochId: draft.fromEpochId,
            targetEpoch: draft.targetEpoch,
            targetEpochId: draft.targetEpochId,
            rotationId: draft.rotationId,
            ...(st.rootRecordSha256
              ? { sourceRootRecordSha256: st.rootRecordSha256 }
              : {}),
          } satisfies CapacityC7PreserveRecord,
        },
      });
    }
    return {
      draft: cutoverPublicInfo(draft),
      secretKeyEncoded: sk.encoded,
      recoveryKeyEncoded: draft.recoveryKeyEncoded,
    };
  } finally {
    masterE.fill(0);
  }
}

export async function freezeEpochCutover(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  password: string;
  secretKeyEncoded: string;
  verifyLocalClean?: (signal?: AbortSignal) => Promise<boolean>;
  allowCapacitySoftLimitLocalEdits?: boolean;
  signal?: AbortSignal;
}): Promise<CutoverPublicInfo> {
  const { state, sourceSession, signal } = args;
  const remote = strictWriteRemote(args.remote);
  const { draft, skE } = await mustLoadDraft({
    state,
    password: args.password,
    secretKeyEncoded: args.secretKeyEncoded,
  });
  const ctx = { remote, state, session: sourceSession };
  const adm0 = await readAdmission(ctx, { full: true, signal });
  if (
    args.allowCapacitySoftLimitLocalEdits &&
    isNearAdmissionSoftLimitState(adm0.state)
  ) {
    const capRaw = await state.getMeta<unknown>(CAPACITY_C7_PRESERVE_META_KEY);
    if (
      !isCapacityPreserveRecord(capRaw) ||
      !capacityRecordBoundToSource(capRaw, {
        vaultId: draft.vaultId,
        epoch: draft.fromEpoch,
        epochId: draft.fromEpochId,
        ...(draft.sourceRootRecordSha256
          ? { rootRecordSha256: draft.sourceRootRecordSha256 }
          : {}),
      }) ||
      !(await capacityPreserveBytesValid(capRaw))
    )
      throw new EpochCutoverGateError(
        "容量保全切钥缺少与当前源纪元/草稿绑定且字节哈希有效的本地未同步修改保全记录，拒绝冻结"
      );
    const hasTargetBinding =
      capRaw.targetEpoch !== undefined ||
      capRaw.targetEpochId !== undefined ||
      capRaw.rotationId !== undefined;
    if (
      hasTargetBinding &&
      (capRaw.targetEpoch !== draft.targetEpoch ||
        capRaw.targetEpochId !== draft.targetEpochId ||
        capRaw.rotationId !== draft.rotationId)
    )
      throw new EpochCutoverGateError(
        "容量保全记录绑定的目标纪元/rotationId 与当前切钥草稿不符，拒绝冻结"
      );
    await state.commit({
      metaPut: {
        [CAPACITY_C7_PRESERVE_META_KEY]: {
          ...capRaw,
          vaultId: draft.vaultId,
          sourceEpoch: draft.fromEpoch,
          sourceEpochId: draft.fromEpochId,
          targetEpoch: draft.targetEpoch,
          targetEpochId: draft.targetEpochId,
          rotationId: draft.rotationId,
          ...(draft.sourceRootRecordSha256
            ? { sourceRootRecordSha256: draft.sourceRootRecordSha256 }
            : {}),
        } satisfies CapacityC7PreserveRecord,
      },
    });
  }
  if (
    (adm0.state.status === "FROZEN" || adm0.state.status === "COMMITTING") &&
    adm0.state.activeFreeze?.rotationId === draft.rotationId
  ) {
    return finishFreezeDraft(
      state,
      draft,
      skE.raw,
      args.password,
      adm0.state,
      adm0.lines
    );
  }
  if (draft.phase !== "prepared" && !draft.freezeSent)
    throw new EpochCutoverGateError(
      "草稿已离开 prepared 阶段且未记录冻结，请核对 admission"
    );
  await assertLocalC7Clean(state, {
    remote: args.remote,
    session: sourceSession,
    ...(signal ? { signal } : {}),
  });
  if (args.verifyLocalClean && !(await args.verifyLocalClean(signal)))
    throw new EpochCutoverGateError(
      "C7 不满足：本地磁盘存在未同步或未可信扫描的编辑，拒绝冻结；请先执行普通同步并处理批量删除确认后重试"
    );
  draft.c7CheckedAtMs = Date.now();
  await persistDraft(state, draft, args.password, skE.raw);
  if (adm0.state.status !== "PUBLISHING")
    throw new EpochFrozenError(
      adm0.state.status,
      "已有其他密钥撤销占用 admission"
    );

  const st = await readEffectiveV2(remote, signal);
  if (!st || (st.epoch ?? 1) !== draft.fromEpoch)
    throw new EpochCutoverGateError("源纪元 key-wrap 在冻结前发生纪元变化");
  requireKeyWrapCapacityReserved(st);
  if (draft.fromEpoch >= 2 && st.rootRecordSha256)
    draft.sourceRootRecordSha256 = st.rootRecordSha256;
  draft.sourceWrapKeyVersion = st.keyVersion;
  draft.sourceWrapLogSha256 = await sha256(mustWrapBytes(st));
  await persistDraft(state, draft, args.password, skE.raw);

  // P1-1：每次发送前持久化完整字节与 offset；位置未证实被占时只原字节重发
  await sendFreezeJournaled({
    remote,
    state,
    sourceSession,
    draft,
    password: args.password,
    skERaw: skE.raw,
    ...(signal ? { signal } : {}),
  });
  const adm = await readAdmission(ctx, { full: true, signal });
  return finishFreezeDraft(
    state,
    draft,
    skE.raw,
    args.password,
    adm.state,
    adm.lines
  );
}

async function sendFreezeJournaled(opts: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  draft: EpochCutoverDraft;
  password: string;
  skERaw: Bytes;
  signal?: AbortSignal;
}): Promise<void> {
  const { remote, state, sourceSession, draft, password, skERaw, signal } =
    opts;
  if (!sourceSession.authKey)
    throw new EpochCutoverGateError("缺少源纪元 authKey，无法构造 freeze");
  if (!draft.freezeAttempts) {
    draft.freezeAttempts =
      draft.freezeOffset !== undefined &&
      draft.freezeBytesBase64 &&
      draft.freezeLineSha256
        ? [
            {
              offset: draft.freezeOffset,
              bytesBase64: draft.freezeBytesBase64,
              lineSha256: draft.freezeLineSha256,
            },
          ]
        : [];
  }
  const akey = admissionKeyFor(sourceSession.epochId);
  for (let round = 0; round < 12; round++) {
    checkAbort(signal);
    const adm = await readAdmission(
      { remote, state, session: sourceSession },
      { full: true, signal }
    );
    const s = adm.state;
    if (
      (s.status === "FROZEN" || s.status === "COMMITTING") &&
      s.activeFreeze?.rotationId === draft.rotationId
    )
      return;
    const last = draft.freezeAttempts[draft.freezeAttempts.length - 1];
    if (last && s.lastOffset < last.offset)
      throw new EpochCutoverGateError(
        "admission 日志长度回退（低于已发送 freeze 位置），fail-closed 停止"
      );
    if (s.status !== "PUBLISHING") throw new EpochFrozenError(s.status);
    if (last && s.lastOffset === last.offset) {
      // 位置仍空：只允许重发完全相同字节，绝不换位置或重算链哈希
      try {
        await remote.appendObject?.(
          akey,
          last.offset,
          from64(last.bytesBase64),
          "application/octet-stream",
          { signal }
        );
      } catch {
        checkAbort(signal);
      }
    } else {
      // 旧位置确凿被占（或无未决发送）：才可生成新位置与新链哈希，发送前先持久化
      const { bytes } = await buildAdmissionRow(
        sourceSession.authKey,
        s.lastLineSha256,
        {
          type: "freeze",
          rotationId: draft.rotationId,
          targetEpoch: draft.targetEpoch,
          targetEpochId: draft.targetEpochId,
        },
        {
          epoch: s.epoch,
          epochId: s.epochId ?? null,
          opId: crypto.randomUUID(),
          ts: Date.now(),
        }
      );
      const att = {
        offset: s.lastOffset,
        bytesBase64: base64(bytes),
        lineSha256: await sha256(bytes),
      };
      draft.freezeAttempts = [...(draft.freezeAttempts ?? []), att];
      draft.freezeSent = true;
      draft.freezeOffset = att.offset;
      draft.freezeLineSha256 = att.lineSha256;
      draft.freezeBytesBase64 = att.bytesBase64;
      await persistDraft(state, draft, password, skERaw);
      try {
        await remote.appendObject?.(
          akey,
          att.offset,
          bytes,
          "application/octet-stream",
          { signal }
        );
      } catch {
        checkAbort(signal);
      }
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new EpochCutoverUncertainError(
    "freeze 发送结果未确认，草稿已记录全部 freeze 字节供恢复或放弃核验"
  );
}
async function finishFreezeDraft(
  state: StateStore,
  draft: EpochCutoverDraft,
  skERaw: Bytes,
  password: string,
  s: AdmissionState,
  lines: readonly ParsedAdmissionLine[]
): Promise<CutoverPublicInfo> {
  if (!s.activeFreeze || s.activeFreeze.rotationId !== draft.rotationId)
    throw new EpochCutoverGateError("冻结 activeFreeze 与草稿 rotationId 不符");
  const freezeLine = lines.find(
    (l) =>
      l.row.type === "freeze" &&
      l.row.rotationId === draft.rotationId &&
      l.offset === s.activeFreeze?.offset
  );
  if (!freezeLine)
    throw new EpochCutoverGateError(
      "未能在 admission 前缀中核验本次 freeze 行"
    );
  if (draft.phase !== "committing" && draft.phase !== "activation-sent")
    draft.phase = "frozen";
  draft.freezeSent = true;
  draft.freezeOffset = s.activeFreeze.offset;
  draft.freezeLineSha256 = freezeLine
    ? freezeLine.lineSha256
    : s.activeFreeze.lineSha256;
  draft.frozenAdmissionFrontier = { ...(s.frozenFrontier ?? s.admittedSeq) };
  draft.frozenCommitHashes = Object.fromEntries(
    s.frozenCommitHashes ?? new Map<string, string>()
  );
  await persistDraft(state, draft, password, skERaw);
  const capRaw = await state.getMeta<unknown>(CAPACITY_C7_PRESERVE_META_KEY);
  if (
    isCapacityPreserveRecord(capRaw) &&
    capRaw.vaultId === draft.vaultId &&
    capRaw.sourceEpoch === draft.fromEpoch &&
    capRaw.sourceEpochId === draft.fromEpochId &&
    capRaw.targetEpoch === draft.targetEpoch &&
    capRaw.targetEpochId === draft.targetEpochId &&
    capRaw.rotationId === draft.rotationId
  ) {
    if (!(await capacityPreserveBytesValid(capRaw)))
      throw new EpochCutoverGateError(
        "容量保全记录字节哈希校验失败，拒绝冻结完成并保留现场"
      );
    await state.commit({
      metaPut: {
        [CAPACITY_C7_PRESERVE_META_KEY]: {
          ...capRaw,
          frozenAdmissionFrontier: {
            ...(draft.frozenAdmissionFrontier ?? s.admittedSeq),
          },
          frozenAdmissionLastOffset: s.lastOffset,
        } satisfies CapacityC7PreserveRecord,
      },
    });
  }
  return cutoverPublicInfo(draft);
}

type SourceBlameEntry = {
  blobSha256: string;
  origins: LineOrigin[];
};

async function computeSourceBaseAndTree(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  draft: EpochCutoverDraft;
  signal?: AbortSignal;
}): Promise<{
  files: Map<string, EpochTreeFile>;
  blameByPath: Map<string, SourceBlameEntry>;
}> {
  const { remote, draft, sourceSession, signal } = args;
  const fromEpochId = draft.fromEpochId ?? undefined;
  if (!draft.frozenAdmissionFrontier)
    throw new EpochCutoverGateError("缺少冻结前沿，拒绝构建源纯树");
  const baseFiles = new Map<string, EpochTreeFile>();
  let baseBlame = new Map<string, BlameCurRecord>();
  let baseSeen: Record<string, number> = {};

  if (draft.fromEpoch >= 2) {
    if (!draft.sourceRootRecordSha256 || !fromEpochId)
      throw new EpochCutoverGateError("源纪元缺少认证根哈希，拒绝从空树重放");
    const vr = await verifyAndDecodeEpochRoot({
      remote,
      metaKey: sourceSession.keys.metaKey,
      ...(sourceSession.authKey ? { authKey: sourceSession.authKey } : {}),
      vaultId: draft.vaultId,
      epoch: draft.fromEpoch,
      epochId: fromEpochId,
      rootRecordSha256: draft.sourceRootRecordSha256,
      signal,
    });
    for (const f of vr.snapshot.files) {
      baseFiles.set(f.path, {
        path: f.path,
        blob: f.blob,
        mtimeMs: f.mtimeMs,
        lastCommit: { ...f.lastCommit },
        contentCommit: f.contentCommit
          ? { ...f.contentCommit }
          : { ...f.lastCommit, path: f.path },
      });
    }
    baseBlame = initEpochBlameMap(vr.snapshot.files, vr.snapshot.blame);
    baseSeen = { ...vr.snapshot.seen };
  } else {
    const adm = await readAdmission(
      { remote, state: args.state, session: sourceSession },
      { signal }
    );
    const base = await epochOneBase(
      remote,
      sourceSession,
      adm.state.floorSeq,
      draft.frozenAdmissionFrontier,
      signal
    );
    if (base) {
      for (const f of base.files) {
        baseFiles.set(f.path, {
          path: f.path,
          blob: f.blob,
          mtimeMs: f.mtimeMs,
          lastCommit: { ...f.lastCommit },
          contentCommit: f.contentCommit
            ? { ...f.contentCommit }
            : { ...f.lastCommit, path: f.path },
        });
      }
      baseBlame = initEpochBlameMap(base.files, base.blame);
      baseSeen = { ...base.seen };
    }
  }

  const commits = [];
  for (const [d, toSeq] of Object.entries(draft.frozenAdmissionFrontier)) {
    const fromSeq = (baseSeen[d] ?? 0) + 1;
    for (let seq = fromSeq; seq <= toSeq; seq++) {
      checkAbort(signal);
      const ck = commitKeyFor(d, seq, fromEpochId);
      const obj = await remote.get(ck, { signal });
      if (!obj) throw new Error(`冻结前沿内的 commit 缺失: ${ck}`);
      const raw = new Uint8Array(obj.body) as Bytes;
      const expectedHash = draft.frozenCommitHashes?.[admitHashKey(d, seq)];
      if (!expectedHash || (await sha256(raw)) !== expectedHash)
        throw new Error(
          `冻结前沿 commit 密文哈希缺失或与 admission 不符: ${ck}`
        );
      const cm = await readCommit(sourceSession, raw, d, seq);
      for (const [sd, sn] of Object.entries(cm.seen))
        if (sn > (draft.frozenAdmissionFrontier?.[sd] ?? 0))
          throw new EpochCutoverGateError(
            `冻结 commit 因果 seen 超出 frozenAdmissionFrontier（${sd}: ${sn}），拒绝构建根`
          );
      commits.push(cm);
    }
  }
  const { files, blameMap } = foldTreeFromCommits({
    commits,
    baseFiles,
    baseSeen,
    baseBlame,
    fromEpochId,
  });
  const blameByPath = new Map<string, SourceBlameEntry>();
  for (const [p, entry] of blameMap) {
    const decoded = decodeFileBlame(entry.blame);
    if (decoded) {
      blameByPath.set(p, {
        blobSha256: entry.blobSha256,
        origins: decoded,
      });
    }
  }
  return { files, blameByPath };
}

async function verifyCutoverFullRestore(args: {
  remote: RemoteStore;
  draft: EpochCutoverDraft;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  authKey: CryptoKey;
  signal?: AbortSignal;
}) {
  const { draft } = args;
  if (!draft.rootRecordSha256) throw new Error("草稿缺少 rootRecordSha256");
  const vr = await verifyAndDecodeEpochRoot({
    remote: args.remote,
    metaKey: args.keys.metaKey,
    authKey: args.authKey,
    vaultId: draft.vaultId,
    epoch: draft.targetEpoch,
    epochId: draft.targetEpochId,
    rootRecordSha256: draft.rootRecordSha256,
    signal: args.signal,
  });
  await verifyFullRemoteTree({
    remote: args.remote,
    keys: args.keys,
    vaultId: draft.vaultId,
    epochId: draft.targetEpochId,
    files: vr.snapshot.files,
    expectedFilesManifestSha256: vr.root.filesManifestSha256,
    signal: args.signal,
  });
  return vr;
}

export async function buildEpochCutoverRoot(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  password: string;
  secretKeyEncoded: string;
  signal?: AbortSignal;
}): Promise<{
  draft: CutoverPublicInfo;
  finalCard: EpochRecoveryCard;
  finalCardJson: string;
  rootFingerprint: string;
}> {
  const { state, sourceSession, signal } = args;
  const remote = strictWriteRemote(args.remote);
  const { draft, skE } = await mustLoadDraft({
    state,
    password: args.password,
    secretKeyEncoded: args.secretKeyEncoded,
  });
  if (
    draft.phase !== "frozen" &&
    draft.phase !== "root-built" &&
    draft.phase !== "final-card-ready" &&
    draft.phase !== "committing"
  )
    throw new EpochCutoverGateError("切钥草稿尚未冻结，不能构建新纪元根");
  const adm = await readAdmission(
    { remote, state, session: sourceSession },
    { full: true, signal }
  );
  if (
    adm.state.activeFreeze?.rotationId !== draft.rotationId ||
    (adm.state.status !== "FROZEN" && adm.state.status !== "COMMITTING")
  )
    throw new EpochCutoverGateError(
      "源 admission 已不处于本次撤销冻结状态，拒绝构建激活候选"
    );
  {
    const fLine = adm.lines.find(
      (l) =>
        l.row.type === "freeze" &&
        l.row.rotationId === draft.rotationId &&
        l.offset === draft.freezeOffset
    );
    if (
      !fLine ||
      (draft.freezeLineSha256 && fLine.lineSha256 !== draft.freezeLineSha256)
    )
      throw new EpochCutoverGateError(
        "草稿 freezeOffset 与 admission freeze 行哈希不符"
      );
    const ff = adm.state.frozenFrontier ?? {};
    const df = draft.frozenAdmissionFrontier ?? {};
    const keys = new Set([...Object.keys(ff), ...Object.keys(df)]);
    for (const k of keys)
      if ((ff[k] ?? 0) !== (df[k] ?? 0))
        throw new EpochCutoverGateError(
          "草稿 frozenAdmissionFrontier 与 admission 冻结前沿不一致"
        );
  }

  const {
    keys: keysE,
    authKey: authKeyE,
    masterCopy,
  } = await unlockDraftKeys(draft, args.password, skE.raw);
  try {
    const st = await readEffectiveV2(remote, signal);
    if (!st) throw new Error("缺少 v2 密钥状态");
    if (!draft.rootJsonBytesBase64) {
      const { files: sourceTree, blameByPath: sourceBlameByPath } =
        await computeSourceBaseAndTree({
          remote,
          state,
          sourceSession,
          draft,
          signal,
        });
      const rootCreatedAtMs = draft.rootCreatedAtMs ?? Date.now();
      draft.rootCreatedAtMs = rootCreatedAtMs;
      const fromEpochLabel =
        draft.fromEpoch === 1 ? "1" : (draft.fromEpochId ?? "1");
      const crossEpochBlameEntries: Array<{
        path: string;
        origins: LineOrigin[];
      }> = [];
      const paths = [...sourceTree.keys()].sort(compareCodePoint);
      for (const p of paths)
        if (!draft.fileSeeds[p]) draft.fileSeeds[p] = base64(random(16));
      await persistDraft(state, draft, args.password, skE.raw);

      const rebuilt: EpochTreeFile[] = [];
      for (const p of paths) {
        checkAbort(signal);
        const row = sourceTree.get(p);
        if (!row) continue;
        const plain = await unpackFile(
          sourceSession.keys,
          draft.vaultId,
          row.blob,
          (hash, chunk) =>
            required(
              remote,
              blobKey(hash, draft.fromEpochId ?? undefined),
              signal,
              undefined,
              chunk
            ),
          4,
          draft.fromEpochId ?? undefined
        );
        // 1. Convert verified exact old-epoch blame to self-contained flag=3 entries (never use estimated blame).
        if (isBlameTextPath(p)) {
          try {
            const plainText = decode(plain);
            const expectedLines = splitLines(plainText).length;
            let rawOrigins: LineOrigin[] | undefined;
            const fromTree = sourceBlameByPath.get(p);
            if (
              fromTree &&
              fromTree.blobSha256 === row.blob.plainSha256 &&
              fromTree.origins.length === expectedLines
            ) {
              rawOrigins = fromTree.origins;
            } else {
              const cur = await state.getBlameCur(p);
              if (cur && cur.blobSha256 === row.blob.plainSha256) {
                const decoded = decodeFileBlame(cur.blame);
                if (decoded && decoded.length === expectedLines) {
                  rawOrigins = decoded;
                }
              }
            }
            if (rawOrigins && rawOrigins.length === expectedLines) {
              crossEpochBlameEntries.push({
                path: p,
                origins: rawOrigins.map((o) =>
                  toCrossEpochOrigin(o, fromEpochLabel)
                ),
              });
            }
          } catch {}
        }
        const newRef = await packFile(
          keysE,
          draft.vaultId,
          plain,
          {
            fileSeedBase64: draft.fileSeeds[p],
            plainSha256: row.blob.plainSha256,
          },
          async (obj) => {
            await putImmutableVerified(
              remote,
              blobKeyFor(obj.blobId, draft.targetEpochId),
              obj.bytes,
              "application/octet-stream",
              signal
            );
          },
          4,
          draft.targetEpochId
        );
        rebuilt.push({
          path: p,
          blob: newRef,
          mtimeMs: row.mtimeMs,
          lastCommit: {
            deviceId: draft.newDeviceId,
            seq: 1,
            createdAtMs: rootCreatedAtMs,
          },
        });
      }

      if (
        !draft.initialCommitBytesBase64 ||
        !draft.initialCommitKey ||
        !draft.initialCommitSha256
      ) {
        const ic = await buildAndEncodeInitialCommit({
          metaKey: keysE.metaKey,
          vaultId: draft.vaultId,
          epochId: draft.targetEpochId,
          deviceId: draft.newDeviceId,
          createdAtMs: rootCreatedAtMs,
        });
        draft.initialCommitKey = ic.key;
        draft.initialCommitSha256 = ic.sha256;
        draft.initialCommitBytesBase64 = base64(ic.bytes);
      }
      await persistDraft(state, draft, args.password, skE.raw);
      await putImmutableVerified(
        remote,
        draft.initialCommitKey,
        from64(draft.initialCommitBytesBase64),
        "application/octet-stream",
        signal
      );

      if (!draft.headLogOpId) {
        draft.headLogOpId = crypto.randomUUID();
        await persistDraft(state, draft, args.password, skE.raw);
      }
      const headRefs = await listHeadRefs(
        { remote, state, epochId: draft.targetEpochId },
        { signal }
      );
      if (
        !headRefs.some((r) => r.deviceId === draft.newDeviceId && !r.legacy)
      ) {
        await appendHeadLog(
          { remote, state, epochId: draft.targetEpochId },
          draft.newDeviceId,
          {
            kind: "publish",
            opId: draft.headLogOpId,
            head: parse(DeviceHead, {
              formatVersion: 1,
              deviceId: draft.newDeviceId,
              latestSeq: 1,
              minRetainedSeq: 1,
              updatedAtMs: rootCreatedAtMs,
            }),
          },
          { allowCreate: true, signal }
        );
      }

      if (
        !draft.snapshotCiphertextBase64 ||
        !draft.snapshotKey ||
        !draft.snapshotSha256
      ) {
        const snapFiles = rebuilt
          .map((r) => ({
            path: r.path,
            blob: r.blob,
            mtimeMs: r.mtimeMs,
            lastCommit: r.lastCommit,
          }))
          .sort((a, b) => compareCodePoint(a.path, b.path));
        const manifestSha = await computeFilesManifestSha256(snapFiles);
        const snapBlame = buildCommitBlame(crossEpochBlameEntries);
        const snapshotObj = parse(SnapshotSchema, {
          formatVersion: 1 as const,
          vaultId: draft.vaultId,
          deviceId: draft.newDeviceId,
          createdAtMs: rootCreatedAtMs,
          seen: { [draft.newDeviceId]: 1 },
          files: snapFiles,
          guard: "strict-v1" as const,
          epochId: draft.targetEpochId,
          ...(snapBlame ? { blame: snapBlame } : {}),
        });
        const snapBytes = await encodeMetadata(
          keysE.metaKey,
          draft.vaultId,
          5,
          snapshotObj,
          draft.targetEpochId
        );
        const snapshotSha256 = await sha256(snapBytes);
        draft.snapshotSha256 = snapshotSha256;
        draft.snapshotCiphertextBase64 = base64(snapBytes);
        draft.snapshotKey = snapshotObjectKey({
          ...snapshotObj,
          contentHash: snapshotSha256,
        });
        draft.filesManifestSha256 = manifestSha;
        draft.fileCount = snapFiles.length;
        if (draft.phase !== "committing") draft.phase = "root-built";
      }
      await persistDraft(state, draft, args.password, skE.raw);
      await putImmutableVerified(
        remote,
        draft.snapshotKey,
        from64(draft.snapshotCiphertextBase64),
        "application/octet-stream",
        signal
      );

      const baseRoot = {
        formatVersion: 2 as const,
        vaultId: draft.vaultId,
        epoch: draft.targetEpoch,
        epochId: draft.targetEpochId,
        rotationId: draft.rotationId,
        genesisSha256: st.genesisSha256,
        fromEpoch: draft.fromEpoch,
        fromEpochId: draft.fromEpochId,
        sourceWrapKeyVersion: draft.sourceWrapKeyVersion as number,
        sourceWrapLogSha256: draft.sourceWrapLogSha256 as string,
        frozenFrontier: draft.frozenAdmissionFrontier as Record<string, number>,
        sourceFreeze: await freezeProof(adm.state),
        snapshotKey: draft.snapshotKey,
        snapshotSha256: draft.snapshotSha256,
        initialCommitKey: draft.initialCommitKey,
        initialCommitSha256: draft.initialCommitSha256,
        filesManifestSha256: draft.filesManifestSha256 as string,
        fileCount: draft.fileCount as number,
        createdAtMs: rootCreatedAtMs,
        createdByDeviceId: draft.createdByDeviceId,
      };
      const authTag = await computeRootAuthTag(authKeyE, baseRoot);
      const rootBytes = serializeRootRecord({ ...baseRoot, authTag });
      draft.rootRecordKey = rootRecordKeyFor(draft.targetEpochId);
      draft.rootRecordSha256 = await sha256(rootBytes);
      draft.rootJsonBytesBase64 = base64(rootBytes);
      await persistDraft(state, draft, args.password, skE.raw);
    }
    await putImmutableVerified(
      remote,
      draft.initialCommitKey as string,
      from64(draft.initialCommitBytesBase64 as string),
      "application/octet-stream",
      signal
    );
    await putImmutableVerified(
      remote,
      draft.snapshotKey as string,
      from64(draft.snapshotCiphertextBase64 as string),
      "application/octet-stream",
      signal
    );
    await putImmutableVerified(
      remote,
      draft.rootRecordKey as string,
      from64(draft.rootJsonBytesBase64 as string),
      "application/json",
      signal
    );

    const targetSession = epochTargetSession(draft, keysE, authKeyE);
    const tAdm = await bootstrapNamespaceAdmission(
      { remote, state, session: targetSession },
      {
        rootRecordSha256: draft.rootRecordSha256 as string,
        initialDeviceId: draft.newDeviceId,
        initialCommitKey: draft.initialCommitKey as string,
        initialCommitSha256: draft.initialCommitSha256 as string,
        signal,
      }
    );
    if (
      tAdm.status !== "PUBLISHING" ||
      (tAdm.admittedSeq[draft.newDeviceId] ?? 0) !== 1
    )
      throw new Error("目标命名空间 admission root-genesis 初始前沿未就绪");

    const verified = await verifyCutoverFullRestore({
      remote,
      draft,
      keys: keysE,
      authKey: authKeyE,
      signal,
    });
    await assertFreezeProof(verified.root, adm.state);

    if (!draft.finalCard) {
      draft.finalCard = {
        v: 1,
        vaultId: draft.vaultId,
        epoch: draft.targetEpoch,
        epochId: draft.targetEpochId,
        genesisSha256: st.genesisSha256,
        rootRecordKey: draft.rootRecordKey as string,
        rootRecordSha256: draft.rootRecordSha256 as string,
        secretKeyEncoded: draft.secretKeyEncoded,
      };
    }
    const phNow: string = draft.phase;
    if (phNow !== "committing" && phNow !== "activation-sent")
      draft.phase = "final-card-ready";
    await persistDraft(state, draft, args.password, skE.raw);
    const card = parse(EpochRecoveryCardSchema, draft.finalCard);
    return {
      draft: cutoverPublicInfo(draft),
      finalCard: card,
      finalCardJson: JSON.stringify(card),
      rootFingerprint: card.rootRecordSha256.slice(0, 16),
    };
  } finally {
    masterCopy.fill(0);
  }
}

export async function confirmEpochCutoverFinalCard(args: {
  state: StateStore;
  password: string;
  secretKeyEncoded: string;
  confirmedByUser: boolean;
}): Promise<CutoverPublicInfo> {
  if (!args.confirmedByUser)
    throw new EpochCutoverGateError("必须显式勾选确认已保存最终恢复卡与新密码");
  const { draft, skE } = await mustLoadDraft(args);
  if (!draft.finalCard || draft.phase !== "final-card-ready")
    throw new EpochCutoverGateError("最终恢复卡尚未生成，不能标记已确认备份");
  draft.finalCardConfirmed = true;
  await persistDraft(args.state, draft, args.password, skE.raw);
  return cutoverPublicInfo(draft);
}

export async function enterEpochCutoverCommitting(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  password: string;
  secretKeyEncoded: string;
  confirmFinalCardBackedUp: boolean;
  forceRevision?: boolean;
  signal?: AbortSignal;
}): Promise<{
  revision: number;
  candidateKey: string;
  candidateLineSha256: string;
  alreadyActive: boolean;
}> {
  const { state, sourceSession, signal } = args;
  const remote = strictWriteRemote(args.remote);
  const { draft, skE } = await mustLoadDraft({
    state,
    password: args.password,
    secretKeyEncoded: args.secretKeyEncoded,
  });
  if (
    !draft.finalCardConfirmed ||
    !args.confirmFinalCardBackedUp ||
    !draft.finalCard
  )
    throw new EpochCutoverGateError(
      "必须先生成最终恢复卡并由用户确认已备份，才允许进入 COMMITTING"
    );
  if (!sourceSession.authKey)
    throw new EpochCutoverGateError("构造候选需要源纪元会话的 authKey");
  const ctx = { remote, state, session: sourceSession };

  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("缺少 v2 密钥状态");
  if (
    (st.epoch ?? 1) === draft.targetEpoch &&
    st.epochId === draft.targetEpochId
  ) {
    return {
      revision: draft.committingRevision ?? 1,
      candidateKey: draft.candidateKey ?? "",
      candidateLineSha256: draft.candidateLineSha256 ?? "",
      alreadyActive: true,
    };
  }
  if ((st.epoch ?? 1) !== draft.fromEpoch)
    throw new EpochCutoverGateError(
      "key-wrap 已切换到其他纪元，拒绝继续本次撤销"
    );

  const adm = await readAdmission(ctx, { full: true, signal });
  if (
    adm.state.activeFreeze?.rotationId !== draft.rotationId ||
    (adm.state.status !== "FROZEN" && adm.state.status !== "COMMITTING")
  )
    throw new EpochCutoverGateError(
      "admission 未处于本次撤销的 FROZEN/COMMITTING 状态"
    );

  const { keys: keysE, authKey: authKeyE } = await unlockDraftKeys(
    draft,
    args.password,
    skE.raw
  );
  const verified = await verifyCutoverFullRestore({
    remote,
    draft,
    keys: keysE,
    authKey: authKeyE,
    signal,
  });
  await assertFreezeProof(verified.root, adm.state);

  const s = adm.state;
  const rawWrapNow = mustWrapBytes(st);
  const canResendSame =
    !args.forceRevision &&
    s.status === "COMMITTING" &&
    s.lastIntent?.candidateLineSha256 === draft.candidateLineSha256 &&
    !!draft.candidateActivationLine &&
    !!draft.candidateLineBytesBase64 &&
    !!draft.candidateKey &&
    draft.keyWrapExpectedPosition !== undefined &&
    st.position === draft.keyWrapExpectedPosition &&
    rawWrapNow.byteLength === draft.keyWrapExpectedPosition;
  const canReuse =
    canResendSame ||
    (!args.forceRevision &&
      !!draft.candidateActivationLine &&
      !!draft.candidateLineSha256 &&
      !!draft.candidateKey &&
      draft.committingRevision !== undefined &&
      draft.keyWrapExpectedPosition === st.position &&
      draft.cryptoWrapKeyVersion === st.keyVersion + 1 &&
      (s.status === "FROZEN"
        ? draft.committingRevision === 1
        : s.lastRevision === draft.committingRevision &&
          s.lastIntent?.candidateLineSha256 === draft.candidateLineSha256));
  if (!canReuse && s.status === "COMMITTING") {
    const prev = s.lastIntent;
    if (!prev)
      throw new EpochCutoverUncertainError(
        "COMMITTING 缺少有效 intent，拒绝重包"
      );
    const occ = findLineStartAt(rawWrapNow, prev.expectedKeyWrapPosition);
    if (!occ || rawWrapNow.byteLength <= prev.expectedKeyWrapPosition)
      throw new EpochCutoverUncertainError(
        "上一条 intent 的 key-wrap 位置仍空，禁止重包 revision+1，只允许原字节重发"
      );
  }

  let revision: number;
  let candidateLineText: string;
  let candidateBytes: Bytes;
  let candidateLineSha256: string;
  let candidateKey: string;

  if (canReuse) {
    revision = canResendSame
      ? (s.lastIntent?.revision ?? draft.committingRevision ?? 1)
      : (draft.committingRevision as number);
    candidateLineText = draft.candidateActivationLine as string;
    candidateBytes = from64(draft.candidateLineBytesBase64 as string);
    candidateLineSha256 = draft.candidateLineSha256 as string;
    candidateKey = draft.candidateKey as string;
  } else {
    revision = s.status === "COMMITTING" ? s.lastRevision + 1 : 1;
    if (draft.cryptoWrapKeyVersion !== st.keyVersion + 1) {
      const { masterCopy: m2 } = await unlockDraftKeys(
        draft,
        args.password,
        skE.raw
      );
      try {
        draft.crypto = await buildKeyWrapV2({
          password: args.password,
          secretKeyRaw: skE.raw,
          master: m2,
          vaultId: draft.vaultId,
          keyVersion: st.keyVersion + 1,
        });
        draft.cryptoWrapKeyVersion = st.keyVersion + 1;
      } finally {
        m2.fill(0);
      }
    }
    const opKey = String(revision);
    const opId = draft.candidateOpIds?.[opKey] ?? crypto.randomUUID();
    const candidateRow = await buildEpochRotateEntryV2({
      st,
      newCrypto: draft.crypto,
      newRecoveryWrap: draft.recoveryWrap,
      newAuthKey: authKeyE,
      oldAuthKey: sourceSession.authKey,
      epoch: draft.targetEpoch,
      epochId: draft.targetEpochId,
      rootRecordKey: draft.rootRecordKey as string,
      rootRecordSha256: draft.rootRecordSha256 as string,
      updatedByDeviceId: draft.newDeviceId,
      opId,
    });
    candidateBytes = serializeKeyWrapLine(candidateRow);
    candidateLineText = decode(candidateBytes).slice(0, -1);
    candidateLineSha256 = await sha256(candidateBytes);
    candidateKey = activationCandidateKeyFor(
      draft.targetEpochId,
      draft.rotationId,
      revision,
      candidateLineSha256
    );
    draft.candidateOpIds = { ...(draft.candidateOpIds ?? {}), [opKey]: opId };
    draft.candidateLines = {
      ...(draft.candidateLines ?? {}),
      [opKey]: candidateLineText,
    };
  }

  assertWrapLogAppendCapacity(
    st.position,
    st.entries.length + 10,
    candidateBytes.byteLength
  );
  const sourcePrefix = mustWrapBytes(st);
  const prefixSha = await sha256(sourcePrefix);
  const expectedKeyWrapPosition = sourcePrefix.byteLength;

  draft.candidateActivationLine = candidateLineText;
  draft.candidateLineBytesBase64 = base64(candidateBytes);
  draft.candidateLineSha256 = candidateLineSha256;
  draft.candidateKey = candidateKey;
  draft.committingRevision = revision;
  draft.keyWrapExpectedPosition = expectedKeyWrapPosition;
  draft.sourceKeyWrapByteLength = expectedKeyWrapPosition;
  draft.sourceKeyWrapLogSha256 = prefixSha;
  draft.phase = "committing";
  await persistDraft(state, draft, args.password, skE.raw);

  await putImmutableVerified(
    remote,
    candidateKey,
    candidateBytes,
    "application/x-ndjson",
    signal
  );

  const candidate: CommitIntentCandidate = {
    targetEpoch: draft.targetEpoch,
    targetEpochId: draft.targetEpochId,
    rootRecordSha256: draft.rootRecordSha256 as string,
    rootRecordKey: draft.rootRecordKey as string,
    candidateKey,
    candidateLineSha256,
    expectedKeyWrapPosition,
    sourceKeyWrapByteLength: expectedKeyWrapPosition,
    sourceKeyWrapLogSha256: prefixSha,
  };
  await commitIntentAdmission(ctx, {
    rotationId: draft.rotationId,
    candidate,
    candidateLineBytesLength: candidateBytes.byteLength,
    sourceWrapRows: st.entries.length,
    signal,
  });

  const after = await readAdmission(ctx, { full: true, signal });
  if (
    after.state.status !== "COMMITTING" ||
    after.state.lastIntent?.candidateLineSha256 !== candidateLineSha256 ||
    after.state.lastIntent.expectedKeyWrapPosition !==
      expectedKeyWrapPosition ||
    after.state.lastIntent.revision !== revision
  )
    throw new EpochCutoverUncertainError(
      "commit-intent 回读未确认本 revision 为最新有效 intent"
    );
  return { revision, candidateKey, candidateLineSha256, alreadyActive: false };
}

export async function sendEpochCutoverActivation(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  password: string;
  secretKeyEncoded: string;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<{
  activated: boolean;
  session: VaultSession;
  effective: V2Effective;
  revision: number;
}> {
  const { state, sourceSession, signal } = args;
  const remote = strictWriteRemote(args.remote);
  const { draft, skE } = await mustLoadDraft({
    state,
    password: args.password,
    secretKeyEncoded: args.secretKeyEncoded,
  });
  if (
    !draft.finalCardConfirmed ||
    !draft.finalCard ||
    draft.keyWrapExpectedPosition === undefined ||
    !draft.candidateLineBytesBase64
  )
    throw new EpochCutoverGateError("草稿尚未完成 COMMITTING 候选准备");
  if (
    draft.phase !== "committing" &&
    draft.phase !== "activation-sent" &&
    draft.phase !== "activated"
  )
    throw new EpochCutoverGateError("草稿阶段不允许发送激活");
  if (!sourceSession.authKey)
    throw new EpochCutoverGateError("缺少源纪元 authKey");

  const candidateBytes = from64(draft.candidateLineBytesBase64);
  if ((await sha256(candidateBytes)) !== draft.candidateLineSha256)
    throw new EpochCutoverGateError(
      "本地候选行字节哈希与草稿/commit-intent 不一致"
    );

  const ctx = { remote, state, session: sourceSession };
  const adm = await readAdmission(ctx, { full: true, signal });
  if (
    adm.state.status !== "COMMITTING" ||
    adm.state.lastIntent?.candidateLineSha256 !== draft.candidateLineSha256
  ) {
    const rawNow = mustWrapBytes(
      (await readEffectiveV2(remote, signal)) as V2Effective
    );
    if (!exactLineAt(rawNow, draft.keyWrapExpectedPosition, candidateBytes))
      throw new EpochCutoverGateError(
        "本地候选不是 admission 当前最新 commit-intent，请重新进入 COMMITTING 同步最新 revision"
      );
  }

  const { keys: keysE, authKey: authKeyE } = await unlockDraftKeys(
    draft,
    args.password,
    skE.raw
  );
  const verified = await verifyCutoverFullRestore({
    remote,
    draft,
    keys: keysE,
    authKey: authKeyE,
    signal,
  });
  await assertFreezeProof(verified.root, adm.state);

  if (!draft.activationSent || draft.phase !== "activation-sent") {
    draft.activationSent = true;
    draft.phase = "activation-sent";
    await persistDraft(state, draft, args.password, skE.raw);
  }

  const pos = draft.keyWrapExpectedPosition;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    checkAbort(signal);
    const curSt = await readEffectiveV2(remote, signal);
    if (!curSt) throw new Error("缺少 v2 密钥状态");
    const raw0 = mustWrapBytes(curSt);
    if (raw0.byteLength < pos)
      throw new EpochCutoverUncertainError(
        "key-wrap 日志长度回退，拒绝继续发送"
      );
    if (exactLineAt(raw0, pos, candidateBytes))
      return await finishFormalEpochSession({
        remote,
        state,
        st: curSt,
        password: args.password,
        skERaw: skE.raw,
        card: draft.finalCard,
        ...(sourceSession.authKey
          ? {
              oldAuthKey: sourceSession.authKey,
              oldAuthKeyEpoch: draft.fromEpoch,
            }
          : {}),
        onDone: async () => {
          draft.phase = "activated";
          await persistDraft(state, draft, args.password, skE.raw);
        },
        revision: draft.committingRevision ?? 1,
        signal,
      });
    const occ = findLineStartAt(raw0, pos);
    if (raw0.byteLength > pos && occ) {
      if ((await sha256(occ)) === draft.candidateLineSha256) continue;
      throw new EpochCutoverPositionPreemptedError();
    }
    // 位置仍空：只重发持久化的原字节候选，绝不重包 revision+1
    try {
      if (attempt === 0) {
        const candidateRow = parse(
          KeyWrapV2Entry,
          JSON.parse(draft.candidateActivationLine as string)
        );
        await commitV2KeyWrapEntry({
          remote,
          state,
          st: curSt,
          entry: candidateRow,
          currentAuthKey: sourceSession.authKey,
          readBackAuthKey: authKeyE,
          readBackEpoch: draft.targetEpoch,
          rawBodyOverride: candidateBytes,
          assertWriteStillAllowed: async () => {
            const c = await readAdmission(ctx, { full: true, signal });
            await assertFreezeProof(verified.root, c.state);
            if (
              c.state.status !== "COMMITTING" ||
              c.state.lastIntent?.candidateLineSha256 !==
                draft.candidateLineSha256
            )
              throw new EpochCutoverGateError(
                "发送前 admission 有效 intent 已变化，停止发送"
              );
          },
          ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
          ...(args.expectedTargetKey
            ? { expectedTargetKey: args.expectedTargetKey }
            : {}),
          ...(signal ? { signal } : {}),
        });
      } else {
        const cNow = await readAdmission(ctx, { full: true, signal });
        await assertFreezeProof(verified.root, cNow.state);
        if (
          cNow.state.status !== "COMMITTING" ||
          cNow.state.lastIntent?.candidateLineSha256 !==
            draft.candidateLineSha256
        )
          throw new EpochCutoverGateError(
            "admission 最新 intent 已变化，停止原字节重发"
          );
        await remote.appendObject?.(
          keyWrapV2LogPath,
          pos,
          candidateBytes,
          "application/x-ndjson",
          { signal }
        );
      }
    } catch (err) {
      lastErr = err;
      checkAbort(signal);
      if (
        err instanceof EpochCutoverGateError ||
        err instanceof EpochFrozenError
      )
        throw err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new EpochCutoverUncertainError(
    `激活原字节有限重试后仍未确认落盘（保留草稿可继续恢复）${lastErr ? `: ${String(lastErr)}` : ""}`
  );
}

async function finishFormalEpochSession(args: {
  remote: RemoteStore;
  state: StateStore;
  st: V2Effective;
  password: string;
  skERaw: Bytes;
  card: EpochRecoveryCard;
  oldAuthKey?: CryptoKey;
  oldAuthKeyEpoch?: number;
  onDone?: () => Promise<void>;
  revision: number;
  resumed?: boolean;
  rebuilt?: boolean;
  signal?: AbortSignal;
}): Promise<{
  activated: boolean;
  session: VaultSession;
  effective: V2Effective;
  revision: number;
  resumed?: boolean;
  rebuilt?: boolean;
}> {
  const out = await authenticateEpoch({
    remote: args.remote,
    state: args.state,
    st: args.st,
    usage: "unlock",
    password: args.password,
    secretKeyRaw: args.skERaw,
    card: args.card,
    ...(args.oldAuthKey ? { oldAuthKey: args.oldAuthKey } : {}),
    ...(args.oldAuthKeyEpoch !== undefined
      ? { oldAuthKeyEpoch: args.oldAuthKeyEpoch }
      : {}),
    ...(args.signal ? { signal: args.signal } : {}),
  });
  if (
    (out.session.epoch ?? 1) !== args.card.epoch ||
    out.session.epochId !== args.card.epochId
  )
    throw new Error("正式 authenticateEpoch 返回的 session 纪元与恢复卡不符");
  if (args.onDone) await args.onDone();
  return {
    activated: true,
    session: out.session,
    effective: out.effective,
    revision: args.revision,
    ...(args.resumed !== undefined ? { resumed: args.resumed } : {}),
    ...(args.rebuilt !== undefined ? { rebuilt: args.rebuilt } : {}),
  };
}

export async function abandonEpochCutover(args: {
  remote: RemoteStore;
  state: StateStore;
  sourceSession: VaultSession;
  password: string;
  secretKeyEncoded: string;
  reason?: string;
  signal?: AbortSignal;
}): Promise<{ abandoned: boolean }> {
  const { state, sourceSession, signal } = args;
  const remote = strictWriteRemote(args.remote);
  const { draft } = await mustLoadDraft({
    state,
    password: args.password,
    secretKeyEncoded: args.secretKeyEncoded,
  });
  if (draft.phase === "activated" || draft.activationSent)
    throw new EpochFrozenError("COMMITTING", "已发送激活，禁止放弃");
  const ctx = { remote, state, session: sourceSession };
  const attempts =
    draft.freezeAttempts ??
    (draft.freezeOffset !== undefined &&
    draft.freezeBytesBase64 &&
    draft.freezeLineSha256
      ? [
          {
            offset: draft.freezeOffset,
            bytesBase64: draft.freezeBytesBase64,
            lineSha256: draft.freezeLineSha256,
          },
        ]
      : []);
  const akey = admissionKeyFor(sourceSession.epochId);
  let settled = false;
  for (let round = 0; round < 12; round++) {
    checkAbort(signal);
    const adm = await readAdmission(ctx, { full: true, signal });
    const s = adm.state;
    if (s.status === "COMMITTING")
      throw new EpochFrozenError(
        "COMMITTING",
        "撤销已进入 COMMITTING，禁止 open 放弃"
      );
    for (const a of attempts)
      if (s.lastOffset < a.offset)
        throw new EpochFrozenError(
          "FROZEN",
          "admission 日志长度回退，拒绝放弃删盒"
        );
    const pendingAtPos = attempts.filter((a) => s.lastOffset === a.offset);
    if (pendingAtPos.length > 0) {
      // 仍有发送位置为空（远端迟到请求可能未决）：先原字节补发确认位置被占，绝不盲目删盒
      if (!sourceSession.authKey) throw new Error("缺少源纪元 authKey");
      for (const pa of pendingAtPos) {
        try {
          await remote.appendObject?.(
            akey,
            pa.offset,
            from64(pa.bytesBase64),
            "application/octet-stream",
            { signal }
          );
        } catch {
          checkAbort(signal);
        }
      }
      await new Promise((r) => setTimeout(r, 60));
      continue;
    }
    if (s.status === "FROZEN") {
      if (s.activeFreeze?.rotationId !== draft.rotationId)
        throw new EpochFrozenError(
          "FROZEN",
          "admission 已被其他撤销冻结，拒绝代为 open 或删除草稿盒"
        );
      const r = await openAdmission(ctx, {
        rotationId: draft.rotationId,
        ...(args.reason ? { reason: args.reason } : {}),
        signal,
      });
      if (r.state.status !== "PUBLISHING" || r.state.lastOffset <= s.lastOffset)
        throw new EpochFrozenError(
          r.state.status === "PUBLISHING" ? "FROZEN" : r.state.status,
          "open 未能生效，撤销可能已进入 COMMITTING"
        );
      continue;
    }
    if (s.status === "PUBLISHING" && !s.activeFreeze) {
      settled = true;
      break;
    }
  }
  if (!settled)
    throw new EpochFrozenError(
      "FROZEN",
      "本 rotation 全部未决 freeze 发送记录未确认收敛到 PUBLISHING，保留草稿盒"
    );
  await deleteEpochBox({
    state,
    boxMetaKey: CUTOVER_BOX_META_KEY,
    indexMetaKey: CUTOVER_INDEX_META_KEY,
    extraMetaDelete: ["epochCutoverGuard", CAPACITY_C7_PRESERVE_META_KEY],
  });
  return { abandoned: true };
}
function containsExactLine(raw: Bytes, needle: Bytes): boolean {
  if (needle.byteLength === 0 || raw.byteLength < needle.byteLength)
    return false;
  for (let start = 0; start <= raw.byteLength - needle.byteLength; start++) {
    if (start !== 0 && raw[start - 1] !== 0x0a) continue;
    if (exactLineAt(raw, start, needle)) return true;
  }
  return false;
}

export async function recoverCommittingEpoch(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  cardJson: string;
  oldSession?: VaultSession;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<{
  activated: boolean;
  session: VaultSession;
  effective: V2Effective;
  revision: number;
  resumed?: boolean;
  rebuilt?: boolean;
}> {
  const { state, signal } = args;
  const remote = strictWriteRemote(args.remote);
  let card: EpochRecoveryCard;
  try {
    card = parse(EpochRecoveryCardSchema, JSON.parse(args.cardJson));
  } catch {
    throw new EpochCutoverGateError("恢复卡 JSON 格式无效");
  }
  if (card.rootRecordKey !== rootRecordKeyFor(card.epochId) || card.epoch < 2)
    throw new EpochCutoverGateError(
      "恢复卡 rootRecordKey 与 epochId 命名空间不符"
    );
  const skE = await parseSecretKey(card.secretKeyEncoded);

  const stStruct = await readEffectiveV2(remote, signal);
  if (!stStruct) throw new Error("缺少 v2 密钥状态");
  const sourceEpoch = card.epoch - 1;
  let sourceEpochId: string | undefined;
  if (sourceEpoch >= 2) {
    const srcRot = stStruct.entries.find(
      (e) => e.kind === "epoch-rotate" && e.epoch === sourceEpoch
    );
    sourceEpochId = srcRot?.epochId;
    if (!sourceEpochId)
      throw new EpochCutoverGateError("无法从 key-wrap 定位源纪元 epochId");
  }
  const oldSessionValid =
    args.oldSession?.authKey && (args.oldSession.epoch ?? 1) === sourceEpoch
      ? args.oldSession
      : undefined;
  const oldAuthKey = oldSessionValid?.authKey;

  const aObj = await remote.get(admissionKeyFor(sourceEpochId), { signal });
  if (!aObj) throw new Error("源纪元 admission 不存在");
  const aBytes = new Uint8Array(aObj.body) as Bytes;
  const lines = await verifyAdmissionBytes(aBytes, oldAuthKey, {
    expectedEpoch: sourceEpoch,
    ...(sourceEpochId ? { expectedEpochId: sourceEpochId } : {}),
    ...(!oldAuthKey ? { allowUnverifiedMac: true } : {}),
  });
  const logicalLines = await expandAdmissionLines(remote, lines, signal, {
    bypassCache: true,
  });
  const s = computeAdmissionState(logicalLines);
  if (s.status !== "COMMITTING" || !s.lastIntent || !s.activeFreeze)
    throw new EpochCutoverGateError(
      "源纪元 admission 未处于 COMMITTING，不适用异机 COMMITTING 恢复"
    );
  const intent = s.lastIntent;
  if (
    intent.targetEpochId !== card.epochId ||
    intent.rootRecordSha256 !== card.rootRecordSha256 ||
    intent.targetEpoch !== card.epoch ||
    s.epoch !== sourceEpoch
  )
    throw new EpochCutoverGateError(
      "commit-intent 与恢复卡的 epochId/rootRecordSha256/epoch 不符"
    );
  const intentRow = logicalLines.find(
    (l) => l.offset === intent.offset && l.row.type === "commit-intent"
  );
  if (!intentRow || intentRow.row.epoch !== sourceEpoch)
    throw new EpochCutoverGateError("commit-intent 所属源纪元序号与恢复卡不符");

  const cObj = await remote.get(intent.candidateKey, { signal });
  if (!cObj) throw new Error("远端候选激活对象缺失");
  const candidateBytes = new Uint8Array(cObj.body) as Bytes;
  if ((await sha256(candidateBytes)) !== intent.candidateLineSha256)
    throw new EpochCutoverGateError("候选对象哈希与 commit-intent 记录不符");
  const candidateRow = parse(
    KeyWrapV2Entry,
    JSON.parse(decode(candidateBytes).replace(/\n$/, ""))
  );

  const {
    masterCopy,
    keys: keysE,
    authKey: authKeyE,
  } = await withUnlockedMasterV2(
    {
      password: args.password,
      secretKeyRaw: skE.raw,
      crypto: candidateRow.crypto,
      vaultId: card.vaultId,
      keyVersion: candidateRow.keyVersion,
    },
    async (master, keys, ak) => {
      await verifyKeyCheckValue(
        keys.metaKey,
        card.vaultId,
        candidateRow.crypto.keyCheck
      );
      return { masterCopy: new Uint8Array(master), keys, authKey: ak };
    }
  );

  try {
    const fields = v2RowMacFields(stStruct, candidateRow);
    await verifyEntryMacV2(authKeyE, {
      ...fields,
      mac: candidateRow.mac,
      ...(candidateRow.prevMac ? { prevMac: candidateRow.prevMac } : {}),
    });
    if (oldAuthKey)
      await verifyEntryPrevMacV2(oldAuthKey, {
        ...fields,
        prevMac: candidateRow.prevMac ?? "",
      });
    if (
      candidateRow.epoch !== card.epoch ||
      candidateRow.epochId !== card.epochId ||
      candidateRow.rootRecordSha256 !== card.rootRecordSha256
    )
      throw new EpochCutoverGateError(
        "候选行 epoch/epochId/rootRecordSha256 与恢复卡不符"
      );

    const vr = await verifyAndDecodeEpochRoot({
      remote,
      metaKey: keysE.metaKey,
      authKey: authKeyE,
      vaultId: card.vaultId,
      epoch: card.epoch,
      epochId: card.epochId,
      rootRecordKey: card.rootRecordKey,
      rootRecordSha256: card.rootRecordSha256,
      signal,
    });

    const targetSession: VaultSession = {
      vaultId: card.vaultId,
      keys: keysE,
      authKey: authKeyE,
      protocolVersion: 2,
      epoch: card.epoch,
      epochId: card.epochId,
      rootRecordKey: card.rootRecordKey,
      rootRecordSha256: card.rootRecordSha256,
    };
    const tAdm = await readAdmission(
      { remote, state, session: targetSession },
      { full: true, signal }
    );
    const firstRow = tAdm.lines[0]?.row;
    if (
      tAdm.state.status !== "PUBLISHING" ||
      !firstRow ||
      firstRow.type !== "bootstrap" ||
      firstRow.initialCommit?.commitSha256 !== vr.root.initialCommitSha256
    )
      throw new EpochCutoverGateError(
        "目标命名空间 admission 根承诺与 root.json 初始 commit 不符"
      );

    const formalArgs = (stNow: V2Effective) => ({
      remote,
      state,
      st: stNow,
      password: args.password,
      skERaw: skE.raw,
      card,
      ...(oldAuthKey ? { oldAuthKey, oldAuthKeyEpoch: sourceEpoch } : {}),
      signal,
    });

    const initialSt = await readEffectiveV2(remote, signal);
    if (!initialSt) throw new Error("缺少 v2 密钥状态");
    if (
      exactLineAt(
        mustWrapBytes(initialSt),
        intent.expectedKeyWrapPosition,
        candidateBytes
      )
    ) {
      return await finishFormalEpochSession({
        ...formalArgs(initialSt),
        revision: intent.revision,
        resumed: true,
      });
    }

    // 续传激活前强制全量远端还原验收（不只验 root.authTag）
    await verifyFullRemoteTree({
      remote,
      keys: keysE,
      vaultId: card.vaultId,
      epochId: card.epochId,
      files: vr.snapshot.files,
      expectedFilesManifestSha256: vr.root.filesManifestSha256,
      signal,
    });

    const curWrapObj = await remote.get(keyWrapV2LogPath, { signal });
    const curWrapBytes = curWrapObj
      ? (new Uint8Array(curWrapObj.body) as Bytes)
      : new Uint8Array(0);
    if (containsExactLine(curWrapBytes, candidateBytes)) {
      const stNow = await readEffectiveV2(remote, signal);
      if (stNow)
        return await finishFormalEpochSession({
          ...formalArgs(stNow),
          revision: intent.revision,
          resumed: true,
        });
    }

    // 位置仍空：只有限重试重发持久化原字节候选，绝不进入 revision+1
    for (let retry = 0; retry < 4; retry++) {
      checkAbort(signal);
      const wNow = await readEffectiveV2(remote, signal);
      if (!wNow) throw new Error("缺少 v2 密钥状态");
      const rawNow = mustWrapBytes(wNow);
      if (rawNow.byteLength < intent.expectedKeyWrapPosition)
        throw new EpochCutoverUncertainError("key-wrap 日志长度回退，拒绝继续");
      if (exactLineAt(rawNow, intent.expectedKeyWrapPosition, candidateBytes))
        return await finishFormalEpochSession({
          ...formalArgs(wNow),
          revision: intent.revision,
          resumed: true,
        });
      const lineAtPos = findLineStartAt(rawNow, intent.expectedKeyWrapPosition);
      if (rawNow.byteLength > intent.expectedKeyWrapPosition && lineAtPos)
        break; // 位置已被完整行占据，跳出原字节重试并核验占位铁证
      try {
        await remote.appendObject?.(
          keyWrapV2LogPath,
          intent.expectedKeyWrapPosition,
          candidateBytes,
          "application/x-ndjson",
          { signal }
        );
      } catch {
        checkAbort(signal);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    const stAfterRetry = await readEffectiveV2(remote, signal);
    if (stAfterRetry) {
      const rBytes = mustWrapBytes(stAfterRetry);
      if (exactLineAt(rBytes, intent.expectedKeyWrapPosition, candidateBytes))
        return await finishFormalEpochSession({
          ...formalArgs(stAfterRetry),
          revision: intent.revision,
          resumed: true,
        });
    }

    // 仅当位置确凿被另一条完整合法行占据时才允许重包 revision+1
    if (!oldAuthKey || !oldSessionValid)
      throw new EpochCommittingNeedsOldKeyError();
    const stCur = await readEffectiveV2(remote, signal);
    if (!stCur || (stCur.epoch ?? 1) !== sourceEpoch)
      throw new EpochCutoverGateError("重包修订前源纪元已变化");
    const rawCur = mustWrapBytes(stCur);
    const occLine = findLineStartAt(rawCur, intent.expectedKeyWrapPosition);
    if (
      rawCur.byteLength <= intent.expectedKeyWrapPosition ||
      !occLine ||
      (await sha256(occLine)) === intent.candidateLineSha256
    )
      throw new EpochCutoverUncertainError(
        "争议位置仍空或占位行与候选相同，禁止重包 revision+1"
      );
    const sNow = await readAdmission(
      { remote, state, session: oldSessionValid },
      { full: true, signal }
    );
    if (
      sNow.state.status !== "COMMITTING" ||
      sNow.state.activeFreeze?.rotationId !== intent.rotationId
    )
      throw new EpochFrozenError("COMMITTING");
    await assertFreezeProof(vr.root, sNow.state);
    if (
      sNow.state.lastIntent?.candidateLineSha256 !== intent.candidateLineSha256
    )
      throw new EpochCutoverUncertainError(
        "admission 已存在更新 revision，请重新发起恢复以最新 intent 为准"
      );
    const newKeyVersion = stCur.keyVersion + 1;
    const newCrypto = await buildKeyWrapV2({
      password: args.password,
      secretKeyRaw: skE.raw,
      master: masterCopy,
      vaultId: card.vaultId,
      keyVersion: newKeyVersion,
    });
    const rev2 = sNow.state.lastRevision + 1;
    const row2 = await buildEpochRotateEntryV2({
      st: stCur,
      newCrypto,
      newRecoveryWrap: candidateRow.recoveryWrap,
      newAuthKey: authKeyE,
      oldAuthKey: oldAuthKey,
      epoch: card.epoch,
      epochId: card.epochId,
      rootRecordKey: card.rootRecordKey,
      rootRecordSha256: card.rootRecordSha256,
      updatedByDeviceId: await state.deviceId(),
    });
    const bytes2 = serializeKeyWrapLine(row2);
    const sha2 = await sha256(bytes2);
    const cKey2 = activationCandidateKeyFor(
      card.epochId,
      intent.rotationId,
      rev2,
      sha2
    );
    await putImmutableVerified(
      remote,
      cKey2,
      bytes2,
      "application/x-ndjson",
      signal
    );
    const prefix2 = mustWrapBytes(stCur);
    const cand2: CommitIntentCandidate = {
      targetEpoch: card.epoch,
      targetEpochId: card.epochId,
      rootRecordSha256: card.rootRecordSha256,
      rootRecordKey: card.rootRecordKey,
      candidateKey: cKey2,
      candidateLineSha256: sha2,
      expectedKeyWrapPosition: prefix2.byteLength,
      sourceKeyWrapByteLength: prefix2.byteLength,
      sourceKeyWrapLogSha256: await sha256(prefix2),
    };
    await commitIntentAdmission(
      { remote, state, session: oldSessionValid },
      {
        rotationId: intent.rotationId,
        candidate: cand2,
        candidateLineBytesLength: bytes2.byteLength,
        sourceWrapRows: stCur.entries.length,
        signal,
      }
    );
    const afterAdm = await readAdmission(
      { remote, state, session: oldSessionValid },
      { full: true, signal }
    );
    if (
      afterAdm.state.status !== "COMMITTING" ||
      afterAdm.state.lastIntent?.candidateLineSha256 !== sha2
    )
      throw new EpochCutoverUncertainError(
        "新 revision commit-intent 未成为最新 intent（可能有更新 revision），请重新恢复"
      );

    try {
      await remote.appendObject?.(
        keyWrapV2LogPath,
        cand2.expectedKeyWrapPosition,
        bytes2,
        "application/x-ndjson",
        { signal }
      );
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    const stAfter = await readEffectiveV2(remote, signal);
    if (
      stAfter &&
      exactLineAt(mustWrapBytes(stAfter), cand2.expectedKeyWrapPosition, bytes2)
    ) {
      return await finishFormalEpochSession({
        ...formalArgs(stAfter),
        revision: afterAdm.state.lastIntent.revision,
        resumed: true,
        rebuilt: true,
      });
    }
    throw new EpochCutoverUncertainError(
      "修订候选发送结果未确认，请重试异机恢复"
    );
  } finally {
    masterCopy.fill(0);
  }
}
