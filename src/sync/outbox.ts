import { parse } from "valibot";
import { extractFileBlame } from "../core/blame";
import { canonicalJson } from "../core/canonical";
import { runBatch } from "../core/concurrency";
import { assertEpochRefs } from "../core/epoch-refs";
import { SpeedMeter, type SyncProgress } from "../core/progress";
import {
  BlobRef,
  CHUNK_SIZE,
  Commit,
  DeviceHead,
  type Op,
  OutboxEntry,
} from "../core/schema";
import type { Seen } from "../core/vector";
import { createFileDraft, packFile } from "../crypto/blob";
import { type Bytes, decode, randomUUID, sha256, utf8 } from "../crypto/bytes";
import { encodeMetadata } from "../crypto/envelope";
import {
  type AdmissionCursorMeta,
  type BlameTxOp,
  blameCurKey,
  blameStagedKey,
  PULL_PLAN,
} from "../local/state-store";
import {
  checkAbort,
  delay,
  isAppendPositionConflict,
  RemoteError,
} from "../remote/store";
import {
  ADMISSION_NORMAL_LIMIT,
  admitHashKey,
  EpochFrozenError,
} from "./admission";
import {
  AdmissionBootstrapInProgressError,
  admissionCursorMapKey,
  admissionCursorOf,
  admitOutboxCommit,
  convergeEpoch1BootstrapIfLocked,
  ensureAdmissionForWrite,
  isAdmissionActive,
  readAdmission,
} from "./admission-io";
import {
  applyBlameOpsToL1,
  type ComputeCommitBlameResult,
  computeCommitBlame,
} from "./blame";
import { readDeviceRetirement, readGcState } from "./devices";
import type { SyncEngine } from "./engine";
import {
  assertEpochReadyForSession,
  EPOCH_JOIN_RECEIPTS_META_KEY,
  EpochJoinInProgressError,
  type EpochJoinPermit,
  type EpochJoinReceipt,
  type EpochJoinReceiptItem,
  type EpochJoinReceiptsMap,
  getEpochJoinMarker,
  getRetainedUnrecoveredPaths,
  isRetainedHeldRecord,
  matchesRetainedConfirmation,
} from "./epoch-join-guard";
import { ADMISSION_BOOTSTRAP_LOCK_KEY } from "./epoch-ns";
import {
  appendHeadLog,
  listHeadRefs,
  readHeadLog,
  supportsHeadLog,
} from "./head-store";
import {
  blobId,
  blobKey,
  commitKey,
  headBytes,
  headKey,
  paths,
  readCommit,
  updates,
} from "./protocol";
import { readAdmissionBoundEffectiveV2 } from "./vault-v2";

type Edit = {
  path: string;
  data?: Bytes;
  size?: number;
  mtimeMs: number;
  expectedHash?: string;
};
export type Change = Edit | Exclude<Op, { kind: "put" }>;
const binary = "application/octet-stream";
const maxBatchBytes = 16 * 1024 * 1024;
function isEdit(change: Change): change is Edit {
  return !("kind" in change);
}
async function outOfScope(engine: SyncEngine, path: string) {
  const { disk } = engine;
  if (disk.ignored?.(path) === true) return true;
  const size = await disk.size?.(path);
  return (
    size !== null &&
    size !== undefined &&
    disk.exceedsLimit?.(size, path) === true
  );
}
async function assertActive(engine: SyncEngine, signal?: AbortSignal) {
  const retired = await readDeviceRetirement(engine, engine.deviceId, signal);
  if (retired)
    throw new Error("当前设备已被标记遗失或淘汰，请重新同步以轮换身份");
}
function commitMayExist(row: OutboxEntry) {
  if (row.commitSent !== undefined) return row.commitSent !== false;
  return row.state !== "Preparing" || !!row.commitBytes;
}
async function rowExcluded(engine: SyncEngine, row: OutboxEntry) {
  const { disk } = engine;
  for (const draft of row.blobs)
    if (await outOfScope(engine, draft.path)) return true;
  for (const op of row.ops ?? []) {
    if (op.kind === "rename") {
      if (disk.ignored?.(op.from) === true) return true;
      if (disk.ignored?.(op.to) === true) return true;
      if (await outOfScope(engine, op.to)) return true;
    } else if (disk.ignored?.(op.path) === true) return true;
  }
  return false;
}
async function rebuildChanges(
  engine: SyncEngine,
  row: OutboxEntry,
  signal?: AbortSignal
) {
  const { state, disk } = engine;
  const attachmentState = await state.getAttachmentState();
  const changes: Change[] = [];
  if (!disk.read) return changes;
  for (const draft of row.blobs) {
    checkAbort(signal);
    if (await outOfScope(engine, draft.path)) continue;
    const size = await disk.size?.(draft.path);
    if (
      size !== null &&
      size !== undefined &&
      disk.exceedsLimit?.(size, draft.path) === true
    )
      continue;
    const edit = await disk.read(draft.path);
    if (edit) {
      if (disk.exceedsLimit?.(edit.data.length, draft.path) === true) continue;
      changes.push({ path: draft.path, ...edit });
    } else if (
      state.files.has(draft.path) &&
      !(draft.path in attachmentState.entries)
    )
      changes.push({ kind: "delete", path: draft.path });
  }
  for (const op of row.ops ?? []) {
    if (op.kind === "put") continue;
    if (op.kind === "rename") {
      if (disk.ignored?.(op.from) === true) continue;
      if (disk.ignored?.(op.to) === true) continue;
      const targetSize = await disk.size?.(op.to);
      if (
        targetSize !== null &&
        targetSize !== undefined &&
        disk.exceedsLimit?.(targetSize, op.to) === true
      )
        continue;
    } else if (disk.ignored?.(op.path) === true) continue;
    const prior = state.files.get(paths(op)[0]);
    if (!prior || (op.kind === "rename" && state.files.has(op.to))) continue;
    if (
      op.kind === "rename" &&
      disk.exceedsLimit?.(prior.blob.plainSize, op.to) === true
    )
      continue;
    changes.push(op);
  }
  return changes;
}
async function freeze(
  engine: SyncEngine,
  row: OutboxEntry,
  ops: Op[],
  sourcesMap?: ReadonlyMap<string, Bytes>,
  signal?: AbortSignal
) {
  assertEpochRefs(ops, engine.session.epochId);
  const {
    state,
    deviceId,
    session: { keys, vaultId, epochId },
  } = engine;
  // 1. Compute embedded Commit.blame inside freeze(); degrade safely on any error so note sync is never blocked.
  let blameResult: ComputeCommitBlameResult | undefined;
  try {
    blameResult = await computeCommitBlame(
      engine,
      row,
      ops,
      sourcesMap,
      signal
    );
  } catch {
    blameResult = undefined;
  }
  const c = parse(Commit, {
    formatVersion: 1,
    deviceId,
    seq: row.seq,
    seen: row.fixedSeen
      ? { ...row.fixedSeen, [deviceId]: row.seq - 1 }
      : ((await state.getSeen()) ?? {}),
    vaultId,
    ...(epochId ? { epochId } : {}),
    createdAtMs: row.createdAtMs,
    ops,
    ...(blameResult?.blame ? { blame: blameResult.blame } : {}),
  });
  const bytes = await encodeMetadata(keys.metaKey, vaultId, 4, c, epochId);
  row.commitBytes = bytes;
  row.commitBytesSha256 = await sha256(bytes);
  return { c, bytes, blameResult };
}
function changePaths(change: Change) {
  return isEdit(change) ? [change.path] : paths(change);
}
function chunkChanges(changes: Change[]) {
  const out: Change[][] = [];
  let current: Change[] = [];
  let size = 0;
  let bytes = 0;
  let putPaths = new Set<string>();
  for (const change of changes) {
    const changePathsList = changePaths(change);
    const length = changePathsList.reduce((sum, p) => sum + p.length, 0);
    const estimate = length * 4 + 800;
    const payload = isEdit(change)
      ? (change.size ?? change.data?.length ?? 0)
      : 0;
    const overlaps = changePathsList.some((p) => putPaths.has(p));
    if (
      current.length >= 256 ||
      (overlaps && current.length) ||
      (current.length && size + estimate > 400 * 1024) ||
      (current.length && bytes + payload > maxBatchBytes)
    ) {
      out.push(current);
      current = [];
      size = 0;
      bytes = 0;
      putPaths = new Set();
    }
    current.push(change);
    if (isEdit(change)) putPaths.add(change.path);
    size += estimate;
    bytes += payload;
  }
  if (current.length) out.push(current);
  return out;
}
export const ADMISSION_PUBLISH_RESERVE_MAX_BYTES = 64 * 1024;
export class AdmissionSoftLimitReservedError extends Error {
  constructor() {
    super(
      "admission 普通 admit 预留额度不足，请先执行密钥纪元撤销（切钥）腾空日志后再发布新内容"
    );
    this.name = "AdmissionSoftLimitReservedError";
  }
}

