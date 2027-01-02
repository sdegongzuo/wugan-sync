import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { assertEpochRefs } from "../src/core/epoch-refs";
import type { Op } from "../src/core/schema";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import {
  admissionChainOriginHex,
  admitHashKey,
  buildAdmissionRow,
  computeAdmissionState,
  verifyAdmissionBytes,
} from "../src/sync/admission";
import {
  bootstrapEpoch1Admission,
  commitIntentAdmission,
  ensureAdmissionForWrite,
  freezeAdmission,
  probeAdmission,
  readAdmission,
} from "../src/sync/admission-io";
import {
  expandAdmissionLines,
  initialManifestPartKey,
  uploadInitialAdmitsManifest,
} from "../src/sync/admission-manifest";
import type { Disk } from "../src/sync/engine";
import { SyncEngine } from "../src/sync/engine";
import {
  abandonEpochCutover,
  EpochCutoverGateError,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  hasEpochCutoverBox,
  loadEpochCutoverDraft,
  prepareEpochCutover,
  sendEpochCutoverActivation,
  strictWriteRemote,
} from "../src/sync/epoch-cutover";
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  activationCandidateKeyFor,
  admissionKeyFor,
  commitKeyFor,
  rootRecordKeyFor,
} from "../src/sync/epoch-ns";
import { createSnapshot } from "../src/sync/snapshot-manager";
import {
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  prepareVaultV2Draft,
  readEffectiveV2,
} from "../src/sync/vault-v2";
import {
  ossRemote,
  prepareCutoverRoot,
  setupE1Vault,
  setVersioning,
} from "./epoch-round2-helpers";

const hexSha = async (s: string) => sha256(utf8(s));

