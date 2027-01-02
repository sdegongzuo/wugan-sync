import { expect, test, vi } from "vitest";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import type { Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  loadConflict,
  overwriteFileFromRemote,
  remoteOverwritePlan,
  resolveAllConflictsWithRemote,
  resolveConflict,
  resolveConflictWithRemote,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { commitKey, readCommit } from "../src/sync/protocol";
import {
  createSnapshot,
  snapshotBlockReason,
} from "../src/sync/snapshot-manager";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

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
function winDiskOf(files: Map<string, string>): Disk & {
  files: Map<string, string>;
  list: () => { path: string; size: number; mtimeMs: number }[];
  read: NonNullable<Disk["read"]>;
} {
  const find = (path: string) =>
    [...files.keys()].find((key) => key.toLowerCase() === path.toLowerCase());
  const base = diskOf(files);
  return {
    ...base,
    async read(path) {
      const key = find(path);
      if (key === undefined) return null;
      return { data: utf8(files.get(key)!), mtimeMs: 1 };
    },
    async apply(op, content) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        for (const key of [...files.keys()])
          if (key.toLowerCase() === op.path.toLowerCase() && key !== op.path)
            files.delete(key);
        files.set(op.path, decode(content));
      } else if (op.kind === "delete") {
        const key = find(op.path);
        if (key !== undefined) files.delete(key);
      } else {
        const from = find(op.from);
        if (from === undefined) throw new Error("missing rename source");
        const to = find(op.to);
        if (to !== undefined && to !== from)
          throw new Error("Destination file already exists!");
        const text = files.get(from)!;
        files.delete(from);
        files.set(op.to, text);
      }
    },
  };
}
async function winDevice(
  remote: FakeRemoteStore,
  session: Session,
  files = new Map<string, string>()
) {
  const state = await StateStore.open(crypto.randomUUID());
  const disk = winDiskOf(files);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, disk, engine, files };
}
test("rename onto an existing target preserves displaced content in conflict inbox without vault pollution", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
    if (!crashed && op.kind === "delete" && op.path === "A.md") {
      crashed = true;
      throw new Error("crash");
    }
    return original(op, content, expected);
  };
  await expect(a.engine.pull()).rejects.toThrow("crash");
  expect(crashed).toBe(true);
  const inbox = a.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].kind).toBe("rename-target");
  expect(inbox[0].mode).toBe("local-held");
  expect(inbox[0].current.inlineBytesKey).toBeTruthy();
  const inboxBytes = await a.state.readConflictVersionBytes(
    inbox[0].id,
    "current"
  );
  expect(inboxBytes).toEqual(new TextEncoder().encode("b"));
  expect(inbox[0].other.blob).toBeTruthy();
  expect(a.files.get("B.md")).toBe("b");
  expect(a.files.get("A.md")).toBe("a");
  await a.engine.pull();
  expect(a.files.get("B.md")).toBe("b");
  expect(a.files.has("A.md")).toBe(false);
  expect(a.state.getConflicts()).toHaveLength(1);
  a.state.close();
  b.state.close();
});
test("conflict stays in inbox until resolution push succeeds", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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

test("remoteOverwritePlan picks remote version without reverting converged remote winners", () => {
  const hash = "0".repeat(64);
  const localVersion = {
    deviceId: "self",
    createdAtMs: 1000,
    plainSha256: hash,
    plainSize: 4,
  };
  const remoteVersion = {
    deviceId: "other",
    createdAtMs: 2000,
    plainSha256: "1".repeat(64),
    plainSize: 6,
  };
  expect(
    remoteOverwritePlan(
      {
        id: "1",
        path: "a.md",
        kind: "edit",
        mode: "local-held",
        current: localVersion,
        other: remoteVersion,
        detectedAtMs: 3000,
      },
      "self"
    )
  ).toEqual({
    action: "take-other",
    version: remoteVersion,
    changesDisk: true,
  });
  expect(
    remoteOverwritePlan(
      {
        id: "2",
        path: "b.md",
        kind: "edit",
        mode: "converged",
        current: remoteVersion,
        other: localVersion,
        detectedAtMs: 3000,
      },
      "self"
    )
  ).toEqual({
    action: "keep-current",
    version: remoteVersion,
    changesDisk: false,
  });
  expect(
    remoteOverwritePlan(
      {
        id: "3",
        path: "c.md",
        kind: "edit",
        mode: "converged",
        current: localVersion,
        other: remoteVersion,
        detectedAtMs: 3000,
      },
      "self"
    )
  ).toEqual({
    action: "take-other",
    version: remoteVersion,
    changesDisk: true,
  });
});

test("batch remote overwrite resolves all local-held and converged conflicts and keeps partial progress on failure", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(
    remote,
    session,
    new Map([
      ["a.bin", "\0base-a"],
      ["b.bin", "\0base-b"],
      ["c.bin", "\0base-c"],
    ])
  );
  const b = await device(remote, session);
  await a.engine.push("a.bin", utf8("\0base-a"), 1);
  await a.engine.push("b.bin", utf8("\0base-b"), 1);
  await a.engine.push("c.bin", utf8("\0base-c"), 1);
  await b.engine.pull();

  b.files.set("a.bin", "\0local-a");
  b.files.set("b.bin", "\0local-b");
  b.files.set("c.bin", "\0local-c");
  a.files.set("a.bin", "\0remote-a");
  a.files.set("b.bin", "\0remote-b");
  a.files.set("c.bin", "\0remote-c");
  await a.engine.push("a.bin", utf8("\0remote-a"), 2);
  await a.engine.push("b.bin", utf8("\0remote-b"), 2);
  await a.engine.push("c.bin", utf8("\0remote-c"), 2);
  await b.engine.pull();

  const conflicts = b.state.getConflicts();
  expect(conflicts).toHaveLength(3);

  const single = conflicts.find((c) => c.path === "a.bin");
  if (!single) throw new Error("missing a.bin conflict");
  await resolveConflictWithRemote(b.engine, single.id);
  expect(b.files.get("a.bin")).toBe("\0remote-a");
  expect(b.state.getConflicts()).toHaveLength(2);

  const remaining = b.state.getConflicts();
  const progress: string[] = [];
  const batch = await resolveAllConflictsWithRemote(
    b.engine,
    remaining.map((c) => c.id),
    undefined,
    (done, total, path) => {
      if (path) progress.push(`${done}/${total}:${path}`);
    }
  );
  expect(batch.failed).toBeUndefined();
  expect(batch.resolved.sort()).toEqual(["b.bin", "c.bin"]);
  expect(progress).toHaveLength(2);
  expect(b.files.get("b.bin")).toBe("\0remote-b");
  expect(b.files.get("c.bin")).toBe("\0remote-c");
  expect(b.state.getConflicts()).toEqual([]);

  await a.engine.pull();
  expect(a.state.getConflicts()).toEqual([]);
  expect(a.files.get("a.bin")).toBe("\0remote-a");
  expect(a.files.get("b.bin")).toBe("\0remote-b");
  expect(a.files.get("c.bin")).toBe("\0remote-c");

  b.files.set("b.bin", "\0local-b-2");
  b.files.set("c.bin", "\0local-c-2");
  a.files.set("b.bin", "\0remote-b-2");
  a.files.set("c.bin", "\0remote-c-2");
  await a.engine.push("b.bin", utf8("\0remote-b-2"), 3);
  await a.engine.push("c.bin", utf8("\0remote-c-2"), 3);
  await b.engine.pull();
  const secondRound = b.state
    .getConflicts()
    .sort((x, y) => (x.path < y.path ? -1 : 1));
  expect(secondRound.map((c) => c.path)).toEqual(["b.bin", "c.bin"]);
  const origApply = b.disk.apply.bind(b.disk);
  const applySpy = vi
    .spyOn(b.disk, "apply")
    .mockImplementation(async (op, content, expected) => {
      if (op.kind === "put" && op.path === "c.bin")
        throw new Error("simulated disk failure");
      return origApply(op, content, expected);
    });
  try {
    const partial = await resolveAllConflictsWithRemote(
      b.engine,
      secondRound.map((c) => c.id)
    );
    expect(partial.resolved).toEqual(["b.bin"]);
    expect(partial.failed?.path).toBe("c.bin");
  } finally {
    applySpy.mockRestore();
  }
  expect(b.files.get("b.bin")).toBe("\0remote-b-2");
  expect(b.files.get("c.bin")).toBe("\0local-c-2");
  expect(b.state.getConflicts().map((c) => c.path)).toEqual(["c.bin"]);

  const resumed = await resolveAllConflictsWithRemote(
    b.engine,
    b.state.getConflicts().map((c) => c.id)
  );
  expect(resumed.failed).toBeUndefined();
  expect(resumed.resolved).toEqual(["c.bin"]);
  expect(b.files.get("c.bin")).toBe("\0remote-c-2");
  expect(b.state.getConflicts()).toEqual([]);
  a.state.close();
  b.state.close();
});

