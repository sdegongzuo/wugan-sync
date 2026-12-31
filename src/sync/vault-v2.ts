import { parse } from "valibot";
import {
  type KeyWrapV2Crypto,
  KeyWrapV2Entry,
  type RecoveryWrapV2,
  VaultV2Genesis,
} from "../core/schema-v2";
import {
  type Bytes,
  decode,
  random,
  randomUUID,
  sha256,
  utf8,
} from "../crypto/bytes";
import {
  formatRecoveryKey,
  formatSecretKey,
  type ParsedSecretKey,
  parseRecoveryKey,
  parseSecretKey,
} from "../crypto/secret-key";
import {
  buildKeyWrapV2,
  buildRecoveryWrapV2,
  computeEntryMac,
  computeGenesisMac,
  deriveV2AuthKey,
  effectiveWrapSha256,
  verifyEntryMac,
  verifyGenesisMac,
  verifyKeyCheckValue,
  withRecoveryMasterV2,
  withUnlockedMasterV2,
} from "../crypto/two-secret";
import type { StateStore } from "../local/state-store";
import {
  type BucketVersioning,
  checkAbort,
  isAppendPositionConflict,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import type { VaultSession } from "./vault";

export const vaultV2GenesisPath = "wugan/vault-v2.json";
export const keyWrapV2LogPath = "wugan/key-wrap-v2.ndjson";
export const keyWrapV2ObjectPath = "wugan/key-wrap-v2.json";
export const vaultV1GenesisPath = "wugan/vault.json";
const MAX_GENESIS_BYTES = 64 * 1024;
const MAX_WRAP_LOG_BYTES = 4 * 1024 * 1024;
const MAX_WRAP_LOG_ROWS = 10_000;
const MAX_WRAP_LINE_BYTES = 8192;

export class V2LogCorruptError extends Error {}

export type V2Effective = {
  vaultId: string;
  updateMode: "oss-append-log" | "if-match-object";
  genesis: VaultV2Genesis;
  genesisSha256: string;
  keyVersion: number;
  crypto: KeyWrapV2Crypto;
  recoveryWrap: RecoveryWrapV2 | null;
  opId: string | null;
  position: number;
  etag?: string;
  entries: KeyWrapV2Entry[];
  effectiveWrapSha256: string;
};

export type V2UnlockResult = {
  session: VaultSession & { protocolVersion: 2 };
  effective: V2Effective;
};

const concurrentUpdateError = () =>
  new Error("检测到其他设备刚更新了密钥元数据，请重新拉取最新状态后重试");
const unknownUpdateState = () =>
  new Error(
    "无法确认远端密钥元数据更新结果，请锁定后重新解锁验证口令状态（不会自动重放旧请求）"
  );
const unchangedUncertainUpdateState = () =>
  new Error(
    "当前回读仍为旧版本，原请求最终结果未知：超时请求仍可能迟到写入并占用原位置，请保留本次新旧口令与恢复密钥，不要立即换另一新口令重试（不会自动重放旧请求）"
  );

function ambiguousWriteError(err: unknown) {
  if (!(err instanceof RemoteError)) return true;
  return err.status === 408 || err.status === 429 || err.status >= 500;
}
function isConditionalConflict(err: unknown) {
  return (
    err instanceof RemoteError &&
    (err.status === 409 ||
      err.status === 412 ||
      [
        "PreconditionFailed",
        "ConditionalRequestConflict",
        "FileAlreadyExists",
      ].includes(err.code))
  );
}
function isUnsupportedConditionalWrite(err: unknown) {
  return (
    err instanceof RemoteError &&
    (err.status === 501 ||
      ["NotImplemented", "UnsupportedHeader", "NotSupported"].includes(
        err.code
      ))
  );
}

async function readGenesisObject(remote: RemoteStore, signal?: AbortSignal) {
  const obj = await remote.get(vaultV2GenesisPath, { signal });
  if (!obj) return null;
  const bytes = new Uint8Array(obj.body) as Bytes;
  if (!bytes.byteLength || bytes.byteLength > MAX_GENESIS_BYTES)
    throw new Error("v2 创世对象大小异常");
  let genesis: VaultV2Genesis;
  try {
    genesis = parse(VaultV2Genesis, JSON.parse(decode(bytes)));
  } catch {
    throw new Error("v2 创世对象 schema 无效");
  }
  return { genesis, bytes, genesisSha256: await sha256(bytes) };
}

export async function hasV1Genesis(remote: RemoteStore, signal?: AbortSignal) {
  return (await remote.get(vaultV1GenesisPath, { signal })) !== null;
}

export async function hasV2Genesis(remote: RemoteStore, signal?: AbortSignal) {
  return (await remote.head(vaultV2GenesisPath, signal)) !== null;
}

export async function readEffectiveV2(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<V2Effective | null> {
  const g = await readGenesisObject(remote, signal);
  if (!g) return null;
  const { genesis, genesisSha256 } = g;
  if (genesis.updateMode === "oss-append-log") {
    const entries: KeyWrapV2Entry[] = [];
    let position = 0;
    const log = await remote.get(keyWrapV2LogPath, { signal });
    if (log) {
      const raw = new Uint8Array(log.body);
      if (!raw.byteLength || raw.byteLength > MAX_WRAP_LOG_BYTES)
        throw new V2LogCorruptError("v2 密钥日志为空或超出大小上限");
      if (raw[raw.byteLength - 1] !== 0x0a)
        throw new V2LogCorruptError(
          "v2 密钥日志存在未以换行结尾的残尾，fail-closed"
        );
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      } catch {
        throw new V2LogCorruptError("v2 密钥日志包含非法 UTF-8");
      }
      const lines = text.slice(0, -1).split("\n");
      if (lines.length > MAX_WRAP_LOG_ROWS)
        throw new V2LogCorruptError("v2 密钥日志行数超出上限");
      let expected = 2;
      for (const line of lines) {
        if (!line || utf8(line).byteLength > MAX_WRAP_LINE_BYTES)
          throw new V2LogCorruptError("v2 密钥日志行长度非法");
        let row: KeyWrapV2Entry;
        try {
          row = parse(KeyWrapV2Entry, JSON.parse(line));
        } catch {
          throw new V2LogCorruptError("v2 密钥日志行 schema 无效");
        }
        if (row.vaultId !== genesis.vaultId)
          throw new V2LogCorruptError("v2 密钥日志 vaultId 不一致");
        if (row.keyVersion !== expected)
          throw new V2LogCorruptError(
            "v2 密钥日志 keyVersion 不连续或未严格递增"
          );
        expected++;
        entries.push(row);
      }
      position = raw.byteLength;
    }
    const last = entries[entries.length - 1];
    const keyVersion = last ? last.keyVersion : 1;
    const cryptoWrap = last ? last.crypto : genesis.crypto;
    const recoveryWrap = last ? last.recoveryWrap : genesis.recoveryWrap;
    return {
      vaultId: genesis.vaultId,
      updateMode: "oss-append-log",
      genesis,
      genesisSha256,
      keyVersion,
      crypto: cryptoWrap,
      recoveryWrap,
      opId: last ? last.opId : null,
      position,
      entries,
      effectiveWrapSha256: await effectiveWrapSha256(
        genesis.vaultId,
        keyVersion,
        cryptoWrap,
        recoveryWrap
      ),
    };
  }
  let entry: KeyWrapV2Entry | null = null;
  let etag: string | undefined;
  const obj = await remote.get(keyWrapV2ObjectPath, { signal });
  if (obj) {
    try {
      entry = parse(
        KeyWrapV2Entry,
        JSON.parse(decode(new Uint8Array(obj.body)))
      );
    } catch {
      throw new Error("v2 密钥更新对象 schema 无效");
    }
    if (entry.vaultId !== genesis.vaultId)
      throw new Error("v2 密钥更新 vaultId 不一致");
    if (!obj.etag) throw new Error("v2 密钥更新对象缺少 ETag，拒绝信任");
    etag = obj.etag;
  }
  const keyVersion = entry ? entry.keyVersion : 1;
  const cryptoWrap = entry ? entry.crypto : genesis.crypto;
  const recoveryWrap = entry ? entry.recoveryWrap : genesis.recoveryWrap;
  return {
    vaultId: genesis.vaultId,
    updateMode: "if-match-object",
    genesis,
    genesisSha256,
    keyVersion,
    crypto: cryptoWrap,
    recoveryWrap,
    opId: entry ? entry.opId : null,
    position: 0,
    ...(etag !== undefined ? { etag } : {}),
    entries: entry ? [entry] : [],
    effectiveWrapSha256: await effectiveWrapSha256(
      genesis.vaultId,
      keyVersion,
      cryptoWrap,
      recoveryWrap
    ),
  };
}

export async function verifyV2StateMacs(authKey: CryptoKey, st: V2Effective) {
  await verifyGenesisMac(authKey, st.genesis);
  for (const row of st.entries)
    await verifyEntryMac(authKey, st.genesisSha256, row);
}

export async function assertNoMixedGenesis(
  remote: RemoteStore,
  signal?: AbortSignal
) {
  if (await hasV1Genesis(remote, signal))
    throw new Error(
      "检测到 v1（vault.json）与 v2（vault-v2.json）创世对象同时存在，已 fail-closed 拒绝连接"
    );
}

async function assertPinCompatible(state: StateStore, st: V2Effective) {
  const pin = await state.getV2VaultPin();
  if (!pin) return pin;
  if (pin.vaultId !== st.vaultId || pin.genesisSha256 !== st.genesisSha256)
    throw new Error("远端创世与本地钉扎不一致（疑似仓库被替换），已停止");
  if (st.keyVersion < pin.minKeyVersion)
    throw new Error("远端密钥版本低于本地已确认版本（疑似回滚），已停止");
  if (
    st.keyVersion === pin.minKeyVersion &&
    st.effectiveWrapSha256 !== pin.effectiveWrapSha256
  )
    throw new Error("同一密钥版本对应内容不一致，已停止");
  if (st.updateMode === "oss-append-log") {
    const expectedHistory: Record<string, string> = {
      ...(pin.wrapHistory ?? {}),
    };
    expectedHistory[String(pin.minKeyVersion)] = pin.effectiveWrapSha256;
    for (const [kv, expectedSha] of Object.entries(expectedHistory)) {
      const version = Number(kv);
      let actualSha: string | undefined;
      if (version === 1) {
        actualSha = await effectiveWrapSha256(
          st.vaultId,
          1,
          st.genesis.crypto,
          st.genesis.recoveryWrap
        );
      } else {
        const row = st.entries.find((e) => e.keyVersion === version);
        if (row)
          actualSha = await effectiveWrapSha256(
            st.vaultId,
            row.keyVersion,
            row.crypto,
            row.recoveryWrap
          );
      }
      if (actualSha !== expectedSha)
        throw new Error(
          `已钉扎历史密钥记录（keyVersion=${version}）在远端日志中缺失或被替换（疑似重写日志/分叉），拒绝推进`
        );
    }
  }
  return pin;
}

async function advancePin(state: StateStore, st: V2Effective) {
  const pin = (await assertPinCompatible(state, st)) ?? null;
  let wrapHistory: Record<string, string> | undefined;
  if (st.updateMode === "oss-append-log") {
    wrapHistory = {
      ...(pin?.wrapHistory ?? {}),
      "1": await effectiveWrapSha256(
        st.vaultId,
        1,
        st.genesis.crypto,
        st.genesis.recoveryWrap
      ),
    };
    for (const row of st.entries)
      wrapHistory[String(row.keyVersion)] = await effectiveWrapSha256(
        st.vaultId,
        row.keyVersion,
        row.crypto,
        row.recoveryWrap
      );
  }
  await state.commitV2Pin({
    vaultId: st.vaultId,
    genesisSha256: st.genesisSha256,
    keyVersion: st.keyVersion,
    effectiveWrapSha256: st.effectiveWrapSha256,
    ...(wrapHistory ? { wrapHistory } : {}),
    expectedPrior: pin,
  });
}

async function finalizeUnlock(
  state: StateStore,
  st: V2Effective,
  sk: ParsedSecretKey,
  keys: { contentKey: CryptoKey; metaKey: CryptoKey },
  authKey: CryptoKey,
  signal?: AbortSignal
): Promise<V2UnlockResult> {
  await advancePin(state, st);
  checkAbort(signal);
  await state.setV2SecretKey(sk.encoded, {
    vaultId: st.vaultId,
    genesisSha256: st.genesisSha256,
  });
  checkAbort(signal);
  await state.setV2AuthKey(authKey);
  checkAbort(signal);
  await state.setProtocolVersion(2);
  const draft = await state.getV2InitDraft();
  if (draft?.vaultId === st.vaultId) {
    checkAbort(signal);
    await state.clearV2InitDraft();
  }
  return {
    session: {
      vaultId: st.vaultId,
      keys: { contentKey: keys.contentKey, metaKey: keys.metaKey },
      protocolVersion: 2,
      authKey,
      keyVersion: st.keyVersion,
    },
    effective: st,
  };
}

export async function resolveV2SecretKeyText(
  state: StateStore,
  vaultId: string,
  genesisSha256: string,
  explicit?: string
): Promise<string> {
  if (explicit?.trim()) return explicit;
  const stored = await state.getV2SecretKey({ vaultId, genesisSha256 });
  if (stored) return stored;
  const draft = await state.getV2InitDraft();
  if (
    draft &&
    draft.vaultId === vaultId &&
    (await sha256(utf8(draft.genesisJson))) === genesisSha256
  )
    return draft.secretKeyEncoded;
  throw new Error("需要输入本仓库的 Secret Key（WGN1-…）才能解锁");
}

export async function unlockVaultV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  secretKeyText?: string;
  signal?: AbortSignal;
}): Promise<V2UnlockResult> {
  const { remote, state, signal } = args;
  checkAbort(signal);
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端不存在 v2 创世对象（vault-v2.json）");
  await assertPinCompatible(state, st);
  const skText = await resolveV2SecretKeyText(
    state,
    st.vaultId,
    st.genesisSha256,
    args.secretKeyText
  );
  const sk = await parseSecretKey(skText);
  return withUnlockedMasterV2(
    {
      password: args.password,
      secretKeyRaw: sk.raw,
      crypto: st.crypto,
      vaultId: st.vaultId,
      keyVersion: st.keyVersion,
    },
    async (_master, keys, authKey) => {
      await verifyKeyCheckValue(
        keys.metaKey,
        st.vaultId,
        st.genesis.crypto.keyCheck
      );
      await verifyV2StateMacs(authKey, st);
      checkAbort(signal);
      return finalizeUnlock(state, st, sk, keys, authKey, signal);
    }
  );
}

