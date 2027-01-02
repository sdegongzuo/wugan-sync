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
import type { Bytes } from "../src/crypto/bytes";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { confirmAndBootstrapAdmission } from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import { EPOCH_JOIN_MARKER_META_KEY } from "../src/sync/epoch-join-guard";
import { blobKeyFor } from "../src/sync/epoch-ns";
import {
  authorizeEpochSweep,
  EpochSweepGateError,
  EpochSweepResidualError,
  getEpochSweepTx,
  isSweepKeyAllowed,
  prepareEpochSweepPlan,
  runEpochSweep,
  sweepWhitelistFor,
} from "../src/sync/epoch-sweep";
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

function memDisk(initial?: [string, string][]) {
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  if (initial)
    for (const [p, t] of initial)
      files.set(p, { data: utf8(t), mtimeMs: 1000 });
  const hooks: { beforeApply?: (op: Op) => Promise<void> } = {};
  return {
    files,
    hooks,
    ignored: (p: string) => p.startsWith(".obsidian/"),
    exceedsLimit: (_s: number, _p?: string) => false,
    size: async (p: string) => files.get(p)?.data.length ?? null,
    list: () =>
      [...files.entries()].map(([path, v]) => ({
        path,
        size: v.data.length,
        mtimeMs: v.mtimeMs,
      })),
    assertOutboundAllowed: () => {},
    async read(p: string) {
      return files.get(p) ?? null;
    },
    async apply(op: Op, content?: Bytes, expected?: string | null) {
      if (expected !== undefined) {
        const cur = files.get(op.kind === "rename" ? op.to : op.path);
        const curSha = cur ? await sha256(cur.data) : null;
        if (curSha !== expected) throw new Error("Local file changed");
      }
      await hooks.beforeApply?.(op);
      if (op.kind === "delete") files.delete(op.path);
      else if (op.kind === "rename") {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs });
      }
    },
  };
}

