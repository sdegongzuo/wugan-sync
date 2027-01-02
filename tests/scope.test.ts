import { expect, test } from "vitest";
import { createScopePolicy } from "../src/core/scope";
import { sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

type Policy = ReturnType<typeof createScopePolicy>;

test("exact exceptions preserve sibling filters, protected paths and size caps", () => {
  const policy = createScopePolicy({
    ignorePrefixes: ["archive"],
    ignoreSuffixes: [".log"],
    allowPaths: [
      "Archive/one.log",
      ".git/a",
      ".obsidian/plugins/wugan-sync/data.json",
      "x.tmp",
    ],
    maxFileSizeMb: 1,
  });
  expect(policy.rule("archive/one.log")).toBeUndefined();
  expect(policy.ignored("archive/ONE.log")).toBe(false);
  expect(policy.ignored("archive/two.log")).toBe(true);
  expect(policy.rule("archive/two.log")).toContain("archive");
  expect(policy.rule("two.log")).toContain(".log");
  expect(policy.exceedsLimit(2 * 1024 * 1024, "archive/one.log")).toBe(true);
  for (const path of [
    ".git/a",
    ".obsidian/plugins/wugan-sync/data.json",
    "x.tmp",
  ]) {
    expect(policy.protectedPath(path)).toBe(true);
    expect(policy.ignored(path)).toBe(true);
  }
});

function scopedDisk(files: Map<string, string>, initial: Policy) {
  let policy = initial;
  const writes: string[] = [];
  const reads: string[] = [];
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
      reads.push(path);
      if (policy.ignored(path)) throw new Error(`read excluded ${path}`);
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
    size: (path: string) => {
      const text = files.get(path);
      return text === undefined ? null : utf8(text).length;
    },
  };
  return {
    disk,
    writes,
    reads,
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
    ".obsidian/core-plugins.json",
    ".obsidian/snippets/a.css",
    ".obsidian/themes/night/theme.css",
    ".obsidian/.platform/desktop/community-plugins.json",
    ".obsidian/.platform/desktop/plugins/other/data.json",
    ".obsidian/.platform/desktop/plugins/other/main.js",
    ".obsidian/.platform/desktop/plugins/other/manifest.json",
  ])
    expect(whitelist.ignored(path)).toBe(false);
  for (const path of [
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".obsidian/community-plugins.json",
    ".obsidian/plugins/wugan-sync/data.json",
    ".obsidian/plugins/other/data.json",
    ".obsidian/.platform/desktop/plugins/wugan-sync/data.json",
    ".obsidian/.platform/desktop/plugins/other/.git/config",
    ".obsidian/.platform/desktop/plugins/other/.hotreload",
    ".obsidian/.platform/mobile/community-plugins.json",
    ".obsidian/.platform/mobile/plugins/other/data.json",
    ".obsidian/community-plugins.json.bak",
  ])
    expect(whitelist.ignored(path)).toBe(true);
  expect(whitelist.toSyncPath(".obsidian/community-plugins.json")).toBe(
    ".obsidian/.platform/desktop/community-plugins.json"
  );
  expect(whitelist.toSyncPath(".obsidian/plugins/other/main.js")).toBe(
    ".obsidian/.platform/desktop/plugins/other/main.js"
  );
  expect(
    whitelist.toLocalPath(".obsidian/.platform/desktop/plugins/other/main.js")
  ).toBe(".obsidian/plugins/other/main.js");
  const mobileWhitelist = createScopePolicy({
    syncObsidianConfig: true,
    mobile: true,
  });
  expect(mobileWhitelist.toSyncPath(".obsidian/plugins/other/main.js")).toBe(
    ".obsidian/.platform/mobile/plugins/other/main.js"
  );
  expect(
    mobileWhitelist.ignored(".obsidian/.platform/desktop/plugins/other/main.js")
  ).toBe(true);
  expect(
    mobileWhitelist.ignored(".obsidian/.platform/mobile/plugins/other/main.js")
  ).toBe(false);
  expect(createScopePolicy().ignored(".obsidian/app.json")).toBe(false);
  expect(
    createScopePolicy({ syncObsidianConfig: false }).ignored(
      ".obsidian/app.json"
    )
  ).toBe(true);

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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
      syncObsidianConfig: false,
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
      syncObsidianConfig: false,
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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