test("overwriteFileFromRemote pulls latest remote content, resolves active conflicts, and protects untracked local files", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  const b = await device(remote, session);
  await a.engine.push("note.md", utf8("v1"), 1);
  await b.engine.pull();

  b.files.set("note.md", "dirty local edit");
  const commitsBefore = await remote.list(
    `wugan/commits/${b.engine.deviceId}/`
  );
  const overwritten = await overwriteFileFromRemote(b.engine, "note.md");
  expect(overwritten).toEqual({
    path: "note.md",
    status: "overwritten",
    deviceId: a.engine.deviceId,
  });
  expect(b.files.get("note.md")).toBe("v1");
  expect(await remote.list(`wugan/commits/${b.engine.deviceId}/`)).toEqual(
    commitsBefore
  );

  const unchanged = await overwriteFileFromRemote(b.engine, "note.md");
  expect(unchanged.status).toBe("unchanged");

  a.files.set("note.md", "v2 from A");
  await a.engine.push("note.md", utf8("v2 from A"), 2);
  b.files.set("note.md", "dirty v2 from B");
  const resolved = await overwriteFileFromRemote(b.engine, "note.md");
  expect(resolved.status).toBe("resolved-conflict");
  expect(resolved.deviceId).toBe(a.engine.deviceId);
  expect(b.files.get("note.md")).toBe("v2 from A");
  expect(b.state.getConflicts()).toEqual([]);

  b.files.set("only-local.md", "do not delete me");
  await expect(
    overwriteFileFromRemote(b.engine, "only-local.md")
  ).rejects.toThrow("云端暂无此文件");
  expect(b.files.get("only-local.md")).toBe("do not delete me");
  a.state.close();
  b.state.close();
});

test("concurrent case-variant rename targets on fold-colliding disk do not block and converge", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await winDevice(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await winDevice(remote, session);
  await a.engine.push("甲.md", utf8("甲"), 1);
  await a.engine.push("乙.md", utf8("乙"), 2);
  await b.engine.pull();
  a.files.delete("甲.md");
  a.files.set("Shared.md", "甲");
  await a.engine.change({ kind: "rename", from: "甲.md", to: "Shared.md" });
  b.files.delete("乙.md");
  b.files.set("shared.md", "乙");
  await b.engine.change({ kind: "rename", from: "乙.md", to: "shared.md" });
  for (let round = 0; round < 3; round++) {
    await new Cycle(a.engine, a.disk).run(new AbortController().signal);
    await new Cycle(b.engine, b.disk).run(new AbortController().signal);
  }
  const snapshot = (files: Map<string, string>) =>
    [...files.entries()].sort(([left], [right]) => left.localeCompare(right));
  expect(snapshot(b.files)).toEqual(snapshot(a.files));
  expect([...a.files.values()].sort()).toEqual(["乙", "甲"].sort());
  expect(a.files.size).toBe(2);
  expect(await a.state.pending()).toEqual([]);
  expect(await b.state.pending()).toEqual([]);
  expect(a.state.getConflicts()).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  a.state.close();
  b.state.close();
});

