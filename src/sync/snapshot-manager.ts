import * as v from "valibot";
import type { SyncActivityChange } from "../core/activity";
import {
  CommitBlameSchema,
  isValidBlamePayload,
  validateBlamePayload,
} from "../core/blame";
import { normalizeSyncPath } from "../core/path";
import { SpeedMeter, type SyncProgress } from "../core/progress";
import {
  BlobRef,
  type ConflictEntry,
  DeviceHead,
  type Op,
} from "../core/schema";
import { happensBefore, mergeMax, type Seen } from "../core/vector";
import { randomUUID, sha256 } from "../crypto/bytes";
import { decodeMetadata, encodeMetadata } from "../crypto/envelope";
import { checkAbort, type RemoteObject } from "../remote/store";
import { admissionCursorMapKey, isAdmissionActive } from "./admission-io";
import { applyCommit } from "./apply";
import {
  applyBlameOpsToL1,
  buildSnapshotBlameCurOps,
  clearBlameL1,
} from "./blame";
import { reviewBatch } from "./bulk-guard";
import { readGcState } from "./devices";
import type { SyncEngine } from "./engine";
import { isRetainedHeldRecord } from "./epoch-join-guard";
import { ADMISSION_BOOTSTRAP_LOCK_KEY } from "./epoch-ns";
import { epochOneBase, loadEpochTreeAtFrontier } from "./epoch-root";
import { archiveFloor, coversArchive } from "./gc-archive";
import { type HeadRef, readHeads } from "./head-store";
import { sameLogicalRow } from "./logical-reduce";
import { commitKey, commits, required } from "./protocol";
export const snapshots = "wugan/snapshots/";
export const snapshotsRootFor = (epochId?: string) =>
  epochId ? `wugan/e/${epochId}/snapshots/` : snapshots;