type JoinPublishPermit = EpochJoinPermit & {
  fixedBaseBlobs: Record<string, BlobRef | null>;
  fixedSeen: Seen;
};

async function assertJoinPermitMatches(
  engine: SyncEngine,
  joinPermit?: EpochJoinPermit
): Promise<void> {
  const { state } = engine;
  const marker = await getEpochJoinMarker(state);
  if (!marker) {
    if (joinPermit)
      throw new EpochJoinInProgressError(
        "join permit 在 epochJoinMarker 不存在时无效"
      );
    return;
  }
  if (
    !joinPermit ||
    joinPermit.txId !== marker.txId ||
    marker.phase !== "state-installed" ||
    engine.session.epochId !== joinPermit.epochId ||
    engine.deviceId !== joinPermit.deviceId
  )
    throw new EpochJoinInProgressError();
}

type PushProgressTracker = {
  doneFiles: number;
  totalFiles: number;
  doneBytes: number;
  totalBytes: number;
  meter: SpeedMeter;
  emit: (progress: SyncProgress) => void;
};

async function publishChunk(
  engine: SyncEngine,
  changes: Change[],
  signal?: AbortSignal,
  allowPendingResolution = false,
  onFileDone?: () => void,
  joinPermit?: JoinPublishPermit,
  progress?: PushProgressTracker
) {
  engine.assertWritable();
  if (await engine.state.getMeta(PULL_PLAN))
    throw Error("请先恢复未完成的拉取物化");
  await assertJoinPermitMatches(engine, joinPermit);
  await assertEpochReadyForSession(engine.state, engine.session, {
    ...(joinPermit ? { allowJoinMarker: true } : {}),
    remote: engine.remote,
    ...(signal ? { signal } : {}),
  });
  await engine.ensureOssMigrated(signal);
  await ensureAdmissionForWrite(engine, { signal });
  const { state, disk } = engine;
  if (!allowPendingResolution && (await state.getResolution()))
    throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  let retirementFailure: unknown;
  let tombstoned = false;
  try {
    tombstoned = !!(await readDeviceRetirement(
      engine,
      engine.deviceId,
      signal
    ));
  } catch (err) {
    checkAbort(signal);
    retirementFailure = err;
  }
  if (tombstoned) {
    await engine.precheckHeadRollbacks(signal);
    await engine.rotateIfRetired(signal);
  }
  const deviceId = engine.deviceId;
  if ((await state.outbox()).length)
    throw new Error("Recover outbox before pushing");
  const targets = changes.flatMap((change) =>
    isEdit(change) ? [change.path] : paths(change)
  );
  if (targets.some((p) => disk.ignored?.(p) === true))
    throw new Error("Excluded path");
  // 9-18 未裁决持久保全路径拦截所有普通推送与恢复重放，仅显式人工裁决可放行
  const retainedPaths = await getRetainedUnrecoveredPaths(state);
  if (retainedPaths.size) {
    const pendingResolution = allowPendingResolution
      ? await state.getResolution()
      : null;
    // 16-3 采用远端仅可发布已绑定的单路径认证版本。
    const pendingAllowsHeld = (p: string) => {
      if (!pendingResolution || pendingResolution.path !== p) return false;
      if (!pendingResolution.retainedPath) return false;
      if (pendingResolution.retainedAction !== "keep-local") {
        const rc = pendingResolution.remoteResolutionCommit;
        if (
          pendingResolution.retainedAction !== "take-remote" ||
          !rc?.frontier ||
          rc.done ||
          !rc.seq ||
          changes.length !== 1 ||
          !isEdit(changes[0]) ||
          !changes[0].data
        )
          return false;
      }
      if (
        (pendingResolution.retainedEpochId ?? "") !==
        (engine.session.epochId ?? "")
      )
        return false;
      const held = state
        .getRetainedUnrecovered()
        .filter((r) => r.path === p && isRetainedHeldRecord(r));
      const confirmed = pendingResolution.confirmedRetained ?? [];
      if (!held.length || confirmed.length !== held.length) return false;
      const used = new Set<number>();
      for (const c of confirmed) {
        const idx = held.findIndex(
          (r, i) => !used.has(i) && matchesRetainedConfirmation(r, c)
        );
        if (idx < 0) return false;
        used.add(idx);
      }
      return true;
    };
    const blocked = targets.find(
      (p) =>
        retainedPaths.has(p) &&
        !pendingAllowsHeld(p) &&
        // 10-7 加入事务自身的计划回放只推送本 tx 产出的计划/材料，不被本轮即时持久化的保全记录误拦
        !state
          .getRetainedUnrecovered()
          .some((r) => r.txId === joinPermit?.txId && r.path === p)
    );
    if (blocked !== undefined)
      throw new Error(
        `路径处于未裁决保全状态，需显式人工裁决后才能提交: ${blocked}`
      );
  }
  const decision = allowPendingResolution ? await state.getResolution() : null;
  if (decision?.remoteResolutionCommit) {
    const rc = decision.remoteResolutionCommit;
    const edit = changes[0];
    if (
      rc.done ||
      changes.length !== 1 ||
      !isEdit(edit) ||
      edit.path !== decision.path ||
      !edit.data ||
      (await sha256(edit.data)) !== rc.targetSha256
    )
      throw new Error("裁决提交与授权内容不符");
  }
  let gcEpoch = 0;
  if (!retirementFailure) {
    try {
      gcEpoch = (await waitSweep(engine, signal)).epoch;
    } catch {
      checkAbort(signal);
    }
  }
  const seen = (await state.getSeen()) ?? {};
  let seq = (seen[deviceId] ?? 0) + 1;
  if (await isAdmissionActive(engine, signal)) {
    const admSeq =
      (await readAdmission(engine, { signal })).state.admittedSeq[deviceId] ??
      0;
    seq = Math.max(seen[deviceId] ?? 0, admSeq) + 1;
  }
  const createdAtMs = Date.now();
  const blobs: OutboxEntry["blobs"] = [];
  const ops: Op[] = [];
  const sources: Bytes[] = [];
  const verifiedHashes: (string | undefined)[] = [];
  const live = new Map<string, { blob: BlobRef } | null>();
  const current = (path: string) =>
    live.has(path) ? live.get(path) : (state.files.get(path) ?? null);
  for (const change of changes) {
    if (isEdit(change)) {
      const { path, mtimeMs } = change;
      checkAbort(signal);
      const size = await disk.size?.(path);
      if (
        size !== null &&
        size !== undefined &&
        disk.exceedsLimit?.(size, path) === true
      )
        throw new Error("File exceeds local size limit");
      const source = change.data ?? (await disk.read?.(path))?.data;
      if (!source) throw new Error("Missing source");
      if (disk.exceedsLimit?.(source.length, path) === true)
        throw new Error("File exceeds local size limit");
      const knownHash = change.data ? change.expectedHash : undefined;
      const draft = await createFileDraft(source, knownHash);
      if (change.expectedHash && draft.plainSha256 !== change.expectedHash)
        throw new Error("Local file changed");
      sources.push(source);
      verifiedHashes.push(draft.plainSha256);
      blobs.push({
        ...draft,
        path,
        targetBlobIds: [],
        kind: source.length <= CHUNK_SIZE ? "single" : "chunked",
        uploadedIndices: [],
        mtimeMs,
        ...(() => {
          const b = joinPermit
            ? joinPermit.fixedBaseBlobs[path]
            : current(path)?.blob;
          return b ? { baseBlob: b } : {};
        })(),
      });
    } else if (change.kind === "rename") {
      const prior = current(change.from);
      if (!prior || current(change.to))
        throw new Error("Invalid structural change");
      const size = await disk.size?.(change.to);
      if (
        (size !== null &&
          size !== undefined &&
          disk.exceedsLimit?.(size, change.to) === true) ||
        disk.exceedsLimit?.(prior.blob.plainSize, change.to) === true
      )
        throw new Error("File exceeds local size limit");
      live.set(change.from, null);
      live.set(change.to, prior);
      ops.push({ ...change, baseBlob: prior.blob });
    } else {
      const prior = current(change.path);
      const hasFixed = joinPermit && change.path in joinPermit.fixedBaseBlobs;
      const fixedBlob = joinPermit?.fixedBaseBlobs[change.path];
      if (!prior && !hasFixed) throw new Error("Invalid structural change");
      if (engine.bulkGuard && (await disk.read?.(change.path)))
        throw new Error("Local file changed");
      live.set(change.path, null);
      const baseB = hasFixed ? (fixedBlob ?? undefined) : prior?.blob;
      ops.push({ ...change, ...(baseB ? { baseBlob: baseB } : {}) });
    }
  }
  const row: OutboxEntry = {
    state: "Preparing",
    seq,
    createdAtMs,
    blobs,
    ...(ops.length ? { ops } : {}),
    commitSent: false,
    gcEpoch,
    ...(engine.session.protocolVersion === 2
      ? {
          source: {
            vaultId: engine.session.vaultId,
            epoch: engine.session.epoch ?? 1,
            ...(engine.session.epochId
              ? { epochId: engine.session.epochId }
              : {}),
            deviceId: engine.deviceId,
          },
        }
      : {}),
    ...(joinPermit
      ? {
          joinTxId: joinPermit.txId,
          fixedBase: true,
          fixedSeen: joinPermit.fixedSeen,
        }
      : {}),
  };
  checkAbort(signal);
  if (!joinPermit && (await isAdmissionActive(engine, signal))) {
    const admSt = (await readAdmission(engine, { signal })).state;
    if (admSt.status !== "PUBLISHING")
      throw new EpochFrozenError(
        admSt.status === "COMMITTING" ? "COMMITTING" : "FROZEN"
      );
    const estBytes =
      utf8(
        canonicalJson({
          v: 1,
          epoch: admSt.epoch,
          epochId: admSt.epochId ?? null,
          opId: "00000000-0000-4000-8000-000000000000",
          ts: createdAtMs,
          prevLineSha256: admSt.lastLineSha256,
          mac: "A".repeat(44),
          type: "admit",
          deviceId,
          seq,
          commitKey: commitKey(deviceId, seq, engine.session.epochId),
          commitSha256: "0".repeat(64),
        })
      ).byteLength + 2;
    const reserve = Math.min(
      ADMISSION_PUBLISH_RESERVE_MAX_BYTES,
      Math.floor(ADMISSION_NORMAL_LIMIT / 8)
    );
    if (admSt.lastOffset + estBytes + reserve > ADMISSION_NORMAL_LIMIT)
      throw new AdmissionSoftLimitReservedError();
  }
  await state.commit({ outbox: [row] });
  if (retirementFailure) throw retirementFailure;
  return advance(
    engine,
    row,
    { sources, verifiedHashes },
    signal,
    onFileDone,
    progress
  );
}
export async function publish(
  engine: SyncEngine,
  change: Change,
  signal?: AbortSignal,
  allowPendingResolution = false
) {
  return publishChunk(engine, [change], signal, allowPendingResolution);
}
export async function publishMany(
  engine: SyncEngine,
  changes: Change[],
  signal?: AbortSignal,
  allowPendingResolution = false,
  onFileDone?: () => void,
  onProgress?: (progress: SyncProgress) => void
) {
  const commits: Commit[] = [];
  const edits = changes.filter(isEdit);
  const tracker: PushProgressTracker | undefined = onProgress
    ? {
        doneFiles: 0,
        totalFiles: edits.length,
        doneBytes: 0,
        totalBytes: edits.reduce(
          (sum, edit) => sum + (edit.size ?? edit.data?.length ?? 0),
          0
        ),
        meter: new SpeedMeter(),
        emit: onProgress,
      }
    : undefined;
  tracker?.meter.reset(0);
  if (tracker) {
    tracker.emit({
      phase: "push",
      transferState: "transferring",
      done: 0,
      total: tracker.totalFiles,
      bytesDone: 0,
      bytesTotal: tracker.totalBytes,
    });
  }
  for (const chunk of chunkChanges(changes))
    commits.push(
      await publishChunk(
        engine,
        chunk,
        signal,
        allowPendingResolution,
        onFileDone,
        undefined,
        tracker
      )
    );
  return commits;
}
async function verify(
  engine: SyncEngine,
  row: OutboxEntry,
  signal?: AbortSignal
) {
  const found = await engine.remote.get(
    commitKey(engine.deviceId, row.seq, engine.session.epochId),
    {
      signal,
    }
  );
  if (
    found &&
    (await sha256(new Uint8Array(found.body))) !== row.commitBytesSha256
  )
    throw new Error("Remote commit hash mismatch");
  return !!found;
}
export async function publishManyWithPermit(
  engine: SyncEngine,
  changes: Change[],
  permit: EpochJoinPermit & {
    fixedBaseBlobs: Record<string, BlobRef | null>;
    fixedSeen: Seen;
  },
  signal?: AbortSignal
): Promise<Commit[]> {
  await assertJoinPermitMatches(engine, permit);
  if (await isAdmissionActive(engine, signal)) {
    const admSeq = (await readAdmission(engine, { signal })).state.admittedSeq;
    for (const [d, n] of Object.entries(permit.fixedSeen)) {
      if (n > (admSeq[d] ?? 0))
        throw new Error(
          "join fixedSeen 超出当前 admission 有效 admitted frontier"
        );
    }
  }
  const commits: Commit[] = [];
  for (const chunk of chunkChanges(changes)) {
    const commit = await publishChunk(
      engine,
      chunk,
      signal,
      false,
      undefined,
      permit
    );
    commits.push(commit);
  }
  return commits;
}

