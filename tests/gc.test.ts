import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { backgroundGC, manualGC } from "../src/sync/gc-manager";
import { blobKey, headBytes, headKey } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";

test.each(["stable", "head", "replacement"])(
  "automatic GC guards two scans: %s",
  async (mode) => {
    const { keys, meta } = await createVault("pw");
    const r = new FakeRemoteStore();
    const state = await StateStore.open(`auto-${mode}`);
    const { vaultId } = meta;
    const e = await SyncEngine.open(
      r,
      state,
      { keys, vaultId },
      { async apply() {} }
    );
    const signal = new AbortController().signal;
    const run = () => backgroundGC(e, true, signal);
    await run();
    await state.setAutoGC({ vaultId, checkedAt: 0 });
    await backgroundGC(e, false, signal);
    expect(r.calls).toHaveLength(0);
    const day = 86400000;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - 40 * day);
    try {
      const orphan = blobKey("d".repeat(64));
      await r.put(orphan, utf8("x").buffer, "binary");
      await r.put(
        "wugan/vault.json",
        utf8(JSON.stringify(meta)).buffer,
        "application/json"
      );
      await e.push("safe.md", utf8("safe"), 1);
      await createSnapshot(e);
      clock.mockReturnValue(now);
      await run();
      expect((await state.autoGC())?.digest).toBeTruthy();
      r.calls.length = 0;
      clock.mockReturnValue(now + day - 1);
      await run();
      expect(r.calls).toHaveLength(0);
      clock.mockReturnValue(now + day);
      if (mode === "head") {
        r.after = (call) => {
          if (call.method === "head" && call.key === orphan)
            void r.put(headKey("new"), headBytes("new", 0), "application/json");
        };
        await expect(run()).rejects.toThrow("PreSweepRecheck");
        r.after = undefined;
      } else if (mode === "replacement") {
        r.before = (call) => {
          if (call.method === "delete")
            void r.put(orphan, utf8("new").buffer, "binary");
        };
        await expect(run()).rejects.toThrow("412");
      } else {
        expect((await run())?.blobs).toEqual([orphan]);
      }
      expect(!!(await r.head(orphan))).toBe(mode !== "stable");
      expect((await r.list("wugan/blobs/")).length).toBe(
        mode === "stable" ? 1 : 2
      );
      expect(await r.head(headKey(e.deviceId))).not.toBeNull();
    } finally {
      clock.mockRestore();
      state.close();
    }
  }
);

test("full scan pins unannounced chunks and recheck aborts on a new head", async () => {
  const { keys, meta } = await createVault("pw");
  const r = new FakeRemoteStore();
  const state = await StateStore.open("gc");
  const e = await SyncEngine.open(
    r,
    state,
    { keys, vaultId: meta.vaultId },
    { async apply() {} }
  );
  const orphan = blobKey("f".repeat(64));
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() - 38 * 86400000);
  try {
    await e.push("a.bin", new Uint8Array(CHUNK_SIZE + 1), 1);
    await r.delete(headKey(e.deviceId));
    await state.commit({ removeFiles: ["a.bin"] });
    await r.put(orphan, utf8("x").buffer, "binary");
  } finally {
    clock.mockRestore();
  }
  expect((await manualGC(e, { desktop: true })).blobs).toEqual([orphan]);
  let once = true;
  r.after = (call) => {
    if (once && call.key === "wugan/blobs/") {
      once = false;
      void r.put(headKey("new"), headBytes("new", 0), "application/json");
    }
  };
  await expect(manualGC(e, { desktop: true, execute: true })).rejects.toThrow(
    "PreSweepRecheck"
  );
  expect(await r.head(orphan)).not.toBeNull();
  await expect(manualGC(e, { desktop: false, execute: true })).rejects.toThrow(
    "Desktop"
  );
  state.close();
});
test("90-day device needs three covering snapshots and rotates identity on return", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const r = new FakeRemoteStore();
  const a = await StateStore.open("zombie");
  const b = await StateStore.open("active");
  const disk = { async apply() {} };
  const old = await SyncEngine.open(r, a, session, disk);
  const active = await SyncEngine.open(r, b, session, disk);
  const id = old.deviceId;
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() - 91 * 86400000);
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
  expect(
    (await manualGC(active, { desktop: true, execute: true })).devices
  ).toEqual([id]);
  expect(await r.head(headKey(id))).toBeNull();
  const fresh = await StateStore.open("after-archive");
  const newcomer = await SyncEngine.open(r, fresh, session, disk);
  await newcomer.pull();
  expect(fresh.files.has("old.md")).toBe(true);
  r.calls.length = 0;
  await newcomer.pull();
  expect(r.calls.map((c) => c.key)).toEqual(["wugan/heads/"]);
  fresh.close();
  await old.pull();
  expect(old.deviceId).not.toBe(id);
  expect((await old.push("new.md", utf8("new"), 2)).seq).toBe(1);
  a.close();
  b.close();
});
