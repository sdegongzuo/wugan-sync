import { parse } from "valibot";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { DeviceHead } from "../src/core/schema";
import { decode, utf8 } from "../src/crypto/bytes";
import { createVault, type Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { executeSweep } from "../src/sync/gc-sweep";
import {
  appendHeadLog,
  headLogs,
  listHeadRefs,
  parseHeadLogKey,
} from "../src/sync/head-store";
import { commitKey, headKey } from "../src/sync/protocol";
import { restoreFiles } from "../tools/export";

let sharedV1!: { keys: Keys; vaultId: string; metaBytes: ArrayBuffer };
beforeAll(async () => {
  const created = await createVault("pw");
  const raw = new TextEncoder().encode(JSON.stringify(created.meta));
  sharedV1 = {
    keys: created.keys,
    vaultId: created.meta.vaultId,
    metaBytes: raw.buffer.slice(
      raw.byteOffset,
      raw.byteOffset + raw.byteLength
    ),
  };
});

async function seedSession(remote: FakeRemoteStore) {
  if (!(await remote.head("wugan/vault.json"))) {
    await remote.put(
      "wugan/vault.json",
      sharedV1.metaBytes,
      "application/json"
    );
  }
  return { keys: sharedV1.keys, vaultId: sharedV1.vaultId };
}

function memoryDisk() {
  const files = new Map<string, Uint8Array>();
  const disk: Disk = {
    async apply(op, data) {
      if (op.kind === "put" && data) files.set(op.path, data);
      if (op.kind === "delete") files.delete(op.path);
      if (op.kind === "rename") {
        const existing = files.get(op.from);
        if (existing) {
          files.delete(op.from);
          files.set(op.to, existing);
        }
      }
    },
  };
  return { files, disk };
}

function oldRemote() {
  return Object.assign(new FakeRemoteStore(), { supportsPutIfMatch: false });
}

async function oldDevice(remote: FakeRemoteStore, name: string) {
  const state = await StateStore.open(`${name}-${crypto.randomUUID()}`);
  const session = await seedSession(remote);
  const { files, disk } = memoryDisk();
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, session, engine, files };
}

async function logLines(remote: FakeRemoteStore, key: string) {
  const obj = await remote.get(key);
  if (!obj) return [];
  const text = new TextDecoder().decode(new Uint8Array(obj.body));
  return text
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function headLogKeys(remote: FakeRemoteStore) {
  return (await remote.list(headLogs)).map((obj) => obj.key);
}

test("old OSS repository migrates in place, keeps legacy objects and new device catches up", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "mig-a");
  await a.engine.push("one.md", utf8("one"), 1);
  await a.engine.push("two.md", utf8("two"), 2);
  const deviceA = a.engine.deviceId;
  expect(await remote.list(headLogs)).toHaveLength(0);
  expect(await remote.head(headKey(deviceA))).not.toBeNull();

  remote.supportsAppendObject = true;
  const callsBefore = remote.calls.length;
  await a.engine.push("three.md", utf8("three"), 3);
  const upgradeCalls = remote.calls.slice(callsBefore);
  const writes = upgradeCalls
    .filter((call) => call.method === "put")
    .map((call) => call.key);
  expect(writes.filter((key) => key.startsWith("wugan/commits/"))).toEqual([
    commitKey(deviceA, 3),
  ]);
  expect(writes.some((key) => key.startsWith("wugan/snapshots/"))).toBe(false);
  if (!(await a.state.isOssHeadLogMigrated()))
    throw new Error("migration flag was not persisted");

  const legacy = await remote.get(headKey(deviceA));
  expect(
    parse(
      DeviceHead,
      JSON.parse(
        new TextDecoder().decode(
          new Uint8Array(legacy?.body ?? new ArrayBuffer(0))
        )
      )
    ).latestSeq
  ).toBe(2);
  const keys = await headLogKeys(remote);
  expect(keys).toHaveLength(1);
  const parsed = parseHeadLogKey(keys[0] ?? "");
  expect(parsed).toEqual({ deviceId: deviceA, gen: 1 });
  const entries = await logLines(remote, keys[0] ?? "");
  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({
    kind: "migrate",
    head: { deviceId: deviceA, latestSeq: 2 },
  });
  expect(entries[1]).toMatchObject({
    kind: "publish",
    head: { deviceId: deviceA, latestSeq: 3 },
  });

  const b = await oldDevice(remote, "mig-b");
  expect((await b.engine.pull()).commits).toBe(3);
  expect(b.files.get("one.md")).toEqual(utf8("one"));
  expect(b.files.get("two.md")).toEqual(utf8("two"));
  expect(b.files.get("three.md")).toEqual(utf8("three"));
  expect(await b.state.isOssHeadLogMigrated()).toBe(true);

  // upgrades never touch legacy head; old heads remain as read-only fallback
  const legacyAfter = await remote.get(headKey(deviceA));
  expect(legacyAfter?.etag).toBe(legacy?.etag);

  // no-change probe: only one list, zero GET/range, zero readwrite transactions
  const spy = vi.spyOn(IDBDatabase.prototype, "transaction");
  remote.calls.length = 0;
  try {
    expect((await b.engine.pull()).commits).toBe(0);
    expect(
      remote.calls
        .filter((call) => !call.key.startsWith("wugan/retired/"))
        .map((call) => call.key)
    ).toEqual([headLogs]);
    expect(
      spy.mock.calls.filter((call) => call[1] === "readwrite")
    ).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
  a.state.close();
  b.state.close();
}, 10000);