test("platform config choices keep plugin code, workspace, self and other platform isolated when plugins group is off", () => {
  const root = ".obsidian-mobile";
  const options = {
    configDir: root,
    syncObsidianConfig: true,
    configGroups: {
      desktop: ["app.json" as const],
      mobile: ["themes" as const],
    },
    pluginIds: {
      desktop: ["Example", "wugan-sync", "../other", "bad/foo"],
      mobile: [],
    },
    allowPaths: [`${root}/snippets/allowed.css`].map((p) => p),
  };
  const desktop = createScopePolicy(options);
  const mobile = createScopePolicy({ ...options, mobile: true });
  for (const relative of [
    "app.json",
    ".platform/desktop/plugins/example/data.json",
  ]) {
    const local = `${root}/${relative}`;
    const path = desktop.toSyncPath(local);
    expect(path.startsWith(".obsidian/")).toBe(true);
    expect(desktop.ignored(path)).toBe(false);
    expect(mobile.ignored(path)).toBe(true);
    expect(
      createScopePolicy({ ...options, syncObsidianConfig: false }).ignored(path)
    ).toBe(true);
  }
  const theme = mobile.toSyncPath(`${root}/themes/a/theme.css`);
  expect(mobile.ignored(theme)).toBe(false);
  expect(
    desktop.ignored(desktop.toSyncPath(`${root}/themes/a/theme.css`))
  ).toBe(true);
  for (const p of [
    "community-plugins.json",
    "plugins/wugan-sync/data.json",
    ".platform/desktop/plugins/wugan-sync/data.json",
    ".platform/desktop/plugins/example/main.js",
    ".platform/desktop/plugins/example/manifest.json",
    ".platform/desktop/plugins/example/cache/data.json",
    ".platform/desktop/plugins/other/data.json",
    ".platform/mobile/community-plugins.json",
    "workspace.json",
    "hotkeys.json",
  ])
    expect(desktop.ignored(desktop.toSyncPath(`${root}/${p}`))).toBe(true);
});

test("scope permanently protects obsidian roots, plugin secrets and custom config privacy", () => {
  const custom = createScopePolicy({
    configDir: ".obsidian-mobile",
    syncObsidianConfig: true,
  });
  expect(custom.toSyncPath(".obsidian-mobile/app.json")).toBe(
    ".obsidian/app.json"
  );
  expect(custom.ignored(".obsidian/app.json")).toBe(false);
  expect(custom.ignored(".obsidian-mobile/app.json")).toBe(true);
  expect(custom.ignored(".obsidian-mobile/plugins/wugan-sync/data.json")).toBe(
    true
  );
  expect(
    custom.ignored(".obsidian/.platform/desktop/plugins/wugan-sync/data.json")
  ).toBe(true);
  expect(custom.ignored(".obsidian-tablet/app.json")).toBe(true);
  expect(custom.ignored(".obsidian-alt/app.json")).toBe(true);
  expect(custom.ignored(".custom/app.json")).toBe(true);
  expect(
    custom.ignored(".obsidian-mobile/.platform/desktop/plugins/alpha/data.json")
  ).toBe(true);
  expect(custom.ignored(".notes/app.json")).toBe(false);
  expect(custom.ignored(".foo/.platform/mobile/x")).toBe(false);
  expect(custom.ignored(".foo/.platform/desktop/plugins/alpha/main.js")).toBe(
    true
  );
  expect(custom.ignored("notes/plugins/wugan-sync/data.json")).toBe(true);
  const standard = createScopePolicy({ syncObsidianConfig: true });
  expect(standard.ignored(".obsidian-other/app.json")).toBe(true);
  expect(standard.ignored("plugins/wugan-sync/data.json")).toBe(true);
});

