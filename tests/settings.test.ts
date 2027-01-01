import type { App, Plugin, Setting, SettingDefinitionItem } from "obsidian";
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

type GroupItem = {
  id?: string;
  name?: string;
  desc?: unknown;
  visible?: boolean | (() => boolean);
  control?: { key: string; options?: Record<string, string> };
  render?: (s: Setting) => void;
};

function flatten(defs: SettingDefinitionItem[]): GroupItem[] {
  const result: GroupItem[] = [];
  for (const item of defs) {
    if ("type" in item && item.type === "group") {
      for (const child of item.items ?? []) {
        result.push(child as GroupItem);
      }
    } else {
      result.push(item as GroupItem);
    }
  }
  return result;
}

function visible(item: { visible?: boolean | (() => boolean) } | undefined) {
  if (!item) return false;
  if (typeof item.visible === "function") return item.visible();
  return item.visible !== false;
}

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

describe("SettingsTab grouped single-source schema", () => {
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

  test("groups are structured in logical order with recovery at the end", () => {
    const { tab } = createTab();
    const defs = tab.getSettingDefinitions();
    const groupIds = defs.map((entry) =>
      "type" in entry && entry.type === "group" ? entry.id : ""
    );
    expect(groupIds).toEqual([
      "status",
      "connection",
      "behavior",
      "scope",
      "scope-rules",
      "security",
      "transfer",
      "advanced",
    ]);
  });

  test("OSS environment hint is visible only for OSS", () => {
    const { tab } = createTab();
    const items = () => flatten(tab.getSettingDefinitions());
    const provider = items().find((item) => item.control?.key === "provider");
    expect(provider?.control?.options?.oss).toBe("阿里云 OSS");
    expect(visible(items().find((i) => i.id === "oss-env-hint"))).toBe(false);
    tab.setControlValue("provider", "oss");
    const risk = items().find((i) => i.id === "oss-env-hint");
    expect(visible(risk)).toBe(true);
    const desc = String(risk?.desc ?? "");
    expect(desc).toContain("AppendObject");
    expect(desc).toContain("版本控制");
    expect(desc).toContain("oss:GetBucketVersioning");
    expect(desc).toContain("WORM");
  });

  test("scope rules are collapsed by default, toggle in place, and reset on hide", () => {
    const { tab, update } = createTab();
    const inspect = () => {
      const items = flatten(tab.getSettingDefinitions());
      const byKey = new Map<string, GroupItem>();
      for (const item of items) {
        if (item.control) byKey.set(item.control.key, item);
      }
      const toggle = items.find((item) => item.id === "scope-rules-toggle");
      const saveRow = items.find((item) => item.id === "scope-apply");
      return { byKey, toggle, saveRow };
    };

    const initial = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(initial.byKey.get(key))).toBe(false);
    }
    expect(visible(initial.byKey.get("syncObsidianConfig"))).toBe(true);
    expect(visible(initial.toggle)).toBe(true);
    expect(visible(initial.saveRow)).toBe(false);
    expect(initial.toggle?.desc).toBe(
      "未设自定义忽略；本机上限 100 MB，移动端文本 512 KB / 附件 5 MB"
    );

    const triggerToggle = (item: GroupItem | undefined) => {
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
      item?.render?.(setting as unknown as Setting);
      return { label, click: () => click?.() };
    };

    const closed = triggerToggle(initial.toggle);
    expect(closed.label).toBe("展开");
    closed.click();
    expect(update).toHaveBeenCalledTimes(1);

    const expanded = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(expanded.byKey.get(key))).toBe(true);
    }
    tab.setControlValue("ignorePrefixes", "archive\n旧资料");
    tab.setControlValue("maxFileSizeMb", 256);

    const open = triggerToggle(expanded.toggle);
    expect(open.label).toBe("收起");
    open.click();
    expect(update).toHaveBeenCalledTimes(2);

    const collapsedAgain = inspect();
    for (const key of collapsibleKeys) {
      expect(visible(collapsedAgain.byKey.get(key))).toBe(false);
    }
    expect(collapsedAgain.toggle?.desc).toBe(
      "已设 2 条忽略；本机上限 256 MB，移动端文本 512 KB / 附件 5 MB"
    );

    triggerToggle(collapsedAgain.toggle).click();
    expect(visible(inspect().byKey.get("ignorePrefixes"))).toBe(true);
    tab.hide();
    expect(visible(inspect().byKey.get("ignorePrefixes"))).toBe(false);
  });

  test("behavior toggles save immediately without committing unsaved rules and hide config picker when disabled", async () => {
    const saved: Array<Record<string, unknown>> = [];
    const actions: ConstructorParameters<typeof SettingsTab>[2] = {
      settings: publicSettings({}),
      credentials: { accessKeyId: "", secretAccessKey: "" },
      desktop: true,
      isLocked: () => false,
      statusSummary: () => "已同步",
      testConnection: async () => ({ ok: true, message: "ok" }),
      enable: async () => {},
      applyScope: async (next) => {
        saved.push({
          background: next.background,
          confirmIncomingDeletes: next.confirmIncomingDeletes,
          syncObsidianConfig: next.syncObsidianConfig,
          ignorePrefixes: next.ignorePrefixes,
        });
        actions.settings = { ...next };
      },
      changePassword: () => {},
      lock: async () => {},
      clean: () => {},
      clearIsolationBlock: async () => {},
      resetLocalIndex: async () => {},
      unbindRemote: async () => {},
    };
    const tab = new SettingsTab(
      { appId: "vault-test" } as unknown as App,
      {} as Plugin,
      actions
    );
    const update = vi.fn();
    (tab as unknown as { update: () => void }).update = update;

    tab.setControlValue("ignorePrefixes", "archive/\n\ntmp/");
    expect(tab.getControlValue("ignorePrefixes")).toBe("archive/\n\ntmp/");

    tab.setControlValue("background", false);
    tab.setControlValue("confirmIncomingDeletes", false);
    tab.setControlValue("syncObsidianConfig", false);
    await new Promise((r) => setTimeout(r, 0));

    expect(saved).toEqual([
      {
        background: false,
        confirmIncomingDeletes: true,
        syncObsidianConfig: true,
        ignorePrefixes: [],
      },
      {
        background: false,
        confirmIncomingDeletes: false,
        syncObsidianConfig: true,
        ignorePrefixes: [],
      },
      {
        background: false,
        confirmIncomingDeletes: false,
        syncObsidianConfig: false,
        ignorePrefixes: [],
      },
    ]);
    const pickerDef = flatten(tab.getSettingDefinitions()).find(
      (item) => item.id === "config-picker"
    );
    expect(visible(pickerDef)).toBe(false);
    expect(update).toHaveBeenCalled();

    expect(tab.getControlValue("ignorePrefixes")).toBe("archive/\n\ntmp/");
    const saveRow = flatten(tab.getSettingDefinitions()).find(
      (item) => item.id === "scope-apply"
    );
    expect(String(saveRow?.desc ?? "")).toContain("有未保存");

    (tab as unknown as { discardRules: () => void }).discardRules();
    expect(tab.getControlValue("ignorePrefixes")).toBe("");
    const saveRowAfter = flatten(tab.getSettingDefinitions()).find(
      (item) => item.id === "scope-apply"
    );
    expect(String(saveRowAfter?.desc ?? "")).toContain("已保存");
  });

  test("single-source definitions keep full v2 and epoch parity, concise connection hint, and connection dirty state", () => {
    const actions: ConstructorParameters<typeof SettingsTab>[2] = {
      settings: publicSettings({}),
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
      canUpgradeToV2: () => true,
      upgradeToV2: () => {},
      recoverPasswordV2: () => {},
      rotateRecoveryKeyV2: () => {},
      openEpochArchive: () => {},
    };
    const tab = new SettingsTab(
      { appId: "vault-test" } as unknown as App,
      {} as Plugin,
      actions
    );
    const items = flatten(tab.getSettingDefinitions());
    expect(items.some((i) => i.control?.key === "vaultMode")).toBe(true);
    expect(visible(items.find((i) => i.id === "upgrade-v2"))).toBe(true);
    expect(visible(items.find((i) => i.id === "recovery-v2"))).toBe(true);

    const connDef = items.find((i) => i.id === "connection-test");
    const connDesc = String(connDef?.desc ?? "");
    expect(connDesc).not.toContain("AppendObject");
    expect(connDesc.length).toBeLessThan(60);

    const epochDef = items.find((i) => i.id === "epoch-security");
    expect(visible(epochDef)).toBe(true);
    const buttons: string[] = [];
    const mockSetting = {
      addButton(
        cb: (b: {
          setButtonText: (t: string) => { onClick: () => void };
        }) => void
      ) {
        cb({
          setButtonText(t: string) {
            buttons.push(t);
            return { onClick() {} };
          },
        });
        return mockSetting;
      },
    };
    epochDef?.render?.(mockSetting as unknown as Setting);
    expect(buttons).toContain("导出旧对账归档");

    const encBefore = items.find((i) => i.id === "encryption-unlock");
    expect(String(encBefore?.desc ?? "")).not.toContain("有未保存");
    tab.setControlValue("endpoint", "https://changed.example");
    const encAfter = flatten(tab.getSettingDefinitions()).find(
      (i) => i.id === "encryption-unlock"
    );
    expect(String(encAfter?.desc ?? "")).toContain("有未保存的连接配置修改");
  });

  test("failed quick toggle rolls back draft and refreshes", async () => {
    const actions: ConstructorParameters<typeof SettingsTab>[2] = {
      settings: publicSettings({ background: true }),
      credentials: { accessKeyId: "", secretAccessKey: "" },
      desktop: true,
      isLocked: () => false,
      statusSummary: () => "已同步",
      testConnection: async () => ({ ok: true, message: "ok" }),
      enable: async () => {},
      applyScope: async () => {
        throw new Error("disk error");
      },
      changePassword: () => {},
      lock: async () => {},
      clean: () => {},
      clearIsolationBlock: async () => {},
      resetLocalIndex: async () => {},
      unbindRemote: async () => {},
    };
    const tab = new SettingsTab(
      { appId: "vault-test" } as unknown as App,
      {} as Plugin,
      actions
    );
    const update = vi.fn();
    (tab as unknown as { update: () => void }).update = update;

    tab.setControlValue("background", false);
    await new Promise((r) => setTimeout(r, 0));
    expect(tab.getControlValue("background")).toBe(true);
    expect(update).toHaveBeenCalled();
  });
});
