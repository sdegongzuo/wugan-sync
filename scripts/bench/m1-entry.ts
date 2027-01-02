import "fake-indexeddb/auto";
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { normalizeSyncPath } from "../../src/core/path";
import { sha256, utf8 } from "../../src/crypto/bytes";
import { StateStore } from "../../src/local/state-store";
import { FakeRemoteStore } from "../../src/remote/fake-store";
import { S3Store } from "../../src/remote/s3-store";
import { WebDavStore } from "../../src/remote/webdav-store";
import {
  admissionChainOriginHex,
  buildAdmissionRow,
  verifyAdmissionBytes,
} from "../../src/sync/admission";
import {
  confirmAndBootstrapAdmission,
  readAdmission,
} from "../../src/sync/admission-io";
import { encodeBytesBase64 } from "../../src/sync/conflicts";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "../../src/sync/epoch-join-guard";
import { commitKeyFor } from "../../src/sync/epoch-ns";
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
  deterministicHex64,
  fitLogLogSlope,
  jsonUtf8Bytes,
  makeCompressibleBytes,
  makeIncompressibleBytes,
  mulberry32,
  type SampleSummary,
  summarizeSamples,
} from "../../tests/perf/counting-transport";

if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as { window: unknown }).window = globalThis;
}

type ScenarioResult = {
  id: string;
  tier: 1;
  unit: string;
  warmup: number;
  samples: number[];
  failures: string[];
  counters: Record<string, unknown>;
  summary: SampleSummary;
};

type BenchReport = {
  schemaVersion: 1;
  runId: string;
  gitSha: string;
  dirty: boolean;
  version: string;
  seed: number;
  env: {
    node: string;
    platform: string;
    arch: string;
    cpus: number;
    totalMemBytes: number;
    exposeGc: boolean;
  };
  scenarios: ScenarioResult[];
};

const seed = Number(process.env.WUGAN_BENCH_SEED ?? DEFAULT_BENCH_SEED);
const gcFn = (globalThis as { gc?: () => void }).gc;

function forceGc() {
  if (typeof gcFn === "function") {
    gcFn();
    gcFn();
  }
}

function getGitMeta() {
  try {
    const sha = execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
    }).trim();
    const status = execSync("git status --porcelain", {
      encoding: "utf8",
    }).trim();
    return { sha, dirty: status.length > 0 };
  } catch {
    return { sha: "unknown", dirty: true };
  }
}

