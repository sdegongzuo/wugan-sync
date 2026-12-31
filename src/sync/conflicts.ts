import { normalizeSyncPath } from "../core/path";
import type {
  BlobRef,
  Commit,
  ConflictEntry,
  ConflictVersion,
} from "../core/schema";
import { versionCovered } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../crypto/bytes";
import type { PendingResolution } from "../local/state-store";
import { checkAbort } from "../remote/store";
import { shortConflictPath } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import { blobKey, commitKey, readCommit, required } from "./protocol";

export type ResolveAction =
  | { kind: "keep-current" }
  | { kind: "take-other" }
  | { kind: "concat" }
  | { kind: "custom"; text: string }
  | { kind: "save-copy" };

export interface LoadedConflict {
  entry: ConflictEntry;
  currentBytes: Bytes;
  otherBytes: Bytes;
  currentText?: string;
  otherText?: string;
  isText: boolean;
  canConcat: boolean;
}

const structuredTextExts = [
  ".json",
  ".canvas",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".svg",
  ".base",
];
export function isStructuredTextPath(path: string): boolean {
  const lower = path.toLowerCase();
  return structuredTextExts.some((ext) => lower.endsWith(ext));
}
export function canConcatConflict(
  loaded: Pick<LoadedConflict, "isText" | "currentText" | "otherText"> & {
    entry: Pick<ConflictEntry, "path">;
  }
): boolean {
  return (
    loaded.isText &&
    loaded.currentText !== undefined &&
    loaded.otherText !== undefined &&
    !isStructuredTextPath(loaded.entry.path)
  );
}

export interface RemoteOverwritePlan {
  action: "take-other" | "keep-current";
  version: ConflictVersion;
  changesDisk: boolean;
}

export interface BatchOverwriteResult {
  resolved: string[];
  failed?: { entryId: string; path: string; error: unknown };
}

export interface FileOverwriteResult {
  path: string;
  status: "overwritten" | "unchanged" | "resolved-conflict";
  deviceId?: string;
}

export function remoteOverwritePlan(
  entry: ConflictEntry,
  selfDeviceId: string
): RemoteOverwritePlan {
  if (entry.mode === "local-held")
    return { action: "take-other", version: entry.other, changesDisk: true };
  if (
    entry.current.deviceId === selfDeviceId &&
    entry.other.deviceId !== selfDeviceId
  )
    return { action: "take-other", version: entry.other, changesDisk: true };
  return { action: "keep-current", version: entry.current, changesDisk: false };
}

