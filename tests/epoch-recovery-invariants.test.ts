import { afterAll, describe, expect, it, vi } from "vitest";
import type { Commit } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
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
  commitKeyFor,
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
  derivePriorSessionForJoin,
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

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});
describe("第 3 轮恢复不变量（原 round3）", () => {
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
      if (phys[0].row.type !== "bootstrap")
        throw new Error("expected bootstrap");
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
      const p2 = await verifyAdmissionBytes(bRow, authKey, {
        expectedEpoch: 1,
      });
      const cs2 = computeAdmissionState(
        await expandAdmissionLines(v.remote, p2)
      );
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
      await expect(
        v.engine.push("f3.md", utf8("v3"), 3)
      ).rejects.toBeInstanceOf(EpochFrozenError);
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
      v.disk.files.set("doc.md", {
        data: utf8("B-admitted-body"),
        mtimeMs: 10,
      });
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
      expect(decode(v.disk.files.get("keep.md")!.data)).toBe(
        "R-recreated-body"
      );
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
      await e2b.engine.push(
        "race.bin",
        utf8("remote-admitted-binary-edit"),
        101
      );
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
      expect(
        await stB.getMeta(EPOCH_SUPERSEDED_JOIN_BOX_META_KEY)
      ).toBeTruthy();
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
});

