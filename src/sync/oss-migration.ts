import { parse } from "valibot";
import { DeviceHead } from "../core/schema";
import { randomUUID } from "../crypto/bytes";
import type { SyncEngine } from "./engine";
import {
  appendHeadLog,
  listHeadRefs,
  readHeadLog,
  readHeadRef,
  readLogTailEntry,
  supportsHeadLog,
} from "./head-store";
import { commitKey, commits } from "./protocol";

async function verifyCommits(
  e: SyncEngine,
  deviceId: string,
  from: number,
  to: number,
  signal?: AbortSignal
) {
  if (to <= from) return;
  const list = await e.remote.list(commits(deviceId), {
    signal,
    startAfter: commitKey(deviceId, from),
  });
  if (list.length < to - from) throw new Error("远端提交序列不完整");
  for (let seq = from + 1; seq <= to; seq++) {
    if (list[seq - from - 1]?.key !== commitKey(deviceId, seq))
      throw new Error("远端提交序列不连续");
  }
}

function isLeading(err: unknown) {
  return (
    err instanceof Error &&
    err.message === "远端 Head 领先于 Outbox（同一设备存在并发实例）"
  );
}

async function migrateDevice(
  e: SyncEngine,
  deviceId: string,
  legacyHead: DeviceHead | null,
  localSeq: number,
  signal?: AbortSignal
) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const refs = await listHeadRefs(e, { signal });
    const logRef = refs.find((ref) => ref.deviceId === deviceId && !ref.legacy);
    if (logRef) {
      await readHeadLog(e, logRef, signal);
      const tail = await readLogTailEntry(e, logRef, signal);
      if (tail.kind !== "migrate") {
        if (localSeq > tail.head.latestSeq)
          throw new Error("远端 Head 日志落后于本地已确认进度");
        return;
      }
      const candidate = Math.max(localSeq, tail.head.latestSeq);
      if (candidate <= tail.head.latestSeq) return;
      await verifyCommits(e, deviceId, tail.head.latestSeq, candidate, signal);
      const retired =
        tail.head.status === "retired" || legacyHead?.status === "retired";
      const head = parse(DeviceHead, {
        formatVersion: 1,
        deviceId,
        latestSeq: candidate,
        minRetainedSeq: Math.max(
          tail.head.minRetainedSeq,
          legacyHead?.minRetainedSeq ?? 1
        ),
        updatedAtMs: tail.head.updatedAtMs,
        ...(retired ? { status: "retired" as const } : {}),
      });
      try {
        const outcome = await appendHeadLog(
          e,
          deviceId,
          {
            head,
            kind: "migrate",
            opId: randomUUID(),
            actorDeviceId: e.deviceId,
          },
          { signal, allowCreate: false, expectedTailKind: "migrate" }
        );
        if (outcome.status === "conflict") {
          if (outcome.tail && outcome.tail.head.latestSeq >= candidate) return;
          continue;
        }
        return;
      } catch (err) {
        if (isLeading(err)) continue;
        throw err;
      }
    }
    if (!legacyHead) return;
    const base = legacyHead;
    const candidate = Math.max(base.latestSeq, localSeq);
    await verifyCommits(e, deviceId, base.latestSeq, candidate, signal);
    const head = parse(DeviceHead, {
      ...base,
      latestSeq: candidate,
    });
    try {
      const outcome = await appendHeadLog(
        e,
        deviceId,
        {
          head,
          kind: "migrate",
          opId: randomUUID(),
          actorDeviceId: e.deviceId,
        },
        { signal, allowCreate: true, expectedTailKind: "migrate" }
      );
      if (outcome.status === "conflict") {
        if (outcome.tail && outcome.tail.head.latestSeq >= candidate) return;
        continue;
      }
      return;
    } catch (err) {
      if (isLeading(err)) continue;
      throw err;
    }
  }
  throw new Error("旧 OSS 仓库 Head 迁移冲突，稍后自动重试");
}

export async function ensureOssHeadLogMigrated(
  e: SyncEngine,
  signal?: AbortSignal
) {
  if (!supportsHeadLog(e.remote)) return;
  if (await e.state.isOssHeadLogMigrated()) return;
  const localSeen = (await e.state.getSeen()) ?? {};
  const refs = await listHeadRefs(e, { signal, legacy: "missing" });
  const legacyByDevice = new Map<string, DeviceHead>();
  for (const ref of refs) {
    if (!ref.legacy) continue;
    const { head } = await readHeadRef(e, ref, signal);
    legacyByDevice.set(ref.deviceId, head);
  }
  const ids = new Set<string>();
  for (const ref of refs) ids.add(ref.deviceId);
  for (const id of ids) {
    if (Reflect.has(Object.prototype, id)) continue;
    await migrateDevice(
      e,
      id,
      legacyByDevice.get(id) ?? null,
      localSeen[id] ?? 0,
      signal
    );
  }
  await e.state.commit({ ossHeadLogMigrated: true, headEtags: {} });
}