export function encodeBytesBase64(data: Bytes) {
  let out = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    const chunk = data.subarray(i, Math.min(i + 0x8000, data.length));
    out += String.fromCharCode(...chunk);
  }
  return btoa(out);
}
export function decodeBytesBase64(b64: string): Bytes {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function conflictId(
  path: string,
  otherDeviceId: string,
  kind: ConflictEntry["kind"]
) {
  return `${path}\u0000${kind}\u0000${otherDeviceId}`;
}
export function versionCoveredBy(version: ConflictVersion, c: Commit) {
  return versionCovered(c, version.deviceId, version.seq);
}
function convergedSuperseded(
  entry: ConflictEntry,
  c: Commit,
  diskDigest?: string | null
) {
  const currentCovered = versionCoveredBy(entry.current, c);
  const otherCovered = versionCoveredBy(entry.other, c);
  if (currentCovered && otherCovered) return true;
  if (!diskDigest) return false;
  return (
    (entry.current.seq === undefined &&
      diskDigest === entry.current.plainSha256 &&
      otherCovered) ||
    (entry.other.seq === undefined &&
      diskDigest === entry.other.plainSha256 &&
      currentCovered)
  );
}
export function supersededConflicts(
  conflicts: Iterable<ConflictEntry>,
  path: string,
  c: Commit,
  diskDigest?: string | null
) {
  const remove: string[] = [];
  for (const entry of conflicts) {
    if (entry.path !== path) continue;
    if (
      entry.mode === "converged"
        ? convergedSuperseded(entry, c, diskDigest)
        : versionCoveredBy(entry.other, c) ||
          (diskDigest !== undefined &&
            diskDigest !== null &&
            diskDigest === entry.other.plainSha256)
    )
      remove.push(entry.id);
  }
  return remove;
}
async function loadBlob(
  engine: SyncEngine,
  blob: BlobRef,
  signal?: AbortSignal
): Promise<Bytes> {
  if (blob.kind === "single") {
    const cached = await engine.state.readText(blob.blobId);
    if (cached !== undefined) return utf8(cached);
  }
  return unpackFile(
    engine.session.keys,
    engine.session.vaultId,
    blob,
    (hash) =>
      required(engine.remote, blobKey(hash, engine.session.epochId), signal),
    engine.chunkWidth,
    engine.session.epochId
  );
}
export async function loadVersionBytes(
  engine: SyncEngine,
  path: string,
  version: ConflictVersion,
  preferDisk: boolean,
  signal?: AbortSignal,
  diskSnapshot?: { data: Bytes } | null
): Promise<Bytes> {
  if (preferDisk) {
    if (diskSnapshot !== undefined) {
      if (diskSnapshot) return diskSnapshot.data;
      throw new Error("无法读取冲突版本内容");
    }
    const live = await engine.disk.read?.(path);
    if (live) return live.data;
  }
  if (version.inlineBase64 !== undefined)
    return decodeBytesBase64(version.inlineBase64);
  if (version.blob) return loadBlob(engine, version.blob, signal);
  const live = await engine.disk.read?.(path);
  if (live) return live.data;
  throw new Error("无法读取冲突版本内容");
}
function tryDecodeText(path: string, bytes: Bytes) {
  if (bytes.includes(0)) return;
  const lower = path.toLowerCase();
  const textExt =
    lower.endsWith(".md") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".json") ||
    lower.endsWith(".canvas") ||
    lower.endsWith(".css") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml");
  if (!textExt && bytes.length > 256 * 1024) return;
  try {
    return decode(bytes);
  } catch {
    return;
  }
}
export async function loadConflictBaseBytes(
  engine: SyncEngine,
  entry: ConflictEntry,
  signal?: AbortSignal
): Promise<Bytes | null> {
  try {
    if (entry.baseVersion)
      return await loadVersionBytes(
        engine,
        entry.path,
        entry.baseVersion,
        false,
        signal
      );
    if (!entry.baseUnavailable && entry.baseBlob)
      return await loadBlob(engine, entry.baseBlob, signal);
    return null;
  } catch {
    return null;
  }
}

