import { randomUUID, sha256 } from "../crypto/bytes";
import {
  type BulkRestorePlan,
  type BulkRestorePlanEntry,
  type BulkRestoreState,
  bulkRestorePaths,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { SyncEngine } from "./engine";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import { materializationOrigin } from "./epoch-materialization";
import { readVersion } from "./history";
import type { Change } from "./outbox";
import { blobId } from "./protocol";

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

async function remainingRestoreLegacy(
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

async function remainingRestorePlan(
  engine: SyncEngine,
  plan: BulkRestorePlan,
  affected: Set<string>,
  signal?: AbortSignal
): Promise<BulkRestorePlanEntry[]> {
  const { state, disk } = engine;
  const remaining: BulkRestorePlanEntry[] = [];
  for (const entry of plan.entries) {
    checkAbort(signal);
    if (affected.has(entry.path)) continue;
    const base = state.files.get(entry.path);
    if (!base) continue;
    if (disk.ignored?.(entry.path)) {
      remaining.push(entry);
      continue;
    }
    const size = await disk.size?.(entry.path);
    if (
      (size !== null &&
        size !== undefined &&
        size !== entry.targetBlob.plainSize) ||
      (disk.exceedsLimit?.(size ?? entry.targetBlob.plainSize, entry.path) ??
        false)
    ) {
      remaining.push(entry);
      continue;
    }
    const actual = await disk.read?.(entry.path);
    const actualSha = actual ? await sha256(actual.data) : null;
    if (actualSha !== entry.targetBlob.plainSha256) remaining.push(entry);
  }
  return remaining;
}

async function remainingRestoreState(
  engine: SyncEngine,
  pending: BulkRestoreState | undefined,
  affected: Set<string>,
  signal?: AbortSignal
): Promise<BulkRestoreState | null> {
  if (!pending) return null;
  if (Array.isArray(pending)) {
    const rest = await remainingRestoreLegacy(
      engine,
      pending,
      affected,
      signal
    );
    return rest.length ? rest : null;
  }
  if (pending.version === 2 && Array.isArray(pending.entries)) {
    const rest = await remainingRestorePlan(engine, pending, affected, signal);
    return rest.length ? { ...pending, entries: rest } : null;
  }
  return null;
}

export async function settleBulkRestore(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  const pending = await engine.state.getBulkRestore();
  if (!pending || !bulkRestorePaths(pending).length) return;
  const next = await remainingRestoreState(engine, pending, new Set(), signal);
  if (JSON.stringify(next) !== JSON.stringify(pending))
    await engine.state.commit({ bulkRestore: next });
}

// 29 受控迁移恢复专用：共用 materializationOrigin 逐路径核验原授权前像与目标身份；
// 仅在磁盘仍严格等于原授权前像时才执行恢复写入，目标已存在则确认完成，
// 第三内容或无法证明前像的旧格式路径一律转入 held 保全，绝不拿当前磁盘摘要重新授权。
export async function recoverPendingBulkRestore(
  engine: SyncEngine,
  signal?: AbortSignal
) {
  const pending = await engine.state.getBulkRestore();
  if (!pending || !bulkRestorePaths(pending).length) return;
  const { state, disk } = engine;
  const newRetained: RetainedUnrecoveredRecord[] = [];
  const holdEntry = (
    path: string,
    txId: string,
    sourceKind: "bulk-restore-diverged" | "legacy-bulk-restore-unproven",
    meta: Record<string, unknown>,
    actual: { data: Uint8Array<ArrayBuffer> } | null
  ) => {
    newRetained.push({
      path,
      txId,
      recordedAtMs: Date.now(),
      sourceKind,
      rawEntries: [JSON.stringify(meta)],
      ...(actual ? { inlineBytes: actual.data } : { deleted: true }),
      unrecovered: false,
    });
  };
  if (Array.isArray(pending)) {
    const txId = `legacy-bulk-restore:${randomUUID()}`;
    for (const path of pending) {
      checkAbort(signal);
      const row = state.files.get(path);
      if (!row) continue;
      const ignored = disk.ignored?.(path) === true;
      const size = ignored ? null : await disk.size?.(path);
      const oversized =
        size !== null &&
        size !== undefined &&
        disk.exceedsLimit?.(size, path) === true;
      const actual =
        ignored || oversized ? null : ((await disk.read?.(path)) ?? null);
      const actualSha = actual ? await sha256(actual.data) : null;
      if (actualSha === row.blob.plainSha256) continue;
      holdEntry(
        path,
        txId,
        "legacy-bulk-restore-unproven",
        {
          path,
          targetSha256: row.blob.plainSha256,
          actualSha256: actualSha,
          ignored,
          oversized,
        },
        actual
      );
    }
    const existingRetained = state.getRetainedUnrecovered();
    await state.commit({
      bulkRestore: null,
      ...(newRetained.length
        ? {
            metaPut: {
              [RETAINED_UNRECOVERED_META_KEY]: [
                ...existingRetained,
                ...newRetained,
              ],
            },
          }
        : {}),
    });
    return;
  }

  const plan: BulkRestorePlan = {
    version: 2,
    txId: pending.txId,
    entries: pending.entries.map((entry) => ({ ...entry })),
  };
  for (let i = 0; i < plan.entries.length; i++) {
    const entry = plan.entries[i];
    checkAbort(signal);
    const row = state.files.get(entry.path);
    const ignored = disk.ignored?.(entry.path) === true;
    const size = ignored ? null : await disk.size?.(entry.path);
    const oversized =
      size !== null &&
      size !== undefined &&
      disk.exceedsLimit?.(size, entry.path) === true;
    const actual =
      ignored || oversized ? null : ((await disk.read?.(entry.path)) ?? null);
    const actualSha = actual ? await sha256(actual.data) : null;
    const targetSha = entry.targetBlob.plainSha256;
    const baselineMismatch =
      !row ||
      row.blob.plainSha256 !== targetSha ||
      blobId(row.blob) !== blobId(entry.targetBlob);
    const origin = materializationOrigin(
      entry.beforeSha256,
      targetSha,
      actualSha,
      entry.done
    );
    if (origin === "target") {
      if (!entry.done) {
        entry.done = true;
        await state.commit({ bulkRestore: plan });
      }
      continue;
    }
    if (
      origin !== "before" ||
      baselineMismatch ||
      ignored ||
      oversized ||
      disk.exceedsLimit?.(entry.targetBlob.plainSize, entry.path) === true
    ) {
      holdEntry(
        entry.path,
        `bulk-restore:${plan.txId}`,
        "bulk-restore-diverged",
        {
          path: entry.path,
          origin,
          done: entry.done,
          beforeSha256: entry.beforeSha256,
          targetSha256: targetSha,
          actualSha256: actualSha,
          baselineMismatch,
          ignored,
          oversized,
        },
        actual
      );
      continue;
    }
    const bytes = await readVersion(engine, entry.targetBlob, signal);
    checkAbort(signal);
    if ((await sha256(bytes)) !== targetSha) {
      holdEntry(
        entry.path,
        `bulk-restore:${plan.txId}`,
        "bulk-restore-diverged",
        {
          path: entry.path,
          origin: "unknown",
          reason: "remote-blob-hash-mismatch",
          beforeSha256: entry.beforeSha256,
          targetSha256: targetSha,
          actualSha256: actualSha,
        },
        actual
      );
      continue;
    }
    try {
      await disk.apply(
        {
          kind: "put",
          path: entry.path,
          blob: entry.targetBlob,
          mtimeMs: entry.targetMtimeMs,
        },
        bytes,
        entry.beforeSha256
      );
      const after = (await disk.read?.(entry.path)) ?? null;
      const afterSha = after ? await sha256(after.data) : null;
      if (afterSha !== targetSha) {
        holdEntry(
          entry.path,
          `bulk-restore:${plan.txId}`,
          "bulk-restore-diverged",
          {
            path: entry.path,
            origin: "unknown",
            reason: "post-write-verify-mismatch",
            beforeSha256: entry.beforeSha256,
            targetSha256: targetSha,
            actualSha256: afterSha,
          },
          after
        );
        continue;
      }
      entry.done = true;
      await state.commit({ bulkRestore: plan });
    } catch (err) {
      checkAbort(signal);
      const after = (await disk.read?.(entry.path)) ?? null;
      const afterSha = after ? await sha256(after.data) : null;
      const afterOrigin = materializationOrigin(
        entry.beforeSha256,
        targetSha,
        afterSha,
        false
      );
      if (afterOrigin === "target") {
        entry.done = true;
        await state.commit({ bulkRestore: plan });
        continue;
      }
      if (afterOrigin === "edited" || afterOrigin === "unknown") {
        holdEntry(
          entry.path,
          `bulk-restore:${plan.txId}`,
          "bulk-restore-diverged",
          {
            path: entry.path,
            origin: afterOrigin,
            beforeSha256: entry.beforeSha256,
            targetSha256: targetSha,
            actualSha256: afterSha,
          },
          after
        );
        continue;
      }
      throw err;
    }
  }
  const existingRetained = state.getRetainedUnrecovered();
  await state.commit({
    bulkRestore: null,
    ...(newRetained.length
      ? {
          metaPut: {
            [RETAINED_UNRECOVERED_META_KEY]: [
              ...existingRetained,
              ...newRetained,
            ],
          },
        }
      : {}),
  });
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
  const pending = inbound ? undefined : await state.getBulkRestore();
  const pendingList = bulkRestorePaths(pending);
  const interrupted = pendingList.some((path) => affected.has(path));
  const nextRestore = await remainingRestoreState(
    engine,
    pending,
    affected,
    signal
  );
  const restoreChanged =
    JSON.stringify(nextRestore) !==
    JSON.stringify(pendingList.length ? pending : null);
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
  const keep: Change[] = [];
  const plannedEntries: BulkRestorePlanEntry[] = [];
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
    plannedEntries.push({
      path,
      beforeSha256: expected,
      targetBlob: row.blob,
      targetMtimeMs: row.mtimeMs,
      done: false,
    });
  }
  const carriedEntries: BulkRestorePlanEntry[] =
    nextRestore && !Array.isArray(nextRestore) ? nextRestore.entries : [];
  const plan: BulkRestorePlan = {
    version: 2,
    txId: randomUUID(),
    entries: [...carriedEntries, ...plannedEntries],
  };
  await state.commit({ bulkRestore: plan });
  for (const entry of plannedEntries) {
    checkAbort(signal);
    const bytes = await readVersion(engine, entry.targetBlob, signal);
    checkAbort(signal);
    await disk.apply(
      {
        kind: "put",
        path: entry.path,
        blob: entry.targetBlob,
        mtimeMs: entry.targetMtimeMs,
      },
      bytes,
      entry.beforeSha256
    );
    entry.done = true;
    await state.commit({ bulkRestore: plan });
  }
  await state.commit({ bulkRestore: nextRestore });
  return keep;
}