test("concurrent different files renamed to the same path expose symmetric current and other versions", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await device(remote, session);
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await a.engine.push("甲.md", utf8("甲"), 1);
    await a.engine.push("乙.md", utf8("乙"), 2);
    await b.engine.pull();
    a.files.delete("甲.md");
    a.files.set("共同目标.md", "甲");
    now = 2000;
    await a.engine.change({
      kind: "rename",
      from: "甲.md",
      to: "共同目标.md",
    });
    b.files.delete("乙.md");
    b.files.set("共同目标.md", "乙");
    now = 3000;
    await b.engine.change({
      kind: "rename",
      from: "乙.md",
      to: "共同目标.md",
    });
    await a.engine.pull();
    await b.engine.pull();
  } finally {
    clock.mockRestore();
  }
  expect([...a.files.keys()]).toEqual(["共同目标.md"]);
  expect([...b.files.keys()]).toEqual(["共同目标.md"]);
  expect(a.files.get("共同目标.md")).toBe("乙");
  expect(b.files.get("共同目标.md")).toBe("乙");
  const conflictsA = a.state.getConflicts();
  const conflictsB = b.state.getConflicts();
  expect(conflictsA).toHaveLength(1);
  expect(conflictsB).toHaveLength(1);
  expect(conflictsA[0].kind).toBe("rename-target");
  expect(conflictsB[0].kind).toBe("rename-target");
  const hashA = await sha256(utf8("甲"));
  const hashB = await sha256(utf8("乙"));
  expect(conflictsA[0].current.plainSha256).toBe(hashB);
  expect(conflictsA[0].other.plainSha256).toBe(hashA);
  expect(conflictsB[0].current.plainSha256).toBe(hashB);
  expect(conflictsB[0].other.plainSha256).toBe(hashA);
  await resolveConflict(b.engine, conflictsB[0].id, { kind: "concat" });
  expect(b.files.get("共同目标.md")).toContain("乙");
  expect(b.files.get("共同目标.md")).toContain("甲");
  await a.engine.pull();
  expect(a.files.get("共同目标.md")).toBe(b.files.get("共同目标.md"));
  expect(a.state.getConflicts()).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  a.state.close();
  b.state.close();
});

test("staggered rename collision holds local content on the later device and resolves with save-copy", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await device(remote, session);
  await a.engine.push("甲.md", utf8("甲"), 1);
  await a.engine.push("乙.md", utf8("乙"), 2);
  await b.engine.pull();
  a.files.delete("甲.md");
  a.files.set("共同目标.md", "甲");
  await a.engine.change({ kind: "rename", from: "甲.md", to: "共同目标.md" });
  b.files.delete("乙.md");
  b.files.set("共同目标.md", "乙");
  await b.engine.pull();
  expect(b.files.get("共同目标.md")).toBe("乙");
  expect(a.files.get("共同目标.md")).toBe("甲");
  const held = b.state.getConflicts();
  expect(held).toHaveLength(1);
  expect(held[0].kind).toBe("rename-target");
  expect(held[0].mode).toBe("local-held");
  expect(held[0].current.inlineBytesKey).toBeTruthy();
  expect(held[0].other.blob).toBeTruthy();
  const loaded = await loadConflict(b.engine, held[0]);
  expect(loaded.currentText).toBe("乙");
  expect(loaded.otherText).toBe("甲");
  expect(a.state.getConflicts()).toEqual([]);
  const resolved = await resolveConflict(b.engine, held[0].id, {
    kind: "save-copy",
  });
  expect(resolved.path).toBe("共同目标.md");
  expect(b.files.get("共同目标.md")).toBe("乙");
  expect(resolved.copyPath).toBeTruthy();
  expect(b.files.get(resolved.copyPath!)).toBe("甲");
  await a.engine.pull();
  expect(a.files.get("共同目标.md")).toBe("乙");
  expect(a.files.get(resolved.copyPath!)).toBe("甲");
  expect(a.state.getConflicts()).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  a.state.close();
  b.state.close();
});

test("rename with locally modified source and absent target keeps edit at source and materializes remote target", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session);
  const b = await device(remote, session);
  a.files.set("p.md", "base");
  await a.engine.push("p.md", utf8("base"), 1);
  await b.engine.pull();
  expect(b.files.get("p.md")).toBe("base");
  b.files.set("p.md", "local edit");
  a.files.delete("p.md");
  a.files.set("q.md", "base");
  await a.engine.change({ kind: "rename", from: "p.md", to: "q.md" });
  await b.engine.pull();
  expect(b.files.get("q.md")).toBe("base");
  expect(b.files.get("p.md")).toBe("local edit");
  expect(b.state.files.get("q.md")?.blob.plainSha256).toBe(
    await sha256(utf8("base"))
  );
  expect(b.state.files.has("p.md")).toBe(false);
  for (let round = 0; round < 3; round++) {
    await new Cycle(a.engine, a.disk).run(new AbortController().signal);
    await new Cycle(b.engine, b.disk).run(new AbortController().signal);
  }
  expect(a.files.get("q.md")).toBe("base");
  expect(a.files.get("p.md")).toBe("local edit");
  expect(b.files.get("q.md")).toBe("base");
  expect(b.files.get("p.md")).toBe("local edit");
  expect(a.state.getConflicts()).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  a.state.close();
  b.state.close();
});

