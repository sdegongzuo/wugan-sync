import { canonicalJson } from "../core/canonical";
import {
  type Bytes,
  concat,
  decode,
  random,
  sha256,
  utf8,
} from "../crypto/bytes";
import { base64, from64 } from "../crypto/keys";
import type { StateStore } from "../local/state-store";

export type EpochBoxPurpose = "cutover-draft" | "epoch-join";
export const EPOCH_BOX_ITERATIONS = 600_000;

export type EpochBoxRecord = {
  v: 2;
  kdf: "pbkdf2-sha256-hkdf";
  iterations: 600000;
  saltBox: string;
  saltKek: string;
  iv: Bytes;
  data: Bytes;
};

export class EpochBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochBoxError";
  }
}

export function isEpochBoxRecord(v: unknown): v is EpochBoxRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    r.v === 2 &&
    r.kdf === "pbkdf2-sha256-hkdf" &&
    r.iterations === EPOCH_BOX_ITERATIONS &&
    typeof r.saltBox === "string" &&
    typeof r.saltKek === "string" &&
    r.iv instanceof Uint8Array &&
    r.iv.byteLength === 12 &&
    r.data instanceof Uint8Array &&
    r.data.byteLength > 0
  );
}

function boxAad(
  appId: string,
  vaultId: string,
  recordId: string,
  purpose: EpochBoxPurpose
): Bytes {
  return utf8(
    "wugan-epoch-box-v2\0" +
      appId +
      "\0" +
      vaultId +
      "\0" +
      recordId +
      "\0" +
      purpose
  );
}

async function deriveBoxKek(
  password: string,
  secretRaw: Bytes,
  saltBox: Bytes,
  saltKek: Bytes,
  appId: string,
  vaultId: string,
  recordId: string,
  purpose: EpochBoxPurpose
): Promise<CryptoKey> {
  if (!password) throw new EpochBoxError("加密盒需要非空口令");
  const pwBase = await crypto.subtle.importKey(
    "raw",
    utf8(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const pwBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt: saltBox,
        iterations: EPOCH_BOX_ITERATIONS,
      },
      pwBase,
      256
    )
  );
  const ikm = concat(pwBytes, secretRaw);
  try {
    const hk = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
      "deriveKey",
    ]);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        salt: saltKek,
        info: utf8(
          "wugan-epoch-box-kek-v2\0" +
            appId +
            "\0" +
            vaultId +
            "\0" +
            purpose +
            "\0" +
            recordId
        ),
        hash: "SHA-256",
      },
      hk,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    pwBytes.fill(0);
    ikm.fill(0);
  }
}

async function boxByteHash(rec: EpochBoxRecord): Promise<string> {
  const meta = utf8(
    canonicalJson({
      v: rec.v,
      kdf: rec.kdf,
      iterations: rec.iterations,
      saltBox: rec.saltBox,
      saltKek: rec.saltKek,
    })
  );
  return sha256(concat(meta, rec.iv, rec.data));
}

export async function writeEpochBox(args: {
  state: StateStore;
  boxMetaKey: string;
  indexMetaKey?: string;
  indexValue?: Record<string, unknown>;
  extraMetaPut?: Record<string, unknown>;
  recordId: string;
  purpose: EpochBoxPurpose;
  vaultId: string;
  password: string;
  secretRaw: Bytes;
  value: unknown;
}): Promise<void> {
  const { state } = args;
  const existing = await state.getMeta<unknown>(args.boxMetaKey);
  const saltBox = isEpochBoxRecord(existing)
    ? from64(existing.saltBox)
    : random(16);
  const saltKek = isEpochBoxRecord(existing)
    ? from64(existing.saltKek)
    : random(16);
  const plain = utf8(JSON.stringify(args.value));
  const aad = boxAad(
    state.vaultAppId,
    args.vaultId,
    args.recordId,
    args.purpose
  );
  try {
    const kek = await deriveBoxKek(
      args.password,
      args.secretRaw,
      saltBox,
      saltKek,
      state.vaultAppId,
      args.vaultId,
      args.recordId,
      args.purpose
    );
    const iv = random(12);
    const data = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        kek,
        plain
      )
    );
    const rec: EpochBoxRecord = {
      v: 2,
      kdf: "pbkdf2-sha256-hkdf",
      iterations: EPOCH_BOX_ITERATIONS,
      saltBox: base64(saltBox),
      saltKek: base64(saltKek),
      iv,
      data,
    };
    const expectedHash = await boxByteHash(rec);
    await state.commit({
      metaPut: {
        ...(args.extraMetaPut ?? {}),
        [args.boxMetaKey]: rec,
        ...(args.indexMetaKey && args.indexValue
          ? { [args.indexMetaKey]: args.indexValue }
          : {}),
      },
    });
    const back = await state.getMeta<unknown>(args.boxMetaKey);
    if (!isEpochBoxRecord(back) || (await boxByteHash(back)) !== expectedHash)
      throw new EpochBoxError("加密盒写入后回读原始字节哈希不一致，拒绝继续");
    // 用从回读盐重新派生的 KEK 解密回读密文，验证盐与密文均已持久化且可解。
    const verifyKek = await deriveBoxKek(
      args.password,
      args.secretRaw,
      from64(back.saltBox),
      from64(back.saltKek),
      state.vaultAppId,
      args.vaultId,
      args.recordId,
      args.purpose
    );
    let decBytes: Bytes;
    try {
      decBytes = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: back.iv, additionalData: aad },
          verifyKek,
          back.data
        )
      );
    } catch {
      throw new EpochBoxError("加密盒回读解密失败（盐或密文未正确持久化）");
    }
    try {
      if ((await sha256(decBytes)) !== (await sha256(plain)))
        throw new EpochBoxError("加密盒回读解密内容哈希不一致");
    } finally {
      decBytes.fill(0);
    }
  } finally {
    plain.fill(0);
  }
}