test("non-config dot paths round-trip unchanged across platforms", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map<string, string>([
    [".notes/app.json", "{}"],
    [".foo/.platform/mobile/x", "x"],
    ["n.md", "n"],
  ]);
  const aLocal = scopedDisk(
    filesA,
    createScopePolicy({ syncObsidianConfig: true })
  );
  const stateA = await StateStore.open("scope-dotpaths-a");
  const a = await SyncEngine.open(remote, stateA, session, aLocal.disk);
  await new Cycle(a, aLocal.disk).run(new AbortController().signal);
  expect([...stateA.files.keys()].sort()).toEqual([
    ".foo/.platform/mobile/x",
    ".notes/app.json",
    "n.md",
  ]);
  const filesB = new Map<string, string>();
  const bLocal = scopedDisk(
    filesB,
    createScopePolicy({ mobile: true, syncObsidianConfig: false })
  );
  const stateB = await StateStore.open("scope-dotpaths-b");
  const b = await SyncEngine.open(remote, stateB, session, bLocal.disk);
  await new Cycle(b, bLocal.disk).run(new AbortController().signal);
  expect([...filesB.keys()].sort()).toEqual([
    ".foo/.platform/mobile/x",
    ".notes/app.json",
    "n.md",
  ]);
  stateA.close();
  stateB.close();
});

test("scope re-enable applies remote updates and deletions to stale local copies without republishing", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([
    ["archive/note.md", "v1"],
    ["archive/removed.md", "r1"],
    ["keep.md", "keep"],
  ]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-replay-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-replay-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect([...filesB.keys()].sort()).toEqual(
    ["archive/note.md", "archive/removed.md", "keep.md"].sort()
  );

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.set("archive/note.md", "v2");
  filesA.delete("archive/removed.md");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/note.md");
  cycleA.notify("archive/removed.md");
  await cycleA.run(signal);

  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/note.md")).toBe("v1");
  expect(filesB.get("archive/removed.md")).toBe("r1");
  expect(stateB.files.has("archive/removed.md")).toBe(false);
  expect(stateB.files.get("archive/note.md")?.blob.plainSha256).toBe(
    await sha256(utf8("v2"))
  );

  diskB.setPolicy(createScopePolicy());
  expect(await engB.reconcileScope()).toBe(1);
  expect(filesB.get("archive/note.md")).toBe("v2");
  expect(filesB.has("archive/removed.md")).toBe(false);
  expect(filesB.get("keep.md")).toBe("keep");
  expect(await engB.reconcileScope()).toBe(0);
  const commits = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;
  await new Cycle(engB, diskB.disk).run(signal);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commits);
  stateA.close();
  stateB.close();
});

test("scope re-enable holds local edits as conflicts instead of overwriting or pushing", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/x.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-edit-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-edit-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/x.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.set("archive/x.md", "v2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/x.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/x.md")).toBe("v1");

  filesB.set("archive/x.md", "local edit");
  diskB.setPolicy(createScopePolicy());
  const commits = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;
  expect(await engB.reconcileScope()).toBe(0);
  expect(filesB.get("archive/x.md")).toBe("local edit");
  const conflicts = [...stateB.conflicts.values()];
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]).toMatchObject({
    path: "archive/x.md",
    kind: "edit",
    mode: "local-held",
  });
  expect(await stateB.getScopeSkipped()).toEqual({});
  await new Cycle(engB, diskB.disk).run(signal);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commits);
  expect(filesB.get("archive/x.md")).toBe("local edit");
  stateA.close();
  stateB.close();
});

test("scope re-enable republishes local edits to remotely deleted paths", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/y.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-delete-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-delete-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/y.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.delete("archive/y.md");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/y.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(stateB.files.has("archive/y.md")).toBe(false);
  expect(filesB.get("archive/y.md")).toBe("v1");

  filesB.set("archive/y.md", "local edit");
  diskB.setPolicy(createScopePolicy());
  await engB.reconcileScope();
  expect(filesB.get("archive/y.md")).toBe("local edit");
  expect(stateB.files.has("archive/y.md")).toBe(true);
  await new Cycle(engA, diskA.disk).run(signal);
  expect(filesA.get("archive/y.md")).toBe("local edit");
  stateA.close();
  stateB.close();
});

