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
} from "../src/sync/devices";
import { SyncEngine } from "../src/sync/engine";
import { manualGC } from "../src/sync/gc-manager";
import { blobKey, commitKey, headKey } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";

const day = 86400000;

test("dry-run reports only stale orphans and execute removes them", async () => {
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
  r.calls.length = 0;
  const plan = await manualGC(e, { desktop: true });
  expect(plan.blobs).toEqual([orphan]);
  expect(plan.bytes).toBe(1);
  expect(plan.executed).toBe(false);
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  await expect(manualGC(e, { desktop: false })).rejects.toThrow("Desktop");
  const done = await manualGC(e, { desktop: true, execute: true });
  expect(done.executed).toBe(true);
  expect(done.blobs).toEqual([orphan]);
  expect(done.epoch).toBe(1);
  expect(await r.head(orphan)).toBeNull();
  expect(await r.head(fresh)).not.toBeNull();
  const gc = await readGcState(e);
  expect(gc.state.epoch).toBe(1);
  expect(gc.state.sweep).toBeUndefined();
  state.close();
  expect(r).toBeDefined();
});

test("execute refuses while another sweep marker is active", async () => {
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
  await expect(manualGC(e, { desktop: true, execute: true })).rejects.toThrow(
    "已有其他设备正在执行清理"
  );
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
  expect(await r.head(headKey(id))).not.toBeNull();
  r.calls.length = 0;
  await manualGC(active, { desktop: true });
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  a.close();
  b.close();
});

test("execute removes retired device heads and commits after grace period", async () => {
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
    const plan = await manualGC(active, { desktop: true, execute: true });
    expect(plan.devices).toEqual([id]);
    expect(plan.heads).toEqual([headKey(id)]);
    expect(plan.commits).toEqual([commitKey(id, 1)]);
  } finally {
    clock.mockRestore();
  }
  expect(await r.head(headKey(id))).toBeNull();
  expect(await r.head(commitKey(id, 1))).toBeNull();
  expect(await r.head(headKey(active.deviceId))).not.toBeNull();
  const blobs = await r.list("wugan/blobs/");
  expect(blobs).toHaveLength(2);
  a.close();
  b.close();
});

test("active device old commits are pruned with minRetainedSeq CAS update", async () => {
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
  await manualGC(active, {
    desktop: true,
    thresholds,
    execute: true,
  });
  const head = await r.get(headKey(id));
  if (!head) throw new Error("missing head");
  const parsed = JSON.parse(new TextDecoder().decode(head.body)) as {
    latestSeq: number;
    minRetainedSeq: number;
  };
  expect(parsed.latestSeq).toBe(1);
  expect(parsed.minRetainedSeq).toBe(2);
  expect(await r.head(commitKey(id, 1))).toBeNull();
  const c = await StateStore.open("prune-c");
  const fresh = await SyncEngine.open(r, c, session, disk);
  await fresh.pull();
  expect(c.files.has("old.md")).toBe(true);
  a.close();
  b.close();
  c.close();
});

test("PreSweepRecheck aborts when a head changes after planning", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-recheck");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const orphan = blobKey("e".repeat(64));
  const stale = Date.now() - 40 * day;
  const clock = vi.spyOn(Date, "now").mockReturnValue(stale);
  try {
    await r.put(orphan, utf8("z").buffer, "binary");
  } finally {
    clock.mockRestore();
  }
  const originalList = r.list.bind(r);
  const originalPut = r.put.bind(r);
  let headsLists = 0;
  r.list = async (key, opts) => {
    if (key === "wugan/heads/") {
      headsLists++;
      if (headsLists === 2) {
        await originalPut(
          headKey("intruder"),
          utf8(
            JSON.stringify({
              formatVersion: 1,
              deviceId: "intruder",
              latestSeq: 0,
              minRetainedSeq: 1,
              updatedAtMs: Date.now(),
            })
          ).buffer,
          "application/json"
        );
      }
    }
    return originalList(key, opts);
  };
  await expect(manualGC(e, { desktop: true, execute: true })).rejects.toThrow(
    "远端状态已变化，已中止清理，请重新运行"
  );
  expect(await r.head(orphan)).not.toBeNull();
  expect(await r.head(headKey("intruder"))).not.toBeNull();
  const gc = await readGcState(e);
  expect(gc.state.sweep).toBeUndefined();
  state.close();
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
        expiresAtMs: now + 50,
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
