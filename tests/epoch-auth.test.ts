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

import type {
  EpochRecoveryCard,
  KeyWrapV2Crypto,
  RecoveryWrapV2,
} from "../src/core/schema-v2";
import { KeyWrapV2Entry } from "../src/core/schema-v2";
import { type Bytes, random, sha256, utf8 } from "../src/crypto/bytes";
import { formatRecoveryKey, formatSecretKey } from "../src/crypto/secret-key";
import {
  advanceWrapChain,
  buildKeyWrapV2,
  buildRecoveryWrapV2,
  computeEntryMac,
  computeEntryMacV2,
  computeEntryPrevMacV2,
  deriveV2AuthKey,
  wrapChainOriginHex,
} from "../src/crypto/two-secret";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { EpochFrozenError } from "../src/sync/admission";
import {
  bootstrapNamespaceAdmission,
  commitIntentAdmission,
  confirmAndBootstrapAdmission,
  freezeAdmission,
} from "../src/sync/admission-io";
import { SyncEngine } from "../src/sync/engine";
import {
  activationCandidateKeyFor,
  commitKeyFor,
  rootRecordKeyFor,
} from "../src/sync/epoch-ns";
import { computeRootAuthTag } from "../src/sync/epoch-root";
import {
  buildEpochRotateEntryV2,
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  commitV2KeyWrapEntry,
  EpochCardRequiredError,
  keyWrapV2LogPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  recoverPasswordV2,
  rotateRecoveryKeyV2,
  serializeKeyWrapLine,
  unlockVaultV2,
  V2LogCorruptError,
  verifyAndPinV2WithCachedKeys,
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

async function makeOssVault(password = "pw-old") {
  const remote = ossRemote();
  const state = await StateStore.open(`auth-${crypto.randomUUID()}`);
  const { draft } = await prepareVaultV2Draft({
    state,
    password,
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({ remote, state, password });
  return {
    remote,
    state,
    session: out.session,
    sk: draft.secretKeyEncoded,
  };
}

function authKeyOf(s: { authKey?: CryptoKey }): CryptoKey {
  if (!s.authKey) throw new Error("authKey required");
  return s.authKey;
}

async function mustSt(remote: FakeRemoteStore) {
  const st = await readEffectiveV2(remote);
  if (!st) throw new Error("expected v2 state");
  return st;
}
function mustStr(v: string | undefined): string {
  if (!v) throw new Error("expected string");
  return v;
}
async function appendWrapRow(
  remote: FakeRemoteStore,
  row: KeyWrapV2Entry
): Promise<{ offset: number; bytes: Bytes }> {
  const obj = await remote.get(keyWrapV2LogPath);
  const offset = obj ? obj.size : 0;
  const bytes = serializeKeyWrapLine(row);
  await remote.appendObject(
    keyWrapV2LogPath,
    offset,
    bytes,
    "application/octet-stream"
  );
  return { offset, bytes };
}

async function chainBefore(st: {
  keyVersion: number;
  chainHistory?: Record<string, string>;
}) {
  if (st.keyVersion < 2) return wrapChainOriginHex();
  const h = st.chainHistory?.[String(st.keyVersion)];
  if (!h) throw new Error("missing chainHistory");
  return h;
}

type BaseSt = {
  vaultId: string;
  keyVersion: number;
  crypto: KeyWrapV2Crypto;
  recoveryWrap: RecoveryWrapV2 | null;
  genesisSha256: string;
};

async function makeLegacyRow(
  st: BaseSt,
  authKey: CryptoKey,
  kvOverride?: number
) {
  const kv = kvOverride ?? st.keyVersion + 1;
  const fields = {
    vaultId: st.vaultId,
    keyVersion: kv,
    crypto: st.crypto,
    recoveryWrap: st.recoveryWrap,
    opId: crypto.randomUUID(),
    updatedAtMs: Date.now(),
    updatedByDeviceId: "dev-test",
  };
  const mac = await computeEntryMac(authKey, st.genesisSha256, fields);
  return parse(KeyWrapV2Entry, { v: 1, ...fields, mac });
}

async function makeRotateRow(
  st: BaseSt,
  opts: {
    epoch: number;
    epochId: string;
    prevChain: string;
    oldAuthKey: CryptoKey;
    newAuthKey: CryptoKey;
    keyVersion?: number;
    cryptoWrap?: KeyWrapV2Crypto;
  }
) {
  const kv = opts.keyVersion ?? st.keyVersion + 1;
  const cryptoWrap =
    opts.cryptoWrap ??
    (await buildKeyWrapV2({
      password: "x",
      secretKeyRaw: random(16),
      master: random(32),
      vaultId: st.vaultId,
      keyVersion: kv,
    }));
  const fields = {
    vaultId: st.vaultId,
    keyVersion: kv,
    crypto: cryptoWrap,
    recoveryWrap: st.recoveryWrap,
    opId: crypto.randomUUID(),
    updatedAtMs: Date.now(),
    updatedByDeviceId: "dev-test",
    kind: "epoch-rotate" as const,
    epoch: opts.epoch,
    epochId: opts.epochId,
    genesisSha256: st.genesisSha256,
    prevChainSha256: opts.prevChain,
    rootRecordKey: rootRecordKeyFor(opts.epochId),
    rootRecordSha256: "a".repeat(64),
  };
  const prevMac = await computeEntryPrevMacV2(opts.oldAuthKey, fields);
  const mac = await computeEntryMacV2(opts.newAuthKey, { ...fields, prevMac });
  const { genesisSha256: _gs, ...entryFields } = fields;
  void _gs;
  return parse(KeyWrapV2Entry, { v: 1, ...entryFields, prevMac, mac, macV: 2 });
}

function memDisk() {
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  return {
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
      } else if (op.path && content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs ?? 0 });
      }
    },
  };
}

