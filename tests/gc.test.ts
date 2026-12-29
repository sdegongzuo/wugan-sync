import { parse } from "valibot";
import { expect, test, vi } from "vitest";
import { GcState } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  gcStateKey,
  readGcState,
  retireDevice,
  updateGcState,
  writeOwnProfile,
} from "../src/sync/devices";
import { SyncEngine } from "../src/sync/engine";
import { manualGC } from "../src/sync/gc-manager";
import { blobKey, commitKey, headKey } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";

const day = 86400000;

test("dry-run reports stale orphans and real execution stays disabled", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-dry");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const orphan = blobKey("f".repeat(64));
  const fresh = blobKey("a".repeat(64));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 38 * day);
  try {
    await r.put(orphan, utf8("x").buffer, "binary");
  } finally {
    clock.mockRestore();
  }
  await r.put(fresh, utf8("y").buffer, "binary");
  const plan = await manualGC(e, { desktop: true });
  expect(plan.blobs).toEqual([orphan]);
  expect(plan.bytes).toBe(1);
  expect(plan.storage.orphan).toBe(2);
  expect(plan.executed).toBe(false);
  await expect(manualGC(e, { desktop: false })).rejects.toThrow("Desktop");
  r.calls.length = 0;
  await expect(manualGC(e, { desktop: true, execute: true })).rejects.toThrow(
    "当前版本仅提供清理预览（Dry-run），真实远端删除尚未开放"
  );
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  expect(await r.head(orphan)).not.toBeNull();
  expect(await r.head(fresh)).not.toBeNull();
  const gc = await readGcState(e);
  expect(gc.state.epoch).toBe(0);
  expect(gc.state.sweep).toBeUndefined();
  state.close();
});

test("storage counts encrypted objects once and separates history from current", async () => {
  const { keys, meta } = await createVault("pw");
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("storage-stats");
  const e = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  await e.push("a", utf8("old"), 1);
  await e.push("a", utf8("now!"), 2);
  await e.push("large", new Uint8Array(4194305), 3);
  await createSnapshot(e);
  const objects = await remote.list("wugan/blobs/");
  remote.calls.length = 0;
  const { storage } = await manualGC(e, { desktop: true });
  expect(storage.history).toBe(37);
  expect(storage.current).toBe(
    objects.reduce((total, o) => total + o.size, 0) - 37
  );
  expect(storage.orphan).toBe(0);
  expect(storage.largest).toEqual([
    { path: "large", size: 4194305 },
    { path: "a", size: 4 },
  ]);
  expect(
    remote.calls.some((c) => c.method === "put" || c.method === "delete")
  ).toBe(false);
  state.close();
});
test("dry-run ignores legacy sweep markers and never writes gc state", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-busy");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const now = Date.now();
  await updateGcState(e, () =>
    parse(GcState, {
      formatVersion: 1,
      vaultId: meta.vaultId,
      epoch: 3,
      sweep: {
        token: "other-token",
        owner: "other-device",
        startedAtMs: now,
        expiresAtMs: now + 60000,
      },
    })
  );
  r.calls.length = 0;
  const plan = await manualGC(e, { desktop: true });
  expect(plan.executed).toBe(false);
  expect(plan.epoch).toBe(3);
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  const gc = await readGcState(e);
  expect(gc.state.epoch).toBe(3);
  expect(gc.state.sweep?.token).toBe("other-token");
  state.close();
});

test("dry-run flags 90-day devices after three covering snapshots without cleaning", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("zombie-dry");
  const b = await StateStore.open("active-dry");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 91 * day);
  try {
    await old.push("old.md", utf8("note"), 1);
  } finally {
    clock.mockRestore();
  }
  await active.pull();
  await createSnapshot(active);
  await createSnapshot(active);
  expect((await manualGC(active, { desktop: true })).devices).toEqual([]);
  await createSnapshot(active);
  const plan = await manualGC(active, { desktop: true });
  expect(plan.devices).toEqual([id]);
  expect(plan.heads).toEqual([headKey(id)]);
  expect(plan.commits).toEqual([commitKey(id, 1)]);
  expect(plan.executed).toBe(false);
  expect(await r.head(headKey(id))).not.toBeNull();
  r.calls.length = 0;
  await manualGC(active, { desktop: true });
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  a.close();
  b.close();
});

test("dry-run reports retired device heads and commits without deleting", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("retired-gc-a");
  const b = await StateStore.open("retired-gc-b");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  await old.push("note.md", utf8("body"), 1);
  await active.pull();
  await active.push("keep.md", utf8("keep"), 1);
  await createSnapshot(active);
  await retireDevice(active, id);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * day);
  try {
    const plan = await manualGC(active, { desktop: true });
    expect(plan.devices).toEqual([id]);
    expect(plan.heads).toEqual([headKey(id)]);
    expect(plan.commits).toEqual([commitKey(id, 1)]);
    expect(plan.executed).toBe(false);
    await expect(
      manualGC(active, { desktop: true, execute: true })
    ).rejects.toThrow("当前版本仅提供清理预览（Dry-run）");
  } finally {
    clock.mockRestore();
  }
  expect(await r.head(headKey(id))).not.toBeNull();
  expect(await r.head(commitKey(id, 1))).not.toBeNull();
  expect(await r.head(headKey(active.deviceId))).not.toBeNull();
  a.close();
  b.close();
});

