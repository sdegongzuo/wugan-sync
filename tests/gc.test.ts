import { parse } from "valibot";
import { expect, test, vi } from "vitest";
import { CHUNK_SIZE, GcState } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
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
import { manualGC, prepareSweep } from "../src/sync/gc-manager";
import { executeSweep } from "../src/sync/gc-sweep";
import { blobKey, commitKey, headKey, readCommit } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const day = 86400000;

async function runSweep(
  e: SyncEngine,
  opts: {
    desktop?: boolean;
    signal?: AbortSignal;
    confirmation?: string;
    onProgress?: (done: number, total: number) => void;
  } = {}
) {
  const { plan, epoch, confirmation } = await prepareSweep(e, {
    desktop: opts.desktop ?? true,
    signal: opts.signal,
  });
  if (opts.confirmation !== undefined && opts.confirmation !== confirmation)
    throw new Error("清理清单已变化，请重新预览");
  if (plan.blocked) throw new Error(plan.blocked);
  const next = await executeSweep(e, plan, epoch, opts.signal, opts.onProgress);
  return { executed: true, epoch: next };
}

test("dry-run is read-only, destructive execution requires a matching preview", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const forced = await manualGC(e, {
    desktop: true,
    ...({ execute: true, confirmation: plan.confirmation } as object),
  } as never);
  expect(forced.executed).toBe(false);
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  expect(await r.head(orphan)).not.toBeNull();
  expect(await r.head(fresh)).not.toBeNull();
  const gc = await readGcState(e);
  expect(gc.state.epoch).toBe(0);
  expect(gc.state.sweep).toBeUndefined();
  await expect(runSweep(e, { desktop: false })).rejects.toThrow("Desktop");
  const finished = await runSweep(e, {
    confirmation: plan.confirmation,
  });
  expect(finished.executed).toBe(true);
  expect(finished.epoch).toBe(1);
  expect(await r.head(orphan)).toBeNull();
  expect(await r.head(fresh)).not.toBeNull();
  expect((await readGcState(e)).state.sweep).toBeUndefined();
  await expect(
    runSweep(e, { confirmation: plan.confirmation })
  ).rejects.toThrow("已变化");
  state.close();
});

test("storage counts encrypted objects once and separates history from current", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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

test("archive removes retired heads and commits while preserving snapshot catchup", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("retired-gc-a");
  const b = await StateStore.open("retired-gc-b");
  const offline = await StateStore.open("archive-offline");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  await active.push("keep.md", utf8("keep"), 1);
  const sleeper = await SyncEngine.open(r, offline, session, disk);
  await sleeper.pull();
  await old.push("note.md", utf8("body"), 1);
  await active.pull();
  await createSnapshot(active);
  await retireDevice(active, id);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * day);
  try {
    const plan = await manualGC(active, { desktop: true });
    expect(plan.devices).toEqual([id]);
    expect(plan.heads).toEqual([headKey(id)]);
    expect(plan.commits).toEqual([commitKey(id, 1)]);
    expect(plan.executed).toBe(false);
    expect(await r.head(headKey(id))).not.toBeNull();
    await runSweep(active, { confirmation: plan.confirmation });
    await sleeper.pull();
    expect(offline.files.has("note.md")).toBe(true);
    offline.close();
  } finally {
    clock.mockRestore();
  }
  expect(await r.head(headKey(id))).toBeNull();
  expect(await r.head(commitKey(id, 1))).toBeNull();
  expect(await r.head(headKey(active.deviceId))).not.toBeNull();
  const fresh = await StateStore.open("archive-fresh");
  await (await SyncEngine.open(r, fresh, session, disk)).pull();
  expect([...fresh.files.keys()].sort()).toEqual(["keep.md", "note.md"]);
  await old.pull();
  expect(old.deviceId).not.toBe(id);
  fresh.close();
  a.close();
  b.close();
});

