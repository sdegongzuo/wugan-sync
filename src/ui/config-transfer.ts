import * as v from "valibot";

import type { Credentials, Settings } from "./settings";

export const CONFIG_FORMAT = "wugan-sync-config";

const bundleSchema = v.object({
  format: v.literal(CONFIG_FORMAT),
  version: v.literal(1),
  exportedAt: v.optional(v.string(), ""),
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
  const payload = {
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
