import type { BlobRef, Commit } from "../core/schema";
import { sha256 } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import type { Disk } from "./engine";
import {
  type EpochFreshInitMarker,
  getEpochFreshInitMarker,
} from "./epoch-join-guard";
import type { VaultSession } from "./vault";

export const FRESH_MATERIALIZATION_KEY = "epochFreshMaterialization";

type Write = {
  path: string;
  before: string | null;
  target: string | null;
  done: boolean;
  blob?: BlobRef;
  mtimeMs?: number;
  lastCommit?: { deviceId: string; seq: number };
};
type Journal = {
  txId: string;
  vaultId: string;
  epoch: number;
  epochId: string;
  rootRecordSha256: string;
  writes: Write[];
};

export function newJournal(marker: EpochFreshInitMarker): Journal {
  if (!marker.txId) throw Error("缺少 fresh 事务标识");
  const { vaultId, epoch, epochId, rootRecordSha256 } = marker;
  return {
    txId: marker.txId,
    vaultId,
    epoch,
    epochId,
    rootRecordSha256,
    writes: [],
  };
}

export async function freshJournal(state: StateStore) {
  const marker = await getEpochFreshInitMarker(state);
  if (!marker) return null;
  const journal = await state.getMeta<Journal>(FRESH_MATERIALIZATION_KEY);
  if (
    !journal ||
    !journal.txId ||
    journal.txId !== marker.txId ||
    journal.vaultId !== marker.vaultId ||
    journal.epoch !== marker.epoch ||
    journal.epochId !== marker.epochId ||
    journal.rootRecordSha256 !== marker.rootRecordSha256 ||
    !Array.isArray(journal.writes)
  )
    throw Error("fresh 物化计划缺失或来源不符，保留现场");
  const paths = new Set<string>();
  for (const w of journal.writes) {
    if (
      !w?.path ||
      paths.has(w.path) ||
      typeof w.done !== "boolean" ||
      [w.before, w.target].some(
        (x) =>
          x !== null && (typeof x !== "string" || !/^[0-9a-f]{64}$/.test(x))
      ) ||
      (w.blob &&
        (w.blob.plainSha256 !== w.target || w.blob.epochId !== journal.epochId))
    )
      throw Error("fresh 物化记录损坏");
    paths.add(w.path);
  }
  return journal;
}

// 9-1 统一物化归约器：fresh 日志、同纪元 join 恢复与跨纪元接续共用同一判定
export type MaterializationOrigin = "target" | "before" | "edited" | "unknown";

export function materializationOrigin(
  before: string | null,
  target: string | null,
  actual: string | null,
  applied: boolean
): MaterializationOrigin {
  if (actual === target) return "target";
  if (!applied && actual === before) return "before";
  return applied ? "edited" : "unknown";
}

export function diskOrigin(
  before: string | null,
  target: string | null,
  actual: string | null,
  done: boolean
): MaterializationOrigin {
  return materializationOrigin(before, target, actual, done);
}

export async function journalDisk(
  state: StateStore,
  session: VaultSession,
  disk: Disk,
  commit: Pick<Commit, "deviceId" | "seq" | "createdAtMs">
): Promise<Disk> {
  const journal = await freshJournal(state);
  if (!journal) return disk;
  if (
    journal.vaultId !== session.vaultId ||
    journal.epochId !== session.epochId ||
    journal.rootRecordSha256 !== session.rootRecordSha256 ||
    !disk.read
  )
    throw Error("fresh 物化会话不符");
  const readPath = disk.read.bind(disk);
  const digest = async (path: string) => {
    const read = await readPath(path);
    return read ? sha256(read.data) : null;
  };
  const save = () =>
    state.commit({ metaPut: { [FRESH_MATERIALIZATION_KEY]: journal } });
  return {
    read: disk.read.bind(disk),
    ignored: disk.ignored?.bind(disk),
    size: disk.size?.bind(disk),
    exceedsLimit: disk.exceedsLimit?.bind(disk),
    async apply(op, content, expected) {
      const path = op.kind === "rename" ? op.from : op.path;
      const before = await digest(path);
      if (before !== expected) throw Error("fresh 写盘前文件已变更");
      const changes: Write[] =
        op.kind === "rename"
          ? [
              { path, before, target: null, done: false },
              {
                path: op.to,
                before: await digest(op.to),
                target: before,
                done: false,
              },
            ]
          : [
              {
                path,
                before,
                target: content ? await sha256(content) : null,
                done: false,
              },
            ];
      if (op.kind === "rename") {
        const source = state.files.get(op.from);
        const blob = op.baseBlob ?? source?.blob;
        if (blob && blob.plainSha256 === before) {
          changes[1].blob = blob;
          changes[1].mtimeMs = source?.mtimeMs ?? commit.createdAtMs;
          changes[1].lastCommit = {
            deviceId: commit.deviceId,
            seq: commit.seq,
          };
        }
      }
      if (op.kind === "put" && op.blob.plainSha256 === changes[0].target) {
        changes[0].blob = op.blob;
        changes[0].mtimeMs = op.mtimeMs;
        changes[0].lastCommit = { deviceId: commit.deviceId, seq: commit.seq };
      }
      for (const write of changes) {
        const previous = journal.writes.find((w) => w.path === write.path);
        if (previous) {
          const origin = diskOrigin(
            previous.before,
            previous.target,
            write.before,
            previous.done
          );
          if (origin === "edited" || origin === "unknown")
            throw Error("fresh 物化后存在新编辑，需三方对账");
        }
        journal.writes = journal.writes.filter((w) => w.path !== write.path);
        journal.writes.push(write);
      }
      await save();
      await disk.apply(op, content, expected);
      for (const write of changes) {
        if ((await digest(write.path)) !== write.target)
          throw Error("fresh 写盘核验失败");
        write.done = true;
      }
      await save();
    },
  };
}