test("dry-run reports active device old commits without writing", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  expect(plan.headUpdates).toEqual([]);
  expect(plan.commits).toEqual([]);
  const own = await manualGC(old, { desktop: true, thresholds });
  expect(own.headUpdates).toEqual([{ deviceId: id, minRetainedSeq: 2 }]);
  expect(own.commits).toEqual([commitKey(id, 1)]);
  expect(plan.executed).toBe(false);
  const forcedDry = await manualGC(active, {
    desktop: true,
    thresholds,
  });
  expect(forcedDry.executed).toBe(false);
  expect(forcedDry.headUpdates).toEqual([]);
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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

test.each(["head", "abort", "lease", "stale", "busy", "unsupported", "mobile"])(
  "GC fails closed on %s",
  async (mode) => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const r = new FakeRemoteStore();
    const state = await StateStore.open(`guard-${mode}`);
    const e = await SyncEngine.open(
      r,
      state,
      { keys, vaultId: meta.vaultId },
      { async apply() {} }
    );
    const key = blobKey("c".repeat(64));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 38 * day);
    try {
      await r.put(key, utf8("old").buffer, "binary");
    } finally {
      clock.mockRestore();
    }
    const controller = new AbortController();
    const take = () =>
      updateGcState(e, (g) => ({
        ...g,
        sweep: {
          owner: "other",
          token: "foreign",
          startedAtMs: Date.now(),
          expiresAtMs: Date.now() + 600000,
        },
      }));
    if (mode === "busy") await take();
    const plan = await manualGC(e, { desktop: true });
    if (mode === "stale") await r.put(key, utf8("fresh").buffer, "binary");
    const put = r.put.bind(r);
    let injected = false;
    r.put = async (...args) => {
      if (mode === "unsupported" && args[0].startsWith("wugan/gc/check-"))
        return put(args[0], args[1], args[2]);
      const result = await put(...args);
      if (!injected && args[0] === gcStateKey) {
        injected = true;
        if (mode === "abort") controller.abort();
        if (mode === "head")
          await put(headKey("new"), utf8("{}").buffer, "application/json");
        if (mode === "lease") await take();
      }
      return result;
    };
    const target =
      mode === "mobile"
        ? await SyncEngine.open(r, state, e.session, e.disk, true)
        : e;
    await expect(
      runSweep(target, {
        signal: controller.signal,
        confirmation: plan.confirmation,
      })
    ).rejects.toThrow();
    expect(await r.head(key)).not.toBeNull();
    expect(
      r.calls.filter(
        (c) => c.method === "delete" && !c.key.startsWith("wugan/gc/check-")
      )
    ).toEqual([]);
    if (mode === "unsupported" || mode === "mobile")
      expect(await r.head(gcStateKey)).toBeNull();
    expect((await readGcState(e)).state.sweep?.token).toBe(
      mode === "lease" || mode === "busy" ? "foreign" : undefined
    );
    state.close();
  }
);