async function republishRow(
  engine: SyncEngine,
  row: OutboxEntry,
  changes: Change[],
  resolutionRecovery: boolean,
  joinPermit?: EpochJoinPermit,
  signal?: AbortSignal
) {
  if (row.joinTxId && joinPermit) {
    const fixedBaseBlobs: Record<string, BlobRef | null> = {};
    for (const b of row.blobs) fixedBaseBlobs[b.path] = b.baseBlob ?? null;
    await publishManyWithPermit(
      engine,
      changes,
      {
        txId: row.joinTxId,
        epochId: joinPermit.epochId,
        deviceId: joinPermit.deviceId,
        fixedBaseBlobs,
        fixedSeen:
          row.fixedSeen ??
          joinPermit.fixedSeen ??
          (await engine.state.getSeen()) ??
          {},
      },
      signal
    );
    return;
  }
  await publishMany(engine, changes, signal, resolutionRecovery);
}

export async function resume(
  engine: SyncEngine,
  signal?: AbortSignal,
  resolutionRecovery = false,
  joinPermit?: EpochJoinPermit,
  opts?: { allowFreshInitMarker?: boolean },
  onProgress?: (progress: SyncProgress) => void
): Promise<void> {
  engine.assertWritable();
  if (await engine.state.getMeta(PULL_PLAN))
    throw Error("请先恢复未完成的拉取物化");
  await assertJoinPermitMatches(engine, joinPermit);
  await assertEpochReadyForSession(engine.state, engine.session, {
    ...(joinPermit ? { allowJoinMarker: true } : {}),
    ...(opts?.allowFreshInitMarker ? { allowFreshInitMarker: true } : {}),
    remote: engine.remote,
    ...(signal ? { signal } : {}),
  });
  await engine.ensureOssMigrated(signal);
  const { state, session, disk, remote } = engine;
  const pendingItems = await state.outbox();
  if (pendingItems.length) {
    const decision = await state.getResolution();
    const rc = decision?.remoteResolutionCommit;
    if (rc) {
      const row = pendingItems[0];
      if (
        !resolutionRecovery ||
        pendingItems.length !== 1 ||
        rc.seq !== row.seq ||
        rc.done ||
        (row.commitBytesSha256 ?? null) !== (rc.commitSha256 ?? null)
      )
        throw new Error("未完成的裁决提交只能通过原裁决授权恢复");
    }
  }
  const resumeTracker: PushProgressTracker | undefined =
    onProgress && pendingItems.length
      ? await (async () => {
          let totalBytes = 0;
          for (const item of pendingItems) {
            for (const draft of item.blobs) {
              const size = await disk.size?.(draft.path);
              totalBytes +=
                size !== null && size !== undefined
                  ? size
                  : (draft.baseBlob?.plainSize ?? 0);
            }
          }
          const meter = new SpeedMeter();
          meter.reset(0);
          return {
            doneFiles: 0,
            totalFiles: pendingItems.reduce(
              (sum, row) => sum + row.blobs.length,
              0
            ),
            doneBytes: 0,
            totalBytes,
            meter,
            emit: onProgress,
          };
        })()
      : undefined;
  if (joinPermit) {
    for (const row of pendingItems) {
      if (row.joinTxId !== joinPermit.txId)
        throw new EpochJoinInProgressError("join 期间 Outbox 含非本事务条目");
    }
  }
  if (
    pendingItems.length &&
    (session.epochId !== undefined || supportsHeadLog(remote))
  )
    await ensureAdmissionForWrite(engine, { signal });
  for (const item of pendingItems) {
    const row = parse(OutboxEntry, item);
    const deviceId = engine.deviceId;
    const bytes = row.commitBytes ? new Uint8Array(row.commitBytes) : undefined;
    if (bytes) {
      if ((await sha256(bytes)) !== row.commitBytesSha256)
        throw new Error("Invalid frozen commit");
      await readCommit(session, bytes, deviceId, row.seq);
    } else if (row.state !== "Preparing") {
      throw new Error("Missing frozen commit");
    }
    if (row.seq !== ((await state.getSeen())?.[deviceId] ?? 0) + 1)
      throw new Error("Unexpected outbox sequence");
    const exists = await verify(engine, row, signal);
    if (
      resolutionRecovery &&
      row.commitSent === false &&
      !exists &&
      row.state === "Preparing"
    ) {
      const pending = await state.getResolution();
      if (pending?.remoteResolutionCommit?.seq === row.seq) {
        await state.commit({ removeOutbox: [row.seq] });
        continue;
      }
    }
    if (
      !exists &&
      ["CommitUploaded", "HeadUploaded", "Ack"].includes(row.state)
    )
      throw new Error("Missing remote commit");
    const published =
      exists || ["CommitUploaded", "HeadUploaded", "Ack"].includes(row.state);
    if (!published && (await rowExcluded(engine, row))) {
      checkAbort(signal);
      if (resolutionRecovery) {
        if (row.commitBytes)
          throw new Error("Frozen commit source changed during resolution");
        await state.commit({ removeOutbox: [row.seq] });
        continue;
      }
      if (!commitMayExist(row)) {
        await state.commit({ removeOutbox: [row.seq] });
        const changes = await rebuildChanges(engine, row, signal);
        if (changes.length)
          await republishRow(
            engine,
            row,
            changes,
            resolutionRecovery,
            joinPermit,
            signal
          );
        continue;
      }
    }
    let sources: Bytes[] | undefined;
    let mtimeMs: number | undefined;
    if (
      !exists &&
      !commitMayExist(row) &&
      (row.blobs.length || (row.ops?.length ?? 0)) &&
      Date.now() - row.createdAtMs >= 30 * 86400000
    ) {
      row.state = "Preparing";
      for (const blob of row.blobs) blob.uploadedIndices = [];
    }
    if (
      !(await isRowAdmitted(engine, row, signal)) &&
      row.state === "Preparing" &&
      row.blobs.length
    ) {
      if (!disk.read) throw new Error("Recovery requires local file access");
      const found: Bytes[] = [];
      let stale = false;
      for (const draft of row.blobs) {
        if (!published && (await outOfScope(engine, draft.path))) {
          stale = true;
          break;
        }
        const edit = await disk.read(draft.path);
        if (!edit || (await sha256(edit.data)) !== draft.plainSha256) {
          stale = true;
          break;
        }
        if (mtimeMs === undefined) mtimeMs = edit.mtimeMs;
        found.push(edit.data);
      }
      if (stale) {
        if (exists) throw new Error("Unexpected remote commit");
        checkAbort(signal);
        if (commitMayExist(row)) {
          throw new Error(
            resolutionRecovery
              ? "Frozen commit source changed during resolution"
              : "Frozen commit source changed"
          );
        }
        if (resolutionRecovery) {
          if (row.commitBytes)
            throw new Error("Frozen commit source changed during resolution");
          await state.commit({ removeOutbox: [row.seq] });
          continue;
        }
        await state.commit({ removeOutbox: [row.seq] });
        const changes = await rebuildChanges(engine, row, signal);
        if (changes.length)
          await republishRow(
            engine,
            row,
            changes,
            resolutionRecovery,
            joinPermit,
            signal
          );
        continue;
      }
      sources = found;
    }
    try {
      await advance(
        engine,
        row,
        { sources, mtimeMs },
        signal,
        undefined,
        resumeTracker
      );
    } catch (err) {
      if (
        err instanceof EpochFrozenError ||
        err instanceof AdmissionBootstrapInProgressError
      )
        break;
      throw err;
    }
  }
}
async function waitSweep(engine: SyncEngine, signal?: AbortSignal) {
  for (;;) {
    checkAbort(signal);
    const state = (await readGcState(engine, signal)).state;
    const sweep = state.sweep;
    if (!sweep || sweep.expiresAtMs <= Date.now()) return state;
    await delay(200, signal);
  }
}
async function repackMissing(
  engine: SyncEngine,
  row: OutboxEntry,
  c: Commit,
  signal?: AbortSignal
) {
  const { disk, session, remote } = engine;
  if (row.blobs.length && !disk.read)
    throw new Error("Recovery requires local file access");
  let index = 0;
  const sources: Bytes[] = [];
  for (const draft of row.blobs) {
    if (await outOfScope(engine, draft.path))
      throw new Error("Frozen commit source changed during GC barrier");
    const edit = await disk.read?.(draft.path);
    if (!edit || (await sha256(edit.data)) !== draft.plainSha256)
      throw new Error("Frozen commit source changed during GC barrier");
    sources.push(edit.data);
  }
  for (const draft of row.blobs) {
    const source = sources[index++];
    let step = 0;
    const blob = await packFile(
      session.keys,
      session.vaultId,
      source,
      draft,
      async (obj) => {
        const i = step++;
        if (i < draft.targetBlobIds.length) {
          if (obj.blobId !== draft.targetBlobIds[i])
            throw new Error("Non-deterministic object");
        } else draft.targetBlobIds.push(obj.blobId);
        checkAbort(signal);
        const existing = await remote.head(
          blobKey(obj.blobId, session.epochId),
          signal
        );
        if (existing) return;
        await remote.put(
          blobKey(obj.blobId, session.epochId),
          obj.bytes.buffer,
          binary,
          {
            signal,
            chunk: obj.bytes[4] === 2,
          }
        );
      },
      engine.chunkWidth,
      session.epochId
    );
    const op = c.ops.find(
      (item) => item.kind === "put" && item.path === draft.path
    );
    if (
      op?.kind !== "put" ||
      JSON.stringify(op.blob) !== JSON.stringify(parse(BlobRef, blob))
    )
      throw new Error("Non-deterministic object");
  }
}
export async function hasMissingTargets(
  engine: Pick<SyncEngine, "remote" | "chunkWidth"> & { epochId?: string },
  targets: Set<string>,
  signal?: AbortSignal
) {
  const ids = [...targets];
  for (let start = 0; start < ids.length; start += engine.chunkWidth) {
    checkAbort(signal);
    const results = await runBatch(
      ids
        .slice(start, start + engine.chunkWidth)
        .map((id) => engine.remote.head(blobKey(id, engine.epochId), signal))
    );
    checkAbort(signal);
    if (results.some((result) => !result)) return true;
  }
  return false;
}
async function settleGcBarrier(
  engine: SyncEngine,
  row: OutboxEntry,
  c: Commit,
  signal?: AbortSignal
) {
  const gc = await waitSweep(engine, signal);
  const previous = row.gcEpoch ?? 0;
  const targets = new Set<string>();
  for (const draft of row.blobs)
    for (const id of draft.targetBlobIds) targets.add(id);
  for (const op of c.ops) {
    if (op.kind !== "put") continue;
    const id = blobId(op.blob);
    if (id) targets.add(id);
  }
  const missing = await hasMissingTargets(engine, targets, signal);
  const epochChanged = gc.epoch > previous;
  if (!missing && !epochChanged) return;
  if (row.blobs.length) await repackMissing(engine, row, c, signal);
  else if (missing) throw new Error("Missing frozen object");
  row.gcEpoch = gc.epoch;
  await engine.state.commit({ outbox: [row] });
}
async function isRowAdmitted(
  engine: SyncEngine,
  row: OutboxEntry,
  signal?: AbortSignal
): Promise<boolean> {
  if (!row.commitBytesSha256) return false;
  if (
    !(await isAdmissionActive(engine, signal)) &&
    engine.session.epochId === undefined
  )
    return false;
  const st = (await readAdmission(engine, { signal })).state;
  return (
    (st.admittedSeq[engine.deviceId] ?? 0) >= row.seq &&
    st.admittedHashes.get(admitHashKey(engine.deviceId, row.seq)) ===
      row.commitBytesSha256
  );
}

