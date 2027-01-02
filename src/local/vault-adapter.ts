import type { App, Plugin, TAbstractFile, TFile } from "obsidian";
import { normalizeSyncPath } from "../core/path";
import type { Op } from "../core/schema";
import type { createScopePolicy } from "../core/scope";
import { type Bytes, decode, sha256 } from "../crypto/bytes";
import { renameSteps } from "../sync/conflict-resolver";
import type { Disk } from "../sync/engine";

export function toArrayBuffer(bytes: Bytes): ArrayBuffer {
  return bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : bytes.slice().buffer;
}

function statSize(file: TAbstractFile) {
  if (!("stat" in file)) return undefined;
  const size = (file as TFile).stat?.size;
  return typeof size === "number" ? size : undefined;
}

export class EditorGuard {
  private composing = false;
  private last = -Infinity;
  input() {
    this.last = Date.now();
  }
  composition(active: boolean) {
    this.composing = active;
    this.input();
  }
  check(active: boolean) {
    if (this.composing || (active && Date.now() - this.last < 800))
      throw new Error("Editor busy");
  }
}
type IsolationStore = {
  getIsolations(): Promise<Record<string, string>>;
  setIsolations(value: Record<string, string>): Promise<void>;
};
function resolveIn(map: Map<string, string>, path: string) {
  let current = path;
  for (let i = 0; i < 100; i++) {
    let bestTo = "";
    let bestFrom = "";
    for (const [to, from] of map) {
      if (
        (current === to || current.startsWith(`${to}/`)) &&
        to.length > bestTo.length
      ) {
        bestTo = to;
        bestFrom = from;
      }
    }
    if (!bestTo) return current;
    current = bestFrom + current.slice(bestTo.length);
  }
  return current;
}
function moveMappings(map: Map<string, string>, from: string, to: string) {
  let changed = false;
  for (const [key, value] of [...map.entries()]) {
    let nextKey: string | null = null;
    if (key === from) nextKey = to;
    else if (key.startsWith(`${from}/`)) nextKey = to + key.slice(from.length);
    if (nextKey === null) continue;
    map.delete(key);
    map.set(nextKey, value);
    changed = true;
  }
  return changed;
}
function removeMappings(map: Map<string, string>, from: string) {
  let changed = false;
  for (const key of [...map.keys()]) {
    if (key === from || key.startsWith(`${from}/`)) {
      map.delete(key);
      changed = true;
    }
  }
  return changed;
}
export class VaultAdapter implements Disk {
  readonly guard = new EditorGuard();
  onIsolation?: (from: string, to: string) => void;
  onIsolationPaths?: (pairs: { from: string; to: string }[]) => void;
  private scope?: ReturnType<typeof createScopePolicy>;
  private pinnedMatcher?: (path: string) => boolean;
  private isolations = new Map<string, string>();
  private persistChain: Promise<void> = Promise.resolve();
  private isolationPersistFailed = false;
  private isolationIntegrityFailed = false;
  private hiddenSnapshot?: Map<string, { mtimeMs: number; size: number }>;
  private hiddenTrusted = false;
  private hiddenScanChain: Promise<void> = Promise.resolve();
  private hiddenNotify?: (
    path: string,
    structural: boolean,
    old?: string
  ) => void;
  constructor(
    private app: App,
    private store?: IsolationStore
  ) {
    this.hiddenTrusted = !this.hasHiddenAdapter();
  }
  private hasHiddenAdapter() {
    const adapter = this.app.vault.adapter as unknown as
      | { list?: unknown; stat?: unknown }
      | undefined;
    return (
      typeof adapter?.list === "function" && typeof adapter.stat === "function"
    );
  }
  private concealed(path: string) {
    const top = path.split("/")[0].toLowerCase();
    const configDir = this.app.vault.configDir
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    return top === configDir || top.startsWith(".");
  }
  private async hiddenStat(path: string) {
    const adapter = this.app.vault.adapter;
    if (!adapter?.stat) return null;
    return adapter.stat(path);
  }
  private async isolationTargetExists(key: string) {
    if (this.concealed(key)) return !!(await this.hiddenStat(key));
    const { vault } = this.app;
    if (vault.getAbstractFileByPath(key)) return true;
    return vault.getFiles().some((f) => {
      const path = normalizeSyncPath(f.path).path;
      return path === key || path.startsWith(`${key}/`);
    });
  }
  async load() {
    if (!this.store) return;
    const saved = await this.store.getIsolations();
    const next = new Map<string, string>();
    for (const [to, from] of Object.entries(saved))
      if (typeof to === "string" && typeof from === "string")
        next.set(normalizeSyncPath(to).path, normalizeSyncPath(from).path);
    const flattened = new Map<string, string>();
    for (const [to, from] of next) flattened.set(to, resolveIn(next, from));
    this.isolations = flattened;
    this.isolationPersistFailed = false;
    this.isolationIntegrityFailed = false;
    for (const key of flattened.keys()) {
      try {
        if (await this.isolationTargetExists(key)) continue;
      } catch {}
      this.isolationIntegrityFailed = true;
      break;
    }
  }
  private assertIsolationSafe() {
    if (this.isolationPersistFailed || this.isolationIntegrityFailed)
      throw new Error("Isolation mapping persistence failed");
  }
  assertOutboundAllowed() {
    this.assertIsolationSafe();
  }
  async clearIsolationBlock() {
    const kept = new Map<string, string>();
    for (const [to, from] of this.isolations)
      if (await this.isolationTargetExists(to)) kept.set(to, from);
    this.isolations = kept;
    await this.persistIsolations();
    this.isolationPersistFailed = false;
    this.isolationIntegrityFailed = false;
  }
  private persistIsolations() {
    if (!this.store) return Promise.resolve();
    const snapshot = Object.fromEntries(this.isolations);
    const store = this.store;
    const run = this.persistChain.then(() => store.setIsolations(snapshot));
    this.persistChain = run.then(
      () => {
        this.isolationPersistFailed = false;
      },
      () => {
        this.isolationPersistFailed = true;
      }
    );
    return run;
  }
  setScope(scope: ReturnType<typeof createScopePolicy>) {
    this.scope = scope;
    if (this.hasHiddenAdapter()) this.hiddenTrusted = false;
  }
  setPinnedMatcher(matcher?: (path: string) => boolean) {
    this.pinnedMatcher = matcher;
  }
  private fallbackIgnored(path: string) {
    const root = path.split("/")[0].toLowerCase();
    return (
      [".trash", ".obsidian", this.app.vault.configDir.toLowerCase()].includes(
        root
      ) || path.endsWith(".__wugan_case_tmp__")
    );
  }
  ignored(path: string) {
    if (this.scope ? this.scope.ignored(path) : this.fallbackIgnored(path))
      return true;
    const local = this.toLocalPath(path);
    const resolved = resolveIn(this.isolations, local);
    if (resolved === local) return false;
    const resolvedSync = this.toSyncPath(resolved);
    return this.scope
      ? this.scope.ignored(resolvedSync)
      : this.fallbackIgnored(resolvedSync);
  }
  private ignoredLocal(path: string) {
    return this.ignored(this.toSyncPath(path));
  }
  exceedsLimit(size: number, path = "") {
    if (!this.scope) return false;
    // 1. Pinned files/folders bypass the mobile inbound cap while keeping the desktop hard cap.
    if (path && this.pinnedMatcher?.(path))
      return this.scope.exceedsDesktopLimit(size);
    return this.scope.exceedsLimit(size, path);
  }
  private toSyncPath(path: string) {
    return this.scope ? this.scope.toSyncPath(path) : path;
  }
  private toLocalPath(path: string) {
    return this.scope ? this.scope.toLocalPath(path) : path;
  }
  async size(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      return null;
    const local = this.toLocalPath(path);
    if (this.concealed(local)) {
      const stat = await this.hiddenStat(local);
      return stat?.type === "file" ? stat.size : null;
    }
    const file = this.fileLocal(local);
    return file ? file.stat.size : null;
  }
  private mayDescend(dir: string) {
    if (!this.scope) return false;
    if ([...this.isolations.keys()].some((key) => key.startsWith(`${dir}/`)))
      return true;
    return this.scope.mayDescend(dir);
  }
  private insideIsolation(path: string) {
    for (const key of this.isolations.keys())
      if (path === key || path.startsWith(`${key}/`)) return true;
    return false;
  }
  private async collectHidden(
    snapshot: Map<string, { mtimeMs: number; size: number }>
  ) {
    const adapter = this.app.vault.adapter;
    if (!adapter?.list || !adapter.stat) return;
    const addFile = async (path: string) => {
      const normalized = normalizeSyncPath(path).path;
      if (!this.concealed(normalized)) return;
      const isolated = this.insideIsolation(normalized);
      let stat: { type: string; mtime: number; size: number } | null;
      try {
        stat = await adapter.stat(normalized);
      } catch (err) {
        if (isolated) this.isolationIntegrityFailed = true;
        throw err;
      }
      if (!stat) {
        if (isolated) this.isolationIntegrityFailed = true;
        throw new Error(`Hidden path disappeared during scan: ${path}`);
      }
      if (stat.type === "file")
        snapshot.set(normalized, { mtimeMs: stat.mtime, size: stat.size });
    };
    const walk = async (dir: string, depth: number) => {
      if (depth > 32) throw new Error("Hidden scan depth exceeded");
      let listed: { files?: string[]; folders?: string[] };
      try {
        listed = await adapter.list(dir);
      } catch (err) {
        if (this.insideIsolation(dir)) this.isolationIntegrityFailed = true;
        throw err;
      }
      for (const file of listed.files ?? []) await addFile(file);
      for (const folder of listed.folders ?? []) {
        if (folder.split("/").pop()?.startsWith(".")) continue;
        if (this.mayDescend(folder)) await walk(folder, depth + 1);
      }
    };
    const root = await adapter.list("");
    for (const file of root.files ?? []) {
      const base = file.split("/").pop() ?? "";
      if (base.startsWith(".")) await addFile(file);
    }
    const configDir = this.app.vault.configDir.replace(/^\/+|\/+$/g, "");
    if (configDir) await walk(configDir, 0);
  }
  private remapHiddenSnapshot(from: string, to: string) {
    if (!this.hiddenSnapshot) return;
    const next = new Map<string, { mtimeMs: number; size: number }>();
    const moved: [string, { mtimeMs: number; size: number }][] = [];
    for (const [path, stat] of this.hiddenSnapshot) {
      if (path === from || path.startsWith(`${from}/`))
        moved.push([path, stat]);
      else if (path === to || path.startsWith(`${to}/`)) continue;
      else next.set(path, stat);
    }
    for (const [path, stat] of moved) {
      const dest = path === from ? to : to + path.slice(from.length);
      next.set(dest, stat);
    }
    this.hiddenSnapshot = next;
  }
  private removeHiddenSnapshot(from: string) {
    if (!this.hiddenSnapshot) return;
    for (const path of [...this.hiddenSnapshot.keys()])
      if (path === from || path.startsWith(`${from}/`))
        this.hiddenSnapshot.delete(path);
  }
  async scanHidden(
    notify?: (
      path: string,
      structural: boolean,
      old?: string,
      size?: number
    ) => void
  ) {
    const run = async () => {
      try {
        const next = new Map<string, { mtimeMs: number; size: number }>();
        await this.collectHidden(next);
        for (const key of this.isolations.keys()) {
          if (!this.concealed(key)) continue;
          let exists = false;
          try {
            exists = await this.isolationTargetExists(key);
          } catch (err) {
            this.isolationIntegrityFailed = true;
            throw err;
          }
          if (exists) continue;
          this.isolationIntegrityFailed = true;
          throw new Error("Isolation target missing");
        }
        const previous = this.hiddenSnapshot;
        this.hiddenSnapshot = next;
        this.hiddenTrusted = true;
        if (!previous || !notify) return;
        for (const [path, stat] of next) {
          const syncPath = this.toSyncPath(path);
          if (!this.insideIsolation(path) && this.ignored(syncPath)) continue;
          const old = previous.get(path);
          if (!old) notify(syncPath, true, undefined, stat.size);
          else if (old.mtimeMs !== stat.mtimeMs || old.size !== stat.size)
            notify(syncPath, false, undefined, stat.size);
        }
        for (const path of previous.keys()) {
          const syncPath = this.toSyncPath(path);
          if (
            !next.has(path) &&
            !this.isolations.has(path) &&
            !this.ignored(syncPath)
          )
            notify(syncPath, true);
        }
      } catch (err) {
        this.hiddenTrusted = false;
        throw err;
      }
    };
    this.hiddenScanChain = this.hiddenScanChain.catch(() => {}).then(run);
    return this.hiddenScanChain;
  }
  async refreshHidden() {
    await this.scanHidden(this.hiddenNotify);
    if (!this.hiddenTrusted) throw new Error("Hidden scan incomplete");
  }
  watch(
    plugin: Plugin,
    notify: (path: string, structural: boolean, old?: string) => void
  ) {
    const { vault } = this.app;
    const inEditor = (event: Event) =>
      !!(
        event.target as { closest?: (selector: string) => unknown } | null
      )?.closest?.(".cm-editor");
    for (const event of ["beforeinput", "input"] as const)
      plugin.registerDomEvent(
        document,
        event,
        (e) => {
          if (inEditor(e)) this.guard.input();
        },
        true
      );
    plugin.registerDomEvent(
      document,
      "compositionstart",
      (e) => {
        if (inEditor(e)) this.guard.composition(true);
      },
      true
    );
    plugin.registerDomEvent(
      document,
      "compositionend",
      (e) => {
        if (inEditor(e)) this.guard.composition(false);
      },
      true
    );
    const outOfScope = (p: string, size?: number) =>
      this.ignoredLocal(p) ||
      (size !== undefined && this.exceedsLimit(size, p));
    const send = (
      p: string,
      structural: boolean,
      old?: string,
      size?: number
    ) => {
      if (this.isolationPersistFailed || this.isolationIntegrityFailed) return;
      if (!outOfScope(p, size))
        notify(
          normalizeSyncPath(this.toSyncPath(p)).path,
          structural,
          old && !outOfScope(old, size)
            ? normalizeSyncPath(this.toSyncPath(old)).path
            : undefined
        );
      else if (old && !outOfScope(old, size))
        notify(normalizeSyncPath(this.toSyncPath(old)).path, true);
    };
    this.hiddenNotify = notify;
    plugin.registerDomEvent(window, "focus", () => {
      void this.refreshHidden().catch(() => {});
    });
    plugin.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible")
        void this.refreshHidden().catch(() => {});
    });
    void this.scanHidden().catch(() => {});
    const relocate = async (from: string, to: string) => {
      const normFrom = normalizeSyncPath(from).path;
      const normTo = normalizeSyncPath(to).path;
      if (!moveMappings(this.isolations, normFrom, normTo)) return;
      await this.persistIsolations().catch(() => {});
    };
    plugin.registerEvent(
      vault.on("modify", (f) => {
        const size = statSize(f);
        if (size !== undefined) send(f.path, false, undefined, size);
      })
    );
    plugin.registerEvent(
      vault.on("create", (f) => {
        const size = statSize(f);
        if (size !== undefined) send(f.path, true, undefined, size);
      })
    );
    plugin.registerEvent(
      vault.on("delete", async (f) => {
        const norm = normalizeSyncPath(f.path).path;
        if (removeMappings(this.isolations, norm))
          await this.persistIsolations().catch(() => {});
        const size = statSize(f);
        if (size === undefined) return;
        send(f.path, true, undefined, size);
      })
    );
    plugin.registerEvent(
      vault.on("rename", async (f, old) => {
        await relocate(old, f.path);
        const size = statSize(f);
        if (size === undefined) return;
        send(f.path, true, old, size);
      })
    );
  }
  list() {
    this.assertIsolationSafe();
    if (this.hasHiddenAdapter() && !this.hiddenTrusted)
      throw new Error("Hidden scan incomplete");
    const listed = this.app.vault
      .getFiles()
      .filter((f) => !this.ignoredLocal(f.path) && !this.concealed(f.path))
      .map((f) => ({
        path: normalizeSyncPath(this.toSyncPath(f.path)).path,
        mtimeMs: f.stat.mtime,
        size: f.stat.size,
      }));
    for (const [path, stat] of this.hiddenSnapshot ?? []) {
      const syncPath = normalizeSyncPath(this.toSyncPath(path)).path;
      if (!this.ignored(syncPath)) listed.push({ path: syncPath, ...stat });
    }
    return listed;
  }
  hiddenFiles() {
    return [...(this.hiddenSnapshot ?? [])].map(([path, stat]) => ({
      path: normalizeSyncPath(this.toSyncPath(path)).path,
      size: stat.size,
    }));
  }
  hiddenStatus() {
    return {
      trusted: !this.hasHiddenAdapter() || this.hiddenTrusted,
    };
  }
  private fileLocal(path: string) {
    if (this.ignoredLocal(path) || normalizeSyncPath(path).path !== path)
      throw new Error("Protected local path");
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f && !("stat" in f)) return null;
    return f as TFile | null;
  }
  private async isolationName(path: string, isFolder: boolean) {
    const slash = path.lastIndexOf("/");
    const dot = path.lastIndexOf(".");
    const pos = !isFolder && dot > slash + 1 ? dot : path.length;
    const stem = path.slice(0, pos);
    const ext = path.slice(pos);
    for (let n = 1; n < 1000; n++) {
      const candidate = `${stem} (冲突隔离${n === 1 ? "" : ` ${n}`})${ext}`;
      if (!(await this.isolationTargetExists(candidate))) return candidate;
    }
    throw new Error("无法隔离冲突项");
  }
  private async isolateHidden(from: string, folder: boolean) {
    const to = await this.isolationName(from, folder);
    const key = normalizeSyncPath(to).path;
    const normFrom = normalizeSyncPath(from).path;
    const source = resolveIn(this.isolations, normFrom);
    const snapshot = new Map(this.isolations);
    moveMappings(this.isolations, normFrom, key);
    this.isolations.set(key, source);
    try {
      await this.persistIsolations();
      await this.app.vault.adapter.rename(from, to);
    } catch (err) {
      this.isolations = snapshot;
      await this.persistIsolations().catch(() => {});
      throw err;
    }
    this.remapHiddenSnapshot(normFrom, key);
    this.onIsolation?.(from, to);
  }
  private async isolateLocal(from: string, item: TAbstractFile) {
    const folder = !("stat" in item);
    const children = folder
      ? this.app.vault
          .getFiles()
          .map((f) => normalizeSyncPath(f.path).path)
          .filter((p) => p.startsWith(`${from}/`))
      : [];
    const to = await this.isolationName(from, folder);
    const key = normalizeSyncPath(to).path;
    const normFrom = normalizeSyncPath(from).path;
    const source = resolveIn(this.isolations, normFrom);
    const snapshot = new Map(this.isolations);
    moveMappings(this.isolations, normFrom, key);
    this.isolations.set(key, source);
    try {
      await this.persistIsolations();
      await this.app.vault.rename(item, to);
    } catch (err) {
      this.isolations = snapshot;
      await this.persistIsolations().catch(() => {});
      throw err;
    }
    this.onIsolationPaths?.(
      folder
        ? children.map((p) => ({ from: p, to: to + p.slice(from.length) }))
        : [{ from, to }]
    );
    this.onIsolation?.(from, to);
  }
  private async prepareTarget(target: string) {
    const { vault } = this.app;
    const parts = target.split("/");
    parts.pop();
    let dir = "";
    for (const part of parts) {
      dir = dir ? `${dir}/${part}` : part;
      if (this.concealed(dir)) {
        if ((await this.hiddenStat(dir))?.type === "file")
          await this.isolateHidden(dir, false);
        continue;
      }
      const existing = vault.getAbstractFileByPath(dir);
      if (existing && "stat" in existing)
        await this.isolateLocal(dir, existing);
    }
    if (this.concealed(target)) {
      if ((await this.hiddenStat(target))?.type === "folder")
        await this.isolateHidden(target, true);
      return;
    }
    const atTarget = vault.getAbstractFileByPath(target);
    if (atTarget && !("stat" in atTarget))
      await this.isolateLocal(target, atTarget);
  }
  private async readLocal(localPath: string) {
    if (this.concealed(localPath)) {
      const before = await this.hiddenStat(localPath);
      if (before?.type !== "file") return null;
      const data = new Uint8Array(
        await this.app.vault.adapter.readBinary(localPath)
      );
      const after = await this.hiddenStat(localPath);
      if (!after || after.mtime !== before.mtime || after.size !== before.size)
        throw new Error("Local file changed");
      return { data, mtimeMs: before.mtime };
    }
    const f = this.app.vault.getAbstractFileByPath(localPath);
    const file = f && "stat" in f ? (f as TFile) : null;
    if (!file) return null;
    const mtimeMs = file.stat.mtime;
    const data = new Uint8Array(await this.app.vault.readBinary(file));
    if (file.stat.mtime !== mtimeMs || file.path.normalize("NFC") !== localPath)
      throw new Error("Local file changed");
    return { data, mtimeMs };
  }
  async read(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      throw new Error("Protected local path");
    return this.readLocal(this.toLocalPath(path));
  }
  private async folders(path: string) {
    const parts = path.split("/");
    parts.pop();
    let dir = "";
    for (const p of parts) {
      dir = dir ? `${dir}/${p}` : p;
      if (this.concealed(dir)) {
        if (!(await this.hiddenStat(dir)))
          await this.app.vault.adapter.mkdir(dir);
      } else if (!this.app.vault.getAbstractFileByPath(dir))
        await this.app.vault.createFolder(dir);
    }
  }
  private async pruneEmptyParents(path: string, keepPath?: string) {
    if (!this.app.fileManager?.trashFile) return;
    const keep = keepPath?.toLowerCase();
    const adapter = this.app.vault.adapter as unknown as
      | {
          list?: (
            dir: string
          ) => Promise<{ files?: string[]; folders?: string[] }>;
        }
      | undefined;
    const parts = path.split("/");
    parts.pop();
    while (parts.length > 0) {
      const dir = parts.join("/");
      parts.pop();
      if (
        !dir ||
        this.concealed(dir) ||
        this.ignoredLocal(dir) ||
        this.insideIsolation(dir) ||
        [...this.isolations.keys()].some(
          (key) => key === dir || key.startsWith(`${dir}/`)
        ) ||
        keep?.startsWith(`${dir.toLowerCase()}/`)
      )
        return;
      const folder = this.app.vault.getAbstractFileByPath(dir);
      if (!folder || "stat" in folder) return;
      const typed = folder as TAbstractFile & {
        children?: unknown[];
        isRoot?: () => boolean;
      };
      if (typed.isRoot?.()) return;
      const hasChildrenList = Array.isArray(typed.children);
      const hasIndexedChildren = () =>
        Array.isArray(typed.children) && typed.children.length > 0;
      if (hasIndexedChildren()) return;
      try {
        if (typeof adapter?.list === "function") {
          const listed = await adapter.list(folder.path);
          if (
            (listed.files?.length ?? 0) > 0 ||
            (listed.folders?.length ?? 0) > 0
          )
            return;
        } else if (!hasChildrenList) return;
        if (
          this.app.vault
            .getFiles?.()
            .some((f) => normalizeSyncPath(f.path).path.startsWith(`${dir}/`))
        )
          return;
        if (hasIndexedChildren()) return;
        await this.app.fileManager.trashFile(folder);
      } catch {
        return;
      }
    }
  }
  private setHiddenSnapshotEntry(
    path: string,
    stat: { type: string; mtime: number; size: number } | null
  ) {
    if (!this.hiddenSnapshot) return;
    if (stat?.type === "file")
      this.hiddenSnapshot.set(path, { mtimeMs: stat.mtime, size: stat.size });
    else this.hiddenSnapshot.delete(path);
  }
  private async refreshHiddenSnapshotEntry(path: string) {
    try {
      this.setHiddenSnapshotEntry(path, await this.hiddenStat(path));
    } catch (err) {
      this.hiddenTrusted = false;
      throw err;
    }
  }
  private async applyHidden(
    op: Op,
    path: string,
    target: string,
    content?: Bytes,
    expected?: string | null,
    guard?: () => void
  ) {
    const adapter = this.app.vault.adapter;
    if (op.kind !== "delete") {
      await this.prepareTarget(target);
      await this.folders(target);
    }
    const current = await this.readLocal(path);
    const digest = current ? await sha256(current.data) : null;
    guard?.();
    if (expected !== undefined && expected !== digest)
      throw new Error("Local file changed");
    if (op.kind === "delete") {
      if (!current) {
        if (this.hiddenSnapshot) this.hiddenSnapshot.delete(path);
        return;
      }
      await adapter.remove(path);
      await this.refreshHiddenSnapshotEntry(path);
      return;
    }
    if (op.kind === "rename") {
      if (!current) throw new Error("Missing rename source");
      if (path.toLowerCase() === target.toLowerCase() && path !== target) {
        const temp = `${path}.__wugan_case_tmp__`;
        if (await this.hiddenStat(temp)) throw new Error("Rename collision");
        await adapter.rename(path, temp);
        try {
          if (await this.hiddenStat(target))
            throw new Error("Rename collision");
          await adapter.rename(temp, target);
        } catch (err) {
          try {
            await adapter.rename(temp, path);
          } catch {
            this.hiddenTrusted = false;
          }
          throw err;
        }
      } else {
        if (await this.hiddenStat(target)) throw new Error("Rename collision");
        await adapter.rename(path, target);
      }
      if (this.concealed(target)) {
        this.remapHiddenSnapshot(path, target);
        if (!this.concealed(path))
          await this.refreshHiddenSnapshotEntry(target);
      } else this.removeHiddenSnapshot(path);
      if (!this.concealed(path)) await this.pruneEmptyParents(path, target);
      return;
    }
    if (!content) throw new Error("Missing content");
    guard?.();
    const options = { mtime: op.mtimeMs };
    await adapter.writeBinary(target, content.slice().buffer, options);
    try {
      const stat = await this.hiddenStat(target);
      if (stat?.type !== "file") throw new Error("Hidden write not visible");
      this.setHiddenSnapshotEntry(target, stat);
    } catch (err) {
      this.hiddenTrusted = false;
      throw err;
    }
  }
  async exists(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      return false;
    const local = this.toLocalPath(path);
    if (this.concealed(local))
      return (await this.hiddenStat(local))?.type === "file";
    return !!this.fileLocal(local);
  }
  async evictLocal(path: string, expectedSha256: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      throw new Error("Protected local path");
    const local = this.toLocalPath(path);
    if (this.concealed(local)) {
      const current = await this.readLocal(local);
      if (!current) return false;
      if ((await sha256(current.data)) !== expectedSha256)
        throw new Error("Local file changed");
      await this.app.vault.adapter.remove(local);
      await this.refreshHiddenSnapshotEntry(local);
      return true;
    }
    const file = this.fileLocal(local);
    if (!file) return false;
    const current = await this.readLocal(local);
    if (!current) return false;
    if ((await sha256(current.data)) !== expectedSha256)
      throw new Error("Local file changed");
    // 2. Permanent local delete for explicit eviction frees mobile storage immediately without leaving a copy in .trash.
    await this.app.vault.delete(file, true);
    await this.pruneEmptyParents(local);
    return true;
  }
  async apply(op: Op, content?: Bytes, expected?: string | null) {
    const { vault, workspace } = this.app;
    const path = op.kind === "rename" ? op.from : op.path;
    const target = op.kind === "rename" ? op.to : path;
    const localPath = this.toLocalPath(path);
    const localTarget = this.toLocalPath(target);
    const guard = () => {
      const active = (workspace.getActiveFile()?.path ?? "").normalize("NFC");
      this.guard.check([localPath, localTarget].includes(active));
    };
    guard();
    if (this.ignored(target) || (op.kind === "rename" && this.ignored(path)))
      throw new Error("Protected local path");
    if (
      this.concealed(localTarget) ||
      (op.kind === "rename" && this.concealed(localPath))
    ) {
      await this.applyHidden(
        op,
        localPath,
        localTarget,
        content,
        expected,
        guard
      );
      return;
    }
    if (op.kind !== "delete") {
      await this.prepareTarget(localTarget);
      await this.folders(localTarget);
    }
    const current = await this.read(path);
    const file = this.fileLocal(localPath);
    const digest = current ? await sha256(current.data) : null;
    guard();
    if (
      file?.stat.mtime !== current?.mtimeMs ||
      (expected !== undefined && expected !== digest)
    )
      throw new Error("Local file changed");
    if (op.kind === "delete") {
      if (file) {
        await this.app.fileManager.trashFile(file);
        await this.pruneEmptyParents(localPath);
      }
      return;
    }
    if (op.kind === "rename") {
      if (!file) throw new Error("Missing rename source");
      const steps = renameSteps(localPath, localTarget);
      for (const dest of steps) {
        const other = vault.getAbstractFileByPath(dest);
        if (other && other !== file) throw new Error("Rename collision");
      }
      try {
        for (const dest of steps) {
          guard();
          await vault.rename(file, dest);
        }
      } catch (e) {
        if (file.path === steps[0] && steps.length === 2)
          await vault.rename(file, localPath);
        throw e;
      }
      await this.pruneEmptyParents(localPath, localTarget);
      return;
    }
    if (!content) throw new Error("Missing content");
    const options = { mtime: op.mtimeMs };
    if (!file)
      await vault.createBinary(localPath, toArrayBuffer(content), options);
    else if (localPath.toLowerCase().endsWith(".md") && current) {
      const before = decode(current.data);
      const next = decode(content);
      await vault.process(
        file,
        (text) => {
          guard();
          if (text !== before) throw new Error("Local file changed");
          return next;
        },
        options
      );
    } else await vault.modifyBinary(file, toArrayBuffer(content), options);
  }
}
