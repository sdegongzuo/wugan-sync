import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { createFileDraft, packFile } from "../src/crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
import type { Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import {
  availableRestorePath,
  deletedHistory,
  pathHistory,
  readVersion,
  restoreVersion,
} from "../src/sync/history";
import { blobKey, commitKey } from "../src/sync/protocol";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

type Session = { keys: Keys; vaultId: string };
function diskOf(files: Map<string, string>): Disk & {
  read: NonNullable<Disk["read"]>;
} {
  return {
    async read(path) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op, content, expected) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        if (expected !== undefined) {
          const current = files.get(op.path);
          const actual =
            current === undefined ? null : await sha256(utf8(current));
          if (actual !== expected) throw new Error("Local file changed");
        }
        files.set(op.path, decode(content));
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
async function device(
  remote: FakeRemoteStore,
  session: Session,
  files = new Map<string, string>()
) {
  const state = await StateStore.open(`history-${crypto.randomUUID()}`);
  const disk = diskOf(files);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, engine, files };
}
test("history scans all devices newest first and restores as copy and overwrite", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  const b = await device(remote, session);
  await a.engine.push("note.md", utf8("v1"), 1);
  a.files.set("note.md", "v2");
  await a.engine.push("note.md", utf8("v2"), 2);
  await b.engine.pull();
  b.files.set("note.md", "v3");
  await b.engine.push("note.md", utf8("v3"), 3);
  await a.engine.pull();
  const versions = await pathHistory(a.engine, "note.md");
  expect(versions).toHaveLength(3);
  expect(
    versions
      .filter((v) => v.deviceId === a.engine.deviceId)
      .map((v) => v.seq)
      .sort()
  ).toEqual([1, 2]);
  expect(
    versions.some((v) => v.deviceId === b.engine.deviceId && v.seq === 1)
  ).toBe(true);
  expect(versions.map((v) => v.createdAtMs)).toEqual(
    [...versions]
      .sort((x, y) => y.createdAtMs - x.createdAtMs)
      .map((v) => v.createdAtMs)
  );
  const oldest = versions.find(
    (v) => v.seq === 1 && v.deviceId === a.engine.deviceId
  );
  if (!oldest?.blob) throw new Error("missing oldest blob");
  expect(decode(await readVersion(a.engine, oldest.blob))).toBe("v1");
  const copyPath = await restoreVersion(a.engine, "note.md", oldest, "copy");
  expect(copyPath).toContain("-恢复-");
  expect(a.files.get(copyPath)).toBe("v1");
  expect(a.files.get("note.md")).toBe("v3");
  expect(a.state.files.has(copyPath)).toBe(true);
  expect(await availableRestorePath(a.engine, "note.md", 0)).not.toBe(copyPath);
  const target = await restoreVersion(a.engine, "note.md", oldest, "overwrite");
  expect(target).toBe("note.md");
  expect(a.files.get("note.md")).toBe("v1");
  await b.engine.pull();
  expect(b.files.get("note.md")).toBe("v1");
  expect(b.files.get(copyPath)).toBe("v1");
  a.state.close();
  b.state.close();
}, 15000);
test("history records rename and delete with restorable base content", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session);
  await a.engine.push("a.md", utf8("alpha"), 1);
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  await a.engine.change({ kind: "delete", path: "b.md" });
  const fromA = await pathHistory(a.engine, "a.md");
  expect(fromA.map((v) => v.kind)).toEqual(
    expect.arrayContaining(["put", "rename"])
  );
  const fromB = await pathHistory(a.engine, "b.md");
  expect(fromB.map((v) => v.kind)).toEqual(
    expect.arrayContaining(["rename", "delete"])
  );
  const rename = fromB.find((v) => v.kind === "rename");
  if (!rename?.blob) throw new Error("missing rename blob");
  expect(decode(await readVersion(a.engine, rename.blob))).toBe("alpha");
  const restored = await restoreVersion(a.engine, "b.md", rename, "copy");
  expect(a.files.get(restored)).toBe("alpha");
  a.state.close();
}, 15000);
test("chunked historical versions decrypt and restore", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const state = await StateStore.open(`history-${crypto.randomUUID()}`);
  const files = new Map<string, Bytes>();
  const disk: Disk = {
    async read(path) {
      const data = files.get(path);
      return data ? { data: data.slice(), mtimeMs: 1 } : null;
    },
    async apply(op, content) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        files.set(op.path, content.slice());
      } else if (op.kind === "delete") files.delete(op.path);
      else {
        const data = files.get(op.from);
        if (!data) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, data);
      }
    },
  };
  const engine = await SyncEngine.open(remote, state, session, disk);
  const big = new Uint8Array(CHUNK_SIZE + 128);
  for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
  files.set("big.bin", big.slice());
  await engine.push("big.bin", big, 1);
  files.set("big.bin", utf8("small"));
  await engine.push("big.bin", utf8("small"), 2);
  const versions = await pathHistory(engine, "big.bin");
  expect(versions).toHaveLength(2);
  const old = versions.find((v) => v.blob?.kind === "chunked");
  if (!old?.blob) throw new Error("missing chunked version");
  const bytes = await readVersion(engine, old.blob);
  expect(bytes.length).toBe(big.length);
  expect(bytes[CHUNK_SIZE]).toBe(big[CHUNK_SIZE]);
  const restoredPath = await restoreVersion(engine, "big.bin", old, "copy");
  expect(files.get(restoredPath)).toEqual(big);
  expect(files.get("big.bin")).toEqual(utf8("small"));
  expect(state.files.get(restoredPath)?.blob.kind).toBe("chunked");
  state.close();
}, 15000);

