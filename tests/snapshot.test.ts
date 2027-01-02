import { beforeAll, expect, test, vi } from "vitest";
import type { Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { resolveConflict } from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import { commitKey, headBytes, headKey } from "../src/sync/protocol";
import {
  catchup,
  createSnapshot,
  selectSnapshot,
  snapshotBlockReason,
  snapshotIfDue,
} from "../src/sync/snapshot-manager";
import { restoreFiles } from "../tools/export";
import {
  createEnvelopeKeysOnly,
  createV2VaultSnapshot,
} from "./helpers/v2-fixture";

function textDisk(files: Map<string, string>) {
  const disk = {
    files,
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op: Op, data?: Bytes) {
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
  return disk;
}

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
test("snapshot selection filters causally dominated candidates globally", () => {
  const base = {
    formatVersion: 1 as const,
    vaultId: "v",
    files: [],
  };
  const s1 = {
    ...base,
    deviceId: "a",
    createdAtMs: 1000,
    contentHash: "s1",
    seen: { a: 2 },
  };
  const s2 = {
    ...base,
    deviceId: "c",
    createdAtMs: 2000,
    contentHash: "s2",
    seen: { c: 1 },
  };
  const s3 = {
    ...base,
    deviceId: "a",
    createdAtMs: 3000,
    contentHash: "s3",
    seen: { a: 1 },
  };
  expect(selectSnapshot([s1, s2, s3])).toBe(s2);
});
function deleteRawMeta(appId: string, key: string) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(`wugan-sync-${appId}`);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
test("local state from an older store cannot create trusted snapshots", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const files = new Map<string, string>();
  let state = await StateStore.open("untrusted-local");
  let engine = await SyncEngine.open(remote, state, session, textDisk(files));
  await engine.push("a.md", utf8("old"), 1);
  state.close();
  await deleteRawMeta("untrusted-local", "snapshotGuard");
  state = await StateStore.open("untrusted-local");
  engine = await SyncEngine.open(remote, state, session, textDisk(files));
  expect(await state.snapshotTrusted()).toBe(false);
  expect(await snapshotBlockReason(engine)).toContain("旧版本");
  await expect(createSnapshot(engine)).rejects.toThrow("旧版本");
  await snapshotIfDue(engine);
  expect(await remote.list("wugan/snapshots/")).toEqual([]);
  state.close();
});
test("catchup picks the global causally maximal snapshot among three candidates", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("three-snap-a");
  const stateC = await StateStore.open("three-snap-c");
  const a = await SyncEngine.open(remote, stateA, session, textDisk(new Map()));
  const c = await SyncEngine.open(remote, stateC, session, textDisk(new Map()));
  const clock = vi.spyOn(Date, "now");
  let s1: string;
  let s2: string;
  let rowA1: unknown;
  try {
    clock.mockReturnValue(500);
    await a.push("a.md", utf8("a1"), 1);
    rowA1 = { ...stateA.files.get("a.md") };
    await a.push("a.md", utf8("a2"), 2);
    clock.mockReturnValue(1000);
    s1 = await createSnapshot(a);
    clock.mockReturnValue(2000);
    await c.push("c.md", utf8("c1"), 1);
    s2 = await createSnapshot(c);
  } finally {
    clock.mockRestore();
  }
  const s3 = {
    formatVersion: 1 as const,
    vaultId: session.vaultId,
    deviceId: "snap-old",
    createdAtMs: 3000,
    seen: { [a.deviceId]: 1 },
    files: [rowA1],
    guard: "strict-v1" as const,
  };
  const bytes = await encodeMetadata(
    session.keys.metaKey,
    session.vaultId,
    5,
    s3
  );
  const hash = await sha256(bytes);
  const s3Key = `wugan/snapshots/3000-snap-old-${hash}.json.gz.enc`;
  await remote.put(s3Key, bytes.buffer, "application/octet-stream");
  const filesD = new Map<string, string>();
  const stateD = await StateStore.open("three-snap-d");
  const d = await SyncEngine.open(remote, stateD, session, textDisk(filesD));
  remote.calls.length = 0;
  await d.pull();
  const gets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/snapshots/")
    )
    .map((call) => call.key);
  expect(new Set(gets)).toEqual(new Set([s1, s2, s3Key]));
  expect(gets).toHaveLength(3);
  expect(filesD.get("a.md")).toBe("a2");
  expect(filesD.get("c.md")).toBe("c1");
  stateA.close();
  stateC.close();
  stateD.close();
});
test("retention gap catches up from snapshot then resumes incremental", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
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
let snapV2: Awaited<ReturnType<typeof createV2VaultSnapshot>>;
beforeAll(async () => {
  snapV2 = await createV2VaultSnapshot({ password: "pw" });
}, 30_000);

test("local-held conflict blocks automatic and manual snapshots until resolved", async () => {
  const cloned = await snapV2.clone(`snap-seed-${crypto.randomUUID()}`);
  cloned.state.close();
  const { remote, session } = cloned;
  const filesA = new Map([["data.bin", "v1"]]);
  const filesB = new Map<string, string>();
  const diskA = textDisk(filesA);
  const diskB = textDisk(filesB);
  const stateA = await StateStore.open("gate-a");
  const stateB = await StateStore.open("gate-b");
  const a = await SyncEngine.open(remote, stateA, session, diskA);
  const b = await SyncEngine.open(remote, stateB, session, diskB);
  await a.push("data.bin", utf8("v1"), 1);
  await b.pull();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    filesA.set("data.bin", "v2");
    await a.push("data.bin", utf8("v2"), 1);
    now = 2000;
    filesB.set("data.bin", "local-offline-edit");
    await b.pull();
    expect(filesB.get("data.bin")).toBe("local-offline-edit");
    expect(stateB.getConflicts()).toHaveLength(1);
    expect(stateB.getConflicts()[0].mode).toBe("local-held");
    expect(await snapshotBlockReason(b)).toBe("存在未解决冲突");
    await expect(createSnapshot(b)).rejects.toThrow("存在未解决冲突");
    await snapshotIfDue(b);
    await snapshotIfDue(b, undefined, 1);
    expect(await remote.list("wugan/snapshots/")).toEqual([]);
    now = 3000;
    await resolveConflict(b, stateB.getConflicts()[0].id, {
      kind: "take-other",
    });
    expect(stateB.getConflicts()).toEqual([]);
    expect(filesB.get("data.bin")).toBe("v2");
    expect(await snapshotBlockReason(b, 1)).toBe("存在待同步变更");
    await expect(createSnapshot(b, undefined, 1)).rejects.toThrow(
      "存在待同步变更"
    );
    await snapshotIfDue(b, undefined, 1);
    expect(await remote.list("wugan/snapshots/")).toEqual([]);
    const name = await createSnapshot(b);
    expect(name.startsWith("wugan/snapshots/")).toBe(true);
    const commits = await remote.list("wugan/commits/");
    for (const obj of commits) await remote.delete(obj.key);
    await remote.put(
      headKey(a.deviceId),
      headBytes(a.deviceId, 2, 3),
      "application/json"
    );
    await remote.put(
      headKey(b.deviceId),
      headBytes(b.deviceId, 1, 2),
      "application/json"
    );
    const filesC = new Map<string, string>();
    const diskC = textDisk(filesC);
    const stateC = await StateStore.open("gate-c");
    const c = await SyncEngine.open(remote, stateC, session, diskC);
    await c.pull();
    expect(filesC.get("data.bin")).toBe("v2");
    expect(stateC.getConflicts()).toEqual([]);
    const exported = await restoreFiles(remote, "pw", {
      secretKeyText: cloned.secretKeyEncoded,
    });
    const bytes = exported.get("data.bin")?.data;
    const expected = await sha256(utf8("v2"));
    for (const value of [
      utf8(filesA.get("data.bin") ?? ""),
      utf8(filesB.get("data.bin") ?? ""),
      utf8(filesC.get("data.bin") ?? ""),
      bytes ?? new Uint8Array(),
    ])
      expect(await sha256(value)).toBe(expected);
    stateC.close();
  } finally {
    clock.mockRestore();
  }
  stateA.close();
  stateB.close();
});
test("catchup scans all snapshots and reloads the causally newest winner", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("lazy-snap-a");
  const a = await SyncEngine.open(remote, stateA, session, {
    async apply() {},
  });
  let older: string;
  let newer: string;
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(1000);
    await a.push("a.md", utf8("one"), 1);
    older = await createSnapshot(a);
    clock.mockReturnValue(2000);
    await a.push("b.md", utf8("two"), 2);
    newer = await createSnapshot(a);
  } finally {
    clock.mockRestore();
  }
  await remote.delete(commitKey(a.deviceId, 1));
  await remote.put(
    headKey(a.deviceId),
    headBytes(a.deviceId, 2, 2),
    "application/json"
  );
  const filesC = new Map<string, string>();
  const stateC = await StateStore.open("lazy-snap-c");
  const c = await SyncEngine.open(remote, stateC, session, textDisk(filesC));
  remote.calls.length = 0;
  await c.pull();
  const snapshotGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/snapshots/")
    )
    .map((call) => call.key);
  expect(new Set(snapshotGets)).toEqual(new Set([older, newer]));
  expect(snapshotGets[snapshotGets.length - 1]).toBe(newer);
  expect(
    remote.calls.filter(
      (call) =>
        call.method === "list" && call.key === `wugan/commits/${a.deviceId}/`
    )
  ).toHaveLength(1);
  expect(filesC.get("a.md")).toBe("one");
  expect(filesC.get("b.md")).toBe("two");
  await expect(remote.get(older)).resolves.not.toBeNull();
  stateA.close();
  stateC.close();
});
test("causal snapshot selection ignores newer timestamp on stale snapshot", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("skew-a");
  const a = await SyncEngine.open(remote, stateA, session, {
    async apply() {},
  });
  const clock = vi.spyOn(Date, "now");
  let stale: string;
  let best: string;
  try {
    clock.mockReturnValue(5000);
    await a.push("a.md", utf8("one"), 1);
    stale = await createSnapshot(a);
    clock.mockReturnValue(1000);
    await a.push("b.md", utf8("two"), 2);
    best = await createSnapshot(a);
    expect(stale > best).toBe(true);
  } finally {
    clock.mockRestore();
  }
  const filesC = new Map<string, string>();
  const stateC = await StateStore.open("skew-c");
  const c = await SyncEngine.open(remote, stateC, session, textDisk(filesC));
  remote.calls.length = 0;
  await c.pull();
  const snapshotGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/snapshots/")
    )
    .map((call) => call.key);
  expect(new Set(snapshotGets)).toEqual(new Set([stale, best]));
  expect(snapshotGets).toHaveLength(2);
  expect(filesC.get("a.md")).toBe("one");
  expect(filesC.get("b.md")).toBe("two");
  stateA.close();
  stateC.close();
});
test("legacy snapshot without strict guard is rejected after history sweep", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open("legacy-a");
  const a = await SyncEngine.open(remote, stateA, session, {
    async apply() {},
  });
  await a.push("a.md", utf8("old"), 1);
  const staleRow = [...stateA.files.values()][0];
  await a.push("a.md", utf8("new"), 2);
  const stale = {
    formatVersion: 1 as const,
    vaultId: session.vaultId,
    deviceId: "legacy",
    createdAtMs: 9_999_999_999_999,
    seen: { [a.deviceId]: 2 },
    files: [staleRow],
  };
  const bytes = await encodeMetadata(
    session.keys.metaKey,
    session.vaultId,
    5,
    stale
  );
  const hash = await sha256(bytes);
  await remote.put(
    `wugan/snapshots/${stale.createdAtMs}-legacy-${hash}.json.gz.enc`,
    bytes.buffer,
    "application/octet-stream"
  );
  await remote.delete(commitKey(a.deviceId, 1));
  await remote.delete(commitKey(a.deviceId, 2));
  await remote.put(
    headKey(a.deviceId),
    headBytes(a.deviceId, 2, 3),
    "application/json"
  );
  const stateC = await StateStore.open("legacy-c");
  const c = await SyncEngine.open(remote, stateC, session, textDisk(new Map()));
  await expect(c.pull()).rejects.toThrow("完整数据的设备");
  expect(await stateC.getSeen()).toBeUndefined();
  stateA.close();
  stateC.close();
});

