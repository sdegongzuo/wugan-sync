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
  if (!count) return changes;
  const affected = new Set([...deleted, ...modified]);
  const pending = inbound ? [] : ((await state.getBulkRestore()) ?? []);
  const interrupted = pending.some((path) => affected.has(path));
  if (
    !interrupted &&
    count < 20 &&
    (count < 5 || count * 5 <= state.files.size)
  )
    return changes;
  checkAbort(signal);
  const decision = await bulkGuard({ inbound, deleted, modified }, signal);
  checkAbort(signal);
  const remaining: string[] = [];
  for (const path of pending) {
    checkAbort(signal);
    const base = state.files.get(path);
    if (affected.has(path) || !base) continue;
    const actual = disk.ignored?.(path) ? null : await disk.read?.(path);
    if (!actual || (await sha256(actual.data)) !== base.blob.plainSha256)
      remaining.push(path);
  }
  if (decision === "continue") {
    if (interrupted)
      await state.commit({ bulkRestore: remaining.length ? remaining : null });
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
