import type { App } from "obsidian";
import { expect, test } from "vitest";
import { createScopePolicy } from "../src/core/scope";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { VaultAdapter } from "../src/local/vault-adapter";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

type LowAdapter = {
  stat(path: string): Promise<{
    type: string;
    mtime: number;
    ctime: number;
    size: number;
  } | null>;
  list(dir: string): Promise<{ files: string[]; folders: string[] }>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(
    path: string,
    buffer: ArrayBuffer,
    options?: { mtime?: number }
  ): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
};
function storedText(bytes: Uint8Array | undefined) {
  return new TextDecoder().decode(bytes ?? new Uint8Array());
}
function memoryIsolations(initial: Record<string, string> = {}) {
  const saved: Record<string, string> = { ...initial };
  return {
    saved,
    store: {
      async getIsolations() {
        return { ...saved };
      },
      async setIsolations(value: Record<string, string>) {
        for (const key of Object.keys(saved)) delete saved[key];
        Object.assign(saved, value);
      },
    },
  };
}

function lowLevelApp(initial: Record<string, string>, configDir = ".obsidian") {
  type File = { data: Uint8Array; mtime: number };
  const files = new Map<string, File>();
  for (const [path, text] of Object.entries(initial)) {
    const data = utf8(text);
    files.set(path, { data, mtime: 1 });
  }
  let tick = 1;
  const adapter = {
    stat: async (path: string) => {
      const file = files.get(path);
      if (file)
        return {
          type: "file",
          mtime: file.mtime,
          ctime: 0,
          size: file.data.length,
        };
      const prefix = `${path}/`;
      if (path === "" || [...files.keys()].some((p) => p.startsWith(prefix)))
        return { type: "folder", mtime: 0, ctime: 0, size: 0 };
      return null;
    },
    list: async (dir: string) => {
      const out = { files: [] as string[], folders: [] as string[] };
      for (const path of files.keys()) {
        if (dir === "" && !path.includes("/")) out.files.push(path);
        else if (path.startsWith(`${dir}/`)) {
          const rest = path.slice(dir.length + 1);
          if (!rest.includes("/")) out.files.push(path);
        }
      }
      if (dir === "") {
        for (const path of files.keys())
          if (path.includes("/")) out.folders.push(path.split("/")[0]);
      } else {
        for (const path of files.keys()) {
          if (!path.startsWith(`${dir}/`)) continue;
          const rest = path.slice(dir.length + 1);
          if (rest.includes("/"))
            out.folders.push(`${dir}/${rest.split("/")[0]}`);
        }
      }
      out.folders = [...new Set(out.folders)];
      return out;
    },
    readBinary: async (path: string) => {
      const file = files.get(path);
      if (!file) throw new Error("missing");
      return file.data.slice().buffer;
    },
    writeBinary: async (
      path: string,
      buffer: ArrayBuffer,
      options?: { mtime?: number }
    ) => {
      files.set(path, {
        data: new Uint8Array(buffer.slice(0)),
        mtime: options?.mtime ?? ++tick,
      });
    },
    mkdir: async () => {},
    remove: async (path: string) => {
      if (!files.delete(path)) throw new Error("missing");
    },
    rename: async (from: string, to: string) => {
      const file = files.get(from);
      if (!file) throw new Error("missing");
      files.delete(from);
      files.set(to, file);
    },
  };
  const app = {
    vault: {
      configDir,
      adapter,
      getFiles: () => [],
      getAbstractFileByPath: () => null,
      on: () => ({}),
    },
    workspace: { getActiveFile: () => null },
    fileManager: {},
  } as unknown as App;
  return { app, files, touch: () => ++tick };
}

test("hidden config uses adapter channel for list, read, write, rename and delete", async () => {
  const { app, files, touch } = lowLevelApp({
    ".obsidian/app.json": "{}",
    ".obsidian/workspace.json": "{}",
    ".obsidian/plugins/wugan-sync/data.json": "secret",
    ".obsidian/snippets/theme.css": "body{}",
  });
  const disk = new VaultAdapter(app);
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  await disk.scanHidden();
  expect(
    disk
      .list()
      .map((f) => f.path)
      .sort()
  ).toEqual([".obsidian/app.json", ".obsidian/snippets/theme.css"]);
  expect(
    decode((await disk.read(".obsidian/app.json"))?.data ?? utf8(""))
  ).toBe("{}");
  const digest = await sha256(utf8("{}"));
  await disk.apply(
    { kind: "put", blob: {} as never, path: ".obsidian/app.json", mtimeMs: 20 },
    utf8('{"theme":"dark"}'),
    digest
  );
  expect(
    decode((await disk.read(".obsidian/app.json"))?.data ?? utf8(""))
  ).toContain("dark");
  expect(files.get(".obsidian/app.json")?.data).toEqual(
    utf8('{"theme":"dark"}')
  );
  await disk.apply({
    kind: "rename",
    from: ".obsidian/app.json",
    to: ".obsidian/appearance.json",
    baseBlob: null as never,
  });
  expect(files.has(".obsidian/app.json")).toBe(false);
  expect(
    decode((await disk.read(".obsidian/appearance.json"))?.data ?? utf8(""))
  ).toContain("dark");
  await disk.apply({
    kind: "delete",
    path: ".obsidian/appearance.json",
    baseBlob: null as never,
  });
  expect(files.has(".obsidian/appearance.json")).toBe(false);
  expect(files.has(".obsidian/workspace.json")).toBe(true);
  expect(files.has(".obsidian/plugins/wugan-sync/data.json")).toBe(true);
  files.set(".obsidian/snippets/theme.css", {
    data: utf8("external"),
    mtime: touch(),
  });
  const events: string[] = [];
  await disk.scanHidden((path, structural) =>
    events.push(`${path}:${structural}`)
  );
  expect(events).toContain(".obsidian/snippets/theme.css:false");
  await expect(
    disk.apply(
      {
        kind: "put",
        blob: {} as never,
        path: ".obsidian/plugins/wugan-sync/data.json",
        mtimeMs: 3,
      },
      utf8("bad")
    )
  ).rejects.toThrow("Protected");
});

