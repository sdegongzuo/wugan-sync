import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});

import {
  BLAME_FLAG_EDIT,
  BLAME_FLAG_MERGED,
  decodeFileBlame,
  encodeFileBlame,
  makeEditOrigin,
} from "../src/core/blame";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import {
  estimateVersionBlame,
  readCurrentBlame,
  readVersionBlame,
} from "../src/sync/blame";
import { resolveConflict } from "../src/sync/conflicts";
import { SyncEngine } from "../src/sync/engine";
import { pathHistory, restoreVersion } from "../src/sync/history";
import { effectiveContentCommit } from "../src/sync/logical-reduce";
import { readCommit } from "../src/sync/protocol";
import { createSimpleMemDisk } from "./helpers/mem-disk";
import {
  createV2VaultSnapshot,
  type V2VaultSnapshot,
} from "./helpers/v2-fixture";

let snap: V2VaultSnapshot;

beforeAll(async () => {
  snap = await createV2VaultSnapshot();
});

afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

describe("line blame sync integration", () => {
  test("0 extra PUTs across 10 alternating rounds, offline chain intact, 0 GETs for current blame", async () => {
    // Baseline run with recordLineBlame disabled
    const offClone = await snap.clone();
    const offDiskA = createSimpleMemDisk();
    const offDiskB = createSimpleMemDisk();
    const offStateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-off-b-${crypto.randomUUID()}`);
    let offPuts = 0;
    const origOffPut = offClone.remote.put.bind(offClone.remote);
    offClone.remote.put = async (...args) => {
      offPuts++;
      return origOffPut(...args);
    };
    const offA = await SyncEngine.open(
      offClone.remote,
      offClone.state,
      offClone.session,
      offDiskA
    );
    const offB = await SyncEngine.open(
      offClone.remote,
      offStateB,
      offClone.session,
      offDiskB
    );
    offA.recordLineBlame = false;
    offB.recordLineBlame = false;

    let text = "line0";
    for (let r = 0; r < 10; r++) {
      const actor = r % 2 === 0 ? offA : offB;
      const disk = r % 2 === 0 ? offDiskA : offDiskB;
      const peer = r % 2 === 0 ? offB : offA;
      text += `\nr${r}`;
      disk.files.set("note.md", { data: utf8(text), mtimeMs: 1000 + r });
      await actor.push("note.md", utf8(text), 1000 + r);
      await peer.pull();
    }

    // Enabled run with recordLineBlame = true (default)
    const onClone = await snap.clone();
    const onDiskA = createSimpleMemDisk();
    const onDiskB = createSimpleMemDisk();
    const onStateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-on-b-${crypto.randomUUID()}`);
    let onPuts = 0;
    let onGets = 0;
    const origOnPut = onClone.remote.put.bind(onClone.remote);
    const origOnGet = onClone.remote.get.bind(onClone.remote);
    onClone.remote.put = async (...args) => {
      onPuts++;
      return origOnPut(...args);
    };
    onClone.remote.get = async (...args) => {
      onGets++;
      return origOnGet(...args);
    };
    const onA = await SyncEngine.open(
      onClone.remote,
      onClone.state,
      onClone.session,
      onDiskA
    );
    const onB = await SyncEngine.open(
      onClone.remote,
      onStateB,
      onClone.session,
      onDiskB
    );
    expect(onA.recordLineBlame).toBe(true);

    text = "line0";
    for (let r = 0; r < 10; r++) {
      const actor = r % 2 === 0 ? onA : onB;
      const disk = r % 2 === 0 ? onDiskA : onDiskB;
      const peer = r % 2 === 0 ? onB : onA;
      text += `\nr${r}`;
      disk.files.set("note.md", { data: utf8(text), mtimeMs: 2000 + r });
      await actor.push("note.md", utf8(text), 2000 + r);
      await peer.pull();
    }

    expect(onPuts).toBe(offPuts);

    // Reading current blame triggers strictly 0 remote GETs
    const getsBeforeRead = onGets;
    const current = await readCurrentBlame(onA, "note.md", { diskText: text });
    expect(onGets).toBe(getsBeforeRead);
    expect(current).toBeDefined();
    expect(current!.origins.length).toBe(11);
    expect(current!.origins[0].deviceId).toBe(onA.deviceId);
    expect(current!.origins[1].deviceId).toBe(onA.deviceId);
    expect(current!.origins[2].deviceId).toBe(onB.deviceId);

    // Device B edits 3 times offline and pushes with continuous attribution
    for (let k = 1; k <= 3; k++) {
      text += `\noff${k}`;
      onDiskB.files.set("note.md", { data: utf8(text), mtimeMs: 3000 + k });
      await onB.push("note.md", utf8(text), 3000 + k);
    }
    await onA.pull();
    const afterOffline = await readCurrentBlame(onA, "note.md", {
      diskText: text,
    });
    expect(afterOffline!.origins.length).toBe(14);
    expect(afterOffline!.origins[11].deviceId).toBe(onB.deviceId);
    expect(afterOffline!.origins[12].deviceId).toBe(onB.deviceId);
    expect(afterOffline!.origins[13].deviceId).toBe(onB.deviceId);

    offClone.state.close();
    offStateB.close();
    onClone.state.close();
    onStateB.close();
  });

  test("20 consecutive renames write 0-byte blame and cold start loads in 1 commit GET via contentCommit", async () => {
    const clone = await snap.clone();
    const diskA = createSimpleMemDisk();
    const engineA = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      diskA
    );
    const body = "第一行\n第二行\n第三行";
    diskA.files.set("r0.md", { data: utf8(body), mtimeMs: 1000 });
    await engineA.push("r0.md", utf8(body), 1000);

    for (let i = 0; i < 20; i++) {
      const from = `r${i}.md`;
      const to = `r${i + 1}.md`;
      diskA.files.delete(from);
      diskA.files.set(to, { data: utf8(body), mtimeMs: 1000 });
      const renameCommit = await engineA.change({ kind: "rename", from, to });
      expect(renameCommit.blame).toBeUndefined();
    }

    const rowA = engineA.state.files.get("r20.md")!;
    expect(effectiveContentCommit(rowA).seq).toBe(1);

    // Cold-start device B without local blame table fetches strictly 1 commit GET
    const stateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-rename-b-${crypto.randomUUID()}`);
    const diskB = createSimpleMemDisk();
    const engineB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );
    await engineB.pull();
    // Simulate cold start after snapshot where blame table and L1 cache are empty
    const { clearBlameL1 } = await import("../src/sync/blame");
    await stateB.deleteBlameCur("r20.md");
    clearBlameL1(engineB);
    expect(effectiveContentCommit(engineB.state.files.get("r20.md")!).seq).toBe(
      1
    );

    let commitGets = 0;
    const origGet = clone.remote.get.bind(clone.remote);
    clone.remote.get = async (key, opts) => {
      if (key.includes("/commits/")) commitGets++;
      return origGet(key, opts);
    };

    const resolved = await readCurrentBlame(engineB, "r20.md", {
      diskText: body,
    });
    expect(commitGets).toBe(1);
    expect(resolved?.origins.length).toBe(3);
    expect(resolved?.origins[0].deviceId).toBe(engineA.deviceId);
    expect(resolved?.origins[0].seq).toBe(1);

    clone.state.close();
    stateB.close();
  });

  test("auto-merge -> crash -> manual edit 3 lines -> restart push preserves flag=1 and clears staged", async () => {
    const clone = await snap.clone();
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const stateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-merge-b-${crypto.randomUUID()}`);
    const engineA = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      diskA
    );
    const engineB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );

    const base = "标题\n第一句。第二句。\n结尾A\n结尾B\n结尾C";
    diskA.files.set("m.md", { data: utf8(base), mtimeMs: 1000 });
    await engineA.push("m.md", utf8(base), 1000);
    await engineB.pull();

    const remoteEdit = "标题\n第一句。远端改第二句。\n结尾A\n结尾B\n结尾C";
    diskA.files.set("m.md", { data: utf8(remoteEdit), mtimeMs: 2000 });
    await engineA.push("m.md", utf8(remoteEdit), 2000);

    const localEdit = "标题\n本地改第一句。第二句。\n结尾A\n结尾B\n结尾C";
    diskB.files.set("m.md", { data: utf8(localEdit), mtimeMs: 2500 });
    const pullReport = await engineB.pull();
    expect(pullReport.merged).toContain("m.md");

    // Verify staged record exists after auto-merge before push
    const stagedBefore = await stateB.getBlameStaged("m.md");
    expect(stagedBefore).toBeDefined();
    expect(stagedBefore?.textGz).toBeDefined();
    const stagedDecoded = decodeFileBlame(stagedBefore!.blame)!;
    expect(stagedDecoded[1].flag).toBe(BLAME_FLAG_MERGED);
    const { gunzip } = await import("../src/crypto/bytes");
    expect(decode(await gunzip(stagedBefore!.textGz!))).toBe(
      decode(diskB.files.get("m.md")!.data)
    );

    // Simulate crash + user manually edits 3 lines on disk before restart
    const mergedText = decode(diskB.files.get("m.md")!.data);
    const afterManual = mergedText
      .replace("结尾A", "手改A")
      .replace("结尾B", "手改B")
      .replace("结尾C", "手改C");
    diskB.files.set("m.md", { data: utf8(afterManual), mtimeMs: 3000 });

    const restartedB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );
    const pushed = await restartedB.push("m.md", utf8(afterManual), 3000);

    // Staged record cleared after commit
    expect(await stateB.getBlameStaged("m.md")).toBeUndefined();

    // Decode pushed commit blame directly
    expect(pushed.blame).toBeDefined();
    const rawBlame = pushed.blame!.files["m.md"];
    expect(rawBlame).toBeDefined();
    const cur = await stateB.getBlameCur("m.md");
    const origins = decodeFileBlame(cur!.blame)!;
    expect(origins).toEqual([
      expect.objectContaining({
        deviceId: engineA.deviceId,
        flag: BLAME_FLAG_EDIT,
      }),
      expect.objectContaining({
        flag: BLAME_FLAG_MERGED,
        seq: pushed.seq,
        mergedBy: restartedB.deviceId,
      }),
      expect.objectContaining({
        deviceId: restartedB.deviceId,
        seq: pushed.seq,
        flag: BLAME_FLAG_EDIT,
      }),
      expect.objectContaining({
        deviceId: restartedB.deviceId,
        seq: pushed.seq,
        flag: BLAME_FLAG_EDIT,
      }),
      expect.objectContaining({
        deviceId: restartedB.deviceId,
        seq: pushed.seq,
        flag: BLAME_FLAG_EDIT,
      }),
    ]);

    clone.state.close();
    stateB.close();
  });

  test("restoreVersion overwrite & copy preserve original author; on-demand estimate follows baseBlob", async () => {
    const clone = await snap.clone();
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const stateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-hist-b-${crypto.randomUUID()}`);
    const engineA = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      diskA
    );
    const engineB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );

    // Push v1 with recordLineBlame disabled to simulate pre-blame history
    engineA.recordLineBlame = false;
    diskA.files.set("h.md", { data: utf8("old1\nold2"), mtimeMs: 1000 });
    await engineA.push("h.md", utf8("old1\nold2"), 1000);
    engineA.recordLineBlame = true;

    // Push v2 with blame enabled (different content)
    diskA.files.set("h.md", { data: utf8("a1\na2"), mtimeMs: 2000 });
    await engineA.push("h.md", utf8("a1\na2"), 2000);
    await engineB.pull();

    // Device B overwrites v3
    diskB.files.set("h.md", { data: utf8("b1\nb2"), mtimeMs: 3000 });
    await engineB.push("h.md", utf8("b1\nb2"), 3000);
    await engineA.pull();

    const versions = await pathHistory(engineA, "h.md");
    const v2 = versions.find(
      (v) => v.deviceId === engineA.deviceId && v.seq === 2
    )!;
    expect(v2).toBeDefined();

    // Overwrite restore preserves engineA's authorship on restored lines
    await restoreVersion(engineA, "h.md", v2, "overwrite");
    const afterOverwrite = await readCurrentBlame(engineA, "h.md", {
      diskText: "a1\na2",
    });
    expect(
      afterOverwrite!.origins.every((o) => o.deviceId === engineA.deviceId)
    ).toBe(true);
    expect(afterOverwrite!.origins.every((o) => o.seq === 2)).toBe(true);

    // Copy restore also preserves original author
    const copyPath = await restoreVersion(engineA, "h.md", v2, "copy");
    const copyBlame = await readCurrentBlame(engineA, copyPath, {
      diskText: "a1\na2",
    });
    expect(
      copyBlame!.origins.every((o) => o.deviceId === engineA.deviceId)
    ).toBe(true);
    expect(copyBlame!.origins.every((o) => o.seq === 2)).toBe(true);

    // Pre-blame v1 has no embedded blame; explicit estimation works and caches locally
    const v1 = versions.find(
      (v) => v.deviceId === engineA.deviceId && v.seq === 1
    )!;
    expect(await readVersionBlame(engineA, v1)).toBeUndefined();
    const est = await estimateVersionBlame(engineA, "h.md", v1, { versions });
    expect(est?.estimated).toBe(true);
    expect(est?.origins.length).toBe(2);
    expect(est?.origins[0].deviceId).toBe(engineA.deviceId);
    expect(est?.origins[0].seq).toBe(1);

    clone.state.close();
    stateB.close();
  });

  test("conflict resolution concat preserves both branch authors", async () => {
    const clone = await snap.clone();
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const stateB = await (
      await import("../src/local/state-store")
    ).StateStore.open(`blame-conf-b-${crypto.randomUUID()}`);
    const engineA = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      diskA
    );
    const engineB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );

    // Unmergeable concurrent edit (no base, both non-empty)
    diskA.files.set("c.md", { data: utf8("来自A"), mtimeMs: 1000 });
    await engineA.push("c.md", utf8("来自A"), 1000);
    diskB.files.set("c.md", { data: utf8("来自B"), mtimeMs: 1500 });
    await engineB.pull();

    const conflict = engineB.state.getConflicts()[0];
    expect(conflict).toBeDefined();
    await stateB.putBlameStaged("c.md", {
      plainSha256: await sha256(utf8("来自B")),
      blame: encodeFileBlame([makeEditOrigin(engineB.deviceId, 0, 1500)], {
        allowZeroSeq: true,
      }),
      updatedAtMs: 1500,
    });
    await resolveConflict(engineB, conflict.id, { kind: "concat" });
    const resolvedText = decode(diskB.files.get("c.md")!.data);
    expect(resolvedText).toBe("来自B\n\n来自A");
    const blame = await readCurrentBlame(engineB, "c.md", {
      diskText: resolvedText,
    });
    expect(blame?.origins.length).toBe(3);
    expect(blame?.origins[0].deviceId).toBe(engineB.deviceId);
    expect(blame?.origins[2].deviceId).toBe(engineA.deviceId);

    clone.state.close();
    stateB.close();
  });

  test("outbox cancellation & seq reuse leaves no #0 sentinel in remote commit blame", async () => {
    const clone = await snap.clone();
    const disk = createSimpleMemDisk();
    const engine = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      disk
    );
    disk.files.set("seq.md", { data: utf8("v1"), mtimeMs: 1000 });
    await engine.push("seq.md", utf8("v1"), 1000);

    // Seed an uncommitted Preparing outbox entry at seq 2 then cancel it via disk change on recover
    const stagedText = "v1\nmodified";
    disk.files.set("seq.md", { data: utf8(stagedText), mtimeMs: 2000 });
    const origPut = clone.remote.put.bind(clone.remote);
    let failOnce = true;
    clone.remote.put = async (key, body, type, opts) => {
      if (failOnce && key.includes("/blobs/")) {
        failOnce = false;
        throw new Error("Injected upload error");
      }
      return origPut(key, body, type, opts);
    };
    await expect(
      engine.push("seq.md", utf8(stagedText), 2000)
    ).rejects.toThrow();
    const outboxBefore = await clone.state.outbox();
    expect(outboxBefore.length).toBe(1);
    expect(outboxBefore[0].seq).toBe(2);

    // Modify disk so recover cancels uncommitted outbox row and rebuilds reusing seq 2
    const finalText = "v1\nrebuilt";
    disk.files.set("seq.md", { data: utf8(finalText), mtimeMs: 3000 });
    await engine.recover();

    const commitObj = await clone.remote.get(
      `wugan/commits/${engine.deviceId}/000000000002.json.gz.enc`
    );
    expect(commitObj).not.toBeNull();
    const commit = await readCommit(
      clone.session,
      new Uint8Array(commitObj!.body),
      engine.deviceId,
      2
    );
    expect(commit.blame).toBeDefined();
    for (const origin of commit.blame!.origins) {
      if ((origin[3] ?? 0) !== 4) {
        expect(origin[1]).toBeGreaterThanOrEqual(1);
      }
    }
    const cur = await clone.state.getBlameCur("seq.md");
    const decoded = decodeFileBlame(cur!.blame)!;
    expect(decoded.length).toBe(2);
    expect(decoded[0].seq).toBe(1);
    expect(decoded[1].seq).toBe(2);

    clone.state.close();
  });
});
