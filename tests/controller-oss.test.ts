import type { Plugin } from "obsidian";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  vaultV2GenesisPath,
} from "../src/sync/vault-v2";
import { ossTargetKey } from "../src/ui/oss-gate";
import { publicSettings, type Settings } from "../src/ui/settings";

const h = vi.hoisted(() => ({
  buttons: new Map<string, () => void>(),
  notices: [] as string[],
  calls: [] as { url: string; method?: string }[],
  request: null as
    | null
    | ((req: {
        url: string;
        method?: string;
        headers?: unknown;
        body?: unknown;
      }) => Promise<unknown>),
}));

vi.mock("obsidian", () => ({
  ItemView: class {},
  Modal: class {
    contentEl = { createEl: () => ({}), empty: () => {} };
    setTitle() {}
    open() {
      (this as { onOpen?: () => void }).onOpen?.();
    }
    close() {
      (this as { onClose?: () => void }).onClose?.();
    }
  },
  Notice: class {
    constructor(message?: unknown) {
      h.notices.push(String(message ?? ""));
    }
  },
  Platform: {
    isDesktop: false,
    isMobile: false,
    isWin: true,
    isMacOS: false,
    isLinux: false,
    isIosApp: false,
    isAndroidApp: false,
  },
  PluginSettingTab: class {},
  Setting: class {
    addButton(fn: (button: unknown) => void) {
      let label = "";
      const button = {
        setButtonText(value: string) {
          label = value;
          return button;
        },
        setWarning() {
          return button;
        },
        onClick(callback: () => void) {
          h.buttons.set(label, callback);
          return button;
        },
      };
      fn(button);
      return this;
    }
  },
  requestUrl: async (req: {
    url: string;
    method?: string;
    headers?: unknown;
    body?: unknown;
  }) => {
    h.calls.push({ url: req.url, method: req.method });
    if (!h.request) throw new Error("Unexpected request");
    return h.request(req);
  },
}));

import { Controller, readOnlyStatusText } from "../src/ui/controller";

function response(
  status: number,
  body: string | ArrayBuffer,
  headers: Record<string, string> = {}
) {
  const buffer =
    typeof body === "string" ? utf8(body).buffer.slice(0) : body.slice(0);
  return { status, headers, arrayBuffer: buffer };
}

const ossSettings: Settings = publicSettings({
  provider: "oss",
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  bucket: "test-bucket",
  region: "cn-hangzhou",
});

const credentials = { accessKeyId: "ak-test", secretAccessKey: "sk-test" };

function versioningXml(status: "Enabled" | "Suspended" | "Disabled") {
  return `<VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`;
}

function versioningDisabledXml() {
  return "<VersioningConfiguration></VersioningConfiguration>";
}

function listXml(key: string, size: number) {
  return `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><ETag>"vault-etag"</ETag><Size>${size}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>`;
}

function isVaultV2Meta(req: { method?: string; url: string }) {
  const url = new URL(req.url);
  return (
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname.endsWith(`/${vaultV2GenesisPath}`)
  );
}

function isKeyWrapLog(req: { method?: string; url: string }) {
  const url = new URL(req.url);
  return (
    req.method === "GET" && url.pathname.endsWith("/wugan/key-wrap-v2.ndjson")
  );
}

const notFound = () => response(404, "<Error><Code>NoSuchKey</Code></Error>");

let v2Seed: {
  vaultId: string;
  genesisJson: string;
  secretKeyEncoded: string;
  keys: Awaited<ReturnType<typeof commitPreparedVaultV2>>["session"]["keys"];
  authKey: CryptoKey;
  pin: NonNullable<Awaited<ReturnType<StateStore["getV2VaultPin"]>>>;
};

beforeAll(async () => {
  const remote = new FakeRemoteStore() as FakeRemoteStore & {
    bucketVersioning?: () => Promise<
      "disabled" | "enabled" | "suspended" | "unknown"
    >;
  };
  remote.supportsAppendObject = true;
  remote.bucketVersioning = async () => "disabled";
  const st = await StateStore.open(`ctrl-oss-seed-${crypto.randomUUID()}`);
  const { draft } = await prepareVaultV2Draft({
    state: st,
    password: "pw",
    updateMode: "oss-append-log",
    deviceId: "seed-dev",
    targetKey: ossTargetKey(ossSettings),
  });
  const out = await commitPreparedVaultV2({
    remote,
    state: st,
    password: "pw",
  });
  const pin = await st.getV2VaultPin();
  const authKey = await st.getV2AuthKey();
  if (!pin || !authKey) throw new Error("seed v2 pin/authKey missing");
  v2Seed = {
    vaultId: out.session.vaultId,
    genesisJson: draft.genesisJson,
    secretKeyEncoded: draft.secretKeyEncoded,
    keys: out.session.keys,
    authKey,
    pin,
  };
  st.close();
}, 30_000);