test("incomplete hidden scan keeps trusted snapshot and blocks list, reads and delete notifications", async () => {
  const { app, files } = lowLevelApp({
    ".obsidian/app.json": "{}",
    ".obsidian/appearance.json": '{"a":1}',
    ".obsidian/snippets/theme.css": "body{}",
  });
  const adapter = app.vault.adapter as unknown as LowAdapter;
  const disk = new VaultAdapter(app);
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  const paths = () =>
    disk
      .list()
      .map((file) => file.path)
      .sort();
  await disk.scanHidden();
  const baseline = paths();
  expect(baseline).toEqual([
    ".obsidian/app.json",
    ".obsidian/appearance.json",
    ".obsidian/snippets/theme.css",
  ]);
  const originalList = adapter.list;
  adapter.list = async (dir) => {
    if (dir === ".obsidian/snippets") throw new Error("EACCES list");
    return originalList(dir);
  };
  const events: string[] = [];
  const collect = (path: string, structural: boolean) =>
    events.push(`${path}:${structural}`);
  await expect(disk.scanHidden(collect)).rejects.toThrow("EACCES list");
  expect(events).toEqual([]);
  expect(() => disk.list()).toThrow("Hidden scan incomplete");
  const originalStat = adapter.stat;
  adapter.stat = async (path) => {
    if (path === ".obsidian/app.json") throw new Error("EACCES stat");
    return originalStat(path);
  };
  await expect(disk.read(".obsidian/app.json")).rejects.toThrow("EACCES stat");
  await expect(disk.scanHidden(collect)).rejects.toThrow("EACCES stat");
  expect(events).toEqual([]);
  expect(() => disk.list()).toThrow("Hidden scan incomplete");
  adapter.list = originalList;
  adapter.stat = originalStat;
  const recovery: string[] = [];
  await disk.scanHidden(collect);
  expect(recovery).toEqual([]);
  expect(paths()).toEqual(baseline);
  files.delete(".obsidian/appearance.json");
  await disk.scanHidden(collect);
  expect(events).toEqual([".obsidian/appearance.json:true"]);
  expect(paths()).toEqual([
    ".obsidian/app.json",
    ".obsidian/snippets/theme.css",
  ]);
});

