import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { packFile } from "../src/crypto/blob";
import { decode, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import { SyncEngine } from "../src/sync/engine";
import { commitKey, headKey, readCommit } from "../src/sync/protocol";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const keys = await createEnvelopeKeysOnly();
const meta = { vaultId: crypto.randomUUID() };
const session = { keys, vaultId: meta.vaultId };
test.each([true, false])(
  "parallel blob transfer stays bounded and ordered, mobile=%s",
  async (mobile) => {
    const remote = new FakeRemoteStore();
    const state = await StateStore.open(`batch-send-${mobile}`);
    const other = await StateStore.open(`batch-get-${mobile}`);
    const sender = await SyncEngine.open(
      remote,
      state,
      session,
      { async apply() {} },
      mobile
    );
    const applied: string[] = [];
    const receiver = await SyncEngine.open(
      remote,
      other,
      session,
      {
        async apply(op) {
          if (op.kind === "put") applied.push(op.path);
        },
        size: () => null,
      },
      mobile
    );
    let active = 0,
      peak = 0;
    async function pause(key: string) {
      if (!key.includes("/blobs/")) return;
      peak = Math.max(peak, ++active);
      await new Promise((resolve) =>
        setTimeout(resolve, active === 1 ? 25 : 8)
      );
      active--;
    }
    const put = remote.put.bind(remote),
      get = remote.get.bind(remote);
    remote.put = async (...args) => {
      await pause(args[0]);
      return put(...args);
    };
    remote.get = async (...args) => {
      await pause(args[0]);
      return get(...args);
    };
    const files = Array.from({ length: 20 }, (_, i) => ({
      path: `${i}.txt`,
      mtimeMs: 1,
      data: utf8(String(i)),
    }));
    await sender.applyBatch(files);
    expect(peak).toBe(16);
    peak = 0;
    await receiver.pull();
    expect(peak).toBe(16);
    expect(applied).toEqual(files.map((f) => f.path));
    peak = 0;
    await sender.push("large", new Uint8Array(3 * CHUNK_SIZE + 1), 1);
    expect(peak).toBe(mobile ? 2 : 4);
    peak = 0;
    await receiver.pull();
    expect(peak).toBe(mobile ? 2 : 4);
    expect(applied[applied.length - 1]).toBe("large");
    state.close();
    other.close();
  }
);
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
    ).toHaveLength(3 - row.blobs[0].uploadedIndices.length);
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