function getPkgVersion() {
  try {
    const raw = readFileSync(join(process.cwd(), "package.json"), "utf8");
    return (JSON.parse(raw) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

function makeScenario(
  id: string,
  unit: string,
  warmup: number,
  samples: number[],
  counters: Record<string, unknown> = {},
  failures: string[] = []
): ScenarioResult {
  return {
    id,
    tier: 1,
    unit,
    warmup,
    samples: samples.map((v) => Number(v.toFixed(4))),
    failures,
    counters,
    summary: summarizeSamples(samples),
  };
}

async function benchTopic1(scenarios: ScenarioResult[]) {
  const sizes = [1000, 5000, 10000, 25000];
  const openPoints: { n: number; y: number }[] = [];

  for (const n of sizes) {
    const prng = mulberry32(seed + n);
    const dbId = `m1-t1-${n}-${crypto.randomUUID()}`;
    const seedStore = await StateStore.open(dbId);
    const rows = createFileRows(n, prng, { collisionRate: 0.001 });
    await seedStore.commit({ files: rows });

    const warmup = 1;
    const runs = n <= 10000 ? 5 : 3;
    for (let i = 0; i < warmup; i++) {
      await StateStore.open(dbId);
    }
    const samples: number[] = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const s = await StateStore.open(dbId);
      const t1 = performance.now();
      if (s.files.size !== n)
        throw new Error(`row count mismatch ${s.files.size}`);
      samples.push(t1 - t0);
    }
    const res = makeScenario(`state.open.${n}`, "ms", warmup, samples, {
      rows: n,
      collisionRate: 0.001,
    });
    scenarios.push(res);
    openPoints.push({ n, y: res.summary.median });
  }

  scenarios.push(
    makeScenario(
      "state.open.scaling_slope",
      "alpha",
      0,
      [fitLogLogSlope(openPoints)],
      { points: openPoints }
    )
  );

  // 2 对比当前 Map<string, Set<string>> 与紧凑候选 Map<string, string | Set<string>> 留存堆（独立 GC 协议）
  for (const n of [10000, 25000]) {
    for (const collisionRate of [0.001, 0.05]) {
      const rows = createFileRows(
        n,
        mulberry32(seed + n + Math.round(collisionRate * 1000)),
        {
          collisionRate,
        }
      );

      forceGc();
      const baseSet = process.memoryUsage().heapUsed;
      const idxSet = new Map<string, Set<string>>();
      for (const r of rows) {
        let s = idxSet.get(r.foldPath);
        if (!s) {
          s = new Set<string>();
          idxSet.set(r.foldPath, s);
        }
        s.add(r.path);
      }
      forceGc();
      const setBytes = process.memoryUsage().heapUsed - baseSet;
      const setObjects = idxSet.size;
      const uniqueFoldKeys = idxSet.size;
      const multiKeys = [...idxSet.values()].filter((s) => s.size > 1).length;
      idxSet.clear();

      forceGc();
      const baseCompact = process.memoryUsage().heapUsed;
      const idxCompact = new Map<string, string | Set<string>>();
      for (const r of rows) {
        const prev = idxCompact.get(r.foldPath);
        if (prev === undefined) {
          idxCompact.set(r.foldPath, r.path);
        } else if (typeof prev === "string") {
          if (prev !== r.path)
            idxCompact.set(r.foldPath, new Set([prev, r.path]));
        } else {
          prev.add(r.path);
        }
      }
      forceGc();
      const compactBytes = process.memoryUsage().heapUsed - baseCompact;
      const compactSetObjects = [...idxCompact.values()].filter(
        (v) => typeof v !== "string"
      ).length;
      idxCompact.clear();

      scenarios.push(
        makeScenario(
          `state.index.heap.${n}.c${Math.round(collisionRate * 1000)}`,
          "bytes",
          0,
          [setBytes],
          {
            rows: n,
            collisionRate,
            uniqueFoldKeys,
            multiKeys,
            currentSetObjects: setObjects,
            currentRetainedHeapBytes: setBytes,
            compactSetObjects,
            compactRetainedHeapBytes: compactBytes,
            savedBytesEstimate: setBytes - compactBytes,
            bytesPerRowCurrent: Number((setBytes / n).toFixed(1)),
            bytesPerRowCompact: Number((compactBytes / n).toFixed(1)),
          }
        )
      );
    }
  }

  // 3 10k 基线上的逻辑行对象本身留存堆（区分逻辑行与整个 open()）
  {
    const n = 10000;
    const rows = createFileRows(n, mulberry32(seed + 777), {
      collisionRate: 0.001,
    });
    forceGc();
    const before = process.memoryUsage().heapUsed;
    const map = new Map(rows.map((r) => [r.path, r]));
    forceGc();
    const delta = process.memoryUsage().heapUsed - before;
    map.clear();
    scenarios.push(
      makeScenario("state.rows.retained_heap.10k", "bytes", 0, [delta], {
        rows: n,
        bytesPerRow: Number((delta / n).toFixed(1)),
        sampleRowJsonUtf8Bytes: jsonUtf8Bytes(rows[0]),
      })
    );
  }

  // 4 增量 10 行与批量 1,000 行 commit
  {
    const prng = mulberry32(seed + 10001);
    const dbId = `m1-commit-${crypto.randomUUID()}`;
    const store = await StateStore.open(dbId);
    await store.commit({ files: createFileRows(10000, prng) });

    const smallSamples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const batchRows = createFileRows(10, prng).map((r, j) => ({
        ...r,
        path: normalizeSyncPath(`inc/r${i}/f${j}.md`).path,
      }));
      const t0 = performance.now();
      await store.commit({ files: batchRows });
      smallSamples.push(performance.now() - t0);
    }
    scenarios.push(
      makeScenario("state.commit.10rows.at10k", "ms", 0, smallSamples, {
        batchSize: 10,
      })
    );

    const bigSamples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const batchRows = createFileRows(1000, prng).map((r, j) => ({
        ...r,
        path: normalizeSyncPath(`bulk/r${i}/f${j}.md`).path,
      }));
      const t0 = performance.now();
      await store.commit({ files: batchRows });
      bigSamples.push(performance.now() - t0);
    }
    scenarios.push(
      makeScenario("state.commit.1000rows.at10k", "ms", 0, bigSamples, {
        batchSize: 1000,
      })
    );
  }

  // 5 共享冲突 fixture：S5a 无关提交 vs S5b 单条冲突增删
  for (const k of [0, 50, 500]) {
    const prng = mulberry32(seed + 2000 + k);
    const dbId = `m1-s5-${k}-${crypto.randomUUID()}`;
    const idb = createIdbCounter();
    const store = await idb.openWithCounter(() => StateStore.open(dbId));
    const conflicts = Array.from({ length: k }, (_, i) =>
      createConflictEntry(
        `c-${i}`,
        `docs/conf-${i}.bin`,
        makeIncompressibleBytes(4096, prng),
        prng
      )
    );
    if (k > 0) await store.commit({ conflicts });

    idb.reset();
    const unrelatedSamples: number[] = [];
    for (let i = 0; i < 7; i++) {
      const row = createFileRows(1, prng).map((r) => ({
        ...r,
        path: `notes/small-${i}.md`,
      }))[0];
      const t0 = performance.now();
      await store.commit({ files: [row] });
      unrelatedSamples.push(performance.now() - t0);
    }
    const unrelatedOps = idb.snapshot();
    scenarios.push(
      makeScenario(`state.commit.unrelated.k${k}`, "ms", 0, unrelatedSamples, {
        existingConflicts: k,
        conflictsMetaPuts: unrelatedOps.metaPutKeys.conflicts ?? 0,
        totalMetaPuts: unrelatedOps.storeOps.meta?.put ?? 0,
        existingConflictsJsonBytes: k > 0 ? jsonUtf8Bytes(conflicts) : 0,
      })
    );

    if (k > 0) {
      idb.reset();
      const extraBytes = makeIncompressibleBytes(4096, prng);
      const extra = createConflictEntry(
        `c-${k}`,
        `docs/conf-${k}.bin`,
        new Uint8Array(0),
        prng
      );
      delete extra.current.inlineBase64;
      extra.current.plainSize = extraBytes.length;
      const t0 = performance.now();
      await store.commit({
        conflicts: [extra],
        conflictInlineBytes: { [extra.id]: { current: extraBytes } },
      });
      const mutMs = performance.now() - t0;
      const mutOps = idb.snapshot();
      const metaPutKeys = Object.keys(mutOps.metaPutKeys);
      const conflictMetaPuts = metaPutKeys.filter((x) =>
        x.startsWith("conflict:")
      ).length;
      const conflictBytePuts = metaPutKeys.filter((x) =>
        x.startsWith("conflict-bytes:")
      ).length;
      const storedEntry = store.conflicts.get(extra.id);
      const actualWriteBytes =
        (storedEntry ? jsonUtf8Bytes(storedEntry) : 0) + extraBytes.length;
      scenarios.push(
        makeScenario(`state.commit.mutate_1_conflict.k${k}`, "ms", 0, [mutMs], {
          existingConflicts: k,
          affectedRecords: conflictMetaPuts,
          conflictsMetaPuts: mutOps.metaPutKeys.conflicts ?? 0,
          conflictShardMetaPuts: conflictMetaPuts,
          conflictBytePuts,
          actualWriteBytes,
          newEntryRawBytes: 4096,
          writeAmpRatio: Number((actualWriteBytes / 4096).toFixed(2)),
        })
      );
      store.close();
    } else {
      store.close();
    }
  }

  // 5b 共享 retained  fixture：新增 1 条 4 KiB 保全记录到已有 k=50/500 条中
  for (const k of [50, 500]) {
    const prng = mulberry32(seed + 3000 + k);
    const dbId = `m1-s5r-${k}-${crypto.randomUUID()}`;
    const idb = createIdbCounter();
    const store = await idb.openWithCounter(() => StateStore.open(dbId));
    const initial: RetainedUnrecoveredRecord[] = Array.from(
      { length: k },
      (_, i) => ({
        path: `docs/ret-${i}.bin`,
        txId: `tx-${i}`,
        recordedAtMs: 1700000000000 + i,
        rawEntries: [`{"path":"docs/ret-${i}.bin","i":${i}}`],
        inlineBytesBase64: encodeBytesBase64(
          makeIncompressibleBytes(4096, prng)
        ),
        unrecovered: false,
      })
    );
    await store.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: initial },
    });
    const existing = store.getRetainedUnrecovered();

    idb.reset();
    const extraBytes = makeIncompressibleBytes(4096, prng);
    const extra: RetainedUnrecoveredRecord = {
      path: `docs/ret-${k}.bin`,
      txId: `tx-${k}`,
      recordedAtMs: 1700000000000 + k,
      rawEntries: [`{"path":"docs/ret-${k}.bin","i":${k}}`],
      inlineBytesBase64: encodeBytesBase64(extraBytes),
      unrecovered: false,
    };
    const t0 = performance.now();
    await store.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: [...existing, extra] },
    });
    const mutMs = performance.now() - t0;
    const mutOps = idb.snapshot();
    const metaPutKeys = Object.keys(mutOps.metaPutKeys);
    const retainedShardMetaPuts = metaPutKeys.filter((x) =>
      x.startsWith("retained:")
    ).length;
    const retainedBytePuts = metaPutKeys.filter((x) =>
      x.startsWith("retained-bytes:")
    ).length;
    const storedExtra = store
      .getRetainedUnrecovered()
      .find((r) => r.path === extra.path);
    const actualWriteBytes =
      (storedExtra ? jsonUtf8Bytes(storedExtra) : 0) + extraBytes.length;
    scenarios.push(
      makeScenario(`state.commit.mutate_1_retained.k${k}`, "ms", 0, [mutMs], {
        existingRetained: k,
        affectedRecords: retainedShardMetaPuts,
        legacyRetainedMetaPuts:
          mutOps.metaPutKeys[RETAINED_UNRECOVERED_META_KEY] ?? 0,
        retainedShardMetaPuts,
        retainedBytePuts,
        actualWriteBytes,
        newEntryRawBytes: 4096,
        writeAmpRatio: Number((actualWriteBytes / 4096).toFixed(2)),
      })
    );
    store.close();
  }
}

