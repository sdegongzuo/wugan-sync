import { parse } from "valibot";
import {
  type KeyWrapV2Crypto,
  KeyWrapV2Crypto as KeyWrapV2CryptoSchema,
  type RecoveryWrapV2,
  RecoveryWrapV2 as RecoveryWrapV2Schema,
} from "../core/schema-v2";
import { type Bytes, concat, decode, random, sha256, utf8 } from "./bytes";
import { deriveMasterKeys, type Keys } from "./keys";
import { recoveryKeyId, secretKeyId } from "./secret-key";

export const DEFAULT_2SKD_ITERATIONS = 600_000;
export const MIN_2SKD_ITERATIONS = 600_000;
export const MAX_2SKD_ITERATIONS = 2_000_000;
const KEY_CHECK_TEXT = "wugan-key-check-v1";

const b64 = (b: Bytes) => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};
const unb64 = (s: string): Bytes => {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

function checkIterations(n: number) {
  if (
    !Number.isSafeInteger(n) ||
    n < MIN_2SKD_ITERATIONS ||
    n > MAX_2SKD_ITERATIONS
  )
    throw new Error("KDF 迭代次数超出安全范围");
}

async function hkdfBytes(ikm: Bytes, salt: Bytes, info: Bytes): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", salt, hash: "SHA-256", info },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function importAesKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

type CryptoTuple = [string, string, number, string, string, string, string];
function cryptoTuple(c: KeyWrapV2Crypto): CryptoTuple {
  return [
    c.algorithm,
    c.kdf,
    c.params.iterations,
    c.salt,
    c.secretKeyId,
    c.wrappedMasterKey,
    c.keyCheck,
  ];
}
function recTuple(r: RecoveryWrapV2 | null) {
  return r
    ? [
        r.v,
        r.recoveryVersion,
        r.kdf,
        r.salt,
        r.recoveryKeyId,
        r.wrappedMasterKey,
        r.keyCheck,
      ]
    : null;
}

export async function deriveV2AuthKey(master: Bytes): Promise<CryptoKey> {
  const raw = await hkdfBytes(
    master,
    new Uint8Array(0),
    utf8("wugan-v2-record-auth-v1")
  );
  try {
    return await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
  } finally {
    raw.fill(0);
  }
}

async function hmacB64(key: CryptoKey, msg: Bytes): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  return b64(sig);
}

async function hmacVerify(
  key: CryptoKey,
  msg: Bytes,
  sigB64: string
): Promise<void> {
  const ok = await crypto.subtle
    .verify("HMAC", key, unb64(sigB64), msg)
    .catch(() => false);
  if (!ok)
    throw new Error("密钥记录认证失败（HMAC 不匹配），拒绝信任远端元数据");
}

export function genesisMacBytes(g: {
  vaultId: string;
  updateMode: "oss-append-log" | "if-match-object";
  keyVersion: number;
  crypto: KeyWrapV2Crypto;
  recoveryWrap: RecoveryWrapV2 | null;
  createdAtMs: number;
  createdByDeviceId: string;
}): Bytes {
  return utf8(
    JSON.stringify([
      "wugan-genesis-v2-mac-v1",
      g.vaultId,
      g.updateMode,
      g.keyVersion,
      cryptoTuple(g.crypto),
      recTuple(g.recoveryWrap),
      g.createdAtMs,
      g.createdByDeviceId,
    ])
  );
}

export type EntryMacFields = {
  vaultId: string;
  keyVersion: number;
  crypto: KeyWrapV2Crypto;
  recoveryWrap: RecoveryWrapV2 | null;
  opId: string;
  updatedAtMs: number;
  updatedByDeviceId: string;
};

export function entryMacBytes(
  genesisSha256Hex: string,
  e: EntryMacFields
): Bytes {
  return utf8(
    JSON.stringify([
      "wugan-key-wrap-entry-mac-v1",
      genesisSha256Hex,
      e.vaultId,
      e.keyVersion,
      cryptoTuple(e.crypto),
      recTuple(e.recoveryWrap),
      e.opId,
      e.updatedAtMs,
      e.updatedByDeviceId,
    ])
  );
}

export async function computeGenesisMac(
  authKey: CryptoKey,
  g: Parameters<typeof genesisMacBytes>[0]
): Promise<string> {
  return hmacB64(authKey, genesisMacBytes(g));
}

export async function verifyGenesisMac(
  authKey: CryptoKey,
  g: Parameters<typeof genesisMacBytes>[0] & { genesisMac: string }
): Promise<void> {
  await hmacVerify(authKey, genesisMacBytes(g), g.genesisMac);
}

export async function computeEntryMac(
  authKey: CryptoKey,
  genesisSha256Hex: string,
  e: EntryMacFields
): Promise<string> {
  return hmacB64(authKey, entryMacBytes(genesisSha256Hex, e));
}

