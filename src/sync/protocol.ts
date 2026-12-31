import { parse } from "valibot";
import { assertEpochRefs } from "../core/epoch-refs";
import { type BlobRef, Commit, type DeviceHead, type Op } from "../core/schema";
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
  etag?: string
) {
  const r = await remote.get(key, { signal, etag });
  if (!r) throw new Error(`Missing object ${key}`);
  return new Uint8Array(r.body);
}
export async function readCommit(
  session: VaultSession,
  bytes: Bytes,
  deviceId: string,
  seq: number
) {
  const commit = parse(
    Commit,
    await decodeMetadata(
      session.keys.metaKey,
      session.vaultId,
      4,
      bytes,
      session.epochId
    )
  );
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
export function updates(state: StateStore, c: Commit) {
  const files = new Map<
    string,
    {
      path: string;
      blob: BlobRef;
      mtimeMs: number;
      lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
    }
  >();
  const removed = new Set<string>();
  const lastCommit = {
    createdAtMs: c.createdAtMs,
    seq: c.seq,
    deviceId: c.deviceId,
  };
  for (const op of c.ops) {
    if (op.kind === "put")
      files.set(op.path, {
        path: op.path,
        blob: op.blob,
        mtimeMs: op.mtimeMs,
        lastCommit,
      });
    else {
      const path = op.kind === "rename" ? op.from : op.path;
      if (op.kind === "rename") {
        const row = files.get(path) ?? state.files.get(path);
        if (!row) throw new Error("Missing rename source");
        files.set(op.to, { ...row, path: op.to, lastCommit });
      }
      files.delete(path);
      removed.add(path);
    }
  }
  return { files: [...files.values()], removeFiles: [...removed] };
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
