import { expect, test, vi } from "vitest";
import { createFileDraft, packFile } from "../src/crypto/blob";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { reviewBatch } from "../src/sync/bulk-guard";
import { loadConflict, resolveConflict } from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { commitKey, readCommit } from "../src/sync/protocol";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

test("bulk guard restores local edits without publishing and blocks inbound deletes before seen advances", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  async function device(name: string) {
    const state = await StateStore.open(name);
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const disk = {
      list: () =>
        [...files].map(([path, data]) => ({
          path,
          size: data.length,
          mtimeMs: 1,
        })),
      async read(path: string) {
        const data = files.get(path);
        return data ? { data, mtimeMs: 1 } : null;
      },
      async apply(
        op: import("../src/core/schema").Op,
        data?: Uint8Array<ArrayBuffer>,
        expected?: string | null
      ) {
        if (op.kind === "rename") throw new Error("unexpected");
        const actual = files.get(op.path);
        if (
          expected !== undefined &&
          (actual ? await sha256(actual) : null) !== expected
        )
          throw new Error("Local file changed");
        if (data) files.set(op.path, data);
        else files.delete(op.path);
      },
    };
    const engine = await SyncEngine.open(remote, state, session, disk);
    const cycle = new Cycle(engine, disk);
    return {
      engine,
      state,
      files,
      cycle,
      run: () => cycle.run(new AbortController().signal),
    };
  }
  const a = await device("bulk-a"),
    b = await device("bulk-b");
  const paths = Array.from({ length: 20 }, (_, i) => `note-${i}.md`);
  for (const p of paths) a.files.set(p, utf8(p));
  await a.run();
  await b.run();
  for (const p of paths) {
    a.files.delete(p);
    a.cycle.notify(p);
  }
  a.files.set(paths[0], utf8("changed"));
  a.engine.bulkGuard = async () => "pause";
  await expect(a.run()).rejects.toThrow("已暂停");
  expect(a.cycle.pending).toBe(20);
  a.engine.bulkGuard = async (review) => {
    expect(review.deleted).toHaveLength(19);
    expect(review.modified).toEqual([paths[0]]);
    return "restore";
  };
  const apply = a.engine.disk.apply;
  a.engine.disk.apply = async (op, data, expected) => {
    if (op.kind === "put" && a.files.size === 19)
      throw new Error("restore interrupted");
    await apply(op, data, expected);
  };
  await expect(a.run()).rejects.toThrow("restore interrupted");
  a.engine.disk.apply = apply;
  a.engine.bulkGuard = async (review) => {
    expect(review.deleted.length + review.modified.length).toBe(1);
    return "restore";
  };
  expect((await a.run()).pushed).toBe(0);
  expect(await a.state.getBulkRestore()).toBeUndefined();
  expect(a.files).toEqual(b.files);
  expect(a.cycle.pending).toBe(0);
  expect((await a.run()).pushed).toBe(0);
  for (const p of paths) {
    a.files.delete(p);
    a.cycle.notify(p);
  }
  a.engine.bulkGuard = async () => "continue";
  expect((await a.run()).pushed).toBe(20);
  const before = await b.state.getSeen();
  b.engine.bulkGuard = async (review) => {
    expect(review.inbound).toBe(true);
    return "pause";
  };
  await expect(b.run()).rejects.toThrow("已暂停");
  expect(b.files.size).toBe(20);
  expect(await b.state.getSeen()).toEqual(before);
  b.engine.bulkGuard = async () => "continue";
  await b.run();
  expect(b.files.size).toBe(0);
  a.state.close();
  b.state.close();
});

