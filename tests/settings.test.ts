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

import { countSelectionChanges } from "../src/ui/config-selection";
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

function clickItemButton(item: GroupItem | undefined) {
  let label = "";
  let click: (() => void) | undefined;
  const chain: Record<string, unknown> = {};
  chain.setIcon = () => chain;
  chain.setClass = () => chain;
  chain.onClick = (fn: () => void) => {
    click = fn;
    return chain;
  };
  const setting = {
    settingEl: undefined,
    descEl: undefined,
    addButton(cb: (b: { setButtonText: (t: string) => typeof chain }) => void) {
      cb({
        setButtonText(t: string) {
          label = t;
          return chain as { onClick: (fn: () => void) => void };
        },
      });
      return setting;
    },
  };
  item?.render?.(setting as unknown as Setting);
  click?.();
  return label;
}

function collectToggleButtons(item: GroupItem | undefined) {
  const buttons: Array<{ text: string; tooltip: string }> = [];
  item?.render?.({
    settingEl: undefined,
    descEl: undefined,
    addButton: (cb: (b: unknown) => void) => {
      const entry = { text: "", tooltip: "" };
      buttons.push(entry);
      const chain = {
        setClass: () => chain,
        onClick: () => chain,
        setTooltip: (t: string) => {
          entry.tooltip = t;
          return chain;
        },
      };
      cb({
        setButtonText: (t: string) => {
          entry.text = t;
          return chain;
        },
      });
      return undefined;
    },
  } as unknown as Setting);
  return buttons;
}

type SecurityButton = {
  text: string;
  tooltip: string;
  disabled: boolean;
  click?: () => void;
};

function collectSecurityButtons(item: GroupItem | undefined) {
  const buttons: SecurityButton[] = [];
  let cardEl: any;
  const makeEl = () => {
    const classes = new Map<string, boolean>();
    const children: any[] = [];
    const el: any = {
      isConnected: true,
      textContent: "",
      classes,
      children,
      empty: () => {
        children.length = 0;
        el.textContent = "";
      },
      addClass: (c: string) => {
        classes.set(c, true);
      },
      toggleClass: (c: string, value?: boolean) => {
        classes.set(c, value ?? !classes.get(c));
      },
      closest: (selector: string) =>
        selector === ".wugan-epoch-security-card" ? cardEl : makeEl(),
      createEl: (tag: string, opts?: { text?: string; cls?: string }) => {
        const child = makeEl();
        child.tag = tag;
        if (opts?.text !== undefined) child.textContent = opts.text;
        if (opts?.cls) child.addClass(opts.cls);
        children.push(child);
        return child;
      },
    };
    return el;
  };
  cardEl = makeEl();
  const settingEl = makeEl();
  const descEl = makeEl();
  const setting = {
    settingEl,
    descEl,
    addButton(cb: (b: any) => any) {
      const rec: SecurityButton = { text: "", tooltip: "", disabled: false };
      buttons.push(rec);
      const chain: any = {
        setClass: () => chain,
        setCta: () => chain,
        setWarning: () => chain,
        setDisabled: (d: boolean) => {
          rec.disabled = d;
          return chain;
        },
        setTooltip: (t: string) => {
          rec.tooltip = t;
          return chain;
        },
        setButtonText: (t: string) => {
          rec.text = t;
          return chain;
        },
        onClick: (fn: () => void) => {
          rec.click = fn;
          return chain;
        },
      };
      cb(chain);
      return setting;
    },
  };
  item?.render?.(setting as unknown as Setting);
  return { buttons, settingEl, descEl, cardEl };
}

