import { expect, test } from "vitest";
import { decode, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { commitKey, headBytes, headKey } from "../src/sync/protocol";
import { createSnapshot, selectSnapshot } from "../src/sync/snapshot-manager";

test("causal coverage beats newer wall time", () => {
  const a = {
    formatVersion: 1 as const,
    deviceId: "a",
    vaultId: "v",
    createdAtMs: 100,
    contentHash: "x",
    files: [],
    seen: { a: 1 },
  };
  const b = { ...a, createdAtMs: 1, seen: { a: 2 } };
  expect(selectSnapshot([a, b])).toBe(b);
  expect(selectSnapshot([a, { ...a, deviceId: "b", seen: { b: 1 } }])).toBe(a);
});
test("retention gap catches up from snapshot then resumes incremental", async () => {
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const a = await StateStore.open("snapshot-a");
  const b = await StateStore.open("snapshot-b");
  const e = await SyncEngine.open(remote, a, session, { async apply() {} });
  const received: string[] = [];
  const reader = await SyncEngine.open(remote, b, session, {
    async apply(_, bytes) {
      if (bytes) received.push(decode(bytes));
    },
  });
  await e.push("x.md", utf8("one"), 1);
  const name = await createSnapshot(e);
  await e.push("y.md", utf8("two"), 2);
  await remote.delete(commitKey(e.deviceId, 1));
  await remote.put(
    headKey(e.deviceId),
    headBytes(e.deviceId, 2, 2),
    "application/json"
  );
  await reader.pull();
  expect(received).toEqual(["one", "two"]);
  expect((await b.getSeen())?.[e.deviceId]).toBe(2);
  await remote.delete(name);
  const fresh = await StateStore.open("no-snapshot");
  const late = await SyncEngine.open(remote, fresh, session, {
    async apply() {
      throw new Error("unexpected write");
    },
  });
  await expect(late.pull()).rejects.toThrow("快照");
  expect(await fresh.getSeen()).toBeUndefined();
  a.close();
  b.close();
  fresh.close();
});
