import { parse } from "valibot";
import { normalizeSyncPath } from "../core/path";
import { type Commit, DeviceHead, type Op } from "../core/schema";
import { type Bytes, decode } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import { applyCommit } from "./apply";
import { publish, resume } from "./outbox";
import {
  commitKey,
  commits,
  headKey,
  heads,
  readCommit,
  required,
} from "./protocol";
import type { VaultSession } from "./vault";
export interface Disk {
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
  apply(op: Op, content?: Bytes, expected?: string | null): Promise<void>;
}
export class SyncEngine {
  private busy = false;
  private constructor(
    readonly remote: RemoteStore,
    readonly state: StateStore,
    readonly session: VaultSession,
    readonly deviceId: string,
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
  recover(signal?: AbortSignal) {
    return this.exclusive(() => resume(this, signal));
  }
  pull(signal?: AbortSignal) {
    return this.exclusive(async () => {
      const { remote, state, session } = this;
      await resume(this, signal);
      const seen = (await state.getSeen()) ?? {};
      const etags = (await state.getHeadEtags()) ?? {};
      const queue: Commit[] = [];
      let changed = false;
      for (const obj of await remote.list(heads, { signal })) {
        const id = obj.key.slice(heads.length, -5);
        if (etags[id] === obj.etag) continue;
        const h = parse(
          DeviceHead,
          JSON.parse(decode(await required(remote, obj.key, signal, obj.etag)))
        );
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
      while (queue.length) {
        const i = queue.findIndex(
          (c) =>
            c.seq === (seen[c.deviceId] ?? 0) + 1 &&
            Object.entries(c.seen).every(([d, n]) => (seen[d] ?? 0) >= n)
        );
        if (i < 0) throw new Error("Missing causal dependency");
        const [c] = queue.splice(i, 1);
        const changes = await applyCommit(this, c, signal);
        seen[c.deviceId] = c.seq;
        await state.commit({ ...changes, seen });
      }
      if (changed) await state.commit({ headEtags: etags });
      return count;
    });
  }
}
