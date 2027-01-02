import { parse } from "valibot";
import { VaultMeta } from "../core/schema";
import {
  type EpochRecoveryCard,
  EpochRecoveryCard as EpochRecoveryCardSchema,
  EpochRootRecord,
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
import { withVaultMaster } from "../crypto/keys";
import {
  formatRecoveryKey,
  formatSecretKey,
  type ParsedSecretKey,
  parseRecoveryKey,
  parseSecretKey,
} from "../crypto/secret-key";
import {
  advanceWrapChain,
  buildKeyWrapV2,
  buildRecoveryWrapV2,
  computeEntryMac,
  computeEntryMacV2,
  computeEntryPrevMacV2,
  computeGenesisMac,
  deriveV2AuthKey,
  type EntryMacV2Fields,
  effectiveWrapSha256,
  verifyEntryMac,
  verifyEntryMacV2,
  verifyEntryPrevMacV2,
  verifyGenesisMac,
  verifyKeyCheckValue,
  withRecoveryMasterV2,
  withUnlockedMasterV2,
  wrapChainOriginHex,
} from "../crypto/two-secret";
import {
  EPOCH_LOCAL_SOURCE_META_KEY,
  isEpochLocalSource,
  type StateStore,
  type V2VaultPin,
} from "../local/state-store";
import {
  bucketVersioningFailureMessage,
  checkAbort,
  isAppendPositionConflict,
  isStrongEtag,
  probeRemoteBucketVersioning,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import { AdmissionCorruptError, EpochFrozenError } from "./admission";
import {
  matchIntentBinding,
  readAdmission,
  readRetiredAdmission,
  verifyEpochRotateAdmissionBinding,
} from "./admission-io";
import { EPOCH_JOIN_MARKER_META_KEY } from "./epoch-join-guard";
import { admissionKeyFor, rootRecordKeyFor } from "./epoch-ns";
import { assertFreezeProof, verifyRootAuthTag } from "./epoch-root";
import type { VaultSession } from "./vault";
import { readEffectiveVaultMeta } from "./vault";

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
  epoch?: number;
  epochId?: string;
  rootRecordKey?: string;
  rootRecordSha256?: string;
  epochStartKeyVersion?: number;
  epochStartMac?: string;
  chainHistory?: Record<string, string>;
  hasMacV2?: boolean;
  wrapLineSpans?: { offset: number; byteLength: number }[];
  rawWrapLogBytes?: Bytes;
};

export function v2EffectiveEpoch(st: V2Effective): number {
  return st.epoch ?? 1;
}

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

// 14. Per-RemoteStore volatile cache for immutable genesis and strong-ETag incremental key-wrap-v2.ndjson.
// Never caches cross-cycle `verified` booleans (docs/design.md §15.7/§16.2).
type V2GenesisCacheEntry = {
  genesis: VaultV2Genesis;
  bytes: Bytes;
  genesisSha256: string;
  etag: string;
};
type WrapLogCacheEntry = {
  raw: Bytes;
  etag: string;
};
const genesisCache = new WeakMap<RemoteStore, V2GenesisCacheEntry>();
const wrapLogCache = new WeakMap<RemoteStore, WrapLogCacheEntry>();

export function clearV2ReadCache(remote?: RemoteStore): void {
  if (remote) {
    genesisCache.delete(remote);
    wrapLogCache.delete(remote);
  }
}

async function readGenesisObject(
  remote: RemoteStore,
  signal?: AbortSignal,
  useCache = false
) {
  if (useCache) {
    const hit = genesisCache.get(remote);
    if (hit && isStrongEtag(hit.etag)) {
      const head = await remote.head(vaultV2GenesisPath, signal);
      if (!head) {
        genesisCache.delete(remote);
        return null;
      }
      if (isStrongEtag(head.etag) && head.etag === hit.etag) {
        return hit;
      }
      genesisCache.delete(remote);
    }
  }
  const obj = await remote.get(vaultV2GenesisPath, { signal });
  if (!obj) {
    genesisCache.delete(remote);
    return null;
  }
  const bytes = new Uint8Array(obj.body) as Bytes;
  if (!bytes.byteLength || bytes.byteLength > MAX_GENESIS_BYTES)
    throw new Error("v2 创世对象大小异常");
  let genesis: VaultV2Genesis;
  try {
    genesis = parse(VaultV2Genesis, JSON.parse(decode(bytes)));
  } catch {
    genesisCache.delete(remote);
    throw new Error("v2 创世对象 schema 无效");
  }
  const entry: V2GenesisCacheEntry = {
    genesis,
    bytes,
    genesisSha256: await sha256(bytes),
    etag: obj.etag ?? "",
  };
  if (useCache && isStrongEtag(entry.etag)) {
    genesisCache.set(remote, entry);
  } else if (!isStrongEtag(entry.etag)) {
    genesisCache.delete(remote);
  }
  return entry;
}

async function readWrapLogConditional(
  remote: RemoteStore,
  signal?: AbortSignal,
  useCache = false
): Promise<{ raw: Bytes; etag?: string; fromCache?: boolean } | null> {
  const cached = useCache ? wrapLogCache.get(remote) : undefined;
  if (
    cached &&
    isStrongEtag(cached.etag) &&
    typeof remote.getRange === "function"
  ) {
    try {
      // Request from byte 0 with If-None-Match: only a matching 304 reuses cached bytes.
      // Any partial 206 (rangeStart !== 0) cannot prove old prefix continuity and fails closed to full GET.
      const range = await remote.getRange(keyWrapV2LogPath, 0, {
        signal,
        ifNoneMatch: cached.etag,
      });
      if (range?.status === 304 && range.etag === cached.etag) {
        return { raw: cached.raw, etag: cached.etag, fromCache: true };
      }
      if (
        range &&
        (range.status === 200 ||
          (range.status === 206 &&
            range.rangeStart === 0 &&
            range.totalSize !== undefined &&
            range.rangeEnd + 1 === range.totalSize &&
            range.bytes.byteLength === range.totalSize)) &&
        range.bytes.byteLength <= MAX_WRAP_LOG_BYTES
      ) {
        wrapLogCache.delete(remote);
        return { raw: new Uint8Array(range.bytes) as Bytes, etag: range.etag };
      }
      // Weak ETag, partial range, regression, or unexpected status: fail closed to full GET.
      wrapLogCache.delete(remote);
    } catch {
      checkAbort(signal);
      wrapLogCache.delete(remote);
    }
  }
  const log = await remote.get(keyWrapV2LogPath, { signal });
  if (!log) {
    wrapLogCache.delete(remote);
    return null;
  }
  return { raw: new Uint8Array(log.body) as Bytes, etag: log.etag };
}

export async function hasV1Genesis(remote: RemoteStore, signal?: AbortSignal) {
  return (await remote.get(vaultV1GenesisPath, { signal })) !== null;
}

export async function hasV2Genesis(remote: RemoteStore, signal?: AbortSignal) {
  return (await remote.head(vaultV2GenesisPath, signal)) !== null;
}

export async function readEffectiveV2(
  remote: RemoteStore,
  signal?: AbortSignal,
  opts?: { useCache?: boolean }
): Promise<V2Effective | null> {
  const useCache = opts?.useCache === true;
  const g = await readGenesisObject(remote, signal, useCache);
  if (!g) return null;
  const { genesis, genesisSha256 } = g;
  if (genesis.updateMode === "oss-append-log") {
    const entries: KeyWrapV2Entry[] = [];
    const lineSpans: { offset: number; byteLength: number }[] = [];
    const chainHistory: Record<string, string> = {};
    let position = 0;
    let rawLog: Bytes | undefined;
    let chain = await wrapChainOriginHex();
    let macV2Started = false;
    let curEpoch = 1;
    let curEpochId: string | undefined;
    let lastRotate: KeyWrapV2Entry | undefined;
    const usedEpochIds = new Set<string>();
    const log = await readWrapLogConditional(remote, signal, useCache);
    try {
      if (log) {
        const raw = log.raw;
        rawLog = raw;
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
        let offset = 0;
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
          const lineBytes = utf8(line);
          const byteLength = lineBytes.byteLength + 1;
          lineSpans.push({ offset, byteLength });
          offset += byteLength;

          if (row.macV === 2) {
            macV2Started = true;
            if (
              !row.kind ||
              row.epoch === undefined ||
              !row.epochId ||
              !row.prevChainSha256
            )
              throw new V2LogCorruptError(
                "macV:2 行缺少 kind/epoch/epochId/prevChainSha256"
              );
            if (row.prevChainSha256 !== chain)
              throw new V2LogCorruptError(
                `v2 密钥日志第 ${row.keyVersion} 行 prevChainSha256 与滚动链不符`
              );
            if (row.kind === "rewrap") {
              if (
                row.prevMac !== undefined ||
                row.rootRecordKey !== undefined ||
                row.rootRecordSha256 !== undefined
              )
                throw new V2LogCorruptError(
                  "macV:2 rewrap 行禁止携带 prevMac/rootRecord 字段"
                );
              if (
                curEpochId === undefined ||
                row.epoch !== curEpoch ||
                row.epochId !== curEpochId
              )
                throw new V2LogCorruptError(
                  "macV:2 rewrap 的 epoch/epochId 必须等于当前已激活纪元"
                );
            } else if (row.kind === "epoch-rotate") {
              if (!row.prevMac || !row.rootRecordKey || !row.rootRecordSha256)
                throw new V2LogCorruptError(
                  "macV:2 epoch-rotate 行缺少 prevMac/rootRecord 绑定"
                );
              if (row.epoch !== curEpoch + 1 || row.epoch < 2)
                throw new V2LogCorruptError(
                  "epoch-rotate 的 epoch 必须严格 +1 且 >= 2"
                );
              if (usedEpochIds.has(row.epochId))
                throw new V2LogCorruptError("epochId 被重复使用");
              usedEpochIds.add(row.epochId);
              curEpoch = row.epoch;
              curEpochId = row.epochId;
              lastRotate = row;
            } else {
              throw new V2LogCorruptError("未知 macV:2 kind");
            }
          } else {
            if (macV2Started)
              throw new V2LogCorruptError(
                "首条 macV:2 行之后禁止再出现 macV:1 行"
              );
            if (
              row.kind !== undefined ||
              row.epoch !== undefined ||
              row.epochId !== undefined ||
              row.prevChainSha256 !== undefined ||
              row.prevMac !== undefined ||
              row.rootRecordKey !== undefined ||
              row.rootRecordSha256 !== undefined
            )
              throw new V2LogCorruptError("macV:1 行携带了仅限 macV:2 的字段");
          }
          const nextChain = await advanceWrapChain(chain, lineBytes);
          chainHistory[String(row.keyVersion)] = nextChain;
          chain = nextChain;
          entries.push(row);
        }
        position = raw.byteLength;
      }
      if (useCache && log && !log.fromCache && isStrongEtag(log.etag)) {
        wrapLogCache.set(remote, { raw: log.raw, etag: log.etag });
      }
    } catch (err) {
      wrapLogCache.delete(remote);
      throw err;
    }
    const last = entries[entries.length - 1];
    const keyVersion = last ? last.keyVersion : 1;
    const cryptoWrap = last ? last.crypto : genesis.crypto;
    const recoveryWrap = last ? last.recoveryWrap : genesis.recoveryWrap;
    const ep = curEpoch;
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
      epoch: ep,
      ...(curEpochId !== undefined ? { epochId: curEpochId } : {}),
      ...(ep >= 2 && lastRotate?.rootRecordKey
        ? { rootRecordKey: lastRotate.rootRecordKey }
        : {}),
      ...(ep >= 2 && lastRotate?.rootRecordSha256
        ? { rootRecordSha256: lastRotate.rootRecordSha256 }
        : {}),
      epochStartKeyVersion: lastRotate ? lastRotate.keyVersion : 1,
      epochStartMac: lastRotate ? lastRotate.mac : genesis.genesisMac,
      chainHistory,
      hasMacV2: macV2Started,
      wrapLineSpans: lineSpans,
      ...(rawLog ? { rawWrapLogBytes: rawLog } : {}),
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
  if (entry?.macV === 2)
    throw new V2LogCorruptError("if-match-object 模式不支持 macV:2 密钥记录");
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
    epoch: 1,
    epochStartKeyVersion: 1,
    epochStartMac: genesis.genesisMac,
    hasMacV2: false,
  };
}