test("migration preserves retired heads and promotes behind legacy head via witnessed commits", async () => {
  const remote = oldRemote();
  const e = await oldDevice(remote, "mig-e");
  const c = await oldDevice(remote, "mig-c");
  const b = await oldDevice(remote, "mig-b");
  await c.engine.push("v1.md", utf8("v1"), 1);
  await c.engine.push("v2.md", utf8("v2"), 2);
  const deviceC = c.engine.deviceId;
  const deviceB = b.engine.deviceId;
  // B already synced C seq 2 with the old protocol
  await b.engine.pull();
  expect((await b.state.getSeen())?.[deviceC]).toBe(2);
  // legacy head of C was left behind at seq 1 (late stale PUT on old client)
  const stale = parse(DeviceHead, {
    formatVersion: 1,
    deviceId: deviceC,
    latestSeq: 1,
    minRetainedSeq: 1,
    updatedAtMs: 1,
  });
  await remote.put(
    headKey(deviceC),
    utf8(JSON.stringify(stale)).buffer,
    "application/json"
  );
  // retired legacy head for device E
  await e.engine.push("retired.md", utf8("r"), 1);
  const deviceE = e.engine.deviceId;
  const eHeadObj = await remote.get(headKey(deviceE));
  const eHead = parse(
    DeviceHead,
    JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(eHeadObj?.body ?? new ArrayBuffer(0))
      )
    )
  );
  await remote.put(
    headKey(deviceE),
    utf8(JSON.stringify({ ...eHead, status: "retired" })).buffer,
    "application/json"
  );

  remote.supportsAppendObject = true;
  // E is a fresh-ish client with empty seen: seeds C migrate row at legacy seq 1
  await e.engine.pull();
  let cKeys = (await headLogKeys(remote)).filter((key) =>
    key.includes(deviceC)
  );
  expect(cKeys).toHaveLength(1);
  let rows = await logLines(remote, cKeys[0] ?? "");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    kind: "migrate",
    head: { latestSeq: 1 },
  });
  expect(rows[0]?.actorDeviceId).toBe(deviceE);
  // the retired device was seeded with retired status preserved
  const eKeys = (await headLogKeys(remote)).filter((key) =>
    key.includes(deviceE)
  );
  const eRows = await logLines(remote, eKeys[0] ?? "");
  expect(eRows[0]).toMatchObject({
    kind: "migrate",
    head: { deviceId: deviceE, status: "retired" },
  });

  // B upgrades: log tail is still migrate and localSeen[C] = 2, commits 1..2 exist
  await b.engine.pull();
  cKeys = (await headLogKeys(remote)).filter((key) => key.includes(deviceC));
  rows = await logLines(remote, cKeys[0] ?? "");
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({
    kind: "migrate",
    head: { deviceId: deviceC, latestSeq: 2 },
    actorDeviceId: deviceB,
  });

  // C upgrades, sees the promoted migrate tail, then publishes non-migrate
  await c.engine.push("v3.md", utf8("v3"), 3);
  rows = await logLines(remote, cKeys[0] ?? "");
  expect(rows[rows.length - 1]).toMatchObject({
    kind: "publish",
    head: { deviceId: deviceC, latestSeq: 3 },
  });
  expect((await c.state.getSeen())?.[deviceC]).toBe(3);

  // B pulls the new commit from the migrated log
  remote.calls.length = 0;
  expect((await b.engine.pull()).commits).toBe(1);
  expect(b.files.get("v2.md")).toEqual(utf8("v2"));
  expect(b.files.get("v3.md")).toEqual(utf8("v3"));

  // OSS real sweep remains disabled; dry-run preview path is separate
  const sweep = await SyncEngine.open(
    remote,
    e.state,
    e.session,
    memoryDisk().disk
  );
  await expect(executeSweep(sweep, {} as never, 0)).rejects.toThrow(
    "仅支持清理预览"
  );
  b.state.close();
  c.state.close();
  e.state.close();
}, 10000);