function _conflictsPathsHas(st: StateStore, p: string) {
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

async function _pushB(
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

async function _activateE2(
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

async function _openDeviceB(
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
  await engB.pull();
  return { stB, diskB, engB, sessionB: u.session };
}

async function pushEngine(
  engine: SyncEngine,
  disk: ReturnType<typeof memDisk>,
  p: string,
  text: string,
  mtime: number
) {
  const data = utf8(text);
  disk.files.set(p, { data, mtimeMs: mtime });
  await engine.push(p, data, mtime);
}

async function activateNext(
  remote: FakeRemoteStore,
  st: StateStore,
  sourceSession: Parameters<typeof prepareEpochCutover>[0]["session"],
  newPw: string
) {
  const prep = await prepareEpochCutover({
    remote,
    state: st,
    session: sourceSession,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  await freezeEpochCutover({
    remote,
    state: st,
    sourceSession,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  const rb = await buildEpochCutoverRoot({
    remote,
    state: st,
    sourceSession,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  await confirmEpochCutoverFinalCard({
    state: st,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmedByUser: true,
  });
  await enterEpochCutoverCommitting({
    remote,
    state: st,
    sourceSession,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmFinalCardBackedUp: true,
  });
  const act = await sendEpochCutoverActivation({
    remote,
    state: st,
    sourceSession,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return { ...act, finalCardJson: rb.finalCardJson };
}

async function openFreshEpochDevice(
  remote: FakeRemoteStore,
  cardJson: string,
  pw: string
) {
  const st = await StateStore.open(`sweep-dev-${crypto.randomUUID()}`);
  const u = await unlockVaultV2({
    remote,
    state: st,
    password: pw,
    recoveryCard: cardJson,
  });
  const disk = memDisk();
  const eng = await SyncEngine.open(
    remote,
    st,
    u.session,
    disk as unknown as Disk,
    false
  );
  await initFreshEpochDevice({
    engine: eng,
    verifyLocalDiskEmpty: async () => disk.files.size === 0,
  });
  await eng.pull();
  return { st, session: u.session, disk, eng };
}

async function listKeys(remote: FakeRemoteStore, prefix: string) {
  return (await remote.list(prefix)).map((o) => o.key);
}

describe("PreSweepRecheck 手动清扫旧纪元固定前缀", () => {
  it("epoch 1 白名单严格隔离全局与新纪元对象，超 50 分批删除且新纪元同步正常", async () => {
    const v = await createE1Vault("pw-e1-sw1");
    for (let i = 0; i < 65; i++)
      await pushLocal(v, `docs/f${i}.md`, `body-${i}`, 1000 + i);
    await v.remote.put(
      "wugan/gc/state.json.gz.enc",
      utf8("fake-gc").buffer as ArrayBuffer,
      "application/octet-stream"
    );
    const e1BlobsBefore = (await listKeys(v.remote, "wugan/blobs/")).length;
    expect(e1BlobsBefore).toBeGreaterThanOrEqual(65);
    expect(await v.remote.head("wugan/vault-v2.json")).not.toBeNull();

    const act2 = await activateNext(v.remote, v.st, v.session, "pw-e2-sw1");
    const dev2 = await openFreshEpochDevice(
      v.remote,
      act2.finalCardJson,
      "pw-e2-sw1"
    );
    const s2 = dev2.session;
    const e2disk = dev2.disk;
    const eng2 = dev2.eng;
    await pushEngine(eng2, e2disk, "e2-only.md", "e2-data", 9000);

    expect(
      isSweepKeyAllowed("wugan/vault-v2.json", 1, undefined, s2.epochId)
    ).toBe(false);
    expect(
      isSweepKeyAllowed("wugan/admission.ndjson", 1, undefined, s2.epochId)
    ).toBe(false);
    expect(
      isSweepKeyAllowed(
        `wugan/e/${s2.epochId}/blobs/x`,
        1,
        undefined,
        s2.epochId
      )
    ).toBe(false);
    expect(
      isSweepKeyAllowed("wugan/e/unactivated/blobs/x", 1, undefined, s2.epochId)
    ).toBe(false);

    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: dev2.st,
      session: s2,
      retiredEpoch: 1,
    });
    expect(plan.status).toBe("prepared");
    expect(plan.candidateKeys.length).toBeGreaterThan(65);
    expect(
      plan.candidateKeys.every((k) =>
        isSweepKeyAllowed(k, 1, undefined, s2.epochId)
      )
    ).toBe(true);
    await authorizeEpochSweep({
      state: dev2.st,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });

    const done = await runEpochSweep({
      remote: v.remote,
      state: dev2.st,
      session: s2,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    expect(done.status).toBe("completed");
    expect(done.deletedCount).toBe(plan.candidateKeys.length);
    expect(done.cursorIndex).toBe(plan.candidateKeys.length);
    expect(done.certificate.verifiedCommitCount).toBeGreaterThan(0);
    expect(done.certificate.verifiedBlobCount).toBeGreaterThanOrEqual(65);

    for (const prefix of sweepWhitelistFor(1)) {
      expect(await listKeys(v.remote, prefix)).toEqual([]);
    }
    expect(await v.remote.head("wugan/vault-v2.json")).not.toBeNull();
    expect(await v.remote.head("wugan/admission.ndjson")).not.toBeNull();
    const e2KeysAfter = await listKeys(v.remote, `wugan/e/${s2.epochId}/`);
    expect(e2KeysAfter.length).toBeGreaterThan(10);
    await expect(eng2.pull()).resolves.toBeTruthy();
    expect(txt(e2disk, "e2-only.md")).toBe("e2-data");
    expect(txt(e2disk, "docs/f1.md")).toBe("body-1");
    dev2.st.close();
    dev2.st.close();
  }, 30_000);

  it("epoch k>=2 清扫保留 root.json 与 admission.ndjson，拒绝清扫未退役纪元与错误 epochId", async () => {
    const v = await createE1Vault("pw-e1-sw2");
    await pushLocal(v, "a.md", "v1-a", 1000);
    const act2 = await activateNext(v.remote, v.st, v.session, "pw-e2-sw2");
    const dev2 = await openFreshEpochDevice(
      v.remote,
      act2.finalCardJson,
      "pw-e2-sw2"
    );
    const s2 = dev2.session;
    const e2id = s2.epochId as string;
    await pushEngine(dev2.eng, dev2.disk, "e2-note.md", "in-e2", 2000);

    const act3 = await activateNext(v.remote, dev2.st, s2, "pw-e3-sw2");
    const dev3 = await openFreshEpochDevice(
      v.remote,
      act3.finalCardJson,
      "pw-e3-sw2"
    );
    const s3 = dev3.session;
    expect(txt(dev3.disk, "a.md")).toBe("v1-a");
    expect(txt(dev3.disk, "e2-note.md")).toBe("in-e2");

    await expect(
      prepareEpochSweepPlan({
        remote: v.remote,
        state: dev3.st,
        session: s3,
        retiredEpoch: 3,
        retiredEpochId: s3.epochId,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    await expect(
      prepareEpochSweepPlan({
        remote: v.remote,
        state: dev3.st,
        session: s3,
        retiredEpoch: 2,
        retiredEpochId: "wrong-epoch-id",
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);

    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: dev3.st,
      session: s3,
      retiredEpoch: 2,
      retiredEpochId: e2id,
    });
    expect(plan.candidateKeys.length).toBeGreaterThan(5);
    expect(plan.candidateKeys).not.toContain(`wugan/e/${e2id}/root.json`);
    expect(plan.candidateKeys).not.toContain(
      `wugan/e/${e2id}/admission.ndjson`
    );
    expect(
      isSweepKeyAllowed(`wugan/e/${e2id}/blobs/x`, 2, e2id, s3.epochId)
    ).toBe(true);
    expect(
      isSweepKeyAllowed(`wugan/e/other-id/blobs/x`, 2, e2id, s3.epochId)
    ).toBe(false);

    await authorizeEpochSweep({
      state: dev3.st,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    const done = await runEpochSweep({
      remote: v.remote,
      state: dev3.st,
      session: s3,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    expect(done.status).toBe("completed");
    const left = (await listKeys(v.remote, `wugan/e/${e2id}/`)).sort();
    expect(left).toEqual(
      [`wugan/e/${e2id}/admission.ndjson`, `wugan/e/${e2id}/root.json`].sort()
    );
    await expect(dev3.eng.pull()).resolves.toBeTruthy();
  }, 30_000);

  it("PreSweepRecheck 在计划生成、恢复执行与批次间三个删除前时点严格拦截非 disabled 版控", async () => {
    const v = await createE1Vault("pw-e1-sw3");
    for (let i = 0; i < 60; i++)
      await pushLocal(v, `b/f${i}.md`, `b${i}`, 1000 + i);
    const act2 = await activateNext(v.remote, v.st, v.session, "pw-e2-sw3");
    const s2 = act2.session;
    await v.st.commit({
      metaPut: {
        epochReadyForSync: {
          vaultId: s2.vaultId,
          epoch: s2.epoch,
          epochId: s2.epochId,
          rootRecordSha256: s2.rootRecordSha256,
        },
      },
    });

    let mode: string = "enabled";
    (
      v.remote as unknown as { bucketVersioning: () => Promise<string | null> }
    ).bucketVersioning = async () => {
      return mode === "null" ? null : mode;
    };
    await expect(
      prepareEpochSweepPlan({
        remote: v.remote,
        state: v.st,
        session: s2,
        retiredEpoch: 1,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);

    mode = "disabled";
    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: v.st,
      session: s2,
      retiredEpoch: 1,
    });
    await authorizeEpochSweep({
      state: v.st,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    mode = "null";
    await expect(
      runEpochSweep({
        remote: v.remote,
        state: v.st,
        session: s2,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    expect(
      (await listKeys(v.remote, "wugan/blobs/")).length
    ).toBeGreaterThanOrEqual(60);

    // 批次间（第一批 50 个删完后）版控状态切为 enabled，第二批前必须停住
    mode = "disabled";
    (
      v.remote as unknown as { bucketVersioning: () => Promise<string> }
    ).bucketVersioning = async () => mode;
    const origDel3 = v.remote.delete.bind(v.remote);
    let delN3 = 0;
    v.remote.delete = async (
      k: string,
      signal?: AbortSignal,
      etag?: string
    ) => {
      delN3++;
      if (delN3 === 50) mode = "enabled";
      return origDel3(k, signal, etag);
    };
    await expect(
      runEpochSweep({
        remote: v.remote,
        state: v.st,
        session: s2,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    const midTx = await getEpochSweepTx(v.st);
    expect(midTx?.status).toBe("active");
    expect(midTx?.deletedCount).toBe(50);
    expect(midTx?.deletedCount).toBeGreaterThan(0);
    const leftBlobs = (await listKeys(v.remote, "wugan/blobs/")).length;
    expect(leftBlobs).toBeGreaterThan(0);

    (
      v.remote as unknown as { bucketVersioning: () => Promise<"disabled"> }
    ).bucketVersioning = async () => "disabled";
    v.remote.delete = origDel3;
    (
      v.remote as unknown as { bucketVersioning: () => Promise<"disabled"> }
    ).bucketVersioning = async () => "disabled";
    const resumed = await runEpochSweep({
      remote: v.remote,
      state: v.st,
      session: s2,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    expect(resumed.status).toBe("completed");
    expect(await listKeys(v.remote, "wugan/blobs/")).toEqual([]);
  }, 30_000);

  it("T_now 新纪元 blob 缺失或 join 未完成时拒绝计划；中断恢复、新增残留须重新确认 planSha256", async () => {
    const v = await createE1Vault("pw-e1-sw4");
    for (let i = 0; i < 20; i++)
      await pushLocal(v, `old/f${i}.md`, `v${i}`, 1000 + i);
    const act2 = await activateNext(v.remote, v.st, v.session, "pw-e2-sw4");
    const stE2 = await StateStore.open(`sweep-tnow-${crypto.randomUUID()}`);
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: stE2,
      password: "pw-e2-sw4",
      recoveryCard: act2.finalCardJson,
    });
    const s2 = uE2.session;
    const d2 = memDisk();
    const eng2 = await SyncEngine.open(
      v.remote,
      stE2,
      s2,
      d2 as unknown as Disk,
      false
    );
    await initFreshEpochDevice({
      engine: eng2,
      verifyLocalDiskEmpty: async () => d2.files.size === 0,
    });
    await eng2.pull();
    await pushEngine(eng2, d2, "extra.md", "extra-e2", 2000);
    const row = stE2.files.get("extra.md");
    if (row?.blob.kind !== "single") throw new Error("expected single blob");
    const blobKey = blobKeyFor(row.blob.blobId, s2.epochId);
    const savedBlob = await v.remote.get(blobKey);
    await v.remote.delete(blobKey);
    await expect(
      prepareEpochSweepPlan({
        remote: v.remote,
        state: stE2,
        session: s2,
        retiredEpoch: 1,
      })
    ).rejects.toThrow();
    if (savedBlob)
      await v.remote.put(blobKey, savedBlob.body, "application/octet-stream");

    await stE2.commit({
      metaPut: {
        [EPOCH_JOIN_MARKER_META_KEY]: {
          txId: "t",
          phase: "state-installed",
          boxDataSha256: "0".repeat(64),
        },
      },
    });
    await expect(
      prepareEpochSweepPlan({
        remote: v.remote,
        state: stE2,
        session: s2,
        retiredEpoch: 1,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    await stE2.commit({ metaDelete: [EPOCH_JOIN_MARKER_META_KEY] });

    const plan = await prepareEpochSweepPlan({
      remote: v.remote,
      state: stE2,
      session: s2,
      retiredEpoch: 1,
    });
    await authorizeEpochSweep({
      state: stE2,
      sweepId: plan.sweepId,
      planSha256: plan.planSha256,
    });
    const origDelete = v.remote.delete.bind(v.remote);
    let delCount = 0;
    v.remote.delete = async (
      k: string,
      signal?: AbortSignal,
      etag?: string
    ) => {
      delCount++;
      if (delCount === 3) throw new Error("simulated power loss mid-batch");
      return origDelete(k, signal, etag);
    };
    await expect(
      runEpochSweep({
        remote: v.remote,
        state: stE2,
        session: s2,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      })
    ).rejects.toThrow("simulated power loss");
    v.remote.delete = origDelete;

    // 中断期间旧前缀出现外部新写入 key：拒绝擅自扩大计划
    const extraKey = `wugan/commits/external-late-${crypto.randomUUID()}.bin`;
    await v.remote.put(
      extraKey,
      utf8("late").buffer as ArrayBuffer,
      "application/octet-stream"
    );
    await expect(
      runEpochSweep({
        remote: v.remote,
        state: stE2,
        session: s2,
        sweepId: plan.sweepId,
        planSha256: plan.planSha256,
      })
    ).rejects.toBeInstanceOf(EpochSweepResidualError);
    expect(await v.remote.head(extraKey)).not.toBeNull();

    const plan2 = await prepareEpochSweepPlan({
      remote: v.remote,
      state: stE2,
      session: s2,
      retiredEpoch: 1,
    });
    expect(plan2.planSha256).not.toBe(plan.planSha256);
    expect(plan2.candidateKeys).toContain(extraKey);
    await expect(
      runEpochSweep({
        remote: v.remote,
        state: stE2,
        session: s2,
        sweepId: plan2.sweepId,
        planSha256: plan2.planSha256,
      })
    ).rejects.toBeInstanceOf(EpochSweepGateError);
    await authorizeEpochSweep({
      state: stE2,
      sweepId: plan2.sweepId,
      planSha256: plan2.planSha256,
    });
    const done = await runEpochSweep({
      remote: v.remote,
      state: stE2,
      session: s2,
      sweepId: plan2.sweepId,
      planSha256: plan2.planSha256,
    });
    expect(done.status).toBe("completed");
    expect(await v.remote.head(extraKey)).toBeNull();
  }, 30_000);
});