export function v2RowMacFields(
  st: V2Effective,
  row: KeyWrapV2Entry
): EntryMacV2Fields {
  if (
    (row.kind !== "rewrap" && row.kind !== "epoch-rotate") ||
    row.epoch === undefined ||
    row.epochId === undefined ||
    row.prevChainSha256 === undefined
  )
    throw new V2LogCorruptError("macV:2 行缺少必需字段");
  return {
    vaultId: row.vaultId,
    keyVersion: row.keyVersion,
    crypto: row.crypto,
    recoveryWrap: row.recoveryWrap,
    opId: row.opId,
    updatedAtMs: row.updatedAtMs,
    updatedByDeviceId: row.updatedByDeviceId,
    kind: row.kind,
    epoch: row.epoch,
    epochId: row.epochId,
    genesisSha256: st.genesisSha256,
    prevChainSha256: row.prevChainSha256,
    ...(row.kind === "epoch-rotate"
      ? {
          rootRecordKey: row.rootRecordKey,
          rootRecordSha256: row.rootRecordSha256,
        }
      : {}),
  };
}

async function verifySegmentMacs(
  authKey: CryptoKey,
  st: V2Effective,
  epoch: number,
  oldAuthKey?: CryptoKey
): Promise<void> {
  if (epoch === 1) {
    await verifyGenesisMac(authKey, st.genesis);
    for (const row of st.entries) {
      if (row.macV === 2)
        throw new V2LogCorruptError("epoch 1 段内出现 macV:2 行");
      await verifyEntryMac(authKey, st.genesisSha256, row);
    }
    return;
  }
  let segStart = -1;
  for (let i = 0; i < st.entries.length; i++) {
    const r = st.entries[i];
    if (r.kind === "epoch-rotate" && r.epoch === epoch) segStart = i;
  }
  if (segStart < 0)
    throw new V2LogCorruptError("当前纪元的 epoch-rotate 起始行缺失");
  const rotateRow = st.entries[segStart];
  const prevMac = rotateRow.prevMac;
  if (!prevMac || rotateRow.macV !== 2)
    throw new V2LogCorruptError("epoch-rotate 行 prevMac/macV 非法");
  await verifyEntryMacV2(authKey, {
    ...v2RowMacFields(st, rotateRow),
    prevMac,
    mac: rotateRow.mac,
  });
  if (oldAuthKey) {
    await verifyEntryPrevMacV2(oldAuthKey, {
      ...v2RowMacFields(st, rotateRow),
      prevMac,
    });
    if (epoch === 2) {
      await verifyGenesisMac(oldAuthKey, st.genesis);
      for (let j = 0; j < segStart; j++) {
        const r = st.entries[j];
        if (r.macV !== 2) await verifyEntryMac(oldAuthKey, st.genesisSha256, r);
      }
    }
  }
  for (let j = segStart + 1; j < st.entries.length; j++) {
    const r = st.entries[j];
    if (r.macV !== 2 || r.kind !== "rewrap")
      throw new V2LogCorruptError("当前纪元段内包含非 rewrap 行");
    await verifyEntryMacV2(authKey, { ...v2RowMacFields(st, r), mac: r.mac });
  }
}

export async function verifyV2StateMacs(authKey: CryptoKey, st: V2Effective) {
  await verifySegmentMacs(authKey, st, v2EffectiveEpoch(st));
}

async function projectEffectivePrefix(
  st: V2Effective,
  keptEntries: KeyWrapV2Entry[]
): Promise<V2Effective> {
  const last = keptEntries[keptEntries.length - 1];
  const keyVersion = last ? last.keyVersion : 1;
  const cryptoWrap = last ? last.crypto : st.genesis.crypto;
  const recoveryWrap = last ? last.recoveryWrap : st.genesis.recoveryWrap;
  const keptSpans = st.wrapLineSpans?.slice(0, keptEntries.length);
  const lastSpan = keptSpans?.[keptSpans.length - 1];
  const position = lastSpan
    ? lastSpan.offset + lastSpan.byteLength
    : keptEntries.length
      ? st.position
      : 0;
  let curEpoch = 1;
  let curEpochId: string | undefined;
  let lastRotate: KeyWrapV2Entry | undefined;
  for (const r of keptEntries) {
    if (
      r.kind === "epoch-rotate" &&
      r.epoch !== undefined &&
      r.epochId !== undefined
    ) {
      curEpoch = r.epoch;
      curEpochId = r.epochId;
      lastRotate = r;
    }
  }
  const chainHistory: Record<string, string> = {};
  for (const [k, v] of Object.entries(st.chainHistory ?? {})) {
    if (Number(k) <= keyVersion) chainHistory[k] = v;
  }
  const out: V2Effective = {
    ...st,
    keyVersion,
    crypto: cryptoWrap,
    recoveryWrap,
    opId: last ? last.opId : null,
    position,
    entries: keptEntries,
    effectiveWrapSha256: await effectiveWrapSha256(
      st.vaultId,
      keyVersion,
      cryptoWrap,
      recoveryWrap
    ),
    epoch: curEpoch,
    epochStartKeyVersion: lastRotate ? lastRotate.keyVersion : 1,
    epochStartMac: lastRotate ? lastRotate.mac : st.genesis.genesisMac,
    chainHistory,
    ...(keptSpans ? { wrapLineSpans: keptSpans } : {}),
  };
  if (curEpochId !== undefined) out.epochId = curEpochId;
  else delete out.epochId;
  if (curEpoch >= 2 && lastRotate?.rootRecordKey)
    out.rootRecordKey = lastRotate.rootRecordKey;
  else delete out.rootRecordKey;
  if (curEpoch >= 2 && lastRotate?.rootRecordSha256)
    out.rootRecordSha256 = lastRotate.rootRecordSha256;
  else delete out.rootRecordSha256;
  return out;
}

async function readV1GenesisObject(remote: RemoteStore, signal?: AbortSignal) {
  const obj = await remote.get(vaultV1GenesisPath, { signal });
  if (!obj) return null;
  const bytes = new Uint8Array(obj.body) as Bytes;
  let meta: VaultMeta;
  try {
    meta = parse(VaultMeta, JSON.parse(decode(bytes)));
  } catch {
    throw new Error("v1 创世对象 schema 无效");
  }
  return { meta, bytes, v1VaultSha256: await sha256(bytes) };
}

