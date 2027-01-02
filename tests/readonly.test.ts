import { parse } from "valibot";
import { expect, test, vi } from "vitest";
import { DeviceHead } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { resolveConflict } from "../src/sync/conflicts";
import { Cycle, type CycleDisk } from "../src/sync/cycle";
import { retireDevice, writeOwnProfile } from "../src/sync/devices";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { archiveHead } from "../src/sync/gc-archive";
import { manualGC } from "../src/sync/gc-manager";
import { createSnapshot } from "../src/sync/snapshot-manager";
import type { VaultSession } from "../src/sync/vault";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

function makeDisk(content: Map<string, Bytes>): Disk & CycleDisk {
  return {
    list: () =>
      [...content].map(([path, data]) => ({
        path,
        size: data.length,
        mtimeMs: 1,
      })),
    async apply(op, data) {
      if (op.kind === "put" && data) content.set(op.path, data);
      else if (op.kind === "delete") content.delete(op.path);
      else if (op.kind === "rename") {
        const prior = content.get(op.from);
        if (prior) {
          content.delete(op.from);
          content.set(op.to, prior);
        }
      }
    },
    async read(path) {
      const data = content.get(path);
      return data ? { data, mtimeMs: 1 } : null;
    },
  };
}

const reason = "OSS 只读：桶版本控制已开启，已暂停云端写入";

async function setup(
  appId: string,
  remote: FakeRemoteStore,
  session: VaultSession
) {
  const state = await StateStore.open(appId);
  const content = new Map<string, Bytes>();
  const disk = makeDisk(content);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, content, disk, engine };
}

test("read-only engine can pull commits locally but rejects every remote write", async () => {
  const remote = new FakeRemoteStore();
  const session = {
    keys: await createEnvelopeKeysOnly(),
    vaultId: crypto.randomUUID(),
  };
  const a = await setup("readonly-a", remote, session);
  const b = await setup("readonly-b", remote, session);
  await a.engine.push("note.md", utf8("hello"), 1);
  b.engine.writeBlockedReason = reason;
  const writes: string[] = [];
  vi.spyOn(remote, "put").mockImplementation(async (key) => {
    writes.push(`put:${key}`);
    throw new Error("unexpected remote put");
  });
  vi.spyOn(remote, "delete").mockImplementation(async (key) => {
    writes.push(`delete:${key}`);
    throw new Error("unexpected remote delete");
  });

  const report = await b.engine.pull();
  expect(report.commits).toBe(1);
  expect(decode(b.content.get("note.md") ?? utf8(""))).toBe("hello");
  expect(writes).toEqual([]);

  await expect(b.engine.push("x.md", utf8("x"), 1)).rejects.toThrow(reason);
  await expect(
    b.engine.applyBatch([{ path: "x.md", data: utf8("x"), mtimeMs: 1 }])
  ).rejects.toThrow(reason);
  await expect(
    b.engine.change({ kind: "delete", path: "note.md" })
  ).rejects.toThrow(reason);
  await expect(b.engine.recover()).rejects.toThrow(reason);
  await expect(b.engine.reconcileScope()).rejects.toThrow(reason);
  await expect(createSnapshot(b.engine)).rejects.toThrow(reason);
  await expect(
    writeOwnProfile(b.engine, { platform: "windows" })
  ).rejects.toThrow(reason);
  await expect(retireDevice(b.engine, "other-device")).rejects.toThrow(reason);
  await expect(
    archiveHead(
      b.engine,
      parse(DeviceHead, {
        formatVersion: 1,
        deviceId: a.engine.deviceId,
        latestSeq: 1,
        minRetainedSeq: 1,
        updatedAtMs: 1,
      })
    )
  ).rejects.toThrow(reason);

  const plan = await manualGC(b.engine, { desktop: true });
  expect(plan.executed).toBe(false);
  expect(writes).toEqual([]);
  a.state.close();
  b.state.close();
}, 20000);

test("read-only engine blocks conflict resolution and preserves pending resolution", async () => {
  const remote = new FakeRemoteStore();
  const session = {
    keys: await createEnvelopeKeysOnly(),
    vaultId: crypto.randomUUID(),
  };
  const a = await setup("readonly-conf-a", remote, session);
  const b = await setup("readonly-conf-b", remote, session);
  await a.engine.push("x.md", utf8("base"), 1);
  await b.engine.pull();
  b.content.set("x.md", utf8("local"));
  await a.engine.push("x.md", utf8("remote"), 2);
  await b.engine.pull();
  const [entry] = b.state.getConflicts();
  if (!entry) throw new Error("Missing conflict entry");
  b.engine.writeBlockedReason = reason;
  const writes: string[] = [];
  vi.spyOn(remote, "put").mockImplementation(async (key) => {
    writes.push(key);
    throw new Error("unexpected remote put");
  });
  await expect(
    resolveConflict(b.engine, entry.id, { kind: "concat" })
  ).rejects.toThrow(reason);
  expect(b.content.get("x.md")).toEqual(utf8("local"));
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(await b.state.getResolution()).toBeUndefined();
  expect(writes).toEqual([]);

  const pending = {
    entryId: entry.id,
    phase: "prepared" as const,
    path: "x.md",
    nextBytes: utf8("local\n\nremote"),
    diskSha256: await sha256(utf8("local")),
    mainSha256: await sha256(utf8("local\n\nremote")),
    now: 1,
  };
  await b.state.commit({ resolution: pending });
  await new Cycle(b.engine, b.disk).run(new AbortController().signal);
  expect(b.content.get("x.md")).toEqual(utf8("local"));
  expect(await b.state.getResolution()).toEqual(pending);
  expect(b.state.getConflicts()).toHaveLength(1);
  expect(writes).toEqual([]);
  a.state.close();
  b.state.close();
}, 20000);
