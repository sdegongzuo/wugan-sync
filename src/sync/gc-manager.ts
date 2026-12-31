import { parse } from "valibot";
import { type BlobRef, ChunkManifest, type DeviceHead } from "../core/schema";
import { decode, sha256, utf8 } from "../crypto/bytes";
import { open } from "../crypto/envelope";
import type { RemoteObject } from "../remote/store";
import {
  devicesRoot,
  listRetirements,
  readDeviceProfile,
  readGcState,
  retiredRoot,
} from "./devices";
import type { SyncEngine } from "./engine";
import { gcArchivesRootFor } from "./epoch-ns";
import { archiveFloor, coversArchive } from "./gc-archive";
import { inventory } from "./gc-sweep";
import { listHeadRefs, readHeads } from "./head-store";
import { blobKey, heads, readCommit, required } from "./protocol";
import {
  loadSnapshot,
  newest,
  selectSnapshot,
  snapshotBlockReason,
  snapshots,
  validSnapshots,
} from "./snapshot-manager";

const day = 86400000;
const commitsRoot = "wugan/commits/";
const commitPattern =
  /^wugan\/commits\/([A-Za-z0-9_-]+)\/(\d{12})\.json\.gz\.enc$/;
const blobPattern = /^wugan\/blobs\/[a-f0-9]{64}$/;

