import * as v from "valibot";

const base64 = (size: number) =>
  v.pipe(
    v.string(),
    v.length(Math.ceil(size / 3) * 4),
    v.check((s) => {
      try {
        return atob(s).length === size && btoa(atob(s)) === s;
      } catch {
        return false;
      }
    })
  );

export const SafeIdV2 = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z0-9_-]{1,128}$/),
  v.check((s) => !(s in Object.prototype))
);

const positiveInt = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

export const IterationsV2 = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(600_000),
  v.maxValue(2_000_000)
);

export const KeyWrapV2Crypto = v.strictObject({
  algorithm: v.literal("AES-256-GCM"),
  kdf: v.literal("2skd-pbkdf2-sha256"),
  params: v.strictObject({ iterations: IterationsV2 }),
  salt: base64(16),
  secretKeyId: base64(8),
  wrappedMasterKey: base64(60),
  keyCheck: base64(46),
});
export type KeyWrapV2Crypto = v.InferOutput<typeof KeyWrapV2Crypto>;

export const RecoveryWrapV2 = v.strictObject({
  v: v.literal(1),
  recoveryVersion: positiveInt,
  kdf: v.literal("hkdf-sha256"),
  salt: base64(16),
  recoveryKeyId: base64(8),
  wrappedMasterKey: base64(60),
  keyCheck: base64(46),
});
export type RecoveryWrapV2 = v.InferOutput<typeof RecoveryWrapV2>;

// 1. 所有后端统一不可变创世对象 wugan/vault-v2.json
export const VaultV2Genesis = v.strictObject({
  formatVersion: v.literal(2),
  updateMode: v.picklist(["oss-append-log", "if-match-object"]),
  vaultId: SafeIdV2,
  keyVersion: v.literal(1),
  crypto: KeyWrapV2Crypto,
  recoveryWrap: v.nullable(RecoveryWrapV2),
  genesisMac: base64(32),
  createdAtMs: positiveInt,
  createdByDeviceId: SafeIdV2,
});
export type VaultV2Genesis = v.InferOutput<typeof VaultV2Genesis>;

// 2. 更新记录：OSS key-wrap-v2.ndjson 行（keyVersion >= 2）与 S3 key-wrap-v2.json 共用
export const KeyWrapV2Entry = v.strictObject({
  v: v.literal(1),
  vaultId: SafeIdV2,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
  crypto: KeyWrapV2Crypto,
  recoveryWrap: v.nullable(RecoveryWrapV2),
  mac: base64(32),
  opId: SafeIdV2,
  updatedAtMs: positiveInt,
  updatedByDeviceId: SafeIdV2,
});
export type KeyWrapV2Entry = v.InferOutput<typeof KeyWrapV2Entry>;
