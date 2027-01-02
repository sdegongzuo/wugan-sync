import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { commitKey, headKey } from "../src/sync/protocol";
import { connect } from "../src/sync/vault";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const disk: Disk = { async apply() {} };
test("OSS resumes a committed update without conditional PUT on an existing head", async () => {
  const remote = Object.assign(new FakeRemoteStore(), {
    supportsPutIfMatch: true,
  });
  const state = await StateStore.open("oss-head");
  const engine = await SyncEngine.open(
    remote,
    state,
    await connect(remote, "pw"),
    disk
  );
  const key = headKey(engine.deviceId);
  const put = remote.put.bind(remote);
  const writes = vi
    .spyOn(remote, "put")
    .mockImplementation(async (path, body, type, options) => {
      if (path === key && options?.ifMatch)
        throw new RemoteError(400, "NotImplemented");
      return put(path, body, type, options);
    });
  await engine.push("a.md", utf8("one"), 1);
  expect(
    writes.mock.calls.find(([path]) => path === key)?.[3]?.createOnly
  ).toBe(true);
  await expect(engine.push("a.md", utf8("two"), 2)).rejects.toThrow(
    "NotImplemented"
  );
  expect(await state.outbox()).toMatchObject([
    { state: "CommitUploaded", seq: 2 },
  ]);
  remote.supportsPutIfMatch = false;
  writes.mockClear();
  await engine.pull();
  expect(writes.mock.calls.map(([path]) => path)).toEqual([key]);
  expect(await state.outbox()).toHaveLength(0);
  expect((await state.getSeen())?.[engine.deviceId]).toBe(2);
  state.close();
});
test("simultaneous empty initialization converges and wrong password never overwrites", async () => {
  const remote = new FakeRemoteStore();
  const [a, b] = await Promise.all([
    connect(remote, "pw"),
    connect(remote, "pw"),
  ]);
  expect(a.vaultId).toBe(b.vaultId);
  await expect(connect(remote, "wrong")).rejects.toThrow("口令");
  expect(await remote.list("wugan/")).toHaveLength(1);
}, 10000);
test("provider without conditional create refuses initialization", async () => {
  const r = new FakeRemoteStore();
  r.before = (call) => {
    if (call.method === "put" && call.key === "wugan/vault.json")
      throw new RemoteError(501, "NotImplemented");
  };
  await expect(connect(r, "pw")).rejects.toThrow("不支持原子创建保护");
  expect(
    r.calls.filter((c) => c.method === "put" && c.key === "wugan/vault.json")
  ).toHaveLength(1);
  expect(await r.head("wugan/vault.json")).toBeNull();
});
test("OSS initialization refuses versioned or unverified buckets", async () => {
  for (const [versioning, pattern] of [
    ["enabled", /已开启/],
    ["suspended", /已暂停/],
    ["unknown", /无法核实/],
  ] as const) {
    const remote = Object.assign(new FakeRemoteStore(), {
      bucketVersioning: async () => versioning,
    });
    await expect(connect(remote, "pw")).rejects.toThrow(pattern);
    expect(await remote.get("wugan/vault.json")).toBeNull();
  }
  const disabled = Object.assign(new FakeRemoteStore(), {
    bucketVersioning: async () => "disabled" as const,
  });
  const session = await connect(disabled, "pw");
  const versioned = Object.assign(disabled, {
    bucketVersioning: async () => "enabled" as const,
  });
  await expect(connect(versioned, "pw")).resolves.toMatchObject({
    vaultId: session.vaultId,
  });
});
test("two vaults exchange encrypted notes and chunks, no-change probe only lists", async () => {
  const r = new FakeRemoteStore();
  const session = await connect(r, "pw");
  const a = await StateStore.open("sender");
  const b = await StateStore.open("receiver");
  const content = new Map<string, Bytes>();
  const x = await SyncEngine.open(r, a, session, disk);
  const y = await SyncEngine.open(r, b, await connect(r, "pw"), {
    async apply(op, data) {
      if (op.kind === "put" && data) content.set(op.path, data);
    },
  });
  expect((await y.pull()).commits).toBe(0);
  const big = new Uint8Array(CHUNK_SIZE + 2);
  big[CHUNK_SIZE] = 42;
  await x.push("é.md", utf8("hello"), 1);
  await x.push("a.bin", big, 2);
  expect((await y.pull()).commits).toBe(2);
  expect(content.get("é.md")).toEqual(utf8("hello"));
  expect(await sha256(content.get("a.bin") ?? utf8(""))).toBe(
    await sha256(big)
  );
  await y.push("é.md", utf8("你好"), 3);
  expect((await x.pull()).commits).toBe(1);
  expect(a.files.get("é.md")?.blob).toEqual(b.files.get("é.md")?.blob);
  const spy = vi.spyOn(IDBDatabase.prototype, "transaction");
  r.calls.length = 0;
  try {
    expect((await x.pull()).commits).toBe(0);
    expect(
      r.calls
        .filter((c) => !c.key.startsWith("wugan/retired/"))
        .map((c) => c.key)
    ).toEqual(["wugan/heads/"]);
    expect(spy.mock.calls.filter((c) => c[1] === "readwrite")).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
  a.close();
  b.close();
}, 10000);
test("failed disk writes and gaps never advance seen", async () => {
  const r = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session = { keys, vaultId: crypto.randomUUID() };
  const a = await StateStore.open("gapA");
  const b = await StateStore.open("gapB");
  const x = await SyncEngine.open(r, a, session, disk);
  const y = await SyncEngine.open(r, b, session, {
    async apply() {
      throw new Error("disk full");
    },
  });
  await x.push("x.md", utf8("x"), 1);
  await expect(y.pull()).rejects.toThrow("disk full");
  expect(await b.getSeen()).toBeUndefined();
  await r.delete(commitKey(x.deviceId, 1));
  await expect(y.pull()).rejects.toThrow("Missing commit");
  expect(await b.getSeen()).toBeUndefined();
  a.close();
  b.close();
});