export async function verifyEntryMac(
  authKey: CryptoKey,
  genesisSha256Hex: string,
  e: EntryMacFields & { mac: string }
): Promise<void> {
  await hmacVerify(authKey, entryMacBytes(genesisSha256Hex, e), e.mac);
}

export async function effectiveWrapSha256(
  vaultId: string,
  keyVersion: number,
  crypto: KeyWrapV2Crypto,
  recoveryWrap: RecoveryWrapV2 | null
): Promise<string> {
  return sha256(
    utf8(
      JSON.stringify([
        vaultId,
        keyVersion,
        cryptoTuple(crypto),
        recTuple(recoveryWrap),
      ])
    )
  );
}

export function keyCheckVerifier(
  metaKey: CryptoKey,
  vaultId: string,
  keyCheckB64: string
) {
  return checkMasterKeys(metaKey, vaultId, keyCheckB64);
}

async function deriveKek(
  password: string,
  secretKeyRaw: Bytes,
  salt: Bytes,
  vaultId: string,
  keyVersion: number,
  iterations: number
) {
  if (!password) throw new Error("请输入口令");
  if (secretKeyRaw.byteLength !== 16) throw new Error("Secret Key 长度不正确");
  checkIterations(iterations);
  const saltEff = await hkdfBytes(
    secretKeyRaw,
    salt,
    utf8(`wugan-2skd-salt-v1:${vaultId}`)
  );
  const pwKey = await crypto.subtle.importKey(
    "raw",
    utf8(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const kpw = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: saltEff, iterations, hash: "SHA-256" },
      pwKey,
      256
    )
  );
  const kekRaw = await hkdfBytes(
    concat(kpw, secretKeyRaw),
    salt,
    utf8(`wugan-2skd-kek-v1:${vaultId}:v${keyVersion}`)
  );
  kpw.fill(0);
  saltEff.fill(0);
  try {
    return await importAesKey(kekRaw);
  } finally {
    kekRaw.fill(0);
  }
}

function wrapAad(
  vaultId: string,
  keyVersion: number,
  iterations: number,
  saltB64: string,
  skId: string
) {
  return utf8(
    `wugan-wrap-v2|${vaultId}|${keyVersion}|2skd-pbkdf2-sha256|${iterations}|${saltB64}|${skId}`
  );
}

async function aesWrap(
  key: CryptoKey,
  plain: Bytes,
  aad: Bytes
): Promise<string> {
  const iv = random(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      plain
    )
  );
  const out = new Uint8Array(iv.byteLength + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, iv.byteLength);
  return b64(out);
}

async function aesUnwrap(
  key: CryptoKey,
  packedB64: string,
  aad: Bytes
): Promise<Bytes> {
  const b = unb64(packedB64);
  if (b.byteLength < 29) throw new Error("包裹格式无效");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b.subarray(0, 12), additionalData: aad },
    key,
    b.subarray(12)
  );
  return new Uint8Array(pt);
}

async function makeKeyCheck(metaKey: CryptoKey, vaultId: string) {
  return aesWrap(metaKey, utf8(KEY_CHECK_TEXT), utf8(vaultId));
}

async function checkMasterKeys(
  metaKey: CryptoKey,
  vaultId: string,
  keyCheckB64: string
) {
  const plain = await aesUnwrap(metaKey, keyCheckB64, utf8(vaultId)).catch(
    () => {
      throw new Error("密钥校验失败");
    }
  );
  if (decode(plain) !== KEY_CHECK_TEXT) throw new Error("密钥校验失败");
}

export async function buildKeyWrapV2(args: {
  password: string;
  secretKeyRaw: Bytes;
  master: Bytes;
  vaultId: string;
  keyVersion: number;
  iterations?: number;
}): Promise<KeyWrapV2Crypto> {
  const iterations = args.iterations ?? DEFAULT_2SKD_ITERATIONS;
  checkIterations(iterations);
  const salt = random(16);
  const skId = await secretKeyId(args.secretKeyRaw);
  const kek = await deriveKek(
    args.password,
    args.secretKeyRaw,
    salt,
    args.vaultId,
    args.keyVersion,
    iterations
  );
  const wrappedMasterKey = await aesWrap(
    kek,
    args.master,
    wrapAad(args.vaultId, args.keyVersion, iterations, b64(salt), skId)
  );
  const { metaKey } = await deriveMasterKeys(args.master);
  const keyCheck = await makeKeyCheck(metaKey, args.vaultId);
  return parse(KeyWrapV2CryptoSchema, {
    algorithm: "AES-256-GCM",
    kdf: "2skd-pbkdf2-sha256",
    params: { iterations },
    salt: b64(salt),
    secretKeyId: skId,
    wrappedMasterKey,
    keyCheck,
  });
}

