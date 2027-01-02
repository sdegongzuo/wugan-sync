import type { App, Plugin, Setting, SettingDefinitionItem } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";

const modalLog: Array<{
  title: string;
  instance: unknown;
  options?: unknown;
}> = [];
const notices: string[] = [];

vi.mock("obsidian", () => {
  class MockEl {
    isConnected = true;
    textContent = "";
    value = "";
    type = "";
    placeholder = "";
    hidden = false;
    rows = 1;
    attrs = new Map<string, string>();
    classes = new Map<string, boolean>();
    children: MockEl[] = [];
    ownerDocument = { body: {} };
    empty() {
      this.children.length = 0;
      this.textContent = "";
    }
    addClass(c: string) {
      this.classes.set(c, true);
      return this;
    }
    toggleClass(c: string, val?: boolean) {
      this.classes.set(c, val ?? !this.classes.get(c));
      return this;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    setAttr(k: string, v: string) {
      this.attrs.set(k, v);
    }
    remove() {}
    addEventListener() {}
    closest() {
      return this;
    }
    querySelector() {
      return null;
    }
    createEl(
      _tag: string,
      opts?: {
        text?: string;
        cls?: string;
        attr?: Record<string, string>;
        type?: string;
        placeholder?: string;
      }
    ) {
      const child = new MockEl();
      if (opts?.text) child.textContent = opts.text;
      if (opts?.cls) child.addClass(opts.cls);
      if (opts?.type) child.type = opts.type;
      if (opts?.placeholder) child.placeholder = opts.placeholder;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr))
          child.setAttribute(k, v);
      }
      this.children.push(child);
      return child;
    }
    createDiv(opts?: { cls?: string }) {
      return this.createEl("div", opts);
    }
    createSpan(opts?: { cls?: string; text?: string }) {
      return this.createEl("span", opts);
    }
  }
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
import { ConfigSelectionModal } from "../src/ui/config-selection";
import { exportConfig } from "../src/ui/config-transfer";
import { Controller, SettingsCommitError } from "../src/ui/controller";
import {
  type Actions,
  publicSettings,
  type Settings,
  SettingsTab,
} from "../src/ui/settings";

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
      controller as unknown as { plugin: { loadData: () => Promise<Settings> } }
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
      (tab as unknown as { epochSweepState?: { kind: string } }).epochSweepState
        ?.kind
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
});
