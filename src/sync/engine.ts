import { normalizeSyncPath } from "../core/path";
import type { Commit, ConflictEntry, Op, OutboxEntry } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, sha256 } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import { checkAbort, type RemoteStore } from "../remote/store";
import { applyCommit, type PullReport } from "./apply";
import { readDeviceRetirement } from "./devices";
import { foldCommits, orderCommits } from "./fold";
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
}
export class SyncEngine {
  private busy = false;
  private checkedEmptyHeads = false;
  private constructor(
    readonly remote: RemoteStore,
    readonly state: StateStore,
    readonly session: VaultSession,
    public deviceId: string,
    readonly disk: Disk
  ) {}
  static async open(
    remote: RemoteStore,
    state: StateStore,
    session: VaultSession,
    disk: Disk
  ) {
    const id = await state.getVaultId();
    if (id && id !== session.vaultId) throw new Error("Vault mismatch");
    if (!id) await state.commit({ vaultId: session.vaultId });
    return new SyncEngine(remote, state, session, await state.deviceId(), disk);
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
  applyBatch(changes: Change[], signal?: AbortSignal) {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      return publishMany(this, changes, signal);
    });
  }
  recover(signal?: AbortSignal, resolutionRecovery = false) {
    return this.exclusive(async () => {
      if (!resolutionRecovery) await this.requireNoResolution();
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
        if (held.has(path)) continue;
        const row = state.files.get(path);
        const actual = await disk.read(path);
        if (actual) {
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
    let retirement: Awaited<ReturnType<typeof readDeviceRetirement>>;
    try {
      retirement = await readDeviceRetirement(this, this.deviceId, signal);
    } catch {
      checkAbort(signal);
      return false;
    }
    if (!retirement) return false;
    const listHeads = await this.remote.list(heads, { signal });
    const oldOutbox = await this.state.outbox();
    const seen = (await this.state.getSeen()) ?? {};
    const affected = this.affectedPaths(oldOutbox);
    try {
      await createSnapshot(this, signal, 0);
    } catch {
      checkAbort(signal);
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
    return true;
  }
  reconcileScope(signal?: AbortSignal) {
    return this.exclusive(async () => {
      const { disk, state, remote, session } = this;
      if (!disk.read || !disk.ignored || !disk.exceedsLimit) return 0;
      const held = new Set(
        [...state.conflicts.values()]
          .filter((entry) => entry.mode === "local-held")
          .map((entry) => entry.path)
      );
      let restored = 0;
      for (const row of [...state.files.values()]) {
        checkAbort(signal);
        if (
          held.has(row.path) ||
          disk.ignored(row.path) ||
          disk.exceedsLimit(row.blob.plainSize, row.path)
        )
          continue;
        if (await disk.read(row.path)) continue;
        const bytes = await unpackFile(
          session.keys,
          session.vaultId,
          row.blob,
          (hash) => required(remote, blobKey(hash), signal)
        );
        checkAbort(signal);
        await disk.apply(
          {
            kind: "put",
            path: row.path,
            blob: row.blob,
            mtimeMs: row.mtimeMs,
          },
          bytes,
          null
        );
        restored++;
      }
      return restored;
    });
  }
  pull(signal?: AbortSignal): Promise<PullReport> {
    return this.exclusive(async () => {
      await this.requireNoResolution();
      const { remote, state, session } = this;
      let seen = (await state.getSeen()) ?? {};
      let etags = (await state.getHeadEtags()) ?? {};
      let retriedCatchup = false;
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
        const gap = fetched.some(
          (h) => (seen[h.deviceId] ?? 0) < h.minRetainedSeq - 1
        );
        if (retired) {
          const affected = this.affectedPaths(oldOutbox);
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
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (await state.getSalvage()) {
            await this.completeSalvage(signal);
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        } else {
          await resume(this, signal);
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          if (gap || fresh) {
            await catchup(this, listHeads, seen, false, gap, signal);
            this.checkedEmptyHeads = listHeads.length === 0;
            seen = (await state.getSeen()) ?? {};
            etags = (await state.getHeadEtags()) ?? {};
          }
        }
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
            for (let i = current + 1; i <= h.latestSeq; i++) {
              const entry = list[i - current - 1];
              if (entry?.key !== commitKey(id, i))
                throw new Error("Missing commit in sequence");
              queue.push(
                await readCommit(
                  session,
                  await required(remote, entry.key, signal, entry.etag),
                  id,
                  i
                )
              );
            }
          }
          etags[id] = obj.etag;
          changed = true;
        }
        if (!retriedCatchup && this.missingDependency(queue, seen)) {
          retriedCatchup = true;
          await catchup(this, listHeads, seen, false, true, signal);
          this.checkedEmptyHeads = listHeads.length === 0;
          seen = (await state.getSeen()) ?? {};
          etags = (await state.getHeadEtags()) ?? {};
          continue;
        }
        const count = queue.length;
        const ordered = orderCommits(queue, seen);
        const folded = foldCommits(ordered, state.files);
        const merged = new Set<string>();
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