test("hidden writes, deletes and renames enforce source version, protection and collisions", async () => {
  const { app, files } = lowLevelApp({
    ".obsidian/app.json": "{}",
    ".obsidian/appearance.json": '{"a":1}',
    ".obsidian/plugins/wugan-sync/data.json": "secret",
  });
  const disk = new VaultAdapter(app);
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  await disk.scanHidden();
  const paths = () =>
    disk
      .list()
      .map((file) => file.path)
      .sort();
  const wrong = "b".repeat(64);
  const appHash = await sha256(utf8("{}"));
  const read = (path: string) => storedText(files.get(path)?.data);
  const put = {
    kind: "put" as const,
    blob: {} as never,
    path: ".obsidian/app.json",
    mtimeMs: 10,
  };
  await expect(
    disk.apply(put, utf8('{"theme":"dark"}'), wrong)
  ).rejects.toThrow("Local file changed");
  expect(read(".obsidian/app.json")).toBe("{}");
  await expect(
    disk.apply(
      { kind: "delete", path: ".obsidian/app.json", baseBlob: null as never },
      undefined,
      wrong
    )
  ).rejects.toThrow("Local file changed");
  await expect(
    disk.apply(
      { kind: "delete", path: ".obsidian/app.json", baseBlob: null as never },
      undefined,
      null
    )
  ).rejects.toThrow("Local file changed");
  expect(paths()).toContain(".obsidian/app.json");
  await expect(
    disk.apply(
      {
        kind: "rename",
        from: ".obsidian/app.json",
        to: ".obsidian/hotkeys.json",
        baseBlob: null as never,
      },
      undefined,
      wrong
    )
  ).rejects.toThrow("Local file changed");
  expect(read(".obsidian/app.json")).toBe("{}");
  await expect(
    disk.apply(
      {
        kind: "rename",
        from: ".obsidian/app.json",
        to: ".obsidian/appearance.json",
        baseBlob: null as never,
      },
      undefined,
      appHash
    )
  ).rejects.toThrow("Rename collision");
  await expect(
    disk.apply(
      {
        kind: "rename",
        from: ".obsidian/app.json",
        to: ".obsidian/plugins/wugan-sync/data.json",
        baseBlob: null as never,
      },
      undefined,
      appHash
    )
  ).rejects.toThrow("Protected");
  await expect(
    disk.apply(
      {
        kind: "rename",
        from: ".obsidian/plugins/wugan-sync/data.json",
        to: ".obsidian/hotkeys.json",
        baseBlob: null as never,
      },
      undefined,
      await sha256(utf8("secret"))
    )
  ).rejects.toThrow("Protected");
  expect(read(".obsidian/appearance.json")).toBe('{"a":1}');
  expect(read(".obsidian/plugins/wugan-sync/data.json")).toBe("secret");
  await disk.apply(
    {
      kind: "rename",
      from: ".obsidian/app.json",
      to: ".obsidian/hotkeys.json",
      baseBlob: null as never,
    },
    undefined,
    appHash
  );
  expect(files.has(".obsidian/app.json")).toBe(false);
  expect(read(".obsidian/hotkeys.json")).toBe("{}");
  expect(paths()).toEqual([
    ".obsidian/appearance.json",
    ".obsidian/hotkeys.json",
  ]);
  const hotkeysHash = await sha256(utf8("{}"));
  await expect(
    disk.apply(
      {
        kind: "delete",
        path: ".obsidian/hotkeys.json",
        baseBlob: null as never,
      },
      undefined,
      wrong
    )
  ).rejects.toThrow("Local file changed");
  await disk.apply(
    { kind: "delete", path: ".obsidian/hotkeys.json", baseBlob: null as never },
    undefined,
    hotkeysHash
  );
  expect(files.has(".obsidian/hotkeys.json")).toBe(false);
  expect(paths()).toEqual([".obsidian/appearance.json"]);
  expect(read(".obsidian/plugins/wugan-sync/data.json")).toBe("secret");
  await expect(
    disk.apply(
      {
        kind: "delete",
        path: ".obsidian/hotkeys.json",
        baseBlob: null as never,
      },
      undefined,
      hotkeysHash
    )
  ).rejects.toThrow("Local file changed");
  await disk.apply(
    { kind: "delete", path: ".obsidian/hotkeys.json", baseBlob: null as never },
    undefined,
    null
  );
});

test("successful hidden isolation keeps its mapping when subsequent scans fail", async () => {
  const { app, files } = lowLevelApp({
    ".obsidian/snippets": "local blocker",
    ".obsidian/app.json": "{}",
  });
  const adapter = app.vault.adapter as unknown as LowAdapter;
  const { saved, store } = memoryIsolations();
  const disk = new VaultAdapter(app, store);
  await disk.load();
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  const moves: string[] = [];
  disk.onIsolation = (from, to) => moves.push(`${from} -> ${to}`);
  const originalList = adapter.list;
  adapter.list = async () => {
    throw new Error("scan unavailable");
  };
  await disk.apply(
    {
      kind: "put",
      blob: {} as never,
      path: ".obsidian/snippets/new.css",
      mtimeMs: 9,
    },
    utf8("body{}"),
    null
  );
  const isolated = ".obsidian/snippets (冲突隔离)";
  expect(saved).toEqual({ [isolated]: ".obsidian/snippets" });
  expect(moves).toEqual([`.obsidian/snippets -> ${isolated}`]);
  expect(storedText(files.get(isolated)?.data)).toBe("local blocker");
  expect(storedText(files.get(".obsidian/snippets/new.css")?.data)).toBe(
    "body{}"
  );
  adapter.list = originalList;
  await disk.refreshHidden();
  expect(disk.list().map((file) => file.path)).toContain(
    ".obsidian/snippets/new.css"
  );
  expect(disk.list().map((file) => file.path)).not.toContain(isolated);
});

