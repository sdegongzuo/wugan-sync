import type { App } from "obsidian";
import { beforeEach, expect, test, vi } from "vitest";

const ui = vi.hoisted(() => ({
  buttons: new Map<string, () => void>(),
}));

vi.mock("obsidian", () => ({
  Modal: class {
    contentEl = { createEl: () => ({}), empty: () => {} };
    setTitle() {}
    close() {}
  },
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
          ui.buttons.set(label, callback);
          return button;
        },
      };
      fn(button);
      return this;
    }
  },
  Notice: class {},
}));

import { ConfirmOverwriteModal } from "../src/ui/status-modal";

beforeEach(() => ui.buttons.clear());

test("cancel does not confirm and repeated confirmation runs once", () => {
  const onConfirm = vi.fn();
  const modal = new ConfirmOverwriteModal({} as App, {
    title: "重置",
    description: "确认操作",
    paths: [],
    confirmText: "确认",
    onConfirm,
  });
  modal.onOpen();
  ui.buttons.get("取消")?.();
  expect(onConfirm).not.toHaveBeenCalled();
  ui.buttons.get("确认")?.();
  ui.buttons.get("确认")?.();
  expect(onConfirm).toHaveBeenCalledTimes(1);
});