test("remaining restore recheck skips reading oversized or size-changed files", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("bulk-size-precheck");
  const files = new Map([
    ["a.md", utf8("aaa")],
    ["b.md", utf8("bbb")],
    ["c.md", utf8("ccc")],
    ["d.md", utf8("ddd")],
  ]);
  const reads: string[] = [];
  const disk = {
    list: () =>
      [...files].map(([path, data]) => ({
        path,
        size: data.length,
        mtimeMs: 1,
      })),
    size: (path: string) => files.get(path)?.length ?? null,
    exceedsLimit: (size: number) => size > 100,
    async read(path: string) {
      reads.push(path);
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
    async apply(
      op: import("../src/core/schema").Op,
      data?: Uint8Array<ArrayBuffer>
    ) {
      if (op.kind === "rename") return;
      if (data) files.set(op.path, data);
      else files.delete(op.path);
    },
  };
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    disk
  );
  for (const [p, data] of files) await engine.push(p, data, 1);
  reads.length = 0;
  files.set("a.md", utf8("longer local content"));
  files.set("b.md", utf8("x".repeat(500)));
  files.set("c.md", utf8("zzz"));
  await state.commit({ bulkRestore: ["a.md", "b.md", "c.md", "d.md"] });
  engine.bulkGuard = async () => "continue";
  await reviewBatch(engine, [], false);
  expect(reads).toEqual(["c.md", "d.md"]);
  expect(await state.getBulkRestore()).toEqual(["a.md", "b.md", "c.md"]);
  state.close();
});