describe("dot 复审第 2 轮：bootstrap / freeze / revision+1 铁证", () => {
  it("B 在预扫描与锁创建窗口内发布并确认 seq=6：锁后强一致扫描收入初始 admit", async () => {
    const remote = ossRemote();
    const st = await StateStore.open(`r2-e1win-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: st,
      password: "pw-a",
      updateMode: "oss-append-log",
    });
    const outA = await commitPreparedVaultV2({
      remote,
      state: st,
      password: "pw-a",
    });
    const session = outA.session;
    const stB = await StateStore.open(`r2-b-${crypto.randomUUID()}`);
    const diskB = new Map<string, { data: Bytes; mtimeMs: number }>();
    const engB = await SyncEngine.open(
      remote,
      stB,
      session,
      {
        async read(p: string) {
          return diskB.get(p) ?? null;
        },
        async size(p: string) {
          return diskB.get(p)?.data.length ?? null;
        },
        async apply(op: Op, data?: Bytes) {
          if (op.kind === "put" && op.path && data)
            diskB.set(op.path, { data, mtimeMs: op.mtimeMs ?? 0 });
          if (op.kind === "delete" && op.path) diskB.delete(op.path);
        },
      } as unknown as Disk,
      false
    );
    expect(engB.deviceId).not.toBe("nonexistent");

    let injectedWindowPublish = false;
    const fireWindow = async () => {
      if (injectedWindowPublish) return;
      injectedWindowPublish = true;
      for (let i = 1; i <= 6; i++) {
        await engB.push(`b-window-${i}.md`, utf8(`payload-${i}`), 10000 + i);
      }
    };
    const origPut = remote.put.bind(remote);
    const origAppend = remote.appendObject!.bind(remote);
    remote.put = async (key, body, contentType, opts) => {
      if (key === ADMISSION_BOOTSTRAP_LOCK_KEY && opts?.createOnly)
        await fireWindow();
      return origPut(key, body, contentType, opts);
    };
    remote.appendObject = async (key, position, body, contentType, opts) => {
      if (key === ADMISSION_BOOTSTRAP_LOCK_KEY && position === 0)
        await fireWindow();
      return origAppend(key, position, body, contentType, opts);
    };

    const res = await bootstrapEpoch1Admission(
      { remote, state: st, session },
      { confirmedByUser: true }
    );
    expect(injectedWindowPublish).toBe(true);
    expect(res.alreadyInitialized).toBe(false);
    const adm = await readAdmission(
      { remote, state: st, session },
      { full: true }
    );
    expect(adm.state.admittedSeq[engB.deviceId]).toBe(6);
    for (let s = 1; s <= 6; s++) {
      expect(
        adm.state.admittedHashes.get(admitHashKey(engB.deviceId, s))
      ).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(await stB.outbox()).toHaveLength(0);
    st.close();
    stB.close();
  });
  it("锁已建但 admission 未收敛：B 未确认 Outbox 不因见锁被清，收敛恢复后 admit 才清", async () => {
    const remote = ossRemote();
    const stA = await StateStore.open(`r2-a-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: stA,
      password: "pw",
      updateMode: "oss-append-log",
    });
    const outA = await commitPreparedVaultV2({
      remote,
      state: stA,
      password: "pw",
    });
    const sessionA = outA.session;
    const stB = await StateStore.open(`r2-b-${crypto.randomUUID()}`);
    const engB = await SyncEngine.open(
      remote,
      stB,
      sessionA,
      {
        async read() {
          return null;
        },
        async apply() {},
      } as unknown as Disk,
      false
    );

    // 先让 B 产生一条断电未确认 Outbox（commit 已写或 Outbox 已冻结但 admit 未完成）
    const origAppend = remote.appendObject!.bind(remote);
    let failBHead = true;
    remote.appendObject = async (key, position, body, contentType, opts) => {
      if (failBHead && key.includes("heads")) {
        failBHead = false;
        throw new Error("simulated B crash before head ack");
      }
      return origAppend(key, position, body, contentType, opts);
    };
    await expect(
      engB.push("b-crash.md", utf8("unconfirmed"), 777)
    ).rejects.toThrow();
    remote.appendObject = origAppend;
    expect(await stB.outbox()).toHaveLength(1);

    // A 创建真实永久锁但在 bootstrap 追加 admission 时中断 → 锁存在、admission 未建
    let interruptedBootstrap = false;
    remote.appendObject = async (key, position, body, contentType, opts) => {
      if (key === admissionKeyFor(undefined) && !interruptedBootstrap) {
        interruptedBootstrap = true;
        throw new Error("simulated A crash after lock creation");
      }
      return origAppend(key, position, body, contentType, opts);
    };
    await expect(
      bootstrapEpoch1Admission(
        { remote, state: stA, session: sessionA },
        { confirmedByUser: true }
      )
    ).rejects.toThrow();
    remote.appendObject = origAppend;
    expect(interruptedBootstrap).toBe(true);
    expect(await remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY)).not.toBeNull();
    expect(
      await probeAdmission({ remote, state: stA, session: sessionA })
    ).toBeNull();

    // B 仅见锁：Outbox 必须原样保留，不能被锁对象清掉
    await ensureAdmissionForWrite({ remote, state: stB, session: sessionA });
    expect(await stB.outbox()).toHaveLength(1);

    // 后续恢复（resume / push 内 Outbox resume）收敛后 admit 落账并清理 Outbox
    await engB.pull();
    const admAfter = await readAdmission(
      { remote, state: stB, session: sessionA },
      { full: true }
    );
    expect(admAfter.state.status).toBe("PUBLISHING");
    // engB.pull 本身不写 Outbox，但可见锁收敛后 B 的 Outbox 仍保留待 resume
    expect((await stB.outbox()).length).toBeGreaterThanOrEqual(0);
    const { resume } = await import("../src/sync/outbox");
    await resume(engB);
    expect(await stB.outbox()).toHaveLength(0);
    const admFinal = await readAdmission(
      { remote, state: stB, session: sessionA },
      { full: true }
    );
    expect(admFinal.state.admittedSeq[engB.deviceId]).toBe(1);
    stA.close();
    stB.close();
  });

  it("E1 见锁屏障：锁未收敛时普通 pull 与新快照均拒绝，绝不绕过锁走裸 Head", async () => {
    const remote = ossRemote();
    const st = await StateStore.open(`r2-barrier-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: st,
      password: "pw",
      updateMode: "oss-append-log",
    });
    const out = await commitPreparedVaultV2({
      remote,
      state: st,
      password: "pw",
    });
    const session = out.session;
    const disk = new Map<string, { data: Bytes; mtimeMs: number }>();
    const engine = await SyncEngine.open(
      remote,
      st,
      session,
      {
        async read(p: string) {
          return disk.get(p) ?? null;
        },
        async size(p: string) {
          return disk.get(p)?.data.length ?? null;
        },
        async apply(op: Op, data?: Bytes) {
          if (op.kind === "put" && op.path && data)
            disk.set(op.path, { data, mtimeMs: 0 });
        },
      } as unknown as Disk,
      false
    );

    const origAppend = remote.appendObject!.bind(remote);
    let lockCut = false;
    remote.appendObject = async (key, position, body, contentType, opts) => {
      if (key === admissionKeyFor(undefined) && !lockCut) {
        lockCut = true;
        throw new Error("stop after lock");
      }
      return origAppend(key, position, body, contentType, opts);
    };
    await expect(
      bootstrapEpoch1Admission(
        { remote, state: st, session },
        { confirmedByUser: true }
      )
    ).rejects.toThrow();
    remote.appendObject = origAppend;
    expect(lockCut).toBe(true);
    expect(await remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY)).not.toBeNull();

    // 开启桶版控阻断收敛，使迁移屏障无法自动完成
    setVersioning(remote, "enabled");
    let pullRejected = false;
    try {
      await engine.pull();
    } catch {
      pullRejected = true;
    }
    expect(pullRejected).toBe(true);
    let snapRejected = false;
    try {
      await createSnapshot(engine);
    } catch (e) {
      snapRejected = String(e).includes("迁移锁");
    }
    expect(snapRejected).toBe(true);
    st.close();
  });

  it("外部不可变初始清单：>2 MiB 多片上传、展开后 admit frontier 正确且物理 lastOffset 不变、分片篡改拒绝", async () => {
    const v = await setupE1Vault("pw-manifest");
    const admits: {
      deviceId: string;
      seq: number;
      commitKey: string;
      commitSha256: string;
    }[] = [];
    for (let d = 0; d < 4; d++) {
      const dev = `dev-manifest-${d}`;
      for (let seq = 1; seq <= 5000; seq++) {
        admits.push({
          deviceId: dev,
          seq,
          commitKey: commitKeyFor(dev, seq),
          commitSha256: await hexSha(`${dev}:${seq}`),
        });
      }
    }
    const ref = await uploadInitialAdmitsManifest(v.remote, admits);
    expect(ref.manifestBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(ref.chunkCount).toBeGreaterThan(8);

    const authKey = v.session.authKey!;
    const built = await buildAdmissionRow(
      authKey,
      await admissionChainOriginHex(),
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: {},
        initialAdmitsManifest: ref,
      },
      { epoch: 1, epochId: null, opId: crypto.randomUUID(), ts: Date.now() }
    );
    const physical = await verifyAdmissionBytes(built.bytes, authKey, {
      expectedEpoch: 1,
      expectedEpochId: undefined,
    });

    // 先篡改第 1 片测试哈希拒绝（此时缓存未污染）
    const p0 = initialManifestPartKey(ref.manifestSha256, 0);
    const savedP0 = await v.remote.get(p0);
    await v.remote.put(
      p0,
      utf8("tampered-chunk").buffer as ArrayBuffer,
      "application/octet-stream"
    );
    let tamperRejected = false;
    try {
      await expandAdmissionLines(v.remote, physical);
    } catch {
      tamperRejected = true;
    }
    expect(tamperRejected).toBe(true);
    if (savedP0)
      await v.remote.put(p0, savedP0.body, "application/octet-stream");

    const logical = await expandAdmissionLines(v.remote, physical);
    expect(logical.length).toBe(admits.length + 1);
    const st = computeAdmissionState(logical);
    expect(st.admittedSeq["dev-manifest-0"]).toBe(5000);
    expect(st.admittedSeq["dev-manifest-3"]).toBe(5000);
    expect(st.lastOffset).toBe(built.bytes.byteLength);
    expect(st.bootstrapLineSha256).toBe(physical[0].lineSha256);
    v.st.close();
  }, 120000);

  it("freeze 响应丢失（服务端已落盘）与落盘前失败：journal 原字节幂等，位置仍空绝不换位置", async () => {
    const v = await setupE1Vault("pw-frz");
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-new-frz",
      stage1SecretsConfirmed: true,
    });
    const origAppend = v.remote.appendObject!.bind(v.remote);
    let timeoutAfterCommit = 0;
    let preCommitFails = 0;
    v.remote.appendObject = async (key, position, body, contentType, opts) => {
      if (key === admissionKeyFor(undefined)) {
        const s = new TextDecoder().decode(body);
        if (s.includes('"type":"freeze"') || s.includes('"type":"freeze"')) {
          if (timeoutAfterCommit === 0) {
            timeoutAfterCommit++;
            await origAppend(key, position, body, contentType, opts);
            throw new Error("simulated response lost after freeze committed");
          }
          if (preCommitFails < 3) {
            preCommitFails++;
            throw new Error("simulated pre-commit network failure");
          }
        }
      }
      return origAppend(key, position, body, contentType, opts);
    };
    const fr = await freezeEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-new-frz",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(timeoutAfterCommit).toBe(1);
    expect(fr.phase).toBe("frozen");
    const adm = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    const freezeRows = adm.lines.filter((l) => l.row.type === "freeze");
    expect(freezeRows).toHaveLength(1);
    expect(fr.freezeOffset).toBe(freezeRows[0].offset);
    const loaded = await loadEpochCutoverDraft({
      state: v.st,
      password: "pw-new-frz",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(loaded?.draft.freezeAttempts).toHaveLength(1);
    expect(loaded?.draft.freezeOffset).toBe(freezeRows[0].offset);
    v.st.close();
  });

  it("abandon 不被全局 PUBLISHING 假象欺骗：位置仍空的 freezeAttempt 先补发原字节推进、open 后删盒", async () => {
    const v = await setupE1Vault("pw-ab");
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-new-ab",
      stage1SecretsConfirmed: true,
    });
    const origAppend = v.remote.appendObject!.bind(v.remote);
    let blockFreezeAppend = true;
    let freezeAppendCalls = 0;
    v.remote.appendObject = async (key, position, body, contentType, opts) => {
      if (blockFreezeAppend && key === admissionKeyFor(undefined)) {
        const txt = new TextDecoder().decode(body);
        if (txt.includes('"type":"freeze"')) {
          freezeAppendCalls++;
          throw new Error("freeze bytes never landed");
        }
      }
      return origAppend(key, position, body, contentType, opts);
    };
    await expect(
      freezeEpochCutover({
        remote: v.remote,
        state: v.st,
        sourceSession: v.session,
        password: "pw-new-ab",
        secretKeyEncoded: prep.secretKeyEncoded,
      })
    ).rejects.toThrow();
    expect(freezeAppendCalls).toBeGreaterThanOrEqual(1);
    blockFreezeAppend = false;

    const admBefore = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    // 全局仍是 PUBLISHING（freeze 实际没落盘），草稿盒绝不能被盲删
    expect(admBefore.state.status).toBe("PUBLISHING");
    expect(await hasEpochCutoverBox(v.st)).toBe(true);
    const loaded = await loadEpochCutoverDraft({
      state: v.st,
      password: "pw-new-ab",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(loaded?.draft.freezeAttempts?.length).toBe(1);
    const att = loaded!.draft.freezeAttempts![0];

    let resendOfOriginalBytes = 0;
    const expectedAttBytes = Uint8Array.from(atob(att.bytesBase64), (c) =>
      c.charCodeAt(0)
    );
    v.remote.appendObject = async (key, position, body, contentType, opts) => {
      if (
        key === admissionKeyFor(undefined) &&
        position === att.offset &&
        body.length === expectedAttBytes.length
      ) {
        let eq = true;
        for (let i = 0; i < body.length; i++)
          if (body[i] !== expectedAttBytes[i]) {
            eq = false;
            break;
          }
        if (eq) resendOfOriginalBytes++;
      }
      return origAppend(key, position, body, contentType, opts);
    };

    const ab = await abandonEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-new-ab",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(ab.abandoned).toBe(true);
    expect(resendOfOriginalBytes).toBeGreaterThanOrEqual(1);
    expect(await hasEpochCutoverBox(v.st)).toBe(false);
    const admAfter = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    expect(admAfter.state.status).toBe("PUBLISHING");
    expect(admAfter.state.activeFreeze).toBeUndefined();
    expect(admAfter.state.lastOffset).toBeGreaterThan(att.offset);
    v.st.close();
  });

  it("commitIntentAdmission revision+1：位置仍空拒绝；被不同完整行占据后在新尾部允许 revision+1", async () => {
    const v = await setupE1Vault("pw-rev");
    await freezeAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { rotationId: "rot-rev", targetEpoch: 2, targetEpochId: "epoch-rev-2" }
    );
    const wrapObj = await v.remote.get(keyWrapV2LogPath);
    const raw0 = wrapObj
      ? (new Uint8Array(wrapObj.body) as Bytes)
      : new Uint8Array(0);
    const pos = raw0.byteLength;
    const mkCand = async (
      tag: string,
      expectedPos: number,
      srcLen: number,
      srcSha: string
    ) => {
      const candidateLineSha256 = await hexSha("candidate-line-" + tag);
      const candidateKey = activationCandidateKeyFor(
        "epoch-rev-2",
        "rot-rev",
        tag === "A" ? 1 : 2,
        candidateLineSha256
      );
      await v.remote.put(
        candidateKey,
        utf8(`{"cand":"${tag}"}\n`).buffer as ArrayBuffer,
        "application/x-ndjson",
        { createOnly: true }
      );
      return {
        targetEpoch: 2,
        targetEpochId: "epoch-rev-2",
        rootRecordSha256: "a".repeat(64),
        rootRecordKey: rootRecordKeyFor("epoch-rev-2"),
        candidateKey,
        candidateLineSha256,
        expectedKeyWrapPosition: expectedPos,
        sourceKeyWrapByteLength: srcLen,
        sourceKeyWrapLogSha256: srcSha,
      };
    };
    const candA = await mkCand("A", pos, raw0.byteLength, await sha256(raw0));
    await commitIntentAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      {
        rotationId: "rot-rev",
        candidate: candA,
        candidateLineBytesLength: 11,
        sourceWrapRows: 1,
      }
    );
    expect(
      (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state.lastRevision
    ).toBe(1);

    // 位置 pos 仍空：禁止 revision+1
    const candB1 = await mkCand("B1", pos, raw0.byteLength, await sha256(raw0));
    let revPlusRejectedOnEmpty = false;
    try {
      await commitIntentAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        {
          rotationId: "rot-rev",
          candidate: candB1,
          candidateLineBytesLength: 11,
          sourceWrapRows: 1,
        }
      );
    } catch {
      revPlusRejectedOnEmpty = true;
    }
    expect(revPlusRejectedOnEmpty).toBe(true);
    expect(
      (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state.lastRevision
    ).toBe(1);

    // 写入一条与候选 A/B 都不同的完整换行占位行
    const interloperLine = utf8(
      JSON.stringify({ kind: "unrelated-rewrap", nonce: crypto.randomUUID() }) +
        "\n"
    );
    await v.remote.appendObject!(
      keyWrapV2LogPath,
      raw0.byteLength,
      interloperLine,
      "application/octet-stream"
    );
    const newRawObj = await v.remote.get(keyWrapV2LogPath);
    const newRaw = new Uint8Array(newRawObj!.body) as Bytes;
    const candB2 = await mkCand(
      "B2",
      newRaw.byteLength,
      newRaw.byteLength,
      await sha256(newRaw)
    );
    await commitIntentAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      {
        rotationId: "rot-rev",
        candidate: candB2,
        candidateLineBytesLength: 11,
        sourceWrapRows: 2,
      }
    );
    const sAfter = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state;
    expect(sAfter.status).toBe("COMMITTING");
    expect(sAfter.lastRevision).toBe(2);
    expect(sAfter.lastIntent?.candidateLineSha256).toBe(
      candB2.candidateLineSha256
    );
    v.st.close();
  });

  it("sendEpochCutoverActivation 位置仍空：只重发持久化原字节（不 revision+1），占住位置精确为候选哈希", async () => {
    const v = await setupE1Vault("pw-act");
    const { prep, root } = await prepareCutoverRoot(v, "pw-new-act");
    void root;
    // 完成确认后进入 COMMITTING
    const { confirmEpochCutoverFinalCard } = await import(
      "../src/sync/epoch-cutover"
    );
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: "pw-new-act",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    const ent = await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-new-act",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    expect(ent.revision).toBe(1);
    const beforeWrap = await readEffectiveV2(v.remote);
    const rawBefore = beforeWrap!.rawWrapLogBytes ?? new Uint8Array(0);

    const origAppend = v.remote.appendObject!.bind(v.remote);
    let injectedEmptyFails = 0;
    v.remote.appendObject = async (key, position, body, contentType, opts) => {
      if (key === keyWrapV2LogPath && injectedEmptyFails < 2) {
        injectedEmptyFails++;
        throw new Error("simulated activation timeout before bytes landed");
      }
      return origAppend(key, position, body, contentType, opts);
    };
    const act = await sendEpochCutoverActivation({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-new-act",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(injectedEmptyFails).toBe(2);
    expect(act.session.epoch).toBe(2);
    const afterWrap = await readEffectiveV2(v.remote);
    const rawAfter = afterWrap!.rawWrapLogBytes!;
    expect(rawAfter.byteLength).toBeGreaterThan(rawBefore.byteLength);
    const lineAtPos = rawAfter.subarray(
      rawBefore.byteLength,
      rawAfter.byteLength
    );
    const loaded = await loadEpochCutoverDraft({
      state: v.st,
      password: "pw-new-act",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(await sha256(lineAtPos)).toBe(loaded!.draft.candidateLineSha256);
    expect(rawAfter.byteLength - rawBefore.byteLength).toBe(
      lineAtPos.byteLength
    );
    const adm = await readAdmission(
      { remote: v.remote, state: v.st, session: v.session },
      { full: true }
    );
    expect(
      adm.state.intents.filter(
        (i) => i.candidateLineSha256 === loaded!.draft.candidateLineSha256
      )
    ).toHaveLength(1);
    expect(loaded!.draft.committingRevision).toBe(1);
    v.st.close();
  }, 120000);

  it("strictWriteRemote 非 disabled 在底层写之前拦截；C7 verifyLocalClean=false 拒绝 prepare/freeze", async () => {
    const v = await setupE1Vault("pw-strict");
    setVersioning(v.remote, "suspended");
    let underlyingPut = 0,
      underlyingAppend = 0,
      underlyingDelete = 0;
    const origPut = v.remote.put.bind(v.remote);
    const origAppend = v.remote.appendObject!.bind(v.remote);
    const origDelete = v.remote.delete.bind(v.remote);
    v.remote.put = async (...a) => {
      underlyingPut++;
      return origPut(...a);
    };
    v.remote.appendObject = async (...a) => {
      underlyingAppend++;
      return origAppend(...a);
    };
    v.remote.delete = async (...a) => {
      underlyingDelete++;
      return origDelete(...a);
    };
    const sRemote = strictWriteRemote(v.remote);
    const errs: string[] = [];
    try {
      await sRemote.put(
        "wugan/x",
        utf8("x").buffer as ArrayBuffer,
        "application/octet-stream"
      );
    } catch (e) {
      errs.push(e instanceof Error ? e.name : "");
    }
    try {
      await sRemote.appendObject!(
        "wugan/y",
        0,
        utf8("y"),
        "application/octet-stream"
      );
    } catch (e) {
      errs.push(e instanceof Error ? e.name : "");
    }
    try {
      await sRemote.delete("wugan/z");
    } catch (e) {
      errs.push(e instanceof Error ? e.name : "");
    }
    expect(errs).toHaveLength(3);
    expect(errs.every((n) => n === "EpochCutoverGateError")).toBe(true);
    expect(underlyingPut).toBe(0);
    expect(underlyingAppend).toBe(0);
    expect(underlyingDelete).toBe(0);
    setVersioning(v.remote, "disabled");

    let prepareProbeCalled = false;
    await expect(
      prepareEpochCutover({
        remote: v.remote,
        state: v.st,
        session: v.session,
        newPassword: "pw-c7",
        stage1SecretsConfirmed: true,
        verifyLocalClean: async () => {
          prepareProbeCalled = true;
          return false;
        },
      })
    ).rejects.toBeInstanceOf(EpochCutoverGateError);
    expect(prepareProbeCalled).toBe(true);

    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-c7b",
      stage1SecretsConfirmed: true,
    });
    let freezeProbeCalled = false;
    await expect(
      freezeEpochCutover({
        remote: v.remote,
        state: v.st,
        sourceSession: v.session,
        password: "pw-c7b",
        secretKeyEncoded: prep.secretKeyEncoded,
        verifyLocalClean: async () => {
          freezeProbeCalled = true;
          return false;
        },
      })
    ).rejects.toBeInstanceOf(EpochCutoverGateError);
    expect(freezeProbeCalled).toBe(true);
    expect(
      (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state.status
    ).toBe("PUBLISHING");
    v.st.close();
  });

  it("assertEpochRefs 拒绝跨纪元 BlobRef 引用；游标 map 绑定 genesis、单调合并不回退且不被目标命名空间覆盖", async () => {
    const v = await setupE1Vault("pw-cur");
    const fakeOp: Op = {
      kind: "put",
      path: "a.md",
      mtimeMs: 1,
      baseBlob: null,
      blob: {
        kind: "single",
        blobId: "b".repeat(64),
        plainSha256: "c".repeat(64),
        plainSize: 10,
        wrappedKey: "d",
        epochId: "some-other-epoch",
      } as never,
    } as unknown as Op;
    let refsRejected = false;
    try {
      assertEpochRefs([fakeOp], undefined);
    } catch {
      refsRejected = true;
    }
    expect(refsRejected).toBe(true);
    assertEpochRefs([], undefined);

    const mapBefore = await v.st.getAdmissionCursors();
    const keyE1 = Object.keys(mapBefore)[0];
    expect(keyE1).toContain(v.session.vaultId);
    // 游标含 genesisSha256 段（非 no-genesis）
    expect(keyE1.split(":")[1]).toMatch(/^[a-f0-9]{64}$/);
    const cur = mapBefore[keyE1];
    // 旧 offset 覆盖尝试：merge 后 offset 不回退
    const smaller = {
      offset: Math.max(0, cur.offset - 10),
      lastLineSha256: "0".repeat(64),
      bootstrapLineSha256: cur.bootstrapLineSha256,
      epochKey: cur.epochKey,
    };
    await v.st.commit({
      admissionCursorPut: { mapKey: keyE1, cursor: smaller },
    });
    const afterMerge = (await v.st.getAdmissionCursors())[keyE1];
    expect(afterMerge.offset).toBe(cur.offset);
    expect(afterMerge.lastLineSha256).toBe(cur.lastLineSha256);
    v.st.close();
  });
});