test("excluded paths in an unpublished outbox task are dropped without reads", async () => {
  const remote = new FakeRemoteStore();
  const files = new Map([
    ["a.md", "alpha"],
    ["secret/x.md", "hidden"],
  ]);
  const state = await StateStore.open("excluded-outbox");
  const excluded = new Set<string>();
  const reads: string[] = [];
  const disk = {
    async apply() {},
    async read(path: string) {
      reads.push(path);
      if (excluded.has(path)) throw new Error("read excluded");
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    ignored: (path: string) => excluded.has(path),
    exceedsLimit: () => false,
    size: (path: string) => {
      const text = files.get(path);
      return text === undefined ? null : utf8(text).length;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  remote.before = (c) => {
    if (c.method === "put" && c.key.includes("/blobs/"))
      throw new Error("offline");
  };
  await expect(
    e.applyBatch([
      { path: "a.md", data: utf8("alpha"), mtimeMs: 1 },
      { path: "secret/x.md", data: utf8("hidden"), mtimeMs: 1 },
    ])
  ).rejects.toThrow("offline");
  remote.before = undefined;
  expect(await state.outbox()).toHaveLength(1);
  expect((await state.outbox())[0].commitSent).toBe(false);
  excluded.add("secret/x.md");
  const readsBefore = reads.length;
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect(state.files.has("a.md")).toBe(true);
  expect(state.files.has("secret/x.md")).toBe(false);
  expect(reads.slice(readsBefore)).not.toContain("secret/x.md");
  const commits = await remote.list("wugan/commits/");
  expect(commits).toHaveLength(1);
  const obj = await remote.get(commits[0].key);
  if (!obj) throw new Error("missing commit");
  const commit = await readCommit(
    session,
    new Uint8Array(obj.body),
    e.deviceId,
    1
  );
  expect(commit.ops.map((op) => (op.kind === "put" ? op.path : ""))).toEqual([
    "a.md",
  ]);
  state.close();
});

test("delayed excluded commit PUT keeps original sequence identity", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("delayed-commit");
  const files = new Map([
    ["a.md", utf8("a")],
    ["b.md", utf8("b")],
  ]);
  const excluded = new Set<string>();
  const disk = {
    async apply() {},
    async read(path: string) {
      if (excluded.has(path)) throw new Error("read excluded");
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
    ignored: (path: string) => excluded.has(path),
    exceedsLimit: () => false,
    size: (path: string) => {
      const data = files.get(path);
      return data ? data.length : null;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  const original = remote.put.bind(remote);
  let delayed: (() => Promise<void>) | undefined;
  let intercepted = false;
  remote.put = async (key, body, contentType, options) => {
    if (!intercepted && key === commitKey(e.deviceId, 1)) {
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
  await expect(e.push("a.md", utf8("a"), 1)).rejects.toMatchObject({
    status: 408,
  });
  const [row] = await state.outbox();
  expect(row.commitSent).toBe(true);
  excluded.add("a.md");
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  await delayed?.();
  files.set("b.md", utf8("b2"));
  await e.push("b.md", utf8("b2"), 2);
  expect((await state.getSeen())?.[e.deviceId]).toBe(2);
  expect(await state.outbox()).toEqual([]);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("legacy blobs-uploaded outbox without commitSent keeps sequence identity", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("legacy-commit");
  const files = new Map([
    ["a.md", utf8("a")],
    ["b.md", utf8("b")],
  ]);
  const excluded = new Set<string>();
  const disk = {
    async apply() {},
    async read(path: string) {
      if (excluded.has(path)) throw new Error("read excluded");
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
    ignored: (path: string) => excluded.has(path),
    exceedsLimit: () => false,
    size: (path: string) => {
      const data = files.get(path);
      return data ? data.length : null;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  const original = remote.put.bind(remote);
  let delayed: (() => Promise<void>) | undefined;
  let intercepted = false;
  remote.put = async (key, body, contentType, options) => {
    if (!intercepted && key === commitKey(e.deviceId, 1)) {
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
  await expect(e.push("a.md", utf8("a"), 1)).rejects.toMatchObject({
    status: 408,
  });
  const [row] = await state.outbox();
  expect(row.commitSent).toBe(true);
  const { commitSent: _sent, ...legacy } = row;
  await state.commit({ outbox: [legacy] });
  expect((await state.outbox())[0].commitSent).toBeUndefined();
  excluded.add("a.md");
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  await delayed?.();
  files.set("b.md", utf8("b2"));
  await e.push("b.md", utf8("b2"), 2);
  expect((await state.getSeen())?.[e.deviceId]).toBe(2);
  expect(await state.outbox()).toEqual([]);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("legacy preparing outbox with frozen commit keeps sequence identity", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("legacy-preparing-frozen");
  const files = new Map([
    ["a.md", utf8("a")],
    ["b.md", utf8("b")],
  ]);
  const excluded = new Set<string>();
  const disk = {
    async apply() {},
    async read(path: string) {
      if (excluded.has(path)) throw new Error("read excluded");
      const data = files.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
    ignored: (path: string) => excluded.has(path),
    exceedsLimit: () => false,
    size: (path: string) => {
      const data = files.get(path);
      return data ? data.length : null;
    },
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  const original = remote.put.bind(remote);
  let delayed: (() => Promise<void>) | undefined;
  let intercepted = false;
  remote.put = async (key, body, contentType, options) => {
    if (!intercepted && key === commitKey(e.deviceId, 1)) {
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
  await expect(e.push("a.md", utf8("a"), 1)).rejects.toMatchObject({
    status: 408,
  });
  const [row] = await state.outbox();
  const { commitSent: _sent, ...legacyRow } = row;
  await state.commit({
    outbox: [{ ...legacyRow, state: "Preparing" as const }],
  });
  const [legacy] = await state.outbox();
  expect(legacy.state).toBe("Preparing");
  expect(legacy.commitSent).toBeUndefined();
  expect(legacy.commitBytes).toBeDefined();
  excluded.add("a.md");
  await expect(e.recover()).rejects.toThrow("Frozen commit source changed");
  expect(await state.outbox()).toHaveLength(1);
  expect(await remote.list("wugan/commits/")).toHaveLength(0);
  excluded.delete("a.md");
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  await delayed?.();
  files.set("b.md", utf8("b2"));
  await e.push("b.md", utf8("b2"), 2);
  expect((await state.getSeen())?.[e.deviceId]).toBe(2);
  expect(await state.outbox()).toEqual([]);
  expect(await remote.list("wugan/commits/")).toHaveLength(2);
  state.close();
});
test("sent frozen excluded outbox resumes original commit and refuses resolution recovery", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("excluded-frozen");
  const excluded = new Set<string>();
  const disk = {
    async apply() {},
    async read(path: string) {
      if (excluded.has(path)) throw new Error("read excluded");
      return { data: utf8("v1"), mtimeMs: 1 };
    },
    ignored: (path: string) => excluded.has(path),
    exceedsLimit: () => false,
  };
  const e = await SyncEngine.open(remote, state, session, disk);
  remote.before = (c) => {
    if (c.method === "put" && c.key.includes("/commits/"))
      throw new Error("offline");
  };
  await expect(e.push("x.md", utf8("v1"), 1)).rejects.toThrow("offline");
  remote.before = undefined;
  const [row] = await state.outbox();
  expect(row.commitBytes).toBeDefined();
  excluded.add("x.md");
  await expect(e.recover(undefined, true)).rejects.toThrow(
    "Frozen commit source changed during resolution"
  );
  expect(await state.outbox()).toHaveLength(1);
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect(state.files.has("x.md")).toBe(true);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  state.close();
});

test("recover reuses precheckHeadRollbacks list when not rotated and no salvage", async () => {
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("recover-head-dedupe");
  const e = await SyncEngine.open(remote, state, session, { async apply() {} });
  await e.push("a.md", utf8("v1"), 1);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  expect(await state.outbox()).toEqual([]);

  const listSpy = vi.spyOn(remote, "list");
  await e.recover();
  const headListCalls = listSpy.mock.calls.filter(([prefix]) =>
    prefix.includes("heads")
  );
  expect(headListCalls).toHaveLength(1);
  state.close();
});