test("missing or unreadable hidden isolation targets keep outbound blocked", async () => {
  const isolated = ".obsidian/snippets (冲突隔离)";
  const first = lowLevelApp({
    [isolated]: "local blocker",
    ".obsidian/app.json": "{}",
  });
  const one = memoryIsolations({ [isolated]: ".obsidian/snippets" });
  const disk = new VaultAdapter(first.app, one.store);
  await disk.load();
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  expect(() => disk.assertOutboundAllowed()).not.toThrow();
  await disk.scanHidden();
  expect(() => disk.assertOutboundAllowed()).not.toThrow();
  first.files.delete(isolated);
  const events: string[] = [];
  await expect(
    disk.scanHidden((path, structural) => events.push(`${path}:${structural}`))
  ).rejects.toThrow("Isolation target missing");
  expect(events).toEqual([]);
  expect(() => disk.list()).toThrow();
  expect(() => disk.assertOutboundAllowed()).toThrow();
  const second = lowLevelApp({
    [isolated]: "local blocker",
    ".obsidian/app.json": "{}",
  });
  const adapter = second.app.vault.adapter as unknown as LowAdapter;
  const originalStat = adapter.stat;
  const two = memoryIsolations({ [isolated]: ".obsidian/snippets" });
  const other = new VaultAdapter(second.app, two.store);
  await other.load();
  other.setScope(createScopePolicy({ syncObsidianConfig: true }));
  adapter.stat = async (path) => {
    if (path === isolated) throw new Error("EACCES isolated target");
    return originalStat(path);
  };
  await expect(other.scanHidden()).rejects.toThrow("EACCES isolated target");
  expect(() => other.assertOutboundAllowed()).toThrow();
});

test("hidden apply updates only its own path and later scan reports concurrent changes", async () => {
  const { app, files, touch } = lowLevelApp({
    ".obsidian/app.json": "{}",
    ".obsidian/appearance.json": '{"old":true}',
    ".obsidian/themes/old.css": "css",
  });
  const adapter = app.vault.adapter as unknown as LowAdapter;
  const disk = new VaultAdapter(app);
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  await disk.scanHidden();
  const originalWrite = adapter.writeBinary;
  adapter.writeBinary = async (path, buffer, options) => {
    await originalWrite(path, buffer, options);
    files.set(".obsidian/appearance.json", {
      data: utf8('{"local":true}'),
      mtime: touch(),
    });
    files.set(".obsidian/hotkeys.json", { data: utf8("{}"), mtime: touch() });
    files.delete(".obsidian/themes/old.css");
  };
  await disk.apply(
    {
      kind: "put",
      blob: {} as never,
      path: ".obsidian/app.json",
      mtimeMs: 50,
    },
    utf8('{"theme":"dark"}'),
    await sha256(utf8("{}"))
  );
  adapter.writeBinary = originalWrite;
  expect(storedText(files.get(".obsidian/app.json")?.data)).toBe(
    '{"theme":"dark"}'
  );
  const events: string[] = [];
  await disk.scanHidden((path, structural) =>
    events.push(`${path}:${structural}`)
  );
  expect(events.sort()).toEqual([
    ".obsidian/appearance.json:false",
    ".obsidian/hotkeys.json:true",
    ".obsidian/themes/old.css:true",
  ]);
  expect(
    disk
      .list()
      .map((file) => file.path)
      .sort()
  ).toEqual([
    ".obsidian/app.json",
    ".obsidian/appearance.json",
    ".obsidian/hotkeys.json",
  ]);
});

test("root dotfiles are scanned while config subtrees follow the scope policy", async () => {
  const initial = {
    ".secret.md": "root",
    ".ds_store": "junk",
    ".obsidian/app.json": "{}",
    ".obsidian/workspace.json": "{}",
    ".obsidian/snippets/theme.css": "body{}",
    ".obsidian/themes/dark.css": "dark{}",
    ".obsidian/plugins/other/data.json": "{}",
  };
  const off = lowLevelApp(initial);
  const offAdapter = off.app.vault.adapter as unknown as LowAdapter;
  const offCalls: string[] = [];
  const offList = offAdapter.list;
  offAdapter.list = async (dir) => {
    offCalls.push(dir);
    return offList(dir);
  };
  const disabled = new VaultAdapter(off.app);
  disabled.setScope(createScopePolicy({ syncObsidianConfig: false }));
  await disabled.scanHidden();
  expect(offCalls).toEqual(["", ".obsidian"]);
  expect(disabled.list().map((file) => file.path)).toEqual([".secret.md"]);
  const on = lowLevelApp(initial);
  const onAdapter = on.app.vault.adapter as unknown as LowAdapter;
  const onCalls: string[] = [];
  const onList = onAdapter.list;
  onAdapter.list = async (dir) => {
    onCalls.push(dir);
    return onList(dir);
  };
  const enabled = new VaultAdapter(on.app);
  enabled.setScope(createScopePolicy({ syncObsidianConfig: true }));
  await enabled.scanHidden();
  expect(new Set(onCalls)).toEqual(
    new Set([
      "",
      ".obsidian",
      ".obsidian/snippets",
      ".obsidian/themes",
      ".obsidian/plugins",
      ".obsidian/plugins/other",
    ])
  );
  enabled.setScope(
    createScopePolicy({
      syncObsidianConfig: true,
      configGroups: {
        desktop: [
          "app.json",
          "appearance.json",
          "hotkeys.json",
          "core-plugins.json",
          "community-plugins.json",
          "snippets",
          "themes",
        ],
        mobile: [],
      },
      ignoreSuffixes: [".md"],
      ignorePrefixes: [".obsidian/themes"],
      allowPaths: [".obsidian/themes/dark.css"],
    })
  );
  await enabled.scanHidden();
  expect(
    enabled
      .list()
      .map((file) => file.path)
      .sort()
  ).toEqual([
    ".obsidian/app.json",
    ".obsidian/snippets/theme.css",
    ".obsidian/themes/dark.css",
  ]);
});