test("P1-5: winning device publishes losing rename even when losing publisher stays permanently offline, and fresh device C converges", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await winDevice(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await winDevice(remote, session);
  await a.engine.push("甲.md", utf8("甲"), 1);
  await a.engine.push("乙.md", utf8("乙"), 2);
  await b.engine.pull();

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    // caseCollision 按时间戳早者为胜方：A(2000) 胜，B(3000) 落败
    now = 2000;
    a.files.delete("甲.md");
    a.files.set("Shared.md", "甲");
    await a.engine.change({ kind: "rename", from: "甲.md", to: "Shared.md" });

    now = 3000;
    b.files.delete("乙.md");
    b.files.set("shared.md", "乙");
    await b.engine.change({ kind: "rename", from: "乙.md", to: "shared.md" });
  } finally {
    clock.mockRestore();
  }

  // B 发布后永久离线，仅由 A 运行 Cycle 完成 pull + flushPending
  await new Cycle(a.engine, a.disk).run(new AbortController().signal);
  expect(await a.state.pending()).toEqual([]);
  expect(a.state.files.has("Shared.md")).toBe(true);
  expect(a.state.files.has("shared.md")).toBe(false);
  const conflictCopyPath = [...a.files.keys()].find((p) =>
    p.includes(".case-conflict-")
  );
  expect(conflictCopyPath).toBeDefined();
  expect(a.files.get("Shared.md")).toBe("甲");
  expect(a.files.get(conflictCopyPath!)).toBe("乙");

  // 第三台全新设备 C（即使 B 从不再上线）直接拉取远端即可与 A 逐文件一致
  const c = await winDevice(remote, session);
  await new Cycle(c.engine, c.disk).run(new AbortController().signal);
  const snapshot = (files: Map<string, string>) =>
    [...files.entries()].sort(([left], [right]) => left.localeCompare(right));
  expect(snapshot(c.files)).toEqual(snapshot(a.files));
  expect(c.state.getConflicts()).toEqual([]);

  a.state.close();
  b.state.close();
  c.state.close();
});

test("P1-5: read-only device keeps authentic remote baseline on case-collision rename and converges without touching winner when writable device resolves", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await winDevice(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await winDevice(remote, session);
  const ro = await winDevice(remote, session);
  ro.engine.writeBlockedReason = "只读模式";

  await a.engine.push("甲.md", utf8("甲"), 1);
  await a.engine.push("乙.md", utf8("乙"), 2);
  await b.engine.pull();
  await ro.engine.pull();

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    // caseCollision 按时间戳早者为胜方：A(2000) 胜，B(3000) 落败
    now = 2000;
    a.files.delete("甲.md");
    a.files.set("Shared.md", "甲");
    await a.engine.change({ kind: "rename", from: "甲.md", to: "Shared.md" });

    now = 3000;
    b.files.delete("乙.md");
    b.files.set("shared.md", "乙");
    await b.engine.change({ kind: "rename", from: "乙.md", to: "shared.md" });
  } finally {
    clock.mockRestore();
  }

  // 只读端先拉取 A/B 并发提交：不得宣称远端已改名为 .case-conflict-*，应保留真实远端路径与独立大小写别名
  await ro.engine.pull();
  expect(ro.state.files.has("Shared.md")).toBe(true);
  expect(ro.state.files.has("shared.md")).toBe(true);
  const roAliases = await ro.state.getCaseAliases();
  expect(roAliases["shared.md"]?.localPath).toContain(".case-conflict-");
  expect(ro.files.get("Shared.md")).toBe("甲");
  expect(ro.files.get(roAliases["shared.md"]!.localPath)).toBe("乙");

  // 随后可写端 A 推进远端改名裁决，只读端再次拉取后收敛且胜方 Shared.md 完好无损
  await new Cycle(a.engine, a.disk).run(new AbortController().signal);
  await ro.engine.pull();
  expect(ro.files.get("Shared.md")).toBe("甲");
  expect([...ro.files.values()].sort()).toEqual(["乙", "甲"].sort());
  expect(ro.state.files.has("shared.md")).toBe(false);
  expect((await ro.state.getCaseAliases())["shared.md"]).toBeUndefined();

  a.state.close();
  b.state.close();
  ro.state.close();
});