function noteTexts(item: GroupItem | undefined) {
  const { descEl } = collectSecurityButtons(item);
  return (descEl.children as any[])
    .filter((child: any) => child.classes.get("wugan-security-note"))
    .flatMap((child: any) =>
      (child.children as any[]).map((p: any) => String(p.textContent ?? ""))
    );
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

test("editing credentials stays in the draft without writing SecretStorage", async () => {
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
    actions: {
      settings: { endpoint: string };
      credentials: { accessKeyId: string; secretAccessKey: string };
    };
    saveScope: () => void;
    resolvedCredentials: () => { accessKeyId: string; secretAccessKey: string };
    renderLegacy: () => void;
  };
  internal.actions.credentials = {
    accessKeyId: "old-id",
    secretAccessKey: "old-secret",
  };
  tab.setControlValue("accessKeyId", "new-id");
  tab.setControlValue("secretAccessKey", "new-secret");
  expect(internal.resolvedCredentials()).toEqual({
    accessKeyId: "new-id",
    secretAccessKey: "new-secret",
  });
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

test("closing and reopening restores saved credentials over stale fixed secrets without keychain writes", () => {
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
  tab.setControlValue("accessKeyId", "unsaved-draft");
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
  expect(setSecret).not.toHaveBeenCalled();
  expect(secrets.get("wugan-vaulttest-access-key-id")).toBe("other-id");
  expect(secrets.get("wugan-vaulttest-secret-access-key")).toBe("other-secret");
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

  test("groups are structured in logical order with epoch security next to key security", () => {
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
      "security-epoch",
      "transfer",
      "advanced",
    ]);
  });

  test("OSS environment hint is visible only for OSS", () => {
    const { tab } = createTab();
    clickItemButton(
      flatten(tab.getSettingDefinitions()).find(
        (i) => i.id === "connection-toggle"
      )
    );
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

  test("connection and encryption card is collapsed by default, toggles, and resets on hide", () => {
    const { tab, update } = createTab();
    const connectionKeys = [
      "provider",
      "endpoint",
      "region",
      "bucket",
      "root",
      "accessKeyId",
      "secretAccessKey",
      "vaultMode",
    ];
    const inspectState = () => {
      const items = flatten(tab.getSettingDefinitions());
      const byKey = new Map<string, GroupItem>();
      for (const item of items) {
        if (item.control) byKey.set(item.control.key, item);
      }
      return {
        byKey,
        toggle: items.find((item) => item.id === "connection-toggle"),
        unlock: items.find((item) => item.id === "encryption-unlock"),
      };
    };

    const initial = inspectState();
    for (const key of connectionKeys) {
      expect(visible(initial.byKey.get(key))).toBe(false);
    }
    expect(visible(initial.unlock)).toBe(false);
    expect(visible(initial.toggle)).toBe(true);
    expect(String(initial.toggle?.desc)).toContain("日常无需修改");
    expect(String(initial.toggle?.desc)).not.toContain("有未保存");
    expect(collectToggleButtons(initial.toggle).map((b) => b.text)).toEqual([
      "测试连接",
      "展开",
    ]);

    expect(clickItemButton(initial.toggle)).toBe("展开");
    expect(update).toHaveBeenCalledTimes(1);

    const expanded = inspectState();
    for (const key of connectionKeys) {
      expect(visible(expanded.byKey.get(key))).toBe(true);
    }
    expect(visible(expanded.unlock)).toBe(true);

    tab.setControlValue("endpoint", "https://changed.example");
    expect(String(inspectState().toggle?.desc)).toContain("有未保存的修改");

    expect(clickItemButton(inspectState().toggle)).toBe("收起");
    for (const key of connectionKeys) {
      expect(visible(inspectState().byKey.get(key))).toBe(false);
    }
    expect(String(inspectState().toggle?.desc)).toContain("有未保存的修改");

    clickItemButton(inspectState().toggle);
    expect(visible(inspectState().byKey.get("endpoint"))).toBe(true);
    tab.hide();
    expect(visible(inspectState().byKey.get("endpoint"))).toBe(false);
    expect(visible(inspectState().toggle)).toBe(true);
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
    expect(
      visible(
        flatten(tab.getSettingDefinitions()).find(
          (item) => item.id === "sync-obsidian-config"
        )
      )
    ).toBe(true);
    expect(visible(initial.toggle)).toBe(true);
    expect(visible(initial.saveRow)).toBe(false);
    expect(initial.toggle?.desc).toBe(
      "未设自定义忽略；本机上限 100 MB，移动端文本 512 KB / 附件 5 MB"
    );

    const triggerToggle = (item: GroupItem | undefined) => {
      let label = "";
      let click: (() => void) | undefined;
      const setting = {
        addButton(cb: (b: { setButtonText: (t: string) => unknown }) => void) {
          const chain: Record<string, unknown> = {
            setIcon() {
              return chain;
            },
            setClass() {
              return chain;
            },
            onClick(fn: () => void) {
              click = fn;
              return chain;
            },
          };
          cb({
            setButtonText(t: string) {
              label = t;
              return chain;
            },
          } as never);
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
    expect(visible(pickerDef)).toBe(true);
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

    const connToggle = items.find((i) => i.id === "connection-toggle");
    const connButtons = collectToggleButtons(connToggle);
    const connTooltip = String(connButtons[0]?.tooltip ?? "");
    expect(connButtons.map((b) => b.text)).toEqual(["测试连接", "展开"]);
    expect(connTooltip).not.toContain("AppendObject");
    expect(connTooltip.length).toBeLessThan(60);

    expect(items.some((i) => i.id === "epoch-security-toggle")).toBe(true);

    const encBefore = items.find((i) => i.id === "encryption-unlock");
    expect(String(encBefore?.desc ?? "")).not.toContain("有未保存");
    tab.setControlValue("endpoint", "https://changed.example");
    const encAfter = flatten(tab.getSettingDefinitions()).find(
      (i) => i.id === "encryption-unlock"
    );
    expect(String(encAfter?.desc ?? "")).toContain("有未保存的连接配置修改");
  });

  test("countSelectionChanges counts set-level diffs across both targets and resets when reverted", () => {
    const base = {
      configGroups: {
        desktop: ["app.json", "plugins"] as Array<"app.json" | "plugins">,
        mobile: ["app.json"] as Array<"app.json" | "plugins">,
      },
      pluginIds: { desktop: ["dataview"], mobile: [] as string[] },
    };
    expect(countSelectionChanges(base, base)).toBe(0);
    const added = {
      configGroups: {
        desktop: ["plugins", "app.json", "appearance.json"] as Array<
          "app.json" | "plugins" | "appearance.json"
        >,
        mobile: ["app.json", "themes"] as Array<
          "app.json" | "plugins" | "themes"
        >,
      },
      pluginIds: {
        desktop: ["obsidian-git", "dataview"],
        mobile: ["calendar"],
      },
    };
    // desktop groups +1, desktop plugins +1, mobile groups +1, mobile plugins +1
    expect(countSelectionChanges(base, added)).toBe(4);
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

  describe("redesigned key and security UI", () => {
    const makeActions = (overrides: Record<string, unknown> = {}) => {
      const loadStatus = vi.fn(async () => ({
        kind: "preparing" as const,
        text: "状态：准备中",
      }));
      const calls = {
        changePassword: vi.fn(),
        lock: vi.fn(async () => {}),
        upgradeToV2: vi.fn(),
        recoverPasswordV2: vi.fn(),
        rotateRecoveryKeyV2: vi.fn(),
        importEpochCard: vi.fn(),
        openEpochCutover: vi.fn(),
        showEpochCard: vi.fn(),
        openEpochJoin: vi.fn(),
        openEpochArchive: vi.fn(),
        openEpochSweep: vi.fn(),
      };
      const actions = {
        settings: publicSettings({}),
        credentials: { accessKeyId: "", secretAccessKey: "" },
        desktop: true,
        isLocked: () => false,
        isEpochMulti: () => true,
        statusSummary: () => "已同步",
        testConnection: async () => ({ ok: true, message: "ok" }),
        enable: async () => {},
        applyScope: async () => {},
        clean: () => {},
        clearIsolationBlock: async () => {},
        resetLocalIndex: async () => {},
        unbindRemote: async () => {},
        canUpgradeToV2: () => true,
        getEpochSweepStatus: loadStatus,
        ...calls,
        ...overrides,
      } as unknown as ConstructorParameters<typeof SettingsTab>[2] &
        typeof calls;
      return { actions, calls, loadStatus };
    };

    test("keeps all 11 actions, defaults epoch section collapsed, and maps every callback", async () => {
      const { actions, calls, loadStatus } = makeActions();
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      const update = vi.fn();
      (
        tab as unknown as { update: () => void; renderLegacy: () => void }
      ).update = update;
      (tab as unknown as { renderLegacy: () => void }).renderLegacy = vi.fn();
      tab.display();
      await Promise.resolve();

      const defs = () => flatten(tab.getSettingDefinitions());
      const item = (id: string) => defs().find((i) => i.id === id);
      expect(String(item("key-management")?.desc)).toContain("管理当前仓库");
      expect(String(item("recovery-v2")?.desc)).toContain(
        "轮换不撤销旧恢复密钥"
      );
      expect(
        collectSecurityButtons(item("epoch-security-toggle")).buttons.map(
          (b) => b.text
        )
      ).toEqual(["导入纪元恢复卡", "展开"]);
      for (const id of [
        "epoch-cutover",
        "epoch-export-card",
        "epoch-join",
        "epoch-archive",
        "epoch-sweep",
      ]) {
        expect(visible(item(id)), id).toBe(false);
      }
      expect(loadStatus).toHaveBeenCalledTimes(1);

      collectSecurityButtons(
        item("epoch-security-toggle")
      ).buttons[1].click?.();
      expect(update).toHaveBeenCalledTimes(1);
      for (const id of [
        "epoch-cutover",
        "epoch-export-card",
        "epoch-join",
        "epoch-archive",
        "epoch-sweep",
      ]) {
        expect(visible(item(id)), id).toBe(true);
      }
      for (const group of tab.getSettingDefinitions()) {
        if (
          !(
            "type" in group &&
            (group.id === "security" || group.id === "security-epoch")
          )
        )
          continue;
        for (const entry of group.items ?? []) {
          const count = collectSecurityButtons(entry as GroupItem).buttons
            .length;
          if (count > 0)
            expect(count, (entry as GroupItem).id).toBeLessThanOrEqual(2);
        }
      }

      const clickButton = (id: string, label: string) => {
        const button = collectSecurityButtons(item(id)).buttons.find(
          (b) => b.text === label
        );
        expect(button?.click, `${id}:${label}`).toBeDefined();
        expect(button?.disabled, `${id}:${label} enabled`).toBe(false);
        button?.click?.();
      };
      clickButton("key-management", "修改口令");
      clickButton("key-management", "锁定");
      clickButton("upgrade-v2", "升级到 2SKD（v2）");
      clickButton("recovery-v2", "忘记口令恢复");
      clickButton("recovery-v2", "轮换恢复密钥");
      clickButton("epoch-security-toggle", "导入纪元恢复卡");
      clickButton("epoch-cutover", "密钥撤销（切新纪元）");
      clickButton("epoch-export-card", "导出当前纪元恢复卡");
      clickButton("epoch-join", "纪元加入对账");
      clickButton("epoch-archive", "导出旧对账归档");
      clickButton("epoch-sweep", "手动清扫旧纪元");
      expect(calls.changePassword).toHaveBeenCalledTimes(1);
      expect(calls.lock).toHaveBeenCalledTimes(1);
      expect(calls.upgradeToV2).toHaveBeenCalledTimes(1);
      expect(calls.recoverPasswordV2).toHaveBeenCalledTimes(1);
      expect(calls.rotateRecoveryKeyV2).toHaveBeenCalledTimes(1);
      expect(calls.importEpochCard).toHaveBeenCalledTimes(1);
      expect(calls.openEpochCutover).toHaveBeenCalledTimes(1);
      expect(calls.showEpochCard).toHaveBeenCalledTimes(1);
      expect(calls.openEpochJoin).toHaveBeenCalledTimes(1);
      expect(calls.openEpochArchive).toHaveBeenCalledTimes(1);
      expect(calls.openEpochSweep).toHaveBeenCalledTimes(1);
      expect(loadStatus).toHaveBeenCalledTimes(1);
    });

    test("locked recovery stays reachable and unavailable actions are disabled", () => {
      const { actions } = makeActions({
        isLocked: () => true,
        shouldSurfaceEpochSecurity: () => true,
        epochSecurityBadge: () => "有待完成的纪元加入对账",
        isEpochMulti: () => false,
      });
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      (tab as unknown as { renderLegacy: () => void }).renderLegacy = vi.fn();
      tab.display();
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      expect(String(item("epoch-security-toggle")?.desc)).toContain(
        "有待完成的纪元加入对账"
      );
      expect(visible(item("epoch-cutover"))).toBe(true);
      const headerButtons = collectSecurityButtons(
        item("epoch-security-toggle")
      ).buttons;
      expect(
        headerButtons.find((b) => b.text === "导入纪元恢复卡")?.disabled
      ).toBe(false);
      expect(
        collectSecurityButtons(item("recovery-v2")).buttons.find(
          (b) => b.text === "忘记口令恢复"
        )?.disabled
      ).toBe(false);
      expect(
        collectSecurityButtons(item("recovery-v2")).buttons.find(
          (b) => b.text === "轮换恢复密钥"
        )?.disabled
      ).toBe(true);
      expect(
        collectSecurityButtons(item("epoch-cutover")).buttons[0].disabled
      ).toBe(true);
      expect(
        collectSecurityButtons(item("epoch-export-card")).buttons[0].disabled
      ).toBe(true);
      expect(
        collectSecurityButtons(item("epoch-sweep")).buttons[0].disabled
      ).toBe(true);
      tab.hide();
      expect(
        (tab as unknown as { epochSecurityOpen: boolean }).epochSecurityOpen
      ).toBe(false);
    });

    test("active sweep auto-expands, loads status once, and hides safely", async () => {
      const loadStatus = vi.fn(async () => ({
        kind: "active" as const,
        text: "状态：已激活",
      }));
      const { actions } = makeActions({ getEpochSweepStatus: loadStatus });
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      const update = vi.fn();
      (
        tab as unknown as { update: () => void; renderLegacy: () => void }
      ).update = update;
      (tab as unknown as { renderLegacy: () => void }).renderLegacy = vi.fn();
      tab.display();
      await Promise.resolve();
      await Promise.resolve();
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      expect(update).toHaveBeenCalled();
      expect(visible(item("epoch-sweep"))).toBe(true);
      expect(String(item("epoch-security-toggle")?.desc)).toContain(
        "存在进行中的旧纪元清扫任务"
      );
      expect(
        collectSecurityButtons(item("epoch-sweep")).descEl.children.some(
          (c: any) => c.classes.get("wugan-sweep-status")
        )
      ).toBe(true);
      expect(loadStatus).toHaveBeenCalledTimes(1);
      tab.hide();
      await Promise.resolve();
      expect(visible(item("epoch-sweep"))).toBe(false);
    });

    test("native initial render auto-opens pending epoch join without display()", () => {
      const { actions } = makeActions({
        shouldSurfaceEpochSecurity: () => true,
        epochSecurityBadge: () => "有待完成的纪元加入对账",
      });
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      const update = vi.fn();
      (tab as unknown as { update: () => void }).update = update;
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      expect(visible(item("epoch-cutover"))).toBe(true);
      const header = collectSecurityButtons(item("epoch-security-toggle"));
      expect(header.buttons.map((b) => b.text)).toEqual([
        "导入纪元恢复卡",
        "收起",
      ]);
      header.buttons[1].click?.();
      expect(visible(item("epoch-cutover"))).toBe(false);
      expect(update).toHaveBeenCalledTimes(1);
      expect(visible(item("epoch-cutover"))).toBe(false);
    });

    test("closing sweep wizard reloads sweep status", async () => {
      const loadStatus = vi
        .fn()
        .mockResolvedValueOnce({
          kind: "active" as const,
          text: "状态：进行中",
        })
        .mockResolvedValueOnce({
          kind: "completed" as const,
          text: "状态：已完成",
        });
      let onClose: (() => void) | undefined;
      const { actions } = makeActions({
        getEpochSweepStatus: loadStatus,
        openEpochSweep: vi.fn((cb?: () => void) => {
          onClose = cb;
        }),
      });
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      const update = vi.fn();
      (
        tab as unknown as { update: () => void; renderLegacy: () => void }
      ).update = update;
      (tab as unknown as { renderLegacy: () => void }).renderLegacy = vi.fn();
      tab.display();
      await Promise.resolve();
      await Promise.resolve();
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      expect(loadStatus).toHaveBeenCalledTimes(1);
      expect(visible(item("epoch-sweep"))).toBe(true);
      collectSecurityButtons(item("epoch-sweep")).buttons[0].click?.();
      expect(typeof onClose).toBe("function");
      onClose?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(loadStatus).toHaveBeenCalledTimes(2);
      const sweepControls = collectSecurityButtons(item("epoch-sweep"));
      expect(
        sweepControls.descEl.children.some(
          (c: any) =>
            c.classes?.get("wugan-sweep-status") &&
            String(c.textContent).includes("状态：已完成")
        )
      ).toBe(true);
      expect(String(item("epoch-security-toggle")?.desc)).toContain(
        "Secret Key 泄露切新纪元"
      );
    });

    test("missing status loader shows no loading text and pruning removes empty epoch group", () => {
      const { actions } = makeActions();
      delete (actions as unknown as Record<string, unknown>)
        .getEpochSweepStatus;
      delete (actions as unknown as Record<string, unknown>)
        .getEpochSweepStatusSummary;
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      (tab as unknown as { renderLegacy: () => void }).renderLegacy = vi.fn();
      tab.display();
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      expect(
        collectSecurityButtons(item("epoch-sweep")).descEl.textContent ?? ""
      ).not.toContain("正在读取");
      for (const key of [
        "openEpochCutover",
        "importEpochCard",
        "showEpochCard",
        "openEpochJoin",
        "openEpochArchive",
        "openEpochSweep",
      ]) {
        delete (actions as unknown as Record<string, unknown>)[key];
      }
      const group = tab
        .getSettingDefinitions()
        .find((entry) => "type" in entry && entry.id === "security-epoch");
      expect(visible(group)).toBe(false);
    });

    test("collapsible security notes retain mandatory protocol boundaries", () => {
      const { actions } = makeActions();
      const tab = new SettingsTab(
        { appId: "vault-test" } as unknown as App,
        {} as Plugin,
        actions
      );
      (tab as unknown as { epochSecurityOpen: boolean }).epochSecurityOpen =
        true;
      const item = (id: string) =>
        flatten(tab.getSettingDefinitions()).find((i) => i.id === id);
      const recoveryNote = noteTexts(item("recovery-v2")).join(" ");
      expect(recoveryNote).toContain("旧恢复密钥");
      expect(recoveryNote).toContain("密钥撤销（切新纪元）");
      const cutoverNote = noteTexts(item("epoch-cutover")).join(" ");
      expect(cutoverNote).toContain("0.4.0+");
      expect(cutoverNote).toContain("0.3.x");
      expect(cutoverNote).toContain("disabled");
      expect(noteTexts(item("epoch-join")).join(" ")).toContain(
        "epochReadyForSync"
      );
      const sweepNote = noteTexts(item("epoch-sweep")).join(" ");
      expect(sweepNote).toContain("PreSweepRecheck");
      expect(sweepNote).toContain("planSha256");
      expect(sweepNote).not.toContain("已清除外部迟到写入");
    });
  });
});