test("plugin settings sync only by consent when plugins group is off, replay and preserve concurrent edits", async () => {
  const localPath = ".obsidian/plugins/example/data.json";
  const syncPath = ".obsidian/.platform/desktop/plugins/example/data.json";
  const a = lowLevelApp({
    [localPath]: '{"n":1}',
    ".obsidian/plugins/example/main.js": "code",
    ".obsidian/plugins/example/cache/data.json": "cache",
    ".obsidian/plugins/other/data.json": "secret",
  });
  const b = lowLevelApp({});
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const setup = async (app: App, id: string) => {
    const store = await StateStore.open(id);
    const disk = new VaultAdapter(app, store);
    const engine = await SyncEngine.open(remote, store, session, disk);
    const cycle = new Cycle(engine, disk);
    async function scope(on: boolean) {
      disk.setScope(
        createScopePolicy({
          syncObsidianConfig: true,
          configGroups: { desktop: ["app.json"], mobile: [] },
          pluginIds: { desktop: on ? ["example"] : [], mobile: [] },
        })
      );
      cycle.rescan();
      await disk.scanHidden();
      return cycle.run(signal);
    }
    return { store, disk, cycle, scope };
  };
  const left = await setup(a.app, "plugins-left");
  const right = await setup(b.app, "plugins-right");
  expect((await left.scope(false)).pushed).toBe(0);
  expect((await left.scope(true)).pushed).toBe(1);
  expect(left.disk.list().map((row) => row.path)).toEqual([syncPath]);
  await right.scope(false);
  expect(b.files.has(localPath)).toBe(false);
  await right.scope(true);
  expect(storedText(b.files.get(localPath)?.data)).toBe('{"n":1}');
  expect((await right.scope(false)).pushed).toBe(0);
  a.files.set(localPath, { data: utf8('{"n":22}'), mtime: a.touch() });
  await left.scope(true);
  await right.scope(false);
  expect(storedText(b.files.get(localPath)?.data)).toBe('{"n":1}');
  await right.scope(true);
  expect(storedText(b.files.get(localPath)?.data)).toBe('{"n":22}');
  a.files.set(localPath, { data: utf8('{"n":33}'), mtime: a.touch() });
  b.files.set(localPath, { data: utf8('{"n":44}'), mtime: b.touch() });
  await left.scope(true);
  const result = await right.scope(true);
  expect(result.conflicts.some((entry) => entry.path === syncPath)).toBe(true);
  expect(storedText(b.files.get(localPath)?.data)).toBe('{"n":44}');
  left.store.close();
  right.store.close();
});