test("owner advances its retained boundary via CAS before pruning and resumes a failed sweep", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-owner");
  const session = { keys, vaultId: meta.vaultId };
  const e = await SyncEngine.open(r, state, session, { async apply() {} });
  const id = e.deviceId;
  const now = Date.now();
  await e.push("live.md", utf8("live"), now - 40 * day);
  for (let seq = 2; seq <= 1002; seq++) {
    const c = {
      formatVersion: 1,
      deviceId: id,
      vaultId: meta.vaultId,
      seq,
      seen: { [id]: seq - 1 },
      createdAtMs: now - 35 * day,
      ops: [],
    };
    const bytes = await encodeMetadata(keys.metaKey, meta.vaultId, 4, c);
    await r.put(commitKey(id, seq), bytes.buffer, "binary");
  }
  const first = await r.get(commitKey(id, 1));
  if (!first) throw new Error("missing first commit");
  const c = await readCommit(session, new Uint8Array(first.body), id, 1);
  const bytes = await encodeMetadata(keys.metaKey, meta.vaultId, 4, {
    ...c,
    createdAtMs: now - 35 * day,
  });
  await r.put(commitKey(id, 1), bytes.buffer, "binary");
  const head = {
    deviceId: id,
    formatVersion: 1,
    latestSeq: 1002,
    minRetainedSeq: 1,
    updatedAtMs: now,
  };
  await r.put(
    headKey(id),
    utf8(JSON.stringify(head)).buffer,
    "application/json"
  );
  await state.commit({ seen: { [id]: 1002 } });
  await createSnapshot(e);
  const plan = await manualGC(e, { desktop: true });
  expect(plan.commits).toEqual([commitKey(id, 1), commitKey(id, 2)]);
  const remove = r.delete.bind(r);
  r.delete = async (key, ...args) => {
    const obj = await r.get(headKey(id));
    expect(JSON.parse(new TextDecoder().decode(obj?.body)).minRetainedSeq).toBe(
      3
    );
    if (key === commitKey(id, 2)) throw new Error("interrupted");
    await remove(key, ...args);
  };
  await expect(
    runSweep(e, { confirmation: plan.confirmation })
  ).rejects.toThrow("interrupted");
  r.delete = remove;
  const retry = await manualGC(e, { desktop: true });
  expect(retry.commits).toEqual([commitKey(id, 2)]);
  await runSweep(e, { confirmation: retry.confirmation });
  expect(await r.list(`wugan/commits/${id}/`)).toHaveLength(1000);
  const next = await StateStore.open("gc-after-prune");
  await (await SyncEngine.open(r, next, session, { async apply() {} })).pull();
  expect(next.files.has("live.md")).toBe(true);
  next.close();
  state.close();
}, 30000);
test("bulk delete stops after 500 on cancellation and rechecks the next batch", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("gc-batches");
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 40 * day);
  try {
    for (let i = 0; i < 501; i++)
      await remote.put(
        blobKey(i.toString(16).padStart(64, "0")),
        utf8("orphan").buffer,
        "binary"
      );
  } finally {
    now.mockRestore();
  }
  const controller = new AbortController();
  const plan = await manualGC(engine, { desktop: true });
  expect(plan.blobs).toHaveLength(501);
  const batches: number[] = [];
  Object.assign(remote, {
    async deleteMany(batch: string[]) {
      batches.push(batch.length);
      for (const key of batch) await remote.delete(key);
    },
  });
  await expect(
    runSweep(engine, {
      signal: controller.signal,
      confirmation: plan.confirmation,
      onProgress(done) {
        if (done === 500) controller.abort();
      },
    })
  ).rejects.toThrow();
  expect(batches).toEqual([500]);
  const lastDelete = remote.calls.reduce(
    (last, call, index) => (call.method === "delete" ? index : last),
    -1
  );
  const confirmKeys = remote.calls
    .slice(lastDelete + 1)
    .filter((call) => call.method === "list")
    .map((call) => call.key);
  expect(confirmKeys).toContain("wugan/heads/");
  expect(confirmKeys).toContain("wugan/commits/");
  expect(confirmKeys).toContain("wugan/blobs/");
  const confirmIndex = remote.calls.findIndex(
    (call, index) =>
      index > lastDelete &&
      call.method === "list" &&
      call.key === "wugan/blobs/"
  );
  const releaseIndex = remote.calls.findLastIndex(
    (call) => call.method === "put" && call.key === gcStateKey
  );
  expect(confirmIndex).toBeGreaterThan(lastDelete);
  expect(confirmIndex).toBeLessThan(releaseIndex);
  expect((await readGcState(engine)).state.sweep).toBeUndefined();
  const last = await manualGC(engine, { desktop: true });
  expect(last.blobs).toHaveLength(1);
  const original = remote.head.bind(remote);
  remote.head = async (key, signal) => {
    if (key === last.blobs[0])
      await remote.put(key, utf8("changed").buffer, "binary");
    return original(key, signal);
  };
  await expect(
    runSweep(engine, { confirmation: last.confirmation })
  ).rejects.toThrow("对象已变化");
  expect(batches).toEqual([500]);
  expect(await original(last.blobs[0])).not.toBeNull();
  state.close();
});

test("stopped sweep reports deleted objects that remain listed", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("gc-confirm-lingering");
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const orphan = blobKey("d".repeat(64));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 40 * day);
  try {
    await remote.put(orphan, utf8("old").buffer, "binary");
  } finally {
    clock.mockRestore();
  }
  const plan = await manualGC(engine, { desktop: true });
  expect(plan.blobs).toEqual([orphan]);
  const controller = new AbortController();
  const list = remote.list.bind(remote);
  const remove = remote.delete.bind(remote);
  let deleted = false;
  remote.delete = async (key, signal, etag) => {
    await remove(key, signal, etag);
    deleted = true;
  };
  remote.list = async (key, options) => {
    const result = await list(key, options);
    if (deleted && key === "wugan/blobs/")
      return [
        ...result,
        { key: orphan, etag: '"x"', size: 1, modifiedAtMs: 0 },
      ];
    return result;
  };
  await expect(
    runSweep(engine, {
      confirmation: plan.confirmation,
      signal: controller.signal,
      onProgress(done) {
        if (done === 1) controller.abort();
      },
    })
  ).rejects.toThrow("清理停止后仍存在已删除对象");
  state.close();
});
test("publish waits for an active sweep before writing head", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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

test("publish repacks a missing chunk without a GC epoch change", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc-barrier-chunk");
  const data = new Uint8Array(CHUNK_SIZE + 1);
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
      expect(blobKeys).toHaveLength(3);
      await r.delete(blobKeys[0]);
    }
    return result;
  };
  await e.push("large.md", data, 1);
  expect(injected).toBe(true);
  expect(new Set(blobKeys).size).toBe(3);
  for (const key of new Set(blobKeys)) expect(await r.head(key)).not.toBeNull();
  expect(await state.outbox()).toEqual([]);
  expect((await state.getSeen())?.[e.deviceId]).toBe(1);
  state.close();
});

test("dry-run counts recent device presence as activity for zombies", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
