import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import type { ConflictEntry, Op } from "../src/core/schema";
import type { Bytes } from "../src/crypto/bytes";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { from64 } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  confirmAndBootstrapAdmission,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  decideAliasJoinTerminal,
  EpochJoinCorruptBoxError,
  EpochJoinInProgressError,
  joinEpoch,
  readEpochJoinTx,
  reduceInterruptedAliasPlan,
  resumeEpochJoin,
} from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  CUTOVER_BOX_META_KEY,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import {
  EPOCH_JOIN_BOX_META_KEY,
  EPOCH_JOIN_MARKER_META_KEY,
  EPOCH_JOIN_RECEIPTS_META_KEY,
  type EpochJoinReceiptsMap,
  RETAINED_UNRECOVERED_META_KEY,
} from "../src/sync/epoch-join-guard";
import {
  resume as outboxResume,
  publish,
  publishMany,
} from "../src/sync/outbox";
import { buildRetainedExportBundle } from "../src/sync/retained-export";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";

function ossRemote() {
  const r = Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
    supportsHeadLog: true,
  });
  (
    r as unknown as { bucketVersioning: () => Promise<"disabled"> }
  ).bucketVersioning = async () => "disabled";
  return r;
}

import { createHookedMemDisk as memDisk } from "./helpers/mem-disk";

function conflictsPathsHas(st: StateStore, p: string) {
  return st.getConflicts().some((c) => c.path === p);
}

function txt(d: ReturnType<typeof memDisk>, p: string) {
  const f = d.files.get(p);
  return f ? decode(f.data) : null;
}

async function pushLocal(
  v: { engine: SyncEngine; disk: ReturnType<typeof memDisk> },
  p: string,
  text: string,
  mtime: number
) {
  const data = utf8(text);
  v.disk.files.set(p, { data, mtimeMs: mtime });
  await v.engine.push(p, data, mtime);
}

async function pushB(
  B: { engB: SyncEngine; diskB: ReturnType<typeof memDisk> },
  p: string,
  text: string,
  mtime: number
) {
  const data = utf8(text);
  B.diskB.files.set(p, { data, mtimeMs: mtime });
  await B.engB.push(p, data, mtime);
}