async function benchTopic2(scenarios: ScenarioResult[]) {
  const cases = [
    { label: "md_4k_comp", size: 4 * 1024, compressible: true },
    { label: "md_128k_comp", size: 128 * 1024, compressible: true },
    { label: "bin_1m_incomp", size: 1 * 1024 * 1024, compressible: false },
    { label: "bin_4m_incomp", size: 4 * 1024 * 1024, compressible: false },
    { label: "bin_4m_comp", size: 4 * 1024 * 1024, compressible: true },
    { label: "bin_12m_incomp", size: 12 * 1024 * 1024, compressible: false },
  ];

  for (const c of cases) {
    const prng = mulberry32(seed + c.size + (c.compressible ? 1 : 2));
    const bytes = c.compressible
      ? makeCompressibleBytes(c.size)
      : makeIncompressibleBytes(c.size, prng);

    forceGc();
    const mem0 = process.memoryUsage();
    const t0 = performance.now();
    const entry = createConflictEntry("c-single", "att/file.bin", bytes, prng);
    const jsonStr = JSON.stringify([entry]);
    const jsonBytes = utf8(jsonStr).byteLength;
    const encodeMs = performance.now() - t0;
    forceGc();
    const mem1 = process.memoryUsage();

    const b64Len = base64EncodedLength(c.size);
    scenarios.push(
      makeScenario(`inline.single.${c.label}`, "bytes", 0, [jsonBytes], {
        rawBytes: c.size,
        compressible: c.compressible,
        base64Bytes: b64Len,
        logicalMetaJsonBytes: jsonBytes,
        jsonToRawRatio: Number((jsonBytes / c.size).toFixed(4)),
        encodeAndStringifyMs: Number(encodeMs.toFixed(3)),
        heapUsedDeltaBytes: mem1.heapUsed - mem0.heapUsed,
        externalDeltaBytes: mem1.external - mem0.external,
        arrayBuffersDeltaBytes: mem1.arrayBuffers - mem0.arrayBuffers,
      })
    );
  }

  for (const count of [1, 5, 20]) {
    const size = 1 * 1024 * 1024;
    const prng = mulberry32(seed + 9000 + count);
    forceGc();
    const mem0 = process.memoryUsage();
    const entries = Array.from({ length: count }, (_, i) =>
      createConflictEntry(
        `stack-${i}`,
        `att/f-${i}.bin`,
        makeIncompressibleBytes(size, prng),
        prng
      )
    );
    const jsonBytes = jsonUtf8Bytes(entries);
    forceGc();
    const mem1 = process.memoryUsage();
    const rawTotal = size * count;
    scenarios.push(
      makeScenario(`inline.stack_1m.k${count}`, "bytes", 0, [jsonBytes], {
        count,
        rawTotalBytes: rawTotal,
        base64TotalBytes: base64EncodedLength(size) * count,
        logicalMetaJsonBytes: jsonBytes,
        heapUsedDeltaBytes: mem1.heapUsed - mem0.heapUsed,
        externalDeltaBytes: mem1.external - mem0.external,
        arrayBuffersDeltaBytes: mem1.arrayBuffers - mem0.arrayBuffers,
      })
    );
  }
}

