import { expect, test } from "vitest";
import {
  configFileName,
  exportConfig,
  importConfig,
} from "../src/ui/config-transfer";

const settings = {
  provider: "oss" as const,
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  bucket: "notes",
  region: "cn-hangzhou",
  root: "sync",
  background: true,
  virtualHost: true,
};
const credentials = {
  accessKeyId: "AKID-example",
  secretAccessKey: "secret-example",
};

test("exportConfig round-trips through importConfig", () => {
  const now = new Date("2026-12-29T08:00:00Z");
  const text = exportConfig(settings, credentials, now);
  const parsed = JSON.parse(text);
  expect(parsed.format).toBe("wugan-sync-config");
  expect(parsed.version).toBe(1);
  expect(parsed.settings).toEqual(settings);
  expect(parsed.credentials).toEqual(credentials);
  expect(importConfig(text)).toEqual({ settings, credentials });
  expect(configFileName(now)).toBe("wugan-sync-config-20261229.json");
});

test("exportConfig omits sync password and local keys", () => {
  const text = exportConfig(settings, credentials);
  const parsed = JSON.parse(text);
  expect(Object.keys(parsed).sort()).toEqual([
    "credentials",
    "exportedAt",
    "format",
    "settings",
    "version",
  ]);
  expect(Object.keys(parsed.credentials).sort()).toEqual([
    "accessKeyId",
    "secretAccessKey",
  ]);
});

test("importConfig normalizes defaults and trims fields", () => {
  const text = JSON.stringify({
    format: "wugan-sync-config",
    version: 1,
    settings: {
      provider: "webdav",
      endpoint: " https://dav.example.com ",
      bucket: "",
      region: "",
      root: " /sync ",
    },
    credentials: { accessKeyId: "user", secretAccessKey: "pass" },
  });
  expect(importConfig(text)).toEqual({
    settings: {
      provider: "webdav",
      endpoint: "https://dav.example.com",
      bucket: "",
      region: "",
      root: "/sync",
      background: true,
      virtualHost: false,
    },
    credentials: { accessKeyId: "user", secretAccessKey: "pass" },
  });
});

test("importConfig rejects malformed or unsupported payloads", () => {
  expect(() => importConfig("not json")).toThrow("不是有效的 JSON");
  expect(() => importConfig("{}")).toThrow("格式不正确");
  expect(() =>
    importConfig(
      JSON.stringify({
        format: "wugan-sync-config",
        version: 2,
        settings,
        credentials,
      })
    )
  ).toThrow("格式不正确");
  expect(() =>
    importConfig(
      JSON.stringify({
        format: "wugan-sync-config",
        version: 1,
        settings: { ...settings, provider: "ftp" },
        credentials,
      })
    )
  ).toThrow("格式不正确");
  expect(() =>
    importConfig(
      JSON.stringify({
        format: "wugan-sync-config",
        version: 1,
        settings: { ...settings, endpoint: " " },
        credentials,
      })
    )
  ).toThrow("缺少必要的连接信息");
  expect(() =>
    importConfig(
      JSON.stringify({
        format: "wugan-sync-config",
        version: 1,
        settings,
        credentials: { accessKeyId: "", secretAccessKey: "x" },
      })
    )
  ).toThrow("缺少必要的连接信息");
});