test("default config and plugins sync shared files across platforms while keeping community plugins isolated", async () => {
  const deskA = lowLevelApp({
    ".obsidian/app.json": '{"vim":true}',
    ".obsidian/snippets/shared.css": "body{}",
    ".obsidian/community-plugins.json": '["desk-only"]',
    ".obsidian/plugins/desk-only/main.js": "desk-code",
    ".obsidian/plugins/desk-only/data.json": '{"desk":1}',
    ".obsidian/plugins/desk-only/.git/config": "ignored",
    ".obsidian/plugins/wugan-sync/data.json": "self-secret",
    ".obsidian/workspace.json": '{"win":1}',
  });
  const deskB = lowLevelApp({});
  const mobC = lowLevelApp({
    ".obsidian/community-plugins.json": '["mob-only"]',
    ".obsidian/plugins/mob-only/main.js": "mob-code",
    ".obsidian/plugins/mob-only/data.json": '{"mob":1}',
    ".obsidian/plugins/wugan-sync/data.json": "mob-secret",
    ".obsidian/workspace-mobile.json": '{"mob":1}',
  });
  const mobD = lowLevelApp({});
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const setup = async (app: App, id: string, mobile: boolean) => {
    const store = await StateStore.open(id);
    const disk = new VaultAdapter(app, store);
    disk.setScope(createScopePolicy({ mobile }));
    await disk.scanHidden();
    const engine = await SyncEngine.open(remote, store, session, disk);
    const cycle = new Cycle(engine, disk);
    return { store, disk, cycle };
  };
  const a = await setup(deskA.app, "split-desk-a", false);
  const b = await setup(deskB.app, "split-desk-b", false);
  const c = await setup(mobC.app, "split-mob-c", true);
  const d = await setup(mobD.app, "split-mob-d", true);

  await a.cycle.run(signal);
  await c.cycle.run(signal);
  await b.cycle.run(signal);
  await d.cycle.run(signal);

  expect(storedText(deskB.files.get(".obsidian/app.json")?.data)).toBe(
    '{"vim":true}'
  );
  expect(
    storedText(deskB.files.get(".obsidian/snippets/shared.css")?.data)
  ).toBe("body{}");
  expect(
    storedText(deskB.files.get(".obsidian/community-plugins.json")?.data)
  ).toBe('["desk-only"]');
  expect(
    storedText(deskB.files.get(".obsidian/plugins/desk-only/main.js")?.data)
  ).toBe("desk-code");
  expect(
    storedText(deskB.files.get(".obsidian/plugins/desk-only/data.json")?.data)
  ).toBe('{"desk":1}');
  expect(deskB.files.has(".obsidian/plugins/desk-only/.git/config")).toBe(
    false
  );
  expect(deskB.files.has(".obsidian/plugins/wugan-sync/data.json")).toBe(false);
  expect(deskB.files.has(".obsidian/workspace.json")).toBe(false);
  expect(deskB.files.has(".obsidian/plugins/mob-only/main.js")).toBe(false);

  expect(storedText(mobD.files.get(".obsidian/app.json")?.data)).toBe(
    '{"vim":true}'
  );
  expect(
    storedText(mobD.files.get(".obsidian/snippets/shared.css")?.data)
  ).toBe("body{}");
  expect(
    storedText(mobD.files.get(".obsidian/community-plugins.json")?.data)
  ).toBe('["mob-only"]');
  expect(
    storedText(mobD.files.get(".obsidian/plugins/mob-only/main.js")?.data)
  ).toBe("mob-code");
  expect(
    storedText(mobD.files.get(".obsidian/plugins/mob-only/data.json")?.data)
  ).toBe('{"mob":1}');
  expect(mobD.files.has(".obsidian/plugins/wugan-sync/data.json")).toBe(false);
  expect(mobD.files.has(".obsidian/workspace-mobile.json")).toBe(false);
  expect(mobD.files.has(".obsidian/plugins/desk-only/main.js")).toBe(false);

  expect(
    storedText(mobC.files.get(".obsidian/community-plugins.json")?.data)
  ).toBe('["mob-only"]');
  expect(mobC.files.has(".obsidian/plugins/desk-only/main.js")).toBe(false);

  // Check remote/state keys use .platform/<desktop|mobile>/
  expect(
    a.store.files.has(".obsidian/.platform/desktop/community-plugins.json")
  ).toBe(true);
  expect(
    c.store.files.has(".obsidian/.platform/mobile/community-plugins.json")
  ).toBe(true);
  expect(b.store.files.has(".obsidian/plugins/desk-only/main.js")).toBe(false);

  for (const x of [a, b, c, d]) x.store.close();
});

test("cycle catches hidden changes made by another writer during inbound apply", async () => {
  const initial = {
    ".obsidian/app.json": "base",
    ".obsidian/appearance.json": "a-base",
    ".obsidian/themes/old.css": "css",
  };
  const a = lowLevelApp(initial);
  const b = lowLevelApp(initial);
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const storeA = await StateStore.open("hidden-cycle-apply-a");
  const storeB = await StateStore.open("hidden-cycle-apply-b");
  const diskA = new VaultAdapter(a.app, storeA);
  const diskB = new VaultAdapter(b.app, storeB);
  for (const disk of [diskA, diskB]) {
    disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
    await disk.scanHidden();
  }
  const engineA = await SyncEngine.open(remote, storeA, session, diskA);
  const engineB = await SyncEngine.open(remote, storeB, session, diskB);
  const cycleA = new Cycle(engineA, diskA);
  const cycleB = new Cycle(engineB, diskB);
  const signal = () => new AbortController().signal;
  await cycleA.run(signal());
  await cycleB.run(signal());
  a.files.set(".obsidian/app.json", {
    data: utf8("remote-updated"),
    mtime: a.touch(),
  });
  const pushed = await cycleA.run(signal());
  expect(pushed.pushed).toBe(1);
  const adapterB = b.app.vault.adapter as unknown as LowAdapter;
  const originalWrite = adapterB.writeBinary;
  adapterB.writeBinary = async (path, buffer, options) => {
    await originalWrite(path, buffer, options);
    if (path !== ".obsidian/app.json") return;
    b.files.set(".obsidian/appearance.json", {
      data: utf8("a-concurrent"),
      mtime: b.touch(),
    });
    b.files.set(".obsidian/hotkeys.json", {
      data: utf8('{"hotkeys":true}'),
      mtime: b.touch(),
    });
    b.files.delete(".obsidian/themes/old.css");
  };
  const inboundB = await cycleB.run(signal());
  expect(inboundB.pulled).toBe(1);
  adapterB.writeBinary = originalWrite;
  expect(storedText(b.files.get(".obsidian/app.json")?.data)).toBe(
    "remote-updated"
  );
  expect(storedText(b.files.get(".obsidian/appearance.json")?.data)).toBe(
    "a-concurrent"
  );
  expect(b.files.has(".obsidian/hotkeys.json")).toBe(true);
  expect(b.files.has(".obsidian/themes/old.css")).toBe(false);
  const caughtEvents: string[] = [];
  await diskB.scanHidden((path, _structural, old) => {
    caughtEvents.push(path);
    cycleB.notify(path, old);
  });
  expect(caughtEvents.sort()).toEqual([
    ".obsidian/appearance.json",
    ".obsidian/hotkeys.json",
    ".obsidian/themes/old.css",
  ]);
  const caught = await cycleB.run(signal());
  expect(inboundB.pushed + caught.pushed).toBe(3);
  expect((await cycleB.run(signal())).pushed).toBe(0);
  await cycleA.run(signal());
  expect(storedText(a.files.get(".obsidian/appearance.json")?.data)).toBe(
    "a-concurrent"
  );
  expect(storedText(a.files.get(".obsidian/hotkeys.json")?.data)).toBe(
    '{"hotkeys":true}'
  );
  expect(a.files.has(".obsidian/themes/old.css")).toBe(false);
  expect(storeB.files.get(".obsidian/appearance.json")?.blob.plainSha256).toBe(
    await sha256(utf8("a-concurrent"))
  );
  expect(storeB.files.get(".obsidian/hotkeys.json")?.blob.plainSha256).toBe(
    await sha256(utf8('{"hotkeys":true}'))
  );
  expect(storeB.files.has(".obsidian/themes/old.css")).toBe(false);
  expect(storeB.files.get(".obsidian/app.json")?.blob.plainSha256).toBe(
    await sha256(utf8("remote-updated"))
  );
  storeA.close();
  storeB.close();
});

