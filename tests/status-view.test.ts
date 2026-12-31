import type { App, WorkspaceLeaf } from "obsidian";
import { describe, expect, test, vi } from "vitest";

const { FakeEl, FakeSetting } = vi.hoisted(() => {
  class FakeEl {
    tag: string;
    textContent = "";
    title = "";
    disabled = false;
    open = false;
    isConnected = true;
    classes = new Set<string>();
    children: FakeEl[] = [];
    listeners = new Map<string, Array<() => void>>();
    ontoggle?: () => void;

    constructor(tag: string) {
      this.tag = tag;
    }

    addClass(...names: string[]) {
      for (const raw of names) {
        for (const name of raw.split(/\s+/).filter(Boolean))
          this.classes.add(name);
      }
    }

    removeClass(name: string) {
      this.classes.delete(name);
    }

    setText(text: string) {
      this.textContent = text;
    }

    empty() {
      this.children = [];
      this.textContent = "";
    }

    remove() {
      this.isConnected = false;
    }

    addEventListener(event: string, fn: () => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
    }

    click() {
      for (const fn of this.listeners.get("click") ?? []) fn();
    }

    createEl(tag: string, opts?: { text?: string; cls?: string }) {
      const el = new FakeEl(tag);
      if (opts?.text) el.textContent = opts.text;
      if (opts?.cls) el.addClass(opts.cls);
      this.children.push(el);
      return el;
    }

    createDiv(opts?: { text?: string; cls?: string }) {
      return this.createEl("div", opts);
    }

    findAll(predicate: (el: FakeEl) => boolean): FakeEl[] {
      const out: FakeEl[] = [];
      const visit = (node: FakeEl) => {
        if (predicate(node)) out.push(node);
        for (const child of node.children) visit(child);
      };
      visit(this);
      return out;
    }
  }

  class FakeButton {
    buttonEl = new FakeEl("button");
    private onClickFn?: () => void;
    setButtonText(text: string) {
      this.buttonEl.setText(text);
      return this;
    }
    setCta() {
      this.buttonEl.addClass("mod-cta");
      return this;
    }
    setWarning() {
      this.buttonEl.addClass("mod-warning");
      return this;
    }
    setDisabled(value: boolean) {
      this.buttonEl.disabled = value;
      return this;
    }
    onClick(fn: () => void) {
      this.onClickFn = fn;
      this.buttonEl.addEventListener("click", () => this.onClickFn?.());
      return this;
    }
  }

  class FakeSetting {
    settingEl: FakeEl;
    constructor(parent: FakeEl) {
      this.settingEl = parent.createDiv({ cls: "setting-item" });
    }
    setName(name: string) {
      this.settingEl.createDiv({ text: name, cls: "setting-item-name" });
      return this;
    }
    setDesc(desc: string) {
      this.settingEl.createDiv({
        text: desc,
        cls: "setting-item-description",
      });
      return this;
    }
    addButton(cb: (btn: FakeButton) => void) {
      const btn = new FakeButton();
      cb(btn);
      this.settingEl.children.push(btn.buttonEl);
      return this;
    }
  }

  return { FakeEl, FakeSetting };
});

type FakeElNode = InstanceType<typeof FakeEl>;

vi.mock("obsidian", () => ({
  ItemView: class {
    app = {} as App;
    leaf: WorkspaceLeaf;
    contentEl = new FakeEl("div");
    constructor(leaf: WorkspaceLeaf) {
      this.leaf = leaf;
    }
  },
  Modal: class {
    app: App;
    contentEl = new FakeEl("div");
    constructor(app: App) {
      this.app = app;
    }
    setTitle() {}
    close() {}
  },
  Notice: class {},
  Setting: FakeSetting,
}));

import type { ActivityEntry } from "../src/ui/messages";
import type { StatusActions, StatusSnapshot } from "../src/ui/status-modal";
import { StatusView, VIEW_TYPE_STATUS } from "../src/ui/status-view";

function makeSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    locked: false,
    syncing: false,
    tone: "ok",
    stateText: "✓ 已同步",
    stateTitle: "点击查看同步状态与日志",
    provider: "Cloudflare R2",
    remote: "notes-bucket / vault",
    lastSync: { atMs: Date.now() - 5000, pushed: 1, pulled: 2 },
    conflicts: [],
    log: [
      { atMs: Date.now(), level: "info", summary: "同步完成：推送 1，拉取 2" },
    ],
    ...overrides,
  };
}