export async function loadConflict(
  engine: SyncEngine,
  entry: ConflictEntry,
  signal?: AbortSignal,
  diskSnapshot?: { data: Bytes } | null
): Promise<LoadedConflict> {
  const currentBytes = await loadVersionBytes(
    engine,
    entry.path,
    entry.current,
    entry.mode === "local-held",
    signal,
    diskSnapshot
  );
  const otherBytes = await loadVersionBytes(
    engine,
    entry.path,
    entry.other,
    false,
    signal
  );
  const currentText = tryDecodeText(entry.path, currentBytes);
  const otherText = tryDecodeText(entry.path, otherBytes);
  const isText = currentText !== undefined && otherText !== undefined;
  return {
    entry,
    currentBytes,
    otherBytes,
    currentText,
    otherText,
    isText,
    canConcat: isText && !isStructuredTextPath(entry.path),
  };
}
function numbered(path: string, n: number) {
  const dot = path.lastIndexOf(".");
  const pos = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return `${path.slice(0, pos)}-${n}${path.slice(pos)}`;
}
async function availableCopyPath(
  engine: SyncEngine,
  path: string,
  atMs: number
) {
  const base = normalizeSyncPath(shortConflictPath(path, atMs)).path;
  for (let n = 0; n < 1000; n++) {
    const candidate = n === 0 ? base : numbered(base, n);
    const fold = candidate.toLowerCase();
    if (
      !engine.state.files.has(candidate) &&
      ![...engine.state.files.values()].some((row) => row.foldPath === fold) &&
      !(await engine.disk.read?.(candidate))
    )
      return candidate;
  }
  throw new Error("无法生成冲突副本文件名");
}
function blobRef(data: Bytes, digest: string): BlobRef {
  return {
    kind: "single",
    blobId: digest,
    plainSha256: digest,
    plainSize: data.length,
    cipherSize: data.length,
  };
}
async function failResolution(
  engine: SyncEngine,
  message: string
): Promise<never> {
  await engine.state.commit({ resolution: null });
  throw new Error(message);
}
async function ensurePlannedDisk(
  engine: SyncEngine,
  path: string,
  bytes: Bytes,
  plannedSha: string,
  baseSha: string | null,
  mtimeMs: number
) {
  const actual = await engine.disk.read?.(path);
  const actualSha = actual ? await sha256(actual.data) : null;
  if (actualSha === plannedSha) return;
  if (actualSha !== baseSha)
    await failResolution(
      engine,
      "冲突解决中断后文件已被再次修改，已保留当前内容，请重新确认解决方式"
    );
  await engine.disk.apply(
    { kind: "put", path, blob: blobRef(bytes, plannedSha), mtimeMs },
    bytes,
    actualSha
  );
}
async function commitMatches(
  engine: SyncEngine,
  seq: number,
  path: string,
  sha: string,
  signal?: AbortSignal
) {
  const obj = await engine.remote.get(
    commitKey(engine.deviceId, seq, engine.session.epochId),
    {
      signal,
    }
  );
  if (!obj) return false;
  let commit: Commit;
  try {
    commit = await readCommit(
      engine.session,
      new Uint8Array(obj.body),
      engine.deviceId,
      seq
    );
  } catch {
    return failResolution(
      engine,
      "冲突解决提交身份不一致，已保留冲突，请重新确认解决方式"
    );
  }
  const matched = commit.ops.some(
    (op) => op.kind === "put" && op.path === path && op.blob.plainSha256 === sha
  );
  if (!matched)
    return failResolution(
      engine,
      "冲突解决提交内容与预期不一致，已保留冲突，请重新确认解决方式"
    );
  return true;
}
async function ensurePublished(
  engine: SyncEngine,
  res: PendingResolution,
  seq: number,
  path: string,
  bytes: Bytes,
  sha: string,
  signal?: AbortSignal
) {
  if (await commitMatches(engine, seq, path, sha, signal)) return;
  const seen = (await engine.state.getSeen())?.[engine.deviceId] ?? 0;
  if (seen >= seq || seen + 1 !== seq)
    await failResolution(
      engine,
      "冲突解决提交序号已被其他变更占用，已保留冲突，请重新确认解决方式"
    );
  await engine.pushResolution(path, bytes, res.now, signal);
  if (!(await commitMatches(engine, seq, path, sha, signal)))
    await failResolution(
      engine,
      "冲突解决提交未生成预期内容，已保留冲突，请重新确认解决方式"
    );
}
async function resumeResolution(
  engine: SyncEngine,
  initial: PendingResolution,
  signal?: AbortSignal
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  await engine.precheckHeadRollbacks(signal);
  const { state } = engine;
  if ((await state.outbox()).length) await engine.recover(signal, true);
  let res = initial;
  const entry = state.conflicts.get(initial.entryId);
  if (!entry) {
    await state.commit({ resolution: null });
    return { path: initial.path, copyPath: initial.copyPath };
  }
  const persist = async (patch: Partial<typeof res>) => {
    res = { ...res, ...patch };
    checkAbort(signal);
    await state.commit({ resolution: res });
  };
  if (res.copyPath && res.copyBytes) {
    const copySha = res.copySha256 ?? (await sha256(res.copyBytes));
    await ensurePlannedDisk(
      engine,
      res.copyPath,
      res.copyBytes,
      copySha,
      null,
      res.now
    );
    if (res.phase === "prepared") {
      const seen = (await state.getSeen())?.[engine.deviceId] ?? 0;
      await persist({ phase: "copying", copySeq: res.copySeq ?? seen + 1 });
    }
    if (res.phase === "copying") {
      if (!res.copySeq) {
        const seen = (await state.getSeen())?.[engine.deviceId] ?? 0;
        await persist({ copySeq: seen + 1 });
      }
      await ensurePublished(
        engine,
        res,
        res.copySeq as number,
        res.copyPath,
        res.copyBytes,
        copySha,
        signal
      );
      await persist({ phase: "copy-pushed" });
    } else if (
      res.copySeq &&
      !(await commitMatches(engine, res.copySeq, res.copyPath, copySha, signal))
    )
      await failResolution(
        engine,
        "冲突副本提交缺失，已保留冲突，请重新确认解决方式"
      );
  } else if (res.phase === "copying") {
    await persist({ phase: "copy-pushed" });
  }
  await ensurePlannedDisk(
    engine,
    res.path,
    res.nextBytes,
    res.mainSha256,
    res.diskSha256,
    res.now
  );
  if (res.phase !== "pushing") {
    if (entry.mode === "local-held" && entry.other.blob && entry.other.seq) {
      await state.commit({
        files: [
          {
            path: entry.path,
            blob: entry.other.blob,
            mtimeMs: entry.other.createdAtMs,
            lastCommit: {
              deviceId: entry.other.deviceId,
              seq: entry.other.seq,
              createdAtMs: entry.other.createdAtMs,
            },
          },
        ],
      });
    }
    const seen = (await state.getSeen())?.[engine.deviceId] ?? 0;
    await persist({ phase: "pushing", mainSeq: res.mainSeq ?? seen + 1 });
  }
  if (!res.mainSeq) {
    const seen = (await state.getSeen())?.[engine.deviceId] ?? 0;
    await persist({ mainSeq: seen + 1 });
  }
  await ensurePublished(
    engine,
    res,
    res.mainSeq as number,
    res.path,
    res.nextBytes,
    res.mainSha256,
    signal
  );
  await state.commit({ removeConflicts: [entry.id], resolution: null });
  return { path: res.path, copyPath: res.copyPath };
}
export async function resumePendingResolution(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  engine.assertWritable();
  const pending = await engine.state.getResolution();
  if (!pending) return;
  await resumeResolution(engine, pending, signal);
}
export async function resolveConflict(
  engine: SyncEngine,
  entryId: string,
  action: ResolveAction,
  signal?: AbortSignal
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const pending = await engine.state.getResolution();
  if (pending) {
    if (pending.entryId !== entryId)
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    return resumeResolution(engine, pending, signal);
  }
  const entry = engine.state.conflicts.get(entryId);
  if (!entry) throw new Error("冲突记录已不存在");
  checkAbort(signal);
  const baseline = engine.disk.read ? await engine.disk.read(entry.path) : null;
  const baselineSha = baseline ? await sha256(baseline.data) : null;
  checkAbort(signal);
  const loaded = await loadConflict(engine, entry, signal, baseline);
  checkAbort(signal);
  let nextBytes: Bytes;
  let copyPath: string | undefined;
  let copyBytes: Bytes | undefined;
  if (action.kind === "save-copy") {
    copyPath = await availableCopyPath(
      engine,
      entry.path,
      entry.other.createdAtMs
    );
    copyBytes = loaded.otherBytes;
    nextBytes = loaded.currentBytes;
  } else if (action.kind === "keep-current") {
    nextBytes = loaded.currentBytes;
  } else if (action.kind === "take-other") {
    nextBytes = loaded.otherBytes;
  } else if (action.kind === "concat") {
    if (
      !loaded.isText ||
      loaded.currentText === undefined ||
      loaded.otherText === undefined
    )
      throw new Error("二进制文件不支持拼接合并");
    if (isStructuredTextPath(entry.path))
      throw new Error(
        "结构化文件不支持上下拼接，请保留单版、另存副本或手动编辑"
      );
    const first = loaded.currentText.replace(/\n+$/, "");
    const second = loaded.otherText.replace(/^\n+/, "");
    nextBytes = utf8(
      first && second ? `${first}\n\n${second}` : first || second
    );
  } else {
    nextBytes = utf8(action.text);
  }
  const live = await engine.disk.read?.(entry.path);
  const liveSha = live ? await sha256(live.data) : null;
  if (liveSha !== baselineSha)
    throw new Error(
      "读取冲突版本期间文件已被修改，已保留当前内容，请重新确认解决方式"
    );
  const now = Date.now();
  const resolution: PendingResolution = {
    entryId,
    phase: "prepared",
    path: entry.path,
    nextBytes,
    diskSha256: baselineSha,
    mainSha256: await sha256(nextBytes),
    now,
    ...(copyPath && copyBytes
      ? { copyPath, copyBytes, copySha256: await sha256(copyBytes) }
      : {}),
  };
  checkAbort(signal);
  await engine.state.commit({ resolution });
  return resumeResolution(engine, resolution, signal);
}