test("hidden snapshot exposes ignored concealed files for diagnostics", async () => {
  const { app, files, touch } = lowLevelApp({
    ".obsidian/app.json": "{}",
    ".obsidian/workspace.json": "{}",
    ".env": "secret",
  });
  const disk = new VaultAdapter(app);
  disk.setScope(createScopePolicy({ syncObsidianConfig: true }));
  await disk.scanHidden();
  expect(
    disk
      .hiddenFiles()
      .map((file) => file.path)
      .sort()
  ).toEqual([".env", ".obsidian/app.json", ".obsidian/workspace.json"]);
  expect(
    disk
      .list()
      .map((file) => file.path)
      .sort()
  ).toEqual([".env", ".obsidian/app.json"]);
  files.set(".obsidian/workspace.json", {
    data: utf8("changed"),
    mtime: touch(),
  });
  const events: string[] = [];
  await disk.scanHidden((path) => events.push(path));
  expect(events).toEqual([]);
  expect(disk.hiddenStatus().trusted).toBe(true);
  const adapter = app.vault.adapter as unknown as LowAdapter;
  const list = adapter.list;
  adapter.list = async () => {
    throw new Error("EACCES");
  };
  await expect(disk.refreshHidden()).rejects.toThrow("EACCES");
  expect(disk.hiddenStatus().trusted).toBe(false);
  adapter.list = list;
  await disk.refreshHidden();
  expect(disk.hiddenStatus().trusted).toBe(true);
});

test("custom configDir maps canonical sync keys to local hidden adapter", async () => {
  const { app, files } = lowLevelApp(
    {
      ".custom/app.json": "{}",
      ".custom/community-plugins.json": '["alpha"]',
      ".custom/plugins/alpha/main.js": "code",
      ".custom/plugins/alpha/data.json": '{"v":1}',
      ".custom/plugins/wugan-sync/data.json": "secret",
      ".custom/workspace.json": "{}",
      ".custom/snippets/a.css": "body{}",
    },
    ".custom"
  );
  const disk = new VaultAdapter(app);
  disk.setScope(
    createScopePolicy({ configDir: ".custom", syncObsidianConfig: true })
  );
  await disk.scanHidden();
  expect(
    disk
      .list()
      .map((file) => file.path)
      .sort()
  ).toEqual([
    ".obsidian/.platform/desktop/community-plugins.json",
    ".obsidian/.platform/desktop/plugins/alpha/data.json",
    ".obsidian/.platform/desktop/plugins/alpha/main.js",
    ".obsidian/app.json",
    ".obsidian/snippets/a.css",
  ]);
  expect(storedText((await disk.read(".obsidian/app.json"))?.data)).toBe("{}");
  expect(
    storedText(
      (await disk.read(".obsidian/.platform/desktop/plugins/alpha/main.js"))
        ?.data
    )
  ).toBe("code");
  await disk.apply(
    {
      kind: "put",
      blob: {} as never,
      path: ".obsidian/app.json",
      mtimeMs: 20,
    },
    utf8('{"theme":"dark"}'),
    await sha256(utf8("{}"))
  );
  expect(storedText(files.get(".custom/app.json")?.data)).toBe(
    '{"theme":"dark"}'
  );
  expect(files.has(".obsidian/app.json")).toBe(false);
  await disk.apply(
    {
      kind: "put",
      blob: {} as never,
      path: ".obsidian/.platform/desktop/plugins/alpha/main.js",
      mtimeMs: 21,
    },
    utf8("code-2"),
    await sha256(utf8("code"))
  );
  expect(storedText(files.get(".custom/plugins/alpha/main.js")?.data)).toBe(
    "code-2"
  );
  await expect(
    disk.apply(
      {
        kind: "put",
        blob: {} as never,
        path: ".obsidian/.platform/mobile/plugins/alpha/main.js",
        mtimeMs: 22,
      },
      utf8("mobile")
    )
  ).rejects.toThrow("Protected");
  expect(files.has(".custom/plugins/wugan-sync/data.json")).toBe(true);
  expect(files.has(".custom/workspace.json")).toBe(true);
});