async function createE1Vault(oldPw = "pw-e1") {
  const remote = ossRemote();
  const dbId = `join-e1-${crypto.randomUUID()}`;
  const st = await StateStore.open(dbId);
  await prepareVaultV2Draft({
    state: st,
    password: oldPw,
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({
    remote,
    state: st,
    password: oldPw,
  });
  const session = out.session;
  await confirmAndBootstrapAdmission({ remote, state: st, session });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return { remote, st, dbId, session, engine, disk, oldPw };
}

async function activateE2(
  v: Awaited<ReturnType<typeof createE1Vault>>,
  newPw = "pw-e2-new"
) {
  const prep = await prepareEpochCutover({
    remote: v.remote,
    state: v.st,
    session: v.session,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  await freezeEpochCutover({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  const rb = await buildEpochCutoverRoot({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  await confirmEpochCutoverFinalCard({
    state: v.st,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmedByUser: true,
  });
  await enterEpochCutoverCommitting({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmFinalCardBackedUp: true,
  });
  const act = await sendEpochCutoverActivation({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return { act, skE: prep.secretKeyEncoded, finalCardJson: rb.finalCardJson };
}

async function openDeviceB(
  remote: FakeRemoteStore,
  cardJson: string,
  newPw: string
) {
  const stB = await StateStore.open(`join-b-${crypto.randomUUID()}`);
  const u = await unlockVaultV2({
    remote,
    state: stB,
    password: newPw,
    recoveryCard: cardJson,
  });
  const diskB = memDisk();
  const engB = await SyncEngine.open(
    remote,
    stB,
    u.session,
    diskB as unknown as Disk,
    false
  );
  await initFreshEpochDevice({
    engine: engB,
    verifyLocalDiskEmpty: async () => diskB.files.size === 0,
  });
  await engB.pull();
  return { stB, diskB, engB, sessionB: u.session };
}

describe("joinEpoch 三方对账与单事务恢复", () => {
  it("覆盖三方表全部分支、固定 rFrontier/baseR 重放、纯新纪元基线与完成清理", async () => {
    const v = await createE1Vault("pw-e1-main");
    await pushLocal(v, "clean.md", "same", 1000);
    await pushLocal(v, "remote-mod.md", "v1", 1001);
    await pushLocal(v, "local-edit.md", "p-local-edit", 1002);
    await pushLocal(v, "merge.md", "l1\nl2\nl3\n", 1003);
    await pushLocal(v, "conflict.md", "base text", 1004);
    await pushLocal(v, "del-clean.md", "to-delete", 1005);
    await pushLocal(v, "del-vs-r.md", "d-old", 1006);
    await pushLocal(v, "rdel-clean.md", "remote-del-clean", 1007);
    await pushLocal(v, "rdel-mod.md", "rdm-old", 1008);
    const oldDev = v.engine.deviceId;

    const { act, skE, finalCardJson } = await activateE2(v);
    const B = await openDeviceB(v.remote, finalCardJson, "pw-e2-new");
    await pushB(B, "from-b-new.md", "B joined before A", 2000);
    await pushB(B, "remote-mod.md", "v2-by-B", 2001);
    await pushB(B, "merge.md", "l1\nl2\nl3-remote\n", 2002);
    await pushB(B, "conflict.md", "remote conflicting version", 2003);
    await pushB(B, "collision-new.md", "B remote collision R", 20035);
    await pushB(B, "del-vs-r.md", "d-new-by-B", 2004);
    await B.engB.change({ kind: "delete", path: "rdel-clean.md" });
    await B.engB.change({ kind: "delete", path: "rdel-mod.md" });
    B.diskB.files.delete("rdel-clean.md");
    B.diskB.files.delete("rdel-mod.md");

    v.disk.files.set("local-edit.md", {
      data: utf8("local-l-changed"),
      mtimeMs: 3001,
    });
    v.disk.files.set("merge.md", {
      data: utf8("l1-local\nl2\nl3\n"),
      mtimeMs: 3002,
    });
    v.disk.files.set("conflict.md", {
      data: utf8("local conflicting L"),
      mtimeMs: 3003,
    });
    v.disk.files.set("local-new.md", {
      data: utf8("brand new local"),
      mtimeMs: 3004,
    });
    v.disk.files.set("collision-new.md", {
      data: utf8("local collision"),
      mtimeMs: 3005,
    });
    v.disk.files.delete("del-clean.md");
    v.disk.files.delete("del-vs-r.md");
    v.disk.files.set("rdel-mod.md", {
      data: utf8("rdm-local-mod"),
      mtimeMs: 3006,
    });
    await v.st.commit({
      scopeSkipped: { "scope-skip.md": { materializedSha256: null } },
    });

    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    const res = await joinEpoch({
      engine: engA2,
      password: "pw-e2-new",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(res.status).toBe("completed");

    expect(await v.st.getMeta(EPOCH_JOIN_MARKER_META_KEY)).toBeUndefined();
    expect(await v.st.getMeta(EPOCH_JOIN_BOX_META_KEY)).toBeUndefined();
    expect(await v.st.getMeta(CUTOVER_BOX_META_KEY)).toBeUndefined();
    expect(await v.st.getMeta("epochCutoverGuard")).toBeUndefined();

    const seenAfter = (await v.st.getSeen()) ?? {};
    expect(seenAfter[oldDev]).toBeUndefined();
    expect(await v.st.deviceId()).toBe(engA2.deviceId);
    for (const row of v.st.files.values())
      expect(row.blob.epochId).toBe(act.session.epochId);
    expect(v.st.files.has("scope-skip.md")).toBe(false);
    expect(await v.st.getScopeSkipped()).toHaveProperty("scope-skip.md");

    expect(txt(v.disk, "clean.md")).toBe("same");
    expect(txt(v.disk, "remote-mod.md")).toBe("v2-by-B");
    expect(txt(v.disk, "from-b-new.md")).toBe("B joined before A");
    expect(txt(v.disk, "local-edit.md")).toBe("local-l-changed");
    expect(txt(v.disk, "merge.md")).toBe("l1-local\nl2\nl3-remote\n");
    expect(txt(v.disk, "conflict.md")).toBe("local conflicting L");
    expect(txt(v.disk, "collision-new.md")).toBe("local collision");
    expect(conflictsPathsHas(v.st, "collision-new.md")).toBe(true);
    expect(txt(v.disk, "local-new.md")).toBe("brand new local");
    expect(txt(v.disk, "del-clean.md")).toBeNull();
    expect(txt(v.disk, "del-vs-r.md")).toBe("d-new-by-B");
    expect(txt(v.disk, "rdel-clean.md")).toBeNull();
    expect(txt(v.disk, "rdel-mod.md")).toBe("rdm-local-mod");

    const conflicts = v.st.getConflicts();
    expect(
      conflicts.some((c) => c.path === "conflict.md" && c.mode === "local-held")
    ).toBe(true);
    for (const c of conflicts) {
      expect(c.baseBlob).toBeUndefined();
      expect(c.current.blob).toBeUndefined();
      expect(
        c.other.inlineBase64 || c.other.blob?.epochId === act.session.epochId
      ).toBeTruthy();
    }
    expect(
      [...v.disk.files.keys()].some(
        (k) =>
          k.startsWith("conflict (冲突") &&
          txt(v.disk, k) === "local conflicting L"
      )
    ).toBe(true);

    await B.engB.pull();
    expect(txt(B.diskB, "local-edit.md")).toBe("local-l-changed");
    expect(txt(B.diskB, "merge.md")).toBe("l1-local\nl2\nl3-remote\n");
    expect(txt(B.diskB, "local-new.md")).toBe("brand new local");
    expect(txt(B.diskB, "collision-new.md")).toBe("B remote collision R");
    expect(txt(B.diskB, "del-clean.md")).toBeNull();
    expect(txt(B.diskB, "rdel-mod.md")).toBe("rdm-local-mod");

    const seqBefore = (await v.st.getSeen())?.[engA2.deviceId] ?? 0;
    await engA2.push("after-join.md", utf8("after join push"), 4000);
    const admAfterPush = await readAdmission({
      remote: v.remote,
      state: v.st,
      session: act.session,
    });
    expect(admAfterPush.state.admittedSeq[engA2.deviceId]).toBe(seqBefore + 1);
    B.stB.close();
  }, 30_000);

  it("冲突与不可恢复冲突保全：inline 化旧冲突、unresolvedConflictsRaw 迁移 retainedUnrecoveredConflicts 并防覆盖", async () => {
    const v = await createE1Vault("pw-e1-conf");
    await pushLocal(v, "keep-held.md", "base-held", 1000);
    await pushLocal(v, "unrec.md", "orig-unrec", 1001);
    const { act, skE, finalCardJson } = await activateE2(v, "pw-e2-conf");

    // 构造两个旧纪元冲突：一个可读完整保全，一个 other.blob 已永久丢失
    const keepBaseBlob = v.st.files.get("keep-held.md")?.blob;
    if (!keepBaseBlob) throw new Error("missing baseline");
    const goodEntry: ConflictEntry = {
      id: "good-held-1",
      path: "keep-held.md",
      kind: "edit",
      mode: "local-held",
      baseBlob: keepBaseBlob,
      current: {
        deviceId: v.engine.deviceId,
        createdAtMs: 5001,
        plainSha256: await sha256(utf8("held-local-version")),
        plainSize: 18,
      },
      other: {
        blob: keepBaseBlob,
        deviceId: v.engine.deviceId,
        seq: 1,
        createdAtMs: 1000,
        plainSha256: keepBaseBlob.plainSha256,
        plainSize: keepBaseBlob.plainSize,
      },
      detectedAtMs: 5100,
    };
    // current 指向磁盘本地文件（内容 held-local-version 放在盘上）
    v.disk.files.set("keep-held.md", {
      data: utf8("held-local-version"),
      mtimeMs: 5001,
    });
    const missingHash = "0".repeat(64);
    const missingSha = "1".repeat(64);
    const badEntry: ConflictEntry = {
      id: "bad-unrec-1",
      path: "unrec.md",
      kind: "edit",
      mode: "local-held",
      current: {
        inlineBase64: btoa("local-preserve-raw"),
        deviceId: v.engine.deviceId,
        createdAtMs: 5200,
        plainSha256: await sha256(utf8("local-preserve-raw")),
        plainSize: 18,
      },
      other: {
        blob: {
          kind: "single",
          blobId: missingHash,
          plainSha256: missingSha,
          plainSize: 99,
          cipherSize: 133,
        },
        deviceId: "other-dev",
        seq: 3,
        createdAtMs: 5201,
        plainSha256: missingSha,
        plainSize: 99,
      },
      detectedAtMs: 5202,
    };
    await v.st.commit({ conflicts: [goodEntry, badEntry] });

    // B 在新纪元推一个修改 unrec.md 的 commit：A join 后 pull 必须被 retainedUnrecoveredConflicts 拦截
    const B = await openDeviceB(v.remote, finalCardJson, "pw-e2-conf");
    await pushB(B, "unrec.md", "remote new unrec content", 6000);

    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    const res = await joinEpoch({
      engine: engA2,
      password: "pw-e2-conf",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(res.status).toBe("completed");

    const kept = v.st.getConflicts().find((c) => c.id === "good-held-1");
    expect(kept).toBeTruthy();
    expect(kept?.baseBlob).toBeUndefined();
    expect(kept?.current.blob).toBeUndefined();
    expect(kept?.other.blob).toBeUndefined();
    if (!kept) throw new Error("expected kept conflict");
    expect(kept.other.inlineBytesKey).toBeTruthy();
    expect(kept.baseVersion?.inlineBytesKey).toBeTruthy();
    expect(await v.st.readConflictVersionBytes(kept.id, "other")).toBeTruthy();
    expect(await v.st.readConflictVersionBytes(kept.id, "base")).toBeTruthy();
    // 不可恢复的 badEntry 绝不写入新纪元 state.conflicts
    expect(v.st.getConflicts().some((c) => c.id === "bad-unrec-1")).toBe(false);
    // 已迁移到独立持久人工恢复记录
    const retained = v.st.getRetainedUnrecovered();
    expect(
      retained.some((r) => r.path === "unrec.md" && r.rawEntries.length > 0)
    ).toBe(true);
    // 普通 pull 不覆盖 unrec.md 本地磁盘文件（当前盘上不是 remote new unrec content）
    expect(txt(v.disk, "unrec.md")).toBe("orig-unrec");
    // 也不覆盖 keep-held.md（local-held 保护）
    expect(txt(v.disk, "keep-held.md")).toBe("held-local-version");
    B.stB.close();
  }, 30_000);

  it("join 期间普通 pull/push/resume 与 assertResettable 全部拒绝，permit 内重放正常执行", async () => {
    const v = await createE1Vault("pw-e1-guard");
    await pushLocal(v, "guard-local.md", "g0", 1000);
    await pushLocal(v, "guard-disk-clean.md", "clean-old", 1001);
    const { act, skE } = await activateE2(v, "pw-e2-guard");
    v.disk.files.set("guard-local.md", {
      data: utf8("g-local-changed"),
      mtimeMs: 2000,
    });

    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    let checkedInside = false;
    const origCommitEpochJoin = v.st.commitEpochJoin.bind(v.st);
    v.st.commitEpochJoin = async (args) => {
      await origCommitEpochJoin(args);
      if (!checkedInside) {
        checkedInside = true;
        await expect(engA2.pull()).rejects.toBeInstanceOf(
          EpochJoinInProgressError
        );
        await expect(
          publish(engA2, {
            path: "guard-local.md",
            data: utf8("nope"),
            mtimeMs: 1,
          })
        ).rejects.toBeInstanceOf(EpochJoinInProgressError);
        await expect(
          publishMany(engA2, [
            { path: "guard-local.md", data: utf8("nope"), mtimeMs: 1 },
          ])
        ).rejects.toBeInstanceOf(EpochJoinInProgressError);
        await expect(outboxResume(engA2)).rejects.toBeInstanceOf(
          EpochJoinInProgressError
        );
        await expect(
          engA2.push("other.md", utf8("x"), Date.now())
        ).rejects.toThrow();
        await expect(engA2.recover()).rejects.toThrow();
        await expect(v.st.assertResettable()).rejects.toThrow(/纪元加入/);
      }
    };
    const res = await joinEpoch({
      engine: engA2,
      password: "pw-e2-guard",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(res.status).toBe("completed");
    expect(checkedInside).toBe(true);
    expect(txt(v.disk, "guard-local.md")).toBe("g-local-changed");
    expect(txt(v.disk, "guard-disk-clean.md")).toBe("clean-old");
  }, 30_000);

  it("批量删除待确认时整个 join 挂起且保留 marker，用户确认 confirmDeletes 后续跑完成", async () => {
    const v = await createE1Vault("pw-e1-bulk");
    for (let i = 0; i < 20; i++)
      await pushLocal(v, `bulk/f${i}.md`, `body ${i}`, 1000 + i);
    const { act, skE } = await activateE2(v, "pw-e2-bulk");
    // 本地删除其中 6 个（6*5=30 > total 26，触发 bulkGuard）
    for (let i = 0; i < 6; i++) v.disk.files.delete(`bulk/f${i}.md`);

    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    engA2.bulkGuard = async () => "pause";
    const r1 = await joinEpoch({
      engine: engA2,
      password: "pw-e2-bulk",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(r1.status).toBe("awaiting-delete-confirm");
    if (r1.status !== "awaiting-delete-confirm")
      throw new Error("expected awaiting");
    expect(r1.pendingDeletes.length).toBe(6);
    // 未完成时 marker 保留、盒保留、远端仍保留这 6 个文件
    expect(await v.st.getMeta(EPOCH_JOIN_MARKER_META_KEY)).toBeTruthy();
    await expect(engA2.pull()).rejects.toBeInstanceOf(EpochJoinInProgressError);

    // 不带 confirmDeletes 重入仍挂起（绝不因 tx.awaitingDeleteConfirm 自动放行）
    engA2.bulkGuard = async () => "pause";
    const r2 = await resumeEpochJoin({
      engine: engA2,
      password: "pw-e2-bulk",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(r2.status).toBe("awaiting-delete-confirm");

    const r3 = await resumeEpochJoin({
      engine: engA2,
      password: "pw-e2-bulk",
      secretKeyEncoded: skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(r3.status).toBe("completed");
    expect(await v.st.getMeta(EPOCH_JOIN_MARKER_META_KEY)).toBeUndefined();
    expect(v.st.files.has("bulk/f0.md")).toBe(false);
  }, 30_000);

  it("断电边界：commit 已落账（收据已写）但路径 stage 仍为 replay-queued 时断电，重启凭收据不重复提交", async () => {
    const v = await createE1Vault("pw-e1-crash");
    await pushLocal(v, "p1.md", "p1", 1000);
    await pushLocal(v, "p2.md", "p2", 1001);
    const { act, skE } = await activateE2(v, "pw-e2-crash");
    v.disk.files.set("p1.md", { data: utf8("p1-local-new"), mtimeMs: 2001 });
    v.disk.files.set("p2.md", { data: utf8("p2-local-new"), mtimeMs: 2002 });

    // 拦截 writeEpochJoinBoxMarker：在 p1.md 已 admit 落账（receipts 出现）之后第一次写盒时模拟断电
    let armed = false;
    let crashed = false;
    const origBoxWrite = v.st.writeEpochJoinBoxMarker.bind(v.st);
    const origCommit = v.st.commit.bind(v.st);
    v.st.commit = async (batch) => {
      await origCommit(batch);
      if (batch.metaPut?.[EPOCH_JOIN_RECEIPTS_META_KEY]) armed = true;
    };
    v.st.writeEpochJoinBoxMarker = async (args) => {
      if (armed && !crashed) {
        crashed = true;
        throw new Error(
          "simulated power loss after admit settle before done stage"
        );
      }
      return origBoxWrite(args);
    };

    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    await expect(
      joinEpoch({
        engine: engA2,
        password: "pw-e2-crash",
        secretKeyEncoded: skE,
        priorSession: v.session,
      })
    ).rejects.toThrow("simulated power loss");
    expect(crashed).toBe(true);
    // 此时 marker/盒仍在，普通同步拒绝
    await expect(engA2.pull()).rejects.toBeInstanceOf(EpochJoinInProgressError);
    const receiptsBefore = await v.st.getMeta<EpochJoinReceiptsMap>(
      EPOCH_JOIN_RECEIPTS_META_KEY
    );
    const txCountBefore = Object.keys(
      Object.values(receiptsBefore ?? {})[0] ?? {}
    ).length;
    expect(txCountBefore).toBe(1);

    // 模拟进程重启：同一 DB 重新 open 新 StateStore 实例
    const stReopen = await StateStore.open(v.dbId);
    const engReopen = await SyncEngine.open(
      v.remote,
      stReopen,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    const rec = await resumeEpochJoin({
      engine: engReopen,
      password: "pw-e2-crash",
      secretKeyEncoded: skE,
      priorSession: v.session,
    });
    expect(rec.status).toBe("completed");

    const txAfter = await readEpochJoinTx({
      state: stReopen,
      password: "pw-e2-crash",
      secretKeyEncoded: skE,
    });
    expect(txAfter).toBeNull(); // 完成后盒已删除
    const receiptsAfter = await stReopen.getMeta<EpochJoinReceiptsMap>(
      EPOCH_JOIN_RECEIPTS_META_KEY
    );
    const txId = Object.keys(receiptsAfter ?? {})[0];
    const receiptsForTx = Object.keys(receiptsAfter?.[txId] ?? {});
    // p1 没有产生第二个重复 commit；只有 p2 新增一个 commit（总 2 条 join 收据）
    expect(receiptsForTx.length).toBe(2);
    const adm = await readAdmission({
      remote: v.remote,
      state: stReopen,
      session: act.session,
    });
    // 根初始 commit seq=1，加两条重放 commit seq=2,3；若重复提交 p1 会升到 4
    expect(adm.state.admittedSeq[engReopen.deviceId]).toBe(3);
    stReopen.close();
  }, 30_000);

  it("盒与 marker 缺一、哈希不符、篡改密文一律 fail-closed，绝不猜测恢复", async () => {
    const v = await createE1Vault("pw-e1-tamper");
    await pushLocal(v, "t.md", "t0", 1000);
    await pushLocal(v, "t-clean-dl.md", "t-clean0", 1001);
    const { act, skE } = await activateE2(v, "pw-e2-tamper");
    v.disk.files.set("t.md", { data: utf8("t-local"), mtimeMs: 2000 });
    // 强制让 join 停在挂起状态以保留盒和 marker
    const engA2 = await SyncEngine.open(
      v.remote,
      v.st,
      act.session,
      v.disk as unknown as Disk,
      false
    );
    engA2.bulkGuard = async () => "pause";
    // 在第一次上传重放 commit 时中断，确保盒与 marker 已写入但事务未完成
    let injected = false;
    const origPut = v.remote.put.bind(v.remote);
    v.remote.put = async (key, body, ct, opts) => {
      if (!injected && key.includes("/commits/")) {
        injected = true;
        throw new Error("abort-join-midway");
      }
      return origPut(key, body, ct, opts);
    };
    await expect(
      joinEpoch({
        engine: engA2,
        password: "pw-e2-tamper",
        secretKeyEncoded: skE,
        priorSession: v.session,
      })
    ).rejects.toThrow();
    expect(injected).toBe(true);
    v.remote.put = origPut;

    const box = await v.st.getMeta<{ data: Uint8Array }>(
      EPOCH_JOIN_BOX_META_KEY
    );
    expect(box).toBeTruthy();
    // 1. 篡改盒密文字节但 marker 不变 → 哈希绑定拒绝
    if (!box) throw new Error("box missing");
    const tampered = {
      ...(box as Record<string, unknown>),
      data: new Uint8Array(box.data.length),
    };
    (tampered.data as Uint8Array).fill(7);
    await v.st.commit({ metaPut: { [EPOCH_JOIN_BOX_META_KEY]: tampered } });
    await expect(
      resumeEpochJoin({
        engine: engA2,
        password: "pw-e2-tamper",
        secretKeyEncoded: skE,
      })
    ).rejects.toBeInstanceOf(EpochJoinCorruptBoxError);

    // 2. 删掉 marker 留下孤儿盒 → fail-closed
    await v.st.commit({ metaDelete: [EPOCH_JOIN_MARKER_META_KEY] });
    await expect(
      resumeEpochJoin({
        engine: engA2,
        password: "pw-e2-tamper",
        secretKeyEncoded: skE,
      })
    ).rejects.toBeInstanceOf(EpochJoinCorruptBoxError);

    // 3. 外部清空盒只留 marker → fail-closed，普通 pull 也拒绝
    await v.st.commit({
      metaDelete: [EPOCH_JOIN_BOX_META_KEY],
      metaPut: {
        [EPOCH_JOIN_MARKER_META_KEY]: {
          txId: "x",
          boxDataSha256: "0".repeat(64),
          phase: "state-installed",
        },
      },
    });
    await expect(engA2.pull()).rejects.toBeInstanceOf(EpochJoinInProgressError);
  }, 30_000);

  it("P0-1: 跨纪元接管部分可恢复冲突时，current/other/base 旁键唯一载荷绝不因 replaceAll 丢失，支持断电续跑与 E3->E4 接续并可无损导出", async () => {
    const v = await createE1Vault("pw-e1-p01");
    await pushLocal(v, "note-other.md", "base-other", 1000);
    await pushLocal(v, "note-current.md", "base-current", 1001);
    await pushLocal(v, "note-base.md", "base-origin", 1002);

    // 另一设备先切到 E2（随后再切 E3），旧设备仅持有唯一存于 conflict-bytes:* 旁键的载荷，且另一侧远端 blob 已不可读
    const {
      act: actE2,
      skE: skE2,
      finalCardJson: cardE2,
    } = await activateE2(v, "pw-e2-p01");
    const uniqueOther = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x4c, 0x4c]);
    const uniqueCurrent = new Uint8Array([0x00, 0xaa, 0xbb, 0xcc, 0x43]);
    const uniqueBase = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
    const missingBlob = {
      kind: "single" as const,
      blobId: "f".repeat(64),
      plainSize: 12,
      cipherSize: 46,
      plainSha256: "a".repeat(64),
      epochId: "gone-epoch-id",
    };

    const otherSha = await sha256(uniqueOther);
    const currentSha = await sha256(uniqueCurrent);
    const baseSha = await sha256(uniqueBase);

    const conflicts: ConflictEntry[] = [
      // 场景 1: other 唯一存于 conflict-bytes:*，current 远端不可读且磁盘被改写成新内容 C
      {
        id: "p01-other-only",
        path: "note-other.md",
        kind: "rename-target",
        mode: "converged",
        current: {
          blob: missingBlob,
          deviceId: "dev-remote",
          createdAtMs: 1100,
          plainSha256: missingBlob.plainSha256,
          plainSize: 12,
        },
        other: {
          deviceId: "dev-local",
          createdAtMs: 1200,
          plainSha256: otherSha,
          plainSize: uniqueOther.length,
        },
        detectedAtMs: 1200,
      },
      // 场景 2: current 唯一存于 conflict-bytes:*，other 远端不可读且磁盘被删除
      {
        id: "p01-current-only",
        path: "note-current.md",
        kind: "edit",
        mode: "local-held",
        current: {
          deviceId: "dev-local",
          createdAtMs: 1300,
          plainSha256: currentSha,
          plainSize: uniqueCurrent.length,
        },
        other: {
          blob: missingBlob,
          deviceId: "dev-remote",
          createdAtMs: 1301,
          plainSha256: missingBlob.plainSha256,
          plainSize: 12,
        },
        detectedAtMs: 1300,
      },
      // 场景 3: base 唯一存于 conflict-bytes:*，current 与 other 均不可读
      {
        id: "p01-base-only",
        path: "note-base.md",
        kind: "edit",
        mode: "converged",
        current: {
          blob: missingBlob,
          deviceId: "dev-remote",
          createdAtMs: 1400,
          plainSha256: missingBlob.plainSha256,
          plainSize: 12,
        },
        other: {
          blob: missingBlob,
          deviceId: "dev-remote-2",
          createdAtMs: 1401,
          plainSha256: missingBlob.plainSha256,
          plainSize: 12,
        },
        baseVersion: {
          deviceId: "dev-origin",
          createdAtMs: 1002,
          plainSha256: baseSha,
          plainSize: uniqueBase.length,
        },
        detectedAtMs: 1400,
      },
    ];

    await v.st.commit({
      conflicts,
      conflictInlineBytes: {
        "p01-other-only": { other: uniqueOther },
        "p01-current-only": { current: uniqueCurrent },
        "p01-base-only": { base: uniqueBase },
      },
    });

    // 确认已以分键存储（JSON 中只有 inlineBytesKey，无 inlineBase64）
    const storedOther = v.st.conflicts.get("p01-other-only")!;
    expect(storedOther.other.inlineBytesKey).toBeTruthy();
    expect(storedOther.other.inlineBase64).toBeUndefined();

    // 离线期间用户改写 note-other.md 为 C，并删除 note-current.md
    const diskEditC = utf8("offline-edit-C");
    const diskEditCSha = await sha256(diskEditC);
    v.disk.files.set("note-other.md", { data: diskEditC, mtimeMs: 2000 });
    v.disk.files.delete("note-current.md");
    // 顺手加一个普通本地修改让 join 在 commitEpochJoin 安装后因远端故障中断，以测试断电续跑
    v.disk.files.set("extra-replay.md", {
      data: utf8("replay-1"),
      mtimeMs: 2100,
    });

    const engE2 = await SyncEngine.open(
      v.remote,
      v.st,
      actE2.session,
      v.disk as unknown as Disk,
      false
    );

    // 注入首次 commit 上传失败，验证 commitEpochJoin 落盘后即已安全接管唯一载荷（即便此时断电）
    let tripped = false;
    const origPut = v.remote.put.bind(v.remote);
    v.remote.put = async (key, body, ct, opts) => {
      if (!tripped && key.includes("/commits/")) {
        tripped = true;
        throw new Error("simulated-power-loss-after-install");
      }
      return origPut(key, body, ct, opts);
    };
    await expect(
      joinEpoch({
        engine: engE2,
        password: "pw-e2-p01",
        secretKeyEncoded: skE2,
        // 故意不提供 priorSession，模拟旧纪元认证材料不可用/已清扫
      })
    ).rejects.toThrow("simulated-power-loss-after-install");
    v.remote.put = origPut;

    // 断电重启恢复：重新打开 StateStore，验证旧 conflict-bytes:* 删除后，retained-bytes:* 已持有三份唯一字节
    const appId = v.st.vaultAppId;
    v.st.close();
    const stReopen = await StateStore.open(appId);
    const engResume = await SyncEngine.open(
      v.remote,
      stReopen,
      actE2.session,
      v.disk as unknown as Disk,
      false
    );
    const res = await resumeEpochJoin({
      engine: engResume,
      password: "pw-e2-p01",
      secretKeyEncoded: skE2,
    });
    expect(res.status).toBe("completed");

    // 逐路径通过 buildRetainedExportBundle 真实导出并核验逐字节 SHA-256
    const verifyExportHasSha = async (path: string, expectedSha: string) => {
      const recs = stReopen
        .getRetainedUnrecovered()
        .filter((r) => r.path === path);
      expect(recs.length).toBeGreaterThan(0);
      const bundle = await buildRetainedExportBundle(path, recs, (r, role) =>
        stReopen.readRetainedBytes(r, role)
      );
      expect(bundle.complete).toBe(true);
      expect(bundle.integrityIssues).toEqual([]);
      const shas = new Set<string>();
      for (const rec of bundle.records) {
        if (rec.inlineBytesBase64 !== null) {
          const decoded = from64(rec.inlineBytesBase64);
          expect(await sha256(decoded)).toBe(rec.inlineSha256);
          shas.add(rec.inlineSha256!);
        }
      }
      expect(shas.has(expectedSha)).toBe(true);
    };

    await verifyExportHasSha("note-other.md", otherSha);
    await verifyExportHasSha("note-other.md", diskEditCSha);
    await verifyExportHasSha("note-current.md", currentSha);
    await verifyExportHasSha("note-base.md", baseSha);

    // E2 -> E3 连续跨纪元接续：切到 E3 后再次 join，所有唯一保全字节依然完整无损可导出
    const devCut = await openDeviceB(v.remote, cardE2, "pw-e2-p01");
    const prep3 = await prepareEpochCutover({
      remote: v.remote,
      state: devCut.stB,
      session: devCut.sessionB,
      newPassword: "pw-e3-p01",
      stage1SecretsConfirmed: true,
    });
    await freezeEpochCutover({
      remote: v.remote,
      state: devCut.stB,
      sourceSession: devCut.sessionB,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    await buildEpochCutoverRoot({
      remote: v.remote,
      state: devCut.stB,
      sourceSession: devCut.sessionB,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: devCut.stB,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: devCut.stB,
      sourceSession: devCut.sessionB,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    const actE3 = await sendEpochCutoverActivation({
      remote: v.remote,
      state: devCut.stB,
      sourceSession: devCut.sessionB,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    devCut.stB.close();

    const engE3 = await SyncEngine.open(
      v.remote,
      stReopen,
      actE3.session,
      v.disk as unknown as Disk,
      false
    );
    const res3 = await joinEpoch({
      engine: engE3,
      password: "pw-e3-p01",
      secretKeyEncoded: prep3.secretKeyEncoded,
    });
    expect(res3.status).toBe("completed");

    await verifyExportHasSha("note-other.md", otherSha);
    await verifyExportHasSha("note-other.md", diskEditCSha);
    await verifyExportHasSha("note-current.md", currentSha);
    await verifyExportHasSha("note-base.md", baseSha);
    stReopen.close();
  }, 30_000);

  it("R2 P0-1: 旁键读取抛错、摘要不符、仅 base 失败与孤儿旁键均阻断删除，故障恢复重试后逐字节一致", async () => {
    const v = await createE1Vault("pw-e1-r2p01");
    await pushLocal(v, "fail-other.md", "base-other", 100);
    await pushLocal(v, "fail-base.md", "base-origin", 101);
    const { act: actE2, skE: skE2 } = await activateE2(v, "pw-e2-r2p01");

    const uniqueOther = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x99]);
    const uniqueCurrent = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
    const uniqueBase = new Uint8Array([0x55, 0x66, 0x77, 0x88, 0x00]);
    const otherSha = await sha256(uniqueOther);
    const currentSha = await sha256(uniqueCurrent);
    const baseSha = await sha256(uniqueBase);

    const conflicts: ConflictEntry[] = [
      {
        id: "r2p01-other-fail",
        path: "fail-other.md",
        kind: "edit",
        mode: "local-held",
        current: {
          deviceId: "dev-local",
          createdAtMs: 100,
          plainSha256: "f".repeat(64),
          plainSize: 10,
        },
        other: {
          deviceId: "dev-remote",
          createdAtMs: 101,
          plainSha256: otherSha,
          plainSize: uniqueOther.length,
        },
        detectedAtMs: 102,
      },
      {
        id: "r2p01-base-fail",
        path: "fail-base.md",
        kind: "edit",
        mode: "local-held",
        current: {
          deviceId: "dev-local",
          createdAtMs: 200,
          plainSha256: currentSha,
          plainSize: uniqueCurrent.length,
        },
        other: {
          deviceId: "dev-remote",
          createdAtMs: 201,
          plainSha256: otherSha,
          plainSize: uniqueOther.length,
        },
        baseVersion: {
          deviceId: "dev-base",
          createdAtMs: 199,
          plainSha256: baseSha,
          plainSize: uniqueBase.length,
        },
        detectedAtMs: 202,
      },
    ];

    await v.st.commit({
      conflicts,
      conflictInlineBytes: {
        "r2p01-other-fail": { other: uniqueOther },
        "r2p01-base-fail": {
          current: uniqueCurrent,
          other: uniqueOther,
          base: uniqueBase,
        },
      },
    });
    v.disk.files.set("fail-other.md", { data: utf8("disk-C"), mtimeMs: 300 });

    const otherKey =
      v.st.conflicts.get("r2p01-other-fail")!.other.inlineBytesKey!;
    const baseKey =
      v.st.conflicts.get("r2p01-base-fail")!.baseVersion!.inlineBytesKey!;

    const engE2 = await SyncEngine.open(
      v.remote,
      v.st,
      actE2.session,
      v.disk as unknown as Disk,
      false
    );

    // 1. 注入 other 旁键读取抛错：必须阻断 join，旧旁键与冲突记录均完好保留
    const origRead = v.st.readConflictVersionBytes.bind(v.st);
    v.st.readConflictVersionBytes = async (id, role) => {
      if (id === "r2p01-other-fail" && role === "other")
        throw new Error("injected-idb-read-error-other");
      return origRead(id, role);
    };
    await expect(
      joinEpoch({
        engine: engE2,
        password: "pw-e2-r2p01",
        secretKeyEncoded: skE2,
      })
    ).rejects.toThrow("读取冲突旁键失败");
    expect(await v.st.getMeta<Uint8Array>(otherKey)).toEqual(uniqueOther);
    expect(v.st.conflicts.get("r2p01-other-fail")?.other.inlineBytesKey).toBe(
      otherKey
    );

    // 2. 注入仅 base 旁键读取抛错（current/other 均正常）：同样必须阻断 join，绝不删除 base 旁键
    v.st.readConflictVersionBytes = async (id, role) => {
      if (id === "r2p01-base-fail" && role === "base")
        throw new Error("injected-idb-read-error-base");
      return origRead(id, role);
    };
    await expect(
      joinEpoch({
        engine: engE2,
        password: "pw-e2-r2p01",
        secretKeyEncoded: skE2,
      })
    ).rejects.toThrow("读取冲突旁键失败");
    expect(await v.st.getMeta<Uint8Array>(baseKey)).toEqual(uniqueBase);
    v.st.readConflictVersionBytes = origRead;

    // 3. 旁键字节篡改（摘要不符）：必须阻断 join 并保留原旁键供排障，不得假装材料不存在
    await v.st.commit({
      metaPut: { [otherKey]: new Uint8Array([0x00, 0x01, 0x02]) },
    });
    await expect(
      joinEpoch({
        engine: engE2,
        password: "pw-e2-r2p01",
        secretKeyEncoded: skE2,
      })
    ).rejects.toThrow("摘要不符");
    expect(await v.st.getMeta<Uint8Array>(otherKey)).toEqual(
      new Uint8Array([0x00, 0x01, 0x02])
    );
    // 恢复正确字节
    await v.st.commit({ metaPut: { [otherKey]: uniqueOther } });

    // 4. IDB 中存在未登记在内存 conflictRows 里的孤儿 conflict-bytes:* 旁键：commitEpochJoin 必须拒绝删除并中止事务
    const orphanKey = "conflict-bytes:orphan-untracked:other";
    const orphanBytes = new Uint8Array([0xaa, 0xbb, 0xcc]);
    await v.st.commit({ metaPut: { [orphanKey]: orphanBytes } });
    await expect(
      joinEpoch({
        engine: engE2,
        password: "pw-e2-r2p01",
        secretKeyEncoded: skE2,
      })
    ).rejects.toThrow("未经真实载荷接管证明");
    expect(await v.st.getMeta<Uint8Array>(orphanKey)).toEqual(orphanBytes);
    await v.st.commit({ metaDelete: [orphanKey] });

    // 5. 清除所有故障后重试 join：成功完成，other(partialRetained) 与 base(preserved) 均逐字节一致
    const res = await joinEpoch({
      engine: engE2,
      password: "pw-e2-r2p01",
      secretKeyEncoded: skE2,
    });
    expect(res.status).toBe("completed");
    const retainedOther = v.st
      .getRetainedUnrecovered()
      .find(
        (r) =>
          r.path === "fail-other.md" &&
          r.sourceKind === "partial-conflict-other"
      );
    expect(retainedOther).toBeDefined();
    expect(await v.st.readRetainedBytes(retainedOther!, "inline")).toEqual(
      uniqueOther
    );
    const preservedBase = await v.st.readConflictVersionBytes(
      "r2p01-base-fail",
      "base"
    );
    expect(preservedBase).toEqual(uniqueBase);
    v.st.close();
  }, 30_000);

  it("R4 P0-1: 独立 caseAliases 跨纪元 join 全矩阵保持物理所有权（删除/改名/保留 × 干净/编辑/缺失 × 忽略/不忽略），零误伤胜方且零额外 admit", async () => {
    function winMemDisk(initialIgnored?: (p: string) => boolean) {
      const files = new Map<string, { data: Bytes; mtimeMs: number }>();
      let ignoredFn = initialIgnored ?? (() => false);
      const find = (p: string) =>
        [...files.keys()].find((k) => k.toLowerCase() === p.toLowerCase());
      return {
        files,
        setIgnored(fn: (p: string) => boolean) {
          ignoredFn = fn;
        },
        ignored: (p: string) => ignoredFn(p),
        list: () =>
          [...files.entries()].map(([path, v]) => ({
            path,
            size: v.data.length,
            mtimeMs: v.mtimeMs,
          })),
        async read(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k) ?? null);
        },
        async size(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k)?.data.length ?? null);
        },
        async apply(op: Op, content?: Bytes, expected?: string | null) {
          if (op.kind === "put") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined && k !== op.path) files.delete(k);
            files.set(op.path, {
              data: content ?? new Uint8Array(),
              mtimeMs: op.mtimeMs,
            });
          } else if (op.kind === "delete") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined) files.delete(k);
          } else {
            const fromKey = find(op.from);
            const cur =
              fromKey === undefined ? null : (files.get(fromKey) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (fromKey === undefined || !cur)
              throw new Error("missing rename source");
            files.delete(fromKey);
            const toKey = find(op.to);
            if (toKey !== undefined) files.delete(toKey);
            files.set(op.to, cur);
          }
        },
      };
    }

    type RemoteAction = "delete" | "rename-other" | "rename-self" | "keep";
    type CopyState = "clean" | "edited" | "missing";

    const cases: Array<{
      remoteAction: RemoteAction;
      copyState: CopyState;
      copyIgnored: boolean;
    }> = [
      { remoteAction: "delete", copyState: "clean", copyIgnored: false },
      { remoteAction: "delete", copyState: "clean", copyIgnored: true },
      { remoteAction: "delete", copyState: "edited", copyIgnored: false },
      { remoteAction: "delete", copyState: "edited", copyIgnored: true },
      { remoteAction: "delete", copyState: "missing", copyIgnored: false },
      { remoteAction: "delete", copyState: "missing", copyIgnored: true },
      { remoteAction: "rename-other", copyState: "clean", copyIgnored: false },
      { remoteAction: "rename-other", copyState: "clean", copyIgnored: true },
      { remoteAction: "rename-other", copyState: "edited", copyIgnored: false },
      { remoteAction: "rename-other", copyState: "edited", copyIgnored: true },
      {
        remoteAction: "rename-other",
        copyState: "missing",
        copyIgnored: false,
      },
      { remoteAction: "rename-self", copyState: "clean", copyIgnored: false },
      { remoteAction: "rename-self", copyState: "edited", copyIgnored: false },
      { remoteAction: "keep", copyState: "clean", copyIgnored: true },
      { remoteAction: "keep", copyState: "edited", copyIgnored: false },
    ];

    for (const tc of cases) {
      const label = `${tc.remoteAction}/${tc.copyState}/ignored=${tc.copyIgnored}`;
      const v = await createE1Vault("pw-e1-alias");
      const stB1 = await StateStore.open(`alias-b1-${crypto.randomUUID()}`);
      const diskB1 = memDisk();
      const engB1 = await SyncEngine.open(
        v.remote,
        stB1,
        v.session,
        diskB1 as unknown as Disk,
        false
      );
      const stC = await StateStore.open(`alias-c-${crypto.randomUUID()}`);
      const diskC = winMemDisk();
      const engC = await SyncEngine.open(
        v.remote,
        stC,
        v.session,
        diskC as unknown as Disk,
        false
      );

      let now = 2000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        now = 2000;
        await pushLocal(v, "Shared.md", "胜方-A", 2000);
        now = 3000;
        diskB1.files.set("shared.md", { data: utf8("落败-B"), mtimeMs: 3000 });
        await engB1.push("shared.md", utf8("落败-B"), 3000);
      } finally {
        clock.mockRestore();
      }

      await engC.pull();
      const copyPath = (await stC.getCaseAliases())["shared.md"]?.localPath;
      expect(copyPath, label).toContain(".case-conflict-");
      expect(decode(diskC.files.get("Shared.md")!.data), label).toBe("胜方-A");
      expect(decode(diskC.files.get(copyPath!)!.data), label).toBe("落败-B");

      if (tc.copyIgnored) {
        diskC.setIgnored((p) => p === copyPath);
        const { Cycle } = await import("../src/sync/cycle");
        const s = await new Cycle(engC, diskC).run(
          new AbortController().signal
        );
        expect(s.pushed, label).toBe(0);
        expect(await stC.pending(), label).toEqual([]);
        expect(
          (await stC.getCaseAliases())["shared.md"]?.localPath,
          label
        ).toBe(copyPath);
      }
      if (tc.copyState === "edited") {
        diskC.files.set(copyPath!, {
          data: utf8("本地编辑-L"),
          mtimeMs: 3500,
        });
      } else if (tc.copyState === "missing") {
        diskC.files.delete(copyPath!);
      }

      if (tc.remoteAction === "delete") {
        diskB1.files.delete("shared.md");
        await engB1.change({ kind: "delete", path: "shared.md" });
      } else if (tc.remoteAction === "rename-other") {
        diskB1.files.delete("shared.md");
        diskB1.files.set("moved-loser.md", {
          data: utf8("落败-B"),
          mtimeMs: 3600,
        });
        await engB1.change({
          kind: "rename",
          from: "shared.md",
          to: "moved-loser.md",
        });
      } else if (tc.remoteAction === "rename-self") {
        diskB1.files.delete("shared.md");
        diskB1.files.set(copyPath!, { data: utf8("落败-B"), mtimeMs: 3600 });
        await engB1.change({
          kind: "rename",
          from: "shared.md",
          to: copyPath!,
        });
      } else if (tc.remoteAction === "keep") {
        // 切钥端忽略 shared.md 以保持自身 C7 干净，使 E2 根快照仍同时保留 Shared.md 与 shared.md
        v.disk.ignored = (p) => p === "shared.md";
      }
      await v.engine.pull();
      const { skE, finalCardJson } = await activateE2(v, "pw-e2-alias");

      const unlockedC = await unlockVaultV2({
        remote: v.remote,
        state: stC,
        password: "pw-e2-alias",
        recoveryCard: finalCardJson,
      });
      const engCE2 = await SyncEngine.open(
        v.remote,
        stC,
        unlockedC.session,
        diskC as unknown as Disk,
        false
      );
      const joinRes = await joinEpoch({
        engine: engCE2,
        password: "pw-e2-alias",
        secretKeyEncoded: skE,
        priorSession: v.session,
      });
      expect(joinRes.status, label).toBe("completed");

      const admE2 = await readAdmission(
        { remote: v.remote, state: stC, session: unlockedC.session },
        { full: true }
      );
      expect(admE2.state.admittedSeq[engCE2.deviceId] ?? 0, label).toBe(0);

      expect(decode(diskC.files.get("Shared.md")!.data), label).toBe("胜方-A");
      expect(stC.files.get("Shared.md")?.blob.plainSha256, label).toBe(
        await sha256(utf8("胜方-A"))
      );

      if (tc.remoteAction === "delete" || tc.remoteAction === "rename-other") {
        expect(stC.files.has("shared.md"), label).toBe(false);
        expect(
          (await stC.getCaseAliases())["shared.md"],
          label
        ).toBeUndefined();
        if (tc.remoteAction === "rename-other") {
          expect(stC.files.has("moved-loser.md"), label).toBe(true);
          expect(decode(diskC.files.get("moved-loser.md")!.data), label).toBe(
            "落败-B"
          );
        }
        if (tc.copyIgnored) {
          if (tc.copyState === "clean")
            expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
              "落败-B"
            );
          else if (tc.copyState === "edited")
            expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
              "本地编辑-L"
            );
          else expect(diskC.files.has(copyPath!), label).toBe(false);
        } else if (tc.copyState === "clean") {
          expect(diskC.files.has(copyPath!), label).toBe(false);
        } else if (tc.copyState === "edited") {
          expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
            "本地编辑-L"
          );
          const rec = stC
            .getRetainedUnrecovered()
            .find(
              (r) =>
                r.path === copyPath &&
                r.sourceKind === "case-alias-join-edited-copy"
            );
          expect(rec, label).toBeDefined();
          expect(await stC.readRetainedBytes(rec!, "inline"), label).toEqual(
            utf8("本地编辑-L")
          );
        } else {
          expect(diskC.files.has(copyPath!), label).toBe(false);
        }
      } else if (tc.remoteAction === "rename-self") {
        expect(stC.files.has("shared.md"), label).toBe(false);
        expect(stC.files.has(copyPath!), label).toBe(true);
        expect(
          (await stC.getCaseAliases())["shared.md"],
          label
        ).toBeUndefined();
        if (tc.copyState === "clean") {
          expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
            "落败-B"
          );
        } else {
          expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
            "本地编辑-L"
          );
          const rec = stC
            .getRetainedUnrecovered()
            .find(
              (r) =>
                r.path === copyPath &&
                r.sourceKind === "case-alias-join-edited-copy"
            );
          expect(rec, label).toBeDefined();
          expect(await stC.readRetainedBytes(rec!, "inline"), label).toEqual(
            utf8("本地编辑-L")
          );
        }
      } else {
        expect(stC.files.has("shared.md"), label).toBe(true);
        expect(
          (await stC.getCaseAliases())["shared.md"]?.localPath,
          label
        ).toBe(copyPath);
        if (tc.copyState === "edited") {
          expect(decode(diskC.files.get(copyPath!)!.data), label).toBe(
            "本地编辑-L"
          );
          const rec = stC
            .getRetainedUnrecovered()
            .find(
              (r) =>
                r.path === copyPath &&
                r.sourceKind === "case-alias-join-edited-copy"
            );
          expect(rec, label).toBeDefined();
        }
        const { Cycle } = await import("../src/sync/cycle");
        const postCycle = await new Cycle(engCE2, diskC).run(
          new AbortController().signal
        );
        expect(postCycle.pushed, label).toBe(0);
        expect(decode(diskC.files.get("Shared.md")!.data), label).toBe(
          "胜方-A"
        );
      }

      v.st.close();
      stB1.close();
      stC.close();
    }
  }, 30_000);

  it("R5 P0-1: E1→E2 在 commitEpochJoin 后、物化前/后断电再切 E3：退役/保留别名与真编辑均持续保持物理所有权，零误推与零额外 admit", async () => {
    function winMemDisk() {
      const files = new Map<string, { data: Bytes; mtimeMs: number }>();
      let ignoredFn: (p: string) => boolean = () => false;
      const find = (p: string) =>
        [...files.keys()].find((k) => k.toLowerCase() === p.toLowerCase());
      return {
        files,
        setIgnored(fn: (p: string) => boolean) {
          ignoredFn = fn;
        },
        ignored: (p: string) => ignoredFn(p),
        list: () =>
          [...files.entries()].map(([path, v]) => ({
            path,
            size: v.data.length,
            mtimeMs: v.mtimeMs,
          })),
        async read(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k) ?? null);
        },
        async size(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k)?.data.length ?? null);
        },
        async apply(op: Op, content?: Bytes, expected?: string | null) {
          if (op.kind === "put") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined && k !== op.path) files.delete(k);
            files.set(op.path, {
              data: content ?? new Uint8Array(),
              mtimeMs: op.mtimeMs,
            });
          } else if (op.kind === "delete") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined) files.delete(k);
          } else {
            const fromKey = find(op.from);
            const cur =
              fromKey === undefined ? null : (files.get(fromKey) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (fromKey === undefined || !cur)
              throw new Error("missing rename source");
            files.delete(fromKey);
            const toKey = find(op.to);
            if (toKey !== undefined) files.delete(toKey);
            files.set(op.to, cur);
          }
        },
      };
    }

    async function rotateFromE2ToE3(
      remote: FakeRemoteStore,
      e2CardJson: string,
      pw2: string,
      pw3: string,
      ignoreShared = false
    ) {
      const stRot = await StateStore.open(`rot-e3-${crypto.randomUUID()}`);
      const u2 = await unlockVaultV2({
        remote,
        state: stRot,
        password: pw2,
        recoveryCard: e2CardJson,
      });
      const diskRot = memDisk();
      if (ignoreShared) diskRot.ignored = (p) => p === "shared.md";
      const engRot = await SyncEngine.open(
        remote,
        stRot,
        u2.session,
        diskRot as unknown as Disk,
        false
      );
      await initFreshEpochDevice({
        engine: engRot,
        verifyLocalDiskEmpty: async () => diskRot.files.size === 0,
      });
      await engRot.pull();
      const prep3 = await prepareEpochCutover({
        remote,
        state: stRot,
        session: u2.session,
        newPassword: pw3,
        stage1SecretsConfirmed: true,
      });
      await freezeEpochCutover({
        remote,
        state: stRot,
        sourceSession: u2.session,
        password: pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      const rb3 = await buildEpochCutoverRoot({
        remote,
        state: stRot,
        sourceSession: u2.session,
        password: pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      await confirmEpochCutoverFinalCard({
        state: stRot,
        password: pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
        confirmedByUser: true,
      });
      await enterEpochCutoverCommitting({
        remote,
        state: stRot,
        sourceSession: u2.session,
        password: pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
        confirmFinalCardBackedUp: true,
      });
      await sendEpochCutoverActivation({
        remote,
        state: stRot,
        sourceSession: u2.session,
        password: pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      stRot.close();
      return {
        skE3: prep3.secretKeyEncoded,
        cardE3: rb3.finalCardJson,
      };
    }

    type Scenario =
      | "retire-before-disk-clean"
      | "retire-before-disk-edited"
      | "retire-after-disk-recreated"
      | "keep-before-disk-clean"
      | "keep-after-disk-edited";

    const scenarios: Scenario[] = [
      "retire-before-disk-clean",
      "retire-before-disk-edited",
      "retire-after-disk-recreated",
      "keep-before-disk-clean",
      "keep-after-disk-edited",
    ];

    for (const sc of scenarios) {
      const isKeep = sc.startsWith("keep-");
      const crashAfterDisk =
        sc === "retire-after-disk-recreated" || sc === "keep-after-disk-edited";
      const v = await createE1Vault("pw-r5-e1");
      const stB1 = await StateStore.open(`r5-b1-${crypto.randomUUID()}`);
      const diskB1 = memDisk();
      const engB1 = await SyncEngine.open(
        v.remote,
        stB1,
        v.session,
        diskB1 as unknown as Disk,
        false
      );
      const cDbId = `r5-c-${crypto.randomUUID()}`;
      const stC = await StateStore.open(cDbId);
      const diskC = winMemDisk();
      const engC = await SyncEngine.open(
        v.remote,
        stC,
        v.session,
        diskC as unknown as Disk,
        false
      );

      let now = 2000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        now = 2000;
        await pushLocal(v, "Shared.md", "胜方-A", 2000);
        now = 3000;
        diskB1.files.set("shared.md", { data: utf8("落败-B1"), mtimeMs: 3000 });
        await engB1.push("shared.md", utf8("落败-B1"), 3000);
      } finally {
        clock.mockRestore();
      }

      // C 在 E1 拉取形成 Shared.md=A + Q=B1 独立别名
      await engC.pull();
      const copyPath = (await stC.getCaseAliases())["shared.md"]!.localPath;
      expect(copyPath, sc).toContain(".case-conflict-");

      // C 离线期间：retire 场景远端删 shared.md；keep 场景远端更新 shared.md 为 B2 并保持切钥端 C7 干净
      if (!isKeep) {
        diskB1.files.delete("shared.md");
        await engB1.change({ kind: "delete", path: "shared.md" });
      } else {
        diskB1.files.set("shared.md", { data: utf8("落败-B2"), mtimeMs: 3500 });
        await engB1.push("shared.md", utf8("落败-B2"), 3500);
        v.disk.ignored = (p) => p === "shared.md";
      }
      await v.engine.pull();
      const { skE: skE2, finalCardJson: cardE2 } = await activateE2(
        v,
        "pw-r5-e2"
      );

      // C 加入 E2，在 commitEpochJoin 后、物理物化前或物化后精确断电
      const uC2 = await unlockVaultV2({
        remote: v.remote,
        state: stC,
        password: "pw-r5-e2",
        recoveryCard: cardE2,
      });
      const origCommitJoin = stC.commitEpochJoin.bind(stC);
      const origWriteBox = stC.writeEpochJoinBoxMarker.bind(stC);
      if (!crashAfterDisk) {
        stC.commitEpochJoin = async (a) => {
          await origCommitJoin(a);
          throw new Error("power-cut-before-alias-disk");
        };
      } else {
        let crashed = false;
        stC.writeEpochJoinBoxMarker = async (a) => {
          await origWriteBox(a);
          const idx = a.planIndex as
            | { paths?: Record<string, { stage?: string }> }
            | undefined;
          if (!crashed && idx?.paths?.["shared.md"]?.stage === "disk-applied") {
            crashed = true;
            throw new Error("power-cut-after-alias-disk");
          }
        };
      }
      const engC2 = await SyncEngine.open(
        v.remote,
        stC,
        uC2.session,
        diskC as unknown as Disk,
        false
      );
      await expect(
        joinEpoch({
          engine: engC2,
          password: "pw-r5-e2",
          secretKeyEncoded: skE2,
          priorSession: v.session,
        })
      ).rejects.toThrow(
        crashAfterDisk
          ? "power-cut-after-alias-disk"
          : "power-cut-before-alias-disk"
      );
      stC.commitEpochJoin = origCommitJoin;
      stC.writeEpochJoinBoxMarker = origWriteBox;
      // state-installed 断电窗口内，未完成的物理别名所有权仍持续留在 state.getCaseAliases()
      if (!crashAfterDisk) {
        expect((await stC.getCaseAliases())["shared.md"]?.localPath, sc).toBe(
          copyPath
        );
      }
      stC.close();

      // 断电间隙用户对副本做真实编辑或重建
      if (sc === "retire-before-disk-edited") {
        diskC.files.set(copyPath, { data: utf8("断电编辑-L1"), mtimeMs: 4000 });
      } else if (sc === "retire-after-disk-recreated") {
        expect(diskC.files.has(copyPath), sc).toBe(false);
        diskC.files.set(copyPath, { data: utf8("断电重建-L2"), mtimeMs: 4000 });
      } else if (sc === "keep-after-disk-edited") {
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("落败-B2");
        diskC.files.set(copyPath, { data: utf8("断电再改-L3"), mtimeMs: 4000 });
      }

      // 另一台干净设备直接切至 E3，C 重开数据库改从 E3 接管未完成 E2 join
      const { skE3, cardE3 } = await rotateFromE2ToE3(
        v.remote,
        cardE2,
        "pw-r5-e2",
        "pw-r5-e3",
        isKeep
      );
      const stC3 = await StateStore.open(cDbId);
      const uC3 = await unlockVaultV2({
        remote: v.remote,
        state: stC3,
        password: "pw-r5-e3",
        recoveryCard: cardE3,
      });
      const engC3 = await SyncEngine.open(
        v.remote,
        stC3,
        uC3.session,
        diskC as unknown as Disk,
        false
      );
      const res3 = await joinEpoch({
        engine: engC3,
        password: "pw-r5-e3",
        secretKeyEncoded: skE3,
        priorSession: uC2.session,
      });
      expect(res3.status, sc).toBe("completed");

      // 1. E3 零额外 admit（严禁把已退役副本 Q 当未跟踪文件 replay-put！）
      const adm3 = await readAdmission(
        { remote: v.remote, state: stC3, session: uC3.session },
        { full: true }
      );
      expect(adm3.state.admittedSeq[engC3.deviceId] ?? 0, sc).toBe(0);

      // 2. 胜方 Shared.md 毫发无损
      expect(decode(diskC.files.get("Shared.md")!.data), sc).toBe("胜方-A");
      expect(stC3.files.get("Shared.md")?.blob.plainSha256, sc).toBe(
        await sha256(utf8("胜方-A"))
      );

      // 3. 逐场景验证最终磁盘、独立别名、无损 held 保全与冷启动 Cycle 零误推
      if (sc === "retire-before-disk-clean") {
        expect(diskC.files.has(copyPath), sc).toBe(false);
        expect(stC3.files.has("shared.md"), sc).toBe(false);
        expect((await stC3.getCaseAliases())["shared.md"], sc).toBeUndefined();
      } else if (
        sc === "retire-before-disk-edited" ||
        sc === "retire-after-disk-recreated"
      ) {
        const expectedText =
          sc === "retire-before-disk-edited" ? "断电编辑-L1" : "断电重建-L2";
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe(expectedText);
        expect(stC3.files.has("shared.md"), sc).toBe(false);
        expect((await stC3.getCaseAliases())["shared.md"], sc).toBeUndefined();
        const rec = stC3
          .getRetainedUnrecovered()
          .find((r) => r.path === copyPath);
        expect(rec, sc).toBeDefined();
        expect(await stC3.readRetainedBytes(rec!, "inline"), sc).toEqual(
          utf8(expectedText)
        );
      } else if (sc === "keep-before-disk-clean") {
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("落败-B2");
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect(await stC3.getCaseAliases(), sc).toEqual({
          "shared.md": {
            localPath: copyPath,
            materializedSha256: await sha256(utf8("落败-B2")),
          },
        });
      } else {
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("断电再改-L3");
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect((await stC3.getCaseAliases())["shared.md"]?.localPath, sc).toBe(
          copyPath
        );
        const rec = stC3
          .getRetainedUnrecovered()
          .find((r) => r.path === copyPath);
        expect(rec, sc).toBeDefined();
        expect(await stC3.readRetainedBytes(rec!, "inline"), sc).toEqual(
          utf8("断电再改-L3")
        );
      }

      const { Cycle } = await import("../src/sync/cycle");
      const postCycle = await new Cycle(engC3, diskC).run(
        new AbortController().signal
      );
      expect(postCycle.pushed, sc).toBe(0);
      expect(decode(diskC.files.get("Shared.md")!.data), sc).toBe("胜方-A");

      v.st.close();
      stB1.close();
      stC3.close();
    }
  }, 30_000);

  it("R6 P0-1a: reduceInterruptedAliasPlan × decideAliasJoinTerminal 全笛卡尔矩阵闭合（before/target/edited/unknown × 目标存在/删除）", () => {
    const cases: Array<{
      beforeSha256: string | null;
      targetSha256: string | null;
    }> = [
      { beforeSha256: "B", targetSha256: null },
      { beforeSha256: "B", targetSha256: "T" },
      { beforeSha256: null, targetSha256: "T" },
    ];
    const actuals: Array<string | null> = [null, "B", "T", "C"];
    const remotes: Array<{ present: boolean; sha: string | null }> = [
      { present: false, sha: null },
      { present: true, sha: "T" },
      { present: true, sha: "D" },
    ];

    let checked = 0;
    for (const { beforeSha256, targetSha256 } of cases) {
      for (const applied of [false, true]) {
        for (const actualSha256 of actuals) {
          for (const physicalIgnored of [false, true]) {
            const state = reduceInterruptedAliasPlan({
              logicalPath: "shared.md",
              physicalPath: "shared.case-conflict-1.md",
              beforeSha256,
              targetSha256,
              applied,
              actualSha256: physicalIgnored ? null : actualSha256,
              physicalIgnored,
            });

            // Stage 1 不变量校验
            if (physicalIgnored) {
              expect(state.kind).toBe("owned");
            } else if (actualSha256 === targetSha256) {
              if (targetSha256 === null) {
                expect(state).toEqual({
                  kind: "retired",
                  logicalPath: "shared.md",
                  localPath: "shared.case-conflict-1.md",
                  origin: "target",
                });
              } else {
                expect(state).toEqual({
                  kind: "owned",
                  logicalPath: "shared.md",
                  localPath: "shared.case-conflict-1.md",
                  materializedSha256: targetSha256,
                  origin: "target",
                });
              }
            } else if (!applied && actualSha256 === beforeSha256) {
              expect(state).toEqual({
                kind: "owned",
                logicalPath: "shared.md",
                localPath: "shared.case-conflict-1.md",
                materializedSha256: beforeSha256,
                origin: "before",
              });
            } else {
              expect(state.kind).toBe("held");
              if (state.kind === "held") {
                expect(state.origin).toBe(applied ? "edited" : "unknown");
                expect(state.missingOnDisk).toBe(actualSha256 === null);
              }
            }

            // Stage 2 笛卡尔校验：每种状态 × 远端存在/删除 × 物理路径是否被占用/已 held
            for (const remote of remotes) {
              for (const remoteHasLocalPath of [false, true]) {
                for (const physicalAlreadyHeld of [false, true]) {
                  const decision = decideAliasJoinTerminal({
                    state,
                    remotePresent: remote.present,
                    remoteSha256: remote.sha,
                    remoteHasLocalPath,
                    copyIgnored: physicalIgnored,
                    copyActualSha256: physicalIgnored ? null : actualSha256,
                    physicalAlreadyHeld,
                  });
                  checked++;

                  if (state.kind === "retired") {
                    if (!remote.present) {
                      expect(decision).toEqual({
                        kind: "retired-consumed",
                        releaseLocalPathToRemote: remoteHasLocalPath,
                      });
                    } else {
                      expect(decision).toEqual({
                        kind: "re-owned-materialize",
                        materializedSha256: null,
                        oldPhysicalDisposition: "none",
                      });
                    }
                    continue;
                  }

                  // R7 P0-1 全局物理路径唯一所有权：远端仍存在且 Q 被另一认证逻辑路径占用时，任何状态都绝不复用 Q
                  if (remote.present && remoteHasLocalPath) {
                    expect(decision.kind).toBe("re-owned-materialize");
                    if (decision.kind !== "re-owned-materialize") continue;
                    const copySha = physicalIgnored ? null : actualSha256;
                    const expectedDisposition = physicalAlreadyHeld
                      ? "none"
                      : state.kind === "held"
                        ? state.missingOnDisk || copySha === null
                          ? "hold-missing-on-new"
                          : "hold-edited"
                        : physicalIgnored || copySha === null
                          ? "none"
                          : state.materializedSha256 !== null &&
                              copySha === state.materializedSha256
                            ? "release-clean"
                            : "hold-edited";
                    expect(decision.oldPhysicalDisposition).toBe(
                      expectedDisposition
                    );
                    continue;
                  }

                  if (physicalAlreadyHeld) {
                    expect(decision.kind).not.toBe("owned-clean-align");
                    expect(decision.kind).toBe(
                      remote.present ? "owned-skip" : "retired-consumed"
                    );
                    continue;
                  }

                  if (state.kind === "held") {
                    if (state.missingOnDisk) {
                      if (!remote.present) {
                        expect(decision.kind).toBe("retired-consumed");
                      } else {
                        expect(decision).toEqual({
                          kind: "held",
                          reason: "missing-copy",
                          keepNextAlias: true,
                          nextMaterializedSha256: state.materializedSha256,
                        });
                      }
                    } else if (
                      remote.present &&
                      remote.sha !== null &&
                      actualSha256 === remote.sha
                    ) {
                      expect(decision).toEqual({
                        kind: "owned-skip",
                        nextMaterializedSha256: remote.sha,
                      });
                    } else {
                      expect(decision).toEqual({
                        kind: "held",
                        reason: "edited-copy",
                        keepNextAlias: remote.present,
                        nextMaterializedSha256: state.materializedSha256,
                      });
                    }
                    continue;
                  }

                  // state.kind === "owned"
                  if (!remote.present) {
                    expect(decision.kind).not.toBe("re-owned-materialize");
                    if (
                      !physicalIgnored &&
                      actualSha256 !== null &&
                      state.materializedSha256 !== null &&
                      actualSha256 === state.materializedSha256 &&
                      !remoteHasLocalPath
                    ) {
                      expect(decision).toEqual({
                        kind: "owned-clean-align",
                        expectedLocalSha256: actualSha256,
                        planDiskSha256: null,
                        keepNextAlias: false,
                        nextMaterializedSha256: null,
                      });
                    }
                  } else if (physicalIgnored) {
                    expect(decision.kind).toBe("owned-skip");
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 2 * 4 * 2 * 3 * 2 * 2);
  });

  it("R6 P0-1b: E1→E2 已确认落盘(disk-applied)后断电再切 E3：退役干净/退役后 E3 重创(空闲与占用 Q)/保留后用户删副本全闭环", async () => {
    function winMemDisk() {
      const files = new Map<string, { data: Bytes; mtimeMs: number }>();
      const find = (p: string) =>
        [...files.keys()].find((k) => k.toLowerCase() === p.toLowerCase());
      return {
        files,
        list: () =>
          [...files.entries()].map(([path, v]) => ({
            path,
            size: v.data.length,
            mtimeMs: v.mtimeMs,
          })),
        async read(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k) ?? null);
        },
        async size(p: string) {
          const k = find(p);
          return k === undefined ? null : (files.get(k)?.data.length ?? null);
        },
        async apply(op: Op, content?: Bytes, expected?: string | null) {
          if (op.kind === "put") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined && k !== op.path) files.delete(k);
            files.set(op.path, {
              data: content ?? new Uint8Array(),
              mtimeMs: op.mtimeMs,
            });
          } else if (op.kind === "delete") {
            const k = find(op.path);
            const cur = k === undefined ? null : (files.get(k) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (k !== undefined) files.delete(k);
          } else {
            const fromKey = find(op.from);
            const cur =
              fromKey === undefined ? null : (files.get(fromKey) ?? null);
            const curSha = cur ? await sha256(cur.data) : null;
            if (expected !== undefined && curSha !== expected)
              throw new Error("Local file changed");
            if (fromKey === undefined || !cur)
              throw new Error("missing rename source");
            files.delete(fromKey);
            const toKey = find(op.to);
            if (toKey !== undefined) files.delete(toKey);
            files.set(op.to, cur);
          }
        },
      };
    }

    async function rotateToE3(args: {
      remote: FakeRemoteStore;
      e2CardJson: string;
      pw2: string;
      pw3: string;
      ignoreShared?: boolean;
      extraWritesBeforeCutover?: Array<{ path: string; text: string }>;
    }) {
      const stRot = await StateStore.open(`r6-rot-${crypto.randomUUID()}`);
      const u2 = await unlockVaultV2({
        remote: args.remote,
        state: stRot,
        password: args.pw2,
        recoveryCard: args.e2CardJson,
      });
      const diskRot = memDisk();
      if (args.ignoreShared) diskRot.ignored = (p) => p === "shared.md";
      const engRot = await SyncEngine.open(
        args.remote,
        stRot,
        u2.session,
        diskRot as unknown as Disk,
        false
      );
      await initFreshEpochDevice({
        engine: engRot,
        verifyLocalDiskEmpty: async () => diskRot.files.size === 0,
      });
      await engRot.pull();
      if (args.extraWritesBeforeCutover?.length) {
        const stWriter = await StateStore.open(`r6-wr-${crypto.randomUUID()}`);
        const uW = await unlockVaultV2({
          remote: args.remote,
          state: stWriter,
          password: args.pw2,
          recoveryCard: args.e2CardJson,
        });
        const diskW = memDisk();
        const engW = await SyncEngine.open(
          args.remote,
          stWriter,
          uW.session,
          diskW as unknown as Disk,
          false
        );
        await initFreshEpochDevice({
          engine: engW,
          verifyLocalDiskEmpty: async () => diskW.files.size === 0,
        });
        await engW.pull();
        for (const w of args.extraWritesBeforeCutover) {
          diskW.files.set(w.path, { data: utf8(w.text), mtimeMs: 4200 });
          await engW.push(w.path, utf8(w.text), 4200);
        }
        stWriter.close();
        await engRot.pull();
      }
      const prep3 = await prepareEpochCutover({
        remote: args.remote,
        state: stRot,
        session: u2.session,
        newPassword: args.pw3,
        stage1SecretsConfirmed: true,
      });
      await freezeEpochCutover({
        remote: args.remote,
        state: stRot,
        sourceSession: u2.session,
        password: args.pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      const rb3 = await buildEpochCutoverRoot({
        remote: args.remote,
        state: stRot,
        sourceSession: u2.session,
        password: args.pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      await confirmEpochCutoverFinalCard({
        state: stRot,
        password: args.pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
        confirmedByUser: true,
      });
      await enterEpochCutoverCommitting({
        remote: args.remote,
        state: stRot,
        sourceSession: u2.session,
        password: args.pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
        confirmFinalCardBackedUp: true,
      });
      await sendEpochCutoverActivation({
        remote: args.remote,
        state: stRot,
        sourceSession: u2.session,
        password: args.pw3,
        secretKeyEncoded: prep3.secretKeyEncoded,
      });
      stRot.close();
      return { skE3: prep3.secretKeyEncoded, cardE3: rb3.finalCardJson };
    }

    type R6Scenario =
      | "retire-after-disk-clean"
      | "retire-after-disk-clean-e3-recreated"
      | "retire-after-disk-clean-e3-recreated-q-occupied"
      | "keep-after-disk-deleted-by-user"
      | "r7-q-independent-same-del-logical"
      | "r7-q-independent-same-del-q"
      | "r7-q-independent-diff-del-logical"
      | "r7-q-independent-diff-del-q";

    const scenarios: R6Scenario[] = [
      "retire-after-disk-clean",
      "retire-after-disk-clean-e3-recreated",
      "retire-after-disk-clean-e3-recreated-q-occupied",
      "keep-after-disk-deleted-by-user",
      "r7-q-independent-same-del-logical",
      "r7-q-independent-same-del-q",
      "r7-q-independent-diff-del-logical",
      "r7-q-independent-diff-del-q",
    ];

    for (const sc of scenarios) {
      // R7 P0-1：E2 已更新副本 Q=B2 后断电，E3 同时保留 shared.md=B2 并合法新增独立文件 Q（同/异摘要）
      const isR7 = sc.startsWith("r7-");
      const r7IndependentText = sc.includes("-same-") ? "落败-B2" : "独立-X";
      const isKeep = sc === "keep-after-disk-deleted-by-user" || isR7;
      const v = await createE1Vault("pw-r6-e1");
      const stB1 = await StateStore.open(`r6-b1-${crypto.randomUUID()}`);
      const diskB1 = memDisk();
      const engB1 = await SyncEngine.open(
        v.remote,
        stB1,
        v.session,
        diskB1 as unknown as Disk,
        false
      );
      const cDbId = `r6-c-${crypto.randomUUID()}`;
      const stC = await StateStore.open(cDbId);
      const diskC = winMemDisk();
      const engC = await SyncEngine.open(
        v.remote,
        stC,
        v.session,
        diskC as unknown as Disk,
        false
      );

      let now = 2000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        now = 2000;
        await pushLocal(v, "Shared.md", "胜方-A", 2000);
        now = 3000;
        diskB1.files.set("shared.md", { data: utf8("落败-B1"), mtimeMs: 3000 });
        await engB1.push("shared.md", utf8("落败-B1"), 3000);
      } finally {
        clock.mockRestore();
      }

      await engC.pull();
      const copyPath = (await stC.getCaseAliases())["shared.md"]!.localPath;

      if (!isKeep) {
        diskB1.files.delete("shared.md");
        await engB1.change({ kind: "delete", path: "shared.md" });
      } else {
        diskB1.files.set("shared.md", { data: utf8("落败-B2"), mtimeMs: 3500 });
        await engB1.push("shared.md", utf8("落败-B2"), 3500);
        v.disk.ignored = (p) => p === "shared.md";
      }
      await v.engine.pull();
      const { skE: skE2, finalCardJson: cardE2 } = await activateE2(
        v,
        "pw-r6-e2"
      );

      const uC2 = await unlockVaultV2({
        remote: v.remote,
        state: stC,
        password: "pw-r6-e2",
        recoveryCard: cardE2,
      });
      const origWriteBox = stC.writeEpochJoinBoxMarker.bind(stC);
      let crashed = false;
      stC.writeEpochJoinBoxMarker = async (a) => {
        await origWriteBox(a);
        const idx = a.planIndex as
          | { paths?: Record<string, { stage?: string }> }
          | undefined;
        if (!crashed && idx?.paths?.["shared.md"]?.stage === "disk-applied") {
          crashed = true;
          throw new Error("power-cut-after-disk-applied");
        }
      };
      const engC2 = await SyncEngine.open(
        v.remote,
        stC,
        uC2.session,
        diskC as unknown as Disk,
        false
      );
      await expect(
        joinEpoch({
          engine: engC2,
          password: "pw-r6-e2",
          secretKeyEncoded: skE2,
          priorSession: v.session,
        })
      ).rejects.toThrow("power-cut-after-disk-applied");
      stC.writeEpochJoinBoxMarker = origWriteBox;
      stC.close();

      if (!isKeep) {
        // E2 已确认删除 Q，且用户无任何新建/编辑动作
        expect(diskC.files.has(copyPath), sc).toBe(false);
      } else {
        // E2 已确认写盘 B2，断电间隙用户手动删除副本 Q（R7 场景用户无任何动作）
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("落败-B2");
        if (!isR7) diskC.files.delete(copyPath);
      }

      const extraWritesBeforeCutover =
        sc === "retire-after-disk-clean-e3-recreated"
          ? [{ path: "shared.md", text: "重创-D" }]
          : sc === "retire-after-disk-clean-e3-recreated-q-occupied"
            ? [
                { path: "shared.md", text: "重创-D" },
                { path: copyPath, text: "占用-X" },
              ]
            : isR7
              ? [{ path: copyPath, text: r7IndependentText }]
              : [];

      const { skE3, cardE3 } = await rotateToE3({
        remote: v.remote,
        e2CardJson: cardE2,
        pw2: "pw-r6-e2",
        pw3: "pw-r6-e3",
        ignoreShared:
          isKeep || sc.startsWith("retire-after-disk-clean-e3-recreated"),
        extraWritesBeforeCutover,
      });

      const stC3 = await StateStore.open(cDbId);
      const uC3 = await unlockVaultV2({
        remote: v.remote,
        state: stC3,
        password: "pw-r6-e3",
        recoveryCard: cardE3,
      });
      const engC3 = await SyncEngine.open(
        v.remote,
        stC3,
        uC3.session,
        diskC as unknown as Disk,
        false
      );
      const res3 = await joinEpoch({
        engine: engC3,
        password: "pw-r6-e3",
        secretKeyEncoded: skE3,
        priorSession: uC2.session,
      });
      expect(res3.status, sc).toBe("completed");

      const adm3 = await readAdmission(
        { remote: v.remote, state: stC3, session: uC3.session },
        { full: true }
      );
      expect(adm3.state.admittedSeq[engC3.deviceId] ?? 0, sc).toBe(0);
      expect(decode(diskC.files.get("Shared.md")!.data), sc).toBe("胜方-A");
      expect(stC3.files.get("Shared.md")?.blob.plainSha256, sc).toBe(
        await sha256(utf8("胜方-A"))
      );

      if (sc === "retire-after-disk-clean") {
        // R6 P0-1 精确反例：已退役逻辑路径绝不得回流普通三方循环误读胜方并 replay-put 复活
        expect(stC3.files.has("shared.md"), sc).toBe(false);
        expect((await stC3.getCaseAliases())["shared.md"], sc).toBeUndefined();
        expect(diskC.files.has(copyPath), sc).toBe(false);
      } else if (sc === "retire-after-disk-clean-e3-recreated") {
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect(await stC3.getCaseAliases(), sc).toEqual({
          "shared.md": {
            localPath: copyPath,
            materializedSha256: await sha256(utf8("重创-D")),
          },
        });
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("重创-D");
      } else if (sc === "retire-after-disk-clean-e3-recreated-q-occupied") {
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect(stC3.files.has(copyPath), sc).toBe(true);
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe("占用-X");
        const reowned = (await stC3.getCaseAliases())["shared.md"];
        expect(reowned, sc).toBeDefined();
        expect(reowned!.localPath, sc).not.toBe(copyPath);
        expect(reowned!.localPath.toLowerCase(), sc).not.toBe("shared.md");
        expect(reowned!.materializedSha256, sc).toBe(
          await sha256(utf8("重创-D"))
        );
        expect(decode(diskC.files.get(reowned!.localPath)!.data), sc).toBe(
          "重创-D"
        );
      } else if (isR7) {
        // R7 P0-1 精确反例：Q 已被独立认证逻辑路径占用时，别名绝不复用 Q，迁往全局唯一新物理路径
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect(stC3.files.has(copyPath), sc).toBe(true);
        expect(decode(diskC.files.get(copyPath)!.data), sc).toBe(
          r7IndependentText
        );
        const moved = (await stC3.getCaseAliases())["shared.md"];
        expect(moved, sc).toBeDefined();
        const movedFold = moved!.localPath.toLowerCase();
        expect(movedFold, sc).not.toBe(copyPath.toLowerCase());
        expect(movedFold, sc).not.toBe("shared.md");
        expect(moved!.materializedSha256, sc).toBe(
          await sha256(utf8("落败-B2"))
        );
        expect(decode(diskC.files.get(moved!.localPath)!.data), sc).toBe(
          "落败-B2"
        );
        expect(
          stC3.getRetainedUnrecovered().filter((r) => r.path === copyPath),
          sc
        ).toEqual([]);

        // 随后另一设备在 E3 删除任一侧，另一侧的磁盘、认证树与 admit 均不受波及
        const stW3 = await StateStore.open(`r7-w3-${crypto.randomUUID()}`);
        const uW3 = await unlockVaultV2({
          remote: v.remote,
          state: stW3,
          password: "pw-r6-e3",
          recoveryCard: cardE3,
        });
        const diskW3 = memDisk();
        const engW3 = await SyncEngine.open(
          v.remote,
          stW3,
          uW3.session,
          diskW3 as unknown as Disk,
          false
        );
        await initFreshEpochDevice({
          engine: engW3,
          verifyLocalDiskEmpty: async () => diskW3.files.size === 0,
        });
        await engW3.pull();
        const delTarget = sc.endsWith("-del-logical") ? "shared.md" : copyPath;
        diskW3.files.delete(delTarget);
        await engW3.change({ kind: "delete", path: delTarget });
        stW3.close();

        const { Cycle: CycleR7 } = await import("../src/sync/cycle");
        const delCycle = await new CycleR7(engC3, diskC).run(
          new AbortController().signal
        );
        expect(delCycle.pushed, sc).toBe(0);
        if (delTarget === "shared.md") {
          expect(stC3.files.has("shared.md"), sc).toBe(false);
          expect(
            (await stC3.getCaseAliases())["shared.md"],
            sc
          ).toBeUndefined();
          expect(diskC.files.has(moved!.localPath), sc).toBe(false);
          expect(stC3.files.has(copyPath), sc).toBe(true);
          expect(decode(diskC.files.get(copyPath)!.data), sc).toBe(
            r7IndependentText
          );
        } else {
          expect(stC3.files.has(copyPath), sc).toBe(false);
          expect(diskC.files.has(copyPath), sc).toBe(false);
          expect(stC3.files.has("shared.md"), sc).toBe(true);
          expect((await stC3.getCaseAliases())["shared.md"], sc).toEqual(moved);
          expect(decode(diskC.files.get(moved!.localPath)!.data), sc).toBe(
            "落败-B2"
          );
        }
        const admDel = await readAdmission(
          { remote: v.remote, state: stC3, session: uC3.session },
          { full: true }
        );
        expect(admDel.state.admittedSeq[engC3.deviceId] ?? 0, sc).toBe(0);
      } else {
        // keep-after-disk-deleted-by-user：不静默复活用户已删副本，持久 held(deleted: true)
        expect(diskC.files.has(copyPath), sc).toBe(false);
        expect(stC3.files.has("shared.md"), sc).toBe(true);
        expect((await stC3.getCaseAliases())["shared.md"]?.localPath, sc).toBe(
          copyPath
        );
        const rec = stC3
          .getRetainedUnrecovered()
          .find(
            (r) =>
              r.path === copyPath &&
              r.sourceKind === "case-alias-join-missing-copy"
          );
        expect(rec, sc).toBeDefined();
        expect(rec!.deleted, sc).toBe(true);
      }

      const { Cycle } = await import("../src/sync/cycle");
      const postCycle = await new Cycle(engC3, diskC).run(
        new AbortController().signal
      );
      expect(postCycle.pushed, sc).toBe(0);
      expect(decode(diskC.files.get("Shared.md")!.data), sc).toBe("胜方-A");

      v.st.close();
      stB1.close();
      stC3.close();
    }
  }, 30_000);
});
