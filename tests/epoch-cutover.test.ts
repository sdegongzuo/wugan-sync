import { parse } from "valibot";
import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { KeyWrapV2Entry } from "../src/core/schema-v2";
import { type Bytes, decode, random, sha256, utf8 } from "../src/crypto/bytes";
import { generateSecretKey } from "../src/crypto/secret-key";
import { buildKeyWrapV2, computeEntryMac } from "../src/crypto/two-secret";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { EpochFrozenError } from "../src/sync/admission";
import {
  confirmAndBootstrapAdmission,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  abandonEpochCutover,
  buildEpochCutoverRoot,
  CUTOVER_BOX_META_KEY,
  confirmEpochCutoverFinalCard,
  EpochCommittingNeedsOldKeyError,
  EpochCutoverGateError,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  hasEpochCutoverBox,
  loadEpochCutoverDraft,
  peekEpochCutoverIndex,
  prepareEpochCutover,
  recoverCommittingEpoch,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import type { VaultSession } from "../src/sync/vault";
import {
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  serializeKeyWrapLine,
  unlockVaultV2,
} from "../src/sync/vault-v2";

function ossRemote() {
  const r = Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
  });
  (
    r as FakeRemoteStore & { bucketVersioning: () => Promise<"disabled"> }
  ).bucketVersioning = async () => "disabled";
  return r;
}

function memDisk() {
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  return {
    files,
    async read(p: string) {
      return files.get(p) ?? null;
    },
    async size(p: string) {
      return files.get(p)?.data.length ?? null;
    },
    async apply(
      op: {
        kind: string;
        path?: string;
        from?: string;
        to?: string;
        mtimeMs?: number;
      },
      content?: Bytes
    ) {
      if (op.kind === "delete" && op.path) files.delete(op.path);
      else if (op.kind === "rename" && op.from && op.to) {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (op.kind === "put" && op.path && content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs ?? 0 });
      }
    },
  };
}

function mustAuth(s: VaultSession): CryptoKey {
  if (!s.authKey) throw new Error("missing authKey");
  return s.authKey;
}

function bodyText(body: ArrayBuffer | Uint8Array | undefined): string {
  if (!body) return "";
  return decode(new Uint8Array(body));
}

