import { sha256 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import type { SyncEngine } from "./engine";
import { readVersion } from "./history";
import type { Change } from "./outbox";

export type BulkReview = {
  inbound: boolean;
  deleted: string[];
  modified: string[];
};
export type BulkDecision = "continue" | "pause" | "restore";
export type BulkGuard = (
  review: BulkReview,
  signal?: AbortSignal
) => Promise<BulkDecision>;

function exceedsBulkThreshold(count: number, totalFiles: number) {
  return count >= 20 || (count >= 5 && count * 5 > totalFiles);
}

export async function confirmInboundDeletes(
  engine: SyncEngine,
  paths: string[],
  signal?: AbortSignal
) {
  const unique = [...new Set(paths)];
  if (
    !engine.bulkGuard ||
    !unique.length ||
    !exceedsBulkThreshold(unique.length, engine.state.files.size)
  )
    return;
  checkAbort(signal);
  const decision = await engine.bulkGuard(
    { inbound: true, deleted: unique, modified: [] },
    signal
  );
  checkAbort(signal);
  if (decision !== "continue")
    throw new Error("批量变更已暂停，请点击立即同步重新确认");
}

async function remainingRestore(
  engine: SyncEngine,
  pending: string[],
  affected: Set<string>,
  signal?: AbortSignal
) {
  const { state, disk } = engine;
  const remaining: string[] = [];
  for (const path of pending) {
    checkAbort(signal);
    const base = state.files.get(path);
    if (affected.has(path) || !base) continue;
    if (disk.ignored?.(path)) {
      remaining.push(path);
      continue;
    }
    const size = await disk.size?.(path);
    if (
      (size !== null && size !== undefined && size !== base.blob.plainSize) ||
      (disk.exceedsLimit?.(size ?? base.blob.plainSize, path) ?? false)
    ) {
      remaining.push(path);
      continue;
    }
    const actual = await disk.read?.(path);
    if (!actual || (await sha256(actual.data)) !== base.blob.plainSha256)
      remaining.push(path);
  }
  return remaining;
}

export async function settleBulkRestore(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  const pending = (await engine.state.getBulkRestore()) ?? [];
  if (!pending.length) return;
  const remaining = await remainingRestore(engine, pending, new Set(), signal);
  const next = remaining.length ? remaining : null;
  if (JSON.stringify(next) !== JSON.stringify(pending))
    await engine.state.commit({ bulkRestore: next });
}

// 29 受控迁移恢复专用：只按已持久化基线把原 bulkRestore 路径写回磁盘并核销，绝不调用常规 engine.pull() 拉取新提交。
export async function recoverPendingBulkRestore(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  const pending = (await engine.state.getBulkRestore()) ?? [];
  if (!pending.length) return;
  const { state, disk } = engine;
  const remaining = await remainingRestore(engine, pending, new Set(), signal);
  for (const path of remaining) {
    checkAbort(signal);
    const row = state.files.get(path);
    if (
      !row ||
      disk.ignored?.(path) ||
      disk.exceedsLimit?.(row.blob.plainSize, path)
    )
      continue;
    const actual = await disk.read?.(path);
    const expected = actual ? await sha256(actual.data) : null;
    if (expected === row.blob.plainSha256) continue;
    const bytes = await readVersion(engine, row.blob, signal);
    checkAbort(signal);
    await disk.apply(
      { kind: "put", path, blob: row.blob, mtimeMs: row.mtimeMs },
      bytes,
      expected
    );
  }
  await settleBulkRestore(engine, signal);
}

export async function reviewBatch(
  engine: SyncEngine,
  changes: Change[],
  inbound: boolean,
  signal?: AbortSignal
) {
  const { bulkGuard, state, disk } = engine;
  if (!bulkGuard) return changes;
  const deleted: string[] = [],
    modified: string[] = [];
  for (const change of changes) {
    if ("kind" in change && change.kind === "rename") continue;
    if (!state.files.has(change.path) || disk.ignored?.(change.path)) continue;
    if ("kind" in change) deleted.push(change.path);
    else if (!inbound) modified.push(change.path);
  }
  const count = deleted.length + modified.length;
  const affected = new Set([...deleted, ...modified]);
  const pending = inbound ? [] : ((await state.getBulkRestore()) ?? []);
  const interrupted = pending.some((path) => affected.has(path));
  const remaining = await remainingRestore(engine, pending, affected, signal);
  const nextRestore = remaining.length ? remaining : null;
  const restoreChanged =
    JSON.stringify(nextRestore) !==
    JSON.stringify(pending.length ? pending : null);
  if (
    !count ||
    (!interrupted && !exceedsBulkThreshold(count, state.files.size))
  ) {
    if (restoreChanged) await state.commit({ bulkRestore: nextRestore });
    return changes;
  }
  checkAbort(signal);
  const decision = await bulkGuard({ inbound, deleted, modified }, signal);
  checkAbort(signal);
  if (decision === "continue") {
    if (interrupted || restoreChanged)
      await state.commit({ bulkRestore: nextRestore });
    return changes;
  }
  if (inbound || decision !== "restore")
    throw new Error("批量变更已暂停，请点击立即同步重新确认");
  await state.commit({ bulkRestore: [...remaining, ...affected] });
  const keep: Change[] = [];
  for (const change of changes) {
    if (
      ("kind" in change && change.kind === "rename") ||
      !affected.has(change.path)
    ) {
      keep.push(change);
      continue;
    }
    const path = change.path;
    const row = state.files.get(path);
    const expected = "kind" in change ? null : change.expectedHash;
    if (
      !row ||
      expected === undefined ||
      disk.ignored?.(path) ||
      disk.exceedsLimit?.(row.blob.plainSize, path)
    )
      throw new Error("无法安全恢复，请重新同步");
    checkAbort(signal);
    const bytes = await readVersion(engine, row.blob, signal);
    checkAbort(signal);
    await disk.apply(
      { kind: "put", path, blob: row.blob, mtimeMs: row.mtimeMs },
      bytes,
      expected
    );
  }
  await state.commit({ bulkRestore: remaining.length ? remaining : null });
  return keep;
}
