import { normalizeSyncPath } from "../core/path";
import type {
  BlobRef,
  Commit,
  ConflictEntry,
  ConflictVersion,
} from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import { shortConflictPath } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import { blobKey, required } from "./protocol";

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
  if (version.seq === undefined) return false;
  if (version.deviceId === c.deviceId) return version.seq <= c.seq;
  return (c.seen[version.deviceId] ?? 0) >= version.seq;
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
      entry.mode === "converged" &&
      versionCoveredBy(entry.current, c) &&
      versionCoveredBy(entry.other, c)
    ) {
      remove.push(entry.id);
      continue;
    }
    if (
      entry.mode === "converged" &&
      diskDigest &&
      ((entry.current.seq === undefined &&
        diskDigest === entry.current.plainSha256 &&
        versionCoveredBy(entry.other, c)) ||
        (entry.other.seq === undefined &&
          diskDigest === entry.other.plainSha256 &&
          versionCoveredBy(entry.current, c)))
    ) {
      remove.push(entry.id);
      continue;
    }
    if (
      entry.mode === "local-held" &&
      (versionCoveredBy(entry.other, c) ||
        (diskDigest !== undefined &&
          diskDigest !== null &&
          diskDigest === entry.other.plainSha256))
    ) {
      remove.push(entry.id);
    }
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
  return unpackFile(engine.session.keys, engine.session.vaultId, blob, (hash) =>
    required(engine.remote, blobKey(hash), signal)
  );
}
export async function loadVersionBytes(
  engine: SyncEngine,
  path: string,
  version: ConflictVersion,
  preferDisk: boolean,
  signal?: AbortSignal
): Promise<Bytes> {
  if (preferDisk) {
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
export async function loadConflict(
  engine: SyncEngine,
  entry: ConflictEntry,
  signal?: AbortSignal
): Promise<LoadedConflict> {
  const currentBytes = await loadVersionBytes(
    engine,
    entry.path,
    entry.current,
    entry.mode === "local-held",
    signal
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
export async function resolveConflict(
  engine: SyncEngine,
  entryId: string,
  action: ResolveAction,
  signal?: AbortSignal
): Promise<{ path: string; copyPath?: string }> {
  const entry = engine.state.conflicts.get(entryId);
  if (!entry) throw new Error("冲突记录已不存在");
  const loaded = await loadConflict(engine, entry, signal);
  checkAbort(signal);
  let nextBytes: Bytes;
  let copyPath: string | undefined;
  if (action.kind === "save-copy") {
    copyPath = await availableCopyPath(
      engine,
      entry.path,
      entry.other.createdAtMs
    );
    const now = Date.now();
    const copyRef: BlobRef = entry.other.blob ?? {
      kind: "single",
      blobId: entry.other.plainSha256,
      plainSha256: entry.other.plainSha256,
      plainSize: loaded.otherBytes.length,
      cipherSize: loaded.otherBytes.length,
    };
    await engine.disk.apply(
      { kind: "put", path: copyPath, blob: copyRef, mtimeMs: now },
      loaded.otherBytes,
      null
    );
    await engine.push(copyPath, loaded.otherBytes, now, signal);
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
    const first = loaded.currentText.replace(/\n+$/, "");
    const second = loaded.otherText.replace(/^\n+/, "");
    nextBytes = utf8(
      first && second ? `${first}\n\n${second}` : first || second
    );
  } else {
    nextBytes = utf8(action.text);
  }
  checkAbort(signal);
  const nextSha = await sha256(nextBytes);
  const currentDisk = await engine.disk.read?.(entry.path);
  const currentDiskSha = currentDisk ? await sha256(currentDisk.data) : null;
  const now = Date.now();
  if (currentDiskSha !== nextSha) {
    const putRef: BlobRef = {
      kind: "single",
      blobId: nextSha,
      plainSha256: nextSha,
      plainSize: nextBytes.length,
      cipherSize: nextBytes.length,
    };
    await engine.disk.apply(
      { kind: "put", path: entry.path, blob: putRef, mtimeMs: now },
      nextBytes,
      currentDiskSha
    );
  }
  // 1. Rebase local-held baseline to remote tip so the resolution commit cleanly supersedes remote.
  if (entry.mode === "local-held" && entry.other.blob && entry.other.seq) {
    await engine.state.commit({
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
      removeConflicts: [entry.id],
    });
  } else {
    await engine.state.commit({ removeConflicts: [entry.id] });
  }
  await engine.push(entry.path, nextBytes, now, signal);
  return { path: entry.path, copyPath };
}
