import { parse } from "valibot";
import { normalizeSyncPath } from "../core/path";
import { Commit, DeviceHead, type Op } from "../core/schema";
import { createFileDraft, packFile, unpackFile } from "../crypto/blob";
import { type Bytes, decode } from "../crypto/bytes";
import { encodeMetadata } from "../crypto/envelope";
import type { StateStore } from "../local/state-store";
import { checkAbort, type RemoteStore } from "../remote/store";
import {
  blobId,
  blobKey,
  commitKey,
  commits,
  headBytes,
  headKey,
  heads,
  paths,
  readCommit,
  required,
  updates,
} from "./protocol";
import type { VaultSession } from "./vault";
export interface Disk {
  apply(op: Op, content?: Bytes): Promise<void>;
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
    return this.exclusive(async () => {
      const {
        session: { vaultId, keys },
        remote,
        state,
        deviceId,
      } = this;
      const p = normalizeSyncPath(path).path;
      if (p.toLowerCase().split("/")[0] === ".obsidian")
        throw new Error("Excluded path");
      const seen = (await state.getSeen()) ?? {};
      const seq = (seen[deviceId] ?? 0) + 1;
      const blob = await packFile(
        keys,
        vaultId,
        data,
        await createFileDraft(data),
        async ({ blobId: hash, bytes }) => {
          await remote.put(
            blobKey(hash),
            bytes.buffer,
            "application/octet-stream",
            { signal, chunk: bytes[4] === 2 }
          );
        }
      );
      const c = parse(Commit, {
        formatVersion: 1,
        vaultId,
        deviceId,
        seq,
        seen,
        createdAtMs: Date.now(),
        ops: [
          {
            kind: "put",
            path: p,
            blob,
            mtimeMs,
            baseBlob: state.files.get(p)?.blob,
          },
        ],
      });
      const bytes = await encodeMetadata(keys.metaKey, vaultId, 4, c);
      await remote.put(
        commitKey(deviceId, seq),
        bytes.buffer,
        "application/octet-stream",
        { signal, createOnly: true }
      );
      const head = await remote.put(
        headKey(deviceId),
        headBytes(deviceId, seq),
        "application/json",
        { signal }
      );
      await state.commit({
        ...updates(state, c),
        seen: { ...seen, [deviceId]: seq },
        headEtags: { ...(await state.getHeadEtags()), [deviceId]: head.etag },
      });
      return c;
    });
  }
  pull(signal?: AbortSignal) {
    return this.exclusive(async () => {
      const { remote, state, session } = this;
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
        const pending = await state.pending();
        const changes = updates(state, c);
        for (const op of c.ops) {
          const touched = paths(op);
          if (
            touched.some(
              (p) =>
                p.toLowerCase().split("/")[0] === ".obsidian" ||
                pending.some((row) => paths(row.op).includes(p))
            )
          )
            throw new Error("Protected local path");
          const prior = state.files.get(touched[0]);
          if (
            blobId(prior?.blob) !== blobId(op.baseBlob) ||
            (op.kind === "rename" && state.files.has(op.to))
          )
            throw new Error("Conflict requires resolution");
          const bytes =
            op.kind === "put"
              ? await unpackFile(
                  session.keys,
                  session.vaultId,
                  op.blob,
                  (hash) => required(remote, blobKey(hash), signal)
                )
              : undefined;
          checkAbort(signal);
          await this.disk.apply(op, bytes);
        }
        seen[c.deviceId] = c.seq;
        await state.commit({ ...changes, seen });
      }
      if (changed) await state.commit({ headEtags: etags });
      return count;
    });
  }
}
