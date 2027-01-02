import { beforeAll, expect, test, vi } from "vitest";
import type { Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import type { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { commitKey, headKey, heads } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";
import type { VaultSession } from "../src/sync/vault";
import { restoreFiles } from "../tools/export";
import { createV2VaultSnapshot } from "./helpers/v2-fixture";

type Session = VaultSession;

function filesDisk(files: Map<string, string>) {
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: utf8(text).length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op: Op, data?: Bytes) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing content");
        files.set(op.path, decode(data));
      } else if (op.kind === "delete") files.delete(op.path);
      else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
  };
  return disk;
}
async function engineDevice(
  name: string,
  remote: FakeRemoteStore,
  session: Session,
  initial: Record<string, string> = {}
) {
  const files = new Map<string, string>(Object.entries(initial));
  const disk = filesDisk(files);
  const state = await StateStore.open(name);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { files, disk, state, engine };
}
let convV2Snap: Awaited<ReturnType<typeof createV2VaultSnapshot>>;
beforeAll(async () => {
  convV2Snap = await createV2VaultSnapshot({ password: "pw" });
}, 30_000);

async function freshConvRemote() {
  const c = await convV2Snap.clone(`conv-seed-${crypto.randomUUID()}`);
  c.state.close();
  return c;
}

async function assertConverged(
  remote: FakeRemoteStore,
  password: string,
  devices: { files: Map<string, string>; state: StateStore }[]
) {
  const exported = await restoreFiles(remote, password, {
    secretKeyText: convV2Snap.secretKeyEncoded,
  });
  const hashes = new Map<string, string>();
  for (const [path, file] of exported)
    hashes.set(path, await sha256(file.data));
  const paths = [...hashes.keys()].sort();
  for (const device of devices) {
    expect([...device.files.keys()].sort()).toEqual(paths);
    expect([...device.state.files.keys()].sort()).toEqual(paths);
    for (const [path, text] of device.files) {
      const hash = await sha256(utf8(text));
      expect(hash).toBe(hashes.get(path));
      expect(device.state.files.get(path)?.blob.plainSha256).toBe(hash);
    }
    expect(device.state.getConflicts()).toEqual([]);
  }
  return hashes;
}

test("three devices converge across concurrent edits, renames, deletes and folder moves", async () => {
  const { remote, session } = await freshConvRemote();
  const base = {
    "长文.md":
      "---\ntags: [日记]\n---\n\n第一段中文内容，用来测试段落合并。\n\n第二段中文内容，保持独立。\n\n```ts\nconst a = 1;\n```\n\n| 列1 | 列2 |\n| --- | --- |\n| a | b |\n",
    "docs/a.md": "A",
    "docs/b.md": "B",
    "old.md": "old content",
    "temp.md": "temp",
  };
  const filesA = new Map(Object.entries(base));
  const filesB = new Map<string, string>();
  const filesC = new Map<string, string>();
  const diskA = filesDisk(filesA);
  const diskB = filesDisk(filesB);
  const diskC = filesDisk(filesC);
  const stateA = await StateStore.open("conv-matrix-a");
  const stateB = await StateStore.open("conv-matrix-b");
  const stateC = await StateStore.open("conv-matrix-c");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  const c = await SyncEngine.open(remote, stateC, session, diskC);
  const cycleA = new Cycle(a, diskA);
  const cycleB = new Cycle(b, diskB);
  const cycleC = new Cycle(c, diskC);
  const signal = new AbortController().signal;
  await cycleA.run(signal);
  await cycleB.run(signal);
  await cycleC.run(signal);
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const first = filesA
      .get("长文.md")
      ?.replace("第一段中文内容", "第一段被甲修改");
    if (!first) throw new Error("missing base note");
    filesA.set("长文.md", first);
    await a.push("长文.md", utf8(first), 1);
    now = 2000;
    const second = filesB
      .get("长文.md")
      ?.replace("第二段中文内容", "第二段被乙修改");
    if (!second) throw new Error("missing base note");
    filesB.set("长文.md", second);
    await b.push("长文.md", utf8(second), 2);
    filesB.delete("old.md");
    filesB.set("renamed.md", "old content");
    cycleB.notify("renamed.md", "old.md");
    await cycleB.run(signal);
    now = 3000;
    filesC.delete("docs/a.md");
    filesC.set("archive/a.md", "A");
    filesC.set("docs/b.md", "B changed");
    filesC.delete("temp.md");
    cycleC.notify("archive/a.md", "docs/a.md");
    cycleC.notify("docs/b.md");
    cycleC.notify("temp.md");
    await cycleC.run(signal);
    for (let round = 0; round < 3; round++) {
      now += 1000;
      await cycleA.run(signal);
      await cycleB.run(signal);
      await cycleC.run(signal);
    }
  } finally {
    clock.mockRestore();
  }
  const merged = filesA.get("长文.md") ?? "";
  expect(merged).toContain("第一段被甲修改");
  expect(merged).toContain("第二段被乙修改");
  expect(filesA.has("old.md")).toBe(false);
  expect(filesA.get("renamed.md")).toBe("old content");
  expect(filesA.has("docs/a.md")).toBe(false);
  expect(filesA.get("archive/a.md")).toBe("A");
  expect(filesA.get("docs/b.md")).toBe("B changed");
  expect(filesA.has("temp.md")).toBe(false);
  await assertConverged(remote, "pw", [
    { files: filesA, state: stateA },
    { files: filesB, state: stateB },
    { files: filesC, state: stateC },
  ]);
  stateA.close();
  stateB.close();
  stateC.close();
});

