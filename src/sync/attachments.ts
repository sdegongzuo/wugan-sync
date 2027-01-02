import {
  type AttachmentState,
  cloneAttachmentState,
  deriveAttachmentStatus,
  isAttachmentFilePinned,
  type LocalAttachmentStatus,
  normalizeAttachmentFolder,
  pathMatchesFolder,
} from "../core/attachments";
import { normalizeSyncPath } from "../core/path";
import { SpeedMeter, type SyncProgress } from "../core/progress";
import type { Commit } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { sha256 } from "../crypto/bytes";
import { type CaseAliases, PULL_PLAN } from "../local/state-store";
import { checkAbort } from "../remote/store";
import { isAdmissionActive } from "./admission-io";
import { shortConflictPath } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import {
  assertEpochReadyForSession,
  getRetainedUnrecoveredPaths,
} from "./epoch-join-guard";
import { loadEpochTreeAtFrontier } from "./epoch-root";
import { sameLogicalRow } from "./logical-reduce";
import { PhysicalOwnershipTable } from "./physical-ownership";
import { blobKey, paths, required } from "./protocol";
import { PullWrites } from "./pull-writes";

export interface AttachmentItemView {
  path: string;
  size: number;
  status: LocalAttachmentStatus;
  pinned: boolean;
  localExists: boolean;
  updatedAtMs?: number;
}

export interface AttachmentOverview {
  notDownloaded: AttachmentItemView[];
  evicted: AttachmentItemView[];
  pinnedFiles: AttachmentItemView[];
  pinnedFolders: string[];
  totalNotDownloadedBytes: number;
  totalEvictedBytes: number;
}

export interface DownloadResult {
  path: string;
  status: "downloaded" | "already-local";
  size: number;
}

export interface EvictResult {
  path: string;
  freedBytes: number;
}

export interface FolderEvictResult {
  evicted: string[];
  skipped: { path: string; reason: string }[];
  freedBytes: number;
}

export interface FolderDownloadResult {
  downloaded: string[];
  skipped: { path: string; reason: string }[];
  bytes: number;
}

const foldOf = (p: string) => normalizeSyncPath(p).foldPath;

function localPullTrigger(engine: SyncEngine): Commit {
  const { session } = engine;
  return {
    formatVersion: 1,
    vaultId: session.vaultId,
    ...(session.epochId ? { epochId: session.epochId } : {}),
    deviceId: engine.deviceId,
    seq: 1,
    seen: {},
    createdAtMs: Date.now(),
    ops: [],
  };
}

async function buildAttachmentOwnership(
  engine: SyncEngine,
  extraProtected: Iterable<string> = []
) {
  const caseAliases = await engine.state.getCaseAliases();
  const heldPaths = new Set<string>(extraProtected);
  for (const c of engine.state.conflicts.values())
    if (c.mode === "local-held") heldPaths.add(c.path);
  for (const p of await getRetainedUnrecoveredPaths(engine.state))
    heldPaths.add(p);
  const ownership = PhysicalOwnershipTable.build({
    caseAliases,
    protectedPaths: [...heldPaths],
  });
  return { caseAliases, heldPaths, ownership };
}

async function ensureNoPendingPullPlan(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  if (await engine.state.getMeta(PULL_PLAN)) await engine.pull(signal);
  if (await engine.state.getMeta(PULL_PLAN))
    throw new Error("存在未完成的拉取物化计划，已暂缓附件操作");
}

function assertNotIgnored(engine: SyncEngine, path: string) {
  if (engine.disk.ignored?.(path))
    throw new Error(`「${path}」在忽略或系统保护范围内，无法执行此操作`);
}

async function checkedAttachment(
  engine: SyncEngine,
  path: string,
  signal?: AbortSignal
) {
  const { state, remote, session } = engine;
  await assertEpochReadyForSession(state, session, { remote, signal });
  if (
    (await getRetainedUnrecoveredPaths(state)).has(path) ||
    (await state.getResolution())?.path === path
  )
    throw new Error("附件正在等待冲突裁决，请先完成裁决");
  const row = state.files.get(path);
  if (row && (await isAdmissionActive(engine, signal))) {
    const tree = await loadEpochTreeAtFrontier({
      remote,
      state,
      session,
      signal,
    });
    if (
      tree.unresolvedConcurrentPaths.includes(path) ||
      !sameLogicalRow(tree.files.get(path), row)
    )
      throw new Error("附件与认证云端状态不一致，请先同步并处理冲突");
  }
  return row;
}

