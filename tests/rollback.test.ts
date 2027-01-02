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
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { createVault, type Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { resolveConflict } from "../src/sync/conflicts";
import { Cycle, type CycleDisk } from "../src/sync/cycle";
import { retireDevice } from "../src/sync/devices";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { archiveHead } from "../src/sync/gc-archive";
import { commitKey, headKey } from "../src/sync/protocol";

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

function makeDisk(content: Map<string, Bytes>): Disk & CycleDisk {
  return {
    list: () =>
      [...content].map(([path, data]) => ({
        path,
        size: data.length,
        mtimeMs: 1,
      })),
    async apply(op, data) {
      if (op.kind === "put" && data) {
        content.set(op.path, data);
      } else if (op.kind === "delete") {
        content.delete(op.path);
      } else if (op.kind === "rename") {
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

async function readHead(remote: FakeRemoteStore, key: string) {
  const obj = await remote.get(key);
  if (!obj) throw new Error("Missing head");
  return parse(DeviceHead, JSON.parse(decode(new Uint8Array(obj.body))));
}

async function setup(names: string[], oss = false) {
  const remote = new FakeRemoteStore();
  if (oss) remote.supportsPutIfMatch = false;
  await remote.put("wugan/vault.json", sharedV1.metaBytes, "application/json");
  const session = { keys: sharedV1.keys, vaultId: sharedV1.vaultId };
  const states = await Promise.all(names.map((n) => StateStore.open(n)));
  const content = names.map(() => new Map<string, Bytes>());
  const engines = await Promise.all(
    states.map(async (state, i) =>
      SyncEngine.open(remote, state, session, makeDisk(content[i]))
    )
  );
  return { remote, states, content, engines };
}

type Heal = {
  healOwnHeadRollback: (
    observed: DeviceHead,
    targetSeq: number,
    signal?: AbortSignal
  ) => Promise<{ restart: true } | { restart: false; etag: string }>;
};

test("OSS delayed head overwrite is detected, healed by origin and receivers keep state", async () => {
  const { remote, states, content, engines } = await setup(
    ["rollback-a", "rollback-b", "rollback-c"],
    true
  );
  const [a, b, c] = engines;
  const [sa, sb, sc] = states;
  await a.push("a.md", utf8("v1"), 1);
  await b.pull();
  await c.pull();

  const ownHeadKey = headKey(a.deviceId);
  const put = remote.put.bind(remote);
  let delayed: ArrayBuffer | undefined;
  const spy = vi
    .spyOn(remote, "put")
    .mockImplementation(async (key, body, type, options) => {
      if (!delayed && key === ownHeadKey) {
        const head = JSON.parse(decode(new Uint8Array(body))) as DeviceHead;
        if (head.latestSeq === 2) {
          delayed = body.slice(0);
          throw new Error("socket timeout");
        }
      }
      return put(key, body, type, options);
    });
  await expect(a.push("a.md", utf8("v2"), 2)).rejects.toThrow("socket timeout");
  expect(await sa.outbox()).toMatchObject([
    { seq: 2, state: "CommitUploaded" },
  ]);
  spy.mockRestore();

  await a.pull();
  expect(await sa.outbox()).toHaveLength(0);
  expect((await sa.getSeen())?.[a.deviceId]).toBe(2);

  await a.push("a.md", utf8("v3"), 3);
  await b.pull();
  await c.pull();
  expect(decode(content[1].get("a.md") ?? utf8(""))).toBe("v3");
  expect(decode(content[2].get("a.md") ?? utf8(""))).toBe("v3");
  expect((await sb.getSeen())?.[a.deviceId]).toBe(3);
  expect((await sc.getSeen())?.[a.deviceId]).toBe(3);

  if (!delayed) throw new Error("Missing delayed head");
  await put(ownHeadKey, delayed.slice(0), "application/json", {});
  expect((await readHead(remote, ownHeadKey)).latestSeq).toBe(2);

  const seenBBefore = await sb.getSeen();
  const seenCBefore = await sc.getSeen();
  const bBefore = content[1].get("a.md");
  const cBefore = content[2].get("a.md");
  if (!bBefore || !cBefore) throw new Error("Missing pulled content");
  const contentBBefore = bBefore.slice(0);
  const contentCBefore = cBefore.slice(0);
  await expect(b.pull()).rejects.toMatchObject({ code: "head-rollback" });
  await expect(c.pull()).rejects.toMatchObject({ code: "head-rollback" });
  expect(await sb.getSeen()).toEqual(seenBBefore);
  expect(await sc.getSeen()).toEqual(seenCBefore);
  expect(content[1].get("a.md")).toEqual(contentBBefore);
  expect(content[2].get("a.md")).toEqual(contentCBefore);
  expect((await sb.getSeen())?.[a.deviceId]).toBe(3);
  expect((await sc.getSeen())?.[a.deviceId]).toBe(3);

  const seenABefore = await sa.getSeen();
  await a.pull();
  expect((await readHead(remote, ownHeadKey)).latestSeq).toBe(3);
  expect(await sa.getSeen()).toEqual(seenABefore);
  expect(await sa.outbox()).toHaveLength(0);

  await b.pull();
  await c.pull();
  await a.push("a.md", utf8("v4"), 4);
  await b.pull();
  await c.pull();
  expect((await sa.getSeen())?.[a.deviceId]).toBe(4);
  expect((await sb.getSeen())?.[a.deviceId]).toBe(4);
  expect((await sc.getSeen())?.[a.deviceId]).toBe(4);
  expect(decode(content[1].get("a.md") ?? utf8(""))).toBe("v4");
  expect(decode(content[2].get("a.md") ?? utf8(""))).toBe("v4");
  for (const s of states) s.close();
}, 20000);

test("heal request timeout after applying never reports success and next push advances seq", async () => {
  const { remote, states, content, engines } = await setup([
    "rollback-timeout-a",
    "rollback-timeout-b",
  ]);
  const [a, b] = engines;
  const [sa, sb] = states;
  await a.push("a.md", utf8("v1"), 1);
  await a.push("a.md", utf8("v2"), 2);
  await b.pull();
  const ownHeadKey = headKey(a.deviceId);
  const head2 = await remote.get(ownHeadKey);
  if (!head2) throw new Error("Missing head");
  await a.push("a.md", utf8("v3"), 3);
  const head3 = await remote.get(ownHeadKey);
  if (!head3) throw new Error("Missing head");
  await remote.put(ownHeadKey, head2.body.slice(0), "application/json", {});
  const put = remote.put.bind(remote);
  const spy = vi
    .spyOn(remote, "put")
    .mockImplementation(async (key, body, type, options) => {
      if (key === ownHeadKey) {
        await put(key, body, type, options);
        throw new Error("repair timeout");
      }
      return put(key, body, type, options);
    });
  await expect(a.pull()).rejects.toThrow("同步游标回退");
  spy.mockRestore();
  expect(await sa.outbox()).toHaveLength(0);
  expect((await sa.getSeen())?.[a.deviceId]).toBe(3);
  expect((await readHead(remote, ownHeadKey)).latestSeq).toBe(3);

  await a.pull();
  await a.push("a.md", utf8("v4"), 4);
  expect(await remote.get(commitKey(a.deviceId, 3))).not.toBeNull();
  expect(await remote.get(commitKey(a.deviceId, 4))).not.toBeNull();
  expect((await sa.getSeen())?.[a.deviceId]).toBe(4);
  await b.pull();
  expect((await sb.getSeen())?.[a.deviceId]).toBe(4);
  expect(decode(content[1].get("a.md") ?? utf8(""))).toBe("v4");
  for (const s of states) s.close();
}, 20000);

test("failed heal preserves existing outbox", async () => {
  const { remote, states, engines } = await setup(["rollback-outbox"]);
  const a = engines[0];
  const sa = states[0];
  await a.push("a.md", utf8("v1"), 1);
  await a.push("a.md", utf8("v2"), 2);
  const ownHeadKey = headKey(a.deviceId);
  const head1 = await remote.get(ownHeadKey);
  if (!head1) throw new Error("Missing head");
  await a.push("a.md", utf8("v3"), 3);
  await remote.put(ownHeadKey, head1.body.slice(0), "application/json", {});
  const observed = await readHead(remote, ownHeadKey);
  await sa.commit({
    outbox: [
      {
        seq: 4,
        state: "Preparing",
        blobs: [],
        createdAtMs: Date.now(),
      },
    ],
  });
  const put = remote.put.bind(remote);
  const spy = vi
    .spyOn(remote, "put")
    .mockImplementation(async (key, body, type, options) => {
      if (key === ownHeadKey) throw new Error("repair timeout");
      return put(key, body, type, options);
    });
  await expect(
    (a as unknown as Heal).healOwnHeadRollback(observed, 3)
  ).rejects.toThrow("同步游标回退");
  spy.mockRestore();
  expect(await sa.outbox()).toMatchObject([{ seq: 4 }]);
  expect((await sa.getSeen())?.[a.deviceId]).toBe(3);
  await sa.commit({ removeOutbox: [4] });
  sa.close();
}, 20000);

test("heal refuses missing head, retired device, archived identity and broken commit chain", async () => {
  const missing = await setup(["heal-missing"]);
  const a1 = missing.engines[0];
  await a1.push("a.md", utf8("v1"), 1);
  await a1.push("a.md", utf8("v2"), 2);
  const k1 = headKey(a1.deviceId);
  const h1 = await missing.remote.get(k1);
  if (!h1) throw new Error("Missing head");
  const observed1 = parse(
    DeviceHead,
    JSON.parse(decode(new Uint8Array(h1.body)))
  );
  await missing.remote.delete(k1);
  await expect(
    (a1 as unknown as Heal).healOwnHeadRollback(observed1, 2)
  ).rejects.toThrow("本机远端 Head 已缺失");
  expect(await missing.remote.get(k1)).toBeNull();
  for (const s of missing.states) s.close();

  const retired = await setup(["heal-retired", "heal-retired-pair"]);
  const [a2, b2] = retired.engines;
  await a2.push("a.md", utf8("v1"), 1);
  const k2 = headKey(a2.deviceId);
  const h2 = await retired.remote.get(k2);
  if (!h2) throw new Error("Missing head");
  const observed2 = parse(
    DeviceHead,
    JSON.parse(decode(new Uint8Array(h2.body)))
  );
  await retireDevice(b2, a2.deviceId);
  await expect(
    (a2 as unknown as Heal).healOwnHeadRollback(observed2, 1)
  ).rejects.toThrow("已被标记遗失或淘汰");
  expect((await readHead(retired.remote, k2)).latestSeq).toBe(1);
  for (const s of retired.states) s.close();

  const archived = await setup(["heal-archived", "heal-archived-pair"]);
  const [a3, b3] = archived.engines;
  await a3.push("a.md", utf8("v1"), 1);
  const k3 = headKey(a3.deviceId);
  const h3 = await archived.remote.get(k3);
  if (!h3) throw new Error("Missing head");
  const observed3 = parse(
    DeviceHead,
    JSON.parse(decode(new Uint8Array(h3.body)))
  );
  await archiveHead(b3, observed3);
  await expect(
    (a3 as unknown as Heal).healOwnHeadRollback(observed3, 1)
  ).rejects.toThrow("记录已归档");
  expect((await readHead(archived.remote, k3)).latestSeq).toBe(1);
  for (const s of archived.states) s.close();

  const broken = await setup(["heal-broken"]);
  const a4 = broken.engines[0];
  await a4.push("a.md", utf8("v1"), 1);
  const k4 = headKey(a4.deviceId);
  const head1 = await broken.remote.get(k4);
  if (!head1) throw new Error("Missing head");
  await a4.push("a.md", utf8("v2"), 2);
  await a4.push("a.md", utf8("v3"), 3);
  await broken.remote.put(k4, head1.body.slice(0), "application/json", {});
  await broken.remote.delete(commitKey(a4.deviceId, 2));
  await expect(a4.pull()).rejects.toThrow("远端提交序列不完整");
  expect((await readHead(broken.remote, k4)).latestSeq).toBe(1);
  expect((await broken.states[0].getSeen())?.[a4.deviceId]).toBe(3);
  for (const s of broken.states) s.close();
}, 20000);

test("receiver with pending outbox rejects rollback before resuming or mutating state", async () => {
  const { remote, states, content, engines } = await setup(
    ["rb-outbox-a", "rb-outbox-b"],
    true
  );
  const [a, b] = engines;
  const [sa, sb] = states;
  await a.push("a.md", utf8("v1"), 1);
  await a.push("a.md", utf8("v2"), 2);
  const ownHeadKey = headKey(a.deviceId);
  const head2 = await remote.get(ownHeadKey);
  await a.push("a.md", utf8("v3"), 3);
  await b.pull();
  const seenBBefore = await sb.getSeen();
  const bHeadKey = headKey(b.deviceId);
  const put = remote.put.bind(remote);
  const spy = vi
    .spyOn(remote, "put")
    .mockImplementation(async (key, body, type, options) => {
      if (key === bHeadKey) throw new Error("socket timeout");
      return put(key, body, type, options);
    });
  await expect(b.push("b.md", utf8("b1"), 2)).rejects.toThrow("socket timeout");
  spy.mockRestore();
  const outboxBefore = await sb.outbox();
  expect(outboxBefore).toHaveLength(1);
  if (!head2) throw new Error("Missing seq2 head");
  await put(ownHeadKey, head2.body.slice(0), "application/json", {});

  await expect(b.pull()).rejects.toMatchObject({ code: "head-rollback" });
  expect(await sb.outbox()).toEqual(outboxBefore);
  expect(await sb.getSeen()).toEqual(seenBBefore);
  expect(await remote.get(bHeadKey)).toBeNull();
  expect(decode(content[1].get("a.md") ?? utf8(""))).toBe("v3");

  await a.pull();
  expect((await readHead(remote, ownHeadKey)).latestSeq).toBe(3);
  expect((await sa.getSeen())?.[a.deviceId]).toBe(3);
  await b.pull();
  expect(await sb.outbox()).toHaveLength(0);
  expect((await readHead(remote, bHeadKey)).latestSeq).toBe(1);
  for (const s of states) s.close();
}, 20000);

test("cycle detects head rollback before resuming pending resolution", async () => {
  const { remote, states, content, engines } = await setup(
    ["cycle-rb-a", "cycle-rb-b"],
    true
  );
  const [a, b] = engines;
  const [sa, sb] = states;
  await a.push("x.md", utf8("base"), 1);
  await b.pull();
  content[1].set("x.md", utf8("local"));
  const aHeadKey = headKey(a.deviceId);
  await a.push("x.md", utf8("remote"), 2);
  const head2 = await remote.get(aHeadKey);
  await a.push("y.md", utf8("y"), 3);
  const head3 = await remote.get(aHeadKey);
  if (!head2 || !head3) throw new Error("Missing heads");
  await b.pull();
  expect(sb.getConflicts()).toHaveLength(1);
  const [entry] = sb.getConflicts();
  if (!entry) throw new Error("Missing conflict entry");
  remote.before = (call) => {
    if (call.method === "put") throw new Error("offline");
  };
  await expect(
    resolveConflict(b, entry.id, { kind: "concat" })
  ).rejects.toThrow("offline");
  remote.before = undefined;
  const resolutionBefore = await sb.getResolution();
  const outboxBefore = await sb.outbox();
  const seenBefore = await sb.getSeen();
  expect(resolutionBefore).toBeDefined();
  expect(outboxBefore.length).toBeGreaterThan(0);
  const filesBefore = [...content[1]].map(([path, data]) => [
    path,
    data.slice(0),
  ]);
  const put = remote.put.bind(remote);
  await put(aHeadKey, head2.body.slice(0), "application/json", {});
  const puts: string[] = [];
  const spy = vi.spyOn(remote, "put").mockImplementation(async (key) => {
    puts.push(key);
    throw new Error("unexpected remote put");
  });
  await expect(
    new Cycle(b, makeDisk(content[1])).run(new AbortController().signal)
  ).rejects.toMatchObject({ code: "head-rollback" });
  spy.mockRestore();
  expect(puts).toEqual([]);
  expect(await sb.getSeen()).toEqual(seenBefore);
  expect(await sb.getResolution()).toEqual(resolutionBefore);
  expect(await sb.outbox()).toEqual(outboxBefore);
  expect([...content[1]].map(([path, data]) => [path, data.slice(0)])).toEqual(
    filesBefore
  );

  await put(aHeadKey, head3.body.slice(0), "application/json", {});
  await new Cycle(b, makeDisk(content[1])).run(new AbortController().signal);
  expect(await sb.getResolution()).toBeUndefined();
  expect(sb.getConflicts()).toHaveLength(0);
  expect(await sb.outbox()).toHaveLength(0);
  expect(
    (await readHead(remote, headKey(b.deviceId))).latestSeq
  ).toBeGreaterThan(0);
  sa.close();
  sb.close();
}, 20000);

test("heal rechecks head after verifying chain and stops when remote already advanced", async () => {
  const { remote, states, engines } = await setup(["heal-recheck"], true);
  const [a] = engines;
  const [sa] = states;
  await a.push("a.md", utf8("v1"), 1);
  await a.push("a.md", utf8("v2"), 2);
  const ownHeadKey = headKey(a.deviceId);
  const head2 = await remote.get(ownHeadKey);
  await a.push("a.md", utf8("v3"), 3);
  const head3 = await remote.get(ownHeadKey);
  if (!head2 || !head3) throw new Error("Missing heads");
  await remote.put(ownHeadKey, head2.body.slice(0), "application/json", {});
  const originalList = remote.list.bind(remote);
  const originalPut = remote.put.bind(remote);
  let restored = false;
  const listSpy = vi
    .spyOn(remote, "list")
    .mockImplementation(async (key, options) => {
      const result = await originalList(key, options);
      if (!restored && key.startsWith(`wugan/commits/${a.deviceId}/`)) {
        restored = true;
        await originalPut(
          ownHeadKey,
          head3.body.slice(0),
          "application/json",
          {}
        );
      }
      return result;
    });
  const putSpy = vi.spyOn(remote, "put");
  await a.pull();
  listSpy.mockRestore();
  putSpy.mockRestore();
  expect(restored).toBe(true);
  expect(putSpy.mock.calls.some((call) => call[0] === ownHeadKey)).toBe(false);
  expect((await readHead(remote, ownHeadKey)).latestSeq).toBe(3);
  expect((await sa.getSeen())?.[a.deviceId]).toBe(3);
  for (const s of states) s.close();
}, 20000);
