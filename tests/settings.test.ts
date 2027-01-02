import type { App, Plugin, Setting, SettingDefinitionItem } from "obsidian";
import { beforeEach, describe, expect, it, test, vi } from "vitest";

const modalLog: Array<{
  title: string;
  instance: unknown;
  options?: unknown;
}> = [];
const notices: string[] = [];

vi.mock("obsidian", async () => {
  const { FakeEl: MockEl } = await import("./helpers/obsidian-dom");
  class MockButton {
    buttonEl = new MockEl();
    text = "";
    disabled = false;
    click?: () => void;
    setButtonText(t: string) {
      this.text = t;
      return this;
    }
    setClass() {
      return this;
    }
    setCta() {
      return this;
    }
    setWarning() {
      return this;
    }
    setTooltip() {
      return this;
    }
    setDisabled(d: boolean) {
      this.disabled = d;
      return this;
    }
    onClick(fn: () => void) {
      this.click = fn;
      return this;
    }
  }
  class MockSetting {
    settingEl = new MockEl();
    nameEl = new MockEl();
    descEl = new MockEl();
    buttons: MockButton[] = [];
    toggles: Array<{ value: boolean; change?: (v: boolean) => void }> = [];
    constructor(_el?: unknown) {}
    setName(n: string) {
      this.nameEl.textContent = n;
      return this;
    }
    setDesc(d: string) {
      this.descEl.textContent = d;
      return this;
    }
    setHeading() {
      return this;
    }
    addButton(cb: (b: MockButton) => void) {
      const b = new MockButton();
      this.buttons.push(b);
      cb(b);
      return this;
    }
    addToggle(cb: (t: unknown) => void) {
      const t = {
        value: false,
        change: undefined as ((v: boolean) => void) | undefined,
        setValue(v: boolean) {
          this.value = v;
          return this;
        },
        onChange(fn: (v: boolean) => void) {
          this.change = fn;
          return this;
        },
      };
      this.toggles.push(t);
      cb(t);
      return this;
    }
    addDropdown(cb: (d: unknown) => void) {
      const d = {
        addOption() {
          return this;
        },
        addOptions() {
          return this;
        },
        setValue() {
          return this;
        },
        onChange() {
          return this;
        },
      };
      cb(d);
      return this;
    }
  }
  class MockModal {
    app: unknown;
    contentEl = new MockEl();
    modalEl = new MockEl();
    title = "";
    closed = false;
    constructor(app: unknown) {
      this.app = app;
    }
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
      modalLog.push({ title: this.title, instance: this });
    }
    close() {
      this.closed = true;
      (this as unknown as { onClose?: () => void }).onClose?.();
    }
  }
  return {
    ItemView: class {},
    Modal: MockModal,
    Notice: class {
      constructor(msg: string) {
        notices.push(String(msg));
      }
    },
    Platform: { isMobileApp: false, isDesktop: true, isMobile: false },
    PluginSettingTab: class {
      app: unknown;
      plugin: unknown;
      containerEl = new MockEl();
      constructor(app: unknown, plugin: unknown) {
        this.app = app;
        this.plugin = plugin;
      }
      hide() {}
    },
    Setting: MockSetting,
    requestUrl: vi.fn(),
  };
});

import {
  buildConfigScopeConsent,
  configSelection,
  isConfigScopeConfirmed,
} from "../src/core/scope";
import { StateStore } from "../src/local/state-store";
import {
  authorizeEpochSweep,
  EPOCH_SWEEP_META_KEY,
  effectiveSweepStatus,
  getEpochSweepTx,
  isSweepTxAuthorized,
  runEpochSweep,
} from "../src/sync/epoch-sweep";
import {
  ConfigSelectionModal,
  countSelectionChanges,
} from "../src/ui/config-selection";
import { exportConfig } from "../src/ui/config-transfer";
import { Controller, SettingsCommitError } from "../src/ui/controller";
import {
  type Actions,
  publicSettings,
  type Settings,
  SettingsTab,
  scopeRulesSummary,
} from "../src/ui/settings";