describe("macV:2 key-wrap structure and rolling chain", () => {
  it("合法 macV:1 -> macV:2 rotate -> macV:2 rewrap 序列通过结构校验", async () => {
    const { remote, session } = await makeOssVault();
    const ak = authKeyOf(session);
    const st0 = await mustSt(remote);
    const row2 = await makeLegacyRow(st0, ak);
    await appendWrapRow(remote, row2);
    const after2 = await mustSt(remote);
    const nextId = crypto.randomUUID();
    const newAk = await deriveV2AuthKey(random(32));
    const row3 = await makeRotateRow(after2, {
      epoch: 2,
      epochId: nextId,
      prevChain: await chainBefore(after2),
      oldAuthKey: ak,
      newAuthKey: newAk,
    });
    await appendWrapRow(remote, row3);
    const after3 = await mustSt(remote);
    expect(after3.epoch).toBe(2);
    expect(after3.epochId).toBe(nextId);
    expect(after3.hasMacV2).toBe(true);

    const crypto4 = await buildKeyWrapV2({
      password: "new-pw",
      secretKeyRaw: random(16),
      master: random(32),
      vaultId: st0.vaultId,
      keyVersion: 4,
    });
    const f4 = {
      vaultId: st0.vaultId,
      keyVersion: 4,
      crypto: crypto4,
      recoveryWrap: after3.recoveryWrap,
      opId: crypto.randomUUID(),
      updatedAtMs: Date.now(),
      updatedByDeviceId: "dev-test",
      kind: "rewrap" as const,
      epoch: 2,
      epochId: nextId,
      genesisSha256: st0.genesisSha256,
      prevChainSha256: after3.chainHistory?.["3"] ?? "",
    };
    const mac4 = await computeEntryMacV2(newAk, f4);
    const { genesisSha256: _gs4, ...f4Entry } = f4;
    void _gs4;
    await appendWrapRow(
      remote,
      parse(KeyWrapV2Entry, { v: 1, ...f4Entry, mac: mac4, macV: 2 })
    );
    const after4 = await mustSt(remote);
    expect(after4.keyVersion).toBe(4);
    expect(after4.epoch).toBe(2);
  });

  it("六类 macV 结构与链违规全部 V2LogCorruptError", async () => {
    const makers: ((
      st: NonNullable<Awaited<ReturnType<typeof readEffectiveV2>>>,
      ak: CryptoKey
    ) => Promise<KeyWrapV2Entry[]>)[] = [
      async (st, ak) => {
        const rot = await makeRotateRow(st, {
          epoch: 2,
          epochId: crypto.randomUUID(),
          prevChain: await chainBefore(st),
          oldAuthKey: ak,
          newAuthKey: ak,
        });
        const legacy = await makeLegacyRow(st, ak, rot.keyVersion + 1);
        return [rot, legacy];
      },
      async (st, ak) => [
        await makeRotateRow(st, {
          epoch: 2,
          epochId: crypto.randomUUID(),
          prevChain: "0".repeat(64),
          oldAuthKey: ak,
          newAuthKey: ak,
        }),
      ],
      async (st, ak) => [
        await makeRotateRow(st, {
          epoch: 3,
          epochId: crypto.randomUUID(),
          prevChain: await chainBefore(st),
          oldAuthKey: ak,
          newAuthKey: ak,
        }),
      ],
      async (st, ak) => {
        const rot = await makeRotateRow(st, {
          epoch: 2,
          epochId: crypto.randomUUID(),
          prevChain: await chainBefore(st),
          oldAuthKey: ak,
          newAuthKey: ak,
        });
        const copy = { ...rot } as Record<string, unknown>;
        delete copy.rootRecordKey;
        return [parse(KeyWrapV2Entry, copy)];
      },
      async (st, ak) => {
        const rot = await makeRotateRow(st, {
          epoch: 2,
          epochId: crypto.randomUUID(),
          prevChain: await chainBefore(st),
          oldAuthKey: ak,
          newAuthKey: ak,
        });
        const rewrapFields = {
          vaultId: st.vaultId,
          keyVersion: rot.keyVersion + 1,
          crypto: st.crypto,
          recoveryWrap: st.recoveryWrap,
          opId: crypto.randomUUID(),
          updatedAtMs: Date.now(),
          updatedByDeviceId: "dev-test",
          kind: "rewrap" as const,
          epoch: 2,
          epochId: mustStr(rot.epochId),
          genesisSha256: st.genesisSha256,
          prevChainSha256: "b".repeat(64),
          prevMac: mustStr(rot.prevMac),
        };
        const mac = await computeEntryMac(ak, st.genesisSha256, rewrapFields);
        const { genesisSha256: _gs2, ...rwEntry } = rewrapFields;
        void _gs2;
        const bad = parse(KeyWrapV2Entry, { v: 1, ...rwEntry, mac, macV: 2 });
        return [rot, bad];
      },
      async (st, ak) => {
        const sharedId = crypto.randomUUID();
        const rot1 = await makeRotateRow(st, {
          epoch: 2,
          epochId: sharedId,
          prevChain: await chainBefore(st),
          oldAuthKey: ak,
          newAuthKey: ak,
        });
        const hAfter1 = await advanceWrapChain(
          await chainBefore(st),
          utf8(JSON.stringify(rot1))
        );
        const rot2 = await makeRotateRow(st, {
          epoch: 3,
          epochId: sharedId,
          prevChain: hAfter1,
          oldAuthKey: ak,
          newAuthKey: ak,
          keyVersion: rot1.keyVersion + 1,
        });
        return [rot1, rot2];
      },
    ];
    for (let i = 0; i < makers.length; i++) {
      const { remote, session } = await makeOssVault();
      const ak = authKeyOf(session);
      const st = await mustSt(remote);
      const rows = await makers[i](st, ak);
      for (const r of rows) await appendWrapRow(remote, r);
      await expect(readEffectiveV2(remote)).rejects.toBeInstanceOf(
        V2LogCorruptError
      );
    }
  });
});