export async function inspectMigratedV1Genesis(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<{ migrated: boolean; vaultId?: string }> {
  const g = await readGenesisObject(remote, signal);
  if (!g?.genesis.migratedFromV1) return { migrated: false };
  return { migrated: true, vaultId: g.genesis.vaultId };
}

export async function assertNoMixedGenesis(
  remote: RemoteStore,
  signal?: AbortSignal
) {
  const v1 = await remote.get(vaultV1GenesisPath, { signal });
  if (!v1) return;
  const v2 = await readGenesisObject(remote, signal);
  if (v2?.genesis.migratedFromV1) {
    const v1Bytes = new Uint8Array(v1.body) as Bytes;
    const v1Sha = await sha256(v1Bytes);
    if (v1Sha === v2.genesis.migratedFromV1.v1VaultSha256) {
      let v1Meta: VaultMeta | undefined;
      try {
        v1Meta = parse(VaultMeta, JSON.parse(decode(v1Bytes)));
      } catch {}
      if (v1Meta && v1Meta.vaultId === v2.genesis.vaultId) return;
    }
  }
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
  const stEpoch = v2EffectiveEpoch(st);
  const pinEpoch = pin.epoch ?? 1;
  if (stEpoch < pinEpoch)
    throw new Error("远端密钥纪元低于本地已钉扎纪元（疑似回退），已停止");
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
    for (const [kv, expectedChain] of Object.entries(pin.chainHistory ?? {})) {
      if (st.chainHistory?.[kv] !== expectedChain)
        throw new Error(
          `密钥日志滚动链哈希在 keyVersion=${kv} 处与本地已钉扎 chainHistory 不符`
        );
    }
  }
  if (stEpoch === pinEpoch) {
    if (
      (pin.epochId !== undefined || stEpoch >= 2) &&
      pin.epochId !== st.epochId
    )
      throw new Error("同一密钥纪元出现不同 epochId（疑似分叉），已停止");
    if (pin.epochStartMac !== undefined) {
      const eskv = pin.epochStartKeyVersion ?? 1;
      const actualStartMac =
        eskv === 1
          ? st.genesis.genesisMac
          : st.entries.find((e) => e.keyVersion === eskv)?.mac;
      if (actualStartMac !== pin.epochStartMac)
        throw new Error("同纪元起始记录 MAC 与本地已钉扎值不符，已停止");
    }
    if (
      pin.rootRecordSha256 !== undefined &&
      st.rootRecordSha256 !== pin.rootRecordSha256
    )
      throw new Error("同纪元 rootRecordSha256 与本地已钉扎值不符，已停止");
  }
  return pin;
}

async function advancePin(state: StateStore, st: V2Effective) {
  const pin = (await assertPinCompatible(state, st)) ?? null;
  let wrapHistory: Record<string, string> | undefined;
  let chainHistory: Record<string, string> | undefined;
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
    chainHistory = {
      ...(pin?.chainHistory ?? {}),
      ...(st.chainHistory ?? {}),
    };
  }
  await state.commitV2Pin({
    vaultId: st.vaultId,
    genesisSha256: st.genesisSha256,
    keyVersion: st.keyVersion,
    effectiveWrapSha256: st.effectiveWrapSha256,
    ...(wrapHistory ? { wrapHistory } : {}),
    epoch: v2EffectiveEpoch(st),
    ...(st.epochId !== undefined ? { epochId: st.epochId } : {}),
    epochStartKeyVersion: st.epochStartKeyVersion ?? 1,
    epochStartMac: st.epochStartMac ?? st.genesis.genesisMac,
    ...(st.rootRecordSha256 !== undefined
      ? { rootRecordSha256: st.rootRecordSha256 }
      : {}),
    ...(chainHistory ? { chainHistory } : {}),
    expectedPrior: pin,
  });
}

function sessionFromEffective(
  st: V2Effective,
  keys: { contentKey: CryptoKey; metaKey: CryptoKey },
  authKey: CryptoKey
): VaultSession & { protocolVersion: 2 } {
  return {
    vaultId: st.vaultId,
    keys: { contentKey: keys.contentKey, metaKey: keys.metaKey },
    protocolVersion: 2,
    authKey,
    keyVersion: st.keyVersion,
    epoch: v2EffectiveEpoch(st),
    ...(st.epochId !== undefined
      ? {
          epochId: st.epochId,
          rootRecordKey: st.rootRecordKey ?? rootRecordKeyFor(st.epochId),
          ...(st.rootRecordSha256
            ? { rootRecordSha256: st.rootRecordSha256 }
            : {}),
        }
      : {}),
  };
}

async function finalizeUnlock(
  state: StateStore,
  st: V2Effective,
  sk: { encoded: string },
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
    session: sessionFromEffective(st, keys, authKey),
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

export class EpochCardRequiredError extends Error {
  constructor(message = "跨纪元或新设备认证需要当前纪元的有效恢复卡") {
    super(message);
    this.name = "EpochCardRequiredError";
  }
}

export class EpochChangedError extends Error {
  constructor(
    message = "远端密钥纪元已切换，当前缓存密钥或会话不属于当前纪元"
  ) {
    super(message);
    this.name = "EpochChangedError";
  }
}

export type EpochAuthUsage =
  | "unlock"
  | "cached-restore"
  | "recover-password"
  | "rewrap-password"
  | "rotate-rk"
  | "export"
  | "unlock-card";

type EpochAuthMasterCtx = {
  master: Bytes;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  authKey: CryptoKey;
  st: V2Effective;
  pin: V2VaultPin | undefined;
};

export type ProofPolicy = "fresh" | "reuse";

export type AuthenticateEpochArgs<T = undefined> = {
  remote: RemoteStore;
  state: StateStore;
  st: V2Effective;
  usage: EpochAuthUsage;
  proofPolicy?: ProofPolicy;
  password?: string;
  secretKeyRaw?: Bytes;
  recoveryKeyRaw?: Bytes;
  cachedKeys?: { contentKey: CryptoKey; metaKey: CryptoKey };
  card?: EpochRecoveryCard | string;
  oldAuthKey?: CryptoKey;
  oldAuthKeyEpoch?: number;
  signal?: AbortSignal;
  onAuthenticated?: (
    ctx: EpochAuthMasterCtx
  ) => Promise<{ value: T; postSt?: V2Effective }>;
};

export type AuthenticateEpochResult<T = undefined> = {
  session: VaultSession & { protocolVersion: 2 };
  effective: V2Effective;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  authKey: CryptoKey;
  value: T | undefined;
};

function parseCardInput(input: EpochRecoveryCard | string): EpochRecoveryCard {
  try {
    return parse(
      EpochRecoveryCardSchema,
      typeof input === "string" ? JSON.parse(input) : input
    );
  } catch {
    throw new Error("恢复卡 JSON 或字段格式无效");
  }
}

async function resolveSkForEpochState(
  state: StateStore,
  st: V2Effective,
  explicitText?: string,
  card?: EpochRecoveryCard
): Promise<ParsedSecretKey> {
  if (explicitText?.trim()) return parseSecretKey(explicitText);
  const stored = await state.getV2SecretKey({
    vaultId: st.vaultId,
    genesisSha256: st.genesisSha256,
  });
  if (stored) {
    const p = await parseSecretKey(stored);
    if (!card || p.id === st.crypto.secretKeyId) return p;
  }
  const draft = await state.getV2InitDraft();
  if (
    draft &&
    draft.vaultId === st.vaultId &&
    (await sha256(utf8(draft.genesisJson))) === st.genesisSha256
  ) {
    const p = await parseSecretKey(draft.secretKeyEncoded);
    if (!card || p.id === st.crypto.secretKeyId) return p;
  }
  if (card) return parseSecretKey(card.secretKeyEncoded);
  throw new Error("需要输入本仓库的 Secret Key（WGN1-…）才能解锁");
}

async function verifyActivationBoundPrefix<T>(
  args: AuthenticateEpochArgs<T>,
  st: V2Effective
): Promise<V2Effective> {
  if (st.updateMode !== "oss-append-log") return st;
  const raw = st.rawWrapLogBytes;
  let srcEpoch = 1;
  let srcEpochId: string | undefined;
  let cutIndex = -1;
  for (let i = 0; i < st.entries.length; i++) {
    const row = st.entries[i];
    if (row.kind !== "epoch-rotate") continue;
    if (row.epoch === undefined || !row.epochId)
      throw new V2LogCorruptError("epoch-rotate 行缺少 epoch/epochId");
    const span = st.wrapLineSpans?.[i];
    if (!span || !raw)
      throw new V2LogCorruptError("缺少原始 wrap 行字节以验证激活绑定");
    const srcKey =
      args.oldAuthKey !== undefined && args.oldAuthKeyEpoch === srcEpoch
        ? args.oldAuthKey
        : undefined;
    try {
      await verifyEpochRotateAdmissionBinding({
        remote: args.remote,
        ...(srcKey ? { sourceAuthKey: srcKey } : {}),
        sourceEpoch: srcEpoch,
        ...(srcEpochId !== undefined ? { sourceEpochId: srcEpochId } : {}),
        row,
        rawCandidateLineWithNl: raw.slice(
          span.offset,
          span.offset + span.byteLength
        ),
        positionInWrap: span.offset,
        sourceWrapPrefixBytes: raw.slice(0, span.offset),
        state: args.state,
        bypassProofCache: args.proofPolicy !== "reuse",
        ...(args.signal ? { signal: args.signal } : {}),
      });
    } catch (err) {
      checkAbort(args.signal);
      if (err instanceof AdmissionCorruptError) {
        cutIndex = i;
        break;
      }
      throw err;
    }
    srcEpoch = row.epoch;
    srcEpochId = row.epochId;
  }
  if (cutIndex >= 0)
    return projectEffectivePrefix(st, st.entries.slice(0, cutIndex));
  return st;
}

// 只读返回按 admission commit-intent 绑定裁剪后的有效纪元前缀（不校验 pin、不改 pin）
export async function readAdmissionBoundEffectiveV2(args: {
  remote: RemoteStore;
  state: StateStore;
  signal?: AbortSignal;
  usage?: "guard" | "cached-restore";
}): Promise<V2Effective | null> {
  const st = await readEffectiveV2(args.remote, args.signal);
  if (!st) return null;
  return verifyActivationBoundPrefix(
    {
      remote: args.remote,
      state: args.state,
      st,
      usage: args.usage === "cached-restore" ? "cached-restore" : "unlock",
      proofPolicy: args.usage === "cached-restore" ? "reuse" : "fresh",
      ...(args.signal ? { signal: args.signal } : {}),
    },
    st
  );
}

export class PriorSessionUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriorSessionUnavailableError";
  }
}

