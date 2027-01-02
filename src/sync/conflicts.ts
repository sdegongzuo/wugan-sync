import { cloneAttachmentState } from "../core/attachments";
import { isBlameTextPath } from "../core/blame";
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
import {
  type ConflictRole,
  type PendingResolution,
  PULL_PLAN,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { AdmissionState } from "./admission";
import { admitHashKey } from "./admission";
import { isAdmissionActive, readAdmission } from "./admission-io";
import {
  isRecordLineBlameEnabled,
  loadCommitBlame,
  resolveLocalOriginsForMerge,
  stageResolutionBlame,
} from "./blame";
import { shortConflictPath } from "./conflict-resolver";
import { HELD_CANONICAL_PENDING_META_KEY, type SyncEngine } from "./engine";
import {
  isRetainedHeldRecord,
  matchesRetainedConfirmation,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedRecordConfirmation,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import { materializationOrigin } from "./epoch-materialization";
import { loadEpochTreeAtFrontier } from "./epoch-root";
import { sameLogicalRow } from "./logical-reduce";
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
    (hash, chunk) =>
      required(
        engine.remote,
        blobKey(hash, engine.session.epochId),
        signal,
        undefined,
        chunk
      ),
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
  diskSnapshot?: { data: Bytes } | null,
  conflictRef?: { id: string; role: ConflictRole }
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
  if (conflictRef) {
    const raw = await engine.state.readConflictVersionBytes(
      conflictRef.id,
      conflictRef.role
    );
    if (raw !== undefined) return raw;
  }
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
        signal,
        undefined,
        { id: entry.id, role: "base" }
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
    diskSnapshot,
    { id: entry.id, role: "current" }
  );
  const otherBytes = await loadVersionBytes(
    engine,
    entry.path,
    entry.other,
    false,
    signal,
    undefined,
    { id: entry.id, role: "other" }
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
async function retainedRecordsForPath(
  state: SyncEngine["state"],
  path: string
): Promise<RetainedUnrecoveredRecord[]> {
  return state.getRetainedUnrecovered().filter((r) => r.path === path);
}
// 11-9 清理仅移除被 confirmation 精确绑定的 held 记录；纯归档与其他未确认记录不动
async function removeRetainedRecords(
  state: SyncEngine["state"],
  confirmed: RetainedRecordConfirmation[]
) {
  if (!confirmed.length) return {};
  const all = state.getRetainedUnrecovered();
  if (!all.length) return {};
  const remaining = all.filter((r) => {
    if (!isRetainedHeldRecord(r)) return true;
    return !confirmed.some((c) => matchesRetainedConfirmation(r, c));
  });
  if (remaining.length === all.length) return {};
  return remaining.length
    ? { metaPut: { [RETAINED_UNRECOVERED_META_KEY]: remaining } }
    : { metaDelete: [RETAINED_UNRECOVERED_META_KEY] };
}
// 11-10 裁决授权必须逐条匹配当前 held 记录身份与内容摘要，不接受仅靠下标
function validateRetainedConfirmations(
  heldRecords: RetainedUnrecoveredRecord[],
  confirm: RetainedRecordConfirmation[] | undefined
) {
  if (!heldRecords.length) throw new Error("该路径不存在待裁决的保全记录");
  const list = confirm ?? [];
  if (list.length !== heldRecords.length)
    throw new Error(
      "该路径的待裁决保全记录必须逐条确认身份与内容摘要后再执行裁决"
    );
  const used = new Set<number>();
  for (const c of list) {
    const idx = heldRecords.findIndex(
      (r, i) => !used.has(i) && matchesRetainedConfirmation(r, c)
    );
    if (idx < 0)
      throw new Error(
        "保全记录确认信息与当前记录身份或内容摘要不一致，请重新查看后确认"
      );
    used.add(idx);
  }
}
// 12-5 已确认记录必须恰好覆盖当前全部 held 记录，不接受新增或缺失
function confirmationsCoverHeld(
  held: RetainedUnrecoveredRecord[],
  confirmed: RetainedRecordConfirmation[] | undefined
) {
  const list = confirmed ?? [];
  if (!list.length || held.length !== list.length) return false;
  const used = new Set<number>();
  for (const c of list) {
    const idx = held.findIndex(
      (r, i) => !used.has(i) && matchesRetainedConfirmation(r, c)
    );
    if (idx < 0) return false;
    used.add(idx);
  }
  return true;
}
function sameConfirmations(
  a: RetainedRecordConfirmation[],
  b: RetainedRecordConfirmation[]
) {
  const key = (c: RetainedRecordConfirmation) =>
    JSON.stringify([c.key, c.digest]);
  const sa = a.map(key).sort();
  const sb = b.map(key).sort();
  return (
    sa.length === sb.length && sa.every((value, index) => value === sb[index])
  );
}
function sameFrontier(a: Record<string, number>, b: Record<string, number>) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}
export async function hasHeldRetainedRecords(
  state: SyncEngine["state"],
  input: string
) {
  const path = normalizeSyncPath(input).path;
  return (await retainedRecordsForPath(state, path)).some(isRetainedHeldRecord);
}
function heldResolutionError(path: string) {
  return new Error(
    `路径「${path}」处于保全待裁决状态，请在同步状态面板逐条确认保全记录后选择保留本地或采用远端`
  );
}
export function resolutionActionKey(action: ResolveAction) {
  return JSON.stringify(
    action.kind === "custom"
      ? { kind: "custom", text: action.text }
      : { kind: action.kind }
  );
}
// 14-3 持久化授权类型互斥推断（兼容无类型旧记录），冲突字段组合一律拒绝继续
export function pendingResolutionKind(
  res: PendingResolution
): "history" | "retained" | "remote-latest" {
  const hasRetained = !!res.retainedPath;
  const hasRemoteLatest = !!res.remoteLatest;
  if (res.authorizationKind) {
    if (
      (res.authorizationKind === "retained") !== hasRetained ||
      (res.authorizationKind === "remote-latest") !== hasRemoteLatest ||
      (res.authorizationKind === "history" && (hasRetained || hasRemoteLatest))
    )
      throw new Error(
        "冲突解决授权记录类型不一致，已保留原记录，请重新确认解决方式"
      );
    return res.authorizationKind;
  }
  if (hasRetained && hasRemoteLatest)
    throw new Error(
      "冲突解决授权记录类型不一致，已保留原记录，请重新确认解决方式"
    );
  if (hasRetained) return "retained";
  if (hasRemoteLatest) return "remote-latest";
  return "history";
}
// 14-1 统一认证逻辑状态读取：E1/E2 与冻结前缀都只从认证树取当前逻辑行与并发 tips，禁止把 state.files 当 R
async function loadAuthenticatedTree(
  engine: SyncEngine,
  signal?: AbortSignal,
  admissionState?: AdmissionState
) {
  const ctx = {
    remote: engine.remote,
    state: engine.state,
    session: engine.session,
  };
  if (!(await isAdmissionActive(ctx, signal))) return null;
  const adm =
    admissionState ??
    (
      await readAdmission(ctx, {
        full: true,
        ...(signal ? { signal } : {}),
      })
    ).state;
  const tree = await loadEpochTreeAtFrontier({
    remote: engine.remote,
    state: engine.state,
    session: engine.session,
    ...(signal ? { signal } : {}),
    admissionState: adm,
    allowFrozen: true,
  });
  const seen = (await engine.state.getSeen()) ?? {};
  for (const [deviceId, seq] of Object.entries(tree.frontier)) {
    if ((seen[deviceId] ?? 0) < seq)
      throw new Error(
        "无法确认最新远端逻辑基线已完整应用，已保留取证记录，请稍后重试"
      );
  }
  return { tree, admission: adm };
}
// 10-6 人工裁决前拉取并核验 admitted 逻辑基线已被本地 seen 完整覆盖，且目标路径逻辑树与认证 frontier 一致
async function pullAndVerifyBaseline(
  engine: SyncEngine,
  signal?: AbortSignal,
  verifyPaths?: string[],
  recoveryPermit?: symbol
) {
  await engine.pull(signal, recoveryPermit ? { recoveryPermit } : undefined);
  const ctx = {
    remote: engine.remote,
    state: engine.state,
    session: engine.session,
  };
  if (!(await isAdmissionActive(ctx, signal))) return;
  const adm = await readAdmission(ctx, {
    full: true,
    ...(signal ? { signal } : {}),
  });
  const seen = (await engine.state.getSeen()) ?? {};
  for (const [deviceId, seq] of Object.entries(adm.state.admittedSeq)) {
    if ((seen[deviceId] ?? 0) < seq)
      throw new Error(
        "无法确认最新远端逻辑基线已完整应用，已保留保全记录，请稍后重试"
      );
  }
  // 14-2 规范化未真正完成前不得宣称逻辑基线就绪
  if (
    (await engine.state.getMeta<unknown>(HELD_CANONICAL_PENDING_META_KEY)) !=
    null
  )
    throw new Error("本地 held 逻辑基线规范化尚未完成，请稍后重试拉取");
  if (verifyPaths?.length) {
    const auth = await loadAuthenticatedTree(engine, signal, adm.state);
    if (auth)
      for (const p of verifyPaths) {
        if (!sameLogicalRow(auth.tree.files.get(p), engine.state.files.get(p)))
          throw new Error(
            "本地逻辑基线与已准入 frontier 不一致，已保留保全记录，请稍后重试"
          );
      }
  }
}
async function failResolution(
  engine: SyncEngine,
  message: string
): Promise<never> {
  if (!(await engine.state.outbox()).length)
    await engine.state.commit({ resolution: null });
  throw new Error(message);
}
async function ensurePlannedDelete(
  engine: SyncEngine,
  path: string,
  baseSha: string | null
) {
  const actual = await engine.disk.read?.(path);
  const actualSha = actual ? await sha256(actual.data) : null;
  if (actualSha === null) return;
  if (actualSha !== baseSha)
    await failResolution(
      engine,
      "冲突解决中断后文件已被再次修改，已保留当前内容，请重新确认解决方式"
    );
  await engine.disk.apply(
    { kind: "delete", path, ...(actual ? {} : {}) },
    undefined,
    actualSha
  );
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
  signal?: AbortSignal,
  kind: "put" | "delete" = "put"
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
  const matched = commit.ops.some((op) =>
    kind === "delete"
      ? op.kind === "delete" && op.path === path
      : op.kind === "put" && op.path === path && op.blob.plainSha256 === sha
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
  signal?: AbortSignal,
  recoveryPermit?: symbol
) {
  if (res.mainDeleted) {
    if (!engine.state.files.has(path)) return;
    if (await commitMatches(engine, seq, path, sha, signal, "delete")) return;
    const seen = (await engine.state.getSeen())?.[engine.deviceId] ?? 0;
    if (seen >= seq || seen + 1 !== seq)
      await failResolution(
        engine,
        "冲突解决提交序号已被其他变更占用，已保留冲突，请重新确认解决方式"
      );
    await engine.pushDeleteResolution(path, signal, recoveryPermit);
    if (!(await commitMatches(engine, seq, path, sha, signal, "delete")))
      await failResolution(
        engine,
        "冲突解决提交未生成预期内容，已保留冲突，请重新确认解决方式"
      );
    return;
  }
  if (await commitMatches(engine, seq, path, sha, signal)) return;
  const seen = (await engine.state.getSeen())?.[engine.deviceId] ?? 0;
  if (seen >= seq || seen + 1 !== seq)
    await failResolution(
      engine,
      "冲突解决提交序号已被其他变更占用，已保留冲突，请重新确认解决方式"
    );
  await engine.pushResolution(path, bytes, res.now, signal, recoveryPermit);
  if (!(await commitMatches(engine, seq, path, sha, signal)))
    await failResolution(
      engine,
      "冲突解决提交未生成预期内容，已保留冲突，请重新确认解决方式"
    );
}
async function resumeResolution(
  engine: SyncEngine,
  initial: PendingResolution,
  signal?: AbortSignal,
  opts?: { baselineVerified?: boolean; recoveryPermit?: symbol }
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal, opts?.recoveryPermit);
  await engine.precheckHeadRollbacks(signal);
  const { state } = engine;
  // 14-3 恢复前先校验持久化授权类型互斥，拒绝字段自相矛盾的记录
  pendingResolutionKind(initial);
  const verifyAuthority = async () => {
    if (initial.retainedPath) {
      const held = (await retainedRecordsForPath(state, initial.path)).filter(
        isRetainedHeldRecord
      );
      if (
        initial.retainedPath !== initial.path ||
        (initial.retainedEpochId ?? "") !== (engine.session.epochId ?? "") ||
        !confirmationsCoverHeld(held, initial.confirmedRetained)
      )
        throw new Error(
          "保全记录在裁决期间已发生变化，已保留原记录，请重新确认解决方式"
        );
    } else if (await hasHeldRetainedRecords(state, initial.path))
      throw heldResolutionError(initial.path);
  };
  await verifyAuthority();
  if ((await state.outbox()).length) {
    await engine.recover(signal, true, opts?.recoveryPermit);
    if ((await state.outbox()).length)
      throw new Error("裁决提交仍在等待准入，已保留授权和待发记录，请稍后重试");
  }
  let res = initial;
  if (res.retainedPath && !opts?.baselineVerified) {
    const ctx = {
      remote: engine.remote,
      state: engine.state,
      session: engine.session,
    };
    if (await isAdmissionActive(ctx, signal))
      await pullAndVerifyBaseline(
        engine,
        signal,
        [initial.path],
        opts?.recoveryPermit
      );
  }
  const entry = state.conflicts.get(initial.entryId);
  if (
    !entry &&
    !initial.retainedPath &&
    !initial.fileOverwrite &&
    !initial.remoteResolutionCommit
  ) {
    await state.commit({ resolution: null });
    return { path: initial.path, copyPath: initial.copyPath };
  }
  const persist = async (patch: Partial<typeof res>) => {
    res = { ...res, ...patch };
    checkAbort(signal);
    await state.commit({ resolution: res });
    return res;
  };
  if (res.retainedPath) {
    const path = res.path;
    const deviceId = engine.deviceId;
    const action = res.retainedAction;
    if (action !== "keep-local" && action !== "take-remote")
      throw new Error(
        "保全裁决记录缺少明确的裁决选择，已保留原记录，请重新确认解决方式"
      );
    await verifyAuthority();
    const diskSha = async () => {
      const live = (await engine.disk.read?.(path)) ?? null;
      return live ? await sha256(live.data) : null;
    };
    if (action === "keep-local") {
      const readOwnCommit = async (seq: number) => {
        const obj = await engine.remote.get(
          commitKey(deviceId, seq, engine.session.epochId),
          signal ? { signal } : {}
        );
        if (!obj) return null;
        const raw = new Uint8Array(obj.body) as Bytes;
        const hash = await sha256(raw);
        let commit: Commit;
        try {
          commit = await readCommit(engine.session, raw, deviceId, seq);
        } catch {
          return failResolution(
            engine,
            "裁决提交身份不一致，已保留保全记录，请重新确认解决方式"
          );
        }
        return { commit, hash };
      };
      const planMatches = (commit: Commit) =>
        commit.ops.some((op) =>
          res.mainDeleted
            ? op.kind === "delete" && op.path === path
            : op.kind === "put" &&
              op.path === path &&
              op.blob.plainSha256 === res.mainSha256 &&
              op.blob.plainSize === res.nextBytes.length
        );
      const verifyAdmittedHash = async (seq: number, hash: string) => {
        const ctx = {
          remote: engine.remote,
          state: engine.state,
          session: engine.session,
        };
        if (!(await isAdmissionActive(ctx, signal))) return;
        const adm = await readAdmission(ctx, {
          full: true,
          ...(signal ? { signal } : {}),
        });
        if ((adm.state.admittedSeq[deviceId] ?? 0) < seq)
          return failResolution(
            engine,
            "裁决提交尚未被 admission 准入，已保留保全记录，请稍后重试"
          );
        const expected = adm.state.admittedHashes.get(
          admitHashKey(deviceId, seq)
        );
        if (!expected || expected !== hash)
          return failResolution(
            engine,
            "裁决提交准入哈希与远端不符，已保留保全记录，请重新确认解决方式"
          );
      };
      const hasReceipt = async (seq: number) => {
        const seen = (await state.getSeen())?.[deviceId] ?? 0;
        if (seen < seq) return false;
        return !(await state.outbox()).some((row) => row.seq === seq);
      };
      let published = false;
      if (res.mainSeq) {
        const got = await readOwnCommit(res.mainSeq);
        if (got && planMatches(got.commit)) {
          if (res.mainCommitSha256 && res.mainCommitSha256 !== got.hash)
            await failResolution(
              engine,
              "裁决提交哈希与落账凭证不一致，已保留保全记录，请重新确认解决方式"
            );
          await verifyAdmittedHash(res.mainSeq, got.hash);
          if (!(await hasReceipt(res.mainSeq)))
            await failResolution(
              engine,
              "旧裁决提交缺少本地落账凭证，已保留保全记录，请重新确认解决方式"
            );
          if (!res.mainCommitSha256)
            await persist({ mainCommitSha256: got.hash });
          published = true;
        }
      }
      if (!published) {
        // 11-11 尚未发布时先核对远端逻辑基线与裁决时基线一致，避免把旧决定套用到后续版本
        const row = state.files.get(path);
        const currentBase = row?.blob.plainSha256 ?? null;
        if (
          res.plannedBaseSha256 !== undefined &&
          res.plannedBaseSha256 !== currentBase
        )
          await failResolution(
            engine,
            "远端在裁决完成前已更新，已保留保全记录，请重新确认解决方式"
          );
        if (res.mainDeleted && !state.files.has(path)) {
          if ((await diskSha()) !== res.diskSha256)
            await failResolution(
              engine,
              "冲突解决中断后文件已被再次修改，已保留当前内容，请重新确认解决方式"
            );
          await ensurePlannedDelete(engine, path, res.diskSha256);
        } else {
          if (res.mainDeleted) {
            const actual = await diskSha();
            if (actual !== null) {
              if (actual !== res.diskSha256)
                await failResolution(
                  engine,
                  "冲突解决中断后文件已被再次修改，已保留当前内容，请重新确认解决方式"
                );
              await ensurePlannedDelete(engine, path, res.diskSha256);
            }
          } else {
            const actual = await diskSha();
            if (actual !== res.mainSha256) {
              if (actual !== res.diskSha256)
                await failResolution(
                  engine,
                  "冲突解决中断后文件已被再次修改，已保留当前内容，请重新确认解决方式"
                );
              await ensurePlannedDisk(
                engine,
                path,
                res.nextBytes,
                res.mainSha256,
                res.diskSha256,
                res.now
              );
            }
          }
          if (!res.mainSeq) {
            const seen = (await state.getSeen())?.[deviceId] ?? 0;
            await persist({ phase: "pushing", mainSeq: seen + 1 });
          } else if (res.phase !== "pushing") {
            await persist({ phase: "pushing" });
          }
          await ensurePublished(
            engine,
            res,
            res.mainSeq as number,
            path,
            res.nextBytes,
            res.mainSha256,
            signal,
            opts?.recoveryPermit
          );
          const got = await readOwnCommit(res.mainSeq as number);
          if (!got || !planMatches(got.commit))
            return await failResolution(
              engine,
              "裁决提交未生成预期内容，已保留保全记录，请重新确认解决方式"
            );
          await verifyAdmittedHash(res.mainSeq as number, got.hash);
          await persist({ mainCommitSha256: got.hash });
        }
      }
    }
  }
  // 16-2 普通、单文件和保全裁决共用认证目标、发布核验及物化流程，保全授权仍单独核对。
  if (res.remoteLatest || res.retainedPath) {
    const path = res.path;
    const ctx = {
      remote: engine.remote,
      state: engine.state,
      session: engine.session,
    };
    await pullAndVerifyBaseline(
      engine,
      signal,
      res.retainedPath ? [path] : undefined,
      opts?.recoveryPermit
    );
    const diskSha = async () => {
      const live = (await engine.disk.read?.(path)) ?? null;
      return live ? await sha256(live.data) : null;
    };
    const ensureRemoteResolutionCommit = async () => {
      let rc = res.remoteResolutionCommit;
      if (!rc || rc.done) return;
      if (!rc.targetSha256)
        await failResolution(
          engine,
          "并发冲突裁决目标缺失，已保留冲突，请重新确认解决方式"
        );
      const targetSha = rc.targetSha256;
      const readOwnCommit = async (seq: number) => {
        const obj = await engine.remote.get(
          commitKey(engine.deviceId, seq, engine.session.epochId),
          signal ? { signal } : {}
        );
        if (!obj) return null;
        const raw = new Uint8Array(obj.body) as Bytes;
        const hash = await sha256(raw);
        let commit: Commit;
        try {
          commit = await readCommit(engine.session, raw, engine.deviceId, seq);
        } catch {
          return failResolution(
            engine,
            "并发冲突裁决提交身份不一致，已保留冲突，请重新确认解决方式"
          );
        }
        return { commit, hash };
      };
      const planMatches = (commit: Commit) =>
        commit.ops.length === 1 &&
        (!rc?.frontier || sameFrontier(rc.frontier, commit.seen)) &&
        commit.ops.some(
          (op) =>
            op.kind === "put" &&
            op.path === path &&
            op.blob.plainSha256 === targetSha
        );
      const verifyAdmitted = async (seq: number, hash: string) => {
        const admNow = await readAdmission(ctx, {
          full: true,
          ...(signal ? { signal } : {}),
        });
        if ((admNow.state.admittedSeq[engine.deviceId] ?? 0) < seq)
          await failResolution(
            engine,
            "并发冲突裁决提交尚未准入，已保留冲突，请稍后重试"
          );
        const expected = admNow.state.admittedHashes.get(
          admitHashKey(engine.deviceId, seq)
        );
        if (!expected || expected !== hash)
          await failResolution(
            engine,
            "并发冲突裁决提交准入哈希不符，已保留冲突，请重新确认解决方式"
          );
      };
      let published = false;
      if (rc.seq !== undefined) {
        const got = await readOwnCommit(rc.seq);
        if (got && (!rc.commitSha256 || !planMatches(got.commit)))
          return failResolution(
            engine,
            "裁决序号已存在其他提交或缺少候选凭证，已保留冲突"
          );
        if (got) {
          if (rc.commitSha256 && rc.commitSha256 !== got.hash)
            await failResolution(
              engine,
              "并发冲突裁决提交哈希与落账凭证不一致，已保留冲突，请重新确认解决方式"
            );
          await verifyAdmitted(rc.seq, got.hash);
          const seenNow =
            (await engine.state.getSeen())?.[engine.deviceId] ?? 0;
          if (seenNow < rc.seq)
            await failResolution(
              engine,
              "并发冲突裁决提交缺少本地落账凭证，已保留冲突，请稍后重试"
            );
          rc = { ...rc, done: true, commitSha256: got.hash };
          res = await persist({ remoteResolutionCommit: rc });
          published = true;
        }
      }
      if (!published) {
        if ((await diskSha()) !== res.diskSha256)
          return failResolution(
            engine,
            "裁决授权后文件已被再次修改，已保留当前内容，请重新确认解决方式"
          );
        const auth = await loadAuthenticatedTree(engine, signal);
        const canonical = auth?.tree.files.get(path) ?? null;
        if (
          !auth ||
          (rc.frontier && !sameFrontier(rc.frontier, auth.tree.frontier)) ||
          !canonical ||
          canonical.blob.plainSha256 !== targetSha
        )
          return await failResolution(
            engine,
            "并发冲突裁决目标已变化，已保留冲突，请重新确认解决方式"
          );
        const seenNow = (await engine.state.getSeen())?.[engine.deviceId] ?? 0;
        if (rc.seq === undefined) {
          rc = { ...rc, frontier: auth.tree.frontier, seq: seenNow + 1 };
          res = await persist({ remoteResolutionCommit: rc });
        } else if (seenNow >= rc.seq || seenNow + 1 !== rc.seq)
          await failResolution(
            engine,
            "并发冲突裁决提交序号已被占用，已保留冲突，请重新确认解决方式"
          );
        const bytes = await loadBlob(engine, canonical.blob, signal);
        if ((await sha256(bytes)) !== targetSha)
          await failResolution(
            engine,
            "并发冲突裁决内容校验失败，已保留冲突，请稍后重试"
          );
        await engine.pushResolution(
          path,
          bytes,
          canonical.mtimeMs,
          signal,
          opts?.recoveryPermit
        );
        const got = await readOwnCommit(rc.seq as number);
        if (!got || !planMatches(got.commit))
          return await failResolution(
            engine,
            "并发冲突裁决提交未生成预期内容，已保留冲突，请重新确认解决方式"
          );
        await verifyAdmitted(rc.seq as number, got.hash);
        rc = { ...rc, done: true, commitSha256: got.hash };
        res = await persist({ remoteResolutionCommit: rc });
      }
      // 裁决提交落账后重新拉取并核验认证树已无该路径并发 tip
      await pullAndVerifyBaseline(
        engine,
        signal,
        res.retainedPath ? [path] : undefined,
        opts?.recoveryPermit
      );
      const after = await loadAuthenticatedTree(engine, signal);
      if (after) {
        const row = after.tree.files.get(path) ?? null;
        if (
          after.tree.unresolvedConcurrentPaths.includes(path) ||
          (row?.blob.plainSha256 ?? null) !== targetSha
        )
          await failResolution(
            engine,
            "远端并发冲突尚未收敛，已保留冲突，请稍后重试"
          );
      }
    };
    let auth = await loadAuthenticatedTree(engine, signal);
    if (res.remoteLatest && !auth) throw new Error("无法确认认证云端状态");
    if (auth && auth.tree.unresolvedConcurrentPaths.includes(path)) {
      const canonical = auth.tree.files.get(path) ?? null;
      // 14-4 并发 tip 且采用结果为删除：无覆盖提交可形成，明确拒绝并保留冲突
      if (!canonical)
        return await failResolution(
          engine,
          "远端并发冲突当前采用结果为删除，无法安全覆盖并发版本，已保留冲突，请先处理并发版本"
        );
      if (res.retainedAction === "keep-local")
        return failResolution(engine, "仍有并发版本，请重新确认保全裁决");
      const existingRc = res.remoteResolutionCommit;
      if (existingRc && existingRc.targetSha256 !== canonical.blob.plainSha256)
        return failResolution(engine, "远端目标已变化，请重新确认裁决");
      if (!existingRc) {
        res = await persist({
          remoteResolutionCommit: {
            done: false,
            frontier: auth.tree.frontier,
            targetSha256: canonical.blob.plainSha256,
          },
        });
      }
      await ensureRemoteResolutionCommit();
      auth = await loadAuthenticatedTree(engine, signal);
    } else if (res.remoteResolutionCommit && !res.remoteResolutionCommit.done) {
      await ensureRemoteResolutionCommit();
      auth = await loadAuthenticatedTree(engine, signal);
    }
    if (res.remoteLatest && !auth) throw new Error("无法确认认证云端状态");
    if (auth && auth.tree.unresolvedConcurrentPaths.includes(path))
      await failResolution(
        engine,
        "远端并发冲突尚未收敛，已保留冲突，请稍后重试"
      );
    const frontier: Record<string, number> = auth
      ? { ...auth.tree.frontier }
      : {};
    const latestRow = auth
      ? (auth.tree.files.get(path) ?? null)
      : (engine.state.files.get(path) ?? null);
    const targetSha = latestRow?.blob.plainSha256 ?? null;
    const makePlan = (before: string | null, done = false) => ({
      frontier,
      target: latestRow
        ? {
            blob: latestRow.blob,
            mtimeMs: latestRow.mtimeMs,
            lastCommit: { ...latestRow.lastCommit },
          }
        : null,
      beforeSha256: before,
      targetSha256: targetSha,
      done,
    });
    const actualAtPlan = await diskSha();
    if (res.fileOverwrite && !latestRow)
      return failResolution(engine, "云端暂无此文件，无法覆盖本地");
    if (latestRow && engine.disk.exceedsLimit?.(latestRow.blob.plainSize, path))
      return failResolution(engine, "云端文件超过当前同步大小上限");
    let plan = res.retainedPath ? res.retainedFinalize : res.remoteFinalize;
    if (plan) {
      if ((plan.target?.blob.plainSha256 ?? null) !== plan.targetSha256)
        await failResolution(
          engine,
          "云端覆盖物化计划损坏，已保留冲突，请重新确认解决方式"
        );
      const origin = materializationOrigin(
        plan.beforeSha256,
        plan.targetSha256,
        actualAtPlan,
        plan.done
      );
      if (origin === "edited" || origin === "unknown")
        await failResolution(
          engine,
          "云端覆盖物化后文件已被再次修改，已保留当前内容，请重新确认解决方式"
        );
      if (
        !sameFrontier(plan.frontier, frontier) ||
        plan.targetSha256 !== targetSha
      ) {
        plan = makePlan(actualAtPlan, false);
        res = await persist(
          res.retainedPath
            ? { retainedFinalize: plan }
            : { remoteFinalize: plan }
        );
      }
    } else {
      if (actualAtPlan !== res.diskSha256)
        await failResolution(
          engine,
          "云端覆盖授权后文件已被再次修改，已保留当前内容，请重新确认解决方式"
        );
      plan = makePlan(res.diskSha256, false);
      res = await persist(
        res.retainedPath ? { retainedFinalize: plan } : { remoteFinalize: plan }
      );
    }
    const diskNow = await diskSha();
    const originNow = materializationOrigin(
      plan.beforeSha256,
      plan.targetSha256,
      diskNow,
      plan.done
    );
    if (originNow === "edited" || originNow === "unknown")
      await failResolution(
        engine,
        "云端覆盖物化后文件已被再次修改，已保留当前内容，请重新确认解决方式"
      );
    if (diskNow !== plan.targetSha256) {
      if (diskNow !== plan.beforeSha256)
        await failResolution(
          engine,
          "云端覆盖物化前文件发生变化，已保留当前内容，请重新确认解决方式"
        );
      const recheckBeforeWrite = async () => {
        await verifyAuthority();
        if (auth) {
          const current = await loadAuthenticatedTree(engine, signal);
          if (
            !current ||
            !sameFrontier(frontier, current.tree.frontier) ||
            current.tree.unresolvedConcurrentPaths.includes(path) ||
            !sameLogicalRow(
              current.tree.files.get(path),
              latestRow ?? undefined
            )
          )
            throw new Error("云端逻辑基线在物化前发生变化，已保留冲突，请重试");
        }
      };
      if (plan.target) {
        const bytes = await loadBlob(engine, plan.target.blob, signal);
        if ((await sha256(bytes)) !== plan.target.blob.plainSha256)
          await failResolution(
            engine,
            "云端最新版本内容校验失败，已保留冲突，请稍后重试"
          );
        await recheckBeforeWrite();
        await engine.disk.apply(
          {
            path,
            kind: "put",
            blob: plan.target.blob,
            mtimeMs: plan.target.mtimeMs,
          },
          bytes,
          diskNow
        );
      } else {
        await recheckBeforeWrite();
        await engine.disk.apply({ kind: "delete", path }, undefined, diskNow);
      }
      if ((await diskSha()) !== plan.targetSha256)
        await failResolution(
          engine,
          "云端覆盖物化写盘校验失败，已保留冲突，请重新确认解决方式"
        );
      plan = { ...plan, done: true };
      res = await persist(
        res.retainedPath ? { retainedFinalize: plan } : { remoteFinalize: plan }
      );
    } else if (!plan.done) {
      plan = { ...plan, done: true };
      res = await persist(
        res.retainedPath ? { retainedFinalize: plan } : { remoteFinalize: plan }
      );
    }
    const finalAuth = await loadAuthenticatedTree(engine, signal);
    if (
      auth &&
      (!finalAuth ||
        !sameFrontier(frontier, finalAuth.tree.frontier) ||
        finalAuth.tree.unresolvedConcurrentPaths.includes(path))
    )
      throw new Error("认证前沿已变化，请重试裁决");
    await verifyAuthority();
    if ((await diskSha()) !== plan.targetSha256)
      return failResolution(
        engine,
        "云端覆盖物化后文件已被再次修改，已保留当前内容，请重新确认解决方式"
      );
    const retainedPatch = res.retainedPath
      ? await removeRetainedRecords(state, res.confirmedRetained ?? [])
      : {};
    const skipped = await state.getScopeSkipped();
    const attachments = cloneAttachmentState(await state.getAttachmentState());
    const clearAttachment = path in attachments.entries;
    if (clearAttachment) delete attachments.entries[path];
    const clearSkip = (res.fileOverwrite || clearAttachment) && path in skipped;
    if (clearSkip) delete skipped[path];
    const removeIds = [...state.conflicts.values()]
      .filter(
        (c) => c.path === path && (!res.retainedPath || c.mode === "local-held")
      )
      .map((c) => c.id);
    await state.commit({
      ...(plan.target
        ? { files: [{ path, ...plan.target }] }
        : { removeFiles: [path] }),
      ...(removeIds.length ? { removeConflicts: removeIds } : {}),
      ...retainedPatch,
      ...(clearAttachment ? { attachmentState: attachments } : {}),
      ...(clearSkip ? { scopeSkipped: skipped } : {}),
      resolution: null,
    });
    return { path };
  }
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
        signal,
        opts?.recoveryPermit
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
  if (res.mainDeleted)
    await ensurePlannedDelete(engine, res.path, res.diskSha256);
  else
    await ensurePlannedDisk(
      engine,
      res.path,
      res.nextBytes,
      res.mainSha256,
      res.diskSha256,
      res.now
    );
  if (res.phase !== "pushing") {
    const existingRow = state.files.get(entry?.path ?? res.path);
    // 13-2 缺行可能是已认证删除，普通历史版本裁决绝不回填逻辑基线
    const rowCanRebase =
      !!entry &&
      entry.mode === "local-held" &&
      !!existingRow &&
      ((entry.baseBlob &&
        existingRow.blob.plainSha256 === entry.baseBlob.plainSha256) ||
        existingRow.blob.plainSha256 === entry.other.plainSha256);
    // 12-7 仅当逻辑基线缺行或仍为 base/other 时才允许回写 other，绝不覆盖已推进基线
    if (
      !res.retainedPath &&
      rowCanRebase &&
      entry.other.blob &&
      entry.other.seq
    ) {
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
    signal,
    opts?.recoveryPermit
  );
  // 9-15 显式人工裁决成功后才原子移除对应冲突记录；不清理未确认的归档/held 记录
  const removeIds = entry
    ? [entry.id]
    : [...state.conflicts.values()]
        .filter((c) => c.path === res.path && c.mode === "local-held")
        .map((c) => c.id);
  await state.commit({
    ...(removeIds.length ? { removeConflicts: removeIds } : {}),
    ...(res.mainDeleted ? { removeFiles: [res.path] } : {}),
    resolution: null,
  });
  return { path: res.path, copyPath: res.copyPath };
}
// 13-2/14-1 采用当前认证云端状态的唯一授权入口：读取认证逻辑行（条目不存=已删除），绑定授权前像后恢复物化
async function resolveLatestRemote(
  engine: SyncEngine,
  entry: { path: string; id: string; fileOverwrite?: true },
  signal?: AbortSignal
) {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const path = entry.path;
  const pending = await engine.state.getResolution();
  if (pending) {
    const kind = pendingResolutionKind(pending);
    if (kind === "retained") throw heldResolutionError(pending.path);
    // 14-3 admission 模式下云端最新入口绝不复用历史裁决授权
    if (kind === "history")
      throw new Error(
        "存在未完成的历史裁决操作，不能改用云端最新，请先按原选择重试原冲突"
      );
    if (
      !pending.remoteLatest ||
      pending.path !== path ||
      pending.entryId !== entry.id
    )
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    return resumeResolution(engine, pending, signal);
  }
  if (await hasHeldRetainedRecords(engine.state, path))
    throw heldResolutionError(path);
  await pullAndVerifyBaseline(engine, signal);
  if (await hasHeldRetainedRecords(engine.state, path))
    throw heldResolutionError(path);
  const auth = await loadAuthenticatedTree(engine, signal);
  if (!auth) throw new Error("无法确认认证云端状态");
  const row = auth.tree.files.get(path);
  const frontier = { ...auth.tree.frontier };
  // 14-4 多因果 tip 时目标仍按认证 canonical 行授权，但须在恢复状态机里先发布覆盖提交
  const multiTip = auth.tree.unresolvedConcurrentPaths.includes(path);
  if (multiTip && !row)
    throw new Error(
      "远端并发冲突当前采用结果为删除，无法安全覆盖并发版本，已保留冲突，请先处理并发版本"
    );
  if (entry.fileOverwrite && !row)
    throw new Error("云端暂无此文件，无法覆盖本地");
  const live = (await engine.disk.read?.(path)) ?? null;
  const liveSha = live ? await sha256(live.data) : null;
  checkAbort(signal);
  const targetSha = row?.blob.plainSha256 ?? null;
  const resolution: PendingResolution = {
    entryId: entry.id,
    ...(entry.fileOverwrite ? { fileOverwrite: true as const } : {}),
    phase: "prepared",
    path,
    nextBytes: new Uint8Array(),
    diskSha256: liveSha,
    mainSha256: targetSha ?? "0".repeat(64),
    now: Date.now(),
    authorizationKind: "remote-latest",
    remoteLatest: true,
    ...(multiTip
      ? {
          remoteResolutionCommit: {
            done: false,
            frontier,
            targetSha256: targetSha,
          },
        }
      : {
          remoteFinalize: {
            frontier,
            target: row
              ? {
                  blob: row.blob,
                  mtimeMs: row.mtimeMs,
                  lastCommit: { ...row.lastCommit },
                }
              : null,
            beforeSha256: liveSha,
            targetSha256: targetSha,
            done: false,
          },
        }),
  };
  checkAbort(signal);
  await engine.state.commit({ resolution });
  return resumeResolution(engine, resolution, signal, {
    baselineVerified: true,
  });
}
export async function resumePendingResolution(
  engine: SyncEngine,
  signal?: AbortSignal,
  recoveryPermit?: symbol
) {
  engine.assertWritable();
  const pending = await engine.state.getResolution();
  if (!pending) return;
  await resumeResolution(
    engine,
    pending,
    signal,
    recoveryPermit ? { recoveryPermit } : undefined
  );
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
    // 12-6/14-3 普通入口绝不恢复保全或云端最新授权，且历史选择只能按原动作恢复
    const kind = pendingResolutionKind(pending);
    if (kind === "retained") throw heldResolutionError(pending.path);
    if (kind === "remote-latest")
      throw new Error("有未完成的云端覆盖操作，请先重试原冲突");
    if (pending.entryId !== entryId)
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    if (pending.actionKey && pending.actionKey !== resolutionActionKey(action))
      throw new Error("有未完成的冲突解决操作，请按原选择重试原冲突");
    return resumeResolution(engine, pending, signal);
  }
  const entry = engine.state.conflicts.get(entryId);
  if (!entry) throw new Error("冲突记录已不存在");
  // 12-6 held 路径只允许在同步状态面板逐条确认保全记录后裁决
  if (await hasHeldRetainedRecords(engine.state, entry.path))
    throw heldResolutionError(entry.path);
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
  const mainSha256 = await sha256(nextBytes);
  // 15. Stage conflict resolution provenance for text files so push preserves branch authors and marks manual edits flag=2.
  if (
    action.kind !== "save-copy" &&
    loaded.isText &&
    isRecordLineBlameEnabled(engine) &&
    isBlameTextPath(entry.path) &&
    loaded.currentText !== undefined &&
    loaded.otherText !== undefined
  ) {
    try {
      const baseBytes = await loadConflictBaseBytes(engine, entry, signal);
      const baseText = baseBytes
        ? (() => {
            try {
              return decode(baseBytes);
            } catch {
              return undefined;
            }
          })()
        : undefined;
      const baseSha = baseBytes ? await sha256(baseBytes) : undefined;
      const currentOrigins = entry.current.seq
        ? (
            await loadCommitBlame(
              engine,
              entry.current.deviceId,
              entry.current.seq,
              entry.path,
              { signal, timeoutMs: 2000 }
            )
          )?.origins
        : await resolveLocalOriginsForMerge(
            engine,
            entry.path,
            loaded.currentText,
            entry.current.plainSha256,
            baseText,
            baseSha
          );
      const otherOrigins = entry.other.seq
        ? (
            await loadCommitBlame(
              engine,
              entry.other.deviceId,
              entry.other.seq,
              entry.path,
              { signal, timeoutMs: 2000 }
            )
          )?.origins
        : undefined;
      await stageResolutionBlame(engine, entry.path, action.kind, {
        nextText:
          action.kind === "custom"
            ? action.text
            : action.kind === "keep-current"
              ? loaded.currentText
              : action.kind === "take-other"
                ? loaded.otherText
                : (() => {
                    const first = loaded.currentText.replace(/\n+$/, "");
                    const second = loaded.otherText.replace(/^\n+/, "");
                    return first && second
                      ? `${first}\n\n${second}`
                      : first || second;
                  })(),
        nextSha256: mainSha256,
        currentText: loaded.currentText,
        currentOrigins,
        otherText: loaded.otherText,
        otherOrigins,
        nowMs: now,
      });
    } catch {}
  }
  const resolution: PendingResolution = {
    entryId,
    phase: "prepared",
    path: entry.path,
    nextBytes,
    diskSha256: baselineSha,
    mainSha256,
    now,
    authorizationKind: "history",
    actionKey: resolutionActionKey(action),
    ...(copyPath && copyBytes
      ? { copyPath, copyBytes, copySha256: await sha256(copyBytes) }
      : {}),
  };
  checkAbort(signal);
  await engine.state.commit({ resolution });
  return resumeResolution(engine, resolution, signal);
}

// 9-16 显式人工裁决未决物化保全路径：keep-local 保留本地内容/删除意图，take-remote 采用远端或删除本地
export async function resolveRetainedHeld(
  engine: SyncEngine,
  input: string,
  action: "keep-local" | "take-remote",
  signal?: AbortSignal,
  opts?: { confirmRecords?: RetainedRecordConfirmation[] }
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const path = normalizeSyncPath(input).path;
  if (await engine.state.getMeta(PULL_PLAN))
    throw Error("请先恢复未完成的拉取物化");
  const pending = await engine.state.getResolution();
  if (pending) {
    if (pendingResolutionKind(pending) !== "retained" || pending.path !== path)
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    // 12-6 断电后只能按原选择恢复；反向动作抛错且不清除未完成记录
    if (pending.retainedAction !== action)
      throw new Error(
        `路径「${path}」有未完成的「${pending.retainedAction === "keep-local" ? "保留本地" : "采用远端"}」裁决操作，请先按原选择重试`
      );
    if ((pending.retainedEpochId ?? "") !== (engine.session.epochId ?? ""))
      throw new Error(
        "未完成的裁决操作与当前密钥纪元不一致，已保留原记录，请重新确认解决方式"
      );
    if (opts?.confirmRecords) {
      const heldNow = (await retainedRecordsForPath(engine.state, path)).filter(
        isRetainedHeldRecord
      );
      if (
        !confirmationsCoverHeld(heldNow, opts.confirmRecords) ||
        !sameConfirmations(opts.confirmRecords, pending.confirmedRetained ?? [])
      )
        throw new Error(
          "保全记录已变化或确认内容与未完成裁决不一致，已保留原记录，请重新查看后确认"
        );
    }
    return resumeResolution(engine, pending, signal);
  }
  await pullAndVerifyBaseline(engine, signal, [path]);
  const records = await retainedRecordsForPath(engine.state, path);
  const heldRecords = records.filter((r) => isRetainedHeldRecord(r));
  validateRetainedConfirmations(heldRecords, opts?.confirmRecords);
  const confirmed = opts?.confirmRecords ?? [];
  const live = (await engine.disk.read?.(path)) ?? null;
  const liveSha = live ? await sha256(live.data) : null;
  checkAbort(signal);
  const nextBytes = live ? live.data : new Uint8Array();
  const baseSha = engine.state.files.get(path)?.blob.plainSha256 ?? null;
  // 12-6 两种选择都统一经 PendingResolution 物化状态机，写盘前先持久化计划
  const resolution: PendingResolution = {
    entryId: `retained:${path}`,
    phase: "prepared",
    path,
    nextBytes,
    diskSha256: liveSha,
    mainSha256:
      action === "take-remote" && baseSha
        ? baseSha
        : live
          ? (liveSha as string)
          : "0".repeat(64),
    authorizationKind: "retained",
    retainedPath: path,
    retainedAction: action,
    retainedEpochId: engine.session.epochId,
    now: Date.now(),
    plannedBaseSha256: baseSha,
    confirmedRetained: confirmed,
    ...(action === "keep-local" && !live ? { mainDeleted: true } : {}),
  };
  checkAbort(signal);
  await engine.state.commit({ resolution });
  return resumeResolution(engine, resolution, signal, {
    baselineVerified: true,
  });
}

// 11-13 纯材料归档可独立清除，授权绑定具体归档记录身份与内容摘要，不影响 held 记录
export async function clearRetainedArchiveRecords(
  engine: SyncEngine,
  confirm: RetainedRecordConfirmation[],
  signal?: AbortSignal
): Promise<number> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  if (!confirm.length) throw new Error("未指定要清除的归档记录");
  checkAbort(signal);
  const all = engine.state.getRetainedUnrecovered();
  if (!all.length) throw new Error("归档记录已不存在");
  const archives = all.filter((r) => !isRetainedHeldRecord(r));
  const used = new Set<number>();
  for (const c of confirm) {
    const idx = archives.findIndex(
      (r, i) => !used.has(i) && matchesRetainedConfirmation(r, c)
    );
    if (idx < 0)
      throw new Error("归档记录身份或内容摘要不一致，请重新查看后确认");
    used.add(idx);
  }
  const remaining = all.filter((r) => {
    if (isRetainedHeldRecord(r)) return true;
    return !confirm.some((c) => matchesRetainedConfirmation(r, c));
  });
  await engine.state.commit(
    remaining.length
      ? { metaPut: { [RETAINED_UNRECOVERED_META_KEY]: remaining } }
      : { metaDelete: [RETAINED_UNRECOVERED_META_KEY] }
  );
  return used.size;
}

