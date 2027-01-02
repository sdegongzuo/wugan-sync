import { afterAll, describe, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});

import { BLAME_FLAG_CROSS_EPOCH, decodeFileBlame } from "../src/core/blame";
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
});
