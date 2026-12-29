import { expect, test } from "vitest";
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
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
import { headKey } from "../src/sync/protocol";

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
  const { keys, meta } = await createVault("pw");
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
  const { keys, meta } = await createVault("pw");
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
