import type { SyncActivityChange } from "../core/activity";
import {
  type AttachmentEntryStatus,
  cloneAttachmentState,
} from "../core/attachments";
import {
  decodeFileBlame,
  extractFileBlame,
  isBlameTextPath,
  makeMergedOrigin,
} from "../core/blame";
import { runBatch } from "../core/concurrency";
import { normalizeSyncPath } from "../core/path";
import type { SpeedMeter, SyncProgress } from "../core/progress";
import type {
  BlobRef,
  Commit,
  ConflictEntry,
  ConflictVersion,
  Op,
} from "../core/schema";
import { compareStamp, versionCovered } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, randomUUID, sha256, utf8 } from "../crypto/bytes";
import {
  type BlameStagedRecord,
  type BlameTxOp,
  blameCurKey,
  blameStagedKey,
  type CaseAliasEntry,
  type ConflictInlineBytes,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import {
  buildStagedBlameRecord,
  isRecordLineBlameEnabled,
  resolveLocalOriginsForMerge,
  resolveMergedOrigins,
} from "./blame";
import {
  caseCollision,
  mergeTextWithProvenance,
  shortConflictPath,
} from "./conflict-resolver";
import { conflictId, supersededConflicts } from "./conflicts";
import type { Disk, SyncEngine } from "./engine";
import {
  assertUniqueAliasPhysicalOwnership,
  getRetainedUnrecoveredPaths,
} from "./epoch-join-guard";
import { journalDisk } from "./epoch-materialization";
import type { FoldedOpOrigin } from "./fold";
import { deleteApplies } from "./logical-reduce";
import { PhysicalOwnershipTable } from "./physical-ownership";
import { blobId, blobKey, paths, required, updates } from "./protocol";

export interface PullReport {
  commits: number;
  changes: SyncActivityChange[];
  merged: string[];
  conflicts: ConflictEntry[];
  resolvedConflicts: string[];
}
export interface PullProgressTracker {
  doneFiles: number;
  totalFiles: number;
  doneBytes: number;
  totalBytes: number;
  meter: SpeedMeter;
  emit: (progress: SyncProgress) => void;
}
type Pending = { opId: string; op: Op; retries: number; createdAtMs: number };
function numbered(path: string, n: number | string) {
  const dot = path.lastIndexOf(".");
  const pos = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return `${path.slice(0, pos)}-${n}${path.slice(pos)}`;
}
async function cacheMd(
  engine: SyncEngine,
  path: string,
  blob: BlobRef,
  bytes: Bytes
) {
  if (!path.toLowerCase().endsWith(".md") || blob.kind !== "single") return;
  try {
    await engine.state.cacheText(path, blob.blobId, decode(bytes));
  } catch {}
}
export async function applyCommit(
  engine: SyncEngine,
  c: Commit,
  signal?: AbortSignal,
  progress?: PullProgressTracker,
  scope?: {
    exact?: boolean;
    skipped: Awaited<ReturnType<SyncEngine["state"]["getScopeSkipped"]>>;
    caseAliases?: Awaited<ReturnType<SyncEngine["state"]["getCaseAliases"]>>;
    attachments: Awaited<ReturnType<SyncEngine["state"]["getAttachmentState"]>>;
  },
  staged?: Disk,
  foldedOrigins?: ReadonlyMap<string, FoldedOpOrigin>
) {
  const { state, remote, session } = engine;
  const disk = staged ?? (await journalDisk(state, session, engine.disk, c));
  const scopeIgnored = (path: string) => disk.ignored?.(path) === true;
  const scopeExceeds = (size: number, path: string) =>
    disk.exceedsLimit?.(size, path) === true;
  const readDisk = (path: string) =>
    scopeIgnored(path) ? Promise.resolve(null) : disk.read?.(path);
  const oversizedLocal = async (path: string) => {
    const size = await disk.size?.(path);
    return size !== null && size !== undefined && scopeExceeds(size, path);
  };
  const skipped = new Map(
    Object.entries(scope?.skipped ?? (await state.getScopeSkipped()))
  );
  let skippedDirty = false;
  const caseAliases = new Map<string, CaseAliasEntry>(
    Object.entries(scope?.caseAliases ?? (await state.getCaseAliases()))
  );
  let caseAliasesDirty = false;
  const retainedPaths = await getRetainedUnrecoveredPaths(state);
  const ownershipTable = PhysicalOwnershipTable.build({
    caseAliases: Object.fromEntries(caseAliases),
    protectedPaths: [
      ...retainedPaths,
      ...[...state.conflicts.values()]
        .filter((entry) => entry.mode === "local-held")
        .map((entry) => entry.path),
    ],
  });
  const attachmentState = cloneAttachmentState(
    scope?.attachments ?? (await state.getAttachmentState())
  );
  let attachmentDirty = false;
  const setAttachmentEntry = (
    path: string,
    status: AttachmentEntryStatus,
    blob: { plainSha256: string; plainSize: number }
  ) => {
    const prev = attachmentState.entries[path];
    if (
      prev &&
      prev.status === status &&
      prev.plainSha256 === blob.plainSha256 &&
      prev.plainSize === blob.plainSize
    )
      return;
    attachmentState.entries[path] = {
      status,
      plainSha256: blob.plainSha256,
      plainSize: blob.plainSize,
      updatedAtMs: Date.now(),
    };
    attachmentDirty = true;
  };
  const clearAttachmentEntry = (path: string) => {
    if (path in attachmentState.entries) {
      delete attachmentState.entries[path];
      attachmentDirty = true;
    }
  };
  const recordSkip = (
    path: string,
    materializedSha256: string | null,
    kind: "put" | "delete" | "rename-source" | "rename-target",
    target?: string
  ) => {
    const previous = skipped.get(path);
    skipped.set(path, {
      materializedSha256: previous?.materializedSha256 ?? materializedSha256,
      kind,
      ...(target ? { target } : {}),
    });
    skippedDirty = true;
  };
  const setCaseAlias = (
    loserPath: string,
    localPath: string,
    materializedSha256: string | null
  ) => {
    caseAliases.set(loserPath, { localPath, materializedSha256 });
    caseAliasesDirty = true;
    ownershipTable.setLogicalPhys(loserPath, localPath);
  };
  const clearCaseAlias = (p: string) => {
    if (caseAliases.delete(p)) {
      caseAliasesDirty = true;
      ownershipTable.clearLogicalPhys(p);
    }
  };
  const getCaseAlias = (p: string): CaseAliasEntry | null =>
    caseAliases.get(p) ?? null;
  const findAliasOwnerByLocalFold = (
    targetPath: string,
    excludeLogicalPath?: string
  ): { logicalPath: string; entry: CaseAliasEntry } | null => {
    const targetFold = normalizeSyncPath(targetPath).foldPath;
    for (const [lp, entry] of caseAliases) {
      if (lp === excludeLogicalPath) continue;
      if (normalizeSyncPath(entry.localPath).foldPath === targetFold) {
        return { logicalPath: lp, entry };
      }
    }
    return null;
  };
  const clearSkipped = (path: string) => {
    if (skipped.delete(path)) skippedDirty = true;
  };
  const accepted: Op[] = [];
  const changes: SyncActivityChange[] = [];
  const acceptApplied = (op: Op) => {
    for (const p of paths(op)) clearSkipped(p);
    accepted.push(op);
  };
  const pending: Pending[] = [];
  const mergedPaths = new Set<string>();
  const dirtyPaths = new Set<string>();
  const stagedBlameByPath = new Map<string, BlameStagedRecord>();
  const blameOps: BlameTxOp[] = [];
  const canPush = !engine.writeBlockedReason;
  const conflicts = new Map<string, ConflictEntry>();
  const conflictInlineBytes: Record<string, ConflictInlineBytes> = {};
  const removeConflicts = new Set<string>();
  const load = (blob: BlobRef, path?: string) => {
    const chunkTotal = blob.kind === "chunked" ? blob.chunkCount : 1;
    if (progress && path) {
      const sample = progress.meter.sample(
        progress.doneBytes,
        progress.totalBytes
      );
      progress.emit({
        phase: "pull",
        transferState: "transferring",
        done: progress.doneFiles,
        total: progress.totalFiles,
        bytesDone: progress.doneBytes,
        bytesTotal: progress.totalBytes,
        currentFile: path,
        chunkDone: 0,
        chunkTotal,
        ...sample,
      });
    }
    return unpackFile(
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
      engine.chunkWidth,
      session.epochId,
      progress && path
        ? (bp) => {
            const bytesDone = progress.doneBytes + bp.bytesDone;
            const sample = progress.meter.sample(
              bytesDone,
              progress.totalBytes
            );
            progress.emit({
              phase: "pull",
              transferState: "transferring",
              done: progress.doneFiles,
              total: progress.totalFiles,
              bytesDone,
              bytesTotal: progress.totalBytes,
              currentFile: path,
              chunkDone: bp.chunkDone,
              chunkTotal: bp.chunkTotal,
              ...sample,
            });
          }
        : undefined
    );
  };
  const finishDownloadProgress = (blob: BlobRef, path: string) => {
    if (!progress) return;
    progress.doneFiles = Math.min(progress.totalFiles, progress.doneFiles + 1);
    progress.doneBytes = Math.min(
      progress.totalBytes,
      progress.doneBytes + blob.plainSize
    );
    const sample = progress.meter.sample(
      progress.doneBytes,
      progress.totalBytes
    );
    progress.emit({
      phase: "pull",
      transferState: "transferring",
      done: progress.doneFiles,
      total: progress.totalFiles,
      bytesDone: progress.doneBytes,
      bytesTotal: progress.totalBytes,
      currentFile: path,
      chunkDone: blob.kind === "chunked" ? blob.chunkCount : 1,
      chunkTotal: blob.kind === "chunked" ? blob.chunkCount : 1,
      ...sample,
    });
  };
  function recordConflict(entry: ConflictEntry) {
    removeConflicts.delete(entry.id);
    conflicts.set(entry.id, entry);
  }
  function clearSuperseded(path: string, diskDigest?: string | null) {
    const existing = [...state.conflicts.values(), ...conflicts.values()];
    for (const id of supersededConflicts(existing, path, c, diskDigest)) {
      conflicts.delete(id);
      delete conflictInlineBytes[id];
      removeConflicts.add(id);
    }
  }
  async function available(path: string) {
    for (let n = 0; n < 1000; n++) {
      const name = n === 0 ? path : numbered(path, n);
      const fold = normalizeSyncPath(name).foldPath;
      if (
        !ownershipTable.isReserved(name) &&
        !state.files.has(name) &&
        !state.findByFoldPath(fold) &&
        !pending.some((row) =>
          paths(row.op).some((p) => normalizeSyncPath(p).foldPath === fold)
        ) &&
        !accepted.some((op) =>
          paths(op).some((p) => normalizeSyncPath(p).foldPath === fold)
        ) &&
        !(await disk.read?.(name))
      )
        return name;
    }
    throw new Error("Conflict copy exists");
  }
  function queueRename(from: string, to: string, baseBlob: BlobRef) {
    pending.push({
      opId: randomUUID(),
      op: { kind: "rename", from, to, baseBlob },
      retries: 0,
      createdAtMs: Date.now(),
    });
  }
  // 15 统一大小写碰撞落败侧契约：双端均记录正式 case-collision 别名与已物化摘要，
  // 持续保护本地副本编辑直至远端实际改名确认；可写端同步持久化 rename 待办。
  function recordCaseCollisionLoser(
    loserPath: string,
    conflictPath: string,
    loserBlob: BlobRef | undefined
  ) {
    setCaseAlias(loserPath, conflictPath, loserBlob?.plainSha256 ?? null);
    if (canPush && loserBlob) {
      queueRename(loserPath, conflictPath, loserBlob);
    }
  }
  async function recordLocalHeldCaseCopy(
    localPath: string,
    kind: ConflictEntry["kind"],
    copyActual: { data: Bytes; mtimeMs: number },
    copyDigest: string,
    otherVer: ConflictVersion,
    baseBlob?: BlobRef
  ) {
    clearSuperseded(localPath, copyDigest);
    const entry: ConflictEntry = {
      id: conflictId(localPath, c.deviceId, kind),
      path: localPath,
      kind,
      mode: "local-held",
      ...(baseBlob ? { baseBlob } : {}),
      current: {
        deviceId: engine.deviceId,
        createdAtMs: copyActual.mtimeMs,
        plainSha256: copyDigest,
        plainSize: copyActual.data.length,
      },
      other: otherVer,
      detectedAtMs: Date.now(),
    };
    conflictInlineBytes[entry.id] = {
      ...conflictInlineBytes[entry.id],
      current: copyActual.data,
    };
    recordConflict(entry);
    if (!staged)
      await state.commit({
        conflicts: [entry],
        conflictInlineBytes: {
          [entry.id]: { current: copyActual.data },
        },
      });
    dirtyPaths.add(localPath);
  }
  const commitSeq = c.seq > 0 ? { seq: c.seq } : {};
  const prefetched = new Map<Op, Bytes>();
  for (const [index, op] of c.ops.entries()) {
    if (index % 16 === 0 && disk.size) {
      prefetched.clear();
      let remaining = engine.chunkWidth * 1024 * 1024;
      const batch: Extract<Op, { kind: "put" }>[] = [];
      for (const candidate of c.ops.slice(index, index + 16)) {
        if (
          candidate.kind !== "put" ||
          candidate.blob.kind !== "single" ||
          candidate.blob.plainSize > remaining ||
          candidate.path.startsWith(".") ||
          caseAliases.has(candidate.path) ||
          findAliasOwnerByLocalFold(candidate.path, candidate.path) !== null ||
          retainedPaths.has(candidate.path) ||
          scopeIgnored(candidate.path) ||
          attachmentState.entries[candidate.path]?.status === "evicted" ||
          scopeExceeds(candidate.blob.plainSize, candidate.path) ||
          (await disk.size(candidate.path)) !== null
        )
          continue;
        remaining -= candidate.blob.plainSize;
        batch.push(candidate);
      }
      checkAbort(signal);
      await runBatch(
        batch.map(async (item) => {
          prefetched.set(item, await load(item.blob, item.path));
        })
      );
    }
    const touched = paths(op);
    if (
      !disk.ignored &&
      touched.some((p) => p.toLowerCase().split("/")[0] === ".obsidian")
    )
      throw new Error("Protected local path");
    const path = touched[0];
    const prior = state.files.get(path);
    if (op.kind === "delete" && !deleteApplies(prior, op.baseBlob, c)) continue;
    // 16-4 大小写碰撞落败侧的物理路径所有权先于所有范围/超限/跳过分支解析，
    // 严禁按逻辑路径读/删磁盘而误伤同 fold 胜方；且仅在远端真实 delete/rename 后才注销别名。
    const alias = getCaseAlias(path);
    if (alias) {
      const expectedMatSha =
        alias.materializedSha256 ?? prior?.blob.plainSha256 ?? null;
      if (op.kind === "put") {
        if (scopeIgnored(path)) {
          recordSkip(
            path,
            skipped.get(path)?.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "put"
          );
          accepted.push(op);
          continue;
        }
        if (attachmentState.entries[path]?.status === "evicted") {
          setAttachmentEntry(path, "evicted", op.blob);
          recordSkip(
            path,
            skipped.get(path)?.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "put"
          );
          accepted.push(op);
          continue;
        }
        if (scopeExceeds(op.blob.plainSize, path)) {
          setAttachmentEntry(path, "cloud-only", op.blob);
          recordSkip(
            path,
            skipped.get(path)?.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "put"
          );
          accepted.push(op);
          continue;
        }
        if (retainedPaths.has(path) || retainedPaths.has(alias.localPath)) {
          acceptApplied(op);
          continue;
        }
        if (
          scopeIgnored(alias.localPath) ||
          (await oversizedLocal(alias.localPath))
        ) {
          recordSkip(
            path,
            skipped.get(path)?.materializedSha256 ??
              alias.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "put"
          );
          accepted.push(op);
          continue;
        }
        const copyActual = await readDisk(alias.localPath);
        const copyDigest = copyActual ? await sha256(copyActual.data) : null;
        if (copyActual && copyDigest === op.blob.plainSha256) {
          await cacheMd(engine, alias.localPath, op.blob, copyActual.data);
          setCaseAlias(path, alias.localPath, op.blob.plainSha256);
          clearSuperseded(alias.localPath, copyDigest);
          clearSkipped(path);
          accepted.push(op);
          continue;
        }
        if (
          !copyActual &&
          expectedMatSha !== null &&
          op.blob.plainSha256 === expectedMatSha
        ) {
          dirtyPaths.add(alias.localPath);
          accepted.push(op);
          continue;
        }
        const incoming = prefetched.get(op) ?? (await load(op.blob, path));
        finishDownloadProgress(op.blob, path);
        checkAbort(signal);
        const localModified =
          copyActual != null &&
          (expectedMatSha === null || copyDigest !== expectedMatSha);
        if (localModified && copyActual) {
          await cacheMd(engine, alias.localPath, op.blob, incoming);
          await recordLocalHeldCaseCopy(
            alias.localPath,
            "edit",
            copyActual,
            copyDigest!,
            {
              blob: op.blob,
              deviceId: c.deviceId,
              ...commitSeq,
              createdAtMs: c.createdAtMs,
              plainSha256: op.blob.plainSha256,
              plainSize: op.blob.plainSize,
            },
            op.baseBlob ?? prior?.blob
          );
          accepted.push(op);
          continue;
        }
        await disk.apply(
          { ...op, path: alias.localPath },
          incoming,
          copyActual ? expectedMatSha : null
        );
        await cacheMd(engine, alias.localPath, op.blob, incoming);
        changes.push({
          direction: "pull",
          action: copyActual ? "update" : "create",
          path: alias.localPath,
        });
        setCaseAlias(path, alias.localPath, op.blob.plainSha256);
        clearSkipped(path);
        clearSuperseded(alias.localPath, op.blob.plainSha256);
        accepted.push(op);
        continue;
      }
      if (op.kind === "delete") {
        clearAttachmentEntry(path);
        clearAttachmentEntry(alias.localPath);
        if (
          !retainedPaths.has(path) &&
          !retainedPaths.has(alias.localPath) &&
          !scopeIgnored(alias.localPath) &&
          !(await oversizedLocal(alias.localPath))
        ) {
          const copyActual = await readDisk(alias.localPath);
          const copyDigest = copyActual ? await sha256(copyActual.data) : null;
          const localModified =
            copyActual != null &&
            (expectedMatSha === null || copyDigest !== expectedMatSha);
          if (localModified && copyActual) {
            await recordLocalHeldCaseCopy(
              alias.localPath,
              "edit",
              copyActual,
              copyDigest!,
              {
                ...(prior ? { blob: prior.blob } : {}),
                deviceId: c.deviceId,
                ...commitSeq,
                createdAtMs: c.createdAtMs,
                plainSha256:
                  prior?.blob.plainSha256 ??
                  op.baseBlob?.plainSha256 ??
                  expectedMatSha ??
                  "",
                plainSize: prior?.blob.plainSize ?? op.baseBlob?.plainSize ?? 0,
              },
              op.baseBlob ?? prior?.blob
            );
          } else if (copyActual) {
            await disk.apply(
              { kind: "delete", path: alias.localPath, baseBlob: prior?.blob },
              undefined,
              expectedMatSha
            );
            changes.push({
              direction: "pull",
              action: "delete",
              path: alias.localPath,
            });
            clearSuperseded(alias.localPath, null);
          }
        }
        clearCaseAlias(path);
        clearSuperseded(path, null);
        acceptApplied(op);
        continue;
      }
      // op.kind === "rename"
      const base = op.baseBlob ?? prior?.blob;
      const fromEntry = attachmentState.entries[op.from];
      const remoteVer: ConflictVersion = {
        ...(base ? { blob: base } : {}),
        deviceId: c.deviceId,
        ...commitSeq,
        createdAtMs: c.createdAtMs,
        plainSha256: base?.plainSha256 ?? prior?.blob.plainSha256 ?? "",
        plainSize: base?.plainSize ?? prior?.blob.plainSize ?? 0,
      };
      const targetSkipped =
        scopeIgnored(op.to) ||
        (!!base && scopeExceeds(base.plainSize, op.to)) ||
        (!scopeIgnored(op.to) && (await oversizedLocal(op.to)));
      if (targetSkipped) {
        if (!scopeIgnored(op.to) && base) {
          setAttachmentEntry(
            op.to,
            fromEntry?.status === "evicted" ? "evicted" : "cloud-only",
            base
          );
        }
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(alias.localPath);
        if (
          !retainedPaths.has(op.from) &&
          !retainedPaths.has(alias.localPath) &&
          !scopeIgnored(alias.localPath) &&
          !(await oversizedLocal(alias.localPath))
        ) {
          const copyActual = await readDisk(alias.localPath);
          const copyDigest = copyActual ? await sha256(copyActual.data) : null;
          const localModified =
            copyActual != null &&
            (expectedMatSha === null || copyDigest !== expectedMatSha);
          if (localModified && copyActual) {
            await recordLocalHeldCaseCopy(
              alias.localPath,
              "rename-source",
              copyActual,
              copyDigest!,
              remoteVer,
              base ?? prior?.blob
            );
          } else if (copyActual) {
            await disk.apply(
              { kind: "delete", path: alias.localPath, baseBlob: prior?.blob },
              undefined,
              expectedMatSha
            );
            changes.push({
              direction: "pull",
              action: "delete",
              path: alias.localPath,
            });
            clearSuperseded(alias.localPath, null);
          }
        }
        clearSkipped(op.from);
        recordSkip(
          op.to,
          skipped.get(op.to)?.materializedSha256 ??
            base?.plainSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-target"
        );
        clearCaseAlias(op.from);
        accepted.push(op);
        continue;
      }
      if (
        retainedPaths.has(op.from) ||
        retainedPaths.has(op.to) ||
        retainedPaths.has(alias.localPath)
      ) {
        if (
          retainedPaths.has(op.to) &&
          !retainedPaths.has(op.from) &&
          !retainedPaths.has(alias.localPath) &&
          !scopeIgnored(alias.localPath) &&
          !(await oversizedLocal(alias.localPath))
        ) {
          const copyActual = await readDisk(alias.localPath);
          const copyDigest = copyActual ? await sha256(copyActual.data) : null;
          if (
            copyActual &&
            copyDigest !== null &&
            (expectedMatSha === null || copyDigest === expectedMatSha)
          ) {
            await disk.apply(
              { kind: "delete", path: alias.localPath, baseBlob: prior?.blob },
              undefined,
              copyDigest
            );
            changes.push({
              direction: "pull",
              action: "delete",
              path: alias.localPath,
            });
          }
        }
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(alias.localPath);
        clearCaseAlias(op.from);
        acceptApplied(op);
        continue;
      }
      const copyActual =
        scopeIgnored(alias.localPath) || (await oversizedLocal(alias.localPath))
          ? null
          : await readDisk(alias.localPath);
      const copyDigest = copyActual ? await sha256(copyActual.data) : null;
      const localModified =
        copyActual != null &&
        (expectedMatSha === null || copyDigest !== expectedMatSha);
      const targetAliasOccupied =
        normalizeSyncPath(op.to).foldPath !==
          normalizeSyncPath(alias.localPath).foldPath &&
        findAliasOwnerByLocalFold(op.to, op.from) !== null;
      if (targetAliasOccupied) {
        let nextMatSha = expectedMatSha;
        if (localModified && copyActual && copyDigest) {
          await recordLocalHeldCaseCopy(
            alias.localPath,
            "rename-source",
            copyActual,
            copyDigest,
            remoteVer,
            base ?? prior?.blob
          );
        } else if (copyActual && base && base.plainSha256 !== expectedMatSha) {
          const bytes = await load(base, op.to);
          finishDownloadProgress(base, op.to);
          checkAbort(signal);
          await disk.apply(
            {
              kind: "put",
              path: alias.localPath,
              blob: base,
              mtimeMs: c.createdAtMs,
            },
            bytes,
            expectedMatSha
          );
          await cacheMd(engine, op.to, base, bytes);
          changes.push({
            direction: "pull",
            action: "update",
            path: alias.localPath,
          });
          nextMatSha = base.plainSha256;
        } else if (!copyActual && base && base.plainSha256 !== expectedMatSha) {
          const bytes = await load(base, op.to);
          finishDownloadProgress(base, op.to);
          checkAbort(signal);
          await disk.apply(
            {
              kind: "put",
              path: alias.localPath,
              blob: base,
              mtimeMs: c.createdAtMs,
            },
            bytes,
            null
          );
          await cacheMd(engine, op.to, base, bytes);
          changes.push({
            direction: "pull",
            action: "create",
            path: alias.localPath,
          });
          nextMatSha = base.plainSha256;
        }
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(alias.localPath);
        clearAttachmentEntry(op.to);
        clearCaseAlias(op.from);
        setCaseAlias(op.to, alias.localPath, nextMatSha);
        acceptApplied(op);
        continue;
      }
      if (localModified && copyActual) {
        if (base && copyDigest === base.plainSha256) {
          if (alias.localPath !== op.to) {
            const targetActual = await readDisk(op.to);
            if (!targetActual) {
              await disk.apply(
                {
                  kind: "rename",
                  from: alias.localPath,
                  to: op.to,
                  baseBlob: base,
                },
                undefined,
                copyDigest
              );
              changes.push({
                direction: "pull",
                action: "rename",
                from: alias.localPath,
                path: op.to,
              });
            } else {
              const targetSha = await sha256(targetActual.data);
              if (targetSha !== base.plainSha256) {
                await recordLocalHeldCaseCopy(
                  op.to,
                  "rename-target",
                  targetActual,
                  targetSha,
                  remoteVer,
                  base
                );
              }
              await disk.apply(
                {
                  kind: "delete",
                  path: alias.localPath,
                  baseBlob: prior?.blob,
                },
                undefined,
                copyDigest
              );
              changes.push({
                direction: "pull",
                action: "delete",
                path: alias.localPath,
              });
            }
          }
        } else {
          await recordLocalHeldCaseCopy(
            alias.localPath,
            alias.localPath === op.to ? "rename-target" : "rename-source",
            copyActual,
            copyDigest!,
            remoteVer,
            base ?? prior?.blob
          );
          if (alias.localPath !== op.to && base) {
            const targetActual = await readDisk(op.to);
            if (!targetActual) {
              const bytes = await load(base, op.to);
              finishDownloadProgress(base, op.to);
              checkAbort(signal);
              await disk.apply(
                {
                  kind: "put",
                  path: op.to,
                  blob: base,
                  mtimeMs: c.createdAtMs,
                },
                bytes,
                null
              );
              await cacheMd(engine, op.to, base, bytes);
              changes.push({
                direction: "pull",
                action: "create",
                path: op.to,
              });
            } else {
              const targetSha = await sha256(targetActual.data);
              if (targetSha !== base.plainSha256) {
                await recordLocalHeldCaseCopy(
                  op.to,
                  "rename-target",
                  targetActual,
                  targetSha,
                  remoteVer,
                  base
                );
              }
            }
          }
        }
      } else if (copyActual) {
        if (alias.localPath === op.to) {
          if (base && base.plainSha256 !== expectedMatSha) {
            const bytes = await load(base, op.to);
            finishDownloadProgress(base, op.to);
            checkAbort(signal);
            await disk.apply(
              {
                kind: "put",
                path: op.to,
                blob: base,
                mtimeMs: c.createdAtMs,
              },
              bytes,
              expectedMatSha
            );
            await cacheMd(engine, op.to, base, bytes);
            changes.push({
              direction: "pull",
              action: "update",
              path: op.to,
            });
          }
        } else {
          const targetActual = await readDisk(op.to);
          if (targetActual) {
            const targetSha = await sha256(targetActual.data);
            if (targetSha !== (base?.plainSha256 ?? expectedMatSha)) {
              await recordLocalHeldCaseCopy(
                op.to,
                "rename-target",
                targetActual,
                targetSha,
                remoteVer,
                base ?? prior?.blob
              );
            }
            await disk.apply(
              { kind: "delete", path: alias.localPath, baseBlob: prior?.blob },
              undefined,
              expectedMatSha
            );
            changes.push({
              direction: "pull",
              action: "delete",
              path: alias.localPath,
            });
          } else if (base && base.plainSha256 !== expectedMatSha) {
            const bytes = await load(base, op.to);
            finishDownloadProgress(base, op.to);
            checkAbort(signal);
            await disk.apply(
              {
                kind: "put",
                path: op.to,
                blob: base,
                mtimeMs: c.createdAtMs,
              },
              bytes,
              null
            );
            await disk.apply(
              { kind: "delete", path: alias.localPath, baseBlob: prior?.blob },
              undefined,
              expectedMatSha
            );
            await cacheMd(engine, op.to, base, bytes);
            changes.push({
              direction: "pull",
              action: "rename",
              from: alias.localPath,
              path: op.to,
            });
          } else {
            await disk.apply(
              {
                kind: "rename",
                from: alias.localPath,
                to: op.to,
                baseBlob: base,
              },
              undefined,
              expectedMatSha
            );
            changes.push({
              direction: "pull",
              action: "rename",
              from: alias.localPath,
              path: op.to,
            });
          }
        }
      } else if (alias.localPath === op.to) {
        if (
          base &&
          expectedMatSha !== null &&
          base.plainSha256 === expectedMatSha
        ) {
          dirtyPaths.add(op.to);
        } else if (base) {
          const bytes = await load(base, op.to);
          finishDownloadProgress(base, op.to);
          checkAbort(signal);
          await disk.apply(
            { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
            bytes,
            null
          );
          await cacheMd(engine, op.to, base, bytes);
          changes.push({
            direction: "pull",
            action: "create",
            path: op.to,
          });
        }
      } else {
        const targetActual = await readDisk(op.to);
        if (targetActual) {
          const targetSha = await sha256(targetActual.data);
          if (base && targetSha !== base.plainSha256) {
            await recordLocalHeldCaseCopy(
              op.to,
              "rename-target",
              targetActual,
              targetSha,
              remoteVer,
              base
            );
          }
        } else if (base) {
          const bytes = await load(base, op.to);
          finishDownloadProgress(base, op.to);
          checkAbort(signal);
          await disk.apply(
            { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
            bytes,
            null
          );
          await cacheMd(engine, op.to, base, bytes);
          changes.push({
            direction: "pull",
            action: "create",
            path: op.to,
          });
        }
      }
      clearAttachmentEntry(op.from);
      clearAttachmentEntry(alias.localPath);
      clearAttachmentEntry(op.to);
      clearCaseAlias(op.from);
      acceptApplied(op);
      continue;
    }
    // 16-12 全局物理路径唯一所有权：当新到独立 put/rename 的目标路径与现有别名占用的物理路径 fold 重叠时，
    // 绝不读/写原物理副本，而是为独立逻辑路径分配独立物理别名，与 epoch-join 共用同一唯一所有权不变量。
    if (
      op.kind === "put" &&
      (findAliasOwnerByLocalFold(path, path) !== null ||
        ownershipTable.isForeign(path, path))
    ) {
      if (scopeIgnored(path)) {
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
      if (attachmentState.entries[path]?.status === "evicted") {
        setAttachmentEntry(path, "evicted", op.blob);
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
      if (scopeExceeds(op.blob.plainSize, path)) {
        setAttachmentEntry(path, "cloud-only", op.blob);
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
      if (retainedPaths.has(path)) {
        acceptApplied(op);
        continue;
      }
      const conflictPath = await ownershipTable.reserveFree(
        path,
        shortConflictPath(path, c.createdAtMs),
        (base, n) => numbered(base, n),
        async (name) => (await available(name)) === name
      );
      const incoming = prefetched.get(op) ?? (await load(op.blob, path));
      finishDownloadProgress(op.blob, path);
      checkAbort(signal);
      await disk.apply(
        { kind: "put", path: conflictPath, blob: op.blob, mtimeMs: op.mtimeMs },
        incoming,
        null
      );
      await cacheMd(engine, path, op.blob, incoming);
      clearAttachmentEntry(path);
      clearSuperseded(path, op.blob.plainSha256);
      changes.push({
        direction: "pull",
        action: "create",
        path: conflictPath,
      });
      setCaseAlias(path, conflictPath, op.blob.plainSha256);
      acceptApplied(op);
      continue;
    }
    if (
      op.kind === "rename" &&
      (findAliasOwnerByLocalFold(op.to, op.from) !== null ||
        ownershipTable.isForeign(op.to, op.to) ||
        ownershipTable.isForeign(op.from, op.from))
    ) {
      const base = op.baseBlob ?? prior?.blob;
      const fromSkipped =
        scopeIgnored(op.to) ||
        (!!base && scopeExceeds(base.plainSize, op.to)) ||
        retainedPaths.has(op.to) ||
        attachmentState.entries[op.from]?.status === "evicted";
      const srcProtected =
        findAliasOwnerByLocalFold(op.from, op.from) !== null ||
        ownershipTable.isForeign(op.from, op.from);
      const srcActual =
        scopeIgnored(op.from) || retainedPaths.has(op.from) || srcProtected
          ? null
          : await readDisk(op.from);
      const srcDigest = srcActual ? await sha256(srcActual.data) : null;
      if (fromSkipped) {
        if (!scopeIgnored(op.to) && base) {
          setAttachmentEntry(
            op.to,
            attachmentState.entries[op.from]?.status === "evicted"
              ? "evicted"
              : "cloud-only",
            base
          );
        }
        clearAttachmentEntry(op.from);
        if (
          srcActual &&
          srcDigest !== null &&
          (!prior || srcDigest === prior.blob.plainSha256)
        ) {
          await disk.apply(
            { kind: "delete", path: op.from, baseBlob: prior?.blob },
            undefined,
            srcDigest
          );
          changes.push({ direction: "pull", action: "delete", path: op.from });
        }
        recordSkip(
          op.to,
          skipped.get(op.to)?.materializedSha256 ?? base?.plainSha256 ?? null,
          "rename-target"
        );
        clearSkipped(op.from);
        accepted.push(op);
        continue;
      }
      const targetCollides =
        findAliasOwnerByLocalFold(op.to, op.from) !== null ||
        ownershipTable.isForeign(op.to, op.to);
      if (!targetCollides && base && (await available(op.to)) === op.to) {
        const bytes = await load(base, op.to);
        finishDownloadProgress(base, op.to);
        checkAbort(signal);
        await disk.apply(
          { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
          bytes,
          null
        );
        await cacheMd(engine, op.to, base, bytes);
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(op.to);
        changes.push(
          prior
            ? {
                direction: "pull",
                action: "rename",
                from: op.from,
                path: op.to,
              }
            : { direction: "pull", action: "create", path: op.to }
        );
        acceptApplied(op);
        continue;
      }
      const conflictPath = await ownershipTable.reserveFree(
        op.to,
        shortConflictPath(op.to, c.createdAtMs),
        (base, n) => numbered(base, n),
        async (name) => (await available(name)) === name
      );
      let nextMatSha: string | null = null;
      if (srcActual) {
        await disk.apply(
          { kind: "rename", from: op.from, to: conflictPath, baseBlob: base },
          undefined,
          srcDigest
        );
        nextMatSha = srcDigest;
        changes.push({
          direction: "pull",
          action: "rename",
          from: op.from,
          path: conflictPath,
        });
      } else if (base) {
        const bytes = await load(base, conflictPath);
        finishDownloadProgress(base, conflictPath);
        checkAbort(signal);
        await disk.apply(
          {
            kind: "put",
            path: conflictPath,
            blob: base,
            mtimeMs: c.createdAtMs,
          },
          bytes,
          null
        );
        await cacheMd(engine, op.to, base, bytes);
        nextMatSha = base.plainSha256;
        changes.push({
          direction: "pull",
          action: "create",
          path: conflictPath,
        });
      }
      clearAttachmentEntry(op.from);
      clearAttachmentEntry(conflictPath);
      setCaseAlias(op.to, conflictPath, nextMatSha);
      acceptApplied(op);
      continue;
    }
    if (op.kind === "put") {
      if (scopeIgnored(path)) {
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
      // 2. Explicitly evicted files stay cloud-only on incoming updates until user downloads or pins them.
      if (attachmentState.entries[path]?.status === "evicted") {
        setAttachmentEntry(path, "evicted", op.blob);
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
      if (scopeExceeds(op.blob.plainSize, path)) {
        setAttachmentEntry(path, "cloud-only", op.blob);
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "put"
        );
        accepted.push(op);
        continue;
      }
    } else if (op.kind === "delete") {
      clearAttachmentEntry(path);
      if (scopeIgnored(path)) {
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "delete"
        );
        accepted.push(op);
        continue;
      }
    } else {
      const base = op.baseBlob;
      const fromIgnored = scopeIgnored(op.from);
      const fromEntry = attachmentState.entries[op.from];
      const targetSkipped =
        scopeIgnored(op.to) || (!!base && scopeExceeds(base.plainSize, op.to));
      if (targetSkipped) {
        if (!scopeIgnored(op.to) && base) {
          setAttachmentEntry(
            op.to,
            fromEntry?.status === "evicted" ? "evicted" : "cloud-only",
            base
          );
        }
        clearAttachmentEntry(op.from);
        if (!fromIgnored) {
          const size = await disk.size?.(op.from);
          const oversized =
            size !== null && size !== undefined && scopeExceeds(size, op.from);
          if (!oversized) {
            const source = await disk.read?.(op.from);
            clearSkipped(op.from);
            if (source) {
              const digest = await sha256(source.data);
              if (!prior || digest === prior.blob.plainSha256)
                await disk.apply(
                  { kind: "delete", path: op.from, baseBlob: prior?.blob },
                  undefined,
                  digest
                );
            }
          } else if (!skipped.has(op.from)) {
            recordSkip(
              op.from,
              prior?.blob.plainSha256 ?? null,
              "rename-source",
              op.to
            );
          }
        }
        recordSkip(
          op.to,
          skipped.get(op.to)?.materializedSha256 ??
            base?.plainSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-target"
        );
        if (fromIgnored)
          recordSkip(
            op.from,
            skipped.get(op.from)?.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "rename-source",
            op.to
          );
        accepted.push(op);
        continue;
      }
      if (fromIgnored)
        recordSkip(
          op.from,
          skipped.get(op.from)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-source",
          op.to
        );
    }
    if (!scopeIgnored(path) && (await oversizedLocal(path))) {
      if (op.kind === "rename") {
        recordSkip(
          op.from,
          skipped.get(op.from)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-source",
          op.to
        );
        recordSkip(
          op.to,
          skipped.get(op.to)?.materializedSha256 ??
            op.baseBlob?.plainSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-target"
        );
      } else {
        recordSkip(
          path,
          skipped.get(path)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          op.kind === "delete" ? "delete" : "put"
        );
      }
      accepted.push(op);
      continue;
    }
    // 10-5 held 路径只暂停本地物化，已 admitted 的远端逻辑基线仍须推进
    if (
      op.kind === "rename" &&
      (retainedPaths.has(op.from) || retainedPaths.has(op.to))
    ) {
      const heldFrom = retainedPaths.has(op.from);
      const heldTo = retainedPaths.has(op.to);
      acceptApplied(op);
      const targetRow = state.files.get(op.to);
      if (heldTo) {
        if (!heldFrom && disk.read) {
          const sourceActual = await readDisk(op.from);
          const sourceSha = sourceActual
            ? await sha256(sourceActual.data)
            : null;
          const baseSha =
            op.baseBlob?.plainSha256 ?? prior?.blob.plainSha256 ?? null;
          if (
            sourceActual &&
            sourceSha !== null &&
            (baseSha === null || sourceSha === baseSha)
          ) {
            await disk.apply(
              { kind: "delete", path: op.from, baseBlob: prior?.blob },
              undefined,
              sourceSha
            );
            changes.push({
              direction: "pull",
              action: "delete",
              path: op.from,
            });
          }
        }
        continue;
      }
      if (!disk.read) continue;
      const base = op.baseBlob ?? prior?.blob;
      if (!base) continue;
      const targetActual = await readDisk(op.to);
      const targetSha = targetActual ? await sha256(targetActual.data) : null;
      if (targetActual && targetSha === base.plainSha256) {
        clearSkipped(op.to);
        continue;
      }
      if (targetActual && targetSha !== null) {
        const targetCommitted =
          !!targetRow && targetSha === targetRow.blob.plainSha256;
        if (!targetCommitted) {
          clearSuperseded(op.to, targetSha);
          const otherVer: ConflictVersion = {
            deviceId: engine.deviceId,
            createdAtMs: targetActual.mtimeMs,
            plainSha256: targetSha,
            plainSize: targetActual.data.length,
          };
          const currentVer: ConflictVersion = {
            blob: base,
            deviceId: c.deviceId,
            ...commitSeq,
            createdAtMs: c.createdAtMs,
            plainSha256: base.plainSha256,
            plainSize: base.plainSize,
          };
          const entry: ConflictEntry = {
            id: conflictId(op.to, otherVer.deviceId, "rename-target"),
            path: op.to,
            kind: "rename-target",
            mode: "converged",
            baseBlob: base,
            current: currentVer,
            other: otherVer,
            detectedAtMs: Date.now(),
          };
          conflictInlineBytes[entry.id] = {
            ...conflictInlineBytes[entry.id],
            other: targetActual.data,
          };
          recordConflict(entry);
          if (!staged)
            await state.commit({
              conflicts: [entry],
              conflictInlineBytes: {
                [entry.id]: { other: targetActual.data },
              },
            });
        }
      }
      const bytes = await load(base);
      checkAbort(signal);
      await disk.apply(
        { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
        bytes,
        targetSha ?? null
      );
      clearSkipped(op.to);
      if (!scopeIgnored(op.from)) clearSkipped(op.from);
      changes.push({
        direction: "pull",
        action: "rename",
        from: op.from,
        path: op.to,
      });
      await cacheMd(engine, op.to, base, bytes);
      continue;
    }
    if (op.kind !== "rename" && retainedPaths.has(op.path)) {
      acceptApplied(op);
      continue;
    }
    if (op.kind === "delete" && ownershipTable.isForeign(path, path)) {
      clearSkipped(path);
      clearAttachmentEntry(path);
      accepted.push(op);
      continue;
    }
    let actual = await readDisk(path);
    let digest = actual
      ? await sha256(actual.data)
      : disk.read
        ? null
        : undefined;
    let localCommitted = !!prior && digest === prior.blob.plainSha256;
    // 1. A remote commit whose seen vector covers our local committed version is a causal fast-forward.
    let remoteSupersedesLocal =
      localCommitted &&
      (c.seen[prior!.lastCommit.deviceId] ?? 0) >= prior!.lastCommit.seq;
    let changed = remoteSupersedesLocal
      ? false
      : digest !== undefined
        ? digest !== (op.baseBlob?.plainSha256 ?? null)
        : blobId(prior?.blob) !== blobId(op.baseBlob);
    checkAbort(signal);
    if (op.kind === "delete") {
      if (changed && digest !== null && digest !== undefined) {
        dirtyPaths.add(path);
        continue;
      }
      if (changed && digest === undefined) continue;
      await disk.apply(op, undefined, digest);
      clearSuperseded(path, null);
      if (digest !== null || prior)
        changes.push({ direction: "pull", action: "delete", path });
    } else if (op.kind === "rename") {
      const base = op.baseBlob ?? prior?.blob;
      let targetRow = state.files.get(op.to);
      if (await oversizedLocal(op.to)) {
        recordSkip(
          op.from,
          skipped.get(op.from)?.materializedSha256 ??
            prior?.blob.plainSha256 ??
            null,
          "rename-source",
          op.to
        );
        recordSkip(
          op.to,
          skipped.get(op.to)?.materializedSha256 ??
            targetRow?.blob.plainSha256 ??
            null,
          "rename-target"
        );
        accepted.push(op);
        continue;
      }
      const materializedRename = () => {
        clearSkipped(op.to);
        if (!scopeIgnored(op.from)) clearSkipped(op.from);
      };
      const sameFold = op.from.toLowerCase() === op.to.toLowerCase();
      if (!sameFold) {
        const foldRow = state.findOtherByFoldPath(op.to);
        if (foldRow && foldRow.path !== op.to && foldRow.path !== op.from) {
          const decision = caseCollision(
            {
              path: foldRow.path,
              deviceId: foldRow.lastCommit.deviceId,
              createdAtMs: foldRow.lastCommit.createdAtMs ?? foldRow.mtimeMs,
            },
            { path: op.to, deviceId: c.deviceId, createdAtMs: c.createdAtMs }
          );
          const conflictPath = await available(decision.rename.to);
          if (decision.loser.path === op.to) {
            if (actual) {
              await disk.apply(
                {
                  kind: "rename",
                  from: op.from,
                  to: conflictPath,
                  baseBlob: base,
                },
                undefined,
                digest
              );
            } else if (base) {
              const bytes = await load(base, conflictPath);
              finishDownloadProgress(base, conflictPath);
              checkAbort(signal);
              await disk.apply(
                {
                  kind: "put",
                  path: conflictPath,
                  blob: base,
                  mtimeMs: c.createdAtMs,
                },
                bytes,
                null
              );
              await cacheMd(engine, conflictPath, base, bytes);
            } else continue;
            clearAttachmentEntry(op.from);
            clearAttachmentEntry(conflictPath);
            materializedRename();
            changes.push({
              direction: "pull",
              action: "create",
              path: conflictPath,
            });
            // 17 逻辑基线先如实安装已认证远端提交 op.from -> op.to，再由统一碰撞契约推进落败分支
            acceptApplied(op);
            recordCaseCollisionLoser(op.to, conflictPath, base);
            continue;
          }
          await disk.apply(
            {
              kind: "rename",
              from: foldRow.path,
              to: conflictPath,
              baseBlob: foldRow.blob,
            },
            undefined,
            foldRow.blob.plainSha256
          );
          clearAttachmentEntry(foldRow.path);
          clearAttachmentEntry(conflictPath);
          changes.push({
            direction: "pull",
            action: "rename",
            from: foldRow.path,
            path: conflictPath,
          });
          recordCaseCollisionLoser(foldRow.path, conflictPath, foldRow.blob);
          targetRow = state.files.get(op.to);
        }
      }
      const targetActual = sameFold ? null : await readDisk(op.to);
      if (targetActual) {
        const targetHash = await sha256(targetActual.data);
        const keep =
          targetHash !== digest && (!base || targetHash !== base.plainSha256);
        if (keep) {
          clearSuperseded(op.to, targetHash);
          const targetCommitted =
            !!targetRow && targetHash === targetRow.blob.plainSha256;
          if (targetCommitted)
            await cacheMd(engine, op.to, targetRow!.blob, targetActual.data);
          const remoteVer: ConflictVersion = {
            ...(base ? { blob: base } : {}),
            deviceId: c.deviceId,
            ...commitSeq,
            createdAtMs: c.createdAtMs,
            plainSha256: base?.plainSha256 ?? digest ?? targetHash,
            plainSize:
              base?.plainSize ??
              actual?.data.length ??
              targetActual.data.length,
          };
          if (targetCommitted) {
            const localVer: ConflictVersion = {
              blob: targetRow!.blob,
              deviceId: targetRow!.lastCommit.deviceId,
              ...(targetRow!.lastCommit.seq > 0
                ? { seq: targetRow!.lastCommit.seq }
                : {}),
              createdAtMs:
                targetRow!.lastCommit.createdAtMs ?? targetActual.mtimeMs,
              plainSha256: targetHash,
              plainSize: targetActual.data.length,
            };
            const localStamp = {
              deviceId: localVer.deviceId,
              createdAtMs: localVer.createdAtMs,
            };
            const covered = versionCovered(
              c,
              targetRow!.lastCommit.deviceId,
              targetRow!.lastCommit.seq
            );
            if (!covered) {
              const localWins = compareStamp(localStamp, c) >= 0;
              const entry: ConflictEntry = {
                id: conflictId(
                  op.to,
                  localWins ? remoteVer.deviceId : localVer.deviceId,
                  "rename-target"
                ),
                path: op.to,
                kind: "rename-target",
                mode: "converged",
                baseBlob: base,
                current: localWins ? localVer : remoteVer,
                other: localWins ? remoteVer : localVer,
                detectedAtMs: Date.now(),
              };
              recordConflict(entry);
              checkAbort(signal);
              if (!staged) await state.commit({ conflicts: [entry] });
              if (localWins) {
                const expected =
                  base?.plainSha256 ?? prior?.blob.plainSha256 ?? null;
                if (actual && (expected === null || digest === expected)) {
                  await disk.apply(
                    { kind: "delete", path: op.from, baseBlob: prior?.blob },
                    undefined,
                    digest
                  );
                  clearAttachmentEntry(op.from);
                  materializedRename();
                  changes.push({
                    direction: "pull",
                    action: "delete",
                    path: op.from,
                  });
                  accepted.push({
                    kind: "delete",
                    path: op.from,
                    baseBlob: prior?.blob ?? base,
                  });
                } else if (actual) dirtyPaths.add(op.from);
                continue;
              }
            }
          } else {
            const localVer: ConflictVersion = {
              deviceId: engine.deviceId,
              createdAtMs: targetActual.mtimeMs,
              plainSha256: targetHash,
              plainSize: targetActual.data.length,
            };
            const entry: ConflictEntry = {
              id: conflictId(op.to, c.deviceId, "rename-target"),
              path: op.to,
              kind: "rename-target",
              mode: "local-held",
              baseBlob: base,
              current: localVer,
              other: remoteVer,
              detectedAtMs: Date.now(),
            };
            conflictInlineBytes[entry.id] = {
              ...conflictInlineBytes[entry.id],
              current: targetActual.data,
            };
            recordConflict(entry);
            checkAbort(signal);
            if (!staged)
              await state.commit({
                conflicts: [entry],
                conflictInlineBytes: {
                  [entry.id]: { current: targetActual.data },
                },
              });
            const expected =
              base?.plainSha256 ?? prior?.blob.plainSha256 ?? null;
            if (actual && (expected === null || digest === expected)) {
              await disk.apply(
                { kind: "delete", path: op.from, baseBlob: prior?.blob },
                undefined,
                digest
              );
              clearAttachmentEntry(op.from);
              materializedRename();
              changes.push({
                direction: "pull",
                action: "delete",
                path: op.from,
              });
              accepted.push({
                kind: "delete",
                path: op.from,
                baseBlob: prior?.blob ?? base,
              });
            } else if (actual) dirtyPaths.add(op.from);
            else if (prior) {
              clearAttachmentEntry(op.from);
              accepted.push({
                kind: "delete",
                path: op.from,
                baseBlob: prior.blob,
              });
            }
            continue;
          }
        }
        await disk.apply(
          { kind: "delete", path: op.to, baseBlob: targetRow?.blob },
          undefined,
          targetHash
        );
      }
      if (actual && changed && base) {
        dirtyPaths.add(op.from);
        const bytes = await load(base, op.to);
        finishDownloadProgress(base, op.to);
        checkAbort(signal);
        await disk.apply(
          { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
          bytes,
          null
        );
        clearAttachmentEntry(op.to);
        materializedRename();
        changes.push({
          direction: "pull",
          action: "rename",
          from: op.from,
          path: op.to,
        });
        await cacheMd(engine, op.to, base, bytes);
        if (prior)
          accepted.push({ kind: "delete", path, baseBlob: prior.blob });
        accepted.push({
          kind: "put",
          path: op.to,
          blob: base,
          mtimeMs: c.createdAtMs,
        });
        continue;
      }
      if (actual) {
        await disk.apply(op, undefined, digest);
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(op.to);
        materializedRename();
        changes.push({
          direction: "pull",
          action: "rename",
          from: op.from,
          path: op.to,
        });
        if (prior) {
          accepted.push(op);
        } else if (base) {
          accepted.push({
            kind: "put",
            path: op.to,
            blob: base,
            mtimeMs: actual.mtimeMs,
          });
        }
        continue;
      }
      if (actual === undefined) {
        if (prior) {
          await disk.apply(op, undefined, digest);
          materializedRename();
          changes.push({
            direction: "pull",
            action: "rename",
            from: op.from,
            path: op.to,
          });
          accepted.push(op);
        }
        continue;
      }
      if (base) {
        if (attachmentState.entries[op.from]?.status === "evicted") {
          setAttachmentEntry(op.to, "evicted", base);
          clearAttachmentEntry(op.from);
          recordSkip(
            op.to,
            skipped.get(op.to)?.materializedSha256 ??
              prior?.blob.plainSha256 ??
              null,
            "put"
          );
          clearSkipped(op.from);
          if (prior)
            accepted.push({ kind: "delete", path, baseBlob: prior.blob });
          accepted.push({
            kind: "put",
            path: op.to,
            blob: base,
            mtimeMs: c.createdAtMs,
          });
          continue;
        }
        const bytes = await load(base, op.to);
        finishDownloadProgress(base, op.to);
        checkAbort(signal);
        await disk.apply(
          { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
          bytes,
          null
        );
        clearAttachmentEntry(op.from);
        clearAttachmentEntry(op.to);
        materializedRename();
        changes.push(
          prior
            ? {
                direction: "pull",
                action: "rename",
                from: op.from,
                path: op.to,
              }
            : { direction: "pull", action: "create", path: op.to }
        );
        await cacheMd(engine, op.to, base, bytes);
        if (prior)
          accepted.push({ kind: "delete", path, baseBlob: prior.blob });
        accepted.push({
          kind: "put",
          path: op.to,
          blob: base,
          mtimeMs: c.createdAtMs,
        });
      }
      continue;
    } else {
      const collision = !prior && state.findOtherByFoldPath(path);
      if (!collision && actual && digest === op.blob.plainSha256) {
        await cacheMd(engine, path, op.blob, actual.data);
        clearAttachmentEntry(path);
        clearSuperseded(path, digest);
        acceptApplied(op);
        continue;
      }
      const incoming = prefetched.get(op) ?? (await load(op.blob, path));
      finishDownloadProgress(op.blob, path);
      checkAbort(signal);
      if (collision) {
        const decision = caseCollision(
          {
            path: collision.path,
            deviceId: collision.lastCommit.deviceId,
            createdAtMs: collision.lastCommit.createdAtMs ?? 0,
          },
          { path, ...c }
        );
        const to = await available(decision.rename.to);
        if (decision.loser.path === path) {
          await disk.apply({ ...op, path: to }, incoming, null);
          changes.push({ direction: "pull", action: "create", path: to });
          acceptApplied(op);
          recordCaseCollisionLoser(path, to, op.blob);
          continue;
        }
        await disk.apply(
          { ...decision.rename, to },
          undefined,
          collision.blob.plainSha256
        );
        recordCaseCollisionLoser(collision.path, to, collision.blob);
        actual = await readDisk(path);
        digest = actual
          ? await sha256(actual.data)
          : disk.read
            ? null
            : undefined;
        localCommitted = false;
        remoteSupersedesLocal = false;
        changed =
          digest !== undefined
            ? digest !== (op.baseBlob?.plainSha256 ?? null)
            : false;
      }
      let output = incoming;
      let mergedProvenance:
        | ReturnType<typeof mergeTextWithProvenance>
        | undefined;
      let mergeBaseText: string | undefined;
      let mergeLocalText: string | undefined;
      if (changed && actual) {
        const localStamp = localCommitted
          ? {
              deviceId: prior!.lastCommit.deviceId,
              createdAtMs: prior!.lastCommit.createdAtMs ?? 0,
            }
          : { deviceId: engine.deviceId, createdAtMs: actual.mtimeMs };
        let merged: string | undefined;
        if (
          !scope?.exact &&
          path.toLowerCase().endsWith(".md") &&
          (!op.baseBlob || op.baseBlob.kind === "single")
        ) {
          const base = op.baseBlob
            ? ((await state.readText(op.baseBlob.blobId)) ??
              decode(await load(op.baseBlob)))
            : undefined;
          mergeBaseText = base;
          mergeLocalText = decode(actual.data);
          try {
            mergedProvenance = mergeTextWithProvenance(
              mergeLocalText,
              base,
              decode(incoming),
              {
                local: localStamp,
                remote: { deviceId: c.deviceId, createdAtMs: c.createdAtMs },
              }
            );
            merged = mergedProvenance?.text;
          } catch {
            mergedProvenance = undefined;
            merged = undefined;
          }
        }
        if (merged === undefined) {
          clearSuperseded(path, digest);
          await cacheMd(engine, path, op.blob, incoming);
          const remoteVer: ConflictVersion = {
            blob: op.blob,
            deviceId: c.deviceId,
            ...commitSeq,
            createdAtMs: c.createdAtMs,
            plainSha256: op.blob.plainSha256,
            plainSize: op.blob.plainSize,
          };
          if (!localCommitted) {
            recordConflict({
              id: conflictId(path, c.deviceId, "edit"),
              path,
              kind: "edit",
              mode: "local-held",
              baseBlob: op.baseBlob,
              current: {
                deviceId: engine.deviceId,
                createdAtMs: actual.mtimeMs,
                plainSha256: digest ?? (await sha256(actual.data)),
                plainSize: actual.data.length,
              },
              other: remoteVer,
              detectedAtMs: Date.now(),
            });
            continue;
          }
          await cacheMd(engine, path, prior!.blob, actual.data);
          const localVer: ConflictVersion = {
            blob: prior!.blob,
            deviceId: prior!.lastCommit.deviceId,
            ...(prior!.lastCommit.seq > 0
              ? { seq: prior!.lastCommit.seq }
              : {}),
            createdAtMs: localStamp.createdAtMs,
            plainSha256: prior!.blob.plainSha256,
            plainSize: prior!.blob.plainSize,
          };
          if (compareStamp(localStamp, c) < 0) {
            recordConflict({
              id: conflictId(path, localVer.deviceId, "edit"),
              path,
              kind: "edit",
              mode: "converged",
              baseBlob: op.baseBlob,
              current: remoteVer,
              other: localVer,
              detectedAtMs: Date.now(),
            });
          } else {
            recordConflict({
              id: conflictId(path, remoteVer.deviceId, "edit"),
              path,
              kind: "edit",
              mode: "converged",
              baseBlob: op.baseBlob,
              current: localVer,
              other: remoteVer,
              detectedAtMs: Date.now(),
            });
            continue;
          }
        } else {
          output = utf8(merged);
          const mergedSha = await sha256(output);
          if (mergedSha !== op.blob.plainSha256) {
            mergedPaths.add(path);
            dirtyPaths.add(path);
            if (
              mergedProvenance &&
              isRecordLineBlameEnabled(engine) &&
              isBlameTextPath(path) &&
              mergeLocalText !== undefined
            ) {
              try {
                const remoteCompact = c.blame
                  ? extractFileBlame(c.blame, path)
                  : undefined;
                const remoteOrigins = remoteCompact
                  ? decodeFileBlame(remoteCompact)
                  : undefined;
                const localOrigins = await resolveLocalOriginsForMerge(
                  engine,
                  path,
                  mergeLocalText,
                  digest ?? (await sha256(actual.data)),
                  mergeBaseText,
                  op.baseBlob?.plainSha256
                );
                const resolved = resolveMergedOrigins({
                  mergedText: merged,
                  sources: mergedProvenance.sources,
                  localOrigins,
                  remoteOrigins,
                  mergeOrigin: makeMergedOrigin(
                    engine.deviceId,
                    0,
                    Date.now(),
                    engine.deviceId
                  ),
                });
                if (resolved) {
                  const stagedRec = await buildStagedBlameRecord(
                    merged,
                    mergedSha,
                    resolved
                  );
                  stagedBlameByPath.set(path, stagedRec);
                }
              } catch {}
            }
          }
        }
      } else if (changed && !disk.read)
        throw new Error("Conflict requires local read");
      checkAbort(signal);
      const outputSha = await sha256(output);
      const writeOp =
        outputSha === op.blob.plainSha256 ? op : { ...op, mtimeMs: Date.now() };
      await disk.apply(writeOp, output, digest);
      clearAttachmentEntry(path);
      changes.push({
        direction: "pull",
        action: !prior && !actual ? "create" : "update",
        path,
      });
      await cacheMd(engine, path, op.blob, incoming);
      clearSuperseded(path, outputSha);
    }
    acceptApplied(op);
  }
  const projectedFilePaths = new Set(state.files.keys());
  const resolveIncomingPutOrigin = (
    p: string,
    opBlobSha256: string
  ): {
    contentCommit?: {
      deviceId: string;
      seq: number;
      createdAtMs?: number;
      path?: string;
    };
    blame?: ReturnType<typeof extractFileBlame>;
  } => {
    const folded = foldedOrigins?.get(p);
    if (folded && folded.blobSha256 === opBlobSha256) {
      return {
        ...(folded.contentCommit
          ? { contentCommit: folded.contentCommit }
          : {}),
        ...(folded.blame ? { blame: folded.blame } : {}),
      };
    }
    const direct = c.blame ? extractFileBlame(c.blame, p) : undefined;
    if (direct) {
      return {
        contentCommit: {
          deviceId: c.deviceId,
          seq: c.seq,
          createdAtMs: c.createdAtMs,
          path: p,
        },
        blame: direct,
      };
    }
    return {
      contentCommit: {
        deviceId: c.deviceId,
        seq: c.seq,
        createdAtMs: c.createdAtMs,
        path: p,
      },
    };
  };
  const updatedRows = updates(state, { ...c, ops: accepted });
  for (const op of accepted) {
    if (op.kind === "put") {
      projectedFilePaths.add(op.path);
      const originInfo = resolveIncomingPutOrigin(op.path, op.blob.plainSha256);
      const rowMatch = updatedRows.files.find((f) => f.path === op.path);
      if (rowMatch) {
        if (originInfo.contentCommit) {
          rowMatch.contentCommit = { ...originInfo.contentCommit };
        } else {
          delete rowMatch.contentCommit;
        }
      }
      if (isBlameTextPath(op.path)) {
        if (originInfo.blame && originInfo.contentCommit) {
          blameOps.push({
            kind: "put",
            key: blameCurKey(op.path),
            value: {
              blobSha256: op.blob.plainSha256,
              contentCommit: { ...originInfo.contentCommit },
              blame: originInfo.blame,
            },
          });
        } else {
          blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
        }
        const stagedRec = stagedBlameByPath.get(op.path);
        if (stagedRec) {
          blameOps.push({
            kind: "put",
            key: blameStagedKey(op.path),
            value: stagedRec,
          });
        }
      }
    } else if (op.kind === "delete") {
      projectedFilePaths.delete(op.path);
      blameOps.push(
        { kind: "delete", key: blameCurKey(op.path) },
        { kind: "delete", key: blameStagedKey(op.path) }
      );
    } else {
      projectedFilePaths.delete(op.from);
      projectedFilePaths.add(op.to);
      const foldedTo = foldedOrigins?.get(op.to);
      const rowMatch = updatedRows.files.find((f) => f.path === op.to);
      const renameBlob = op.baseBlob ?? rowMatch?.blob;
      if (
        foldedTo &&
        renameBlob &&
        foldedTo.blobSha256 === renameBlob.plainSha256
      ) {
        if (rowMatch) {
          if (foldedTo.contentCommit) {
            rowMatch.contentCommit = { ...foldedTo.contentCommit };
          } else {
            delete rowMatch.contentCommit;
          }
        }
        if (isBlameTextPath(op.to)) {
          if (foldedTo.blame && foldedTo.contentCommit) {
            blameOps.push(
              { kind: "delete", key: blameCurKey(op.from) },
              {
                kind: "put",
                key: blameCurKey(op.to),
                value: {
                  blobSha256: renameBlob.plainSha256,
                  contentCommit: { ...foldedTo.contentCommit },
                  blame: foldedTo.blame,
                },
              }
            );
          } else if (foldedTo.fromInitial && foldedTo.contentCommit) {
            blameOps.push({ kind: "renameCur", from: op.from, to: op.to });
          } else {
            blameOps.push(
              { kind: "delete", key: blameCurKey(op.from) },
              { kind: "delete", key: blameCurKey(op.to) }
            );
          }
        } else {
          blameOps.push(
            { kind: "delete", key: blameCurKey(op.from) },
            { kind: "delete", key: blameCurKey(op.to) }
          );
        }
      } else {
        blameOps.push({ kind: "renameCur", from: op.from, to: op.to });
      }
    }
  }
  const materializedLogicalPaths = [...projectedFilePaths].filter(
    (p) =>
      !skipped.has(p) &&
      !scopeIgnored(p) &&
      !retainedPaths.has(p) &&
      attachmentState.entries[p]?.status !== "evicted" &&
      attachmentState.entries[p]?.status !== "cloud-only"
  );
  assertUniqueAliasPhysicalOwnership(
    materializedLogicalPaths,
    Object.fromEntries(caseAliases),
    "applyCommit 物理路径所有权唯一性校验"
  );
  return {
    ...updatedRows,
    changes,
    pending,
    merged: [...mergedPaths],
    conflicts: [...conflicts.values()],
    ...(Object.keys(conflictInlineBytes).length ? { conflictInlineBytes } : {}),
    removeConflicts: [...removeConflicts],
    dirtyPaths: [...dirtyPaths],
    ...(skippedDirty ? { scopeSkipped: Object.fromEntries(skipped) } : {}),
    ...(caseAliasesDirty
      ? { caseAliases: Object.fromEntries(caseAliases) }
      : {}),
    ...(attachmentDirty ? { attachmentState } : {}),
    ...(blameOps.length ? { blameOps } : {}),
  };
}