test("read-only old repository pulls via legacy fallback, then reads new head logs", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "ro-a");
  await a.engine.push("note.md", utf8("legacy"), 1);
  const deviceA = a.engine.deviceId;
  remote.supportsAppendObject = true;

  const stateRo = await StateStore.open(`ro1-${crypto.randomUUID()}`);
  const { files, disk } = memoryDisk();
  const engineRo = await SyncEngine.open(
    remote,
    stateRo,
    await seedSession(remote),
    disk
  );
  engineRo.writeBlockedReason = "OSS 只读";
  const appendSpy = vi.spyOn(remote, "appendObject");
  await engineRo.pull();
  expect(files.get("note.md")).toEqual(utf8("legacy"));
  expect(await remote.list(headLogs)).toHaveLength(0);
  expect(appendSpy).not.toHaveBeenCalled();
  expect(await stateRo.isOssHeadLogMigrated()).toBe(false);
  appendSpy.mockRestore();
  stateRo.close();

  // a writable client migrates; remove legacy object to prove log is used
  await a.engine.pull();
  expect((await headLogKeys(remote)).length).toBeGreaterThan(0);
  await remote.delete(headKey(deviceA));
  const stateRo2 = await StateStore.open(`ro2-${crypto.randomUUID()}`);
  const files2 = memoryDisk();
  const engineRo2 = await SyncEngine.open(
    remote,
    stateRo2,
    await seedSession(remote),
    files2.disk
  );
  engineRo2.writeBlockedReason = "OSS 只读";
  await engineRo2.pull();
  expect(files2.files.get("note.md")).toEqual(utf8("legacy"));
  stateRo2.close();
  a.state.close();
}, 10000);

test("read-only export of an old OSS repository reads legacy heads without writes", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "export-a");
  await a.engine.push("exp.md", utf8("content"), 1);
  remote.supportsAppendObject = true;
  const source = {
    list: remote.list.bind(remote),
    get: remote.get.bind(remote),
    head: remote.head.bind(remote),
    getRange: remote.getRange.bind(remote),
    supportsAppendObject: true as const,
  };
  const files = await restoreFiles(source, "pw");
  expect(files.get("exp.md")?.data).toEqual(utf8("content"));
  expect(await remote.list(headLogs)).toHaveLength(0);
  a.state.close();
}, 10000);

test("migration never fabricates missing legacy heads from local seen alone", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "noseed-a");
  const b = await oldDevice(remote, "noseed-b");
  await b.engine.push("b.md", utf8("from-b"), 1);
  await a.engine.pull();
  const deviceB = b.engine.deviceId;
  expect((await a.state.getSeen())?.[deviceB]).toBe(1);

  await remote.delete(headKey(deviceB));
  remote.supportsAppendObject = true;
  await a.engine.ensureOssMigrated();

  const logKeys = await headLogKeys(remote);
  expect(logKeys.some((key) => key.includes(deviceB))).toBe(false);
  expect(await a.state.isOssHeadLogMigrated()).toBe(true);
  expect((await a.state.getSeen())?.[deviceB]).toBe(1);
  a.state.close();
  b.state.close();
}, 10000);

test("migration refuses promotion when witnessed remote commits are missing", async () => {
  const remote = oldRemote();
  const b = await oldDevice(remote, "wit-b");
  const c = await oldDevice(remote, "wit-c");
  await c.engine.push("v1.md", utf8("1"), 1);
  await c.engine.push("v2.md", utf8("2"), 2);
  await b.engine.pull();
  const deviceC = c.engine.deviceId;
  expect((await b.state.getSeen())?.[deviceC]).toBe(2);
  const stale = parse(DeviceHead, {
    formatVersion: 1,
    deviceId: deviceC,
    latestSeq: 1,
    minRetainedSeq: 1,
    updatedAtMs: 1,
  });
  await remote.put(
    headKey(deviceC),
    utf8(JSON.stringify(stale)).buffer,
    "application/json"
  );
  await remote.delete(commitKey(deviceC, 2));

  remote.supportsAppendObject = true;
  await expect(b.engine.ensureOssMigrated()).rejects.toThrow(
    "远端提交序列不完整"
  );
  expect(await b.state.isOssHeadLogMigrated()).toBe(false);
  const cKeys = (await headLogKeys(remote)).filter((key) =>
    key.includes(deviceC)
  );
  expect(cKeys).toHaveLength(0);
  b.state.close();
  c.state.close();
}, 10000);

