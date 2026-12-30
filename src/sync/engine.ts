import {
  compactActivityChanges,
  type SyncActivityChange,
} from "../core/activity";
import { runBatch } from "../core/concurrency";
import { normalizeSyncPath } from "../core/path";
import type {
  BlobRef,
  Commit,
  ConflictEntry,
  Op,
  OutboxEntry,
} from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, sha256 } from "../crypto/bytes";
import type { ScopeSkipped, StateStore } from "../local/state-store";
import { checkAbort, type RemoteStore } from "../remote/store";
import { applyCommit, type PullReport } from "./apply";
import {
  type BulkGuard,
  confirmInboundDeletes,
  reviewBatch,
} from "./bulk-guard";
import { conflictId, encodeBytesBase64 } from "./conflicts";
import {
  readDeviceProfile,
  readDeviceRetirement,
  writeOwnProfile,
} from "./devices";
import { foldCommits, orderCommits } from "./fold";
import { archiveFloor, coversArchive } from "./gc-archive";
import { type Change, publish, publishMany, resume } from "./outbox";
import {
  blobKey,
  commitKey,
  commits,
  headKey,
  heads,
  readCommit,
  required,
} from "./protocol";
import { catchup, createSnapshot, readHeads } from "./snapshot-manager";
import type { VaultSession } from "./vault";
export interface Disk {
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  apply(op: Op, content?: Bytes, expected?: string | null): Promise<void>;
  ignored?(path: string): boolean;
  exceedsLimit?(size: number, path?: string): boolean;
  size?(path: string): Promise<number | null> | number | null;
}
export class SyncEngine {
  bulkGuard?: BulkGuard;
  private busy = false;
  private checkedEmptyHeads = false;
  private lastHeadKeys?: Set<string>;
  private archiveCheckedAt = 0;
  private constructor(
    readonly remote: RemoteStore,
    readonly state: StateStore,
    readonly session: VaultSession,
    public deviceId: string,
    readonly disk: Disk,
    readonly mobile: boolean
  ) {}
  get chunkWidth(): 2 | 4 {
    return this.mobile ? 2 : 4;
  }
  static async open(
    remote: RemoteStore,
    state: StateStore,
    session: VaultSession,
    disk: Disk,
    mobile = false
  ) {
    const id = await state.getVaultId();
    if (id && id !== session.vaultId) throw new Error("Vault mismatch");
    if (!id) await state.commit({ vaultId: session.vaultId });
    return new SyncEngine(
      remote,
      state,
      session,
      await state.deviceId(),
      disk,
      mobile
    );
  }
  private async exclusive<T>(run: () => Promise<T>) {
    if (this.busy) throw new Error("Sync already running");
    this.busy = true;
    try {
      return await run();
    } finally {
      this.busy = false;
    }
  }
  private async requireNoResolution() {
    if (await this.state.getResolution())
      throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  }
  push(path: string, data: Bytes, mtimeMs: number, signal?: AbortSignal) {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      return publish(
        this,
        { path: normalizeSyncPath(path).path, data, mtimeMs },
        signal
      );
    });
  }
  pushResolution(
    path: string,
    data: Bytes,
    mtimeMs: number,
    signal?: AbortSignal
  ) {
    return this.exclusive(() =>
      publish(
        this,
        { path: normalizeSyncPath(path).path, data, mtimeMs },
        signal,
        true
      )
    );
  }
  change(op: Exclude<Op, { kind: "put" }>, signal?: AbortSignal) {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      return publish(this, op, signal);
    });
  }
  applyBatch(changes: Change[], signal?: AbortSignal, onFileDone?: () => void) {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      const approved = await reviewBatch(this, changes, false, signal);
      return publishMany(this, approved, signal, false, onFileDone);
    });
  }
  recover(signal?: AbortSignal, resolutionRecovery = false) {
    return this.exclusive(async () => {
      if (!resolutionRecovery) await this.requireNoResolution();
      await this.rotateIfRetired(signal);
      if (await this.state.getSalvage()) {
        await this.completeSalvage(signal, resolutionRecovery);
        return;
      }
      const seen = (await this.state.getSeen()) ?? {};
      if (seen[this.deviceId]) {
        const list = await this.remote.list(heads, { signal });
        if (!list.some((o) => o.key === headKey(this.deviceId))) return;
      }
      await resume(this, signal, resolutionRecovery);
    });
  }
  private affectedPaths(old: OutboxEntry[]) {
    const affected = new Set<string>();
    for (const row of old) {
      for (const draft of row.blobs) affected.add(draft.path);
      for (const op of row.ops ?? [])
        if (op.kind === "rename") {
          affected.add(op.from);
          affected.add(op.to);
        } else affected.add(op.path);
    }
    return [...affected];
  }
  private async completeSalvage(
    signal?: AbortSignal,
    resolutionRecovery = false
  ) {
    const { state, disk } = this;
    const salvage = await state.getSalvage();
    if (!salvage) return;
    if (salvage.oldSeqs.length) {
      checkAbort(signal);
      await state.commit({
        removeOutbox: salvage.oldSeqs,
        salvage: { affected: salvage.affected, oldSeqs: [] },
      });
    }
    if ((await state.outbox()).length)
      await resume(this, signal, resolutionRecovery);
    const held = new Set(
      [...state.conflicts.values()]
        .filter((entry) => entry.mode === "local-held")
        .map((entry) => entry.path)
    );
    const changes: Change[] = [];
    if (disk.read) {
      for (const path of salvage.affected) {
        checkAbort(signal);
        if (held.has(path) || disk.ignored?.(path)) continue;
        const row = state.files.get(path);
        if (row && disk.exceedsLimit?.(row.blob.plainSize, path)) continue;
        const size = await disk.size?.(path);
        if (
          size !== null &&
          size !== undefined &&
          disk.exceedsLimit?.(size, path)
        )
          continue;
        const actual = await disk.read(path);
        if (actual) {
          if (disk.exceedsLimit?.(actual.data.length, path)) continue;
          const digest = await sha256(actual.data);
          if (!row || row.blob.plainSha256 !== digest)
            changes.push({
              path,
              size: actual.data.length,
              mtimeMs: actual.mtimeMs,
            });
        } else if (row) changes.push({ kind: "delete", path });
      }
    }
    checkAbort(signal);
    if (changes.length)
      await publishMany(this, changes, signal, resolutionRecovery);
    await state.commit({ salvage: null });
  }
  async rotateIfRetired(signal?: AbortSignal) {
    const retirement = await readDeviceRetirement(this, this.deviceId, signal);
    if (!retirement) return false;
    const oldId = this.deviceId;
    let profile: Awaited<ReturnType<typeof readDeviceProfile>> = null;
    try {
      profile = await readDeviceProfile(this, oldId, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    const listHeads = await this.remote.list(heads, { signal });
    const oldOutbox = await this.state.outbox();
    const seen = (await this.state.getSeen()) ?? {};
    const affected = this.affectedPaths(oldOutbox);
    try {
      await createSnapshot(this, signal, 0);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    await catchup(
      this,
      listHeads,
      seen,
      true,
      true,
      signal,
      oldOutbox.length
        ? { affected, oldSeqs: oldOutbox.map((row) => row.seq) }
        : undefined
    );
    if (await this.state.getSalvage()) await this.completeSalvage(signal);
    if (this.deviceId !== oldId)
      await writeOwnProfile(
        this,
        {
          ...(profile?.name ? { name: profile.name } : {}),
          ...(profile?.platform ? { platform: profile.platform } : {}),
        },
        signal
      );
    return true;
  }
  reconcileScope(signal?: AbortSignal) {
    return this.exclusive(async () => {
      const { disk, state, remote, session } = this;
      if (!disk.read || !disk.ignored || !disk.exceedsLimit) return 0;
      const skipped: ScopeSkipped = {
        ...(await state.getScopeSkipped()),
      };
      const held = new Set(
        [...state.conflicts.values()]
          .filter((entry) => entry.mode === "local-held")
          .map((entry) => entry.path)
      );
      const conflicts: ConflictEntry[] = [];
      const local: { path: string; mtimeMs: number; size: number }[] = [];
      const toDelete: { path: string; expected: string | null }[] = [];
      let skippedDirty = false;
      let restored = 0;
      const clearSkip = (path: string) => {
        if (path in skipped) {
          delete skipped[path];
          skippedDirty = true;
        }
      };
      const queueLocal = (path: string, data: Bytes, mtimeMs: number) => {
        if (!local.some((item) => item.path === path))
          local.push({ path, mtimeMs, size: data.length });
      };
      const readSafe = async (path: string, remoteSize?: number) => {
        if (held.has(path) || disk.ignored?.(path)) return { skip: true };
        if (remoteSize !== undefined && disk.exceedsLimit?.(remoteSize, path))
          return { skip: true };
        const size = await disk.size?.(path);
        if (
          size !== null &&
          size !== undefined &&
          disk.exceedsLimit?.(size, path)
        )
          return { skip: true };
        const actual = await disk.read?.(path);
        if (actual && disk.exceedsLimit?.(actual.data.length, path))
          return { skip: true };
        return { skip: false, actual };
      };
      const materialize = async (
        row: { path: string; mtimeMs: number; blob: BlobRef },
        expected: string | null
      ) => {
        const bytes = await unpackFile(
          session.keys,
          session.vaultId,
          row.blob,
          (hash) => required(remote, blobKey(hash), signal),
          this.chunkWidth
        );
        checkAbort(signal);
        const checked = await readSafe(row.path, row.blob.plainSize);
        if (checked.skip) return false;
        const digest = checked.actual
          ? await sha256(checked.actual.data)
          : null;
        if (digest !== expected) return false;
        await disk.apply?.(
          {
            kind: "put",
            path: row.path,
            blob: row.blob,
            mtimeMs: row.mtimeMs,
          },
          bytes,
          expected
        );
        restored++;
        return true;
      };
      for (const [path, entry] of Object.entries(skipped)) {
        checkAbort(signal);
        if (entry.kind === "rename-source") {
          const target = entry.target;
          if (!target || held.has(target) || disk.ignored?.(target)) continue;
          const targetRow = state.files.get(target);
          if (
            targetRow &&
            disk.exceedsLimit?.(targetRow.blob.plainSize, target)
          )
            continue;
          const checked = await readSafe(path);
          if (checked.skip) continue;
          const actual = checked.actual;
          const digest = actual ? await sha256(actual.data) : null;
          if (
            actual &&
            (entry.materializedSha256 === null ||
              digest !== entry.materializedSha256)
          ) {
            clearSkip(path);
            queueLocal(path, actual.data, actual.mtimeMs);
          } else {
            if (actual) toDelete.push({ path, expected: digest });
            else clearSkip(path);
          }
          continue;
        }
        const row = state.files.get(path);
        const checked = await readSafe(path, row?.blob.plainSize);
        if (checked.skip) continue;
        const actual = checked.actual;
        const digest = actual ? await sha256(actual.data) : null;
        if (row) {
          if (!actual) {
            if (await materialize(row, null)) clearSkip(path);
            continue;
          }
          if (digest === row.blob.plainSha256) {
            clearSkip(path);
            continue;
          }
          if (
            entry.materializedSha256 !== null &&
            digest === entry.materializedSha256
          ) {
            if (await materialize(row, digest)) clearSkip(path);
            continue;
          }
          const id = conflictId(path, row.lastCommit.deviceId, "edit");
          conflicts.push({
            id,
            path,
            kind: "edit",
            mode: "local-held",
            current: {
              inlineBase64: encodeBytesBase64(actual.data),
              deviceId: this.deviceId,
              createdAtMs: actual.mtimeMs,
              plainSha256: digest ?? (await sha256(actual.data)),
              plainSize: actual.data.length,
            },
            other: {
              blob: row.blob,
              deviceId: row.lastCommit.deviceId,
              ...(row.lastCommit.seq > 0 ? { seq: row.lastCommit.seq } : {}),
              createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
              plainSha256: row.blob.plainSha256,
              plainSize: row.blob.plainSize,
            },
            detectedAtMs: Date.now(),
          });
          held.add(path);
          clearSkip(path);
          continue;
        }
        if (!actual) {
          clearSkip(path);
          continue;
        }
        if (
          entry.materializedSha256 !== null &&
          digest === entry.materializedSha256
        ) {
          toDelete.push({ path, expected: digest });
          continue;
        }
        clearSkip(path);
        queueLocal(path, actual.data, actual.mtimeMs);
      }
      if (toDelete.length) {
        await confirmInboundDeletes(
          this,
          toDelete.map((item) => item.path),
          signal
        );
        try {
          for (const item of toDelete) {
            checkAbort(signal);
            if (disk.ignored?.(item.path)) continue;
            const current = await disk.read?.(item.path);
            const currentHash = current ? await sha256(current.data) : null;
            if (currentHash !== item.expected) continue;
            await disk.apply?.(
              { kind: "delete", path: item.path },
              undefined,
              item.expected
            );
            clearSkip(item.path);
          }
        } finally {
          if (skippedDirty || conflicts.length)
            await state.commit({
              ...(skippedDirty ? { scopeSkipped: skipped } : {}),
              ...(conflicts.length ? { conflicts } : {}),
            });
        }
      } else if (skippedDirty || conflicts.length)
        await state.commit({
          ...(skippedDirty ? { scopeSkipped: skipped } : {}),
          ...(conflicts.length ? { conflicts } : {}),
        });
      checkAbort(signal);
      if (local.length)
        await publishMany(
          this,
          local.map((item) => ({
            path: item.path,
            size: item.size,
            mtimeMs: item.mtimeMs,
          })),
          signal
        );
      return restored;
    });
  }
  pull(signal?: AbortSignal): Promise<PullReport> {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      await this.rotateIfRetired(signal);
      const { remote, state, session } = this;
      let seen = (await state.getSeen()) ?? {};
      let etags = (await state.getHeadEtags()) ?? {};
      let retriedCatchup = false;
      const catchupChanges: SyncActivityChange[] = [];
      for (;;) {
        if (await state.getSalvage()) {
          await this.completeSalvage(signal);
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
        }
        const listHeads = await remote.list(heads, { signal });
        const retired =
          !!seen[this.deviceId] &&
          !listHeads.some((o) => o.key === headKey(this.deviceId));
        const oldOutbox = retired ? await state.outbox() : [];
        const fresh =
          !Object.keys(seen).length &&
          (listHeads.length > 0 || !this.checkedEmptyHeads);
        const changedHeads = listHeads.filter(
          (o) => etags[o.key.slice(heads.length, -5)] !== o.etag
        );
        const fetched = await readHeads(this, changedHeads, signal);
        const headKeys = new Set(listHeads.map((o) => o.key));
        const checkArchives =
          !this.lastHeadKeys ||
          Math.abs(Date.now() - this.archiveCheckedAt) >= 86400000 ||
          [...this.lastHeadKeys].some((key) => !headKeys.has(key));
        const archivedGap =
          checkArchives &&
          !fresh &&
          !retired &&
          !coversArchive(seen, await archiveFloor(this, signal));
        const gap =
          archivedGap ||
          fetched.some((h) => (seen[h.deviceId] ?? 0) < h.minRetainedSeq - 1);
        if (retired) {
          const affected = this.affectedPaths(oldOutbox);
          catchupChanges.push(
            ...(await catchup(
              this,
              listHeads,
              seen,
              true,
              true,
              signal,
              oldOutbox.length
                ? { affected, oldSeqs: oldOutbox.map((row) => row.seq) }
                : undefined
            ))
          );
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (await state.getSalvage()) {
            await this.completeSalvage(signal);
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        } else {
          const beforeResume = seen[this.deviceId];
          await resume(this, signal);
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (seen[this.deviceId] !== beforeResume) continue;
          if (gap || fresh) {
            catchupChanges.push(
              ...(await catchup(this, listHeads, seen, false, gap, signal))
            );
            this.checkedEmptyHeads = listHeads.length === 0;
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        }
        if (checkArchives) this.archiveCheckedAt = Date.now();
        this.lastHeadKeys = headKeys;
        const queue: Commit[] = [];
        let changed = false;
        for (const obj of listHeads) {
          const id = obj.key.slice(heads.length, -5);
          if (etags[id] === obj.etag) continue;
          const h =
            fetched.find((x) => x.deviceId === id) ??
            (await readHeads(this, [obj], signal))[0];
          if (obj.key !== headKey(h.deviceId))
            throw new Error("Invalid head identity");
          const current = seen[id] ?? 0;
          if (current < h.minRetainedSeq - 1 || current > h.latestSeq)
            throw new Error("SNAPSHOT_CATCHUP");
          if (current < h.latestSeq) {
            const list = await remote.list(commits(id), {
              signal,
              startAfter: commitKey(id, current),
            });
            for (
              let start = current + 1;
              start <= h.latestSeq;
              start += this.chunkWidth
            ) {
              checkAbort(signal);
              const batch = [];
              for (
                let i = start;
                i <= h.latestSeq && i < start + this.chunkWidth;
                i++
              ) {
                const entry = list[i - current - 1];
                if (entry?.key !== commitKey(id, i))
                  throw new Error("Missing commit in sequence");
                batch.push({ entry, seq: i });
              }
              queue.push(
                ...(await runBatch(
                  batch.map(async ({ entry, seq }) =>
                    readCommit(
                      session,
                      await required(remote, entry.key, signal, entry.etag),
                      id,
                      seq
                    )
                  )
                ))
              );
              checkAbort(signal);
            }
          }
          etags[id] = obj.etag;
          changed = true;
        }
        if (!retriedCatchup && this.missingDependency(queue, seen)) {
          retriedCatchup = true;
          catchupChanges.push(
            ...(await catchup(this, listHeads, seen, false, true, signal))
          );
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          continue;
        }
        const count = queue.length;
        const ordered = orderCommits(queue, seen);
        const folded = foldCommits(ordered, state.files);
        if (this.bulkGuard)
          await reviewBatch(
            this,
            ordered.flatMap((c) =>
              (folded.get(c) ?? []).filter((op) => op.kind === "delete")
            ),
            true,
            signal
          );
        const merged = new Set<string>();
        const pulledChanges: SyncActivityChange[] = [];
        const conflicts = new Map<string, ConflictEntry>();
        const resolvedConflicts = new Set<string>();
        let seenDirty = false;
        for (const c of ordered) {
          const ops = folded.get(c) ?? [];
          if (!ops.length) {
            seen[c.deviceId] = c.seq;
            seenDirty = true;
            continue;
          }
          const applied = await applyCommit(this, { ...c, ops }, signal);
          pulledChanges.push(...applied.changes);
          for (const p of applied.merged) merged.add(p);
          for (const id of applied.removeConflicts) {
            conflicts.delete(id);
            resolvedConflicts.add(id);
          }
          for (const record of applied.conflicts) {
            resolvedConflicts.delete(record.id);
            conflicts.set(record.id, record);
          }
          seen[c.deviceId] = c.seq;
          seenDirty = false;
          checkAbort(signal);
          await state.commit({
            files: applied.files,
            removeFiles: applied.removeFiles,
            pending: applied.pending,
            conflicts: applied.conflicts,
            removeConflicts: applied.removeConflicts,
            ...(applied.scopeSkipped
              ? { scopeSkipped: applied.scopeSkipped }
              : {}),
            seen,
          });
        }
        if (seenDirty || changed) {
          checkAbort(signal);
          await state.commit({
            ...(seenDirty ? { seen } : {}),
            ...(changed ? { headEtags: etags } : {}),
          });
        }
        return {
          commits: count,
          changes: compactActivityChanges([
            ...catchupChanges,
            ...pulledChanges,
          ]),
          merged: [...merged],
          conflicts: [...conflicts.values()],
          resolvedConflicts: [...resolvedConflicts],
        };
      }
    });
  }
  private missingDependency(queue: Commit[], seen: Record<string, number>) {
    const have = new Map<string, Set<number>>();
    for (const c of queue) {
      const set = have.get(c.deviceId) ?? new Set<number>();
      set.add(c.seq);
      have.set(c.deviceId, set);
    }
    for (const c of queue) {
      for (const [d, n] of Object.entries(c.seen)) {
        const base = seen[d] ?? 0;
        if (n <= base) continue;
        const set = have.get(d);
        if (!set) return true;
        for (let i = base + 1; i <= n; i++) if (!set.has(i)) return true;
      }
    }
    return false;
  }
}
