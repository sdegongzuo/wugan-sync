import { runBatch } from "../core/concurrency";
import { randomUUID, utf8 } from "../crypto/bytes";
import { checkAbort, RemoteError, type RemoteObject } from "../remote/store";
import { readGcState, retireDevice, updateGcState } from "./devices";
import type { SyncEngine } from "./engine";
import { archiveFloor, archiveHead } from "./gc-archive";
import type { Plan } from "./gc-manager";
import { supportsHeadLog } from "./head-store";
import { headKey, heads } from "./protocol";
import { snapshots } from "./snapshot-manager";

const leaseMs = 10 * 60_000;
export function inventory(objects: RemoteObject[]) {
  return JSON.stringify(
    objects
      .map((o) => [
        o.key,
        o.etag,
        o.size,
        o.key.startsWith("wugan/blobs/") ? o.modifiedAtMs : 0,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  );
}
function strong(etag?: string) {
  if (!etag || etag.startsWith("W/")) throw new Error("清理需要强 ETag");
  return etag;
}
async function checkConditionalWrite(
  e: SyncEngine,
  token: string,
  signal?: AbortSignal
) {
  const key = `wugan/gc/check-${token}`;
  try {
    const probe = await e.remote.put(
      key,
      new ArrayBuffer(0),
      "application/octet-stream",
      {
        ifMatch: `"${token}"`,
        signal,
      }
    );
    await e.remote
      .delete(key, undefined, strong(probe.etag))
      .catch(() => undefined);
  } catch (err) {
    if (err instanceof RemoteError && err.status === 412) return;
    throw err;
  }
  throw new Error("远端未执行 If-Match 条件写入，已阻止清理");
}
export async function executeSweep(
  e: SyncEngine,
  plan: Plan,
  epoch: number,
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void
) {
  const remote = e.remote;
  if (supportsHeadLog(remote))
    throw new Error("阿里云 OSS 当前版本仅支持清理预览，暂不支持真实清理");
  const keys = [...plan.commits.map((c) => c.key), ...plan.blobs];
  const total = keys.length + plan.heads.length;
  if (!total) throw new Error("没有可清理的对象");
  const token = randomUUID();
  const expected = new Map<string, RemoteObject>();
  for (const group of plan.inventory.values())
    for (const obj of group) expected.set(obj.key, obj);
  function original(key: string) {
    return strong(expected.get(key)?.etag);
  }
  for (const key of [...keys, ...plan.heads]) original(key);
  let done = 0;
  await checkConditionalWrite(e, token, signal);
  const startedAtMs = Date.now();
  const sweep = {
    token,
    owner: e.deviceId,
    startedAtMs,
    expiresAtMs: startedAtMs + leaseMs,
  };
  const headList = [...(plan.inventory.get(heads) ?? [])];
  const snapshotStamp = inventory(plan.inventory.get(snapshots) ?? []);
  async function guard() {
    checkAbort(signal);
    if (inventory(await remote.list(snapshots, { signal })) !== snapshotStamp)
      throw new Error("快照已变化，清理中止");
    const listed = await remote.list(heads, { signal });
    if (inventory(listed) !== inventory(headList))
      throw new Error("远端 Head 已变化，清理中止");
    const record = await readGcState(e, signal);
    strong(record.etag);
    if (
      record.state.sweep?.token !== token ||
      record.state.epoch !== epoch + 1 ||
      record.state.sweep.expiresAtMs - Date.now() < 120_000
    )
      throw new Error("清理租约失效或即将到期，请重新预览");
    checkAbort(signal);
  }
  async function checkBatch(batch: string[]) {
    for (let i = 0; i < batch.length; i += 16) {
      await runBatch(
        batch.slice(i, i + 16).map(async (key) => {
          const obj = await remote.head(key, signal);
          const before = expected.get(key);
          if (
            !obj ||
            !before ||
            obj.etag !== before.etag ||
            obj.size !== before.size ||
            (key.startsWith("wugan/blobs/") &&
              Math.floor(obj.modifiedAtMs / 1000) !==
                Math.floor(before.modifiedAtMs / 1000))
          )
            throw new Error("清理对象已变化，请重新预览");
        })
      );
    }
  }
  const deleted = new Set<string>();
  let failure: unknown;
  let result = 0;
  try {
    await updateGcState(
      e,
      (state) => {
        if (state.sweep && state.sweep.expiresAtMs > Date.now())
          throw new Error("其他设备正在清理");
        if (state.epoch !== epoch)
          throw new Error("清理代次已变化，请重新预览");
        return { ...state, epoch: epoch + 1, sweep };
      },
      signal
    );
    onProgress?.(0, total);
    for (const [prefix, objects] of plan.inventory) {
      if (
        inventory(await remote.list(prefix, { signal })) !== inventory(objects)
      )
        throw new Error("远端清单已变化，清理中止");
    }
    await guard();
    for (const update of plan.headUpdates) {
      const h = plan.owners.find((h) => h.deviceId === update.deviceId);
      if (!h || h.deviceId !== e.deviceId) throw new Error("只能裁剪本机提交");
      const key = headKey(h.deviceId);
      const next = await remote.put(
        key,
        utf8(JSON.stringify({ ...h, ...update })).buffer,
        "application/json",
        { ifMatch: original(key), signal }
      );
      strong(next.etag);
      headList[headList.findIndex((obj) => obj.key === key)] = next;
    }
    for (const key of plan.heads) {
      await guard();
      const h = plan.owners.find((h) => headKey(h.deviceId) === key);
      if (!h || h.deviceId === e.deviceId) throw new Error("无效的归档设备");
      await archiveHead(e, h, signal);
      if (((await archiveFloor(e, signal))[h.deviceId] ?? -1) !== h.latestSeq)
        throw new Error("归档进度未确认");
      await retireDevice(e, h.deviceId, signal);
      await guard();
      await remote.delete(key, undefined, original(key));
      deleted.add(key);
      headList.splice(
        headList.findIndex((obj) => obj.key === key),
        1
      );
      onProgress?.(++done, total);
    }
    const width = remote.deleteMany ? 500 : 4;
    for (let i = 0; i < keys.length; i += width) {
      const batch = keys.slice(i, i + width);
      await checkBatch(batch);
      await guard();
      if (remote.deleteMany) await remote.deleteMany(batch);
      else
        await runBatch(
          batch.map((key) => remote.delete(key, undefined, original(key)))
        );
      for (const key of batch) deleted.add(key);
      done += batch.length;
      onProgress?.(done, total);
    }
    await guard();
    const removed = new Set(keys);
    for (const prefix of ["wugan/commits/", "wugan/blobs/"]) {
      if (
        (await remote.list(prefix, { signal })).some((o) => removed.has(o.key))
      )
        throw new Error("部分对象未删除，请重新预览");
    }
    result = epoch + 1;
  } catch (err) {
    failure = err;
  }
  let confirmError: unknown;
  try {
    if (failure && deleted.size) {
      const listed = new Set<string>();
      for (const prefix of ["wugan/heads/", "wugan/commits/", "wugan/blobs/"])
        for (const obj of await remote.list(prefix)) listed.add(obj.key);
      if ([...deleted].some((key) => listed.has(key)))
        throw new Error("清理停止后仍存在已删除对象");
    }
  } catch (err) {
    confirmError = err;
  }
  try {
    await updateGcState(e, (state) => {
      if (state.sweep?.token !== token) return state;
      const { sweep: _, ...rest } = state;
      return rest;
    });
  } catch (releaseError) {
    if (!failure) throw releaseError;
  }
  if (confirmError) {
    const first = failure instanceof Error ? failure.message : String(failure);
    const second =
      confirmError instanceof Error
        ? confirmError.message
        : String(confirmError);
    failure = new Error(`${first}；${second}`);
  }
  if (failure) throw failure;
  return result;
}
