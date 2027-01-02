import { expect, test, vi } from "vitest";
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  deviceProfileKey,
  ensureOwnProfile,
  formatDeviceLabel,
  listDevices,
  listRetirements,
  platformLabel,
  readDeviceProfile,
  readDeviceRetirement,
  retireDevice,
  retiredKey,
  updateOwnName,
  writeOwnProfile,
} from "../src/sync/devices";
import { SyncEngine } from "../src/sync/engine";
import { commitKey, headKey } from "../src/sync/protocol";
import { createSnapshot } from "../src/sync/snapshot-manager";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

function filesDisk(files: Map<string, string>) {
  return {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: utf8(text).length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op: Parameters<SyncEngine["disk"]["apply"]>[0], data?: Bytes) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing content");
        files.set(op.path, decode(data));
      } else if (op.kind === "delete") files.delete(op.path);
      else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
  };
}

test("device profiles, labels, retirement and listing stay idempotent", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const aFiles = new Map([["a.md", "alpha"]]);
  const bFiles = new Map<string, string>();
  const stateA = await StateStore.open("devices-a");
  const stateB = await StateStore.open("devices-b");
  const a = await SyncEngine.open(remote, stateA, session, filesDisk(aFiles));
  const b = await SyncEngine.open(remote, stateB, session, filesDisk(bFiles));
  await a.push("a.md", utf8("alpha"), 1);
  await b.pull();

  const saved = await writeOwnProfile(a, {
    name: "  主桌面  ",
    platform: "windows",
  });
  expect(saved.name).toBe("主桌面");
  expect((await readDeviceProfile(a, a.deviceId))?.platform).toBe("windows");
  const ensured = await ensureOwnProfile(a, "macos");
  expect(ensured.name).toBe("主桌面");
  expect(ensured.platform).toBe("macos");
  const renamed = await updateOwnName(a, "书房电脑");
  expect(renamed.name).toBe("书房电脑");
  expect(renamed.platform).toBe("macos");
  await writeOwnProfile(b, { name: "手机", platform: "ios" });

  const aInfo = await readDeviceProfile(a, a.deviceId);
  const bInfo = await readDeviceProfile(b, b.deviceId);
  if (!aInfo || !bInfo) throw new Error("missing profile");
  expect(
    formatDeviceLabel({ ...aInfo, status: "active" }, a.deviceId, a.deviceId)
  ).toBe(`书房电脑（本机 #${a.deviceId.slice(0, 8)}）`);
  expect(
    formatDeviceLabel({ ...bInfo, status: "active" }, b.deviceId, a.deviceId)
  ).toBe(`手机 #${b.deviceId.slice(0, 8)}`);
  expect(formatDeviceLabel(undefined, "abcdef123456")).toBe(
    "未知设备 #abcdef12"
  );
  expect(platformLabel("WINDOWS")).toBe("Windows 桌面");
  expect(platformLabel("android")).toBe("Android");

  await expect(retireDevice(a, a.deviceId)).rejects.toThrow("不能标记本机");
  const retired = await retireDevice(a, b.deviceId);
  expect(retired.deviceId).toBe(b.deviceId);
  expect(retired.retiredBy).toBe(a.deviceId);
  const again = await retireDevice(a, b.deviceId);
  expect(again).toEqual(retired);
  expect(await readDeviceRetirement(a, b.deviceId)).toEqual(retired);
  expect(
    remote.calls.filter(
      (c) => c.method === "put" && c.key === retiredKey(b.deviceId)
    )
  ).toHaveLength(1);
  expect(await listRetirements(a)).toEqual([retired]);

  const devices = await listDevices(a);
  expect(devices[0]).toMatchObject({
    deviceId: a.deviceId,
    name: "书房电脑",
    platform: "macos",
    status: "active",
  });
  expect(devices.find((item) => item.deviceId === b.deviceId)).toMatchObject({
    name: "手机",
    platform: "ios",
    status: "retired",
    retiredAtMs: retired.retiredAtMs,
    retiredBy: a.deviceId,
  });
  expect(
    remote.calls.some(
      (c) => c.method === "put" && c.key === deviceProfileKey(a.deviceId)
    )
  ).toBe(true);
  stateA.close();
  stateB.close();
});

