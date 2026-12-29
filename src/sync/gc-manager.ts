import { parse } from "valibot";
import { type BlobRef, ChunkManifest } from "../core/schema";
import { decode, sha256 } from "../crypto/bytes";
import { open } from "../crypto/envelope";
import type { SyncEngine } from "./engine";
import { blobKey, heads, readCommit, required } from "./protocol";
import {
  loadSnapshot,
  newest,
  readHeads,
  snapshots,
  validSnapshots,
} from "./snapshot-manager";

const day = 86400000;
export async function manualGC(
  e: SyncEngine,
  options: {
    desktop: boolean;
    execute?: boolean;
    signal?: AbortSignal;
  }
) {
  const { desktop, signal, execute } = options;
  if (!desktop) throw new Error("Desktop only");
  if (execute)
    throw new Error("自动清理暂不作为 1.0 能力发布，仅支持 Dry-run 预览");
  const { remote, state, session } = e;
  const now = Date.now();
  const list = (prefix: string) => remote.list(prefix, { signal });
  const initial = await list(heads);
  const owners = await readHeads(e, initial, signal);
  const snapshotList = await list(snapshots);
  const history = await list("wugan/commits/");
  const drafts = await state.outbox();
  const marked = new Set<string>();
  async function mark(blob?: BlobRef) {
    if (!blob) return;
    if (blob.kind === "single") {
      marked.add(blob.blobId);
      return;
    }
    const id = blob.manifestBlobId;
    if (marked.has(id)) return;
    const bytes = await required(remote, blobKey(id), signal);
    if ((await sha256(bytes)) !== id) throw new Error("Corrupt manifest");
    const manifest = parse(
      ChunkManifest,
      JSON.parse(
        decode(
          await open(session.keys.metaKey, session.vaultId, { type: 3 }, bytes)
        )
      )
    );
    if (
      manifest.plainSha256 !== blob.plainSha256 ||
      manifest.plainSize !== blob.plainSize
    )
      throw new Error("Invalid chunk manifest");
    marked.add(id);
    for (const item of manifest.chunks) marked.add(item.blobId);
  }
  for (const f of state.files.values()) await mark(f.blob);
  for (const draft of drafts)
    for (const blob of draft.blobs)
      for (const id of blob.targetBlobIds) marked.add(id);
  const loaded = [];
  for (const obj of snapshotList) {
    const snapshot = await loadSnapshot(e, obj, signal);
    loaded.push(snapshot);
    for (const f of snapshot.files) await mark(f.blob);
  }
  const recent = (await validSnapshots(e, owners, loaded, signal))
    .sort(newest)
    .slice(0, 3);
  const unannounced = new Set<string>();
  for (const obj of history) {
    const match =
      /^wugan\/commits\/([A-Za-z0-9_-]+)\/(\d{12})\.json\.gz\.enc$/.exec(
        obj.key
      );
    if (!match) throw new Error("Unknown commit format");
    const [, id, number] = match;
    const c = await readCommit(
      session,
      await required(remote, obj.key, signal, obj.etag),
      id,
      Number(number)
    );
    if (c.seq > (owners.find((h) => h.deviceId === id)?.latestSeq ?? 0))
      unannounced.add(id);
    for (const op of c.ops) {
      if (op.kind === "put") await mark(op.blob);
      await mark(op.baseBlob);
    }
  }
  const zombies = owners.filter(
    (h) =>
      h.deviceId !== e.deviceId &&
      !unannounced.has(h.deviceId) &&
      now - h.updatedAtMs > 90 * day &&
      recent.length === 3 &&
      recent.every((s) => (s.seen[h.deviceId] ?? 0) >= h.latestSeq)
  );
  const candidates = (await list("wugan/blobs/")).filter(
    (o) =>
      /^wugan\/blobs\/[a-f0-9]{64}$/.test(o.key) &&
      !marked.has(o.key.slice("wugan/blobs/".length)) &&
      o.modifiedAtMs > 0 &&
      now - o.modifiedAtMs > 37 * day
  );
  return {
    blobs: candidates.map((o) => o.key),
    devices: zombies.map((h) => h.deviceId),
    bytes: candidates.reduce((sum, o) => sum + o.size, 0),
  };
}