test("stale bulk restore markers clear without prompting", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("bulk-settled");
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const disk = {
    list: () =>
      [...files].map(([path, data]) => ({
        path,
        size: data.length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
    async apply(
      op: import("../src/core/schema").Op,
      data?: Uint8Array<ArrayBuffer>,
      expected?: string | null
    ) {
      if (op.kind === "rename") throw new Error("unexpected");
      const actual = files.get(op.path);
      if (
        expected !== undefined &&
        (actual ? await sha256(actual) : null) !== expected
      )
        throw new Error("Local file changed");
      if (data) files.set(op.path, data);
      else files.delete(op.path);
    },
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  const cycle = new Cycle(engine, disk);
  const paths = Array.from({ length: 20 }, (_, i) => `note-${i}.md`);
  for (const p of paths) files.set(p, utf8(p));
  await cycle.run(new AbortController().signal);
  let prompts = 0;
  engine.bulkGuard = async () => {
    prompts++;
    return "continue";
  };
  await state.commit({ bulkRestore: paths });
  expect((await cycle.run(new AbortController().signal)).pushed).toBe(0);
  expect(await state.getBulkRestore()).toBeUndefined();
  expect(prompts).toBe(0);
  await state.commit({ bulkRestore: [paths[0]] });
  files.set(paths[1], utf8("edited"));
  cycle.notify(paths[1]);
  expect((await cycle.run(new AbortController().signal)).pushed).toBe(1);
  expect(await state.getBulkRestore()).toBeUndefined();
  expect(prompts).toBe(0);
  state.close();
});

test("initial scan, no-op cycle, offline retry, rename and deletion", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("cycle");
  const files = new Map([["x.md", "one"]]);
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(p: string) {
      const text = files.get(p);
      return text ? { data: utf8(text), mtimeMs: 1 } : null;
    },
    async apply() {
      throw new Error("unexpected");
    },
  };
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    disk
  );
  const cycle = new Cycle(engine, disk);
  const run = () => cycle.run(new AbortController().signal);
  await run();
  remote.calls.length = 0;
  await run();
  expect(
    remote.calls
      .filter((c) => !c.key.startsWith("wugan/retired/"))
      .map((c) => c.key)
  ).toEqual(["wugan/heads/"]);
  files.set("x.md", "two");
  cycle.notify("x.md");
  remote.before = () => {
    throw new Error("offline");
  };
  await expect(run()).rejects.toThrow("offline");
  remote.before = undefined;
  await run();
  files.delete("x.md");
  files.set("y.md", "two");
  cycle.notify("y.md", "x.md");
  await run();
  expect(state.files.has("x.md")).toBe(false);
  expect(state.files.has("y.md")).toBe(true);
  expect(await remote.list("wugan/blobs/")).toHaveLength(2);
  files.delete("y.md");
  cycle.notify("y.md");
  await run();
  expect(state.files.size).toBe(0);
  expect(await remote.list("wugan/commits/")).toHaveLength(4);
  state.close();
});
test("cold start verifies unchanged files by content instead of trusting mtime and size", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const files = new Map([["x.md", "one"]]);
  let reads: string[] = [];
  const base = syncDisk(files);
  const disk = {
    files,
    list: base.list,
    async read(path: string) {
      reads.push(path);
      return base.read(path);
    },
    apply: base.apply,
  };
  const state = await StateStore.open("cycle-fast-path");
  const engine = await SyncEngine.open(remote, state, session, disk);
  const signal = new AbortController().signal;
  await new Cycle(engine, disk).run(signal);
  expect(reads).toContain("x.md");
  expect(await remote.list("wugan/commits/")).toHaveLength(1);
  reads = [];
  await new Cycle(engine, disk).run(signal);
  expect(reads).toContain("x.md");
  expect(await remote.list("wugan/commits/")).toHaveLength(1);
  reads = [];
  const notified = new Cycle(engine, disk);
  notified.notify("x.md");
  await notified.run(signal);
  expect(reads).toContain("x.md");
  expect(await remote.list("wugan/commits/")).toHaveLength(1);
  files.set("x.md", "one!");
  await new Cycle(engine, disk).run(signal);
  expect(reads).toContain("x.md");
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("periodic background sweep catches same-size same-mtime edits", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const files = new Map([["x.md", "aaaa"]]);
  let reads: string[] = [];
  const base = syncDisk(files);
  const disk = {
    files,
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      reads.push(path);
      return base.read(path);
    },
    apply: base.apply,
  };
  const state = await StateStore.open("cycle-sweep");
  const engine = await SyncEngine.open(remote, state, session, disk);
  const cycle = new Cycle(engine, disk);
  const signal = new AbortController().signal;
  await cycle.run(signal);
  reads = [];
  files.set("x.md", "bbbb");
  await cycle.run(signal);
  expect(reads).toContain("x.md");
  expect(state.files.get("x.md")?.blob.plainSha256).toBe(
    await sha256(utf8("bbbb"))
  );
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("initial scan deletes files removed while closed", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const state = await StateStore.open("cycle-closed");
  const files = new Map([["x.md", "one"]]);
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(p: string) {
      const text = files.get(p);
      return text ? { data: utf8(text), mtimeMs: 1 } : null;
    },
    async apply() {
      throw new Error("unexpected");
    },
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  await new Cycle(engine, disk).run(new AbortController().signal);
  expect(state.files.has("x.md")).toBe(true);
  files.clear();
  await new Cycle(engine, disk).run(new AbortController().signal);
  expect(state.files.has("x.md")).toBe(false);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("initial import batches ops into one commit and head write", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const state = await StateStore.open("cycle-batch");
  const files = new Map([
    ["a.md", "a"],
    ["b.md", "bb"],
    ["c.md", "ccc"],
  ]);
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(p: string) {
      const text = files.get(p);
      return text ? { data: utf8(text), mtimeMs: 1 } : null;
    },
    async apply() {
      throw new Error("unexpected");
    },
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  await new Cycle(engine, disk).run(new AbortController().signal);
  const commits = await remote.list("wugan/commits/");
  expect(commits).toHaveLength(1);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key.startsWith("wugan/heads/")
    )
  ).toHaveLength(1);
  const obj = await remote.get(commitKey(engine.deviceId, 1));
  if (!obj) throw new Error("Missing commit");
  const commit = await readCommit(
    session,
    new Uint8Array(obj.body),
    engine.deviceId,
    1
  );
  expect(commit.ops.map((op) => op.kind)).toEqual(["put", "put", "put"]);
  expect(commit.ops.map((op) => (op.kind === "put" ? op.path : ""))).toEqual([
    "a.md",
    "b.md",
    "c.md",
  ]);
  state.close();
});
test("large change sets split into commits of at most 256 ops", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const state = await StateStore.open("cycle-split");
  const hash = "0".repeat(64);
  const rows = Array.from({ length: 260 }, (_, i) => ({
    path: `n${i}.md`,
    mtimeMs: 1,
    blob: {
      kind: "single" as const,
      blobId: hash,
      plainSha256: hash,
      plainSize: 0,
      cipherSize: 34,
    },
    lastCommit: { deviceId: "seed", seq: 1 },
  }));
  await state.commit({ files: rows, seen: { seed: 1 } });
  const disk = {
    list: () => [],
    async read() {
      return null;
    },
    async apply() {},
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  await new Cycle(engine, disk).run(new AbortController().signal);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  expect(state.files.size).toBe(0);
  const first = await remote.get(commitKey(engine.deviceId, 1));
  const second = await remote.get(commitKey(engine.deviceId, 2));
  if (!first || !second) throw new Error("Missing commits");
  const c1 = await readCommit(
    session,
    new Uint8Array(first.body),
    engine.deviceId,
    1
  );
  const c2 = await readCommit(
    session,
    new Uint8Array(second.body),
    engine.deviceId,
    2
  );
  expect(c1.ops).toHaveLength(256);
  expect(c2.ops).toHaveLength(4);
  state.close();
});
test("rename followed by recreating the old path keeps op order", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const state = await StateStore.open("cycle-order");
  const files = new Map([["x.md", "old"]]);
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(p: string) {
      const text = files.get(p);
      return text ? { data: utf8(text), mtimeMs: 1 } : null;
    },
    async apply() {
      throw new Error("unexpected");
    },
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  const cycle = new Cycle(engine, disk);
  const signal = new AbortController().signal;
  await cycle.run(signal);
  files.set("y.md", "old");
  files.set("x.md", "new");
  cycle.notify("y.md", "x.md");
  await cycle.run(signal);
  expect(state.files.get("y.md")?.blob.plainSha256).toBe(
    await sha256(utf8("old"))
  );
  expect(state.files.get("x.md")?.blob.plainSha256).toBe(
    await sha256(utf8("new"))
  );
  const obj = await remote.get(commitKey(engine.deviceId, 2));
  if (!obj) throw new Error("Missing commit");
  const commit = await readCommit(
    session,
    new Uint8Array(obj.body),
    engine.deviceId,
    2
  );
  expect(commit.ops.map((op) => op.kind)).toEqual(["rename", "put"]);
  state.close();
});

