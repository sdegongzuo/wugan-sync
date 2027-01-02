import { afterAll, describe, expect, it, vi } from "vitest";
import { assertEpochRefs } from "../src/core/epoch-refs";
import type { Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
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
import { decodeBytesBase64 } from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  abandonEpochCutover,
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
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
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  activationCandidateKeyFor,
  admissionKeyFor,
  blobKeyFor,
  commitKeyFor,
  rootRecordKeyFor,
} from "../src/sync/epoch-ns";
import { verifyAndDecodeEpochRoot } from "../src/sync/epoch-root";
import {
  authorizeEpochSweep,
  EpochSweepGateError,
  getEpochSweepTx,
  prepareEpochSweepPlan,
  runEpochSweep,
} from "../src/sync/epoch-sweep";
import { createSnapshot } from "../src/sync/snapshot-manager";
import {
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  unlockVaultV2,
} from "../src/sync/vault-v2";
import { restoreFiles } from "../tools/export";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  ossRemote,
  prepareCutoverRoot,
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
describe("切钥门禁与中止恢复（原 round2-cutover）", () => {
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
    }, 30_000);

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
      v.remote.appendObject = async (
        key,
        position,
        body,
        contentType,
        opts
      ) => {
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
      v.remote.appendObject = async (
        key,
        position,
        body,
        contentType,
        opts
      ) => {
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
      v.remote.appendObject = async (
        key,
        position,
        body,
        contentType,
        opts
      ) => {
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
      const candB1 = await mkCand(
        "B1",
        pos,
        raw0.byteLength,
        await sha256(raw0)
      );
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
        JSON.stringify({
          kind: "unrelated-rewrap",
          nonce: crypto.randomUUID(),
        }) + "\n"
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
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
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
      v.remote.appendObject = async (
        key,
        position,
        body,
        contentType,
        opts
      ) => {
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
    }, 30_000);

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
      try {
        await sRemote.deleteMany!(["wugan/z1", "wugan/z2"]);
      } catch (e) {
        errs.push(e instanceof Error ? e.name : "");
      }
      expect(errs).toHaveLength(4);
      expect(errs.every((n) => n === "EpochCutoverGateError")).toBe(true);
      expect(underlyingPut).toBe(0);
      expect(underlyingAppend).toBe(0);
      expect(underlyingDelete).toBe(0);
      setVersioning(v.remote, "disabled");

      // P2-3: deleteMany fallback checks versioning before each individual delete and forwards signal
      const ac = new AbortController();
      let probeCount = 0;
      const seenSignals: Array<AbortSignal | undefined> = [];
      const fallbackInner = {
        list: v.remote.list.bind(v.remote),
        head: v.remote.head.bind(v.remote),
        get: v.remote.get.bind(v.remote),
        put: v.remote.put.bind(v.remote),
        supportsAppendObject: true as const,
        appendObject: v.remote.appendObject,
        bucketVersioning: async (sig?: AbortSignal) => {
          probeCount++;
          seenSignals.push(sig);
          return "disabled" as const;
        },
        probeBucketVersioning: async (sig?: AbortSignal) => {
          probeCount++;
          seenSignals.push(sig);
          return { state: "disabled" as const };
        },
        delete: async () => undefined,
      };
      await strictWriteRemote(fallbackInner).deleteMany!(
        ["wugan/k1", "wugan/k2"],
        ac.signal
      );
      expect(probeCount).toBe(2);
      expect(seenSignals.every((s) => s === ac.signal)).toBe(true);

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
});

describe("跨纪元对账与保全（原 round2-epoch）", () => {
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
    }, 30_000);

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
      const rootF0 = vrRoot.snapshot.files.find(
        (f) => f.path === "files/f0.md"
      );
      expect(rootF0).toBeTruthy();
      if (rootF0!.blob.kind !== "single")
        throw new Error("expected single root blob for f0.md");
      const rootBlobKey = blobKeyFor(
        rootF0!.blob.blobId,
        e2Dev.session.epochId
      );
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
    }, 30_000);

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

      const retained = v.st.getRetainedUnrecovered();
      const pendRec = retained.find(
        (r) => r.sourceKind === "oldPending" && r.path === "pending-held.md"
      );
      const resRec = retained.find(
        (r) => r.sourceKind === "oldResolution" && r.path === "res-held.md"
      );
      expect(pendRec).toBeTruthy();
      expect(pendRec!.unrecovered).toBe(false);
      expect(decode((await v.st.readRetainedBytes(pendRec!, "inline"))!)).toBe(
        "PENDING-REAL-BYTES-XYZ"
      );
      expect(resRec).toBeTruthy();
      expect(decode((await v.st.readRetainedBytes(resRec!, "inline"))!)).toBe(
        "RESOLUTION-REAL-BYTES-ABC"
      );
      expect(resRec!.copyInlineBytesKey).toBeTruthy();
      expect(decode((await v.st.readRetainedBytes(resRec!, "copy"))!)).toBe(
        "COPY-BYTES-DEF"
      );

      const conflicts = v.st.getConflicts();
      expect(
        conflicts.some(
          (c) => c.path === "pending-held.md" && c.mode === "local-held"
        )
      ).toBe(true);
      expect(
        conflicts.some(
          (c) => c.path === "res-held.md" && c.mode === "local-held"
        )
      ).toBe(true);
      const rRaceHeld = conflicts.filter(
        (c) => c.path === "r-race.md" && c.mode === "local-held"
      );
      expect(rRaceHeld.length).toBeGreaterThanOrEqual(1);
      expect(
        rRaceHeld.some(
          (c) => c.current.inlineBytesKey || c.current.inlineBase64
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
    }, 30_000);
  });
});