export async function readEpochBox<T>(args: {
  state: StateStore;
  boxMetaKey: string;
  recordId: string;
  purpose: EpochBoxPurpose;
  vaultId: string;
  password: string;
  secretRaw: Bytes;
  validate?: (u: unknown) => T;
}): Promise<T | null> {
  const raw = await args.state.getMeta<unknown>(args.boxMetaKey);
  if (raw === undefined || raw === null) return null;
  if (!isEpochBoxRecord(raw))
    throw new EpochBoxError("本地加密盒结构损坏，拒绝继续或猜测恢复");
  const kek = await deriveBoxKek(
    args.password,
    args.secretRaw,
    from64(raw.saltBox),
    from64(raw.saltKek),
    args.state.vaultAppId,
    args.vaultId,
    args.recordId,
    args.purpose
  );
  let plain: Bytes;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: raw.iv,
          additionalData: boxAad(
            args.state.vaultAppId,
            args.vaultId,
            args.recordId,
            args.purpose
          ),
        },
        kek,
        raw.data
      )
    );
  } catch {
    throw new EpochBoxError("加密盒解密失败：口令、恢复秘密不符或盒数据已损坏");
  }
  try {
    const parsed: unknown = JSON.parse(decode(plain));
    return args.validate ? args.validate(parsed) : (parsed as T);
  } catch (err) {
    if (err instanceof EpochBoxError) throw err;
    throw new EpochBoxError("加密盒明文 JSON/schema 校验失败");
  } finally {
    plain.fill(0);
  }
}

export async function deleteEpochBox(args: {
  state: StateStore;
  boxMetaKey: string;
  indexMetaKey?: string;
  extraMetaDelete?: string[];
}): Promise<void> {
  await args.state.commit({
    metaDelete: [
      ...(args.extraMetaDelete ?? []),
      args.boxMetaKey,
      ...(args.indexMetaKey ? [args.indexMetaKey] : []),
    ],
  });
}

export async function deriveEpochBoxKek(args: {
  password: string;
  secretRaw: Bytes;
  saltBox: Bytes;
  saltKek: Bytes;
  appId: string;
  vaultId: string;
  recordId: string;
  purpose: EpochBoxPurpose;
}): Promise<CryptoKey> {
  return deriveBoxKek(
    args.password,
    args.secretRaw,
    args.saltBox,
    args.saltKek,
    args.appId,
    args.vaultId,
    args.recordId,
    args.purpose
  );
}

export async function sealEpochBoxWithKek(args: {
  kek: CryptoKey;
  appId: string;
  vaultId: string;
  recordId: string;
  purpose: EpochBoxPurpose;
  saltBoxB64: string;
  saltKekB64: string;
  value: unknown;
}): Promise<EpochBoxRecord> {
  const plain = utf8(JSON.stringify(args.value));
  try {
    const iv = random(12);
    const data = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: boxAad(
            args.appId,
            args.vaultId,
            args.recordId,
            args.purpose
          ),
        },
        args.kek,
        plain
      )
    );
    return {
      v: 2,
      kdf: "pbkdf2-sha256-hkdf",
      iterations: EPOCH_BOX_ITERATIONS,
      saltBox: args.saltBoxB64,
      saltKek: args.saltKekB64,
      iv,
      data,
    };
  } finally {
    plain.fill(0);
  }
}

export async function openEpochBoxWithKek<T = unknown>(args: {
  kek: CryptoKey;
  rec: EpochBoxRecord;
  appId: string;
  vaultId: string;
  recordId: string;
  purpose: EpochBoxPurpose;
  validate?: (u: unknown) => T;
}): Promise<T> {
  let plain: Bytes;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: args.rec.iv,
          additionalData: boxAad(
            args.appId,
            args.vaultId,
            args.recordId,
            args.purpose
          ),
        },
        args.kek,
        args.rec.data
      )
    );
  } catch {
    throw new EpochBoxError("加密盒解密失败：口令、恢复秘密不符或盒数据已损坏");
  }
  try {
    const parsed: unknown = JSON.parse(decode(plain));
    return args.validate ? args.validate(parsed) : (parsed as T);
  } catch (err) {
    if (err instanceof EpochBoxError) throw err;
    throw new EpochBoxError("加密盒明文 JSON/schema 校验失败");
  } finally {
    plain.fill(0);
  }
}

export async function epochBoxDataSha256(rec: EpochBoxRecord): Promise<string> {
  return sha256(rec.data);
}