const id = DeviceHead.pipe[0].entries.deviceId;
const num = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const commitRef = v.object({
  deviceId: id,
  seq: num,
  createdAtMs: v.optional(num),
  path: v.optional(v.string()),
});
const row = v.object({
  path: v.string(),
  blob: BlobRef,
  mtimeMs: num,
  lastCommit: commitRef,
  contentCommit: v.optional(commitRef),
});
const schema = v.pipe(
  v.object({
    formatVersion: v.literal(1),
    vaultId: id,
    deviceId: id,
    createdAtMs: num,
    seen: v.record(id, num),
    files: v.array(row),
    guard: v.optional(v.literal("strict-v1")),
    epochId: v.optional(id),
    baseRootSha256: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
    blame: v.optional(CommitBlameSchema),
  }),
  v.check(
    (s) =>
      !s.blame ||
      isValidBlamePayload(s.blame, new Set(s.files.map((f) => f.path)))
  )
);
export const SnapshotSchema = schema;
export type Snapshot = v.InferOutput<typeof schema> & { contentHash: string };
// 1. Decouple optional Snapshot.blame validation on read so bad/oversized blame degrades safely without blocking snapshot load.
export function parseSnapshotWithGracefulBlame(raw: unknown): {
  snapshot: v.InferOutput<typeof schema>;
  blameWarning?: string;
} {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "blame" in raw &&
    (raw as Record<string, unknown>).blame !== undefined
  ) {
    const { blame: rawBlame, ...rest } = raw as Record<string, unknown>;
    const snapshot = v.parse(schema, rest);
    const checked = validateBlamePayload(
      rawBlame,
      new Set(snapshot.files.map((f) => f.path))
    );
    if (checked.blame) {
      return { snapshot: { ...snapshot, blame: checked.blame } };
    }
    return { snapshot, blameWarning: checked.warning };
  }
  return { snapshot: v.parse(schema, raw) };
}
function key(
  s: Pick<Snapshot, "createdAtMs" | "deviceId" | "contentHash" | "epochId">
) {
  return `${snapshotsRootFor(s.epochId)}${s.createdAtMs}-${s.deviceId}-${s.contentHash}.json.gz.enc`;
}
export function isFloorSnapshot(s: Snapshot, floor: Seen) {
  return (
    s.guard === "strict-v1" &&
    s.epochId === undefined &&
    Object.keys({ ...floor, ...s.seen }).every(
      (d) => (s.seen[d] ?? 0) === (floor[d] ?? 0)
    ) &&
    s.files.every((f) => f.blob.epochId === undefined)
  );
}
export async function snapshotBlockReason(e: SyncEngine, pending = 0) {
  if ((await e.state.outbox()).length) return "存在待发布的本地变更";
  if ((await e.state.pending()).length) return "存在待处理的本地结构变更";
  if (await e.state.getResolution()) return "存在未完成的冲突解决操作";
  if (e.state.conflicts.size) return "存在未解决冲突";
  if (e.state.getRetainedUnrecovered().some((r) => isRetainedHeldRecord(r)))
    return "存在未裁决的保全记录";
  if (!(await e.state.snapshotTrusted()))
    return "本地状态来自旧版本，需要完整重新同步后才能生成可信快照";
  if (pending > 0) return "存在待同步变更";
}
export async function createSnapshot(
  e: SyncEngine,
  signal?: AbortSignal,
  pending = 0
) {
  e.assertWritable();
  if (
    !e.session.epochId &&
    (await e.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, signal)) &&
    !(await isAdmissionActive(
      { remote: e.remote, state: e.state, session: e.session },
      signal
    ))
  )
    throw new Error("存在未完成的纪元迁移锁，暂不能创建快照");
  const blocked = await snapshotBlockReason(e, pending);
  if (blocked) throw new Error(`${blocked}，解决或同步完成后再生成快照`);
  const { state, deviceId, session, remote } = e;
  const seen = (await state.getSeen()) ?? {};
  if (await isAdmissionActive(e, signal)) {
    const tree = await loadEpochTreeAtFrontier({
      remote,
      state,
      session,
      signal,
    });
    if (
      tree.unresolvedConcurrentPaths.length ||
      Object.keys({ ...seen, ...tree.frontier }).some(
        (d) => (seen[d] ?? 0) !== (tree.frontier[d] ?? 0)
      ) ||
      tree.files.size !== state.files.size ||
      [...tree.files].some(
        ([p, row]) => !sameLogicalRow(row, state.files.get(p))
      )
    )
      throw new Error("本地状态与认证树不一致或存在并发版本，无法生成可信快照");
  }
  const createdAtMs = Date.now();
  const snapshot = v.parse(schema, {
    formatVersion: 1,
    deviceId,
    vaultId: session.vaultId,
    createdAtMs,
    seen,
    files: [...state.files.values()],
    guard: "strict-v1",
    ...(session.epochId ? { epochId: session.epochId } : {}),
    ...(session.epochId && session.rootRecordSha256
      ? { baseRootSha256: session.rootRecordSha256 }
      : {}),
  });
  const bytes = await encodeMetadata(
    session.keys.metaKey,
    session.vaultId,
    5,
    snapshot,
    session.epochId
  );
  const name = key({ ...snapshot, contentHash: await sha256(bytes) });
  const { sweep } = (await readGcState(e, signal)).state;
  if (sweep && sweep.expiresAtMs > Date.now())
    throw new Error("清理进行中，暂不能创建快照");
  checkAbort(signal);
  await remote.put(name, bytes.buffer, "application/octet-stream", { signal });
  checkAbort(signal);
  await state.commit({ snapshot: { seen, createdAtMs } });
  return name;
}
export async function snapshotIfDue(
  e: SyncEngine,
  signal?: AbortSignal,
  pending = 0
) {
  if (await snapshotBlockReason(e, pending)) return;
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
    await createSnapshot(e, signal, pending);
}
export async function loadSnapshot(
  e: SyncEngine,
  obj: RemoteObject,
  signal?: AbortSignal
): Promise<Snapshot> {
  const bytes = await required(e.remote, obj.key, signal, obj.etag);
  const contentHash = await sha256(bytes);
  const { keys, vaultId } = e.session;
  const { snapshot: parsed, blameWarning } = parseSnapshotWithGracefulBlame(
    await decodeMetadata(keys.metaKey, vaultId, 5, bytes, e.session.epochId)
  );
  if (blameWarning) {
    console.warn(
      `[wugan-sync] Ignored invalid snapshot blame (${obj.key}): ${blameWarning}`
    );
  }
  const s = {
    ...parsed,
    contentHash,
  };
  if (
    s.vaultId !== vaultId ||
    key(s) !== obj.key ||
    s.epochId !== e.session.epochId ||
    (s.baseRootSha256 !== undefined &&
      s.baseRootSha256 !== e.session.rootRecordSha256)
  )
    throw new Error("Invalid snapshot identity");
  const paths = new Set<string>();
  for (const f of s.files) {
    if (
      normalizeSyncPath(f.path).path !== f.path ||
      paths.has(f.path) ||
      f.lastCommit.seq > (s.seen[f.lastCommit.deviceId] ?? 0) ||
      (f.contentCommit !== undefined &&
        (f.contentCommit.seq > (s.seen[f.contentCommit.deviceId] ?? 0) ||
          (f.contentCommit.path !== undefined &&
            normalizeSyncPath(f.contentCommit.path).path !==
              f.contentCommit.path)))
    )
      throw new Error("Invalid snapshot row");
    paths.add(f.path);
  }
  return s;
}
export function newest(
  a: Pick<Snapshot, "createdAtMs" | "deviceId" | "contentHash">,
  b: Pick<Snapshot, "createdAtMs" | "deviceId" | "contentHash">
) {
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
export function selectSnapshot<
  T extends Pick<Snapshot, "createdAtMs" | "deviceId" | "contentHash" | "seen">,
>(items: T[]) {
  return items
    .filter((a) => !items.some((b) => happensBefore(a.seen, b.seen)))
    .sort(newest)[0];
}
async function commitSets(
  e: SyncEngine,
  heads: DeviceHead[],
  signal?: AbortSignal
) {
  const sets = new Map<string, Set<string>>();
  for (const h of heads)
    sets.set(
      h.deviceId,
      new Set(
        (
          await e.remote.list(commits(h.deviceId, e.session.epochId), {
            signal,
          })
        ).map((o) => o.key)
      )
    );
  return sets;
}
function snapshotValid(
  s: Pick<Snapshot, "seen" | "guard">,
  heads: DeviceHead[],
  sets: Map<string, Set<string>>,
  epochId?: string,
  strictFrontier = false
) {
  if (s.guard !== "strict-v1") return false;
  if (epochId !== undefined || strictFrontier) {
    const allowed = new Set(heads.map((h) => h.deviceId));
    for (const [d, n] of Object.entries(s.seen))
      if (n !== 0 && !allowed.has(d)) return false;
  }
  return heads.every((h) => {
    const d = h.deviceId;
    const seq = s.seen[d] ?? 0;
    if (
      seq < h.minRetainedSeq - 1 ||
      seq > h.latestSeq ||
      h.latestSeq - seq > (sets.get(d)?.size ?? 0)
    )
      return false;
    for (let n = seq + 1; n <= h.latestSeq; n++)
      if (!sets.get(d)?.has(commitKey(d, n, epochId))) return false;
    return true;
  });
}
export async function validSnapshots(
  e: SyncEngine,
  heads: DeviceHead[],
  all: Snapshot[],
  signal?: AbortSignal
) {
  const sets = await commitSets(e, heads, signal);
  const floor = await archiveFloor(e, signal);
  return all.filter(
    (s) =>
      coversArchive(s.seen, floor) &&
      snapshotValid(s, heads, sets, e.session.epochId)
  );
}
export async function catchup(
  e: SyncEngine,
  refs: HeadRef[],
  seen: Seen,
  retired: boolean,
  requiredSnapshot: boolean,
  signal?: AbortSignal,
  salvage?: { affected: string[]; oldSeqs: number[] },
  admission?: {
    heads: DeviceHead[];
    cursor: {
      offset: number;
      lastLineSha256: string;
      bootstrapLineSha256: string;
    };
  },
  onProgress?: (progress: SyncProgress) => void
) {
  if (!admission && (await isAdmissionActive(e, signal)))
    throw new Error("已准入仓库不能采用普通历史快照");
  const candidates = admission
    ? []
    : await e.remote.list(snapshotsRootFor(e.session.epochId), {
        signal,
      });
  const floor = admission
    ? Object.fromEntries(
        admission.heads.map((h) => [h.deviceId, h.minRetainedSeq - 1])
      )
    : await archiveFloor(e, signal);
  const heads = admission
    ? admission.heads
    : (await readHeads(e, refs, signal)).map((item) => item.head);
  const sets = admission
    ? new Map(
        admission.heads.map((h) => [
          h.deviceId,
          new Set(
            Array.from(
              { length: Math.max(0, h.latestSeq - h.minRetainedSeq + 1) },
              (_, i) =>
                commitKey(h.deviceId, h.minRetainedSeq + i, e.session.epochId)
            )
          ),
        ])
      )
    : await commitSets(e, heads, signal);
  type Choice = Pick<
    Snapshot,
    "createdAtMs" | "deviceId" | "contentHash" | "seen" | "guard"
  >;
  const valid: { choice: Choice; obj: RemoteObject; snapshot: Snapshot }[] = [];
  for (const obj of candidates) {
    checkAbort(signal);
    try {
      const snapshot = await loadSnapshot(e, obj, signal);
      if (
        e.session.epochId &&
        e.session.rootRecordSha256 &&
        snapshot.baseRootSha256 !== e.session.rootRecordSha256
      )
        continue;
      if (
        !coversArchive(snapshot.seen, floor) ||
        !snapshotValid(snapshot, heads, sets, e.session.epochId, !!admission)
      )
        continue;
      valid.push({
        choice: {
          createdAtMs: snapshot.createdAtMs,
          deviceId: snapshot.deviceId,
          contentHash: snapshot.contentHash,
          seen: snapshot.seen,
          guard: snapshot.guard,
        },
        obj,
        snapshot,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  const bestChoice = selectSnapshot(valid.map((item) => item.choice));
  const picked = admission
    ? e.session.epochId
      ? null
      : await epochOneBase(
          e.remote,
          e.session,
          floor,
          Object.fromEntries(heads.map((h) => [h.deviceId, h.latestSeq])),
          signal
        )
    : bestChoice
      ? valid.find((item) => item.choice === bestChoice)?.snapshot
      : undefined;
  if (!picked) {
    if (
      requiredSnapshot ||
      !coversArchive(seen, floor) ||
      (!refs.length && candidates.length)
    )
      throw new Error("需要一台已有完整数据的设备在线生成快照");
    return [];
  }
  const target = new Map(picked.files.map((f) => [f.path, f]));
  if (e.bulkGuard) {
    const deletions: { kind: "delete"; path: string }[] = [];
    for (const [path, current] of e.state.files) {
      if (
        !target.has(path) &&
        (picked.seen[current.lastCommit.deviceId] ?? 0) >=
          current.lastCommit.seq
      )
        deletions.push({ kind: "delete", path });
    }
    await reviewBatch(e, deletions, true, signal);
  }
  const files = [];
  const removeFiles: string[] = [];
  const activity: SyncActivityChange[] = [];
  const conflicts: ConflictEntry[] = [];
  const removeConflicts: string[] = [];
  const pending: {
    opId: string;
    op: Op;
    retries: number;
    createdAtMs: number;
  }[] = [];
  const dirtyPaths = new Set<string>();
  const allPaths = [...new Set([...target.keys(), ...e.state.files.keys()])];
  const attachmentState = e.state.getAttachmentStateSync();
  let pullProgress:
    | {
        doneFiles: number;
        totalFiles: number;
        doneBytes: number;
        totalBytes: number;
        meter: SpeedMeter;
        emit: (progress: SyncProgress) => void;
      }
    | undefined;
  if (onProgress) {
    let totalFiles = 0;
    let totalBytes = 0;
    for (const p of allPaths) {
      const current = e.state.files.get(p);
      const next = target.get(p);
      if (!next) continue;
      if (
        current &&
        (picked.seen[current.lastCommit.deviceId] ?? 0) < current.lastCommit.seq
      )
        continue;
      if (current?.blob.plainSha256 === next.blob.plainSha256) continue;
      if (
        e.disk.ignored?.(p) ||
        e.disk.exceedsLimit?.(next.blob.plainSize, p) ||
        attachmentState.entries[p]?.status === "evicted"
      )
        continue;
      totalFiles++;
      totalBytes += next.blob.plainSize;
    }
    const meter = new SpeedMeter();
    meter.reset(0);
    pullProgress = {
      doneFiles: 0,
      totalFiles,
      doneBytes: 0,
      totalBytes,
      meter,
      emit: onProgress,
    };
    if (totalFiles > 0) {
      onProgress({
        phase: "pull",
        transferState: "transferring",
        done: 0,
        total: totalFiles,
        bytesDone: 0,
        bytesTotal: totalBytes,
      });
    }
  }
  for (const path of allPaths) {
    const current = e.state.files.get(path);
    const next = target.get(path);
    if (
      current &&
      (picked.seen[current.lastCommit.deviceId] ?? 0) < current.lastCommit.seq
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
        vaultId: picked.vaultId,
        deviceId: picked.deviceId,
        seq: picked.seen[picked.deviceId] ?? 0,
        seen: picked.seen,
        createdAtMs: picked.createdAtMs,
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
      signal,
      pullProgress
    );
    if (next && changes.files.length) files.push(next);
    activity.push(...changes.changes);
    removeFiles.push(...changes.removeFiles);
    pending.push(...changes.pending);
    for (const p of changes.dirtyPaths) dirtyPaths.add(p);
    conflicts.push(...changes.conflicts);
    removeConflicts.push(...changes.removeConflicts);
    if (changes.scopeSkipped || changes.attachmentState)
      await e.state.commit({
        ...(changes.scopeSkipped ? { scopeSkipped: changes.scopeSkipped } : {}),
        ...(changes.attachmentState
          ? { attachmentState: changes.attachmentState }
          : {}),
      });
  }
  const deviceId = retired ? randomUUID() : e.deviceId;
  const blameOps = picked.blame ? buildSnapshotBlameCurOps(picked, files) : [];
  checkAbort(signal);
  await e.state.commit({
    files,
    removeFiles,
    ...(pending.length ? { pending } : {}),
    ...(conflicts.length ? { conflicts } : {}),
    ...(removeConflicts.length ? { removeConflicts } : {}),
    ...(dirtyPaths.size ? { addDirtyPaths: [...dirtyPaths] } : {}),
    ...(blameOps.length ? { blameOps } : {}),
    seen: mergeMax(seen, picked.seen),
    headEtags: {},
    ...(admission
      ? {
          admissionCursorPut: {
            mapKey: await admissionCursorMapKey(e.state, e.session),
            cursor: admission.cursor,
          },
          metaPut: { admissionEnabled: true },
        }
      : {}),
    deviceId,
    ...(retired && salvage ? { salvage } : {}),
  });
  if (blameOps.length) {
    clearBlameL1(e);
    applyBlameOpsToL1(e, blameOps);
  }
  e.deviceId = deviceId;
  return activity;
}

export const snapshotObjectKey = key;
