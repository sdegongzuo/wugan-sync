import { normalizeSyncPath } from "../core/path";
import type { Commit, ConflictEntry, Op } from "../core/schema";
import type { Bytes } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import { applyCommit, type PullReport } from "./apply";
import { foldCommits, orderCommits } from "./fold";
import { type Change, publish, publishMany, resume } from "./outbox";
import {
  commitKey,
  commits,
  headKey,
  heads,
  readCommit,
  required,
} from "./protocol";
import { catchup, readHeads } from "./snapshot-manager";
import type { VaultSession } from "./vault";
export interface Disk {
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  apply(op: Op, content?: Bytes, expected?: string | null): Promise<void>;
  ignored?(path: string): boolean;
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
  push(path: string, data: Bytes, mtimeMs: number, signal?: AbortSignal) {
    return this.exclusive(() =>
      publish(
        this,
        { path: normalizeSyncPath(path).path, data, mtimeMs },
        signal
      )
    );
  }
  change(op: Exclude<Op, { kind: "put" }>, signal?: AbortSignal) {
    return this.exclusive(() => publish(this, op, signal));
  }
  applyBatch(changes: Change[], signal?: AbortSignal) {
    return this.exclusive(() => publishMany(this, changes, signal));
  }
  recover(signal?: AbortSignal) {
    return this.exclusive(() => resume(this, signal));
  }
  pull(signal?: AbortSignal): Promise<PullReport> {
    return this.exclusive(async () => {
      const { remote, state, session } = this;
      await resume(this, signal);
      let seen = (await state.getSeen()) ?? {};
      let etags = (await state.getHeadEtags()) ?? {};
      const queue: Commit[] = [];
      let changed = false;
      const listHeads = await remote.list(heads, { signal });
      const retired =
        !!seen[this.deviceId] &&
        !listHeads.some((o) => o.key === headKey(this.deviceId));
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
      if (retired || gap || fresh) {
        await catchup(this, listHeads, seen, retired, retired || gap, signal);
        this.checkedEmptyHeads = listHeads.length === 0;
        seen = (await state.getSeen()) ?? {};
        etags = (await state.getHeadEtags()) ?? {};
      }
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
        await state.commit({
          files: applied.files,
          removeFiles: applied.removeFiles,
          pending: applied.pending,
          conflicts: applied.conflicts,
          removeConflicts: applied.removeConflicts,
          seen,
        });
      }
      if (seenDirty || changed)
        await state.commit({
          ...(seenDirty ? { seen } : {}),
          ...(changed ? { headEtags: etags } : {}),
        });
      return {
        commits: count,
        merged: [...merged],
        conflicts: [...conflicts.values()],
        resolvedConflicts: [...resolvedConflicts],
      };
    });
  }
}
