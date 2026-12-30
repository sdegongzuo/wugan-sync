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

function createTab() {
  const settings = publicSettings({});
  const update = vi.fn();
  const tab = new SettingsTab(
    { appId: "vault-test" } as unknown as App,
    {} as Plugin,
    {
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
    }
  );
  (tab as unknown as { update: () => void }).update = update;
  return { tab, update };
}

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