export type GcThresholds = {
  blobDays: number;
  zombieDays: number;
  retiredDays: number;
  commitDays: number;
  recentCommits: number;
};
const defaultThresholds: GcThresholds = {
  blobDays: 37,
  zombieDays: 90,
  retiredDays: 7,
  commitDays: 30,
  recentCommits: 1000,
};
type CommitRow = {
  key: string;
  deviceId: string;
  seq: number;
  size: number;
  createdAtMs: number;
};
type PlanCommit = CommitRow & { kind: "device" | "prune" };
export type Plan = {
  owners: DeviceHead[];
  inventory: Map<string, RemoteObject[]>;
  blocked?: string;
  storage: {
    current: number;
    history: number;
    orphan: number;
    largest: { path: string; size: number }[];
    behind: boolean;
  };
  blobs: string[];
  devices: string[];
  heads: string[];
  commits: PlanCommit[];
  headUpdates: { deviceId: string; minRetainedSeq: number }[];
  bytes: number;
};
async function collectPlan(
  e: SyncEngine,
  thresholds: GcThresholds,
  now: number,
  signal?: AbortSignal
): Promise<Plan> {
  const { remote, state, session } = e;
  const list = (prefix: string) => remote.list(prefix, { signal });
  const profiles = await list(devicesRoot);
  const retired = await list(retiredRoot);
  const archivesRoot = gcArchivesRootFor(session.epochId);
  const archived = await list(archivesRoot);
  const headRefs = await listHeadRefs(e, { signal, legacy: "missing" });
  const headObjects = headRefs.map((ref) => ({
    key: ref.key,
    etag: ref.etag,
    size: ref.size,
    modifiedAtMs: ref.modifiedAtMs,
  }));
  const owners = (await readHeads(e, headRefs, signal)).map(
    (item) => item.head
  );
  const snapshotList = await list(snapshots);
  const history = await list(commitsRoot);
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
  const current = new Set(marked);
  const seen = (await state.getSeen()) ?? {};
  const storage: Plan["storage"] = {
    current: 0,
    history: 0,
    orphan: 0,
    behind: owners.some((h) => (seen[h.deviceId] ?? 0) < h.latestSeq),
    largest: [...state.files.values()]
      .map((f) => ({ path: f.path, size: f.blob.plainSize }))
      .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path))
      .slice(0, 10),
  };
  for (const draft of drafts) {
    for (const op of draft.ops ?? []) await mark(op.baseBlob);
    for (const blob of draft.blobs) {
      await mark(blob.baseBlob);
      for (const id of blob.targetBlobIds) marked.add(id);
    }
  }
  const loaded = [];
  for (const obj of snapshotList) {
    const snapshot = await loadSnapshot(e, obj, signal);
    loaded.push(snapshot);
    for (const f of snapshot.files) await mark(f.blob);
  }
  const valid = await validSnapshots(e, owners, loaded, signal);
  const recent = [...valid].sort(newest).slice(0, 3);
  const cover = selectSnapshot(valid);
  const unannounced = new Set<string>();
  const commitRows: CommitRow[] = [];
  const maxSeq = new Map<string, number>();
  for (const obj of history) {
    const match = commitPattern.exec(obj.key);
    if (!match) throw new Error("Unknown commit format");
    const [, id, number] = match;
    const seq = Number(number);
    const c = await readCommit(
      session,
      await required(remote, obj.key, signal, obj.etag),
      id,
      seq
    );
    if (c.seq > (owners.find((h) => h.deviceId === id)?.latestSeq ?? 0))
      unannounced.add(id);
    for (const op of c.ops) {
      if (op.kind === "put") await mark(op.blob);
      await mark(op.baseBlob);
    }
    commitRows.push({
      key: obj.key,
      deviceId: id,
      seq,
      size: obj.size,
      createdAtMs: c.createdAtMs,
    });
    maxSeq.set(id, Math.max(maxSeq.get(id) ?? 0, seq));
  }
  for (const h of owners)
    maxSeq.set(h.deviceId, Math.max(maxSeq.get(h.deviceId) ?? 0, h.latestSeq));
  const retirements = await listRetirements(e, signal);
  const retirementMap = new Map(
    retirements.map((item) => [item.deviceId, item])
  );
  const floor = await archiveFloor(e, signal);
  const covered = (id: string, seq: number) =>
    !!cover && (cover.seen[id] ?? 0) >= seq;
  const eligible = new Set<string>();
  for (const h of owners) {
    if (h.deviceId === e.deviceId || unannounced.has(h.deviceId)) continue;
    const retirement = retirementMap.get(h.deviceId);
    if (retirement) {
      if (now - retirement.retiredAtMs > thresholds.retiredDays * day)
        eligible.add(h.deviceId);
    } else if (
      recent.length === 3 &&
      recent.every((s) => (s.seen[h.deviceId] ?? 0) >= h.latestSeq) &&
      now -
        Math.max(
          h.updatedAtMs,
          (await readDeviceProfile(e, h.deviceId, signal))?.lastSeenAtMs ?? 0
        ) >
        thresholds.zombieDays * day
    ) {
      eligible.add(h.deviceId);
    }
  }
  for (const [id, retirement] of retirementMap) {
    if (
      id === e.deviceId ||
      owners.some((h) => h.deviceId === id) ||
      now - retirement.retiredAtMs <= thresholds.retiredDays * day
    )
      continue;
    if (
      commitRows.some((row) => row.deviceId === id) &&
      (floor[id] ?? 0) >= (maxSeq.get(id) ?? 0)
    )
      eligible.add(id);
  }
  const removedDevices = new Set(
    [...eligible].filter((id) => covered(id, maxSeq.get(id) ?? 0))
  );
  const planCommits: PlanCommit[] = [];
  for (const row of commitRows)
    if (removedDevices.has(row.deviceId))
      planCommits.push({ ...row, kind: "device" });
  const headUpdates: { deviceId: string; minRetainedSeq: number }[] = [];
  for (const h of owners) {
    if (h.deviceId !== e.deviceId || unannounced.has(h.deviceId)) continue;
    const rows = commitRows
      .filter((row) => row.deviceId === h.deviceId)
      .sort((a, b) => a.seq - b.seq);
    const cutoff = h.latestSeq - thresholds.recentCommits;
    let boundary = h.minRetainedSeq;
    for (const row of rows) {
      if (row.seq < boundary) continue;
      if (row.seq > cutoff) break;
      if (row.createdAtMs > now - thresholds.commitDays * day) break;
      boundary = row.seq + 1;
    }
    if (!covered(h.deviceId, boundary - 1)) continue;
    if (boundary > h.minRetainedSeq)
      headUpdates.push({ deviceId: h.deviceId, minRetainedSeq: boundary });
    for (const row of rows)
      if (row.seq < boundary) planCommits.push({ ...row, kind: "prune" });
  }
  const objects = await list("wugan/blobs/");
  const missingHistory = owners.some(
    (h) =>
      commitRows.filter(
        (row) =>
          row.deviceId === h.deviceId &&
          row.seq >= h.minRetainedSeq &&
          row.seq <= h.latestSeq
      ).length !==
      h.latestSeq - h.minRetainedSeq + 1
  );
  const present = new Set(objects.map((o) => o.key));
  const blocked = missingHistory
    ? "提交历史不连续，已阻止清理"
    : storage.behind || !coversArchive(seen, floor)
      ? "本机尚未追上云端，请先同步"
      : [...unannounced].some((id) => !removedDevices.has(id))
        ? "存在尚未发布的提交，请先完成同步"
        : [...marked].some((id) => !present.has(blobKey(id)))
          ? "云端缺少已引用的文件对象，已阻止清理"
          : await snapshotBlockReason(e);
  for (const obj of objects) {
    if (!blobPattern.test(obj.key)) continue;
    const id = obj.key.slice("wugan/blobs/".length);
    if (current.has(id)) storage.current += obj.size;
    else if (marked.has(id)) storage.history += obj.size;
    else storage.orphan += obj.size;
  }
  const blobCandidates = objects.filter(
    (o) =>
      blobPattern.test(o.key) &&
      !marked.has(o.key.slice("wugan/blobs/".length)) &&
      o.modifiedAtMs > 0 &&
      now - o.modifiedAtMs > thresholds.blobDays * day
  );
  const plannedCommitKeys = new Set(planCommits.map((row) => row.key));
  const bytes =
    blobCandidates.reduce((sum, o) => sum + o.size, 0) +
    commitRows
      .filter((row) => plannedCommitKeys.has(row.key))
      .reduce((sum, row) => sum + row.size, 0);
  return {
    blobs: blobCandidates.map((o) => o.key),
    owners,
    blocked,
    inventory: new Map([
      [heads, headObjects],
      [snapshots, snapshotList],
      [commitsRoot, history],
      ["wugan/blobs/", objects],
      [devicesRoot, profiles],
      [retiredRoot, retired],
      [archivesRoot, archived],
    ]),
    storage,
    devices: [...removedDevices],
    heads: [...removedDevices]
      .map((id) => headRefs.find((ref) => ref.deviceId === id)?.key)
      .filter((key): key is string => !!key),
    commits: planCommits,
    headUpdates,
    bytes,
  };
}
async function confirmationFor(e: SyncEngine, epoch: number, plan: Plan) {
  return sha256(
    utf8(
      JSON.stringify([
        e.session.vaultId,
        e.deviceId,
        epoch,
        [...plan.inventory.values()].map(inventory),
        [...plan.blobs].sort(),
        [...plan.heads].sort(),
        plan.commits.map((row) => row.key).sort(),
        plan.headUpdates,
      ])
    )
  );
}
export async function prepareSweep(
  e: SyncEngine,
  options: { desktop: boolean; signal?: AbortSignal }
) {
  const { desktop, signal } = options;
  if (!desktop || e.mobile) throw new Error("Desktop only");
  const gc = await readGcState(e, signal);
  if (gc.state.sweep && gc.state.sweep.expiresAtMs > Date.now())
    throw new Error("其他设备正在清理");
  const plan = await collectPlan(e, defaultThresholds, Date.now(), signal);
  const confirmation = await confirmationFor(e, gc.state.epoch, plan);
  return { plan, epoch: gc.state.epoch, confirmation };
}
export async function manualGC(
  e: SyncEngine,
  options: {
    desktop: boolean;
    signal?: AbortSignal;
    thresholds?: Partial<GcThresholds>;
  }
) {
  const { desktop, signal } = options;
  if (!desktop || e.mobile) throw new Error("Desktop only");
  const thresholds = {
    ...defaultThresholds,
    ...(options.thresholds ?? {}),
  };
  const gc = await readGcState(e, signal);
  const epoch = gc.state.epoch;
  const plan = await collectPlan(e, thresholds, Date.now(), signal);
  const confirmation = await confirmationFor(e, epoch, plan);
  return {
    blobs: plan.blobs,
    storage: plan.storage,
    devices: plan.devices,
    heads: plan.heads,
    commits: plan.commits.map((row) => row.key),
    headUpdates: plan.headUpdates,
    bytes: plan.bytes,
    epoch,
    confirmation,
    blocked: plan.blocked,
    executed: false,
  };
}
