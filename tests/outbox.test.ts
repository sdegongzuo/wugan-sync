import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { packFile } from "../src/crypto/blob";
import { decode, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import { SyncEngine } from "../src/sync/engine";
import { commitKey, headKey } from "../src/sync/protocol";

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
    expect(row.blobs[0].targetBlobIds.length).toBeLessThanOrEqual(3);
    state.close();
    remote.after = undefined;
    remote.calls.length = 0;
    state = await StateStore.open(name);
    const restarted = await SyncEngine.open(remote, state, session, disk);
    await restarted.recover();
    expect(await state.outbox()).toEqual([]);
    expect((await state.getSeen())?.[e.deviceId]).toBe(1);
    const expected: string[] = [];
    await packFile(
      keys,
      session.vaultId,
      data,
      {
        fileSeedBase64: row.blobs[0].fileSeedBase64,
        plainSha256: row.blobs[0].plainSha256,
      },
      async ({ blobId }) => {
        expected.push(blobId);
      }
    );
    expect(expected.slice(0, row.blobs[0].targetBlobIds.length)).toEqual(
      row.blobs[0].targetBlobIds
    );
    expect(
      (await remote.list("wugan/blobs/"))
        .map((o) => o.key.split("/").pop())
        .sort()
    ).toEqual(expected.sort());
    expect(
      remote.calls.filter(
        (c) => c.method === "put" && c.key.includes("/blobs/")
      )
    ).toHaveLength(Math.max(0, 4 - n));
    state.close();
  }
);
test("lazy edits are read on demand and split into commits by byte budget", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("lazy-batch");
  const files = new Map([
    ["a.md", utf8("a")],
    ["b.md", utf8("b")],
  ]);
  const reads: string[] = [];
  const disk = {
    async apply() {},
    async read(path: string) {
      reads.push(path);
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  const commits = await e.applyBatch([
    { path: "a.md", size: 9 * 1024 * 1024, mtimeMs: 1 },
    { path: "b.md", size: 9 * 1024 * 1024, mtimeMs: 1 },
  ]);
  expect(commits).toHaveLength(2);
  expect(reads).toEqual(["a.md", "b.md"]);
  expect(commits.map((c) => c.seq)).toEqual([1, 2]);
  expect(
    commits.map((c) => c.ops.map((op) => (op.kind === "put" ? op.path : "")))
  ).toEqual([["a.md"], ["b.md"]]);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  expect(state.files.has("a.md")).toBe(true);
  expect(state.files.has("b.md")).toBe(true);
  expect(await state.outbox()).toEqual([]);
  state.close();
});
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
  const stale = await packFile(
    keys,
    session.vaultId,
    utf8("old"),
    {
      fileSeedBase64: old.blobs[0].fileSeedBase64,
      plainSha256: old.blobs[0].plainSha256,
    },
    async () => {}
  );
  if (stale.kind !== "single") throw new Error("Expected single");
  expect(await remote.head(`wugan/blobs/${stale.blobId}`)).toBeNull();
  const current = state.files.get("x")?.blob;
  if (current?.kind !== "single") throw new Error("Expected single");
  expect(current.blobId).not.toBe(stale.blobId);
  expect(await remote.head(`wugan/blobs/${current.blobId}`)).not.toBeNull();
  state.close();
});
test("late head request cannot overwrite a newer head", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("late-head");
  const e = await SyncEngine.open(remote, state, session, {
    async apply() {},
  });
  const original = remote.put.bind(remote);
  let delayed: (() => Promise<void>) | undefined;
  let intercepted = false;
  remote.put = async (key, body, contentType, options) => {
    if (!intercepted && key === headKey(e.deviceId)) {
      intercepted = true;
      const captured = body.slice(0);
      delayed = async () => {
        try {
          await original(key, captured, contentType, options);
        } catch {}
      };
      throw new RemoteError(408);
    }
    return original(key, body, contentType, options);
  };
  await expect(e.push("a", utf8("a"), 1)).rejects.toMatchObject({
    status: 408,
  });
  expect(await state.outbox()).toHaveLength(1);
  await e.recover();
  await e.push("b", utf8("b"), 2);
  const headText = async () => {
    const obj = await remote.get(headKey(e.deviceId));
    if (!obj) throw new Error("Missing head");
    return JSON.parse(decode(new Uint8Array(obj.body))) as {
      latestSeq: number;
    };
  };
  expect((await headText()).latestSeq).toBe(2);
  await delayed?.();
  expect((await headText()).latestSeq).toBe(2);
  expect((await state.getSeen())?.[e.deviceId]).toBe(2);
  expect(await state.outbox()).toEqual([]);
  state.close();
});
test("batched outbox recovers multiple files after crash", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("batch-crash");
  const first = utf8("a");
  const second = utf8("b");
  const files = new Map([
    ["a.md", first],
    ["b.md", second],
  ]);
  const disk = {
    async apply() {},
    async read(path: string) {
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  let puts = 0;
  remote.after = (c) => {
    if (c.method === "put" && c.key.includes("/blobs/") && ++puts === 2)
      throw new Error("crash");
  };
  await expect(
    e.applyBatch([
      { path: "a.md", data: first, mtimeMs: 1 },
      { path: "b.md", data: second, mtimeMs: 1 },
    ])
  ).rejects.toThrow("crash");
  const [row] = await state.outbox();
  expect(row.blobs).toHaveLength(2);
  state.close();
  remote.after = undefined;
  const reopened = await StateStore.open("batch-crash");
  const restarted = await SyncEngine.open(remote, reopened, session, disk);
  await restarted.recover();
  expect(await reopened.outbox()).toEqual([]);
  expect(reopened.files.has("a.md")).toBe(true);
  expect(reopened.files.has("b.md")).toBe(true);
  expect(await remote.list("wugan/blobs/")).toHaveLength(2);
  reopened.close();
});