function auditMemDisk(
  files: Map<string, { data: Bytes; mtimeMs: number }>
): Disk & {
  read: NonNullable<Disk["read"]>;
  size: NonNullable<Disk["size"]>;
  list: () => { path: string; size: number; mtimeMs: number }[];
} {
  return {
    list() {
      return [...files.entries()].map(([path, file]) => ({
        path,
        size: file.data.length,
        mtimeMs: file.mtimeMs,
      }));
    },
    async size(path) {
      return files.get(path)?.data.length ?? null;
    },
    async read(path) {
      const f = files.get(path);
      return f ? { data: f.data.slice(), mtimeMs: f.mtimeMs } : null;
    },
    async apply(op, data) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing data");
        files.set(op.path, { data: data.slice(), mtimeMs: op.mtimeMs });
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const f = files.get(op.from);
        if (!f) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, f);
      }
    },
  };
}

test("catchUpSnapshot loads each valid snapshot only once without refetching best", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const stateA = await StateStore.open(`audit-snap-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`audit-snap-b-${crypto.randomUUID()}`);
  try {
    const a = await SyncEngine.open(
      remote,
      stateA,
      session,
      auditMemDisk(new Map())
    );
    const b = await SyncEngine.open(
      remote,
      stateB,
      session,
      auditMemDisk(new Map())
    );
    await a.push("a.md", utf8("snapshot content"), 1000);
    await createSnapshot(a);

    const gets = new Map<string, number>();
    const origGet = remote.get.bind(remote);
    vi.spyOn(remote, "get").mockImplementation(async (key, options) => {
      if (key.includes("/snapshots/")) {
        gets.set(key, (gets.get(key) ?? 0) + 1);
      }
      return origGet(key, options);
    });

    const refs = await listHeadRefs({ remote, state: stateB });
    await catchup(b, refs, {}, false, true);
    expect(gets.size).toBe(1);
    for (const count of gets.values()) {
      expect(count).toBe(1);
    }
  } finally {
    vi.restoreAllMocks();
    stateA.close();
    stateB.close();
  }
});