test("R2 P0-2: read-only case-collision copy local edits survive remote put/delete/rename and local deletes follow 3-way contract", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await winDevice(
    remote,
    session,
    new Map([
      ["甲.md", "甲"],
      ["乙.md", "乙"],
    ])
  );
  const b = await winDevice(remote, session);
  const ro = await winDevice(remote, session);
  ro.engine.writeBlockedReason = "只读模式";

  await a.engine.push("甲.md", utf8("甲"), 1);
  await a.engine.push("乙.md", utf8("乙"), 2);
  await b.engine.pull();
  await ro.engine.pull();

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    now = 2000;
    a.files.delete("甲.md");
    a.files.set("Shared.md", "甲");
    await a.engine.change({ kind: "rename", from: "甲.md", to: "Shared.md" });

    now = 3000;
    b.files.delete("乙.md");
    b.files.set("shared.md", "乙");
    await b.engine.change({ kind: "rename", from: "乙.md", to: "shared.md" });
  } finally {
    clock.mockRestore();
  }

  // 只读端拉取形成独立 caseAliases 正式别名（不混入 scopeSkipped）
  await ro.engine.pull();
  const roAliases = await ro.state.getCaseAliases();
  expect(roAliases["shared.md"]?.localPath).toContain(".case-conflict-");
  expect((await ro.state.getScopeSkipped())["shared.md"]).toBeUndefined();
  const copyPath = roAliases["shared.md"]!.localPath;
  expect(ro.files.get(copyPath)).toBe("乙");

  // 1. 只读端用户修改副本为独有内容 L，远端 B 继续发布 put(B2)：严禁覆盖 L，必须持久保全为 local-held
  ro.files.set(copyPath, "本地独有编辑-L");
  b.files.set("shared.md", "远端更新-B2");
  await b.engine.push("shared.md", utf8("远端更新-B2"), 4000);
  await ro.engine.pull();

  expect(ro.files.get(copyPath)).toBe("本地独有编辑-L");
  expect(ro.files.get("Shared.md")).toBe("甲");
  const editConflict = ro.state
    .getConflicts()
    .find((c) => c.path === copyPath && c.mode === "local-held");
  expect(editConflict).toBeDefined();
  expect(
    await ro.state.readConflictVersionBytes(editConflict!.id, "current")
  ).toEqual(utf8("本地独有编辑-L"));
  // 别名仍保持原已物化摘要（乙），后续远端再次提交同样不会误判为未修改
  expect((await ro.state.getCaseAliases())["shared.md"]?.localPath).toBe(
    copyPath
  );

  // 2. 远端 B 再发布 delete(shared.md)：遵循 Modify > Delete，不得删除本地编辑 L
  b.files.delete("shared.md");
  await b.engine.change({ kind: "delete", path: "shared.md" });
  await ro.engine.pull();
  expect(ro.files.get(copyPath)).toBe("本地独有编辑-L");
  expect(ro.files.get("Shared.md")).toBe("甲");
  expect((await ro.state.getCaseAliases())["shared.md"]).toBeUndefined();

  // 3. 重新构造 case-collision 后，只读端编辑副本为 L2，远端直接 rename 到新路径：L2 绝不被覆盖
  const ro2 = await winDevice(remote, session);
  ro2.engine.writeBlockedReason = "只读模式";
  await ro2.engine.pull();

  let now2 = 5000;
  const clock2 = vi.spyOn(Date, "now").mockImplementation(() => now2);
  try {
    now2 = 5000;
    a.files.set("CaseTwo.md", "胜方2");
    await a.engine.push("CaseTwo.md", utf8("胜方2"), 5000);
    now2 = 6000;
    b.files.set("casetwo.md", "落败2");
    await b.engine.push("casetwo.md", utf8("落败2"), 6000);
  } finally {
    clock2.mockRestore();
  }
  await ro2.engine.pull();
  const copyPath2 = (await ro2.state.getCaseAliases())["casetwo.md"]!.localPath;
  ro2.files.set(copyPath2, "本地独有编辑-L2");
  b.files.delete("casetwo.md");
  b.files.set("renamed-loser.md", "落败2");
  await b.engine.change({
    kind: "rename",
    from: "casetwo.md",
    to: "renamed-loser.md",
  });
  await ro2.engine.pull();
  expect(ro2.files.get(copyPath2)).toBe("本地独有编辑-L2");
  expect(ro2.files.get("renamed-loser.md")).toBe("落败2");
  expect(ro2.files.get("CaseTwo.md")).toBe("胜方2");
  const renConflict = ro2.state
    .getConflicts()
    .find((c) => c.path === copyPath2 && c.mode === "local-held");
  expect(renConflict).toBeDefined();
  expect(
    await ro2.state.readConflictVersionBytes(renConflict!.id, "current")
  ).toEqual(utf8("本地独有编辑-L2"));

  // 4. 只读端删除副本后：远端发同内容 put 不静默复活，发新内容 put(B2) 按 Modify > Delete 落盘
  const ro3 = await winDevice(remote, session);
  ro3.engine.writeBlockedReason = "只读模式";
  await ro3.engine.pull();
  let now3 = 7000;
  const clock3 = vi.spyOn(Date, "now").mockImplementation(() => now3);
  try {
    now3 = 7000;
    a.files.set("DelCase.md", "胜方3");
    await a.engine.push("DelCase.md", utf8("胜方3"), 7000);
    now3 = 8000;
    b.files.set("delcase.md", "落败3");
    await b.engine.push("delcase.md", utf8("落败3"), 8000);
  } finally {
    clock3.mockRestore();
  }
  await ro3.engine.pull();
  const copyPath3 = (await ro3.state.getCaseAliases())["delcase.md"]!.localPath;
  ro3.files.delete(copyPath3);
  b.files.set("delcase.md", "落败3-新版本");
  await b.engine.push("delcase.md", utf8("落败3-新版本"), 8500);
  await ro3.engine.pull();
  expect(ro3.files.get(copyPath3)).toBe("落败3-新版本");

  a.state.close();
  b.state.close();
  ro.state.close();
  ro2.state.close();
  ro3.state.close();
});