function makeController(
  state: StateStore,
  appId: string,
  settings: Partial<Settings> = ossSettings
) {
  const app = {
    appId,
    vault: {
      configDir: ".obsidian",
      adapter: {},
      getFiles: () => [],
      getAbstractFileByPath: () => null,
    },
  };
  const plugin = {
    app,
    loadData: vi.fn(async () => publicSettings(settings)),
    saveData: vi.fn(async () => {}),
  } as unknown as Plugin;
  const controller = new Controller(plugin, appId, state);
  const internal = controller as unknown as {
    settings: Settings;
    credentials: { accessKeyId: string; secretAccessKey: string };
    restore: () => Promise<void>;
    engine?: { writeBlockedReason?: string };
    rawSettings: Settings;
  };
  internal.settings = publicSettings(settings);
  internal.credentials = { ...credentials };
  return { controller, plugin, internal };
}

async function seedV2Session(state: StateStore) {
  await state.commit({ vaultId: v2Seed.vaultId });
  await state.setKeys(v2Seed.keys);
  await state.setV2AuthKey(v2Seed.authKey);
  await state.commitV2Pin({
    vaultId: v2Seed.pin.vaultId,
    genesisSha256: v2Seed.pin.genesisSha256,
    keyVersion: v2Seed.pin.minKeyVersion,
    effectiveWrapSha256: v2Seed.pin.effectiveWrapSha256,
    ...(v2Seed.pin.wrapHistory ? { wrapHistory: v2Seed.pin.wrapHistory } : {}),
    ...(v2Seed.pin.epoch !== undefined ? { epoch: v2Seed.pin.epoch } : {}),
    ...(v2Seed.pin.epochId !== undefined
      ? { epochId: v2Seed.pin.epochId }
      : {}),
    expectedPrior: null,
  });
  await state.setProtocolVersion(2);
  await state.setCredentials(credentials);
  return v2Seed;
}

function serveExistingV2(req: { method?: string; url: string }) {
  const url = new URL(req.url);
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname.endsWith("/wugan/vault.json")
  )
    return notFound();
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname.endsWith("/wugan/admission.ndjson")
  )
    return notFound();
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname.endsWith("/wugan/admission-bootstrap.lock")
  )
    return notFound();
  if (isVaultV2Meta(req)) {
    const bytes = utf8(v2Seed.genesisJson).buffer.slice(0);
    return response(200, bytes, {
      ETag: '"v2-etag"',
      "Content-Length": String(bytes.byteLength),
      "Last-Modified": "2026-01-01T00:00:00.000Z",
    });
  }
  if (isKeyWrapLog(req)) return notFound();
  return null;
}

