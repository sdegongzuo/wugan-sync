import { CHUNK_SIZE } from "../core/schema";
import {
  type Bytes,
  concat,
  decode,
  gunzip,
  gzip,
  random,
  uint32,
  utf8,
} from "./bytes";

type Context =
  | { type: 1 | 3 | MetadataType }
  | { type: 2; manifestNonce: Bytes; index: number; total: number };
const magic = utf8("WGN1");
export async function nonce(
  seed: Bytes,
  vaultId: string,
  kind: "single" | "manifest" | number
) {
  if (seed.length !== 16) throw new Error("Invalid file seed");
  const info =
    typeof kind === "number"
      ? concat(utf8("wugan-chunk-nonce-v1"), uint32(kind))
      : utf8(`wugan-${kind}-nonce-v1`);
  const key = await crypto.subtle.importKey("raw", seed, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", salt: utf8(vaultId), info, hash: "SHA-256" },
      key,
      96
    )
  );
}
function params(id: string, c: Context, iv: Bytes) {
  if (iv.length !== 12 || !id) throw new Error("Invalid envelope parameters");
  const prefix = concat(magic, utf8(id), Uint8Array.of(c.type));
  let additionalData: Bytes;
  if (c.type === 2) {
    if (
      c.manifestNonce.length !== 12 ||
      !Number.isInteger(c.index) ||
      !Number.isInteger(c.total) ||
      c.index < 0 ||
      c.index >= c.total ||
      c.total < 2 ||
      c.total > 0xffffffff
    )
      throw new Error("Invalid chunk context");
    additionalData = concat(
      prefix,
      c.manifestNonce,
      uint32(c.index),
      uint32(c.total),
      iv
    );
  } else additionalData = concat(prefix, iv);
  return { name: "AES-GCM", iv, additionalData };
}
export async function seal(
  key: CryptoKey,
  id: string,
  c: Context,
  plain: Bytes,
  iv: Bytes
) {
  if (plain.length > CHUNK_SIZE) throw new Error("Payload too large");
  const header = concat(magic, Uint8Array.of(c.type, 0), iv);
  const encrypted = await crypto.subtle.encrypt(params(id, c, iv), key, plain);
  return concat(header, new Uint8Array(encrypted));
}
export async function open(key: CryptoKey, id: string, c: Context, b: Bytes) {
  if (
    b.length < 34 ||
    b.length > CHUNK_SIZE + 34 ||
    magic.some((x, i) => x !== b[i]) ||
    b[4] !== c.type ||
    b[5] !== 0
  )
    throw new Error("Invalid envelope");
  return new Uint8Array(
    await crypto.subtle.decrypt(
      params(id, c, b.subarray(6, 18)),
      key,
      b.subarray(18)
    )
  );
}
export type MetadataType = 4 | 5 | 6 | 7 | 8 | 9;
export function aadVaultId(vaultId: string, epochId?: string): string {
  if (!epochId) return vaultId;
  if (epochId.includes("|") || vaultId.includes("|"))
    throw new Error("Invalid epoch namespace separator");
  return `${vaultId}|e:${epochId}`;
}
export async function encodeMetadata(
  key: CryptoKey,
  id: string,
  type: MetadataType,
  value: unknown,
  epochId?: string
) {
  return seal(
    key,
    aadVaultId(id, epochId),
    { type },
    await gzip(utf8(JSON.stringify(value))),
    random(12)
  );
}
export async function decodeMetadata(
  key: CryptoKey,
  id: string,
  type: MetadataType,
  b: Bytes,
  epochId?: string
): Promise<unknown> {
  return JSON.parse(
    decode(await gunzip(await open(key, aadVaultId(id, epochId), { type }, b)))
  );
}
