import { type Bytes, concat, random, utf8 } from "./bytes";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DOMAIN_SK_CHECK = "wugan-sk-v1";
const DOMAIN_RK_CHECK = "wugan-rk-v1";
const DOMAIN_SK_ID = "wugan-sk-id-v1";
const DOMAIN_RK_ID = "wugan-rk-id-v1";

async function digestBytes(label: string, raw: Bytes): Promise<Bytes> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    concat(utf8(label), raw) as Uint8Array<ArrayBuffer>
  );
  return new Uint8Array(buf);
}

async function fingerprint(label: string, raw: Bytes): Promise<string> {
  const h = await digestBytes(label, raw);
  let bin = "";
  for (let i = 0; i < 8; i++) bin += String.fromCharCode(h[i]);
  return btoa(bin);
}

function encodeBits(
  raw: Bytes,
  check: number,
  checkBits: number,
  prefix: string,
  group: number
) {
  const totalBits = raw.length * 8 + checkBits;
  const chars: string[] = [];
  for (let i = 0; i < totalBits / 5; i++) {
    let v = 0;
    for (let j = 0; j < 5; j++) {
      const pos = i * 5 + j;
      let bit = 0;
      if (pos < raw.length * 8) bit = (raw[pos >>> 3] >>> (7 - (pos & 7))) & 1;
      else {
        const ci = pos - raw.length * 8;
        bit = (check >>> (checkBits - 1 - ci)) & 1;
      }
      v = (v << 1) | bit;
    }
    chars.push(ALPHABET[v]);
  }
  return formatGroups(chars.join(""), prefix, group);
}

function formatGroups(body: string, prefix: string, group: number) {
  const parts: string[] = [prefix];
  for (let i = 0; i < body.length; i += group)
    parts.push(body.slice(i, i + group));
  return parts.join("-");
}

function decodeBits(
  text: string,
  prefix: string,
  rawBytes: number,
  checkBits: number,
  group: number
) {
  const clean = text.toUpperCase().replace(/[\s-]/g, "");
  const body = clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
  const expectedChars = (rawBytes * 8 + checkBits) / 5;
  if (body.length !== expectedChars) throw new Error("密钥格式或长度不正确");
  let mapped = "";
  for (const ch of body) {
    const c = ch === "O" ? "0" : ch === "I" || ch === "L" ? "1" : ch;
    if (!ALPHABET.includes(c)) throw new Error("密钥包含无效字符");
    mapped += c;
  }
  const raw = new Uint8Array(rawBytes);
  let gotCheck = 0;
  for (let i = 0; i < expectedChars; i++) {
    const v = ALPHABET.indexOf(mapped[i]);
    for (let j = 0; j < 5; j++) {
      const pos = i * 5 + j;
      const bit = (v >>> (4 - j)) & 1;
      if (pos < rawBytes * 8) raw[pos >>> 3] |= bit << (7 - (pos & 7));
      else gotCheck = (gotCheck << 1) | bit;
    }
  }
  return { raw, canonical: formatGroups(mapped, prefix, group) };
}

export type ParsedSecretKey = { raw: Bytes; encoded: string; id: string };

export async function formatSecretKey(raw: Bytes): Promise<string> {
  if (raw.byteLength !== 16) throw new Error("Secret Key 必须为 16 字节");
  const h = await digestBytes(DOMAIN_SK_CHECK, raw);
  const check = ((h[0] << 4) | (h[1] >>> 4)) & 0x0fff;
  return encodeBits(raw, check, 12, "WGN1", 4);
}

export async function parseSecretKey(text: string): Promise<ParsedSecretKey> {
  const dec = decodeBits(text, "WGN1", 16, 12, 4);
  const canonical = await formatSecretKey(dec.raw);
  if (canonical !== dec.canonical) throw new Error("Secret Key 校验位不匹配");
  return {
    raw: dec.raw,
    encoded: canonical,
    id: await fingerprint(DOMAIN_SK_ID, dec.raw),
  };
}

export async function generateSecretKey(): Promise<ParsedSecretKey> {
  return parseSecretKey(await formatSecretKey(random(16)));
}

export async function formatRecoveryKey(raw: Bytes): Promise<string> {
  if (raw.byteLength !== 32) throw new Error("Recovery Key 必须为 32 字节");
  const h = await digestBytes(DOMAIN_RK_CHECK, raw);
  const check = ((h[0] << 6) | (h[1] >>> 2)) & 0x3fff;
  return encodeBits(raw, check, 14, "WGR1", 6);
}

export type ParsedRecoveryKey = { raw: Bytes; encoded: string; id: string };

export async function parseRecoveryKey(
  text: string
): Promise<ParsedRecoveryKey> {
  const dec = decodeBits(text, "WGR1", 32, 14, 6);
  const canonical = await formatRecoveryKey(dec.raw);
  if (canonical !== dec.canonical) throw new Error("Recovery Key 校验位不匹配");
  return {
    raw: dec.raw,
    encoded: canonical,
    id: await fingerprint(DOMAIN_RK_ID, dec.raw),
  };
}

export async function generateRecoveryKey(): Promise<ParsedRecoveryKey> {
  return parseRecoveryKey(await formatRecoveryKey(random(32)));
}

export async function secretKeyId(raw: Bytes): Promise<string> {
  return fingerprint(DOMAIN_SK_ID, raw);
}
export async function recoveryKeyId(raw: Bytes): Promise<string> {
  return fingerprint(DOMAIN_RK_ID, raw);
}
