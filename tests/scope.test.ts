import { expect, test } from "vitest";
import { createScopePolicy } from "../src/core/scope";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";

type Policy = ReturnType<typeof createScopePolicy>;

function scopedDisk(files: Map<string, string>, initial: Policy) {
  let policy = initial;
  const writes: string[] = [];
  const disk = {
    list: () =>
      [...files]
        .filter(([path]) => !policy.ignored(path))
        .map(([path, text]) => ({
          path,
          size: utf8(text).length,
          mtimeMs: 1,
        })),
    async read(path: string) {
      if (policy.ignored(path)) return null;
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(
      op: Parameters<SyncEngine["disk"]["apply"]>[0],
      content?: Uint8Array
    ) {
      writes.push(op.kind === "rename" ? `${op.from}->${op.to}` : op.path);
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        files.set(op.path, new TextDecoder().decode(content));
      } else if (op.kind === "delete") files.delete(op.path);
      else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
    ignored: (path: string) => policy.ignored(path),
    exceedsLimit: (size: number, path?: string) =>
      policy.exceedsLimit(size, path),
  };
  return {
    disk,
    writes,
    files,
    setPolicy(next: Policy) {
      policy = next;
    },
  };
}

test("scope policy combines fixed ignores, user prefixes/suffixes, obsidian whitelist and limits", () => {
  const defaults = createScopePolicy();
  expect(defaults.ignored(".git/config")).toBe(true);
  expect(defaults.ignored(".trash/old.md")).toBe(true);
  expect(defaults.ignored("notes/.DS_Store")).toBe(true);
  expect(defaults.ignored("notes/~$draft.md")).toBe(true);
  expect(defaults.ignored("notes/draft.tmp")).toBe(true);
  expect(defaults.ignored(".obsidian/plugins/wugan-sync/data.json")).toBe(true);
  expect(defaults.ignored(".obsidian/workspace.json")).toBe(true);
  expect(defaults.ignored("notes/ok.md")).toBe(false);

  const custom = createScopePolicy({
    ignorePrefixes: ["/Archive/", "build\\cache"],
    ignoreSuffixes: [".BAK"],
  });
  expect(custom.ignored("archive/old.md")).toBe(true);
  expect(custom.ignored("Archive/sub/old.md")).toBe(true);
  expect(custom.ignored("archive-2/old.md")).toBe(false);
  expect(custom.ignored("build/cache/a.md")).toBe(true);
  expect(custom.ignored("notes/today.Bak")).toBe(true);
  expect(custom.ignored("notes/today.md")).toBe(false);

  const whitelist = createScopePolicy({ syncObsidianConfig: true });
  for (const path of [
    ".obsidian/app.json",
    ".obsidian/appearance.json",
    ".obsidian/hotkeys.json",
    ".obsidian/community-plugins.json",
    ".obsidian/core-plugins.json",
    ".obsidian/snippets/a.css",
    ".obsidian/themes/night/theme.css",
  ])
    expect(whitelist.ignored(path)).toBe(false);
  for (const path of [
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".obsidian/plugins/wugan-sync/data.json",
    ".obsidian/plugins/other/data.json",
    ".obsidian/community-plugins.json.bak",
  ])
    expect(whitelist.ignored(path)).toBe(true);

  const desktop = createScopePolicy({ maxFileSizeMb: 1 });
  expect(desktop.exceedsLimit(1024 * 1024, "a.bin")).toBe(false);
  expect(desktop.exceedsLimit(1024 * 1024 + 1, "a.bin")).toBe(true);

  const mobile = createScopePolicy({
    mobile: true,
    maxFileSizeMb: 100,
    mobileMaxTextKb: 16,
    mobileMaxAttachmentMb: 1,
  });
  expect(mobile.exceedsLimit(16 * 1024, "a.md")).toBe(false);
  expect(mobile.exceedsLimit(16 * 1024 + 1, "a.md")).toBe(true);
  expect(mobile.exceedsLimit(1024 * 1024, "a.png")).toBe(false);
  expect(mobile.exceedsLimit(1024 * 1024 + 1, "a.png")).toBe(true);
  expect(mobile.exceedsLimit(2 * 1024 * 1024, "a.md")).toBe(true);
});

test("outbound scope excludes new files and never deletes already synced paths", async () => {
  const { keys, meta } = await createVault("pw");
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const files = new Map([["keep.md", "keep"]]);
  const firstScope = createScopePolicy({ maxFileSizeMb: 1 });
  const local = scopedDisk(files, firstScope);
  const state = await StateStore.open("scope-outbound");
  const engine = await SyncEngine.open(remote, state, session, local.disk);
  const cycle = new Cycle(engine, local.disk);
  await cycle.run(new AbortController().signal);
  expect([...state.files.keys()]).toEqual(["keep.md"]);

  files.set("docs/archive/old.md", "old");
  files.set("note.bak", "bak");
  files.set(".obsidian/app.json", "{}");
  files.set("huge.bin", "x".repeat(1024 * 1024 + 1));
  local.setPolicy(
    createScopePolicy({
      ignorePrefixes: ["docs/archive"],
      ignoreSuffixes: [".bak"],
      maxFileSizeMb: 1,
    })
  );
  await new Cycle(engine, local.disk).run(new AbortController().signal);
  expect([...state.files.keys()]).toEqual(["keep.md"]);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    )
  ).toHaveLength(1);

  local.setPolicy(
    createScopePolicy({
      ignorePrefixes: ["docs/archive", "keep"],
      ignoreSuffixes: [".bak"],
      maxFileSizeMb: 1,
    })
  );
  await new Cycle(engine, local.disk).run(new AbortController().signal);
  expect(state.files.has("keep.md")).toBe(true);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    )
  ).toHaveLength(1);
  state.close();
});