test("R2 P0-2: writable pending window shares 3-way protection and plain scopeSkipped rename-source is never treated as case alias", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await winDevice(remote, session);
  const b = await winDevice(remote, session);
  const w = await winDevice(remote, session);

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    now = 2000;
    a.files.set("Win.md", "胜方A");
    await a.engine.push("Win.md", utf8("胜方A"), 2000);
    now = 3000;
    b.files.set("win.md", "落败B1");
    await b.engine.push("win.md", utf8("落败B1"), 3000);
  } finally {
    clock.mockRestore();
  }

  // 可写端仅执行 pull（模拟 flushPending 尚未运行前的断电窗口）
  await w.engine.pull();
  const wAliases = await w.state.getCaseAliases();
  expect(wAliases["win.md"]?.localPath).toContain(".case-conflict-");
  const copyPath = wAliases["win.md"]!.localPath;
  expect((await w.state.pending()).some((p) => p.op.kind === "rename")).toBe(
    true
  );

  // 断电窗口内用户编辑副本为独有内容 L，同时远端 B 发布新版本 B2
  w.files.set(copyPath, "可写端窗口编辑-L");
  b.files.set("win.md", "落败B2");
  await b.engine.push("win.md", utf8("落败B2"), 3500);

  // 可写端恢复后运行完整 Cycle：L 不得被 B2 覆盖，且落盘与 conflict-bytes 均完好保留
  await new Cycle(w.engine, w.disk).run(new AbortController().signal);
  expect(w.files.get(copyPath)).toBe("可写端窗口编辑-L");
  expect(w.files.get("Win.md")).toBe("胜方A");
  const c = w.state
    .getConflicts()
    .find((entry) => entry.path === copyPath && entry.mode === "local-held");
  expect(c).toBeDefined();
  expect(await w.state.readConflictVersionBytes(c!.id, "current")).toEqual(
    utf8("可写端窗口编辑-L")
  );

  // 普通 scopeSkipped (kind: "rename-source", target: "other.md") 绝不能被误判为大小写别名
  a.files.set("plain.md", "orig");
  await a.engine.push("plain.md", utf8("orig"), 4000);
  await w.engine.pull();
  w.files.set("other-target.md", "独立目标内容");
  await w.state.commit({
    scopeSkipped: {
      ...(await w.state.getScopeSkipped()),
      "plain.md": {
        kind: "rename-source",
        target: "other-target.md",
        materializedSha256: await sha256(utf8("orig")),
      },
    },
  });
  a.files.delete("plain.md");
  await a.engine.change({ kind: "delete", path: "plain.md" });
  await w.engine.pull();
  expect(w.files.get("other-target.md")).toBe("独立目标内容");

  a.state.close();
  b.state.close();
  w.state.close();
});

test("R3 P0-1 Counterexample A: ignoring conflict copy path before flushPending keeps caseAlias alive and pushes zero commits on cold-start Cycle", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await winDevice(remote, session);
  const b = await winDevice(remote, session);
  const c = await winDevice(remote, session);

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    now = 2000;
    a.files.set("Shared.md", "内容-A");
    await a.engine.push("Shared.md", utf8("内容-A"), 2000);
    now = 3000;
    b.files.set("shared.md", "内容-B");
    await b.engine.push("shared.md", utf8("内容-B"), 3000);
  } finally {
    clock.mockRestore();
  }

  // 可写端 C 仅完成 pull：落盘胜方 Shared.md=A 与落败副本 copyPath=B，持久化 pending rename + caseAlias
  await c.engine.pull();
  const copyPath = (await c.state.getCaseAliases())["shared.md"]?.localPath;
  expect(copyPath).toContain(".case-conflict-");
  expect((await c.state.pending()).some((p) => p.op.kind === "rename")).toBe(
    true
  );
  expect(c.files.get("Shared.md")).toBe("内容-A");
  expect(c.files.get(copyPath!)).toBe("内容-B");

  // 崩溃重启后用户把冲突副本路径加入忽略规则，再冷启动运行两轮完整 Cycle
  c.disk.ignored = (p) => p === copyPath;
  const seenBefore = { ...(await c.state.getSeen()) };
  const summary1 = await new Cycle(c.engine, c.disk).run(
    new AbortController().signal
  );
  const summary2 = await new Cycle(c.engine, c.disk).run(
    new AbortController().signal
  );

  // 1. pending 撤销后 caseAliases 仍完好保留；零误推送/零删远端；双文件字节完好
  expect(summary1.pushed).toBe(0);
  expect(summary2.pushed).toBe(0);
  expect(await c.state.pending()).toEqual([]);
  expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(
    copyPath
  );
  expect((await c.state.getSeen())?.[c.engine.deviceId] ?? 0).toBe(
    seenBefore[c.engine.deviceId] ?? 0
  );
  expect(c.state.files.get("Shared.md")?.blob.plainSha256).toBe(
    await sha256(utf8("内容-A"))
  );
  expect(c.state.files.get("shared.md")?.blob.plainSha256).toBe(
    await sha256(utf8("内容-B"))
  );
  expect(c.files.get("Shared.md")).toBe("内容-A");
  expect(c.files.get(copyPath!)).toBe("内容-B");

  // 2. 后续远端真实删除 shared.md 时，C 安全注销别名且绝不触碰胜方 Shared.md 或被忽略的副本
  b.files.delete("shared.md");
  await b.engine.change({ kind: "delete", path: "shared.md" });
  const summary3 = await new Cycle(c.engine, c.disk).run(
    new AbortController().signal
  );
  expect(summary3.pushed).toBe(0);
  expect((await c.state.getCaseAliases())["shared.md"]).toBeUndefined();
  expect(c.state.files.has("shared.md")).toBe(false);
  expect(c.files.get("Shared.md")).toBe("内容-A");
  expect(c.files.get(copyPath!)).toBe("内容-B");

  a.state.close();
  b.state.close();
  c.state.close();
});

