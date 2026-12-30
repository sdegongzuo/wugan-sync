import type { App, Plugin, Setting } from "obsidian";
import { describe, expect, test, vi } from "vitest";

vi.mock("obsidian", () => ({
  Modal: class {},
  Notice: class {},
  Platform: { isMobileApp: false },
  PluginSettingTab: class {
    app: unknown;
    plugin: unknown;
    containerEl = {};
    constructor(app: unknown, plugin: unknown) {
      this.app = app;
      this.plugin = plugin;
    }
    hide() {}
  },
  Setting: class {},
}));

import {
  publicSettings,
  SettingsTab,
  scopeRulesSummary,
} from "../src/ui/settings";

const collapsibleKeys = [
  "ignorePrefixes",
  "ignoreSuffixes",
  "allowPaths",
  "maxFileSizeMb",
  "mobileMaxTextKb",
  "mobileMaxAttachmentMb",
];

function createTab(app = { appId: "vault-test" } as unknown as App) {
  const settings = publicSettings({});
  const update = vi.fn();
  const tab = new SettingsTab(app, {} as Plugin, {
    settings,
    credentials: { accessKeyId: "", secretAccessKey: "" },
    desktop: true,
    isLocked: () => false,
    statusSummary: () => "已同步",
    testConnection: async () => ({ ok: true, message: "ok" }),
    enable: async () => {},
    applyScope: async () => {},
    changePassword: () => {},
    lock: async () => {},
    clean: () => {},
    clearIsolationBlock: async () => {},
    resetLocalIndex: async () => {},
    unbindRemote: async () => {},
  });
  (tab as unknown as { update: () => void }).update = update;
  return { tab, update };
}

test("saving scope and reopening settings preserve the edited credential pair", async () => {
  const secrets = new Map<string, string>();
  const setSecret = vi.fn((id: string, value: string) =>
    secrets.set(id, value)
  );
  const app = {
    appId: "vault-test",
    secretStorage: {
      getSecret: (id: string) => secrets.get(id) ?? null,
      setSecret,
    },
  } as unknown as App;
  const { tab } = createTab(app);
  const internal = tab as unknown as {
    draft: { endpoint: string };
    actions: { credentials: { accessKeyId: string; secretAccessKey: string } };
    saveScope: () => void;
    resolvedCredentials: () => { accessKeyId: string; secretAccessKey: string };
    renderLegacy: () => void;
  };
  internal.actions.credentials = {
    accessKeyId: "old-id",
    secretAccessKey: "old-secret",
  };
  secrets.set("new-id-ref", "new-id");
  secrets.set("new-secret-ref", "new-secret");
  tab.setControlValue("accessKeyId", "new-id-ref");
  tab.setControlValue("secretAccessKey", "new-secret-ref");
  internal.draft.endpoint = "https://new.example";
  internal.renderLegacy = vi.fn();
  internal.saveScope();
  await Promise.resolve();
  tab.display();
  expect(internal.draft.endpoint).toBe("https://new.example");
  expect(internal.resolvedCredentials()).toEqual({
    accessKeyId: "new-id",
    secretAccessKey: "new-secret",
  });
  expect(setSecret).not.toHaveBeenCalled();
});

test("closing and reopening restores active credentials over stale fixed secrets", () => {
  const secrets = new Map<string, string>();
  const setSecret = vi.fn((id: string, value: string) =>
    secrets.set(id, value)
  );
  const app = {
    appId: "vault-test",
    secretStorage: {
      getSecret: (id: string) => secrets.get(id) ?? null,
      setSecret,
    },
  } as unknown as App;
  const { tab } = createTab(app);
  const internal = tab as unknown as {
    draft: { endpoint: string; ignorePrefixes: string[] };
    actions: {
      settings: { endpoint: string; ignorePrefixes: string[] };
      credentials: { accessKeyId: string; secretAccessKey: string };
    };
    resolvedCredentials: () => { accessKeyId: string; secretAccessKey: string };
    renderLegacy: () => void;
  };
  internal.renderLegacy = vi.fn();
  internal.draft.endpoint = "https://unsaved.example";
  tab.setControlValue("accessKeyId", "unsaved-ref");
  tab.hide();
  internal.actions.settings = {
    ...internal.actions.settings,
    endpoint: "https://current.example",
    ignorePrefixes: ["external"],
  };
  internal.actions.credentials = {
    accessKeyId: "current-id",
    secretAccessKey: "current-secret",
  };
  secrets.set("wugan-vaulttest-access-key-id", "other-id");
  secrets.set("wugan-vaulttest-secret-access-key", "other-secret");
  tab.display();
  expect(internal.draft.endpoint).toBe("https://current.example");
  expect(internal.draft.ignorePrefixes).toEqual(["external"]);
  expect(internal.resolvedCredentials()).toEqual(internal.actions.credentials);
  expect(setSecret).toHaveBeenCalledWith(
    "wugan-vaulttest-access-key-id",
    "current-id"
  );
  expect(setSecret).toHaveBeenCalledWith(
    "wugan-vaulttest-secret-access-key",
    "current-secret"
  );
});