export async function verifiedSourceAdmission(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  prior: VaultSession | { epoch: number; epochId?: string; vaultId: string };
  signal?: AbortSignal;
}) {
  const { remote, state, session, prior, signal } = args;
  const epoch = prior.epoch ?? 1;
  const wrap = await readEffectiveV2(remote, signal);
  const pin = await state.getV2VaultPin();
  if (
    !wrap ||
    !session.authKey ||
    wrap.vaultId !== session.vaultId ||
    prior.vaultId !== session.vaultId ||
    wrap.genesisSha256 !== pin?.genesisSha256 ||
    wrap.epoch !== session.epoch ||
    wrap.epochId !== session.epochId ||
    wrap.rootRecordSha256 !== session.rootRecordSha256
  )
    throw Error("旧准入取证缺少认证链或会话不符");
  await verifyV2StateMacs(session.authKey, wrap);
  const index = wrap.entries.findIndex(
    (r) => r.kind === "epoch-rotate" && r.epoch === epoch + 1
  );
  const row = wrap.entries[index];
  const span = wrap.wrapLineSpans?.[index];
  const bytes = wrap.rawWrapLogBytes;
  if (
    !row?.epochId ||
    !span ||
    !bytes ||
    row.rootRecordKey !== rootRecordKeyFor(row.epochId)
  )
    throw Error("缺少来源纪元的直接后继");
  const source = await projectEffectivePrefix(
    wrap,
    wrap.entries.slice(0, index)
  );
  if (
    v2EffectiveEpoch(source) !== epoch ||
    source.epochId !== prior.epochId ||
    !row.prevMac
  )
    throw Error("旧会话与认证来源不符");
  const joining = "keys" in prior;
  if (joining) {
    if (!prior.authKey || source.rootRecordSha256 !== prior.rootRecordSha256)
      throw Error("旧会话缺少认证证据");
    await verifySegmentMacs(prior.authKey, source, epoch);
    await verifyEntryPrevMacV2(prior.authKey, {
      ...v2RowMacFields(wrap, row),
      prevMac: row.prevMac,
    });
  }
  const admission = await readRetiredAdmission(
    {
      remote,
      state,
      session: joining ? prior : { ...prior, keys: session.keys },
    },
    signal
  );
  const intent = await matchIntentBinding(admission.lines, {
    row,
    rawCandidateLineWithNl: bytes.slice(
      span.offset,
      span.offset + span.byteLength
    ),
    positionInWrap: span.offset,
    sourceWrapPrefixBytes: bytes.slice(0, span.offset),
  });
  const obj = await remote.get(row.rootRecordKey, { signal });
  if (!obj || (await sha256(new Uint8Array(obj.body))) !== row.rootRecordSha256)
    throw Error("直接后继认证根缺失或哈希不符");
  const root = parse(
    EpochRootRecord,
    JSON.parse(decode(new Uint8Array(obj.body)))
  );
  if (
    root.vaultId !== wrap.vaultId ||
    root.genesisSha256 !== wrap.genesisSha256 ||
    root.epoch !== row.epoch ||
    root.epochId !== row.epochId ||
    intent.rotationId !== root.rotationId ||
    admission.state.status !== "COMMITTING"
  )
    throw Error("直接后继认证根与激活行不符");
  await assertFreezeProof(root, admission.state);
  return admission.state;
}

// 1. 只读旧纪元取证：校验旧纪元包裹、段 MAC、本地已钉扎历史后返回仅内存会话，不写 pin/秘密/协议版本
export async function derivePriorSessionForJoin(args: {
  remote: RemoteStore;
  state: StateStore;
  targetSession: VaultSession;
  password?: string;
  secretKeyText?: string;
  recoveryCard?: string;
  signal?: AbortSignal;
}): Promise<VaultSession> {
  const { remote, state, targetSession, signal } = args;
  checkAbort(signal);
  const targetEpoch = targetSession.epoch ?? 1;
  if (targetEpoch < 2 || !targetSession.epochId)
    throw new PriorSessionUnavailableError(
      "当前不是已认证的 E2+ 新纪元会话，无法只读取证旧纪元"
    );
  const stLatest = await readEffectiveV2(remote, signal);
  if (!stLatest) throw new PriorSessionUnavailableError("远端缺少 v2 创世对象");
  if (
    stLatest.vaultId !== targetSession.vaultId ||
    v2EffectiveEpoch(stLatest) !== targetEpoch ||
    stLatest.epochId !== targetSession.epochId ||
    (targetSession.rootRecordSha256 !== undefined &&
      stLatest.rootRecordSha256 !== targetSession.rootRecordSha256)
  )
    throw new PriorSessionUnavailableError(
      "远端有效纪元与当前已认证目标会话不一致，无法只读取证旧纪元"
    );
  if (stLatest.updateMode !== "oss-append-log")
    throw new PriorSessionUnavailableError(
      "仅支持 append-log 仓库的旧纪元只读取证"
    );
  const src = await state.getMeta<unknown>(EPOCH_LOCAL_SOURCE_META_KEY);
  if (
    !isEpochLocalSource(src) ||
    src.vaultId !== stLatest.vaultId ||
    src.genesisSha256 !== stLatest.genesisSha256 ||
    src.epoch >= targetEpoch ||
    src.deviceId !== (await state.getMeta("deviceId"))
  )
    throw new PriorSessionUnavailableError("本机来源纪元或设备身份无法核实");
  const marker = await state.getMeta<{ targetEpochId?: string }>(
    EPOCH_JOIN_MARKER_META_KEY
  );
  if (
    marker?.targetEpochId &&
    marker.targetEpochId !== targetSession.epochId &&
    marker.targetEpochId !== src.epochId
  )
    throw new PriorSessionUnavailableError("旧 join 事务与本机来源纪元不匹配");
  const oldEpoch = src.epoch;
  let card: EpochRecoveryCard | undefined;
  if (args.recoveryCard?.trim()) card = parseCardInput(args.recoveryCard);
  const skText = args.secretKeyText?.trim() || card?.secretKeyEncoded;
  if (!args.password)
    throw new PriorSessionUnavailableError("需要输入旧纪元口令");
  if (!skText)
    throw new PriorSessionUnavailableError(
      "需要输入旧纪元 Secret Key 或旧恢复卡"
    );
  const sk = await parseSecretKey(skText);
  const entries = stLatest.entries;
  let cut = entries.length;
  if (oldEpoch === 1) {
    const nextRot = entries.findIndex((r) => r.kind === "epoch-rotate");
    if (nextRot >= 0) cut = nextRot;
  } else {
    const rotIdx = entries.findIndex(
      (r) => r.kind === "epoch-rotate" && r.epoch === oldEpoch
    );
    const nextRot = entries.findIndex(
      (r) => r.kind === "epoch-rotate" && r.epoch === oldEpoch + 1
    );
    if (rotIdx < 0)
      throw new PriorSessionUnavailableError("旧纪元起始 rotate 行缺失");
    cut = nextRot >= 0 ? nextRot : entries.length;
    if (rotIdx >= cut)
      throw new PriorSessionUnavailableError("旧纪元起始 rotate 行位置异常");
  }
  const oldSt = await projectEffectivePrefix(stLatest, entries.slice(0, cut));
  if (v2EffectiveEpoch(oldSt) !== oldEpoch)
    throw new PriorSessionUnavailableError("旧纪元投影 epoch 不符");
  if (
    src.epochId !== (oldSt.epochId ?? null) ||
    src.rootRecordSha256 !== (oldSt.rootRecordSha256 ?? null)
  )
    throw new PriorSessionUnavailableError("本机来源纪元与认证历史不一致");
  if (
    card &&
    (card.vaultId !== oldSt.vaultId ||
      card.epoch !== oldEpoch ||
      card.epochId !== oldSt.epochId ||
      card.genesisSha256 !== oldSt.genesisSha256 ||
      card.rootRecordSha256 !== oldSt.rootRecordSha256 ||
      card.rootRecordKey !== rootRecordKeyFor(oldSt.epochId ?? ""))
  )
    throw new PriorSessionUnavailableError(
      "旧恢复卡与旧纪元 epoch/epochId/rootRecordSha256/genesisSha256 不匹配"
    );
  const pin = await state.getV2VaultPin();
  if (!pin)
    throw new PriorSessionUnavailableError(
      "本机缺少已钉扎密钥历史，无法只读取证旧纪元"
    );
  if (
    pin.vaultId !== stLatest.vaultId ||
    pin.genesisSha256 !== stLatest.genesisSha256
  )
    throw new PriorSessionUnavailableError("本地钉扎创世与远端不一致");
  if (
    (pin.epoch ?? 1) !== targetEpoch ||
    pin.epochId !== targetSession.epochId ||
    (pin.rootRecordSha256 ?? undefined) !==
      (stLatest.rootRecordSha256 ?? undefined)
  )
    throw new PriorSessionUnavailableError(
      "本地钉扎纪元与当前目标纪元不一致，拒绝只读取证旧纪元"
    );
  const checkWrapHash = async (kv: number, actual: string) => {
    if (pin.wrapHistory?.[String(kv)] !== actual)
      throw new PriorSessionUnavailableError(
        "旧纪元密钥包裹不在本地已钉扎 wrapHistory 中，拒绝只读取证"
      );
  };
  await checkWrapHash(
    1,
    await effectiveWrapSha256(
      stLatest.vaultId,
      1,
      stLatest.genesis.crypto,
      stLatest.genesis.recoveryWrap
    )
  );
  for (const row of oldSt.entries) {
    await checkWrapHash(
      row.keyVersion,
      await effectiveWrapSha256(
        stLatest.vaultId,
        row.keyVersion,
        row.crypto,
        row.recoveryWrap
      )
    );
    const chain = oldSt.chainHistory?.[String(row.keyVersion)];
    if (!chain || pin.chainHistory?.[String(row.keyVersion)] !== chain)
      throw new PriorSessionUnavailableError(
        "旧纪元滚动链哈希不在本地已钉扎 chainHistory 中，拒绝只读取证"
      );
  }
  return withUnlockedMasterV2(
    {
      password: args.password,
      secretKeyRaw: sk.raw,
      crypto: oldSt.crypto,
      vaultId: oldSt.vaultId,
      keyVersion: oldSt.keyVersion,
    },
    async (_master, keys, authKey) => {
      await verifyKeyCheckValue(
        keys.metaKey,
        oldSt.vaultId,
        oldSt.crypto.keyCheck
      );
      await verifySegmentMacs(authKey, oldSt, oldEpoch);
      checkAbort(signal);
      return sessionFromEffective(oldSt, keys, authKey);
    }
  );
}