async function setupActivatedEpoch2(legacyRoot = false) {
  const {
    remote,
    state,
    session: sOld,
    sk: skOld,
  } = await makeOssVault("pw-old");
  const oldAk = authKeyOf(sOld);
  const ctxOld = { remote, state, session: sOld };
  await confirmAndBootstrapAdmission(ctxOld);

  const newEpochId = crypto.randomUUID();
  const rotationId = `rot-${crypto.randomUUID().slice(0, 8)}`;
  const skE = random(16);
  const skEText = await formatSecretKey(skE);
  const rkE = random(32);
  const rkEText = await formatRecoveryKey(rkE);
  const masterE = random(32);
  const stBefore = await mustSt(remote);
  const rootRecordKey = rootRecordKeyFor(newEpochId);
  const newCrypto = await buildKeyWrapV2({
    password: "pw-new",
    secretKeyRaw: skE,
    master: masterE,
    vaultId: stBefore.vaultId,
    keyVersion: stBefore.keyVersion + 1,
  });
  const newRecWrap = await buildRecoveryWrapV2({
    recoveryKeyRaw: rkE,
    master: masterE,
    vaultId: stBefore.vaultId,
    recoveryVersion: 1,
  });
  const newAuthKey = await deriveV2AuthKey(masterE);
  const rootWithoutTag = {
    formatVersion: 2 as const,
    vaultId: stBefore.vaultId,
    epoch: 2,
    epochId: newEpochId,
    rotationId,
    genesisSha256: stBefore.genesisSha256,
    fromEpoch: 1,
    fromEpochId: stBefore.epochId ?? null,
    sourceWrapKeyVersion: stBefore.keyVersion,
    sourceWrapLogSha256: "0".repeat(64),
    sourceFreeze: {
      offset: 1,
      lineSha256: "0".repeat(64),
      commitHashesSha256: "0".repeat(64),
    },
    frozenFrontier: {},
    snapshotKey: `wugan/e/${newEpochId}/snapshot.json`,
    snapshotSha256: "0".repeat(64),
    initialCommitKey: `wugan/e/${newEpochId}/commit/x`,
    initialCommitSha256: "0".repeat(64),
    filesManifestSha256: "0".repeat(64),
    fileCount: 0,
    createdAtMs: Date.now(),
    createdByDeviceId: "dev-root",
  };
  const rootBytes = legacyRoot
    ? utf8(JSON.stringify({ v: 1, epoch: 2, epochId: newEpochId }))
    : utf8(
        JSON.stringify({
          ...rootWithoutTag,
          authTag: await computeRootAuthTag(newAuthKey, rootWithoutTag),
        })
      );
  await remote.put(
    rootRecordKey,
    rootBytes.buffer as ArrayBuffer,
    "application/json",
    { createOnly: true }
  );
  const rootRecordSha256 = await sha256(rootBytes);
  const entry = await buildEpochRotateEntryV2({
    st: stBefore,
    newCrypto,
    newRecoveryWrap: newRecWrap,
    newAuthKey,
    oldAuthKey: oldAk,
    epoch: 2,
    epochId: newEpochId,
    rootRecordKey,
    rootRecordSha256,
    updatedByDeviceId: "dev-root",
  });
  const candidateLineBytes = serializeKeyWrapLine(entry);
  const candidateLineSha256 = await sha256(candidateLineBytes);
  const candidateKey = activationCandidateKeyFor(
    newEpochId,
    rotationId,
    1,
    candidateLineSha256
  );
  await remote.put(
    candidateKey,
    candidateLineBytes.buffer as ArrayBuffer,
    "application/x-ndjson",
    { createOnly: true }
  );

  await freezeAdmission(ctxOld, {
    rotationId,
    targetEpoch: 2,
    targetEpochId: newEpochId,
  });
  const prefixObj = await remote.get(keyWrapV2LogPath);
  const prefixBytes = prefixObj
    ? (new Uint8Array(prefixObj.body) as Bytes)
    : new Uint8Array(0);
  await commitIntentAdmission(ctxOld, {
    rotationId,
    candidate: {
      targetEpoch: 2,
      targetEpochId: newEpochId,
      rootRecordSha256,
      rootRecordKey,
      candidateKey,
      candidateLineSha256,
      expectedKeyWrapPosition: stBefore.position,
      sourceKeyWrapByteLength: stBefore.position,
      sourceKeyWrapLogSha256: await sha256(prefixBytes),
    },
    candidateLineBytesLength: candidateLineBytes.byteLength,
    sourceWrapRows: stBefore.entries.length,
  });

  await commitV2KeyWrapEntry({
    remote,
    state,
    st: stBefore,
    entry,
    currentAuthKey: oldAk,
    readBackAuthKey: newAuthKey,
    readBackEpoch: 2,
    rawBodyOverride: candidateLineBytes,
  });

  const card: EpochRecoveryCard = {
    v: 1,
    vaultId: stBefore.vaultId,
    epoch: 2,
    epochId: newEpochId,
    genesisSha256: stBefore.genesisSha256,
    rootRecordKey,
    rootRecordSha256,
    secretKeyEncoded: skEText,
  };
  return {
    remote,
    stateA: state,
    sessionA: sOld,
    skOld,
    oldAk,
    newEpochId,
    rotationId,
    entry,
    candidateLineBytes,
    rootRecordKey,
    rootRecordSha256,
    skEText,
    rkEText,
    card,
  };
}