test("history pagination and commit index cache", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  for (let n = 1; n <= 4; n++) {
    a.files.set("note.md", `v${n}`);
    await a.engine.push("note.md", utf8(`v${n}`), n);
  }
  const all = await pathHistory(a.engine, "note.md");
  expect(all).toHaveLength(4);
  const page = await pathHistory(a.engine, "note.md", undefined, {
    offset: 1,
    limit: 2,
  });
  expect(page.map((v) => v.mtimeMs)).toEqual([3, 2]);
  const isCommitGet = (c: { key: string }) =>
    c.key.startsWith("wugan/commits/") && c.key.endsWith(".enc");
  const before = remote.calls.filter(isCommitGet).length;
  await pathHistory(a.engine, "note.md");
  const after = remote.calls.filter(isCommitGet).length;
  expect(after).toBe(before);
  a.state.close();
});

test("deletedHistory filters by path and time and keeps rename-chain content", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session);
  await a.engine.push("a.md", utf8("alpha"), 1);
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  await a.engine.change({ kind: "rename", from: "b.md", to: "c.md" });
  await a.engine.push("other.md", utf8("other"), 1);
  await a.engine.change({ kind: "delete", path: "c.md" });
  await a.engine.change({ kind: "delete", path: "other.md" });
  const all = await deletedHistory(a.engine);
  expect(all.map((v) => v.path).sort()).toEqual(["c.md", "other.md"]);
  const byPath = await deletedHistory(a.engine, { path: "C.MD" });
  expect(byPath).toHaveLength(1);
  const record = byPath[0];
  expect(record.kind).toBe("delete");
  expect(record.restorable).toBe(true);
  if (!record.blob) throw new Error("missing delete blob");
  expect(decode(await readVersion(a.engine, record.blob))).toBe("alpha");
  const other = all.find((v) => v.path === "other.md");
  if (!other) throw new Error("missing other delete");
  const latest = Math.max(record.createdAtMs, other.createdAtMs);
  const earliest = Math.min(record.createdAtMs, other.createdAtMs);
  expect(await deletedHistory(a.engine, { fromMs: latest + 1 })).toEqual([]);
  expect(await deletedHistory(a.engine, { toMs: earliest - 1 })).toEqual([]);
  expect(
    await deletedHistory(a.engine, {
      path: "C.MD",
      fromMs: record.createdAtMs,
      toMs: record.createdAtMs,
    })
  ).toHaveLength(1);
  const restored = await restoreVersion(a.engine, record.path, record, "copy");
  expect(a.files.get(restored)).toBe("alpha");
  a.state.close();
}, 15000);