test("retired device rotates identity and salvages its outbox without reviving the old head", async () => {
  const { remote, session } = await freshConvRemote();
  const a = await engineDevice("conv-retired-a", remote, session);
  const b = await engineDevice("conv-retired-b", remote, session);
  const c = await engineDevice("conv-retired-c", remote, session);
  a.files.set("a.md", "alpha");
  await a.engine.push("a.md", utf8("alpha"), 1);
  await b.engine.pull();
  const oldId = a.engine.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
  try {
    await createSnapshot(b.engine);
  } finally {
    clock.mockRestore();
  }
  remote.before = (call) => {
    if (call.method === "put" && call.key.includes("/commits/"))
      throw new Error("offline");
  };
  a.files.set("b.md", "beta");
  await expect(a.engine.push("b.md", utf8("beta"), 2)).rejects.toThrow(
    "offline"
  );
  expect(await a.state.outbox()).toHaveLength(1);
  remote.before = undefined;
  await remote.delete(headKey(oldId));
  await remote.delete(commitKey(oldId, 1));
  await a.engine.pull();
  const newId = a.engine.deviceId;
  expect(newId).not.toBe(oldId);
  expect(await remote.head(headKey(oldId))).toBeNull();
  expect(await a.state.outbox()).toEqual([]);
  expect(a.files.get("a.md")).toBe("alpha");
  expect(a.files.get("b.md")).toBe("beta");
  expect(a.state.files.has("a.md")).toBe(true);
  expect(a.state.files.has("b.md")).toBe(true);
  const newHead = await remote.get(headKey(newId));
  expect(newHead).not.toBeNull();
  expect(
    await remote.list(heads).then((list) => list.map((o) => o.key))
  ).toContain(headKey(newId));
  await b.engine.pull();
  await c.engine.pull();
  await assertConverged(remote, "pw", [
    { files: a.files, state: a.state },
    { files: b.files, state: b.state },
    { files: c.files, state: c.state },
  ]);
  a.state.close();
  b.state.close();
  c.state.close();
});

