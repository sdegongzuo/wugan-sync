import { parse } from "valibot";
import { type BlobRef, ChunkManifest, VaultMeta } from "../core/schema";
import { decode, sha256, utf8 } from "../crypto/bytes";
import { open } from "../crypto/envelope";
import { verifyKeys } from "../crypto/keys";
import type { RemoteObject } from "../remote/store";
import type { SyncEngine } from "./engine";
import {
  blobKey,
  commits,
  headKey,
  heads,
  readCommit,
  required,
} from "./protocol";
import {
  loadSnapshot,
  newest,
  readHeads,
  snapshots,
  validSnapshots,
} from "./snapshot-manager";

const day = 86400000;
function signature(objects: RemoteObject[]) {
  return JSON.stringify(
    objects
      .map((o) => [o.key, o.etag])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
}
export async function manualGC(
  e: SyncEngine,
  options: {
    desktop: boolean;
    execute?: boolean;
    signal?: AbortSignal;
    preview?: string;
    automatic?: boolean;
  }
) {
  const { desktop, signal, execute } = options;
  if (!desktop) throw new Error("Desktop only");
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
  if (
    options.automatic &&
    (!owners.length || !recent.length || unannounced.size || drafts.length)
  )
    return { blobs: [] as string[], devices: [] as string[], bytes: 0 };
  const zombies = options.automatic
    ? []
    : owners.filter(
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
  const plan = {
    blobs: candidates.map((o) => o.key),
    devices: zombies.map((h) => h.deviceId),
    bytes: candidates.reduce((sum, o) => sum + o.size, 0),
  };
  if (!execute) return plan;
  if (options.preview !== undefined && JSON.stringify(plan) !== options.preview)
    throw new Error("清理范围已变化，请重新预览");
  async function recheck() {
    if (
      signature(history) !== signature(await list("wugan/commits/")) ||
      signature(snapshotList) !== signature(await list(snapshots)) ||
      JSON.stringify(drafts) !== JSON.stringify(await state.outbox()) ||
      signature(initial) !== signature(await list(heads))
    )
      throw new Error("PreSweepRecheck: remote state changed");
  }
  await recheck();
  for (const obj of candidates) {
    const current = await remote.head(obj.key, signal);
    if (
      !current ||
      current.etag !== obj.etag ||
      current.modifiedAtMs !== obj.modifiedAtMs
    )
      throw new Error("Candidate changed");
    if (options.automatic) await recheck();
    await remote.delete(obj.key, signal, obj.etag);
  }
  for (const id of plan.devices) {
    const key = headKey(id);
    if (
      (await remote.head(key, signal))?.etag !==
      initial.find((o) => o.key === key)?.etag
    )
      throw new Error("Device resumed");
    await remote.delete(key, signal, initial.find((o) => o.key === key)?.etag);
    for (const obj of history.filter((o) => o.key.startsWith(commits(id))))
      await remote.delete(obj.key, signal, obj.etag);
  }
  return plan;
}

export async function backgroundGC(
  e: SyncEngine,
  desktop: boolean,
  signal: AbortSignal
) {
  if (!desktop) return;
  const {
    state,
    session: { vaultId },
  } = e;
  const prior = await state.autoGC();
  const checkedAt = Date.now();
  if (!prior || prior.vaultId !== vaultId || checkedAt - prior.checkedAt < day)
    return;
  if ((await state.pending()).length || (await state.outbox()).length) return;
  await state.setAutoGC({ vaultId, checkedAt });
  const meta = parse(
    VaultMeta,
    JSON.parse(decode(await required(e.remote, "wugan/vault.json", signal)))
  );
  if (meta.vaultId !== vaultId) throw new Error("仓库标识不一致");
  await verifyKeys(meta, e.session.keys);
  const options = { desktop, signal, automatic: true };
  const plan = await manualGC(e, options);
  const preview = JSON.stringify(plan);
  const digest = plan.blobs.length ? await sha256(utf8(preview)) : undefined;
  if (digest && digest === prior.digest) {
    await manualGC(e, { ...options, execute: true, preview });
    return plan;
  }
  await state.setAutoGC({ vaultId, checkedAt, digest });
}