export async function verifyAndPinV2WithCachedKeys(args: {
  state: StateStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  st: V2Effective;
  signal?: AbortSignal;
}): Promise<V2Effective> {
  const { state, keys, st, signal } = args;
  checkAbort(signal);
  const authKey = await state.getV2AuthKey();
  if (!authKey) throw new Error("本地缺少 v2 记录认证密钥，请锁定后重新解锁");
  await verifyV2StateMacs(authKey, st);
  await verifyKeyCheckValue(keys.metaKey, st.vaultId, st.crypto.keyCheck);
  checkAbort(signal);
  await advancePin(state, st);
  return st;
}

export async function verifyV2WithCachedKeys(args: {
  remote: RemoteStore;
  state: StateStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  signal?: AbortSignal;
}): Promise<V2Effective> {
  const { remote, signal } = args;
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端缺失 v2 创世对象，拒绝降级为 v1 并暂停同步");
  return verifyAndPinV2WithCachedKeys({ ...args, st });
}

export async function prepareVaultV2Draft(args: {
  state: StateStore;
  password: string;
  deviceId?: string;
  secretKeyRaw?: Bytes;
  recoveryKeyRaw?: Bytes | null;
  iterations?: number;
  updateMode?: "oss-append-log" | "if-match-object";
  targetKey?: string;
}): Promise<{
  draft: Parameters<StateStore["setV2InitDraft"]>[0];
  genesis: VaultV2Genesis;
  reused: boolean;
}> {
  const { state } = args;
  if (!args.password) throw new Error("请输入口令");
  const updateMode = args.updateMode ?? "if-match-object";
  const existingDraft = await state.getV2InitDraft();
  if (existingDraft) {
    if (
      existingDraft.targetKey &&
      args.targetKey &&
      existingDraft.targetKey !== args.targetKey
    )
      throw new Error(
        "存在绑定其他远端目标的未确认 2SKD 创世草稿，已保留原草稿不覆盖；请先切回原目标确认该创世结果"
      );
    const existingGenesis = parse(
      VaultV2Genesis,
      JSON.parse(existingDraft.genesisJson)
    );
    if (existingGenesis.updateMode !== updateMode)
      throw new Error(
        "存在更新模式不同的未确认 2SKD 创世草稿，已拒绝覆盖原 Secret Key"
      );
    try {
      const existingSk = await parseSecretKey(existingDraft.secretKeyEncoded);
      await withUnlockedMasterV2(
        {
          password: args.password,
          secretKeyRaw: existingSk.raw,
          crypto: existingGenesis.crypto,
          vaultId: existingGenesis.vaultId,
          keyVersion: 1,
        },
        async (_m, keys) => {
          await verifyKeyCheckValue(
            keys.metaKey,
            existingGenesis.vaultId,
            existingGenesis.crypto.keyCheck
          );
        }
      );
    } catch {
      throw new Error(
        "存在未确认的创世草稿且口令与草稿不符，已拒绝覆盖重抽 Secret Key；请先用原口令重试以确认同一创世结果"
      );
    }
    return { draft: existingDraft, genesis: existingGenesis, reused: true };
  }
  const skRaw = args.secretKeyRaw ?? random(16);
  const skEncoded = await formatSecretKey(skRaw);
  const recoveryRaw =
    args.recoveryKeyRaw === undefined ? random(32) : args.recoveryKeyRaw;
  const recoveryEncoded = recoveryRaw
    ? await formatRecoveryKey(recoveryRaw)
    : null;
  const master = random(32);
  try {
    const vaultId = randomUUID();
    const cryptoWrap = await buildKeyWrapV2({
      password: args.password,
      secretKeyRaw: skRaw,
      master,
      vaultId,
      keyVersion: 1,
      ...(args.iterations !== undefined ? { iterations: args.iterations } : {}),
    });
    const recoveryWrap = recoveryRaw
      ? await buildRecoveryWrapV2({
          recoveryKeyRaw: recoveryRaw,
          master,
          vaultId,
          recoveryVersion: 1,
        })
      : null;
    const authKey = await deriveV2AuthKey(master);
    const base = {
      formatVersion: 2 as const,
      updateMode,
      vaultId,
      keyVersion: 1 as const,
      crypto: cryptoWrap,
      recoveryWrap,
      createdAtMs: Date.now(),
      createdByDeviceId: args.deviceId ?? randomUUID(),
    };
    const genesisMac = await computeGenesisMac(authKey, base);
    const genesis = parse(VaultV2Genesis, { ...base, genesisMac });
    const genesisJson = JSON.stringify(genesis);
    const draft = {
      vaultId,
      genesisJson,
      secretKeyEncoded: skEncoded,
      recoveryKeyEncoded: recoveryEncoded,
      ...(args.targetKey !== undefined ? { targetKey: args.targetKey } : {}),
    };
    await state.setV2InitDraft(draft);
    return { draft, genesis, reused: false };
  } finally {
    master.fill(0);
  }
}

