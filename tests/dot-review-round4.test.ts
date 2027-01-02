import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { readAdmission } from "../src/sync/admission-io";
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
import { EPOCH_SUPERSEDED_JOIN_BOX_META_KEY } from "../src/sync/epoch-join-guard";
import { commitKeyFor } from "../src/sync/epoch-ns";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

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
  expect(decode((await e2B.disk.read("doc.md"))!.data)).toBe("A-root-version");
  expect(decode((await e2C.disk.read("doc.md"))!.data)).toBe("A-root-version");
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
