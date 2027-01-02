import { describe, expect, test } from "vitest";
import {
  deriveAttachmentStatus,
  emptyAttachmentState,
  isAttachmentFilePinned,
  resolveCloudAttachmentLink,
} from "../src/core/attachments";
import { CHUNK_SIZE } from "../src/core/schema";
import { createScopePolicy } from "../src/core/scope";
import { sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  buildAttachmentOverview,
  downloadAttachment,
  evictAttachment,
  evictFolder,
  pinAttachment,
  pinFolder,
} from "../src/sync/attachments";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { composeDiagnostics } from "../src/ui/diagnostics";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

function makeDevice(
  name: string,
  remote: FakeRemoteStore,
  session: {
    keys: Awaited<ReturnType<typeof createEnvelopeKeysOnly>>;
    vaultId: string;
  },
  options: { mobile?: boolean; mobileMaxAttachmentMb?: number } = {}
) {
  let policy = createScopePolicy({
    mobile: options.mobile,
    mobileMaxAttachmentMb: options.mobileMaxAttachmentMb ?? 5,
  });
  const files = new Map<
    string,
    { data: Uint8Array<ArrayBuffer>; mtimeMs: number }
  >();
  let state!: StateStore;
  const disk = {
    list: () =>
      [...files]
        .filter(([p]) => !policy.ignored(p))
        .map(([path, entry]) => ({
          path,
          size: entry.data.length,
          mtimeMs: entry.mtimeMs,
        })),
    async read(path: string) {
      const entry = files.get(path);
      return entry ? { data: entry.data, mtimeMs: entry.mtimeMs } : null;
    },
    size: (path: string) => files.get(path)?.data.length ?? null,
    ignored: (path: string) => policy.ignored(path),
    exceedsLimit: (size: number, path = "") => {
      if (path && isAttachmentFilePinned(state.getAttachmentStateSync(), path))
        return policy.exceedsDesktopLimit(size);
      return policy.exceedsLimit(size, path);
    },
    async apply(
      op: Parameters<SyncEngine["disk"]["apply"]>[0],
      data?: Uint8Array<ArrayBuffer>,
      expected?: string | null
    ) {
      if (op.kind === "rename") {
        const entry = files.get(op.from);
        if (!entry) throw new Error("Missing rename source");
        files.delete(op.from);
        files.set(op.to, entry);
        return;
      }
      const existing = files.get(op.path);
      const digest = existing ? await sha256(existing.data) : null;
      if (expected !== undefined && expected !== digest)
        throw new Error("Local file changed");
      if (op.kind === "delete") files.delete(op.path);
      else if (data) files.set(op.path, { data, mtimeMs: op.mtimeMs });
    },
  };
  return (async () => {
    state = await StateStore.open(name);
    const engine = await SyncEngine.open(
      remote,
      state,
      session,
      disk,
      !!options.mobile
    );
    const cycle = new Cycle(engine, disk);
    return {
      state,
      engine,
      cycle,
      disk,
      files,
      setPolicy(next: ReturnType<typeof createScopePolicy>) {
        policy = next;
      },
      run: () => cycle.run(new AbortController().signal),
    };
  })();
}

function makeLargeBytes(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i += 4097) buf[i] = (seed + i) & 0xff;
  return buf;
}