function syncDisk(files: Map<string, string>) {
  return {
    files,
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(
      op: Parameters<SyncEngine["disk"]["apply"]>[0],
      content?: Uint8Array
    ) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        files.set(op.path, new TextDecoder().decode(content));
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
  };
}
test("uncommitted local conflict is held without polluting vault and converges on resolve", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["同步测试.md", "111223"]]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-order-a");
  const stateB = await StateStore.open("cycle-order-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  const cycleA = new Cycle(a, diskA);
  const cycleB = new Cycle(b, diskB);
  const signal = new AbortController().signal;
  await cycleA.run(signal);
  await cycleB.run(signal);
  expect(filesB.get("同步测试.md")).toBe("111223");
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("同步测试.md", "111223啊啊");
    cycleA.notify("同步测试.md");
    await cycleA.run(signal);
    filesB.set("同步测试.md", "111223呵呵");
    cycleB.notify("同步测试.md");
    now = 2000;
    const heldRun = await cycleB.run(signal);
    expect(heldRun.pushed).toBe(0);
    expect(heldRun.conflicts).toHaveLength(1);
    expect(heldRun.conflicts[0].mode).toBe("local-held");
    expect([...filesB.keys()]).toEqual(["同步测试.md"]);
    expect(filesB.get("同步测试.md")).toBe("111223呵呵");
    now = 2500;
    await resolveConflict(b, heldRun.conflicts[0].id, { kind: "keep-current" });
    const obj = await remote.get(commitKey(b.deviceId, 1));
    if (!obj) throw new Error("Missing commit");
    const commit = await readCommit(
      session,
      new Uint8Array(obj.body),
      b.deviceId,
      1
    );
    expect(commit.seen[a.deviceId]).toBe(2);
    now = 3000;
    await cycleA.run(signal);
  } finally {
    clock.mockRestore();
  }
  expect(filesA.get("同步测试.md")).toBe("111223呵呵");
  expect(filesB.get("同步测试.md")).toBe("111223呵呵");
  expect([...filesA.keys()]).toEqual(["同步测试.md"]);
  expect([...filesB.keys()]).toEqual(["同步测试.md"]);
  expect(stateA.getConflicts()).toEqual([]);
  expect(stateB.getConflicts()).toEqual([]);
  stateA.close();
  stateB.close();
});
test("concurrent hard conflict converges cleanly in inbox and resolving on one device clears all devices", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["同步测试.md", "111223"]]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-hard-a");
  const stateB = await StateStore.open("cycle-hard-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  await a.push("同步测试.md", utf8("111223"), 1);
  await b.pull();
  expect(filesB.get("同步测试.md")).toBe("111223");
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("同步测试.md", "111223啊啊");
    await a.push("同步测试.md", utf8("111223啊啊"), 1);
    now = 2000;
    filesB.set("同步测试.md", "111223呵呵");
    await b.push("同步测试.md", utf8("111223呵呵"), 2);
    now = 3000;
    await new Cycle(a, diskA).run(new AbortController().signal);
    now = 4000;
    await new Cycle(b, diskB).run(new AbortController().signal);
  } finally {
    clock.mockRestore();
  }
  expect(filesA.get("同步测试.md")).toBe("111223呵呵");
  expect(filesB.get("同步测试.md")).toBe("111223呵呵");
  expect([...filesA.keys()]).toEqual(["同步测试.md"]);
  expect([...filesB.keys()]).toEqual(["同步测试.md"]);
  expect(stateA.getConflicts()).toHaveLength(1);
  expect(stateB.getConflicts()).toHaveLength(1);
  expect(stateA.getConflicts()[0].id).toBe(stateB.getConflicts()[0].id);
  const loaded = await loadConflict(a, stateA.getConflicts()[0]);
  expect(loaded.currentText).toBe("111223呵呵");
  expect(loaded.otherText).toBe("111223啊啊");
  await resolveConflict(a, stateA.getConflicts()[0].id, {
    kind: "custom",
    text: "111223合体",
  });
  await new Cycle(b, diskB).run(new AbortController().signal);
  expect(filesA.get("同步测试.md")).toBe("111223合体");
  expect(filesB.get("同步测试.md")).toBe("111223合体");
  expect(stateA.getConflicts()).toEqual([]);
  expect(stateB.getConflicts()).toEqual([]);
  stateA.close();
  stateB.close();
});

