import { expect, test, vi } from "vitest";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { createVault, type Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { loadConflict, resolveConflict } from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { commitKey, readCommit } from "../src/sync/protocol";
import {
  createSnapshot,
  snapshotBlockReason,
} from "../src/sync/snapshot-manager";

type Session = { keys: Keys; vaultId: string };
function diskOf(files: Map<string, string>): Disk & {
  files: Map<string, string>;
  list: () => { path: string; size: number; mtimeMs: number }[];
  read: NonNullable<Disk["read"]>;
} {
  return {
    files,
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(path) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op, content) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        files.set(op.path, decode(content));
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
async function device(
  remote: FakeRemoteStore,
  session: Session,
  files = new Map<string, string>()
) {
  const state = await StateStore.open(crypto.randomUUID());
  const disk = diskOf(files);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, disk, engine, files };
}
test("rename onto an existing target preserves displaced content in conflict inbox without vault pollution", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["A.md", "a"]]));
  const b = await device(remote, session);
  await a.engine.push("A.md", utf8("a"), 1);
  await b.engine.pull();
  a.files.set("B.md", "b");
  await a.engine.push("B.md", utf8("b"), 2);
  b.files.delete("A.md");
  b.files.set("B.md", "a");
  await b.engine.change({ kind: "rename", from: "A.md", to: "B.md" });
  await a.engine.pull();
  expect(a.state.files.has("A.md")).toBe(false);
  expect(a.files.get("B.md")).toBe("a");
  expect([...a.files.keys()]).toEqual(["B.md"]);
  const inbox = a.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].path).toBe("B.md");
  expect(inbox[0].kind).toBe("rename-target");
  const loaded = await loadConflict(a.engine, inbox[0]);
  expect(loaded.currentText).toBe("a");
  expect(loaded.otherText).toBe("b");
  expect(a.state.files.get("B.md")?.blob.plainSha256).toBe(
    await sha256(utf8("a"))
  );
  expect((await a.state.getSeen())?.[b.engine.deviceId]).toBe(1);
  a.state.close();
  b.state.close();
});
test("rename with a locally deleted source restores remote content", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["A.md", "a"]]));
  const b = await device(remote, session);
  await a.engine.push("A.md", utf8("a"), 1);
  await b.engine.pull();
  a.files.delete("A.md");
  await a.engine.change({ kind: "delete", path: "A.md" });
  expect(a.state.files.has("A.md")).toBe(false);
  b.files.delete("A.md");
  b.files.set("C.md", "a");
  await b.engine.change({ kind: "rename", from: "A.md", to: "C.md" });
  await a.engine.pull();
  expect(a.files.get("C.md")).toBe("a");
  expect(a.state.files.has("C.md")).toBe(true);
  expect((await a.state.getSeen())?.[b.engine.deviceId]).toBe(1);
  a.state.close();
  b.state.close();
});
test("multiple remote commits on same competing branch coalesce into one inbox entry", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.md", "base"]]));
  const b = await device(remote, session);
  await a.engine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  b.files.set("x.md", "local");
  const stamp = 1_700_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(stamp);
  try {
    a.files.set("x.md", "remote1");
    await a.engine.push("x.md", utf8("remote1"), 2);
    a.files.set("x.md", "remote2");
    await a.engine.push("x.md", utf8("remote2"), 3);
  } finally {
    clock.mockRestore();
  }
  await b.engine.pull();
  expect([...b.files.keys()]).toEqual(["x.md"]);
  expect(b.files.get("x.md")).toBe("local");
  const inbox = b.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].mode).toBe("local-held");
  const loaded = await loadConflict(b.engine, inbox[0]);
  expect(loaded.currentText).toBe("local");
  expect(loaded.otherText).toBe("remote2");
  await resolveConflict(b.engine, inbox[0].id, { kind: "concat" });
  expect(b.files.get("x.md")).toBe("local\n\nremote2");
  expect(b.state.getConflicts()).toEqual([]);
  await a.engine.pull();
  expect(a.files.get("x.md")).toBe("local\n\nremote2");
  expect(a.state.getConflicts()).toEqual([]);
  b.state.close();
  a.state.close();
});
test("case collision loser rename is pushed back and converges", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["Note.md", "A"]]));
  const b = await device(remote, session, new Map([["note.md", "B"]]));
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await a.engine.push("Note.md", utf8("A"), 1);
    now = 2000;
    await b.engine.push("note.md", utf8("B"), 2);
    now = 3000;
    const cycle = new Cycle(b.engine, b.disk);
    await cycle.run(new AbortController().signal);
  } finally {
    clock.mockRestore();
  }
  const conflict = [...b.files.keys()].find((key) =>
    key.includes(".case-conflict-")
  );
  if (!conflict) throw new Error("Missing case conflict copy");
  expect(b.files.get("Note.md")).toBe("A");
  expect(b.files.get(conflict)).toBe("B");
  expect(b.state.files.has("note.md")).toBe(false);
  expect(b.state.files.has(conflict)).toBe(true);
  expect(await b.state.pending()).toEqual([]);
  const obj = await remote.get(commitKey(b.engine.deviceId, 2));
  if (!obj) throw new Error("Missing rename commit");
  const commit = await readCommit(
    session,
    new Uint8Array(obj.body),
    b.engine.deviceId,
    2
  );
  expect(commit.ops).toMatchObject([
    { kind: "rename", from: "note.md", to: conflict },
  ]);
  const c = await device(remote, session);
  const cCycle = new Cycle(c.engine, c.disk);
  await cCycle.run(new AbortController().signal);
  expect(c.files.get("Note.md")).toBe("A");
  expect(c.files.get(conflict)).toBe("B");
  expect(c.files.size).toBe(2);
  expect(await c.state.pending()).toEqual([]);
  a.state.close();
  b.state.close();
  c.state.close();
});
test("rename-target conflict is persisted before disk changes and survives crash", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["A.md", "a"]]));
  const b = await device(remote, session);
  await a.engine.push("A.md", utf8("a"), 1);
  await b.engine.pull();
  a.files.set("B.md", "b");
  b.files.delete("A.md");
  b.files.set("B.md", "a");
  await b.engine.change({ kind: "rename", from: "A.md", to: "B.md" });
  const original = a.disk.apply;
  let crashed = false;
  a.disk.apply = async (op, content, expected) => {
    if (!crashed && op.kind === "delete" && op.path === "B.md") {
      crashed = true;
      throw new Error("crash");
    }
    return original(op, content, expected);
  };
  await expect(a.engine.pull()).rejects.toThrow("crash");
  const inbox = a.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].kind).toBe("rename-target");
  expect(inbox[0].other.inlineBase64).toBeTruthy();
  expect(a.files.get("B.md")).toBe("b");
  expect(a.files.get("A.md")).toBe("a");
  await a.engine.pull();
  expect(a.files.get("B.md")).toBe("a");
  expect(a.files.has("A.md")).toBe(false);
  expect(a.state.getConflicts()).toHaveLength(1);
  a.state.close();
  b.state.close();
});
test("conflict stays in inbox until resolution push succeeds", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.bin", "base"]]));
  const b = await device(remote, session);
  await a.engine.push("x.bin", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    a.files.set("x.bin", "left");
    await a.engine.push("x.bin", utf8("left"), 1);
    now = 2000;
    b.files.set("x.bin", "right");
    await b.engine.push("x.bin", utf8("right"), 2);
    now = 3000;
    await a.engine.pull();
    expect(a.state.getConflicts()).toHaveLength(1);
    const [entry] = a.state.getConflicts();
    remote.before = (call) => {
      if (call.method === "put") throw new Error("offline");
    };
    await expect(
      resolveConflict(a.engine, entry.id, { kind: "take-other" })
    ).rejects.toThrow("offline");
    expect(a.state.getConflicts()).toHaveLength(1);
    remote.before = undefined;
    await resolveConflict(a.engine, entry.id, { kind: "take-other" });
    expect(a.state.getConflicts()).toEqual([]);
    await b.engine.pull();
    expect(a.files.get("x.bin")).toBe("left");
    expect(b.files.get("x.bin")).toBe("left");
  } finally {
    clock.mockRestore();
  }
  a.state.close();
  b.state.close();
});
test("persisted concat resolution resumes after reopen without duplicated append", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["x.md", "base"]]);
  const diskA = diskOf(filesA);
  const stateA = await StateStore.open("conflict-retry-a");
  const aEngine = await SyncEngine.open(remote, stateA, session, diskA);
  const a = { state: stateA, disk: diskA, engine: aEngine, files: filesA };
  const b = await device(remote, session);
  await a.engine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    a.files.set("x.md", "left");
    await a.engine.push("x.md", utf8("left"), 1);
    now = 2000;
    b.files.set("x.md", "right");
    await b.engine.push("x.md", utf8("right"), 2);
    now = 3000;
    await a.engine.pull();
    expect(a.state.getConflicts()).toHaveLength(1);
    const [entry] = a.state.getConflicts();
    remote.before = (call) => {
      if (call.method === "put") throw new Error("offline");
    };
    await expect(
      resolveConflict(a.engine, entry.id, { kind: "concat" })
    ).rejects.toThrow("offline");
    expect(a.files.get("x.md")).toBe("right\n\nleft");
    expect(await a.state.getResolution()).toMatchObject({
      entryId: entry.id,
      path: "x.md",
      phase: "pushing",
    });
    expect(await a.state.outbox()).toHaveLength(1);
    a.state.close();
    const reopened = await StateStore.open("conflict-retry-a");
    const engine = await SyncEngine.open(remote, reopened, session, a.disk);
    remote.before = undefined;
    const result = await resolveConflict(engine, entry.id, { kind: "concat" });
    expect(result).toEqual({ path: "x.md", copyPath: undefined });
    expect(a.files.get("x.md")).toBe("right\n\nleft");
    expect(reopened.getConflicts()).toEqual([]);
    expect(await reopened.getResolution()).toBeUndefined();
    expect(await reopened.outbox()).toEqual([]);
    await b.engine.pull();
    expect(b.files.get("x.md")).toBe("right\n\nleft");
    expect(b.state.getConflicts()).toEqual([]);
    reopened.close();
  } finally {
    clock.mockRestore();
  }
  b.state.close();
});
test("conflict retry preserves edits made after an interrupted resolution", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["x.md", "base"]]);
  const diskA = diskOf(filesA);
  const stateA = await StateStore.open("conflict-edit-a");
  const aEngine = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await device(remote, session);
  await aEngine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("x.md", "left");
    await aEngine.push("x.md", utf8("left"), 1);
    now = 2000;
    b.files.set("x.md", "right");
    await b.engine.push("x.md", utf8("right"), 2);
    now = 3000;
    await aEngine.pull();
    expect(stateA.getConflicts()).toHaveLength(1);
    const [entry] = stateA.getConflicts();
    remote.before = (call) => {
      if (call.method === "put") throw new Error("offline");
    };
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "concat" })
    ).rejects.toThrow("offline");
    filesA.set("x.md", `${filesA.get("x.md")}\nnew edit`);
    remote.before = undefined;
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "concat" })
    ).rejects.toThrow("再次修改");
    expect(filesA.get("x.md")).toBe("right\n\nleft\nnew edit");
    expect(stateA.getConflicts()).toHaveLength(1);
    expect(await stateA.getResolution()).toBeUndefined();
    expect(await stateA.outbox()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  b.state.close();
});
test("conflict retry rejects when the reserved main sequence was consumed", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["x.md", "base"]]);
  const diskA = diskOf(filesA);
  const stateA = await StateStore.open("conflict-seq-a");
  const aEngine = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await device(remote, session);
  await aEngine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("x.md", "left");
    await aEngine.push("x.md", utf8("left"), 1);
    now = 2000;
    b.files.set("x.md", "right");
    await b.engine.push("x.md", utf8("right"), 2);
    now = 3000;
    await aEngine.pull();
    const [entry] = stateA.getConflicts();
    const spy = vi
      .spyOn(aEngine, "pushResolution")
      .mockRejectedValueOnce(new Error("crash"));
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "concat" })
    ).rejects.toThrow("crash");
    const saved = await stateA.getResolution();
    if (!saved?.mainSeq) throw new Error("Missing reserved sequence");
    spy.mockRestore();
    await stateA.commit({ resolution: null });
    await aEngine.push("other.md", utf8("unrelated"), 1);
    await stateA.commit({ resolution: saved });
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "concat" })
    ).rejects.toThrow("内容与预期不一致");
    expect(stateA.getConflicts()).toHaveLength(1);
    expect(await stateA.getResolution()).toBeUndefined();
    const obj = await remote.get(commitKey(aEngine.deviceId, saved.mainSeq));
    if (!obj) throw new Error("Missing unrelated commit");
    const commit = await readCommit(
      session,
      new Uint8Array(obj.body),
      aEngine.deviceId,
      saved.mainSeq
    );
    expect(commit.ops).toMatchObject([{ kind: "put", path: "other.md" }]);
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  b.state.close();
});
test("conflict retry rejects when the reserved copy sequence was consumed", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["x.md", "base"]]);
  const diskA = diskOf(filesA);
  const stateA = await StateStore.open("conflict-copy-seq-a");
  const aEngine = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await device(remote, session);
  await aEngine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("x.md", "left");
    await aEngine.push("x.md", utf8("left"), 1);
    now = 2000;
    b.files.set("x.md", "right");
    await b.engine.push("x.md", utf8("right"), 2);
    now = 3000;
    await aEngine.pull();
    const [entry] = stateA.getConflicts();
    const spy = vi
      .spyOn(aEngine, "pushResolution")
      .mockRejectedValueOnce(new Error("crash"));
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "save-copy" })
    ).rejects.toThrow("crash");
    const saved = await stateA.getResolution();
    if (!saved?.copySeq || !saved.copyPath)
      throw new Error("Missing reserved copy sequence");
    spy.mockRestore();
    await stateA.commit({ resolution: null });
    await aEngine.push("other.md", utf8("unrelated"), 1);
    await stateA.commit({ resolution: saved });
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "save-copy" })
    ).rejects.toThrow("内容与预期不一致");
    expect(stateA.getConflicts()).toHaveLength(1);
    expect(await stateA.getResolution()).toBeUndefined();
    expect(filesA.has(saved.copyPath)).toBe(true);
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  b.state.close();
});
test("pending resolution blocks snapshots and pushes and Cycle resumes it first", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map([["x.md", "base"]]);
  const diskA = diskOf(filesA);
  const stateA = await StateStore.open("conflict-cycle-a");
  const aEngine = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await device(remote, session);
  await aEngine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("x.md", "left");
    await aEngine.push("x.md", utf8("left"), 1);
    now = 2000;
    b.files.set("x.md", "right");
    await b.engine.push("x.md", utf8("right"), 2);
    now = 3000;
    await aEngine.pull();
    const [entry] = stateA.getConflicts();
    const spy = vi
      .spyOn(aEngine, "pushResolution")
      .mockRejectedValueOnce(new Error("crash"));
    await expect(
      resolveConflict(aEngine, entry.id, { kind: "concat" })
    ).rejects.toThrow("crash");
    const saved = await stateA.getResolution();
    if (!saved?.mainSeq) throw new Error("Missing reserved sequence");
    expect(await snapshotBlockReason(aEngine)).toBe("存在未完成的冲突解决操作");
    await expect(createSnapshot(aEngine)).rejects.toThrow("冲突解决");
    await expect(aEngine.push("other.md", utf8("blocked"), 1)).rejects.toThrow(
      "冲突解决"
    );
    await expect(aEngine.pull()).rejects.toThrow("冲突解决");
    spy.mockRestore();
    filesA.set("other.md", "z");
    const cycle = new Cycle(aEngine, diskA);
    cycle.notify("other.md");
    await cycle.run(new AbortController().signal);
    expect(stateA.getConflicts()).toEqual([]);
    expect(await stateA.getResolution()).toBeUndefined();
    expect(filesA.get("x.md")).toBe("right\n\nleft");
    const obj = await remote.get(commitKey(aEngine.deviceId, saved.mainSeq));
    if (!obj) throw new Error("Missing resolution commit");
    const commit = await readCommit(
      session,
      new Uint8Array(obj.body),
      aEngine.deviceId,
      saved.mainSeq
    );
    expect(commit.ops).toMatchObject([
      { kind: "put", path: "x.md", blob: { plainSha256: saved.mainSha256 } },
    ]);
    await b.engine.pull();
    expect(b.files.get("x.md")).toBe("right\n\nleft");
    expect(b.files.get("other.md")).toBe("z");
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  b.state.close();
});
test("failed local-held resolution never publishes a later edit during recovery", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.md", "base"]]));
  const b = await device(remote, session);
  await a.engine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  b.files.set("x.md", "local-new");
  a.files.set("x.md", "remote-new");
  await a.engine.push("x.md", utf8("remote-new"), 2);
  await b.engine.pull();
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(b.state.getConflicts()[0].mode).toBe("local-held");
  const [entry] = b.state.getConflicts();
  remote.before = (call) => {
    if (call.method === "put") throw new Error("offline");
  };
  await expect(
    resolveConflict(b.engine, entry.id, { kind: "concat" })
  ).rejects.toThrow("offline");
  expect(await b.state.getResolution()).toBeDefined();
  expect((await b.state.outbox()).length).toBeGreaterThan(0);
  b.files.set("x.md", `${b.files.get("x.md")}\nnew edit`);
  remote.before = undefined;
  const headsBefore = await remote.list("wugan/heads/");
  await expect(
    resolveConflict(b.engine, entry.id, { kind: "concat" })
  ).rejects.toThrow("再次修改");
  expect(b.files.get("x.md")).toBe("local-new\n\nremote-new\nnew edit");
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(await b.state.getResolution()).toBeUndefined();
  expect(await b.state.outbox()).toEqual([]);
  expect(await remote.list(`wugan/commits/${b.engine.deviceId}/`)).toEqual([]);
  expect(await remote.get(`wugan/heads/${b.engine.deviceId}.json`)).toBeNull();
  expect(await remote.list("wugan/heads/")).toEqual(headsBefore);
  const c = await device(remote, session);
  await c.engine.pull();
  expect(c.files.get("x.md")).toBe("remote-new");
  a.state.close();
  b.state.close();
  c.state.close();
});
test("conflict resolution rejects local edits made while the other version downloads", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.bin", "\0base"]]));
  const b = await device(remote, session);
  await a.engine.push("x.bin", utf8("\0base"), 1);
  await b.engine.pull();
  b.files.set("x.bin", "\0local");
  a.files.set("x.bin", "\0remote");
  await a.engine.push("x.bin", utf8("\0remote"), 2);
  await b.engine.pull();
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(b.state.getConflicts()[0].mode).toBe("local-held");
  const [entry] = b.state.getConflicts();
  const originalGet = remote.get.bind(remote);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const reachedGate = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const spy = vi
    .spyOn(remote, "get")
    .mockImplementation(async (key, options) => {
      if (key.startsWith("wugan/blobs/")) {
        reached();
        await gate;
      }
      return originalGet(key, options);
    });
  try {
    const pending = resolveConflict(b.engine, entry.id, {
      kind: "take-other",
    });
    await reachedGate;
    b.files.set("x.bin", "\0new edit");
    release();
    await expect(pending).rejects.toThrow("重新确认");
  } finally {
    release();
    spy.mockRestore();
  }
  expect(b.files.get("x.bin")).toBe("\0new edit");
  expect(b.files.get("x.bin")).not.toBe("\0remote");
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(await b.state.getResolution()).toBeUndefined();
  expect(await remote.list(`wugan/commits/${b.engine.deviceId}/`)).toEqual([]);
  expect(await remote.get(`wugan/heads/${b.engine.deviceId}.json`)).toBeNull();
  a.state.close();
  b.state.close();
});
test("incoming case collision loser is stored and renamed remotely", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const b = await device(remote, session, new Map([["note.md", "B"]]));
  const a = await device(remote, session, new Map([["Note.md", "A"]]));
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await b.engine.push("note.md", utf8("B"), 1);
    now = 2000;
    await a.engine.push("Note.md", utf8("A"), 1);
    now = 3000;
    await new Cycle(b.engine, b.disk).run(new AbortController().signal);
  } finally {
    clock.mockRestore();
  }
  const conflict = [...b.files.keys()].find((key) =>
    key.includes(".case-conflict-")
  );
  if (!conflict) throw new Error("Missing case conflict copy");
  expect(b.files.get("note.md")).toBe("B");
  expect(b.files.get(conflict)).toBe("A");
  expect(b.state.files.has("Note.md")).toBe(false);
  expect(b.state.files.has(conflict)).toBe(true);
  expect(await b.state.pending()).toEqual([]);
  const obj = await remote.get(commitKey(b.engine.deviceId, 2));
  if (!obj) throw new Error("Missing rename commit");
  const commit = await readCommit(
    session,
    new Uint8Array(obj.body),
    b.engine.deviceId,
    2
  );
  expect(commit.ops).toMatchObject([
    { kind: "rename", from: "Note.md", to: conflict },
  ]);
  a.state.close();
  b.state.close();
});