test("retirement marker rotates a reconnecting device without dropping data", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const filesA = new Map([["a.md", "alpha"]]);
  const filesB = new Map<string, string>();
  const stateA = await StateStore.open("devices-rotate-a");
  const stateB = await StateStore.open("devices-rotate-b");
  const a = await SyncEngine.open(remote, stateA, session, filesDisk(filesA));
  const b = await SyncEngine.open(remote, stateB, session, filesDisk(filesB));
  await a.push("a.md", utf8("alpha"), 1);
  await b.pull();
  const oldId = a.deviceId;
  await retireDevice(b, oldId);

  filesA.set("b.md", "beta");
  await a.push("b.md", utf8("beta"), 2);
  const newId = a.deviceId;
  expect(newId).not.toBe(oldId);
  expect(await remote.head(headKey(newId))).not.toBeNull();
  expect(await remote.head(headKey(oldId))).not.toBeNull();
  expect(await a.state.outbox()).toEqual([]);
  expect(a.state.files.has("a.md")).toBe(true);
  expect(a.state.files.has("b.md")).toBe(true);

  await b.pull();
  expect(filesB.get("a.md")).toBe("alpha");
  expect(filesB.get("b.md")).toBe("beta");
  const seenByB = await listDevices(b);
  expect(seenByB.find((item) => item.deviceId === oldId)?.status).toBe(
    "retired"
  );
  expect(seenByB.find((item) => item.deviceId === newId)?.status).toBe(
    "active"
  );
  stateA.close();
  stateB.close();
});

test("retirement lookup failure refuses publishing but keeps a preparing outbox", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("devices-tombstone-fail");
  const disk = filesDisk(new Map([["x.md", "x"]]));
  const e = await SyncEngine.open(remote, state, session, disk);
  remote.before = (c) => {
    if (c.method === "get" && c.key === retiredKey(e.deviceId))
      throw new Error("tombstone offline");
  };
  await expect(e.push("x.md", utf8("x"), 1)).rejects.toThrow(
    "tombstone offline"
  );
  expect(
    remote.calls.filter((c) => c.method === "put" || c.method === "delete")
  ).toEqual([]);
  const [row] = await state.outbox();
  expect(row?.state).toBe("Preparing");
  expect(row?.blobs[0]?.path).toBe("x.md");
  expect(row?.blobs[0]?.targetBlobIds).toEqual([]);
  expect(state.files.has("x.md")).toBe(false);
  remote.before = undefined;
  await e.recover();
  expect(await state.outbox()).toEqual([]);
  expect(state.files.has("x.md")).toBe(true);
  state.close();
});

test("retirement before commit upload blocks old identity and rotates on recovery", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("devices-precommit-a");
  const stateB = await StateStore.open("devices-precommit-b");
  const filesA = new Map([["a.md", "alpha"]]);
  const filesB = new Map<string, string>();
  const a = await SyncEngine.open(remote, stateA, session, filesDisk(filesA));
  const b = await SyncEngine.open(remote, stateB, session, filesDisk(filesB));
  await a.push("a.md", utf8("alpha"), 1);
  await b.pull();
  await createSnapshot(b);
  filesA.set("b.md", "beta");
  const oldId = a.deviceId;
  const originalPut = remote.put.bind(remote);
  let retired = false;
  remote.put = async (key, body, contentType, options) => {
    const result = await originalPut(key, body, contentType, options);
    if (!retired && key.startsWith("wugan/blobs/")) {
      retired = true;
      await retireDevice(b, oldId);
    }
    return result;
  };
  try {
    await expect(a.push("b.md", utf8("beta"), 2)).rejects.toThrow(
      "当前设备已被标记遗失或淘汰"
    );
  } finally {
    remote.put = originalPut;
  }
  expect(retired).toBe(true);
  expect(await stateA.outbox()).toHaveLength(1);
  expect(await remote.head(headKey(oldId))).not.toBeNull();
  expect(await remote.head(commitKey(oldId, 2))).toBeNull();
  await a.recover();
  const newId = a.deviceId;
  expect(newId).not.toBe(oldId);
  expect(await stateA.outbox()).toEqual([]);
  expect(await remote.head(headKey(newId))).not.toBeNull();
  expect(stateA.files.has("a.md")).toBe(true);
  expect(stateA.files.has("b.md")).toBe(true);
  await b.pull();
  expect(filesB.get("a.md")).toBe("alpha");
  expect(filesB.get("b.md")).toBe("beta");
  stateA.close();
  stateB.close();
});

