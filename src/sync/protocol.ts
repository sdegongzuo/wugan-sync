import { assertEpochRefs } from "../core/epoch-refs";
import {
  type BlobRef,
  type Commit,
  type DeviceHead,
  type Op,
  parseCommitWithGracefulBlame,
} from "../core/schema";
import { type Bytes, utf8 } from "../crypto/bytes";
import { decodeMetadata } from "../crypto/envelope";
import type { StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import {
  blobKeyFor,
  commitKeyFor,
  commitsDirFor,
  headKeyFor,
} from "./epoch-ns";
import {
  applyCommitMeta,
  applyLogicalOps,
  type LogicalFileRow,
  sameLogicalRow,
} from "./logical-reduce";
import type { VaultSession } from "./vault";
export const heads = "wugan/heads/";
export const headsFor = (epochId?: string) =>
  epochId ? `wugan/e/${epochId}/heads/` : heads;
export const headKey = (id: string, epochId?: string) =>
  headKeyFor(id, epochId);
export const blobKey = (hash: string, epochId?: string) =>
  blobKeyFor(hash, epochId);
export const commits = (id: string, epochId?: string) =>
  commitsDirFor(id, epochId);
export function commitKey(id: string, seq: number, epochId?: string) {
  if (seq > 999999999999) throw new RangeError("Sequence exhausted");
  return commitKeyFor(id, seq, epochId);
}
export async function required(
  remote: RemoteStore,
  key: string,
  signal?: AbortSignal,
  etag?: string,
  chunk?: boolean
) {
  const r = await remote.get(key, { signal, etag, chunk });
  if (!r) throw new Error(`Missing object ${key}`);
  return new Uint8Array(r.body);
}
export async function readCommit(
  session: VaultSession,
  bytes: Bytes,
  deviceId: string,
  seq: number
) {
  const { commit, blameWarning } = parseCommitWithGracefulBlame(
    await decodeMetadata(
      session.keys.metaKey,
      session.vaultId,
      4,
      bytes,
      session.epochId
    )
  );
  if (blameWarning) {
    console.warn(
      `[wugan-sync] Ignored invalid commit blame (${deviceId}#${seq}): ${blameWarning}`
    );
  }
  if (
    commit.deviceId !== deviceId ||
    commit.seq !== seq ||
    commit.vaultId !== session.vaultId ||
    commit.epochId !== session.epochId ||
    (commit.seen[deviceId] ?? 0) >= seq
  )
    throw new Error("Invalid commit identity");
  assertEpochRefs(commit.ops, session.epochId);
  return commit;
}
export function paths(op: Op) {
  return op.kind === "rename" ? [op.from, op.to] : [op.path];
}
export function blobId(blob?: BlobRef) {
  return blob?.kind === "single" ? blob.blobId : blob?.manifestBlobId;
}
// 11-3 本地提交落账也走统一逻辑归约，避免绕过 Modify > Delete 或回退已推进基线
export function updates(state: StateStore, c: Commit) {
  const before = new Map<string, LogicalFileRow>();
  for (const [p, row] of state.files) before.set(p, row);
  const work = new Map<string, LogicalFileRow>(before);
  applyLogicalOps(work, applyCommitMeta(c), c.ops, (r) => r, {
    strictRename: true,
  });
  const files: LogicalFileRow[] = [];
  for (const [p, row] of work) {
    const prev = before.get(p);
    if (!prev || !sameLogicalRow(prev, row)) files.push(row);
  }
  const removeFiles = [...before.keys()].filter((p) => !work.has(p));
  return { files, removeFiles };
}
export function headBytes(
  deviceId: string,
  latestSeq: number,
  minRetainedSeq = 1
) {
  const head: DeviceHead = {
    formatVersion: 1,
    deviceId,
    latestSeq,
    minRetainedSeq,
    updatedAtMs: Date.now(),
  };
  return utf8(JSON.stringify(head)).buffer;
}
