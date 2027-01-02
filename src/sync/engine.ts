import { parse } from "valibot";
import {
  compactActivityChanges,
  type SyncActivityChange,
} from "../core/activity";
import { absenceReason, cloneAttachmentState } from "../core/attachments";
import { runBatch } from "../core/concurrency";
import { normalizeSyncPath } from "../core/path";
import { SpeedMeter, type SyncProgress } from "../core/progress";
import {
  type BlobRef,
  type Commit,
  type ConflictEntry,
  DeviceHead,
  type Op,
  type OutboxEntry,
} from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, randomUUID, sha256 } from "../crypto/bytes";
import type {
  ConflictInlineBytes,
  ScopeSkipped,
  StateStore,
} from "../local/state-store";
import { PULL_PLAN } from "../local/state-store";
import {
  checkAbort,
  isAppendPositionConflict,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import {
  type AdmissionState,
  admitHashKey,
  EpochFrozenError,
} from "./admission";
import {
  applySurvivors,
  planSurvivors,
  reconcileLiveVersions,
} from "./admission-effects";
import {
  AdmissionBootstrapInProgressError,
  admissionCursorMapKey,
  admissionCursorOf,
  convergeEpoch1BootstrapIfLocked,
  isAdmissionActive,
  readAdmission,
} from "./admission-io";
import {
  applyCommit,
  type PullProgressTracker,
  type PullReport,
} from "./apply";
import { applyCommitBlameToL1, trackFoldedContentOrigins } from "./blame";
import {
  type BulkGuard,
  confirmInboundDeletes,
  reviewBatch,
} from "./bulk-guard";
import { shortConflictPath } from "./conflict-resolver";
import { conflictId } from "./conflicts";
import {
  readDeviceProfile,
  readDeviceRetirement,
  writeOwnProfile,
} from "./devices";
import {
  assertEpochReadyForSession,
  assertNoEpochJoinInProgress,
  getRetainedUnrecoveredPaths,
} from "./epoch-join-guard";
import { ADMISSION_BOOTSTRAP_LOCK_KEY, commitKeyFor } from "./epoch-ns";
import { ensureEpochRootApplied, loadEpochTreeAtFrontier } from "./epoch-root";
import { foldCommits, orderCommits } from "./fold";
import { archiveFloor, coversArchive } from "./gc-archive";
import {
  appendHeadLog,
  type HeadLegacyMode,
  type HeadRef,
  listHeadRefs,
  type ReadHead,
  readHeadLog,
  readHeads,
  supportsHeadLog,
} from "./head-store";
import { sameLogicalRow } from "./logical-reduce";
import { ensureOssHeadLogMigrated } from "./oss-migration";
import { type Change, publish, publishMany, resume } from "./outbox";
import { PhysicalOwnershipTable } from "./physical-ownership";
import {
  blobId,
  blobKey,
  commitKey,
  commits,
  headBytes,
  headKey,
  readCommit,
  required,
} from "./protocol";
import { PullWrites, recoverPull } from "./pull-writes";
import { catchup, createSnapshot } from "./snapshot-manager";
import { readEffectiveVaultMeta, type VaultSession } from "./vault";
import { hasV2Genesis, verifyV2WithCachedKeys } from "./vault-v2";
// 13-3 held 规范化待完成标记：与本次 seen 同事务持久化，规范化写入后原子清除
export const HELD_CANONICAL_PENDING_META_KEY = "heldCanonicalPendingV1";
export interface Disk {
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  apply(op: Op, content?: Bytes, expected?: string | null): Promise<void>;
  evictLocal?(path: string, expectedSha256: string): Promise<boolean>;
  ignored?(path: string): boolean;
  exceedsLimit?(size: number, path?: string): boolean;
  size?(path: string): Promise<number | null> | number | null;
}
export class RemoteHeadRollback extends Error {
  readonly code = "head-rollback";
  constructor(
    readonly deviceId: string,
    readonly localSeq: number,
    readonly remoteSeq: number,
    readonly isOwn: boolean
  ) {
    super(
      `同步游标回退：设备 ${deviceId} 的远端进度（${remoteSeq}）低于本机已确认进度（${localSeq}）${
        isOwn
          ? "，本机自动修复未能完成，已保留本地状态并稍后重试"
          : "，等待该设备修复后再同步，请稍后重试"
      }`
    );
    this.name = "RemoteHeadRollback";
  }
}
export class PendingBaseMismatchError extends Error {
  constructor(path: string) {
    super(`待发结构变更目标基线已变化，已撤销自动提交并转入保全确认：${path}`);
    this.name = "PendingBaseMismatchError";
  }
}
export class SyncEngine {
  bulkGuard?: BulkGuard;
  writeBlockedReason?: string;
  recordLineBlame = true;
  guardWrite?: (signal?: AbortSignal, recoveryPermit?: symbol) => Promise<void>;
  guardPull?: (signal?: AbortSignal, recoveryPermit?: symbol) => Promise<void>;
  private busy = false;
  private checkedEmptyHeads = false;
  private lastHeadKeys?: Set<string>;
  private archiveCheckedAt = 0;
  private constructor(
    readonly remote: RemoteStore,
    readonly state: StateStore,
    readonly session: VaultSession,
    public deviceId: string,
    readonly disk: Disk,
    readonly mobile: boolean
  ) {}
  get chunkWidth(): 2 | 4 {
    return this.mobile ? 2 : 4;
  }
  get epochId(): string | undefined {
    return this.session.epochId;
  }
  static async open(
    remote: RemoteStore,
    state: StateStore,
    session: VaultSession,
    disk: Disk,
    mobile = false
  ) {
    const id = await state.getVaultId();
    if (id && id !== session.vaultId) throw new Error("Vault mismatch");
    if (!id) await state.commit({ vaultId: session.vaultId });
    return new SyncEngine(
      remote,
      state,
      session,
      await state.deviceId(),
      disk,
      mobile
    );
  }
  private async exclusive<T>(run: () => Promise<T>) {
    if (this.busy) throw new Error("Sync already running");
    this.busy = true;
    try {
      return await run();
    } finally {
      this.busy = false;
    }
  }
  private async requireNoResolution() {
    if (await this.state.getResolution())
      throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  }
  assertWritable() {
    if (this.writeBlockedReason) throw new Error(this.writeBlockedReason);
  }
  async ensureOssMigrated(signal?: AbortSignal) {
    await this.ensureMigrationBarrier(signal);
    if (!supportsHeadLog(this.remote)) return;
    if (await this.state.isOssHeadLogMigrated()) return;
    await ensureOssHeadLogMigrated(this, signal);
  }
  // P0-1 补充条款：锁存在且 admission 未建时，普通 pull/migration/旧发布确认先收敛迁移屏障
  private async ensureMigrationBarrier(signal?: AbortSignal) {
    if (this.session.epochId !== undefined) return;
    if (this.session.protocolVersion !== 2 || !this.session.authKey) return;
    const ctx = {
      remote: this.remote,
      state: this.state,
      session: this.session,
    };
    if (await isAdmissionActive(ctx, signal)) return;
    if (!(await this.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, signal))) return;
    await convergeEpoch1BootstrapIfLocked(this, signal);
    if (!(await isAdmissionActive(ctx, signal)))
      throw new AdmissionBootstrapInProgressError();
  }
  private headLegacy(readOnly: boolean): HeadLegacyMode {
    return readOnly && supportsHeadLog(this.remote) ? "missing" : "none";
  }
  push(path: string, data: Bytes, mtimeMs: number, signal?: AbortSignal) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal);
      await this.requireNoResolution();
      return publish(
        this,
        { path: normalizeSyncPath(path).path, data, mtimeMs },
        signal
      );
    });
  }
  pushResolution(
    path: string,
    data: Bytes,
    mtimeMs: number,
    signal?: AbortSignal,
    recoveryPermit?: symbol
  ) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal, recoveryPermit);
      return publish(
        this,
        { path: normalizeSyncPath(path).path, data, mtimeMs },
        signal,
        true
      );
    });
  }
  // 9-17 仅显式人工裁决的删除意图可解除 held 并向远端提交删除
  pushDeleteResolution(
    path: string,
    signal?: AbortSignal,
    recoveryPermit?: symbol
  ) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal, recoveryPermit);
      return publish(
        this,
        { kind: "delete", path: normalizeSyncPath(path).path },
        signal,
        true
      );
    });
  }
  change(
    op: Exclude<Op, { kind: "put" }>,
    signal?: AbortSignal,
    expectedBaseBlob?: BlobRef
  ) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal);
      await this.requireNoResolution();
      if (expectedBaseBlob) {
        const targetPath = op.kind === "rename" ? op.from : op.path;
        const cur = this.state.files.get(targetPath);
        if (
          !cur ||
          cur.blob.plainSha256 !== expectedBaseBlob.plainSha256 ||
          blobId(cur.blob) !== blobId(expectedBaseBlob)
        ) {
          throw new PendingBaseMismatchError(targetPath);
        }
      }
      return publish(this, op, signal);
    });
  }
  applyBatch(
    changes: Change[],
    signal?: AbortSignal,
    onFileDone?: () => void,
    onProgress?: (progress: SyncProgress) => void
  ) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal);
      await this.requireNoResolution();
      const approved = await reviewBatch(this, changes, false, signal);
      return publishMany(this, approved, signal, false, onFileDone, onProgress);
    });
  }
  recover(
    signal?: AbortSignal,
    resolutionRecovery = false,
    recoveryPermit?: symbol
  ) {
    return this.exclusive(async () => {
      this.assertWritable();
      await assertEpochReadyForSession(this.state, this.session, {
        remote: this.remote,
        ...(signal ? { signal } : {}),
      });
      await this.guardWrite?.(signal, recoveryPermit);
      if (!resolutionRecovery) await this.requireNoResolution();
      await this.ensureOssMigrated(signal);
      const precheckedHeads = await this.precheckHeadRollbacks(signal);
      const rotated = await this.rotateIfRetired(signal);
      if (await this.state.getSalvage()) {
        await this.completeSalvage(signal, resolutionRecovery);
        return;
      }
      const seen = (await this.state.getSeen()) ?? {};
      if (seen[this.deviceId]) {
        const list = rotated
          ? await listHeadRefs(this, { signal })
          : precheckedHeads;
        if (!list.some((ref) => ref.deviceId === this.deviceId)) return;
      }
      await resume(this, signal, resolutionRecovery);
    });
  }
  private affectedPaths(old: OutboxEntry[]) {
    const affected = new Set<string>();
    for (const row of old) {
      for (const draft of row.blobs) affected.add(draft.path);
      for (const op of row.ops ?? [])
        if (op.kind === "rename") {
          affected.add(op.from);
          affected.add(op.to);
        } else affected.add(op.path);
    }
    return [...affected];
  }
  private async completeSalvage(
    signal?: AbortSignal,
    resolutionRecovery = false
  ) {
    const { state, disk } = this;
    const salvage = await state.getSalvage();
    if (!salvage) return;
    if (salvage.oldSeqs.length) {
      checkAbort(signal);
      await state.commit({
        removeOutbox: salvage.oldSeqs,
        salvage: { affected: salvage.affected, oldSeqs: [] },
      });
    }
    if ((await state.outbox()).length)
      await resume(this, signal, resolutionRecovery);
    const held = new Set(
      [...state.conflicts.values()]
        .filter((entry) => entry.mode === "local-held")
        .map((entry) => entry.path)
    );
    for (const p of await getRetainedUnrecoveredPaths(state)) held.add(p);
    const attachmentState = await state.getAttachmentState();
    const changes: Change[] = [];
    if (disk.read) {
      for (const path of salvage.affected) {
        checkAbort(signal);
        if (held.has(path) || disk.ignored?.(path)) continue;
        const row = state.files.get(path);
        if (row && disk.exceedsLimit?.(row.blob.plainSize, path)) continue;
        const size = await disk.size?.(path);
        if (
          size !== null &&
          size !== undefined &&
          disk.exceedsLimit?.(size, path)
        )
          continue;
        const actual = await disk.read(path);
        if (actual) {
          if (disk.exceedsLimit?.(actual.data.length, path)) continue;
          const digest = await sha256(actual.data);
          if (!row || row.blob.plainSha256 !== digest)
            changes.push({
              path,
              size: actual.data.length,
              mtimeMs: actual.mtimeMs,
            });
        } else if (row && !(path in attachmentState.entries))
          changes.push({ kind: "delete", path });
      }
    }
    checkAbort(signal);
    if (changes.length)
      await publishMany(this, changes, signal, resolutionRecovery);
    await state.commit({ salvage: null });
  }
  async rotateIfRetired(signal?: AbortSignal) {
    const retirement = await readDeviceRetirement(this, this.deviceId, signal);
    if (!retirement) return false;
    const oldId = this.deviceId;
    let profile: Awaited<ReturnType<typeof readDeviceProfile>> = null;
    try {
      profile = await readDeviceProfile(this, oldId, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    const listHeads = await listHeadRefs(this, { signal });
    const oldOutbox = await this.state.outbox();
    const seen = (await this.state.getSeen()) ?? {};
    const affected = this.affectedPaths(oldOutbox);
    try {
      await createSnapshot(this, signal, 0);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    await catchup(
      this,
      listHeads,
      seen,
      true,
      true,
      signal,
      oldOutbox.length
        ? { affected, oldSeqs: oldOutbox.map((row) => row.seq) }
        : undefined
    );
    if (await this.state.getSalvage()) await this.completeSalvage(signal);
    if (this.deviceId !== oldId)
      await writeOwnProfile(
        this,
        {
          ...(profile?.name ? { name: profile.name } : {}),
          ...(profile?.platform ? { platform: profile.platform } : {}),
        },
        signal
      );
    return true;
  }
  reconcileScope(signal?: AbortSignal) {
    return this.exclusive(async () => {
      this.assertWritable();
      await this.guardWrite?.(signal);
      const { disk, state, remote, session } = this;
      if (!disk.read || !disk.ignored || !disk.exceedsLimit) return 0;
      if (await state.getMeta(PULL_PLAN)) {
        const adm = (await isAdmissionActive(
          { remote, state, session },
          signal
        ))
          ? (await readAdmission({ remote, state, session }, { signal })).state
          : { admittedSeq: {} };
        await recoverPull(this, adm, signal);
      }
      const skipped: ScopeSkipped = {
        ...(await state.getScopeSkipped()),
      };
      const caseAliases = await state.getCaseAliases();
      const aliasLocals = new Set(
        Object.values(caseAliases).map((entry) => entry.localPath)
      );
      const attachmentState = cloneAttachmentState(
        await state.getAttachmentState()
      );
      let attachmentDirty = false;
      const clearAttachment = (path: string) => {
        if (path in attachmentState.entries) {
          delete attachmentState.entries[path];
          attachmentDirty = true;
        }
      };
      const held = new Set(
        [...state.conflicts.values()]
          .filter((entry) => entry.mode === "local-held")
          .map((entry) => entry.path)
      );
      for (const p of await getRetainedUnrecoveredPaths(state)) held.add(p);
      const nextCaseAliases = { ...caseAliases };
      let caseAliasesDirty = false;
      const ownershipTable = PhysicalOwnershipTable.build({
        caseAliases,
        protectedPaths: held,
      });
      const trigger: Commit = {
        formatVersion: 1,
        vaultId: session.vaultId,
        ...(session.epochId ? { epochId: session.epochId } : {}),
        deviceId: this.deviceId,
        seq: 1,
        seen: {},
        createdAtMs: Date.now(),
        ops: [],
      };
      const writes = new PullWrites(this, {}, trigger);
      const wdisk = writes.disk;
      const downloadBlob = (blob: BlobRef) =>
        unpackFile(
          session.keys,
          session.vaultId,
          blob,
          (hash, chunk) =>
            required(
              remote,
              blobKey(hash, session.epochId),
              signal,
              undefined,
              chunk
            ),
          this.chunkWidth,
          session.epochId
        );
      const conflicts: ConflictEntry[] = [];
      const conflictInlineBytes: Record<string, ConflictInlineBytes> = {};
      const local: { path: string; mtimeMs: number; size: number }[] = [];
      const toDelete: { path: string; expected: string | null }[] = [];
      let skippedDirty = false;
      let restored = 0;
      const clearSkip = (path: string) => {
        if (path in skipped) {
          delete skipped[path];
          skippedDirty = true;
        }
        clearAttachment(path);
      };
      const queueLocal = (path: string, data: Bytes, mtimeMs: number) => {
        if (!local.some((item) => item.path === path))
          local.push({ path, mtimeMs, size: data.length });
      };
      const readSafe = async (rawPath: string, remoteSize?: number) => {
        const phys = ownershipTable.resolvePhysicalForRead(rawPath);
        if (phys === null || held.has(rawPath) || disk.ignored?.(rawPath))
          return { skip: true };
        if (
          remoteSize !== undefined &&
          disk.exceedsLimit?.(remoteSize, rawPath)
        )
          return { skip: true };
        const size = await wdisk.size?.(phys);
        if (
          size !== null &&
          size !== undefined &&
          disk.exceedsLimit?.(size, phys)
        )
          return { skip: true };
        const actual = await wdisk.read?.(phys);
        if (actual && disk.exceedsLimit?.(actual.data.length, phys))
          return { skip: true };
        return { skip: false, actual, phys };
      };
      const materialize = async (
        row: { path: string; mtimeMs: number; blob: BlobRef },
        expected: string | null
      ) => {
        const bytes = await downloadBlob(row.blob);
        checkAbort(signal);
        const checked = await readSafe(row.path, row.blob.plainSize);
        if (checked.skip) return false;
        const digest = checked.actual
          ? await sha256(checked.actual.data)
          : null;
        if (digest !== expected) return false;
        await wdisk.apply(
          {
            kind: "put",
            path: checked.phys ?? row.path,
            blob: row.blob,
            mtimeMs: row.mtimeMs,
          },
          bytes,
          expected
        );
        restored++;
        return true;
      };
      for (const [path, entry] of Object.entries(skipped)) {
        checkAbort(signal);
        if (path in caseAliases) continue;
        if (ownershipTable.isForeign(path, path)) {
          if (held.has(path)) continue;
          const frow = state.files.get(path);
          if (!frow) {
            clearSkip(path);
            continue;
          }
          if (
            disk.ignored?.(path) ||
            disk.exceedsLimit?.(frow.blob.plainSize, path) ||
            attachmentState.entries[path]?.status === "evicted"
          )
            continue;
          const bytes = await downloadBlob(frow.blob);
          if ((await sha256(bytes)) !== frow.blob.plainSha256)
            throw new Error("范围恢复物化目标摘要不匹配");
          checkAbort(signal);
          const preferred = shortConflictPath(path, Date.now());
          const newPhys = await ownershipTable.reserveFree(
            path,
            preferred,
            (base, n) => (n === 0 ? base : `${base} (${n})`),
            async (name) =>
              !state.files.has(name) &&
              !state.findByFoldPath(normalizeSyncPath(name).foldPath) &&
              !(name in nextCaseAliases) &&
              !(name in skipped) &&
              !(await wdisk.read?.(name))
          );
          await wdisk.apply(
            {
              kind: "put",
              path: newPhys,
              blob: frow.blob,
              mtimeMs: frow.mtimeMs,
            },
            bytes,
            null
          );
          nextCaseAliases[path] = {
            localPath: newPhys,
            materializedSha256: frow.blob.plainSha256,
          };
          caseAliasesDirty = true;
          clearSkip(path);
          restored++;
          continue;
        }
        if (aliasLocals.has(path)) continue;
        const row = state.files.get(path);
        const attachment = attachmentState.entries[path];
        const reason =
          row &&
          absenceReason(
            row.blob,
            entry,
            attachment,
            !!disk.ignored?.(path),
            !!disk.exceedsLimit?.(row.blob.plainSize, path)
          );
        if (reason === "ignored") continue;
        if (entry.kind === "rename-source") {
          const target = entry.target;
          if (!target || held.has(target) || disk.ignored?.(target)) continue;
          const targetRow = state.files.get(target);
          if (
            targetRow &&
            disk.exceedsLimit?.(targetRow.blob.plainSize, target)
          )
            continue;
          const checked = await readSafe(path);
          if (checked.skip) continue;
          const actual = checked.actual;
          const digest = actual ? await sha256(actual.data) : null;
          if (
            actual &&
            (entry.materializedSha256 === null ||
              digest !== entry.materializedSha256)
          ) {
            clearSkip(path);
            queueLocal(path, actual.data, actual.mtimeMs);
          } else {
            if (actual) toDelete.push({ path, expected: digest });
            else clearSkip(path);
          }
          continue;
        }
        const checked = await readSafe(
          path,
          attachment ? undefined : row?.blob.plainSize
        );
        if (checked.skip) continue;
        const actual = checked.actual;
        const digest = actual ? await sha256(actual.data) : null;
        if (row) {
          if (!actual) {
            if (reason) {
              if (attachment?.removalPending) {
                delete attachment.removalPending;
                attachmentDirty = true;
              }
              continue;
            }
            if (await materialize(row, null)) clearSkip(path);
            continue;
          }
          if (digest === row.blob.plainSha256) {
            clearSkip(path);
            continue;
          }
          if (
            attachment?.status !== "evicted" &&
            entry.materializedSha256 !== null &&
            digest === entry.materializedSha256
          ) {
            if (await materialize(row, digest)) clearSkip(path);
            continue;
          }
          const id = conflictId(path, row.lastCommit.deviceId, "edit");
          conflictInlineBytes[id] = { current: actual.data };
          conflicts.push({
            id,
            path,
            kind: "edit",
            mode: "local-held",
            current: {
              deviceId: this.deviceId,
              createdAtMs: actual.mtimeMs,
              plainSha256: digest ?? (await sha256(actual.data)),
              plainSize: actual.data.length,
            },
            other: {
              blob: row.blob,
              deviceId: row.lastCommit.deviceId,
              ...(row.lastCommit.seq > 0 ? { seq: row.lastCommit.seq } : {}),
              createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
              plainSha256: row.blob.plainSha256,
              plainSize: row.blob.plainSize,
            },
            detectedAtMs: Date.now(),
          });
          held.add(path);
          clearSkip(path);
          continue;
        }
        if (!actual) {
          clearSkip(path);
          continue;
        }
        if (
          entry.materializedSha256 !== null &&
          digest === entry.materializedSha256
        ) {
          toDelete.push({ path, expected: digest });
          continue;
        }
        clearSkip(path);
        queueLocal(path, actual.data, actual.mtimeMs);
      }
      if (toDelete.length) {
        await confirmInboundDeletes(
          this,
          toDelete.map((item) => item.path),
          signal
        );
        for (const item of toDelete) {
          checkAbort(signal);
          if (disk.ignored?.(item.path)) continue;
          const current = await wdisk.read?.(item.path);
          const currentHash = current ? await sha256(current.data) : null;
          if (currentHash !== item.expected) continue;
          await wdisk.apply(
            { kind: "delete", path: item.path },
            undefined,
            item.expected
          );
          clearSkip(item.path);
        }
      }
      await writes.commit(
        {
          ...(skippedDirty ? { scopeSkipped: skipped } : {}),
          ...(attachmentDirty ? { attachmentState } : {}),
          ...(conflicts.length ? { conflicts, conflictInlineBytes } : {}),
          ...(caseAliasesDirty ? { caseAliases: nextCaseAliases } : {}),
        },
        signal
      );
      checkAbort(signal);
      if (local.length)
        await publishMany(
          this,
          local.map((item) => ({
            path: item.path,
            size: item.size,
            mtimeMs: item.mtimeMs,
          })),
          signal
        );
      return restored;
    });
  }
  private buildPullProgress(
    ordered: Commit[],
    folded: Map<Commit, Op[]>,
    onProgress?: (progress: SyncProgress) => void
  ): PullProgressTracker | undefined {
    if (!onProgress) return undefined;
    const attachmentState = this.state.getAttachmentStateSync();
    let totalFiles = 0;
    let totalBytes = 0;
    for (const c of ordered) {
      for (const op of folded.get(c) ?? []) {
        if (op.kind !== "put") continue;
        if (
          this.disk.ignored?.(op.path) ||
          this.disk.exceedsLimit?.(op.blob.plainSize, op.path) ||
          attachmentState.entries[op.path]?.status === "evicted"
        )
          continue;
        totalFiles++;
        totalBytes += op.blob.plainSize;
      }
    }
    const meter = new SpeedMeter();
    meter.reset(0);
    const tracker: PullProgressTracker = {
      doneFiles: 0,
      totalFiles,
      doneBytes: 0,
      totalBytes,
      meter,
      emit: onProgress,
    };
    if (totalFiles > 0) {
      onProgress({
        phase: "pull",
        transferState: "transferring",
        done: 0,
        total: totalFiles,
        bytesDone: 0,
        bytesTotal: totalBytes,
      });
    }
    return tracker;
  }
  pull(
    signal?: AbortSignal,
    permit?: {
      allowFreshInitMarker?: boolean;
      readOnlyRootLoad?: boolean;
      recoveryPermit?: symbol;
    },
    onProgress?: (progress: SyncProgress) => void
  ): Promise<PullReport> {
    return this.exclusive(async () => {
      if (!permit?.readOnlyRootLoad) {
        await this.guardPull?.(signal, permit?.recoveryPermit);
        await assertNoEpochJoinInProgress(this.state);
        await assertEpochReadyForSession(this.state, this.session, {
          ...(permit?.allowFreshInitMarker
            ? { allowFreshInitMarker: true }
            : {}),
          remote: this.remote,
          ...(signal ? { signal } : {}),
        });
      }
      const readOnly = !!this.writeBlockedReason;
      const { remote, state, session } = this;
      if (await isAdmissionActive({ remote, state, session }, signal))
        return await this.pullFromAdmission(
          signal,
          readOnly,
          permit,
          onProgress
        );
      await this.ensureMigrationBarrier(signal);
      if (await isAdmissionActive({ remote, state, session }, signal))
        return await this.pullFromAdmission(
          signal,
          readOnly,
          permit,
          onProgress
        );
      if (!permit?.readOnlyRootLoad && (await state.getMeta(PULL_PLAN))) {
        await recoverPull(this, { admittedSeq: {} }, signal);
      }
      if (!readOnly) {
        await this.ensureOssMigrated(signal);
        await this.requireNoResolution();
      }
      let seen = (await state.getSeen()) ?? {};
      let etags = (await state.getHeadEtags()) ?? {};
      let rotated = readOnly;
      let retriedCatchup = false;
      const catchupChanges: SyncActivityChange[] = [];
      for (;;) {
        const listHeads = await listHeadRefs(this, {
          signal,
          legacy: this.headLegacy(readOnly),
        });
        const changedHeads = listHeads.filter(
          (ref) => etags[ref.deviceId] !== ref.etag
        );
        const fetched = await readHeads(this, changedHeads, signal);
        if (
          await this.checkHeadRollbacks(listHeads, fetched, seen, etags, signal)
        )
          continue;
        if (!rotated) {
          rotated = true;
          if (await this.rotateIfRetired(signal)) {
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
            continue;
          }
        }
        if (!readOnly && (await state.getSalvage())) {
          await this.completeSalvage(signal);
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          continue;
        }
        const retired =
          !readOnly &&
          !!seen[this.deviceId] &&
          !listHeads.some((ref) => ref.deviceId === this.deviceId);
        const oldOutbox = retired ? await state.outbox() : [];
        const fresh =
          !Object.keys(seen).length &&
          (listHeads.length > 0 || !this.checkedEmptyHeads);
        const headKeys = new Set(listHeads.map((ref) => ref.key));
        const checkArchives =
          !this.lastHeadKeys ||
          Math.abs(Date.now() - this.archiveCheckedAt) >= 86400000 ||
          [...this.lastHeadKeys].some((key) => !headKeys.has(key));
        const archivedGap =
          checkArchives &&
          !fresh &&
          !retired &&
          !coversArchive(seen, await archiveFloor(this, signal));
        const gap =
          archivedGap ||
          fetched.some(
            (h) => (seen[h.head.deviceId] ?? 0) < h.head.minRetainedSeq - 1
          );
        if (retired) {
          const affected = this.affectedPaths(oldOutbox);
          catchupChanges.push(
            ...(await catchup(
              this,
              listHeads,
              seen,
              true,
              true,
              signal,
              oldOutbox.length
                ? { affected, oldSeqs: oldOutbox.map((row) => row.seq) }
                : undefined
            ))
          );
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (!readOnly && (await state.getSalvage())) {
            await this.completeSalvage(signal);
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        } else {
          const beforeResume = seen[this.deviceId];
          if (!readOnly)
            await resume(
              this,
              signal,
              false,
              undefined,
              permit?.allowFreshInitMarker
                ? { allowFreshInitMarker: true }
                : undefined,
              onProgress
            );
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (seen[this.deviceId] !== beforeResume) continue;
          if (gap || fresh) {
            catchupChanges.push(
              ...(await catchup(
                this,
                listHeads,
                seen,
                false,
                gap,
                signal,
                undefined,
                undefined,
                onProgress
              ))
            );
            this.checkedEmptyHeads = listHeads.length === 0;
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        }
        if (checkArchives) this.archiveCheckedAt = Date.now();
        this.lastHeadKeys = headKeys;
        const queue: Commit[] = [];
        let changed = false;
        let restartPull = false;
        for (const ref of listHeads) {
          const id = ref.deviceId;
          if (etags[id] === ref.etag) continue;
          const h =
            fetched.find((x) => x.head.deviceId === id) ??
            (await readHeads(this, [ref], signal))[0];
          if (h.head.deviceId !== id) throw new Error("Invalid head identity");
          const current = seen[id] ?? 0;
          if (current < h.head.minRetainedSeq - 1)
            throw new Error("SNAPSHOT_CATCHUP");
          if (current > h.head.latestSeq) {
            const rollback = new RemoteHeadRollback(
              id,
              current,
              h.head.latestSeq,
              id === this.deviceId
            );
            if (id !== this.deviceId) throw rollback;
            const healed = await this.healOwnHeadRollback(
              h.head,
              current,
              signal
            );
            if (healed.restart) {
              restartPull = true;
              break;
            }
            etags[id] = healed.etag;
            changed = true;
            continue;
          }
          if (current < h.head.latestSeq) {
            const list = await remote.list(commits(id, session.epochId), {
              signal,
              startAfter: commitKey(id, current, session.epochId),
            });
            for (
              let start = current + 1;
              start <= h.head.latestSeq;
              start += this.chunkWidth
            ) {
              checkAbort(signal);
              const batch = [];
              for (
                let i = start;
                i <= h.head.latestSeq && i < start + this.chunkWidth;
                i++
              ) {
                const entry = list[i - current - 1];
                if (entry?.key !== commitKey(id, i, session.epochId))
                  throw new Error("Missing commit in sequence");
                batch.push({ entry, seq: i });
              }
              queue.push(
                ...(await runBatch(
                  batch.map(async ({ entry, seq }) =>
                    readCommit(
                      session,
                      await required(remote, entry.key, signal, entry.etag),
                      id,
                      seq
                    )
                  )
                ))
              );
              checkAbort(signal);
            }
          }
          etags[id] = h.etag;
          changed = true;
        }
        if (restartPull) continue;
        if (!retriedCatchup && this.missingDependency(queue, seen)) {
          retriedCatchup = true;
          catchupChanges.push(
            ...(await catchup(this, listHeads, seen, false, true, signal))
          );
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          continue;
        }
        const count = queue.length;
        const ordered = orderCommits(queue, seen);
        const foldedOrigins = trackFoldedContentOrigins(ordered, state.files);
        const folded = foldCommits(ordered, state.files);
        if (this.bulkGuard)
          await reviewBatch(
            this,
            ordered.flatMap((c) =>
              (folded.get(c) ?? []).filter((op) => op.kind === "delete")
            ),
            true,
            signal
          );
        const merged = new Set<string>();
        const pulledChanges: SyncActivityChange[] = [];
        const conflicts = new Map<string, ConflictEntry>();
        const resolvedConflicts = new Set<string>();
        const pullProgress = this.buildPullProgress(
          ordered,
          folded,
          onProgress
        );
        let seenDirty = false;
        for (const c of ordered) {
          const ops = folded.get(c) ?? [];
          if (!ops.length) {
            seen[c.deviceId] = c.seq;
            seenDirty = true;
            continue;
          }
          const applied = await applyCommit(
            this,
            { ...c, ops },
            signal,
            pullProgress,
            undefined,
            undefined,
            foldedOrigins
          );
          pulledChanges.push(...applied.changes);
          for (const p of applied.merged) merged.add(p);
          for (const id of applied.removeConflicts) {
            conflicts.delete(id);
            resolvedConflicts.add(id);
          }
          for (const record of applied.conflicts) {
            resolvedConflicts.delete(record.id);
            conflicts.set(record.id, record);
          }
          seen[c.deviceId] = c.seq;
          seenDirty = false;
          checkAbort(signal);
          await state.commit({
            files: applied.files,
            removeFiles: applied.removeFiles,
            pending: applied.pending,
            conflicts: applied.conflicts,
            removeConflicts: applied.removeConflicts,
            ...(applied.conflictInlineBytes
              ? { conflictInlineBytes: applied.conflictInlineBytes }
              : {}),
            ...(applied.scopeSkipped
              ? { scopeSkipped: applied.scopeSkipped }
              : {}),
            ...(applied.caseAliases
              ? { caseAliases: applied.caseAliases }
              : {}),
            ...(applied.attachmentState
              ? { attachmentState: applied.attachmentState }
              : {}),
            ...(applied.dirtyPaths.length
              ? { addDirtyPaths: applied.dirtyPaths }
              : {}),
            ...(applied.blamePut?.length ? { blamePut: applied.blamePut } : {}),
            ...(applied.blameDelete?.length
              ? { blameDelete: applied.blameDelete }
              : {}),
            ...(applied.blameRename?.length
              ? { blameRename: applied.blameRename }
              : {}),
            seen,
          });
          applyCommitBlameToL1(
            this,
            [],
            applied.blameDelete ?? [],
            applied.blameRename ?? []
          );
          for (const item of applied.blamePut ?? []) {
            if (item.key.startsWith("cur:")) {
              const p = item.key.slice(4);
              applyCommitBlameToL1(
                this,
                [{ path: p, record: item.value as never }],
                [],
                []
              );
            }
          }
        }
        if (seenDirty || changed) {
          checkAbort(signal);
          await state.commit({
            ...(seenDirty ? { seen } : {}),
            ...(changed ? { headEtags: etags } : {}),
          });
        }
        return {
          commits: count,
          changes: compactActivityChanges([
            ...catchupChanges,
            ...pulledChanges,
          ]),
          merged: [...merged],
          conflicts: [...conflicts.values()],
          resolvedConflicts: [...resolvedConflicts],
        };
      }
    });
  }
  private async pullFromAdmission(
    signal: AbortSignal | undefined,
    readOnly: boolean,
    permit?: { allowFreshInitMarker?: boolean; readOnlyRootLoad?: boolean },
    onProgress?: (progress: SyncProgress) => void
  ): Promise<PullReport> {
    const { remote, state, session } = this;
    const ctx = { remote, state, session };
    if (await state.getMeta(PULL_PLAN))
      await recoverPull(
        this,
        (await readAdmission(ctx, { signal })).state,
        signal
      );
    if (!readOnly && !permit?.readOnlyRootLoad) {
      try {
        await resume(
          this,
          signal,
          false,
          undefined,
          permit?.allowFreshInitMarker
            ? { allowFreshInitMarker: true }
            : undefined,
          onProgress
        );
      } catch (err) {
        if (!(err instanceof EpochFrozenError)) throw err;
      }
    }
    let adm = await readAdmission(ctx, { signal });
    let st = adm.state;
    let seen = (await state.getSeen()) ?? {};
    if (!readOnly || permit?.readOnlyRootLoad) {
      await ensureEpochRootApplied(this, signal);
      seen = (await state.getSeen()) ?? {};
    }
    for (const [d, n] of Object.entries(seen)) {
      if (!(d in st.floorSeq) && !(d in st.admittedSeq))
        throw new Error(
          `本地 seen 设备 ${d} 不在 admission frontier 中，拒绝混读`
        );
      if (n > (st.admittedSeq[d] ?? 0))
        throw new Error(
          `admission frontier 小于本地已确认 seen（${d}: ${st.admittedSeq[d] ?? 0} < ${n}），疑似回退`
        );
    }
    const ids = Object.keys({ ...st.floorSeq, ...st.admittedSeq }).sort();
    const frontierHeads: DeviceHead[] = ids.map((d) =>
      parse(DeviceHead, {
        formatVersion: 1,
        deviceId: d,
        latestSeq: st.admittedSeq[d] ?? 0,
        minRetainedSeq: (st.floorSeq[d] ?? 0) + 1,
        updatedAtMs: Date.now(),
      })
    );
    // 13-3 固定本次已消费的认证前缀快照，后续规范化不得改用可能继续增长的最新 admission 尾部
    const consumedAdmission: AdmissionState = {
      ...st,
      admittedSeq: { ...st.admittedSeq },
      floorSeq: { ...st.floorSeq },
      admittedHashes: new Map(st.admittedHashes),
      ...(st.frozenFrontier
        ? { frozenFrontier: { ...st.frozenFrontier } }
        : {}),
      ...(st.frozenCommitHashes
        ? { frozenCommitHashes: new Map(st.frozenCommitHashes) }
        : {}),
    };
    const floorGap = frontierHeads.some(
      (h) => (seen[h.deviceId] ?? 0) < h.minRetainedSeq - 1
    );
    const catchupChanges: SyncActivityChange[] = [];
    // 17-2 完整 admitted 历史与已安装的认证根直接重放，不从任意较新的快照跳过提交。
    if (floorGap) {
      catchupChanges.push(
        ...(await catchup(
          this,
          [],
          seen,
          false,
          floorGap,
          signal,
          undefined,
          {
            heads: frontierHeads,
            cursor: admissionCursorOf(st),
          },
          onProgress
        ))
      );
      seen = (await state.getSeen()) ?? {};
      st = (await readAdmission(ctx, { signal })).state;
    }
    const queue: Commit[] = [];
    for (const h of frontierHeads) {
      const d = h.deviceId;
      const from = Math.max(seen[d] ?? 0, st.floorSeq[d] ?? 0) + 1;
      const to = h.latestSeq;
      for (let start = from; start <= to; start += this.chunkWidth) {
        checkAbort(signal);
        const jobs: Promise<Commit>[] = [];
        for (let n = start; n <= to && n < start + this.chunkWidth; n++) {
          jobs.push(
            (async () => {
              const ck = commitKeyFor(d, n, session.epochId);
              const obj = await remote.get(ck, { signal });
              if (!obj) throw new Error(`Admitted commit missing: ${ck}`);
              const raw = new Uint8Array(obj.body) as Bytes;
              const expectedHash = st.admittedHashes.get(admitHashKey(d, n));
              if (!expectedHash || (await sha256(raw)) !== expectedHash)
                throw new Error(
                  `Admitted commit ciphertext hash mismatch: ${ck}`
                );
              return readCommit(session, raw, d, n);
            })()
          );
        }
        queue.push(...(await runBatch(jobs)));
        checkAbort(signal);
      }
    }
    adm = await readAdmission(ctx, { signal });
    const cursorMeta = admissionCursorOf(adm.state);
    const cursorPut = {
      mapKey: await admissionCursorMapKey(state, session),
      cursor: cursorMeta,
    };
    const count = queue.length;
    const ordered = orderCommits(queue, seen);
    const foldedOrigins = trackFoldedContentOrigins(ordered, state.files);
    const folded = foldCommits(ordered, state.files);
    const survivors = await planSurvivors(
      this,
      ordered,
      folded,
      seen,
      consumedAdmission,
      signal
    );
    if (this.bulkGuard)
      await reviewBatch(
        this,
        ordered.flatMap((c) =>
          (folded.get(c) ?? []).filter((op) => op.kind === "delete")
        ),
        true,
        signal
      );
    const merged = new Set<string>();
    const pulledChanges: SyncActivityChange[] = [];
    const conflicts = new Map<string, ConflictEntry>();
    const resolvedConflicts = new Set<string>();
    // 14-2 追踪拉取过程中真实 held 路径集合，marker 与首次 seen 推进同事务持久化
    const retainedPaths = await getRetainedUnrecoveredPaths(state);
    const conflictState = new Map(
      [...state.conflicts.values()].map((entry) => [entry.id, entry])
    );
    const currentHeldPaths = () => {
      const held = new Set<string>();
      for (const entry of conflictState.values())
        if (entry.mode === "local-held") held.add(entry.path);
      for (const p of retainedPaths) held.add(p);
      return held;
    };
    const pendingMarker = (held: Set<string>) => ({
      frontier: { ...consumedAdmission.admittedSeq },
      paths: [...held].sort(),
    });
    const pullProgress = this.buildPullProgress(ordered, folded, onProgress);
    for (const c of ordered) {
      const ops = folded.get(c) ?? [];
      const rows = survivors.restorations.get(c);
      const groups = survivors.conflicts.get(c);
      if (!ops.length && !rows && !groups) {
        seen[c.deviceId] = c.seq;
        continue;
      }
      const writes = permit?.allowFreshInitMarker
        ? undefined
        : new PullWrites(this, consumedAdmission.admittedSeq, c);
      const applied = await applyCommit(
        this,
        { ...c, ops },
        signal,
        pullProgress,
        undefined,
        writes?.disk,
        foldedOrigins
      );
      if (rows)
        await applySurvivors(
          this,
          rows,
          writes?.disk,
          applied,
          currentHeldPaths(),
          signal
        );
      if (groups)
        await reconcileLiveVersions(
          this,
          groups,
          applied,
          currentHeldPaths(),
          writes?.disk
        );
      pulledChanges.push(...applied.changes);
      for (const p of applied.merged) merged.add(p);
      for (const id of applied.removeConflicts) {
        conflicts.delete(id);
        resolvedConflicts.add(id);
        conflictState.delete(id);
      }
      for (const record of applied.conflicts) {
        resolvedConflicts.delete(record.id);
        conflicts.set(record.id, record);
        conflictState.set(record.id, record);
      }
      seen[c.deviceId] = c.seq;
      const heldNow = currentHeldPaths();
      checkAbort(signal);
      const commitBatch: Parameters<StateStore["commit"]>[0] = {
        files: applied.files,
        removeFiles: applied.removeFiles,
        pending: applied.pending,
        conflicts: applied.conflicts,
        removeConflicts: applied.removeConflicts,
        ...(applied.conflictInlineBytes
          ? { conflictInlineBytes: applied.conflictInlineBytes }
          : {}),
        ...(applied.scopeSkipped ? { scopeSkipped: applied.scopeSkipped } : {}),
        ...(applied.caseAliases ? { caseAliases: applied.caseAliases } : {}),
        ...(applied.attachmentState
          ? { attachmentState: applied.attachmentState }
          : {}),
        ...(applied.dirtyPaths.length
          ? { addDirtyPaths: applied.dirtyPaths }
          : {}),
        ...(applied.blamePut?.length ? { blamePut: applied.blamePut } : {}),
        ...(applied.blameDelete?.length
          ? { blameDelete: applied.blameDelete }
          : {}),
        ...(applied.blameRename?.length
          ? { blameRename: applied.blameRename }
          : {}),
        seen: { ...seen },
        admissionCursorPut: cursorPut,
        metaPut: {
          admissionEnabled: true,
          ...(heldNow.size
            ? { [HELD_CANONICAL_PENDING_META_KEY]: pendingMarker(heldNow) }
            : {}),
        },
      };
      if (writes) await writes.commit(commitBatch, signal);
      else await state.commit(commitBatch);
      applyCommitBlameToL1(
        this,
        [],
        applied.blameDelete ?? [],
        applied.blameRename ?? []
      );
      for (const item of applied.blamePut ?? []) {
        if (item.key.startsWith("cur:")) {
          applyCommitBlameToL1(
            this,
            [{ path: item.key.slice(4), record: item.value as never }],
            [],
            []
          );
        }
      }
      for (const p of await getRetainedUnrecoveredPaths(state))
        retainedPaths.add(p);
    }
    const heldPaths = new Set<string>();
    for (const c of state.conflicts.values())
      if (c.mode === "local-held") heldPaths.add(c.path);
    for (const p of await getRetainedUnrecoveredPaths(state)) heldPaths.add(p);
    // 14-2 冻结前缀仍可完成规范化：不得因暂不可规范化而删除 marker
    const needNormalize = heldPaths.size > 0;
    const hadMarker =
      (await state.getMeta<unknown>(HELD_CANONICAL_PENDING_META_KEY)) != null;
    checkAbort(signal);
    // 13-3 seen 与待规范化标记同事务落账，规范化完成前不得宣称逻辑基线就绪
    await state.commit({
      seen: { ...seen },
      admissionCursorPut: cursorPut,
      metaPut: {
        admissionEnabled: true,
        ...(needNormalize
          ? { [HELD_CANONICAL_PENDING_META_KEY]: pendingMarker(heldPaths) }
          : {}),
      },
      ...(!needNormalize && hadMarker
        ? { metaDelete: [HELD_CANONICAL_PENDING_META_KEY] }
        : {}),
    });
    // 13-3/14-2 held 路径逻辑基线只取本次已消费认证前缀的确定性折叠结果，冻结前沿同样按已认证固定前缀归约
    if (needNormalize) {
      const tree = await loadEpochTreeAtFrontier({
        remote,
        state,
        session,
        ...(signal ? { signal } : {}),
        admissionState: consumedAdmission,
        allowFrozen: true,
      });
      const covered = Object.entries(tree.frontier).every(
        ([d, n]) => (seen[d] ?? 0) >= n
      );
      if (!covered)
        throw new Error(
          "已消费的认证前缀尚未完整落账，held 逻辑基线规范化未完成，请重试拉取"
        );
      const files: {
        path: string;
        blob: BlobRef;
        mtimeMs: number;
        lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
      }[] = [];
      const removeFiles: string[] = [];
      for (const p of heldPaths) {
        const canonical = tree.files.get(p);
        const current = state.files.get(p);
        if (!canonical) {
          if (current) removeFiles.push(p);
        } else if (!sameLogicalRow(current, canonical)) {
          files.push({
            path: canonical.path,
            blob: canonical.blob,
            mtimeMs: canonical.mtimeMs,
            lastCommit: { ...canonical.lastCommit },
          });
        }
      }
      await state.commit({
        ...(files.length ? { files } : {}),
        ...(removeFiles.length ? { removeFiles } : {}),
        metaDelete: [HELD_CANONICAL_PENDING_META_KEY],
      });
    }
    return {
      commits: count,
      changes: compactActivityChanges([...catchupChanges, ...pulledChanges]),
      merged: [...merged],
      conflicts: [...conflicts.values()],
      resolvedConflicts: [...resolvedConflicts],
    };
  }
  private async verifyCommitChain(
    startSeq: number,
    endSeq: number,
    signal?: AbortSignal
  ) {
    if (endSeq <= startSeq) return;
    const { remote, session } = this;
    const id = this.deviceId;
    const list = await remote.list(commits(id, session.epochId), {
      signal,
      startAfter: commitKey(id, startSeq, session.epochId),
    });
    if (list.length < endSeq - startSeq) throw new Error("远端提交序列不完整");
    for (let start = startSeq + 1; start <= endSeq; start += this.chunkWidth) {
      checkAbort(signal);
      const batch: { entry: (typeof list)[number]; seq: number }[] = [];
      for (
        let seq = start;
        seq <= endSeq && seq < start + this.chunkWidth;
        seq++
      ) {
        const entry = list[seq - startSeq - 1];
        if (entry?.key !== commitKey(id, seq, session.epochId))
          throw new Error("远端提交序列不连续");
        batch.push({ entry, seq });
      }
      await runBatch(
        batch.map(async ({ entry, seq }) =>
          readCommit(
            session,
            await required(remote, entry.key, signal, entry.etag),
            id,
            seq
          )
        )
      );
      checkAbort(signal);
    }
  }
  async precheckHeadRollbacks(signal?: AbortSignal): Promise<HeadRef[]> {
    const { state } = this;
    if (!this.writeBlockedReason) await this.ensureOssMigrated(signal);
    let seen = (await state.getSeen()) ?? {};
    let etags = (await state.getHeadEtags()) ?? {};
    for (let round = 0; round < 4; round++) {
      const listHeads = await listHeadRefs(this, {
        signal,
        legacy: this.headLegacy(!!this.writeBlockedReason),
      });
      const changedHeads = listHeads.filter(
        (ref) => etags[ref.deviceId] !== ref.etag
      );
      const fetched = await readHeads(this, changedHeads, signal);
      if (
        await this.checkHeadRollbacks(listHeads, fetched, seen, etags, signal)
      ) {
        seen = (await state.getSeen()) ?? {};
        etags = (await state.getHeadEtags()) ?? {};
        continue;
      }
      return listHeads;
    }
    throw new Error("同步游标回退：远端 Head 持续变化，稍后自动重试");
  }
  private async checkHeadRollbacks(
    listHeads: HeadRef[],
    fetched: ReadHead[],
    seen: Record<string, number>,
    etags: Record<string, string>,
    signal?: AbortSignal
  ) {
    for (const ref of listHeads) {
      const id = ref.deviceId;
      if (etags[id] === ref.etag) continue;
      const h =
        fetched.find((x) => x.head.deviceId === id) ??
        (await readHeads(this, [ref], signal))[0];
      if (h.head.deviceId !== id) throw new Error("Invalid head identity");
      const current = seen[id] ?? 0;
      if (current <= h.head.latestSeq) continue;
      if (id !== this.deviceId) {
        throw new RemoteHeadRollback(id, current, h.head.latestSeq, false);
      }
      const healed = await this.healOwnHeadRollback(h.head, current, signal);
      if (!healed.restart) etags[id] = healed.etag;
      return true;
    }
    return false;
  }
  private async healOwnHeadRollback(
    observed: DeviceHead,
    targetSeq: number,
    signal?: AbortSignal
  ): Promise<{ restart: true } | { restart: false; etag: string }> {
    if (this.writeBlockedReason)
      throw new Error(
        `同步游标回退：当前为只读模式，无法自动修复本机 Head（${this.writeBlockedReason}）`
      );
    const { remote, state, session } = this;
    try {
      const persisted = await state.deviceId();
      if (persisted !== this.deviceId)
        throw new Error("本机设备身份与持久化记录不一致，拒绝自动修复");
      const metaVaultId =
        session.protocolVersion === 2 || (await hasV2Genesis(remote, signal))
          ? (
              await verifyV2WithCachedKeys({
                remote,
                state,
                keys: session.keys,
                signal,
              })
            ).vaultId
          : (await readEffectiveVaultMeta(remote, signal)).meta.vaultId;
      if (metaVaultId !== session.vaultId)
        throw new Error("仓库标识不一致，拒绝自动修复");
      const key = headKey(this.deviceId, session.epochId);
      const useLog = supportsHeadLog(remote);
      const readFresh = async (): Promise<{
        head: DeviceHead;
        etag: string;
      } | null> => {
        if (useLog) {
          const refs = await listHeadRefs(this, { signal });
          const own = refs.find(
            (ref) => ref.deviceId === this.deviceId && !ref.legacy
          );
          if (!own) throw new Error("缺少本机 Head 日志，拒绝自动重建旧身份");
          const fresh = await readHeadLog(this, own, signal);
          if (fresh.head.deviceId !== this.deviceId)
            throw new Error("远端 Head 身份不一致，拒绝自动修复");
          if (fresh.head.status === "retired")
            throw new Error("本机设备已被标记遗失或淘汰，拒绝重建旧身份");
          return { head: fresh.head, etag: fresh.etag };
        }
        const obj = await remote.get(key, { signal });
        if (!obj) return null;
        const head = parse(
          DeviceHead,
          JSON.parse(decode(new Uint8Array(obj.body)))
        );
        if (head.deviceId !== this.deviceId)
          throw new Error("远端 Head 身份不一致，拒绝自动修复");
        if (head.status === "retired")
          throw new Error("本机设备已被标记遗失或淘汰，拒绝自动重建旧身份");
        return { head, etag: obj.etag };
      };
      const assertActive = async () => {
        if (await readDeviceRetirement(this, this.deviceId, signal))
          throw new Error("本机设备已被标记遗失或淘汰，拒绝自动重建旧身份");
        const floor = await archiveFloor(this, signal);
        if ((floor[this.deviceId] ?? 0) > 0)
          throw new Error("本机设备记录已归档，拒绝自动重建旧身份");
      };
      const settled = (head: DeviceHead) =>
        head.latestSeq >= targetSeq || head.latestSeq > observed.latestSeq;
      await assertActive();
      let replans = 0;
      for (let attempt = 0; attempt < 3; ) {
        const before = await readFresh();
        if (!before)
          throw new Error("本机远端 Head 已缺失，拒绝自动重建旧身份");
        if (settled(before.head)) return { restart: true };
        await assertActive();
        await this.verifyCommitChain(before.head.latestSeq, targetSeq, signal);
        const after = await readFresh();
        if (!after) throw new Error("本机远端 Head 已缺失，拒绝自动重建旧身份");
        if (settled(after.head)) return { restart: true };
        await assertActive();
        if (
          after.etag !== before.etag ||
          after.head.latestSeq !== before.head.latestSeq
        ) {
          if (++replans > 3)
            throw new Error("远端 Head 持续变化，稍后自动重试");
          continue;
        }
        const minRetainedSeq = Math.max(
          after.head.minRetainedSeq,
          observed.minRetainedSeq
        );
        if (useLog) {
          const head = parse(DeviceHead, {
            ...after.head,
            latestSeq: targetSeq,
            minRetainedSeq,
            updatedAtMs: Date.now(),
          });
          let outcome: Awaited<ReturnType<typeof appendHeadLog>>;
          try {
            outcome = await appendHeadLog(
              this,
              this.deviceId,
              { head, kind: "heal", opId: randomUUID() },
              { signal }
            );
          } catch (err) {
            if (signal?.aborted) throw err;
            if (
              err instanceof Error &&
              err.message === "远端 Head 领先于 Outbox（同一设备存在并发实例）"
            )
              return { restart: true };
            if (isAppendPositionConflict(err)) {
              attempt++;
              continue;
            }
            throw err;
          }
          if (outcome.status === "conflict") return { restart: true };
          const confirmed = await readHeadLog(this, outcome.ref, signal);
          if (
            confirmed.head.deviceId !== this.deviceId ||
            confirmed.head.latestSeq < targetSeq ||
            confirmed.head.minRetainedSeq < minRetainedSeq
          )
            throw new Error("修复后回读校验失败");
          return { restart: false, etag: confirmed.etag };
        }
        let writtenEtag: string;
        try {
          const written = await remote.put(
            key,
            headBytes(this.deviceId, targetSeq, minRetainedSeq),
            "application/json",
            {
              signal,
              ...(remote.supportsPutIfMatch === false
                ? {}
                : { ifMatch: after.etag }),
            }
          );
          writtenEtag = written.etag;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (err instanceof RemoteError && [409, 412].includes(err.status)) {
            attempt++;
            continue;
          }
          throw err;
        }
        const confirmed = await remote.get(key, { signal });
        if (!confirmed) throw new Error("修复后回读 Head 失败");
        const head = parse(
          DeviceHead,
          JSON.parse(decode(new Uint8Array(confirmed.body)))
        );
        if (
          head.deviceId !== this.deviceId ||
          head.latestSeq < targetSeq ||
          head.minRetainedSeq < minRetainedSeq
        )
          throw new Error("修复后回读校验失败");
        if (
          remote.supportsPutIfMatch === false &&
          confirmed.etag !== writtenEtag
        )
          throw new Error("修复后回读校验失败（Head 已被其他请求改写）");
        return { restart: false, etag: confirmed.etag };
      }
      throw new Error("修复请求冲突，稍后自动重试");
    } catch (err) {
      if (signal?.aborted) throw err;
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.startsWith("同步游标回退：")) throw err;
      throw new Error(`同步游标回退：无法验证或写入修复链路（${raw}）`);
    }
  }
  private missingDependency(queue: Commit[], seen: Record<string, number>) {
    const have = new Map<string, Set<number>>();
    for (const c of queue) {
      const set = have.get(c.deviceId) ?? new Set<number>();
      set.add(c.seq);
      have.set(c.deviceId, set);
    }
    for (const c of queue) {
      for (const [d, n] of Object.entries(c.seen)) {
        const base = seen[d] ?? 0;
        if (n <= base) continue;
        const set = have.get(d);
        if (!set) return true;
        for (let i = base + 1; i <= n; i++) if (!set.has(i)) return true;
      }
    }
    return false;
  }
}