describe("pure attachment helpers", () => {
  test("deriveAttachmentStatus distinguishes synced, not-downloaded, evicted, pinned, and deleted", () => {
    const empty = emptyAttachmentState();
    const dummyHash = "a".repeat(64);
    expect(
      deriveAttachmentStatus({
        path: "a.pdf",
        localExists: true,
        tracked: true,
        state: empty,
      })
    ).toBe("synced");
    expect(
      deriveAttachmentStatus({
        path: "a.pdf",
        localExists: true,
        tracked: true,
        state: { ...empty, pinnedFiles: ["a.pdf"] },
      })
    ).toBe("pinned");
    expect(
      deriveAttachmentStatus({
        path: "a.pdf",
        localExists: false,
        tracked: true,
        state: {
          ...empty,
          entries: {
            "a.pdf": {
              status: "cloud-only",
              plainSha256: dummyHash,
              plainSize: 100,
              updatedAtMs: 1,
            },
          },
        },
      })
    ).toBe("not-downloaded");
    expect(
      deriveAttachmentStatus({
        path: "a.pdf",
        localExists: false,
        tracked: true,
        state: {
          ...empty,
          entries: {
            "a.pdf": {
              status: "evicted",
              plainSha256: dummyHash,
              plainSize: 100,
              updatedAtMs: 1,
            },
          },
        },
      })
    ).toBe("evicted");
    expect(
      deriveAttachmentStatus({
        path: "a.pdf",
        localExists: false,
        tracked: true,
        state: empty,
      })
    ).toBe("deleted");
  });

  test("resolveCloudAttachmentLink handles bare names, aliases, subpaths, and same-folder preference", () => {
    const files = ["附件/项目资料.pdf", "docs/报告.pdf", "notes/sub/报告.pdf"];
    expect(
      resolveCloudAttachmentLink(files, "附件/项目资料.pdf#page=2|资料")
    ).toBe("附件/项目资料.pdf");
    expect(resolveCloudAttachmentLink(files, "项目资料.pdf")).toBe(
      "附件/项目资料.pdf"
    );
    expect(
      resolveCloudAttachmentLink(files, "报告.pdf", "notes/sub/index.md")
    ).toBe("notes/sub/报告.pdf");
    expect(resolveCloudAttachmentLink(files, "报告.pdf", "other.md")).toBe(
      "docs/报告.pdf"
    );
    expect(resolveCloudAttachmentLink(files, "missing.pdf")).toBeUndefined();
  });

  test("composeDiagnostics labels evicted and not-downloaded clearly with download flag", () => {
    const policy = createScopePolicy({
      mobile: true,
      mobileMaxAttachmentMb: 5,
    });
    const rows = composeDiagnostics({
      files: new Map(),
      pendingPush: [],
      waitUpload: [],
      waitCommit: [],
      waitLocal: [],
      skippedPaths: ["big.pdf", "freed.pdf"],
      attachmentStates: new Map([
        ["big.pdf", "not-downloaded"],
        ["freed.pdf", "evicted"],
      ]),
      isolations: {},
      ignoredByDisk: () => false,
      policy,
      trackedSize: () => 8 * 1024 * 1024,
      hiddenTrusted: true,
    });
    const big = rows.find((r) => r.path === "big.pdf");
    const freed = rows.find((r) => r.path === "freed.pdf");
    expect(big?.download).toBe(true);
    expect(big?.reason).toContain("尚未下载");
    expect(freed?.download).toBe(true);
    expect(freed?.reason).toContain("已释放本地空间");
  });
});