export async function resolveConflictWithRemote(
  engine: SyncEngine,
  entryId: string,
  signal?: AbortSignal
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const pending = await engine.state.getResolution();
  if (pending) {
    if (pending.entryId !== entryId)
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    return resumeResolution(engine, pending, signal);
  }
  const entry = engine.state.conflicts.get(entryId);
  if (!entry) throw new Error("冲突记录已不存在");
  const plan = remoteOverwritePlan(entry, engine.deviceId);
  return resolveConflict(engine, entryId, { kind: plan.action }, signal);
}

export async function resolveAllConflictsWithRemote(
  engine: SyncEngine,
  entryIds: string[],
  signal?: AbortSignal,
  onProgress?: (done: number, total: number, path: string) => void
): Promise<BatchOverwriteResult> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const uniqueIds = [...new Set(entryIds)].filter((id) =>
    engine.state.conflicts.has(id)
  );
  if (!uniqueIds.length) return { resolved: [] };
  const pending = await engine.state.getResolution();
  if (pending) {
    const idx = uniqueIds.indexOf(pending.entryId);
    if (idx < 0) throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
    if (idx > 0) {
      uniqueIds.splice(idx, 1);
      uniqueIds.unshift(pending.entryId);
    }
  }
  const total = uniqueIds.length;
  const resolved: string[] = [];
  for (const id of uniqueIds) {
    checkAbort(signal);
    const entry = engine.state.conflicts.get(id);
    if (!entry) continue;
    onProgress?.(resolved.length, total, entry.path);
    try {
      await resolveConflictWithRemote(engine, id, signal);
      resolved.push(entry.path);
    } catch (error) {
      return { resolved, failed: { entryId: id, path: entry.path, error } };
    }
  }
  onProgress?.(resolved.length, total, "");
  return { resolved };
}