async function assertNoPendingOps(engine: SyncEngine, path: string) {
  if ([...engine.state.conflicts.values()].some((c) => c.path === path))
    throw new Error(`「${path}」存在未解决冲突，请先处理冲突后再释放本地空间`);
  const pending = await engine.state.pending();
  if (pending.some((row) => paths(row.op).includes(path)))
    throw new Error(`「${path}」有待执行的本地结构变更，请先同步后再释放`);
  const outbox = await engine.state.outbox();
  for (const row of outbox) {
    if (row.blobs.some((b) => b.path === path))
      throw new Error(`「${path}」正在上传队列中，请等待同步完成后再释放`);
    if (row.ops?.some((op) => paths(op).includes(path)))
      throw new Error(`「${path}」有未确认的云端提交，请等待同步完成后再释放`);
  }
}

async function clearSkippedAndEntry(
  engine: SyncEngine,
  path: string,
  state: AttachmentState
) {
  const skipped = { ...(await engine.state.getScopeSkipped()) };
  const hadSkipped = path in skipped;
  if (hadSkipped) delete skipped[path];
  delete state.entries[path];
  await engine.state.commit({
    attachmentState: state,
    ...(hadSkipped ? { scopeSkipped: skipped } : {}),
  });
}

export async function downloadAttachment(
  engine: SyncEngine,
  rawPath: string,
  opts?: {
    signal?: AbortSignal;
    pin?: boolean;
    onProgress?: (progress: SyncProgress) => void;
    batchContext?: {
      doneFiles: number;
      totalFiles: number;
      doneBytes: number;
      totalBytes: number;
      meter: SpeedMeter;
    };
  }
): Promise<DownloadResult> {
  const path = normalizeSyncPath(rawPath).path;
  assertNotIgnored(engine, path);
  await ensureNoPendingPullPlan(engine, opts?.signal);
  const session = engine.session;
  const row = await checkedAttachment(engine, path, opts?.signal);
  if (!row) throw new Error(`云端同步索引中未找到「${path}」`);
  const { signal, onProgress } = opts ?? {};
  const ctx = opts?.batchContext;
  const meter = ctx?.meter ?? new SpeedMeter();
  if (!ctx) meter.reset(0);

  const { caseAliases, heldPaths, ownership } =
    await buildAttachmentOwnership(engine);
  if (!caseAliases[path] && heldPaths.has(path))
    throw new Error(
      `「${path}」存在待裁决的本地保留修改，请先完成裁决后再下载`
    );
  const phys = ownership.resolvePhysicalForRead(path);
  const local = phys !== null ? await engine.disk.read?.(phys) : null;
  const attState = cloneAttachmentState(
    await engine.state.getAttachmentState()
  );
  if (opts?.pin) {
    const fold = normalizeSyncPath(path).foldPath;
    if (!attState.pinnedFiles.includes(fold)) {
      attState.pinnedFiles.push(fold);
      attState.pinnedFiles.sort();
    }
  }
  if (local) {
    const digest = await sha256(local.data);
    if (digest !== row.blob.plainSha256)
      throw new Error("本地已存在同名但内容不同的文件，为防止覆盖已取消下载");
    await clearSkippedAndEntry(engine, path, attState);
    return { path, status: "already-local", size: local.data.length };
  }

  const totalFiles = ctx?.totalFiles ?? 1;
  const baseDoneFiles = ctx?.doneFiles ?? 0;
  const totalBytes = ctx?.totalBytes ?? row.blob.plainSize;
  const baseDoneBytes = ctx?.doneBytes ?? 0;
  const chunkTotal = row.blob.kind === "chunked" ? row.blob.chunkCount : 1;
  onProgress?.({
    phase: "pull",
    transferState: "transferring",
    done: baseDoneFiles,
    total: totalFiles,
    bytesDone: baseDoneBytes,
    bytesTotal: totalBytes,
    currentFile: path,
    chunkDone: 0,
    chunkTotal,
  });

  const bytes = await unpackFile(
    engine.session.keys,
    engine.session.vaultId,
    row.blob,
    (hash, chunk) =>
      required(
        engine.remote,
        blobKey(hash, engine.session.epochId),
        signal,
        undefined,
        chunk
      ),
    engine.chunkWidth,
    engine.session.epochId,
    (bp) => {
      const liveBytes = baseDoneBytes + bp.bytesDone;
      const sample = meter.sample(liveBytes, totalBytes);
      onProgress?.({
        phase: "pull",
        transferState: "transferring",
        done: baseDoneFiles,
        total: totalFiles,
        bytesDone: liveBytes,
        bytesTotal: totalBytes,
        currentFile: path,
        chunkDone: bp.chunkDone,
        chunkTotal: bp.chunkTotal,
        ...sample,
      });
    }
  );

  checkAbort(signal);
  if (session !== engine.session)
    throw new Error("下载期间会话身份发生变化，已取消写入");
  if (await engine.state.getMeta(PULL_PLAN))
    throw new Error("下载期间出现未完成的拉取计划，已取消写入，请重试");
  const freshRow = await checkedAttachment(engine, path, signal);
  if (!freshRow || !sameLogicalRow(row, freshRow))
    throw new Error("下载期间附件逻辑版本发生变化，已取消写入");
  const freshCtx = await buildAttachmentOwnership(engine);
  const freshPhys = freshCtx.ownership.resolvePhysicalForRead(path);
  if (freshPhys !== phys || freshCtx.heldPaths.has(path))
    throw new Error("下载期间附件物理归属或保留状态变化，已取消写入");

  const recheck = phys !== null ? await engine.disk.read?.(phys) : null;
  if (recheck) {
    const digest = await sha256(recheck.data);
    if (digest !== row.blob.plainSha256)
      throw new Error("下载期间本地出现了同名不同内容的文件，已取消写入");
    const localAtt = cloneAttachmentState(
      await engine.state.getAttachmentState()
    );
    if (opts?.pin) {
      const pinFold = foldOf(path);
      if (!localAtt.pinnedFiles.includes(pinFold)) {
        localAtt.pinnedFiles.push(pinFold);
        localAtt.pinnedFiles.sort();
      }
    }
    await clearSkippedAndEntry(engine, path, localAtt);
    return { path, status: "already-local", size: recheck.data.length };
  }

  const nextAtt = cloneAttachmentState(await engine.state.getAttachmentState());
  if (opts?.pin) {
    const pinFold = foldOf(path);
    if (!nextAtt.pinnedFiles.includes(pinFold)) {
      nextAtt.pinnedFiles.push(pinFold);
      nextAtt.pinnedFiles.sort();
    }
  }
  delete nextAtt.entries[path];
  const nextSkipped = { ...(await engine.state.getScopeSkipped()) };
  delete nextSkipped[path];

  const writes = new PullWrites(engine, {}, localPullTrigger(engine));
  const wdisk = writes.disk;
  let targetPhys: string | null = phys;
  let nextCaseAliases: CaseAliases | undefined;
  if (targetPhys === null) {
    const preferred = shortConflictPath(path, Date.now());
    targetPhys = await freshCtx.ownership.reserveFree(
      path,
      preferred,
      (base, n) => (n === 0 ? base : `${base} (${n})`),
      async (name) =>
        !engine.state.files.has(name) &&
        !engine.state.findByFoldPath(foldOf(name)) &&
        !Object.values(freshCtx.caseAliases).some(
          (entry) => foldOf(entry.localPath) === foldOf(name)
        ) &&
        !(await wdisk.read?.(name))
    );
    nextCaseAliases = {
      ...freshCtx.caseAliases,
      [path]: {
        localPath: targetPhys,
        materializedSha256: row.blob.plainSha256,
      },
    };
  }
  const finalPhys = targetPhys;
  if (!finalPhys) throw new Error("无法分配独立物理路径");
  await wdisk.apply(
    { kind: "put", path: finalPhys, blob: row.blob, mtimeMs: row.mtimeMs },
    bytes,
    null
  );
  await writes.commit(
    {
      attachmentState: nextAtt,
      scopeSkipped: nextSkipped,
      ...(nextCaseAliases ? { caseAliases: nextCaseAliases } : {}),
    },
    signal
  );
  onProgress?.({
    phase: "pull",
    transferState: "transferring",
    done: Math.min(totalFiles, baseDoneFiles + 1),
    total: totalFiles,
    bytesDone: Math.min(totalBytes, baseDoneBytes + row.blob.plainSize),
    bytesTotal: totalBytes,
    currentFile: path,
    chunkDone: chunkTotal,
    chunkTotal,
    ...meter.sample(baseDoneBytes + row.blob.plainSize, totalBytes),
  });
  return { path, status: "downloaded", size: bytes.length };
}