test("custom desktop config stays out of disabled mobile and shares only common config when enabled", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const expectedDesktop = [
    ".obsidian/.platform/desktop/community-plugins.json",
    ".obsidian/.platform/desktop/plugins/alpha/data.json",
    ".obsidian/.platform/desktop/plugins/alpha/main.js",
    ".obsidian/.platform/desktop/plugins/beta/data.json",
    ".obsidian/app.json",
    ".obsidian/snippets/a.css",
  ].sort();
  const desktop = lowLevelApp(
    {
      ".custom/app.json": '{"base":"d1"}',
      ".custom/community-plugins.json": '["alpha","beta"]',
      ".custom/plugins/alpha/main.js": "alpha-code",
      ".custom/plugins/alpha/data.json": '{"v":1}',
      ".custom/plugins/beta/data.json": '{"v":2}',
      ".custom/snippets/a.css": "body{}",
      ".custom/workspace.json": "{}",
      ".custom/plugins/wugan-sync/data.json": "secret",
    },
    ".custom"
  );
  const diskD = new VaultAdapter(desktop.app);
  diskD.setScope(
    createScopePolicy({ configDir: ".custom", syncObsidianConfig: true })
  );
  await diskD.scanHidden();
  const stateD = await StateStore.open(`cfg-d-${crypto.randomUUID()}`);
  const engineD = await SyncEngine.open(remote, stateD, session, diskD);
  await new Cycle(engineD, diskD).run(new AbortController().signal);
  expect([...stateD.files.keys()].sort()).toEqual(expectedDesktop);

  const mobileOff = lowLevelApp({}, ".obsidian");
  const diskM0 = new VaultAdapter(mobileOff.app);
  diskM0.setScope(
    createScopePolicy({ mobile: true, syncObsidianConfig: false })
  );
  await diskM0.scanHidden();
  const stateM0 = await StateStore.open(`cfg-m0-${crypto.randomUUID()}`);
  const engineM0 = await SyncEngine.open(remote, stateM0, session, diskM0);
  await new Cycle(engineM0, diskM0).run(new AbortController().signal);
  expect(mobileOff.files.size).toBe(0);
  expect(diskM0.list()).toEqual([]);

  const mobileOn = lowLevelApp({}, ".obsidian");
  const diskM1 = new VaultAdapter(mobileOn.app);
  diskM1.setScope(
    createScopePolicy({ mobile: true, syncObsidianConfig: true })
  );
  await diskM1.scanHidden();
  const stateM1 = await StateStore.open(`cfg-m1-${crypto.randomUUID()}`);
  const engineM1 = await SyncEngine.open(remote, stateM1, session, diskM1);
  await new Cycle(engineM1, diskM1).run(new AbortController().signal);
  expect([...mobileOn.files.keys()].sort()).toEqual([
    ".obsidian/app.json",
    ".obsidian/snippets/a.css",
  ]);
  expect(storedText(mobileOn.files.get(".obsidian/app.json")?.data)).toBe(
    '{"base":"d1"}'
  );

  mobileOn.files.set(".obsidian/app.json", {
    data: utf8('{"base":"m1"}'),
    mtime: mobileOn.touch(),
  });
  mobileOn.files.set(".obsidian/community-plugins.json", {
    data: utf8('["mobile-only"]'),
    mtime: mobileOn.touch(),
  });
  mobileOn.files.set(".obsidian/plugins/beta/main.js", {
    data: utf8("mobile-code"),
    mtime: mobileOn.touch(),
  });
  await diskM1.scanHidden();
  await new Cycle(engineM1, diskM1).run(new AbortController().signal);
  await new Cycle(engineD, diskD).run(new AbortController().signal);
  expect(storedText(desktop.files.get(".custom/app.json")?.data)).toBe(
    '{"base":"m1"}'
  );
  expect(
    storedText(desktop.files.get(".custom/community-plugins.json")?.data)
  ).toBe('["alpha","beta"]');
  expect(desktop.files.has(".custom/plugins/beta/main.js")).toBe(false);
  expect(
    [...desktop.files.keys()].some((path) => path.includes(".platform"))
  ).toBe(false);
  stateD.close();
  stateM0.close();
  stateM1.close();
});