async function assertOssGenesisVersioningDisabled(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<void> {
  if (typeof remote.bucketVersioning !== "function")
    throw new Error(
      "当前适配器不支持查询 OSS 桶版本控制，无法保证创世防覆盖，拒绝新建 v2 创世"
    );
  const v = await remote.bucketVersioning(signal);
  checkAbort(signal);
  if (v !== "disabled")
    throw new Error(
      `新建 v2 创世要求 OSS 桶版本控制明确为未开启（disabled），当前为 ${v}；enabled/suspended/unknown 一律拒绝`
    );
}

export async function commitPreparedVaultV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  signal?: AbortSignal;
}): Promise<V2UnlockResult> {
  const { remote, state, signal } = args;
  checkAbort(signal);
  const draft = await state.getV2InitDraft();
  if (!draft) throw new Error("缺少待初始化的 v2 创世草稿，请重新发起创建");
  const genesis = parse(VaultV2Genesis, JSON.parse(draft.genesisJson));
  const updateMode = genesis.updateMode;
  if (updateMode === "oss-append-log") {
    if (
      remote.supportsAppendObject !== true ||
      typeof remote.appendObject !== "function"
    )
      throw new Error("当前存储适配器不支持 OSS 追加模式，无法创建该 v2 仓库");
  } else if (
    remote.supportsPutIfMatch !== true ||
    remote.supportsAppendObject === true
  ) {
    throw new Error(
      "当前存储不支持原子条件写（If-Match），v2 密钥仓库只允许只读连接，拒绝创建"
    );
  }
  if (remote.supportsAppendObject === true && updateMode !== "oss-append-log")
    throw new Error("OSS 后端必须使用 oss-append-log 模式创建 v2 仓库");

  const rawGenesis = utf8(draft.genesisJson) as Bytes;
  const expectedGenesisSha = await sha256(rawGenesis);
  const existing = await readGenesisObject(remote, signal);
  if (existing) {
    if (existing.genesisSha256 !== expectedGenesisSha) {
      await state.clearV2InitDraft();
      throw new Error(
        "目标前缀已被其他仓库初始化，请改用新前缀或作为新设备接入"
      );
    }
    return finishCommittedGenesis(
      remote,
      state,
      draft,
      genesis,
      args.password,
      signal
    );
  }
  if (await hasV1Genesis(remote, signal))
    throw new Error(
      "目标前缀已存在 v1 vault.json，拒绝混合创建 v2（v1/v2 不可混用同一前缀）"
    );
  if ((await remote.list("wugan/", { signal, maxKeys: 1 })).length) {
    throw new Error("目标前缀下已存在同步数据，拒绝在非空目录初始化 v2 仓库");
  }
  if (updateMode === "oss-append-log" || remote.supportsAppendObject === true)
    await assertOssGenesisVersioningDisabled(remote, signal);

  try {
    await remote.put(
      vaultV2GenesisPath,
      rawGenesis.buffer as ArrayBuffer,
      "application/json",
      { signal, createOnly: true }
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isUnsupportedConditionalWrite(err))
      throw new Error("存储服务不支持原子创建保护，已拒绝初始化 v2 仓库");
    let after: Awaited<ReturnType<typeof readGenesisObject>> = null;
    try {
      after = await readGenesisObject(remote, signal);
    } catch {}
    if (after) {
      if (after.genesisSha256 === expectedGenesisSha)
        return finishCommittedGenesis(
          remote,
          state,
          draft,
          genesis,
          args.password,
          signal
        );
      await state.clearV2InitDraft();
      throw new Error(
        "并发创世冲突：目标前缀已由其他设备创建，请使用该仓库的口令与 Secret Key 接入"
      );
    }
    if (isConditionalConflict(err)) {
      throw new Error(
        "创世写入冲突但未回读到创世对象，请稍后重试同一恢复卡材料"
      );
    }
    throw new Error(
      "创世请求超时或结果未知：请保留恢复卡材料，稍后重试以确认同一创世对象是否已生效（不会更换 Secret Key）"
    );
  }
  return finishCommittedGenesis(
    remote,
    state,
    draft,
    genesis,
    args.password,
    signal
  );
}