describe("authenticateEpoch and activation binding", () => {
  it("真实绑定激活后：新设备无卡拒绝、卡哈希不符拒绝、有卡成功且 pin 单调推进", async () => {
    const env = await setupActivatedEpoch2();
    const pinA = await env.stateA.getV2VaultPin();
    expect(pinA?.epoch ?? 1).toBe(1);

    const stB = await StateStore.open(`dev-b-${crypto.randomUUID()}`);
    await expect(
      unlockVaultV2({
        remote: env.remote,
        state: stB,
        password: "pw-new",
        secretKeyText: env.skEText,
      })
    ).rejects.toBeInstanceOf(EpochCardRequiredError);

    const badCard = { ...env.card, rootRecordSha256: "0".repeat(64) };
    await expect(
      unlockVaultV2({
        remote: env.remote,
        state: stB,
        password: "pw-new",
        secretKeyText: env.skEText,
        recoveryCard: JSON.stringify(badCard),
      })
    ).rejects.toBeInstanceOf(EpochCardRequiredError);

    const ok = await unlockVaultV2({
      remote: env.remote,
      state: stB,
      password: "pw-new",
      secretKeyText: env.skEText,
      recoveryCard: JSON.stringify(env.card),
    });
    expect(ok.session.epoch).toBe(2);
    expect(ok.session.epochId).toBe(env.newEpochId);
    expect(ok.session.rootRecordSha256).toBe(env.rootRecordSha256);
    const pinB = await stB.getV2VaultPin();
    expect(pinB?.epoch).toBe(2);
    expect(pinB?.epochStartMac).toBe(env.entry.mac);
    expect(Object.keys(pinB?.chainHistory ?? {}).length).toBeGreaterThan(0);

    // 同纪元已 pin 后无卡再次解锁直接通过
    const again = await unlockVaultV2({
      remote: env.remote,
      state: stB,
      password: "pw-new",
      secretKeyText: env.skEText,
    });
    expect(again.session.epochId).toBe(env.newEpochId);
  });

  it("会话认证入口拒绝旧格式根，即使本机已记录 appliedRootSha256", async () => {
    const env = await setupActivatedEpoch2(true);
    const st = await StateStore.open(`legacy-root-${crypto.randomUUID()}`);
    await st.commit({
      vaultId: env.sessionA.vaultId,
      metaPut: { appliedRootSha256: env.rootRecordSha256 },
    });
    await expect(
      unlockVaultV2({
        remote: env.remote,
        state: st,
        password: "pw-new",
        secretKeyText: env.skEText,
        recoveryCard: JSON.stringify(env.card),
      })
    ).rejects.toThrow();
    expect(await st.getMeta("appliedRootSha256")).toBe(env.rootRecordSha256);
    expect((await st.getV2VaultPin())?.epoch ?? 1).toBe(1);
    await st.close();
  });

  it("伪造 epoch-rotate 尾行（有合法 prevMac 与自签 mac 但无 commit-intent）不使旧纪元停服或切换", async () => {
    const { remote, state, session, sk } = await makeOssVault("pw-old");
    const ak = authKeyOf(session);
    await confirmAndBootstrapAdmission({ remote, state, session });

    const masterFake = random(32);
    const fakeSk = random(16);
    const fakeAk = await deriveV2AuthKey(masterFake);
    const fakeCrypto = await buildKeyWrapV2({
      password: "pw-fake",
      secretKeyRaw: fakeSk,
      master: masterFake,
      vaultId: session.vaultId,
      keyVersion: 2,
    });
    const stBefore = await mustSt(remote);
    const fakeId = crypto.randomUUID();
    const forged = await makeRotateRow(stBefore, {
      epoch: 2,
      epochId: fakeId,
      prevChain: await chainBefore(stBefore),
      oldAuthKey: ak,
      newAuthKey: fakeAk,
      cryptoWrap: fakeCrypto,
    });
    await appendWrapRow(remote, forged);

    expect((await readEffectiveV2(remote))?.epoch).toBe(2);
    const unlocked = await unlockVaultV2({
      remote,
      state,
      password: "pw-old",
      secretKeyText: sk,
    });
    expect(unlocked.session.epoch ?? 1).toBe(1);
    expect(unlocked.session.epochId).toBeUndefined();
    expect((await state.getV2VaultPin())?.epoch ?? 1).toBe(1);

    const cachedSt = await verifyAndPinV2WithCachedKeys({
      remote,
      state,
      keys: session.keys,
      st: await mustSt(remote),
    });
    expect(cachedSt.epoch ?? 1).toBe(1);

    // 普通 push 同步在旧纪元上继续工作（不被伪造 key-wrap 尾行阻断）
    const engine = await SyncEngine.open(
      remote,
      state,
      unlocked.session,
      memDisk() as never
    );
    await expect(
      engine.push("notes/alive.md", utf8("still working"), 1234)
    ).resolves.toBeDefined();
  });

  it("commit-intent 记录的位置被无关 rewrap 抢占时不承认该 epoch-rotate 激活", async () => {
    const { remote, state, session: sOld } = await makeOssVault("pw-old");
    const oldAk = authKeyOf(sOld);
    await confirmAndBootstrapAdmission({ remote, state, session: sOld });
    const stBefore = await mustSt(remote);

    const newEpochId = crypto.randomUUID();
    const rotationId = "rot-stale-pos";
    const skEText = await formatSecretKey(random(16));
    await freezeAdmission(
      { remote, state, session: sOld },
      { rotationId, targetEpoch: 2, targetEpochId: newEpochId }
    );

    // 一条无关 macV:1 rewrap 抢占了 stBefore.position 处的物理位置与 keyVersion+1
    const interloper = await makeLegacyRow(
      stBefore,
      oldAk,
      stBefore.keyVersion + 1
    );
    const appendedInterloper = await appendWrapRow(remote, interloper);
    const rawInterloperNoNl = appendedInterloper.bytes.subarray(
      0,
      appendedInterloper.bytes.byteLength - 1
    ) as Bytes;
    const hAfterInterloper = await advanceWrapChain(
      await chainBefore(stBefore),
      rawInterloperNoNl
    );

    // 构造真实合法的 epoch-rotate 行（kv+2，链哈希正确），但 admission 中的 commit-intent 记的是抢占前的 position
    const cand = await buildEpochRotateEntryV2({
      st: {
        ...stBefore,
        keyVersion: stBefore.keyVersion + 1,
        chainHistory: {
          ...(stBefore.chainHistory ?? {}),
          [String(stBefore.keyVersion + 1)]: hAfterInterloper,
        },
      },
      newCrypto: await buildKeyWrapV2({
        password: "pw-new",
        secretKeyRaw: random(16),
        master: random(32),
        vaultId: stBefore.vaultId,
        keyVersion: stBefore.keyVersion + 2,
      }),
      newRecoveryWrap: stBefore.recoveryWrap,
      newAuthKey: await deriveV2AuthKey(random(32)),
      oldAuthKey: oldAk,
      epoch: 2,
      epochId: newEpochId,
      rootRecordKey: rootRecordKeyFor(newEpochId),
      rootRecordSha256: await sha256(utf8("root-stale")),
      updatedByDeviceId: "dev-root",
    });
    const candBytes = serializeKeyWrapLine(cand);
    const candSha = await sha256(candBytes);
    const candKey = activationCandidateKeyFor(
      newEpochId,
      rotationId,
      1,
      candSha
    );
    await remote.put(
      candKey,
      candBytes.buffer as ArrayBuffer,
      "application/x-ndjson",
      { createOnly: true }
    );
    const prefixObj = await remote.get(keyWrapV2LogPath);
    const prefixBytes = prefixObj
      ? (new Uint8Array(prefixObj.body) as Bytes)
      : new Uint8Array(0);
    await commitIntentAdmission(
      { remote, state, session: sOld },
      {
        rotationId,
        candidate: {
          targetEpoch: 2,
          targetEpochId: newEpochId,
          rootRecordSha256: mustStr(cand.rootRecordSha256),
          rootRecordKey: rootRecordKeyFor(newEpochId),
          candidateKey: candKey,
          candidateLineSha256: candSha,
          expectedKeyWrapPosition: stBefore.position,
          sourceKeyWrapByteLength: stBefore.position,
          sourceKeyWrapLogSha256: await sha256(prefixBytes),
        },
        candidateLineBytesLength: candBytes.byteLength,
        sourceWrapRows: stBefore.entries.length + 1,
      }
    );
    await appendWrapRow(remote, cand);

    const card: EpochRecoveryCard = {
      v: 1,
      vaultId: stBefore.vaultId,
      epoch: 2,
      epochId: newEpochId,
      genesisSha256: stBefore.genesisSha256,
      rootRecordKey: rootRecordKeyFor(newEpochId),
      rootRecordSha256: mustStr(cand.rootRecordSha256),
      secretKeyEncoded: skEText,
    };
    await expect(
      unlockVaultV2({
        remote,
        state: await StateStore.open(`stale-dev-${crypto.randomUUID()}`),
        password: "pw-new",
        secretKeyText: skEText,
        recoveryCard: JSON.stringify(card),
      })
    ).rejects.toBeInstanceOf(EpochCardRequiredError);
  });

  it("源 admission FROZEN 时普通改密与轮换 RK 均拒绝且 key-wrap 零追加", async () => {
    const { remote, state, session, sk } = await makeOssVault("pw-old");
    await confirmAndBootstrapAdmission({ remote, state, session });
    await freezeAdmission(
      { remote, state, session },
      {
        rotationId: "rot-frz-1",
        targetEpoch: 2,
        targetEpochId: crypto.randomUUID(),
      }
    );
    const posBefore = (await readEffectiveV2(remote))?.position;

    await expect(
      changeVaultPasswordV2({
        remote,
        state,
        password: "pw-old",
        newPassword: "pw-new2",
        secretKeyText: sk,
      })
    ).rejects.toBeInstanceOf(EpochFrozenError);
    await expect(
      rotateRecoveryKeyV2({
        remote,
        state,
        password: "pw-old",
        secretKeyText: sk,
      })
    ).rejects.toBeInstanceOf(EpochFrozenError);
    expect((await readEffectiveV2(remote))?.position).toBe(posBefore);
  });

  it("跨纪元 RK recover 经卡认证后写 macV:2 rewrap（无 prevMac/rootRecord 键），之后同纪元无卡解锁", async () => {
    const env = await setupActivatedEpoch2();
    const stB = await StateStore.open(`b-unlock-${crypto.randomUUID()}`);
    const unlockedB = await unlockVaultV2({
      remote: env.remote,
      state: stB,
      password: "pw-new",
      secretKeyText: env.skEText,
      recoveryCard: JSON.stringify(env.card),
    });
    const sE2 = unlockedB.session;
    const admState = await bootstrapNamespaceAdmission(
      { remote: env.remote, state: stB, session: sE2 },
      {
        rootRecordSha256: env.rootRecordSha256,
        initialDeviceId: "dev-root",
        initialCommitKey: commitKeyFor("dev-root", 1, env.newEpochId),
        initialCommitSha256: await sha256(utf8("init-commit")),
      }
    );
    expect(admState.admittedSeq["dev-root"]).toBe(1);

    const stC = await StateStore.open(`c-recover-${crypto.randomUUID()}`);
    await expect(
      recoverPasswordV2({
        remote: env.remote,
        state: stC,
        recoveryKeyText: env.rkEText,
        newPassword: "pw-recovered",
        secretKeyText: env.skEText,
      })
    ).rejects.toBeInstanceOf(EpochCardRequiredError);

    const rec = await recoverPasswordV2({
      remote: env.remote,
      state: stC,
      recoveryKeyText: env.rkEText,
      newPassword: "pw-recovered",
      secretKeyText: env.skEText,
      recoveryCard: JSON.stringify(env.card),
    });
    expect(rec.session.epoch).toBe(2);
    expect(rec.session.keyVersion).toBe(env.entry.keyVersion + 1);

    const rawObj = await env.remote.get(keyWrapV2LogPath);
    const rawText = new TextDecoder()
      .decode(rawObj?.body)
      .trimEnd()
      .split("\n");
    const lastJson = JSON.parse(rawText[rawText.length - 1]) as Record<
      string,
      unknown
    >;
    expect(lastJson.macV).toBe(2);
    expect(lastJson.kind).toBe("rewrap");
    expect(lastJson.epoch).toBe(2);
    expect(lastJson.epochId).toBe(env.newEpochId);
    expect("prevMac" in lastJson).toBe(false);
    expect("rootRecordKey" in lastJson).toBe(false);

    // 同纪元已 pin 无卡解锁新口令通过；且新 admission PUBLISHING 下改密成功（macV:2 rewrap）
    const again = await unlockVaultV2({
      remote: env.remote,
      state: stC,
      password: "pw-recovered",
      secretKeyText: env.skEText,
    });
    expect(again.session.keyVersion).toBe(env.entry.keyVersion + 1);
    const changed = await changeVaultPasswordV2({
      remote: env.remote,
      state: stC,
      password: "pw-recovered",
      newPassword: "pw-final",
      secretKeyText: env.skEText,
    });
    expect(changed.keyVersion).toBe(env.entry.keyVersion + 2);
    expect(
      (
        await unlockVaultV2({
          remote: env.remote,
          state: stC,
          password: "pw-final",
          secretKeyText: env.skEText,
        })
      ).session.epoch
    ).toBe(2);
  });
});
