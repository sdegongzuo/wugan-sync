import { afterAll, describe, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});

import {
  BLAME_FLAG_CROSS_EPOCH,
  BLAME_FLAG_EDIT,
  decodeFileBlame,
} from "../src/core/blame";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { readCurrentBlame } from "../src/sync/blame";
import { SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import { verifyAndDecodeEpochRoot } from "../src/sync/epoch-root";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
  trustedDisk,
} from "./helpers/epoch-harness";

afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

describe("cross-epoch root snapshot blame handover (P1-4)", () => {
  test("E1 -> E2 -> delete all E1 objects -> initiating, fresh, and join devices preserve flag=3 epoch='1'", async () => {
    const v = await setupE1Vault("pw-e1-blame");
    const e1DevA = v.engine.deviceId;

    // Seed two notes in E1 from device A and a second E1 device B
    const note1 = "alpha line 1\nalpha line 2";
    v.disk.files.set("alpha.md", { data: utf8(note1), mtimeMs: 1000 });
    await v.engine.push("alpha.md", utf8(note1), 1000);

    const stateB = await StateStore.open(`e1-b-${crypto.randomUUID()}`);
    const diskB = memDisk();
    const engB = await SyncEngine.open(v.remote, stateB, v.session, diskB);
    await engB.pull();
    const e1DevB = engB.deviceId;
    const note1Edited = "alpha line 1\nalpha line 2\nfrom B";
    diskB.files.set("alpha.md", { data: utf8(note1Edited), mtimeMs: 2000 });
    await engB.push("alpha.md", utf8(note1Edited), 2000);
    const note2 = "beta only A\nline 2";
    await v.engine.pull();
    v.disk.files.set("beta.md", { data: utf8(note2), mtimeMs: 2500 });
    await v.engine.push("beta.md", utf8(note2), 2500);
    await engB.pull();

    // Perform real cutover from E1 to E2
    const newPw = "pw-e2-blame";
    const cut = await activateCutover(v, newPw);
    const e2EpochId = cut.act.session.epochId!;

    // Delete ALL E1 note/commit/blob/head/snapshot objects from remote
    // (keep only protocol control objects: vault-v2, key-wrap, admission, and E2 namespace)
    const allObjects = await v.remote.list("wugan/");
    for (const obj of allObjects) {
      const keep =
        obj.key.startsWith(`wugan/e/${e2EpochId}/`) ||
        obj.key === "wugan/vault-v2.json" ||
        obj.key === "wugan/key-wrap-v2.ndjson" ||
        obj.key === "wugan/key-wrap-v2.json" ||
        obj.key === "wugan/admission.ndjson";
      if (!keep) {
        await v.remote.delete(obj.key);
      }
    }

    // Double-check E1 commits, blobs, heads, and snapshots are completely gone
    expect((await v.remote.list("wugan/commits/")).length).toBe(0);
    expect((await v.remote.list("wugan/blobs/")).length).toBe(0);
    expect((await v.remote.list("wugan/heads/")).length).toBe(0);
    expect((await v.remote.list("wugan/snapshots/")).length).toBe(0);

    // Verify E2 root snapshot itself carries self-contained cross-epoch blame
    const vrCheck = await verifyAndDecodeEpochRoot({
      remote: v.remote,
      metaKey: cut.act.session.keys.metaKey,
      authKey: cut.act.session.authKey,
      vaultId: cut.act.session.vaultId,
      epoch: cut.act.session.epoch!,
      epochId: e2EpochId,
      rootRecordKey: cut.act.session.rootRecordKey!,
      rootRecordSha256: cut.act.session.rootRecordSha256!,
    });
    expect(vrCheck.snapshot.blame?.files["alpha.md"]).toBeDefined();
    expect(vrCheck.snapshot.blame?.files["beta.md"]).toBeDefined();

    const assertCrossEpochBlame = async (
      eng: SyncEngine,
      diskFiles: Map<string, { data: Uint8Array; mtimeMs: number }>
    ) => {
      const alphaText = new TextDecoder().decode(
        diskFiles.get("alpha.md")!.data
      );
      const alpha = await readCurrentBlame(eng, "alpha.md", {
        diskText: alphaText,
        offlineOnly: true,
      });
      expect(alpha?.origins.length).toBe(3);
      expect(alpha?.origins[0].flag).toBe(BLAME_FLAG_CROSS_EPOCH);
      expect(alpha?.origins[0].epoch).toBe("1");
      expect(alpha?.origins[0].deviceId).toBe(e1DevA);
      expect(alpha?.origins[2].flag).toBe(BLAME_FLAG_CROSS_EPOCH);
      expect(alpha?.origins[2].epoch).toBe("1");
      expect(alpha?.origins[2].deviceId).toBe(e1DevB);

      const betaText = new TextDecoder().decode(diskFiles.get("beta.md")!.data);
      const beta = await readCurrentBlame(eng, "beta.md", {
        diskText: betaText,
        offlineOnly: true,
      });
      expect(beta?.origins.length).toBe(2);
      expect(beta?.origins[0].flag).toBe(BLAME_FLAG_CROSS_EPOCH);
      expect(beta?.origins[0].epoch).toBe("1");
      expect(beta?.origins[0].deviceId).toBe(e1DevA);
    };

    // Route 1: Fresh E2 device (empty IDB & empty disk)
    const fresh = await openFreshE2Device(v.remote, cut.finalCardJson, newPw);
    const freshCur = await fresh.st.getBlameCur("alpha.md");
    expect(freshCur).toBeDefined();
    expect(freshCur?.blobSha256).toBe(
      fresh.st.files.get("alpha.md")?.blob.plainSha256
    );
    await assertCrossEpochBlame(fresh.engine, fresh.disk.files);

    // Route 2: Initiating device installs E2 via joinEpoch (real cutover handover path)
    const uInit = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: newPw,
      recoveryCard: cut.finalCardJson,
    });
    const initEngine = await SyncEngine.open(
      v.remote,
      v.st,
      uInit.session,
      v.disk as never,
      false
    );
    const initJoinRes = await joinEpoch({
      engine: initEngine,
      password: newPw,
      secretKeyEncoded: cut.skE,
      priorSession: v.session,
    });
    expect(initJoinRes.status).toBe("completed");
    await assertCrossEpochBlame(initEngine, v.disk.files);
    const initCur = await v.st.getBlameCur("alpha.md");
    expect(initCur).toBeDefined();
    expect(decodeFileBlame(initCur!.blame)?.[2].flag).toBe(
      BLAME_FLAG_CROSS_EPOCH
    );

    // Route 3: Clean join device (device B joins E2 from E1 state)
    const uJoin = await unlockVaultV2({
      remote: v.remote,
      state: stateB,
      password: newPw,
      recoveryCard: cut.finalCardJson,
    });
    const engJoin = await SyncEngine.open(
      v.remote,
      stateB,
      uJoin.session,
      diskB,
      false
    );
    const joinRes = await joinEpoch({
      engine: engJoin,
      password: newPw,
      secretKeyEncoded: cut.skE,
      priorSession: v.session,
    });
    expect(joinRes.status).toBe("completed");
    await assertCrossEpochBlame(engJoin, diskB.files);

    fresh.st.close();
    v.st.close();
    stateB.close();
  });

  test("full matrix: E1 -> E2 (delete E1) -> unchanged/rename/edit+rename/delete+recreate -> fresh, delayed join, offline reopen -> E3 (delete E2)", async () => {
    const v = await setupE1Vault("pw-e1-matrix");
    const e1DevA = v.engine.deviceId;

    // E1: seed 4 notes with exact blame (alpha edited by a second E1 device B)
    const unchangedText = "unchanged 1\nunchanged 2";
    const alphaV1 = "alpha 1\nalpha 2";
    const alphaV2 = "alpha 1\nalpha 2\nalpha from E1-B";
    const betaE1 = "beta 1\nbeta 2";
    const gammaE1 = "gamma old 1\ngamma old 2";

    v.disk.files.set("unchanged.md", {
      data: utf8(unchangedText),
      mtimeMs: 1000,
    });
    await v.engine.push("unchanged.md", utf8(unchangedText), 1000);
    v.disk.files.set("alpha.md", { data: utf8(alphaV1), mtimeMs: 1100 });
    await v.engine.push("alpha.md", utf8(alphaV1), 1100);
    v.disk.files.set("beta.md", { data: utf8(betaE1), mtimeMs: 1200 });
    await v.engine.push("beta.md", utf8(betaE1), 1200);
    v.disk.files.set("gamma.md", { data: utf8(gammaE1), mtimeMs: 1300 });
    await v.engine.push("gamma.md", utf8(gammaE1), 1300);

    // Device B stays in E1 and will perform a DELAYED clean join to E2 later
    const stateBId = `e1-matrix-b-${crypto.randomUUID()}`;
    const stateB = await StateStore.open(stateBId);
    const diskB = memDisk();
    const engB = await SyncEngine.open(v.remote, stateB, v.session, diskB);
    await engB.pull();
    const e1DevB = engB.deviceId;

    diskB.files.set("alpha.md", { data: utf8(alphaV2), mtimeMs: 2000 });
    await engB.push("alpha.md", utf8(alphaV2), 2000);
    await v.engine.pull();

    // E1 -> E2 cutover and delete ALL E1 data objects
    const pwE2 = "pw-e2-matrix";
    const cut2 = await activateCutover(v, pwE2);
    const e2EpochId = cut2.act.session.epochId!;

    for (const obj of await v.remote.list("wugan/")) {
      const keep =
        obj.key.startsWith(`wugan/e/${e2EpochId}/`) ||
        obj.key === "wugan/vault-v2.json" ||
        obj.key === "wugan/key-wrap-v2.ndjson" ||
        obj.key === "wugan/key-wrap-v2.json" ||
        obj.key === "wugan/admission.ndjson";
      if (!keep) await v.remote.delete(obj.key);
    }
    expect((await v.remote.list("wugan/commits/")).length).toBe(0);
    expect((await v.remote.list("wugan/blobs/")).length).toBe(0);
    expect((await v.remote.list("wugan/heads/")).length).toBe(0);
    expect((await v.remote.list("wugan/snapshots/")).length).toBe(0);

    // Immediate fresh E2 device joins right after root activation (before incremental E2 ops)
    const freshImm = await openFreshE2Device(
      v.remote,
      cut2.finalCardJson,
      pwE2
    );

    // Initiating device joins E2 and performs the 4 incremental mutation classes
    const uInit2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: cut2.finalCardJson,
    });
    const initEng2 = await SyncEngine.open(
      v.remote,
      v.st,
      uInit2.session,
      v.disk as never,
      false
    );
    const initJoin2 = await joinEpoch({
      engine: initEng2,
      password: pwE2,
      secretKeyEncoded: cut2.skE,
      priorSession: v.session,
    });
    expect(initJoin2.status).toBe("completed");
    const e2DevA = initEng2.deviceId;

    // 1. unchanged.md stays unchanged
    // 2. alpha.md pure rename -> renamed.md
    v.disk.files.delete("alpha.md");
    v.disk.files.set("renamed.md", { data: utf8(alphaV2), mtimeMs: 1100 });
    await initEng2.change({
      kind: "rename",
      from: "alpha.md",
      to: "renamed.md",
    });

    // 3. beta.md edited in E2 (new line by e2DevA) then pure rename -> beta-renamed.md
    const betaE2 = "beta 1\nbeta 2\nbeta from E2-A";
    v.disk.files.set("beta.md", { data: utf8(betaE2), mtimeMs: 3000 });
    await initEng2.push("beta.md", utf8(betaE2), 3000);
    v.disk.files.delete("beta.md");
    v.disk.files.set("beta-renamed.md", { data: utf8(betaE2), mtimeMs: 3000 });
    await initEng2.change({
      kind: "rename",
      from: "beta.md",
      to: "beta-renamed.md",
    });

    // 4. gamma.md deleted then recreated with fresh E2 content
    v.disk.files.delete("gamma.md");
    await initEng2.change({ kind: "delete", path: "gamma.md" });
    const gammaE2 = "gamma new E2 1\ngamma new E2 2";
    v.disk.files.set("gamma.md", { data: utf8(gammaE2), mtimeMs: 3500 });
    await initEng2.push("gamma.md", utf8(gammaE2), 3500);

    const assertE2Matrix = async (
      eng: SyncEngine,
      diskFiles: Map<string, { data: Uint8Array; mtimeMs: number }>,
      checkOfflineRemote?: {
        get: number;
        head: number;
        list: number;
      }
    ) => {
      const readText = (p: string) =>
        new TextDecoder().decode(diskFiles.get(p)!.data);
      const getBefore = checkOfflineRemote?.get ?? 0;
      const headBefore = checkOfflineRemote?.head ?? 0;
      const listBefore = checkOfflineRemote?.list ?? 0;

      const u = await readCurrentBlame(eng, "unchanged.md", {
        diskText: readText("unchanged.md"),
        offlineOnly: true,
      });
      expect(u?.estimated).toBe(false);
      expect(u?.origins.length).toBe(2);
      expect(u?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });
      expect(u?.origins[1]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });

      const r = await readCurrentBlame(eng, "renamed.md", {
        diskText: readText("renamed.md"),
        offlineOnly: true,
      });
      expect(r?.estimated).toBe(false);
      expect(r?.origins.length).toBe(3);
      expect(r?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });
      expect(r?.origins[2]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevB,
      });

      const br = await readCurrentBlame(eng, "beta-renamed.md", {
        diskText: readText("beta-renamed.md"),
        offlineOnly: true,
      });
      expect(br?.estimated).toBe(false);
      expect(br?.origins.length).toBe(3);
      expect(br?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });
      expect(br?.origins[2]).toMatchObject({
        flag: BLAME_FLAG_EDIT,
        deviceId: e2DevA,
      });
      expect(br?.origins[2].epoch).toBeUndefined();

      const g = await readCurrentBlame(eng, "gamma.md", {
        diskText: readText("gamma.md"),
        offlineOnly: true,
      });
      expect(g?.estimated).toBe(false);
      expect(g?.origins.length).toBe(2);
      expect(g?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_EDIT,
        deviceId: e2DevA,
      });
      expect(g?.origins[1]).toMatchObject({
        flag: BLAME_FLAG_EDIT,
        deviceId: e2DevA,
      });
      expect(g?.origins[0].epoch).toBeUndefined();

      if (checkOfflineRemote) {
        expect(checkOfflineRemote.get).toBe(getBefore);
        expect(checkOfflineRemote.head).toBe(headBefore);
        expect(checkOfflineRemote.list).toBe(listBefore);
      }
    };

    const withRemoteSpy = (remote: typeof v.remote) => {
      const counts = { get: 0, head: 0, list: 0 };
      const origGet = remote.get.bind(remote);
      const origHead = remote.head.bind(remote);
      const origList = remote.list.bind(remote);
      const spyRemote = Object.create(remote) as typeof v.remote;
      spyRemote.get = async (...args) => {
        counts.get += 1;
        return origGet(...args);
      };
      spyRemote.head = async (...args) => {
        counts.head += 1;
        return origHead(...args);
      };
      spyRemote.list = async (...args) => {
        counts.list += 1;
        return origList(...args);
      };
      return { spyRemote, counts };
    };

    // Immediate fresh E2 device pulls all 4 incremental changes
    await freshImm.engine.pull();
    await assertE2Matrix(freshImm.engine, freshImm.disk.files);
    // Check contentCommit was preserved on beta-renamed.md (points to put commit beta.md, not rename commit)
    expect(freshImm.st.files.get("beta-renamed.md")?.contentCommit?.path).toBe(
      "beta.md"
    );

    // Delayed fresh E2 device (empty IDB & disk) opened AFTER all 4 E2 changes
    const freshDelId = `e2-fresh-delayed-${crypto.randomUUID()}`;
    const freshDelSt = await StateStore.open(freshDelId);
    const freshDelUnlock = await unlockVaultV2({
      remote: v.remote,
      state: freshDelSt,
      password: pwE2,
      recoveryCard: cut2.finalCardJson,
    });
    const freshDelDisk = memDisk();
    const freshDelEng = await SyncEngine.open(
      v.remote,
      freshDelSt,
      freshDelUnlock.session,
      freshDelDisk as never,
      false
    );
    const { initFreshEpochDevice } = await import(
      "../src/sync/epoch-fresh-init"
    );
    await initFreshEpochDevice({
      engine: freshDelEng,
      verifyLocalDiskEmpty: async () => freshDelDisk.files.size === 0,
    });
    expect(freshDelSt.files.get("beta-renamed.md")?.contentCommit?.path).toBe(
      "beta.md"
    );
    await assertE2Matrix(freshDelEng, freshDelDisk.files);

    // Close and reopen delayed fresh E2 IndexedDB -> verify offline with 0 remote requests
    freshDelSt.close();
    const freshDelReopenSt = await StateStore.open(freshDelId);
    const spyFresh = withRemoteSpy(v.remote);
    const freshDelReopenEng = await SyncEngine.open(
      spyFresh.spyRemote,
      freshDelReopenSt,
      freshDelUnlock.session,
      freshDelDisk as never,
      false
    );
    await assertE2Matrix(
      freshDelReopenEng,
      freshDelDisk.files,
      spyFresh.counts
    );

    // Delayed clean join device B (still in E1!) joins E2 AFTER all 4 incremental changes
    const uJoin2 = await unlockVaultV2({
      remote: v.remote,
      state: stateB,
      password: pwE2,
      recoveryCard: cut2.finalCardJson,
    });
    const engJoin2 = await SyncEngine.open(
      v.remote,
      stateB,
      uJoin2.session,
      diskB,
      false
    );
    const joinRes2 = await joinEpoch({
      engine: engJoin2,
      password: pwE2,
      secretKeyEncoded: cut2.skE,
      priorSession: v.session,
    });
    expect(joinRes2.status).toBe("completed");
    expect(stateB.files.get("beta-renamed.md")?.contentCommit?.path).toBe(
      "beta.md"
    );
    expect(stateB.files.get("renamed.md")?.contentCommit?.path).toBe(
      "alpha.md"
    );
    await assertE2Matrix(engJoin2, diskB.files);

    // Close and reopen delayed join device B IndexedDB -> verify offline with 0 remote requests
    stateB.close();
    const stateBReopen = await StateStore.open(stateBId);
    const spyJoin = withRemoteSpy(v.remote);
    const engJoin2Reopen = await SyncEngine.open(
      spyJoin.spyRemote,
      stateBReopen,
      uJoin2.session,
      diskB,
      false
    );
    await assertE2Matrix(engJoin2Reopen, diskB.files, spyJoin.counts);

    // E2 -> E3 cutover from initEng2, then delete ALL E2 objects
    trustedDisk(v.disk);
    const pwE3 = "pw-e3-matrix";
    const cut3 = await activateCutover(
      {
        remote: v.remote,
        st: v.st,
        session: uInit2.session,
        engine: initEng2,
        disk: v.disk,
        password: pwE2,
      },
      pwE3
    );
    const e3EpochId = cut3.act.session.epochId!;
    const { admissionKeyFor, rootRecordKeyFor } = await import(
      "../src/sync/epoch-ns"
    );
    const keepE2Control = new Set([
      rootRecordKeyFor(e2EpochId),
      admissionKeyFor(e2EpochId),
    ]);
    for (const obj of await v.remote.list(`wugan/e/${e2EpochId}/`)) {
      if (!keepE2Control.has(obj.key)) await v.remote.delete(obj.key);
    }
    expect((await v.remote.list(`wugan/e/${e2EpochId}/commits/`)).length).toBe(
      0
    );
    expect((await v.remote.list(`wugan/e/${e2EpochId}/blobs/`)).length).toBe(0);
    expect((await v.remote.list(`wugan/e/${e2EpochId}/heads/`)).length).toBe(0);
    expect(
      (await v.remote.list(`wugan/e/${e2EpochId}/snapshots/`)).length
    ).toBe(0);

    // Verify E3 root snapshot carries self-contained cross-epoch blame for all 4 notes
    const vrE3 = await verifyAndDecodeEpochRoot({
      remote: v.remote,
      metaKey: cut3.act.session.keys.metaKey,
      authKey: cut3.act.session.authKey,
      vaultId: cut3.act.session.vaultId,
      epoch: cut3.act.session.epoch!,
      epochId: e3EpochId,
      rootRecordKey: cut3.act.session.rootRecordKey!,
      rootRecordSha256: cut3.act.session.rootRecordSha256!,
    });
    expect(vrE3.snapshot.blame?.files["unchanged.md"]).toBeDefined();
    expect(vrE3.snapshot.blame?.files["renamed.md"]).toBeDefined();
    expect(vrE3.snapshot.blame?.files["beta-renamed.md"]).toBeDefined();
    expect(vrE3.snapshot.blame?.files["gamma.md"]).toBeDefined();

    const assertE3Matrix = async (
      eng: SyncEngine,
      diskFiles: Map<string, { data: Uint8Array; mtimeMs: number }>,
      checkOfflineRemote?: {
        get: number;
        head: number;
        list: number;
      }
    ) => {
      const readText = (p: string) =>
        new TextDecoder().decode(diskFiles.get(p)!.data);
      expect(readText("unchanged.md")).toBe(unchangedText);
      expect(readText("renamed.md")).toBe(alphaV2);
      expect(readText("beta-renamed.md")).toBe(betaE2);
      expect(readText("gamma.md")).toBe(gammaE2);

      const getBefore = checkOfflineRemote?.get ?? 0;
      const headBefore = checkOfflineRemote?.head ?? 0;
      const listBefore = checkOfflineRemote?.list ?? 0;

      const u = await readCurrentBlame(eng, "unchanged.md", {
        diskText: readText("unchanged.md"),
        offlineOnly: true,
      });
      expect(u?.estimated).toBe(false);
      expect(u?.origins.length).toBe(2);
      expect(u?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });

      const r = await readCurrentBlame(eng, "renamed.md", {
        diskText: readText("renamed.md"),
        offlineOnly: true,
      });
      expect(r?.estimated).toBe(false);
      expect(r?.origins.length).toBe(3);
      expect(r?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });
      expect(r?.origins[2]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevB,
      });

      const br = await readCurrentBlame(eng, "beta-renamed.md", {
        diskText: readText("beta-renamed.md"),
        offlineOnly: true,
      });
      expect(br?.estimated).toBe(false);
      expect(br?.origins.length).toBe(3);
      expect(br?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: "1",
        deviceId: e1DevA,
      });
      expect(br?.origins[2]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: e2EpochId,
        deviceId: e2DevA,
      });

      const g = await readCurrentBlame(eng, "gamma.md", {
        diskText: readText("gamma.md"),
        offlineOnly: true,
      });
      expect(g?.estimated).toBe(false);
      expect(g?.origins.length).toBe(2);
      expect(g?.origins[0]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: e2EpochId,
        deviceId: e2DevA,
      });
      expect(g?.origins[1]).toMatchObject({
        flag: BLAME_FLAG_CROSS_EPOCH,
        epoch: e2EpochId,
        deviceId: e2DevA,
      });

      if (checkOfflineRemote) {
        expect(checkOfflineRemote.get).toBe(getBefore);
        expect(checkOfflineRemote.head).toBe(headBefore);
        expect(checkOfflineRemote.list).toBe(listBefore);
      }
    };

    // Fresh E3 device
    const freshE3 = await openFreshE2Device(v.remote, cut3.finalCardJson, pwE3);
    const spyE3Fresh = withRemoteSpy(v.remote);
    const freshE3Offline = await SyncEngine.open(
      spyE3Fresh.spyRemote,
      freshE3.st,
      freshE3.session,
      freshE3.disk as never,
      false
    );
    await assertE3Matrix(freshE3Offline, freshE3.disk.files, spyE3Fresh.counts);

    // Clean join E3 device (from device B's E2 state)
    const uJoin3 = await unlockVaultV2({
      remote: v.remote,
      state: stateBReopen,
      password: pwE3,
      recoveryCard: cut3.finalCardJson,
    });
    const engJoin3 = await SyncEngine.open(
      v.remote,
      stateBReopen,
      uJoin3.session,
      diskB,
      false
    );
    const joinRes3 = await joinEpoch({
      engine: engJoin3,
      password: pwE3,
      secretKeyEncoded: cut3.skE,
      priorSession: uJoin2.session,
    });
    expect(joinRes3.status).toBe("completed");
    const spyE3Join = withRemoteSpy(v.remote);
    const engJoin3Offline = await SyncEngine.open(
      spyE3Join.spyRemote,
      stateBReopen,
      uJoin3.session,
      diskB,
      false
    );
    await assertE3Matrix(engJoin3Offline, diskB.files, spyE3Join.counts);

    freshImm.st.close();
    freshDelReopenSt.close();
    freshE3.st.close();
    stateBReopen.close();
    v.st.close();
  });

  test.each(["X-before-Y", "Y-before-X"] as const)(
    "concurrent put + rename (%s): delayed join, fresh, offline reopen (0 GET), converge -> E3 (delete E2)",
    async (orderMode) => {
      const v = await setupE1Vault(`pw-e1-conc-${orderMode}`);
      const e1DevA = v.engine.deviceId;
      const origText = "shared line 1\nshared line 2";
      const editedText = "shared line 1\nshared line 2\nadded by X";

      v.disk.files.set("a.md", { data: utf8(origText), mtimeMs: 1000 });
      await v.engine.push("a.md", utf8(origText), 1000);

      // Keep an E1 device B around for delayed clean join into E2 after concurrent ops
      const stateBId = `e1-conc-b-${crypto.randomUUID()}`;
      const stateB = await StateStore.open(stateBId);
      const diskB = memDisk();
      const engB = await SyncEngine.open(v.remote, stateB, v.session, diskB);
      await engB.pull();

      // E1 -> E2 cutover and delete ALL E1 data objects
      const pwE2 = `pw-e2-conc-${orderMode}`;
      const cut2 = await activateCutover(v, pwE2);
      const e2EpochId = cut2.act.session.epochId!;
      for (const obj of await v.remote.list("wugan/")) {
        const keep =
          obj.key.startsWith(`wugan/e/${e2EpochId}/`) ||
          obj.key === "wugan/vault-v2.json" ||
          obj.key === "wugan/key-wrap-v2.ndjson" ||
          obj.key === "wugan/key-wrap-v2.json" ||
          obj.key === "wugan/admission.ndjson";
        if (!keep) await v.remote.delete(obj.key);
      }

      const vrE2 = await verifyAndDecodeEpochRoot({
        remote: v.remote,
        metaKey: cut2.act.session.keys.metaKey,
        authKey: cut2.act.session.authKey,
        vaultId: cut2.act.session.vaultId,
        epoch: cut2.act.session.epoch!,
        epochId: e2EpochId,
        rootRecordKey: cut2.act.session.rootRecordKey!,
        rootRecordSha256: cut2.act.session.rootRecordSha256!,
      });
      const rootA = vrE2.snapshot.files.find((f) => f.path === "a.md")!;
      const rootAContentCommit = rootA.contentCommit ?? {
        ...rootA.lastCommit,
        path: "a.md",
      };
      expect(rootAContentCommit).toBeDefined();

      // Open two concurrent E2 devices starting from the exact same E2 root snapshot
      const dev1 = await openFreshE2Device(v.remote, cut2.finalCardJson, pwE2);
      const dev2 = await openFreshE2Device(v.remote, cut2.finalCardJson, pwE2);
      const [lo, hi] =
        dev1.engine.deviceId < dev2.engine.deviceId
          ? [dev1, dev2]
          : [dev2, dev1];
      const devX = orderMode === "X-before-Y" ? lo : hi;
      const devY = orderMode === "X-before-Y" ? hi : lo;
      const xDevId = devX.engine.deviceId;
      const xMtime = orderMode === "X-before-Y" ? 2000 : 3000;

      // Concurrent: X modifies a.md, Y renames original a.md -> a-renamed.md (neither pulls the other)
      devX.disk.files.set("a.md", { data: utf8(editedText), mtimeMs: xMtime });
      await devX.engine.push("a.md", utf8(editedText), xMtime);

      devY.disk.files.delete("a.md");
      devY.disk.files.set("a-renamed.md", {
        data: utf8(origText),
        mtimeMs: 1000,
      });
      await devY.engine.change({
        kind: "rename",
        from: "a.md",
        to: "a-renamed.md",
      });

      const { admissionKeyFor, rootRecordKeyFor } = await import(
        "../src/sync/epoch-ns"
      );
      const admKey = admissionKeyFor(e2EpochId);
      const admBefore = (await v.remote.get(admKey))!.body.byteLength;

      const withRemoteSpy = (remote: typeof v.remote) => {
        const counts = { get: 0, head: 0, list: 0 };
        const origGet = remote.get.bind(remote);
        const origHead = remote.head.bind(remote);
        const origList = remote.list.bind(remote);
        const spyRemote = Object.create(remote) as typeof v.remote;
        spyRemote.get = async (...args) => {
          counts.get += 1;
          return origGet(...args);
        };
        spyRemote.head = async (...args) => {
          counts.head += 1;
          return origHead(...args);
        };
        spyRemote.list = async (...args) => {
          counts.list += 1;
          return origList(...args);
        };
        return { spyRemote, counts };
      };

      const assertConcurrentE2 = async (
        eng: SyncEngine,
        st: StateStore,
        diskFiles: Map<string, { data: Uint8Array; mtimeMs: number }>,
        checkOffline?: { get: number; head: number; list: number }
      ) => {
        const g0 = checkOffline?.get ?? 0;
        const h0 = checkOffline?.head ?? 0;
        const l0 = checkOffline?.list ?? 0;

        const renamedDisk = new TextDecoder().decode(
          diskFiles.get("a-renamed.md")!.data
        );
        const modifiedDisk = new TextDecoder().decode(
          diskFiles.get("a.md")!.data
        );
        expect(renamedDisk).toBe(origText);
        expect(modifiedDisk).toBe(editedText);

        expect(st.files.get("a-renamed.md")?.contentCommit).toEqual(
          rootAContentCommit
        );
        const renBlame = await readCurrentBlame(eng, "a-renamed.md", {
          diskText: renamedDisk,
          offlineOnly: true,
        });
        expect(renBlame?.estimated).toBe(false);
        expect(renBlame?.origins.length).toBe(2);
        expect(renBlame?.origins[0]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });
        expect(renBlame?.origins[1]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });

        const modBlame = await readCurrentBlame(eng, "a.md", {
          diskText: modifiedDisk,
          offlineOnly: true,
        });
        expect(modBlame?.estimated).toBe(false);
        expect(modBlame?.origins.length).toBe(3);
        expect(modBlame?.origins[0]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });
        expect(modBlame?.origins[1]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });
        expect(modBlame?.origins[2]).toMatchObject({
          flag: BLAME_FLAG_EDIT,
          deviceId: xDevId,
        });
        expect(modBlame?.origins[2].epoch).toBeUndefined();

        if (checkOffline) {
          expect(checkOffline.get).toBe(g0);
          expect(checkOffline.head).toBe(h0);
          expect(checkOffline.list).toBe(l0);
        }
      };

      // Delayed clean join device B joins E2 after concurrent X + Y
      const uJoin2 = await unlockVaultV2({
        remote: v.remote,
        state: stateB,
        password: pwE2,
        recoveryCard: cut2.finalCardJson,
      });
      const engJoin2 = await SyncEngine.open(
        v.remote,
        stateB,
        uJoin2.session,
        diskB,
        false
      );
      const joinRes2 = await joinEpoch({
        engine: engJoin2,
        password: pwE2,
        secretKeyEncoded: cut2.skE,
        priorSession: v.session,
      });
      expect(joinRes2.status).toBe("completed");
      expect((await v.remote.get(admKey))!.body.byteLength).toBe(admBefore);
      await assertConcurrentE2(engJoin2, stateB, diskB.files);

      // Close and reopen delayed join device B IDB -> offline 0 GET/HEAD/LIST
      stateB.close();
      const stateBReopen = await StateStore.open(stateBId);
      const spyJoin = withRemoteSpy(v.remote);
      const engJoin2Offline = await SyncEngine.open(
        spyJoin.spyRemote,
        stateBReopen,
        uJoin2.session,
        diskB,
        false
      );
      await assertConcurrentE2(
        engJoin2Offline,
        stateBReopen,
        diskB.files,
        spyJoin.counts
      );

      // Delayed fresh E2 device (empty IDB & disk)
      const freshId = `e2-conc-fresh-${crypto.randomUUID()}`;
      const freshSt = await StateStore.open(freshId);
      const freshUnlock = await unlockVaultV2({
        remote: v.remote,
        state: freshSt,
        password: pwE2,
        recoveryCard: cut2.finalCardJson,
      });
      const freshDisk = memDisk();
      const freshEng = await SyncEngine.open(
        v.remote,
        freshSt,
        freshUnlock.session,
        freshDisk as never,
        false
      );
      const { initFreshEpochDevice } = await import(
        "../src/sync/epoch-fresh-init"
      );
      await initFreshEpochDevice({
        engine: freshEng,
        verifyLocalDiskEmpty: async () => freshDisk.files.size === 0,
      });
      expect((await v.remote.get(admKey))!.body.byteLength).toBe(admBefore);
      await assertConcurrentE2(freshEng, freshSt, freshDisk.files);

      // Close and reopen delayed fresh E2 device IDB -> offline 0 GET/HEAD/LIST
      freshSt.close();
      const freshReopenSt = await StateStore.open(freshId);
      const spyFresh = withRemoteSpy(v.remote);
      const freshReopenEng = await SyncEngine.open(
        spyFresh.spyRemote,
        freshReopenSt,
        freshUnlock.session,
        freshDisk as never,
        false
      );
      await assertConcurrentE2(
        freshReopenEng,
        freshReopenSt,
        freshDisk.files,
        spyFresh.counts
      );

      // Converge a.md in E2 by pushing a resolving edit from the reopened join device B (which already covers both X and Y)
      const uJoin2Reopen = await unlockVaultV2({
        remote: v.remote,
        state: stateBReopen,
        password: pwE2,
        recoveryCard: cut2.finalCardJson,
      });
      const engJoin2ForCut = await SyncEngine.open(
        v.remote,
        stateBReopen,
        uJoin2Reopen.session,
        diskB,
        false
      );
      const convergedText =
        "shared line 1\nshared line 2\nadded by X\nconverged by B";
      diskB.files.set("a.md", { data: utf8(convergedText), mtimeMs: 4000 });
      await engJoin2ForCut.push("a.md", utf8(convergedText), 4000);
      const e2JoinDevId = engJoin2ForCut.deviceId;
      trustedDisk(diskB);
      // Keep engJoin2ForCut's clean state
      const pwE3 = `pw-e3-conc-${orderMode}`;
      const cut3 = await activateCutover(
        {
          remote: v.remote,
          st: stateBReopen,
          session: uJoin2Reopen.session,
          engine: engJoin2ForCut,
          disk: diskB,
          password: pwE2,
        },
        pwE3
      );
      const e3EpochId = cut3.act.session.epochId!;

      // Delete ALL E2 data objects
      const keepE2Control = new Set([
        rootRecordKeyFor(e2EpochId),
        admissionKeyFor(e2EpochId),
      ]);
      for (const obj of await v.remote.list(`wugan/e/${e2EpochId}/`)) {
        if (!keepE2Control.has(obj.key)) await v.remote.delete(obj.key);
      }

      const assertE3Conc = async (
        eng: SyncEngine,
        diskFiles: Map<string, { data: Uint8Array; mtimeMs: number }>,
        checkOffline: { get: number; head: number; list: number }
      ) => {
        const g0 = checkOffline.get;
        const h0 = checkOffline.head;
        const l0 = checkOffline.list;
        const renText = new TextDecoder().decode(
          diskFiles.get("a-renamed.md")!.data
        );
        const modText = new TextDecoder().decode(diskFiles.get("a.md")!.data);
        expect(renText).toBe(origText);
        expect(modText).toBe(convergedText);

        const renBlame = await readCurrentBlame(eng, "a-renamed.md", {
          diskText: renText,
          offlineOnly: true,
        });
        expect(renBlame?.estimated).toBe(false);
        expect(renBlame?.origins.length).toBe(2);
        expect(renBlame?.origins[0]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });
        expect(renBlame?.origins[1]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });

        const modBlame = await readCurrentBlame(eng, "a.md", {
          diskText: modText,
          offlineOnly: true,
        });
        expect(modBlame?.estimated).toBe(false);
        expect(modBlame?.origins.length).toBe(4);
        expect(modBlame?.origins[0]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: "1",
          deviceId: e1DevA,
        });
        expect(modBlame?.origins[2]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: e2EpochId,
          deviceId: xDevId,
        });
        expect(modBlame?.origins[3]).toMatchObject({
          flag: BLAME_FLAG_CROSS_EPOCH,
          epoch: e2EpochId,
          deviceId: e2JoinDevId,
        });

        expect(checkOffline.get).toBe(g0);
        expect(checkOffline.head).toBe(h0);
        expect(checkOffline.list).toBe(l0);
      };

      // Fresh E3 offline restore
      const freshE3 = await openFreshE2Device(
        v.remote,
        cut3.finalCardJson,
        pwE3
      );
      const spyE3Fresh = withRemoteSpy(v.remote);
      const freshE3Off = await SyncEngine.open(
        spyE3Fresh.spyRemote,
        freshE3.st,
        freshE3.session,
        freshE3.disk as never,
        false
      );
      await assertE3Conc(freshE3Off, freshE3.disk.files, spyE3Fresh.counts);

      // Join E3 offline restore (from devX E2 state? Wait: use freshReopenSt which already matches E2 frontier)
      const uJoin3 = await unlockVaultV2({
        remote: v.remote,
        state: freshReopenSt,
        password: pwE3,
        recoveryCard: cut3.finalCardJson,
      });
      const engJoin3 = await SyncEngine.open(
        v.remote,
        freshReopenSt,
        uJoin3.session,
        freshDisk as never,
        false
      );
      const joinRes3 = await joinEpoch({
        engine: engJoin3,
        password: pwE3,
        secretKeyEncoded: cut3.skE,
        priorSession: freshUnlock.session,
      });
      expect(joinRes3.status).toBe("completed");
      const spyE3Join = withRemoteSpy(v.remote);
      const engJoin3Off = await SyncEngine.open(
        spyE3Join.spyRemote,
        freshReopenSt,
        uJoin3.session,
        freshDisk as never,
        false
      );
      await assertE3Conc(engJoin3Off, freshDisk.files, spyE3Join.counts);

      expect(e3EpochId).toBeTruthy();
      dev1.st.close();
      dev2.st.close();
      freshReopenSt.close();
      freshE3.st.close();
      stateBReopen.close();
      v.st.close();
    }
  );
});
