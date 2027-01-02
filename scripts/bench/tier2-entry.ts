import { normalizeSyncPath } from "../../src/core/path";
import type { BlobRef, ConflictEntry } from "../../src/core/schema";
import { type Bytes, sha256, utf8 } from "../../src/crypto/bytes";
import { StateStore } from "../../src/local/state-store";
import { FakeRemoteStore } from "../../src/remote/fake-store";
import { encodeBytesBase64 } from "../../src/sync/conflicts";
import { Cycle, type CycleDisk } from "../../src/sync/cycle";
import { type Disk, SyncEngine } from "../../src/sync/engine";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "../../src/sync/epoch-join-guard";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../../src/sync/vault-v2";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBytes(len: number, prng: () => number): Bytes {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    const v = (prng() * 0xffffffff) >>> 0;
    out[i] = v & 0xff;
    if (i + 1 < len) out[i + 1] = (v >>> 8) & 0xff;
    if (i + 2 < len) out[i + 2] = (v >>> 16) & 0xff;
    if (i + 3 < len) out[i + 3] = (v >>> 24) & 0xff;
  }
  return out;
}

function hex64(seed: number): string {
  const prng = mulberry32(seed);
  let s = "";
  for (let i = 0; i < 64; i++) s += Math.floor(prng() * 16).toString(16);
  return s;
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  return {
    n: sorted.length,
    min: Number(sorted[0]?.toFixed(2) ?? 0),
    median: Number(pick(0.5).toFixed(2)),
    p95: Number(pick(0.95).toFixed(2)),
    max: Number(sorted[sorted.length - 1]?.toFixed(2) ?? 0),
  };
}

function makeBlobRef(seed: number, plainSize: number): BlobRef {
  return {
    kind: "single",
    blobId: hex64(seed),
    plainSize,
    cipherSize: plainSize + 34,
    plainSha256: hex64(seed + 1),
  };
}

function makeConflictMeta(
  id: string,
  path: string,
  size: number,
  seed: number
): ConflictEntry {
  return {
    id,
    path,
    kind: "rename-target",
    mode: "local-held",
    current: {
      deviceId: "dev-a",
      createdAtMs: 1700000000000 + seed,
      plainSha256: hex64(seed + 1),
      plainSize: size,
    },
    other: {
      blob: makeBlobRef(seed + 100, size),
      deviceId: "dev-b",
      seq: 1,
      createdAtMs: 1700000000000 + seed + 1,
      plainSha256: hex64(seed + 101),
      plainSize: size,
    },
    detectedAtMs: 1700000000000 + seed + 2,
  };
}

function createLongTaskTracker() {
  const supported =
    typeof PerformanceObserver !== "undefined" &&
    Array.isArray(PerformanceObserver.supportedEntryTypes) &&
    PerformanceObserver.supportedEntryTypes.includes("longtask");
  let entries: { duration: number; startTime: number; name: string }[] = [];
  let observer: PerformanceObserver | undefined;
  if (supported) {
    observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        entries.push({
          duration: Number(e.duration.toFixed(2)),
          startTime: Number(e.startTime.toFixed(2)),
          name: e.name,
        });
      }
    });
    observer.observe({ entryTypes: ["longtask"] });
  }
  const flush = () => {
    if (!observer) return;
    for (const e of observer.takeRecords()) {
      entries.push({
        duration: Number(e.duration.toFixed(2)),
        startTime: Number(e.startTime.toFixed(2)),
        name: e.name,
      });
    }
  };
  return {
    supported,
    reset() {
      flush();
      entries = [];
    },
    snapshot() {
      flush();
      const durations = entries.map((e) => e.duration);
      const max = durations.length ? Math.max(...durations) : 0;
      const total = durations.reduce((a, b) => a + b, 0);
      return {
        supported,
        count: entries.length,
        maxMs: Number(max.toFixed(2)),
        totalMs: Number(total.toFixed(2)),
        over50ms: entries.filter((e) => e.duration >= 50).length,
      };
    },
    disconnect() {
      observer?.disconnect();
    },
  };
}

