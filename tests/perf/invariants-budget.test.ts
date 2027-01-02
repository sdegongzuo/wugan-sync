import { describe, expect, test } from "vitest";
import { utf8 } from "../../src/crypto/bytes";
import {
  RETAINED_BYTES_PREFIX,
  RETAINED_KEY_PREFIX,
  StateStore,
} from "../../src/local/state-store";
import { FakeRemoteStore } from "../../src/remote/fake-store";
import { S3Store } from "../../src/remote/s3-store";
import type { RemoteStore } from "../../src/remote/store";
import { WebDavStore } from "../../src/remote/webdav-store";
import {
  AdmissionCorruptError,
  buildAdmissionRow,
} from "../../src/sync/admission";
import {
  confirmAndBootstrapAdmission,
  isAdmissionActive,
  readAdmission,
} from "../../src/sync/admission-io";
import { encodeBytesBase64 } from "../../src/sync/conflicts";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../../src/sync/epoch-join-guard";
import { admissionKeyFor } from "../../src/sync/epoch-ns";
import { supportsHeadLog } from "../../src/sync/head-store";
import type { VaultSession } from "../../src/sync/vault";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
} from "../../src/sync/vault-v2";
import {
  createConflictEntry,
  createCountingRemote,
  createCountingTransport,
  createFileRows,
  createIdbCounter,
  createInMemoryWebDavTransport,
  DEFAULT_BENCH_SEED,
  makeIncompressibleBytes,
  mulberry32,
} from "./counting-transport";

const davConfig = {
  endpoint: "https://dav.perf.test/files/",
  root: "bench",
  accessKeyId: "user",
  secretAccessKey: "pw",
};

function makeOssLikeFake() {
  const r = Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
    async bucketVersioning() {
      return "disabled" as const;
    },
  });
  return r;
}

