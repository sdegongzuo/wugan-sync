import { parse } from "valibot";
import { VaultMeta } from "../core/schema";
import { decode, utf8 } from "../crypto/bytes";
import { createVault, type Keys, rekeyMasterKey, unlock } from "../crypto/keys";
import {
  checkAbort,
  delay,
  RemoteError,
  type RemoteStore,
  withTimeout,
} from "../remote/store";
export type VaultSession = { vaultId: string; keys: Keys };
const path = "wugan/vault.json";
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
export async function changeVaultPassword(
  remote: RemoteStore,
  session: VaultSession,
  oldPassword: string,
  newPassword: string,
  signal?: AbortSignal
): Promise<VaultMeta> {
  checkAbort(signal);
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
  const read = async () => {
    const obj = await remote.get(path, { signal });
    return (
      obj && parse(VaultMeta, JSON.parse(decode(new Uint8Array(obj.body))))
    );
  };
  const use = async (meta: VaultMeta) => ({
    vaultId: meta.vaultId,
    keys: await unlock(meta, password),
  });
  const existing = await read();
  if (existing) return use(existing);
  const listOptions = { signal, maxKeys: 1 };
  if ((await remote.list("wugan/", listOptions)).length) {
    const winner = await read();
    if (winner) return use(winner);
    throw new Error("Missing vault metadata in non-empty repository");
  }
  const versioning = await remote.bucketVersioning?.(signal);
  if (versioning === "enabled" || versioning === "suspended")
    throw new Error(
      `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，x-oss-forbid-overwrite 防覆盖保护无效，拒绝创建新仓库。请使用从未开启版本控制的桶`
    );
  if (versioning === "unknown")
    throw new Error(
      "无法核实 OSS 桶版本控制状态，不能确认防覆盖保护有效，拒绝创建新仓库。请在 OSS 控制台核对版本控制为未开启，并确认具备 oss:GetBucketVersioning 权限后重试"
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
  return actual.vaultId === meta.vaultId &&
    actual.crypto?.wrappedMasterKey === meta.crypto?.wrappedMasterKey
    ? { vaultId: meta.vaultId, keys }
    : use(actual);
}