test("R7 P0-1: independent remote file landing on an active alias physical path never shares it; deleting either side leaves the other intact", async () => {
  for (const sameDigest of [true, false]) {
    for (const delSide of ["logical", "independent"] as const) {
      const label = `${sameDigest ? "same" : "diff"}-del-${delSide}`;
      const remote = new FakeRemoteStore();
      const keys = await createEnvelopeKeysOnly();
      const session = { keys, vaultId: crypto.randomUUID() };
      const a = await winDevice(remote, session);
      const b = await winDevice(remote, session);
      const c = await winDevice(remote, session);
      const d = await device(remote, session);

      let now = 2000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        a.files.set("Shared.md", "内容-A");
        await a.engine.push("Shared.md", utf8("内容-A"), 2000);
        now = 3000;
        b.files.set("shared.md", "内容-B");
        await b.engine.push("shared.md", utf8("内容-B"), 3000);
      } finally {
        clock.mockRestore();
      }

      await c.engine.pull();
      const copyPath = (await c.state.getCaseAliases())["shared.md"]!.localPath;
      c.disk.ignored = (p) => p === copyPath;
      await new Cycle(c.engine, c.disk).run(new AbortController().signal);
      expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(
        copyPath
      );
      c.disk.ignored = undefined;

      // 另一设备合法新增与别名物理路径 Q 同名的独立文件（同/异摘要）
      const independentText = sameDigest ? "内容-B" : "独立-X";
      await d.engine.pull();
      d.files.set(copyPath, independentText);
      await d.engine.push(copyPath, utf8(independentText), 4000);

      const s1 = await new Cycle(c.engine, c.disk).run(
        new AbortController().signal
      );
      expect(s1.pushed, label).toBe(0);
      const aliases = await c.state.getCaseAliases();
      expect(aliases["shared.md"]?.localPath, label).toBe(copyPath);
      const moved = aliases[copyPath];
      expect(moved, label).toBeDefined();
      expect(moved!.localPath.toLowerCase(), label).not.toBe(
        copyPath.toLowerCase()
      );
      expect(c.files.get(copyPath), label).toBe("内容-B");
      expect(c.files.get(moved!.localPath), label).toBe(independentText);
      expect(c.state.files.has(copyPath), label).toBe(true);
      expect(c.state.files.has("shared.md"), label).toBe(true);

      if (delSide === "logical") {
        b.files.delete("shared.md");
        await b.engine.change({ kind: "delete", path: "shared.md" });
      } else {
        d.files.delete(copyPath);
        await d.engine.change({ kind: "delete", path: copyPath });
      }
      const s2 = await new Cycle(c.engine, c.disk).run(
        new AbortController().signal
      );
      expect(s2.pushed, label).toBe(0);
      if (delSide === "logical") {
        expect((await c.state.getCaseAliases())["shared.md"], label).toBe(
          undefined
        );
        expect(c.state.files.has("shared.md"), label).toBe(false);
        expect(c.state.files.has(copyPath), label).toBe(true);
        expect(c.files.get(moved!.localPath), label).toBe(independentText);
      } else {
        expect((await c.state.getCaseAliases())[copyPath], label).toBe(
          undefined
        );
        expect(c.state.files.has(copyPath), label).toBe(false);
        expect(c.files.has(moved!.localPath), label).toBe(false);
        expect(c.state.files.has("shared.md"), label).toBe(true);
        expect(c.files.get(copyPath), label).toBe("内容-B");
      }
      expect(c.files.get("Shared.md"), label).toBe("内容-A");
      expect(d.files.has(moved!.localPath), label).toBe(false);

      a.state.close();
      b.state.close();
      c.state.close();
      d.state.close();
    }
  }
}, 30_000);

test("R3 P0-1 Counterexample B: remote rename of case-aliased loser into ignored or oversized target never deletes winner even with identical content and protects edited copy", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await winDevice(remote, session);
  const b = await winDevice(remote, session);
  const c = await winDevice(remote, session);
  const cEdited = await winDevice(remote, session);
  const cOversized = await winDevice(remote, session);
  c.disk.ignored = (p) => p.startsWith("ignored-dir/");
  cEdited.disk.ignored = (p) => p.startsWith("ignored-dir/");
  cOversized.disk.exceedsLimit = (_size, p) => p === "huge-target.md";
  cOversized.disk.size = async (p) => {
    const f = await cOversized.disk.read(p);
    return f ? f.data.length : null;
  };

  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    // 故意让胜方 Shared.md 与落败方 shared.md 内容完全相同（同摘要 A）
    now = 2000;
    a.files.set("Shared.md", "同内容-A");
    await a.engine.push("Shared.md", utf8("同内容-A"), 2000);
    now = 3000;
    b.files.set("shared.md", "同内容-A");
    await b.engine.push("shared.md", utf8("同内容-A"), 3000);
  } finally {
    clock.mockRestore();
  }

  await c.engine.pull();
  await cEdited.engine.pull();
  await cOversized.engine.pull();
  const copyClean = (await c.state.getCaseAliases())["shared.md"]!.localPath;
  const copyEdited = (await cEdited.state.getCaseAliases())["shared.md"]!
    .localPath;
  const copyOversized = (await cOversized.state.getCaseAliases())["shared.md"]!
    .localPath;
  cEdited.files.set(copyEdited, "本机副本独有编辑-L");

  // 远端 B 将 shared.md 改名至 ignored-dir/moved.md（触发 c/cEdited 的 targetSkipped 分支）
  b.files.delete("shared.md");
  b.files.set("ignored-dir/moved.md", "同内容-A");
  await b.engine.change({
    kind: "rename",
    from: "shared.md",
    to: "ignored-dir/moved.md",
  });

  await c.engine.pull();
  await cEdited.engine.pull();

  // 1. 未修改副本：胜方 Shared.md 毫发无损，副本被干净清理，别名已注销，冷启动 Cycle 零误提交
  expect(c.files.get("Shared.md")).toBe("同内容-A");
  expect(c.files.has(copyClean)).toBe(false);
  expect((await c.state.getCaseAliases())["shared.md"]).toBeUndefined();
  expect((await c.state.getScopeSkipped())["ignored-dir/moved.md"]?.kind).toBe(
    "rename-target"
  );
  const cSummary = await new Cycle(c.engine, c.disk).run(
    new AbortController().signal
  );
  expect(cSummary.pushed).toBe(0);
  expect(c.files.get("Shared.md")).toBe("同内容-A");

  // 2. 已编辑副本：胜方 Shared.md 毫发无损，本地编辑 L 保留在磁盘并写入 local-held + conflict-bytes
  expect(cEdited.files.get("Shared.md")).toBe("同内容-A");
  expect(cEdited.files.get(copyEdited)).toBe("本机副本独有编辑-L");
  expect((await cEdited.state.getCaseAliases())["shared.md"]).toBeUndefined();
  const heldConflict = cEdited.state
    .getConflicts()
    .find((entry) => entry.path === copyEdited && entry.mode === "local-held");
  expect(heldConflict).toBeDefined();
  expect(
    await cEdited.state.readConflictVersionBytes(heldConflict!.id, "current")
  ).toEqual(utf8("本机副本独有编辑-L"));

  // 3. 超限目标分支（targetSkipped via scopeExceeds）：同样不删胜方，标记 cloud-only 并清理未改副本
  const remote2 = new FakeRemoteStore();
  const a2 = await winDevice(remote2, session);
  const b2 = await winDevice(remote2, session);
  const c2 = await winDevice(remote2, session);
  c2.disk.exceedsLimit = (_size, p) => p === "huge-target.md";
  c2.disk.size = async (p) => {
    const f = await c2.disk.read(p);
    return f ? f.data.length : null;
  };
  const clock2 = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    now = 4000;
    a2.files.set("Large.md", "大文件同内容");
    await a2.engine.push("Large.md", utf8("大文件同内容"), 4000);
    now = 5000;
    b2.files.set("large.md", "大文件同内容");
    await b2.engine.push("large.md", utf8("大文件同内容"), 5000);
  } finally {
    clock2.mockRestore();
  }
  await c2.engine.pull();
  const copy2 = (await c2.state.getCaseAliases())["large.md"]!.localPath;
  b2.files.delete("large.md");
  b2.files.set("huge-target.md", "大文件同内容");
  await b2.engine.change({
    kind: "rename",
    from: "large.md",
    to: "huge-target.md",
  });
  await c2.engine.pull();
  expect(c2.files.get("Large.md")).toBe("大文件同内容");
  expect(c2.files.has(copy2)).toBe(false);
  expect((await c2.state.getCaseAliases())["large.md"]).toBeUndefined();
  expect(
    (await c2.state.getAttachmentState()).entries["huge-target.md"]?.status
  ).toBe("cloud-only");
  expect(copyOversized).toContain(".case-conflict-");

  a.state.close();
  b.state.close();
  c.state.close();
  cEdited.state.close();
  cOversized.state.close();
  a2.state.close();
  b2.state.close();
  c2.state.close();
});