export async function overwriteFileFromRemote(
  engine: SyncEngine,
  input: string,
  signal?: AbortSignal
): Promise<FileOverwriteResult> {
  const target = normalizeSyncPath(input).path;
  if (await engine.state.getResolution())
    throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  if (engine.disk.ignored?.(target)) throw new Error("当前文件不在同步范围");
  checkAbort(signal);
  await engine.pull(signal);
  checkAbort(signal);
  const matching = [...engine.state.conflicts.values()].filter(
    (entry) => entry.path === target
  );
  if (matching.length) {
    const firstPlan = remoteOverwritePlan(matching[0], engine.deviceId);
    const batch = await resolveAllConflictsWithRemote(
      engine,
      matching.map((entry) => entry.id),
      signal
    );
    if (batch.failed) throw batch.failed.error;
    return {
      path: target,
      status: "resolved-conflict",
      deviceId: firstPlan.version.deviceId,
    };
  }
  const row = engine.state.files.get(target);
  if (!row) throw new Error("云端暂无此文件，无法覆盖本地");
  if (engine.disk.exceedsLimit?.(row.blob.plainSize, target))
    throw new Error("云端文件超过当前同步大小上限");
  const local = engine.disk.read ? await engine.disk.read(target) : null;
  const expected = local ? await sha256(local.data) : null;
  const skipped = await engine.state.getScopeSkipped();
  const clearSkip = async (mtimeMs: number) => {
    const hasSkip = target in skipped;
    if (!hasSkip && mtimeMs === row.mtimeMs) return;
    const nextSkipped = hasSkip ? { ...skipped } : undefined;
    if (nextSkipped) delete nextSkipped[target];
    await engine.state.commit({
      files: [{ ...row, mtimeMs }],
      ...(nextSkipped ? { scopeSkipped: nextSkipped } : {}),
    });
  };
  if (local && expected === row.blob.plainSha256) {
    await clearSkip(local.mtimeMs);
    return {
      path: target,
      status: "unchanged",
      deviceId: row.lastCommit.deviceId,
    };
  }
  checkAbort(signal);
  const bytes = await loadBlob(engine, row.blob, signal);
  if ((await sha256(bytes)) !== row.blob.plainSha256)
    throw new Error("云端文件内容校验失败");
  checkAbort(signal);
  const live = engine.disk.read ? await engine.disk.read(target) : null;
  const liveHash = live ? await sha256(live.data) : null;
  if (liveHash !== expected)
    throw new Error("拉取云端版本期间文件已被修改，已取消覆盖");
  await engine.disk.apply(
    { kind: "put", path: target, blob: row.blob, mtimeMs: row.mtimeMs },
    bytes,
    expected
  );
  const after = engine.disk.read ? await engine.disk.read(target) : null;
  await clearSkip(after?.mtimeMs ?? row.mtimeMs);
  return {
    path: target,
    status: "overwritten",
    deviceId: row.lastCommit.deviceId,
  };
}
