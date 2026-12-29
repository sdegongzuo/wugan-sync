import { parse } from "valibot";
import {
  type BlobRef,
  ChunkManifest,
  DeviceHead,
  GcState,
} from "../core/schema";
import { decode, randomUUID, sha256, utf8 } from "../crypto/bytes";
import { open } from "../crypto/envelope";
import { RemoteError } from "../remote/store";
import { listRetirements, readGcState, updateGcState } from "./devices";
import type { SyncEngine } from "./engine";
import { blobKey, headKey, heads, readCommit, required } from "./protocol";
import {
  loadSnapshot,
  newest,
  readHeads,
  snapshots,
  validSnapshots,
} from "./snapshot-manager";

const day = 86400000;
const commitsRoot = "wugan/commits/";
const commitPattern =
  /^wugan\/commits\/([A-Za-z0-9_-]+)\/(\d{12})\.json\.gz\.enc$/;
const blobPattern = /^wugan\/blobs\/[a-f0-9]{64}$/;
const sweepTtlMs = 5 * 60000;
const deleteBatchSize = 500;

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
type HeadUpdate = {
  deviceId: string;
  minRetainedSeq: number;
  head: DeviceHead;
  etag: string;
};
type CommitRow = {
  key: string;
  deviceId: string;
  seq: number;
  size: number;
  createdAtMs: number;
};
type PlanCommit = CommitRow & { kind: "device" | "prune" };
type Plan = {
  blobs: string[];
  devices: string[];
  heads: string[];
  commits: PlanCommit[];
  headUpdates: HeadUpdate[];
  bytes: number;
  initialHeads: { key: string; etag: string }[];
};
async function collectPlan(
  e: SyncEngine,
  thresholds: GcThresholds,
  now: number,
  signal?: AbortSignal
): Promise<Plan> {
  const { remote, state, session } = e;
  const list = (prefix: string) => remote.list(prefix, { signal });
  const headObjects = await list(heads);
  const owners = await readHeads(e, headObjects, signal);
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
  for (const draft of drafts)
    for (const blob of draft.blobs)
      for (const id of blob.targetBlobIds) marked.add(id);
  const loaded = [];
  for (const obj of snapshotList) {
    const snapshot = await loadSnapshot(e, obj, signal);
    loaded.push(snapshot);
    for (const f of snapshot.files) await mark(f.blob);
  }
  const valid = await validSnapshots(e, owners, loaded, signal);
  const recent = [...valid].sort(newest).slice(0, 3);
  const unannounced = new Set<string>();
  const commitRows: CommitRow[] = [];
  for (const obj of history) {
    const match = commitPattern.exec(obj.key);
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
    commitRows.push({
      key: obj.key,
      deviceId: id,
      seq: Number(number),
      size: obj.size,
      createdAtMs: c.createdAtMs,
    });
  }
  const retirements = await listRetirements(e, signal);
  const retirementMap = new Map(
    retirements.map((item) => [item.deviceId, item])
  );
  const headByDevice = new Map<string, { key: string; etag: string }>();
  for (const obj of headObjects)
    headByDevice.set(obj.key.slice(heads.length, -5), {
      key: obj.key,
      etag: obj.etag,
    });
  const zombieIds = new Set<string>();
  const retiredIds = new Set<string>();
  for (const h of owners) {
    if (h.deviceId === e.deviceId || unannounced.has(h.deviceId)) continue;
    const retirement = retirementMap.get(h.deviceId);
    if (retirement) {
      if (
        now - retirement.retiredAtMs > thresholds.retiredDays * day &&
        valid.some((s) => (s.seen[h.deviceId] ?? 0) >= h.latestSeq)
      )
        retiredIds.add(h.deviceId);
      continue;
    }
    if (
      now - h.updatedAtMs > thresholds.zombieDays * day &&
      recent.length === 3 &&
      recent.every((s) => (s.seen[h.deviceId] ?? 0) >= h.latestSeq)
    )
      zombieIds.add(h.deviceId);
  }
  for (const [id, retirement] of retirementMap) {
    if (
      id === e.deviceId ||
      owners.some((h) => h.deviceId === id) ||
      now - retirement.retiredAtMs <= thresholds.retiredDays * day
    )
      continue;
    const rows = commitRows.filter((row) => row.deviceId === id);
    if (!rows.length) continue;
    const maxSeq = Math.max(...rows.map((row) => row.seq));
    if (valid.some((s) => (s.seen[id] ?? 0) >= maxSeq)) retiredIds.add(id);
  }
  const removedDevices = new Set([...zombieIds, ...retiredIds]);
  const planCommits: PlanCommit[] = [];
  for (const row of commitRows)
    if (removedDevices.has(row.deviceId))
      planCommits.push({ ...row, kind: "device" });
  const headUpdates: HeadUpdate[] = [];
  for (const h of owners) {
    if (removedDevices.has(h.deviceId)) continue;
    const obj = headByDevice.get(h.deviceId);
    if (!obj) continue;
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
    if (boundary <= h.minRetainedSeq) continue;
    if (!valid.some((s) => (s.seen[h.deviceId] ?? 0) >= boundary - 1)) continue;
    headUpdates.push({
      deviceId: h.deviceId,
      minRetainedSeq: boundary,
      head: h,
      etag: obj.etag,
    });
    for (const row of rows)
      if (row.seq < boundary) planCommits.push({ ...row, kind: "prune" });
  }
  const blobCandidates = (await list("wugan/blobs/")).filter(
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
    devices: [...zombieIds, ...retiredIds],
    heads: [...removedDevices]
      .filter((id) => headByDevice.has(id))
      .map((id) => headKey(id)),
    commits: planCommits,
    headUpdates,
    bytes,
    initialHeads: headObjects.map((o) => ({ key: o.key, etag: o.etag })),
  };
}
function publicPlan(plan: Plan, executed: boolean, epoch: number) {
  return {
    blobs: plan.blobs,
    devices: plan.devices,
    heads: plan.heads,
    commits: plan.commits.map((row) => row.key),
    headUpdates: plan.headUpdates.map((u) => ({
      deviceId: u.deviceId,
      minRetainedSeq: u.minRetainedSeq,
    })),
    bytes: plan.bytes,
    epoch,
    executed,
  };
}
export async function manualGC(
  e: SyncEngine,
  options: {
    desktop: boolean;
    execute?: boolean;
    signal?: AbortSignal;
    thresholds?: Partial<GcThresholds>;
  }
) {
  const { desktop, signal, execute } = options;
  if (!desktop) throw new Error("Desktop only");
  const thresholds = {
    ...defaultThresholds,
    ...(options.thresholds ?? {}),
  };
  if (!execute) {
    let epoch = 0;
    try {
      epoch = (await readGcState(e, signal)).state.epoch;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    const plan = await collectPlan(e, thresholds, Date.now(), signal);
    return publicPlan(plan, false, epoch);
  }
  const token = randomUUID();
  const startedAtMs = Date.now();
  const acquired = await updateGcState(
    e,
    (state) => {
      if (
        state.sweep &&
        state.sweep.expiresAtMs > startedAtMs &&
        state.sweep.owner !== e.deviceId
      )
        throw new Error("已有其他设备正在执行清理，请稍后重试");
      return parse(GcState, {
        formatVersion: 1,
        vaultId: state.vaultId,
        epoch: state.epoch + 1,
        sweep: {
          token,
          owner: e.deviceId,
          startedAtMs,
          expiresAtMs: startedAtMs + sweepTtlMs,
        },
      });
    },
    signal
  );
  const epoch = acquired.state.epoch;
  const renew = () =>
    updateGcState(
      e,
      (state) => {
        if (!state.sweep || state.sweep.token !== token)
          throw new Error("清理标记已失效，已中止");
        return parse(GcState, {
          ...state,
          sweep: {
            ...state.sweep,
            expiresAtMs: Date.now() + sweepTtlMs,
          },
        });
      },
      signal
    );
  try {
    const plan = await collectPlan(e, thresholds, Date.now(), signal);
    const currentHeads = await e.remote.list(heads, { signal });
    const before = new Map(plan.initialHeads.map((o) => [o.key, o.etag]));
    if (
      currentHeads.length !== before.size ||
      currentHeads.some((o) => before.get(o.key) !== o.etag)
    )
      throw new Error("远端状态已变化，已中止清理，请重新运行");
    await renew();
    const skippedPrune = new Set<string>();
    for (const update of plan.headUpdates) {
      const updated = parse(DeviceHead, {
        ...update.head,
        minRetainedSeq: update.minRetainedSeq,
      });
      try {
        await e.remote.put(
          headKey(update.deviceId),
          utf8(JSON.stringify(updated)).buffer,
          "application/json",
          { signal, ifMatch: update.etag }
        );
      } catch (err) {
        if (err instanceof RemoteError && [409, 412].includes(err.status)) {
          skippedPrune.add(update.deviceId);
          continue;
        }
        throw err;
      }
    }
    const keys = [
      ...plan.commits
        .filter(
          (row) => row.kind === "device" || !skippedPrune.has(row.deviceId)
        )
        .map((row) => row.key),
      ...plan.heads,
      ...plan.blobs,
    ];
    for (let i = 0; i < keys.length; i += deleteBatchSize) {
      checkBatchAbort(signal);
      const batch = keys.slice(i, i + deleteBatchSize);
      for (const key of batch) {
        checkBatchAbort(signal);
        await e.remote.delete(key, signal);
      }
      await renew();
    }
    return publicPlan(plan, true, epoch);
  } finally {
    try {
      await updateGcState(
        e,
        (state) => {
          if (!state.sweep || state.sweep.token !== token) return state;
          return parse(GcState, {
            formatVersion: 1,
            vaultId: state.vaultId,
            epoch: state.epoch,
          });
        },
        signal
      );
    } catch {}
  }
}
function checkBatchAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}