test("batched chained structural changes resolve against in-batch state", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const files = new Map([["a.md", "one"]]);
  const disk = syncDisk(files);
  const state = await StateStore.open("cycle-chained");
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    disk
  );
  await engine.push("a.md", utf8("one"), 1);
  const commits = await engine.applyBatch([
    { kind: "rename", from: "a.md", to: "b.md" },
    { kind: "rename", from: "b.md", to: "c.md" },
  ]);
  expect(commits).toHaveLength(1);
  const saved = await readCommit(
    { keys, vaultId: meta.vaultId },
    await (async () => {
      const r = await remote.get(commitKey(engine.deviceId, 2));
      if (!r) throw new Error("missing commit");
      return new Uint8Array(r.body);
    })(),
    engine.deviceId,
    2
  );
  expect(saved.ops.map((op) => op.kind)).toEqual(["rename", "rename"]);
  expect(state.files.has("a.md")).toBe(false);
  expect(state.files.has("b.md")).toBe(false);
  expect(state.files.has("c.md")).toBe(true);
  const deleted = await engine.applyBatch([
    { kind: "rename", from: "c.md", to: "d.md" },
    { kind: "delete", path: "d.md" },
  ]);
  expect(deleted).toHaveLength(1);
  expect(state.files.size).toBe(0);
  state.close();
});