export async function authenticateEpoch<T = undefined>(
  args: AuthenticateEpochArgs<T>
): Promise<AuthenticateEpochResult<T>> {
  const { state, st, usage, signal } = args;
  checkAbort(signal);
  let card: EpochRecoveryCard | undefined;
  if (args.card !== undefined) card = parseCardInput(args.card);

  // 1. 先按 admission commit-intent 完整绑定裁剪出可证明的密钥日志前缀（伪造尾行不改变有效纪元）
  const effectiveSt = await verifyActivationBoundPrefix(args, st);
  const pin = await assertPinCompatible(state, effectiveSt);
  const E = v2EffectiveEpoch(effectiveSt);
  const epochId = effectiveSt.epochId;
  const verifySessionRoot = async (authKey: CryptoKey) => {
    if (E < 2) return;
    if (!epochId || !effectiveSt.rootRecordSha256)
      throw Error("缺少当前纪元认证根");
    const key = rootRecordKeyFor(epochId);
    if (effectiveSt.rootRecordKey !== key) throw Error("认证根路径不符");
    const obj = await args.remote.get(key, { signal });
    if (
      !obj ||
      (await sha256(new Uint8Array(obj.body))) !== effectiveSt.rootRecordSha256
    )
      throw Error("当前纪元认证根缺失或哈希不符");
    const root = parse(
      EpochRootRecord,
      JSON.parse(decode(new Uint8Array(obj.body)))
    );
    if (
      root.epoch !== E ||
      root.epochId !== epochId ||
      root.vaultId !== effectiveSt.vaultId
    )
      throw Error("当前纪元认证根身份不符");
    await verifyRootAuthTag(authKey, root);
  };
  const sameEpochPinned =
    !!pin &&
    (pin.epoch ?? 1) === E &&
    (pin.epochId ?? undefined) === (epochId ?? undefined);

  // 2. 跨纪元/新设备恢复卡门禁；cached-restore 严禁跨纪元推进 pin
  if (usage === "cached-restore") {
    if (!sameEpochPinned || !args.cachedKeys)
      throw new EpochChangedError(
        "远端密钥纪元与本机钉扎纪元不一致，缓存密钥不可跨纪元续用"
      );
  } else if (!sameEpochPinned) {
    if (E >= 2 && (usage === "rewrap-password" || usage === "rotate-rk"))
      throw new EpochChangedError(
        "普通改密或轮换恢复密钥仅限当前已钉扎纪元内执行"
      );
    const epoch1Open = E === 1 && !effectiveSt.hasMacV2;
    if (!epoch1Open) {
      if (!card)
        throw new EpochCardRequiredError(
          "跨纪元解锁或恢复需要先提供匹配当前纪元的恢复卡"
        );
      const expectedRootKey =
        effectiveSt.rootRecordKey ??
        (epochId !== undefined ? rootRecordKeyFor(epochId) : undefined);
      if (
        card.vaultId !== effectiveSt.vaultId ||
        card.epoch !== E ||
        card.epochId !== epochId ||
        card.rootRecordSha256 !== effectiveSt.rootRecordSha256 ||
        card.genesisSha256 !== effectiveSt.genesisSha256 ||
        card.rootRecordKey !== expectedRootKey
      )
        throw new EpochCardRequiredError(
          "恢复卡与当前远端纪元的 epoch/epochId/rootRecordSha256/genesisSha256 不匹配"
        );
    }
  }
  checkAbort(signal);

  const cardSkRaw = card
    ? (await parseSecretKey(card.secretKeyEncoded)).raw
    : undefined;

  // 3. 缓存密钥恢复（同纪元 pin + keyCheck + 当前段 MAC 验证）
  if (usage === "cached-restore") {
    const keys = args.cachedKeys;
    if (!keys) throw new EpochChangedError();
    const authKey = await state.getV2AuthKey();
    if (!authKey) throw new Error("本地缺少 v2 记录认证密钥，请锁定后重新解锁");
    await verifyKeyCheckValue(
      keys.metaKey,
      effectiveSt.vaultId,
      effectiveSt.crypto.keyCheck
    );
    await verifySegmentMacs(authKey, effectiveSt, E);
    await verifySessionRoot(authKey);
    checkAbort(signal);
    await advancePin(state, effectiveSt);
    return {
      session: sessionFromEffective(effectiveSt, keys, authKey),
      effective: effectiveSt,
      keys,
      authKey,
      value: undefined,
    };
  }

  // 4. RK 恢复口令路径
  if (usage === "recover-password") {
    const recoveryWrap = effectiveSt.recoveryWrap;
    const skRaw = args.secretKeyRaw ?? cardSkRaw;
    if (!args.recoveryKeyRaw || !recoveryWrap)
      throw new Error("该 v2 仓库未配置恢复密钥信封");
    if (!skRaw) throw new Error("恢复口令需要当前 Secret Key 以核对身份");
    const skEncoded = await formatSecretKey(skRaw);
    const recoveryKeyRaw = args.recoveryKeyRaw;
    return withRecoveryMasterV2(
      { recoveryKeyRaw, recoveryWrap, vaultId: effectiveSt.vaultId },
      async (master, keys, authKey) => {
        await verifyKeyCheckValue(
          keys.metaKey,
          effectiveSt.vaultId,
          effectiveSt.crypto.keyCheck
        );
        await verifySegmentMacs(authKey, effectiveSt, E);
        await verifySessionRoot(authKey);
        checkAbort(signal);
        const cb = args.onAuthenticated
          ? await args.onAuthenticated({
              master,
              keys,
              authKey,
              st: effectiveSt,
              pin,
            })
          : undefined;
        const postSt = cb?.postSt ?? effectiveSt;
        const u = await finalizeUnlock(
          state,
          postSt,
          { encoded: skEncoded },
          keys,
          authKey,
          signal
        );
        return {
          session: u.session,
          effective: postSt,
          keys,
          authKey,
          value: cb?.value,
        };
      }
    );
  }

  // 5. 口令 + SK 路径（unlock / unlock-card / export / rewrap-password / rotate-rk）
  const password = args.password;
  const skRaw = args.secretKeyRaw ?? cardSkRaw;
  if (!password) throw new Error("请输入口令");
  if (!skRaw) throw new Error("需要 Secret Key 才能解锁");
  const skEncoded = await formatSecretKey(skRaw);
  const oldAk =
    args.oldAuthKey !== undefined && args.oldAuthKeyEpoch === E - 1
      ? args.oldAuthKey
      : undefined;
  return withUnlockedMasterV2(
    {
      password,
      secretKeyRaw: skRaw,
      crypto: effectiveSt.crypto,
      vaultId: effectiveSt.vaultId,
      keyVersion: effectiveSt.keyVersion,
    },
    async (master, keys, authKey) => {
      await verifyKeyCheckValue(
        keys.metaKey,
        effectiveSt.vaultId,
        effectiveSt.crypto.keyCheck
      );
      await verifySegmentMacs(authKey, effectiveSt, E, oldAk);
      await verifySessionRoot(authKey);
      checkAbort(signal);
      const cb = args.onAuthenticated
        ? await args.onAuthenticated({
            master,
            keys,
            authKey,
            st: effectiveSt,
            pin,
          })
        : undefined;
      const postSt = cb?.postSt ?? effectiveSt;
      if (usage === "unlock" || usage === "unlock-card") {
        const u = await finalizeUnlock(
          state,
          postSt,
          { encoded: skEncoded },
          keys,
          authKey,
          signal
        );
        return {
          session: u.session,
          effective: postSt,
          keys,
          authKey,
          value: cb?.value,
        };
      }
      if (!cb) await advancePin(state, postSt);
      return {
        session: sessionFromEffective(postSt, keys, authKey),
        effective: postSt,
        keys,
        authKey,
        value: cb?.value,
      };
    }
  );
}