describe("第 4 轮恢复不变量（原 round4）", () => {
  async function cutoverDevice(
    v: Awaited<ReturnType<typeof setupE1Vault>>,
    label: string
  ) {
    const st = await StateStore.open(
      "r4-cdev-" + label + "-" + crypto.randomUUID()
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

  async function cutoverFromDevice(
    device: {
      remote: Awaited<ReturnType<typeof setupE1Vault>>["remote"];
      st: StateStore;
      session: Awaited<ReturnType<typeof setupE1Vault>>["session"];
    },
    newPw: string
  ) {
    const prep = await prepareEpochCutover({
      remote: device.remote,
      state: device.st,
      session: device.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    await freezeEpochCutover({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const rb = await buildEpochCutoverRoot({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: device.st,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    const act = await sendEpochCutoverActivation({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    return { cardJson: rb.finalCardJson, skE: prep.secretKeyEncoded, act };
  }

  async function runPutDeleteConcurrent(
    mutatorId: string,
    deleterId: string,
    label: string
  ) {
    const pwE2 = "pw-r4-p01-" + label + "-e2";
    const v = await setupE1Vault("pw-r4-p01-" + label + "-e1");
    const dA = utf8("A-root-version");
    await v.engine.push("doc.md", dA, 1);
    v.disk.files.set("doc.md", { data: dA, mtimeMs: 1 });
    const vc = await cutoverDevice(v, "p01-" + label);
    const act = await activateCutover(vc, pwE2);
    const e2B = await openFreshE2Device(v.remote, act.finalCardJson, pwE2);
    const e2C = await openFreshE2Device(v.remote, act.finalCardJson, pwE2);
    await e2B.st.commit({ metaPut: { deviceId: mutatorId } });
    e2B.engine.deviceId = mutatorId;
    await e2C.st.commit({ metaPut: { deviceId: deleterId } });
    e2C.engine.deviceId = deleterId;
    expect(decode((await e2B.disk.read("doc.md"))!.data)).toBe(
      "A-root-version"
    );
    expect(decode((await e2C.disk.read("doc.md"))!.data)).toBe(
      "A-root-version"
    );
    const bText = "B-modified-content-" + label;
    const bBody = utf8(bText);
    const shaB = await sha256(bBody);
    e2B.disk.files.set("doc.md", { data: bBody, mtimeMs: 100 });
    await e2B.engine.push("doc.md", bBody, 100);
    e2C.disk.files.delete("doc.md");
    await e2C.engine.change({ kind: "delete", path: "doc.md" });
    await e2B.engine.pull();
    expect(e2B.st.files.get("doc.md")?.blob.plainSha256).toBe(shaB);
    expect(decode((await e2B.disk.read("doc.md"))!.data)).toBe(bText);
    expect(e2C.st.files.get("doc.md")).toBeUndefined();
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: act.finalCardJson,
    });
    const engJoin = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJoin,
      password: pwE2,
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(shaB);
    expect(decode((await v.disk.read("doc.md"))!.data)).toBe(bText);
    expect(v.st.getConflicts().filter((c) => c.path === "doc.md")).toHaveLength(
      0
    );
  }

  async function runCrossEpochCleanAlignResume(
    label: string,
    userNewEdit: boolean
  ) {
    const pwE2 = "pw-r4-p02-" + label + "-e2";
    const pwE3 = "pw-r4-p02-" + label + "-e3";
    const v = await setupE1Vault("pw-r4-p02-" + label + "-e1");
    const dA = utf8("A-old-local");
    await v.engine.push("doc.md", dA, 1);
    v.disk.files.set("doc.md", { data: dA, mtimeMs: 1 });
    const c = await cutoverDevice(v, "p02-" + label);
    expect(decode((await c.disk.read("doc.md"))!.data)).toBe("A-old-local");
    const bText = "B-remote-confirmed-" + label;
    const dB = utf8(bText);
    const shaB = await sha256(dB);
    c.disk.files.set("doc.md", { data: dB, mtimeMs: 2 });
    await c.engine.push("doc.md", dB, 2);
    const act2 = await activateCutover(c, pwE2);
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: act2.finalCardJson,
    });
    expect(decode((await v.disk.read("doc.md"))!.data)).toBe("A-old-local");
    const origApply = v.disk.apply.bind(v.disk);
    let crashInjected = false;
    let applyProbe = 0;
    v.disk.apply = async (op, content, _expected?: string | null) => {
      if (op.kind === "put" && op.path === "doc.md") {
        applyProbe++;
        if (!crashInjected) {
          crashInjected = true;
          throw new Error("power-loss-before-clean-align-apply");
        }
      }
      return origApply(op, content);
    };
    const engJoin2 = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as unknown as Disk,
      false
    );
    await expect(
      joinEpoch({
        engine: engJoin2,
        password: pwE2,
        secretKeyEncoded: act2.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-loss-before-clean-align-apply");
    expect(crashInjected).toBe(true);
    expect(applyProbe).toBeGreaterThan(0);
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(shaB);
    expect(decode((await v.disk.read("doc.md"))!.data)).toBe("A-old-local");
    let expectedText = bText;
    let expectedSha = shaB;
    if (userNewEdit) {
      const dC = utf8("C-user-new-edit-" + label);
      v.disk.files.set("doc.md", { data: dC, mtimeMs: 50 });
      expectedText = "C-user-new-edit-" + label;
      expectedSha = await sha256(dC);
    }
    const e2Clean = await openFreshE2Device(v.remote, act2.finalCardJson, pwE2);
    expect(decode((await e2Clean.disk.read("doc.md"))!.data)).toBe(bText);
    const cut3 = await cutoverFromDevice(
      { remote: v.remote, st: e2Clean.st, session: e2Clean.session },
      pwE3
    );
    const uE3 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE3,
      recoveryCard: cut3.cardJson,
    });
    const engJoin3 = await SyncEngine.open(
      v.remote,
      v.st,
      uE3.session,
      v.disk as unknown as Disk,
      false
    );
    const admBefore = (
      await readAdmission(
        { remote: v.remote, state: v.st, session: uE3.session },
        { full: true }
      )
    ).state;
    const beforeSum = Object.values(admBefore.admittedSeq).reduce(
      (a, b) => a + b,
      0
    );
    const jr3 = await joinEpoch({
      engine: engJoin3,
      password: pwE3,
      secretKeyEncoded: cut3.skE,
      priorSession: uE2.session,
      confirmDeletes: true,
    });
    expect(jr3.status).toBe("completed");
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(
      userNewEdit ? shaB : expectedSha
    );
    expect(decode((await v.disk.read("doc.md"))!.data)).toBe(expectedText);
    if (userNewEdit)
      expect(JSON.stringify(v.st.getConflicts())).toContain(
        `"mode":"local-held"`
      );
    if (userNewEdit)
      expect(JSON.stringify(v.st.getConflicts())).toContain(expectedSha);
    expect(await v.st.getMeta(EPOCH_SUPERSEDED_JOIN_BOX_META_KEY)).toBeTruthy();
    const admAfter = (
      await readAdmission(
        { remote: v.remote, state: v.st, session: uE3.session },
        { full: true }
      )
    ).state;
    const afterSum = Object.values(admAfter.admittedSeq).reduce(
      (a, b) => a + b,
      0
    );
    const newDev = await v.st.deviceId();
    if (userNewEdit) {
      expect(admAfter.admittedSeq[newDev] ?? 0).toBe(0);
      expect(afterSum).toBe(beforeSum);
    } else {
      expect(admAfter.admittedSeq[newDev] ?? 0).toBe(0);
      expect(afterSum).toBe(beforeSum);
    }
  }

  async function setupAdmittedUnacked(pwE1: string) {
    const v = await setupE1Vault(pwE1);
    const dA = utf8("A-base");
    v.disk.files.set("doc.md", { data: dA, mtimeMs: 1 });
    await v.engine.push("doc.md", dA, 1);
    const origCommit = v.st.commit.bind(v.st);
    let crashInjected = false;
    v.st.commit = async (batch) => {
      if (!crashInjected && batch.removeOutbox?.length && batch.seen) {
        crashInjected = true;
        throw new Error("power-loss-before-outbox-ack");
      }
      return origCommit(batch);
    };
    const dB = utf8("B-admitted-unacked");
    v.disk.files.set("doc.md", { data: dB, mtimeMs: 10 });
    await expect(v.engine.push("doc.md", dB, 10)).rejects.toThrow(
      "power-loss-before-outbox-ack"
    );
    v.st.commit = origCommit;
    expect(crashInjected).toBe(true);
    const rows = await v.st.outbox();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.commitBytes).toBeTruthy();
    expect(row.commitBytesSha256).toBe(
      await sha256(new Uint8Array(row.commitBytes as Uint8Array))
    );
    return { v, row, dB };
  }

  describe("dot 第 4 轮复审：P0/P1 同步层真实链路", () => {
    it("P0-1 新纪元 R 树并发 put/delete 按 Modify > Delete，两种 deviceId 顺序均与普通 E2 节点一致", async () => {
      await runPutDeleteConcurrent(
        "00000000-0000-4000-8000-000000000001",
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        "mutator-first"
      );
      await runPutDeleteConcurrent(
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        "00000000-0000-4000-8000-000000000001",
        "deleter-first"
      );
    }, 30_000);

    it("P0-2 断电停在 clean-align 落盘前跨 E3 join：E3 仍为 B 且无 A 新 admit，磁盘最终 B", async () => {
      await runCrossEpochCleanAlignResume("unchanged", false);
    }, 30_000);

    it("P0-2 断电后用户真实新编辑跨 E3 join 保全新字节为 held 且不覆盖远端 B", async () => {
      await runCrossEpochCleanAlignResume("newedit", true);
    }, 30_000);

    it("P1-2a 缺 priorSession 无法证明 admit 时挂起且不静默重推，补 priorSession 后恢复", async () => {
      const pwE2 = "pw-r4-p12a-e2";
      const { v, row, dB } = await setupAdmittedUnacked("pw-r4-p12a-e1");
      const c = await cutoverDevice(v, "p12a");
      const act = await activateCutover(c, pwE2);
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act.finalCardJson,
      });
      const eng = await SyncEngine.open(
        v.remote,
        v.st,
        uE2.session,
        v.disk as unknown as Disk,
        false
      );
      const adm0 = (
        await readAdmission(
          { remote: v.remote, state: v.st, session: uE2.session },
          { full: true }
        )
      ).state;
      await expect(
        joinEpoch({
          engine: eng,
          password: pwE2,
          secretKeyEncoded: act.skE,
          confirmDeletes: true,
        })
      ).rejects.toThrow(/无法核实是否已在旧纪元 admit/);
      const afterFail = await v.st.outbox();
      expect(afterFail).toHaveLength(1);
      expect(afterFail[0].seq).toBe(row.seq);
      const adm1 = (
        await readAdmission(
          { remote: v.remote, state: v.st, session: uE2.session },
          { full: true }
        )
      ).state;
      expect(adm1.lastOffset).toBe(adm0.lastOffset);
      expect(adm1.admittedSeq[eng.deviceId] ?? 0).toBe(
        adm0.admittedSeq[eng.deviceId] ?? 0
      );
      const done = await joinEpoch({
        engine: eng,
        password: pwE2,
        secretKeyEncoded: act.skE,
        priorSession: v.session,
        confirmDeletes: true,
      });
      expect(done.status).toBe("completed");
      expect(await v.st.outbox()).toHaveLength(0);
      expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(dB));
      const adm2 = (
        await readAdmission(
          { remote: v.remote, state: v.st, session: uE2.session },
          { full: true }
        )
      ).state;
      expect(adm2.lastOffset).toBe(adm0.lastOffset);
    }, 30_000);

    it("P1-2b 远端旧 commit 对象被清扫后，本机冻结 commitBytes 仍恢复已 admit 的 P 基线", async () => {
      const pwE2 = "pw-r4-p12b-e2";
      const { v, row, dB } = await setupAdmittedUnacked("pw-r4-p12b-e1");
      const c = await cutoverDevice(v, "p12b");
      const act = await activateCutover(c, pwE2);
      const ck = commitKeyFor(v.engine.deviceId, row.seq, v.session.epochId);
      expect(await v.remote.get(ck)).toBeTruthy();
      await v.remote.delete(ck);
      expect(await v.remote.get(ck)).toBeNull();
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act.finalCardJson,
      });
      const eng = await SyncEngine.open(
        v.remote,
        v.st,
        uE2.session,
        v.disk as unknown as Disk,
        false
      );
      let ckGets = 0;
      const origGet = v.remote.get.bind(v.remote);
      v.remote.get = (async (key: string, opts?: { signal?: AbortSignal }) => {
        if (key === ck) ckGets++;
        return origGet(key, opts);
      }) as typeof v.remote.get;
      const done = await joinEpoch({
        engine: eng,
        password: pwE2,
        secretKeyEncoded: act.skE,
        priorSession: v.session,
        confirmDeletes: true,
      });
      v.remote.get = origGet;
      expect(done.status).toBe("completed");
      expect(ckGets).toBe(0);
      expect(await v.st.outbox()).toHaveLength(0);
      expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(dB));
      expect(decode((await v.disk.read("doc.md"))!.data)).toBe(
        "B-admitted-unacked"
      );
    }, 30_000);
  });
});