test("partial migration read-only pull and export merge legacy heads per device", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "part-a");
  const b = await oldDevice(remote, "part-b");
  await a.engine.push("a1.md", utf8("a1-v1"), 1);
  await a.engine.push("a2.md", utf8("a2-only-in-log"), 2);
  await b.engine.push("b1.md", utf8("b1-only-legacy"), 1);
  const deviceA = a.engine.deviceId;
  const deviceB = b.engine.deviceId;

  remote.supportsAppendObject = true;
  const objA = await remote.get(headKey(deviceA));
  const legacyA = parse(
    DeviceHead,
    JSON.parse(decode(new Uint8Array(objA?.body ?? new ArrayBuffer(0))))
  );
  await appendHeadLog(
    { remote, state: a.state },
    deviceA,
    { head: legacyA, kind: "migrate", opId: "seed-only-device-a" },
    { allowCreate: true }
  );
  await remote.put(
    headKey(deviceA),
    utf8(JSON.stringify({ ...legacyA, latestSeq: 1 })).buffer,
    "application/json"
  );

  const refs = await listHeadRefs(
    { remote, state: a.state },
    { legacy: "missing" }
  );
  expect(refs).toHaveLength(2);
  expect(refs.map((ref) => [ref.deviceId, ref.legacy]).sort()).toEqual(
    [
      [deviceA, false],
      [deviceB, true],
    ].sort()
  );

  const stateRo = await StateStore.open(`part-ro-${crypto.randomUUID()}`);
  const files = new Map<string, Uint8Array>();
  const engineRo = await SyncEngine.open(
    remote,
    stateRo,
    await seedSession(remote),
    {
      async apply(op, data) {
        if (op.kind === "put" && data) files.set(op.path, data);
        if (op.kind === "delete") files.delete(op.path);
      },
    }
  );
  engineRo.writeBlockedReason = "OSS 只读";
  const appendSpy = vi.spyOn(remote, "appendObject");
  await engineRo.pull();
  expect(appendSpy).not.toHaveBeenCalled();
  expect(files.get("a1.md")).toEqual(utf8("a1-v1"));
  expect(files.get("a2.md")).toEqual(utf8("a2-only-in-log"));
  expect(files.get("b1.md")).toEqual(utf8("b1-only-legacy"));
  stateRo.close();

  const exported = await restoreFiles(
    {
      list: remote.list.bind(remote),
      get: remote.get.bind(remote),
      head: remote.head.bind(remote),
      getRange: remote.getRange.bind(remote),
      supportsAppendObject: true as const,
    },
    "pw"
  );
  expect(exported.get("a1.md")?.data).toEqual(utf8("a1-v1"));
  expect(exported.get("a2.md")?.data).toEqual(utf8("a2-only-in-log"));
  expect(exported.get("b1.md")?.data).toEqual(utf8("b1-only-legacy"));

  await a.engine.ensureOssMigrated();
  const after = await listHeadRefs(
    { remote, state: a.state },
    { legacy: "missing" }
  );
  expect(after).toHaveLength(2);
  expect(after.every((ref) => !ref.legacy)).toBe(true);
  a.state.close();
  b.state.close();
}, 15000);

test("migration never appends migrate after device writes publish during verifyCommits", async () => {
  const remote = oldRemote();
  const a = await oldDevice(remote, "kind-a");
  const b = await oldDevice(remote, "kind-b");
  await b.engine.push("b1.md", utf8("b1"), 1);
  await b.engine.push("b2.md", utf8("b2"), 2);
  const deviceB = b.engine.deviceId;
  await a.engine.pull();
  await remote.delete(headKey(deviceB));

  const headA = parse(DeviceHead, {
    formatVersion: 1,
    deviceId: deviceB,
    latestSeq: 1,
    minRetainedSeq: 1,
    updatedAtMs: 2000,
  });
  await remote.put(
    headKey(deviceB),
    utf8(JSON.stringify(headA)).buffer as ArrayBuffer,
    "application/json"
  );
  remote.supportsAppendObject = true;

  let injected = false;
  const origList = remote.list.bind(remote);
  vi.spyOn(remote, "list").mockImplementation(async (prefix, options) => {
    const res = await origList(prefix, options);
    if (!injected && prefix === `wugan/commits/${deviceB}/`) {
      injected = true;
      const own = await appendHeadLog(
        { remote, state: b.state },
        deviceB,
        {
          head: { ...headA, latestSeq: 2 },
          kind: "publish",
          opId: "self-publish-race-1",
        },
        { allowCreate: true }
      );
      expect(own.status).toBe("appended");
    }
    return res;
  });

  await a.engine.ensureOssMigrated();
  expect(injected).toBe(true);
  const lines = await logLines(
    remote,
    `wugan/heads-log/${deviceB}.000001.ndjson`
  );
  expect(lines.map((l) => l.kind)).toEqual(["publish"]);
  a.state.close();
  b.state.close();
}, 15000);
