import { expect, test, vi } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { manualGC } from "../src/sync/gc-manager";
import { blobKey } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";

test("dry-run reports only stale orphans and never writes or deletes", async () => {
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
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() - 38 * 86400000);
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
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  await expect(manualGC(e, { desktop: true, execute: true })).rejects.toThrow(
    "仅支持 Dry-run"
  );
  await expect(manualGC(e, { desktop: false })).rejects.toThrow("Desktop");
  expect(await r.head(orphan)).not.toBeNull();
  expect(await r.head(fresh)).not.toBeNull();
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
  const plan = await manualGC(active, { desktop: true });
  expect(plan.devices).toEqual([id]);
  expect(await r.head(`wugan/heads/${id}.json`)).not.toBeNull();
  r.calls.length = 0;
  await manualGC(active, { desktop: true });
  expect(
    r.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  a.close();
  b.close();
});
