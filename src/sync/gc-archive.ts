import { parse } from "valibot";
import { DeviceHead } from "../core/schema";
import type { Seen } from "../core/vector";
import { decodeMetadata, encodeMetadata } from "../crypto/envelope";
import type { SyncEngine } from "./engine";
import { gcArchivesRootFor } from "./epoch-ns";
import { required } from "./protocol";

export const archives = "wugan/gc/archives/";
function archiveKey(h: DeviceHead, epochId?: string) {
  return `${gcArchivesRootFor(epochId)}${h.deviceId}/${h.latestSeq}.enc`;
}
export async function archiveHead(
  e: SyncEngine,
  h: DeviceHead,
  signal?: AbortSignal
) {
  e.assertWritable();
  const { keys, vaultId } = e.session;
  const key = archiveKey(h, e.session.epochId);
  if (await e.remote.head(key, signal)) return;
  const bytes = await encodeMetadata(
    keys.metaKey,
    vaultId,
    9,
    h,
    e.session.epochId
  );
  await e.remote.put(key, bytes.buffer, "application/octet-stream", {
    signal,
    createOnly: true,
  });
}
export async function archiveFloor(e: SyncEngine, signal?: AbortSignal) {
  const floor: Seen = Object.create(null);
  const { keys, vaultId } = e.session;
  for (const obj of await e.remote.list(gcArchivesRootFor(e.session.epochId), {
    signal,
  })) {
    const h = parse(
      DeviceHead,
      await decodeMetadata(
        keys.metaKey,
        vaultId,
        9,
        await required(e.remote, obj.key, signal, obj.etag),
        e.session.epochId
      )
    );
    if (archiveKey(h, e.session.epochId) !== obj.key)
      throw new Error("Invalid GC archive");
    floor[h.deviceId] = Math.max(floor[h.deviceId] ?? 0, h.latestSeq);
  }
  return floor;
}
export function coversArchive(seen: Seen, floor: Seen) {
  return Object.entries(floor).every(([id, seq]) => (seen[id] ?? 0) >= seq);
}