async function finishCommittedGenesis(
  remote: RemoteStore,
  state: StateStore,
  draft: { secretKeyEncoded: string; recoveryKeyEncoded: string | null },
  expectedGenesis: VaultV2Genesis,
  password: string,
  signal?: AbortSignal
): Promise<V2UnlockResult> {
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("创世写入后未回读到 v2 创世对象");
  const expectedSha = await sha256(utf8(JSON.stringify(expectedGenesis)));
  if (st.genesisSha256 !== expectedSha)
    throw new Error("回读到的创世指纹与本地草稿不一致，已停止自动绑定");
  const sk = await parseSecretKey(draft.secretKeyEncoded);
  return withUnlockedMasterV2(
    {
      password,
      secretKeyRaw: sk.raw,
      crypto: st.crypto,
      vaultId: st.vaultId,
      keyVersion: 1,
    },
    async (_m, keys, authKey) => {
      await verifyGenesisMac(authKey, st.genesis);
      await verifyKeyCheckValue(
        keys.metaKey,
        st.vaultId,
        st.genesis.crypto.keyCheck
      );
      const out = await finalizeUnlock(state, st, sk, keys, authKey, signal);
      await state.clearV2InitDraft();
      return out;
    }
  );
}

type BuildEntryInput = {
  vaultId: string;
  keyVersion: number;
  crypto: KeyWrapV2Crypto;
  recoveryWrap: RecoveryWrapV2 | null;
  updatedByDeviceId?: string;
  fallbackDeviceId: string;
};