function instrumentIdbReads() {
  const origGet = IDBObjectStore.prototype.get;
  const origGetAll = IDBObjectStore.prototype.getAll;
  const origOpenCursor = IDBObjectStore.prototype.openCursor;
  const origOpenKeyCursor = IDBObjectStore.prototype.openKeyCursor;
  const stats = {
    getKeys: [] as string[],
    getAllCount: 0,
    openCursorCount: 0,
    openKeyCursorCount: 0,
    conflictBytesHits: 0,
    retainedBytesHits: 0,
  };
  const checkKey = (key: unknown) => {
    const s = String(key ?? "");
    if (s.startsWith("conflict-bytes:")) stats.conflictBytesHits += 1;
    if (s.startsWith("retained-bytes:")) stats.retainedBytesHits += 1;
  };
  IDBObjectStore.prototype.get = function (query) {
    checkKey(query);
    if (typeof query === "string" || typeof query === "number")
      stats.getKeys.push(String(query));
    return origGet.call(this, query);
  };
  IDBObjectStore.prototype.getAll = function (...args) {
    stats.getAllCount += 1;
    const range = args[0];
    if (range instanceof IDBKeyRange) {
      checkKey(range.lower);
      checkKey(range.upper);
    }
    return origGetAll.apply(
      this,
      args as [IDBValidKey | IDBKeyRange | null | undefined, number | undefined]
    );
  };
  IDBObjectStore.prototype.openCursor = function (...args) {
    stats.openCursorCount += 1;
    const range = args[0];
    if (range instanceof IDBKeyRange) {
      checkKey(range.lower);
      checkKey(range.upper);
    }
    return origOpenCursor.apply(
      this,
      args as [
        IDBValidKey | IDBKeyRange | null | undefined,
        IDBCursorDirection | undefined,
      ]
    );
  };
  IDBObjectStore.prototype.openKeyCursor = function (...args) {
    stats.openKeyCursorCount += 1;
    const range = args[0];
    if (range instanceof IDBKeyRange) {
      checkKey(range.lower);
      checkKey(range.upper);
    }
    return origOpenKeyCursor.apply(
      this,
      args as [
        IDBValidKey | IDBKeyRange | null | undefined,
        IDBCursorDirection | undefined,
      ]
    );
  };
  return {
    snapshot: () => ({
      ...stats,
      getKeysCount: stats.getKeys.length,
      getKeys: undefined,
    }),
    restore() {
      IDBObjectStore.prototype.get = origGet;
      IDBObjectStore.prototype.getAll = origGetAll;
      IDBObjectStore.prototype.openCursor = origOpenCursor;
      IDBObjectStore.prototype.openKeyCursor = origOpenKeyCursor;
    },
  };
}

function getHeapUsedBytes(): number | null {
  const perf = performance as unknown as {
    memory?: { usedJSHeapSize?: number };
  };
  return typeof perf.memory?.usedJSHeapSize === "number"
    ? perf.memory.usedJSHeapSize
    : null;
}

async function yieldFrame() {
  await new Promise((r) => setTimeout(r, 30));
}