test("re-enabled scope runs inbound batch delete guard before deleting local files and keeps skip marks on pause", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const names = Array.from({ length: 30 }, (_, i) => `archive/n-${i}.md`);
  const filesA = new Map(names.map((p) => [p, "body"]));
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-guard-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  const cycleA = new Cycle(engA, diskA.disk);
  await cycleA.run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-guard-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.size).toBe(30);

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  for (const p of names) {
    filesA.delete(p);
    cycleA.notify(p);
  }
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(Object.keys(await stateB.getScopeSkipped()).length).toBe(30);
  expect(filesB.size).toBe(30);

  const reviews: { inbound: boolean; deleted: string[] }[] = [];
  engB.bulkGuard = async (review) => {
    reviews.push(review);
    return "pause";
  };
  diskB.setPolicy(createScopePolicy());
  await expect(engB.reconcileScope()).rejects.toThrow("已暂停");
  expect(reviews).toHaveLength(1);
  expect(reviews[0].inbound).toBe(true);
  expect(reviews[0].deleted).toHaveLength(30);
  expect(filesB.size).toBe(30);
  expect(Object.keys(await stateB.getScopeSkipped())).toHaveLength(30);

  engB.bulkGuard = async () => "continue";
  await engB.reconcileScope();
  expect(filesB.size).toBe(0);
  expect(await stateB.getScopeSkipped()).toEqual({});
  stateA.close();
  stateB.close();
});

test("scope re-enable materializes skipped renames without resurrecting old paths", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/src.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-rename-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-rename-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/src.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.delete("archive/src.md");
  filesA.set("archive/dst.md", "v1");
  await engA.change({
    kind: "rename",
    from: "archive/src.md",
    to: "archive/dst.md",
  });
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.has("archive/dst.md")).toBe(false);
  expect(filesB.get("archive/src.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy());
  expect(await engB.reconcileScope()).toBe(1);
  expect(filesB.get("archive/dst.md")).toBe("v1");
  expect(filesB.has("archive/src.md")).toBe(false);
  expect(await stateB.getScopeSkipped()).toEqual({});
  const commits = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;
  await new Cycle(engB, diskB.disk).run(signal);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commits);
  stateA.close();
  stateB.close();
});

test("excluded pending operations and local-held conflicts never block other paths", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([
    ["skip/a.md", "v1"],
    ["skip/b.md", "b1"],
    ["keep.md", "keep"],
  ]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-block-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-block-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("skip/a.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["skip"] }));
  filesA.set("skip/a.md", "v2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("skip/a.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("skip/a.md")).toBe("v1");

  filesB.set("skip/a.md", "local edit");
  diskB.setPolicy(createScopePolicy());
  await engB.reconcileScope();
  expect(
    [...stateB.conflicts.values()].some(
      (c) => c.path === "skip/a.md" && c.mode === "local-held"
    )
  ).toBe(true);

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["skip"] }));
  const base = stateB.files.get("skip/b.md")?.blob;
  await stateB.commit({
    pending: [
      {
        opId: "pending-delete",
        op: {
          kind: "delete",
          path: "skip/b.md",
          ...(base ? { baseBlob: base } : {}),
        },
        retries: 0,
        createdAtMs: Date.now(),
      },
      {
        opId: "pending-rename",
        op: {
          kind: "rename",
          from: "skip/b.md",
          to: "skip/c.md",
          ...(base ? { baseBlob: base } : {}),
        },
        retries: 0,
        createdAtMs: Date.now(),
      },
    ],
  });
  filesB.set("other.md", "fresh");
  const readsBefore = diskB.reads.length;
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("other.md")).toBe("fresh");
  expect(stateB.files.has("other.md")).toBe(true);
  expect(await stateB.pending()).toEqual([]);
  expect(
    diskB.reads.slice(readsBefore).filter((p) => p.startsWith("skip/"))
  ).toEqual([]);
  expect(
    [...stateB.conflicts.values()].some(
      (c) => c.path === "skip/a.md" && c.mode === "local-held"
    )
  ).toBe(true);
  stateA.close();
  stateB.close();
});