async function makeSignedEntry(
  authKey: CryptoKey,
  st: V2Effective,
  input: BuildEntryInput
): Promise<KeyWrapV2Entry> {
  const fields = {
    vaultId: input.vaultId,
    keyVersion: input.keyVersion,
    crypto: input.crypto,
    recoveryWrap: input.recoveryWrap,
    opId: randomUUID(),
    updatedAtMs: Date.now(),
    updatedByDeviceId: input.updatedByDeviceId ?? input.fallbackDeviceId,
  };
  const mac = await computeEntryMac(authKey, st.genesisSha256, fields);
  return parse(KeyWrapV2Entry, { v: 1, ...fields, mac });
}

export function assertWrapLogAppendCapacity(
  currentPosition: number,
  currentRows: number,
  lineBytes: number
): void {
  if (lineBytes <= 0 || lineBytes > MAX_WRAP_LINE_BYTES)
    throw new Error(
      `单条密钥日志行超出 ${MAX_WRAP_LINE_BYTES} 字节上限，拒绝追加（原仓库保持可读）`
    );
  if (currentRows + 1 > MAX_WRAP_LOG_ROWS)
    throw new Error(
      `v2 密钥日志已达 ${MAX_WRAP_LOG_ROWS} 行上限，拒绝继续追加；原仓库保持可读，请按文档迁移到新仓库`
    );
  if (currentPosition + lineBytes > MAX_WRAP_LOG_BYTES)
    throw new Error(
      "v2 密钥日志追加后将超出 4 MiB 容量上限，拒绝继续追加；原仓库保持可读，请按文档迁移到新仓库"
    );
}