export async function evictAttachment(
  engine: SyncEngine,
  rawPath: string,
  opts?: { signal?: AbortSignal }
): Promise<EvictResult> {
  const path = normalizeSyncPath(rawPath).path;
  const fold = normalizeSyncPath(rawPath).foldPath;
  assertNotIgnored(engine, path);
  await ensureNoPendingPullPlan(engine, opts?.signal);
  const row = await checkedAttachment(engine, path, opts?.signal);
  if (!row) throw new Error(`「${path}」尚未同步到云端，无法释放本地空间`);
  await assertNoPendingOps(engine, path);
  checkAbort(opts?.signal);

  const { ownership: evictOwnership } = await buildAttachmentOwnership(engine);
  const phys = evictOwnership.resolvePhysicalForRead(path);
  if (phys === null)
    throw new Error(
      `「${path}」本机没有独立的本地物理副本，为保护其他文件已取消释放`
    );
  const local = await engine.disk.read?.(phys);
  if (!local) {
    const attState = cloneAttachmentState(
      await engine.state.getAttachmentState()
    );
    if (attState.entries[path]?.status === "evicted")
      return { path, freedBytes: 0 };
    throw new Error(`「${path}」本机不存在，无需释放`);
  }
  const digest = await sha256(local.data);
  if (digest !== row.blob.plainSha256)
    throw new Error(
      `「${path}」存在未同步的本地修改，请先同步完成再释放本地空间`
    );

  // 17-1 仅在所有远端对象可重建同一明文且本地前像仍匹配时允许释放。
  const session = engine.session;
  const restored = await unpackFile(
    session.keys,
    session.vaultId,
    row.blob,
    (hash, chunk) =>
      required(
        engine.remote,
        blobKey(hash, session.epochId),
        opts?.signal,
        undefined,
        chunk
      ),
    engine.chunkWidth,
    session.epochId
  );
  if (
    restored.byteLength !== row.blob.plainSize ||
    (await sha256(restored)) !== digest
  )
    throw new Error("云端附件无法完整恢复，已保留本地文件");
  const current = await checkedAttachment(engine, path, opts?.signal);
  await assertNoPendingOps(engine, path);
  const latest = await engine.disk.read?.(phys);
  const freshPhys = (
    await buildAttachmentOwnership(engine)
  ).ownership.resolvePhysicalForRead(path);
  if (
    !current ||
    !sameLogicalRow(row, current) ||
    !latest ||
    (await sha256(latest.data)) !== digest ||
    session !== engine.session ||
    freshPhys !== phys ||
    (await engine.state.getMeta(PULL_PLAN))
  )
    throw new Error("核验期间附件、物理归属或会话发生变化，已取消释放");
  checkAbort(opts?.signal);

  // 1. Persist the evicted marker BEFORE removing the local copy so a crash never triggers cloud deletion.
  const attState = cloneAttachmentState(
    await engine.state.getAttachmentState()
  );
  attState.entries[path] = {
    status: "evicted",
    removalPending: true,
    plainSha256: row.blob.plainSha256,
    plainSize: row.blob.plainSize,
    updatedAtMs: Date.now(),
  };
  attState.pinnedFiles = attState.pinnedFiles.filter((p) => p !== fold);
  const skipped = { ...(await engine.state.getScopeSkipped()) };
  skipped[path] = {
    materializedSha256: row.blob.plainSha256,
    kind: "put",
  };
  await engine.state.commit({
    attachmentState: attState,
    scopeSkipped: skipped,
  });

  checkAbort(opts?.signal);
  if (engine.disk.evictLocal) {
    await engine.disk.evictLocal(phys, row.blob.plainSha256);
  } else {
    await engine.disk.apply(
      { kind: "delete", path: phys, baseBlob: row.blob },
      undefined,
      row.blob.plainSha256
    );
  }
  if (await engine.disk.read?.(phys))
    throw new Error("释放时本地附件发生变化，等待重新对账");
  const finished = await engine.state.getAttachmentState();
  const entry = finished.entries[path];
  if (entry?.removalPending && entry.plainSha256 === digest) {
    delete entry.removalPending;
    await engine.state.setAttachmentState(finished);
  }
  return { path, freedBytes: row.blob.plainSize };
}