test("cycle summary reports pushed, pulled, merged and progress phases", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["notes.md", "a\nb\nc\n"]]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-summary-a");
  const stateB = await StateStore.open("cycle-summary-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  const signal = new AbortController().signal;
  const phases: string[] = [];
  const first = await new Cycle(a, diskA).run(signal, (p) =>
    phases.push(p.phase)
  );
  expect(first).toMatchObject({
    pushed: 1,
    pulled: 0,
    merged: [],
    conflicts: [],
  });
  expect(first.durationMs).toBeGreaterThanOrEqual(0);
  const dedupedPhases = phases.filter((p, i) => i === 0 || p !== phases[i - 1]);
  expect(dedupedPhases).toEqual(["probe", "pull", "push", "snapshot"]);
  const second = await new Cycle(b, diskB).run(signal);
  expect(second.pushed).toBe(0);
  expect(second.merged).toEqual([]);
  expect(second.conflicts).toEqual([]);
  expect(filesB.get("notes.md")).toBe("a\nb\nc\n");

  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("notes.md", "a1\nb\nc\n");
    await a.push("notes.md", utf8("a1\nb\nc\n"), 1);
    now = 2000;
    filesB.set("notes.md", "a\nb\nc2\n");
    await b.push("notes.md", utf8("a\nb\nc2\n"), 2);
    now = 3000;
    const mergedRun = await new Cycle(a, diskA).run(signal);
    expect(mergedRun.pulled).toBe(1);
    expect(mergedRun.merged).toEqual(["notes.md"]);
    expect(mergedRun.conflicts).toEqual([]);
    expect(mergedRun.pushed).toBe(1);
    expect(filesA.get("notes.md")).toBe("a1\nb\nc2\n");
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  stateB.close();
});

test("cycle summary reports inbox conflict persisted across restarts and optional save-copy", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["同步测试.md", "same"]]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-conflict-summary-a");
  const stateB = await StateStore.open("cycle-conflict-summary-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  await a.push("同步测试.md", utf8("same"), 1);
  await b.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("同步测试.md", "left");
    await a.push("同步测试.md", utf8("left"), 1);
    now = 2000;
    filesB.set("同步测试.md", "right");
    await b.push("同步测试.md", utf8("right"), 2);
    now = 3000;
    const summary = await new Cycle(a, diskA).run(new AbortController().signal);
    expect(summary.merged).toEqual([]);
    expect(summary.conflicts).toHaveLength(1);
    expect(summary.pushed).toBe(0);
    const [conflict] = summary.conflicts;
    expect(conflict.path).toBe("同步测试.md");
    expect(conflict.mode).toBe("converged");
    expect(conflict.other.createdAtMs).toBe(1000);
    expect([...filesA.keys()]).toEqual(["同步测试.md"]);
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  const reopened = await StateStore.open("cycle-conflict-summary-a");
  expect(reopened.getConflicts()).toHaveLength(1);
  const a2 = await SyncEngine.open(remote, reopened, session, diskA);
  const saved = await resolveConflict(a2, reopened.getConflicts()[0].id, {
    kind: "save-copy",
  });
  expect(saved.copyPath).toContain("同步测试 (冲突 ");
  expect(filesA.get(saved.copyPath ?? "")).toBe("left");
  expect(reopened.getConflicts()).toEqual([]);
  reopened.close();
  stateB.close();
});

test("concurrent append-append across two devices auto-merges with zero conflicts", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["日记.md", "- 第一条"]]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-append-a");
  const stateB = await StateStore.open("cycle-append-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  await a.push("日记.md", utf8("- 第一条"), 1);
  await b.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("日记.md", "- 第一条\n- 电脑新增");
    await a.push("日记.md", utf8("- 第一条\n- 电脑新增"), 1);
    now = 2000;
    filesB.set("日记.md", "- 第一条\n- 手机新增");
    await b.push("日记.md", utf8("- 第一条\n- 手机新增"), 2);
    now = 3000;
    const runA = await new Cycle(a, diskA).run(new AbortController().signal);
    expect(runA.merged).toEqual(["日记.md"]);
    expect(runA.conflicts).toEqual([]);
    const runB = await new Cycle(b, diskB).run(new AbortController().signal);
    expect(runB.conflicts).toEqual([]);
  } finally {
    clock.mockRestore();
  }
  expect(filesA.get("日记.md")).toBe("- 第一条\n- 电脑新增\n- 手机新增");
  expect(filesB.get("日记.md")).toBe("- 第一条\n- 电脑新增\n- 手机新增");
  stateA.close();
  stateB.close();
});

