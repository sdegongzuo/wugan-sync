import type { App, Plugin, TAbstractFile, TFile } from "obsidian";
import { normalizeSyncPath } from "../core/path";
import type { Op } from "../core/schema";
import type { createScopePolicy } from "../core/scope";
import { type Bytes, decode, sha256 } from "../crypto/bytes";
import { renameSteps } from "../sync/conflict-resolver";
import type { Disk } from "../sync/engine";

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
  private isolations = new Map<string, string>();
  private persistChain: Promise<void> = Promise.resolve();
  private isolationPersistFailed = false;
  private isolationIntegrityFailed = false;
  private hiddenSnapshot?: Map<string, { mtimeMs: number; size: number }>;
  private hiddenScanChain: Promise<void> = Promise.resolve();
  private hiddenNotify?: (
    path: string,
    structural: boolean,
    old?: string
  ) => void;
  constructor(
    private app: App,
    private store?: IsolationStore
  ) {}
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
    try {
      return await adapter.stat(path);
    } catch {
      return null;
    }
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
      if (!(await this.isolationTargetExists(key))) {
        this.isolationIntegrityFailed = true;
        break;
      }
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
  }
  private baseIgnored(path: string) {
    if (this.scope) return this.scope.ignored(path);
    const root = path.split("/")[0].toLowerCase();
    return (
      [".trash", this.app.vault.configDir.toLowerCase()].includes(root) ||
      path.endsWith(".__wugan_case_tmp__")
    );
  }
  ignored(path: string) {
    if (this.baseIgnored(path)) return true;
    const resolved = resolveIn(this.isolations, path);
    return resolved !== path && this.baseIgnored(resolved);
  }
  exceedsLimit(size: number, path = "") {
    return this.scope ? this.scope.exceedsLimit(size, path) : false;
  }
  async size(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      return null;
    if (this.concealed(path)) {
      const stat = await this.hiddenStat(path);
      return stat?.type === "file" ? stat.size : null;
    }
    const file = this.file(path);
    return file ? file.stat.size : null;
  }
  private async collectHidden(
    snapshot: Map<string, { mtimeMs: number; size: number }>
  ) {
    const adapter = this.app.vault.adapter;
    if (!adapter?.list || !adapter.stat) return;
    const addFile = async (path: string) => {
      let normalized: string;
      try {
        normalized = normalizeSyncPath(path).path;
      } catch {
        return;
      }
      if (!this.concealed(normalized) || this.ignored(normalized)) return;
      const stat = await adapter.stat(normalized);
      if (stat?.type === "file")
        snapshot.set(normalized, { mtimeMs: stat.mtime, size: stat.size });
    };
    const walk = async (dir: string, depth: number) => {
      if (depth > 32) return;
      let listed: { files: string[]; folders: string[] };
      try {
        listed = await adapter.list(dir);
      } catch {
        return;
      }
      for (const file of listed.files ?? []) await addFile(file);
      for (const folder of listed.folders ?? []) await walk(folder, depth + 1);
    };
    let root: { files: string[]; folders: string[] } = {
      files: [],
      folders: [],
    };
    try {
      root = await adapter.list("");
    } catch {}
    for (const file of root.files ?? []) {
      const base = file.split("/").pop() ?? "";
      if (base.startsWith(".")) await addFile(file);
    }
    const configDir = this.app.vault.configDir.replace(/^\/+|\/+$/g, "");
    if (configDir) await walk(configDir, 0);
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
      const next = new Map<string, { mtimeMs: number; size: number }>();
      await this.collectHidden(next);
      const previous = this.hiddenSnapshot;
      this.hiddenSnapshot = next;
      if (!previous || !notify) return;
      for (const [path, stat] of next) {
        const old = previous.get(path);
        if (!old) notify(path, true, undefined, stat.size);
        else if (old.mtimeMs !== stat.mtimeMs || old.size !== stat.size)
          notify(path, false, undefined, stat.size);
      }
      for (const path of previous.keys())
        if (!next.has(path)) notify(path, true);
    };
    this.hiddenScanChain = this.hiddenScanChain.catch(() => {}).then(run);
    return this.hiddenScanChain;
  }
  async refreshHidden() {
    await this.scanHidden(this.hiddenNotify);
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
      this.ignored(p) || (size !== undefined && this.exceedsLimit(size, p));
    const send = (
      p: string,
      structural: boolean,
      old?: string,
      size?: number
    ) => {
      if (this.isolationPersistFailed || this.isolationIntegrityFailed) return;
      if (!outOfScope(p, size))
        notify(
          normalizeSyncPath(p).path,
          structural,
          old && !outOfScope(old, size)
            ? normalizeSyncPath(old).path
            : undefined
        );
      else if (old && !outOfScope(old, size))
        notify(normalizeSyncPath(old).path, true);
    };
    this.hiddenNotify = notify;
    plugin.registerDomEvent(window, "focus", () => {
      void this.refreshHidden();
    });
    plugin.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") void this.refreshHidden();
    });
    void this.scanHidden();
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
    const listed = this.app.vault
      .getFiles()
      .filter((f) => !this.ignored(f.path) && !this.concealed(f.path))
      .map((f) => ({
        path: normalizeSyncPath(f.path).path,
        mtimeMs: f.stat.mtime,
        size: f.stat.size,
      }));
    for (const [path, stat] of this.hiddenSnapshot ?? [])
      if (!this.ignored(path)) listed.push({ path, ...stat });
    return listed;
  }
  private file(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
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
      await this.scanHidden();
    } catch (err) {
      this.isolations = snapshot;
      await this.persistIsolations().catch(() => {});
      throw err;
    }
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
  async read(path: string) {
    if (this.ignored(path) || normalizeSyncPath(path).path !== path)
      throw new Error("Protected local path");
    if (this.concealed(path)) {
      const before = await this.hiddenStat(path);
      if (before?.type !== "file") return null;
      const data = new Uint8Array(
        await this.app.vault.adapter.readBinary(path)
      );
      const after = await this.hiddenStat(path);
      if (!after || after.mtime !== before.mtime || after.size !== before.size)
        throw new Error("Local file changed");
      return { data, mtimeMs: before.mtime };
    }
    const file = this.file(path);
    if (!file) return null;
    const mtimeMs = file.stat.mtime;
    const data = new Uint8Array(await this.app.vault.readBinary(file));
    if (file.stat.mtime !== mtimeMs || file.path.normalize("NFC") !== path)
      throw new Error("Local file changed");
    return { data, mtimeMs };
  }
  private async folders(path: string) {
    const parts = path.split("/");
    parts.pop();
    let dir = "";
    for (const p of parts) {
      dir = dir ? `${dir}/${p}` : p;
      if (this.concealed(path)) {
        if (!(await this.hiddenStat(dir)))
          await this.app.vault.adapter.mkdir(dir);
      } else if (!this.app.vault.getAbstractFileByPath(dir))
        await this.app.vault.createFolder(dir);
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
    const exists = async (p: string) =>
      (await this.hiddenStat(p))?.type === "file";
    if (op.kind !== "delete") {
      await this.prepareTarget(target);
      await this.folders(target);
    }
    const current = op.kind === "put" ? await this.read(path) : null;
    const digest = current ? await sha256(current.data) : null;
    guard?.();
    if (op.kind === "put" && expected !== undefined && expected !== digest)
      throw new Error("Local file changed");
    if (op.kind === "delete") {
      if (await exists(path)) await adapter.remove(path);
      await this.scanHidden();
      return;
    }
    if (op.kind === "rename") {
      if (!(await exists(path))) throw new Error("Missing rename source");
      if (
        (await exists(target)) &&
        path.toLowerCase() === target.toLowerCase() &&
        path !== target
      ) {
        const temp = `${path}.__wugan_case_tmp__`;
        await adapter.rename(path, temp);
        try {
          await adapter.rename(temp, target);
        } catch (err) {
          await adapter.rename(temp, path).catch(() => {});
          throw err;
        }
      } else {
        if (await exists(target)) throw new Error("Rename collision");
        await adapter.rename(path, target);
      }
      await this.scanHidden();
      return;
    }
    if (!content) throw new Error("Missing content");
    guard?.();
    const options = { mtime: op.mtimeMs };
    await adapter.writeBinary(target, content.slice().buffer, options);
    await this.scanHidden();
  }
  async apply(op: Op, content?: Bytes, expected?: string | null) {
    const { vault, workspace } = this.app;
    const path = op.kind === "rename" ? op.from : op.path;
    const target = op.kind === "rename" ? op.to : path;
    const guard = () => {
      const active = (workspace.getActiveFile()?.path ?? "").normalize("NFC");
      this.guard.check([path, target].includes(active));
    };
    guard();
    if (this.ignored(target)) throw new Error("Protected local path");
    if (
      this.concealed(target) ||
      (op.kind === "rename" && this.concealed(path))
    ) {
      await this.applyHidden(op, path, target, content, expected, guard);
      return;
    }
    if (op.kind !== "delete") {
      await this.prepareTarget(target);
      await this.folders(target);
    }
    const current = await this.read(path);
    const file = this.file(path);
    const digest = current ? await sha256(current.data) : null;
    guard();
    if (
      file?.stat.mtime !== current?.mtimeMs ||
      (expected !== undefined && expected !== digest)
    )
      throw new Error("Local file changed");
    if (op.kind === "delete") {
      if (file) await this.app.fileManager.trashFile(file);
      return;
    }
    if (op.kind === "rename") {
      if (!file) throw new Error("Missing rename source");
      const steps = renameSteps(path, target);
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
          await vault.rename(file, path);
        throw e;
      }
      return;
    }
    if (!content) throw new Error("Missing content");
    const options = { mtime: op.mtimeMs };
    if (!file) await vault.createBinary(path, content.slice().buffer, options);
    else if (path.toLowerCase().endsWith(".md") && current) {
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
    } else await vault.modifyBinary(file, content.slice().buffer, options);
  }
}