export async function evictFolder(
  engine: SyncEngine,
  folderPath: string,
  opts?: { signal?: AbortSignal }
): Promise<FolderEvictResult> {
  const folderFold = normalizeAttachmentFolder(folderPath);
  if (!folderFold) throw new Error("请选择有效的子目录");
  const candidates = [...engine.state.files.keys()]
    .filter((p) => {
      try {
        return pathMatchesFolder(normalizeSyncPath(p).foldPath, folderFold);
      } catch {
        return false;
      }
    })
    .sort();
  const evicted: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let freedBytes = 0;
  for (const path of candidates) {
    checkAbort(opts?.signal);
    try {
      const result = await evictAttachment(engine, path, opts);
      evicted.push(result.path);
      freedBytes += result.freedBytes;
    } catch (err) {
      skipped.push({
        path,
        reason: err instanceof Error ? err.message : "跳过",
      });
    }
  }
  return { evicted, skipped, freedBytes };
}

export async function pinAttachment(
  engine: SyncEngine,
  rawPath: string,
  pinned: boolean,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (progress: SyncProgress) => void;
  }
): Promise<DownloadResult | { path: string; pinned: boolean }> {
  const path = normalizeSyncPath(rawPath).path;
  const fold = normalizeSyncPath(rawPath).foldPath;
  assertNotIgnored(engine, path);
  const attState = cloneAttachmentState(
    await engine.state.getAttachmentState()
  );
  if (!pinned) {
    attState.pinnedFiles = attState.pinnedFiles.filter((p) => p !== fold);
    await engine.state.setAttachmentState(attState);
    return { path, pinned: false };
  }
  if (!attState.pinnedFiles.includes(fold)) {
    attState.pinnedFiles.push(fold);
    attState.pinnedFiles.sort();
  }
  await engine.state.setAttachmentState(attState);
  if (!engine.state.files.has(path)) return { path, pinned: true };
  return downloadAttachment(engine, path, {
    signal: opts?.signal,
    pin: true,
    onProgress: opts?.onProgress,
  });
}

