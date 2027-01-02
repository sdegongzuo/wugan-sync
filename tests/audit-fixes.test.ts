import { beforeAll, expect, test, vi } from "vitest";
import { createFileDraft, packFile } from "../src/crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import type { Transport } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";
import {
  canConcatConflict,
  isStructuredTextPath,
  loadConflict,
  resolveConflict,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import { deletedHistory, pathHistory, readVersion } from "../src/sync/history";
import { blobKey, commitKey } from "../src/sync/protocol";
import { Scheduler } from "../src/sync/scheduler";
import { catchup, createSnapshot } from "../src/sync/snapshot-manager";
import {
  DEFAULT_EXPORT_CONFIG_DIR,
  exportConfigPath,
  exportPath,
  exportToSink,
  restoreFiles,
} from "../tools/export";
import {
  createEnvelopeKeysOnly,
  createV2VaultSnapshot,
} from "./helpers/v2-fixture";

function memDisk(files: Map<string, { data: Bytes; mtimeMs: number }>): Disk & {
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
      memDisk(new Map())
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

test("structured text conflicts forbid concat in predicate and backend while markdown allows it", async () => {
  for (const path of [
    "a.json",
    "board.canvas",
    "cfg.yaml",
    "cfg.yml",
    "a.toml",
    "a.xml",
    "icon.svg",
    "view.base",
  ]) {
    expect(isStructuredTextPath(path)).toBe(true);
  }
  for (const path of ["note.md", "readme.txt"]) {
    expect(isStructuredTextPath(path)).toBe(false);
  }

  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map<string, { data: Bytes; mtimeMs: number }>();
  const filesB = new Map<string, { data: Bytes; mtimeMs: number }>();
  const stateA = await StateStore.open(`audit-conf-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`audit-conf-b-${crypto.randomUUID()}`);
  try {
    const a = await SyncEngine.open(remote, stateA, session, memDisk(filesA));
    const b = await SyncEngine.open(remote, stateB, session, memDisk(filesB));

    // Seed shared base for structured files and markdown
    for (const [path, base] of [
      ["cfg.json", '{"v":0}'],
      ["board.canvas", '{"nodes":[]}'],
      ["meta.yaml", "k: 0"],
      ["note.md", "base"],
    ] as const) {
      filesA.set(path, { data: utf8(base), mtimeMs: 1 });
      await a.push(path, utf8(base), 1);
    }
    await b.pull();

    // Concurrent edits from A and B
    for (const [path, va, vb] of [
      ["cfg.json", '{"v":1}', '{"v":2}'],
      ["board.canvas", '{"nodes":[{"id":"1"}]}', '{"nodes":[{"id":"2"}]}'],
      ["meta.yaml", "k: 1", "k: 2"],
      ["note.md", "alpha", "beta"],
    ] as const) {
      filesA.set(path, { data: utf8(va), mtimeMs: 10 });
      await a.push(path, utf8(va), 10);
      filesB.set(path, { data: utf8(vb), mtimeMs: 20 });
      await b.push(path, utf8(vb), 20);
    }
    await a.pull();

    const byPath = new Map(
      stateA.getConflicts().map((entry) => [entry.path, entry])
    );
    for (const path of ["cfg.json", "board.canvas", "meta.yaml"]) {
      const entry = byPath.get(path);
      if (!entry) throw new Error(`missing conflict for ${path}`);
      const loaded = await loadConflict(a, entry);
      expect(loaded.isText).toBe(true);
      expect(loaded.canConcat).toBe(false);
      expect(canConcatConflict(loaded)).toBe(false);
      await expect(
        resolveConflict(a, entry.id, { kind: "concat" })
      ).rejects.toThrow("结构化文件不支持上下拼接");
    }

    const mdEntry = byPath.get("note.md");
    if (!mdEntry) throw new Error("missing conflict for note.md");
    const mdLoaded = await loadConflict(a, mdEntry);
    expect(mdLoaded.canConcat).toBe(true);
    await resolveConflict(a, mdEntry.id, { kind: "concat" });
    const mergedFile = filesA.get("note.md");
    if (!mergedFile) throw new Error("missing merged note.md");
    const mergedText = decode(mergedFile.data);
    expect(mergedText).toContain("alpha");
    expect(mergedText).toContain("beta");
  } finally {
    stateA.close();
    stateB.close();
  }
});

let v2AuditSnap: Awaited<ReturnType<typeof createV2VaultSnapshot>>;
beforeAll(async () => {
  v2AuditSnap = await createV2VaultSnapshot({ password: "pw" });
}, 30_000);

test("export handles synced .obsidian configs safely with skip reporting and isolated export", async () => {
  expect(() => exportPath(".obsidian/app.json")).toThrow();
  expect(() => exportConfigPath("../evil.json")).toThrow();
  expect(() => exportConfigPath("notes/a.md")).toThrow();
  expect(exportConfigPath(".obsidian/plugins/foo/data.json")).toBe(
    `${DEFAULT_EXPORT_CONFIG_DIR}/plugins/foo/data.json`
  );

  const cloned = await v2AuditSnap.clone(`audit-exp-${crypto.randomUUID()}`);
  const remote = cloned.remote;
  const state = cloned.state;
  const exportOpts = { secretKeyText: cloned.secretKeyEncoded };
  try {
    const engine = await SyncEngine.open(remote, state, cloned.session, {
      ignored: () => false,
      async apply() {},
    });
    await engine.push("note.md", utf8("hello"), 1000);
    await engine.push(
      ".obsidian/plugins/foo/data.json",
      utf8('{"token":"x"}'),
      2000
    );

    const written = new Map<string, Bytes>();
    const skippedSummary = await exportToSink(
      remote,
      "pw",
      {
        async write(path, data) {
          written.set(path, data);
        },
        async rename(from, to) {
          const d = written.get(from);
          if (d) {
            written.set(to, d);
            written.delete(from);
          }
        },
        async remove(path) {
          written.delete(path);
        },
      },
      exportOpts
    );
    expect([...written.keys()]).toEqual(["note.md"]);
    expect(skippedSummary.exportedCount).toBe(1);
    expect(skippedSummary.exportedConfigCount).toBe(0);
    expect(skippedSummary.skippedConfigCount).toBe(1);
    expect(skippedSummary.skippedConfigPaths).toEqual([
      ".obsidian/plugins/foo/data.json",
    ]);

    const withCfg = await restoreFiles(remote, "pw", {
      ...exportOpts,
      includeConfig: true,
    });
    expect(withCfg.has(".obsidian/plugins/foo/data.json")).toBe(false);
    const exportedCfg = withCfg.get(
      `${DEFAULT_EXPORT_CONFIG_DIR}/plugins/foo/data.json`
    );
    const exportedNote = withCfg.get("note.md");
    if (!exportedCfg || !exportedNote) throw new Error("missing exported file");
    expect(decode(exportedCfg.data)).toBe('{"token":"x"}');
    expect(decode(exportedNote.data)).toBe("hello");

    // Collision between normal note under configDir and --include-config must fail
    await engine.push(
      `${DEFAULT_EXPORT_CONFIG_DIR}/plugins/foo/data.json`,
      utf8("collision"),
      3000
    );
    await expect(
      restoreFiles(remote, "pw", { ...exportOpts, includeConfig: true })
    ).rejects.toThrow("collision");
  } finally {
    state.close();
  }
});

test("scheduler.now(hooks) during active task or run waits until replay settles", async () => {
  const state = await StateStore.open(`audit-sched-${crypto.randomUUID()}`);
  let sched: Scheduler | undefined;
  try {
    let runCount = 0;
    let releaseTask!: () => void;
    let releaseReplay!: () => void;
    let markReplayEntered!: () => void;
    const replayEntered = new Promise<void>((r) => {
      markReplayEntered = r;
    });
    let markTaskEntered!: () => void;
    const taskEntered = new Promise<void>((r) => {
      markTaskEntered = r;
    });
    const scheduler = new Scheduler(
      `audit-sched-${crypto.randomUUID()}`,
      state,
      async () => {
        runCount++;
        markReplayEntered();
        await new Promise<void>((r) => {
          releaseReplay = r;
        });
        return { pushed: 1, pulled: 0 };
      },
      () => false
    );
    sched = scheduler;

    const taskPromise = scheduler.task(async () => {
      markTaskEntered();
      await new Promise<void>((r) => {
        releaseTask = r;
      });
    });
    await taskEntered;

    let manualSucceeded = false;
    let manualPromiseSettled = false;
    const manualPromise = scheduler
      .now({
        manual: true,
        onSuccess: () => {
          manualSucceeded = true;
        },
      })
      .then(() => {
        manualPromiseSettled = true;
      });

    // Finish background task; manual replay starts but hasn't finished yet
    releaseTask();
    await taskPromise;
    await replayEntered;
    expect(runCount).toBe(1);
    expect(manualSucceeded).toBe(false);
    expect(manualPromiseSettled).toBe(false);

    // Finish replay; only now should hooks fire and promise settle
    releaseReplay();
    await manualPromise;
    expect(manualSucceeded).toBe(true);
    expect(manualPromiseSettled).toBe(true);

    // Verify stop() resolves pending replay waiters cleanly
    let markSecondRun!: () => void;
    const secondRunEntered = new Promise<void>((r) => {
      markSecondRun = r;
    });
    const scheduler2 = new Scheduler(
      `audit-sched2-${crypto.randomUUID()}`,
      state,
      async (signal) => {
        markSecondRun();
        await new Promise<void>((r) => {
          signal.addEventListener("abort", () => r(), { once: true });
        });
      },
      () => false
    );
    const active = scheduler2.now();
    await secondRunEntered;
    const waiting = scheduler2.now({ manual: true });
    await scheduler2.stop();
    await Promise.all([active, waiting]);
  } finally {
    await sched?.stop();
    state.close();
  }
});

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
      memDisk(new Map())
    );
    const b = await SyncEngine.open(
      remote,
      stateB,
      session,
      memDisk(new Map())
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

test("cycle reads changed file once and StateStore foldPath index stays consistent", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const files = new Map<string, { data: Bytes; mtimeMs: number }>([
    ["once.md", { data: utf8("single read payload"), mtimeMs: 1234 }],
  ]);
  const disk = memDisk(files);
  const readSpy = vi.spyOn(disk, "read");
  const state = await StateStore.open(`audit-opt-${crypto.randomUUID()}`);
  try {
    const engine = await SyncEngine.open(remote, state, session, disk);
    const cycle = new Cycle(engine, disk);
    cycle.notify("once.md");
    await cycle.run(new AbortController().signal);
    const onceReads = readSpy.mock.calls.filter((c) => c[0] === "once.md");
    expect(onceReads).toHaveLength(1);

    // createFileDraft/packFile accept verified hash and still reject stale draft
    const payload = utf8("verify me");
    const hash = await sha256(payload);
    const draft = await createFileDraft(payload, hash);
    expect(draft.plainSha256).toBe(hash);
    await expect(
      packFile(
        keys,
        meta.vaultId,
        payload,
        draft,
        async () => {},
        4,
        undefined,
        "0".repeat(64)
      )
    ).rejects.toThrow("Stale file draft");

    // foldPath index handles collisions and deletes cleanly
    const onceRow = engine.state.files.get("once.md");
    if (!onceRow) throw new Error("missing once.md row");
    const blob = onceRow.blob;
    await state.commit({
      files: [
        {
          path: "Note.md",
          mtimeMs: 1,
          blob,
          lastCommit: { deviceId: "d", seq: 1 },
        },
        {
          path: "note.md",
          mtimeMs: 2,
          blob,
          lastCommit: { deviceId: "d", seq: 2 },
        },
      ],
    });
    expect(state.findByFoldPath("NOTE.md")?.path).toBeDefined();
    await state.commit({ removeFiles: ["Note.md"] });
    expect(state.findByFoldPath("NOTE.md")?.path).toBe("note.md");
    await state.commit({ removeFiles: ["note.md"] });
    expect(state.findByFoldPath("NOTE.md")).toBeUndefined();
    await state.commit({
      files: [
        {
          path: "After.md",
          mtimeMs: 3,
          blob,
          lastCommit: { deviceId: "d", seq: 3 },
        },
      ],
    });
    expect(state.findByFoldPath("after.md")?.path).toBe("After.md");
    await state.commit({ replaceFiles: true, files: [] });
    expect(state.findByFoldPath("after.md")).toBeUndefined();
  } finally {
    state.close();
  }
});

test("WebDavStore enforces chunk lane concurrency and handles abort while queued", async () => {
  const mkStore = (mobile: boolean, handler: Transport) =>
    new WebDavStore(
      {
        endpoint: "https://dav.test/files/",
        root: "vault",
        accessKeyId: "u",
        secretAccessKey: "p",
        mobile,
      },
      handler
    );

  const checkLimit = async (mobile: boolean, expectedMax: number) => {
    let activePuts = 0;
    let peakPuts = 0;
    const remote = mkStore(mobile, async (req) => {
      if (req.method === "PUT") {
        activePuts++;
        peakPuts = Math.max(peakPuts, activePuts);
        await new Promise((r) => setTimeout(r, 15));
        activePuts--;
        const headers: Record<string, string> = { etag: '"e"' };
        return { status: 201, headers, arrayBuffer: new ArrayBuffer(0) };
      }
      const headers: Record<string, string> = {
        etag: '"e"',
        "content-length": "4",
        "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
      };
      return {
        status: 200,
        headers,
        arrayBuffer: new ArrayBuffer(0),
      };
    });
    const body = utf8("1234").buffer;
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        remote.put(`wugan/blobs/${i}`, body, "application/octet-stream", {
          chunk: true,
        })
      )
    );
    expect(peakPuts).toBeLessThanOrEqual(expectedMax);
    expect(peakPuts).toBeGreaterThan(1);
  };

  await checkLimit(true, 2);
  await checkLimit(false, 4);

  // Abort while queued behind mobile chunk lane
  const waiters: Array<() => void> = [];
  const abortRemote = mkStore(true, async (req) => {
    if (req.method === "PUT") {
      await new Promise<void>((r) => waiters.push(r));
      const headers: Record<string, string> = { etag: '"e"' };
      return { status: 201, headers, arrayBuffer: new ArrayBuffer(0) };
    }
    const headers: Record<string, string> = {
      etag: '"e"',
      "content-length": "4",
      "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
    };
    return {
      status: 200,
      headers,
      arrayBuffer: new ArrayBuffer(0),
    };
  });
  const body = utf8("1234").buffer;
  const p1 = abortRemote.put(
    "wugan/blobs/1",
    body,
    "application/octet-stream",
    { chunk: true }
  );
  const p2 = abortRemote.put(
    "wugan/blobs/2",
    body,
    "application/octet-stream",
    { chunk: true }
  );
  const ac = new AbortController();
  const p3 = abortRemote.put(
    "wugan/blobs/3",
    body,
    "application/octet-stream",
    {
      chunk: true,
      signal: ac.signal,
    }
  );
  ac.abort();
  await expect(p3).rejects.toMatchObject({ name: "AbortError" });
  while (waiters.length) waiters.shift()?.();
  await Promise.all([p1, p2]);
});