export async function unlockVaultV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  secretKeyText?: string;
  recoveryCard?: string;
  signal?: AbortSignal;
}): Promise<V2UnlockResult> {
  const { remote, state, signal } = args;
  checkAbort(signal);
  await assertNoMixedGenesis(remote, signal);
  const st = await readEffectiveV2(remote, signal);
  if (!st) throw new Error("远端不存在 v2 创世对象（vault-v2.json）");
  await assertPinCompatible(state, st);
  const card = args.recoveryCard
    ? parseCardInput(args.recoveryCard)
    : undefined;
  const sk = await resolveSkForEpochState(state, st, args.secretKeyText, card);
  const out = await authenticateEpoch({
    remote,
    state,
    st,
    usage: card && !args.password ? "unlock-card" : "unlock",
    password: args.password,
    secretKeyRaw: sk.raw,
    ...(args.recoveryCard ? { card: args.recoveryCard } : {}),
    ...(signal ? { signal } : {}),
  });
  return { session: out.session, effective: out.effective };
}

export async function verifyAndPinV2WithCachedKeys(args: {
  remote?: RemoteStore;
  state: StateStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  st: V2Effective;
  proofPolicy?: ProofPolicy;
  signal?: AbortSignal;
}): Promise<V2Effective> {
  const { state, keys, st, signal } = args;
  const proofPolicy: ProofPolicy = args.proofPolicy ?? "fresh";
  checkAbort(signal);
  if (!args.remote)
    return authenticateEpoch({
      remote: {
        head: async () => null,
        get: async () => null,
        list: async () => [],
        put: async () => {
          throw new Error("no remote");
        },
        delete: async () => {},
      } as unknown as RemoteStore,
      state,
      st,
      usage: "cached-restore",
      proofPolicy,
      cachedKeys: keys,
      ...(signal ? { signal } : {}),
    }).then((r) => r.effective);
  return (
    await authenticateEpoch({
      remote: args.remote,
      state,
      st,
      usage: "cached-restore",
      proofPolicy,
      cachedKeys: keys,
      ...(signal ? { signal } : {}),
    })
  ).effective;
}

