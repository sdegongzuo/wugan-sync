import { sha256 } from "../crypto/bytes";
import type { VaultAdapter } from "../local/vault-adapter";
import { checkAbort } from "../remote/store";
import type { SyncEngine } from "./engine";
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
  async run(signal: AbortSignal) {
    const { e, disk } = this;
    await e.recover(signal);
    const dirty = this.dirty;
    const renames = this.renames;
    this.dirty = new Set();
    this.renames = new Map();
    try {
      if (this.initial) {
        await e.pull(signal);
        for (const file of disk.list()) dirty.add(file.path);
        this.initial = false;
      }
      for (const [from, to] of renames) {
        const prior = e.state.files.get(from);
        if (!prior || e.state.files.has(to)) continue;
        const current = await disk.read(to);
        if (current && (await sha256(current.data)) === prior.blob.plainSha256)
          await e.change({ kind: "rename", from, to }, signal);
      }
      for (const path of dirty) {
        checkAbort(signal);
        const prior = e.state.files.get(path);
        const actual = await disk.read(path);
        if (!actual) {
          if (prior) await e.change({ kind: "delete", path }, signal);
        } else if (
          !prior ||
          (await sha256(actual.data)) !== prior.blob.plainSha256
        ) {
          await e.push(path, actual.data, actual.mtimeMs, signal);
        }
      }
      if (await e.pull(signal)) {
        for (const file of disk.list()) {
          const base = e.state.files.get(file.path);
          if (
            !base ||
            base.mtimeMs !== file.mtimeMs ||
            base.blob.plainSize !== file.size
          )
            this.notify(file.path);
        }
      }
      await snapshotIfDue(e, signal);
    } catch (err) {
      for (const p of dirty) this.dirty.add(p);
      for (const [p, to] of renames)
        if (!this.renames.has(p)) this.renames.set(p, to);
      throw err;
    }
  }
}