export async function pinFolder(
  engine: SyncEngine,
  folderPath: string,
  pinned: boolean,
  opts?: {
    signal?: AbortSignal;
    onProgress?: (progress: SyncProgress) => void;
  }
): Promise<FolderDownloadResult | { folder: string; pinned: boolean }> {
  const folderFold = normalizeAttachmentFolder(folderPath);
  if (!folderFold) throw new Error("请选择有效的子目录");
  const attState = cloneAttachmentState(
    await engine.state.getAttachmentState()
  );
  if (!pinned) {
    attState.pinnedFolders = attState.pinnedFolders.filter(
      (dir) => dir !== folderFold
    );
    await engine.state.setAttachmentState(attState);
    return { folder: folderFold, pinned: false };
  }
  if (!attState.pinnedFolders.includes(folderFold)) {
    attState.pinnedFolders.push(folderFold);
    attState.pinnedFolders.sort();
  }
  for (const key of Object.keys(attState.entries)) {
    try {
      if (pathMatchesFolder(normalizeSyncPath(key).foldPath, folderFold))
        delete attState.entries[key];
    } catch {}
  }
  await engine.state.setAttachmentState(attState);

  const pfOwnership = PhysicalOwnershipTable.build({
    caseAliases: await engine.state.getCaseAliases(),
  });
  const missing: { path: string; size: number }[] = [];
  for (const [path, row] of engine.state.files) {
    try {
      if (!pathMatchesFolder(normalizeSyncPath(path).foldPath, folderFold))
        continue;
    } catch {
      continue;
    }
    if (engine.disk.ignored?.(path)) continue;
    const phys = pfOwnership.resolvePhysicalForRead(path);
    if (phys === null) {
      missing.push({ path, size: row.blob.plainSize });
      continue;
    }
    const local = await engine.disk.size?.(phys);
    if (local === null || local === undefined)
      missing.push({ path, size: row.blob.plainSize });
  }
  missing.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const ctx = {
    doneFiles: 0,
    totalFiles: missing.length,
    doneBytes: 0,
    totalBytes: missing.reduce((sum, item) => sum + item.size, 0),
    meter: new SpeedMeter(),
  };
  ctx.meter.reset(0);
  const downloaded: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let bytes = 0;
  for (const item of missing) {
    checkAbort(opts?.signal);
    try {
      const res = await downloadAttachment(engine, item.path, {
        signal: opts?.signal,
        onProgress: opts?.onProgress,
        batchContext: ctx,
      });
      if (res.status === "downloaded") {
        downloaded.push(res.path);
        bytes += res.size;
      }
      ctx.doneFiles++;
      ctx.doneBytes += item.size;
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      skipped.push({
        path: item.path,
        reason: err instanceof Error ? err.message : "下载失败",
      });
    }
  }
  return { downloaded, skipped, bytes };
}