test("oversized and excluded files are never read by cycle or reconcile", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const big = "b".repeat(1024 * 1024 + 1);
  const filesA = new Map([
    ["ok.md", "ok"],
    ["big.bin", big],
    ["skip/secret.md", "secret"],
  ]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-noread-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);
  expect([...stateA.files.keys()].sort()).toEqual(
    ["big.bin", "ok.md", "skip/secret.md"].sort()
  );

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(
    filesB,
    createScopePolicy({ maxFileSizeMb: 1, ignorePrefixes: ["skip"] })
  );
  const stateB = await StateStore.open("scope-noread-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  filesB.set("big.bin", big);
  filesB.set("skip/secret.md", "secret");
  const cycleB = new Cycle(engB, diskB.disk);
  cycleB.notify("big.bin");
  cycleB.notify("skip/secret.md");
  await cycleB.run(signal);
  expect(filesB.get("ok.md")).toBe("ok");
  expect([...stateB.files.keys()].sort()).toEqual(
    ["big.bin", "ok.md", "skip/secret.md"].sort()
  );
  expect(diskB.reads).not.toContain("big.bin");
  expect(diskB.reads).not.toContain("skip/secret.md");
  const readsBefore = diskB.reads.length;
  expect(await engB.reconcileScope()).toBe(0);
  expect(diskB.reads.slice(readsBefore)).not.toContain("big.bin");
  expect(diskB.reads.slice(readsBefore)).not.toContain("skip/secret.md");
  expect(
    remote.calls.filter(
      (c) =>
        c.method === "put" &&
        c.key.includes("/commits/") &&
        c.key.includes(engB.deviceId)
    )
  ).toEqual([]);
  stateA.close();
  stateB.close();
});

test("scope reconcile keeps local edits made during blob download and records conflict", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/x.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-race-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  const stateB = await StateStore.open("scope-race-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/x.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.set("archive/x.md", "v2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/x.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/x.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy());
  const originalGet = remote.get.bind(remote);
  let edited = false;
  remote.get = async (key, opts) => {
    const result = await originalGet(key, opts);
    if (!edited && key.startsWith("wugan/blobs/")) {
      edited = true;
      filesB.set("archive/x.md", "local edit");
    }
    return result;
  };
  const commitsBefore = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;
  expect(await engB.reconcileScope()).toBe(0);
  expect(edited).toBe(true);
  expect(filesB.get("archive/x.md")).toBe("local edit");
  expect(await stateB.getScopeSkipped()).toHaveProperty("archive/x.md");
  expect(await engB.reconcileScope()).toBe(0);
  expect(
    [...stateB.conflicts.values()].some(
      (c) => c.path === "archive/x.md" && c.mode === "local-held"
    )
  ).toBe(true);
  expect(await stateB.getScopeSkipped()).toEqual({});
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commitsBefore);
  stateA.close();
  stateB.close();
});

test("scope reconcile never resurrects an ordinary local deletion", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const files = new Map([
    ["keep.md", "keep"],
    ["deleted.md", "gone"],
  ]);
  const disk = scopedDisk(files, createScopePolicy());
  const state = await StateStore.open("scope-delete-local");
  const engine = await SyncEngine.open(remote, state, session, disk.disk);
  await new Cycle(engine, disk.disk).run(signal);
  files.delete("deleted.md");
  expect(await engine.reconcileScope()).toBe(0);
  expect(files.has("deleted.md")).toBe(false);
  expect(state.files.has("deleted.md")).toBe(true);
  await new Cycle(engine, disk.disk).run(signal);
  expect(state.files.has("deleted.md")).toBe(false);
  state.close();
});

test("cycle reconciles persisted scope skips before scanning dirty paths after restart", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/g.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-restart-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  let stateB = await StateStore.open("scope-restart-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/g.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.set("archive/g.md", "v2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/g.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/g.md")).toBe("v1");
  stateB.close();

  diskB.setPolicy(createScopePolicy());
  stateB = await StateStore.open("scope-restart-b");
  const restarted = await SyncEngine.open(remote, stateB, session, diskB.disk);
  const commitsBefore = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;
  await new Cycle(restarted, diskB.disk).run(signal);
  expect(filesB.get("archive/g.md")).toBe("v2");
  expect(await stateB.getScopeSkipped()).toEqual({});
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commitsBefore);
  stateA.close();
  stateB.close();
});

