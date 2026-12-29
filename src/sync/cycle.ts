import { sha256 } from "../crypto/bytes";
import type { VaultAdapter } from "../local/vault-adapter";
import { checkAbort } from "../remote/store";
import type { SyncEngine } from "./engine";
import type { Change } from "./outbox";
import { snapshotIfDue } from "./snapshot-manager";
export class Cycle {
  private dirty = new Set<string>();
  private renames = new Map<string, string>();
  private initial = true;
  get pending() {
    return this.dirty.size;
  }
  constructor(
    private e: SyncEngine,
    private disk: Pick<VaultAdapter, "list" | "read">
  ) {}
  notify(path: string, old?: string) {
    this.dirty.add(path);
    if (old) {
      this.dirty.add(old);
      this.renames.set(old, path);
    }
    return this.dirty.size;
  }
  private async flushPending(signal: AbortSignal) {
    const { e } = this;
    for (const row of await e.state.pending()) {
      checkAbort(signal);
      const op = row.op;
      if (op.kind === "rename") {
        if (!e.state.files.has(op.from) || e.state.files.has(op.to)) {
          await e.state.commit({ removePending: [row.opId] });
          continue;
        }
        await e.change({ kind: "rename", from: op.from, to: op.to }, signal);
      } else if (op.kind === "delete") {
        if (!e.state.files.has(op.path)) {
          await e.state.commit({ removePending: [row.opId] });
          continue;
        }
        await e.change({ kind: "delete", path: op.path }, signal);
      } else {
        await e.state.commit({ removePending: [row.opId] });
        continue;
      }
      await e.state.commit({ removePending: [row.opId] });
    }
  }
  async run(signal: AbortSignal) {
    const { e, disk } = this;
    await e.recover(signal);
    const pulled = await e.pull(signal);
    const dirty = this.dirty;
    const renames = this.renames;
    this.dirty = new Set();
    this.renames = new Map();
    try {
      await this.flushPending(signal);
      if (this.initial) {
        for (const file of disk.list()) dirty.add(file.path);
        for (const path of e.state.files.keys()) dirty.add(path);
        this.initial = false;
      }
      if (pulled > 0) {
        for (const file of disk.list()) {
          const base = e.state.files.get(file.path);
          if (
            !base ||
            base.mtimeMs !== file.mtimeMs ||
            base.blob.plainSize !== file.size
          )
            dirty.add(file.path);
        }
      }
      const changes: Change[] = [];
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
        const hash = priorHash(from);
        if (hash === undefined || exists(to)) continue;
        const current = await disk.read(to);
        if (current && (await sha256(current.data)) === hash) {
          changes.push({ kind: "rename", from, to });
          overlay.set(from, null);
          overlay.set(to, { plainSha256: hash, mtimeMs: current.mtimeMs });
        }
      }
      for (const path of dirty) {
        checkAbort(signal);
        const hash = priorHash(path);
        const has = exists(path);
        const actual = await disk.read(path);
        if (!actual) {
          if (has) {
            changes.push({ kind: "delete", path });
            overlay.set(path, null);
          }
        } else {
          const next = await sha256(actual.data);
          if (!has || next !== hash) {
            changes.push({ path, data: actual.data, mtimeMs: actual.mtimeMs });
            overlay.set(path, { plainSha256: next, mtimeMs: actual.mtimeMs });
          }
        }
      }
      if (changes.length) await e.applyBatch(changes, signal);
      await snapshotIfDue(e, signal);
    } catch (err) {
      for (const p of dirty) this.dirty.add(p);
      for (const [p, to] of renames)
        if (!this.renames.has(p)) this.renames.set(p, to);
      throw err;
    }
  }
}