export async function buildAttachmentOverview(
  engine: SyncEngine,
  localPaths: ReadonlySet<string>
): Promise<AttachmentOverview> {
  const attState = await engine.state.getAttachmentState();
  const scopeSkipped = await engine.state.getScopeSkipped();
  const notDownloaded: AttachmentItemView[] = [];
  const evicted: AttachmentItemView[] = [];
  const pinnedFiles: AttachmentItemView[] = [];
  let totalNotDownloadedBytes = 0;
  let totalEvictedBytes = 0;

  for (const [path, row] of engine.state.files) {
    const localExists = localPaths.has(path);
    const exceeds =
      engine.disk.exceedsLimit?.(row.blob.plainSize, path) === true;
    const status = deriveAttachmentStatus({
      path,
      localExists,
      tracked: true,
      state: attState,
      scopeSkipped: path in scopeSkipped,
      exceedsLimit: exceeds,
    });
    const pinned = isAttachmentFilePinned(attState, path);
    const entry = attState.entries[path];
    const view: AttachmentItemView = {
      path,
      size: row.blob.plainSize,
      status,
      pinned,
      localExists,
      ...(entry?.updatedAtMs ? { updatedAtMs: entry.updatedAtMs } : {}),
    };
    if (status === "not-downloaded") {
      notDownloaded.push(view);
      totalNotDownloadedBytes += row.blob.plainSize;
    } else if (status === "evicted") {
      evicted.push(view);
      totalEvictedBytes += row.blob.plainSize;
    }
    if (pinned) pinnedFiles.push(view);
  }
  const bySizeDesc = (a: AttachmentItemView, b: AttachmentItemView) =>
    b.size - a.size || (a.path < b.path ? -1 : 1);
  notDownloaded.sort(bySizeDesc);
  evicted.sort(bySizeDesc);
  pinnedFiles.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    notDownloaded,
    evicted,
    pinnedFiles,
    pinnedFolders: [...attState.pinnedFolders].sort(),
    totalNotDownloadedBytes,
    totalEvictedBytes,
  };
}