test("inbound scope skips disk writes and reconcileScope materializes after widening", async () => {
  const { keys, meta } = await createVault("pw");
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map<string, string>([
    ["ok.md", "ok"],
    ["big.bin", "b".repeat(1024 * 1024 + 1)],
    ["long.md", "m".repeat(16 * 1024 + 1)],
    [".obsidian/app.json", "{}"],
  ]);
  const aLocal = scopedDisk(
    filesA,
    createScopePolicy({ syncObsidianConfig: true })
  );
  const stateA = await StateStore.open("scope-inbound-a");
  const a = await SyncEngine.open(remote, stateA, session, aLocal.disk);
  await new Cycle(a, aLocal.disk).run(new AbortController().signal);
  expect(stateA.files.size).toBe(4);

  const filesB = new Map<string, string>();
  const bLocal = scopedDisk(
    filesB,
    createScopePolicy({
      mobile: true,
      mobileMaxTextKb: 16,
      mobileMaxAttachmentMb: 1,
      syncObsidianConfig: false,
    })
  );
  const stateB = await StateStore.open("scope-inbound-b");
  const b = await SyncEngine.open(remote, stateB, session, bLocal.disk);
  await new Cycle(b, bLocal.disk).run(new AbortController().signal);
  expect([...filesB.keys()]).toEqual(["ok.md"]);
  expect(bLocal.writes).toEqual(["ok.md"]);
  expect([...stateB.files.keys()].sort()).toEqual(
    [".obsidian/app.json", "big.bin", "long.md", "ok.md"].sort()
  );

  bLocal.setPolicy(
    createScopePolicy({
      mobile: true,
      mobileMaxTextKb: 32,
      mobileMaxAttachmentMb: 2,
      syncObsidianConfig: true,
    })
  );
  expect(await b.reconcileScope()).toBe(3);
  expect([...filesB.keys()].sort()).toEqual(
    [".obsidian/app.json", "big.bin", "long.md", "ok.md"].sort()
  );
  expect(filesB.get(".obsidian/app.json")).toBe("{}");
  expect(await b.reconcileScope()).toBe(0);
  stateA.close();
  stateB.close();
});
