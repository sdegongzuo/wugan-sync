import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { commitKey } from "../src/sync/protocol";

const { keys, meta } = await createVault("pw");
const session = { keys, vaultId: meta.vaultId };
test("long offline draft restores swept objects before publishing", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("swept-draft");
  const data = utf8("old");
  const e = await SyncEngine.open(remote, state, session, {
    async apply() {},
    async read() {
      return { data, mtimeMs: 1 };
    },
  });
  remote.before = (c) => {
    if (c.method === "put" && c.key.includes("/commits/"))
      throw new Error("offline");
  };
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() - 40 * 86400000);
  try {
    await expect(e.push("x", data, 1)).rejects.toThrow("offline");
  } finally {
    clock.mockRestore();
  }
  remote.before = undefined;
  const [obj] = await remote.list("wugan/blobs/");
  await remote.delete(obj.key);
  await e.recover();
  expect(await remote.head(obj.key)).not.toBeNull();
  expect(await state.outbox()).toEqual([]);
  state.close();
});
test.each([1, 2, 3, 4, 5])(
  "lost response after PUT %i survives restart",
  async (n) => {
    const name = `crash-${n}`;
    const remote = new FakeRemoteStore();
    const data = new Uint8Array(CHUNK_SIZE + 1);
    const disk = {
      async apply() {},
      async read() {
        return { data, mtimeMs: 1 };
      },
    };
    let state = await StateStore.open(name);
    const e = await SyncEngine.open(remote, state, session, disk);
    let puts = 0;
    remote.after = (c) => {
      if (c.method === "put" && ++puts === n) throw new Error("crash");
    };
    await expect(e.push("x", data, 1)).rejects.toThrow("crash");
    const [row] = await state.outbox();
    expect(row.blobs[0].targetBlobIds).toHaveLength(3);
    state.close();
    remote.after = undefined;
    remote.calls.length = 0;
    state = await StateStore.open(name);
    const restarted = await SyncEngine.open(remote, state, session, disk);
    await restarted.recover();
    expect(await state.outbox()).toEqual([]);
    expect((await state.getSeen())?.[e.deviceId]).toBe(1);
    expect(
      (await remote.list("wugan/blobs/"))
        .map((o) => o.key.split("/").pop())
        .sort()
    ).toEqual([...row.blobs[0].targetBlobIds].sort());
    expect(
      remote.calls.filter(
        (c) => c.method === "put" && c.key.includes("/blobs/")
      )
    ).toHaveLength(Math.max(0, 4 - n));
    state.close();
  }
);
test("never replace a conflicting commit", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("collision");
  const e = await SyncEngine.open(remote, state, session, { async apply() {} });
  const key = commitKey(e.deviceId, 1);
  await remote.put(key, utf8("other").buffer, "binary");
  await expect(e.push("x", utf8("x"), 1)).rejects.toThrow("hash mismatch");
  await expect(e.recover()).rejects.toThrow("hash mismatch");
  expect(await remote.list("wugan/heads/")).toEqual([]);
  expect((await remote.get(key))?.body).toEqual(utf8("other").buffer);
  state.close();
});
test("a changed preparing file receives a fresh seed", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("changed");
  const e = await SyncEngine.open(remote, state, session, {
    async apply() {},
    async read() {
      return { data: utf8("new"), mtimeMs: 2 };
    },
  });
  remote.before = () => {
    throw new Error("offline");
  };
  await expect(e.push("x", utf8("old"), 1)).rejects.toThrow();
  const [old] = await state.outbox();
  remote.before = undefined;
  await e.recover();
  expect(state.files.get("x")?.mtimeMs).toBe(2);
  expect(
    await remote.head(`wugan/blobs/${old.blobs[0].targetBlobIds[0]}`)
  ).toBeNull();
  state.close();
});