test("path reuse creates a fresh identity while rename chains stay traceable", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session);
  await a.engine.push("a.md", utf8("v1"), 1);
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  await a.engine.change({ kind: "rename", from: "b.md", to: "c.md" });
  await a.engine.push("a.md", utf8("v2"), 2);
  const reused = await pathHistory(a.engine, "a.md");
  expect(reused).toHaveLength(1);
  expect(reused[0].kind).toBe("put");
  if (!reused[0].blob) throw new Error("missing reused blob");
  expect(decode(await readVersion(a.engine, reused[0].blob))).toBe("v2");
  const chain = await pathHistory(a.engine, "c.md");
  expect(chain).toHaveLength(3);
  expect(chain.map((v) => v.kind).sort()).toEqual(
    ["put", "rename", "rename"].sort()
  );
  const oldest = chain[chain.length - 1];
  if (!oldest.blob) throw new Error("missing old blob");
  expect(decode(await readVersion(a.engine, oldest.blob))).toBe("v1");
  a.state.close();
}, 15000);

test("history orders commits causally when clocks roll back", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["a.md", "alpha"]]));
  const b = await device(remote, session);
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(2_000_000);
    await a.engine.push("a.md", utf8("alpha"), 1);
    await b.engine.pull();
    clock.mockReturnValue(1_000_000);
    await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
    const sameDevice = await pathHistory(a.engine, "b.md");
    expect(sameDevice.map((v) => v.kind).sort()).toEqual(
      ["put", "rename"].sort()
    );
  } finally {
    clock.mockRestore();
  }
  a.state.close();
  b.state.close();
}, 15000);

test("history follows cross-device seen dependencies when clocks roll back", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.md", "alpha"]]));
  const b = await device(remote, session);
  const clock = vi.spyOn(Date, "now");
  try {
    clock.mockReturnValue(2_000_000);
    await a.engine.push("x.md", utf8("alpha"), 1);
    await b.engine.pull();
    clock.mockReturnValue(1_000_000);
    await b.engine.change({ kind: "rename", from: "x.md", to: "y.md" });
    const crossDevice = await pathHistory(b.engine, "y.md");
    expect(crossDevice.map((v) => v.kind).sort()).toEqual(
      ["put", "rename"].sort()
    );
    const original = crossDevice.find((v) => v.kind === "put");
    if (!original?.blob) throw new Error("missing original blob");
    expect(decode(await readVersion(b.engine, original.blob))).toBe("alpha");
  } finally {
    clock.mockRestore();
  }
  a.state.close();
  b.state.close();
}, 15000);

test("restore gates scope size and resolution before downloading blobs", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  await a.engine.push("note.md", utf8("v1"), 1);
  const versions = await pathHistory(a.engine, "note.md");
  const oldest = versions.find((v) => v.kind === "put");
  if (!oldest) throw new Error("missing version");
  const blobGets = () =>
    remote.calls.filter(
      (c) => c.method === "get" && c.key.startsWith("wugan/blobs/")
    ).length;
  const before = blobGets();
  await a.state.commit({
    resolution: {
      entryId: "entry",
      phase: "prepared",
      path: "note.md",
      nextBytes: utf8("next"),
      diskSha256: null,
      mainSha256: "0".repeat(64),
      now: Date.now(),
    },
  });
  await expect(
    restoreVersion(a.engine, "note.md", oldest, "overwrite")
  ).rejects.toThrow("存在未完成的冲突解决操作");
  expect(blobGets()).toBe(before);
  await a.state.commit({ resolution: null });
  a.engine.disk.ignored = (path) => path === "note.md";
  await expect(
    restoreVersion(a.engine, "note.md", oldest, "overwrite")
  ).rejects.toThrow("当前文件不在同步范围");
  expect(blobGets()).toBe(before);
  a.engine.disk.ignored = () => false;
  a.engine.disk.exceedsLimit = () => true;
  await expect(
    restoreVersion(a.engine, "note.md", oldest, "overwrite")
  ).rejects.toThrow("文件超过当前同步大小上限");
  expect(blobGets()).toBe(before);
  a.state.close();
}, 15000);