async function benchTopic3(scenarios: ScenarioResult[]) {
  const davCfg = {
    endpoint: "https://dav.bench.local/files/",
    root: "bench",
    accessKeyId: "u",
    secretAccessKey: "p",
  };

  const listMatrix = [
    { dirs: 10, filesPerDir: 3, deep: false, delayMs: 2 },
    { dirs: 100, filesPerDir: 2, deep: false, delayMs: 2 },
    { dirs: 100, filesPerDir: 2, deep: true, delayMs: 2 },
    { dirs: 300, filesPerDir: 1, deep: false, delayMs: 2 },
    { dirs: 100, filesPerDir: 2, deep: false, delayMs: 20 },
  ];

  for (const cfg of listMatrix) {
    const dav = createInMemoryWebDavTransport({
      root: "files/bench",
      delayMs: cfg.delayMs,
    });
    dav.seedDirectoryTree(cfg.dirs, cfg.filesPerDir, cfg.deep);
    const wire = createCountingTransport(dav.transport);
    const store = new WebDavStore(davCfg, wire.send);

    const t0 = performance.now();
    const items = await store.list("wugan/blobs/");
    const elapsedMs = performance.now() - t0;
    const snap = wire.snapshot();
    scenarios.push(
      makeScenario(
        `webdav.list.d${cfg.dirs}.${cfg.deep ? "deep" : "wide"}.rtt${cfg.delayMs}`,
        "ms",
        0,
        [elapsedMs],
        {
          dirs: cfg.dirs,
          filesPerDir: cfg.filesPerDir,
          deep: cfg.deep,
          simulatedRttMs: cfg.delayMs,
          returnedItems: items.length,
          propfindRequests: snap.byMethod.PROPFIND ?? 0,
          responseBytes: snap.responseBytes,
          peakInFlight: dav.stats().peakInFlight,
          serialTheoreticalFloorMs: (snap.byMethod.PROPFIND ?? 0) * cfg.delayMs,
        }
      )
    );
  }

  // 6 WebDAV 小文件 PUT 100x4KiB：对比新目录 vs 已存在目录，测量 MKCOL 与 HEAD 占比
  for (const mode of ["cold_dirs", "warm_dirs"] as const) {
    const dav = createInMemoryWebDavTransport({
      root: "files/bench",
      delayMs: 2,
    });
    if (mode === "warm_dirs") {
      for (let d = 0; d < 10; d++) {
        dav.seedFile(`wugan/blobs/b-${d}/_keep`, "k");
      }
    }
    const wire = createCountingTransport(dav.transport);
    const store = new WebDavStore(davCfg, wire.send);
    const payload = makeIncompressibleBytes(
      4096,
      mulberry32(seed + 303)
    ).slice().buffer;

    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      await store.put(
        `wugan/blobs/b-${i % 10}/obj-${i}`,
        payload,
        "application/octet-stream"
      );
    }
    const elapsedMs = performance.now() - t0;
    const snap = wire.snapshot();
    const total = snap.total;
    scenarios.push(
      makeScenario(`webdav.put.100x4k.${mode}`, "ms", 0, [elapsedMs], {
        totalWireRequests: total,
        byMethodStatus: snap.byMethodStatus,
        putCount: snap.byMethod.PUT ?? 0,
        mkcolCount: snap.byMethod.MKCOL ?? 0,
        headCount: snap.byMethod.HEAD ?? 0,
        mkcolShare: Number(
          (((snap.byMethod.MKCOL ?? 0) / total) * 100).toFixed(1)
        ),
        headShare: Number(
          (((snap.byMethod.HEAD ?? 0) / total) * 100).toFixed(1)
        ),
        statuses409: snap.statuses409,
        requestBytes: snap.requestBytes,
      })
    );
  }
}