export async function verifyV2WithCachedKeys(args: {
  remote: RemoteStore;
  state: StateStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  proofPolicy?: ProofPolicy;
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
  const probe = await probeRemoteBucketVersioning(remote, signal);
  if (!probe)
    throw new Error(
      "当前适配器不支持查询 OSS 桶版本控制，无法保证创世防覆盖，拒绝新建 v2 创世"
    );
  checkAbort(signal);
  const v = probe.state;
  if (v !== "disabled") {
    const detail = probe.failure
      ? bucketVersioningFailureMessage(
          probe.failure,
          probe.httpStatus,
          probe.errorCode
        )
      : `当前为 ${v}`;
    throw new Error(
      `新建 v2 创世要求 OSS 桶版本控制明确为未开启（disabled），${detail}；enabled/suspended/unknown 一律拒绝`
    );
  }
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
  if (
    (await remote.list("wugan/", { signal, maxKeys: 1, unordered: true }))
      .length
  ) {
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
      keyVersion: st.keyVersion,
    },
    async (_m, keys, authKey) => {
      if (v2EffectiveEpoch(st) >= 2)
        throw new Error("当前仓库已处于更高密钥纪元，不能按创世草稿覆盖完成");
      await verifyGenesisMac(authKey, st.genesis);
      await verifyKeyCheckValue(keys.metaKey, st.vaultId, st.crypto.keyCheck);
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
  readBackAuthKey?: CryptoKey;
  readBackEpoch?: number;
  skipPinAdvance?: boolean;
  rawBodyOverride?: Bytes;
  assertWriteStillAllowed?: () => Promise<void>;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<V2Effective> {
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
    if (args.assertWriteStillAllowed) await args.assertWriteStillAllowed();
    const next = await readEffectiveV2(remote, signal);
    if (next)
      await verifySegmentMacs(
        args.readBackAuthKey ?? authKey,
        next,
        args.readBackEpoch ?? v2EffectiveEpoch(st)
      );
    return next;
  };
  const matches = async (p: V2Effective): Promise<boolean> => {
    if (!args.skipPinAdvance)
      return (
        p.keyVersion === entry.keyVersion &&
        p.opId === entry.opId &&
        p.effectiveWrapSha256 === newWrapSha
      );
    const row = p.entries.find((e) => e.keyVersion === entry.keyVersion);
    if (!row || row.opId !== entry.opId) return false;
    const sha = await effectiveWrapSha256(
      p.vaultId,
      row.keyVersion,
      row.crypto,
      row.recoveryWrap
    );
    return sha === newWrapSha;
  };

  if (st.updateMode === "oss-append-log") {
    if (
      remote.supportsAppendObject !== true ||
      typeof remote.appendObject !== "function"
    )
      throw new Error("缺少 AppendObject 写能力，拒绝写入 v2 密钥日志");
    const probe = await probeRemoteBucketVersioning(remote, signal);
    const versioning = probe?.state ?? "unknown";
    if (versioning === "enabled" || versioning === "suspended")
      throw new Error(
        `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，当前仓库为只读，拒绝写入密钥日志`
      );
    if (versioning === "unknown") {
      if (probe?.failure && probe.failure !== "permission-denied")
        throw new Error(
          `${bucketVersioningFailureMessage(
            probe.failure,
            probe.httpStatus,
            probe.errorCode
          )}，拒绝写入密钥日志`
        );
      if (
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
    }
    const body = args.rawBodyOverride ?? utf8(`${JSON.stringify(entry)}\n`);
    assertWrapLogAppendCapacity(
      st.position,
      st.entries.length,
      body.byteLength
    );
    try {
      if (args.assertWriteStillAllowed) await args.assertWriteStillAllowed();
      await remote.appendObject(
        keyWrapV2LogPath,
        st.position,
        body,
        "application/octet-stream",
        { signal }
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof EpochFrozenError) throw err;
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
        if (probeErr instanceof EpochFrozenError) throw probeErr;
        if (probeErr instanceof V2LogCorruptError)
          throw new Error(
            "v2 密钥日志出现残尾或损坏且 OSS 追加对象不支持截断，无法原地修复：已 fail-closed 停止写入，请按文档用本地明文在新前缀/新桶重建新主密钥仓库"
          );
        if (conflict) throw concurrentUpdateError();
        throw unknownUpdateState();
      }
      if (probed && (await matches(probed))) {
        if (!args.skipPinAdvance) await advancePin(state, probed);
        return probed;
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
      if (err instanceof EpochFrozenError) throw err;
      if (err instanceof V2LogCorruptError) throw err;
      throw unknownUpdateState();
    }
    if (!confirmed || !(await matches(confirmed))) throw unknownUpdateState();
    if (!args.skipPinAdvance) await advancePin(state, confirmed);
    return confirmed;
  }

  if (remote.supportsPutIfMatch !== true)
    throw new Error(
      "当前存储不支持条件写（If-Match），v2 密钥仓库为只读，拒绝无条件覆盖密钥元数据"
    );
  const putOptions = st.etag ? { ifMatch: st.etag } : { createOnly: true };
  const payload = utf8(JSON.stringify(entry)).buffer as ArrayBuffer;
  try {
    if (args.assertWriteStillAllowed) await args.assertWriteStillAllowed();
    await remote.put(keyWrapV2ObjectPath, payload, "application/json", {
      signal,
      ...putOptions,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof EpochFrozenError) throw err;
    if (isConditionalConflict(err)) throw concurrentUpdateError();
    if (isUnsupportedConditionalWrite(err))
      throw new Error(
        "存储服务不支持原子条件写，已拒绝写入 v2 密钥更新（v2 仅允许只读）"
      );
    if (!ambiguousWriteError(err)) throw err;
    let probed: V2Effective | null;
    try {
      probed = await readAuth();
    } catch (probeErr) {
      if (probeErr instanceof EpochFrozenError) throw probeErr;
      throw unknownUpdateState();
    }
    if (probed && (await matches(probed))) {
      if (!args.skipPinAdvance) await advancePin(state, probed);
      return probed;
    }
    if (probed && probed.keyVersion > st.keyVersion)
      throw concurrentUpdateError();
    throw unchangedUncertainUpdateState();
  }
  let confirmed: V2Effective | null;
  try {
    confirmed = await readAuth();
  } catch (err) {
    if (err instanceof EpochFrozenError) throw err;
    throw unknownUpdateState();
  }
  if (!confirmed || !(await matches(confirmed))) throw unknownUpdateState();
  if (!args.skipPinAdvance) await advancePin(state, confirmed);
  return confirmed;
}

export async function commitV2KeyWrapEntry(args: {
  remote: RemoteStore;
  state: StateStore;
  st: V2Effective;
  entry: KeyWrapV2Entry;
  currentAuthKey: CryptoKey;
  readBackAuthKey: CryptoKey;
  readBackEpoch: number;
  rawBodyOverride?: Bytes;
  assertWriteStillAllowed?: () => Promise<void>;
  ossWriteAuth?: V2OssWriteAuth;
  expectedTargetKey?: string;
  signal?: AbortSignal;
}): Promise<V2Effective> {
  return commitV2EntryUpdate({
    remote: args.remote,
    state: args.state,
    st: args.st,
    entry: args.entry,
    authKey: args.currentAuthKey,
    readBackAuthKey: args.readBackAuthKey,
    readBackEpoch: args.readBackEpoch,
    skipPinAdvance: true,
    ...(args.rawBodyOverride ? { rawBodyOverride: args.rawBodyOverride } : {}),
    ...(args.assertWriteStillAllowed
      ? { assertWriteStillAllowed: args.assertWriteStillAllowed }
      : {}),
    ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
    ...(args.expectedTargetKey
      ? { expectedTargetKey: args.expectedTargetKey }
      : {}),
    ...(args.signal ? { signal: args.signal } : {}),
  });
}

export function serializeKeyWrapLine(entry: KeyWrapV2Entry): Bytes {
  return utf8(`${JSON.stringify(entry)}\n`);
}

async function makeMacV2RewrapEntry(
  authKey: CryptoKey,
  st: V2Effective,
  input: BuildEntryInput
): Promise<KeyWrapV2Entry> {
  if (!st.epochId || v2EffectiveEpoch(st) < 2)
    throw new V2LogCorruptError(
      "macV:2 rewrap 仅用于已激活的 epoch>=2 命名空间"
    );
  const prevChainSha256 = st.chainHistory?.[String(st.keyVersion)];
  if (!prevChainSha256)
    throw new V2LogCorruptError(
      "缺少当前密钥日志链哈希，拒绝写入 macV:2 rewrap"
    );
  const base = {
    vaultId: input.vaultId,
    keyVersion: input.keyVersion,
    crypto: input.crypto,
    recoveryWrap: input.recoveryWrap,
    opId: randomUUID(),
    updatedAtMs: Date.now(),
    updatedByDeviceId: input.updatedByDeviceId ?? input.fallbackDeviceId,
    kind: "rewrap" as const,
    epoch: v2EffectiveEpoch(st),
    epochId: st.epochId,
    genesisSha256: st.genesisSha256,
    prevChainSha256,
  };
  const mac = await computeEntryMacV2(authKey, base);
  return parse(KeyWrapV2Entry, {
    v: 1,
    vaultId: base.vaultId,
    keyVersion: base.keyVersion,
    crypto: base.crypto,
    recoveryWrap: base.recoveryWrap,
    mac,
    opId: base.opId,
    updatedAtMs: base.updatedAtMs,
    updatedByDeviceId: base.updatedByDeviceId,
    macV: 2,
    kind: base.kind,
    epoch: base.epoch,
    epochId: base.epochId,
    prevChainSha256,
  });
}

export async function buildEpochRotateEntryV2(args: {
  st: V2Effective;
  newCrypto: KeyWrapV2Crypto;
  newRecoveryWrap: RecoveryWrapV2 | null;
  newAuthKey: CryptoKey;
  oldAuthKey: CryptoKey;
  epoch: number;
  epochId: string;
  rootRecordKey: string;
  rootRecordSha256: string;
  updatedByDeviceId: string;
  opId?: string;
}): Promise<KeyWrapV2Entry> {
  const prevChainSha256 =
    args.st.keyVersion >= 2
      ? args.st.chainHistory?.[String(args.st.keyVersion)]
      : await wrapChainOriginHex();
  if (!prevChainSha256)
    throw new V2LogCorruptError("缺少源密钥日志链哈希，拒绝构造激活行");
  const fields: EntryMacV2Fields = {
    vaultId: args.st.vaultId,
    keyVersion: args.st.keyVersion + 1,
    crypto: args.newCrypto,
    recoveryWrap: args.newRecoveryWrap,
    opId: args.opId ?? randomUUID(),
    updatedAtMs: Date.now(),
    updatedByDeviceId: args.updatedByDeviceId,
    kind: "epoch-rotate",
    epoch: args.epoch,
    epochId: args.epochId,
    genesisSha256: args.st.genesisSha256,
    prevChainSha256,
    rootRecordKey: args.rootRecordKey,
    rootRecordSha256: args.rootRecordSha256,
  };
  const prevMac = await computeEntryPrevMacV2(args.oldAuthKey, fields);
  const mac = await computeEntryMacV2(args.newAuthKey, { ...fields, prevMac });
  return parse(KeyWrapV2Entry, {
    v: 1,
    vaultId: fields.vaultId,
    keyVersion: fields.keyVersion,
    crypto: fields.crypto,
    recoveryWrap: fields.recoveryWrap,
    mac,
    opId: fields.opId,
    updatedAtMs: fields.updatedAtMs,
    updatedByDeviceId: fields.updatedByDeviceId,
    macV: 2,
    kind: "epoch-rotate",
    epoch: fields.epoch,
    epochId: fields.epochId,
    prevChainSha256,
    prevMac,
    rootRecordKey: fields.rootRecordKey,
    rootRecordSha256: fields.rootRecordSha256,
  });
}

async function assertOrdinaryRewrapAdmissionOpen(args: {
  remote: RemoteStore;
  state: StateStore;
  st: V2Effective;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  authKey: CryptoKey;
  signal?: AbortSignal;
}): Promise<void> {
  const epoch = v2EffectiveEpoch(args.st);
  const epochId = epoch >= 2 ? args.st.epochId : undefined;
  const head = await args.remote.head(admissionKeyFor(epochId), args.signal);
  if (!head) {
    if (epoch >= 2)
      throw new Error("当前纪元 admission 缺失，拒绝普通密钥重包写入");
    return;
  }
  const r = await readAdmission(
    {
      remote: args.remote,
      state: args.state,
      session: sessionFromEffective(args.st, args.keys, args.authKey),
    },
    { full: true, ...(args.signal ? { signal: args.signal } : {}) }
  );
  if (r.state.status !== "PUBLISHING")
    throw new EpochFrozenError(r.state.status);
}

export async function changeVaultPasswordV2(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  newPassword: string;
  secretKeyText?: string;
  recoveryCard?: string;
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
  const card = args.recoveryCard
    ? parseCardInput(args.recoveryCard)
    : undefined;
  const sk = await resolveSkForEpochState(state, st, args.secretKeyText, card);
  const out = await authenticateEpoch<{ post: V2Effective }>({
    remote,
    state,
    st,
    usage: "rewrap-password",
    password: args.password,
    secretKeyRaw: sk.raw,
    ...(args.recoveryCard ? { card: args.recoveryCard } : {}),
    ...(signal ? { signal } : {}),
    onAuthenticated: async ({ master, keys, authKey, st: authSt }) => {
      const nextCrypto = await buildKeyWrapV2({
        password: args.newPassword,
        secretKeyRaw: sk.raw,
        master,
        vaultId: authSt.vaultId,
        keyVersion: authSt.keyVersion + 1,
      });
      const buildInput: BuildEntryInput = {
        vaultId: authSt.vaultId,
        keyVersion: authSt.keyVersion + 1,
        crypto: nextCrypto,
        recoveryWrap: authSt.recoveryWrap,
        ...(args.updatedByDeviceId !== undefined
          ? { updatedByDeviceId: args.updatedByDeviceId }
          : {}),
        fallbackDeviceId: authSt.genesis.createdByDeviceId,
      };
      const entry =
        v2EffectiveEpoch(authSt) >= 2
          ? await makeMacV2RewrapEntry(authKey, authSt, buildInput)
          : await makeSignedEntry(authKey, authSt, buildInput);
      const confirmed = await commitV2EntryUpdate({
        remote,
        state,
        st: authSt,
        entry,
        authKey,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
        assertWriteStillAllowed: () =>
          assertOrdinaryRewrapAdmissionOpen({
            remote,
            state,
            st: authSt,
            keys,
            authKey,
            ...(signal ? { signal } : {}),
          }),
        ...(signal ? { signal } : {}),
      });
      return { value: { post: confirmed }, postSt: confirmed };
    },
  });
  await state.setV2AuthKey(out.authKey);
  return out.session;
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
  const sk = await resolveSkForEpochState(state, st, args.secretKeyText);
  const nextRaw = args.newRecoveryKeyRaw ?? random(32);
  const out = await authenticateEpoch<string>({
    remote,
    state,
    st,
    usage: "rotate-rk",
    password: args.password,
    secretKeyRaw: sk.raw,
    ...(signal ? { signal } : {}),
    onAuthenticated: async ({ master, keys, authKey, st: authSt }) => {
      const nextKeyVersion = authSt.keyVersion + 1;
      const nextCrypto = await buildKeyWrapV2({
        password: args.password,
        secretKeyRaw: sk.raw,
        master,
        vaultId: authSt.vaultId,
        keyVersion: nextKeyVersion,
      });
      const nextRecWrap = await buildRecoveryWrapV2({
        recoveryKeyRaw: nextRaw,
        master,
        vaultId: authSt.vaultId,
        recoveryVersion: (authSt.recoveryWrap?.recoveryVersion ?? 1) + 1,
      });
      const buildInput: BuildEntryInput = {
        vaultId: authSt.vaultId,
        keyVersion: nextKeyVersion,
        crypto: nextCrypto,
        recoveryWrap: nextRecWrap,
        ...(args.updatedByDeviceId !== undefined
          ? { updatedByDeviceId: args.updatedByDeviceId }
          : {}),
        fallbackDeviceId: authSt.genesis.createdByDeviceId,
      };
      const entry =
        v2EffectiveEpoch(authSt) >= 2
          ? await makeMacV2RewrapEntry(authKey, authSt, buildInput)
          : await makeSignedEntry(authKey, authSt, buildInput);
      const confirmed = await commitV2EntryUpdate({
        remote,
        state,
        st: authSt,
        entry,
        authKey,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
        assertWriteStillAllowed: () =>
          assertOrdinaryRewrapAdmissionOpen({
            remote,
            state,
            st: authSt,
            keys,
            authKey,
            ...(signal ? { signal } : {}),
          }),
        ...(signal ? { signal } : {}),
      });
      return { value: await formatRecoveryKey(nextRaw), postSt: confirmed };
    },
  });
  if (!out.value) throw new Error("轮换恢复密钥未产生结果");
  return { recoveryKeyEncoded: out.value };
}

export async function recoverPasswordV2(args: {
  remote: RemoteStore;
  state: StateStore;
  recoveryKeyText: string;
  newPassword: string;
  secretKeyText?: string;
  recoveryCard?: string;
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
  const card = args.recoveryCard
    ? parseCardInput(args.recoveryCard)
    : undefined;
  const sk = await resolveSkForEpochState(state, st, args.secretKeyText, card);
  const rk = await parseRecoveryKey(args.recoveryKeyText);
  const out = await authenticateEpoch<V2Effective>({
    remote,
    state,
    st,
    usage: "recover-password",
    recoveryKeyRaw: rk.raw,
    secretKeyRaw: sk.raw,
    ...(args.recoveryCard ? { card: args.recoveryCard } : {}),
    ...(signal ? { signal } : {}),
    onAuthenticated: async ({ master, keys, authKey, st: authSt }) => {
      if (sk.id !== authSt.crypto.secretKeyId)
        throw new Error(
          "Secret Key 与该仓库当前记录不一致，拒绝借恢复流程静默更换 Secret Key"
        );
      checkAbort(signal);
      const nextKeyVersion = authSt.keyVersion + 1;
      const nextCrypto = await buildKeyWrapV2({
        password: args.newPassword,
        secretKeyRaw: sk.raw,
        master,
        vaultId: authSt.vaultId,
        keyVersion: nextKeyVersion,
      });
      const buildInput: BuildEntryInput = {
        vaultId: authSt.vaultId,
        keyVersion: nextKeyVersion,
        crypto: nextCrypto,
        recoveryWrap: authSt.recoveryWrap,
        ...(args.updatedByDeviceId !== undefined
          ? { updatedByDeviceId: args.updatedByDeviceId }
          : {}),
        fallbackDeviceId: authSt.genesis.createdByDeviceId,
      };
      const entry =
        v2EffectiveEpoch(authSt) >= 2
          ? await makeMacV2RewrapEntry(authKey, authSt, buildInput)
          : await makeSignedEntry(authKey, authSt, buildInput);
      const confirmed = await commitV2EntryUpdate({
        remote,
        state,
        st: authSt,
        entry,
        authKey,
        ...(args.ossWriteAuth ? { ossWriteAuth: args.ossWriteAuth } : {}),
        ...(args.expectedTargetKey
          ? { expectedTargetKey: args.expectedTargetKey }
          : {}),
        assertWriteStillAllowed: () =>
          assertOrdinaryRewrapAdmissionOpen({
            remote,
            state,
            st: authSt,
            keys,
            authKey,
            ...(signal ? { signal } : {}),
          }),
        ...(signal ? { signal } : {}),
      });
      return { value: confirmed, postSt: confirmed };
    },
  });
  return { session: out.session, effective: out.effective };
}

export async function prepareV1ToV2UpgradeDraft(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  deviceId?: string;
  secretKeyRaw?: Bytes;
  recoveryKeyRaw?: Bytes | null;
  iterations?: number;
  updateMode: "oss-append-log" | "if-match-object";
  targetKey?: string;
  signal?: AbortSignal;
}): Promise<{
  draft: Parameters<StateStore["setV2InitDraft"]>[0];
  genesis: VaultV2Genesis;
  reused: boolean;
}> {
  const { remote, state, signal } = args;
  checkAbort(signal);
  if (!args.password) throw new Error("请输入当前仓库口令");
  if (await hasV2Genesis(remote, signal))
    throw new Error(
      "远端已存在 v2 创世对象（vault-v2.json），无需升级；请直接使用口令与 Secret Key 解锁"
    );
  const v1Base = await readV1GenesisObject(remote, signal);
  if (!v1Base) throw new Error("远端不存在 v1 仓库创世对象（vault.json）");
  const effectiveV1 = await readEffectiveVaultMeta(remote, signal);
  if (effectiveV1.meta.vaultId !== v1Base.meta.vaultId)
    throw new Error("v1 仓库元数据 vaultId 与创世不一致，拒绝升级");
  const boundVaultId = await state.getVaultId();
  if (boundVaultId && boundVaultId !== v1Base.meta.vaultId)
    throw new Error("本机绑定仓库与远端 v1 仓库不一致，拒绝升级");
  const existingPin = await state.getV2VaultPin();
  if (existingPin)
    throw new Error("本机已存在 2SKD 钉扎状态，拒绝重复升级 v1 创世");

  const existingDraft = await state.getV2InitDraft();
  if (existingDraft) {
    if (
      existingDraft.targetKey &&
      args.targetKey &&
      existingDraft.targetKey !== args.targetKey
    )
      throw new Error(
        "存在绑定其他远端目标的未确认 2SKD 创世草稿，已保留原草稿不覆盖；请先切回原目标确认"
      );
    const existingGenesis = parse(
      VaultV2Genesis,
      JSON.parse(existingDraft.genesisJson)
    );
    if (
      !existingGenesis.migratedFromV1 ||
      existingGenesis.vaultId !== v1Base.meta.vaultId ||
      existingGenesis.migratedFromV1.v1VaultSha256 !== v1Base.v1VaultSha256
    )
      throw new Error(
        "存在其他仓库或非升级用途的未确认 2SKD 创世草稿，已拒绝覆盖"
      );
    if (existingGenesis.updateMode !== args.updateMode)
      throw new Error(
        "存在更新模式不同的未确认 2SKD 升级草稿，已拒绝覆盖原 Secret Key"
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
        "存在未确认的升级草稿且口令与草稿不符，已拒绝覆盖重抽 Secret Key；请使用原口令重试"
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

  return withVaultMaster(effectiveV1.meta, args.password, async (master) => {
    const vaultId = v1Base.meta.vaultId;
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
      updateMode: args.updateMode,
      vaultId,
      keyVersion: 1 as const,
      crypto: cryptoWrap,
      recoveryWrap,
      createdAtMs: Date.now(),
      createdByDeviceId: args.deviceId ?? randomUUID(),
      migratedFromV1: { v1VaultSha256: v1Base.v1VaultSha256 },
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
  });
}

export async function commitPreparedV1ToV2Upgrade(args: {
  remote: RemoteStore;
  state: StateStore;
  password: string;
  signal?: AbortSignal;
}): Promise<V2UnlockResult> {
  const { remote, state, signal } = args;
  checkAbort(signal);
  const draft = await state.getV2InitDraft();
  if (!draft) throw new Error("缺少待提交的 v1→v2 升级草稿，请重新发起升级");
  const genesis = parse(VaultV2Genesis, JSON.parse(draft.genesisJson));
  if (!genesis.migratedFromV1)
    throw new Error("当前草稿不是 v1→v2 升级草稿，已拒绝提交");
  const updateMode = genesis.updateMode;
  if (updateMode === "oss-append-log") {
    if (
      remote.supportsAppendObject !== true ||
      typeof remote.appendObject !== "function"
    )
      throw new Error(
        "当前存储适配器不支持 OSS 追加模式，无法升级为该 v2 仓库"
      );
  } else if (
    remote.supportsPutIfMatch !== true ||
    remote.supportsAppendObject === true
  ) {
    throw new Error(
      "当前存储不支持原子条件写（If-Match），无法原地安全升级为 2SKD 仓库"
    );
  }
  if (remote.supportsAppendObject === true && updateMode !== "oss-append-log")
    throw new Error("OSS 后端必须使用 oss-append-log 模式升级为 v2 仓库");

  const rawGenesis = utf8(draft.genesisJson) as Bytes;
  const expectedGenesisSha = await sha256(rawGenesis);
  const existing = await readGenesisObject(remote, signal);
  if (existing) {
    if (existing.genesisSha256 !== expectedGenesisSha) {
      await state.clearV2InitDraft();
      throw new Error(
        "并发升级冲突：远端已由其他设备升级为 v2，请使用该设备保存的 Secret Key 重新解锁"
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

  const v1Base = await readV1GenesisObject(remote, signal);
  if (
    !v1Base ||
    v1Base.meta.vaultId !== genesis.vaultId ||
    v1Base.v1VaultSha256 !== genesis.migratedFromV1.v1VaultSha256
  )
    throw new Error(
      "远端 v1 vault.json 在升级确认期间已变更或缺失，已拒绝写入 vault-v2.json"
    );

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
      throw new Error("存储服务不支持原子创建保护，已拒绝升级为 v2 仓库");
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
        "并发升级冲突：远端已由其他设备升级为 v2，请使用该设备保存的 Secret Key 重新解锁"
      );
    }
    if (isConditionalConflict(err)) {
      throw new Error(
        "升级写入冲突但未回读到创世对象，请稍后重试同一恢复卡材料"
      );
    }
    throw new Error(
      "升级请求超时或结果未知：请保留恢复卡材料，稍后重试以确认同一 vault-v2.json 是否已生效（不会更换 Secret Key）"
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
