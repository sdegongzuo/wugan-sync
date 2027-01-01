import { expect, test } from "vitest";
import {
  configFileName,
  decryptConfig,
  encryptConfig,
  exportConfig,
  importConfig,
  importConfigText,
  isEncryptedConfig,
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

test("encryptConfig round-trips with password and hides credentials", async () => {
  const plain = exportConfig(settings, credentials);
  const encrypted = await encryptConfig(plain, "transfer-pass");
  expect(isEncryptedConfig(encrypted)).toBe(true);
  expect(isEncryptedConfig(plain)).toBe(false);
  expect(encrypted).not.toContain(credentials.accessKeyId);
  expect(encrypted).not.toContain(credentials.secretAccessKey);
  expect(encrypted).not.toContain(settings.bucket);
  expect(JSON.parse(encrypted).format).toBe("wugan-sync-config-encrypted");
  expect(await decryptConfig(encrypted, "transfer-pass")).toEqual({
    settings,
    credentials,
  });
  expect(await importConfigText(encrypted, "transfer-pass")).toEqual({
    settings,
    credentials,
  });
});

test("encryptConfig uses a fresh salt and iv each time", async () => {
  const plain = exportConfig(settings, credentials);
  const a = await encryptConfig(plain, "transfer-pass");
  const b = await encryptConfig(plain, "transfer-pass");
  expect(a).not.toBe(b);
  const pa = JSON.parse(a);
  const pb = JSON.parse(b);
  expect(pa.salt).not.toBe(pb.salt);
  expect(pa.iv).not.toBe(pb.iv);
});

test("encrypted config rejects wrong password and tampering", async () => {
  const plain = exportConfig(settings, credentials);
  const encrypted = await encryptConfig(plain, "transfer-pass");
  await expect(decryptConfig(encrypted, "wrong-pass")).rejects.toThrow(
    "加密口令不正确或配置文本已损坏"
  );
  await expect(importConfigText(encrypted)).rejects.toThrow(
    "该配置已加密，请输入加密口令"
  );
  await expect(encryptConfig(plain, "")).rejects.toThrow("请输入加密口令");
  const parsed = JSON.parse(encrypted);
  const bytes = atob(parsed.ciphertext).split("");
  bytes[0] = bytes[0] === "A" ? "B" : "A";
  parsed.ciphertext = btoa(bytes.join(""));
  await expect(
    decryptConfig(JSON.stringify(parsed), "transfer-pass")
  ).rejects.toThrow("加密口令不正确或配置文本已损坏");
  parsed.ciphertext = "!!!";
  await expect(
    decryptConfig(JSON.stringify(parsed), "transfer-pass")
  ).rejects.toThrow("配置文本格式不正确或已损坏");
  parsed.ciphertext = btoa("short");
  parsed.iv = btoa("short");
  await expect(
    decryptConfig(JSON.stringify(parsed), "transfer-pass")
  ).rejects.toThrow("配置文本格式不正确或已损坏");
  await expect(importConfigText(plain)).resolves.toEqual({
    settings,
    credentials,
  });
});

test("scope survives encrypted transfer and excludes unrelated fields", async () => {
  const scope = {
    ignorePrefixes: ["private"],
    allowPaths: ["private/one.md"],
    ignoreSuffixes: [".tmp"],
    maxFileSizeMb: 10,
    mobileMaxTextKb: 32,
    mobileMaxAttachmentMb: 2,
    syncObsidianConfig: false,
    configGroups: { desktop: ["appearance.json" as const], mobile: [] },
  };
  const source = {
    ...settings,
    ...scope,
    pluginIds: { desktop: ["private-plugin"], mobile: [] },
    deviceId: "private-id",
  };
  const plain = exportConfig(source, credentials);
  expect(JSON.parse(plain).scope).toEqual(scope);
  expect(
    (await importConfigText(await encryptConfig(plain, "pass"), "pass"))
      .settings
  ).toEqual({ ...settings, ...scope });
  const legacy = JSON.parse(exportConfig(settings, credentials));
  expect(legacy.scope).toBeUndefined();
  expect(
    importConfig(JSON.stringify({ ...legacy, scope: { ignorePrefixes: [] } }))
      .settings
  ).toEqual({ ...settings, ignorePrefixes: [] });
  for (const invalid of [
    { maxFileSizeMb: 0 },
    { ignorePrefixes: [42] },
    { syncObsidianConfig: "true" },
    { configGroups: { desktop: ["unknown-group"], mobile: [] } },
  ])
    expect(() =>
      importConfig(JSON.stringify({ ...legacy, scope: invalid }))
    ).toThrow();
});
