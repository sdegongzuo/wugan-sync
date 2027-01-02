import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import type { Commit } from "../src/core/schema";
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { from64 } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import {
  admissionChainOriginHex,
  buildAdmissionRow,
  computeAdmissionState,
  EpochFrozenError,
  verifyAdmissionBytes,
} from "../src/sync/admission";
import {
  confirmAndBootstrapAdmission,
  freezeAdmission,
  openAdmission,
  readAdmission,
} from "../src/sync/admission-io";
import {
  expandAdmissionLines,
  initialManifestPartKey,
  uploadInitialAdmitsManifest,
} from "../src/sync/admission-manifest";
import { resolveConflictWithRemote } from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch, resumeEpochJoin } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import {
  EPOCH_FRESH_INIT_MARKER_META_KEY,
  EPOCH_SUPERSEDED_JOIN_BOX_META_KEY,
  getEpochFreshInitMarker,
  getEpochJoinMarker,
  type RetainedUnrecoveredRecord,
} from "../src/sync/epoch-join-guard";
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  admissionKeyFor,
  headLogsRootFor,
} from "../src/sync/epoch-ns";
import {
  EpochTreeConflictError,
  foldTreeFromCommits,
} from "../src/sync/epoch-root";
import {
  authorizeEpochSweep,
  EpochSweepGateError,
  prepareEpochSweepPlan,
  preSweepRecheck,
  runEpochSweep,
} from "../src/sync/epoch-sweep";
import * as outbox from "../src/sync/outbox";
import { createSnapshot } from "../src/sync/snapshot-manager";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
  vaultV2GenesisPath,
} from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  ossRemote,
  setupE1Vault,
  setVersioning,
} from "./epoch-round2-helpers";

function toAB(b: Bytes): ArrayBuffer {
  return new Uint8Array(b).buffer as ArrayBuffer;
}