async function setupVault(oldPassword = "pw-old") {
  const remote = ossRemote();
  const dbId = `cutover-${crypto.randomUUID()}`;
  const st = await StateStore.open(dbId);
  await prepareVaultV2Draft({
    state: st,
    password: oldPassword,
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({
    remote,
    state: st,
    password: oldPassword,
  });
  const session: VaultSession = out.session;
  await confirmAndBootstrapAdmission({ remote, state: st, session });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return { remote, st, dbId, session, engine, disk, oldPassword };
}

function containsAscii(hay: Bytes, needle: string): boolean {
  const n = utf8(needle);
  for (let i = 0; i <= hay.length - n.length; i++) {
    let ok = true;
    for (let j = 0; j < n.length; j++)
      if (hay[i + j] !== n[j]) {
        ok = false;
        break;
      }
    if (ok) return true;
  }
  return false;
}

async function makeFullDraft(
  v: Awaited<ReturnType<typeof setupVault>>,
  newPw: string
) {
  const prep = await prepareEpochCutover({
    remote: v.remote,
    state: v.st,
    session: v.session,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  const fr = await freezeEpochCutover({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  expect(fr.phase).toBe("frozen");
  const rb = await buildEpochCutoverRoot({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return { prep, rb, newPw };
}

describe("EpochCutover state machine", () => {
  it("二秘密草稿盒保护、完整 E1→E2 撤销、最终卡门禁、精确根装载与 seq 接续", async () => {
    const v = await setupVault("pw-old-E1");
    const oldDev = v.engine.deviceId;
    const big = new Uint8Array(4 * 1024 * 1024 + 4096);
    for (let off = 0; off < big.length; off += 65536)
      big.set(random(Math.min(65536, big.length - off)), off);
    await v.engine.push("notes/a.md", utf8("alpha 笔记内容"), 1111);
    await v.engine.push("notes/dir/b.md", utf8("beta 第二篇"), 2222);
    await v.engine.push("assets/big.bin", big, 3333);

    const newPw = "pw-new-E2-strong";
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    const skE = prep.secretKeyEncoded;
    const box = await v.st.getMeta<{ data: Bytes }>(CUTOVER_BOX_META_KEY);
    expect(box).toBeTruthy();
    if (!box) throw new Error("box missing");
    expect(containsAscii(box.data, skE)).toBe(false);
    expect(containsAscii(box.data, newPw)).toBe(false);
    expect(containsAscii(box.data, prep.recoveryKeyEncoded)).toBe(false);

    await expect(
      loadEpochCutoverDraft({
        state: v.st,
        password: "wrong-new-pw",
        secretKeyEncoded: skE,
      })
    ).rejects.toThrow();
    const otherSk = await generateSecretKey();
    await expect(
      loadEpochCutoverDraft({
        state: v.st,
        password: newPw,
        secretKeyEncoded: otherSk.encoded,
      })
    ).rejects.toThrow();

    const fr = await freezeEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(fr.phase).toBe("frozen");
    const admF = await readAdmission({
      remote: v.remote,
      state: v.st,
      session: v.session,
    });
    expect(admF.state.status).toBe("FROZEN");
    expect(fr.frozenAdmissionFrontier?.[oldDev]).toBe(3);

    const rb1 = await buildEpochCutoverRoot({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(rb1.finalCard.epoch).toBe(2);
    expect(rb1.rootFingerprint).toHaveLength(16);

    await expect(
      enterEpochCutoverCommitting({
        remote: v.remote,
        state: v.st,
        sourceSession: v.session,
        password: newPw,
        secretKeyEncoded: skE,
        confirmFinalCardBackedUp: true,
      })
    ).rejects.toBeInstanceOf(EpochCutoverGateError);
    await expect(
      confirmEpochCutoverFinalCard({
        state: v.st,
        password: newPw,
        secretKeyEncoded: skE,
        confirmedByUser: false,
      })
    ).rejects.toBeInstanceOf(EpochCutoverGateError);
    const stillFrozen = await readAdmission({
      remote: v.remote,
      state: v.st,
      session: v.session,
    });
    expect(stillFrozen.state.status).toBe("FROZEN");

    v.st.close();
    const stRe = await StateStore.open(v.dbId);
    expect(await hasEpochCutoverBox(stRe)).toBe(true);
    const resumedDraft = await loadEpochCutoverDraft({
      state: stRe,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(resumedDraft?.draft.rootRecordSha256).toBe(
      rb1.finalCard.rootRecordSha256
    );
    const pinMid = await stRe.getV2VaultPin();
    expect(pinMid?.epoch ?? 1).toBe(1);

    const rb2 = await buildEpochCutoverRoot({
      remote: v.remote,
      state: stRe,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(rb2.finalCard.rootRecordSha256).toBe(rb1.finalCard.rootRecordSha256);
    expect(rb2.finalCardJson).toBe(rb1.finalCardJson);

    await confirmEpochCutoverFinalCard({
      state: stRe,
      password: newPw,
      secretKeyEncoded: skE,
      confirmedByUser: true,
    });
    const ci = await enterEpochCutoverCommitting({
      remote: v.remote,
      state: stRe,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
      confirmFinalCardBackedUp: true,
    });
    expect(ci.revision).toBe(1);
    expect(ci.alreadyActive).toBe(false);
    expect(await v.remote.get(ci.candidateKey)).toBeTruthy();

    const act = await sendEpochCutoverActivation({
      remote: v.remote,
      state: stRe,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(act.activated).toBe(true);
    expect(act.session.epoch).toBe(2);
    expect(act.session.epochId).toBe(rb2.finalCard.epochId);
    expect(act.session.rootRecordSha256).toBe(rb2.finalCard.rootRecordSha256);
    const pinAfter = await stRe.getV2VaultPin();
    expect(pinAfter?.epoch).toBe(2);
    expect(pinAfter?.chainHistory?.["2"]).toBeTruthy();

    const stB = await StateStore.open(`cutover-B-${crypto.randomUUID()}`);
    await expect(
      unlockVaultV2({
        remote: v.remote,
        state: stB,
        password: newPw,
        secretKeyText: skE,
      })
    ).rejects.toThrow(/恢复卡/);
    const badCard = { ...rb2.finalCard, rootRecordSha256: "0".repeat(64) };
    await expect(
      unlockVaultV2({
        remote: v.remote,
        state: stB,
        password: newPw,
        secretKeyText: skE,
        recoveryCard: JSON.stringify(badCard),
      })
    ).rejects.toThrow();

    const unlockedB = await unlockVaultV2({
      remote: v.remote,
      state: stB,
      password: newPw,
      recoveryCard: rb2.finalCardJson,
    });
    expect(unlockedB.session.epoch).toBe(2);
    const diskB = memDisk();
    const engineB = await SyncEngine.open(
      v.remote,
      stB,
      unlockedB.session,
      diskB as unknown as Disk,
      false
    );
    await initFreshEpochDevice({
      engine: engineB,
      verifyLocalDiskEmpty: async () => diskB.files.size === 0,
    });
    await engineB.pull();
    expect(diskB.files.size).toBe(3);
    expect(await sha256(diskB.files.get("notes/a.md")?.data as Bytes)).toBe(
      await sha256(utf8("alpha 笔记内容"))
    );
    expect(await sha256(diskB.files.get("notes/dir/b.md")?.data as Bytes)).toBe(
      await sha256(utf8("beta 第二篇"))
    );
    expect(await sha256(diskB.files.get("assets/big.bin")?.data as Bytes)).toBe(
      await sha256(big)
    );
    expect(await stB.getMeta<string>("appliedRootSha256")).toBe(
      rb2.finalCard.rootRecordSha256
    );

    const seenB = (await stB.getSeen()) ?? {};
    expect(seenB[prep.draft.newDeviceId]).toBe(1);
    expect(seenB[oldDev]).toBeUndefined();

    await engineB.push("notes/from-B.md", utf8("B 的新纪元提交"), Date.now());
    const admTarget = await readAdmission(
      { remote: v.remote, state: stB, session: unlockedB.session },
      { full: true }
    );
    expect(admTarget.state.admittedSeq[engineB.deviceId]).toBe(1);
    expect(admTarget.state.admittedSeq[prep.draft.newDeviceId]).toBe(1);
    const nextInitiatorSeq =
      Math.max(
        seenB[prep.draft.newDeviceId] ?? 0,
        admTarget.state.admittedSeq[prep.draft.newDeviceId] ?? 0
      ) + 1;
    expect(nextInitiatorSeq).toBe(2);
    stB.close();
  }, 30_000);

  it("FROZEN 可显式 open 放弃并清除加密盒、恢复普通改密；COMMITTING 禁止放弃", async () => {
    const newPw = "pw-abandon-E2";
    const v2 = await setupVault();
    const p2 = await prepareEpochCutover({
      remote: v2.remote,
      state: v2.st,
      session: v2.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    const skE = p2.secretKeyEncoded;
    expect((await peekEpochCutoverIndex(v2.st))?.phase).toBe("prepared");
    await freezeEpochCutover({
      remote: v2.remote,
      state: v2.st,
      sourceSession: v2.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    await abandonEpochCutover({
      remote: v2.remote,
      state: v2.st,
      sourceSession: v2.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(await hasEpochCutoverBox(v2.st)).toBe(false);
    expect(await peekEpochCutoverIndex(v2.st)).toBeNull();
    const admOpen = await readAdmission({
      remote: v2.remote,
      state: v2.st,
      session: v2.session,
    });
    expect(admOpen.state.status).toBe("PUBLISHING");
    await expect(
      changeVaultPasswordV2({
        remote: v2.remote,
        state: v2.st,
        password: v2.oldPassword,
        newPassword: "pw-changed-after-open",
      })
    ).resolves.toBeTruthy();

    const v3 = await setupVault();
    const { rb } = await makeFullDraft(v3, newPw);
    const skE3 = rb.finalCard.secretKeyEncoded;
    await confirmEpochCutoverFinalCard({
      state: v3.st,
      password: newPw,
      secretKeyEncoded: skE3,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v3.remote,
      state: v3.st,
      sourceSession: v3.session,
      password: newPw,
      secretKeyEncoded: skE3,
      confirmFinalCardBackedUp: true,
    });
    await expect(
      abandonEpochCutover({
        remote: v3.remote,
        state: v3.st,
        sourceSession: v3.session,
        password: newPw,
        secretKeyEncoded: skE3,
      })
    ).rejects.toBeInstanceOf(EpochFrozenError);
    expect(await hasEpochCutoverBox(v3.st)).toBe(true);
    await expect(v3.st.assertResettable()).rejects.toThrow(/不可逆提交阶段/);
  }, 30_000);

  it("AbortSignal 中断/lock 不清加密草稿与 pin，重启恢复后完成激活", async () => {
    const v = await setupVault();
    const newPw = "pw-resume-E2";
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    const skE = prep.secretKeyEncoded;
    await freezeEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    const ac = new AbortController();
    ac.abort();
    await expect(
      buildEpochCutoverRoot({
        remote: v.remote,
        state: v.st,
        sourceSession: v.session,
        password: newPw,
        secretKeyEncoded: skE,
        signal: ac.signal,
      })
    ).rejects.toThrow();
    expect(await hasEpochCutoverBox(v.st)).toBe(true);
    expect((await v.st.getV2VaultPin())?.epoch ?? 1).toBe(1);

    v.st.close();
    const stNew = await StateStore.open(v.dbId);
    expect(
      (
        await loadEpochCutoverDraft({
          state: stNew,
          password: newPw,
          secretKeyEncoded: skE,
        })
      )?.draft.phase
    ).toBe("frozen");
    const rb = await buildEpochCutoverRoot({
      remote: v.remote,
      state: stNew,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    await confirmEpochCutoverFinalCard({
      state: stNew,
      password: newPw,
      secretKeyEncoded: skE,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: stNew,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
      confirmFinalCardBackedUp: true,
    });
    const out = await sendEpochCutoverActivation({
      remote: v.remote,
      state: stNew,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
    });
    expect(out.session.epoch).toBe(2);
    expect(out.session.rootRecordSha256).toBe(rb.finalCard.rootRecordSha256);
  }, 30_000);

  it("异机 recoverCommittingEpoch：无旧会话免旧钥精确续传候选原字节完成激活", async () => {
    const v = await setupVault();
    const newPw = "pw-cross-machine-E2";
    const { rb } = await makeFullDraft(v, newPw);
    const skE = rb.finalCard.secretKeyEncoded;
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: newPw,
      secretKeyEncoded: skE,
      confirmedByUser: true,
    });
    const ci = await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
      confirmFinalCardBackedUp: true,
    });
    const wrapBefore = await v.remote.get(keyWrapV2LogPath);
    const lenBefore = wrapBefore?.size ?? 0;
    expect(ci.candidateKey).toContain(ci.candidateLineSha256);

    const stB = await StateStore.open(`cutover-B2-${crypto.randomUUID()}`);
    const rec = await recoverCommittingEpoch({
      remote: v.remote,
      state: stB,
      password: newPw,
      cardJson: rb.finalCardJson,
    });
    expect(rec.activated).toBe(true);
    expect(rec.session.epoch).toBe(2);
    expect(rec.session.epochId).toBe(rb.finalCard.epochId);
    expect(rec.rebuilt).toBeFalsy();
    const wrapAfter = await v.remote.get(keyWrapV2LogPath);
    expect((wrapAfter?.size ?? 0) - lenBefore).toBeGreaterThan(0);
    const pinB = await stB.getV2VaultPin();
    expect(pinB?.epoch).toBe(2);

    const stB2 = await StateStore.open(`cutover-B3-${crypto.randomUUID()}`);
    await expect(
      recoverCommittingEpoch({
        remote: v.remote,
        state: stB2,
        password: "wrong-pw",
        cardJson: rb.finalCardJson,
      })
    ).rejects.toThrow();
    const badCard = { ...rb.finalCard, epochId: crypto.randomUUID() };
    await expect(
      recoverCommittingEpoch({
        remote: v.remote,
        state: stB2,
        password: newPw,
        cardJson: JSON.stringify(badCard),
      })
    ).rejects.toThrow();
    stB.close();
    stB2.close();
  }, 30_000);

  it("异机续传前发现目标命名空间分片丢失：拒绝退役旧纪元且 key-wrap 零追加", async () => {
    const v = await setupVault();
    await v.engine.push("doc.md", utf8("分片必须完整"), Date.now());
    const newPw = "pw-missing-chunk-E2";
    const { rb } = await makeFullDraft(v, newPw);
    const skE = rb.finalCard.secretKeyEncoded;
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: newPw,
      secretKeyEncoded: skE,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
      confirmFinalCardBackedUp: true,
    });
    const blobKeys = (
      await v.remote.list(`wugan/e/${rb.finalCard.epochId}/blobs/`)
    ).map((o) => o.key);
    expect(blobKeys.length).toBeGreaterThan(0);
    await v.remote.delete(blobKeys[0]);
    const wrapBefore = await v.remote.get(keyWrapV2LogPath);
    const stB = await StateStore.open(`cutover-B4-${crypto.randomUUID()}`);
    await expect(
      recoverCommittingEpoch({
        remote: v.remote,
        state: stB,
        password: newPw,
        cardJson: rb.finalCardJson,
      })
    ).rejects.toThrow();
    const wrapAfter = await v.remote.get(keyWrapV2LogPath);
    expect(wrapAfter?.size).toBe(wrapBefore?.size);
    stB.close();
  }, 30_000);

  it("position 被在途 rewrap 抢占：无旧会话拒绝；带旧会话重包 revision+1 新候选后激活成功", async () => {
    const v = await setupVault("pw-old-preempt");
    await v.engine.push("keep.md", utf8("keep content"), Date.now());
    const newPw = "pw-preempt-E2";
    const { rb } = await makeFullDraft(v, newPw);
    const skE = rb.finalCard.secretKeyEncoded;
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: newPw,
      secretKeyEncoded: skE,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: skE,
      confirmFinalCardBackedUp: true,
    });

    const wrapNow = await v.remote.get(keyWrapV2LogPath);
    const P_kw = wrapNow?.size ?? 0;
    const stEff = await readEffectiveV2(v.remote);
    if (!stEff) throw new Error("stEff missing");
    const masterOld = random(32);
    const newWrapCrypto = await buildKeyWrapV2({
      password: "pw-late-rewrap",
      secretKeyRaw: (await generateSecretKey()).raw,
      master: masterOld,
      vaultId: v.session.vaultId,
      keyVersion: stEff.keyVersion + 1,
    });
    const fields = {
      vaultId: v.session.vaultId,
      keyVersion: stEff.keyVersion + 1,
      crypto: {
        ...stEff.crypto,
        wrappedMasterKey: newWrapCrypto.wrappedMasterKey,
        salt: newWrapCrypto.salt,
        keyCheck: newWrapCrypto.keyCheck,
        secretKeyId: stEff.crypto.secretKeyId,
      },
      recoveryWrap: stEff.recoveryWrap,
      opId: crypto.randomUUID(),
      updatedAtMs: Date.now(),
      updatedByDeviceId: "late-rewrap-device",
    };
    const mac = await computeEntryMac(
      mustAuth(v.session),
      stEff.genesisSha256,
      fields
    );
    const lateRow = parse(KeyWrapV2Entry, { v: 1, ...fields, mac });
    await v.remote.appendObject(
      keyWrapV2LogPath,
      P_kw,
      serializeKeyWrapLine(lateRow),
      "application/octet-stream"
    );

    const stB1 = await StateStore.open(`cutover-B5-${crypto.randomUUID()}`);
    const afterInject = await v.remote.get(keyWrapV2LogPath);
    await expect(
      recoverCommittingEpoch({
        remote: v.remote,
        state: stB1,
        password: newPw,
        cardJson: rb.finalCardJson,
      })
    ).rejects.toBeInstanceOf(EpochCommittingNeedsOldKeyError);
    expect((await v.remote.get(keyWrapV2LogPath))?.size).toBe(
      afterInject?.size
    );

    const stB2 = await StateStore.open(`cutover-B6-${crypto.randomUUID()}`);
    const rec2 = await recoverCommittingEpoch({
      remote: v.remote,
      state: stB2,
      password: newPw,
      cardJson: rb.finalCardJson,
      oldSession: v.session,
    });
    expect(rec2.activated).toBe(true);
    expect(rec2.rebuilt).toBe(true);
    expect(rec2.revision).toBe(2);
    expect(rec2.session.epoch).toBe(2);
    expect(rec2.session.epochId).toBe(rb.finalCard.epochId);

    const srcAdmAfter = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    expect(srcAdmAfter.state.status).toBe("COMMITTING");
    expect(srcAdmAfter.state.lastIntent?.revision).toBe(2);
    expect(srcAdmAfter.state.lastIntent?.targetEpochId).toBe(
      rb.finalCard.epochId
    );
    expect(srcAdmAfter.state.lastIntent?.rootRecordSha256).toBe(
      rb.finalCard.rootRecordSha256
    );
    const wrapText = bodyText((await v.remote.get(keyWrapV2LogPath))?.body);
    const rotLines = wrapText
      .trim()
      .split("\n")
      .filter((l) => l.includes('"epoch-rotate"'));
    expect(rotLines).toHaveLength(1);
    stB1.close();
    stB2.close();
  }, 30_000);
  it("E2→E3 连续撤销：以 E2 认证根快照为基线叠加 admitted 增量，保留从未再修改的根继承文件", async () => {
    const v = await setupVault("pw-gen1");
    await v.engine.push(
      "inherited.md",
      utf8("从第一代根继承且之后不再修改"),
      101
    );
    const pw2 = "pw-gen2";
    const { rb: rb2 } = await makeFullDraft(v, pw2);
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: pw2,
      secretKeyEncoded: rb2.finalCard.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: pw2,
      secretKeyEncoded: rb2.finalCard.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    const st2 = await StateStore.open(`cutover-E2-${crypto.randomUUID()}`);
    const rec2 = await recoverCommittingEpoch({
      remote: v.remote,
      state: st2,
      password: pw2,
      cardJson: rb2.finalCardJson,
    });
    const disk2 = memDisk();
    const eng2 = await SyncEngine.open(
      v.remote,
      st2,
      rec2.session,
      disk2 as unknown as Disk,
      false
    );
    await initFreshEpochDevice({
      engine: eng2,
      verifyLocalDiskEmpty: async () => disk2.files.size === 0,
    });
    await eng2.pull();
    expect(disk2.files.has("inherited.md")).toBe(true);
    // E2 内仅新增一个 delta 文件；inherited.md 不改动，只存在于 E2 根快照中
    await eng2.push("delta-e2.md", utf8("epoch 2 内新增的文件"), Date.now());

    const pw3 = "pw-gen3";
    const prep3 = await prepareEpochCutover({
      remote: v.remote,
      state: st2,
      session: rec2.session,
      newPassword: pw3,
      stage1SecretsConfirmed: true,
    });
    const skE3 = prep3.secretKeyEncoded;
    const fr3 = await freezeEpochCutover({
      remote: v.remote,
      state: st2,
      sourceSession: rec2.session,
      password: pw3,
      secretKeyEncoded: skE3,
    });
    expect(fr3.phase).toBe("frozen");
    const rb3 = await buildEpochCutoverRoot({
      remote: v.remote,
      state: st2,
      sourceSession: rec2.session,
      password: pw3,
      secretKeyEncoded: skE3,
    });
    expect(rb3.finalCard.epoch).toBe(3);
    await confirmEpochCutoverFinalCard({
      state: st2,
      password: pw3,
      secretKeyEncoded: skE3,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: st2,
      sourceSession: rec2.session,
      password: pw3,
      secretKeyEncoded: skE3,
      confirmFinalCardBackedUp: true,
    });
    const act3 = await sendEpochCutoverActivation({
      remote: v.remote,
      state: st2,
      sourceSession: rec2.session,
      password: pw3,
      secretKeyEncoded: skE3,
    });
    expect(act3.session.epoch).toBe(3);

    const st3 = await StateStore.open(`cutover-E3-${crypto.randomUUID()}`);
    const u3 = await unlockVaultV2({
      remote: v.remote,
      state: st3,
      password: pw3,
      recoveryCard: rb3.finalCardJson,
    });
    const disk3 = memDisk();
    const eng3 = await SyncEngine.open(
      v.remote,
      st3,
      u3.session,
      disk3 as unknown as Disk,
      false
    );
    await initFreshEpochDevice({
      engine: eng3,
      verifyLocalDiskEmpty: async () => disk3.files.size === 0,
    });
    await eng3.pull();
    expect(disk3.files.size).toBe(2);
    expect(bodyText(disk3.files.get("inherited.md")?.data)).toBe(
      "从第一代根继承且之后不再修改"
    );
    expect(bodyText(disk3.files.get("delta-e2.md")?.data)).toBe(
      "epoch 2 内新增的文件"
    );
    expect((await st3.getV2VaultPin())?.epoch).toBe(3);
    st3.close();
    st2.close();
  }, 30_000);
});