test("CycleSummary reports push and pull file-level activity changes", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([
    ["notes/keep.md", "v1"],
    ["notes/old.md", "move-me"],
    ["notes/drop.md", "bye"],
  ]);
  const filesB = new Map<string, string>();
  const diskA = syncDisk(filesA);
  const diskB = syncDisk(filesB);
  const stateA = await StateStore.open("cycle-activity-a");
  const stateB = await StateStore.open("cycle-activity-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  const cycleA = new Cycle(a, diskA);
  const cycleB = new Cycle(b, diskB);

  const pushDone: number[] = [];
  const firstPush = await cycleA.run(new AbortController().signal, (p) => {
    if (p.phase === "push" && p.done !== undefined) pushDone.push(p.done);
  });
  expect(pushDone).toContain(1);
  expect(pushDone).toContain(2);
  expect(pushDone[pushDone.length - 1]).toBe(3);
  expect(firstPush.pushed).toBe(3);
  expect(firstPush.changes).toEqual([
    { direction: "push", action: "create", path: "notes/keep.md" },
    { direction: "push", action: "create", path: "notes/old.md" },
    { direction: "push", action: "create", path: "notes/drop.md" },
  ]);

  const firstPull = await cycleB.run(new AbortController().signal);
  expect(firstPull.pulled).toBe(3);
  expect(firstPull.changes).toEqual([
    { direction: "pull", action: "create", path: "notes/keep.md" },
    { direction: "pull", action: "create", path: "notes/old.md" },
    { direction: "pull", action: "create", path: "notes/drop.md" },
  ]);

  filesA.set("notes/keep.md", "v2");
  cycleA.notify("notes/keep.md");
  filesA.set("notes/moved.md", "move-me");
  filesA.delete("notes/old.md");
  cycleA.notify("notes/moved.md", "notes/old.md");
  filesA.delete("notes/drop.md");
  cycleA.notify("notes/drop.md");

  const secondPush = await cycleA.run(new AbortController().signal);
  expect(secondPush.changes).toEqual([
    {
      direction: "push",
      action: "rename",
      from: "notes/old.md",
      path: "notes/moved.md",
    },
    { direction: "push", action: "delete", path: "notes/drop.md" },
    { direction: "push", action: "update", path: "notes/keep.md" },
  ]);

  const secondPull = await cycleB.run(new AbortController().signal);
  expect(secondPull.pulled).toBe(3);
  expect(secondPull.changes).toEqual([
    {
      direction: "pull",
      action: "rename",
      from: "notes/old.md",
      path: "notes/moved.md",
    },
    { direction: "pull", action: "delete", path: "notes/drop.md" },
    { direction: "pull", action: "update", path: "notes/keep.md" },
  ]);

  const idle = await cycleB.run(new AbortController().signal);
  expect(idle.pushed).toBe(0);
  expect(idle.pulled).toBe(0);
  expect(idle.changes).toEqual([]);

  stateA.close();
  stateB.close();
});

import { createAuditMemDisk as auditMemDisk } from "./helpers/mem-disk";

