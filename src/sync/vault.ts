import { parse } from "valibot";
import { OssVaultMetaLogEntry, VaultMeta } from "../core/schema";
import { decode, randomUUID, utf8 } from "../crypto/bytes";
import { createVault, type Keys, rekeyMasterKey, unlock } from "../crypto/keys";
import {
  bucketVersioningFailureMessage,
  checkAbort,
  delay,
  isAppendPositionConflict,
  probeRemoteBucketVersioning,
  RemoteError,
  type RemoteStore,
  withTimeout,
} from "../remote/store";
export type VaultSession = {
  vaultId: string;
  keys: Keys;
  protocolVersion?: 1 | 2;
  authKey?: CryptoKey;
  keyVersion?: number;
  epoch?: number;
  epochId?: string;
  rootRecordKey?: string;
  rootRecordSha256?: string;
};
const path = "wugan/vault.json";
export const vaultMetaLogPath = "wugan/vault-meta.ndjson";
export type EffectiveVaultMeta = {
  meta: VaultMeta;
  keyVersion: number;
  position: number;
  lastOpId?: string;
};
async function readVaultJson(remote: RemoteStore, signal?: AbortSignal) {
  const obj = await remote.get(path, { signal });
  if (!obj) return null;
  return parse(VaultMeta, JSON.parse(decode(new Uint8Array(obj.body))));
}
export async function readEffectiveVaultMetaOptional(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<EffectiveVaultMeta | null> {
  if (remote.supportsAppendObject !== true) {
    const meta = await readVaultJson(remote, signal);
    return meta ? { meta, keyVersion: 1, position: 0 } : null;
  }
  const log = await remote.get(vaultMetaLogPath, { signal });
  if (!log) {
    const meta = await readVaultJson(remote, signal);
    return meta ? { meta, keyVersion: 1, position: 0 } : null;
  }
  const base = await readVaultJson(remote, signal);
  if (!base) throw new Error("缺少仓库元数据");
  const bytes = new Uint8Array(log.body);
  if (!bytes.byteLength || bytes[bytes.byteLength - 1] !== 0x0a)
    throw new Error("改密日志格式无效");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("改密日志格式无效");
  }
  let last: OssVaultMetaLogEntry | undefined;
  let keyVersion = 0;
  for (const line of text.slice(0, -1).split("\n")) {
    if (!line) throw new Error("改密日志格式无效");
    let entry: OssVaultMetaLogEntry;
    try {
      entry = parse(OssVaultMetaLogEntry, JSON.parse(line));
    } catch {
      throw new Error("改密日志格式无效");
    }
    if (entry.meta.vaultId !== base.vaultId)
      throw new Error("改密日志仓库标识不一致");
    if (entry.keyVersion <= keyVersion) throw new Error("改密日志版本未递增");
    keyVersion = entry.keyVersion;
    last = entry;
  }
  if (!last) throw new Error("改密日志缺少记录");
  return {
    meta: last.meta,
    keyVersion: last.keyVersion,
    position: log.size ?? bytes.byteLength,
    lastOpId: last.opId,
  };
}
export async function readEffectiveVaultMeta(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<EffectiveVaultMeta> {
  const result = await readEffectiveVaultMetaOptional(remote, signal);
  if (!result) throw new Error("Missing object wugan/vault.json");
  return result;
}
async function readMeta(remote: RemoteStore, signal?: AbortSignal) {
  const obj = await remote.get(path, { signal });
  if (!obj) throw new Error("缺少仓库元数据");
  return parse(VaultMeta, JSON.parse(decode(new Uint8Array(obj.body))));
}
async function probeMeta(remote: RemoteStore, signal?: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await withTimeout(
      () => readMeta(remote, controller.signal),
      5000,
      controller.signal
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}
function ambiguousWriteError(err: unknown) {
  if (!(err instanceof RemoteError)) return true;
  return err.status === 408 || err.status === 429 || err.status >= 500;
}
const unknownPasswordState = () =>
  new Error(
    "无法确认远端改密结果，请先锁定并重新解锁验证口令是否已生效（不会自动重放旧改密请求）"
  );
const unchangedUncertainPasswordState = () =>
  new Error(
    "当前回读仍为旧口令，原请求最终结果未知：超时请求仍可能迟到写入并占用原位置，请保留本次使用的新旧两套口令，不要立即以另一新口令重试，稍后锁定并重新解锁验证口令状态（不会自动重放旧改密请求）"
  );
function concurrentPasswordError() {
  return new Error(
    "检测到其他设备刚修改了口令，请重新拉取并输入最新口令后重试"
  );
}
export async function changeVaultPassword(
  remote: RemoteStore,
  session: VaultSession,
  oldPassword: string,
  newPassword: string,
  signal?: AbortSignal,
  updatedByDeviceId?: string
): Promise<VaultMeta> {
  checkAbort(signal);
  if (remote.supportsAppendObject === true) {
    if (!remote.appendObject)
      throw new Error("当前 OSS 适配器不支持 AppendObject");
    const current = await readEffectiveVaultMeta(remote, signal);
    if (current.meta.vaultId !== session.vaultId)
      throw new Error("仓库标识不一致");
    checkAbort(signal);
    const updated = await rekeyMasterKey(
      current.meta,
      oldPassword,
      newPassword
    );
    checkAbort(signal);
    const opId = randomUUID();
    const entry = parse(OssVaultMetaLogEntry, {
      v: 1,
      keyVersion: current.keyVersion + 1,
      meta: updated,
      opId,
      updatedAtMs: Date.now(),
      updatedByDeviceId: updatedByDeviceId ?? session.vaultId,
    });
    const body = utf8(`${JSON.stringify(entry)}\n`);
    try {
      await remote.appendObject(
        vaultMetaLogPath,
        current.position,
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
        throw new Error("改密日志对象不可追加（可能被外部覆盖），已停止改密");
      const conflict = isAppendPositionConflict(err);
      if (!conflict && !ambiguousWriteError(err)) throw err;
      let probed: EffectiveVaultMeta | null;
      try {
        probed = await readEffectiveVaultMetaOptional(remote, signal);
      } catch {
        if (signal?.aborted) checkAbort(signal);
        if (conflict) throw concurrentPasswordError();
        throw unknownPasswordState();
      }
      if (probed?.lastOpId === opId) {
        if (
          probed.meta.crypto?.wrappedMasterKey ===
          updated.crypto?.wrappedMasterKey
        )
          return probed.meta;
        throw unknownPasswordState();
      }
      if (conflict) throw concurrentPasswordError();
      if (!probed) throw unknownPasswordState();
      if (probed.keyVersion > current.keyVersion)
        throw concurrentPasswordError();
      if (
        probed.keyVersion === current.keyVersion &&
        probed.lastOpId === current.lastOpId
      )
        throw unchangedUncertainPasswordState();
      throw unknownPasswordState();
    }
    return updated;
  }
  const { meta: previous, etag } = await (async () => {
    const obj = await remote.get(path, { signal });
    if (!obj) throw new Error("缺少仓库元数据");
    return {
      meta: parse(VaultMeta, JSON.parse(decode(new Uint8Array(obj.body)))),
      etag: obj.etag,
    };
  })();
  if (previous.vaultId !== session.vaultId) throw new Error("仓库标识不一致");
  checkAbort(signal);
  const updated = await rekeyMasterKey(previous, oldPassword, newPassword);
  checkAbort(signal);
  try {
    await remote.put(
      path,
      utf8(JSON.stringify(updated)).buffer,
      "application/json",
      {
        signal,
        ...(remote.supportsPutIfMatch === false ? {} : { ifMatch: etag }),
      }
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    if (
      err instanceof RemoteError &&
      (err.status === 412 || err.status === 409)
    )
      throw new Error(
        "检测到其他设备刚修改了口令，请重新拉取并输入最新口令后重试"
      );
    if (!ambiguousWriteError(err)) throw err;
    let saved: VaultMeta | undefined;
    try {
      saved = await probeMeta(remote, signal);
    } catch {
      throw unknownPasswordState();
    }
    if (saved.crypto?.wrappedMasterKey === updated.crypto?.wrappedMasterKey)
      return saved;
    if (saved.crypto?.wrappedMasterKey === previous.crypto?.wrappedMasterKey)
      throw new Error(
        "当前回读仍为旧口令，原请求最终结果未知：请保留本次使用的新旧两套口令，不要立即以另一新口令重试（不会自动重放旧改密请求）"
      );
    throw unknownPasswordState();
  }
  let saved: VaultMeta;
  try {
    saved = await readMeta(remote, signal);
  } catch {
    throw unknownPasswordState();
  }
  if (saved.crypto?.wrappedMasterKey !== updated.crypto?.wrappedMasterKey)
    throw unknownPasswordState();
  return saved;
}
export async function verifyRunningPassword(
  meta: VaultMeta,
  vaultId: string,
  password: string,
  signal?: AbortSignal
) {
  checkAbort(signal);
  if (meta.vaultId !== vaultId) throw new Error("仓库标识不一致");
  await unlock(meta, password);
  checkAbort(signal);
}
export async function connect(
  remote: RemoteStore,
  password: string,
  signal?: AbortSignal
): Promise<VaultSession> {
  if (await remote.head("wugan/vault-v2.json", signal))
    throw new Error(
      "目标前缀存在 v2 双秘密仓库（vault-v2.json），请使用双秘密解锁流程或升级到新版本，拒绝按 v1 读取或写入"
    );
  const read = () => readEffectiveVaultMetaOptional(remote, signal);
  const use = async (meta: VaultMeta) => ({
    vaultId: meta.vaultId,
    keys: await unlock(meta, password),
    protocolVersion: 1 as const,
  });
  const existing = await read();
  if (existing) return use(existing.meta);
  const listOptions = { signal, maxKeys: 1, unordered: true };
  if ((await remote.list("wugan/", listOptions)).length) {
    const winner = await read();
    if (winner) return use(winner.meta);
    throw new Error("Missing vault metadata in non-empty repository");
  }
  const probe = await probeRemoteBucketVersioning(remote, signal);
  const versioning = probe?.state;
  if (versioning === "enabled" || versioning === "suspended")
    throw new Error(
      `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，x-oss-forbid-overwrite 防覆盖保护无效，拒绝创建新仓库。请使用从未开启版本控制的桶`
    );
  if (versioning === "unknown")
    throw new Error(
      probe?.failure
        ? `${bucketVersioningFailureMessage(
            probe.failure,
            probe.httpStatus,
            probe.errorCode
          )}，不能确认防覆盖保护有效，拒绝创建新仓库`
        : "无法核实 OSS 桶版本控制状态，不能确认防覆盖保护有效，拒绝创建新仓库。请在 OSS 控制台核对版本控制为未开启，并确认具备 oss:GetBucketVersioning 权限后重试"
    );
  const { meta, keys } = await createVault(password);
  const write = () =>
    remote.put(path, utf8(JSON.stringify(meta)).buffer, "application/json", {
      signal,
      createOnly: true,
    });
  try {
    await write();
  } catch (e) {
    if (!(e instanceof RemoteError)) throw e;
    if (
      e.status === 501 ||
      ["NotImplemented", "UnsupportedHeader", "NotSupported"].includes(e.code)
    )
      throw new Error(
        "当前存储服务不支持原子创建保护，存在初始化脑裂风险，请更换支持条件写的 S3/OSS/R2/WebDAV 后端"
      );
    if (e.status !== 409 && e.status !== 412) throw e;
  }
  await delay(500, signal);
  const actual = await read();
  if (!actual) throw new Error("Vault creation was not confirmed");
  return actual.meta.vaultId === meta.vaultId &&
    actual.meta.crypto?.wrappedMasterKey === meta.crypto?.wrappedMasterKey
    ? { vaultId: meta.vaultId, keys, protocolVersion: 1 as const }
    : use(actual.meta);
}
