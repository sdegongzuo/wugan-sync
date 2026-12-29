import * as v from "valibot";
import { normalizeSyncPath } from "../core/path";
import {
  BlobRef,
  type ConflictEntry,
  DeviceHead,
  type Op,
} from "../core/schema";
import { happensBefore, mergeMax, type Seen } from "../core/vector";
import { decode, randomUUID, sha256 } from "../crypto/bytes";
import { decodeMetadata, encodeMetadata } from "../crypto/envelope";
import type { RemoteObject } from "../remote/store";
import { applyCommit } from "./apply";
import type { SyncEngine } from "./engine";
import { commitKey, commits, headKey, required } from "./protocol";
export const snapshots = "wugan/snapshots/";
const id = DeviceHead.pipe[0].entries.deviceId;
const num = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const row = v.object({
  path: v.string(),
  blob: BlobRef,
  mtimeMs: num,
  lastCommit: v.object({
    deviceId: id,
    seq: num,
    createdAtMs: v.optional(num),
  }),
});
const schema = v.object({
  formatVersion: v.literal(1),
  vaultId: id,
  deviceId: id,
  createdAtMs: num,
  seen: v.record(id, num),
  files: v.array(row),
});
export type Snapshot = v.InferOutput<typeof schema> & { contentHash: string };
function key(s: Pick<Snapshot, "createdAtMs" | "deviceId" | "contentHash">) {
  return `${snapshots}${s.createdAtMs}-${s.deviceId}-${s.contentHash}.json.gz.enc`;
}
export async function createSnapshot(e: SyncEngine, signal?: AbortSignal) {
  const { state, deviceId, session, remote } = e;
  if ((await state.outbox()).length) throw new Error("Unpublished changes");
  const seen = (await state.getSeen()) ?? {};
  const createdAtMs = Date.now();
  const snapshot = v.parse(schema, {
    formatVersion: 1,
    deviceId,
    vaultId: session.vaultId,
    createdAtMs,
    seen,
    files: [...state.files.values()],
  });
  const bytes = await encodeMetadata(
    session.keys.metaKey,
    session.vaultId,
    5,
    snapshot
  );
  const name = key({ ...snapshot, contentHash: await sha256(bytes) });
  await remote.put(name, bytes.buffer, "application/octet-stream", { signal });
  await state.commit({ snapshot: { seen, createdAtMs } });
  return name;
}
export async function snapshotIfDue(e: SyncEngine, signal?: AbortSignal) {
  const previous = await e.state.lastSnapshot();
  const seen = (await e.state.getSeen()) ?? {};
  const count = Object.entries(seen).reduce(
    (n, [d, s]) => n + s - (previous?.seen[d] ?? 0),
    0
  );
  if (
    count >= 200 ||
    (count > 0 && Date.now() - (previous?.createdAtMs ?? 0) >= 86400000)
  )
    await createSnapshot(e, signal);
}
export async function loadSnapshot(
  e: SyncEngine,
  obj: RemoteObject,
  signal?: AbortSignal
): Promise<Snapshot> {
  const bytes = await required(e.remote, obj.key, signal, obj.etag);
  const contentHash = await sha256(bytes);
  const { keys, vaultId } = e.session;
  const s = {
    ...v.parse(schema, await decodeMetadata(keys.metaKey, vaultId, 5, bytes)),
    contentHash,
  };
  if (s.vaultId !== vaultId || key(s) !== obj.key)
    throw new Error("Invalid snapshot identity");
  const paths = new Set<string>();
  for (const f of s.files) {
    if (
      normalizeSyncPath(f.path).path !== f.path ||
      paths.has(f.path) ||
      f.lastCommit.seq > (s.seen[f.lastCommit.deviceId] ?? 0)
    )
      throw new Error("Invalid snapshot row");
    paths.add(f.path);
  }
  return s;
}
export function newest(a: Snapshot, b: Snapshot) {
  return (
    b.createdAtMs - a.createdAtMs ||
    (a.deviceId === b.deviceId
      ? a.contentHash === b.contentHash
        ? 0
        : a.contentHash < b.contentHash
          ? -1
          : 1
      : a.deviceId < b.deviceId
        ? -1
        : 1)
  );
}
export function selectSnapshot(items: Snapshot[]) {
  return items
    .filter((a) => !items.some((b) => happensBefore(a.seen, b.seen)))
    .sort(newest)[0];
}
export async function readHeads(
  e: SyncEngine,
  list: RemoteObject[],
  signal?: AbortSignal
) {
  return Promise.all(
    list.map(async (obj) => {
      const h = v.parse(
        DeviceHead,
        JSON.parse(decode(await required(e.remote, obj.key, signal, obj.etag)))
      );
      if (obj.key !== headKey(h.deviceId)) throw new Error("Invalid head");
      return h;
    })
  );
}
export async function validSnapshots(
  e: SyncEngine,
  heads: DeviceHead[],
  all: Snapshot[],
  signal?: AbortSignal
) {
  const sets = new Map<string, Set<string>>();
  for (const h of heads)
    sets.set(
      h.deviceId,
      new Set(
        (await e.remote.list(commits(h.deviceId), { signal })).map((o) => o.key)
      )
    );
  return all.filter((s) =>
    heads.every((h) => {
      const d = h.deviceId;
      const seq = s.seen[d] ?? 0;
      if (
        seq < h.minRetainedSeq - 1 ||
        seq > h.latestSeq ||
        h.latestSeq - seq > (sets.get(d)?.size ?? 0)
      )
        return false;
      for (let n = seq + 1; n <= h.latestSeq; n++)
        if (!sets.get(d)?.has(commitKey(d, n))) return false;
      return true;
    })
  );
}
export async function catchup(
  e: SyncEngine,
  list: RemoteObject[],
  seen: Seen,
  retired: boolean,
  requiredSnapshot: boolean,
  signal?: AbortSignal
) {
  const all: Snapshot[] = [];
  const candidates = await e.remote.list(snapshots, { signal });
  for (const obj of candidates) {
    try {
      all.push(await loadSnapshot(e, obj, signal));
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  const best =
    all.length &&
    selectSnapshot(
      await validSnapshots(e, await readHeads(e, list, signal), all, signal)
    );
  if (!best) {
    if (requiredSnapshot || (!list.length && candidates.length))
      throw new Error("需要一台已有完整数据的设备在线生成快照");
    return;
  }
  const target = new Map(best.files.map((f) => [f.path, f]));
  const files = [];
  const removeFiles: string[] = [];
  const conflicts: ConflictEntry[] = [];
  const removeConflicts: string[] = [];
  const pending: {
    opId: string;
    op: Op;
    retries: number;
    createdAtMs: number;
  }[] = [];
  for (const path of new Set([...target.keys(), ...e.state.files.keys()])) {
    const current = e.state.files.get(path);
    const next = target.get(path);
    if (
      current &&
      (best.seen[current.lastCommit.deviceId] ?? 0) < current.lastCommit.seq
    )
      continue;
    if (current?.blob.plainSha256 === next?.blob.plainSha256) {
      if (next) files.push(next);
      continue;
    }
    const changes = await applyCommit(
      e,
      {
        formatVersion: 1,
        vaultId: best.vaultId,
        deviceId: best.deviceId,
        seq: best.seen[best.deviceId] ?? 0,
        seen: best.seen,
        createdAtMs: best.createdAtMs,
        ops: [
          next
            ? {
                kind: "put",
                path,
                mtimeMs: next.mtimeMs,
                blob: next.blob,
                baseBlob: current?.blob,
              }
            : { kind: "delete", path, baseBlob: current?.blob },
        ],
      },
      signal
    );
    if (next && changes.files.length) files.push(next);
    removeFiles.push(...changes.removeFiles);
    pending.push(...changes.pending);
    conflicts.push(...changes.conflicts);
    removeConflicts.push(...changes.removeConflicts);
  }
  const deviceId = retired ? randomUUID() : e.deviceId;
  await e.state.commit({
    files,
    removeFiles,
    ...(pending.length ? { pending } : {}),
    ...(conflicts.length ? { conflicts } : {}),
    ...(removeConflicts.length ? { removeConflicts } : {}),
    seen: mergeMax(seen, best.seen),
    headEtags: {},
    deviceId,
  });
  e.deviceId = deviceId;
}