async function advance(
  engine: SyncEngine,
  row: OutboxEntry,
  input: {
    sources?: Bytes[];
    verifiedHashes?: (string | undefined)[];
    mtimeMs?: number;
  },
  signal?: AbortSignal,
  onFileDone?: () => void,
  progress?: PushProgressTracker
) {
  engine.assertWritable();
  const preAdmissionOn = await isAdmissionActive(engine, signal);
  const alreadyAdmitted = await isRowAdmitted(engine, row, signal);
  const assertPublishingBeforeNewWrite = async () => {
    if (alreadyAdmitted) return;
    const on = await isAdmissionActive(engine, signal);
    if (!on && engine.session.epochId === undefined) return;
    const st = (await readAdmission(engine, { signal })).state;
    if (st.status !== "PUBLISHING")
      throw new EpochFrozenError(
        st.status === "COMMITTING" ? "COMMITTING" : "FROZEN"
      );
  };
  if (!alreadyAdmitted) {
    await assertPublishingBeforeNewWrite();
    const eff =
      engine.session.protocolVersion === 2
        ? await readAdmissionBoundEffectiveV2({
            remote: engine.remote,
            state: engine.state,
            ...(signal ? { signal } : {}),
          })
        : null;
    if (
      eff &&
      ((eff.epoch ?? 1) !== (engine.session.epoch ?? 1) ||
        eff.epochId !== engine.session.epochId)
    )
      throw new EpochFrozenError(
        "FROZEN",
        "远端密钥纪元已切换，当前纪元禁止新发布"
      );
    if (
      engine.session.epochId === undefined &&
      !preAdmissionOn &&
      engine.session.protocolVersion === 2 &&
      engine.session.authKey &&
      (await engine.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, signal))
    ) {
      await convergeEpoch1BootstrapIfLocked(engine, signal);
    }
  }
  const {
    state,
    deviceId,
    remote,
    session: { keys, vaultId },
  } = engine;
  const seq = row.seq;
  async function persist(stage: OutboxEntry["state"]) {
    checkAbort(signal);
    row.state = stage;
    const pending =
      stage === "BlobsUploaded" ? await state.getResolution() : null;
    const rc = pending?.remoteResolutionCommit;
    if (pending && rc) {
      if (rc.seq !== seq || rc.done || !row.commitBytesSha256)
        throw new Error("无效的裁决提交候选");
      await state.commit({
        outbox: [row],
        resolution: {
          ...pending,
          remoteResolutionCommit: {
            ...rc,
            commitSha256: row.commitBytesSha256,
          },
        },
      });
    } else await state.commit({ outbox: [row] });
  }
  let c: Commit | undefined;
  let bytes: Bytes | undefined;
  if (row.commitBytes) {
    bytes = new Uint8Array(row.commitBytes);
    if ((await sha256(bytes)) !== row.commitBytesSha256)
      throw new Error("Invalid frozen commit");
    c = await readCommit(engine.session, bytes, deviceId, seq);
  }
  if (!alreadyAdmitted && row.state === "Preparing") {
    const refs: BlobRef[] = [];
    let checkpoint = Promise.resolve();
    const upload = async (b: number) => {
      const draft = row.blobs[b];
      const source = input.sources?.[b];
      if (!source) throw new Error("Missing source");
      const totalChunks =
        source.length <= CHUNK_SIZE ? 1 : Math.ceil(source.length / CHUNK_SIZE);
      const resumedIndices = draft.uploadedIndices.filter(
        (idx) => idx < totalChunks
      );
      const resumedChunks = resumedIndices.length;
      const isResuming = resumedChunks > 0;
      const transferState = isResuming ? "resuming" : "transferring";
      if (progress) {
        if (progress.totalBytes < progress.doneBytes + source.length)
          progress.totalBytes = progress.doneBytes + source.length;
        const sample = progress.meter.sample(
          progress.doneBytes,
          progress.totalBytes
        );
        progress.emit({
          phase: "push",
          transferState,
          done: progress.doneFiles,
          total: progress.totalFiles,
          bytesDone: progress.doneBytes,
          bytesTotal: progress.totalBytes,
          currentFile: draft.path,
          chunkDone: resumedChunks,
          chunkTotal: totalChunks,
          ...(isResuming ? { resumedChunks } : {}),
          ...sample,
        });
      }
      let completedChunks = resumedChunks;
      let completedFileBytes = resumedIndices.reduce((sum, idx) => {
        if (source.length <= CHUNK_SIZE) return sum + source.length;
        return sum + Math.min(CHUNK_SIZE, source.length - idx * CHUNK_SIZE);
      }, 0);
      const skipChunks = new Map<number, string>();
      if (source.length > CHUNK_SIZE) {
        for (const idx of resumedIndices) {
          const existing = draft.targetBlobIds[idx];
          if (existing) skipChunks.set(idx, existing);
        }
      }
      let index = 0;
      const blob = await packFile(
        keys,
        vaultId,
        source,
        draft,
        async (obj) => {
          const i = obj.index ?? index++;
          if (i < draft.targetBlobIds.length) {
            if (obj.blobId !== draft.targetBlobIds[i])
              throw new Error("Non-deterministic object");
          } else draft.targetBlobIds[i] = obj.blobId;
          if (draft.uploadedIndices.includes(i)) return;
          checkAbort(signal);
          await assertPublishingBeforeNewWrite();
          await remote.put(
            blobKey(obj.blobId, engine.session.epochId),
            obj.bytes.buffer,
            binary,
            {
              signal,
              chunk: obj.bytes[4] === 2,
            }
          );
          if (obj.bytes[4] === 2 || source.length <= CHUNK_SIZE) {
            completedChunks = Math.min(totalChunks, completedChunks + 1);
            // 1. Derive exact plaintext bytes from the 18B header + 16B tag envelope to stay accurate across concurrent completions.
            const partBytes =
              source.length <= CHUNK_SIZE
                ? source.length
                : Math.max(0, obj.bytes.length - 34);
            completedFileBytes = Math.min(
              source.length,
              completedFileBytes + partBytes
            );
            if (progress) {
              const liveBytes = progress.doneBytes + completedFileBytes;
              const sample = progress.meter.sample(
                liveBytes,
                progress.totalBytes
              );
              progress.emit({
                phase: "push",
                transferState,
                done: progress.doneFiles,
                total: progress.totalFiles,
                bytesDone: liveBytes,
                bytesTotal: progress.totalBytes,
                currentFile: draft.path,
                chunkDone: completedChunks,
                chunkTotal: totalChunks,
                ...(isResuming ? { resumedChunks } : {}),
                ...sample,
              });
            }
          }
          checkpoint = checkpoint.then(async () => {
            draft.uploadedIndices.push(i);
            draft.uploadedIndices.sort((a, b) => a - b);
            await persist("Preparing");
          });
          await checkpoint;
        },
        engine.chunkWidth,
        engine.session.epochId,
        input.verifiedHashes?.[b],
        undefined,
        skipChunks.size ? skipChunks : undefined
      );
      refs[b] = blob;
      if (progress) {
        progress.doneFiles = Math.min(
          progress.totalFiles,
          progress.doneFiles + 1
        );
        progress.doneBytes = Math.min(
          progress.totalBytes,
          progress.doneBytes + source.length
        );
        const sample = progress.meter.sample(
          progress.doneBytes,
          progress.totalBytes
        );
        progress.emit({
          phase: "push",
          transferState,
          done: progress.doneFiles,
          total: progress.totalFiles,
          bytesDone: progress.doneBytes,
          bytesTotal: progress.totalBytes,
          currentFile: draft.path,
          chunkDone: totalChunks,
          chunkTotal: totalChunks,
          ...(isResuming ? { resumedChunks } : {}),
          ...sample,
        });
      }
      onFileDone?.();
      if (draft.path.toLowerCase().endsWith(".md") && blob.kind === "single") {
        try {
          await state.cacheText(draft.path, blob.blobId, decode(source));
        } catch {}
      }
    };
    for (let start = 0; start < row.blobs.length; ) {
      checkAbort(signal);
      let end = start + 1;
      if (row.blobs[start].kind === "single") {
        while (
          end < row.blobs.length &&
          end - start < 16 &&
          row.blobs[end].kind === "single"
        )
          end++;
      }
      await runBatch(
        row.blobs.slice(start, end).map((_, i) => upload(start + i))
      );
      start = end;
    }
    if (c) {
      for (let b = 0; b < row.blobs.length; b++) {
        const draft = row.blobs[b];
        const op = c.ops.find(
          (item) => item.kind === "put" && item.path === draft.path
        );
        if (
          op?.kind !== "put" ||
          JSON.stringify(op.blob) !== JSON.stringify(parse(BlobRef, refs[b]))
        )
          throw new Error("Non-deterministic object");
      }
    } else {
      const putOps: Op[] = row.blobs.map((draft, i) => {
        const mtimeMs = draft.mtimeMs ?? input.mtimeMs;
        if (mtimeMs === undefined) throw new Error("Missing source metadata");
        return {
          kind: "put",
          path: draft.path,
          mtimeMs,
          blob: refs[i],
          ...(row.fixedBase
            ? draft.baseBlob
              ? { baseBlob: draft.baseBlob }
              : {}
            : draft.baseBlob
              ? { baseBlob: draft.baseBlob }
              : state.files.get(draft.path)?.blob
                ? { baseBlob: state.files.get(draft.path)?.blob }
                : {}),
        };
      });
      const ops = [...(row.ops ?? []), ...putOps];
      if (!ops.length) throw new Error("Missing frozen commit");
      const sourcesMap = new Map<string, Bytes>();
      for (let b = 0; b < row.blobs.length; b++) {
        const s = input.sources?.[b];
        if (s) sourcesMap.set(row.blobs[b].path, s);
      }
      ({ c, bytes } = await freeze(engine, row, ops, sourcesMap, signal));
    }
    if (!c || !bytes) throw new Error("Missing frozen commit");
    await persist("BlobsUploaded");
  }
  if (!c || !bytes) throw new Error("Missing frozen commit");
  if (!alreadyAdmitted && row.state === "BlobsUploaded") {
    checkAbort(signal);
    assertEpochRefs(c.ops, engine.session.epochId);
    await waitSweep(engine, signal);
    await assertActive(engine, signal);
    const pending = await state.getResolution();
    const rc = pending?.remoteResolutionCommit;
    if (pending && rc) {
      const op = c.ops[0];
      if (
        rc.done ||
        rc.seq !== seq ||
        !rc.commitSha256 ||
        rc.commitSha256 !== row.commitBytesSha256 ||
        c.ops.length !== 1 ||
        op.kind !== "put" ||
        op.path !== pending.path ||
        op.blob.plainSha256 !== rc.targetSha256 ||
        !rc.frontier ||
        Object.keys({ ...c.seen, ...rc.frontier }).some(
          (d) => (c.seen[d] ?? 0) !== (rc.frontier?.[d] ?? 0)
        )
      )
        throw new Error("裁决候选与持久化授权不符");
      if (row.commitSent === false) {
        const live = await engine.disk.read?.(pending.path);
        const actual = live ? await sha256(live.data) : null;
        if (actual !== pending.diskSha256) {
          await state.commit({ removeOutbox: [seq], resolution: null });
          throw new Error("裁决授权后文件已被再次修改，已取消未发送的提交");
        }
      }
    }
    if (!row.commitSent) {
      row.commitSent = true;
      await state.commit({ outbox: [row] });
    }
    await assertPublishingBeforeNewWrite();
    try {
      await remote.put(
        commitKey(deviceId, seq, engine.session.epochId),
        bytes.buffer,
        binary,
        {
          signal,
          createOnly: true,
          retryHint: "frozen-idempotent",
        }
      );
    } catch (e) {
      if (
        !(
          e instanceof RemoteError &&
          [409, 412].includes(e.status) &&
          (await verify(engine, row, signal))
        )
      )
        throw e;
    }
    await persist("CommitUploaded");
  }
  if (!alreadyAdmitted) await settleGcBarrier(engine, row, c, signal);
  checkAbort(signal);
  await assertActive(engine, signal);
  const key = headKey(deviceId, engine.session.epochId);
  let etag = "";
  const useLog = supportsHeadLog(remote);
  for (let attempt = 0; !alreadyAdmitted; attempt++) {
    if (attempt >= 8) throw new Error("Remote head update conflict");
    if (attempt > 0) {
      await settleGcBarrier(engine, row, c, signal);
      await assertActive(engine, signal);
    }
    if (useLog) {
      const refs = await listHeadRefs(engine, { signal });
      const own = refs.find((ref) => ref.deviceId === deviceId && !ref.legacy);
      let current: DeviceHead | undefined;
      if (own) {
        const read = await readHeadLog(engine, own, signal);
        current = read.head;
        if (current.deviceId !== deviceId)
          throw new Error("Remote head identity mismatch");
        if (current.latestSeq > seq)
          throw new Error("Remote head ahead of outbox");
        if (current.latestSeq === seq) {
          etag = read.etag;
          break;
        }
      } else {
        const seenNow = (await state.getSeen()) ?? {};
        if ((seenNow[deviceId] ?? 0) !== 0)
          throw new Error("缺少本机 Head 日志，拒绝自动重建旧身份");
      }
      const head = parse(DeviceHead, {
        formatVersion: 1,
        deviceId,
        latestSeq: seq,
        minRetainedSeq: current?.minRetainedSeq ?? 1,
        updatedAtMs: Date.now(),
        ...(current?.status ? { status: current.status } : {}),
      });
      await assertPublishingBeforeNewWrite();
      let outcome: Awaited<ReturnType<typeof appendHeadLog>>;
      try {
        outcome = await appendHeadLog(
          engine,
          deviceId,
          { head, kind: "publish", opId: randomUUID() },
          { signal, allowCreate: !own }
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        if (isAppendPositionConflict(err)) continue;
        throw err;
      }
      if (outcome.status === "conflict") {
        etag = outcome.ref?.etag ?? "";
        if (!etag) throw new Error("Missing published head");
        break;
      }
      etag = outcome.etag;
      break;
    }
    const existing = await remote.get(key, { signal });
    const head =
      existing &&
      parse(DeviceHead, JSON.parse(decode(new Uint8Array(existing.body))));
    if (head && head.deviceId !== deviceId)
      throw new Error("Remote head ahead of outbox");
    if (head && head.latestSeq > seq)
      throw new Error("Remote head ahead of outbox");
    if (head && head.latestSeq === seq) {
      etag = existing.etag;
      break;
    }
    await assertPublishingBeforeNewWrite();
    const verifyWrite = existing && remote.supportsPutIfMatch === false;
    try {
      etag = (
        await remote.put(
          key,
          headBytes(deviceId, seq, head?.minRetainedSeq),
          "application/json",
          {
            signal,
            ...(!existing
              ? { createOnly: true }
              : verifyWrite
                ? {}
                : { ifMatch: existing.etag }),
          }
        )
      ).etag;
      if (verifyWrite && (await remote.get(key, { signal }))?.etag !== etag)
        throw new Error("Remote head changed after publication");
      break;
    } catch (err) {
      if (err instanceof RemoteError && [409, 412].includes(err.status))
        continue;
      throw err;
    }
  }
  if (!etag && !alreadyAdmitted) throw new Error("Missing published head");
  if (!alreadyAdmitted) {
    if (row.state === "CommitUploaded") await persist("HeadUploaded");
    if (row.state === "HeadUploaded") await persist("Ack");
  }
  checkAbort(signal);
  const skipped = { ...(await state.getScopeSkipped()) };
  let skippedChanged = false;
  for (const op of c.ops) {
    for (const path of paths(op)) {
      if (path in skipped) {
        delete skipped[path];
        skippedChanged = true;
      }
    }
  }
  const admissionOn = await isAdmissionActive(engine, signal);
  if (!admissionOn && engine.session.epochId === undefined) {
    const lockNow = await remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, signal);
    if (lockNow) {
      if (engine.session.protocolVersion !== 2 || !engine.session.authKey)
        throw new AdmissionBootstrapInProgressError();
      await convergeEpoch1BootstrapIfLocked(engine, signal);
    }
  }
  const admissionActiveNow = await isAdmissionActive(engine, signal);
  let admissionCursorPut:
    | { mapKey: string; cursor: AdmissionCursorMeta }
    | undefined;
  if (admissionActiveNow) {
    const cursor = alreadyAdmitted
      ? admissionCursorOf((await readAdmission(engine, { signal })).state)
      : (await admitOutboxCommit(engine, row, signal)).cursor;
    admissionCursorPut = {
      mapKey: await admissionCursorMapKey(engine.state, engine.session),
      cursor,
    };
  }
  const admitMeta: Record<string, unknown> | undefined = admissionActiveNow
    ? { admissionEnabled: true }
    : undefined;
  const metaPutFinal: Record<string, unknown> = { ...(admitMeta ?? {}) };
  if (row.joinTxId) {
    const prev = await state.getMeta<EpochJoinReceiptsMap>(
      EPOCH_JOIN_RECEIPTS_META_KEY
    );
    const items: EpochJoinReceiptItem[] = [];
    for (const op of c.ops) {
      if (op.kind === "put")
        items.push({
          path: op.path,
          kind: "put",
          plainSha256: op.blob.plainSha256,
        });
      else if (op.kind === "delete")
        items.push({ path: op.path, kind: "delete" });
    }
    const receipt: EpochJoinReceipt = {
      txId: row.joinTxId,
      deviceId,
      seq,
      commitSha256: row.commitBytesSha256 ?? (await sha256(bytes)),
      commitKey: commitKey(deviceId, seq, engine.session.epochId),
      items,
      recordedAtMs: Date.now(),
    };
    metaPutFinal[EPOCH_JOIN_RECEIPTS_META_KEY] = {
      ...(prev ?? {}),
      [row.joinTxId]: {
        ...(prev?.[row.joinTxId] ?? {}),
        [String(seq)]: receipt,
      },
    };
  }
  const blameOps: BlameTxOp[] = [];
  for (const op of c.ops) {
    if (op.kind === "delete") {
      blameOps.push(
        { kind: "delete", key: blameCurKey(op.path) },
        { kind: "delete", key: blameStagedKey(op.path) }
      );
    } else if (op.kind === "rename") {
      blameOps.push({ kind: "renameCur", from: op.from, to: op.to });
    } else {
      blameOps.push({ kind: "delete", key: blameStagedKey(op.path) });
      const fileBlame = c.blame?.files[op.path];
      if (c.blame && fileBlame) {
        try {
          const compact = extractFileBlame(c.blame, op.path);
          if (compact) {
            const record = {
              blobSha256: op.blob.plainSha256,
              contentCommit: {
                deviceId: c.deviceId,
                seq: c.seq,
                createdAtMs: c.createdAtMs,
                path: op.path,
              },
              blame: compact,
            };
            blameOps.push({
              kind: "put",
              key: blameCurKey(op.path),
              value: record,
            });
          } else {
            blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
          }
        } catch {
          blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
        }
      } else {
        blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
      }
    }
  }
  await state.commit({
    ...updates(state, c),
    ...(skippedChanged ? { scopeSkipped: skipped } : {}),
    seen: { ...(await state.getSeen()), [deviceId]: seq },
    ...(etag
      ? { headEtags: { ...(await state.getHeadEtags()), [deviceId]: etag } }
      : {}),
    removeOutbox: [seq],
    ...(admissionCursorPut ? { admissionCursorPut } : {}),
    ...(Object.keys(metaPutFinal).length ? { metaPut: metaPutFinal } : {}),
    ...(blameOps.length ? { blameOps } : {}),
  });
  applyBlameOpsToL1(engine, blameOps);
  return c;
}