test("retirement before head upload blocks old identity and rotates on recovery", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("devices-prehead-a");
  const stateB = await StateStore.open("devices-prehead-b");
  const filesA = new Map([["a.md", "alpha"]]);
  const filesB = new Map<string, string>();
  const a = await SyncEngine.open(remote, stateA, session, filesDisk(filesA));
  const b = await SyncEngine.open(remote, stateB, session, filesDisk(filesB));
  await a.push("a.md", utf8("alpha"), 1);
  await b.pull();
  await createSnapshot(b);
  filesA.set("b.md", "beta");
  const oldId = a.deviceId;
  const originalPut = remote.put.bind(remote);
  let retired = false;
  remote.put = async (key, body, contentType, options) => {
    const result = await originalPut(key, body, contentType, options);
    if (!retired && key.includes("/commits/") && key.includes(oldId)) {
      retired = true;
      await retireDevice(b, oldId);
    }
    return result;
  };
  try {
    await expect(a.push("b.md", utf8("beta"), 2)).rejects.toThrow(
      "当前设备已被标记遗失或淘汰"
    );
  } finally {
    remote.put = originalPut;
  }
  expect(retired).toBe(true);
  expect(await stateA.outbox()).toHaveLength(1);
  expect(await remote.head(commitKey(oldId, 2))).not.toBeNull();
  const oldHead = await remote.get(headKey(oldId));
  expect(oldHead).not.toBeNull();
  await a.recover();
  const newId = a.deviceId;
  expect(newId).not.toBe(oldId);
  expect(await stateA.outbox()).toEqual([]);
  expect(await remote.head(headKey(newId))).not.toBeNull();
  expect(stateA.files.has("a.md")).toBe(true);
  expect(stateA.files.has("b.md")).toBe(true);
  await b.pull();
  expect(filesB.get("a.md")).toBe("alpha");
  expect(filesB.get("b.md")).toBe("beta");
  stateA.close();
  stateB.close();
});

test("rotation refreshes the new device profile with old identity metadata", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const filesA = new Map([["a.md", "alpha"]]);
  const filesB = new Map<string, string>();
  const stateA = await StateStore.open("devices-profile-rotate-a");
  const stateB = await StateStore.open("devices-profile-rotate-b");
  const a = await SyncEngine.open(remote, stateA, session, filesDisk(filesA));
  const b = await SyncEngine.open(remote, stateB, session, filesDisk(filesB));
  await a.push("a.md", utf8("alpha"), 1);
  await b.pull();
  await writeOwnProfile(a, { name: "主桌面", platform: "windows" });
  const oldId = a.deviceId;
  await retireDevice(b, oldId);
  filesA.set("b.md", "beta");
  await a.push("b.md", utf8("beta"), 2);
  expect(a.deviceId).not.toBe(oldId);
  const rotated = await readDeviceProfile(a, a.deviceId);
  expect(rotated).toMatchObject({ name: "主桌面", platform: "windows" });
  expect(rotated?.lastSeenAtMs).toBeGreaterThan(0);
  expect(await readDeviceProfile(a, oldId)).toMatchObject({
    name: "主桌面",
    platform: "windows",
  });
  stateA.close();
  stateB.close();
});

test("device profiles distinguish last seen from last publish", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open(`devices-seen-${crypto.randomUUID()}`);
  const files = new Map([["a.md", "alpha"]]);
  const e = await SyncEngine.open(remote, state, session, filesDisk(files));
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(1_700_000_000_000);
    await e.push("a.md", utf8("alpha"), 1);
    clock.mockReturnValue(1_700_000_010_000);
    const first = await ensureOwnProfile(e, "windows");
    expect(first.lastSeenAtMs).toBe(1_700_000_010_000);
    clock.mockReturnValue(1_700_000_020_000);
    const renamed = await updateOwnName(e, "书房电脑");
    expect(renamed.lastSeenAtMs).toBe(1_700_000_020_000);
    clock.mockReturnValue(1_700_000_030_000);
    const refreshed = await ensureOwnProfile(e, "windows");
    expect(refreshed.lastSeenAtMs).toBe(1_700_000_030_000);
    const info = (await listDevices(e)).find(
      (item) => item.deviceId === e.deviceId
    );
    expect(info?.lastActiveAtMs).toBe(1_700_000_000_000);
    expect(info?.lastSeenAtMs).toBe(1_700_000_030_000);
  } finally {
    clock.mockRestore();
  }
  state.close();
});