async function benchTopic4AndOss(scenarios: ScenarioResult[]) {
  // 7 使用真实 Web Crypto HMAC-SHA256 构造并验签 admission 日志（20 / 200 / 1000 行）
  const authKey = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  const prng = mulberry32(seed + 404);

  for (const rowCount of [20, 200, 1000]) {
    const chunks: Uint8Array[] = [];
    const origin = await admissionChainOriginHex();
    const boot = await buildAdmissionRow(
      authKey,
      origin,
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: { "dev-boot": 0 },
      },
      { epoch: 1, epochId: null, opId: "op-boot-0001", ts: 1700000000000 }
    );
    let prevSha = await sha256(boot.bytes);
    let offset = boot.bytes.byteLength;
    chunks.push(boot.bytes);

    for (let i = 1; i < rowCount; i++) {
      const deviceId = `dev-${i % 3}`;
      const seq = Math.floor((i - 1) / 3) + 1;
      const built = await buildAdmissionRow(
        authKey,
        prevSha,
        {
          type: "admit",
          deviceId,
          seq,
          commitKey: commitKeyFor(deviceId, seq),
          commitSha256: deterministicHex64(prng),
        },
        {
          epoch: 1,
          epochId: null,
          opId: `op-${String(i).padStart(8, "0")}`,
          ts: 1700000000000 + i * 1000,
        }
      );
      chunks.push(built.bytes);
      offset += built.bytes.byteLength;
      prevSha = await sha256(built.bytes);
    }

    const fullLog = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) {
      fullLog.set(c, pos);
      pos += c.byteLength;
    }

    // warmup
    await verifyAdmissionBytes(fullLog, authKey, {
      expectedEpoch: 1,
      expectedEpochId: null,
    });
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const parsed = await verifyAdmissionBytes(fullLog, authKey, {
        expectedEpoch: 1,
        expectedEpochId: null,
      });
      samples.push(performance.now() - t0);
      if (parsed.length !== rowCount) throw new Error("admission row mismatch");
    }
    scenarios.push(
      makeScenario(`admission.verify_cpu.rows${rowCount}`, "ms", 1, samples, {
        rowCount,
        logBytes: fullLog.byteLength,
        bytesPerRow: Number((fullLog.byteLength / rowCount).toFixed(1)),
      })
    );
  }

  // 8 OSS 真实可达路径计数：bootstrap + readAdmission (full vs getRange)
  {
    const fake = Object.assign(new FakeRemoteStore(), {
      supportsAppendObject: true,
      async bucketVersioning() {
        return "disabled" as const;
      },
    });
    const counted = createCountingRemote(fake);
    const state = await StateStore.open(`m1-oss-adm-${crypto.randomUUID()}`);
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
    const ctx = {
      remote: counted.remote,
      state,
      session: out.session as VaultSession & { protocolVersion: 2 },
    };
    counted.reset();
    await confirmAndBootstrapAdmission(ctx);
    const bootCounts = counted.snapshot();

    counted.reset();
    const rFull = await readAdmission(ctx, { full: true });
    const fullCounts = counted.snapshot();

    counted.reset();
    const rCached = await readAdmission(ctx);
    const cachedCounts = counted.snapshot();

    scenarios.push(
      makeScenario(
        "admission.oss.reachability_counts",
        "requests",
        0,
        [cachedCounts.getRange],
        {
          bootstrap: bootCounts,
          explicitFullRead: { fromFull: rFull.fromFull, ...fullCounts },
          cachedNoGrowthRead: {
            fromFull: rCached.fromFull,
            ...cachedCounts,
            note: "Conditional getRange with If-None-Match strong ETag returns 304 (0 B body, 0 HMAC re-verify)",
          },
        }
      )
    );
  }

  // 9 OSS 0.4.4 移动端 ListObjectsV2 vs 桌面 HEAD 100 次存在性探测对比
  {
    const makeStore = (mobile: boolean) => {
      const wire = createCountingTransport(async (req) => {
        if (req.method === "HEAD") {
          return {
            status: 200,
            headers: {
              etag: '"e1"',
              "content-length": "128",
              "last-modified": "Fri, 01 Jan 2027 00:00:00 GMT",
            },
            arrayBuffer: new ArrayBuffer(0),
          };
        }
        const xml =
          "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>wugan/a</Key><ETag>&quot;e1&quot;</ETag><Size>128</Size><LastModified>2027-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>";
        return {
          status: 200,
          headers: { "content-type": "application/xml" },
          arrayBuffer: utf8(xml).slice().buffer,
        };
      });
      const store = new S3Store(
        {
          provider: "oss",
          endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
          bucket: "bench-bucket",
          region: "oss-cn-hangzhou",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          mobile,
        },
        wire.send
      );
      return { store, wire };
    };

    const m = makeStore(true);
    const d = makeStore(false);
    for (let i = 0; i < 100; i++) {
      await m.store.head("wugan/a");
      await d.store.head("wugan/a");
    }
    const ms = m.wire.snapshot();
    const ds = d.wire.snapshot();
    scenarios.push(
      makeScenario(
        "oss.head_100.mobile_vs_desktop",
        "bytes",
        0,
        [ms.responseBytes],
        {
          probes: 100,
          mobileByMethod: ms.byMethod,
          mobileResponseBytes: ms.responseBytes,
          desktopByMethod: ds.byMethod,
          desktopResponseBytes: ds.responseBytes,
        }
      )
    );
  }
}

async function main() {
  const git = getGitMeta();
  const scenarios: ScenarioResult[] = [];
  await benchTopic1(scenarios);
  await benchTopic2(scenarios);
  await benchTopic3(scenarios);
  await benchTopic4AndOss(scenarios);

  const report: BenchReport = {
    schemaVersion: 1,
    runId: `m1-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    gitSha: git.sha,
    dirty: git.dirty,
    version: getPkgVersion(),
    seed,
    env: {
      node: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      totalMemBytes: os.totalmem(),
      exposeGc: typeof gcFn === "function",
    },
    scenarios,
  };

  const outDir = join(process.cwd(), "bench-results");
  mkdirSync(outDir, { recursive: true });
  const latestPath = join(outDir, "m1-latest.json");
  const datedPath = join(outDir, `${report.runId}.json`);
  const json = JSON.stringify(report, null, 2);
  writeFileSync(latestPath, json, "utf8");
  writeFileSync(datedPath, json, "utf8");

  console.log(
    `M1 benchmark complete: ${scenarios.length} scenarios -> ${latestPath}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
