import {
  compactActivityChanges,
  type SyncActivityChange,
} from "../core/activity";
import { cloneAttachmentState } from "../core/attachments";
import type { SyncProgress } from "../core/progress";
import type { BlobRef, ConflictEntry } from "../core/schema";
import { type Bytes, sha256 } from "../crypto/bytes";
import {
  type CaseAliases,
  PULL_PLAN,
  type ScopeSkipped,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import { settleBulkRestore } from "./bulk-guard";
import { resumePendingResolution } from "./conflicts";
import { PendingBaseMismatchError, type SyncEngine } from "./engine";
import {
  getRetainedUnrecoveredPaths,
  isDurableHeldConflict,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import type { Change } from "./outbox";
import { blobId } from "./protocol";
import { snapshotIfDue } from "./snapshot-manager";

export interface CycleSummary {
  pushed: number;
  pulled: number;
  changes: SyncActivityChange[];
  merged: string[];
  conflicts: ConflictEntry[];
  durationMs: number;
  sweepRemaining?: number;
}

export type { SyncProgress };

export type CycleDisk = {
  list(): { path: string; size: number; mtimeMs: number }[];
  read(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  ignored?(path: string): boolean;
  exceedsLimit?(size: number, path?: string): boolean;
  size?(path: string): Promise<number | null> | number | null;
  assertOutboundAllowed?(): void;
};
export class Cycle {
  private dirty = new Set<string>();
  private renames = new Map<string, string>();
  private initial = true;
  private carriedMerged = new Set<string>();
  private carriedConflicts = new Map<string, ConflictEntry>();
  private sweepCursor = "";
  private fullContentVerify = false;
  private resetSweep = false;
  get pending() {
    return this.dirty.size;
  }
  get pendingPaths() {
    return [...this.dirty];
  }
  rescan() {
    this.initial = true;
    this.fullContentVerify = true;
    this.resetSweep = true;
  }
  prioritize(path: string) {
    this.dirty = new Set([path, ...this.dirty]);
  }
  clearDirty(path: string) {
    this.dirty.delete(path);
    this.renames.delete(path);
    for (const [from, to] of this.renames)
      if (to === path) this.renames.delete(from);
  }
  constructor(
    private e: SyncEngine,
    private disk: CycleDisk
  ) {}
  private async outOfScope(path: string, knownSize?: number) {
    if (this.disk.ignored?.(path)) return true;
    if (knownSize !== undefined && this.disk.exceedsLimit?.(knownSize, path))
      return true;
    const size = await this.disk.size?.(path);
    return (
      size !== null &&
      size !== undefined &&
      this.disk.exceedsLimit?.(size, path) === true
    );
  }
  notify(path: string, old?: string) {
    this.dirty.add(path);
    if (old) {
      this.dirty.add(old);
      this.renames.set(old, path);
    }
    return this.dirty.size;
  }
  private async flushPending(
    signal: AbortSignal,
    skipped: Set<string>,
    skippedMap: ScopeSkipped,
    caseAliases: CaseAliases,
    held: Set<string>,
    protectedLocal: Set<string>,
    dirty: Set<string>
  ) {
    const { e } = this;
    // 16-5 仅在远端已确认删除/改名（!e.state.files.has(from)）或本机 rename 提交真实成功后才注销大小写别名；
    // 若因范围/目标碰撞/基线失配撤销待办，必须保留别名防止冷启动扫盘误伤胜方。
    const retireCaseAlias = async (from: string, removePendingId: string) => {
      const current = await e.state.getCaseAliases();
      const had = from in current;
      const nextAliases = had ? { ...current } : undefined;
      if (nextAliases) delete nextAliases[from];
      await e.state.commit({
        removePending: [removePendingId],
        ...(nextAliases ? { caseAliases: nextAliases } : {}),
      });
      if (had || from in caseAliases) {
        delete caseAliases[from];
        if (!(from in skippedMap)) skipped.delete(from);
      }
    };
    const matchesExpectedBase = (
      prior: { blob: BlobRef },
      expected?: BlobRef
    ) =>
      !expected ||
      (prior.blob.plainSha256 === expected.plainSha256 &&
        blobId(prior.blob) === blobId(expected));
    const revokeMismatchedPending = async (
      row: Awaited<ReturnType<SyncEngine["state"]["pending"]>>[number],
      sourcePath: string,
      currentRow: { blob: BlobRef }
    ) => {
      const nextRetained: RetainedUnrecoveredRecord[] = [
        ...e.state.getRetainedUnrecovered(),
        {
          path: sourcePath,
          txId: `pending-base-mismatch:${row.opId}`,
          recordedAtMs: Date.now(),
          sourceKind: "stale-pending-base-mismatch",
          rawEntries: [
            JSON.stringify({
              opId: row.opId,
              op: row.op,
              expectedBaseSha: row.op.baseBlob?.plainSha256 ?? null,
              expectedBaseBlobId: blobId(row.op.baseBlob) ?? null,
              currentPlainSha256: currentRow.blob.plainSha256,
              currentBlobId: blobId(currentRow.blob) ?? null,
            }),
          ],
          unrecovered: false,
        },
      ];
      await e.state.commit({
        removePending: [row.opId],
        metaPut: { [RETAINED_UNRECOVERED_META_KEY]: nextRetained },
      });
      held.add(sourcePath);
    };
    for (const row of await e.state.pending()) {
      checkAbort(signal);
      const op = row.op;
      if (op.kind === "rename") {
        const alias = caseAliases[op.from];
        const isCaseAlias = !!alias && alias.localPath === op.to;
        const prior = e.state.files.get(op.from);
        if (!prior) {
          await retireCaseAlias(op.from, row.opId);
          continue;
        }
        if (
          held.has(op.from) ||
          held.has(op.to) ||
          (!isCaseAlias && skipped.has(op.from)) ||
          skipped.has(op.to)
        )
          continue;
        if (!matchesExpectedBase(prior, op.baseBlob)) {
          await revokeMismatchedPending(row, op.from, prior);
          continue;
        }
        if (
          e.state.files.has(op.to) ||
          protectedLocal.has(op.from) ||
          (await this.outOfScope(op.from)) ||
          (await this.outOfScope(op.to, prior.blob.plainSize))
        ) {
          await e.state.commit({ removePending: [row.opId] });
          continue;
        }
        try {
          await e.change(
            { kind: "rename", from: op.from, to: op.to },
            signal,
            op.baseBlob
          );
        } catch (err) {
          if (err instanceof PendingBaseMismatchError) {
            const cur = e.state.files.get(op.from);
            if (cur) await revokeMismatchedPending(row, op.from, cur);
            else await retireCaseAlias(op.from, row.opId);
            continue;
          }
          throw err;
        }
        await retireCaseAlias(op.from, row.opId);
        if (isCaseAlias) dirty.add(op.to);
        continue;
      } else if (op.kind === "delete") {
        if (held.has(op.path) || skipped.has(op.path)) continue;
        const prior = e.state.files.get(op.path);
        if (
          !prior ||
          protectedLocal.has(op.path) ||
          (await this.outOfScope(op.path))
        ) {
          await e.state.commit({ removePending: [row.opId] });
          continue;
        }
        if (!matchesExpectedBase(prior, op.baseBlob)) {
          await revokeMismatchedPending(row, op.path, prior);
          continue;
        }
        try {
          await e.change(
            { kind: "delete", path: op.path },
            signal,
            op.baseBlob
          );
        } catch (err) {
          if (err instanceof PendingBaseMismatchError) {
            const cur = e.state.files.get(op.path);
            if (cur) await revokeMismatchedPending(row, op.path, cur);
            else await e.state.commit({ removePending: [row.opId] });
            continue;
          }
          throw err;
        }
      } else {
        if (held.has(op.path) || skipped.has(op.path)) continue;
        await e.state.commit({ removePending: [row.opId] });
        continue;
      }
      await e.state.commit({ removePending: [row.opId] });
    }
  }
  private async sweepUnchanged(
    signal: AbortSignal,
    dirty: Set<string>,
    force: Set<string>,
    held: Set<string>,
    skipped: Set<string>
  ) {
    const saved = await this.e.state.getMeta<unknown>("sweepCursor");
    const reset = this.resetSweep;
    this.resetSweep = false;
    const cursor = !reset && typeof saved === "string" ? saved : "";
    const candidates = this.disk
      .list()
      .filter((file) => {
        if (
          dirty.has(file.path) ||
          force.has(file.path) ||
          held.has(file.path) ||
          skipped.has(file.path)
        )
          return false;
        if (
          this.disk.ignored?.(file.path) ||
          this.disk.exceedsLimit?.(file.size, file.path)
        )
          return false;
        const base = this.e.state.files.get(file.path);
        return (
          !!base &&
          base.mtimeMs === file.mtimeMs &&
          base.blob.plainSize === file.size
        );
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const pendingCandidates = cursor
      ? candidates.filter((file) => file.path > cursor)
      : candidates;
    if (!pendingCandidates.length) {
      if (saved != null)
        await this.e.state.commit({ metaDelete: ["sweepCursor"] });
      this.sweepCursor = "";
      return 0;
    }
    const maxFiles = 128;
    const maxBytes = 8 * 1024 * 1024;
    let count = 0;
    let bytes = 0;
    let lastCursor = cursor;
    let index = 0;
    for (; index < pendingCandidates.length; index++) {
      const file = pendingCandidates[index];
      if (count && (count >= maxFiles || bytes + file.size > maxBytes)) break;
      checkAbort(signal);
      const actual = await this.disk.read(file.path);
      bytes += actual?.data.length ?? file.size;
      count++;
      lastCursor = file.path;
      if (!actual) {
        dirty.add(file.path);
        continue;
      }
      const digest = await sha256(actual.data);
      const base = this.e.state.files.get(file.path);
      if (!base || base.blob.plainSha256 !== digest) dirty.add(file.path);
    }
    const remaining = pendingCandidates.length - index;
    if (remaining > 0) {
      await this.e.state.commit({ metaPut: { sweepCursor: lastCursor } });
      this.sweepCursor = lastCursor;
    } else {
      if (saved != null)
        await this.e.state.commit({ metaDelete: ["sweepCursor"] });
      this.sweepCursor = "";
    }
    return remaining;
  }
  async run(
    signal: AbortSignal,
    onProgress?: (progress: SyncProgress) => void
  ): Promise<CycleSummary> {
    const startedAt = Date.now();
    const { e, disk } = this;
    disk.assertOutboundAllowed?.();
    onProgress?.({ phase: "probe" });
    if (!e.writeBlockedReason) {
      if (await e.state.getMeta(PULL_PLAN))
        await e.pull(signal, undefined, onProgress);
      if (await e.state.getResolution()) await e.precheckHeadRollbacks(signal);
      await resumePendingResolution(e, signal);
    }
    onProgress?.({ phase: "pull" });
    const report = await e.pull(signal, undefined, onProgress);
    for (const path of report.merged) this.carriedMerged.add(path);
    for (const id of report.resolvedConflicts) this.carriedConflicts.delete(id);
    for (const record of report.conflicts)
      this.carriedConflicts.set(record.id, record);
    if (e.writeBlockedReason) {
      const summary: CycleSummary = {
        pushed: 0,
        pulled: report.changes.length || report.commits,
        changes: report.changes,
        merged: [...this.carriedMerged],
        conflicts: [...this.carriedConflicts.values()],
        durationMs: Date.now() - startedAt,
      };
      this.carriedMerged.clear();
      this.carriedConflicts.clear();
      return summary;
    }
    if (Object.keys(await e.state.getScopeSkipped()).length)
      await e.reconcileScope(signal);
    const skippedMap = { ...(await e.state.getScopeSkipped()) };
    const caseAliases: CaseAliases = { ...(await e.state.getCaseAliases()) };
    const skipped = new Set([
      ...Object.keys(skippedMap),
      ...Object.keys(caseAliases),
    ]);
    const attachmentState = cloneAttachmentState(
      await e.state.getAttachmentState()
    );
    let attachmentDirty = false;
    // 1. Prune stale evicted/cloud-only markers when a file is no longer tracked in the cloud index.
    for (const key of Object.keys(attachmentState.entries)) {
      if (!e.state.files.has(key)) {
        delete attachmentState.entries[key];
        attachmentDirty = true;
      }
    }
    // 2. Evicted and cloud-only attachments must never be treated as intentional cloud deletions.
    const protectedLocal = new Set(Object.keys(attachmentState.entries));
    const held = new Set<string>();
    const autoCleared: string[] = [];
    for (const rp of await getRetainedUnrecoveredPaths(e.state)) held.add(rp);
    for (const entry of e.state.conflicts.values()) {
      if (!isDurableHeldConflict(entry)) continue;
      if (
        (await this.outOfScope(entry.path, entry.other.plainSize)) ||
        disk.exceedsLimit?.(entry.current.plainSize, entry.path)
      ) {
        held.add(entry.path);
        continue;
      }
      const actual = await disk.read(entry.path);
      const currentRow = e.state.files.get(entry.path);
      // 12-2 缺行可能来自已认证删除；仅当逻辑行确实等于 other 且磁盘也等于 other 时才自动清除
      const baselineSafe =
        !!currentRow &&
        !!entry.other.blob &&
        currentRow.blob.plainSha256 === entry.other.plainSha256;
      if (
        baselineSafe &&
        actual &&
        (await sha256(actual.data)) === entry.other.plainSha256
      ) {
        autoCleared.push(entry.id);
        this.carriedConflicts.delete(entry.id);
        continue;
      }
      held.add(entry.path);
    }
    if (autoCleared.length)
      await e.state.commit({ removeConflicts: autoCleared });
    const persistedDirty = await e.state.getDirtyPaths();
    const dirty = this.dirty;
    const renames = this.renames;
    this.dirty = new Set();
    this.renames = new Map();
    for (const p of persistedDirty) dirty.add(p);
    for (const p of report.merged) dirty.add(p);
    let sweepRemaining = 0;
    try {
      await this.flushPending(
        signal,
        skipped,
        skippedMap,
        caseAliases,
        held,
        protectedLocal,
        dirty
      );
      for (const [logicalPath, entry] of Object.entries(caseAliases)) {
        skipped.add(logicalPath);
        held.add(entry.localPath);
      }
      const force = new Set(dirty);
      if (this.initial) {
        const listed = new Map(
          disk
            .list()
            .filter(
              (file) =>
                !disk.ignored?.(file.path) &&
                !disk.exceedsLimit?.(file.size, file.path)
            )
            .map((file) => [file.path, file])
        );
        for (const [path, file] of listed) {
          const base = e.state.files.get(path);
          if (
            !force.has(path) &&
            base &&
            base.mtimeMs === file.mtimeMs &&
            base.blob.plainSize === file.size
          )
            continue;
          dirty.add(path);
        }
        for (const [path, base] of e.state.files) {
          if (
            listed.has(path) ||
            disk.ignored?.(path) ||
            protectedLocal.has(path)
          )
            continue;
          if (disk.exceedsLimit?.(base.blob.plainSize, path)) continue;
          dirty.add(path);
        }
        this.initial = false;
      }
      if (report.commits > 0) {
        for (const file of disk.list()) {
          if (
            disk.ignored?.(file.path) ||
            disk.exceedsLimit?.(file.size, file.path)
          )
            continue;
          const base = e.state.files.get(file.path);
          if (
            !base ||
            base.mtimeMs !== file.mtimeMs ||
            base.blob.plainSize !== file.size
          )
            dirty.add(file.path);
        }
      }
      const verifyAll = this.fullContentVerify;
      this.fullContentVerify = false;
      for (;;) {
        sweepRemaining = await this.sweepUnchanged(
          signal,
          dirty,
          force,
          held,
          skipped
        );
        if (!verifyAll || sweepRemaining === 0) break;
      }
      const changes: Change[] = [];
      const createdPaths = new Set<string>();
      const overlay = new Map<
        string,
        { plainSha256: string; mtimeMs: number } | null
      >();
      const exists = (path: string) =>
        overlay.has(path)
          ? overlay.get(path) !== null
          : e.state.files.has(path);
      const priorHash = (path: string) =>
        overlay.has(path)
          ? overlay.get(path)?.plainSha256
          : e.state.files.get(path)?.blob.plainSha256;
      for (const [from, to] of renames) {
        checkAbort(signal);
        if (
          held.has(from) ||
          held.has(to) ||
          skipped.has(from) ||
          skipped.has(to) ||
          disk.ignored?.(from) ||
          disk.ignored?.(to)
        )
          continue;
        const hash = priorHash(from);
        if (hash === undefined || exists(to)) continue;
        const fromRow = e.state.files.get(from);
        if (
          (fromRow && disk.exceedsLimit?.(fromRow.blob.plainSize, to)) ||
          (await this.outOfScope(to))
        )
          continue;
        const current = await disk.read(to);
        if (current && (await sha256(current.data)) === hash) {
          changes.push({ kind: "rename", from, to });
          overlay.set(from, null);
          overlay.set(to, { plainSha256: hash, mtimeMs: current.mtimeMs });
        }
      }
      const maxBufferedBytes = 16 * 1024 * 1024;
      let bufferedBytes = 0;
      for (const path of dirty) {
        checkAbort(signal);
        if (held.has(path) || skipped.has(path) || disk.ignored?.(path))
          continue;
        const known = await disk.size?.(path);
        if (
          known !== null &&
          known !== undefined &&
          disk.exceedsLimit?.(known, path) === true
        )
          continue;
        const hash = priorHash(path);
        const has = exists(path);
        const actual = await disk.read(path);
        if (!actual) {
          const base = e.state.files.get(path);
          if (protectedLocal.has(path)) continue;
          if (base && disk.exceedsLimit?.(base.blob.plainSize, path)) continue;
          if (has) {
            changes.push({ kind: "delete", path });
            overlay.set(path, null);
          }
        } else if (disk.exceedsLimit?.(actual.data.length, path)) {
          const base = e.state.files.get(path);
          if (
            base &&
            protectedLocal.has(path) &&
            (await sha256(actual.data)) === base.blob.plainSha256
          ) {
            delete attachmentState.entries[path];
            protectedLocal.delete(path);
            attachmentDirty = true;
          }
        } else {
          const next = await sha256(actual.data);
          if (protectedLocal.has(path)) {
            delete attachmentState.entries[path];
            protectedLocal.delete(path);
            attachmentDirty = true;
          }
          if (!has || next !== hash) {
            if (!has) createdPaths.add(path);
            const bufferData =
              bufferedBytes + actual.data.length <= maxBufferedBytes;
            if (bufferData) bufferedBytes += actual.data.length;
            changes.push({
              path,
              ...(bufferData ? { data: actual.data } : {}),
              expectedHash: next,
              size: actual.data.length,
              mtimeMs: actual.mtimeMs,
            });
            overlay.set(path, { plainSha256: next, mtimeMs: actual.mtimeMs });
          }
        }
      }
      if (attachmentDirty) await e.state.commit({ attachmentState });
      let uploaded = 0;
      onProgress?.({ phase: "push", done: 0, total: changes.length });
      if (!changes.length) await settleBulkRestore(e, signal);
      const published = changes.length
        ? await e.applyBatch(
            changes,
            signal,
            () => {
              uploaded = Math.min(changes.length, uploaded + 1);
            },
            onProgress
          )
        : [];
      if (uploaded < changes.length || !changes.length)
        onProgress?.({
          phase: "push",
          done: changes.length,
          total: changes.length,
        });
      const clearDirty = [
        ...new Set([...persistedDirty, ...report.merged]),
      ].filter((p) => !held.has(p) && !skipped.has(p));
      if (clearDirty.length)
        await e.state.commit({ removeDirtyPaths: clearDirty });
      onProgress?.({ phase: "snapshot" });
      await snapshotIfDue(e, signal, this.pending);
      const pushedChanges: SyncActivityChange[] = [];
      for (const commit of published) {
        for (const op of commit.ops) {
          if (op.kind === "put") {
            const action = createdPaths.delete(op.path) ? "create" : "update";
            pushedChanges.push({ direction: "push", action, path: op.path });
          } else if (op.kind === "delete") {
            pushedChanges.push({
              direction: "push",
              action: "delete",
              path: op.path,
            });
          } else {
            pushedChanges.push({
              direction: "push",
              action: "rename",
              from: op.from,
              path: op.to,
            });
          }
        }
      }
      const summary: CycleSummary = {
        pushed: published.reduce((sum, c) => sum + c.ops.length, 0),
        pulled: report.changes.length || report.commits,
        changes: [...report.changes, ...compactActivityChanges(pushedChanges)],
        merged: [...this.carriedMerged],
        conflicts: [...this.carriedConflicts.values()],
        durationMs: Date.now() - startedAt,
        ...(sweepRemaining > 0 ? { sweepRemaining } : {}),
      };
      this.carriedMerged.clear();
      this.carriedConflicts.clear();
      return summary;
    } catch (err) {
      for (const p of dirty) this.dirty.add(p);
      for (const [p, to] of renames)
        if (!this.renames.has(p)) this.renames.set(p, to);
      throw err;
    }
  }
}