test("restore cancels when the target changes during blob download", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  await a.engine.push("note.md", utf8("v1"), 1);
  a.files.set("note.md", "v2");
  await a.engine.push("note.md", utf8("v2"), 2);
  const versions = await pathHistory(a.engine, "note.md");
  const oldest = versions.find((v) => v.kind === "put" && v.seq === 1);
  if (!oldest) throw new Error("missing version");
  const originalGet = remote.get.bind(remote);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let blocked = false;
  remote.get = async (key, options) => {
    if (!blocked && key.startsWith("wugan/blobs/")) {
      blocked = true;
      entered();
      await gate;
    }
    return originalGet(key, options);
  };
  const overwrite = restoreVersion(a.engine, "note.md", oldest, "overwrite");
  await started;
  a.files.set("note.md", "local edit");
  release();
  await expect(overwrite).rejects.toThrow(
    "目标文件在恢复期间已变化，已取消恢复"
  );
  expect(a.files.get("note.md")).toBe("local edit");

  const fixedNow = 1_700_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
  try {
    const target = await availableRestorePath(a.engine, "note.md", fixedNow);
    let releaseCopy!: () => void;
    let enteredCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    const copyStarted = new Promise<void>((resolve) => {
      enteredCopy = resolve;
    });
    let blockedCopy = false;
    remote.get = async (key, options) => {
      if (!blockedCopy && key.startsWith("wugan/blobs/")) {
        blockedCopy = true;
        enteredCopy();
        await copyGate;
      }
      return originalGet(key, options);
    };
    const copy = restoreVersion(a.engine, "note.md", oldest, "copy");
    await copyStarted;
    a.files.set(target, "intruder");
    releaseCopy();
    await expect(copy).rejects.toThrow("目标文件在恢复期间已创建，已取消恢复");
    expect(a.files.get(target)).toBe("intruder");
  } finally {
    clock.mockRestore();
  }
  a.state.close();
}, 15000);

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

test("history and deletedHistory read commits under epoch namespace", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const epochId = "ep-audit-2";
  const session = { keys, vaultId: meta.vaultId, epochId };
  const deviceId = "dev-a";
  const state = await StateStore.open(`audit-hist-${crypto.randomUUID()}`);
  try {
    const engine = await SyncEngine.open(
      remote,
      state,
      session,
      auditMemDisk(new Map())
    );
    const putBlob = async (text: string) => {
      const data = utf8(text);
      const draft = await createFileDraft(data);
      return packFile(
        keys,
        meta.vaultId,
        data,
        draft,
        async (obj) => {
          await remote.put(
            blobKey(obj.blobId, epochId),
            obj.bytes.buffer,
            "application/octet-stream"
          );
        },
        4,
        epochId
      );
    };
    const putCommit = async (
      seq: number,
      createdAtMs: number,
      seen: Record<string, number>,
      ops: unknown[]
    ) => {
      const encoded = await encodeMetadata(
        keys.metaKey,
        meta.vaultId,
        4,
        {
          formatVersion: 1,
          vaultId: meta.vaultId,
          epochId,
          deviceId,
          seq,
          seen,
          createdAtMs,
          ops,
        },
        epochId
      );
      await remote.put(
        commitKey(deviceId, seq, epochId),
        encoded.buffer,
        "application/octet-stream"
      );
    };

    const b1 = await putBlob("v1");
    const b2 = await putBlob("v2");
    await putCommit(1, 100, {}, [
      { kind: "put", path: "note.md", blob: b1, mtimeMs: 100 },
    ]);
    await putCommit(2, 200, { [deviceId]: 1 }, [
      { kind: "put", path: "note.md", blob: b2, mtimeMs: 200, baseBlob: b1 },
    ]);
    await putCommit(3, 300, { [deviceId]: 2 }, [
      { kind: "delete", path: "note.md", baseBlob: b2 },
    ]);

    const versions = await pathHistory(engine, "note.md");
    expect(versions.map((v) => v.kind)).toEqual(["delete", "put", "put"]);
    if (!versions[2].blob) throw new Error("missing oldest blob");
    expect(decode(await readVersion(engine, versions[2].blob))).toBe("v1");

    const deleted = await deletedHistory(engine);
    expect(deleted).toHaveLength(1);
    expect(deleted[0].path).toBe("note.md");
    expect(deleted[0].restorable).toBe(true);
  } finally {
    state.close();
  }
});