function makeActions(overrides: Partial<StatusActions> = {}): StatusActions {
  return {
    diagnostics: async () => [],
    allowFile: async () => {},
    prioritize: () => {},
    overwriteFile: async () => {},
    sync: vi.fn(),
    openSettings: vi.fn(),
    lock: vi.fn(),
    unlock: vi.fn(),
    openFile: vi.fn(),
    resolveConflict: vi.fn(),
    overwriteConflict: async () => {},
    overwriteAllConflicts: vi.fn(),
    resolveRetained: async () => {},
    openDevices: vi.fn(),
    ...overrides,
  };
}

describe("StatusView sidebar tab", () => {
  test("exposes view metadata and updates live without collapsing diagnostics", async () => {
    let current = makeSnapshot();
    const listeners = new Set<() => void>();
    const actions = makeActions();
    const refreshDevices = vi.fn();

    const view = new StatusView({} as WorkspaceLeaf, {
      snapshot: () => current,
      actions: () => actions,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      refreshDevices,
    });

    expect(view.getViewType()).toBe(VIEW_TYPE_STATUS);
    expect(view.getDisplayText()).toBe("无感同步");
    expect(view.getIcon()).toBe("cloud");

    await view.onOpen();
    expect(refreshDevices).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(1);

    const root = view.contentEl as unknown as FakeElNode;
    const badge = () =>
      root.findAll((el) => el.classes.has("wugan-pane-badge"))[0];
    const buttons = () => root.findAll((el) => el.tag === "button");
    const details = root.findAll((el) => el.tag === "details")[0];

    expect(badge().textContent).toBe("✓ 已同步");
    expect(badge().classes.has("wugan-tone-ok")).toBe(true);
    expect(buttons().find((b) => b.textContent === "立即同步")?.disabled).toBe(
      false
    );

    details.open = true;

    current = makeSnapshot({
      syncing: true,
      tone: "syncing",
      stateText: "⟳ 上传 2/5",
    });
    for (const fn of listeners) fn();

    expect(badge().textContent).toBe("⟳ 上传 2/5");
    expect(badge().classes.has("wugan-tone-syncing")).toBe(true);
    expect(buttons().find((b) => b.textContent === "同步中…")?.disabled).toBe(
      true
    );
    expect(details.open).toBe(true);
    expect(root.findAll((el) => el.tag === "details")[0]).toBe(details);

    current = makeSnapshot({
      locked: true,
      syncing: false,
      tone: "muted",
      stateText: "🔒 同步已锁定",
    });
    for (const fn of listeners) fn();

    const unlockBtn = buttons().find((b) => b.textContent === "解锁");
    expect(unlockBtn).toBeDefined();
    unlockBtn?.click();
    expect(actions.unlock).toHaveBeenCalledTimes(1);

    await view.onClose();
    expect(listeners.size).toBe(0);
    expect(root.children.length).toBe(0);
  });

  test("triggers sync, settings, and devices actions in compact mode", async () => {
    const actions = makeActions();
    const view = new StatusView({} as WorkspaceLeaf, {
      snapshot: () => makeSnapshot(),
      actions: () => actions,
      subscribe: () => () => {},
      refreshDevices: () => {},
    });

    await view.onOpen();
    const root = view.contentEl as unknown as FakeElNode;
    const byText = (text: string) =>
      root.findAll((el) => el.tag === "button" && el.textContent === text)[0];

    byText("立即同步").click();
    byText("打开设置").click();
    byText("锁定").click();
    byText("管理设备").click();

    expect(actions.sync).toHaveBeenCalledTimes(1);
    expect(actions.openSettings).toHaveBeenCalledTimes(1);
    expect(actions.lock).toHaveBeenCalledTimes(1);
    expect(actions.openDevices).toHaveBeenCalledTimes(1);

    await view.onClose();
  });

  test("renders file-level sync changes, collapsible overflow, pagination and clear action", async () => {
    const clearLog = vi.fn();
    const actions = makeActions({ clearLog });
    const now = Date.now();
    const manyEntries: ActivityEntry[] = Array.from({ length: 22 }, (_, i) => ({
      atMs: now - (i + 1) * 1000,
      level: "info" as const,
      summary: `同步完成 ${i}`,
    }));
    manyEntries[0] = {
      atMs: now,
      level: "info",
      summary: "同步完成：推送 1，拉取 5",
      changes: [
        { direction: "push", action: "update", path: "Notes/今天.md" },
        { direction: "pull", action: "create", path: "Notes/新增.md" },
        {
          direction: "pull",
          action: "rename",
          from: "旧名.md",
          path: "新名.md",
        },
        { direction: "pull", action: "delete", path: "废弃.md" },
        { direction: "pull", action: "update", path: "Notes/第四.md" },
        { direction: "pull", action: "update", path: "Notes/第五.md" },
      ],
      omittedChanges: 4,
    };

    const view = new StatusView({} as WorkspaceLeaf, {
      snapshot: () => makeSnapshot({ log: manyEntries }),
      actions: () => actions,
      subscribe: () => () => {},
      refreshDevices: () => {},
    });

    await view.onOpen();
    const root = view.contentEl as unknown as FakeElNode;
    const changeRows = root.findAll((el) => el.classes.has("wugan-log-change"));
    expect(changeRows).toHaveLength(6);
    const fold = root.findAll((el) => el.classes.has("wugan-log-more"))[0];
    expect(fold).toBeDefined();
    expect(fold.children[0].textContent).toBe("展开其余 3 项");

    const openBtn = root.findAll(
      (el) => el.tag === "button" && el.textContent === "旧名.md → 新名.md"
    )[0];
    expect(openBtn).toBeDefined();
    openBtn.click();
    expect(actions.openFile).toHaveBeenCalledWith("新名.md");

    const deletedBtn = root.findAll(
      (el) => el.tag === "button" && el.textContent === "废弃.md"
    );
    expect(deletedBtn).toHaveLength(0);
    expect(
      root.findAll(
        (el) =>
          el.classes.has("wugan-log-change-deleted") &&
          el.textContent === "废弃.md"
      )
    ).toHaveLength(1);

    expect(
      root.findAll((el) => el.textContent === "… 另有 4 项未保留明细")
    ).toHaveLength(1);

    expect(
      root.findAll((el) => el.classes.has("wugan-log-entry"))
    ).toHaveLength(20);
    const loadMore = root.findAll((el) =>
      el.classes.has("wugan-log-load-more")
    )[0];
    expect(loadMore.textContent).toBe("显示更多（剩余 2 条）");
    loadMore.click();
    expect(
      root.findAll((el) => el.classes.has("wugan-log-entry"))
    ).toHaveLength(22);

    const clearBtn = root.findAll((el) => el.classes.has("wugan-log-clear"))[0];
    clearBtn.click();
    expect(clearLog).toHaveBeenCalledTimes(1);

    await view.onClose();
  });

  test("shows idle check copy and updates diagnostics count badge automatically", async () => {
    const actions = makeActions({
      diagnostics: async () => [
        {
          path: "big.bin",
          reason: "超过大小上限",
          allow: false,
          local: true,
          overwrite: false,
        },
        {
          path: "ignored.md",
          reason: "已忽略",
          allow: true,
          local: true,
          overwrite: false,
        },
      ],
    });
    const view = new StatusView({} as WorkspaceLeaf, {
      snapshot: () =>
        makeSnapshot({
          lastSync: { atMs: Date.now() - 2000, pushed: 0, pulled: 0 },
        }),
      actions: () => actions,
      subscribe: () => () => {},
      refreshDevices: () => {},
    });

    await view.onOpen();
    await Promise.resolve();
    const root = view.contentEl as unknown as FakeElNode;
    const metas = root.findAll((el) => el.classes.has("wugan-pane-meta"));
    expect(metas[0].textContent).toContain("上次检查：");
    expect(metas[0].textContent).toContain("已是最新");
    const summary = root.findAll((el) => el.tag === "summary")[0];
    expect(summary.textContent).toBe("未同步 / 已跳过（2）");

    await view.onClose();
  });
});
