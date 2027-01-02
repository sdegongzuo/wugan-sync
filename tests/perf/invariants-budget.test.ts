import { describe, expect, test } from "vitest";
import { utf8 } from "../../src/crypto/bytes";
import { StateStore } from "../../src/local/state-store";
import { FakeRemoteStore } from "../../src/remote/fake-store";
import { S3Store } from "../../src/remote/s3-store";
import type { RemoteStore } from "../../src/remote/store";
import { WebDavStore } from "../../src/remote/webdav-store";
import {
  confirmAndBootstrapAdmission,
  freezeAdmission,
  isAdmissionActive,
  readAdmission,
} from "../../src/sync/admission-io";
import { supportsHeadLog } from "../../src/sync/head-store";
import type { VaultSession } from "../../src/sync/vault";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
} from "../../src/sync/vault-v2";
import {
  base64EncodedLength,
  createConflictEntry,
  createCountingRemote,
  createCountingTransport,
  createFileRows,
  createIdbCounter,
  createInMemoryWebDavTransport,
  DEFAULT_BENCH_SEED,
  jsonUtf8Bytes,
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

  test("StateStore.commit() 无冲突变更时不重写 meta.conflicts", async () => {
    const prng = mulberry32(DEFAULT_BENCH_SEED);
    const dbId = `perf-noco-${crypto.randomUUID()}`;
    const idb = createIdbCounter();
    const state = await idb.openWithCounter(() => StateStore.open(dbId));
    const conflicts = Array.from({ length: 50 }, (_, i) =>
      createConflictEntry(
        `c-${i}`,
        `docs/conflict-${i}.bin`,
        makeIncompressibleBytes(4096, prng),
        prng
      )
    );
    await state.commit({ conflicts });
    idb.reset();

    const smallRow = createFileRows(1, prng)[0];
    await state.commit({ files: [smallRow] });
    const afterUnrelated = idb.snapshot();
    expect(afterUnrelated.metaPutKeys.conflicts ?? 0).toBe(0);

    // 5 验证新增 1 条冲突确实触发整包重写，记录精确 JSON 字节口径
    const rawSize = 4096;
    const expectedB64 = base64EncodedLength(rawSize);
    expect(conflicts[0].current.inlineBase64?.length).toBe(expectedB64);
    const allBytesBefore = jsonUtf8Bytes(conflicts);

    idb.reset();
    const extra = createConflictEntry(
      "c-50",
      "docs/conflict-50.bin",
      makeIncompressibleBytes(rawSize, prng),
      prng
    );
    await state.commit({ conflicts: [extra] });
    const afterConflictMut = idb.snapshot();
    expect(afterConflictMut.metaPutKeys.conflicts).toBe(1);
    const allBytesAfter = jsonUtf8Bytes([...conflicts, extra]);
    expect(allBytesAfter).toBeGreaterThan(allBytesBefore + expectedB64);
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

  test("WebDavStore.list() 对树状目录串行 Depth:1 遍历并与 oracle 排序/分页对比", async () => {
    const dav = createInMemoryWebDavTransport({ root: "files/bench" });
    dav.seedDirectoryTree(10, 2, false);
    const wire = createCountingTransport(dav.transport);
    const store = new WebDavStore(davConfig, wire.send);

    const all = await store.list("wugan/blobs/");
    const snap = wire.snapshot();
    expect(all.length).toBe(20);
    // 6 1 个根集合 + 10 个子集合 = 11 次 PROPFIND
    expect(snap.byMethod.PROPFIND).toBe(11);
    const sorted = [...all.map((o) => o.key)].sort();
    expect(all.map((o) => o.key)).toEqual(sorted);

    // 6b 锁定 M1 基线现状：带 maxKeys 时 LIFO 早退不排序（M2 并发 PROPFIND 须按排序 oracle 修复）
    const paged = await store.list("wugan/blobs/", {
      startAfter: sorted[4],
      maxKeys: 5,
    });
    expect(paged.length).toBe(5);
    expect(paged.every((o) => o.key > sorted[4])).toBe(true);
    expect(paged.map((o) => o.key)).not.toEqual(sorted.slice(5, 10));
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

    // 7b 当日志无新增长时 FakeRemoteStore.getRange 返回 status 200 全量，readAdmission 仍会走 getRange 通道并重验
    counted.reset();
    const second = await readAdmission(ctx);
    expect(counted.snapshot().get).toBe(0);
    expect(counted.snapshot().getRange).toBe(1);
    expect(second.fromFull).toBe(true);

    // 7c 冻结追加后 getRange 携带增量尾字节，readAdmission 走增量路径并观测到 activeFreeze
    await freezeAdmission(ctx, {
      rotationId: "rot-perf-1",
      targetEpoch: 2,
      targetEpochId: "ep-perf-2",
    });
    counted.reset();
    const afterFreeze = await readAdmission(ctx);
    expect(afterFreeze.state.activeFreeze).not.toBeNull();
    expect(counted.snapshot().get).toBe(0);
    expect(counted.snapshot().getRange).toBe(1);
    expect(afterFreeze.fromFull).toBe(true);
  });
});
