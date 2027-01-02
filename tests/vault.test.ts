import type { App, Plugin } from "obsidian";
import { expect, test, vi } from "vitest";
import type { Op } from "../src/core/schema";
import { createScopePolicy } from "../src/core/scope";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { EditorGuard, VaultAdapter } from "../src/local/vault-adapter";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { readCommit } from "../src/sync/protocol";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

test("composition and typing block remote changes", () => {
  vi.useFakeTimers();
  try {
    const g = new EditorGuard();
    g.composition(true);
    vi.advanceTimersByTime(5000);
    expect(() => g.check(false)).toThrow();
    g.composition(false);
    vi.advanceTimersByTime(799);
    expect(() => g.check(true)).toThrow();
    vi.advanceTimersByTime(1);
    g.check(true);
  } finally {
    vi.useRealTimers();
  }
});
test("vault.process refuses intervening edits", async () => {
  const file = { path: "n.md", stat: { mtime: 1 } };
  let text = "old";
  const app = {
    workspace: { getActiveFile: () => file },
    vault: {
      configDir: ".obsidian",
      getAbstractFileByPath: () => file,
      readBinary: async () => utf8(text).buffer,
      process: async (_: unknown, fn: (s: string) => string) => {
        text = "typed";
        text = fn(text);
      },
    },
  } as unknown as App;
  const d = new VaultAdapter(app);
  expect(d.ignored(".obsidian/config")).toBe(true);
  const blob = {
    kind: "single" as const,
    blobId: "0".repeat(64),
    plainSha256: "0".repeat(64),
    plainSize: 3,
    cipherSize: 37,
  };
  await expect(
    d.apply(
      { kind: "put", blob, path: "n.md", mtimeMs: 2 },
      utf8("new"),
      await sha256(utf8("old"))
    )
  ).rejects.toThrow("changed");
  expect(text).toBe("typed");
});
test("editor guard normalizes active path and ignores non-editor input", async () => {
  vi.useFakeTimers();
  try {
    const active = { path: "e\u0301.md" };
    const file = { path: "é.md", stat: { mtime: 1 } };
    const app = {
      workspace: { getActiveFile: () => active },
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: () => file,
        readBinary: async () => utf8("old").buffer,
        on: () => ({}),
      },
    } as unknown as App;
    const d = new VaultAdapter(app);
    const handlers = new Map<string, (e: Event) => void>();
    const plugin = {
      registerDomEvent: (_: unknown, event: string, fn: (e: Event) => void) =>
        handlers.set(event, fn),
      registerEvent: () => {},
    } as unknown as Plugin;
    vi.stubGlobal("document", {});
    d.watch(plugin, () => {});
    const input = handlers.get("input");
    const beforeinput = handlers.get("beforeinput");
    const start = handlers.get("compositionstart");
    const end = handlers.get("compositionend");
    expect(handlers.has("keydown")).toBe(false);
    if (!input || !beforeinput || !start || !end)
      throw new Error("Missing handlers");
    const target = (editor: boolean) =>
      ({
        target: {
          closest: (s: string) => (editor && s === ".cm-editor" ? {} : null),
        },
      }) as unknown as Event;
    vi.setSystemTime(10_000);
    input(target(false));
    vi.setSystemTime(20_000);
    expect(() => d.guard.check(true)).not.toThrow();
    input(target(true));
    expect(() => d.guard.check(true)).toThrow("Editor busy");
    vi.setSystemTime(25_000);
    expect(() => d.guard.check(true)).not.toThrow();
    start(target(false));
    expect(() => d.guard.check(false)).not.toThrow();
    start(target(true));
    expect(() => d.guard.check(false)).toThrow("Editor busy");
    end(target(true));
    expect(() => d.guard.check(false)).not.toThrow();
    d.guard.input();
    const blob = {
      kind: "single" as const,
      blobId: "0".repeat(64),
      plainSha256: "0".repeat(64),
      plainSize: 3,
      cipherSize: 37,
    };
    await expect(
      d.apply({ kind: "put", blob, path: "é.md", mtimeMs: 2 }, utf8("new"))
    ).rejects.toThrow("Editor busy");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
function fakeVault(initial: Record<string, string>) {
  type FakeFile = {
    path: string;
    stat: { mtime: number; size: number };
    data: Bytes;
  };
  type FakeFolder = { path: string };
  const files = new Map<string, FakeFile>();
  const folders = new Set<string>();
  const ensureParents = (p: string) => {
    const parts = p.split("/");
    parts.pop();
    let dir = "";
    for (const part of parts) {
      dir = dir ? `${dir}/${part}` : part;
      folders.add(dir);
    }
  };
  const handlers = new Map<string, (file: never, old?: string) => unknown>();
  for (const [path, text] of Object.entries(initial)) {
    const data = utf8(text);
    ensureParents(path);
    files.set(path, { path, stat: { mtime: 1, size: data.length }, data });
  }
  const vault = {
    configDir: ".obsidian",
    getFiles: () => [...files.values()],
    getAbstractFileByPath: (p: string): FakeFile | FakeFolder | null =>
      files.get(p) ?? (folders.has(p) ? { path: p } : null),
    rename: async (item: FakeFile | FakeFolder, to: string) => {
      if ("stat" in item) {
        files.delete(item.path);
        ensureParents(to);
        item.path = to;
        files.set(to, item);
        return;
      }
      const from = item.path;
      item.path = to;
      folders.delete(from);
      folders.add(to);
      for (const folder of [...folders]) {
        if (folder.startsWith(`${from}/`)) {
          folders.delete(folder);
          folders.add(to + folder.slice(from.length));
        }
      }
      for (const file of [...files.values()]) {
        if (file.path.startsWith(`${from}/`)) {
          const next = to + file.path.slice(from.length);
          files.delete(file.path);
          ensureParents(next);
          file.path = next;
          files.set(next, file);
        }
      }
    },
    readBinary: async (file: FakeFile) => file.data.slice().buffer,
    createFolder: async (p: string) => {
      folders.add(p);
    },
    createBinary: async (
      p: string,
      buffer: ArrayBuffer,
      options?: { mtime?: number }
    ) => {
      const data = new Uint8Array(buffer);
      const file: FakeFile = {
        path: p,
        stat: { mtime: options?.mtime ?? 0, size: data.length },
        data,
      };
      files.set(p, file);
      return file;
    },
    modifyBinary: async (
      file: FakeFile,
      buffer: ArrayBuffer,
      options?: { mtime?: number }
    ) => {
      file.data = new Uint8Array(buffer);
      file.stat = { mtime: options?.mtime ?? 0, size: file.data.length };
    },
    process: async (
      file: FakeFile,
      fn: (text: string) => string,
      options?: { mtime?: number }
    ) => {
      const next = utf8(fn(decode(file.data)));
      file.data = next;
      file.stat = { mtime: options?.mtime ?? 0, size: next.length };
    },
    on: (event: string, cb: (file: never, old?: string) => unknown) => {
      handlers.set(event, cb);
      return {};
    },
  };
  const app = {
    vault,
    workspace: { getActiveFile: () => null },
    fileManager: {
      trashFile: async (file: FakeFile) => {
        files.delete(file.path);
      },
    },
  } as unknown as App;
  return { app, files, folders, handlers };
}
test("persisted isolation mapping protects ignored sources after restart", async () => {
  const local = fakeVault({
    "docs/private/secret.md": "secret",
    "docs/note.md": "note",
  });
  const scope = createScopePolicy({ ignorePrefixes: ["docs/private"] });
  const appId = "vault-isolation-persist";
  const hash = "0".repeat(64);
  const store1 = await StateStore.open(appId);
  const d1 = new VaultAdapter(local.app, store1);
  await d1.load();
  d1.setScope(scope);
  await d1.apply(
    {
      kind: "put",
      path: "docs",
      blob: {
        kind: "single",
        blobId: hash,
        plainSha256: hash,
        plainSize: 10,
        cipherSize: 37,
      },
      mtimeMs: 5,
    },
    utf8("remote docs")
  );
  expect((await store1.getIsolations())["docs (冲突隔离)"]).toBe("docs");
  store1.close();

  const store2 = await StateStore.open(appId);
  const d2 = new VaultAdapter(local.app, store2);
  await d2.load();
  d2.setScope(scope);
  const isolated = "docs (冲突隔离)";
  expect(d2.ignored(`${isolated}/private/secret.md`)).toBe(true);
  const listed = d2.list().map((f) => f.path);
  expect(listed).not.toContain(`${isolated}/private/secret.md`);
  await expect(d2.read(`${isolated}/private/secret.md`)).rejects.toThrow(
    "Protected local path"
  );

  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const engine = await SyncEngine.open(remote, store2, session, d2);
  await new Cycle(engine, d2).run(new AbortController().signal);
  expect(
    [...store2.files.keys()].some((p) => p.endsWith("private/secret.md"))
  ).toBe(false);
  const commits = await remote.list("wugan/commits/");
  expect(commits).toHaveLength(1);
  const obj = await remote.get(commits[0].key);
  if (!obj) throw new Error("missing commit");
  const c = await readCommit(
    session,
    new Uint8Array(obj.body),
    engine.deviceId,
    1
  );
  expect(
    c.ops.some((op) => JSON.stringify(op).includes("private/secret.md"))
  ).toBe(false);
  store2.close();
});
test("failed isolation rename rolls back persisted mapping", async () => {
  const local = fakeVault({ "docs/note.md": "note" });
  const vault = local.app.vault as unknown as {
    rename: () => Promise<void>;
  };
  vault.rename = async () => {
    throw new Error("rename failed");
  };
  const store = await StateStore.open("vault-isolation-rollback");
  const d = new VaultAdapter(local.app, store);
  await d.load();
  const hash = "0".repeat(64);
  await expect(
    d.apply(
      {
        kind: "put",
        path: "docs",
        blob: {
          kind: "single",
          blobId: hash,
          plainSha256: hash,
          plainSize: 10,
          cipherSize: 37,
        },
        mtimeMs: 5,
      },
      utf8("remote docs")
    )
  ).rejects.toThrow("rename failed");
  expect(await store.getIsolations()).toEqual({});
  expect(local.files.has("docs/note.md")).toBe(true);
  store.close();
});
test("double isolation keeps final original mapping after restart and cycles no private paths", async () => {
  const local = fakeVault({
    "docs/private/secret.md": "secret",
    "docs/note.md": "note",
  });
  const scope = createScopePolicy({ ignorePrefixes: ["docs/private"] });
  const appId = "vault-isolation-double";
  const hash = "0".repeat(64);
  const put = (path: string, text: string) => ({
    kind: "put" as const,
    path,
    blob: {
      kind: "single" as const,
      blobId: hash,
      plainSha256: hash,
      plainSize: utf8(text).length,
      cipherSize: 37,
    },
    mtimeMs: 5,
  });
  const store1 = await StateStore.open(appId);
  const d1 = new VaultAdapter(local.app, store1);
  await d1.load();
  d1.setScope(scope);
  await d1.apply(put("docs", "remote docs"), utf8("remote docs"));
  const first = "docs (冲突隔离)";
  expect((await store1.getIsolations())[first]).toBe("docs");
  await d1.apply(put(first, "remote isolated"), utf8("remote isolated"));
  const second = "docs (冲突隔离) (冲突隔离)";
  expect((await store1.getIsolations())[second]).toBe("docs");
  const privatePath = `${second}/private/secret.md`;
  expect(local.files.has(privatePath)).toBe(true);
  expect(d1.ignored(privatePath)).toBe(true);
  expect(d1.list().map((f) => f.path)).not.toContain(privatePath);
  await expect(d1.read(privatePath)).rejects.toThrow("Protected local path");
  store1.close();

  const store2 = await StateStore.open(appId);
  const d2 = new VaultAdapter(local.app, store2);
  await d2.load();
  d2.setScope(scope);
  expect(d2.ignored(privatePath)).toBe(true);
  expect(d2.list().map((f) => f.path)).not.toContain(privatePath);
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const engine = await SyncEngine.open(remote, store2, session, d2);
  await new Cycle(engine, d2).run(new AbortController().signal);
  expect(
    [...store2.files.keys()].some((p) => p.endsWith("private/secret.md"))
  ).toBe(false);
  const commits = await remote.list("wugan/commits/");
  expect(commits.length).toBeGreaterThan(0);
  let hasAllowedNote = false;
  for (const obj of commits) {
    const raw = await remote.get(obj.key);
    if (!raw) throw new Error("missing commit");
    const c = await readCommit(
      session,
      new Uint8Array(raw.body),
      engine.deviceId,
      1
    );
    expect(
      c.ops.some((op) => JSON.stringify(op).includes("private/secret.md"))
    ).toBe(false);
    if (c.ops.some((op) => op.kind === "put" && op.path.endsWith("/note.md")))
      hasAllowedNote = true;
  }
  expect(hasAllowedNote).toBe(true);
  store2.close();
});
test("folder rename moves persisted isolation mappings and blocks on persistence failure", async () => {
  const local = fakeVault({
    "docs/private/secret.md": "secret",
    "docs (冲突隔离)/note.md": "note",
  });
  const store = await StateStore.open("vault-isolation-dir-rename");
  await store.setIsolations({
    "docs (冲突隔离)": "docs/private",
    "docs (冲突隔离)/sub (冲突隔离)": "docs/private/sub",
  });
  const d = new VaultAdapter(local.app, store);
  await d.load();
  d.setScope(createScopePolicy({ ignorePrefixes: ["docs/private"] }));
  const notified: string[] = [];
  vi.stubGlobal("document", {});
  const plugin = {
    registerDomEvent: () => {},
    registerEvent: () => {},
  } as unknown as Plugin;
  d.watch(plugin, (path) => notified.push(path));
  expect(d.ignored("docs (冲突隔离)/secret.md")).toBe(true);
  const folder = local.app.vault.getAbstractFileByPath("docs (冲突隔离)");
  if (!folder) throw new Error("missing folder");
  await (
    local.app.vault as unknown as {
      rename: (f: unknown, p: string) => Promise<void>;
    }
  ).rename(folder, "moved");
  await (
    local.handlers.get("rename") as
      | ((f: unknown, old?: string) => Promise<void>)
      | undefined
  )?.(folder, "docs (冲突隔离)");
  expect(await store.getIsolations()).toEqual({
    moved: "docs/private",
    "moved/sub (冲突隔离)": "docs/private/sub",
  });
  expect(d.ignored("moved/secret.md")).toBe(true);
  expect(d.ignored("moved/sub (冲突隔离)/secret.md")).toBe(true);
  await (
    local.handlers.get("delete") as ((f: unknown) => Promise<void>) | undefined
  )?.(folder);
  expect(await store.getIsolations()).toEqual({});
  store.close();

  const failing = {
    getIsolations: async () => ({ "pack (冲突隔离)": "pack" }),
    setIsolations: async () => {
      throw new Error("disk full");
    },
  };
  const d2 = new VaultAdapter(local.app, failing);
  await d2.load();
  const notified2: string[] = [];
  d2.watch(plugin, (path) => notified2.push(path));
  const file = local.app.vault.getAbstractFileByPath("moved/note.md");
  if (!file) throw new Error("missing file");
  await (
    local.handlers.get("rename") as
      | ((f: unknown, old?: string) => Promise<void>)
      | undefined
  )?.(file, "pack (冲突隔离)");
  expect(() => d2.list()).toThrow("Isolation mapping persistence failed");
  await (
    local.handlers.get("create") as ((f: unknown) => Promise<void>) | undefined
  )?.(file);
  expect(notified2).toEqual([]);
  vi.unstubAllGlobals();
});
test("isolation persistence failure after folder rename keeps outbound blocked after restart", async () => {
  const local = fakeVault({
    "pack (冲突隔离)/private/secret.md": "secret",
    "other (冲突隔离)/note.md": "note",
  });
  const appId = "vault-isolation-failure-restart";
  const scope = createScopePolicy({ ignorePrefixes: ["pack/private"] });
  const seeded = await StateStore.open(appId);
  await seeded.setIsolations({
    "pack (冲突隔离)": "pack/private",
    "other (冲突隔离)": "other/private",
  });
  seeded.close();

  const store1 = await StateStore.open(appId);
  const failing = {
    getIsolations: () => store1.getIsolations(),
    setIsolations: async () => {
      throw new Error("disk full");
    },
  };
  const d1 = new VaultAdapter(local.app, failing);
  await d1.load();
  d1.setScope(scope);
  vi.stubGlobal("document", {});
  const plugin = {
    registerDomEvent: () => {},
    registerEvent: () => {},
  } as unknown as Plugin;
  d1.watch(plugin, () => {});
  expect(d1.list().map((f) => f.path)).not.toContain(
    "pack (冲突隔离)/private/secret.md"
  );
  const folder = local.app.vault.getAbstractFileByPath("pack (冲突隔离)");
  if (!folder) throw new Error("missing folder");
  await (
    local.app.vault as unknown as {
      rename: (f: unknown, p: string) => Promise<void>;
    }
  ).rename(folder, "moved");
  await (
    local.handlers.get("rename") as
      | ((f: unknown, old?: string) => Promise<void>)
      | undefined
  )?.(folder, "pack (冲突隔离)");
  expect(() => d1.list()).toThrow("Isolation mapping persistence failed");
  store1.close();

  const store2 = await StateStore.open(appId);
  const d2 = new VaultAdapter(local.app, store2);
  await d2.load();
  d2.setScope(scope);
  d2.watch(plugin, () => {});
  expect(() => d2.list()).toThrow("Isolation mapping persistence failed");
  const other = local.app.vault.getAbstractFileByPath("other (冲突隔离)");
  if (!other) throw new Error("missing other folder");
  await (
    local.handlers.get("delete") as ((f: unknown) => Promise<void>) | undefined
  )?.(other);
  expect(await store2.getIsolations()).toEqual({
    "pack (冲突隔离)": "pack/private",
  });
  expect(() => d2.list()).toThrow("Isolation mapping persistence failed");
  const remote = new FakeRemoteStore();
  let remoteListCalls = 0;
  const originalList = remote.list.bind(remote);
  remote.list = (key, options) => {
    remoteListCalls++;
    return originalList(key, options);
  };
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const engine = await SyncEngine.open(remote, store2, session, d2);
  await expect(
    new Cycle(engine, d2).run(new AbortController().signal)
  ).rejects.toThrow("Isolation mapping persistence failed");
  expect(remoteListCalls).toBe(0);
  expect(await remote.list("wugan/commits/")).toHaveLength(0);
  expect(
    [...store2.files.keys()].some((p) => p.endsWith("private/secret.md"))
  ).toBe(false);
  expect(local.files.has("moved/private/secret.md")).toBe(true);
  store2.close();
  vi.unstubAllGlobals();
});
test("vault adapter isolates file/folder collisions before remote writes", async () => {
  const local = fakeVault({
    notes: "local file note",
    "dir.md/inner.md": "inner",
  });
  const d = new VaultAdapter(local.app);
  const isolated: [string, string][] = [];
  const mappings: { from: string; to: string }[][] = [];
  d.onIsolation = (from, to) => isolated.push([from, to]);
  d.onIsolationPaths = (pairs) => mappings.push(pairs);
  const hash = "0".repeat(64);
  const put = (path: string, text: string) =>
    d.apply(
      {
        kind: "put",
        path,
        blob: {
          kind: "single",
          blobId: hash,
          plainSha256: hash,
          plainSize: utf8(text).length,
          cipherSize: 37,
        },
        mtimeMs: 5,
      },
      utf8(text)
    );
  expect(await d.read("dir.md")).toBeNull();
  await put("notes/a.md", "a");
  expect(isolated).toEqual([["notes", "notes (冲突隔离)"]]);
  expect(local.files.get("notes (冲突隔离)")?.data).toEqual(
    utf8("local file note")
  );
  expect(decode(local.files.get("notes/a.md")?.data ?? new Uint8Array())).toBe(
    "a"
  );
  await put("dir.md", "file at former folder");
  expect(isolated).toEqual([
    ["notes", "notes (冲突隔离)"],
    ["dir.md", "dir.md (冲突隔离)"],
  ]);
  expect(
    decode(
      local.files.get("dir.md (冲突隔离)/inner.md")?.data ?? new Uint8Array()
    )
  ).toBe("inner");
  expect(decode(local.files.get("dir.md")?.data ?? new Uint8Array())).toBe(
    "file at former folder"
  );
  expect(local.folders.has("dir.md (冲突隔离)")).toBe(true);
  expect(mappings).toEqual([
    [{ from: "notes", to: "notes (冲突隔离)" }],
    [
      {
        from: "dir.md/inner.md",
        to: "dir.md (冲突隔离)/inner.md",
      },
    ],
  ]);
});
test("three independent edits converge without dropping characters", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  async function device(id: string) {
    const notes = new Map<string, string>();
    const disk: Disk = {
      async read(p) {
        const text = notes.get(p);
        return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
      },
      async apply(op: Op, data) {
        if (op.kind === "put" && data) notes.set(op.path, decode(data));
        else if (op.kind === "delete") notes.delete(op.path);
      },
    };
    const state = await StateStore.open(id);
    const e = await SyncEngine.open(remote, state, session, disk);
    return {
      notes,
      e,
      state,
      async edit(text: string) {
        notes.set("x.md", text);
        await e.push("x.md", utf8(text), 2);
      },
    };
  }
  const a = await device("one"),
    b = await device("two"),
    c = await device("three");
  await a.edit("甲。一。乙。二。丙。");
  await b.e.pull();
  await c.e.pull();
  await a.edit("甲改。一。乙。二。丙。");
  await b.edit("甲。一。乙改。二。丙。");
  await c.edit("甲。一。乙。二。丙改。");
  for (const d of [a, b, c]) {
    await d.e.pull();
    expect(d.notes.get("x.md")).toBe("甲改。一。乙改。二。丙改。");
    expect(d.notes.size).toBe(1);
    d.state.close();
  }
});

test("isolated collisions keep ignored source paths protected", async () => {
  const local = fakeVault({
    "docs/private/secret.md": "secret",
    "docs/note.md": "note",
    "keep.md": "keep",
  });
  const d = new VaultAdapter(local.app);
  d.setScope(createScopePolicy({ ignorePrefixes: ["docs/private"] }));
  const hash = "0".repeat(64);
  await d.apply(
    {
      kind: "put",
      path: "docs",
      blob: {
        kind: "single",
        blobId: hash,
        plainSha256: hash,
        plainSize: 10,
        cipherSize: 37,
      },
      mtimeMs: 5,
    },
    utf8("remote docs")
  );
  const isolated = "docs (冲突隔离)";
  expect(local.files.has(`${isolated}/private/secret.md`)).toBe(true);
  expect(d.ignored(`${isolated}/private/secret.md`)).toBe(true);
  expect(d.ignored(`${isolated}/note.md`)).toBe(false);
  const listed = d.list().map((f) => f.path);
  expect(listed).not.toContain(`${isolated}/private/secret.md`);
  expect(listed).toContain(`${isolated}/note.md`);
  await expect(d.read(`${isolated}/private/secret.md`)).rejects.toThrow(
    "Protected local path"
  );
});

function folderVault(
  initial: Record<string, string>,
  extraFolders: string[] = [],
  hiddenOnDisk: string[] = []
) {
  type FakeFile = {
    path: string;
    stat: { mtime: number; size: number };
    data: Bytes;
  };
  type FakeFolder = { path: string; children: (FakeFile | FakeFolder)[] };
  const files = new Map<string, FakeFile>();
  const folders = new Set<string>();
  const hidden = new Set<string>(hiddenOnDisk);
  const ensureParents = (p: string) => {
    const parts = p.split("/");
    parts.pop();
    let dir = "";
    for (const part of parts) {
      dir = dir ? `${dir}/${part}` : part;
      folders.add(dir);
    }
  };
  for (const dir of extraFolders) {
    ensureParents(`${dir}/_`);
    folders.add(dir);
  }
  for (const [path, text] of Object.entries(initial)) {
    const data = utf8(text);
    ensureParents(path);
    files.set(path, { path, stat: { mtime: 1, size: data.length }, data });
  }
  for (const h of hidden) ensureParents(h);
  const folderObj = (dir: string): FakeFolder => {
    const prefix = `${dir}/`;
    const children: (FakeFile | FakeFolder)[] = [];
    for (const file of files.values()) {
      if (
        file.path.startsWith(prefix) &&
        !file.path.slice(prefix.length).includes("/")
      )
        children.push(file);
    }
    for (const sub of folders) {
      if (sub.startsWith(prefix) && !sub.slice(prefix.length).includes("/"))
        children.push({ path: sub, children: [] });
    }
    return { path: dir, children };
  };
  const trashed: string[] = [];
  const adapter = {
    list: async (dir: string) => {
      const prefix = dir ? `${dir}/` : "";
      const outFiles: string[] = [];
      const outFolders = new Set<string>();
      for (const path of [...files.keys(), ...hidden]) {
        if (dir === "" && !path.includes("/")) outFiles.push(path);
        else if (dir && path.startsWith(prefix)) {
          const rest = path.slice(prefix.length);
          if (!rest.includes("/")) outFiles.push(path);
          else outFolders.add(`${dir}/${rest.split("/")[0]}`);
        }
      }
      for (const sub of folders) {
        if (dir === "" && !sub.includes("/")) outFolders.add(sub);
        else if (dir && sub.startsWith(prefix)) {
          const rest = sub.slice(prefix.length);
          if (!rest.includes("/")) outFolders.add(sub);
          else outFolders.add(`${dir}/${rest.split("/")[0]}`);
        }
      }
      return { files: outFiles, folders: [...outFolders] };
    },
    stat: async (p: string) => {
      const f = files.get(p);
      if (f)
        return {
          type: "file",
          mtime: f.stat.mtime,
          ctime: 0,
          size: f.stat.size,
        };
      if (hidden.has(p)) return { type: "file", mtime: 1, ctime: 0, size: 1 };
      if (p === "" || folders.has(p))
        return { type: "folder", mtime: 0, ctime: 0, size: 0 };
      return null;
    },
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    getFiles: () => [...files.values()],
    getAbstractFileByPath: (p: string): FakeFile | FakeFolder | null =>
      files.get(p) ?? (folders.has(p) ? folderObj(p) : null),
    rename: async (item: FakeFile | FakeFolder, to: string) => {
      if ("stat" in item) {
        files.delete(item.path);
        ensureParents(to);
        item.path = to;
        files.set(to, item);
      }
    },
    readBinary: async (file: FakeFile) => file.data.slice().buffer,
    createFolder: async (p: string) => {
      folders.add(p);
    },
    createBinary: async (
      p: string,
      buffer: ArrayBuffer,
      options?: { mtime?: number }
    ) => {
      const data = new Uint8Array(buffer);
      ensureParents(p);
      const file: FakeFile = {
        path: p,
        stat: { mtime: options?.mtime ?? 0, size: data.length },
        data,
      };
      files.set(p, file);
      return file;
    },
    modifyBinary: async (
      file: FakeFile,
      buffer: ArrayBuffer,
      options?: { mtime?: number }
    ) => {
      file.data = new Uint8Array(buffer);
      file.stat = { mtime: options?.mtime ?? 0, size: file.data.length };
    },
    process: async (
      file: FakeFile,
      fn: (text: string) => string,
      options?: { mtime?: number }
    ) => {
      const next = utf8(fn(decode(file.data)));
      file.data = next;
      file.stat = { mtime: options?.mtime ?? 0, size: next.length };
    },
    on: () => ({}),
  };
  const app = {
    vault,
    workspace: { getActiveFile: () => null },
    fileManager: {
      trashFile: async (item: FakeFile | FakeFolder) => {
        trashed.push(item.path);
        if ("stat" in item) files.delete(item.path);
        else folders.delete(item.path);
      },
    },
  } as unknown as App;
  return { app, files, folders, hidden, trashed };
}

test("delete and rename prune empty parent folders while preserving non-empty, hidden, ignored and unrelated folders", async () => {
  const local = folderVault(
    {
      "a/b/c.md": "nested",
      "keep/sub/only.md": "only",
      "keep/stay.md": "stay",
      "with-hidden/note.md": "note",
      "old/deep/move.md": "move",
      "dir/sub/case.md": "case",
      "private/allowed.md": "allowed",
    },
    ["standalone-empty"],
    ["with-hidden/.gitkeep"]
  );
  const d = new VaultAdapter(local.app);
  d.setScope(
    createScopePolicy({
      ignorePrefixes: ["private"],
      allowPaths: ["private/allowed.md"],
    })
  );
  await d.scanHidden();

  await d.apply({ kind: "delete", path: "a/b/c.md" });
  expect(local.files.has("a/b/c.md")).toBe(false);
  expect(local.folders.has("a/b")).toBe(false);
  expect(local.folders.has("a")).toBe(false);
  expect(local.folders.has("standalone-empty")).toBe(true);

  await d.apply({ kind: "delete", path: "keep/sub/only.md" });
  expect(local.folders.has("keep/sub")).toBe(false);
  expect(local.folders.has("keep")).toBe(true);

  await d.apply({ kind: "delete", path: "with-hidden/note.md" });
  expect(local.files.has("with-hidden/note.md")).toBe(false);
  expect(local.folders.has("with-hidden")).toBe(true);

  await d.apply({
    kind: "rename",
    from: "old/deep/move.md",
    to: "moved/move.md",
  });
  expect(local.files.has("moved/move.md")).toBe(true);
  expect(local.folders.has("old/deep")).toBe(false);
  expect(local.folders.has("old")).toBe(false);

  await d.apply({
    kind: "rename",
    from: "dir/sub/case.md",
    to: "Dir/case.md",
  });
  expect(local.files.has("Dir/case.md")).toBe(true);
  expect(local.folders.has("dir/sub")).toBe(false);
  expect(local.folders.has("dir")).toBe(true);

  await d.apply({ kind: "delete", path: "private/allowed.md" });
  expect(local.files.has("private/allowed.md")).toBe(false);
  expect(local.folders.has("private")).toBe(true);
});

test("folder prune failure does not fail delete and isolated folders are never pruned", async () => {
  const local = folderVault({
    "faildir/a.md": "a",
    "docs (冲突隔离)/sub/note.md": "note",
  });
  const store = await StateStore.open("vault-prune-safety");
  await store.setIsolations({ "docs (冲突隔离)": "docs" });
  const d = new VaultAdapter(local.app, store);
  await d.load();
  await d.scanHidden();

  const origTrash = local.app.fileManager.trashFile;
  local.app.fileManager.trashFile = async (item) => {
    if (item.path === "faildir") throw new Error("EPERM");
    return origTrash(item);
  };
  await expect(
    d.apply({ kind: "delete", path: "faildir/a.md" })
  ).resolves.toBeUndefined();
  expect(local.files.has("faildir/a.md")).toBe(false);
  expect(local.folders.has("faildir")).toBe(true);

  await d.apply({ kind: "delete", path: "docs (冲突隔离)/sub/note.md" });
  expect(local.files.has("docs (冲突隔离)/sub/note.md")).toBe(false);
  expect(local.folders.has("docs (冲突隔离)/sub")).toBe(true);
  expect(local.folders.has("docs (冲突隔离)")).toBe(true);
  store.close();
});

test("deleting a folder on device A removes its files and empty folders on device B", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const signal = () => new AbortController().signal;

  const vaultA = folderVault({
    "project/sub/one.md": "one",
    "project/two.md": "two",
    "keep.md": "keep",
  });
  const vaultB = folderVault({}, ["local-empty"]);
  const storeA = await StateStore.open("prune-sync-a");
  const storeB = await StateStore.open("prune-sync-b");
  const diskA = new VaultAdapter(vaultA.app, storeA);
  const diskB = new VaultAdapter(vaultB.app, storeB);
  await diskA.scanHidden();
  await diskB.scanHidden();
  const engineA = await SyncEngine.open(remote, storeA, session, diskA);
  const engineB = await SyncEngine.open(remote, storeB, session, diskB);
  const cycleA = new Cycle(engineA, diskA);
  const cycleB = new Cycle(engineB, diskB);

  await cycleA.run(signal());
  await cycleB.run(signal());
  expect(vaultB.files.has("project/sub/one.md")).toBe(true);
  expect(vaultB.folders.has("project/sub")).toBe(true);
  expect(vaultB.folders.has("project")).toBe(true);

  vaultA.files.delete("project/sub/one.md");
  vaultA.files.delete("project/two.md");
  vaultA.folders.delete("project/sub");
  vaultA.folders.delete("project");
  cycleA.notify("project/sub/one.md");
  cycleA.notify("project/two.md");

  expect((await cycleA.run(signal())).pushed).toBe(2);
  const syncedB = await cycleB.run(signal());
  expect(syncedB.pulled).toBe(2);
  expect(syncedB.pushed).toBe(0);
  expect(vaultB.files.has("project/sub/one.md")).toBe(false);
  expect(vaultB.files.has("project/two.md")).toBe(false);
  expect(vaultB.folders.has("project/sub")).toBe(false);
  expect(vaultB.folders.has("project")).toBe(false);
  expect(vaultB.folders.has("local-empty")).toBe(true);
  expect(vaultB.files.has("keep.md")).toBe(true);
  expect((await cycleB.run(signal())).pushed).toBe(0);
  storeA.close();
  storeB.close();
});