export async function resolveConflictWithRemote(
  engine: SyncEngine,
  entryId: string,
  signal?: AbortSignal
): Promise<{ path: string; copyPath?: string }> {
  engine.assertWritable();
  await engine.guardWrite?.(signal);
  const ctx = {
    remote: engine.remote,
    state: engine.state,
    session: engine.session,
  };
  const pending = await engine.state.getResolution();
  if (pending) {
    const kind = pendingResolutionKind(pending);
    if (kind === "retained") throw heldResolutionError(pending.path);
    if (kind === "remote-latest") {
      if (pending.entryId !== entryId)
        throw new Error("有未完成的冲突解决操作，请先重试原冲突");
      return resumeResolution(engine, pending, signal);
    }
    // 14-3 admission 模式云端最新入口绝不按历史 actionKey 恢复，明确拒绝且零新 admit
    if (await isAdmissionActive(ctx, signal))
      throw new Error(
        "存在未完成的历史裁决操作，不能改用云端最新，请先按原选择重试原冲突"
      );
    if (pending.entryId !== entryId)
      throw new Error("有未完成的冲突解决操作，请先重试原冲突");
    const entry = engine.state.conflicts.get(entryId);
    if (entry) {
      const plan = remoteOverwritePlan(entry, engine.deviceId);
      if (
        pending.actionKey &&
        pending.actionKey !== resolutionActionKey({ kind: plan.action })
      )
        throw new Error("有未完成的冲突解决操作，请按原选择重试原冲突");
    }
    return resumeResolution(engine, pending, signal);
  }
  const entry = engine.state.conflicts.get(entryId);
  if (!entry) throw new Error("冲突记录已不存在");
  if (await hasHeldRetainedRecords(engine.state, entry.path))
    throw heldResolutionError(entry.path);
  // 13-2 已准入环境“采用云端最新”统一读取当前认证逻辑行（含已删除），不再拿历史冲突版本当当前 R
  if (await isAdmissionActive(ctx, signal))
    return resolveLatestRemote(engine, entry, signal);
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
  const existingPending = await engine.state.getResolution();
  if (existingPending) {
    const kind = pendingResolutionKind(existingPending);
    if (kind === "retained") throw heldResolutionError(existingPending.path);
    if (kind === "remote-latest" && existingPending.path === target) {
      await resolveConflictWithRemote(engine, existingPending.entryId, signal);
      return { path: target, status: "resolved-conflict" };
    }
    throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  }
  if (engine.disk.ignored?.(target)) throw new Error("当前文件不在同步范围");
  checkAbort(signal);
  await engine.pull(signal);
  checkAbort(signal);
  // 12-6 单文件覆盖入口同样受 held 权限门约束
  if (await hasHeldRetainedRecords(engine.state, target))
    throw heldResolutionError(target);
  const matching = [...engine.state.conflicts.values()].filter(
    (entry) => entry.path === target
  );
  if (matching.length) {
    const firstPlan = remoteOverwritePlan(matching[0], engine.deviceId);
    const ctx = {
      remote: engine.remote,
      state: engine.state,
      session: engine.session,
    };
    const currentDeviceId = (await isAdmissionActive(ctx, signal))
      ? engine.state.files.get(target)?.lastCommit.deviceId
      : firstPlan.version.deviceId;
    const batch = await resolveAllConflictsWithRemote(
      engine,
      matching.map((entry) => entry.id),
      signal
    );
    if (batch.failed) throw batch.failed.error;
    return {
      path: target,
      status: "resolved-conflict",
      ...(currentDeviceId ? { deviceId: currentDeviceId } : {}),
    };
  }
  if (await isAdmissionActive(engine, signal)) {
    const old = await engine.disk.read?.(target);
    await resolveLatestRemote(
      engine,
      { path: target, id: "file:" + target, fileOverwrite: true },
      signal
    );
    const current = engine.state.files.get(target);
    return {
      path: target,
      status:
        old && (await sha256(old.data)) === current?.blob.plainSha256
          ? "unchanged"
          : "overwritten",
      deviceId: current?.lastCommit.deviceId,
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