test("dry-run reports active device old commits without writing", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("prune-a");
  const b = await StateStore.open("prune-b");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 31 * day);
  try {
    await old.push("old.md", utf8("old body"), 1);
  } finally {
    clock.mockRestore();
  }
  await active.pull();
  await createSnapshot(active);
  const thresholds = { recentCommits: 0 };
  const plan = await manualGC(active, {
    desktop: true,
    thresholds,
  });
  expect(plan.headUpdates).toEqual([{ deviceId: id, minRetainedSeq: 2 }]);
  expect(plan.commits).toEqual([commitKey(id, 1)]);
  expect(plan.executed).toBe(false);
  await expect(
    manualGC(active, {
      desktop: true,
      thresholds,
      execute: true,
    })
  ).rejects.toThrow("当前版本仅提供清理预览（Dry-run）");
  const head = await r.get(headKey(id));
  if (!head) throw new Error("missing head");
  const parsed = JSON.parse(new TextDecoder().decode(head.body)) as {
    latestSeq: number;
    minRetainedSeq: number;
  };
  expect(parsed.latestSeq).toBe(1);
  expect(parsed.minRetainedSeq).toBe(1);
  expect(await r.head(commitKey(id, 1))).not.toBeNull();
  const c = await StateStore.open("prune-c");
  const fresh = await SyncEngine.open(r, c, session, disk);
  await fresh.pull();
  expect(c.files.has("old.md")).toBe(true);
  a.close();
  b.close();
  c.close();
});

test("dry-run requires one covering snapshot for every removed device", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const disk = { async apply() {} };
  const stateA = await StateStore.open("cover-a");
  const stateB = await StateStore.open("cover-b");
  const stateC = await StateStore.open("cover-c");
  const a = await SyncEngine.open(r, stateA, session, disk);
  const b = await SyncEngine.open(r, stateB, session, disk);
  const c = await SyncEngine.open(r, stateC, session, disk);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 91 * day);
  try {
    await a.push("a.md", utf8("a"), 1);
    await b.push("b.md", utf8("b"), 1);
  } finally {
    clock.mockRestore();
  }
  await c.pull();
  await createSnapshot(a);
  await createSnapshot(b);
  await retireDevice(c, a.deviceId);
  await retireDevice(c, b.deviceId);
  const future = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * day);
  try {
    const plan = await manualGC(c, { desktop: true });
    expect(plan.devices).toHaveLength(1);
    expect(
      plan.devices.includes(a.deviceId) && plan.devices.includes(b.deviceId)
    ).toBe(false);
  } finally {
    future.mockRestore();
  }
  stateA.close();
  stateB.close();
  stateC.close();
});

test("publish waits for an active sweep before writing head", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-wait");
  const data = utf8("wait");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    {
      async apply() {},
      async read() {
        return { data, mtimeMs: 1 };
      },
    }
  );
  const now = Date.now();
  await updateGcState(e, () =>
    parse(GcState, {
      formatVersion: 1,
      vaultId: meta.vaultId,
      epoch: 1,
      sweep: {
        token: "active",
        owner: "other-device",
        startedAtMs: now,
        expiresAtMs: now + 500,
      },
    })
  );
  const started = Date.now();
  await e.push("wait.md", data, 1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  expect(await state.outbox()).toEqual([]);
  state.close();
});

test("publish repacks blobs when GC epoch advances during commit upload", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-barrier");
  const data = utf8("frozen body");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    {
      async apply() {},
      async read() {
        return { data, mtimeMs: 1 };
      },
    }
  );
  const blobKeys: string[] = [];
  r.before = (c) => {
    if (c.method === "put" && c.key.startsWith("wugan/blobs/"))
      blobKeys.push(c.key);
  };
  const originalPut = r.put.bind(r);
  let injected = false;
  r.put = async (key, body, contentType, options) => {
    const result = await originalPut(key, body, contentType, options);
    if (!injected && key.includes("/commits/")) {
      injected = true;
      for (const blob of blobKeys) await r.delete(blob);
      await updateGcState(e, (current) =>
        parse(GcState, { ...current, epoch: current.epoch + 1 })
      );
    }
    return result;
  };
  await e.push("frozen.md", data, 1);
  expect(injected).toBe(true);
  expect(blobKeys.length).toBeGreaterThanOrEqual(1);
  for (const key of blobKeys) expect(await r.head(key)).not.toBeNull();
  const [row] = await state.outbox();
  expect(row).toBeUndefined();
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  expect(await r.head(gcStateKey)).not.toBeNull();
  state.close();
});

test("dry-run counts recent device presence as activity for zombies", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("zombie-seen-a");
  const b = await StateStore.open("zombie-seen-b");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 91 * day);
  try {
    await old.push("old.md", utf8("note"), 1);
  } finally {
    clock.mockRestore();
  }
  await active.pull();
  await writeOwnProfile(old, { name: "旧设备", platform: "windows" });
  await createSnapshot(active);
  await createSnapshot(active);
  await createSnapshot(active);
  expect((await manualGC(active, { desktop: true })).devices).toEqual([]);
  const future = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 91 * day);
  try {
    const plan = await manualGC(active, { desktop: true });
    expect(plan.devices).toEqual([id]);
  } finally {
    future.mockRestore();
  }
  a.close();
  b.close();
});
