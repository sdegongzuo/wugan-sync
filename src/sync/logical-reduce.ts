import type { BlobRef, Commit, Op } from "../core/schema";

export type LogicalFileRow = {
  path: string;
  blob: BlobRef;
  mtimeMs: number;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};
export type LogicalCommitMeta = {
  deviceId: string;
  seq: number;
  createdAtMs?: number;
};
export function deleteApplies(
  row: { blob: BlobRef } | undefined,
  base?: BlobRef
) {
  return !!row && !!base && row.blob.plainSha256 === base.plainSha256;
}
// 11-1 统一的纯远端逻辑归约：普通 apply、held 逻辑基线、认证树与裁决核验共用同一契约（Modify > Delete、纯 rename、并发存活版本）
export function applyLogicalOps<R extends LogicalFileRow>(
  files: Map<string, R>,
  commit: LogicalCommitMeta,
  ops: readonly Op[],
  makeRow: (base: {
    path: string;
    blob: BlobRef;
    mtimeMs: number;
    lastCommit: LogicalFileRow["lastCommit"];
  }) => R,
  opts?: { strictRename?: boolean }
) {
  const lastCommit = {
    deviceId: commit.deviceId,
    seq: commit.seq,
    ...(commit.createdAtMs !== undefined
      ? { createdAtMs: commit.createdAtMs }
      : {}),
  };
  for (const op of ops) {
    if (op.kind === "put") {
      files.set(
        op.path,
        makeRow({
          path: op.path,
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          lastCommit,
        })
      );
      continue;
    }
    if (op.kind === "delete") {
      const cur = files.get(op.path);
      // 11-2 删除只在当前逻辑行仍是删除者所见 base 时生效，Modify > Delete 与认证树归约一致
      if (deleteApplies(cur, op.baseBlob)) files.delete(op.path);
      continue;
    }
    const prev = files.get(op.from);
    if (!prev && opts?.strictRename) throw new Error("Missing rename source");
    files.delete(op.from);
    if (prev)
      files.set(
        op.to,
        makeRow({
          path: op.to,
          blob: prev.blob,
          mtimeMs: prev.mtimeMs,
          lastCommit,
        })
      );
  }
}
export function sameLogicalRow(
  a: LogicalFileRow | undefined,
  b: LogicalFileRow | undefined
) {
  if (!a || !b) return !a && !b;
  return (
    a.blob.plainSha256 === b.blob.plainSha256 &&
    a.blob.plainSize === b.blob.plainSize &&
    a.blob.kind === b.blob.kind &&
    a.lastCommit.deviceId === b.lastCommit.deviceId &&
    a.lastCommit.seq === b.lastCommit.seq &&
    a.mtimeMs === b.mtimeMs
  );
}
export function applyCommitMeta(c: Commit): LogicalCommitMeta {
  return {
    deviceId: c.deviceId,
    seq: c.seq,
    createdAtMs: c.createdAtMs,
  };
}