function visible(item: { visible?: boolean | (() => boolean) }) {
  if (typeof item.visible === "function") return item.visible();
  return item.visible !== false;
}

describe("SettingsTab sync scope collapse", () => {
  test("scopeRulesSummary formats defaults and custom rules", () => {
    expect(scopeRulesSummary({})).toBe(
      "未设自定义忽略；本机上限 100 MB，移动端文本 512 KB / 附件 5 MB"
    );
    expect(
      scopeRulesSummary({
        ignorePrefixes: ["archive", "tmp"],
        ignoreSuffixes: [".log"],
        allowPaths: ["archive/keep.md"],
        maxFileSizeMb: 200,
        mobileMaxTextKb: 1024,
        mobileMaxAttachmentMb: 12,
      })
    ).toBe(
      "已设 3 条忽略、1 条放行；本机上限 200 MB，移动端文本 1024 KB / 附件 12 MB"
    );
  });

  test("OSS is labelled experimental and risk warning is visible only for OSS", () => {
    const { tab } = createTab();
    const providerOptions = () => {
      const defs = tab.getSettingDefinitions();
      const provider = defs.find(
        (item) => "control" in item && item.control?.key === "provider"
      );
      if (!(provider && "control" in provider && provider.control))
        return undefined;
      const control = provider.control;
      return "options" in control
        ? (control.options as Record<string, string>)
        : undefined;
    };
    const riskDef = () => {
      const defs = tab.getSettingDefinitions();
      return defs.find(
        (item) => "name" in item && item.name === "阿里云 OSS（实验性）风险提示"
      );
    };
    expect(providerOptions()?.oss).toBe("阿里云 OSS（实验性）");
    expect(visible(riskDef() as never)).toBe(false);
    tab.setControlValue("provider", "oss");
    const risk = riskDef();
    expect(visible(risk as never)).toBe(true);
    const desc = risk && "desc" in risk ? risk.desc : "";
    expect(desc).toContain("推荐生产使用 S3 / Cloudflare R2 / WebDAV");
    expect(desc).toContain("并发修改口令不安全");
    expect(desc).toContain("迟到写入");
  });

  test("scope rules are collapsed by default, toggle in place, and reset on hide", () => {
    const { tab, update } = createTab();
    const inspect = () => {
      const defs = tab.getSettingDefinitions();
      const byKey = new Map<string, (typeof defs)[number]>();
      for (const item of defs) {
        if ("control" in item && item.control)
          byKey.set(item.control.key, item);
      }
      const toggle = defs.find(
        (item) => "id" in item && item.id === "scope-rules-toggle"
      );
      const saveRow = defs.find(
        (item) => "name" in item && item.name === "同步范围 · 应用"
      );
      return { byKey, toggle, saveRow };
    };

    const initial = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(initial.byKey.get(key) as never)).toBe(false);
    }
    expect(visible(initial.byKey.get("syncObsidianConfig") as never)).toBe(
      true
    );
    expect(visible(initial.saveRow as never)).toBe(true);
    expect(
      initial.toggle && "desc" in initial.toggle ? initial.toggle.desc : ""
    ).toBe("未设自定义忽略；本机上限 100 MB，移动端文本 512 KB / 附件 5 MB");

    const triggerToggle = (item: unknown) => {
      let label = "";
      let click: (() => void) | undefined;
      const setting = {
        addButton(
          cb: (b: {
            setButtonText: (t: string) => { onClick: (fn: () => void) => void };
          }) => void
        ) {
          cb({
            setButtonText(t: string) {
              label = t;
              return {
                onClick(fn: () => void) {
                  click = fn;
                },
              };
            },
          });
          return setting;
        },
      };
      (item as { render: (s: Setting) => void }).render(
        setting as unknown as Setting
      );
      return { label, click: () => click?.() };
    };

    const closed = triggerToggle(initial.toggle);
    expect(closed.label).toBe("展开");
    closed.click();
    expect(update).toHaveBeenCalledTimes(1);

    const expanded = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(expanded.byKey.get(key) as never)).toBe(true);
    }
    tab.setControlValue("ignorePrefixes", "archive\n旧资料");
    tab.setControlValue("maxFileSizeMb", 256);

    const open = triggerToggle(expanded.toggle);
    expect(open.label).toBe("收起");
    open.click();
    expect(update).toHaveBeenCalledTimes(2);

    const collapsedAgain = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(collapsedAgain.byKey.get(key) as never)).toBe(false);
    }
    expect(
      collapsedAgain.toggle && "desc" in collapsedAgain.toggle
        ? collapsedAgain.toggle.desc
        : ""
    ).toBe("已设 2 条忽略；本机上限 256 MB，移动端文本 512 KB / 附件 5 MB");

    triggerToggle(collapsedAgain.toggle).click();
    expect(visible(inspect().byKey.get("ignorePrefixes") as never)).toBe(true);
    tab.hide();
    expect(visible(inspect().byKey.get("ignorePrefixes") as never)).toBe(false);
  });
});