test("cycle reads changed file once and StateStore foldPath index stays consistent", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const files = new Map<string, { data: Bytes; mtimeMs: number }>([
    ["once.md", { data: utf8("single read payload"), mtimeMs: 1234 }],
  ]);
  const disk = auditMemDisk(files);
  const readSpy = vi.spyOn(disk, "read");
  const state = await StateStore.open(`audit-opt-${crypto.randomUUID()}`);
  try {
    const engine = await SyncEngine.open(remote, state, session, disk);
    const cycle = new Cycle(engine, disk);
    cycle.notify("once.md");
    await cycle.run(new AbortController().signal);
    const onceReads = readSpy.mock.calls.filter((c) => c[0] === "once.md");
    expect(onceReads).toHaveLength(1);

    // createFileDraft/packFile accept verified hash and still reject stale draft
    const payload = utf8("verify me");
    const hash = await sha256(payload);
    const draft = await createFileDraft(payload, hash);
    expect(draft.plainSha256).toBe(hash);
    await expect(
      packFile(
        keys,
        meta.vaultId,
        payload,
        draft,
        async () => {},
        4,
        undefined,
        "0".repeat(64)
      )
    ).rejects.toThrow("Stale file draft");

    // foldPath index handles collisions and deletes cleanly
    const onceRow = engine.state.files.get("once.md");
    if (!onceRow) throw new Error("missing once.md row");
    const blob = onceRow.blob;
    await state.commit({
      files: [
        {
          path: "Note.md",
          mtimeMs: 1,
          blob,
          lastCommit: { deviceId: "d", seq: 1 },
        },
        {
          path: "note.md",
          mtimeMs: 2,
          blob,
          lastCommit: { deviceId: "d", seq: 2 },
        },
      ],
    });
    expect(state.findByFoldPath("NOTE.md")?.path).toBeDefined();
    await state.commit({ removeFiles: ["Note.md"] });
    expect(state.findByFoldPath("NOTE.md")?.path).toBe("note.md");
    await state.commit({ removeFiles: ["note.md"] });
    expect(state.findByFoldPath("NOTE.md")).toBeUndefined();
    await state.commit({
      files: [
        {
          path: "After.md",
          mtimeMs: 3,
          blob,
          lastCommit: { deviceId: "d", seq: 3 },
        },
      ],
    });
    expect(state.findByFoldPath("after.md")?.path).toBe("After.md");
    await state.commit({ replaceFiles: true, files: [] });
    expect(state.findByFoldPath("after.md")).toBeUndefined();
  } finally {
    state.close();
  }
});

test("P1-3: upgraded custom configDir device uploads canonical .obsidian/app.json so default device receives it", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const session = { keys, vaultId: meta.vaultId };

  // 1. 模拟旧版自定义目录设备曾经把 .custom/app.json 推到远端（远端从未提交过 .obsidian/app.json）
  const legacyFiles = new Map([[".custom/app.json", '{"tabSize":4}']]);
  const legacyDisk = syncDisk(legacyFiles);
  const stateA = await StateStore.open(`p13-legacy-a-${crypto.randomUUID()}`);
  const engOld = await SyncEngine.open(remote, stateA, session, legacyDisk);
  await engOld.push(".custom/app.json", utf8('{"tabSize":4}'), 1);
  expect(stateA.files.has(".custom/app.json")).toBe(true);
  expect(stateA.files.has(".obsidian/app.json")).toBe(false);

  // 2. 升级后执行 migrateConfigPaths：移除旧 .custom 行但不伪造 .obsidian/app.json 基线
  const migrated = await stateA.migrateConfigPaths(".custom", "desktop");
  expect(migrated).toBeGreaterThan(0);
  expect(stateA.files.has(".custom/app.json")).toBe(false);
  expect(stateA.files.has(".obsidian/app.json")).toBe(false);

  // 3. 升级后磁盘适配器将本地 .custom/app.json 映射为规范路径 .obsidian/app.json，跑一轮 Cycle 自动补传
  const canonicalFilesA = new Map([[".obsidian/app.json", '{"tabSize":4}']]);
  const diskA = {
    ...syncDisk(canonicalFilesA),
    ignored: (p: string) => p.startsWith(".custom/"),
  };
  const engA = await SyncEngine.open(remote, stateA, session, diskA);
  const cycleA = new Cycle(engA, diskA);
  const signal = new AbortController().signal;
  const runA = await cycleA.run(signal);
  expect(runA.pushed).toBe(1);
  expect(stateA.files.has(".obsidian/app.json")).toBe(true);

  // 4. 第三台默认 .obsidian 目录空设备拉取远端，应无损收到 .obsidian/app.json
  const filesC = new Map<string, string>();
  const diskC = {
    ...syncDisk(filesC),
    ignored: (p: string) => p.startsWith(".custom/"),
  };
  const stateC = await StateStore.open(`p13-default-c-${crypto.randomUUID()}`);
  const engC = await SyncEngine.open(remote, stateC, session, diskC);
  await new Cycle(engC, diskC).run(signal);
  expect(filesC.get(".obsidian/app.json")).toBe('{"tabSize":4}');

  stateA.close();
  stateC.close();
});