describe("on-demand download, eviction, and offline pinning", () => {
  test("mobile skips >5MB attachment as cloud-only, downloads on demand with chunk progress, and never deletes cloud", async () => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const session = { keys, vaultId: meta.vaultId };
    const remote = new FakeRemoteStore();
    const desktop = await makeDevice("att-d1", remote, session, {
      mobile: false,
    });
    const mobile = await makeDevice("att-m1", remote, session, {
      mobile: true,
      mobileMaxAttachmentMb: 5,
    });
    const bigPdf = makeLargeBytes(CHUNK_SIZE + 1024 * 1024 + 321, 7);
    desktop.files.set("附件/项目资料.pdf", { data: bigPdf, mtimeMs: 100 });
    await desktop.run();

    await mobile.run();
    expect(mobile.files.has("附件/项目资料.pdf")).toBe(false);
    const attBefore = await mobile.state.getAttachmentState();
    expect(attBefore.entries["附件/项目资料.pdf"]?.status).toBe("cloud-only");

    // Subsequent syncs on mobile never emit a cloud delete
    await mobile.run();
    await desktop.run();
    expect(desktop.files.has("附件/项目资料.pdf")).toBe(true);

    // Download on demand without raising global mobile limit
    const progressEvents: {
      chunkDone?: number;
      chunkTotal?: number;
      currentFile?: string;
    }[] = [];
    const downloaded = await downloadAttachment(
      mobile.engine,
      "附件/项目资料.pdf",
      {
        onProgress: (p) =>
          progressEvents.push({
            chunkDone: p.chunkDone,
            chunkTotal: p.chunkTotal,
            currentFile: p.currentFile,
          }),
      }
    );
    expect(downloaded.status).toBe("downloaded");
    expect(mobile.files.get("附件/项目资料.pdf")?.data).toEqual(bigPdf);
    expect(
      progressEvents.some((e) => e.chunkTotal === 2 && e.chunkDone === 2)
    ).toBe(true);
    expect(
      progressEvents.every((e) => e.currentFile === "附件/项目资料.pdf")
    ).toBe(true);

    const attAfter = await mobile.state.getAttachmentState();
    expect(attAfter.entries["附件/项目资料.pdf"]).toBeUndefined();

    // Refuse overwriting a differing local file
    mobile.files.set("附件/项目资料.pdf", {
      data: utf8("local-diff"),
      mtimeMs: 200,
    });
    await expect(
      downloadAttachment(mobile.engine, "附件/项目资料.pdf")
    ).rejects.toThrow("本地已存在同名但内容不同的文件");

    desktop.state.close();
    mobile.state.close();
  });

  test("evict protects cloud copy across limit changes, remote updates, renames, and index resets", async () => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const session = { keys, vaultId: meta.vaultId };
    const remote = new FakeRemoteStore();
    const desktop = await makeDevice("att-d2", remote, session);
    const mobile = await makeDevice("att-m2", remote, session, {
      mobile: true,
      mobileMaxAttachmentMb: 5,
    });

    const v1 = utf8("pdf-v1-content");
    desktop.files.set("docs/report.pdf", { data: v1, mtimeMs: 10 });
    desktop.files.set("docs/dirty.pdf", { data: utf8("base"), mtimeMs: 10 });
    await desktop.run();
    await mobile.run();

    // Refuse evicting unsynced local edits
    mobile.files.set("docs/dirty.pdf", { data: utf8("edited"), mtimeMs: 20 });
    await expect(
      evictAttachment(mobile.engine, "docs/dirty.pdf")
    ).rejects.toThrow("未同步的本地修改");
    // Restore dirty.pdf to synced baseline before testing reset/unbind flows
    mobile.files.set("docs/dirty.pdf", { data: utf8("base"), mtimeMs: 10 });

    // Evict synced file
    const evicted = await evictAttachment(mobile.engine, "docs/report.pdf");
    expect(evicted.freedBytes).toBe(v1.length);
    expect(mobile.files.has("docs/report.pdf")).toBe(false);
    expect(
      (await mobile.state.getAttachmentState()).entries["docs/report.pdf"]
        ?.status
    ).toBe("evicted");

    // Raising mobile limit must NOT delete cloud or auto-redownload evicted file
    mobile.setPolicy(
      createScopePolicy({ mobile: true, mobileMaxAttachmentMb: 100 })
    );
    await mobile.run();
    expect(mobile.files.has("docs/report.pdf")).toBe(false);
    await desktop.run();
    expect(desktop.files.has("docs/report.pdf")).toBe(true);

    // Remote update keeps file evicted and updates tracked hash/size
    const v2 = utf8("pdf-v2-longer-content");
    desktop.files.set("docs/report.pdf", { data: v2, mtimeMs: 30 });
    desktop.cycle.notify("docs/report.pdf");
    await desktop.run();
    await mobile.run();
    expect(mobile.files.has("docs/report.pdf")).toBe(false);
    const updatedEntry = (await mobile.state.getAttachmentState()).entries[
      "docs/report.pdf"
    ];
    expect(updatedEntry?.status).toBe("evicted");
    expect(updatedEntry?.plainSize).toBe(v2.length);

    // Remote rename migrates evicted marker without downloading
    desktop.files.delete("docs/report.pdf");
    desktop.files.set("docs/report-renamed.pdf", { data: v2, mtimeMs: 40 });
    desktop.cycle.notify("docs/report-renamed.pdf", "docs/report.pdf");
    await desktop.run();
    await mobile.run();
    expect(mobile.files.has("docs/report-renamed.pdf")).toBe(false);
    const attAfterRename = await mobile.state.getAttachmentState();
    expect(attAfterRename.entries["docs/report.pdf"]).toBeUndefined();
    expect(attAfterRename.entries["docs/report-renamed.pdf"]?.status).toBe(
      "evicted"
    );

    // resetSyncIndex preserves attachmentState so evicted stays protected
    await mobile.state.resetSyncIndex();
    expect(
      (await mobile.state.getAttachmentState()).entries[
        "docs/report-renamed.pdf"
      ]?.status
    ).toBe("evicted");

    // Remote delete cleans up evicted marker
    desktop.files.delete("docs/report-renamed.pdf");
    desktop.cycle.notify("docs/report-renamed.pdf");
    await desktop.run();
    await mobile.run();
    expect(
      (await mobile.state.getAttachmentState()).entries[
        "docs/report-renamed.pdf"
      ]
    ).toBeUndefined();

    // unbindRemote clears attachmentState
    await mobile.state.setAttachmentState({
      ...emptyAttachmentState(),
      pinnedFolders: ["offline"],
    });
    await mobile.state.unbindRemote();
    expect((await mobile.state.getAttachmentState()).pinnedFolders).toEqual([]);

    desktop.state.close();
    mobile.state.close();
  });

  test("pinFolder downloads missing large files and evictFolder releases synced files safely", async () => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const session = { keys, vaultId: meta.vaultId };
    const remote = new FakeRemoteStore();
    const desktop = await makeDevice("att-d3", remote, session);
    const mobile = await makeDevice("att-m3", remote, session, {
      mobile: true,
      mobileMaxAttachmentMb: 1,
    });

    const bigA = makeLargeBytes(2 * 1024 * 1024, 1);
    const smallB = utf8("small-attachment-b");
    desktop.files.set("离线资料/a.pdf", { data: bigA, mtimeMs: 10 });
    desktop.files.set("离线资料/b.txt", { data: smallB, mtimeMs: 10 });
    await desktop.run();

    await mobile.run();
    expect(mobile.files.has("离线资料/a.pdf")).toBe(false);
    expect(mobile.files.has("离线资料/b.txt")).toBe(true);

    // Pin whole folder -> downloads large skipped PDF
    const pinRes = await pinFolder(mobile.engine, "离线资料", true);
    expect("downloaded" in pinRes && pinRes.downloaded).toEqual([
      "离线资料/a.pdf",
    ]);
    expect(mobile.files.get("离线资料/a.pdf")?.data).toEqual(bigA);

    const overview = await buildAttachmentOverview(
      mobile.engine,
      new Set(mobile.files.keys())
    );
    expect(overview.pinnedFolders).toEqual(["离线资料"]);
    expect(overview.notDownloaded).toHaveLength(0);
    expect(overview.pinnedFiles).toHaveLength(2);

    // Pin single file toggle
    await pinAttachment(mobile.engine, "离线资料/a.pdf", true);
    expect((await mobile.state.getAttachmentState()).pinnedFiles).toContain(
      "离线资料/a.pdf"
    );

    // Evict folder releases synced files and marks them evicted
    mobile.files.set("离线资料/unsynced.txt", {
      data: utf8("local"),
      mtimeMs: 20,
    });
    const evictRes = await evictFolder(mobile.engine, "离线资料");
    expect(evictRes.evicted.sort()).toEqual([
      "离线资料/a.pdf",
      "离线资料/b.txt",
    ]);
    expect(mobile.files.has("离线资料/a.pdf")).toBe(false);
    expect(mobile.files.has("离线资料/b.txt")).toBe(false);
    expect(mobile.files.has("离线资料/unsynced.txt")).toBe(true);

    desktop.state.close();
    mobile.state.close();
  });
});
test.each(["single", "manifest", "chunk", "corrupt"])(
  "第17轮 云端 %s 不可恢复时不得释放本地附件",
  async (mode) => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const remote = new FakeRemoteStore();
    const dev = await makeDevice("release-" + mode, remote, {
      keys,
      vaultId: meta.vaultId,
    });
    const path = "docs/a.pdf";
    const data = makeLargeBytes(
      mode === "single" ? 1024 : CHUNK_SIZE + 512,
      123
    );
    dev.files.set(path, { data, mtimeMs: 10 });
    await dev.run();
    const ref = dev.state.files.get(path)!.blob;
    const { blobKey } = await import("../src/sync/protocol");
    const root = blobKey(
      ref.kind === "single" ? ref.blobId : ref.manifestBlobId
    );
    const get = remote.get.bind(remote);
    let fault = false;
    remote.get = async (key, opts) => {
      const obj = await get(key, opts);
      if (
        !obj ||
        (!(mode === "chunk" || mode === "corrupt")
          ? key !== root
          : key === root || !key.includes("/blobs/"))
      )
        return obj;
      fault = true;
      if (mode === "corrupt") return { ...obj, body: new ArrayBuffer(15) };
      return null;
    };
    const before = await dev.state.getAttachmentState();
    await expect(evictAttachment(dev.engine, path)).rejects.toThrow();
    expect(fault).toBe(true);
    expect(dev.files.has(path)).toBe(true);
    expect(await dev.state.getAttachmentState()).toEqual(before);
    expect(await dev.state.getScopeSkipped()).toEqual({});
  }
);
test.each(["recreate", "power", "guard", "unchanged", "after-delete"])(
  "第18轮 eviction %s",
  async (mode) => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const remote = new FakeRemoteStore();
    const d = await makeDevice("evict-" + crypto.randomUUID(), remote, {
      keys,
      vaultId: meta.vaultId,
    });
    const p = "a.pdf",
      original = utf8("before"),
      changed = utf8("edited");
    d.files.set(p, { data: original, mtimeMs: 10 });
    await d.run();
    const modify = () => d.files.set(p, { data: changed, mtimeMs: 11 });
    if (mode === "recreate") {
      await evictAttachment(d.engine, p);
      modify();
    } else {
      d.engine.disk.evictLocal = async () => {
        if (mode === "guard") modify();
        if (mode === "after-delete") d.files.delete(p);
        throw new Error("interrupted");
      };
      await expect(evictAttachment(d.engine, p)).rejects.toThrow("interrupted");
      if (mode === "power") modify();
    }
    if (d.files.has(p))
      expect(
        deriveAttachmentStatus({
          path: p,
          localExists: true,
          tracked: true,
          state: await d.state.getAttachmentState(),
        })
      ).not.toBe("synced");
    const cycle = new Cycle(d.engine, d.disk);
    cycle.notify(p);
    await cycle.run(new AbortController().signal);
    expect(d.state.files.get(p)?.blob.plainSha256).toBe(await sha256(original));
    if (mode === "after-delete") {
      expect(d.files.has(p)).toBe(false);
      expect((await d.state.getAttachmentState()).entries[p]?.status).toBe(
        "evicted"
      );
      return;
    }
    expect((await d.state.getScopeSkipped())[p]).toBeUndefined();
    expect((await d.state.getAttachmentState()).entries[p]).toBeUndefined();
    if (mode !== "unchanged") {
      expect(d.files.get(p)?.data).toEqual(changed);
      expect([...d.state.conflicts.values()]).toContainEqual(
        expect.objectContaining({ path: p, mode: "local-held" })
      );
    }
  }
);