test("R3 P1-1: flushPending re-verifies op.baseBlob after pull and blocks stale rename/delete when remote advanced A -> B", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await device(remote, session);
  const b = await device(remote, session);

  // 允许配置目录同步（提供 ignored 钩子以模拟真实同步范围）
  a.disk.ignored = () => false;
  b.disk.ignored = () => false;

  // 1. 远端先建立规范路径 .obsidian/app.json = A 与 .obsidian/hotkeys.json = A
  a.files.set(".obsidian/app.json", '{"v":"A"}');
  a.files.set(".obsidian/hotkeys.json", '{"hk":"A"}');
  await a.engine.push(".obsidian/app.json", utf8('{"v":"A"}'), 100);
  await a.engine.push(".obsidian/hotkeys.json", utf8('{"hk":"A"}'), 100);
  await b.engine.pull();

  const blobAppA = b.state.files.get(".obsidian/app.json")!.blob;
  const blobHkA = b.state.files.get(".obsidian/hotkeys.json")!.blob;

  // 2. B 在迁移时拥有带 baseBlob=A 的旧路径 rename 与 delete 待办；迁移时规范路径仍为 A，允许迁移保留
  await b.state.commit({
    pending: [
      {
        opId: "pend-rename-a",
        op: {
          kind: "rename",
          from: ".custom/app.json",
          to: ".custom/app-moved.json",
          baseBlob: blobAppA,
        },
        retries: 0,
        createdAtMs: 120,
      },
      {
        opId: "pend-delete-a",
        op: {
          kind: "delete",
          path: ".custom/hotkeys.json",
          baseBlob: blobHkA,
        },
        retries: 0,
        createdAtMs: 121,
      },
    ],
  });
  await b.state.migrateConfigPaths(".custom", "desktop");
  expect((await b.state.pending()).map((p) => p.opId).sort()).toEqual([
    "pend-delete-a",
    "pend-rename-a",
  ]);

  // 3. 在 B 尚未发布前，另一台设备 A 把两个规范文件更新为新版本 B
  a.files.set(".obsidian/app.json", '{"v":"B-new"}');
  a.files.set(".obsidian/hotkeys.json", '{"hk":"B-new"}');
  await a.engine.push(".obsidian/app.json", utf8('{"v":"B-new"}'), 200);
  await a.engine.push(".obsidian/hotkeys.json", utf8('{"hk":"B-new"}'), 200);

  // 4. B 运行 Cycle：先 pull 推进到 B，flushPending 写前复核 baseBlob 发现 A != B，必须撤销待办并落入 held
  const summary = await new Cycle(b.engine, b.disk).run(
    new AbortController().signal
  );
  expect(summary.pushed).toBe(0);
  expect(await b.state.pending()).toEqual([]);
  expect(b.files.get(".obsidian/app.json")).toBe('{"v":"B-new"}');
  expect(b.files.get(".obsidian/hotkeys.json")).toBe('{"hk":"B-new"}');
  expect(b.state.files.get(".obsidian/app.json")?.blob.plainSha256).toBe(
    await sha256(utf8('{"v":"B-new"}'))
  );
  expect(b.state.files.get(".obsidian/hotkeys.json")?.blob.plainSha256).toBe(
    await sha256(utf8('{"hk":"B-new"}'))
  );
  const retained = b.state
    .getRetainedUnrecovered()
    .filter((r) => r.sourceKind === "stale-pending-base-mismatch");
  expect(retained.map((r) => r.path).sort()).toEqual([
    ".obsidian/app.json",
    ".obsidian/hotkeys.json",
  ]);

  a.state.close();
  b.state.close();
});
