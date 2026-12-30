import * as v from "valibot";
import { configGroups } from "../core/scope";
import { utf8 } from "../crypto/bytes";
import type { Credentials, Settings } from "./settings";

export const CONFIG_FORMAT = "wugan-sync-config";
export const ENCRYPTED_CONFIG_FORMAT = "wugan-sync-config-encrypted";
const KDF_ITERATIONS = 600_000;
const AAD = utf8("wugan-sync-config-encrypted:v1");

const encryptedSchema = v.object({
  format: v.literal(ENCRYPTED_CONFIG_FORMAT),
  version: v.literal(1),
  kdf: v.literal("PBKDF2-SHA256"),
  iterations: v.literal(KDF_ITERATIONS),
  salt: v.string(),
  iv: v.string(),
  ciphertext: v.string(),
});

function toBase64(bytes: Uint8Array) {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
}
function fromBase64(text: string) {
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    throw new Error("配置文本格式不正确或已损坏");
  }
}
async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage
) {
  const base = await crypto.subtle.importKey(
    "raw",
    utf8(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage]
  );
}
export function isEncryptedConfig(text: string) {
  try {
    const raw: unknown = JSON.parse(text);
    return (
      typeof raw === "object" &&
      raw !== null &&
      Reflect.get(raw, "format") === ENCRYPTED_CONFIG_FORMAT
    );
  } catch {
    return false;
  }
}
export async function encryptConfig(text: string, password: string) {
  if (!password) throw new Error("请输入加密口令");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, KDF_ITERATIONS, "encrypt");
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: AAD },
      key,
      utf8(text)
    )
  );
  return JSON.stringify(
    {
      format: ENCRYPTED_CONFIG_FORMAT,
      version: 1,
      kdf: "PBKDF2-SHA256",
      iterations: KDF_ITERATIONS,
      salt: toBase64(salt),
      iv: toBase64(iv),
      ciphertext: toBase64(ciphertext),
    },
    null,
    2
  );
}
export async function decryptConfig(text: string, password: string) {
  if (!password) throw new Error("该配置已加密，请输入加密口令");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("配置文本格式不正确或已损坏");
  }
  const parsed = v.safeParse(encryptedSchema, raw);
  if (!parsed.success) throw new Error("配置文本格式不正确或已损坏");
  const salt = fromBase64(parsed.output.salt);
  const iv = fromBase64(parsed.output.iv);
  const ciphertext = fromBase64(parsed.output.ciphertext);
  if (salt.length !== 16 || iv.length !== 12)
    throw new Error("配置文本格式不正确或已损坏");
  const key = await deriveKey(
    password,
    salt,
    parsed.output.iterations,
    "decrypt"
  );
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: AAD },
      key,
      ciphertext
    );
  } catch {
    throw new Error("加密口令不正确或配置文本已损坏");
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    throw new Error("配置文本格式不正确或已损坏");
  }
  return importConfig(decoded);
}
export async function importConfigText(
  text: string,
  password = ""
): Promise<ConfigBundle> {
  if (!isEncryptedConfig(text)) return importConfig(text);
  return decryptConfig(text, password);
}

const limit = (min: number, max: number) =>
  v.optional(v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max)));
const scopeSchema = v.object({
  allowPaths: v.optional(v.array(v.string())),
  ignorePrefixes: v.optional(v.array(v.string())),
  ignoreSuffixes: v.optional(v.array(v.string())),
  maxFileSizeMb: limit(1, 4096),
  mobileMaxTextKb: limit(16, 10240),
  mobileMaxAttachmentMb: limit(1, 2048),
  syncObsidianConfig: v.optional(v.boolean()),
  configGroups: v.optional(
    v.object({
      desktop: v.array(v.picklist(configGroups)),
      mobile: v.array(v.picklist(configGroups)),
    })
  ),
});

const bundleSchema = v.object({
  format: v.literal(CONFIG_FORMAT),
  version: v.literal(1),
  exportedAt: v.optional(v.string(), ""),
  scope: v.optional(scopeSchema),
  settings: v.object({
    provider: v.picklist(["s3", "oss", "r2", "webdav"]),
    endpoint: v.string(),
    bucket: v.string(),
    region: v.string(),
    root: v.optional(v.string(), ""),
    background: v.optional(v.boolean(), true),
    virtualHost: v.optional(v.boolean(), false),
  }),
  credentials: v.object({
    accessKeyId: v.string(),
    secretAccessKey: v.string(),
  }),
});

export interface ConfigBundle {
  settings: Settings;
  credentials: Credentials;
}

export function exportConfig(
  settings: Settings,
  credentials: Credentials,
  now = new Date()
): string {
  const scope = v.parse(scopeSchema, settings);
  const payload = {
    scope: Object.values(scope).some((value) => value !== undefined)
      ? scope
      : undefined,
    format: CONFIG_FORMAT,
    version: 1,
    exportedAt: now.toISOString(),
    settings: {
      provider: settings.provider,
      endpoint: settings.endpoint,
      bucket: settings.bucket,
      region: settings.region,
      root: settings.root ?? "",
      background: settings.background !== false,
      virtualHost: settings.virtualHost === true,
    },
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  };
  return JSON.stringify(payload, null, 2);
}

export function importConfig(text: string): ConfigBundle {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("配置文件不是有效的 JSON");
  }
  const parsed = v.safeParse(bundleSchema, raw);
  if (!parsed.success) throw new Error("配置文件格式不正确或版本不受支持");
  const { settings, credentials } = parsed.output;
  if (!settings.endpoint.trim() || !credentials.accessKeyId.trim())
    throw new Error("配置文件缺少必要的连接信息");
  return {
    settings: {
      provider: settings.provider,
      ...parsed.output.scope,
      endpoint: settings.endpoint.trim(),
      bucket: settings.bucket.trim(),
      region: settings.region.trim(),
      root: (settings.root ?? "").trim(),
      background: settings.background !== false,
      virtualHost: settings.virtualHost === true,
    },
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  };
}

export function configFileName(now = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `wugan-sync-config-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}.json`;
}
