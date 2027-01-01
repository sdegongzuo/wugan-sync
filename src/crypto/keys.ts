import { parse } from "valibot";
import { VaultMeta } from "../core/schema";
import { type Bytes, concat, decode, random, randomUUID, utf8 } from "./bytes";
export type Keys = { contentKey: CryptoKey; metaKey: CryptoKey };
const check = "wugan-key-check-v1";
const defaultIterations = 600000;
export const base64 = (data: Bytes) => btoa(String.fromCharCode(...data));
export const from64 = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aes = { name: "AES-GCM", length: 256 };
async function kek(password: string, salt: Bytes, iterations: number) {
  if (!password) throw new Error("请输入口令");
  const input = await crypto.subtle.importKey(
    "raw",
    utf8(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    input,
    aes,
    false,
    ["encrypt", "decrypt"]
  );
}
async function derive(master: Bytes): Promise<Keys> {
  const key = await crypto.subtle.importKey("raw", master, "HKDF", false, [
    "deriveKey",
  ]);
  const sub = (label: string) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        salt: new Uint8Array(),
        hash: "SHA-256",
        info: utf8(label),
      },
      key,
      aes,
      false,
      ["encrypt", "decrypt"]
    );
  return {
    contentKey: await sub("wugan-content-v1"),
    metaKey: await sub("wugan-meta-v1"),
  };
}
async function wrap(key: CryptoKey, vaultId: string, bytes: Bytes) {
  const iv = random(12);
  return base64(
    concat(
      iv,
      new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: utf8(vaultId) },
          key,
          bytes
        )
      )
    )
  );
}
async function unwrap(key: CryptoKey, vaultId: string, s: string) {
  const b = from64(s);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b.subarray(0, 12), additionalData: utf8(vaultId) },
      key,
      b.subarray(12)
    )
  );
}
async function protect(
  vaultId: string,
  password: string,
  master: Bytes,
  keys: Keys
): Promise<VaultMeta> {
  const salt = random(16);
  const key = await kek(password, salt, defaultIterations);
  return parse(VaultMeta, {
    formatVersion: 1,
    vaultId,
    crypto: {
      algorithm: "AES-256-GCM",
      kdf: "pbkdf2-sha256",
      params: { iterations: defaultIterations },
      salt: base64(salt),
      wrappedMasterKey: await wrap(key, vaultId, master),
      keyCheck: await wrap(keys.metaKey, vaultId, utf8(check)),
    },
  });
}
export async function createVault(
  password: string,
  vaultId: string = randomUUID()
) {
  const master = random(32);
  try {
    const keys = await derive(master);
    return { keys, meta: await protect(vaultId, password, master, keys) };
  } finally {
    master.fill(0);
  }
}
async function withMaster<T>(
  input: VaultMeta,
  password: string,
  fn: (master: Bytes, keys: Keys) => Promise<T>
) {
  const { vaultId, crypto: c } = parse(VaultMeta, input);
  if (!c) throw new Error("未加密的仓库");
  const key = await kek(password, from64(c.salt), c.params.iterations);
  const master = await unwrap(key, vaultId, c.wrappedMasterKey).catch(() => {
    throw new Error("口令错误或主密钥损坏");
  });
  try {
    const keys = await derive(master);
    if (decode(await unwrap(keys.metaKey, vaultId, c.keyCheck)) !== check)
      throw new Error("密钥校验失败");
    return await fn(master, keys);
  } finally {
    master.fill(0);
  }
}
export function unlock(meta: VaultMeta, password: string) {
  return withMaster(meta, password, async (_, keys) => keys);
}
export async function verifyKeys(meta: VaultMeta, keys: Keys) {
  if (
    !meta.crypto ||
    decode(await unwrap(keys.metaKey, meta.vaultId, meta.crypto.keyCheck)) !==
      check
  )
    throw new Error("本地密钥与远端不匹配");
}
export function rekeyMasterKey(
  meta: VaultMeta,
  oldPassword: string,
  newPassword: string
) {
  const id = meta.vaultId;
  return withMaster(meta, oldPassword, (master, keys) =>
    protect(id, newPassword, master, keys)
  );
}
export { derive as deriveMasterKeys, withMaster as withVaultMaster };
