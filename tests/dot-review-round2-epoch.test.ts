import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import type { Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { decodeBytesBase64 } from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import {
  EpochFreshInitRefusedError,
  initFreshEpochDevice,
} from "../src/sync/epoch-fresh-init";
import {
  EPOCH_FRESH_INIT_MARKER_META_KEY,
  EPOCH_JOIN_MARKER_META_KEY,
  EPOCH_READY_FOR_SYNC_META_KEY,
  EpochJoinInProgressError,
  EpochJoinRequiredError,
  getEpochFreshInitMarker,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "../src/sync/epoch-join-guard";
import { admissionKeyFor, blobKeyFor } from "../src/sync/epoch-ns";
import { verifyAndDecodeEpochRoot } from "../src/sync/epoch-root";
import {
  authorizeEpochSweep,
  EpochSweepGateError,
  getEpochSweepTx,
  prepareEpochSweepPlan,
  runEpochSweep,
} from "../src/sync/epoch-sweep";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { restoreFiles } from "../tools/export";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
  setVersioning,
} from "./epoch-round2-helpers";

const hex64 = "a".repeat(64);

describe("dot 复审第 2 轮：fresh init / 导出 / 清扫 / join / owner", () => {
  it("跨纪元未 ready 与 fresh marker 残留普通 pull 拒绝；fresh init 分阶段断电续跑并原子写 ready", async () => {
    const v = await setupE1Vault("pw-fresh");
    await v.engine.push("keep-a.md", utf8("fresh-alpha"), 1000);
    await v.engine.push("keep-b.md", utf8("fresh-beta"), 1001);
    const act = await activateCutover(v, "pw-fresh-e2");

    const st = await StateStore.open(`fresh-dev-${crypto.randomUUID()}`);
    const u = await unlockVaultV2({
      remote: v.remote,
      state: st,
      password: "pw-fresh-e2",
      recoveryCard: act.finalCardJson,
    });
    const disk = memDisk();
    const eng = await SyncEngine.open(
      v.remote,
      st,
      u.session,
      disk as unknown as Disk,
      false
    );

    let unreadyRejected = false;
    try {
      await eng.pull();
    } catch (e) {
      unreadyRejected = e instanceof EpochJoinRequiredError;
    }
    expect(unreadyRejected).toBe(true);

    const origPull = eng.pull.bind(eng);
    let crashInjected = false;
    eng.pull = ((
      sig?: AbortSignal,
      permit?: { allowFreshInitMarker?: boolean; readOnlyRootLoad?: boolean }
    ) => {
      if (permit?.allowFreshInitMarker && !crashInjected) {
        crashInjected = true;
        return Promise.reject(
          new Error("simulated power loss after root disk apply")
        );
      }
      return origPull(sig, permit);
    }) as typeof eng.pull;

    await expect(
      initFreshEpochDevice({
        engine: eng,
        verifyLocalDiskEmpty: async () => disk.files.size === 0,
      })
    ).rejects.toThrow("simulated power loss");
    expect(crashInjected).toBe(true);

    const marker = await getEpochFreshInitMarker(st);
    expect(marker).toBeTruthy();
    expect(marker!.phase).toBe("disk-applied");
    expect(Object.keys(marker!.rootSeen).length).toBeGreaterThan(0);
    expect(await st.getMeta(EPOCH_READY_FOR_SYNC_META_KEY)).toBeUndefined();

    // marker 残留期间普通 pull 必须拒绝
    eng.pull = origPull;
    let markerPullRejected = false;
    try {
      await eng.pull();
    } catch (e) {
      markerPullRejected = e instanceof EpochJoinInProgressError;
    }
    expect(markerPullRejected).toBe(true);

    // 恢复路径不再要求磁盘仍为空（根文件已落盘），续跑至完成
    const res = await initFreshEpochDevice({
      engine: eng,
      verifyLocalDiskEmpty: async () => false,
    });
    expect(res).toEqual({ ready: true, resumed: true });
    expect(await getEpochFreshInitMarker(st)).toBeNull();
    const ready = await st.getMeta<{
      vaultId: string;
      epoch: number;
      epochId: string;
      rootRecordSha256: string;
    }>(EPOCH_READY_FOR_SYNC_META_KEY);
    expect(ready).toEqual({
      vaultId: u.session.vaultId,
      epoch: 2,
      epochId: u.session.epochId,
      rootRecordSha256: u.session.rootRecordSha256,
    });
    expect(decode(disk.files.get("keep-a.md")!.data)).toBe("fresh-alpha");
    expect(decode(disk.files.get("keep-b.md")!.data)).toBe("fresh-beta");
    await expect(eng.pull()).resolves.toBeDefined();
    st.close();
  }, 30000);

  it("fresh init 拒绝非空本地磁盘或 IDB 旧状态证据（C-BOUND-3 强制走 join）", async () => {
    const v = await setupE1Vault("pw-refuse");
    const act = await activateCutover(v, "pw-refuse-e2");

    // A. 磁盘有未同步本地文件
    const stA = await StateStore.open(`refuse-a-${crypto.randomUUID()}`);
    const uA = await unlockVaultV2({
      remote: v.remote,
      state: stA,
      password: "pw-refuse-e2",
      recoveryCard: act.finalCardJson,
    });
    const diskA = memDisk();
    diskA.files.set("unsynced-local.md", {
      data: utf8("local-only"),
      mtimeMs: 1,
    });
    const engA = await SyncEngine.open(
      v.remote,
      stA,
      uA.session,
      diskA as unknown as Disk,
      false
    );
    let probeDiskA = 0;
    let refusedA = false;
    try {
      await initFreshEpochDevice({
        engine: engA,
        verifyLocalDiskEmpty: async () => {
          probeDiskA++;
          return false;
        },
      });
    } catch (e) {
      refusedA = e instanceof EpochFreshInitRefusedError;
    }
    expect(refusedA).toBe(true);
    expect(probeDiskA).toBe(1);
    expect(await getEpochFreshInitMarker(stA)).toBeNull();
    stA.close();

    // B. 磁盘为空但 IDB 有 seen 旧状态证据 → 不采信磁盘为空回调，直接拒绝
    const stB = await StateStore.open(`refuse-b-${crypto.randomUUID()}`);
    const uB = await unlockVaultV2({
      remote: v.remote,
      state: stB,
      password: "pw-refuse-e2",
      recoveryCard: act.finalCardJson,
    });
    await stB.commit({ metaPut: { seen: { "old-device": 4 } } });
    const diskB = memDisk();
    const engB = await SyncEngine.open(
      v.remote,
      stB,
      uB.session,
      diskB as unknown as Disk,
      false
    );
    let probeDiskB = 0;
    let refusedB = false;
    try {
      await initFreshEpochDevice({
        engine: engB,
        verifyLocalDiskEmpty: async () => {
          probeDiskB++;
          return true;
        },
      });
    } catch (e) {
      refusedB = e instanceof EpochFreshInitRefusedError;
    }
    expect(refusedB).toBe(true);
    expect(probeDiskB).toBe(0);
    stB.close();
  }, 30000);

  it("游标按纪元 map：目标 E2 命名空间 bootstrap 不覆盖源 E1 游标，并发小 offset 事务合并不回退", async () => {
    const v = await setupE1Vault("pw-cmap");
    await v.engine.push("c1.md", utf8("c1"), 1);
    await v.engine.push("c2.md", utf8("c2"), 2);
    const mapBefore = await v.st.getAdmissionCursors();
    const e1Key = Object.keys(mapBefore).find((k) => k.endsWith(":1:root"))!;
    expect(e1Key).toBeTruthy();
    const e1Offset = mapBefore[e1Key].offset;

    await activateCutover(v, "pw-cmap-e2");
    const mapAfter = await v.st.getAdmissionCursors();
    expect(mapAfter[e1Key]).toBeTruthy();
    expect(mapAfter[e1Key].offset).toBe(e1Offset);
    const otherKeys = Object.keys(mapAfter).filter((k) => k !== e1Key);
    expect(
      otherKeys.some(
        (k) => k.includes(e1Key.split(":")[1]) && k.includes(":2:")
      )
    ).toBe(true);

    // 并发提交较小 offset：事务内 merge 不回退
    const oldPut = {
      mapKey: e1Key,
      cursor: {
        ...mapAfter[e1Key],
        offset: e1Offset - 1,
        lastLineSha256: hex64,
      },
    };
    await Promise.all([
      v.st.commit({ admissionCursorPut: oldPut }),
      v.st.commit({
        admissionCursorPut: { mapKey: e1Key, cursor: mapAfter[e1Key] },
      }),
    ]);
    expect((await v.st.getAdmissionCursors())[e1Key].offset).toBe(e1Offset);
    v.st.close();
  }, 30000);

  it("E2 只读导出：仅认证根装载即可完整导出全部文件且零远端写；导出中途切 E3 拒绝", async () => {
    const v = await setupE1Vault("pw-exp");
    await v.engine.push("docs/one.md", utf8("exported-one"), 100);
    await v.engine.push("docs/two.md", utf8("exported-two"), 200);
    const act = await activateCutover(v, "pw-exp-e2");

    // 不加 ready、不做 fresh init，直接用 restoreFiles 只读导出 E2 根
    let exportWrites = 0;
    const origPut = v.remote.put.bind(v.remote);
    const origAppend = v.remote.appendObject!.bind(v.remote);
    const origDelete = v.remote.delete.bind(v.remote);
    v.remote.put = async (...a) => {
      exportWrites++;
      return origPut(...a);
    };
    v.remote.appendObject = async (...a) => {
      exportWrites++;
      return origAppend(...a);
    };
    v.remote.delete = async (...a) => {
      exportWrites++;
      return origDelete(...a);
    };
    const out = await restoreFiles(v.remote, "pw-exp-e2", {
      recoveryCard: act.finalCardJson,
    });
    expect(exportWrites).toBe(0);
    expect(out.size).toBe(2);
    expect(decode(out.get("docs/one.md")!.data)).toBe("exported-one");
    expect(decode(out.get("docs/two.md")!.data)).toBe("exported-two");
    v.remote.put = origPut;
    v.remote.appendObject = origAppend;
    v.remote.delete = origDelete;

    // 预先把 E3 撤销推进到 COMMITTING，导出拉到 E2 commit 时触发激活 E3
    const e2Dev = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-exp-e2"
    );
    const e2Remote = e2Dev.st; // state handle for E2 source session
    void e2Remote;
    const prep3 = await prepareEpochCutover({
      remote: v.remote,
      state: e2Dev.st,
      session: e2Dev.session,
      newPassword: "pw-exp-e3",
      stage1SecretsConfirmed: true,
    });
    await freezeEpochCutover({
      remote: v.remote,
      state: e2Dev.st,
      sourceSession: e2Dev.session,
      password: "pw-exp-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    await buildEpochCutoverRoot({
      remote: v.remote,
      state: e2Dev.st,
      sourceSession: e2Dev.session,
      password: "pw-exp-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: e2Dev.st,
      password: "pw-exp-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: e2Dev.st,
      sourceSession: e2Dev.session,
      password: "pw-exp-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });

    const origGet = v.remote.get.bind(v.remote);
    const e2EpochId = e2Dev.session.epochId!;
    let e3SwitchInjected = false;
    const e2RootKey = e2Dev.session.rootRecordKey!;
    v.remote.get = async (key, opts) => {
      const res = await origGet(key, opts);
      if (!e3SwitchInjected && key === e2RootKey && res) {
        e3SwitchInjected = true;
        await sendEpochCutoverActivation({
          remote: v.remote,
          state: e2Dev.st,
          sourceSession: e2Dev.session,
          password: "pw-exp-e3",
          secretKeyEncoded: prep3.secretKeyEncoded,
        });
      }
      return res;
    };

    let exportRejectedAfterE3 = false;
    try {
      await restoreFiles(v.remote, "pw-exp-e2", {
        recoveryCard: act.finalCardJson,
      });
    } catch {
      exportRejectedAfterE3 = true;
    }
    expect(e3SwitchInjected).toBe(true);
    expect(exportRejectedAfterE3).toBe(true);
    e2Dev.st.close();
    v.st.close();
  }, 180000);

  it("清扫：认证根快照内被 T_now 覆盖文件的旧分片缺失 → runEpochSweep 零 DELETE；完成前版控非 disabled 拦截", async () => {
    const v = await setupE1Vault("pw-sw-root");
    for (let i = 0; i < 12; i++) {
      await v.engine.push(
        `files/f${i}.md`,
        utf8(`root-unique-content-${i}`),
        100 + i
      );
    }
    const act = await activateCutover(v, "pw-sw-root-e2");
    const e2Dev = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-sw-root-e2"
    );
    // 在 T_now 覆盖 f0.md，使旧 root blob 只存在于认证根快照中、不再属于 T_now tree.files
    await e2Dev.engine.push(
      "files/f0.md",
      utf8("new-e2-overwrite-content"),
      5000
    );

    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: e2Dev.st,
      session: e2Dev.session,
      retiredEpoch: 1,
    });
    expect(plan.candidateKeys.length).toBeGreaterThan(0);
    await authorizeEpochSweep({
      state: e2Dev.st,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });

    const vrRoot = await verifyAndDecodeEpochRoot({
      remote: v.remote,
      metaKey: e2Dev.session.keys.metaKey,
      ...(e2Dev.session.authKey ? { authKey: e2Dev.session.authKey } : {}),
      vaultId: e2Dev.session.vaultId,
      epoch: 2,
      epochId: e2Dev.session.epochId!,
      rootRecordSha256: e2Dev.session.rootRecordSha256!,
      ...(e2Dev.session.rootRecordKey
        ? { rootRecordKey: e2Dev.session.rootRecordKey }
        : {}),
    });
    const rootF0 = vrRoot.snapshot.files.find((f) => f.path === "files/f0.md");
    expect(rootF0).toBeTruthy();
    if (rootF0!.blob.kind !== "single")
      throw new Error("expected single root blob for f0.md");
    const rootBlobKey = blobKeyFor(rootF0!.blob.blobId, e2Dev.session.epochId);
    await v.remote.delete(rootBlobKey);

    let deleteCalls = 0;
    const origDelete = v.remote.delete.bind(v.remote);
    v.remote.delete = async (...a) => {
      deleteCalls++;
      return origDelete(...a);
    };
    let sweepRejected = false;
    try {
      await runEpochSweep({
        remote: v.remote,
        state: e2Dev.st,
        session: e2Dev.session,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      });
    } catch {
      sweepRejected = true;
    }
    expect(sweepRejected).toBe(true);
    expect(deleteCalls).toBe(0);
    v.remote.delete = origDelete;

    // 恢复分片后重新生成计划并验证第 4 时点（完成前 preSweepRecheck）拦截非 disabled 版控
    const v2 = await setupE1Vault("pw-sw-final");
    await v2.engine.push("a.md", utf8("sw-a"), 1);
    const act2 = await activateCutover(v2, "pw-sw-final-e2");
    const d2 = await openFreshE2Device(
      v2.remote,
      act2.finalCardJson,
      "pw-sw-final-e2"
    );
    const plan2 = await prepareEpochSweepPlan({
      remote: v2.remote,
      state: d2.st,
      session: d2.session,
      retiredEpoch: 1,
    });
    await authorizeEpochSweep({
      state: d2.st,
      sweepId: plan2.sweepId,
      planSha256: plan2.planSha256,
    });
    let flippedToSuspendedAfterDeletes = false;
    let remainingPlanned = plan2.candidateKeys.length;
    const v2DeleteOrig = v2.remote.delete.bind(v2.remote);
    v2.remote.delete = async (k, signal, etag) => {
      await v2DeleteOrig(k, signal, etag);
      if (plan2.candidateKeys.includes(k)) remainingPlanned--;
      if (remainingPlanned === 0 && !flippedToSuspendedAfterDeletes) {
        flippedToSuspendedAfterDeletes = true;
        setVersioning(v2.remote, "suspended");
      }
    };
    let finalGateRejected = false;
    try {
      await runEpochSweep({
        remote: v2.remote,
        state: d2.st,
        session: d2.session,
        sweepId: plan2.sweepId,
        planSha256: plan2.planSha256,
      });
    } catch (e) {
      finalGateRejected = e instanceof EpochSweepGateError;
    }
    expect(flippedToSuspendedAfterDeletes).toBe(true);
    expect(finalGateRejected).toBe(true);
    expect((await getEpochSweepTx(d2.st))?.status).toBe("active");
    e2Dev.st.close();
    d2.st.close();
    v.st.close();
    v2.st.close();
  }, 240000);

  it("join 按来源保全：oldPending/oldResolution 真实字节入 retainedUnrecovered 与 held，R 并发冲突自包含，已 admit Outbox 不重推", async () => {
    const v = await setupE1Vault("pw-join");
    await v.engine.push("base.md", utf8("base-content"), 100);
    // 已 admit 的旧 E1 commit（seq 1）
    const admE1Before = await (
      await import("../src/sync/admission-io")
    ).readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    const oldLocalDev = v.engine.deviceId;
    const admittedSha1 =
      admE1Before.state.admittedHashes.get(`${oldLocalDev}:1`) ??
      admE1Before.state.admittedHashes.values().next().value;
    // 找 admittedHashes 的键格式不确定时直接用 seq1 哈希重查
    const { admitHashKey } = await import("../src/sync/admission");
    const h1 = admE1Before.state.admittedHashes.get(
      admitHashKey(oldLocalDev, 1)
    )!;
    expect(h1).toBeTruthy();
    void admittedSha1;

    const act = await activateCutover(v, "pw-join-e2");

    // R 并发两个独立 E2 设备同时写 r-race.md（互不见对方）
    const rb1 = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-join-e2"
    );
    const rb2 = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-join-e2"
    );
    await Promise.all([
      rb1.engine.push("r-race.md", utf8("R-deviceB-version"), 7001),
      rb2.engine.push("r-race.md", utf8("R-deviceC-version"), 7002),
    ]);

    // 构造未 admit 的旧 Outbox 行（path 不在 R/本地 prior 中，仅存在于旧 Outbox）——这里放入本地磁盘以验证不盲推旧 commit
    const fakeBlob = {
      kind: "single",
      blobId: "1".repeat(64),
      plainSha256: "2".repeat(64),
      plainSize: 10,
      cipherSize: 44,
    };
    const alreadyAdmittedOutboxRow = {
      state: "BlobsUploaded",
      seq: 1,
      createdAtMs: 50,
      blobs: [],
      ops: [
        {
          kind: "put",
          path: "ghost-already-admitted.md",
          blob: fakeBlob,
          mtimeMs: 50,
        },
      ],
      commitSent: true,
      gcEpoch: 0,
      commitBytesSha256: h1,
    };
    await v.st.commit({ outbox: [alreadyAdmittedOutboxRow as never] });

    // oldPending 与 oldResolution 保全
    const pendBytes = utf8("PENDING-REAL-BYTES-XYZ");
    v.disk.files.set("pending-held.md", { data: pendBytes, mtimeMs: 4444 });
    await v.st.commit({
      pending: [
        {
          opId: "pend-op-1",
          op: {
            kind: "put",
            path: "pending-held.md",
            blob: fakeBlob,
            mtimeMs: 4444,
          },
          createdAtMs: 4444,
        },
      ] as never,
      metaPut: {
        resolution: {
          entryId: "res-1",
          phase: "prepared",
          path: "res-held.md",
          nextBytes: utf8("RESOLUTION-REAL-BYTES-ABC"),
          copyBytes: utf8("COPY-BYTES-DEF"),
          copyPath: "res-held.md.wugan-conflict.md",
          diskSha256: null,
          mainSha256: hex64,
          now: 4455,
        },
      },
    });

    const engE2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.act.session,
      v.disk as unknown as Disk,
      false
    );
    const jres = await joinEpoch({
      engine: engE2,
      password: "pw-join-e2",
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jres.status).toBe("completed");

    const retained =
      (await v.st.getMeta<RetainedUnrecoveredRecord[]>(
        RETAINED_UNRECOVERED_META_KEY
      )) ?? [];
    const pendRec = retained.find(
      (r) => r.sourceKind === "oldPending" && r.path === "pending-held.md"
    );
    const resRec = retained.find(
      (r) => r.sourceKind === "oldResolution" && r.path === "res-held.md"
    );
    expect(pendRec).toBeTruthy();
    expect(pendRec!.unrecovered).toBe(false);
    expect(decode(decodeBytesBase64(pendRec!.inlineBytesBase64!))).toBe(
      "PENDING-REAL-BYTES-XYZ"
    );
    expect(resRec).toBeTruthy();
    expect(decode(decodeBytesBase64(resRec!.inlineBytesBase64!))).toBe(
      "RESOLUTION-REAL-BYTES-ABC"
    );
    expect(resRec!.copyInlineBase64).toBeTruthy();
    expect(decode(decodeBytesBase64(resRec!.copyInlineBase64!))).toBe(
      "COPY-BYTES-DEF"
    );

    const conflicts = v.st.getConflicts();
    expect(
      conflicts.some(
        (c) => c.path === "pending-held.md" && c.mode === "local-held"
      )
    ).toBe(true);
    expect(
      conflicts.some((c) => c.path === "res-held.md" && c.mode === "local-held")
    ).toBe(true);
    const rRaceHeld = conflicts.filter(
      (c) => c.path === "r-race.md" && c.mode === "local-held"
    );
    expect(rRaceHeld.length).toBeGreaterThanOrEqual(1);
    expect(
      rRaceHeld.some(
        (c) => (c.current as { inlineBase64?: string }).inlineBase64
      )
    ).toBe(true);

    // 已 admit 旧 Outbox 路径不因 Outbox 而凭空重放成新纪元文件
    expect(v.st.files.has("ghost-already-admitted.md")).toBe(false);
    expect(v.disk.files.has("ghost-already-admitted.md")).toBe(false);

    // ready 四元组已写、marker 已清，普通 pull 可用
    expect(await v.st.getMeta(EPOCH_JOIN_MARKER_META_KEY)).toBeUndefined();
    const ready = await v.st.getMeta(EPOCH_READY_FOR_SYNC_META_KEY);
    expect(ready).toBeTruthy();
    await expect(engE2.pull()).resolves.toBeDefined();
    v.st.close();
    rb1.st.close();
    rb2.st.close();
  }, 240000);
});