test("retired rotation crash before outbox cleanup resumes salvage after reopen", async () => {
  const { remote, session } = await freshConvRemote();
  const a = await engineDevice("conv-retire-crash-a1", remote, session);
  const b = await engineDevice("conv-retire-crash-b1", remote, session);
  const c = await engineDevice("conv-retire-crash-c1", remote, session);
  a.files.set("a.md", "alpha");
  await a.engine.push("a.md", utf8("alpha"), 1);
  await b.engine.pull();
  const oldId = a.engine.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
  try {
    await createSnapshot(b.engine);
  } finally {
    clock.mockRestore();
  }
  remote.before = (call) => {
    if (call.method === "put" && call.key.includes("/commits/"))
      throw new Error("offline");
  };
  a.files.set("b.md", "beta");
  await expect(a.engine.push("b.md", utf8("beta"), 2)).rejects.toThrow(
    "offline"
  );
  remote.before = undefined;
  await remote.delete(headKey(oldId));
  await remote.delete(commitKey(oldId, 1));
  const commit = a.state.commit.bind(a.state);
  a.state.commit = async (batch) => {
    await commit(batch);
    if (batch.deviceId && batch.salvage)
      throw new Error("crash after rotation");
  };
  await expect(a.engine.pull()).rejects.toThrow("crash after rotation");
  const salvage = await a.state.getSalvage();
  expect(salvage?.affected).toEqual(["b.md"]);
  expect(salvage?.oldSeqs).toHaveLength(1);
  expect(await a.state.outbox()).toHaveLength(1);
  a.state.close();
  const reopened = await StateStore.open("conv-retire-crash-a1");
  const recovered = await SyncEngine.open(remote, reopened, session, a.disk);
  expect(recovered.deviceId).not.toBe(oldId);
  await recovered.recover();
  expect(await reopened.getSalvage()).toBeUndefined();
  expect(await reopened.outbox()).toEqual([]);
  expect(await remote.head(headKey(oldId))).toBeNull();
  expect(await remote.get(headKey(recovered.deviceId))).not.toBeNull();
  await b.engine.pull();
  await c.engine.pull();
  await assertConverged(remote, "pw", [
    { files: a.files, state: reopened },
    { files: b.files, state: b.state },
    { files: c.files, state: c.state },
  ]);
  reopened.close();
  b.state.close();
  c.state.close();
});
test("retired rotation crash after old outbox cleanup still publishes salvage changes", async () => {
  const { remote, session } = await freshConvRemote();
  const a = await engineDevice("conv-retire-crash-a2", remote, session);
  const b = await engineDevice("conv-retire-crash-b2", remote, session);
  const c = await engineDevice("conv-retire-crash-c2", remote, session);
  a.files.set("a.md", "alpha");
  await a.engine.push("a.md", utf8("alpha"), 1);
  await b.engine.pull();
  const oldId = a.engine.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
  try {
    await createSnapshot(b.engine);
  } finally {
    clock.mockRestore();
  }
  remote.before = (call) => {
    if (call.method === "put" && call.key.includes("/commits/"))
      throw new Error("offline");
  };
  a.files.set("b.md", "beta");
  await expect(a.engine.push("b.md", utf8("beta"), 2)).rejects.toThrow(
    "offline"
  );
  remote.before = undefined;
  await remote.delete(headKey(oldId));
  await remote.delete(commitKey(oldId, 1));
  const commit = a.state.commit.bind(a.state);
  a.state.commit = async (batch) => {
    await commit(batch);
    if (
      batch.removeOutbox?.length &&
      batch.salvage &&
      batch.salvage.oldSeqs.length === 0
    )
      throw new Error("crash after outbox cleanup");
  };
  await expect(a.engine.pull()).rejects.toThrow("crash after outbox cleanup");
  expect(await a.state.getSalvage()).toEqual({
    affected: ["b.md"],
    oldSeqs: [],
  });
  expect(await a.state.outbox()).toEqual([]);
  a.state.close();
  const reopened = await StateStore.open("conv-retire-crash-a2");
  const recovered = await SyncEngine.open(remote, reopened, session, a.disk);
  await recovered.recover();
  expect(await reopened.getSalvage()).toBeUndefined();
  expect(await reopened.outbox()).toEqual([]);
  expect(await remote.get(headKey(recovered.deviceId))).not.toBeNull();
  await b.engine.pull();
  await c.engine.pull();
  await assertConverged(remote, "pw", [
    { files: a.files, state: reopened },
    { files: b.files, state: b.state },
    { files: c.files, state: c.state },
  ]);
  reopened.close();
  b.state.close();
  c.state.close();
});
test("salvage preserves local-held conflict paths for user resolution", async () => {
  const { remote, session } = await freshConvRemote();
  const a = await engineDevice("conv-salvage-held-a", remote, session);
  const b = await engineDevice("conv-salvage-held-b", remote, session);
  a.files.set("x.md", "base");
  await a.engine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  b.files.set("x.md", "local-new");
  a.files.set("x.md", "remote-new");
  await a.engine.push("x.md", utf8("remote-new"), 2);
  await b.engine.pull();
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(b.state.getConflicts()[0].mode).toBe("local-held");
  await b.state.commit({ salvage: { affected: ["x.md"], oldSeqs: [] } });
  await b.engine.recover();
  expect(await b.state.getSalvage()).toBeUndefined();
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(b.files.get("x.md")).toBe("local-new");
  expect(await remote.list(`wugan/commits/${b.engine.deviceId}/`)).toEqual([]);
  a.state.close();
  b.state.close();
});
test("device missing causal dependency enters snapshot catchup automatically", async () => {
  const { remote, session } = await freshConvRemote();
  const a = await engineDevice("conv-gap-a", remote, session);
  const b = await engineDevice("conv-gap-b", remote, session);
  const c = await engineDevice("conv-gap-c", remote, session);
  c.files.set("c.md", "from c");
  await c.engine.push("c.md", utf8("from c"), 1);
  a.files.set("a.md", "from a");
  await a.engine.push("a.md", utf8("from a"), 1);
  await b.engine.pull();
  const clock = vi.spyOn(Date, "now").mockReturnValue(7000);
  try {
    await createSnapshot(b.engine);
  } finally {
    clock.mockRestore();
  }
  b.files.set("b.md", "from b");
  await b.engine.push("b.md", utf8("from b"), 1);
  await remote.delete(headKey(a.engine.deviceId));
  await remote.delete(commitKey(a.engine.deviceId, 1));
  await c.engine.pull();
  expect(c.files.get("a.md")).toBe("from a");
  expect(c.files.get("b.md")).toBe("from b");
  expect(c.files.get("c.md")).toBe("from c");
  await b.engine.pull();
  await assertConverged(remote, "pw", [
    { files: b.files, state: b.state },
    { files: c.files, state: c.state },
  ]);
  a.state.close();
  b.state.close();
  c.state.close();
});