async function deleteDb(name: string) {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

async function runMemoryDiskBench(fileCount: number) {
  const remote = new FakeRemoteStore();
  remote.supportsPutIfMatch = true;
  const prng = mulberry32(9900 + fileCount);
  const mkFiles = () => {
    const map = new Map<string, { data: Bytes; mtimeMs: number }>();
    for (let i = 0; i < fileCount; i++) {
      const folder = `dir-${String(Math.floor(i / 50)).padStart(3, "0")}`;
      const p = normalizeSyncPath(
        `${folder}/note-${String(i).padStart(5, "0")}.md`
      ).path;
      map.set(p, {
        data: utf8(`# Note ${i}\nbody`),
        mtimeMs: 1700000000000 + i,
      });
    }
    return map;
  };
  const makeCountingDisk = (
    files: Map<string, { data: Bytes; mtimeMs: number }>
  ) => {
    let listCalls = 0;
    let listMs = 0;
    let lastListedCount = 0;
    const disk: Disk & CycleDisk = {
      list() {
        const t0 = performance.now();
        const out = [...files.entries()].map(([path, v]) => ({
          path,
          size: v.data.byteLength,
          mtimeMs: v.mtimeMs,
        }));
        listMs += performance.now() - t0;
        listCalls += 1;
        lastListedCount = out.length;
        return out;
      },
      async read(path) {
        const item = files.get(path);
        return item
          ? { data: new Uint8Array(item.data), mtimeMs: item.mtimeMs }
          : null;
      },
      async apply(op, content) {
        if (op.kind === "put") {
          files.set(op.path, {
            data: content ? new Uint8Array(content) : new Uint8Array(0),
            mtimeMs: op.mtimeMs,
          });
        } else if (op.kind === "delete") {
          files.delete(op.path);
        } else if (op.kind === "rename") {
          const item = files.get(op.from);
          if (item) {
            files.delete(op.from);
            files.set(op.to, { ...item, mtimeMs: op.mtimeMs });
          }
        }
      },
      async size(path) {
        const item = files.get(path);
        return item ? item.data.byteLength : null;
      },
      ignored: () => false,
      exceedsLimit: () => false,
    };
    return {
      disk,
      reset() {
        listCalls = 0;
        listMs = 0;
      },
      stats() {
        return {
          listCalls,
          listMs: Number(listMs.toFixed(2)),
          lastListedCount,
        };
      },
    };
  };

  const idA = `tier2-cyc-a-${fileCount}-${crypto.randomUUID()}`;
  const idB = `tier2-cyc-b-${fileCount}-${crypto.randomUUID()}`;
  const stA = await StateStore.open(idA);
  const stB = await StateStore.open(idB);
  const draft = await prepareVaultV2Draft({
    state: stA,
    password: "tier2-pw",
  });
  const created = await commitPreparedVaultV2({
    remote,
    state: stA,
    password: "tier2-pw",
  });
  const sessionA = created.session;
  const unlockedB = await unlockVaultV2({
    remote,
    state: stB,
    password: "tier2-pw",
    secretKeyText: draft.draft.secretKeyEncoded,
  });
  const sessionB = unlockedB.session;
  const filesA = mkFiles();
  const filesB = new Map<string, { data: Bytes; mtimeMs: number }>();
  for (const [k, v] of filesA) {
    filesB.set(k, { data: new Uint8Array(v.data), mtimeMs: v.mtimeMs });
  }
  const cdA = makeCountingDisk(filesA);
  const cdB = makeCountingDisk(filesB);
  // 1 预置已对齐的 files 元数据，跳过首次全量上传，聚焦稳态与 report.commits > 0 增量拉取
  const seedRows = await Promise.all(
    [...filesA.entries()].map(async ([path, v], i) => {
      const sha = await sha256(v.data);
      return {
        path,
        mtimeMs: v.mtimeMs,
        blob: {
          kind: "single" as const,
          blobId: sha,
          plainSize: v.data.byteLength,
          cipherSize: v.data.byteLength + 34,
          plainSha256: sha,
        },
        lastCommit: {
          deviceId: "seed",
          seq: 0,
          createdAtMs: 1700000000000 + i,
        },
      };
    })
  );
  await stA.commit({ files: seedRows });
  await stB.commit({ files: seedRows });
  const engA = await SyncEngine.open(remote, stA, sessionA, cdA.disk, false);
  const engB = await SyncEngine.open(remote, stB, sessionB, cdB.disk, false);
  const cycA = new Cycle(engA, cdA.disk);

  // 2 首次空对齐（initial=true, report.commits=0）
  await cycA.run();

  // 3 稳态无远端提交（initial=false, report.commits=0）
  cdA.reset();
  const tIdle = performance.now();
  await cycA.run();
  const idleMs = Number((performance.now() - tIdle).toFixed(2));
  const idleStats = cdA.stats();

  // 4 远端 B 推送 1 次小提交后，A 执行 Cycle.run()（initial=false, report.commits=1）
  const changedPath = [...filesB.keys()][Math.floor(prng() * fileCount)];
  const newData = utf8(`# Updated from B\n${Date.now()}`);
  const newMtime = Date.now() + 1000;
  filesB.set(changedPath, {
    data: newData,
    mtimeMs: newMtime,
  });
  await engB.push(changedPath, newData, newMtime);

  cdA.reset();
  const tPull = performance.now();
  const pullSummary = await cycA.run();
  const pullMs = Number((performance.now() - tPull).toFixed(2));
  const pullStats = cdA.stats();
  const listRatio =
    pullMs > 0 ? Number((pullStats.listMs / pullMs).toFixed(3)) : 0;

  stA.close();
  stB.close();
  await deleteDb(`wugan-sync-${idA}`);
  await deleteDb(`wugan-sync-${idB}`);

  return {
    fileCount,
    idle: {
      totalMs: idleMs,
      ...idleStats,
    },
    with1RemoteCommit: {
      totalMs: pullMs,
      pulled: pullSummary.pulled,
      ...pullStats,
      diskListRatioOfCycle: listRatio,
    },
  };
}

export async function runTier2Bench() {
  const lt = createLongTaskTracker();
  const prng = mulberry32(20270102);

  // A. 环境变量
  const app = (
    window as unknown as {
      app?: { appId?: string; vault?: { getName?: () => string } };
    }
  ).app;
  const versions =
    typeof process !== "undefined" && process?.versions
      ? {
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
        }
      : { electron: null, chrome: null, node: null };
  const env = {
    userAgent: navigator.userAgent,
    versions,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    deviceMemoryGb:
      (navigator as unknown as { deviceMemory?: number }).deviceMemory ?? null,
    platform: navigator.platform,
    longTaskObserverSupported: lt.supported,
    hasPerfMemory: getHeapUsedBytes() !== null,
  };

  // B. 10k files + 50x256KiB conflicts + 20x256KiB retained open() & 10-file commit
  const dbId = `tier2-10k-${crypto.randomUUID()}`;
  const seedStore = await StateStore.open(dbId);
  for (let start = 0; start < 10_000; start += 1000) {
    const batch = [];
    for (let i = start; i < start + 1000; i++) {
      const folder = `notes/${String(Math.floor(i / 100)).padStart(2, "0")}`;
      const p = normalizeSyncPath(
        `${folder}/doc-${String(i).padStart(5, "0")}.md`
      ).path;
      batch.push({
        path: p,
        mtimeMs: 1700000000000 + i,
        blob: makeBlobRef(i * 10 + 1, 2048 + (i % 512)),
        lastCommit: {
          deviceId: "dev-a",
          seq: i,
          createdAtMs: 1700000000000 + i,
        },
      });
    }
    await seedStore.commit({ files: batch });
  }
  const conflictMetas: ConflictEntry[] = [];
  const conflictInline: Record<string, { current: Bytes }> = {};
  for (let i = 0; i < 50; i++) {
    const id = `c-t2-${i}`;
    conflictMetas.push(
      makeConflictMeta(id, `bins/conf-${i}.bin`, 256 * 1024, i * 17 + 3)
    );
    conflictInline[id] = { current: makeBytes(256 * 1024, prng) };
  }
  await seedStore.commit({
    conflicts: conflictMetas,
    conflictInlineBytes: conflictInline,
  });
  const retainedSeed: RetainedUnrecoveredRecord[] = [];
  for (let i = 0; i < 20; i++) {
    retainedSeed.push({
      path: `bins/ret-${i}.bin`,
      txId: `tx-t2-${i}`,
      recordedAtMs: 1700000000000 + i,
      rawEntries: [`{"path":"bins/ret-${i}.bin","i":${i}}`],
      inlineBytesBase64: encodeBytesBase64(makeBytes(256 * 1024, prng)),
      unrecovered: false,
    });
  }
  await seedStore.commit({
    metaPut: { [RETAINED_UNRECOVERED_META_KEY]: retainedSeed },
  });
  seedStore.close();
  await yieldFrame();

  // Verify zero sidecar reads on open()
  const probe = instrumentIdbReads();
  lt.reset();
  const openSamples: number[] = [];
  let lastOpenStore: StateStore | undefined;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const st = await StateStore.open(dbId);
    openSamples.push(performance.now() - t0);
    if (i === 4) lastOpenStore = st;
    else st.close();
  }
  await yieldFrame();
  const openLongTasks = lt.snapshot();
  const openProbe = probe.snapshot();
  probe.restore();

  // 10-file commit at 10k + 50 conflicts + 20 retained
  lt.reset();
  const commitSamples: number[] = [];
  if (lastOpenStore) {
    for (let r = 0; r < 7; r++) {
      const batch = Array.from({ length: 10 }, (_, j) => ({
        path: `notes/hot/r${r}-f${j}.md`,
        mtimeMs: Date.now() + r * 10 + j,
        blob: makeBlobRef(900000 + r * 100 + j, 4096),
        lastCommit: {
          deviceId: "dev-a",
          seq: 10000 + r * 10 + j,
          createdAtMs: Date.now(),
        },
      }));
      const t0 = performance.now();
      await lastOpenStore.commit({ files: batch });
      commitSamples.push(performance.now() - t0);
    }
  }
  await yieldFrame();
  const commitLongTasks = lt.snapshot();
  const openSummary = {
    rowsCount: lastOpenStore?.files.size ?? 0,
    conflictsCount: lastOpenStore?.conflicts.size ?? 0,
    retainedCount: lastOpenStore?.getRetainedUnrecovered().length ?? 0,
    openMs: summarize(openSamples),
    longTasks: openLongTasks,
    idbProbe: openProbe,
    commit10Ms: summarize(commitSamples),
    commit10LongTasks: commitLongTasks,
  };
  lastOpenStore?.close();
  await deleteDb(`wugan-sync-${dbId}`);

  // C. Large binary conflict lazy read & memory delta (20 x 1 MiB + 1 x 4 MiB)
  const memDbId = `tier2-mem-${crypto.randomUUID()}`;
  const memSeed = await StateStore.open(memDbId);
  const bigMetas: ConflictEntry[] = [];
  const bigInline: Record<string, { current: Bytes }> = {};
  for (let i = 0; i < 20; i++) {
    const id = `big-1m-${i}`;
    bigMetas.push(
      makeConflictMeta(id, `big/m-${i}.bin`, 1024 * 1024, 5000 + i)
    );
    bigInline[id] = { current: makeBytes(1024 * 1024, prng) };
  }
  bigMetas.push(
    makeConflictMeta("big-4m", "big/four.bin", 4 * 1024 * 1024, 6000)
  );
  bigInline["big-4m"] = { current: makeBytes(4 * 1024 * 1024, prng) };
  await memSeed.commit({ conflicts: bigMetas, conflictInlineBytes: bigInline });
  memSeed.close();
  await yieldFrame();

  lt.reset();
  const heapBeforeOpen = getHeapUsedBytes();
  const tBigOpen = performance.now();
  const memStore = await StateStore.open(memDbId);
  const bigOpenMs = Number((performance.now() - tBigOpen).toFixed(2));
  await yieldFrame();
  const heapAfterOpen = getHeapUsedBytes();
  const bigOpenLongTasks = lt.snapshot();

  lt.reset();
  const read4mSamples: number[] = [];
  let read4mLen = 0;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const got = await memStore.readConflictVersionBytes("big-4m", "current");
    read4mSamples.push(performance.now() - t0);
    read4mLen = got?.byteLength ?? 0;
  }
  await yieldFrame();
  const heapAfterRead4m = getHeapUsedBytes();
  const read4mLongTasks = lt.snapshot();

  // Reference: synchronous base64 encode of the same 4 MiB in real Chromium V8
  const fourMb = makeBytes(4 * 1024 * 1024, prng);
  lt.reset();
  const tB64 = performance.now();
  const b64Len = encodeBytesBase64(fourMb).length;
  const b64Ms = Number((performance.now() - tB64).toFixed(2));
  await yieldFrame();
  const b64LongTasks = lt.snapshot();

  memStore.close();
  await deleteDb(`wugan-sync-${memDbId}`);

  // D. Cycle.run() secondary disk.list() ratio at N=1,000 and N=10,000
  const cycle1k = await runMemoryDiskBench(1000);
  const cycle10k = await runMemoryDiskBench(10_000);

  lt.disconnect();
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    vaultAppId: app?.appId ?? null,
    env,
    open10k: openSummary,
    largeBinaryConflict: {
      seededTotalBytes: 24 * 1024 * 1024,
      openMs: bigOpenMs,
      openLongTasks: bigOpenLongTasks,
      heapBeforeOpen,
      heapAfterOpen,
      heapDeltaOnOpenBytes:
        heapBeforeOpen !== null && heapAfterOpen !== null
          ? heapAfterOpen - heapBeforeOpen
          : null,
      read4mBytes: read4mLen,
      read4mMs: summarize(read4mSamples),
      read4mLongTasks,
      heapAfterRead4m,
      legacyBase64Ref4mMs: b64Ms,
      legacyBase64Ref4mLen: b64Len,
      legacyBase64Ref4mLongTasks: b64LongTasks,
    },
    cycleDiskList: {
      n1k: cycle1k,
      n10k: cycle10k,
    },
  };
}