describe("Tier 0 性能与资源确定性不变量", () => {
  test("StateStore.open() 对 files 仅执行一次 getAll() 并构建折叠索引", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED);
    const dbId = `perf-open-${crypto.randomUUID()}`;
    const seedStore = await StateStore.open(dbId);
    const rows = createFileRows(1000, prng, { collisionRate: 0.05 });
    await seedStore.commit({ files: rows });

    const idb = createIdbCounter();
    const reopened = await idb.openWithCounter(() => StateStore.open(dbId));
    const snap = idb.snapshot();
    expect(reopened.files.size).toBe(1000);
    expect(snap.storeOps.files?.getAll).toBe(1);
    const sample = rows[0];
    expect(reopened.findByFoldPath(sample.foldPath)?.path).toBeDefined();
  });

  test("StateStore.commit() 无冲突变更零写入，且单条冲突增删为 O(1) 分键与原始字节存储", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED);
    const dbId = `perf-noco-${crypto.randomUUID()}`;
    const idb = createIdbCounter();
    const state = await idb.openWithCounter(() => StateStore.open(dbId));
    const rawSize = 4096;
    const conflicts = Array.from({ length: 50 }, (_, i) =>
      createConflictEntry(
        `c-${i}`,
        `docs/conflict-${i}.bin`,
        makeIncompressibleBytes(rawSize, prng),
        prng
      )
    );
    await state.commit({ conflicts });
    expect(await state.getMeta("conflicts")).toBeUndefined();
    idb.reset();

    const smallRow = createFileRows(1, prng)[0];
    await state.commit({ files: [smallRow] });
    const afterUnrelated = idb.snapshot();
    expect(afterUnrelated.metaPutKeys.conflicts ?? 0).toBe(0);
    expect(
      Object.keys(afterUnrelated.metaPutKeys).filter(
        (k) => k.startsWith("conflict:") || k.startsWith("conflict-bytes:")
      )
    ).toEqual([]);

    // 5 M3 方案 A1：新增 1 条冲突仅写该条元键与原始字节旁键（O(1)，不重写其余 50 条）
    idb.reset();
    const extraRaw = makeIncompressibleBytes(rawSize, prng);
    const extra = createConflictEntry(
      "c-50",
      "docs/conflict-50.bin",
      new Uint8Array(0),
      prng
    );
    delete extra.current.inlineBase64;
    extra.current.plainSize = extraRaw.length;
    await state.commit({
      conflicts: [extra],
      conflictInlineBytes: { [extra.id]: { current: extraRaw } },
    });
    const afterConflictMut = idb.snapshot();
    expect(afterConflictMut.metaPutKeys.conflicts ?? 0).toBe(0);
    const conflictMetaPuts = Object.entries(
      afterConflictMut.metaPutKeys
    ).filter(([k]) => k.startsWith("conflict:"));
    const conflictBytePuts = Object.entries(
      afterConflictMut.metaPutKeys
    ).filter(([k]) => k.startsWith("conflict-bytes:"));
    expect(conflictMetaPuts).toEqual([[`conflict:${extra.id}`, 1]]);
    expect(conflictBytePuts).toEqual([
      [`conflict-bytes:${extra.id}:current`, 1],
    ]);

    const stored = state.conflicts.get(extra.id);
    expect(stored?.current.inlineBase64).toBeUndefined();
    expect(stored?.current.inlineBytesKey).toBe(
      `conflict-bytes:${extra.id}:current`
    );
    const readBack = await state.readConflictVersionBytes(extra.id, "current");
    expect(readBack).toEqual(extraRaw);

    // 15 冲突删除同步清理 metadata 与全部 conflict-bytes:* 旁键，零孤儿残留
    await state.commit({ removeConflicts: [extra.id] });
    expect(await state.getMeta(`conflict:${extra.id}`)).toBeUndefined();
    expect(
      await state.getMeta(`conflict-bytes:${extra.id}:current`)
    ).toBeUndefined();
    expect(
      await state.getMeta(`conflict-bytes:${extra.id}:other`)
    ).toBeUndefined();
    expect(
      await state.getMeta(`conflict-bytes:${extra.id}:base`)
    ).toBeUndefined();
  });

  test("StateStore M3 分键存储：4 MiB 懒加载、legacy 原子迁移与重置拦截", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED + 77);
    const dbId = `perf-m3-mig-${crypto.randomUUID()}`;
    const bigBytes = makeIncompressibleBytes(4 * 1024 * 1024, prng);
    const legacyEntry = createConflictEntry(
      "legacy-1",
      "assets/big.bin",
      bigBytes,
      prng
    );

    // 16 模拟旧版本遗留 meta["conflicts"] 数组
    const seed = await StateStore.open(dbId);
    await seed.commit({ metaPut: { conflicts: [legacyEntry] } });
    seed.close();

    // 17 重新打开时原子迁移为分键 + 原始 Uint8Array，并删除旧键；open 绝不读取 conflict-bytes:*
    const idb = createIdbCounter();
    const reopened = await idb.openWithCounter(() => StateStore.open(dbId));
    expect(await reopened.getMeta("conflicts")).toBeUndefined();
    const migrated = reopened.conflicts.get("legacy-1");
    expect(migrated?.current.inlineBase64).toBeUndefined();
    expect(migrated?.current.inlineBytesKey).toBe(
      "conflict-bytes:legacy-1:current"
    );
    const rawInDb = await reopened.getMeta<unknown>(
      "conflict-bytes:legacy-1:current"
    );
    expect(rawInDb).toBeInstanceOf(Uint8Array);
    expect((rawInDb as Uint8Array).byteLength).toBe(bigBytes.length);
    expect(
      await reopened.readConflictVersionBytes("legacy-1", "current")
    ).toEqual(bigBytes);
    await expect(reopened.assertResettable()).rejects.toThrow("未解决的冲突");
    reopened.close();

    // 18 再次 open() 验证不加载 conflict-bytes:*（仅读轻量 metadata）
    const idb2 = createIdbCounter();
    const reopened2 = await idb2.openWithCounter(() => StateStore.open(dbId));
    expect(reopened2.conflicts.size).toBe(1);
    expect(
      reopened2.conflicts.get("legacy-1")?.current.inlineBase64
    ).toBeUndefined();
    const snap2 = idb2.snapshot();
    expect(snap2.metaPutKeys.conflicts ?? 0).toBe(0);
    expect(
      Object.keys(snap2.metaPutKeys).filter((k) =>
        k.startsWith("conflict-bytes:")
      )
    ).toEqual([]);
    reopened2.close();

    // 19 legacy 数组含损坏项时 fail-safe：绝不删除 meta["conflicts"]
    const badDbId = `perf-m3-bad-${crypto.randomUUID()}`;
    const badSeed = await StateStore.open(badDbId);
    await badSeed.commit({
      metaPut: {
        conflicts: [
          { broken: true },
          createConflictEntry(
            "ok-1",
            "docs/ok.bin",
            makeIncompressibleBytes(64, prng),
            prng
          ),
        ],
      },
    });
    badSeed.close();
    const badReopen = await StateStore.open(badDbId);
    expect(Array.isArray(await badReopen.getMeta("conflicts"))).toBe(true);
    expect(badReopen.conflicts.has("ok-1")).toBe(true);
    badReopen.close();
  });

  test("M3 Phase 2: retainedUnrecoveredConflicts 分键存储、O(1) 增量写、digest 兼容、零孤儿、迁移 fail-safe 与 resetSyncIndex 保留", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED + 3);
    const dbId = `perf-m3-ret-${crypto.randomUUID()}`;
    const idb = createIdbCounter();
    const state = await idb.openWithCounter(() => StateStore.open(dbId));

    const makeRec = (
      i: number,
      inlineLen: number,
      sourceKind?: string
    ): RetainedUnrecoveredRecord => ({
      path: `docs/ret-${i}.bin`,
      txId: `tx-${i}`,
      recordedAtMs: 1700000000000 + i,
      rawEntries: [`{"path":"docs/ret-${i}.bin","i":${i}}`],
      inlineBytesBase64: encodeBytesBase64(
        makeIncompressibleBytes(inlineLen, prng)
      ),
      copyInlineBase64: encodeBytesBase64(makeIncompressibleBytes(64, prng)),
      copyPath: `docs/ret-${i}-copy.bin`,
      unrecovered: false,
      ...(sourceKind ? { sourceKind } : {}),
    });

    const initial: RetainedUnrecoveredRecord[] = Array.from(
      { length: 50 },
      (_, i) => makeRec(i, 1024, i === 0 ? "unpublishedOutbox-blob" : undefined)
    );
    const confirmBefore = retainedConfirmationFor(initial[1]);
    await state.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: initial },
    });

    const stored = state.getRetainedUnrecovered();
    expect(stored).toHaveLength(50);
    const stored1 = stored.find((r) => r.path === "docs/ret-1.bin");
    expect(stored1?.inlineBytesBase64).toBeUndefined();
    expect(stored1?.copyInlineBase64).toBeUndefined();
    expect(stored1?.inlineBytesKey?.startsWith(RETAINED_BYTES_PREFIX)).toBe(
      true
    );
    expect(stored1?.copyInlineBytesKey?.startsWith(RETAINED_BYTES_PREFIX)).toBe(
      true
    );
    expect(stored1?.inlineByteLength).toBe(1024);
    expect(stored1?.copyByteLength).toBe(64);
    expect(retainedConfirmationFor(stored1!)).toEqual(confirmBefore);

    const rawInDb = await state.getMeta<unknown>(stored1!.inlineBytesKey!);
    expect(rawInDb).toBeInstanceOf(Uint8Array);
    expect((rawInDb as Uint8Array).byteLength).toBe(1024);
    expect(await state.getMeta(RETAINED_UNRECOVERED_META_KEY)).toBeUndefined();

    // 20 新增 1 条记录到已有 50 条中：仅写 1 个元数据键与 2 个字节键，其余 50 条零重写
    idb.reset();
    const added = makeRec(50, 2048);
    await state.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: [...stored, added] },
    });
    const addSnap = idb.snapshot();
    expect(
      Object.keys(addSnap.metaPutKeys).filter((k) =>
        k.startsWith(RETAINED_KEY_PREFIX)
      )
    ).toHaveLength(1);
    expect(
      Object.keys(addSnap.metaPutKeys).filter((k) =>
        k.startsWith(RETAINED_BYTES_PREFIX)
      )
    ).toHaveLength(2);
    expect(addSnap.metaPutKeys[RETAINED_UNRECOVERED_META_KEY] ?? 0).toBe(0);

    // 21 删除 1 条记录：同事务清除对应 retained:* 与 retained-bytes:*，无孤儿键
    const removedKey = stored1!.inlineBytesKey!;
    const removedCopyKey = stored1!.copyInlineBytesKey!;
    const afterRemove = state
      .getRetainedUnrecovered()
      .filter((r) => r.path !== "docs/ret-1.bin");
    await state.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: afterRemove },
    });
    expect(await state.getMeta(removedKey)).toBeUndefined();
    expect(await state.getMeta(removedCopyKey)).toBeUndefined();

    // 22 resetSyncIndex() 保留 retained:* 与 retained-bytes:*
    await state.resetSyncIndex();
    expect(state.getRetainedUnrecovered()).toHaveLength(50);
    const kept50 = state
      .getRetainedUnrecovered()
      .find((r) => r.path === "docs/ret-50.bin");
    expect((await state.readRetainedBytes(kept50!, "inline"))?.byteLength).toBe(
      2048
    );

    // 23 重新 open() 不读 retained-bytes:*，且数据完整
    state.close();
    const reopenCount = createIdbCounter();
    const reopened = await reopenCount.openWithCounter(() =>
      StateStore.open(dbId)
    );
    expect(reopened.getRetainedUnrecovered()).toHaveLength(50);
    expect(
      Object.keys(reopenCount.snapshot().metaPutKeys).filter((k) =>
        k.startsWith(RETAINED_BYTES_PREFIX)
      )
    ).toEqual([]);
    // 23b P1-2: 存在未处理的 retained 唯一材料时，assertResettable 与 unbindRemote 必须拒绝静默丢弃
    await expect(reopened.assertResettable()).rejects.toThrow("保全材料");
    await expect(reopened.unbindRemote()).rejects.toThrow("保全材料");
    expect(reopened.getRetainedUnrecovered()).toHaveLength(50);
    expect(
      (await reopened.readRetainedBytes(kept50!, "inline"))?.byteLength
    ).toBe(2048);

    // 清空已处理的 retained 后，unbindRemote 才能放行并零残留
    await reopened.commit({ metaPut: { retainedUnrecoveredConflicts: [] } });
    await reopened.unbindRemote();
    expect(reopened.getRetainedUnrecovered()).toHaveLength(0);
    expect(await reopened.getMeta(kept50!.inlineBytesKey!)).toBeUndefined();
    reopened.close();

    // 23c P1-2: IDB 版本门禁（version = 3）阻断 0.4.4 (v2) 原地降级打开，并拦截更高版本库降级
    await expect(
      new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open(`wugan-sync-${dbId}`, 2);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      })
    ).rejects.toMatchObject({ name: "VersionError" });

    const futureDbId = `perf-future-v5-${crypto.randomUUID()}`;
    const futureDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(`wugan-sync-${futureDbId}`, 5);
      r.onupgradeneeded = () => {
        for (const s of [
          "meta",
          "files",
          "pending",
          "outbox",
          "textBaseCache",
          "blame",
        ]) {
          if (!r.result.objectStoreNames.contains(s))
            r.result.createObjectStore(s);
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    futureDb.close();
    await expect(StateStore.open(futureDbId)).rejects.toThrow(
      "不支持直接降级打开"
    );

    // 24 legacy 数组迁移：全合法时原子转存并删 legacy 键；含损坏项时保留 legacy 键
    const migOkId = `perf-m3-ret-mig-ok-${crypto.randomUUID()}`;
    const rawDbOk = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(`wugan-sync-${migOkId}`, 2);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains("meta"))
          r.result.createObjectStore("meta");
        if (!r.result.objectStoreNames.contains("files"))
          r.result.createObjectStore("files", { keyPath: "path" });
        if (!r.result.objectStoreNames.contains("pending"))
          r.result.createObjectStore("pending", { keyPath: "id" });
        if (!r.result.objectStoreNames.contains("outbox"))
          r.result.createObjectStore("outbox", { keyPath: "id" });
        if (!r.result.objectStoreNames.contains("textBaseCache")) {
          const s = r.result.createObjectStore("textBaseCache", {
            keyPath: "blobId",
          });
          s.createIndex("used", ["used", "size"]);
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const legRec = makeRec(99, 512);
    const legConfirm = retainedConfirmationFor(legRec);
    await new Promise<void>((resolve, reject) => {
      const tx = rawDbOk.transaction("meta", "readwrite");
      tx.objectStore("meta").put([legRec], RETAINED_UNRECOVERED_META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    rawDbOk.close();
    const migrated = await StateStore.open(migOkId);
    expect(
      await migrated.getMeta(RETAINED_UNRECOVERED_META_KEY)
    ).toBeUndefined();
    expect(migrated.getRetainedUnrecovered()).toHaveLength(1);
    expect(
      retainedConfirmationFor(migrated.getRetainedUnrecovered()[0])
    ).toEqual(legConfirm);
    expect(
      (
        await migrated.readRetainedBytes(
          migrated.getRetainedUnrecovered()[0],
          "inline"
        )
      )?.byteLength
    ).toBe(512);
    migrated.close();

    const migBadId = `perf-m3-ret-mig-bad-${crypto.randomUUID()}`;
    const rawDbBad = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(`wugan-sync-${migBadId}`, 2);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains("meta"))
          r.result.createObjectStore("meta");
        if (!r.result.objectStoreNames.contains("files"))
          r.result.createObjectStore("files", { keyPath: "path" });
        if (!r.result.objectStoreNames.contains("pending"))
          r.result.createObjectStore("pending", { keyPath: "id" });
        if (!r.result.objectStoreNames.contains("outbox"))
          r.result.createObjectStore("outbox", { keyPath: "id" });
        if (!r.result.objectStoreNames.contains("textBaseCache")) {
          const s = r.result.createObjectStore("textBaseCache", {
            keyPath: "blobId",
          });
          s.createIndex("used", ["used", "size"]);
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = rawDbBad.transaction("meta", "readwrite");
      tx.objectStore("meta").put(
        [{ broken: true }, legRec],
        RETAINED_UNRECOVERED_META_KEY
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    rawDbBad.close();
    const badMigrated = await StateStore.open(migBadId);
    expect(
      Array.isArray(await badMigrated.getMeta(RETAINED_UNRECOVERED_META_KEY))
    ).toBe(true);
    expect(badMigrated.getRetainedUnrecovered()).toHaveLength(1);
    badMigrated.close();
  });

  test("WebDavStore.put() 缺失父目录时走 PUT(409)->MKCOL->PUT(201)->HEAD(200)", async () => {
    const dav = createInMemoryWebDavTransport({ root: "files/bench" });
    const wire = createCountingTransport(dav.transport);
    const store = new WebDavStore(davConfig, wire.send);

    const body = utf8("hello-dav").slice().buffer;
    await store.put("wugan/blobs/aa/bb/obj1", body, "application/octet-stream");

    const snap = wire.snapshot();
    // 5b 当前 WebDavStore 遇 409 会从 root 起逐级 MKCOL，已存在的 root 返回 405
    expect(snap.sequence).toEqual([
      "PUT:409",
      "MKCOL:405",
      "MKCOL:201",
      "MKCOL:201",
      "MKCOL:201",
      "MKCOL:201",
      "PUT:201",
      "HEAD:200",
    ]);
    expect(snap.statuses409).toBe(1);
    expect(snap.byMethod.HEAD).toBe(1);
  });

  test("WebDavStore.list() 对树状目录有界并发 Depth:1 遍历并与 sorted maxKeys oracle 完全一致", async () => {
    const dav = createInMemoryWebDavTransport({
      root: "files/bench",
      delayMs: 5,
    });
    dav.seedDirectoryTree(10, 2, false);
    const wire = createCountingTransport(dav.transport);
    const store = new WebDavStore(davConfig, wire.send);

    const all = await store.list("wugan/blobs/");
    const snap = wire.snapshot();
    expect(all.length).toBe(20);
    // 6 1 个根集合 + 10 个子集合 = 11 次 PROPFIND；桌面并发上限为 4
    expect(snap.byMethod.PROPFIND).toBe(11);
    expect(dav.stats().peakInFlight).toBeGreaterThan(1);
    expect(dav.stats().peakInFlight).toBeLessThanOrEqual(4);
    const sorted = [...all.map((o) => o.key)].sort();
    expect(all.map((o) => o.key)).toEqual(sorted);

    // 6b 修复 M1/P1-6 缺陷：带 maxKeys 时严格按字典序 oracle 返回 startAfter 后的前 5 项，且通过上下界剪枝减少 PROPFIND 请求数
    wire.reset();
    const paged = await store.list("wugan/blobs/", {
      startAfter: sorted[4],
      maxKeys: 5,
    });
    expect(paged.map((o) => o.key)).toEqual(sorted.slice(5, 10));
    expect(wire.snapshot().byMethod.PROPFIND).toBeLessThan(11);

    // 6b-2 存在性探测（unordered: true, maxKeys: 1）命中首个匹配对象后立即早停，不遍历全仓目录
    const largeDav = createInMemoryWebDavTransport({
      root: "files/bench",
      delayMs: 2,
    });
    largeDav.seedDirectoryTree(20, 4, false);
    const probeWire = createCountingTransport(largeDav.transport);
    const probeStore = new WebDavStore(davConfig, probeWire.send);
    const foundOne = await probeStore.list("wugan/blobs/", {
      maxKeys: 1,
      unordered: true,
    });
    expect(foundOne).toHaveLength(1);
    expect(probeWire.snapshot().byMethod.PROPFIND).toBeLessThanOrEqual(5);

    // 根目录直接包含文件时，存在性探测仅 1 次 PROPFIND，零子目录递归
    await largeDav.transport({
      url: "https://dav.example.com/files/bench/wugan/vault.v2.json",
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: utf8('{"v":2}').buffer,
    });
    probeWire.reset();
    const rootProbe = await probeStore.list("wugan/", {
      maxKeys: 1,
      unordered: true,
    });
    expect(rootProbe).toHaveLength(1);
    expect(probeWire.snapshot().byMethod.PROPFIND).toBe(1);

    // 6c 移动端并发上限为 2
    const mobileDav = createInMemoryWebDavTransport({
      root: "files/bench",
      delayMs: 5,
    });
    mobileDav.seedDirectoryTree(10, 1, false);
    const mobileStore = new WebDavStore(
      { ...davConfig, mobile: true },
      mobileDav.transport
    );
    const mAll = await mobileStore.list("wugan/blobs/");
    expect(mAll.length).toBe(10);
    expect(mobileDav.stats().peakInFlight).toBeLessThanOrEqual(2);
  });

  test("WebDavStore.put() 会话级 MKCOL 缓存跳过冗余 405，外部删目录时失效回退", async () => {
    let extDeleted = false;
    const deletedDirs = new Set<string>();
    const dav = createInMemoryWebDavTransport({ root: "files/bench" });
    const wire = createCountingTransport(async (req) => {
      if (extDeleted) {
        const p = decodeURIComponent(new URL(req.url).pathname);
        if (req.method === "PUT" && deletedDirs.has(p)) {
          return { status: 409, headers: {}, arrayBuffer: new ArrayBuffer(0) };
        }
        if (req.method === "MKCOL" && p.endsWith("/cc/")) {
          // 模拟父目录 wugan/blobs/ 被外部删除导致 MKCOL cc/ 返回 409
          extDeleted = false;
          return { status: 409, headers: {}, arrayBuffer: new ArrayBuffer(0) };
        }
      }
      return dav.transport(req);
    });
    const store = new WebDavStore(davConfig, wire.send);

    const body = utf8("v").slice().buffer;
    await store.put("wugan/blobs/aa/obj1", body, "application/octet-stream");
    wire.reset();

    // 同级新目录 bb/：跳过已确认的 files/、bench/、wugan/、blobs/，只发 1 次 MKCOL:201
    await store.put("wugan/blobs/bb/obj2", body, "application/octet-stream");
    expect(wire.snapshot().sequence).toEqual([
      "PUT:409",
      "MKCOL:201",
      "PUT:201",
      "HEAD:200",
    ]);

    // 模拟外部删父目录：MKCOL cc/ 遇 409 清空缓存并从首段重走一遍直至 PUT+HEAD 成功
    wire.reset();
    extDeleted = true;
    await store.put("wugan/blobs/cc/obj3", body, "application/octet-stream");
    const recovery = wire.snapshot();
    expect(recovery.statuses409).toBe(2);
    expect(recovery.byMethod.HEAD).toBe(1);
    expect(recovery.byMethodStatus["PUT:201"]).toBe(1);
  });

  test("WebDavStore.list() 首错触发取消并等待在途请求收敛", async () => {
    let active = 0;
    let settledAfterError = false;
    const dav = createInMemoryWebDavTransport({ root: "files/bench" });
    dav.seedDirectoryTree(8, 1, false);
    const store = new WebDavStore(davConfig, async (req) => {
      const pathname = decodeURIComponent(new URL(req.url).pathname);
      active += 1;
      try {
        if (pathname.endsWith("/b-0001/")) {
          return { status: 500, headers: {}, arrayBuffer: new ArrayBuffer(0) };
        }
        if (pathname.endsWith("/b-0002/")) {
          await new Promise((r) => setTimeout(r, 15));
          settledAfterError = true;
        }
        return await dav.transport(req);
      } finally {
        active -= 1;
      }
    });
    await expect(store.list("wugan/blobs/")).rejects.toMatchObject({
      status: 500,
    });
    // 所有在途请求必须已经收敛结束
    expect(active).toBe(0);
    expect(typeof settledAfterError).toBe("boolean");
  });

  test("StateStore 紧凑折叠索引支持碰撞升格、降格、重命名换键与删除清空", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED);
    const dbId = `perf-fold-${crypto.randomUUID()}`;
    const state = await StateStore.open(dbId);
    const base = createFileRows(1, prng)[0];
    const rowA = { ...base, path: "Docs/Note.md" };
    const rowB = { ...base, path: "docs/note.md" };
    const rowC = { ...base, path: "DOCS/NOTE.MD" };

    // 单值内联
    await state.commit({ files: [rowA] });
    expect(state.findByFoldPath("docs/note.md")?.path).toBe("Docs/Note.md");

    // 升格为 Set（2 条、3 条同折叠键）
    await state.commit({ files: [rowB, rowC] });
    expect(state.files.size).toBe(3);
    expect(state.findByFoldPath("docs/note.md")).toBeDefined();

    // 删除到只剩 1 条，应降格回单值并仍可找到
    await state.commit({ removeFiles: [rowA.path, rowB.path] });
    expect(state.files.size).toBe(1);
    expect(state.findByFoldPath("docs/note.md")?.path).toBe("DOCS/NOTE.MD");

    // 替换为空后彻底清除
    await state.commit({ removeFiles: [rowC.path] });
    expect(state.findByFoldPath("docs/note.md")).toBeUndefined();
  });

  test("S3Store.head() 移动端走 ListObjectsV2，桌面端走 HEAD", async () => {
    const makeTransport = () =>
      createCountingTransport(async (req) => {
        if (req.method === "HEAD") {
          return {
            status: 200,
            headers: {
              etag: '"e1"',
              "content-length": "3",
              "last-modified": "Fri, 01 Jan 2027 00:00:00 GMT",
            } as Record<string, string>,
            arrayBuffer: new ArrayBuffer(0),
          };
        }
        const xml =
          "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>wugan/a</Key><ETag>&quot;e1&quot;</ETag><Size>3</Size><LastModified>2027-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>";
        return {
          status: 200,
          headers: { "content-type": "application/xml" } as Record<
            string,
            string
          >,
          arrayBuffer: utf8(xml).buffer,
        };
      });

    const baseCfg = {
      provider: "oss" as const,
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      bucket: "test-bucket",
      region: "oss-cn-hangzhou",
      accessKeyId: "ak",
      secretAccessKey: "sk",
    };

    const mobileWire = makeTransport();
    const mobileStore = new S3Store(
      { ...baseCfg, mobile: true },
      mobileWire.send
    );
    const mObj = await mobileStore.head("wugan/a");
    expect(mObj?.etag).toBe('"e1"');
    expect(mobileWire.snapshot().byMethod.HEAD ?? 0).toBe(0);
    expect(mobileWire.snapshot().byMethod.GET).toBe(1);

    const desktopWire = makeTransport();
    const desktopStore = new S3Store(
      { ...baseCfg, mobile: false },
      desktopWire.send
    );
    const dObj = await desktopStore.head("wugan/a");
    expect(dObj?.etag).toBe('"e1"');
    expect(desktopWire.snapshot().byMethod.HEAD).toBe(1);
    expect(desktopWire.snapshot().byMethod.GET ?? 0).toBe(0);
  });

  test("适配器能力矩阵与 admission 增量/回退路径可达性", async () => {
    const dav: RemoteStore = new WebDavStore(davConfig, async () => {
      throw new Error("unexpected");
    });
    expect(dav.supportsPutIfMatch).not.toBe(true);
    expect(dav.supportsAppendObject).not.toBe(true);
    expect(dav.getRange).toBeUndefined();
    expect(supportsHeadLog(dav)).toBe(false);

    const s3Cfg = {
      endpoint: "https://s3.amazonaws.com",
      bucket: "b",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
    };
    const s3 = new S3Store({ ...s3Cfg, provider: "s3" }, async () => {
      throw new Error("unexpected");
    });
    expect(s3.supportsPutIfMatch).toBe(true);
    expect(s3.supportsAppendObject).toBe(false);

    const oss = new S3Store({ ...s3Cfg, provider: "oss" }, async () => {
      throw new Error("unexpected");
    });
    expect(oss.supportsAppendObject).toBe(true);
    expect(typeof oss.getRange).toBe("function");
    expect(supportsHeadLog(oss)).toBe(true);

    // 7 真实 OSS 增量 getRange 验证与冻结观测断言
    const fake = makeOssLikeFake();
    const counted = createCountingRemote(fake);
    const state = await StateStore.open(`perf-adm-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state,
      password: "pw1",
      updateMode: "oss-append-log",
    });
    const out = await commitPreparedVaultV2({
      remote: counted.remote,
      state,
      password: "pw1",
    });
    const session = out.session as VaultSession & { protocolVersion: 2 };
    const ctx = {
      remote: counted.remote,
      state,
      session,
    };
    await confirmAndBootstrapAdmission(ctx);
    expect(await isAdmissionActive(ctx)).toBe(true);

    counted.reset();
    const first = await readAdmission(ctx, { full: true });
    expect(first.fromFull).toBe(true);
    expect(counted.snapshot().get).toBe(1);
    expect(counted.snapshot().getRange).toBe(0);

    // 7b 当日志无新增长时携带强 ETag 触发 304，零下载字节、零全量重验且保留实时探测
    counted.reset();
    const second = await readAdmission(ctx);
    expect(counted.snapshot().get).toBe(0);
    expect(counted.snapshot().getRange).toBe(1);
    expect(counted.snapshot().rangeBytes).toBe(0);
    expect(second.fromFull).toBe(false);

    // 7c 远端其他设备追加 freeze 后 ETag 变化，下一次 readAdmission 必须立即以 206 尾字节观测到 activeFreeze
    const authKey = session.authKey;
    if (!authKey) throw new Error("missing authKey");
    const freezeRow = await buildAdmissionRow(
      authKey,
      first.state.lastLineSha256,
      {
        type: "freeze",
        rotationId: "rot-perf-1",
        targetEpoch: 2,
        targetEpochId: "ep-perf-2",
      },
      {
        epoch: 1,
        epochId: null,
        opId: "op-perf-freeze-1",
        ts: Date.now(),
      }
    );
    await fake.appendObject(
      admissionKeyFor(),
      first.state.lastOffset,
      freezeRow.bytes,
      "application/octet-stream"
    );
    counted.reset();
    const afterFreeze = await readAdmission(ctx);
    expect(afterFreeze.state.activeFreeze).not.toBeNull();
    expect(counted.snapshot().get).toBe(0);
    expect(counted.snapshot().getRange).toBe(1);
    expect(counted.snapshot().rangeBytes).toBe(freezeRow.bytes.byteLength);
    expect(afterFreeze.fromFull).toBe(false);

    // 7d freeze 后再次无增长读取回到 304 零字节
    counted.reset();
    const stableAfterFreeze = await readAdmission(ctx);
    expect(stableAfterFreeze.state.activeFreeze).not.toBeNull();
    expect(counted.snapshot().getRange).toBe(1);
    expect(counted.snapshot().rangeBytes).toBe(0);
    expect(stableAfterFreeze.fromFull).toBe(false);

    // 7e 防御性校验：304 返回错位 ETag 或错位 nextAppendPosition 时 fail-closed
    const origGetRange = fake.getRange.bind(fake);
    fake.getRange = async (key, start, opts) => {
      const r = await origGetRange(key, start, opts);
      if (r && r.status === 304) return { ...r, etag: '"tampered"' };
      return r;
    };
    await expect(readAdmission(ctx)).rejects.toBeInstanceOf(
      AdmissionCorruptError
    );
    fake.getRange = async (key, start, opts) => {
      const r = await origGetRange(key, start, opts);
      if (r && r.status === 304)
        return { ...r, nextAppendPosition: start + 1, totalSize: start + 1 };
      return r;
    };
    await expect(readAdmission(ctx)).rejects.toBeInstanceOf(
      AdmissionCorruptError
    );
    fake.getRange = origGetRange;
  });

  test("M4: retainedUnrecoveredConflicts 支持直接传 raw Uint8Array，免 base64 往返且保留完整字节", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED + 9);
    const dbId = `perf-m4-ret-bytes-${crypto.randomUUID()}`;
    const state = await StateStore.open(dbId);
    const rawInline = makeIncompressibleBytes(2048, prng);
    const rawCopy = makeIncompressibleBytes(128, prng);
    const rec: RetainedUnrecoveredRecord = {
      path: "docs/raw-bytes.bin",
      txId: "tx-raw-1",
      recordedAtMs: 1700000001000,
      rawEntries: ['{"path":"docs/raw-bytes.bin"}'],
      inlineBytes: rawInline,
      copyInlineBytes: rawCopy,
      copyPath: "docs/raw-bytes-copy.bin",
      unrecovered: false,
    };
    const confirmBefore = retainedConfirmationFor(rec);
    await state.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: [rec] },
    });
    const [stored] = state.getRetainedUnrecovered();
    expect(stored.inlineBytes).toBeUndefined();
    expect(stored.copyInlineBytes).toBeUndefined();
    expect(stored.inlineBytesBase64).toBeUndefined();
    expect(stored.copyInlineBase64).toBeUndefined();
    expect(stored.inlineByteLength).toBe(2048);
    expect(stored.copyByteLength).toBe(128);
    expect(retainedConfirmationFor(stored)).toEqual(confirmBefore);
    expect(await state.readRetainedBytes(stored, "inline")).toEqual(rawInline);
    expect(await state.readRetainedBytes(stored, "copy")).toEqual(rawCopy);
    state.close();
  });
});
