import { describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({
  ItemView: class {},
  Modal: class {
    contentEl = { createEl: () => ({}), empty: () => {} };
    open() {}
    close() {}
    setTitle() {}
  },
  Notice: class {
    constructor(_m?: unknown) {}
    hide() {}
    setMessage() {}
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
  Plugin: class {},
  TFile: class {},
  PluginSettingTab: class {},
  Setting: class {
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    addText() {
      return this;
    }
    addToggle() {
      return this;
    }
    addButton() {
      return this;
    }
    addDropdown() {
      return this;
    }
  },
  requestUrl: async () => {
    throw new Error("network disabled in unit test");
  },
}));

import { Controller } from "../src/ui/controller";

describe("dot 复审第 2 轮：跨 lock owner 交接", () => {
  it("跨 lock 交接不复活：交接中途 lock() 递增 lockGeneration 并 abort owner，后续 start 不执行", async () => {
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.lockGeneration = 0;
    c.disposed = false;
    c.locked = true;
    c.manual = undefined;
    c.state = { lock: () => Promise.resolve() };
    c.pause = async () => {};
    c.renderStatus = () => {};

    let entered = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    let startCalls = 0;

    const handoff = (
      c.runOwnedEpochHandoff as (
        fn: (o: AbortController, g: number, live: () => void) => Promise<void>
      ) => Promise<void>
    ).call(c, async (_owner, _gen, assertLive) => {
      entered = true;
      await gate;
      assertLive();
      startCalls++;
    });
    while (!entered) await new Promise((r) => setTimeout(r, 2));
    const ownerDuring = c.manual as AbortController;
    expect(ownerDuring).toBeInstanceOf(AbortController);
    await (c.lock as () => Promise<void>).call(c);
    expect(c.lockGeneration).toBe(1);
    expect(c.locked).toBe(true);
    expect(ownerDuring.signal.aborted).toBe(true);
    releaseGate();
    await expect(handoff).rejects.toThrow("纪元认证/交接已被锁定");
    expect(startCalls).toBe(0);
    expect(c.locked).toBe(true);
  });
});