export type V2OssWriteAuth = {
  targetKey: string;
  allowUnknown: boolean;
};

async function commitV2EntryUpdate(args: {
  remote: RemoteStore;
  state: StateStore;
  st: V2Effective;
  entry: KeyWrapV2Entry;
  authKey: CryptoKey;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { remote, state, st, entry, authKey, signal } = args;
  await assertPinCompatible(state, st);
  checkAbort(signal);
  const newWrapSha = await effectiveWrapSha256(
    st.vaultId,
    entry.keyVersion,
    entry.crypto,
    entry.recoveryWrap
  );
  const readAuth = async (): Promise<V2Effective | null> => {
    const next = await readEffectiveV2(remote, signal);
    if (next) await verifyV2StateMacs(authKey, next);
    return next;
  };
  const matches = (p: V2Effective) =>
    p.keyVersion === entry.keyVersion &&
    p.opId === entry.opId &&
    p.effectiveWrapSha256 === newWrapSha;

  if (st.updateMode === "oss-append-log") {
    if (
      remote.supportsAppendObject !== true ||
      typeof remote.appendObject !== "function"
    )
      throw new Error("缺少 AppendObject 写能力，拒绝写入 v2 密钥日志");
    let versioning: BucketVersioning = "unknown";
    if (typeof remote.bucketVersioning === "function") {
      try {
        versioning = (await remote.bucketVersioning(signal)) ?? "unknown";
      } catch (err) {
        if (
          signal?.aborted ||
          (err as { name?: string })?.name === "AbortError"
        )
          checkAbort(signal);
        versioning = "unknown";
      }
    }
    if (versioning === "enabled" || versioning === "suspended")
      throw new Error(
        `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，当前仓库为只读，拒绝写入密钥日志`
      );
    if (
      versioning === "unknown" &&
      !(
        args.expectedTargetKey &&
        args.ossWriteAuth?.targetKey &&
        args.ossWriteAuth.allowUnknown === true &&
        args.ossWriteAuth.targetKey === args.expectedTargetKey
      )
    )
      throw new Error(
        "无法核实 OSS 桶版本控制状态（unknown），且当前目标未提供匹配的明确风险授权，拒绝写入密钥日志"
      );
    const body = utf8(`${JSON.stringify(entry)}\n`);
    assertWrapLogAppendCapacity(
      st.position,
      st.entries.length,
      body.byteLength
    );
    try {
      await remote.appendObject(
        keyWrapV2LogPath,
        st.position,
        body,
        "application/octet-stream",
        { signal }
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      if (
        err instanceof RemoteError &&
        (err.code === "ObjectNotAppendable" || err.code === "FileAlreadyExists")
      )
        throw new Error(
          "v2 密钥日志对象不可追加（可能被外部覆盖），已停止改密"
        );
      const conflict = isAppendPositionConflict(err);
      if (!conflict && !ambiguousWriteError(err)) throw err;
      let probed: V2Effective | null;
      try {
        probed = await readAuth();
      } catch (probeErr) {
        if (signal?.aborted) checkAbort(signal);
        if (probeErr instanceof V2LogCorruptError)
          throw new Error(
            "v2 密钥日志出现残尾或损坏且 OSS 追加对象不支持截断，无法原地修复：已 fail-closed 停止写入，请按文档用本地明文在新前缀/新桶重建新主密钥仓库"
          );
        if (conflict) throw concurrentUpdateError();
        throw unknownUpdateState();
      }
      if (probed && matches(probed)) {
        await advancePin(state, probed);
        return;
      }
      if (conflict) throw concurrentUpdateError();
      if (!probed) throw unknownUpdateState();
      if (probed.keyVersion > st.keyVersion) throw concurrentUpdateError();
      if (probed.keyVersion === st.keyVersion && probed.opId === st.opId)
        throw unchangedUncertainUpdateState();
      throw unknownUpdateState();
    }
    let confirmed: V2Effective | null;
    try {
      confirmed = await readAuth();
    } catch (err) {
      if (err instanceof V2LogCorruptError) throw err;
      throw unknownUpdateState();
    }
    if (!confirmed || !matches(confirmed)) throw unknownUpdateState();
    await advancePin(state, confirmed);
    return;
  }

  if (remote.supportsPutIfMatch !== true)
    throw new Error(
      "当前存储不支持条件写（If-Match），v2 密钥仓库为只读，拒绝无条件覆盖密钥元数据"
    );
  const putOptions = st.etag ? { ifMatch: st.etag } : { createOnly: true };
  const payload = utf8(JSON.stringify(entry)).buffer as ArrayBuffer;
  try {
    await remote.put(keyWrapV2ObjectPath, payload, "application/json", {
      signal,
      ...putOptions,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (isConditionalConflict(err)) throw concurrentUpdateError();
    if (isUnsupportedConditionalWrite(err))
      throw new Error(
        "存储服务不支持原子条件写，已拒绝写入 v2 密钥更新（v2 仅允许只读）"
      );
    if (!ambiguousWriteError(err)) throw err;
    let probed: V2Effective | null;
    try {
      probed = await readAuth();
    } catch {
      throw unknownUpdateState();
    }
    if (probed && matches(probed)) {
      await advancePin(state, probed);
      return;
    }
    if (probed && probed.keyVersion > st.keyVersion)
      throw concurrentUpdateError();
    throw unchangedUncertainUpdateState();
  }
  let confirmed: V2Effective | null;
  try {
    confirmed = await readAuth();
  } catch {
    throw unknownUpdateState();
  }
  if (!confirmed || !matches(confirmed)) throw unknownUpdateState();
  await advancePin(state, confirmed);
}

async function verifyCurrentStateInside(
  keys: { metaKey: CryptoKey },
  authKey: CryptoKey,
  st: V2Effective
) {
  await verifyKeyCheckValue(
    keys.metaKey,
    st.vaultId,
    st.genesis.crypto.keyCheck
  );
  await verifyV2StateMacs(authKey, st);
}

export async function changeVaultPasswordV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  newPassword: string;
  secretKeyText?: string;
  updatedByDeviceId?: string;
  expectedVaultId?: string;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<VaultSession & { protocolVersion: 2 }> {
  const { remote, state, signal } = args;
  if (!args.newPassword) throw new Error("新口令不能为空");
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端不存在 v2 创世对象");
  if (args.expectedVaultId && st.vaultId !== args.expectedVaultId)
    throw new Error("远端仓库标识与当前绑定不一致，拒绝改密写入");
  await assertPinCompatible(state, st);
  const skText = await resolveV2SecretKeyText(
    state,
    st.vaultId,
    st.genesisSha256,
    args.secretKeyText
  );
  const sk = await parseSecretKey(skText);
  return withUnlockedMasterV2(
    {
      password: args.password,
      secretKeyRaw: sk.raw,
      crypto: st.crypto,
      vaultId: st.vaultId,
      keyVersion: st.keyVersion,
    },
    async (master, keys, authKey) => {
      await verifyCurrentStateInside(keys, authKey, st);
      checkAbort(signal);
      const nextCrypto = await buildKeyWrapV2({
        password: args.newPassword,
        secretKeyRaw: sk.raw,
        master,
        vaultId: st.vaultId,
        keyVersion: st.keyVersion + 1,
      });
      const entry = await makeSignedEntry(authKey, st, {
        vaultId: st.vaultId,
        keyVersion: st.keyVersion + 1,
        crypto: nextCrypto,
        recoveryWrap: st.recoveryWrap,
        updatedByDeviceId: args.updatedByDeviceId,
        fallbackDeviceId: st.genesis.createdByDeviceId,
      });
      await commitV2EntryUpdate({
        remote,
        state,
        st,
        entry,
        authKey,
        signal,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
      });
      await state.setV2AuthKey(authKey);
      return {
        vaultId: st.vaultId,
        keys: { contentKey: keys.contentKey, metaKey: keys.metaKey },
        protocolVersion: 2,
        authKey,
        keyVersion: entry.keyVersion,
      };
    }
  );
}

export async function rotateRecoveryKeyV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  secretKeyText?: string;
  newRecoveryKeyRaw?: Bytes;
  updatedByDeviceId?: string;
  expectedVaultId?: string;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<{ recoveryKeyEncoded: string }> {
  const { remote, state, signal } = args;
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端不存在 v2 创世对象");
  if (args.expectedVaultId && st.vaultId !== args.expectedVaultId)
    throw new Error("远端仓库标识与当前绑定不一致，拒绝轮换恢复密钥");
  await assertPinCompatible(state, st);
  const skText = await resolveV2SecretKeyText(
    state,
    st.vaultId,
    st.genesisSha256,
    args.secretKeyText
  );
  const sk = await parseSecretKey(skText);
  const nextRaw = args.newRecoveryKeyRaw ?? random(32);
  return withUnlockedMasterV2(
    {
      password: args.password,
      secretKeyRaw: sk.raw,
      crypto: st.crypto,
      vaultId: st.vaultId,
      keyVersion: st.keyVersion,
    },
    async (master, keys, authKey) => {
      await verifyCurrentStateInside(keys, authKey, st);
      checkAbort(signal);
      const nextKeyVersion = st.keyVersion + 1;
      const nextCrypto = await buildKeyWrapV2({
        password: args.password,
        secretKeyRaw: sk.raw,
        master,
        vaultId: st.vaultId,
        keyVersion: nextKeyVersion,
      });
      const nextRecWrap = await buildRecoveryWrapV2({
        recoveryKeyRaw: nextRaw,
        master,
        vaultId: st.vaultId,
        recoveryVersion: (st.recoveryWrap?.recoveryVersion ?? 1) + 1,
      });
      const entry = await makeSignedEntry(authKey, st, {
        vaultId: st.vaultId,
        keyVersion: nextKeyVersion,
        crypto: nextCrypto,
        recoveryWrap: nextRecWrap,
        updatedByDeviceId: args.updatedByDeviceId,
        fallbackDeviceId: st.genesis.createdByDeviceId,
      });
      await commitV2EntryUpdate({
        remote,
        state,
        st,
        entry,
        authKey,
        signal,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
      });
      return { recoveryKeyEncoded: await formatRecoveryKey(nextRaw) };
    }
  );
}

export async function recoverPasswordV2(args: {
  remote: RemoteStore;
  state: StateStore;
  recoveryKeyText: string;
  newPassword: string;
  secretKeyText?: string;
  updatedByDeviceId?: string;
  expectedVaultId?: string;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<V2UnlockResult> {
  const { remote, state, signal } = args;
  if (!args.newPassword) throw new Error("新口令不能为空");
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端不存在 v2 创世对象");
  if (!st.recoveryWrap) throw new Error("该 v2 仓库未配置恢复密钥信封");
  if (args.expectedVaultId && st.vaultId !== args.expectedVaultId)
    throw new Error("远端仓库标识与当前绑定不一致，拒绝口令恢复写入");
  await assertPinCompatible(state, st);
  const rk = await parseRecoveryKey(args.recoveryKeyText);
  const skText = await resolveV2SecretKeyText(
    state,
    st.vaultId,
    st.genesisSha256,
    args.secretKeyText
  );
  const sk = await parseSecretKey(skText);
  return withRecoveryMasterV2(
    {
      recoveryKeyRaw: rk.raw,
      recoveryWrap: st.recoveryWrap,
      vaultId: st.vaultId,
    },
    async (master, keys, authKey) => {
      await verifyCurrentStateInside(keys, authKey, st);
      if (sk.id !== st.crypto.secretKeyId)
        throw new Error(
          "Secret Key 与该仓库当前记录不一致，拒绝借恢复流程静默更换 Secret Key"
        );
      checkAbort(signal);
      const nextKeyVersion = st.keyVersion + 1;
      const nextCrypto = await buildKeyWrapV2({
        password: args.newPassword,
        secretKeyRaw: sk.raw,
        master,
        vaultId: st.vaultId,
        keyVersion: nextKeyVersion,
      });
      const entry = await makeSignedEntry(authKey, st, {
        vaultId: st.vaultId,
        keyVersion: nextKeyVersion,
        crypto: nextCrypto,
        recoveryWrap: st.recoveryWrap,
        updatedByDeviceId: args.updatedByDeviceId,
        fallbackDeviceId: st.genesis.createdByDeviceId,
      });
      await commitV2EntryUpdate({
        remote,
        state,
        st,
        entry,
        authKey,
        signal,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
      });
      return finalizeUnlock(
        state,
        {
          ...st,
          keyVersion: nextKeyVersion,
          crypto: nextCrypto,
          opId: entry.opId,
          entries: [...st.entries, entry],
          effectiveWrapSha256: await effectiveWrapSha256(
            st.vaultId,
            nextKeyVersion,
            nextCrypto,
            st.recoveryWrap
          ),
        },
        sk,
        keys,
        authKey,
        signal
      );
    }
  );
}