export async function withUnlockedMasterV2<T>(
  args: {
    password: string;
    secretKeyRaw: Bytes;
    crypto: KeyWrapV2Crypto;
    vaultId: string;
    keyVersion: number;
  },
  fn: (master: Bytes, keys: Keys, authKey: CryptoKey) => Promise<T>
): Promise<T> {
  if (args.crypto?.params) checkIterations(args.crypto.params.iterations);
  const c = parse(KeyWrapV2CryptoSchema, args.crypto);
  const skId = await secretKeyId(args.secretKeyRaw);
  if (skId !== c.secretKeyId) throw new Error("Secret Key 与该包裹不匹配");
  const kek = await deriveKek(
    args.password,
    args.secretKeyRaw,
    unb64(c.salt),
    args.vaultId,
    args.keyVersion,
    c.params.iterations
  );
  const master = await aesUnwrap(
    kek,
    c.wrappedMasterKey,
    wrapAad(
      args.vaultId,
      args.keyVersion,
      c.params.iterations,
      c.salt,
      c.secretKeyId
    )
  ).catch(() => {
    throw new Error("口令或 Secret Key 不正确，或密钥包裹已损坏");
  });
  if (master.byteLength !== 32) {
    master.fill(0);
    throw new Error("主密钥长度异常");
  }
  try {
    const keys = await deriveMasterKeys(master);
    await checkMasterKeys(keys.metaKey, args.vaultId, c.keyCheck);
    const authKey = await deriveV2AuthKey(master);
    return await fn(master, keys, authKey);
  } finally {
    master.fill(0);
  }
}

export async function buildRecoveryWrapV2(args: {
  recoveryKeyRaw: Bytes;
  master: Bytes;
  vaultId: string;
  recoveryVersion: number;
}): Promise<RecoveryWrapV2> {
  if (args.recoveryKeyRaw.byteLength !== 32)
    throw new Error("Recovery Key 长度不正确");
  if (!Number.isSafeInteger(args.recoveryVersion) || args.recoveryVersion < 1)
    throw new Error("recoveryVersion 非法");
  const recSalt = random(16);
  const rkId = await recoveryKeyId(args.recoveryKeyRaw);
  const kekRaw = await hkdfBytes(
    args.recoveryKeyRaw,
    recSalt,
    utf8(`wugan-recovery-kek-v1:${args.vaultId}:rv${args.recoveryVersion}`)
  );
  const aad = utf8(
    `wugan-recovery-v1|${args.vaultId}|${args.recoveryVersion}|${b64(recSalt)}|${rkId}`
  );
  try {
    const kek = await importAesKey(kekRaw);
    const wrappedMasterKey = await aesWrap(kek, args.master, aad);
    const { metaKey } = await deriveMasterKeys(args.master);
    const keyCheck = await makeKeyCheck(metaKey, args.vaultId);
    return parse(RecoveryWrapV2Schema, {
      v: 1,
      recoveryVersion: args.recoveryVersion,
      kdf: "hkdf-sha256",
      salt: b64(recSalt),
      recoveryKeyId: rkId,
      wrappedMasterKey,
      keyCheck,
    });
  } finally {
    kekRaw.fill(0);
  }
}

export async function withRecoveryMasterV2<T>(
  args: {
    recoveryKeyRaw: Bytes;
    recoveryWrap: RecoveryWrapV2;
    vaultId: string;
  },
  fn: (master: Bytes, keys: Keys, authKey: CryptoKey) => Promise<T>
): Promise<T> {
  const w = parse(RecoveryWrapV2Schema, args.recoveryWrap);
  if (args.recoveryKeyRaw.byteLength !== 32)
    throw new Error("Recovery Key 长度不正确");
  const rkId = await recoveryKeyId(args.recoveryKeyRaw);
  if (rkId !== w.recoveryKeyId)
    throw new Error("Recovery Key 与该恢复信封不匹配");
  const kekRaw = await hkdfBytes(
    args.recoveryKeyRaw,
    unb64(w.salt),
    utf8(`wugan-recovery-kek-v1:${args.vaultId}:rv${w.recoveryVersion}`)
  );
  try {
    const kek = await importAesKey(kekRaw);
    const aad = utf8(
      `wugan-recovery-v1|${args.vaultId}|${w.recoveryVersion}|${w.salt}|${w.recoveryKeyId}`
    );
    const master = await aesUnwrap(kek, w.wrappedMasterKey, aad).catch(() => {
      throw new Error("Recovery Key 不正确或恢复信封已损坏");
    });
    try {
      const keys = await deriveMasterKeys(master);
      await checkMasterKeys(keys.metaKey, args.vaultId, w.keyCheck);
      const authKey = await deriveV2AuthKey(master);
      return await fn(master, keys, authKey);
    } finally {
      master.fill(0);
    }
  } finally {
    kekRaw.fill(0);
  }
}

export function verifyKeyCheckValue(
  metaKey: CryptoKey,
  vaultId: string,
  keyCheckB64: string
) {
  return checkMasterKeys(metaKey, vaultId, keyCheckB64);
}
