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

import type { Op } from "../src/core/schema";
import { type Commit, DeviceHead } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  buildAdmissionRow,
  EpochFrozenError,
  verifyAdmissionBytes,
} from "../src/sync/admission";
import {
  AdmissionBootstrapConfirmationRequiredError,
  bootstrapEpoch1Admission,
  confirmAndBootstrapAdmission,
  freezeAdmission,
  openAdmission,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  admissionKeyFor,
  commitKeyFor,
} from "../src/sync/epoch-ns";
import { appendHeadLog } from "../src/sync/head-store";
import { resume as outboxResume } from "../src/sync/outbox";
import { headBytes } from "../src/sync/protocol";
import type { VaultSession } from "../src/sync/vault";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
} from "../src/sync/vault-v2";

function mustAuth(s: VaultSession): CryptoKey {
  if (!s.authKey) throw new Error("missing authKey");
  return s.authKey;
}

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
    async apply(op: Op, content?: Bytes) {
      if (op.kind === "delete") files.delete(op.path);
      else if (op.kind === "rename") {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs ?? 0 });
      }
    },
  };
}

async function createOssVault(remote: FakeRemoteStore) {
  const dbId = `adm-a-${crypto.randomUUID()}`;
  const stA = await StateStore.open(dbId);
  await prepareVaultV2Draft({
    state: stA,
    password: "pw1",
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({
    remote,
    state: stA,
    password: "pw1",
  });
  return {
    stA,
    dbId,
    session: out.session as VaultSession & { protocolVersion: 2 },
  };
}

async function openEngine(
  remote: FakeRemoteStore,
  state: StateStore,
  session: VaultSession,
  disk = memDisk()
) {
  const engine = await SyncEngine.open(
    remote,
    state,
    { ...session, protocolVersion: 2 },
    disk as unknown as Disk,
    false
  );
  return { engine, disk };
}

async function putRawCommit(
  remote: FakeRemoteStore,
  session: VaultSession,
  deviceId: string,
  seq: number,
  seen: Record<string, number>,
  _text?: string
): Promise<string> {
  const commit: Commit = {
    formatVersion: 1,
    vaultId: session.vaultId,
    deviceId,
    seq,
    seen,
    createdAtMs: 1700000000000 + seq,
    ops: [],
  };
  const bytes = await encodeMetadata(
    session.keys.metaKey,
    session.vaultId,
    4,
    commit
  );
  await remote.put(
    commitKeyFor(deviceId, seq),
    bytes.buffer,
    "application/octet-stream",
    { createOnly: true }
  );
  return sha256(bytes);
}

describe("admission I/O and frontier authority", () => {
  it("C8 未确认拒绝建锁；用 appendObject(position=0) 创建 Appendable admission 并可继续追加 admit", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    await expect(
      bootstrapEpoch1Admission(
        { remote, state: stA, session },
        { confirmedByUser: false }
      )
    ).rejects.toBeInstanceOf(AdmissionBootstrapConfirmationRequiredError);
    expect(await remote.get(ADMISSION_BOOTSTRAP_LOCK_KEY)).toBeNull();
    expect(await remote.get(admissionKeyFor())).toBeNull();

    const res = await confirmAndBootstrapAdmission({
      remote,
      state: stA,
      session,
    });
    expect(res.alreadyInitialized).toBe(false);
    expect(res.state.status).toBe("PUBLISHING");
    expect(res.state.lastOffset).toBeGreaterThan(0);

    // 验证 position=0 创建后可通过 appendObject 继续追加 admit 行
    const admObj1 = await remote.get(admissionKeyFor());
    const raw1 = new Uint8Array(admObj1?.body ?? new Uint8Array());
    const linesBefore = decode(raw1).trimEnd().split("\n").length;
    const { engine: eAfter } = await openEngine(remote, stA, session);
    await eAfter.push("after-pos0.md", utf8("appended-after-pos0"), 12345);
    const admObj2 = await remote.get(admissionKeyFor());
    const raw2 = new Uint8Array(admObj2?.body ?? new Uint8Array());
    const linesAfter = decode(raw2).trimEnd().split("\n");
    expect(raw2.byteLength).toBeGreaterThan(raw1.byteLength);
    expect(linesAfter.length).toBe(linesBefore + 1);
    expect(linesAfter[0]).toBe(decode(raw1).trimEnd().split("\n")[0]);
    expect(linesAfter[1]).toContain('"type":"admit"');
    const afterState = (await readAdmission({ remote, state: stA, session }))
      .state;
    expect(afterState.admittedSeq[eAfter.deviceId]).toBe(1);

    // 预先用 put 创建的 Normal 对象占住 admission key 时必须 fail-closed，绝不覆盖
    const r2 = ossRemote();
    const { stA: stB, session: s2 } = await createOssVault(r2);
    await r2.put(
      admissionKeyFor(),
      utf8("{}\n").buffer as ArrayBuffer,
      "application/octet-stream"
    );
    await expect(
      confirmAndBootstrapAdmission({ remote: r2, state: stB, session: s2 })
    ).rejects.toThrow();
    expect(await r2.get(ADMISSION_BOOTSTRAP_LOCK_KEY)).toBeNull();
  });

  it("bootstrap 预检发现缺失 commit 时在创建永久锁之前中止", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    const dev = "devMissing";
    await putRawCommit(remote, session, dev, 1, {});
    // 只上传 seq 1，Head 声称 latestSeq 2（seq 2 缺失）
    await remote.put(
      `wugan/heads/${dev}.json`,
      headBytes(dev, 2, 1),
      "application/json"
    );
    await expect(
      confirmAndBootstrapAdmission({ remote, state: stA, session })
    ).rejects.toThrow(/缺少连续 commit/);
    expect(await remote.get(ADMISSION_BOOTSTRAP_LOCK_KEY)).toBeNull();
    expect(await remote.get(admissionKeyFor())).toBeNull();
  });

  it("admit 成功后本地落账事务前断电：Outbox 保留，重启 resume 凭哈希落账且不重复追加 admit", async () => {
    const remote = ossRemote();
    const { stA, dbId, session } = await createOssVault(remote);
    await confirmAndBootstrapAdmission({ remote, state: stA, session });
    const { engine: eA, disk } = await openEngine(remote, stA, session);
    disk.files.set("settle-crash.md", {
      data: utf8("settle-crash-body"),
      mtimeMs: 77,
    });
    let injected = false;
    const origCommit = stA.commit.bind(stA);
    stA.commit = async (batch) => {
      if (
        !injected &&
        batch.removeOutbox?.length &&
        batch.metaPut &&
        batch.metaPut.admissionEnabled === true
      ) {
        const admNow = await readAdmission(
          { remote, state: stA, session },
          { full: true }
        );
        expect(admNow.state.admittedSeq[eA.deviceId]).toBe(
          batch.removeOutbox[0]
        );
        injected = true;
        throw new Error("simulated power loss after admit before local settle");
      }
      return origCommit(batch);
    };
    await expect(
      eA.push("settle-crash.md", utf8("settle-crash-body"), 77)
    ).rejects.toThrow("simulated power loss after admit before local settle");
    expect(injected).toBe(true);
    stA.commit = origCommit;
    expect(await stA.outbox()).toHaveLength(1);
    const rawBefore = decode(
      new Uint8Array(
        (await remote.get(admissionKeyFor()))?.body ?? new Uint8Array()
      )
    );
    const admitCountBefore = rawBefore.split('"type":"admit"').length - 1;
    expect(admitCountBefore).toBe(1);

    // 模拟进程重启：关闭旧 IDB 连接，重开新 StateStore 与 SyncEngine
    stA.close();
    const st2 = await StateStore.open(dbId);
    const eng2 = await SyncEngine.open(
      remote,
      st2,
      session,
      disk as unknown as Disk,
      false
    );
    await outboxResume(eng2);
    expect(await st2.outbox()).toHaveLength(0);
    expect((await st2.getSeen())?.[eng2.deviceId]).toBe(1);
    expect(st2.files.get("settle-crash.md")).toBeDefined();
    const rawAfter = decode(
      new Uint8Array(
        (await remote.get(admissionKeyFor()))?.body ?? new Uint8Array()
      )
    );
    const admitCountAfter = rawAfter.split('"type":"admit"').length - 1;
    expect(admitCountAfter).toBe(1);
    const admEnd = await readAdmission(
      { remote, state: st2, session },
      { full: true }
    );
    expect(admEnd.state.admittedSeq[eng2.deviceId]).toBe(1);
    st2.close();
  }, 30_000);

  it("混合旧 Head（heads-log + legacy Head）bootstrap 不遗漏任何设备", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    const shaA1 = await putRawCommit(remote, session, "devA", 1, {});
    const shaA2 = await putRawCommit(remote, session, "devA", 2, { devA: 1 });
    await appendHeadLog(
      { remote, state: stA },
      "devA",
      {
        head: parse(DeviceHead, {
          formatVersion: 1,
          deviceId: "devA",
          latestSeq: 2,
          minRetainedSeq: 1,
          updatedAtMs: 10,
        }),
        kind: "publish",
        opId: "op-head-a-1",
      },
      { allowCreate: true }
    );
    await putRawCommit(remote, session, "devB", 1, {});
    await putRawCommit(remote, session, "devB", 2, { devB: 1 });
    await putRawCommit(remote, session, "devB", 3, { devB: 2 });
    await remote.put(
      "wugan/heads/devB.json",
      headBytes("devB", 3, 1),
      "application/json"
    );

    const { state } = await confirmAndBootstrapAdmission({
      remote,
      state: stA,
      session,
    });
    expect(state.admittedSeq).toMatchObject({ devA: 2, devB: 3 });
    expect(state.admittedHashes.get("devA:2")).toBe(shaA2);
    expect(shaA1).toBe(state.admittedHashes.get("devA:1"));
  });

  it("admitted commit 无 Head 或 Head ETag 不变仍按 admission 拉取；admitted commit 缺失则 fail-closed", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    await confirmAndBootstrapAdmission({ remote, state: stA, session });

    // 外部设备 devC 直接上传 commit（不写任何 Head）并由其 admit 落账
    // 用真实 packFile 生成可解密的 put op
    const { packFile, createFileDraft } = await import("../src/crypto/blob");
    const plain = utf8("来自 admission 的远端新文件");
    const draft = await createFileDraft(plain);
    const blobs: Bytes[] = [];
    const ref = await packFile(
      session.keys,
      session.vaultId,
      plain,
      draft,
      async (o) => {
        blobs.push(o.bytes);
      }
    );
    for (let i = 0; i < blobs.length; i++)
      await remote.put(
        `wugan/blobs/${await sha256(blobs[i])}`,
        blobs[i].buffer as ArrayBuffer,
        "application/octet-stream"
      );
    const c: Commit = {
      formatVersion: 1,
      vaultId: session.vaultId,
      deviceId: "devC",
      seq: 1,
      seen: {},
      createdAtMs: Date.now(),
      ops: [
        { kind: "put", path: "notes/from-c.md", blob: ref, mtimeMs: 123 },
      ] as Commit["ops"],
    };
    const cb = await encodeMetadata(
      session.keys.metaKey,
      session.vaultId,
      4,
      c
    );
    await remote.put(
      commitKeyFor("devC", 1),
      cb.buffer,
      "application/octet-stream",
      { createOnly: true }
    );
    const cHash = await sha256(cb);
    const cur = await readAdmission({ remote, state: stA, session });
    const { bytes: admitBytes } = await buildAdmissionRow(
      mustAuth(session),
      cur.state.lastLineSha256,
      {
        type: "admit",
        deviceId: "devC",
        seq: 1,
        commitKey: commitKeyFor("devC", 1),
        commitSha256: cHash,
      },
      { epoch: 1, epochId: null, opId: "op-devc-admit", ts: Date.now() }
    );
    await remote.appendObject?.(
      admissionKeyFor(),
      cur.state.lastOffset,
      admitBytes,
      "application/octet-stream"
    );

    const { engine: eA, disk: dA } = await openEngine(remote, stA, session);
    const report = await eA.pull();
    expect(report.commits).toBe(1);
    expect((await dA.read("notes/from-c.md"))?.data).toEqual(plain);

    // 删除 admitted commit 后，新设备 pull 必须 fail-closed 而不是跳过
    await remote.delete(commitKeyFor("devC", 1));
    const stB = await StateStore.open(`adm-b-${crypto.randomUUID()}`);
    await stB.commit({ vaultId: session.vaultId });
    const { engine: eB } = await openEngine(remote, stB, session);
    await expect(eB.pull()).rejects.toThrow(/Admitted commit missing/);
  });

  it("FREEZE 后本机 push 保留 Outbox 不确认（EpochFrozenError），open 后 resume 自动恢复 admit 落账", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    const { engine: eA, disk } = await openEngine(remote, stA, session);
    disk.files.set("n1.md", { data: utf8("v1"), mtimeMs: 1 });
    await eA.push("n1.md", utf8("v1"), 1);
    // push 已在未初始化 admission 前走 legacy？首 push 前未 bootstrap 时 legacy，随后 bootstrap：
    await confirmAndBootstrapAdmission({ remote, state: stA, session });

    // bootstrap 包含了本机 seq 1（Head 已发）；本机 seen 已是 1
    const origAppend = remote.appendObject!.bind(remote);
    let injectedAdmitFail = false;
    remote.appendObject = async (key, pos, body, ct, opts) => {
      if (key === admissionKeyFor() && !injectedAdmitFail) {
        injectedAdmitFail = true;
        throw new Error("injected admit failure before freeze");
      }
      return origAppend(key, pos, body, ct, opts);
    };
    disk.files.set("n2.md", { data: utf8("v2"), mtimeMs: 2 });
    await expect(eA.push("n2.md", utf8("v2"), 2)).rejects.toThrow(
      "injected admit failure"
    );
    expect(injectedAdmitFail).toBe(true);
    remote.appendObject = origAppend;
    expect(await stA.outbox()).toHaveLength(1);
    await freezeAdmission(
      { remote, state: stA, session },
      { rotationId: "rot-freeze-1", targetEpoch: 2, targetEpochId: "ep-next-1" }
    );
    await eA.pull();
    expect(await stA.outbox()).toHaveLength(1);
    expect((await stA.getSeen())?.[eA.deviceId]).toBe(1);
    let adm = await readAdmission({ remote, state: stA, session });
    expect(adm.state.admittedSeq[eA.deviceId]).toBe(1);

    const opRes = await openAdmission(
      { remote, state: stA, session },
      { rotationId: "rot-freeze-1" }
    );
    expect(opRes.opened).toBe(true);
    // 重新 push（Outbox 已有 seq2 时 publishChunk 会先要求 resume，调用 engine.pull 触发 resume）
    await eA.pull();
    expect(await stA.outbox()).toHaveLength(0);
    expect((await stA.getSeen())?.[eA.deviceId]).toBe(2);
    adm = await readAdmission({ remote, state: stA, session });
    expect(adm.state.admittedSeq[eA.deviceId]).toBe(2);
  });

  it("全量前缀钉扎核对拒绝前缀被替换（即使攻击者用 authKey 重新签链）", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    await confirmAndBootstrapAdmission({ remote, state: stA, session });
    const d1 = await putRawCommit(remote, session, "devD", 1, {});
    await putRawCommit(remote, session, "devD", 2, { devD: 1 });
    const cur = await readAdmission({ remote, state: stA, session });
    const { bytes: a1 } = await buildAdmissionRow(
      mustAuth(session),
      cur.state.lastLineSha256,
      {
        type: "admit",
        deviceId: "devD",
        seq: 1,
        commitKey: commitKeyFor("devD", 1),
        commitSha256: d1,
      },
      { epoch: 1, epochId: null, opId: "op-devd-admit-1", ts: 100 }
    );
    await remote.appendObject?.(
      admissionKeyFor(),
      cur.state.lastOffset,
      a1,
      "application/octet-stream"
    );
    await readAdmission({ remote, state: stA, session });
    await stA.commit({
      metaPut: {
        admissionCursor: {
          offset: (await readAdmission({ remote, state: stA, session })).state
            .lastOffset,
          lastLineSha256: (await readAdmission({ remote, state: stA, session }))
            .state.lastLineSha256,
          bootstrapLineSha256: cur.state.bootstrapLineSha256,
        },
      },
    });
    const saved = await stA.getMeta<{
      offset: number;
      lastLineSha256: string;
      bootstrapLineSha256: string;
    }>("admissionCursor");

    // 攻击者保留 bootstrap 首行，但重写后续行（不同 ts/opId 或删掉 admit 换成无关长行），重签合法 HMAC 链
    const origin = cur.lines[0];
    const prev = origin.lineSha256;
    const longOpen = await buildAdmissionRow(
      mustAuth(session),
      prev,
      { type: "open", rotationId: "rot-forged", reason: "x".repeat(120) },
      { epoch: 1, epochId: null, opId: "op-forged-open-1", ts: 999 }
    );
    // 拼接 bootstrap 行 + 伪造 open 行（使总长度达到 saved.offset 或更长，但中间行哈希不同）
    const forged = new Uint8Array([
      ...origin.rawLineBytes,
      10,
      ...longOpen.bytes,
    ]);
    await remote.put(
      admissionKeyFor(),
      forged.buffer,
      "application/octet-stream"
    );
    await expect(
      readAdmission({ remote, state: stA, session }, { full: true })
    ).rejects.toBeInstanceOf(Error);
    // 本地已钉扎值未被覆盖
    const after = await stA.getMeta<{ lastLineSha256: string }>(
      "admissionCursor"
    );
    expect(after?.lastLineSha256).toBe(saved?.lastLineSha256);
  });

  it("CAS 409（他机抢先追加）后重读 position 重试成功且序号无分叉", async () => {
    const remote = ossRemote();
    const { stA, session } = await createOssVault(remote);
    const authKey = session.authKey;
    if (!authKey) throw new Error("missing authKey");
    await confirmAndBootstrapAdmission({ remote, state: stA, session });
    const { engine: eA } = await openEngine(remote, stA, session);

    const stB = await StateStore.open(`adm-b-${crypto.randomUUID()}`);
    await stB.commit({ vaultId: session.vaultId });
    const { engine: eB } = await openEngine(remote, stB, session);

    const cKey = commitKeyFor("devExt", 1);
    const cHash = await putRawCommit(remote, session, "devExt", 1, {});

    const { buildAdmissionRow } = await import("../src/sync/admission");
    let injected = false;
    (
      remote as unknown as {
        before?: (c: { method: string; key?: string }) => Promise<void>;
      }
    ).before = async (call) => {
      if (
        injected ||
        call.method !== "appendObject" ||
        call.key !== admissionKeyFor()
      )
        return;
      injected = true;
      for (let k = 0; k < 10; k++) {
        const obj = await remote.get(admissionKeyFor());
        if (!obj) throw new Error("admission missing");
        const raw = new Uint8Array(obj.body);
        const parsed = await verifyAdmissionBytes(raw, authKey);
        const lastLine = parsed[parsed.length - 1];
        if (!lastLine) throw new Error("empty admission");
        const built = await buildAdmissionRow(
          authKey,
          lastLine.lineSha256,
          {
            type: "admit",
            epoch: 1,
            epochId: null,
            deviceId: "devExt",
            seq: 1,
            commitKey: cKey,
            commitSha256: cHash,
          },
          { epoch: 1, epochId: null, opId: crypto.randomUUID(), ts: Date.now() }
        );
        try {
          await FakeRemoteStore.prototype.appendObject?.call(
            remote,
            admissionKeyFor(),
            lastLine.offset + lastLine.byteLength,
            built.bytes,
            "application/octet-stream"
          );
          return;
        } catch (e) {
          if ((e as { status?: number }).status !== 409 || k === 9) throw e;
        }
      }
    };

    await Promise.all([
      eA.push("notes/a.md", utf8("a"), 100),
      eB.push("notes/b.md", utf8("b"), 101),
    ]);
    expect(injected).toBe(true);

    const final = await readAdmission(
      { remote, state: stA, session },
      { full: true }
    );
    expect(final.state.admittedSeq).toEqual({
      [await stA.deviceId()]: 1,
      [await stB.deviceId()]: 1,
      devExt: 1,
    });
    expect(await stA.outbox()).toHaveLength(0);
    expect(await stB.outbox()).toHaveLength(0);

    const stC = await StateStore.open(`adm-c-${crypto.randomUUID()}`);
    const { engine: eC } = await openEngine(remote, stC, session);
    const rep = await eC.pull();
    expect(rep.commits).toBe(3);
  });
});