describe("SettingsTab 原有用例", () => {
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
      addButton(
        cb: (b: { setButtonText: (t: string) => typeof chain }) => void
      ) {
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
      .filter((child: any) => child.classes.has("wugan-security-note"))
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
      resolvedCredentials: () => {
        accessKeyId: string;
        secretAccessKey: string;
      };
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
      resolvedCredentials: () => {
        accessKeyId: string;
        secretAccessKey: string;
      };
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
    expect(internal.resolvedCredentials()).toEqual(
      internal.actions.credentials
    );
    expect(setSecret).not.toHaveBeenCalled();
    expect(secrets.get("wugan-vaulttest-access-key-id")).toBe("other-id");
    expect(secrets.get("wugan-vaulttest-secret-access-key")).toBe(
      "other-secret"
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
          addButton(
            cb: (b: { setButtonText: (t: string) => unknown }) => void
          ) {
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
      expect(items.some((i) => i.control?.key === "vaultMode")).toBe(false);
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
            (c: any) => c.classes.has("wugan-sweep-status")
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
});

describe("SettingsTab 审阅回归用例", () => {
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
        for (const child of item.items ?? []) result.push(child as GroupItem);
      } else {
        result.push(item as GroupItem);
      }
    }
    return result;
  }

  function makeFakeController(initialSettings?: Partial<Settings>) {
    let persisted: Settings | null = initialSettings
      ? publicSettings(initialSettings)
      : publicSettings({});
    let saveImpl: (next: Settings) => Promise<void> = async (next) => {
      persisted = structuredClone(next);
    };
    let loadImpl: () => Promise<Settings | null> = async () =>
      persisted ? structuredClone(persisted) : null;
    const applyDiskScope = vi.fn();
    const renderStatus = vi.fn();
    const recordLog = vi.fn();
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.settings = publicSettings(initialSettings ?? {});
    c.credentials = { accessKeyId: "ak1", secretAccessKey: "sk1" };
    c.disposed = false;
    c.enabling = false;
    c.locked = false;
    c.explicitUserLock = false;
    c.lockGeneration = 0;
    c.settingsGeneration = 0;
    c.settingsCommitChain = Promise.resolve();
    c.settingsPersistenceUnknown = false;
    c.epochSweepListeners = new Set();
    c.desktop = true;
    c.plugin = {
      app: { vault: { configDir: ".obsidian" } },
      saveData: vi.fn((next: Settings) => saveImpl(next)),
      loadData: vi.fn(() => loadImpl()),
    };
    c.disk = {
      setScope: vi.fn(),
      ignored: () => false,
      load: vi.fn(async () => {}),
    };
    c.state = {
      lock: vi.fn(async () => {}),
      getMeta: vi.fn(async () => undefined),
    };
    c.applyDiskScope = applyDiskScope;
    c.renderStatus = renderStatus;
    c.recordLog = recordLog;
    c.notifyEpochSweepStatus = vi.fn();
    c.pause = vi.fn(async () => {});
    c.commitSettingsPatch = (p: Partial<Settings>, o?: unknown) =>
      (
        c as unknown as {
          doCommitSettingsPatch: (
            p: Partial<Settings>,
            o?: unknown
          ) => Promise<void>;
        }
      ).doCommitSettingsPatch(p, o);
    return {
      controller: c as unknown as Controller,
      raw: c,
      getPersisted: () => persisted,
      setSaveImpl: (fn: (next: Settings) => Promise<void>) => {
        saveImpl = fn;
      },
      setLoadImpl: (fn: () => Promise<Settings | null>) => {
        loadImpl = fn;
      },
      applyDiskScope,
    };
  }

  beforeEach(() => {
    modalLog.length = 0;
    notices.length = 0;
  });

  describe("P1-1: 设置提交契约、竞态与失败回滚", () => {
    it("A/B 交错提交保留双方变更，不相互覆盖", async () => {
      const { controller, getPersisted } = makeFakeController({
        background: true,
        confirmIncomingDeletes: true,
      });
      const p1 = controller.commitSettingsPatch({ background: false });
      const p2 = controller.commitSettingsPatch({
        confirmIncomingDeletes: false,
      });
      await Promise.all([p1, p2]);
      expect(controller.settings.background).toBe(false);
      expect(controller.settings.confirmIncomingDeletes).toBe(false);
      expect(getPersisted()?.background).toBe(false);
      expect(getPersisted()?.confirmIncomingDeletes).toBe(false);
    });

    it("队列中等待的旧目标提交在 lock() 后必须拒绝，不能落盘", async () => {
      const { controller, raw, setSaveImpl } = makeFakeController({
        background: true,
      });
      let releaseFirst!: () => void;
      let firstStarted!: () => void;
      const started = new Promise<void>((r) => {
        firstStarted = r;
      });
      let callCount = 0;
      setSaveImpl(async () => {
        callCount++;
        if (callCount === 1) {
          firstStarted();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
      });
      const first = controller.commitSettingsPatch({ background: false });
      await started;
      const second = controller.commitSettingsPatch({
        confirmIncomingDeletes: false,
      });
      // Simulate lock incrementing settingsGeneration while second is queued
      raw.settingsGeneration = 1;
      releaseFirst();
      await first;
      await expect(second).rejects.toThrow("已变更");
      expect(controller.settings.confirmIncomingDeletes).toBe(true);
      expect(callCount).toBe(1);
    });

    it("saveData 写入后抛错：回读确认已落盘则按 committed=true 处理不回滚", async () => {
      const { controller, setSaveImpl } = makeFakeController({
        background: true,
      });
      let stored = publicSettings({ background: true });
      setSaveImpl(async (next) => {
        stored = structuredClone(next);
        throw new Error("simulated post-write fs error");
      });
      const plugin = (
        controller as unknown as {
          plugin: { loadData: () => Promise<Settings> };
        }
      ).plugin;
      plugin.loadData = async () => structuredClone(stored);
      await controller.commitSettingsPatch({ background: false });
      expect(controller.settings.background).toBe(false);
    });

    it("saveData 抛错且回读与新旧都不一致：锁定后续写入并报告未知状态", async () => {
      const { controller, setSaveImpl, setLoadImpl } = makeFakeController({
        background: true,
      });
      setSaveImpl(async () => {
        throw new Error("disk error");
      });
      setLoadImpl(async () =>
        publicSettings({ endpoint: "https://corrupt.example" })
      );
      await expect(
        controller.commitSettingsPatch({ background: false })
      ).rejects.toThrow("暂停后续写入");
      await expect(
        controller.commitSettingsPatch({ confirmIncomingDeletes: false })
      ).rejects.toThrow("暂停后续写入");
    });

    it("提交后 applyDiskScope 恢复失败：抛 committed=true 且不回滚内存设置", async () => {
      const { controller, applyDiskScope, getPersisted } = makeFakeController({
        ignorePrefixes: [],
      });
      applyDiskScope.mockImplementationOnce(() => {
        throw new Error("scope apply boom");
      });
      let thrown: unknown;
      try {
        await controller.commitSettingsPatch({ ignorePrefixes: ["tmp"] });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(SettingsCommitError);
      expect((thrown as SettingsCommitError).committed).toBe(true);
      expect(controller.settings.ignorePrefixes).toEqual(["tmp"]);
      expect(getPersisted()?.ignorePrefixes).toEqual(["tmp"]);
    });

    it("同字段快速切换且第一次失败：不得覆盖第二次更新后的 UI 意图", async () => {
      let calls = 0;
      let rejectFirst!: (err: Error) => void;
      let resolveSecond!: () => void;
      const actions: Actions = {
        settings: publicSettings({ background: true }),
        credentials: { accessKeyId: "", secretAccessKey: "" },
        desktop: true,
        isLocked: () => false,
        statusSummary: () => "已同步",
        testConnection: async () => ({ ok: true, message: "ok" }),
        enable: async () => {},
        applyScope: async () => {},
        commitSettingsPatch: (patch) => {
          calls++;
          if (calls === 1) {
            return new Promise<void>((_, rej) => {
              rejectFirst = rej;
            });
          }
          return new Promise<void>((res) => {
            resolveSecond = () => {
              actions.settings = publicSettings({
                ...actions.settings,
                ...patch,
              });
              res();
            };
          });
        },
        changePassword: () => {},
        lock: async () => {},
        clean: () => {},
        clearIsolationBlock: async () => {},
        resetLocalIndex: async () => {},
        unbindRemote: async () => {},
      };
      const tab = new SettingsTab(
        { appId: "v1" } as unknown as App,
        {} as Plugin,
        actions
      );
      (tab as unknown as { update: () => void }).update = vi.fn();

      tab.setControlValue("background", false); // seq 1 (will fail)
      tab.setControlValue("background", true); // seq 2 (will succeed)
      await new Promise((r) => setTimeout(r, 0));
      rejectFirst(new Error("first failed"));
      await new Promise((r) => setTimeout(r, 0));
      expect(tab.getControlValue("background")).toBe(true);
      resolveSecond();
      await new Promise((r) => setTimeout(r, 0));
      expect(tab.getControlValue("background")).toBe(true);
    });

    it("changeFileRule 在锁内读取最新规则，不丢失并发修改", async () => {
      const { controller } = makeFakeController({
        ignorePrefixes: [],
        allowPaths: [],
      });
      await Promise.all([
        controller.changeFileRule("a.md", false),
        controller.changeFileRule("b.md", false),
      ]);
      expect(controller.settings.ignorePrefixes?.sort()).toEqual([
        "a.md",
        "b.md",
      ]);
    });
  });

  describe("P1-2: 配置同步首次开启授权", () => {
    it("旧关闭配置缺少标记按未确认处理；选择器始终可见；取消开启保持 false；确认原子提交", async () => {
      const legacy = publicSettings({ syncObsidianConfig: false });
      expect(legacy.configScopeConsent).toBeUndefined();
      expect(isConfigScopeConfirmed(legacy, "desktop")).toBe(false);

      const commits: Array<Partial<Settings>> = [];
      const actions: Actions = {
        settings: legacy,
        credentials: { accessKeyId: "", secretAccessKey: "" },
        desktop: true,
        isLocked: () => false,
        statusSummary: () => "已同步",
        testConnection: async () => ({ ok: true, message: "ok" }),
        enable: async () => {},
        applyScope: async () => {},
        commitSettingsPatch: async (patch) => {
          commits.push(patch);
          actions.settings = publicSettings({ ...actions.settings, ...patch });
        },
        changePassword: () => {},
        lock: async () => {},
        clean: () => {},
        clearIsolationBlock: async () => {},
        resetLocalIndex: async () => {},
        unbindRemote: async () => {},
      };
      const tab = new SettingsTab(
        {
          appId: "v1",
          vault: {
            configDir: ".obsidian",
            adapter: { list: async () => ({ folders: [] }) },
          },
        } as unknown as App,
        {} as Plugin,
        actions
      );
      (tab as unknown as { update: () => void }).update = vi.fn();

      const pickerItem = flatten(tab.getSettingDefinitions()).find(
        (i) => i.id === "config-picker"
      );
      expect(pickerItem?.visible).toBeUndefined();

      // Turning ON without consent keeps it false and opens confirm modal
      tab.setControlValue("syncObsidianConfig", true);
      expect(tab.getControlValue("syncObsidianConfig")).toBe(false);
      expect(modalLog.length).toBe(1);
      const modal = modalLog[0].instance as ConfigSelectionModal;
      expect(modalLog[0].title).toContain("确认 .obsidian 同步范围");

      // Cancel leaves false with zero commits
      modal.close();
      expect(tab.getControlValue("syncObsidianConfig")).toBe(false);
      expect(commits.length).toBe(0);

      // Re-open confirm modal and submit with ZERO changes (must not be blocked by changes === 0)
      tab.setControlValue("syncObsidianConfig", true);
      const modal2 = modalLog[1].instance as {
        footerSaveBtn: { disabled: boolean; click: () => void };
      };
      expect(modal2.footerSaveBtn.disabled).toBe(false);
      modal2.footerSaveBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(commits.length).toBe(1);
      expect(commits[0].syncObsidianConfig).toBe(true);
      expect(commits[0].configScopeConsent?.platform).toBe("desktop");
      expect(isConfigScopeConfirmed(actions.settings, "desktop")).toBe(true);
      // Changing platform requires re-confirmation
      expect(isConfigScopeConfirmed(actions.settings, "mobile")).toBe(false);

      // Exported config bundle must NOT leak local configScopeConsent
      const exported = JSON.parse(
        exportConfig(actions.settings, {
          accessKeyId: "ak",
          secretAccessKey: "sk",
        })
      );
      expect(JSON.stringify(exported)).not.toContain("configScopeConsent");
    });

    it("选择变化后需重新确认；已确认未变化不重复弹窗", () => {
      const sel = configSelection({});
      const consent = buildConfigScopeConsent(sel, "desktop");
      const confirmed = publicSettings({
        syncObsidianConfig: false,
        configScopeConsent: consent,
      });
      expect(isConfigScopeConfirmed(confirmed, "desktop")).toBe(true);
      const changed = publicSettings({
        ...confirmed,
        pluginIds: { desktop: ["dataview"], mobile: [] },
      });
      expect(isConfigScopeConfirmed(changed, "desktop")).toBe(false);
    });
  });

  describe("P1-3: 清扫计划 prepared 与 authorized 分离", () => {
    it("同摘要不同 sweepId 拒绝授权与执行；旧版 active 缺授权按 prepared 处理并保留原进度", async () => {
      const st = await StateStore.open(`sweep-auth-${crypto.randomUUID()}`);
      const planSha256 = "b".repeat(64);
      const legacyTx = {
        v: 1 as const,
        sweepId: "sweep-old-1",
        retiredEpoch: 1,
        retiredPrefixWhitelist: ["wugan/blobs/"],
        candidateKeys: ["wugan/blobs/k1", "wugan/blobs/k2"],
        planSha256,
        cursorIndex: 1,
        deletedCount: 1,
        deletedKeysHashChain: "c".repeat(64),
        status: "active" as const,
        createdAtMs: 1,
        updatedAtMs: 1,
        certificate: {
          verifiedAtMs: 1,
          currentEpoch: 2,
          admittedFrontierHash: "d".repeat(64),
          currentTreeSha256: "e".repeat(64),
          verifiedCommitCount: 1,
          verifiedBlobCount: 1,
          commitListSha256: "f".repeat(64),
        },
      };
      await st.commit({ metaPut: { [EPOCH_SWEEP_META_KEY]: legacyTx } });
      expect(isSweepTxAuthorized(legacyTx)).toBe(false);
      expect(effectiveSweepStatus(legacyTx)).toBe("prepared");

      // Wrong sweepId with identical full planSha256 MUST fail
      await expect(
        authorizeEpochSweep({
          state: st,
          sweepId: "sweep-other-2",
          planSha256,
        })
      ).rejects.toThrow("sweepId");

      // Prefix planSha256 MUST fail
      await expect(
        authorizeEpochSweep({
          state: st,
          sweepId: "sweep-old-1",
          planSha256: planSha256.slice(0, 16),
        })
      ).rejects.toThrow("64");

      // runEpochSweep MUST NOT auto-authorize legacy active without authorization
      await expect(
        runEpochSweep({
          remote: {} as never,
          state: st,
          session: {} as never,
          sweepId: "sweep-old-1",
          planSha256,
        })
      ).rejects.toThrow("缺少有效授权");

      // Recompute valid planSha256? Wait: authorizeEpochSweep verifies sha256 matches candidateKeys,
      // so mismatched fake hash is rejected cleanly too!
      await expect(
        authorizeEpochSweep({
          state: st,
          sweepId: "sweep-old-1",
          planSha256,
        })
      ).rejects.toThrow("候选清单不匹配");

      const kept = await getEpochSweepTx(st);
      expect(kept?.cursorIndex).toBe(1);
      expect(kept?.deletedCount).toBe(1);
      expect(kept?.deletedKeysHashChain).toBe("c".repeat(64));

      // Legacy completed stays completed
      await st.commit({
        metaPut: {
          [EPOCH_SWEEP_META_KEY]: { ...legacyTx, status: "completed" },
        },
      });
      expect(effectiveSweepStatus(await getEpochSweepTx(st))).toBe("completed");
      st.close();
    });
  });

  describe("P2: 移除 vaultMode、事件驱动清扫状态与可访问性", () => {
    it("已移除 password-only/vaultMode 选项且兼容忽略旧 data.json 中的字段", () => {
      const legacy = publicSettings({
        ...({ vaultMode: "password-only" } as Partial<Settings>),
      });
      expect("vaultMode" in legacy).toBe(false);
      const actions: Actions = {
        settings: legacy,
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
      };
      const tab = new SettingsTab(
        { appId: "v1" } as unknown as App,
        {} as Plugin,
        actions
      );
      const items = flatten(tab.getSettingDefinitions());
      expect(items.some((i) => i.control?.key === "vaultMode")).toBe(false);
      const encBefore = items.find((i) => i.id === "encryption-unlock");
      expect(String(encBefore?.desc ?? "")).not.toContain("有未保存");
      tab.setControlValue("root", "next-prefix");
      const encAfter = flatten(tab.getSettingDefinitions()).find(
        (i) => i.id === "encryption-unlock"
      );
      expect(String(encAfter?.desc ?? "")).toContain("有未保存的连接配置修改");
    });

    it("getSettingDefinitions 零 I/O；事件订阅在弹窗关闭后仍更新设置页", async () => {
      const getStatus = vi.fn(async () => ({
        kind: "preparing" as const,
        text: "状态：准备中",
      }));
      let emit!: (s: { kind: "completed"; text: string }) => void;
      const actions: Actions = {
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
        openEpochSweep: () => {},
        getEpochSweepStatus: getStatus,
        subscribeEpochSweepStatus: (listener) => {
          emit = listener as typeof emit;
          return () => {};
        },
      };
      const tab = new SettingsTab(
        { appId: "v1" } as unknown as App,
        {} as Plugin,
        actions
      );
      // Search indexing calls getSettingDefinitions() repeatedly -> MUST cause ZERO I/O
      tab.getSettingDefinitions();
      tab.getSettingDefinitions();
      expect(getStatus).not.toHaveBeenCalled();

      // Opening via display() activates session & subscribes
      tab.display();
      await new Promise((r) => setTimeout(r, 0));
      expect(getStatus).toHaveBeenCalledTimes(1);

      emit({ kind: "completed", text: "状态：已完成" });
      expect(
        (tab as unknown as { epochSweepState?: { kind: string } })
          .epochSweepState?.kind
      ).toBe("completed");
      tab.hide();
    });

    it("折叠按钮具备 aria-expanded/aria-controls/aria-label，搜索框具备 aria-label", () => {
      const actions: Actions = {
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
        openEpochSweep: () => {},
      };
      const tab = new SettingsTab(
        { appId: "v1" } as unknown as App,
        {} as Plugin,
        actions
      );
      const defs = flatten(tab.getSettingDefinitions());
      for (const id of [
        "connection-toggle",
        "scope-rules-toggle",
        "epoch-security-toggle",
      ]) {
        const item = defs.find((i) => i.id === id);
        const recorded: Array<Map<string, string>> = [];
        const mockEl = {
          isConnected: true,
          textContent: "",
          addClass: () => {},
          toggleClass: () => {},
          setAttribute: () => {},
          closest: () => mockEl,
        };
        item?.render?.({
          settingEl: mockEl,
          descEl: mockEl,
          addButton: (cb: (b: unknown) => void) => {
            const attrs = new Map<string, string>();
            recorded.push(attrs);
            const b = {
              buttonEl: {
                setAttribute: (k: string, v: string) => attrs.set(k, v),
              },
              setButtonText: () => b,
              setClass: () => b,
              setTooltip: () => b,
              onClick: () => b,
            };
            cb(b);
          },
        } as unknown as Setting);
        const collapse = recorded[recorded.length - 1];
        expect(collapse.get("aria-expanded")).toBe("false");
        expect(collapse.get("aria-controls")).toBeTruthy();
        expect(collapse.get("aria-label")).toBeTruthy();
      }

      const modal = new ConfigSelectionModal(
        {
          appId: "v1",
          vault: {
            configDir: ".obsidian",
            adapter: { list: async () => ({ folders: [] }) },
          },
        } as unknown as App,
        publicSettings({}),
        "desktop",
        () => {}
      );
      modal.open();
      const search = (
        modal.contentEl as unknown as {
          children: Array<{
            type: string;
            getAttribute: (k: string) => string | null;
          }>;
        }
      ).children.find((c) => c.type === "search");
      expect(search?.getAttribute("aria-label")).toBe("按插件 ID 搜索");
    });

    it("P1-4: settingsPersistenceUnknown 立即暂停数据同步调度并阻断 verifySessionIntegrity / guardWrite", async () => {
      const { controller, setSaveImpl, setLoadImpl } = makeFakeController({
        syncObsidianConfig: true,
      });
      const pauseByUser = vi.fn();
      (
        controller as unknown as { scheduler: { pauseByUser: () => void } }
      ).scheduler = { pauseByUser };
      setSaveImpl(async () => {
        throw new Error("disk write failed");
      });
      setLoadImpl(async () => {
        throw new Error("disk read failed");
      });

      await expect(
        controller.commitSettingsPatch({ syncObsidianConfig: false })
      ).rejects.toThrow("暂停后续写入与数据同步");
      expect(pauseByUser).toHaveBeenCalledTimes(1);

      // 正常数据同步的 verifySessionIntegrity / guardWrite 也必须被阻断
      await expect(
        (
          controller as unknown as {
            verifySessionIntegrity: (
              signal: AbortSignal | undefined,
              target: unknown
            ) => Promise<void>;
          }
        ).verifySessionIntegrity(undefined, {})
      ).rejects.toThrow("暂停后续写入与数据同步");
    });

    it("P1-4: 老设备 syncObsidianConfig=false 时，经 enable 导入 true 或直接 commit 扩大范围若无本机 consent 一律被 Controller 拦截", async () => {
      const { controller } = makeFakeController({
        syncObsidianConfig: false,
      });

      // 直接 commit 试图从未确认关闭态切到开启：拦截
      await expect(
        controller.commitSettingsPatch({ syncObsidianConfig: true })
      ).rejects.toThrow("必须先在本机确认同步范围");

      // 导入 bundle 带 syncObsidianConfig: true 直接调 enable（即使未走开关 UI）：拦截
      await expect(
        controller.enable(
          publicSettings({
            endpoint: "https://s3.example.com",
            bucket: "b",
            syncObsidianConfig: true,
          }),
          { accessKeyId: "ak", secretAccessKey: "sk" },
          "pass",
          { importedFields: ["syncObsidianConfig"] }
        )
      ).rejects.toThrow("必须先在本机确认同步范围");
    });
  });
});
