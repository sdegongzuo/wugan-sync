import type { App } from "obsidian";
import { expect, test } from "vitest";
import { createScopePolicy } from "../src/core/scope";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { VaultAdapter } from "../src/local/vault-adapter";

function lowLevelApp(initial: Record<string, string>) {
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
      configDir: ".obsidian",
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