async function setupUnbootstrappedE1(password = "pw-unboot-r3") {
  const remote = ossRemote();
  const st = await StateStore.open("r3-unboot-" + crypto.randomUUID());
  await prepareVaultV2Draft({
    state: st,
    password,
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({ remote, state: st, password });
  const session = out.session;
  const disk = memDisk();
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return { remote, st, session, engine, disk, password };
}

function trackWrites(remote: ReturnType<typeof ossRemote>) {
  const c = { put: 0, append: 0, del: 0 };
  const op = remote.put.bind(remote);
  const oa = remote.appendObject!.bind(remote);
  const od = remote.delete.bind(remote);
  remote.put = (async (...a: Parameters<typeof remote.put>) => {
    c.put++;
    return op(...a);
  }) as typeof remote.put;
  remote.appendObject = (async (
    ...a: Parameters<NonNullable<typeof remote.appendObject>>
  ) => {
    c.append++;
    return oa(...a);
  }) as NonNullable<typeof remote.appendObject>;
  remote.delete = (async (...a: Parameters<typeof remote.delete>) => {
    c.del++;
    return od(...a);
  }) as typeof remote.delete;
  return c;
}

async function cleanCutoverDevice(
  v: Awaited<ReturnType<typeof setupE1Vault>>,
  label: string
) {
  const st = await StateStore.open(
    "r3-cdev-" + label + "-" + crypto.randomUUID()
  );
  await st.commit({ vaultId: v.session.vaultId });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    v.remote,
    st,
    v.session,
    disk as unknown as Disk,
    false
  );
  await engine.pull();
  return {
    remote: v.remote,
    st,
    session: v.session,
    engine,
    disk,
    password: v.password,
  };
}

async function fullCutoverFrom(
  params: {
    remote: ReturnType<typeof ossRemote>;
    state: StateStore;
    session: Awaited<ReturnType<typeof setupE1Vault>>["session"];
  },
  newPw: string
) {
  const prep = await prepareEpochCutover({
    remote: params.remote,
    state: params.state,
    session: params.session,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  await freezeEpochCutover({
    remote: params.remote,
    state: params.state,
    sourceSession: params.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  const rb = await buildEpochCutoverRoot({
    remote: params.remote,
    state: params.state,
    sourceSession: params.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  await confirmEpochCutoverFinalCard({
    state: params.state,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmedByUser: true,
  });
  await enterEpochCutoverCommitting({
    remote: params.remote,
    state: params.state,
    sourceSession: params.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmFinalCardBackedUp: true,
  });
  const act = await sendEpochCutoverActivation({
    remote: params.remote,
    state: params.state,
    sourceSession: params.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return {
    prep,
    rb,
    cardJson: rb.finalCardJson,
    act,
    skE: prep.secretKeyEncoded,
    newPw,
  };
}

describe("dot 第 3 轮复审：纯同步层真实链路与故障注入", () => {
  it("P0-2 E2 已认证未 ready（含残留 fresh marker）时 engine 与 outbox 全部写入口零远端写；fresh 完成后放行", async () => {
    const v = await setupE1Vault("pw-p02-e1");
    await v.engine.push("base.md", utf8("base"), 10);
    const act = await activateCutover(v, "pw-p02-e2");
    const stB = await StateStore.open("r3-p02-" + crypto.randomUUID());
    const uB = await unlockVaultV2({
      remote: v.remote,
      state: stB,
      password: "pw-p02-e2",
      recoveryCard: act.finalCardJson,
    });
    const diskB = memDisk();
    const engB = await SyncEngine.open(
      v.remote,
      stB,
      uB.session,
      diskB as unknown as Disk,
      false
    );
    diskB.files.set("x.md", { data: utf8("x-local"), mtimeMs: 5 });
    const c = trackWrites(v.remote);
    let attempts = 0;
    const expectAllRejected = async (label: string) => {
      const before = { ...c };
      const ops: Array<() => Promise<unknown>> = [
        () => engB.push("x.md", utf8("x-local"), 5),
        () => engB.pushResolution("x.md", utf8("x-local"), 5),
        () => engB.change({ kind: "delete", path: "base.md" }),
        () =>
          engB.applyBatch([
            { path: "x.md", data: utf8("x-local"), mtimeMs: 5 },
          ]),
        () => engB.recover(),
        () => engB.pull(),
        () =>
          outbox.publish(engB, {
            path: "x.md",
            data: utf8("x-local"),
            mtimeMs: 5,
          }),
        () =>
          outbox.publishMany(engB, [
            { path: "x.md", data: utf8("x-local"), mtimeMs: 5 },
          ]),
        () => outbox.resume(engB),
      ];
      for (const fn of ops) {
        attempts++;
        await expect(fn(), label).rejects.toThrow();
      }
      expect(c.put, label).toBe(before.put);
      expect(c.append, label).toBe(before.append);
      expect(c.del, label).toBe(before.del);
    };
    await expectAllRejected("no-ready-no-marker");
    await stB.commit({
      metaPut: {
        [EPOCH_FRESH_INIT_MARKER_META_KEY]: {
          vaultId: uB.session.vaultId,
          epoch: uB.session.epoch,
          epochId: uB.session.epochId,
          rootRecordSha256: uB.session.rootRecordSha256,
          rootSeen: {},
          phase: "prepared",
        },
      },
    });
    await expectAllRejected("leftover-fresh-marker");
    expect(attempts).toBe(18);
    diskB.files.clear();
    await initFreshEpochDevice({
      engine: engB,
      verifyLocalDiskEmpty: async () => diskB.files.size === 0,
    });
    const afterC = trackWrites(v.remote);
    await engB.push("after-ready.md", utf8("ok"), 99);
    expect(afterC.put + afterC.append).toBeGreaterThan(0);
  }, 30_000);

  it("P0-2 E1 旧会话在 E2 激活后 push/pull 被远端有效纪元核对拒绝且 E1 无新 Head/commit 写入", async () => {
    const v = await setupE1Vault("pw-p02-old-e1");
    await v.engine.push("base.md", utf8("base"), 10);
    const vc = await cleanCutoverDevice(v, "p02");
    await activateCutover(vc, "pw-p02-new-e2");
    const headsBefore = (await v.remote.list(headLogsRootFor(), {})).length;
    const c = trackWrites(v.remote);
    await expect(
      v.engine.push("stale.md", utf8("stale"), 11)
    ).rejects.toThrow();
    await expect(v.engine.pull()).rejects.toThrow();
    expect(c.put).toBe(0);
    expect(c.append).toBe(0);
    expect((await v.remote.list(headLogsRootFor(), {})).length).toBe(
      headsBefore
    );
  }, 30_000);

  it("P1-1 baseFloors 65 个历史设备超首行 2048 字节自动外部化进不可变清单，bootstrap 一次成功且 frontier 完整", async () => {
    const v = await setupUnbootstrappedE1("pw-floors-e1");
    const devIds: string[] = [];
    for (let i = 0; i < 65; i++) {
      const devId =
        "hist-dev-" +
        String(i).padStart(3, "0") +
        "-uuid-like-suffix-abcdef123456";
      devIds.push(devId);
      const stD = await StateStore.open(
        "r3-fdev-" + i + "-" + crypto.randomUUID()
      );
      await stD.commit({ deviceId: devId, vaultId: v.session.vaultId });
      const dD = memDisk();
      const eD = await SyncEngine.open(
        v.remote,
        stD,
        { ...v.session },
        dD as unknown as Disk,
        false
      );
      await eD.push("hist-" + i + ".md", utf8("hist-body-" + i), 100 + i);
    }
    expect(devIds.length).toBe(65);
    const res = await confirmAndBootstrapAdmission({
      remote: v.remote,
      state: v.st,
      session: v.session,
    });
    expect(res.state.status).toBe("PUBLISHING");
    const rawObj = await v.remote.get(admissionKeyFor());
    expect(rawObj).toBeTruthy();
    const raw = new Uint8Array(rawObj!.body);
    const firstNl = raw.indexOf(10);
    expect(firstNl + 1).toBeGreaterThan(0);
    expect(firstNl + 1).toBeLessThanOrEqual(2048);
    const authKey = v.session.authKey!;
    const phys = await verifyAdmissionBytes(raw as Bytes, authKey, {
      expectedEpoch: 1,
    });
    expect(phys[0].row.type).toBe("bootstrap");
    if (phys[0].row.type !== "bootstrap") throw new Error("expected bootstrap");
    expect(phys[0].row.initialAdmitsManifest).toBeTruthy();
    expect(phys[0].row.baseFloors).toEqual({});
    const st = computeAdmissionState(
      await expandAdmissionLines(v.remote, phys)
    );
    for (const d of devIds) expect(st.admittedSeq[d]).toBe(1);

    const mRef = await uploadInitialAdmitsManifest(v.remote, [], undefined, {
      "floor-dev-a": 7,
      "floor-dev-b": 12,
    });
    const { bytes: bRow } = await buildAdmissionRow(
      authKey,
      await admissionChainOriginHex(),
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: {},
        initialAdmitsManifest: mRef,
      },
      { epoch: 1, epochId: null, opId: crypto.randomUUID(), ts: Date.now() }
    );
    const p2 = await verifyAdmissionBytes(bRow, authKey, { expectedEpoch: 1 });
    const cs2 = computeAdmissionState(await expandAdmissionLines(v.remote, p2));
    expect(cs2.admittedSeq["floor-dev-a"]).toBe(7);
    expect(cs2.admittedSeq["floor-dev-b"]).toBe(12);
  }, 30_000);

  it("P1-1 快照门禁区分：锁在但未收敛拒绝；bootstrap 收敛后 E1 正常生成快照", async () => {
    const v = await setupUnbootstrappedE1("pw-snap-lock");
    await v.engine.push("s1.md", utf8("s1"), 1);
    const origAppend = v.remote.appendObject!.bind(v.remote);
    let injectedBootFail = false;
    v.remote.appendObject = async (key, pos, body, signal) => {
      if (!injectedBootFail && key === admissionKeyFor()) {
        injectedBootFail = true;
        throw new Error("injected bootstrap admit failure after lock");
      }
      return origAppend(key, pos, body, signal);
    };
    await expect(
      confirmAndBootstrapAdmission({
        remote: v.remote,
        state: v.st,
        session: v.session,
      })
    ).rejects.toThrow("injected bootstrap admit failure");
    v.remote.appendObject = origAppend;
    expect(injectedBootFail).toBe(true);
    expect(await v.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY)).toBeTruthy();
    await expect(createSnapshot(v.engine)).rejects.toThrow("迁移锁");
    await confirmAndBootstrapAdmission({
      remote: v.remote,
      state: v.st,
      session: v.session,
    });
    const snapName = await createSnapshot(v.engine);
    const snapObj = await v.remote.get(snapName);
    expect(snapObj).toBeTruthy();
  }, 30_000);

  it("P1-2 FROZEN 下已 admit 未落账 Outbox 零远端写确认、新写拒绝；open 后恢复", async () => {
    const v = await setupE1Vault("pw-p12-e1");
    await v.engine.push("f1.md", utf8("v1"), 1);
    const origCommit = v.st.commit.bind(v.st);
    let crashInjected = false;
    v.st.commit = async (batch) => {
      if (!crashInjected && batch.removeOutbox?.length && batch.seen) {
        crashInjected = true;
        throw new Error("simulated power loss before Outbox local ack");
      }
      return origCommit(batch);
    };
    v.disk.files.set("f2.md", { data: utf8("v2-body"), mtimeMs: 2 });
    await expect(v.engine.push("f2.md", utf8("v2-body"), 2)).rejects.toThrow(
      "simulated power loss"
    );
    v.st.commit = origCommit;
    expect(crashInjected).toBe(true);
    expect(await v.st.outbox()).toHaveLength(1);
    await freezeAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { rotationId: "rot-p12", targetEpoch: 2, targetEpochId: "ep-p12-tgt" }
    );
    const c = trackWrites(v.remote);
    await outbox.resume(v.engine);
    expect(c.put).toBe(0);
    expect(c.append).toBe(0);
    expect(await v.st.outbox()).toHaveLength(0);
    expect((await v.st.getSeen())?.[v.engine.deviceId]).toBe(2);
    await expect(v.engine.push("f3.md", utf8("v3"), 3)).rejects.toBeInstanceOf(
      EpochFrozenError
    );
    expect(c.put).toBe(0);
    expect(c.append).toBe(0);
    expect(await v.st.outbox()).toHaveLength(0);
    await openAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { rotationId: "rot-p12" }
    );
    await v.engine.push("f4.md", utf8("v4"), 4);
    expect(c.put + c.append).toBeGreaterThan(0);
  }, 30_000);

  it("P1-3a 已 admit put(B) 未本地落账（真 P=A/L=B），E2 合法删除后 join 不复活 B", async () => {
    const v = await setupE1Vault("pw-p13a-e1");
    await v.engine.push("doc.md", utf8("A-original"), 1);
    const shaA = v.st.files.get("doc.md")!.blob.plainSha256;
    const origCommit = v.st.commit.bind(v.st);
    let crashInjected = false;
    v.st.commit = async (batch) => {
      if (!crashInjected && batch.removeOutbox?.length && batch.seen) {
        crashInjected = true;
        throw new Error("power-loss before ack");
      }
      return origCommit(batch);
    };
    v.disk.files.set("doc.md", { data: utf8("B-admitted-body"), mtimeMs: 10 });
    await expect(
      v.engine.push("doc.md", utf8("B-admitted-body"), 10)
    ).rejects.toThrow("power-loss");
    v.st.commit = origCommit;
    expect(crashInjected).toBe(true);
    const ob = await v.st.outbox();
    expect(ob).toHaveLength(1);
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(shaA);
    const admOld = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    expect(
      admOld.state.admittedHashes.get(v.engine.deviceId + ":" + ob[0].seq)
    ).toBe(ob[0].commitBytesSha256);

    const vc = await cleanCutoverDevice(v, "p13a");
    const act = await activateCutover(vc, "pw-p13a-e2");
    const e2d = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p13a-e2"
    );
    await e2d.engine.pull();
    await e2d.engine.change({ kind: "delete", path: "doc.md" });
    expect(decode(v.disk.files.get("doc.md")!.data)).toBe("B-admitted-body");
    const engJoin = await SyncEngine.open(
      v.remote,
      v.st,
      act.act.session,
      v.disk as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJoin,
      password: "pw-p13a-e2",
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    expect(v.st.files.get("doc.md")).toBeUndefined();
    expect(v.disk.files.get("doc.md")).toBeUndefined();
  }, 30_000);

  it("P1-3b 已 admit delete 未本地落账，E2 重建同名文件后 join 不误删 R 新文件", async () => {
    const v = await setupE1Vault("pw-p13b-e1");
    await v.engine.push("keep.md", utf8("A-before-delete"), 1);
    const origCommit = v.st.commit.bind(v.st);
    let crashInjected = false;
    v.st.commit = async (batch) => {
      if (!crashInjected && batch.removeOutbox?.length) {
        crashInjected = true;
        throw new Error("power-loss before delete ack");
      }
      return origCommit(batch);
    };
    await expect(
      v.engine.change({ kind: "delete", path: "keep.md" })
    ).rejects.toThrow("power-loss");
    v.st.commit = origCommit;
    expect(crashInjected).toBe(true);
    expect(await v.st.outbox()).toHaveLength(1);
    v.disk.files.delete("keep.md");

    const vc = await cleanCutoverDevice(v, "p13b");
    const act = await activateCutover(vc, "pw-p13b-e2");
    const e2d = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p13b-e2"
    );
    await e2d.engine.pull();
    await e2d.engine.push("keep.md", utf8("R-recreated-body"), 555);

    const engJoin = await SyncEngine.open(
      v.remote,
      v.st,
      act.act.session,
      v.disk as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJoin,
      password: "pw-p13b-e2",
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    expect(v.st.files.get("keep.md")).toBeTruthy();
    expect(decode(v.disk.files.get("keep.md")!.data)).toBe("R-recreated-body");
  }, 30_000);

  it("P1-4 maximal tips：A/B 并发被 M 覆盖后不阻断，未覆盖仍抛冲突；E2 已解决并发→E3 建根成功", async () => {
    const mkCommit = (
      dev: string,
      seq: number,
      seen: Record<string, number>,
      blobId: string
    ): Commit => ({
      formatVersion: 1,
      vaultId: "vault-mk",
      deviceId: dev,
      seq,
      seen,
      createdAtMs: seq * 100,
      ops: [
        {
          kind: "put",
          path: "t.md",
          mtimeMs: seq * 100,
          blob: {
            kind: "single",
            blobId: blobId.padEnd(64, "0"),
            plainSha256: blobId.padEnd(64, "a").slice(0, 64),
            plainSize: 4,
            cipherSize: 38,
          },
        },
      ],
    });
    const cA = mkCommit("devA", 1, {}, "aa");
    const cB = mkCommit("devB", 1, {}, "bb");
    const cM = mkCommit("devA", 2, { devA: 1, devB: 1 }, "cc");
    expect(() =>
      foldTreeFromCommits({
        commits: [cA, cB],
        baseFiles: new Map(),
        baseSeen: {},
      })
    ).toThrow(EpochTreeConflictError);
    const foldedOk = foldTreeFromCommits({
      commits: [cA, cB, cM],
      baseFiles: new Map(),
      baseSeen: {},
    });
    expect(foldedOk.files.get("t.md")?.blob).toBeTruthy();

    const v = await setupE1Vault("pw-p14-e1");
    const act2 = await activateCutover(v, "pw-p14-e2");
    const e2a = await openFreshE2Device(
      v.remote,
      act2.finalCardJson,
      "pw-p14-e2"
    );
    await e2a.engine.push("race.bin", utf8("base-binary-payload"), 90);
    const e2b = await openFreshE2Device(
      v.remote,
      act2.finalCardJson,
      "pw-p14-e2"
    );
    await e2b.engine.pull();
    e2a.disk.files.set("race.bin", {
      data: utf8("local-uncommitted-binary-edit"),
      mtimeMs: 999,
    });
    await e2b.engine.push("race.bin", utf8("remote-admitted-binary-edit"), 101);
    await e2a.engine.pull();
    expect(e2a.st.getConflicts().length).toBeGreaterThan(0);
    for (const c of [...e2a.st.getConflicts()]) {
      await resolveConflictWithRemote(e2a.engine, c.id);
    }
    expect(e2a.st.getConflicts().length).toBe(0);
    const prep3 = await prepareEpochCutover({
      remote: v.remote,
      state: e2a.st,
      session: e2a.session,
      newPassword: "pw-p14-e3",
      stage1SecretsConfirmed: true,
    });
    await freezeEpochCutover({
      remote: v.remote,
      state: e2a.st,
      sourceSession: e2a.session,
      password: "pw-p14-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    const root3 = await buildEpochCutoverRoot({
      remote: v.remote,
      state: e2a.st,
      sourceSession: e2a.session,
      password: "pw-p14-e3",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    expect(root3.rootFingerprint.length).toBeGreaterThan(0);
  }, 30_000);

  it("P1-4 R 同路径 3 个并发版本 A/B/C：held conflicts 中包含每个版本真实字节（含 B）", async () => {
    const v = await setupE1Vault("pw-p14-3-e1");
    await v.engine.push("base.md", utf8("base"), 1);
    const stJ = await StateStore.open("r3-tri-join-" + crypto.randomUUID());
    const diskJ = memDisk();
    const e1tmp = await SyncEngine.open(
      v.remote,
      stJ,
      v.session,
      diskJ as unknown as Disk,
      false
    );
    await e1tmp.pull();
    const act = await activateCutover(v, "pw-p14-3-e2");
    const d1 = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p14-3-e2"
    );
    const d2 = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p14-3-e2"
    );
    const d3 = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p14-3-e2"
    );
    await Promise.all([
      d1.engine.push("tri.md", utf8("TRI-PLAIN-A"), 11),
      d2.engine.push("tri.md", utf8("TRI-PLAIN-B"), 12),
      d3.engine.push("tri.md", utf8("TRI-PLAIN-C"), 13),
    ]);
    const engJ = await SyncEngine.open(
      v.remote,
      stJ,
      act.act.session,
      diskJ as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJ,
      password: "pw-p14-3-e2",
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    const texts = new Set<string>();
    for (const c of stJ.getConflicts().filter((x) => x.path === "tri.md")) {
      const curB = await stJ.readConflictVersionBytes(c.id, "current");
      if (curB) texts.add(decode(curB));
      const othB = await stJ.readConflictVersionBytes(c.id, "other");
      if (othB) texts.add(decode(othB));
    }
    expect(texts.has("TRI-PLAIN-A")).toBe(true);
    expect(texts.has("TRI-PLAIN-B")).toBe(true);
    expect(texts.has("TRI-PLAIN-C")).toBe(true);
  }, 30_000);

  it("P1-4 rename/delete 结构冲突保全：E1 本地编辑与 R rename 不丢本地编辑字节", async () => {
    const v = await setupE1Vault("pw-str-e1");
    await v.engine.push("struct.md", utf8("STRUCT-BASE"), 1);
    const vc = await cleanCutoverDevice(v, "str");
    const act = await activateCutover(vc, "pw-str-e2");
    const dR = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-str-e2"
    );
    await dR.engine.pull();
    await dR.engine.change({
      kind: "rename",
      from: "struct.md",
      to: "struct-r.md",
    });
    v.disk.files.set("struct.md", {
      data: utf8("LOCAL-STRUCT-EDIT"),
      mtimeMs: 999,
    });
    const engJ = await SyncEngine.open(
      v.remote,
      v.st,
      act.act.session,
      v.disk as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJ,
      password: "pw-str-e2",
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    const foundOnDisk = [...v.disk.files.entries()].some(
      ([, val]) => decode(val.data) === "LOCAL-STRUCT-EDIT"
    );
    let foundInConflicts = false;
    for (const c of v.st.getConflicts()) {
      const curB = await v.st.readConflictVersionBytes(c.id, "current");
      const othB = await v.st.readConflictVersionBytes(c.id, "other");
      if (
        (curB && decode(curB) === "LOCAL-STRUCT-EDIT") ||
        (othB && decode(othB) === "LOCAL-STRUCT-EDIT")
      ) {
        foundInConflicts = true;
        break;
      }
    }
    expect(foundOnDisk || foundInConflicts).toBe(true);
  }, 30_000);

  it("P1-6a E2 fresh marker 残留跨 E3 激活后 join 完成原子清旧 marker 并可普通 pull", async () => {
    const v = await setupE1Vault("pw-p16-e1");
    await v.engine.push("p16-base.md", utf8("base16"), 1);
    const vc = await cleanCutoverDevice(v, "p16");
    const stF = await StateStore.open("r3-fmark-" + crypto.randomUUID());
    await stF.commit({ vaultId: v.session.vaultId });
    const dF = memDisk();
    const act2 = await activateCutover(vc, "pw-p16-e2");
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: stF,
      password: "pw-p16-e2",
      recoveryCard: act2.finalCardJson,
    });
    await stF.commit({
      metaPut: {
        [EPOCH_FRESH_INIT_MARKER_META_KEY]: {
          vaultId: uE2.session.vaultId,
          epoch: 2,
          epochId: uE2.session.epochId,
          rootRecordSha256: uE2.session.rootRecordSha256,
          rootSeen: {},
          phase: "prepared",
        },
      },
    });
    const e2Clean = await openFreshE2Device(
      v.remote,
      act2.finalCardJson,
      "pw-p16-e2"
    );
    const cut3 = await fullCutoverFrom(
      { remote: v.remote, state: e2Clean.st, session: e2Clean.session },
      "pw-p16-e3"
    );
    const uE3 = await unlockVaultV2({
      remote: v.remote,
      state: stF,
      password: "pw-p16-e3",
      recoveryCard: cut3.cardJson,
    });
    const engE3 = await SyncEngine.open(
      v.remote,
      stF,
      uE3.session,
      dF as unknown as Disk,
      false
    );
    expect(await getEpochFreshInitMarker(stF)).toBeTruthy();
    await expect(engE3.pull()).rejects.toThrow();
    const jr = await joinEpoch({
      engine: engE3,
      password: "pw-p16-e3",
      secretKeyEncoded: cut3.skE,
      priorSession: uE2.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    expect(await getEpochFreshInitMarker(stF)).toBeNull();
    await expect(engE3.pull()).resolves.toBeTruthy();
  }, 30_000);

  it("P1-6b E2 未完成 join 盒跨 E3：resume 明确拒绝，joinEpoch 归档旧盒并基于当前文件完成 E3 join", async () => {
    const v = await setupE1Vault("pw-p16b-e1");
    await v.engine.push("keep-box.md", utf8("box-base"), 1);
    const vc = await cleanCutoverDevice(v, "p16b");
    const stB = await StateStore.open("r3-e2box-" + crypto.randomUUID());
    await stB.commit({ vaultId: v.session.vaultId });
    const dB = memDisk();
    const e1B = await SyncEngine.open(
      v.remote,
      stB,
      v.session,
      dB as unknown as Disk,
      false
    );
    await e1B.pull();
    const act2 = await activateCutover(vc, "pw-p16b-e2");
    const skE2 = act2.skE;

    const uE2B = await unlockVaultV2({
      remote: v.remote,
      state: stB,
      password: "pw-p16b-e2",
      recoveryCard: act2.finalCardJson,
    });
    const e2EngB = await SyncEngine.open(
      v.remote,
      stB,
      uE2B.session,
      dB as unknown as Disk,
      false
    );
    dB.files.set("local-pre-box.md", {
      data: utf8("PRE-BOX-EDIT"),
      mtimeMs: 555,
    });
    const origAppendE2 = v.remote.appendObject!.bind(v.remote);
    let crashedJoinBox = false;
    v.remote.appendObject = async (key, pos, body, signal) => {
      if (!crashedJoinBox && key === admissionKeyFor(uE2B.session.epochId)) {
        crashedJoinBox = true;
        throw new Error("injected mid-join crash after box install");
      }
      return origAppendE2(key, pos, body, signal);
    };
    await expect(
      joinEpoch({
        engine: e2EngB,
        password: "box-pw-e2-local",
        secretKeyEncoded: skE2,
        priorSession: v.session,
        confirmDeletes: false,
      })
    ).rejects.toThrow("injected mid-join crash after box install");
    v.remote.appendObject = origAppendE2;
    expect(crashedJoinBox).toBe(true);
    expect(await getEpochJoinMarker(stB)).toBeTruthy();
    dB.files.set("local-unsynced.md", {
      data: utf8("KEEP-LOCAL-UNSYNCED"),
      mtimeMs: 777,
    });

    const e2Clean = await openFreshE2Device(
      v.remote,
      act2.finalCardJson,
      "pw-p16b-e2"
    );
    const cut3 = await fullCutoverFrom(
      { remote: v.remote, state: e2Clean.st, session: e2Clean.session },
      "pw-p16b-e3"
    );
    const uE3 = await unlockVaultV2({
      remote: v.remote,
      state: stB,
      password: "pw-p16b-e3",
      recoveryCard: cut3.cardJson,
    });
    const e3Eng = await SyncEngine.open(
      v.remote,
      stB,
      uE3.session,
      dB as unknown as Disk,
      false
    );
    await expect(
      resumeEpochJoin({
        engine: e3Eng,
        password: "box-pw-e2-local",
        secretKeyEncoded: skE2,
        priorSession: uE2B.session,
      })
    ).rejects.toThrow("旧纪元的未完成 join");

    const done = await joinEpoch({
      engine: e3Eng,
      password: "box-pw-e3-local",
      secretKeyEncoded: cut3.skE,
      priorSession: uE2B.session,
      confirmDeletes: true,
    });
    expect(done.status).toBe("completed");
    expect(await stB.getMeta(EPOCH_SUPERSEDED_JOIN_BOX_META_KEY)).toBeTruthy();
    const localKept = await dB.read("local-unsynced.md");
    expect(localKept && decode(localKept.data)).toBe("KEEP-LOCAL-UNSYNCED");
    await expect(e3Eng.pull()).resolves.toBeTruthy();
  }, 30_000);

  it("P1-7 resetSyncIndex 保留 admissionCursors 钉扎并在远端回退到合法旧 MAC 前缀时拒绝；unbind 仍清", async () => {
    const v = await setupE1Vault("pw-p17-e1");
    await v.engine.push("c1.md", utf8("c1"), 1);
    const key = admissionKeyFor();
    const earlyObj = await v.remote.get(key);
    const earlyBytes = new Uint8Array(earlyObj!.body);
    await v.engine.push("c2.md", utf8("c2"), 2);
    await v.engine.push("c3.md", utf8("c3"), 3);
    const before = await v.st.getAdmissionCursors();
    expect(Object.keys(before).length).toBeGreaterThan(0);
    await v.st.resetSyncIndex();
    const after = await v.st.getAdmissionCursors();
    expect(after).toEqual(before);

    await v.remote.put(key, toAB(earlyBytes), "application/octet-stream");
    await expect(
      readAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        { full: true }
      )
    ).rejects.toThrow(/回退|游标|前缀/);
    const cursorsAfterFail = await v.st.getAdmissionCursors();
    expect(cursorsAfterFail).toEqual(before);
    await v.st.unbindRemote();
    expect(await v.st.getAdmissionCursors()).toEqual({});
  }, 30_000);

  it("P1-7 manifestCache：分片被删/篡改后全量复核绕过缓存抛错，增量缓存读取仍可用", async () => {
    const v = await setupE1Vault("pw-p17m-e1");
    const authKey = v.session.authKey!;
    const mRef = await uploadInitialAdmitsManifest(v.remote, [
      {
        deviceId: "man-dev-1",
        seq: 1,
        commitKey: "wugan/commits/man-dev-1/000000000001.json.gz.enc",
        commitSha256: "a".repeat(64),
      },
    ]);
    const { bytes: bBytes } = await buildAdmissionRow(
      authKey,
      await admissionChainOriginHex(),
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: {},
        initialAdmitsManifest: mRef,
      },
      { epoch: 1, epochId: null, opId: crypto.randomUUID(), ts: Date.now() }
    );
    await v.remote.put(
      admissionKeyFor(),
      toAB(bBytes),
      "application/octet-stream"
    );
    const phys = await verifyAdmissionBytes(bBytes, authKey, {
      expectedEpoch: 1,
    });
    const first = await expandAdmissionLines(v.remote, phys);
    expect(first.length).toBe(2);
    const partKey = initialManifestPartKey(mRef.manifestSha256, 0);
    await v.remote.delete(partKey);
    const cached = await expandAdmissionLines(v.remote, phys);
    expect(cached.length).toBe(2);
    await expect(
      expandAdmissionLines(v.remote, phys, undefined, { bypassCache: true })
    ).rejects.toThrow(/清单/);
    await expect(
      readAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        { full: true }
      )
    ).rejects.toThrow(/清单/);
  }, 30_000);

  it("P1-8 清扫本机 ready/fresh/join marker 门禁与批次全量复核后版控翻转 0 DELETE 拦截", async () => {
    const v = await setupE1Vault("pw-p18-e1");
    await v.engine.push("sw-a.md", utf8("sw-a"), 1);
    await v.engine.push("sw-b.md", utf8("sw-b"), 2);
    const vc = await cleanCutoverDevice(v, "p18");
    const act = await activateCutover(vc, "pw-p18-e2");
    const e2Fresh = await openFreshE2Device(
      v.remote,
      act.finalCardJson,
      "pw-p18-e2"
    );

    const stNR = await StateStore.open("r3-nr-" + crypto.randomUUID());
    const uNR = await unlockVaultV2({
      remote: v.remote,
      state: stNR,
      password: "pw-p18-e2",
      recoveryCard: act.finalCardJson,
    });
    await expect(
      preSweepRecheck({
        remote: v.remote,
        state: stNR,
        session: uNR.session,
        retiredEpoch: 1,
      })
    ).rejects.toThrow(/ready/);

    await e2Fresh.st.commit({
      metaPut: {
        [EPOCH_FRESH_INIT_MARKER_META_KEY]: {
          vaultId: e2Fresh.session.vaultId,
          epoch: e2Fresh.session.epoch,
          epochId: e2Fresh.session.epochId,
          rootRecordSha256: e2Fresh.session.rootRecordSha256,
          rootSeen: {},
          phase: "prepared",
        },
      },
    });
    await expect(
      preSweepRecheck({
        remote: v.remote,
        state: e2Fresh.st,
        session: e2Fresh.session,
        retiredEpoch: 1,
      })
    ).rejects.toThrow(/fresh/);
    await e2Fresh.st.commit({
      metaDelete: [EPOCH_FRESH_INIT_MARKER_META_KEY],
    });

    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: e2Fresh.st,
      session: e2Fresh.session,
      retiredEpoch: 1,
    });
    expect(plan.candidateKeys.length).toBeGreaterThan(0);
    await authorizeEpochSweep({
      state: e2Fresh.st,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });

    let genesisReadsInSweep = 0;
    let flippedInBatchRecheck = false;
    let deleteCalls = 0;
    const origGet = v.remote.get.bind(v.remote);
    const origDel = v.remote.delete.bind(v.remote);
    v.remote.get = (async (...a: Parameters<typeof v.remote.get>) => {
      const res = await origGet(...a);
      if (a[0] === vaultV2GenesisPath) {
        genesisReadsInSweep++;
        if (genesisReadsInSweep === 4 && !flippedInBatchRecheck) {
          flippedInBatchRecheck = true;
          setVersioning(v.remote, "suspended");
        }
      }
      return res;
    }) as typeof v.remote.get;
    v.remote.delete = (async (...a: Parameters<typeof v.remote.delete>) => {
      deleteCalls++;
      return origDel(...a);
    }) as typeof v.remote.delete;

    await expect(
      runEpochSweep({
        remote: v.remote,
        state: e2Fresh.st,
        session: e2Fresh.session,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    expect(flippedInBatchRecheck).toBe(true);
    expect(deleteCalls).toBe(0);
  }, 30_000);
});