describe("第 5 轮恢复不变量（原 round5）", () => {
  async function readDiskBytes(
    disk: {
      read?: (p: string) => Promise<{ data: Bytes; mtimeMs: number } | null>;
    },
    path: string
  ): Promise<Bytes> {
    const r = await disk.read?.(path);
    if (!r) throw new Error("missing disk file " + path);
    return r.data;
  }

  async function cutoverDevice(
    v: Awaited<ReturnType<typeof setupE1Vault>>,
    label: string
  ) {
    const st = await StateStore.open(
      "r5-cdev-" + label + "-" + crypto.randomUUID()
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

  async function cutoverFromDevice(
    device: {
      remote: Awaited<ReturnType<typeof setupE1Vault>>["remote"];
      st: StateStore;
      session: Awaited<ReturnType<typeof setupE1Vault>>["session"];
    },
    newPw: string
  ) {
    const prep = await prepareEpochCutover({
      remote: device.remote,
      state: device.st,
      session: device.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    await freezeEpochCutover({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const rb = await buildEpochCutoverRoot({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: device.st,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    const act = await sendEpochCutoverActivation({
      remote: device.remote,
      state: device.st,
      sourceSession: device.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    return { cardJson: rb.finalCardJson, skE: prep.secretKeyEncoded, act };
  }

  describe("dot 第 5 轮复审：同步层反例回归", () => {
    it.each([
      ["planned", "unchanged"],
      ["planned", "delete"],
      ["planned", "modify"],
      ["applied", "delete"],
      ["applied", "modify"],
      ["admitted", "delete"],
      ["admitted", "modify"],
      ["settled", "delete"],
      ["settled", "modify"],
    ])(
      "三方合并 M 跨 E3 接续 %s → %s",
      async (stage, action) => {
        const pwE1 = "pw-r5-p01a-e1";
        const pwE2 = "pw-r5-p01a-e2";
        const pwE3 = "pw-r5-p01a-e3";
        const v = await setupE1Vault(pwE1);
        const baseText = "line1=A\nline2=A";
        const base = utf8(baseText);
        await v.engine.push("doc.md", base, 1);
        v.disk.files.set("doc.md", { data: base, mtimeMs: 1 });
        const c = await cutoverDevice(v, "p01a");
        const rText = "line1=A\nline2=R";
        const rBytes = utf8(rText);
        c.disk.files.set("doc.md", { data: rBytes, mtimeMs: 2 });
        await c.engine.push("doc.md", rBytes, 2);
        const act2 = await activateCutover(c, pwE2);
        const uE2 = await unlockVaultV2({
          remote: v.remote,
          state: v.st,
          password: pwE2,
          recoveryCard: act2.finalCardJson,
        });
        const lText = "line1=L\nline2=A";
        const lBytes = utf8(lText);
        v.disk.files.set("doc.md", { data: lBytes, mtimeMs: 50 });
        const origApply = v.disk.apply.bind(v.disk);
        let crashInjected = false;
        let applyProbe = 0;
        v.disk.apply = async (op, content) => {
          if (op.kind === "put" && op.path === "doc.md") {
            applyProbe++;
            if (stage === "planned" && !crashInjected) {
              crashInjected = true;
              throw new Error("power-loss-before-merge-apply");
            }
          }
          return origApply(op, content);
        };
        const commit = v.st.commit.bind(v.st);
        const save = v.st.writeEpochJoinBoxMarker.bind(v.st);
        v.st.commit = async (batch) => {
          if (
            stage === "admitted" &&
            batch.removeOutbox?.length &&
            batch.seen
          ) {
            crashInjected = true;
            throw new Error("power-loss-before-merge-apply");
          }
          return commit(batch);
        };
        v.st.writeEpochJoinBoxMarker = async (args) => {
          const plan = (
            args.planIndex as { paths: Record<string, { stage: string }> }
          )?.paths["doc.md"];
          if (
            (stage === "applied" && plan?.stage === "replay-queued") ||
            (stage === "settled" && plan?.stage === "done")
          ) {
            crashInjected = true;
            throw new Error("power-loss-before-merge-apply");
          }
          return save(args);
        };
        const engJoin2 = await SyncEngine.open(
          v.remote,
          v.st,
          uE2.session,
          v.disk as unknown as Disk,
          false
        );
        await expect(
          joinEpoch({
            engine: engJoin2,
            password: pwE2,
            secretKeyEncoded: act2.skE,
            priorSession: v.session,
            confirmDeletes: true,
          })
        ).rejects.toThrow("power-loss-before-merge-apply");
        expect(crashInjected).toBe(true);
        expect(applyProbe).toBeGreaterThan(0);
        v.st.commit = commit;
        v.st.writeEpochJoinBoxMarker = save;
        const merged = "line1=L\nline2=R";
        const published = stage === "admitted" || stage === "settled";
        expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(
          await sha256(stage === "settled" ? utf8(merged) : rBytes)
        );
        expect(decode(await readDiskBytes(v.disk, "doc.md"))).toBe(
          stage === "planned" ? lText : merged
        );
        const e2Clean = await openFreshE2Device(
          v.remote,
          act2.finalCardJson,
          pwE2
        );
        expect(decode(await readDiskBytes(e2Clean.disk, "doc.md"))).toBe(
          published ? merged : rText
        );
        const modified = "line1=" + (published ? "L" : "A") + "\nline2=E3";
        if (action === "delete") {
          e2Clean.disk.files.delete("doc.md");
          await e2Clean.engine.change({ kind: "delete", path: "doc.md" });
        } else if (action === "modify") {
          e2Clean.disk.files.set("doc.md", {
            data: utf8(modified),
            mtimeMs: 100,
          });
          await e2Clean.engine.push("doc.md", utf8(modified), 100);
        }
        const cut3 = await cutoverFromDevice(
          { remote: v.remote, st: e2Clean.st, session: e2Clean.session },
          pwE3
        );
        const uE3 = await unlockVaultV2({
          remote: v.remote,
          state: v.st,
          password: pwE3,
          recoveryCard: cut3.cardJson,
        });
        const engJoin3 = await SyncEngine.open(
          v.remote,
          v.st,
          uE3.session,
          v.disk as unknown as Disk,
          false
        );
        const jr3 = await joinEpoch({
          engine: engJoin3,
          password: pwE3,
          secretKeyEncoded: cut3.skE,
          priorSession: uE2.session,
          confirmDeletes: true,
        });
        expect(jr3.status).toBe("completed");
        if (published && action === "delete") {
          expect(v.disk.files.has("doc.md")).toBe(false);
          expect(v.st.files.has("doc.md")).toBe(false);
          return;
        }
        const expectText =
          action === "modify"
            ? "line1=L\nline2=E3"
            : stage === "planned" && action === "delete"
              ? lText
              : merged;
        const expectSha = await sha256(utf8(expectText));
        expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(expectSha);
        expect(decode(await readDiskBytes(v.disk, "doc.md"))).toBe(expectText);
      },
      30_000
    );

    it("P0-1b clean-align 已 done 后用户改回旧内容跨 E3 接续不得静默覆盖", async () => {
      const pwE1 = "pw-r5-p01b-e1";
      const pwE2 = "pw-r5-p01b-e2";
      const pwE3 = "pw-r5-p01b-e3";
      const v = await setupE1Vault(pwE1);
      const a1 = utf8("doc1-A");
      const x2 = utf8("doc2-X");
      await v.engine.push("doc1.md", a1, 1);
      await v.engine.push("doc2.md", x2, 2);
      v.disk.files.set("doc1.md", { data: a1, mtimeMs: 1 });
      v.disk.files.set("doc2.md", { data: x2, mtimeMs: 2 });
      const c = await cutoverDevice(v, "p01b");
      const b1 = utf8("doc1-B");
      const y2 = utf8("doc2-Y");
      c.disk.files.set("doc1.md", { data: b1, mtimeMs: 3 });
      c.disk.files.set("doc2.md", { data: y2, mtimeMs: 4 });
      await c.engine.push("doc1.md", b1, 3);
      await c.engine.push("doc2.md", y2, 4);
      const act2 = await activateCutover(c, pwE2);
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act2.finalCardJson,
      });
      const origApply = v.disk.apply.bind(v.disk);
      let crashInjected = false;
      let doc1Applied = 0;
      v.disk.apply = async (op, content) => {
        if (op.kind === "put" && op.path === "doc1.md") doc1Applied++;
        if (op.kind === "put" && op.path === "doc2.md") {
          if (!crashInjected) {
            crashInjected = true;
            throw new Error("power-loss-on-doc2-apply");
          }
        }
        return origApply(op, content);
      };
      const engJoin2 = await SyncEngine.open(
        v.remote,
        v.st,
        uE2.session,
        v.disk as unknown as Disk,
        false
      );
      await expect(
        joinEpoch({
          engine: engJoin2,
          password: pwE2,
          secretKeyEncoded: act2.skE,
          priorSession: v.session,
          confirmDeletes: true,
        })
      ).rejects.toThrow("power-loss-on-doc2-apply");
      expect(crashInjected).toBe(true);
      expect(doc1Applied).toBeGreaterThan(0);
      expect(v.st.files.get("doc1.md")?.blob.plainSha256).toBe(
        await sha256(b1)
      );
      expect(decode(await readDiskBytes(v.disk, "doc1.md"))).toBe("doc1-B");
      expect(decode(await readDiskBytes(v.disk, "doc2.md"))).toBe("doc2-X");
      v.disk.files.set("doc1.md", { data: a1, mtimeMs: 999 });
      const e2Clean = await openFreshE2Device(
        v.remote,
        act2.finalCardJson,
        pwE2
      );
      expect(decode(await readDiskBytes(e2Clean.disk, "doc1.md"))).toBe(
        "doc1-B"
      );
      const cut3 = await cutoverFromDevice(
        { remote: v.remote, st: e2Clean.st, session: e2Clean.session },
        pwE3
      );
      const uE3 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE3,
        recoveryCard: cut3.cardJson,
      });
      const engJoin3 = await SyncEngine.open(
        v.remote,
        v.st,
        uE3.session,
        v.disk as unknown as Disk,
        false
      );
      const jr3 = await joinEpoch({
        engine: engJoin3,
        password: pwE3,
        secretKeyEncoded: cut3.skE,
        priorSession: uE2.session,
        confirmDeletes: true,
      });
      expect(jr3.status).toBe("completed");
      expect(v.st.files.get("doc1.md")?.blob.plainSha256).toBe(
        await sha256(a1)
      );
      expect(decode(await readDiskBytes(v.disk, "doc1.md"))).toBe("doc1-A");
      expect(v.st.files.get("doc2.md")?.blob.plainSha256).toBe(
        await sha256(y2)
      );
      expect(decode(await readDiskBytes(v.disk, "doc2.md"))).toBe("doc2-Y");
    }, 30_000);

    it("P1-2 旧纪元只读取证得到只读 priorSession、不回退 pin/不安装旧密钥，错误凭据拒绝", async () => {
      const pwE1 = "pw-r5-p12-e1";
      const pwE2 = "pw-r5-p12-e2";
      const v = await setupE1Vault(pwE1);
      const doc = utf8("doc-p12");
      await v.engine.push("doc.md", doc, 1);
      v.disk.files.set("doc.md", { data: doc, mtimeMs: 1 });
      const c = await cutoverDevice(v, "p12");
      const act = await activateCutover(c, pwE2);
      const pinOld = await v.st.getV2VaultPin();
      const oldSk = await v.st.getV2SecretKey({
        vaultId: pinOld!.vaultId,
        genesisSha256: pinOld!.genesisSha256,
      });
      expect(oldSk).toBeTruthy();
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act.finalCardJson,
      });
      const pin0 = await v.st.getV2VaultPin();
      const pinBefore = JSON.stringify(await v.st.getV2VaultPin());
      const skBefore = await v.st.getV2SecretKey({
        vaultId: pin0!.vaultId,
        genesisSha256: pin0!.genesisSha256,
      });
      expect(skBefore).toBe(act.skE);
      const derived = await derivePriorSessionForJoin({
        remote: v.remote,
        state: v.st,
        targetSession: uE2.session,
        password: pwE1,
        secretKeyText: oldSk,
      });
      expect(derived.epoch).toBe(1);
      expect(derived.epochId).toBeUndefined();
      expect(derived.vaultId).toBe(v.session.vaultId);
      expect(derived.protocolVersion).toBe(2);
      expect(derived.authKey).toBeTruthy();
      expect(JSON.stringify(await v.st.getV2VaultPin())).toBe(pinBefore);
      expect(
        await v.st.getV2SecretKey({
          vaultId: pin0!.vaultId,
          genesisSha256: pin0!.genesisSha256,
        })
      ).toBe(skBefore);
      await expect(
        derivePriorSessionForJoin({
          remote: v.remote,
          state: v.st,
          targetSession: uE2.session,
          password: pwE1 + "-wrong",
          secretKeyText: oldSk,
        })
      ).rejects.toThrow();
      await expect(
        derivePriorSessionForJoin({
          remote: v.remote,
          state: v.st,
          targetSession: uE2.session,
        })
      ).rejects.toThrow();
    }, 30_000);
  });
});