async function waitForButton(label: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const button = h.buttons.get(label);
    if (button) return button;
    if (Date.now() > deadline)
      throw new Error(`Missing modal button: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  h.buttons.clear();
  h.notices.length = 0;
  h.calls.length = 0;
  h.request = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("OSS restore no longer requires removed experimental risk acknowledgement", async () => {
  const state = await StateStore.open(`ctrl-oss-risk-${crypto.randomUUID()}`);
  const { vaultId } = await seedV2Session(state);
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    if (req.method === "GET" && req.url.includes("versioning"))
      return response(200, versioningDisabledXml());
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-risk",
    ossSettings
  );
  await internal.restore();
  expect(internal.engine).toBeDefined();
  expect(internal.engine?.writeBlockedReason).toBeUndefined();
  expect(controller.statusSummary()).not.toContain("需确认 OSS 风险");
  expect(h.calls.some((call) => call.url.includes("versioning"))).toBe(true);
  expect(await state.getKeys()).toBeDefined();
  expect(await state.getCredentials()).toEqual(credentials);
  expect(await state.getVaultId()).toBe(vaultId);
  state.close();
}, 15000);

test("OSS unknown versioning restore waits for confirmation and preserves state", async () => {
  const state = await StateStore.open(
    `ctrl-oss-unknown-${crypto.randomUUID()}`
  );
  await seedV2Session(state);
  h.request = async (req) => {
    if (req.method === "GET" && req.url.includes("versioning"))
      return response(403, "<Error><Code>AccessDenied</Code></Error>");
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-unknown",
    ossSettings
  );
  await internal.restore();
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0].url).toContain("versioning");
  expect(controller.statusSummary()).toContain("需确认 OSS 版本控制");
  expect(internal.engine).toBeUndefined();
  expect(await state.getKeys()).toBeDefined();
  expect(await state.getCredentials()).toEqual(credentials);
  state.close();
}, 15000);

test("OSS unknown versioning with matching target acknowledgement resumes experimental sync", async () => {
  const state = await StateStore.open(
    `ctrl-oss-unknown-ack-${crypto.randomUUID()}`
  );
  await seedV2Session(state);
  await state.setOssUnknownVersioningAck(
    ossTargetKey(publicSettings(ossSettings))
  );
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    if (req.method === "GET" && req.url.includes("versioning"))
      return response(403, "<Error><Code>AccessDenied</Code></Error>");
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-unknown-ack",
    ossSettings
  );
  await internal.restore();
  expect(internal.engine).toBeDefined();
  expect(internal.engine?.writeBlockedReason).toBeUndefined();
  expect(controller.statusSummary()).not.toContain("OSS 只读");
  state.close();
}, 15000);

test("OSS enabled and suspended buckets unlock read-only and expose no write path", async () => {
  for (const status of ["Enabled", "Suspended"] as const) {
    const state = await StateStore.open(
      `ctrl-oss-v-${status}-${crypto.randomUUID()}`
    );
    await seedV2Session(state);
    h.calls.length = 0;
    h.request = async (req) => {
      const v2Resp = serveExistingV2(req);
      if (v2Resp) return v2Resp;
      if (req.method === "GET" && req.url.includes("versioning"))
        return response(200, versioningXml(status));
      throw new Error(`Unexpected request ${req.url}`);
    };
    const { controller, internal } = makeController(
      state,
      `ctrl-oss-v-${status}`,
      ossSettings
    );
    await internal.restore();
    expect(internal.engine?.writeBlockedReason).toContain(
      status === "Enabled" ? "已开启" : "已暂停"
    );
    expect(controller.statusSummary()).toContain("OSS 只读（暂停写入）");
    expect(controller.statusSummary()).toContain("只读，已暂停云端写入");
    expect(h.calls.some((c) => c.url.includes("versioning"))).toBe(true);
    state.close();
  }
}, 15000);

test("只读状态栏文案按存储 provider 区分（OSS / WebDAV / S3 / R2）", () => {
  expect(readOnlyStatusText("oss")).toBe("☁ OSS 只读（暂停写入）");
  expect(readOnlyStatusText("webdav")).toBe("☁ WebDAV 只读（暂停写入）");
  expect(readOnlyStatusText("s3")).toBe("☁ S3 只读（暂停写入）");
  expect(readOnlyStatusText("r2")).toBe("☁ R2 只读（暂停写入）");
});

test("read-only OSS blocks change password without remote writes or pausing", async () => {
  const state = await StateStore.open(`ctrl-oss-pw-ro-${crypto.randomUUID()}`);
  await seedV2Session(state);
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    if (req.method === "GET" && req.url.includes("versioning"))
      return response(200, versioningXml("Enabled"));
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-pw-ro",
    ossSettings
  );
  await internal.restore();
  expect(internal.engine?.writeBlockedReason).toContain("已开启");
  h.calls.length = 0;
  h.notices.length = 0;
  controller.changePassword();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(h.calls).toEqual([]);
  expect(h.notices.join("")).toContain("已开启");
  expect(internal.engine).toBeDefined();
  state.close();
}, 15000);

test("enable existing OSS v2 repository no longer requires experimental risk acknowledgement", async () => {
  const state = await StateStore.open(
    `ctrl-oss-enable-risk-${crypto.randomUUID()}`
  );
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.has("versioning"))
      return response(200, versioningDisabledXml());
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal, plugin } = makeController(
    state,
    "ctrl-oss-enable-risk",
    ossSettings
  );
  await controller.enable(publicSettings(ossSettings), credentials, "pw", {
    secretKeyText: v2Seed.secretKeyEncoded,
  });
  expect(internal.engine).toBeDefined();
  expect(internal.engine?.writeBlockedReason).toBeUndefined();
  expect(plugin.saveData).toHaveBeenCalledTimes(1);
  expect(await state.getVaultId()).toBe(v2Seed.vaultId);
  expect(await state.getKeys()).toBeDefined();
  expect(h.notices.join("")).not.toContain("实验性");
  state.close();
}, 15000);

test("enable existing OSS v2 repository in versioned bucket unlocks read-only", async () => {
  const state = await StateStore.open(
    `ctrl-oss-enable-ro-${crypto.randomUUID()}`
  );
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.has("versioning"))
      return response(200, versioningXml("Enabled"));
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal, plugin } = makeController(
    state,
    "ctrl-oss-enable-ro",
    ossSettings
  );
  await controller.enable(publicSettings(ossSettings), credentials, "pw", {
    secretKeyText: v2Seed.secretKeyEncoded,
  });
  expect(internal.engine?.writeBlockedReason).toContain("已开启");
  expect(controller.statusSummary()).toContain("只读");
  expect(plugin.saveData).toHaveBeenCalledTimes(1);
  expect(await state.getVaultId()).toBe(v2Seed.vaultId);
  expect(await state.getKeys()).toBeDefined();
  state.close();
}, 15000);

test("enable existing OSS v2 repository with unknown versioning requires explicit confirmation", async () => {
  const state = await StateStore.open(
    `ctrl-oss-enable-unknown-${crypto.randomUUID()}`
  );
  const size = utf8(v2Seed.genesisJson).byteLength;
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.has("versioning"))
      return response(403, "<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "GET" && url.searchParams.get("list-type") === "2")
      return response(200, listXml(vaultV2GenesisPath, size));
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-enable-unknown",
    ossSettings
  );
  const enabling = controller.enable(
    publicSettings(ossSettings),
    credentials,
    "pw",
    { secretKeyText: v2Seed.secretKeyEncoded }
  );
  const confirm = await waitForButton("了解风险并继续使用");
  confirm();
  await enabling;
  const ack = await state.getOssUnknownVersioningAck();
  expect(ack?.target).toBe(ossTargetKey(publicSettings(ossSettings)));
  expect(internal.engine?.writeBlockedReason).toBeUndefined();
  expect(await state.getVaultId()).toBe(v2Seed.vaultId);
  expect(await state.getKeys()).toBeDefined();
  state.close();
}, 15000);

test("cancel unknown versioning confirmation rejects enable without saving state", async () => {
  const state = await StateStore.open(
    `ctrl-oss-enable-cancel-${crypto.randomUUID()}`
  );
  const size = utf8(v2Seed.genesisJson).byteLength;
  h.request = async (req) => {
    const v2Resp = serveExistingV2(req);
    if (v2Resp) return v2Resp;
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.has("versioning"))
      return response(403, "<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "GET" && url.searchParams.get("list-type") === "2")
      return response(200, listXml(vaultV2GenesisPath, size));
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, plugin } = makeController(
    state,
    "ctrl-oss-enable-cancel",
    ossSettings
  );
  const enabling = controller.enable(
    publicSettings(ossSettings),
    credentials,
    "pw",
    { secretKeyText: v2Seed.secretKeyEncoded }
  );
  const cancel = await waitForButton("取消");
  cancel();
  await expect(enabling).rejects.toThrow("未确认 OSS 版本控制状态");
  expect(await state.getOssUnknownVersioningAck()).toBeUndefined();
  expect(await state.getKeys()).toBeUndefined();
  expect(await state.getCredentials()).toBeUndefined();
  expect(await state.getVaultId()).toBeUndefined();
  expect(plugin.saveData).not.toHaveBeenCalled();
  state.close();
}, 15000);

test("OSS legacy v1 restore is fail-closed blocked without starting sync or remote calls", async () => {
  const state = await StateStore.open(
    `ctrl-oss-v1-block-${crypto.randomUUID()}`
  );
  const { meta, keys } = await createVault("pw");
  await state.commit({ vaultId: meta.vaultId });
  await state.setKeys(keys);
  await state.setCredentials(credentials);
  const { controller, internal } = makeController(
    state,
    "ctrl-oss-v1-block",
    ossSettings
  );
  await internal.restore();
  expect(internal.engine).toBeUndefined();
  expect(controller.isLocked()).toBe(true);
  expect(h.calls).toEqual([]);
  expect(h.notices.join("")).toContain("已停止 v1 常规同步");
  state.close();
}, 15000);

test("OSS v1-only enable rejects upgrade when versioning is unknown with zero remote writes", async () => {
  const state = await StateStore.open(
    `ctrl-oss-v1-unknown-${crypto.randomUUID()}`
  );
  const { meta } = await createVault("pw");
  const metaBytes = utf8(JSON.stringify(meta)).buffer.slice(0);
  h.request = async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.has("versioning"))
      return response(403, "<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "GET" && url.searchParams.get("list-type") === "2")
      return response(200, listXml("wugan/vault.json", metaBytes.byteLength));
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      url.pathname.endsWith(`/${vaultV2GenesisPath}`)
    )
      return notFound();
    if (
      req.method === "GET" &&
      url.pathname.endsWith("/wugan/vault-meta.ndjson")
    )
      return notFound();
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      url.pathname.endsWith("/wugan/vault.json")
    )
      return response(200, metaBytes, {
        ETag: '"vault-etag"',
        "Content-Length": String(metaBytes.byteLength),
        "Last-Modified": "2026-01-01T00:00:00.000Z",
      });
    throw new Error(`Unexpected request ${req.url}`);
  };
  const { controller, plugin } = makeController(
    state,
    "ctrl-oss-v1-unknown",
    ossSettings
  );
  await expect(
    controller.enable(publicSettings(ossSettings), credentials, "pw")
  ).rejects.toThrow("已停止 v1 常规同步");
  expect(h.calls.some((call) => call.method === "PUT")).toBe(false);
  expect(plugin.saveData).not.toHaveBeenCalled();
  state.close();
}, 15000);

test("OSS restore with missing credentials locks explicitly without probing versioning", async () => {
  const appId = `ctrl-oss-missing-cred-${crypto.randomUUID()}`;
  const state = await StateStore.open(appId);
  await seedV2Session(state);
  const { controller, internal } = makeController(state, appId, ossSettings);
  internal.credentials = { accessKeyId: "", secretAccessKey: "" };
  await internal.restore();
  expect(h.calls).toEqual([]);
  expect(h.notices.join("")).toContain("未读取到存储凭据");
  expect(controller.statusSummary()).toContain("缺少存储凭据");
  expect(controller.statusSummary()).toContain("未读取到存储凭据");
  expect(controller.statusSummary()).not.toContain("需确认 OSS 版本控制");
  expect(internal.engine).toBeUndefined();
  expect(await state.getKeys()).toBeDefined();
  expect(await state.getVaultId()).toBeDefined();
  state.close();
}, 15000);

test("OSS testConnection and enable reject missing credentials without network requests", async () => {
  const state = await StateStore.open(
    `ctrl-oss-test-missing-${crypto.randomUUID()}`
  );
  const { controller, internal, plugin } = makeController(
    state,
    "ctrl-oss-test-missing",
    ossSettings
  );
  const result = await controller.testConnection(ossSettings, {
    accessKeyId: "",
    secretAccessKey: "",
  });
  expect(result.ok).toBe(false);
  expect(result.message).toContain("未读取到存储凭据");
  expect(controller.getLastProbeReport?.()?.errorCode).toBe(
    "missing-credentials"
  );
  await expect(
    controller.enable(
      ossSettings,
      { accessKeyId: "", secretAccessKey: "" },
      "pw"
    )
  ).rejects.toThrow("未读取到存储凭据");
  expect(h.calls).toEqual([]);
  expect(plugin.saveData).not.toHaveBeenCalled();
  expect(internal.engine).toBeUndefined();
  state.close();
}, 15000);

test.each([
  [
    "InvalidAccessKeyId 401",
    async () => response(401, "<Error><Code>InvalidAccessKeyId</Code></Error>"),
    "AccessKey ID 无效",
  ],
  [
    "SignatureDoesNotMatch 403",
    async () =>
      response(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>"),
    "AccessKey Secret 不正确",
  ],
  [
    "RequestTimeTooSkewed 403",
    async () =>
      response(403, "<Error><Code>RequestTimeTooSkewed</Code></Error>"),
    "校准系统时间",
  ],
  [
    "network timeout",
    async () => {
      throw new Error("Failed to fetch");
    },
    "网络异常",
  ],
  [
    "malformed 200 XML",
    async () => response(200, "<NotVersioning/>"),
    "响应格式异常",
  ],
] as const)(
  "OSS restore classifies versioning failure %s without unknown acknowledgement path",
  async (_label, reply, expected) => {
    const appId = `ctrl-oss-ver-fail-${crypto.randomUUID()}`;
    const state = await StateStore.open(appId);
    await seedV2Session(state);
    h.request = async (req) => {
      if (req.method === "GET" && req.url.includes("versioning"))
        return await reply();
      throw new Error(`Unexpected request ${req.url}`);
    };
    const { controller, internal } = makeController(state, appId, ossSettings);
    await internal.restore();
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.calls.every((call) => call.url.includes("versioning"))).toBe(true);
    expect(controller.statusSummary()).toContain("需处理");
    expect(controller.statusSummary()).toContain(expected);
    expect(controller.statusSummary()).not.toContain("需确认 OSS 版本控制");
    expect(h.notices.join("")).toContain(expected);
    expect(internal.engine).toBeUndefined();
    expect(await state.getKeys()).toBeDefined();
    expect(await state.getVaultId()).toBeDefined();
    state.close();
  },
  15000
);