test("inbound small update never reads an oversized local file", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const big = "b".repeat(1024 * 1024 + 1);
  const filesA = new Map([["a.bin", "s1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy({ maxFileSizeMb: 1 }));
  const stateA = await StateStore.open("scope-inbound-size-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy({ maxFileSizeMb: 1 }));
  const stateB = await StateStore.open("scope-inbound-size-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("a.bin")).toBe("s1");

  filesB.set("a.bin", big);
  filesA.set("a.bin", "s2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("a.bin");
  await cycleA.run(signal);
  const readsBefore = diskB.reads.length;
  await new Cycle(engB, diskB.disk).run(signal);
  expect(diskB.reads.slice(readsBefore)).not.toContain("a.bin");
  expect(filesB.get("a.bin")).toBe(big);
  expect(stateB.files.get("a.bin")?.blob.plainSha256).toBe(
    await sha256(utf8("s2"))
  );
  stateA.close();
  stateB.close();
});
test("cycle skips remaining reconcile markers instead of pushing race edits", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const filesA = new Map([["archive/r.md", "v1"]]);
  const diskA = scopedDisk(filesA, createScopePolicy());
  const stateA = await StateStore.open("scope-cycle-race-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy());
  let stateB = await StateStore.open("scope-cycle-race-b");
  let engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("archive/r.md")).toBe("v1");

  diskB.setPolicy(createScopePolicy({ ignorePrefixes: ["archive"] }));
  filesA.set("archive/r.md", "v2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("archive/r.md");
  await cycleA.run(signal);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(await stateB.getScopeSkipped()).toHaveProperty("archive/r.md");
  expect(filesB.get("archive/r.md")).toBe("v1");
  const commitsBefore = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;

  stateB.close();
  diskB.setPolicy(createScopePolicy());
  stateB = await StateStore.open("scope-cycle-race-b");
  engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  const originalGet = remote.get.bind(remote);
  let edited = false;
  remote.get = async (key, opts) => {
    const result = await originalGet(key, opts);
    if (!edited && key.startsWith("wugan/blobs/")) {
      edited = true;
      filesB.set("archive/r.md", "v3-local-edit");
    }
    return result;
  };
  await new Cycle(engB, diskB.disk).run(signal);
  expect(edited).toBe(true);
  expect(filesB.get("archive/r.md")).toBe("v3-local-edit");
  expect(await stateB.getScopeSkipped()).toHaveProperty("archive/r.md");
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commitsBefore);

  await new Cycle(engB, diskB.disk).run(signal);
  expect(
    [...stateB.conflicts.values()].some(
      (c) => c.path === "archive/r.md" && c.mode === "local-held"
    )
  ).toBe(true);
  expect(await stateB.getScopeSkipped()).toEqual({});
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commitsBefore);
  stateA.close();
  stateB.close();
});

test("oversized inbound update keeps skip baseline and materializes after widening", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const signal = new AbortController().signal;
  const big = "b".repeat(1024 * 1024 + 1);
  const filesA = new Map([["a.bin", big]]);
  const diskA = scopedDisk(filesA, createScopePolicy({ maxFileSizeMb: 2 }));
  const stateA = await StateStore.open("scope-oversized-inbound-a");
  const engA = await SyncEngine.open(remote, stateA, session, diskA.disk);
  await new Cycle(engA, diskA.disk).run(signal);

  const filesB = new Map<string, string>();
  const diskB = scopedDisk(filesB, createScopePolicy({ maxFileSizeMb: 2 }));
  const stateB = await StateStore.open("scope-oversized-inbound-b");
  const engB = await SyncEngine.open(remote, stateB, session, diskB.disk);
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("a.bin")).toBe(big);

  diskB.setPolicy(createScopePolicy({ maxFileSizeMb: 1 }));
  filesA.set("a.bin", "s2");
  const cycleA = new Cycle(engA, diskA.disk);
  cycleA.notify("a.bin");
  await cycleA.run(signal);
  const readsBefore = diskB.reads.length;
  await new Cycle(engB, diskB.disk).run(signal);
  expect(diskB.reads.slice(readsBefore)).not.toContain("a.bin");
  expect(filesB.get("a.bin")).toBe(big);
  expect(stateB.files.get("a.bin")?.blob.plainSha256).toBe(
    await sha256(utf8("s2"))
  );
  expect(await stateB.getScopeSkipped()).toHaveProperty("a.bin");
  const commitsBefore = remote.calls.filter(
    (c) => c.method === "put" && c.key.includes("/commits/")
  ).length;

  diskB.setPolicy(createScopePolicy({ maxFileSizeMb: 2 }));
  await new Cycle(engB, diskB.disk).run(signal);
  expect(filesB.get("a.bin")).toBe("s2");
  expect(await stateB.getScopeSkipped()).toEqual({});
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.includes("/commits/")
    ).length
  ).toBe(commitsBefore);
  stateA.close();
  stateB.close();
});
